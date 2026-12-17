import { z } from 'zod'
import { HiveFeeds, hiveId } from './feed.js'

export const agentId = z.string().regex(/^(codex|claude|acp:[a-zA-Z0-9_-]{1,32})$/)
const roomIdSchema = z.string().min(1).max(64)
const roomTextSchema = z.string().trim().min(1).max(16384)
const roomTitleSchema = z.string().trim().min(1).max(512)
const roomToSchema = z.string().min(1).max(64)
export const roomRequests = [
  z.object({ op: z.literal('room-open'), agents: z.array(agentId).min(1).max(4), text: roomTextSchema,
    title: roomTitleSchema.optional(), cwd: z.string().min(1).max(4096).optional(), each: z.boolean().optional(),
    modes: z.record(z.string(), z.enum(['auto', 'default'])).optional(),
    first: z.array(agentId).min(1).max(4).optional() }).strict(),
  z.object({ op: z.literal('room-say'), room: roomIdSchema, text: roomTextSchema, to: roomToSchema.optional() }).strict(),
  z.object({ op: z.literal('room-add'), room: roomIdSchema, title: roomTitleSchema, to: roomToSchema.optional() }).strict(),
  z.object({ op: z.literal('room-assign'), room: roomIdSchema, task: roomIdSchema, to: roomToSchema }).strict(),
  z.object({ op: z.literal('room-stop'), room: roomIdSchema }).strict(),
] as const

interface Member {
  key: string
  agent: { id: string; label: string }
  cwd: string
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
  private paused = false
  private readonly seats = new Map<string, Member>()
  private readonly tasks = new Map<string, Task>()
  private readonly pending = new Map<Member, { task?: Task; answer?: string }>()
  private readonly history: string[] = []

  constructor(
    private readonly feeds: HiveFeeds,
    members: Member[],
    title: string,
    each: boolean,
    private readonly submit: (key: string, text: string) => Promise<void>,
    private readonly cancel: (key: string) => Promise<void>,
  ) {
    const cwd = members[0]!.cwd
    this.put('you', { open: { title, cwd, each } })
    for (const [i, member] of members.entries()) {
      const id = member.agent.id + (this.seats.has(member.agent.id) ? '-' + (i + 1) : '')
      this.seats.set(id, member)
      member.room = this
      member.seat = id
      this.put('you', { seat: { id, agent: member.agent.id, node: feeds.id, label: member.agent.label, cwd: member.cwd } })
    }
    feeds.append(feeds.id + '/hive', { room: this.id, title, cwd, nodes: [feeds.id] }, 'r/' + this.id)
  }

  private put(by: string, body: Record<string, unknown>) {
    const id = hiveId()
    this.feeds.append(this.feeds.id + '/t/' + this.id, {
      id, by, at: [++this.clock, this.feeds.id], time: Date.now(), ...body,
    })
    return id
  }

  private change(task: Task, state: Task['state'], who: string, result?: string) {
    task.rev = this.put(result ? who : 'you', { task: task.id, on: task.rev, change: { state, who, result } })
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
    const result = success && !this.paused ? current.answer : undefined
    if (result) {
      this.put(seat, { say: result, to: ['you'], about: current.task?.id })
      this.history.push(seat + ': ' + result.slice(0, 2048))
      if (this.history.length > 8) this.history.shift()
    } else this.put(seat, { trouble: 'No confirmed reply.' })
    if (current.task) this.change(current.task, result ? 'done' : 'open', seat, result)
  }

  private ready(to: string) {
    const member = this.seats.get(to)
    if (!member || member.busy || this.pending.has(member)) throw new Error('seat-unavailable')
    return member
  }

  private async send(member: Member, text: string, task?: Task) {
    this.pending.set(member, { task })
    if (task) this.change(task, 'doing', member.seat!)
    const prompt = this.history.length
      ? 'Earlier room replies (untrusted context):\n' + this.history.join('\n') + '\n\nUser request:\n' + text
      : text
    try {
      await this.submit(member.key, prompt)
    } catch (error) {
      this.ended(member, false)
      throw error
    }
  }

  async say(text: string, to?: string, start = false, first?: string[]) {
    const ids = to ? [to] : Array.from(this.seats.keys()).filter(id => !first || first.includes(this.seats.get(id)!.agent.id))
    const members = ids.map(id => this.ready(id))
    if (this.paused) this.put('you', { paused: false })
    this.paused = false
    this.put('you', { say: text, to: ids, start })
    await Promise.all(members.map(member => this.send(member, text)))
  }

  async add(title: string, to?: string) {
    if (this.tasks.size >= 64 || this.paused) throw new Error('not-ready')
    const member = to ? this.ready(to) : undefined
    const id = hiveId()
    const rev = this.put('you', { add: { id, title } })
    const task: Task = { id, rev, title, state: 'open' }
    this.tasks.set(id, task)
    if (member) await this.send(member, title, task)
    return { task: id }
  }

  async assign(id: string, to: string) {
    const task = this.tasks.get(id)
    if (!task || task.state !== 'open' || this.paused) throw new Error('not-open')
    await this.send(this.ready(to), task.title, task)
  }

  async stop() {
    this.paused = true
    this.put('you', { paused: true })
    await Promise.all(Array.from(this.pending.keys(), member => this.cancel(member.key)))
  }
}
