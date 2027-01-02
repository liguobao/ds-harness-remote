import { randomBytes } from 'node:crypto'
import {
  MAX_ATTENTION_COUNT,
  MAX_ATTENTION_ITEMS,
  MAX_ATTENTION_SUMMARY_CHARS,
  MAX_ATTENTION_TITLE_CHARS,
  attentionDigestSchema,
  attentionItemSchema,
  compareAttentionItems,
  type AttentionAckUnreadResult,
  type AttentionBackend,
  type AttentionDigest,
  type AttentionFollowEvent,
  type AttentionItem,
  type AttentionListResult,
  type AttentionStatus,
  type AttentionTarget,
  type AttentionUrgency,
  type AttentionUrgentKind,
  type PluginRouteCallResult,
} from '@ds-harness-remote/protocol'
import { DsBotFeedObserver } from './attention-tracker/ds-bot-feed-observer.js'
import { DsBotReconciler } from './attention-tracker/ds-bot-reconciler.js'
import { HarnessObserver } from './attention-tracker/harness-observer.js'
import {
  DEFAULT_OBSERVER_BACKOFF_MS,
  MAX_SESSION_METADATA_ENTRIES,
  itemsEquivalent,
  sessionItemId,
  setBoundedLru,
  truncateId,
  truncateText,
  type AttentionBackendObservability,
  type AttentionBackendStatus,
  type AttentionInteractionInfo,
  type AttentionObserverSnapshot,
  type AttentionSessionInfo,
  type HostAttentionObservability,
} from './attention-tracker/helpers.js'
import { isLiveSessionEventsHarnessVersion } from './harness-version.js'
import type { SafeLogger } from './logging.js'
import type { LocalTypertGateway } from './typert-gateway-contract.js'
import type { TurnDiffLifecycleObserver } from './workspace-turn-diff.js'

export {
  acpApprovalItemId,
  codexApprovalItemId,
  type AttentionBackendObservability,
  type AttentionBackendStatus,
  type AttentionObservationReason,
  type AttentionObservationState,
  type AttentionObserverSnapshot,
  type HostAttentionObservability,
} from './attention-tracker/helpers.js'

const DEFAULT_ATTENTION_TOKEN_TTL_MS = 15 * 60_000
const MAX_ATTENTION_TOKENS = 128
const DEFAULT_DIGEST_DEBOUNCE_MS = 1_500
export const NORMAL_TURN_COMPLETED_MIN_MS = 15_000

export interface AttentionBackendObserver {
  onSessionTitleChanged?(info: AttentionSessionInfo): void
  onSessionRunning(info: AttentionSessionInfo): void
  onSessionCompleted(info: AttentionSessionInfo & { failed?: boolean; durationMs?: number }): void
  onSessionCancelled(backend: AttentionBackend, sessionId: string, acpAdapter?: string): void
  onSessionRemoved(backend: AttentionBackend, sessionId: string, acpAdapter?: string): void
  onInteractionPending(info: AttentionInteractionInfo): void
  onInteractionDetached(itemId: string, detachedExpiresAt: number): void
  onInteractionResolved(itemId: string): void
  onBackendCleared(backend: AttentionBackend, acpAdapter?: string): void
}

export interface AttentionPeerRoute {
  list(): AttentionListResult
  follow(enabled?: boolean): AttentionListResult
  unfollow(): { following: false; revision: number }
  resolveToken(token: string): AttentionTarget
  ackUnread(itemIds: readonly string[]): AttentionAckUnreadResult
  close(): void
}

interface AttentionTrackerOptions {
  localGateway?: LocalTypertGateway
  onDigest?: (digest: AttentionDigest) => void
  onHarnessSessionCatalogChanged?: () => void
  onHarnessSessionWorkspaceRoot?: (sessionId: string, cwd: string) => void
  onHarnessSessionRemoved?: (sessionId: string) => void
  logger?: SafeLogger
  now?: () => number
  tokenTtlMs?: number
  maxTokens?: number
  debounceMs?: number
  normalTurnMinMs?: number
  observerBackoffMs?: readonly number[]
  turnDiff?: TurnDiffLifecycleObserver
}

interface StoredToken {
  target: Extract<AttentionTarget, { kind: 'session' }>
  expiresAt: number
}

/** Listen to the Session controller's own events without opening another answering peer. */
export function bindHarnessTaskEvents(
  events: { on(name: string, listener: (...args: unknown[]) => void): () => void },
  current: () => HostAttentionTracker | undefined,
): () => void {
  const offStatus = events.on('api-session/status', (id, running) => {
    if (typeof running === 'boolean') current()?.observeLocalTurn(id, running ? 'running' : 'idle')
  })
  // Never copy the controller's raw error into a desktop notice.
  const offError = events.on('api-session/error', id => current()?.observeLocalTurn(id, 'failed'))
  const offRemoved = events.on('api-session/removed', id => {
    if (typeof id === 'string' && id) current()?.onSessionRemoved('harness', id)
  })
  return () => {
    offStatus()
    offError()
    offRemoved()
  }
}

