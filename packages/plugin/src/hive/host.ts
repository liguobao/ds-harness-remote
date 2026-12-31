import { randomUUID } from 'node:crypto'
import { MAX_SECURE_MESSAGE_BYTES } from '@ds-harness-remote/protocol'
import { NotLive } from './not-live.js'
import { z } from 'zod'
import type { AgentAcpFrameData, AgentAcpStreamClosedData, CodexAppFrameData, CodexAppStreamClosedData } from '@ds-harness-remote/protocol'
import type { AcpPeerBridge } from '../acp/peer-bridge.js'
import { acpBackendLabel } from '../acp/virtual-catalog.js'
import { extractText, piPromptOutcome } from '../acp/virtual-contract.js'
import type { CodexPeerBridge } from '../codex/peer-bridge.js'
import type { SafeLogger } from '../logging.js'
import { array, record, string, type JsonRecord } from '../virtual-harness-core.js'
import { codexHistoryPages } from '../codex/thread-pages.js'
import { CODEX_HISTORY_PAGE_MAX_MESSAGES } from '../codex/virtual-values.js'
import { goAcpHistory, goCodexHistory, restorePromptIds } from './history.js'
import { HiveFeeds, hiveId, nodeName } from './feed.js'
import { ChooseWorkspace, createDsh, dshWorkspaces, DshSession, type DshCarrier } from './dsh.js'
import { acceptsMode, acpModeCatalog, bypass, goOptions, isOrdinaryToolPermission, codexOptions, confirmedCodexMode, directMode, type DirectMode, type ModeOption } from './modes.js'
import { Room, agentId, maxRoomMembers, roomRequests, type Guest } from './room.js'
import { GuestRooms, guestWorkspace, type VisitingSeat } from './guest.js'
import type { HiveChange } from './settings.js'

import { DraftDelivery } from '../codex/visible-drafts.js'
import { archivedCodexPrefix, CodexObservers } from './codex-observers.js'
import { CodexSubmissions, SubmissionUnknown, type Submission } from './codex-submissions.js'

const maxDirectSessions = 8
const hiveKey = z.string().min(1).max(256)
// ACP native ids can occupy all 256 characters before Go adds the backend.
const hiveSessionKey = z.union([hiveKey, z.string().max(293).regex(/^(claude|acp:[a-zA-Z0-9_-]{1,32})\/.{1,256}$/)])
const hiveFolder = z.string().min(1).max(4096)
const lang = z.string().max(32).optional()
// Go echoes the option id from permission.request. Older clients send only
// the kind. Never pass a client-supplied option id to an ACP process.
const onceDecision = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('allow-once'), optionId: z.literal('allow-once').optional() }).strict(),
  z.object({ kind: z.literal('reject'), optionId: z.literal('reject').optional(), message: z.string().max(1024).optional() }).strict(),
])
const hiveRequest = z.discriminatedUnion('op', [
  ...roomRequests,
  // Go sends discovery hints. Remote only lists ready backends and never scans PATH or WSL.
  z.object({ op: z.literal('list'), only: z.array(hiveKey).max(64).optional(), lang, refresh: z.boolean().optional(),
    mode: z.enum(['fast', 'full']).optional(), wsl: z.boolean().optional() }).strict(),
  z.object({ op: z.literal('sessions'), backend: agentId, lang, cwd: hiveFolder.optional() }).strict(),
  z.object({ op: z.literal('preview'), backend: agentId, sessionId: hiveKey, cwd: hiveFolder.optional(),
    limit: z.number().int().positive().optional() }).strict(),
  z.object({ op: z.literal('frames'), node: nodeName, frames: z.unknown() }).strict(),
  z.object({ op: z.literal('open'), backend: agentId, lang, mode: directMode.optional(), feed: z.literal(true), target: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('create'), cwd: hiveFolder.optional() }).strict(),
    z.object({ kind: z.literal('resume'), sessionId: hiveKey, cwd: hiveFolder.optional() }).strict(),
  ]) }).strict(),
  z.object({ op: z.literal('mode'), key: hiveSessionKey, mode: directMode }).strict(),
  z.object({ op: z.literal('attach'), key: hiveSessionKey, feed: z.literal(true) }).strict(),
  z.object({ op: z.literal('close'), key: hiveSessionKey }).strict(),
  z.object({ op: z.literal('submit'), key: hiveSessionKey, placement: z.literal('turn').optional(),
    input: z.object({ text: z.string().min(1).max(64 * 1024), clientMessageId: hiveKey }).strict() }).strict(),
  z.object({ op: z.literal('cancel'), key: hiveSessionKey, target: z.object({ instanceId: hiveKey, turnToken: z.number().int() }).strict().optional() }).strict(),
  z.object({ op: z.literal('ask-answer'), key: hiveSessionKey, ask: hiveKey, option: z.enum(['allow-once', 'reject']),
    text: z.string().max(1024).optional() }).strict(),
  z.object({ op: z.literal('permission'), key: hiveSessionKey, requestId: hiveKey, decision: onceDecision }).strict(),
])
const hiveEnvelope = z.object({ args: z.object({ request: hiveRequest }).strict() }).strict()
const ownerSubscription = z.object({
  args: z.object({ request: z.object({ key: hiveSessionKey }).strict() }).strict(),
}).strict()

// Bound individual frames, not the transcript. A single larger event travels
// alone. The sender awaits the carrier between pages and observes cancellation.
function *ownerPages(prefix: readonly unknown[], tail: readonly unknown[], pageBytes: number) {
  const first = record(tail[0]).seq
  let page: unknown[] = []
  let bytes = 0
  for (const events of [prefix, tail]) {
    for (const event of events) {
      if (events === prefix && typeof first === 'number') {
        const seq = record(event).seq
        if (typeof seq !== 'number' || seq >= first) continue
      }
      const size = Buffer.byteLength(JSON.stringify(event)) + 1
      if (page.length && bytes + size > pageBytes) {
        yield page
        bytes = 0
        page = []
      }
      page.push(event)
      bytes += size
    }
  }
  yield page
}

const hiveSubscription = z.object({
  args: z.object({
    request: z.object({
      node: nodeName,
      hiveOnly: z.boolean().optional(),
    }).strict(),
  }).strict(),
}).strict()
type Peer = Pick<CodexPeerBridge, 'call' | 'openStream' | 'closeStream' | 'respond'> & Partial<Pick<CodexPeerBridge, 'readHiveHistory' | 'probeHiveDesktop' | 'hiveRevision' | 'startHiveTurn' | 'resumeHiveThread'>>
type Claim = NonNullable<ReturnType<CodexObservers['claim']>>
type AcpPeer = Pick<AcpPeerBridge, 'hasStreamFor' | 'call' | 'callHive' | 'openStream' | 'closeStream' | 'respond'>
interface Agent { id: string; label: string; acp?: string }

// Never echo a peer-supplied operation, unknown key, map index or Zod message.
// Only the schema's own field names and fixed classifications may leave here.
function rejectedRequest(payload: unknown, issue: z.core.$ZodIssue, logger?: SafeLogger) {
  const request = record(record(record(payload).args).request)
  const schema = hiveRequest.options.find(option => option.shape.op.value === request.op)
  const operation = schema?.shape.op.value ?? 'unknown'
  const field = Object.keys(schema?.shape ?? {}).find(key => key === issue.path[2]) ?? 'request'
  const reason = issue.code
  // members[] carries the same per-seat fields as the legacy agents[]/modes pairs.
  const member = field === 'members' && typeof issue.path[3] === 'number' ? issue.path[3] : -1
  const memberKey = member >= 0 ? issue.path[4] : undefined
  let hint = 'Unsupported Agent operation or arguments.'
  if (field === 'decision' || (operation === 'ask-answer' && field === 'option')) {
    hint = 'This Host supports Allow once or Reject. Answer each pending request separately.'
  } else if (field === 'mode' || field === 'modes' || memberKey === 'mode') {
    const key = issue.path[3]
    const index = field === 'modes'
      ? (Array.isArray(request.agents)
          ? request.agents.indexOf(key)
          // A seat with its own members[].mode ignores modes[agent], so name one that uses the modes entry.
          : array(request.members).findIndex(seat => {
              const entry = record(seat)
              return entry.agent === key && entry.mode === undefined
            }))
      : member
    hint = (index >= 0 ? `Member #${index + 1}: ` : '') + 'Choose a supported permission mode. Use Default for ACP or DSH and Auto for Codex.'
  } else if ((field === 'agents' || field === 'members' || field === 'first') && reason === 'too_big' && member < 0) {
    hint = `Select at most ${issue.maximum} members.`
  } else if (member >= 0 && reason === 'too_big') {
    // A per-seat string (name/cwd/model/effort/session) hit its own max(), not the seat count.
    hint = `Shorten Member #${member + 1}'s ${string(memberKey) ?? 'field'} to ${issue.maximum} characters or fewer.`
  } else if (field === 'text' && reason === 'too_big') {
    hint = `Shorten the room message to ${issue.maximum} characters or fewer.`
  } else if (field === 'cwd' || field === 'folders' || memberKey === 'cwd') {
    hint = 'Select an existing workspace on the host.'
  } else if (reason === 'custom' && issue.message === 'provide agents or members') {
    hint = 'Use agents or members for the seats of a new room.'
  } else if (field === 'placement') {
    hint = 'Wait for the current turn to finish before sending another message.'
  } else if (field === 'feed') {
    hint = 'Reconnect to Hive in DSH Go before opening this session.'
  } else if (issue.code === 'unrecognized_keys' && (
    (operation === 'room-say' && issue.keys.includes('files')) || (operation === 'submit' && issue.keys.includes('images'))
  )) {
    hint = 'Only text messages are supported here.'
  }
  if (operation !== 'unknown') logger?.warn('hive request rejected', { operation, field, reason })
  return { ok: false as const, error: { code: 'unsupported', message: `${hint} [${operation}.${field}/${reason}]` } }
}

