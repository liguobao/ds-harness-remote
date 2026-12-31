import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore, type StoreApi } from 'zustand'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { createDeferred } from './deferred'

const mockEnv = vi.hoisted(() => {
  const backListeners = new Set<() => boolean>()
  const appState = {
    language: 'zh-CN' as 'zh-CN' | 'en-US',
    connection: { phase: 'connected' as 'connected' | 'idle' },
    selectedDevice: undefined as { deviceId: string; name: string } | undefined,
  }
  const botStoreState = {
    state: undefined as import('../src/services/bot-catalog').BotState | undefined,
    loading: false,
    busy: false,
    error: undefined as string | undefined,
    actionError: undefined as string | undefined,
    refresh: vi.fn(async () => {}),
    perform: vi.fn(async () => ({ ok: true })),
  }
  let botClient: import('../src/services/bot-catalog').BotRemoteClient | undefined
  const loadPluginInventory = vi.fn()
  const setPluginEnabled = vi.fn()
  const readsLoad = vi.fn()
  let readsStore: {
    providers: StoreApi<{ value: import('../src/services/bot-catalog').BotObject[] | null | undefined; loading: boolean }>
    localAgents: StoreApi<{ value: import('../src/services/bot-catalog').BotObject | null | undefined; loading: boolean }>
    usage: StoreApi<{ value: import('../src/services/bot-catalog').BotObject | null | undefined; loading: boolean }>
    load: typeof readsLoad
  } | null = null

  return {
    backListeners,
    appState,
    botStoreState,
    get botClient() {
      return botClient
    },
    set botClient(next: import('../src/services/bot-catalog').BotRemoteClient | undefined) {
      botClient = next
    },
    loadPluginInventory,
    setPluginEnabled,
    readsLoad,
    get readsStore() {
      return readsStore
    },
    set readsStore(next: typeof readsStore) {
      readsStore = next
    },
    triggerHardwareBack(): boolean {
      const listeners = [...backListeners]
      for (let i = listeners.length - 1; i >= 0; i -= 1) {
        if (listeners[i]?.()) return true
      }
      return false
    },
  }
})

const reactHarness = await vi.hoisted(async () => {
  const { createMountedHooks } = await import('./mounted-hooks')
  return createMountedHooks()
})

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useCallback: reactHarness.useCallback,
    useEffect: reactHarness.useEffect,
    useMemo: reactHarness.useMemo,
    useRef: reactHarness.useRef,
    useState: reactHarness.useState,
  }
})

vi.mock('react-native', () => ({
  BackHandler: {
    addEventListener(_event: string, listener: () => boolean) {
      mockEnv.backListeners.add(listener)
      return {
        remove() {
          mockEnv.backListeners.delete(listener)
        },
      }
    },
  },
}))

vi.mock('zustand', async importOriginal => {
  const actual = await importOriginal<typeof import('zustand')>()
  return {
    ...actual,
    useStore<TState, TSlice = TState>(
      store: { getState: () => TState },
      selector?: (state: TState) => TSlice,
    ) {
      const snapshot = store.getState()
      return selector ? selector(snapshot) : (snapshot as unknown as TSlice)
    },
  }
})

vi.mock('../src/services/plugin-inventory', () => ({
  loadPluginInventory: mockEnv.loadPluginInventory,
  setPluginEnabled: mockEnv.setPluginEnabled,
}))

vi.mock('../src/state/store', () => ({
  requireBotClient: () => {
    if (!mockEnv.botClient) throw new Error('no bot client')
    return mockEnv.botClient
  },
  useAppStore: (selector: (store: typeof mockEnv.appState) => unknown) => selector(mockEnv.appState),
}))

vi.mock('../src/state/bot-store', () => ({
  useBotTeamStore: Object.assign(
    (selector: (store: typeof mockEnv.botStoreState) => unknown) => selector(mockEnv.botStoreState),
    { getState: () => mockEnv.botStoreState },
  ),
}))

