import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import NetInfo from '@react-native-community/netinfo'
import type { AppRoute } from '../src/lib/navigation'
import { strings as zhCN } from '../src/locales/i18n'
import type { RemoteDevice } from '../src/types'

const hookHarness = vi.hoisted(() => {
  let cursor = 0
  let refSlots: Array<{ current: unknown } | undefined> = []
  let stateSlots: Array<{ value: unknown; setter: (next: unknown) => void } | undefined> = []
  let memoSlots: Array<{ deps?: readonly unknown[]; value: unknown } | undefined> = []
  let effectSlots: Array<{ deps?: readonly unknown[]; cleanup?: () => void } | undefined> = []
  let pendingEffects: Array<{
    idx: number
    deps?: readonly unknown[]
    effect: () => void | (() => void)
    prevCleanup?: () => void
  }> = []
  let dirty = false

  const depsChanged = (prev?: readonly unknown[], next?: readonly unknown[]) =>
    prev === undefined
    || next === undefined
    || prev.length !== next.length
    || prev.some((dep, i) => !Object.is(dep, next[i]))

  const reset = () => {
    for (const slot of effectSlots) slot?.cleanup?.()
    cursor = 0
    refSlots = []
    stateSlots = []
    memoSlots = []
    effectSlots = []
    pendingEffects = []
    dirty = false
  }

  const runRender = <T,>(render: () => T): T => {
    cursor = 0
    dirty = false
    const result = render()
    const effects = pendingEffects.splice(0)
    for (const item of effects) {
      item.prevCleanup?.()
      const existing = effectSlots[item.idx]
      if (existing !== undefined) existing.cleanup = undefined
    }
    for (const item of effects) {
      const cleanup = item.effect()
      effectSlots[item.idx] = {
        deps: item.deps,
        cleanup: typeof cleanup === 'function' ? cleanup : undefined,
      }
    }
    return result
  }

  const flush = <T,>(render: () => T, maxPasses = 8): T => {
    let result = runRender(render)
    for (let pass = 0; pass < maxPasses && dirty; pass += 1) {
      result = runRender(render)
    }
    return result
  }

  return {
    reset,
    runRender,
    flush,
    useRef<T>(initial: T): { current: T } {
      const idx = cursor++
      if (refSlots[idx] === undefined) refSlots[idx] = { current: initial }
      return refSlots[idx] as { current: T }
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = cursor++
      if (stateSlots[idx] === undefined) {
        const value = typeof initial === 'function' ? (initial as () => T)() : initial
        const slot = {
          value,
          setter: (next: unknown) => {
            const resolved = typeof next === 'function'
              ? (next as (prev: T) => T)(slot.value as T)
              : (next as T)
            if (!Object.is(slot.value, resolved)) {
              slot.value = resolved
              dirty = true
            }
          },
        }
        stateSlots[idx] = slot
      }
      const slot = stateSlots[idx]!
      return [slot.value as T, slot.setter as (next: T | ((prev: T) => T)) => void]
    },
    useMemo<T>(factory: () => T, deps?: readonly unknown[]): T {
      const idx = cursor++
      const prev = memoSlots[idx]
      if (prev === undefined || depsChanged(prev.deps, deps)) {
        const value = factory()
        memoSlots[idx] = { deps, value }
        return value
      }
      return prev.value as T
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]): T {
      return hookHarness.useMemo(() => fn, deps)
    },
    useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void {
      const idx = cursor++
      const prev = effectSlots[idx]
      if (prev === undefined || depsChanged(prev.deps, deps)) {
        pendingEffects.push({ idx, deps, effect, prevCleanup: prev?.cleanup })
      }
    },
  }
})

