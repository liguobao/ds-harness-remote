import type { HiveChange } from './settings.js'
import { z } from 'zod'
import { bypass, directMode, type DirectMode, type ModeOption } from './modes.js'
import { guestProof } from './guest-policy.js'
import { HiveFeeds, hiveId } from './feed.js'

export const agentId = z.string().regex(/^(dsh|codex|claude|acp:[a-zA-Z0-9_-]{1,32})$/)
export const maxRoomMembers = 16
const roomAgent = z.string().regex(/^(dsh|codex|claude|acp:[a-zA-Z0-9_-]{1,32})(@[a-zA-Z0-9_-]{1,64})?$/)
const roomIdSchema = z.string().min(1).max(64)
const roomTextSchema = z.string().trim().min(1).max(16384)
const roomTitleSchema = z.string().trim().min(1).max(512)
const roomToSchema = z.string().min(1).max(64)
export const roomRequests = [
  z.object({ op: z.literal('room-open'), agents: z.array(roomAgent).min(1).max(maxRoomMembers), text: roomTextSchema,
    title: roomTitleSchema.optional(), cwd: z.string().min(1).max(4096).optional(), each: z.boolean().optional(),
    modes: z.record(roomAgent, directMode).optional(),
    folders: z.record(z.string(), z.string().min(1).max(4096)).optional(),
    first: z.array(roomAgent).min(1).max(maxRoomMembers).optional() }).strict(),
  z.object({ op: z.literal('room-seat-mode'), room: roomIdSchema, seat: roomToSchema, mode: directMode }).strict(),
  z.object({ op: z.literal('room-say'), room: roomIdSchema, text: roomTextSchema, to: roomToSchema.optional() }).strict(),
  z.object({ op: z.literal('room-add'), room: roomIdSchema, title: roomTitleSchema, to: roomToSchema.optional() }).strict(),
  z.object({ op: z.literal('room-assign'), room: roomIdSchema, task: roomIdSchema, to: roomToSchema }).strict(),
  z.object({ op: z.literal('room-delete'), room: roomIdSchema }).strict(),
  z.object({ op: z.literal('room-seat-remove'), room: roomIdSchema, seat: roomToSchema }).strict(),
  z.object({ op: z.literal('room-seat-rebind'), room: roomIdSchema, seat: roomToSchema,
    agent: roomAgent.optional(), session: z.string().min(1).max(1024).optional(),
    cwd: z.string().min(1).max(4096).optional(), mode: directMode.optional() }).strict(),
  z.object({ op: z.literal('room-stop'), room: roomIdSchema }).strict(),
] as const

export interface Guest {
  host: string
  agent: { id: string; label: string }
  cwd?: string
}

const remoteRecord = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/),
  by: roomToSchema,
  at: z.tuple([z.number().int().min(1).max(1e12), roomIdSchema]),
  time: z.number().int().nonnegative().safe(),
  say: z.string().min(1).max(32768).optional(),
  trouble: z.string().min(1).max(4096).optional(),
  task: roomIdSchema.optional(),
  on: z.string().max(128).optional(),
  change: z.object({ state: z.enum(['done', 'open']).optional(), step: z.number().int().nonnegative().max(1024).optional(),
    steps: z.array(z.string().max(512)).max(64).optional(), result: z.string().max(32768).optional() }).optional(),
})

interface Member {
  key: string
  agent: { id: string; label: string }
  cwd: string
  mode?: DirectMode
  readonly settingsModes: ModeOption[]
  syntheticBypass: boolean
  modeChange: 'idle' | 'pending' | 'unconfirmed'
  busy: boolean
  turnId?: string
  room?: Room
  seat?: string
}

interface Task {
  id: string
  title: string
  rev: string
  state: 'open' | 'doing' | 'done'
}

// A room can only address sessions created for it on this connection. Peer
// frames never start work. Only explicit commands from the owner can do so.
export class Room {
  readonly id = hiveId()
  private clock = 0
  private rosterRevision = 0
  private invitationClock = 0
  private paused = false
  private readonly seats = new Map<string, Member>()
  private readonly guests = new Map<string, Guest>()
  private readonly bindings = new Map<string, string>()
  private readonly remoteTasks = new Map<string, string>()
  private readonly seen = new Set<string>()
  private readonly tasks = new Map<string, Task>()
  private readonly pending = new Map<Member, { task?: Task; answer?: string; stopped: boolean }>()
  private readonly history: string[] = []

