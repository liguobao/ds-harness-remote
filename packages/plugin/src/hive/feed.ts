import { randomBytes } from 'node:crypto'
import { HiveNeighbours, hiveData } from './neighbours.js'
import { z } from 'zod'
import { nodeName } from './subscriptions.js'

export { nodeName } from './subscriptions.js'

export const hiveId = () => randomBytes(6).toString('base64url')
const hiveChannel = z.number().int().nonnegative().safe()
const hivePosition = z.object({ epoch: nodeName.optional(), after: hiveChannel.optional(), mark: nodeName.optional(), done: hiveChannel.optional() })
const hiveIncoming = z.array(z.union([
  hiveData,
  z.tuple([z.literal('node'), nodeName, hiveChannel, z.array(nodeName).max(128), nodeName]),
  z.tuple([z.literal('open'), hiveChannel, z.string().max(256), hivePosition]),
  z.tuple([z.literal('ack'), hiveChannel, nodeName, hiveChannel]),
  z.tuple([z.literal('close'), hiveChannel]),
])).min(1).max(256)

type Entry = [number, unknown, { b: string; k?: string; x?: string }]
interface Feed {
  attachments?: WeakSet<Link>
  epoch: string
  head: number
  bytes: number
  trimmedThrough?: number
  entries: { entry: Entry; size: number; publicEntry?: Entry }[]
}
interface OwnerReader {
  dirty?: boolean
  name: string
  first: boolean
  wake?: () => void
}
interface Reader {
  name: string
  sent: number
  first: boolean
  waiting: boolean
  deadline?: number
}

interface Link {
  peers: HiveNeighbours
  node: string
  hiveOnly: boolean
  denied: unknown[]
  readers: Map<number, Reader>
  wake?: () => void
  signal: AbortSignal
}

function allowedHiveOnlyFeed(id: string, name: string): boolean {
  if (!name.startsWith(id + '/')) return false
  const own = name.slice(id.length + 1)
  return own === 'hive' || own === 'talk' || own.startsWith('t/') || own.startsWith('to/')
}

// One authenticated connection owns the node and all of its readers. Never resolve
// a subscription against a global map or treat a peer's node card as authority.
export class HiveFeeds {
  readonly id = hiveId()
  private readonly boot = hiveId()
  private readonly feeds = new Map<string, Feed>()
  private readonly links = new Map<string, Link>()
  private readonly owners = new Set<OwnerReader>()
  // Only the first subscriber gets the private index. Guest downgrades
  // survive relinking for the lifetime of this authenticated connection.
  private readonly guests = new Set<string>()
  private directNode?: string | null
  private sequence = 0

  constructor(
    private readonly invited: (room: string, host: string) => boolean = () => false,
    private readonly result: (room: string, host: string, body: unknown) => void = () => {},
    private readonly index?: (room: string, host: string, joined: boolean, deleted: boolean) => void,
    private readonly disconnected?: (host: string) => void,
  ) {}

  private goOwnerWatch = false

  setGoOwnerWatch(enabled: boolean) {
    this.goOwnerWatch = enabled
    if (!enabled) {
      for (const link of this.links.values()) {
        for (const reader of link.readers.values()) reader.deadline = undefined
        link.wake?.()
      }
    }
  }

  findRemoteAgent(host: string, agent: string) {
    const matches = Array.from(this.links.values()).flatMap(link => link.peers.lookup(host, agent) ?? [])
    return matches.length === 1 ? matches[0] : undefined
  }

  remoteAgent(host: string, agent: string) {
    const match = this.findRemoteAgent(host, agent)
    if (!match) throw new Error('unreachable-agent')
    return match
  }

