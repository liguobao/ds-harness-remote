import type { AttentionBackend, AttentionItem } from '@ds-harness-remote/protocol'
import type { SafeLogger } from '../logging.js'
import type { LocalTypertGateway } from '../typert-gateway-contract.js'
import {
  CancellableBackoff,
  MAX_SESSION_METADATA_ENTRIES,
  MAX_TRACKED_TITLES,
  TERMINAL_OBSERVER_ERROR_CODES,
  addBoundedLru,
  controlStateSignature,
  extractHarnessQuestionSummary,
  firstNonEmptyString,
  harnessApprovalItemId,
  harnessProjectedQuestionItemId,
  harnessQuestionItemId,
  isRecord,
  sameStringSet,
  sessionItemId,
  setBoundedLru,
  type AttentionInteractionInfo,
  type AttentionObservationReason,
  type AttentionObservationState,
  type AttentionObserverSnapshot,
  type AttentionSessionInfo,
} from './helpers.js'

const SESSION_CATALOG_PROJECTION_KEYS = new Set([
  'title',
  'sessionTitle',
  'conversationTitle',
  'label',
  'name',
  'summary',
  'sessionListMetadata',
  'modelSelection',
  'agentPreset',
  'permissions',
  'agentTeam',
  'subagent',
  'descriptor',
  'subagentCatalog',
])

/** Cap unknown roster titles learned per roster frame so historical/external
 * catalog entries cannot evict active titles from the bounded meta LRU. */
const MAX_ROSTER_TITLE_LEARNS = 128

type ControlStateKey = 'status' | 'turnState'

interface HarnessObserverHost {
  isClosed: () => boolean
  now: () => number
  observerBackoffMs: readonly number[]
  logger?: SafeLogger
  onHarnessSessionCatalogChanged?: () => void
  onHarnessSessionWorkspaceRoot?: (sessionId: string, cwd: string) => void
  getItems: () => ReadonlyMap<string, AttentionItem>
  updateRunningItemUpdatedAt: (key: string, updatedAt: number) => void
  hasTurnStarted: (key: string) => boolean
  deleteTurnStarted: (key: string) => void
  deleteHarnessTurnStarted: (keep: ReadonlySet<string>) => void
  rememberMeta: (key: string, info: AttentionSessionInfo) => void
  /** Whether a harness session already has a learned title (roster never overwrites it). */
  hasSessionMetaTitle?: (sessionId: string) => boolean
  /** Whether a harness attention item already exists for the session. */
  hasHarnessAttentionItem?: (sessionId: string) => boolean
  onSessionRunning: (info: AttentionSessionInfo, source?: 'control') => void
  onSessionCompleted: (info: AttentionSessionInfo & { failed?: boolean; durationMs?: number }) => void
  onHarnessTurnCancelled: (sessionId: string) => void
  onSessionRemoved: (backend: AttentionBackend, sessionId: string, acpAdapter?: string) => void
  onInteractionPending: (info: AttentionInteractionInfo) => void
  onInteractionResolved: (itemId: string) => void
  removeItem: (itemId: string) => void
  onTaskStarted: () => void
  onTaskFinished: (gateway: LocalTypertGateway) => void
}

interface HarnessAttemptOutcome {
  terminal: boolean
  attempt: number
}

export class HarnessObserver {
  private started = false
  private controller?: AbortController
  private iterator?: AsyncIterator<unknown>
  private task?: Promise<void>
  private readonly backoff = new CancellableBackoff()

  private hasControlBaseline = false
  private activeHarnessEventStreams = 0
  private readonly harnessTurnFailed = new Set<string>()
  private readonly projectedHarnessQuestionIds = new Map<string, Set<string>>()
  private readonly harnessQuestionProjectionSeqs = new Map<string, number>()
  private readonly harnessQuestionEventToItemId = new Map<string, string>()
  private readonly controlRunning = new Set<string>()
  private readonly controlRosterRunningBySource = new Map<string, Set<string>>()
  private readonly eventRosterRunningBySource = new Map<string, Set<string>>()
  private readonly reportedFailedSessions = new Set<string>()
  private readonly observedControlSessionIds = new Set<string>()
  private readonly observedControlSessionStates = new Map<string, { status?: string; turnState?: string }>()
  private observationState: AttentionObservationState = 'unavailable'
  private observationReason: AttentionObservationReason | undefined = 'not_started'
  private passiveSubscription = false
  private lastSyncedAt: number | undefined

  constructor(private readonly host: HarnessObserverHost) {}

  observability(): AttentionObserverSnapshot {
    return {
      observation: this.observationState,
      passiveSubscription: this.passiveSubscription,
      ...(this.observationReason === undefined ? {} : { reason: this.observationReason }),
      ...(this.lastSyncedAt === undefined ? {} : { syncedAt: this.lastSyncedAt }),
    }
  }

  markUnavailable(reason: AttentionObservationReason): void {
    this.observationState = 'unavailable'
    this.passiveSubscription = false
    this.observationReason = reason
  }

  /** Desktop publishes lifecycle events even when session/control has no status projection. */
  observeLocalTurn(sessionId: unknown, status: 'running' | 'idle' | 'failed'): void {
    if (this.host.isClosed() || typeof sessionId !== 'string' || !sessionId) return
    this.observeControlTurn(sessionId, status)
  }

  isStarted(): boolean {
    return this.started
  }

  start(observerGateway: LocalTypertGateway): void {
    if (this.host.isClosed() || this.started) return
    this.started = true
    this.observationState = 'connecting'
    this.passiveSubscription = true
    this.observationReason = 'awaiting_baseline'
    this.host.onTaskStarted()
    this.task = this.runHarnessObserver(observerGateway).finally(() => {
      if (this.task !== undefined) this.task = undefined
      this.host.onTaskFinished(observerGateway)
    })
  }

  cancelTimersAndWakes(): void {
    this.backoff.cancel()
  }

