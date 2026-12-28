import { triggerLightHaptic, triggerResultHaptic, triggerSelectionHaptic } from '../ui/haptics'
import { friendlyError, isRecoverableTransportError, isRpcTimeoutError } from '../lib/errors'
import { parseHandoffMessage } from '../lib/handoff-context'
import { firstLineSnippet, harnessDisplayName, isHandoffRawText, sanitizeHandoffDisplayTitle } from '../lib/handoff-preview'
import { isAcpManagedBackend, type AcpManagedBackend } from '../lib/workspace-key'
import { strings as zhCN } from '../locales/i18n'
import { resolveHarnessSendMode } from '../screens/chat/composer-gate'
import { browseScope, recordHandoffOrigin } from '../services/browse-memory'
import { codexGoalFrame, codexPermissionPresetFromResponse, codexThreadId } from '../services/codex'
import { cursorNativeId } from '../services/cursor'
import { createNativeRpcId } from '../services/rpc-id'
import type { ChatFile, ChatItem, PromptImage, RemoteSession, SendMessageResult } from '../types'
import { acpClientForBackend } from './acp-backend-helpers'
import { mergeCodexTitle, withCodexPermissionState } from './codex-session-state'
import { inboxRpcIds } from './message-helpers'
import type { SessionAccess } from './session-runtime'
import { isRecord, record, stringValue } from './session-state'
import type { AppState } from './store-state'

export interface ValidatedSendTarget {
  session: RemoteSession
  text: string
}

export interface PreparedOptimisticPrompt {
  optimistic: ChatItem
  optimisticAcpTitle: string
  requestRpcId: string
  runningAtSend: boolean
  harnessSendMode: ReturnType<typeof resolveHarnessSendMode>
  expectQueued: boolean
  acpPromptAfter: string | null | undefined
}

type CodexPromptInputPart =
  | { type: 'text'; text: string }
  | { type: 'image'; mediaType: PromptImage['mediaType']; data: string }

function isCodexSessionReady({ get, runtime }: SessionAccess, session: RemoteSession): boolean {
  return get().codexReadySessionId === session.sessionId
    && runtime.activeCodexStream !== undefined
    && runtime.activeCodexTimeline?.session.nativeId === codexThreadId(session)
}

/**
 * Stage 1: flush pending stream frames, clear stale command output, and fail
 * closed before any optimistic row is created when preconditions are unmet.
 */
export function validateSendPreconditions(
  access: SessionAccess,
  input: string,
  images: PromptImage[],
  files: ChatFile[],
): ValidatedSendTarget | undefined {
  const { get, set, runtime } = access
  if (get().busyAction?.startsWith('session:')) return undefined
  runtime.flushPendingMuxFrames()
  runtime.flushPendingCursorFrames()
  if (get().selectedSession?.backend === 'codex') runtime.flushPendingCodexFrames()
  set({ commandResult: undefined })
  const session = get().selectedSession
  const text = input.trim()
  if (session === undefined || (text.length === 0 && images.length === 0 && files.length === 0)) return undefined
  // Fail closed before the optimistic row is inserted. Without this guard an
  // offline prompt becomes a `local:` row marked failed/unconfirmed and the
  // call returns 'kept', which forbids the caller from restoring the draft.
  if (get().connection.phase !== 'connected' || get().acpReadOnlySessionId === session.sessionId) return undefined
  if (session.backend === 'codex' && !isCodexSessionReady(access, session)) return undefined
  return { session, text }
}

async function executeCodexGoalRequest(
  client: ReturnType<SessionAccess['runtime']['connection']['requireCodex']>,
  threadId: string,
  argument: string | { objective: string } | undefined,
) {
  if (typeof argument === 'object') return client.setGoal(threadId, argument)
  switch (argument) {
    case 'clear':
      await client.clearGoal(threadId)
      return null
    case 'pause':
    case 'resume':
      return client.setGoal(threadId, { status: argument === 'pause' ? 'paused' : 'active' })
    case undefined:
      return client.getGoal(threadId)
    default:
      return client.setGoal(threadId, { objective: argument })
  }
}

