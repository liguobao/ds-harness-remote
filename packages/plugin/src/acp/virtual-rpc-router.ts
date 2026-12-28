import { ACP_TOOL_CALL_ENDPOINTS } from '@ds-harness-remote/protocol'
import type { RemoteTypertGatewayTarget, TypertRpcResult } from '../typert-gateway-contract.js'
import type { AcpCatalogBackend, AcpVirtualWorkspaceView } from './virtual-catalog.js'
import { modelCatalog, nativeWorkspace, nativeEnvironment } from './virtual-catalog.js'
import type { AcpClientLike, AcpSessionState, JsonRecord } from './virtual-contract.js'
import {
  acpPermissionCatalog,
  business,
  carrierArgs,
  extractSessionId,
  fail,
  failFrom,
  failure,
  isAcpPermissionPreset,
  nativeAcpId,
  requestArg,
  requiredString,
  string,
  success,
} from './virtual-contract.js'
import type { AcpEventCarrier } from './virtual-event-carrier.js'
import type { AcpVirtualHistory } from './virtual-history.js'
import type { AcpPromptCommands } from './virtual-prompt-commands.js'
import type { AcpWorkspaceSessions } from './virtual-workspace-sessions.js'

export interface AcpRpcRouterContext {
  readonly client: AcpClientLike
  readonly backend: AcpCatalogBackend
  readonly hostCarrier?: RemoteTypertGatewayTarget
  readonly workspaceById: ReadonlyMap<string, AcpVirtualWorkspaceView>
  readonly sessions: ReadonlyMap<string, AcpSessionState>
  readonly archivedSessionIds: ReadonlySet<string>
  readonly pinnedSessionIds: ReadonlySet<string>
  readonly events: AcpEventCarrier
  readonly history: AcpVirtualHistory
  readonly workspaceSessions: AcpWorkspaceSessions
  readonly promptCommands: AcpPromptCommands
  readonly backendLabel: () => string
}

export type AcpRpcHandler = (
  ctx: AcpRpcRouterContext,
  args: JsonRecord,
  signal: AbortSignal,
) => Promise<unknown> | unknown

export const ALLOWED_HOST_CARRIER_DISPATCH_PREFIXES = [
  'settings/',
  'pluginManager/',
  'pluginMarket/',
  'pluginRecommendations/',
  'pluginRegistryProbe/',
  'credentials/',
  'llm/',
  'account/',
] as const

export const ALLOWED_HOST_CARRIER_DISPATCH_EXACT = new Set([
  'pluginInventory/list',
  'speech/catalog',
  'speech/transcribe',
  'speech/prepare',
  'speech/configure',
  'speech/cancelPreparation',
])

export function isAllowedHostCarrierDispatch(endpoint: string): boolean {
  return ALLOWED_HOST_CARRIER_DISPATCH_EXACT.has(endpoint)
    || ALLOWED_HOST_CARRIER_DISPATCH_PREFIXES.some(prefix => endpoint.startsWith(prefix))
}

export function isAllowedHostCarrierOpen(endpoint: string): boolean {
  return endpoint === 'remoteAccess/follow'
    || endpoint === 'speech/follow'
    || endpoint.startsWith('account/')
    || endpoint.startsWith('settings/')
}

export function describeHost(ctx: AcpRpcRouterContext): JsonRecord {
  const selectedId = ctx.workspaceSessions.selectedWorkspaceId
  const workspace = selectedId === undefined ? undefined : ctx.workspaceById.get(selectedId)
  const name = ctx.backendLabel()
  return {
    version: `${name} Remote`,
    cwd: workspace?.path ?? '',
    home: workspace?.path ?? '',
    provider: name,
    model: modelCatalog(ctx.backend).default.model,
    attachedSessions: ctx.sessions.size,
    canOpenPath: workspace !== undefined,
  }
}