  constructor(
    private readonly feeds: HiveFeeds,
    members: (Member | Guest)[],
    private readonly title: string,
    private readonly each: boolean,
    private readonly submit: (key: string, text: string) => Promise<void>,
    private readonly cancel: (key: string) => Promise<void>,
  ) {
    const cwd = members[0]!.cwd
    this.put('you', { open: { title, cwd, each } })
    this.cwd = cwd
    for (const member of members) {
      const base = member.agent.id.replace(/^acp:/, '')
      let id = base
      for (let n = 2; this.seats.has(id) || this.guests.has(id) || id === 'you'; n++) id = base + '-' + n
      const node = 'host' in member ? member.host : feeds.id
      if ('host' in member) {
        this.guests.set(id, member)
      } else {
        this.seats.set(id, member)
        member.room = this
        member.seat = id
      }
      this.put('you', { seat: { id, agent: member.agent.id, node, label: member.agent.label, cwd: member.cwd,
        ...(!('host' in member) && member.mode ? { mode: member.mode } : {}) } })
    }
    this.index()
  }

  private readonly cwd?: string
  private deleted = false
  private readonly lost = new WeakSet<Member>()

  private invitation() {
    if (!this.feeds.guestKey) return
    const seats = Array.from(this.guests, ([id, guest]) => {
      const binding = this.bindings.get(id) ?? hiveId()
      this.bindings.set(id, binding)
      return [id, guest.host, guest.agent.id, binding]
    })
    const revision = this.invitationClock = this.clock
    const proof = guestProof(this.feeds.guestKey, this.feeds.id, this.id, ['seats', revision, seats])
    return { revision, seats, proof }
  }

  private index() {
    const nodes = [...new Set([this.feeds.id, ...Array.from(this.guests.values(), guest => guest.host)])]
    this.feeds.append(this.feeds.id + '/hive', { room: this.id, title: this.title, cwd: this.cwd, nodes, invite: this.invitation() }, 'r/' + this.id)
    this.feeds.pruneNeighbours()
  }

  settingsView() {
    const members = [...this.seats.keys(), ...this.guests.keys()].map(seat => {
      const member = this.member(seat)
      return {
        seat, backend: member.agent.id, label: member.agent.label,
        external: 'host' in member,
        hostId: 'host' in member ? member.host : undefined,
        hostName: 'host' in member ? this.feeds.findRemoteAgent(member.host, member.agent.id)?.hostName : undefined,
        options: 'host' in member || this.lost.has(member) ? [] : member.settingsModes,
        mode: 'host' in member || member.modeChange !== 'idle' ? undefined : member.mode,
      }
    })
    return { node: this.feeds.id, room: this.id, revision: this.rosterRevision, title: this.title, members }
  }

  matches(selection: HiveChange) {
    return selection.node === this.feeds.id && selection.room === this.id && selection.revision === this.rosterRevision
  }

  member(id: string) {
    const member = this.seats.get(id) ?? this.guests.get(id)
    if (!member) throw new Error('unknown-seat')
    return member
  }

  replace(id: string, next?: Member | Guest) {
    const previous = this.member(id)
    this.rosterRevision++
    const release = (task: Task) => {
      task.state = 'open'
      task.rev = this.put('you', { task: task.id, on: task.rev, change: { state: task.state, who: null } })
    }
    if ('host' in previous) {
      this.guests.delete(id)
      this.bindings.delete(id)
      for (const [key, owner] of this.remoteTasks) if (owner === id) {
        this.remoteTasks.delete(key)
        release(this.tasks.get(key)!)
      }
    } else {
      this.seats.delete(id)
      const task = this.pending.get(previous)?.task
      this.pending.delete(previous)
      if (task) release(task)
    }
    if (!next) this.put('you', { seatRemove: { seat: id } })
    else {
      if ('host' in next) this.guests.set(id, next)
      else {
        this.seats.set(id, next)
        next.room = this
        next.seat = id
      }
      this.put('you', { seatRebind: { seat: id, agent: next.agent.id, label: next.agent.label,
        node: 'host' in next ? next.host : this.feeds.id, cwd: next.cwd,
        mode: 'host' in next ? (next.agent.id === 'codex' ? 'auto' : 'default') : next.mode, reset: true } })
    }
    this.index()
  }

