import { randomUUID } from 'node:crypto'
import type { WorkspaceGitTurnOutcome } from '@ds-harness-remote/protocol'
import { acpApprovalItemId } from '../../attention-tracker.js'
import { RpcError } from '../../safe-error.js'
import { readSessionUpstreamFailure } from '../../session-upstream-failure.js'
import { PLUGIN_VERSION } from '../../version.js'
import { raceTurnStarting } from '../../workspace-turn-diff.js'
import { findDisallowedBackendPromptCommand } from '../adapters/session-models.js'
import { ACP_HISTORY_LOAD_TIMEOUT_MS } from '../history-events.js'
import { ACP_METHOD_ALLOWLIST } from '../method-policy.js'
import {
  errorCode,
  extractPromptFallbackTitle,
  isRecord,
  raceCatalogWithAbort,
  readSessionId,
  sanitizeSessionResult,
  sanitizeUsage,
  shortSessionId,
  takeTurnCatchUp,
} from './helpers.js'
import {
  MAX_SESSION_TITLE_ENTRIES,
  type GatewayCallContext,
  type GatewayHostContext,
  type PromptTask,
} from './types.js'

const PERMISSION_MODES = new Set([
  'default',
  'accept-edits',
  'auto',
  'acceptEdits',
  'bypassPermissions',
  'dontAsk',
  'yolo',
  'full-auto',
])
const DANGER_MODE_PRIORITY = ['auto', 'bypassPermissions', 'yolo', 'full-auto', 'accept-edits', 'acceptEdits'] as const

export function initializeResult(
  host: GatewayHostContext,
  params: Record<string, unknown>,
  backend?: string,
): Record<string, unknown> {
  const requested = typeof params.protocolVersion === 'number' ? params.protocolVersion : 1
  const actualBackend = backend ?? host.defaultBackend()
  const inst = host.backendInstances.get(actualBackend)
  const caps = inst?.client.capabilities?.() ?? {}
  const authMethods = inst?.client.authMethods?.() ?? []
  const supportsImage = actualBackend !== 'copilot' && (
    actualBackend === 'antigravity'
    || actualBackend === 'hermes'
    || actualBackend === 'kimi'
    || caps.promptCapabilities?.image === true
  )
  return {
    protocolVersion: requested,
    agentInfo: {
      name: actualBackend === 'antigravity' ? 'antigravity' : 'dsh-remote-acp',
      version: PLUGIN_VERSION,
    },
    backend: actualBackend,
    availableBackends: host.availableBackends(),
    authMethods,
    capabilities: {
      loadSession: caps.loadSession ?? true,
      promptTypes: supportsImage ? ['text', 'image'] : ['text'],
      methods: [...ACP_METHOD_ALLOWLIST],
      ...(caps.sessionCapabilities ? { sessionCapabilities: caps.sessionCapabilities } : {}),
      ...(caps.steering ? { steering: true } : {}),
    },
  }
}

export function handleInitialize(host: GatewayHostContext, ctx: GatewayCallContext): unknown {
  const requestedBackend = typeof ctx.call.params?.backend === 'string' ? ctx.call.params.backend : undefined
  host.requireAcp(requestedBackend)
  return initializeResult(host, ctx.call.params, requestedBackend)
}

export function handleSessionStatus(host: GatewayHostContext, ctx: GatewayCallContext): unknown {
  const backend = String(ctx.call.params.backend)
  const nativeId = String(ctx.call.params.sessionId)
  const pending = [...host.approvals.values()].some(item => item.backend === backend && item.sessionId === nativeId)
  return { status: pending ? 'needs_user_input' : host.hasTurnInFlight(nativeId) ? 'running' : 'idle' }
}

export async function handleSessionNew(host: GatewayHostContext, ctx: GatewayCallContext): Promise<unknown> {
  const requestedBackend = typeof ctx.call.params.backend === 'string'
    ? ctx.call.params.backend
    : host.defaultBackend()
  const cwd = await host.requireAllowedWorkspaceDirectory(String(ctx.call.params.cwd), requestedBackend)
  ctx.assertCurrent()
  const acp = host.requireAcp(requestedBackend)
  ctx.diagnosticScope.authorized = true
  const result = await acp.call('session/new', {
    cwd,
    mcpServers: ctx.hostMcpServers,
    ...(typeof ctx.call.params.mode === 'string' ? { mode: ctx.call.params.mode } : {}),
  })
  ctx.assertCurrent()
  const sessionId = readSessionId(result)
  if (sessionId !== undefined) {
    const bound = host.sessionBackends.get(sessionId)
    if (host.sessionOwners.has(sessionId) || host.sessionCwds.has(sessionId) || (bound !== undefined && bound !== requestedBackend)) {
      throw new RpcError('ACP_SESSION_COLLISION', 'The ACP backend returned an existing session identifier.')
    }
    host.sessionOwners.set(sessionId, ctx.connectionId)
    if (requestedBackend === 'opencode') {
      host.emptyOpencodeSessions.add(sessionId)
      if (host.emptyOpencodeSessions.size > MAX_SESSION_TITLE_ENTRIES) {
        host.emptyOpencodeSessions.delete(host.emptyOpencodeSessions.values().next().value!)
      }
    }
    host.sessionBackends.set(sessionId, requestedBackend)
    host.sessionCwds.set(sessionId, { backend: requestedBackend, cwd })
    if (isRecord(result)) host.rememberSessionTitle(sessionId, result.title, { backend: requestedBackend })
  }
  return sanitizeSessionResult(result)
}

