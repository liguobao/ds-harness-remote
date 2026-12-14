import { basename, isAbsolute } from 'node:path'
import type { CodexPermissionPreset } from '@ds-harness-remote/protocol'
import { RpcError } from '../safe-error.js'
import {
  projectSessionUpstreamFailure,
  propagateSessionUpstreamFailure,
  redactDiagnosticText,
  sanitizeCodexTurnError,
} from '../session-upstream-failure.js'
import { CODEX_THREAD_UNMATERIALIZED, CodexAppServerError } from './app-server.js'

export interface CodexPermissionMapping {
  params: Record<string, unknown>
  approvalPolicy?: 'on-request' | 'never'
  sandbox?: CodexPermissionPreset
}

export function parseCallEnvelope(input: unknown): { method: string; params: unknown } {
  if (!isRecord(input) || typeof input.method !== 'string' || !('params' in input)
    || Object.keys(input).some(key => key !== 'method' && key !== 'params')) {
    throw new RpcError('INVALID_MESSAGE', 'The Codex call envelope is invalid.')
  }
  return { method: input.method, params: input.params }
}

export function parseRespond(input: unknown): { requestHandle: string; decision: 'accept' | 'decline' | 'cancel' } {
  if (!isRecord(input)
    || typeof input.requestHandle !== 'string'
    || !['accept', 'decline', 'cancel'].includes(String(input.decision))
    || Object.keys(input).some(key => key !== 'requestHandle' && key !== 'decision')) {
    throw new RpcError('INVALID_MESSAGE', 'The Codex approval response is invalid.')
  }
  return input as { requestHandle: string; decision: 'accept' | 'decline' | 'cancel' }
}

export function accountCanRun(result: unknown): boolean {
  if (!isRecord(result) || typeof result.requiresOpenaiAuth !== 'boolean') return false
  return result.requiresOpenaiAuth === false || isRecord(result.account)
}

export function sanitizeAccount(result: unknown): unknown {
  if (!isRecord(result)) throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned invalid account state.')
  const account = isRecord(result.account) ? result.account : undefined
  return {
    authenticated: account !== undefined || result.requiresOpenaiAuth === false,
    requiresOpenaiAuth: result.requiresOpenaiAuth === true,
    ...(account === undefined ? {} : {
      account: {
        ...(typeof account.type === 'string' ? { type: account.type } : {}),
        ...(typeof account.planType === 'string' ? { planType: account.planType } : {}),
      },
    }),
  }
}

export function sanitizeThreadList(result: unknown): unknown {
  if (!isRecord(result) || !Array.isArray(result.data)) {
    throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an invalid thread list.')
  }
  const data = result.data.flatMap(value => {
    if (!isRecord(value) || typeof value.id !== 'string') return []
    return [{
      id: value.id,
      ...(typeof value.sessionId === 'string' ? { sessionId: value.sessionId } : {}),
      ...(typeof value.projectId === 'string' ? { projectId: value.projectId } : {}),
      ...(typeof value.name === 'string' ? { name: value.name } : {}),
      ...(typeof value.preview === 'string' ? { preview: value.preview } : {}),
      ...(typeof value.cwd === 'string' ? { cwd: value.cwd } : {}),
      ...(typeof value.createdAt === 'number' && Number.isFinite(value.createdAt) ? { createdAt: value.createdAt } : {}),
      ...(typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt) ? { updatedAt: value.updatedAt } : {}),
      ...(typeof value.archived === 'boolean' ? { archived: value.archived } : {}),
      ...(typeof value.isPinned === 'boolean' ? { isPinned: value.isPinned } : {}),
      ...(isRecord(value.status) ? { status: value.status } : {}),
    }]
  })
  return {
    data,
    ...(typeof result.nextCursor === 'string' && result.nextCursor.length > 0 ? { nextCursor: result.nextCursor } : { nextCursor: null }),
    ...(typeof result.backwardsCursor === 'string' && result.backwardsCursor.length > 0
      ? { backwardsCursor: result.backwardsCursor }
      : {}),
  }
}