// Codex thread/list uses Unix seconds. Go reads session summaries as epoch
// milliseconds. Preserve timestamps already supplied in milliseconds.
function goCodexUpdatedAt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 8.64e15) return undefined
  return Math.trunc(value < 1e11 ? value * 1000 : value)
}

class ModeUnavailable extends Error {}
class RoomLimit extends Error {}
export { NotLive } from './not-live.js'

class Session {
  readonly key: string
  readonly instanceId: string
  // A live writer can outgrow the transport ring. Keep the original sequence
  // for reattachment until the session closes, never in its public view.
  replay?: unknown[]
  title?: string
  private answer = ''
  readonly streamId = randomUUID()
  readonly approvals = new Map<string, {
    id: string; kind: 'permission'; title: string; text?: string
    options: { id: string; kind: string; label: string }[]
  }>()
  readonly submitted = new Set<string>()
  feed: string
  nativeMode?: DirectMode
  syntheticBypass = false
  bypassGeneration = 0
  settling?: Promise<void>
  dshApproval?: Promise<boolean>
  get mode(): DirectMode | undefined {
    return this.syntheticBypass ? bypass : this.nativeMode ?? (this.agent.acp && !this.options.length ? 'default' : undefined)
  }
  readonly eligible = new Set<string>()
  readonly consumed = new Map<string, string | null>()
  options: ModeOption[] = []
  modeChange: 'idle' | 'pending' | 'unconfirmed' = 'idle'
  native?: DshSession
  room?: Room
  visitor?: VisitingSeat
  seat?: string
  turn = 0
  seq = 0
  // While Codex checks a submit, reserve the writer without publishing a
  // running turn or swallowing a native turn/started from another client.
  pendingSubmit = false
  busy = false
  turnId?: string
  lastTerminal?: string | null
  submission?: Submission
  observing = false
  attempt?: string

  constructor(readonly feeds: HiveFeeds, readonly sessionId: string, readonly cwd: string, readonly agent: Agent) {
    // Go addresses a saved conversation by backend/sessionId. Keep each
    // live incarnation distinct for feed subscriptions and cancellation.
    this.key = hiveSessionKey.parse(agent.id + '/' + sessionId)
    this.instanceId = agent.id === 'dsh' ? this.key : agent.id + '/' + hiveId()
    this.feed = feeds.id + '/s/' + (agent.id === 'dsh' ? this.instanceId : randomUUID())
  }

  get canBypass() {
    // An adapter without a native picker has a local 'default' to return to.
    // Otherwise bypass must always have a confirmed mode to restore mid-turn.
    return this.agent.id === 'dsh' || (!!this.agent.acp && (!this.options.length || this.nativeMode !== undefined))
  }

  private get modeOptions() {
    return this.canBypass ? goOptions(this.options) : this.options
  }

  get settingsModes() {
    if (this.modeChange === 'pending') return []
    return this.modeOptions.filter(({ id }) => {
      if (id === bypass) return this.modeChange === 'idle'
      if (this.syntheticBypass && id === (this.nativeMode ?? 'default')) return true
      return !this.busy && !this.pendingSubmit && !this.approvals.size
    })
  }

  attachment() {
    if (this.agent.id !== 'dsh') this.feeds.allowAttachment(this.feed)
    return this.view()
  }

  view() {
    const options = this.modeOptions
    return { key: this.key, sessionId: this.sessionId, backendId: this.agent.id, cwd: this.cwd, feed: this.feed,
      ...(this.title ? { title: this.title } : {}),
      instanceId: this.instanceId, status: this.busy ? 'running' : 'idle',
      activeTurn: this.busy ? { turnToken: this.turn } : null,
      capabilities: options.length ? { modes: { current: this.mode, options }, syntheticBypass: this.syntheticBypass } : {} }
  }

  emit(type: string, body: JsonRecord = {}) {
    const event = { type, time: Date.now(), seq: ++this.seq, turn: this.turn, ...body }
    this.replay?.push(event)
    this.feeds.append(this.feed, event)
  }

  state() { this.feeds.append(this.feed, { type: 'host.state', ...this.view() }, 'state') }

  finish(kind: string) {
    this.room?.ended(this, kind === 'completed')
    this.visitor?.ended(kind === 'completed')
    this.answer = ''
    this.busy = false
    this.turnId = this.attempt = undefined
    for (const requestId of this.approvals.keys()) this.emit('permission.settled', { requestId, outcome: 'cancelled' })
    this.approvals.clear()
    this.eligible.clear()
    this.emit('turn.end', { reason: { kind } })
    this.state()
  }

  acpFrame(method: string, params: JsonRecord) {
    if (method === 'session/request_permission') {
      const tool = record(params.toolCall)
      const handle = params.requestHandle
      if (typeof handle !== 'string' || !handle || this.approvals.has(handle) || this.consumed.has(handle) ||
        (params.sessionId !== undefined && params.sessionId !== this.sessionId)) return
      if (this.busy && isOrdinaryToolPermission(params)) this.eligible.add(handle)
      this.permission(handle, tool.title, tool.toolCallId, tool.kind, params.options)
      return
    }
    if (method !== 'session/update') return
    const update = record(params.update ?? params)
    const kind = update.sessionUpdate ?? update.type
    if (kind === 'current_mode_update') {
      this.nativeMode = this.options.find(option => option.id === update.currentModeId)?.id
      this.state()
      return
    }
    if (!this.busy) return
    if (kind === 'agent_message_chunk' || kind === 'agent_message') {
      const delta = extractText(update)
      if (!delta) return
      this.answer = (this.answer + delta).slice(-128 * 1024)
      this.delta(String(this.turn), delta)
    } else if (kind === 'prompt_completed' || kind === 'prompt_failed') {
      if (this.answer) this.message(String(this.turn), this.answer)
      const outcome = piPromptOutcome(kind, update)
      this.finish(outcome.kind === 'completed' ? 'completed' : outcome.kind === 'aborted' ? 'cancelled' : 'failed')
    }
  }

  private permission(handle: unknown, title: unknown, callId: unknown, toolName: unknown, upstream?: unknown) {
    if (typeof handle !== 'string' || !handle || this.approvals.has(handle)) return
    const options = [
      { id: 'allow-once', kind: 'allow-once', label: 'Allow once' },
      { id: 'reject', kind: 'reject', label: 'Reject' },
    ].filter(({ kind }) => upstream === undefined || array(upstream).filter(option =>
      record(option).kind === (kind === 'allow-once' ? 'allow_once' : 'reject_once')).length === 1)
    const description = string(title)?.slice(0, 4000)
    this.approvals.set(handle, {
      id: hiveId(), kind: 'permission', title: string(toolName) ?? 'tool', text: description, options,
    })
    this.emit('permission.request', { request: { requestId: handle, toolName: string(toolName) ?? 'tool',
      callId, title: description, description, options } })
  }

  private delta(attemptId: string, text: string) {
    if (this.attempt !== attemptId) {
      this.attempt = attemptId
      this.emit('assistant.attempt.start', { attemptId, step: 1 })
    }
    this.emit('assistant.delta', { attemptId, index: 0, delta: { kind: 'text', text } })
  }

  message(attemptId: string, text: string) {
    this.room?.answer(this, text)
    if (this.visitor?.pending) this.visitor.answer = text.slice(0, 32768)
    this.emit('assistant.message', { canonical: true, attemptId, anchor: attemptId, blocks: [{ type: 'text', text }] })
  }

