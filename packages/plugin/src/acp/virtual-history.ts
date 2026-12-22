import {
  MAX_ACP_CACHED_EVENTS_PER_SESSION,
  type AcpSessionHistoryCache,
  type CachedAcpSessionHistory,
  type CachedAcpSessionMetadata,
} from '../session-history-cache.js'
import {
  normalizeVirtualHistoryTurnWindow,
  selectVirtualHistorySlice,
  utf8JsonByteLength,
  VIRTUAL_HISTORY_MAX_BYTES,
  VirtualHistoryResponseTooLargeError,
  type VirtualHistoryTurnWindow,
} from '../virtual-history-pagination.js'
import { acpImageLimits } from './image-content.js'
import { acpBackendLabel, type AcpCatalogBackend, type AcpModelSelection } from './virtual-catalog.js'
import {
  array,
  extractPromptText,
  extractSessionId,
  failure,
  isAcpPermissionPreset,
  isRecord,
  optionalInteger,
  optionalPositiveInteger,
  record,
  string,
  success,
  type AcpClientLike,
  type AcpPermissionPreset,
  type AcpSessionState,
  type JsonRecord,
  type NativeEvent,
} from './virtual-contract.js'
import { contextPressureProjection } from './virtual-live.js'

const VIRTUAL_ACP_HOST_PAGE_SIZE = 60
const STRICT_HISTORY_BACKENDS = new Set<string>(['pi', 'claude', 'opencode', 'hermes', 'kimi', 'copilot'])
const IMAGE_ATTACHMENT_BACKENDS = new Set<string>(['antigravity', 'hermes', 'kimi'])

export type NativeEventEntry = { type: 'event'; event: NativeEvent }
export type ImageAttachmentEntry = { sessionId: string; attachment: unknown; data: string }

export function isNativeEventEntry(value: unknown): value is NativeEventEntry {
  if (!isRecord(value) || value.type !== 'event' || !isRecord(value.event)) return false
  return typeof value.event.type === 'string'
    && typeof value.event.seq === 'number'
    && Number.isFinite(value.event.seq)
    && typeof value.event.time === 'number'
    && Number.isFinite(value.event.time)
}

export function normalizeNativeEventEntry(value: unknown): NativeEventEntry | undefined {
  if (!isRecord(value) || value.type !== 'event' || !isRecord(value.event)) return undefined
  const { event } = value
  if (typeof event.type !== 'string' || typeof event.seq !== 'number' || !Number.isFinite(event.seq)) {
    return undefined
  }
  if (typeof event.time === 'number' && Number.isFinite(event.time)) {
    return value as NativeEventEntry
  }
  return {
    ...value,
    type: 'event',
    event: { ...event, type: event.type, seq: event.seq, time: 0 } as NativeEvent,
  }
}

interface CacheSyncCursor { version: number; eventsRef: AcpSessionState['events']; length: number }

export interface AcpVirtualHistoryOptions {
  beforeSeq?: number
  throughSeq?: number
  limit?: number
  turnWindow?: VirtualHistoryTurnWindow
  maxBytes?: number
  hardMaxBytes?: number
  extraEnvelopeBytes?: number
  measureRecordBytes?: (entry: NativeEventEntry) => number
}

export interface AcpVirtualHistoryContext {
  readonly client: AcpClientLike
  readonly backend: AcpCatalogBackend
  readonly historyCache: AcpSessionHistoryCache
  readonly selectedModels: Map<string, AcpModelSelection>
  readonly selectedPermissions: Map<string, AcpPermissionPreset>
  readonly imageAttachments: Map<string, ImageAttachmentEntry>
  readonly lookupSession: (sessionId: string) => AcpSessionState | undefined
  readonly rememberOpenedSession: (sessionId: string) => void
  readonly modelSelectionProjection: (sessionId: string) => { lastUsed: AcpModelSelection; next: AcpModelSelection }
  readonly permissionsProjection: (sessionId: string) => unknown
  readonly applyPromptTitle: (session: AcpSessionState, text?: string) => void
}

