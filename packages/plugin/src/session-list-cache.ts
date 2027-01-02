import type { SessionListArchivedFilter } from '@ds-harness-remote/protocol'
import { RpcError } from './safe-error.js'
import type { LocalTypertGateway, TypertRpcResult } from './typert-gateway-contract.js'

export const DEFAULT_SESSION_LIST_CACHE_TTL_MS = 30_000
export const DEFAULT_SESSION_LIST_SCAN_TIMEOUT_MS = 60_000

export type SessionListCacheStatus = 'hit' | 'coalesced' | 'miss'
export type ReadArchivedSessionIds = () => readonly string[] | undefined

export function readArchivedSessionIdsSafe(reader?: ReadArchivedSessionIds): readonly string[] | undefined {
  if (reader === undefined) return undefined
  try {
    const ids = reader()
    return Array.isArray(ids) ? ids : undefined
  } catch {
    return undefined
  }
}

export interface FilterSessionListOptions {
  archivedSessionIds?: readonly string[]
  archivedFilter?: SessionListArchivedFilter
}

export interface SessionListLookupResult {
  result: TypertRpcResult
  cache: SessionListCacheStatus
  scannedCount: number
  returnedCount: number
  scanDurationMs: number
}

export interface HostSessionListCacheOptions {
  ttlMs?: number
  scanTimeoutMs?: number
  now?: () => number
  monotonicNow?: () => number
  readArchivedSessionIds?: ReadArchivedSessionIds
}

export interface SessionListInvalidateOptions {
  /** Also clear durable `sessionId -> workspaceRoot` entries (e.g. `workspace/delete`). */
  clearWorkspaceRoots?: boolean
  /** Evict one removed session from durable workspace roots and block pre-removal scans from resurrecting it. */
  removedSessionId?: string
}

const MAX_KNOWN_WORKSPACE_ROOTS = 8_192
const MAX_REMOVED_SESSION_EPOCHS = 1_024

interface KnownWorkspaceRootEntry {
  cwd: string
  recordedEpoch: number
}

interface SessionListProjectionEntry {
  result: TypertRpcResult
  returnedCount: number
}

interface SessionListScanOutcome {
  sanitizedResult: TypertRpcResult
  workspaceRoots: ReadonlyMap<string, string>
  scannedCount: number
  scanDurationMs: number
  projections: Map<string, SessionListProjectionEntry>
}

interface CachedSessionList extends SessionListScanOutcome {
  expiresAt: number
}

interface InFlightSessionListScan {
  key: DefaultSessionListPayloadKey
  epoch: number
  startedAt: number
  deadlineAt: number
  timedOut: boolean
  waiters: number
  timer?: ReturnType<typeof setTimeout>
  controller: AbortController
  promise: Promise<SessionListScanOutcome>
}

const SESSION_PROJECTION_WHITELIST = new Set([
  'permissions',
  'remoteStatusKnown',
  'codexStatus',
  'inbox',
  'agentTeam',
  'turnOutline',
  'imageLimits',
  'turn',
  'turnState',
  'model',
  'status',
  'activeTurnId',
  'modelSelection',
  'userQuestions',
  'agentPreset',
  'sessionListMetadata',
  'title',
  'sessionTitle',
  'conversationTitle',
  'label',
  'name',
  'summary',
  'metadata',
  'session',
  'data',
  'view',
  'sessionStats',
  'tokenUsage',
  'contextPressure',
  // DSH 0.2.2-rc.4/0.3 moved the subagent roster out of `agentTeam.members`.
  // Clients (DSH Go and the Remote clients) only read the direct children from
  // the `session/list` rows, so these must not fall under the unknown-key cap:
  // a handful of children with real labels already exceeds 4 KiB.
  'subagentCatalog',
  'subagentTiming',
  'subagent',
])

const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor'])
const MAX_WHITELIST_PROJECTION_BYTES = 64 * 1024
const MAX_UNKNOWN_PROJECTION_BYTES = 4096

/**
 * A session catalogue above the client row bound cannot be listed at all: every
 * client validates the shared list against a fixed maximum (2 048 rows today)
 * before it filters by workspace, so one large account blanks the whole Remote
 * surface (measured 5 431 rows, 4 701 of them subagent Sessions). Degrade only
 * when the bound is actually exceeded, and degrade by dropping the rows that no
 * client lists as roots instead of failing the listing.
 */
const SESSION_LIST_ROW_BUDGET = 2_048

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function filterSessionProjections(session: unknown): unknown {
  if (!isRecord(session) || !isRecord(session.projections) || !isRecord(session.projections.values)) {
    return session
  }
  const originalValues = session.projections.values
  const filteredValues: Record<string, unknown> = {}
  let changed = false

  for (const [key, value] of Object.entries(originalValues)) {
    if (DANGEROUS_KEYS.has(key)) {
      changed = true
      continue
    }
    const isWhitelisted = SESSION_PROJECTION_WHITELIST.has(key)
    const limitBytes = isWhitelisted ? MAX_WHITELIST_PROJECTION_BYTES : MAX_UNKNOWN_PROJECTION_BYTES
    try {
      const serialized = JSON.stringify(value)
      if (typeof serialized === 'string' && Buffer.byteLength(serialized, 'utf8') <= limitBytes) {
        filteredValues[key] = value
      } else {
        changed = true
      }
    } catch {
      changed = true
    }
  }

  if (!changed) return session

  return {
    ...session,
    projections: {
      ...session.projections,
      values: filteredValues,
    },
  }
}

