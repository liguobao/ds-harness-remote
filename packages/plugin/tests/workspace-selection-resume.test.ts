import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { pendingWorkspaceSelectionKey } from '../src/client/navigation.js'

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve()
}

async function resumeSelection(input: {
  hostSelection: Record<string, unknown>
  storedSelection: Record<string, unknown>
  backend?: string
  unavailableFirst?: boolean
  reloadCatalogs?: boolean
}): Promise<{ opened: string[]; connected: string[] }> {
  let loaded: { factory: (require: (id: string) => unknown) => { inject: string[]; apply: (ctx: unknown) => void } } | undefined
  const store = new Map<string, string>([
    [pendingWorkspaceSelectionKey, JSON.stringify(input.storedSelection)],
  ])
  const opened: string[] = []
  const connected: string[] = []
  vi.stubGlobal('window', {
    __ModuleLoader__: { load: (entry: typeof loaded) => { loaded = entry } },
    location: { hostname: 'localhost', protocol: 'http:', origin: 'http://localhost:3000' },
    fetch: vi.fn(async () => new Response(null, { status: 204 })),
    sessionStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value) },
      removeItem: (key: string) => { store.delete(key) },
    },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })
  vi.stubGlobal('document', {
    baseURI: 'http://localhost:3000/',
    head: { append: vi.fn() },
    body: {},
    documentElement: {
      classList: { toggle: vi.fn(), remove: vi.fn() },
      hasAttribute: () => false,
      dataset: {},
    },
    createElement: () => ({ dataset: {}, textContent: '', remove: vi.fn(), style: {} }),
    querySelector: () => null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    visibilityState: 'hidden',
    hasFocus: () => false,
  })
  const statusValue = {
    mode: 'remote',
    available: true,
    connected: true,
    hostAuthorizationAvailable: true,
    target: { deviceId: 'host-a', name: 'Host A' },
    ...(input.backend === undefined ? {} : { backend: input.backend }),
    workspaceSelection: input.hostSelection,
  }
  const streams: FakeEventSource[] = []
  class FakeEventSource {
    onmessage: ((event: { data: string }) => void) | null = null
    onerror = null
    readyState = 1
    constructor() {
      streams.push(this)
      queueMicrotask(() => {
        if (input.unavailableFirst) {
          this.onmessage?.({
            data: JSON.stringify({
              mode: 'local',
              available: false,
              controlUnavailable: true,
              connected: false,
              transport: 'Disconnected',
              hostAuthorizationAvailable: false,
            }),
          })
        }
        this.onmessage?.({ data: JSON.stringify(statusValue) })
      })
    }
    close(): void { this.readyState = 2 }
  }
  class FakeMutationObserver {
    observe(): void {}
    disconnect(): void {}
  }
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
  const registrations: string[] = []
  const services = {
    connection: {
      rpc: {
        call: vi.fn(async (_channel: string, endpoint: string) => {
          if (endpoint === 'status') {
            return { ok: true, value: statusValue }
          }
          if (endpoint === 'settings.get') {
            return { ok: true, value: { config: { remoteTools: { enabled: false } } } }
          }
          return { ok: true, value: {} }
        }),
      },
    },
    workspaces: {
      list: {
        getSnapshot: () => ({ items: [{ workspaceId: String(input.hostSelection.workspaceId) }], baselinesReady: true }),
        subscribe: () => () => undefined,
      },
      connectWorkspace: vi.fn(async (workspaceId: string) => {
        connected.push(workspaceId)
        return 'sess-default'
      }),
      openSession: (sessionId: string) => { opened.push(sessionId) },
    },
    sessions: {
      list: {
        getSnapshot: () => ({ ids: ['sess-default', 'sess-old', 'sess-target'], phase: 'ready' }),
        subscribe: () => () => undefined,
      },
    },
    locale: {
      bind: () => (key: string) => key,
      getLocale: () => ({ active: 'zh' }),
      register: () => () => undefined,
    },
    slots: {
      inject: (_key: string, register: () => void) => register(),
      register: (options: { name: string }) => { registrations.push(options.name) },
    },
  }
  const ctx = new Context()
  ctx.provide('connection', services.connection)
  ctx.provide('locale', services.locale)
  ctx.provide('slots', services.slots)
  const provideCatalogs = () => {
    const dropSessions = ctx.provide('sessions', services.sessions)
    const dropWorkspaces = ctx.provide('workspaces', services.workspaces)
    return async () => { await Promise.all([dropSessions(), dropWorkspaces()]) }
  }
  if (!input.reloadCatalogs) provideCatalogs()
  const fiber = ctx.plugin(clientModule)
  try {
    await fiber.await()
    await flushMicrotasks()
    if (input.reloadCatalogs) {
      expect(registrations).toEqual(expect.arrayContaining(['sidebar.footer.action', 'conversation.session.header.utilities']))
      expect(streams).toHaveLength(1)
      expect(opened).toEqual([])
      const drop = provideCatalogs()
      await vi.waitFor(() => expect(opened).toEqual(['sess-target']))
      await drop()
      expect(streams[0]?.readyState).toBe(1)
      provideCatalogs()
      await flushMicrotasks()
      expect(streams).toHaveLength(1)
      expect(new Set(registrations).size).toBe(registrations.length)
    }
    await vi.waitFor(() => { expect(opened.length + connected.length).toBeGreaterThan(0) })
    return { opened, connected }
  } finally {
    await fiber.dispose()
  }
}

describe('workspace selection resume', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('opens the stored notification session after a cross-workspace reload', async () => {
    await runScenarios([
      {
        name: 'keeps the controls and status stream alive across late catalog registration and replacement',
        run: async () => {
          const result = await resumeSelection({
            hostSelection: { targetDeviceId: 'host-a', workspaceId: 'ws-2' },
            storedSelection: { targetDeviceId: 'host-a', workspaceId: 'ws-2', sessionId: 'sess-target' },
            reloadCatalogs: true,
          })
          expect(result.opened).toEqual(['sess-target'])
          expect(result.connected).toEqual([])
        },
      },
      {
        name: 'harness host selection without sessionId keeps the stored target session',
        run: async () => {
          const result = await resumeSelection({
            hostSelection: { targetDeviceId: 'host-a', workspaceId: 'ws-2' },
            storedSelection: { targetDeviceId: 'host-a', workspaceId: 'ws-2', sessionId: 'sess-target' },
          })
          expect(result.opened).toEqual(['sess-target'])
          expect(result.connected).toEqual([])
        },
      },
      {
        name: 'skips the controlUnavailable placeholder frame before resuming selection',
        run: async () => {
          const result = await resumeSelection({
            hostSelection: { targetDeviceId: 'host-a', workspaceId: 'ws-2' },
            storedSelection: { targetDeviceId: 'host-a', workspaceId: 'ws-2', sessionId: 'sess-target' },
            unavailableFirst: true,
          })
          expect(result.opened).toEqual(['sess-target'])
          expect(result.connected).toEqual([])
        },
      },
      {
        name: 'custom ACP preferred session yields to the stored notification session',
        run: async () => {
          const result = await resumeSelection({
            backend: 'acme',
            hostSelection: {
              targetDeviceId: 'host-a',
              workspaceId: 'acme:ws-2',
              backend: 'acme',
              sessionId: 'sess-old',
            },
            storedSelection: {
              targetDeviceId: 'host-a',
              workspaceId: 'acme:ws-2',
              backend: 'acme',
              sessionId: 'sess-target',
            },
          })
          expect(result.opened).toEqual(['sess-target'])
          expect(result.connected).toEqual([])
        },
      },
    ])
  })
})
