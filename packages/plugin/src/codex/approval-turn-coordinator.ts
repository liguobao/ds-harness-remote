import { randomUUID } from 'node:crypto'
import { codexApprovalItemId, type AttentionBackendObserver } from '../attention-tracker.js'
import type { DetachedApprovalBudget } from '../detached-approval-budget.js'
import type { SafeLogger } from '../logging.js'
import { RpcError } from '../safe-error.js'
import type { TurnDiffLifecycleObserver } from '../workspace-turn-diff.js'
import type { CodexAppServerInbound, CodexAppServerLike } from './app-server.js'
import type { AllowedCodexAppMethod } from './method-policy.js'
import type { CodexPeerBridge } from './peer-bridge.js'
import {
  codexApprovalSummary,
  codexDetachedBudgetKey,
  errorCode,
  extractThreadId,
  isRecord,
  parseRespond,
  sanitizeApprovalParams,
} from './sanitizers.js'

const APPROVAL_TTL_MS = 5 * 60_000
export const DEFAULT_TURN_SILENCE_TIMEOUT_MS = 10 * 60_000
const TURN_SILENCE_MESSAGE = 'CodeX turn timed out waiting for the App Server. The model provider may be unavailable or rate-limited. Please try again later.'

export interface PendingApproval {
  upstreamId: string | number
  ownerConnectionId: string | null
  threadId: string
  method: 'item/commandExecution/requestApproval' | 'item/fileChange/requestApproval'
  params: unknown
  expiresAt: number
  detachedExpiresAt?: number
}

export interface ActiveTurnOwner {
  connectionId: string
  peerDeviceId: string
  turnId?: string
}

export interface AttentionSessionInfo {
  backend: 'codex'
  mode: 'agent'
  sessionId: string
  sessionTitle?: string
  workspaceId?: string
  workspaceLabel?: string
}

export interface CodexApprovalTurnDeps {
  detachedApprovalGraceMs: number
  turnSilenceTimeoutMs: number
  detachedApprovalBudget: DetachedApprovalBudget
  logger: SafeLogger
  attention?: AttentionBackendObserver
  turnDiff?: TurnDiffLifecycleObserver
  isClosed: () => boolean
  getAppServer: () => CodexAppServerLike | undefined
  requireAppServer: () => CodexAppServerLike
  isAvailable: () => boolean
  hasPeer: (connectionId: string) => boolean
  getPeer: (connectionId: string) => CodexPeerBridge | undefined
  getPeerDeviceId: (connectionId: string) => string
  isThreadActive: (threadId: string) => boolean
  retryThreadLifecycle: (threadId: string) => Promise<void>
  attentionSessionInfo: (threadId: string) => AttentionSessionInfo
  publishToThread: (threadId: string, frame: { method: string; params: unknown }, receivedAt?: number) => Promise<void>
}

export class CodexApprovalTurnCoordinator {
  private readonly approvals = new Map<string, PendingApproval>()
  private approvalExpiryTimer?: ReturnType<typeof setTimeout>
  private readonly turnOwners = new Map<string, ActiveTurnOwner>()
  private readonly turnWatchdogs = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(private readonly deps: CodexApprovalTurnDeps) {}

  get turnOwnerMap(): Map<string, ActiveTurnOwner> {
    return this.turnOwners
  }

  getTurnOwner(threadId: string): ActiveTurnOwner | undefined {
    return this.turnOwners.get(threadId)
  }

  hasTurnOwner(threadId: string): boolean {
    return this.turnOwners.has(threadId)
  }

  clearTurnOwner(threadId: string): void {
    this.turnOwners.delete(threadId)
    this.clearTurnWatchdog(threadId)
  }

  updateTurnIdIfOwned(threadId: string, turnId: string | undefined): void {
    const owner = this.turnOwners.get(threadId)
    if (owner !== undefined) {
      this.turnOwners.set(threadId, { ...owner, ...(turnId === undefined ? {} : { turnId }) })
    }
  }

