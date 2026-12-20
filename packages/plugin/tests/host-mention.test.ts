import { afterEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { ControlRouteUnavailableError } from '../src/client/control-result.js'
import {
  createRemoteHostMentionSource,
  installRemoteHostMentionSource,
  type InputTriggerSourceLike,
} from '../src/client/host-mention.js'
import { createRemotePluginOptions } from '../src/client/settings.js'
import type {
  ClientReact,
  PluginSettingsView,
  RemoteDevice,
  RemoteStatus,
  RemoteToolsPreference,
} from '../src/client/types.js'
import type { StatusFeed } from '../src/status-stream.js'

function createRemoteToolsPreference(initial?: boolean): RemoteToolsPreference {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    read: () => value,
    subscribe: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    publish: enabled => {
      if (enabled === value) return
      value = enabled
      for (const listener of [...listeners]) listener()
    },
  }
}

function createFakeStatusFeed(initial?: RemoteStatus): {
  feed: StatusFeed<RemoteStatus>
  emit: (status: RemoteStatus) => void
  listenerCount: () => number
} {
  let current = initial
  const listeners = new Set<(status: RemoteStatus) => void>()
  return {
    feed: {
      getSnapshot: () => current,
      subscribe: listener => {
        listeners.add(listener)
        if (current !== undefined) listener(current)
        return () => { listeners.delete(listener) }
      },
      close: () => { listeners.clear() },
    },
    emit: status => {
      current = status
      for (const listener of [...listeners]) listener(status)
    },
    listenerCount: () => listeners.size,
  }
}

function stubDocumentEvents() {
  const addEventListener = vi.fn()
  const removeEventListener = vi.fn()
  vi.stubGlobal('document', {
    addEventListener,
    removeEventListener,
  })
  return { addEventListener, removeEventListener }
}

function createSettingsTestHarness() {
  const stateSlots: any[] = []
  let stateIndex = 0
  const prevDeps: any[][] = []
  let effectCleanups: Array<(() => void) | void> = []
  let effectIndex = 0

  const React: ClientReact = {
    Fragment: Symbol('Fragment'),
    createElement(type: any, props: any, ...children: any[]) {
      return { type, props: props || {}, children }
    },
    useEffect(effect: any, deps?: any[]) {
      const slot = effectIndex++
      const oldDeps = prevDeps[slot]
      const hasChanged = !oldDeps || !deps || deps.some((d, i) => !Object.is(d, oldDeps[i]))
      if (hasChanged) {
        if (typeof effectCleanups[slot] === 'function') effectCleanups[slot]!()
        prevDeps[slot] = deps || []
        effectCleanups[slot] = effect()
      }
    },
    useCallback: (cb: any) => cb,
    useMemo: (factory: any) => factory(),
    useRef(initial: any) {
      const slot = stateIndex++
      if (stateSlots[slot] === undefined) stateSlots[slot] = { current: initial }
      return stateSlots[slot]
    },
    useState(initial: any) {
      const slot = stateIndex++
      if (stateSlots[slot] === undefined) {
        stateSlots[slot] = typeof initial === 'function' ? initial() : initial
      }
      const setState = (val: any) => {
        stateSlots[slot] = typeof val === 'function' ? val(stateSlots[slot]) : val
      }
      return [stateSlots[slot], setState]
    },
    useSyncExternalStore: (_subscribe: any, getSnapshot: any) =>
      typeof getSnapshot === 'function' ? getSnapshot() : undefined,
  }

  return {
    React,
    resetRender: () => { stateIndex = 0; effectIndex = 0 },
    unmount: () => {
      for (const cleanup of effectCleanups) {
        if (typeof cleanup === 'function') cleanup()
      }
      effectCleanups = []
    },
  }
}

function findElement(node: any, predicate: (n: any) => boolean): any {
  if (!node || typeof node !== 'object') return null
  if (predicate(node)) return node
  const children = Array.isArray(node) ? node : node.children
  if (Array.isArray(children)) {
    for (const child of children) {
      const found = findElement(child, predicate)
      if (found) return found
    }
  }
  return null
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve()
  }
}

async function setupClientIntegrationRepro(
  rpcCall: (channel: string, endpoint: string, payload?: unknown) => Promise<unknown>,
): Promise<{
  registerSource: ReturnType<typeof vi.fn>
  cleanup: () => void
}> {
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
    constructor() {
      void Promise.resolve().then(() => {
        this.onmessage?.({
          data: JSON.stringify({ mode: 'local', available: true, hostAuthorizationAvailable: true }),
        } as MessageEvent)
      })
    }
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

  const cleanups: Array<() => void> = []
  const registerSource = vi.fn(() => vi.fn())
  const inputTriggers = { registerSource }
  const ctx = {
    connection: {
      rpc: {
        call: vi.fn(rpcCall),
      },
    },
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
      inject: () => undefined,
      register: () => undefined,
    },
  }

  clientModule.apply(ctx)
  return {
    registerSource,
    cleanup: () => {
      for (const fn of cleanups) fn()
    },
  }
}