export async function handleToolCall(host: GatewayHostContext, ctx: GatewayCallContext): Promise<unknown> {
  const toolBackend = String(ctx.call.params.backend)
  await host.resolveAuthorizedSessionCwd(ctx.connectionId, host.peers.get(ctx.connectionId), toolBackend, ctx.sessionId!)
  ctx.assertCurrent()
  return host.tools(ctx.connectionId).call(
    ctx.sessionId!,
    toolBackend,
    String(ctx.call.params.endpoint),
    ctx.call.params.args as Record<string, unknown>,
  )
}

function assertLoadedSessionOwnership(
  host: GatewayHostContext,
  connectionId: string,
  loadedId: string,
  expectedSessionId: string | undefined,
  targetBackend: string,
): void {
  const currentOwner = host.sessionOwners.get(loadedId)
  if (currentOwner !== undefined && currentOwner !== connectionId) {
    throw new RpcError('CURSOR_SESSION_OWNED', 'Another Remote connection owns this session.')
  }
  const currentBackend = host.sessionBackends.get(loadedId)
  if (loadedId !== expectedSessionId || (currentBackend !== undefined && currentBackend !== targetBackend)) {
    throw new RpcError('ACP_SESSION_COLLISION', 'The ACP backend returned a different session identifier.')
  }
}

async function hydrateLoadedSessionState(
  host: GatewayHostContext,
  ctx: GatewayCallContext,
  loadedId: string,
  sessionId: string | undefined,
  targetBackend: string,
  result: unknown,
): Promise<void> {
  assertLoadedSessionOwnership(host, ctx.connectionId, loadedId, sessionId, targetBackend)
  let persistedPreset: string | undefined
  let persistedTitle: string | undefined
  if (!host.sessionPermissions.has(loadedId) || !host.sessionTitleOverrides.has(loadedId)) {
    if (!host.sessionPermissions.has(loadedId)) {
      persistedPreset = await host.workspaceStore.getSessionPermission(loadedId)
    }
    if (!host.sessionTitleOverrides.has(loadedId)) {
      persistedTitle = (await host.workspaceStore.getSessionTitles(targetBackend)).get(loadedId)
    }
    ctx.assertCurrent()
    assertLoadedSessionOwnership(host, ctx.connectionId, loadedId, loadedId, targetBackend)
  }
  host.sessionOwners.set(loadedId, ctx.connectionId)
  host.sessionBackends.set(loadedId, targetBackend)
  if (persistedPreset) host.sessionPermissions.set(loadedId, persistedPreset)
  if (isRecord(result)) host.rememberSessionTitle(loadedId, result.title, { backend: targetBackend })
  if (persistedTitle) host.rememberSessionTitle(loadedId, persistedTitle, { backend: targetBackend, override: true })
}

async function ensureSessionCwdForTarget(
  host: GatewayHostContext,
  targetBackend: string,
  sessionId: string,
  assertCurrent: () => void,
): Promise<void> {
  if (host.requiresCatalogCwd(targetBackend)) {
    await host.catalogSessionCwd(targetBackend, sessionId)
  } else if (host.isNativeCatalogBackend(targetBackend) && !host.sessionCwds.has(sessionId)) {
    await host.refreshCatalogSessionsCoalesced(targetBackend).catch(() => undefined)
  }
  assertCurrent()
}

export async function handleSessionLoad(host: GatewayHostContext, ctx: GatewayCallContext): Promise<unknown> {
  const { sessionId } = ctx
  const boundBackend = sessionId !== undefined ? host.sessionBackends.get(sessionId) : undefined
  if (typeof ctx.call.params.backend !== 'string') {
    throw new RpcError('INVALID_MESSAGE', 'Session load requires an explicit backend.')
  }
  const targetBackend = ctx.call.params.backend
  if (host.isPerSessionIsolatedBackend(targetBackend) && host.promptsInProgress.has(sessionId!)) {
    throw new RpcError('PROMPT_IN_PROGRESS', 'An ACP reply is already in progress.')
  }
  if (boundBackend !== undefined && targetBackend !== boundBackend) {
    throw new RpcError('INVALID_MESSAGE', 'The ACP session backend does not match.')
  }
  await ensureSessionCwdForTarget(host, targetBackend, sessionId!, ctx.assertCurrent)
  const existingOwner = host.sessionOwners.get(sessionId!)
  if (existingOwner !== undefined && existingOwner !== ctx.connectionId) {
    throw new RpcError('CURSOR_SESSION_OWNED', 'Another Remote connection owns this session.')
  }
  const acp = host.requireAcp(targetBackend)
  ctx.diagnosticScope.authorized = true
  const cwdEntry = sessionId ? host.sessionCwds.get(sessionId) : undefined
  const result = await acp.call(
    ctx.call.method,
    { ...ctx.call.params, ...(cwdEntry ? { cwd: cwdEntry.cwd, mcpServers: [] } : {}) },
    ACP_HISTORY_LOAD_TIMEOUT_MS,
  )
  ctx.assertCurrent()
  const loadedId = readSessionId(result) ?? sessionId
  if (loadedId !== undefined) {
    await hydrateLoadedSessionState(host, ctx, loadedId, sessionId, targetBackend, result)
  }
  return sanitizeSessionResult(result)
}

