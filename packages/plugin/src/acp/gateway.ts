import type { AcpAuthDiagnostic } from '@ds-harness-remote/protocol'
import { basename } from 'node:path'
import { type AttentionBackendObserver } from '../attention-tracker.js'
import {
  clampDetachedApprovalGraceSec,
  DEFAULT_DETACHED_APPROVAL_GRACE_SEC,
  type ResolvedAcpBackendConfig,
  type ResolvedAcpConfig,
} from '../config.js'
import type { PeerConnectionContext } from '../connection-controller.js'
import { DetachedApprovalBudget } from '../detached-approval-budget.js'
import type { SafeLogger } from '../logging.js'
import { RpcError } from '../safe-error.js'
import { TerminalPolicy } from '../terminal-policy.js'
import { WorkspaceBridge, WorkspaceBridgeState, type RemoteTerminalSpawner } from '../workspace-bridge.js'
import type { TurnDiffLifecycleObserver } from '../workspace-turn-diff.js'
import {
  AntigravityNativeAcpClient,
  isLegacyAntigravityStreamJsonArgs,
} from './adapters/antigravity-acp.js'
import { AntigravityAcpClient } from './adapters/antigravity-process.js'
import { ClaudeAcpClient } from './adapters/claude-process.js'
import { CopilotAcpClient } from './adapters/copilot-process.js'
import type { CursorAcpInbound, CursorAcpLike } from './adapters/cursor-process.js'
import { HermesAcpClient } from './adapters/hermes-process.js'
import { IsolatedAcpClient } from './adapters/isolated-process.js'
import { KimiAcpClient } from './adapters/kimi-process.js'
import { OpencodeAcpClient } from './adapters/opencode-process.js'
import { PiAcpClient } from './adapters/pi-process.js'
import type { BackendProbeCache } from './backend-probe-cache.js'
import {
  catalogSessionCwd,
  clearPagedHistoryCachePrefix,
  getPagedHistoryCache,
  invalidateSessionHistory,
  refreshCatalogSessionsCoalesced,
  resolveHistoryTarget,
} from './gateway/catalog-history-handlers.js'
import {
  cursorBinaryCandidates,
  mapAcpError,
  normalizeSessionTitle,
  parseCallEnvelope,
  parsePublicSessionId,
} from './gateway/helpers.js'
import {
  deleteApproval,
  deliverPendingApprovals,
  detachPeerApprovals,
  handleInbound,
  handleRespond,
  pruneFrameBuffer,
  publishPromptTerminal,
  publishToSession,
  replayBufferedFrames,
  scheduleApprovalExpiry,
} from './gateway/inbound-approvals.js'
import {
  buildGatewayDiagnostics,
  closeGateway,
  launchBackendCandidate,
  reconfigureGateway,
  startOnce,
  tryRecoverOnDemand,
} from './gateway/lifecycle.js'
import { canExposeAcpUpstreamDiagnostic, dispatchGatewayRpc } from './gateway/rpc-router.js'
import {
  DEFAULT_RESTART_DELAYS_MS,
  MAX_SESSION_TITLE_ENTRIES,
  PINNED_SESSION_METHODS,
  STRICT_CATALOG_BACKENDS,
  type AcpFactory,
  type AttentionSessionInfo,
  type BackendDiagnosticEntry,
  type BackendInstance,
  type BufferedAcpFrame,
  type BufferedAcpFrameOrigin,
  type CatalogSessionItem,
  type GatewayHostContext,
  type GatewayState,
  type GatewayStatus,
  type PagedHistoryCacheEntry,
  type PendingApproval,
  type PendingHistoryRead,
  type PreparingPrompt,
  type PromptTask,
} from './gateway/types.js'
import {
  requireAllowedWorkspaceDirectory,
  requireExistingDirectory,
  resolveAuthorizedSessionCwd,
  resolveSessionWorkspaceForHost,
} from './gateway/workspace-handlers.js'
import {
  isSessionMutation,
  isValidAcpBackendId,
  parseAcpCall,
  sessionIdFromParams,
  type AllowedAcpMethod,
} from './method-policy.js'
import { AcpPeerBridge, type PublishAcpFrame } from './peer-bridge.js'
import { acpCwdWorkspaceId } from './virtual-catalog.js'
import { AcpWorkspaceStore } from './workspace-store.js'
import { AcpWorkspaceTools } from './workspace-tools.js'

export { cursorBinaryCandidates }

