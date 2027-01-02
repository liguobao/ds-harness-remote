import { randomUUID } from 'node:crypto'
import { codexHistoryPages } from '../codex/thread-pages.js'
import { record, string } from '../virtual-harness-core.js'
import { archivedCodexPrefix, type CodexObservers } from './codex-observers.js'
import { SubmissionUnknown, type CodexSubmissions, type Submission } from './codex-submissions.js'
import type { HiveFeeds } from './feed.js'
import type { VisitingSeat } from './guest.js'
import type { goAcpHistory, goCodexHistory } from './history.js'
import { acceptsMode, type DirectMode } from './modes.js'
import { NotLive } from './not-live.js'
import { maxRoomMembers, Room, type Guest } from './room.js'
import {
  goCodexUpdatedAt,
  ModelChangeRefused,
  ModeUnavailable,
  RoomLimit,
  type AcpPeer,
  type Agent,
  type Claim,
  type HiveRequest,
  type OpenTarget,
  type Peer,
  type RoomSeatChangeRequest,
  type Session,
} from './host-session.js'

type RoomOpenRequest = Extract<HiveRequest, { op: 'room-open' }>
type RoomTargetRequest = Extract<HiveRequest, { room: string }>
type SessionTargetRequest = Extract<HiveRequest, { key: string }>

interface DispatchExtra {
  visitor?: VisitingSeat
  trackedSubmit?: Submission
}

interface NormalizedSeat {
  address: string
  mode: DirectMode | undefined
  cwd: string | undefined
  first: boolean
}

interface CodexSessionRow {
  id: string
  cwd: unknown
  title: string | undefined
  updatedAt: number | undefined
}

export interface DispatchContext {
  readonly feeds: HiveFeeds
  readonly peer: Peer
  readonly acp?: AcpPeer
  readonly rooms: Map<string, Room>
  readonly deletedRooms: Set<string>
  readonly changingRooms: Set<string>
  readonly sessions: Map<string, Session>
  readonly streams: Map<string, Session>
  readonly submissions: CodexSubmissions
  readonly modelMenus: Map<string, unknown>
  readonly peerDeviceId: string
  isClosed(): boolean
  isDirectGo(): boolean
  getObservers(): CodexObservers
  agents(): Agent[]
  agent(id: string): Agent
  occupied(): number
  open(agent: Agent, target: OpenTarget, mode?: DirectMode, forRoom?: boolean, claim?: Claim): Promise<Session>
  dispatch(req: HiveRequest, visitor?: VisitingSeat, trackedSubmit?: Submission): Promise<unknown>
  acpSessionPage(backend: string, cwd?: string, offset?: number): Promise<{
    sessions: { id: string; cwd: string; title: string | undefined; updatedAt: number | undefined }[]
    firstId: string | undefined
    nextOffset: number | undefined
  }>
  acpHistory(backend: string, sessionId: string, cwd?: string, limit?: number): Promise<ReturnType<typeof goAcpHistory>>
  codexHistory(threadId: string, cwd?: string, limit?: number, prepareResume?: boolean, room?: boolean, check?: () => void): Promise<ReturnType<typeof goCodexHistory>>
  setMode(session: Session, mode: DirectMode): Promise<void>
  answer(session: Session, requestHandle: string, allow: boolean, automatic?: boolean): Promise<void>
  forget(session: Session): void
  closeStream(session: Session): Promise<unknown>
  publish(): void
  deleteRoom(room: Room): Promise<void>
  replaceSeat(room: Room, req: RoomSeatChangeRequest): Promise<unknown>
}

// --- Discovery, frames & history ---

async function handleList(ctx: DispatchContext, req: Extract<HiveRequest, { op: 'list' }>) {
  let versions: Record<string, string> = {}
  try {
    versions = (await ctx.acp?.backendVersions?.()) ?? {}
  } catch {
    // Version display is optional; discovery must not fail when probing does.
  }
  return {
    // Go already supplies the native DSH drawer. Keep explicit probes and Hive seats available.
    backends: ctx.agents()
      .filter(a => (req.only ? req.only.includes(a.id) : !req.mode || a.id !== 'dsh'))
      .map(a => ({
        id: a.id,
        label: a.label,
        kind: a.id.startsWith('acp:') ? 'acp' : 'native',
        installed: true,
        resumable: a.id === 'codex' || !!a.acp,
        ...(a.acp && versions[a.acp] ? { version: versions[a.acp] } : {}),
      })),
    live: Array.from(ctx.sessions.values(), session => session.view()),
  }
}

