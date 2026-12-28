import type { CodexPermissionSnapshot } from '@ds-harness-remote/protocol'
import type { AttentionBackendObserver } from '../attention-tracker.js'
import { RpcError } from '../safe-error.js'
import {
  normalizeVirtualHistoryTurnWindow,
  VirtualHistoryResponseTooLargeError,
} from '../virtual-history-pagination.js'
import { raceTurnStarting, type TurnDiffLifecycleObserver } from '../workspace-turn-diff.js'
import { CODEX_THREAD_UNMATERIALIZED } from './app-server.js'
import type { CodexAutoTitles } from './auto-title.js'
import { CODEX_THREAD_LIST_SOURCE_KINDS } from './thread-pages.js'
import type { AttentionSessionInfo, CodexApprovalTurnCoordinator } from './approval-turn-coordinator.js'
import type { CodexFrameBuffer } from './frame-buffer.js'
import { findImageBlock, findProjectedImageAttachment, type CodexHistoryReader } from './history-reader.js'
import { codexThreadGoal, type AllowedCodexAppMethod } from './method-policy.js'
import type { CodexPeerBridge } from './peer-bridge.js'
import { codexPermissionPresetFromResponse } from './permissions.js'
import {
  codexPermission,
  codexThreadPermissionParams,
  codexTurnPermissionParams,
  errorCode,
  extractThread,
  extractTurnId,
  isRecord,
  mapAppServerError,
  optionalInteger,
  sanitizeAccount,
  sanitizeCodexThreadReadResult,
  sanitizeProjectList,
  sanitizeProjectResponse,
  sanitizeThreadList,
} from './sanitizers.js'
import type { CodexThreadLifecycle } from './thread-lifecycle.js'
import { paginateCodexNativeHistory, projectCodexNativeHistory } from './virtual-harness.js'
import {
  filterProjectListByWorkspaceGuard,
  filterThreadListByWorkspaceAuthority,
  type CodexWorkspaceAuthorityService,
  type KnownCodexThread,
} from './workspace-authority.js'

export interface CodexRpcContext {
  titles?: CodexAutoTitles
  hasPeer: (connectionId: string) => boolean
  getPeer: (connectionId: string) => CodexPeerBridge | undefined
  getPeerDeviceId: (connectionId: string) => string
  hasSubscriber: (threadId: string) => boolean
  callUpstream: (method: string, params: unknown, timeoutMs?: number) => Promise<unknown>
  workspaceAuthority: CodexWorkspaceAuthorityService
  historyReader: CodexHistoryReader
  frameBuffer: CodexFrameBuffer
  approvalsAndTurns: CodexApprovalTurnCoordinator
  threadLifecycle: CodexThreadLifecycle
  rememberThread: (connectionId: string, threadId: string, releaseDetached?: boolean) => void
  rememberThreadMeta: (threadId: string, thread: Record<string, unknown> | undefined, cwd?: string) => void
  rememberPermission: (threadId: string, value: unknown) => void
  getPermissionSnapshot: (threadId: string) => CodexPermissionSnapshot
  publishPermission: (threadId: string, value: unknown) => Promise<void>
  getThreadGoalActive: (threadId: string) => boolean | undefined
  readThreadGoal: (threadId: string) => Promise<{ active: boolean; goalActive?: boolean }>
  releaseThread: (threadId: string) => Promise<void>
  attention?: AttentionBackendObserver
  attentionSessionInfo: (threadId: string) => AttentionSessionInfo
  turnDiff?: TurnDiffLifecycleObserver
}

// Host-only lifecycle hooks. They never come from the RPC envelope.
export interface CodexCallHooks {
  onTurnDispatch?: () => void
  onThreadResumed?: () => void
}

type CodexCallScope = CodexCallHooks & { authorized: boolean }

export type CodexRpcHandler = (
  ctx: CodexRpcContext,
  connectionId: string,
  params: Record<string, unknown>,
  assertCurrent: () => void,
  diagnosticScope: CodexCallScope,
) => Promise<unknown>

async function authorizeThread(
  ctx: CodexRpcContext,
  connectionId: string,
  threadId: string,
  assertCurrent: () => void,
  diagnosticScope: { authorized: boolean },
): Promise<KnownCodexThread> {
  const allowedThread = await ctx.workspaceAuthority.readKnownThread(threadId)
  assertCurrent()
  diagnosticScope.authorized = true
  ctx.rememberThread(connectionId, threadId)
  ctx.rememberThreadMeta(threadId, allowedThread.thread, allowedThread.cwd)
  return allowedThread
}

// --- Account and Project handlers ---

