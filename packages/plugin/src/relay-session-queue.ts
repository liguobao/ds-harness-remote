import { MAX_HARNESS_API_TRANSFER_BYTES, type RemoteMessage } from '@ds-harness-remote/protocol'
import type { AuthenticatedPeerChannel } from './types.js'
import { isRecord, record } from './virtual-harness-core.js'
import { createTransferSchemas } from './virtual-peer-transfer.js'

const MAX_LISTS = 8
const MAX_BYTES = 16 * 1024 * 1024
const MAX_DELAY_MS = 8_000
const READ_TIMEOUT_MS = 5_000
const ROUND_TRIP_MS = 850
const MAX_READS = 8
// A client deadline isn't carried on the wire. Allow for shorter 20s list
// calls and reserve time to send at 256 KiB/s, plus one network round trip.
// This limits voluntary delay only: we never cut off or replay a send.
const DIRECTORY_BUDGET_MS = 20_000
const SEND_BYTES_PER_MS = 256 * 1024 / 1000
const transferSchemas = createTransferSchemas(MAX_HARNESS_API_TRANSFER_BYTES)
const transferMethod = /^(harness\.remote|agent\.acp|codex\.app)\.transfer\.(commit|read|close)$/

type Complete = (response?: RemoteMessage) => void

interface HistoryRead {
  streamId?: string
  closing?: boolean
  node?: string
  feed?: string
  subscription?: { stream: string; channel: number }
  transfer?: { domain: string; id: string; chunks?: number }
  until: number
}

interface ListReply {
  bytes: number
  earliest: number
  deadline: number
  ready: () => void
}

function successfulResult(response?: RemoteMessage) {
  return response?.type === 'rpc.response' ? record(record(response.payload).result) : undefined
}

function chunks(value: unknown, id: string): number | undefined {
  if (!isRecord(value) || value.kind !== 'chunked' || value.transferId !== id) return
  const count = value.totalChunks
  if (typeof count === 'number' && Number.isSafeInteger(count) && count > 0) return count
}

// A Relay send cannot be preempted. Keep only large directory responses
// outside the channel queue, in FIFO order, while the first history frame or
// a scrollback page is being prepared. Requests and streams are never replayed.
export class RelaySessionQueue {
  private readonly lists: ListReply[] = []
  private readonly reads = new Set<HistoryRead>()
  private readonly nodes = new Map<string, string>()
  private handoffUntil = 0
  private bytes = 0
  private sending = false
  private timer?: ReturnType<typeof setTimeout>

  constructor(private readonly channel: AuthenticatedPeerChannel) {}

  waitForList(request: RemoteMessage, bytes: number, receivedAt: number): Promise<void> | 'full' | undefined {
    if (bytes <= 128 * 1024 || request.type !== 'rpc.request' || !isRecord(request.payload)
      || request.payload.method !== 'harness.remote.call' || !isRecord(request.payload.params)
      || (request.payload.params.endpoint !== 'session/list'
        && request.payload.params.endpoint !== 'pluginManager/listBundles'
        && request.payload.params.endpoint !== 'pluginManager/listPlugins')) return
    if (this.channel.mode !== 'Relay' && !this.lists.length) return
    if (this.lists.length >= MAX_LISTS || this.bytes + bytes > MAX_BYTES) return 'full'
    const earliest = performance.now() + (bytes >= 512 * 1024 ? 160 : 32)
    this.bytes += bytes
    // Charge scanning, encoding and the FIFO backlog against the same budget.
    const deadline = receivedAt + Math.min(MAX_DELAY_MS, DIRECTORY_BUDGET_MS - ROUND_TRIP_MS - this.bytes / SEND_BYTES_PER_MS)
    return new Promise(ready => {
      this.lists.push({ bytes, earliest, deadline, ready })
      this.schedule()
    })
  }

  sent(): void {
    const head = this.lists.shift()
    if (!head) return
    this.bytes -= head.bytes
    this.sending = false
    this.schedule()
  }

  transportChanged(): void {
    if (this.channel.mode !== 'Relay' && this.lists.length) this.schedule()
  }

