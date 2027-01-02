import { codexTaskName } from '@ds-harness-remote/client-core'
import type { CodexPermissionPreset } from '@ds-harness-remote/protocol'
import {
  clampDetachedApprovalGraceSec,
  DEFAULT_DETACHED_APPROVAL_GRACE_SEC,
  type ResolvedCodexConfig,
} from '../config.js'
import type { AttentionBackendObserver } from '../attention-tracker.js'
import { DetachedApprovalBudget } from '../detached-approval-budget.js'
import type { TurnDiffLifecycleObserver } from '../workspace-turn-diff.js'
import type { PeerConnectionContext } from '../connection-controller.js'
import type { SafeLogger } from '../logging.js'
import { RpcError } from '../safe-error.js'
import { readSessionUpstreamFailure } from '../session-upstream-failure.js'
import {
  BackendProbeCache,
  computeBackendProbeFingerprint,
  isBinaryUnavailableCode,
} from '../acp/backend-probe-cache.js'
import { isAnyCommandResolvableAsync } from '../acp/backend-installer.js'
import {
  CodexAppServerClient,
  type CodexAppServerInbound,
  type CodexAppServerLike,
} from './app-server.js'
import {
  CodexApprovalTurnCoordinator,
  DEFAULT_TURN_SILENCE_TIMEOUT_MS,
  type AttentionSessionInfo,
} from './approval-turn-coordinator.js'
import { setBoundedLru } from '../attention-tracker/helpers.js'
import { codexBinaryCandidates, codexBinaryCandidatesAsync } from './binary-discovery.js'
import { CodexFrameBuffer, MAX_BUFFERED_CODEX_FRAMES } from './frame-buffer.js'
import { CodexHistoryReader } from './history-reader.js'
import { CodexDrafts } from './visible-drafts.js'
import { desktopActivity, desktopCandidate, type DesktopActivity } from './desktop-activity.js'
import { goCodexThreadHistory, goTextItem, type GoCodexHistory } from '../hive/history.js'
import { codexThreadGoal, parseCodexCall, threadIdFromParams } from './method-policy.js'
import { CodexPeerBridge, type PublishCodexFrame } from './peer-bridge.js'
import { codexPermissionPresetFromResponse } from './permissions.js'
import { dispatchCodexRpcCall, type CodexCallHooks, type CodexRpcContext } from './rpc-handlers.js'
import {
  accountCanRun, buildAttentionSessionInfo, canTryNextBinary, codexThreadMeta, errorCode,
  extractThreadId, extractTurnId, goalRetainsThread, isActiveGoal, isRecord, isResponseTooLargeError,
  isRetryableCodexStartError, isTerminalThreadStatus, mapAppServerError, maskId, parseCallEnvelope,
  sanitizeCodexInboundParams, type CodexThreadMeta,
} from './sanitizers.js'
import { CodexThreadLifecycle } from './thread-lifecycle.js'
import { CodexAutoTitles } from './auto-title.js'
import { CodexWorkspaceAuthorityService } from './workspace-authority.js'

export { codexBinaryCandidates, codexBinaryCandidatesAsync, MAX_BUFFERED_CODEX_FRAMES }

const MAX_THREAD_META_ENTRIES = 256
const DEFAULT_RESTART_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const

type AppServerFactory = (binary: string, logger: SafeLogger) => CodexAppServerLike

/**
 * Optional Codex business domain inside the existing Remote Plugin. It shares
 * Remote identity/transport with Harness, but owns its App Server process,
 * method policy, subscriptions, leases, and approval handles.
 */
export class CodexRemoteDomain {
  private appServer?: CodexAppServerLike
  private unsubscribeInbound?: () => void
  private unsubscribeUnavailable?: () => void
  private readonly peers = new Map<string, CodexPeerBridge>()
  private readonly peerThreads = new Map<string, Set<string>>()
  private readonly threadGoals = new Map<string, { active: boolean; goalActive?: boolean }>()
  private readonly peerDeviceIds = new Map<string, string>()
  private readonly permissionPresets = new Map<string, CodexPermissionPreset>()
  // A released thread has no live policy. Only the Host may restore its bounded record.
  private readonly lastConfirmedPresets = new Map<string, CodexPermissionPreset>()
  private readonly threadMeta = new Map<string, CodexThreadMeta>()
  private readonly pendingTaskNames = new Map<string, symbol>()
  private readonly inboundChains = new Map<string, Promise<void>>()
  private readonly pendingRequestThreads = new Map<string | number, { id: string | number; threadId: string }>()
  private readonly workspaceAuthority: CodexWorkspaceAuthorityService
  private readonly drafts = new CodexDrafts()
  private readonly historyReader: CodexHistoryReader
  private readonly frameBuffer: CodexFrameBuffer
  private readonly approvalsAndTurns: CodexApprovalTurnCoordinator
  private readonly threadLifecycle: CodexThreadLifecycle
  private readonly rpcContext: CodexRpcContext
  private restartTimer?: ReturnType<typeof setTimeout>
  private restartAttempt = 0
  private lastOnDemandRecoveryAt = 0
  private available = false
  private closed = false
  private state: 'disabled' | 'starting' | 'ready' | 'restarting' | 'unavailable' = 'disabled'
  private unavailableCode?: string
  private lifecycleGeneration = 0
  private reconfigureDepth = 0
  private startPromise?: Promise<void>

