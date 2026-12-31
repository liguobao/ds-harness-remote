import type { AcpAuthDiagnostic } from '@ds-harness-remote/protocol'
import { acpApprovalItemId } from '../../attention-tracker.js'
import type { ResolvedAcpBackendConfig, ResolvedAcpConfig } from '../../config.js'
import { RpcError } from '../../safe-error.js'
import {
  isLegacyAntigravityStreamJsonArgs,
  supportsAntigravityNativeAcp,
} from '../adapters/antigravity-acp.js'
import { CursorAcpError, type CursorAcpLike } from '../adapters/cursor-process.js'
import { isAnyCommandResolvableAsync } from '../backend-installer.js'
import { computeBackendProbeFingerprint, isBinaryUnavailableCode } from '../backend-probe-cache.js'
import { isValidAcpBackendId } from '../method-policy.js'
import {
  CachedBinaryUnavailableError,
  CandidateStartupLogger,
  cursorBinaryCandidates,
  errorCode,
  parsePublicSessionId,
} from './helpers.js'
import {
  BACKEND_STABLE_MS,
  type BackendDiagnosticEntry,
  type BackendInstance,
  type GatewayHostContext,
  type PendingApproval,
} from './types.js'

function resolveBackendDiagnosticState(
  host: GatewayHostContext,
  backend: ResolvedAcpBackendConfig,
  ready: boolean,
): 'disabled' | 'ready' | 'unavailable' {
  if (!host.config.enabled || !backend.enabled) return 'disabled'
  return ready ? 'ready' : 'unavailable'
}

export function buildBackendDiagnostic(
  host: GatewayHostContext,
  backend: ResolvedAcpBackendConfig,
): BackendDiagnosticEntry {
  const inst = host.backendInstances.get(backend.id)
  const ready = host.config.enabled && backend.enabled
    && !host.pendingReconfiguration.has(backend.id)
    && inst?.client.isReady() === true
  const state = resolveBackendDiagnosticState(host, backend, ready)
  const clientDiag = inst?.client.diagnostics?.()
  const storedDiag = host.backendDiagnostics.get(backend.id)
  const errCode = ready ? undefined : (host.backendErrors.get(backend.id) ?? clientDiag?.errorCode ?? storedDiag?.errorCode)
  const auth: AcpAuthDiagnostic = ready
    ? (clientDiag ?? { authStatus: 'authenticated' })
    : (storedDiag ?? clientDiag ?? { authStatus: 'unknown' })
  return {
    state,
    ...(errCode ? { errorCode: errCode } : {}),
    auth,
    capabilities: (inst?.client.capabilities?.() ?? {}) as Record<string, unknown>,
  }
}

export function buildGatewayDiagnostics(host: GatewayHostContext): Record<string, BackendDiagnosticEntry> {
  const result: Record<string, BackendDiagnosticEntry> = {}
  for (const backend of host.config.backends) {
    if (backend.id === 'codex') continue
    result[backend.id] = buildBackendDiagnostic(host, backend)
  }
  return result
}

export function tryRecoverOnDemand(host: GatewayHostContext, options?: { bypassNegativeCache?: boolean }): void {
  if (host.closed || !host.config.enabled) return
  const bypassNegativeCache = options?.bypassNegativeCache === true
  if (!host.hasStarted && !bypassNegativeCache) return
  if (host.startPromise !== undefined) return
  const ready = new Set(host.availableBackends())
  const recoverable = host.enabledBackends().filter(id =>
    !host.pendingReconfiguration.has(id)
    && !ready.has(id)
    && !host.launching.has(id)
    && !host.restartTimers.has(id),
  )
  if (recoverable.length === 0) return
  const now = Date.now()
  if (!bypassNegativeCache && now - host.lastOnDemandRecoveryAt < host.onDemandCooldownMs) return
  host.lastOnDemandRecoveryAt = now
  void recoverBackendsOnDemand(host, recoverable, bypassNegativeCache)
}

export async function recoverBackendsOnDemand(
  host: GatewayHostContext,
  backends: readonly string[],
  bypassNegativeCache: boolean,
): Promise<void> {
  await Promise.allSettled(backends.map(id => launchSerialized(host, id, { bypassNegativeCache })))
  if (host.closed) return
  host.available = host.availableBackends().length > 0
  if (host.isAvailable()) {
    host.state = 'ready'
    if (host.pendingReconfiguration.size === 0) host.unavailableCode = undefined
  } else {
    syncIdleUnavailableState(host)
  }
}