/** Explicit panel actions do not reinterpret objective text as slash commands. */
export async function updateCodexGoal(
  access: SessionAccess,
  sessionId: string,
  update: { objective: string } | { status: 'active' | 'paused' },
): Promise<boolean> {
  const state = access.get()
  const session = state.selectedSession
  if (session?.sessionId !== sessionId || session.backend !== 'codex'
    || state.connection.phase !== 'connected' || state.busyAction !== undefined
    || !isCodexSessionReady(access, session)) return false
  if ('objective' in update) {
    const objective = update.objective.trim()
    if (!objective || objective.length > 64 * 1024) return false
    return await dispatchCodexGoalCommand(access, session, { objective }, [], []) === 'sent'
  }
  return await dispatchCodexGoalCommand(access, session, update.status === 'active' ? 'resume' : 'pause', [], []) === 'sent'
}

async function dispatchCodexGoalCommand(
  { get, set, runtime }: SessionAccess,
  session: RemoteSession,
  argument: string | { objective: string } | undefined,
  images: PromptImage[],
  files: ChatFile[],
): Promise<SendMessageResult> {
  if (get().busyAction === 'command' || images.length > 0 || files.length > 0) return 'rejected'
  const threadId = codexThreadId(session)
  const stream = runtime.activeCodexStream
  const generation = runtime.sessionLoadGeneration
  const connectionGeneration = runtime.connectionGeneration
  const isCurrent = () => runtime.sessionLoadGeneration === generation
    && runtime.connectionGeneration === connectionGeneration
    && runtime.activeCodexStream === stream
    && get().selectedSession?.sessionId === session.sessionId
    && get().connection.phase === 'connected'
  runtime.flushPendingCodexFrames()
  const before = runtime.activeCodexTimeline?.session.goal
  set({ busyAction: 'command', error: undefined })
  try {
    const client = runtime.connection.requireCodex()
    const goal = await executeCodexGoalRequest(client, threadId, argument)
    runtime.flushPendingCodexFrames()
    if (isCurrent() && runtime.activeCodexTimeline?.session.goal === before) {
      get().handleCodexFrame(codexGoalFrame(threadId, goal))
    }
    if (isCurrent() && argument === undefined) {
      const currentGoal = runtime.activeCodexTimeline?.session.goal
      const labels = zhCN.sessionActivity
      set({
        commandResult: {
          sessionId: session.sessionId,
          text: currentGoal == null ? labels.noGoal : `${labels[currentGoal.status]} · ${currentGoal.objective}`,
        },
      })
    }
    return 'sent'
  } catch (error) {
    if (isCurrent()) set({ error: friendlyError(error) })
    return 'rejected'
  } finally {
    if (runtime.sessionLoadGeneration === generation && get().busyAction === 'command') set({ busyAction: undefined })
  }
}

// Ordinary prompts and approvals can take over busyAction during a long
// compaction. Only the command that owns this session may settle its result.
export function hasPendingHarnessCommand(state: AppState, runtime: SessionAccess['runtime']): boolean {
  const pending = state.pendingHarnessCommand
  return pending !== undefined && pending.sessionId === state.selectedSession?.sessionId
    && pending.loadGeneration === runtime.sessionLoadGeneration
    && pending.connectionGeneration === runtime.connectionGeneration
}

