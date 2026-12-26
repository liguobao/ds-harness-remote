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

export function createMountedHooks() {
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

  function memoize<T>(fn: () => T, deps?: readonly unknown[]): T {
    const inst = requireInstance('useMemo')
    const idx = memoIndex++
    const prev = inst.memos[idx]
    if (prev === undefined || depsChanged(prev.deps, deps)) {
      const value = fn()
      inst.memos[idx] = { value, deps }
      return value
    }
    return prev.value as T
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
    useMemo: memoize,
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]): T {
      return memoize(() => fn, deps)
    },
  }
}