export async function startOnce(host: GatewayHostContext): Promise<void> {
  host.hasStarted = true
  try {
    host.state = 'starting'
    await launchAcp(host)
  } catch (error) {
    if (host.closed) return
    host.available = false
    host.state = 'unavailable'
    host.unavailableCode = errorCode(error)
    await disposeAllInstances(host)
    if (error instanceof CachedBinaryUnavailableError) {
      host.logger.debug?.('ACP Remote domain unavailable (cached)', { code: host.unavailableCode })
    } else {
      host.logger.warn('ACP Remote domain unavailable', { code: host.unavailableCode })
    }
  }
}

export function computeChangedBackends(
  host: GatewayHostContext,
  previous: ResolvedAcpConfig,
  nextConfig: ResolvedAcpConfig,
): Set<string> {
  return new Set([
    ...host.pendingReconfiguration,
    ...previous.backends.filter(item => {
      const next = nextConfig.backends.find(candidate => candidate.id === item.id)
      return previous.enabled !== nextConfig.enabled || JSON.stringify(item) !== JSON.stringify(next)
    }).map(item => item.id),
    ...nextConfig.backends.filter(item => !previous.backends.some(prev => prev.id === item.id)).map(item => item.id),
  ])
}

async function drainChangedBackendSessionsAndApprovals(
  host: GatewayHostContext,
  changed: ReadonlySet<string>,
): Promise<RpcError | undefined> {
  const sessions = new Set<string>([
    ...[...host.sessionBackends].filter(([, backend]) => changed.has(backend)).map(([id]) => id),
    ...[...host.sessionCwds].filter(([, session]) => changed.has(session.backend)).map(([id]) => id),
  ])
  if (sessions.size > 0) await Promise.all([...host.peers.values()].map(peer => peer.failStreams('failed', sessions)))
  for (const [id, session] of host.sessionCwds) if (changed.has(session.backend)) host.sessionCwds.delete(id)
  const terminalError = await host.workspaceState.dispose(sessionId => {
    const parsed = parsePublicSessionId(sessionId)
    return changed.has(parsed ? parsed.backend : 'cursor')
  }).then(() => undefined, () => new RpcError('TERMINAL_CLEANUP_FAILED', 'Some ACP terminal processes could not be stopped. Save the backend settings again to retry.'))
  for (const id of sessions) {
    host.sessionOwners.delete(id)
    host.promptsInProgress.delete(id)
    const preparation = host.preparingPrompts.get(id)
    if (preparation) preparation.cancelled = true
    host.preparingPrompts.delete(id)
    host.sessionBackends.delete(id)
    host.recentFrames.delete(id)
    host.bufferWarnState.delete(id)
    host.turnCatchUp.delete(id)
    host.sessionTitles.delete(id)
    host.sessionTitleOverrides.delete(id)
    host.emptyOpencodeSessions.delete(id)
    host.promptFallbackTitles.delete(id)
  }
  const removedApprovals: Array<[string, PendingApproval]> = []
  for (const [id, approval] of [...host.approvals.entries()]) {
    if (approval.backend !== undefined && changed.has(approval.backend)) {
      host.deleteApproval(id)
      host.attention?.onInteractionResolved(acpApprovalItemId(approval.backend, id))
      removedApprovals.push([id, approval])
    }
  }
  for (const id of changed) {
    host.pendingCatalogRefresh.delete(id)
    host.clearPagedHistoryCachePrefix(`${id}:`)
    host.detachedApprovalBudget.releasePrefix(`acp:${id}:`)
  }
  host.scheduleApprovalExpiry()
  for (const id of changed) host.attention?.onBackendCleared('acp', id)
  if (removedApprovals.length > 0) {
    await Promise.allSettled(removedApprovals.map(([, approval]) =>
      approval.client.respondError(approval.upstreamId, -32800, 'ACP backend reconfigured.')))
  }
  return terminalError
}