  constructor(
    public config: ResolvedCodexConfig,
    private readonly logger: SafeLogger,
    private readonly createAppServer: AppServerFactory = (binary, targetLogger) => new CodexAppServerClient(binary, targetLogger),
    private readonly restartDelaysMs: readonly number[] = DEFAULT_RESTART_DELAYS_MS,
    turnSilenceTimeoutMs: number = DEFAULT_TURN_SILENCE_TIMEOUT_MS,
    private readonly onDemandCooldownMs = 30_000,
    detachedApprovalGraceSec: number = DEFAULT_DETACHED_APPROVAL_GRACE_SEC,
    private readonly attention?: AttentionBackendObserver,
    detachedApprovalBudget: DetachedApprovalBudget = new DetachedApprovalBudget(),
    private readonly turnDiff?: TurnDiffLifecycleObserver,
    private readonly probeCache?: BackendProbeCache,
  ) {
    const callUpstream = (method: string, params: unknown, timeoutMs?: number) => this.callUpstream(method, params, timeoutMs)
    this.workspaceAuthority = new CodexWorkspaceAuthorityService(callUpstream)
    // Only chat RPCs can opt in. File, terminal and upload lookups continue to
    // use the original project authority and its own in-flight checks.
    const chatAuthority = process.env.DSH_REMOTE_CODEX_INCLUDE_PROJECTLESS === '1'
      ? new CodexWorkspaceAuthorityService(callUpstream, true)
      : this.workspaceAuthority
    this.historyReader = new CodexHistoryReader(
      threadId => chatAuthority.readHistoryThread(threadId),
      callUpstream,
      this.logger,
    )
    this.frameBuffer = new CodexFrameBuffer(this.logger)
    this.threadLifecycle = new CodexThreadLifecycle(
      threadId => this.hasSubscriber(threadId) || this.threadGoals.get(threadId)?.active === true
        || this.approvalsAndTurns.hasPendingApprovalForThread(threadId),
      threadId => this.callUpstream('thread/unsubscribe', { threadId }),
      threadId => {
        this.permissionPresets.delete(threadId)
        this.threadGoals.delete(threadId)
        for (const threads of this.peerThreads.values()) threads.delete(threadId)
      },
      error => this.logger.warn('Codex thread release could not be confirmed', { code: errorCode(error) }),
    )
    this.approvalsAndTurns = new CodexApprovalTurnCoordinator({
      detachedApprovalGraceMs: clampDetachedApprovalGraceSec(detachedApprovalGraceSec) * 1_000,
      turnSilenceTimeoutMs,
      detachedApprovalBudget,
      logger: this.logger,
      attention: this.attention,
      turnDiff: this.turnDiff,
      isClosed: () => this.closed,
      getAppServer: () => this.appServer,
      requireAppServer: () => this.requireAppServer(),
      isAvailable: () => this.isAvailable(),
      hasPeer: connectionId => this.peers.has(connectionId),
      getPeer: connectionId => this.peers.get(connectionId),
      getPeerDeviceId: connectionId => this.peerDeviceIds.get(connectionId) ?? connectionId,
      isThreadActive: threadId => this.threadLifecycle.isActive(threadId),
      retryThreadLifecycle: threadId => this.threadLifecycle.retry(threadId),
      attentionSessionInfo: threadId => this.attentionSessionInfo(threadId),
      publishToThread: (threadId, frame, receivedAt) => this.publishToThread(threadId, frame, receivedAt),
    })
    this.rpcContext = {
      hasPeer: connectionId => this.peers.has(connectionId),
      getPeer: connectionId => this.peers.get(connectionId),
      getPeerDeviceId: connectionId => this.peerDeviceIds.get(connectionId) ?? connectionId,
      hasSubscriber: threadId => this.hasSubscriber(threadId),
      callUpstream,
      workspaceAuthority: chatAuthority,
      historyReader: this.historyReader,
      frameBuffer: this.frameBuffer,
      approvalsAndTurns: this.approvalsAndTurns,
      threadLifecycle: this.threadLifecycle,
      rememberThread: (connectionId, threadId, releaseDetached) => this.rememberThread(connectionId, threadId, releaseDetached),
      rememberThreadMeta: (threadId, thread, cwd) => this.rememberThreadMeta(threadId, codexThreadMeta(thread, cwd)),
      rememberPermission: (threadId, value) => this.rememberPermission(threadId, value),
      getPermissionSnapshot: threadId => {
        const permissionPreset = this.permissionPresets.get(threadId) ?? null
        const lastConfirmedPermissionPreset = this.lastConfirmedPresets.get(threadId)
        return permissionPreset === null && lastConfirmedPermissionPreset
          ? { permissionPreset, lastConfirmedPermissionPreset }
          : { permissionPreset }
      },
      publishPermission: (threadId, value) => this.publishPermission(threadId, value),
      getThreadGoalActive: threadId => this.threadGoals.get(threadId)?.goalActive,
      readThreadGoal: threadId => this.readThreadGoal(threadId),
      releaseThread: threadId => this.releaseThread(threadId),
      attention: this.attention,
      attentionSessionInfo: threadId => this.attentionSessionInfo(threadId),
      turnDiff: this.turnDiff,
    }
  }

  protected get recentFrames() { return this.frameBuffer.entries }
  protected get turnOwners() { return this.approvalsAndTurns.turnOwnerMap }

  start(options?: { bypassNegativeCache?: boolean }): Promise<void> {
    this.startPromise ??= this.startOnce(options?.bypassNegativeCache === true).finally(() => { this.startPromise = undefined })
    return this.startPromise
  }

  tryRecoverOnDemand(options?: { bypassNegativeCache?: boolean }): void {
    if (this.closed || !this.config.enabled || this.reconfigureDepth > 0 || this.isAvailable()) return
    if (this.startPromise !== undefined || this.restartTimer !== undefined) return
    if (this.state === 'starting' || this.state === 'restarting') return
    const bypassNegativeCache = options?.bypassNegativeCache === true
    const now = Date.now()
    if (!bypassNegativeCache && now - this.lastOnDemandRecoveryAt < this.onDemandCooldownMs) return
    this.lastOnDemandRecoveryAt = now
    void this.start({ bypassNegativeCache }).catch(() => undefined)
  }

  isAvailable(): boolean { return this.available && this.appServer?.isReady() === true }

  status(): {
    enabled: boolean
    available: boolean
    state: 'disabled' | 'starting' | 'ready' | 'restarting' | 'unavailable'
    restartAttempt: number
    error?: string
  } {
    return {
      enabled: this.config.enabled,
      available: this.isAvailable(),
      state: this.state,
      restartAttempt: this.restartAttempt,
      ...(this.unavailableCode === undefined ? {} : { error: this.unavailableCode }),
    }
  }

  /** Resolve a thread cwd for Host-owned workspace/terminal carriers. */
  async resolveThreadWorkspace(connectionId: string, threadId: string): Promise<string | undefined> {
    if (!this.peers.has(connectionId)) throw new RpcError('CODEX_THREAD_UNAVAILABLE', 'The CodeX thread is not available on this connection.')
    try {
      const assertCurrent = this.captureCallScope(connectionId)
      const known = await this.workspaceAuthority.readKnownThread(threadId)
      assertCurrent()
      return known.cwd
    } catch (error) {
      if (error instanceof RpcError && error.code === 'CODEX_THREAD_NOT_ALLOWED') {
        throw new RpcError('CODEX_THREAD_UNAVAILABLE', 'The CodeX thread is not available.')
      }
      throw new RpcError('CODEX_THREAD_UNAVAILABLE', 'The CodeX thread is not available.')
    }
  }