function eventContentBlocks(entry: NativeEventEntry): unknown[] {
  const data = record(entry.event.data)
  return array(data.content ?? record(data.message).content)
}

function cacheSeqBounds(events: NativeEventEntry[], count: number): { firstSeq: number | undefined; lastSeq: number | undefined } {
  if (count <= 0) return { firstSeq: undefined, lastSeq: undefined }
  const startIndex = Math.max(0, count - MAX_ACP_CACHED_EVENTS_PER_SESSION)
  return { firstSeq: events[startIndex]?.event.seq, lastSeq: events[count - 1]?.event.seq }
}

function wrapHistoryPage(run: () => unknown): unknown {
  try {
    return run()
  } catch (error) {
    if (error instanceof VirtualHistoryResponseTooLargeError) {
      return failure('response-too-large', error.message, { actualBytes: error.actualBytes, maxBytes: error.maxBytes })
    }
    throw error
  }
}

export class AcpVirtualHistory {
  private readonly pendingHistory = new Map<string, Promise<void>>()
  private readonly pendingOlderHistory = new Map<string, Promise<boolean>>()
  private readonly sessionCacheSync = new WeakMap<AcpSessionState, CacheSyncCursor>()

  constructor(private readonly ctx: AcpVirtualHistoryContext) {}

  cacheImageAttachments(sessionId: string, content: unknown[]): void {
    for (const value of content) {
      const block = record(value)
      const attachment = record(block.attachment)
      if (block.type === 'image' && typeof attachment.attachmentId === 'string' && typeof block.data === 'string') {
        this.ctx.imageAttachments.set(attachment.attachmentId, { sessionId, attachment, data: block.data })
      }
    }
  }

  private cacheEventsImages(sessionId: string, events: NativeEventEntry[]): void {
    for (const entry of events) this.cacheImageAttachments(sessionId, eventContentBlocks(entry))
  }

  deleteCachedSession(sessionId: string): void {
    this.ctx.historyCache.delete(sessionId)
  }

  async attachment(request: JsonRecord): Promise<unknown> {
    const attachmentId = string(request.attachmentId) ?? string(record(request.attachment).attachmentId)
    const session = this.ctx.lookupSession(extractSessionId(request))
    if (!IMAGE_ATTACHMENT_BACKENDS.has(this.ctx.backend) || session === undefined || !attachmentId?.startsWith('agy-image:')) {
      return failure('attachment-error', 'The image is not referenced by this Session.')
    }
    await this.hydrateSession(session)
    let cached = this.ctx.imageAttachments.get(attachmentId)
    for (let page = 0; page < 100 && cached?.sessionId !== session.sessionId && session.hostHistoryHasMore; page += 1) {
      if (!await this.loadOlderHostPage(session)) break
      cached = this.ctx.imageAttachments.get(attachmentId)
    }
    return cached?.sessionId === session.sessionId
      ? success({ attachment: cached.attachment, data: cached.data })
      : failure('attachment-error', 'The image attachment is unavailable or expired.')
  }

  private supportsHostPagination(): boolean {
    return this.ctx.client.loadSessionDetails !== undefined && this.ctx.client.supportsHistoryPagination?.() === true
  }

  async hydrateSession(session: AcpSessionState): Promise<void> {
    if (session.blank || (session.events.length > 0 && !session.staleHistory)) return
    const cached = this.ctx.historyCache.getFresh(session.sessionId)
    if (cached !== undefined && (!Number.isFinite(session.updatedAt) || (session.updatedAt > 0 && session.updatedAt === cached.hostUpdatedAt))) {
      this.restoreCachedSession(session, cached, false, this.ctx.historyCache.getVersion(session.sessionId))
      return
    }
    const pending = this.pendingHistory.get(session.sessionId)
    if (pending) return pending
    const read = this.hydrateSessionOnce(session)
    this.pendingHistory.set(session.sessionId, read)
    try { await read } finally { if (this.pendingHistory.get(session.sessionId) === read) this.pendingHistory.delete(session.sessionId) }
  }

