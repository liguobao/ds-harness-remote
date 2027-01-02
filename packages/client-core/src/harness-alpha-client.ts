import { HarnessQuestions } from './harness-questions.js'
import {
  RemoteGatewayError,
  RemoteTypertGateway,
  createRemoteId,
  type RemoteGatewayOptions,
  type RemoteGatewayResult,
  type RemoteGatewayStream,
} from './remote-gateway.js'
import type { RemoteClientCore } from './index.js'
import {
  compactPageBoundary,
  REMOTE_COMPACTION_CAPABILITY,
  REMOTE_SESSION_LIST_ARCHIVE_FILTER_CAPABILITY,
  REMOTE_SESSION_LIST_SCOPE_CAPABILITY,
  REMOTE_SESSION_LIST_PAGINATION_CAPABILITY,
  SESSION_LIST_CURSOR_MAX_LENGTH,
  SESSION_LIST_ROW_BUDGET,
  SESSION_LIST_SCOPE_BYTES,
  type SessionListScope,
  type ScopedSessionList,
  type SessionListArchivedFilter,
  type RemoteCompactionState,
  type RemoteCompactionStatusResult,
  type RemoteCompactionSubmitResult,
} from '@ds-harness-remote/protocol'

export interface HarnessAlphaHostInfo {
  clientVersion?: string
  harnessVersion?: string
  sessionFormat?: 3
  /** Capabilities negotiated by `probeRemoteHostFeatures`. */
  capabilities?: readonly string[]
}

/** Options for {@link HarnessAlphaClient.compactSession}. */
export interface RemoteCompactionRunOptions {
  /** Resume polling an operation submitted earlier instead of submitting again. */
  operationId?: string
  /** Idempotency key for a fresh submission; retries with the same id dedupe. */
  requestId?: string
  /** Host-side budget for the compaction task itself. */
  budgetMs?: number
  pollIntervalMs?: number
  signal?: AbortSignal
  onStatus?: (status: RemoteCompactionStatusResult) => void
}

/** Durable client-side record of one compaction attempt. */
export interface RemoteCompactionRecord {
  sessionId: string
  /** Idempotency key saved before submission so a lost response is recoverable. */
  requestId: string
  operationId?: string
  state: RemoteCompactionState
  updatedAt: number
}

/**
 * Persistence used by the product call path. Scope should identify the Host
 * (for example its device id) so records never cross Hosts.
 */
export interface RemoteCompactionStore {
  load(scope: string, sessionId: string): Promise<RemoteCompactionRecord | undefined>
  list(scope: string): Promise<RemoteCompactionRecord[]>
  save(scope: string, record: RemoteCompactionRecord): Promise<void>
  remove(scope: string, sessionId: string): Promise<void>
}

export interface RemoteCompactionPersistence {
  store: RemoteCompactionStore
  scope: string
}

/**
 * Result of a tracked compaction. `unconfirmed` means observation failed; it
 * is not a failure of the compaction and must not trigger a second run.
 */
export type RemoteCompactionOutcome =
  | { kind: 'settled'; status: RemoteCompactionStatusResult }
  | { kind: 'unconfirmed'; status?: RemoteCompactionStatusResult; message: string }

export interface HarnessClientFrame {
  rpcId: string
  payload: Record<string, unknown>
}

export interface HarnessModelSelection {
  provider: string
  model: string
  reasoningEffort?: string
}

export interface HarnessModelProviderGroup {
  id: string
  name: string
  models: Array<{
    id: string
    name: string
    description?: string
    reasoning?: {
      efforts: Array<{ id: string; name: string; description?: string }>
      defaultEffort?: string
    }
  }>
}

export interface HarnessSessionModels {
  current: HarnessModelSelection
  routable: boolean
  groups: HarnessModelProviderGroup[]
  failures: Array<{ id: string; name: string; message: string }>
}

export interface HarnessRemoteSession {
  sessionId: string
  updatedAt: number
  running: boolean
  blank: boolean
  title?: string
  parentSessionId?: string
  origin?: 'subagent' | 'side'
  cwd?: string
  agentPreset?: string
  projections?: {
    asOfSeq?: number
    values?: Record<string, unknown>
  }
}

export interface HarnessAgentPresetRow {
  id: string
  isDefault: boolean
  name?: string
  description?: string
  broken?: string
}

export interface HarnessAgentPresetRoster {
  presets: HarnessAgentPresetRow[]
}

export interface HarnessWorkspaceView {
  workspaceId: string
  path: string
  title: string
  sessionIds: string[]
  createdAt: string
  updatedAt: string
}

export interface HarnessWorkspaceList {
  items: HarnessWorkspaceView[]
  archivedSessionIds: string[]
  pinnedSessionIds?: string[]
}

export type ScheduleKind = 'after' | 'at' | 'every' | 'daily' | 'weekly' | 'cron'

export interface ScheduleDeliveryReceipt {
  scheduledAt: string
  deliveredAt: string
  messageId: string
}

export interface ScheduleDeliveryRecord extends ScheduleDeliveryReceipt {
  prompt?: string
}

export interface ScheduleCatalogEntry {
  id: string
  sessionId: string
  kind: ScheduleKind
  title: string
  prompt: string
  scheduledAt: string
  status: 'active' | 'inactive' | 'paused' | 'ended'
  updatedAt?: string
  afterSeconds?: number
  everySeconds?: number
  time?: string
  timeZone?: string
  weekdays?: number[]
  expression?: string
  lastDelivery?: ScheduleDeliveryReceipt
}

export interface ScheduleDeleteResult {
  id: string
  deleted?: boolean
  code?: string
}

export interface ScheduleCreateRequest {
  title: string
  prompt: string
  after_seconds?: number
  at?: string | { date: string; time: string; time_zone: string }
  every_seconds?: number
  daily?: { time: string; time_zone: string }
  weekly?: { time: string; time_zone: string; weekdays: number[] }
  cron?: { expression: string; time_zone: string }
}

export type ScheduleTimingChange =
  | { kind: 'at'; at: string | { date: string; time: string; time_zone: string } }
  | { kind: 'every'; every_seconds: number }
  | { kind: 'daily'; daily: { time: string; time_zone: string } }
  | { kind: 'weekly'; weekly: { time: string; time_zone: string; weekdays: number[] } }
  | { kind: 'cron'; cron: { expression: string; time_zone: string } }

export type ScheduleRecord =
  | { id: string; kind: 'after'; title: string; prompt: string; afterSeconds: number; scheduledAt: string }
  | { id: string; kind: 'at'; title: string; prompt: string; scheduledAt: string }
  | { id: string; kind: 'every'; title: string; prompt: string; everySeconds: number; scheduledAt: string }
  | { id: string; kind: 'daily'; title: string; prompt: string; time: string; timeZone: string; scheduledAt: string }
  | { id: string; kind: 'weekly'; title: string; prompt: string; time: string; timeZone: string; weekdays: number[]; scheduledAt: string }
  | { id: string; kind: 'cron'; title: string; prompt: string; expression: string; timeZone: string; scheduledAt: string }

export interface ScheduleUpdateRequest {
  sessionId: string
  id: string
  expected: ScheduleRecord
  change?: ScheduleTimingChange
  title?: string
  prompt?: string
}

export type ScheduleUpdateResult =
  | { id: string; updated: boolean; record: ScheduleRecord }
  | { id: string; updated: false; code: 'schedule_not_found' | 'schedule_ended' | 'schedule_conflict' }
  | { code: string; message: string }

export interface ScheduleDeliveryHistoryResult {
  id: string
  records?: ScheduleDeliveryRecord[]
  earlierRecordsUnavailable?: boolean
  earlierRecordsPruned?: boolean
  retention?: { days: number; records: number }
  code?: string
}

export interface HarnessPluginApplication {
  /** `applied`, `restart-required`, `overridden` or `cancelled`; failures throw. */
  application: string
}

export interface HarnessSettingsNamespace {
  ns: string
  /** Serialized Schemastery envelope. */
  schema: unknown
  value: unknown
  user?: unknown
  revision: number
}

export interface HarnessSettingsDescribe {
  writable: boolean
  namespaces: HarnessSettingsNamespace[]
}

export type HarnessSettingsPathOp =
  | { op: 'set'; path: string[]; value: unknown }
  | { op: 'unset'; path: string[] }

export interface HarnessDirectoryEntry {
  name: string
  path: string
  hidden: boolean
}

export interface HarnessDirectoryListing {
  canCreateDirectory?: boolean
  path: string
  home: string
  crumbs: HarnessDirectoryEntry[]
  entries: HarnessDirectoryEntry[]
  truncated: boolean
}

export interface HarnessHostDescriptor {
  version: string
  cwd: string
  provider?: string
  model?: string
  attachedSessions: number
  canOpenPath: boolean
}

export interface HarnessPromptImage {
  mediaType: string
  data: string
  name?: string
}

export interface HarnessQuestionAnswer {
  answers: Array<{ id: string; selected: string[]; custom?: string }>
}

export interface HarnessSessionEvent {
  type: string
  seq: number
  time: number
  data: Record<string, unknown>
  sourceEventSeqs?: number[]
  surfaceOp?: HarnessSurfaceOp
  ignorable?: true
}

export type HarnessSurfaceOp =
  | 'append'
  | { op: 'replace'; start: number; end: number }
  | { op: 'replace'; startSeq: number; endSeq: number }

export interface HarnessHistoryEntry {
  event: HarnessSessionEvent
  view?: { for: 'call' | 'result'; view: unknown }
}

export interface HarnessSessionHistoryPage {
  compactOldestSeq?: number
  events: HarnessHistoryEntry[]
  hasMore: boolean
  throughSeq?: number
}

type RemoteEventKind = 'approval/request' | 'user-questions/request'

interface PendingRemoteEvent {
  event: RemoteEventKind
  eventId: string
  sessionId: string
  frame: HarnessClientFrame
  timeout?: StreamHandle & { id: string; holding?: boolean }
  answering?: boolean
}

type StreamHandle = {
  controller: AbortController
  stream?: RemoteGatewayStream
  iterator?: AsyncIterator<unknown>
}

interface AssistantStreamState {
  attemptId: string
  startedAfterSeq: number
  turn: number
  step: number
  nextIndex: number
  gap?: { through: number }
}

type SessionFollowHandle = StreamHandle & {
  sessionId: string
  durableCursor: number
  transientInGap: number
  assistant?: AssistantStreamState
}

const LEGACY_AGENT_PRESET = 'code'
const LEGACY_AGENT_PRESET_TARGET = 'ptc'
const SESSION_LIST_COALESCE_WINDOW_MS = 5_000
const SESSION_LIST_SETTLED_REUSE_MS = 2_000

export class HarnessAlphaClient {
  readonly mode = 'remote' as const

  private readonly questions: HarnessQuestions
  private readonly gateway: RemoteTypertGateway
  private readonly sessionsCache = new Map<string, HarnessRemoteSession>()
  private readonly selectedModels = new Map<string, HarnessModelSelection>()
  private readonly followCursors = new Map<string, number>()
  private readonly pendingEvents = new Map<string, PendingRemoteEvent>()
  private events?: StreamHandle
  private control?: StreamHandle
  private sessionFollow?: SessionFollowHandle
  private followGeneration = 0
  private sessionListEpoch = 0
  private sessionListSeq = 0
  private readonly latestAppliedSessionListSeqByFilter = new Map<SessionListArchivedFilter, number>()
  private readonly settledSessionLists = new Map<SessionListArchivedFilter, {
    settledAt: number
    items: HarnessRemoteSession[]
  }>()
  private readonly pendingSessionLists = new Map<SessionListArchivedFilter, {
    epoch: number
    seq: number
    startedAt: number
    promise: Promise<HarnessRemoteSession[]>
  }>()
  private refreshAfterEventsRestart = false
  private eventClientId?: string
  private eventHostHome?: string
  private hasLoadedSessionList = false
  /** Local notification. The follow guard is for matching the active view only. */
  onStreamEnd?: (stream: 'events' | 'control' | 'follow', outcome: 'completed' | 'failed', code?: string,
    context?: { matchesFollow?: (sessionId: string) => boolean; retryable?: boolean }) => void
  /** A live follow can still deliver its durable result while a snapshot repair is pending. */
  onAssistantGap?: (sessionId: string, matches: (id: string) => boolean) => void

