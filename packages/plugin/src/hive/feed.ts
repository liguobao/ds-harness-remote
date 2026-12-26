import { randomBytes } from 'node:crypto'
import { HiveNeighbours, hiveData } from './neighbours.js'
import { z } from 'zod'

export const hiveId = () => randomBytes(6).toString('base64url')
export const nodeName = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)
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
  entries: { entry: Entry; size: number; publicEntry?: Entry }[]
}
interface Reader {
  name: string
  sent: number
  first: boolean
  waiting: boolean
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
    const feed = this.feeds.get(name) ?? { epoch: hiveId(), head: 0, bytes: 0, entries: [] }
    const entry: Entry = [++feed.head, body, { b: this.boot, ...(key ? { k: key, x: key } : {}) }]
    const size = Buffer.byteLength(JSON.stringify(entry))
    if (key) {
      const old = feed.entries.findIndex(row => row.entry[2].k === key)
      if (old >= 0) feed.bytes -= feed.entries.splice(old, 1)[0]!.size
    }
    feed.bytes += size
    feed.entries.push({ entry, size, publicEntry: publicBody === undefined ? undefined : [entry[0], publicBody, entry[2]] })
    while (feed.entries.length > 1 && (feed.entries.length > 1024 || feed.bytes > 1024 * 1024)) {
      feed.bytes -= feed.entries.shift()!.size
    }
    this.feeds.set(name, feed)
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
        if (reader && frame[2] === this.feeds.get(reader.name)?.epoch && frame[3] === reader.sent) reader.waiting = false
      }
    }
    link.wake?.()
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
          reader.sent = entries.at(-1)?.[0] ?? feed.head
          break
        }
        if (frames.length) yield { frames }
        else await new Promise<void>(resolve => { link.wake = resolve })
      }
    } finally {
      link.signal.removeEventListener('abort', close)
      close()
    }
  }
}