  private async hydrateSessionOnce(session: AcpSessionState): Promise<void> {
    const rawEvents = this.ctx.client.loadSessionDetails !== undefined
      ? await this.loadHostSessionDetails(session)
      : this.ctx.client.loadSessionHistory !== undefined
        ? await this.loadLegacySessionHistory(session)
        : []
    if (rawEvents !== undefined && rawEvents.length > 0) this.applyHydratedEvents(session, rawEvents)
  }

  private async loadHostSessionDetails(session: AcpSessionState): Promise<unknown[] | undefined> {
    try {
      const paginated = this.supportsHostPagination()
      const details = paginated
        ? await this.ctx.client.loadSessionDetails!(session.sessionId, this.ctx.backend, undefined, { maxMessages: VIRTUAL_ACP_HOST_PAGE_SIZE })
        : await this.ctx.client.loadSessionDetails!(session.sessionId, this.ctx.backend)
      this.applySessionDetailMetadata(session, details, paginated)
      return details.events
    } catch (error) {
      return this.handleHistoryLoadError(session, error)
    }
  }

  private applySessionDetailMetadata(
    session: AcpSessionState,
    details: Awaited<ReturnType<NonNullable<AcpClientLike['loadSessionDetails']>>>,
    paginated: boolean,
  ): void {
    if (details.modes !== undefined) {
      session.modes = details.modes
      if (details.modes.currentModeId) session.agentPreset = details.modes.currentModeId
    }
    const commands = details.availableCommands ?? details.commands
    if (commands !== undefined) session.availableCommands = commands
    if (details.contextUsage !== undefined) session.contextUsage = details.contextUsage
    if (details.permissionPreset !== undefined && isAcpPermissionPreset(details.permissionPreset) && !this.ctx.selectedPermissions.has(session.sessionId)) {
      this.ctx.selectedPermissions.set(session.sessionId, details.permissionPreset)
    }
    session.hostHistoryHasMore = paginated && details.hasMore === true && typeof details.oldestSeq === 'number' && Number.isFinite(details.oldestSeq)
    session.hostHistoryOldestSeq = session.hostHistoryHasMore ? details.oldestSeq : undefined
  }

  private async loadLegacySessionHistory(session: AcpSessionState): Promise<unknown[] | undefined> {
    try {
      const events = await this.ctx.client.loadSessionHistory!(session.sessionId, this.ctx.backend)
      session.hostHistoryHasMore = false
      session.hostHistoryOldestSeq = undefined
      return events
    } catch (error) {
      return this.handleHistoryLoadError(session, error)
    }
  }

  private handleHistoryLoadError(session: AcpSessionState, error: unknown): undefined {
    const stale = this.ctx.historyCache.getStale(session.sessionId)
    if (stale !== undefined && stale.events.length > 0) {
      this.restoreCachedSession(session, stale, true, this.ctx.historyCache.getVersion(session.sessionId))
      return undefined
    }
    if (STRICT_HISTORY_BACKENDS.has(this.ctx.backend)) throw error
    return undefined
  }

  private applyHydratedEvents(session: AcpSessionState, rawEvents: unknown[]): void {
    const events: NativeEventEntry[] = []
    for (const rawEntry of rawEvents) {
      const entry = normalizeNativeEventEntry(rawEntry)
      if (entry !== undefined) events.push(entry)
    }
    if (events.length === 0) return
    session.hydrated = true
    session.staleHistory = false
    session.events = events
    this.cacheEventsImages(session.sessionId, session.events)
    this.syncSessionCache(session, undefined, true)
    const firstUser = session.events.find(entry => entry.event.type === 'user/message')
    this.ctx.applyPromptTitle(session, extractPromptText(array(record(firstUser?.event.data).content)))
    session.blank = false
  }

  private async loadOlderHostPage(session: AcpSessionState): Promise<boolean> {
    if (!this.supportsHostPagination() || !session.hostHistoryHasMore || session.hostHistoryOldestSeq === undefined) return false
    const existing = this.pendingOlderHistory.get(session.sessionId)
    if (existing) return existing
    const task = this.fetchOlderHostPage(session, session.hostHistoryOldestSeq)
    this.pendingOlderHistory.set(session.sessionId, task)
    try { return await task } finally { if (this.pendingOlderHistory.get(session.sessionId) === task) this.pendingOlderHistory.delete(session.sessionId) }
  }