type MetadataField = 'models' | 'modes' | 'commands'

function tryReadCachedSessionMetadata(
  host: GatewayHostContext,
  preloadBackend: string,
  sessionId: string,
  acp: ReturnType<GatewayHostContext['requireAcp']>,
  metadataField: MetadataField | undefined,
): { cached: true; value: unknown } | { cached: false } {
  if (metadataField === undefined || acp.isSessionLoaded?.(sessionId) !== false) return { cached: false }
  const entry = host.sessionCwds.get(sessionId)
  const paged = entry?.backend === preloadBackend
    ? host.getPagedHistoryCache(`${preloadBackend}:${sessionId}`, acp, sessionId, entry.cwd)?.metadata
    : undefined
  const cached = acp.lastHistoryMetadata?.(sessionId)?.[metadataField] ?? paged?.[metadataField]
  if (metadataField === 'commands') return { cached: true, value: { commands: cached ?? [] } }
  if (cached !== undefined) return { cached: true, value: cached }
  return { cached: false }
}

export async function preloadSessionMetadataOrLoad(
  host: GatewayHostContext,
  ctx: GatewayCallContext,
  metadataField?: MetadataField,
): Promise<{ cached: true; value: unknown } | { cached: false }> {
  const { sessionId } = ctx
  const preloadBackend = typeof ctx.call.params.backend === 'string'
    ? ctx.call.params.backend
    : (sessionId ? host.sessionBackends.get(sessionId) : undefined)
  if (preloadBackend === undefined || sessionId === undefined) return { cached: false }
  const strict = host.requiresCatalogCwd(preloadBackend)
  if (strict && metadataField !== 'commands') host.requireSessionOwner(ctx.connectionId, sessionId)
  const cwd = strict && metadataField !== 'commands' ? await host.catalogSessionCwd(preloadBackend, sessionId) : undefined
  ctx.assertCurrent()
  const acp = host.requireAcp(preloadBackend)
  const cachedResult = tryReadCachedSessionMetadata(host, preloadBackend, sessionId, acp, metadataField)
  if (cachedResult.cached) return cachedResult
  if (cwd !== undefined) {
    ctx.diagnosticScope.authorized = true
    await acp.call('session/load', { sessionId, cwd, mcpServers: [] }, ACP_HISTORY_LOAD_TIMEOUT_MS)
    ctx.assertCurrent()
  } else if (preloadBackend === 'cursor' && metadataField !== 'commands') {
    await preloadCursorSession(host, ctx, sessionId, acp)
  }
  return { cached: false }
}

async function preloadCursorSession(
  host: GatewayHostContext,
  ctx: GatewayCallContext,
  sessionId: string,
  acp: ReturnType<GatewayHostContext['requireAcp']>,
): Promise<void> {
  if (!host.sessionCwds.has(sessionId) && host.isNativeCatalogBackend('cursor')) {
    await host.refreshCatalogSessionsCoalesced('cursor').catch(() => undefined)
    ctx.assertCurrent()
  }
  const entry = host.sessionCwds.get(sessionId)
  if (entry?.backend === 'cursor') {
    host.requireSessionOwner(ctx.connectionId, sessionId)
    ctx.diagnosticScope.authorized = true
    await acp.call('session/load', { sessionId, cwd: entry.cwd, mcpServers: [] }, ACP_HISTORY_LOAD_TIMEOUT_MS)
    ctx.assertCurrent()
  }
}

export async function handleSessionModels(host: GatewayHostContext, ctx: GatewayCallContext): Promise<unknown> {
  const preloaded = await preloadSessionMetadataOrLoad(host, ctx, 'models')
  if (preloaded.cached) return preloaded.value
  const sessionBackend = ctx.sessionId !== undefined ? host.sessionBackends.get(ctx.sessionId) : undefined
  if (ctx.sessionId !== undefined) ctx.diagnosticScope.authorized = true
  const backend = typeof ctx.call.params.backend === 'string' ? ctx.call.params.backend : sessionBackend
  return sanitizeSessionResult(await host.requireAcp(backend).call(ctx.call.method, ctx.call.params))
}