async function disposeChangedBackendInstances(
  host: GatewayHostContext,
  changed: ReadonlySet<string>,
): Promise<PromiseSettledResult<void>[]> {
  return Promise.allSettled([...changed].map(async id => {
    const instance = host.backendInstances.get(id)
    if (instance === undefined) return
    await disposeInstance(instance)
    if (host.backendInstances.get(id) === instance) host.backendInstances.delete(id)
  }))
}

function schedulePostReconfigureRestarts(host: GatewayHostContext): void {
  // A backend that did not come back is retried like any other failure, so a
  // settings change elsewhere cannot leave it parked, unless its binary is absent.
  for (const id of host.enabledBackends()) {
    if (!host.availableBackends().includes(id) && !isBinaryUnavailableCode(host.backendErrors.get(id))) {
      scheduleBackendRestart(host, id)
    }
  }
}

async function stopInFlightLaunches(
  host: GatewayHostContext,
  changed: ReadonlySet<string>,
): Promise<PromiseSettledResult<void>[]> {
  for (const id of changed) {
    host.pendingReconfiguration.add(id)
    host.backendDiagnostics.delete(id)
    host.backendErrors.delete(id)
  }
  const stopping = await Promise.allSettled(
    [...host.startingClients].filter(([, backend]) => changed.has(backend.id)).map(([client]) => client.close()),
  )
  await host.startPromise?.catch(() => undefined)
  const inFlightLaunching = [...changed]
    .map(id => host.launching.get(id)?.promise)
    .filter((task): task is Promise<void> => task !== undefined)
  if (inFlightLaunching.length > 0) await Promise.allSettled(inFlightLaunching)
  return stopping
}

export async function reconfigureGateway(host: GatewayHostContext, config: ResolvedAcpConfig): Promise<void> {
  if (host.closed) throw new RpcError('CURSOR_CLOSED', 'The ACP Remote domain is closed.')
  const previous = host.config
  const implemented = (value: ResolvedAcpConfig) => ({
    enabled: value.enabled,
    backends: value.backends.filter(item => item.id !== 'codex' && isValidAcpBackendId(item.id)),
  })
  host.config = config
  if (JSON.stringify(implemented(previous)) === JSON.stringify(implemented(config)) && host.pendingReconfiguration.size === 0) return
  clearBackendRestarts(host)
  const changed = computeChangedBackends(host, previous, config)
  const stopping = await stopInFlightLaunches(host, changed)
  const terminalError = await drainChangedBackendSessionsAndApprovals(host, changed)
  // A terminal cleanup failure must not prevent stopping any changed backend.
  // Keep failed backend instances fenced from RPC/startup until a later retry.
  const processes = await disposeChangedBackendInstances(host, changed)
  host.available = host.availableBackends().length > 0
  const cleanupFailed = terminalError !== undefined || [...stopping, ...processes].some(result => result.status === 'rejected')
  host.state = host.available ? 'ready' : cleanupFailed && host.enabledBackends().length > 0 ? 'unavailable' : 'disabled'
  host.unavailableCode = terminalError?.code ?? (cleanupFailed ? 'ACP_RECONFIGURE_FAILED' : undefined)
  if (terminalError) throw terminalError
  if (cleanupFailed) {
    throw new RpcError('ACP_RECONFIGURE_FAILED', 'Some ACP backend processes could not be stopped. Save the backend settings again to retry.')
  }
  for (const id of changed) host.pendingReconfiguration.delete(id)
  await Promise.all([...changed].map(id => host.probeCache?.clear(id)))
  if (host.closed) return
  await host.start()
  if (host.closed) return
  schedulePostReconfigureRestarts(host)
}

