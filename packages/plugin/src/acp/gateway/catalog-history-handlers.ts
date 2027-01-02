import { RpcError } from '../../safe-error.js'
import { readSessionUpstreamFailure } from '../../session-upstream-failure.js'
import type { AcpHistoryMetadata, CursorAcpLike } from '../adapters/cursor-process.js'
import {
  discoverAntigravitySessions,
  loadTranscriptEvents,
  loadTranscriptPage,
} from '../adapters/antigravity/transcript-loader.js'
import { catalogCwdCandidates } from '../catalog-cwd.js'
import { acpHistoryEventSeq, sliceAcpHistoryEvents } from '../history-pagination.js'
import {
  isRecord,
  normalizeSessionTitle,
  parsePublicSessionId,
  shortSessionId,
} from './helpers.js'
import type {
  CatalogSessionItem,
  GatewayCallContext,
  GatewayHostContext,
  HistoryTarget,
  PagedHistoryCacheEntry,
} from './types.js'

const PAGED_HISTORY_CACHE_TTL_MS = 5 * 60_000
const MAX_PAGED_HISTORY_ENTRY_BYTES = 8 * 1024 * 1024
const MAX_PAGED_HISTORY_CACHE_BYTES = 16 * 1024 * 1024
const MAX_PAGED_HISTORY_CACHE_ENTRIES = 8

export function resolveHistoryTarget(host: GatewayHostContext, params: Record<string, unknown>): HistoryTarget {
  const rawSessionId = String(params.sessionId)
  const parsedPrefix = parsePublicSessionId(rawSessionId)
  const conversationId = parsedPrefix ? parsedPrefix.nativeId : rawSessionId
  const boundBackend = host.sessionBackends.get(conversationId)
  const backend = typeof params.backend === 'string'
    ? params.backend
    : parsedPrefix?.backend ?? boundBackend ?? host.defaultBackend()
  return { rawSessionId, parsedPrefix, conversationId, boundBackend, backend }
}

export function captureCatalogClient(host: GatewayHostContext, backend: string) {
  const client = host.requireAcp(backend)
  const instance = host.backendInstances.get(backend)
  return {
    client,
    assertCurrent: () => {
      if (host.closed || host.backendInstances.get(backend) !== instance || host.requireAcp(backend) !== client) {
        throw new RpcError('CURSOR_UNAVAILABLE', 'The ACP backend changed while resolving session authority.')
      }
    },
  }
}

async function resolveCatalogCwd(
  host: GatewayHostContext,
  rawCwd: string,
  assertCurrent: () => void,
): Promise<string | undefined> {
  for (const candidate of catalogCwdCandidates(rawCwd)) {
    // Directory I/O can outlive a backend restart/reconfiguration. Only the
    // directory failure is skippable; a stale generation must reject the RPC.
    const canonical = await host.requireExistingDirectory(candidate).catch(() => undefined)
    assertCurrent()
    if (canonical) return canonical
  }
  return undefined
}

async function fetchCatalogPage(
  client: CursorAcpLike,
  backend: string,
  queryCwd: string | undefined,
  cursor: string | undefined,
  assertCurrent: () => void,
): Promise<{ unsupported: true } | { unsupported: false; result: unknown }> {
  try {
    const result = await client.call('session/list', {
      ...(queryCwd ? { cwd: queryCwd } : {}),
      ...(cursor ? { cursor } : {}),
    })
    assertCurrent()
    return { unsupported: false, result }
  } catch (error) {
    // Older Cursor CLI releases or minimal mock adapters may not implement session/list.
    if (backend === 'cursor' && readSessionUpstreamFailure(error)?.code === -32601) {
      assertCurrent()
      return { unsupported: true }
    }
    throw error
  }
}

function validateCatalogPageEnvelope(
  backend: string,
  result: unknown,
): { emptyCursorFallback: true } | { emptyCursorFallback: false; sessions: unknown[]; nextCursor: string | null | undefined } {
  if (backend === 'cursor' && isRecord(result) && result.sessions === undefined && Object.keys(result).length === 0) {
    return { emptyCursorFallback: true }
  }
  if (
    !isRecord(result)
    || !Array.isArray(result.sessions)
    || (result.nextCursor != null && (typeof result.nextCursor !== 'string' || result.nextCursor.length === 0))
  ) {
    throw new RpcError('INVALID_MESSAGE', 'The ACP session catalog response is invalid.')
  }
  return {
    emptyCursorFallback: false,
    sessions: result.sessions,
    nextCursor: result.nextCursor as string | null | undefined,
  }
}

