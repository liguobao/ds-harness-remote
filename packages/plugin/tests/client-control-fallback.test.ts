import { afterEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { CONTROL_FALLBACK_RPC_PREFIX, CONTROL_RPC_PREFIX } from '../src/control-route.js'

type ControlCall = (channel: string, endpoint: string, payload: unknown) => Promise<unknown>

interface ControlHarness {
  control: <T>(endpoint: string, payload?: unknown) => Promise<T>
  call: ReturnType<typeof vi.fn>
  cleanup(): void
}

const localStatus = { mode: 'local', available: true, connected: false }

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve()
  }
}

async function setupControlHarness(callResult: ControlCall): Promise<ControlHarness> {
  let loaded: { id: string; factory: (require: (id: string) => unknown) => Record<string, any> } | undefined
  const windowMock: Record<string, any> = {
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
    useCallback: <T>(callback: T) => callback,
    useMemo: <T>(factory: () => T) => factory(),
    useRef: <T>(initial: T) => ({ current: initial }),
    useState: <T>(initial: T | (() => T)) => [typeof initial === 'function' ? (initial as () => T)() : initial, () => undefined],
    useSyncExternalStore: () => undefined,
  }
  const clientModule = loaded!.factory((id: string) => {
    if (id === 'react') return React
    if (id === 'react-dom') return {}
    return {}
  })

  const call = vi.fn(callResult)
  const specs: Array<Record<string, any>> = []
  const cleanups: Array<() => void> = []
  const ctx = {
    connection: { rpc: { call } },
    effect: (factory: () => (() => void)) => {
      const cleanup = factory()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    inject: () => undefined,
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
      getLocale: () => ({ active: 'en' }),
      register: () => () => undefined,
    },
    slots: {
      inject: (_name: string, factory: () => unknown) => { factory() },
      register: (options: Record<string, any>) => { specs.push(options); return undefined },
    },
  }

  ;(clientModule.apply as (ctx: unknown) => void)(ctx)
  await flushMicrotasks()
  const control = specs.find(spec => typeof spec.inject === 'function')!.inject().control as ControlHarness['control']
  return {
    control,
    call,
    cleanup: () => {
      for (const fn of cleanups.splice(0)) fn()
    },
  }
}

describe('client control channel fallback', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('rethrows an ordinary transport failure from a write request without retrying the alternate prefix', async () => {
    await runScenarios(['HTTP 500', 'timeout', 'disconnect'].map(kind => ({
      name: kind,
      run: async () => {
        const failure = new Error(kind === 'HTTP 500'
          ? `transport failure for ${CONTROL_RPC_PREFIX}/mode.set: HTTP 500`
          : kind === 'timeout' ? 'control request timed out' : 'control connection closed')
        const harness = await setupControlHarness(async (_channel, endpoint) => {
          if (endpoint === 'status') return { ok: true, value: localStatus }
          throw failure
        })
        try {
          harness.call.mockClear()
          await expect(harness.control('mode.set', { mode: 'local' })).rejects.toBe(failure)
          expect(harness.call).toHaveBeenCalledTimes(1)
          expect(harness.call).toHaveBeenCalledWith(CONTROL_RPC_PREFIX, 'mode.set', { mode: 'local' })
        } finally {
          harness.cleanup()
        }
      },
    })))
  })

  it('switches to the alternate prefix only for missing-route responses and remembers it', async () => {
    await runScenarios([404, 405].map(status => ({
      name: `HTTP ${status}`,
      run: async () => {
        const harness = await setupControlHarness(async (channel, endpoint) => {
          if (endpoint === 'status') return { ok: true, value: localStatus }
          if (channel === CONTROL_RPC_PREFIX) {
            throw new Error(`transport failure for ${CONTROL_RPC_PREFIX}/${endpoint}: HTTP ${status}`)
          }
          return { ok: true, value: endpoint === 'mode.set' ? localStatus : [] }
        })
        try {
          harness.call.mockClear()
          await expect(harness.control('mode.set', { mode: 'local' })).resolves.toMatchObject({ mode: 'local' })
          expect(harness.call).toHaveBeenNthCalledWith(1, CONTROL_RPC_PREFIX, 'mode.set', { mode: 'local' })
          expect(harness.call).toHaveBeenNthCalledWith(2, CONTROL_FALLBACK_RPC_PREFIX, 'mode.set', { mode: 'local' })
          await expect(harness.control('devices')).resolves.toEqual([])
          expect(harness.call).toHaveBeenNthCalledWith(3, CONTROL_FALLBACK_RPC_PREFIX, 'devices', {})
          expect(harness.call).toHaveBeenCalledTimes(3)
        } finally {
          harness.cleanup()
        }
      },
    })))
  })
})