async function handleAccountRead(
  ctx: CodexRpcContext,
  _connectionId: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  return sanitizeAccount(await ctx.callUpstream('account/read', params))
}

async function handleModelList(
  ctx: CodexRpcContext,
  _connectionId: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  return ctx.callUpstream('model/list', codexPermission(params).params)
}

async function handleProjectList(
  ctx: CodexRpcContext,
  _connectionId: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  return filterProjectListByWorkspaceGuard(
    sanitizeProjectList(await ctx.callUpstream('project/list', params)),
  )
}

async function handleProjectMutation(
  method: 'project/update' | 'project/move' | 'project/delete',
  ctx: CodexRpcContext,
  params: Record<string, unknown>,
  assertCurrent: () => void,
): Promise<unknown> {
  const { projectId, beforeProjectId } = params
  const authority = await ctx.workspaceAuthority.readWorkspaceAuthority()
  if (!authority.projectIds.has(String(projectId))
    || (typeof beforeProjectId === 'string' && !authority.projectIds.has(beforeProjectId))) {
    throw new RpcError('CODEX_PROJECT_NOT_FOUND', 'The selected Codex project is no longer available.')
  }
  assertCurrent()
  const result = await ctx.callUpstream(method, params)
  if (method === 'project/update') return sanitizeProjectResponse(result)
  if (!isRecord(result)) throw new RpcError('CODEX_INVALID_RESPONSE', 'Invalid Codex project mutation response.')
  return {}
}

async function handleProjectCreate(
  ctx: CodexRpcContext,
  _connectionId: string,
  params: Record<string, unknown>,
  assertCurrent: () => void,
): Promise<unknown> {
  const roots = params.roots as Array<{ path: string }>
  const path = await ctx.workspaceAuthority.requireNewCodexProjectPath(roots[0]!.path)
  assertCurrent()
  return sanitizeProjectResponse(await ctx.callUpstream('project/create', {
    name: params.name,
    roots: [{ path }],
    idempotencyKey: params.idempotencyKey,
  }))
}

// --- History and Directory handlers ---

const CODEX_HISTORY_PAGE_BYTES = 512 * 1024

async function handleSessionHistory(
  ctx: CodexRpcContext,
  connectionId: string,
  params: Record<string, unknown>,
  assertCurrent: () => void,
  diagnosticScope: { authorized: boolean },
): Promise<unknown> {
  const threadId = params.threadId as string
  const latestHistory = params.beforeSeq === undefined && params.throughSeq === undefined
  const watermark = latestHistory ? ctx.frameBuffer.currentSeq() : undefined
  const thread = await ctx.historyReader.readThreadForHistory(connectionId, threadId, () => {
    diagnosticScope.authorized = true
  })
  assertCurrent()
  if (isRecord(thread.status) && thread.status.type === 'notLoaded') ctx.rememberPermission(threadId, undefined)
  if (watermark !== undefined) ctx.frameBuffer.pruneAgainstHistory(threadId, thread, watermark)
  let page: ReturnType<typeof paginateCodexNativeHistory>
  try {
    page = paginateCodexNativeHistory(
      projectCodexNativeHistory(thread, `codex:${threadId}`),
      {
        maxBytes: CODEX_HISTORY_PAGE_BYTES,
        beforeSeq: optionalInteger(params.beforeSeq),
        throughSeq: optionalInteger(params.throughSeq),
        maxMessages: optionalInteger(params.maxMessages),
        turnWindow: normalizeVirtualHistoryTurnWindow(params.turnWindow),
      },
    )
  } catch (error) {
    if (error instanceof VirtualHistoryResponseTooLargeError) {
      throw new RpcError(
        'RESPONSE_TOO_LARGE',
        error.message,
        { actualBytes: error.actualBytes, maxBytes: error.maxBytes },
        false,
      )
    }
    throw error
  }
  const activeTurnId = typeof page.activeTurnId === 'string'
    ? page.activeTurnId
    : ctx.approvalsAndTurns.getTurnOwner(threadId)?.turnId
  let goalActive = ctx.getThreadGoalActive(threadId)
  if (latestHistory && goalActive === undefined) {
    const snapshot = await ctx.readThreadGoal(threadId)
    assertCurrent()
    goalActive = ctx.getThreadGoalActive(threadId) ?? snapshot.goalActive
  }
  return {
    ...page,
    ...(goalActive === undefined ? {} : { goalActive }),
    ...(activeTurnId === undefined ? {} : { activeTurnId }),
    ...ctx.getPermissionSnapshot(threadId),
  }
}