function isConflictingSessionBinding(
  host: GatewayHostContext,
  sessionId: string,
  backend: string,
  canonical: string,
): boolean {
  if (host.sessionBackends.has(sessionId) && host.sessionBackends.get(sessionId) !== backend) return true
  const trusted = host.sessionCwds.get(sessionId)
  return trusted !== undefined && (trusted.backend !== backend || trusted.cwd !== canonical)
}

async function registerCatalogSessionItem(
  host: GatewayHostContext,
  backend: string,
  cwdFilter: string | undefined,
  item: unknown,
  assertCurrent: () => void,
): Promise<CatalogSessionItem | undefined> {
  if (!isRecord(item) || typeof item.sessionId !== 'string' || typeof item.cwd !== 'string') return undefined
  const canonical = await resolveCatalogCwd(host, item.cwd, assertCurrent)
  if (!canonical || (cwdFilter && canonical !== cwdFilter)) return undefined
  if (isConflictingSessionBinding(host, item.sessionId, backend, canonical)) return undefined
  host.sessionCwds.set(item.sessionId, { backend, cwd: canonical })
  host.sessionBackends.set(item.sessionId, backend)
  if (typeof item.title === 'string') host.rememberSessionTitle(item.sessionId, item.title, { backend })
  if (backend === 'opencode' && item.archived === true) return undefined
  return {
    sessionId: item.sessionId,
    cwd: canonical,
    ...(typeof item.title === 'string' ? { title: item.title } : {}),
    ...(typeof item.updatedAt === 'string' ? { updatedAt: item.updatedAt } : {}),
  }
}

function shouldRetryWindowsUnfilteredCatalog(
  backend: string,
  queryCwd: string | undefined,
  page: number,
  sessionsLength: number,
  nextCursor: string | null | undefined,
): boolean {
  return process.platform === 'win32'
    && backend === 'antigravity'
    && queryCwd !== undefined
    && page === 0
    && sessionsLength === 0
    && nextCursor == null
}

export async function listCatalogSessions(
  host: GatewayHostContext,
  backend: string,
  cwd?: string,
): Promise<CatalogSessionItem[]> {
  const { client, assertCurrent } = captureCatalogClient(host, backend)
  const items: CatalogSessionItem[] = []
  let queryCwd: string | undefined = cwd
  let cursor: string | undefined
  const seen = new Set<string>()
  for (let page = 0; page < 100; page++) {
    const fetched = await fetchCatalogPage(client, backend, queryCwd, cursor, assertCurrent)
    if (fetched.unsupported) return items
    const validated = validateCatalogPageEnvelope(backend, fetched.result)
    if (validated.emptyCursorFallback) return items
    // On Windows, native `agy acp` may store cwds as `/d%3A/...` and return an empty page when
    // queried with a native `D:\...` cwd; fall back once to an unfiltered catalog scan.
    if (shouldRetryWindowsUnfilteredCatalog(backend, queryCwd, page, validated.sessions.length, validated.nextCursor)) {
      queryCwd = undefined
      page = -1
      continue
    }
    for (const rawItem of validated.sessions) {
      const registered = await registerCatalogSessionItem(host, backend, cwd, rawItem, assertCurrent)
      if (registered !== undefined) items.push(registered)
    }
    if (validated.nextCursor == null) return items
    if (seen.has(validated.nextCursor) || page === 99) {
      throw new RpcError('INVALID_MESSAGE', 'The ACP session catalog pagination did not complete.')
    }
    cursor = validated.nextCursor
    seen.add(cursor)
  }
  return items
}

export async function refreshCatalogSessionsCoalesced(
  host: GatewayHostContext,
  backend: string,
): Promise<CatalogSessionItem[]> {
  const { client, assertCurrent } = captureCatalogClient(host, backend)
  const existing = host.pendingCatalogRefresh.get(backend)
  if (existing !== undefined && existing.client === client) {
    const result = await existing.promise
    assertCurrent()
    return result
  }
  const entry = {
    client,
    promise: listCatalogSessions(host, backend),
  }
  host.pendingCatalogRefresh.set(backend, entry)
  try {
    const result = await entry.promise
    assertCurrent()
    return result
  } finally {
    if (host.pendingCatalogRefresh.get(backend) === entry) {
      host.pendingCatalogRefresh.delete(backend)
    }
  }
}