export async function closeGateway(host: GatewayHostContext): Promise<void> {
  if (host.closed) return
  host.closed = true
  clearBackendRestarts(host)
  if (host.approvalExpiryTimer !== undefined) {
    clearTimeout(host.approvalExpiryTimer)
    host.approvalExpiryTimer = undefined
  }
  // Synchronously drain & clear all pending approvals BEFORE any await,
  // then reject upstream JSON-RPC requests cleanly before closing adapters.
  const pendingOnClose = [...host.approvals.entries()]
  host.approvals.clear()
  host.detachedApprovalBudget.releasePrefix('acp:')
  host.attention?.onBackendCleared('acp')
  if (pendingOnClose.length > 0) {
    await Promise.allSettled(pendingOnClose.map(([, approval]) =>
      approval.client.respondError(approval.upstreamId, -32800, 'ACP gateway closed.')))
  }
  for (const peer of host.peers.values()) await peer.closeAll()
  host.peers.clear()
  host.sessionCwds.clear()
  host.sessionTitles.clear()
  host.sessionTitleOverrides.clear()
  host.emptyOpencodeSessions.clear()
  host.promptFallbackTitles.clear()
  host.pendingCatalogRefresh.clear()
  host.pagedHistoryCache.clear()
  host.pagedHistoryCacheBytes = 0
  const terminals = host.workspaceState.dispose().then(
    () => undefined,
    () => new RpcError('TERMINAL_CLEANUP_FAILED', 'Some ACP terminal processes could not be stopped.'),
  )
  host.sessionOwners.clear()
  host.sessionBackends.clear()
  host.recentFrames.clear()
  host.bufferWarnState.clear()
  host.lastBufferGlobalPruneAt = 0
  host.turnCatchUp.clear()
  host.promptsInProgress.clear()
  for (const preparation of host.preparingPrompts.values()) preparation.cancelled = true
  host.preparingPrompts.clear()
  const processes = await Promise.allSettled([...host.startingClients.keys()].map(client => client.close()).concat(disposeAllInstances(host)))
  const terminalError = await terminals
  if (!terminalError) host.terminalOwners.clear()
  host.available = false
  host.state = 'disabled'
  if (terminalError) throw terminalError
  if (processes.some(result => result.status === 'rejected')) {
    throw new RpcError('ACP_SHUTDOWN_FAILED', 'Some ACP backend processes could not be stopped.')
  }
}

export async function launchAcp(host: GatewayHostContext, options?: { bypassNegativeCache?: boolean }): Promise<void> {
  const candidates = host.config.backends.filter(item => !host.pendingReconfiguration.has(item.id) && host.enabledBackends().includes(item.id))
  const results = await Promise.allSettled(candidates.map(async candidate => {
    await launchSerialized(host, candidate.id, options)
  }))
  if (host.closed) return
  if (host.enabledBackends().length === 0) {
    host.state = 'disabled'
    return
  }
  if (host.isAvailable()) {
    host.state = 'ready'
    if (host.pendingReconfiguration.size === 0) host.unavailableCode = undefined
    return
  }
  const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
  const freshFailure = failures.find(reason => !(reason instanceof CachedBinaryUnavailableError))
  throw freshFailure ?? failures[0] ?? new CursorAcpError('CURSOR_BINARY_UNAVAILABLE', 'No ACP backend is available.')
}

/**
 * Launch one backend at most once at a time. A retry and a `start()` (from a
 * reconfigure or a later failure) can target the same missing backend; without
 * this both would capture the same previous instance and leak a replacement.
 */
export function launchSerialized(
  host: GatewayHostContext,
  id: string,
  options?: { bypassNegativeCache?: boolean },
): Promise<void> {
  const candidate = host.config.backends.find(item => item.id === id)
  if (candidate === undefined || !host.enabledBackends().includes(id) || host.pendingReconfiguration.has(id)) return Promise.resolve()
  if (host.backendInstances.get(id)?.client.isReady()) return Promise.resolve()
  const configKey = JSON.stringify(candidate)
  const inFlight = host.launching.get(id)
  if (inFlight !== undefined) {
    if (inFlight.configKey === configKey && !options?.bypassNegativeCache) return inFlight.promise
    return inFlight.promise.catch(() => undefined).then(() => launchSerialized(host, id, options))
  }
  let entry!: { configKey: string; promise: Promise<void> }
  const promise = launchCandidateBinaries(host, candidate, options).finally(() => {
    if (host.launching.get(id) === entry) host.launching.delete(id)
  })
  entry = { configKey, promise }
  host.launching.set(id, entry)
  return promise
}

function backendCurrent(host: GatewayHostContext, backend: ResolvedAcpBackendConfig): boolean {
  return host.config.enabled && backend.enabled && !host.pendingReconfiguration.has(backend.id)
    && JSON.stringify(host.config.backends.find(item => item.id === backend.id)) === JSON.stringify(backend)
}