async function handleSessionAttachment(
  ctx: CodexRpcContext,
  connectionId: string,
  params: Record<string, unknown>,
  _assertCurrent: () => void,
  diagnosticScope: { authorized: boolean },
): Promise<unknown> {
  const threadId = params.threadId as string
  const attachmentId = params.attachmentId as string
  const thread = await ctx.historyReader.readThreadForHistory(connectionId, threadId, () => {
    diagnosticScope.authorized = true
  })
  // Tool-only turns have no assistant copy. Resolve their references from the
  // freshly authorized thread, never from a cross-session cache.
  let toolImage: ReturnType<typeof findProjectedImageAttachment>
  const history = projectCodexNativeHistory(thread, `codex:${threadId}`, 'legacy', images => {
    toolImage ??= findImageBlock(images, attachmentId)
  })
  const found = toolImage ?? findProjectedImageAttachment(history.entries, attachmentId)
  if (found === undefined) {
    throw new RpcError('CODEX_ATTACHMENT_NOT_FOUND', 'The CodeX image is not available in this Session.')
  }
  return found
}

async function handleDirectoryList(
  ctx: CodexRpcContext,
  _connectionId: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  return ctx.workspaceAuthority.listCodexDirectory(params.path as string)
}

// --- Thread and Permission handlers ---

async function handleThreadList(
  ctx: CodexRpcContext,
  _connectionId: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  const requestedSourceKinds = params.sourceKinds
  // Never add useStateDbOnly here: callers retry without it on older servers,
  // and that withdrawn parameter must stay withdrawn. Default only the
  // lineage filter, while projectless chats keep using the caller's omission.
  const filledSourceKinds = requestedSourceKinds === undefined
  const upstreamParams = filledSourceKinds
    ? { ...params, sourceKinds: [...CODEX_THREAD_LIST_SOURCE_KINDS] }
    : params
  let upstreamResult: unknown
  try {
    upstreamResult = await ctx.callUpstream('thread/list', upstreamParams)
  } catch (error) {
    // ctx.callUpstream always surfaces plugin RpcErrors (domain maps
    // App Server errors via mapAppServerError). CODEX_UPSTREAM_ERROR
    // cannot say which parameter an older App Server rejected. Only
    // withdraw the lineage default this handler filled; caller-explicit
    // sourceKinds (and any useStateDbOnly choice, whose withdrawal the
    // caller owns) is never rewritten here. The withdrawal applies on
    // every page so a peer paginating an omitted filter sees one
    // consistent view.
    if (!filledSourceKinds || !(error instanceof RpcError) || error.code !== 'CODEX_UPSTREAM_ERROR') throw error
    upstreamResult = await ctx.callUpstream('thread/list', params)
  }
  const result = sanitizeThreadList(upstreamResult) as {
    data: Record<string, unknown>[]
  }
  // Passing the full default lineage set is equivalent to omitting the filter;
  // only a narrower subset asks to exclude projectless chats.
  const requestsEveryLineage = requestedSourceKinds === undefined
    || (Array.isArray(requestedSourceKinds)
      && CODEX_THREAD_LIST_SOURCE_KINDS.every(kind => requestedSourceKinds.includes(kind)))
  return filterThreadListByWorkspaceAuthority(
    result,
    await ctx.workspaceAuthority.readWorkspaceAuthority(result.data),
    ctx.workspaceAuthority.includeProjectless && params.archived !== true && requestsEveryLineage,
  )
}

async function handleThreadStart(
  ctx: CodexRpcContext,
  connectionId: string,
  params: Record<string, unknown>,
  assertCurrent: () => void,
  diagnosticScope: { authorized: boolean },
): Promise<unknown> {
  const attached = ctx.hasPeer(connectionId)
  const cwd = await ctx.workspaceAuthority.requireCodexWorkspacePath(params.cwd as string)
  assertCurrent()
  diagnosticScope.authorized = true
  const permission = codexPermission(params, 'workspace-write')
  const result = await ctx.callUpstream('thread/start', {
    ...permission.params,
    cwd,
    ...codexThreadPermissionParams(permission),
    serviceName: 'deepseek_harness_remote',
  })
  const createdId = extractThread(result)?.id
  if (typeof createdId === 'string') {
    ctx.rememberThread(connectionId, createdId, attached)
    ctx.rememberThreadMeta(createdId, extractThread(result))
  }
  assertCurrent()
  if (typeof createdId !== 'string') {
    throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an invalid thread.')
  }
  if (attached) ctx.threadLifecycle.retainDraft(createdId, connectionId)
  ctx.rememberPermission(createdId, result)
  ctx.titles?.track(connectionId, result)
  return result
}