function handleFrames(ctx: DispatchContext, req: Extract<HiveRequest, { op: 'frames' }>) {
  ctx.feeds.receive(req.node, req.frames)
  return Promise.resolve({})
}

async function handlePreview(ctx: DispatchContext, req: Extract<HiveRequest, { op: 'preview' }>) {
  const agent = ctx.agent(req.backend)
  if (!agent.acp && agent.id !== 'codex') throw new Error('unsupported')
  const { events, hasEarlier } = agent.acp
    ? await ctx.acpHistory(agent.acp, req.sessionId, req.cwd, req.limit)
    : await ctx.codexHistory(req.sessionId, req.cwd, req.limit ?? 100)
  return { events, hasEarlier }
}

async function collectCodexSessions(
  ctx: DispatchContext,
  filter: { cwd?: string },
  lang: string | undefined,
  archived: boolean,
  sessions: Map<string, CodexSessionRow>,
) {
  for await (const page of codexHistoryPages(params =>
    ctx.peer.call({ method: 'thread/list', params: { ...params, ...filter, archived } }))) {
    if (ctx.isClosed()) throw new Error('closed')
    for (const thread of page) {
      const id = string(thread.id)
      if (!id) continue
      const updatedAt = goCodexUpdatedAt(thread.updatedAt)
      const previous = sessions.get(id)
      if (previous && (archived || (previous.updatedAt ?? -1) >= (updatedAt ?? -1))) continue
      const label = string(thread.name) || string(thread.preview)?.slice(0, 256)
      const prefix = archived
        ? (lang === 'zh' ? '[归档·只读] ' : '[Archived] ')
        : thread.historyOnly === true
          ? (lang === 'zh' ? '[只读] ' : '[Read only] ')
          : ''
      sessions.set(id, {
        id: archived ? archivedCodexPrefix + id : id,
        cwd: thread.cwd,
        title: prefix ? prefix + (label || id) : label,
        updatedAt,
      })
    }
  }
}

async function handleSessions(ctx: DispatchContext, req: Extract<HiveRequest, { op: 'sessions' }>) {
  const agent = ctx.agent(req.backend)
  if (agent.acp) return { sessions: (await ctx.acpSessionPage(agent.acp, req.cwd)).sessions }
  if (agent.id !== 'codex') return { sessions: [] }
  const filter = req.cwd && req.cwd !== '~' ? { cwd: req.cwd } : {}
  // The Go sessions response has no continuation token. Follow all bounded
  // App Server pages, including pages emptied by the workspace filter.
  const sessions = new Map<string, CodexSessionRow>()
  await collectCodexSessions(ctx, filter, req.lang, false, sessions)
  if (process.env.DSH_REMOTE_CODEX_ARCHIVED_PREVIEWS === '1') {
    await collectCodexSessions(ctx, filter, req.lang, true, sessions)
  }
  return { sessions: [...sessions.values()].sort((a, b) => (b.updatedAt ?? -1) - (a.updatedAt ?? -1)) }
}

async function handleOpen(ctx: DispatchContext, req: Extract<HiveRequest, { op: 'open' }>) {
  return (await ctx.open(ctx.agent(req.backend), req.target, req.mode)).attachment()
}

// --- Room orchestration ---

function normalizeRoomSeats(req: RoomOpenRequest): NormalizedSeat[] {
  if (req.members) {
    return req.members.map(member => ({
      address: member.agent,
      mode: member.mode ?? req.modes?.[member.agent],
      cwd: member.cwd,
      first: member.first ?? req.first?.includes(member.agent) ?? false,
    }))
  }
  return req.agents!.map(address => ({
    address,
    mode: req.modes?.[address],
    cwd: undefined,
    first: req.first?.includes(address) ?? false,
  }))
}

