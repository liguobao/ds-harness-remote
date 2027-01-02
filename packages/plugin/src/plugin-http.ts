import { EventEmitter } from 'node:events'
import { z } from 'zod'
import { Readable } from 'node:stream'
import { GrindUpload } from './grind-upload.js'
import { grindRequestSchema } from '@ds-harness-remote/protocol'
import type { Context } from '@deepseek-ai/cordis'
import { MAX_SECURE_MESSAGE_BYTES, type PluginHttpCall } from '@ds-harness-remote/protocol'
import { browserCookie, resolvePluginWebRuntime } from './dsh-web-upstream.js'
import {
  BOT_ENDPOINT,
  isBuiltInPluginPackage,
  parseHttpEndpointKey,
  TIMELINE_CHANNEL,
  TIMELINE_EDIT_ENDPOINT,
  TIMELINE_PACKAGE,
  validHttpEndpoint,
  type ParsedHttpEndpoint,
} from './plugin-http-policy.js'
import { withSignal } from './plugin-route-dispatcher.js'
import type { OwnerPeerLike } from './owner-peer.js'
import { RpcError } from './safe-error.js'

type Fiber = Context['fiber']
interface FetchRoute { methods: Set<string>; requestBody: string; fetch: unknown }
interface Connection {
  fetchRoutes: Map<string, FetchRoute>
  createSharedFetchHandler(channel: '/api'): { fetch(request: Request, peer: unknown): Promise<Response> }
}
interface WebRoute {
  kind: string
  path: string
  auth?: unknown
  handler?: unknown
  resource?: unknown
  methods?: string[]
}
interface WebServer {
  ctx: Context
  exact: Map<string, WebRoute>
  prefix?: Map<string, WebRoute> | Set<WebRoute> | readonly WebRoute[]
  prefixes?: Map<string, WebRoute> | Set<WebRoute> | readonly WebRoute[]
  register(route: WebRoute): () => void | Promise<void>
  readResource?(req: Request, peer: unknown): Promise<Response>
}
const webOwners = new WeakMap<WebRoute, { fiber: Fiber; handler: unknown }>()
const webPrefixOwners = new WeakMap<WebServer, Set<{ route: WebRoute; fiber: Fiber; handler: unknown }>>()

export type HttpRouteResolution =
  | { kind: 'builtin' }
  | { kind: 'none' }
  | { kind: 'forwardable'; packageName: string }
  | { kind: 'blocked' }

// WebServer keeps the exact route object, but drops its registering Context.
// Capture only successful registrations. Never attribute an existing route by prefix.
export async function observeWebRoutes(ctx: Context): Promise<void> {
  const server = ctx.reflect._getImpl('webServer')?.value as WebServer | undefined
  if (!server || !(server.exact instanceof Map) || typeof server.register !== 'function' || !Object.isExtensible(server)) return
  const target = server
  const previous = target.register
  const descriptor = Object.getOwnPropertyDescriptor(target, 'register')
  if (descriptor && !descriptor.writable) return
  ctx.effect(() => {
    function register(this: WebServer, route: WebRoute) {
      const dispose = previous.call(this, route)
      if (this.ctx?.fiber) {
        if (route.kind === 'exact') {
          webOwners.set(route, { fiber: this.ctx.fiber, handler: route.handler ?? route.resource })
        } else if (route.kind === 'prefix' && typeof route.path === 'string' && route.path.startsWith('/')) {
          const owner = { fiber: this.ctx.fiber, handler: route.handler ?? route.resource }
          webOwners.set(route, owner)
          const entry = { route, ...owner }
          let prefixes = webPrefixOwners.get(target)
          if (!prefixes) {
            prefixes = new Set()
            webPrefixOwners.set(target, prefixes)
          }
          prefixes.add(entry)
          if (typeof dispose === 'function') {
            return () => {
              prefixes.delete(entry)
              return dispose()
            }
          }
        }
      }
      return dispose
    }
    target.register = register
    return () => {
      if (target.register !== register) return
      if (descriptor) Object.defineProperty(target, 'register', descriptor)
      else Reflect.deleteProperty(target, 'register')
    }
  }, 'Remote WebServer route ownership')
  try { await remountGrindRoutes(ctx, server) } catch {
    ctx.logger.warn('Grind HTTP routes could not be remounted.')
  }
}