  rememberTurnId(threadId: string, connectionId: string, turnId: string | undefined): void {
    if (turnId === undefined) return
    const owner = this.turnOwners.get(threadId)
    if (owner === undefined || owner.connectionId !== connectionId) return
    this.turnOwners.set(threadId, { ...owner, turnId })
  }

  claimTurn(
    threadId: string,
    connectionId: string,
    method: AllowedCodexAppMethod,
    turnId?: string,
  ): { claimed: boolean; previous?: ActiveTurnOwner; claimedOwner?: ActiveTurnOwner } {
    const owner = this.turnOwners.get(threadId)
    const peerDeviceId = this.deps.getPeerDeviceId(connectionId)
    const nextOwner: ActiveTurnOwner = { connectionId, peerDeviceId, ...(turnId === undefined ? {} : { turnId }) }
    if (method === 'turn/interrupt') {
      if (owner === undefined) {
        // A replacement connection may recover an already-running persisted
        // turn. Claim only for this explicit mutation; passive viewers still
        // remain observers and cannot steal a live connection's lease.
        this.turnOwners.set(threadId, nextOwner)
        return { claimed: true, claimedOwner: nextOwner }
      }
      if (owner.connectionId !== connectionId && owner.peerDeviceId !== peerDeviceId) {
        throw new RpcError('CODEX_TURN_OWNED', 'Only the connection that started this Codex turn can interrupt it.')
      }
      if (owner.connectionId !== connectionId) {
        const updated = { ...owner, connectionId, peerDeviceId, ...(turnId === undefined ? {} : { turnId }) }
        this.turnOwners.set(threadId, updated)
        return { claimed: true, previous: owner, claimedOwner: updated }
      }
      if (turnId !== undefined && owner.turnId === undefined) {
        this.turnOwners.set(threadId, { ...owner, turnId })
      }
      return { claimed: false, claimedOwner: this.turnOwners.get(threadId) }
    }
    if (owner !== undefined && owner.connectionId !== connectionId && owner.peerDeviceId !== peerDeviceId) {
      throw new RpcError('CODEX_TURN_OWNED', 'Another Remote connection owns the active Codex turn.')
    }
    if (owner?.connectionId === connectionId) return { claimed: false, claimedOwner: owner }
    const updated = owner === undefined ? nextOwner : { ...owner, connectionId, peerDeviceId }
    this.turnOwners.set(threadId, updated)
    return { claimed: true, previous: owner, claimedOwner: updated }
  }

  rollbackTurnClaim(
    threadId: string,
    claimedOwner: ActiveTurnOwner | undefined,
    previousOwner: ActiveTurnOwner | undefined,
    isTurnStart: boolean,
  ): void {
    if (this.turnOwners.get(threadId) !== claimedOwner) return
    if (previousOwner === undefined) {
      this.turnOwners.delete(threadId)
      this.clearTurnWatchdog(threadId)
      if (isTurnStart) {
        this.deps.turnDiff?.onTurnEnded(`codex:${threadId}`, 'failed')
      }
    } else {
      this.turnOwners.set(threadId, previousOwner)
    }
  }

  hasPendingApprovalForThread(threadId: string): boolean {
    for (const approval of this.approvals.values()) {
      if (approval.threadId === threadId) return true
    }
    return false
  }

  findMatchingApprovals(params: unknown): Array<{ handle: string; threadId: string }> {
    if (!isRecord(params) || (typeof params.requestId !== 'string' && typeof params.requestId !== 'number')) return []
    const matches: Array<{ handle: string; threadId: string }> = []
    for (const [handle, approval] of this.approvals) {
      if (approval.upstreamId === params.requestId) {
        matches.push({ handle, threadId: approval.threadId })
      }
    }
    return matches
  }

