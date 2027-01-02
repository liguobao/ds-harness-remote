import type { AcpAuthDiagnostic } from '@ds-harness-remote/protocol'
import type { AttentionBackendObserver } from '../../attention-tracker.js'
import type { DetachedApprovalBudget } from '../../detached-approval-budget.js'
import type { SafeLogger } from '../../logging.js'
import type { ResolvedAcpBackendConfig, ResolvedAcpConfig } from '../../config.js'
import type { TurnDiffLifecycleObserver } from '../../workspace-turn-diff.js'
import type { WorkspaceBridgeState } from '../../workspace-bridge.js'
import type { AcpHistoryMetadata, CursorAcpInbound, CursorAcpLike } from '../adapters/cursor-process.js'
import type { BackendProbeCache } from '../backend-probe-cache.js'
import type { AllowedAcpMethod, parseAcpCall } from '../method-policy.js'
import type { AcpPeerBridge } from '../peer-bridge.js'
import type { AcpWorkspaceStore } from '../workspace-store.js'
import type { AcpWorkspaceTools } from '../workspace-tools.js'

export const PINNED_SESSION_METHODS: ReadonlySet<string> = new Set([
  'dsh/sessionModels',
  'dsh/sessionModes',
  'dsh/selectModel',
  'session/set_mode',
  'session/fork',
  'dsh/selectPermission',
])
export const APPROVAL_TTL_MS = 5 * 60_000
export const MAX_SESSION_TITLE_ENTRIES = 256
export const MAX_PROMPT_FALLBACK_TITLE_CHARS = 60
export const OPENCODE_DEFAULT_TITLE = /^(?:New|Child) session - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
export const DETACHED_ACP_APPROVAL_METHODS: ReadonlySet<string> = new Set([
  'session/request_permission',
  'cursor/ask_question',
])
// A backend that stayed up this long before failing starts a fresh retry budget.
export const BACKEND_STABLE_MS = 30_000
export const DEFAULT_RESTART_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const
export const STRICT_CATALOG_BACKENDS: ReadonlySet<string> = new Set(['pi', 'claude', 'opencode', 'hermes', 'kimi', 'copilot'])
export const ACP_DIRECTORY_ENTRY_LIMIT = 500
export const MAX_BUFFERED_ACP_FRAMES = 200
export const MAX_BUFFERED_ACP_SESSIONS = 64
export const ACP_FRAME_BUFFER_TTL_MS = 5 * 60_000
export const ACP_BUFFER_GLOBAL_PRUNE_INTERVAL_MS = 30_000
export const ACP_BUFFER_WARN_INTERVAL_MS = 10_000
export const ACP_ENVELOPE_UPPER_BOUND_BYTES = 512
export const MAX_TURN_CATCH_UP_FRAMES = 120
export const CATCH_UP_SESSION_UPDATES: ReadonlySet<string> = new Set([
  'agent_thought_chunk',
  'agent_thought',
  'agent_message_chunk',
  'agent_message',
  'user_message_chunk',
  'tool_call',
  'tool_call_update',
])

export type GatewayState = 'disabled' | 'starting' | 'ready' | 'restarting' | 'unavailable'