function validateRoomSeats(ctx: DispatchContext, req: RoomOpenRequest, seats: NormalizedSeat[]): (Agent | Guest)[] {
  const addresses = seats.map(seat => seat.address)
  if (addresses[0]!.includes('@') || ctx.rooms.size >= 16) throw new Error('invalid-room')
  for (const id of Object.keys(req.modes ?? {})) {
    if (!addresses.includes(id)) throw new ModeUnavailable()
  }
  if (req.first?.some(a => !addresses.includes(a))) throw new Error('unknown-seat')
  for (const seat of seats) {
    if (!seat.mode) continue
    if (seat.address.includes('@')) {
      if (seat.mode !== (seat.address.startsWith('codex@') ? 'auto' : 'default')) throw new ModeUnavailable()
    } else if (!acceptsMode(ctx.agent(seat.address), seat.mode)) {
      throw new ModeUnavailable()
    }
  }
  const agents = seats.map(seat => {
    const [id, host] = seat.address.split('@')
    if (!host) return ctx.agent(id!)
    const remote = ctx.feeds.remoteAgent(host, id!)
    return { host, agent: { id: remote.id, label: remote.label ?? remote.id }, cwd: seat.cwd ?? req.folders?.[host] }
  })
  if (ctx.occupied() + agents.filter(a => !('host' in a)).length > maxRoomMembers) throw new RoomLimit()
  return agents
}

async function openRoomMembers(
  ctx: DispatchContext,
  req: RoomOpenRequest,
  seats: NormalizedSeat[],
  agents: (Agent | Guest)[],
): Promise<(Session | Guest)[]> {
  const members: (Session | Guest)[] = []
  try {
    for (const [at, agent] of agents.entries()) {
      if ('host' in agent) members.push(agent)
      else members.push(await ctx.open(agent, { kind: 'create', cwd: seats[at]!.cwd ?? req.cwd }, seats[at]!.mode, true))
    }
    for (const member of members) {
      if ('host' in member) ctx.feeds.remoteAgent(member.host, member.agent.id)
      else if (!ctx.streams.has(member.streamId)) throw new Error('closed')
    }
    return members
  } catch (error) {
    for (const member of members) {
      if ('host' in member) continue
      ctx.forget(member)
      await ctx.closeStream(member).catch(() => {})
    }
    throw error
  }
}

async function handleRoomOpen(ctx: DispatchContext, req: RoomOpenRequest) {
  const seats = normalizeRoomSeats(req)
  const agents = validateRoomSeats(ctx, req, seats)
  const members = await openRoomMembers(ctx, req, seats, agents)
  const room = new Room(
    ctx.feeds,
    members,
    req.title ?? req.text.slice(0, 80),
    req.each === true,
    async (key, text) => {
      const result = await ctx.dispatch({ op: 'submit', key, input: { text, clientMessageId: randomUUID() } })
      if (!record(result).accepted) throw new Error('not-accepted')
    },
    async key => {
      const result = await ctx.dispatch({ op: 'cancel', key })
      if (record(result).outcome !== 'requested') throw new Error('unknown')
    },
  )
  for (const member of members) {
    if (!('host' in member)) ctx.sessions.set(member.key, member)
  }
  ctx.rooms.set(room.id, room)
  ctx.publish()
  const starters = req.each ? [] : seats.flatMap((seat, at) => (seat.first ? [room.seatOrder[at]!] : []))
  try {
    await room.say(req.text, undefined, true, undefined, starters.length ? starters : undefined)
  } catch (error) {
    // Opening sends settle individually. Only pre-dispatch validation can fail here.
    await ctx.deleteRoom(room)
    throw error
  }
  // Settings can delete the published room while the opening sends settle.
  if (ctx.rooms.get(room.id) !== room) throw new Error('unknown-room')
  return { room: room.id }
}

