import { RpcError } from '../../safe-error.js'
import type { CursorAcpLike } from '../adapters/cursor-process.js'
import {
  isSessionMutation,
  sessionIdFromParams,
  type AllowedAcpMethod,
  type parseAcpCall,
} from '../method-policy.js'
import {
  handleSessionArchive,
  handleSessionHistory,
  handleSessionList,
  handleSessionPin,
  handleSessionRename,
  handleSessionUnpin,
  resolveHistoryTarget,
} from './catalog-history-handlers.js'
import { parsePublicSessionId, shortSessionId } from './helpers.js'
import {
  handleInitialize,
  handleSelectModel,
  handleSelectPermission,
  handleSessionCancel,
  handleSessionCommands,
  handleSessionFork,
  handleSessionLoad,
  handleSessionModels,
  handleSessionModes,
  handleSessionNew,
  handleSessionPrompt,
  handleSessionStatus,
  handleSetMode,
  handleToolCall,
} from './session-prompt-handlers.js'
import type {
  GatewayCallContext,
  GatewayHostContext,
  GatewayRpcHandler,
} from './types.js'
import {
  handleDirectoryList,
  handleWorkspaceCreate,
  handleWorkspaceDelete,
  handleWorkspaceList,
  handleWorkspaceRename,
  handleWorkspaceReorder,
} from './workspace-handlers.js'

const OPENCODE_ARCHIVE_PROTECTED_METHODS: ReadonlySet<AllowedAcpMethod> = new Set([
  'session/load',
  'session/prompt',
  'dsh/selectModel',
])

const SKIP_SESSION_ACCESS_METHODS: ReadonlySet<AllowedAcpMethod> = new Set([
  'session/load',
  'dsh/toolCall',
  'dsh/sessionArchive',
])

const GATEWAY_RPC_HANDLERS: Record<AllowedAcpMethod, GatewayRpcHandler> = {
  'initialize': handleInitialize,
  'dsh/workspaceCreate': handleWorkspaceCreate,
  'dsh/workspaceRename': handleWorkspaceRename,
  'dsh/workspaceDelete': handleWorkspaceDelete,
  'dsh/workspaceReorder': handleWorkspaceReorder,
  'dsh/directoryList': handleDirectoryList,
  'dsh/workspaceList': handleWorkspaceList,
  'dsh/sessionRename': handleSessionRename,
  'dsh/sessionPin': handleSessionPin,
  'dsh/sessionUnpin': handleSessionUnpin,
  'dsh/sessionArchive': handleSessionArchive,
  'dsh/sessionList': handleSessionList,
  'dsh/sessionHistory': handleSessionHistory,
  'dsh/sessionStatus': handleSessionStatus,
  'session/new': handleSessionNew,
  'session/load': handleSessionLoad,
  'session/fork': handleSessionFork,
  'dsh/toolCall': handleToolCall,
  'dsh/sessionModels': handleSessionModels,
  'dsh/sessionModes': handleSessionModes,
  'dsh/sessionCommands': handleSessionCommands,
  'dsh/selectModel': handleSelectModel,
  'session/set_mode': handleSetMode,
  'dsh/selectPermission': handleSelectPermission,
  'session/prompt': handleSessionPrompt,
  'session/cancel': handleSessionCancel,
}

export function validateExplicitBackendBinding(
  host: GatewayHostContext,
  call: ReturnType<typeof parseAcpCall>,
): void {
  if (typeof call.params.backend !== 'string') return
  const parsedPrefix = typeof call.params.sessionId === 'string' ? parsePublicSessionId(call.params.sessionId) : undefined
  if (parsedPrefix && parsedPrefix.backend !== call.params.backend) {
    throw new RpcError('INVALID_MESSAGE', 'The ACP session backend does not match.')
  }
  const sessionId = call.method === 'dsh/sessionHistory' && parsedPrefix
    ? parsedPrefix.nativeId
    : sessionIdFromParams(call.method, call.params)
  const boundBackend = sessionId === undefined ? undefined : host.sessionBackends.get(sessionId)
  if (boundBackend !== undefined && boundBackend !== call.params.backend) {
    throw new RpcError('INVALID_MESSAGE', 'The ACP session backend does not match.')
  }
  host.requireAcp(call.params.backend)
}

export async function enforceScopedWorkspacePath(
  host: GatewayHostContext,
  ctx: GatewayCallContext,
): Promise<void> {
  if (!ctx.scoped) return
  const { backend, workspacePath, sessionId } = ctx.call.params
  if (typeof backend !== 'string') {
    throw new RpcError('INVALID_MESSAGE', 'A scoped session requires its backend.')
  }
  const nativeId = ctx.call.method === 'dsh/sessionHistory'
    ? resolveHistoryTarget(host, ctx.call.params).conversationId
    : String(sessionId)
  const trusted = await host.catalogSessionCwd(backend, nativeId)
  ctx.assertCurrent()
  if (trusted !== workspacePath) {
    throw new RpcError('ACP_WORKSPACE_UNAVAILABLE', 'The session does not belong to this workspace.')
  }
  // These are Remote routing constraints, never adapter parameters.
  delete ctx.call.params.workspacePath
  if (ctx.call.method === 'session/cancel' && (host.sessionBackends.get(nativeId) !== backend || !host.hasTurnInFlight(nativeId))) {
    throw new RpcError('ACP_WORKSPACE_UNAVAILABLE', 'The session backend is unavailable.')
  }
}

