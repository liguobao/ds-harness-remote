import {
  PLUGIN_GRIND_CAPABILITY,
  computeRemotePluginAccessStatus,
  type RemotePluginAccessSummary,
} from '@ds-harness-remote/protocol'
import type { SafeLogger } from './logging.js'
import { RpcError } from './safe-error.js'

const CORDIS_ORIGINAL = Symbol.for('cordis.original')
const CORDIS_FIBER = Symbol.for('cordis.fiber')
const INCLUDE_ENTRY_PREFIX = 'include:'

const GRIND_PLUGIN_IDS = new Set([
  'dsh-grind',
  '@deepseek-ai/dsh-grind',
  'dsh-diagnostic-tutor',
  'diagnostic-tutor',
])

const DS_BOT_PLUGIN_IDS = new Set([
  'ds-bot',
  'dsbot-engine',
  'dsh-bot',
  '@deepseek-ai/dsh-bot',
])

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

export interface CordisFiberLike {
  readonly id?: unknown
  readonly name?: unknown
  readonly active?: unknown
  readonly disposed?: unknown
  readonly parent?: CordisFiberLike
  readonly runtime?: { readonly name?: unknown }
  readonly entry?: { readonly id?: unknown; readonly options?: { readonly id?: unknown; readonly name?: unknown } }
}

export interface WebPrefixOwner {
  readonly prefix: string
  readonly pluginName?: string
  readonly entryId?: string
  readonly fiberId?: string
  readonly token: symbol
  readonly active: () => boolean
}

export interface ObservableWebRouteInput {
  readonly kind?: unknown
  readonly path?: unknown
  readonly fiber?: CordisFiberLike
  readonly owner?: unknown
}

export interface ObservableWebServerLike {
  readonly port?: number
  getOrigin?(): string
  register?(route: ObservableWebRouteInput): (() => void | Promise<void>) | void
  readonly routes?: Iterable<unknown>
  readonly prefixRoutes?: Iterable<unknown> | ReadonlyMap<string, unknown>
  listRoutes?(): Iterable<unknown>
}

export interface PluginHttpContextLike {
  readonly fiber?: CordisFiberLike
  readonly registry?: { values(): Iterable<CordisFiberLike | undefined> }
  readonly events?: unknown
  get?(name: string, required?: boolean): unknown
  emit?(...args: unknown[]): void
  inject?(deps: readonly string[], callback: (ctx: PluginHttpContextLike) => void): { dispose?(): void } | undefined
}

export interface WebRouteObserver {
  readonly webPrefixOwners: Map<string, WebPrefixOwner>
  verifyPrefixOwner(requestPath: string, isAllowedOwner: (owner: WebPrefixOwner) => boolean): boolean
  dispose(): void
}

function originalObject(value: unknown): unknown {
  return typeof value === 'object' && value !== null ? (Reflect.get(value, CORDIS_ORIGINAL) ?? value) : value
}

function safeGetService(ctx: PluginHttpContextLike | undefined, name: string): unknown {
  if (ctx === undefined) return undefined
  try {
    return ctx.get?.(name, false)
  } catch {
    return undefined
  }
}

export function normalizePluginIdentifier(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim().toLowerCase()
  if (trimmed === '') return undefined
  return trimmed.startsWith(INCLUDE_ENTRY_PREFIX) ? trimmed.slice(INCLUDE_ENTRY_PREFIX.length) : trimmed
}

export function isGrindPluginIdentifier(value: unknown): boolean {
  const normalized = normalizePluginIdentifier(value)
  return normalized !== undefined && GRIND_PLUGIN_IDS.has(normalized)
}

export function isDsBotPluginIdentifier(value: unknown): boolean {
  const normalized = normalizePluginIdentifier(value)
  return normalized !== undefined && DS_BOT_PLUGIN_IDS.has(normalized)
}

export function isGrindPrefixOwner(owner: WebPrefixOwner): boolean {
  return isGrindPluginIdentifier(owner.pluginName) || isGrindPluginIdentifier(owner.entryId)
}

export function normalizeRoutePrefix(rawPath: string): string | undefined {
  if (rawPath === '' || !rawPath.startsWith('/')) return undefined
  if (rawPath.includes('?') || rawPath.includes('#') || rawPath.includes('\\') || rawPath.includes('\0')) return undefined
  let normalized = rawPath
  while (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1)
  }
  return normalized
}