async function handleRoomOperation(ctx: DispatchContext, req: RoomTargetRequest): Promise<unknown> {
  if (req.op === 'room-delete' && ctx.deletedRooms.has(req.room)) return {}
  const room = ctx.rooms.get(req.room)
  if (!room) throw new Error('unknown-room')
  if (ctx.changingRooms.has(room.id)) throw new Error('busy')
  switch (req.op) {
    case 'room-delete':
      await ctx.deleteRoom(room)
      return {}
    case 'room-seat-remove':
    case 'room-seat-rebind':
      ctx.changingRooms.add(room.id)
      try { return await ctx.replaceSeat(room, req) } finally { ctx.changingRooms.delete(room.id) }
    case 'room-seat-mode':
      await room.setSeatMode(req.seat, req.mode, async key => {
        const member = ctx.sessions.get(key)
        if (!member || member.room !== room || member.seat !== req.seat) throw new ModeUnavailable()
        await ctx.setMode(member, req.mode)
      })
      return {}
    case 'room-add':
      return room.add(req.title, req.to)
    case 'room-assign':
      await room.assign(req.task, req.to)
      return {}
    case 'room-stop':
      await room.stop()
      return {}
    case 'room-say':
      await room.say(req.text, req.to)
      return {}
  }
}

// --- Session operations ---

// Go reads the optional error message for an unknown outcome. An observer
// cannot say how a turn ended or expose the desktop's actual turn handle.
function readOnlyCancellation() {
  return {
    outcome: 'unknown',
    error: { code: 'read-only', message: 'This connection is read-only for this turn. Stop it where it was started.' },
  }
}

async function resolveObserverOperation(
  ctx: DispatchContext,
  req: SessionTargetRequest,
): Promise<{ handled: true; result: unknown } | { handled: false; session?: Session }> {
  const observers = ctx.getObservers()
  if (req.op === 'attach') {
    ctx.agent('codex')
    return { handled: true, result: await observers.attach(req.key) }
  }
  if (!observers.has(req.key)) return { handled: false }
  if (req.op === 'close') { observers.drop(req.key); return { handled: true, result: {} } }
  if (req.op === 'cancel') {
    // No target is advertised for a desktop observer. An explicit target
    // could refer to a previous writer, so leave its outcome unqualified.
    const result = !req.target && observers.watchingTurn(req.key) ? readOnlyCancellation() : { outcome: 'unknown' }
    return { handled: true, result }
  }
  if (req.op === 'mode') throw new ModeUnavailable()
  if (req.op === 'submit') {
    const claim = observers.claim(req.key)
    if (!claim) return { handled: true, result: { accepted: false, reason: 'busy' } }
    try {
      const session = await ctx.open(
        ctx.agent('codex'),
        { kind: 'resume', sessionId: claim.sessionId, cwd: claim.cwd },
        undefined,
        false,
        claim,
      )
      return { handled: false, session }
    } finally {
      claim.release()
    }
  }
  return { handled: false }
}

function validateLiveSession(
  ctx: DispatchContext,
  req: SessionTargetRequest,
  session: Session | undefined,
  visitor: VisitingSeat | undefined,
): { session: Session; backend: string | undefined } {
  if (!session && req.op === 'attach') throw new NotLive()
  if (!session) throw new Error('not-live')
  if (session.visitor && (req.op === 'mode' || req.op === 'model' || req.op === 'effort' || req.op === 'close' ||
    (req.op === 'submit' && visitor !== session.visitor))) {
    throw new Error('seat-unavailable')
  }
  if (session.room && ctx.changingRooms.has(session.room.id) && req.op !== 'cancel') throw new Error('busy')
  const backend = ctx.agent(session.agent.id).acp
  if (req.op !== 'mode' && req.op !== 'capabilities' &&
    (session.modeChange === 'pending' || (req.op === 'submit' && session.modeChange === 'unconfirmed'))) {
    throw new Error('mode-unconfirmed')
  }
  return { session, backend }
}

async function handleSessionMode(
  ctx: DispatchContext,
  req: Extract<HiveRequest, { op: 'mode' }>,
  session: Session,
) {
  if (session.room) throw new ModeUnavailable()
  await ctx.setMode(session, req.mode)
  return { mode: session.mode, synthetic: session.syntheticBypass }
}

