import { createServer } from 'node:http'
import { Context, Service } from '@deepseek-ai/cordis'
import { ConnectionAuthentication, HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import { describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { observeWebRoutes } from '../src/plugin-http.js'
import { TIMELINE_EDIT_ENDPOINT, TIMELINE_OWNER, TIMELINE_PACKAGE } from '../src/plugin-http-policy.js'
import { PluginRouteBridge } from '../src/plugin-route-bridge.js'
import { createPluginRouteFetch } from '../src/plugin-route-client.js'
import { RemoteRpcCatalog, RemoteRpcPolicy, storedRemoteRpcPlugins } from '../src/remote-rpc-plugins.js'

const packageName = 'sample-notes'
const endpoint = 'fetch POST /api/notes/list'
const web = 'web GET /notes/summary'

interface TestRoute {
  path: string
  kind: string
  resource?: () => Promise<Response>
  auth?: unknown
  handler?: unknown
  methods?: string[]
}

class TestWebServer extends Service {
  readonly exact = new Map<string, TestRoute>()
  readonly prefixes = new Map<string, TestRoute>()
  constructor(ctx: Context) { super(ctx, 'webServer') }
  register(route: TestRoute) {
    const table = route.kind === 'prefix' ? this.prefixes : this.exact
    table.set(route.path, route)
    return () => { table.delete(route.path) }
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
    observeWebRoutes(ctx)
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

  it('forwards only the fixed official Timeline edit channel to authenticated loopback', async () => {
    const ctx = new Context()
    const requests: Array<{ path: string; cookie?: string; body: unknown }> = []
    const listener = createServer((request, response) => {
      let raw = ''
      request.on('data', chunk => { raw += chunk })
      request.on('end', () => {
        const body: unknown = JSON.parse(raw)
        requests.push({ path: request.url!, cookie: request.headers.cookie, body })
        if (request.headers.cookie !== 'session=fixture') return response.writeHead(401).end()
        const envelope = body as { rpcId?: string; method?: string; payload?: unknown }
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          type: 'server-response',
          rpcId: envelope.rpcId,
          result: { ok: true, value: { method: envelope.method, payload: envelope.payload } },
        }))
      })
    })
    await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve))
    try {
      const address = listener.address()
      if (!address || typeof address === 'string') throw new Error('missing loopback port')
      const origin = 'http://127.0.0.1:' + address.port
      const server = new TestWebServer(ctx)
      Object.assign(server, { getOrigin: () => origin })
      const options = { name: TIMELINE_PACKAGE, disabled: false }
      ctx.provide('loader', { locate: () => 'timeline', resolve: () => ({ options }) })
      ctx.provide('connection', {
        authenticatedUrl: () => origin,
        authorizeIndex: (_: unknown, response: { writeHead(status: number, headers: object): void }) => {
          response.writeHead(303, { 'set-cookie': 'session=fixture' })
        },
        requestRejection: () => undefined,
      })
      observeWebRoutes(ctx)
      const handler = vi.fn()
      const fiber = ctx.plugin((c: Context) => {
        c.effect(() => (c.get('webServer') as unknown as TestWebServer).register({
          path: '/timeline', kind: 'prefix', auth: 'required', handler,
        }), 'timeline')
      })
      await fiber.await()
      const catalog = new RemoteRpcCatalog(ctx)
      const policy = new RemoteRpcPolicy([], [], catalog)
      const signal = new AbortController().signal
      const owner = { principal: { kind: 'owner' }, signal }
      const envelope = { type: 'client-request', rpcId: 'rpc-1', method: 'edit', payload: { action: 'send' } }
      const dispatch = (name = TIMELINE_OWNER, peer = owner) => catalog.dispatch(
        { packageName: name, endpoint: TIMELINE_EDIT_ENDPOINT, payload: envelope },
        peer,
        () => policy.allowsHttp(name, TIMELINE_EDIT_ENDPOINT),
        signal,
      )
      expect(catalog.list()).toEqual([])
      expect(catalog.http(TIMELINE_EDIT_ENDPOINT).get(TIMELINE_EDIT_ENDPOINT)).toBe(TIMELINE_OWNER)
      expect(catalog.http('web POST /timeline/other').size).toBe(0)
      expect(policy.allowsHttp(TIMELINE_OWNER, TIMELINE_EDIT_ENDPOINT)).toBe(true)
      expect(policy.allowsHttp(packageName, TIMELINE_EDIT_ENDPOINT)).toBe(false)
      expect(await dispatch()).toEqual({
        status: 200,
        json: { type: 'server-response', rpcId: 'rpc-1', result: { ok: true, value: { method: 'edit', payload: { action: 'send' } } } },
      })
      expect(requests).toEqual([{ path: '/timeline/edit', cookie: 'session=fixture', body: envelope }])
      await expect(dispatch(TIMELINE_OWNER, { principal: { kind: 'guest' }, signal }))
        .rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
      options.name = 'replacement'
      expect(policy.allowsHttp(TIMELINE_OWNER, TIMELINE_EDIT_ENDPOINT)).toBe(false)
      await expect(dispatch()).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
      options.name = TIMELINE_PACKAGE
      expect(policy.allowsHttp(TIMELINE_OWNER, TIMELINE_EDIT_ENDPOINT)).toBe(true)
      await fiber.dispose()
      expect(policy.allowsHttp(TIMELINE_OWNER, TIMELINE_EDIT_ENDPOINT)).toBe(false)
      expect(handler).not.toHaveBeenCalled()
    } finally {
      await ctx.fiber.dispose()
      listener.closeAllConnections()
      await new Promise<void>(resolve => listener.close(() => resolve()))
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
      observeWebRoutes(ctx)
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
})