export interface PendingApproval {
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

export interface BufferedAcpFrameOrigin {
  connectionId: string
  peer?: AcpPeerBridge
  clientRequestId: string
}

export interface BufferedAcpFrame {
  method: string
  params: unknown
  at: number
  origin?: BufferedAcpFrameOrigin
}

export interface PromptTask {
  backend: string
  client: CursorAcpLike
  turnId: string
  origin?: BufferedAcpFrameOrigin
}

export interface AcpDirectoryEntry {
  name: string
  path: string
  hidden: boolean
}

export interface AcpDirectoryListing {
  path: string
  home: string
  crumbs: AcpDirectoryEntry[]
  entries: AcpDirectoryEntry[]
  truncated: boolean
}

export type AcpFactory = (binary: string, logger: SafeLogger, backend: ResolvedAcpBackendConfig) => CursorAcpLike

export interface BackendInstance {
  id: string
  client: CursorAcpLike
  unsubscribeInbound: () => void
  unsubscribeUnavailable: () => void
  startedAt: number
}

export interface CatalogSessionItem {
  sessionId: string
  cwd: string
  title?: string
  updatedAt?: string
}

export interface HistoryTarget {
  rawSessionId: string
  parsedPrefix: { prefix: string; backend: string; nativeId: string } | undefined
  conversationId: string
  boundBackend: string | undefined
  backend: string
}

export interface PendingHistoryRead {
  client: CursorAcpLike
  readEpoch: number
  controller: AbortController
  waiters: Set<() => void>
  promise: Promise<{ events: unknown[]; metadata?: AcpHistoryMetadata }>
}

export interface PagedHistoryCacheEntry {
  readEpoch: number
  client: CursorAcpLike
  cwd: string
  events: unknown[]
  metadata?: AcpHistoryMetadata
  bytes: number
  cachedAt: number
}

export interface PreparingPrompt {
  cancelled: boolean
  turnId?: string
  waiter?: AbortController
}

export interface BackendDiagnosticEntry {
  state: 'disabled' | 'ready' | 'unavailable'
  errorCode?: string
  auth: AcpAuthDiagnostic
  capabilities: Record<string, unknown>
}

export interface GatewayStatus {
  enabled: boolean
  available: boolean
  state: GatewayState
  restartAttempt: number
  error?: string
  availableBackends?: string[]
}

export interface AttentionSessionInfo {
  backend: 'acp'
  acpAdapter: string
  mode: 'agent'
  sessionId: string
  sessionTitle?: string
  workspaceId?: string
  workspaceLabel?: string
}

export interface GatewayCallContext {
  connectionId: string
  call: ReturnType<typeof parseAcpCall>
  assertCurrent: () => void
  diagnosticScope: { authorized: boolean }
  historySignal?: AbortSignal
  hostMcpServers: readonly unknown[]
  scoped: boolean
  sessionId: string | undefined
}

export type GatewayRpcHandler = (host: GatewayHostContext, ctx: GatewayCallContext) => Promise<unknown> | unknown

export interface GatewayHostContext {
  // Mutable scalar/config fields
  config: ResolvedAcpConfig
  available: boolean
  closed: boolean
  state: GatewayState
  unavailableCode: string | undefined
  inboundChain: Promise<void>
  startPromise: Promise<void> | undefined
  approvalExpiryTimer: ReturnType<typeof setTimeout> | undefined
  lastBufferGlobalPruneAt: number
  historyEpoch: number
  minValidHistoryEpoch: number
  pagedHistoryCacheBytes: number
  hasStarted: boolean
  lastOnDemandRecoveryAt: number

  // Readonly dependencies & constants
  readonly logger: SafeLogger
  readonly restartDelaysMs: readonly number[]
  readonly workspaceStore: AcpWorkspaceStore
  readonly detachedApprovalGraceMs: number
  readonly customCreateAcp: boolean
  readonly onDemandCooldownMs: number
  readonly attention: AttentionBackendObserver | undefined
  readonly detachedApprovalBudget: DetachedApprovalBudget
  readonly turnDiff: TurnDiffLifecycleObserver | undefined
  readonly probeCache: BackendProbeCache | undefined
  readonly createAcp: AcpFactory

