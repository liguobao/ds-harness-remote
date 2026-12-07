import { afterEach, describe, expect, it, vi } from 'vitest'
import { CONTROL_FALLBACK_RPC_PREFIX, CONTROL_RPC_PREFIX } from '../src/control-route.js'

type RpcCall = (channel: string, endpoint: string, payload?: unknown) => Promise<unknown>

async function setupClientControl(rpcCall: RpcCall) {
  let loaded: { id: string; factory: (require: (id: string) => unknown) => { apply: (ctx: unknown) => void } } | undefined
  const windowMock: Record<string, unknown> = {
    __ModuleLoader__: {
      load: (entry: typeof loaded) => { loaded = entry },
    },
    location: { hostname: 'localhost', protocol: 'http:', origin: 'http://localhost:3000' },
    fetch: vi.fn(async () => new Response(null, { status: 204 })),
    sessionStorage: { getItem: () => null, removeItem: () => undefined },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }
  const documentMock = {
    baseURI: 'http://localhost:3000/',
    head: { append: vi.fn() },
    body: {},
    documentElement: {
      classList: { toggle: vi.fn(), remove: vi.fn() },
      hasAttribute: () => false,
      dataset: {},
    },
    createElement: () => ({ dataset: {}, textContent: '', remove: vi.fn() }),
    querySelector: () => null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }
  class FakeEventSource {
    onmessage: ((event: MessageEvent) => void) | null = null
    onerror: ((event: Event) => void) | null = null
    readyState = 1
    close(): void {}
  }
  class FakeMutationObserver {
    observe(): void {}
    disconnect(): void {}
  }

  vi.stubGlobal('window', windowMock)
  vi.stubGlobal('document', documentMock)
  vi.stubGlobal('EventSource', FakeEventSource)
  vi.stubGlobal('MutationObserver', FakeMutationObserver)

  vi.resetModules()
  await import('../src/client.js')
  expect(loaded).toBeDefined()

  const React = {
    Fragment: Symbol('Fragment'),
    createElement: () => null,
    useEffect: () => undefined,
    useCallback: <T>(cb: T) => cb,
    useMemo: <T>(fn: () => T) => fn(),
    useRef: <T>(initial: T) => ({ current: initial }),
    useState: <T>(initial: T | (() => T)) => [typeof initial === 'function' ? (initial as () => T)() : initial, () => undefined],
    useSyncExternalStore: () => undefined,
  }
  const clientModule = loaded!.factory((id: string) => {
    if (id === 'react') return React
    if (id === 'react-dom') return {}
    return {}
  })

  const call = vi.fn(rpcCall)
  const cleanups: Array<() => void> = []
  const registrations: Array<Record<string, unknown>> = []
  const inputTriggers = { registerSource: vi.fn(() => vi.fn()) }
  const ctx = {
    connection: { rpc: { call } },
    effect: (fn: () => (() => void)) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    inject: (services: string[], callback: (scope: unknown) => void) => {
      if (services.includes('inputTriggers')) {
        callback({
          effect: (fn: () => (() => void)) => {
            const cleanup = fn()
            if (typeof cleanup === 'function') cleanups.push(cleanup)
          },
          get: (name: string) => (name === 'inputTriggers' ? inputTriggers : undefined),
          inputTriggers,
        })
      }
    },
    get: () => undefined,
    workspaces: {
      list: { getSnapshot: () => ({ items: [] }), subscribe: () => () => undefined },
      connectWorkspace: vi.fn(),
    },
    sessions: {
      list: { getSnapshot: () => ({ ids: [], phase: 'ready' }), subscribe: () => () => undefined },
    },
    locale: {
      bind: () => (key: string) => key,
      getLocale: () => ({ active: 'zh' }),
      register: () => () => undefined,
    },
    slots: {
      inject: (_name: string, factory: () => unknown) => { factory() },
      register: (options: Record<string, unknown>) => {
        registrations.push(options)
        return () => undefined
      },
    },
  }

  clientModule.apply(ctx)
  const registration = registrations.find(options => options.id === 'ds-harness-remote-workspace')
  expect(registration).toBeDefined()
  const control = (registration!.inject as () => { control: <T>(endpoint: string, payload?: unknown) => Promise<T> })().control
  return {
    control,
    call,
    cleanup: () => {
      for (const fn of cleanups) fn()
    },
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
}

function successfulRead(endpoint: string): unknown {
  if (endpoint === 'settings.get') return { ok: true, value: { config: {} } }
  if (endpoint === 'status') return { ok: true, value: { mode: 'local' } }
  return { ok: true, value: [] }
}

describe('client control channel fallback', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it.each([404, 405])('switches a write request to the owned fallback prefix on HTTP %i and remembers it', async status => {
    const writeCalls: string[] = []
    const { control, cleanup } = await setupClientControl(async (channel, endpoint) => {
      if (endpoint !== 'mode.set') return successfulRead(endpoint)
      writeCalls.push(channel)
      if (channel === CONTROL_RPC_PREFIX) {
        throw new Error(`transport failure for ${CONTROL_RPC_PREFIX}/mode.set: HTTP ${status}`)
      }
      return { ok: true, value: { switched: true } }
    })

    try {
      await settle()
      writeCalls.length = 0

      await expect(control('mode.set', { mode: 'remote' })).resolves.toEqual({ switched: true })
      expect(writeCalls).toEqual([CONTROL_RPC_PREFIX, CONTROL_FALLBACK_RPC_PREFIX])

      writeCalls.length = 0
      await expect(control('mode.set', { mode: 'remote' })).resolves.toEqual({ switched: true })
      expect(writeCalls).toEqual([CONTROL_FALLBACK_RPC_PREFIX])
    } finally {
      cleanup()
    }
  }, 20_000)

  it.each([
    `transport failure for ${CONTROL_RPC_PREFIX}/mode.set: HTTP 500`,
    `transport failure for ${CONTROL_RPC_PREFIX}/mode.set: HTTP 503`,
    `transport failure for ${CONTROL_RPC_PREFIX}/mode.set: timeout`,
    'socket disconnected',
  ])('calls a write request once and rethrows an ordinary transport failure (%s)', async message => {
    const failure = new Error(message)
    const { control, call, cleanup } = await setupClientControl(async (_channel, endpoint) => {
      if (endpoint !== 'mode.set') return successfulRead(endpoint)
      throw failure
    })

    try {
      await settle()

      await expect(control('mode.set', { mode: 'remote' })).rejects.toBe(failure)
      const writeCalls = call.mock.calls.filter(entry => entry[1] === 'mode.set')
      expect(writeCalls).toEqual([[CONTROL_RPC_PREFIX, 'mode.set', { mode: 'remote' }]])
    } finally {
      cleanup()
    }
  }, 20_000)
})