function isFiberAlive(fiber: CordisFiberLike | undefined): boolean {
  if (fiber === undefined) return true
  if (fiber.disposed === true) return false
  if (fiber.active === false) return false
  return true
}

function extractOwnerMetadata(
  receiver: unknown,
  route: ObservableWebRouteInput,
  loader?: { locate?(fiber?: unknown): string | undefined },
): Omit<WebPrefixOwner, 'prefix' | 'token'> {
  const receiverFiber = typeof receiver === 'object' && receiver !== null
    ? (Reflect.get(receiver, CORDIS_FIBER) as CordisFiberLike | undefined)
    : undefined
  const fiber = route.fiber ?? receiverFiber
  const ownerObj = typeof route.owner === 'object' && route.owner !== null
    ? (route.owner as { pluginName?: unknown; name?: unknown; entryId?: unknown; id?: unknown })
    : undefined
  const ownerString = typeof route.owner === 'string' ? route.owner : undefined

  let pluginName = normalizePluginIdentifier(
    ownerObj?.pluginName ?? ownerObj?.name ?? ownerString ?? fiber?.name ?? fiber?.runtime?.name,
  )
  let entryId = normalizePluginIdentifier(
    ownerObj?.entryId ?? ownerObj?.id ?? fiber?.entry?.id ?? fiber?.entry?.options?.id ?? fiber?.entry?.options?.name,
  )
  if (entryId === undefined && fiber !== undefined && typeof loader?.locate === 'function') {
    try {
      entryId = normalizePluginIdentifier(loader.locate(fiber))
    } catch {
      // Ignore loader lookup failures; remain fail-closed when unknown.
    }
  }
  if (pluginName === undefined && fiber?.parent !== undefined) {
    pluginName = normalizePluginIdentifier(fiber.parent.name)
  }
  const fiberId = typeof fiber?.id === 'string' && fiber.id !== '' ? fiber.id : undefined
  return {
    ...(pluginName === undefined ? {} : { pluginName }),
    ...(entryId === undefined ? {} : { entryId }),
    ...(fiberId === undefined ? {} : { fiberId }),
    active: () => isFiberAlive(fiber),
  }
}

/**
 * Observe `webServer` `kind: 'prefix'` registrations and capture real Cordis
 * fiber ownership in `webPrefixOwners`. Restores wrapped `webServer.register`
 * cleanly on disposal.
 */
