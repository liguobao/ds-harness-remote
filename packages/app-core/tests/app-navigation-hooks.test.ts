import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import type { AppRoute } from '../src/lib/navigation'
import { strings as zhCN } from '../src/locales/i18n'
import { useSettingsReadsForStack } from '../src/screens/settings/settings-reads'
import type { DeviceIdentity, RemoteDevice, RemoteSession } from '../src/types'
import { createDeferred } from './deferred'

const hookHarness = await vi.hoisted(async () => {
  const { createHookHarness } = await import('./hook-harness')
  return createHookHarness()
})

const mocks = vi.hoisted(() => {
  let backListener: (() => boolean) | undefined
  const backRemove = vi.fn(() => { backListener = undefined })
  const backAddEventListener = vi.fn((_event: string, listener: () => boolean) => {
    backListener = listener
    return { remove: backRemove }
  })

  const keyboardDismiss = vi.fn()
  const dismissClosingSheets = vi.fn()

  const appState: Record<string, unknown> = {
    config: { baseUrl: 'https://relay.example.com', account: 'alice' },
    selectedDevice: undefined,
    connection: { phase: 'disconnected', stats: { mode: 'Disconnected', connected: false } },
    sessions: [] as RemoteSession[],
    workspaces: [] as unknown[],
    selectedSession: undefined as RemoteSession | undefined,
    workspaceCatalog: undefined as { backend?: string } | undefined,
    error: undefined as string | undefined,
    openSession: vi.fn(async () => true),
    refreshWorkspaces: vi.fn(async () => undefined),
    openFavoriteWorkspaceSession: vi.fn(async () => undefined),
  }

  const setAppState = vi.fn((partial: Record<string, unknown> | ((prev: Record<string, unknown>) => Record<string, unknown>)) => {
    const patch = typeof partial === 'function' ? partial(appState) : partial
    Object.assign(appState, patch)
  })

  const attentionState = {
    inboxOpen: false,
    setInboxOpen: vi.fn((open: boolean) => { attentionState.inboxOpen = open }),
    ackUnread: vi.fn(async () => undefined),
    resolveToken: vi.fn(async (_token: string) => ({ kind: 'inbox' as const })),
  }

  const botTeamState = {
    state: undefined as undefined | {
      bots: Array<{ id: string; sessionId?: string; parts?: string[] }>
      rooms: Array<{ id: string; sessionId?: string; parts?: string[]; ownParts?: string[] }>
    },
    refresh: vi.fn(async () => undefined),
    setSelectedId: vi.fn(),
  }

  const browseMemoryState = {
    catalogs: {} as Record<string, { sessions: RemoteSession[]; workspaces: unknown[] }>,
    entries: {} as Record<string, { session: RemoteSession }>,
    hostModes: {} as Record<string, 'agent' | 'bot'>,
    last: undefined as undefined | { scope: string; deviceId: string; sessionId: string },
  }

  const saveHostMode = vi.fn((scope: string, mode: 'agent' | 'bot') => {
    browseMemoryState.hostModes[scope] = mode
  })

  let sharePickPhase: 'idle' | 'pick-device' | 'pick-session' = 'idle'
  const advanceInboundSharePickToSession = vi.fn(() => { sharePickPhase = 'pick-session' })

  return {
    getBackListener: () => backListener,
    backRemove,
    backAddEventListener,
    keyboardDismiss,
    dismissClosingSheets,
    appState,
    setAppState,
    attentionState,
    botTeamState,
    browseMemoryState,
    saveHostMode,
    getSharePickPhase: () => sharePickPhase,
    setSharePickPhase: (phase: 'idle' | 'pick-device' | 'pick-session') => { sharePickPhase = phase },
    advanceInboundSharePickToSession,
  }
})

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useRef: hookHarness.useRef,
    useState: hookHarness.useState,
    useMemo: hookHarness.useMemo,
    useCallback: hookHarness.useCallback,
    useEffect: hookHarness.useEffect,
  }
})

vi.mock('react-native', () => ({
  BackHandler: {
    addEventListener: mocks.backAddEventListener,
  },
  Keyboard: {
    dismiss: mocks.keyboardDismiss,
  },
}))

vi.mock('../src/ui/sheet', () => ({
  dismissClosingSheets: mocks.dismissClosingSheets,
}))