function createDefaultAcpClient(
  host: Pick<GatewayHostContext, 'promptsInProgress' | 'sessionOperations' | 'approvals' | 'peers'>,
  binary: string,
  targetLogger: SafeLogger,
  backend: ResolvedAcpBackendConfig,
): CursorAcpLike {
  const options = {
    args: backend.args,
    cwd: backend.cwd,
    isSessionPinned: (id: string) => host.promptsInProgress.get(id)?.backend === backend.id
      || host.sessionOperations.has(`${backend.id}:${id}`)
      || [...host.approvals.values()].some(approval => approval.backend === backend.id && approval.sessionId === id),
    hasOpenStream: (id: string) => [...host.peers.values()].some(peer => peer.hasStreamFor(id)),
  }
  if (backend.id === 'antigravity') {
    return isLegacyAntigravityStreamJsonArgs(backend.args)
      ? new AntigravityAcpClient(binary, targetLogger, undefined, { args: backend.args, cwd: backend.cwd })
      : new AntigravityNativeAcpClient(binary, targetLogger, undefined, options)
  }
  if (backend.id === 'claude') return new ClaudeAcpClient(binary, targetLogger, undefined, options)
  if (backend.id === 'hermes') return new HermesAcpClient(binary, targetLogger, undefined, options)
  if (backend.id === 'kimi') return new KimiAcpClient(binary, targetLogger, undefined, options)
  if (backend.id === 'copilot') return new CopilotAcpClient(binary, targetLogger, undefined, options)
  if (backend.id === 'pi') return new PiAcpClient(binary, targetLogger, options)
  if (backend.id === 'opencode') return new OpencodeAcpClient(binary, targetLogger, undefined, { args: backend.args, cwd: backend.cwd })
  if (backend.id === 'cursor') return new IsolatedAcpClient(binary, targetLogger, { ...options, backend: 'cursor' })
  return new ClaudeAcpClient(binary, targetLogger, undefined, options, backend.id)
}

/**
 * Host-side Agent ACP gateway (#65). Reuses the authenticated Remote channel and
 * delegates to independently configured Cursor/Antigravity adapters. Owns method policy,
 * session ownership, subscriptions, and permission handles per connection.
 */
export class AcpRemoteGateway {
  private readonly backendInstances = new Map<string, BackendInstance>()
  private readonly sessionCwds = new Map<string, { backend: string; cwd: string }>()
  private readonly workspaceState = new WorkspaceBridgeState(key => TerminalPolicy.releaseOwner(this.terminalOwners, key))
  private readonly terminalOwners = new Map<string, string>()
  private readonly workspaceTools = new Map<string, AcpWorkspaceTools>()
  private readonly peers = new Map<string, AcpPeerBridge>()
  private readonly sessionOwners = new Map<string, string>()
  private readonly sessionBackends = new Map<string, string>()
  private readonly sessionPermissions = new Map<string, string>()
  private readonly appliedPermissionPresets = new WeakMap<object, string>()
  private readonly sessionOperations = new Map<string, number>()
  private readonly approvals = new Map<string, PendingApproval>()
  private approvalExpiryTimer?: ReturnType<typeof setTimeout>
  private readonly restartAttempts = new Map<string, number>()
  private readonly restartTimers = new Map<string, NodeJS.Timeout>()
  private readonly launching = new Map<string, { configKey: string; promise: Promise<void> }>()
  private available = false
  private closed = false
  private state: GatewayState = 'disabled'
  private unavailableCode?: string
  /** Keep ACP → Client fanout ordered; concurrent publish races Noise sends. */
  private inboundChain: Promise<void> = Promise.resolve()
  /** Catch-up buffer for turns that finish while the Client is reconnecting. */
  private readonly recentFrames = new Map<string, BufferedAcpFrame[]>()
  private readonly unorderedFrameLists = new WeakSet<BufferedAcpFrame[]>()
  private readonly bufferWarnState = new Map<string, { at: number; suppressed: number }>()
  private lastBufferGlobalPruneAt = 0
  /** Per-prompt live updates; attached to prompt_completed when streaming was lossy. */
  private readonly promptsInProgress = new Map<string, PromptTask>()
  private readonly cancelledSessions = new Set<string>()
  /** Identity fences asynchronous Pi preparation from a later retry of the same session. */
  private readonly preparingPrompts = new Map<string, PreparingPrompt>()
  private readonly turnCatchUp = new Map<string, Array<{ method: string; params: unknown }>>()