export function observeWebRoutes(
  ctx: PluginHttpContextLike,
  rootCtx?: PluginHttpContextLike,
): WebRouteObserver {
  const webPrefixOwners = new Map<string, WebPrefixOwner>()
  const cleanups: Array<() => void> = []
  const wrappedServers = new WeakSet<object>()

  const resolveLoader = () => (safeGetService(ctx, 'loader') ?? safeGetService(rootCtx, 'loader')) as
    { locate?(fiber?: unknown): string | undefined } | undefined

  const recordPrefixOwner = (
    prefix: string,
    receiver: unknown,
    route: ObservableWebRouteInput,
  ): symbol => {
    const token = Symbol('webPrefixOwner')
    const meta = extractOwnerMetadata(receiver, route, resolveLoader())
    webPrefixOwners.set(prefix, { prefix, token, ...meta })
    return token
  }

  const seedFromExistingRoutes = (rawServer: ObservableWebServerLike): void => {
    const inspectEntry = (entry: unknown, fallbackPath?: string): void => {
      if (typeof entry !== 'object' || entry === null) return
      const candidate = entry as ObservableWebRouteInput
      if (candidate.kind !== undefined && candidate.kind !== 'prefix') return
      const rawPath = typeof candidate.path === 'string' ? candidate.path : fallbackPath
      if (rawPath === undefined) return
      const prefix = normalizeRoutePrefix(rawPath)
      if (prefix === undefined || webPrefixOwners.has(prefix)) return
      recordPrefixOwner(prefix, undefined, candidate)
    }

    try {
      if (typeof rawServer.listRoutes === 'function') {
        for (const entry of rawServer.listRoutes()) inspectEntry(entry)
      }
      if (rawServer.routes !== undefined) {
        for (const entry of rawServer.routes) inspectEntry(entry)
      }
      if (rawServer.prefixRoutes instanceof Map) {
        for (const [path, entry] of rawServer.prefixRoutes.entries()) inspectEntry(entry, path)
      } else if (rawServer.prefixRoutes !== undefined) {
        for (const entry of rawServer.prefixRoutes) inspectEntry(entry)
      }
    } catch {
      // Best-effort seed; live register hook remains authoritative.
    }
  }

  const attachWebServer = (candidate: unknown): void => {
    const raw = originalObject(candidate)
    if (typeof raw !== 'object' || raw === null) return
    const server = raw as ObservableWebServerLike
    if (wrappedServers.has(server)) return
    wrappedServers.add(server)
    seedFromExistingRoutes(server)

    const originalRegister = server.register
    if (typeof originalRegister !== 'function') return

    const wrappedRegister = function (this: unknown, route: ObservableWebRouteInput) {
      const prefix = route?.kind === 'prefix' && typeof route.path === 'string'
        ? normalizeRoutePrefix(route.path)
        : undefined
      const token = prefix === undefined ? undefined : recordPrefixOwner(prefix, this, route)
      let disposeResult: (() => void | Promise<void>) | void
      try {
        disposeResult = originalRegister.call(this, route)
      } catch (error) {
        if (prefix !== undefined && token !== undefined && webPrefixOwners.get(prefix)?.token === token) {
          webPrefixOwners.delete(prefix)
        }
        throw error
      }
      if (prefix === undefined || token === undefined || typeof disposeResult !== 'function') {
        return disposeResult
      }
      return () => {
        if (webPrefixOwners.get(prefix)?.token === token) {
          webPrefixOwners.delete(prefix)
        }
        return disposeResult()
      }
    }

    try {
      server.register = wrappedRegister
      cleanups.push(() => {
        if (server.register === wrappedRegister) {
          server.register = originalRegister
        }
      })
    } catch {
      // Non-writable webServer.register: keep seeded snapshot only (fail-closed if unverified).
    }
  }

  const currentServer = safeGetService(ctx, 'webServer') ?? safeGetService(rootCtx, 'webServer')
  if (currentServer !== undefined) attachWebServer(currentServer)

  const injectFiber = ctx.inject?.(['webServer'], webCtx => {
    attachWebServer(safeGetService(webCtx, 'webServer'))
  })
  if (injectFiber !== undefined) {
    cleanups.push(() => {
      try { injectFiber.dispose?.() } catch { /* best-effort */ }
    })
  }

  return {
    webPrefixOwners,
    verifyPrefixOwner: (requestPath, isAllowedOwner) =>
      verifyPrefixOwnership(webPrefixOwners, requestPath, isAllowedOwner),
    dispose: () => {
      for (const cleanup of cleanups.splice(0)) {
        try { cleanup() } catch { /* best-effort */ }
      }
      webPrefixOwners.clear()
    },
  }
}

/**
 * Fail-closed longest-prefix route ownership verification against `webPrefixOwners`.
 */
export function verifyPrefixOwnership(
  webPrefixOwners: ReadonlyMap<string, WebPrefixOwner>,
  requestPath: string,
  isAllowedOwner: (owner: WebPrefixOwner) => boolean,
): boolean {
  const normalized = normalizeRoutePrefix(requestPath)
  if (normalized === undefined) return false

  let matchedPrefix: string | undefined
  let matchedOwner: WebPrefixOwner | undefined
  for (const [prefix, owner] of webPrefixOwners.entries()) {
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      if (matchedPrefix === undefined || prefix.length > matchedPrefix.length) {
        matchedPrefix = prefix
        matchedOwner = owner
      }
    }
  }
  if (matchedOwner === undefined) return false
  if (!matchedOwner.active()) return false
  return isAllowedOwner(matchedOwner)
}

export interface GrindHttpRequest {
  readonly method: 'GET' | 'POST'
  readonly path: string
  readonly query?: Readonly<Record<string, string>>
  readonly body?: Readonly<Record<string, unknown>> | null
  readonly maxResponseBytes: number
}

