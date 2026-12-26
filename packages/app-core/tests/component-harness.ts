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

type ComponentInstance = {
  id: string
  root: ComponentInstance | null
  render: () => unknown
  props?: Record<string, unknown>
  renderFn?: (props: Record<string, unknown>) => unknown
  tree: unknown
  history: unknown[]
  states: unknown[]
  refs: Array<{ current: unknown }>
  effects: Array<EffectSlot | undefined>
  memos: Array<MemoSlot | undefined>
  children: Map<string, ComponentInstance>
  mounted: boolean
  dirty: boolean
}

export function createComponentHarness() {
  const instances: ComponentInstance[] = []
  let activeInstance: ComponentInstance | null = null
  let stateIndex = 0
  let refIndex = 0
  let effectIndex = 0
  let memoIndex = 0
  let nextId = 0
  let batchDepth = 0

  function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
    return prev === undefined
      || next === undefined
      || prev.length !== next.length
      || next.some((dep, i) => !Object.is(dep, prev[i]))
  }

  function requireInstance(hookName: string): ComponentInstance {
    if (activeInstance === null) {
      throw new Error(`${hookName} called outside render`)
    }
    return activeInstance
  }

  function renderInstance(inst: ComponentInstance): unknown {
    activeInstance = inst
    stateIndex = 0
    refIndex = 0
    effectIndex = 0
    memoIndex = 0
    let rawTree: unknown
    try {
      rawTree = inst.render()
    } finally {
      activeInstance = null
    }
    const visited = new Set<string>()
    const resolved = resolveNode(rawTree, inst, 'root', visited)
    for (const [key, child] of [...inst.children.entries()]) {
      if (!visited.has(key)) {
        unmountChildTree(child)
        inst.children.delete(key)
      }
    }
    return resolved
  }

  function resolveNode(
    node: unknown,
    parent: ComponentInstance,
    path: string,
    visited: Set<string>,
  ): unknown {
    if (node === null || node === undefined || typeof node !== 'object') return node
    if (Array.isArray(node)) {
      return node.map((item, idx) => resolveNode(item, parent, `${path}.${idx}`, visited))
    }
    const el = node as { type?: unknown; props?: Record<string, unknown> }
    if (typeof el.type === 'function') {
      const fn = el.type as (props: Record<string, unknown>) => unknown
      const key = `${path}:${fn.name || 'Component'}`
      const existing = parent.children.get(key)
      let child: ComponentInstance
      if (existing !== undefined && existing.renderFn === fn) {
        child = existing
      } else {
        if (existing !== undefined) unmountChildTree(existing)
        nextId += 1
        child = {
          id: `component-${nextId}`,
          root: parent.root ?? parent,
          render: () => fn(child.props ?? {}),
          renderFn: fn,
          tree: undefined,
          history: [],
          states: [],
          refs: [],
          effects: [],
          memos: [],
          children: new Map(),
          mounted: true,
          dirty: false,
        }
        parent.children.set(key, child)
      }
      child.props = el.props ?? {}
      visited.add(key)
      return renderInstance(child)
    }
    if (el.props !== undefined && 'children' in el.props) {
      return {
        ...el,
        props: {
          ...el.props,
          children: resolveNode(el.props.children, parent, `${path}.c`, visited),
        },
      }
    }
    return node
  }

  function collectPendingEffects(
    inst: ComponentInstance,
    out: Array<{ inst: ComponentInstance; slot: EffectSlot; prevCleanup?: () => void }>,
  ): boolean {
    if (!inst.mounted) return false
    let found = false
    for (const slot of inst.effects) {
      if (slot && slot.pending) {
        found = true
        slot.pending = false
        out.push({ inst, slot, prevCleanup: slot.cleanup })
      }
    }
    for (const child of inst.children.values()) {
      if (collectPendingEffects(child, out)) found = true
    }
    return found
  }

  function unmountChildTree(inst: ComponentInstance) {
    if (!inst.mounted) return
    inst.mounted = false
    inst.dirty = false
    for (const child of inst.children.values()) {
      unmountChildTree(child)
    }
    inst.children.clear()
    for (const slot of inst.effects) {
      slot?.cleanup?.()
      if (slot) slot.cleanup = undefined
    }
  }

  function flush() {
    for (let pass = 0; pass < 50; pass += 1) {
      let didWork = false
      for (const inst of [...instances]) {
        if (!inst.mounted || !inst.dirty) continue
        didWork = true
        inst.dirty = false
        const nextTree = renderInstance(inst)
        inst.tree = nextTree
        inst.history.push(nextTree)
      }

      const pendingEffects: Array<{ inst: ComponentInstance; slot: EffectSlot; prevCleanup?: () => void }> = []
      for (const inst of [...instances]) {
        if (collectPendingEffects(inst, pendingEffects)) didWork = true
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

  function mount(render: () => unknown): ComponentInstance {
    nextId += 1
    const inst: ComponentInstance = {
      id: `component-${nextId}`,
      root: null,
      render,
      tree: undefined,
      history: [],
      states: [],
      refs: [],
      effects: [],
      memos: [],
      children: new Map(),
      mounted: true,
      dirty: true,
    }
    instances.push(inst)
    act(() => {})
    return inst
  }

  function unmount(inst: ComponentInstance) {
    if (!inst.mounted) return
    unmountChildTree(inst)
    const idx = instances.indexOf(inst)
    if (idx >= 0) instances.splice(idx, 1)
  }

  function unmountAll() {
    for (const inst of [...instances]) {
      unmount(inst)
    }
    nextId = 0
    batchDepth = 0
    activeInstance = null
  }

  const reactHarness = {
    act,
    mount,
    unmount,
    unmountAll,
    triggerRender(inst: ComponentInstance) {
      if (!inst.mounted) return
      const target = inst.root ?? inst
      target.dirty = true
      if (batchDepth === 0) flush()
    },
    useId(): string {
      return requireInstance('useId').id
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
        const target = inst.root ?? inst
        target.dirty = true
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
    useSyncExternalStore<T>(
      subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => T,
    ): T {
      const inst = requireInstance('useSyncExternalStore')
      reactHarness.useEffect(
        () =>
          subscribe(() => {
            reactHarness.triggerRender(inst)
          }),
        [subscribe],
      )
      return getSnapshot()
    },
  }
  return reactHarness
}