  private startPromise?: Promise<void>
  private readonly startingClients = new Map<CursorAcpLike, ResolvedAcpBackendConfig>()
  /** Desired configuration is saved immediately; unfinished cleanup must remain retryable. */
  private readonly pendingReconfiguration = new Set<string>()
  private readonly archivingSessions = new Set<string>()
  private readonly opencodeOperations = new Map<string, number>()
  private historyEpoch = 0
  private minValidHistoryEpoch = 0
  private readonly historyInvalidatedAt = new Map<string, number>()
  private readonly pendingHistoryReads = new Map<string, PendingHistoryRead>()
  private readonly backendHistoryChains = new Map<string, Promise<void>>()
  private readonly pagedHistoryCache = new Map<string, PagedHistoryCacheEntry>()
  private pagedHistoryCacheBytes = 0
  private readonly backendDiagnostics = new Map<string, AcpAuthDiagnostic>()
  private readonly backendErrors = new Map<string, string>()
  private readonly sessionTitles = new Map<string, string>()
  // Only sessions created here can be known empty. A timestamp title alone
  // is never proof that an existing OpenCode conversation has no history.
  private readonly emptyOpencodeSessions = new Set<string>()
  private readonly sessionTitleOverrides = new Set<string>()
  private readonly promptFallbackTitles = new Set<string>()
  private readonly pendingCatalogRefresh = new Map<string, { client: CursorAcpLike; promise: Promise<CatalogSessionItem[]> }>()
  private readonly detachedApprovalGraceMs: number
  private readonly customCreateAcp: boolean
  private hasStarted = false
  private lastOnDemandRecoveryAt = 0
  private readonly onDemandCooldownMs = 30_000
  private readonly createAcp: AcpFactory
  private readonly hostContext: GatewayHostContext

  constructor(
    public config: ResolvedAcpConfig,
    private readonly logger: SafeLogger,
    createAcp?: AcpFactory,
    private readonly restartDelaysMs: readonly number[] = DEFAULT_RESTART_DELAYS_MS,
    private readonly terminalEnabled: () => boolean = () => false,
    private readonly terminalSpawner?: RemoteTerminalSpawner,
    private readonly workspaceStore: AcpWorkspaceStore = new AcpWorkspaceStore(),
    detachedApprovalGraceSec: number = DEFAULT_DETACHED_APPROVAL_GRACE_SEC,
    private readonly attention?: AttentionBackendObserver,
    private readonly detachedApprovalBudget: DetachedApprovalBudget = new DetachedApprovalBudget(),
    private readonly turnDiff?: TurnDiffLifecycleObserver,
    private readonly probeCache?: BackendProbeCache,
  ) {
    this.detachedApprovalGraceMs = clampDetachedApprovalGraceSec(detachedApprovalGraceSec) * 1_000
    this.customCreateAcp = createAcp !== undefined
    this.createAcp = createAcp ?? ((binary, targetLogger, backend) => createDefaultAcpClient(this.hostContext, binary, targetLogger, backend))
    this.hostContext = this.createHostContext()
  }