interface SessionMetadata {
  sessionTitle?: string
  workspaceId?: string
  workspaceLabel?: string
}

interface Follower {
  send: (event: AttentionFollowEvent) => Promise<void>
  chain: Promise<void>
}

export class HostAttentionTracker implements AttentionBackendObserver {
  private readonly items = new Map<string, AttentionItem>()
  private readonly tokens = new Map<string, StoredToken>()
  private readonly followers = new Map<string, Follower>()
  private readonly sessionMeta = new Map<string, SessionMetadata>()
  private readonly turnStartedAt = new Map<string, number>()
  private readonly criticalNotifiedIds = new Set<string>()
  private readonly now: () => number
  private readonly tokenTtlMs: number
  private readonly maxTokens: number
  private readonly debounceMs: number
  private readonly normalTurnMinMs: number

  private readonly dsBotReconciler: DsBotReconciler
  private readonly dsBotFeedObserver: DsBotFeedObserver
  private readonly harnessObserver: HarnessObserver

  private revision = 0
  private previousBlockingCount = 0
  private lastDigest: AttentionDigest
  private debounceTimer?: ReturnType<typeof setTimeout>
  private pendingSilentHint?: { urgentKind: AttentionUrgentKind | null; itemId?: string }

  private closed = false
  private observerGateway?: LocalTypertGateway
  private activeObserverTasks = 0

  constructor(private readonly options: AttentionTrackerOptions = {}) {
    this.now = options.now ?? (() => Date.now())
    this.tokenTtlMs = options.tokenTtlMs ?? DEFAULT_ATTENTION_TOKEN_TTL_MS
    this.maxTokens = options.maxTokens ?? MAX_ATTENTION_TOKENS
    this.debounceMs = options.debounceMs ?? DEFAULT_DIGEST_DEBOUNCE_MS
    this.normalTurnMinMs = options.normalTurnMinMs ?? NORMAL_TURN_COMPLETED_MIN_MS
    const observerBackoffMs = options.observerBackoffMs ?? DEFAULT_OBSERVER_BACKOFF_MS

    this.dsBotReconciler = new DsBotReconciler({
      isClosed: () => this.closed,
      getItems: () => this.items,
      rememberMeta: (key, info) => this.rememberMeta(key, info),
      onSessionRunning: info => this.onSessionRunning(info),
      onSessionCancelled: sessionId => this.onSessionCancelled('ds-bot', sessionId),
      onSessionCompleted: info => this.onSessionCompleted(info),
      onInteractionPending: info => this.onInteractionPending(info),
      onInteractionResolved: itemId => this.onInteractionResolved(itemId),
      removeItem: itemId => this.removeItem(itemId),
    })

    this.dsBotFeedObserver = new DsBotFeedObserver({
      isClosed: () => this.closed,
      now: () => this.now(),
      observerBackoffMs,
      logger: options.logger,
      observeBotResponse: (route, body, result) => this.observeBotResponse(route, body, result),
      onTaskStarted: () => { this.activeObserverTasks += 1 },
      onTaskFinished: gateway => { void this.releaseObserverGatewayIfIdle(gateway) },
    })

    this.harnessObserver = new HarnessObserver({
      isClosed: () => this.closed,
      now: () => this.now(),
      observerBackoffMs,
      logger: options.logger,
      onHarnessSessionCatalogChanged: options.onHarnessSessionCatalogChanged,
      onHarnessSessionWorkspaceRoot: options.onHarnessSessionWorkspaceRoot,
      getItems: () => this.items,
      updateRunningItemUpdatedAt: (key, updatedAt) => this.updateRunningItemUpdatedAt(key, updatedAt),
      hasTurnStarted: key => this.turnStartedAt.has(key),
      deleteTurnStarted: key => { this.turnStartedAt.delete(key) },
      deleteHarnessTurnStarted: keep => this.deleteHarnessTurnStarted(keep),
      rememberMeta: (key, info) => this.rememberMeta(key, info),
      hasSessionMetaTitle: sessionId => this.sessionMeta.get(sessionItemId('harness', sessionId))?.sessionTitle !== undefined,
      hasHarnessAttentionItem: sessionId => [...this.items.values()].some(item => item.backend === 'harness' && item.sessionId === sessionId),
      onSessionRunning: (info, source) => this.recordSessionRunning(info, source),
      onSessionCompleted: info => this.onSessionCompleted(info),
      onHarnessTurnCancelled: sessionId => this.onSessionCancelled('harness', sessionId),
      onSessionRemoved: (backend, sessionId, acpAdapter) => this.onSessionRemoved(backend, sessionId, acpAdapter),
      onInteractionPending: info => this.onInteractionPending(info),
      onInteractionResolved: itemId => this.onInteractionResolved(itemId),
      removeItem: itemId => this.removeItem(itemId),
      onTaskStarted: () => { this.activeObserverTasks += 1 },
      onTaskFinished: gateway => { void this.releaseObserverGatewayIfIdle(gateway) },
    })

    this.lastDigest = this.buildDigest(null, 'silent')
  }

