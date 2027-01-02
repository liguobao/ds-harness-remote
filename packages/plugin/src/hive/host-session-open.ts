import { array, record, string } from '../virtual-harness-core.js'
import { archivedCodexPrefix, type CodexObservers } from './codex-observers.js'
import { ChooseWorkspace, createDsh, DshSession, type DshCarrier } from './dsh.js'
import type { HiveFeeds } from './feed.js'
import type { goAcpHistory, goCodexHistory } from './history.js'
import { acceptsMode, acpModeCatalog, codexOptions, confirmedCodexMode, type DirectMode } from './modes.js'
import {
  hiveFolder,
  hiveKey,
  maxDirectSessions,
  ModeUnavailable,
  Session,
  type AcpPeer,
  type Agent,
  type Claim,
  type OpenTarget,
  type Peer,
} from './host-session.js'

type OpenedHistory = ReturnType<typeof goCodexHistory> | ReturnType<typeof goAcpHistory>

interface AcquiredTarget {
  result: unknown
  history?: OpenedHistory
  releaseResume?: () => Promise<void>
}

export interface SessionOpenContext {
  readonly feeds: HiveFeeds
  readonly peer: Peer
  readonly acp?: AcpPeer
  readonly dsh?: DshCarrier
  readonly sessions: Map<string, Session>
  readonly streams: Map<string, Session>
  readonly signal: AbortSignal
  isClosed(): boolean
  isDirectGo(): boolean
  isOpening(): boolean
  setOpening(opening: boolean): void
  getObservers(): CodexObservers
  setMode(session: Session, mode: DirectMode): Promise<void>
  acpHistory(backend: string, sessionId: string, cwd?: string, limit?: number): Promise<ReturnType<typeof goAcpHistory>>
  codexHistory(threadId: string, cwd?: string, limit?: number, prepareResume?: boolean, room?: boolean, check?: () => void): Promise<ReturnType<typeof goCodexHistory>>
  forget(session: Session): void
  closeStream(session: Session): Promise<unknown>
  publish(): void
}

async function findExistingResumeSession(
  ctx: SessionOpenContext,
  agent: Agent,
  target: Extract<OpenTarget, { kind: 'resume' }>,
  mode: DirectMode | undefined,
  forRoom: boolean,
): Promise<Session | undefined> {
  if (agent.id === 'dsh') throw new Error('unsupported')
  for (const existing of ctx.sessions.values()) {
    if (existing.agent.id !== agent.id || existing.sessionId !== target.sessionId) continue
    if (forRoom) throw new Error('already-live')
    if (target.cwd && target.cwd !== '~' && target.cwd !== existing.cwd) throw new Error('workspace-mismatch')
    if (existing.visitor || (existing.room && mode)) throw new ModeUnavailable()
    if (mode && (existing.mode !== mode || existing.modeChange !== 'idle')) await ctx.setMode(existing, mode)
    return existing
  }
  return undefined
}

async function resumeAcpTarget(
  ctx: SessionOpenContext,
  backend: string,
  sessionId: string,
  cwd: string | undefined,
): Promise<AcquiredTarget> {
  const history = await ctx.acpHistory(backend, sessionId, cwd)
  if (ctx.isClosed() || history.running || ctx.acp!.hasStreamFor(sessionId) || ctx.streams.has('session:' + sessionId)) {
    throw new Error('busy')
  }
  const loaded = record(await ctx.acp!.call({ method: 'session/load', params: { backend, sessionId } }))
  return { result: { thread: { id: loaded.sessionId ?? sessionId, cwd: history.cwd } }, history }
}

async function resumeCodexTarget(
  ctx: SessionOpenContext,
  sessionId: string,
  cwd: string | undefined,
  forRoom: boolean,
  claim: Claim | undefined,
): Promise<AcquiredTarget> {
  const history = await ctx.codexHistory(sessionId, cwd, undefined, true, forRoom, () => {
    if (claim && !claim.current()) throw new Error('scope-changed')
  })
  if (history.historyOnly || ((forRoom || ctx.isDirectGo() || claim) && history.activeTurnId)) {
    throw new Error('busy')
  }
  if (claim && (!ctx.isDirectGo() || !claim.current() || history.cwd !== claim.cwd)) {
    throw new Error('scope-changed')
  }
  if (claim && ctx.peer.resumeHiveThread) {
    const resumed = await ctx.peer.resumeHiveThread(sessionId)
    return { result: resumed.result, history, releaseResume: resumed.release }
  }
  const result = await ctx.peer.call({ method: 'thread/resume', params: { threadId: sessionId } })
  return { result, history }
}

async function createDshTarget(ctx: SessionOpenContext, cwd: string | undefined): Promise<AcquiredTarget> {
  const created = await createDsh(ctx.dsh!, cwd, ctx.signal)
  return { result: { thread: { id: created.sessionId, cwd: created.cwd } } }
}