  frame(method: string, params: JsonRecord) {
    const turn = record(params.turn)
    const turnId = string(params.turnId) ?? string(turn.id)
    if (turnId && this.turnId && turnId !== this.turnId) return
    if (method === 'thread/settings/updated') {
      this.nativeMode = confirmedCodexMode(params)
      this.state()
    } else if (method === 'turn/started') {
      if (!this.busy) {
        if (this.replay) this.observing = true
        this.busy = true
        this.turn++
        this.emit('turn.start', { origin: 'user' })
        this.state()
      }
      this.turnId = turnId
      if (this.submission && turnId) this.submission.nativeId = turnId
    } else if (!this.observing && method.endsWith('/requestApproval') && typeof params.requestHandle === 'string') {
      this.permission(params.requestHandle, params.command ?? params.path ?? params.reason, params.itemId, method)
    } else if (method === 'serverRequest/resolved' && typeof params.requestHandle === 'string') {
      if (this.approvals.delete(params.requestHandle)) this.emit('permission.settled', { requestId: params.requestHandle, outcome: 'cancelled' })
    } else if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
      this.delta(string(params.itemId) ?? String(this.turn), params.delta)
    } else if (method === 'item/completed') {
      const item = record(params.item)
      if (item.type === 'agentMessage' && typeof item.text === 'string') {
        this.message(string(item.id) ?? this.attempt ?? String(this.turn), item.text)
      }
    } else if (method === 'turn/completed' && this.busy) {
      if (this.submission && (!turnId || turnId === this.submission.previous)) return
      this.lastTerminal = turnId
      this.finish(turn.status === 'completed' ? 'completed' : turn.status === 'interrupted' ? 'cancelled' : 'failed')
    }
  }
}

// All seats use this authenticated connection's own Gateway or backend peers.
export class HiveHost {
  private readonly feeds: HiveFeeds
  private readonly guests: GuestRooms
  private observers: CodexObservers
  private readonly deletedRooms = new Set<string>()
  private readonly changingRooms = new Set<string>()
  private readonly rooms = new Map<string, Room>()
  private readonly sessions = new Map<string, Session>()
  private readonly streams = new Map<string, Session>()
  private readonly lifetime = new AbortController()
  private opening = false
  private closed = false
  constructor(
    private readonly peer: Peer,
    private readonly available: () => boolean,
    private readonly acp?: AcpPeer,
    private readonly backends: () => string[] = () => [],
    private readonly dsh?: DshCarrier,
    private readonly codexRoots: () => Promise<string[]> = async () => [],
    private readonly submissions = new CodexSubmissions(),
    private readonly peerDeviceId = 'local',
    private goOwnerWatch = false,
  ) {
    this.feeds = new HiveFeeds(
      (room, host) => this.rooms.get(room)?.invited(host) ?? this.guests.follows(room, host),
      (room, host, body) => {
        const local = this.rooms.get(room)
        if (local) local.receive(host, body)
        else this.guests.receive(room, host, body)
      },
      (room, host, joined, deleted) => {
        if (!this.rooms.has(room)) this.guests.index(room, host, joined, deleted)
      },
      host => this.guests.disconnected(host),
    )
    this.guests = new GuestRooms(this.feeds, (seat, text) => this.visit(seat, text))
    this.feeds.setGoOwnerWatch(goOwnerWatch)
    this.observers = this.createObservers()
  }

  private createObservers(): CodexObservers {
    return new CodexObservers(this.feeds,
      (id, cwd, check) => this.codexHistory(id, cwd, undefined, false, false, check),
      threadId => this.peer.hiveRevision?.(threadId) ?? this.peer.call({ method: 'thread/read', params: { threadId, includeTurns: false } }),
      this.peer.probeHiveDesktop?.bind(this.peer))
  }

  private async guestRoots(agent: Agent) {
    if (agent.id === 'codex') return this.codexRoots()
    const rows = agent.acp
      ? array(await this.acp!.call({ method: 'dsh/workspaceList', params: { backend: agent.acp } })).map(record)
      : await dshWorkspaces(this.dsh!, this.lifetime.signal)
    return rows.flatMap(row => string(row.path) ?? [])
  }

  private async visit(seat: VisitingSeat, text: string) {
    let session = Array.from(this.sessions.values()).find(s => s.visitor === seat)
    if (!session) {
      if (this.occupied() >= maxRoomMembers) throw new RoomLimit()
      const pending = seat.pending
      const agent = this.agent(seat.agent)
      const cwd = guestWorkspace(await this.guestRoots(agent), seat.cwd)
      if (pending !== seat.pending || this.closed) return
      const created = await this.open(agent, { kind: 'create', cwd }, undefined, true)
      if (pending !== seat.pending || this.closed || !this.streams.has(created.streamId) || created.cwd !== cwd ||
        created.mode === 'full-access' || created.syntheticBypass || this.occupied() >= maxRoomMembers) {
        await this.releaseMember(created)
        throw new Error('seat-unavailable')
      }
      created.visitor = seat
      created.seat = seat.id
      seat.release = () => { void this.releaseMember(created) }
      this.sessions.set(created.key, created)
      session = created
    }
    if (session.mode === 'full-access' || session.syntheticBypass) throw new ModeUnavailable()
    const result = await this.dispatch({ op: 'submit', key: session.key, input: { text, clientMessageId: randomUUID() } }, seat)
    if (!record(result).accepted) throw new Error('not-accepted')
  }

  private occupied() {
    return Array.from(this.sessions.values()).filter(s => s.room || s.visitor).length
  }

  settingsRooms() {
    return Array.from(this.rooms.values(), room => room.settingsView())
  }

  applySettingsChange(target: HiveChange): Promise<unknown> | undefined {
    const room = this.rooms.get(target.room)
    if (!room?.matches(target)) return
    if (target.kind === 'mode') {
      const member = room.settingsView().members.find(item => item.seat === target.seat)
      const option = member?.options.find(item => item.id === target.mode)
      if (!option || (member?.mode ?? null) !== target.previous) return
      return this.dispatch({ op: 'room-seat-mode', room: target.room, seat: target.seat, mode: option.id })
    }
    return this.dispatch(target.kind === 'room'
      ? { op: 'room-delete', room: target.room }
      : { op: 'room-seat-remove', room: target.room, seat: target.seat })
  }

  private agents(): Agent[] {
    const agents: Agent[] = this.available() ? [{ id: 'codex', label: 'Codex' }] : []
    if (this.dsh) agents.unshift({ id: 'dsh', label: 'DSH' })
    if (this.acp) for (const acp of this.backends()) {
      agents.push({ id: acp === 'claude' ? acp : 'acp:' + acp, label: acpBackendLabel(acp), acp })
    }
    return agents
  }

  private agent(id: string) {
    const agent = this.agents().find(a => a.id === id)
    if (!agent) throw new Error('unavailable')
    return agent
  }

  async consumeDshApproval(clientId: string, frame: JsonRecord, signal: AbortSignal): Promise<boolean> {
    if (this.closed || frame.type !== 'waterfall' || frame.event !== 'approval/request' || typeof frame.agentId !== 'string') return false
    const session = this.sessions.get('dsh/' + frame.agentId)
    if (!session?.native || !session.syntheticBypass || !session.busy) return false
    const generation = session.bypassGeneration
    const previous = session.dshApproval
    const approval = this.resolveDshApproval(session, generation, previous, clientId, frame, signal)
    session.dshApproval = approval
    try { return await approval } finally {
      if (session.dshApproval === approval) session.dshApproval = undefined
    }
  }

  private async resolveDshApproval(session: Session, generation: number, previous: Promise<boolean> | undefined,
    clientId: string, frame: JsonRecord, signal: AbortSignal) {
    if (previous) await previous
    if (generation !== session.bypassGeneration || !session.syntheticBypass || this.closed) return false
    try {
      return await session.native!.allowOnce(clientId, frame, signal, () =>
        !this.closed && generation === session.bypassGeneration && session.syntheticBypass && this.sessions.get(session.key) === session)
    } catch {
      if (!this.closed && this.sessions.get(session.key) === session && session.syntheticBypass) {
        this.changeBypass(session, false)
        session.room?.recordMode(session)
      }
      return false
    }
  }

  consumeAcp(data: AgentAcpFrameData | AgentAcpStreamClosedData): boolean {
    // ACP uses session-scoped frame ids and the original stream id on close.
    const session = this.streams.get(data.streamId)
    if (!session?.agent.acp) return false
    if ('frame' in data) {
      const pending = session.approvals.size
      const busy = session.busy
      const mode = session.mode
      session.acpFrame(data.frame.method, record(data.frame.params))
      if (session.syntheticBypass && !session.canBypass) {
        this.changeBypass(session, false)
        return true
      }
      if (mode !== session.mode && session.modeChange === 'idle') session.room?.recordMode(session)
      if (session.syntheticBypass && session.eligible.size) void this.settleTools(session)
      if (mode !== session.mode || busy !== session.busy || pending !== session.approvals.size) this.publish()
    } else this.forget(session)
    return true
  }

  private publish() {
    const sessions = Array.from(this.sessions.values(), s => ({
      key: s.key, cwd: s.cwd, mode: s.mode, syntheticBypass: s.syntheticBypass, busy: s.busy, room: s.room?.id ?? s.visitor?.room, seat: s.seat, agent: s.agent.id, label: s.agent.label,
      waiting: s.approvals.size > 0, asks: Array.from(s.approvals.values()),
    }))
    const here = { id: this.feeds.id, name: 'Remote', agents: this.agents() }
    this.feeds.append(this.feeds.id + '/hive', { here: { ...here, sessions } }, 'here', { here: { ...here, sessions: [] } })
  }