vi.mock('../src/screens/settings/settings-reads', () => ({
  useSettingsReads: () => ({
    bots: () => mockEnv.readsStore!,
  }),
}))

import { applyLanguagePreference } from '../src/locales/i18n'
import { parseBotState, type BotObject, type BotRemoteClient } from '../src/services/bot-catalog'
import type { PluginBundleView } from '../src/services/plugin-inventory'
import {
  useDsBotSettingsController,
  type UseDsBotSettingsControllerOptions,
} from '../src/screens/bot/ds-bot-settings/use-ds-bot-settings-controller'

function createFreshReads() {
  return {
    providers: createStore<{ value: BotObject[] | null | undefined; loading: boolean }>(() => ({
      value: undefined,
      loading: false,
    })),
    localAgents: createStore<{ value: BotObject | null | undefined; loading: boolean }>(() => ({
      value: undefined,
      loading: false,
    })),
    usage: createStore<{ value: BotObject | null | undefined; loading: boolean }>(() => ({
      value: undefined,
      loading: false,
    })),
    load: mockEnv.readsLoad,
  }
}

function makeBundle(overrides: Partial<PluginBundleView> = {}): PluginBundleView {
  return {
    name: 'ds-bot',
    title: 'DS Bot',
    version: '1.0.0',
    category: 'remote',
    official: true,
    available: true,
    enabled: false,
    readOnly: false,
    rows: [],
    ...overrides,
  }
}

function baseOptions(overrides: Partial<UseDsBotSettingsControllerOptions> = {}): UseDsBotSettingsControllerOptions {
  return {
    visible: true,
    onClose: vi.fn(),
    embedded: false,
    asScreen: false,
    active: true,
    scheme: 'light',
    highContrast: false,
    ...overrides,
  }
}

function mountController(initialOptions: UseDsBotSettingsControllerOptions) {
  let current = initialOptions
  const inst = reactHarness.mount(() => useDsBotSettingsController(current))
  return {
    get result() {
      if (inst.result === undefined) throw new Error('Expected controller result')
      return inst.result
    },
    update(patch: Partial<UseDsBotSettingsControllerOptions> = {}) {
      current = { ...current, ...patch }
      reactHarness.act(() => {
        reactHarness.triggerRender(inst)
      })
    },
    unmount() {
      reactHarness.act(() => {
        reactHarness.unmount(inst)
      })
    },
  }
}

function resetEnv() {
  reactHarness.unmountAll()
  mockEnv.backListeners.clear()
  mockEnv.appState.language = 'zh-CN'
  mockEnv.appState.connection = { phase: 'connected' }
  mockEnv.appState.selectedDevice = undefined
  mockEnv.botStoreState.state = parseBotState({
    bots: [{ id: 'chief', sessionId: 'chief', name: 'Chief', main: true }],
    rooms: [],
    mainBotId: 'chief',
  })
  mockEnv.botStoreState.loading = false
  mockEnv.botStoreState.busy = false
  mockEnv.botStoreState.error = undefined
  mockEnv.botStoreState.actionError = undefined
  mockEnv.botStoreState.refresh = vi.fn(async () => {})
  mockEnv.botStoreState.perform = vi.fn(async () => ({ ok: true }))
  mockEnv.botClient = undefined
  mockEnv.loadPluginInventory.mockReset()
  mockEnv.loadPluginInventory.mockResolvedValue({ bundles: [] })
  mockEnv.setPluginEnabled.mockReset()
  mockEnv.setPluginEnabled.mockResolvedValue(undefined)
  mockEnv.readsLoad.mockReset()
  mockEnv.readsStore = createFreshReads()
  applyLanguagePreference('zh-CN')
  vi.useRealTimers()
}

beforeEach(() => {
  resetEnv()
})

afterEach(() => {
  resetEnv()
})