export interface GrindHttpResponse {
  readonly status: number
  readonly contentType?: string
  readonly bodyBytes: Uint8Array
}

export type GrindHttpDispatcher = (
  request: GrindHttpRequest,
  signal: AbortSignal,
) => Promise<GrindHttpResponse>

interface LocalAuthConnectionLike {
  authenticatedUrl?(origin: string): string
  authorizeIndex?(
    request: { headers: Record<string, string>; url: string; method: string },
    response: { writeHead(status: number, headers?: Readonly<Record<string, string>>): void; end(): void },
  ): boolean
  requestRejection?(request: { headers: Record<string, string> }): number | undefined
  admit?(request: {
    headers: Record<string, string>
    method: string
    url: string
    transport: 'http'
  }): { readonly rejection?: number; readonly peer?: { readonly signal?: { readonly aborted?: boolean } } } | undefined
}

function resolveLoopbackOrigin(webServer: ObservableWebServerLike | undefined): URL | undefined {
  if (webServer === undefined) return undefined
  if (typeof webServer.getOrigin === 'function') {
    try {
      const parsed = new URL(webServer.getOrigin())
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:')
        && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
        && parsed.port !== '') {
        return new URL(`${parsed.protocol}//127.0.0.1:${parsed.port}`)
      }
    } catch {
      return undefined
    }
  }
  if (typeof webServer.port === 'number' && Number.isInteger(webServer.port) && webServer.port > 0 && webServer.port <= 65_535) {
    return new URL(`http://127.0.0.1:${webServer.port}`)
  }
  return undefined
}

function extractCookiePairs(headers: Headers): string | undefined {
  const setCookies = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : (headers.get('set-cookie') ? [headers.get('set-cookie')!] : [])
  const pairs: string[] = []
  for (const headerValue of setCookies) {
    const [pair = '', ...attrs] = headerValue.split(';')
    if (attrs.some(attr => /^\s*max-age\s*=\s*(?:0|-)/i.test(attr))) continue
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    const name = pair.slice(0, eq).trim()
    const value = pair.slice(eq + 1).trim()
    if (!name || !value) continue
    pairs.push(`${name}=${value}`)
  }
  return pairs.length > 0 ? pairs.join('; ') : undefined
}

function isValidEntryUrl(url: URL, origin: URL): boolean {
  const tokens = url.searchParams.getAll('token')
  const samePort = url.port === origin.port && url.protocol === origin.protocol
  const loopbackHost = LOOPBACK_HOSTS.has(url.hostname.toLowerCase())
  return samePort && loopbackHost && url.pathname === '/' && tokens.length === 1 && Boolean(tokens[0])
}

