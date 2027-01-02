import { MAX_HARNESS_API_TRANSFER_BYTES, TRANSFER_IDLE_MS, type RemoteMessage } from '@ds-harness-remote/protocol'
import { carriesHiveChannel } from './encoded-message.js'
import { hiveSubscription, ownerSubscription } from './hive/subscriptions.js'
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
const transferMethod = /^(harness\.remote|agent\.acp|codex\.app)\.transfer\.(open|chunk|commit|read|close)$/

type Complete = (response?: RemoteMessage) => void

interface HistoryRead {
  streamId?: string
  closing?: boolean
  node?: string
  key?: string
  feed?: { name: string; key?: string }
  subscription?: { stream: string; channel: number }
  fallbackDomain?: string
  transfer?: { domain: string; id: string; uploading?: boolean; chunks?: number }
  retainUntil?: number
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
      let node: string | undefined
      let key: string | undefined
      if (params.endpoint === 'agentBackends/watch') {
        if ('key' in request) {
          const owner = ownerSubscription.safeParse(params.payload)
          if (!owner.success) return
          key = owner.data.args.request.key
        } else {
          const hive = hiveSubscription.safeParse(params.payload)
          if (!hive.success || hive.data.args.request.hiveOnly) return
          node = hive.data.args.request.node
        }
      } else if (params.endpoint !== 'session/follow') return
      // The Host can reuse an id while its previous close is being sent.
      // Only the actual close frame, not a tentative duplicate open, retires it.
      if (previous && !previous.closing) return
      if (previous) this.reads.delete(previous)
      // A per-key watch can resume independently or take over an open's
      // short handoff. The router still enforces the paired owner policy.
      const handoff = key && [...this.reads].find(r => r.feed?.key === key && !r.subscription)
      if (handoff) this.reads.delete(handoff)
      const read = this.reserve({ streamId: id, node, key })
      if (read) return response => { if (!successfulResult(response)) this.finish(read) }
      return
    }

    let awaitingFeed = false
    if (method === 'harness.remote.call' && params.endpoint === 'agentBackends/call') {
      const { op, feed } = request
      if (op === 'frames') return this.beginFeeds(request)
      awaitingFeed = (op === 'open' && !('feed' in request)) || ((op === 'open' || op === 'attach') && feed === true)
      if (!awaitingFeed && op !== 'preview') return
    } else if (method === 'codex.app.call' || method === 'agent.acp.call') {
      if (params.method !== 'dsh/sessionHistory') return
    } else if (method !== 'harness.remote.call' || params.endpoint !== 'session/page') return
    const read = this.reserve({})
    if (!read) return
    return response => {
      const result = successfulResult(response)
      const business = record(result?.value)
      const { feed, key } = record(business.result)
      if (awaitingFeed && result?.ok === true && business.ok === true && typeof feed === 'string') {
        read.feed = { name: feed, key: typeof key === 'string' ? key : undefined }
        this.finish(read, ROUND_TRIP_MS)
        return
      }
      // Only the next same-domain open can claim this short handoff.
      const code = response?.type === 'rpc.error' ? record(response.payload).code : undefined
      if (code === 'RESPONSE_TOO_LARGE' || (method === 'codex.app.call' && code === 'INVALID_MESSAGE')) {
        read.fallbackDomain = method.slice(0, -'.call'.length)
        this.finish(read, ROUND_TRIP_MS)
      } else this.finish(read)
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
        if (!read.feed || read.subscription || read.feed.name !== frame[2]) continue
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

  private beginTransfer(domain: string, op: string, params: Record<string, unknown>): Complete | undefined {
    const schema = op === 'open' || op === 'chunk' || op === 'read' ? transferSchemas[op] : transferSchemas.id
    const parsed = schema.safeParse(params)
    if (!parsed.success) return
    const id = parsed.data.transferId
    let current = [...this.reads].find(row => row.transfer?.domain === domain && row.transfer.id === id)
    if (op === 'open') {
      if (current) return
      current = [...this.reads].find(row => row.fallbackDomain === domain)
      if (!current) return
      current.fallbackDomain = undefined
      current.transfer = { domain, id, uploading: true }
    } else if (op === 'commit') {
      // A commit's inner method is opaque. Reuse the fallback slot, or
      // protect the commit itself when the client went straight to transfer.
      if (current && !current.transfer?.uploading) return
      current ??= this.reserve({})
      if (!current) return
      current.transfer = { domain, id }
    }
    if (!current?.transfer) return
    const read = current
    const transfer = current.transfer
    const count = transfer.chunks
    if (op === 'chunk' && !transfer.uploading) return
    if (op === 'read' && (count === undefined || (params.index as number) >= count)) return

    // handle() completes this reservation in finally. A slow RPC can outlive
    // the first directory's deadline without extending that deadline.
    read.until = Infinity
    this.schedule()
    return response => {
      if (read.transfer !== transfer) return
      const result = successfulResult(response)
      if (op === 'commit') {
        const total = chunks(result, id)
        if (total) read.transfer = { domain, id, chunks: total }
        this.finish(read, total ? MAX_DELAY_MS : 0)
        return
      }
      const more = op === 'open' || op === 'chunk' || (op === 'read' && count !== undefined && params.index !== count - 1)
      this.finish(read, result && more ? MAX_DELAY_MS : 0)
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
      const delivered = [...this.reads].filter(r => !r.closing && !r.transfer && r.subscription?.stream === streamId &&
        frames.some(f => Array.isArray(f) && f[0] === 'data' && f[1] === r.subscription?.channel))
      return () => { for (const read of delivered) this.finish(read) }
    }
    if (isRecord(transfer) && typeof transfer.transferId === 'string') {
      const id = transfer.transferId
      const count = chunks(transfer, id)
      if (!count) return
      // One descriptor can contain several first frames. One transfer
      // reservation covers all of them, but no other channels on the stream.
      const [read, ...rest] = [...this.reads].filter(r => !r.closing && !r.transfer && (
        r.streamId === streamId || (r.subscription?.stream === streamId && carriesHiveChannel(transfer, r.subscription.channel))
      ))
      if (!read) return
      for (const other of rest) this.reads.delete(other)
      read.transfer = { domain: 'harness.remote', id, chunks: count }
      read.until = Infinity // Start the first-read handoff only after delivery.
      return () => this.finish(read, ROUND_TRIP_MS)
    }
    for (const read of this.reads) {
      if (read.streamId !== streamId || read.closing || read.transfer) continue
      if (isRecord(value)) {
        // Go closes a v0 probe and immediately opens a per-key watch. Only
        // v1 establishes a node that may claim a multiplexed subscription.
        if (read.node && (value.v === 0 || (value.v === 1 && typeof value.node === 'string'))) return () => {
          if (this.reads.has(read) && !read.closing) {
            if (value.v === 1 && this.nodes.size < MAX_READS) this.nodes.set(streamId, read.node!)
            this.handoffUntil = performance.now() + ROUND_TRIP_MS
          }
          this.finish(read)
        }
        const snapshot = read.key ? value.key === read.key && Array.isArray(value.events) : !read.node && value.type === 'snapshot'
        if (snapshot) return () => this.finish(read)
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
    const now = performance.now()
    if (this.reads.size >= MAX_READS) {
      const idle = [...this.reads].find(row => row.until <= now)
      if (!idle) return
      this.reads.delete(idle)
    }
    const read = { ...fields, until: now + READ_TIMEOUT_MS }
    this.reads.add(read)
    this.schedule()
    return read
  }

  private finish(read: HistoryRead, waitMs = 0): void {
    if (!this.reads.has(read)) return
    if (waitMs) {
      const now = performance.now()
      read.until = now + waitMs
      // Idle transfers no longer hold directories but can resume on the
      // next chunk. Keep only bounded metadata, never the chunk payload.
      if (read.transfer) read.retainUntil = now + TRANSFER_IDLE_MS
    } else this.reads.delete(read)
    this.schedule()
  }

  private expire(now: number): void {
    for (const read of this.reads) {
      if (read.until <= now && (read.retainUntil ?? 0) <= now) this.reads.delete(read)
    }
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