async function checkNegativeProbeCache(
  host: GatewayHostContext,
  candidate: ResolvedAcpBackendConfig,
  fingerprint: string,
): Promise<'skip' | 'proceed'> {
  if (host.probeCache === undefined) return 'proceed'
  const cached = await host.probeCache.getNegative(candidate.id, fingerprint)
  if (host.closed || !backendCurrent(host, candidate)) return 'skip'
  if (cached === undefined) return 'proceed'
  // The fingerprint cannot observe a binary installed into a directory
  // that was already on PATH, so revalidate resolvability before
  // trusting the cached failure for the rest of its TTL. The actual
  // spawn below remains authoritative if this check passes wrongly.
  const resolvable = await isAnyCommandResolvableAsync(cursorBinaryCandidates(candidate.command), { cwd: candidate.cwd })
  if (host.closed || !backendCurrent(host, candidate)) return 'skip'
  if (!resolvable) {
    host.backendErrors.set(candidate.id, cached.code)
    host.logger.debug?.('ACP backend startup skipped due to cached binary unavailability', {
      id: candidate.id,
      code: cached.code,
    })
    throw new CachedBinaryUnavailableError(cached.code, `${candidate.id} binary unavailable (cached).`)
  }
  await host.probeCache.clear(candidate.id)
  return host.closed || !backendCurrent(host, candidate) ? 'skip' : 'proceed'
}

export async function launchCandidateBinaries(
  host: GatewayHostContext,
  candidate: ResolvedAcpBackendConfig,
  options?: { bypassNegativeCache?: boolean },
): Promise<void> {
  const fingerprint = computeBackendProbeFingerprint({
    command: candidate.command,
    args: candidate.args,
    cwd: candidate.cwd,
  })
  if (!options?.bypassNegativeCache) {
    const decision = await checkNegativeProbeCache(host, candidate, fingerprint)
    if (decision === 'skip') return
  }
  let lastError: unknown
  // A failed candidate (commonly a missing preferred binary path that a later
  // candidate resolves) must stay silent: launchBackendCandidate buffers that
  // attempt's logs and discards them on failure, so only a backend that
  // actually starts logs. If every candidate fails, report it once here.
  for (const binary of cursorBinaryCandidates(candidate.command)) {
    if (host.closed || !backendCurrent(host, candidate)) return
    try {
      await host.launchBackendCandidate(candidate, binary)
      await host.probeCache?.clear(candidate.id)
      return
    } catch (error) {
      lastError = error
      host.logger.debug?.('ACP candidate failed', { id: candidate.id, code: errorCode(error) })
    }
  }
  if (!host.closed && backendCurrent(host, candidate)) {
    try {
      host.logger.warn('ACP backend startup failed', { id: candidate.id, code: errorCode(lastError) })
    } catch { /* a logging failure must never mask the launch failure */ }
    const code = errorCode(lastError)
    if (isBinaryUnavailableCode(code)) {
      await host.probeCache?.recordNegative(candidate.id, fingerprint, code)
    } else {
      await host.probeCache?.clear(candidate.id)
    }
  }
  throw lastError
}

async function resolveEffectiveAntigravityBackend(
  host: GatewayHostContext,
  backend: ResolvedAcpBackendConfig,
  binary: string,
): Promise<ResolvedAcpBackendConfig | undefined> {
  if (host.customCreateAcp || backend.id !== 'antigravity') return backend
  const hasLegacyArgs = isLegacyAntigravityStreamJsonArgs(backend.args)
  const isDefaultNativeArgs = backend.args.length === 1 && backend.args[0] === 'acp'
  if (!hasLegacyArgs && !isDefaultNativeArgs) return backend
  const supportsNative = await supportsAntigravityNativeAcp(binary)
  if (host.closed || !backendCurrent(host, backend)) return undefined
  if (hasLegacyArgs && supportsNative) return { ...backend, args: ['acp'] }
  if (isDefaultNativeArgs && !supportsNative) {
    return { ...backend, args: ['--input-format', 'stream-json', '--output-format', 'stream-json'] }
  }
  return backend
}