  constructor(
    core: RemoteClientCore,
    private readonly host: HarnessAlphaHostInfo = {},
    private readonly onFrame?: (frame: HarnessClientFrame) => void,
    private readonly compactionPersistence?: RemoteCompactionPersistence,
    /** Large detail projection owned by the active view, never by the catalog cache. */
    private readonly followOnlyProjection?: string,
  ) {
    this.gateway = new RemoteTypertGateway(core)
    this.questions = new HarnessQuestions(this.gateway, (id, outcome) => this.respondEvent(id, outcome), frame => this.emitFrame(frame))
  }

  start(only?: 'events' | 'control'): void {
    if (only !== 'control' && this.events === undefined) {
      const handle = { controller: new AbortController() }
      this.events = handle
      void this.pumpEvents(handle).catch(error => this.emitStreamFailure(handle, this.events, error))
    }
    if (only !== 'events' && this.control === undefined) {
      const handle = { controller: new AbortController() }
      this.control = handle
      void this.pumpControl(handle).catch(error => this.emitStreamFailure(handle, this.control, error))
    }
  }

  async close(notifyRemote = true): Promise<void> {
    this.invalidateSessionListInFlight()
    ++this.followGeneration
    this.followCursors.clear()
    this.questions.close(notifyRemote)
    const follow = this.sessionFollow
    const events = this.events
    const control = this.control
    this.sessionFollow = undefined
    this.events = undefined
    this.control = undefined
    const pending = [...this.pendingEvents.values()]
    this.pendingEvents.clear()
    await Promise.all([
      ...pending.map(event => this.closeHandle(event.timeout, notifyRemote)),
      this.closeHandle(follow, notifyRemote),
      this.closeHandle(events, notifyRemote),
      this.closeHandle(control, notifyRemote),
    ])
    this.sessionsCache.clear()
    this.latestAppliedSessionListSeqByFilter.clear()
    this.hasLoadedSessionList = false
    this.eventClientId = undefined
  }

  private invalidateSessionListInFlight(): void {
    this.sessionListEpoch += 1
    this.pendingSessionLists.clear()
    this.settledSessionLists.clear()
  }

  supportsSessionListArchiveFilter(): boolean {
    return this.host.capabilities?.includes(REMOTE_SESSION_LIST_ARCHIVE_FILTER_CAPABILITY) === true
  }

  supportsSessionListScope(): boolean {
    return this.supportsSessionListArchiveFilter()
      && this.host.capabilities?.includes(REMOTE_SESSION_LIST_SCOPE_CAPABILITY) === true
  }

  supportsSessionListPagination(): boolean {
    return this.supportsSessionListScope()
      && this.host.capabilities?.includes(REMOTE_SESSION_LIST_PAGINATION_CAPABILITY) === true
  }

  /** A partial view must never populate the global list or its short-lived reuse cache. */
  async scopedSessionList(
    scope: SessionListScope & { cursor?: string } = {},
    archivedFilter: SessionListArchivedFilter = 'active',
  ): Promise<ScopedSessionList<HarnessRemoteSession>> {
    if (!this.supportsSessionListScope()) {
      throw new RemoteGatewayError('FEATURE_NOT_SUPPORTED', 'Scoped session lists are unavailable on this Host.')
    }
    const { cursor, ...sessionListScope } = scope
    if ((cursor !== undefined || scope.limit !== undefined) && !this.supportsSessionListPagination()) {
      throw new RemoteGatewayError('FEATURE_NOT_SUPPORTED', 'Session list pagination is unavailable on this Host.')
    }
    if ((scope.limit !== undefined && (!Number.isInteger(scope.limit) || scope.limit < 1 || scope.limit > SESSION_LIST_ROW_BUDGET))
      || (cursor !== undefined && !isSessionListCursor(cursor))) {
      throw new RemoteGatewayError('INVALID_MESSAGE', 'Invalid session list page.')
    }
    const result = await this.callValue<unknown>('session/list', { _request: cursor === undefined ? {} : { cursor } }, undefined, {
      archivedFilter,
      sessionListScope,
      maxResponseBytes: SESSION_LIST_SCOPE_BYTES + 128, // Include the carrier envelope on transfer fallback.
    })
    if (!isRecord(result) || !Array.isArray(result.items) || result.items.length > SESSION_LIST_ROW_BUDGET
      || (scope.limit !== undefined && result.items.length > scope.limit)
      || typeof result.truncated !== 'boolean'
      || (result.nextCursor !== undefined && (!this.supportsSessionListPagination() || !result.truncated
        || !isSessionListCursor(result.nextCursor) || result.nextCursor === cursor))) {
      throw new RemoteGatewayError('INVALID_MESSAGE', 'Invalid scoped session list.')
    }
    const items = result.items.map(row => {
      const session = normalizeSession(row)
      if (session === undefined) throw new RemoteGatewayError('INVALID_MESSAGE', 'Invalid scoped session row.')
      return session
    })
    return { items, truncated: result.truncated, ...(result.nextCursor === undefined ? {} : { nextCursor: result.nextCursor }) }
  }

  async sessionList(options?: { archivedFilter?: SessionListArchivedFilter }): Promise<HarnessRemoteSession[]> {
    const wireArchivedFilter = this.supportsSessionListArchiveFilter()
      ? (options?.archivedFilter ?? 'active')
      : undefined
    const filterKey: SessionListArchivedFilter = wireArchivedFilter ?? 'active'
    const settled = this.settledSessionLists.get(filterKey)
    if (settled !== undefined && performance.now() - settled.settledAt < SESSION_LIST_SETTLED_REUSE_MS) {
      return [...settled.items]
    }
    const existing = this.pendingSessionLists.get(filterKey)
    if (existing !== undefined && (performance.now() - existing.startedAt) < SESSION_LIST_COALESCE_WINDOW_MS) {
      return [...await existing.promise]
    }
    const epoch = this.sessionListEpoch
    const seq = ++this.sessionListSeq
    const entry: {
      epoch: number
      seq: number
      startedAt: number
      promise: Promise<HarnessRemoteSession[]>
    } = {
      epoch,
      seq,
      startedAt: performance.now(),
      promise: Promise.resolve([]),
    }
    entry.promise = (async () => {
      const result = await this.callValue<{ items: HarnessRemoteSession[] }>(
        'session/list',
        { _request: {} },
        undefined,
        wireArchivedFilter === undefined ? undefined : { archivedFilter: wireArchivedFilter },
      )
      const items = Array.isArray(result.items)
        ? result.items.map(item => normalizeSession(item)).filter((item): item is HarnessRemoteSession => item !== undefined)
        : []
      const latestAppliedSeq = this.latestAppliedSessionListSeqByFilter.get(filterKey) ?? 0
      if (this.sessionListEpoch === epoch && seq >= latestAppliedSeq) {
        this.latestAppliedSessionListSeqByFilter.set(filterKey, seq)
        this.settledSessionLists.set(filterKey, { settledAt: performance.now(), items })
        this.hasLoadedSessionList = true
        for (const item of items) this.sessionsCache.set(item.sessionId, item)
      }
      return items
    })().finally(() => {
      if (this.pendingSessionLists.get(filterKey) === entry) {
        this.pendingSessionLists.delete(filterKey)
      }
    })
    void entry.promise.catch(() => undefined)
    this.pendingSessionLists.set(filterKey, entry)
    return [...await entry.promise]
  }

  async sessionCreate(workspaceId?: string, cwd?: string): Promise<{ sessionId: string }> {
    const normalizedWorkspaceId = workspaceId?.trim() ?? ''
    const normalizedCwd = cwd?.trim() ?? ''
    if (normalizedWorkspaceId.length === 0 && normalizedCwd.length === 0) {
      throw new RemoteGatewayError('INVALID_MESSAGE', 'A workspaceId or explicit workspace cwd is required to create a session.')
    }
    this.invalidateSessionListInFlight()
    const result = await this.callValue<{ sessionId: string }>('session/create', {
      request: normalizedWorkspaceId.length > 0
        ? { workspaceId: normalizedWorkspaceId }
        : { cwd: cwd! },
    })
    if (typeof result.sessionId !== 'string') {
      throw new RemoteGatewayError('INVALID_MESSAGE', 'The Host returned an invalid session creation result.')
    }
    return result
  }

  async messageFeedbackList(sessionId: string): Promise<Array<{ messageId: string; rating: 'positive' | 'negative'; version: string }>> {
    const result = await this.callValue<{ items: Array<{ messageId: string; rating: 'positive' | 'negative'; version: string }> }>('messageFeedback/list', { request: { sessionId } })
    if (!Array.isArray(result?.items) || result.items.some(item => typeof item?.messageId !== 'string' || typeof item.version !== 'string' || (item.rating !== 'positive' && item.rating !== 'negative'))) throw new RemoteGatewayError('INVALID_MESSAGE', 'Invalid feedback list.')
    return result.items
  }

  async messageFeedbackPut(sessionId: string, messageId: string, rating: 'positive' | 'negative'): Promise<{ messageId: string; rating: 'positive' | 'negative'; version: string }> {
    type Feedback = { messageId: string; rating: 'positive' | 'negative'; version: string }
    const list = () => this.messageFeedbackList(sessionId)
    const previous = (await list()).find(item => item.messageId === messageId)
    const result = await this.callValue<Feedback>('messageFeedback/put', { request: { sessionId, messageId, rating, ifVersion: previous?.version ?? null } })
    const saved = (await list()).find(item => item.messageId === messageId)
    if (saved?.rating !== rating || typeof saved.version !== 'string' || saved.version !== result?.version) throw new RemoteGatewayError('INVALID_MESSAGE', 'Message feedback could not be verified.')
    return saved
  }

  async sessionFork(sessionId: string, atSeq?: number): Promise<{ sessionId: string }> {
    if (atSeq !== undefined && (!Number.isSafeInteger(atSeq) || atSeq < 0)) throw new RemoteGatewayError('INVALID_MESSAGE', 'Invalid fork boundary.')
    this.invalidateSessionListInFlight()
    const request = atSeq === undefined ? { sessionId } : { sessionId, atSeq }
    const result = await this.callValue<{ sessionId: string }>('session/fork', { request })
    if (typeof result?.sessionId !== 'string' || result.sessionId.length === 0) throw new RemoteGatewayError('INVALID_MESSAGE', 'Invalid fork result.')
    return result
  }

  async sessionModels(sessionId: string): Promise<HarnessSessionModels> {
    const catalog = await this.callValue<{
      default: HarnessModelSelection
      routableProviders?: string[]
      groups: HarnessModelProviderGroup[]
      failures?: Array<{ id: string; name: string; message: string }>
    }>('session/modelCatalog', {})
    if (typeof catalog.default?.provider !== 'string' || typeof catalog.default?.model !== 'string' || !Array.isArray(catalog.groups)) {
      throw new RemoteGatewayError('INVALID_MESSAGE', 'The Host returned an invalid model catalog.')
    }
    const projected = modelSelectionFromSession(this.sessionsCache.get(sessionId))
    const current = this.selectedModels.get(sessionId) ?? projected ?? catalog.default
    const routable = Array.isArray(catalog.routableProviders)
      ? catalog.routableProviders.includes(current.provider)
      : catalog.groups.length > 0
    return {
      current,
      routable,
      groups: catalog.groups,
      failures: Array.isArray(catalog.failures) ? catalog.failures : [],
    }
  }

  async sessionSelectModel(sessionId: string, selection: HarnessModelSelection): Promise<HarnessModelSelection> {
    this.invalidateSessionListInFlight()
    const result = await this.callValue<{ selected: HarnessModelSelection }>('session/selectModel', {
      request: {
        sessionId,
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
      },
    })
    if (typeof result.selected?.provider !== 'string' || typeof result.selected?.model !== 'string') {
      throw new RemoteGatewayError('INVALID_MESSAGE', 'The Host returned an invalid model selection.')
    }
    this.selectedModels.set(sessionId, result.selected)
    return result.selected
  }