// WebServer discards the registering context. A pre-existing study route is
// only a trigger: never trust its path or forward to an unobserved handler.
// Grind mounts all HTTP routes in one direct ctx.inject(['webServer']) child.
async function remountGrindRoutes(ctx: Context, server: WebServer): Promise<void> {
  const study = server.prefixes instanceof Map && server.prefixes.get('/diagnostic-tutor/study')
  if (!study || webOwners.has(study)) return
  let mount: Fiber | undefined
  for (const runtime of ctx.registry.values()) for (const fiber of runtime.fibers) {
    if (!Object.hasOwn(fiber.inject, 'webServer') || Object.keys(fiber.inject).length !== 1
      || fiber.ctx.reflect._getImpl('webServer')?.value !== server) continue
    const entry = activeEntry(ctx, fiber)
    if (entry?.options.name !== 'dsh-grind' || entry.fiber?.ctx.fiber !== fiber.parent.fiber) continue
    if (mount) return // Ambiguous ownership: leave all plugins untouched.
    mount = fiber
  }
  if (mount) await mount.restart()
}

function activeEntry(ctx: Context, fiber: Fiber) {
  // Cordis FiberState.ACTIVE (the const enum is erased in the runtime bundle).
  if (fiber.uid === null || fiber.state !== 2) return
  const loader = ctx.get('loader') as { locate(f: Fiber): string | undefined; resolve(id: string): { fiber?: Fiber; options: { name: string; disabled?: boolean } } } | undefined
  if (!loader) return
  const id = loader.locate(fiber)
  if (!id) return
  try {
    const entry = loader.resolve(id)
    if (!entry.options.disabled) return entry
  } catch {
    // The entry disappeared during teardown. Do not hide unrelated packages.
    return
  }
}

function loaderName(ctx: Context, fiber: Fiber): string | undefined {
  return activeEntry(ctx, fiber)?.options.name
}

function* labels(effects: ReturnType<Fiber['getEffects']>): Generator<string> {
  for (const { label, children } of effects) {
    yield label
    yield* labels(children)
  }
}

export function httpOwners(ctx: Context, only?: string): Map<string, string> {
  const owners = new Map<string, string>()
  const add = (key: string, name: string) => {
    if ((only && only !== key) || !validHttpEndpoint(key)
      || (key === BOT_ENDPOINT && name !== 'ds-bot')
      || (key === TIMELINE_EDIT_ENDPOINT && name !== TIMELINE_PACKAGE)) return
    owners.set(key, owners.has(key) ? '' : name)
  }
  const connection = ctx.get('connection', false) as Connection | undefined
  const pathFilter = only?.split(' ')[2]
  if (connection?.fetchRoutes instanceof Map && typeof connection.createSharedFetchHandler === 'function'
    && (!pathFilter || connection.fetchRoutes.has(pathFilter))) {
    const impl = ctx.reflect._getImpl('connection')
    // Connection installs this effect on the calling fiber, also for nested ctx.inject().
    for (const runtime of ctx.registry.values()) for (const fiber of runtime.fibers) {
      if (fiber.ctx.reflect._getImpl('connection') !== impl) continue
      for (const label of labels(fiber.getEffects())) {
        const path = /^client-connection: (\/api\/\S+) Fetch route$/.exec(label)?.[1]
        if (!path || (pathFilter && pathFilter !== path)) continue
        const route = connection.fetchRoutes.get(path)
        if (route?.requestBody !== 'buffered' || typeof route.fetch !== 'function') continue
        const name = loaderName(ctx, fiber)
        if (name) for (const method of route.methods) add(`fetch ${method} ${path}`, name)
      }
    }
  }
  const server = ctx.get('webServer', false) as WebServer | undefined
  if (server?.exact instanceof Map) for (const [path, route] of server.exact) {
    if (pathFilter && pathFilter !== path) continue
    const owner = webOwners.get(route)
    if (!owner || typeof owner.handler !== 'function' || route.kind !== 'exact' || path !== route.path || owner.handler !== (route.handler ?? route.resource)
      || (route.auth !== undefined && route.auth !== 'required')) continue
    const name = loaderName(ctx, owner.fiber)
    if (!name) continue
    // A bare WebServer handler has no method metadata. Never infer POST.
    for (const method of route.resource ? ['GET'] : route.methods ?? ['GET']) add(`web ${method} ${path}`, name)
  }
  if ((!only || only === TIMELINE_EDIT_ENDPOINT) && findTimelineEditRoute(ctx) !== undefined) {
    add(TIMELINE_EDIT_ENDPOINT, TIMELINE_PACKAGE)
  }
  return owners
}