export async function enforceOpenCodeArchiveGuard(
  host: GatewayHostContext,
  ctx: GatewayCallContext,
): Promise<void> {
  if (!OPENCODE_ARCHIVE_PROTECTED_METHODS.has(ctx.call.method)) return
  if (typeof ctx.call.params.sessionId === 'string' && host.archivingSessions.has(ctx.call.params.sessionId)) {
    throw new RpcError('ACP_SESSION_BUSY', 'The OpenCode session is being archived.')
  }
  const controlId = ctx.sessionId
  if (!controlId) return
  const targetBackend = ctx.call.params.backend ?? host.sessionBackends.get(controlId) ?? host.defaultBackend()
  if (targetBackend !== 'opencode') return
  const client = host.requireAcp('opencode') as CursorAcpLike & {
    isSessionArchived?: (sessionId: string, cwd: string) => Promise<boolean>
  }
  if (!client.isSessionArchived) return
  const cwd = await host.catalogSessionCwd('opencode', controlId)
  const archived = await client.isSessionArchived(controlId, cwd)
  if (host.closed || host.requireAcp('opencode') !== client) {
    throw new RpcError('OPENCODE_ARCHIVE_UNAVAILABLE', 'The OpenCode backend changed.')
  }
  if (archived) throw new RpcError('ACP_SESSION_ARCHIVED', 'This OpenCode session is archived.')
  ctx.assertCurrent()
}

export function enforceSessionAccessAndOwnership(
  host: GatewayHostContext,
  ctx: GatewayCallContext,
): void {
  if (ctx.sessionId === undefined || SKIP_SESSION_ACCESS_METHODS.has(ctx.call.method)) return
  host.requireSessionAccess(ctx.connectionId, ctx.sessionId, ctx.call.method)
  if (ctx.call.method !== 'session/prompt' && isSessionMutation(ctx.call.method)) {
    host.requireSessionOwner(ctx.connectionId, ctx.sessionId)
  }
}

export async function dispatchGatewayRpc(
  host: GatewayHostContext,
  connectionId: string,
  call: ReturnType<typeof parseAcpCall>,
  assertCurrent: () => void,
  diagnosticScope: { authorized: boolean },
  historySignal?: AbortSignal,
  hostMcpServers: readonly unknown[] = [],
): Promise<unknown> {
  assertCurrent()
  host.logger.debug('ACP call received', {
    method: call.method,
    sessionId: typeof call.params?.sessionId === 'string' ? shortSessionId(call.params.sessionId) : undefined,
  })
  const ctx: GatewayCallContext = {
    connectionId,
    call,
    assertCurrent,
    diagnosticScope,
    historySignal,
    hostMcpServers,
    scoped: typeof call.params.workspacePath === 'string',
    sessionId: sessionIdFromParams(call.method, call.params),
  }
  validateExplicitBackendBinding(host, call)
  await enforceScopedWorkspacePath(host, ctx)
  await enforceOpenCodeArchiveGuard(host, ctx)
  enforceSessionAccessAndOwnership(host, ctx)
  return GATEWAY_RPC_HANDLERS[call.method](host, ctx)
}

function canExposeHistoryDiagnostic(
  host: GatewayHostContext,
  connectionId: string,
  params: Record<string, unknown>,
): boolean {
  const target = resolveHistoryTarget(host, params)
  if (
    (target.boundBackend !== undefined && target.boundBackend !== target.backend)
    || (target.parsedPrefix && target.parsedPrefix.backend !== target.backend)
  ) {
    return false
  }
  const owner = host.sessionOwners.get(target.conversationId)
  if (owner !== undefined && owner !== connectionId) return false
  const knownBackend = host.sessionBackends.get(target.conversationId) ?? host.sessionCwds.get(target.conversationId)?.backend
  return knownBackend === target.backend
}

function canExposeSessionDiagnostic(
  host: GatewayHostContext,
  connectionId: string,
  sessionId: string | undefined,
  backend: string | undefined,
): boolean {
  if (sessionId === undefined) return false
  const owner = host.sessionOwners.get(sessionId)
  if (owner !== undefined && owner !== connectionId) return false
  const knownBackend = host.sessionBackends.get(sessionId) ?? host.sessionCwds.get(sessionId)?.backend
  if (knownBackend !== undefined && backend !== undefined && knownBackend !== backend) return false
  return true
}

export function canExposeAcpUpstreamDiagnostic(
  host: GatewayHostContext,
  connectionId: string,
  call: ReturnType<typeof parseAcpCall>,
  sessionId: string | undefined,
  backend: string | undefined,
  authorized: boolean,
  assertCurrent: () => void,
): boolean {
  if (!authorized) return false
  try {
    assertCurrent()
  } catch {
    return false
  }
  if (call.method === 'dsh/sessionHistory') {
    return canExposeHistoryDiagnostic(host, connectionId, call.params)
  }
  if (call.method === 'session/new') {
    const resolvedBackend = backend ?? host.defaultBackend()
    return typeof resolvedBackend === 'string' && host.isAvailable()
  }
  return canExposeSessionDiagnostic(host, connectionId, sessionId, backend)
}