async function dispatchHarnessCommand(
  { get, set, runtime }: SessionAccess,
  session: RemoteSession,
  images: PromptImage[],
  kind: 'compaction' | 'command',
  execute: (bindOperation: (operationId: string) => void) => Promise<string | undefined>,
): Promise<SendMessageResult> {
  if (hasPendingHarnessCommand(get(), runtime)) {
    set({ error: zhCN.errors.AGENT_BUSY })
    return 'rejected'
  }
  let command: NonNullable<AppState['pendingHarnessCommand']> = {
    kind,
    sessionId: session.sessionId,
    loadGeneration: runtime.sessionLoadGeneration,
    connectionGeneration: runtime.connectionGeneration,
  }
  set({ pendingHarnessCommand: command, busyAction: 'command', error: undefined })
  const bindOperation = (operationId: string) => {
    const state = get()
    if (!operationId || command.operationId || state.pendingHarnessCommand !== command || !hasPendingHarnessCommand(state, runtime)) return
    command = { ...command, operationId }
    set({ pendingHarnessCommand: command })
  }
  const settle = (result: Pick<AppState, 'commandResult' | 'error'>) => {
    const state = get()
    if (state.pendingHarnessCommand !== command) return
    set({
      pendingHarnessCommand: undefined,
      ...(hasPendingHarnessCommand(state, runtime) ? {
        ...result,
        ...(state.busyAction === 'command' ? { busyAction: undefined } : {}),
      } : {}),
    })
  }
  try {
    if (images.length > 0) throw new Error(zhCN.messageActions.unavailable)
    const text = await execute(bindOperation)
    settle({ commandResult: text?.trim() ? { sessionId: session.sessionId, text } : undefined })
    return 'sent'
  } catch (error) {
    settle({ error: friendlyError(error) })
    return 'rejected'
  }
}

/**
 * Stage 2: intercept slash commands (Codex `/goal`, Harness async `/compact`,
 * and Harness generic commands) without inserting an optimistic prompt row.
 * Returns `undefined` synchronously for normal prompts so Stage 3/4 run in the
 * same microtask turn before the first network `await`.
 */
export function tryDispatchSlashCommand(
  access: SessionAccess,
  session: RemoteSession,
  text: string,
  images: PromptImage[],
  files: ChatFile[],
): Promise<SendMessageResult> | undefined {
  if (session.backend === 'codex') {
    const goalCommand = /^\/goal(?:\s+([\s\S]+))?$/u.exec(text)
    if (goalCommand !== null) {
      return dispatchCodexGoalCommand(access, session, goalCommand[1], images, files)
    }
    return undefined
  }
  const isHarness = session.backend === undefined || session.backend === 'harness'
  if (!isHarness) return undefined
  if (/^\/compact(?:\s|$)/u.test(text) && access.runtime.connection.requireProxy().supportsAsyncCompaction) {
    // Observe the tracked operation exactly once. Never resubmit an
    // unconfirmed command, even when another draft is already being sent.
    return dispatchHarnessCommand(access, session, images, 'compaction', async bindOperation => {
      const outcome = await access.runtime.connection.requireProxy().compactSessionTracked(session.sessionId, {
        onStatus: status => {
          if (status.sessionId === session.sessionId) bindOperation(status.operationId)
        },
      })
      if (outcome.kind === 'unconfirmed') return outcome.message
      if (outcome.status.state !== 'succeeded') throw new Error(outcome.status.message ?? zhCN.messageActions.failed)
      return outcome.status.message
    })
  }
  if (/^\/(?:file|goal|plan|feedback|compact|export)(?:\s|$)/u.test(text)) {
    return dispatchHarnessCommand(access, session, images, 'command', async () => {
      const result = await access.runtime.connection.requireProxy().sessionExecuteCommand(session.sessionId, text)
      if (result.kind === 'error') throw new Error(result.text ?? zhCN.messageActions.failed)
      return result.text
    })
  }
  return undefined
}

/** Pure helper deriving the optimistic title for a blank ACP session. */
export function resolveOptimisticAcpTitle(
  text: string,
  parsedHandoff: ReturnType<typeof parseHandoffMessage>,
): string {
  if (parsedHandoff !== undefined) {
    return parsedHandoff.meta.sourceTitle?.trim()
      || firstLineSnippet(parsedHandoff.instruction, 60)
      || `${harnessDisplayName(parsedHandoff.meta.sourceBackend)} → ${harnessDisplayName(parsedHandoff.meta.targetBackend)}`
  }
  if (isHandoffRawText(text)) {
    return sanitizeHandoffDisplayTitle(text, zhCN.handoff.title) ?? zhCN.handoff.title
  }
  return text.slice(0, 60) || zhCN.chat.unnamedImage
}