function normalizePrefix(prefix: string): string {
  return prefix.length > 1 && prefix.endsWith('/') ? prefix.slice(0, -1) : prefix
}

function matchesPrefix(prefix: string, path: string): boolean {
  const normalized = normalizePrefix(prefix)
  if (normalized === '' || normalized === '/') return false
  return path === normalized || path.startsWith(`${normalized}/`)
}

function isWebRoute(value: unknown): value is WebRoute {
  return typeof value === 'object' && value !== null && typeof (value as WebRoute).path === 'string'
}

function storedPrefixRoutes(server: WebServer): WebRoute[] {
  const routes: WebRoute[] = []
  for (const collection of [server.prefix, server.prefixes]) {
    if (collection instanceof Map) {
      for (const route of collection.values()) if (isWebRoute(route)) routes.push(route)
    } else if (collection instanceof Set || Array.isArray(collection)) {
      for (const route of collection) if (isWebRoute(route)) routes.push(route)
    }
  }
  return routes
}

function findConnectionRpcChannelOwner(ctx: Context, channel: string): string | undefined {
  const impl = ctx.reflect._getImpl('connection')
  if (!impl) return undefined
  const expectedLabel = `client-connection: ${channel} rpc channel`
  let owner: string | undefined
  let count = 0
  for (const runtime of ctx.registry.values()) for (const fiber of runtime.fibers) {
    if (fiber.ctx.reflect._getImpl('connection') !== impl) continue
    for (const label of labels(fiber.getEffects())) {
      if (label !== expectedLabel) continue
      count += 1
      const name = loaderName(ctx, fiber)
      if (!name) return undefined
      owner = name
    }
  }
  return count === 1 ? owner : undefined
}

/**
 * Verify the active `@deepseek-ai/dsh-timeline` `/timeline` Connection RPC
 * prefix route without depending on `observeWebRoutes()` registration order.
 */
function findTimelineEditRoute(ctx: Context): WebRoute | undefined {
  if (findConnectionRpcChannelOwner(ctx, TIMELINE_CHANNEL) !== TIMELINE_PACKAGE) return undefined
  const rawServer = ctx.reflect._getImpl('webServer')?.value as WebServer | undefined
  const server = (rawServer ?? ctx.get('webServer', false)) as WebServer | undefined
  if (!server) return undefined
  if (server.exact instanceof Map && server.exact.has('/timeline/edit')) return undefined
  let matched: WebRoute | undefined
  for (const route of storedPrefixRoutes(server)) {
    if (route.kind !== 'prefix' || normalizePrefix(route.path) !== TIMELINE_CHANNEL) continue
    if (matched !== undefined) return undefined
    matched = route
  }
  if (!matched || matched.auth !== 'required' || typeof matched.handler !== 'function') return undefined
  const observed = webOwners.get(matched)
  if (observed !== undefined && (observed.handler !== matched.handler || loaderName(ctx, observed.fiber) !== TIMELINE_PACKAGE)) {
    return undefined
  }
  return matched
}

