import { z } from 'zod'
import { record } from '../virtual-harness-core.js'

const routingId = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)
const counter = z.number().int().nonnegative().safe()
const entry = z.tuple([counter, z.unknown()]).rest(z.unknown())
export const hiveData = z.union([
  z.tuple([z.literal('data'), counter, z.array(entry).max(1024).nullable()]),
  z.tuple([z.literal('data'), counter, z.array(entry).max(1024).nullable(),
    z.object({ epoch: routingId.optional(), floor: counter.optional(), head: counter.optional() })]),
])

const advertisement = z.object({
  id: routingId,
  // An advertised name is for display only. Ignore malformed names without
  // dropping an otherwise valid host or changing how its identity is resolved.
  name: z.string().trim().min(1).max(128).regex(/^[^\p{Cc}\p{Cf}]+$/u).optional().catch(undefined),
  agents: z.array(z.object({ id: z.string().max(64), label: z.string().max(128).optional() })).max(128),
})
interface Source {
  node: string
  room?: string
  host?: string
  epoch?: string
  pending: Map<string, { nodes: string[]; deleted: boolean }>
  position: number
}

// One authenticated link: the connected node and the nodes its card lists.
// The transport node id and the room host id (here.id) can be different.
export class HiveNeighbours {
  private readonly sources = new Map<number, Source>()
  private readonly hosts = new Map<string, z.infer<typeof advertisement>>()
  private next = 0
  private sequence = -1
  // The connected node answered that it has no Hive of its own.
  private relayOnly = false
  private readonly outgoing: unknown[][] = []

  constructor(
    private readonly self: string,
    private readonly peer: string,
    private readonly invited: (room: string, host: string) => boolean,
    private readonly receive: (room: string, host: string, body: unknown) => void,
    private readonly index?: (room: string, host: string, joined: boolean, deleted: boolean) => void,
    private readonly disconnected?: (host: string) => void,
  ) {}

  close() {
    for (const host of this.hosts.values()) this.disconnected?.(host.id)
    this.hosts.clear()
    this.sources.clear()
  }

  private forget(node: string) {
    const host = this.hosts.get(node)
    if (host) this.disconnected?.(host.id)
    this.hosts.delete(node)
  }

  private queue(frame: unknown[]) {
    if (this.outgoing.length >= 256) throw new Error('hive-overflow')
    this.outgoing.push(frame)
  }

  drain() { return this.outgoing.splice(0, 32) }

  private follow(node: string, room?: string) {
    if (this.sources.size >= 64 || Array.from(this.sources.values()).some(s => s.node === node && s.room === room)) return
    const ch = ++this.next
    this.queue(['open', ch, node + (room ? '/t/' + room : '/hive'), {}])
    this.sources.set(ch, { node, room, host: this.hosts.get(node)?.id, position: 0, pending: new Map() })
  }

  prune() {
    for (const [ch, source] of this.sources) {
      if (!source.room || !source.host || this.invited(source.room, source.host)) continue
      this.sources.delete(ch)
      if (this.outgoing.length < 256) this.queue(['close', ch])
    }
  }

  // The card lists only the peer's neighbours. The peer can own rooms too.
  update(seq: number, nodes: string[]) {
    if (seq <= this.sequence) return
    this.sequence = seq
    const others = nodes.filter(n => n !== this.self && n !== this.peer).slice(0, 16)
    const current = new Set(this.relayOnly ? others : [this.peer, ...others])
    for (const [ch, source] of this.sources) {
      if (current.has(source.node)) continue
      this.forget(source.node)
      this.sources.delete(ch)
      this.queue(['close', ch])
    }
    for (const node of current) this.follow(node)
  }

  lookup(id: string, agent: string) {
    const host = this.unique(id)
    const match = host?.agents.find(a => a.id === agent)
    return match && { ...match, ...(host?.name && { hostName: host.name }) }
  }

  private unique(id: string) {
    const matches = Array.from(this.hosts.values()).filter(host => host.id === id)
    return matches.length === 1 ? matches[0] : undefined
  }

  data(frame: z.infer<typeof hiveData>) {
    const [, ch, entries, first] = frame
    const source = this.sources.get(ch)
    if (!source) return // a late chunk after close
    const { node, room } = source
    if (entries === null) {
      this.sources.delete(ch)
      if (!room) {
        if (node === this.peer && !source.epoch) this.relayOnly = true
        this.forget(node)
      }
      return
    }
    if (first?.epoch) {
      source.epoch = first.epoch
      source.position = first.floor ?? 0
      source.pending.clear()
      if (!room) this.hosts.delete(node)
    }
    if (!source.epoch) throw new Error('unknown-epoch')
    for (const [pos, body] of entries) {
      if (pos <= source.position) continue
      source.position = pos
      const host = this.hosts.get(node)
      if (room) {
        if (host && host.id === source.host && this.unique(host.id) && this.invited(room, host.id)) this.receive(room, host.id, body)
        continue
      }
      const row = record(body)
      if (row.here) {
        const parsed = advertisement.safeParse(row.here)
        if (!parsed.success || parsed.data.id === this.self || (source.host && source.host !== parsed.data.id)) {
          this.forget(node)
          throw new Error('invalid-host')
        }
        source.host = parsed.data.id
        this.hosts.set(node, parsed.data)
      }
      if (typeof row.room !== 'string' || !routingId.safeParse(row.room).success || source.pending.size >= 64) continue
      const nodes = z.array(routingId).max(17).safeParse(row.nodes)
      if (nodes.success || row.deleted === true) {
        source.pending.set(row.room, { nodes: nodes.data ?? [], deleted: row.deleted === true })
      }
    }
    const host = this.hosts.get(node)
    if (!room && host && this.unique(host.id)) {
      for (const [id, { nodes, deleted }] of source.pending) {
        const included = nodes.includes(this.self)
        this.index?.(id, host.id, included && nodes.includes(host.id), deleted)
        if (included && this.invited(id, host.id)) this.follow(node, id)
      }
      source.pending.clear()
    }
    if (entries.length) this.queue(['ack', ch, source.epoch, source.position])
  }
}