const mocks = vi.hoisted(() => {
  const platform = { OS: 'android' }
  const appStateListeners = new Set<(state: string) => void>()
  const linkingListeners = new Set<(event: { url: string }) => void>()
  let netInfoListener: ((state: { type: string; isConnected: boolean | null }) => void) | undefined
  let initialUrl: string | null = null
  let locales: Array<{ languageTag: string }> = [{ languageTag: 'zh-CN' }, { languageTag: 'en-US' }]

  const storeSubscribers = new Set<() => void>()
  const appState: Record<string, unknown> = {
    bootPhase: 'ready',
    config: { baseUrl: 'https://relay.example.com', account: 'alice' },
    account: undefined,
    membershipLinkHiddenUntil: 0,
    reauthRequired: false,
    selectedDevice: undefined as RemoteDevice | undefined,
    lastConnectedDeviceId: undefined as string | undefined,
    connection: { phase: 'disconnected', retryable: true },
    error: undefined as string | undefined,
    pendingOAuthBaseUrl: 'https://relay.example.com',
    pendingOAuthLoginMethod: 'oauth',
    busyAction: 'oauth',
    bootstrap: vi.fn(async () => undefined),
    reconnect: vi.fn(async () => undefined),
    setOffline: vi.fn(),
    resumeConnection: vi.fn(async () => undefined),
    refreshAccountMembership: vi.fn(async () => undefined),
    syncSystemLocales: vi.fn(),
    completeOAuth: vi.fn(async () => true),
    clearError: vi.fn(() => { appState.error = undefined }),
  }

  const useAppStoreFn = Object.assign(
    <T,>(selector: (state: typeof appState) => T): T => selector(appState),
    {
      getState: () => appState,
      setState: vi.fn((partial: Record<string, unknown>) => {
        Object.assign(appState, partial)
      }),
      subscribe: vi.fn((listener: () => void) => {
        storeSubscribers.add(listener)
        return () => { storeSubscribers.delete(listener) }
      }),
    },
  )

  const browseMemoryState = {
    ready: true,
    autoConnectHost: true,
    resume: false,
    last: undefined as undefined | { scope: string; deviceId: string; sessionId: string },
    hostModes: {} as Record<string, 'agent' | 'bot'>,
  }
  const useBrowseMemoryFn = Object.assign(
    <T,>(selector: (state: typeof browseMemoryState) => T): T => selector(browseMemoryState),
    { getState: () => browseMemoryState },
  )

  const attentionState = {
    setInboxOpen: vi.fn(),
  }

  const botTeamState = {
    state: undefined as undefined | { bots: unknown[]; rooms: unknown[] },
    refreshLive: vi.fn(async () => undefined),
  }

  let shareListener: ((payload: unknown) => void) | undefined
  let sharePickListener: ((state: { phase: 'idle' | 'pick-device' | 'pick-session'; revision: number }) => void) | undefined
  let sharePickState: { phase: 'idle' | 'pick-device' | 'pick-session'; revision: number } = { phase: 'idle', revision: 0 }

  const recoveryInstances: Array<{ setActive: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn>
    setNetworkAvailable: ReturnType<typeof vi.fn>; reconnect: () => Promise<boolean> }> = []
  const getConnectionGeneration = vi.fn(() => 1)
  const stopConnectionRecovery = vi.fn(async () => undefined)
  const hideSplashAsync = vi.fn(async () => undefined)
  const hydrateBrowseMemory = vi.fn(async () => undefined)
  const startBrowseTracking = vi.fn(() => vi.fn())
  const startShareIntentListener = vi.fn(() => vi.fn())
  const cancelPendingInboundShare = vi.fn(() => {
    sharePickState = { phase: 'idle', revision: sharePickState.revision }
    sharePickListener?.(sharePickState)
  })
  const saveHostMode = vi.fn((scope: string, mode: 'agent' | 'bot') => {
    browseMemoryState.hostModes[scope] = mode
  })
  const beginInboundSharePick = vi.fn((phase: 'pick-device' | 'pick-session') => {
    sharePickState = { phase, revision: sharePickState.revision + 1 }
    sharePickListener?.(sharePickState)
  })
  const advanceInboundSharePickToSession = vi.fn(() => {
    sharePickState = { phase: 'pick-session', revision: sharePickState.revision + 1 }
    sharePickListener?.(sharePickState)
  })
  const subscribeInboundShare = vi.fn((listener: (payload: unknown) => void) => {
    shareListener = listener
    return () => { shareListener = undefined }
  })

  return {
    platform,
    appStateListeners,
    linkingListeners,
    getNetInfoListener: () => netInfoListener,
    setNetInfoListener: (fn: typeof netInfoListener) => { netInfoListener = fn },
    getInitialUrl: () => initialUrl,
    setInitialUrl: (url: string | null) => { initialUrl = url },
    getLocales: () => locales,
    setLocales: (next: Array<{ languageTag: string }>) => { locales = next },
    appState,
    useAppStoreFn,
    browseMemoryState,
    useBrowseMemoryFn,
    attentionState,
    botTeamState,
    getShareListener: () => shareListener,
    setShareListener: (fn: typeof shareListener) => { shareListener = fn },
    getSharePickListener: () => sharePickListener,
    setSharePickListener: (fn: typeof sharePickListener) => { sharePickListener = fn },
    getSharePickState: () => sharePickState,
    setSharePickState: (next: typeof sharePickState) => { sharePickState = next },
    recoveryInstances,
    getConnectionGeneration,
    stopConnectionRecovery,
    hideSplashAsync,
    hydrateBrowseMemory,
    startBrowseTracking,
    startShareIntentListener,
    cancelPendingInboundShare,
    saveHostMode,
    beginInboundSharePick,
    advanceInboundSharePickToSession,
    subscribeInboundShare,
  }
})

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useRef: <T,>(initial: T) => hookHarness.useRef(initial),
    useState: <T,>(initial: T | (() => T)) => hookHarness.useState(initial),
    useMemo: <T,>(factory: () => T, deps?: readonly unknown[]) => hookHarness.useMemo(factory, deps),
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]) => hookHarness.useCallback(fn, deps),
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => hookHarness.useEffect(effect, deps),
  }
})

