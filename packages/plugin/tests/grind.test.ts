import { Context, Service } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { createGrindDispatcher, observeWebRoutes } from '../src/plugin-http.js'
import { PluginRouteBridge } from '../src/plugin-route-bridge.js'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'

interface Route {
  kind: 'prefix'
  path: string
  auth: 'required'
  handler: (req: NodeJS.ReadableStream & { url: string }, res: { setHeader(key: string, value: string): void; end(value: string | Buffer): void }) => Promise<void>
}
class Server extends Service {
  exact = new Map()
  prefixes = new Map<string, Route>()
  constructor(ctx: Context) { super(ctx, 'webServer') }
  register(route: Route) {
    this.prefixes.set(route.path, route)
    return () => { this.prefixes.delete(route.path) }
  }
}

it('binds uploads and model/course changes to a live authenticated Grind owner', async () => {
  const ctx = new Context()
  const options = { name: 'dsh-grind', disabled: false }
  ctx.provide('loader', { locate: () => 'entry', resolve: () => ({ options }) })
  new Server(ctx)
  observeWebRoutes(ctx)
  const received: Array<[string, Buffer]> = []
  const handler: Route['handler'] = async (req, res) => {
    const parts: Buffer[] = []
    for await (const bytes of req) parts.push(Buffer.from(bytes))
    received.push([req.url, Buffer.concat(parts)])
    if (req.url.endsWith('/voice/state')) {
      const voices = [{ id: 'v', name: 'sample', refAudio: 'private' }]
      return res.end(JSON.stringify({ ok: true, ready: true, gptsovits: { voices, version: 'v2', installDir: 'private' },
        openai: [{ id: 'e', name: 'service', voices, baseUrl: 'private', extra: { token: 'private' } }] }))
    }
    if (req.url.endsWith('/voice/speak')) {
      res.setHeader('content-type', 'audio/mpeg')
      return res.end(Buffer.from([1, 2, 3]))
    }
    if (req.url.startsWith('/diagnostic-tutor/share/')) {
      res.setHeader('content-type', 'application/octet-stream')
      return res.end('<html></html>')
    }
    res.end('{"ok":true}')
  }
  const fiber = ctx.plugin((c: Context) => {
    for (const group of ['book', 'study', 'course', 'voice', 'share']) {
      c.effect(() => (c.get('webServer') as unknown as Server).register({
        path: '/diagnostic-tutor/' + group, kind: 'prefix', auth: 'required', handler,
      }), group)
    }
  })
  try {
    await fiber.await()
    const client = () => {
      const dispatch = createGrindDispatcher(ctx, {})
      const bridge = new PluginRouteBridge((_route, body, signal) => dispatch(body, signal))
      return (operation: string, payload: unknown) => bridge.call({ route: 'grind', body: operation === 'voice/state' ? { method: 'GET', operation, query: {} } : { method: 'POST', operation, payload } })
    }
    const call = client()
    const part = Buffer.alloc(768 * 1024, 42)
    const first = { name: 'a & b.pdf', id: 'a'.repeat(32), offset: 0, size: part.length + 1, data: part.toString('base64') }
    const last = { ...first, offset: part.length, data: 'WA==' }
    const invalid = { code: 'INVALID_MESSAGE' }
    await expect(call('book/chunk', first)).resolves.toMatchObject({ json: { pending: true } })
    await expect(client()('book/chunk', last)).rejects.toMatchObject(invalid)
    await expect(call('book/chunk', { ...last, name: 'other.pdf' })).rejects.toMatchObject(invalid)
    await expect(call('book/chunk', { ...last, offset: 1 })).rejects.toMatchObject(invalid)
    expect(received).toHaveLength(0)
    await call('book/chunk', last)
    expect(received[0]?.[0]).toBe('/diagnostic-tutor/book/add?name=a+%26+b.pdf')
    expect(received[0]?.[1].equals(Buffer.concat([part, Buffer.from('X')]))).toBe(true)
    await expect(call('book/chunk', last)).rejects.toMatchObject(invalid)
    await call('book/chunk', { ...last, offset: 0, size: 1, sizes: [1] })
    expect(received[1]?.[0]).toContain('/book/photos?name=a+%26+b.pdf&sizes=1')
    await call('study/model', { own: { provider: 'test', model: 'm', answerEffort: 'low' } })
    await call('study/model', { own: null })
    await call('study/remove', { sessionId: 'fixture' })
    await call('study/restore', { sessionId: 'fixture' })
    await call('course/share', { sessionId: 'fixture' })
    expect(received.slice(2).map(([url]) => url)).toEqual(['study/model', 'study/model', 'study/remove', 'study/restore', 'course/share'].map(path => '/diagnostic-tutor/' + path))
    const voices = [{ id: 'v', name: 'sample' }]
    await expect(call('voice/state', undefined)).resolves.toEqual({ status: 200, json: { ok: true, ready: true,
      gptsovits: { version: 'v2', voices }, openai: [{ id: 'e', name: 'service', voices }] } })
    await expect(call('voice/speak', { text: 'test', voice: 'openai:e:v' })).resolves.toMatchObject({ json: { mime: 'audio/mpeg', audio: 'AQID' } })
    await expect(call('share/lesson', { key: 'test' })).resolves.toMatchObject({ json: { html: '<html></html>' } })
    options.disabled = true
    await expect(call('study/model', { own: null })).rejects.toMatchObject({ code: 'CAPABILITY_NOT_SUPPORTED' })
    expect(received).toHaveLength(10)
  } finally { await ctx.fiber.dispose() }
})

it('rejects paths, credentials and malformed upload envelopes before dispatch', async () => {
  const dispatch = vi.fn()
  const bridge = new PluginRouteBridge(dispatch)
  const part = { id: 'b'.repeat(32), offset: 0, name: 'a.pdf', size: 1, data: 'WA==' }
  await runScenarios([
    ['voice/config/gptsovits', { command: 'test' }],
    ['voice/speak', { text: 'test', voice: 'deepseek:tide', baseUrl: 'https://example.org' }],
    ['book/import', { path: '/tmp/file' }],
    ['book/chunk', { ...part, name: '../a.pdf' }],
    ['book/chunk', { ...part, size: 32 * 1024 * 1024 + 1 }],
    ['study/model', { own: { provider: 'p', model: 'm', apiKey: 'test' } }],
    ['study/remove', { sessionId: 's', permanent: true }],
  ].map(([operation, payload], i) => ({
    name: String(i), run: async () => {
      await expect(bridge.call({ route: 'grind', body: { method: 'POST', operation, payload } })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
    },
  })))
  expect(dispatch).not.toHaveBeenCalled()
})