async function createAcpTarget(ctx: SessionOpenContext, backend: string, requestedCwd: string | undefined): Promise<AcquiredTarget> {
  let cwd = requestedCwd
  if (!cwd || cwd === '~') {
    const roots = array(await ctx.acp!.call({ method: 'dsh/workspaceList', params: { backend } }))
    if (roots.length !== 1) throw new ChooseWorkspace()
    cwd = hiveFolder.parse(record(roots[0]).path)
  }
  if (ctx.isClosed()) throw new Error('closed')
  const created = record(await ctx.acp!.callHive({ method: 'session/new', params: { backend, cwd } }))
  return { result: { thread: { id: created.sessionId, cwd } } }
}

async function createCodexTarget(
  ctx: SessionOpenContext,
  requestedCwd: string | undefined,
  forRoom: boolean,
  mode: DirectMode | undefined,
): Promise<AcquiredTarget> {
  let cwd = requestedCwd
  if (!cwd || cwd === '~') {
    const projects = record(await ctx.peer.call({ method: 'project/list', params: { limit: 2 } }))
    const roots = array(projects.data).flatMap(project => array(record(project).roots))
    if (roots.length !== 1 || projects.nextCursor) throw new ChooseWorkspace()
    cwd = hiveFolder.parse(record(roots[0]).path)
  }
  if (ctx.isClosed()) throw new Error('closed')
  const result = await ctx.peer.call({
    method: 'thread/start',
    params: {
      cwd,
      ...(forRoom && mode === 'full-access' ? { permissionPreset: 'danger-full-access' } : {}),
    },
  })
  return { result }
}

function acquireBackendTarget(
  ctx: SessionOpenContext,
  agent: Agent,
  target: OpenTarget,
  mode: DirectMode | undefined,
  forRoom: boolean,
  claim: Claim | undefined,
): Promise<AcquiredTarget> {
  if (target.kind === 'resume') {
    return agent.acp
      ? resumeAcpTarget(ctx, agent.acp, target.sessionId, target.cwd)
      : resumeCodexTarget(ctx, target.sessionId, target.cwd, forRoom, claim)
  }
  if (agent.id === 'dsh') return createDshTarget(ctx, target.cwd)
  if (agent.acp) return createAcpTarget(ctx, agent.acp, target.cwd)
  return createCodexTarget(ctx, target.cwd, forRoom, mode)
}

function assertSessionAvailable(
  ctx: SessionOpenContext,
  agent: Agent,
  target: OpenTarget,
  session: Session,
  history: OpenedHistory | undefined,
) {
  if (target.kind === 'resume' && (session.sessionId !== target.sessionId || (history?.cwd && session.cwd !== history.cwd))) {
    throw new Error('session-mismatch')
  }
  for (const live of ctx.streams.values()) {
    if ((live.agent.id === agent.id || (agent.acp && live.agent.acp)) && live.sessionId === session.sessionId) {
      throw new Error('session-collision')
    }
  }
}

async function hydrateSessionMetadata(
  ctx: SessionOpenContext,
  session: Session,
  agent: Agent,
  result: unknown,
  thread: Record<string, unknown>,
  history: OpenedHistory | undefined,
  forRoom: boolean,
  claim: Claim | undefined,
) {
  if (agent.id === 'codex') {
    session.nativeMode = confirmedCodexMode(result)
    session.options = codexOptions
  } else if (agent.acp) {
    const modes = await Promise.resolve(ctx.acp!.callHive({
      method: 'dsh/sessionModes',
      params: { backend: agent.acp, sessionId: session.sessionId },
    })).catch(() => undefined)
    if (ctx.isClosed()) throw new Error('closed')
    const catalog = acpModeCatalog(agent.acp, modes)
    session.options = catalog.options
    session.nativeMode = catalog.current
    const models = await Promise.resolve(ctx.acp!.callHive({
      method: 'dsh/sessionModels',
      params: { backend: agent.acp, sessionId: session.sessionId },
    })).catch(() => undefined)
    if (ctx.isClosed()) throw new Error('closed')
    if (models === undefined) session.modelsChecked = true
    else session.setModels(models)
  }
  if (claim && (!ctx.isDirectGo() || !claim.current() || !history || history.activeTurnId
    || session.cwd !== claim.cwd || record(thread.status).type === 'active')) {
    throw new Error('busy')
  }
  if (history) {
    session.turn = history.turn
    session.seq = history.seq
    session.turnId = history.activeTurnId
    session.busy = !!session.turnId
    for (const event of history.events) ctx.feeds.append(session.feed, event)
  }
  if (!forRoom && ctx.isDirectGo() && agent.id === 'codex') {
    session.observing = !!claim
    session.lastTerminal = !history || !history.turn ? null : 'terminal' in history ? history.terminal?.id : undefined
    session.title = history && 'title' in history ? string(history.title) : undefined
    session.replay = history
      ? [...('earlierEvents' in history ? array(history.earlierEvents) : []), ...history.events]
      : []
  }
}