  // The bridge can publish the snapshot before stream.open returns. Register
  // the read before dispatch; a rejected open must release only its own slot.
  beginRequest(message: RemoteMessage): Complete | undefined {
    if (this.channel.mode !== 'Relay') {
      this.transportChanged()
      return
    }
    if (message.type !== 'rpc.request' || !isRecord(message.payload)) return
    const { method, params } = message.payload
    if (typeof method !== 'string' || !isRecord(params)) return
    this.expire(performance.now())
    const transfer = transferMethod.exec(method)
    if (transfer) return this.beginTransfer(transfer[1]!, transfer[2]!, params)
    const request = record(record(record(params.payload).args).request)
    if (method === 'harness.remote.stream.open' || method === 'harness.remote.stream.close') {
      const id = params.streamId
      if (typeof id !== 'string' || !id || id.length > 128) return
      const previous = [...this.reads].find(read => read.streamId === id)
      if (method === 'harness.remote.stream.close') {
        return response => {
          if (previous && successfulResult(response)) this.finish(previous)
        }
      }
      const node = params.endpoint === 'agentBackends/watch' && request.hiveOnly !== true
        && typeof request.node === 'string' && Object.keys(request).every(k => k === 'node' || k === 'hiveOnly')
        ? request.node : undefined
      if (params.endpoint !== 'session/follow' && !node) return
      // The Host can reuse an id while its previous close is being sent.
      // Only the actual close frame, not a tentative duplicate open, retires it.
      if (previous && !previous.closing) return
      if (previous) this.reads.delete(previous)
      const read = this.reserve({ streamId: id, node })
      if (read) return response => { if (!successfulResult(response)) this.finish(read) }
      return
    }

    let awaitingFeed = false
    if (method === 'harness.remote.call' && params.endpoint === 'agentBackends/call') {
      const { op, feed } = request
      if (op === 'frames') return this.beginFeeds(request)
      awaitingFeed = (op === 'open' || op === 'attach') && feed === true
      if (!awaitingFeed && op !== 'preview') return
    } else if (method === 'codex.app.call' || method === 'agent.acp.call') {
      if (params.method !== 'dsh/sessionHistory') return
    } else if (method !== 'harness.remote.call' || params.endpoint !== 'session/page') return
    const read = this.reserve({})
    if (!read) return
    return response => {
      const result = successfulResult(response)
      const business = record(result?.value)
      const feed = record(business.result).feed
      if (awaitingFeed && result?.ok === true && business.ok === true && typeof feed === 'string') {
        read.feed = feed
        this.finish(read, true)
        return
      }
      // Hold one round trip for a client's read-only transfer fallback.
      const code = response?.type === 'rpc.error' ? record(response.payload).code : undefined
      this.finish(read, code === 'RESPONSE_TOO_LARGE' || (method === 'codex.app.call' && code === 'INVALID_MESSAGE'))
    }
  }

  // The real Hive stream multiplexes channels. Only an open for a feed
  // actually returned by this connection may extend the short handoff.
  private beginFeeds(request: Record<string, unknown>): Complete | undefined {
    if (!Array.isArray(request.frames) || request.frames.length > 256) return
    const stream = [...this.nodes].find(([, node]) => node === request.node)?.[0]
    if (!stream) return
    const pending: HistoryRead[] = []
    for (const frame of request.frames) {
      if (!Array.isArray(frame) || frame[0] !== 'open' || !Number.isSafeInteger(frame[1])) continue
      for (const read of this.reads) {
        if (!read.feed || read.subscription || read.feed !== frame[2]) continue
        read.subscription = { stream, channel: frame[1] }
        read.until = performance.now() + READ_TIMEOUT_MS
        pending.push(read)
        break
      }
    }
    if (!pending.length) return
    this.schedule()
    return response => {
      const result = successfulResult(response)
      if (result?.ok !== true || record(result.value).ok !== true) {
        for (const read of pending) this.finish(read)
      }
    }
  }