/**
 * Resolve Connection-owned prefix mounts (`client-connection: /api route` and
 * `client-connection: <channel> rpc channel`) from Cordis fibers so ownership
 * remains verifiable even when registered before `observeWebRoutes()`.
 */
function connectionChannelOwners(ctx: Context): Map<string, 'built-in' | 'non-built-in'> {
  const channels = new Map<string, 'built-in' | 'non-built-in'>()
  const impl = ctx.reflect._getImpl('connection')
  if (!impl) return channels
  const record = (prefix: string, fiber: Fiber) => {
    const normalized = normalizePrefix(prefix)
    const name = loaderName(ctx, fiber)
    const kind = name && isBuiltInPluginPackage(name) ? 'built-in' : 'non-built-in'
    channels.set(normalized, channels.has(normalized) ? 'non-built-in' : kind)
  }
  for (const runtime of ctx.registry.values()) for (const fiber of runtime.fibers) {
    if (fiber.ctx.reflect._getImpl('connection') !== impl) continue
    for (const label of labels(fiber.getEffects())) {
      if (label === 'client-connection: /api route') {
        record('/api', fiber)
        continue
      }
      const channel = /^client-connection: (\/\S+) rpc channel$/.exec(label)?.[1]
      if (channel) record(channel, fiber)
    }
  }
  return channels
}

function isLiveBuiltInTypertRpc(ctx: Context, endpoint: string): boolean {
  try {
    const gateway = ctx.reflect._getImpl('typertGateway')
    const gwCtx = gateway?.ctx ?? ctx
    const registry = gwCtx.get('typert', false) as {
      local?: { get?(endpoint: string): { id?: string; service?: string } | undefined }
    } | undefined
    const descriptor = registry?.local?.get?.(endpoint)
    if (!descriptor || typeof descriptor.id !== 'string') return false
    const pkg = descriptor.id.split('#', 1)[0]
    if (!pkg || descriptor.id !== `${pkg}#${endpoint}` || !isBuiltInPluginPackage(pkg)) return false
    if (typeof descriptor.service === 'string') {
      const provider = gwCtx.reflect._getImpl(descriptor.service)
      if (provider?.ctx.fiber) {
        const owner = loaderName(gwCtx, provider.ctx.fiber)
        return owner !== undefined && isBuiltInPluginPackage(owner)
      }
    }
    return true
  } catch {
    return false
  }
}