describe('useDsBotSettingsController', () => {
  it('enforces single-flight ref lock on handleEnableDsBot and generation/unmount guards on checkDsBotPluginStatus', async () => {
    await runScenarios([
      {
        name: 'handleEnableDsBot ignores synchronous double-tap while in flight and unlocks after completion or error',
        run: async () => {
          const disabledBundle = makeBundle({ enabled: false })
          const enabledBundle = makeBundle({ enabled: true })
          const enableDeferred = createDeferred<void>()
          mockEnv.loadPluginInventory
            .mockResolvedValueOnce({ bundles: [disabledBundle] })
            .mockResolvedValueOnce({ bundles: [enabledBundle] })
          mockEnv.setPluginEnabled.mockReturnValueOnce(enableDeferred.promise)

          const ctrl = mountController(baseOptions())
          await vi.waitFor(() => {
            expect(ctrl.result.dsBotBundle?.enabled).toBe(false)
          })

          const p1 = ctrl.result.handleEnableDsBot()
          const p2 = ctrl.result.handleEnableDsBot()
          expect(mockEnv.setPluginEnabled).toHaveBeenCalledTimes(1)
          expect(ctrl.result.enablingPlugin).toBe(true)

          enableDeferred.resolve()
          await Promise.all([p1, p2])
          expect(ctrl.result.enablingPlugin).toBe(false)
          expect(ctrl.result.dsBotBundle?.enabled).toBe(true)

          // Subsequent call after error still unlocks cleanly.
          mockEnv.setPluginEnabled.mockRejectedValueOnce(new Error('enable failed'))
          await ctrl.result.handleEnableDsBot()
          expect(mockEnv.setPluginEnabled).toHaveBeenCalledTimes(2)
          expect(ctrl.result.enablingPlugin).toBe(false)
        },
      },
      {
        name: 'checkDsBotPluginStatus discards stale out-of-order responses, disconnect races, and post-unmount resolutions',
        run: async () => {
          const inv1 = createDeferred<{ bundles: PluginBundleView[] }>()
          const inv2 = createDeferred<{ bundles: PluginBundleView[] }>()
          const inv3 = createDeferred<{ bundles: PluginBundleView[] }>()
          mockEnv.loadPluginInventory
            .mockReturnValueOnce(inv1.promise)
            .mockReturnValueOnce(inv2.promise)
            .mockReturnValueOnce(inv3.promise)

          const ctrl = mountController(baseOptions())
          expect(ctrl.result.checkingPlugin).toBe(true)

          // Trigger a newer check while inv1 is still pending.
          const secondCheck = ctrl.result.checkDsBotPluginStatus()
          inv2.resolve({ bundles: [makeBundle({ version: '2.0.0', enabled: true })] })
          await secondCheck
          expect(ctrl.result.dsBotBundle?.version).toBe('2.0.0')
          expect(ctrl.result.checkingPlugin).toBe(false)

          // Stale inv1 resolves late -> must be discarded.
          inv1.resolve({ bundles: [makeBundle({ version: '1.0.0', enabled: false })] })
          await vi.waitFor(() => {
            expect(ctrl.result.dsBotBundle?.version).toBe('2.0.0')
          })

          // Disconnect while inv3 is pending -> clears bundle and ignores late inv3.
          const thirdCheck = ctrl.result.checkDsBotPluginStatus()
          expect(ctrl.result.checkingPlugin).toBe(true)
          mockEnv.appState.connection = { phase: 'idle' }
          ctrl.update()
          await vi.waitFor(() => {
            expect(ctrl.result.dsBotBundle).toBeNull()
            expect(ctrl.result.checkingPlugin).toBe(false)
          })
          inv3.resolve({ bundles: [makeBundle({ version: '3.0.0', enabled: true })] })
          await thirdCheck
          expect(ctrl.result.dsBotBundle).toBeNull()

          // Unmount while a check is in flight -> does not throw or update state.
          mockEnv.appState.connection = { phase: 'connected' }
          const inv4 = createDeferred<{ bundles: PluginBundleView[] }>()
          mockEnv.loadPluginInventory.mockReturnValueOnce(inv4.promise)
          ctrl.update()
          ctrl.unmount()
          inv4.resolve({ bundles: [makeBundle({ version: '4.0.0', enabled: true })] })
          await inv4.promise
          expect(ctrl.result.dsBotBundle).toBeNull()
        },
      },
    ], resetEnv)
  })

  it('polls usage every 2000ms while scanning and aborts/cleans up on tab switch, close, inactive, or unmount', async () => {
    await runScenarios([
      {
        name: 'usage polling ticks every 2000ms with AbortSignal and stops when leaving usage tab or closing',
        run: async () => {
          vi.useFakeTimers()
          const signals: AbortSignal[] = []
          const pendingTick = createDeferred<BotObject>()
          let callCount = 0
          const call = vi.fn((_method: string, _payload?: BotObject, signal?: AbortSignal) => {
            callCount += 1
            if (signal) signals.push(signal)
            if (callCount === 1) {
              return Promise.resolve({ scanning: true, rows: [] })
            }
            return pendingTick.promise
          })
          mockEnv.botClient = { call } as unknown as BotRemoteClient
          mockEnv.readsStore!.usage.setState({ value: { scanning: true, rows: [] }, loading: false })

          const ctrl = mountController(baseOptions({ initialTab: 'usage' }))
          expect(call).not.toHaveBeenCalled()

          await vi.advanceTimersByTimeAsync(1_999)
          expect(call).not.toHaveBeenCalled()

          await vi.advanceTimersByTimeAsync(1)
          expect(call).toHaveBeenCalledTimes(1)
          expect(signals[0]?.aborted).toBe(false)

          // Second tick starts at 4000ms and stays pending.
          await vi.advanceTimersByTimeAsync(2_000)
          expect(call).toHaveBeenCalledTimes(2)
          expect(signals[1]?.aborted).toBe(false)

          // Leaving usage tab aborts the in-flight signal and stops further timers.
          reactHarness.act(() => {
            ctrl.result.selectSubpage('general')
          })
          expect(signals[1]?.aborted).toBe(true)

          // Late response from aborted tick must not overwrite usage store.
          pendingTick.resolve({ scanning: false, rows: [['late', '2026-12-31', 1, 999, 1, 0]] })
          await Promise.resolve()
          expect(mockEnv.readsStore!.usage.getState().value).toEqual({ scanning: true, rows: [] })

          await vi.advanceTimersByTimeAsync(10_000)
          expect(call).toHaveBeenCalledTimes(2)
        },
      },
      {
        name: 'usage polling aborts on unmount and does not poll when inactive or scanning is false',
        run: async () => {
          vi.useFakeTimers()
          const signals: AbortSignal[] = []
          const call = vi.fn((_method: string, _payload?: BotObject, signal?: AbortSignal) => {
            if (signal) signals.push(signal)
            return new Promise<BotObject>(() => {})
          })
          mockEnv.botClient = { call } as unknown as BotRemoteClient
          mockEnv.readsStore!.usage.setState({ value: { scanning: true, rows: [] }, loading: false })

          const ctrl = mountController(baseOptions({ initialTab: 'usage', active: false }))
          await vi.advanceTimersByTimeAsync(5_000)
          expect(call).not.toHaveBeenCalled()

          ctrl.update({ active: true })
          await vi.advanceTimersByTimeAsync(2_000)
          expect(call).toHaveBeenCalledTimes(1)
          expect(signals[0]?.aborted).toBe(false)

          ctrl.unmount()
          expect(signals[0]?.aborted).toBe(true)
          expect(vi.getTimerCount()).toBe(0)
        },
      },
    ], resetEnv)
  })

  it('preserves Android BackHandler priority, 320ms unmount delay, setPref live guard, and language reactivity', async () => {
    await runScenarios([
      {
        name: 'embedded BackHandler pops subpage -> group -> unregisters at root, and respects controlled/inactive flags',
        run: () => {
          const onClose = vi.fn()
          const ctrl = mountController(baseOptions({ embedded: true, onClose }))
          expect(mockEnv.backListeners.size).toBe(0)

          reactHarness.act(() => {
            ctrl.result.selectGroup('basics')
          })
          expect(ctrl.result.activeGroup).toBe('basics')
          expect(mockEnv.backListeners.size).toBe(1)

          reactHarness.act(() => {
            ctrl.result.selectSubpage('models')
          })
          expect(ctrl.result.subpage).toBe('models')

          // 1st back pops subpage -> stays in group.
          reactHarness.act(() => {
            expect(mockEnv.triggerHardwareBack()).toBe(true)
          })
          expect(ctrl.result.subpage).toBeNull()
          expect(ctrl.result.activeGroup).toBe('basics')

          // 2nd back pops group -> returns to index and unregisters BackHandler.
          reactHarness.act(() => {
            expect(mockEnv.triggerHardwareBack()).toBe(true)
          })
          expect(ctrl.result.activeGroup).toBeNull()
          expect(mockEnv.backListeners.size).toBe(0)
          expect(onClose).not.toHaveBeenCalled()

          // handleBack at root invokes onClose.
          reactHarness.act(() => {
            ctrl.result.handleBack()
          })
          expect(onClose).toHaveBeenCalledTimes(1)

          // Controlled route never registers BackHandler.
          ctrl.update({ controlledTab: 'general', onSelectTab: vi.fn() })
          expect(mockEnv.backListeners.size).toBe(0)
        },
      },
      {
        name: 'contentMounted waits exactly 320ms after visible=false and cancels unmount when reopened early',
        run: () => {
          vi.useFakeTimers()
          const ctrl = mountController(baseOptions({ visible: true }))
          expect(ctrl.result.contentMounted).toBe(true)

          ctrl.update({ visible: false })
          reactHarness.act(() => {
            vi.advanceTimersByTime(319)
          })
          expect(ctrl.result.contentMounted).toBe(true)

          reactHarness.act(() => {
            vi.advanceTimersByTime(1)
          })
          expect(ctrl.result.contentMounted).toBe(false)

          // Reopen, close, and reopen at 200ms -> timer canceled.
          ctrl.update({ visible: true })
          expect(ctrl.result.contentMounted).toBe(true)
          ctrl.update({ visible: false })
          reactHarness.act(() => {
            vi.advanceTimersByTime(200)
          })
          ctrl.update({ visible: true })
          reactHarness.act(() => {
            vi.advanceTimersByTime(200)
          })
          expect(ctrl.result.contentMounted).toBe(true)
        },
      },
      {
        name: 'setPref guards preview mode and language change updates tabs and usageView immediately',
        run: async () => {
          mockEnv.botStoreState.state = undefined
          const ctrl = mountController(baseOptions())
          await ctrl.result.setPref({ thinking: false })
          expect(mockEnv.botStoreState.perform).not.toHaveBeenCalled()

          mockEnv.botStoreState.state = parseBotState({
            bots: [{ id: 'chief', sessionId: 'chief', name: 'Chief', main: true }],
            rooms: [],
            mainBotId: 'chief',
          })
          ctrl.update()
          await ctrl.result.setPref({ thinking: false })
          expect(mockEnv.botStoreState.perform).toHaveBeenCalledWith('set-prefs', { thinking: false })

          const zhFirstLabel = ctrl.result.tabs[0]?.label
          const zhRangeLabel = ctrl.result.usageView.rangeLabel
          applyLanguagePreference('en-US')
          mockEnv.appState.language = 'en-US'
          ctrl.update()
          expect(ctrl.result.tabs[0]?.label).not.toBe(zhFirstLabel)
          expect(ctrl.result.usageView.rangeLabel).not.toBe(zhRangeLabel)
        },
      },
    ], resetEnv)
  })
})