  // A commit's inner method is opaque at this layer. Protect the commit
  // itself (including inline replies), then follow only its own descriptor.
  private beginTransfer(domain: string, op: string, params: Record<string, unknown>): Complete | undefined {
    const parsed = (op === 'read' ? transferSchemas.read : transferSchemas.id).safeParse(params)
    if (!parsed.success) return
    const id = parsed.data.transferId
    const current = [...this.reads].find(row => row.transfer?.domain === domain && row.transfer.id === id)
    if (op === 'commit') {
      if (current) return
      const read = this.reserve({ transfer: { domain, id } })
      if (!read) return
      return response => {
        const count = chunks(successfulResult(response), id)
        if (count) read.transfer = { domain, id, chunks: count }
        this.finish(read, count !== undefined)
      }
    }
    if (!current?.transfer) return
    const count = current.transfer.chunks
    if (op === 'read' && (count === undefined || (params.index as number) >= count)) return
    current.until = performance.now() + READ_TIMEOUT_MS
    this.schedule()
    return response => {
      const more = op === 'read' && count !== undefined && params.index !== count - 1
      this.finish(current, !!successfulResult(response) && more)
    }
  }

  beginFrame(message: RemoteMessage): (() => void) | undefined {
    if (message.type !== 'event' || !isRecord(message.payload) || !isRecord(message.payload.data)) return
    const { streamId, value, transfer } = message.payload.data
    if (typeof streamId !== 'string') return
    this.expire(performance.now())
    if (message.payload.event === 'harness.remote.stream.closed') {
      this.nodes.delete(streamId)
      const closing = [...this.reads].filter(r => r.streamId === streamId || r.subscription?.stream === streamId)
      for (const read of closing) read.closing = true
      return () => { for (const read of closing) this.finish(read) }
    }
    if (!this.reads.size || message.payload.event !== 'harness.remote.frame') return
    if (isRecord(value) && Array.isArray(value.frames)) {
      const frames = value.frames
      const delivered = [...this.reads].filter(r => !r.closing && r.subscription?.stream === streamId &&
        frames.some(f => Array.isArray(f) && f[0] === 'data' && f[1] === r.subscription?.channel))
      return () => { for (const read of delivered) this.finish(read) }
    }
    for (const read of this.reads) {
      if (read.streamId !== streamId || read.closing || read.transfer) continue
      if (isRecord(value)) {
        if (read.node && value.v === 1 && typeof value.node === 'string') return () => {
          if (this.reads.has(read) && !read.closing) {
            if (this.nodes.size < MAX_READS) this.nodes.set(streamId, read.node!)
            this.handoffUntil = performance.now() + ROUND_TRIP_MS
          }
          this.finish(read)
        }
        if (!read.node && value.type === 'snapshot') return () => this.finish(read)
      }
      if (isRecord(transfer) && typeof transfer.transferId === 'string') {
        const id = transfer.transferId
        const count = chunks(transfer, id)
        if (!count) return
        read.transfer = { domain: 'harness.remote', id, chunks: count }
        return () => this.finish(read, true)
      }
    }
  }

  close(): void {
    clearTimeout(this.timer)
    this.reads.clear()
    this.nodes.clear()
    this.handoffUntil = 0
    // The controller removes the connection before waking these waiters.
    for (const item of this.lists.splice(0)) item.ready()
    this.bytes = 0
  }

  private reserve(fields: Partial<HistoryRead>): HistoryRead | undefined {
    // Scheduling is advisory. Exhaustion must not reject a read.
    if (this.reads.size >= MAX_READS) return
    const read = { ...fields, until: performance.now() + READ_TIMEOUT_MS }
    this.reads.add(read)
    this.schedule()
    return read
  }

  private finish(read: HistoryRead, more = false): void {
    if (!this.reads.has(read)) return
    if (more) read.until = performance.now() + ROUND_TRIP_MS
    else this.reads.delete(read)
    this.schedule()
  }

  private expire(now: number): void {
    for (const read of this.reads) if (read.until <= now) this.reads.delete(read)
  }

  private schedule(): void {
    const head = this.lists[0]
    if (!head || this.sending) return
    clearTimeout(this.timer)
    const now = performance.now()
    this.expire(now)
    let until = Math.max(head.earliest, this.handoffUntil)
    for (const read of this.reads) until = Math.max(until, read.until)
    const delay = Math.min(head.deadline, until) - now
    if (this.channel.mode === 'Relay' && delay > 0) {
      this.timer = setTimeout(() => this.schedule(), Math.ceil(delay))
      return
    }
    this.sending = true
    head.ready()
  }
}