  /** Start passive read-only `session/control` observation when the Host Harness supports it. */
  start(harnessVersion?: string): void {
    if (this.closed || this.harnessObserver.isStarted()) return
    const gateway = this.options.localGateway
    if (gateway?.supportsCarrier !== true) {
      this.harnessObserver.markUnavailable('no_carrier')
      return
    }
    if (!isLiveSessionEventsHarnessVersion(harnessVersion)) {
      this.harnessObserver.markUnavailable('unsupported_version')
      return
    }
    // NEVER reuse `localGateway` (which holds the shared `fallbackPeer` with
    // `interactions: 'answer'`). Require a dedicated read-only owner peer.
    const observerGateway = this.observerGateway ?? gateway.createPeer?.({ interactions: 'none' })
    if (observerGateway === undefined || observerGateway === gateway) {
      this.harnessObserver.markUnavailable('no_observer_peer')
      return
    }
    this.observerGateway = observerGateway
    this.harnessObserver.start(observerGateway)
  }

  /** Start passive local `dsBot/feed` observation for 0-client DS-Bot attention updates. */
  startBotFeed(): void {
    if (this.closed || this.dsBotFeedObserver.isStarted()) return
    const gateway = this.options.localGateway
    if (gateway?.supportsCarrier !== true) {
      this.dsBotFeedObserver.markUnavailable('no_carrier')
      return
    }
    const observerGateway = this.observerGateway ?? gateway.createPeer?.({ interactions: 'none' })
    if (observerGateway === undefined || observerGateway === gateway) {
      this.dsBotFeedObserver.markUnavailable('no_observer_peer')
      return
    }
    this.observerGateway = observerGateway
    this.dsBotFeedObserver.start(observerGateway)
  }

  private async releaseObserverGatewayIfIdle(gateway: LocalTypertGateway): Promise<void> {
    this.activeObserverTasks = Math.max(0, this.activeObserverTasks - 1)
    if (this.activeObserverTasks > 0) return
    if (this.observerGateway === gateway) {
      this.observerGateway = undefined
      await gateway.dispose?.().catch(() => undefined)
    }
  }

  /** Observe live Harness `$events` frames forwarded through an authenticated client bridge. */
  observeHarnessEventFrame(frame: unknown): void {
    this.harnessObserver.observeHarnessEventFrame(frame)
  }

  observeLocalTurn(sessionId: unknown, status: 'running' | 'idle' | 'failed'): void {
    this.harnessObserver.observeLocalTurn(sessionId, status)
  }

  /**
   * Observe a settled `$events/result` RPC forwarded by an authenticated client bridge.
   * The official Gateway removes the answering client from `deliveries` before
   * sending `cancel` frames, so a sole answering client never receives `cancel`
   * back on its own `$events` stream.
   */
  observeHarnessEventResult(eventId: string, outcomeKind?: string): void {
    this.harnessObserver.observeHarnessEventResult(eventId, outcomeKind)
  }

  /** Track active forwarded `$events` streams across all authenticated bridges. */
  onHarnessEventStreamOpened(): void {
    this.harnessObserver.onHarnessEventStreamOpened()
  }

  /** Purge `$events`-sourced transient items when the last forwarded stream closes. */
  onHarnessEventStreamClosed(): void {
    this.harnessObserver.onHarnessEventStreamClosed()
  }

  /** Create the read-only lifecycle observer passed to each `HarnessRemoteBridge`. */
  createHarnessBridgeObserver(): {
    onStreamOpened: () => void
    onFrame: (frame: unknown) => void
    onEventResult: (eventId: string, outcomeKind?: string) => void
    onDsBotCall: (body: { endpoint: string; payload?: Record<string, unknown> | null }, botResult: unknown) => void
    onStreamClosed: () => void
  } {
    return {
      onStreamOpened: () => this.onHarnessEventStreamOpened(),
      onFrame: frame => this.observeHarnessEventFrame(frame),
      onEventResult: (eventId, outcomeKind) => this.observeHarnessEventResult(eventId, outcomeKind),
      onDsBotCall: (body, botResult) => this.observeBotResponse('api/bot', body, { status: 200, json: botResult }),
      onStreamClosed: () => this.onHarnessEventStreamClosed(),
    }
  }

  /** Publish the current digest when Control WS connects/reconnects with `attention.signal.v1`. */
  publishCurrentDigestIfActive(): void {
    if (this.closed) return
    if (this.revision === 0 && this.items.size === 0) return
    const digest = this.buildDigest(null, 'silent')
    this.emitDigest(digest)
  }

  /** Create a connection-scoped RPC route for Noise tunnel `attention.*` calls. */
  createPeerRoute(
    connectionId: string,
    sendEvent: (event: AttentionFollowEvent) => Promise<void>,
  ): AttentionPeerRoute {
    return {
      list: () => this.list(),
      follow: (enabled = true) => this.follow(connectionId, sendEvent, enabled),
      unfollow: () => this.unfollow(connectionId),
      resolveToken: token => this.resolveToken(token),
      ackUnread: itemIds => this.ackUnread(itemIds),
      close: () => { this.unfollow(connectionId) },
    }
  }