function resolveWebRoute(
  ctx: Context,
  key: string,
  parsed: ParsedHttpEndpoint,
  isThirdPartyPackage: (name: string) => boolean,
  allowForward: boolean,
): HttpRouteResolution {
  const rawServer = ctx.reflect._getImpl('webServer')?.value as WebServer | undefined
  const server = (rawServer ?? ctx.get('webServer', false)) as WebServer | undefined
  if (!server) return { kind: 'none' }
  if (server.exact instanceof Map && server.exact.has(parsed.path)) {
    const route = server.exact.get(parsed.path)!
    const owner = webOwners.get(route)
    if (!owner || typeof owner.handler !== 'function' || route.kind !== 'exact' || parsed.path !== route.path
      || owner.handler !== (route.handler ?? route.resource)) {
      return { kind: 'blocked' }
    }
    const name = loaderName(ctx, owner.fiber)
    if (!name) return { kind: 'blocked' }
    if (isBuiltInPluginPackage(name)) return { kind: 'builtin' }
    const forwardableMethods = route.resource ? ['GET'] : route.methods ?? ['GET']
    if (allowForward && key !== TIMELINE_EDIT_ENDPOINT && validHttpEndpoint(key) && isThirdPartyPackage(name)
      && (route.auth === undefined || route.auth === 'required')
      && forwardableMethods.includes(parsed.method)) {
      return { kind: 'forwardable', packageName: name }
    }
    return { kind: 'blocked' }
  }
  if (allowForward && key === TIMELINE_EDIT_ENDPOINT) {
    if (findTimelineEditRoute(ctx) !== undefined) {
      return { kind: 'forwardable', packageName: TIMELINE_PACKAGE }
    }
    const hasTimelineRoute = storedPrefixRoutes(server).some(route =>
      route.kind === 'prefix' && normalizePrefix(route.path) === TIMELINE_CHANNEL)
      || connectionChannelOwners(ctx).has(TIMELINE_CHANNEL)
    return hasTimelineRoute ? { kind: 'blocked' } : { kind: 'none' }
  }
  const channelOwners = connectionChannelOwners(ctx)
  const checkedRoutes = new Set<WebRoute>()
  let matchedBuiltInPrefix = false
  for (const route of storedPrefixRoutes(server)) {
    if (route.kind !== 'prefix' || !matchesPrefix(route.path, parsed.path)) continue
    checkedRoutes.add(route)
    const normalized = normalizePrefix(route.path)
    const owner = webOwners.get(route)
    if (owner) {
      if (typeof owner.handler !== 'function' || owner.handler !== (route.handler ?? route.resource)) {
        return { kind: 'blocked' }
      }
      const name = loaderName(ctx, owner.fiber)
      if (name && isBuiltInPluginPackage(name)) {
        if (normalized !== '/api') matchedBuiltInPrefix = true
        continue
      }
      return { kind: 'blocked' }
    }
    if (channelOwners.get(normalized) === 'built-in') {
      if (normalized !== '/api') matchedBuiltInPrefix = true
      continue
    }
    return { kind: 'blocked' }
  }
  const prefixes = rawServer ? webPrefixOwners.get(rawServer) : undefined
  if (prefixes) {
    for (const entry of prefixes) {
      if (checkedRoutes.has(entry.route)) continue
      if (entry.route.kind !== 'prefix' || typeof entry.route.path !== 'string') continue
      if (!matchesPrefix(entry.route.path, parsed.path)) continue
      if (typeof entry.handler !== 'function' || entry.handler !== (entry.route.handler ?? entry.route.resource)) {
        return { kind: 'blocked' }
      }
      const name = loaderName(ctx, entry.fiber)
      if (name && isBuiltInPluginPackage(name)) {
        if (normalizePrefix(entry.route.path) !== '/api') matchedBuiltInPrefix = true
        continue
      }
      return { kind: 'blocked' }
    }
  }
  for (const [channel, kind] of channelOwners) {
    if (!matchesPrefix(channel, parsed.path)) continue
    if (kind === 'non-built-in') return { kind: 'blocked' }
    if (channel !== '/api') matchedBuiltInPrefix = true
  }
  return matchedBuiltInPrefix ? { kind: 'builtin' } : { kind: 'none' }
}

/**
 * Resolve local HTTP route ownership independently from remote forwarding
 * eligibility. Confirmed built-in routes return `builtin`, unregistered routes
 * return `none`, uniquely owned policy-approved routes return `forwardable`,
 * and owned non-forwardable or ambiguously owned routes return `blocked`.
 */