export async function handleSessionModes(host: GatewayHostContext, ctx: GatewayCallContext): Promise<unknown> {
  const preloaded = await preloadSessionMetadataOrLoad(host, ctx, 'modes')
  if (preloaded.cached) return preloaded.value
  const backend = typeof ctx.call.params.backend === 'string'
    ? ctx.call.params.backend
    : host.sessionBackends.get(ctx.sessionId!) ?? host.defaultBackend()
  ctx.diagnosticScope.authorized = true
  return host.requireAcp(backend).call(ctx.call.method, { sessionId: ctx.sessionId })
}

export async function handleSessionCommands(host: GatewayHostContext, ctx: GatewayCallContext): Promise<unknown> {
  const preloaded = await preloadSessionMetadataOrLoad(host, ctx, 'commands')
  if (preloaded.cached) return preloaded.value
  const backend = typeof ctx.call.params.backend === 'string'
    ? ctx.call.params.backend
    : host.sessionBackends.get(ctx.sessionId!) ?? host.defaultBackend()
  ctx.diagnosticScope.authorized = true
  return host.requireAcp(backend).call(ctx.call.method, { sessionId: ctx.sessionId })
}

export async function handleSelectModel(host: GatewayHostContext, ctx: GatewayCallContext): Promise<unknown> {
  await preloadSessionMetadataOrLoad(host, ctx)
  const sessionId = ctx.sessionId!
  if (host.promptsInProgress.has(sessionId)) {
    throw new RpcError('PROMPT_IN_PROGRESS', 'Stop the ACP reply before changing its model.')
  }
  const session = host.sessionCwds.get(sessionId)
  if (!session || session.backend !== ctx.call.params.backend) {
    throw new RpcError('ACP_WORKSPACE_UNAVAILABLE', 'The ACP session has no trusted workspace.')
  }
  // Resume straight into the target model. Loading the old model first
  // starts a second CLI process that would immediately be discarded.
  ctx.diagnosticScope.authorized = true
  const result = await host.requireAcp(session.backend).call(ctx.call.method, { ...ctx.call.params, cwd: session.cwd })
  ctx.assertCurrent()
  host.sessionBackends.set(sessionId, session.backend)
  host.invalidateSessionHistory(sessionId)
  return sanitizeSessionResult(result)
}

export async function handleSetMode(host: GatewayHostContext, ctx: GatewayCallContext): Promise<unknown> {
  await preloadSessionMetadataOrLoad(host, ctx)
  const sessionId = ctx.sessionId!
  if (host.promptsInProgress.has(sessionId)) {
    throw new RpcError('PROMPT_IN_PROGRESS', 'Stop the ACP reply before changing its mode.')
  }
  const backend = typeof ctx.call.params.backend === 'string'
    ? ctx.call.params.backend
    : host.sessionBackends.get(sessionId) ?? host.defaultBackend()
  const acp = host.requireAcp(backend)
  ctx.diagnosticScope.authorized = true
  const result = await acp.call('session/set_mode', { sessionId, modeId: ctx.call.params.modeId })
  ctx.assertCurrent()
  const token = acp.sessionLoadToken?.(sessionId)
  const preset = host.sessionPermissions.get(sessionId)
  if (token && preset) host.appliedPermissionPresets.set(token, preset)
  host.invalidateSessionHistory(sessionId)
  return sanitizeSessionResult(result)
}

function assertForkSupported(
  backend: string,
  acp: ReturnType<GatewayHostContext['requireAcp']>,
  messageId: string | undefined,
): void {
  const caps = acp.capabilities?.()
  if (!caps?.sessionCapabilities?.fork) {
    throw new RpcError('METHOD_NOT_ALLOWED', `The ${backend} ACP backend does not support session fork.`)
  }
  if (messageId !== undefined && (backend !== 'antigravity' || !(caps.sessionCapabilities?.resume === true || caps.antigravity !== undefined))) {
    throw new RpcError('METHOD_NOT_ALLOWED', 'Per-message session fork is not supported by this ACP backend.')
  }
}

export async function handleSessionFork(host: GatewayHostContext, ctx: GatewayCallContext): Promise<unknown> {
  const sessionId = ctx.sessionId!
  if (host.promptsInProgress.has(sessionId)) {
    throw new RpcError('PROMPT_IN_PROGRESS', 'Stop the ACP reply before forking the session.')
  }
  const backend = typeof ctx.call.params.backend === 'string'
    ? ctx.call.params.backend
    : host.sessionBackends.get(sessionId) ?? host.defaultBackend()
  const acp = host.requireAcp(backend)
  const messageId = typeof ctx.call.params.messageId === 'string' ? ctx.call.params.messageId.trim() : undefined
  assertForkSupported(backend, acp, messageId)
  if (!host.sessionCwds.has(sessionId)) {
    await ensureSessionCwdForTarget(host, backend, sessionId, ctx.assertCurrent)
  }
  const session = host.sessionCwds.get(sessionId)
  ctx.diagnosticScope.authorized = true
  if (session?.backend === backend && acp.isSessionLoaded?.(sessionId) === false) {
    await acp.call('session/load', { sessionId, cwd: session.cwd, mcpServers: [] }, ACP_HISTORY_LOAD_TIMEOUT_MS)
    ctx.assertCurrent()
  }
  const result = await acp.call('session/fork', {
    sessionId,
    ...(session ? { cwd: session.cwd } : {}),
    ...(messageId !== undefined ? { _meta: { jetbrains: { air: { fork: { messageId } } } } } : {}),
  })
  ctx.assertCurrent()
  const forkedId = readSessionId(result)
  if (forkedId !== undefined) {
    host.sessionOwners.set(forkedId, ctx.connectionId)
    host.sessionBackends.set(forkedId, backend)
    if (session) host.sessionCwds.set(forkedId, { backend, cwd: session.cwd })
    if (isRecord(result)) host.rememberSessionTitle(forkedId, result.title, { backend })
  }
  return sanitizeSessionResult(result)
}