async function mintLoopbackBrowserCookie(
  origin: URL,
  connection: LocalAuthConnectionLike,
  webServer: unknown,
  ctx: PluginHttpContextLike | undefined,
  rootCtx: PluginHttpContextLike | undefined,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<string | undefined> {
  // 1. Legacy in-process authorizeIndex cookie minting
  if (typeof connection.authenticatedUrl === 'function'
    && typeof connection.authorizeIndex === 'function'
    && typeof connection.requestRejection === 'function') {
    const bootstrap = new URL(connection.authenticatedUrl(origin.href))
    let minted: string | undefined
    connection.authorizeIndex(
      { method: 'GET', url: `/${bootstrap.search}`, headers: { host: origin.host } },
      {
        writeHead(status, headers) {
          if (status === 303) minted = headers?.['set-cookie']?.split(';', 1)[0]
        },
        end() {},
      },
    )
    if (minted && connection.requestRejection({ headers: { host: origin.host, cookie: minted } }) === undefined) {
      return minted
    }
  }

  // 2. Legacy authenticatedUrl loopback HTTP launch
  if (typeof connection.authenticatedUrl === 'function') {
    const launch = await fetchImpl(connection.authenticatedUrl(origin.href), { redirect: 'manual', signal })
    const minted = extractCookiePairs(launch.headers)
    await launch.body?.cancel()
    signal.throwIfAborted()
    if (minted !== undefined) return minted
  }

  // 3. Modern webserver/entry-url + admit flow
  const rawAuth = originalObject(connection) as LocalAuthConnectionLike | undefined
  if (typeof rawAuth?.admit === 'function' && webServer !== undefined) {
    const entries: unknown[] = []
    const emit = (target: PluginHttpContextLike | undefined) => {
      try {
        target?.emit?.(webServer, 'webserver/entry-url', origin.href, entries)
      } catch {
        // Ignore unavailable emitters.
      }
    }
    emit(ctx)
    if (entries.length === 0 && rootCtx !== undefined && rootCtx.events !== ctx?.events) {
      emit(rootCtx)
    }
    for (const candidate of entries) {
      if (typeof candidate !== 'object' || candidate === null) continue
      const rawUrl = (candidate as { url?: unknown }).url
      if (typeof rawUrl !== 'string') continue
      let parsed: URL
      try {
        parsed = new URL(rawUrl)
      } catch {
        continue
      }
      if (!isValidEntryUrl(parsed, origin)) continue
      const targetUrl = new URL(`${origin.origin}/${parsed.search}`)
      const response = await fetchImpl(targetUrl, { method: 'GET', redirect: 'manual', signal })
      const minted = extractCookiePairs(response.headers)
      await response.body?.cancel()
      signal.throwIfAborted()
      if (response.status !== 303 || minted === undefined) continue
      const admission = rawAuth.admit({
        headers: { host: origin.host, cookie: minted },
        method: 'GET',
        url: origin.href,
        transport: 'http',
      })
      if (admission !== undefined && admission.rejection === undefined
        && admission.peer !== undefined && admission.peer.signal?.aborted !== true) {
        return minted
      }
    }
  }
  return undefined
}

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const declaredLength = response.headers.get('content-length')
  if (declaredLength !== null) {
    const parsedLength = Number(declaredLength)
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      await response.body?.cancel()
      throw new RpcError('RESPONSE_TOO_LARGE', 'The Grind route response exceeds the remote byte limit.')
    }
  }

  if (response.body === null) {
    const buffer = new Uint8Array(await response.arrayBuffer())
    signal.throwIfAborted()
    if (buffer.byteLength > maxBytes) {
      throw new RpcError('RESPONSE_TOO_LARGE', 'The Grind route response exceeds the remote byte limit.')
    }
    return buffer
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      if (value === undefined) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new RpcError('RESPONSE_TOO_LARGE', 'The Grind route response exceeds the remote byte limit.')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  const result = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.byteLength
  }
  return result
}

export interface GrindHttpDispatcherOptions {
  readonly readWebServer: () => ObservableWebServerLike | undefined
  readonly readConnection: () => LocalAuthConnectionLike | undefined
  readonly ctx?: PluginHttpContextLike
  readonly rootCtx?: PluginHttpContextLike
  readonly assertAuthorized: (path: string) => void
  readonly fetchImpl?: typeof fetch
  readonly logger?: SafeLogger
}

/**
 * Loopback-only (`127.0.0.1`) HTTP dispatcher for `dsh-grind` prefix routes.
 * Re-validates authorization and abort state after every `await` boundary.
 * Never retries POST mutations on 401 (GET may refresh cookie at most once).
 */