  detachLifecycle(): {
    controller?: AbortController
    iterator?: AsyncIterator<unknown>
    task?: Promise<void>
  } {
    const lifecycle = {
      controller: this.controller,
      iterator: this.iterator,
      task: this.task,
    }
    this.controller = undefined
    this.iterator = undefined
    this.task = undefined
    return lifecycle
  }

  clearState(): void {
    this.harnessTurnFailed.clear()
    this.projectedHarnessQuestionIds.clear()
    this.harnessQuestionProjectionSeqs.clear()
    this.harnessQuestionEventToItemId.clear()
    this.observedControlSessionIds.clear()
    this.observedControlSessionStates.clear()
    this.controlRunning.clear()
    this.controlRosterRunningBySource.clear()
    this.eventRosterRunningBySource.clear()
    this.reportedFailedSessions.clear()
    this.hasControlBaseline = false
    this.activeHarnessEventStreams = 0
    this.markUnavailable('closed')
  }

  clearHarnessTurnFailed(sessionId: string): void {
    this.harnessTurnFailed.delete(sessionId)
  }

  clearReportedFailure(sessionId: string): void {
    this.reportedFailedSessions.delete(sessionId)
  }

  clearHarnessSessionState(sessionId: string): void {
    this.harnessTurnFailed.delete(sessionId)
    this.reportedFailedSessions.delete(sessionId)
    this.controlRunning.delete(sessionId)
    this.projectedHarnessQuestionIds.delete(sessionId)
    this.harnessQuestionProjectionSeqs.delete(sessionId)
    this.observedControlSessionStates.delete(sessionId)
    this.clearRosterStateForSession(sessionId)
  }

  unmapResolvedInteraction(itemId: string): void {
    for (const [eventId, mappedId] of this.harnessQuestionEventToItemId) {
      if (mappedId === itemId) this.harnessQuestionEventToItemId.delete(eventId)
    }
  }

  /** Observe live Harness `$events` frames forwarded through an authenticated client bridge. */
  observeHarnessEventFrame(frame: unknown): void {
    if (this.host.isClosed()) return
    this.handleHarnessEventFrame(frame)
  }

  /**
   * Observe a settled `$events/result` RPC forwarded by an authenticated client bridge.
   * The official Gateway removes the answering client from `deliveries` before
   * sending `cancel` frames, so a sole answering client never receives `cancel`
   * back on its own `$events` stream.
   */
  observeHarnessEventResult(eventId: string, outcomeKind?: string): void {
    if (this.host.isClosed() || eventId.length === 0) return
    const settles = outcomeKind === undefined
      || outcomeKind === 'result'
      || outcomeKind === 'rejected'
      || (outcomeKind === 'next' && this.activeHarnessEventStreams <= 1)
    if (!settles) return
    this.resolveHarnessEventId(eventId)
  }

  /** Track active forwarded `$events` streams across all authenticated bridges. */
  onHarnessEventStreamOpened(): void {
    if (this.host.isClosed()) return
    this.activeHarnessEventStreams += 1
  }

  /**
   * When the last forwarded `$events` stream closes, purge `$events`-sourced
   * transient waterfall items and `running` projections so they cannot linger as
   * zombies if resolved while zero clients are attached. Still-pending waterfalls
   * are re-delivered by the Gateway with the same `eventId` on reconnect, while
   * durable `session/control` projected `userQuestions` remain tracked.
   */
  onHarnessEventStreamClosed(): void {
    if (this.host.isClosed()) return
    this.activeHarnessEventStreams = Math.max(0, this.activeHarnessEventStreams - 1)
    if (this.activeHarnessEventStreams > 0) return

    this.harnessQuestionEventToItemId.clear()
    this.harnessTurnFailed.clear()
    this.eventRosterRunningBySource.clear()
    const keep = new Set(Array.from(this.controlRunning, id => sessionItemId('harness', id)))
    for (const children of this.controlRosterRunningBySource.values()) {
      for (const childId of children) keep.add(sessionItemId('harness', childId))
    }
    this.host.deleteHarnessTurnStarted(keep)
    const staleIds: string[] = []
    for (const item of this.host.getItems().values()) {
      if (item.backend !== 'harness') continue
      if (item.status === 'waiting_approval' || (item.status === 'running' && !keep.has(item.id))) {
        staleIds.push(item.id)
      } else if (item.status === 'waiting_question' && !this.isProjectedHarnessQuestion(item.id)) {
        staleIds.push(item.id)
      }
    }
    for (const id of staleIds) {
      this.host.removeItem(id)
    }
  }

  // ── Passive read-only `session/control` observer ──────────────────────────

  private async runHarnessObserver(gateway: LocalTypertGateway): Promise<void> {
    let attempt = 0
    while (!this.host.isClosed()) {
      const outcome = await this.runHarnessObserverAttempt(gateway, attempt)
      attempt = outcome.attempt
      if (this.host.isClosed()) break
      if (outcome.terminal) {
        this.markUnavailable('terminal_error')
        break
      }
      this.observationState = 'connecting'
      this.passiveSubscription = true
      this.observationReason = 'reconnecting'
      const delayMs = this.host.observerBackoffMs[Math.min(attempt, this.host.observerBackoffMs.length - 1)] ?? 60_000
      attempt += 1
      await this.backoff.wait(delayMs, this.host.isClosed)
    }
  }

  private async runHarnessObserverAttempt(
    gateway: LocalTypertGateway,
    initialAttempt: number,
  ): Promise<HarnessAttemptOutcome> {
    const controller = new AbortController()
    this.controller = controller
    let iterator: AsyncIterator<unknown> | undefined
    let attempt = initialAttempt
    let terminal = false
    try {
      const stream = await gateway.open('session/control', { args: {} }, controller.signal)
      if (this.host.isClosed() || controller.signal.aborted) {
        return { terminal: false, attempt }
      }
      iterator = stream[Symbol.asyncIterator]()
      this.iterator = iterator
      attempt = await this.consumeHarnessControlStream(controller, iterator, attempt)
    } catch (error) {
      if (!this.host.isClosed() && !controller.signal.aborted) {
        const failure = gateway.failure(error)
        this.host.logger?.debug('harness attention observer degraded', {
          code: failure.code,
          attempt,
        })
        terminal = this.isTerminalHarnessError(failure.code, attempt)
      }
    } finally {
      if (this.iterator === iterator) this.iterator = undefined
      if (this.controller === controller) this.controller = undefined
      controller.abort()
      await iterator?.return?.().catch(() => undefined)
    }
    return { terminal, attempt }
  }