  private async fetchOlderHostPage(session: AcpSessionState, cursorBefore: number): Promise<boolean> {
    const details = await this.ctx.client.loadSessionDetails!(
      session.sessionId, this.ctx.backend, undefined, { beforeSeq: cursorBefore, maxMessages: VIRTUAL_ACP_HOST_PAGE_SIZE },
    )
    const seenSeq = new Set(session.events.map(entry => entry.event.seq))
    const prepended: NativeEventEntry[] = []
    for (const rawEntry of details.events) {
      const entry = normalizeNativeEventEntry(rawEntry)
      if (entry === undefined || seenSeq.has(entry.event.seq)) continue
      seenSeq.add(entry.event.seq)
      prepended.push(entry)
    }
    if (prepended.length > 0) {
      session.events = [...prepended, ...session.events].sort((a, b) => a.event.seq - b.event.seq)
      this.cacheEventsImages(session.sessionId, prepended)
    }
    const nextOldest = typeof details.oldestSeq === 'number' && Number.isFinite(details.oldestSeq)
      ? details.oldestSeq
      : prepended[0]?.event.seq
    const advanced = details.hasMore === true && typeof nextOldest === 'number' && Number.isFinite(nextOldest) && nextOldest < cursorBefore
    session.hostHistoryHasMore = advanced
    session.hostHistoryOldestSeq = advanced ? nextOldest : undefined
    this.syncSessionCache(session, undefined, prepended.length > 0)
    return prepended.length > 0 || advanced
  }

  private async ensureHostHistoryBefore(session: AcpSessionState, beforeSeq: number | undefined, limit?: number): Promise<void> {
    if (beforeSeq === undefined || !session.hostHistoryHasMore) return
    const targetCount = limit ?? 1
    for (let page = 0; page < 2 && session.hostHistoryHasMore; page += 1) {
      let count = 0
      for (const entry of session.events) if (entry.event.seq < beforeSeq) count += 1
      if (count >= targetCount || !await this.loadOlderHostPage(session)) break
    }
  }

  private recordSessionCacheSync(session: AcpSessionState, version: number): void {
    this.sessionCacheSync.set(session, { version, eventsRef: session.events, length: session.events.length })
  }

  private restoreCachedSession(session: AcpSessionState, cached: CachedAcpSessionHistory, staleFallback: boolean, cacheVersion?: number): void {
    session.events = cached.events
    session.hydrated = !staleFallback && !cached.stale && !cached.truncated
    session.staleHistory = staleFallback || Boolean(cached.stale) || Boolean(cached.truncated)
    session.hostHistoryHasMore = Boolean(cached.truncated)
    session.hostHistoryOldestSeq = cached.truncated ? cached.events[0]?.event.seq : undefined
    session.blank = cached.blank
    this.restoreCachedMetadata(session, cached)
    this.cacheEventsImages(session.sessionId, session.events)
    if (cacheVersion !== undefined) this.recordSessionCacheSync(session, cacheVersion)
    else this.sessionCacheSync.delete(session)
  }

  private restoreCachedMetadata(session: AcpSessionState, cached: CachedAcpSessionHistory): void {
    if (cached.title !== undefined && (!session.titleOverridden || cached.titleOverridden)) {
      session.title = cached.title
      session.titleOverridden = cached.titleOverridden
      session.titleFromPrompt = cached.titleFromPrompt
    }
    if (cached.selectedModel !== undefined && !this.ctx.selectedModels.has(session.sessionId)) {
      this.ctx.selectedModels.set(session.sessionId, cached.selectedModel)
    }
    if (cached.permissionPreset !== undefined && !this.ctx.selectedPermissions.has(session.sessionId)) {
      this.ctx.selectedPermissions.set(session.sessionId, cached.permissionPreset)
    }
  }

