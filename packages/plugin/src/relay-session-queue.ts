import type { RemoteMessage } from '@ds-harness-remote/protocol'
import type { AuthenticatedPeerChannel } from './types.js'
import { isRecord, record } from './virtual-harness-core.js'

const MAX_LISTS = 8
const MAX_BYTES = 16 * 1024 * 1024
const MAX_DELAY_MS = 8_000
const READ_TIMEOUT_MS = 5_000
const ROUND_TRIP_MS = 850

interface HistoryRead {
  streamId?: string
  agentWatch?: boolean
  transfer?: { id: string; chunks: number }
  until: number
}

interface ListReply {
  bytes: number
  earliest: number
  deadline: number
  ready: () => void
}

// A Relay send cannot be preempted. Keep only large directory responses
// outside the channel queue, in FIFO order, while the first history frame or
// a scrollback page is being prepared. Requests and streams are never replayed.
export class RelaySessionQueue {
  private readonly lists: ListReply[] = []
  private readonly reads = new Set<HistoryRead>()
  private handoffUntil = 0
  private bytes = 0
  private sending = false
  private timer?: ReturnType<typeof setTimeout>

  constructor(private readonly channel: AuthenticatedPeerChannel) {}

  waitForList(request: RemoteMessage, bytes: number): Promise<void> | 'full' | undefined {
    if (bytes <= 128 * 1024 || request.type !== 'rpc.request' || !isRecord(request.payload)
      || request.payload.method !== 'harness.remote.call' || !isRecord(request.payload.params)
      || (request.payload.params.endpoint !== 'session/list'
        && request.payload.params.endpoint !== 'pluginManager/listBundles'
        && request.payload.params.endpoint !== 'pluginManager/listPlugins')) return
    if (this.channel.mode !== 'Relay' && !this.lists.length) return
    if (this.lists.length >= MAX_LISTS || this.bytes + bytes > MAX_BYTES) return 'full'
    const now = performance.now()
    // Allow a co-started read to arrive. Measure the hard deadline from
    // enqueue, so consecutive heads cannot each add another full delay.
    const earliest = now + (bytes >= 512 * 1024 ? 160 : 32)
    this.bytes += bytes
    return new Promise(ready => {
      this.lists.push({ bytes, earliest, deadline: now + MAX_DELAY_MS, ready })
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

  // The bridge can publish the snapshot before stream.open returns. Register
  // the read before dispatch; a rejected open must release only its own slot.
  beginRequest(message: RemoteMessage): ((ok: boolean) => void) | undefined {
    if (this.channel.mode !== 'Relay') {
      if (this.lists.length) this.schedule()
      return
    }
    if (message.type !== 'rpc.request' || !isRecord(message.payload)) return
    const { method, params } = message.payload
    if (!isRecord(params)) return
    const now = performance.now()
    this.expire(now)
    if (method === 'harness.remote.transfer.read' || method === 'harness.remote.transfer.close') {
      for (const read of this.reads) {
        if (!read.transfer || read.transfer.id !== params.transferId) continue
        const more = method === 'harness.remote.transfer.read' && params.index !== read.transfer.chunks - 1
        read.until = now + READ_TIMEOUT_MS
        this.schedule()
        return ok => this.finish(read, ok && more)
      }
      return
    }
    const args = isRecord(params.payload) && isRecord(params.payload.args) ? params.payload.args : undefined
    const request = record(args?.request)
    const agentWatch = params.endpoint === 'agentBackends/watch' && request.hiveOnly !== true
      && (typeof request.node === 'string' || typeof request.key === 'string')
    const follow = method === 'harness.remote.stream.open' && (params.endpoint === 'session/follow' || agentWatch)
    let streamId: string | undefined
    let awaitingFeed = false
    if (follow || method === 'harness.remote.stream.close') {
      if (typeof params.streamId !== 'string' || !params.streamId || params.streamId.length > 128) return
      streamId = params.streamId
      for (const read of this.reads) {
        if (read.streamId === streamId) return follow ? undefined : ok => { if (ok) this.finish(read) }
      }
      if (!follow) return
    } else {
      if (method === 'harness.remote.call' && params.endpoint === 'agentBackends/call') {
        const { op, feed } = request
        // On attach/open the client subscribes to the history feed in a
        // subsequent round trip. A presence-only watch is not a chat read.
        awaitingFeed = (op === 'open' || op === 'attach') && feed === true
        if (!awaitingFeed && op !== 'preview') return
      } else if (method === 'codex.app.call' || method === 'agent.acp.call') {
        if (params.method !== 'dsh/sessionHistory') return
      } else if (method !== 'harness.remote.call' || params.endpoint !== 'session/page') return
    }
    // Scheduling is advisory. Never refuse history when all slots are busy.
    if (this.reads.size >= 8) return
    if (follow && agentWatch && typeof request.key === 'string') this.handoffUntil = 0
    const read: HistoryRead = { streamId, agentWatch, until: now + READ_TIMEOUT_MS }
    this.reads.add(read)
    this.schedule()
    return ok => { if (!ok || !follow) this.finish(read, ok && awaitingFeed) }
  }

  beginFrame(message: RemoteMessage): (() => void) | undefined {
    if (!this.reads.size || message.type !== 'event' || !isRecord(message.payload)
      || !isRecord(message.payload.data)) return
    const { streamId, value, transfer } = message.payload.data
    if (typeof streamId !== 'string') return
    this.expire(performance.now())
    for (const read of this.reads) {
      if (streamId !== read.streamId) continue
      if (message.payload.event === 'harness.remote.stream.closed') return () => this.finish(read)
      if (message.payload.event !== 'harness.remote.frame' || read.transfer) return
      if (isRecord(value)) {
        if (read.agentWatch && typeof value.node === 'string') return () => {
          // Go closes the discovery stream before opening the chat. Keep
          // one round trip from delivery, independent of either close path.
          if (this.reads.has(read)) this.handoffUntil = performance.now() + ROUND_TRIP_MS
          this.finish(read)
        }
        if (read.agentWatch ? Array.isArray(value.events) : value.type === 'snapshot') return () => this.finish(read)
      }
      if (isRecord(transfer) && transfer.kind === 'chunked'
        && typeof transfer.transferId === 'string' && typeof transfer.totalChunks === 'number') {
        read.transfer = { id: transfer.transferId, chunks: transfer.totalChunks }
        return () => this.finish(read, true)
      }
    }
  }

  close(): void {
    clearTimeout(this.timer)
    this.reads.clear()
    this.handoffUntil = 0
    // The controller removes the connection before waking these waiters.
    for (const item of this.lists.splice(0)) item.ready()
    this.bytes = 0
  }

  private finish(read: HistoryRead, more = false): void {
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