  private createHostContext(): GatewayHostContext {
    const self = this
    return {
      get config() { return self.config },
      set config(v) { self.config = v },
      get available() { return self.available },
      set available(v) { self.available = v },
      get closed() { return self.closed },
      set closed(v) { self.closed = v },
      get state() { return self.state },
      set state(v) { self.state = v },
      get unavailableCode() { return self.unavailableCode },
      set unavailableCode(v) { self.unavailableCode = v },
      get inboundChain() { return self.inboundChain },
      set inboundChain(v) { self.inboundChain = v },
      get startPromise() { return self.startPromise },
      set startPromise(v) { self.startPromise = v },
      get approvalExpiryTimer() { return self.approvalExpiryTimer },
      set approvalExpiryTimer(v) { self.approvalExpiryTimer = v },
      get lastBufferGlobalPruneAt() { return self.lastBufferGlobalPruneAt },
      set lastBufferGlobalPruneAt(v) { self.lastBufferGlobalPruneAt = v },
      get historyEpoch() { return self.historyEpoch },
      set historyEpoch(v) { self.historyEpoch = v },
      get minValidHistoryEpoch() { return self.minValidHistoryEpoch },
      set minValidHistoryEpoch(v) { self.minValidHistoryEpoch = v },
      get pagedHistoryCacheBytes() { return self.pagedHistoryCacheBytes },
      set pagedHistoryCacheBytes(v) { self.pagedHistoryCacheBytes = v },
      get hasStarted() { return self.hasStarted },
      set hasStarted(v) { self.hasStarted = v },
      get lastOnDemandRecoveryAt() { return self.lastOnDemandRecoveryAt },
      set lastOnDemandRecoveryAt(v) { self.lastOnDemandRecoveryAt = v },

      logger: self.logger,
      restartDelaysMs: self.restartDelaysMs,
      workspaceStore: self.workspaceStore,
      detachedApprovalGraceMs: self.detachedApprovalGraceMs,
      customCreateAcp: self.customCreateAcp,
      onDemandCooldownMs: self.onDemandCooldownMs,
      attention: self.attention,
      detachedApprovalBudget: self.detachedApprovalBudget,
      turnDiff: self.turnDiff,
      probeCache: self.probeCache,
      createAcp: self.createAcp,

      backendInstances: self.backendInstances,
      sessionCwds: self.sessionCwds,
      workspaceState: self.workspaceState,
      terminalOwners: self.terminalOwners,
      workspaceTools: self.workspaceTools,
      peers: self.peers,
      sessionOwners: self.sessionOwners,
      sessionBackends: self.sessionBackends,
      sessionPermissions: self.sessionPermissions,
      appliedPermissionPresets: self.appliedPermissionPresets,
      sessionOperations: self.sessionOperations,
      approvals: self.approvals,
      restartAttempts: self.restartAttempts,
      restartTimers: self.restartTimers,
      launching: self.launching,
      recentFrames: self.recentFrames,
      unorderedFrameLists: self.unorderedFrameLists,
      bufferWarnState: self.bufferWarnState,
      promptsInProgress: self.promptsInProgress,
      cancelledSessions: self.cancelledSessions,
      preparingPrompts: self.preparingPrompts,
      turnCatchUp: self.turnCatchUp,
      startingClients: self.startingClients,
      pendingReconfiguration: self.pendingReconfiguration,
      archivingSessions: self.archivingSessions,
      opencodeOperations: self.opencodeOperations,
      historyInvalidatedAt: self.historyInvalidatedAt,
      pendingHistoryReads: self.pendingHistoryReads,
      backendHistoryChains: self.backendHistoryChains,
      pagedHistoryCache: self.pagedHistoryCache,
      backendDiagnostics: self.backendDiagnostics,
      backendErrors: self.backendErrors,
      sessionTitles: self.sessionTitles,
      emptyOpencodeSessions: self.emptyOpencodeSessions,
      sessionTitleOverrides: self.sessionTitleOverrides,
      promptFallbackTitles: self.promptFallbackTitles,
      pendingCatalogRefresh: self.pendingCatalogRefresh,

      enabledBackends: () => self.enabledBackends(),
      availableBackends: () => self.availableBackends(),
      defaultBackend: () => self.defaultBackend(),
      isAvailable: () => self.isAvailable(),
      requireAcp: backend => self.requireAcp(backend),
      isNativeCatalogBackend: backend => self.isNativeCatalogBackend(backend),
      requiresCatalogCwd: backend => self.requiresCatalogCwd(backend),
      isPerSessionIsolatedBackend: backend => self.isPerSessionIsolatedBackend(backend),
      requiresPrePromptLoad: backend => self.requiresPrePromptLoad(backend),
      requireSessionAccess: (connId, sid, method) => self.requireSessionAccess(connId, sid, method),
      requireSessionOwner: (connId, sid) => self.requireSessionOwner(connId, sid),
      hasTurnInFlight: sid => self.hasTurnInFlight(sid),
      isSessionBackendReady: sid => self.isSessionBackendReady(sid),
      rememberSessionTitle: (sid, title, opts) => self.rememberSessionTitle(sid, title, opts),
      attentionSessionInfo: (backend, sid) => self.attentionSessionInfo(backend, sid),
      tools: connId => self.tools(connId),
      failSessionStreams: sid => self.failSessionStreams(sid),
      start: () => self.start(),

      requireExistingDirectory: path => self.requireExistingDirectory(path),
      requireAllowedWorkspaceDirectory: (path, backend) => requireAllowedWorkspaceDirectory(self.hostContext, path, backend),
      resolveAuthorizedSessionCwd: (connId, peer, backend, sid, signal) =>
        resolveAuthorizedSessionCwd(self.hostContext, connId, peer, backend, sid, signal),
      catalogSessionCwd: (backend, sid) => catalogSessionCwd(self.hostContext, backend, sid),
      refreshCatalogSessionsCoalesced: backend => refreshCatalogSessionsCoalesced(self.hostContext, backend),
      invalidateSessionHistory: sid => self.invalidateSessionHistory(sid),
      getPagedHistoryCache: (key, client, convId, cwd) => getPagedHistoryCache(self.hostContext, key, client, convId, cwd),
      clearPagedHistoryCachePrefix: prefix => clearPagedHistoryCachePrefix(self.hostContext, prefix),
      publishToSession: (sid, frame, originFrame) => self.publishToSession(sid, frame, originFrame),
      publishPromptTerminal: (sid, task, update, catchUp) => publishPromptTerminal(self.hostContext, sid, task, update, catchUp),
      handleInbound: (backend, message) => handleInbound(self.hostContext, backend, message),
      deleteApproval: handle => deleteApproval(self.hostContext, handle),
      scheduleApprovalExpiry: () => scheduleApprovalExpiry(self.hostContext),
      launchBackendCandidate: (backend, binary) => self.launchBackendCandidate(backend, binary),
    }
  }