function trimSessionCatalogRows(
  endpoint: string | undefined,
  items: unknown[],
  archivedSet?: ReadonlySet<string>,
): unknown[] {
  if (endpoint !== 'session/list' || items.length <= SESSION_LIST_ROW_BUDGET) return items
  const roots = items.filter(isListableRemoteSession)
  const kept = roots.length > 0 ? roots : items
  if (kept.length <= SESSION_LIST_ROW_BUDGET) return kept
  return kept.slice().sort((left, right) => {
    const leftArchived = isArchivedRow(left, archivedSet) ? 1 : 0
    const rightArchived = isArchivedRow(right, archivedSet) ? 1 : 0
    if (leftArchived !== rightArchived) return leftArchived - rightArchived
    return updatedAtOf(right) - updatedAtOf(left)
  }).slice(0, SESSION_LIST_ROW_BUDGET)
}

function isListableRemoteSession(session: unknown): boolean {
  return isRecord(session) && session.parentSessionId === undefined && session.origin === undefined
}

function updatedAtOf(session: unknown): number {
  return isRecord(session) && typeof session.updatedAt === 'number' ? session.updatedAt : 0
}

function normalizeArchivedSet(archivedSessionIds?: readonly string[]): Set<string> {
  if (archivedSessionIds === undefined || archivedSessionIds.length === 0) return new Set()
  const set = new Set<string>()
  for (const id of archivedSessionIds) {
    if (typeof id === 'string' && id.length > 0) set.add(id)
  }
  return set
}

function isArchivedRow(session: unknown, archivedSet?: ReadonlySet<string>): boolean {
  return isRecord(session)
    && typeof session.sessionId === 'string'
    && archivedSet !== undefined
    && archivedSet.has(session.sessionId)
}

function collectArchivedAndSubagentIds(items: unknown[], archivedSet: ReadonlySet<string>): Set<string> {
  const result = new Set<string>()
  if (archivedSet.size === 0) return result
  const rowById = new Map<string, Record<string, unknown>>()
  for (const item of items) {
    if (isRecord(item) && typeof item.sessionId === 'string' && item.sessionId.length > 0 && !rowById.has(item.sessionId)) {
      rowById.set(item.sessionId, item)
    }
  }
  for (const item of items) {
    if (!isRecord(item) || typeof item.sessionId !== 'string' || item.sessionId.length === 0) continue
    if (archivedSet.has(item.sessionId)) {
      result.add(item.sessionId)
      continue
    }
    if (item.origin !== 'subagent') continue
    const visited = new Set<string>([item.sessionId])
    let cursor = typeof item.parentSessionId === 'string' ? item.parentSessionId : undefined
    while (cursor !== undefined && cursor.length > 0 && !visited.has(cursor)) {
      visited.add(cursor)
      if (archivedSet.has(cursor)) {
        result.add(item.sessionId)
        break
      }
      const parent = rowById.get(cursor)
      if (parent === undefined || parent.origin !== 'subagent') break
      cursor = typeof parent.parentSessionId === 'string' ? parent.parentSessionId : undefined
    }
  }
  return result
}