async function refreshSessionModels(ctx: DispatchContext, session: Session) {
  const backend = session.agent.acp
  if (!backend || !ctx.acp) return
  try {
    const models = await ctx.acp.callHive({
      method: 'dsh/sessionModels',
      params: { backend, sessionId: session.sessionId },
    })
    if (ctx.isClosed() || ctx.sessions.get(session.key) !== session) return
    session.setModels(models)
  } catch {
    session.modelsChecked = true
  }
  if (session.models?.options.length) ctx.modelMenus.set(backend, session.modelMenu())
}

async function handleSessionCapabilities(
  ctx: DispatchContext,
  req: Extract<HiveRequest, { op: 'capabilities' }>,
  session: Session,
) {
  if (session.agent.acp && (req.refreshModels || !session.modelsChecked)) {
    await refreshSessionModels(ctx, session)
  }
  return session.capabilities()
}

function handleModelMenu(ctx: DispatchContext, req: Extract<HiveRequest, { op: 'model-menu' }>) {
  if (!ctx.acp) return {}
  let agent: Agent
  try {
    agent = ctx.agent(req.backend)
  } catch {
    return {}
  }
  return agent.acp ? ctx.modelMenus.get(agent.acp) ?? {} : {}
}

async function changeHiveModel(
  ctx: DispatchContext,
  session: Session,
  model: string,
  reasoningEffort?: string,
) {
  const backend = session.agent.acp
  if (!backend || !ctx.acp) throw new ModelChangeRefused()
  if (session.busy || session.pendingSubmit) throw new ModelChangeRefused('busy')
  const live = () => !ctx.isClosed() && ctx.sessions.get(session.key) === session
  const before = JSON.stringify([session.models, session.effort])
  let reply: unknown
  try {
    reply = await ctx.acp.callHive({
      method: 'dsh/selectModel',
      params: {
        sessionId: session.sessionId,
        backend,
        model,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      },
    })
  } catch {
    throw new ModelChangeRefused()
  }
  if (!live()) throw new ModelChangeRefused()
  await refreshSessionModels(ctx, session)
  if (!live()) throw new ModelChangeRefused()
  const selected = record(record(reply).selected)
  const nextModel = string(selected.model) ?? model
  const nextEffort = string(selected.reasoningEffort) ?? reasoningEffort
  if (session.models?.current !== nextModel || (nextEffort !== undefined && session.effort?.current !== nextEffort)) {
    session.noteModelSelection(nextModel, nextEffort)
  }
  if (before !== JSON.stringify([session.models, session.effort])) session.state()
  if (session.models?.options.length) ctx.modelMenus.set(backend, session.modelMenu())
  return session.models?.options.length
    ? {
        kind: 'switched' as const,
        models: session.models,
        effort: session.effort ?? { current: null, levels: [] },
      }
    : { kind: 'switched' as const }
}

async function handleSessionModel(
  ctx: DispatchContext,
  req: Extract<HiveRequest, { op: 'model' }>,
  session: Session,
) {
  if (!session.agent.acp || !ctx.acp || !session.models?.options.some(option => option.id === req.model)) {
    throw new ModelChangeRefused()
  }
  return changeHiveModel(ctx, session, req.model)
}

async function handleSessionEffort(
  ctx: DispatchContext,
  req: Extract<HiveRequest, { op: 'effort' }>,
  session: Session,
) {
  if (req.effort === null) return {}
  const backend = session.agent.acp
  const model = session.models?.current
  const levels = session.models?.options.find(option => option.id === model)?.efforts ?? []
  if (!backend || !ctx.acp || !model || !levels.some(level => level.id === req.effort)) {
    throw new ModelChangeRefused()
  }
  await changeHiveModel(ctx, session, model, req.effort)
  return session.effort ? { effort: session.effort } : {}
}

async function handleSessionAttach(
  ctx: DispatchContext,
  req: Extract<HiveRequest, { op: 'attach' }>,
  session: Session,
) {
  // A reconnect may reattach to the same writer after missing its end.
  if (session.submission?.unknown && ctx.isDirectGo()) {
    await ctx.codexHistory(session.sessionId, session.cwd)
    if (ctx.sessions.get(req.key) !== session) throw new NotLive()
  }
  return session.attachment()
}

