import { afterEach, describe, expect, it, vi } from 'vitest'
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
  agentScope?: string
  initialSessionIds?: string[]
  initialWorkspaceSessionIds?: string[]
  connectLoadsSessionIds?: string[]
}): Promise<{ opened: string[]; connected: string[] }> {
  let loaded: { factory: (require: (id: string) => unknown) => { apply: (ctx: unknown) => void } } | undefined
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
    ...(input.agentScope === undefined ? {} : { agentScope: input.agentScope }),
    ...(input.backend === undefined ? {} : { backend: input.backend }),
    workspaceSelection: input.hostSelection,
  }
  class FakeEventSource {
    onmessage: ((event: { data: string }) => void) | null = null
    onerror = null
    readyState = 1
    constructor() {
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
    close(): void {}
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
  const cleanups: Array<() => void> = []
  let currentSessionIds = input.initialSessionIds ?? ['sess-default', 'sess-old', 'sess-target']
  let currentWorkspaceSessionIds = input.initialWorkspaceSessionIds
  const ctx = {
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
    effect: (fn: () => (() => void) | void) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    inject: () => undefined,
    get: () => undefined,
    workspaces: {
      list: {
        getSnapshot: () => ({
          items: [{
            workspaceId: String(input.hostSelection.workspaceId),
            ...(currentWorkspaceSessionIds === undefined ? {} : { sessionIds: currentWorkspaceSessionIds }),
          }],
          baselinesReady: true,
        }),
        subscribe: () => () => undefined,
      },
      connectWorkspace: vi.fn(async (workspaceId: string) => {
        connected.push(workspaceId)
        if (input.connectLoadsSessionIds) {
          currentSessionIds = input.connectLoadsSessionIds
          currentWorkspaceSessionIds = input.connectLoadsSessionIds
        }
        return 'sess-default'
      }),
      openSession: (sessionId: string) => { opened.push(sessionId) },
    },
    sessions: {
      list: {
        getSnapshot: () => ({ ids: currentSessionIds, phase: 'ready' }),
        subscribe: () => () => undefined,
      },
    },
    locale: {
      bind: () => (key: string) => key,
      getLocale: () => ({ active: 'zh' }),
      register: () => () => undefined,
    },
    slots: {
      inject: () => undefined,
      register: () => undefined,
    },
  }
  clientModule.apply(ctx)
  try {
    await flushMicrotasks()
    await vi.waitFor(() => { expect(opened.length + connected.length).toBeGreaterThan(0) })
    return { opened, connected }
  } finally {
    for (const cleanup of cleanups) cleanup()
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
      {
        name: 'exact selection connects unlisted workspace and opens target instead of default session',
        run: async () => {
          const result = await resumeSelection({
            backend: 'claude',
            agentScope: 'login-scope',
            hostSelection: {
              targetDeviceId: 'host-a',
              workspaceId: 'claude:ws-2',
              backend: 'claude',
              sessionId: 'sess-target',
              exact: true,
            },
            storedSelection: {
              targetDeviceId: 'host-a',
              workspaceId: 'claude:ws-2',
              backend: 'claude',
              sessionId: 'sess-other',
            },
            initialSessionIds: ['sess-default'],
            initialWorkspaceSessionIds: ['sess-default'],
            connectLoadsSessionIds: ['sess-default', 'sess-target'],
          })
          expect(result.connected).toEqual(['claude:ws-2'])
          expect(result.opened).toEqual(['sess-target'])
        },
      },
    ])
  })
})