  private async consumeHarnessControlStream(
    controller: AbortController,
    iterator: AsyncIterator<unknown>,
    initialAttempt: number,
  ): Promise<number> {
    let attempt = initialAttempt
    while (!this.host.isClosed() && !controller.signal.aborted) {
      const next = await iterator.next()
      if (next.done || this.host.isClosed() || controller.signal.aborted) break
      if (isRecord(next.value) && (next.value.type === 'baseline' || next.value.type === 'projection')) {
        attempt = 0
      }
      this.handleHarnessControlFrame(next.value)
    }
    return attempt
  }

  private isTerminalHarnessError(code: string, attempt: number): boolean {
    if (TERMINAL_OBSERVER_ERROR_CODES.has(code)) return true
    return code === 'gateway/service-unavailable' && attempt >= this.host.observerBackoffMs.length
  }

  private handleHarnessControlFrame(frame: unknown): void {
    if (!isRecord(frame) || typeof frame.type !== 'string') return
    if (frame.type === 'baseline' && isRecord(frame.value) && isRecord(frame.value.projections)) {
      this.handleHarnessBaselineFrame(frame.value.projections)
      return
    }
    if (frame.type === 'projection' && typeof frame.sessionId === 'string' && frame.sessionId.length > 0) {
      this.handleHarnessProjectionFrame(frame.sessionId, frame)
    }
  }

  private handleHarnessBaselineFrame(projections: Record<string, unknown>): void {
    const isInitialBaseline = !this.hasControlBaseline
    const nextIds = new Set<string>()
    const sessionsWithUserQuestions = new Set<string>()
    const seenRosterSources = new Set<string>()
    const baselineFailedIds = new Set<string>()
    const baselineStates = new Map<string, { status?: string; turnState?: string }>()
    for (const [sessionId, block] of Object.entries(projections)) {
      if (sessionId.length === 0) continue
      addBoundedLru(nextIds, sessionId, MAX_TRACKED_TITLES)
      this.applyBaselineProjectionBlock(
        sessionId,
        block,
        sessionsWithUserQuestions,
        seenRosterSources,
        baselineFailedIds,
        baselineStates,
        isInitialBaseline,
      )
    }
    this.resolveRemovedBaselineQuestions(sessionsWithUserQuestions)
    this.reconcileRemovedBaselineRosters(seenRosterSources)
    if (!isInitialBaseline) {
      for (const id of [...this.reportedFailedSessions]) {
        if (!baselineFailedIds.has(id)) this.reportedFailedSessions.delete(id)
      }
    }
    this.reconcileBaselineCatalog(nextIds, baselineStates)
    for (const id of [...this.controlRunning]) {
      if (!Object.hasOwn(projections, id)) this.forgetControlTurn(id)
    }
    this.observationState = 'live'
    this.passiveSubscription = true
    this.observationReason = undefined
    this.lastSyncedAt = Math.max(0, Math.floor(this.host.now()))
  }

  private applyBaselineProjectionBlock(
    sessionId: string,
    block: unknown,
    sessionsWithUserQuestions: Set<string>,
    seenRosterSources: Set<string>,
    baselineFailedIds: Set<string>,
    baselineStates: Map<string, { status?: string; turnState?: string }>,
    isInitialBaseline: boolean,
  ): void {
    if (!isRecord(block) || !isRecord(block.values)) {
      if (this.controlRunning.has(sessionId)) this.forgetControlTurn(sessionId)
      return
    }
    const seq = typeof block.asOfSeq === 'number' ? block.asOfSeq : undefined
    // Apply own-title sources low-to-high priority so the generated `title`
    // wins over descriptor labels within the same block (mirrors upsert order).
    for (const key of ['sessionListMetadata', 'subagent', 'descriptor', 'subagentCatalog', 'agentTeam'] as const) {
      if (Object.hasOwn(block.values, key)) {
        if (key === 'subagentCatalog' || key === 'agentTeam') {
          seenRosterSources.add(rosterSourceKey(sessionId, key))
        }
        this.applyHarnessControlProjection(sessionId, key, block.values[key], seq, isInitialBaseline, baselineFailedIds)
      }
    }
    if (Object.hasOwn(block.values, 'title')) {
      this.applyHarnessControlProjection(sessionId, 'title', block.values.title, seq, isInitialBaseline)
    }
    if (Object.hasOwn(block.values, 'userQuestions')) {
      sessionsWithUserQuestions.add(sessionId)
      this.applyHarnessControlProjection(sessionId, 'userQuestions', block.values.userQuestions, seq, isInitialBaseline)
    }
    const rawStatus = block.values.status
    const rawTurnState = block.values.turnState
    if (rawStatus === 'failed' || rawTurnState === 'failed') {
      baselineFailedIds.add(sessionId)
    }
    const clearedRunning = this.controlRunning.has(sessionId)
      && rawStatus !== 'running' && rawTurnState !== 'running'
      && rawStatus !== 'failed' && rawTurnState !== 'failed'
      && rawStatus !== 'idle' && rawTurnState !== 'idle'
    this.observeControlTurn(
      sessionId,
      clearedRunning ? 'idle' : rawStatus,
      rawTurnState,
      { isInitialBaseline },
    )
    const stateSnapshot: { status?: string; turnState?: string } = {}
    if (Object.hasOwn(block.values, 'status')) {
      stateSnapshot.status = controlStateSignature(block.values.status)
    }
    if (Object.hasOwn(block.values, 'turnState')) {
      stateSnapshot.turnState = controlStateSignature(block.values.turnState)
    }
    if (stateSnapshot.status !== undefined || stateSnapshot.turnState !== undefined) {
      baselineStates.set(sessionId, stateSnapshot)
    }
  }