  async sessionExecuteCommand(sessionId: string, line: string): Promise<{ kind: 'success' | 'error'; text?: string }> {
    this.invalidateSessionListInFlight()
    // `/compact` inside the official UI is a blocking command by design, but the
    // underlying summarization can outlive any single RPC deadline. When the
    // Host advertises the async contract, run it as a tracked Host operation so
    // only the short submit/status calls cross the wire.
    if (this.supportsAsyncCompaction && line.trim() === '/compact') {
      if (this.compactionPersistence !== undefined) {
        const outcome = await this.compactSessionTracked(sessionId)
        if (outcome.kind === 'unconfirmed') return { kind: 'error', text: outcome.message }
        const status = outcome.status
        return status.state === 'succeeded'
          ? { kind: 'success', ...(status.message === undefined ? {} : { text: status.message }) }
          : { kind: 'error', text: status.message ?? `Compaction ${status.state}.` }
      }
      const status = await this.compactSession(sessionId)
      if (status.state === 'succeeded') {
        return { kind: 'success', ...(status.message === undefined ? {} : { text: status.message }) }
      }
      return { kind: 'error', text: status.message ?? `Compaction ${status.state}.` }
    }
    const execution = await this.callValue<{ result: { kind: 'success' | 'error'; text?: string } } | undefined>('commands/execute', {
      agentId: sessionId, line, ...(this.host.sessionFormat === 3 ? { submittedAttachments: [] } : { images: [] }),
    })
    if (execution === undefined) throw new RemoteGatewayError('UNSUPPORTED', 'Unknown or unavailable Host command.')
    if (execution.result?.kind !== 'success' && execution.result?.kind !== 'error') throw new RemoteGatewayError('INVALID_MESSAGE', 'Invalid command result.')
    return execution.result
  }

  /** True when the Host advertises the Remote-owned asynchronous compaction contract. */
  get supportsAsyncCompaction(): boolean {
    return this.host.capabilities?.includes(REMOTE_COMPACTION_CAPABILITY) === true
  }

  /** Submit `/compact` without holding one RPC open for the whole run. */
  async submitCompaction(
    sessionId: string,
    options: { requestId?: string; budgetMs?: number; signal?: AbortSignal } = {},
  ): Promise<RemoteCompactionSubmitResult> {
    this.invalidateSessionListInFlight()
    return await this.gateway.submitCompaction({
      sessionId,
      requestId: options.requestId ?? createRemoteId(),
      ...(options.budgetMs === undefined ? {} : { budgetMs: options.budgetMs }),
    }, options.signal)
  }

  async compactionStatus(
    sessionId: string,
    operationId: string,
    signal?: AbortSignal,
  ): Promise<RemoteCompactionStatusResult> {
    return await this.gateway.compactionStatus({ sessionId, operationId }, signal)
  }

  async cancelCompaction(
    sessionId: string,
    operationId: string,
    signal?: AbortSignal,
  ): Promise<RemoteCompactionStatusResult> {
    this.invalidateSessionListInFlight()
    return await this.gateway.cancelCompaction({ sessionId, operationId }, signal)
  }

  /**
   * Submit (or resume) one compaction and poll until it settles.
   *
   * Polling is observation only. Closing this client, a page or a connection
   * does not abort the Host run: resume by passing the operation id again.
   */
  async compactSession(
    sessionId: string,
    options: RemoteCompactionRunOptions = {},
  ): Promise<RemoteCompactionStatusResult> {
    let operationId = options.operationId
    if (operationId === undefined) {
      const submitted = await this.submitCompactionWithRetry(
        sessionId,
        options.requestId ?? createRemoteId(),
        options,
      )
      operationId = submitted.operationId
      options.onStatus?.({ operationId, sessionId, state: submitted.state })
    }
    return await this.pollCompaction(sessionId, operationId, options)
  }

  /**
   * Product-facing tracked compaction.
   *
   * The requestId is persisted before submission and the operationId as soon as
   * the Host answers, so a lost submit response or a reconnect can query the
   * same Host operation instead of starting a second compaction. Observation
   * failures return `unconfirmed`, never a failure.
   */
  async compactSessionTracked(
    sessionId: string,
    options: RemoteCompactionRunOptions = {},
  ): Promise<RemoteCompactionOutcome> {
    const persistence = this.compactionPersistence
    if (persistence === undefined) {
      return { kind: 'settled', status: await this.compactSession(sessionId, options) }
    }
    const { store, scope } = persistence
    let record = await safeLoad(store, scope, sessionId)
    if (record === undefined) {
      record = {
        sessionId,
        requestId: options.requestId ?? createRemoteId(),
        state: 'accepted',
        updatedAt: Date.now(),
      }
      await safeSave(store, scope, record)
    }
    let operationId = record.operationId
    try {
      if (operationId === undefined) {
        // Only recover an in-flight submission. An old record without an
        // operation id may be from before a Host restart (whose dedupe ledger
        // is gone); replaying it would start a new compaction.
        if (record.state !== 'accepted' || Date.now() - record.updatedAt > SUBMIT_RECOVERY_MS) {
          await safeRemove(store, scope, sessionId)
          return {
            kind: 'unconfirmed',
            message: '上一次压缩提交的结果未知；为避免重复执行，请先确认会话状态。',
          }
        }
        const submitted = await this.submitCompactionWithRetry(sessionId, record.requestId, options)
        operationId = submitted.operationId
        record = { ...record, operationId, state: submitted.state, updatedAt: Date.now() }
        await safeSave(store, scope, record)
        options.onStatus?.({ operationId, sessionId, state: submitted.state })
      }
      const boundOperationId = operationId
      const status = await this.pollCompaction(sessionId, boundOperationId, {
        ...options,
        onStatus: next => {
          record = { ...record!, operationId: boundOperationId, state: next.state, updatedAt: Date.now() }
          void safeSave(store, scope, record)
          options.onStatus?.(next)
        },
      })
      record = { ...record, operationId: boundOperationId, state: status.state, updatedAt: Date.now() }
      await safeSave(store, scope, record)
      if (isTerminalCompactionState(status.state)) {
        await safeRemove(store, scope, sessionId)
        return { kind: 'settled', status }
      }
      return { kind: 'unconfirmed', status, message: '压缩仍在收尾，暂时无法确认最终状态。' }
    } catch (error) {
      if (isAbortError(error) || options.signal?.aborted === true) throw error
      if (isPermanentCompactionError(error)) {
        await safeRemove(store, scope, sessionId)
        throw error
      }
      return {
        kind: 'unconfirmed',
        ...(record.operationId === undefined ? {} : { status: statusFromRecord(record) }),
        message: '暂时无法确认压缩状态；重连后会查询同一操作，不会重复发起压缩。',
      }
    }
  }

  /**
   * Ask the Host to cancel the tracked compaction for one Session. Returns
   * undefined when no persisted operation exists (for example a legacy Host or
   * a command that was never tracked).
   */
  async cancelTrackedCompaction(sessionId: string): Promise<RemoteCompactionStatusResult | undefined> {
    const persistence = this.compactionPersistence
    if (persistence === undefined) return undefined
    const record = await safeLoad(persistence.store, persistence.scope, sessionId)
    if (record?.operationId === undefined) return undefined
    this.invalidateSessionListInFlight()
    const status = await this.gateway.cancelCompaction({ sessionId, operationId: record.operationId })
    await safeSave(persistence.store, persistence.scope, {
      ...record,
      state: status.state,
      updatedAt: Date.now(),
    })
    if (isTerminalCompactionState(status.state)) {
      await safeRemove(persistence.store, persistence.scope, sessionId)
    }
    return status
  }

  /** Query every persisted attempt for this Host scope, usually after reconnect. */
  async resumeCompactions(options: {
    signal?: AbortSignal
    onOutcome?: (sessionId: string, outcome: RemoteCompactionOutcome) => void
  } = {}): Promise<Array<{ sessionId: string; outcome: RemoteCompactionOutcome }>> {
    const persistence = this.compactionPersistence
    if (persistence === undefined) return []
    let records: RemoteCompactionRecord[] = []
    try {
      records = await persistence.store.list(persistence.scope)
    } catch {
      return []
    }
    const results: Array<{ sessionId: string; outcome: RemoteCompactionOutcome }> = []
    for (const record of records) {
      try {
        const outcome = await this.compactSessionTracked(record.sessionId, { signal: options.signal })
        results.push({ sessionId: record.sessionId, outcome })
        options.onOutcome?.(record.sessionId, outcome)
      } catch {
        // A resume must never take the connection down; the record stays for
        // the next reconnect.
      }
    }
    return results
  }

  private async submitCompactionWithRetry(
    sessionId: string,
    requestId: string,
    options: RemoteCompactionRunOptions,
  ): Promise<RemoteCompactionSubmitResult> {
    this.invalidateSessionListInFlight()
    let failures = 0
    for (;;) {
      try {
        return await this.gateway.submitCompaction({
          sessionId,
          requestId,
          ...(options.budgetMs === undefined ? {} : { budgetMs: options.budgetMs }),
        }, options.signal)
      } catch (error) {
        if (isAbortError(error) || options.signal?.aborted === true || isPermanentCompactionError(error)) throw error
        failures += 1
        if (failures >= COMPACTION_POLL_RETRIES) throw error
        await waitFor(500 * failures, options.signal)
      }
    }
  }

  private async pollCompaction(
    sessionId: string,
    operationId: string,
    options: RemoteCompactionRunOptions,
  ): Promise<RemoteCompactionStatusResult> {
    const signal = options.signal
    const interval = options.pollIntervalMs ?? COMPACTION_POLL_INTERVAL_MS
    let consecutiveFailures = 0
    for (;;) {
      throwIfAborted(signal)
      let status: RemoteCompactionStatusResult
      try {
        status = await this.gateway.compactionStatus({ sessionId, operationId }, signal)
        consecutiveFailures = 0
      } catch (error) {
        if (isAbortError(error) || signal?.aborted === true) throw error
        consecutiveFailures += 1
        // A lost poll is not a lost operation: back off and ask again, but do
        // not retry a permanent rejection (wrong owner, unknown method, ...).
        if (isTerminalCompactionError(error) || consecutiveFailures >= COMPACTION_POLL_RETRIES) throw error
        await waitFor(interval * consecutiveFailures, signal)
        continue
      }
      options.onStatus?.(status)
      if (isTerminalCompactionState(status.state)) return status
      await waitFor(interval, signal)
    }
  }