  // The transport checks capacity immediately before publishing. If other
  // downloads hold both slots, use the existing inline protocol for this
  // private snapshot without restarting the watch or re-reading history.
  inlineSnapshot(value: unknown) {
    const snapshot = record(value)
    if (!this.directGo || !Array.isArray(snapshot.events) || !string(snapshot.key) || !string(snapshot.instanceId)) return
    const pages = ownerPages([], snapshot.events, MAX_SECURE_MESSAGE_BYTES - 256 * 1024)
    const signal = this.ownerLifetime.signal
    return (function *() {
      let first = true
      for (const events of pages) {
        if (signal.aborted) return
        yield first ? { ...snapshot, events }
          : { op: 'events', events, activeTurn: snapshot.activeTurn, instanceId: snapshot.instanceId }
        first = false
      }
    })()
  }

  private ownerLifetime = new AbortController()

  setGoOwnerWatch(enabled: boolean) {
    if (this.closed || enabled === this.goOwnerWatch) return
    this.goOwnerWatch = enabled
    this.feeds.setGoOwnerWatch(enabled)
    if (!enabled) {
      this.ownerLifetime.abort()
      this.observers.close()
    } else if (this.feeds.directRole() !== 'restricted') {
      this.ownerLifetime = new AbortController()
      this.observers = this.createObservers()
    }
  }

  private get directGo() {
    // A reconnect can restore watch({key}) without repeating the protocol
    // probe. The permission comes from the paired RPC, never a node id.
    return this.goOwnerWatch && !!this.peerDeviceId
      && this.peerDeviceId !== 'local' && !this.ownerLifetime.signal.aborted && this.feeds.directRole() !== 'restricted'
  }

  // Only the opt-in compatibility mode negotiates Go's native per-session protocol, on
  // the authenticated owner RPC. Guest frames cannot create this iterator.
  pairedWatch(payload: unknown, signal: AbortSignal, logger?: SafeLogger,
    mode?: () => string | undefined, transferFrames = false): AsyncIterable<unknown> {
    if (!this.directGo) {
      return this.watch(payload, signal)
    }
    const owner = ownerSubscription.safeParse(payload)
    if (owner.success) {
      const key = owner.data.args.request.key
      return this.ownerWatch(key, AbortSignal.any([signal, this.lifetime.signal, this.ownerLifetime.signal]), logger, mode, transferFrames)
    }
    const { hiveOnly } = hiveSubscription.parse(payload).args.request
    if (hiveOnly) return this.watch(payload, signal)
    logger?.info('Go chat channel negotiated')
    // No top-level node: the stock client cancels the probe and uses
    // watch({key}). No private feeds are ever granted to a Hive neighbour.
    return (async function *() {
      // Queue the stream-open reply before the probe can end.
      await new Promise<void>(resolve => setImmediate(resolve))
      if (!signal.aborted) yield { v: 0 }
    })()
  }

  private async *ownerWatch(key: string, signal: AbortSignal, logger?: SafeLogger, mode?: () => string | undefined, transferFrames = false) {
    // Let stream.open enqueue its small ACK before a warm snapshot, including
    // when no App Server round trip is needed for an already open writer.
    const started = Date.now()
    await new Promise<void>(resolve => setImmediate(resolve))
    if (signal.aborted || !this.directGo) return
    const view = record(await this.dispatch({ op: 'attach', key, feed: true }))
    const initial = this.sessions.get(key)
    if (signal.aborted || !this.directGo) return
    if (view.key !== key || typeof view.feed !== 'string' || initial?.visitor || initial?.room
      || (!initial && !this.observers.has(key))) throw new NotLive()
    const readMs = Date.now() - started
    logger?.info('Go chat snapshot ready', { readMs, relay: mode?.() === 'Relay' })
    let first = true
    let title = string(view.title)
    let turnState: string | undefined
    let modeState: string | undefined
    let drafts = !initial && key.startsWith('codex/') ? new DraftDelivery() : undefined
    for await (const change of this.feeds.ownerEvents(view.feed, signal)) {
      if (signal.aborted || change.reset) return // Go reattaches on stream loss.
      if (change.closed) {
        if (!first) yield { op: 'closed', reason: 'ended' }
        return
      }
      // Promotion deliberately retains the feed. A writer now owns its
      // deltas, including turn status, so stop projecting observer drafts.
      const session = this.sessions.get(key)
      if (session && (session.feed !== view.feed || session.visitor || session.room)) return
      if (session) drafts = undefined
      const status = record(change.state)
      const current = { ...view, ...status }
      const prefix = first ? session?.replay ?? this.observers.earlier(key) : []
      const snapshot = first
      const nextTitle = string(current.title)
      // Stock Go rebuilds and saves the whole transcript even for an empty
      // delta. Omit redundant idle state ticks but keep actual turn changes.
      const nextState = JSON.stringify([current.instanceId, current.activeTurn, current.status])
      let delivered = drafts ? drafts.project(change.events, this.observers.draft(key)) : change.events
      // Go consumes capabilities on the first frame only. Project later
      // native mode changes as the same event it accepts for a local bypass.
      const capabilities = record(current.capabilities)
      const modeId = string(record(capabilities.modes).current)
      const synthetic = capabilities.syntheticBypass === true
      const nextMode = JSON.stringify([modeId, synthetic])
      if (!snapshot && modeId && modeState !== nextMode && !delivered.some(event => {
        const row = record(event)
        return row.type === 'mode.changed' && row.modeId === modeId && row.synthetic === synthetic
      })) delivered = [...delivered, { type: 'mode.changed', modeId, synthetic }]
      modeState = nextMode
      if (!snapshot && !delivered.length && title === nextTitle && nextState === turnState) continue
      const stateChanged = nextState !== turnState
      turnState = nextState
      if (!first && nextTitle && nextTitle !== title) {
        yield { op: 'events', activeTurn: current.activeTurn, instanceId: current.instanceId,
          events: [{ type: 'session.title', title: nextTitle }] }
      }
      title = nextTitle
      let count = 0
      let pages = 0
      // Only the first logical frame populates the stock client's static
      // history. Subsequent frames animate on first scroll into view. Let
      // the wire layer fragment the snapshot and use its negotiated transfer
      // mechanism for larger histories. Additional pages are never dropped.
      const relay = mode?.() === 'Relay'
      const budget = snapshot
        ? transferFrames ? (relay ? 8 : 16) * 1024 * 1024 : MAX_SECURE_MESSAGE_BYTES - 256 * 1024
        : (relay ? 12 : 48) * 1024
      // Stock Go's transcript consumes inner status events. Keep a desktop
      // writer observational: never advertise an interrupt or approval target.
      const tail = !session && stateChanged && current.status === 'running'
        ? [...delivered, { type: 'session.status', status: 'running' }] : delivered
      for (const events of ownerPages(prefix, tail, budget)) {
        pages++
        if (signal.aborted || !this.directGo) return
        count += events.length
        if (first) {
          first = false
          yield { ...current, events }
          logger?.info('Go chat first page sent', { readMs, elapsedMs: Date.now() - started, count })
        } else {
          yield { op: 'events', events, activeTurn: current.activeTurn, instanceId: current.instanceId }
        }
      }
      if (snapshot && !signal.aborted) logger?.info('Go chat snapshot sent', { count, pages, readMs, elapsedMs: Date.now() - started })
    }
  }

  watch(payload: unknown, signal: AbortSignal) {
    const { node, hiveOnly } = hiveSubscription.parse(payload).args.request
    const stream = this.feeds.watch(node, signal, { hiveOnly: hiveOnly === true })
    if (this.feeds.directRole(node) === 'restricted') {
      this.ownerLifetime.abort()
      this.observers.close()
    }
    this.publish()
    return stream
  }

  consume(data: CodexAppFrameData | CodexAppStreamClosedData): boolean {
    const session = this.streams.get(data.streamId)
    if (!session || session.native || session.agent.acp) return false
    if ('frame' in data) {
      const pending = session.approvals.size
      const busy = session.busy
      const mode = session.mode
      session.frame(data.frame.method, record(data.frame.params))
      if (busy && !session.busy && session.submission) {
        this.submissions.complete(session.key, session.submission)
        session.submission = undefined
      }
      if (session.mode !== mode || session.busy !== busy || pending !== session.approvals.size) this.publish()
    } else this.forget(session)
    return true
  }

  private forget(session: Session) {
    session.room?.disconnected(session)
    if (session.visitor) {
      session.visitor.ended(false)
      session.visitor.release = undefined
      session.visitor = undefined
    }
    session.syntheticBypass = false
    session.bypassGeneration++
    if (this.sessions.get(session.key) === session) this.sessions.delete(session.key)
    this.streams.delete(session.streamId)
    if (session.agent.acp && this.streams.get('session:' + session.sessionId) === session) {
      this.streams.delete('session:' + session.sessionId)
    }
    this.feeds.remove(session.feed)
    this.publish()
  }

  private changeBypass(session: Session, enabled: boolean) {
    if (session.syntheticBypass !== enabled) session.bypassGeneration++
    session.syntheticBypass = enabled
    session.emit('mode.changed', { modeId: session.mode, synthetic: enabled })
    session.state()
    this.publish()
  }