describe('host mention integration repro', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('does not register the @ host source when remoteTools.enabled is false', async () => {
    const { registerSource, cleanup } = await setupClientIntegrationRepro(async (_channel, endpoint) => {
      if (endpoint === 'settings.get') {
        return { ok: true, value: { config: { remoteTools: { enabled: false } } } }
      }
      if (endpoint === 'status') {
        return { ok: true, value: { mode: 'local', available: true, hostAuthorizationAvailable: true } }
      }
      return { ok: true, value: [] }
    })

    try {
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(registerSource).not.toHaveBeenCalled()
    } finally {
      cleanup()
    }
  })

  it('retries after an initial settings.get HTTP 503 and keeps @ source unregistered when disabled', async () => {
    vi.useFakeTimers()
    let settingsAttempts = 0
    const { registerSource, cleanup } = await setupClientIntegrationRepro(async (_channel, endpoint) => {
      if (endpoint === 'settings.get') {
        settingsAttempts += 1
        if (settingsAttempts === 1) {
          throw new Error('transport failure for /ds-harness-remote/settings.get: HTTP 503')
        }
        return { ok: true, value: { config: { remoteTools: { enabled: false } } } }
      }
      if (endpoint === 'status') {
        return { ok: true, value: { mode: 'local', available: true, hostAuthorizationAvailable: true } }
      }
      return { ok: true, value: [] }
    })

    try {
      await flushMicrotasks(8)
      expect(settingsAttempts).toBe(1)
      expect(registerSource).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1_000)
      await flushMicrotasks(8)
      expect(settingsAttempts).toBe(2)
      expect(registerSource).not.toHaveBeenCalled()
    } finally {
      cleanup()
    }
  })
})