export async function catalogSessionCwd(
  host: GatewayHostContext,
  backend: string,
  sessionId: string,
): Promise<string> {
  const { assertCurrent } = captureCatalogClient(host, backend)
  if (!host.sessionCwds.has(sessionId)) await host.refreshCatalogSessionsCoalesced(backend)
  assertCurrent()
  const session = host.sessionCwds.get(sessionId)
  if (!session || session.backend !== backend) {
    throw new RpcError('ACP_WORKSPACE_UNAVAILABLE', 'The ACP session has no trusted workspace.')
  }
  const canonical = await host.requireExistingDirectory(session.cwd)
  assertCurrent()
  const current = host.sessionCwds.get(sessionId)
  if (canonical !== session.cwd || current?.backend !== backend || current.cwd !== canonical) {
    throw new RpcError('ACP_WORKSPACE_UNAVAILABLE', 'The ACP session workspace authority changed.')
  }
  return canonical
}

export function deletePagedHistoryCacheEntry(host: GatewayHostContext, key: string): void {
  const existing = host.pagedHistoryCache.get(key)
  if (!existing) return
  host.pagedHistoryCache.delete(key)
  host.pagedHistoryCacheBytes = Math.max(0, host.pagedHistoryCacheBytes - existing.bytes)
}

export function clearPagedHistoryCachePrefix(host: GatewayHostContext, prefix: string): void {
  for (const key of [...host.pagedHistoryCache.keys()]) {
    if (key.startsWith(prefix)) deletePagedHistoryCacheEntry(host, key)
  }
}

export function isHistoryEpochValid(host: GatewayHostContext, sessionId: string, readEpoch: number): boolean {
  return readEpoch > host.minValidHistoryEpoch && readEpoch > (host.historyInvalidatedAt.get(sessionId) ?? 0)
}

export function invalidateSessionHistory(host: GatewayHostContext, sessionId: string): void {
  const invalidationEpoch = ++host.historyEpoch
  host.historyInvalidatedAt.delete(sessionId)
  host.historyInvalidatedAt.set(sessionId, invalidationEpoch)
  while (host.historyInvalidatedAt.size > 256) {
    const oldestKey = host.historyInvalidatedAt.keys().next().value
    if (oldestKey === undefined) break
    const oldestEpoch = host.historyInvalidatedAt.get(oldestKey) ?? 0
    host.minValidHistoryEpoch = Math.max(host.minValidHistoryEpoch, oldestEpoch)
    host.historyInvalidatedAt.delete(oldestKey)
  }
  for (const key of host.pagedHistoryCache.keys()) {
    if (key.endsWith(`:${sessionId}`)) deletePagedHistoryCacheEntry(host, key)
  }
  for (const key of host.pendingHistoryReads.keys()) {
    if (key.endsWith(`:${sessionId}`)) host.pendingHistoryReads.delete(key)
  }
  for (const instance of host.backendInstances.values()) {
    instance.client.invalidateHistoryMetadata?.(sessionId)
  }
}

export function getPagedHistoryCache(
  host: GatewayHostContext,
  key: string,
  client: CursorAcpLike,
  conversationId: string,
  cwd: string,
): PagedHistoryCacheEntry | undefined {
  const entry = host.pagedHistoryCache.get(key)
  if (!entry) return undefined
  if (
    entry.client !== client
    || entry.cwd !== cwd
    || !isHistoryEpochValid(host, conversationId, entry.readEpoch)
    || Date.now() - entry.cachedAt > PAGED_HISTORY_CACHE_TTL_MS
  ) {
    deletePagedHistoryCacheEntry(host, key)
    return undefined
  }
  host.pagedHistoryCache.delete(key)
  host.pagedHistoryCache.set(key, entry)
  return entry
}

export function setPagedHistoryCache(
  host: GatewayHostContext,
  key: string,
  input: {
    readEpoch: number
    client: CursorAcpLike
    cwd: string
    events: unknown[]
    metadata?: AcpHistoryMetadata
  },
): void {
  const now = Date.now()
  for (const [candidateKey, candidate] of [...host.pagedHistoryCache.entries()]) {
    if (now - candidate.cachedAt > PAGED_HISTORY_CACHE_TTL_MS) deletePagedHistoryCacheEntry(host, candidateKey)
  }
  const bytes = Buffer.byteLength(JSON.stringify(input.events))
  if (bytes > MAX_PAGED_HISTORY_ENTRY_BYTES) return
  deletePagedHistoryCacheEntry(host, key)
  host.pagedHistoryCache.set(key, { ...input, bytes, cachedAt: now })
  host.pagedHistoryCacheBytes += bytes
  while (host.pagedHistoryCache.size > MAX_PAGED_HISTORY_CACHE_ENTRIES || host.pagedHistoryCacheBytes > MAX_PAGED_HISTORY_CACHE_BYTES) {
    const oldestKey = host.pagedHistoryCache.keys().next().value
    if (oldestKey === undefined) break
    deletePagedHistoryCacheEntry(host, oldestKey)
  }
}

