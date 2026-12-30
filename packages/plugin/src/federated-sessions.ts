import { openRemoteTerminal } from './terminal-carrier-compat.js'
import { ClientModeError } from './client-runtime-contract.js'
import type {
  RemoteTypertGatewayTarget,
  TypertGatewayRequest,
  TypertRpcResult,
} from './typert-gateway-contract.js'

/**
 * Read-only federation of native DSH Sessions and Workspaces from authorized
 * Remote Hosts. The router presents a composite view to the local Web client
 * without changing the Gateway's selected Host.
 */

type JsonRecord = Record<string, unknown>

/** The local UI-facing identity of one Host whose native Sessions are projected locally. */
export interface FederatedHost {
  readonly deviceId: string
  readonly name: string
  readonly prefix: string
  /** Native DSH Workspace ids to project; absent means the whole Host. */
  readonly workspaceIds?: ReadonlySet<string>
  /** A Codex/ACP virtual Harness exposing only its selected Workspace. */
  readonly virtual?: boolean
}

/** Per-request Remote access. Each operation owns its own pooled peer lease. */
export interface FederatedSessionTransport {
  invoke(deviceId: string, request: TypertGatewayRequest): Promise<unknown>
  dispatch(deviceId: string, endpoint: string, payload: unknown, signal: AbortSignal): Promise<TypertRpcResult>
  open(deviceId: string, endpoint: string, payload: unknown, signal: AbortSignal): Promise<AsyncIterable<unknown>>
}

export interface FederatedSessionsOptions {
  onRemoteFailure?: (operation: string, host: FederatedHost, error: unknown) => void
}

interface FederatedCatalog {
  sessions: JsonRecord[]
  workspaces: JsonRecord[]
  archivedSessionIds: string[]
  pinnedSessionIds: string[]
  workspacesLoaded: boolean
  sessionsLoaded: boolean
}

interface RemoteEventRoute {
  readonly host: FederatedHost
  readonly remoteClientId: string
  readonly remoteEventId: string
}

interface RoutedIds {
  readonly host: FederatedHost
  readonly matched: string
}

const SCOPED_ID_PREFIX = 'remote~'
const FEDERATION_CATALOG_TIMEOUT_MS = 8_000
const FEDERATION_WORKSPACE_REFRESH_WAIT_MS = 1_000
const FEDERATION_REFRESH_COOLDOWN_MS = 15_000
const SESSION_LIST_MAX_ROWS = 2_048
const EVENT_QUEUE_MAX_FRAMES = 256
const EVENT_QUEUE_MAX_BYTES = 4 * 1024 * 1024
const eventQueueEncoder = new TextEncoder()
function encodedFrameBytes(value: unknown): number {
  return eventQueueEncoder.encode(JSON.stringify(value) ?? '').byteLength
}
const ARRAY_ID_FIELDS = new Set([
  'sessionIds', 'archivedSessionIds', 'pinnedSessionIds', 'workspaceIds', 'agentIds',
])
const ID_FIELDS = new Set([
  'sessionId', 'parentId', 'parentSessionId', 'childSessionId', 'parentSession', 'sourceSessionId',
  'requestedSessionId', 'resumeSessionId', 'beforeSessionId', 'targetSessionId',
  'agentId', 'parentAgentId', 'childAgentId', 'builtAgentId', 'workspaceId',
  'beforeWorkspaceId', 'requestedWorkspaceId', 'workspaceFileScopeId',
])
/**
 * These fields carry user data or opaque model/tool values. Their nested ID-like
 * keys are content, not protocol references and must not be rewritten.
 */
const OPAQUE_VALUE_FIELDS = new Set([
  'content', 'input', 'output', 'result', 'arguments', 'messages', 'parts',
  'projections', 'values', 'assistantStream',
])
const ROUTING_FIELDS_ARE_OPAQUE = new Set([...OPAQUE_VALUE_FIELDS, 'data'])
const REMOTE_EVENT_EMITS = new Set([
  'api-session/added', 'api-session/removed', 'api-session/status',
  'api-session/activity', 'api-session/error',
])
const REMOTE_EVENT_WATERFALLS = new Set([
  'approval/request', 'user-questions/request',
])

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * True only for JSON-like plain objects. Typed arrays and other class
 * instances (Uint8Array binary file data, Date, Map, ...) are opaque content
 * and must never be walked with Object.entries.
 */