async function handleThreadRead(
  ctx: CodexRpcContext,
  connectionId: string,
  params: Record<string, unknown>,
  assertCurrent: () => void,
  diagnosticScope: { authorized: boolean },
): Promise<unknown> {
  const threadId = params.threadId as string
  await authorizeThread(ctx, connectionId, threadId, assertCurrent, diagnosticScope)
  assertCurrent()
  // authorizeThread already produced a bounded summary, but make the requested
  // read again so includeTurns has its official semantics.
  const watermark = params.includeTurns === true ? ctx.frameBuffer.currentSeq() : undefined
  const result = await ctx.callUpstream('thread/read', params)
  assertCurrent()
  const thread = extractThread(result)
  if (thread?.id === threadId && isRecord(thread.status) && thread.status.type === 'notLoaded') {
    ctx.rememberPermission(threadId, undefined)
  }
  if (watermark !== undefined) {
    if (thread !== undefined && thread.id === threadId) {
      ctx.frameBuffer.pruneAgainstHistory(threadId, thread, watermark)
    }
  }
  return sanitizeCodexThreadReadResult(result)
}

// The client cannot supply a directory or request a cache refresh. Never return
// skill paths, dependency metadata, instructions or upstream diagnostics.
const handleSkills: CodexRpcHandler = async (ctx, connectionId, params, assertCurrent, scope) => {
  const { cwd } = await authorizeThread(ctx, connectionId, params.threadId as string, assertCurrent, scope)
  assertCurrent()
  if (!cwd) throw new RpcError('CODEX_THREAD_NOT_ALLOWED', 'Missing authorized workspace.')
  const result = await ctx.callUpstream('skills/list', { cwds: [cwd] })
  assertCurrent()
  const entry = isRecord(result) && Array.isArray(result.data)
    ? result.data.find(row => isRecord(row) && row.cwd === cwd) : undefined
  if (!isRecord(entry) || !Array.isArray(entry.skills)) {
    throw new RpcError('CODEX_INVALID_RESPONSE', 'Invalid Codex skills response.')
  }
  const names = new Set<string>()
  for (const skill of entry.skills) {
    if (isRecord(skill) && skill.enabled === true && typeof skill.name === 'string'
      && /^[\p{L}\p{N}_.:-]{1,128}$/u.test(skill.name)) names.add(skill.name)
    if (names.size > 200) break
  }
  return { names: [...names].slice(0, 200), truncated: names.size > 200 }
}

async function handleThreadGoal(
  method: 'thread/goal/get' | 'thread/goal/set' | 'thread/goal/clear',
  ctx: CodexRpcContext,
  connectionId: string,
  params: Record<string, unknown>,
  assertCurrent: () => void,
  diagnosticScope: { authorized: boolean },
): Promise<unknown> {
  const threadId = params.threadId as string
  await authorizeThread(ctx, connectionId, threadId, assertCurrent, diagnosticScope)
  assertCurrent()
  const result = await ctx.callUpstream(method, params)
  assertCurrent()
  if (isRecord(result)) {
    if (method === 'thread/goal/clear' && typeof result.cleared === 'boolean') {
      return { cleared: result.cleared }
    }
    if (method === 'thread/goal/get' && result.goal === null) return { goal: null }
    if (method !== 'thread/goal/clear') {
      const goal = codexThreadGoal.safeParse(result.goal)
      if (goal.success && goal.data.threadId === threadId) return { goal: goal.data }
    }
  }
  throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an invalid goal response.')
}

async function handleThreadUnsubscribe(
  ctx: CodexRpcContext,
  connectionId: string,
  params: Record<string, unknown>,
  assertCurrent: () => void,
  diagnosticScope: { authorized: boolean },
): Promise<unknown> {
  const threadId = params.threadId as string
  await authorizeThread(ctx, connectionId, threadId, assertCurrent, diagnosticScope)
  assertCurrent()
  ctx.getPeer(connectionId)?.removeThreadSubscriptions(threadId)
  ctx.threadLifecycle.endDraft(threadId, connectionId)
  await ctx.releaseThread(threadId)
  if (!ctx.hasSubscriber(threadId)) ctx.frameBuffer.deleteThread(threadId)
  return { status: 'unsubscribed' }
}