async function startAndTrackClient(
  host: GatewayHostContext,
  backend: ResolvedAcpBackendConfig,
  effectiveBackend: ResolvedAcpBackendConfig,
  binary: string,
  startupLogger: CandidateStartupLogger,
): Promise<CursorAcpLike | undefined> {
  const id = backend.id
  const acp = host.createAcp(binary, startupLogger.logger, effectiveBackend)
  host.startingClients.set(acp, backend)
  try {
    await acp.start()
    if (host.closed || !backendCurrent(host, backend)) {
      startupLogger.discard()
      await acp.close()
      return undefined
    }
    const diag = acp.diagnostics?.()
    if (diag) host.backendDiagnostics.set(id, diag)
    else host.backendDiagnostics.delete(id)
    host.backendErrors.delete(id)
    return acp
  } catch (error) {
    startupLogger.discard()
    if (backendCurrent(host, backend)) {
      const diag = (error instanceof CursorAcpError ? error.authDiagnostic : undefined) ?? acp.diagnostics?.()
      if (diag) host.backendDiagnostics.set(id, diag)
      host.backendErrors.set(id, errorCode(error))
    }
    await acp.close()
    throw error
  } finally {
    host.startingClients.delete(acp)
  }
}

async function attachStartedBackendInstance(
  host: GatewayHostContext,
  backend: ResolvedAcpBackendConfig,
  acp: CursorAcpLike,
  startupLogger: CandidateStartupLogger,
): Promise<void> {
  const id = backend.id
  const unsubscribeInbound = acp.onInbound(message => {
    host.inboundChain = host.inboundChain
      .then(() => host.backendInstances.get(id)?.client === acp ? host.handleInbound(id, message) : undefined)
      .catch(error => {
        host.logger.warn('ACP inbound fanout failed', { id, code: errorCode(error) })
      })
  })
  const unsubscribeUnavailable = acp.onUnavailable(code => { void handleUnavailable(host, id, code) })
  const prev = host.backendInstances.get(id)
  if (prev !== undefined) await disposeInstance(prev)
  if (host.closed || !backendCurrent(host, backend)) {
    unsubscribeInbound()
    unsubscribeUnavailable()
    await acp.close()
    return
  }
  host.available = true
  host.backendInstances.set(id, {
    id,
    client: acp,
    unsubscribeInbound,
    unsubscribeUnavailable,
    startedAt: Date.now(),
  })
  startupLogger.release()
}

export async function launchBackendCandidate(
  host: GatewayHostContext,
  backend: ResolvedAcpBackendConfig,
  binary: string,
): Promise<void> {
  const effectiveBackend = await resolveEffectiveAntigravityBackend(host, backend, binary)
  if (effectiveBackend === undefined) return
  const startupLogger = new CandidateStartupLogger(host.logger)
  const acp = await startAndTrackClient(host, backend, effectiveBackend, binary, startupLogger)
  if (acp === undefined) return
  await attachStartedBackendInstance(host, backend, acp, startupLogger)
}

