import { z } from 'zod'
import { hiveId, nodeName, type HiveFeeds } from './feed.js'
import { agentId, maxRoomMembers, remoteRecord } from './room.js'

const folder = z.string().min(1).max(4096).optional()
const binding = z.object({ agent: agentId, node: nodeName, cwd: folder })
const recordId = z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/)
const command = z.object({
  id: recordId, at: z.tuple([z.number().int().positive().max(1e12), nodeName]), by: z.literal('you'),
}).and(z.union([
  z.object({ open: z.object({ cwd: folder }) }),
  z.object({ seat: binding.extend({ id: nodeName }) }),
  z.object({ seatRebind: binding.extend({ seat: nodeName }) }),
  z.object({ seatRemove: z.object({ seat: nodeName }) }),
  z.object({ paused: z.boolean() }),
  z.object({ deleted: z.literal(true) }),
  z.object({ say: z.string().trim().min(1).max(16384), to: z.array(nodeName).max(maxRoomMembers),
    start: z.literal(false).optional(), about: z.never().optional() }),
  z.object({ add: z.object({ id: nodeName, title: z.string().min(1).max(512), details: z.string().max(16384).optional() }) }),
  z.object({ task: nodeName, on: recordId, change: z.object({ state: z.enum(['doing', 'open', 'done']), who: nodeName.nullish() }) }),
]))

// A foreign path is a hint, never authorization to create a directory or
// open an arbitrary local path. Keep the backend's ordering for ties.
export function guestWorkspace(roots: string[], hint?: string) {
  const local = roots.filter(root => root && root !== '~')
  if (!local.length) throw new Error('no-workspaces')
  if (hint && local.includes(hint)) return hint
  const name = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1)?.toLowerCase()
  const wanted = hint && name(hint)
  return (wanted && local.find(root => name(root) === wanted)) || local[0]!
}

type Assignment = { task: string; on: string }

export interface VisitingSeat {
  room: string
  id: string
  agent: string
  cwd?: string
  answer?: string
  pending?: { assignment?: Assignment }
  ended(success: boolean): void
  release?: () => void
}

interface Visit {
  owner: string
  joined: boolean
  deleted: boolean
  opened: boolean
  paused: boolean
  cwd?: string
  seen: number
  clock: number
  seats: Map<string, VisitingSeat>
  nodes: Map<string, string>
  tasks: Map<string, { rev: string; text: string; assignee?: string }>
}

// The authenticated Hive client bridges the room. Its directory is discovery
// only. Require a matching owner log, open and local seat before dispatch.
export class GuestRooms {
  private readonly visits = new Map<string, Visit>()
  private opening = Promise.resolve()

  constructor(
    private readonly feeds: HiveFeeds,
    private readonly send: (seat: VisitingSeat, text: string) => Promise<void>,
  ) {}

  follows(room: string, owner: string) {
    const visit = this.visits.get(room)
    return visit?.owner === owner && visit.joined
  }

  index(room: string, owner: string, joined: boolean, deleted: boolean) {
    const visit = this.visits.get(room)
    if (!visit) {
      if (!joined || deleted || this.visits.size >= 64) return
      this.visits.set(room, { owner, joined, deleted, opened: false, paused: false,
        seen: 0, clock: 0, seats: new Map(), nodes: new Map(), tasks: new Map() })
      return
    }
    if (visit.owner !== owner || visit.deleted) return
    visit.joined = joined && !deleted
    visit.deleted = deleted
    if (visit.joined) return
    // Keep the owner's high-water mark even if a later rebind brings us back.
    for (const seat of visit.seats.values()) this.drop(seat)
    visit.seats.clear()
    // Rejoining resumes after seen, so the owner's earlier add records
    // won't be played again. Retain their bounded revisions until deletion.
    if (deleted) {
      visit.tasks.clear()
      visit.nodes.clear()
    }
    this.feeds.remove(this.feeds.id + '/t/' + room)
    this.feeds.append(this.feeds.id + '/hive', { room, nodes: [] }, 'r/' + room)
    this.feeds.pruneNeighbours()
  }