async function changeThreadPermission(
  ctx: CodexRpcContext,
  connectionId: string,
  threadId: string,
  params: Record<string, unknown>,
  allowed: KnownCodexThread,
  assertCurrent: () => void,
): Promise<unknown> {
  const assertCanMutate = () => {
    assertCurrent()
    const owner = ctx.approvalsAndTurns.getTurnOwner(threadId)
    if (owner !== undefined && owner.connectionId !== connectionId) {
      throw new RpcError('CODEX_THREAD_BUSY', 'Another Remote client is writing to this CodeX thread.')
    }
  }
  const permission = codexPermission(params)
  const settings: Record<string, unknown> = {
    ...codexTurnPermissionParams(permission, allowed.cwd),
    ...(params.model === undefined ? {} : { model: params.model }),
  }
  let result: unknown
  try {
    // Loaded threads can reject resume or ignore its configuration overrides.
    assertCanMutate()
    await ctx.callUpstream('thread/settings/update', { threadId, ...settings })
    assertCanMutate()
    result = { thread: allowed.thread, ...settings, sandbox: settings.sandboxPolicy }
  } catch {
    assertCanMutate()
    try {
      // An unpersisted draft can reject both calls. Only a successful upstream
      // operation can confirm a policy, even before the first turn.
      result = await ctx.callUpstream('thread/resume', {
        ...permission.params,
        ...(allowed.cwd === undefined ? {} : { cwd: allowed.cwd }),
        ...codexThreadPermissionParams(permission),
        excludeTurns: true,
      })
      assertCanMutate()
      await ctx.workspaceAuthority.assertResultThreadAllowed(result)
      assertCanMutate()
      if (codexPermissionPresetFromResponse(result) !== params.permissionPreset) {
        await ctx.callUpstream('thread/settings/update', { threadId, ...settings })
        result = { ...(isRecord(result) ? result : {}), ...settings, sandbox: settings.sandboxPolicy }
      }
    } finally {
      // A failed RPC may carry upstream diagnostics for a thread now owned by another peer.
      assertCanMutate()
    }
  }
  await ctx.publishPermission(threadId, result)
  return result
}

async function handleThreadResume(
  ctx: CodexRpcContext,
  connectionId: string,
  params: Record<string, unknown>,
  assertCurrent: () => void,
  diagnosticScope: CodexCallScope,
): Promise<unknown> {
  const threadId = params.threadId as string
  const allowedThread = await authorizeThread(ctx, connectionId, threadId, assertCurrent, diagnosticScope)
  assertCurrent()
  if (params.restoreLastConfirmed === true) {
    const snapshot = ctx.getPermissionSnapshot(threadId)
    const preset = snapshot.lastConfirmedPermissionPreset
    const status = allowedThread.thread.status
    if (snapshot.permissionPreset !== null || !preset || !isRecord(status) || status.type !== 'notLoaded'
      || ctx.threadLifecycle.isActive(threadId) || ctx.getThreadGoalActive(threadId)
      || ctx.approvalsAndTurns.getTurnOwner(threadId) || ctx.approvalsAndTurns.hasPendingApprovalForThread(threadId)) {
      return { thread: allowedThread.thread }
    }
    // Resume once with the Host's own policy. Never force a settings change on a loaded thread.
    const result = await ctx.callUpstream('thread/resume', {
      threadId,
      ...(allowedThread.cwd === undefined ? {} : { cwd: allowedThread.cwd }),
      ...codexThreadPermissionParams(codexPermission({ threadId }, preset)),
      excludeTurns: true,
    })
    assertCurrent()
    if (extractThread(result)?.id !== threadId) throw new RpcError('CODEX_INVALID_RESPONSE', 'Unexpected resumed thread.')
    await ctx.workspaceAuthority.assertResultThreadAllowed(result)
    assertCurrent()
    ctx.rememberPermission(threadId, result)
    return result
  }
  if (params.permissionPreset !== undefined) {
    const owner = ctx.approvalsAndTurns.getTurnOwner(threadId)
    if (owner !== undefined && owner.connectionId !== connectionId) {
      throw new RpcError('CODEX_THREAD_BUSY', 'Another Remote client is writing to this CodeX thread.')
    }
    if (ctx.approvalsAndTurns.hasPendingApprovalForThread(threadId)) {
      throw new RpcError('CODEX_THREAD_BUSY', 'Resolve pending CodeX approvals before changing permissions.')
    }
    return changeThreadPermission(ctx, connectionId, threadId, params, allowedThread, assertCurrent)
  }
  const permission = codexPermission(params)
  let result: unknown
  try {
    result = await ctx.callUpstream('thread/resume', {
      ...permission.params,
      ...(allowedThread.cwd === undefined ? {} : { cwd: allowedThread.cwd }),
      ...codexThreadPermissionParams(permission),
      excludeTurns: true,
    })
  } catch (error) {
    assertCurrent()
    // App Server rejects thread/resume when this process already has the
    // thread loaded. Remote callers should be able to resume defensively
    // before every turn, including immediately after thread/start.
    if (error instanceof RpcError
      && (error.code === 'CODEX_UPSTREAM_ERROR' || error.code === CODEX_THREAD_UNMATERIALIZED)) {
      return { thread: allowedThread.thread }
    }
    throw mapAppServerError(error)
  }
  // The native subscription exists even if the following scope check fails.
  diagnosticScope.onThreadResumed?.()
  assertCurrent()
  await ctx.workspaceAuthority.assertResultThreadAllowed(result)
  assertCurrent()
  const resultId = extractThread(result)?.id
  if (typeof resultId === 'string') {
    ctx.rememberPermission(resultId, result)
  }
  return result
}