function recordParsedHandoffOrigin(
  state: AppState,
  sessionId: string,
  parsedHandoff: NonNullable<ReturnType<typeof parseHandoffMessage>>,
): void {
  const fallbackTitle = firstLineSnippet(parsedHandoff.instruction, 80)
  recordHandoffOrigin(browseScope(state), sessionId, {
    sourceBackend: parsedHandoff.meta.sourceBackend,
    targetBackend: parsedHandoff.meta.targetBackend,
    sourceSessionId: parsedHandoff.meta.sourceSessionId,
    ...(parsedHandoff.meta.sourceTitle !== undefined ? { sourceTitle: parsedHandoff.meta.sourceTitle } : {}),
    ...(fallbackTitle !== undefined ? { fallbackTitle } : {}),
    preset: parsedHandoff.meta.preset,
    createdAt: parsedHandoff.meta.createdAt,
  })
}

function resolveAcpPromptAfter(
  { get, runtime }: SessionAccess,
  session: RemoteSession,
): string | null | undefined {
  const previousMessages = get().messages[session.sessionId] ?? []
  const previousAcpUser = isAcpManagedBackend(session.backend)
    ? previousMessages.findLast(item =>
      item.kind === 'message' && item.role === 'user' && item.sendState === undefined
      && (item.nativeSeq !== undefined || item.id.startsWith('local:')))
    : undefined
  if (previousAcpUser !== undefined) return previousAcpUser.id
  const emptyAcpHistory = runtime.emptyAcpHistory
  const startedWithoutHistory = previousMessages.length === 0
    && emptyAcpHistory?.sessionId === session.sessionId
    && emptyAcpHistory.loadGeneration === runtime.sessionLoadGeneration
    && emptyAcpHistory.connectionGeneration === runtime.connectionGeneration
  return startedWithoutHistory ? null : undefined
}

/**
 * Stage 3: record handoff origin metadata, compute send mode and ACP history
 * anchor, and insert the `local:` optimistic message row into store state.
 */
export function prepareOptimisticPrompt(
  access: SessionAccess,
  session: RemoteSession,
  text: string,
  images: PromptImage[],
  reuseRpcId: string | undefined,
  files: ChatFile[],
): PreparedOptimisticPrompt {
  const { get, set } = access
  const parsedHandoff = parseHandoffMessage(text)
  if (parsedHandoff !== undefined) {
    recordParsedHandoffOrigin(get(), session.sessionId, parsedHandoff)
  }
  const optimisticAcpTitle = resolveOptimisticAcpTitle(text, parsedHandoff)
  const requestRpcId = reuseRpcId ?? createNativeRpcId()
  // DSH semantics (`ui-conversation.busyEnter`): while a turn is active,
  // prompts default to `'queue'` unless the user selected `'steer'`.
  const runningAtSend = session.running === true || get().busyAction === 'send-message'
  const harnessSendMode = resolveHarnessSendMode({
    running: runningAtSend,
    preferredMode: get().busySendMode,
  })
  const expectQueued = runningAtSend && harnessSendMode === 'queue'
  const acpPromptAfter = resolveAcpPromptAfter(access, session)
  const isHarness = session.backend === undefined || session.backend === 'harness'
  const optimistic: ChatItem = {
    kind: 'message',
    // `local:` prefix is load-bearing for mergeCodexLive's optimistic matching;
    // the rpcId suffix keeps the id unique when several prompts are queued in
    // the same millisecond (duplicate keys corrupt the merged timeline).
    id: `local:${requestRpcId}`,
    sessionId: session.sessionId,
    role: 'user',
    text,
    ...(images.length === 0 ? {} : { images: images.map(image => ({ uri: image.uri, name: image.name })) }),
    ...(files.length === 0 ? {} : { files }),
    createdAt: Date.now(),
    requestRpcId,
    // Retry material travels with the row (not a module map) so image rows
    // stay resendable across reconnects and cannot leak after cleanup.
    promptImages: images,
    ...(!runningAtSend && isHarness ? { submittedWhileIdle: true } : {}),
  }
  set(state => ({
    messages: {
      ...state.messages,
      [session.sessionId]: [
        ...(state.messages[session.sessionId] ?? []).filter(item => item.id !== optimistic.id),
        optimistic,
      ],
    },
    busyAction: 'send-message',
    error: undefined,
  }))
  return {
    optimistic,
    optimisticAcpTitle,
    requestRpcId,
    runningAtSend,
    harnessSendMode,
    expectQueued,
    acpPromptAfter,
  }
}