export function sanitizeProject(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.name !== 'string') return undefined
  const roots = Array.isArray(value.roots)
    ? value.roots.flatMap(root => {
        const path = isRecord(root) && typeof root.path === 'string' && root.path.length > 0 ? root.path : undefined
        return path === undefined || !isAbsolute(path) ? [] : [{ path }]
      })
    : []
  if (roots.length === 0) return undefined
  return {
    id: value.id,
    name: value.name,
    roots,
    ...(typeof value.position === 'number' && Number.isFinite(value.position) ? { position: value.position } : {}),
    ...(typeof value.createdAt === 'number' && Number.isFinite(value.createdAt) ? { createdAt: value.createdAt } : {}),
    ...(typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt) ? { updatedAt: value.updatedAt } : {}),
  }
}

export function sanitizeProjectList(result: unknown): unknown {
  if (!isRecord(result) || !Array.isArray(result.data)) {
    throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an invalid project list.')
  }
  const data = result.data.flatMap(value => sanitizeProject(value) ?? [])
  return {
    data,
    ...(typeof result.nextCursor === 'string' && result.nextCursor.length > 0 ? { nextCursor: result.nextCursor } : { nextCursor: null }),
  }
}

export function sanitizeProjectResponse(result: unknown): unknown {
  const project = isRecord(result) ? sanitizeProject(result.project) : undefined
  if (project === undefined) {
    throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an invalid project.')
  }
  return { project }
}

export function extractThread(result: unknown): Record<string, unknown> | undefined {
  return isRecord(result) && isRecord(result.thread) ? result.thread : undefined
}

export function extractTurnId(result: unknown): string | undefined {
  if (!isRecord(result)) return undefined
  if (typeof result.turnId === 'string' && result.turnId.length > 0) return result.turnId
  if (isRecord(result.turn) && typeof result.turn.id === 'string' && result.turn.id.length > 0) return result.turn.id
  return undefined
}

export function extractThreadId(params: unknown): string | undefined {
  if (!isRecord(params)) return undefined
  if (typeof params.threadId === 'string') return params.threadId
  if (isRecord(params.thread) && typeof params.thread.id === 'string') return params.thread.id
  if (isRecord(params.turn) && typeof params.turn.threadId === 'string') return params.turn.threadId
  return undefined
}

export function isActiveGoal(goal: unknown, threadId: string): boolean {
  return isRecord(goal) && goal.threadId === threadId && goal.status === 'active'
}

export function goalRetainsThread(goal: unknown, threadId: string): boolean {
  if (!isRecord(goal) || goal.threadId !== threadId || typeof goal.status !== 'string') return true
  return !['complete', 'paused', 'blocked', 'usageLimited', 'budgetLimited'].includes(goal.status)
}

export function isTerminalThreadStatus(params: unknown): boolean {
  if (!isRecord(params) || !isRecord(params.status) || typeof params.status.type !== 'string') return false
  return params.status.type !== 'active'
}

export function optionalInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined
}

export function codexPermission(
  params: Record<string, unknown>,
  fallbackPreset?: CodexPermissionPreset,
): CodexPermissionMapping {
  const { permissionPreset, ...rest } = params
  const preset = permissionPreset === 'workspace-write' || permissionPreset === 'danger-full-access'
    ? permissionPreset
    : fallbackPreset
  if (preset === undefined) return { params: mapCodexImageInputs(rest) }
  const fullAccess = preset === 'danger-full-access'
  return {
    params: mapCodexImageInputs(rest),
    approvalPolicy: fullAccess ? 'never' : 'on-request',
    sandbox: fullAccess ? 'danger-full-access' : 'workspace-write',
  }
}

export function codexThreadPermissionParams(permission: CodexPermissionMapping): Record<string, unknown> {
  if (permission.approvalPolicy === undefined || permission.sandbox === undefined) return {}
  return {
    approvalPolicy: permission.approvalPolicy,
    sandbox: permission.sandbox,
  }
}

export function codexTurnPermissionParams(permission: CodexPermissionMapping, cwd: string | undefined): Record<string, unknown> {
  if (permission.approvalPolicy === undefined || permission.sandbox === undefined) return {}
  return {
    approvalPolicy: permission.approvalPolicy,
    sandboxPolicy: permission.sandbox === 'danger-full-access'
      ? { type: 'dangerFullAccess' }
      : {
          type: 'workspaceWrite',
          writableRoots: cwd === undefined ? [] : [cwd],
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        },
  }
}