async function handleThreadFork(
  ctx: CodexRpcContext,
  connectionId: string,
  params: Record<string, unknown>,
  assertCurrent: () => void,
  diagnosticScope: { authorized: boolean },
): Promise<unknown> {
  const attached = ctx.hasPeer(connectionId)
  const threadId = params.threadId as string
  const allowedThread = await authorizeThread(ctx, connectionId, threadId, assertCurrent, diagnosticScope)
  assertCurrent()
  const permission = codexPermission(params)
  let result: unknown
  try {
    result = await ctx.callUpstream('thread/fork', {
      ...permission.params,
      ...(allowedThread.cwd === undefined ? {} : { cwd: allowedThread.cwd }),
      ...codexThreadPermissionParams(permission),
      excludeTurns: true,
    })
  } catch (error) {
    assertCurrent()
    throw error
  }
  const createdId = extractThread(result)?.id
  if (typeof createdId === 'string') ctx.rememberThread(connectionId, createdId, attached)
  assertCurrent()
  await ctx.workspaceAuthority.assertResultThreadAllowed(result)
  assertCurrent()
  if (typeof createdId === 'string') {
    ctx.rememberPermission(createdId, result)
    if (params.permissionPreset !== undefined) await ctx.publishPermission(createdId, result)
  }
  return result
}

async function handleThreadSimpleMutation(
  method: 'thread/name/set' | 'thread/archive' | 'thread/unarchive',
  ctx: CodexRpcContext,
  connectionId: string,
  params: Record<string, unknown>,
  assertCurrent: () => void,
  diagnosticScope: { authorized: boolean },
): Promise<unknown> {
  const threadId = params.threadId as string
  await authorizeThread(ctx, connectionId, threadId, assertCurrent, diagnosticScope)
  assertCurrent()
  if (method === 'thread/name/set' || method === 'thread/archive') {
    await ctx.titles?.cancel(threadId)
    assertCurrent()
  }
  // Archive can unload a draft immediately, after which goal/get fails.
  // Check the goal now. use() defers unloading until this RPC settles, and
  // an unsuccessful archive leaves the creator's draft retention intact.
  if (method === 'thread/archive' && ctx.threadLifecycle.isDraft(threadId)) {
    await ctx.releaseThread(threadId)
    assertCurrent()
  }
  let result: unknown
  try {
    result = await ctx.callUpstream(method, codexPermission(params).params)
  } catch (error) {
    assertCurrent()
    throw error
  }
  assertCurrent()
  if (method === 'thread/archive') ctx.threadLifecycle.endDraft(threadId)
  if (method === 'thread/unarchive') {
    await ctx.workspaceAuthority.assertResultThreadAllowed(result)
    assertCurrent()
  }
  return result
}

// --- Turn Mutation handlers ---