  resolveUpstreamApproval(params: unknown): Array<{ handle: string; threadId: string }> {
    const matches = this.findMatchingApprovals(params)
    if (matches.length === 0) return matches
    for (const match of matches) {
      this.deleteApproval(match.handle)
      this.deps.attention?.onInteractionResolved(codexApprovalItemId(match.handle))
      void this.deps.retryThreadLifecycle(match.threadId)
    }
    this.scheduleApprovalExpiry()
    return matches
  }

  async respond(connectionId: string, input: unknown): Promise<{ resolved: true }> {
    if (!this.deps.hasPeer(connectionId)) {
      throw new RpcError('CODEX_CONNECTION_CLOSED', 'The Codex connection is closed.')
    }
    const params = parseRespond(input)
    const approval = this.approvals.get(params.requestHandle)
    if (approval === undefined) {
      throw new RpcError('CODEX_APPROVAL_NOT_FOUND', 'The Codex approval is missing, expired, or belongs to another connection.')
    }
    if (approval.expiresAt <= Date.now()) {
      this.deleteApproval(params.requestHandle)
      this.scheduleApprovalExpiry()
      this.deps.attention?.onInteractionResolved(codexApprovalItemId(params.requestHandle))
      const staleAppServer = this.deps.getAppServer()
      void staleAppServer?.respond(approval.upstreamId, { decision: 'decline' }).catch(() => undefined)
      void this.deps.retryThreadLifecycle(approval.threadId)
      throw new RpcError('CODEX_APPROVAL_NOT_FOUND', 'The Codex approval is missing, expired, or belongs to another connection.')
    }
    if (approval.ownerConnectionId !== null && approval.ownerConnectionId !== connectionId) {
      throw new RpcError('CODEX_APPROVAL_NOT_FOUND', 'The Codex approval is missing, expired, or belongs to another connection.')
    }
    if (approval.ownerConnectionId === null) {
      const turnOwner = this.turnOwners.get(approval.threadId)
      if (turnOwner !== undefined && turnOwner.connectionId !== connectionId && this.deps.hasPeer(turnOwner.connectionId)) {
        throw new RpcError('CODEX_THREAD_BUSY', 'Another Remote connection owns the active Codex turn.')
      }
    }
    const appServer = this.deps.requireAppServer()
    // True single-assignment: synchronously remove BEFORE the first await so
    // concurrent responses or expiry timers can never double-send upstream.
    this.deleteApproval(params.requestHandle)
    this.scheduleApprovalExpiry()
    this.deps.attention?.onInteractionResolved(codexApprovalItemId(params.requestHandle))
    if (approval.ownerConnectionId === null && !this.turnOwners.has(approval.threadId)) {
      this.turnOwners.set(approval.threadId, {
        connectionId,
        peerDeviceId: this.deps.getPeerDeviceId(connectionId),
      })
    }
    if (!this.hasPendingApprovalForThread(approval.threadId) && this.turnOwners.has(approval.threadId)) {
      this.armTurnWatchdog(approval.threadId)
    }
    try {
      await appServer.respond(approval.upstreamId, { decision: params.decision })
    } finally {
      await this.deps.retryThreadLifecycle(approval.threadId)
    }
    return { resolved: true }
  }