  append(name: string, body: unknown, key?: string, publicBody?: unknown): void {
    const feed: Feed = this.feeds.get(name) ?? { epoch: hiveId(), head: 0, bytes: 0, entries: [] }
    const entry: Entry = [++feed.head, body, { b: this.boot, ...(key ? { k: key, x: key } : {}) }]
    const size = Buffer.byteLength(JSON.stringify(entry))
    if (key) {
      const old = feed.entries.findIndex(row => row.entry[2].k === key)
      if (old >= 0) feed.bytes -= feed.entries.splice(old, 1)[0]!.size
    }
    feed.bytes += size
    feed.entries.push({ entry, size, publicEntry: publicBody === undefined ? undefined : [entry[0], publicBody, entry[2]] })
    while (feed.entries.length > 1 && (feed.entries.length > 1024 || feed.bytes > 1024 * 1024)) {
      const removed = feed.entries.shift()!
      feed.bytes -= removed.size
      feed.trimmedThrough = removed.entry[0]
    }
    this.feeds.set(name, feed)
    for (const owner of this.owners) if (owner.name === name) owner.wake?.()
    for (const link of this.links.values()) link.wake?.()
  }

  compactDeletedRoom(id: string) {
    const feed = this.feeds.get(this.id + '/t/' + id)
    if (!feed?.entries.length) return
    // Retain only the terminal record, keeping the sequence for existing readers.
    feed.entries = feed.entries.slice(-1)
    feed.bytes = feed.entries[0]!.size
  }

  pruneNeighbours() {
    for (const link of this.links.values()) {
      link.peers.prune()
      link.wake?.()
    }
  }

  // Only ownerEvents can register a private reader. A linked Hive node
  // opening a feed with the same name does not opt it into faster polling.
  ownerWatched(name: string): boolean {
    for (const owner of this.owners) if (owner.name === name) return true
    return false
  }

  watched(name: string): boolean {
    if (this.ownerWatched(name)) return true
    for (const link of this.links.values()) {
      if (link.hiveOnly || link.signal.aborted) continue
      for (const reader of link.readers.values()) if (reader.name === name) return true
    }
    return false
  }

  // An ephemeral text update wakes only private readers. No draft bytes,
  // cursor or even activity ticks enter the regular Hive replay buffer.
  wakeOwner(name: string) {
    for (const reader of this.owners) {
      if (reader.name !== name) continue
      reader.dirty = true
      reader.wake?.()
    }
  }

  // Only the authenticated private watch may supply the resolved session feed.
  // No node, public route, or frames request can register an owner reader.
  async *ownerEvents(name: string, signal: AbortSignal): AsyncGenerator<{
    events: unknown[]; state?: unknown; reset: boolean; closed: boolean
  }> {
    if (signal.aborted) return
    if (!name.startsWith(this.id + '/s/')) throw new Error('invalid-owner-feed')
    if (this.owners.size >= 8) throw new Error('owner-limit')
    const reader: OwnerReader = { name, first: true }
    this.owners.add(reader)
    const close = () => {
      this.owners.delete(reader)
      signal.removeEventListener('abort', close)
      reader.wake?.()
    }
    signal.addEventListener('abort', close, { once: true })
    let epoch: string | undefined
    let sent = 0
    let state: unknown
    try {
      while (!signal.aborted) {
        const feed = this.feeds.get(name)
        const first = epoch === undefined
        // A replaced keyed entry is already superseded. Only real eviction
        // can leave a gap in an incremental reader's transcript.
        if (!feed || (!first && (feed.epoch !== epoch || sent < (feed.trimmedThrough ?? 0)))) {
          close()
          yield { events: [], reset: !!feed, closed: !feed }
          return
        }
        if (!first && sent === feed.head && !reader.dirty) {
          await new Promise<void>(resolve => {
            reader.wake = () => { reader.wake = undefined; resolve() }
          })
          continue
        }
        reader.dirty = false
        epoch = feed.epoch
        const events: unknown[] = []
        let bytes = 0
        let closed = false
        for (const { entry: [pos, body], size } of feed.entries) {
          if (pos <= sent) continue
          // Go takes one complete attachment before accepting delta frames.
          if (!first && bytes && bytes + size > 48 * 1024) break
          sent = pos
          bytes += size
          const type = body && typeof body === 'object' && 'type' in body ? body.type : undefined
          if (type === 'host.state') state = body
          else if (type === 'host.closed') { closed = true; break }
          else if (typeof type !== 'string' || !type.startsWith('host.')) events.push(body)
        }
        if (closed) close()
        yield { events, state, reset: false, closed }
        // The owner may split this snapshot into several transport frames.
        // Resume polling only when it asks for the first delta.
        reader.first = false
        if (closed) return
      }
    } finally {
      close()
    }
  }