async function handleTurnStart(
  ctx: CodexRpcContext,
  connectionId: string,
  params: Record<string, unknown>,
  assertCurrent: () => void,
  diagnosticScope: CodexCallScope,
  method: 'turn/start' | 'review/start' | 'thread/compact/start' = 'turn/start',
): Promise<unknown> {
  const threadId = params.threadId as string
  const dispatch = method === 'turn/start' ? diagnosticScope.onTurnDispatch : undefined
  // A prior timeout can retain the thread even after history reconciles it.
  const wasActive = dispatch && ctx.threadLifecycle.isActive(threadId)
  const allowedThread = await authorizeThread(ctx, connectionId, threadId, assertCurrent, diagnosticScope)
  assertCurrent()
  if (ctx.approvalsAndTurns.hasPendingApprovalForThread(threadId)) {
    const currentOwner = ctx.approvalsAndTurns.getTurnOwner(threadId)
    const peerDeviceId = ctx.getPeerDeviceId(connectionId)
    if (currentOwner !== undefined && currentOwner.connectionId !== connectionId && currentOwner.peerDeviceId !== peerDeviceId) {
      throw new RpcError('CODEX_TURN_OWNED', 'Another Remote connection owns the active Codex turn.')
    }
    throw new RpcError('CODEX_THREAD_BUSY', 'Resolve pending CodeX approvals before starting a new turn.')
  }
  if (method !== 'turn/start' || dispatch) {
    const owner = ctx.approvalsAndTurns.getTurnOwner(threadId)
    if (owner && owner.connectionId !== connectionId && owner.peerDeviceId !== ctx.getPeerDeviceId(connectionId)) {
      throw new RpcError('CODEX_TURN_OWNED', 'Another Remote connection owns the active Codex turn.')
    }
    const status = allowedThread.thread.status
    if (owner || (isRecord(status) && status.type === 'active')) {
      throw new RpcError('CODEX_THREAD_BUSY', 'Wait for the active Codex turn to finish.')
    }
  }
  // During baseline capture an unrelated desktop turn may start and request
  // approvals. Never publish a Go writer for a message that is still waiting
  // on the dispatch guard. Other commands keep their existing reservation.
  const claimStart = () => ctx.approvalsAndTurns.claimTurn(threadId, connectionId, 'turn/start')
  let claim = dispatch ? undefined : claimStart()
  const finishStart = ctx.threadLifecycle.starting(threadId)
  try {
    const permission = codexPermission(params)
    await raceTurnStarting(ctx.turnDiff, `codex:${threadId}`)
    assertCurrent()
    let result: unknown
    try {
      const upstream = method === 'review/start'
        ? { threadId, target: { type: 'uncommittedChanges' }, delivery: 'inline' }
        : method === 'thread/compact/start' ? { threadId } : {
          ...permission.params,
          ...(allowedThread.cwd === undefined ? {} : { cwd: allowedThread.cwd }),
          ...codexTurnPermissionParams(permission, allowedThread.cwd),
        }
      if (dispatch) {
        if (ctx.approvalsAndTurns.hasPendingApprovalForThread(threadId)) {
          throw new RpcError('CODEX_THREAD_BUSY', 'Resolve pending CodeX approvals before starting a new turn.')
        }
        // No await between the claim, synchronous guard and submission. A
        // refusal rolls back only this claim, never a replacement writer.
        claim = claimStart()
        // Native activity is recorded before the asynchronous Hive delivery.
        if (!wasActive && ctx.threadLifecycle.isActive(threadId)) {
          throw new RpcError('CODEX_THREAD_BUSY', 'Wait for the active Codex turn to finish.')
        }
        dispatch()
      }
      result = await ctx.callUpstream(method, upstream)
    } catch (error) {
      assertCurrent()
      throw error
    }
    const startedTurnId = extractTurnId(result)
    if (method !== 'turn/start' && (!isRecord(result)
      || (method === 'review/start' && (result.reviewThreadId !== threadId || !startedTurnId)))) {
      throw new RpcError('CODEX_INVALID_RESPONSE', 'Invalid Codex command response.')
    }
    finishStart(true)
    assertCurrent()
    ctx.threadLifecycle.endDraft(threadId)
    ctx.approvalsAndTurns.rememberTurnId(threadId, connectionId, startedTurnId)
    ctx.approvalsAndTurns.armTurnWatchdog(threadId)
    ctx.attention?.onSessionRunning(ctx.attentionSessionInfo(threadId))
    ctx.turnDiff?.onTurnStarted(`codex:${threadId}`, startedTurnId)
    if (method === 'turn/start') ctx.titles?.schedule(connectionId, threadId, params, allowedThread)
    if (params.permissionPreset !== undefined) {
      await ctx.publishPermission(threadId, codexTurnPermissionParams(permission, allowedThread.cwd))
    }
    if (method !== 'turn/start') {
      return { started: true }
    }
    return result
  } catch (error) {
    finishStart(errorCode(error) === 'CODEX_REQUEST_TIMEOUT')
    if (claim?.claimed) {
      // A concurrent desktop turn owns its own diff lifecycle.
      const endDiff = !dispatch || !ctx.threadLifecycle.isActive(threadId)
      ctx.approvalsAndTurns.rollbackTurnClaim(threadId, claim.claimedOwner, claim.previous, endDiff)
    }
    throw mapAppServerError(error)
  }
}