  /** Allow all valid enabled ACP adapters, including custom `settings.acp.add` backends. */
  enabledBackends(): string[] {
    if (!this.config.enabled) return []
    return this.config.backends
      .filter(item => item.enabled && item.id !== 'codex' && isValidAcpBackendId(item.id))
      .map(item => item.id)
  }

  diagnostics(): Record<string, BackendDiagnosticEntry> {
    return buildGatewayDiagnostics(this.hostContext)
  }

  start(): Promise<void> {
    if (this.closed) return Promise.reject(new RpcError('CURSOR_CLOSED', 'The ACP Remote domain is closed.'))
    if (!this.config.enabled || !this.enabledBackends().some(id => !this.pendingReconfiguration.has(id))) {
      this.hasStarted = true
      return Promise.resolve()
    }
    this.startPromise ??= startOnce(this.hostContext).finally(() => { this.startPromise = undefined })
    return this.startPromise
  }

  tryRecoverOnDemand(options?: { bypassNegativeCache?: boolean }): void {
    tryRecoverOnDemand(this.hostContext, options)
  }

  isAvailable(): boolean {
    return this.config.enabled && this.available && this.availableBackends().length > 0
  }

  supportsOpencodeArchive(): boolean {
    return this.availableBackends().includes('opencode')
      && this.backendInstances.get('opencode')?.client.supportsNativeArchive?.() === true
  }

  availableBackends(): string[] {
    const list: string[] = []
    for (const [id, inst] of this.backendInstances) {
      if (!this.pendingReconfiguration.has(id) && this.enabledBackends().includes(id) && inst.client.isReady()) list.push(id)
    }
    return list
  }

  defaultBackend(): string {
    const ready = this.availableBackends()
    return this.enabledBackends().find(id => ready.includes(id)) ?? this.enabledBackends()[0] ?? 'antigravity'
  }

  status(): GatewayStatus {
    return {
      enabled: this.config.enabled,
      available: this.isAvailable(),
      state: this.state,
      restartAttempt: Math.max(0, ...this.restartAttempts.values()),
      availableBackends: this.availableBackends(),
      ...(this.unavailableCode === undefined ? {} : { error: this.unavailableCode }),
    }
  }

  createPeer(context: PeerConnectionContext, publish: PublishAcpFrame): AcpPeerBridge | undefined {
    const bridge = new AcpPeerBridge(this, context, publish, this.logger)
    this.peers.set(context.connectionId, bridge)
    const workspaceBridge = new WorkspaceBridge(async rawId => {
      const parsed = parsePublicSessionId(rawId)
      if (!parsed) throw new RpcError('ACP_WORKSPACE_UNAVAILABLE', 'The ACP session has no trusted workspace.')
      return resolveAuthorizedSessionCwd(this.hostContext, context.connectionId, bridge, parsed.backend, parsed.nativeId)
    }, this.terminalEnabled, this.workspaceState, this.terminalSpawner, {
      domain: 'ACP',
      canReadOutside: rawId => {
        const parsed = parsePublicSessionId(rawId, true)
        return parsed !== undefined
          && this.sessionBackends.get(parsed.nativeId) === parsed.backend
          && this.peers.get(context.connectionId) === bridge
          && this.sessionOwners.get(parsed.nativeId) === context.connectionId
      },
      owns: value => typeof value === 'string' && parsePublicSessionId(value) !== undefined,
      parse: value => typeof value === 'string' && parsePublicSessionId(value, true) !== undefined
        ? { sessionId: value, nativeId: value } : undefined,
    })
    this.workspaceTools.set(
      context.connectionId,
      new AcpWorkspaceTools(workspaceBridge, new TerminalPolicy(this.terminalEnabled, context.peerDeviceId, this.terminalOwners)),
    )
    return bridge
  }

  private resolveCallBackend(call: ReturnType<typeof parseAcpCall>, sessionId: string | undefined): string | undefined {
    if (typeof call.params.backend === 'string') return call.params.backend
    if (call.method === 'dsh/sessionHistory') return resolveHistoryTarget(this.hostContext, call.params).backend
    if (call.method === 'session/new') return this.defaultBackend()
    return sessionId ? this.sessionBackends.get(sessionId) ?? this.defaultBackend() : undefined
  }