function assertHasCurrentWaiter(waiters: ReadonlySet<() => void>): void {
  let scopeError: unknown
  for (const checkScope of waiters) {
    try {
      checkScope()
      return
    } catch (error) {
      scopeError = error
    }
  }
  throw scopeError ?? new RpcError('ACP_HISTORY_CANCELLED', 'The ACP history read was cancelled.')
}

function startCatalogHistoryRead(
  host: GatewayHostContext,
  key: string,
  backend: string,
  client: CursorAcpLike,
  history: (sessionId: string, cwd: string, signal?: AbortSignal, beforeSeq?: number) => Promise<unknown[]>,
  conversationId: string,
  cwd: string,
  replayBefore?: number,
) {
  const readEpoch = ++host.historyEpoch
  const controller = new AbortController()
  const waiters = new Set<() => void>()
  const previous = host.backendHistoryChains.get(backend) ?? Promise.resolve()
  const promise = previous.then(async () => {
    controller.signal.throwIfAborted()
    assertHasCurrentWaiter(waiters)
    if (host.requireAcp(backend) !== client) {
      throw new RpcError('CURSOR_UNAVAILABLE', 'The ACP backend is not ready.')
    }
    const events = replayBefore === undefined
      ? await history(conversationId, cwd, controller.signal)
      : await history(conversationId, cwd, controller.signal, replayBefore)
    if (!isHistoryEpochValid(host, conversationId, readEpoch)) {
      client.invalidateHistoryMetadata?.(conversationId)
      return { events }
    }
    return { events, metadata: client.lastHistoryMetadata?.(conversationId) }
  }).finally(() => {
    if (host.backendHistoryChains.get(backend) === nextChain) host.backendHistoryChains.delete(backend)
    if (host.pendingHistoryReads.get(key)?.promise === promise) host.pendingHistoryReads.delete(key)
  })
  const nextChain = promise.then(() => undefined, () => undefined)
  host.backendHistoryChains.set(backend, nextChain)
  const read = { client, readEpoch, controller, waiters, promise }
  host.pendingHistoryReads.set(key, read)
  return read
}

export async function readCatalogHistory(
  host: GatewayHostContext,
  backend: string,
  client: CursorAcpLike,
  history: (sessionId: string, cwd: string, signal?: AbortSignal, beforeSeq?: number) => Promise<unknown[]>,
  conversationId: string,
  cwd: string,
  assertCurrent: () => void,
  signal?: AbortSignal,
  replayBefore?: number,
): Promise<{ events: unknown[]; metadata?: AcpHistoryMetadata; readEpoch: number }> {
  assertCurrent()
  const key = replayBefore === undefined ? `${backend}:${conversationId}` : `page/${replayBefore}/${backend}:${conversationId}`
  let read = host.pendingHistoryReads.get(key)
  if (
    read === undefined
    || read.client !== client
    || read.controller.signal.aborted
    || !isHistoryEpochValid(host, conversationId, read.readEpoch)
  ) {
    read = startCatalogHistoryRead(host, key, backend, client, history, conversationId, cwd, replayBefore)
  }
  const { controller, waiters, promise, readEpoch } = read
  waiters.add(assertCurrent)
  const onAbort = () => {
    waiters.delete(assertCurrent)
    if (waiters.size === 0) controller.abort(signal?.reason)
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const result = await promise
    assertCurrent()
    return { ...result, readEpoch }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    waiters.delete(assertCurrent)
  }
}

export async function handleSessionRename(host: GatewayHostContext, ctx: GatewayCallContext): Promise<unknown> {
  const backend = String(ctx.call.params.backend)
  const sessionId = String(ctx.call.params.sessionId)
  const title = String(ctx.call.params.title)
  host.requireAcp(backend)
  let knownBackend = host.sessionBackends.get(sessionId) ?? host.sessionCwds.get(sessionId)?.backend
  if (knownBackend === undefined && host.isNativeCatalogBackend(backend)) {
    const resolved = await host.catalogSessionCwd(backend, sessionId).catch(error => {
      if (error instanceof RpcError && error.code === 'ACP_WORKSPACE_UNAVAILABLE') return undefined
      throw error
    })
    ctx.assertCurrent()
    if (resolved !== undefined) {
      knownBackend = host.sessionBackends.get(sessionId) ?? host.sessionCwds.get(sessionId)?.backend
    }
  }
  if (knownBackend !== backend) throw new RpcError('INVALID_MESSAGE', 'Unknown session for this ACP backend.')
  await host.workspaceStore.renameSession(backend, sessionId, title)
  ctx.assertCurrent()
  host.rememberSessionTitle(sessionId, title, { backend, override: true })
  return { sessionId, title }
}