  async sessionSelectPermission(sessionId: string, preset: string): Promise<void> {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(preset)) {
      throw new RemoteGatewayError('INVALID_MESSAGE', 'Harness returned an invalid permission preset.')
    }
    this.invalidateSessionListInFlight()
    const result = await this.sessionExecuteCommand(sessionId, `/permission ${preset}`)
    if (result.kind === 'error') {
      throw new RemoteGatewayError('COMMAND_FAILED', result.text ?? 'The Host rejected the permission preset.')
    }
  }

  /** Read the Host's agent-preset (mode) roster for the mode picker. */
  async agentPresetList(): Promise<HarnessAgentPresetRoster> {
    const result = await this.callValue<{ presets?: unknown }>('agentPresets/list', {})
    const rows = Array.isArray(result.presets) ? result.presets : []
    return {
      presets: rows.flatMap(row => {
        if (!isRecord(row) || typeof row.id !== 'string' || row.id.length === 0) return []
        return [{
          id: row.id,
          isDefault: row.isDefault === true,
          ...(typeof row.name === 'string' ? { name: row.name } : {}),
          ...(typeof row.description === 'string' ? { description: row.description } : {}),
          ...(typeof row.broken === 'string' ? { broken: row.broken } : {}),
        }]
      }),
    }
  }

  /** Select the agent preset (mode) of a session that has not started its first turn. */
  async agentPresetSelect(sessionId: string, agentPreset: string): Promise<string> {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(agentPreset)) {
      throw new RemoteGatewayError('INVALID_MESSAGE', 'Harness returned an invalid agent preset.')
    }
    this.invalidateSessionListInFlight()
    const committed = await this.callValue<unknown>('agentPresets/select', { agentId: sessionId, agentPreset })
    return typeof committed === 'string' && committed.length > 0 ? committed : agentPreset
  }

  /** Enable or disable agent team collaboration for a native Harness session. */
  async agentTeamSetEnabled(sessionId: string, enabled: boolean): Promise<void> {
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0 || typeof enabled !== 'boolean') {
      throw new RemoteGatewayError('INVALID_MESSAGE', 'Invalid agent team toggle parameters.')
    }
    this.invalidateSessionListInFlight()
    await this.callValue<void>('agentTeams/setEnabled', { agentId: sessionId, enabled })
  }

  /**
   * Official SessionAddress: a subagent session must be addressed through its
   * durable parent (`{ kind: 'subagent', parentSessionId, childSessionId }`);
   * the plain session form is rejected with `session/agent-busy`.
   */
  private sessionAddress(sessionId: string, parentSessionId?: string) {
    return parentSessionId === undefined
      ? { kind: 'session' as const, sessionId }
      : { kind: 'subagent' as const, parentSessionId, childSessionId: sessionId, mode: 'unknown' as const }
  }

  async searchSessionBodies(query: string, signal?: AbortSignal): Promise<{
    items: Array<{ sessionId: string; snippet: string }>
    hasMore: boolean
  }> {
    const value = await this.callValue<unknown>('session/search', { request: { query } }, signal)
    if (!isRecord(value) || !Array.isArray(value.items)) {
      throw new RemoteGatewayError('INVALID_MESSAGE', 'The Host returned an invalid search response.')
    }
    const items = value.items.flatMap((item: unknown) => {
      if (!isRecord(item)) return []
      const session = isRecord(item.session) ? item.session : undefined
      const sessionId = item.sessionId ?? item.id ?? session?.sessionId ?? session?.id
      if (typeof sessionId !== 'string' || !sessionId.trim()) return []
      return [{ sessionId, snippet: typeof item.snippet === 'string' ? item.snippet : '' }]
    })
    return { items, hasMore: value.hasMore === true }
  }

  async sessionHistory(sessionId: string, beforeSeq?: number, maxMessages = 60, parentSessionId?: string): Promise<HarnessSessionHistoryPage> {
    if (beforeSeq !== undefined) {
      const throughSeq = this.followCursors.get(sessionId) ?? beforeSeq
      const page = await this.callValue<{ records: unknown[]; hasMore: boolean; compactOldestSeq?: number }>('session/page', {
        request: {
          address: this.sessionAddress(sessionId, parentSessionId),
          throughSeq,
          beforeSeq,
          maxMessages,
        },
      })
      const events = historyEntriesFromRecords(Array.isArray(page.records) ? page.records : [])
      return {
        events,
        ...compactPageBoundary(page.compactOldestSeq, beforeSeq, events),
        hasMore: page.hasMore === true,
        throughSeq,
      }
    }

    const generation = ++this.followGeneration
    await this.closeSessionFollow()
    if (generation !== this.followGeneration) throw new RemoteGatewayError('CANCELLED', 'The session follow was superseded.')
    const handle: SessionFollowHandle = {
      sessionId,
      controller: new AbortController(),
      durableCursor: -1,
      transientInGap: 0,
    }
    this.sessionFollow = handle
    const opened = this.gateway.open('session/follow', {
      args: {
        request: {
          address: this.sessionAddress(sessionId, parentSessionId),
          maxMessages,
          ...(this.host.sessionFormat === 3 ? { assistantStream: true as const } : {}),
        },
      },
    }, handle.controller.signal)
    const source = await this.boundedFollow(opened, handle)
    handle.stream = source
    if (this.sessionFollow !== handle || handle.controller.signal.aborted) {
      await this.closeHandle(handle, false)
      throw new RemoteGatewayError('CANCELLED', 'The session follow was superseded.')
    }
    const iterator = source[Symbol.asyncIterator]()
    handle.iterator = iterator
    // The snapshot can legitimately be slow (a 4 MiB first frame over a weak
    // link): bound it on a separate, generous budget rather than the open RPC's.
    const first = await this.boundedFollow(iterator.next(), handle, 60_000)
    if (this.sessionFollow !== handle || handle.controller.signal.aborted) {
      throw new RemoteGatewayError('CANCELLED', 'The session follow was superseded.')
    }
    if (first.done || !isRecord(first.value) || first.value.type !== 'snapshot') {
      await this.closeSessionFollow()
      throw new RemoteGatewayError('INVALID_MESSAGE', 'The Host returned an invalid session follow snapshot.')
    }
    const snapshot = first.value
    const cursor = typeof snapshot.cursor === 'number' ? snapshot.cursor : undefined
    const events = historyEntriesFromRecords(Array.isArray(snapshot.records) ? snapshot.records : [])
    let boundary: ReturnType<typeof compactPageBoundary>
    try {
      boundary = compactPageBoundary(snapshot.compactOldestSeq, undefined, events)
    } catch {
      await this.closeSessionFollow()
      throw new RemoteGatewayError('INVALID_MESSAGE', 'The Host returned an invalid history boundary.')
    }
    if (cursor !== undefined) this.followCursors.set(sessionId, cursor)
    else this.followCursors.delete(sessionId)
    handle.durableCursor = cursor ?? -1
    handle.transientInGap = 0
    if (this.host.sessionFormat === 3) {
      handle.assistant = assistantStreamBaseline(snapshot.assistantStream)
      if (handle.assistant !== undefined && handle.assistant.nextIndex >= 0
        && isRecord(snapshot.assistantStream) && isRecord(snapshot.assistantStream.activeAttempt)
        && Array.isArray(snapshot.assistantStream.activeAttempt.stream)) {
        const attempt = handle.assistant
        const chunks = expandAssistantStreamRecords(snapshot.assistantStream.activeAttempt.stream)
        for (const member of chunks.slice(0, attempt.nextIndex)) {
          handle.transientInGap += 1
          events.push({
            event: {
              type: 'assistant/chunk',
              seq: nextTransientSeq(handle, attempt),
              time: member.time,
              data: { turn: attempt.turn, step: attempt.step, chunk: member.chunk },
            },
          })
        }
      }
    }
    this.applyProjectionBaseline(sessionId, snapshot.projections)
    this.republishPendingSessionInteractions(sessionId, isRecord(snapshot.projections) && isRecord(snapshot.projections.values) && snapshot.projections.values.userQuestions !== undefined)
    void this.pumpSessionFollow(handle, iterator).catch(error => this.emitStreamFailure(handle, this.sessionFollow, error))
    return {
      events,
      ...boundary,
      hasMore: snapshot.hasMore === true,
      ...(cursor === undefined ? {} : { throughSeq: cursor }),
    }
  }

  /**
   * Read another session's recent history without closing or displacing the
   * currently followed session stream.
   */
  async sessionReadOnlyHistory(sessionId: string, maxMessages = 60, parentSessionId?: string): Promise<HarnessSessionHistoryPage> {
    const address = this.sessionAddress(sessionId, parentSessionId)
    let pageFallback: HarnessSessionHistoryPage | undefined
    try {
      const page = await this.callValue<ReadOnlyHistoryEnvelope | unknown[]>('session/page', {
        request: { address, maxMessages },
      })
      const converted = readOnlyHistoryPageFromEnvelope(page, maxMessages, true)
      if (converted !== undefined) {
        if (converted.page.events.length > 0 || converted.usedRecords) return converted.page
        pageFallback = converted.page
      }
    } catch (error) {
      if (!isReadOnlyHistoryFallbackError(error)) throw error
    }

    try {
      const eventsPayload = await this.callValue<ReadOnlyHistoryEnvelope | unknown[]>('session/events', {
        request: { address },
      })
      const converted = readOnlyHistoryPageFromEnvelope(eventsPayload, maxMessages)
      return converted?.page ?? pageFallback ?? { events: [], hasMore: false }
    } catch (error) {
      if (pageFallback !== undefined && isReadOnlyHistoryFallbackError(error)) return pageFallback
      throw error
    }
  }

  /** Stage exact file bytes in the receiving Session; only its receipt may be submitted. */
  async sessionUploadFile(sessionId: string, data: string, name?: string): Promise<{ receiptId: string; file: unknown }> {
    return this.callValue('fileUploads/upload', { agentId: sessionId, request: { data, ...(name === undefined ? {} : { name }) } })
  }

  async sessionPrompt(
    sessionId: string,
    text: string,
    requestId = createRemoteId(),
    images: HarnessPromptImage[] = [],
    files: { receiptId: string }[] = [],
    mode: 'queue' | 'steer' = 'queue',
  ): Promise<void> {
    this.invalidateSessionListInFlight()
    const timeZone = clientTimeZone()
    const content = [
      ...files.map(file => ({ type: 'file' as const, receiptId: file.receiptId })),
      ...(text.length === 0 ? [] : [{ type: 'text' as const, text }]),
      ...images.map(image => ({
        type: 'image' as const,
        mediaType: image.mediaType,
        data: image.data,
        ...(image.name === undefined ? {} : { name: image.name }),
      })),
    ]
    await this.callValue('session/prompt', {
      request: {
        requestId,
        sessionId,
        mode,
        content,
        ...(timeZone === undefined ? {} : { clientTimeZone: timeZone }),
      },
    })
  }

  async sessionCancel(sessionId: string): Promise<void> {
    this.invalidateSessionListInFlight()
    const result = await this.callValue<{ accepted: true }>('session/cancel', { request: { sessionId } })
    if (result.accepted !== true) throw new RemoteGatewayError('INVALID_MESSAGE', 'The Host did not accept the stop request.')
  }

  async sessionAttachment(
    sessionId: string,
    attachment: string | Record<string, unknown>,
  ): Promise<{ attachment: unknown; data: string }> {
    const reference = typeof attachment === 'string' ? undefined : attachment
    const attachmentId = typeof attachment === 'string'
      ? attachment
      : typeof attachment.attachmentId === 'string' ? attachment.attachmentId : undefined
    const result = await this.callValue<{ attachment?: unknown; data?: string; mediaType?: string }>('session/attachment', {
      request: {
        sessionId,
        ...(attachmentId === undefined ? {} : { attachmentId }),
        ...(reference === undefined ? {} : { attachment: reference }),
      },
    })
    return {
      attachment: result.attachment ?? reference ?? { mediaType: result.mediaType },
      data: result.data ?? '',
    }
  }

  /** Apply one operation to a still-pending queue occurrence (official QueueAction subset). */
  async sessionUpdateQueue(sessionId: string, itemId: string, action: { kind: 'remove' | 'steer' }): Promise<void> {
    const result = await this.callValue<{ accepted: true }>('session/updateQueue', { request: { sessionId, itemId, action } })
    if (result.accepted !== true) throw new RemoteGatewayError('INVALID_MESSAGE', 'The Host did not accept the queue update.')
  }

  async hostDescribe(): Promise<HarnessHostDescriptor> {
    if (this.sessionsCache.size === 0) await this.sessionList().catch(() => [])
    const canOpenPath = await this.callValue<boolean>('session/canOpenWorkspacePath', {}).catch(() => false)
    return {
      version: this.host.harnessVersion ?? this.host.clientVersion ?? 'v0.1.2-rc.1',
      cwd: this.eventHostHome ?? '',
      attachedSessions: this.sessionsCache.size,
      canOpenPath,
    }
  }

  async hostListDirectory(path?: string): Promise<HarnessDirectoryListing> {
    const result = await this.callValue<HarnessDirectoryListing>('directoryPicker/list', path === undefined ? {} : { path })
    if (typeof result.path !== 'string' || !Array.isArray(result.entries)) {
      throw new RemoteGatewayError('INVALID_MESSAGE', 'The Host returned an invalid directory listing.')
    }
    return result
  }

  async hostCreateDirectory(path: string, name: string): Promise<string> {
    const value = await this.callValue<unknown>('directoryPicker/createDirectory', { path, name })
    if (typeof value !== 'string' || !value) throw new RemoteGatewayError('INVALID_MESSAGE', 'Invalid directory creation response.')
    return value
  }

  async workspaceList(): Promise<HarnessWorkspaceList> {
    const source = await this.gateway.open('workspace/follow', { args: {} })
    const iterator = source[Symbol.asyncIterator]()
    try {
      const first = await iterator.next()
      if (first.done || !isRecord(first.value) || first.value.type !== 'baseline' || !isRecord(first.value.value)) {
        throw new RemoteGatewayError('INVALID_MESSAGE', 'The Host returned an invalid workspace baseline.')
      }
      return normalizeWorkspaceList(first.value.value)
    } finally {
      await iterator.return?.()
    }
  }

  async workspaceCreate(path: string): Promise<{ workspace: HarnessWorkspaceView; created: boolean }> {
    this.invalidateSessionListInFlight()
    const result = await this.callValue<{ workspace: HarnessWorkspaceView; created: boolean }>('workspace/create', { request: { path } })
    if (typeof result.workspace?.workspaceId !== 'string') {
      throw new RemoteGatewayError('INVALID_MESSAGE', 'The Host returned an invalid workspace.')
    }
    return result
  }

  async workspaceRename(workspaceId: string, title: string): Promise<HarnessWorkspaceView> {
    this.invalidateSessionListInFlight()
    const result = await this.callValue<{ workspace: HarnessWorkspaceView }>('workspace/rename', { request: { workspaceId, title } })
    if (typeof result.workspace?.workspaceId !== 'string') {
      throw new RemoteGatewayError('INVALID_MESSAGE', 'The Host returned an invalid workspace.')
    }
    return result.workspace
  }

  async workspaceDelete(workspaceId: string): Promise<void> {
    this.invalidateSessionListInFlight()
    await this.callValue('workspace/delete', { request: { workspaceId } })
  }

  async workspaceArchiveSession(sessionId: string, options?: { stopActivity?: boolean }): Promise<string[]> {
    this.invalidateSessionListInFlight()
    const request: { sessionId: string; stopActivity?: boolean } = {
      sessionId,
      stopActivity: options?.stopActivity ?? true,
    }
    const result = await this.callValue<{ archivedSessionIds: string[] }>('workspace/archiveSession', { request })
    return Array.isArray(result.archivedSessionIds) ? result.archivedSessionIds : []
  }

  async workspaceUnarchiveSession(sessionId: string): Promise<string[]> {
    this.invalidateSessionListInFlight()
    const result = await this.callValue<{ archivedSessionIds: string[] }>('workspace/unarchiveSession', { request: { sessionId } })
    return Array.isArray(result.archivedSessionIds) ? result.archivedSessionIds : []
  }

  async workspacePinSession(sessionId: string): Promise<string[]> {
    this.invalidateSessionListInFlight()
    const result = await this.callValue<{ pinnedSessionIds: string[] }>('workspace/pinSession', { request: { sessionId } })
    return Array.isArray(result.pinnedSessionIds) ? result.pinnedSessionIds : []
  }

  async workspaceUnpinSession(sessionId: string): Promise<string[]> {
    this.invalidateSessionListInFlight()
    const result = await this.callValue<{ pinnedSessionIds: string[] }>('workspace/unpinSession', { request: { sessionId } })
    return Array.isArray(result.pinnedSessionIds) ? result.pinnedSessionIds : []
  }

  async sessionRename(sessionId: string, title: string): Promise<{ title: string; seq: number }> {
    this.invalidateSessionListInFlight()
    return this.callValue<{ title: string; seq: number }>('session/rename', { request: { sessionId, title } })
  }

  async workspaceInsertBefore(workspaceId: string, beforeWorkspaceId?: string): Promise<string[]> {
    const result = await this.callValue<{ workspaceIds: string[] }>('workspace/insertBefore', {
      request: {
        workspaceId,
        ...(beforeWorkspaceId === undefined ? {} : { beforeWorkspaceId }),
      },
    })
    return Array.isArray(result.workspaceIds) ? result.workspaceIds : []
  }

  async scheduleCatalog(): Promise<ScheduleCatalogEntry[]> {
    const result = await this.callValue<ScheduleCatalogEntry[] | { items: ScheduleCatalogEntry[] }>('schedule/catalog', {})
    const list = Array.isArray(result)
      ? result
      : result && Array.isArray((result as { items?: ScheduleCatalogEntry[] }).items)
        ? (result as { items: ScheduleCatalogEntry[] }).items
        : null
    if (list === null) {
      throw new RemoteGatewayError('INVALID_MESSAGE', 'The Host returned an invalid schedule catalog payload.')
    }
    return list.map(entry => {
      if (typeof entry.sessionId === 'string' && entry.sessionId.length > 0) return entry
      const target = (entry as unknown as Record<string, unknown>).target
      if (target && typeof target === 'object' && !Array.isArray(target)) {
        const targetObj = target as Record<string, unknown>
        if (targetObj.kind === 'session' && typeof targetObj.sessionId === 'string' && targetObj.sessionId.length > 0) {
          return { ...entry, sessionId: targetObj.sessionId }
        }
      }
      return entry
    })
  }

  async scheduleCreate(sessionId: string, request: ScheduleCreateRequest): Promise<ScheduleRecord> {
    return this.callValue<ScheduleRecord>('schedule/create', {
      request: { sessionId, ...request },
    })
  }

  async scheduleUpdate(request: ScheduleUpdateRequest): Promise<ScheduleUpdateResult> {
    return this.callValue<ScheduleUpdateResult>('schedule/update', {
      request,
    })
  }

  async scheduleSetActive(id: string, active: boolean, expectedUpdatedAt: string | null): Promise<ScheduleCatalogEntry | undefined> {
    const result = await this.callValue<ScheduleCatalogEntry | { id: string; code: string }>('schedule/edit', {
      request: { id, action: 'update', patch: { active }, expectedUpdatedAt },
    })
    if (typeof result !== 'object' || result === null || 'code' in result
      || result.id !== id || result.status !== (active ? 'active' : 'paused')) {
      return undefined
    }
    return result
  }

  async scheduleDelete(sessionId: string, id: string): Promise<ScheduleDeleteResult> {
    return this.callValue<ScheduleDeleteResult>('schedule/delete', { request: { sessionId, id } })
  }

  async scheduleHistory(sessionId: string, id: string, limit = 20, before?: string): Promise<ScheduleDeliveryHistoryResult> {
    return this.callValue<ScheduleDeliveryHistoryResult>('schedule/history', {
      request: { sessionId, id, limit, ...(before ? { before } : {}) },
    })
  }

  /** Official plugin inventory; the Host hides its own Remote transport rows. */
  async pluginListBundles(): Promise<unknown[]> {
    const result = await this.callValue<unknown>('pluginManager/listBundles', {})
    if (!Array.isArray(result)) throw new RemoteGatewayError('INVALID_MESSAGE', 'The Host returned an invalid plugin bundle list.')
    return result
  }

  async pluginListPlugins(): Promise<unknown[]> {
    const result = await this.callValue<unknown>('pluginManager/listPlugins', {})
    if (!Array.isArray(result)) throw new RemoteGatewayError('INVALID_MESSAGE', 'The Host returned an invalid plugin list.')
    return result
  }

  /** Switch a bundle (by package name) or one of its rows (by entry id); the Host re-checks its inventory. */
  async pluginSetEnabled(kind: 'bundle' | 'plugin', target: string, enabled: boolean): Promise<HarnessPluginApplication> {
    const result = kind === 'bundle'
      ? await this.callValue<unknown>('pluginManager/setBundleEnabled', { name: target, enabled })
      : await this.callValue<unknown>('pluginManager/setPluginEnabled', { id: target, enabled })
    if (!isRecord(result) || typeof result.application !== 'string') {
      throw new RemoteGatewayError('INVALID_MESSAGE', 'The Host returned an invalid plugin change result.')
    }
    if (result.application === 'failed') {
      const error = isRecord(result.error) ? result.error : {}
      throw new RemoteGatewayError(
        typeof error.code === 'string' ? error.code : 'FAILED',
        typeof error.diagnostic === 'string' && error.diagnostic !== '' ? error.diagnostic : 'The Host could not change the plugin.',
      )
    }
    return { application: result.application }
  }

  async settingsDescribe(): Promise<HarnessSettingsDescribe> {
    const result = await this.callValue<unknown>('settings/describe', {})
    if (!isRecord(result) || !Array.isArray(result.namespaces)) {
      throw new RemoteGatewayError('INVALID_MESSAGE', 'The Host returned invalid settings.')
    }
    return {
      writable: result.writable !== false,
      namespaces: result.namespaces.filter(isRecord).filter(row => typeof row.ns === 'string')
        .map(row => ({
          ns: row.ns as string,
          schema: row.schema,
          value: row.value,
          ...(row.user === undefined ? {} : { user: row.user }),
          revision: typeof row.revision === 'number' ? row.revision : 0,
        })),
    }
  }

  /** Path-addressed edits against the revision the form was read at; stale writes are refused by the Host. */
  async settingsMutate(ns: string, ops: HarnessSettingsPathOp[], expectedRevision: number): Promise<void> {
    const result = await this.callValue<unknown>('settings/mutate', { ns, ops, expectedRevision })
    if (isRecord(result) && result.ok === false) {
      const error = isRecord(result.error) ? result.error : {}
      throw new RemoteGatewayError(
        typeof error.code === 'string' ? error.code : 'FAILED',
        typeof error.message === 'string' ? error.message : 'The Host rejected the settings change.',
      )
    }
  }

  async respondApproval(frameRpcId: string, sessionId: string, approvalId: string, outcome: 'allowed-once' | 'rejected'): Promise<void> {
    const eventId = this.pendingEvents.has(frameRpcId) ? frameRpcId : approvalId
    const pending = this.pendingEvents.get(eventId)
    if (pending?.event !== 'approval/request' || pending.sessionId !== sessionId || pending.answering) {
      throw new RemoteGatewayError('PERMISSION_NOT_PENDING', 'That approval is no longer pending.')
    }
    pending.answering = true
    try {
      await this.respondEvent(eventId, { kind: 'result', value: outcome })
    } catch (error) {
      if (this.pendingEvents.get(eventId) === pending) this.cancelRemoteEvent(eventId)
      throw error
    }
    if (this.pendingEvents.get(eventId) !== pending) return
    this.pendingEvents.delete(eventId)
    this.emitFrame({
      rpcId: '',
      payload: { type: 'approval/resolved', sessionId, approvalId, outcome },
    })
  }

  async respondQuestion(frameRpcId: string, sessionId: string, answer: HarnessQuestionAnswer): Promise<void> {
    if (await this.questions.answer(frameRpcId, sessionId, answer)) return
    const pending = this.pendingEvents.get(frameRpcId)
    if (pending?.event !== 'user-questions/request' || pending.sessionId !== sessionId || pending.answering) {
      throw new RemoteGatewayError('PERMISSION_NOT_PENDING', 'That question is no longer pending.')
    }
    pending.answering = true
    try {
      await this.respondEvent(frameRpcId, { kind: 'result', value: answer })
    } catch (error) {
      // A lost response cannot establish whether the Host accepted the answer.
      if (this.pendingEvents.get(frameRpcId) === pending) this.cancelRemoteEvent(frameRpcId)
      throw error
    }
    if (this.pendingEvents.get(frameRpcId) !== pending) return
    this.pendingEvents.delete(frameRpcId)
    void this.closeHandle(pending.timeout, true)
    this.emitFrame({
      rpcId: '',
      payload: { type: 'question/resolved', sessionId, questionRpcId: frameRpcId, outcome: 'answered' },
    })
  }

  private async respondEvent(eventId: string, outcome: { kind: 'result'; value?: unknown } | { kind: 'rejected'; error: unknown }): Promise<void> {
    if (this.eventClientId === undefined) {
      throw new RemoteGatewayError('INVALID_MESSAGE', 'The Host event stream is not ready.')
    }
    await this.gateway.call('$events/result', {
      args: {
        clientId: this.eventClientId,
        eventId,
        outcome,
      },
    })
  }

  private async callValue<T>(
    endpoint: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    options?: RemoteGatewayOptions,
  ): Promise<T> {
    const value = options === undefined
      ? await this.gateway.call<T | RemoteGatewayResult<T>>(endpoint, { args }, signal)
      : await this.gateway.call<T | RemoteGatewayResult<T>>(endpoint, { args }, signal, options)
    if (isRecord(value) && value.ok === true) return value.value as T
    if (isRecord(value) && value.ok === false && isRecord(value.error)) {
      const error = value.error
      throw new RemoteGatewayError(
        typeof error.code === 'string' ? error.code : 'internal',
        typeof error.message === 'string' ? error.message : 'The Host rejected the Remote request.',
        isRecord(error.details) ? error.details : {},
      )
    }
    return value as T
  }

  private async pumpEvents(handle: StreamHandle): Promise<void> {
    const source = await this.gateway.open('$events', { args: {} }, handle.controller.signal)
    handle.stream = source
    const iterator = source[Symbol.asyncIterator]()
    handle.iterator = iterator
    while (this.events === handle) {
      const next = await iterator.next()
      if (next.done) {
        if (this.events === handle) {
          this.events = undefined
          if (!handle.controller.signal.aborted) {
            this.reportStreamEnd('events', 'completed')
            this.emitFrame({ rpcId: '', payload: { type: 'stream/closed', reason: 'completed' } })
          }
        }
        return
      }
      if (this.events === handle && !handle.controller.signal.aborted) this.routeEventFrame(next.value)
    }
  }

  private async pumpControl(handle: StreamHandle): Promise<void> {
    const source = await this.gateway.open('session/control', { args: {} }, handle.controller.signal)
    handle.stream = source
    const iterator = source[Symbol.asyncIterator]()
    handle.iterator = iterator
    while (this.control === handle) {
      const next = await iterator.next()
      if (next.done) {
        if (this.control === handle) {
          this.control = undefined
          if (!handle.controller.signal.aborted) {
            this.reportStreamEnd('control', 'completed')
            this.emitFrame({ rpcId: '', payload: { type: 'stream/closed', reason: 'completed' } })
          }
        }
        return
      }
      if (this.control === handle && !handle.controller.signal.aborted) this.routeControlFrame(next.value)
    }
  }

  private async pumpSessionFollow(
    handle: SessionFollowHandle,
    iterator: AsyncIterator<unknown>,
  ): Promise<void> {
    // This follow owns its own cut. A re-open after rollback can have a lower
    // cursor; a replay from within the snapshot must not restore removed rows.
    const snapshotCursor = handle.durableCursor
    while (this.sessionFollow === handle) {
      const next = await iterator.next()
      if (this.sessionFollow !== handle || handle.controller.signal.aborted) return
      if (next.done) {
        this.sessionFollow = undefined
        this.reportStreamEnd('follow', 'completed', undefined, handle)
        return
      }
      for (const entry of this.entriesFromSessionFollow(handle, next.value, snapshotCursor)) {
        this.emitFrame({
          rpcId: '',
          payload: {
            type: 'session/event',
            sessionId: handle.sessionId,
            event: entry.event,
            ...(entry.view === undefined ? {} : { view: entry.view }),
          },
        })
      }
    }
  }

  private entriesFromSessionFollow(handle: SessionFollowHandle, value: unknown, snapshotCursor: number): HarnessHistoryEntry[] {
    if (this.host.sessionFormat !== 3 || !isRecord(value) || value.type !== 'assistant-stream') {
      const entries = entriesFromFollowValue(value).filter(entry => entry.event.seq > snapshotCursor)
      for (const entry of entries) {
        const attempt = handle.assistant
        if (attempt && entry.event.type === 'assistant/message'
          && entry.event.data.turn === attempt.turn && entry.event.data.step === attempt.step) {
          handle.assistant = undefined
        }
        handle.durableCursor = Math.max(handle.durableCursor, entry.event.seq)
        handle.transientInGap = 0
      }
      return entries
    }
    const frame = isRecord(value.frame) ? value.frame : undefined
    if (frame === undefined || typeof frame.type !== 'string') return []
    if (frame.type === 'start') {
      handle.assistant = assistantStreamAttempt(frame, 0)
      return []
    }
    const attempt = handle.assistant
    if (frame.type === 'end') {
      if (attempt !== undefined && frame.attemptId === attempt.attemptId) {
        handle.assistant = undefined
        if (isRecord(frame.outcome) && frame.outcome.kind === 'abandoned') {
          handle.transientInGap += 1
          return [{
            event: {
              type: 'assistant/attempt-abandoned',
              seq: nextTransientSeq(handle, attempt),
              time: Date.now(),
              data: { turn: attempt.turn, step: attempt.step, attemptId: attempt.attemptId },
            },
          }]
        }
      }
      return []
    }
    if (frame.type !== 'chunk' || attempt === undefined
      || frame.attemptId !== attempt.attemptId
      || typeof frame.index !== 'number' || !Number.isSafeInteger(frame.index) || frame.index < attempt.nextIndex
      || typeof frame.time !== 'number'
      || !isRecord(frame.chunk)) return []
    if (frame.index > attempt.nextIndex) {
      // A skipped delta cannot be appended out of order. Coalesce the entire
      // missing range until it is covered by a snapshot or contiguous frames.
      if (attempt.gap) {
        attempt.gap.through = Math.max(attempt.gap.through, frame.index)
        return []
      }
      const gap = { through: frame.index }
      attempt.gap = gap
      this.onAssistantGap?.(handle.sessionId, id => this.sessionFollow === handle
        && id === handle.sessionId && handle.assistant === attempt && attempt.gap === gap)
      return []
    }
    attempt.nextIndex += 1
    if (attempt.gap && attempt.nextIndex > attempt.gap.through) attempt.gap = undefined
    handle.transientInGap += 1
    return [{
      event: {
        type: 'assistant/chunk',
        seq: nextTransientSeq(handle, attempt),
        time: frame.time,
        data: { turn: attempt.turn, step: attempt.step, chunk: frame.chunk },
      },
    }]
  }

  private routeEventFrame(value: unknown): void {
    if (!isRecord(value) || typeof value.type !== 'string') return
    if (value.type === 'ready') {
      this.eventClientId = typeof value.clientId === 'string' ? value.clientId : undefined
      const host = isRecord(value.host) ? value.host : undefined
      this.eventHostHome = typeof host?.home === 'string' ? host.home : undefined
      if (this.refreshAfterEventsRestart) {
        this.refreshAfterEventsRestart = false
        this.invalidateSessionListInFlight()
        this.emitCatalogChanged('events-restarted')
      }
      return
    }
    if (value.type === 'emit' && typeof value.event === 'string' && Array.isArray(value.args)) {
      this.routeForwardedEvent(value.event, value.args)
      return
    }
    if (value.type === 'waterfall' && typeof value.eventId === 'string' && typeof value.agentId === 'string' && isRecord(value.request)) {
      this.routeWaterfall(value.event, value.eventId, value.agentId, value.request)
      return
    }
    if (value.type === 'cancel' && typeof value.eventId === 'string') this.cancelRemoteEvent(value.eventId)
  }

  private routeForwardedEvent(event: string, args: unknown[]): void {
    switch (event) {
      case 'api-session/added': {
        const session = normalizeSession(args[0])
        if (session === undefined) return
        this.invalidateSessionListInFlight()
        const known = this.sessionsCache.has(session.sessionId)
        this.sessionsCache.set(session.sessionId, session)
        this.emitFrame({ rpcId: '', payload: { type: 'session/added', session, known } })
        return
      }
      case 'api-session/removed': {
        const sessionId = args[0]
        if (typeof sessionId !== 'string' || sessionId.length === 0) return
        this.invalidateSessionListInFlight()
        const existed = this.sessionsCache.delete(sessionId)
        this.emitFrame({ rpcId: '', payload: { type: 'session/removed', sessionId, existed } })
        return
      }
      case 'api-session/status': {
        const sessionId = args[0]
        const running = args[1]
        if (typeof sessionId !== 'string' || sessionId.length === 0 || typeof running !== 'boolean') return
        this.invalidateSessionListInFlight()
        const cached = this.sessionsCache.get(sessionId)
        if (cached !== undefined && cached.running !== running) {
          this.sessionsCache.set(sessionId, { ...cached, running })
        }
        this.emitFrame({ rpcId: '', payload: { type: 'session/status', sessionId, running } })
        return
      }
      case 'api-session/activity': {
        const sessionId = args[0]
        const updatedAt = args[1]
        if (typeof sessionId !== 'string' || sessionId.length === 0 || typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) return
        this.invalidateSessionListInFlight()
        const cached = this.sessionsCache.get(sessionId)
        if (cached !== undefined && updatedAt > cached.updatedAt) {
          this.sessionsCache.set(sessionId, { ...cached, updatedAt })
        }
        this.emitFrame({ rpcId: '', payload: { type: 'session/activity', sessionId, updatedAt } })
        return
      }
      case 'api-session/error': {
        const sessionId = args[0]
        const message = args[1]
        if (typeof sessionId !== 'string' || sessionId.length === 0) return
        this.emitFrame({
          rpcId: '',
          payload: {
            type: 'session/error',
            sessionId,
            ...(typeof message === 'string' ? { message } : {}),
          },
        })
        return
      }
    }
  }

  private routeWaterfall(event: unknown, eventId: string, sessionId: string, request: Record<string, unknown>): void {
    if (event === 'approval/request') {
      const frame: HarnessClientFrame = {
        rpcId: eventId,
        payload: {
          type: 'approval/requested',
          sessionId,
          approvalId: eventId,
          toolName: typeof request.toolName === 'string' ? request.toolName : 'Harness tool',
          ...(typeof request.callId === 'string' ? { callId: request.callId } : {}),
          ...(typeof request.reason === 'string' ? { reason: request.reason } : {}),
        },
      }
      this.pendingEvents.set(eventId, { event, eventId, sessionId, frame })
      this.emitFrame(frame)
      return
    }
    if (event === 'user-questions/request') {
      if (this.questions.request(sessionId, eventId, request)) return
      const frame: HarnessClientFrame = {
        rpcId: eventId,
        payload: {
          type: 'question/requested',
          sessionId,
          questions: Array.isArray(request.questions) ? request.questions : [],
        },
      }
      const pending: PendingRemoteEvent = { event, eventId, sessionId, frame }
      const id = isRecord(request.timeout) ? request.timeout.id : undefined
      if (typeof id === 'string' && id.length > 0) {
        pending.timeout = { id, controller: new AbortController() }
        frame.payload.questionState = 'open'
      }
      void this.closeHandle(this.pendingEvents.get(eventId)?.timeout, true)
      this.pendingEvents.set(eventId, pending)
      this.emitFrame(frame)
      // A legacy bridge can reject observation. The original event still owns the reply.
      if (pending.timeout) void this.watchQuestionTimeout(pending, pending.timeout).catch(() => undefined)
    }
  }

  private async watchQuestionTimeout(pending: PendingRemoteEvent, timeout: NonNullable<PendingRemoteEvent['timeout']>): Promise<void> {
    const stream = await this.gateway.open('userQuestions/watchTimeout', {
      args: { agentId: pending.sessionId, id: timeout.id },
    }, timeout.controller.signal)
    if (timeout.controller.signal.aborted) { await stream.close(false); return }
    timeout.stream = stream
    for await (const value of stream) {
      if (this.pendingEvents.get(pending.eventId) !== pending || pending.timeout !== timeout) return
      if (!isRecord(value)) continue
      if (value.held === true) {
        this.clearQuestionTimeout(pending)
        return
      }
      const ms = value.remainingMs
      if (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms < 0 || ms > 2_147_483_647) continue
      pending.frame = { ...pending.frame, payload: { ...pending.frame.payload, deadline: Date.now() + ms } }
      this.emitFrame(pending.frame)
    }
  }

  /** Only a user gesture can stop a blocking deadline. Observation never claims the answer. */
  async holdQuestionTimeout(eventId: string, sessionId: string): Promise<void> {
    const pending = this.pendingEvents.get(eventId)
    const timeout = pending?.timeout
    if (!pending || pending.sessionId !== sessionId || pending.answering || !timeout || timeout.holding) return
    timeout.holding = true
    try {
      const held = await this.gateway.call<boolean>('userQuestions/holdTimeout', {
        args: { agentId: sessionId, id: timeout.id },
      }, timeout.controller.signal)
      if (held === true && this.pendingEvents.get(eventId) === pending && pending.timeout === timeout) {
        this.clearQuestionTimeout(pending)
      }
    } finally {
      timeout.holding = false
    }
  }

  private clearQuestionTimeout(pending: PendingRemoteEvent): void {
    void this.closeHandle(pending.timeout, true)
    pending.timeout = undefined
    const { deadline: _deadline, ...payload } = pending.frame.payload
    pending.frame = { ...pending.frame, payload }
    this.emitFrame(pending.frame)
  }

  private republishPendingSessionInteractions(sessionId: string, hasUserQuestionsProjection: boolean): void {
    if (!hasUserQuestionsProjection) this.questions.republish(sessionId)
    for (const pending of this.pendingEvents.values()) {
      if (pending.sessionId === sessionId) this.emitFrame(pending.frame)
    }
  }

  private cancelRemoteEvent(eventId: string): void {
    if (this.questions.cancel(eventId)) return
    const pending = this.pendingEvents.get(eventId)
    if (pending === undefined) return
    this.pendingEvents.delete(eventId)
    void this.closeHandle(pending.timeout, true)
    if (pending.event === 'approval/request') {
      this.emitFrame({
        rpcId: '',
        payload: { type: 'approval/resolved', sessionId: pending.sessionId, approvalId: eventId, outcome: 'cancelled' },
      })
      return
    }
    this.emitFrame({
      rpcId: '',
      payload: { type: 'question/resolved', sessionId: pending.sessionId, questionRpcId: eventId, outcome: 'cancelled' },
    })
  }

  private routeControlFrame(value: unknown): void {
    if (!isRecord(value) || typeof value.type !== 'string') return
    if (value.type === 'baseline' && isRecord(value.value) && isRecord(value.value.projections)) {
      let catalogChanged = false
      for (const [sessionId, block] of Object.entries(value.value.projections)) {
        if (this.hasLoadedSessionList && !this.sessionsCache.has(sessionId)) catalogChanged = true
        this.applyProjectionBaseline(sessionId, block)
      }
      if (catalogChanged) this.emitCatalogChanged('control-baseline')
      return
    }
    if (value.type === 'projection' && typeof value.sessionId === 'string') {
      const seq = typeof value.seq === 'number' ? value.seq : undefined
      if (Array.isArray(value.changes)) {
        let emitted = false
        for (const change of value.changes) {
          if (!isRecord(change) || typeof change.key !== 'string') continue
          if (!emitted && this.hasLoadedSessionList && !this.sessionsCache.has(value.sessionId)) {
            emitted = true
            this.emitCatalogChanged('control-projection', value.sessionId)
          }
          this.applyProjection(value.sessionId, change.key, change.val, seq)
        }
        return
      }
      if (typeof value.key === 'string') {
        if (this.hasLoadedSessionList && !this.sessionsCache.has(value.sessionId)) {
          this.emitCatalogChanged('control-projection', value.sessionId)
        }
        this.applyProjection(value.sessionId, value.key, value.value, seq)
      }
    }
  }

  private emitCatalogChanged(reason: string, sessionId?: string): void {
    this.emitFrame({
      rpcId: '',
      payload: {
        type: 'session/catalog-changed',
        reason,
        ...(sessionId === undefined ? {} : { sessionId }),
      },
    })
  }

  private applyProjectionBaseline(sessionId: string, block: unknown): void {
    if (!isRecord(block) || !isRecord(block.values)) return
    const seq = typeof block.asOfSeq === 'number' ? block.asOfSeq : undefined
    const values = normalizeProjectionValues(block.values)
    // Only a complete baseline for this session can clear a missing detail key.
    // List summaries and unrelated control changes must leave it alone.
    const detail = this.followOnlyProjection
    if (detail !== undefined) {
      const value = Object.hasOwn(values, detail) ? values[detail] : undefined
      delete values[detail]
      this.applyProjection(sessionId, detail, value, seq)
    }
    const cached = this.sessionsCache.get(sessionId)
    if (cached !== undefined) {
      this.sessionsCache.set(sessionId, {
        ...cached,
        projections: { asOfSeq: seq, values: { ...cached.projections?.values, ...values } },
      })
    }
    for (const [key, value] of Object.entries(values)) this.applyProjection(sessionId, key, value, seq)
  }

  private applyProjection(sessionId: string, key: string, value: unknown, seq?: number): void {
    if (key === this.followOnlyProjection) {
      if (this.sessionFollow?.sessionId === sessionId) {
        this.emitFrame({ rpcId: '', payload: { type: 'session/projection', sessionId, key, value, seq } })
      }
      return
    }
    const projectedValue = normalizeProjectionValue(key, value)
    const cached = this.sessionsCache.get(sessionId)
    if (cached !== undefined) {
      this.sessionsCache.set(sessionId, {
        ...cached,
        ...(key === 'title' && typeof projectedValue === 'string' && projectedValue !== '' ? { title: projectedValue } : {}),
        projections: {
          asOfSeq: seq ?? cached.projections?.asOfSeq,
          values: { ...cached.projections?.values, [key]: projectedValue },
        },
      })
    }
    if (key === 'userQuestions') this.questions.projection(sessionId, projectedValue, seq)
    if (key === 'modelSelection') {
      const selection = modelSelectionFromValue(projectedValue)
      if (selection !== undefined) this.selectedModels.set(sessionId, selection)
    }
    this.emitFrame({
      rpcId: '',
      payload: { type: 'session/projection', sessionId, key, value: projectedValue, ...(seq === undefined ? {} : { seq }) },
    })
  }

  private reportStreamEnd(stream: 'events' | 'control' | 'follow', outcome: 'completed' | 'failed', code?: string,
    handle?: SessionFollowHandle, retryable?: boolean): void {
    if (stream === 'events') {
      // A replacement subscription has a new clientId. Never submit an old
      // approval or question against that new event client.
      this.eventClientId = undefined
      for (const id of this.pendingEvents.keys()) this.cancelRemoteEvent(id)
      this.questions.detachEvents()
      this.refreshAfterEventsRestart = true
      this.invalidateSessionListInFlight()
    }
    try {
      if (handle || retryable !== undefined) {
        const generation = this.followGeneration
        this.onStreamEnd?.(stream, outcome, code, {
          retryable,
          matchesFollow: handle && (id => generation === this.followGeneration && id === handle.sessionId),
        })
      } else this.onStreamEnd?.(stream, outcome, code)
    } catch { /* A local observer must not prevent stream/closed delivery. */ }
  }

  private emitStreamFailure(handle: StreamHandle, active: StreamHandle | undefined, error: unknown): void {
    const stream = this.events === handle ? 'events' : this.control === handle ? 'control' : 'follow'
    if (this.events === handle) this.events = undefined
    if (this.control === handle) this.control = undefined
    if (this.sessionFollow === handle) this.sessionFollow = undefined
    if (active !== handle || handle.controller.signal.aborted) return
    const failure = this.gateway.failure(error)
    const retryable = error instanceof Error && 'retryable' in error && typeof error.retryable === 'boolean'
      ? error.retryable : undefined
    this.reportStreamEnd(stream, 'failed', failure.code, stream === 'follow' ? handle as SessionFollowHandle : undefined, retryable)
    this.emitFrame({ rpcId: '', payload: { type: 'stream/closed', reason: 'failed', error: failure } })
  }

  private emitFrame(frame: HarnessClientFrame): void {
    this.onFrame?.(frame)
  }

  private async closeSessionFollow(): Promise<void> {
    const follow = this.sessionFollow
    this.sessionFollow = undefined
    await this.closeHandle(follow, true)
  }

  /**
   * Bound one phase of opening a session follow. An unanswered open (observed
   * for subagent-parent addresses) must fail loudly instead of hanging the
   * caller's session switch forever.
   */
  private async boundedFollow<T>(work: Promise<T>, handle: SessionFollowHandle, budgetMs = 15_000): Promise<T> {
    // The raced work keeps running after a timeout: attach a sink so its late
    // rejection is never an unhandled promise rejection.
    void work.catch(() => undefined)
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new RemoteGatewayError('STREAM_TIMEOUT', 'The session follow did not open in time.')), budgetMs)
    })
    try {
      return await Promise.race([work, timeout])
    } catch (error) {
      handle.controller.abort()
      throw error
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  private async closeHandle(handle: StreamHandle | undefined, notifyRemote: boolean): Promise<void> {
    if (handle === undefined) return
    if (handle.stream !== undefined) {
      // The close of a live follow can wait on the pump's pending read forever
      // (observed when switching sessions from inside a live conversation),
      // which froze the incoming open in `closeSessionFollow`. Bound it: the
      // abort below is authoritative for local cleanup either way.
      await Promise.race([
        handle.stream.close(notifyRemote).catch(() => undefined),
        new Promise(resolve => setTimeout(resolve, 2_000)),
      ])
      handle.controller.abort()
      return
    }
    handle.controller.abort()
  }
}

