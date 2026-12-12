import { afterEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'

type EffectSlot = {
  fn: () => void | (() => void)
  deps: readonly unknown[] | undefined
  pending: boolean
  cleanup?: () => void
}

type MemoSlot = {
  value: unknown
  deps: readonly unknown[] | undefined
}

type HookInstance<T> = {
  render: () => T
  result: T | undefined
  states: unknown[]
  refs: Array<{ current: unknown }>
  effects: Array<EffectSlot | undefined>
  memos: Array<MemoSlot | undefined>
  mounted: boolean
  dirty: boolean
}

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

const reactHarness = vi.hoisted(() => {
  const instances: Array<HookInstance<unknown>> = []
  let activeInstance: HookInstance<unknown> | null = null
  let stateIndex = 0
  let refIndex = 0
  let effectIndex = 0
  let memoIndex = 0
  let batchDepth = 0

  function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
    return prev === undefined
      || next === undefined
      || prev.length !== next.length
      || next.some((dep, i) => !Object.is(dep, prev[i]))
  }

  function requireInstance(hookName: string): HookInstance<unknown> {
    if (activeInstance === null) {
      throw new Error(`${hookName} called outside render`)
    }
    return activeInstance
  }

  function flush() {
    for (let pass = 0; pass < 50; pass += 1) {
      let didWork = false
      for (const inst of [...instances]) {
        if (!inst.mounted || !inst.dirty) continue
        didWork = true
        inst.dirty = false
        activeInstance = inst
        stateIndex = 0
        refIndex = 0
        effectIndex = 0
        memoIndex = 0
        try {
          inst.result = inst.render()
        } finally {
          activeInstance = null
        }
      }

      const pendingEffects: Array<{ inst: HookInstance<unknown>; slot: EffectSlot; prevCleanup?: () => void }> = []
      for (const inst of [...instances]) {
        if (!inst.mounted) continue
        for (const slot of inst.effects) {
          if (slot && slot.pending) {
            didWork = true
            slot.pending = false
            pendingEffects.push({ inst, slot, prevCleanup: slot.cleanup })
          }
        }
      }

      for (const item of pendingEffects) {
        if (!item.inst.mounted) continue
        item.prevCleanup?.()
        item.slot.cleanup = undefined
      }
      for (const item of pendingEffects) {
        if (!item.inst.mounted) continue
        const cleanup = item.slot.fn()
        item.slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined
      }

      if (!didWork && !instances.some(inst => inst.mounted && inst.dirty)) {
        return
      }
    }
    throw new Error('reactHarness.flush exceeded 50 passes')
  }

  function act<T>(fn: () => T): T {
    batchDepth += 1
    try {
      return fn()
    } finally {
      batchDepth -= 1
      if (batchDepth === 0) flush()
    }
  }

  function mount<T>(render: () => T): HookInstance<T> {
    const inst: HookInstance<T> = {
      render,
      result: undefined,
      states: [],
      refs: [],
      effects: [],
      memos: [],
      mounted: true,
      dirty: true,
    }
    instances.push(inst as HookInstance<unknown>)
    act(() => {})
    return inst
  }

  function unmount(inst: HookInstance<unknown>) {
    if (!inst.mounted) return
    inst.mounted = false
    inst.dirty = false
    for (const slot of inst.effects) {
      slot?.cleanup?.()
      if (slot) slot.cleanup = undefined
    }
    const idx = instances.indexOf(inst)
    if (idx >= 0) instances.splice(idx, 1)
  }

  function unmountAll() {
    for (const inst of [...instances]) {
      unmount(inst)
    }
    batchDepth = 0
    activeInstance = null
  }

  return {
    act,
    mount,
    unmount,
    unmountAll,
    triggerRender(inst: HookInstance<unknown>) {
      if (!inst.mounted) return
      inst.dirty = true
      if (batchDepth === 0) flush()
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const inst = requireInstance('useState')
      const idx = stateIndex++
      if (!(idx in inst.states)) {
        inst.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial
      }
      const setState = (next: T | ((prev: T) => T)) => {
        if (!inst.mounted) return
        const prev = inst.states[idx] as T
        const value = typeof next === 'function' ? (next as (p: T) => T)(prev) : next
        if (Object.is(value, prev)) return
        inst.states[idx] = value
        inst.dirty = true
        if (batchDepth === 0) flush()
      }
      return [inst.states[idx] as T, setState]
    },
    useRef<T>(initial: T): { current: T } {
      const inst = requireInstance('useRef')
      const idx = refIndex++
      if (!(idx in inst.refs)) {
        inst.refs[idx] = { current: initial }
      }
      return inst.refs[idx] as { current: T }
    },
    useEffect(fn: () => void | (() => void), deps?: readonly unknown[]) {
      const inst = requireInstance('useEffect')
      const idx = effectIndex++
      const prev = inst.effects[idx]
      const changed = prev === undefined || depsChanged(prev.deps, deps)
      if (prev === undefined) {
        inst.effects[idx] = { fn, deps, pending: true }
      } else {
        prev.fn = fn
        prev.deps = deps
        if (changed) prev.pending = true
      }
    },
    useMemo<T>(fn: () => T, deps?: readonly unknown[]): T {
      const inst = requireInstance('useMemo')
      const idx = memoIndex++
      const prev = inst.memos[idx]
      if (prev === undefined || depsChanged(prev.deps, deps)) {
        const value = fn()
        inst.memos[idx] = { value, deps }
        return value
      }
      return prev.value as T
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T): T {
      return fn
    },
  }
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