  private async settleTools(session: Session) {
    if (session.settling) return session.settling
    const drain = this.drainTools(session)
    session.settling = drain
    try { await drain } finally {
      session.settling = undefined
      if (session.syntheticBypass && session.busy && session.eligible.size && this.sessions.get(session.key) === session) {
        await this.settleTools(session)
      }
    }
  }

  private async drainTools(session: Session) {
    for (const handle of session.eligible) {
      if (!session.syntheticBypass || this.closed || this.sessions.get(session.key) !== session || !session.busy) break
      try {
        await this.answer(session, handle, true, true)
      } catch {
        if (!this.closed && this.sessions.get(session.key) === session && session.syntheticBypass) {
          this.changeBypass(session, false)
          session.room?.recordMode(session)
        }
        break
      }
    }
  }

  // Consume before awaiting the peer. Only a confirmed automatic answer can
  // acknowledge Go's follow-up Allow once without sending another decision.
  private async answer(session: Session, requestHandle: string, allow: boolean, automatic = false) {
    const ask = session.approvals.get(requestHandle)
    if (!ask?.options.some(option => option.id === (allow ? 'allow-once' : 'reject'))) throw new Error('unknown-approval')
    session.approvals.delete(requestHandle)
    session.eligible.delete(requestHandle)
    if (session.agent.acp) {
      // The gateway also consumes handles once. Bound the local deduplication cache.
      if (session.consumed.size >= 2048) session.consumed.delete(session.consumed.keys().next().value!)
      session.consumed.set(requestHandle, null)
    }
    this.publish()
    let outcome = 'cancelled'
    try {
      if (session.agent.acp) await this.acp!.respond({ requestHandle, decision: allow ? 'allow-once' : 'reject-once' })
      else await this.peer.respond({ requestHandle, decision: allow ? 'accept' : 'decline' })
      outcome = allow ? 'allowed' : 'rejected'
      if (automatic && session.consumed.has(requestHandle)) session.consumed.set(requestHandle, ask.id)
    } finally {
      if (!this.closed && this.sessions.get(session.key) === session) {
        session.emit('permission.settled', { requestId: requestHandle, outcome })
      }
    }
  }

  private async setMode(session: Session, mode: DirectMode) {
    if (this.closed || this.streams.get(session.streamId) !== session) throw new Error('closed')
    if (!acceptsMode(session.agent, mode)) throw new ModeUnavailable()
    if (mode === bypass) {
      if (!session.canBypass) throw new ModeUnavailable()
      if (session.modeChange !== 'idle') throw new Error('busy')
      this.changeBypass(session, true)
      await this.settleTools(session)
      if (!session.syntheticBypass || this.closed || this.streams.get(session.streamId) !== session) throw new Error('unconfirmed')
      return
    }
    if (session.syntheticBypass) {
      this.changeBypass(session, false)
      if (session.mode === mode) return
      session.room?.recordMode(session)
    }
    if (!session.options.some(option => option.id === mode)) throw new ModeUnavailable()
    if (session.busy || session.pendingSubmit || session.modeChange === 'pending' || session.approvals.size || this.closed) throw new Error('busy')
    session.modeChange = 'pending'
    try {
      const sessionId = session.sessionId
      if (session.agent.id === 'codex') {
        const result = await this.peer.call({ method: 'thread/resume', params: {
          threadId: sessionId, permissionPreset: mode === 'full-access' ? 'danger-full-access' : 'workspace-write',
        } })
        if (record(record(result).thread).id !== sessionId || confirmedCodexMode(result) !== mode) throw new Error('mode-unconfirmed')
      } else if (session.agent.acp) {
        const result = await this.acp!.callHive({ method: 'session/set_mode', params: {
          sessionId, backend: session.agent.acp, modeId: mode,
        } })
        if (record(result).currentModeId !== mode) throw new Error('mode-unconfirmed')
      } else throw new Error('mode-unavailable')
      if (this.closed || this.streams.get(session.streamId) !== session) throw new Error('closed')
      session.nativeMode = mode
      session.modeChange = 'idle'
      session.state()
      this.publish()
    } catch (error) {
      // A lost response may leave either policy active. Do not send until
      // the owner selects a mode again and the server confirms it.
      session.modeChange = 'unconfirmed'
      throw error
    }
  }

  private async acpSessionPage(backend: string, cwd?: string, offset = 0) {
    const path = cwd && cwd !== '~' ? cwd : ''
    const page = record(await this.acp!.call({ method: 'dsh/sessionList', params: {
      backend, path, offset, limit: 100, prewarm: false,
    } }))
    if (this.closed || !Array.isArray(page.items)) throw new Error('unavailable')
    const sessions = page.items.flatMap(value => {
      const item = record(value)
      const id = string(item.conversationId)
      const folder = string(item.cwd)
      if (!id || !folder || (path && folder !== path)) return []
      // The ACP gateway already normalizes native dates to Unix milliseconds.
      const updatedAt = [item.updatedAt, item.createdAt].find((date): date is number =>
        typeof date === 'number' && Number.isSafeInteger(date) && date > 0)
      return [{ id, cwd: folder, title: string(item.title), updatedAt }]
    })
    // The gateway counts raw rows, including entries without a usable cwd.
    const firstId = string(record(page.items[0]).conversationId)
    const nextOffset = page.hasMore === true && page.items.length > 0 ? offset + page.items.length : undefined
    return { sessions, firstId, nextOffset }
  }

  private async acpHistoryCwd(backend: string, sessionId: string) {
    const seen = new Set<string>()
    // Stop at the gateway's offset limit or if the catalog ignores pagination.
    for (let offset = 0; offset <= 100_000;) {
      const { sessions, firstId, nextOffset } = await this.acpSessionPage(backend, undefined, offset)
      const match = sessions.find(item => item.id === sessionId)
      if (match) return match.cwd
      if (nextOffset === undefined || !firstId || seen.has(firstId)) break
      seen.add(firstId)
      offset = nextOffset
    }
    throw new Error('unavailable')
  }

  private async acpHistory(backend: string, sessionId: string, cwd?: string, limit = 100) {
    const workspacePath = cwd && cwd !== '~' ? cwd : await this.acpHistoryCwd(backend, sessionId)
    // The gateway verifies the backend and canonical directory against its own catalog.
    const page = await this.acp!.call({ method: 'dsh/sessionHistory', params: {
      backend, sessionId: backend + ':' + sessionId, workspacePath, maxMessages: Math.min(limit, 200),
    } })
    if (this.closed) throw new Error('closed')
    return goAcpHistory(page, workspacePath)
  }

  private async codexHistory(threadId: string, cwd?: string, limit?: number, prepareResume = false, room = false, check?: () => void) {
    const key = 'codex/' + threadId
    if (threadId.startsWith(archivedCodexPrefix)) {
      if (process.env.DSH_REMOTE_CODEX_ARCHIVED_PREVIEWS !== '1') throw new Error('unavailable')
      threadId = threadId.slice(archivedCodexPrefix.length)
    }
    if (this.directGo && !room && this.peer.readHiveHistory) {
      const current = () => {
        if (this.closed || !this.directGo) throw new Error('closed')
        check?.()
      }
      const history = await this.peer.readHiveHistory(threadId, cwd, limit, prepareResume, current)
      current()
      if (limit === undefined && !history.historyOnly && !history.activeTurnId && history.terminal) {
        const attempt = this.submissions.reconcile(key, history.terminal)
        const live = this.sessions.get(key)
        if (attempt && live?.submission === attempt && live.busy) {
          live.lastTerminal = history.terminal.id
          live.submission = undefined
          live.finish(history.terminal.kind)
          this.publish()
        }
      }
      return restorePromptIds(history, this.submissions.promptIds(this.peerDeviceId, key))
    }
    const page = await this.peer.call({ method: 'dsh/sessionHistory', params: { threadId, maxMessages: Math.min(limit ?? 100, CODEX_HISTORY_PAGE_MAX_MESSAGES) } })
    if (this.closed) throw new Error('closed')
    return goCodexHistory(page, threadId, cwd)
  }