vi.mock('../src/state/store', () => ({
  useAppStore: {
    getState: () => mocks.appState,
    setState: mocks.setAppState,
  },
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

vi.mock('../src/services/browse-memory', () => ({
  browseScope: (input: { config?: { baseUrl?: string }; selectedDevice?: { deviceId: string } }) =>
    `${input.config?.baseUrl ?? 'none'}::${input.selectedDevice?.deviceId ?? 'none'}`,
  browseKey: (scope: string, sessionId: string) => `${scope}::${sessionId}`,
  saveHostMode: mocks.saveHostMode,
  useBrowseMemory: {
    getState: () => mocks.browseMemoryState,
  },
}))

vi.mock('../src/services/inbound-share', () => ({
  getInboundSharePickState: () => ({ phase: mocks.getSharePickPhase(), revision: 1 }),
  advanceInboundSharePickToSession: mocks.advanceInboundSharePickToSession,
}))

import { useNavigationStack } from '../src/app/use-navigation-stack'
import { useHardwareBack } from '../src/app/use-hardware-back'
import { resolveDeviceForRoute, useSessionRouting } from '../src/app/use-session-routing'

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

function makeSession(sessionId: string, updatedAt = 100): RemoteSession {
  return {
    sessionId,
    title: sessionId,
    updatedAt,
  } as RemoteSession
}

function resetMocks() {
  hookHarness.reset()
  vi.clearAllMocks()
  mocks.appState.config = { baseUrl: 'https://relay.example.com', account: 'alice' }
  mocks.appState.selectedDevice = undefined
  mocks.appState.connection = { phase: 'disconnected', stats: { mode: 'Disconnected', connected: false } }
  mocks.appState.sessions = []
  mocks.appState.workspaces = []
  mocks.appState.selectedSession = undefined
  mocks.appState.workspaceCatalog = undefined
  mocks.appState.error = undefined
  mocks.appState.openSession = vi.fn(async () => true)
  mocks.appState.refreshWorkspaces = vi.fn(async () => undefined)
  mocks.appState.openFavoriteWorkspaceSession = vi.fn(async () => undefined)
  mocks.attentionState.inboxOpen = false
  mocks.attentionState.resolveToken = vi.fn(async () => ({ kind: 'inbox' as const }))
  mocks.botTeamState.state = undefined
  mocks.browseMemoryState.catalogs = {}
  mocks.browseMemoryState.entries = {}
  mocks.browseMemoryState.hostModes = {}
  mocks.browseMemoryState.last = undefined
  mocks.setSharePickPhase('idle')
}

describe('useNavigationStack', () => {
  beforeEach(resetMocks)
  afterEach(() => hookHarness.reset())

  it('handles push, replace, pop, exiting layer lifecycle, reset, and chat bot conversation updates', () => {
    let nav = hookHarness.flush(() => useNavigationStack())
    expect(nav.route).toEqual({ name: 'server' })
    expect(nav.stack).toEqual([{ id: 0, route: { name: 'server' } }])

    nav.reset({ name: 'chat' })
    nav = hookHarness.flush(() => useNavigationStack())
    const chatId = nav.stack[0]!.id
    expect(nav.route).toEqual({ name: 'chat' })
    expect(nav.routeRef.current).toEqual({ name: 'chat' })

    // Resetting to the same root route name preserves root entry id.
    nav.reset({ name: 'chat', externalOpenRevision: 2 })
    nav = hookHarness.flush(() => useNavigationStack())
    expect(nav.stack[0]!.id).toBe(chatId)
    expect(nav.route).toEqual({ name: 'chat', externalOpenRevision: 2 })

    // Pushing settings adds a new layer and clears exitingLayer.
    nav.push({ name: 'settings' })
    nav = hookHarness.flush(() => useNavigationStack())
    expect(nav.routes).toEqual([{ name: 'chat', externalOpenRevision: 2 }, { name: 'settings' }])
    expect(mocks.keyboardDismiss).toHaveBeenCalled()
    expect(mocks.dismissClosingSheets).toHaveBeenCalled()

    // Popping non-connecting route records exitingLayer until cleared by matching id.
    const settingsId = nav.stack[1]!.id
    nav.pop()
    nav = hookHarness.flush(() => useNavigationStack())
    expect(nav.routes).toEqual([{ name: 'chat', externalOpenRevision: 2 }])
    expect(nav.exitingLayer).toEqual({ id: settingsId, route: { name: 'settings' }, index: 1 })

    nav.clearExitingLayer(settingsId + 99)
    nav = hookHarness.flush(() => useNavigationStack())
    expect(nav.exitingLayer?.id).toBe(settingsId)

    nav.clearExitingLayer(settingsId)
    nav = hookHarness.flush(() => useNavigationStack())
    expect(nav.exitingLayer).toBeUndefined()

    // Popping a connecting route skips exitingLayer.
    nav.push({ name: 'connecting', deviceId: 'host-1' })
    nav = hookHarness.flush(() => useNavigationStack())
    nav.pop()
    nav = hookHarness.flush(() => useNavigationStack())
    expect(nav.exitingLayer).toBeUndefined()

    // Replace preserves id when route name matches, allocates new id otherwise.
    nav.push({ name: 'device', deviceId: 'host-1' })
    nav = hookHarness.flush(() => useNavigationStack())
    const deviceId = nav.stack[1]!.id
    nav.replace({ name: 'device', deviceId: 'host-2' })
    nav = hookHarness.flush(() => useNavigationStack())
    expect(nav.stack[1]!.id).toBe(deviceId)
    nav.replace({ name: 'about' })
    nav = hookHarness.flush(() => useNavigationStack())
    expect(nav.stack[1]!.id).not.toBe(deviceId)

    // popEntryImmediate only pops when the top id matches.
    const aboutId = nav.stack[1]!.id
    nav.popEntryImmediate(aboutId + 1)
    nav = hookHarness.flush(() => useNavigationStack())
    expect(nav.routes.length).toBe(2)
    nav.popEntryImmediate(aboutId)
    nav = hookHarness.flush(() => useNavigationStack())
    expect(nav.routes.length).toBe(1)

    // updateChatBotConversation updates only chat entries.
    nav.updateChatBotConversation('bot-42')
    nav = hookHarness.flush(() => useNavigationStack())
    expect(nav.route).toEqual({ name: 'chat', externalOpenRevision: 2, botConversationId: 'bot-42' })

    // backFromRemoteHosts pops when nested, resets to chat when at root.
    nav.reset({ name: 'remote-hosts' })
    nav = hookHarness.flush(() => useNavigationStack())
    nav.backFromRemoteHosts()
    nav = hookHarness.flush(() => useNavigationStack())
    expect(nav.route).toEqual({ name: 'chat' })

    // Nested multi-level settings routes push/pop sequentially (including 4-level DS Bot group -> tab).
    nav.push({ name: 'settings', page: 'root' })
    nav = hookHarness.flush(() => useNavigationStack())
    nav.push({ name: 'settings', page: 'bots' })
    nav = hookHarness.flush(() => useNavigationStack())
    nav.push({ name: 'settings', page: 'bots', botGroup: 'basics' })
    nav = hookHarness.flush(() => useNavigationStack())
    nav.push({ name: 'settings', page: 'bots', botGroup: 'basics', botTab: 'models' })
    nav = hookHarness.flush(() => useNavigationStack())
    expect(nav.routes).toEqual([
      { name: 'chat' },
      { name: 'settings', page: 'root' },
      { name: 'settings', page: 'bots' },
      { name: 'settings', page: 'bots', botGroup: 'basics' },
      { name: 'settings', page: 'bots', botGroup: 'basics', botTab: 'models' },
    ])
    nav.pop()
    nav = hookHarness.flush(() => useNavigationStack())
    expect(nav.route).toEqual({ name: 'settings', page: 'bots', botGroup: 'basics' })
    nav.pop()
    nav = hookHarness.flush(() => useNavigationStack())
    expect(nav.route).toEqual({ name: 'settings', page: 'bots' })

    // replaceSettingsSection replaces trailing settings entries cleanly for wide splitNav sidebar switches.
    nav.replaceSettingsSection('connection')
    nav = hookHarness.flush(() => useNavigationStack())
    expect(nav.routes).toEqual([
      { name: 'chat' },
      { name: 'settings', page: 'root' },
      { name: 'settings', page: 'connection' },
    ])
    nav.push({ name: 'settings', page: 'diagnostics' })
    nav = hookHarness.flush(() => useNavigationStack())

    // exitSettings pops all trailing settings entries back to chat.
    nav.exitSettings()
    nav = hookHarness.flush(() => useNavigationStack())
    expect(nav.routes).toEqual([{ name: 'chat' }])

    // exitSettingsImmediate ignores mismatched top ids and exits without exitingLayer on match.
    nav.push({ name: 'settings', page: 'root' })
    nav = hookHarness.flush(() => useNavigationStack())
    nav.push({ name: 'settings', page: 'connection' })
    nav = hookHarness.flush(() => useNavigationStack())
    const connectionEntryId = nav.stack[nav.stack.length - 1]!.id
    nav.exitSettingsImmediate(connectionEntryId + 99)
    nav = hookHarness.flush(() => useNavigationStack())
    expect(nav.routes.length).toBe(3)
    nav.exitSettingsImmediate(connectionEntryId)
    nav = hookHarness.flush(() => useNavigationStack())
    expect(nav.routes).toEqual([{ name: 'chat' }])
    expect(nav.exitingLayer).toBeUndefined()

    // reset clears settings stack back to server on sign-out.
    nav.push({ name: 'settings', page: 'chat' })
    nav = hookHarness.flush(() => useNavigationStack())
    nav.push({ name: 'settings', page: 'picker:permission' })
    nav = hookHarness.flush(() => useNavigationStack())
    nav.reset({ name: 'server' })
    nav = hookHarness.flush(() => useNavigationStack())
    expect(nav.routes).toEqual([{ name: 'server' }])
  })

  it('shares pending and resolved membership across wide sections only for the same settings session and identity', async () => {
    const render = () => hookHarness.flush(() => {
      const nav = useNavigationStack()
      return { nav, reads: useSettingsReadsForStack(nav.stack) }
    })
    const { nav } = render()
    nav.push({ name: 'settings' })
    const identity = {} as DeviceIdentity
    const query = () => render().reads.membership(identity, 'https://a.example', 'a')
    const first = query()
    const pending = createDeferred<{ status: 'active' }>()
    const request = vi.fn(() => pending.promise)
    const result = first.load(request)
    nav.replaceSettingsSection('storage')
    render()
    nav.replaceSettingsSection('account')
    await query().load(request)
    pending.resolve({ status: 'active' })
    await result
    await query().load(request)
    expect(request).toHaveBeenCalledTimes(1)
    expect(query().getState().value?.status).toBe('active')
    const { membership } = render().reads
    expect(membership({ ...identity }, 'https://a.example', 'a').getState().value).toBeUndefined()
    expect(membership(identity, 'https://a.example', 'b').getState().value).toBeUndefined()
    expect(membership(identity, 'https://b.example', 'b').getState().value).toBeUndefined()
    const previous = query()
    nav.exitSettings()
    render()
    nav.push({ name: 'settings' })
    expect(query()).not.toBe(previous)
    await query().load(async () => { throw new Error('offline') })
    expect(query().getState().value).toBeNull()
    await query().load(request)
    expect(query().getState().value?.status).toBe('active')
  })

  it('reuses DS Bot reads across group and tab layers, and isolates new connections and visits', async () => {
    const call = vi.fn(async (endpoint: string) => ({ endpoint }))
    const client = { call }
    const render = () => hookHarness.flush(() => {
      const nav = useNavigationStack()
      return { nav, reads: useSettingsReadsForStack(nav.stack) }
    })
    const { nav } = render()
    nav.push({ name: 'settings' })
    nav.push({ name: 'settings', page: 'bots' })
    const root = render().reads.bots(client)
    root.load(null, null)
    expect(call.mock.calls.map(([op]) => op)).toEqual(['usage'])
    nav.push({ name: 'settings', page: 'bots', botGroup: 'basics' })
    render().reads.bots(client).load('basics', null)
    nav.push({ name: 'settings', page: 'bots', botGroup: 'basics', botTab: 'models' })
    render().reads.bots(client).load('basics', 'models')
    await vi.waitFor(() => expect(root.providers.getState().value).toEqual([]))
    nav.pop()
    render().reads.bots(client).load('basics', null)
    nav.pop()
    render().reads.bots(client).load(null, null)
    expect(call.mock.calls.map(([op]) => op)).toEqual(['usage', 'providers', 'local-agents'])
    expect(render().reads.bots({ call }).providers.getState().value).toBeUndefined()
    root.load('basics', 'models', true)
    expect(call).toHaveBeenCalledTimes(4)
    nav.pop()
    render()
    nav.push({ name: 'settings', page: 'bots' })
    expect(render().reads.bots(client)).not.toBe(root)
  })

  it('deduplicates consecutive identical pushes across same-frame double-taps and flushes', () => {
    let nav = hookHarness.flush(() => useNavigationStack())
    nav.reset({ name: 'chat' })
    nav = hookHarness.flush(() => useNavigationStack())

    // Same-frame rapid double-tap before React flushes state.
    nav.push({ name: 'settings' })
    nav.push({ name: 'settings' })
    nav = hookHarness.flush(() => useNavigationStack())
    expect(nav.routes).toEqual([{ name: 'chat' }, { name: 'settings' }])

    // Duplicate push after flush (including implicit undefined vs explicit 'root').
    nav.push({ name: 'settings' })
    nav.push({ name: 'settings', page: 'root' })
    nav = hookHarness.flush(() => useNavigationStack())
    expect(nav.routes).toEqual([{ name: 'chat' }, { name: 'settings' }])

    // Pushing a distinct nested settings page still appends normally, then deduplicates.
    nav.push({ name: 'settings', page: 'bots' })
    nav.push({ name: 'settings', page: 'bots' })
    nav = hookHarness.flush(() => useNavigationStack())
    expect(nav.routes).toEqual([
      { name: 'chat' },
      { name: 'settings' },
      { name: 'settings', page: 'bots' },
    ])

    nav.push({ name: 'settings', page: 'bots', botGroup: 'basics' })
    nav.push({ name: 'settings', page: 'bots', botGroup: 'basics' })
    nav = hookHarness.flush(() => useNavigationStack())
    expect(nav.routes).toEqual([
      { name: 'chat' },
      { name: 'settings' },
      { name: 'settings', page: 'bots' },
      { name: 'settings', page: 'bots', botGroup: 'basics' },
    ])

    nav.push({ name: 'settings', page: 'bots', botGroup: 'basics', botTab: 'models' })
    nav.push({ name: 'settings', page: 'bots', botGroup: 'basics', botTab: 'models' })
    nav = hookHarness.flush(() => useNavigationStack())
    expect(nav.routes).toEqual([
      { name: 'chat' },
      { name: 'settings' },
      { name: 'settings', page: 'bots' },
      { name: 'settings', page: 'bots', botGroup: 'basics' },
      { name: 'settings', page: 'bots', botGroup: 'basics', botTab: 'models' },
    ])

    nav.push({ name: 'settings', page: 'picker:permission' })
    nav.push({ name: 'settings', page: 'picker:permission' })
    nav = hookHarness.flush(() => useNavigationStack())
    expect(nav.routes).toEqual([
      { name: 'chat' },
      { name: 'settings' },
      { name: 'settings', page: 'bots' },
      { name: 'settings', page: 'bots', botGroup: 'basics' },
      { name: 'settings', page: 'bots', botGroup: 'basics', botTab: 'models' },
      { name: 'settings', page: 'picker:permission' },
    ])
  })
})

describe('useHardwareBack', () => {
  beforeEach(resetMocks)
  afterEach(() => hookHarness.reset())

  it('mounts BackHandler once and enforces exact top-level back precedence', async () => {
    const cancelInboundShareDevicePick = vi.fn()
    const setHostSwitcherOpen = vi.fn()
    const setHomeMenuOpen = vi.fn()
    const pop = vi.fn()

    const scenarios: Array<{
      name: string
      state: {
        transitioning?: boolean
        signingOut: boolean
        attentionInboxOpen: boolean
        hostSwitcherOpen: boolean
        homeMenuOpen: boolean
        route: AppRoute
        routesLength: number
      }
      expectedReturn: boolean
      assert: () => void
    }> = [
      {
        name: 'signingOut consumes back before overlays',
        state: {
          signingOut: true,
          attentionInboxOpen: true,
          hostSwitcherOpen: true,
          homeMenuOpen: true,
          route: { name: 'settings' },
          routesLength: 2,
        },
        expectedReturn: true,
        assert: () => {
          expect(mocks.attentionState.setInboxOpen).not.toHaveBeenCalled()
          expect(setHostSwitcherOpen).not.toHaveBeenCalled()
          expect(pop).not.toHaveBeenCalled()
        },
      },
      {
        name: 'attentionInboxOpen closes inbox before hostSwitcher',
        state: {
          signingOut: false,
          attentionInboxOpen: true,
          hostSwitcherOpen: true,
          homeMenuOpen: true,
          route: { name: 'chat' },
          routesLength: 2,
        },
        expectedReturn: true,
        assert: () => {
          expect(mocks.attentionState.setInboxOpen).toHaveBeenCalledWith(false)
          expect(setHostSwitcherOpen).not.toHaveBeenCalled()
        },
      },
      {
        name: 'hostSwitcherOpen cancels share pick and closes switcher',
        state: {
          signingOut: false,
          attentionInboxOpen: false,
          hostSwitcherOpen: true,
          homeMenuOpen: true,
          route: { name: 'chat' },
          routesLength: 2,
        },
        expectedReturn: true,
        assert: () => {
          expect(cancelInboundShareDevicePick).toHaveBeenCalledTimes(1)
          expect(setHostSwitcherOpen).toHaveBeenCalledWith(false)
          expect(setHomeMenuOpen).not.toHaveBeenCalled()
        },
      },
      {
        name: 'homeMenuOpen closes home menu',
        state: {
          signingOut: false,
          attentionInboxOpen: false,
          hostSwitcherOpen: false,
          homeMenuOpen: true,
          route: { name: 'server' },
          routesLength: 2,
        },
        expectedReturn: true,
        assert: () => {
          expect(setHomeMenuOpen).toHaveBeenCalledWith(false)
          expect(pop).not.toHaveBeenCalled()
        },
      },
      {
        name: 'connecting route delegates to screen handler',
        state: {
          signingOut: false,
          attentionInboxOpen: false,
          hostSwitcherOpen: false,
          homeMenuOpen: false,
          route: { name: 'connecting', deviceId: 'host-1' },
          routesLength: 2,
        },
        expectedReturn: false,
        assert: () => {
          expect(pop).not.toHaveBeenCalled()
        },
      },
      {
        name: 'root route delegates to Android system',
        state: {
          signingOut: false,
          attentionInboxOpen: false,
          hostSwitcherOpen: false,
          homeMenuOpen: false,
          route: { name: 'chat' },
          routesLength: 1,
        },
        expectedReturn: false,
        assert: () => {
          expect(pop).not.toHaveBeenCalled()
        },
      },
      {
        name: 'back during exit is consumed without popping the revealed route',
        state: {
          transitioning: true,
          signingOut: false,
          attentionInboxOpen: false,
          hostSwitcherOpen: false,
          homeMenuOpen: false,
          route: { name: 'settings' },
          routesLength: 2,
        },
        expectedReturn: true,
        assert: () => {
          expect(pop).not.toHaveBeenCalled()
        },
      },
      {
        name: 'nested route pops navigation stack',
        state: {
          signingOut: false,
          attentionInboxOpen: false,
          hostSwitcherOpen: false,
          homeMenuOpen: false,
          route: { name: 'settings' },
          routesLength: 2,
        },
        expectedReturn: true,
        assert: () => {
          expect(pop).toHaveBeenCalledTimes(1)
        },
      },
    ]

    await runScenarios(
      scenarios.map(scenario => ({
        name: scenario.name,
        run: () => {
          mocks.attentionState.setInboxOpen.mockClear()
          cancelInboundShareDevicePick.mockClear()
          setHostSwitcherOpen.mockClear()
          setHomeMenuOpen.mockClear()
          pop.mockClear()
          hookHarness.flush(() =>
            useHardwareBack({
              transitioning: false,
              ...scenario.state,
              cancelInboundShareDevicePick,
              setHostSwitcherOpen,
              setHomeMenuOpen,
              pop,
            }),
          )
          const listener = mocks.getBackListener()
          expect(listener).toBeTypeOf('function')
          expect(listener!()).toBe(scenario.expectedReturn)
          scenario.assert()
        },
      })),
    )

    // BackHandler.addEventListener was called once on initial mount, never re-subscribed.
    expect(mocks.backAddEventListener).toHaveBeenCalledTimes(1)
    expect(mocks.backRemove).toHaveBeenCalledTimes(0)
    hookHarness.reset()
    expect(mocks.backAddEventListener).toHaveBeenCalledTimes(1)
    expect(mocks.backRemove).toHaveBeenCalledTimes(1)
  })
})

describe('useSessionRouting', () => {
  beforeEach(resetMocks)
  afterEach(() => hookHarness.reset())

  it('resolves device for route from devices list or selectedDevice fallback', () => {
    const d1 = makeDevice({ deviceId: 'host-1' })
    const d2 = makeDevice({ deviceId: 'host-2' })
    expect(resolveDeviceForRoute({ name: 'chat' }, [d1], d2)).toBeUndefined()
    expect(resolveDeviceForRoute({ name: 'device', deviceId: 'host-1' }, [d1], d2)).toBe(d1)
    expect(resolveDeviceForRoute({ name: 'connecting', deviceId: 'host-2' }, [d1], d2)).toBe(d2)
  })

  it('routes openDevice across connected, offline trusted, online trusted, and untrusted devices', () => {
    const push = vi.fn()
    const reset = vi.fn()
    const goHomeChat = vi.fn()
    const setHostSwitcherOpen = vi.fn()
    const routeRef = { current: { name: 'chat' } as AppRoute }
    const routing = hookHarness.flush(() =>
      useSessionRouting({ push, reset, goHomeChat, routeRef, setHostSwitcherOpen }),
    )

    // 1. Already connected + share pick-device advances to pick-session and resets to chat.
    const connectedDevice = makeDevice({ deviceId: 'host-1', online: true, trusted: true })
    mocks.appState.selectedDevice = connectedDevice
    mocks.appState.connection = { phase: 'connected' }
    mocks.setSharePickPhase('pick-device')
    routing.openDevice(connectedDevice)
    expect(mocks.advanceInboundSharePickToSession).toHaveBeenCalledTimes(1)
    expect(reset).toHaveBeenCalledWith({ name: 'chat' })
    expect(push).not.toHaveBeenCalled()

    // 2. Trusted offline device loads cached catalog and opens most recent session.
    vi.clearAllMocks()
    const offlineDevice = makeDevice({ deviceId: 'host-off', online: false, trusted: true })
    const older = makeSession('s-old', 10)
    const newer = makeSession('s-new', 50)
    mocks.browseMemoryState.catalogs['https://relay.example.com::host-off'] = {
      sessions: [older, newer],
      workspaces: [],
    }
    routing.openDevice(offlineDevice)
    expect(mocks.appState.selectedDevice).toBe(offlineDevice)
    expect((mocks.appState.connection as { phase: string }).phase).toBe('offline')
    expect(mocks.appState.openSession).toHaveBeenCalledWith(newer)
    expect(reset).toHaveBeenCalledWith({ name: 'chat' })

    // 3. Trusted online device pushes connecting.
    vi.clearAllMocks()
    const onlineDevice = makeDevice({ deviceId: 'host-online', online: true, trusted: true })
    routing.openDevice(onlineDevice)
    expect(push).toHaveBeenCalledWith({ name: 'connecting', deviceId: 'host-online', manual: true })

    // 4. Untrusted device pushes device detail.
    vi.clearAllMocks()
    const untrusted = makeDevice({ deviceId: 'host-untrusted', online: true, trusted: false })
    routing.openDevice(untrusted)
    expect(push).toHaveBeenCalledWith({ name: 'device', deviceId: 'host-untrusted' })
  })

  it('marks attention-driven host switches as manual connections', () => {
    const push = vi.fn()
    const routing = hookHarness.flush(() =>
      useSessionRouting({
        push,
        reset: vi.fn(),
        goHomeChat: vi.fn(),
        routeRef: { current: { name: 'chat' } as AppRoute },
        setHostSwitcherOpen: vi.fn(),
      }),
    )
    routing.handleSwitchAttentionHost(makeDevice({ deviceId: 'host-2', online: true, trusted: true }))
    expect(push).toHaveBeenCalledWith({
      name: 'connecting',
      deviceId: 'host-2',
      sheet: true,
      manual: true,
      openAttentionInbox: true,
    })
  })

  it('guards openKnownSession against stale async revisions and supports bot/agent modes', async () => {
    const push = vi.fn()
    const reset = vi.fn()
    const goHomeChat = vi.fn()
    const setHostSwitcherOpen = vi.fn()
    const routeRef = { current: { name: 'connecting', deviceId: 'host-1' } as AppRoute }
    const device = makeDevice({ deviceId: 'host-1' })
    mocks.appState.selectedDevice = device
    mocks.appState.connection = { phase: 'connected' }

    const firstRefresh = createDeferred<void>()
    const secondRefresh = createDeferred<void>()
    let refreshCall = 0
    mocks.appState.refreshWorkspaces = vi.fn(async () => {
      refreshCall += 1
      if (refreshCall === 1) return firstRefresh.promise
      mocks.appState.sessions = [makeSession('sess-2', 20)]
      return secondRefresh.promise
    })
    mocks.appState.openSession = vi.fn(async (session: RemoteSession) => {
      mocks.appState.selectedSession = session
      return true
    })

    const routing = hookHarness.flush(() =>
      useSessionRouting({ push, reset, goHomeChat, routeRef, setHostSwitcherOpen }),
    )

    // Start first request, then supersede with second request.
    const first = routing.openKnownSession('sess-1', 'agent')
    const second = routing.openKnownSession('sess-2', 'agent')

    // Resolving the stale first refresh must NOT navigate or set missing-session error.
    firstRefresh.resolve()
    await first
    expect(reset).not.toHaveBeenCalled()
    expect(mocks.appState.error).toBeUndefined()

    // Resolving the current second refresh navigates to chat with externalOpenRevision=2.
    secondRefresh.resolve()
    await second
    expect(reset).toHaveBeenCalledWith({ name: 'chat', externalOpenRevision: 2 })
    expect(mocks.attentionState.setInboxOpen).toHaveBeenCalledWith(false)

    // Bot mode refreshes bot catalog when empty and resolves matching room id.
    vi.clearAllMocks()
    mocks.botTeamState.refresh = vi.fn(async () => {
      mocks.botTeamState.state = {
        bots: [],
        rooms: [{ id: 'room-9', sessionId: 'bot-sess-9' }],
      }
    })
    await routing.openKnownSession('bot-sess-9', 'bot')
    expect(mocks.saveHostMode).toHaveBeenCalledWith('https://relay.example.com::host-1', 'bot')
    expect(mocks.botTeamState.setSelectedId).toHaveBeenCalledWith('room-9')
    expect(reset).toHaveBeenCalledWith({ name: 'chat', botConversationId: 'room-9', externalOpenRevision: 3 })
  })

  it('resolves attention token to session with ackUnread or falls back to inbox', async () => {
    const push = vi.fn()
    const reset = vi.fn()
    const goHomeChat = vi.fn()
    const setHostSwitcherOpen = vi.fn()
    const routeRef = { current: { name: 'chat' } as AppRoute }
    mocks.appState.selectedDevice = makeDevice({ deviceId: 'host-1' })
    mocks.appState.connection = { phase: 'connected' }
    const targetSession = makeSession('sess-att', 10)
    mocks.appState.sessions = [targetSession]
    mocks.appState.openSession = vi.fn(async (session: RemoteSession) => {
      mocks.appState.selectedSession = session
      return true
    })

    const routing = hookHarness.flush(() =>
      useSessionRouting({ push, reset, goHomeChat, routeRef, setHostSwitcherOpen }),
    )

    // Fallback to inbox when token is absent.
    await routing.openAttentionTarget({})
    expect(setHostSwitcherOpen).toHaveBeenCalledWith(false)
    expect(reset).toHaveBeenCalledWith({ name: 'chat' })
    expect(mocks.attentionState.setInboxOpen).toHaveBeenCalledWith(true)

    // Token resolving to session acks unread item and opens known session.
    vi.clearAllMocks()
    mocks.attentionState.resolveToken = vi.fn(async () => ({
      kind: 'session' as const,
      sessionId: 'sess-att',
      mode: 'agent' as const,
      itemId: 'att-item-1',
    })) as unknown as typeof mocks.attentionState.resolveToken
    await routing.openAttentionTarget({ token: 'tok-123' })
    expect(mocks.attentionState.ackUnread).toHaveBeenCalledWith(['att-item-1'])
    expect(mocks.appState.openSession).toHaveBeenCalledWith(targetSession)
  })

  it('handles missing sessions fail-closed, bot-to-agent mode switches, and connecting open failures', async () => {
    const push = vi.fn()
    const reset = vi.fn()
    const goHomeChat = vi.fn()
    const setHostSwitcherOpen = vi.fn()
    const routeRef = { current: { name: 'connecting', deviceId: 'host-1' } as AppRoute }
    const device = makeDevice({ deviceId: 'host-1' })
    const scope = 'https://relay.example.com::host-1'
    mocks.appState.selectedDevice = device
    mocks.appState.connection = { phase: 'connected' }

    const routing = hookHarness.flush(() =>
      useSessionRouting({ push, reset, goHomeChat, routeRef, setHostSwitcherOpen }),
    )

    // 1. Missing session after refresh fails closed with conversationMissing without fallback.
    mocks.appState.sessions = [makeSession('other-sess', 10)]
    await routing.openKnownSession('missing-sess', 'agent')
    expect(mocks.appState.refreshWorkspaces).toHaveBeenCalledTimes(1)
    expect(setHostSwitcherOpen).toHaveBeenCalledWith(false)
    expect(goHomeChat).toHaveBeenCalledTimes(1)
    expect(mocks.appState.error).toBe(zhCN.comfort.conversationMissing)
    expect(mocks.appState.openSession).not.toHaveBeenCalled()
    expect(reset).not.toHaveBeenCalled()

    // 2. Same selectedSession while in Bot mode is not alreadyVisible -> switches to Agent mode & bumps revision.
    vi.clearAllMocks()
    mocks.appState.error = undefined
    const existingSession = makeSession('sess-same', 20)
    mocks.appState.sessions = [existingSession]
    mocks.appState.selectedSession = existingSession
    mocks.browseMemoryState.hostModes[scope] = 'bot'
    mocks.appState.openSession = vi.fn(async () => true)
    await routing.openKnownSession('sess-same', 'agent')
    expect(mocks.appState.openSession).toHaveBeenCalledWith(existingSession)
    expect(mocks.saveHostMode).toHaveBeenCalledWith(scope, 'agent')
    expect(mocks.attentionState.setInboxOpen).toHaveBeenCalledWith(false)
    expect(setHostSwitcherOpen).toHaveBeenCalledWith(false)
    expect(reset).toHaveBeenCalledTimes(1)
    expect(reset).toHaveBeenCalledWith({ name: 'chat', externalOpenRevision: 2 })

    // 3. openSession failure while on 'connecting' falls back to home chat and closes host switcher.
    vi.clearAllMocks()
    mocks.browseMemoryState.hostModes[scope] = 'agent'
    const failingSession = makeSession('sess-fail', 30)
    mocks.appState.sessions = [failingSession]
    mocks.appState.selectedSession = undefined
    mocks.appState.openSession = vi.fn(async () => false)
    routeRef.current = { name: 'connecting', deviceId: 'host-1' }
    await routing.openKnownSession('sess-fail', 'agent')
    expect(setHostSwitcherOpen).toHaveBeenCalledWith(false)
    expect(goHomeChat).toHaveBeenCalledTimes(1)
    expect(reset).not.toHaveBeenCalled()
  })
})
