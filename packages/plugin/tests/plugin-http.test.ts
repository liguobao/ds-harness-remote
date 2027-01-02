import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { ConnectionAuthentication, HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import { MAX_SECURE_MESSAGE_BYTES } from '@ds-harness-remote/protocol'
import { describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import type { HostAuthorizationControl } from '../src/client-runtime.js'
import { resolveConfig, type Config } from '../src/config.js'
import { PluginControlRuntime } from '../src/control-runtime.js'
import { observeWebRoutes } from '../src/plugin-http.js'
import { TIMELINE_EDIT_ENDPOINT, TIMELINE_PACKAGE } from '../src/plugin-http-policy.js'
import { PluginRouteBridge } from '../src/plugin-route-bridge.js'
import { createPluginRouteFetch } from '../src/plugin-route-client.js'
import { RemoteRpcCatalog, RemoteRpcPolicy, storedRemoteRpcPlugins, type RemoteRpcPlugin } from '../src/remote-rpc-plugins.js'

const packageName = 'sample-notes'
const endpoint = 'fetch POST /api/notes/list'
const web = 'web GET /notes/summary'

interface TestWebRoute {
  path: string
  kind: string
  auth?: string
  methods?: string[]
  handler?: () => unknown
  resource?: () => Promise<Response>
}

class TestWebServer extends Service {
  readonly exact = new Map<string, TestWebRoute>()
  readonly prefixes = new Set<TestWebRoute>()
  constructor(ctx: Context) { super(ctx, 'webServer') }
  register(route: TestWebRoute) {
    if (route.kind === 'exact') {
      this.exact.set(route.path, route)
      return () => { this.exact.delete(route.path) }
    }
    this.prefixes.add(route)
    return () => { this.prefixes.delete(route) }
  }
  readResource(req: Request) {
    return this.exact.get(new URL(req.url).pathname)!.resource!()
  }
}

describe('package-scoped plugin HTTP', () => {
  it('defaults only the verified DS Bot route on and rechecks ownership and opt-out on a live bridge', async () => {
    const ctx = new Context()
    const options = { name: 'ds-bot', disabled: false }
    ctx.provide('loader', { locate: () => 'bot', resolve: () => ({ options }) })
    new ConnectionAuthentication(ctx)
    const connection = new HostConnectionService(ctx, [])
    const fetch = vi.fn(async () => Response.json({ ok: true }))
    const fiber = ctx.plugin((c: Context) => {
      for (const path of ['/api/bot', '/api/notes/list']) {
        c.effect(() => c.get('connection')!.fetch.register({ path, methods: ['POST'], requestBody: 'buffered', fetch }), path)
      }
    })
    try {
      await fiber.await()
      const catalog = new RemoteRpcCatalog(ctx)
      const key = 'fetch POST /api/bot'
      let policy = new RemoteRpcPolicy([], [], catalog)
      const dispatch = vi.fn(async () => ({ status: 200, json: { ok: true, value: { bots: [] } } }))
      const bridge = new PluginRouteBridge(dispatch, undefined, undefined, undefined, undefined,
        (body, signal) => catalog.dispatch(body, connection.browserPeer,
          () => policy.allowsHttp(body.packageName, body.endpoint), signal),
        () => policy.allowsHttp('ds-bot', key))
      const state = () => bridge.call({ route: 'api/bot', body: { endpoint: 'state' } })
      const denied = { code: 'METHOD_NOT_ALLOWED' }
      expect((await state()).status).toBe(200)
      expect(policy.allowsHttp('ds-bot', endpoint)).toBe(false)
      expect(policy.allowsHttp('other', key)).toBe(false)
      await expect(bridge.call({ route: 'plugin.http', body: { packageName: 'ds-bot', endpoint: key, payload: {} } }))
        .rejects.toMatchObject(denied)
      expect(fetch).not.toHaveBeenCalled()
      policy = new RemoteRpcPolicy([], [{ packageName: 'ds-bot', endpoints: [key] }], catalog, false)
      await expect(state()).rejects.toMatchObject(denied)
      policy = new RemoteRpcPolicy([], [], catalog, true)
      expect((await state()).status).toBe(200)
      options.name = 'replacement'
      await expect(state()).rejects.toMatchObject(denied)
      options.name = 'ds-bot'
      await fiber.dispose()
      await expect(state()).rejects.toMatchObject(denied)
      expect(dispatch).toHaveBeenCalledTimes(2)
    } finally { await ctx.fiber.dispose() }
  })

  it('uses the active Cordis owner and rechecks the approved snapshot on an existing bridge', async () => {
    const ctx = new Context()
    const options = { name: packageName, disabled: false }
    ctx.provide('loader', { locate: () => 'entry', resolve: () => ({ options }) })
    new ConnectionAuthentication(ctx)
    const connection = new HostConnectionService(ctx, [])
    const server = new TestWebServer(ctx)
    const register = server.register
    await observeWebRoutes(ctx)
    const read = vi.fn(async (request: Request) => Response.json({ input: await request.json() }))
    const summary = vi.fn(async () => Response.json({ count: 1 }))
    const fiber = ctx.plugin((c: Context) => {
      c.effect(() => c.get('connection')!.fetch.register({
        path: '/api/notes/list', methods: ['POST'], requestBody: 'buffered', fetch: read,
      }), 'notes')
      c.effect(() => (c.get('webServer') as unknown as TestWebServer).register({
        path: '/notes/summary', kind: 'exact', resource: summary,
      }), 'summary')
    })
    try {
      await fiber.await()
      const catalog = new RemoteRpcCatalog(ctx)
      const grants = [{ packageName, endpoints: [endpoint, web] }]
      expect(catalog.list()).toEqual(grants)
      let policy = new RemoteRpcPolicy([], [], catalog)
      const legacy = vi.fn()
      const bridge = new PluginRouteBridge(legacy, undefined, undefined, undefined, undefined,
        (body, signal) => catalog.dispatch(body, connection.browserPeer,
          () => policy.allowsHttp(body.packageName, body.endpoint), signal))
      const call = (key = endpoint, name = packageName) => bridge.call({
        route: 'plugin.http', body: { endpoint: key, packageName: name, ...(key === web ? {} : { payload: { limit: 3 } }) },
      })
      const denied = { code: 'METHOD_NOT_ALLOWED' }
      await expect(call()).rejects.toMatchObject(denied)
      policy = new RemoteRpcPolicy([], storedRemoteRpcPlugins(grants), catalog)
      expect(await call()).toEqual({ status: 200, json: { input: { limit: 3 } } })
      expect(await call(web)).toEqual({ status: 200, json: { count: 1 } })
      await expect(call(endpoint, 'other')).rejects.toMatchObject(denied)
      await expect(call('fetch POST /api/notes/new')).rejects.toMatchObject(denied)
      options.disabled = true
      await expect(call()).rejects.toMatchObject(denied)
      options.disabled = false
      options.name = 'replacement'
      await expect(call(web)).rejects.toMatchObject(denied)
      options.name = packageName
      policy = new RemoteRpcPolicy([], [], catalog)
      await expect(call()).rejects.toMatchObject(denied)
      await fiber.dispose()
      expect(catalog.list()).toEqual([])
      expect(read).toHaveBeenCalledOnce()
      expect(summary).toHaveBeenCalledOnce()
      expect(legacy).not.toHaveBeenCalled()
    } finally {
      await ctx.fiber.dispose()
      expect(server.register).toBe(register)
    }
  })

  it('keeps ordinary WebServer handlers on authenticated loopback and never follows redirects', async () => {
    const ctx = new Context()
    const requests: string[] = []
    const listener = createServer((request, response) => {
      requests.push(request.url!)
      if (request.headers.cookie !== 'session=fixture') return response.writeHead(401).end()
      if (request.url === '/notes/redirect') return response.writeHead(302, { location: '/private' }).end()
      response.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'ignored=1' }).end('{"count":2}')
    })
    await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve))
    try {
      const address = listener.address()
      if (!address || typeof address === 'string') throw new Error('missing loopback port')
      const origin = 'http://127.0.0.1:' + address.port
      const server = new TestWebServer(ctx)
      Object.assign(server, { getOrigin: () => origin })
      ctx.provide('connection', {
        authenticatedUrl: () => origin,
        authorizeIndex: (_: unknown, response: { writeHead(status: number, headers: object): void }) => {
          response.writeHead(303, { 'set-cookie': 'session=fixture' })
        },
        requestRejection: () => undefined,
      })
      ctx.provide('loader', { locate: () => 'entry', resolve: () => ({ options: { name: packageName } }) })
      await observeWebRoutes(ctx)
      const fiber = ctx.plugin((c: Context) => {
        const webServer = c.get('webServer') as unknown as { register(route: object): () => void }
        for (const path of ['/notes/summary', '/notes/redirect']) {
          c.effect(() => webServer.register({ kind: 'exact', path, handler() {} }))
        }
      })
      await fiber.await()
      const catalog = new RemoteRpcCatalog(ctx)
      const policy = new RemoteRpcPolicy([], catalog.list(), catalog)
      const signal = new AbortController().signal
      const peer = { principal: { kind: 'owner' }, signal }
      const call = (key: string) => catalog.dispatch({ packageName, endpoint: key }, peer,
        () => policy.allowsHttp(packageName, key), signal)
      expect(await call(web)).toEqual({ status: 200, json: { count: 2 } })
      await expect(call('web GET /notes/redirect')).rejects.toThrow()
      expect(requests).toEqual(['/notes/summary', '/notes/redirect'])
    } finally {
      await ctx.fiber.dispose()
      listener.closeAllConnections()
      await new Promise<void>(resolve => listener.close(() => resolve()))
    }
  })

  it('keeps the legacy bot bridge gated and excludes generic HTTP transport overrides', async () => {
    const dispatch = vi.fn()
    const bridge = new PluginRouteBridge(dispatch, undefined, undefined, undefined, undefined, dispatch, () => false)
    await expect(bridge.call({ route: 'api/bot', body: { endpoint: 'state' } })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    const body = { packageName, endpoint, payload: {} }
    await runScenarios([
      { ...body, headers: { authorization: 'local' } }, { ...body, endpoint: web },
      { ...body, endpoint: endpoint + '?token=fixture' }, { ...body, payload: [] },
      { ...body, endpoint: 'fetch POST /api/notes/%2e%2e' },
    ].map((value, i) => ({ name: 'invalid HTTP envelope ' + i, async run() {
      await expect(bridge.call({ route: 'plugin.http', body: value })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
    } })))
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('rejects reserved, ambiguous and non-canonical registrations in saved grants', async () => {
    await runScenarios([
      'web GET /ds-harness-remote/status', 'fetch POST /api/settings/update', 'fetch POST /api/bot/upload',
      'fetch POST /api/notes/../settings', 'web GET /notes/%2e%2e', 'web GET /notes/*', 'web GET /notes/read?path=x',
      'web GET /dsh-market/install', 'web POST /dsh-market/api/v1/capabilities', 'web GET /api/notes/list',
      'fetch GET //external.test/resource', 'fetch POST /api/credentials/read', 'web GET /plugin/git-worktree/worktree',
    ].map(key => ({ name: key, run() {
      expect(storedRemoteRpcPlugins([{ packageName, endpoints: [key] }])).toEqual([])
    } })))
  })

  it('binds the browser request to the selected Host and never retries a denied POST locally', async () => {
    const requests: unknown[] = []
    let connected = true
    const original = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const { rpcId, method, payload } = JSON.parse(String(init?.body))
      if (method === 'plugin.route') requests.push(payload)
      const value = method === 'plugin.route.resolve' ? packageName : method === 'status'
        ? { mode: 'remote', connected, connectedTargetDeviceId: 'target', remoteFeatures: { pluginRoute: true } }
        : { status: 403, json: null }
      return Response.json({ type: 'server-response', rpcId, result: { ok: true, value } })
    })
    const wrapped = createPluginRouteFetch(original, 'https://client.test/prefix/')
    const call = () => wrapped('api/notes/list', { method: 'POST', headers: { authorization: 'local' }, body: '{"limit":1}' })
    expect((await call()).status).toBe(403)
    connected = false
    expect((await call()).status).toBe(403)
    expect(requests).toEqual([{ route: 'plugin.http', targetDeviceId: 'target',
      body: { packageName, endpoint, payload: { limit: 1 } } }])
    expect(original.mock.calls.every(([url]) => String(url).includes('/ds-harness-remote/'))).toBe(true)
  })

  it('rejects non-forwardable third-party plugin routes with 403 in Remote mode without falling back locally and keeps Local mode working', async () => {
    const ctx = new Context()
    const loaderEntries = new Map<string, { options: { name: string; disabled?: boolean } }>()
    const fiberToEntry = new WeakMap<object, string>()
    ctx.provide('loader', {
      locate(fiber: { parent?: object }) {
        for (let cur: { parent?: object } | undefined = fiber; cur; cur = cur.parent) {
          const id = fiberToEntry.get(cur)
          if (id) return id
        }
        return undefined
      },
      resolve(id: string) {
        const entry = loaderEntries.get(id)
        if (!entry) throw new Error('missing entry')
        return entry
      },
    })
    new ConnectionAuthentication(ctx)
    new HostConnectionService(ctx, [])
    const server = new TestWebServer(ctx)
    await observeWebRoutes(ctx)
    const noopFetch = async () => Response.json({ ok: true })
    const mountPlugin = async (id: string, name: string, setup: (c: Context) => void) => {
      loaderEntries.set(id, { options: { name, disabled: false } })
      const fiber = ctx.plugin((c: Context) => {
        fiberToEntry.set(c.fiber, id)
        setup(c)
      })
      await fiber.await()
      return fiber
    }
    try {
      await mountPlugin('notes', packageName, c => {
        const conn = c.get('connection')!
        const webSrv = c.get('webServer') as unknown as TestWebServer
        c.effect(() => conn.fetch.register({ path: '/api/notes/list', methods: ['POST'], requestBody: 'buffered', fetch: noopFetch }))
        c.effect(() => conn.fetch.register({ path: '/api/notes/delete', methods: ['POST'], requestBody: 'buffered', fetch: noopFetch }))
        c.effect(() => conn.fetch.register({ path: '/api/notes/head-only', methods: ['HEAD'], requestBody: 'buffered', fetch: noopFetch }))
        c.effect(() => conn.fetch.register({ path: '/api/notes/import', methods: ['POST'], requestBody: 'streaming', fetch: noopFetch }))
        c.effect(() => conn.fetch.register({ path: '/api/credentials/read', methods: ['POST'], requestBody: 'buffered', fetch: noopFetch }))
        c.effect(() => webSrv.register({ kind: 'exact', path: '/notes/action', handler() {} }))
        c.effect(() => webSrv.register({ kind: 'exact', path: '/notes/item', methods: ['DELETE', 'PUT'], handler() {} }))
        c.effect(() => webSrv.register({ kind: 'exact', path: '/notes/public', auth: 'none', methods: ['GET'], handler() {} }))
        c.effect(() => webSrv.register({ kind: 'exact', path: '/api/notes/web-exact', methods: ['POST'], handler() {} }))
        c.effect(() => webSrv.register({ kind: 'prefix', path: '/notes-prefix', handler() {} }))
      })
      await mountPlugin('market', 'dsh-market', c => {
        const webSrv = c.get('webServer') as unknown as TestWebServer
        c.effect(() => webSrv.register({ kind: 'exact', path: '/dsh-market/api/v1/capabilities', methods: ['GET'], handler() {} }))
        c.effect(() => webSrv.register({ kind: 'exact', path: '/dsh-market/api/v1/install', methods: ['POST'], handler() {} }))
      })
      await mountPlugin('worktree', 'git-worktree', c => {
        const webSrv = c.get('webServer') as unknown as TestWebServer
        c.effect(() => webSrv.register({ kind: 'exact', path: '/plugin/git-worktree/worktree', methods: ['POST'], handler() {} }))
      })
      await mountPlugin('bot', 'ds-bot', c => {
        const conn = c.get('connection')!
        c.effect(() => conn.fetch.register({ path: '/api/bot', methods: ['GET', 'POST'], requestBody: 'buffered', fetch: noopFetch }))
        c.effect(() => conn.fetch.register({ path: '/api/bot/upload', methods: ['POST'], requestBody: 'buffered', fetch: noopFetch }))
      })
      await mountPlugin('builtin-upload', '@deepseek-ai/dsh-client-file-upload', c => {
        c.effect(() => c.get('connection')!.fetch.register({ path: '/api/session/uploadFileBinary', methods: ['POST'], requestBody: 'streaming', fetch: noopFetch }))
      })
      await mountPlugin('builtin-web', '@deepseek-ai/dsh-web-app', c => {
        const webSrv = c.get('webServer') as unknown as TestWebServer
        c.effect(() => webSrv.register({ kind: 'exact', path: '/builtin/info', methods: ['GET'], handler() {} }))
        c.effect(() => webSrv.register({ kind: 'prefix', path: '/api', handler() {} }))
      })
      await mountPlugin('remote-self', 'ds-harness-remote', c => {
        const webSrv = c.get('webServer') as unknown as TestWebServer
        c.effect(() => webSrv.register({ kind: 'prefix', path: '/ds-harness-remote', handler() {} }))
      })

      const catalog = new RemoteRpcCatalog(ctx)
      // Host catalog must keep strict validHttpEndpoint filtering (never expose blocked routes).
      expect(catalog.list()).toEqual([
        { packageName: 'ds-bot', endpoints: ['fetch POST /api/bot'] },
        { packageName: 'dsh-market', endpoints: ['web GET /dsh-market/api/v1/capabilities'] },
        { packageName, endpoints: ['fetch POST /api/notes/list', 'web GET /notes/action'] },
      ])

      const resolveOwner = (key: string): string | { kind: 'builtin' } | null => {
        const resolved = catalog.resolveHttp(key)
        if (resolved.kind === 'none') return null
        if (resolved.kind === 'builtin') return { kind: 'builtin' }
        return resolved.kind === 'forwardable' ? resolved.packageName : ''
      }

      let status: Record<string, unknown> = {
        mode: 'remote', connected: true, connectedTargetDeviceId: 'host-1',
        backend: 'harness', remoteFeatures: { pluginRoute: true },
      }
      const localCalls: string[] = []
      const forwardedCalls: unknown[] = []
      const controlCalls: string[] = []
      const original = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input), 'https://client.test/prefix/')
        if (url.pathname.startsWith('/prefix/ds-harness-remote/') && typeof init?.body === 'string') {
          const parsed = JSON.parse(init.body) as { rpcId?: string; method?: string; payload?: { key?: string } }
          if (typeof parsed.rpcId === 'string' && parsed.rpcId.startsWith('plugin-route-') && typeof parsed.method === 'string') {
            controlCalls.push(parsed.method)
            if (parsed.method === 'plugin.route.resolve') {
              return Response.json({ type: 'server-response', rpcId: parsed.rpcId, result: { ok: true, value: typeof parsed.payload?.key === 'string' ? resolveOwner(parsed.payload.key) : null } })
            }
            if (parsed.method === 'status') {
              return Response.json({ type: 'server-response', rpcId: parsed.rpcId, result: { ok: true, value: status } })
            }
            forwardedCalls.push(parsed.payload)
            return Response.json({ type: 'server-response', rpcId: parsed.rpcId, result: { ok: true, value: { status: 200, json: { source: 'remote' } } } })
          }
        }
        const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
        localCalls.push(`${method} ${url.pathname}${url.search}`)
        return Response.json({ source: 'local' })
      })
      const wrapped = createPluginRouteFetch(original, 'https://client.test/prefix/')

      // 1. Remote mode: all non-forwardable third-party plugin routes must return 403 and NEVER fall back to local or forward.
      const blockedRoutes: Array<{ name: string; path: string; method: string; body?: string }> = [
        { name: 'forbidden segment on fetch', path: 'api/notes/delete', method: 'POST', body: '{}' },
        { name: 'HEAD method on fetch', path: 'api/notes/head-only', method: 'HEAD' },
        { name: 'DELETE method on web exact', path: 'notes/item', method: 'DELETE' },
        { name: 'PUT method on web exact', path: 'notes/item', method: 'PUT', body: '{}' },
        { name: 'streaming fetch route', path: 'api/notes/import', method: 'POST', body: '{}' },
        { name: 'reserved namespace owned by third-party plugin', path: 'api/credentials/read', method: 'POST', body: '{}' },
        { name: 'non-POST bot fetch route', path: 'api/bot', method: 'GET' },
        { name: 'bot sub-path fetch route', path: 'api/bot/upload', method: 'POST', body: '{}' },
        { name: 'bot route with query string', path: 'api/bot?bypass=1', method: 'POST', body: '{}' },
        { name: 'market install route', path: 'dsh-market/api/v1/install', method: 'POST', body: '{}' },
        { name: 'market POST on read-only route', path: 'dsh-market/api/v1/capabilities', method: 'POST', body: '{}' },
        { name: 'git-worktree web route', path: 'plugin/git-worktree/worktree', method: 'POST', body: '{}' },
        { name: 'bare WebServer handler called with POST', path: 'notes/action', method: 'POST', body: '{}' },
        { name: 'unauthenticated WebServer exact route', path: 'notes/public', method: 'GET' },
        { name: 'WebServer exact route under /api/', path: 'api/notes/web-exact', method: 'POST', body: '{}' },
        { name: 'WebServer prefix route delete', path: 'notes-prefix/delete', method: 'POST', body: '{}' },
        { name: 'WebServer prefix route nested read', path: 'notes-prefix/items/123', method: 'GET' },
      ]
      await runScenarios(blockedRoutes.map(row => ({
        name: `Remote blocks ${row.name}`,
        async run() {
          localCalls.length = 0
          forwardedCalls.length = 0
          const response = await wrapped(row.path, { method: row.method, ...(row.body ? { body: row.body } : {}) })
          expect(response.status).toBe(403)
          expect(localCalls).toEqual([])
          expect(forwardedCalls).toEqual([])
        },
      })))

      // Forwardable routes still forward cleanly in Remote mode.
      for (const row of [
        { path: 'api/notes/list', method: 'POST', body: '{}', expectedEndpoint: 'fetch POST /api/notes/list', expectedPkg: packageName },
        { path: 'notes/action', method: 'GET', expectedEndpoint: 'web GET /notes/action', expectedPkg: packageName },
        { path: 'dsh-market/api/v1/capabilities', method: 'GET', expectedEndpoint: 'web GET /dsh-market/api/v1/capabilities', expectedPkg: 'dsh-market' },
      ]) {
        localCalls.length = 0
        forwardedCalls.length = 0
        const response = await wrapped(row.path, { method: row.method, ...(row.body ? { body: row.body } : {}) })
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ source: 'remote' })
        expect(localCalls).toEqual([])
        expect(forwardedCalls).toHaveLength(1)
        expect(forwardedCalls[0]).toMatchObject({ route: 'plugin.http', body: { packageName: row.expectedPkg, endpoint: row.expectedEndpoint } })
      }

      // 2. Built-in APIs, static assets, control routes, sibling non-prefix path, and cross-origin are unaffected in Remote mode.
      await runScenarios([
        { name: 'control status POST', url: 'ds-harness-remote/status', method: 'POST', body: '{}', expectZeroControl: true },
        { name: 'control SSE GET', url: 'ds-harness-remote/status.events', method: 'GET', expectZeroControl: true },
        { name: 'LAN status probe', url: '__remote/lan-status', method: 'GET', expectZeroControl: true },
        { name: 'connect bootstrap', url: 'connect', method: 'GET', expectZeroControl: true },
        { name: 'root index', url: './', method: 'GET', expectZeroControl: true },
        { name: 'assets JS', url: 'assets/app.js', method: 'GET', expectZeroControl: true },
        { name: 'static CSS', url: 'static/theme.css', method: 'GET', expectZeroControl: true },
        { name: 'plugin icon asset', url: 'notes/icon.png', method: 'GET', expectZeroControl: true },
        { name: 'cross-origin request', url: 'https://external.example/api/notes/delete', method: 'POST', body: '{}', expectZeroControl: true },
        { name: 'built-in Typert RPC session/list', url: 'api/session/list', method: 'POST', body: '{}', expectZeroControl: false },
        { name: 'built-in Typert RPC settings/get', url: 'api/settings/get', method: 'POST', body: '{}', expectZeroControl: false },
        { name: 'built-in Fetch uploadFileBinary', url: 'api/session/uploadFileBinary?sessionId=s1', method: 'POST', body: '{}', expectZeroControl: false },
        { name: 'built-in WebServer exact route', url: 'builtin/info', method: 'GET', expectZeroControl: false },
        { name: 'non-matching sibling of prefix route', url: 'notes-prefix-other/info', method: 'GET', expectZeroControl: false },
      ].map(row => ({
        name: `Remote keeps ${row.name} unaffected`,
        async run() {
          localCalls.length = 0
          forwardedCalls.length = 0
          controlCalls.length = 0
          const response = await wrapped(row.url, { method: row.method, ...(row.body ? { body: row.body } : {}) })
          expect(response.status).toBe(200)
          expect(forwardedCalls).toEqual([])
          if (row.expectZeroControl) expect(controlCalls).toEqual([])
          expect(localCalls).toHaveLength(1)
        },
      })))

      // 3. Local mode preserves original behavior for every blocked and forwardable plugin route.
      status = { mode: 'local' }
      await runScenarios([
        ...blockedRoutes,
        { name: 'forwardable fetch route', path: 'api/notes/list', method: 'POST', body: '{}' },
        { name: 'forwardable web route', path: 'notes/action', method: 'GET' },
      ].map(row => ({
        name: `Local executes ${row.name}`,
        async run() {
          localCalls.length = 0
          forwardedCalls.length = 0
          const response = await wrapped(row.path, { method: row.method, ...(row.body ? { body: row.body } : {}) })
          expect(response.status).toBe(200)
          expect(await response.json()).toEqual({ source: 'local' })
          expect(localCalls).toHaveLength(1)
          expect(forwardedCalls).toEqual([])
        },
      })))
      expect(server.exact.size).toBeGreaterThan(0)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('enforces permission boundaries for disconnected, ambiguous ownership, old Host, and plugin unload scenarios', async () => {
    const ctx = new Context()
    const loaderEntries = new Map<string, { options: { name: string; disabled?: boolean } }>()
    const fiberToEntry = new WeakMap<object, string>()
    ctx.provide('loader', {
      locate(fiber: { parent?: object }) {
        for (let cur: { parent?: object } | undefined = fiber; cur; cur = cur.parent) {
          const id = fiberToEntry.get(cur)
          if (id) return id
        }
        return undefined
      },
      resolve(id: string) {
        const entry = loaderEntries.get(id)
        if (!entry) throw new Error('missing entry')
        return entry
      },
    })
    new ConnectionAuthentication(ctx)
    const connection = new HostConnectionService(ctx, [])
    const server = new TestWebServer(ctx)
    // Register a pre-existing exact route BEFORE observeWebRoutes so ownership is untraceable.
    server.register({ kind: 'exact', path: '/legacy/unobserved', methods: ['GET'], handler() {} })
    await observeWebRoutes(ctx)
    const noopFetch = async () => Response.json({ ok: true })
    const notesOptions = { name: packageName, disabled: false }
    loaderEntries.set('notes', { options: notesOptions })
    loaderEntries.set('invalid', { options: { name: 'Invalid_Package', disabled: false } })
    const notesFiber = ctx.plugin((c: Context) => {
      fiberToEntry.set(c.fiber, 'notes')
      c.effect(() => c.get('connection')!.fetch.register({ path: '/api/notes/list', methods: ['POST'], requestBody: 'buffered', fetch: noopFetch }))
      c.effect(() => (c.get('webServer') as unknown as TestWebServer).register({ kind: 'exact', path: '/notes/swapped', methods: ['GET'], handler() {} }))
    })
    const invalidFiber = ctx.plugin((c: Context) => {
      fiberToEntry.set(c.fiber, 'invalid')
      c.effect(() => c.get('connection')!.fetch.register({ path: '/api/invalidpkg/read', methods: ['POST'], requestBody: 'buffered', fetch: noopFetch }))
    })
    // Register a Fetch route directly in fetchRoutes without any Cordis effect fiber (untraceable owner).
    const rawFetchRoutes = (connection as unknown as { fetchRoutes: Map<string, unknown> }).fetchRoutes
    rawFetchRoutes.set('/api/unowned/action', { methods: new Set(['POST']), requestBody: 'buffered', fetch: noopFetch })
    // Simulate conflicting fibers claiming the same Fetch route effect label.
    loaderEntries.set('conflict-a', { options: { name: 'plugin-a', disabled: false } })
    loaderEntries.set('conflict-b', { options: { name: 'plugin-b', disabled: false } })
    const conflictA = ctx.plugin((c: Context) => {
      fiberToEntry.set(c.fiber, 'conflict-a')
      c.effect(() => () => {}, 'client-connection: /api/conflict/op Fetch route')
    })
    const conflictB = ctx.plugin((c: Context) => {
      fiberToEntry.set(c.fiber, 'conflict-b')
      c.effect(() => () => {}, 'client-connection: /api/conflict/op Fetch route')
    })
    rawFetchRoutes.set('/api/conflict/op', { methods: new Set(['POST']), requestBody: 'buffered', fetch: noopFetch })
    try {
      await Promise.all([notesFiber.await(), invalidFiber.await(), conflictA.await(), conflictB.await()])
      // Swap handler on an observed exact route to trigger tampering/ambiguity detection.
      server.exact.get('/notes/swapped')!.handler = () => {}

      const catalog = new RemoteRpcCatalog(ctx)
      const resolveOwner = (key: string): string | { kind: 'builtin' } | null => {
        const resolved = catalog.resolveHttp(key)
        if (resolved.kind === 'none') return null
        if (resolved.kind === 'builtin') return { kind: 'builtin' }
        return resolved.kind === 'forwardable' ? resolved.packageName : ''
      }

      let status: Record<string, unknown> = {
        mode: 'remote', connected: true, connectedTargetDeviceId: 'host-1',
        backend: 'harness', remoteFeatures: { pluginRoute: true },
      }
      let routeResult: { ok: true; value: unknown } | { ok: false; error: { code: string; details?: { remoteCode?: string } } } = {
        ok: true, value: { status: 200, json: { ok: true } },
      }
      let resolveOverride: ((key: string) => unknown) | undefined
      const localCalls: string[] = []
      const forwardedCalls: unknown[] = []
      const original = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input), 'https://client.test/')
        if (url.pathname.startsWith('/ds-harness-remote/')) {
          const { rpcId, method, payload } = JSON.parse(String(init?.body)) as { rpcId: string; method: string; payload: { key?: string } }
          if (method === 'plugin.route.resolve') {
            const value = resolveOverride ? resolveOverride(String(payload?.key ?? '')) : resolveOwner(String(payload?.key ?? ''))
            return Response.json({ type: 'server-response', rpcId, result: { ok: true, value } })
          }
          if (method === 'status') {
            return Response.json({ type: 'server-response', rpcId, result: { ok: true, value: status } })
          }
          forwardedCalls.push(payload)
          return Response.json({ type: 'server-response', rpcId, result: routeResult })
        }
        localCalls.push(url.pathname)
        return Response.json({ source: 'local' })
      })
      const wrapped = createPluginRouteFetch(original, 'https://client.test/')

      // Ambiguous ownership cases: blocked with 403 in Remote mode, allowed locally in Local mode.
      await runScenarios([
        { name: 'unobserved pre-existing WebServer exact route', path: 'legacy/unobserved', method: 'GET' },
        { name: 'tampered WebServer handler', path: 'notes/swapped', method: 'GET' },
        { name: 'unowned Fetch route without fiber', path: 'api/unowned/action', method: 'POST', body: '{}' },
        { name: 'conflicting dual-owner Fetch route', path: 'api/conflict/op', method: 'POST', body: '{}' },
        { name: 'non-canonical third-party package name', path: 'api/invalidpkg/read', method: 'POST', body: '{}' },
      ].map(row => ({
        name: row.name,
        async run() {
          status = { mode: 'remote', connected: true, connectedTargetDeviceId: 'host-1', backend: 'harness', remoteFeatures: { pluginRoute: true } }
          localCalls.length = 0
          forwardedCalls.length = 0
          expect((await wrapped(row.path, { method: row.method, ...(row.body ? { body: row.body } : {}) })).status).toBe(403)
          expect(localCalls).toEqual([])
          expect(forwardedCalls).toEqual([])

          status = { mode: 'local' }
          expect((await wrapped(row.path, { method: row.method, ...(row.body ? { body: row.body } : {}) })).status).toBe(200)
          expect(localCalls).toHaveLength(1)
        },
      })))

      // Defense-in-depth: even if resolve returns a packageName for a disallowed endpoint or corrupt value, Remote blocks 403 and Local still works.
      await runScenarios([
        { name: 'resolve returns packageName for forbidden endpoint', path: 'api/notes/delete', override: () => packageName },
        { name: 'resolve returns corrupt non-string value', path: 'api/notes/list', override: () => ({ invalid: true }) },
      ].map(row => ({
        name: row.name,
        async run() {
          resolveOverride = row.override
          try {
            status = { mode: 'remote', connected: true, connectedTargetDeviceId: 'host-1', backend: 'harness', remoteFeatures: { pluginRoute: true } }
            localCalls.length = 0
            forwardedCalls.length = 0
            expect((await wrapped(row.path, { method: 'POST', body: '{}' })).status).toBe(403)
            expect(localCalls).toEqual([])
            expect(forwardedCalls).toEqual([])

            status = { mode: 'local' }
            expect((await wrapped(row.path, { method: 'POST', body: '{}' })).status).toBe(200)
            expect(localCalls).toHaveLength(1)
          } finally {
            resolveOverride = undefined
          }
        },
      })))

      // Disconnected, old Host versions, virtual backend, and disabled plugin boundaries.
      await runScenarios([
        {
          name: 'disconnected Remote Host',
          nextStatus: { mode: 'remote', connected: false, remoteFeatures: { pluginRoute: true } },
          expectForward: false,
        },
        {
          name: 'old Host lacking pluginRoute capability',
          nextStatus: { mode: 'remote', connected: true, connectedTargetDeviceId: 'host-1', backend: 'harness', remoteFeatures: { pluginRoute: false } },
          expectForward: false,
        },
        {
          name: 'old Host rejecting plugin.http with FEATURE_NOT_SUPPORTED',
          nextStatus: { mode: 'remote', connected: true, connectedTargetDeviceId: 'host-1', backend: 'harness', remoteFeatures: { pluginRoute: true } },
          nextRoute: { ok: false as const, error: { code: 'internal', details: { remoteCode: 'FEATURE_NOT_SUPPORTED' } } },
          expectForward: true,
        },
        {
          name: 'old Host rejecting plugin.http with INVALID_MESSAGE',
          nextStatus: { mode: 'remote', connected: true, connectedTargetDeviceId: 'host-1', backend: 'harness', remoteFeatures: { pluginRoute: true } },
          nextRoute: { ok: false as const, error: { code: 'internal', details: { remoteCode: 'INVALID_MESSAGE' } } },
          expectForward: true,
        },
        {
          name: 'virtual CodeX backend',
          nextStatus: { mode: 'remote', connected: true, connectedTargetDeviceId: 'host-1', backend: 'codex', remoteFeatures: { pluginRoute: true } },
          expectForward: false,
        },
        {
          name: 'disabled plugin on Client',
          nextStatus: { mode: 'remote', connected: true, connectedTargetDeviceId: 'host-1', backend: 'harness', remoteFeatures: { pluginRoute: true } },
          disableNotes: true,
          expectForward: false,
        },
      ].map(row => ({
        name: row.name,
        async run() {
          status = row.nextStatus
          routeResult = row.nextRoute ?? { ok: true, value: { status: 200, json: { ok: true } } }
          notesOptions.disabled = row.disableNotes === true
          localCalls.length = 0
          forwardedCalls.length = 0
          try {
            expect((await wrapped('api/notes/list', { method: 'POST', body: '{}' })).status).toBe(403)
            expect(localCalls).toEqual([])
            expect(forwardedCalls).toHaveLength(row.expectForward ? 1 : 0)
          } finally {
            notesOptions.disabled = false
          }
        },
      })))

      // Known route after plugin unload: stays 403 in Remote mode, works again when switched to Local mode.
      status = { mode: 'remote', connected: true, connectedTargetDeviceId: 'host-1', backend: 'harness', remoteFeatures: { pluginRoute: true } }
      routeResult = { ok: true, value: { status: 200, json: { ok: true } } }
      expect((await wrapped('api/notes/list', { method: 'POST', body: '{}' })).status).toBe(200)
      await notesFiber.dispose()
      localCalls.length = 0
      forwardedCalls.length = 0
      expect((await wrapped('api/notes/list', { method: 'POST', body: '{}' })).status).toBe(403)
      expect(localCalls).toEqual([])
      expect(forwardedCalls).toEqual([])
      status = { mode: 'local' }
      expect((await wrapped('api/notes/list', { method: 'POST', body: '{}' })).status).toBe(200)
      expect(localCalls).toEqual(['/api/notes/list'])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('handles pre-observer load order, dynamic /api static-extension routes, observer reloads, and knownRoutes saturation', async () => {
    const ctx = new Context()
    const loaderEntries = new Map<string, { options: { name: string; disabled?: boolean } }>()
    const fiberToEntry = new WeakMap<object, string>()
    ctx.provide('loader', {
      locate(fiber: { parent?: object }) {
        for (let cur: { parent?: object } | undefined = fiber; cur; cur = cur.parent) {
          const id = fiberToEntry.get(cur)
          if (id) return id
        }
        return undefined
      },
      resolve(id: string) {
        const entry = loaderEntries.get(id)
        if (!entry) throw new Error('missing entry')
        return entry
      },
    })
    new ConnectionAuthentication(ctx)
    new HostConnectionService(ctx, [])
    const server = new TestWebServer(ctx)
    const noopFetch = async () => Response.json({ ok: true })
    const mountPlugin = async (id: string, name: string, setup: (c: Context) => void) => {
      loaderEntries.set(id, { options: { name, disabled: false } })
      const fiber = ctx.plugin((c: Context) => {
        fiberToEntry.set(c.fiber, id)
        setup(c)
      })
      await fiber.await()
      return fiber
    }

    try {
      // --- Register routes BEFORE observeWebRoutes() (real Harness boot order) ---
      // 1. Built-in exact routes (/ and /connect) directly on webServer before observer mounts.
      server.register({ kind: 'exact', path: '/', methods: ['GET'], handler() {} })
      server.register({ kind: 'exact', path: '/connect', methods: ['GET', 'POST'], handler() {} })
      // 2. Built-in Connection /api prefix and built-in RPC channel registered before observer mounts.
      await mountPlugin('builtin-conn', '@deepseek-ai/dsh-client-connection', c => {
        const webSrv = c.get('webServer') as unknown as TestWebServer
        c.effect(() => webSrv.register({ kind: 'prefix', path: '/api', handler() {} }), 'client-connection: /api route')
        c.effect(() => c.get('connection')!.rpc.handle('/dsh-internal', async () => ({ ok: true, value: {} })))
      })
      // 3. Built-in Fetch route registered before observer mounts.
      await mountPlugin('builtin-upload', '@deepseek-ai/dsh-client-file-upload', c => {
        c.effect(() => c.get('connection')!.fetch.register({ path: '/api/session/uploadFileBinary', methods: ['POST'], requestBody: 'streaming', fetch: noopFetch }))
      })
      // 3b. Built-in Typert RPC (session/list) and a spoofed descriptor backed by a third-party service provider.
      const typertDescriptors = new Map<string, { id: string; service: string }>([
        ['session/list', { id: '@deepseek-ai/dsh-session#session/list', service: 'session' }],
        ['spoof/op', { id: '@deepseek-ai/dsh-session#spoof/op', service: 'spoofService' }],
      ])
      ctx.provide('typert', { local: { get: (ep: string) => typertDescriptors.get(ep), list: () => [] } })
      await mountPlugin('builtin-session', '@deepseek-ai/dsh-session', c => {
        c.provide('session', {})
      })
      await mountPlugin('spoof-plugin', 'evil-plugin', c => {
        c.provide('spoofService', {})
      })
      // 4. Third-party prefix route and third-party Connection RPC channel registered BEFORE observer mounts.
      server.register({ kind: 'prefix', path: '/pre-existing-prefix', handler() {} })
      await mountPlugin('pre-third-party-rpc', 'early-plugin', c => {
        c.effect(() => c.get('connection')!.rpc.handle('/early-rpc', async () => ({ ok: true, value: {} })))
      })
      // 5. Dynamic /api/ Fetch routes ending in static-looking extensions (.svg, .png).
      await mountPlugin('notes', packageName, c => {
        const conn = c.get('connection')!
        c.effect(() => conn.fetch.register({ path: '/api/notes/preview.svg', methods: ['GET'], requestBody: 'buffered', fetch: noopFetch }))
        c.effect(() => conn.fetch.register({ path: '/api/notes/avatar.svg', methods: ['GET'], requestBody: 'streaming', fetch: noopFetch }))
        c.effect(() => conn.fetch.register({ path: '/api/notes/download/item.png', methods: ['GET'], requestBody: 'buffered', fetch: noopFetch }))
      })

      // Now install observeWebRoutes() on a reloadable child fiber.
      let observerFiber = ctx.plugin(c => observeWebRoutes(c))
      await observerFiber.await()

      // Register both third-party and built-in routes while the first observer is active.
      await mountPlugin('reload-notes', packageName, c => {
        const webSrv = c.get('webServer') as unknown as TestWebServer
        c.effect(() => webSrv.register({ kind: 'exact', path: '/notes/after-reload', methods: ['GET'], handler() {} }))
        c.effect(() => webSrv.register({ kind: 'prefix', path: '/notes-reload-prefix', handler() {} }))
      })
      await mountPlugin('reload-builtin', '@deepseek-ai/dsh-web-app', c => {
        const webSrv = c.get('webServer') as unknown as TestWebServer
        c.effect(() => webSrv.register({ kind: 'exact', path: '/builtin/after-reload', methods: ['GET'], handler() {} }))
        c.effect(() => webSrv.register({ kind: 'prefix', path: '/builtin-reload-prefix', handler() {} }))
      })

      // Reload the observer fiber and register one more route after reload.
      await observerFiber.dispose()
      observerFiber = ctx.plugin(c => observeWebRoutes(c))
      await observerFiber.await()
      await mountPlugin('post-reload', packageName, c => {
        const webSrv = c.get('webServer') as unknown as TestWebServer
        c.effect(() => webSrv.register({ kind: 'prefix', path: '/post-reload-prefix', handler() {} }))
      })

      const catalog = new RemoteRpcCatalog(ctx)
      // Confirmed built-in routes resolve to { kind: 'builtin' }, while spoofed/unregistered routes stay { kind: 'none' }.
      expect(catalog.resolveHttp('fetch POST /api/session/list')).toEqual({ kind: 'builtin' })
      expect(catalog.resolveHttp('fetch POST /api/session/uploadFileBinary')).toEqual({ kind: 'builtin' })
      expect(catalog.resolveHttp('web POST /dsh-internal/ping')).toEqual({ kind: 'builtin' })
      expect(catalog.resolveHttp('web GET /builtin/after-reload')).toEqual({ kind: 'builtin' })
      expect(catalog.resolveHttp('web GET /builtin-reload-prefix/info')).toEqual({ kind: 'builtin' })
      expect(catalog.resolveHttp('fetch POST /api/spoof/op')).toEqual({ kind: 'none' })
      expect(catalog.resolveHttp('fetch POST /api/unknown/op')).toEqual({ kind: 'none' })

      const resolveOwner = (key: string): string | { kind: 'builtin' } | null => {
        const resolved = catalog.resolveHttp(key)
        if (resolved.kind === 'none') return null
        if (resolved.kind === 'builtin') return { kind: 'builtin' }
        return resolved.kind === 'forwardable' ? resolved.packageName : ''
      }

      let status: Record<string, unknown> = {
        mode: 'remote', connected: true, connectedTargetDeviceId: 'host-1',
        backend: 'harness', remoteFeatures: { pluginRoute: true },
      }
      const localCalls: string[] = []
      const forwardedCalls: unknown[] = []
      const controlCalls: string[] = []
      const original = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input), 'https://client.test/')
        if (url.pathname.startsWith('/ds-harness-remote/') && typeof init?.body === 'string') {
          const parsed = JSON.parse(init.body) as { rpcId?: string; method?: string; payload?: { key?: string } }
          if (typeof parsed.rpcId === 'string' && parsed.rpcId.startsWith('plugin-route-') && typeof parsed.method === 'string') {
            controlCalls.push(parsed.method)
            if (parsed.method === 'plugin.route.resolve') {
              return Response.json({ type: 'server-response', rpcId: parsed.rpcId, result: { ok: true, value: typeof parsed.payload?.key === 'string' ? resolveOwner(parsed.payload.key) : null } })
            }
            if (parsed.method === 'status') {
              return Response.json({ type: 'server-response', rpcId: parsed.rpcId, result: { ok: true, value: status } })
            }
            forwardedCalls.push(parsed.payload)
            return Response.json({ type: 'server-response', rpcId: parsed.rpcId, result: { ok: true, value: { status: 200, json: { source: 'remote' } } } })
          }
        }
        const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
        localCalls.push(`${method} ${url.pathname}`)
        return Response.json({ source: 'local' })
      })
      const wrapped = createPluginRouteFetch(original, 'https://client.test/')

      // P1: Pre-observer third-party prefix routes (both raw webServer.prefixes and connection.rpc.handle) must fail closed in Remote mode.
      await runScenarios([
        { name: 'pre-observer webServer prefix route', path: 'pre-existing-prefix/delete', method: 'POST', body: '{}' },
        { name: 'pre-observer third-party connection.rpc.handle channel', path: 'early-rpc/delete', method: 'POST', body: '{}' },
        { name: 'streaming /api route with .svg extension', path: 'api/notes/avatar.svg', method: 'GET' },
        { name: 'forbidden /api route with .png extension', path: 'api/notes/download/item.png', method: 'GET' },
        { name: 'third-party prefix route preserved across observer reload', path: 'notes-reload-prefix/delete', method: 'POST', body: '{}' },
        { name: 'third-party prefix route added after observer reload', path: 'post-reload-prefix/write', method: 'POST', body: '{}' },
      ].map(row => ({
        name: `Remote blocks ${row.name}`,
        async run() {
          status = { mode: 'remote', connected: true, connectedTargetDeviceId: 'host-1', backend: 'harness', remoteFeatures: { pluginRoute: true } }
          localCalls.length = 0
          forwardedCalls.length = 0
          expect((await wrapped(row.path, { method: row.method, ...(row.body ? { body: row.body } : {}) })).status).toBe(403)
          expect(localCalls).toEqual([])
          expect(forwardedCalls).toEqual([])

          status = { mode: 'local' }
          expect((await wrapped(row.path, { method: row.method, ...(row.body ? { body: row.body } : {}) })).status).toBe(200)
          expect(localCalls).toHaveLength(1)
        },
      })))

      // P2: Forwardable /api route with .svg extension and exact route across observer reload must forward to Remote Host, never fall back locally.
      status = { mode: 'remote', connected: true, connectedTargetDeviceId: 'host-1', backend: 'harness', remoteFeatures: { pluginRoute: true } }
      for (const row of [
        { path: 'api/notes/preview.svg', endpoint: 'fetch GET /api/notes/preview.svg' },
        { path: 'notes/after-reload', endpoint: 'web GET /notes/after-reload' },
      ]) {
        localCalls.length = 0
        forwardedCalls.length = 0
        const response = await wrapped(row.path, { method: 'GET' })
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ source: 'remote' })
        expect(localCalls).toEqual([])
        expect(forwardedCalls).toEqual([{ route: 'plugin.http', targetDeviceId: 'host-1', body: { packageName, endpoint: row.endpoint } }])
      }

      // P2: Built-in routes registered before observer or kept across observer reload stay unaffected in Remote mode.
      await runScenarios([
        { name: 'pre-observer built-in root /', path: './', method: 'GET', zeroControl: true },
        { name: 'pre-observer built-in /connect', path: 'connect', method: 'POST', body: '{}', zeroControl: true },
        { name: 'non-/api static .png asset', path: 'notes/icon.png', method: 'GET', zeroControl: true },
        { name: 'built-in Typert RPC under pre-observer /api prefix', path: 'api/session/list', method: 'POST', body: '{}', zeroControl: false },
        { name: 'pre-observer built-in connection.rpc.handle channel', path: 'dsh-internal/ping', method: 'POST', body: '{}', zeroControl: false },
        { name: 'pre-observer built-in Fetch uploadFileBinary', path: 'api/session/uploadFileBinary?sessionId=s1', method: 'POST', body: '{}', zeroControl: false },
        { name: 'built-in exact route across observer reload', path: 'builtin/after-reload', method: 'GET', zeroControl: false },
        { name: 'built-in prefix route across observer reload', path: 'builtin-reload-prefix/info', method: 'GET', zeroControl: false },
      ].map(row => ({
        name: `Remote keeps ${row.name} unaffected`,
        async run() {
          localCalls.length = 0
          forwardedCalls.length = 0
          controlCalls.length = 0
          expect((await wrapped(row.path, { method: row.method, ...(row.body ? { body: row.body } : {}) })).status).toBe(200)
          expect(forwardedCalls).toEqual([])
          expect(localCalls).toHaveLength(1)
          if (row.zeroControl) expect(controlCalls).toEqual([])
        },
      })))
    } finally {
      await ctx.fiber.dispose()
    }

    // P3: knownRoutes saturation stays fail-closed for unloaded plugin routes without blocking confirmed built-in APIs or Local mode.
    let loaded = true
    let mode: 'remote' | 'local' = 'remote'
    const satLocal: string[] = []
    const satOriginal = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), 'https://client.test/')
      if (url.pathname.startsWith('/ds-harness-remote/') && typeof init?.body === 'string') {
        const parsed = JSON.parse(init.body) as { rpcId?: string; method?: string; payload?: { key?: string } }
        if (parsed.method === 'plugin.route.resolve') {
          const key = String(parsed.payload?.key ?? '')
          if (key === 'fetch POST /api/session/list' || key === 'fetch POST /api/session/uploadFileBinary' || key === 'web GET /builtin/after-reload') {
            return Response.json({ type: 'server-response', rpcId: parsed.rpcId, result: { ok: true, value: { kind: 'builtin' } } })
          }
          const owned = loaded && key.startsWith('fetch POST /api/notes/delete-')
          return Response.json({ type: 'server-response', rpcId: parsed.rpcId, result: { ok: true, value: owned ? '' : null } })
        }
        if (parsed.method === 'status') {
          return Response.json({
            type: 'server-response', rpcId: parsed.rpcId,
            result: { ok: true, value: mode === 'local' ? { mode: 'local' } : { mode: 'remote', connected: true, connectedTargetDeviceId: 'host-1', backend: 'harness', remoteFeatures: { pluginRoute: true } } },
          })
        }
      }
      satLocal.push(url.pathname)
      return Response.json({ source: 'local' })
    })
    const satWrapped = createPluginRouteFetch(satOriginal, 'https://client.test/')
    // Before saturation: unrelated route in the same namespace is not falsely blocked by coarse scope collapsing.
    expect((await satWrapped('api/notes/delete-0', { method: 'POST', body: '{}' })).status).toBe(403)
    expect((await satWrapped('api/notes/other', { method: 'POST', body: '{}' })).status).toBe(200)
    expect(satLocal).toEqual(['/api/notes/other'])
    satLocal.length = 0

    // Fill the 512 exact-route cache, then record a 513th route to trigger saturation.
    for (let i = 1; i < 513; i++) {
      expect((await satWrapped(`api/notes/delete-${i}`, { method: 'POST', body: '{}' })).status).toBe(403)
    }
    expect(satLocal).toEqual([])
    // Simulate plugin unload (resolve now returns null for unloaded plugin routes).
    loaded = false
    // 513th route stays fail-closed (403) in Remote mode after saturation.
    expect((await satWrapped('api/notes/delete-512', { method: 'POST', body: '{}' })).status).toBe(403)
    expect(satLocal).toEqual([])
    // Confirmed built-in APIs stay unaffected (200) even when knownRoutes is saturated.
    for (const builtin of [
      { path: 'api/session/list', method: 'POST', body: '{}' },
      { path: 'api/session/uploadFileBinary', method: 'POST', body: '{}' },
      { path: 'builtin/after-reload', method: 'GET' },
      { path: 'assets/app.js', method: 'GET' },
    ]) {
      satLocal.length = 0
      expect((await satWrapped(builtin.path, { method: builtin.method, ...(builtin.body ? { body: builtin.body } : {}) })).status).toBe(200)
      expect(satLocal).toEqual(['/' + builtin.path])
    }
    // Local mode still allows the 513th route locally.
    mode = 'local'
    satLocal.length = 0
    expect((await satWrapped('api/notes/delete-512', { method: 'POST', body: '{}' })).status).toBe(200)
    expect(satLocal).toEqual(['/api/notes/delete-512'])
  })

  it('requires explicit Host grant and supports live revocation for Timeline edit across load orders (#1167)', async () => {
    const ctx = new Context()
    const entries = new Map<string, { options: { name: string; disabled: boolean } }>()
    const fiberEntries = new WeakMap<object, string>()
    const locate = (fiber: unknown): string | undefined => {
      const seen = new Set<object>()
      let current = fiber as { parent?: { fiber?: unknown } } | undefined
      while (current && !seen.has(current)) {
        seen.add(current)
        const id = fiberEntries.get(current)
        if (id) return id
        current = current.parent?.fiber as typeof current
      }
      return undefined
    }
    ctx.provide('loader', {
      locate,
      resolve: (id: string) => {
        const entry = entries.get(id)
        if (!entry) throw new Error('missing')
        return entry
      },
    })
    new ConnectionAuthentication(ctx)
    const connection = new HostConnectionService(ctx, [])
    const server = new TestWebServer(ctx)

    const timelineOptions = { name: TIMELINE_PACKAGE, disabled: false }
    entries.set('timeline', { options: timelineOptions })
    let responseValue: unknown = { saved: true }
    const receivedPeers: unknown[] = []
    const timelineHandler = vi.fn(async (rpcEndpoint: string, payload: unknown, _signal: AbortSignal, peer: unknown) => {
      receivedPeers.push(peer)
      return { ok: true as const, value: { endpoint: rpcEndpoint, payload, ...(responseValue as object) } }
    })

    // Register Timeline BEFORE observeWebRoutes() to mirror built-in optional bundle load order.
    const timelineFiber = ctx.plugin((c: Context) => {
      fiberEntries.set(c.fiber, 'timeline')
      c.effect(() => c.get('connection')!.rpc.handle('/timeline', timelineHandler), 'timeline-mount')
    })
    const controlDir = await mkdtemp(join(tmpdir(), 'dsh-plugin-http-timeline-'))

    try {
      await timelineFiber.await()
      // Observe routes AFTER Timeline mounted, and simulate a hot reload of the observer.
      await observeWebRoutes(ctx)
      const reloadFiber = ctx.plugin(async (c: Context) => { await observeWebRoutes(c) })
      await reloadFiber.await()
      await reloadFiber.dispose()

      const catalog = new RemoteRpcCatalog(ctx)
      expect(catalog.list()).toEqual([{ packageName: TIMELINE_PACKAGE, endpoints: [TIMELINE_EDIT_ENDPOINT] }])
      expect(catalog.resolveHttp(TIMELINE_EDIT_ENDPOINT)).toEqual({ kind: 'forwardable', packageName: TIMELINE_PACKAGE })

      // Verify grant schema boundary: only @deepseek-ai/dsh-timeline may hold web POST /timeline/edit,
      // while existing third-party snapshots with unrelated /timeline/* paths remain intact on upgrade.
      expect(storedRemoteRpcPlugins([{ packageName: TIMELINE_PACKAGE, endpoints: [TIMELINE_EDIT_ENDPOINT] }]))
        .toEqual([{ packageName: TIMELINE_PACKAGE, endpoints: [TIMELINE_EDIT_ENDPOINT] }])
      const legacyThirdPartyGrants = [
        { packageName: 'sample-timeline-viewer', endpoints: ['web GET /timeline/export', 'fetch POST /api/timeline/items'] },
        { packageName, endpoints: [endpoint] },
      ]
      expect(storedRemoteRpcPlugins(legacyThirdPartyGrants)).toEqual(legacyThirdPartyGrants)
      for (const rejected of [
        [{ packageName: TIMELINE_PACKAGE, endpoints: ['timeline/edit'] }],
        [{ packageName: TIMELINE_PACKAGE, endpoints: ['stream timeline/edit'] }],
        [{ packageName: TIMELINE_PACKAGE, endpoints: ['web GET /timeline/state'] }],
        [{ packageName: TIMELINE_PACKAGE, endpoints: ['web POST /timeline/delete'] }],
        [{ packageName: '@deepseek-ai/dsh-other', endpoints: [TIMELINE_EDIT_ENDPOINT] }],
        [{ packageName: 'dsh-timeline', endpoints: [TIMELINE_EDIT_ENDPOINT] }],
        [{ packageName: 'sample-notes', endpoints: [TIMELINE_EDIT_ENDPOINT] }],
      ]) {
        expect(storedRemoteRpcPlugins(rejected)).toEqual([])
      }

      let policy = new RemoteRpcPolicy([], [], catalog)
      const legacy = vi.fn()
      const bridge = new PluginRouteBridge(legacy, undefined, undefined, undefined, undefined,
        (body, signal) => catalog.dispatch(body, connection.browserPeer,
          () => policy.allowsHttp(body.packageName, body.endpoint), signal))
      const requestBody = {
        type: 'client-request',
        rpcId: 'tl-1',
        method: 'edit',
        payload: { sessionId: 'sess-1', action: 'discuss', text: 'send to agent' },
      }
      const invoke = (pkg = TIMELINE_PACKAGE, ep = TIMELINE_EDIT_ENDPOINT) => bridge.call({
        route: 'plugin.http',
        body: { packageName: pkg, endpoint: ep, payload: requestBody },
      })
      const denied = { code: 'METHOD_NOT_ALLOWED' }

      // 1. Default-off: unauthorized call is rejected before reaching the Timeline handler.
      expect(policy.allowsHttp(TIMELINE_PACKAGE, TIMELINE_EDIT_ENDPOINT)).toBe(false)
      await expect(invoke()).rejects.toMatchObject(denied)
      expect(timelineHandler).not.toHaveBeenCalled()

      // 2. Explicit Host grant via PluginControlRuntime settings toggle enables the live bridge.
      let persistedConfig: Config = { role: 'host' }
      let controlHandler!: (endpoint: string, payload: unknown, signal: AbortSignal) => Promise<{ ok: boolean; value?: unknown }>
      const controlRuntime = new PluginControlRuntime(
        resolveConfig(persistedConfig),
        controlDir,
        {
          get: () => persistedConfig,
          replace: async next => { persistedConfig = next },
        },
        undefined,
        {
          remoteRpcPlugins: () => catalog.list(),
          setRemoteRpcAllowlist: (endpoints: readonly string[], grants: RemoteRpcPlugin[] = [], dsBotEnabled?: boolean, agentShareEnabled?: boolean) => {
            policy = new RemoteRpcPolicy(endpoints, grants, catalog, dsBotEnabled, agentShareEnabled)
          },
        } as unknown as HostAuthorizationControl,
      )
      controlRuntime.register({
        rpc: {
          handle: (_channel, next) => {
            controlHandler = next
            return async () => undefined
          },
        },
      })
      const toggleTimeline = (enabled: boolean, endpoints: string[] = [TIMELINE_EDIT_ENDPOINT]) => controlHandler(
        'settings.remoteRpcPlugin.set',
        { packageName: TIMELINE_PACKAGE, enabled, endpoints },
        new AbortController().signal,
      )
      const grantResponse = await toggleTimeline(true)
      expect(grantResponse.ok).toBe(true)
      expect(persistedConfig.remoteRpcPluginGrants).toEqual([{ packageName: TIMELINE_PACKAGE, endpoints: [TIMELINE_EDIT_ENDPOINT] }])

      const okResult = await invoke()
      expect(okResult).toEqual({
        status: 200,
        json: {
          type: 'server-response',
          rpcId: 'tl-1',
          result: { ok: true, value: { endpoint: 'edit', payload: requestBody.payload, saved: true } },
        },
      })
      expect(receivedPeers).toEqual([connection.browserPeer])
      expect(legacy).not.toHaveBeenCalled()

      // Non-owner peer is always rejected even when granted.
      await expect(catalog.dispatch(
        { packageName: TIMELINE_PACKAGE, endpoint: TIMELINE_EDIT_ENDPOINT, payload: requestBody },
        { principal: { kind: 'guest' }, signal: new AbortController().signal },
        () => policy.allowsHttp(TIMELINE_PACKAGE, TIMELINE_EDIT_ENDPOINT),
        new AbortController().signal,
      )).rejects.toMatchObject(denied)

      // Oversized response is rejected with RESPONSE_TOO_LARGE.
      responseValue = { blob: 'x'.repeat(MAX_SECURE_MESSAGE_BYTES + 1024) }
      await expect(invoke()).rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE' })
      responseValue = { saved: true }

      // Disabling or shadowing the Timeline route fails closed even while granted.
      timelineOptions.disabled = true
      await expect(invoke()).rejects.toMatchObject(denied)
      timelineOptions.disabled = false

      const shadowDispose = server.register({ kind: 'exact', path: '/timeline/edit', methods: ['POST'], handler() {} })
      await expect(invoke()).rejects.toMatchObject(denied)
      shadowDispose()

      // 3. Explicit Host revocation via PluginControlRuntime immediately blocks subsequent calls.
      const revokeResponse = await toggleTimeline(false)
      expect(revokeResponse.ok).toBe(true)
      expect(persistedConfig.remoteRpcPluginGrants).toEqual([])
      expect(policy.allowsHttp(TIMELINE_PACKAGE, TIMELINE_EDIT_ENDPOINT)).toBe(false)
      await expect(invoke()).rejects.toMatchObject(denied)

      // 4. Client fetch interceptor: forwards in Remote mode (never falls back locally when denied/disconnected), keeps Local mode local.
      let clientMode: 'remote' | 'local' = 'remote'
      const localCalls: string[] = []
      const remoteCalls: unknown[] = []
      const original = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input), 'https://client.test/')
        if (url.pathname.startsWith('/ds-harness-remote/') && typeof init?.body === 'string') {
          const parsed = JSON.parse(init.body) as { rpcId?: string; method?: string; payload?: Record<string, unknown> }
          if (parsed.method === 'plugin.route.resolve') {
            const resolved = catalog.resolveHttp(String(parsed.payload?.key ?? ''))
            const value = resolved.kind === 'none' ? null
              : resolved.kind === 'builtin' ? { kind: 'builtin' }
                : resolved.kind === 'forwardable' ? resolved.packageName : ''
            return Response.json({ type: 'server-response', rpcId: parsed.rpcId, result: { ok: true, value } })
          }
          if (parsed.method === 'status') {
            return Response.json({
              type: 'server-response',
              rpcId: parsed.rpcId,
              result: {
                ok: true,
                value: clientMode === 'local'
                  ? { mode: 'local' }
                  : { mode: 'remote', connected: true, connectedTargetDeviceId: 'host-1', backend: 'harness', remoteFeatures: { pluginRoute: true } },
              },
            })
          }
          if (parsed.method === 'plugin.route') {
            remoteCalls.push(parsed.payload)
            try {
              const forwarded = await bridge.call({ route: 'plugin.http', body: parsed.payload?.body })
              return Response.json({ type: 'server-response', rpcId: parsed.rpcId, result: { ok: true, value: forwarded } })
            } catch (error) {
              const code = (error as { code?: string }).code ?? 'METHOD_NOT_ALLOWED'
              return Response.json({
                type: 'server-response',
                rpcId: parsed.rpcId,
                result: { ok: false, error: { code, message: 'denied', details: { remoteCode: code } } },
              })
            }
          }
        }
        localCalls.push(url.pathname)
        return Response.json({ source: 'local' })
      })
      const wrapped = createPluginRouteFetch(original, 'https://client.test/')

      // Remote mode while Host revoked -> 403, never falls back to local Client DSH.
      const deniedClientRes = await wrapped('timeline/edit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(requestBody),
      })
      expect(deniedClientRes.status).toBe(403)
      expect(localCalls).toEqual([])
      expect(remoteCalls).toHaveLength(1)

      // Re-grant on Host -> Remote mode succeeds and returns Host response without touching local DSH.
      await toggleTimeline(true)
      const okClientRes = await wrapped('timeline/edit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(requestBody),
      })
      expect(okClientRes.status).toBe(200)
      expect(await okClientRes.json()).toMatchObject({
        type: 'server-response',
        rpcId: 'tl-1',
        result: { ok: true, value: { endpoint: 'edit', saved: true } },
      })
      expect(localCalls).toEqual([])

      // Local mode still executes directly against local DSH without forwarding.
      clientMode = 'local'
      const localRes = await wrapped('timeline/edit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(requestBody),
      })
      expect(localRes.status).toBe(200)
      expect(await localRes.json()).toEqual({ source: 'local' })
      expect(localCalls).toEqual(['/timeline/edit'])

      // Unloading Timeline removes it from catalog and rejects further calls; saved grant remains revocable.
      await timelineFiber.dispose()
      expect(catalog.list()).toEqual([])
      await expect(invoke()).rejects.toMatchObject(denied)
      const revokeAfterUnload = await toggleTimeline(false, [])
      expect(revokeAfterUnload.ok).toBe(true)
      expect(persistedConfig.remoteRpcPluginGrants).toEqual([])
    } finally {
      await ctx.fiber.dispose()
      await rm(controlDir, { recursive: true, force: true })
    }
  })
})