export async function listDirectory(
  ctx: AcpRpcRouterContext,
  request: JsonRecord,
  signal: AbortSignal,
): Promise<unknown> {
  const selectedId = ctx.workspaceSessions.selectedWorkspaceId
  const workspace = selectedId === undefined ? undefined : ctx.workspaceById.get(selectedId)
  if (workspace === undefined) return failure('workspace-not-found', `The ${ctx.backendLabel()} virtual Workspace was not found.`)
  const path = string(request.path) ?? workspace.path
  return success(await ctx.client.listDirectory(path, signal))
}

async function handleModelCatalog(ctx: AcpRpcRouterContext): Promise<unknown> {
  const sessionId = await ctx.workspaceSessions.preferredSessionId()
  const catalog = modelCatalog(ctx.backend)
  if (!sessionId) return success(catalog)
  const models = await ctx.promptCommands.hostSessionModels(sessionId)
  return success({
    default: models.current,
    routableProviders: models.routable ? [models.current.provider] : [],
    groups: models.groups,
    failures: models.failures,
  })
}

async function handleSessionModels(ctx: AcpRpcRouterContext, args: JsonRecord): Promise<unknown> {
  const sessionId = ctx.workspaceSessions.resolveSessionId(extractSessionId(requestArg(args)))
  try {
    return success(await ctx.promptCommands.hostSessionModels(sessionId))
  } catch {
    return failure('model-unavailable', 'The Host model catalog is unavailable.')
  }
}

async function handleSelectPermission(ctx: AcpRpcRouterContext, args: JsonRecord, signal: AbortSignal) {
  const req = requestArg(args)
  const sessionId = ctx.workspaceSessions.resolveSessionId(extractSessionId(req))
  const preset = requiredString(req.preset, 'preset')
  if (!isAcpPermissionPreset(preset)) return failure('invalid-preset', `unknown preset "${preset}"`)
  await ctx.promptCommands.setPermissionSelection(sessionId, preset, signal)
  return success({ preset })
}