  private resolveRemovedBaselineQuestions(sessionsWithUserQuestions: ReadonlySet<string>): void {
    for (const [sessionId, ids] of [...this.projectedHarnessQuestionIds.entries()]) {
      if (sessionsWithUserQuestions.has(sessionId)) continue
      this.projectedHarnessQuestionIds.delete(sessionId)
      for (const id of ids) this.host.onInteractionResolved(id)
    }
  }

  private reconcileBaselineCatalog(
    nextIds: ReadonlySet<string>,
    baselineStates: ReadonlyMap<string, { status?: string; turnState?: string }>,
  ): void {
    if (!this.hasControlBaseline) {
      this.hasControlBaseline = true
      this.observedControlSessionIds.clear()
      this.observedControlSessionStates.clear()
      for (const id of nextIds) this.observedControlSessionIds.add(id)
      for (const [sessionId, nextState] of baselineStates) {
        if (nextIds.has(sessionId)) {
          setBoundedLru(this.observedControlSessionStates, sessionId, nextState, MAX_TRACKED_TITLES)
        }
      }
      return
    }
    let catalogChanged = !sameStringSet(this.observedControlSessionIds, nextIds)
    if (catalogChanged) {
      this.observedControlSessionIds.clear()
      for (const id of nextIds) this.observedControlSessionIds.add(id)
      for (const sessionId of [...this.observedControlSessionStates.keys()]) {
        if (!nextIds.has(sessionId)) this.observedControlSessionStates.delete(sessionId)
      }
    }
    // Replace each session's full state snapshot so fields cleared while
    // disconnected do not linger in `observedControlSessionStates`.
    for (const sessionId of nextIds) {
      const previous = this.observedControlSessionStates.get(sessionId)
      const next = baselineStates.get(sessionId)
      if (previous?.status !== next?.status || previous?.turnState !== next?.turnState) {
        catalogChanged = true
      }
      if (next === undefined) {
        this.observedControlSessionStates.delete(sessionId)
      } else {
        setBoundedLru(this.observedControlSessionStates, sessionId, next, MAX_TRACKED_TITLES)
      }
    }
    if (catalogChanged) this.notifyHarnessSessionCatalogChanged()
  }

  private handleHarnessProjectionFrame(sessionId: string, frame: Record<string, unknown>): void {
    let catalogChanged = this.rememberControlSessionId(sessionId)
    const seq = typeof frame.seq === 'number' ? frame.seq : undefined
    if (Array.isArray(frame.changes)) {
      if (this.applyProjectionChangeList(sessionId, frame.changes, seq)) {
        catalogChanged = true
      }
      if (catalogChanged) this.notifyHarnessSessionCatalogChanged()
      return
    }
    if (typeof frame.key === 'string') {
      if (this.checkCatalogProjectionChange(sessionId, frame.key, frame.value)) {
        catalogChanged = true
      }
      this.applyHarnessControlProjection(sessionId, frame.key, frame.value, seq, false)
      if (frame.key === 'status' || frame.key === 'turnState') {
        this.observeControlTurn(sessionId, frame.value)
      }
    }
    if (catalogChanged) this.notifyHarnessSessionCatalogChanged()
  }

  private applyProjectionChangeList(sessionId: string, changes: readonly unknown[], seq?: number): boolean {
    let catalogChanged = false
    let status: unknown
    let turnState: unknown
    const deferredOwnTitles = new Map<string, unknown>()
    for (const change of changes) {
      if (!isRecord(change) || typeof change.key !== 'string') continue
      if (change.key === 'title' || change.key === 'sessionListMetadata' || change.key === 'subagent'
        || change.key === 'descriptor') {
        deferredOwnTitles.set(change.key, change.val)
      } else if (change.key === 'subagentCatalog' || change.key === 'agentTeam') {
        this.applyHarnessControlProjection(sessionId, change.key, change.val, seq, false)
      }
      if (change.key === 'status') status = change.val
      if (change.key === 'turnState') turnState = change.val
      if (this.checkCatalogProjectionChange(sessionId, change.key, change.val)) {
        catalogChanged = true
      }
    }
    // Own title sources apply low-to-high regardless of list order.
    for (const key of ['sessionListMetadata', 'subagent', 'descriptor', 'title'] as const) {
      if (deferredOwnTitles.has(key)) {
        this.applyHarnessControlProjection(sessionId, key, deferredOwnTitles.get(key), seq, false)
      }
    }
    for (const change of changes) {
      if (isRecord(change) && change.key === 'userQuestions') {
        this.applyHarnessControlProjection(sessionId, 'userQuestions', change.val, seq, false)
      }
    }
    this.observeControlTurn(sessionId, status, turnState)
    return catalogChanged
  }