  syncSessionCache(session: AcpSessionState, appendedEvent?: NativeEventEntry, forceFullSync = false): void {
    const metadata = this.buildCachedMetadata(session)
    const synced = this.sessionCacheSync.get(session)
    if (!forceFullSync && synced !== undefined && synced.eventsRef === session.events) {
      if (appendedEvent !== undefined && this.tryAppendCachedEvent(session, appendedEvent, metadata, synced)) return
      if (appendedEvent === undefined && this.tryUpdateCachedMetadata(session, metadata, synced)) return
    }
    const nextVersion = this.ctx.historyCache.set(session.sessionId, { events: session.events, ...metadata })
    this.recordSessionCacheSync(session, nextVersion)
  }

  private buildCachedMetadata(session: AcpSessionState): CachedAcpSessionMetadata {
    const existingHostUpdatedAt = this.ctx.historyCache.getHostUpdatedAt(session.sessionId)
    const selectedModel = this.ctx.selectedModels.get(session.sessionId)
    const permissionPreset = this.ctx.selectedPermissions.get(session.sessionId)
    return {
      blank: session.blank && session.events.length === 0,
      hydrated: Boolean((session.hydrated || session.events.length > 0) && !session.staleHistory),
      stale: Boolean(session.running || session.staleHistory),
      ...(session.hostHistoryHasMore ? { truncated: true } : {}),
      ...(session.title === undefined ? {} : { title: session.title }),
      ...(session.titleOverridden === undefined ? {} : { titleOverridden: session.titleOverridden }),
      ...(session.titleFromPrompt === undefined ? {} : { titleFromPrompt: session.titleFromPrompt }),
      hostUpdatedAt: session.staleHistory && existingHostUpdatedAt !== undefined ? existingHostUpdatedAt : session.updatedAt,
      ...(selectedModel === undefined ? {} : { selectedModel }),
      ...(permissionPreset === undefined ? {} : { permissionPreset }),
    }
  }

  private tryAppendCachedEvent(session: AcpSessionState, appendedEvent: NativeEventEntry, metadata: CachedAcpSessionMetadata, synced: CacheSyncCursor): boolean {
    if (session.events.length === 0 || session.events.length !== synced.length + 1 || session.events[session.events.length - 1] !== appendedEvent) return false
    const priorCount = session.events.length - 1
    const { firstSeq, lastSeq } = cacheSeqBounds(session.events, priorCount)
    const nextVersion = this.ctx.historyCache.appendEvent(session.sessionId, appendedEvent, metadata, synced.version, priorCount, firstSeq, lastSeq)
    if (nextVersion === false) return false
    this.recordSessionCacheSync(session, nextVersion)
    return true
  }

  private tryUpdateCachedMetadata(session: AcpSessionState, metadata: CachedAcpSessionMetadata, synced: CacheSyncCursor): boolean {
    if (session.events.length !== synced.length) return false
    const { firstSeq, lastSeq } = cacheSeqBounds(session.events, session.events.length)
    const nextVersion = this.ctx.historyCache.updateMetadata(session.sessionId, metadata, synced.version, session.events.length, firstSeq, lastSeq)
    if (nextVersion === false) return false
    this.recordSessionCacheSync(session, nextVersion)
    return true
  }

  private async prepareHistoryRequest(request: JsonRecord, preferMaxMessages: boolean) {
    const session = this.ctx.lookupSession(extractSessionId(request))
    if (session === undefined) return undefined
    await this.hydrateSession(session)
    const beforeSeq = optionalInteger(request.beforeSeq)
    const limit = preferMaxMessages
      ? optionalPositiveInteger(request.maxMessages) ?? optionalPositiveInteger(request.limit)
      : optionalPositiveInteger(request.limit) ?? optionalPositiveInteger(request.maxMessages)
    await this.ensureHostHistoryBefore(session, beforeSeq, limit)
    return { session, beforeSeq, limit, throughSeq: optionalInteger(request.throughSeq), turnWindow: normalizeVirtualHistoryTurnWindow(request.turnWindow) }
  }