  private acquireCallCounters(
    method: AllowedAcpMethod,
    backend: string | undefined,
    sessionId: string | undefined,
  ): { pin: string | undefined; opencodeSessionId: string | undefined } {
    const reserve = backend === 'opencode' && sessionId !== undefined
      && (method === 'session/load' || method === 'session/prompt' || method === 'dsh/selectModel')
    if (reserve) {
      if (this.archivingSessions.has(sessionId)) throw new RpcError('ACP_SESSION_BUSY', 'The OpenCode session is being archived.')
      this.opencodeOperations.set(sessionId, (this.opencodeOperations.get(sessionId) ?? 0) + 1)
    }
    const pin = backend !== undefined && sessionId !== undefined && PINNED_SESSION_METHODS.has(method)
      ? `${backend}:${sessionId}`
      : undefined
    if (pin) this.sessionOperations.set(pin, (this.sessionOperations.get(pin) ?? 0) + 1)
    return { pin, opencodeSessionId: reserve ? sessionId : undefined }
  }

  async call(connectionId: string, input: unknown, historySignal?: AbortSignal, hostMcpServers: readonly unknown[] = []): Promise<unknown> {
    const envelope = parseCallEnvelope(input)
    const call = parseAcpCall(envelope.method, envelope.params)
    const sessionId = sessionIdFromParams(call.method, call.params)
    const backend = this.resolveCallBackend(call, sessionId)
    const assertScope = this.captureCallScope(connectionId, typeof backend === 'string' ? backend : this.defaultBackend())
    const assertCurrent = () => {
      historySignal?.throwIfAborted()
      assertScope()
    }
    const diagnosticScope = { authorized: false }
    const { pin, opencodeSessionId } = this.acquireCallCounters(call.method, backend, sessionId)
    try {
      const result = await dispatchGatewayRpc(this.hostContext, connectionId, call, assertCurrent, diagnosticScope, historySignal, hostMcpServers)
      assertCurrent()
      return result
    } catch (error) {
      const includeUpstream = canExposeAcpUpstreamDiagnostic(
        this.hostContext, connectionId, call, sessionId, backend, diagnosticScope.authorized, assertCurrent,
      )
      throw mapAcpError(error, includeUpstream)
    } finally {
      this.releaseCallCounters(pin, opencodeSessionId)
    }
  }

  private releaseCallCounters(pin: string | undefined, opencodeSessionId: string | undefined): void {
    if (pin) {
      const remaining = (this.sessionOperations.get(pin) ?? 1) - 1
      if (remaining) this.sessionOperations.set(pin, remaining)
      else this.sessionOperations.delete(pin)
    }
    if (opencodeSessionId !== undefined) {
      const remaining = (this.opencodeOperations.get(opencodeSessionId) ?? 1) - 1
      if (remaining) this.opencodeOperations.set(opencodeSessionId, remaining)
      else this.opencodeOperations.delete(opencodeSessionId)
    }
  }

  private captureCallScope(connectionId: string, backend: string): () => void {
    const peer = this.peers.get(connectionId)
    const instance = this.backendInstances.get(backend)
    return () => {
      if (this.closed || this.backendInstances.get(backend) !== instance
        || (instance !== undefined && this.requireAcp(backend) !== instance.client)) {
        throw new RpcError('CURSOR_UNAVAILABLE', 'The ACP backend changed while handling the request.')
      }
      if (peer !== undefined && this.peers.get(connectionId) !== peer) {
        throw new RpcError('ACP_CONNECTION_CLOSED', 'The ACP connection is closed.')
      }
    }
  }

  respond(connectionId: string, input: unknown): Promise<{ resolved: true }> {
    return handleRespond(this.hostContext, connectionId, input)
  }

  releaseSession(connectionId: string, sessionId: string): void {
    if (this.sessionOwners.get(sessionId) !== connectionId) return
    this.sessionOwners.delete(sessionId)
    detachPeerApprovals(this.hostContext, connectionId, 'Remote peer released session.', sessionId)
  }

  dropPeer(connectionId: string): void {
    this.peers.delete(connectionId)
    void this.workspaceTools.get(connectionId)?.close()
    this.workspaceTools.delete(connectionId)
    for (const [sessionId, owner] of this.sessionOwners) {
      if (owner === connectionId) this.sessionOwners.delete(sessionId)
    }
    detachPeerApprovals(this.hostContext, connectionId, 'Remote peer disconnected.')
  }

  /** Synthesize live pending approvals on stream re-open without polluting `recentFrames`. */
  deliverPendingApprovals(connectionId: string, sessionId: string, isStreamCurrent?: () => boolean): Promise<void> {
    return deliverPendingApprovals(this.hostContext, connectionId, sessionId, isStreamCurrent)
  }

  /** Trusted, connection-scoped authority for the dedicated workspace uploader and Git host. */
  async resolveUploadWorkspace(connectionId: string, publicId: string, signal?: AbortSignal): Promise<string> {
    const parsed = parsePublicSessionId(publicId)
    if (!parsed) throw new RpcError('ACP_WORKSPACE_UNAVAILABLE', 'The ACP session has no trusted workspace.')
    return resolveAuthorizedSessionCwd(this.hostContext, connectionId, this.peers.get(connectionId), parsed.backend, parsed.nativeId, signal)
  }