export async function handleSessionPin(host: GatewayHostContext, ctx: GatewayCallContext): Promise<unknown> {
  const backend = String(ctx.call.params.backend)
  host.requireAcp(backend)
  const pinnedSessionIds = await host.workspaceStore.pinSession(backend, String(ctx.call.params.sessionId))
  return { pinnedSessionIds }
}

export async function handleSessionUnpin(host: GatewayHostContext, ctx: GatewayCallContext): Promise<unknown> {
  const backend = String(ctx.call.params.backend)
  host.requireAcp(backend)
  const pinnedSessionIds = await host.workspaceStore.unpinSession(backend, String(ctx.call.params.sessionId))
  return { pinnedSessionIds }
}

function assertOpencodeArchiveInstance(
  host: GatewayHostContext,
  client: CursorAcpLike,
  instance: unknown,
  message: string,
): void {
  if (host.closed || host.requireAcp('opencode') !== client || host.backendInstances.get('opencode') !== instance) {
    throw new RpcError('OPENCODE_ARCHIVE_UNAVAILABLE', message)
  }
}

export async function handleSessionArchive(host: GatewayHostContext, ctx: GatewayCallContext): Promise<unknown> {
  const sessionId = String(ctx.call.params.sessionId)
  if (host.archivingSessions.has(sessionId) || host.opencodeOperations.has(sessionId)) {
    throw new RpcError('ACP_SESSION_BUSY', 'The OpenCode session is busy.')
  }
  host.archivingSessions.add(sessionId)
  try {
    const backend = 'opencode'
    const client = host.requireAcp(backend) as CursorAcpLike & { archiveSession?: (sessionId: string, cwd: string) => Promise<void> }
    const instance = host.backendInstances.get(backend)
    const cwd = await host.catalogSessionCwd(backend, sessionId)
    ctx.assertCurrent()
    assertOpencodeArchiveInstance(host, client, instance, 'The OpenCode backend changed. Refresh the session list.')
    if (host.promptsInProgress.has(sessionId) || [...host.approvals.values()].some(item => item.sessionId === sessionId)) {
      throw new RpcError('ACP_SESSION_BUSY', 'Stop the OpenCode reply and resolve its approvals before archiving.')
    }
    if (!client.archiveSession) {
      throw new RpcError('OPENCODE_ARCHIVE_UNAVAILABLE', 'The Host OpenCode adapter does not support native archiving.')
    }
    ctx.diagnosticScope.authorized = true
    await client.archiveSession(sessionId, cwd)
    host.invalidateSessionHistory(sessionId)
    assertOpencodeArchiveInstance(host, client, instance, 'The OpenCode backend changed. Refresh the session list to confirm the archive state.')
    const result = { backend, sessionId, archived: true } as const
    host.inboundChain = host.inboundChain.then(async () => {
      if (!host.closed && host.backendInstances.get(backend) === instance) {
        await Promise.allSettled([...host.peers.values()].map(peer => peer.publishArchived(result)))
      }
    })
    await host.inboundChain
    if (host.closed || host.backendInstances.get(backend) !== instance) {
      throw new RpcError('OPENCODE_ARCHIVE_UNAVAILABLE', 'The OpenCode backend changed. Refresh the session list to confirm the archive state.')
    }
    return result
  } finally {
    host.archivingSessions.delete(sessionId)
  }
}