  /** Each file call separately validates its thread and cwd in resolveThreadWorkspace. */
  hasWorkspacePeer(connectionId: string): boolean {
    return this.isAvailable() && this.peers.has(connectionId)
  }

  async hiveWorkspaceRoots(connectionId: string): Promise<string[]> {
    if (!this.hasWorkspacePeer(connectionId)) return []
    const { roots } = await this.workspaceAuthority.readWorkspaceAuthority()
    return this.hasWorkspacePeer(connectionId) ? roots : []
  }

  /** Host-level workspace lookup (independent of a specific peer connection) for turn-diff capture. */
  async resolveThreadWorkspaceForHost(threadId: string): Promise<string | undefined> {
    if (this.closed) return undefined
    const cachedCwd = this.threadMeta.get(threadId)?.cwd
    if (cachedCwd !== undefined) return cachedCwd
    try {
      const known = await this.workspaceAuthority.readKnownThread(threadId)
      return known.cwd
    } catch {
      return undefined
    }
  }

  createPeer(context: PeerConnectionContext, publish: PublishCodexFrame): CodexPeerBridge | undefined {
    const bridge = new CodexPeerBridge(this, context, publish, this.logger)
    this.peers.set(context.connectionId, bridge)
    this.peerDeviceIds.set(context.connectionId, context.peerDeviceId)
    return bridge
  }

  async call(connectionId: string, input: unknown, hooks?: CodexCallHooks): Promise<unknown> {
    const envelope = parseCallEnvelope(input)
    const call = parseCodexCall(envelope.method, envelope.params)
    const assertCurrent = this.captureCallScope(connectionId)
    const diagnosticScope = { ...hooks, authorized: false }
    const threadId = threadIdFromParams(call.params)
    const action = async () => {
      try {
        const result = await dispatchCodexRpcCall(this.rpcContext, connectionId, call, assertCurrent, diagnosticScope)
        assertCurrent()
        return result
      } catch (error) {
        const mapped = mapAppServerError(error)
        const upstream = this.resolveAuthorizedUpstreamFailure(
          connectionId,
          threadId,
          diagnosticScope.authorized,
          assertCurrent,
          mapped,
        )
        if (upstream !== undefined && mapped instanceof RpcError) {
          throw new RpcError(mapped.code, mapped.message, { upstream }, mapped.retryable)
        }
        throw mapped
      }
    }
    return threadId === undefined ? action() : this.threadLifecycle.use(threadId, action)
  }

  async resumeHiveThread(connectionId: string, peer: CodexPeerBridge, threadId: string) {
    if (this.peers.get(connectionId) !== peer) throw new RpcError('CODEX_CONNECTION_CLOSED', 'The Codex connection is closed.')
    const appServer = this.requireAppServer()
    let resumed = false
    const release = async () => {
      if (!resumed) return
      resumed = false
      // Detaching a peer releases its threads. Never unsubscribe a replacement
      // server or remove any reader's streams via the public unsubscribe RPC.
      if (this.appServer !== appServer || this.peers.get(connectionId) !== peer ||
        !this.peerThreads.get(connectionId)?.has(threadId)) return
      await this.releaseThread(threadId)
    }
    try {
      const result = await this.call(connectionId, { method: 'thread/resume', params: { threadId } }, {
        onThreadResumed: () => { resumed = true },
      })
      return { result, release }
    } catch (error) {
      await release().catch(() => undefined)
      throw error
    }
  }

  async hiveRevision(connectionId: string, peer: CodexPeerBridge, threadId: string) {
    if (this.peers.get(connectionId) !== peer) throw new RpcError('CODEX_CONNECTION_CLOSED', 'The Codex connection is closed.')
    parseCodexCall('dsh/sessionHistory', { threadId })
    const check = this.captureCallScope(connectionId)
    const revision = await this.historyReader.revision(threadId)
    check()
    return revision
  }

  private goOwnerWatch = false

  setGoOwnerWatch(enabled: boolean) {
    this.goOwnerWatch = enabled
    if (!enabled) this.drafts.clear()
  }

  // Private to the authenticated Go reader. This is not a client RPC.
  async probeHiveDesktop(connectionId: string, peer: CodexPeerBridge, threadId: string, cwd: string, cursor: DesktopActivity) {
    if (!this.goOwnerWatch || this.peers.get(connectionId) !== peer) return
    parseCodexCall('dsh/sessionHistory', { threadId })
    const check = this.captureCallScope(connectionId)
    const result = await this.historyReader.probeDesktop(threadId, cwd, cursor, check)
    check()
    return result
  }

  /** Internal Go reader. Do not apply native tool/image pagination to a text-only feed. */
  async readHiveHistory(
    connectionId: string, peer: CodexPeerBridge, threadId: string, cwd?: string, limit?: number, prepareResume = false,
    check?: () => void,
  ): Promise<GoCodexHistory> {
    if (this.peers.get(connectionId) !== peer) {
      throw new RpcError('CODEX_CONNECTION_CLOSED', 'The Codex connection is closed.')
    }
    parseCodexCall('dsh/sessionHistory', { threadId })
    const assertPeer = this.captureCallScope(connectionId)
    const assertCurrent = () => {
      assertPeer()
      check?.()
    }
    const history = await this.useThread(threadId, async () => {
      assertCurrent()
      const watermark = prepareResume ? this.frameBuffer.currentSeq() : undefined
      const thread = await this.historyReader.readThreadForHistory(connectionId, threadId, assertCurrent, goTextItem)
      assertCurrent()
      if (thread.archived === true && (prepareResume || process.env.DSH_REMOTE_CODEX_ARCHIVED_PREVIEWS !== '1')) {
        throw new RpcError('CODEX_THREAD_NOT_ALLOWED', 'Archived threads are available for preview only.')
      }
      const candidate = this.goOwnerWatch && limit === undefined &&
        (!cwd || thread.cwd === cwd) ? desktopCandidate(thread) : undefined
      const activity = candidate ? await desktopActivity(
        (method, params, timeout) => this.callUpstream(method, params, timeout), assertCurrent, threadId, candidate,
      ).catch(() => undefined) : undefined
      assertCurrent()
      const turns = thread.turns
      const projected = activity && Array.isArray(turns)
        ? { ...thread, turns: [...turns.slice(0, -1), { ...turns.at(-1), status: 'inProgress' }] } : thread
      const result = goCodexThreadHistory(projected, threadId, cwd, limit, true)
      if (activity && result.historyOnly) return goCodexThreadHistory(thread, threadId, cwd, limit, true)
      if (activity) result.desktopActivity = activity
      if (this.goOwnerWatch && !prepareResume && limit === undefined &&
        !result.historyOnly && !activity && result.activeTurnId && thread.archived !== true &&
        isRecord(thread.status) && thread.status.type === 'active') {
        result.draft = this.drafts.source(threadId, result.activeTurnId, assertPeer)
      }
      if (watermark !== undefined && !result.historyOnly) {
        // Only a writer preparing its own stream may retire already persisted
        // frames. An observer must not consume another connection's replay.
        const status = isRecord(thread.status) ? thread.status.type : undefined
        if (status === 'notLoaded') this.rememberPermission(threadId, undefined)
        const owner = this.approvalsAndTurns.getTurnOwner(threadId)
        const unpersisted = (status === 'active' || owner) && !result.activeTurnId
        if (!unpersisted) this.frameBuffer.pruneAgainstHistory(threadId, thread, watermark)
      }
      return result
    })
    assertCurrent()
    // An accepted turn can precede its first persisted item in the App Server.
    history.activeTurnId ??= this.approvalsAndTurns.getTurnOwner(threadId)?.turnId
    return history
  }