  // Resolve both fields once per frame. Historical idle/failed sessions in the
  // initial baseline are not unread, whereas live transitions and reconnect
  // failures on previously non-failed sessions are surfaced once per failure.
  private observeControlTurn(
    sessionId: string,
    status: unknown,
    turnState?: unknown,
    options?: { isInitialBaseline?: boolean },
  ): void {
    const failed = status === 'failed' || turnState === 'failed'
    if (!failed && (status === 'running' || turnState === 'running')) {
      this.reportedFailedSessions.delete(sessionId)
      if (this.controlRunning.has(sessionId)) return
      if (this.controlRunning.size >= MAX_TRACKED_TITLES) {
        const oldest = this.controlRunning.values().next().value
        if (oldest !== undefined) this.forgetControlTurn(oldest)
      }
      this.controlRunning.add(sessionId)
      if (!this.host.hasTurnStarted(sessionItemId('harness', sessionId))) {
        this.host.onSessionRunning({ backend: 'harness', mode: 'agent', sessionId }, 'control')
      }
      return
    }
    if (!failed && status !== 'idle' && turnState !== 'idle') return
    const wasControlRunning = this.controlRunning.delete(sessionId)
    const key = sessionItemId('harness', sessionId)
    const existingStatus = this.host.getItems().get(key)?.status
    // A live stop or a separate idle projection can precede the failure.
    // Only upgrade an unread result, never resurrect acknowledged history.
    if (failed && existingStatus === 'completed_unread') {
      addBoundedLru(this.reportedFailedSessions, sessionId, MAX_TRACKED_TITLES)
      this.host.onSessionCompleted({ backend: 'harness', mode: 'agent', sessionId, failed: true })
      return
    }
    const wasLiveRunning = existingStatus === 'running' || this.host.hasTurnStarted(key)
    if (failed) {
      if (options?.isInitialBaseline) {
        addBoundedLru(this.reportedFailedSessions, sessionId, MAX_TRACKED_TITLES)
        return
      }
      if (wasControlRunning || wasLiveRunning) {
        addBoundedLru(this.reportedFailedSessions, sessionId, MAX_TRACKED_TITLES)
        if (this.host.hasTurnStarted(key)) this.harnessTurnFailed.add(sessionId)
        this.handleHarnessSessionStatusEmit(sessionId, false)
        return
      }
      if (!this.reportedFailedSessions.has(sessionId) && existingStatus !== 'failed_unread') {
        addBoundedLru(this.reportedFailedSessions, sessionId, MAX_TRACKED_TITLES)
        this.host.onSessionCompleted({ backend: 'harness', mode: 'agent', sessionId, failed: true })
      }
      return
    }
    if (!wasControlRunning && (!wasLiveRunning || this.isRosterRunning(sessionId))) return
    this.handleHarnessSessionStatusEmit(sessionId, false)
  }

  private forgetControlTurn(sessionId: string): void {
    this.controlRunning.delete(sessionId)
    if (this.host.hasTurnStarted(sessionItemId('harness', sessionId))) {
      this.host.onHarnessTurnCancelled(sessionId)
    }
  }

  private checkCatalogProjectionChange(sessionId: string, key: string, value: unknown): boolean {
    if (SESSION_CATALOG_PROJECTION_KEYS.has(key)) return true
    if (key === 'status' || key === 'turnState') {
      return this.recordControlSessionStateTransition(sessionId, key, value)
    }
    return false
  }

  private rememberControlSessionId(sessionId: string): boolean {
    return addBoundedLru(this.observedControlSessionIds, sessionId, MAX_TRACKED_TITLES)
  }

  private recordControlSessionStateTransition(
    sessionId: string,
    key: ControlStateKey,
    value: unknown,
  ): boolean {
    const signature = controlStateSignature(value)
    const existing = this.observedControlSessionStates.get(sessionId)
    const previous = existing?.[key]
    setBoundedLru(
      this.observedControlSessionStates,
      sessionId,
      { ...existing, [key]: signature },
      MAX_TRACKED_TITLES,
    )
    return previous !== signature
  }

  private notifyHarnessSessionCatalogChanged(): void {
    try {
      this.host.onHarnessSessionCatalogChanged?.()
    } catch {
      // Passive catalog invalidation must never disrupt control-stream observation.
    }
  }

  private applyHarnessControlProjection(
    sessionId: string,
    key: string,
    value: unknown,
    seq?: number,
    isInitialBaseline = false,
    baselineFailedIds?: Set<string>,
  ): void {
    if (key === 'title') {
      this.applyHarnessTitleProjection(sessionId, value)
      return
    }
    if (key === 'sessionListMetadata') {
      if (isRecord(value)) this.rememberSessionTitle(sessionId, firstNonEmptyString(value.title))
      return
    }
    if (key === 'subagent' || key === 'descriptor') {
      // DSH 0.3 subagent children carry their descriptor here instead of a
      // `title` projection; the label is the child's own display name.
      if (isRecord(value)) this.rememberSessionTitle(sessionId, firstNonEmptyString(value.label, value.name))
      return
    }
    if (key === 'subagentCatalog' || key === 'agentTeam') {
      this.reconcileRosterProjection(sessionId, key, value, {
        fromControl: true,
        isInitialBaseline,
        baselineFailedIds,
      })
      return
    }
    if (key === 'userQuestions') {
      this.applyHarnessUserQuestionsProjection(sessionId, value, seq)
    }
  }

  private applyHarnessTitleProjection(sessionId: string, value: unknown): void {
    this.rememberSessionTitle(sessionId, firstNonEmptyString(value))
  }

  private rememberSessionTitle(sessionId: string, sessionTitle: string | undefined): void {
    if (sessionTitle === undefined) return
    this.host.rememberMeta(sessionItemId('harness', sessionId), {
      backend: 'harness',
      mode: 'agent',
      sessionId,
      sessionTitle,
    })
  }

  /** Learn child-session titles from a parent roster projection (`subagentCatalog` / `agentTeam.members`). */
  private rememberRosterTitles(key: string, value: unknown): void {
    const entries = key === 'subagentCatalog'
      ? (Array.isArray(value) ? value : undefined)
      : (isRecord(value) && Array.isArray(value.members) ? value.members : undefined)
    if (entries === undefined) return
    let learned = 0
    for (const entry of entries) {
      if (!isRecord(entry) || typeof entry.id !== 'string' || entry.id.length === 0) continue
      // External children can never be opened and settled history never
      // produces items; learning them only pollutes the bounded meta LRU.
      if (entry.mode === 'external') continue
      if (entry.phase === 'completed' || entry.phase === 'settled') continue
      const title = key === 'subagentCatalog'
        ? firstNonEmptyString(entry.label, entry.name, entry.description)
        : firstNonEmptyString(entry.description, entry.name)
      if (title === undefined) continue
      // A child's own generated/descriptor title outranks the roster name.
      if (this.host.hasSessionMetaTitle?.(entry.id) === true) continue
      if (this.host.hasHarnessAttentionItem?.(entry.id) !== true) {
        if (learned >= MAX_ROSTER_TITLE_LEARNS) continue
        learned += 1
      }
      this.rememberSessionTitle(entry.id, title)
    }
  }