  async sessionHistory(request: JsonRecord): Promise<unknown> {
    const prepared = await this.prepareHistoryRequest(request, true)
    if (prepared === undefined) return failure('session-not-found', 'The Session was not found.')
    const { session, beforeSeq, limit, throughSeq, turnWindow } = prepared
    if (beforeSeq === undefined) this.ctx.rememberOpenedSession(session.sessionId)
    const projections = {
      asOfSeq: session.projectionSeq ?? -1,
      values: {
        title: session.title ?? acpBackendLabel(this.ctx.backend),
        sessionListMetadata: { blank: session.blank && session.events.length === 0, lastPromptAt: null },
        modelSelection: this.ctx.modelSelectionProjection(session.sessionId),
        permissions: this.ctx.permissionsProjection(session.sessionId),
        imageLimits: acpImageLimits(this.ctx.backend),
        ...(session.agentPreset !== undefined ? { agentPreset: session.agentPreset } : {}),
        ...(session.todos !== undefined ? { todos: session.todos } : {}),
        ...(session.contextUsage !== undefined ? { contextPressure: contextPressureProjection(session.contextUsage) } : {}),
      },
    }
    return wrapHistoryPage(() => {
      const page = this.historyPage(session, {
        beforeSeq, throughSeq, limit, turnWindow,
        extraEnvelopeBytes: utf8JsonByteLength({ events: [], projections }) + 16,
        measureRecordBytes: entry => utf8JsonByteLength(entry) + utf8JsonByteLength({ event: entry.event }) + 1,
      })
      return success({ ...page, events: page.records.map(entry => ({ event: entry.event })), projections })
    })
  }

  async sessionPage(request: JsonRecord): Promise<unknown> {
    const prepared = await this.prepareHistoryRequest(request, false)
    if (prepared === undefined) return failure('session-not-found', 'The Session was not found.')
    const { session, beforeSeq, limit, throughSeq, turnWindow } = prepared
    return wrapHistoryPage(() => {
      const page = this.historyPage(session, { beforeSeq, throughSeq, limit, turnWindow })
      return success({ records: page.records, hasMore: page.hasMore, cursor: page.cursor })
    })
  }

  historyPage(session: AcpSessionState, options: AcpVirtualHistoryOptions = {}) {
    const lastSessionSeq = session.events.at(-1)?.event.seq ?? -1
    const throughSeq = Math.min(options.throughSeq ?? lastSessionSeq, lastSessionSeq)
    const endSeq = Math.min(throughSeq, options.beforeSeq === undefined ? throughSeq : options.beforeSeq - 1)
    const window = endSeq < 0 ? [] : session.events.filter(entry => entry.event.seq <= endSeq)
    let maxTurn = 0
    for (const entry of session.events) {
      if (isRecord(entry.event.data) && typeof entry.event.data.turn === 'number' && entry.event.data.turn > maxTurn) maxTurn = entry.event.data.turn
    }
    const header = { version: 3, id: session.sessionId, createdAt: session.createdAt, cwd: session.cwd, isSeeded: false }
    const baseEnvelopeBytes = utf8JsonByteLength({
      header, cursor: endSeq, nextTurn: maxTurn + 1, records: [], hasMore: true,
      ...(session.running ? { activeTurnId: 'cursor-live' } : {}),
      assistantStream: { revision: 0 },
    }) + (options.extraEnvelopeBytes ?? 0)
    const slice = selectVirtualHistorySlice(window, {
      maxMessages: options.limit, turnWindow: options.turnWindow, countSurfaceMessages: false,
      maxBytes: options.maxBytes ?? VIRTUAL_HISTORY_MAX_BYTES, hardMaxBytes: options.hardMaxBytes,
      envelopeBytes: baseEnvelopeBytes, measureRecordBytes: options.measureRecordBytes,
    })
    return {
      header, cursor: slice.records.at(-1)?.event.seq ?? -1, nextTurn: maxTurn + 1, records: slice.records,
      hasMore: slice.hasMore || Boolean(session.hostHistoryHasMore),
      ...(session.running ? { activeTurnId: 'cursor-live' } : {}),
      assistantStream: { revision: 0 },
    }
  }
}