export function createGrindHttpDispatcher(options: GrindHttpDispatcherOptions): GrindHttpDispatcher {
  const fetchImpl = options.fetchImpl ?? fetch
  let cachedOrigin: string | undefined
  let cachedCookie: string | undefined

  return async (request, signal) => {
    signal.throwIfAborted()
    options.assertAuthorized(request.path)

    const webServer = options.readWebServer()
    const connection = options.readConnection()
    const origin = resolveLoopbackOrigin(webServer)
    if (origin === undefined || connection === undefined) {
      throw new RpcError('FEATURE_NOT_SUPPORTED', 'The local Grind HTTP carrier is unavailable.')
    }
    if (cachedOrigin !== origin.origin) {
      cachedOrigin = origin.origin
      cachedCookie = undefined
    }

    if (cachedCookie === undefined) {
      cachedCookie = await mintLoopbackBrowserCookie(
        origin,
        connection,
        webServer,
        options.ctx,
        options.rootCtx,
        fetchImpl,
        signal,
      )
      signal.throwIfAborted()
      options.assertAuthorized(request.path)
      if (cachedCookie === undefined) {
        throw new RpcError('PERMISSION_DENIED', 'Local Host authentication is unavailable for Grind.')
      }
    }

    const search = request.query === undefined || Object.keys(request.query).length === 0
      ? ''
      : `?${new URLSearchParams(request.query).toString()}`
    const targetUrl = `${origin.origin}${request.path}${search}`

    const executeFetch = async (cookie: string): Promise<Response> => {
      const headers: Record<string, string> = { cookie }
      let body: string | undefined
      if (request.method === 'POST') {
        headers['content-type'] = 'application/json'
        body = JSON.stringify(request.body ?? {})
      }
      return await fetchImpl(targetUrl, {
        method: request.method,
        headers,
        ...(body === undefined ? {} : { body }),
        redirect: 'manual',
        signal,
      })
    }

    let response = await executeFetch(cachedCookie)
    signal.throwIfAborted()
    options.assertAuthorized(request.path)

    if (response.status === 401) {
      cachedCookie = undefined
      if (request.method === 'GET') {
        await response.body?.cancel()
        const refreshed = await mintLoopbackBrowserCookie(
          origin,
          connection,
          webServer,
          options.ctx,
          options.rootCtx,
          fetchImpl,
          signal,
        )
        signal.throwIfAborted()
        options.assertAuthorized(request.path)
        if (refreshed !== undefined) {
          cachedCookie = refreshed
          response = await executeFetch(refreshed)
          signal.throwIfAborted()
          options.assertAuthorized(request.path)
          if (response.status === 401) cachedCookie = undefined
        }
      }
    }

    const bodyBytes = await readBoundedResponseBytes(response, request.maxResponseBytes, signal)
    signal.throwIfAborted()
    options.assertAuthorized(request.path)

    const contentType = response.headers.get('content-type') ?? undefined
    return {
      status: response.status,
      ...(contentType === undefined ? {} : { contentType }),
      bodyBytes,
    }
  }
}

export interface PluginAccessProbeOptions {
  readonly ctx?: PluginHttpContextLike
  readonly rootCtx?: PluginHttpContextLike
  readonly webPrefixOwners?: ReadonlyMap<string, WebPrefixOwner>
  readonly isPluginRouteAvailable: () => boolean
  readonly isGrindRemoteEnabled: () => boolean
}

interface LoaderEntryCandidate {
  readonly id?: unknown
  readonly options?: { readonly id?: unknown; readonly name?: unknown; readonly disabled?: unknown }
}

interface PluginManagerRowCandidate {
  readonly name?: unknown
  readonly id?: unknown
  readonly entryId?: unknown
  readonly pluginName?: unknown
  readonly installed?: unknown
  readonly enabled?: unknown
  readonly disabled?: unknown
}

function scanContextForPlugin(
  ctx: PluginHttpContextLike | undefined,
  matcher: (id: unknown) => boolean,
): { installed: boolean; enabled: boolean } {
  let installed = false
  let enabled = false
  if (ctx === undefined) return { installed, enabled }

  try {
    if (ctx.registry !== undefined) {
      for (const fiber of ctx.registry.values()) {
        if (fiber === undefined) continue
        if (matcher(fiber.name) || matcher(fiber.entry?.id) || matcher(fiber.entry?.options?.name)) {
          installed = true
          if (isFiberAlive(fiber)) enabled = true
        }
      }
    }
  } catch {
    // Ignore registry read failures.
  }

  try {
    const loader = safeGetService(ctx, 'loader') as { entries?(): Iterable<LoaderEntryCandidate> } | undefined
    if (typeof loader?.entries === 'function') {
      for (const entry of loader.entries()) {
        if (matcher(entry.id) || matcher(entry.options?.id) || matcher(entry.options?.name)) {
          installed = true
          if (entry.options?.disabled !== true) enabled = true
        }
      }
    }
  } catch {
    // Ignore loader read failures.
  }

  return { installed, enabled }
}

