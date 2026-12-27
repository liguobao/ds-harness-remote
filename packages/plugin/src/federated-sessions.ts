import { openRemoteTerminal } from './terminal-carrier-compat.js'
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
const FEDERATION_REFRESH_COOLDOWN_MS = 15_000
const SESSION_LIST_MAX_ROWS = 2_048
const ARRAY_ID_FIELDS = new Set([
  'sessionIds', 'archivedSessionIds', 'pinnedSessionIds', 'workspaceIds', 'agentIds',
])
const ID_FIELDS = new Set([
  'sessionId', 'parentId', 'parentSessionId', 'childSessionId', 'parentSession', 'sourceSessionId',
  'requestedSessionId', 'resumeSessionId', 'beforeSessionId', 'targetSessionId',
  'agentId', 'parentAgentId', 'childAgentId', 'builtAgentId', 'workspaceId',
  'beforeWorkspaceId', 'requestedWorkspaceId', 'workspaceFileScopeId',
])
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
  if (!isRecord(value)) return value
  let changed = false
  const mapped: JsonRecord = {}
  for (const [childKey, child] of Object.entries(value)) {
    const next = mapValue(child, childKey, mapString)
    if (next !== child) changed = true
    mapped[childKey] = next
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
      request: mapPayload(value.request, undefined, host, true),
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
  private readonly values: T[] = []
  private readonly waiters: Array<QueueWaiter<T>> = []
  private ended = false
  private failure: unknown

  push(value: T): void {
    const waiter = this.waiters.shift()
    if (waiter !== undefined) waiter.resolve({ done: false, value })
    else this.values.push(value)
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
    const value = this.values.shift()
    if (value !== undefined) return { done: false, value }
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
    let found: RoutedIds | undefined
    const visit = (item: unknown, key?: string): void => {
      if (found !== undefined) return
      if (typeof item === 'string') {
        if (key === undefined) return
        const isId = ID_FIELDS.has(key) || (ARRAY_ID_FIELDS.has(key) && typeof item === 'string')
        if (!isId) return
        for (const host of this.sources.values()) {
          if (item.startsWith(host.prefix)) {
            found = { host, matched: item }
            return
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
        if (ID_FIELDS.has(childKey) || ARRAY_ID_FIELDS.has(childKey) || isRecord(child) || Array.isArray(child)) {
          visit(child, childKey)
        }
      }
    }
    visit(value)
    return found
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
    this.accountOrphanSessions(catalog, host)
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
      const results = await Promise.allSettled([
        this.refreshSessions(host, catalogSignal),
        this.refreshWorkspaces(host, catalogSignal),
      ])
      let failed = false
      for (const result of results) {
        if (result.status === 'rejected') {
          failed = true
          this.report('refresh-catalog', host, result.reason)
        }
      }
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
        if (catalog !== undefined && !catalog.workspacesLoaded) {
          try {
            await this.refreshWorkspaces(host, AbortSignal.any([signal, AbortSignal.timeout(FEDERATION_CATALOG_TIMEOUT_MS)]))
          } catch (error) {
            failed = true
            this.report('list-workspaces', host, error)
          }
        }
        await this.refreshSessions(host, AbortSignal.any([signal, AbortSignal.timeout(FEDERATION_CATALOG_TIMEOUT_MS)]))
      } catch (error) {
        failed = true
        this.report('list-sessions', host, error)
      }
      if (failed && !signal.aborted) this.refreshBlockedUntil.set(host.deviceId, Date.now() + FEDERATION_REFRESH_COOLDOWN_MS)
      else this.refreshBlockedUntil.delete(host.deviceId)
    }))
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
    if (host.workspaceIds === undefined && host.virtual !== true) return undefined
    // A filtered source must fail closed until its Workspace baseline is
    // available. Callers that need a complete first Session list load that
    // baseline first (see refreshSessionRows).
    if (this.catalogs.get(host.deviceId)?.workspacesLoaded !== true) return new Set<string>()
    const selection = host.workspaceIds
    const allowed = new Set<string>()
    for (const workspace of this.catalogs.get(host.deviceId)?.workspaces ?? []) {
      if (typeof workspace.workspaceId !== 'string'
        || (selection !== undefined && !selection.has(nativeId(host, workspace.workspaceId)))) continue
      if (!Array.isArray(workspace.sessionIds)) continue
      for (const id of workspace.sessionIds) if (typeof id === 'string') allowed.add(id)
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
    const items = [...localPayload, ...this.remoteSessions()]
    items.sort((left, right) => {
      const a = isRecord(left) && typeof left.updatedAt === 'number' ? left.updatedAt : 0
      const b = isRecord(right) && typeof right.updatedAt === 'number' ? right.updatedAt : 0
      return b - a
    })
    return { ...(isRecord(local) ? local : {}), items: items.slice(0, SESSION_LIST_MAX_ROWS) }
  }

  private async mergeSearch(local: unknown, query: string, signal: AbortSignal): Promise<unknown> {
    if (!isRecord(local) || !Array.isArray(local.items)) return local
    const items = [...local.items]
    let hasMore = local.hasMore === true
    await Promise.all([...this.sources.values()].map(async host => {
      try {
        const remote = await this.transport.invoke(host.deviceId, {
          namespace: 'session', method: 'search', args: { request: { query } }, signal,
        })
        if (!isRecord(remote) || !Array.isArray(remote.items)) return
        const allowed = this.allowedSessionIds(host)
        for (const item of remote.items) {
          if (!isRecord(item) || typeof item.sessionId !== 'string') continue
          const mapped = mapPayload(item, undefined, host, true)
          if (!isRecord(mapped) || typeof mapped.sessionId !== 'string') continue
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

  /** Try to serve an in-process Gateway invocation; returns undefined for local routing. */
  async invoke(request: TypertGatewayRequest, localInvoke: (request: TypertGatewayRequest) => Promise<unknown>): Promise<{ handled: boolean; value?: unknown }> {
    if (!this.active) return { handled: false }
    const endpoint = `${request.namespace}/${request.method}`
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
    if (!this.active) return undefined
    if (endpoint === '$events/result') return await this.dispatchEventResult(payload, signal)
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
    if (route === undefined) return undefined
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
      await this.refreshAll(signal)
      const local = await localOpen()
      return this.projectWorkspaceStream(local)
    }
    if (endpoint === '$events') {
      const local = await localOpen()
      return this.mergeEvents(local, signal)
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
          try {
            const stream = await this.transport.open(host.deviceId, '$events', { args: {} }, sourceSignal)
            let remoteClientId: string | undefined
            for await (const frame of stream) {
              if (lifetime.aborted || sourceLifetime.signal.aborted
                || this.sourceLifetimes.get(host.deviceId) !== sourceLifetime) break
              const current = this.sources.get(host.deviceId)
              if (current === undefined) break
              if (remoteClientId === undefined) {
                if (isRecord(frame) && frame.type === 'ready' && typeof frame.clientId === 'string') {
                  remoteClientId = frame.clientId
                }
                continue
              }
              const mapped = mapRemoteEventFrame(frame, current, remoteClientId, this.eventRoutes,
                this.allowedSessionIds(current))
              if (mapped !== undefined) queue.push(mapped)
            }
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