export async function syncPermissionModeIfCompatible(
  host: GatewayHostContext,
  backend: string,
  sessionId: string,
  preset: 'workspace-write' | 'danger-full-access',
): Promise<void> {
  const client = host.backendInstances.get(backend)?.client
  if (!client) return
  const modes = await client.call('dsh/sessionModes', { sessionId }).catch(() => undefined)
  if (!isRecord(modes) || !Array.isArray(modes.availableModes)) return
  const current = typeof modes.currentModeId === 'string' ? modes.currentModeId : undefined
  if (current && !PERMISSION_MODES.has(current)) return
  const ids = modes.availableModes
    .filter((item): item is { id: string } => isRecord(item) && typeof item.id === 'string')
    .map(item => item.id)
  const target = preset === 'danger-full-access'
    ? DANGER_MODE_PRIORITY.find(id => ids.includes(id))
    : ids.find(id => id === 'default')
  if (target && target !== current) {
    const result = await client.call('session/set_mode', { sessionId, modeId: target })
    if (isRecord(result) && typeof result.currentModeId === 'string' && result.currentModeId !== target) {
      throw new RpcError('CURSOR_UPSTREAM_ERROR', 'The ACP backend did not apply the requested mode.')
    }
  }
}

async function loadSessionIfNeededForPermission(
  host: GatewayHostContext,
  backend: string | undefined,
  client: ReturnType<GatewayHostContext['requireAcp']> | undefined,
  sessionId: string,
  assertCurrent: () => void,
): Promise<void> {
  if (backend === undefined || client?.isSessionLoaded?.(sessionId) !== false) return
  const cwd = await host.catalogSessionCwd(backend, sessionId)
  assertCurrent()
  await client.call('session/load', { sessionId, cwd, mcpServers: [] }, ACP_HISTORY_LOAD_TIMEOUT_MS)
  assertCurrent()
}

export async function handleSelectPermission(host: GatewayHostContext, ctx: GatewayCallContext): Promise<unknown> {
  const sessionId = ctx.sessionId!
  host.requireSessionOwner(ctx.connectionId, sessionId)
  const preset = typeof ctx.call.params.preset === 'string' ? ctx.call.params.preset : undefined
  if (preset !== 'workspace-write' && preset !== 'danger-full-access') {
    throw new RpcError('INVALID_MESSAGE', 'Unknown permission preset.')
  }
  const backend = typeof ctx.call.params.backend === 'string' ? ctx.call.params.backend : host.sessionBackends.get(sessionId)
  const boundBackend = host.sessionBackends.get(sessionId)
  if (boundBackend !== undefined && boundBackend !== backend) {
    throw new RpcError('INVALID_MESSAGE', 'The ACP session backend does not match.')
  }
  const client = backend === undefined ? undefined : host.backendInstances.get(backend)?.client
  await loadSessionIfNeededForPermission(host, backend, client, sessionId, ctx.assertCurrent)
  // Revoke automatic decisions immediately. Never grant them before
  // a compatible native mode switch has succeeded.
  if (preset === 'workspace-write') host.sessionPermissions.set(sessionId, preset)
  const token = client?.sessionLoadToken?.(sessionId)
  if (token) host.appliedPermissionPresets.delete(token)
  try {
    if (preset === 'workspace-write') await host.workspaceStore.setSessionPermission(sessionId, preset)
    ctx.assertCurrent()
    if (backend) await syncPermissionModeIfCompatible(host, backend, sessionId, preset)
    ctx.assertCurrent()
    if (preset === 'danger-full-access') await host.workspaceStore.setSessionPermission(sessionId, preset)
    ctx.assertCurrent()
    host.sessionPermissions.set(sessionId, preset)
    if (token) host.appliedPermissionPresets.set(token, preset)
  } finally {
    host.invalidateSessionHistory(sessionId)
  }
  return { preset }
}