  list(): AttentionListResult {
    const items = this.sortedItems()
    return {
      revision: this.revision,
      digest: this.currentDigest(),
      items,
    }
  }

  currentDigest(): AttentionDigest {
    return { ...this.lastDigest }
  }

  /**
   * Distinguish confirmed idle from unknown when passive status subscription
   * is unavailable, degraded, or still awaiting its initial baseline.
   */
  observability(): HostAttentionObservability {
    const hasItemFor = (backend: AttentionBackend): boolean => {
      for (const item of this.items.values()) {
        if (item.backend === backend) return true
      }
      return false
    }
    const resolveBackend = (
      backend: AttentionBackend,
      snapshot: AttentionObserverSnapshot,
    ): AttentionBackendObservability => {
      const status: AttentionBackendStatus = hasItemFor(backend)
        ? 'active'
        : snapshot.observation === 'live'
          ? 'idle'
          : 'unknown'
      return { backend, status, ...snapshot }
    }

    const harness = resolveBackend('harness', this.harnessObserver.observability())
    const dsBot = resolveBackend('ds-bot', this.dsBotFeedObserver.observability())
    const codex = resolveBackend('codex', {
      observation: 'unavailable',
      passiveSubscription: false,
      reason: this.closed ? 'closed' : 'unsupported',
    })
    const acp = resolveBackend('acp', {
      observation: 'unavailable',
      passiveSubscription: false,
      reason: this.closed ? 'closed' : 'unsupported',
    })

    const dsBotBlocksIdle = dsBot.observation === 'connecting'
      || (dsBot.observation === 'unavailable' && dsBot.reason === 'terminal_error')
    const status: AttentionBackendStatus = this.items.size > 0
      ? 'active'
      : harness.observation === 'live' && !dsBotBlocksIdle
        ? 'idle'
        : 'unknown'

    return {
      status,
      backends: {
        harness,
        'ds-bot': dsBot,
        codex,
        acp,
      },
    }
  }

  follow(
    connectionId: string,
    send: (event: AttentionFollowEvent) => Promise<void>,
    enabled = true,
  ): AttentionListResult {
    if (this.closed || !enabled) {
      this.unfollow(connectionId)
      return this.list()
    }
    const follower: Follower = { send, chain: Promise.resolve() }
    this.followers.set(connectionId, follower)
    const initial = this.list()
    const snapshot: AttentionFollowEvent = {
      type: 'snapshot',
      revision: initial.revision,
      digest: initial.digest,
      items: initial.items,
    }
    this.enqueueFollowerEvent(connectionId, follower, snapshot)
    return initial
  }

  unfollow(connectionId: string): { following: false; revision: number } {
    this.followers.delete(connectionId)
    return { following: false, revision: this.revision }
  }

  resolveToken(token: string): AttentionTarget {
    this.pruneExpiredTokens()
    const entry = this.tokens.get(token)
    if (entry === undefined || entry.expiresAt <= this.now()) {
      this.tokens.delete(token)
      return { kind: 'inbox' }
    }
    if (entry.target.itemId !== undefined && !this.items.has(entry.target.itemId)) {
      this.tokens.delete(token)
      return { kind: 'inbox' }
    }
    return { ...entry.target }
  }

  ackUnread(itemIds: readonly string[]): AttentionAckUnreadResult {
    const removedIds: string[] = []
    for (const itemId of new Set(itemIds)) {
      const existing = this.items.get(itemId)
      if (existing === undefined) continue
      if (existing.status !== 'completed_unread' && existing.status !== 'failed_unread') continue
      this.items.delete(itemId)
      this.invalidateTokensForItem(itemId)
      removedIds.push(itemId)
    }
    if (removedIds.length > 0) {
      this.revision += 1
      const digest = this.buildDigest(null, 'silent')
      for (const itemId of removedIds) {
        this.broadcastFollowEvent({ type: 'remove', revision: this.revision, digest, itemId })
      }
      this.scheduleDebouncedDigest(null)
    }
    return { ok: true, revision: this.revision }
  }

  // ── Backend push hooks (Codex / ACP / Harness) ────────────────────────────

  onSessionTitleChanged(info: AttentionSessionInfo): void {
    if (this.closed || info.sessionTitle === undefined) return
    this.rememberMeta(sessionItemId(info.backend, info.sessionId, info.acpAdapter), info)
  }

  onSessionRunning(info: AttentionSessionInfo): void {
    this.recordSessionRunning(info)
  }