export function resolveHttpRoute(
  ctx: Context,
  key: string,
  isThirdPartyPackage: (name: string) => boolean,
): HttpRouteResolution {
  const parsed = parseHttpEndpointKey(key)
  if (!parsed) return { kind: 'none' }
  if (parsed.kind === 'fetch') {
    const connection = ctx.get('connection', false) as Connection | undefined
    const route = connection?.fetchRoutes instanceof Map ? connection.fetchRoutes.get(parsed.path) : undefined
    if (route) {
      if (!(route.methods instanceof Set)) return { kind: 'blocked' }
      if (!route.methods.has(parsed.method)) {
        return resolveWebRoute(ctx, key, parsed, isThirdPartyPackage, false)
      }
      const impl = ctx.reflect._getImpl('connection')
      let owner: string | undefined
      let count = 0
      let unresolved = false
      for (const runtime of ctx.registry.values()) for (const fiber of runtime.fibers) {
        if (fiber.ctx.reflect._getImpl('connection') !== impl) continue
        for (const label of labels(fiber.getEffects())) {
          const path = /^client-connection: (\/api\/\S+) Fetch route$/.exec(label)?.[1]
          if (path !== parsed.path) continue
          count += 1
          const name = loaderName(ctx, fiber)
          if (!name) unresolved = true
          else owner = name
        }
      }
      if (unresolved || count !== 1 || !owner) return { kind: 'blocked' }
      if (isBuiltInPluginPackage(owner)) return { kind: 'builtin' }
      if (key !== BOT_ENDPOINT && validHttpEndpoint(key) && isThirdPartyPackage(owner)
        && route.requestBody === 'buffered' && typeof route.fetch === 'function'
        && typeof connection?.createSharedFetchHandler === 'function') {
        return { kind: 'forwardable', packageName: owner }
      }
      return { kind: 'blocked' }
    }
    const webResult = resolveWebRoute(ctx, key, parsed, isThirdPartyPackage, false)
    if (webResult.kind !== 'none') return webResult
    if (parsed.method === 'POST' && isLiveBuiltInTypertRpc(ctx, parsed.path.slice('/api/'.length))) {
      return { kind: 'builtin' }
    }
    return { kind: 'none' }
  }
  return resolveWebRoute(ctx, key, parsed, isThirdPartyPackage, true)
}

function refused(): never {
  throw new RpcError('METHOD_NOT_ALLOWED', 'Plugin HTTP access unavailable.')
}

export async function dispatchHttp(ctx: Context, body: PluginHttpCall['body'], peer: unknown, allowed: () => boolean, signal: AbortSignal) {
  const owner = peer as OwnerPeerLike | undefined
  if (owner?.principal?.kind !== 'owner' || !owner.signal || body.endpoint === BOT_ENDPOINT
    || !validHttpEndpoint(body.endpoint) || !allowed()) refused()
  signal = AbortSignal.any([signal, owner.signal])
  signal.throwIfAborted()
  if (body.endpoint === TIMELINE_EDIT_ENDPOINT) {
    if (body.packageName !== TIMELINE_PACKAGE) refused()
    return dispatchTimelineEdit(ctx, owner, body.payload, allowed, signal)
  }
  const [kind, method, path] = body.endpoint.split(' ')
  const init: RequestInit = { method, redirect: 'error', signal }
  const headers = new Headers({ accept: 'application/json' })
  if (method === 'POST') {
    headers.set('content-type', 'application/json')
    init.body = JSON.stringify(body.payload)
  }
  let response: Response
  if (kind === 'fetch') {
    const connection = ctx.get('connection', false) as Connection | undefined
    if (!connection) refused()
    response = await withSignal(connection.createSharedFetchHandler('/api').fetch(
      new Request('http://127.0.0.1' + path, { ...init, headers }), peer), signal)
  } else {
    const server = ctx.get('webServer', false) as WebServer | undefined
    const route = server?.exact.get(path)
    if (!route) refused()
    if (route.resource && server?.readResource && method === 'GET') {
      response = await withSignal(server.readResource(new Request('http://127.0.0.1' + path, { ...init, headers }), peer), signal)
    } else {
      const runtime = resolvePluginWebRuntime(ctx)
      if (!runtime || !['127.0.0.1', '[::1]'].includes(runtime.origin.hostname)) refused()
      headers.set('cookie', await browserCookie(runtime, signal))
      if (!allowed() || server?.exact.get(path) !== route) refused()
      response = await fetch(new URL(path, runtime.origin), { ...init, headers })
    }
  }
  if (!response.ok || !response.headers.get('content-type')?.match(/^application\/json(?:;|$)/i)) {
    void response.body?.cancel().catch(() => {})
    return { status: response.status >= 400 || response.status === 204 ? response.status : 502, json: null }
  }
  const reader = response.body?.getReader()
  if (!reader) refused()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    while (true) {
      const { done, value } = await withSignal(reader.read(), signal)
      if (done) break
      length += value.byteLength
      if (length > MAX_SECURE_MESSAGE_BYTES) throw new RpcError('RESPONSE_TOO_LARGE', 'Plugin response too large.')
      chunks.push(value)
    }
    if (!allowed()) refused()
    return { status: response.status, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }
  } finally {
    void reader.cancel().catch(() => {})
  }
}