vi.mock('react-native', () => ({
  Platform: mocks.platform,
  AppState: {
    addEventListener: vi.fn((_event: string, listener: (state: string) => void) => {
      mocks.appStateListeners.add(listener)
      return { remove: () => { mocks.appStateListeners.delete(listener) } }
    }),
  },
  Linking: {
    addEventListener: vi.fn((_event: string, listener: (event: { url: string }) => void) => {
      mocks.linkingListeners.add(listener)
      return { remove: () => { mocks.linkingListeners.delete(listener) } }
    }),
    getInitialURL: vi.fn(async () => mocks.getInitialUrl()),
  },
}))

vi.mock('@react-native-community/netinfo', () => ({
  default: {
    refresh: vi.fn(async () => mocks.getNetInfoListener()?.({ type: 'wifi', isConnected: true })),
    addEventListener: vi.fn((listener: (state: { type: string; isConnected: boolean | null }) => void) => {
      mocks.setNetInfoListener(listener)
      return () => { mocks.setNetInfoListener(undefined) }
    }),
  },
}))

vi.mock('expo-localization', () => ({
  useLocales: () => mocks.getLocales(),
}))

vi.mock('expo-splash-screen', () => ({
  hideAsync: mocks.hideSplashAsync,
}))

vi.mock('../src/services/app-update', () => ({
  useStartupUpdateCheck: vi.fn(),
}))

vi.mock('../src/services/browse-memory', () => ({
  hydrateBrowseMemory: mocks.hydrateBrowseMemory,
  browseScope: (input: { config?: { baseUrl?: string }; selectedDevice?: { deviceId: string } }) =>
    `${input.config?.baseUrl ?? 'none'}::${input.selectedDevice?.deviceId ?? 'none'}`,
  saveHostMode: mocks.saveHostMode,
  useBrowseMemory: mocks.useBrowseMemoryFn,
}))

vi.mock('../src/services/browse-tracking', () => ({
  startBrowseTracking: mocks.startBrowseTracking,
}))

vi.mock('../src/services/connection-recovery', () => ({
  ForegroundConnectionRecovery: class {
    setBackground = vi.fn()
    setNetworkAvailable = vi.fn()
    setActive = vi.fn()
    update = vi.fn()
    constructor(_read: unknown, readonly reconnect: () => Promise<boolean>) {
      mocks.recoveryInstances.push(this)
    }
  },
}))

vi.mock('../src/services/inbound-share', () => ({
  getInboundSharePickState: () => mocks.getSharePickState(),
  beginInboundSharePick: mocks.beginInboundSharePick,
  advanceInboundSharePickToSession: mocks.advanceInboundSharePickToSession,
  subscribeInboundShare: mocks.subscribeInboundShare,
  subscribeInboundSharePick: vi.fn((listener: (state: { phase: 'idle' | 'pick-device' | 'pick-session'; revision: number }) => void) => {
    mocks.setSharePickListener(listener)
    return () => { mocks.setSharePickListener(undefined) }
  }),
}))

vi.mock('../src/services/share-intent', () => ({
  startShareIntentListener: mocks.startShareIntentListener,
  cancelPendingInboundShare: mocks.cancelPendingInboundShare,
}))

vi.mock('../src/state/store', () => ({
  useAppStore: mocks.useAppStoreFn,
  getConnectionGeneration: mocks.getConnectionGeneration,
  stopConnectionRecovery: mocks.stopConnectionRecovery,
}))

vi.mock('../src/state/store-state', () => ({
  selectKnownMember: () => true,
}))

vi.mock('../src/state/attention-store', () => ({
  useAttentionStore: {
    getState: () => mocks.attentionState,
  },
}))

vi.mock('../src/state/bot-store', () => ({
  useBotTeamStore: {
    getState: () => mocks.botTeamState,
  },
}))

import { useAppLifecycle, useSystemLocaleSync } from '../src/app/use-app-lifecycle'
import { useDeepLinksAndShare } from '../src/app/use-deep-links-and-share'

function makeDevice(overrides: Partial<RemoteDevice> = {}): RemoteDevice {
  return {
    deviceId: 'host-1',
    name: 'Host One',
    platform: 'linux',
    identityKey: 'id-key-1',
    membershipId: 'mem-1',
    online: true,
    trusted: true,
    ...overrides,
  }
}