  private recordSessionRunning(info: AttentionSessionInfo, source?: 'control'): void {
    if (this.closed) return
    // DS-Bot owns reporting for its sessions: a harness-side duplicate would
    // surface as a second notification titled with the raw fallback label.
    if (this.isSuppressedHarnessSession(info.backend, info.sessionId)) return
    // Passive inbox observation must not trigger workspace discovery (session/list).
    if (info.backend === 'harness' && source !== 'control') {
      this.options.turnDiff?.onTurnStarted(info.sessionId)
    }
    const key = sessionItemId(info.backend, info.sessionId, info.acpAdapter)
    this.rememberMeta(key, info)
    if (!this.turnStartedAt.has(key)) this.turnStartedAt.set(key, this.now())
    this.harnessObserver.clearHarnessTurnFailed(info.sessionId)
    if (info.backend === 'harness') this.harnessObserver.clearReportedFailure(info.sessionId)
    const item = this.buildItem(key, { ...info, status: 'running' })
    this.upsertItem(item, { mode: 'debounced', silentKind: null })
  }

  onSessionCompleted(info: AttentionSessionInfo & { failed?: boolean; durationMs?: number }): void {
    if (this.closed) return
    // Keep bookkeeping consistent even when the harness item itself is suppressed:
    // a leaked harnessTurnFailed entry would resurface as a stale failed item once
    // the bot ownership mapping is rebuilt.
    if (this.isSuppressedHarnessSession(info.backend, info.sessionId)) {
      this.harnessObserver.clearHarnessTurnFailed(info.sessionId)
      this.turnStartedAt.delete(sessionItemId('harness', info.sessionId))
      return
    }
    if (info.backend === 'harness') {
      this.options.turnDiff?.onTurnEnded(info.sessionId, info.failed === true ? 'failed' : 'completed')
    }
    const key = sessionItemId(info.backend, info.sessionId, info.acpAdapter)
    this.rememberMeta(key, info)
    const startedAt = this.turnStartedAt.get(key)
    this.turnStartedAt.delete(key)
    const durationMs = info.durationMs ?? (startedAt === undefined ? 0 : Math.max(0, this.now() - startedAt))
    const status: AttentionStatus = info.failed === true ? 'failed_unread' : 'completed_unread'
    const item = this.buildItem(key, { ...info, status })
    if (info.failed === true) {
      this.upsertItem(item, { mode: 'immediate', urgentKind: 'turn_failed', urgency: 'normal' })
    } else if (durationMs >= this.normalTurnMinMs) {
      this.upsertItem(item, { mode: 'immediate', urgentKind: 'turn_completed', urgency: 'normal' })
    } else {
      this.upsertItem(item, { mode: 'debounced', silentKind: 'turn_completed', silentItemId: item.id })
    }
  }

  onSessionCancelled(backend: AttentionBackend, sessionId: string, acpAdapter?: string): void {
    if (this.closed) return
    if (backend === 'harness' && !this.isSuppressedHarnessSession(backend, sessionId)) {
      this.options.turnDiff?.onTurnEnded(sessionId, 'stopped')
    }
    const key = sessionItemId(backend, sessionId, acpAdapter)
    this.turnStartedAt.delete(key)
    this.harnessObserver.clearHarnessTurnFailed(sessionId)
    const existing = this.items.get(key)
    if (existing !== undefined && existing.status === 'running') {
      this.removeItem(key)
    }
  }

  onSessionRemoved(backend: AttentionBackend, sessionId: string, acpAdapter?: string): void {
    if (this.closed) return
    const sessionKey = sessionItemId(backend, sessionId, acpAdapter)
    this.turnStartedAt.delete(sessionKey)
    this.sessionMeta.delete(sessionKey)
    if (backend === 'harness') {
      this.harnessObserver.clearHarnessSessionState(sessionId)
      try {
        this.options.onHarnessSessionRemoved?.(sessionId)
      } catch {
        // Passive cache eviction must never disrupt session cleanup.
      }
    }
    this.invalidateTokensForSession(backend, sessionId, acpAdapter)
    const matching = [...this.items.values()].filter(item =>
      item.backend === backend
      && item.sessionId === sessionId
      && (acpAdapter === undefined || item.acpAdapter === acpAdapter))
    for (const item of matching) {
      this.removeItem(item.id)
    }
  }

  onInteractionPending(info: AttentionInteractionInfo): void {
    if (this.closed) return
    const sessionKey = sessionItemId(info.backend, info.sessionId, info.acpAdapter)
    this.rememberMeta(sessionKey, info)
    const item = this.buildItem(info.id, info, sessionKey)
    const alreadyNotified = this.criticalNotifiedIds.has(item.id)
    if (!alreadyNotified) {
      this.criticalNotifiedIds.add(item.id)
      const urgentKind: AttentionUrgentKind = item.status === 'waiting_question' ? 'question_needed' : 'approval_needed'
      this.upsertItem(item, { mode: 'immediate', urgentKind, urgency: 'critical' })
    } else {
      this.upsertItem(item, { mode: 'debounced', silentKind: null })
    }
  }

  onInteractionDetached(itemId: string, detachedExpiresAt: number): void {
    if (this.closed) return
    const existing = this.items.get(itemId)
    if (existing === undefined) return
    if (existing.detachedExpiresAt === detachedExpiresAt) return
    const updated: AttentionItem = attentionItemSchema.parse({
      ...existing,
      detachedExpiresAt: Math.max(0, Math.floor(detachedExpiresAt)),
      updatedAt: this.now(),
    })
    this.upsertItem(updated, { mode: 'debounced', silentKind: null })
  }