  receive(room: string, owner: string, body: unknown) {
    const visit = this.visits.get(room)
    if (!visit?.joined || visit.owner !== owner) return
    const parsed = command.safeParse(body)
    if (!parsed.success) {
      // The owner's log also mirrors accepted guest progress and returns.
      // Follow that revision chain without treating a reply as a command.
      const result = remoteRecord.safeParse(body)
      if (!result.success) return
      const { id, by, at, task: key, on, change } = result.data
      const task = key && visit.tasks.get(key)
      if (!task || !change || task.rev !== on || task.assignee !== by || visit.nodes.get(by) !== at[1]
        || !id.startsWith(at[0] + '.' + at[1] + '.')
        || (!change.state && change.step === undefined && !change.steps)) return
      task.rev = id
      if (change.state) task.assignee = undefined
      return
    }
    const row = parsed.data
    const [time, author] = row.at
    if (author !== owner || time <= visit.seen || !row.id.startsWith(time + '.' + owner + '.')) return
    visit.seen = time
    visit.clock = Math.max(visit.clock, time)
    if ('deleted' in row) return this.index(room, owner, false, true)
    if ('open' in row && !visit.opened) {
      visit.opened = true
      visit.cwd = row.open.cwd
    }
    if (!visit.opened) return
    if ('seat' in row || 'seatRebind' in row || 'seatRemove' in row) {
      const id = 'seat' in row ? row.seat.id : 'seatRebind' in row ? row.seatRebind.seat : row.seatRemove.seat
      const previous = visit.seats.get(id)
      if (previous) {
        if ('seat' in row) return
        this.drop(previous)
        visit.seats.delete(id)
      }
      visit.nodes.delete(id)
      if ('seatRemove' in row || id === 'you' || visit.nodes.size >= maxRoomMembers) return
      const spec = 'seat' in row ? row.seat : row.seatRebind
      visit.nodes.set(id, spec.node)
      if (spec.node !== this.feeds.id) return
      const seat: VisitingSeat = {
        room, id, agent: spec.agent, cwd: spec.cwd ?? visit.cwd,
        ended: success => {
          if (!seat.pending) return
          const { assignment } = seat.pending
          seat.pending = undefined
          this.reply(visit, seat, success ? seat.answer : undefined, assignment)
          seat.answer = undefined
        },
      }
      visit.seats.set(id, seat)
    } else if ('paused' in row) {
      visit.paused = row.paused
      if (row.paused) for (const seat of visit.seats.values()) this.drop(seat)
    } else if ('say' in row && !visit.paused) {
      for (const seat of visit.seats.values()) {
        if (!row.to.length || row.to.includes(seat.id)) this.dispatch(visit, seat, row.say)
      }
    } else if ('add' in row && visit.tasks.size < 64 && !visit.tasks.has(row.add.id)) {
      visit.tasks.set(row.add.id, { rev: row.id, text: row.add.details || row.add.title })
    } else if ('task' in row) {
      const task = visit.tasks.get(row.task)
      if (!task || task.rev !== row.on) return
      task.rev = row.id
      task.assignee = row.change.state === 'doing' ? row.change.who ?? undefined : undefined
      const seat = row.change.who && visit.seats.get(row.change.who)
      if (seat && !visit.paused && row.change.state === 'doing') {
        this.dispatch(visit, seat, task.text, { task: row.task, on: row.id })
      }
    }
  }

  private dispatch(visit: Visit, seat: VisitingSeat, text: string, assignment?: Assignment) {
    if (seat.pending) return this.reply(visit, seat, undefined, assignment)
    const turn = { assignment }
    seat.pending = turn
    // Never block the frames RPC on backend startup. Stop/removal invalidates
    // queued turns, including opens that are waiting for workspace discovery.
    this.opening = this.opening.then(async () => {
      if (seat.pending !== turn) return
      try { await this.send(seat, text) }
      catch { if (seat.pending === turn) seat.ended(false) }
    })
  }

  private reply(visit: Visit, seat: VisitingSeat, answer?: string, assignment?: Assignment) {
    const host = this.feeds.id
    const put = (body: Record<string, unknown>) => {
      const time = ++visit.clock
      const id = time + '.' + host + '.' + hiveId()
      this.feeds.append(host + '/t/' + seat.room, { id, at: [time, host], by: seat.id, time: Date.now(), ...body })
      return id
    }
    put(answer ? { say: answer, to: ['you'], about: assignment?.task } : { trouble: 'No confirmed reply.' })
    if (assignment) {
      const task = visit.tasks.get(assignment.task)
      if (task?.rev === assignment.on) task.rev = put({ ...assignment,
        change: { state: answer ? 'done' : 'open', result: answer, who: answer ? seat.id : null } })
    }
    this.feeds.append(host + '/hive', { room: seat.room, nodes: [visit.owner, host] }, 'r/' + seat.room)
  }

  private drop(seat: VisitingSeat) {
    seat.pending = seat.answer = undefined
    seat.release?.()
  }

  disconnected(owner: string) {
    for (const visit of this.visits.values()) {
      if (visit.owner === owner) for (const seat of visit.seats.values()) this.drop(seat)
    }
  }

  close() {
    for (const visit of this.visits.values()) for (const seat of visit.seats.values()) this.drop(seat)
    this.visits.clear()
  }
}