  /** Host-level workspace lookup (independent of a specific peer connection) for turn-diff capture. */
  resolveSessionWorkspaceForHost(publicId: string, signal?: AbortSignal): Promise<string | undefined> {
    return resolveSessionWorkspaceForHost(this.hostContext, publicId, signal)
  }

  async openToolStream(connectionId: string, sessionId: string, backend: string, endpoint: string, args: Record<string, unknown>, signal: AbortSignal) {
    await resolveAuthorizedSessionCwd(this.hostContext, connectionId, this.peers.get(connectionId), backend, sessionId, signal)
    return this.tools(connectionId).open(sessionId, backend, endpoint, args, signal)
  }

  /** Used by peer stream open to prove this connection may observe the session. */
  assertStreamable(connectionId: string, sessionId: string): void {
    this.claimSession(connectionId, sessionId)
  }

  /** Whether the session still has a turn whose terminal event has not arrived. */
  hasTurnInFlight(sessionId: string): boolean {
    return this.promptsInProgress.has(sessionId)
  }

  /** Whether the adapter that owns this session can still produce frames. */
  isSessionBackendReady(sessionId: string): boolean {
    const backend = this.sessionBackends.get(sessionId)
    if (backend === undefined) return true
    if (!this.isAvailable()) return false
    const instance = this.backendInstances.get(backend)
    return instance !== undefined && instance.client.isReady() && !this.pendingReconfiguration.has(backend)
  }

  /** Replay frames buffered while no healthy peer could receive them. */
  replayBufferedFrames(connectionId: string, sessionId: string, isStreamCurrent?: () => boolean): Promise<void> {
    return replayBufferedFrames(this.hostContext, connectionId, sessionId, isStreamCurrent)
  }

  reconfigure(config: ResolvedAcpConfig): Promise<void> {
    return reconfigureGateway(this.hostContext, config)
  }

  close(): Promise<void> {
    return closeGateway(this.hostContext)
  }

  // Preserved whitebox-probed private delegates.
  private invalidateSessionHistory(sessionId: string): void {
    invalidateSessionHistory(this.hostContext, sessionId)
  }

  private publishToSession(
    sessionId: string,
    frame: { method: string; params: unknown },
    originFrame?: { origin: BufferedAcpFrameOrigin; build: () => { method: string; params: unknown } },
  ): Promise<void> {
    return publishToSession(this.hostContext, sessionId, frame, originFrame)
  }

  private requireExistingDirectory(path: string): Promise<string> {
    return requireExistingDirectory(path)
  }

  private pruneFrameBuffer(sessionId: string, now?: number): void {
    pruneFrameBuffer(this.hostContext, sessionId, now)
  }

  private launchBackendCandidate(backend: ResolvedAcpBackendConfig, binary: string): Promise<void> {
    return launchBackendCandidate(this.hostContext, backend, binary)
  }

  private tools(connectionId: string): AcpWorkspaceTools {
    const tools = this.workspaceTools.get(connectionId)
    if (!tools) throw new RpcError('ACP_CONNECTION_CLOSED', 'The ACP workspace connection is closed.')
    return tools
  }

  private async failSessionStreams(sessionId: string): Promise<void> {
    const sessions = new Set([sessionId])
    await Promise.all([...this.peers.values()].map(peer => peer.failStreams('failed', sessions).catch(() => undefined)))
  }

  /**
   * After a Client reconnect, session ownership may have been cleared with the
   * old peer. Reclaim the in-memory ACP session for the new connection so
   * stream open / prompt can resume and buffered frames can replay.
   */
  private claimSession(connectionId: string, sessionId: string): void {
    const owner = this.sessionOwners.get(sessionId)
    if (owner === undefined) {
      this.sessionOwners.set(sessionId, connectionId)
      return
    }
    if (owner !== connectionId) {
      throw new RpcError('CURSOR_SESSION_OWNED', 'Another Remote connection owns this session.')
    }
  }

  private rememberSessionTitle(
    sessionId: string,
    title: unknown,
    options: { backend?: string; override?: boolean; fromPrompt?: boolean } = {},
  ): void {
    const normalized = options.override === true
      ? (typeof title === 'string' && title.trim().length > 0 ? title.trim() : undefined)
      : normalizeSessionTitle(title, options.backend)
    if (normalized === undefined) return
    if (options.override !== true && this.sessionTitleOverrides.has(sessionId)) return
    if (options.fromPrompt === true && this.sessionTitles.has(sessionId)) return
    this.sessionTitles.delete(sessionId)
    this.sessionTitles.set(sessionId, normalized)
    this.emptyOpencodeSessions.delete(sessionId)
    if (options.override === true) {
      this.sessionTitleOverrides.add(sessionId)
      this.promptFallbackTitles.delete(sessionId)
    } else if (options.fromPrompt === true) {
      this.promptFallbackTitles.add(sessionId)
    } else {
      this.promptFallbackTitles.delete(sessionId)
    }
    while (this.sessionTitles.size > MAX_SESSION_TITLE_ENTRIES) {
      const oldest = this.sessionTitles.keys().next().value
      if (oldest === undefined) break
      this.sessionTitles.delete(oldest)
      this.sessionTitleOverrides.delete(oldest)
      this.promptFallbackTitles.delete(oldest)
    }
  }

