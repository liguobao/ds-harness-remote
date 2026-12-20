import { timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { guestProof, type GuestPolicy } from './guest-policy.js'
import { hiveId, nodeName, type HiveFeeds } from './feed.js'
import { agentId, maxRoomMembers } from './room.js'

const proof = z.string().regex(/^[a-f0-9]{64}$/)
const clock = z.number().int().positive().max(1e12)
const invitation = z.object({
  revision: clock,
  seats: z.array(z.tuple([nodeName, nodeName, agentId, nodeName])).max(maxRoomMembers),
  proof,
})
const command = z.object({
  id: nodeName, at: z.tuple([clock, nodeName]), by: z.literal('you'), proof,
}).and(z.union([
  z.object({ say: z.string().min(1).max(16384), to: z.array(nodeName).min(1).max(maxRoomMembers),
    start: z.literal(false), about: z.never().optional() }),
  z.object({ task: nodeName, assignment: nodeName, title: z.string().min(1).max(512) }),
  z.object({ paused: z.literal(true) }),
]))

type Assignment = { task: string; on: string }

export interface VisitingSeat {
  room: string
  id: string
  agent: string
  binding: string
  answer?: string
  pending?: { assignment?: Assignment }
  ended(success: boolean): void
  release?: () => void
}

interface Visit {
  owner: string
  revision: number
  seen: number
  clock: number
  seats: Map<string, VisitingSeat>
}

export class GuestRooms {
  // Retain the high-water marks after departure until the connection closes.
  private readonly visits = new Map<string, Visit>()
  private opening = Promise.resolve()

  constructor(
    private readonly feeds: HiveFeeds,
    private readonly policy: GuestPolicy,
    private readonly send: (seat: VisitingSeat, cwd: string, text: string) => Promise<void>,
  ) {}

  private valid(owner: string, room: string, tag: string, fields: unknown[]) {
    return timingSafeEqual(Buffer.from(tag), Buffer.from(guestProof(this.policy.key, owner, room, fields)))
  }

  follows(room: string, owner: string) {
    const visit = this.visits.get(room)
    return visit?.owner === owner && visit.seats.size > 0
  }

  index(room: string, owner: string, raw: unknown) {
    const parsed = invitation.safeParse(raw)
    if (!parsed.success) return
    const { revision, seats, proof } = parsed.data
    if (!this.valid(owner, room, proof, ['seats', revision, seats])) return
    const mine = seats.filter(([, node]) => node === this.feeds.id)
    let visit = this.visits.get(room)
    if (!visit) {
      if (!mine.length || this.visits.size >= 64) return
      visit = { owner, revision: 0, seen: 0, clock: 0, seats: new Map() }
      this.visits.set(room, visit)
    }
    if (owner !== visit.owner || revision <= visit.revision) return
    visit.revision = revision
    visit.seen = Math.max(visit.seen, revision)
    for (const [id, seat] of visit.seats) {
      if (mine.some(([name, , agent, binding]) => name === id && agent === seat.agent && binding === seat.binding)) continue
      this.drop(seat)
      visit.seats.delete(id)
    }
    for (const [id, , agent, binding] of mine) {
      if (visit.seats.has(id)) continue
      const seat: VisitingSeat = {
        room, id, agent, binding,
        ended: success => {
          if (!seat.pending) return
          const { assignment } = seat.pending
          seat.pending = undefined
          this.reply(visit, seat, success ? seat.answer : undefined, assignment)
          seat.answer = undefined
        },
      }
      visit.seats.set(id, seat)
    }
    if (!mine.length) {
      this.feeds.remove(this.feeds.id + '/t/' + room)
      this.feeds.append(this.feeds.id + '/hive', { room, nodes: [] }, 'r/' + room)
    }
    this.feeds.pruneNeighbours()
  }

  receive(room: string, owner: string, body: unknown) {
    const visit = this.visits.get(room)
    if (!visit || visit.owner !== owner) return
    const parsed = command.safeParse(body)
    if (!parsed.success) return
    const row = parsed.data
    const [time, author] = row.at
    if (author !== owner || time <= visit.seen) return
    const action = 'say' in row ? ['say', row.to, row.say]
      : 'task' in row ? ['assign', row.task, row.assignment, row.title] : ['stop']
    if (!this.valid(owner, room, row.proof, [visit.revision, time, row.id, ...action])) return
    visit.seen = time
    visit.clock = Math.max(visit.clock, time)
    for (const seat of visit.seats.values()) {
      if ('paused' in row) {
        this.drop(seat)
        continue
      }
      if ('say' in row ? !row.to.includes(seat.id) : row.assignment !== seat.id) continue
      const assignment = 'task' in row ? { task: row.task, on: row.id } : undefined
      const text = 'say' in row ? row.say : row.title
      if (seat.pending) {
        this.reply(visit, seat, undefined, assignment)
        continue
      }
      const turn = { assignment }
      seat.pending = turn
      // Do not block the phone's frames RPC on backend startup. Serialize
      // session creation and invalidate queued work on stop or seat removal.
      this.opening = this.opening.then(async () => {
        if (seat.pending !== turn) return
        try { await this.send(seat, this.policy.workspace, text) }
        catch { if (seat.pending === turn) seat.ended(false) }
      })
    }
  }

  private reply(visit: Visit, seat: VisitingSeat, answer?: string, assignment?: Assignment) {
    const host = this.feeds.id
    const put = (body: Record<string, unknown>) => {
      const time = ++visit.clock
      this.feeds.append(host + '/t/' + seat.room, {
        id: time + '.' + host + '.' + hiveId(), at: [time, host], by: seat.id, time: Date.now(), ...body,
      })
    }
    put(answer ? { say: answer, to: ['you'], about: assignment?.task } : { trouble: 'No confirmed reply.' })
    if (assignment) put({ ...assignment, change: { state: answer ? 'done' : 'open', result: answer, who: answer ? seat.id : null } })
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