async function dispatchTimelineEdit(
  ctx: Context,
  owner: OwnerPeerLike,
  payload: unknown,
  allowed: () => boolean,
  signal: AbortSignal,
) {
  const route = findTimelineEditRoute(ctx)
  if (!route || typeof route.handler !== 'function') refused()
  const bodyBuffer = Buffer.from(JSON.stringify(payload), 'utf8')
  const req = Object.assign(Readable.from([bodyBuffer]), {
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'content-length': String(bodyBuffer.byteLength),
    },
    method: 'POST',
    url: '/timeline/edit',
  })
  const headers = new Map<string, string>()
  const chunks: Buffer[] = []
  let length = 0
  let oversized = false
  const res = Object.assign(new EventEmitter(), {
    statusCode: 200,
    destroyed: false,
    writableEnded: false,
    setHeader(key: string, value: string | number | readonly string[]) {
      headers.set(key.toLowerCase(), Array.isArray(value) ? value.join(', ') : String(value))
    },
    writeHead(status: number, extra?: Record<string, string | number | readonly string[]>) {
      res.statusCode = status
      if (extra) {
        for (const [key, value] of Object.entries(extra)) res.setHeader(key, value)
      }
      return res
    },
    write(chunk: Uint8Array | string): boolean {
      if (res.destroyed || res.writableEnded) return false
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk)
      length += buffer.byteLength
      if (length > MAX_SECURE_MESSAGE_BYTES) {
        oversized = true
        res.destroyed = true
        res.emit('close')
        return false
      }
      chunks.push(buffer)
      return true
    },
    end(chunk?: Uint8Array | string) {
      if (chunk !== undefined) res.write(chunk)
      if (!res.writableEnded) {
        res.writableEnded = true
      }
      return res
    },
  })
  const onAbort = () => {
    if (res.destroyed) return
    res.destroyed = true
    res.emit('close')
  }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    await withSignal(Promise.resolve(route.handler(req, res, owner)), signal)
  } finally {
    signal.removeEventListener('abort', onAbort)
    req.destroy()
  }
  if (oversized) throw new RpcError('RESPONSE_TOO_LARGE', 'Plugin response too large.')
  if (!res.writableEnded || !allowed() || findTimelineEditRoute(ctx) !== route) refused()
  if (res.statusCode < 200 || res.statusCode >= 300 || !headers.get('content-type')?.match(/^application\/json(?:;|$)/i)) {
    return { status: res.statusCode >= 400 || res.statusCode === 204 ? res.statusCode : 502, json: null }
  }
  return { status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }
}

// Invoke only the installed Grind handler, in process. No HTTP listener, browser
// credentials, navigating WebView or fallback to an unowned prefix.
export function createGrindDispatcher(ctx: Context, peer: unknown) {
  const owner = peer as OwnerPeerLike | undefined
  const lifetime = owner?.signal
  let upload: GrindUpload | undefined
  return async (body: unknown, signal: AbortSignal) => {
    if (owner?.principal?.kind !== 'owner' || !lifetime || owner.signal !== lifetime) refused()
    const active = AbortSignal.any([signal, lifetime])
    active.throwIfAborted()
    upload ??= new GrindUpload(lifetime)
    return dispatchGrind(ctx, owner, body, active, upload)
  }
}