  private attentionSessionInfo(backend: string, sessionId: string): AttentionSessionInfo {
    const cwd = this.sessionCwds.get(sessionId)?.cwd
    const title = this.sessionTitles.get(sessionId)
    const workspaceLabel = cwd === undefined ? undefined : (basename(cwd) || cwd)
    return {
      backend: 'acp' as const,
      acpAdapter: backend,
      mode: 'agent' as const,
      sessionId: `${backend}:${sessionId}`,
      ...(title === undefined ? {} : { sessionTitle: title }),
      ...(cwd === undefined ? {} : { workspaceId: acpCwdWorkspaceId(cwd, backend) }),
      ...(workspaceLabel === undefined ? {} : { workspaceLabel }),
    }
  }

  private requireAcp(backend?: string): CursorAcpLike {
    if (!this.config.enabled) {
      throw new RpcError('CURSOR_UNAVAILABLE', 'Cursor ACP is disabled or unavailable on this Host.')
    }
    // A backend the profile turned off is reported as configured-off, not as a
    // generic outage: it is never launched, so "unavailable" would be misleading.
    const configured = backend === undefined ? undefined : this.config.backends.find(item => item.id === backend)
    if (configured !== undefined && !configured.enabled) {
      throw new RpcError('ACP_BACKEND_DISABLED', `The ${backend} ACP backend is disabled by configuration.`)
    }
    if ((backend !== undefined && (!this.enabledBackends().includes(backend) || this.pendingReconfiguration.has(backend))) || !this.isAvailable()) {
      throw new RpcError('CURSOR_UNAVAILABLE', 'Cursor ACP is disabled or unavailable on this Host.')
    }
    if (backend !== undefined) {
      const instance = this.backendInstances.get(backend)
      if (instance !== undefined && instance.client.isReady()) return instance.client
      throw new RpcError('CURSOR_UNAVAILABLE', 'The requested ACP backend is disabled or unavailable on this Host.')
    }
    const selected = this.backendInstances.get(this.defaultBackend())
    if (selected !== undefined && selected.client.isReady()) return selected.client
    throw new RpcError('CURSOR_UNAVAILABLE', 'Cursor ACP is disabled or unavailable on this Host.')
  }

  private isNativeCatalogBackend(backend: string): boolean {
    if (backend === 'antigravity') {
      const client = this.backendInstances.get('antigravity')?.client
      return client !== undefined && typeof (client as { history?: unknown }).history === 'function'
    }
    return isValidAcpBackendId(backend)
  }

  private requiresCatalogCwd(backend: string): boolean {
    if (STRICT_CATALOG_BACKENDS.has(backend)) return true
    if (backend === 'antigravity') return this.isNativeCatalogBackend('antigravity')
    return backend !== 'cursor' && isValidAcpBackendId(backend)
  }

  private isPerSessionIsolatedBackend(backend: string): boolean {
    if (backend === 'antigravity') return this.isNativeCatalogBackend('antigravity')
    return !['cursor', 'pi', 'opencode'].includes(backend) && isValidAcpBackendId(backend)
  }

  private requiresPrePromptLoad(backend: string): boolean {
    if (backend === 'antigravity') return this.isNativeCatalogBackend('antigravity')
    return backend !== 'cursor' && backend !== 'opencode' && isValidAcpBackendId(backend)
  }

  private requireSessionAccess(connectionId: string, sessionId: string, method: AllowedAcpMethod): void {
    if (method === 'session/load') { this.requireSessionOwner(connectionId, sessionId); return }
    const owner = this.sessionOwners.get(sessionId)
    if (owner === undefined) {
      // Allow reclaim after the owning peer disconnected; the ACP process still
      // holds the session.
      this.sessionOwners.set(sessionId, connectionId)
      return
    }
    if (owner !== connectionId && isSessionMutation(method)) {
      throw new RpcError('CURSOR_SESSION_OWNED', 'Another Remote connection owns this session.')
    }
  }

  private requireSessionOwner(connectionId: string, sessionId: string): void {
    this.claimSession(connectionId, sessionId)
  }
}