  // State collections
  readonly backendInstances: Map<string, BackendInstance>
  readonly sessionCwds: Map<string, { backend: string; cwd: string }>
  readonly workspaceState: WorkspaceBridgeState
  readonly terminalOwners: Map<string, string>
  readonly workspaceTools: Map<string, AcpWorkspaceTools>
  readonly peers: Map<string, AcpPeerBridge>
  readonly sessionOwners: Map<string, string>
  readonly sessionBackends: Map<string, string>
  readonly sessionPermissions: Map<string, string>
  readonly appliedPermissionPresets: WeakMap<object, string>
  readonly sessionOperations: Map<string, number>
  readonly approvals: Map<string, PendingApproval>
  readonly restartAttempts: Map<string, number>
  readonly restartTimers: Map<string, NodeJS.Timeout>
  readonly launching: Map<string, { configKey: string; promise: Promise<void> }>
  readonly recentFrames: Map<string, BufferedAcpFrame[]>
  readonly unorderedFrameLists: WeakSet<BufferedAcpFrame[]>
  readonly bufferWarnState: Map<string, { at: number; suppressed: number }>
  readonly promptsInProgress: Map<string, PromptTask>
  readonly cancelledSessions: Set<string>
  readonly preparingPrompts: Map<string, PreparingPrompt>
  readonly turnCatchUp: Map<string, Array<{ method: string; params: unknown }>>
  readonly startingClients: Map<CursorAcpLike, ResolvedAcpBackendConfig>
  readonly pendingReconfiguration: Set<string>
  readonly archivingSessions: Set<string>
  readonly opencodeOperations: Map<string, number>
  readonly historyInvalidatedAt: Map<string, number>
  readonly pendingHistoryReads: Map<string, PendingHistoryRead>
  readonly backendHistoryChains: Map<string, Promise<void>>
  readonly pagedHistoryCache: Map<string, PagedHistoryCacheEntry>
  readonly backendDiagnostics: Map<string, AcpAuthDiagnostic>
  readonly backendErrors: Map<string, string>
  readonly sessionTitles: Map<string, string>
  readonly emptyOpencodeSessions: Set<string>
  readonly sessionTitleOverrides: Set<string>
  readonly promptFallbackTitles: Set<string>
  readonly pendingCatalogRefresh: Map<string, { client: CursorAcpLike; promise: Promise<CatalogSessionItem[]> }>

  // Controlled host operations
  enabledBackends(): string[]
  availableBackends(): string[]
  defaultBackend(): string
  isAvailable(): boolean
  requireAcp(backend?: string): CursorAcpLike
  isNativeCatalogBackend(backend: string): boolean
  requiresCatalogCwd(backend: string): boolean
  isPerSessionIsolatedBackend(backend: string): boolean
  requiresPrePromptLoad(backend: string): boolean
  requireSessionAccess(connectionId: string, sessionId: string, method: AllowedAcpMethod): void
  requireSessionOwner(connectionId: string, sessionId: string): void
  hasTurnInFlight(sessionId: string): boolean
  isSessionBackendReady(sessionId: string): boolean
  rememberSessionTitle(sessionId: string, title: unknown, options?: { backend?: string; override?: boolean; fromPrompt?: boolean }): void
  attentionSessionInfo(backend: string, sessionId: string): AttentionSessionInfo
  tools(connectionId: string): AcpWorkspaceTools
  failSessionStreams(sessionId: string): Promise<void>
  start(): Promise<void>

  // Cross-domain delegates (preserving whitebox spy hooks)
  requireExistingDirectory(path: string): Promise<string>
  requireAllowedWorkspaceDirectory(path: string, sessionBackend?: string): Promise<string>
  resolveAuthorizedSessionCwd(
    connectionId: string,
    peer: AcpPeerBridge | undefined,
    backend: string,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<string>
  catalogSessionCwd(backend: string, sessionId: string): Promise<string>
  refreshCatalogSessionsCoalesced(backend: string): Promise<CatalogSessionItem[]>
  invalidateSessionHistory(sessionId: string): void
  getPagedHistoryCache(key: string, client: CursorAcpLike, conversationId: string, cwd: string): PagedHistoryCacheEntry | undefined
  clearPagedHistoryCachePrefix(prefix: string): void
  publishToSession(
    sessionId: string,
    frame: { method: string; params: unknown },
    originFrame?: { origin: BufferedAcpFrameOrigin; build: () => { method: string; params: unknown } },
  ): Promise<void>
  publishPromptTerminal(
    sessionId: string,
    task: PromptTask,
    update: Record<string, unknown>,
    catchUp: Array<{ method: string; params: unknown }>,
  ): Promise<void>
  handleInbound(backend: string, message: CursorAcpInbound): Promise<void>
  deleteApproval(handle: string): boolean
  scheduleApprovalExpiry(): void
  launchBackendCandidate(backend: ResolvedAcpBackendConfig, binary: string): Promise<void>
}