async function attachSessionStream(
  ctx: SessionOpenContext,
  session: Session,
  agent: Agent,
  releaseHolder: { release?: () => Promise<void> },
) {
  if (agent.id === 'dsh') {
    session.nativeMode = 'default'
    session.native = new DshSession(ctx.dsh!, session.sessionId)
    await session.native.follow(ctx.signal, (kind, answer) => {
      if (!session.busy || ctx.isClosed()) return
      if (answer && kind === 'completed') session.message(String(session.turn), answer)
      session.finish(kind)
      ctx.publish()
    }, () => ctx.forget(session))
    return
  }
  if (agent.acp) {
    ctx.streams.set('session:' + session.sessionId, session)
    await ctx.acp!.openStream({ streamId: session.streamId, sessionId: session.sessionId })
    return
  }
  await ctx.peer.openStream({ streamId: session.streamId, threadId: session.sessionId })
  releaseHolder.release = undefined // closeStream now owns the subscription.
}

async function finalizeOpenedSession(
  ctx: SessionOpenContext,
  session: Session,
  agent: Agent,
  target: OpenTarget,
  mode: DirectMode | undefined,
  forRoom: boolean,
  claim: Claim | undefined,
  history: OpenedHistory | undefined,
) {
  if (!ctx.streams.has(session.streamId) || ctx.isClosed()) throw new Error('closed')
  // A new room thread must confirm full access on creation. Never retry
  // an ambiguous elevation through thread/resume.
  if (forRoom && target.kind === 'create' && agent.id === 'codex' && mode === 'full-access' && session.mode !== mode) {
    throw new ModeUnavailable()
  }
  // Go sends 'default' even for adapters without a permission picker.
  const backendDefault = mode === 'default' && (!session.options.length ||
    (forRoom && session.mode && !session.options.some(option => option.id === 'default')))
  if (mode && session.mode !== mode && !backendDefault) {
    await ctx.setMode(session, mode)
  }
  // Keep the exact feed the stock app is already following. Promotion
  // happens only after an explicit submit and a successful stream open.
  if (claim && history) {
    if (!ctx.isDirectGo() || !claim.current() || session.busy) throw new Error('busy')
    claim.commit(history)
    ctx.feeds.remove(session.feed)
    session.feed = claim.feed
    session.state()
  } else if (agent.id === 'codex') {
    ctx.getObservers().drop(session.key)
  }
}

export async function openHiveSession(
  ctx: SessionOpenContext,
  agent: Agent,
  target: OpenTarget,
  mode?: DirectMode,
  forRoom = false,
  claim?: Claim,
): Promise<Session> {
  if (mode && !acceptsMode(agent, mode)) throw new ModeUnavailable()
  if (agent.id === 'codex' && target.kind === 'resume' && target.sessionId.startsWith(archivedCodexPrefix)) {
    throw new Error('history-only')
  }
  if (ctx.isClosed() || ctx.isOpening()) throw new Error('busy')
  ctx.setOpening(true)
  const releaseHolder: { release?: () => Promise<void> } = {}
  try {
    if (target.kind === 'resume') {
      const existing = await findExistingResumeSession(ctx, agent, target, mode, forRoom)
      if (existing) return existing
    }
    const directCount = Array.from(ctx.sessions.values()).filter(s => !s.room && !s.visitor).length
    if (!forRoom && directCount >= maxDirectSessions) throw new Error('busy')
    const acquired = await acquireBackendTarget(ctx, agent, target, mode, forRoom, claim)
    releaseHolder.release = acquired.releaseResume
    if (ctx.isClosed()) throw new Error('closed')
    const thread = record(record(acquired.result).thread)
    const session = new Session(ctx.feeds, hiveKey.parse(thread.id), hiveFolder.parse(thread.cwd), agent)
    assertSessionAvailable(ctx, agent, target, session, acquired.history)
    await hydrateSessionMetadata(ctx, session, agent, acquired.result, thread, acquired.history, forRoom, claim)
    ctx.streams.set(session.streamId, session)
    session.state()
    try {
      await attachSessionStream(ctx, session, agent, releaseHolder)
      await finalizeOpenedSession(ctx, session, agent, target, mode, forRoom, claim, acquired.history)
    } catch (error) {
      ctx.forget(session)
      await ctx.closeStream(session).catch(() => {})
      throw error
    }
    // Do not expose a partially opened room to other calls on this connection.
    if (!forRoom) {
      ctx.sessions.set(session.key, session)
      ctx.publish()
    }
    return session
  } finally {
    await releaseHolder.release?.().catch(() => {})
    ctx.setOpening(false)
  }
}