export function mapCodexImageInputs(params: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(params.input)) return params
  return {
    ...params,
    input: params.input.map(value => {
      if (!isRecord(value) || value.type !== 'image'
        || typeof value.mediaType !== 'string' || typeof value.data !== 'string') return value
      return { type: 'image', url: `data:${value.mediaType};base64,${value.data}` }
    }),
  }
}

export function sanitizeApprovalParams(params: unknown, requestHandle: string): unknown {
  if (!isRecord(params)) return { requestHandle }
  const safe = { ...params }
  delete safe.proposedExecpolicyAmendment
  delete safe.additionalPermissions
  safe.availableDecisions = ['accept', 'decline', 'cancel']
  safe.requestHandle = requestHandle
  return safe
}

export function codexApprovalSummary(
  method: 'item/commandExecution/requestApproval' | 'item/fileChange/requestApproval',
  params: unknown,
): string | undefined {
  if (isRecord(params)) {
    if (typeof params.command === 'string' && params.command.trim().length > 0) return params.command.trim()
    if (typeof params.reason === 'string' && params.reason.trim().length > 0) return params.reason.trim()
    if (typeof params.path === 'string' && params.path.trim().length > 0) return params.path.trim()
  }
  return method === 'item/fileChange/requestApproval' ? 'File change approval' : 'Command execution approval'
}

export function mapAppServerError(error: unknown): Error {
  if (error instanceof RpcError) return error
  if (error instanceof CodexAppServerError) {
    if (error.code === 'CODEX_UPSTREAM_ERROR' && isActiveWriterMessage(error.message)) {
      return new RpcError('CODEX_THREAD_BUSY', 'The selected CodeX thread is already active in another CodeX client.')
    }
    const mapped = new RpcError(error.code, error.message, undefined, error.code === 'CODEX_REQUEST_TIMEOUT')
    if (error.code === 'CODEX_UPSTREAM_ERROR') {
      propagateSessionUpstreamFailure(mapped, error)
    }
    return mapped
  }
  return new RpcError('CODEX_UPSTREAM_ERROR', 'Codex App Server could not complete the request.')
}

export function sanitizeCodexThreadReadResult(result: unknown): unknown {
  if (!isRecord(result) || !isRecord(result.thread) || !Array.isArray(result.thread.turns)) {
    return result
  }
  return {
    ...result,
    thread: {
      ...result.thread,
      turns: result.thread.turns.map(rawTurn => sanitizeCodexTurn(rawTurn)),
    },
  }
}

export function sanitizeCodexInboundParams(method: string, params: unknown): unknown {
  if (!isRecord(params)) return params
  if (method === 'turn/completed' && isRecord(params.turn)) {
    return {
      ...params,
      turn: sanitizeCodexTurn(params.turn),
    }
  }
  if ((method === 'item/completed' || method === 'item/started') && isRecord(params.item) && params.item.type === 'error') {
    return {
      ...params,
      item: sanitizeCodexErrorItem(params.item),
    }
  }
  return params
}

export function sanitizeCodexTurn(rawTurn: unknown): unknown {
  if (!isRecord(rawTurn)) return rawTurn
  const hasError = rawTurn.error !== undefined && rawTurn.error !== null
  const sanitizedError = hasError ? sanitizeCodexTurnError(rawTurn.error) : undefined
  const items = Array.isArray(rawTurn.items)
    ? rawTurn.items.map(item => (isRecord(item) && item.type === 'error' ? sanitizeCodexErrorItem(item) : item))
    : undefined
  if (!hasError && items === undefined) return rawTurn
  return {
    ...rawTurn,
    ...(hasError ? { error: sanitizedError } : {}),
    ...(items !== undefined ? { items } : {}),
  }
}

const CODEX_ERROR_ITEM_EXPLICIT_KEYS = new Set([
  'id',
  'type',
  'status',
  'createdAt',
  'updatedAt',
  'text',
  'message',
  'content',
  'summary',
  'output',
  'aggregatedOutput',
  'error',
])