const COMPACTION_TERMINAL_STATES = new Set<RemoteCompactionState>([
  'succeeded',
  'failed',
  'cancelled',
  'interrupted',
  'unconfirmed',
])
const COMPACTION_POLL_INTERVAL_MS = 2_000
const COMPACTION_POLL_RETRIES = 3
/** Recover a lost submit response only while the attempt is still fresh. */
const SUBMIT_RECOVERY_MS = 120_000

function isTerminalCompactionState(state: RemoteCompactionState): boolean {
  return COMPACTION_TERMINAL_STATES.has(state)
}

function isPermanentCompactionError(error: unknown): boolean {
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && [
    'FEATURE_NOT_SUPPORTED',
    'METHOD_NOT_FOUND',
    'PERMISSION_DENIED',
    'INVALID_MESSAGE',
    'SESSION_NOT_FOUND',
    'AGENT_BUSY',
    'UNSUPPORTED',
  ].includes(code)
}

function statusFromRecord(record: RemoteCompactionRecord): RemoteCompactionStatusResult {
  return {
    operationId: record.operationId ?? '',
    sessionId: record.sessionId,
    state: record.state,
  }
}

async function safeLoad(
  store: RemoteCompactionStore,
  scope: string,
  sessionId: string,
): Promise<RemoteCompactionRecord | undefined> {
  try {
    return await store.load(scope, sessionId)
  } catch {
    return undefined
  }
}

