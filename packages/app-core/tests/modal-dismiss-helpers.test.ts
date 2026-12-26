import { afterEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'

const mockEnv = vi.hoisted(() => {
  const platform: { OS: 'ios' | 'android' } = { OS: 'ios' }
  let reduceMotion = false
  return {
    platform,
    get reduceMotion() {
      return reduceMotion
    },
    set reduceMotion(next: boolean) {
      reduceMotion = next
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
    useCallback: <T,>(fn: T) => fn,
    useEffect: reactHarness.useEffect,
    useMemo: reactHarness.useMemo,
    useRef: reactHarness.useRef,
    useState: reactHarness.useState,
  }
})

vi.mock('react-native', () => {
  class MockAnimatedValue {
    value: number
    interpolateCalls = 0
    constructor(initial: number) {
      this.value = initial
    }
    setValue(next: number) {
      this.value = next
    }
    stopAnimation(cb?: (value: number) => void) {
      cb?.(this.value)
    }
    interpolate(config: { inputRange: number[]; outputRange: number[] }) {
      this.interpolateCalls += 1
      return { value: this, config, id: this.interpolateCalls }
    }
  }

  return {
    Animated: {
      Value: MockAnimatedValue,
      timing(value: MockAnimatedValue, config: { toValue: number; duration: number }) {
        let timer: ReturnType<typeof setTimeout> | undefined
        return {
          start() {
            timer = setTimeout(() => {
              timer = undefined
              value.setValue(config.toValue)
            }, config.duration)
          },
          stop() {
            if (timer !== undefined) {
              clearTimeout(timer)
              timer = undefined
            }
          },
        }
      },
    },
    Easing: {
      cubic: (t: number) => t,
      out: (fn: (t: number) => number) => fn,
    },
    Platform: mockEnv.platform,
    Pressable: 'Pressable',
    Text: 'Text',
  }
})

vi.mock('../src/ui/use-reduce-motion', () => ({
  useReduceMotion: () => mockEnv.reduceMotion,
}))

import { MenuActionRow } from '../src/ui/menu-row'
import { nextModalDismissPhase, type ModalDismissPhase } from '../src/ui/motion'
import {
  useNativeModalDismiss,
  type UseNativeModalDismissOptions,
} from '../src/ui/use-native-modal-dismiss'
import { usePopoverEntranceAnimation } from '../src/ui/use-popover-entrance-animation'

function mountDismissHook(initialOptions: UseNativeModalDismissOptions) {
  let current = initialOptions
  const inst = reactHarness.mount(() => useNativeModalDismiss(current))
  return {
    get result() {
      if (inst.result === undefined) throw new Error('Expected hook result')
      return inst.result
    },
    update(patch: Partial<UseNativeModalDismissOptions>) {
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

afterEach(() => {
  reactHarness.unmountAll()
  mockEnv.platform.OS = 'ios'
  mockEnv.reduceMotion = false
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('modal dismiss phase, hook runtime invariants, and menu row helpers', () => {
  it('nextModalDismissPhase handles iOS dismiss, reopen guard, and Android immediate unmount', async () => {
    await runScenarios([
      {
        name: 'opening from unmounted transitions to open on both platforms and stays open while visible',
        run: () => {
          expect(nextModalDismissPhase('unmounted', true, true)).toBe('open')
          expect(nextModalDismissPhase('unmounted', true, false)).toBe('open')
          expect(nextModalDismissPhase('open', true, true)).toBe('open')
          expect(nextModalDismissPhase('open', true, false)).toBe('open')
        },
      },
      {
        name: 'iOS close enters dismissing and guards reopen until native dismissal settles to unmounted',
        run: () => {
          expect(nextModalDismissPhase('open', false, true)).toBe('dismissing')
          expect(nextModalDismissPhase('dismissing', false, true)).toBe('dismissing')
          // Reopen guard: visible=true while dismissing must stay dismissing until settled.
          expect(nextModalDismissPhase('dismissing', true, true)).toBe('dismissing')
          expect(nextModalDismissPhase('dismissing', true, false)).toBe('dismissing')
          // Once settled to unmounted, visible=true opens cleanly.
          expect(nextModalDismissPhase('unmounted', true, true)).toBe('open')
        },
      },
      {
        name: 'Android close unmounts immediately without entering dismissing',
        run: () => {
          expect(nextModalDismissPhase('open', false, false)).toBe('unmounted')
          expect(nextModalDismissPhase('open', false)).toBe('unmounted')
          expect(nextModalDismissPhase('unmounted', false, false)).toBe('unmounted')
          expect(nextModalDismissPhase('unmounted', false, true)).toBe('unmounted')
        },
      },
    ])
  })

  it('useNativeModalDismiss enforces unmount timer cleanup, try/finally onDismiss guarantee, and Android semantics', async () => {
    await runScenarios([
      {
        name: 'unmounting while dismissing clears fallback timer and suppresses late callbacks',
        run: () => {
          mockEnv.platform.OS = 'ios'
          vi.useFakeTimers()
          const onDismiss = vi.fn<() => void>()
          const onNativeDismissSettled = vi.fn<() => void>()

          const hook = mountDismissHook({
            visible: true,
            fallbackMs: 180,
            onDismiss,
            onNativeDismissSettled,
          })
          expect(hook.result.phase).toBe('open')

          hook.update({ visible: false })
          expect(hook.result.phase).toBe('dismissing')
          expect(vi.getTimerCount()).toBe(1)

          hook.unmount()
          expect(vi.getTimerCount()).toBe(0)

          reactHarness.act(() => {
            vi.advanceTimersByTime(500)
          })
          expect(onNativeDismissSettled).not.toHaveBeenCalled()
          expect(onDismiss).not.toHaveBeenCalled()
        },
      },
      {
        name: 'when onNativeDismissSettled throws, finally still invokes onDismiss, unmounts, and clears fallback timer',
        run: () => {
          mockEnv.platform.OS = 'ios'
          vi.useFakeTimers()
          const onDismiss = vi.fn<() => void>()
          const onNativeDismissSettled = vi.fn<() => void>(() => {
            throw new Error('settled callback failed')
          })

          const hook = mountDismissHook({
            visible: true,
            fallbackMs: 180,
            onDismiss,
            onNativeDismissSettled,
          })
          hook.update({ visible: false })
          expect(hook.result.phase).toBe('dismissing')
          expect(vi.getTimerCount()).toBe(1)

          expect(() => {
            reactHarness.act(() => {
              hook.result.handleModalDismiss?.()
            })
          }).toThrow('settled callback failed')

          expect(onNativeDismissSettled).toHaveBeenCalledTimes(1)
          expect(onDismiss).toHaveBeenCalledTimes(1)
          expect(hook.result.phase).toBe('unmounted')
          expect(hook.result.mounted).toBe(false)
          expect(vi.getTimerCount()).toBe(0)
        },
      },
      {
        name: 'Android open -> unmounted triggers onDismiss once and never triggers onNativeDismissSettled',
        run: () => {
          mockEnv.platform.OS = 'android'
          vi.useFakeTimers()
          const onDismiss = vi.fn<() => void>()
          const onNativeDismissSettled = vi.fn<() => void>()

          const hook = mountDismissHook({
            visible: true,
            fallbackMs: 180,
            onDismiss,
            onNativeDismissSettled,
          })
          expect(hook.result.phase).toBe('open')
          expect(hook.result.mounted).toBe(true)

          hook.update({ visible: false })
          expect(hook.result.phase).toBe('unmounted')
          expect(hook.result.mounted).toBe(false)
          expect(onDismiss).toHaveBeenCalledTimes(1)
          expect(onNativeDismissSettled).not.toHaveBeenCalled()
          expect(vi.getTimerCount()).toBe(0)
        },
      },
    ], () => {
      reactHarness.unmountAll()
      mockEnv.platform.OS = 'ios'
      vi.useRealTimers()
    })
  })

  it('usePopoverEntranceAnimation memoizes scale interpolation across re-renders', () => {
    vi.useFakeTimers()
    let visible = false
    let phase: ModalDismissPhase = 'unmounted'
    const inst = reactHarness.mount(() =>
      usePopoverEntranceAnimation(visible, phase, { durationMs: 160, initialScale: 0.92 }),
    )
    const initialScaleRef = inst.result?.scale

    // Re-rendering while closed must not allocate a new AnimatedInterpolation.
    reactHarness.act(() => {
      reactHarness.triggerRender(inst)
    })
    expect(inst.result?.scale).toBe(initialScaleRef)

    // Opening and re-rendering while open keeps the exact same memoized scale reference.
    visible = true
    phase = 'open'
    reactHarness.act(() => {
      reactHarness.triggerRender(inst)
    })
    expect(inst.result?.scale).toBe(initialScaleRef)
    reactHarness.act(() => {
      reactHarness.triggerRender(inst)
    })
    expect(inst.result?.scale).toBe(initialScaleRef)
  })

  it('MenuActionRow forwards selected to accessibilityState only when provided', () => {
    const plain = MenuActionRow({
      label: 'Archive',
      onPress: () => undefined,
    }) as { props: { accessibilityState: Record<string, unknown> } }
    expect(plain.props.accessibilityState).toEqual({ disabled: false })

    const selectedRow = MenuActionRow({
      label: 'Filter A',
      selected: true,
      onPress: () => undefined,
    }) as { props: { accessibilityState: Record<string, unknown> } }
    expect(selectedRow.props.accessibilityState).toEqual({ disabled: false, selected: true })

    const unselectedRow = MenuActionRow({
      label: 'Filter B',
      selected: false,
      disabled: true,
      onPress: () => undefined,
    }) as { props: { accessibilityState: Record<string, unknown> } }
    expect(unselectedRow.props.accessibilityState).toEqual({ disabled: true, selected: false })
  })
})