async function validatePromptRequest(host: GatewayHostContext, ctx: GatewayCallContext, sessionId: string): Promise<void> {
  const selected = host.sessionBackends.get(sessionId)
  const requested = typeof ctx.call.params.backend === 'string'
    ? ctx.call.params.backend
    : selected ?? host.defaultBackend()
  if (selected !== undefined && selected !== requested) {
    throw new RpcError('INVALID_MESSAGE', 'The ACP session backend does not match.')
  }
  const client = host.requireAcp(requested)
  const supportsImages = requested !== 'copilot' && (
    requested === 'antigravity'
    || requested === 'hermes'
    || requested === 'kimi'
    || client.capabilities?.()?.promptCapabilities?.image === true
  )
  if (Array.isArray(ctx.call.params.prompt) && ctx.call.params.prompt.some(part => isRecord(part) && part.type === 'image') && !supportsImages) {
    throw new RpcError('METHOD_NOT_ALLOWED', 'This ACP backend does not accept image prompts.')
  }
  const disallowedCommand = findDisallowedBackendPromptCommand(requested, ctx.call.params.prompt)
  if (disallowedCommand) {
    throw new RpcError('METHOD_NOT_ALLOWED', `The Copilot ACP slash command /${disallowedCommand} is disabled.`)
  }
  if (!host.sessionPermissions.has(sessionId)) {
    const persistedPreset = await host.workspaceStore.getSessionPermission(sessionId)
    ctx.assertCurrent()
    if (persistedPreset) host.sessionPermissions.set(sessionId, persistedPreset)
  }
  host.sessionBackends.set(sessionId, requested)
}

function shouldPreparePromptBeforeDispatch(
  host: GatewayHostContext,
  ctx: GatewayCallContext,
  sessionId: string,
  task: PromptTask,
  preparationBackend: string | undefined,
): preparationBackend is string {
  if (preparationBackend === undefined) return false
  const supportsRetention = task.client.sessionLoadToken !== undefined
  return ctx.scoped
    || host.requiresPrePromptLoad(preparationBackend)
    || task.client.isSessionLoaded?.(sessionId) === false
    || (supportsRetention && host.sessionPermissions.has(sessionId))
}

async function applyPersistedPermissionAfterLoad(
  host: GatewayHostContext,
  backend: string,
  sessionId: string,
  task: PromptTask,
  assertCurrent: () => void,
): Promise<void> {
  const preset = host.sessionPermissions.get(sessionId)
  const token = task.client.sessionLoadToken?.(sessionId)
  if (!token || (preset !== 'workspace-write' && preset !== 'danger-full-access')) return
  if (host.appliedPermissionPresets.get(token) === preset) return
  await syncPermissionModeIfCompatible(host, backend, sessionId, preset)
  assertCurrent()
  host.appliedPermissionPresets.set(token, preset)
}

export async function preparePromptBeforeDispatch(
  host: GatewayHostContext,
  ctx: GatewayCallContext,
  sessionId: string,
  backend: string,
  task: PromptTask,
): Promise<boolean> {
  const preparationBackend = host.sessionBackends.get(sessionId)
  if (!shouldPreparePromptBeforeDispatch(host, ctx, sessionId, task, preparationBackend)) return false
  const waiter = preparationBackend === 'opencode' ? new AbortController() : undefined
  const preparation = { cancelled: false, turnId: task.turnId, waiter }
  host.preparingPrompts.set(sessionId, preparation)
  try {
    const cwd = await raceCatalogWithAbort(host.catalogSessionCwd(preparationBackend, sessionId), waiter?.signal)
    if (preparation.cancelled) return true
    ctx.assertCurrent()
    ctx.diagnosticScope.authorized = true
    const load = task.client.call('session/load', { sessionId, cwd, mcpServers: ctx.hostMcpServers }, ACP_HISTORY_LOAD_TIMEOUT_MS)
    await raceCatalogWithAbort(load, waiter?.signal)
    ctx.assertCurrent()
    if (!preparation.cancelled) {
      await applyPersistedPermissionAfterLoad(host, backend, sessionId, task, ctx.assertCurrent)
    }
    if (preparation.cancelled) return true
    ctx.assertCurrent()
    return false
  } catch (error) {
    if (preparation.cancelled) return true
    if (host.promptsInProgress.get(sessionId) === task) host.promptsInProgress.delete(sessionId)
    throw error
  } finally {
    if (host.preparingPrompts.get(sessionId) === preparation) {
      host.preparingPrompts.delete(sessionId)
      if (preparation.cancelled && host.promptsInProgress.get(sessionId) === task) host.promptsInProgress.delete(sessionId)
    }
  }
}

function isPromptAbortedBeforeStart(host: GatewayHostContext, sessionId: string, task: PromptTask): boolean {
  return host.promptsInProgress.get(sessionId) !== task || host.cancelledSessions.has(sessionId) || host.closed
}