async function safeSave(
  store: RemoteCompactionStore,
  scope: string,
  record: RemoteCompactionRecord,
): Promise<void> {
  try {
    await store.save(scope, record)
  } catch {}
}

async function safeRemove(store: RemoteCompactionStore, scope: string, sessionId: string): Promise<void> {
  try {
    await store.remove(scope, sessionId)
  } catch {}
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted !== true) return
  throw signal.reason instanceof Error
    ? signal.reason
    : new RemoteGatewayError('CANCELLED', 'The compaction observation was cancelled.')
}

function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as { code?: unknown }).code
  return error.name === 'AbortError' || code === 'RPC_ABORTED' || code === 'CANCELLED'
}

function isTerminalCompactionError(error: unknown): boolean {
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && [
    'FEATURE_NOT_SUPPORTED',
    'METHOD_NOT_FOUND',
    'PERMISSION_DENIED',
    'INVALID_MESSAGE',
    'SESSION_NOT_FOUND',
  ].includes(code)
}

function waitFor(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason instanceof Error
        ? signal.reason
        : new RemoteGatewayError('CANCELLED', 'The compaction observation was cancelled.'))
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const onAbort = () => {
      if (timer !== undefined) clearTimeout(timer)
      reject(signal?.reason instanceof Error
        ? signal.reason
        : new RemoteGatewayError('CANCELLED', 'The compaction observation was cancelled.'))
    }
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function normalizeSession(value: unknown): HarnessRemoteSession | undefined {
  if (!isRecord(value)
    || typeof value.sessionId !== 'string'
    || typeof value.updatedAt !== 'number'
    || typeof value.running !== 'boolean'
    || typeof value.blank !== 'boolean') return undefined
  const session = value as unknown as HarnessRemoteSession
  const projections = session.projections === undefined
    ? undefined
    : {
        ...session.projections,
        ...(isRecord(session.projections.values)
          ? { values: normalizeProjectionValues(session.projections.values) }
          : {}),
      }
  const projectedTitle = isRecord(projections?.values) && typeof projections.values.title === 'string' && projections.values.title !== ''
    ? projections.values.title
    : undefined
  const title = typeof session.title === 'string' && session.title !== '' ? session.title : projectedTitle
  return {
    ...session,
    ...(title === undefined ? {} : { title }),
    ...(session.agentPreset === undefined ? {} : { agentPreset: normalizeAgentPreset(session.agentPreset) as string }),
    ...(projections === undefined ? {} : { projections }),
  }
}