export async function handleUnavailable(host: GatewayHostContext, backend: string, code: string): Promise<void> {
  if (host.closed) return
  // Synchronously drain pending approvals for the failed backend before any await.
  const failedApprovals: Array<[string, PendingApproval]> = []
  for (const [handle, approval] of [...host.approvals.entries()]) {
    if (approval.backend !== backend) continue
    host.deleteApproval(handle)
    host.attention?.onInteractionResolved(acpApprovalItemId(approval.backend, handle))
    failedApprovals.push([handle, approval])
  }
  host.detachedApprovalBudget.releasePrefix(`acp:${backend}:`)
  if (failedApprovals.length > 0) host.scheduleApprovalExpiry()
  host.attention?.onBackendCleared('acp', backend)
  for (const [, approval] of failedApprovals) {
    void approval.client.respondError(approval.upstreamId, -32800, 'ACP backend unavailable.').catch(() => undefined)
  }
  // Scope and close the failed backend's streams before any await: a restart can
  // install a replacement adapter while this handler is suspended, and its own
  // streams must not be failed by the previous generation.
  const sessions = new Set<string>()
  for (const [sessionId, ownerBackend] of host.sessionBackends) {
    // A session with a running turn keeps its stream: closing it now would make a
    // connected Client stop listening before the turn reports how it ended.
    if (ownerBackend === backend && !host.promptsInProgress.has(sessionId)) sessions.add(sessionId)
  }
  const failures = sessions.size === 0
    ? Promise.resolve()
    : Promise.all([...host.peers.values()].map(peer => peer.failStreams('failed', sessions)))
  // The instance entry stays in place: a prompt already running against it
  // publishes its terminal failure only while `current()` still matches. It is
  // not ready, so `launchAcp` replaces it on the next start.
  host.pendingCatalogRefresh.delete(backend)
  host.clearPagedHistoryCachePrefix(`${backend}:`)
  const instance = host.backendInstances.get(backend)
  if (instance !== undefined) await disposeInstance(instance).catch(() => undefined)
  // A crash after real uptime is a new episode; one shortly after launch keeps
  // its budget so a permanently broken adapter cannot retry forever.
  if (instance !== undefined && Date.now() - instance.startedAt >= BACKEND_STABLE_MS) {
    host.restartAttempts.delete(backend)
  }
  await failures
  if (host.closed) return
  host.available = host.availableBackends().length > 0
  if (host.available) {
    // Another adapter still answers; surface the loss and retry this one later
    // instead of reporting the whole Remote domain as down.
    host.state = 'ready'
    host.logger.warn('ACP backend unavailable; other backends remain ready', { id: backend, code })
  } else {
    host.state = 'restarting'
    host.unavailableCode = code
  }
  scheduleBackendRestart(host, backend)
}

// Retries are tracked per backend so one failing adapter cannot consume, or be
// reset by, another adapter's attempts.
export function scheduleBackendRestart(host: GatewayHostContext, backend: string): void {
  if (host.closed) return
  if (!host.config.enabled || !host.enabledBackends().includes(backend)) {
    syncIdleUnavailableState(host)
    return
  }
  if (host.pendingReconfiguration.has(backend) || host.restartTimers.has(backend)) return
  const attempt = host.restartAttempts.get(backend) ?? 0
  if (attempt >= host.restartDelaysMs.length) {
    host.logger.warn('ACP backend restart attempts exhausted', { id: backend })
    syncIdleUnavailableState(host)
    return
  }
  host.restartAttempts.set(backend, attempt + 1)
  const timer = setTimeout(() => {
    host.restartTimers.delete(backend)
    void restartBackend(host, backend)
  }, host.restartDelaysMs[attempt]!)
  timer.unref?.()
  host.restartTimers.set(backend, timer)
}

export function syncIdleUnavailableState(host: GatewayHostContext): void {
  if (host.closed || host.pendingReconfiguration.size > 0 || host.isAvailable()) return
  if (host.restartTimers.size > 0 || host.launching.size > 0) return
  host.state = host.config.enabled && host.enabledBackends().length > 0 ? 'unavailable' : 'disabled'
}

export async function restartBackend(host: GatewayHostContext, backend: string): Promise<void> {
  if (host.closed) return
  let failedCode: string | undefined
  try {
    await launchSerialized(host, backend)
    if (!host.closed && host.pendingReconfiguration.size === 0 && host.isAvailable()) host.state = 'ready'
  } catch (error) {
    failedCode = errorCode(error)
    host.logger.warn('ACP backend restart failed', { id: backend, code: failedCode })
    if (!host.isAvailable()) host.unavailableCode ??= failedCode
  }
  if (host.closed || host.availableBackends().includes(backend)) return
  if (isBinaryUnavailableCode(failedCode)) {
    syncIdleUnavailableState(host)
    return
  }
  scheduleBackendRestart(host, backend)
}

export function clearBackendRestarts(host: GatewayHostContext): void {
  for (const timer of host.restartTimers.values()) clearTimeout(timer)
  host.restartTimers.clear()
  host.restartAttempts.clear()
}

export async function disposeInstance(inst: Pick<BackendInstance, 'client' | 'unsubscribeInbound' | 'unsubscribeUnavailable'>): Promise<void> {
  inst.unsubscribeInbound()
  inst.unsubscribeUnavailable()
  await inst.client.close()
}

export async function disposeAllInstances(host: GatewayHostContext): Promise<void> {
  for (const inst of host.backendInstances.values()) {
    await disposeInstance(inst)
  }
  host.backendInstances.clear()
}