  /**
   * Reconcile child/member lifecycle from a parent's `subagentCatalog` or
   * `agentTeam.members` projection so an idle parent with running/provisioning
   * or independently failed children is surfaced accurately without waiting
   * for child-only status events.
   */
  private reconcileRosterProjection(
    parentSessionId: string,
    key: 'subagentCatalog' | 'agentTeam',
    value: unknown,
    options: { fromControl: boolean; isInitialBaseline: boolean; baselineFailedIds?: Set<string> },
  ): void {
    this.rememberRosterTitles(key, value)
    const entries = key === 'subagentCatalog'
      ? (Array.isArray(value) ? value : undefined)
      : (isRecord(value) && Array.isArray(value.members) ? value.members : undefined)
    const sourceKey = rosterSourceKey(parentSessionId, key)
    const runningMap = options.fromControl ? this.controlRosterRunningBySource : this.eventRosterRunningBySource
    if (entries === undefined) {
      this.releaseRosterSource(runningMap, sourceKey)
      return
    }

    const nextRunning = new Set<string>()
    const nextCompleted = new Set<string>()
    const nextFailed = new Map<string, string | undefined>()
    for (const entry of entries) {
      if (!isRecord(entry) || typeof entry.id !== 'string' || entry.id.length === 0) continue
      if (entry.mode === 'external') continue
      const isFailed = entry.phase === 'failed' || entry.status === 'failed'
      if (isFailed) {
        nextFailed.set(entry.id, firstNonEmptyString(entry.error))
        options.baselineFailedIds?.add(entry.id)
        continue
      }
      const isCompleted = entry.phase === 'completed' || entry.phase === 'settled'
      if (isCompleted) {
        nextCompleted.add(entry.id)
        continue
      }
      // In `agentTeam.members`, `phase: 'active'` means provisioned/ready (idle
      // unless its own session is running), whereas `provisioning` is active work.
      const isActive = key === 'agentTeam'
        ? entry.phase === 'provisioning'
        : entry.phase === 'provisioning'
          || entry.phase === 'running'
          || entry.status === 'running'
          || entry.running === true
      if (isActive) nextRunning.add(entry.id)
    }

    const prevRunning = runningMap.get(sourceKey)
    if (nextRunning.size === 0) runningMap.delete(sourceKey)
    else setBoundedLru(runningMap, sourceKey, nextRunning, MAX_TRACKED_TITLES)

    for (const childId of nextRunning) {
      this.reportedFailedSessions.delete(childId)
      if (!this.host.hasTurnStarted(sessionItemId('harness', childId))) {
        this.host.onSessionRunning(
          { backend: 'harness', mode: 'agent', sessionId: childId },
          options.fromControl ? 'control' : undefined,
        )
      }
    }

    if (prevRunning !== undefined) {
      for (const childId of prevRunning) {
        if (nextRunning.has(childId) || nextFailed.has(childId)) continue
        if (this.isSessionActivelyTracked(childId)) continue
        if (nextCompleted.has(childId)) {
          this.handleHarnessSessionStatusEmit(childId, false)
        } else {
          this.host.onHarnessTurnCancelled(childId)
        }
      }
    }

    for (const [childId, summary] of nextFailed) {
      if (options.isInitialBaseline) {
        addBoundedLru(this.reportedFailedSessions, childId, MAX_TRACKED_TITLES)
        continue
      }
      if (this.reportedFailedSessions.has(childId)) continue
      addBoundedLru(this.reportedFailedSessions, childId, MAX_TRACKED_TITLES)
      this.controlRunning.delete(childId)
      this.host.onSessionCompleted({
        backend: 'harness',
        mode: 'agent',
        sessionId: childId,
        failed: true,
        ...(summary === undefined ? {} : { summary }),
      })
    }
  }

  private isInRosterMap(map: ReadonlyMap<string, ReadonlySet<string>>, sessionId: string): boolean {
    for (const children of map.values()) {
      if (children.has(sessionId)) return true
    }
    return false
  }

  private isRosterRunning(sessionId: string): boolean {
    return this.isInRosterMap(this.controlRosterRunningBySource, sessionId)
      || this.isInRosterMap(this.eventRosterRunningBySource, sessionId)
  }

  private isSessionActivelyTracked(sessionId: string): boolean {
    return this.controlRunning.has(sessionId) || this.isRosterRunning(sessionId)
  }

  private releaseRosterSource(map: Map<string, Set<string>>, sourceKey: string): void {
    const previous = map.get(sourceKey)
    if (previous === undefined) return
    map.delete(sourceKey)
    for (const childId of previous) {
      if (!this.isSessionActivelyTracked(childId)) {
        this.host.onHarnessTurnCancelled(childId)
      }
    }
  }

  private reconcileRemovedBaselineRosters(seenRosterSources: ReadonlySet<string>): void {
    for (const sourceKey of [...this.controlRosterRunningBySource.keys()]) {
      if (!seenRosterSources.has(sourceKey)) {
        this.releaseRosterSource(this.controlRosterRunningBySource, sourceKey)
      }
    }
  }

  private clearRosterStateForSession(sessionId: string): void {
    const prefix = `${sessionId}\0`
    for (const map of [this.controlRosterRunningBySource, this.eventRosterRunningBySource]) {
      for (const sourceKey of [...map.keys()]) {
        if (sourceKey.startsWith(prefix)) {
          this.releaseRosterSource(map, sourceKey)
        } else {
          const children = map.get(sourceKey)
          children?.delete(sessionId)
          if (children !== undefined && children.size === 0) {
            map.delete(sourceKey)
          }
        }
      }
    }
  }