  async handleServerRequest(message: Extract<CodexAppServerInbound, { kind: 'request' }>): Promise<void> {
    const appServer = this.deps.requireAppServer()
    await this.expireApprovals()
    if (this.deps.getAppServer() !== appServer || !this.deps.isAvailable()) return
    if (message.method !== 'item/commandExecution/requestApproval'
      && message.method !== 'item/fileChange/requestApproval') {
      await appServer.respondError(message.id, -32601, 'This Remote client does not support the server request.')
      return
    }
    const threadId = extractThreadId(message.params)
    const owner = threadId === undefined ? undefined : this.turnOwners.get(threadId)
    const peer = owner === undefined ? undefined : this.deps.getPeer(owner.connectionId)
    const hasLiveOwner = threadId !== undefined && owner !== undefined && peer !== undefined && peer.hasThreadSubscription(threadId)
    if (!hasLiveOwner) {
      const requestHandle = randomUUID()
      const canDetach = threadId !== undefined
        && this.deps.isThreadActive(threadId)
        && this.deps.detachedApprovalGraceMs > 0
        && this.deps.detachedApprovalBudget.tryAcquire(codexDetachedBudgetKey(requestHandle))
      if (!canDetach) {
        await appServer.respond(message.id, { decision: 'decline' })
        return
      }
      const sanitizedParams = sanitizeApprovalParams(message.params, requestHandle)
      const detachedExpiresAt = Date.now() + this.deps.detachedApprovalGraceMs
      this.approvals.set(requestHandle, {
        upstreamId: message.id,
        ownerConnectionId: null,
        threadId,
        method: message.method,
        params: sanitizedParams,
        expiresAt: detachedExpiresAt,
        detachedExpiresAt,
      })
      this.clearTurnWatchdog(threadId)
      this.scheduleApprovalExpiry()
      this.deps.attention?.onInteractionPending({
        ...this.deps.attentionSessionInfo(threadId),
        id: codexApprovalItemId(requestHandle),
        status: 'waiting_approval',
        detachedExpiresAt,
        ...(codexApprovalSummary(message.method, message.params) === undefined
          ? {}
          : { summary: codexApprovalSummary(message.method, message.params) }),
      })
      return
    }
    const requestHandle = randomUUID()
    const sanitizedParams = sanitizeApprovalParams(message.params, requestHandle)
    this.approvals.set(requestHandle, {
      upstreamId: message.id,
      ownerConnectionId: owner.connectionId,
      threadId,
      method: message.method,
      params: sanitizedParams,
      expiresAt: Date.now() + APPROVAL_TTL_MS,
    })
    // Pause silence watchdog while approval is pending so failSilentTurn never
    // kills an active approval mid-wait.
    this.clearTurnWatchdog(threadId)
    this.scheduleApprovalExpiry()
    this.deps.attention?.onInteractionPending({
      ...this.deps.attentionSessionInfo(threadId),
      id: codexApprovalItemId(requestHandle),
      status: 'waiting_approval',
      ...(codexApprovalSummary(message.method, message.params) === undefined
        ? {}
        : { summary: codexApprovalSummary(message.method, message.params) }),
    })
    try {
      await peer.publishInbound(threadId, {
        method: message.method,
        params: sanitizedParams,
      })
    } catch (error) {
      const current = this.approvals.get(requestHandle)
      if (current !== undefined && current.ownerConnectionId === owner.connectionId) {
        this.deleteApproval(requestHandle)
        this.scheduleApprovalExpiry()
        this.deps.attention?.onInteractionResolved(codexApprovalItemId(requestHandle))
        if (!this.hasPendingApprovalForThread(threadId) && this.turnOwners.has(threadId)) {
          this.armTurnWatchdog(threadId)
        }
        await appServer.respond(message.id, { decision: 'decline' }).catch(() => undefined)
        await this.deps.retryThreadLifecycle(threadId)
      }
      throw error
    }
  }

  /** Synthesize live pending approvals for a newly attached stream without polluting `recentFrames`. */
  async deliverPendingApprovals(
    connectionId: string,
    streamId: string,
    threadId: string,
  ): Promise<void> {
    const peer = this.deps.getPeer(connectionId)
    if (peer === undefined) return
    const expired = this.expireApprovalsSync()
    if (expired.length > 0) {
      const appServer = this.deps.getAppServer()
      for (const approval of expired) {
        void appServer?.respond(approval.upstreamId, { decision: 'decline' }).catch(() => undefined)
        void this.deps.retryThreadLifecycle(approval.threadId)
      }
    }
    const turnOwner = this.turnOwners.get(threadId)
    const ownedByOtherLivePeer = turnOwner !== undefined
      && turnOwner.connectionId !== connectionId
      && this.deps.hasPeer(turnOwner.connectionId)
    const liveApprovals = [...this.approvals.values()].filter(approval =>
      approval.threadId === threadId
      && (approval.ownerConnectionId === connectionId
        || (approval.ownerConnectionId === null && !ownedByOtherLivePeer)))
    for (const approval of liveApprovals) {
      await peer.publishReplayFrame(streamId, {
        method: approval.method,
        params: approval.params,
      })
    }
  }

