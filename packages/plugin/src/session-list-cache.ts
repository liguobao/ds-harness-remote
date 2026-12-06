import { RpcError } from './safe-error.js'
import type { LocalTypertGateway, TypertRpcResult } from './typert-gateway-contract.js'

export const DEFAULT_SESSION_LIST_CACHE_TTL_MS = 30_000
export const DEFAULT_SESSION_LIST_SCAN_TIMEOUT_MS = 60_000

export type SessionListCacheStatus = 'hit' | 'coalesced' | 'miss'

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
}

interface SessionListScanOutcome {
  filteredResult: TypertRpcResult
  workspaceRoots: ReadonlyMap<string, string>
  scannedCount: number
  returnedCount: number
  scanDurationMs: number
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

function trimSessionCatalogRows(endpoint: string | undefined, items: unknown[]): unknown[] {
  if (endpoint !== 'session/list' || items.length <= SESSION_LIST_ROW_BUDGET) return items
  const roots = items.filter(isListableRemoteSession)
  const kept = roots.length > 0 ? roots : items
  return kept.length <= SESSION_LIST_ROW_BUDGET
    ? kept
    : kept.slice().sort((left, right) => updatedAtOf(right) - updatedAtOf(left)).slice(0, SESSION_LIST_ROW_BUDGET)
}

function isListableRemoteSession(session: unknown): boolean {
  return isRecord(session) && session.parentSessionId === undefined && session.origin === undefined
}

function updatedAtOf(session: unknown): number {
  return isRecord(session) && typeof session.updatedAt === 'number' ? session.updatedAt : 0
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
export function filterSessionListProjections(endpoint: string, result: TypertRpcResult): TypertRpcResult
export function filterSessionListProjections(
  resultOrEndpoint: TypertRpcResult | string,
  maybeResult?: TypertRpcResult,
): TypertRpcResult {
  const endpoint = typeof resultOrEndpoint === 'string' ? resultOrEndpoint : undefined
  const result = endpoint === undefined ? resultOrEndpoint as TypertRpcResult : maybeResult!
  if (endpoint !== undefined && endpoint !== 'session/list' && endpoint !== 'session/search') return result
  if (!result || !result.ok) return result
  const filterList = (items: unknown[]): unknown[] => trimSessionCatalogRows(endpoint, items)
    .map(filterSessionProjections)
    .map(withSessionRowTitle)
  if (isRecord(result.value)) {
    let changed = false
    const updated = { ...result.value }
    if (Array.isArray(result.value.items)) {
      updated.items = filterList(result.value.items)
      changed = true
    }
    if (Array.isArray(result.value.sessions)) {
      updated.sessions = filterList(result.value.sessions)
      changed = true
    }
    if (changed) return { ...result, value: updated }
  }
  if (Array.isArray(result.value)) {
    return {
      ...result,
      value: filterList(result.value),
    }
  }
  return result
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
  private readonly lifetime = new AbortController()
  private readonly activeScans = new Set<InFlightSessionListScan>()
  private scanGateway?: LocalTypertGateway
  private ownedPeer?: LocalTypertGateway
  private closed = false
  private epoch = 0
  private minValidEpoch = 0
  private readonly cached = new Map<DefaultSessionListPayloadKey, CachedSessionList>()
  private readonly inFlight = new Map<DefaultSessionListPayloadKey, InFlightSessionListScan>()

  constructor(
    private readonly localGateway?: LocalTypertGateway,
    options: HostSessionListCacheOptions = {},
  ) {
    this.ttlMs = options.ttlMs ?? DEFAULT_SESSION_LIST_CACHE_TTL_MS
    this.scanTimeoutMs = options.scanTimeoutMs ?? DEFAULT_SESSION_LIST_SCAN_TIMEOUT_MS
    this.now = options.now ?? (() => Date.now())
    this.monotonicNow = options.monotonicNow ?? (() => performance.now())
  }

  async get(payload: unknown, signal: AbortSignal): Promise<SessionListLookupResult> {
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
      return {
        result: cached.filteredResult,
        cache: 'hit',
        scannedCount: cached.scannedCount,
        returnedCount: cached.returnedCount,
        scanDurationMs: 0,
      }
    }
    const waiter = this.createWaiterBudget(signal)
    try {
      const existing = this.inFlight.get(key)
      if (existing !== undefined) {
        this.extendScanTimeout(existing)
        try {
          const outcome = await waitWithSignal(existing.promise, waiter.signal)
          return {
            result: outcome.filteredResult,
            cache: 'coalesced',
            scannedCount: outcome.scannedCount,
            returnedCount: outcome.returnedCount,
            scanDurationMs: outcome.scanDurationMs,
          }
        } catch (error) {
          if (!existing.timedOut || waiter.signal.aborted || this.closed) {
            throw error
          }
          const refreshed = this.readValidCache(key)
          if (refreshed !== undefined) {
            return {
              result: refreshed.filteredResult,
              cache: 'hit',
              scannedCount: refreshed.scannedCount,
              returnedCount: refreshed.returnedCount,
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
        const outcome = await waitWithSignal(nextExisting.promise, waiter.signal)
        return {
          result: outcome.filteredResult,
          cache: 'coalesced',
          scannedCount: outcome.scannedCount,
          returnedCount: outcome.returnedCount,
          scanDurationMs: outcome.scanDurationMs,
        }
      }
      const scan = this.startScan(key, payload)
      const outcome = await waitWithSignal(scan.promise, waiter.signal)
      return {
        result: outcome.filteredResult,
        cache: 'miss',
        scannedCount: outcome.scannedCount,
        returnedCount: outcome.returnedCount,
        scanDurationMs: outcome.scanDurationMs,
      }
    } finally {
      waiter.dispose()
    }
  }

  async resolveWorkspaceRoot(sessionId: string, signal: AbortSignal): Promise<string | undefined> {
    signal.throwIfAborted()
    const cachedRoot = this.readValidCache('_request')?.workspaceRoots.get(sessionId)
      ?? this.readValidCache('empty')?.workspaceRoots.get(sessionId)
    if (cachedRoot !== undefined) {
      return cachedRoot
    }
    if (this.closed) return undefined
    const waiter = this.createWaiterBudget(signal)
    try {
      const existing = this.inFlight.get('_request') ?? this.inFlight.get('empty')
      if (existing !== undefined) {
        this.extendScanTimeout(existing)
        try {
          const outcome = await waitWithSignal(existing.promise, waiter.signal)
          signal.throwIfAborted()
          if (existing.key === '_request' || outcome.filteredResult.ok === true) {
            return outcome.workspaceRoots.get(sessionId)
          }
        } catch (error) {
          if (!existing.timedOut || waiter.signal.aborted || this.closed) {
            throw error
          }
        }
        if (this.closed) return undefined
      }
      const nextExisting = this.inFlight.get('_request')
      if (nextExisting !== undefined) {
        this.extendScanTimeout(nextExisting)
        const outcome = await waitWithSignal(nextExisting.promise, waiter.signal)
        signal.throwIfAborted()
        return outcome.workspaceRoots.get(sessionId)
      }
      const scan = this.startScan('_request', { args: { _request: {} } })
      const outcome = await waitWithSignal(scan.promise, waiter.signal)
      signal.throwIfAborted()
      return outcome.workspaceRoots.get(sessionId)
    } finally {
      waiter.dispose()
    }
  }

  invalidate(): void {
    this.minValidEpoch = ++this.epoch
    this.cached.clear()
    this.inFlight.clear()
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
    this.invalidate()
    if (!this.lifetime.signal.aborted) {
      this.lifetime.abort(closeError)
    }
    const peer = this.ownedPeer
    this.ownedPeer = undefined
    this.scanGateway = undefined
    await peer?.dispose?.().catch(() => undefined)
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
      const filteredResult = filterSessionListProjections('session/list', rawResult)
      const returnedCount = countSessionListRows(filteredResult)
      const outcome: SessionListScanOutcome = {
        filteredResult,
        workspaceRoots,
        scannedCount,
        returnedCount,
        scanDurationMs,
      }
      if (!this.closed && rawResult.ok === true && scanEpoch > this.minValidEpoch && this.ttlMs > 0) {
        this.cached.set(key, {
          ...outcome,
          expiresAt: this.now() + this.ttlMs,
        })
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