async function handleTurnSteer(
  ctx: CodexRpcContext,
  connectionId: string,
  params: Record<string, unknown>,
  assertCurrent: () => void,
  diagnosticScope: { authorized: boolean },
): Promise<unknown> {
  const threadId = params.threadId as string
  await authorizeThread(ctx, connectionId, threadId, assertCurrent, diagnosticScope)
  assertCurrent()
  const claim = ctx.approvalsAndTurns.claimTurn(threadId, connectionId, 'turn/steer')
  try {
    const result = await ctx.callUpstream('turn/steer', codexPermission(params).params)
    assertCurrent()
    return result
  } catch (error) {
    if (claim.claimed) {
      ctx.approvalsAndTurns.rollbackTurnClaim(threadId, claim.claimedOwner, claim.previous, false)
    }
    assertCurrent()
    throw mapAppServerError(error)
  }
}

async function handleTurnInterrupt(
  ctx: CodexRpcContext,
  connectionId: string,
  params: Record<string, unknown>,
  assertCurrent: () => void,
  diagnosticScope: { authorized: boolean },
): Promise<unknown> {
  const threadId = params.threadId as string
  await authorizeThread(ctx, connectionId, threadId, assertCurrent, diagnosticScope)
  assertCurrent()
  const claim = ctx.approvalsAndTurns.claimTurn(
    threadId,
    connectionId,
    'turn/interrupt',
    typeof params.turnId === 'string' ? params.turnId : undefined,
  )
  ctx.approvalsAndTurns.declineApprovalsForThreadSync(threadId)
  try {
    const result = await ctx.callUpstream('turn/interrupt', codexPermission(params).params)
    assertCurrent()
    return result
  } catch (error) {
    if (claim.claimed) {
      ctx.approvalsAndTurns.rollbackTurnClaim(threadId, claim.claimedOwner, claim.previous, false)
    }
    assertCurrent()
    throw mapAppServerError(error)
  }
}

const CODEX_RPC_HANDLERS: Record<AllowedCodexAppMethod, CodexRpcHandler> = {
  // Account & Project
  'account/read': handleAccountRead,
  'model/list': handleModelList,
  'project/list': handleProjectList,
  'project/update': (ctx, _c, params, assertCurrent) => handleProjectMutation('project/update', ctx, params, assertCurrent),
  'project/move': (ctx, _c, params, assertCurrent) => handleProjectMutation('project/move', ctx, params, assertCurrent),
  'project/delete': (ctx, _c, params, assertCurrent) => handleProjectMutation('project/delete', ctx, params, assertCurrent),
  'project/create': handleProjectCreate,

  // History & Directory
  'dsh/sessionHistory': handleSessionHistory,
  'dsh/sessionAttachment': handleSessionAttachment,
  'dsh/directoryList': handleDirectoryList,

  // Thread & Permission
  'thread/list': handleThreadList,
  'thread/start': handleThreadStart,
  'thread/read': handleThreadRead,
  'thread/resume': handleThreadResume,
  'thread/fork': handleThreadFork,
  'thread/name/set': (ctx, c, params, assertCurrent, scope) => handleThreadSimpleMutation('thread/name/set', ctx, c, params, assertCurrent, scope),
  'thread/goal/get': (ctx, c, params, assertCurrent, scope) => handleThreadGoal('thread/goal/get', ctx, c, params, assertCurrent, scope),
  'thread/goal/set': (ctx, c, params, assertCurrent, scope) => handleThreadGoal('thread/goal/set', ctx, c, params, assertCurrent, scope),
  'thread/goal/clear': (ctx, c, params, assertCurrent, scope) => handleThreadGoal('thread/goal/clear', ctx, c, params, assertCurrent, scope),
  'thread/archive': (ctx, c, params, assertCurrent, scope) => handleThreadSimpleMutation('thread/archive', ctx, c, params, assertCurrent, scope),
  'thread/unarchive': (ctx, c, params, assertCurrent, scope) => handleThreadSimpleMutation('thread/unarchive', ctx, c, params, assertCurrent, scope),
  'thread/unsubscribe': handleThreadUnsubscribe,

  // Turn Mutation
  'dsh/skills': handleSkills,
  'thread/compact/start': (...args) => handleTurnStart(...args, 'thread/compact/start'),
  'review/start': (...args) => handleTurnStart(...args, 'review/start'),
  'turn/start': handleTurnStart,
  'turn/steer': handleTurnSteer,
  'turn/interrupt': handleTurnInterrupt,
}

export async function dispatchCodexRpcCall(
  ctx: CodexRpcContext,
  connectionId: string,
  call: { method: AllowedCodexAppMethod; params: Record<string, unknown> },
  assertCurrent: () => void,
  diagnosticScope: CodexCallScope,
): Promise<unknown> {
  assertCurrent()
  return CODEX_RPC_HANDLERS[call.method](ctx, connectionId, call.params, assertCurrent, diagnosticScope)
}