function sanitizeCodexErrorDisplayText(raw: string): string {
  const safe = redactDiagnosticText(raw)
  return safe.length > 0 ? safe : 'CodeX reported an error.'
}

export function sanitizeCodexErrorItem(item: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { type: 'error' }
  if (typeof item.id === 'string') next.id = item.id
  if (typeof item.status === 'string') next.status = item.status
  for (const timeKey of ['createdAt', 'updatedAt'] as const) {
    const value = item[timeKey]
    if (typeof value === 'number' && Number.isFinite(value)) {
      next[timeKey] = value
    } else if (typeof value === 'string') {
      const safeTime = redactDiagnosticText(value)
      if (safeTime.length > 0) next[timeKey] = safeTime
    }
  }
  for (const textKey of ['text', 'message', 'output', 'aggregatedOutput'] as const) {
    const value = item[textKey]
    if (typeof value === 'string') {
      next[textKey] = sanitizeCodexErrorDisplayText(value)
    }
  }
  if (typeof item.content === 'string') {
    next.content = sanitizeCodexErrorDisplayText(item.content)
  } else if (Array.isArray(item.content)) {
    next.content = item.content.flatMap<string | Record<string, unknown>>(part => {
      if (typeof part === 'string') {
        return [sanitizeCodexErrorDisplayText(part)]
      }
      if (!isRecord(part)) return []
      const sanitizedPart: Record<string, unknown> = {}
      if (typeof part.type === 'string') sanitizedPart.type = part.type
      for (const partKey of ['text', 'content', 'message'] as const) {
        if (typeof part[partKey] === 'string') {
          sanitizedPart[partKey] = sanitizeCodexErrorDisplayText(part[partKey])
        }
      }
      return Object.keys(sanitizedPart).length > 0 ? [sanitizedPart] : []
    })
  }
  if (Array.isArray(item.summary)) {
    next.summary = item.summary
      .filter((entry): entry is string => typeof entry === 'string')
      .map(entry => redactDiagnosticText(entry))
      .filter(entry => entry.length > 0)
  }
  if (item.error !== undefined && item.error !== null) {
    next.error = sanitizeCodexTurnError(item.error)
  }
  const extra: Record<string, unknown> = {}
  let hasExtra = false
  for (const key of Object.keys(item)) {
    if (CODEX_ERROR_ITEM_EXPLICIT_KEYS.has(key)) continue
    Object.defineProperty(extra, key, {
      value: item[key],
      enumerable: true,
      writable: true,
      configurable: true,
    })
    hasExtra = true
  }
  if (hasExtra) {
    const projectedExtra = projectSessionUpstreamFailure(extra)
    if (projectedExtra !== undefined) {
      for (const key of Object.keys(projectedExtra)) {
        if (Object.prototype.hasOwnProperty.call(next, key)) continue
        Object.defineProperty(next, key, {
          value: projectedExtra[key],
          enumerable: true,
          writable: true,
          configurable: true,
        })
      }
    }
  }
  return next
}

export function errorCode(error: unknown): string {
  if (error instanceof RpcError || error instanceof CodexAppServerError) return error.code
  return 'CODEX_START_FAILED'
}

export function isHistoryReadRecoverable(error: unknown): boolean {
  return error instanceof RpcError
    && ['METHOD_NOT_ALLOWED', 'METHOD_NOT_FOUND', 'CODEX_UPSTREAM_ERROR', 'CODEX_REQUEST_TIMEOUT', 'CODEX_THREAD_BUSY'].includes(error.code)
}

export function historyNextCursor(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') {
    throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an invalid history cursor.')
  }
  return value
}

/**
 * Only try another history API for version/format compatibility. Busy and
 * timeout failures must remain errors, not successful empty/partial baselines.
 */
export function isHistoryFormatFallback(error: unknown): boolean {
  return error instanceof RpcError
    && ['METHOD_NOT_ALLOWED', 'METHOD_NOT_FOUND', 'CODEX_UPSTREAM_ERROR'].includes(error.code)
}

export function isProjectListFallbackError(error: unknown): boolean {
  return error instanceof RpcError
    && ['METHOD_NOT_ALLOWED', 'METHOD_NOT_FOUND', 'CODEX_UPSTREAM_ERROR'].includes(error.code)
}