  private applyHarnessUserQuestionsProjection(sessionId: string, value: unknown, seq?: number): void {
    const previousSeq = this.harnessQuestionProjectionSeqs.get(sessionId)
    if (seq !== undefined && previousSeq !== undefined && seq < previousSeq) return
    if (value === null || value === undefined) {
      if (seq !== undefined) this.rememberHarnessQuestionSeq(sessionId, seq)
      this.clearProjectedHarnessQuestions(sessionId)
      return
    }
    if (!isRecord(value) || !Array.isArray(value.active)) return
    if ('settled' in value && value.settled !== undefined && !Array.isArray(value.settled)) return
    if (seq !== undefined) this.rememberHarnessQuestionSeq(sessionId, seq)

    const nextActiveIds = this.collectActiveHarnessQuestions(sessionId, value.active)
    this.resolveInactiveHarnessQuestions(sessionId, value.settled, nextActiveIds)
    if (nextActiveIds.size === 0) this.projectedHarnessQuestionIds.delete(sessionId)
    else this.projectedHarnessQuestionIds.set(sessionId, nextActiveIds)
  }

  private clearProjectedHarnessQuestions(sessionId: string): void {
    const previous = this.projectedHarnessQuestionIds.get(sessionId)
    if (previous === undefined) return
    this.projectedHarnessQuestionIds.delete(sessionId)
    for (const id of previous) this.host.onInteractionResolved(id)
  }

  private collectActiveHarnessQuestions(sessionId: string, activeRows: readonly unknown[]): Set<string> {
    const nextActiveIds = new Set<string>()
    for (const row of activeRows) {
      if (!isRecord(row) || typeof row.callId !== 'string' || row.callId.length === 0) continue
      if (row.state !== 'open' && row.state !== 'continued') continue
      if (row.questions !== undefined && !Array.isArray(row.questions)) continue
      const itemId = harnessProjectedQuestionItemId(sessionId, row.callId)
      nextActiveIds.add(itemId)
      const summary = extractHarnessQuestionSummary(row)
      this.host.onInteractionPending({
        id: itemId,
        backend: 'harness',
        mode: 'agent',
        sessionId,
        status: 'waiting_question',
        ...(summary === undefined ? {} : { summary }),
      })
    }
    return nextActiveIds
  }

  private resolveInactiveHarnessQuestions(
    sessionId: string,
    settledRows: unknown,
    nextActiveIds: ReadonlySet<string>,
  ): void {
    const previous = this.projectedHarnessQuestionIds.get(sessionId)
    if (previous !== undefined) {
      for (const prevId of previous) {
        if (!nextActiveIds.has(prevId)) this.host.onInteractionResolved(prevId)
      }
    }
    if (!Array.isArray(settledRows)) return
    for (const row of settledRows) {
      if (!isRecord(row) || typeof row.callId !== 'string' || row.callId.length === 0) continue
      const settledId = harnessProjectedQuestionItemId(sessionId, row.callId)
      if (!nextActiveIds.has(settledId)) this.host.onInteractionResolved(settledId)
    }
  }

  private rememberHarnessQuestionSeq(sessionId: string, seq: number): void {
    setBoundedLru(this.harnessQuestionProjectionSeqs, sessionId, seq, MAX_SESSION_METADATA_ENTRIES)
  }

  // ── Forwarded `$events` frame handling ────────────────────────────────────

  private handleHarnessEventFrame(frame: unknown): void {
    if (!isRecord(frame) || typeof frame.type !== 'string') return
    if (frame.type === 'emit' && typeof frame.event === 'string' && Array.isArray(frame.args)) {
      this.handleHarnessEmit(frame.event, frame.args)
      return
    }
    if (frame.type === 'waterfall' && typeof frame.eventId === 'string'
      && typeof frame.agentId === 'string' && isRecord(frame.request)) {
      this.handleHarnessWaterfall(frame.event, frame.eventId, frame.agentId, frame.request)
      return
    }
    if (frame.type === 'cancel' && typeof frame.eventId === 'string') {
      this.resolveHarnessEventId(frame.eventId)
    }
  }

  private resolveHarnessEventId(eventId: string): void {
    this.host.onInteractionResolved(harnessApprovalItemId(eventId))
    this.host.onInteractionResolved(harnessQuestionItemId(eventId))
    const mappedQuestionId = this.harnessQuestionEventToItemId.get(eventId)
    if (mappedQuestionId !== undefined) {
      this.harnessQuestionEventToItemId.delete(eventId)
      if (!this.isProjectedHarnessQuestion(mappedQuestionId)) {
        this.host.onInteractionResolved(mappedQuestionId)
      }
    }
  }

  private isProjectedHarnessQuestion(itemId: string): boolean {
    for (const ids of this.projectedHarnessQuestionIds.values()) {
      if (ids.has(itemId)) return true
    }
    return false
  }

  private handleHarnessEmit(event: string, args: unknown[]): void {
    switch (event) {
      case 'api-session/added':
      case 'api-session/updated':
        this.handleHarnessSessionUpsertEmit(args[0])
        return
      case 'api-session/removed':
        this.handleHarnessSessionRemovedEmit(args[0])
        return
      case 'api-session/status':
        this.handleHarnessSessionStatusEmit(args[0], args[1])
        return
      case 'api-session/activity':
        this.handleHarnessSessionActivityEmit(args[0], args[1])
        return
      case 'api-session/error':
        this.handleHarnessSessionErrorEmit(args[0], args[1])
    }
  }