function isPlainRecord(value: unknown): value is JsonRecord {
  if (!isRecord(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function record(value: unknown, message: string): JsonRecord {
  if (!isRecord(value)) throw new Error(message)
  return value
}

function stringArray(value: unknown, message: string): string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new Error(message)
  return value as string[]
}

function scopedId(host: FederatedHost, value: string): string {
  return `${host.prefix}${value}`
}

/** Keep the `~` separator out of the encoded device id (RFC 3986 leaves `~` unescaped). */
function encodeHostId(deviceId: string): string {
  return encodeURIComponent(deviceId).replace(/~/g, '%7E')
}

function nativeId(host: FederatedHost, value: string): string {
  return value.startsWith(host.prefix) ? value.slice(host.prefix.length) : value
}

function mapValue(
  value: unknown,
  key: string | undefined,
  mapString: (value: string, key: string) => string,
): unknown {
  if (typeof value === 'string') return key !== undefined && ID_FIELDS.has(key) ? mapString(value, key) : value
  if (Array.isArray(value)) {
    const mapsArrayItems = key !== undefined && ARRAY_ID_FIELDS.has(key)
    let changed = false
    const mapped = value.map(item => {
      const next = mapsArrayItems && typeof item === 'string'
        ? mapString(item, key)
        : mapValue(item, undefined, mapString)
      if (next !== item) changed = true
      return next
    })
    return changed ? mapped : value
  }
  if (!isPlainRecord(value)) return value
  let changed = false
  const mapped: JsonRecord = {}
  for (const [childKey, child] of Object.entries(value)) {
    const next = OPAQUE_VALUE_FIELDS.has(childKey)
      ? child
      : childKey === 'data'
        ? mapDataFields(child, mapString)
        : mapValue(child, childKey, mapString)
    if (next !== child) changed = true
    mapped[childKey] = next
  }
  return changed ? mapped : value
}

/** Map only direct IDs in a protocol event's data; its nested payload is user content. */
function mapDataFields(value: unknown, mapString: (value: string, key: string) => string): unknown {
  if (!isPlainRecord(value)) return value
  let changed = false
  const mapped: JsonRecord = {}
  for (const [key, child] of Object.entries(value)) {
    let next = child
    if (typeof child === 'string' && ID_FIELDS.has(key)) next = mapString(child, key)
    else if (Array.isArray(child) && ARRAY_ID_FIELDS.has(key)) {
      const values = child.map(item => typeof item === 'string' ? mapString(item, key) : item)
      if (values.some((item, index) => item !== child[index])) next = values
    }
    if (next !== child) changed = true
    mapped[key] = next
  }
  return changed ? mapped : value
}

/** Scope a waterfall/history-level request object without descending into tool payloads. */
function mapDirectIds(value: unknown, host: FederatedHost, inward: boolean): unknown {
  if (!isPlainRecord(value)) return mapPayload(value, undefined, host, inward)
  let changed = false
  const mapped: JsonRecord = {}
  for (const [key, child] of Object.entries(value)) {
    let next = child
    if (typeof child === 'string' && ID_FIELDS.has(key)) {
      next = inward ? scopedId(host, child) : nativeId(host, child)
    } else if (Array.isArray(child) && ARRAY_ID_FIELDS.has(key)) {
      const values = child.map(item => typeof item === 'string'
        ? (inward ? scopedId(host, item) : nativeId(host, item)) : item)
      if (values.some((item, index) => item !== child[index])) next = values
    }
    if (next !== child) changed = true
    mapped[key] = next
  }
  return changed ? mapped : value
}

function mapPayload(value: unknown, key: string | undefined, host: FederatedHost, inward: boolean): unknown {
  return mapValue(value, key, (item, field) => {
    if (inward) {
      if (field === 'sessionIds' || field === 'archivedSessionIds' || field === 'pinnedSessionIds') {
        return scopedId(host, item)
      }
      return scopedId(host, item)
    }
    return nativeId(host, item)
  })
}

function mapSessionSummary(value: unknown, host: FederatedHost): JsonRecord {
  return record(mapPayload(value, undefined, host, true), 'The remote Host returned an invalid Session summary.')
}

function searchHitSessionId(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.sessionId === 'string') return value.sessionId
  if (typeof value.id === 'string') return value.id
  if (!isRecord(value.session)) return undefined
  return typeof value.session.sessionId === 'string'
    ? value.session.sessionId
    : typeof value.session.id === 'string' ? value.session.id : undefined
}

/** Preserve all supported search-row shapes (sessionId, id, session.sessionId, session.id). */
function mapSearchHit(value: unknown, host: FederatedHost): JsonRecord | undefined {
  const native = searchHitSessionId(value)
  if (native === undefined) return undefined
  const mappedValue = mapPayload(value, undefined, host, true)
  if (!isRecord(mappedValue)) return undefined
  const mapped: JsonRecord = { ...mappedValue }
  if (isRecord(value) && typeof value.id === 'string') mapped.id = scopedId(host, value.id)
  if (isRecord(value) && isRecord(value.session)) {
    const session: JsonRecord = isRecord(mapped.session) ? { ...mapped.session } : {}
    if (typeof value.session.id === 'string') session.id = scopedId(host, value.session.id)
    mapped.session = session
  }
  if (typeof mapped.sessionId !== 'string') mapped.sessionId = scopedId(host, native)
  return mapped
}

function mapSessionFrame(value: unknown, host: FederatedHost): unknown {
  if (!Array.isArray(value) && !isRecord(value)) return value
  const mapped = mapPayload(value, undefined, host, true)
  if (!isRecord(mapped)) return mapped
  const header = mapped.header
  let next = mapped
  if (isRecord(header) && typeof header.id === 'string') {
    next = { ...next, header: { ...header, id: scopedId(host, header.id) } }
  }
  return next
}

/** Native Session identity named by a forwarded list event, if any. */
function eventSessionId(value: unknown): string | undefined {
  if (!isRecord(value) || typeof value.type !== 'string') return undefined
  if (value.type === 'waterfall') return typeof value.agentId === 'string' ? value.agentId : undefined
  if (value.type !== 'emit' || typeof value.event !== 'string' || !Array.isArray(value.args)) return undefined
  if (value.event === 'api-session/added') {
    return isRecord(value.args[0]) && typeof value.args[0].sessionId === 'string' ? value.args[0].sessionId : undefined
  }
  if (REMOTE_EVENT_EMITS.has(value.event) && typeof value.args[0] === 'string') return value.args[0]
  return undefined
}

function mapRemoteEventFrame(
  value: unknown,
  host: FederatedHost,
  remoteClientId: string,
  routes: Map<string, RemoteEventRoute>,
  allowed: ReadonlySet<string> | undefined,
): unknown {
  if (!isRecord(value)) return undefined
  if (value.type === 'emit') {
    if (typeof value.event !== 'string' || !REMOTE_EVENT_EMITS.has(value.event) || !Array.isArray(value.args)) {
      return undefined
    }
    if (value.event === 'api-session/added') {
      if (!isRecord(value.args[0])) return undefined
      const summary = mapSessionSummary(value.args[0], host)
      if (allowed !== undefined && (typeof summary.sessionId !== 'string' || !allowed.has(summary.sessionId))) {
        return undefined
      }
      return { ...value, args: [summary, ...value.args.slice(1)] }
    }
    if (value.event === 'api-session/status' || value.event === 'api-session/activity'
      || value.event === 'api-session/error' || value.event === 'api-session/removed') {
      const first = value.args[0]
      if (typeof first !== 'string') return undefined
      const sessionId = scopedId(host, first)
      return allowed === undefined || allowed.has(sessionId)
        ? { ...value, args: [sessionId, ...value.args.slice(1)] }
        : undefined
    }
    return undefined
  }
  if (value.type === 'waterfall') {
    if (typeof value.event !== 'string' || !REMOTE_EVENT_WATERFALLS.has(value.event)
      || typeof value.eventId !== 'string' || typeof value.agentId !== 'string') return undefined
    const eventId = scopedId(host, value.eventId)
    const agentId = mapPayload(value.agentId, 'agentId', host, true)
    if (typeof agentId !== 'string' || (allowed !== undefined && !allowed.has(agentId))) return undefined
    routes.set(eventId, { host, remoteClientId, remoteEventId: value.eventId })
    if (routes.size > 1_024) {
      const oldest = routes.keys().next().value
      if (oldest !== undefined) routes.delete(oldest)
    }
    return {
      ...value,
      eventId,
      agentId,
      request: mapDirectIds(value.request, host, true),
    }
  }
  if (value.type === 'cancel' && typeof value.eventId === 'string') {
    const eventId = scopedId(host, value.eventId)
    routes.delete(eventId)
    return { ...value, eventId }
  }
  return undefined
}

interface QueueWaiter<T> {
  readonly resolve: (result: IteratorResult<T>) => void
  readonly reject: (error: unknown) => void
}

class AsyncQueue<T> {
  private readonly values: Array<{ value: T; bytes: number }> = []
  private readonly waiters: Array<QueueWaiter<T>> = []
  private ended = false
  private failure: unknown
  private bytes = 0

  push(value: T): void {
    if (this.ended) return
    const waiter = this.waiters.shift()
    if (waiter !== undefined) waiter.resolve({ done: false, value })
    else {
      const bytes = encodedFrameBytes(value)
      if (this.values.length >= EVENT_QUEUE_MAX_FRAMES || this.bytes + bytes > EVENT_QUEUE_MAX_BYTES) {
        this.values.length = 0
        this.bytes = 0
        this.fail(new ClientModeError(
          'TRANSPORT_CLOSED',
          'Federated Remote event stream consumer is too slow; reopen Remote sessions to recover.',
          true,
        ))
        return
      }
      this.bytes += bytes
      this.values.push({ value, bytes })
    }
  }

  end(): void {
    this.ended = true
    for (const waiter of this.waiters.splice(0)) waiter.resolve({ done: true, value: undefined })
  }

  fail(error: unknown): void {
    this.failure = error
    this.ended = true
    for (const waiter of this.waiters.splice(0)) waiter.reject(error)
  }

  async next(): Promise<IteratorResult<T>> {
    const entry = this.values.shift()
    if (entry !== undefined) {
      this.bytes = Math.max(0, this.bytes - entry.bytes)
      return { done: false, value: entry.value }
    }
    if (this.failure !== undefined) throw this.failure
    if (this.ended) return { done: true, value: undefined }
    return await new Promise<IteratorResult<T>>((resolve, reject) => {
      this.waiters.push({ resolve, reject })
    })
  }
}

/** Routes native Session operations by composite identity and merges catalog rows. */
export class FederatedSessions {
  private readonly sources = new Map<string, FederatedHost>()
  private readonly catalogs = new Map<string, FederatedCatalog>()
  private readonly sourceLifetimes = new Map<string, AbortController>()
  private readonly refreshBlockedUntil = new Map<string, number>()
  private readonly eventRoutes = new Map<string, RemoteEventRoute>()
  /** Sessions a fresh membership read proved outside the current Workspace filter. */
  private readonly excludedEventSessions = new Map<string, Set<string>>()
  /** Coalesce concurrent membership refreshes for one Host. */
  private readonly membershipRefreshes = new Map<string, Promise<void>>()
  private readonly onRemoteFailure: FederatedSessionsOptions['onRemoteFailure']

  constructor(
    private readonly transport: FederatedSessionTransport,
    options: FederatedSessionsOptions = {},
  ) {
    this.onRemoteFailure = options.onRemoteFailure
  }

  /** Hosts currently included in the local composite view. */
  list(): Array<{ deviceId: string; name: string; virtual?: boolean }> {
    return [...this.sources.values()].map(({ deviceId, name, virtual }) => ({
      deviceId, name, ...(virtual === true ? { virtual: true } : {}),
    }))
  }

  /** Add one Host; re-adding the same device only updates its display name. */
  add(deviceId: string, name: string, workspaceIds?: readonly string[], virtual = false): FederatedHost {
    const existing = this.sources.get(deviceId)
    if (existing !== undefined) {
      const nextFilter = workspaceIds === undefined ? existing.workspaceIds : new Set(workspaceIds)
      if (existing.name === name && nextFilter === existing.workspaceIds && existing.virtual === (virtual || undefined)) return existing
      const updated = {
        ...existing, name,
        ...(nextFilter === undefined ? {} : { workspaceIds: nextFilter }),
        ...(virtual ? { virtual: true } : {}),
      }
      this.sources.set(deviceId, updated)
      if (nextFilter !== existing.workspaceIds) this.excludedEventSessions.delete(deviceId)
      return updated
    }
    const host: FederatedHost = {
      deviceId,
      name,
      prefix: `${SCOPED_ID_PREFIX}${encodeHostId(deviceId)}~`,
      ...(workspaceIds === undefined ? {} : { workspaceIds: new Set(workspaceIds) }),
      ...(virtual ? { virtual: true } : {}),
    }
    this.sources.set(deviceId, host)
    this.sourceLifetimes.set(deviceId, new AbortController())
    this.catalogs.set(deviceId, {
      sessions: [], workspaces: [], archivedSessionIds: [], pinnedSessionIds: [],
      sessionsLoaded: false, workspacesLoaded: false,
    })
    return host
  }

  /** Replace a Host's native Workspace filter; undefined restores all Workspaces. */
  setWorkspaceSelection(deviceId: string, workspaceIds: readonly string[] | undefined): void {
    const host = this.sources.get(deviceId)
    if (host === undefined) return
    this.excludedEventSessions.delete(deviceId)
    this.sources.set(deviceId, { ...host, workspaceIds: workspaceIds === undefined ? undefined : new Set(workspaceIds) })
  }

  workspaceSelection(deviceId: string): string[] | undefined {
    const selection = this.sources.get(deviceId)?.workspaceIds
    return selection === undefined ? undefined : [...selection]
  }

  /** Remove one Host and all identities scoped to it. */
  remove(deviceId: string): void {
    this.sources.delete(deviceId)
    this.catalogs.delete(deviceId)
    this.sourceLifetimes.get(deviceId)?.abort('federation-source-removed')
    this.sourceLifetimes.delete(deviceId)
    this.refreshBlockedUntil.delete(deviceId)
    this.excludedEventSessions.delete(deviceId)
    this.membershipRefreshes.delete(deviceId)
    for (const [eventId, route] of this.eventRoutes) {
      if (route.host.deviceId === deviceId) this.eventRoutes.delete(eventId)
    }
  }

  /** Forget all projected Hosts and their cached catalogs. */
  clear(): void {
    this.sources.clear()
    this.catalogs.clear()
    for (const lifetime of this.sourceLifetimes.values()) lifetime.abort('federation-cleared')
    this.sourceLifetimes.clear()
    this.refreshBlockedUntil.clear()
    this.eventRoutes.clear()
    this.excludedEventSessions.clear()
    this.membershipRefreshes.clear()
  }

  /** Whether any Host is currently projected into the local UI. */
  get active(): boolean {
    return this.sources.size > 0
  }

  /** Whether this payload carries an id scoped to one of the projected sources. */
  hasRoute(payload: unknown): boolean {
    return this.findHost(payload) !== undefined
  }

  /** Open RC.1 terminal attach for a scoped agent through its owning source. */
  async openTerminal(
    payload: unknown,
    signal: AbortSignal,
    uplink: AsyncIterable<unknown> | undefined,
  ): Promise<AsyncIterable<unknown> | undefined> {
    if (!isRecord(payload) || !isRecord(payload.args)) return undefined
    const routed = this.findHost(payload.args)
    if (routed === undefined) return undefined
    const host = routed.host
    const args = mapPayload(payload.args, undefined, host, false)
    if (!isRecord(args) || typeof args.agentId !== 'string') return undefined
    const target: RemoteTypertGatewayTarget = {
      invoke: async request => mapPayload(await this.transport.invoke(host.deviceId, request), undefined, host, true),
      dispatch: async (endpoint, nativePayload, callSignal) => {
        const result = await this.transport.dispatch(host.deviceId, endpoint, nativePayload, callSignal)
        return result.ok
          ? { ...result, value: mapPayload(result.value, undefined, host, true) }
          : result
      },
      open: async (endpoint, nativePayload, callSignal) => {
        const remote = await this.transport.open(host.deviceId, endpoint, nativePayload, callSignal)
        return (async function* () {
          for await (const value of remote) yield mapSessionFrame(value, host)
        })()
      },
    }
    return await openRemoteTerminal(
      target,
      { ...payload, args },
      signal,
      uplink ?? {
        [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
      },
    )
  }

  private report(operation: string, host: FederatedHost, error: unknown): void {
    this.onRemoteFailure?.(operation, host, error)
  }

  private findHost(value: unknown): RoutedIds | undefined {
    const matchedHosts = new Map<string, FederatedHost>()
    let matchedId: string | undefined
    const visit = (item: unknown, key?: string): void => {
      if (typeof item === 'string') {
        if (key === undefined) return
        const isId = ID_FIELDS.has(key) || (ARRAY_ID_FIELDS.has(key) && typeof item === 'string')
        if (!isId) return
        for (const host of this.sources.values()) {
          if (item.startsWith(host.prefix)) {
            if (matchedId === undefined) matchedId = item
            matchedHosts.set(host.deviceId, host)
          }
        }
        return
      }
      if (Array.isArray(item)) {
        if (key !== undefined && ARRAY_ID_FIELDS.has(key)) {
          for (const child of item) visit(child, key)
        } else {
          for (const child of item) visit(child)
        }
        return
      }
      if (!isRecord(item)) return
      for (const [childKey, child] of Object.entries(item)) {
        if (ROUTING_FIELDS_ARE_OPAQUE.has(childKey)) continue
        if (ID_FIELDS.has(childKey) || ARRAY_ID_FIELDS.has(childKey) || isRecord(child) || Array.isArray(child)) {
          visit(child, childKey)
        }
      }
    }
    visit(value)
    if (matchedHosts.size > 1) {
      throw new ClientModeError('INVALID_MESSAGE', 'A federated request cannot combine identifiers from multiple Hosts.')
    }
    const host = matchedHosts.values().next().value
    return matchedId === undefined || host === undefined ? undefined : { host, matched: matchedId }
  }

  private async refreshSessions(host: FederatedHost, signal: AbortSignal): Promise<void> {
    const value = await this.transport.invoke(host.deviceId, {
      namespace: 'session', method: 'list', args: { _request: {} }, signal,
    })
    const payload = record(value, 'The remote Host returned an invalid Session list.')
    const items = payload.items
    if (!Array.isArray(items)) throw new Error('The remote Host returned an invalid Session list.')
    const catalog = this.catalogs.get(host.deviceId)
    if (catalog === undefined) return
    catalog.sessions = items.map((item: unknown) => mapSessionSummary(item, host))
    catalog.sessionsLoaded = true
    this.excludedEventSessions.delete(host.deviceId)
  }

  /**
   * DSH's native sidebar treats every listed Session missing from all
   * Workspace memberships as "Ungrouped". The flat remote section renders those
   * Sessions itself; leaving them unaccounted here would also put hidden rows
   * and counts into the local Ungrouped bucket. File them under one existing
   * remote Workspace so the native tree accounts for them; the sidebar never
   * shows that synthetic grouping and source labels use the Session cwd.
   */
  private accountOrphanSessions(catalog: FederatedCatalog, host: FederatedHost): void {
    if (host.virtual === true) return
    const owner = catalog.workspaces.find(workspace => Array.isArray(workspace.sessionIds)
      && (host.workspaceIds === undefined
        || (typeof workspace.workspaceId === 'string' && host.workspaceIds.has(nativeId(host, workspace.workspaceId)))))
    const ownerIds = owner?.sessionIds
    if (owner === undefined || !Array.isArray(ownerIds)) return
    const accounted = new Set<string>()
    for (const workspace of catalog.workspaces) {
      if (!Array.isArray(workspace.sessionIds)) continue
      for (const id of workspace.sessionIds) if (typeof id === 'string') accounted.add(id)
    }
    for (const session of catalog.sessions) {
      if (typeof session.sessionId !== 'string' || accounted.has(session.sessionId)) continue
      ownerIds.push(session.sessionId)
      accounted.add(session.sessionId)
    }
  }

  private async refreshWorkspaces(host: FederatedHost, signal: AbortSignal): Promise<void> {
    const controller = new AbortController()
    const activeSignal = AbortSignal.any([signal, controller.signal])
    const source = await this.transport.open(host.deviceId, 'workspace/follow', { args: {} }, activeSignal)
    const iterator = source[Symbol.asyncIterator]()
    try {
      const first = await iterator.next()
      if (first.done || !isRecord(first.value) || first.value.type !== 'baseline'
        || !isRecord(first.value.value) || !Array.isArray(first.value.value.items)) {
        throw new Error('The remote Host returned an invalid Workspace baseline.')
      }
      const value = first.value.value
      const catalog = this.catalogs.get(host.deviceId)
      if (catalog === undefined) return
      const workspaceItems = value.items as unknown[]
      catalog.workspaces = workspaceItems.map((item: unknown) => {
        const workspace = record(item, 'The remote Host returned an invalid Workspace row.')
        if (typeof workspace.workspaceId !== 'string' || typeof workspace.title !== 'string') {
          throw new Error('The remote Host returned an invalid Workspace row.')
        }
        const mapped = record(mapPayload(workspace, undefined, host, true), 'The remote Host returned an invalid Workspace row.')
        return {
          ...mapped,
          title: `${host.name} · ${workspace.title}`,
          // Keep the authoritative Workspace membership alongside the
          // synthetic accounting below. The client must not infer project
          // ownership from cwd for remote "Ungrouped" Sessions.
          sourceSessionIds: Array.isArray(mapped.sessionIds) ? [...mapped.sessionIds] : [],
        }
      })
      catalog.archivedSessionIds = Array.isArray(value.archivedSessionIds)
        ? value.archivedSessionIds.filter((id): id is string => typeof id === 'string').map(id => scopedId(host, id))
        : []
      catalog.pinnedSessionIds = Array.isArray(value.pinnedSessionIds)
        ? value.pinnedSessionIds.filter((id): id is string => typeof id === 'string').map(id => scopedId(host, id))
        : []
      catalog.workspacesLoaded = true
      this.excludedEventSessions.delete(host.deviceId)
      this.accountOrphanSessions(catalog, host)
    } finally {
      controller.abort('federation-workspace-baseline-read')
      await iterator.return?.().catch(() => undefined)
    }
  }

  private async refreshAll(signal: AbortSignal): Promise<void> {
    await Promise.allSettled([...this.sources.values()].map(async host => {
      if ((this.refreshBlockedUntil.get(host.deviceId) ?? 0) > Date.now()) return
      const catalogSignal = AbortSignal.any([signal, AbortSignal.timeout(FEDERATION_CATALOG_TIMEOUT_MS)])
      const requiresMembership = host.workspaceIds !== undefined && host.virtual !== true
      let failed = false
      let membershipReady = false
      try {
        await this.refreshWorkspaces(host, catalogSignal)
        membershipReady = this.catalogs.get(host.deviceId)?.workspacesLoaded === true
      } catch (error) {
        failed = true
        this.report('refresh-workspaces', host, error)
      }
      // Never combine a new Session list with a stale membership snapshot: a
      // Session from an unchecked Workspace could otherwise look like an
      // ungrouped Session and leak into the projected view.
      if (!requiresMembership || membershipReady) {
        try {
          await this.refreshSessions(host, catalogSignal)
        } catch (error) {
          failed = true
          this.report('refresh-sessions', host, error)
        }
      }
      const catalog = this.catalogs.get(host.deviceId)
      if (catalog !== undefined && membershipReady) this.accountOrphanSessions(catalog, host)
      if (failed && !signal.aborted) this.refreshBlockedUntil.set(host.deviceId, Date.now() + FEDERATION_REFRESH_COOLDOWN_MS)
      else this.refreshBlockedUntil.delete(host.deviceId)
    }))
  }

  private async refreshSessionRows(signal: AbortSignal): Promise<void> {
    await Promise.allSettled([...this.sources.values()].map(async host => {
      if ((this.refreshBlockedUntil.get(host.deviceId) ?? 0) > Date.now()) return
      let failed = false
      try {
        const catalog = this.catalogs.get(host.deviceId)
        const requiresMembership = host.workspaceIds !== undefined && host.virtual !== true
        let membershipReady = catalog?.workspacesLoaded === true
        if (catalog !== undefined && (!catalog.workspacesLoaded || requiresMembership)) {
          try {
            await this.refreshWorkspaces(host, AbortSignal.any([signal, AbortSignal.timeout(FEDERATION_CATALOG_TIMEOUT_MS)]))
            membershipReady = true
          } catch (error) {
            failed = true
            membershipReady = false
            this.report('list-workspaces', host, error)
          }
        }
        // Keep the previous Session snapshot when a filtered Host's membership
        // refresh failed; the cached Workspace ownership stays authoritative.
        if (!requiresMembership || membershipReady) {
          await this.refreshSessions(host, AbortSignal.any([signal, AbortSignal.timeout(FEDERATION_CATALOG_TIMEOUT_MS)]))
          const current = this.catalogs.get(host.deviceId)
          if (current !== undefined && membershipReady) this.accountOrphanSessions(current, host)
        }
      } catch (error) {
        failed = true
        this.report('list-sessions', host, error)
      }
      if (failed && !signal.aborted) this.refreshBlockedUntil.set(host.deviceId, Date.now() + FEDERATION_REFRESH_COOLDOWN_MS)
      else this.refreshBlockedUntil.delete(host.deviceId)
    }))
  }

  /**
   * A filtered native Host can emit events for a Session created after its
   * Membership baseline was cached. Its event must wait for a fresh baseline,
   * but never inside the producer loop: other Sessions on this Host must keep
   * flowing. A Session already proved excluded is remembered until the next
   * membership read, so repeated approvals do not trigger repeated round trips.
   */
  private eventNeedsMembershipRefresh(host: FederatedHost, frame: unknown): boolean {
    if (host.virtual === true || host.workspaceIds === undefined) return false
    if (!isRecord(frame)) return false
    const added = frame.type === 'emit' && frame.event === 'api-session/added'
    if (!added && frame.type !== 'waterfall') return false
    const sessionId = eventSessionId(frame)
    if (sessionId === undefined) return false
    const allowed = this.allowedSessionIds(host)
    if (allowed === undefined || allowed.has(scopedId(host, sessionId))) return false
    return this.excludedEventSessions.get(host.deviceId)?.has(sessionId) !== true
  }

  /** Refresh membership after each event; shared by concurrent streams on one Host. */
  private refreshMembership(host: FederatedHost): Promise<void> {
    const pending = this.membershipRefreshes.get(host.deviceId)
    if (pending !== undefined) return pending
    // The shared refresh belongs to the Host, not to the first event stream
    // that requested it: one consumer closing must not abort it for others.
    const hostLifetime = this.sourceLifetimes.get(host.deviceId)
    const deadlineSignal = AbortSignal.any([
      ...(hostLifetime === undefined ? [] : [hostLifetime.signal]),
      AbortSignal.timeout(FEDERATION_CATALOG_TIMEOUT_MS),
    ])
    const run = (async () => {
      await this.refreshWorkspaces(host, deadlineSignal)
      // A new ungrouped Session is not in workspaces[].sessionIds. Refresh
      // the Session list too so the authoritative orphan set can include it.
      await this.refreshSessions(host, deadlineSignal)
      const catalog = this.catalogs.get(host.deviceId)
      if (catalog !== undefined) this.accountOrphanSessions(catalog, host)
    })().finally(() => {
      if (this.membershipRefreshes.get(host.deviceId) === run) this.membershipRefreshes.delete(host.deviceId)
    })
    this.membershipRefreshes.set(host.deviceId, run)
    return run
  }

  private rememberExcludedSession(host: FederatedHost, sessionId: string): void {
    let excluded = this.excludedEventSessions.get(host.deviceId)
    if (excluded === undefined) {
      excluded = new Set()
      this.excludedEventSessions.set(host.deviceId, excluded)
    }
    excluded.add(sessionId)
  }

  private remoteSessions(): JsonRecord[] {
    return [...this.sources.values()].flatMap(host => {
      const sessions = this.catalogs.get(host.deviceId)?.sessions ?? []
      const allowed = this.allowedSessionIds(host)
      return allowed === undefined ? sessions : sessions.filter(session => typeof session.sessionId === 'string' && allowed.has(session.sessionId))
    })
  }

  private remoteWorkspaces(): JsonRecord[] {
    return [...this.sources.values()].flatMap(host => (this.catalogs.get(host.deviceId)?.workspaces ?? [])
      .filter(workspace => host.workspaceIds === undefined
        || (typeof workspace.workspaceId === 'string' && host.workspaceIds.has(nativeId(host, workspace.workspaceId)))))
  }

  private allowedSessionIds(host: FederatedHost): Set<string> | undefined {
    // A virtual Harness projects exactly one checked Workspace and only emits
    // Sessions from that Workspace. Its own workspace.sessionIds snapshot can
    // lag behind new conversations, so do not use it as a whitelist.
    if (host.virtual === true || host.workspaceIds === undefined) return undefined
    // A filtered source must fail closed until its Workspace baseline is
    // available. Callers that need a complete first Session list load that
    // baseline first (see refreshSessionRows).
    const catalog = this.catalogs.get(host.deviceId)
    if (catalog?.workspacesLoaded !== true) return new Set<string>()
    const selection = host.workspaceIds
    const allowed = new Set<string>()
    const accounted = new Set<string>()
    for (const workspace of catalog.workspaces) {
      const sourceIds = Array.isArray(workspace.sourceSessionIds)
        ? workspace.sourceSessionIds
        : Array.isArray(workspace.sessionIds) ? workspace.sessionIds : []
      for (const id of sourceIds) if (typeof id === 'string') accounted.add(id)
      if (typeof workspace.workspaceId !== 'string'
        || (selection !== undefined && !selection.has(nativeId(host, workspace.workspaceId)))) continue
      for (const id of sourceIds) if (typeof id === 'string') allowed.add(id)
    }
    // An explicitly empty DSH selection means "project no native DSH Sessions
    // from this Host"; it must not pull in every ungrouped Session.
    if (selection.size === 0) return allowed
    // Ungrouped Sessions are not owned by an unchecked Workspace and still
    // belong in the Remote section. Use the original membership (not the
    // accounting-only sessionIds mutated by accountOrphanSessions) above.
    for (const session of catalog.sessions) {
      if (typeof session.sessionId === 'string' && !accounted.has(session.sessionId)) allowed.add(session.sessionId)
    }
    return allowed
  }

  private remoteIdSet(field: 'archivedSessionIds' | 'pinnedSessionIds'): string[] {
    return [...this.sources.values()].flatMap(host => {
      const ids = this.catalogs.get(host.deviceId)?.[field] ?? []
      const allowed = this.allowedSessionIds(host)
      return allowed === undefined ? ids : ids.filter(id => allowed.has(id))
    })
  }

  private mergeSessionList(local: unknown): unknown {
    const localPayload = isRecord(local) && Array.isArray(local.items) ? local.items : undefined
    if (localPayload === undefined) return local
    const newestFirst = (left: unknown, right: unknown): number => {
      const a = isRecord(left) && typeof left.updatedAt === 'number' ? left.updatedAt : 0
      const b = isRecord(right) && typeof right.updatedAt === 'number' ? right.updatedAt : 0
      return b - a
    }
    // The local list is already capped at 2048 rows by the Host/Client. Give
    // federated rows their own budget and never truncate local Sessions.
    const remoteItems = [...this.remoteSessions()].sort(newestFirst).slice(0, SESSION_LIST_MAX_ROWS)
    const items = [...localPayload, ...remoteItems].sort(newestFirst)
    return { ...(isRecord(local) ? local : {}), items }
  }

  private async mergeSearch(local: unknown, query: string, signal: AbortSignal): Promise<unknown> {
    if (!isRecord(local) || !Array.isArray(local.items)) return local
    const items = [...local.items]
    let hasMore = local.hasMore === true
    await Promise.all([...this.sources.values()].map(async host => {
      try {
        if (host.workspaceIds !== undefined && host.virtual !== true) {
          try {
            await this.refreshWorkspaces(host, AbortSignal.any([signal, AbortSignal.timeout(FEDERATION_CATALOG_TIMEOUT_MS)]))
          } catch (error) {
            this.report('search-workspaces', host, error)
          }
        }
        const remote = await this.transport.invoke(host.deviceId, {
          namespace: 'session', method: 'search', args: { request: { query } }, signal,
        })
        if (!isRecord(remote) || !Array.isArray(remote.items)) return
        const allowed = this.allowedSessionIds(host)
        for (const item of remote.items) {
          const mapped = mapSearchHit(item, host)
          if (mapped === undefined || typeof mapped.sessionId !== 'string') continue
          if (allowed !== undefined && !allowed.has(mapped.sessionId)) continue
          items.push(mapped)
        }
        if (remote.hasMore === true) hasMore = true
      } catch (error) {
        this.report('search-sessions', host, error)
      }
    }))
    return { ...local, items, hasMore }
  }

  /** Restrict a broadcast search's seen list to references owned by its Host. */
  private searchStreamPayload(host: FederatedHost, payload: unknown): unknown {
    if (!isRecord(payload) || !isRecord(payload.args) || !isRecord(payload.args.request)) return payload
    const request = payload.args.request
    if (!Array.isArray(request.seen)) return payload
    const seen = request.seen.flatMap(value => {
      if (typeof value !== 'string') return []
      // Local IDs are not valid in a remote Host's namespace. Only forward
      // IDs already scoped to this Host, translated back to its native form.
      if (!value.startsWith(SCOPED_ID_PREFIX)) return []
      return value.startsWith(host.prefix) ? [nativeId(host, value)] : []
    })
    return { ...payload, args: { ...payload.args, request: { ...request, seen } } }
  }

  private async *openSearchStream(
    local: AsyncIterable<unknown>,
    payload: unknown,
    signal: AbortSignal,
  ): AsyncGenerator<unknown> {
    const sources = [...this.sources.values()]
    let complete = true
    await Promise.allSettled(sources
      .filter(host => host.workspaceIds !== undefined && host.virtual !== true)
      .map(async host => {
        try {
          await this.refreshWorkspaces(host, AbortSignal.any([signal, AbortSignal.timeout(FEDERATION_CATALOG_TIMEOUT_MS)]))
        } catch (error) {
          this.report('search-stream-workspaces', host, error)
          complete = false
        }
      }))
    const inputs: Array<{ host?: FederatedHost; stream: AsyncIterable<unknown> }> = [{ stream: local }]
    for (const host of sources) {
      try {
        const stream = await this.transport.open(
          host.deviceId, 'session/searchStream', this.searchStreamPayload(host, payload), signal,
        )
        inputs.push({ host, stream })
      } catch (error) {
        this.report('search-stream-open', host, error)
        complete = false
      }
    }
    const matches: unknown[] = []
    let available = false
    let allAvailable = true
    let hasMore = false
    for (const input of inputs) {
      let sawDone = false
      try {
        for await (const frame of input.stream) {
          signal.throwIfAborted()
          if (!isRecord(frame)) continue
          if (frame.type === 'matches' && Array.isArray(frame.items)) {
            if (input.host === undefined) {
              matches.push(...frame.items)
              continue
            }
            const allowed = this.allowedSessionIds(input.host)
            for (const item of frame.items) {
              const mapped = mapSearchHit(item, input.host)
              if (mapped === undefined || typeof mapped.sessionId !== 'string') continue
              if (allowed !== undefined && !allowed.has(mapped.sessionId)) continue
              matches.push(mapped)
            }
          } else if (frame.type === 'done') {
            sawDone = true
            if (frame.available === false) allAvailable = false
            else available = true
            if (frame.complete === false) complete = false
            if (frame.hasMore === true) hasMore = true
          }
        }
        if (!sawDone) complete = false
      } catch (error) {
        if (input.host === undefined) throw error
        this.report('search-stream', input.host, error)
        complete = false
      }
    }
    // One source with its search index disabled is not a complete merged
    // result: keep available=true for the sources that answered, but tell the
    // client that other Hosts were not searched.
    if (available && !allAvailable) complete = false
    signal.throwIfAborted()
    if (matches.length > 0) yield { type: 'matches', items: matches }
    yield { type: 'done', available, complete, hasMore }
  }

  /** Try to serve an in-process Gateway invocation; returns undefined for local routing. */
  async invoke(request: TypertGatewayRequest, localInvoke: (request: TypertGatewayRequest) => Promise<unknown>): Promise<{ handled: boolean; value?: unknown }> {
    const endpoint = `${request.namespace}/${request.method}`
    if (endpoint === '$events/result') {
      const result = await this.dispatchEventResult({
        args: request.args,
      }, request.signal ?? new AbortController().signal)
      if (result === undefined) return { handled: false }
      if (!result.ok) {
        throw Object.assign(new Error(result.error.message), {
          isDSHRemoteError: true as const,
          code: result.error.code,
          details: result.error.details,
        })
      }
      return { handled: true, value: result.value }
    }
    if (!this.active) return { handled: false }
    if (endpoint === 'session/list') {
      const local = await localInvoke(request)
      await this.refreshSessionRows(request.signal ?? new AbortController().signal)
      return { handled: true, value: this.mergeSessionList(local) }
    }
    if (endpoint === 'session/search') {
      const local = await localInvoke(request)
      const query = isRecord(request.args.request) && typeof request.args.request.query === 'string'
        ? request.args.request.query : ''
      return { handled: true, value: await this.mergeSearch(local, query, request.signal ?? new AbortController().signal) }
    }
    const routed = this.findHost(request.args)
    if (routed === undefined) return { handled: false }
    const args = mapPayload(request.args, undefined, routed.host, false) as Readonly<Record<string, unknown>>
    const value = await this.transport.invoke(routed.host.deviceId, { ...request, args })
    return { handled: true, value: mapPayload(value, undefined, routed.host, true) }
  }

  /** Try to serve one carrier-level unary request. */
  async dispatch(
    endpoint: string,
    payload: unknown,
    signal: AbortSignal,
    localDispatch: () => Promise<TypertRpcResult>,
  ): Promise<TypertRpcResult | undefined> {
    if (endpoint === '$events/result') return await this.dispatchEventResult(payload, signal)
    if (!this.active) return undefined
    if (endpoint === 'session/list') {
      const local = await localDispatch()
      if (!local.ok) return local
      await this.refreshSessionRows(signal)
      return { ok: true, value: this.mergeSessionList(local.value) }
    }
    if (endpoint === 'session/search') {
      const local = await localDispatch()
      if (!local.ok) return local
      const args = isRecord(payload) && isRecord(payload.args) ? payload.args : {}
      const query = isRecord(args.request) && typeof args.request.query === 'string' ? args.request.query : ''
      return { ok: true, value: await this.mergeSearch(local.value, query, signal) }
    }
    const args = isRecord(payload) && 'args' in payload ? payload.args : undefined
    const routed = this.findHost(args)
    if (routed === undefined) return undefined
    const mappedPayload = isRecord(payload)
      ? { ...payload, args: mapPayload(payload.args, undefined, routed.host, false) }
      : payload
    const result = await this.transport.dispatch(routed.host.deviceId, endpoint, mappedPayload, signal)
    return result.ok
      ? { ...result, value: mapPayload(result.value, undefined, routed.host, true) }
      : result
  }

  private async dispatchEventResult(payload: unknown, signal: AbortSignal): Promise<TypertRpcResult | undefined> {
    if (!isRecord(payload) || !isRecord(payload.args)) return undefined
    const args = payload.args
    if (typeof args.eventId !== 'string') return undefined
    const route = this.eventRoutes.get(args.eventId)
    if (route === undefined) {
      // A scoped Remote event whose route is gone (Host removed, cleared or
      // evicted) must fail here instead of falling back to the local Host.
      if (!args.eventId.startsWith(SCOPED_ID_PREFIX)) return undefined
      return {
        ok: false,
        error: {
          code: 'EVENT_ROUTE_LOST',
          message: 'The Remote event is no longer connected to a projected Host; reopen Remote sessions and try again.',
          details: {},
        },
      }
    }
    const mapped = {
      ...payload,
      args: { ...args, clientId: route.remoteClientId, eventId: route.remoteEventId },
    }
    const result = await this.transport.dispatch(route.host.deviceId, '$events/result', mapped, signal)
    if (result.ok) this.eventRoutes.delete(args.eventId)
    return result
  }

  /** Try to serve one Gateway stream; undefined leaves the stream local. */
  async open(
    endpoint: string,
    payload: unknown,
    signal: AbortSignal,
    localOpen: () => Promise<AsyncIterable<unknown>>,
  ): Promise<AsyncIterable<unknown> | undefined> {
    if (!this.active) return undefined
    if (endpoint === 'workspace/follow') {
      // Do not hold the local workspace baseline for an unreachable Host's
      // eight-second catalog timeout. Spend at most one second warming the
      // cached federation view, then return the local stream.
      await this.refreshAll(AbortSignal.any([
        signal,
        AbortSignal.timeout(FEDERATION_WORKSPACE_REFRESH_WAIT_MS),
      ]))
      const local = await localOpen()
      return this.projectWorkspaceStream(local)
    }
    if (endpoint === '$events') {
      const local = await localOpen()
      return this.mergeEvents(local, signal)
    }
    if (endpoint === 'session/searchStream') {
      const local = await localOpen()
      return this.openSearchStream(local, payload, signal)
    }
    const args = isRecord(payload) ? payload.args : undefined
    const routed = this.findHost(args)
    if (routed === undefined) return undefined
    const mappedPayload = isRecord(payload)
      ? { ...payload, args: mapPayload(payload.args, undefined, routed.host, false) }
      : payload
    const remote = await this.transport.open(routed.host.deviceId, endpoint, mappedPayload, signal)
    const host = routed.host
    return (async function* () {
      for await (const value of remote) yield mapSessionFrame(value, host)
    })()
  }

  private async *projectWorkspaceStream(local: AsyncIterable<unknown>): AsyncGenerator<unknown> {
    for await (const value of local) {
      if (!isRecord(value)) {
        yield value
        continue
      }
      if ((value.type === 'baseline' || value.type === 'replace') && isRecord(value.value)) {
        const snapshot = value.value
        const localItems = Array.isArray(snapshot.items) ? snapshot.items : []
        const localArchived = Array.isArray(snapshot.archivedSessionIds) ? snapshot.archivedSessionIds : []
        const localPinned = Array.isArray(snapshot.pinnedSessionIds) ? snapshot.pinnedSessionIds : []
        yield {
          ...value,
          value: {
            ...snapshot,
            items: [
              ...localItems,
              ...this.remoteWorkspaces().filter(workspace =>
                !localItems.some(item => isRecord(item) && item.workspaceId === workspace.workspaceId)),
            ],
            archivedSessionIds: [...new Set([...localArchived, ...this.remoteIdSet('archivedSessionIds')])],
            pinnedSessionIds: [...new Set([...localPinned, ...this.remoteIdSet('pinnedSessionIds')])],
          },
        }
        continue
      }
      if (value.type === 'order' && Array.isArray(value.workspaceIds)) {
        const remoteIds = this.remoteWorkspaces().map(workspace => workspace.workspaceId)
        yield { ...value, workspaceIds: [...new Set([...value.workspaceIds, ...remoteIds])] }
        continue
      }
      if (value.type === 'archived' && Array.isArray(value.archivedSessionIds)) {
        yield { ...value, archivedSessionIds: [...new Set([...value.archivedSessionIds, ...this.remoteIdSet('archivedSessionIds')])] }
        continue
      }
      if (value.type === 'pinned' && Array.isArray(value.pinnedSessionIds)) {
        yield { ...value, pinnedSessionIds: [...new Set([...value.pinnedSessionIds, ...this.remoteIdSet('pinnedSessionIds')])] }
        continue
      }
      yield value
    }
  }

  private async *mergeEvents(local: AsyncIterable<unknown>, signal: AbortSignal): AsyncGenerator<unknown> {
    const queue = new AsyncQueue<unknown>()
    const controller = new AbortController()
    const lifetime = AbortSignal.any([signal, controller.signal])
    const localIterator = local[Symbol.asyncIterator]()
    const tasks: Promise<void>[] = []
    const seeds = [...this.sources.values()].flatMap(host => {
      const sourceLifetime = this.sourceLifetimes.get(host.deviceId)
      return sourceLifetime === undefined ? [] : [{ host, sourceLifetime }]
    })
    let activeProducers = 1 + seeds.length
    const producerDone = (): void => {
      activeProducers -= 1
      if (activeProducers === 0) queue.end()
    }
    const onAbort = (): void => queue.end()
    lifetime.addEventListener('abort', onAbort, { once: true })
    try {
      const first = await localIterator.next()
      if (first.done) return
      // The first local frame binds the browser's local event generation.
      // Remote ready frames only supply the client id for waterfall replies.
      yield first.value
      tasks.push((async () => {
        try {
          let next: IteratorResult<unknown>
          while (!(next = await localIterator.next()).done) {
            if (lifetime.aborted) break
            queue.push(next.value)
          }
        } catch (error) {
          if (!lifetime.aborted) queue.fail(error)
        } finally {
          producerDone()
        }
      })())
      for (const { host, sourceLifetime } of seeds) {
        tasks.push((async () => {
          const sourceSignal = AbortSignal.any([lifetime, sourceLifetime.signal])
          const sourceCurrent = (): boolean => !lifetime.aborted && !sourceLifetime.signal.aborted
            && this.sourceLifetimes.get(host.deviceId) === sourceLifetime
          try {
            const stream = await this.transport.open(host.deviceId, '$events', { args: {} }, sourceSignal)
            let remoteClientId: string | undefined
            let pendingMembership: Promise<void> | undefined
            let pendingFrames: unknown[] = []
            let pendingBytes = 0
            const forward = (frame: unknown): void => {
              if (!sourceCurrent()) return
              const fresh = this.sources.get(host.deviceId)
              if (fresh === undefined) return
              let mapped: unknown
              try {
                mapped = mapRemoteEventFrame(frame, fresh, remoteClientId!, this.eventRoutes,
                  this.allowedSessionIds(fresh))
              } catch (error) {
                // One malformed frame must not permanently end this Host's
                // event producer; skip it and keep forwarding later events.
                this.report('events-frame', fresh, error)
                return
              }
              if (mapped !== undefined) queue.push(mapped)
            }
            const bufferPending = (frame: unknown): boolean => {
              const bytes = encodedFrameBytes(frame)
              if (pendingFrames.length >= EVENT_QUEUE_MAX_FRAMES
                || pendingBytes + bytes > EVENT_QUEUE_MAX_BYTES) {
                pendingFrames = []
                pendingBytes = 0
                queue.fail(new ClientModeError(
                  'TRANSPORT_CLOSED',
                  'Federated Remote event replay buffer exceeded its budget; reopen Remote sessions to recover.',
                  true,
                ))
                return false
              }
              pendingFrames.push(frame)
              pendingBytes += bytes
              return true
            }
            const flushPending = (succeeded: boolean): void => {
              pendingMembership = undefined
              const frames = pendingFrames
              pendingFrames = []
              pendingBytes = 0
              if (frames.length === 0 || !sourceCurrent()) return
              const fresh = this.sources.get(host.deviceId)
              if (fresh === undefined) return
              const allowed = this.allowedSessionIds(fresh)
              for (const frame of frames) {
                const sessionId = eventSessionId(frame)
                if (allowed !== undefined && sessionId !== undefined && !allowed.has(scopedId(host, sessionId))) {
                  // A fresh membership read proved this Session excluded.
                  // Remember it so repeated events do not repeat the refresh.
                  if (succeeded) this.rememberExcludedSession(fresh, sessionId)
                  continue
                }
                forward(frame)
              }
            }
            for await (const frame of stream) {
              if (!sourceCurrent()) break
              const current = this.sources.get(host.deviceId)
              if (current === undefined) break
              if (remoteClientId === undefined) {
                if (isRecord(frame) && frame.type === 'ready' && typeof frame.clientId === 'string') {
                  remoteClientId = frame.clientId
                }
                continue
              }
              if (this.eventNeedsMembershipRefresh(current, frame)) {
                // Do not await the membership refresh here: other Sessions on
                // this Host must keep flowing while an unknown Session is
                // being classified. Its frames are replayed after the read.
                if (!bufferPending(frame)) return
                if (pendingMembership === undefined) {
                  pendingMembership = this.refreshMembership(current).then(
                    () => true,
                    error => {
                      if (sourceCurrent()) this.report('events-membership-refresh', current, error)
                      return false
                    },
                  ).then(succeeded => { flushPending(succeeded) })
                }
                continue
              }
              forward(frame)
            }
            // A closing stream no longer consumes the shared refresh; do not
            // make unsubscribe wait for its catalog deadline.
            if (pendingMembership !== undefined && sourceCurrent()) await pendingMembership
          } catch (error) {
            if (!lifetime.aborted && !sourceLifetime.signal.aborted) this.report('events', host, error)
          } finally {
            producerDone()
          }
        })())
      }
      for (;;) {
        const next = await queue.next()
        if (next.done) return
        yield next.value
      }
    } finally {
      lifetime.removeEventListener('abort', onAbort)
      controller.abort('federation-events-closed')
      queue.end()
      await localIterator.return?.().catch(() => undefined)
      await Promise.allSettled(tasks)
    }
  }
}