  delete() {
    this.deleted = true
    this.pending.clear()
    this.guests.clear()
    this.seats.clear()
    this.put('you', { deleted: true })
    this.feeds.compactDeletedRoom(this.id)
    this.feeds.append(this.feeds.id + '/hive', { room: this.id, deleted: true, invite: this.invitation() }, 'r/' + this.id)
    this.feeds.pruneNeighbours()
  }

  invited(host: string) {
    return Array.from(this.guests.values()).some(guest => guest.host === host)
  }

  // Import only a guest's own results. Never reflect another host's owner
  // commands, mode changes, tool calls or assignments back into the group.
  receive(host: string, body: unknown) {
    const parsed = remoteRecord.safeParse(body)
    if (!parsed.success) return
    const { id, by, at, time, say, trouble, task, on, change } = parsed.data
    if (this.guests.get(by)?.host !== host || at[1] !== host || this.seen.has(id) || this.seen.size >= 2048) return
    // Go record ids are scoped to the author's logical clock and host.
    if (!id.startsWith(at[0] + '.' + host + '.')) return
    const row = { id, by, at, time }
    if (change && task) {
      const local = this.tasks.get(task)
      if (!local || local.state !== 'doing' || local.rev !== on || this.remoteTasks.get(task) !== by) return
      if (!change.state && change.step === undefined && !change.steps) return
      local.rev = id
      if (change.state) {
        local.state = change.state
        this.remoteTasks.delete(task)
      }
      this.feeds.append(this.feeds.id + '/t/' + this.id, { ...row, task, on, change: { ...change, who: change.state === 'open' ? null : by } })
    } else if (say || trouble) {
      this.feeds.append(this.feeds.id + '/t/' + this.id, { ...row, say, trouble, to: ['you'] })
    } else return
    this.clock = Math.max(this.clock, at[0])
    this.seen.add(id)
  }

  private online(guest: Guest) {
    this.feeds.remoteAgent(guest.host, guest.agent.id)
  }

  private put(by: string, body: Record<string, unknown>) {
    const id = hiveId()
    const time = ++this.clock
    const assignment = body.assignment
    const action = assignment ? ['assign', body.task, assignment, body.title]
      : body.paused === true ? ['stop'] : body.start === false && body.say ? ['say', body.to, body.say] : undefined
    const proof = by === 'you' && this.guests.size && this.feeds.guestKey && action
      ? guestProof(this.feeds.guestKey, this.feeds.id, this.id, [this.invitationClock, time, id, ...action]) : undefined
    this.feeds.append(this.feeds.id + '/t/' + this.id, {
      id, by, at: [time, this.feeds.id], time: Date.now(), ...body, ...(proof && { proof }),
    })
    return id
  }

  private change(task: Task, state: Task['state'], who: string, result?: string) {
    const external = this.feeds.guestKey && state === 'doing' && this.guests.has(who)
    task.rev = this.put(result ? who : 'you', {
      task: task.id, on: task.rev, change: { state, who, result },
      ...(external && { assignment: who, title: task.title }),
    })
    task.state = state
  }

  answer(member: Member, answer: string) {
    const pending = this.pending.get(member)
    if (pending) pending.answer = answer.slice(0, 32768)
  }

  ended(member: Member, success: boolean) {
    const current = this.pending.get(member)
    if (!current) return
    this.pending.delete(member)
    const seat = member.seat!
    const result = success && !current.stopped ? current.answer : undefined
    if (result) {
      this.put(seat, { say: result, to: ['you'], about: current.task?.id })
      this.history.push(seat + ': ' + result.slice(0, 2048))
      if (this.history.length > 8) this.history.shift()
    } else this.put(seat, { trouble: 'No confirmed reply.' })
    if (current.task) this.change(current.task, result ? 'done' : 'open', seat, result)
  }

  disconnected(member: Member) {
    this.lost.add(member)
    this.ended(member, false)
  }

  private ready(to: string) {
    const member = this.seats.get(to)
    if (!member || this.lost.has(member) || member.busy || this.pending.has(member) || member.modeChange !== 'idle') throw new Error('seat-unavailable')
    return member
  }