function finishStandardPromptSend(
  set: SessionAccess['set'],
  mode: 'send' | 'steer',
  isCurrentTarget: () => boolean,
): 'sent' {
  set(state => state.busyAction === 'send-message' ? { busyAction: undefined } : {})
  if (isCurrentTarget()) {
    if (mode === 'steer') triggerLightHaptic()
    else triggerSelectionHaptic()
  }
  return 'sent'
}

function markCodexOptimisticFailed(set: SessionAccess['set'], sessionId: string, optimisticId: string): void {
  set(state => ({
    messages: {
      ...state.messages,
      [sessionId]: (state.messages[sessionId] ?? []).map(item =>
        item.id === optimisticId && item.kind === 'message'
          ? { ...item, sendState: 'failed' as const }
          : item),
    },
    ...(state.busyAction === 'send-message' ? { busyAction: undefined } : {}),
  }))
}

// The RPC can succeed before the user item reaches the subscription. Keep
// the confirmed turn on that local row so a history read can identify it.
function confirmCodexPrompt(
  set: SessionAccess['set'], sessionId: string, optimisticId: string, turnId: string, mode: 'start' | 'steer',
): void {
  set(state => {
    const rows = state.messages[sessionId]
    const index = rows?.findIndex(item => item.id === optimisticId) ?? -1
    const local = rows?.[index]
    if (!rows || local?.kind !== 'message') return {}
    const next = rows.slice()
    next[index] = { ...local, codexTurnId: turnId, submittedWhileIdle: mode === 'start' }
    return { messages: { ...state.messages, [sessionId]: next } }
  })
}

function markCodexTurnRunning(
  { set, runtime }: SessionAccess,
  sessionId: string,
  threadId: string,
  turnId: string | undefined,
  firstPrompt?: string,
): void {
  const alreadyCompleted = turnId !== undefined && runtime.isCodexTurnCompleted(threadId, turnId)
  if (alreadyCompleted && !firstPrompt) return
  if (!alreadyCompleted && runtime.activeCodexTimeline?.session.nativeId === threadId) {
    runtime.activeCodexTimeline = {
      ...runtime.activeCodexTimeline,
      ...(turnId === undefined ? {} : { activeTurnId: turnId }),
      session: { ...runtime.activeCodexTimeline.session, status: 'running' },
    }
  }
  const update = (item: RemoteSession) => {
    const next = alreadyCompleted ? item : { ...item, running: true }
    return firstPrompt ? mergeCodexTitle(next, undefined, firstPrompt) : next
  }
  set(state => ({
    sessions: state.sessions.map(item => item.sessionId === sessionId ? update(item) : item),
    selectedSession: state.selectedSession?.sessionId === sessionId
      ? update(state.selectedSession)
      : state.selectedSession,
  }))
}