function normalizeProjectionValues(values: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [key, normalizeProjectionValue(key, value)]),
  )
}

function normalizeProjectionValue(key: string, value: unknown): unknown {
  return key === 'agentPreset' ? normalizeAgentPreset(value) : value
}

function normalizeAgentPreset(value: unknown): unknown {
  return value === LEGACY_AGENT_PRESET ? LEGACY_AGENT_PRESET_TARGET : value
}

export function normalizeWorkspaceList(value: Record<string, unknown>): HarnessWorkspaceList {
  const rawItems = Array.isArray(value.items)
    ? value.items.filter((item): item is Record<string, unknown> => isRecord(item) && typeof item.workspaceId === 'string')
    : []
  const pinnedSessionIds = Array.isArray(value.pinnedSessionIds)
    ? [...new Set(value.pinnedSessionIds.filter((item): item is string => typeof item === 'string'))]
    : rawItems.some(item => Array.isArray(item.pinnedSessionIds))
      ? [...new Set(rawItems.flatMap(item =>
          Array.isArray(item.pinnedSessionIds)
            ? item.pinnedSessionIds.filter((id): id is string => typeof id === 'string')
            : [],
        ))]
      : undefined
  return {
    items: rawItems as unknown as HarnessWorkspaceView[],
    archivedSessionIds: Array.isArray(value.archivedSessionIds)
      ? value.archivedSessionIds.filter((item): item is string => typeof item === 'string')
      : [],
    ...(pinnedSessionIds === undefined ? {} : { pinnedSessionIds }),
  }
}

type ReadOnlyHistoryEnvelope = {
  records?: unknown[]
  events?: unknown[]
  hasMore?: boolean
  throughSeq?: number
  cursor?: number
}

const READ_ONLY_HISTORY_FALLBACK_CODES = new Set([
  'METHOD_NOT_FOUND',
  'method-not-found',
  'gateway/method-not-found',
  'gateway/arguments-invalid',
  'FEATURE_NOT_SUPPORTED',
  'UNSUPPORTED',
  'unsupported',
])