  useThread<T>(threadId: string, action: () => Promise<T>): Promise<T> {
    return this.threadLifecycle.use(threadId, action)
  }

  releaseThread(threadId: string): Promise<void> {
    if (!this.isAvailable() || this.closed) return Promise.resolve()
    const tracked = this.threadGoals.has(threadId)
    return this.threadLifecycle.use(threadId, async () => {
      if (tracked && !this.threadGoals.has(threadId)) return
      if (await this.refreshThreadGoal(threadId)) await this.threadLifecycle.release(threadId)
    })
  }

  respond(connectionId: string, input: unknown): Promise<{ resolved: true }> {
    return this.approvalsAndTurns.respond(connectionId, input)
  }

  /** Synthesize live pending approvals for a newly attached stream without polluting `recentFrames`. */
  deliverPendingApprovals(connectionId: string, streamId: string, threadId: string): Promise<void> {
    return this.approvalsAndTurns.deliverPendingApprovals(connectionId, streamId, threadId)
  }

  /** Replay buffered real-time frames missed while no stream was subscribed. */
  async replayBufferedFrames(
    connectionId: string,
    streamId: string,
    threadId: string,
  ): Promise<{ count: number; truncated: boolean }> {
    const peer = this.peers.get(connectionId)
    if (peer === undefined) return { count: 0, truncated: false }
    // Settings are current state, not replayable history. Each authorized stream
    // receives its own baseline; newer live events queue while the stream opens.
    const permission = this.permissionPresets.get(threadId)
    if (permission) {
      const threadSettings = permission === 'danger-full-access'
        ? { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } }
        : { approvalPolicy: 'on-request', sandboxPolicy: { type: 'workspaceWrite' } }
      await peer.publishReplayFrame(streamId, {
        method: 'thread/settings/updated',
        params: { threadId, threadSettings },
      })
    }
    return this.frameBuffer.replayBufferedFrames(threadId, frame => peer.publishReplayFrame(streamId, frame))
  }

  rebufferOpeningFrames(
    threadId: string,
    frames: ReadonlyArray<{ method: string; params: unknown }>,
    truncated: boolean,
  ): void {
    if (frames.length === 0 || this.hasSubscriber(threadId)) return
    this.frameBuffer.rebufferOpeningFrames(threadId, frames, truncated)
  }

  async detachPeer(connectionId: string): Promise<void> {
    const threadIds = this.peerThreads.get(connectionId) ?? new Set<string>()
    for (const threadId of threadIds) this.threadLifecycle.endDraft(threadId, connectionId)
    this.peerThreads.delete(connectionId)
    if (this.peers.has(connectionId)) this.peers.delete(connectionId)
    this.peerDeviceIds.delete(connectionId)
    await this.rpcContext.titles?.detach(connectionId)
    await this.approvalsAndTurns.detachPeer(connectionId, threadIds)
    await Promise.allSettled([...threadIds].map(threadId => this.releaseThread(threadId)))
  }

  async reconfigure(config: ResolvedCodexConfig): Promise<void> {
    if (this.closed) throw new RpcError('CODEX_CLOSED', 'The Codex Remote domain is closed.')
    if (JSON.stringify(this.config) === JSON.stringify(config)) return
    this.reconfigureDepth += 1
    try {
      this.config = config
      this.lifecycleGeneration += 1
      this.available = false
      this.state = config.enabled ? 'starting' : 'disabled'
      this.resetLifecycleMaps()
      this.clearRestartTimer()
      await this.disposeAppServer(this.appServer)
      await this.startPromise?.catch(() => undefined)
      this.clearRestartTimer()
      this.available = false
      await Promise.all([...this.peers.values()].map(peer => peer.failStreams('failed')))
      const pendingOnReconfigure = this.resetSubsystemsAndCollectPending()
      await this.declinePendingApprovals(this.appServer, pendingOnReconfigure)
      await this.disposeAppServer(this.appServer)
      this.inboundChains.clear()
      this.pendingRequestThreads.clear()
      this.lastOnDemandRecoveryAt = 0
      this.restartAttempt = 0
      this.unavailableCode = undefined
      this.state = 'disabled'
      await this.probeCache?.clear('codex')
      if (this.closed) throw new RpcError('CODEX_CLOSED', 'The Codex Remote domain is closed.')
      await this.start()
    } finally {
      this.reconfigureDepth -= 1
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.lifecycleGeneration += 1
    this.available = false
    this.resetLifecycleMaps()
    this.state = this.config.enabled ? 'unavailable' : 'disabled'
    this.clearRestartTimer()
    const pendingOnClose = this.resetSubsystemsAndCollectPending()
    await this.declinePendingApprovals(this.appServer, pendingOnClose)
    for (const bridge of [...this.peers.values()]) await bridge.closeAll()
    this.peers.clear()
    this.peerDeviceIds.clear()
    this.inboundChains.clear()
    this.pendingRequestThreads.clear()
    await this.disposeAppServer(this.appServer)
  }

  private async startOnce(bypassNegativeCache = false): Promise<void> {
    if (this.closed) throw new RpcError('CODEX_CLOSED', 'The Codex Remote domain is closed.')
    if (!this.config.enabled) return
    const generation = this.lifecycleGeneration
    const fingerprint = computeBackendProbeFingerprint({ command: this.config.binary, args: ['app-server'] })
    if (!bypassNegativeCache && this.probeCache !== undefined) {
      const cached = await this.probeCache.getNegative('codex', fingerprint)
      if (this.closed || generation !== this.lifecycleGeneration) return
      if (cached !== undefined) {
        // The fingerprint cannot observe a binary installed into a directory
        // that was already on PATH (or a desktop bundle installed since), so
        // revalidate resolvability before trusting the cached failure for
        // the rest of its TTL. The actual spawn below remains authoritative.
        const candidates = await codexBinaryCandidatesAsync(this.config.binary)
        const resolvable = await isAnyCommandResolvableAsync(candidates)
        if (this.closed || generation !== this.lifecycleGeneration) return
        if (!resolvable) {
          this.available = false
          this.state = 'unavailable'
          this.unavailableCode = cached.code
          this.lastOnDemandRecoveryAt = Date.now()
          this.logger.debug?.('Codex startup skipped due to cached binary unavailability', { code: cached.code })
          return
        }
        await this.probeCache.clear('codex')
        if (this.closed || generation !== this.lifecycleGeneration) return
      }
    }
    this.restartAttempt = 0
    try {
      this.state = 'starting'
      await this.launchAppServer(generation)
    } catch (error) {
      if (this.closed || generation !== this.lifecycleGeneration) return
      this.available = false
      this.lastOnDemandRecoveryAt = Date.now()
      this.unavailableCode = errorCode(error)
      await this.recordStartFailureProbeCache(fingerprint, this.unavailableCode)
      await this.disposeAppServer(this.appServer)
      if (this.closed || generation !== this.lifecycleGeneration) return
      this.logger.warn('Codex Remote domain unavailable', { code: this.unavailableCode })
      if (this.config.enabled && isRetryableCodexStartError(error) && this.restartDelaysMs.length > 0) {
        this.scheduleRestart(generation)
      } else {
        this.state = 'unavailable'
      }
    }
  }

  private async launchAppServer(generation = this.lifecycleGeneration): Promise<void> {
    let lastError: unknown
    const candidates = await codexBinaryCandidatesAsync(this.config.binary)
    for (const binary of candidates) {
      if (this.closed || generation !== this.lifecycleGeneration) return
      try {
        await this.launchAppServerCandidate(binary, generation)
        return
      } catch (error) {
        if (this.closed || generation !== this.lifecycleGeneration) return
        lastError = error
        if (!canTryNextBinary(error)) throw error
      }
    }
    throw lastError ?? new RpcError('CODEX_START_FAILED', 'Codex App Server could not be started.')
  }

  private async launchAppServerCandidate(binary: string, generation: number): Promise<void> {
    if (this.closed || generation !== this.lifecycleGeneration) return
    const appServer = this.createAppServer(binary, this.logger)
    this.appServer = appServer
    this.unsubscribeInbound = appServer.onInbound(message => {
      this.enqueueInbound(appServer, message)
    })
    this.unsubscribeUnavailable = appServer.onUnavailable(code => {
      if (this.available && this.appServer === appServer) {
        void this.handleAppServerUnavailable(appServer, code)
      }
    })
    try {
      await appServer.start()
      if (this.closed || generation !== this.lifecycleGeneration || this.appServer !== appServer) {
        await this.disposeAppServer(appServer)
        await appServer.close().catch(() => undefined)
        return
      }
      // A successful spawn invalidates a missing-binary entry. Finish the write
      // before exposing readiness so an immediate restart sees the same state.
      if (this.probeCache) {
        await this.probeCache.clear('codex')
        if (this.closed || generation !== this.lifecycleGeneration || this.appServer !== appServer) return
      }
      const account = await appServer.call('account/read', { refreshToken: false }, 15_000)
      if (!accountCanRun(account)) {
        throw new RpcError('CODEX_AUTH_REQUIRED', 'Codex is not signed in on this Host.')
      }
      if (this.closed || generation !== this.lifecycleGeneration || this.appServer !== appServer) {
        await this.disposeAppServer(appServer)
        await appServer.close().catch(() => undefined)
        return
      }
      this.available = true
      this.rpcContext.titles = new CodexAutoTitles(
        appServer,
        () => this.createAppServer(binary, this.logger),
        threadId => this.rpcContext.workspaceAuthority.readKnownThread(threadId),
        () => this.isAvailable() && this.appServer === appServer && generation === this.lifecycleGeneration,
      )
      this.state = 'ready'
      this.restartAttempt = 0
      this.unavailableCode = undefined
      this.logger.info('Codex Remote domain ready')
    } catch (error) {
      await this.disposeAppServer(appServer)
      throw error
    }
  }

  private async handleAppServerUnavailable(appServer: CodexAppServerLike, code: string): Promise<void> {
    if (this.closed || this.appServer !== appServer) return
    const generation = this.lifecycleGeneration
    this.available = false
    this.resetLifecycleMaps()
    this.state = 'restarting'
    this.unavailableCode = code
    this.resetSubsystemsAndCollectPending()
    await Promise.all([...this.peers.values()].map(peer => peer.failStreams('failed')))
    if (this.closed || generation !== this.lifecycleGeneration) return
    await this.disposeAppServer(appServer)
    if (this.closed || generation !== this.lifecycleGeneration) return
    this.inboundChains.clear()
    this.pendingRequestThreads.clear()
    this.scheduleRestart(generation)
  }

  private resetLifecycleMaps(): void {
    void this.rpcContext.titles?.close()
    this.threadMeta.clear()
    this.pendingTaskNames.clear()
    this.threadLifecycle.reset()
    this.peerThreads.clear()
    this.threadGoals.clear()
  }

  private resetSubsystemsAndCollectPending() {
    this.permissionPresets.clear()
    this.lastConfirmedPresets.clear()
    this.frameBuffer.clear()
    this.drafts.clear()
    this.workspaceAuthority.reset()
    if (this.rpcContext.workspaceAuthority !== this.workspaceAuthority) this.rpcContext.workspaceAuthority.reset()
    return this.approvalsAndTurns.resetAndCollectPending()
  }

  private clearRestartTimer(): void {
    if (this.restartTimer !== undefined) clearTimeout(this.restartTimer)
    this.restartTimer = undefined
  }

  private async declinePendingApprovals(
    server: CodexAppServerLike | undefined,
    pending: ReadonlyArray<{ upstreamId: string | number }>,
  ): Promise<void> {
    if (pending.length === 0 || server === undefined) return
    await Promise.allSettled(pending.map(approval => server.respond(approval.upstreamId, { decision: 'decline' })))
  }

  private scheduleRestart(generation = this.lifecycleGeneration): void {
    if (this.closed || this.restartTimer !== undefined || generation !== this.lifecycleGeneration) return
    if (this.restartAttempt >= this.restartDelaysMs.length) {
      this.state = 'unavailable'
      this.logger.warn('Codex App Server restart attempts exhausted', { attempts: this.restartAttempt })
      return
    }
    const delayMs = Math.max(0, this.restartDelaysMs[this.restartAttempt] ?? 0)
    this.restartAttempt += 1
    this.state = 'restarting'
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined
      void this.restartAfterFailure(generation)
    }, delayMs)
    this.restartTimer.unref?.()
    this.logger.warn('Codex App Server restart scheduled', { attempt: this.restartAttempt, delayMs })
  }

  private async restartAfterFailure(generation: number): Promise<void> {
    if (this.closed || generation !== this.lifecycleGeneration) return
    try {
      await this.launchAppServer(generation)
    } catch (error) {
      if (this.closed || generation !== this.lifecycleGeneration) return
      this.available = false
      this.lastOnDemandRecoveryAt = Date.now()
      this.unavailableCode = errorCode(error)
      this.logger.warn('Codex App Server restart failed', {
        attempt: this.restartAttempt,
        code: this.unavailableCode,
      })
      if (!isRetryableCodexStartError(error)) {
        const fingerprint = computeBackendProbeFingerprint({ command: this.config.binary, args: ['app-server'] })
        await this.recordStartFailureProbeCache(fingerprint, this.unavailableCode)
        if (this.closed || generation !== this.lifecycleGeneration) return
        this.state = 'unavailable'
        return
      }
      this.scheduleRestart(generation)
    }
  }

  private async recordStartFailureProbeCache(fingerprint: string, code: string): Promise<void> {
    if (isBinaryUnavailableCode(code)) await this.probeCache?.recordNegative('codex', fingerprint, code)
    else await this.probeCache?.clear('codex')
  }

  private async disposeAppServer(appServer: CodexAppServerLike | undefined): Promise<void> {
    if (appServer === undefined || this.appServer !== appServer) return
    const titles = this.rpcContext.titles
    await titles?.close()
    if (this.appServer !== appServer) return
    if (this.rpcContext.titles === titles) this.rpcContext.titles = undefined
    this.unsubscribeInbound?.()
    this.unsubscribeInbound = undefined
    this.unsubscribeUnavailable?.()
    this.unsubscribeUnavailable = undefined
    this.appServer = undefined
    await appServer.close().catch(() => undefined)
  }

  private resolveAuthorizedUpstreamFailure(
    connectionId: string,
    threadId: string | undefined,
    authorized: boolean,
    assertCurrent: () => void,
    mapped: Error,
  ): Record<string, unknown> | undefined {
    if (!authorized || !(mapped instanceof RpcError) || mapped.code !== 'CODEX_UPSTREAM_ERROR' || mapped.details !== undefined) {
      return undefined
    }
    try {
      assertCurrent()
    } catch {
      return undefined
    }
    if (threadId !== undefined) {
      const owner = this.approvalsAndTurns.getTurnOwner(threadId)
      if (owner !== undefined && owner.connectionId !== connectionId) {
        return undefined
      }
    }
    return readSessionUpstreamFailure(mapped)
  }

  private async refreshThreadGoal(threadId: string): Promise<boolean> {
    const appServer = this.requireAppServer()
    const previous = this.threadGoals.get(threadId) ?? { active: true }
    this.threadGoals.set(threadId, previous)
    const state = await this.readThreadGoal(threadId)
    if (this.closed || this.appServer !== appServer || !this.isAvailable() || !this.threadGoals.has(threadId)) return false
    if (this.threadGoals.get(threadId) === previous) {
      this.threadGoals.set(threadId, { ...state, goalActive: state.goalActive ?? previous.goalActive })
    }
    return true
  }

  private async readThreadGoal(threadId: string): Promise<{ active: boolean; goalActive?: boolean }> {
    try {
      const result = await this.callUpstream('thread/goal/get', { threadId }, 5_000)
      if (!isRecord(result) || !('goal' in result)) {
        throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an invalid Goal.')
      }
      return {
        active: result.goal !== null && goalRetainsThread(result.goal, threadId),
        goalActive: isActiveGoal(result.goal, threadId),
      }
    } catch (error) {
      if (errorCode(error) === 'CODEX_GOALS_UNAVAILABLE') return { active: false, goalActive: false }
      this.logger.warn('Codex Goal state could not be confirmed', { code: errorCode(error) })
      return { active: true }
    }
  }

  private rememberThread(connectionId: string, threadId: string, releaseDetached = false): void {
    if (!this.peers.has(connectionId)) {
      if (releaseDetached) void this.releaseThread(threadId).catch(() => undefined)
      return
    }
    let threads = this.peerThreads.get(connectionId)
    if (threads === undefined) {
      threads = new Set()
      this.peerThreads.set(connectionId, threads)
    }
    threads.add(threadId)
  }

  private captureCallScope(connectionId: string): () => void {
    const appServer = this.requireAppServer()
    const peer = this.peers.get(connectionId)
    return () => {
      if (this.closed || this.appServer !== appServer || !this.isAvailable()) {
        throw new RpcError('CODEX_UNAVAILABLE', 'The Codex App Server changed while handling the request.')
      }
      if (peer !== undefined && this.peers.get(connectionId) !== peer) {
        throw new RpcError('CODEX_CONNECTION_CLOSED', 'The Codex connection is closed.')
      }
    }
  }

  private enqueueInbound(appServer: CodexAppServerLike, message: CodexAppServerInbound): void {
    if (this.closed || this.appServer !== appServer) return
    const receivedAt = Date.now()
    const explicitThreadId = extractThreadId(message.params)
    const pendingToken = message.kind === 'request' && explicitThreadId !== undefined
      ? { id: message.id, threadId: explicitThreadId }
      : undefined
    if (pendingToken !== undefined) {
      this.pendingRequestThreads.set(pendingToken.id, pendingToken)
    }
    const chainThreadId = explicitThreadId
      ?? (message.kind === 'notification' && message.method === 'serverRequest/resolved'
        ? this.findInboundThreadForResolved(message.params)
        : undefined)
    const key = chainThreadId === undefined ? '__global__' : `thread:${chainThreadId}`
    const prev = this.inboundChains.get(key) ?? Promise.resolve()
    const next = prev.then(async () => {
      try {
        if (this.closed || this.appServer !== appServer) return
        await this.handleInbound(message, receivedAt)
      } catch (error) {
        this.logger.warn('Codex inbound handling failed', { code: errorCode(error) })
      } finally {
        if (pendingToken !== undefined && this.pendingRequestThreads.get(pendingToken.id) === pendingToken) {
          this.pendingRequestThreads.delete(pendingToken.id)
        }
      }
    })
    this.inboundChains.set(key, next)
    void next.finally(() => {
      if (this.inboundChains.get(key) === next) this.inboundChains.delete(key)
    })
  }

  private findInboundThreadForResolved(params: unknown): string | undefined {
    if (!isRecord(params) || (typeof params.requestId !== 'string' && typeof params.requestId !== 'number')) return undefined
    return this.pendingRequestThreads.get(params.requestId)?.threadId
      ?? this.approvalsAndTurns.findMatchingApprovals(params)[0]?.threadId
  }

  private async handleInbound(message: CodexAppServerInbound, receivedAt = Date.now()): Promise<void> {
    if (!this.available) return
    if (message.kind === 'request') {
      await this.approvalsAndTurns.handleServerRequest(message)
      return
    }
    const threadId = extractThreadId(message.params)
    if (threadId !== undefined && ['thread/name/updated', 'thread/archived', 'thread/closed'].includes(message.method)) {
      void this.rpcContext.titles?.cancel(threadId)
    }
    if (threadId !== undefined && (message.method === 'thread/goal/updated' || message.method === 'thread/goal/cleared')) {
      await this.handleGoalNotification(threadId, message.method, message.params, receivedAt)
      return
    }
    if (message.method === 'thread/name/updated' && threadId !== undefined && isRecord(message.params)) {
      const name = message.params.threadName ?? message.params.name
      if (typeof name === 'string' && name.trim()) this.rememberThreadMeta(threadId, { name: name.trim(), renamed: true })
    }
    if ((message.method === 'item/started' || message.method === 'item/completed')
      && threadId !== undefined && isRecord(message.params) && isRecord(message.params.item)) {
      const item = message.params.item
      if (item.type === 'subAgentActivity' && typeof item.agentThreadId === 'string'
        && item.agentThreadId.length > 0 && item.agentThreadId !== threadId) {
        const taskName = codexTaskName(item.agentPath)
        if (taskName !== undefined) this.rememberThreadMeta(item.agentThreadId, { taskName })
      }
    }
    if (message.method === 'thread/settings/updated' && threadId !== undefined) {
      this.rememberPermission(threadId, message.params)
    }
    if (message.method === 'thread/status/changed' && threadId !== undefined
      && isRecord(message.params) && isRecord(message.params.status) && message.params.status.type === 'notLoaded') {
      this.permissionPresets.delete(threadId)
    }
    if (message.method === 'thread/closed' && threadId !== undefined) {
      this.pendingTaskNames.delete(threadId)
      this.threadMeta.delete(threadId)
      const releasing = this.threadLifecycle.isReleasing(threadId)
      this.approvalsAndTurns.clearTurnOwner(threadId)
      this.approvalsAndTurns.declineApprovalsForThreadSync(threadId)
      this.threadLifecycle.closed(threadId)
      this.attention?.onSessionRemoved('codex', `codex:${threadId}`)
      if (!releasing) this.frameBuffer.deleteThread(threadId)
    }
    const sanitizedParams = sanitizeCodexInboundParams(message.method, message.params)
    if (message.method === 'turn/completed' && threadId !== undefined) {
      this.threadLifecycle.active(threadId, false)
      this.approvalsAndTurns.handleTurnCompleted(threadId, sanitizedParams, extractTurnId(sanitizedParams))
    }
    if (message.method === 'thread/status/changed' && threadId !== undefined
      && isTerminalThreadStatus(message.params)) {
      const wasThreadActive = this.threadLifecycle.isActive(threadId)
      this.approvalsAndTurns.handleTerminalThreadStatus(threadId, message.params, wasThreadActive)
      this.threadLifecycle.active(threadId, false)
    }
    if (message.method === 'turn/started' && threadId !== undefined) {
      this.threadLifecycle.endDraft(threadId)
      this.threadLifecycle.active(threadId, true)
      this.approvalsAndTurns.handleTurnStarted(threadId, extractTurnId(message.params))
      void this.recoverTaskName(threadId)
    }
    if (message.method === 'thread/status/changed' && threadId !== undefined
      && isRecord(message.params) && isRecord(message.params.status) && message.params.status.type === 'active') {
      this.threadLifecycle.active(threadId, true)
    }
    if (message.method === 'serverRequest/resolved') {
      if (await this.approvalsAndTurns.handleServerRequestResolved(threadId, message.params, receivedAt)) return
    }
    if (threadId === undefined) return
    if (this.approvalsAndTurns.hasTurnOwner(threadId)) this.approvalsAndTurns.armTurnWatchdog(threadId)
    await this.publishToThread(threadId, { method: message.method, params: sanitizedParams }, receivedAt)
  }

  private async handleGoalNotification(
    threadId: string,
    method: 'thread/goal/updated' | 'thread/goal/cleared',
    params: unknown,
    receivedAt: number,
  ): Promise<void> {
    const active = method !== 'thread/goal/cleared'
      && (!isRecord(params) || goalRetainsThread(params.goal, threadId))
    const goal = isRecord(params) ? params.goal : undefined
    const goalActive = method === 'thread/goal/cleared' ? false : isActiveGoal(goal, threadId)
    this.threadGoals.set(threadId, { active, goalActive })
    void this.threadLifecycle.retry(threadId)
    await this.publishToThread(threadId, { method: 'dsh/goalStatus', params: { threadId, goalActive } }, receivedAt)
    if (method === 'thread/goal/cleared') {
      await this.publishToThread(threadId, { method, params: { threadId } }, receivedAt)
      return
    }
    const parsedGoal = codexThreadGoal.safeParse(goal)
    if (parsedGoal.success && parsedGoal.data.threadId === threadId) {
      await this.publishToThread(threadId, { method, params: { threadId, goal: parsedGoal.data } }, receivedAt)
    }
  }

  private async publishToThread(
    threadId: string,
    rawFrame: { method: string; params: unknown },
    receivedAt = Date.now(),
  ): Promise<void> {
    const frame = {
      method: rawFrame.method,
      params: sanitizeCodexInboundParams(rawFrame.method, rawFrame.params),
    }
    if (this.goOwnerWatch) this.drafts.accept(threadId, frame.method, frame.params)
    const subscribers = [...this.peers.values()].filter(peer => peer.hasThreadSubscription(threadId))
    if (subscribers.length === 0) {
      this.frameBuffer.bufferFrame(threadId, frame, receivedAt)
      return
    }
    let deliveryFailed = false
    await Promise.all(subscribers.map(async peer => {
      try {
        await peer.publishInbound(threadId, frame)
      } catch (error) {
        if (isResponseTooLargeError(error)) return
        deliveryFailed = true
        this.logger.warn('Codex frame publish failed', {
          threadId: maskId(threadId),
          method: frame.method,
          code: errorCode(error),
        })
      }
    }))
    if (deliveryFailed) this.frameBuffer.bufferFrame(threadId, frame, receivedAt)
  }

  private rememberPermission(threadId: string, value: unknown): void {
    const preset = codexPermissionPresetFromResponse(value)
    if (preset === undefined) {
      this.permissionPresets.delete(threadId)
      // An unrepresentable policy supersedes any previously confirmed grant.
      if (value !== undefined) this.lastConfirmedPresets.delete(threadId)
    } else {
      this.permissionPresets.set(threadId, preset)
      setBoundedLru(this.lastConfirmedPresets, threadId, preset, MAX_THREAD_META_ENTRIES)
    }
  }

  private async publishPermission(threadId: string, value: unknown): Promise<void> {
    if (!this.available) return
    const source = isRecord(value) ? value : {}
    const threadSettings = { approvalPolicy: source.approvalPolicy, sandboxPolicy: source.sandboxPolicy ?? source.sandbox }
    const params = { threadId, threadSettings }
    this.rememberPermission(threadId, params)
    await this.publishToThread(threadId, { method: 'thread/settings/updated', params })
  }

  private needsTaskName(threadId: string): boolean {
    const meta = this.threadMeta.get(threadId)
    // A list fallback can provide cwd/preview but omit the thread source.
    return !meta?.sourceKnown && !meta?.name && !meta?.taskName
  }

  // A child can start without thread/started or a visible parent stream. Never
  // stall the inbound chain (especially approvals) on a metadata-only read.
  private async recoverTaskName(threadId: string): Promise<void> {
    if (!this.attention || !this.needsTaskName(threadId) || this.pendingTaskNames.has(threadId)
      || this.pendingTaskNames.size >= MAX_THREAD_META_ENTRIES) return
    const token = Symbol()
    this.pendingTaskNames.set(threadId, token)
    try {
      const { thread } = await this.workspaceAuthority.readKnownThread(threadId)
      if (this.pendingTaskNames.get(threadId) !== token || !this.needsTaskName(threadId)) return
      const { name, taskName, sourceKnown } = codexThreadMeta(thread)
      if (taskName !== undefined) this.rememberThreadMeta(threadId, { name, taskName })
      else if (sourceKnown) this.rememberThreadMeta(threadId, { sourceKnown })
    } catch {
      // Unavailable or unauthorized metadata must leave the original fallback intact.
    } finally {
      if (this.pendingTaskNames.get(threadId) === token) this.pendingTaskNames.delete(threadId)
    }
  }

  private rememberThreadMeta(threadId: string, update: CodexThreadMeta): void {
    const prev = this.threadMeta.get(threadId)
    // A read shared with an RPC may resolve after a newer rename notification.
    const name = prev?.renamed && !update.renamed ? prev.name : update.name ?? prev?.name
    const renamed = update.renamed ?? prev?.renamed
    const sourceKnown = update.sourceKnown || prev?.sourceKnown
    const taskName = update.taskName ?? prev?.taskName
    const preview = name || taskName ? undefined : update.preview ?? prev?.preview
    const cwd = update.cwd ?? prev?.cwd
    if (!name && !taskName && !preview && !cwd && !sourceKnown) return
    const next = { name, renamed, sourceKnown, taskName, preview, cwd }
    setBoundedLru(this.threadMeta, threadId, next, MAX_THREAD_META_ENTRIES)
    const title = next.name ?? next.taskName
    if (title !== undefined && title !== (prev?.name ?? prev?.taskName)) {
      this.attention?.onSessionTitleChanged?.(this.attentionSessionInfo(threadId))
    }
  }

  private attentionSessionInfo(threadId: string): AttentionSessionInfo {
    return buildAttentionSessionInfo(threadId, this.threadMeta.get(threadId))
  }

  private hasSubscriber(threadId: string): boolean {
    return [...this.peers.values()].some(peer => peer.hasThreadSubscription(threadId))
  }

  private requireAppServer(): CodexAppServerLike {
    if (!this.config.enabled || !this.isAvailable() || this.appServer === undefined) {
      throw new RpcError('CODEX_UNAVAILABLE', 'Codex Remote is disabled or unavailable on this Host.')
    }
    return this.appServer
  }

  isEnabled(): boolean {
    return this.config.enabled
  }

  async readRateLimits(): Promise<unknown> {
    return this.callUpstream('account/rateLimits/read', {}, 15_000)
  }

  private async callUpstream(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    const appServer = this.requireAppServer()
    try {
      const result = await appServer.call(method, params, timeoutMs)
      if (this.closed || this.appServer !== appServer || !this.isAvailable()) {
        throw new RpcError('CODEX_UNAVAILABLE', 'The Codex App Server changed while handling the request.')
      }
      return result
    } catch (error) {
      throw mapAppServerError(error)
    }
  }
}
