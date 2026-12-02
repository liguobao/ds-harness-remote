import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const hookHarness = vi.hoisted(() => {
  let cursor = 0
  let refSlots: Array<{ current: unknown } | undefined> = []
  let stateSlots: Array<{ value: unknown; setter: (next: unknown) => void } | undefined> = []
  let effectSlots: Array<{ deps?: readonly unknown[]; cleanup?: () => void } | undefined> = []
  let pendingEffects: Array<() => void> = []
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
    memoSlotsReset()
    effectSlots = []
    pendingEffects = []
    dirty = false
  }

  const memoSlots: Array<{ deps?: readonly unknown[]; value: unknown } | undefined> = []
  function memoSlotsReset() {
    for (let i = 0; i < memoSlots.length; i += 1) memoSlots[i] = undefined
  }

  const runRender = <T,>(render: () => T): T => {
    cursor = 0
    dirty = false
    const result = render()
    const effects = pendingEffects.splice(0)
    for (const fn of effects) fn()
    return result
  }

  return {
    reset,
    runRender,
    isDirty: () => dirty,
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
    useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void {
      const idx = cursor++
      const prev = effectSlots[idx]
      if (prev === undefined || depsChanged(prev.deps, deps)) {
        pendingEffects.push(() => {
          prev?.cleanup?.()
          const cleanup = effect()
          effectSlots[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
        })
      }
    },
  }
})

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useRef: <T,>(initial: T) => hookHarness.useRef(initial),
    useState: <T,>(initial: T | (() => T)) => hookHarness.useState(initial),
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) =>
      hookHarness.useEffect(effect, deps),
  }
})

import { useComposerDraftMirror, useProgrammaticSelection } from '../src/screens/chat/composer-input-mirror'

/** Renders the hook until stable, mirroring the harness pattern of use-chat-scroll-tail.test.ts. */
const settle = <T,>(render: () => T): T => {
  let result = hookHarness.runRender(render)
  for (let guard = 0; guard < 6 && hookHarness.isDirty(); guard += 1) {
    result = hookHarness.runRender(render)
  }
  return result
}