// session/prompt blocks until the upstream turn ends. Returning that RPC
// only after completion prevents some Client transports from delivering
// interleaved agent.acp.frame events (Android stays on "正在回复" with no
// thought/text). Accept immediately and finish via stream updates.
export async function handleSessionPrompt(host: GatewayHostContext, ctx: GatewayCallContext): Promise<unknown> {
  const sessionId = ctx.sessionId!
  await validatePromptRequest(host, ctx, sessionId)
  host.requireSessionOwner(ctx.connectionId, sessionId)
  if (host.promptsInProgress.has(sessionId)) {
    throw new RpcError('PROMPT_IN_PROGRESS', 'An ACP reply is already in progress.')
  }
  host.invalidateSessionHistory(sessionId)
  const backend = host.sessionBackends.get(sessionId) ?? host.defaultBackend()
  const { _meta: promptMeta, ...upstreamPromptParams } = ctx.call.params
  const clientRequestId = isRecord(promptMeta) && typeof promptMeta['openandroidintelligence/clientRequestId'] === 'string'
    ? promptMeta['openandroidintelligence/clientRequestId']
    : undefined
  const task: PromptTask = {
    backend,
    client: host.requireAcp(backend),
    turnId: randomUUID(),
    ...(clientRequestId !== undefined
      ? { origin: { connectionId: ctx.connectionId, peer: host.peers.get(ctx.connectionId), clientRequestId } }
      : {}),
  }
  host.promptsInProgress.set(sessionId, task)
  host.cancelledSessions.delete(sessionId)
  const cancelledDuringPrep = await preparePromptBeforeDispatch(host, ctx, sessionId, backend, task)
  if (cancelledDuringPrep) return { accepted: false, stopReason: 'cancelled' }
  const ownerPeer = host.peers.get(ctx.connectionId)
  if (ownerPeer !== undefined && !ownerPeer.hasStreamFor(sessionId)) {
    host.logger?.warn('Cursor prompt started without an open ACP stream', { sessionId: shortSessionId(sessionId) })
  }
  return dispatchPreparedPrompt(host, ctx, sessionId, backend, upstreamPromptParams, task)
}

async function dispatchPreparedPrompt(
  host: GatewayHostContext,
  ctx: GatewayCallContext,
  sessionId: string,
  backend: string,
  upstreamPromptParams: Record<string, unknown>,
  task: PromptTask,
): Promise<unknown> {
  let started = false
  let turnDiffStarted = false
  try {
    const persistedTitle = host.sessionTitleOverrides.has(sessionId)
      ? undefined
      : (await host.workspaceStore.getSessionTitles(backend)).get(sessionId)
    if (isPromptAbortedBeforeStart(host, sessionId, task)) return { accepted: false, stopReason: 'cancelled' }
    ctx.assertCurrent()
    if (persistedTitle !== undefined) {
      host.rememberSessionTitle(sessionId, persistedTitle, { backend, override: true })
    } else if (!host.sessionTitles.has(sessionId)) {
      const fallbackTitle = extractPromptFallbackTitle(upstreamPromptParams.prompt)
      if (fallbackTitle !== undefined) host.rememberSessionTitle(sessionId, fallbackTitle, { backend, fromPrompt: true })
    }
    turnDiffStarted = true
    await raceTurnStarting(host.turnDiff, `${backend}:${sessionId}`, task.turnId)
    if (isPromptAbortedBeforeStart(host, sessionId, task)) return { accepted: false, stopReason: 'cancelled' }
    ctx.assertCurrent()
    host.turnCatchUp.set(sessionId, [])
    if (backend === 'opencode') host.emptyOpencodeSessions.delete(sessionId)
    host.attention?.onSessionRunning(host.attentionSessionInfo(backend, sessionId))
    started = true
    void runPromptInBackground(host, sessionId, upstreamPromptParams, task)
    return { accepted: true, stopReason: 'in_progress', turnId: task.turnId }
  } finally {
    if (!started) {
      if (host.promptsInProgress.get(sessionId) === task) host.promptsInProgress.delete(sessionId)
      if (turnDiffStarted) host.turnDiff?.onTurnEnded(`${backend}:${sessionId}`, 'stopped', task.turnId)
    }
  }
}

export async function handleSessionCancel(host: GatewayHostContext, ctx: GatewayCallContext): Promise<unknown> {
  const sessionId = ctx.sessionId!
  host.invalidateSessionHistory(sessionId)
  host.cancelledSessions.add(sessionId)
  const cancelBackend = host.sessionBackends.get(sessionId)
  const preparation = host.preparingPrompts.get(sessionId)
  if (preparation) {
    // No turn exists upstream yet. Do not send a late cancel into a retry
    // sharing this load: cancel only this preparation identity.
    preparation.cancelled = true
    // Release the prompt reservation without cancelling another caller's shared load.
    preparation.waiter?.abort()
    host.preparingPrompts.delete(sessionId)
    host.promptsInProgress.delete(sessionId)
    if (cancelBackend !== undefined) {
      host.pendingCatalogRefresh.delete(cancelBackend)
      host.attention?.onSessionCancelled('acp', `${cancelBackend}:${sessionId}`, cancelBackend)
      host.turnDiff?.onTurnEnded(`${cancelBackend}:${sessionId}`, 'stopped', preparation.turnId)
    }
    return { stopReason: 'cancelled' }
  }
  const pending = [...host.approvals].filter(([, approval]) => approval.sessionId === sessionId && approval.backend === cancelBackend)
  for (const [handle, approval] of pending) {
    host.deleteApproval(handle)
    host.attention?.onInteractionResolved(acpApprovalItemId(approval.backend, handle))
  }
  if (pending.length > 0) host.scheduleApprovalExpiry()
  if (cancelBackend !== undefined) host.attention?.onSessionCancelled('acp', `${cancelBackend}:${sessionId}`, cancelBackend)
  // Send cancellation before rejecting approvals: rejecting a blocked tool first
  // can otherwise complete the turn as end_turn before upstream sees cancel.
  try {
    ctx.diagnosticScope.authorized = true
    return sanitizeSessionResult(await host.requireAcp(cancelBackend).call(ctx.call.method, { sessionId }))
  } finally {
    await Promise.all(pending.map(([, approval]) =>
      approval.client.respondError(approval.upstreamId, -32800, 'ACP session cancelled.').catch(() => undefined)))
  }
}