export async function startCodexTurn(
  access: SessionAccess,
  session: RemoteSession,
  client: ReturnType<SessionAccess['runtime']['connection']['requireCodex']>,
  threadId: string,
  promptInput: CodexPromptInputPart[],
  optimisticId: string,
  isCurrentTarget: () => boolean,
): Promise<SendMessageResult | undefined> {
  const { get, set, runtime } = access
  const selection = get().sessionModels?.current
  // Continuing a thread inherits its current Host policy. Permission
  // overrides belong to selectPermission, where the user changes it.
  const resumeResult = await client.request('thread/resume', {
    threadId,
    ...(selection?.provider === 'codex' ? { model: selection.model } : {}),
  })
  if (!isCurrentTarget()) {
    markCodexOptimisticFailed(set, session.sessionId, optimisticId)
    return 'rejected'
  }
  const serverPreset = codexPermissionPresetFromResponse(resumeResult)
  if (serverPreset !== undefined) {
    set(state => withCodexPermissionState(state, session.sessionId, serverPreset))
  }
  const result = record(await client.request('turn/start', {
    threadId,
    input: promptInput,
    ...(selection?.provider === 'codex'
      ? {
        model: selection.model,
        ...(selection.reasoningEffort === undefined ? {} : { effort: selection.reasoningEffort }),
      }
      : {}),
  }))
  runtime.flushPendingCodexFrames()
  if (!isCurrentTarget()) {
    set(state => state.busyAction === 'send-message' ? { busyAction: undefined } : {})
    return 'sent'
  }
  const turnId = stringValue(record(result.turn).id)
  if (turnId !== undefined) confirmCodexPrompt(set, session.sessionId, optimisticId, turnId, 'start')
  const firstPrompt = session.blank ? promptInput.find(part => part.type === 'text')?.text : undefined
  markCodexTurnRunning(access, session.sessionId, threadId, turnId, firstPrompt)
  return undefined
}

/** Stage 4a: dispatch a prompt over the Codex data plane (`turn/steer` or `thread/resume` + `turn/start`). */
export async function dispatchCodexPrompt(
  access: SessionAccess,
  session: RemoteSession,
  text: string,
  images: PromptImage[],
  optimisticId: string,
): Promise<SendMessageResult> {
  const { get, set, runtime } = access
  const client = runtime.connection.requireCodex()
  const threadId = codexThreadId(session)
  const loadGeneration = runtime.sessionLoadGeneration
  const connGeneration = runtime.connectionGeneration
  const isCurrentTarget = () => loadGeneration === runtime.sessionLoadGeneration
    && connGeneration === runtime.connectionGeneration
    && get().selectedSession?.sessionId === session.sessionId
  const promptInput: CodexPromptInputPart[] = [
    ...(text.length === 0 ? [] : [{ type: 'text' as const, text }]),
    ...images.map(image => ({ type: 'image' as const, mediaType: image.mediaType, data: image.data })),
  ]
  const activeTurnId = runtime.activeCodexTimeline?.session.nativeId === threadId
    ? runtime.activeCodexTimeline.activeTurnId
    : undefined
  if (activeTurnId !== undefined) {
    await client.request('turn/steer', { threadId, expectedTurnId: activeTurnId, input: promptInput })
    if (isCurrentTarget()) confirmCodexPrompt(set, session.sessionId, optimisticId, activeTurnId, 'steer')
    return finishStandardPromptSend(set, 'steer', isCurrentTarget)
  }
  const earlyOutcome = await startCodexTurn(access, session, client, threadId, promptInput, optimisticId, isCurrentTarget)
  return earlyOutcome ?? finishStandardPromptSend(set, 'send', isCurrentTarget)
}