async function listLegacyAntigravitySessions(
  host: GatewayHostContext,
  ctx: GatewayCallContext,
  path: string,
  limit: number,
  offset: number,
): Promise<unknown> {
  const backend = 'antigravity'
  // Workspace selection loads history before the user presses New.
  // Prepare one idle process in that directory without awaiting startup.
  if (path.trim() !== '' && ctx.call.params.prewarm !== false) {
    const cwd = await host.requireExistingDirectory(path)
    ctx.assertCurrent()
    host.requireAcp('antigravity').prewarmSession?.(cwd)
  }
  const paged = ctx.call.params.offset !== undefined
  const found = await discoverAntigravitySessions(path, offset + limit + (paged ? 1 : 0))
  const items = found.slice(offset, offset + limit)
  const cwd = path ? await host.requireExistingDirectory(path) : undefined
  ctx.assertCurrent()
  if (cwd) {
    for (const { conversationId } of items) {
      const bound = host.sessionBackends.get(conversationId)
      const known = host.sessionCwds.get(conversationId)
      if ((bound !== undefined && bound !== backend) || (known && (known.backend !== backend || known.cwd !== cwd))) {
        throw new RpcError('ACP_SESSION_COLLISION', 'The session has conflicting workspace bindings.')
      }
      host.sessionCwds.set(conversationId, { backend, cwd })
    }
  }
  const titles = await host.workspaceStore.getSessionTitles(backend)
  ctx.assertCurrent()
  for (const item of items) {
    const overridden = titles.get(item.conversationId)
    if (overridden !== undefined) host.rememberSessionTitle(item.conversationId, overridden, { backend, override: true })
    else host.rememberSessionTitle(item.conversationId, item.title, { backend })
  }
  host.logger.debug('ACP session list fetched', { count: items.length })
  return {
    ...(paged ? { hasMore: found.length > offset + limit } : {}),
    items: items.map(item => ({
      ...item,
      ...(cwd ? { cwd } : {}),
      ...(titles.has(item.conversationId) ? { title: titles.get(item.conversationId), titleOverridden: true } : {}),
    })),
  }
}

function formatNativeCatalogSessionTitle(
  host: GatewayHostContext,
  backend: string,
  item: CatalogSessionItem,
  titles: ReadonlyMap<string, string>,
): string {
  const overridden = titles.get(item.sessionId)
  if (overridden !== undefined) return overridden
  if (backend === 'opencode' && host.emptyOpencodeSessions.has(item.sessionId) && !normalizeSessionTitle(item.title, backend)) {
    return ''
  }
  return item.title ?? 'Untitled Session'
}

async function listNativeCatalogSessions(
  host: GatewayHostContext,
  ctx: GatewayCallContext,
  backend: string,
  path: string,
  limit: number,
  offset: number,
): Promise<unknown> {
  const cwd = path ? await host.requireExistingDirectory(path) : undefined
  const sessions = cwd === undefined
    ? await host.refreshCatalogSessionsCoalesced(backend)
    : await listCatalogSessions(host, backend, cwd)
  const titles = await host.workspaceStore.getSessionTitles(backend)
  ctx.assertCurrent()
  for (const item of sessions) {
    const overridden = titles.get(item.sessionId)
    if (overridden !== undefined) host.rememberSessionTitle(item.sessionId, overridden, { backend, override: true })
  }
  if (ctx.call.params.prewarm !== false && sessions.length > 0) {
    host.requireAcp(backend).prewarmHistory?.()
  }
  sessions.sort((a, b) => (Date.parse(b.updatedAt ?? '') || 0) - (Date.parse(a.updatedAt ?? '') || 0)
    || a.sessionId.localeCompare(b.sessionId))
  const pinnedSessionIds = await host.workspaceStore.getPinnedSessions(backend)
  return {
    ...(ctx.call.params.offset === undefined ? {} : { hasMore: sessions.length > offset + limit }),
    items: sessions.slice(offset, offset + limit).map(item => ({
      conversationId: item.sessionId,
      title: formatNativeCatalogSessionTitle(host, backend, item, titles),
      ...(titles.has(item.sessionId) ? { titleOverridden: true } : {}),
      createdAt: Date.parse(item.updatedAt ?? '') || 0,
      updatedAt: Date.parse(item.updatedAt ?? '') || 0,
      cwd: item.cwd,
    })),
    ...(backend === 'opencode' || pinnedSessionIds.length > 0 ? { pinnedSessionIds } : {}),
  }
}

export async function handleSessionList(host: GatewayHostContext, ctx: GatewayCallContext): Promise<unknown> {
  const limit = typeof ctx.call.params.limit === 'number' ? ctx.call.params.limit : 30
  const offset = Number(ctx.call.params.offset ?? 0)
  const path = String(ctx.call.params.path || '')
  const backend = typeof ctx.call.params.backend === 'string' ? ctx.call.params.backend : host.defaultBackend()
  if (backend === 'antigravity' && !host.isNativeCatalogBackend('antigravity')) {
    return listLegacyAntigravitySessions(host, ctx, path, limit, offset)
  }
  if (host.isNativeCatalogBackend(backend)) {
    return listNativeCatalogSessions(host, ctx, backend, path, limit, offset)
  }
  return { items: [], ...(ctx.call.params.offset === undefined ? {} : { hasMore: false }) }
}

