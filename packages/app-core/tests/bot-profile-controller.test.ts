import { afterEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { createDeferred } from './deferred'

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

const mockEnv = vi.hoisted(() => {
  const platform: { OS: 'ios' | 'android' } = { OS: 'ios' }
  const backListeners = new Set<() => boolean>()
  let reduceMotion = false
  let screenWidth = 390
  return {
    platform,
    backListeners,
    get reduceMotion() {
      return reduceMotion
    },
    set reduceMotion(next: boolean) {
      reduceMotion = next
    },
    get screenWidth() {
      return screenWidth
    },
    set screenWidth(next: number) {
      screenWidth = next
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

vi.mock('react-native', () => {
  class MockAnimatedValue {
    value: number
    constructor(initial: number) {
      this.value = initial
    }
    setValue(next: number) {
      this.value = next
    }
    interpolate(config: { inputRange: number[]; outputRange: number[]; extrapolate?: string }) {
      return { value: this, config }
    }
  }

  return {
    Animated: {
      Value: MockAnimatedValue,
      timing(value: MockAnimatedValue, config: { toValue: number; duration: number }) {
        let timer: ReturnType<typeof setTimeout> | undefined
        let callback: ((result: { finished: boolean }) => void) | undefined
        let settled = false
        return {
          start(cb?: (result: { finished: boolean }) => void) {
            callback = cb
            settled = false
            timer = setTimeout(() => {
              timer = undefined
              if (settled) return
              settled = true
              value.setValue(config.toValue)
              callback?.({ finished: true })
            }, config.duration)
          },
          stop() {
            if (timer !== undefined) {
              clearTimeout(timer)
              timer = undefined
            }
            if (!settled) {
              settled = true
              callback?.({ finished: false })
            }
          },
        }
      },
    },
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
    Dimensions: {
      get: () => ({ width: mockEnv.screenWidth, height: 844 }),
    },
    Easing: {
      cubic: (t: number) => t,
      in: (fn: (t: number) => number) => fn,
      out: (fn: (t: number) => number) => fn,
    },
    Platform: mockEnv.platform,
  }
})

vi.mock('../src/ui/use-reduce-motion', () => ({
  useReduceMotion: () => mockEnv.reduceMotion,
}))

import {
  useBotProfileController,
  type UseBotProfileControllerOptions,
} from '../src/screens/bot/use-bot-profile-controller'
import type { BotEntry, BotRemoteClient, BotRoom, BotState } from '../src/services/bot-catalog'

function makeBot(overrides: Partial<BotEntry> = {}): BotEntry {
  return {
    id: 'bot-1',
    sessionId: 'sess-main',
    parts: ['sess-part-1'],
    name: 'Chief',
    role: 'Lead',
    instructions: '',
    model: 'openai/gpt-5',
    effort: '',
    main: true,
    ...overrides,
  }
}

function makeRoom(overrides: Partial<BotRoom> = {}): BotRoom {
  return {
    id: 'room-1',
    sessionId: 'room-sess-1',
    ownParts: ['room-part-1'],
    name: 'Design Room',
    members: ['bot-1'],
    notice: '',
    admin: '',
    ...overrides,
  }
}

function makeState(overrides: Partial<BotState> = {}): BotState {
  return {
    mainBotId: 'bot-1',
    bots: [makeBot()],
    rooms: [makeRoom()],
    agents: [],
    exchangeTurns: {},
    btwCards: {},
    btwSupported: true,
    sideChats: {},
    activity: {},
    work: {
      bots: {},
      rooms: {},
      waiting: {},
      turns: {},
      steered: {},
    },
    questions: {},
    views: {},
    closedCards: {},
    imVia: {},
    connectorRequests: {},
    mailRequests: {},
    memory: true,
    approvals: [],
    models: [],
    defaultModel: 'openai/gpt-5',
    ...overrides,
  }
}

function mountController(initialOptions: UseBotProfileControllerOptions) {
  let current = initialOptions
  const inst = reactHarness.mount(() => useBotProfileController(current))
  return {
    get result() {
      if (inst.result === undefined) throw new Error('Expected controller result')
      return inst.result
    },
    update(patch: Partial<UseBotProfileControllerOptions>) {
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

function advanceTimers(ms: number) {
  reactHarness.act(() => {
    vi.advanceTimersByTime(ms)
  })
}

afterEach(() => {
  reactHarness.unmountAll()
  mockEnv.platform.OS = 'ios'
  mockEnv.reduceMotion = false
  mockEnv.screenWidth = 390
  mockEnv.backListeners.clear()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('useBotProfileController', () => {
  it('enforces iOS 5-phase SheetPhase transitions, 180ms fallback, reopen guard, and Android immediate unmount', async () => {
    const resetEnv = () => {
      reactHarness.unmountAll()
      mockEnv.platform.OS = 'ios'
      mockEnv.reduceMotion = false
      mockEnv.backListeners.clear()
      vi.useRealTimers()
    }

    await runScenarios([
      {
        name: 'iOS closing -> dismissing -> unmounted atomically settles on native onDismiss and runs queued action before onDismiss',
        run: () => {
          mockEnv.platform.OS = 'ios'
          vi.useFakeTimers()
          const order: string[] = []
          const onClose = vi.fn(() => order.push('onClose'))
          const onDismiss = vi.fn(() => order.push('onDismiss'))
          const bot = makeBot()

          const ctrl = mountController({
            visible: true,
            covered: false,
            bot,
            state: makeState(),
            onClose,
            onDismiss,
          })
          expect(ctrl.result.phase).toBe('opening')

          advanceTimers(250)
          expect(ctrl.result.phase).toBe('open')

          // Queue a deferred action through runAfterClose and start closing.
          reactHarness.act(() => {
            ctrl.result.runAfterClose(() => order.push('queuedAction'))
          })
          expect(order).toEqual(['onClose'])

          ctrl.update({ visible: false, bot: undefined })
          expect(ctrl.result.phase).toBe('closing')
          // Target snapshot is retained while closing animation plays.
          expect(ctrl.result.bot?.id).toBe('bot-1')

          // After 210ms slide-out, iOS transitions directly to `dismissing` (never `unmounted`).
          advanceTimers(210)
          expect(ctrl.result.phase).toBe('dismissing')
          expect(onDismiss).not.toHaveBeenCalled()
          // Both the 180ms native-dismiss fallback timer and the modal action queue fallback timer are active.
          expect(vi.getTimerCount()).toBe(2)

          // Native Modal onDismiss settles immediately, clears fallback timer and retained target,
          // and runs queued action before onDismiss.
          reactHarness.act(() => {
            ctrl.result.settleNativeDismiss()
          })
          expect(ctrl.result.phase).toBe('unmounted')
          expect(ctrl.result.bot).toBeUndefined()
          expect(vi.getTimerCount()).toBe(0)
          expect(order).toEqual(['onClose', 'queuedAction', 'onDismiss'])

          // Late duplicate settleNativeDismiss is a no-op.
          reactHarness.act(() => {
            ctrl.result.settleNativeDismiss()
          })
          expect(onDismiss).toHaveBeenCalledTimes(1)
        },
      },
      {
        name: 'iOS 180ms fallback settles dismissing when native onDismiss never fires, and unmount cancels timer cleanly',
        run: () => {
          mockEnv.platform.OS = 'ios'
          vi.useFakeTimers()
          const onDismiss = vi.fn()
          const bot = makeBot()

          const ctrl = mountController({
            visible: true,
            covered: false,
            bot,
            state: makeState(),
            onClose: vi.fn(),
            onDismiss,
          })
          advanceTimers(250)
          ctrl.update({ visible: false, bot: undefined })
          advanceTimers(210)
          expect(ctrl.result.phase).toBe('dismissing')

          advanceTimers(179)
          expect(ctrl.result.phase).toBe('dismissing')
          expect(onDismiss).not.toHaveBeenCalled()

          advanceTimers(1)
          expect(ctrl.result.phase).toBe('unmounted')
          expect(ctrl.result.bot).toBeUndefined()
          expect(onDismiss).toHaveBeenCalledTimes(1)

          // Second open/close cycle: unmount while dismissing must clear the 180ms timer.
          ctrl.update({ visible: true, bot })
          advanceTimers(250)
          ctrl.update({ visible: false, bot: undefined })
          advanceTimers(210)
          expect(ctrl.result.phase).toBe('dismissing')
          expect(vi.getTimerCount()).toBe(1)

          ctrl.unmount()
          expect(vi.getTimerCount()).toBe(0)
          advanceTimers(500)
          expect(onDismiss).toHaveBeenCalledTimes(1)
        },
      },
      {
        name: 'iOS reopen guard holds dismissing until native settle, then reopens cleanly without stale timer firing',
        run: () => {
          mockEnv.platform.OS = 'ios'
          vi.useFakeTimers()
          const onDismiss = vi.fn()
          const bot = makeBot()

          const ctrl = mountController({
            visible: true,
            covered: false,
            bot,
            state: makeState(),
            onClose: vi.fn(),
            onDismiss,
          })
          advanceTimers(250)

          // Start closing and finish 210ms exit -> dismissing.
          ctrl.update({ visible: false, bot: undefined })
          advanceTimers(210)
          expect(ctrl.result.phase).toBe('dismissing')

          // Reopen request while dismissing must stay in `dismissing` until native settle.
          ctrl.update({ visible: true, bot })
          expect(ctrl.result.phase).toBe('dismissing')
          expect(onDismiss).not.toHaveBeenCalled()

          // Once native Modal finishes dismissing, phase settles through `unmounted` and immediately opens.
          reactHarness.act(() => {
            ctrl.result.settleNativeDismiss()
          })
          expect(onDismiss).toHaveBeenCalledTimes(1)
          expect(ctrl.result.phase).toBe('opening')
          expect(ctrl.result.bot?.id).toBe('bot-1')

          // Advancing past 250ms opens cleanly and does not trigger any stale fallback onDismiss.
          advanceTimers(300)
          expect(ctrl.result.phase).toBe('open')
          expect(ctrl.result.bot?.id).toBe('bot-1')
          expect(onDismiss).toHaveBeenCalledTimes(1)
        },
      },
      {
        name: 'iOS try/finally still invokes onDismiss when queued runAfterClose action throws',
        run: () => {
          mockEnv.platform.OS = 'ios'
          vi.useFakeTimers()
          const onDismiss = vi.fn()
          const ctrl = mountController({
            visible: true,
            covered: false,
            bot: makeBot(),
            state: makeState(),
            onClose: vi.fn(),
            onDismiss,
          })
          advanceTimers(250)
          reactHarness.act(() => {
            ctrl.result.runAfterClose(() => {
              throw new Error('queued action failed')
            })
          })
          ctrl.update({ visible: false, bot: undefined })
          advanceTimers(210)
          expect(ctrl.result.phase).toBe('dismissing')

          expect(() => {
            reactHarness.act(() => {
              ctrl.result.settleNativeDismiss()
            })
          }).toThrow('queued action failed')
          expect(ctrl.result.phase).toBe('unmounted')
          expect(onDismiss).toHaveBeenCalledTimes(1)
          expect(vi.getTimerCount()).toBe(0)
        },
      },
      {
        name: 'Android unmounts immediately after exit animation without dismissing and runs runAfterClose synchronously',
        run: () => {
          mockEnv.platform.OS = 'android'
          vi.useFakeTimers()
          const order: string[] = []
          const onClose = vi.fn(() => order.push('onClose'))
          const onDismiss = vi.fn(() => order.push('onDismiss'))

          const ctrl = mountController({
            visible: true,
            covered: false,
            bot: makeBot(),
            state: makeState(),
            onClose,
            onDismiss,
          })
          advanceTimers(250)
          expect(ctrl.result.phase).toBe('open')

          reactHarness.act(() => {
            ctrl.result.runAfterClose(() => order.push('queuedAction'))
          })
          // Android does not wait for Modal.onDismiss; queued action executes immediately after onClose.
          expect(order).toEqual(['onClose', 'queuedAction'])

          ctrl.update({ visible: false, bot: undefined })
          expect(ctrl.result.phase).toBe('closing')
          advanceTimers(210)

          expect(ctrl.result.phase).toBe('unmounted')
          expect(ctrl.result.bot).toBeUndefined()
          expect(onDismiss).toHaveBeenCalledTimes(1)
          expect(vi.getTimerCount()).toBe(0)
        },
      },
    ], resetEnv)
  })

  it('enforces handleBack priority, covered BackHandler interception, and sub-page animation sequence guard', async () => {
    const resetEnv = () => {
      reactHarness.unmountAll()
      mockEnv.platform.OS = 'android'
      mockEnv.reduceMotion = false
      mockEnv.backListeners.clear()
      vi.useRealTimers()
    }

    await runScenarios([
      {
        name: 'handleBack closes moreOpen -> subPage -> onClose in priority order and respects covered flag',
        run: () => {
          mockEnv.platform.OS = 'android'
          vi.useFakeTimers()
          const onClose = vi.fn()

          const ctrl = mountController({
            visible: true,
            covered: false,
            bot: makeBot(),
            state: makeState(),
            onClose,
          })
          expect(mockEnv.backListeners.size).toBe(1)

          reactHarness.act(() => {
            ctrl.result.openSubPage('memory')
            ctrl.result.setMoreOpen(true)
          })
          expect(ctrl.result.moreOpen).toBe(true)
          expect(ctrl.result.mountedSubPage).toBe('memory')

          // 1st back closes popover menu first.
          reactHarness.act(() => {
            expect(mockEnv.triggerHardwareBack()).toBe(true)
          })
          expect(ctrl.result.moreOpen).toBe(false)
          expect(ctrl.result.mountedSubPage).toBe('memory')
          expect(onClose).not.toHaveBeenCalled()

          // 2nd back closes active sub-page.
          reactHarness.act(() => {
            expect(mockEnv.triggerHardwareBack()).toBe(true)
          })
          advanceTimers(200)
          expect(ctrl.result.mountedSubPage).toBeNull()
          expect(onClose).not.toHaveBeenCalled()

          // Covered page unregisters hardwareBackPress listener.
          ctrl.update({ covered: true })
          expect(mockEnv.backListeners.size).toBe(0)
          expect(mockEnv.triggerHardwareBack()).toBe(false)
          expect(onClose).not.toHaveBeenCalled()

          // Uncovering re-registers listener; 3rd back calls onClose.
          ctrl.update({ covered: false })
          expect(mockEnv.backListeners.size).toBe(1)
          reactHarness.act(() => {
            expect(mockEnv.triggerHardwareBack()).toBe(true)
          })
          expect(onClose).toHaveBeenCalledTimes(1)
        },
      },
      {
        name: 'openSubPage/closeSubPage sequence guard prevents stale close animation from unmounting newly opened sub-page',
        run: () => {
          mockEnv.platform.OS = 'android'
          vi.useFakeTimers()
          const ctrl = mountController({
            visible: true,
            covered: false,
            bot: makeBot(),
            state: makeState(),
            onClose: vi.fn(),
          })

          reactHarness.act(() => {
            ctrl.result.openSubPage('memory')
          })
          advanceTimers(240)
          expect(ctrl.result.mountedSubPage).toBe('memory')

          // Start closing `memory` (200ms), then immediately open `usage` before close finishes.
          reactHarness.act(() => {
            ctrl.result.closeSubPage()
            ctrl.result.openSubPage('usage')
          })
          expect(ctrl.result.mountedSubPage).toBe('usage')

          // Even after advancing past both durations, stale close callback must not clear `usage`.
          advanceTimers(250)
          expect(ctrl.result.mountedSubPage).toBe('usage')
        },
      },
      {
        name: 'reduced motion opens and closes sub-pages immediately without timers',
        run: () => {
          mockEnv.platform.OS = 'android'
          mockEnv.reduceMotion = true
          vi.useFakeTimers()
          const ctrl = mountController({
            visible: true,
            covered: false,
            bot: makeBot(),
            state: makeState(),
            onClose: vi.fn(),
          })
          advanceTimers(150)

          reactHarness.act(() => {
            ctrl.result.openSubPage('schedules', true)
          })
          expect(ctrl.result.mountedSubPage).toBe('schedules')
          expect(ctrl.result.schedulesStartCreating).toBe(true)

          reactHarness.act(() => {
            ctrl.result.closeSubPage()
          })
          expect(ctrl.result.mountedSubPage).toBeNull()
        },
      },
    ], resetEnv)
  })

  it('guards reloadSchedules, loadFullUsage, and memory-view against out-of-order, failed, and post-close/unmount responses', async () => {
    const resetEnv = () => {
      reactHarness.unmountAll()
      mockEnv.platform.OS = 'android'
      mockEnv.reduceMotion = false
      mockEnv.backListeners.clear()
      vi.useRealTimers()
    }

    await runScenarios([
      {
        name: 'reloadSchedules ignores stale out-of-order responses and falls back to empty array on error',
        run: async () => {
          const sched1 = createDeferred<unknown>()
          const sched2 = createDeferred<unknown>()
          const sched3 = createDeferred<unknown>()
          const scheduleQueue = [sched1, sched2, sched3]
          const client = {
            call: vi.fn((method: string) => {
              if (method === 'schedules') return scheduleQueue.shift()!.promise
              if (method === 'memory-view') return Promise.resolve({ entries: [{ id: 'm1' }, { id: 'm2' }] })
              return Promise.resolve({ rows: [] })
            }),
          } as unknown as BotRemoteClient

          const ctrl = mountController({
            visible: true,
            covered: false,
            bot: makeBot(),
            state: makeState(),
            client,
            onClose: vi.fn(),
          })
          expect(ctrl.result.schedulesLoading).toBe(true)

          // Trigger a second reload while the first is still in flight.
          reactHarness.act(() => {
            ctrl.result.reloadSchedules()
          })

          // Second request resolves first -> updates state and clears loading.
          sched2.resolve({ tasks: [{ id: 'task-fresh', botId: 'bot-1' }] })
          await flushMicrotasks()
          expect(ctrl.result.botSchedules.map(t => t.id)).toEqual(['task-fresh'])
          expect(ctrl.result.schedulesLoading).toBe(false)

          // First request resolves late -> must be ignored.
          sched1.resolve({ tasks: [{ id: 'task-stale', botId: 'bot-1' }] })
          await flushMicrotasks()
          expect(ctrl.result.botSchedules.map(t => t.id)).toEqual(['task-fresh'])

          // Third reload fails -> resets schedulesData to [] and clears loading.
          reactHarness.act(() => {
            ctrl.result.reloadSchedules()
          })
          expect(ctrl.result.schedulesLoading).toBe(true)
          sched3.reject(new Error('network error'))
          await flushMicrotasks()
          expect(ctrl.result.botSchedules).toEqual([])
          expect(ctrl.result.schedulesLoading).toBe(false)
          expect(ctrl.result.memoryCount).toBe(2)
        },
      },
      {
        name: 'loadFullUsage ignores stale out-of-order responses, falls back to null on error, and cancels on close/unmount',
        run: async () => {
          const usage1 = createDeferred<unknown>()
          const usage2 = createDeferred<unknown>()
          const usage3 = createDeferred<unknown>()
          const usageQueue = [usage1, usage2, usage3]
          const client = {
            call: vi.fn((method: string) => {
              if (method === 'usage') return usageQueue.shift()!.promise
              if (method === 'schedules') return Promise.resolve({ tasks: [] })
              return Promise.resolve({ entries: [] })
            }),
          } as unknown as BotRemoteClient

          const ctrl = mountController({
            visible: true,
            covered: false,
            bot: makeBot(),
            state: makeState(),
            client,
            onClose: vi.fn(),
          })
          expect(ctrl.result.usageLoading).toBe(true)

          // Trigger a newer usage request while usage1 is still pending.
          reactHarness.act(() => {
            ctrl.result.loadFullUsage()
          })
          expect(ctrl.result.usageLoading).toBe(true)

          // Stale usage1 fails first -> must NOT clear usageLoading while usage2 is still pending.
          usage1.reject(new Error('stale failure'))
          await flushMicrotasks()
          expect(ctrl.result.usageLoading).toBe(true)

          // Fresh usage2 resolves -> sets usageData and clears loading.
          usage2.resolve({ rows: [['Chief', '2026-12-01', 1, 10, 5, 0]] })
          await flushMicrotasks()
          expect(ctrl.result.usageData).toEqual({ rows: [['Chief', '2026-12-01', 1, 10, 5, 0]] })
          expect(ctrl.result.usageLoading).toBe(false)

          // Start usage3, then close before it resolves -> loading clears and late resolution is ignored.
          reactHarness.act(() => {
            ctrl.result.loadFullUsage()
          })
          expect(ctrl.result.usageLoading).toBe(true)
          ctrl.update({ visible: false })
          expect(ctrl.result.usageLoading).toBe(false)

          usage3.resolve({ rows: [['Chief', '2026-12-09', 9, 999, 999, 0]] })
          await flushMicrotasks()
          expect(ctrl.result.usageData).toEqual({ rows: [['Chief', '2026-12-01', 1, 10, 5, 0]] })
        },
      },
      {
        name: 'memory-view cancels on target switch/unmount, falls back to 0 on error, and skips RPC when state.memory is false',
        run: async () => {
          const mem1 = createDeferred<unknown>()
          const mem2 = createDeferred<unknown>()
          const memQueue = [mem1, mem2]
          const call = vi.fn((method: string) => {
            if (method === 'memory-view') return memQueue.shift()!.promise
            if (method === 'schedules') return Promise.resolve({ tasks: [] })
            return Promise.resolve({ rows: [] })
          })
          const client = { call } as unknown as BotRemoteClient

          const bot1 = makeBot({ id: 'bot-1' })
          const room1 = makeRoom({ id: 'room-1' })
          const ctrl = mountController({
            visible: true,
            covered: false,
            bot: bot1,
            state: makeState(),
            client,
            onClose: vi.fn(),
          })
          expect(ctrl.result.memoryCount).toBeNull()

          // Switch target from bot-1 to room-1 before mem1 resolves.
          ctrl.update({ bot: undefined, room: room1 })
          expect(call).toHaveBeenCalledWith('memory-view', { roomId: 'room-1' })

          // Late mem1 response for bot-1 must be ignored.
          mem1.resolve({ entries: [{ id: 'stale' }, { id: 'stale2' }, { id: 'stale3' }] })
          await flushMicrotasks()
          expect(ctrl.result.memoryCount).toBeNull()

          // mem2 fails -> falls back to 0.
          mem2.reject(new Error('rpc failed'))
          await flushMicrotasks()
          expect(ctrl.result.memoryCount).toBe(0)

          // state.memory === false sets 0 without calling memory-view again.
          const memCallsBefore = call.mock.calls.filter(args => args[0] === 'memory-view').length
          ctrl.update({ state: makeState({ memory: false }) })
          expect(ctrl.result.memoryCount).toBe(0)
          expect(call.mock.calls.filter(args => args[0] === 'memory-view').length).toBe(memCallsBefore)
        },
      },
      {
        name: 'unmounting while schedules and usage requests are pending suppresses all late updates',
        run: async () => {
          const sched = createDeferred<unknown>()
          const usage = createDeferred<unknown>()
          const client = {
            call: vi.fn((method: string) => {
              if (method === 'schedules') return sched.promise
              if (method === 'usage') return usage.promise
              return Promise.resolve({ entries: [] })
            }),
          } as unknown as BotRemoteClient

          const ctrl = mountController({
            visible: true,
            covered: false,
            bot: makeBot(),
            state: makeState(),
            client,
            onClose: vi.fn(),
          })
          expect(ctrl.result.schedulesLoading).toBe(true)
          expect(ctrl.result.usageLoading).toBe(true)

          ctrl.unmount()
          sched.resolve({ tasks: [{ id: 'late', botId: 'bot-1' }] })
          usage.resolve({ rows: [['Chief', '2026-12-01', 1, 10, 5, 0]] })
          await flushMicrotasks()
          // No errors thrown and unmounted state remained untouched.
          expect(ctrl.result.botSchedules).toEqual([])
          expect(ctrl.result.usageData).toBeNull()
        },
      },
    ], resetEnv)
  })
})