  private async open(agent: Agent, target: Extract<z.infer<typeof hiveRequest>, { op: 'open' }>['target'],
    mode?: DirectMode, forRoom = false, claim?: Claim) {
    if (mode && !acceptsMode(agent, mode)) throw new ModeUnavailable()
    if (agent.id === 'codex' && target.kind === 'resume' && target.sessionId.startsWith(archivedCodexPrefix)) {
      throw new Error('history-only')
    }
    if (this.closed || this.opening) throw new Error('busy')
    this.opening = true
    let releaseResume: (() => Promise<void>) | undefined
    try {
      let result: unknown
      let history: ReturnType<typeof goCodexHistory | typeof goAcpHistory> | undefined
      if (target.kind === 'resume') {
        if (agent.id === 'dsh') throw new Error('unsupported')
        for (const s of this.sessions.values()) if (s.agent.id === agent.id && s.sessionId === target.sessionId) {
          if (forRoom) throw new Error('already-live')
          if (target.cwd && target.cwd !== '~' && target.cwd !== s.cwd) throw new Error('workspace-mismatch')
          if (s.visitor || (s.room && mode)) throw new ModeUnavailable()
          if (mode && (s.mode !== mode || s.modeChange !== 'idle')) await this.setMode(s, mode)
          return s
        }
      }
      if (!forRoom && Array.from(this.sessions.values()).filter(s => !s.room && !s.visitor).length >= maxDirectSessions) throw new Error('busy')
      if (target.kind === 'resume') {
        const { sessionId } = target
        if (agent.acp) {
          const page = await this.acpHistory(agent.acp, sessionId, target.cwd)
          if (this.closed || page.running || this.acp!.hasStreamFor(sessionId) ||
            this.streams.has('session:' + sessionId)) throw new Error('busy')
          history = page
          const loaded = record(await this.acp!.call({ method: 'session/load', params: { backend: agent.acp, sessionId } }))
          result = { thread: { id: loaded.sessionId ?? sessionId, cwd: history.cwd } }
        } else {
          history = await this.codexHistory(sessionId, target.cwd, undefined, true, forRoom, () => {
            if (claim && !claim.current()) throw new Error('scope-changed')
          })
          if (history.historyOnly || ((forRoom || this.directGo || claim) && history.activeTurnId)) throw new Error('busy')
          if (claim && (!this.directGo || !claim.current() || history.cwd !== claim.cwd)) throw new Error('scope-changed')
          if (claim && this.peer.resumeHiveThread) {
            const resumed = await this.peer.resumeHiveThread(sessionId)
            releaseResume = resumed.release
            result = resumed.result
          } else result = await this.peer.call({ method: 'thread/resume', params: { threadId: sessionId } })
        }
      } else if (agent.id === 'dsh') {
        const created = await createDsh(this.dsh!, target.cwd, this.lifetime.signal)
        result = { thread: { id: created.sessionId, cwd: created.cwd } }
      } else if (agent.acp) {
        let cwd = target.cwd
        if (!cwd || cwd === '~') {
          const roots = array(await this.acp!.call({ method: 'dsh/workspaceList', params: { backend: agent.acp } }))
          if (roots.length !== 1) throw new ChooseWorkspace()
          cwd = hiveFolder.parse(record(roots[0]).path)
        }
        if (this.closed) throw new Error('closed')
        const created = record(await this.acp!.callHive({ method: 'session/new', params: { backend: agent.acp, cwd } }))
        result = { thread: { id: created.sessionId, cwd } }
      } else {
        let cwd = target.cwd
        if (!cwd || cwd === '~') {
          const projects = record(await this.peer.call({ method: 'project/list', params: { limit: 2 } }))
          const roots = array(projects.data).flatMap(project => array(record(project).roots))
          if (roots.length !== 1 || projects.nextCursor) throw new ChooseWorkspace()
          cwd = hiveFolder.parse(record(roots[0]).path)
        }
        if (this.closed) throw new Error('closed')
        result = await this.peer.call({ method: 'thread/start', params: {
          cwd, ...(forRoom && mode === 'full-access' ? { permissionPreset: 'danger-full-access' } : {}),
        } })
      }
      if (this.closed) throw new Error('closed')
      const thread = record(record(result).thread)
      const session = new Session(this.feeds, hiveKey.parse(thread.id), hiveFolder.parse(thread.cwd), agent)
      if (target.kind === 'resume' && (session.sessionId !== target.sessionId ||
        (history?.cwd && session.cwd !== history.cwd))) throw new Error('session-mismatch')
      for (const live of this.streams.values()) {
        if ((live.agent.id === agent.id || (agent.acp && live.agent.acp)) && live.sessionId === session.sessionId) throw new Error('session-collision')
      }
      if (agent.id === 'codex') {
        session.nativeMode = confirmedCodexMode(result)
        session.options = codexOptions
      } else if (agent.acp) {
        const modes = await this.acp!.callHive({ method: 'dsh/sessionModes', params: {
          backend: agent.acp, sessionId: session.sessionId,
        } }).catch(() => undefined)
        if (this.closed) throw new Error('closed')
        const catalog = acpModeCatalog(agent.acp, modes)
        session.options = catalog.options
        session.nativeMode = catalog.current
      }
      if (claim && (!this.directGo || !claim.current() || !history || history.activeTurnId || session.cwd !== claim.cwd
        || record(thread.status).type === 'active')) throw new Error('busy')
      if (history) {
        session.turn = history.turn
        session.seq = history.seq
        session.turnId = history.activeTurnId
        session.busy = !!session.turnId
        for (const event of history.events) this.feeds.append(session.feed, event)
      }
      if (!forRoom && this.directGo && agent.id === 'codex') {
        session.observing = !!claim
        session.lastTerminal = !history || !history.turn ? null : 'terminal' in history ? history.terminal?.id : undefined
        session.title = history && 'title' in history ? string(history.title) : undefined
        session.replay = history
          ? [...('earlierEvents' in history ? array(history.earlierEvents) : []), ...history.events]
          : []
      }
      this.streams.set(session.streamId, session)
      session.state()
      try {
        if (agent.id === 'dsh') {
          session.nativeMode = 'default'
          session.native = new DshSession(this.dsh!, session.sessionId)
          await session.native.follow(this.lifetime.signal, (kind, answer) => {
            if (!session.busy || this.closed) return
            if (answer && kind === 'completed') session.message(String(session.turn), answer)
            session.finish(kind)
            this.publish()
          }, () => this.forget(session))
        } else if (agent.acp) {
          this.streams.set('session:' + session.sessionId, session)
          await this.acp!.openStream({ streamId: session.streamId, sessionId: session.sessionId })
        } else {
          await this.peer.openStream({ streamId: session.streamId, threadId: session.sessionId })
          releaseResume = undefined // closeStream now owns the subscription.
        }
        if (!this.streams.has(session.streamId) || this.closed) throw new Error('closed')
        // A new room thread must confirm full access on creation. Never retry
        // an ambiguous elevation through thread/resume.
        if (forRoom && target.kind === 'create' && agent.id === 'codex' && mode === 'full-access' && session.mode !== mode) throw new ModeUnavailable()
        // Go sends 'default' even for adapters without a permission picker.
        const backendDefault = mode === 'default' && (!session.options.length ||
          (forRoom && session.mode && !session.options.some(option => option.id === 'default')))
        if (mode && session.mode !== mode && !backendDefault) {
          await this.setMode(session, mode)
        }
        // Keep the exact feed the stock app is already following. Promotion
        // happens only after an explicit submit and a successful stream open.
        if (claim && history) {
          if (!this.directGo || !claim.current() || session.busy) throw new Error('busy')
          claim.commit(history)
          this.feeds.remove(session.feed)
          session.feed = claim.feed
          session.state()
        } else if (agent.id === 'codex') this.observers.drop(session.key)
      } catch (error) {
        this.forget(session)
        await this.closeStream(session).catch(() => {})
        throw error
      }
      // Do not expose a partially opened room to other calls on this connection.
      if (!forRoom) {
        this.sessions.set(session.key, session)
        this.publish()
      }
      return session
    } finally {
      await releaseResume?.().catch(() => {})
      this.opening = false
    }
  }

  async call(payload: unknown, logger?: SafeLogger): Promise<
    { ok: true; result: unknown; error?: never } | { ok: false; result?: never; error: { code: string; message: string } }
  > {
    // In the per-key protocol Go opens the writer, then starts its own
    // private watch. Never pass any caller-supplied fields past validation.
    if (this.directGo) {
      const envelope = record(payload)
      const args = record(envelope.args)
      const request = record(args.request)
      if (request.op === 'open' && !('feed' in request)) {
        payload = { ...envelope, args: { ...args, request: { ...request, feed: true } } }
      }
    }
    const parsed = hiveEnvelope.safeParse(payload)
    if (!parsed.success) return rejectedRequest(payload, parsed.error.issues[0]!, logger)
    try {
      const req = parsed.data.args.request
      if (this.directGo && req.op === 'submit' && req.key.startsWith('codex/')) {
        const result = await this.submissions.once(this.peerDeviceId, req.key, req.input.clientMessageId, attempt => this.dispatch(req, undefined, attempt))
        return { ok: true, result }
      }
      return { ok: true, result: await this.dispatch(req) }
    } catch (error) {
      if (error instanceof SubmissionUnknown) {
        return { ok: false, error: { code: 'submission-unknown', message: 'Delivery is unconfirmed. Check the conversation before sending again.' } }
      }
      if (error instanceof NotLive) {
        return { ok: false, error: { code: 'not-live', message: 'This session is not running on the Host.' } }
      }
      if (error instanceof RoomLimit) {
        return { ok: false, error: { code: 'busy', message: 'This connection has too many active room members. Remove a member or delete a room.' } }
      }
      const operation = parsed.data.args.request.op
      if (error instanceof ChooseWorkspace) {
        logger?.warn('hive request rejected', { operation, field: 'cwd', reason: 'choose-workspace' })
        return { ok: false, error: { code: 'choose-workspace', message: 'Select a workspace on the host. If none are available, add one first.' } }
      }
      if (error instanceof ModeUnavailable) {
        logger?.warn('hive request rejected', { operation, field: 'mode', reason: 'unavailable' })
        return { ok: false, error: { code: 'unsupported', message: 'This agent does not offer the selected mode. Choose its default mode.' } }
      }
      logger?.warn('hive request failed', { operation })
      return { ok: false, error: { code: 'failed', message: 'Agent operation could not be confirmed.' } }
    }
  }