function nonEmptyTitle(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function extractArchivedTitle(session: Record<string, unknown>): string | undefined {
  const topTitle = nonEmptyTitle(session.title)
  if (topTitle !== undefined) return topTitle
  const values = isRecord(session.projections) && isRecord(session.projections.values)
    ? session.projections.values
    : undefined
  if (values === undefined) return undefined
  const directTitle = nonEmptyTitle(values.title)
  if (directTitle !== undefined) return directTitle
  const metadataTitle = isRecord(values.sessionListMetadata) ? nonEmptyTitle(values.sessionListMetadata.title) : undefined
  if (metadataTitle !== undefined) return metadataTitle
  return nonEmptyTitle(values.sessionTitle)
    ?? nonEmptyTitle(values.conversationTitle)
    ?? nonEmptyTitle(values.label)
    ?? nonEmptyTitle(values.name)
}

function stripArchivedSessionProjections(session: unknown): unknown {
  if (!isRecord(session)) return session
  const title = extractArchivedTitle(session)
  const hasTitle = typeof session.title === 'string' && session.title !== ''
  const hasProjectionValues = isRecord(session.projections) && isRecord(session.projections.values)
  if (!hasProjectionValues && (hasTitle || title === undefined)) return session
  return {
    ...session,
    ...(!hasTitle && title !== undefined ? { title } : {}),
    ...(hasProjectionValues
      ? {
          projections: {
            ...(session.projections as Record<string, unknown>),
            values: title === undefined ? {} : { title },
          },
        }
      : {}),
  }
}

function filterArchivedSessionRows(
  endpoint: string | undefined,
  items: unknown[],
  options?: FilterSessionListOptions,
  archivedSet?: ReadonlySet<string>,
  archivedOrSubagentIds?: ReadonlySet<string>,
): unknown[] {
  if (endpoint !== 'session/list') return items
  const archivedFilter = options?.archivedFilter ?? 'all'
  if (archivedFilter === 'all') return items
  if (options?.archivedSessionIds === undefined) {
    return archivedFilter === 'archived' ? [] : items
  }
  const effectiveSet = archivedSet ?? normalizeArchivedSet(options.archivedSessionIds)
  if (archivedFilter === 'archived') {
    return items.filter(session => isArchivedRow(session, effectiveSet))
  }
  if (effectiveSet.size === 0) return items
  const excluded = archivedOrSubagentIds ?? collectArchivedAndSubagentIds(items, effectiveSet)
  return items.filter(item => !isRecord(item) || typeof item.sessionId !== 'string' || !excluded.has(item.sessionId))
}

function transformSessionListResult(result: TypertRpcResult, transform: (items: unknown[]) => unknown[]): TypertRpcResult {
  if (!result || !result.ok) return result
  if (isRecord(result.value)) {
    let changed = false
    const updated = { ...result.value }
    if (Array.isArray(result.value.items)) {
      updated.items = transform(result.value.items)
      changed = true
    }
    if (Array.isArray(result.value.sessions)) {
      updated.sessions = transform(result.value.sessions)
      changed = true
    }
    if (changed) return { ...result, value: updated }
  }
  if (Array.isArray(result.value)) {
    return {
      ...result,
      value: transform(result.value),
    }
  }
  return result
}

/**
 * Harness 0.2.2 dropped the top-level `title` from SessionSummary rows; the
 * durable title stays in the projection block, so Remote lists render blank
 * names unless the Host lifts it back onto the row.
 */
function withSessionRowTitle(session: unknown): unknown {
  if (!isRecord(session) || (typeof session.title === 'string' && session.title !== '')) return session
  const values = isRecord(session.projections) ? session.projections.values : undefined
  const title = isRecord(values) ? values.title : undefined
  return typeof title === 'string' && title !== '' ? { ...session, title } : session
}

export function filterSessionListProjections(result: TypertRpcResult): TypertRpcResult
export function filterSessionListProjections(
  endpoint: string,
  result: TypertRpcResult,
  options?: FilterSessionListOptions,
): TypertRpcResult
export function filterSessionListProjections(
  resultOrEndpoint: TypertRpcResult | string,
  maybeResult?: TypertRpcResult,
  options?: FilterSessionListOptions,
): TypertRpcResult {
  const endpoint = typeof resultOrEndpoint === 'string' ? resultOrEndpoint : undefined
  const result = endpoint === undefined ? resultOrEndpoint as TypertRpcResult : maybeResult!
  if (endpoint !== undefined && endpoint !== 'session/list' && endpoint !== 'session/search') return result
  const archivedSet = options?.archivedSessionIds === undefined ? undefined : normalizeArchivedSet(options.archivedSessionIds)
  return transformSessionListResult(result, items => {
    const archivedOrSubagentIds = endpoint === 'session/list' && archivedSet !== undefined && archivedSet.size > 0
      ? collectArchivedAndSubagentIds(items, archivedSet)
      : undefined
    const filtered = trimSessionCatalogRows(
      endpoint,
      filterArchivedSessionRows(endpoint, items, options, archivedSet, archivedOrSubagentIds),
      archivedSet,
    )
      .map(filterSessionProjections)
      .map(withSessionRowTitle)
    return archivedOrSubagentIds !== undefined && archivedOrSubagentIds.size > 0
      ? filtered.map(item => isRecord(item) && typeof item.sessionId === 'string' && archivedOrSubagentIds.has(item.sessionId)
          ? stripArchivedSessionProjections(item)
          : item)
      : filtered
  })
}

// Opt-in directory view. Keep the search corpus and model/queue/child data
// verbatim. Clients fetch usage, editor and plugin details on session open.
const DIRECTORY_PROJECTIONS = new Set([
  'title', 'sessionListMetadata', 'turnOutline', 'inbox', 'agentTeam',
  'subagentCatalog', 'subagentTiming', 'subagent', 'modelSelection', 'model',
  'agentPreset', 'remoteStatusKnown', 'status', 'codexStatus', 'activeTurnId',
  'turnState', 'conversationContinuation', 'permissions', 'userQuestions',
])

function directoryTitle(record: Record<string, unknown>): string | undefined {
  return nonEmptyTitle(record.title)
    ?? nonEmptyTitle(record.sessionTitle)
    ?? nonEmptyTitle(record.conversationTitle)
    ?? nonEmptyTitle(record.label)
    ?? nonEmptyTitle(record.name)
}

// Match the title sources in app-core/screens/session-title before dropping
// the surrounding detail objects. Only inspect the sanitized, filtered row.
function compactDirectoryTitle(row: Record<string, unknown>, values: Record<string, unknown>): string | undefined {
  const metadata = values.sessionListMetadata
  const title = (isRecord(metadata) ? nonEmptyTitle(metadata.title) : undefined) ?? directoryTitle(values)
  if (title !== undefined) return title
  for (const [key, candidate] of Object.entries(values)) {
    if (/title/i.test(key) && typeof candidate === 'string' && candidate.trim()) return candidate
  }
  for (const key of ['summary', 'metadata', 'session', 'data', 'view', 'subagent', 'descriptor']) {
    const nested = values[key]
    const nestedTitle = isRecord(nested) ? directoryTitle(nested) : undefined
    if (nestedTitle !== undefined) return nestedTitle
  }
  return nonEmptyTitle(row.name) ?? nonEmptyTitle(row.label) ?? nonEmptyTitle(row.title)
}

/** Project a sanitized, archive-filtered row before measuring its final wire size. */
export function compactSessionListRow(row: unknown): unknown {
  if (!isRecord(row) || !isRecord(row.projections) || !isRecord(row.projections.values)) return row
  const values = Object.fromEntries(
    Object.entries(row.projections.values).filter(([key]) => DIRECTORY_PROJECTIONS.has(key)),
  )
  // Some clients read only the projection title, others use the row title.
  if (!nonEmptyTitle(values.title)) {
    const title = compactDirectoryTitle(row, row.projections.values)
    if (title !== undefined) values.title = title
  }
  // A text summary may encode a handoff preview. Leave it as a summary
  // for the client's preview parser instead of exposing it as a raw title.
  if (typeof row.projections.values.summary === 'string') values.summary = row.projections.values.summary
  return { ...row, projections: { ...row.projections, values } }
}

/** The standard list keeps its original envelope and row budget. */
export function compactSessionList(result: TypertRpcResult): TypertRpcResult {
  return transformSessionListResult(result, rows => rows.map(compactSessionListRow))
}

function sanitizeSessionListResult(result: TypertRpcResult): TypertRpcResult {
  return transformSessionListResult(result, items => items
    .map(filterSessionProjections)
    .map(withSessionRowTitle))
}

function projectSessionListResult(
  sanitizedResult: TypertRpcResult,
  options?: FilterSessionListOptions,
): TypertRpcResult {
  const archivedSet = options?.archivedSessionIds === undefined ? undefined : normalizeArchivedSet(options.archivedSessionIds)
  return transformSessionListResult(sanitizedResult, items => {
    const archivedOrSubagentIds = archivedSet !== undefined && archivedSet.size > 0
      ? collectArchivedAndSubagentIds(items, archivedSet)
      : undefined
    const projected = trimSessionCatalogRows(
      'session/list',
      filterArchivedSessionRows('session/list', items, options, archivedSet, archivedOrSubagentIds),
      archivedSet,
    )
    return archivedOrSubagentIds !== undefined && archivedOrSubagentIds.size > 0
      ? projected.map(item => isRecord(item) && typeof item.sessionId === 'string' && archivedOrSubagentIds.has(item.sessionId)
          ? stripArchivedSessionProjections(item)
          : item)
      : projected
  })
}

function extractSessionRows(result: TypertRpcResult): unknown[] {
  if (!result || !result.ok) return []
  if (isRecord(result.value)) {
    if (Array.isArray(result.value.items)) return result.value.items
    if (Array.isArray(result.value.sessions)) return result.value.sessions
    return []
  }
  return Array.isArray(result.value) ? result.value : []
}

export function countSessionListRows(result: TypertRpcResult): number {
  return extractSessionRows(result).length
}

export type DefaultSessionListPayloadKey = 'empty' | '_request'

/**
 * Only cache canonical zero-filter `session/list` requests so capability probes
 * and future scoped/paginated parameters pass straight through. Keep `'empty'`
 * (`{ args: {} }`) and `'_request'` (`{ args: { _request: {} } }`) isolated so
 * strict Typert gateways rejecting one shape never poison or bypass the other.
 */
export function defaultSessionListPayloadKey(payload: unknown): DefaultSessionListPayloadKey | undefined {
  if (!isRecord(payload)) return undefined
  const topKeys = Object.keys(payload)
  if (topKeys.length !== 1 || topKeys[0] !== 'args') return undefined
  const args = payload.args
  if (!isRecord(args)) return undefined
  const argKeys = Object.keys(args)
  if (argKeys.length === 0) return 'empty'
  if (argKeys.length !== 1 || argKeys[0] !== '_request') return undefined
  const inner = args._request
  return isRecord(inner) && Object.keys(inner).length === 0 ? '_request' : undefined
}

export function isDefaultSessionListPayload(payload: unknown): boolean {
  return defaultSessionListPayloadKey(payload) !== undefined
}

/**
 * Runtime-level short-TTL cache and single-flight coordinator for unfiltered
 * `session/list` scans across connected clients and Host workspace checks.
 */
export class HostSessionListCache {
  private readonly ttlMs: number
  private readonly scanTimeoutMs: number
  private readonly now: () => number
  private readonly monotonicNow: () => number
  private readonly readArchivedSessionIds?: ReadArchivedSessionIds
  private readonly lifetime = new AbortController()
  private readonly activeScans = new Set<InFlightSessionListScan>()
  private readonly pendingWaiterScans = new Set<InFlightSessionListScan>()
  private scanGateway?: LocalTypertGateway
  private ownedPeer?: LocalTypertGateway
  private closed = false
  private epoch = 0
  private minValidEpoch = 0
  private minValidWorkspaceRootsEpoch = 0
  private lastAuthoritativeCompleteScanEpoch = 0
  private readonly cached = new Map<DefaultSessionListPayloadKey, CachedSessionList>()
  private readonly inFlight = new Map<DefaultSessionListPayloadKey, InFlightSessionListScan>()
  private readonly knownWorkspaceRoots = new Map<string, KnownWorkspaceRootEntry>()
  private readonly removedSessionEpochs = new Map<string, number>()

  constructor(
    private readonly localGateway?: LocalTypertGateway,
    options: HostSessionListCacheOptions = {},
  ) {
    this.ttlMs = options.ttlMs ?? DEFAULT_SESSION_LIST_CACHE_TTL_MS
    this.scanTimeoutMs = options.scanTimeoutMs ?? DEFAULT_SESSION_LIST_SCAN_TIMEOUT_MS
    this.now = options.now ?? (() => Date.now())
    this.monotonicNow = options.monotonicNow ?? (() => performance.now())
    this.readArchivedSessionIds = options.readArchivedSessionIds
  }

  async get(
    payload: unknown,
    signal: AbortSignal,
    archivedFilter: SessionListArchivedFilter = 'all',
  ): Promise<SessionListLookupResult> {
    signal.throwIfAborted()
    if (this.closed) {
      throw new DOMException('The session list cache is closed.', 'AbortError')
    }
    const key = defaultSessionListPayloadKey(payload)
    if (key === undefined) {
      throw new RpcError('INVALID_MESSAGE', 'Only canonical default session/list payloads can be cached.')
    }
    const cached = this.readValidCache(key)
    if (cached !== undefined) {
      const projected = this.projectOutcome(cached, archivedFilter)
      return {
        result: projected.result,
        cache: 'hit',
        scannedCount: cached.scannedCount,
        returnedCount: projected.returnedCount,
        scanDurationMs: 0,
      }
    }
    const waiter = this.createWaiterBudget(signal)
    try {
      const existing = this.inFlight.get(key)
      if (existing !== undefined) {
        this.extendScanTimeout(existing)
        try {
          const outcome = await this.awaitScan(existing, waiter.signal)
          const projected = this.projectOutcome(outcome, archivedFilter)
          return {
            result: projected.result,
            cache: 'coalesced',
            scannedCount: outcome.scannedCount,
            returnedCount: projected.returnedCount,
            scanDurationMs: outcome.scanDurationMs,
          }
        } catch (error) {
          if (!existing.timedOut || waiter.signal.aborted || this.closed) {
            throw error
          }
          const refreshed = this.readValidCache(key)
          if (refreshed !== undefined) {
            const projected = this.projectOutcome(refreshed, archivedFilter)
            return {
              result: projected.result,
              cache: 'hit',
              scannedCount: refreshed.scannedCount,
              returnedCount: projected.returnedCount,
              scanDurationMs: 0,
            }
          }
        }
      }
      if (this.closed) {
        throw new DOMException('The session list cache is closed.', 'AbortError')
      }
      const nextExisting = this.inFlight.get(key)
      if (nextExisting !== undefined) {
        this.extendScanTimeout(nextExisting)
        const outcome = await this.awaitScan(nextExisting, waiter.signal)
        const projected = this.projectOutcome(outcome, archivedFilter)
        return {
          result: projected.result,
          cache: 'coalesced',
          scannedCount: outcome.scannedCount,
          returnedCount: projected.returnedCount,
          scanDurationMs: outcome.scanDurationMs,
        }
      }
      const scan = this.startScan(key, payload)
      const outcome = await this.awaitScan(scan, waiter.signal)
      const projected = this.projectOutcome(outcome, archivedFilter)
      return {
        result: projected.result,
        cache: 'miss',
        scannedCount: outcome.scannedCount,
        returnedCount: projected.returnedCount,
        scanDurationMs: outcome.scanDurationMs,
      }
    } finally {
      waiter.dispose()
    }
  }

  /** Record a Host-authoritative `sessionId -> cwd` mapping observed from live Host events. */
  recordWorkspaceRoot(sessionId: unknown, cwd: unknown): void {
    if (this.closed) return
    if (typeof sessionId !== 'string' || sessionId.length === 0) return
    if (typeof cwd !== 'string' || cwd.length === 0) return
    const recordedEpoch = ++this.epoch
    this.setKnownWorkspaceRoot(sessionId, cwd, recordedEpoch, true)
  }

  async resolveWorkspaceRoot(sessionId: string, signal: AbortSignal): Promise<string | undefined> {
    signal.throwIfAborted()
    const cachedRoot = this.readKnownWorkspaceRoot(sessionId)
    if (cachedRoot !== undefined) {
      return cachedRoot
    }
    if (this.closed) return undefined
    const waiter = this.createWaiterBudget(signal)
    try {
      const existing = this.inFlight.get('_request')
        ?? this.inFlight.get('empty')
        ?? this.findReusableWorkspaceScan()
      if (existing !== undefined) {
        this.extendScanTimeout(existing)
        try {
          const { ok, root } = await this.awaitScanForWorkspaceRoot(existing, sessionId, waiter.signal)
          signal.throwIfAborted()
          if (existing.key === '_request' || ok) {
            if (root !== undefined) return root
            if (existing.epoch > this.minValidEpoch) {
              return undefined
            }
          }
        } catch (error) {
          if ((!existing.timedOut && !existing.controller.signal.aborted) || waiter.signal.aborted || this.closed) {
            throw error
          }
        }
        if (this.closed) return undefined
        const afterExisting = this.readKnownWorkspaceRoot(sessionId)
        if (afterExisting !== undefined) return afterExisting
      }
      const nextExisting = this.inFlight.get('_request')
      if (nextExisting !== undefined) {
        this.extendScanTimeout(nextExisting)
        const { root } = await this.awaitScanForWorkspaceRoot(nextExisting, sessionId, waiter.signal)
        signal.throwIfAborted()
        return root
      }
      const scan = this.startScan('_request', { args: { _request: {} } })
      const { root } = await this.awaitScanForWorkspaceRoot(scan, sessionId, waiter.signal)
      signal.throwIfAborted()
      return root
    } finally {
      waiter.dispose()
    }
  }

  invalidate(options?: SessionListInvalidateOptions): void {
    this.minValidEpoch = ++this.epoch
    this.cached.clear()
    this.inFlight.clear()
    if (options?.clearWorkspaceRoots === true) {
      this.minValidWorkspaceRootsEpoch = this.epoch
      this.knownWorkspaceRoots.clear()
      this.removedSessionEpochs.clear()
    } else if (typeof options?.removedSessionId === 'string' && options.removedSessionId.length > 0) {
      this.knownWorkspaceRoots.delete(options.removedSessionId)
      if (this.activeScans.size > 0 || this.pendingWaiterScans.size > 0) {
        this.recordRemovedSessionEpoch(options.removedSessionId, this.epoch)
      }
    }
    for (const scan of this.activeScans) {
      this.abortIfOrphanedInvalidated(scan)
    }
    this.pruneObsoleteRemovedSessionEpochs()
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const closeError = new DOMException('The session list cache is closed.', 'AbortError')
    for (const scan of this.activeScans) {
      if (scan.timer !== undefined) {
        clearTimeout(scan.timer)
        scan.timer = undefined
      }
      if (!scan.controller.signal.aborted) {
        scan.controller.abort(closeError)
      }
    }
    this.activeScans.clear()
    this.pendingWaiterScans.clear()
    this.invalidate({ clearWorkspaceRoots: true })
    if (!this.lifetime.signal.aborted) {
      this.lifetime.abort(closeError)
    }
    const peer = this.ownedPeer
    this.ownedPeer = undefined
    this.scanGateway = undefined
    await peer?.dispose?.().catch(() => undefined)
  }

  private projectOutcome(
    outcome: SessionListScanOutcome,
    archivedFilter: SessionListArchivedFilter,
  ): SessionListProjectionEntry {
    const archivedSessionIds = readArchivedSessionIdsSafe(this.readArchivedSessionIds)
    const projectionKey = archivedSessionIds === undefined
      ? `${archivedFilter}:undefined`
      : `${archivedFilter}:${archivedSessionIds.length}:${archivedSessionIds.join('\u0000')}`
    const hit = outcome.projections.get(projectionKey)
    if (hit !== undefined) return hit
    const result = projectSessionListResult(outcome.sanitizedResult, { archivedSessionIds, archivedFilter })
    const entry: SessionListProjectionEntry = {
      result,
      returnedCount: countSessionListRows(result),
    }
    if (outcome.projections.size >= 8) {
      outcome.projections.clear()
    }
    outcome.projections.set(projectionKey, entry)
    return entry
  }

  private extractAllowedScanRoot(
    outcome: SessionListScanOutcome,
    sessionId: string,
    scanEpoch: number,
  ): string | undefined {
    const known = this.knownWorkspaceRoots.get(sessionId)
    if (known !== undefined && known.recordedEpoch > scanEpoch) {
      return this.readKnownWorkspaceRoot(sessionId)
    }
    const allowed = scanEpoch > this.minValidWorkspaceRootsEpoch
      && scanEpoch >= this.lastAuthoritativeCompleteScanEpoch
      && (this.removedSessionEpochs.get(sessionId) ?? 0) < scanEpoch
    return (allowed ? outcome.workspaceRoots.get(sessionId) : undefined)
      ?? this.readKnownWorkspaceRoot(sessionId)
  }

  private readKnownWorkspaceRoot(sessionId: string): string | undefined {
    const known = this.knownWorkspaceRoots.get(sessionId)
    if (known === undefined) return undefined
    this.knownWorkspaceRoots.delete(sessionId)
    this.knownWorkspaceRoots.set(sessionId, known)
    return known.cwd
  }

  private setKnownWorkspaceRoot(sessionId: string, cwd: string, recordedEpoch: number, clearRemoval: boolean): void {
    if (clearRemoval) this.removedSessionEpochs.delete(sessionId)
    this.knownWorkspaceRoots.delete(sessionId)
    this.knownWorkspaceRoots.set(sessionId, { cwd, recordedEpoch })
    while (this.knownWorkspaceRoots.size > MAX_KNOWN_WORKSPACE_ROOTS) {
      const oldest = this.knownWorkspaceRoots.keys().next().value
      if (oldest === undefined) break
      this.knownWorkspaceRoots.delete(oldest)
    }
  }

  private recordRemovedSessionEpoch(sessionId: string, epoch: number): void {
    this.pruneObsoleteRemovedSessionEpochs()
    this.removedSessionEpochs.delete(sessionId)
    this.removedSessionEpochs.set(sessionId, epoch)
    while (this.removedSessionEpochs.size > MAX_REMOVED_SESSION_EPOCHS) {
      const oldest = this.removedSessionEpochs.entries().next().value
      if (oldest === undefined) break
      const [evictedId, evictedEpoch] = oldest
      this.removedSessionEpochs.delete(evictedId)
      // Fail-closed: never drop a removal tombstone that an active scan could
      // still rely on without fencing every scan at or before that epoch.
      if (evictedEpoch > this.minValidWorkspaceRootsEpoch) {
        this.minValidWorkspaceRootsEpoch = evictedEpoch
      }
    }
  }

  private pruneObsoleteRemovedSessionEpochs(): void {
    if (this.removedSessionEpochs.size === 0) return
    let minActiveScanEpoch = Infinity
    for (const scan of this.activeScans) {
      if (scan.epoch < minActiveScanEpoch) minActiveScanEpoch = scan.epoch
    }
    for (const scan of this.pendingWaiterScans) {
      if (scan.epoch < minActiveScanEpoch) minActiveScanEpoch = scan.epoch
    }
    if (!Number.isFinite(minActiveScanEpoch)) {
      this.removedSessionEpochs.clear()
      return
    }
    for (const [sessionId, removedEpoch] of [...this.removedSessionEpochs.entries()]) {
      if (removedEpoch < minActiveScanEpoch || removedEpoch <= this.minValidWorkspaceRootsEpoch) {
        this.removedSessionEpochs.delete(sessionId)
      }
    }
  }

  private reconcileWorkspaceRootsFromScan(
    workspaceRoots: Map<string, string>,
    scanEpoch: number,
    isAuthoritativeComplete: boolean,
  ): void {
    if (
      this.closed
      || scanEpoch <= this.minValidWorkspaceRootsEpoch
      || scanEpoch < this.lastAuthoritativeCompleteScanEpoch
    ) {
      workspaceRoots.clear()
      return
    }
    if (isAuthoritativeComplete && scanEpoch > this.lastAuthoritativeCompleteScanEpoch) {
      this.lastAuthoritativeCompleteScanEpoch = scanEpoch
    }
    for (const [sessionId, cwd] of [...workspaceRoots.entries()]) {
      if ((this.removedSessionEpochs.get(sessionId) ?? 0) >= scanEpoch) {
        workspaceRoots.delete(sessionId)
        continue
      }
      const existing = this.knownWorkspaceRoots.get(sessionId)
      if (existing !== undefined && existing.recordedEpoch > scanEpoch) continue
      this.setKnownWorkspaceRoot(sessionId, cwd, scanEpoch, false)
    }
    if (!isAuthoritativeComplete) return
    for (const [sessionId, entry] of [...this.knownWorkspaceRoots.entries()]) {
      if (entry.recordedEpoch <= scanEpoch && !workspaceRoots.has(sessionId)) {
        this.knownWorkspaceRoots.delete(sessionId)
      }
    }
  }

  private findReusableWorkspaceScan(): InFlightSessionListScan | undefined {
    let best: InFlightSessionListScan | undefined
    for (const scan of this.activeScans) {
      if (
        scan.timedOut
        || scan.controller.signal.aborted
        || scan.epoch <= this.minValidWorkspaceRootsEpoch
        || scan.epoch < this.lastAuthoritativeCompleteScanEpoch
      ) {
        continue
      }
      if (best === undefined) {
        best = scan
        continue
      }
      if (scan.key === '_request' && best.key !== '_request') {
        best = scan
      } else if (scan.key === best.key && scan.epoch > best.epoch) {
        best = scan
      }
    }
    return best
  }

  private async awaitScan(scan: InFlightSessionListScan, signal: AbortSignal): Promise<SessionListScanOutcome> {
    scan.waiters += 1
    try {
      return await waitWithSignal(scan.promise, signal)
    } finally {
      scan.waiters -= 1
      if (scan.waiters === 0) this.pendingWaiterScans.delete(scan)
      this.abortIfOrphanedInvalidated(scan)
      this.pruneObsoleteRemovedSessionEpochs()
    }
  }

  private async awaitScanForWorkspaceRoot(
    scan: InFlightSessionListScan,
    sessionId: string,
    signal: AbortSignal,
  ): Promise<{ ok: boolean; root: string | undefined }> {
    scan.waiters += 1
    this.pendingWaiterScans.add(scan)
    try {
      const outcome = await waitWithSignal(scan.promise, signal)
      return {
        ok: outcome.sanitizedResult.ok === true,
        root: this.extractAllowedScanRoot(outcome, sessionId, scan.epoch),
      }
    } finally {
      scan.waiters -= 1
      if (scan.waiters === 0) this.pendingWaiterScans.delete(scan)
      this.abortIfOrphanedInvalidated(scan)
      this.pruneObsoleteRemovedSessionEpochs()
    }
  }

  private abortIfOrphanedInvalidated(scan: InFlightSessionListScan): void {
    if (scan.waiters > 0 || scan.epoch > this.minValidEpoch || scan.controller.signal.aborted) return
    if (this.inFlight.get(scan.key) === scan) {
      this.inFlight.delete(scan.key)
    }
    scan.controller.abort(new DOMException('The session list scan was superseded.', 'AbortError'))
  }

  private readValidCache(key: DefaultSessionListPayloadKey): CachedSessionList | undefined {
    const entry = this.cached.get(key)
    if (entry === undefined) return undefined
    if (entry.expiresAt > this.now()) return entry
    this.cached.delete(key)
    return undefined
  }

  private ensureGateway(): LocalTypertGateway {
    if (this.closed || this.localGateway?.supportsCarrier !== true) {
      throw new RpcError('HARNESS_UNAVAILABLE', 'The Host Harness gateway is unavailable.')
    }
    if (this.scanGateway !== undefined) return this.scanGateway
    const peer = this.localGateway.createPeer?.({ interactions: 'none' })
    if (peer !== undefined && peer !== this.localGateway) {
      this.ownedPeer = peer
      this.scanGateway = peer
    } else {
      this.scanGateway = this.localGateway
    }
    return this.scanGateway
  }

  private armScanTimer(scan: InFlightSessionListScan, delayMs: number): void {
    if (scan.timer !== undefined) {
      clearTimeout(scan.timer)
    }
    scan.timer = setTimeout(() => {
      scan.timer = undefined
      scan.timedOut = true
      if (this.inFlight.get(scan.key) === scan) {
        this.inFlight.delete(scan.key)
      }
      if (!scan.controller.signal.aborted) {
        scan.controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
      }
    }, Math.max(0, delayMs))
    scan.timer.unref?.()
  }

  private extendScanTimeout(scan: InFlightSessionListScan): void {
    if (this.closed || scan.timedOut || scan.controller.signal.aborted) return
    const now = this.monotonicNow()
    const maxDeadline = scan.startedAt + this.scanTimeoutMs * 2
    const desiredDeadline = Math.min(now + this.scanTimeoutMs, maxDeadline)
    if (desiredDeadline <= scan.deadlineAt) return
    scan.deadlineAt = desiredDeadline
    this.armScanTimer(scan, desiredDeadline - now)
  }

  private createWaiterBudget(signal: AbortSignal): { signal: AbortSignal; dispose: () => void } {
    const controller = new AbortController()
    const timer = setTimeout(() => {
      if (!controller.signal.aborted) {
        controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
      }
    }, this.scanTimeoutMs)
    timer.unref?.()
    return {
      signal: AbortSignal.any([signal, controller.signal]),
      dispose: () => clearTimeout(timer),
    }
  }

  private startScan(key: DefaultSessionListPayloadKey, payload: unknown): InFlightSessionListScan {
    const gateway = this.ensureGateway()
    const scanEpoch = ++this.epoch
    const controller = new AbortController()
    const scanSignal = AbortSignal.any([this.lifetime.signal, controller.signal])
    const scanStartedAt = this.monotonicNow()
    const scan: InFlightSessionListScan = {
      key,
      epoch: scanEpoch,
      startedAt: scanStartedAt,
      deadlineAt: scanStartedAt + this.scanTimeoutMs,
      timedOut: false,
      waiters: 0,
      controller,
      promise: Promise.resolve() as unknown as Promise<SessionListScanOutcome>,
    }
    this.activeScans.add(scan)
    this.armScanTimer(scan, this.scanTimeoutMs)
    scan.promise = (async (): Promise<SessionListScanOutcome> => {
      const rawResult = await gateway.dispatch('session/list', payload, scanSignal)
      const scanDurationMs = Math.max(0, Math.round(this.monotonicNow() - scanStartedAt))
      const rawRows = extractSessionRows(rawResult)
      const scannedCount = rawRows.length
      const workspaceRoots = buildWorkspaceRoots(rawRows)
      const sanitizedResult = sanitizeSessionListResult(rawResult)
      const outcome: SessionListScanOutcome = {
        sanitizedResult,
        workspaceRoots,
        scannedCount,
        scanDurationMs,
        projections: new Map(),
      }
      if (!this.closed && rawResult.ok === true) {
        const isAuthoritativeComplete = scanEpoch > this.minValidEpoch
        this.reconcileWorkspaceRootsFromScan(workspaceRoots, scanEpoch, isAuthoritativeComplete)
        if (isAuthoritativeComplete && this.ttlMs > 0) {
          this.cached.set(key, {
            ...outcome,
            expiresAt: this.now() + this.ttlMs,
          })
        }
      }
      return outcome
    })().finally(() => {
      if (scan.timer !== undefined) {
        clearTimeout(scan.timer)
        scan.timer = undefined
      }
      this.activeScans.delete(scan)
      if (this.inFlight.get(key) === scan) {
        this.inFlight.delete(key)
      }
      this.pruneObsoleteRemovedSessionEpochs()
    })
    void scan.promise.catch(() => undefined)
    this.inFlight.set(key, scan)
    return scan
  }
}

function buildWorkspaceRoots(rows: readonly unknown[]): Map<string, string> {
  const roots = new Map<string, string>()
  for (const row of rows) {
    if (!isRecord(row) || typeof row.sessionId !== 'string' || row.sessionId.length === 0) continue
    if (typeof row.cwd !== 'string' || row.cwd.length === 0) continue
    if (!roots.has(row.sessionId)) {
      roots.set(row.sessionId, row.cwd)
    }
  }
  return roots
}

function waitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}