/** Stage 4b: dispatch a prompt over an ACP-managed backend data plane. */
export async function dispatchAcpPrompt(
  access: SessionAccess,
  session: RemoteSession,
  backend: AcpManagedBackend,
  text: string,
  images: PromptImage[],
  prepared: PreparedOptimisticPrompt,
): Promise<SendMessageResult> {
  const { get, set, runtime } = access
  if (backend === 'cursor' && images.length > 0) throw new Error(zhCN.runtime.cursorTextOnly)
  if (backend === 'pi' && images.length > 0) throw new Error(zhCN.runtime.piTextOnly)
  // Always re-bind the ACP stream on the current RemoteClientCore before
  // prompting. After WebRTC flaps / Metro reload the module-level handle
  // can point at a dead core while RPC still works on a new one.
  const streamGeneration = runtime.sessionLoadGeneration
  const connectionGeneration = runtime.connectionGeneration
  const isCurrentTarget = () => streamGeneration === runtime.sessionLoadGeneration
    && connectionGeneration === runtime.connectionGeneration
    && get().selectedSession?.sessionId === session.sessionId
  await runtime.ensureCursorStream(session, () => streamGeneration === runtime.sessionLoadGeneration
    && get().selectedSession?.sessionId === session.sessionId)
  set(state => ({
    sessions: state.sessions.map(item => item.sessionId === session.sessionId
      ? { ...item, running: true, blank: false, title: item.blank && !item.titleOverridden ? prepared.optimisticAcpTitle : item.title }
      : item),
    selectedSession: state.selectedSession?.sessionId === session.sessionId
      ? {
        ...state.selectedSession,
        running: true,
        blank: false,
        title: state.selectedSession.blank && !state.selectedSession.titleOverridden ? prepared.optimisticAcpTitle : state.selectedSession.title,
      }
      : state.selectedSession,
  }))
  // Host may return immediately with stopReason=in_progress so frames can
  // interleave; keep running until prompt_completed / failure.
  const acpClient = acpClientForBackend(runtime.connection, backend)
  const promptResult = await acpClient.prompt(cursorNativeId(session), text, undefined, images.map(image => ({
    type: 'image' as const,
    mimeType: image.mediaType,
    data: image.data,
  })), backend)
  const inProgress = isRecord(promptResult)
    && promptResult.accepted === true
    && promptResult.stopReason === 'in_progress'
  if (inProgress && prepared.acpPromptAfter !== undefined) {
    set(state => ({
      messages: {
        ...state.messages,
        [session.sessionId]: (state.messages[session.sessionId] ?? []).map(item =>
          item.kind === 'message' && item.id === prepared.optimistic.id
            ? { ...item, acpPromptAfter: prepared.acpPromptAfter }
            : item),
      },
    }))
  } else if (!inProgress) {
    runtime.flushPendingCursorFrames()
    set(state => ({
      sessions: state.sessions.map(item => item.sessionId === session.sessionId ? { ...item, running: false } : item),
      selectedSession: state.selectedSession?.sessionId === session.sessionId
        ? { ...state.selectedSession, running: false }
        : state.selectedSession,
    }))
  }
  return finishStandardPromptSend(set, 'send', isCurrentTarget)
}

function resolveHarnessAckSendState(
  item: Extract<ChatItem, { kind: 'message' }>,
  inInbox: boolean,
  expectQueued: boolean,
  latestRunning: boolean | undefined,
): Extract<ChatItem, { kind: 'message' }>['sendState'] {
  if (item.queuedAdopted === true) return item.sendState
  if (inInbox) return 'queued'
  if (item.sendState !== undefined) return item.sendState
  if (!expectQueued) return undefined
  return latestRunning === false ? 'unconfirmed' : 'queued'
}

export function reconcileHarnessPromptAck(
  set: SessionAccess['set'],
  sessionId: string,
  prepared: PreparedOptimisticPrompt,
): void {
  // `session.prompt` acknowledges receipt only; keep busyAction until the
  // event stream shows the turn starting. When a turn was already active
  // and `mode === 'queue'`, the Host queued the prompt (`inbox`
  // projection is authoritative), so the row leaves the timeline and
  // appears in the queue dock. When `mode === 'steer'`, do not fall back
  // to `'queued'`: the message stays in the timeline awaiting its echo.
  set(state => {
    const latest = state.selectedSession?.sessionId === sessionId
      ? state.selectedSession
      : state.sessions.find(item => item.sessionId === sessionId)
    const inInbox = inboxRpcIds(latest?.projections?.values?.inbox).has(prepared.requestRpcId)
    const sessionMessages = state.messages[sessionId] ?? []
    const echoed = sessionMessages.some(item =>
      item.kind === 'message' && !item.id.startsWith('local:') && item.requestRpcId === prepared.requestRpcId)
    // Only idle prompts wait for `turn/start` to release `busyAction`;
    // already-running turns (or adopted/echoed/switched sessions) release on ACK.
    const releaseBusy = state.busyAction === 'send-message' && (
      latest?.running === true
      || inInbox
      || echoed
      || (prepared.expectQueued && latest?.running === false)
      || state.selectedSession?.sessionId !== sessionId
    )
    return {
      ...(releaseBusy ? { busyAction: undefined } : {}),
      messages: {
        ...state.messages,
        [sessionId]: sessionMessages.map(item =>
          item.id === prepared.optimistic.id && item.kind === 'message' && item.sendState !== 'canceled'
            ? {
              ...item,
              // A projection may already have queued or released this
              // row while the acknowledgement was still in flight.
              sendState: resolveHarnessAckSendState(item, inInbox, prepared.expectQueued, latest?.running),
              ...(inInbox ? { queuedAdopted: true as const } : {}),
            }
            : item),
      },
    }
  })
}