export function canTryNextBinary(error: unknown): boolean {
  return !(error instanceof RpcError) || !['CODEX_AUTH_REQUIRED', 'CODEX_CLOSED'].includes(error.code)
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function maskId(value: string): string {
  return value.length <= 12 ? value : `${value.slice(0, 8)}…${value.slice(-4)}`
}

export function isActiveWriterMessage(message: string): boolean {
  return message.toLowerCase().includes('active writer')
}

export function isUnpersistedThreadError(error: unknown): boolean {
  return error instanceof RpcError
    && error.code === 'CODEX_UPSTREAM_ERROR'
    && error.message.toLowerCase().includes('not persisted yet')
}

export function extractFrameTurnId(params: unknown): string | undefined {
  if (!isRecord(params)) return undefined
  if (typeof params.turnId === 'string' && params.turnId.length > 0) return params.turnId
  if (isRecord(params.turn) && typeof params.turn.id === 'string' && params.turn.id.length > 0) return params.turn.id
  return undefined
}

export function extractFrameItemId(params: unknown): string | undefined {
  if (!isRecord(params)) return undefined
  if (typeof params.itemId === 'string' && params.itemId.length > 0) return params.itemId
  if (isRecord(params.item) && typeof params.item.id === 'string' && params.item.id.length > 0) return params.item.id
  return undefined
}

export function isResponseTooLargeError(error: unknown): boolean {
  return isRecord(error) && error.code === 'RESPONSE_TOO_LARGE'
}

/**
 * A new Thread is materialized by its first user message; before that its
 * turn list is unavailable and must be projected as an empty history.
 */
export function isUnmaterializedThreadError(error: unknown): boolean {
  return error instanceof RpcError && error.code === CODEX_THREAD_UNMATERIALIZED
}

export function isRetryableCodexStartError(error: unknown): boolean {
  return !['CODEX_BINARY_UNAVAILABLE', 'CODEX_AUTH_REQUIRED', 'CODEX_CLOSED'].includes(errorCode(error))
}

export function codexDetachedBudgetKey(handle: string): string {
  return `codex:${handle}`
}

export interface CodexThreadMeta {
  name?: string
  renamed?: boolean
  sourceKnown?: boolean
  taskName?: string
  preview?: string
  cwd?: string
}

/** V2 agent paths are logical names such as /root/review/api, never workspace paths. */
export function codexTaskName(path: unknown): string | undefined {
  if (typeof path !== 'string' || !/^\/root(?:\/[\p{L}\p{N}_-]+)+$/u.test(path)) return undefined
  return path.slice(path.lastIndexOf('/') + 1)
}

function threadTaskName(thread: Record<string, unknown> | undefined): string | undefined {
  const source = thread?.source
  const agent = isRecord(source) ? source.subAgent : undefined
  const spawn = isRecord(agent) ? agent.thread_spawn : undefined
  return isRecord(spawn) ? codexTaskName(spawn.agent_path) : undefined
}

export function codexThreadMeta(thread: Record<string, unknown> | undefined, cwd?: string): CodexThreadMeta {
  return {
    name: typeof thread?.name === 'string' ? thread.name.trim() || undefined : undefined,
    sourceKnown: thread?.source != null,
    taskName: threadTaskName(thread),
    preview: typeof thread?.preview === 'string' ? thread.preview.trim() || undefined : undefined,
    cwd: cwd ?? (typeof thread?.cwd === 'string' && thread.cwd.length > 0 ? thread.cwd : undefined),
  }
}

export function buildAttentionSessionInfo(threadId: string, meta: CodexThreadMeta | undefined) {
  const title = meta?.name ?? meta?.taskName ?? meta?.preview
  const workspaceLabel = meta?.cwd === undefined ? undefined : (basename(meta.cwd) || meta.cwd)
  return {
    backend: 'codex' as const,
    mode: 'agent' as const,
    sessionId: `codex:${threadId}`,
    ...(title === undefined ? {} : { sessionTitle: title }),
    ...(meta?.cwd === undefined ? {} : { workspaceId: `codex:cwd:${meta.cwd}` }),
    ...(workspaceLabel === undefined ? {} : { workspaceLabel }),
  }
}