describe('useComposerDraftMirror', () => {
  beforeEach(() => hookHarness.reset())
  afterEach(() => hookHarness.reset())

  const makeRender = (options: { draft: () => string; onChangeText: (value: string) => void }) =>
    () => useComposerDraftMirror(options.draft(), options.onChangeText)

  it('applies the keystroke to the mirror in the same event and forwards it to the store exactly once', () => {
    const onChangeText = vi.fn()
    let draft = ''
    const render = makeRender({ draft: () => draft, onChangeText })
    let state = settle(render)

    state.report('hello')
    state = settle(render)
    expect(state.localDraft).toBe('hello')
    expect(state.localDraftRef.current).toBe('hello')
    expect(onChangeText).toHaveBeenCalledTimes(1)
    expect(onChangeText).toHaveBeenCalledWith('hello')

    // Deleting one character updates the mirror synchronously: no frame is
    // left where the controlled value still shows the pre-edit text.
    state.report('hell')
    state = settle(render)
    expect(state.localDraft).toBe('hell')
    expect(onChangeText).toHaveBeenLastCalledWith('hell')
  })

  it('ignores a lagging store echo of a reported value instead of rolling the mirror back to the deleted text', () => {
    const onChangeText = vi.fn()
    let draft = 'long draft text'
    let state = settle(makeRender({ draft: () => draft, onChangeText }))

    // User deletes one character; the store round-trip has not landed yet.
    state.report('long draft tex')

    // A re-render still carries the pre-edit store value (lagging commit).
    draft = 'long draft text'
    state = settle(makeRender({ draft: () => draft, onChangeText }))
    expect(state.localDraft).toBe('long draft tex')
    expect(onChangeText).toHaveBeenCalledTimes(1)
  })

  it('accepts a genuine external edit that was never reported (applyDraft-based mention insert / expanded editor path)', () => {
    const onChangeText = vi.fn()
    let draft = ''
    let state = settle(makeRender({ draft: () => draft, onChangeText }))

    state.report('typed')
    // External source (e.g. insertMentionText via applyDraft) rewrites the draft.
    draft = 'typed @file/src/a.ts '
    state = settle(makeRender({ draft: () => draft, onChangeText }))
    expect(state.localDraft).toBe('typed @file/src/a.ts ')
    expect(onChangeText).toHaveBeenCalledTimes(1)
  })

  it('keeps ignoring reported echoes after many keystrokes (bounded history does not evict recent values)', () => {
    const onChangeText = vi.fn()
    let draft = ''
    const render = makeRender({ draft: () => draft, onChangeText })
    let state = settle(render)

    // Simulate 30 rapid deletions of a long text, each reported.
    let value = 'x'.repeat(30)
    for (let i = 29; i >= 0; i -= 1) {
      state.report(value)
      value = value.slice(0, i)
    }
    state.report('')
    state = settle(render)
    expect(state.localDraft).toBe('')

    // The lagging store echo of the most recent reported values must not roll back.
    draft = 'x'
    state = settle(render)
    expect(state.localDraft).toBe('')
    expect(onChangeText).toHaveBeenCalledTimes(31)
  })

  it('applies an external reset to "" after the store caught up (sendMessage must clear the composer)', () => {
    const onChangeText = vi.fn()
    let draft = ''
    const render = makeRender({ draft: () => draft, onChangeText })
    let state = settle(render)

    // User types a short message; the store round-trip lands before sending.
    state.report('hi')
    draft = 'hi'
    state = settle(render)
    expect(state.localDraft).toBe('hi')

    // sendMessage applies applyDraft('') on the same composer instance
    // (memoryKey and expansion state are unchanged, so it does not remount).
    // A stale "" seeded at mount must not make this reset look like an echo.
    draft = ''
    state = settle(render)
    expect(state.localDraft).toBe('')
    expect(onChangeText).toHaveBeenCalledTimes(1)
  })

  it('frees a consumed echo so the same value can arrive later as a genuine external write', () => {
    const onChangeText = vi.fn()
    let draft = 'seed'
    const render = makeRender({ draft: () => draft, onChangeText })
    let state = settle(render)

    state.report('next')
    // Lagging echo of the pre-edit store value is ignored and consumed.
    draft = 'seed'
    state = settle(render)
    expect(state.localDraft).toBe('next')

    // The same value returns later as a genuine external rewrite and is applied.
    draft = 'other'
    state = settle(render)
    expect(state.localDraft).toBe('other')
    draft = 'seed'
    state = settle(render)
    expect(state.localDraft).toBe('seed')
  })

  it('refreshes insertion order when re-reporting a tracked value so it is not evicted as the oldest echo', () => {
    const onChangeText = vi.fn()
    let draft = ''
    const render = makeRender({ draft: () => draft, onChangeText })
    let state = settle(render)

    // Fill the history to its cap with distinct values.
    let value = ''
    for (let i = 0; i < 16; i += 1) {
      value += String(i)
      state.report(value)
    }

    // Delete then re-type the just-deleted value: re-reporting it must move
    // it back to the newest slot instead of keeping the stale mount-time
    // position that would let the trim evict it.
    state.report(value.slice(0, -1))
    state.report(value)
    state = settle(render)
    expect(state.localDraft).toBe(value)

    // Overflow once more: the re-typed value must survive the trim.
    state.report(`${value}!`)
    state = settle(render)
    expect(state.localDraft).toBe(`${value}!`)

    // And a lagging echo of the re-typed value is still ignored.
    draft = value
    state = settle(render)
    expect(state.localDraft).toBe(`${value}!`)
    expect(onChangeText).toHaveBeenCalledTimes(19)
  })

  it('rolls the mirror back only for a truly external value that is neither the mirror nor a reported echo', () => {
    const onChangeText = vi.fn()
    let draft = 'session-a-draft'
    let state = settle(makeRender({ draft: () => draft, onChangeText }))

    // Switch-session style rewrite: never reported by this composer.
    draft = 'session-b-draft'
    state = settle(makeRender({ draft: () => draft, onChangeText }))
    expect(state.localDraft).toBe('session-b-draft')

    // And a second echo of that external value is idempotent.
    state = settle(makeRender({ draft: () => draft, onChangeText }))
    expect(state.localDraft).toBe('session-b-draft')
  })
})

describe('useProgrammaticSelection', () => {
  beforeEach(() => hookHarness.reset())
  afterEach(() => hookHarness.reset())

  it('stays undefined for native typing and only exposes explicit cursor placements', () => {
    const render = () => useProgrammaticSelection()
    let state = settle(render)
    expect(state.selection).toBeUndefined()

    state.push({ start: 5, end: 5 })
    state = settle(render)
    expect(state.selection).toEqual({ start: 5, end: 5 })

    // The native selection event confirming the placement resolves it.
    state.trackNativeSelection({ start: 5, end: 5 })
    state = settle(render)
    expect(state.selection).toBeUndefined()
  })

  it('drops the pending placement on any unrelated native selection so the caret is never yanked back', () => {
    const render = () => useProgrammaticSelection()
    let state = settle(render)
    state.push({ start: 5, end: 5 })
    state = settle(render)

    // The user drags the caret elsewhere after the insert. The pending
    // placement must be dropped: forwarding it on the next re-render would
    // pull the caret back to the insertion point (Android may not emit any
    // further selection events, so waiting for a confirmation never ends).
    state.trackNativeSelection({ start: 12, end: 12 })
    state = settle(render)
    expect(state.selection).toBeUndefined()
  })

  it('clears a pending placement when the text changes, and clearing twice is a no-op', () => {
    const render = () => useProgrammaticSelection()
    let state = settle(render)
    state.push({ start: 3, end: 3 })
    state = settle(render)

    // Text changed (delete): the pending controlled selection must be dropped
    // so it can never race the value prop on the next commit.
    state.clear()
    state = settle(render)
    expect(state.selection).toBeUndefined()
    // Clearing twice is a no-op.
    state.clear()
    state = settle(render)
    expect(state.selection).toBeUndefined()

    state.push({ start: 7, end: 7 })
    state = settle(render)
    expect(state.selection).toEqual({ start: 7, end: 7 })
  })
})