  async detachPeer(connectionId: string, threadIds: ReadonlySet<string>): Promise<void> {
    for (const [threadId, owner] of this.turnOwners) {
      if (owner.connectionId !== connectionId) continue
      this.turnOwners.delete(threadId)
      this.clearTurnWatchdog(threadId)
    }
    const appServer = this.deps.getAppServer()
    const pending = [...this.approvals.entries()].filter(([, approval]) => approval.ownerConnectionId === connectionId)
    const toDecline: PendingApproval[] = []
    for (const [handle, approval] of pending) {
      if (this.deps.detachedApprovalGraceMs > 0 && this.deps.detachedApprovalBudget.tryAcquire(codexDetachedBudgetKey(handle))) {
        const detachedExpiresAt = Date.now() + this.deps.detachedApprovalGraceMs
        approval.ownerConnectionId = null
        approval.detachedExpiresAt = detachedExpiresAt
        approval.expiresAt = detachedExpiresAt
        this.deps.attention?.onInteractionDetached(codexApprovalItemId(handle), detachedExpiresAt)
      } else {
        this.deleteApproval(handle)
        this.deps.attention?.onInteractionResolved(codexApprovalItemId(handle))
        toDecline.push(approval)
      }
    }
    this.scheduleApprovalExpiry()
    for (const approval of toDecline) {
      await appServer?.respond(approval.upstreamId, { decision: 'decline' }).catch(() => undefined)
      if (!threadIds.has(approval.threadId)) void this.deps.retryThreadLifecycle(approval.threadId)
    }
  }

  declineApprovalsForThreadSync(threadId: string): void {
    const removed: PendingApproval[] = []
    for (const [handle, approval] of [...this.approvals.entries()]) {
      if (approval.threadId !== threadId) continue
      this.deleteApproval(handle)
      this.deps.attention?.onInteractionResolved(codexApprovalItemId(handle))
      removed.push(approval)
    }
    if (removed.length === 0) return
    this.scheduleApprovalExpiry()
    const appServer = this.deps.getAppServer()
    for (const approval of removed) {
      void appServer?.respond(approval.upstreamId, { decision: 'decline' }).catch(() => undefined)
    }
    void this.deps.retryThreadLifecycle(threadId)
  }

  armTurnWatchdog(threadId: string): void {
    if (this.deps.isClosed() || this.deps.turnSilenceTimeoutMs <= 0 || !this.turnOwners.has(threadId)) return
    if (this.hasPendingApprovalForThread(threadId)) {
      this.clearTurnWatchdog(threadId)
      return
    }
    this.clearTurnWatchdog(threadId)
    const timer = setTimeout(() => {
      this.turnWatchdogs.delete(threadId)
      void this.failSilentTurn(threadId).catch(error => {
        this.deps.logger.warn('Codex turn silence watchdog failed', { code: errorCode(error) })
      })
    }, this.deps.turnSilenceTimeoutMs)
    timer.unref?.()
    this.turnWatchdogs.set(threadId, timer)
  }

  clearTurnWatchdog(threadId: string): void {
    const timer = this.turnWatchdogs.get(threadId)
    if (timer === undefined) return
    clearTimeout(timer)
    this.turnWatchdogs.delete(threadId)
  }