async function submitToBackend(
  ctx: DispatchContext,
  req: Extract<HiveRequest, { op: 'submit' }>,
  session: Session,
  backend: string | undefined,
  trackedSubmit: Submission | undefined,
  announce: () => void,
  getTurn: () => number,
) {
  const { clientMessageId, text } = req.input
  const threadId = session.sessionId
  const guarded = trackedSubmit && session.agent.id === 'codex' && ctx.peer.startHiveTurn
  if (!guarded) announce()
  if (session.native) {
    await session.native.submit(text)
    return { accepted: true }
  }
  if (backend) {
    const reply = record(await ctx.acp!.callHive({
      method: 'session/prompt',
      params: { backend, sessionId: threadId, prompt: [{ type: 'text', text }] },
    }))
    if (!reply.accepted) throw new Error('not-accepted')
    const turn = getTurn()
    if (session.busy && session.turn === turn) session.turnId = string(reply.turnId) ?? String(turn)
    return { accepted: true }
  }
  const params = { threadId, input: [{ type: 'text', text }] }
  const result = record(guarded
    ? await guarded.call(ctx.peer, params, () => {
      if (!ctx.isDirectGo() || ctx.sessions.get(req.key) !== session || !session.pendingSubmit
        || session.turnId || session.busy || session.turn !== getTurn()) {
        throw new Error('scope-changed')
      }
      announce()
    })
    : await ctx.peer.call({ method: 'turn/start', params }))
  const turnId = string(record(result.turn).id)
  if (turnId && trackedSubmit) ctx.submissions.confirm(ctx.peerDeviceId, req.key, clientMessageId, turnId)
  if (session.busy && session.turn === getTurn()) session.turnId ??= turnId
  return { accepted: true }
}

function handleSubmitFailure(
  ctx: DispatchContext,
  session: Session,
  clientMessageId: string,
  trackedSubmit: Submission | undefined,
  dispatched: boolean,
  turn: number,
  error: unknown,
): never {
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
    ctx.publish()
  }
  throw error
}

async function handleSessionSubmit(
  ctx: DispatchContext,
  req: Extract<HiveRequest, { op: 'submit' }>,
  session: Session,
  backend: string | undefined,
  trackedSubmit: Submission | undefined,
) {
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
    ctx.publish()
  }
  try {
    return await submitToBackend(ctx, req, session, backend, trackedSubmit, announce, () => turn)
  } catch (error) {
    return handleSubmitFailure(ctx, session, clientMessageId, trackedSubmit, dispatched, turn, error)
  }
}

async function handleSessionCancel(
  ctx: DispatchContext,
  req: Extract<HiveRequest, { op: 'cancel' }>,
  session: Session,
  backend: string | undefined,
) {
  if (req.target && (req.target.instanceId !== session.instanceId || req.target.turnToken !== session.turn)) {
    return { outcome: 'unknown' }
  }
  if (session.native) return { outcome: await session.native.cancel() ? 'requested' : 'unknown' }
  if (!session.turnId) return { outcome: 'unknown' }
  if (session.observing) return readOnlyCancellation()
  if (backend) await ctx.acp!.call({ method: 'session/cancel', params: { sessionId: session.sessionId } })
  else await ctx.peer.call({ method: 'turn/interrupt', params: { threadId: session.sessionId, turnId: session.turnId } })
  return { outcome: 'requested' }
}

async function handleSessionApproval(
  ctx: DispatchContext,
  req: Extract<HiveRequest, { op: 'permission' | 'ask-answer' }>,
  session: Session,
) {
  if (session.observing) throw new Error('unknown-approval')
  const requestHandle = req.op === 'permission'
    ? req.requestId
    : Array.from(session.approvals).find(([, ask]) => ask.id === req.ask)?.[0]
  const chosen = req.op === 'permission' ? req.decision.kind : req.option
  if (!requestHandle || !session.approvals.has(requestHandle)) {
    const previous = req.op === 'permission'
      ? session.consumed.get(req.requestId)
      : Array.from(session.consumed.values()).includes(req.ask)
    if (chosen === 'allow-once' && previous) return { already: 'allowed' }
    throw new Error('unknown-approval')
  }
  await ctx.answer(session, requestHandle, chosen === 'allow-once')
  return {}
}