async function scanPluginManagerForPlugin(
  ctx: PluginHttpContextLike | undefined,
  rootCtx: PluginHttpContextLike | undefined,
  matcher: (id: unknown) => boolean,
): Promise<{ installed: boolean; enabled: boolean }> {
  let installed = false
  let enabled = false
  const manager = (safeGetService(ctx, 'pluginManager') ?? safeGetService(rootCtx, 'pluginManager')) as {
    listBundles?(): Promise<unknown>
    listPlugins?(): Promise<unknown>
  } | undefined
  if (manager === undefined) return { installed, enabled }

  const inspectRows = (rows: unknown): void => {
    if (!Array.isArray(rows)) return
    for (const item of rows) {
      if (typeof item !== 'object' || item === null) continue
      const row = item as PluginManagerRowCandidate
      if (matcher(row.name) || matcher(row.id) || matcher(row.entryId) || matcher(row.pluginName)) {
        if (row.installed !== false) installed = true
        if (row.enabled === true || (row.enabled === undefined && row.disabled !== true && row.installed !== false)) {
          enabled = true
        }
      }
    }
  }

  try {
    if (typeof manager.listBundles === 'function') inspectRows(await manager.listBundles())
  } catch {
    // Ignore optional manager probe failures.
  }
  try {
    if (typeof manager.listPlugins === 'function') inspectRows(await manager.listPlugins())
  } catch {
    // Ignore optional manager probe failures.
  }
  return { installed, enabled }
}

function hasActivePrefixOwner(
  webPrefixOwners: ReadonlyMap<string, WebPrefixOwner> | undefined,
  predicate: (owner: WebPrefixOwner) => boolean,
): boolean {
  if (webPrefixOwners === undefined) return false
  for (const owner of webPrefixOwners.values()) {
    if (owner.active() && predicate(owner)) return true
  }
  return false
}

/**
 * Compute read-only `pluginAccess` summary for `harness.transport.describe`.
 */
export async function resolveHostPluginAccess(
  options: PluginAccessProbeOptions,
): Promise<RemotePluginAccessSummary> {
  const [dsBotManager, grindManager] = await Promise.all([
    scanPluginManagerForPlugin(options.ctx, options.rootCtx, isDsBotPluginIdentifier),
    scanPluginManagerForPlugin(options.ctx, options.rootCtx, isGrindPluginIdentifier),
  ])

  const dsBotCtx = scanContextForPlugin(options.ctx, isDsBotPluginIdentifier)
  const dsBotRoot = scanContextForPlugin(options.rootCtx, isDsBotPluginIdentifier)
  const dsBotRouteOwned = hasActivePrefixOwner(
    options.webPrefixOwners,
    owner => isDsBotPluginIdentifier(owner.pluginName) || isDsBotPluginIdentifier(owner.entryId),
  )
  const dsBotInstalled = dsBotCtx.installed || dsBotRoot.installed || dsBotManager.installed || dsBotRouteOwned
  const dsBotEnabled = dsBotCtx.enabled || dsBotRoot.enabled || dsBotManager.enabled || dsBotRouteOwned
  const dsBotRemoteEnabled = options.isPluginRouteAvailable()

  const grindCtx = scanContextForPlugin(options.ctx, isGrindPluginIdentifier)
  const grindRoot = scanContextForPlugin(options.rootCtx, isGrindPluginIdentifier)
  const grindRouteOwned = hasActivePrefixOwner(options.webPrefixOwners, isGrindPrefixOwner)
  const grindInstalled = grindCtx.installed || grindRoot.installed || grindManager.installed || grindRouteOwned
  const grindEnabled = grindCtx.enabled || grindRoot.enabled || grindManager.enabled || grindRouteOwned
  const grindRemoteEnabled = options.isGrindRemoteEnabled()

  return {
    plugins: [
      {
        id: 'ds-bot',
        installed: dsBotInstalled,
        enabled: dsBotEnabled,
        remoteEnabled: dsBotRemoteEnabled,
        status: computeRemotePluginAccessStatus({
          installed: dsBotInstalled,
          enabled: dsBotEnabled,
          remoteEnabled: dsBotRemoteEnabled,
        }),
        capability: 'plugin.route.v1',
      },
      {
        id: 'grind',
        installed: grindInstalled,
        enabled: grindEnabled,
        remoteEnabled: grindRemoteEnabled,
        status: computeRemotePluginAccessStatus({
          installed: grindInstalled,
          enabled: grindEnabled,
          remoteEnabled: grindRemoteEnabled,
        }),
        capability: PLUGIN_GRIND_CAPABILITY,
      },
    ],
  }
}