  // Go waits for the head announced on the first page, even across epoch
  // resets. Never supersede a partial replay. On explicit reattach the ordered
  // stream may still have a final ACK in flight, or no first page sent yet.
  drained(name: string, options: { reattach?: boolean } = {}): boolean {
    if (!options.reattach) {
      for (const owner of this.owners) if (owner.name === name && owner.first) return false
    }
    const head = this.feeds.get(name)?.head
    for (const link of this.links.values()) {
      if (link.hiveOnly || link.signal.aborted) continue
      for (const reader of link.readers.values()) {
        if (reader.name !== name) continue
        if (options.reattach && reader.first) continue
        if (reader.first || reader.sent !== head || (reader.waiting && !options.reattach)) return false
      }
    }
    return true
  }

  // A second desktop process can report more replies in the same closed
  // turn. Keep one closing boundary per turn for late joiners and older Go
  // clients, whose transport cursor is independent of the transcript seq.
  appendObserverEvent(name: string, event: unknown) {
    const key = event && typeof event === 'object' && 'type' in event && event.type === 'turn.end'
      && 'turn' in event && typeof event.turn === 'number' ? 'end/' + event.turn : undefined
    this.append(name, event, key)
  }

  // Replace one snapshot atomically. An old ACK must not unblock the new epoch.
  // Reset even if the replacement has exactly the same number of entries.
  replace(name: string, events: readonly unknown[], state: unknown): void {
    const attachments = this.feeds.get(name)?.attachments
    this.feeds.delete(name)
    for (const event of events) this.appendObserverEvent(name, event)
    this.append(name, state, 'state')
    const feed = this.feeds.get(name)
    if (feed && attachments) feed.attachments = attachments
    for (const link of this.links.values()) {
      for (const reader of link.readers.values()) {
        if (reader.name !== name) continue
        reader.first = true
        reader.waiting = false
        // Replacing a snapshot is not an ACK. Keep any outstanding deadline.
        reader.sent = -1
      }
      link.wake?.()
    }
  }

  // Go links before open/attach. Only links present at that point can use
  // the opaque feed address returned by the authenticated RPC.
  allowAttachment(name: string) {
    const feed = this.feeds.get(name)
    if (!feed) return
    const attachments = feed.attachments ??= new WeakSet<Link>()
    for (const link of this.links.values()) {
      if (!this.guests.has(link.node)) attachments.add(link)
    }
  }

  remove(name: string): void {
    this.feeds.delete(name)
    for (const owner of this.owners) if (owner.name === name) owner.wake?.()
    for (const link of this.links.values()) link.wake?.()
  }

  receive(node: string, raw: unknown): void {
    const link = this.links.get(node)
    if (!link || link.node !== node || link.signal.aborted) throw new Error('link-lost')
    for (const frame of hiveIncoming.parse(raw)) {
      if (frame[0] === 'node') {
        if (frame[1] === node) link.peers.update(frame[2], frame[3])
        continue
      }
      if (frame[0] === 'data') {
        link.peers.data(frame)
        continue
      }
      const ch = frame[1]
      if (frame[0] === 'open') {
        if (link.readers.size + link.denied.length >= 64 || link.readers.has(ch)) throw new Error('invalid-channel')
        const [, , name, from] = frame
        const feed = this.feeds.get(name)
        if (link.hiveOnly && !allowedHiveOnlyFeed(this.id, name) && !feed?.attachments?.has(link)) {
          link.denied.push(['data', ch, null])
          continue
        }
        const resume = feed && feed.epoch === from.epoch && (!from.mark || from.mark === this.boot) && (from.after ?? 0) <= feed.head
        link.readers.set(ch, { name, sent: resume ? from.after ?? 0 : -1, first: true, waiting: false })
      } else if (frame[0] === 'close') link.readers.delete(ch)
      else {
        const reader = link.readers.get(ch)
        if (reader && frame[2] === this.feeds.get(reader.name)?.epoch && frame[3] === reader.sent) {
          reader.waiting = false
          reader.deadline = undefined
        }
      }
    }
    link.wake?.()
  }

