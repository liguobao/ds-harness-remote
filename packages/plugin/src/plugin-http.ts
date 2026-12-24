import type { Context } from '@deepseek-ai/cordis'
import { MAX_SECURE_MESSAGE_BYTES, type PluginHttpCall } from '@ds-harness-remote/protocol'
import { browserCookie, resolvePluginWebRuntime } from './dsh-web-upstream.js'
import {
  BOT_ENDPOINT,
  TIMELINE_EDIT_ENDPOINT,
  TIMELINE_OWNER,
  TIMELINE_PACKAGE,
  TIMELINE_RPC_CHANNEL,
  validHttpEndpoint,
} from './plugin-http-policy.js'
import { withSignal } from './plugin-route-dispatcher.js'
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
  prefixes?: Map<string, WebRoute>
  register(route: WebRoute): () => void
  readResource?(req: Request, peer: unknown): Promise<Response>
}
const webOwners = new WeakMap<WebRoute, { fiber: Fiber; handler: unknown }>()

// WebServer keeps the exact route object, but drops its registering Context.
// Capture only successful registrations. Never attribute an existing route by prefix.
export function observeWebRoutes(ctx: Context): void {
  const server = ctx.reflect._getImpl('webServer')?.value as WebServer | undefined
  if (!server || !(server.exact instanceof Map) || typeof server.register !== 'function' || !Object.isExtensible(server)) return
  const previous = server.register
  const descriptor = Object.getOwnPropertyDescriptor(server, 'register')
  if (descriptor && !descriptor.writable) return
  ctx.effect(() => {
    function register(this: WebServer, route: WebRoute) {
      const dispose = previous.call(this, route)
      if ((route.kind === 'exact' || route.kind === 'prefix') && this.ctx?.fiber) {
        webOwners.set(route, { fiber: this.ctx.fiber, handler: route.handler ?? route.resource })
      }
      return dispose
    }
    server.register = register
    return () => {
      if (server.register !== register) return
      if (descriptor) Object.defineProperty(server, 'register', descriptor)
      else Reflect.deleteProperty(server, 'register')
    }
  }, 'Remote WebServer route ownership')
}

function loaderName(ctx: Context, fiber: Fiber): string | undefined {
  // Cordis FiberState.ACTIVE (the const enum is erased in the runtime bundle).
  if (fiber.uid === null || fiber.state !== 2) return
  const loader = ctx.get('loader') as { locate(f: Fiber): string | undefined; resolve(id: string): { options: { name: string; disabled?: boolean } } }
  const id = loader.locate(fiber)
  if (!id) return
  try {
    const { options } = loader.resolve(id)
    if (!options.disabled) return options.name
  } catch {
    // The entry disappeared during teardown. Do not hide unrelated packages.
    return
  }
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
    if ((only && only !== key) || !validHttpEndpoint(key) || (key === BOT_ENDPOINT && name !== 'ds-bot')) return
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
  const addRoute = (path: string, route: WebRoute) => {
    const owner = webOwners.get(route)
    if (!owner || typeof owner.handler !== 'function' || path !== route.path || owner.handler !== (route.handler ?? route.resource)
      || (route.auth !== undefined && route.auth !== 'required')) return
    const name = loaderName(ctx, owner.fiber)
    if (!name) return
    if (route.kind === 'prefix') {
      if (path === TIMELINE_RPC_CHANNEL && name === TIMELINE_PACKAGE && (!pathFilter || pathFilter === TIMELINE_EDIT_ENDPOINT.split(' ')[2])) {
        add(TIMELINE_EDIT_ENDPOINT, TIMELINE_OWNER)
      }
      return
    }
    if (route.kind !== 'exact' || (pathFilter && pathFilter !== path)) return
    // A bare WebServer handler has no method metadata. Never infer POST.
    for (const method of route.resource ? ['GET'] : route.methods ?? ['GET']) add(`web ${method} ${path}`, name)
  }
  if (server?.exact instanceof Map) for (const [path, route] of server.exact) addRoute(path, route)
  if (server?.prefixes instanceof Map) for (const [path, route] of server.prefixes) addRoute(path, route)
  return owners
}

function refused(): never {
  throw new RpcError('METHOD_NOT_ALLOWED', 'Plugin HTTP access unavailable.')
}

export async function dispatchHttp(ctx: Context, body: PluginHttpCall['body'], peer: unknown, allowed: () => boolean, signal: AbortSignal) {
  const owner = peer as { principal?: { kind?: string }; signal?: AbortSignal } | undefined
  if (owner?.principal?.kind !== 'owner' || !owner.signal || body.endpoint === BOT_ENDPOINT
    || !validHttpEndpoint(body.endpoint) || !allowed()) refused()
  signal = AbortSignal.any([signal, owner.signal])
  signal.throwIfAborted()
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
    const timelineChannel = body.endpoint === TIMELINE_EDIT_ENDPOINT
      ? server?.prefixes?.get(TIMELINE_RPC_CHANNEL) ?? server?.exact.get(TIMELINE_RPC_CHANNEL)
      : undefined
    const route = server?.exact.get(path) ?? timelineChannel
    if (!route) refused()
    if (route.resource && server?.readResource && method === 'GET') {
      response = await withSignal(server.readResource(new Request('http://127.0.0.1' + path, { ...init, headers }), peer), signal)
    } else {
      const runtime = resolvePluginWebRuntime(ctx)
      if (!runtime || !['127.0.0.1', '[::1]'].includes(runtime.origin.hostname)) refused()
      headers.set('cookie', await browserCookie(runtime, signal))
      const current = route.kind === 'prefix'
        ? server?.prefixes?.get(route.path) ?? server?.exact.get(route.path)
        : server?.exact.get(route.path) ?? server?.prefixes?.get(route.path)
      if (!allowed() || current !== route) refused()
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