  onInteractionResolved(itemId: string): void {
    if (this.closed) return
    this.harnessObserver.unmapResolvedInteraction(itemId)
    this.removeItem(itemId)
  }

  onBackendCleared(backend: AttentionBackend, acpAdapter?: string): void {
    if (this.closed) return
    const matching = [...this.items.values()].filter(item =>
      item.backend === backend && (acpAdapter === undefined || item.acpAdapter === acpAdapter))
    for (const item of matching) {
      this.removeItem(item.id)
    }
    const prefix = acpAdapter === undefined ? `${backend}:` : `${backend}:${acpAdapter}:`
    for (const key of this.sessionMeta.keys()) {
      if (key.startsWith(prefix)) this.sessionMeta.delete(key)
    }
    for (const key of [...this.turnStartedAt.keys()]) {
      if (key.startsWith(prefix)) this.turnStartedAt.delete(key)
    }
  }

  // ── DS-Bot live PluginRouteBridge observation (zero idle polling) ─────────

  observeBotResponse(
    route: string,
    body: { endpoint: string; payload?: Record<string, unknown> | null },
    result: PluginRouteCallResult,
  ): void {
    this.dsBotReconciler.observeBotResponse(route, body, result)
  }

  /** Harness events for bot-owned sessions never produce harness items. */
  private isSuppressedHarnessSession(backend: AttentionBackend, sessionId: string): boolean {
    return backend === 'harness' && this.dsBotReconciler.isBotOwnedSession(sessionId)
  }