export const ACP_VIRTUAL_RPC_HANDLERS: Readonly<Record<string, AcpRpcHandler>> = Object.freeze({
  // Events
  '$events/result': (ctx, args, signal) => ctx.events.answerRemoteEvent(args, signal),

  // Workspace management
  'workspace/list': ctx => success({
    items: ctx.workspaceSessions.visibleWorkspaces().map(nativeWorkspace),
    environments: ctx.workspaceSessions.visibleWorkspaces().map(nativeEnvironment),
    archivedSessionIds: [...ctx.archivedSessionIds],
    pinnedSessionIds: [...ctx.pinnedSessionIds],
  }),
  'workspace/create': (ctx, args) => ctx.workspaceSessions.createWorkspace(requestArg(args)),
  'workspace/rename': (ctx, args) => ctx.workspaceSessions.renameWorkspace(requestArg(args)),
  'workspace/delete': (ctx, args) => ctx.workspaceSessions.deleteWorkspace(requestArg(args)),
  'workspace/insertBefore': (ctx, args, signal) => ctx.workspaceSessions.reorderWorkspaces(requestArg(args), signal),
  'workspace/insertSessionBefore': (ctx, args) => ctx.workspaceSessions.moveSession(requestArg(args)),
  'workspace/archiveSession': (ctx, args) => ctx.workspaceSessions.archiveSession(requestArg(args)),
  'workspace/pinSession': (ctx, args) => ctx.workspaceSessions.pinSession(requestArg(args)),
  'workspace/unpinSession': (ctx, args) => ctx.workspaceSessions.unpinSession(requestArg(args)),

  // Session lifecycle & history
  'session/list': async ctx => success({ items: await ctx.workspaceSessions.handleSessionList() }),
  'session/projections': (ctx, args) => ctx.workspaceSessions.sessionProjections(requestArg(args)),
  'session/search': (ctx, args) => success(ctx.workspaceSessions.searchSessions(requestArg(args))),
  'session/create': (ctx, args, signal) => ctx.workspaceSessions.createSession(requestArg(args), signal),
  'session/fork': (ctx, args, signal) => ctx.workspaceSessions.forkSession(requestArg(args), signal),
  'session/history': (ctx, args) => ctx.history.sessionHistory(requestArg(args)),
  'session/events': (ctx, args) => ctx.history.sessionPage(requestArg(args)),
  'session/page': (ctx, args) => ctx.history.sessionPage(requestArg(args)),
  'session/prompt': (ctx, args, signal) => ctx.promptCommands.prompt(requestArg(args), signal),
  'session/cancel': (ctx, args, signal) => ctx.promptCommands.cancel(requestArg(args), signal),
  'session/rename': (ctx, args) => ctx.workspaceSessions.renameSession(requestArg(args)),
  'session/updateQueue': ctx => failure('queue-item-not-found', `${ctx.backendLabel()} does not expose a DSH inbox queue.`),
  'session/attachment': (ctx, args) => ctx.history.attachment(requestArg(args)),

  // Presets, models & permissions
  'agentPresets/list': ctx => ctx.promptCommands.agentPresetsList(),
  'agentPresets/select': (ctx, args, signal) => ctx.promptCommands.agentPresetSelect(args, signal),
  'session/modelCatalog': ctx => handleModelCatalog(ctx),
  'models/catalog': ctx => handleModelCatalog(ctx),
  'session/models': (ctx, args) => handleSessionModels(ctx, args),
  'session/selectModel': (ctx, args) => ctx.promptCommands.selectModel(requestArg(args)),
  'permissionPresets/catalog': () => acpPermissionCatalog(),
  'session/selectPermission': handleSelectPermission,
  'session/initializeDefaultModel': () => success(undefined),
  'models/initializeDefaultModel': () => success(undefined),

  // Workspace paths, host metadata, skills, jobs & commands
  'session/canOpenWorkspacePath': ctx => ctx.workspaceSessions.selectedWorkspaceId !== undefined,
  'session/openWorkspacePath': ctx => failure('bad-request', `Opening Host paths is unavailable in ${ctx.backendLabel()} mode.`),
  'host/describe': ctx => success(describeHost(ctx)),
  'host/listDirectory': (ctx, args, signal) => listDirectory(ctx, requestArg(args), signal),
  'directoryPicker/list': (ctx, args, signal) => listDirectory(ctx, requestArg(args), signal),
  'skills/list': () => success({ skills: [] }),
  'job/kill': () => success({ outcome: 'already-finished' }),
  'commands/list': (ctx, args) => ctx.promptCommands.commandList(requestArg(args)),
  'commands/execute': (ctx, args, signal) => ctx.promptCommands.executeCommand(requestArg(args), signal),
})

export async function dispatchAcpVirtualRpc(
  ctx: AcpRpcRouterContext,
  endpoint: string,
  payload: unknown,
  signal: AbortSignal,
): Promise<TypertRpcResult> {
  try {
    const args = carrierArgs(payload)
    if (ACP_TOOL_CALL_ENDPOINTS.some(item => item === endpoint)) {
      if (!ctx.client.workspaceToolCall) return business(failure('method-not-found', 'The Host does not support ACP workspace tools.'))
      const sessionId = requiredString(args.workspaceFileScopeId ?? args.agentId ?? args.sessionId, 'sessionId')
      return business(await ctx.client.workspaceToolCall(nativeAcpId(sessionId, ctx.backend), ctx.backend, endpoint as typeof ACP_TOOL_CALL_ENDPOINTS[number], args, signal))
    }
    if (Object.prototype.hasOwnProperty.call(ACP_VIRTUAL_RPC_HANDLERS, endpoint)) {
      return business(await ACP_VIRTUAL_RPC_HANDLERS[endpoint]!(ctx, args, signal))
    }
    return ctx.hostCarrier !== undefined && isAllowedHostCarrierDispatch(endpoint)
      ? await ctx.hostCarrier.dispatch(endpoint, payload, signal)
      : fail('method-not-found', `${ctx.backendLabel()} virtual Harness does not implement ${endpoint}.`)
  } catch (error) {
    return failFrom(error)
  }
}