function buildHistoryMetadataFields(cachedMeta: AcpHistoryMetadata | undefined): Record<string, unknown> {
  if (!cachedMeta) return {}
  const nonEmptyModes = cachedMeta.modes && Array.isArray(cachedMeta.modes.availableModes) && cachedMeta.modes.availableModes.length > 0
    ? cachedMeta.modes
    : undefined
  return {
    ...(cachedMeta.models !== undefined ? { models: cachedMeta.models } : {}),
    ...(nonEmptyModes ? { modes: nonEmptyModes } : {}),
    ...(cachedMeta.commands && cachedMeta.commands.length > 0 ? { commands: cachedMeta.commands } : {}),
    ...(cachedMeta.contextUsage !== undefined ? { contextUsage: cachedMeta.contextUsage } : {}),
  }
}

function buildNativeHistoryResponse(
  host: GatewayHostContext,
  conversationId: string,
  fullEvents: unknown[],
  cachedMeta: AcpHistoryMetadata | undefined,
  persistedPreset: string | undefined,
  paginated: boolean,
  beforeSeq: number | undefined,
  maxMessages: number | undefined,
  replayBefore: number | undefined,
) {
  const page = paginated ? sliceAcpHistoryEvents(fullEvents, beforeSeq, maxMessages) : undefined
  const events = page ? page.events : fullEvents
  return {
    events,
    ...(page ? {
      hasMore: page.hasMore || (replayBefore !== undefined && (page.oldestSeq ?? 0) > 0),
      ...(page.oldestSeq !== undefined ? { oldestSeq: page.oldestSeq } : {}),
    } : {}),
    running: host.hasTurnInFlight(conversationId),
    ...(persistedPreset ? { permissionPreset: persistedPreset } : {}),
    ...buildHistoryMetadataFields(cachedMeta),
  }
}

async function loadOrReadNativeHistoryEvents(
  host: GatewayHostContext,
  ctx: GatewayCallContext,
  backend: string,
  client: CursorAcpLike,
  historyFn: (sessionId: string, cwd: string, signal?: AbortSignal, beforeSeq?: number) => Promise<unknown[]>,
  conversationId: string,
  cwd: string,
  paginated: boolean,
  beforeSeq: number | undefined,
  replayBefore: number | undefined,
): Promise<{ fullEvents: unknown[]; cachedMeta: AcpHistoryMetadata | undefined }> {
  const cacheKey = `${backend}:${conversationId}`
  const cached = paginated && beforeSeq !== undefined
    ? host.getPagedHistoryCache(cacheKey, client, conversationId, cwd)
    : undefined
  if (cached !== undefined && (replayBefore === undefined || (acpHistoryEventSeq(cached.events[0]) ?? 0) < replayBefore)) {
    return {
      fullEvents: cached.events,
      cachedMeta: cached.metadata ?? client.lastHistoryMetadata?.(conversationId),
    }
  }
  const read = await readCatalogHistory(
    host, backend, client, historyFn, conversationId, cwd, ctx.assertCurrent, ctx.historySignal, replayBefore,
  )
  if (backend === 'opencode' && read.events.length) host.emptyOpencodeSessions.delete(conversationId)
  if (!host.backendHistoryChains.has(backend)) client.prewarmHistory?.()
  let cachedMeta: AcpHistoryMetadata | undefined
  if (isHistoryEpochValid(host, conversationId, read.readEpoch)) {
    cachedMeta = read.metadata
    if (paginated && (replayBefore === undefined || beforeSeq === undefined)) {
      setPagedHistoryCache(host, cacheKey, {
        readEpoch: read.readEpoch, client, cwd, events: read.events, metadata: cachedMeta,
      })
    }
  }
  return { fullEvents: read.events, cachedMeta }
}