  // ── Lifecycle cleanup ─────────────────────────────────────────────────────

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = undefined
    }
    this.harnessObserver.cancelTimersAndWakes()
    this.dsBotFeedObserver.cancelTimersAndWakes()

    const harnessLifecycle = this.harnessObserver.detachLifecycle()
    const botLifecycle = this.dsBotFeedObserver.detachLifecycle()
    const gateway = this.observerGateway
    this.observerGateway = undefined

    // Strict lifecycle sequence: abort signals -> iterator.return() -> tasks -> peer.dispose()
    harnessLifecycle.controller?.abort('attention-tracker-closed')
    botLifecycle.controller?.abort('attention-tracker-closed')
    await harnessLifecycle.iterator?.return?.().catch(() => undefined)
    await botLifecycle.iterator?.return?.().catch(() => undefined)
    await harnessLifecycle.task?.catch(() => undefined)
    await botLifecycle.task?.catch(() => undefined)
    await gateway?.dispose?.().catch(() => undefined)

    this.followers.clear()
    this.tokens.clear()
    this.items.clear()
    this.sessionMeta.clear()
    this.turnStartedAt.clear()
    this.criticalNotifiedIds.clear()
    this.harnessObserver.clearState()
    this.dsBotReconciler.clear()
    this.dsBotFeedObserver.clearState()
  }

  // ── Internal item/digest/token mechanics ──────────────────────────────────

  private updateRunningItemUpdatedAt(key: string, updatedAt: number): void {
    const existing = this.items.get(key)
    if (existing === undefined || existing.status !== 'running' || updatedAt <= existing.updatedAt) return
    this.items.set(key, { ...existing, updatedAt: Math.floor(updatedAt) })
  }

  private deleteHarnessTurnStarted(keep: ReadonlySet<string>): void {
    for (const key of [...this.turnStartedAt.keys()]) {
      if (key.startsWith('harness:') && !keep.has(key)) this.turnStartedAt.delete(key)
    }
  }

  private rememberMeta(key: string, info: AttentionSessionInfo): void {
    const prev = this.sessionMeta.get(key)
    const next: SessionMetadata = {
      sessionTitle: info.sessionTitle ?? prev?.sessionTitle,
      workspaceId: info.workspaceId ?? prev?.workspaceId,
      workspaceLabel: info.workspaceLabel ?? prev?.workspaceLabel,
    }
    if (next.sessionTitle === undefined && next.workspaceId === undefined && next.workspaceLabel === undefined) return
    setBoundedLru(this.sessionMeta, key, next, MAX_SESSION_METADATA_ENTRIES)
    // A title often arrives after the item was created (e.g. a subagent's
    // generated title or roster label); refresh live items for this session
    // instead of leaving them on the bare session-id fallback.
    if (info.sessionTitle === undefined || info.sessionTitle === prev?.sessionTitle) return
    const sessionTitle = truncateText(info.sessionTitle, MAX_ATTENTION_TITLE_CHARS)
    if (sessionTitle.length === 0) return
    for (const item of [...this.items.values()]) {
      if (item.backend !== info.backend || item.sessionId !== info.sessionId || item.sessionTitle === sessionTitle) continue
      if (info.acpAdapter !== undefined && item.acpAdapter !== info.acpAdapter) continue
      const updated = attentionItemSchema.parse({ ...item, sessionTitle, updatedAt: Math.max(0, Math.floor(this.now())) })
      this.upsertItem(updated, { mode: 'debounced', silentKind: null })
    }
  }

  private buildItem(
    id: string,
    info: AttentionSessionInfo & { status: AttentionStatus; detachedExpiresAt?: number },
    metaKey = id,
  ): AttentionItem {
    const meta = this.sessionMeta.get(metaKey)
    const workspaceId = info.workspaceId ?? meta?.workspaceId
    const workspaceLabel = info.workspaceLabel ?? meta?.workspaceLabel
    const sessionTitle = truncateText(info.sessionTitle ?? meta?.sessionTitle ?? info.sessionId, MAX_ATTENTION_TITLE_CHARS)
    const summary = info.summary === undefined ? undefined : truncateText(info.summary, MAX_ATTENTION_SUMMARY_CHARS)
    const candidate: AttentionItem = {
      id: truncateId(id, 256),
      backend: info.backend,
      ...(info.acpAdapter === undefined ? {} : { acpAdapter: truncateId(info.acpAdapter, 64) }),
      mode: info.mode,
      ...(workspaceId === undefined || workspaceId.length === 0 ? {} : { workspaceId: truncateId(workspaceId, 256) }),
      ...(workspaceLabel === undefined || workspaceLabel.length === 0 ? {} : { workspaceLabel: truncateText(workspaceLabel, MAX_ATTENTION_TITLE_CHARS) }),
      sessionId: truncateId(info.sessionId, 256),
      sessionTitle,
      status: info.status,
      ...(summary === undefined || summary.length === 0 ? {} : { summary }),
      ...(info.detachedExpiresAt === undefined ? {} : { detachedExpiresAt: Math.max(0, Math.floor(info.detachedExpiresAt)) }),
      updatedAt: Math.max(0, Math.floor(this.now())),
    }
    return attentionItemSchema.parse(candidate)
  }

  private upsertItem(
    item: AttentionItem,
    signal:
      | { mode: 'immediate'; urgentKind: AttentionUrgentKind; urgency: AttentionUrgency }
      | { mode: 'debounced'; silentKind: AttentionUrgentKind | null; silentItemId?: string },
  ): void {
    const existing = this.items.get(item.id)
    if (existing !== undefined && itemsEquivalent(existing, item)) return

    this.items.set(item.id, item)
    const evictedIds = this.enforceItemCap()
    const itemRetained = this.items.has(item.id)
    this.revision += 1

    const blockingNow = this.countBlocking()
    const droppedToZero = this.previousBlockingCount > 0 && blockingNow === 0
    this.previousBlockingCount = blockingNow

    let immediateDigest: AttentionDigest | undefined
    if (signal.mode === 'immediate' && itemRetained) {
      const token = this.mintToken(item)
      immediateDigest = this.buildDigest(signal.urgentKind, signal.urgency, token)
    } else if (droppedToZero) {
      immediateDigest = this.buildDigest('clear', 'silent')
    }

    const followDigest = immediateDigest ?? this.buildDigest(null, 'silent')
    for (const evictedId of evictedIds) {
      if (evictedId !== item.id) {
        this.broadcastFollowEvent({ type: 'remove', revision: this.revision, digest: followDigest, itemId: evictedId })
      }
    }
    if (itemRetained) {
      this.broadcastFollowEvent({ type: 'upsert', revision: this.revision, digest: followDigest, item })
    }

    if (immediateDigest !== undefined) {
      this.cancelDebounceTimer()
      this.emitDigest(immediateDigest)
    } else {
      this.scheduleDebouncedDigest(
        signal.mode === 'debounced' ? signal.silentKind : null,
        signal.mode === 'debounced' ? signal.silentItemId : undefined,
      )
    }
  }

  private removeItem(itemId: string): void {
    const existing = this.items.get(itemId)
    if (existing === undefined) return
    this.items.delete(itemId)
    this.criticalNotifiedIds.delete(itemId)
    this.invalidateTokensForItem(itemId)
    this.revision += 1

    const blockingNow = this.countBlocking()
    const droppedToZero = this.previousBlockingCount > 0 && blockingNow === 0
    this.previousBlockingCount = blockingNow

    const digest = droppedToZero
      ? this.buildDigest('clear', 'silent')
      : this.buildDigest(null, 'silent')

    this.broadcastFollowEvent({ type: 'remove', revision: this.revision, digest, itemId })

    if (droppedToZero) {
      this.cancelDebounceTimer()
      this.emitDigest(digest)
    } else {
      this.scheduleDebouncedDigest(null)
    }
  }

  private enforceItemCap(): string[] {
    if (this.items.size <= MAX_ATTENTION_ITEMS) return []
    const sorted = this.sortedItems()
    const evicted: string[] = []
    for (let index = MAX_ATTENTION_ITEMS; index < sorted.length; index += 1) {
      const removed = sorted[index]!
      this.items.delete(removed.id)
      this.criticalNotifiedIds.delete(removed.id)
      this.invalidateTokensForItem(removed.id)
      evicted.push(removed.id)
    }
    return evicted
  }

  private sortedItems(): AttentionItem[] {
    return [...this.items.values()].sort(compareAttentionItems)
  }

  private countBlocking(): number {
    let count = 0
    for (const item of this.items.values()) {
      if (item.status === 'waiting_approval' || item.status === 'waiting_question') count += 1
    }
    return count
  }

  private buildDigest(
    urgentKind: AttentionUrgentKind | null,
    urgency: AttentionUrgency,
    attentionToken?: string,
  ): AttentionDigest {
    let pendingApprovals = 0
    let pendingQuestions = 0
    let runningSessions = 0
    let completedUnread = 0
    for (const item of this.items.values()) {
      if (item.status === 'waiting_approval') pendingApprovals += 1
      else if (item.status === 'waiting_question') pendingQuestions += 1
      else if (item.status === 'running') runningSessions += 1
      else if (item.status === 'completed_unread' || item.status === 'failed_unread') completedUnread += 1
    }
    const digest = attentionDigestSchema.parse({
      revision: this.revision,
      pendingApprovals: Math.min(MAX_ATTENTION_COUNT, pendingApprovals),
      pendingQuestions: Math.min(MAX_ATTENTION_COUNT, pendingQuestions),
      runningSessions: Math.min(MAX_ATTENTION_COUNT, runningSessions),
      completedUnread: Math.min(MAX_ATTENTION_COUNT, completedUnread),
      urgentKind,
      urgency,
      ...(attentionToken === undefined ? {} : { attentionToken }),
      updatedAt: Math.max(0, Math.floor(this.now())),
    })
    this.lastDigest = digest
    return digest
  }

  private scheduleDebouncedDigest(urgentKind: AttentionUrgentKind | null, itemId?: string): void {
    if (this.closed) return
    if (urgentKind !== null || this.pendingSilentHint === undefined) {
      this.pendingSilentHint = { urgentKind, ...(itemId === undefined ? {} : { itemId }) }
    }
    if (this.debounceTimer !== undefined) return
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined
      if (this.closed) return
      const hint = this.pendingSilentHint
      this.pendingSilentHint = undefined
      const item = hint?.itemId === undefined ? undefined : this.items.get(hint.itemId)
      const token = item === undefined ? undefined : this.mintToken(item)
      const digest = this.buildDigest(hint?.urgentKind ?? null, 'silent', token)
      this.emitDigest(digest)
    }, this.debounceMs)
    this.debounceTimer.unref?.()
  }

  private cancelDebounceTimer(): void {
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = undefined
    }
    this.pendingSilentHint = undefined
  }

  private emitDigest(digest: AttentionDigest): void {
    if (this.closed) return
    try {
      this.options.onDigest?.(attentionDigestSchema.parse(digest))
    } catch {
      // Publishing a blind signal must never disrupt Host business state.
    }
  }

  private mintToken(item: AttentionItem): string {
    this.pruneExpiredTokens()
    while (this.tokens.size >= this.maxTokens) {
      const oldest = this.tokens.keys().next().value
      if (oldest === undefined) break
      this.tokens.delete(oldest)
    }
    const token = randomBytes(16).toString('hex')
    this.tokens.set(token, {
      target: {
        kind: 'session',
        backend: item.backend,
        ...(item.acpAdapter === undefined ? {} : { acpAdapter: item.acpAdapter }),
        mode: item.mode,
        ...(item.workspaceId === undefined ? {} : { workspaceId: item.workspaceId }),
        sessionId: item.sessionId,
        itemId: item.id,
      },
      expiresAt: this.now() + this.tokenTtlMs,
    })
    return token
  }

  private pruneExpiredTokens(): void {
    const now = this.now()
    for (const [token, entry] of this.tokens) {
      if (entry.expiresAt <= now) this.tokens.delete(token)
    }
  }

  private invalidateTokensForItem(itemId: string): void {
    for (const [token, entry] of this.tokens) {
      if (entry.target.itemId === itemId) this.tokens.delete(token)
    }
  }

  private invalidateTokensForSession(backend: AttentionBackend, sessionId: string, acpAdapter?: string): void {
    for (const [token, entry] of this.tokens) {
      if (entry.target.backend === backend
        && entry.target.sessionId === sessionId
        && (acpAdapter === undefined || entry.target.acpAdapter === acpAdapter)) {
        this.tokens.delete(token)
      }
    }
  }

  private broadcastFollowEvent(event: AttentionFollowEvent): void {
    for (const [connectionId, follower] of this.followers) {
      this.enqueueFollowerEvent(connectionId, follower, event)
    }
  }

  private enqueueFollowerEvent(
    connectionId: string,
    follower: Follower,
    event: AttentionFollowEvent,
  ): void {
    const next = follower.chain.then(async () => {
      if (this.closed || this.followers.get(connectionId) !== follower) return
      try {
        await follower.send(event)
      } catch {
        if (this.followers.get(connectionId) === follower) {
          this.followers.delete(connectionId)
        }
      }
    })
    follower.chain = next.catch(() => undefined)
  }
}