  directRole(node?: string): 'first' | 'direct' | 'other' | 'restricted' {
    if (this.directNode === undefined) return 'first'
    if (this.directNode === null) return 'restricted'
    return node === this.directNode ? 'direct' : 'other'
  }

  watch(node: string, signal: AbortSignal, options: { hiveOnly?: boolean } = {}): AsyncIterable<unknown> {
    if (this.links.has(node) || this.links.size >= 8 || node === this.id) throw new Error('already-linked')
    if (options.hiveOnly) {
      if (this.guests.size >= 128 && !this.guests.has(node)) throw new Error('too-many-guests')
      this.guests.add(node)
    }
    if (this.directNode === undefined) this.directNode = node
    if (node === this.directNode && options.hiveOnly) this.directNode = null
    const link: Link = {
      node,
      hiveOnly: node !== this.directNode,
      denied: [],
      signal,
      readers: new Map(),
      peers: new HiveNeighbours(this.id, node, this.invited, this.result, this.index, this.disconnected),
    }
    this.links.set(node, link)
    const close = () => {
      if (this.links.get(node) === link) {
        this.links.delete(node)
        link.peers.close()
      }
      link.wake?.()
    }
    signal.addEventListener('abort', close, { once: true })
    return this.stream(link, close)
  }

  private async *stream(link: Link, close: () => void) {
    try {
      yield { v: 1, node: this.id }
      yield { frames: [['node', this.id, ++this.sequence, [link.node], this.boot]] }
      while (!link.signal.aborted) {
        // Go's link probe can succeed while its conversation stream has
        // stopped acknowledging data. End this watch only, without replaying
        // commands. Go observes onDone and reattaches its conversation.
        const now = Date.now()
        let deadline = Infinity
        for (const reader of link.readers.values()) deadline = Math.min(deadline, reader.deadline ?? Infinity)
        if (deadline <= now) return
        const frames: unknown[] = [...link.denied.splice(0), ...link.peers.drain()]
        for (const [ch, reader] of link.readers) {
          const feed = this.feeds.get(reader.name)
          if (!feed) {
            link.readers.delete(ch)
            frames.push(['data', ch, null])
            continue
          }
          if (reader.waiting || (!reader.first && reader.sent === feed.head)) continue
          const floor = feed.entries[0]!.entry[0] - 1
          const reset = reader.sent < floor
          const entries: Entry[] = []
          let bytes = 0
          for (const { entry, size, publicEntry } of feed.entries) {
            if (entry[0] <= reader.sent) continue
            if (bytes && bytes + size > 48 * 1024) break
            entries.push(link.hiveOnly && publicEntry ? publicEntry : entry)
            bytes += size
          }
          frames.push(['data', ch, entries, { head: feed.head, ...(reset ? { epoch: feed.epoch, floor } : {}) }])
          reader.first = false
          reader.waiting = entries.length > 0
          if (this.goOwnerWatch && reader.waiting && !link.hiveOnly && reader.name.startsWith(this.id + '/s/codex/')) {
            reader.deadline ??= now + 45_000
          }
          reader.sent = entries.at(-1)?.[0] ?? feed.head
          break
        }
        if (frames.length) yield { frames }
        else await new Promise<void>(resolve => {
          const timer = Number.isFinite(deadline) ? setTimeout(() => link.wake?.(), deadline - now) : undefined
          timer?.unref?.()
          link.wake = () => { clearTimeout(timer); link.wake = undefined; resolve() }
        })
      }
    } finally {
      link.signal.removeEventListener('abort', close)
      close()
    }
  }
}