function resetMocks() {
  hookHarness.reset()
  vi.clearAllMocks()
  mocks.platform.OS = 'android'
  mocks.appStateListeners.clear()
  mocks.linkingListeners.clear()
  mocks.setNetInfoListener(undefined)
  mocks.setInitialUrl(null)
  mocks.setLocales([{ languageTag: 'zh-CN' }, { languageTag: 'en-US' }])
  mocks.recoveryInstances.length = 0
  mocks.appState.bootPhase = 'ready'
  mocks.appState.config = { baseUrl: 'https://relay.example.com', account: 'alice' }
  mocks.appState.account = undefined
  mocks.appState.membershipLinkHiddenUntil = 0
  mocks.appState.reauthRequired = false
  mocks.appState.selectedDevice = undefined
  mocks.appState.lastConnectedDeviceId = undefined
  mocks.appState.connection = { phase: 'disconnected', retryable: true }
  mocks.appState.error = undefined
  mocks.appState.pendingOAuthBaseUrl = 'https://relay.example.com'
  mocks.appState.pendingOAuthLoginMethod = 'oauth'
  mocks.appState.busyAction = 'oauth'
  mocks.appState.completeOAuth = vi.fn(async () => true)
  mocks.appState.resumeConnection = vi.fn(async () => undefined)
  mocks.browseMemoryState.ready = true
  mocks.browseMemoryState.autoConnectHost = true
  mocks.browseMemoryState.resume = false
  mocks.browseMemoryState.last = undefined
  mocks.browseMemoryState.hostModes = {}
  mocks.botTeamState.state = undefined
  mocks.setSharePickState({ phase: 'idle', revision: 0 })
}