async function dispatchGrind(ctx: Context, peer: OwnerPeerLike, body: unknown, signal: AbortSignal, upload: GrindUpload) {
  const request = grindRequestSchema.parse(body)
  const server = ctx.reflect._getImpl('webServer')?.value as WebServer | undefined
  const prefix = '/diagnostic-tutor/' + request.operation.split('/')[0]
  const route = server?.prefixes instanceof Map ? server.prefixes.get(prefix) : undefined
  const owner = route && webOwners.get(route)
  if (!route || route.kind !== 'prefix' || route.path !== prefix || route.auth !== 'required'
    || !owner || owner.handler !== route.handler || typeof route.handler !== 'function'
    || loaderName(ctx, owner.fiber) !== 'dsh-grind') {
    throw new RpcError('CAPABILITY_NOT_SUPPORTED', 'Grind is unavailable.')
  }
  let operation: string = request.operation
  const query = new URLSearchParams(request.method === 'GET' ? request.query as Record<string, string> : {})
  let chunks: Buffer[] = []
  if (request.operation === 'book/chunk') {
    const ready = upload.accept(request.payload, owner)
    if (!ready) return { status: 200, json: { ok: true, pending: true } }
    chunks = ready
    operation = request.payload.sizes ? 'book/photos' : 'book/add'
    query.set('name', request.payload.name)
    if (request.payload.sizes) query.set('sizes', request.payload.sizes.join(','))
  } else if (request.method === 'POST') {
    chunks = [Buffer.from(JSON.stringify(request.payload))]
  }
  const req = Object.assign(Readable.from(chunks), {
    headers: { 'content-length': String(chunks.reduce((sum, chunk) => sum + chunk.length, 0)) },
    method: request.method, url: '/diagnostic-tutor/' + operation + (query.size ? '?' + query.toString() : ''),
  })
  let json: unknown
  let mime = ''
  const res = {
    statusCode: 200,
    setHeader(key: string, value: string) {
      if (key.toLowerCase() === 'content-type') mime = value.split(';')[0]!.trim().toLowerCase()
    },
    end(data: string | Buffer) {
      if (Buffer.byteLength(data) > MAX_SECURE_MESSAGE_BYTES) {
        throw new RpcError('RESPONSE_TOO_LARGE', 'Grind response too large.')
      }
      if (res.statusCode === 200 && request.operation === 'voice/speak' && Buffer.isBuffer(data) && /^audio\/[a-z0-9.+-]+$/.test(mime)) {
        json = { audio: data.toString('base64'), mime }
      } else if (res.statusCode === 200 && (request.operation === 'share/lesson' || request.operation === 'share/notes') && mime === 'application/octet-stream') {
        json = { html: data.toString() }
      } else {
        json = JSON.parse(data.toString())
      }
    },
  }
  try {
    await withSignal(Promise.resolve(route.handler(req, res, peer)), signal)
  } finally {
    req.destroy()
  }
  if (res.statusCode !== 200 || !json || typeof json !== 'object') {
    return { status: res.statusCode || 500, json: { ok: false, error: { code: grindErrorCode(json) } } }
  }
  if (request.operation === 'voice/state') json = publicGrindVoices.parse(json)
  return { status: 200, json }
}

// Exclude credentials, service URLs, execution settings, reference files and logs.
const voiceLabel = z.object({ id: z.string(), name: z.string() })
const publicGrindVoices = z.object({
  ok: z.literal(true), ready: z.boolean(),
  deepseek: z.object({ ready: z.boolean() }).optional(),
  openai: z.array(voiceLabel.extend({ voices: z.array(voiceLabel) })).optional(),
  gptsovits: z.object({ version: z.string(), voices: z.array(voiceLabel) }).optional(),
})

function grindErrorCode(json: unknown) {
  const code = (json as { error?: { code?: unknown } } | null)?.error?.code
  return typeof code === 'string' && /^[a-z][a-z-]{0,48}$/.test(code) ? code : 'grind/request-failed'
}