  private async dispatch(req: z.infer<typeof hiveRequest>, visitor?: VisitingSeat, trackedSubmit?: Submission): Promise<unknown> {
    if (this.closed) throw new Error('closed')
    if (req.op === 'list') return {
      // Go already supplies the native DSH drawer. Keep explicit probes and Hive seats available.
      backends: this.agents().filter(a => req.only ? req.only.includes(a.id) : !req.mode || a.id !== 'dsh').map(a => ({ id: a.id, label: a.label, kind: a.id.startsWith('acp:') ? 'acp' : 'native',
        installed: true, resumable: a.id === 'codex' || !!a.acp })),
      live: Array.from(this.sessions.values(), session => session.view()),
    }
    if (req.op === 'frames') {
      this.feeds.receive(req.node, req.frames)
      return {}
    }
    if (req.op === 'preview') {
      const agent = this.agent(req.backend)
      if (!agent.acp && agent.id !== 'codex') throw new Error('unsupported')
      const { events, hasEarlier } = agent.acp
        ? await this.acpHistory(agent.acp, req.sessionId, req.cwd, req.limit)
        : await this.codexHistory(req.sessionId, req.cwd, req.limit ?? 100)
      return { events, hasEarlier }
    }
    if (req.op === 'sessions') {
      const agent = this.agent(req.backend)
      if (agent.acp) return { sessions: (await this.acpSessionPage(agent.acp, req.cwd)).sessions }
      if (agent.id !== 'codex') return { sessions: [] }
      const filter = req.cwd && req.cwd !== '~' ? { cwd: req.cwd } : {}
      // The Go sessions response has no continuation token. Follow all bounded
      // App Server pages, including pages emptied by the workspace filter.
      const sessions = new Map<string, { id: string; cwd: unknown; title: string | undefined; updatedAt: number | undefined }>()
      const collect = async (archived: boolean) => {
        for await (const page of codexHistoryPages(params =>
          this.peer.call({ method: 'thread/list', params: { ...params, ...filter, archived } }))) {
          if (this.closed) throw new Error('closed')
          for (const thread of page) {
            const id = string(thread.id)
            if (!id) continue
            const updatedAt = goCodexUpdatedAt(thread.updatedAt)
            const previous = sessions.get(id)
            if (previous && (archived || (previous.updatedAt ?? -1) >= (updatedAt ?? -1))) continue
            const label = string(thread.name) || string(thread.preview)?.slice(0, 256)
            const prefix = archived ? (req.lang === 'zh' ? '[归档·只读] ' : '[Archived] ')
              : thread.historyOnly === true ? (req.lang === 'zh' ? '[只读] ' : '[Read only] ') : ''
            sessions.set(id, {
              id: archived ? archivedCodexPrefix + id : id,
              cwd: thread.cwd,
              title: prefix ? prefix + (label || id) : label,
              updatedAt,
            })
          }
        }
      }
      await collect(false)
      if (process.env.DSH_REMOTE_CODEX_ARCHIVED_PREVIEWS === '1') await collect(true)
      return { sessions: [...sessions.values()].sort((a, b) => (b.updatedAt ?? -1) - (a.updatedAt ?? -1)) }
    }
    if (req.op === 'open') {
      return (await this.open(this.agent(req.backend), req.target, req.mode)).attachment()
    }
    if (req.op === 'room-open') {
      const seats = req.members
        ? req.members.map(member => ({ address: member.agent, mode: member.mode ?? req.modes?.[member.agent],
          cwd: member.cwd, first: member.first ?? req.first?.includes(member.agent) ?? false }))
        : req.agents!.map(address => ({ address, mode: req.modes?.[address], cwd: undefined as string | undefined,
          first: req.first?.includes(address) ?? false }))
      const addresses = seats.map(seat => seat.address)
      if (addresses[0]!.includes('@') || this.rooms.size >= 16) throw new Error('invalid-room')
      for (const id of Object.keys(req.modes ?? {})) {
        if (!addresses.includes(id)) throw new ModeUnavailable()
      }
      if (req.first?.some(a => !addresses.includes(a))) throw new Error('unknown-seat')
      for (const seat of seats) {
        if (!seat.mode) continue
        if (seat.address.includes('@')) {
          if (seat.mode !== (seat.address.startsWith('codex@') ? 'auto' : 'default')) throw new ModeUnavailable()
        } else if (!acceptsMode(this.agent(seat.address), seat.mode)) throw new ModeUnavailable()
      }
      const agents = seats.map(seat => {
        const [id, host] = seat.address.split('@')
        if (!host) return this.agent(id!)
        const remote = this.feeds.remoteAgent(host, id!)
        return { host, agent: { id: remote.id, label: remote.label ?? remote.id }, cwd: seat.cwd ?? req.folders?.[host] }
      })
      const occupied = this.occupied()
      if (occupied + agents.filter(a => !('host' in a)).length > maxRoomMembers) throw new RoomLimit()
      const members: (Session | Guest)[] = []
      try {
        for (const [at, agent] of agents.entries()) {
          if ('host' in agent) members.push(agent)
          else members.push(await this.open(agent, { kind: 'create', cwd: seats[at]!.cwd ?? req.cwd }, seats[at]!.mode, true))
        }
        for (const member of members) {
          if ('host' in member) this.feeds.remoteAgent(member.host, member.agent.id)
          else if (!this.streams.has(member.streamId)) throw new Error('closed')
        }
      } catch (error) {
        for (const member of members) {
          if ('host' in member) continue
          this.forget(member)
          await this.closeStream(member).catch(() => {})
        }
        throw error
      }
      const room = new Room(this.feeds, members, req.title ?? req.text.slice(0, 80), req.each === true,
        async (key, text) => {
          const result = await this.dispatch({ op: 'submit', key, input: { text, clientMessageId: randomUUID() } })
          if (!record(result).accepted) throw new Error('not-accepted')
        },
        async key => {
          const result = await this.dispatch({ op: 'cancel', key })
          if (record(result).outcome !== 'requested') throw new Error('unknown')
        })
      for (const member of members) if (!('host' in member)) this.sessions.set(member.key, member)
      this.rooms.set(room.id, room)
      this.publish()
      const starters = req.each ? [] : seats.flatMap((seat, at) => seat.first ? [room.seatOrder[at]!] : [])
      try {
        await room.say(req.text, undefined, true, undefined, starters.length ? starters : undefined)
      } catch (error) {
        // Opening sends settle individually. Only pre-dispatch validation can fail here.
        await this.deleteRoom(room)
        throw error
      }
      // Settings can delete the published room while the opening sends settle.
      if (this.rooms.get(room.id) !== room) throw new Error('unknown-room')
      return { room: room.id }
    }
    if ('room' in req) {
      if (req.op === 'room-delete' && this.deletedRooms.has(req.room)) return {}
      const room = this.rooms.get(req.room)
      if (!room) throw new Error('unknown-room')
      if (this.changingRooms.has(room.id)) throw new Error('busy')
      if (req.op === 'room-delete') {
        await this.deleteRoom(room)
        return {}
      }
      if (req.op === 'room-seat-remove' || req.op === 'room-seat-rebind') {
        this.changingRooms.add(room.id)
        try { return await this.replaceSeat(room, req) }
        finally { this.changingRooms.delete(room.id) }
      }
      if (req.op === 'room-seat-mode') {
        await room.setSeatMode(req.seat, req.mode, async key => {
          const member = this.sessions.get(key)
          if (!member || member.room !== room || member.seat !== req.seat) throw new ModeUnavailable()
          await this.setMode(member, req.mode)
        })
        return {}
      }
      if (req.op === 'room-add') return room.add(req.title, req.to)
      if (req.op === 'room-assign') await room.assign(req.task, req.to)
      if (req.op === 'room-stop') await room.stop()
      if (req.op === 'room-say') await room.say(req.text, req.to)
      return {}
    }
    let session = this.sessions.get(req.key)
    if (!session && this.directGo && req.key.startsWith('codex/') && this.peer.readHiveHistory && !visitor) {
      if (req.op === 'attach') {
        this.agent('codex')
        return this.observers.attach(req.key)
      }
      if (this.observers.has(req.key)) {
        if (req.op === 'close') { this.observers.drop(req.key); return {} }
        if (req.op === 'cancel') return { outcome: 'unknown' }
        if (req.op === 'mode') throw new ModeUnavailable()
        if (req.op === 'submit') {
          const claim = this.observers.claim(req.key)
          if (!claim) return { accepted: false, reason: 'busy' }
          try {
            session = await this.open(this.agent('codex'),
              { kind: 'resume', sessionId: claim.sessionId, cwd: claim.cwd }, undefined, false, claim)
          } finally { claim.release() }
        }
      }
    }
    if (!session && req.op === 'attach') throw new NotLive()
    if (!session) throw new Error('not-live')
    if (session.visitor && (req.op === 'mode' || req.op === 'close' ||
      (req.op === 'submit' && visitor !== session.visitor))) throw new Error('seat-unavailable')
    if (session.room && this.changingRooms.has(session.room.id) && req.op !== 'cancel') throw new Error('busy')
    const threadId = session.sessionId
    const backend = this.agent(session.agent.id).acp
    if (req.op === 'mode') {
      if (session.room) throw new ModeUnavailable()
      await this.setMode(session, req.mode)
      return { mode: session.mode, synthetic: session.syntheticBypass }
    }
    if (session.modeChange === 'pending' || (req.op === 'submit' && session.modeChange === 'unconfirmed')) throw new Error('mode-unconfirmed')
    if (req.op === 'attach') {
      // A reconnect may reattach to the same writer after missing its end.
      if (session.submission?.unknown && this.directGo) {
        await this.codexHistory(threadId, session.cwd)
        if (this.sessions.get(req.key) !== session) throw new NotLive()
      }
      return session.attachment()
    }
    if (req.op === 'submit') {
      const { clientMessageId, text } = req.input
      if (session.busy || session.pendingSubmit || session.submitted.has(clientMessageId) || session.submitted.size >= 2048) {
        return { accepted: false, reason: 'busy' }
      }
      session.submitted.add(clientMessageId)
      session.pendingSubmit = true
      let dispatched = false
      let turn = session.turn
      const announce = () => {
        dispatched = true
        if (trackedSubmit) {
          trackedSubmit.previous = session.lastTerminal
          session.submission = trackedSubmit
          session.observing = false
        }
        session.pendingSubmit = false
        session.busy = true
        turn = ++session.turn
        session.emit('user.message', { id: clientMessageId, anchor: clientMessageId, text, source: 'user', blocks: [] })
        session.emit('turn.start', { origin: 'user' })
        session.state()
        this.publish()
      }
      const guarded = trackedSubmit && session.agent.id === 'codex' && this.peer.startHiveTurn
      try {
        if (!guarded) announce()
        if (session.native) {
          await session.native.submit(text)
          return { accepted: true }
        }
        if (backend) {
          const reply = record(await this.acp!.callHive({ method: 'session/prompt', params: { backend, sessionId: threadId, prompt: [{ type: 'text', text }] } }))
          if (!reply.accepted) throw new Error('not-accepted')
          if (session.busy && session.turn === turn) session.turnId = string(reply.turnId) ?? String(turn)
          return { accepted: true }
        }
        const params = { threadId, input: [{ type: 'text', text }] }
        const result = record(guarded
          ? await guarded.call(this.peer, params, () => {
            if (!this.directGo || this.sessions.get(req.key) !== session || !session.pendingSubmit ||
              session.turnId || session.busy || session.turn !== turn) {
              throw new Error('scope-changed')
            }
            announce()
          })
          : await this.peer.call({ method: 'turn/start', params }))
        const turnId = string(record(result.turn).id)
        if (turnId && trackedSubmit) this.submissions.confirm(this.peerDeviceId, req.key, clientMessageId, turnId)
        if (session.busy && session.turn === turn) session.turnId ??= turnId
        return { accepted: true }
      } catch (error) {
        // A local refusal has not emitted a prompt or reached the App
        // Server. Release both guards so a later explicit retry can proceed.
        if (!dispatched) {
          session.submitted.delete(clientMessageId)
          session.pendingSubmit = false
          throw error
        }
        // A timeout or connection loss is not proof of failure, even before
        // turn/started. Keep the live turn and the shared thread reservation.
        const refused = record(error).code === 'CODEX_THREAD_BUSY'
        if (trackedSubmit && (!refused || session.turnId)) throw new SubmissionUnknown()
        if (session.busy && session.turn === turn && !session.turnId) {
          session.submission = undefined
          session.submitted.delete(clientMessageId)
          session.finish('failed')
          this.publish()
        }
        throw error
      }
    }
    if (req.op === 'cancel') {
      if (req.target && (req.target.instanceId !== session.instanceId || req.target.turnToken !== session.turn)) return { outcome: 'unknown' }
      if (session.native) return { outcome: await session.native.cancel() ? 'requested' : 'unknown' }
      if (session.observing || !session.turnId) {
        return { outcome: 'unknown' }
      }
      if (backend) await this.acp!.call({ method: 'session/cancel', params: { sessionId: threadId } })
      else await this.peer.call({ method: 'turn/interrupt', params: { threadId, turnId: session.turnId } })
      return { outcome: 'requested' }
    }
    if (req.op === 'permission' || req.op === 'ask-answer') {
      if (session.observing) throw new Error('unknown-approval')
      const requestHandle = req.op === 'permission' ? req.requestId
        : Array.from(session.approvals).find(([, ask]) => ask.id === req.ask)?.[0]
      const chosen = req.op === 'permission' ? req.decision.kind : req.option
      if (!requestHandle || !session.approvals.has(requestHandle)) {
        const previous = req.op === 'permission' ? session.consumed.get(req.requestId)
          : Array.from(session.consumed.values()).includes(req.ask)
        if (chosen === 'allow-once' && previous) return { already: 'allowed' }
        throw new Error('unknown-approval')
      }
      await this.answer(session, requestHandle, chosen === 'allow-once')
      return {}
    }
    if (session.room || session.busy || session.pendingSubmit || session.approvals.size) throw new Error('busy')
    this.forget(session)
    await this.closeStream(session)
    return {}
  }