  clearAllTurnWatchdogs(): void {
    for (const timer of this.turnWatchdogs.values()) clearTimeout(timer)
    this.turnWatchdogs.clear()
  }

  handleTurnStarted(threadId: string, turnId: string | undefined): void {
    this.updateTurnIdIfOwned(threadId, turnId)
    this.armTurnWatchdog(threadId)
    this.deps.attention?.onSessionRunning(this.deps.attentionSessionInfo(threadId))
    // Remote-initiated `turn/start` already awaited `raceTurnStarting`; desktop/external
    // CodeX turns have no pre-dispatch hook so `turn/started` captures a best-effort baseline.
    this.deps.turnDiff?.onTurnStarted(`codex:${threadId}`, turnId)
  }

  handleTurnCompleted(threadId: string, sanitizedParams: unknown, turnId: string | undefined): void {
    this.clearTurnOwner(threadId)
    const turn = isRecord(sanitizedParams) && isRecord(sanitizedParams.turn) ? sanitizedParams.turn : undefined
    const turnStatus = typeof turn?.status === 'string' ? turn.status : undefined
    if (turnStatus === 'interrupted' || turnStatus === 'cancelled' || turnStatus === 'canceled' || turnStatus === 'aborted') {
      this.deps.turnDiff?.onTurnEnded(`codex:${threadId}`, 'stopped', turnId)
      this.deps.attention?.onSessionCancelled('codex', `codex:${threadId}`)
      return
    }
    const failed = turnStatus === 'failed'
    this.deps.turnDiff?.onTurnEnded(`codex:${threadId}`, failed ? 'failed' : 'completed', turnId)
    const errorMessage = failed && isRecord(turn?.error) && typeof turn.error.message === 'string'
      ? turn.error.message
      : undefined
    this.deps.attention?.onSessionCompleted({
      ...this.deps.attentionSessionInfo(threadId),
      failed,
      ...(errorMessage === undefined ? {} : { summary: errorMessage }),
    })
  }

  handleTerminalThreadStatus(threadId: string, params: unknown, wasThreadActive: boolean): void {
    // Some App Server failure/interruption paths publish only the terminal
    // Thread status and omit turn/completed. Release the Host-side writer
    // lease as soon as the authoritative status is no longer active, or a
    // later Prompt can be rejected as owned by a dead connection.
    const wasActive = this.turnOwners.has(threadId) || wasThreadActive
    this.clearTurnOwner(threadId)
    this.declineApprovalsForThreadSync(threadId)
    if (!wasActive) return
    const statusType = isRecord(params) && isRecord(params.status) && typeof params.status.type === 'string'
      ? params.status.type
      : undefined
    const failed = statusType === 'systemError' || statusType === 'failed'
    this.deps.turnDiff?.onTurnEnded(`codex:${threadId}`, failed ? 'failed' : 'stopped')
    if (failed) {
      this.deps.attention?.onSessionCompleted({ ...this.deps.attentionSessionInfo(threadId), failed: true })
    }
  }

  async handleServerRequestResolved(
    threadId: string | undefined,
    params: unknown,
    receivedAt: number,
  ): Promise<boolean> {
    const resolved = this.resolveUpstreamApproval(params)
    if (resolved.length === 0) return false
    for (const entry of resolved) {
      const targetThreadId = threadId ?? entry.threadId
      if (this.turnOwners.has(targetThreadId)) this.armTurnWatchdog(targetThreadId)
      const frameParams = isRecord(params)
        ? { ...params, threadId: targetThreadId, requestHandle: entry.handle }
        : { threadId: targetThreadId, requestHandle: entry.handle }
      await this.deps.publishToThread(targetThreadId, { method: 'serverRequest/resolved', params: frameParams }, receivedAt)
    }
    return true
  }