  private handleHarnessSessionUpsertEmit(raw: unknown): void {
    if (!isRecord(raw) || typeof raw.sessionId !== 'string' || raw.sessionId.length === 0) return
    const sessionId = raw.sessionId
    if (typeof raw.cwd === 'string' && raw.cwd.length > 0) {
      try {
        this.host.onHarnessSessionWorkspaceRoot?.(sessionId, raw.cwd)
      } catch {
        // Passive workspace-root warming must never disrupt event observation.
      }
    }
    const projections = isRecord(raw.projections) && isRecord(raw.projections.values) ? raw.projections.values : undefined
    const metadata = isRecord(projections?.sessionListMetadata) ? projections.sessionListMetadata : undefined
    const subagent = isRecord(projections?.subagent) ? projections.subagent : undefined
    const descriptor = isRecord(projections?.descriptor) ? projections.descriptor : undefined
    const sessionTitle = firstNonEmptyString(
      projections?.title,
      metadata?.title,
      projections?.sessionTitle,
      projections?.conversationTitle,
      projections?.label,
      projections?.name,
      subagent?.label,
      subagent?.name,
      descriptor?.label,
      descriptor?.name,
      raw.title,
      raw.name,
      raw.label,
    )
    const workspaceId = firstNonEmptyString(raw.workspaceId)
    const workspaceLabel = firstNonEmptyString(raw.workspaceLabel, raw.workspaceName)
    const info: AttentionSessionInfo = {
      backend: 'harness',
      mode: 'agent',
      sessionId,
      ...(sessionTitle === undefined ? {} : { sessionTitle }),
      ...(workspaceId === undefined ? {} : { workspaceId }),
      ...(workspaceLabel === undefined ? {} : { workspaceLabel }),
    }
    this.host.rememberMeta(sessionItemId('harness', sessionId), info)
    // A parent upsert carries the roster names and lifecycle of its subagent
    // children; reconcile them so child items get titles and state immediately.
    if (projections !== undefined && Object.hasOwn(projections, 'subagentCatalog')) {
      this.reconcileRosterProjection(sessionId, 'subagentCatalog', projections.subagentCatalog, {
        fromControl: false,
        isInitialBaseline: false,
      })
    }
    if (projections !== undefined && Object.hasOwn(projections, 'agentTeam')) {
      this.reconcileRosterProjection(sessionId, 'agentTeam', projections.agentTeam, {
        fromControl: false,
        isInitialBaseline: false,
      })
    }
    if (raw.running === true) {
      this.host.onSessionRunning(info)
    }
  }

  private handleHarnessSessionRemovedEmit(sessionId: unknown): void {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return
    this.host.onSessionRemoved('harness', sessionId)
  }

  private handleHarnessSessionStatusEmit(sessionId: unknown, running: unknown): void {
    if (typeof sessionId !== 'string' || sessionId.length === 0 || typeof running !== 'boolean') return
    if (running) {
      this.host.onSessionRunning({ backend: 'harness', mode: 'agent', sessionId })
      return
    }
    const key = sessionItemId('harness', sessionId)
    const existingStatus = this.host.getItems().get(key)?.status
    const wasRunning = this.host.hasTurnStarted(key) || existingStatus === 'running'
    const failed = this.harnessTurnFailed.delete(sessionId)
    if (!wasRunning && !failed) return
    if (failed && (existingStatus === 'failed_unread' || (!wasRunning && this.reportedFailedSessions.has(sessionId)))) {
      this.host.deleteTurnStarted(key)
      return
    }
    this.host.onSessionCompleted({ backend: 'harness', mode: 'agent', sessionId, failed })
  }

  private handleHarnessSessionActivityEmit(sessionId: unknown, updatedAt: unknown): void {
    if (typeof sessionId !== 'string' || sessionId.length === 0
      || typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt < 0) return
    this.host.updateRunningItemUpdatedAt(sessionItemId('harness', sessionId), updatedAt)
  }

  private handleHarnessSessionErrorEmit(sessionId: unknown, rawMessage: unknown): void {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return
    const message = typeof rawMessage === 'string' ? rawMessage : undefined
    this.harnessTurnFailed.add(sessionId)
    addBoundedLru(this.reportedFailedSessions, sessionId, MAX_TRACKED_TITLES)
    this.host.onSessionCompleted({
      backend: 'harness',
      mode: 'agent',
      sessionId,
      failed: true,
      ...(message === undefined ? {} : { summary: message }),
    })
  }

  private handleHarnessWaterfall(
    event: unknown,
    eventId: string,
    sessionId: string,
    request: Record<string, unknown>,
  ): void {
    if (event === 'approval/request') {
      this.handleHarnessApprovalWaterfall(eventId, sessionId, request)
      return
    }
    if (event === 'user-questions/request') {
      this.handleHarnessQuestionWaterfall(eventId, sessionId, request)
    }
  }

  private handleHarnessApprovalWaterfall(
    eventId: string,
    sessionId: string,
    request: Record<string, unknown>,
  ): void {
    const toolName = firstNonEmptyString(request.toolName)
    const reason = firstNonEmptyString(request.reason)
    const summary = [toolName, reason].filter(Boolean).join(': ') || undefined
    this.host.onInteractionPending({
      id: harnessApprovalItemId(eventId),
      backend: 'harness',
      mode: 'agent',
      sessionId,
      status: 'waiting_approval',
      ...(summary === undefined ? {} : { summary }),
    })
  }

  private handleHarnessQuestionWaterfall(
    eventId: string,
    sessionId: string,
    request: Record<string, unknown>,
  ): void {
    const summary = extractHarnessQuestionSummary(request)
    const wait = isRecord(request.wait) ? request.wait : undefined
    const callId = typeof wait?.callId === 'string' && wait.callId.length > 0 ? wait.callId : undefined
    const itemId = callId === undefined
      ? harnessQuestionItemId(eventId)
      : harnessProjectedQuestionItemId(sessionId, callId)
    if (callId !== undefined) {
      setBoundedLru(this.harnessQuestionEventToItemId, eventId, itemId, MAX_SESSION_METADATA_ENTRIES)
    }
    this.host.onInteractionPending({
      id: itemId,
      backend: 'harness',
      mode: 'agent',
      sessionId,
      status: 'waiting_question',
      ...(summary === undefined ? {} : { summary }),
    })
  }
}

function rosterSourceKey(parentSessionId: string, key: 'subagentCatalog' | 'agentTeam'): string {
  return `${parentSessionId}\0${key}`
}