describe('installRemoteHostMentionSource', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('registers conditionally based on remoteTools.enabled and hides group header via showGroupTitle: false', async () => {
    await runScenarios([
      {
        name: 'disabled remoteTools skips registration and click listener',
        run: async () => {
          const doc = stubDocumentEvents()
          const unregister = vi.fn()
          const registerSource = vi.fn(() => unregister)
          const { feed } = createFakeStatusFeed({
            mode: 'local',
            available: true,
            hostAuthorizationAvailable: true,
            remoteToolsEnabled: false,
          })
          const remoteTools = createRemoteToolsPreference()
          const control = vi.fn(async (endpoint: string) => {
            throw new Error(`unexpected control endpoint: ${endpoint}`)
          })

          const dispose = installRemoteHostMentionSource({
            inputTriggers: { registerSource },
            control: control as any,
            statusFeed: feed,
            remoteTools,
            t: (key: string) => key,
            icon: 'icon',
          })

          await flushMicrotasks()
          expect(control).not.toHaveBeenCalled()
          expect(registerSource).not.toHaveBeenCalled()
          expect(doc.addEventListener).not.toHaveBeenCalled()
          expect(remoteTools.read()).toBe(false)
          dispose()
        },
      },
      {
        name: 'enabled or omitted remoteTools registers with showGroupTitle: false and section on candidates',
        run: async () => {
          for (const settingsResponse of [
            { config: { remoteTools: { enabled: true } } },
            { config: {} },
          ]) {
            vi.unstubAllGlobals()
            const doc = stubDocumentEvents()
            let registeredSource: InputTriggerSourceLike | undefined
            const unregister = vi.fn()
            const registerSource = vi.fn((source: InputTriggerSourceLike) => {
              registeredSource = source
              return unregister
            })
            const { feed } = createFakeStatusFeed({
              mode: 'local',
              available: true,
              hostAuthorizationAvailable: true,
            })
            const remoteTools = createRemoteToolsPreference()
            const devices: RemoteDevice[] = [
              { deviceId: 'host-1', name: 'Office Mac', platform: 'darwin', online: true },
              { deviceId: 'host-2', name: 'Office Mac', platform: 'linux', online: true },
              { deviceId: 'host-3', name: 'Offline PC', platform: 'win32', online: false },
            ]
            let currentDevices = devices
            let disabledExternally = false
            const control = vi.fn(async (endpoint: string) => {
              if (endpoint === 'settings.get') return disabledExternally ? { config: { remoteTools: { enabled: false } } } : settingsResponse
              if (endpoint === 'devices') return currentDevices
              return undefined
            })

            const dispose = installRemoteHostMentionSource({
              inputTriggers: { registerSource },
              control: control as any,
              statusFeed: feed,
              remoteTools,
              t: (key: string, params?: Record<string, string | number>) =>
                key === 'host' ? '主机' : `${key}:${JSON.stringify(params ?? {})}`,
              icon: 'HostIcon',
            })

            await flushMicrotasks()
            expect(registerSource).toHaveBeenCalledTimes(1)
            expect(doc.addEventListener).toHaveBeenCalledWith('click', expect.any(Function), true)
            expect(registeredSource).toMatchObject({
              trigger: '@',
              name: '主机',
              order: -20,
              showGroupTitle: false,
            })

            const allCandidates = await registeredSource!.candidates({}, { query: 'host-2' })
            expect(allCandidates).toHaveLength(1)
            expect(allCandidates[0]).toEqual({
              name: 'Office Mac',
              label: 'Office Mac',
              description: 'remoteHostMention:{"platform":"linux"}',
              icon: 'HostIcon',
              section: '主机',
              value: JSON.stringify({ deviceId: 'host-2', label: 'Office Mac', platform: 'linux' }),
            })
            expect(registeredSource!.onPick({ candidate: allCandidates[0]! })).toEqual({
              text: '@Office Mac (Remote hostId="host-2") ',
            })

            currentDevices = [{ deviceId: 'host-3', name: 'Offline PC', platform: 'win32', online: false }]
            expect(await registeredSource!.candidates({}, { query: '' })).toEqual([])
            expect(control.mock.calls.filter(([endpoint]) => endpoint === 'settings.get')).toHaveLength(3)

            disabledExternally = true
            expect(await registeredSource!.candidates({}, { query: '' })).toEqual([])
            expect(remoteTools.read()).toBe(false)
            expect(unregister).toHaveBeenCalledTimes(1)
            expect(control.mock.calls.filter(([endpoint]) => endpoint === 'devices')).toHaveLength(2)

            dispose()
            expect(unregister).toHaveBeenCalledTimes(1)
            expect(doc.removeEventListener).toHaveBeenCalledWith('click', expect.any(Function), true)
          }
        },
      },
      {
        name: 'legacy Host unsupported settings.get codes fall back to registering source with showGroupTitle: false',
        run: async () => {
          for (const code of ['METHOD_NOT_FOUND', 'METHOD_NOT_ALLOWED', 'FEATURE_NOT_SUPPORTED'] as const) {
            vi.unstubAllGlobals()
            stubDocumentEvents()
            let registeredSource: InputTriggerSourceLike | undefined
            const registerSource = vi.fn((source: InputTriggerSourceLike) => {
              registeredSource = source
              return vi.fn()
            })
            const { feed } = createFakeStatusFeed({
              mode: 'local',
              available: true,
              hostAuthorizationAvailable: true,
            })
            const remoteTools = createRemoteToolsPreference()
            const control = vi.fn(async (endpoint: string) => {
              if (endpoint === 'settings.get') throw Object.assign(new Error(`unsupported: ${code}`), { code })
              return []
            })

            const dispose = installRemoteHostMentionSource({
              inputTriggers: { registerSource },
              control: control as any,
              statusFeed: feed,
              remoteTools,
              t: (key: string) => key,
              icon: 'icon',
            })

            await flushMicrotasks()
            expect(registerSource).toHaveBeenCalledTimes(1)
            expect(registeredSource?.showGroupTitle).toBe(false)
            expect(remoteTools.read()).toBe(true)
            dispose()
          }
        },
      },
    ])
  })

  it('recovers cleanly from transient settings.get failures via statusFeed and bounded backoff timers', async () => {
    await runScenarios([
      {
        name: 'transient HTTP 503 and INTERNAL_ERROR stay pending and retry until disabled settings arrive',
        run: async () => {
          for (const transientError of [
            new Error('transport failure for /ds-harness-remote/settings.get: HTTP 503'),
            Object.assign(new Error('internal failure'), { code: 'INTERNAL_ERROR' }),
          ]) {
            vi.useFakeTimers()
            vi.unstubAllGlobals()
            stubDocumentEvents()
            const registerSource = vi.fn(() => vi.fn())
            const { feed, listenerCount } = createFakeStatusFeed({
              mode: 'local',
              available: true,
              hostAuthorizationAvailable: true,
            })
            const remoteTools = createRemoteToolsPreference()
            let attempts = 0
            const control = vi.fn(async (endpoint: string) => {
              if (endpoint !== 'settings.get') throw new Error(`unexpected endpoint: ${endpoint}`)
              attempts += 1
              if (attempts === 1) throw transientError
              return { config: { remoteTools: { enabled: false } } }
            })

            const dispose = installRemoteHostMentionSource({
              inputTriggers: { registerSource },
              control: control as any,
              statusFeed: feed,
              remoteTools,
              t: (key: string) => key,
              icon: 'icon',
              retryDelaysMs: [100, 200],
            })

            await flushMicrotasks()
            expect(attempts).toBe(1)
            expect(registerSource).not.toHaveBeenCalled()
            expect(remoteTools.read()).toBeUndefined()
            expect(listenerCount()).toBe(1)
            expect(vi.getTimerCount()).toBe(1)

            await vi.advanceTimersByTimeAsync(100)
            await flushMicrotasks()
            expect(attempts).toBe(2)
            expect(registerSource).not.toHaveBeenCalled()
            expect(remoteTools.read()).toBe(false)
            expect(listenerCount()).toBe(1)
            expect(vi.getTimerCount()).toBe(0)
            dispose()
            expect(listenerCount()).toBe(0)
            vi.useRealTimers()
          }
        },
      },
      {
        name: 'transient HTTP 503 retries and rechecks older Hosts on candidate lookup',
        run: async () => {
          vi.useFakeTimers()
          stubDocumentEvents()
          let registeredSource: InputTriggerSourceLike | undefined
          const registerSource = vi.fn((source: InputTriggerSourceLike) => {
            registeredSource = source
            return vi.fn()
          })
          const { feed, listenerCount } = createFakeStatusFeed({
            mode: 'local',
            available: true,
            hostAuthorizationAvailable: true,
          })
          const remoteTools = createRemoteToolsPreference()
          let settingsAttempts = 0
          const control = vi.fn(async (endpoint: string) => {
            if (endpoint === 'settings.get') {
              settingsAttempts += 1
              if (settingsAttempts === 1) {
                throw new Error('transport failure for /ds-harness-remote/settings.get: HTTP 503')
              }
              return { config: { remoteTools: { enabled: true } } }
            }
            if (endpoint === 'devices') {
              return [{ deviceId: 'host-1', name: 'Office Mac', platform: 'darwin', online: true }]
            }
            return []
          })

          const dispose = installRemoteHostMentionSource({
            inputTriggers: { registerSource },
            control: control as any,
            statusFeed: feed,
            remoteTools,
            t: (key: string) => key,
            icon: 'icon',
            retryDelaysMs: [100],
          })

          await flushMicrotasks()
          expect(registerSource).not.toHaveBeenCalled()
          expect(remoteTools.read()).toBeUndefined()

          await vi.advanceTimersByTimeAsync(100)
          await flushMicrotasks()
          expect(settingsAttempts).toBe(2)
          expect(registerSource).toHaveBeenCalledTimes(1)
          expect(remoteTools.read()).toBe(true)
          expect(listenerCount()).toBe(1)
          expect(vi.getTimerCount()).toBe(0)

          expect(await registeredSource!.candidates({}, { query: '' })).toHaveLength(1)
          expect(control.mock.calls.filter(([endpoint]) => endpoint === 'settings.get')).toHaveLength(3)
          expect(control.mock.calls.filter(([endpoint]) => endpoint === 'devices')).toHaveLength(1)
          dispose()
          expect(listenerCount()).toBe(0)
        },
      },
      {
        name: 'statusFeed recovery resolves disabled setting without registering and cleans up subscription',
        run: async () => {
          vi.useFakeTimers()
          stubDocumentEvents()
          const registerSource = vi.fn(() => vi.fn())
          const { feed, emit, listenerCount } = createFakeStatusFeed({
            mode: 'local',
            available: false,
            controlUnavailable: true,
            hostAuthorizationAvailable: false,
          })
          const remoteTools = createRemoteToolsPreference()
          let ready = false
          const control = vi.fn(async () => {
            if (!ready) throw new ControlRouteUnavailableError('unavailable')
            return { config: { remoteTools: { enabled: false } } }
          })

          const dispose = installRemoteHostMentionSource({
            inputTriggers: { registerSource },
            control: control as any,
            statusFeed: feed,
            remoteTools,
            t: (key: string) => key,
            icon: 'icon',
          })

          await flushMicrotasks()
          expect(registerSource).not.toHaveBeenCalled()
          expect(listenerCount()).toBe(1)
          expect(vi.getTimerCount()).toBe(0)
          expect(control).not.toHaveBeenCalled()

          ready = true
          emit({
            mode: 'local',
            available: true,
            controlUnavailable: false,
            hostAuthorizationAvailable: true,
          })
          await flushMicrotasks()

          expect(control).toHaveBeenCalledTimes(1)
          expect(registerSource).not.toHaveBeenCalled()
          expect(listenerCount()).toBe(1)
          expect(vi.getTimerCount()).toBe(0)
          dispose()
          expect(listenerCount()).toBe(0)
        },
      },
      {
        name: 'bounded timer backoff retries when statusFeed has non-unavailable snapshot and registers when ready',
        run: async () => {
          vi.useFakeTimers()
          stubDocumentEvents()
          const registerSource = vi.fn(() => vi.fn())
          const { feed, listenerCount } = createFakeStatusFeed({
            mode: 'local',
            available: true,
            controlUnavailable: false,
            hostAuthorizationAvailable: true,
          })
          const remoteTools = createRemoteToolsPreference()
          let attempts = 0
          const control = vi.fn(async () => {
            attempts += 1
            if (attempts < 3) throw new ControlRouteUnavailableError('unavailable')
            return { config: { remoteTools: { enabled: true } } }
          })

          const dispose = installRemoteHostMentionSource({
            inputTriggers: { registerSource },
            control: control as any,
            statusFeed: feed,
            remoteTools,
            t: (key: string) => key,
            icon: 'icon',
            retryDelaysMs: [100, 200],
          })

          await flushMicrotasks()
          // Initial synchronous replay from statusFeed.subscribe must not trigger a tight loop.
          expect(attempts).toBe(1)
          expect(registerSource).not.toHaveBeenCalled()

          await vi.advanceTimersByTimeAsync(100)
          await flushMicrotasks()
          expect(attempts).toBe(2)
          expect(registerSource).not.toHaveBeenCalled()

          await vi.advanceTimersByTimeAsync(200)
          await flushMicrotasks()
          expect(attempts).toBe(3)
          expect(registerSource).toHaveBeenCalledTimes(1)
          expect(listenerCount()).toBe(1)
          expect(vi.getTimerCount()).toBe(0)
          dispose()
          expect(listenerCount()).toBe(0)
        },
      },
      {
        name: 'dispose clears pending retry timers and statusFeed subscriptions',
        run: async () => {
          vi.useFakeTimers()
          stubDocumentEvents()
          const registerSource = vi.fn(() => vi.fn())
          const { feed, listenerCount } = createFakeStatusFeed({
            mode: 'local',
            available: true,
            hostAuthorizationAvailable: true,
          })
          const remoteTools = createRemoteToolsPreference()
          const control = vi.fn(async () => {
            throw new ControlRouteUnavailableError('unavailable')
          })

          const dispose = installRemoteHostMentionSource({
            inputTriggers: { registerSource },
            control: control as any,
            statusFeed: feed,
            remoteTools,
            t: (key: string) => key,
            icon: 'icon',
          })

          await flushMicrotasks()
          expect(listenerCount()).toBe(1)
          expect(vi.getTimerCount()).toBe(1)

          dispose()
          expect(listenerCount()).toBe(0)
          expect(vi.getTimerCount()).toBe(0)
        },
      },
    ])
  })

  it('toggles registration live via RemoteToolsPreference, self-heals in candidates(), respects abort, and skips HostC tunnel', async () => {
    await runScenarios([
      {
        name: 'preference publish toggles registration, click listener, and clears hostCache',
        run: async () => {
          const doc = stubDocumentEvents()
          const hostCache = new Map<string, RemoteDevice>()
          const unregister = vi.fn()
          let registered: InputTriggerSourceLike | undefined
          const registerSource = vi.fn((source: InputTriggerSourceLike) => {
            registered = source
            return unregister
          })
          const { feed } = createFakeStatusFeed()
          const remoteTools = createRemoteToolsPreference(true)
          const control = vi.fn(async (endpoint: string) => {
            if (endpoint === 'settings.get') return { config: { remoteTools: { enabled: true } } }
            if (endpoint === 'devices') return [{ deviceId: 'host-1', name: 'Office', platform: 'darwin', online: true }]
            return []
          })

          const dispose = installRemoteHostMentionSource({
            inputTriggers: { registerSource },
            control: control as any,
            statusFeed: feed,
            remoteTools,
            t: (key: string) => key,
            icon: 'icon',
            hostCache,
          })

          expect(registerSource).toHaveBeenCalledTimes(1)
          await registered!.candidates({}, { query: '' })
          expect(hostCache.size).toBe(1)

          remoteTools.publish(false)
          expect(unregister).toHaveBeenCalledTimes(1)
          expect(doc.removeEventListener).toHaveBeenCalledTimes(1)
          expect(hostCache.size).toBe(0)

          remoteTools.publish(true)
          expect(registerSource).toHaveBeenCalledTimes(2)
          expect(doc.addEventListener).toHaveBeenCalledTimes(2)
          dispose()
        },
      },
      {
        name: 'probes settings.get only while preference is unknown, caches unsupported legacy Hosts, and respects abort',
        run: async () => {
          stubDocumentEvents()
          const hostCache = new Map<string, RemoteDevice>()
          const remoteTools = createRemoteToolsPreference(true)
          const abortDuringDevices = new AbortController()
          let shouldAbortDevices = false
          let shouldDisableDuringDevices = false
          const control = vi.fn(async (endpoint: string) => {
            if (endpoint === 'settings.get') {
              return { config: { remoteTools: { enabled: true } } }
            }
            if (endpoint === 'devices') {
              if (shouldAbortDevices) abortDuringDevices.abort()
              if (shouldDisableDuringDevices) remoteTools.publish(false)
              return [{ deviceId: 'h1', name: 'Host', platform: 'linux', online: true }]
            }
            throw new Error(`unexpected control endpoint: ${endpoint}`)
          })

          let sourceFromInstall: InputTriggerSourceLike | undefined
          const captureRegister = vi.fn((source: InputTriggerSourceLike) => {
            sourceFromInstall = source
            return vi.fn()
          })

          const dispose = installRemoteHostMentionSource({
            inputTriggers: { registerSource: captureRegister },
            control: control as any,
            statusFeed: createFakeStatusFeed().feed,
            remoteTools,
            t: (key: string) => key,
            icon: 'icon',
            hostCache,
          })

          const preAborted = new AbortController()
          preAborted.abort()
          expect(await sourceFromInstall!.candidates({}, { query: '', signal: preAborted.signal })).toEqual([])
          expect(control).not.toHaveBeenCalled()

          const first = await sourceFromInstall!.candidates({}, { query: '' })
          expect(first).toHaveLength(1)
          expect(control.mock.calls.map(([endpoint]) => endpoint)).toEqual(['devices'])

          hostCache.clear()
          shouldAbortDevices = true
          expect(await sourceFromInstall!.candidates({}, { query: '', signal: abortDuringDevices.signal })).toEqual([])
          expect(hostCache.size).toBe(0)
          shouldAbortDevices = false

          shouldDisableDuringDevices = true
          expect(await sourceFromInstall!.candidates({}, { query: '' })).toEqual([])
          expect(hostCache.size).toBe(0)
          dispose()

          const disabledPref = createRemoteToolsPreference()
          const disabledListener = vi.fn()
          disabledPref.subscribe(disabledListener)
          const disabledControl = vi.fn(async (endpoint: string) => {
            if (endpoint === 'settings.get') return { config: { remoteTools: { enabled: false } } }
            throw new Error('devices must not be called when disabled')
          })
          const disabledStandalone = createRemoteHostMentionSource({
            control: disabledControl as any,
            remoteTools: disabledPref,
            t: (key: string) => key,
            icon: 'icon',
            hostCache: new Map(),
          })
          expect(await disabledStandalone.candidates({}, { query: '' })).toEqual([])
          expect(disabledPref.read()).toBe(false)
          expect(disabledListener).toHaveBeenCalledTimes(1)

          const enabledPref = createRemoteToolsPreference()
          const enabledControl = vi.fn(async (endpoint: string) => {
            if (endpoint === 'settings.get') return { config: { remoteTools: { enabled: true } } }
            if (endpoint === 'devices') return [{ deviceId: 'h2', name: 'Host2', platform: 'darwin', online: true }]
            return []
          })
          const enabledStandalone = createRemoteHostMentionSource({
            control: enabledControl as any,
            remoteTools: enabledPref,
            t: (key: string) => key,
            icon: 'icon',
            hostCache: new Map(),
          })
          expect(await enabledStandalone.candidates({}, { query: '' })).toHaveLength(1)
          expect(enabledPref.read()).toBe(true)
          expect(await enabledStandalone.candidates({}, { query: '' })).toHaveLength(1)
          expect(enabledControl.mock.calls.filter(([endpoint]) => endpoint === 'settings.get')).toHaveLength(1)
          expect(enabledControl.mock.calls.filter(([endpoint]) => endpoint === 'devices')).toHaveLength(2)

          const transientPref = createRemoteToolsPreference()
          let transientAttempt = 0
          const transientControl = vi.fn(async (endpoint: string) => {
            if (endpoint === 'settings.get') {
              transientAttempt += 1
              if (transientAttempt === 1) {
                throw new Error('transport failure for /ds-harness-remote/settings.get: HTTP 503')
              }
              return { config: { remoteTools: { enabled: false } } }
            }
            throw new Error(`devices must not be called on transient error or disabled: ${endpoint}`)
          })
          const transientStandalone = createRemoteHostMentionSource({
            control: transientControl as any,
            remoteTools: transientPref,
            t: (key: string) => key,
            icon: 'icon',
            hostCache: new Map(),
          })
          expect(await transientStandalone.candidates({}, { query: '' })).toEqual([])
          expect(transientPref.read()).toBeUndefined()
          expect(transientControl.mock.calls.filter(([endpoint]) => endpoint === 'settings.get')).toHaveLength(1)
          expect(transientControl.mock.calls.filter(([endpoint]) => endpoint === 'devices')).toHaveLength(0)

          expect(await transientStandalone.candidates({}, { query: '' })).toEqual([])
          expect(transientPref.read()).toBe(false)
          expect(transientControl.mock.calls.filter(([endpoint]) => endpoint === 'settings.get')).toHaveLength(2)
          expect(transientControl.mock.calls.filter(([endpoint]) => endpoint === 'devices')).toHaveLength(0)

          const legacyPref = createRemoteToolsPreference()
          const legacyControl = vi.fn(async (endpoint: string) => {
            if (endpoint === 'settings.get') {
              throw Object.assign(new Error('unknown method'), { code: 'METHOD_NOT_FOUND' })
            }
            if (endpoint === 'devices') {
              return [{ deviceId: 'h-legacy', name: 'Legacy Host', platform: 'linux', online: true }]
            }
            return []
          })
          const legacyStandalone = createRemoteHostMentionSource({
            control: legacyControl as any,
            remoteTools: legacyPref,
            t: (key: string) => key,
            icon: 'icon',
            hostCache: new Map(),
          })
          expect(await legacyStandalone.candidates({}, { query: '' })).toHaveLength(1)
          expect(legacyPref.read()).toBe(true)
          expect(await legacyStandalone.candidates({}, { query: '' })).toHaveLength(1)
          expect(legacyControl.mock.calls.filter(([endpoint]) => endpoint === 'settings.get')).toHaveLength(1)
          expect(legacyControl.mock.calls.filter(([endpoint]) => endpoint === 'devices')).toHaveLength(2)

          const inFlightAbort = new AbortController()
          const standalone = createRemoteHostMentionSource({
            control: vi.fn(async (endpoint: string) => {
              if (endpoint === 'settings.get') {
                inFlightAbort.abort()
                return { config: { remoteTools: { enabled: true } } }
              }
              throw new Error('devices must not be called after abort')
            }) as any,
            remoteTools: createRemoteToolsPreference(),
            t: (key: string) => key,
            icon: 'icon',
            hostCache: new Map(),
          })
          expect(await standalone.candidates({}, { query: '', signal: inFlightAbort.signal })).toEqual([])
        },
      },
      {
        name: 'HostC tunnel never probes settings, subscribes statusFeed, or registers source',
        run: () => {
          const doc = stubDocumentEvents()
          const registerSource = vi.fn(() => vi.fn())
          const { feed, listenerCount } = createFakeStatusFeed()
          const remoteTools = createRemoteToolsPreference()
          const control = vi.fn()

          const dispose = installRemoteHostMentionSource({
            inputTriggers: { registerSource },
            control: control as any,
            statusFeed: feed,
            remoteTools,
            t: (key: string) => key,
            icon: 'icon',
            isHostcTunnel: true,
          })

          expect(control).not.toHaveBeenCalled()
          expect(registerSource).not.toHaveBeenCalled()
          expect(listenerCount()).toBe(0)
          expect(doc.addEventListener).not.toHaveBeenCalled()
          dispose()
        },
      },
    ])
  })

  it('publishes remoteTools changes from RemotePluginOptions to RemoteToolsPreference', async () => {
    const { React, resetRender, unmount } = createSettingsTestHarness()
    vi.stubGlobal('window', {
      requestAnimationFrame: vi.fn(),
      cancelAnimationFrame: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })

    let remoteToolsEnabled = false
    const settingsView = (): PluginSettingsView => ({
      config: { logLevel: 'info', terminal: { enabled: true }, remoteTools: { enabled: remoteToolsEnabled } },
      deviceName: 'test-host',
      writable: true,
      applies: 'live',
      associations: {},
    })

    const control = vi.fn(async (endpoint: string, payload?: any) => {
      if (endpoint === 'settings.get') return settingsView()
      if (endpoint === 'status') return { mode: 'local', available: false, hostAuthorizationAvailable: true }
      if (endpoint === 'settings.development.set') {
        remoteToolsEnabled = Boolean(payload?.remoteToolsEnabled)
        return settingsView()
      }
      return {}
    })

    const remoteTools = createRemoteToolsPreference()
    const Component = createRemotePluginOptions(React) as any
    const props = {
      control,
      statusFeed: { subscribe: () => () => undefined, getSnapshot: () => undefined },
      t: (key: string) => key,
      view: 'page',
      sidebarEntry: { read: () => 'standard', subscribe: () => () => undefined, publish: () => undefined },
      remoteTools,
    }
    const render = () => { resetRender(); return Component(props) }

    render()
    await flushMicrotasks()
    const tree = render()
    expect(remoteTools.read()).toBe(false)

    const toggle = findElement(tree, n => n.type === 'input' && n.props?.role === 'switch' && n.props?.['aria-label'] === 'remoteTools')
    expect(toggle).not.toBeNull()
    toggle.props.onChange({ target: { checked: true } })
    await flushMicrotasks()
    expect(remoteTools.read()).toBe(true)

    unmount()
  })

  it('unmounts @ host source when remoteTools.enabled changes outside the current settings page', async () => {
    await runScenarios([
      {
        name: 'known preference skips settings.get in candidates() and statusFeed push unmounts source',
        run: async () => {
          const doc = stubDocumentEvents()
          const hostCache = new Map<string, RemoteDevice>()
          const unregister = vi.fn()
          let registeredSource: InputTriggerSourceLike | undefined
          const registerSource = vi.fn((source: InputTriggerSourceLike) => {
            registeredSource = source
            return unregister
          })
          const { feed, emit } = createFakeStatusFeed({
            mode: 'local',
            available: true,
            hostAuthorizationAvailable: true,
          })
          const remoteTools = createRemoteToolsPreference()
          const control = vi.fn(async (endpoint: string) => {
            if (endpoint === 'settings.get') return { config: { remoteTools: { enabled: true } } }
            if (endpoint === 'devices') return [{ deviceId: 'host-1', name: 'Office Mac', platform: 'darwin', online: true }]
            return []
          })

          const dispose = installRemoteHostMentionSource({
            inputTriggers: { registerSource },
            control: control as any,
            statusFeed: feed,
            remoteTools,
            t: (key: string) => key,
            icon: 'icon',
            hostCache,
          })

          await flushMicrotasks()
          expect(registerSource).toHaveBeenCalledTimes(1)
          expect(remoteTools.read()).toBe(true)
          expect(control.mock.calls.filter(([endpoint]) => endpoint === 'settings.get')).toHaveLength(1)

          emit({ mode: 'local', available: true, hostAuthorizationAvailable: true, remoteToolsEnabled: true })
          expect(await registeredSource!.candidates({}, { query: '' })).toHaveLength(1)
          expect(hostCache.size).toBe(1)
          expect(control.mock.calls.filter(([endpoint]) => endpoint === 'settings.get')).toHaveLength(1)

          emit({
            mode: 'local',
            available: true,
            hostAuthorizationAvailable: true,
            remoteToolsEnabled: false,
          })
          expect(remoteTools.read()).toBe(false)
          expect(unregister).toHaveBeenCalledTimes(1)
          expect(doc.removeEventListener).toHaveBeenCalledTimes(1)
          expect(hostCache.size).toBe(0)
          dispose()
        },
      },
      {
        name: 'statusFeed remoteToolsEnabled push unmounts and remounts immediately without overwriting local toggles on unchanged frames',
        run: async () => {
          const doc = stubDocumentEvents()
          const hostCache = new Map<string, RemoteDevice>()
          const unregister = vi.fn()
          let registeredSource: InputTriggerSourceLike | undefined
          const registerSource = vi.fn((source: InputTriggerSourceLike) => {
            registeredSource = source
            return unregister
          })
          const { feed, emit, listenerCount } = createFakeStatusFeed({
            mode: 'local',
            available: true,
            hostAuthorizationAvailable: true,
            remoteToolsEnabled: true,
          })
          const remoteTools = createRemoteToolsPreference()
          const control = vi.fn(async (endpoint: string) => {
            if (endpoint === 'devices') return [{ deviceId: 'host-1', name: 'Office Mac', platform: 'darwin', online: true }]
            throw new Error(`unexpected control endpoint: ${endpoint}`)
          })

          const dispose = installRemoteHostMentionSource({
            inputTriggers: { registerSource },
            control: control as any,
            statusFeed: feed,
            remoteTools,
            t: (key: string) => key,
            icon: 'icon',
            hostCache,
          })

          expect(registerSource).toHaveBeenCalledTimes(1)
          expect(remoteTools.read()).toBe(true)
          expect(listenerCount()).toBe(1)

          // Simulate populated cache before another client disables Remote Tools.
          hostCache.set('Office Mac', { deviceId: 'host-1', name: 'Office Mac', platform: 'darwin', online: true })
          emit({
            mode: 'local',
            available: true,
            hostAuthorizationAvailable: true,
            remoteToolsEnabled: false,
          })
          expect(remoteTools.read()).toBe(false)
          expect(unregister).toHaveBeenCalledTimes(1)
          expect(doc.removeEventListener).toHaveBeenCalledTimes(1)
          expect(hostCache.size).toBe(0)
          expect(registeredSource).toBeDefined()

          // External re-enable remounts immediately.
          emit({
            mode: 'local',
            available: true,
            hostAuthorizationAvailable: true,
            remoteToolsEnabled: true,
          })
          expect(remoteTools.read()).toBe(true)
          expect(registerSource).toHaveBeenCalledTimes(2)
          expect(doc.addEventListener).toHaveBeenCalledTimes(2)

          // Unchanged remoteToolsEnabled on an unrelated status frame must not clobber a newer local toggle.
          remoteTools.publish(false)
          expect(unregister).toHaveBeenCalledTimes(2)
          emit({
            mode: 'local',
            available: true,
            hostAuthorizationAvailable: true,
            remoteToolsEnabled: true,
          })
          expect(remoteTools.read()).toBe(false)
          expect(registerSource).toHaveBeenCalledTimes(2)

          dispose()
          expect(listenerCount()).toBe(0)
        },
      },
      {
        name: 'controlUnavailable recovery re-probes settings.get and unmounts when disabled externally',
        run: async () => {
          const doc = stubDocumentEvents()
          const hostCache = new Map<string, RemoteDevice>()
          const unregister = vi.fn()
          const registerSource = vi.fn(() => unregister)
          const { feed, emit } = createFakeStatusFeed({
            mode: 'local',
            available: true,
            hostAuthorizationAvailable: true,
          })
          const remoteTools = createRemoteToolsPreference()
          let externalEnabled = true
          const control = vi.fn(async (endpoint: string) => {
            if (endpoint === 'settings.get') return { config: { remoteTools: { enabled: externalEnabled } } }
            return []
          })

          const dispose = installRemoteHostMentionSource({
            inputTriggers: { registerSource },
            control: control as any,
            statusFeed: feed,
            remoteTools,
            t: (key: string) => key,
            icon: 'icon',
            hostCache,
          })

          await flushMicrotasks()
          expect(registerSource).toHaveBeenCalledTimes(1)
          hostCache.set('Office Mac', { deviceId: 'host-1', name: 'Office Mac', platform: 'darwin', online: true })

          emit({
            mode: 'local',
            available: false,
            controlUnavailable: true,
            hostAuthorizationAvailable: false,
          })
          externalEnabled = false
          emit({
            mode: 'local',
            available: true,
            controlUnavailable: false,
            hostAuthorizationAvailable: true,
          })

          await flushMicrotasks()
          expect(remoteTools.read()).toBe(false)
          expect(unregister).toHaveBeenCalledTimes(1)
          expect(doc.removeEventListener).toHaveBeenCalledTimes(1)
          expect(hostCache.size).toBe(0)
          dispose()
        },
      },
    ])
  })
})