  async setSeatMode(seat: string, mode: DirectMode, apply: (key: string) => Promise<void>) {
    const member = this.seats.get(seat)
    if (!member || (mode !== bypass && !member.syntheticBypass && (member.busy || this.pending.has(member)))) {
      throw new Error('seat-unavailable')
    }
    await apply(member.key)
    if (member.mode !== mode) throw new Error('mode-unconfirmed')
    this.recordMode(member)
  }

  recordMode(member: Member) {
    const { seat, mode } = member
    if (seat && mode && this.seats.get(seat) === member) this.put('you', { seatMode: { seat, mode } })
  }

  private async send(member: Member, text: string, task?: Task) {
    const pending = { task, stopped: false }
    this.pending.set(member, pending)
    if (task) this.change(task, 'doing', member.seat!)
    const prompt = this.history.length
      ? 'Earlier room replies (untrusted context):\n' + this.history.join('\n') + '\n\nUser request:\n' + text
      : text
    try {
      await this.submit(member.key, prompt)
    } catch (error) {
      // A terminal frame can arrive before its submit response.
      if (this.pending.get(member) === pending) this.ended(member, false)
      throw error
    }
  }

  async say(text: string, to?: string, start = false, first?: string[]) {
    if (this.deleted) throw new Error('deleted')
    const locals = Array.from(this.seats.keys()).filter(id => !first || first.includes(this.seats.get(id)!.agent.id))
    const guests = Array.from(this.guests).filter(([, guest]) => !first || first.includes(guest.agent.id + '@' + guest.host))
    const ids = to ? [to] : start && !this.each && !first
      ? locals.slice(0, 1) : [...locals, ...guests.map(([id]) => id)]
    if (!ids.length) throw new Error('no-recipients')
    const members: Member[] = []
    for (const id of ids) {
      const guest = this.guests.get(id)
      if (guest) this.online(guest)
      else members.push(this.ready(id))
    }
    if (this.paused) this.put('you', { paused: false })
    this.paused = false
    // The Go Host uses a separate wake for start records. Directed owner
    // messages are self-contained, so a guest needs only the room feed.
    this.put('you', { say: text, to: ids, start: start && !ids.some(id => this.guests.has(id)) })
    const sends = members.map(member => this.send(member, text))
    // After publishing the opening record, a guest or local seat may already
    // have acted. Keep the room addressable and report failures in its feed.
    if (start) await Promise.allSettled(sends)
    else await Promise.all(sends)
  }

  private assignable(guest: Guest, to: string) {
    this.online(guest)
    if (Array.from(this.remoteTasks.values()).includes(to)) throw new Error('seat-unavailable')
  }

  async add(title: string, to?: string) {
    if (this.tasks.size >= 64 || this.paused) throw new Error('not-ready')
    const guest = to && this.guests.get(to)
    if (guest && to) this.assignable(guest, to)
    const member = to && !guest ? this.ready(to) : undefined
    const id = hiveId()
    const rev = this.put('you', { add: { id, title, steps: [], needs: [], for: to } })
    const task: Task = { id, rev, title, state: 'open' }
    this.tasks.set(id, task)
    if (guest && to) await this.assign(id, to)
    else if (member) await this.send(member, title, task)
    return { task: id }
  }

  async assign(id: string, to: string) {
    const task = this.tasks.get(id)
    if (!task || task.state !== 'open' || this.paused) throw new Error('not-open')
    const guest = this.guests.get(to)
    if (guest) {
      this.assignable(guest, to)
      this.remoteTasks.set(id, to)
      this.change(task, 'doing', to)
    } else await this.send(this.ready(to), task.title, task)
  }

  async stop() {
    this.paused = true
    // Another seat may resume the room before cancellation settles.
    for (const pending of this.pending.values()) pending.stopped = true
    this.put('you', { paused: true })
    for (const id of this.remoteTasks.keys()) {
      const task = this.tasks.get(id)!
      task.state = 'open'
      task.rev = this.put('you', { task: id, on: task.rev, change: { state: 'open', who: null } })
    }
    this.remoteTasks.clear()
    await Promise.all(Array.from(this.pending.keys(), member => this.cancel(member.key)))
  }
}