/** Stage 4c: dispatch a prompt over the Harness proxy data plane and reconcile ACK state. */
export async function dispatchHarnessPrompt(
  access: SessionAccess,
  session: RemoteSession,
  text: string,
  images: PromptImage[],
  prepared: PreparedOptimisticPrompt,
): Promise<SendMessageResult> {
  const { get, set, runtime } = access
  const connectionGeneration = runtime.connectionGeneration
  const sessionLoadGeneration = runtime.sessionLoadGeneration
  const isCurrentTarget = () => connectionGeneration === runtime.connectionGeneration
    && sessionLoadGeneration === runtime.sessionLoadGeneration
    && get().selectedSession?.sessionId === session.sessionId
  await access.runtime.connection.requireProxy().sessionPrompt(
    session.sessionId,
    text,
    prepared.requestRpcId,
    images,
    [],
    prepared.harnessSendMode,
  )
  reconcileHarnessPromptAck(access.set, session.sessionId, prepared)
  return finishStandardPromptSend(
    set,
    prepared.harnessSendMode === 'steer' && prepared.runningAtSend ? 'steer' : 'send',
    isCurrentTarget,
  )
}

/**
 * Stage 5: classify send failures into `'unconfirmed'` vs `'failed'`, retain
 * the optimistic row as the single error surface, and only roll back ACP
 * `running` state on deterministic failures.
 */
export function rollbackFailedSend(
  { set, get }: SessionAccess,
  session: RemoteSession,
  optimisticId: string,
  error: unknown,
): 'kept' {
  // Keep the row as the single error surface (inline state + retry). A
  // deleted row plus a Host that already accepted the prompt is exactly the
  // "message vanished / reappears after reload" mismatch; timeout/transport
  // errors leave the outcome unknown and must never be judged by timers.
  const unconfirmed = isRpcTimeoutError(error) || isRecoverableTransportError(error)
  const sendState = unconfirmed ? 'unconfirmed' : 'failed'
  const sendError = friendlyError(error)
  const rollbackAcpRunning = isAcpManagedBackend(session.backend) && !unconfirmed
  const fallbackRunning = session.running ?? false
  set(state => ({
    messages: {
      ...state.messages,
      [session.sessionId]: (state.messages[session.sessionId] ?? []).map(item =>
        item.id === optimisticId && item.kind === 'message'
          && item.queuedAdopted !== true && item.sendState !== 'canceled'
          ? { ...item, sendState, sendError }
          : item),
    },
    // Only a deterministic failure may claim the agent is idle again; an
    // unconfirmed outcome leaves `running` untouched (the prompt may have
    // started on the Host).
    ...(rollbackAcpRunning
      ? {
        sessions: state.sessions.map(item => item.sessionId === session.sessionId ? { ...item, running: fallbackRunning } : item),
        selectedSession: state.selectedSession?.sessionId === session.sessionId
          ? { ...state.selectedSession, running: fallbackRunning }
          : state.selectedSession,
      }
      : {}),
    ...(state.busyAction === 'send-message' ? { busyAction: undefined } : {}),
  }))
  if (!unconfirmed && get().selectedSession?.sessionId === session.sessionId
    && get().messages[session.sessionId]?.some(item => item.id === optimisticId && item.kind === 'message' && item.sendState === 'failed')) {
    triggerResultHaptic('error')
  }
  return 'kept'
}