function extractPromptUsage(result: unknown): Record<string, number> | undefined {
  const primaryUsage = isRecord(result) ? sanitizeUsage(result.usage) : undefined
  const turnUsage = isRecord(result) && isRecord(result._meta) && isRecord(result._meta.antigravity)
    ? sanitizeUsage(result._meta.antigravity.turnUsage)
    : undefined
  return primaryUsage !== undefined || turnUsage !== undefined ? { ...turnUsage, ...primaryUsage } : undefined
}

export async function runPromptInBackground(
  host: GatewayHostContext,
  sessionId: string,
  params: unknown,
  task: PromptTask,
): Promise<void> {
  // A turn belongs to the session, not to the adapter that ran it: a retry may
  // replace the crashed client while the inbound queue drains.
  const accepted = () => !host.closed && host.promptsInProgress.get(sessionId) === task
  const current = () => accepted() && !host.pendingReconfiguration.has(task.backend)
    && host.backendInstances.get(task.backend)?.client === task.client
  const publicSessionId = `${task.backend}:${sessionId}`
  let turnDiffEnded = false
  const endTurnDiff = (outcome: WorkspaceGitTurnOutcome) => {
    if (turnDiffEnded) return
    turnDiffEnded = true
    host.turnDiff?.onTurnEnded(publicSessionId, outcome, task.turnId)
  }
  try {
    const result = await task.client.call('session/prompt', params)
    // Cursor emits final session/update lines before the JSON-RPC result.
    // Those notifications are queued on inboundChain; drain it before we
    // snapshot catch-up or the Client only sees an empty prompt_completed.
    await host.inboundChain
    if (!current()) {
      endTurnDiff('stopped')
      return
    }
    const stopReason = isRecord(result) && typeof result.stopReason === 'string' ? result.stopReason : 'end_turn'
    const usage = extractPromptUsage(result)
    const catchUp = takeTurnCatchUp(host.turnCatchUp, sessionId)
    host.logger.debug('ACP prompt finished', { sessionId: shortSessionId(sessionId), stopReason, catchUp: catchUp.length })
    await host.publishPromptTerminal(sessionId, task, {
      sessionUpdate: 'prompt_completed',
      stopReason,
      ...(usage ? { usage } : {}),
    }, catchUp)
    if (stopReason === 'cancelled' || host.cancelledSessions.has(sessionId)) {
      endTurnDiff('stopped')
      host.attention?.onSessionCancelled('acp', publicSessionId, task.backend)
    } else {
      endTurnDiff('completed')
      host.attention?.onSessionCompleted({ ...host.attentionSessionInfo(task.backend, sessionId), failed: false })
    }
  } catch (error) {
    if (!accepted()) {
      endTurnDiff('failed')
      return
    }
    host.logger?.warn('ACP session/prompt failed', { code: errorCode(error) })
    await host.inboundChain.catch(() => undefined)
    if (!accepted()) {
      endTurnDiff('failed')
      return
    }
    const catchUp = takeTurnCatchUp(host.turnCatchUp, sessionId)
    const upstreamError = readSessionUpstreamFailure(error)
    await host.publishPromptTerminal(sessionId, task, {
      sessionUpdate: 'prompt_failed',
      code: errorCode(error),
      ...(upstreamError ? { error: upstreamError } : {}),
    }, catchUp).catch(() => undefined)
    endTurnDiff('failed')
    host.attention?.onSessionCompleted({
      ...host.attentionSessionInfo(task.backend, sessionId),
      failed: true,
      summary: errorCode(error),
    })
  } finally {
    endTurnDiff('stopped')
    if (host.promptsInProgress.get(sessionId) === task) {
      host.promptsInProgress.delete(sessionId)
      host.invalidateSessionHistory(sessionId)
      // The Client has now been told how the turn ended, so a session whose
      // adapter died can be closed instead of waiting for a producer.
      if (!host.isSessionBackendReady(sessionId)) await host.failSessionStreams(sessionId)
    }
  }
}