async function handleSessionClose(ctx: DispatchContext, session: Session) {
  if (session.room || session.busy || session.pendingSubmit || session.approvals.size) throw new Error('busy')
  ctx.forget(session)
  await ctx.closeStream(session)
  return {}
}

function withSession<R extends SessionTargetRequest>(
  handler: (ctx: DispatchContext, req: R, session: Session, backend: string | undefined, extra: DispatchExtra) => Promise<unknown>,
) {
  return async (ctx: DispatchContext, req: R, extra: DispatchExtra): Promise<unknown> => {
    let session = ctx.sessions.get(req.key)
    if (!session && ctx.isDirectGo() && req.key.startsWith('codex/') && ctx.peer.readHiveHistory && !extra.visitor) {
      const observed = await resolveObserverOperation(ctx, req)
      if (observed.handled) return observed.result
      session = observed.session
    }
    const { session: live, backend } = validateLiveSession(ctx, req, session, extra.visitor)
    return handler(ctx, req, live, backend, extra)
  }
}

type DispatchTable = {
  [K in HiveRequest['op']]: (
    ctx: DispatchContext,
    req: Extract<HiveRequest, { op: K }>,
    extra: DispatchExtra,
  ) => Promise<unknown>
}

const dispatchTable: DispatchTable = {
  list: (ctx, req) => handleList(ctx, req),
  frames: (ctx, req) => handleFrames(ctx, req),
  'model-menu': (ctx, req) => Promise.resolve(handleModelMenu(ctx, req)),
  preview: (ctx, req) => handlePreview(ctx, req),
  sessions: (ctx, req) => handleSessions(ctx, req),
  open: (ctx, req) => handleOpen(ctx, req),
  'room-open': (ctx, req) => handleRoomOpen(ctx, req),
  'room-delete': (ctx, req) => handleRoomOperation(ctx, req),
  'room-seat-remove': (ctx, req) => handleRoomOperation(ctx, req),
  'room-seat-rebind': (ctx, req) => handleRoomOperation(ctx, req),
  'room-seat-mode': (ctx, req) => handleRoomOperation(ctx, req),
  'room-add': (ctx, req) => handleRoomOperation(ctx, req),
  'room-assign': (ctx, req) => handleRoomOperation(ctx, req),
  'room-stop': (ctx, req) => handleRoomOperation(ctx, req),
  'room-say': (ctx, req) => handleRoomOperation(ctx, req),
  mode: withSession((ctx, req, session) => handleSessionMode(ctx, req, session)),
  capabilities: withSession((ctx, req, session) => handleSessionCapabilities(ctx, req, session)),
  model: withSession((ctx, req, session) => handleSessionModel(ctx, req, session)),
  effort: withSession((ctx, req, session) => handleSessionEffort(ctx, req, session)),
  attach: withSession((ctx, req, session) => handleSessionAttach(ctx, req, session)),
  submit: withSession((ctx, req, session, backend, extra) => handleSessionSubmit(ctx, req, session, backend, extra.trackedSubmit)),
  cancel: withSession((ctx, req, session, backend) => handleSessionCancel(ctx, req, session, backend)),
  permission: withSession((ctx, req, session) => handleSessionApproval(ctx, req, session)),
  'ask-answer': withSession((ctx, req, session) => handleSessionApproval(ctx, req, session)),
  close: withSession((ctx, _req, session) => handleSessionClose(ctx, session)),
}

export async function dispatchHiveRequest(
  ctx: DispatchContext,
  req: HiveRequest,
  visitor?: VisitingSeat,
  trackedSubmit?: Submission,
): Promise<unknown> {
  if (ctx.isClosed()) throw new Error('closed')
  const handler = dispatchTable[req.op] as (
    context: DispatchContext,
    request: HiveRequest,
    extra: DispatchExtra,
  ) => Promise<unknown>
  if (!handler) throw new Error('unsupported')
  return handler(ctx, req, { visitor, trackedSubmit })
}