  private async deleteRoom(room: Room) {
    this.rooms.delete(room.id)
    this.deletedRooms.add(room.id)
    if (this.deletedRooms.size > 64) {
      const oldest = this.deletedRooms.values().next().value!
      this.deletedRooms.delete(oldest)
      this.feeds.remove(this.feeds.id + '/t/' + oldest)
    }
    room.delete()
    const members = Array.from(this.sessions.values()).filter(s => s.room === room)
    await Promise.all(members.map(s => this.releaseMember(s)))
  }

  private async releaseMember(session: Session) {
    // Start cancellation while the original key still resolves. Do not route
    // late approvals or stream events to a replacement with the same seat.
    const cancel = session.busy && this.sessions.get(session.key) === session
      ? this.dispatch({ op: 'cancel', key: session.key }) : undefined
    this.forget(session)
    await Promise.allSettled([cancel, this.closeStream(session)])
  }

  private async replaceSeat(room: Room, req: Extract<z.infer<typeof hiveRequest>, { op: 'room-seat-remove' | 'room-seat-rebind' }>) {
    const old = room.member(req.seat)
    const bound = 'host' in old ? undefined : this.sessions.get(old.key)
    const local = bound === old ? bound : undefined
    let next: Session | Guest | undefined
    if (req.op === 'room-seat-rebind') {
      if (local && (local.busy || local.pendingSubmit || local.approvals.size || local.modeChange === 'pending')) throw new Error('busy')
      const address = req.agent ?? ('host' in old ? old.agent.id + '@' + old.host : old.agent.id)
      const [id, host] = address.split('@')
      const cwd = req.cwd ?? old.cwd
      if (host) {
        if (req.session || (req.mode && req.mode !== (id === 'codex' ? 'auto' : 'default'))) throw new ModeUnavailable()
        const remote = this.feeds.remoteAgent(host, id!)
        next = { host, agent: { id: remote.id, label: remote.label ?? remote.id }, cwd }
      } else {
        if (!local && this.occupied() >= maxRoomMembers) throw new RoomLimit()
        const agent = this.agent(id!)
        const prefix = agent.id + '/'
        if (req.session && !req.session.startsWith(prefix)) throw new Error('session-mismatch')
        const target = req.session
          ? { kind: 'resume' as const, sessionId: hiveKey.parse(req.session.slice(prefix.length)), cwd }
          : { kind: 'create' as const, cwd }
        next = await this.open(agent, target, req.mode, true)
      }
    }
    try {
      if (next && !('host' in next) && (this.closed || this.streams.get(next.streamId) !== next)) throw new Error('closed')
      room.replace(req.seat, next)
    } catch (error) {
      if (next && !('host' in next)) {
        this.forget(next)
        await this.closeStream(next).catch(() => {})
      }
      throw error
    }
    if (next && !('host' in next)) this.sessions.set(next.key, next)
    if (local) await this.releaseMember(local)
    this.publish()
    return {}
  }

  private async closeStream(session: Session) {
    if (session.native) return session.native.close()
    const peer = session.agent.acp ? this.acp! : this.peer
    return peer.closeStream({ streamId: session.streamId })
  }

  // A settings change keeps the parent peer alive. Release only Hive streams.
  disable() {
    const sessions = new Set(this.streams.values())
    this.close()
    for (const session of sessions) void this.closeStream(session).catch(() => {})
  }

  close() {
    this.closed = true
    this.guests.close()
    this.observers.close()
    this.lifetime.abort()
    for (const session of this.sessions.values()) session.syntheticBypass = false
    this.deletedRooms.clear()
    this.rooms.clear()
    this.sessions.clear()
    this.streams.clear()
  }
}