function isReadOnlyHistoryFallbackError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && READ_ONLY_HISTORY_FALLBACK_CODES.has(code)
}

function sliceReadOnlyEntriesByMessageLimit(
  entries: HarnessHistoryEntry[],
  limit: number,
): { events: HarnessHistoryEntry[]; sliced: boolean } {
  if (limit <= 0) {
    return { events: [], sliced: entries.length > 0 }
  }
  const groups: HarnessHistoryEntry[][] = []
  let activeChunkGroup: HarnessHistoryEntry[] | undefined
  for (const entry of entries) {
    if (entry.event.type === 'assistant/chunk') {
      if (activeChunkGroup === undefined) {
        activeChunkGroup = [entry]
        groups.push(activeChunkGroup)
      } else {
        activeChunkGroup.push(entry)
      }
    } else {
      activeChunkGroup = undefined
      groups.push([entry])
    }
  }
  if (groups.length <= limit) {
    return { events: entries, sliced: false }
  }
  return {
    events: groups.slice(-limit).flat(),
    sliced: true,
  }
}

function readOnlyHistoryPageFromEnvelope(
  value: unknown,
  maxMessages?: number,
  sliceOnlyWithoutRecords = false,
): { page: HarnessSessionHistoryPage; usedRecords: boolean } | undefined {
  let rawItems: unknown[] | undefined
  let usedRecords = false
  let hasMore = false
  let explicitThroughSeq: number | undefined
  if (Array.isArray(value)) {
    rawItems = value
  } else if (isRecord(value)) {
    const records = Array.isArray(value.records) ? value.records : undefined
    const events = Array.isArray(value.events) ? value.events : undefined
    if (records !== undefined && (records.length > 0 || events === undefined)) {
      rawItems = records
      usedRecords = true
    } else if (events !== undefined) {
      rawItems = events
    }
    hasMore = value.hasMore === true
    if (typeof value.throughSeq === 'number') explicitThroughSeq = value.throughSeq
    else if (typeof value.cursor === 'number' && value.cursor >= 0) explicitThroughSeq = value.cursor
  }
  if (rawItems === undefined) return undefined
  const converted = historyEntriesFromReadOnlyItems(rawItems)
  const shouldSlice = maxMessages !== undefined && (!sliceOnlyWithoutRecords || !usedRecords)
  const limit = shouldSlice ? (Number.isFinite(maxMessages) ? Math.max(0, Math.floor(maxMessages)) : 0) : undefined
  const { events, sliced } = limit === undefined
    ? { events: converted, sliced: false }
    : sliceReadOnlyEntriesByMessageLimit(converted, limit)
  let maxSeq: number | undefined
  for (const entry of events) {
    if (maxSeq === undefined || entry.event.seq > maxSeq) maxSeq = entry.event.seq
  }
  const throughSeq = explicitThroughSeq !== undefined && maxSeq !== undefined
    ? Math.max(explicitThroughSeq, maxSeq)
    : maxSeq ?? explicitThroughSeq
  return {
    page: {
      events,
      hasMore: hasMore || sliced,
      ...(throughSeq === undefined ? {} : { throughSeq }),
    },
    usedRecords,
  }
}

function historyEntriesFromReadOnlyItems(items: unknown[]): HarnessHistoryEntry[] {
  const normalized = items.flatMap(item => {
    if (!isRecord(item)) return []
    if ((item.type === 'event' || item.type === 'chunks') && isRecord(item.event)) return [item]
    if (typeof item.type === 'string' && typeof item.seq === 'number' && typeof item.time === 'number') {
      return [{ type: 'event', event: item }]
    }
    if (isRecord(item.event)) return [{ type: 'event', event: item.event }]
    return []
  })
  return historyEntriesFromRecords(normalized)
}

function historyEntriesFromRecords(records: unknown[]): HarnessHistoryEntry[] {
  return records.flatMap(record => {
    if (!isRecord(record)) return []
    if (record.type === 'event' && isRecord(record.event)) return historyEntryFromEvent(record.event)
    if (record.type === 'chunks' && isRecord(record.event)) return entriesFromChunkRun(record.event)
    return []
  })
}

function entriesFromFollowValue(value: unknown): HarnessHistoryEntry[] {
  if (!isRecord(value)) return []
  if (value.type === 'event' && isRecord(value.event)) return historyEntryFromEvent(value.event)
  if (value.type === 'chunks' && isRecord(value.event)) return entriesFromChunkRun(value.event)
  return []
}

function historyEntryFromEvent(event: Record<string, unknown>): HarnessHistoryEntry[] {
  if (typeof event.type !== 'string' || typeof event.seq !== 'number' || typeof event.time !== 'number') return []
  const surfaceOp = normalizeSurfaceOp(event.surfaceOp)
  return [{
    event: {
      type: event.type,
      seq: event.seq,
      time: event.time,
      data: isRecord(event.data) ? event.data : {},
      ...(Array.isArray(event.sourceEventSeqs) ? { sourceEventSeqs: event.sourceEventSeqs.filter((item): item is number => typeof item === 'number') } : {}),
      ...(surfaceOp === undefined ? {} : { surfaceOp }),
      ...(event.ignorable === true ? { ignorable: true } : {}),
    },
  }]
}

function normalizeSurfaceOp(value: unknown): HarnessSurfaceOp | undefined {
  if (value === 'append') return value
  if (!isRecord(value) || value.op !== 'replace') return undefined
  if (typeof value.startSeq === 'number' && typeof value.endSeq === 'number') {
    return { op: 'replace', startSeq: value.startSeq, endSeq: value.endSeq }
  }
  if (typeof value.start === 'number' && typeof value.end === 'number') {
    return { op: 'replace', start: value.start, end: value.end }
  }
  return undefined
}

function assistantStreamBaseline(value: unknown): AssistantStreamState | undefined {
  if (!isRecord(value) || !isRecord(value.activeAttempt)) return undefined
  return assistantStreamAttempt(value.activeAttempt)
}

function assistantStreamAttempt(value: Record<string, unknown>, defaultNextIndex?: number): AssistantStreamState | undefined {
  const nextIndex = typeof value.nextIndex === 'number' ? value.nextIndex : defaultNextIndex
  return typeof value.attemptId === 'string'
    && typeof value.startedAfterSeq === 'number'
    && typeof value.turn === 'number'
    && typeof value.step === 'number'
    && nextIndex !== undefined
    ? {
        attemptId: value.attemptId,
        startedAfterSeq: value.startedAfterSeq,
        turn: value.turn,
        step: value.step,
        nextIndex,
      }
    : undefined
}

function nextTransientSeq(handle: SessionFollowHandle, attempt: AssistantStreamState): number {
  const baseSeq = Math.max(handle.durableCursor, attempt.startedAfterSeq)
  return baseSeq + 1 - 1 / (handle.transientInGap + 1)
}

function expandAssistantStreamRecords(stream: unknown[]): Array<{ time: number; chunk: Record<string, unknown> }> {
  const chunks: Array<{ time: number; chunk: Record<string, unknown> }> = []
  for (const record of stream) {
    if (!isRecord(record) || typeof record.type !== 'string') continue
    if (record.type === 'chunk') {
      if (typeof record.time === 'number' && isRecord(record.chunk)) {
        chunks.push({ time: record.time, chunk: record.chunk })
      }
      continue
    }
    if (typeof record.time0 !== 'number') continue
    const dt = Array.isArray(record.dt) ? record.dt.filter((item): item is number => typeof item === 'number') : []
    const chunkIndex = typeof record.index === 'number' ? record.index : undefined
    if (record.type === 'text-chunks' || record.type === 'reasoning-chunks') {
      const texts = Array.isArray(record.texts) ? record.texts.filter((item): item is string => typeof item === 'string') : []
      let time = record.time0
      for (let offset = 0; offset < texts.length; offset += 1) {
        if (offset > 0) time += dt[offset - 1] ?? 0
        chunks.push({
          time,
          chunk: {
            type: record.type === 'text-chunks' ? 'text-delta' : 'reasoning-delta',
            ...(chunkIndex === undefined ? {} : { index: chunkIndex }),
            text: texts[offset]!,
          },
        })
      }
      continue
    }
    if (record.type === 'tool-call-chunks') {
      const args = Array.isArray(record.args) ? record.args.filter((item): item is string => typeof item === 'string') : []
      let time = record.time0
      for (let offset = 0; offset < args.length; offset += 1) {
        if (offset > 0) time += dt[offset - 1] ?? 0
        chunks.push({
          time,
          chunk: {
            type: 'tool-call-delta',
            ...(chunkIndex === undefined ? {} : { index: chunkIndex }),
            ...(typeof record.id === 'string' ? { id: record.id } : {}),
            ...(typeof record.name === 'string' ? { name: record.name } : {}),
            argumentsDelta: args[offset]!,
          },
        })
      }
    }
  }
  return chunks
}

function entriesFromChunkRun(event: Record<string, unknown>): HarnessHistoryEntry[] {
  if (typeof event.type !== 'string' || typeof event.seq !== 'number' || typeof event.time !== 'number' || !isRecord(event.data)) return []
  const seq = event.seq
  const data = event.data
  const turn = typeof data.turn === 'number' ? data.turn : undefined
  const step = typeof data.step === 'number' ? data.step : undefined
  const chunkIndex = typeof data.index === 'number' ? data.index : undefined
  const base = {
    ...(turn === undefined ? {} : { turn }),
    ...(step === undefined ? {} : { step }),
  }
  const dt = Array.isArray(data.dt) ? data.dt.filter((item): item is number => typeof item === 'number') : []
  if (event.type === 'chunkrow/text-chunks' || event.type === 'chunkrow/reasoning-chunks') {
    const texts = Array.isArray(data.texts) ? data.texts.filter((item): item is string => typeof item === 'string') : []
    let time = event.time
    return texts.map((text, offset) => {
      if (offset > 0) time += dt[offset - 1] ?? 0
      return {
        event: {
          type: 'assistant/chunk',
          seq: seq + offset,
          time,
          data: {
            ...base,
            chunk: {
              type: event.type === 'chunkrow/text-chunks' ? 'text-delta' : 'reasoning-delta',
              ...(chunkIndex === undefined ? {} : { index: chunkIndex }),
              text,
            },
          },
        },
      }
    })
  }
  if (event.type !== 'chunkrow/tool-call-chunks') return []
  const args = Array.isArray(data.args) ? data.args.filter((item): item is string => typeof item === 'string') : []
  let time = event.time
  return args.map((text, offset) => {
    if (offset > 0) time += dt[offset - 1] ?? 0
    return {
      event: {
        type: 'assistant/chunk',
        seq: seq + offset,
        time,
        data: {
          ...base,
          chunk: {
            type: 'tool-call-delta',
            ...(chunkIndex === undefined ? {} : { index: chunkIndex }),
              id: typeof data.id === 'string' ? data.id : undefined,
            name: typeof data.name === 'string' ? data.name : undefined,
            argumentsDelta: text,
          },
        },
      },
    }
  })
}

function modelSelectionFromSession(session: HarnessRemoteSession | undefined): HarnessModelSelection | undefined {
  return modelSelectionFromValue(session?.projections?.values?.modelSelection)
}

function modelSelectionFromValue(value: unknown): HarnessModelSelection | undefined {
  if (!isRecord(value)) return undefined
  const candidates = [value.next, value.lastUsed, value]
  for (const candidate of candidates) {
    if (!isRecord(candidate) || typeof candidate.provider !== 'string' || typeof candidate.model !== 'string') continue
    return {
      provider: candidate.provider,
      model: candidate.model,
      ...(typeof candidate.reasoningEffort === 'string' ? { reasoningEffort: candidate.reasoningEffort } : {}),
    }
  }
  return undefined
}

function clientTimeZone(): string | undefined {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    // The Host only accepts UTC or an IANA "Area/Location" name. Devices that
    // report a bare abbreviation (e.g. "GMT") are rejected at prompt time, so
    // omit the field and let the Host fall back to its own default.
    if (typeof zone !== 'string' || zone.length === 0) return undefined
    if (zone === 'UTC') return zone
    return /^[A-Za-z_]+\/[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)?$/.test(zone) ? zone : undefined
  } catch {
    return undefined
  }
}

function isSessionListCursor(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= SESSION_LIST_CURSOR_MAX_LENGTH
    && !/[\s\0]/u.test(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