  resetAndCollectPending(): PendingApproval[] {
    this.clearAllTurnWatchdogs()
    this.turnOwners.clear()
    const pending = [...this.approvals.values()]
    this.approvals.clear()
    this.deps.detachedApprovalBudget.releasePrefix('codex:')
    if (this.approvalExpiryTimer !== undefined) clearTimeout(this.approvalExpiryTimer)
    this.approvalExpiryTimer = undefined
    this.deps.attention?.onBackendCleared('codex')
    return pending
  }

  private expireApprovalsSync(): PendingApproval[] {
    const now = Date.now()
    const expired: PendingApproval[] = []
    for (const [handle, approval] of [...this.approvals.entries()]) {
      if (approval.expiresAt > now) continue
      // True single-assignment: delete synchronously before any await.
      this.deleteApproval(handle)
      this.deps.attention?.onInteractionResolved(codexApprovalItemId(handle))
      expired.push(approval)
    }
    if (expired.length > 0) {
      this.scheduleApprovalExpiry()
      for (const approval of expired) {
        if (!this.hasPendingApprovalForThread(approval.threadId) && this.turnOwners.has(approval.threadId)) {
          this.armTurnWatchdog(approval.threadId)
        }
      }
    }
    return expired
  }

  private async expireApprovals(): Promise<void> {
    const appServer = this.deps.getAppServer()
    const expired = this.expireApprovalsSync()
    for (const approval of expired) {
      await appServer?.respond(approval.upstreamId, { decision: 'decline' }).catch(() => undefined)
      // Must NOT await retry() here: expireApprovals() runs inside inboundChains,
      // and retry() waits for thread/closed arriving on the same thread chain.
      void this.deps.retryThreadLifecycle(approval.threadId)
    }
  }

  private deleteApproval(handle: string): boolean {
    const removed = this.approvals.delete(handle)
    this.deps.detachedApprovalBudget.release(codexDetachedBudgetKey(handle))
    return removed
  }

  private scheduleApprovalExpiry(): void {
    if (this.approvalExpiryTimer !== undefined) clearTimeout(this.approvalExpiryTimer)
    this.approvalExpiryTimer = undefined
    const nextExpiry = Math.min(...[...this.approvals.values()].map(approval => approval.expiresAt))
    if (!Number.isFinite(nextExpiry)) return
    this.approvalExpiryTimer = setTimeout(() => {
      this.approvalExpiryTimer = undefined
      void this.expireApprovals().catch(error => {
        this.deps.logger.warn('Codex approval expiry failed', { code: errorCode(error) })
      })
    }, Math.max(0, nextExpiry - Date.now()))
    this.approvalExpiryTimer.unref?.()
  }

  /**
   * App Server can drop a turn without `turn/completed` (observed on HTTP 503).
   * Release the writer lease and project a failed turn/end so Remote clients
   * leave the forever-"thinking" state.
   */
  private async failSilentTurn(threadId: string): Promise<void> {
    if (this.hasPendingApprovalForThread(threadId)) return
    const owner = this.turnOwners.get(threadId)
    this.clearTurnWatchdog(threadId)
    if (owner === undefined || this.deps.isClosed()) return
    this.turnOwners.delete(threadId)
    this.declineApprovalsForThreadSync(threadId)
    this.deps.turnDiff?.onTurnEnded(`codex:${threadId}`, 'failed', owner.turnId)
    this.deps.attention?.onSessionCompleted({
      ...this.deps.attentionSessionInfo(threadId),
      failed: true,
      summary: TURN_SILENCE_MESSAGE,
    })
    const turn = {
      id: owner.turnId ?? `silence:${threadId}`,
      status: 'failed',
      error: {
        message: TURN_SILENCE_MESSAGE,
        codex_error_info: 'remote_turn_silence',
      },
      items: [],
    }
    this.deps.logger.warn('Codex turn silence watchdog fired', { code: 'remote_turn_silence' })
    await this.deps.publishToThread(threadId, {
      method: 'turn/completed',
      params: { threadId, turn },
    })
  }
}