export async function handleNativeCatalogHistory(
  host: GatewayHostContext,
  ctx: GatewayCallContext,
  target: HistoryTarget,
  persistedPreset: string | undefined,
  beforeSeq: number | undefined,
  maxMessages: number | undefined,
  paginated: boolean,
): Promise<unknown> {
  const { backend, conversationId } = target
  const cwd = await host.catalogSessionCwd(backend, conversationId)
  ctx.assertCurrent()
  ctx.diagnosticScope.authorized = true
  // History uses an isolated reader and must neither require nor claim
  // the live session's control ownership.
  const client = host.requireAcp(backend) as CursorAcpLike & {
    history?: (sessionId: string, cwd: string, signal?: AbortSignal, beforeSeq?: number) => Promise<unknown[]>
  }
  if (!client.history) {
    if (ctx.scoped) throw new RpcError('ACP_HISTORY_UNAVAILABLE', 'This backend cannot read session history.')
    return {
      events: [],
      ...(paginated ? { hasMore: false } : {}),
      running: host.hasTurnInFlight(conversationId),
      ...(persistedPreset ? { permissionPreset: persistedPreset } : {}),
    }
  }
  const replayBefore = backend === 'antigravity' && paginated ? beforeSeq ?? Number.MAX_SAFE_INTEGER : undefined
  const { fullEvents, cachedMeta } = await loadOrReadNativeHistoryEvents(
    host, ctx, backend, client, client.history.bind(client), conversationId, cwd, paginated, beforeSeq, replayBefore,
  )
  return buildNativeHistoryResponse(host, conversationId, fullEvents, cachedMeta, persistedPreset, paginated, beforeSeq, maxMessages, replayBefore)
}

export async function handleLegacyAntigravityHistory(
  host: GatewayHostContext,
  ctx: GatewayCallContext,
  target: HistoryTarget,
  persistedPreset: string | undefined,
  beforeSeq: number | undefined,
  maxMessages: number | undefined,
  paginated: boolean,
): Promise<unknown> {
  const { conversationId, rawSessionId } = target
  if (paginated) {
    ctx.historySignal?.throwIfAborted()
    const page = await loadTranscriptPage(conversationId, rawSessionId, {
      ...(beforeSeq !== undefined ? { beforeSeq } : {}),
      ...(maxMessages !== undefined ? { maxMessages } : {}),
      signal: ctx.historySignal,
    })
    ctx.historySignal?.throwIfAborted()
    ctx.assertCurrent()
    host.logger.debug('ACP session history fetched', {
      sessionId: shortSessionId(rawSessionId),
      eventCount: page.events.length,
    })
    return {
      events: page.events,
      hasMore: page.hasMore,
      ...(page.oldestSeq !== undefined ? { oldestSeq: page.oldestSeq } : {}),
      running: host.hasTurnInFlight(conversationId),
      ...(persistedPreset ? { permissionPreset: persistedPreset } : {}),
    }
  }
  ctx.historySignal?.throwIfAborted()
  const events = await loadTranscriptEvents(conversationId, rawSessionId, undefined, { signal: ctx.historySignal })
  ctx.historySignal?.throwIfAborted()
  ctx.assertCurrent()
  host.logger.debug('ACP session history fetched', {
    sessionId: shortSessionId(rawSessionId),
    eventCount: events.length,
  })
  return {
    events,
    running: host.hasTurnInFlight(conversationId),
    ...(persistedPreset ? { permissionPreset: persistedPreset } : {}),
  }
}

export async function handleSessionHistory(host: GatewayHostContext, ctx: GatewayCallContext): Promise<unknown> {
  const target = resolveHistoryTarget(host, ctx.call.params)
  if (
    (target.boundBackend !== undefined && target.boundBackend !== target.backend)
    || (target.parsedPrefix && target.parsedPrefix.backend !== target.backend)
  ) {
    throw new RpcError('INVALID_MESSAGE', 'The ACP session backend does not match.')
  }
  const beforeSeq = typeof ctx.call.params.beforeSeq === 'number' ? ctx.call.params.beforeSeq : undefined
  const maxMessages = typeof ctx.call.params.maxMessages === 'number' ? ctx.call.params.maxMessages : undefined
  const paginated = beforeSeq !== undefined || maxMessages !== undefined
  host.requireAcp(target.backend)
  const persistedPreset = host.sessionPermissions.get(target.conversationId)
    ?? await host.workspaceStore.getSessionPermission(target.conversationId)
  if (persistedPreset) host.sessionPermissions.set(target.conversationId, persistedPreset)
  if (host.isNativeCatalogBackend(target.backend)) {
    return handleNativeCatalogHistory(host, ctx, target, persistedPreset, beforeSeq, maxMessages, paginated)
  }
  if (target.backend !== 'antigravity') {
    return {
      events: [],
      ...(paginated ? { hasMore: false } : {}),
      running: host.hasTurnInFlight(target.conversationId),
    }
  }
  return handleLegacyAntigravityHistory(host, ctx, target, persistedPreset, beforeSeq, maxMessages, paginated)
}
