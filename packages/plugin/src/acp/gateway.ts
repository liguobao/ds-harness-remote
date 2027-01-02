import {
  createEvent,
  encodeMessage,
  MAX_SECURE_MESSAGE_BYTES,
  type AcpAuthDiagnostic,
  type WorkspaceGitTurnOutcome,
} from '@ds-harness-remote/protocol'
import { IsolatedAcpClient } from './adapters/isolated-process.js'
import { WorkspaceBridge, WorkspaceBridgeState, type RemoteTerminalSpawner } from '../workspace-bridge.js'
import { TerminalPolicy } from '../terminal-policy.js'
import { AcpWorkspaceTools } from './workspace-tools.js'
import { randomUUID } from 'node:crypto'
import { readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import {
  clampDetachedApprovalGraceSec,
  DEFAULT_DETACHED_APPROVAL_GRACE_SEC,
  type ResolvedAcpConfig,
  type ResolvedAcpBackendConfig,
} from '../config.js'
import { acpApprovalItemId, type AttentionBackendObserver } from '../attention-tracker.js'
import { DetachedApprovalBudget } from '../detached-approval-budget.js'
import { raceTurnStarting, type TurnDiffLifecycleObserver } from '../workspace-turn-diff.js'
import type { PeerConnectionContext } from '../connection-controller.js'
import type { LogLevel, SafeLogger } from '../logging.js'
import { RpcError } from '../safe-error.js'
import { assertAllowedWorkspacePath } from '../workspace-path-guard.js'
import { readSessionUpstreamFailure } from '../session-upstream-failure.js'
import { PLUGIN_VERSION } from '../version.js'
import {
  CursorAcpError,
  type AcpHistoryMetadata,
  type CursorAcpInbound,
  type CursorAcpLike,
} from './adapters/cursor-process.js'
import { ClaudeAcpClient } from './adapters/claude-process.js'
import { HermesAcpClient } from './adapters/hermes-process.js'
import { KimiAcpClient } from './adapters/kimi-process.js'
import { CopilotAcpClient } from './adapters/copilot-process.js'
import { findDisallowedBackendPromptCommand } from './adapters/session-models.js'
import { PiAcpClient } from './adapters/pi-process.js'
import { AntigravityAcpClient, AntigravityAcpError } from './adapters/antigravity-process.js'
import {
  AntigravityNativeAcpClient,
  isLegacyAntigravityStreamJsonArgs,
  supportsAntigravityNativeAcp,
} from './adapters/antigravity-acp.js'
import { OpencodeAcpClient, OpencodeAcpError } from './adapters/opencode-process.js'
import { ACP_HISTORY_LOAD_TIMEOUT_MS } from './history-events.js'
import { acpHistoryEventSeq, sliceAcpHistoryEvents } from './history-pagination.js'
import {
  ACP_METHOD_ALLOWLIST,
  isSessionMutation,
  isValidAcpBackendId,
  parseAcpCall,
  sessionIdFromParams,
  type AllowedAcpMethod,
} from './method-policy.js'
import { discoverAntigravitySessions, discoverAntigravityWorkspaces, loadTranscriptEvents, loadTranscriptPage } from './adapters/antigravity/transcript-loader.js'
import { catalogCwdCandidates } from './catalog-cwd.js'
import { AcpPeerBridge, type PublishAcpFrame } from './peer-bridge.js'
import { mayExceedJsonUtf8Limit } from '../frame-size-guard.js'
import { acpCwdWorkspaceId } from './virtual-catalog.js'
import { AcpWorkspaceStore } from './workspace-store.js'
import { isAnyCommandResolvableAsync, probeBackendVersion } from './backend-installer.js'
import {
  BackendProbeCache,
  computeBackendProbeFingerprint,
  isBinaryUnavailableCode,
} from './backend-probe-cache.js'

const PINNED_SESSION_METHODS = new Set(['dsh/sessionModels', 'dsh/sessionModes', 'dsh/selectModel', 'session/set_mode', 'session/fork', 'dsh/selectPermission'])
const APPROVAL_TTL_MS = 5 * 60_000
const MAX_SESSION_TITLE_ENTRIES = 256
const MAX_PROMPT_FALLBACK_TITLE_CHARS = 60
const OPENCODE_DEFAULT_TITLE = /^(?:New|Child) session - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const DETACHED_ACP_APPROVAL_METHODS: ReadonlySet<string> = new Set([
  'session/request_permission',
  'cursor/ask_question',
])
// A backend that stayed up this long before failing starts a fresh retry budget.
const BACKEND_STABLE_MS = 30_000

const DEFAULT_RESTART_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const
const STRICT_CATALOG_BACKENDS: ReadonlySet<string> = new Set(['pi', 'claude', 'opencode', 'hermes', 'kimi', 'copilot'])
const ACP_DIRECTORY_ENTRY_LIMIT = 500
const MAX_BUFFERED_ACP_FRAMES = 200
const MAX_BUFFERED_ACP_SESSIONS = 64
const ACP_FRAME_BUFFER_TTL_MS = 5 * 60_000
const ACP_BUFFER_GLOBAL_PRUNE_INTERVAL_MS = 30_000
const ACP_BUFFER_WARN_INTERVAL_MS = 10_000
const ACP_ENVELOPE_UPPER_BOUND_BYTES = 512
const MAX_TURN_CATCH_UP_FRAMES = 120
const CATCH_UP_SESSION_UPDATES = new Set([
  'agent_thought_chunk',
  'agent_thought',
  'agent_message_chunk',
  'agent_message',
  'user_message_chunk',
  'tool_call',
  'tool_call_update',
])

interface PendingApproval {
  upstreamId: string | number
  ownerConnectionId: string | null
  sessionId: string
  method: string
  params: unknown
  expiresAt: number
  detachedExpiresAt?: number
  backend: string
  client: CursorAcpLike
  options: Array<{ kind: string; optionId: string }>
}

interface BufferedAcpFrameOrigin {
  connectionId: string
  peer?: AcpPeerBridge
  clientRequestId: string
}

interface BufferedAcpFrame {
  method: string
  params: unknown
  at: number
  origin?: BufferedAcpFrameOrigin
}

interface PromptTask {
  backend: string
  client: CursorAcpLike
  turnId: string
  origin?: BufferedAcpFrameOrigin
}

interface AcpDirectoryEntry {
  name: string
  path: string
  hidden: boolean
}

interface AcpDirectoryListing {
  path: string
  home: string
  crumbs: AcpDirectoryEntry[]
  entries: AcpDirectoryEntry[]
  truncated: boolean
}

class CachedBinaryUnavailableError extends CursorAcpError {}

type AcpFactory = (binary: string, logger: SafeLogger, backend: ResolvedAcpBackendConfig) => CursorAcpLike

/**
 * Host-side Agent ACP gateway (#65). Reuses the authenticated Remote channel and
 * delegates to independently configured Cursor/Antigravity adapters. Owns method policy,
 * session ownership, subscriptions, and permission handles per connection.
 */
export class AcpRemoteGateway {
  private readonly backendInstances = new Map<string, {
    id: string
    client: CursorAcpLike
    unsubscribeInbound: () => void
    unsubscribeUnavailable: () => void
    startedAt: number
    binary: string
  }>()
  private readonly backendVersionCache = new Map<string, { binary: string; version: Promise<string | undefined> }>()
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
  private state: 'disabled' | 'starting' | 'ready' | 'restarting' | 'unavailable' = 'disabled'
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
  private readonly preparingPrompts = new Map<string, { cancelled: boolean; turnId?: string; waiter?: AbortController }>()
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
  private readonly pendingHistoryReads = new Map<string, {
    client: CursorAcpLike
    readEpoch: number
    controller: AbortController
    waiters: Set<() => void>
    promise: Promise<{ events: unknown[]; metadata?: AcpHistoryMetadata }>
  }>()
  private readonly backendHistoryChains = new Map<string, Promise<void>>()
  private readonly pagedHistoryCache = new Map<string, {
    readEpoch: number
    client: CursorAcpLike
    cwd: string
    events: unknown[]
    metadata?: AcpHistoryMetadata
    bytes: number
    cachedAt: number
  }>()
  private pagedHistoryCacheBytes = 0
  private readonly backendDiagnostics = new Map<string, AcpAuthDiagnostic>()
  private readonly backendErrors = new Map<string, string>()
  private readonly sessionTitles = new Map<string, string>()
  // Only sessions created here can be known empty. A timestamp title alone
  // is never proof that an existing OpenCode conversation has no history.
  private readonly emptyOpencodeSessions = new Set<string>()
  private readonly sessionTitleOverrides = new Set<string>()
  private readonly promptFallbackTitles = new Set<string>()
  private readonly pendingCatalogRefresh = new Map<string, {
    client: CursorAcpLike
    promise: Promise<Array<{ sessionId: string; cwd: string; title?: string; updatedAt?: string }>>
  }>()
  private readonly detachedApprovalGraceMs: number
  private readonly customCreateAcp: boolean
  private hasStarted = false
  private lastOnDemandRecoveryAt = 0
  private readonly onDemandCooldownMs = 30_000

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
    this.createAcp = createAcp ?? ((binary, targetLogger, backend) => {
      const options = {
        args: backend.args,
        cwd: backend.cwd,
        isSessionPinned: (id: string) => this.promptsInProgress.get(id)?.backend === backend.id
          || this.sessionOperations.has(`${backend.id}:${id}`)
          || [...this.approvals.values()].some(approval => approval.backend === backend.id && approval.sessionId === id),
        hasOpenStream: (id: string) => [...this.peers.values()].some(peer => peer.hasStreamFor(id)),
      }
      if (backend.id === 'antigravity') {
        if (isLegacyAntigravityStreamJsonArgs(backend.args)) {
          return new AntigravityAcpClient(binary, targetLogger, undefined, { args: backend.args, cwd: backend.cwd })
        }
        return new AntigravityNativeAcpClient(binary, targetLogger, undefined, options)
      }
      if (backend.id === 'claude') return new ClaudeAcpClient(binary, targetLogger, undefined, options)
      if (backend.id === 'hermes') return new HermesAcpClient(binary, targetLogger, undefined, options)
      if (backend.id === 'kimi') return new KimiAcpClient(binary, targetLogger, undefined, options)
      if (backend.id === 'copilot') return new CopilotAcpClient(binary, targetLogger, undefined, options)
      if (backend.id === 'pi') return new PiAcpClient(binary, targetLogger, options)
      if (backend.id === 'opencode') {
        return new OpencodeAcpClient(binary, targetLogger, undefined, { args: backend.args, cwd: backend.cwd })
      }
      if (backend.id === 'cursor') {
        return new IsolatedAcpClient(binary, targetLogger, { ...options, backend: 'cursor' })
      }
      return new ClaudeAcpClient(binary, targetLogger, undefined, options, backend.id)
    })
  }

  private readonly createAcp: AcpFactory

  /** Allow all valid enabled ACP adapters, including custom `settings.acp.add` backends. */
  enabledBackends(): string[] {
    if (!this.config.enabled) return []
    return this.config.backends
      .filter(item => item.enabled && item.id !== 'codex' && isValidAcpBackendId(item.id))
      .map(item => item.id)
  }

  diagnostics(): Record<string, {
    state: 'disabled' | 'ready' | 'unavailable'
    errorCode?: string
    auth: AcpAuthDiagnostic
    capabilities: Record<string, unknown>
  }> {
    const result: Record<string, {
      state: 'disabled' | 'ready' | 'unavailable'
      errorCode?: string
      auth: AcpAuthDiagnostic
      capabilities: Record<string, unknown>
    }> = {}
    for (const backend of this.config.backends) {
      if (backend.id === 'codex') continue
      const inst = this.backendInstances.get(backend.id)
      const ready = this.config.enabled && backend.enabled && !this.pendingReconfiguration.has(backend.id) && inst?.client.isReady() === true
      const state: 'disabled' | 'ready' | 'unavailable' = !this.config.enabled || !backend.enabled
        ? 'disabled'
        : ready ? 'ready' : 'unavailable'
      const clientDiag = inst?.client.diagnostics?.()
      const storedDiag = this.backendDiagnostics.get(backend.id)
      const errorCode = ready ? undefined : (this.backendErrors.get(backend.id) ?? clientDiag?.errorCode ?? storedDiag?.errorCode)
      const auth: AcpAuthDiagnostic = ready
        ? (clientDiag ?? { authStatus: 'authenticated' })
        : (storedDiag ?? clientDiag ?? { authStatus: 'unknown' })
      result[backend.id] = {
        state,
        ...(errorCode ? { errorCode } : {}),
        auth,
        capabilities: (inst?.client.capabilities?.() ?? {}) as Record<string, unknown>,
      }
    }
    return result
  }

  start(): Promise<void> {
    if (this.closed) return Promise.reject(new RpcError('CURSOR_CLOSED', 'The ACP Remote domain is closed.'))
    if (!this.config.enabled || !this.enabledBackends().some(id => !this.pendingReconfiguration.has(id))) {
      this.hasStarted = true
      return Promise.resolve()
    }
    this.startPromise ??= this.startOnce().finally(() => { this.startPromise = undefined })
    return this.startPromise
  }

  tryRecoverOnDemand(options?: { bypassNegativeCache?: boolean }): void {
    if (this.closed || !this.config.enabled) return
    const bypassNegativeCache = options?.bypassNegativeCache === true
    if (!this.hasStarted && !bypassNegativeCache) return
    if (this.startPromise !== undefined) return
    const ready = new Set(this.availableBackends())
    const recoverable = this.enabledBackends().filter(id =>
      !this.pendingReconfiguration.has(id)
      && !ready.has(id)
      && !this.launching.has(id)
      && !this.restartTimers.has(id),
    )
    if (recoverable.length === 0) return
    const now = Date.now()
    if (!bypassNegativeCache && now - this.lastOnDemandRecoveryAt < this.onDemandCooldownMs) return
    this.lastOnDemandRecoveryAt = now
    void this.recoverBackendsOnDemand(recoverable, bypassNegativeCache)
  }

  private async recoverBackendsOnDemand(backends: readonly string[], bypassNegativeCache: boolean): Promise<void> {
    await Promise.allSettled(backends.map(id => this.launchSerialized(id, { bypassNegativeCache })))
    if (this.closed) return
    this.available = this.availableBackends().length > 0
    if (this.isAvailable()) {
      this.state = 'ready'
      if (this.pendingReconfiguration.size === 0) this.unavailableCode = undefined
    } else {
      this.syncIdleUnavailableState()
    }
  }

  private async startOnce(): Promise<void> {
    this.hasStarted = true
    try {
      this.state = 'starting'
      await this.launchAcp()
    } catch (error) {
      if (this.closed) return
      this.available = false
      this.state = 'unavailable'
      this.unavailableCode = errorCode(error)
      await this.disposeAllInstances()
      if (error instanceof CachedBinaryUnavailableError) {
        this.logger.debug?.('ACP Remote domain unavailable (cached)', { code: this.unavailableCode })
      } else {
        this.logger.warn('ACP Remote domain unavailable', { code: this.unavailableCode })
      }
    }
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

  async backendVersions(): Promise<Record<string, string>> {
    const entries = await Promise.all(this.availableBackends().map(async id => {
      const instance = this.backendInstances.get(id)
      if (!instance) return undefined
      const version = await this.cachedBackendVersion(id, instance.binary)
      return version === undefined ? undefined : [id, version] as const
    }))
    return Object.fromEntries(entries.filter((entry): entry is readonly [string, string] => entry !== undefined))
  }

  private cachedBackendVersion(id: string, binary: string): Promise<string | undefined> {
    const cached = this.backendVersionCache.get(id)
    if (cached?.binary === binary) return cached.version
    const version = probeBackendVersion(binary).catch(() => undefined)
    const entry = { binary, version }
    this.backendVersionCache.set(id, entry)
    // A timed-out probe is not a stable answer; let a later list retry it.
    void version.then(result => {
      if (result === undefined && this.backendVersionCache.get(id) === entry) this.backendVersionCache.delete(id)
    })
    return version
  }

  defaultBackend(): string {
    const ready = this.availableBackends()
    return this.enabledBackends().find(id => ready.includes(id)) ?? this.enabledBackends()[0] ?? 'antigravity'
  }

  status(): {
    enabled: boolean
    available: boolean
    state: 'disabled' | 'starting' | 'ready' | 'restarting' | 'unavailable'
    restartAttempt: number
    error?: string
    availableBackends?: string[]
  } {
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
      if (!parsed) {
        throw new RpcError('ACP_WORKSPACE_UNAVAILABLE', 'The ACP session has no trusted workspace.')
      }
      return this.resolveAuthorizedSessionCwd(context.connectionId, bridge, parsed.backend, parsed.nativeId)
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
    this.workspaceTools.set(context.connectionId, new AcpWorkspaceTools(workspaceBridge,
      new TerminalPolicy(this.terminalEnabled, context.peerDeviceId, this.terminalOwners)))
    return bridge
  }

  async call(connectionId: string, input: unknown, historySignal?: AbortSignal, hostMcpServers: readonly unknown[] = []): Promise<unknown> {
    const envelope = parseCallEnvelope(input)
    const call = parseAcpCall(envelope.method, envelope.params)
    const sessionId = sessionIdFromParams(call.method, call.params)
    const backend = typeof call.params.backend === 'string'
      ? call.params.backend
      : call.method === 'dsh/sessionHistory'
        ? this.resolveHistoryTarget(call.params).backend
        : call.method === 'session/new'
          ? this.defaultBackend()
          : (sessionId ? this.sessionBackends.get(sessionId) ?? this.defaultBackend() : undefined)
    const assertScope = this.captureCallScope(connectionId, typeof backend === 'string' ? backend : this.defaultBackend())
    const assertCurrent = () => {
      historySignal?.throwIfAborted()
      assertScope()
    }
    const diagnosticScope = { authorized: false }
    const reserve = backend === 'opencode' && sessionId !== undefined && ['session/load', 'session/prompt', 'dsh/selectModel'].includes(call.method)
    if (reserve) {
      if (this.archivingSessions.has(sessionId!)) throw new RpcError('ACP_SESSION_BUSY', 'The OpenCode session is being archived.')
      this.opencodeOperations.set(sessionId!, (this.opencodeOperations.get(sessionId!) ?? 0) + 1)
    }
    const pin = backend !== undefined && sessionId !== undefined && PINNED_SESSION_METHODS.has(call.method)
      ? `${backend}:${sessionId}`
      : undefined
    if (pin) this.sessionOperations.set(pin, (this.sessionOperations.get(pin) ?? 0) + 1)
    try {
      const result = await this.callInternal(connectionId, call, assertCurrent, diagnosticScope, historySignal, hostMcpServers)
      assertCurrent()
      return result
    } catch (error) {
      const includeUpstream = this.canExposeAcpUpstreamDiagnostic(
        connectionId,
        call,
        sessionId,
        backend,
        diagnosticScope.authorized,
        assertCurrent,
      )
      throw mapAcpError(error, includeUpstream)
    }
    finally {
      if (pin) {
        const remaining = (this.sessionOperations.get(pin) ?? 1) - 1
        if (remaining) this.sessionOperations.set(pin, remaining)
        else this.sessionOperations.delete(pin)
      }
      if (reserve) {
        const remaining = (this.opencodeOperations.get(sessionId!) ?? 1) - 1
        if (remaining) this.opencodeOperations.set(sessionId!, remaining)
        else this.opencodeOperations.delete(sessionId!)
      }
    }
  }

  private canExposeAcpUpstreamDiagnostic(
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
      const target = this.resolveHistoryTarget(call.params)
      if ((target.boundBackend !== undefined && target.boundBackend !== target.backend)
        || (target.parsedPrefix && target.parsedPrefix.backend !== target.backend)) {
        return false
      }
      const owner = this.sessionOwners.get(target.conversationId)
      if (owner !== undefined && owner !== connectionId) return false
      const knownBackend = this.sessionBackends.get(target.conversationId) ?? this.sessionCwds.get(target.conversationId)?.backend
      return knownBackend === target.backend
    }
    if (call.method === 'session/new') {
      const resolvedBackend = backend ?? this.defaultBackend()
      return typeof resolvedBackend === 'string' && this.isAvailable()
    }
    if (sessionId === undefined) return false
    const owner = this.sessionOwners.get(sessionId)
    if (owner !== undefined && owner !== connectionId) return false
    const knownBackend = this.sessionBackends.get(sessionId) ?? this.sessionCwds.get(sessionId)?.backend
    if (knownBackend !== undefined && backend !== undefined && knownBackend !== backend) return false
    return true
  }

  private resolveHistoryTarget(params: Record<string, unknown>): {
    rawSessionId: string
    parsedPrefix: ReturnType<typeof parsePublicSessionId>
    conversationId: string
    boundBackend: string | undefined
    backend: string
  } {
    const rawSessionId = String(params.sessionId)
    const parsedPrefix = parsePublicSessionId(rawSessionId)
    const conversationId = parsedPrefix ? parsedPrefix.nativeId : rawSessionId
    const boundBackend = this.sessionBackends.get(conversationId)
    const backend = typeof params.backend === 'string'
      ? params.backend
      : parsedPrefix?.backend ?? boundBackend ?? this.defaultBackend()
    return { rawSessionId, parsedPrefix, conversationId, boundBackend, backend }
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

  private async callInternal(
    connectionId: string,
    call: ReturnType<typeof parseAcpCall>,
    assertCurrent: () => void,
    diagnosticScope: { authorized: boolean },
    historySignal?: AbortSignal,
    hostMcpServers: readonly unknown[] = [],
  ): Promise<unknown> {
    assertCurrent()
    this.logger.debug('ACP call received', {
      method: call.method,
      sessionId: typeof call.params?.sessionId === 'string' ? shortSessionId(call.params.sessionId) : undefined,
    })

    if (typeof call.params.backend === 'string') {
      const parsedPrefix = typeof call.params.sessionId === 'string' ? parsePublicSessionId(call.params.sessionId) : undefined
      if (parsedPrefix && parsedPrefix.backend !== call.params.backend) {
        throw new RpcError('INVALID_MESSAGE', 'The ACP session backend does not match.')
      }
      const sessionId = call.method === 'dsh/sessionHistory' && parsedPrefix
        ? parsedPrefix.nativeId
        : sessionIdFromParams(call.method, call.params)
      const boundBackend = sessionId === undefined ? undefined : this.sessionBackends.get(sessionId)
      if (boundBackend !== undefined && boundBackend !== call.params.backend) {
        throw new RpcError('INVALID_MESSAGE', 'The ACP session backend does not match.')
      }
      this.requireAcp(call.params.backend)
    }

    const scoped = typeof call.params.workspacePath === 'string'
    if (scoped) {
      const { backend, workspacePath, sessionId } = call.params
      if (typeof backend !== 'string') throw new RpcError('INVALID_MESSAGE', 'A scoped session requires its backend.')
      const nativeId = call.method === 'dsh/sessionHistory' ? this.resolveHistoryTarget(call.params).conversationId : String(sessionId)
      const trusted = await this.catalogSessionCwd(backend, nativeId)
      assertCurrent()
      if (trusted !== workspacePath) throw new RpcError('ACP_WORKSPACE_UNAVAILABLE', 'The session does not belong to this workspace.')
      // These are Remote routing constraints, never adapter parameters.
      delete call.params.workspacePath
      if (call.method === 'dsh/sessionStatus') {
        const pending = [...this.approvals.values()].some(item => item.backend === backend && item.sessionId === nativeId)
        return { status: pending ? 'needs_user_input' : this.hasTurnInFlight(nativeId) ? 'running' : 'idle' }
      }
      if (call.method === 'session/cancel' && (this.sessionBackends.get(nativeId) !== backend || !this.hasTurnInFlight(nativeId))) {
        throw new RpcError('ACP_WORKSPACE_UNAVAILABLE', 'The session backend is unavailable.')
      }
    }

    if (call.method === 'initialize') {
      const requestedBackend = typeof call.params?.backend === 'string' ? call.params.backend : undefined
      this.requireAcp(requestedBackend)
      return this.initializeResult(call.params, requestedBackend)
    }

    if (call.method === 'dsh/workspaceCreate') {
      const backend = String(call.params.backend)
      this.requireAcp(backend)
      const canonical = await this.requireAllowedWorkspaceDirectory(String(call.params.path))
      assertCurrent()
      const title = typeof call.params.title === 'string' ? call.params.title : undefined
      const entry = await this.workspaceStore.upsertWorkspace(backend, canonical, title)
      return { path: entry.path, title: entry.title ?? (basename(entry.path) || 'workspace'), updatedAt: entry.updatedAt }
    }

    if (call.method === 'dsh/workspaceRename') {
      const backend = String(call.params.backend)
      this.requireAcp(backend)
      const rawPath = String(call.params.path)
      const { workspaces: persisted } = await this.workspaceStore.listWorkspaces(backend)
      assertCurrent()
      const persistedPaths = new Set(persisted.map(item => item.path))
      const resolved = await this.requireExistingDirectory(rawPath).catch(() => undefined)
      assertCurrent()
      let targetPath: string
      if (resolved !== undefined && persistedPaths.has(resolved)) {
        targetPath = resolved
      } else if (persistedPaths.has(rawPath)) {
        targetPath = rawPath
      } else {
        targetPath = await this.requireAllowedWorkspaceDirectory(rawPath)
        assertCurrent()
      }
      const entry = await this.workspaceStore.renameWorkspace(backend, targetPath, String(call.params.title))
      return { path: entry.path, title: entry.title ?? (basename(entry.path) || 'workspace'), updatedAt: entry.updatedAt }
    }

    if (call.method === 'dsh/workspaceDelete') {
      const backend = String(call.params.backend)
      this.requireAcp(backend)
      const rawPath = String(call.params.path)
      const canonical = await realpath(rawPath).catch(() => rawPath)
      assertCurrent()
      await this.workspaceStore.deleteWorkspace(backend, canonical)
      if (canonical !== rawPath) await this.workspaceStore.deleteWorkspace(backend, rawPath)
      return { deleted: true, path: canonical }
    }

    if (call.method === 'dsh/workspaceReorder') {
      const backend = String(call.params.backend)
      this.requireAcp(backend)
      const rawPaths = Array.isArray(call.params.paths) ? call.params.paths.filter((p): p is string => typeof p === 'string') : []
      const { workspaces: persisted } = await this.workspaceStore.listWorkspaces(backend)
      assertCurrent()
      const persistedPaths = new Set(persisted.map(item => item.path))
      const canonicalPaths: string[] = []
      for (const rawPath of rawPaths) {
        const resolved = await realpath(rawPath).catch(() => undefined)
        assertCurrent()
        if (resolved !== undefined && persistedPaths.has(resolved)) {
          canonicalPaths.push(resolved)
        } else if (persistedPaths.has(rawPath)) {
          canonicalPaths.push(rawPath)
        } else {
          const allowed = await this.requireAllowedWorkspaceDirectory(rawPath)
          assertCurrent()
          canonicalPaths.push(allowed)
        }
      }
      const paths = await this.workspaceStore.reorderWorkspaces(backend, canonicalPaths)
      return { paths }
    }

    if (call.method === 'dsh/sessionRename') {
      const backend = String(call.params.backend)
      const sessionId = String(call.params.sessionId)
      const title = String(call.params.title)
      this.requireAcp(backend)
      let knownBackend = this.sessionBackends.get(sessionId) ?? this.sessionCwds.get(sessionId)?.backend
      if (knownBackend === undefined && this.isNativeCatalogBackend(backend)) {
        const resolved = await this.catalogSessionCwd(backend, sessionId).catch(error => {
          if (error instanceof RpcError && error.code === 'ACP_WORKSPACE_UNAVAILABLE') return undefined
          throw error
        })
        assertCurrent()
        if (resolved !== undefined) {
          knownBackend = this.sessionBackends.get(sessionId) ?? this.sessionCwds.get(sessionId)?.backend
        }
      }
      if (knownBackend !== backend) throw new RpcError('INVALID_MESSAGE', 'Unknown session for this ACP backend.')
      await this.workspaceStore.renameSession(backend, sessionId, title)
      assertCurrent()
      this.rememberSessionTitle(sessionId, title, { backend, override: true })
      return { sessionId, title }
    }

    if (call.method === 'dsh/sessionPin') {
      const backend = String(call.params.backend)
      this.requireAcp(backend)
      const pinnedSessionIds = await this.workspaceStore.pinSession(backend, String(call.params.sessionId))
      return { pinnedSessionIds }
    }

    if (call.method === 'dsh/sessionUnpin') {
      const backend = String(call.params.backend)
      this.requireAcp(backend)
      const pinnedSessionIds = await this.workspaceStore.unpinSession(backend, String(call.params.sessionId))
      return { pinnedSessionIds }
    }

    if (call.method === 'dsh/sessionArchive') {
      const sessionId = String(call.params.sessionId)
      if (this.archivingSessions.has(sessionId) || this.opencodeOperations.has(sessionId)) throw new RpcError('ACP_SESSION_BUSY', 'The OpenCode session is busy.')
      this.archivingSessions.add(sessionId)
      try {
        const backend = 'opencode'
        const client = this.requireAcp(backend) as CursorAcpLike & { archiveSession?: (sessionId: string, cwd: string) => Promise<void> }
        const instance = this.backendInstances.get(backend)
        const cwd = await this.catalogSessionCwd(backend, sessionId)
        assertCurrent()
        if (this.closed || this.requireAcp(backend) !== client || this.backendInstances.get(backend) !== instance) throw new RpcError('OPENCODE_ARCHIVE_UNAVAILABLE', 'The OpenCode backend changed. Refresh the session list.')
        if (this.promptsInProgress.has(sessionId) || [...this.approvals.values()].some(item => item.sessionId === sessionId)) throw new RpcError('ACP_SESSION_BUSY', 'Stop the OpenCode reply and resolve its approvals before archiving.')
        if (!client.archiveSession) throw new RpcError('OPENCODE_ARCHIVE_UNAVAILABLE', 'The Host OpenCode adapter does not support native archiving.')
        diagnosticScope.authorized = true
        await client.archiveSession(sessionId, cwd)
        this.invalidateSessionHistory(sessionId)
        if (this.closed || this.requireAcp(backend) !== client || this.backendInstances.get(backend) !== instance) throw new RpcError('OPENCODE_ARCHIVE_UNAVAILABLE', 'The OpenCode backend changed. Refresh the session list to confirm the archive state.')
        const result = { backend, sessionId, archived: true } as const
        this.inboundChain = this.inboundChain.then(async () => {
          if (!this.closed && this.backendInstances.get(backend) === instance) {
            await Promise.allSettled([...this.peers.values()].map(peer => peer.publishArchived(result)))
          }
        })
        await this.inboundChain
        if (this.closed || this.backendInstances.get(backend) !== instance) throw new RpcError('OPENCODE_ARCHIVE_UNAVAILABLE', 'The OpenCode backend changed. Refresh the session list to confirm the archive state.')
        return result
      } finally { this.archivingSessions.delete(sessionId) }
    }

    if (typeof call.params.sessionId === 'string' && this.archivingSessions.has(call.params.sessionId)
      && ['session/load', 'session/prompt', 'dsh/selectModel'].includes(call.method)) throw new RpcError('ACP_SESSION_BUSY', 'The OpenCode session is being archived.')

    const controlId = sessionIdFromParams(call.method, call.params)
    if (controlId && (call.params.backend ?? this.sessionBackends.get(controlId) ?? this.defaultBackend()) === 'opencode'
      && ['session/load', 'session/prompt', 'dsh/selectModel'].includes(call.method)) {
      const client = this.requireAcp('opencode') as CursorAcpLike & { isSessionArchived?: (sessionId: string, cwd: string) => Promise<boolean> }
      if (client.isSessionArchived) {
        const cwd = await this.catalogSessionCwd('opencode', controlId)
        const archived = await client.isSessionArchived(controlId, cwd)
        if (this.closed || this.requireAcp('opencode') !== client) throw new RpcError('OPENCODE_ARCHIVE_UNAVAILABLE', 'The OpenCode backend changed.')
        if (archived) throw new RpcError('ACP_SESSION_ARCHIVED', 'This OpenCode session is archived.')
      }
    }
    assertCurrent()

    if (call.method === 'dsh/directoryList') {
      return this.listDirectory(String(call.params.path))
    }

    if (call.method === 'dsh/workspaceList') {
      const requestedBackend = typeof call.params.backend === 'string' ? call.params.backend : this.defaultBackend()
      const { workspaces: persisted, deletedPaths, manualOrder } = await this.workspaceStore.listWorkspaces(requestedBackend)
      assertCurrent()
      // Keep activity local to the Host. Older clients consume the same rows.
      const activity = new Map<string, number>()
      const byActivity = (a: { path: string }, b: { path: string }) =>
        (activity.get(b.path) ?? 0) - (activity.get(a.path) ?? 0)
      const merged = new Map<string, { path: string; title: string; sessionCount?: number }>()
      for (const item of persisted) {
        const canonical = await this.requireExistingDirectory(item.path).catch(() => undefined)
        assertCurrent()
        if (!canonical || deletedPaths.has(canonical)) continue
        activity.set(canonical, Date.parse(item.updatedAt) || 0)
        merged.set(canonical, { path: canonical, title: item.title ?? (basename(canonical) || 'workspace') })
      }
      if (this.isNativeCatalogBackend(requestedBackend)) {
        const sessions = await this.refreshCatalogSessionsCoalesced(requestedBackend)
        if (requestedBackend === 'cursor') {
          const paths = await this.requireAcp(requestedBackend).listWorkspaces?.() ?? []
          assertCurrent()
          for (const path of paths) {
            const canonical = await this.requireAllowedWorkspaceDirectory(path).catch(() => undefined)
            assertCurrent()
            if (canonical && !deletedPaths.has(canonical) && !merged.has(canonical)) {
              merged.set(canonical, { path: canonical, title: basename(canonical) || 'workspace' })
            }
          }
        }
        for (const item of sessions) {
          if (deletedPaths.has(item.cwd)) continue
          const updatedAt = Date.parse(item.updatedAt ?? '') || 0
          if (updatedAt > (activity.get(item.cwd) ?? 0)) activity.set(item.cwd, updatedAt)
          if (!merged.has(item.cwd)) {
            merged.set(item.cwd, { path: item.cwd, title: basename(item.cwd) || 'workspace' })
          }
        }
        if (merged.size === 0 && deletedPaths.size === 0
          && (requestedBackend === 'opencode' || requestedBackend === 'cursor' || requestedBackend === 'antigravity')) {
          const defaultCandidates = new Set<string>()
          for (const candidate of ['/var/lib/dsh/workspace/ds-harness-remote', '/srv/dsh-workspace', '/var/lib/dsh/local']) {
            const canonical = await this.requireAllowedWorkspaceDirectory(candidate).catch(() => undefined)
            assertCurrent()
            if (canonical && !deletedPaths.has(canonical)) defaultCandidates.add(canonical)
          }
          return [...defaultCandidates].map(path => ({ path, title: basename(path) || 'workspace' }))
        }
        const items = [...merged.values()]
        return manualOrder ? items : items.sort(byActivity)
      }
      const candidates = new Set<string>()
      if (merged.size === 0 && deletedPaths.size === 0) {
        for (const candidate of ['/var/lib/dsh/workspace/ds-harness-remote', '/srv/dsh-workspace', '/var/lib/dsh/local']) {
          const canonical = await this.requireAllowedWorkspaceDirectory(candidate).catch(() => undefined)
          assertCurrent()
          if (canonical && !deletedPaths.has(canonical)) candidates.add(canonical)
        }
      }
      if (requestedBackend === 'antigravity') {
        try {
          const agyDirs = await discoverAntigravityWorkspaces()
          for (const d of agyDirs) {
            if (!deletedPaths.has(d)) candidates.add(d)
          }
        } catch {
          // ignore
        }
      }
      for (const candidate of candidates) {
        if (!deletedPaths.has(candidate) && !merged.has(candidate)) {
          merged.set(candidate, { path: candidate, title: basename(candidate) || 'workspace' })
        }
      }
      const results = await Promise.all([...merged.values()].map(async entry => {
        let sessionCount = entry.sessionCount ?? 0
        if (requestedBackend === 'antigravity') {
          try {
            const sessions = await discoverAntigravitySessions(entry.path, 100)
            sessionCount = sessions.length
            const latest = sessions[0]?.updatedAt
            if (latest !== undefined && latest > (activity.get(entry.path) ?? 0)) activity.set(entry.path, latest)
          } catch {
            // ignore
          }
        }
        return {
          path: entry.path,
          title: entry.title,
          ...(sessionCount > 0 ? { sessionCount } : {}),
        }
      }))
      return manualOrder ? results : results.sort(byActivity)
    }

    if (call.method === 'dsh/sessionList') {
      const limit = typeof call.params.limit === 'number' ? call.params.limit : 30
      const offset = Number(call.params.offset ?? 0)
      const path = String(call.params.path || '')
      const backend = typeof call.params.backend === 'string' ? call.params.backend : this.defaultBackend()
      if (backend === 'antigravity' && !this.isNativeCatalogBackend('antigravity')) {
        // Workspace selection loads history before the user presses New.
        // Prepare one idle process in that directory without awaiting startup.
        if (path.trim() !== '' && call.params.prewarm !== false) {
          const cwd = await this.requireExistingDirectory(path)
          assertCurrent()
          this.requireAcp('antigravity').prewarmSession?.(cwd)
        }
        const paged = call.params.offset !== undefined
        const found = await discoverAntigravitySessions(path, offset + limit + (paged ? 1 : 0))
        const items = found.slice(offset, offset + limit)
        const cwd = path ? await this.requireExistingDirectory(path) : undefined
        assertCurrent()
        if (cwd) {
          for (const { conversationId } of items) {
            const bound = this.sessionBackends.get(conversationId)
            const known = this.sessionCwds.get(conversationId)
            if ((bound !== undefined && bound !== backend) || (known && (known.backend !== backend || known.cwd !== cwd))) {
              throw new RpcError('ACP_SESSION_COLLISION', 'The session has conflicting workspace bindings.')
            }
            this.sessionCwds.set(conversationId, { backend, cwd })
          }
        }
        const titles = await this.workspaceStore.getSessionTitles(backend)
        assertCurrent()
        for (const item of items) {
          const overridden = titles.get(item.conversationId)
          if (overridden !== undefined) {
            this.rememberSessionTitle(item.conversationId, overridden, { backend, override: true })
          } else {
            this.rememberSessionTitle(item.conversationId, item.title, { backend })
          }
        }
        this.logger.debug('ACP session list fetched', { count: items.length })
        return {
          ...(paged ? { hasMore: found.length > offset + limit } : {}),
          items: items.map(item => ({
            ...item,
            ...(cwd ? { cwd } : {}),
            ...(titles.has(item.conversationId) ? { title: titles.get(item.conversationId), titleOverridden: true } : {}),
          })),
        }
      }
      if (this.isNativeCatalogBackend(backend)) {
        const cwd = path ? await this.requireExistingDirectory(path) : undefined
        const sessions = cwd === undefined
          ? await this.refreshCatalogSessionsCoalesced(backend)
          : await this.listCatalogSessions(backend, cwd)
        const titles = await this.workspaceStore.getSessionTitles(backend)
        assertCurrent()
        for (const item of sessions) {
          const overridden = titles.get(item.sessionId)
          if (overridden !== undefined) {
            this.rememberSessionTitle(item.sessionId, overridden, { backend, override: true })
          }
        }
        if (call.params.prewarm !== false && sessions.length > 0) {
          this.requireAcp(backend).prewarmHistory?.()
        }
        sessions.sort((a, b) => (Date.parse(b.updatedAt ?? '') || 0) - (Date.parse(a.updatedAt ?? '') || 0)
          || a.sessionId.localeCompare(b.sessionId))
        const pinnedSessionIds = await this.workspaceStore.getPinnedSessions(backend)
        return {
          ...(call.params.offset === undefined ? {} : { hasMore: sessions.length > offset + limit }),
          items: sessions.slice(offset, offset + limit).map(item => ({
            conversationId: item.sessionId,
            title: titles.get(item.sessionId) ?? (backend === 'opencode' && this.emptyOpencodeSessions.has(item.sessionId)
              && !normalizeSessionTitle(item.title, backend) ? '' : item.title ?? 'Untitled Session'),
            ...(titles.has(item.sessionId) ? { titleOverridden: true } : {}),
            createdAt: Date.parse(item.updatedAt ?? '') || 0,
            updatedAt: Date.parse(item.updatedAt ?? '') || 0,
            cwd: item.cwd,
          })),
          ...(backend === 'opencode' || pinnedSessionIds.length > 0 ? { pinnedSessionIds } : {}),
        }
      }
      return { items: [], ...(call.params.offset === undefined ? {} : { hasMore: false }) }
    }

    if (call.method === 'dsh/sessionHistory') {
      const { rawSessionId, parsedPrefix, conversationId, boundBackend, backend } = this.resolveHistoryTarget(call.params)
      if ((boundBackend !== undefined && boundBackend !== backend)
        || (parsedPrefix && parsedPrefix.backend !== backend)) {
        throw new RpcError('INVALID_MESSAGE', 'The ACP session backend does not match.')
      }
      const beforeSeq = typeof call.params.beforeSeq === 'number' ? call.params.beforeSeq : undefined
      const maxMessages = typeof call.params.maxMessages === 'number' ? call.params.maxMessages : undefined
      const paginated = beforeSeq !== undefined || maxMessages !== undefined
      this.requireAcp(backend)
      const persistedPreset = this.sessionPermissions.get(conversationId)
        ?? await this.workspaceStore.getSessionPermission(conversationId)
      if (persistedPreset) this.sessionPermissions.set(conversationId, persistedPreset)
      if (this.isNativeCatalogBackend(backend)) {
        const cwd = await this.catalogSessionCwd(backend, conversationId)
        assertCurrent()
        diagnosticScope.authorized = true
        // History uses an isolated reader and must neither require nor claim
        // the live session's control ownership.
        const client = this.requireAcp(backend) as CursorAcpLike & {
          history?: (sessionId: string, cwd: string, signal?: AbortSignal, beforeSeq?: number) => Promise<unknown[]>
        }
        if (!client.history) {
          if (scoped) throw new RpcError('ACP_HISTORY_UNAVAILABLE', 'This backend cannot read session history.')
          return {
            events: [],
            ...(paginated ? { hasMore: false } : {}),
            running: this.hasTurnInFlight(conversationId),
            ...(persistedPreset ? { permissionPreset: persistedPreset } : {}),
          }
        }
        const cacheKey = `${backend}:${conversationId}`
        let fullEvents: unknown[]
        let cachedMeta: AcpHistoryMetadata | undefined
        const replayBefore = backend === 'antigravity' && paginated ? beforeSeq ?? Number.MAX_SAFE_INTEGER : undefined
        const cached = paginated && beforeSeq !== undefined
          ? this.getPagedHistoryCache(cacheKey, client, conversationId, cwd)
          : undefined
        if (cached !== undefined && (replayBefore === undefined || (acpHistoryEventSeq(cached.events[0]) ?? 0) < replayBefore)) {
          fullEvents = cached.events
          cachedMeta = cached.metadata ?? client.lastHistoryMetadata?.(conversationId)
        } else {
          const read = await this.readCatalogHistory(
            backend, client, client.history.bind(client), conversationId, cwd, assertCurrent, historySignal, replayBefore,
          )
          fullEvents = read.events
          if (backend === 'opencode' && fullEvents.length) this.emptyOpencodeSessions.delete(conversationId)
          if (!this.backendHistoryChains.has(backend)) client.prewarmHistory?.()
          if (this.isHistoryEpochValid(conversationId, read.readEpoch)) {
            cachedMeta = read.metadata
            if (paginated && (replayBefore === undefined || beforeSeq === undefined)) {
              this.setPagedHistoryCache(cacheKey, {
                readEpoch: read.readEpoch, client, cwd, events: fullEvents, metadata: cachedMeta,
              })
            }
          }
        }
        const page = paginated ? sliceAcpHistoryEvents(fullEvents, beforeSeq, maxMessages) : undefined
        const events = page ? page.events : fullEvents
        const nonEmptyModes = cachedMeta?.modes && Array.isArray(cachedMeta.modes.availableModes) && cachedMeta.modes.availableModes.length > 0
          ? cachedMeta.modes
          : undefined
        return {
          events,
          ...(page ? { hasMore: page.hasMore || (replayBefore !== undefined && (page.oldestSeq ?? 0) > 0), ...(page.oldestSeq !== undefined ? { oldestSeq: page.oldestSeq } : {}) } : {}),
          running: this.hasTurnInFlight(conversationId),
          ...(persistedPreset ? { permissionPreset: persistedPreset } : {}),
          ...(cachedMeta?.models !== undefined ? { models: cachedMeta.models } : {}),
          ...(nonEmptyModes ? { modes: nonEmptyModes } : {}),
          ...(cachedMeta?.commands && cachedMeta.commands.length > 0 ? { commands: cachedMeta.commands } : {}),
          ...(cachedMeta?.contextUsage !== undefined ? { contextUsage: cachedMeta.contextUsage } : {}),
        }
      }
      if (backend !== 'antigravity') {
        return {
          events: [],
          ...(paginated ? { hasMore: false } : {}),
          running: this.hasTurnInFlight(conversationId),
        }
      }
      if (paginated) {
        historySignal?.throwIfAborted()
        const page = await loadTranscriptPage(conversationId, rawSessionId, {
          ...(beforeSeq !== undefined ? { beforeSeq } : {}),
          ...(maxMessages !== undefined ? { maxMessages } : {}),
          signal: historySignal,
        })
        historySignal?.throwIfAborted()
        assertCurrent()
        this.logger.debug('ACP session history fetched', {
          sessionId: shortSessionId(rawSessionId),
          eventCount: page.events.length,
        })
        return {
          events: page.events,
          hasMore: page.hasMore,
          ...(page.oldestSeq !== undefined ? { oldestSeq: page.oldestSeq } : {}),
          running: this.hasTurnInFlight(conversationId),
          ...(persistedPreset ? { permissionPreset: persistedPreset } : {}),
        }
      }
      historySignal?.throwIfAborted()
      const events = await loadTranscriptEvents(conversationId, rawSessionId, undefined, { signal: historySignal })
      historySignal?.throwIfAborted()
      assertCurrent()
      this.logger.debug('ACP session history fetched', {
        sessionId: shortSessionId(rawSessionId),
        eventCount: events.length,
      })
      return {
        events,
        running: this.hasTurnInFlight(conversationId),
        ...(persistedPreset ? { permissionPreset: persistedPreset } : {}),
      }
    }

    if (call.method === 'session/new') {
      const requestedBackend = typeof call.params.backend === 'string'
        ? call.params.backend
        : this.defaultBackend()
      const cwd = await this.requireAllowedWorkspaceDirectory(String(call.params.cwd), requestedBackend)
      assertCurrent()
      const acp = this.requireAcp(requestedBackend)
      diagnosticScope.authorized = true
      const result = await acp.call('session/new', {
        cwd,
        mcpServers: hostMcpServers,
        ...(typeof call.params.mode === 'string' ? { mode: call.params.mode } : {}),
      })
      assertCurrent()
      const sessionId = readSessionId(result)
      if (sessionId !== undefined) {
        const bound = this.sessionBackends.get(sessionId)
        if (this.sessionOwners.has(sessionId) || this.sessionCwds.has(sessionId) || (bound !== undefined && bound !== requestedBackend)) {
          throw new RpcError('ACP_SESSION_COLLISION', 'The ACP backend returned an existing session identifier.')
        }
        this.sessionOwners.set(sessionId, connectionId)
        if (requestedBackend === 'opencode') {
          this.emptyOpencodeSessions.add(sessionId)
          if (this.emptyOpencodeSessions.size > MAX_SESSION_TITLE_ENTRIES) {
            this.emptyOpencodeSessions.delete(this.emptyOpencodeSessions.values().next().value!)
          }
        }
        this.sessionBackends.set(sessionId, requestedBackend)
        this.sessionCwds.set(sessionId, { backend: requestedBackend, cwd })
        if (isRecord(result)) this.rememberSessionTitle(sessionId, result.title, { backend: requestedBackend })
      }
      return sanitizeSessionResult(result)
    }

    const sessionId = sessionIdFromParams(call.method, call.params)
    if (sessionId !== undefined && call.method !== 'session/load' && call.method !== 'dsh/toolCall') this.requireSessionAccess(connectionId, sessionId, call.method)

    if (call.method === 'dsh/toolCall') {
      const toolBackend = String(call.params.backend)
      await this.resolveAuthorizedSessionCwd(connectionId, this.peers.get(connectionId), toolBackend, sessionId!)
      assertCurrent()
      return this.tools(connectionId).call(sessionId!, toolBackend, String(call.params.endpoint), call.params.args as Record<string, unknown>)
    }

    if (call.method === 'session/prompt') {
      const selected = this.sessionBackends.get(sessionId!)
      const requested = typeof call.params.backend === 'string' ? call.params.backend : selected ?? this.defaultBackend()
      if (selected !== undefined && selected !== requested) throw new RpcError('INVALID_MESSAGE', 'The ACP session backend does not match.')
      const client = this.requireAcp(requested)
      const supportsImages = requested !== 'copilot' && (requested === 'antigravity'
        || requested === 'hermes'
        || requested === 'kimi'
        || client.capabilities?.()?.promptCapabilities?.image === true)
      if (Array.isArray(call.params.prompt) && call.params.prompt.some(part => isRecord(part) && part.type === 'image') && !supportsImages) {
        throw new RpcError('METHOD_NOT_ALLOWED', 'This ACP backend does not accept image prompts.')
      }
      const disallowedCommand = findDisallowedBackendPromptCommand(requested, call.params.prompt)
      if (disallowedCommand) {
        throw new RpcError('METHOD_NOT_ALLOWED', `The Copilot ACP slash command /${disallowedCommand} is disabled.`)
      }
      if (sessionId !== undefined && !this.sessionPermissions.has(sessionId)) {
        const persistedPreset = await this.workspaceStore.getSessionPermission(sessionId)
        assertCurrent()
        if (persistedPreset) this.sessionPermissions.set(sessionId, persistedPreset)
      }
      this.sessionBackends.set(sessionId!, requested)
    }

    if (call.method === 'session/load') {
      const boundBackend = sessionId !== undefined ? this.sessionBackends.get(sessionId) : undefined
      if (typeof call.params.backend !== 'string') throw new RpcError('INVALID_MESSAGE', 'Session load requires an explicit backend.')
      const targetBackend = call.params.backend
      if (this.isPerSessionIsolatedBackend(targetBackend) && this.promptsInProgress.has(sessionId!)) {
        throw new RpcError('PROMPT_IN_PROGRESS', 'An ACP reply is already in progress.')
      }
      if (boundBackend !== undefined && targetBackend !== boundBackend) {
        throw new RpcError('INVALID_MESSAGE', 'The ACP session backend does not match.')
      }
      if (this.requiresCatalogCwd(targetBackend)) await this.catalogSessionCwd(targetBackend, sessionId!)
      else if (this.isNativeCatalogBackend(targetBackend) && !this.sessionCwds.has(sessionId!)) {
        await this.refreshCatalogSessionsCoalesced(targetBackend).catch(() => undefined)
      }
      assertCurrent()
      const existingOwner = this.sessionOwners.get(sessionId!)
      if (existingOwner !== undefined && existingOwner !== connectionId) {
        throw new RpcError('CURSOR_SESSION_OWNED', 'Another Remote connection owns this session.')
      }
      const acp = this.requireAcp(targetBackend)
      diagnosticScope.authorized = true
      const result = await acp.call(call.method, { ...call.params, ...(sessionId && this.sessionCwds.get(sessionId) ? { cwd: this.sessionCwds.get(sessionId)!.cwd, mcpServers: [] } : {}) }, ACP_HISTORY_LOAD_TIMEOUT_MS)
      assertCurrent()
      const loadedId = readSessionId(result) ?? sessionId
      if (loadedId !== undefined) {
        const currentOwner = this.sessionOwners.get(loadedId)
        if (currentOwner !== undefined && currentOwner !== connectionId) {
          throw new RpcError('CURSOR_SESSION_OWNED', 'Another Remote connection owns this session.')
        }
        const currentBackend = this.sessionBackends.get(loadedId)
        if (loadedId !== sessionId || (currentBackend !== undefined && currentBackend !== targetBackend)) {
          throw new RpcError('ACP_SESSION_COLLISION', 'The ACP backend returned a different session identifier.')
        }
        let persistedPreset: string | undefined
        let persistedTitle: string | undefined
        if (!this.sessionPermissions.has(loadedId) || !this.sessionTitleOverrides.has(loadedId)) {
          if (!this.sessionPermissions.has(loadedId)) {
            persistedPreset = await this.workspaceStore.getSessionPermission(loadedId)
          }
          if (!this.sessionTitleOverrides.has(loadedId)) {
            persistedTitle = (await this.workspaceStore.getSessionTitles(targetBackend)).get(loadedId)
          }
          assertCurrent()
          const postOwner = this.sessionOwners.get(loadedId)
          if (postOwner !== undefined && postOwner !== connectionId) {
            throw new RpcError('CURSOR_SESSION_OWNED', 'Another Remote connection owns this session.')
          }
          const postBackend = this.sessionBackends.get(loadedId)
          if (postBackend !== undefined && postBackend !== targetBackend) {
            throw new RpcError('ACP_SESSION_COLLISION', 'The ACP backend returned a different session identifier.')
          }
        }
        this.sessionOwners.set(loadedId, connectionId)
        this.sessionBackends.set(loadedId, targetBackend)
        if (persistedPreset) this.sessionPermissions.set(loadedId, persistedPreset)
        if (isRecord(result)) this.rememberSessionTitle(loadedId, result.title, { backend: targetBackend })
        if (persistedTitle) this.rememberSessionTitle(loadedId, persistedTitle, { backend: targetBackend, override: true })
      }
      return sanitizeSessionResult(result)
    }

    if (isSessionMutation(call.method) && sessionId !== undefined) {
      this.requireSessionOwner(connectionId, sessionId)
    }

    const metadataField = call.method === 'dsh/sessionModels' ? 'models'
      : call.method === 'dsh/sessionModes' ? 'modes'
        : call.method === 'dsh/sessionCommands' ? 'commands' : undefined
    if (metadataField !== undefined || call.method === 'dsh/selectModel' || call.method === 'session/set_mode') {
      const preloadBackend = typeof call.params.backend === 'string'
        ? call.params.backend
        : (sessionId ? this.sessionBackends.get(sessionId) : undefined)
      if (preloadBackend !== undefined && sessionId !== undefined) {
        const strict = this.requiresCatalogCwd(preloadBackend)
        if (strict && metadataField !== 'commands') this.requireSessionOwner(connectionId, sessionId)
        const cwd = strict && metadataField !== 'commands' ? await this.catalogSessionCwd(preloadBackend, sessionId) : undefined
        assertCurrent()
        const acp = this.requireAcp(preloadBackend)
        if (metadataField !== undefined && acp.isSessionLoaded?.(sessionId) === false) {
          const entry = this.sessionCwds.get(sessionId)
          const paged = entry?.backend === preloadBackend
            ? this.getPagedHistoryCache(`${preloadBackend}:${sessionId}`, acp, sessionId, entry.cwd)?.metadata
            : undefined
          const cached = acp.lastHistoryMetadata?.(sessionId)?.[metadataField] ?? paged?.[metadataField]
          if (metadataField === 'commands') return { commands: cached ?? [] }
          if (cached !== undefined) return cached
        }
        if (cwd !== undefined) {
          diagnosticScope.authorized = true
          await acp.call('session/load', { sessionId, cwd, mcpServers: [] }, ACP_HISTORY_LOAD_TIMEOUT_MS)
          assertCurrent()
        } else if (preloadBackend === 'cursor' && metadataField !== 'commands') {
          if (!this.sessionCwds.has(sessionId) && this.isNativeCatalogBackend('cursor')) {
            await this.refreshCatalogSessionsCoalesced('cursor').catch(() => undefined)
            assertCurrent()
          }
          const entry = this.sessionCwds.get(sessionId)
          if (entry?.backend === 'cursor') {
            this.requireSessionOwner(connectionId, sessionId)
            diagnosticScope.authorized = true
            await acp.call('session/load', { sessionId, cwd: entry.cwd, mcpServers: [] }, ACP_HISTORY_LOAD_TIMEOUT_MS)
            assertCurrent()
          }
        }
      }
    }

    if (call.method === 'dsh/selectModel') {
      if (this.promptsInProgress.has(sessionId!)) throw new RpcError('PROMPT_IN_PROGRESS', 'Stop the ACP reply before changing its model.')
      const session = this.sessionCwds.get(sessionId!)
      if (!session || session.backend !== call.params.backend) {
        throw new RpcError('ACP_WORKSPACE_UNAVAILABLE', 'The ACP session has no trusted workspace.')
      }
      // Resume straight into the target model. Loading the old model first
      // starts a second CLI process that would immediately be discarded.
      diagnosticScope.authorized = true
      const result = await this.requireAcp(session.backend).call(call.method, { ...call.params, cwd: session.cwd })
      assertCurrent()
      this.sessionBackends.set(sessionId!, session.backend)
      this.invalidateSessionHistory(sessionId!)
      return sanitizeSessionResult(result)
    }

    if (call.method === 'session/set_mode') {
      if (this.promptsInProgress.has(sessionId!)) throw new RpcError('PROMPT_IN_PROGRESS', 'Stop the ACP reply before changing its mode.')
      const backend = typeof call.params.backend === 'string' ? call.params.backend : this.sessionBackends.get(sessionId!) ?? this.defaultBackend()
      const acp = this.requireAcp(backend)
      diagnosticScope.authorized = true
      const result = await acp.call('session/set_mode', { sessionId, modeId: call.params.modeId })
      assertCurrent()
      const token = acp.sessionLoadToken?.(sessionId!)
      const preset = this.sessionPermissions.get(sessionId!)
      if (token && preset) this.appliedPermissionPresets.set(token, preset)
      this.invalidateSessionHistory(sessionId!)
      return sanitizeSessionResult(result)
    }

    if (call.method === 'dsh/sessionModes' || call.method === 'dsh/sessionCommands') {
      const backend = typeof call.params.backend === 'string' ? call.params.backend : this.sessionBackends.get(sessionId!) ?? this.defaultBackend()
      diagnosticScope.authorized = true
      return this.requireAcp(backend).call(call.method, { sessionId })
    }

    if (call.method === 'session/fork') {
      if (this.promptsInProgress.has(sessionId!)) throw new RpcError('PROMPT_IN_PROGRESS', 'Stop the ACP reply before forking the session.')
      const backend = typeof call.params.backend === 'string' ? call.params.backend : this.sessionBackends.get(sessionId!) ?? this.defaultBackend()
      const acp = this.requireAcp(backend)
      const caps = acp.capabilities?.()
      if (!caps?.sessionCapabilities?.fork) {
        throw new RpcError('METHOD_NOT_ALLOWED', `The ${backend} ACP backend does not support session fork.`)
      }
      const messageId = typeof call.params.messageId === 'string' ? call.params.messageId.trim() : undefined
      if (messageId !== undefined && (backend !== 'antigravity' || !(caps.sessionCapabilities?.resume === true || caps.antigravity !== undefined))) {
        throw new RpcError('METHOD_NOT_ALLOWED', 'Per-message session fork is not supported by this ACP backend.')
      }
      if (!this.sessionCwds.has(sessionId!)) {
        if (this.requiresCatalogCwd(backend)) {
          await this.catalogSessionCwd(backend, sessionId!)
        } else if (this.isNativeCatalogBackend(backend)) {
          await this.refreshCatalogSessionsCoalesced(backend).catch(() => undefined)
        }
        assertCurrent()
      }
      const session = this.sessionCwds.get(sessionId!)
      diagnosticScope.authorized = true
      if (session?.backend === backend && acp.isSessionLoaded?.(sessionId!) === false) {
        await acp.call('session/load', { sessionId, cwd: session.cwd, mcpServers: [] }, ACP_HISTORY_LOAD_TIMEOUT_MS)
        assertCurrent()
      }
      const result = await acp.call('session/fork', {
        sessionId,
        ...(session ? { cwd: session.cwd } : {}),
        ...(messageId !== undefined ? { _meta: { jetbrains: { air: { fork: { messageId } } } } } : {}),
      })
      assertCurrent()
      const forkedId = readSessionId(result)
      if (forkedId !== undefined) {
        this.sessionOwners.set(forkedId, connectionId)
        this.sessionBackends.set(forkedId, backend)
        if (session) this.sessionCwds.set(forkedId, { backend, cwd: session.cwd })
        if (isRecord(result)) this.rememberSessionTitle(forkedId, result.title, { backend })
      }
      return sanitizeSessionResult(result)
    }

    if (call.method === 'dsh/selectPermission') {
      this.requireSessionOwner(connectionId, sessionId!)
      const preset = typeof call.params.preset === 'string' ? call.params.preset : undefined
      if (preset !== 'workspace-write' && preset !== 'danger-full-access') {
        throw new RpcError('INVALID_MESSAGE', 'Unknown permission preset.')
      }
      const backend = typeof call.params.backend === 'string' ? call.params.backend : this.sessionBackends.get(sessionId!)
      const boundBackend = this.sessionBackends.get(sessionId!)
      if (boundBackend !== undefined && boundBackend !== backend) throw new RpcError('INVALID_MESSAGE', 'The ACP session backend does not match.')
      const client = backend === undefined ? undefined : this.backendInstances.get(backend)?.client
      if (backend !== undefined && client?.isSessionLoaded?.(sessionId!) === false) {
        const cwd = await this.catalogSessionCwd(backend, sessionId!)
        assertCurrent()
        await client.call('session/load', { sessionId, cwd, mcpServers: [] }, ACP_HISTORY_LOAD_TIMEOUT_MS)
        assertCurrent()
      }
      // Revoke automatic decisions immediately. Never grant them before
      // a compatible native mode switch has succeeded.
      if (preset === 'workspace-write') this.sessionPermissions.set(sessionId!, preset)
      const token = client?.sessionLoadToken?.(sessionId!)
      if (token) this.appliedPermissionPresets.delete(token)
      try {
        if (preset === 'workspace-write') await this.workspaceStore.setSessionPermission(sessionId!, preset)
        assertCurrent()
        if (backend) await this.syncPermissionModeIfCompatible(backend, sessionId!, preset)
        assertCurrent()
        if (preset === 'danger-full-access') await this.workspaceStore.setSessionPermission(sessionId!, preset)
        assertCurrent()
        this.sessionPermissions.set(sessionId!, preset)
        if (token) this.appliedPermissionPresets.set(token, preset)
      } finally {
        this.invalidateSessionHistory(sessionId!)
      }
      return { preset }
    }

    // session/prompt blocks until the upstream turn ends. Returning that RPC
    // only after completion prevents some Client transports from delivering
    // interleaved agent.acp.frame events (Android stays on "正在回复" with no
    // thought/text). Accept immediately and finish via stream updates.
    if (call.method === 'session/prompt' && sessionId !== undefined) {
      if (this.promptsInProgress.has(sessionId)) throw new RpcError('PROMPT_IN_PROGRESS', 'An ACP reply is already in progress.')
      this.invalidateSessionHistory(sessionId)
      const backend = this.sessionBackends.get(sessionId) ?? this.defaultBackend()
      const { _meta: promptMeta, ...upstreamPromptParams } = call.params
      const clientRequestId = isRecord(promptMeta) && typeof promptMeta['openandroidintelligence/clientRequestId'] === 'string'
        ? promptMeta['openandroidintelligence/clientRequestId']
        : undefined
      const task: PromptTask = {
        backend,
        client: this.requireAcp(backend),
        turnId: randomUUID(),
        ...(clientRequestId !== undefined
          ? { origin: { connectionId, peer: this.peers.get(connectionId), clientRequestId } }
          : {}),
      }
      this.promptsInProgress.set(sessionId, task)
      this.cancelledSessions.delete(sessionId)
      const preparationBackend = this.sessionBackends.get(sessionId)
      const supportsRetention = task.client.sessionLoadToken !== undefined
      if (preparationBackend && (scoped || this.requiresPrePromptLoad(preparationBackend)
        || task.client.isSessionLoaded?.(sessionId) === false || (supportsRetention && this.sessionPermissions.has(sessionId)))) {
        const waiter = preparationBackend === 'opencode' ? new AbortController() : undefined
        const preparation = { cancelled: false, turnId: task.turnId, waiter }
        this.preparingPrompts.set(sessionId, preparation)
        try {
          const cwd = await raceCatalogWithAbort(this.catalogSessionCwd(preparationBackend, sessionId), waiter?.signal)
          if (preparation.cancelled) return { accepted: false, stopReason: 'cancelled' }
          assertCurrent()
          diagnosticScope.authorized = true
          const load = task.client.call('session/load', { sessionId, cwd, mcpServers: hostMcpServers }, ACP_HISTORY_LOAD_TIMEOUT_MS)
          await raceCatalogWithAbort(load, waiter?.signal)
          assertCurrent()
          const preset = this.sessionPermissions.get(sessionId)
          const token = task.client.sessionLoadToken?.(sessionId)
          if (!preparation.cancelled && token && (preset === 'workspace-write' || preset === 'danger-full-access')
            && this.appliedPermissionPresets.get(token) !== preset) {
            await this.syncPermissionModeIfCompatible(backend, sessionId, preset)
            assertCurrent()
            this.appliedPermissionPresets.set(token, preset)
          }
          if (preparation.cancelled) return { accepted: false, stopReason: 'cancelled' }
          assertCurrent()
        } catch (error) {
          if (preparation.cancelled) return { accepted: false, stopReason: 'cancelled' }
          if (this.promptsInProgress.get(sessionId) === task) this.promptsInProgress.delete(sessionId)
          throw error
        } finally {
          if (this.preparingPrompts.get(sessionId) === preparation) {
            this.preparingPrompts.delete(sessionId)
            if (preparation.cancelled && this.promptsInProgress.get(sessionId) === task) this.promptsInProgress.delete(sessionId)
          }
        }
      }
      const ownerPeer = this.peers.get(connectionId)
      if (ownerPeer !== undefined && !ownerPeer.hasStreamFor(sessionId)) {
        this.logger?.warn('Cursor prompt started without an open ACP stream', {
          sessionId: shortSessionId(sessionId),
        })
      }
      let started = false
      let turnDiffStarted = false
      try {
        let persistedTitle: string | undefined
        if (!this.sessionTitleOverrides.has(sessionId)) {
          persistedTitle = (await this.workspaceStore.getSessionTitles(backend)).get(sessionId)
        }
        if (this.promptsInProgress.get(sessionId) !== task || this.cancelledSessions.has(sessionId) || this.closed) {
          return { accepted: false, stopReason: 'cancelled' }
        }
        assertCurrent()
        if (persistedTitle !== undefined) {
          this.rememberSessionTitle(sessionId, persistedTitle, { backend, override: true })
        } else if (!this.sessionTitles.has(sessionId)) {
          const fallbackTitle = extractPromptFallbackTitle(upstreamPromptParams.prompt)
          if (fallbackTitle !== undefined) {
            this.rememberSessionTitle(sessionId, fallbackTitle, { backend, fromPrompt: true })
          }
        }
        turnDiffStarted = true
        await raceTurnStarting(this.turnDiff, `${backend}:${sessionId}`, task.turnId)
        if (this.promptsInProgress.get(sessionId) !== task || this.cancelledSessions.has(sessionId) || this.closed) {
          return { accepted: false, stopReason: 'cancelled' }
        }
        assertCurrent()
        this.turnCatchUp.set(sessionId, [])
        if (backend === 'opencode') this.emptyOpencodeSessions.delete(sessionId)
        this.attention?.onSessionRunning(this.attentionSessionInfo(backend, sessionId))
        started = true
        void this.runPromptInBackground(sessionId, upstreamPromptParams, task)
        return { accepted: true, stopReason: 'in_progress', turnId: task.turnId }
      } finally {
        if (!started) {
          if (this.promptsInProgress.get(sessionId) === task) this.promptsInProgress.delete(sessionId)
          if (turnDiffStarted) this.turnDiff?.onTurnEnded(`${backend}:${sessionId}`, 'stopped', task.turnId)
        }
      }
    }

    if (call.method === 'session/cancel' && sessionId !== undefined) {
      this.invalidateSessionHistory(sessionId)
      this.cancelledSessions.add(sessionId)
      const cancelBackend = this.sessionBackends.get(sessionId)
      const preparation = this.preparingPrompts.get(sessionId)
      if (preparation) {
        // No turn exists upstream yet. Do not send a late cancel into a retry
        // sharing this load: cancel only this preparation identity.
        preparation.cancelled = true
        // Release the prompt reservation without cancelling another caller's shared load.
        preparation.waiter?.abort()
        this.preparingPrompts.delete(sessionId)
        this.promptsInProgress.delete(sessionId)
        if (cancelBackend !== undefined) {
          this.pendingCatalogRefresh.delete(cancelBackend)
          this.attention?.onSessionCancelled('acp', `${cancelBackend}:${sessionId}`, cancelBackend)
          this.turnDiff?.onTurnEnded(`${cancelBackend}:${sessionId}`, 'stopped', preparation.turnId)
        }
        return { stopReason: 'cancelled' }
      }
      const pending = [...this.approvals].filter(([, approval]) => approval.sessionId === sessionId && approval.backend === cancelBackend)
      for (const [handle, approval] of pending) {
        this.deleteApproval(handle)
        this.attention?.onInteractionResolved(acpApprovalItemId(approval.backend, handle))
      }
      if (pending.length > 0) this.scheduleApprovalExpiry()
      if (cancelBackend !== undefined) this.attention?.onSessionCancelled('acp', `${cancelBackend}:${sessionId}`, cancelBackend)
      // Send cancellation before rejecting approvals: rejecting a blocked tool first
      // can otherwise complete the turn as end_turn before upstream sees cancel.
      try {
        diagnosticScope.authorized = true
        return sanitizeSessionResult(await this.requireAcp(cancelBackend).call(call.method, { sessionId }))
      } finally {
        await Promise.all(pending.map(([, approval]) => approval.client.respondError(approval.upstreamId, -32800, 'ACP session cancelled.').catch(() => undefined)))
      }
    }
    const sessionBackend = sessionId !== undefined ? this.sessionBackends.get(sessionId) : undefined
    if (sessionId !== undefined) diagnosticScope.authorized = true
    return sanitizeSessionResult(await this.requireAcp(typeof call.params.backend === 'string' ? call.params.backend : sessionBackend).call(call.method, call.params))
  }

  private async runPromptInBackground(sessionId: string, params: unknown, task: PromptTask): Promise<void> {
    // A turn belongs to the session, not to the adapter that ran it: a retry may
    // replace the crashed client while the inbound queue drains.
    const accepted = () => !this.closed && this.promptsInProgress.get(sessionId) === task
    const current = () => accepted() && !this.pendingReconfiguration.has(task.backend)
      && this.backendInstances.get(task.backend)?.client === task.client
    const publicSessionId = `${task.backend}:${sessionId}`
    let turnDiffEnded = false
    const endTurnDiff = (outcome: WorkspaceGitTurnOutcome) => {
      if (turnDiffEnded) return
      turnDiffEnded = true
      this.turnDiff?.onTurnEnded(publicSessionId, outcome, task.turnId)
    }
    try {
      const result = await task.client.call('session/prompt', params)
      // Cursor emits final session/update lines before the JSON-RPC result.
      // Those notifications are queued on inboundChain; drain it before we
      // snapshot catch-up or the Client only sees an empty prompt_completed.
      await this.inboundChain
      if (!current()) {
        endTurnDiff('stopped')
        return
      }
      const stopReason = isRecord(result) && typeof result.stopReason === 'string'
        ? result.stopReason
        : 'end_turn'
      const primaryUsage = isRecord(result) ? sanitizeUsage(result.usage) : undefined
      const turnUsage = isRecord(result) && isRecord(result._meta) && isRecord(result._meta.antigravity)
        ? sanitizeUsage(result._meta.antigravity.turnUsage)
        : undefined
      const usage = primaryUsage !== undefined || turnUsage !== undefined
        ? { ...turnUsage, ...primaryUsage }
        : undefined
      const catchUp = takeTurnCatchUp(this.turnCatchUp, sessionId)
      this.logger.debug('ACP prompt finished', {
        sessionId: shortSessionId(sessionId),
        stopReason,
        catchUp: catchUp.length,
      })
      await this.publishPromptTerminal(sessionId, task, {
        sessionUpdate: 'prompt_completed',
        stopReason,
        ...(usage ? { usage } : {}),
      }, catchUp)
      if (stopReason === 'cancelled' || this.cancelledSessions.has(sessionId)) {
        endTurnDiff('stopped')
        this.attention?.onSessionCancelled('acp', `${task.backend}:${sessionId}`, task.backend)
      } else {
        endTurnDiff('completed')
        this.attention?.onSessionCompleted({
          ...this.attentionSessionInfo(task.backend, sessionId),
          failed: false,
        })
      }
    } catch (error) {
      if (!accepted()) {
        endTurnDiff('failed')
        return
      }
      this.logger?.warn('ACP session/prompt failed', { code: errorCode(error) })
      await this.inboundChain.catch(() => undefined)
      if (!accepted()) {
        endTurnDiff('failed')
        return
      }
      const catchUp = takeTurnCatchUp(this.turnCatchUp, sessionId)
      const upstreamError = readSessionUpstreamFailure(error)
      await this.publishPromptTerminal(sessionId, task, {
        sessionUpdate: 'prompt_failed',
        code: errorCode(error),
        ...(upstreamError ? { error: upstreamError } : {}),
      }, catchUp).catch(() => undefined)
      endTurnDiff('failed')
      this.attention?.onSessionCompleted({
        ...this.attentionSessionInfo(task.backend, sessionId),
        failed: true,
        summary: errorCode(error),
      })
    } finally {
      endTurnDiff('stopped')
      if (this.promptsInProgress.get(sessionId) === task) {
        this.promptsInProgress.delete(sessionId)
        this.invalidateSessionHistory(sessionId)
        // The Client has now been told how the turn ended, so a session whose
        // adapter died can be closed instead of waiting for a producer.
        if (!this.isSessionBackendReady(sessionId)) await this.failSessionStreams(sessionId)
      }
    }
  }

  private invalidateSessionHistory(sessionId: string): void {
    const invalidationEpoch = ++this.historyEpoch
    this.historyInvalidatedAt.delete(sessionId)
    this.historyInvalidatedAt.set(sessionId, invalidationEpoch)
    while (this.historyInvalidatedAt.size > 256) {
      const oldestKey = this.historyInvalidatedAt.keys().next().value
      if (oldestKey === undefined) break
      const oldestEpoch = this.historyInvalidatedAt.get(oldestKey) ?? 0
      this.minValidHistoryEpoch = Math.max(this.minValidHistoryEpoch, oldestEpoch)
      this.historyInvalidatedAt.delete(oldestKey)
    }
    for (const key of this.pagedHistoryCache.keys()) {
      if (key.endsWith(`:${sessionId}`)) this.deletePagedHistoryCacheEntry(key)
    }
    for (const key of this.pendingHistoryReads.keys()) {
      if (key.endsWith(`:${sessionId}`)) {
        this.pendingHistoryReads.delete(key)
      }
    }
    for (const instance of this.backendInstances.values()) {
      instance.client.invalidateHistoryMetadata?.(sessionId)
    }
  }

  private deletePagedHistoryCacheEntry(key: string): void {
    const existing = this.pagedHistoryCache.get(key)
    if (!existing) return
    this.pagedHistoryCache.delete(key)
    this.pagedHistoryCacheBytes = Math.max(0, this.pagedHistoryCacheBytes - existing.bytes)
  }

  private clearPagedHistoryCachePrefix(prefix: string): void {
    for (const key of [...this.pagedHistoryCache.keys()]) {
      if (key.startsWith(prefix)) this.deletePagedHistoryCacheEntry(key)
    }
  }

  private getPagedHistoryCache(key: string, client: CursorAcpLike, conversationId: string, cwd: string) {
    const entry = this.pagedHistoryCache.get(key)
    if (!entry) return undefined
    if (entry.client !== client || entry.cwd !== cwd
      || !this.isHistoryEpochValid(conversationId, entry.readEpoch)
      || Date.now() - entry.cachedAt > 5 * 60_000) {
      this.deletePagedHistoryCacheEntry(key)
      return undefined
    }
    this.pagedHistoryCache.delete(key)
    this.pagedHistoryCache.set(key, entry)
    return entry
  }

  private setPagedHistoryCache(
    key: string,
    input: {
      readEpoch: number
      client: CursorAcpLike
      cwd: string
      events: unknown[]
      metadata?: AcpHistoryMetadata
    },
  ): void {
    const now = Date.now()
    for (const [candidateKey, candidate] of [...this.pagedHistoryCache.entries()]) {
      if (now - candidate.cachedAt > 5 * 60_000) this.deletePagedHistoryCacheEntry(candidateKey)
    }
    const bytes = Buffer.byteLength(JSON.stringify(input.events))
    if (bytes > 8 * 1024 * 1024) return
    this.deletePagedHistoryCacheEntry(key)
    this.pagedHistoryCache.set(key, { ...input, bytes, cachedAt: now })
    this.pagedHistoryCacheBytes += bytes
    while (this.pagedHistoryCache.size > 8 || this.pagedHistoryCacheBytes > 16 * 1024 * 1024) {
      const oldestKey = this.pagedHistoryCache.keys().next().value
      if (oldestKey === undefined) break
      this.deletePagedHistoryCacheEntry(oldestKey)
    }
  }

  private isHistoryEpochValid(sessionId: string, readEpoch: number): boolean {
    return readEpoch > this.minValidHistoryEpoch && readEpoch > (this.historyInvalidatedAt.get(sessionId) ?? 0)
  }

  private async readCatalogHistory(
    backend: string,
    client: CursorAcpLike,
    history: (sessionId: string, cwd: string, signal?: AbortSignal, beforeSeq?: number) => Promise<unknown[]>,
    conversationId: string,
    cwd: string,
    assertCurrent: () => void,
    signal?: AbortSignal,
    replayBefore?: number,
  ): Promise<{ events: unknown[]; metadata?: AcpHistoryMetadata; readEpoch: number }> {
    assertCurrent()
    const key = replayBefore === undefined ? `${backend}:${conversationId}` : `page/${replayBefore}/${backend}:${conversationId}`
    let read = this.pendingHistoryReads.get(key)
    if (read === undefined || read.client !== client || read.controller.signal.aborted
      || !this.isHistoryEpochValid(conversationId, read.readEpoch)) {
      const readEpoch = ++this.historyEpoch
      const controller = new AbortController()
      const waiters = new Set<() => void>()
      const previous = this.backendHistoryChains.get(backend) ?? Promise.resolve()
      const promise = previous.then(async () => {
        controller.signal.throwIfAborted()
        let scopeError: unknown
        const hasCurrentWaiter = [...waiters].some(checkScope => {
          try {
            checkScope()
            return true
          } catch (error) {
            scopeError = error
            return false
          }
        })
        if (!hasCurrentWaiter) throw scopeError ?? new RpcError('ACP_HISTORY_CANCELLED', 'The ACP history read was cancelled.')
        if (this.requireAcp(backend) !== client) {
          throw new RpcError('CURSOR_UNAVAILABLE', 'The ACP backend is not ready.')
        }
        const events = replayBefore === undefined
          ? await history(conversationId, cwd, controller.signal)
          : await history(conversationId, cwd, controller.signal, replayBefore)
        if (!this.isHistoryEpochValid(conversationId, readEpoch)) {
          client.invalidateHistoryMetadata?.(conversationId)
          return { events }
        }
        return { events, metadata: client.lastHistoryMetadata?.(conversationId) }
      }).finally(() => {
        if (this.backendHistoryChains.get(backend) === nextChain) this.backendHistoryChains.delete(backend)
        if (this.pendingHistoryReads.get(key)?.promise === promise) this.pendingHistoryReads.delete(key)
      })
      const nextChain = promise.then(() => undefined, () => undefined)
      this.backendHistoryChains.set(backend, nextChain)
      read = { client, readEpoch, controller, waiters, promise }
      this.pendingHistoryReads.set(key, read)
    }
    const { controller, waiters, promise, readEpoch } = read
    waiters.add(assertCurrent)
    const onAbort = () => {
      waiters.delete(assertCurrent)
      if (waiters.size === 0) controller.abort(signal?.reason)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const result = await promise
      assertCurrent()
      return { ...result, readEpoch }
    } finally {
      signal?.removeEventListener('abort', onAbort)
      waiters.delete(assertCurrent)
    }
  }

  private async failSessionStreams(sessionId: string): Promise<void> {
    const sessions = new Set([sessionId])
    await Promise.all([...this.peers.values()].map(peer => peer.failStreams('failed', sessions).catch(() => undefined)))
  }

  async respond(connectionId: string, input: unknown): Promise<{ resolved: true }> {
    const params = parseRespondEnvelope(input)
    if (!this.peers.has(connectionId)) {
      throw new RpcError('ACP_CONNECTION_CLOSED', 'The ACP connection is closed.')
    }
    const pending = this.approvals.get(params.requestHandle)
    if (pending === undefined) {
      throw new RpcError('CURSOR_APPROVAL_NOT_FOUND', 'The Cursor approval is missing, expired, or belongs to another connection.')
    }
    if (pending.expiresAt <= Date.now()) {
      this.deleteApproval(params.requestHandle)
      this.scheduleApprovalExpiry()
      this.attention?.onInteractionResolved(acpApprovalItemId(pending.backend, params.requestHandle))
      void pending.client.respondError(pending.upstreamId, -32800, 'Cursor approval expired.').catch(() => undefined)
      throw new RpcError('CURSOR_APPROVAL_NOT_FOUND', 'The Cursor approval is missing, expired, or belongs to another connection.')
    }
    if (pending.ownerConnectionId !== null) {
      if (pending.ownerConnectionId !== connectionId) {
        throw new RpcError('CURSOR_APPROVAL_NOT_FOUND', 'The Cursor approval is missing, expired, or belongs to another connection.')
      }
      if (this.sessionOwners.get(pending.sessionId) !== connectionId) {
        throw new RpcError('CURSOR_APPROVAL_NOT_FOUND', 'The ACP approval scope is no longer active.')
      }
    } else {
      const currentOwner = this.sessionOwners.get(pending.sessionId)
      if (currentOwner !== undefined && currentOwner !== connectionId && this.peers.has(currentOwner)) {
        throw new RpcError('REQUEST_CONFLICT', 'Another Remote connection currently owns this ACP session.')
      }
    }
    if (this.sessionBackends.get(pending.sessionId) !== pending.backend
      || this.requireAcp(pending.backend) !== pending.client) {
      throw new RpcError('CURSOR_APPROVAL_NOT_FOUND', 'The ACP approval scope is no longer active.')
    }
    const result = mapPermissionDecision(params, pending)
    // True single-assignment: synchronously remove BEFORE the first await.
    this.deleteApproval(params.requestHandle)
    if (pending.ownerConnectionId === null) {
      this.sessionOwners.set(pending.sessionId, connectionId)
    }
    this.scheduleApprovalExpiry()
    this.attention?.onInteractionResolved(acpApprovalItemId(pending.backend, params.requestHandle))
    const acp = pending.client
    if (params.decision === 'cancel') {
      await acp.respondError(pending.upstreamId, -32800, 'Cancelled by Remote client.')
      return { resolved: true }
    }
    await acp.respond(pending.upstreamId, result)
    return { resolved: true }
  }

  private detachPeerApprovals(connectionId: string, disconnectReason: string, sessionId?: string): void {
    for (const [handle, approval] of [...this.approvals.entries()]) {
      if (approval.ownerConnectionId !== connectionId) continue
      if (sessionId !== undefined && approval.sessionId !== sessionId) continue
      if (!this.closed
        && this.detachedApprovalGraceMs > 0
        && DETACHED_ACP_APPROVAL_METHODS.has(approval.method)
        && this.detachedApprovalBudget.tryAcquire(acpDetachedBudgetKey(approval.backend, handle))) {
        const detachedExpiresAt = Date.now() + this.detachedApprovalGraceMs
        approval.ownerConnectionId = null
        approval.detachedExpiresAt = detachedExpiresAt
        approval.expiresAt = detachedExpiresAt
        this.attention?.onInteractionDetached(acpApprovalItemId(approval.backend, handle), detachedExpiresAt)
      } else {
        this.deleteApproval(handle)
        this.attention?.onInteractionResolved(acpApprovalItemId(approval.backend, handle))
        void approval.client.respondError(approval.upstreamId, -32800, disconnectReason).catch(() => undefined)
      }
    }
    this.scheduleApprovalExpiry()
  }

  releaseSession(connectionId: string, sessionId: string): void {
    if (this.sessionOwners.get(sessionId) !== connectionId) return
    this.sessionOwners.delete(sessionId)
    this.detachPeerApprovals(connectionId, 'Remote peer released session.', sessionId)
  }

  dropPeer(connectionId: string): void {
    this.peers.delete(connectionId)
    void this.workspaceTools.get(connectionId)?.close()
    this.workspaceTools.delete(connectionId)
    for (const [sessionId, owner] of this.sessionOwners) {
      if (owner === connectionId) this.sessionOwners.delete(sessionId)
    }
    this.detachPeerApprovals(connectionId, 'Remote peer disconnected.')
  }

  /** Synthesize live pending approvals on stream re-open without polluting `recentFrames`. */
  async deliverPendingApprovals(connectionId: string, sessionId: string, isStreamCurrent: () => boolean = () => true): Promise<void> {
    const peer = this.peers.get(connectionId)
    if (peer === undefined) return
    const now = Date.now()
    const expired: Array<[string, PendingApproval]> = []
    for (const [handle, approval] of [...this.approvals.entries()]) {
      if (approval.expiresAt <= now) {
        this.deleteApproval(handle)
        this.attention?.onInteractionResolved(acpApprovalItemId(approval.backend, handle))
        expired.push([handle, approval])
      }
    }
    if (expired.length > 0) {
      this.scheduleApprovalExpiry()
      for (const [, approval] of expired) {
        void approval.client.respondError(approval.upstreamId, -32800, 'Cursor approval expired.').catch(() => undefined)
      }
    }
    const currentOwner = this.sessionOwners.get(sessionId)
    if (currentOwner !== undefined && currentOwner !== connectionId && this.peers.has(currentOwner)) return
    const live = [...this.approvals.entries()].filter(([, approval]) =>
      approval.sessionId === sessionId
      && (approval.ownerConnectionId === null || approval.ownerConnectionId === connectionId))
    for (const [requestHandle, approval] of live) {
      if (this.closed || this.peers.get(connectionId) !== peer
        || this.sessionOwners.get(sessionId) !== connectionId || !isStreamCurrent()) return
      if (this.approvals.get(requestHandle) !== approval || approval.expiresAt <= Date.now()
        || (approval.ownerConnectionId !== null && approval.ownerConnectionId !== connectionId)) continue
      await peer.publishInbound(sessionId, {
        method: approval.method,
        params: buildAcpApprovalFrameParams(approval.params, requestHandle, sessionId, approval.method),
      })
    }
  }

  private tools(connectionId: string): AcpWorkspaceTools {
    const tools = this.workspaceTools.get(connectionId)
    if (!tools) throw new RpcError('ACP_CONNECTION_CLOSED', 'The ACP workspace connection is closed.')
    return tools
  }

  /** Trusted, connection-scoped authority for the dedicated workspace uploader and Git host. */
  async resolveUploadWorkspace(connectionId: string, publicId: string, signal?: AbortSignal): Promise<string> {
    const parsed = parsePublicSessionId(publicId)
    if (!parsed) {
      throw new RpcError('ACP_WORKSPACE_UNAVAILABLE', 'The ACP session has no trusted workspace.')
    }
    return this.resolveAuthorizedSessionCwd(connectionId, this.peers.get(connectionId), parsed.backend, parsed.nativeId, signal)
  }

  /** Host-level workspace lookup (independent of a specific peer connection) for turn-diff capture. */
  async resolveSessionWorkspaceForHost(publicId: string, signal?: AbortSignal): Promise<string | undefined> {
    if (this.closed || signal?.aborted) return undefined
    const parsed = parsePublicSessionId(publicId)
    if (!parsed) return undefined
    const session = this.sessionCwds.get(parsed.nativeId)
    if (session !== undefined) {
      return session.backend === parsed.backend ? session.cwd : undefined
    }
    if (!this.isNativeCatalogBackend(parsed.backend)) return undefined
    const boundBackend = this.sessionBackends.get(parsed.nativeId)
    if (boundBackend !== undefined && boundBackend !== parsed.backend) return undefined
    try {
      const cwd = await raceCatalogWithAbort(this.catalogSessionCwd(parsed.backend, parsed.nativeId), signal)
      if (this.closed || signal?.aborted) return undefined
      return cwd
    } catch {
      return undefined
    }
  }

  async openToolStream(connectionId: string, sessionId: string, backend: string, endpoint: string, args: Record<string, unknown>, signal: AbortSignal) {
    await this.resolveAuthorizedSessionCwd(connectionId, this.peers.get(connectionId), backend, sessionId, signal)
    return this.tools(connectionId).open(sessionId, backend, endpoint, args, signal)
  }

  private async resolveAuthorizedSessionCwd(
    connectionId: string,
    peer: AcpPeerBridge | undefined,
    backend: string,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<string> {
    signal?.throwIfAborted()
    if (this.closed || peer === undefined || this.peers.get(connectionId) !== peer) {
      throw new RpcError('ACP_WORKSPACE_UNAVAILABLE', 'The ACP session has no trusted workspace.')
    }
    const boundBackend = this.sessionBackends.get(sessionId)
    if (boundBackend !== undefined && boundBackend !== backend) {
      throw new RpcError('ACP_WORKSPACE_UNAVAILABLE', 'The ACP session has no trusted workspace.')
    }
    const existingOwner = this.sessionOwners.get(sessionId)
    if (existingOwner !== undefined && existingOwner !== connectionId) {
      throw new RpcError('CURSOR_SESSION_OWNED', 'Another Remote connection owns this session.')
    }
    const known = this.sessionCwds.get(sessionId)
    if (known !== undefined) {
      if (known.backend !== backend) {
        throw new RpcError('ACP_WORKSPACE_UNAVAILABLE', 'The ACP session has no trusted workspace.')
      }
      this.requireAcp(backend)
      this.requireSessionOwner(connectionId, sessionId)
      return known.cwd
    }
    if (!this.isNativeCatalogBackend(backend)) {
      throw new RpcError('ACP_WORKSPACE_UNAVAILABLE', 'The ACP session has no trusted workspace.')
    }
    const cwd = await raceCatalogWithAbort(this.catalogSessionCwd(backend, sessionId), signal)
    signal?.throwIfAborted()
    if (this.closed || this.peers.get(connectionId) !== peer) {
      throw new RpcError('ACP_WORKSPACE_UNAVAILABLE', 'The ACP session has no trusted workspace.')
    }
    this.requireAcp(backend)
    this.requireSessionOwner(connectionId, sessionId)
    return cwd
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

  /** Replay frames buffered while no healthy peer could receive them. */
  async replayBufferedFrames(connectionId: string, sessionId: string, isStreamCurrent: () => boolean = () => true): Promise<void> {
    const peer = this.peers.get(connectionId)
    if (peer === undefined) return
    this.pruneFrameBuffer(sessionId)
    const buffered = [...(this.recentFrames.get(sessionId) ?? [])]
    if (buffered.length === 0) return
    this.logger.debug('Replaying buffered ACP frames', {
      sessionId: shortSessionId(sessionId),
      count: buffered.length,
    })
    const maxBytes = this.sessionMaxSecureMessageBytes(sessionId, peer)
    for (const frame of buffered) {
      if (this.closed || this.peers.get(connectionId) !== peer
        || this.sessionOwners.get(sessionId) !== connectionId || !isStreamCurrent()) return
      // Consume only this frame before sending. A replacement stream can drain
      // the remaining queue while this publish is suspended, without duplicates.
      const pending = this.recentFrames.get(sessionId)
      const index = pending?.indexOf(frame) ?? -1
      if (pending === undefined || index === -1) continue
      pending.splice(index, 1)
      if (pending.length === 0) {
        this.recentFrames.delete(sessionId)
        this.bufferWarnState.delete(sessionId)
      }
      const resolved = this.resolveReplayedFrame(connectionId, peer, sessionId, frame)
      if (isOversizedAcpFrame(sessionId, resolved, maxBytes)) {
        this.logger.warn('Skipped oversized buffered ACP frame during replay', {
          sessionId: shortSessionId(sessionId),
          method: frame.method,
        })
        continue
      }
      try {
        await peer.publishInbound(sessionId, resolved, true)
      } catch (error) {
        if (isResponseTooLarge(error)) {
          this.logger.warn('Skipped oversized buffered ACP frame during replay', {
            sessionId: shortSessionId(sessionId),
            method: frame.method,
          })
          continue
        }
        throw error
      }
    }
  }

  async reconfigure(config: ResolvedAcpConfig): Promise<void> {
    if (this.closed) throw new RpcError('CURSOR_CLOSED', 'The ACP Remote domain is closed.')
    const previous = this.config
    const implemented = (value: ResolvedAcpConfig) => ({
      enabled: value.enabled,
      backends: value.backends.filter(item => item.id !== 'codex' && isValidAcpBackendId(item.id)),
    })
    this.config = config
    if (JSON.stringify(implemented(previous)) === JSON.stringify(implemented(config)) && this.pendingReconfiguration.size === 0) return
    this.clearBackendRestarts()
    const changed = new Set([
      ...this.pendingReconfiguration,
      ...previous.backends.filter(item => {
        const next = config.backends.find(candidate => candidate.id === item.id)
        return previous.enabled !== config.enabled || JSON.stringify(item) !== JSON.stringify(next)
      }).map(item => item.id),
      ...config.backends.filter(item => !previous.backends.some(prev => prev.id === item.id)).map(item => item.id),
    ])
    for (const id of changed) {
      this.pendingReconfiguration.add(id)
      this.backendDiagnostics.delete(id)
      this.backendErrors.delete(id)
    }
    const stopping = await Promise.allSettled([...this.startingClients].filter(([, backend]) => changed.has(backend.id)).map(([client]) => client.close()))
    await this.startPromise?.catch(() => undefined)
    const inFlightLaunching = [...changed]
      .map(id => this.launching.get(id)?.promise)
      .filter((task): task is Promise<void> => task !== undefined)
    if (inFlightLaunching.length > 0) await Promise.allSettled(inFlightLaunching)
    const sessions = new Set<string>([
      ...[...this.sessionBackends].filter(([, backend]) => changed.has(backend)).map(([id]) => id),
      ...[...this.sessionCwds].filter(([, session]) => changed.has(session.backend)).map(([id]) => id),
    ])
    if (sessions.size > 0) await Promise.all([...this.peers.values()].map(peer => peer.failStreams('failed', sessions)))
    for (const [id, session] of this.sessionCwds) if (changed.has(session.backend)) this.sessionCwds.delete(id)
    const terminalError = await this.workspaceState.dispose(sessionId => {
      const parsed = parsePublicSessionId(sessionId)
      return changed.has(parsed ? parsed.backend : 'cursor')
    })
      .then(() => undefined, () => new RpcError('TERMINAL_CLEANUP_FAILED', 'Some ACP terminal processes could not be stopped. Save the backend settings again to retry.'))
    for (const id of sessions) {
      this.sessionOwners.delete(id)
      this.promptsInProgress.delete(id)
      const preparation = this.preparingPrompts.get(id)
      if (preparation) preparation.cancelled = true
      this.preparingPrompts.delete(id)
      this.sessionBackends.delete(id)
      this.recentFrames.delete(id)
      this.bufferWarnState.delete(id)
      this.turnCatchUp.delete(id)
      this.sessionTitles.delete(id)
      this.sessionTitleOverrides.delete(id)
      this.emptyOpencodeSessions.delete(id)
      this.promptFallbackTitles.delete(id)
    }
    const removedApprovals: Array<[string, PendingApproval]> = []
    for (const [id, approval] of [...this.approvals.entries()]) {
      if (approval.backend !== undefined && changed.has(approval.backend)) {
        this.deleteApproval(id)
        this.attention?.onInteractionResolved(acpApprovalItemId(approval.backend, id))
        removedApprovals.push([id, approval])
      }
    }
    for (const id of changed) {
      this.pendingCatalogRefresh.delete(id)
      this.clearPagedHistoryCachePrefix(`${id}:`)
      this.detachedApprovalBudget.releasePrefix(`acp:${id}:`)
    }
    this.scheduleApprovalExpiry()
    for (const id of changed) this.attention?.onBackendCleared('acp', id)
    if (removedApprovals.length > 0) {
      await Promise.allSettled(removedApprovals.map(([, approval]) =>
        approval.client.respondError(approval.upstreamId, -32800, 'ACP backend reconfigured.')))
    }
    // A terminal cleanup failure must not prevent stopping any changed backend.
    // Keep failed backend instances fenced from RPC/startup until a later retry.
    const processes = await Promise.allSettled([...changed].map(async id => {
      const instance = this.backendInstances.get(id)
      if (instance === undefined) return
      await this.disposeInstance(instance)
      if (this.backendInstances.get(id) === instance) this.backendInstances.delete(id)
    }))
    this.available = this.availableBackends().length > 0
    const cleanupFailed = terminalError !== undefined || [...stopping, ...processes].some(result => result.status === 'rejected')
    this.state = this.available ? 'ready' : cleanupFailed && this.enabledBackends().length > 0 ? 'unavailable' : 'disabled'
    this.unavailableCode = terminalError?.code ?? (cleanupFailed ? 'ACP_RECONFIGURE_FAILED' : undefined)
    if (terminalError) throw terminalError
    if (cleanupFailed) throw new RpcError('ACP_RECONFIGURE_FAILED', 'Some ACP backend processes could not be stopped. Save the backend settings again to retry.')
    for (const id of changed) this.pendingReconfiguration.delete(id)
    await Promise.all([...changed].map(id => this.probeCache?.clear(id)))
    if (this.closed) return
    await this.start()
    if (this.closed) return
    // A backend that did not come back is retried like any other failure, so a
    // settings change elsewhere cannot leave it parked, unless its binary is absent.
    for (const id of this.enabledBackends()) {
      if (!this.availableBackends().includes(id) && !isBinaryUnavailableCode(this.backendErrors.get(id))) {
        this.scheduleBackendRestart(id)
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.clearBackendRestarts()
    if (this.approvalExpiryTimer !== undefined) {
      clearTimeout(this.approvalExpiryTimer)
      this.approvalExpiryTimer = undefined
    }
    // Synchronously drain & clear all pending approvals BEFORE any await,
    // then reject upstream JSON-RPC requests cleanly before closing adapters.
    const pendingOnClose = [...this.approvals.entries()]
    this.approvals.clear()
    this.detachedApprovalBudget.releasePrefix('acp:')
    this.attention?.onBackendCleared('acp')
    if (pendingOnClose.length > 0) {
      await Promise.allSettled(pendingOnClose.map(([, approval]) =>
        approval.client.respondError(approval.upstreamId, -32800, 'ACP gateway closed.')))
    }
    for (const peer of this.peers.values()) await peer.closeAll()
    this.peers.clear()
    this.sessionCwds.clear()
    this.sessionTitles.clear()
    this.sessionTitleOverrides.clear()
    this.emptyOpencodeSessions.clear()
    this.promptFallbackTitles.clear()
    this.pendingCatalogRefresh.clear()
    this.pagedHistoryCache.clear()
    this.pagedHistoryCacheBytes = 0
    const terminals = this.workspaceState.dispose().then(() => undefined, () => new RpcError('TERMINAL_CLEANUP_FAILED', 'Some ACP terminal processes could not be stopped.'))
    this.sessionOwners.clear()
    this.sessionBackends.clear()
    this.recentFrames.clear()
    this.bufferWarnState.clear()
    this.lastBufferGlobalPruneAt = 0
    this.turnCatchUp.clear()
    this.promptsInProgress.clear()
    for (const preparation of this.preparingPrompts.values()) preparation.cancelled = true
    this.preparingPrompts.clear()
    const processes = await Promise.allSettled([...this.startingClients.keys()].map(client => client.close()).concat(this.disposeAllInstances()))
    const terminalError = await terminals
    if (!terminalError) this.terminalOwners.clear()
    this.available = false
    this.state = 'disabled'
    if (terminalError) throw terminalError
    if (processes.some(result => result.status === 'rejected')) throw new RpcError('ACP_SHUTDOWN_FAILED', 'Some ACP backend processes could not be stopped.')
  }

  private async launchAcp(options?: { bypassNegativeCache?: boolean }): Promise<void> {
    const candidates = this.config.backends.filter(item => !this.pendingReconfiguration.has(item.id) && this.enabledBackends().includes(item.id))
    const results = await Promise.allSettled(candidates.map(async candidate => {
      await this.launchSerialized(candidate.id, options)
    }))
    if (this.closed) return
    if (this.enabledBackends().length === 0) { this.state = 'disabled'; return }
    if (this.isAvailable()) {
      this.state = 'ready'
      if (this.pendingReconfiguration.size === 0) this.unavailableCode = undefined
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
  private launchSerialized(id: string, options?: { bypassNegativeCache?: boolean }): Promise<void> {
    const candidate = this.config.backends.find(item => item.id === id)
    if (candidate === undefined || !this.enabledBackends().includes(id) || this.pendingReconfiguration.has(id)) return Promise.resolve()
    if (this.backendInstances.get(id)?.client.isReady()) return Promise.resolve()
    const configKey = JSON.stringify(candidate)
    const inFlight = this.launching.get(id)
    if (inFlight !== undefined) {
      if (inFlight.configKey === configKey && !options?.bypassNegativeCache) return inFlight.promise
      return inFlight.promise.catch(() => undefined).then(() => this.launchSerialized(id, options))
    }
    let entry!: { configKey: string; promise: Promise<void> }
    const promise = this.launchCandidateBinaries(candidate, options).finally(() => {
      if (this.launching.get(id) === entry) this.launching.delete(id)
    })
    entry = { configKey, promise }
    this.launching.set(id, entry)
    return promise
  }

  private async launchCandidateBinaries(
    candidate: ResolvedAcpBackendConfig,
    options?: { bypassNegativeCache?: boolean },
  ): Promise<void> {
    const fingerprint = computeBackendProbeFingerprint({
      command: candidate.command,
      args: candidate.args,
      cwd: candidate.cwd,
    })
    if (!options?.bypassNegativeCache && this.probeCache !== undefined) {
      const cached = await this.probeCache.getNegative(candidate.id, fingerprint)
      if (this.closed || !this.backendCurrent(candidate)) return
      if (cached !== undefined) {
        // The fingerprint cannot observe a binary installed into a directory
        // that was already on PATH, so revalidate resolvability before
        // trusting the cached failure for the rest of its TTL. The actual
        // spawn below remains authoritative if this check passes wrongly.
        const resolvable = await isAnyCommandResolvableAsync(cursorBinaryCandidates(candidate.command), { cwd: candidate.cwd })
        if (this.closed || !this.backendCurrent(candidate)) return
        if (!resolvable) {
          this.backendErrors.set(candidate.id, cached.code)
          this.logger.debug?.('ACP backend startup skipped due to cached binary unavailability', {
            id: candidate.id,
            code: cached.code,
          })
          throw new CachedBinaryUnavailableError(cached.code, `${candidate.id} binary unavailable (cached).`)
        }
        await this.probeCache.clear(candidate.id)
        if (this.closed || !this.backendCurrent(candidate)) return
      }
    }
    let lastError: unknown
    // A failed candidate (commonly a missing preferred binary path that a later
    // candidate resolves) must stay silent: launchBackendCandidate buffers that
    // attempt's logs and discards them on failure, so only a backend that
    // actually starts logs. If every candidate fails, report it once here.
    for (const binary of cursorBinaryCandidates(candidate.command)) {
      if (this.closed || !this.backendCurrent(candidate)) return
      try {
        await this.launchBackendCandidate(candidate, binary)
        await this.probeCache?.clear(candidate.id)
        return
      } catch (error) {
        lastError = error
        this.logger.debug?.('ACP candidate failed', { id: candidate.id, code: errorCode(error) })
      }
    }
    if (!this.closed && this.backendCurrent(candidate)) {
      try {
        this.logger.warn('ACP backend startup failed', { id: candidate.id, code: errorCode(lastError) })
      } catch { /* a logging failure must never mask the launch failure */ }
    }
    if (!this.closed && this.backendCurrent(candidate)) {
      const code = errorCode(lastError)
      if (isBinaryUnavailableCode(code)) {
        await this.probeCache?.recordNegative(candidate.id, fingerprint, code)
      } else {
        await this.probeCache?.clear(candidate.id)
      }
    }
    throw lastError
  }

  private backendCurrent(backend: ResolvedAcpBackendConfig): boolean {
    return this.config.enabled && backend.enabled && !this.pendingReconfiguration.has(backend.id)
      && JSON.stringify(this.config.backends.find(item => item.id === backend.id)) === JSON.stringify(backend)
  }

  private async launchBackendCandidate(backend: ResolvedAcpBackendConfig, binary: string): Promise<void> {
    const id = backend.id
    let effectiveBackend = backend
    if (!this.customCreateAcp && id === 'antigravity') {
      const hasLegacyArgs = isLegacyAntigravityStreamJsonArgs(backend.args)
      const isDefaultNativeArgs = backend.args.length === 1 && backend.args[0] === 'acp'
      if (hasLegacyArgs || isDefaultNativeArgs) {
        const supportsNative = await supportsAntigravityNativeAcp(binary)
        if (this.closed || !this.backendCurrent(backend)) return
        if (hasLegacyArgs && supportsNative) {
          effectiveBackend = { ...backend, args: ['acp'] }
        } else if (isDefaultNativeArgs && !supportsNative) {
          effectiveBackend = { ...backend, args: ['--input-format', 'stream-json', '--output-format', 'stream-json'] }
        }
      }
    }
    const startupLogger = new CandidateStartupLogger(this.logger)
    const acp = this.createAcp(binary, startupLogger.logger, effectiveBackend)
    this.startingClients.set(acp, backend)
    try {
      await acp.start()
      if (this.closed || !this.backendCurrent(backend)) {
        startupLogger.discard()
        await acp.close()
        return
      }
      const diag = acp.diagnostics?.()
      if (diag) this.backendDiagnostics.set(id, diag)
      else this.backendDiagnostics.delete(id)
      this.backendErrors.delete(id)
    } catch (error) {
      startupLogger.discard()
      if (this.backendCurrent(backend)) {
        const diag = (error instanceof CursorAcpError ? error.authDiagnostic : undefined) ?? acp.diagnostics?.()
        if (diag) this.backendDiagnostics.set(id, diag)
        this.backendErrors.set(id, errorCode(error))
      }
      await acp.close()
      throw error
    } finally {
      this.startingClients.delete(acp)
    }
    const unsubscribeInbound = acp.onInbound(message => {
      this.inboundChain = this.inboundChain
        .then(() => this.backendInstances.get(id)?.client === acp ? this.handleInbound(id, message) : undefined)
        .catch(error => {
          this.logger.warn('ACP inbound fanout failed', { id, code: errorCode(error) })
        })
    })
    const unsubscribeUnavailable = acp.onUnavailable(code => { void this.handleUnavailable(id, code) })
    const prev = this.backendInstances.get(id)
    if (prev !== undefined) {
      await this.disposeInstance(prev)
    }
    if (this.closed || !this.backendCurrent(backend)) {
      unsubscribeInbound()
      unsubscribeUnavailable()
      await acp.close()
      return
    }
    this.available = true
    this.backendInstances.set(id, {
      id,
      client: acp,
      unsubscribeInbound,
      unsubscribeUnavailable,
      startedAt: Date.now(),
      binary,
    })
    startupLogger.release()

  }

  private async handleInbound(backend: string, message: CursorAcpInbound): Promise<void> {
    const incomingId = readSessionId(message.params) ?? readNestedSessionId(message.params)
    const boundBackend = incomingId === undefined ? undefined : this.sessionBackends.get(incomingId)
    if (boundBackend !== undefined && boundBackend !== backend) {
      if (message.kind === 'request') await this.requireAcp(backend).respondError(message.id, -32602, 'The ACP session backend does not match.')
      return
    }
    // session/update is a stream notification even if a buggy agent attaches an id.
    if (message.kind === 'notification' || message.method === 'session/update') {
      const sessionId = readSessionId(message.params) ?? readNestedSessionId(message.params)
      if (sessionId === undefined) return
      if (!this.sessionBackends.has(sessionId)) {
        this.sessionBackends.set(sessionId, backend)
      }
      if (message.method === 'session/update' && isRecord(message.params) && isRecord(message.params.update)) {
        const update = message.params.update
        if ((update.sessionUpdate === 'session_info_update' || update.type === 'session_info_update')
          && typeof update.title === 'string') {
          this.rememberSessionTitle(sessionId, update.title, { backend })
        }
      }
      await this.publishToSession(sessionId, { method: message.method, params: message.params })
      return
    }

    const sessionId = incomingId
    const rawOwner = sessionId === undefined ? undefined : this.sessionOwners.get(sessionId)
    const peer = rawOwner === undefined ? undefined : this.peers.get(rawOwner)
    if (rawOwner !== undefined && peer === undefined && sessionId !== undefined) {
      this.sessionOwners.delete(sessionId)
    }
    const owner = peer === undefined ? undefined : rawOwner
    const client = this.requireAcp(backend)
    const supportedMethod = ['session/request_permission', 'cursor/create_plan', 'cursor/ask_question'].includes(message.method)
      && !(message.method.startsWith('cursor/') && backend !== 'cursor')
    const hasLiveOwner = owner !== undefined && peer !== undefined
    const canHoldDetached = owner === undefined
      && sessionId !== undefined
      && this.promptsInProgress.has(sessionId)
      && !this.cancelledSessions.has(sessionId)
      && this.detachedApprovalGraceMs > 0
      && DETACHED_ACP_APPROVAL_METHODS.has(message.method)
      && this.detachedApprovalBudget.hasCapacity()
    if (sessionId === undefined || this.cancelledSessions.has(sessionId) || boundBackend !== backend
      || !supportedMethod || (!hasLiveOwner && !canHoldDetached)) {
      await client.respondError(message.id, -32602, 'The ACP request has no active owner or supported method.')
      return
    }
    let options: PendingApproval['options'] = []
    try {
      if (message.method === 'session/request_permission') {
        options = permissionOptions(message.params)
        const allowOption = options.find(item => item.kind === 'allow_once')
        if (this.sessionPermissions.get(sessionId) === 'danger-full-access' && allowOption) {
          await client.respond(message.id, { outcome: { outcome: 'selected', optionId: allowOption.optionId } })
          return
        }
      }
    } catch {
      await client.respondError(message.id, -32602, 'The ACP permission options are invalid.')
      return
    }
    const requestHandle = randomUUID()
    const interactionStatus = message.method === 'cursor/ask_question' ? 'waiting_question' : 'waiting_approval'
    const summary = acpApprovalSummary(message.method, message.params)
    if (!hasLiveOwner) {
      if (!this.detachedApprovalBudget.tryAcquire(acpDetachedBudgetKey(backend, requestHandle))) {
        await client.respondError(message.id, -32602, 'The ACP request has no active owner or supported method.')
        return
      }
      const detachedExpiresAt = Date.now() + this.detachedApprovalGraceMs
      this.approvals.set(requestHandle, {
        upstreamId: message.id,
        ownerConnectionId: null,
        sessionId,
        method: message.method,
        params: message.params,
        expiresAt: detachedExpiresAt,
        detachedExpiresAt,
        backend,
        client,
        options,
      })
      this.scheduleApprovalExpiry()
      this.attention?.onInteractionPending({
        ...this.attentionSessionInfo(backend, sessionId),
        id: acpApprovalItemId(backend, requestHandle),
        status: interactionStatus,
        detachedExpiresAt,
        ...(summary === undefined ? {} : { summary }),
      })
      return
    }
    this.approvals.set(requestHandle, {
      upstreamId: message.id,
      ownerConnectionId: owner,
      sessionId,
      method: message.method,
      params: message.params,
      expiresAt: Date.now() + APPROVAL_TTL_MS,
      backend,
      client,
      options,
    })
    this.scheduleApprovalExpiry()
    this.attention?.onInteractionPending({
      ...this.attentionSessionInfo(backend, sessionId),
      id: acpApprovalItemId(backend, requestHandle),
      status: interactionStatus,
      ...(summary === undefined ? {} : { summary }),
    })
    try {
      await peer.publishInbound(sessionId, {
        method: message.method,
        params: buildAcpApprovalFrameParams(message.params, requestHandle, sessionId, message.method),
      })
    } catch (error) {
      const current = this.approvals.get(requestHandle)
      // Guard against races where dropPeer/releaseSession/respond/cancel/reconfigure/close
      // already transitioned or resolved this approval while publishInbound was suspended.
      if (current === undefined || current.ownerConnectionId !== owner) return
      if (!this.closed
        && !this.pendingReconfiguration.has(backend)
        && this.backendInstances.get(backend)?.client === client
        && !this.cancelledSessions.has(sessionId)
        && !isResponseTooLarge(error)
        && this.detachedApprovalGraceMs > 0
        && DETACHED_ACP_APPROVAL_METHODS.has(message.method)
        && this.detachedApprovalBudget.tryAcquire(acpDetachedBudgetKey(backend, requestHandle))) {
        const detachedExpiresAt = Date.now() + this.detachedApprovalGraceMs
        current.ownerConnectionId = null
        current.detachedExpiresAt = detachedExpiresAt
        current.expiresAt = detachedExpiresAt
        this.scheduleApprovalExpiry()
        this.attention?.onInteractionDetached(acpApprovalItemId(backend, requestHandle), detachedExpiresAt)
        return
      }
      if (this.deleteApproval(requestHandle)) {
        this.scheduleApprovalExpiry()
        this.attention?.onInteractionResolved(acpApprovalItemId(backend, requestHandle))
        await client.respondError(message.id, -32800, 'Remote approval delivery failed.')
      }
    }
  }

  private publishPromptTerminal(
    sessionId: string,
    task: PromptTask,
    update: Record<string, unknown>,
    catchUp: Array<{ method: string; params: unknown }>,
  ): Promise<void> {
    const terminal = { ...update, turnId: task.turnId }
    const frame = this.buildTerminalPromptFrame(sessionId, terminal, catchUp)
    const { origin } = task
    // 只为原发起连接构造关联号，共享缓冲与跨连接重放不附带 clientRequestId。
    return this.publishToSession(sessionId, frame, origin && {
      origin,
      build: () => this.buildTerminalPromptFrame(sessionId, { ...terminal, clientRequestId: origin.clientRequestId }, catchUp),
    })
  }

  private resolveReplayedFrame(
    connectionId: string,
    peer: AcpPeerBridge,
    sessionId: string,
    frame: BufferedAcpFrame,
  ): { method: string; params: unknown } {
    const isOrigin = frame.origin !== undefined
      && frame.origin.connectionId === connectionId
      && (frame.origin.peer === undefined || frame.origin.peer === peer)
    const params = frame.params
    const update = isRecord(params) && isRecord(params.update) ? params.update : undefined
    const effectiveUpdate = update === undefined
      ? undefined
      : (isOrigin ? { ...update, clientRequestId: frame.origin!.clientRequestId } : update)
    const candidate = effectiveUpdate === undefined
      ? { method: frame.method, params: frame.params }
      : { method: frame.method, params: { ...(params as Record<string, unknown>), update: effectiveUpdate } }
    const maxBytes = this.sessionMaxSecureMessageBytes(sessionId, peer)
    if (!isOversizedAcpFrame(sessionId, candidate, maxBytes) || effectiveUpdate === undefined || !Array.isArray(effectiveUpdate.catchUp)) {
      return candidate
    }
    const catchUp = effectiveUpdate.catchUp.filter(
      (item): item is { method: string; params: unknown } => isRecord(item) && typeof item.method === 'string',
    )
    const { catchUp: _ignored, ...baseUpdate } = effectiveUpdate
    return this.buildTerminalPromptFrame(sessionId, baseUpdate, catchUp, maxBytes)
  }

  private async publishToSession(
    sessionId: string,
    frame: { method: string; params: unknown },
    originFrame?: { origin: BufferedAcpFrameOrigin; build: () => { method: string; params: unknown } },
  ): Promise<void> {
    const ownerId = this.sessionOwners.get(sessionId)
    const owner = ownerId === undefined ? undefined : this.peers.get(ownerId)
    const maxBytes = this.sessionMaxSecureMessageBytes(sessionId, owner)
    const outbound = owner !== undefined
      && originFrame !== undefined
      && ownerId === originFrame.origin.connectionId
      && (originFrame.origin.peer === undefined || owner === originFrame.origin.peer)
      ? originFrame.build()
      : frame
    // Reuse one encoded ACP event on the live owner path. The replay envelope
    // differs from a live event by at most `hostTurnActive: true->false` (+1B)
    // and `,"replayed":true` (+16B), so only frames within that 17-byte window
    // need an exact replay-envelope size check.
    const prepared = owner !== undefined && outbound === frame && typeof owner.prepareInbound === 'function'
      ? owner.prepareInbound(sessionId, frame)
      : undefined
    const oversized = prepared !== undefined
      ? (prepared.encoded.bytes.byteLength > maxBytes
        || (prepared.encoded.bytes.byteLength + MAX_ACP_REPLAY_ENVELOPE_DELTA_BYTES > maxBytes
          && isOversizedAcpFrame(sessionId, frame, maxBytes)))
      : isOversizedAcpFrame(sessionId, frame, maxBytes)
    if (!oversized) this.recordTurnCatchUp(sessionId, frame)
    // A session belongs to exactly one connection (claimSession rejects a second
    // owner), so its live output must never reach another device. Unclaimed or
    // departed owners buffer for the next claimer instead of broadcasting.
    if (owner === undefined) {
      if (oversized) {
        this.logger.warn('Dropped oversized ACP frame without buffering', {
          sessionId: shortSessionId(sessionId),
          method: frame.method,
        })
        return
      }
      this.bufferFrame(sessionId, frame, originFrame?.origin, true)
      return
    }
    try {
      await owner.publishInbound(sessionId, outbound, false, prepared)
    } catch (error) {
      if (oversized || isResponseTooLarge(error)) {
        const list = this.turnCatchUp.get(sessionId)
        if (list !== undefined && list.at(-1)?.params === frame.params) list.pop()
        this.logger.warn('Dropped oversized ACP frame without buffering', {
          sessionId: shortSessionId(sessionId),
          method: frame.method,
        })
        return
      }
      this.bufferFrame(sessionId, frame, originFrame?.origin, true)
    }
  }

  private sessionMaxSecureMessageBytes(sessionId: string, peer?: AcpPeerBridge): number {
    if (peer !== undefined) return peer.maxSecureMessageBytes?.() ?? MAX_SECURE_MESSAGE_BYTES
    const ownerId = this.sessionOwners.get(sessionId)
    const owner = ownerId === undefined ? undefined : this.peers.get(ownerId)
    return owner?.maxSecureMessageBytes?.() ?? MAX_SECURE_MESSAGE_BYTES
  }

  private buildTerminalPromptFrame(
    sessionId: string,
    baseUpdate: Record<string, unknown>,
    catchUp: Array<{ method: string; params: unknown }>,
    maxBytes = this.sessionMaxSecureMessageBytes(sessionId),
  ): { method: string; params: unknown } {
    const build = (items: Array<{ method: string; params: unknown }>) => ({
      method: 'session/update',
      params: {
        sessionId,
        update: {
          ...baseUpdate,
          ...(items.length > 0 ? { catchUp: items } : {}),
        },
      },
    })
    if (catchUp.length === 0) return build([])
    const full = build(catchUp)
    if (!isOversizedAcpFrame(sessionId, full, maxBytes)) return full
    let low = 1
    let high = catchUp.length - 1
    let best: { method: string; params: unknown } = build([])
    while (low <= high) {
      const mid = Math.floor((low + high) / 2)
      const candidate = build(catchUp.slice(catchUp.length - mid))
      if (!isOversizedAcpFrame(sessionId, candidate, maxBytes)) {
        best = candidate
        low = mid + 1
      } else {
        high = mid - 1
      }
    }
    this.logger.warn('Trimmed ACP turn catchUp to fit secure channel limit', {
      sessionId: shortSessionId(sessionId),
      originalCount: catchUp.length,
    })
    return best
  }


  private recordTurnCatchUp(sessionId: string, frame: { method: string; params: unknown }): void {
    const list = this.turnCatchUp.get(sessionId)
    if (list === undefined || frame.method !== 'session/update') return
    const params = isRecord(frame.params) ? frame.params : undefined
    const update = params !== undefined && isRecord(params.update) ? params.update : params
    const kind = update !== undefined && typeof update.sessionUpdate === 'string'
      ? update.sessionUpdate
      : undefined
    if (kind === undefined || !CATCH_UP_SESSION_UPDATES.has(kind)) return
    list.push({ method: frame.method, params: frame.params })
    while (list.length > MAX_TURN_CATCH_UP_FRAMES) list.shift()
  }

  private bufferFrame(
    sessionId: string,
    frame: { method: string; params: unknown },
    origin?: BufferedAcpFrameOrigin,
    sizeChecked = false,
  ): void {
    if (!sizeChecked && isOversizedAcpFrame(sessionId, frame, this.sessionMaxSecureMessageBytes(sessionId))) {
      this.logger.warn('Dropped oversized ACP frame without buffering', {
        sessionId: shortSessionId(sessionId),
        method: frame.method,
      })
      return
    }
    const now = Date.now()
    this.pruneFrameBuffer(sessionId, now)
    if (now - this.lastBufferGlobalPruneAt >= ACP_BUFFER_GLOBAL_PRUNE_INTERVAL_MS || now < this.lastBufferGlobalPruneAt) {
      this.pruneAllFrameBuffers(now)
    }
    const list = this.recentFrames.get(sessionId) ?? []
    this.recentFrames.delete(sessionId)
    const previous = list.at(-1)
    let unordered = this.unorderedFrameLists.has(list)
    if (previous !== undefined && now < previous.at) unordered = true
    list.push({ method: frame.method, params: frame.params, at: now, ...(origin ? { origin } : {}) })
    const bounded = list.length > MAX_BUFFERED_ACP_FRAMES
      ? list.slice(list.length - MAX_BUFFERED_ACP_FRAMES)
      : list
    if (unordered) this.unorderedFrameLists.add(bounded)
    this.recentFrames.set(sessionId, bounded)
    this.evictExcessBufferedSessions(now)

    const warnState = this.bufferWarnState.get(sessionId)
    if (warnState === undefined || now - warnState.at >= ACP_BUFFER_WARN_INTERVAL_MS || now < warnState.at) {
      const suppressed = warnState?.suppressed ?? 0
      this.bufferWarnState.set(sessionId, { at: now, suppressed: 0 })
      this.logger.warn('Buffered ACP frame for later replay', {
        sessionId: shortSessionId(sessionId),
        method: frame.method,
        buffered: bounded.length,
        ...(suppressed > 0 ? { suppressed } : {}),
      })
    } else {
      warnState.suppressed += 1
    }
  }

  private pruneFrameBuffer(sessionId: string, now = Date.now()): void {
    const list = this.recentFrames.get(sessionId)
    if (list === undefined) return
    if (list.length === 0) {
      this.recentFrames.delete(sessionId)
      this.bufferWarnState.delete(sessionId)
      return
    }
    const validAfter = now - ACP_FRAME_BUFFER_TTL_MS
    if (!this.unorderedFrameLists.has(list)) {
      if (list[0]!.at >= validAfter) return
      if (list[list.length - 1]!.at < validAfter) {
        this.recentFrames.delete(sessionId)
        this.bufferWarnState.delete(sessionId)
        return
      }
      let firstValid = 1
      while (firstValid < list.length && list[firstValid]!.at < validAfter) firstValid += 1
      this.recentFrames.set(sessionId, list.slice(firstValid))
      return
    }
    const next = list.filter(frame => frame.at >= validAfter)
    if (next.length === 0) {
      this.recentFrames.delete(sessionId)
      this.bufferWarnState.delete(sessionId)
    } else {
      this.unorderedFrameLists.add(next)
      this.recentFrames.set(sessionId, next)
    }
  }

  private pruneAllFrameBuffers(now: number): void {
    this.lastBufferGlobalPruneAt = now
    for (const sessionId of [...this.recentFrames.keys()]) {
      this.pruneFrameBuffer(sessionId, now)
    }
  }

  private evictExcessBufferedSessions(now: number): void {
    if (this.recentFrames.size <= MAX_BUFFERED_ACP_SESSIONS) return
    this.pruneAllFrameBuffers(now)
    while (this.recentFrames.size > MAX_BUFFERED_ACP_SESSIONS) {
      const oldest = this.recentFrames.keys().next().value
      if (oldest === undefined) break
      this.recentFrames.delete(oldest)
      this.bufferWarnState.delete(oldest)
    }
  }

  private async handleUnavailable(backend: string, code: string): Promise<void> {
    if (this.closed) return
    // Synchronously drain pending approvals for the failed backend before any await.
    const failedApprovals: Array<[string, PendingApproval]> = []
    for (const [handle, approval] of [...this.approvals.entries()]) {
      if (approval.backend !== backend) continue
      this.deleteApproval(handle)
      this.attention?.onInteractionResolved(acpApprovalItemId(approval.backend, handle))
      failedApprovals.push([handle, approval])
    }
    this.detachedApprovalBudget.releasePrefix(`acp:${backend}:`)
    if (failedApprovals.length > 0) this.scheduleApprovalExpiry()
    this.attention?.onBackendCleared('acp', backend)
    for (const [, approval] of failedApprovals) {
      void approval.client.respondError(approval.upstreamId, -32800, 'ACP backend unavailable.').catch(() => undefined)
    }
    // Scope and close the failed backend's streams before any await: a restart can
    // install a replacement adapter while this handler is suspended, and its own
    // streams must not be failed by the previous generation.
    const sessions = new Set<string>()
    for (const [sessionId, ownerBackend] of this.sessionBackends) {
      // A session with a running turn keeps its stream: closing it now would make a
      // connected Client stop listening before the turn reports how it ended.
      if (ownerBackend === backend && !this.promptsInProgress.has(sessionId)) sessions.add(sessionId)
    }
    const failures = sessions.size === 0
      ? Promise.resolve()
      : Promise.all([...this.peers.values()].map(peer => peer.failStreams('failed', sessions)))
    // The instance entry stays in place: a prompt already running against it
    // publishes its terminal failure only while `current()` still matches. It is
    // not ready, so `launchAcp` replaces it on the next start.
    this.pendingCatalogRefresh.delete(backend)
    this.clearPagedHistoryCachePrefix(`${backend}:`)
    const instance = this.backendInstances.get(backend)
    if (instance !== undefined) await this.disposeInstance(instance).catch(() => undefined)
    // A crash after real uptime is a new episode; one shortly after launch keeps
    // its budget so a permanently broken adapter cannot retry forever.
    if (instance !== undefined && Date.now() - instance.startedAt >= BACKEND_STABLE_MS) {
      this.restartAttempts.delete(backend)
    }
    await failures
    if (this.closed) return
    this.available = this.availableBackends().length > 0
    if (this.available) {
      // Another adapter still answers; surface the loss and retry this one later
      // instead of reporting the whole Remote domain as down.
      this.state = 'ready'
      this.logger.warn('ACP backend unavailable; other backends remain ready', { id: backend, code })
    } else {
      this.state = 'restarting'
      this.unavailableCode = code
    }
    this.scheduleBackendRestart(backend)
  }

  // Retries are tracked per backend so one failing adapter cannot consume, or be
  // reset by, another adapter's attempts.
  private scheduleBackendRestart(backend: string): void {
    if (this.closed) return
    if (!this.config.enabled || !this.enabledBackends().includes(backend)) {
      this.syncIdleUnavailableState()
      return
    }
    if (this.pendingReconfiguration.has(backend)) return
    if (this.restartTimers.has(backend)) return
    const attempt = this.restartAttempts.get(backend) ?? 0
    if (attempt >= this.restartDelaysMs.length) {
      this.logger.warn('ACP backend restart attempts exhausted', { id: backend })
      this.syncIdleUnavailableState()
      return
    }
    this.restartAttempts.set(backend, attempt + 1)
    const timer = setTimeout(() => {
      this.restartTimers.delete(backend)
      void this.restartBackend(backend)
    }, this.restartDelaysMs[attempt]!)
    timer.unref?.()
    this.restartTimers.set(backend, timer)
  }

  private syncIdleUnavailableState(): void {
    if (this.closed || this.pendingReconfiguration.size > 0 || this.isAvailable()) return
    if (this.restartTimers.size > 0 || this.launching.size > 0) return
    this.state = this.config.enabled && this.enabledBackends().length > 0 ? 'unavailable' : 'disabled'
  }

  private async restartBackend(backend: string): Promise<void> {
    if (this.closed) return
    let failedCode: string | undefined
    try {
      await this.launchSerialized(backend)
      if (!this.closed && this.pendingReconfiguration.size === 0 && this.isAvailable()) this.state = 'ready'
    } catch (error) {
      failedCode = errorCode(error)
      this.logger.warn('ACP backend restart failed', { id: backend, code: failedCode })
      if (!this.isAvailable()) this.unavailableCode ??= failedCode
    }
    if (this.closed) return
    if (this.availableBackends().includes(backend)) return
    if (isBinaryUnavailableCode(failedCode)) {
      this.syncIdleUnavailableState()
      return
    }
    this.scheduleBackendRestart(backend)
  }

  private clearBackendRestarts(): void {
    for (const timer of this.restartTimers.values()) clearTimeout(timer)
    this.restartTimers.clear()
    this.restartAttempts.clear()
  }

  private scheduleApprovalExpiry(): void {
    if (this.approvalExpiryTimer !== undefined) {
      clearTimeout(this.approvalExpiryTimer)
      this.approvalExpiryTimer = undefined
    }
    const next = [...this.approvals.values()].reduce<number | undefined>((min, item) => {
      if (min === undefined || item.expiresAt < min) return item.expiresAt
      return min
    }, undefined)
    if (next === undefined) return
    this.approvalExpiryTimer = setTimeout(() => {
      this.approvalExpiryTimer = undefined
      const now = Date.now()
      const expired: Array<[string, PendingApproval]> = []
      for (const [handle, approval] of [...this.approvals.entries()]) {
        if (approval.expiresAt <= now) {
          this.deleteApproval(handle)
          this.attention?.onInteractionResolved(acpApprovalItemId(approval.backend, handle))
          expired.push([handle, approval])
        }
      }
      this.scheduleApprovalExpiry()
      for (const [, approval] of expired) {
        void approval.client.respondError(approval.upstreamId, -32800, 'Cursor approval expired.').catch(() => undefined)
      }
    }, Math.max(0, next - Date.now()))
    this.approvalExpiryTimer.unref?.()
  }

  private deleteApproval(handle: string): boolean {
    const existing = this.approvals.get(handle)
    if (existing === undefined) return false
    this.approvals.delete(handle)
    this.detachedApprovalBudget.release(acpDetachedBudgetKey(existing.backend, handle))
    return true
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

  private attentionSessionInfo(backend: string, sessionId: string) {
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

  private async syncPermissionModeIfCompatible(backend: string, sessionId: string, preset: 'workspace-write' | 'danger-full-access'): Promise<void> {
    const client = this.backendInstances.get(backend)?.client
    if (!client) return
    const modes = await client.call('dsh/sessionModes', { sessionId }).catch(() => undefined)
    if (!isRecord(modes) || !Array.isArray(modes.availableModes)) return
    const current = typeof modes.currentModeId === 'string' ? modes.currentModeId : undefined
    const permissionModes = new Set(['default', 'accept-edits', 'auto', 'acceptEdits', 'bypassPermissions', 'dontAsk', 'yolo', 'full-auto'])
    if (current && !permissionModes.has(current)) return
    const ids = modes.availableModes
      .filter((item): item is { id: string } => isRecord(item) && typeof item.id === 'string')
      .map(item => item.id)
    const target = preset === 'danger-full-access'
      ? ['auto', 'bypassPermissions', 'yolo', 'full-auto', 'accept-edits', 'acceptEdits'].find(id => ids.includes(id))
      : ids.find(id => id === 'default')
    if (target && target !== current) {
      const result = await client.call('session/set_mode', { sessionId, modeId: target })
      if (isRecord(result) && typeof result.currentModeId === 'string' && result.currentModeId !== target) {
        throw new RpcError('CURSOR_UPSTREAM_ERROR', 'The ACP backend did not apply the requested mode.')
      }
    }
  }

  private initializeResult(params: Record<string, unknown>, backend?: string): Record<string, unknown> {
    const requested = typeof params.protocolVersion === 'number' ? params.protocolVersion : 1
    const actualBackend = backend ?? this.defaultBackend()
    const inst = this.backendInstances.get(actualBackend)
    const caps = inst?.client.capabilities?.() ?? {}
    const authMethods = inst?.client.authMethods?.() ?? []
    const supportsImage = actualBackend !== 'copilot' && (actualBackend === 'antigravity'
      || actualBackend === 'hermes'
      || actualBackend === 'kimi'
      || caps.promptCapabilities?.image === true)
    return {
      protocolVersion: requested,
      agentInfo: {
        name: actualBackend === 'antigravity' ? 'antigravity' : 'dsh-remote-acp',
        version: PLUGIN_VERSION,
      },
      backend: actualBackend,
      availableBackends: this.availableBackends(),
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

  private callUpstream(method: string, params: unknown): Promise<unknown> {
    return this.requireAcp().call(method, params)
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

  private captureCatalogClient(backend: string) {
    const client = this.requireAcp(backend)
    const instance = this.backendInstances.get(backend)
    return { client, assertCurrent: () => {
      if (this.closed || this.backendInstances.get(backend) !== instance || this.requireAcp(backend) !== client) {
        throw new RpcError('CURSOR_UNAVAILABLE', 'The ACP backend changed while resolving session authority.')
      }
    } }
  }

  private async resolveCatalogCwd(rawCwd: string, assertCurrent: () => void): Promise<string | undefined> {
    for (const candidate of catalogCwdCandidates(rawCwd)) {
      // Directory I/O can outlive a backend restart/reconfiguration. Only the
      // directory failure is skippable; a stale generation must reject the RPC.
      const canonical = await this.requireExistingDirectory(candidate).catch(() => undefined)
      assertCurrent()
      if (canonical) return canonical
    }
    return undefined
  }

  private async listCatalogSessions(backend: string, cwd?: string): Promise<Array<{ sessionId: string; cwd: string; title?: string; updatedAt?: string }>> {
    const { client, assertCurrent } = this.captureCatalogClient(backend)
    const items: Array<{ sessionId: string; cwd: string; title?: string; updatedAt?: string }> = []
    let queryCwd: string | undefined = cwd
    let cursor: string | undefined
    const seen = new Set<string>()
    for (let page = 0; page < 100; page++) {
      let result: unknown
      try {
        result = await client.call('session/list', { ...(queryCwd ? { cwd: queryCwd } : {}), ...(cursor ? { cursor } : {}) })
      } catch (error) {
        // Older Cursor CLI releases or minimal mock adapters may not implement session/list.
        if (backend === 'cursor' && readSessionUpstreamFailure(error)?.code === -32601) {
          assertCurrent()
          return items
        }
        throw error
      }
      assertCurrent()
      if (backend === 'cursor' && isRecord(result) && result.sessions === undefined && Object.keys(result).length === 0) {
        return items
      }
      if (!isRecord(result) || !Array.isArray(result.sessions)
        || (result.nextCursor != null && (typeof result.nextCursor !== 'string' || result.nextCursor.length === 0))) {
        throw new RpcError('INVALID_MESSAGE', 'The ACP session catalog response is invalid.')
      }
      // On Windows, native `agy acp` may store cwds as `/d%3A/...` and return an empty page when
      // queried with a native `D:\...` cwd; fall back once to an unfiltered catalog scan.
      if (process.platform === 'win32' && backend === 'antigravity' && queryCwd !== undefined
        && page === 0 && result.sessions.length === 0 && result.nextCursor == null) {
        queryCwd = undefined
        page = -1
        continue
      }
      for (const item of result.sessions) {
        if (!isRecord(item) || typeof item.sessionId !== 'string' || typeof item.cwd !== 'string') continue
        const canonical = await this.resolveCatalogCwd(item.cwd, assertCurrent)
        if (!canonical || (cwd && canonical !== cwd)) continue
        if (this.sessionBackends.has(item.sessionId) && this.sessionBackends.get(item.sessionId) !== backend) continue
        const trusted = this.sessionCwds.get(item.sessionId)
        if (trusted && (trusted.backend !== backend || trusted.cwd !== canonical)) continue
        this.sessionCwds.set(item.sessionId, { backend, cwd: canonical })
        this.sessionBackends.set(item.sessionId, backend)
        if (typeof item.title === 'string') this.rememberSessionTitle(item.sessionId, item.title, { backend })
        if (backend === 'opencode' && item.archived === true) continue
        items.push({ sessionId: item.sessionId, cwd: canonical,
          ...(typeof item.title === 'string' ? { title: item.title } : {}),
          ...(typeof item.updatedAt === 'string' ? { updatedAt: item.updatedAt } : {}) })
      }
      if (result.nextCursor == null) return items
      if (seen.has(result.nextCursor) || page === 99) {
        throw new RpcError('INVALID_MESSAGE', 'The ACP session catalog pagination did not complete.')
      }
      cursor = result.nextCursor; seen.add(cursor)
    }
    return items
  }

  private async refreshCatalogSessionsCoalesced(
    backend: string,
  ): Promise<Array<{ sessionId: string; cwd: string; title?: string; updatedAt?: string }>> {
    const { client, assertCurrent } = this.captureCatalogClient(backend)
    const existing = this.pendingCatalogRefresh.get(backend)
    if (existing !== undefined && existing.client === client) {
      const result = await existing.promise
      assertCurrent()
      return result
    }
    const entry = {
      client,
      promise: this.listCatalogSessions(backend),
    }
    this.pendingCatalogRefresh.set(backend, entry)
    try {
      const result = await entry.promise
      assertCurrent()
      return result
    } finally {
      if (this.pendingCatalogRefresh.get(backend) === entry) {
        this.pendingCatalogRefresh.delete(backend)
      }
    }
  }

  private async catalogSessionCwd(backend: string, sessionId: string): Promise<string> {
    const { assertCurrent } = this.captureCatalogClient(backend)
    if (!this.sessionCwds.has(sessionId)) await this.refreshCatalogSessionsCoalesced(backend)
    assertCurrent()
    const session = this.sessionCwds.get(sessionId)
    if (!session || session.backend !== backend) throw new RpcError('ACP_WORKSPACE_UNAVAILABLE', 'The ACP session has no trusted workspace.')
    const canonical = await this.requireExistingDirectory(session.cwd)
    assertCurrent()
    const current = this.sessionCwds.get(sessionId)
    if (canonical !== session.cwd || current?.backend !== backend || current.cwd !== canonical) {
      throw new RpcError('ACP_WORKSPACE_UNAVAILABLE', 'The ACP session workspace authority changed.')
    }
    return canonical
  }

  private async requireExistingDirectory(path: string): Promise<string> {
    if (!isAbsolute(path)) {
      throw new RpcError('CURSOR_PATH_NOT_ALLOWED', 'The Cursor working directory must be an absolute path.')
    }
    try {
      const canonical = await realpath(path)
      const info = await stat(canonical)
      if (!info.isDirectory()) {
        throw new RpcError('CURSOR_PATH_NOT_ALLOWED', 'The Cursor working directory must be an existing directory.')
      }
      return canonical
    } catch (error) {
      if (error instanceof RpcError) throw error
      throw new RpcError('CURSOR_PATH_NOT_ALLOWED', 'The Cursor working directory must be an existing directory.')
    }
  }

  private async hasHomeWorkspace(backend: string, canonical: string): Promise<boolean> {
    // Workspace IDs encode client-supplied paths. Only the Host's own catalog
    // can establish membership, even when the workspace has no sessions yet.
    const { workspaces, deletedPaths } = await this.workspaceStore.listWorkspaces(backend)
    if (deletedPaths.has(canonical)) return false
    if (workspaces.some(item => item.path === canonical || item.path === homedir())) return true
    if (this.isNativeCatalogBackend(backend)) {
      return (await this.refreshCatalogSessionsCoalesced(backend)).some(item => item.cwd === canonical)
    }
    return backend === 'antigravity' && (await discoverAntigravityWorkspaces()).includes(canonical)
  }

  private async requireAllowedWorkspaceDirectory(path: string, sessionBackend?: string): Promise<string> {
    const canonical = await this.requireExistingDirectory(path)
    const allowExistingUserHome = sessionBackend !== undefined && path === canonical
      && canonical === await realpath(homedir()).catch(() => undefined)
      && await this.hasHomeWorkspace(sessionBackend, canonical)
    const options = {
      invalidCode: 'CURSOR_PATH_NOT_ALLOWED',
      deniedCode: 'CURSOR_PATH_NOT_ALLOWED',
      ...(allowExistingUserHome ? { existingUserHome: canonical } : {}),
    }
    await assertAllowedWorkspacePath(path, options)
    if (canonical !== path) await assertAllowedWorkspacePath(canonical, options)
    return canonical
  }

  private async listDirectory(path: string): Promise<AcpDirectoryListing> {
    const home = homedir()
    const target = path.trim() === '~' || path.trim() === ''
      ? home
      : path.startsWith('~/')
        ? join(home, path.slice(2))
        : path
    const canonical = await this.requireExistingDirectory(isAbsolute(target) ? target : resolve(target))
    const names = await readdir(canonical)
    const entries: AcpDirectoryEntry[] = []
    let truncated = false
    for (const name of names.sort((a, b) => a.localeCompare(b))) {
      if (entries.length >= ACP_DIRECTORY_ENTRY_LIMIT) {
        truncated = true
        break
      }
      const child = join(canonical, name)
      try {
        const info = await stat(child)
        if (!info.isDirectory()) continue
        entries.push({ name, path: child, hidden: name.startsWith('.') })
      } catch {
        // Skip unreadable entries.
      }
    }
    return {
      path: canonical,
      home,
      crumbs: buildCrumbs(canonical, home),
      entries,
      truncated,
    }
  }

  private async disposeInstance(inst: { client: CursorAcpLike; unsubscribeInbound: () => void; unsubscribeUnavailable: () => void }): Promise<void> {
    inst.unsubscribeInbound()
    inst.unsubscribeUnavailable()
    await inst.client.close()
  }

  private async disposeAllInstances(): Promise<void> {
    for (const inst of this.backendInstances.values()) {
      await this.disposeInstance(inst)
    }
    this.backendInstances.clear()
  }
}

export type { PublishAcpFrame }

function parseCallEnvelope(input: unknown): { method: string; params: unknown } {
  if (!isRecord(input) || typeof input.method !== 'string') {
    throw new RpcError('INVALID_MESSAGE', 'The Cursor call envelope is invalid.')
  }
  return { method: input.method, params: input.params ?? {} }
}

function parseRespondEnvelope(input: unknown): {
  requestHandle: string
  decision: 'allow-once' | 'reject-once' | 'cancel'
  result?: unknown
} {
  if (!isRecord(input) || typeof input.requestHandle !== 'string' || input.requestHandle.length === 0
    || Object.keys(input).some(key => !['requestHandle', 'decision', 'result'].includes(key))
    || typeof input.decision !== 'string' || !['allow-once', 'reject-once', 'cancel'].includes(input.decision)) {
    throw new RpcError('INVALID_MESSAGE', 'The ACP respond envelope is invalid.')
  }
  return input as ReturnType<typeof parseRespondEnvelope>
}

function permissionOptions(params: unknown): PendingApproval['options'] {
  if (!isRecord(params) || !Array.isArray(params.options) || params.options.length === 0) {
    throw new Error('Missing permission options')
  }
  const ids = new Set<string>()
  const options = params.options.map(option => {
    if (!isRecord(option) || typeof option.optionId !== 'string' || !option.optionId
      || typeof option.kind !== 'string' || !['allow_once', 'allow_always', 'reject_once', 'reject_always'].includes(option.kind)
      || ids.has(option.optionId)) throw new Error('Invalid permission option')
    ids.add(option.optionId)
    return { kind: option.kind, optionId: option.optionId }
  })
  for (const kind of ['allow_once', 'reject_once']) {
    if (options.filter(option => option.kind === kind).length > 1) throw new Error('Ambiguous permission option')
  }
  return options
}

function mapPermissionDecision(params: ReturnType<typeof parseRespondEnvelope>, pending: PendingApproval): unknown {
  const invalid = () => new RpcError('INVALID_MESSAGE', 'The ACP approval result is not allowed.')
  if (pending.method === 'session/request_permission') {
    if (params.result !== undefined) throw invalid()
    if (params.decision === 'cancel') return undefined
    const kind = params.decision === 'allow-once' ? 'allow_once' : 'reject_once'
    const option = pending.options.find(item => item.kind === kind)
    if (!option) throw invalid()
    return { outcome: { outcome: 'selected', optionId: option.optionId } }
  }
  if (pending.method === 'cursor/ask_question' && params.decision === 'allow-once') {
    if (params.result === undefined) return { outcome: { outcome: 'answered' } }
    if (!isRecord(params.result)) throw invalid()
    const outcomeRecord = isRecord(params.result.outcome) ? params.result.outcome : params.result
    const outcomeKind = typeof outcomeRecord.outcome === 'string' ? outcomeRecord.outcome : 'answered'
    if (outcomeKind !== 'answered' && outcomeKind !== 'selected') throw invalid()
    const allowedKeys = new Set(['outcome', 'answers', 'selectedOptionIds', 'response'])
    if (Object.keys(outcomeRecord).some(key => !allowedKeys.has(key))) throw invalid()
    return {
      outcome: {
        outcome: outcomeKind,
        ...(outcomeRecord.answers !== undefined ? { answers: outcomeRecord.answers } : {}),
        ...(outcomeRecord.selectedOptionIds !== undefined ? { selectedOptionIds: outcomeRecord.selectedOptionIds } : {}),
        ...(typeof outcomeRecord.response === 'string' ? { response: outcomeRecord.response } : {}),
      },
    }
  }
  const outcome = pending.method === 'cursor/create_plan'
    ? params.decision === 'allow-once' ? 'accepted' : params.decision === 'cancel' ? 'cancelled' : 'rejected'
    : 'cancelled'
  if (params.result !== undefined) {
    if (!isRecord(params.result) || Object.keys(params.result).length !== 1
      || !isRecord(params.result.outcome) || Object.keys(params.result.outcome).length !== 1
      || params.result.outcome.outcome !== outcome) throw invalid()
  }
  return { outcome: { outcome } }
}

function readSessionId(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  return typeof value.sessionId === 'string' ? value.sessionId : undefined
}

function readNestedSessionId(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  if (isRecord(value.update) && typeof value.update.sessionId === 'string') return value.update.sessionId
  return undefined
}

function sanitizeSessionResult(value: unknown): unknown {
  if (!isRecord(value)) return value
  const next: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'sessionId' || key === 'stopReason' || key === 'mode' || key === 'currentModeId' || key === 'modes') {
      next[key] = entry
    }
  }
  return Object.keys(next).length > 0 ? next : value
}

function sanitizeUsage(value: unknown): Record<string, number> | undefined {
  if (!isRecord(value)) return undefined
  const aliases: ReadonlyArray<readonly [string, string]> = [
    ['inputTokens', 'inputTokens'],
    ['input_tokens', 'inputTokens'],
    ['outputTokens', 'outputTokens'],
    ['output_tokens', 'outputTokens'],
    ['cacheReadTokens', 'cacheReadTokens'],
    ['cache_read_tokens', 'cacheReadTokens'],
    ['cachedReadTokens', 'cacheReadTokens'],
    ['cached_read_tokens', 'cacheReadTokens'],
    ['cacheWriteTokens', 'cacheWriteTokens'],
    ['cache_write_tokens', 'cacheWriteTokens'],
    ['cachedWriteTokens', 'cacheWriteTokens'],
    ['cached_write_tokens', 'cacheWriteTokens'],
    ['reasoningTokens', 'reasoningTokens'],
    ['reasoning_tokens', 'reasoningTokens'],
    ['thoughtTokens', 'reasoningTokens'],
    ['thought_tokens', 'reasoningTokens'],
    ['totalTokens', 'totalTokens'],
    ['total_tokens', 'totalTokens'],
  ]
  const normalized: Record<string, number> = {}
  for (const [source, target] of aliases) {
    const num = value[source]
    if (typeof num === 'number' && Number.isFinite(num) && num >= 0 && normalized[target] === undefined) {
      normalized[target] = num
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined
}

function parsePublicSessionId(value: string, strictNativeId = false): { prefix: string; backend: string; nativeId: string } | undefined {
  const match = /^([a-z0-9][a-z0-9._-]{0,31}):(.+)$/i.exec(value)
  if (!match) return undefined
  const prefix = match[1]!
  const nativeId = match[2]!
  if (strictNativeId && !/^[A-Za-z0-9_-]{1,240}$/.test(nativeId)) return undefined
  const backend = prefix === 'acp' ? 'antigravity' : prefix
  if (backend === 'codex' || backend === 'harness') return undefined
  if (!isValidAcpBackendId(backend)) return undefined
  return { prefix, backend, nativeId }
}

function buildCrumbs(path: string, home: string): AcpDirectoryEntry[] {
  const crumbs: AcpDirectoryEntry[] = []
  let current = path
  while (true) {
    crumbs.unshift({
      name: current === home ? '~' : basename(current) || current,
      path: current,
      hidden: false,
    })
    const parent = resolve(current, '..')
    if (parent === current) break
    if (home !== '' && relative(home, current) === '' && current !== home) break
    current = parent
    if (crumbs.length >= 32) break
  }
  return crumbs
}

/**
 * Prefer `~/.local/bin/agent` when the user kept the default command. Explicit
 * binary configuration is never rewritten.
 */
export function cursorBinaryCandidates(configured: string): string[] {
  const userHome = homedir()
  if (configured === 'agy' || configured === 'antigravity') {
    return [
      join(userHome, '.local', 'bin', 'agy'),
      'agy',
    ]
  }
  if (configured === 'agent' || configured === 'cursor') {
    return [
      join(userHome, '.local', 'bin', 'agent'),
      'agent',
    ]
  }
  if (configured === 'opencode') {
    return [
      // Official installer location (curl -fsSL https://opencode.ai/install | bash).
      join(userHome, '.opencode', 'bin', 'opencode'),
      join(userHome, '.local', 'bin', 'opencode'),
      'opencode',
    ]
  }
  if (configured === 'kimi') {
    return [
      join(userHome, '.kimi-code', 'bin', 'kimi'),
      join(userHome, '.local', 'bin', 'kimi'),
      'kimi',
    ]
  }
  if (configured === 'copilot') {
    return [
      join(userHome, '.local', 'bin', 'copilot'),
      'copilot',
    ]
  }
  return [configured]
}

const SAFE_ACP_ERROR_MESSAGES: Record<string, string> = {
  OPENCODE_HISTORY_TOO_LARGE: 'OpenCode history exceeds the transfer limit.',
  OPENCODE_HISTORY_BUSY: 'An OpenCode history read is already in progress.',
  OPENCODE_CLOSED: 'OpenCode ACP is closed.',
  OPENCODE_UNAVAILABLE: 'OpenCode ACP is not available.',
  OPENCODE_STARTING: 'OpenCode ACP is already starting.',
  OPENCODE_BINARY_UNAVAILABLE: 'OpenCode ACP communication failed.',
  OPENCODE_ACP_EXITED: 'OpenCode ACP exited unexpectedly.',
  OPENCODE_INITIALIZE_FAILED: 'OpenCode ACP initialization failed.',
  OPENCODE_REQUEST_TIMEOUT: 'OpenCode ACP request timed out.',
  OPENCODE_ARCHIVE_UNAVAILABLE: 'The Host OpenCode native API is unavailable.',
  OPENCODE_CLI_PROBE_FAILED: 'The Host OpenCode CLI probe failed.',
  OPENCODE_UPSTREAM_ERROR: 'OpenCode ACP rejected the request.',
  ACP_CLOSED: 'The ACP backend is closed.',
  ACP_INVALID_SESSION: 'The ACP backend returned an invalid session.',
  ACP_PROCESS_LIMIT: 'Too many ACP sessions are active.',
  ACP_HISTORY_TOO_LARGE: 'The ACP session history exceeds the transfer limit.',
  ACP_SESSION_NOT_LOADED: 'Load the ACP session before continuing.',
  ACP_SESSION_BUSY: 'The ACP session is busy.',
  ACP_SESSION_ARCHIVED: 'This ACP session is archived.',
  ACP_AUTH_REQUIRED: 'Authentication is required for the ACP backend.',
  PROMPT_IN_PROGRESS: 'An ACP reply is already in progress.',
  ANTIGRAVITY_INIT_TIMEOUT: 'Antigravity initialization timed out.',
  ANTIGRAVITY_EXITED: 'Antigravity ACP exited unexpectedly.',
  ANTIGRAVITY_TURN_FAILED: 'Antigravity turn failed.',
  SESSION_MISMATCH: 'The ACP session does not match the active conversation.',
  METHOD_NOT_SUPPORTED: 'The ACP backend does not support this method.',
  INVALID_MESSAGE: 'The ACP request parameters are invalid.',
}

const SAFE_ACP_ERROR_SUFFIXES: ReadonlyArray<readonly [string, string]> = [
  ['_UPSTREAM_ERROR', 'The ACP backend rejected the request.'],
  ['_CLOSED', 'The ACP backend is closed.'],
  ['_UNAVAILABLE', 'The ACP backend is not available.'],
  ['_STARTING', 'The ACP backend is already starting.'],
  ['_BINARY_UNAVAILABLE', 'The ACP backend communication failed.'],
  ['_ACP_EXITED', 'The ACP backend exited unexpectedly.'],
  ['_INITIALIZE_FAILED', 'The ACP backend initialization failed.'],
  ['_REQUEST_TIMEOUT', 'The ACP backend request timed out.'],
  ['_RESPONSE_TOO_LARGE', 'The ACP backend response exceeded the limit.'],
  ['_INVALID_RESPONSE', 'The ACP backend emitted an invalid response.'],
]

function safeAcpRpcMessage(error: CursorAcpError | OpencodeAcpError | AntigravityAcpError): string {
  if (error instanceof CursorAcpError && error.authDiagnostic?.authStatus === 'auth_required') {
    return 'The ACP backend authentication failed.'
  }
  if (error.code === 'OPENCODE_UPSTREAM_ERROR' && error.message === 'OpenCode ACP authentication failed.') {
    return 'OpenCode ACP authentication failed.'
  }
  const exact = SAFE_ACP_ERROR_MESSAGES[error.code]
  if (exact !== undefined) return exact
  for (const [suffix, message] of SAFE_ACP_ERROR_SUFFIXES) {
    if (error.code.endsWith(suffix)) return message
  }
  return 'The ACP backend could not complete the request.'
}

/**
 * Convert typed OpenCode/Cursor/Antigravity adapter failures into safe RpcErrors
 * at the gateway boundary so RpcRouter preserves specific error codes without ever
 * leaking raw upstream guidance, host paths, or causes onto the wire.
 */
function mapAcpError(error: unknown, includeUpstreamDetails = false): unknown {
  if (error instanceof RpcError) return error
  if (!(error instanceof OpencodeAcpError || error instanceof CursorAcpError || error instanceof AntigravityAcpError)) return error
  const code = /^[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : 'INTERNAL_ERROR'
  if (code === 'INTERNAL_ERROR') return new RpcError('INTERNAL_ERROR', 'The Host could not complete the request.')
  const upstream = includeUpstreamDetails && (code.endsWith('_UPSTREAM_ERROR') || code === 'ACP_AUTH_REQUIRED' || code === 'ANTIGRAVITY_TURN_FAILED')
    ? readSessionUpstreamFailure(error)
    : undefined
  return new RpcError(code, safeAcpRpcMessage(error), upstream !== undefined ? { upstream } : undefined)
}

function errorCode(error: unknown): string {
  if (error instanceof CursorAcpError || error instanceof OpencodeAcpError || error instanceof AntigravityAcpError || error instanceof RpcError) return error.code
  return 'CURSOR_UNAVAILABLE'
}

const OVERSIZED_FRAME_ERROR_CODES = new Set(['RESPONSE_TOO_LARGE', 'FRAME_TOO_LARGE', 'PAYLOAD_TOO_LARGE'])
// Live vs replay ACP event envelope difference: `hostTurnActive: true` -> `false` (+1B),
// `,"replayed":true` (+16B), plus margin for timestamp digit rollover.
const MAX_ACP_REPLAY_ENVELOPE_DELTA_BYTES = 24

function isOversizedAcpFrame(
  sessionId: string,
  frame: { method: string; params: unknown },
  maxBytes = MAX_SECURE_MESSAGE_BYTES,
): boolean {
  const envelopeBudget = ACP_ENVELOPE_UPPER_BOUND_BYTES + (sessionId.length + frame.method.length) * 6
  if (!mayExceedJsonUtf8Limit(frame.params, maxBytes - envelopeBudget)) return false
  return encodeMessage(createEvent('agent.acp.frame', {
    streamId: `session:${sessionId}`,
    // Budget for the largest delivery envelope, including offline replay.
    hostTurnActive: false,
    replayed: true,
    frame,
  })).byteLength > maxBytes
}

function isResponseTooLarge(error: unknown): boolean {
  const seen = new Set<unknown>()
  let current: unknown = error
  while (current !== undefined && current !== null && !seen.has(current) && seen.size < 8) {
    seen.add(current)
    if (isRecord(current) && typeof current.code === 'string' && OVERSIZED_FRAME_ERROR_CODES.has(current.code)) {
      return true
    }
    const message = current instanceof Error
      ? current.message
      : isRecord(current) && typeof current.message === 'string'
        ? current.message
        : undefined
    if (message !== undefined && /secure message exceeds the reassembly limit|exceeds the secure channel limit/i.test(message)) {
      return true
    }
    current = current instanceof Error
      ? current.cause
      : isRecord(current)
        ? current.cause
        : undefined
  }
  return false
}

function shortSessionId(sessionId: string): string {
  return sessionId.length <= 16 ? sessionId : `${sessionId.slice(0, 8)}…${sessionId.slice(-4)}`
}

function takeTurnCatchUp(
  turnCatchUp: Map<string, Array<{ method: string; params: unknown }>>,
  sessionId: string,
): Array<{ method: string; params: unknown }> {
  const list = turnCatchUp.get(sessionId) ?? []
  turnCatchUp.delete(sessionId)
  return list
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function buildAcpApprovalFrameParams(
  rawParams: unknown,
  requestHandle: string,
  sessionId: string,
  method: string,
): Record<string, unknown> {
  return {
    ...(isRecord(rawParams) ? rawParams : {}),
    requestHandle,
    sessionId,
    upstreamMethod: method,
  }
}

function acpApprovalSummary(method: string, params: unknown): string | undefined {
  if (isRecord(params)) {
    if (isRecord(params.toolCall)) {
      const title = typeof params.toolCall.title === 'string' && params.toolCall.title.trim().length > 0
        ? params.toolCall.title.trim()
        : undefined
      if (title !== undefined) return title
    }
    for (const key of ['question', 'title', 'reason', 'command', 'prompt', 'message']) {
      const candidate = params[key]
      if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim()
    }
  }
  return method === 'cursor/ask_question' ? 'Question requires input' : 'Permission required'
}

function acpDetachedBudgetKey(backend: string, handle: string): string {
  return `acp:${backend}:${handle}`
}

function normalizeSessionTitle(title: unknown, backend?: string): string | undefined {
  if (typeof title !== 'string') return undefined
  const trimmed = title.trim()
  if (trimmed.length === 0 || trimmed === 'Untitled Session') return undefined
  if (backend === 'opencode' && OPENCODE_DEFAULT_TITLE.test(trimmed)) return undefined
  return trimmed
}

function extractPromptFallbackTitle(prompt: unknown): string | undefined {
  if (!Array.isArray(prompt)) return undefined
  for (const part of prompt) {
    if (!isRecord(part) || part.type !== 'text' || typeof part.text !== 'string') continue
    const normalized = part.text.replace(/\s+/g, ' ').trim()
    if (normalized.length > 0) {
      return Array.from(normalized).slice(0, MAX_PROMPT_FALLBACK_TITLE_CHARS).join('')
    }
  }
  return undefined
}

function raceCatalogWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = () => {
      cleanup()
      rejectPromise(signal.reason)
    }
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => { cleanup(); resolvePromise(value) },
      error => { cleanup(); rejectPromise(error) },
    )
  })
}

type BufferedLogEntry = readonly [LogLevel, string, Record<string, unknown> | undefined]

/**
 * Buffers one candidate launch attempt's adapter logs until the gateway has
 * registered the started client. A candidate that fails to start (e.g. a
 * preferred binary path that does not exist while a later candidate works)
 * must not surface warn/error noise, so its buffered entries are discarded;
 * a successful candidate flushes its buffered entries and then forwards
 * live. The wrapper delegates level filtering and redaction to the wrapped
 * logger on flush, so flushing through it keeps the original semantics.
 */
class CandidateStartupLogger {
  readonly logger: SafeLogger
  private buffer: BufferedLogEntry[] = []
  private settled = false

  constructor(private readonly target: SafeLogger) {
    const record = (level: LogLevel) => (message: string, fields?: Record<string, unknown>): void => {
      if (this.settled) this.target[level](message, fields)
      else this.buffer.push([level, message, fields])
    }
    // Plain forwarding object, not a SafeLogger instance: level filtering and
    // formatting stay with the wrapped logger, on flush and live alike.
    this.logger = {
      debug: record('debug'),
      info: record('info'),
      warn: record('warn'),
      error: record('error'),
    } as unknown as SafeLogger
  }

  /** Flush buffered entries, then forward all future logs live. */
  release(): void {
    if (this.settled) return
    this.settled = true
    const pending = this.buffer
    this.buffer = []
    for (const [level, message, fields] of pending) {
      try { this.target[level](message, fields) } catch { /* live logs already went out */ }
    }
  }

  /** Drop buffered entries and forward future logs live (the failed client is closed). */
  discard(): void {
    this.settled = true
    this.buffer = []
  }
}