async function flushMicrotasks() {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('useSystemLocaleSync', () => {
  beforeEach(resetMocks)
  afterEach(() => hookHarness.reset())

  it('syncs locale tags only when localeKey changes and handles empty locales', () => {
    hookHarness.flush(() => useSystemLocaleSync())
    expect(mocks.appState.syncSystemLocales).toHaveBeenCalledTimes(1)
    expect(mocks.appState.syncSystemLocales).toHaveBeenCalledWith(['zh-CN', 'en-US'])

    // New array with identical tags should not re-trigger effect.
    mocks.setLocales([{ languageTag: 'zh-CN' }, { languageTag: 'en-US' }])
    hookHarness.flush(() => useSystemLocaleSync())
    expect(mocks.appState.syncSystemLocales).toHaveBeenCalledTimes(1)

    // Empty locales array passes [] instead of [''].
    mocks.setLocales([])
    hookHarness.flush(() => useSystemLocaleSync())
    expect(mocks.appState.syncSystemLocales).toHaveBeenLastCalledWith([])
  })
})

describe('useAppLifecycle', () => {
  beforeEach(resetMocks)
  afterEach(() => hookHarness.reset())

  it('pauses iOS reconnects in background and leaves offline return to the retry owner', () => {
    mocks.platform.OS = 'ios'
    mocks.appState.selectedDevice = makeDevice()
    mocks.appState.connection = { phase: 'offline', retryable: true }
    hookHarness.flush(() => useAppLifecycle({
      routeName: 'chat', reset: vi.fn(), hostSwitcherOpen: false, setHostSwitcherOpen: vi.fn(),
      homeMenuOpen: false, setHomeMenuOpen: vi.fn(),
    }))
    for (const listener of mocks.appStateListeners) listener('background')
    expect(mocks.recoveryInstances[0]!.setActive).toHaveBeenLastCalledWith(false)
    mocks.getNetInfoListener()!({ type: 'wifi', isConnected: true })
    expect(mocks.appState.reconnect).not.toHaveBeenCalled()
    for (const listener of mocks.appStateListeners) listener('active')
    expect(mocks.recoveryInstances[0]!.setActive).toHaveBeenLastCalledWith(true)
    expect(mocks.appState.resumeConnection).not.toHaveBeenCalled()
    expect(mocks.appState.reconnect).not.toHaveBeenCalled()
  })

  it('refreshes a stale offline snapshot after iOS suspension without redialing on duplicate events', () => {
    mocks.platform.OS = 'ios'
    mocks.appState.selectedDevice = makeDevice()
    mocks.appState.connection = { phase: 'offline', retryable: true }
    hookHarness.flush(() => useAppLifecycle({
      routeName: 'chat', reset: vi.fn(), hostSwitcherOpen: false, setHostSwitcherOpen: vi.fn(),
      homeMenuOpen: false, setHomeMenuOpen: vi.fn(),
    }))
    for (const listener of mocks.appStateListeners) listener('background')
    mocks.getNetInfoListener()!({ type: 'none', isConnected: false })
    expect(mocks.recoveryInstances[0]!.setNetworkAvailable).toHaveBeenLastCalledWith(false)
    expect(mocks.appState.reconnect).not.toHaveBeenCalled()
    for (const listener of mocks.appStateListeners) listener('active')
    mocks.getNetInfoListener()!({ type: 'wifi', isConnected: true })
    expect(mocks.recoveryInstances[0]!.setNetworkAvailable).toHaveBeenLastCalledWith(true, false)
    expect(mocks.appState.reconnect).not.toHaveBeenCalled()
    expect(mocks.appState.resumeConnection).not.toHaveBeenCalled()
  })

  it('refreshes the live bot view once when a delayed foreground reconnect completes', async () => {
    mocks.appState.selectedDevice = makeDevice()
    mocks.appState.connection = { phase: 'offline', retryable: true }
    mocks.botTeamState.state = { bots: [], rooms: [] }
    hookHarness.flush(() => useAppLifecycle({
      routeName: 'chat', reset: vi.fn(), hostSwitcherOpen: false, setHostSwitcherOpen: vi.fn(),
      homeMenuOpen: false, setHomeMenuOpen: vi.fn(),
    }))
    for (const listener of mocks.appStateListeners) listener('background')
    for (const listener of mocks.appStateListeners) listener('active')
    expect(mocks.botTeamState.refreshLive).not.toHaveBeenCalled()
    const pending = mocks.recoveryInstances[0]!.reconnect()
    mocks.appState.connection = { phase: 'connected', retryable: true }
    await pending
    expect(mocks.botTeamState.refreshLive).toHaveBeenCalledOnce()
    expect(mocks.botTeamState.refreshLive).toHaveBeenCalledWith({ forceFull: true })
  })

  it('does not stay paused when the post-suspension network query fails', async () => {
    mocks.platform.OS = 'ios'
    mocks.appState.selectedDevice = makeDevice()
    mocks.appState.connection = { phase: 'offline', retryable: true }
    hookHarness.flush(() => useAppLifecycle({
      routeName: 'chat', reset: vi.fn(), hostSwitcherOpen: false, setHostSwitcherOpen: vi.fn(),
      homeMenuOpen: false, setHomeMenuOpen: vi.fn(),
    }))
    for (const listener of mocks.appStateListeners) listener('background')
    mocks.getNetInfoListener()!({ type: 'none', isConnected: false })
    vi.mocked(NetInfo.refresh).mockRejectedValueOnce(new Error('unavailable'))
    for (const listener of mocks.appStateListeners) listener('active')
    await Promise.resolve()
    await Promise.resolve()
    expect(mocks.recoveryInstances[0]!.setNetworkAvailable).toHaveBeenLastCalledWith(true)
    expect(mocks.appState.resumeConnection).not.toHaveBeenCalled()
  })

  it('absorbs a brief network gap and bounds repeated offline notifications', () => {
    vi.useFakeTimers()
    try {
      mocks.appState.selectedDevice = makeDevice()
      mocks.appState.connection = { phase: 'connected', retryable: true }
      hookHarness.flush(() => useAppLifecycle({
        routeName: 'chat', reset: vi.fn(), hostSwitcherOpen: false, setHostSwitcherOpen: vi.fn(),
        homeMenuOpen: false, setHomeMenuOpen: vi.fn(),
      }))
      const notify = mocks.getNetInfoListener()!
      notify({ type: 'wifi', isConnected: true })
      notify({ type: 'none', isConnected: false })
      vi.advanceTimersByTime(1_500)
      notify({ type: 'wifi', isConnected: true })
      vi.advanceTimersByTime(2_000)
      expect(mocks.appState.resumeConnection).toHaveBeenCalledOnce()
      expect(mocks.appState.setOffline).not.toHaveBeenCalled()
      expect(mocks.appState.reconnect).not.toHaveBeenCalled()
      notify({ type: 'none', isConnected: false })
      vi.advanceTimersByTime(1_500)
      notify({ type: 'none', isConnected: false })
      notify({ type: 'unknown', isConnected: null })
      vi.advanceTimersByTime(500)
      expect(mocks.appState.setOffline).toHaveBeenCalledOnce()
      notify({ type: 'none', isConnected: false })
      mocks.getConnectionGeneration.mockReturnValueOnce(2)
      vi.advanceTimersByTime(2_000)
      expect(mocks.appState.setOffline).toHaveBeenCalledOnce()
      notify({ type: 'none', isConnected: false })
      hookHarness.reset()
      vi.advanceTimersByTime(2_000)
      expect(mocks.appState.setOffline).toHaveBeenCalledOnce()
    } finally { vi.useRealTimers() }
  })

  it('selects initial route, hides splash, redirects on reauth, and manages recovery + NetInfo + AppState', async () => {
    const reset = vi.fn()
    const setHostSwitcherOpen = vi.fn()
    const setHomeMenuOpen = vi.fn()

    let routeName: AppRoute['name'] = 'server'
    const render = () => useAppLifecycle({
      routeName,
      reset,
      hostSwitcherOpen: false,
      setHostSwitcherOpen,
      homeMenuOpen: false,
      setHomeMenuOpen,
    })

    const lifecycle = hookHarness.flush(render)
    expect(reset).toHaveBeenCalledWith({ name: 'chat' })
    expect(lifecycle.initialRouteChosen).toBe(true)
    expect(mocks.hideSplashAsync).toHaveBeenCalledTimes(1)
    expect(mocks.recoveryInstances).toHaveLength(1)
    expect(mocks.recoveryInstances[0]!.setActive).toHaveBeenCalledWith(true)

    // NetInfo: offline sets offline; retryable offline reconnects; wifi -> unknown -> cellular probes before reconnecting.
    const device = makeDevice()
    mocks.appState.selectedDevice = device
    const netListener = mocks.getNetInfoListener()!
    netListener({ type: 'wifi', isConnected: false })
    expect(mocks.appState.setOffline).toHaveBeenCalledTimes(1)

    mocks.appState.connection = { phase: 'offline', retryable: true }
    netListener({ type: 'wifi', isConnected: true })
    expect(mocks.recoveryInstances[0]!.setNetworkAvailable).toHaveBeenLastCalledWith(true, false)
    expect(mocks.appState.reconnect).not.toHaveBeenCalled()

    mocks.appState.connection = { phase: 'connected', retryable: true }
    netListener({ type: 'unknown', isConnected: true })
    expect(mocks.appState.reconnect).not.toHaveBeenCalled()
    vi.useFakeTimers()
    try {
      netListener({ type: 'cellular', isConnected: true })
      vi.advanceTimersByTime(500)
      netListener({ type: 'wifi', isConnected: true })
      vi.advanceTimersByTime(500)
      expect(mocks.appState.resumeConnection).not.toHaveBeenCalled()
      vi.advanceTimersByTime(250)
      expect(mocks.appState.resumeConnection).toHaveBeenCalledOnce()
      expect(mocks.appState.resumeConnection).toHaveBeenCalledWith('route-change')
      expect(mocks.appState.reconnect).not.toHaveBeenCalled()
      netListener({ type: 'cellular', isConnected: true })
      mocks.getConnectionGeneration.mockReturnValueOnce(2)
      vi.advanceTimersByTime(750)
      expect(mocks.appState.resumeConnection).toHaveBeenCalledOnce()
    } finally { vi.useRealTimers() }

    // AppState: background -> active triggers resumeConnection and refreshes bot live state when connected.
    mocks.botTeamState.state = { bots: [], rooms: [] }
    for (const listener of mocks.appStateListeners) listener('background')
    for (const listener of mocks.appStateListeners) listener('active')
    await flushMicrotasks()
    expect(mocks.appState.resumeConnection).toHaveBeenCalledTimes(2)
    expect(mocks.botTeamState.refreshLive).toHaveBeenCalledWith({ forceFull: true })

    // Reauth redirect sends user back to server when on chat.
    vi.clearAllMocks()
    routeName = 'chat'
    mocks.appState.reauthRequired = true
    hookHarness.flush(render)
    expect(reset).toHaveBeenCalledWith({ name: 'server' })

    // Unmount deactivates recovery and stops connection recovery.
    hookHarness.reset()
    expect(mocks.recoveryInstances[0]!.setActive).toHaveBeenLastCalledWith(false)
    expect(mocks.stopConnectionRecovery).toHaveBeenCalledTimes(1)
  })
})

describe('useDeepLinksAndShare', () => {
  beforeEach(resetMocks)
  afterEach(() => hookHarness.reset())

  it('dials a pinned Host before the directory completes and never repeats the dial', async () => {
    const push = vi.fn()
    const host = makeDevice({ deviceId: 'last', online: false })
    const other = makeDevice({ deviceId: 'other' })
    const render = () => useDeepLinksAndShare({
      bootPhase: 'ready', bootstrapComplete: complete, browseReady: true, didChooseInitialRoute: { current: true },
      reauthRequired: false, routeName: 'chat', routeRef: { current: { name: 'chat' } },
      devices: complete ? [{ ...host, online: true }] : [], startupPins: pins, push, reset: vi.fn(),
      openKnownSession: vi.fn(), openAttentionTarget: vi.fn(), selectOfflineTrustedDevice: vi.fn(),
      setHostSwitcherOpen: vi.fn(), setHomeMenuOpen: vi.fn(),
    })
    let complete = false
    let pins = [host, other]
    hookHarness.flush(render)
    await flushMicrotasks()
    hookHarness.flush(render)
    expect(push).not.toHaveBeenCalled()
    mocks.appState.lastConnectedDeviceId = 'last'
    pins = [...pins]
    hookHarness.flush(render)
    expect(push).toHaveBeenCalledWith({ name: 'connecting', deviceId: 'last', sheet: true })
    complete = true
    hookHarness.flush(render)
    expect(push).toHaveBeenCalledOnce()
  })

  it('prioritizes startup deep links over auto-connect and handles unknown host errors', async () => {
    const push = vi.fn()
    const reset = vi.fn()
    const openKnownSession = vi.fn(async () => undefined)
    const openAttentionTarget = vi.fn(async () => undefined)
    const selectOfflineTrustedDevice = vi.fn()
    const setHostSwitcherOpen = vi.fn()
    const setHomeMenuOpen = vi.fn()
    const didChooseInitialRoute = { current: true }
    const routeRef = { current: { name: 'chat' } as AppRoute }
    const device = makeDevice({ deviceId: 'host-1', online: true, trusted: true })

    mocks.setInitialUrl('dshremote://conversation?host=host-1&session=sess-99&mode=agent')

    const render = () => useDeepLinksAndShare({
      bootPhase: 'ready',
      bootstrapComplete: true,
      browseReady: true,
      didChooseInitialRoute,
      reauthRequired: false,
      routeName: 'chat',
      routeRef,
      devices: [device],
      push,
      reset,
      openKnownSession,
      openAttentionTarget,
      selectOfflineTrustedDevice,
      setHostSwitcherOpen,
      setHomeMenuOpen,
    })

    hookHarness.flush(render)
    await flushMicrotasks()
    hookHarness.flush(render)

    // Deep link pushes connecting with sessionId and suppresses startup auto-connect sheet.
    expect(push).toHaveBeenCalledTimes(1)
    expect(push).toHaveBeenCalledWith({
      name: 'connecting',
      deviceId: 'host-1',
      sessionId: 'sess-99',
      sessionMode: 'agent',
    })
    expect(setHostSwitcherOpen).not.toHaveBeenCalled()

    // Unknown host deep link fails closed with unknownHost without auto-connect or host switcher.
    resetMocks()
    push.mockClear()
    selectOfflineTrustedDevice.mockClear()
    setHostSwitcherOpen.mockClear()
    mocks.setInitialUrl('dshremote://conversation?host=host-missing&session=sess-1&mode=agent')
    hookHarness.flush(render)
    await flushMicrotasks()
    hookHarness.flush(render)
    expect(mocks.appState.error).toBe(zhCN.comfort.unknownHost)
    expect(push).not.toHaveBeenCalled()
    expect(selectOfflineTrustedDevice).not.toHaveBeenCalled()
    expect(setHostSwitcherOpen).not.toHaveBeenCalled()

    // Untrusted host deep link also fails closed with unknownHost without auto-connect or host switcher.
    resetMocks()
    push.mockClear()
    selectOfflineTrustedDevice.mockClear()
    setHostSwitcherOpen.mockClear()
    const untrustedDevice = makeDevice({ deviceId: 'host-untrusted', online: true, trusted: false })
    mocks.setInitialUrl('dshremote://conversation?host=host-untrusted&session=sess-2&mode=agent')
    const renderUntrusted = () => useDeepLinksAndShare({
      bootPhase: 'ready',
      bootstrapComplete: true,
      browseReady: true,
      didChooseInitialRoute,
      reauthRequired: false,
      routeName: 'chat',
      routeRef,
      devices: [device, untrustedDevice],
      push,
      reset,
      openKnownSession,
      openAttentionTarget,
      selectOfflineTrustedDevice,
      setHostSwitcherOpen,
      setHomeMenuOpen,
    })
    hookHarness.flush(renderUntrusted)
    await flushMicrotasks()
    hookHarness.flush(renderUntrusted)
    expect(mocks.appState.error).toBe(zhCN.comfort.unknownHost)
    expect(push).not.toHaveBeenCalled()
    expect(selectOfflineTrustedDevice).not.toHaveBeenCalled()
    expect(setHostSwitcherOpen).not.toHaveBeenCalled()
  })

  it('deduplicates Zhihu OAuth URLs across unstable callbacks and guards against unmount', async () => {
    const push = vi.fn()
    const firstReset = vi.fn()
    const secondReset = vi.fn()
    const openKnownSession = vi.fn(async () => undefined)
    const openAttentionTarget = vi.fn(async () => undefined)
    const selectOfflineTrustedDevice = vi.fn()
    const setHostSwitcherOpen = vi.fn()
    const setHomeMenuOpen = vi.fn()
    const didChooseInitialRoute = { current: true }
    const routeRef = { current: { name: 'server' } as AppRoute }

    const oauthUrl = 'dshremote://oauth?token=0123456789abcdef0123'
    mocks.setInitialUrl(oauthUrl)

    let currentReset = firstReset
    let currentSetHostSwitcherOpen = setHostSwitcherOpen
    let currentSetHomeMenuOpen = setHomeMenuOpen
    const render = () => useDeepLinksAndShare({
      bootPhase: 'ready',
      bootstrapComplete: true,
      browseReady: true,
      didChooseInitialRoute,
      reauthRequired: false,
      routeName: 'server',
      routeRef,
      devices: [],
      push,
      reset: currentReset,
      openKnownSession,
      openAttentionTarget,
      selectOfflineTrustedDevice,
      setHostSwitcherOpen: currentSetHostSwitcherOpen,
      setHomeMenuOpen: currentSetHomeMenuOpen,
    })

    hookHarness.flush(render)
    // Swap callback identities before getInitialURL resolves; effects must not re-subscribe.
    currentReset = secondReset
    currentSetHostSwitcherOpen = vi.fn()
    currentSetHomeMenuOpen = vi.fn()
    hookHarness.flush(render)
    await flushMicrotasks()

    // Deliver the exact same URL again via Linking event listener.
    for (const listener of mocks.linkingListeners) listener({ url: oauthUrl })
    await flushMicrotasks()

    expect(mocks.subscribeInboundShare).toHaveBeenCalledTimes(1)
    expect(mocks.appState.completeOAuth).toHaveBeenCalledTimes(1)
    expect(mocks.appState.completeOAuth).toHaveBeenCalledWith('0123456789abcdef0123')
    expect(firstReset).not.toHaveBeenCalled()
    expect(secondReset).toHaveBeenCalledWith({ name: 'chat' })
    expect(mocks.appState.pendingOAuthBaseUrl).toBeUndefined()

    // Short token sets oauthInvalid without invoking completeOAuth again.
    for (const listener of mocks.linkingListeners) listener({ url: 'dshremote://oauth?token=short' })
    expect(mocks.appState.completeOAuth).toHaveBeenCalledTimes(1)
    expect(mocks.appState.error).toBeTruthy()

    // Unmounting before getInitialURL resolves cancels OAuth handling.
    resetMocks()
    mocks.setInitialUrl('dshremote://oauth?token=fedcba98765432109876')
    hookHarness.flush(render)
    hookHarness.reset()
    await flushMicrotasks()
    expect(mocks.appState.completeOAuth).not.toHaveBeenCalled()
  })

  it('routes Android inbound share picks for connected and disconnected hosts', () => {
    const push = vi.fn()
    const reset = vi.fn()
    const openKnownSession = vi.fn(async () => undefined)
    const openAttentionTarget = vi.fn(async () => undefined)
    const selectOfflineTrustedDevice = vi.fn()
    const setHostSwitcherOpen = vi.fn()
    const setHomeMenuOpen = vi.fn()
    const didChooseInitialRoute = { current: true }
    const routeRef = { current: { name: 'chat' } as AppRoute }

    const hook = hookHarness.flush(() => useDeepLinksAndShare({
      bootPhase: 'ready',
      bootstrapComplete: true,
      browseReady: true,
      didChooseInitialRoute,
      reauthRequired: false,
      routeName: 'chat',
      routeRef,
      devices: [],
      push,
      reset,
      openKnownSession,
      openAttentionTarget,
      selectOfflineTrustedDevice,
      setHostSwitcherOpen,
      setHomeMenuOpen,
    }))

    const device = makeDevice({ deviceId: 'host-1' })
    const scope = 'https://relay.example.com::host-1'

    // Connected in bot mode -> exits bot mode, closes overlays, enters pick-session.
    mocks.appState.selectedDevice = device
    mocks.appState.connection = { phase: 'connected' }
    mocks.browseMemoryState.hostModes[scope] = 'bot'
    mocks.getShareListener()!({ text: 'hello' })
    expect(mocks.attentionState.setInboxOpen).toHaveBeenCalledWith(false)
    expect(setHomeMenuOpen).toHaveBeenCalledWith(false)
    expect(mocks.saveHostMode).toHaveBeenCalledWith(scope, 'agent')
    expect(mocks.beginInboundSharePick).toHaveBeenCalledWith('pick-session')
    expect(setHostSwitcherOpen).toHaveBeenCalledWith(false)
    expect(reset).toHaveBeenCalledWith({ name: 'chat' })

    // Disconnected -> enters pick-device and opens host switcher.
    vi.clearAllMocks()
    mocks.appState.connection = { phase: 'disconnected' }
    mocks.getShareListener()!({ text: 'hello2' })
    expect(mocks.beginInboundSharePick).toHaveBeenCalledWith('pick-device')
    expect(setHostSwitcherOpen).toHaveBeenCalledWith(true)

    // Cancelling while in pick-device drops the pending share and returns pickState to idle.
    hook.cancelInboundShareDevicePick()
    expect(mocks.cancelPendingInboundShare).toHaveBeenCalledTimes(1)
    expect(hook.finishInboundShareDevicePick()).toBe(false)
    expect(mocks.advanceInboundSharePickToSession).not.toHaveBeenCalled()

    // Re-entering pick-device and finishing advances to pick-session and closes switcher.
    mocks.getShareListener()!({ text: 'hello3' })
    expect(hook.finishInboundShareDevicePick()).toBe(true)
    expect(mocks.advanceInboundSharePickToSession).toHaveBeenCalledTimes(1)
    expect(setHostSwitcherOpen).toHaveBeenLastCalledWith(false)
  })
})
