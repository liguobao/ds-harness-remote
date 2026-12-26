import { runScenarios } from '../../../scripts/test-scenarios.mjs'
// Regression guard for the chat list follow-intent state machine: drag/fling
// direction, settle retries and `maintainVisibleContentPosition` at the end.
// These are behavioural transitions, not presentation snapshots.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatItem, RemoteSession } from '../src/types'

const hookHarness = vi.hoisted(() => {
  let cursor = 0
  let refSlots: Array<{ current: unknown } | undefined> = []
  let stateSlots: Array<{ value: unknown; setter: (next: unknown) => void } | undefined> = []
  let memoSlots: Array<{ deps?: readonly unknown[]; value: unknown } | undefined> = []
  let effectSlots: Array<{ deps?: readonly unknown[]; cleanup?: () => void } | undefined> = []
  let pendingEffects: Array<() => void> = []
  let pendingLayoutEffects: Array<() => void> = []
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
    pendingLayoutEffects = []
    dirty = false
  }

  const runRender = <T,>(render: () => T): T => {
    cursor = 0
    dirty = false
    const result = render()
    const layouts = pendingLayoutEffects.splice(0)
    for (const fn of layouts) fn()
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
    useCallback<T extends Function>(fn: T, deps?: readonly unknown[]): T {
      return hookHarness.useMemo(() => fn, deps)
    },
    useLayoutEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void {
      const idx = cursor++
      const prev = effectSlots[idx]
      if (prev === undefined || depsChanged(prev.deps, deps)) {
        pendingLayoutEffects.push(() => {
          prev?.cleanup?.()
          const cleanup = effect()
          effectSlots[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
        })
      }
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
    useMemo: <T,>(factory: () => T, deps?: readonly unknown[]) => hookHarness.useMemo(factory, deps),
    useCallback: <T extends Function>(fn: T, deps?: readonly unknown[]) => hookHarness.useCallback(fn, deps),
    useLayoutEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) =>
      hookHarness.useLayoutEffect(effect, deps),
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) =>
      hookHarness.useEffect(effect, deps),
  }
})

vi.mock('react-native', () => ({
  FlatList: {},
  Keyboard: { dismiss: vi.fn() },
  Platform: { OS: 'android' },
}))

vi.mock('../src/services/browse-memory', () => {
  const entries: Record<string, { position?: { offset: number; atBottom: boolean; key?: string } }> = {}
  return {
    useBrowseMemory: { getState: () => ({ entries }) },
    updateBrowseEntry: vi.fn(),
  }
})

import { Platform } from 'react-native'
import { updateBrowseEntry, useBrowseMemory } from '../src/services/browse-memory'
import { chatSections } from '../src/state/message-helpers'
import { createTranscriptLayout, type DisplayChatSection } from '../src/screens/chat/transcript-chunks'
import { useChatScroll } from '../src/screens/chat/use-chat-scroll'

function makeSession(sessionId: string): RemoteSession {
  return { sessionId, backend: 'harness', updatedAt: 1_000, running: false, blank: false }
}

function makeMessages(sessionId: string, count: number): ChatItem[] {
  return Array.from({ length: count }, (_, i) => ({
    kind: 'message' as const,
    id: `${sessionId}-m-${i}`,
    sessionId,
    createdAt: i * 100,
    role: 'user' as const,
    text: `Message ${i}`,
  }))
}

const CONTENT_HEIGHT = 2400
const VIEWPORT_HEIGHT = 800
const MAX_OFFSET = CONTENT_HEIGHT - VIEWPORT_HEIGHT

function scrollEvent(offset: number, velocityY = 0, contentHeight = CONTENT_HEIGHT) {
  return {
    nativeEvent: {
      contentOffset: { x: 0, y: offset },
      contentSize: { width: 400, height: contentHeight },
      layoutMeasurement: { width: 400, height: VIEWPORT_HEIGHT },
      velocity: { x: 0, y: velocityY },
    },
  } as never
}

describe('chat scroll follow intent', () => {
  let nextRafId = 1
  const rafQueue = new Map<number, () => void>()
  const originalRaf = globalThis.requestAnimationFrame
  const originalCaf = globalThis.cancelAnimationFrame

  function prepareScroll() {
    vi.useFakeTimers()
    hookHarness.reset()
    nextRafId = 1
    rafQueue.clear()
    globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
      const id = nextRafId++
      rafQueue.set(id, () => cb(Date.now()))
      return id
    }
    globalThis.cancelAnimationFrame = (id: number | null | undefined) => {
      if (typeof id === 'number') rafQueue.delete(id)
    }
  }

  function restoreScroll() {
    ;(Platform as { OS: string }).OS = 'android'
    hookHarness.reset()
    vi.useRealTimers()
    globalThis.requestAnimationFrame = originalRaf
    globalThis.cancelAnimationFrame = originalCaf
  }

  beforeEach(prepareScroll)
  afterEach(restoreScroll)

  function scrollCases<T extends number | string | { platform: string; velocity: number }>(
    rows: readonly T[], check: (row: T) => void,
  ) {
    return () => runScenarios(rows.map(row => ({
      name: typeof row === 'object' ? `${row.platform} velocity ${row.velocity}` : String(row),
      run: () => check(row),
    })), () => {
      restoreScroll()
      prepareScroll()
    })
  }

  const platforms = ['android', 'ios'] as const

  const flushRafs = () => {
    const callbacks = [...rafQueue.values()]
    rafQueue.clear()
    for (const cb of callbacks) cb()
  }

  const settle = <T,>(render: () => T): T => {
    let result = hookHarness.runRender(render)
    for (let guard = 0; guard < 8 && hookHarness.isDirty(); guard += 1) {
      result = hookHarness.runRender(render)
    }
    return result
  }

  const flushScroll = (render: () => unknown) => {
    vi.advanceTimersByTime(120)
    flushRafs()
    settle(render)
    vi.advanceTimersByTime(120)
    flushRafs()
    settle(render)
  }

  function setup(sessionId: string, platform: 'android' | 'ios' = 'android', count = 12) {
    ;(Platform as { OS: string }).OS = platform
    let session = makeSession(sessionId)
    let messages = makeMessages(session.sessionId, count)
    let visibleSections: DisplayChatSection[] = chatSections(messages)
    const setTrajectory = vi.fn()
    const loadOlder = vi.fn(async () => {})
    const scrollToOffset = vi.fn()
    const responderScrollToEnd = vi.fn()
    const drawerOpenRef = { current: false }
    const onDrawerClosedRef = { current: undefined as (() => void) | undefined }
    let historyLoadingOlder = false
    const render = () => useChatScroll({
      session,
      messages,
      visibleMessages: messages,
      visibleSections,
      memoryScope: 'scope',
      memoryKey: `scope:${session.sessionId}`,
      panelOpen: false,
      drawerOpenRef,
      onDrawerClosedRef,
      historyLoadingOlder,
      loadOlder,
      busy: undefined,
      setTrajectory,
    })
    let state = settle(render)
    state.listRef.current = {
      scrollToOffset,
      scrollToEnd: vi.fn(),
      scrollToIndex: vi.fn(),
      getScrollResponder: () => ({ scrollToEnd: responderScrollToEnd }),
    } as never
    state.onListLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 400, height: VIEWPORT_HEIGHT } } } as never)
    state.onListContentSizeChange(400, CONTENT_HEIGHT)
    state.onListScroll(scrollEvent(MAX_OFFSET))
    flushScroll(render)
    state = settle(render)
    const appendMessage = () => {
      messages = [
        ...messages,
        {
          kind: 'message' as const,
          id: `${session.sessionId}-append-${messages.length}`,
          sessionId: session.sessionId,
          createdAt: 99_000,
          role: 'assistant' as const,
          text: 'new content',
          streaming: true,
        },
      ]
      visibleSections = chatSections(messages)
      return settle(render)
    }
    const scrollCalls = () => scrollToOffset.mock.calls.length + responderScrollToEnd.mock.calls.length
    return {
      get state() { return state },
      drawerOpenRef,
      onDrawerClosedRef,
      loadOlder,
      read: () => settle(render),
      switchSession: (id: string, size = count) => {
        session = makeSession(id)
        messages = makeMessages(id, size)
        visibleSections = chatSections(messages)
        return settle(render)
      },
      render,
      appendMessage,
      scrollCalls,
      scrollToOffset,
      responderScrollToEnd,
      setHistoryLoadingOlder: (value: boolean) => {
        historyLoadingOlder = value
        return settle(render)
      },
      prependPage: (size: number) => {
        messages = [...makeMessages('older', size), ...messages]
        visibleSections = chatSections(messages)
        historyLoadingOlder = false
        return settle(render)
      },
      clearScrollCalls: () => {
        scrollToOffset.mockClear()
        responderScrollToEnd.mockClear()
      },
    }
  }

  it('positions the incoming Android tail before the drawer reveals it, without resetting to the top', () => {
    const test = setup('outgoing')
    test.clearScrollCalls()
    test.drawerOpenRef.current = true
    test.state.onListContentSizeChange(400, CONTENT_HEIGHT + 80)
    expect(test.scrollCalls()).toBe(0)
    const incoming = test.switchSession('cached')
    expect(test.responderScrollToEnd).toHaveBeenCalledWith({ animated: false })
    expect(test.scrollToOffset).not.toHaveBeenCalled()
    incoming.onListContentSizeChange(400, CONTENT_HEIGHT + 200)
    expect(test.responderScrollToEnd).toHaveBeenCalledTimes(2)
    test.drawerOpenRef.current = false
    test.onDrawerClosedRef.current?.()
    flushScroll(test.render)
    expect(test.scrollToOffset).not.toHaveBeenCalled()
  })

  it('positions a cold arrival under the drawer and respects a saved reading position on the next switch', () => {
    const test = setup('start')
    test.drawerOpenRef.current = true
    test.switchSession('cold', 0)
    test.clearScrollCalls()
    test.appendMessage().onListContentSizeChange(400, CONTENT_HEIGHT)
    expect(test.responderScrollToEnd).toHaveBeenCalledTimes(1)
    const entries = useBrowseMemory.getState().entries
    entries['scope:reading'] = { position: { atBottom: false, offset: 400 } }
    try {
      test.clearScrollCalls()
      test.switchSession('reading').onListContentSizeChange(400, CONTENT_HEIGHT)
      test.drawerOpenRef.current = false
      test.onDrawerClosedRef.current?.()
      flushScroll(test.render)
      expect(test.responderScrollToEnd).not.toHaveBeenCalled()
      expect(test.scrollToOffset).toHaveBeenLastCalledWith({ offset: 400, animated: false })
    } finally {
      delete entries['scope:reading']
    }
  })

  it('keeps refreshes above a pinned Android window hidden until requested', scrollCases([2, 12], count => {
    const test = setup('refresh', 'android', count)
    const previous = test.state.displaySections
    test.prependPage(9)
    flushScroll(test.render)
    const refreshed = test.read()
    expect(refreshed.displaySections).toEqual(previous)
    expect(refreshed.maintainVisibleContentPosition).toBeUndefined()
    refreshed.onScrollBeginDrag(scrollEvent(MAX_OFFSET))
    refreshed.onListScroll(scrollEvent(110))
    test.read()
    flushRafs()
    expect(test.read().displaySections).toHaveLength(previous.length + 8)
  }))

  it('restores the final Android drag offset against the same measured window during a switch', () => {
    const test = setup('reader')
    test.state.onScrollBeginDrag(scrollEvent(MAX_OFFSET))
    test.state.onListScroll(scrollEvent(110))
    test.read()
    flushRafs()
    const expanded = test.read()
    expanded.viewability({ viewableItems: [{ key: expanded.displaySections[4]!.key }] })
    expanded.onListScroll(scrollEvent(1180))
    expanded.onListDragEnd(scrollEvent(1120))
    const position = vi.mocked(updateBrowseEntry).mock.calls.at(-1)?.[2].position
    expect(position).toMatchObject({ atBottom: false, offset: 1120, windowStartKey: expanded.displaySections[0]?.key })
    const entries = useBrowseMemory.getState().entries
    entries['scope:reader'] = { position }
    try {
      test.switchSession('other')
      test.clearScrollCalls()
      test.drawerOpenRef.current = true
      const restored = test.switchSession('reader')
      expect(restored.displaySections).toEqual(expanded.displaySections)
      expect(restored.initialNumToRender).toBe(expanded.displaySections.length)
      expect(test.scrollToOffset).toHaveBeenCalledWith({ offset: 1120, animated: false })
      expect(restored.initialContentOffset).toEqual({ x: 0, y: 1120 })
      expect(restored.readingListKey).toBe('scope:reader')
      test.clearScrollCalls()
      restored.onListContentSizeChange(400, CONTENT_HEIGHT)
      expect(test.scrollToOffset).toHaveBeenCalledWith({ offset: 1120, animated: false })
      test.drawerOpenRef.current = false
      test.onDrawerClosedRef.current?.()
      flushScroll(test.render)
      expect(test.responderScrollToEnd).not.toHaveBeenCalled()
      expect(restored.listRef.current?.scrollToIndex).not.toHaveBeenCalled()
    } finally {
      delete entries['scope:reader']
    }
  })

  it('falls back to the visible anchor for a changed or unsupported window', scrollCases(platforms, platform => {
    const test = setup('other', platform)
    const entries = useBrowseMemory.getState().entries
    const sections = chatSections(makeMessages('changed', 20))
    entries['scope:changed'] = { position: {
      atBottom: false, offset: 900, key: sections[10]!.key,
      windowStartKey: sections[platform === 'android' ? 0 : 9]!.key,
    } }
    try {
      const restored = test.switchSession('changed', 20)
      flushScroll(test.render)
      expect(restored.displaySections).toHaveLength(20)
      expect(restored.listRef.current?.scrollToIndex).toHaveBeenCalledWith({ index: 10, animated: false, viewPosition: 0 })
      expect(test.scrollToOffset).not.toHaveBeenCalledWith({ offset: 900, animated: false })
    } finally {
      delete entries['scope:changed']
    }
  }))

  it('keeps the measured short tail mounted on Android when its native anchor is released', () => {
    const test = setup('short')
    test.state.onListContentSizeChange(400, VIEWPORT_HEIGHT)
    vi.advanceTimersByTime(180)
    test.read()
    flushRafs()
    const filled = test.read()
    expect(filled.displaySections).toHaveLength(3)
    filled.onListContentSizeChange(400, CONTENT_HEIGHT)
    flushScroll(test.render)
    expect(test.read().maintainVisibleContentPosition).toBeUndefined()
    expect(test.read().initialNumToRender).toBe(3)
    expect(test.switchSession('next').initialNumToRender).toBe(2)
  })

  it('loads one page per user gesture including momentum', scrollCases(platforms, platform => {
    const test = setup('page', platform, 2)
    test.state.onListScroll(scrollEvent(0))
    test.state.onScrollBeginDrag(scrollEvent(0))
    test.state.onListDragEnd(scrollEvent(300))
    expect(test.loadOlder).not.toHaveBeenCalled()

    test.state.onScrollBeginDrag(scrollEvent(300))
    test.state.onListDragEnd(scrollEvent(210))
    test.state.onMomentumScrollBegin()
    test.state.onListScroll(scrollEvent(120))
    test.state.onListScroll(scrollEvent(40))
    test.state.onListMomentumEnd(scrollEvent(0))
    expect(test.loadOlder).toHaveBeenCalledTimes(1)

    test.setHistoryLoadingOlder(true)
    test.state.onScrollBeginDrag(scrollEvent(200))
    test.state.onListDragEnd(scrollEvent(0))
    expect(test.loadOlder).toHaveBeenCalledTimes(1)
    test.setHistoryLoadingOlder(false)
    test.state.onScrollBeginDrag(scrollEvent(200))
    test.state.onListDragEnd(scrollEvent(0))
    expect(test.loadOlder).toHaveBeenCalledTimes(2)
  }))

  it('expands hidden local sections before requesting another history page', () => {
    const test = setup('local-first', 'android', 6)
    const previous = test.state.displaySections
    test.state.onScrollBeginDrag(scrollEvent(MAX_OFFSET))
    test.state.onListScroll(scrollEvent(120))
    expect(test.read().displaySections).toEqual(previous)
    flushRafs()
    const expanded = test.read()
    expect(expanded.displaySections).toHaveLength(6)
    expect(expanded.displaySections.slice(-2)).toEqual(previous)
    expect(expanded.initialNumToRender).toBeGreaterThanOrEqual(expanded.displaySections.length)
    // Events from before native position adjustment still carry the old offset.
    expanded.onListDragEnd(scrollEvent(80))
    expanded.onMomentumScrollBegin()
    expanded.onListMomentumEnd(scrollEvent(20))
    expect(test.loadOlder).not.toHaveBeenCalled()
    flushScroll(test.render)
    expect(test.read().maintainVisibleContentPosition).toBeUndefined()
    test.state.onScrollBeginDrag(scrollEvent(300))
    test.state.onListScroll(scrollEvent(100))
    expect(test.loadOlder).toHaveBeenCalledTimes(1)
  })

  it('arms the old head before inserting an Android cache page without a loading render', () => {
    const test = setup('cached-page', 'android', 2)
    const previous = test.state.displaySections
    test.state.onScrollBeginDrag(scrollEvent(300))
    test.state.onListScroll(scrollEvent(110))
    const staged = test.prependPage(3)
    expect(staged.displaySections).toEqual(previous)
    expect(staged.maintainVisibleContentPosition).toBeDefined()
    flushRafs()
    const expanded = test.read()
    expect(expanded.displaySections).toHaveLength(5)
    expect(expanded.displaySections.slice(-2)).toEqual(previous)
    flushScroll(test.render)
    expect(test.read().maintainVisibleContentPosition).toBeUndefined()
  })

  it('retains a partial turn anchor across prepends without merging rows across a user prompt', () => {
    const reply = (id: string): ChatItem => ({
      kind: 'message', id, sessionId: 'history', createdAt: 1, role: 'assistant', turn: '1', text: 'Reply',
    })
    const tail = reply('tail')
    const initial = chatSections([tail])
    const items = [reply('earlier'), ...makeMessages('history', 1), reply('prefix'), tail]
    const merged = chatSections(items, initial)
    expect(merged).toHaveLength(3)
    expect(merged[2]!.key).toBe(initial[0]!.key)
    expect(merged[0]!.key).not.toBe(merged[2]!.key)
    expect(chatSections(items, merged)[2]).toBe(merged[2])
    const split = chatSections([...items.slice(0, -1), ...makeMessages('break', 1), tail], merged)
    expect(new Set(split.map(row => row.key)).size).toBe(split.length)
    expect(split.at(-1)!.key).toBe(initial[0]!.key)
  })

  it('keeps the old Android head mounted while revealing a large history page in bounded batches', () => {
    const test = setup('page-window', 'android', 2)
    const previous = test.state.displaySections
    test.clearScrollCalls()
    test.state.onScrollBeginDrag(scrollEvent(300))
    test.state.onListMomentumEnd(scrollEvent(300))
    test.state.onListScroll(scrollEvent(110))
    expect(test.loadOlder).toHaveBeenCalledTimes(1)
    test.setHistoryLoadingOlder(true)
    const page = test.prependPage(19)
    expect(page.displaySections).toHaveLength(10)
    expect(page.displaySections.slice(-2)).toEqual(previous)
    expect(page.initialNumToRender).toBeGreaterThanOrEqual(page.displaySections.length)
    page.onListDragEnd(scrollEvent(80))
    flushScroll(test.render)
    expect(test.read().displaySections).toEqual(page.displaySections)
    expect(test.read().initialNumToRender).toBe(2)
    for (const count of [18, 21]) {
      const current = test.read()
      current.onScrollBeginDrag(scrollEvent(900))
      current.onListScroll(scrollEvent(150))
      expect(test.read().displaySections).toEqual(current.displaySections)
      flushRafs()
      const expanded = test.read()
      expect(expanded.displaySections).toHaveLength(count)
      expect(expanded.displaySections.slice(-current.displaySections.length)).toEqual(current.displaySections)
      expanded.onListDragEnd(scrollEvent(80))
      flushScroll(test.render)
    }
    expect(test.loadOlder).toHaveBeenCalledTimes(1)
    expect(test.scrollCalls()).toBe(0)
  })

  it('applies the larger tap batch to a remote Android page but drops it after a failed request', () => {
    const test = setup('manual-page', 'android', 2)
    test.state.showOlder(test.loadOlder)
    test.setHistoryLoadingOlder(true)
    const page = test.prependPage(26)
    expect(page.displaySections).toHaveLength(18)
    expect(page.hasHiddenSections).toBe(true)
    expect(test.loadOlder).toHaveBeenCalledTimes(1)

    const next = test.switchSession('failed-page', 2)
    next.showOlder(test.loadOlder)
    test.setHistoryLoadingOlder(true)
    test.setHistoryLoadingOlder(false)
    test.setHistoryLoadingOlder(true)
    expect(test.prependPage(26).displaySections).toHaveLength(10)
  })

  it('reveals the rest of a large Android page on taps at offset zero without another drag or fetch', () => {
    const test = setup('page-tap', 'android', 2)
    test.clearScrollCalls()
    test.state.onListScroll(scrollEvent(0))
    test.setHistoryLoadingOlder(true)
    let current = test.prependPage(43)
    expect(current.displaySections).toHaveLength(10)
    for (const count of [26, 42, 45]) {
      const previous = current.displaySections
      expect(current.hasHiddenSections).toBe(true)
      current.showOlder(test.loadOlder)
      const anchored = test.read()
      expect(anchored.maintainVisibleContentPosition).toBeDefined()
      expect(anchored.displaySections).toEqual(previous)
      flushScroll(test.render)
      current = test.read()
      expect(current.displaySections).toHaveLength(count)
      expect(current.displaySections.slice(-previous.length)).toEqual(previous)
    }
    expect(current.hasHiddenSections).toBe(false)
    expect(test.loadOlder).not.toHaveBeenCalled()
    expect(test.scrollCalls()).toBe(0)
  })

  it('does not snap back after a slight upward drag inside the latest edge', () => {
    const test = setup('sess-up-small')
    test.clearScrollCalls()

    test.state.onScrollBeginDrag(scrollEvent(MAX_OFFSET))
    test.state.onListScroll(scrollEvent(MAX_OFFSET - 12))
    test.state.onListScroll(scrollEvent(MAX_OFFSET - 20))
    test.state.onListDragEnd(scrollEvent(MAX_OFFSET - 20))
    flushScroll(test.render)

    expect(test.scrollCalls()).toBe(0)
    expect(test.read().awayFromLatest).toBe(false)

    // Follow mode must stay off: a viewport growth (keyboard dismiss) and new
    // streamed content must not yank the list back to the end.
    test.state.onListLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 400, height: 1000 } } } as never)
    flushScroll(test.render)
    expect(test.scrollCalls()).toBe(0)

    test.appendMessage()
    flushScroll(test.render)
    expect(test.scrollCalls()).toBe(0)
  })

  it('settles and resumes following after a downward drag released inside the edge', () => {
    const test = setup('sess-down-small')
    test.state.onListScroll(scrollEvent(MAX_OFFSET - 260))
    test.read()
    test.clearScrollCalls()

    test.state.onScrollBeginDrag(scrollEvent(MAX_OFFSET - 260))
    test.state.onListScroll(scrollEvent(MAX_OFFSET - 40))
    test.state.onListDragEnd(scrollEvent(MAX_OFFSET - 30))
    flushScroll(test.render)

    expect(test.scrollCalls()).toBeGreaterThan(0)

    test.clearScrollCalls()
    test.appendMessage()
    flushScroll(test.render)
    expect(test.scrollCalls()).toBeGreaterThan(0)
  })

  it('keeps the recycled Android boundary row mounted after a pinned height drop', () => {
    const test = setup('shrink', 'android', 2)
    for (let i = 0; i < 7; i++) test.appendMessage()
    const list = test.read()
    list.onListContentSizeChange(400, 4170)
    list.onListScroll(scrollEvent(3370, 0, 4170))
    flushScroll(test.render)
    expect(test.read().windowSize).toBe(3)

    // A 540 dp collapse above the viewport leaves a row ending at 1700.
    // Recycling it puts a stale spacer in its place and drops another 540 dp.
    list.onListContentSizeChange(400, 3630)
    list.onListScroll(scrollEvent(2830, 0, 3630))
    flushScroll(test.render)
    const settled = test.read()
    const renderStart = 2830 - (settled.windowSize - 1) / 2 * VIEWPORT_HEIGHT
    expect(renderStart).toBeLessThan(1700)
    expect(settled.displaySections).toEqual(list.displaySections)
    expect(settled.maintainVisibleContentPosition).toBeUndefined()

    test.clearScrollCalls()
    settled.onListContentSizeChange(400, 3642)
    flushScroll(test.render)
    expect(test.scrollCalls()).toBeGreaterThan(0)
    expect(test.read().windowSize).toBe(settled.windowSize)
    expect(test.switchSession('other').windowSize).toBe(3)
  })

  it('keeps a measured Android tail after repeated bottom jumps', scrollCases([10, 18], count => {
    const test = setup('bottom-loop', 'android', count)
    test.state.showOlder(test.loadOlder)
    test.read()
    flushScroll(test.render)
    const expanded = test.read()
    expect(expanded.displaySections).toHaveLength(count)
    expanded.jumpToLatest()
    flushScroll(test.render)

    // Android clamps to the shorter end, then the measured row returns
    // and leaves the same offset most of a viewport above the bottom.
    for (const height of [8800, 8260, 8800, 8260]) {
      const list = test.read()
      list.onListContentSizeChange(400, height)
      if (height === 8800) list.onListScroll(scrollEvent(8260 - VIEWPORT_HEIGHT, 0, height))
      list.onListScroll(scrollEvent(height - VIEWPORT_HEIGHT, 0, height))
      flushScroll(test.render)
    }
    const settled = test.read()
    expect(settled.displaySections).toEqual(expanded.displaySections.slice(-16))
    expect(settled.initialNumToRender).toBe(settled.displaySections.length)
    expect(settled.maintainVisibleContentPosition).toBeUndefined()
    expect(settled.awayFromLatest).toBe(false)
    test.clearScrollCalls()
    settled.onListContentSizeChange(400, 8300)
    flushScroll(test.render)
    expect(test.scrollCalls()).toBeGreaterThan(0)
    if (count > 16) {
      settled.showOlder(test.loadOlder)
      test.read()
      flushScroll(test.render)
      expect(test.read().displaySections).toEqual(expanded.displaySections)
      expect(test.loadOlder).not.toHaveBeenCalled()
    }
    expect(test.switchSession('next').initialNumToRender).toBe(2)
  }))

  it('does not retain an extra batch for isolated height drops', scrollCases(platforms, platform => {
    const test = setup('isolated', platform, 2)
    const list = test.appendMessage()
    for (let i = 0; i < 2; i++) {
      list.onListContentSizeChange(400, 8800)
      list.onListContentSizeChange(400, 8260)
      flushScroll(test.render)
      if (platform === 'android') vi.advanceTimersByTime(1500)
    }
    expect(test.read().initialNumToRender).toBe(2)
  }))

  it('does not widen the render window or scroll during an Android drag', () => {
    const test = setup('drag-shrink')
    const list = test.appendMessage()
    flushScroll(test.render)
    test.clearScrollCalls()
    list.onScrollBeginDrag(scrollEvent(MAX_OFFSET))
    list.onListContentSizeChange(400, CONTENT_HEIGHT - 400)
    flushScroll(test.render)
    expect(test.read().windowSize).toBe(3)
    expect(test.scrollCalls()).toBe(0)
  })

  it('bounds repeated pinned remeasurements', scrollCases(platforms, platform => {
    const test = setup('repeated-shrink', platform)
    const list = test.appendMessage()
    for (let i = 0; i < 6; i++) {
      list.onListContentSizeChange(400, 8800)
      list.onListContentSizeChange(400, 8200)
      flushScroll(test.render)
    }
    expect(test.read().windowSize).toBe(platform === 'android' ? 9 : 3)
    expect(test.read().awayFromLatest).toBe(false)
  }))

  it('bounds bottom-settle retries and only the real end refills the budget', () => {
    const test = setup('sess-retry-budget')
    vi.advanceTimersByTime(250)
    test.clearScrollCalls()

    // Content grew below the viewport without moving the offset: the retry
    // budget (3) must stop the follow loop from re-arming itself.
    for (let i = 0; i < 6; i += 1) {
      test.state.onListScroll(scrollEvent(MAX_OFFSET, 0, CONTENT_HEIGHT + 300))
      flushScroll(test.render)
    }
    expect(test.scrollCalls()).toBe(3)

    // Stopping 40px from the end (inside the 80px latest edge) must not refill
    // the budget...
    test.clearScrollCalls()
    test.state.onListScroll(scrollEvent(MAX_OFFSET, 0, CONTENT_HEIGHT + 40))
    test.read()
    expect(test.scrollCalls()).toBe(0)

    // ...so a later event beyond the 80px edge is still blocked. The old code
    // reset the budget at 40px and would schedule a retry here.
    test.state.onListScroll(scrollEvent(MAX_OFFSET, 0, CONTENT_HEIGHT + 100))
    flushScroll(test.render)
    expect(test.scrollCalls()).toBe(0)

    // Only the real end refills the budget.
    test.state.onListScroll(scrollEvent(MAX_OFFSET + 100, 0, CONTENT_HEIGHT + 100))
    test.read()
    test.clearScrollCalls()
    test.state.onListScroll(scrollEvent(MAX_OFFSET + 100, 0, CONTENT_HEIGHT + 400))
    flushScroll(test.render)
    expect(test.scrollCalls()).toBe(1)
  })

  it('releases maintainVisibleContentPosition once the bottom is reached', () => {
    const test = setup('sess-anchor')
    expect(test.read().maintainVisibleContentPosition).toBeUndefined()

    // Dragging up near the mounted top arms anchoring before prepending history.
    vi.advanceTimersByTime(250)
    test.state.onListScroll(scrollEvent(0))
    test.read()
    test.state.onScrollBeginDrag(scrollEvent(0))
    test.read()
    expect(test.read().maintainVisibleContentPosition).toEqual({ minIndexForVisible: 0 })
    flushRafs()
    test.read()
    expect(test.read().displaySections.length).toBeGreaterThan(2)

    // Returning to the bottom must disarm the anchor so re-measured cells above
    // cannot keep pulling the viewport off the end while follow mode settles.
    test.state.onScrollBeginDrag(scrollEvent(MAX_OFFSET - 600))
    test.state.onListScroll(scrollEvent(MAX_OFFSET - 300))
    test.state.onListDragEnd(scrollEvent(MAX_OFFSET - 10))
    flushScroll(test.render)
    expect(test.read().maintainVisibleContentPosition).toBeUndefined()
  })

  it('re-arms follow after an upward gesture returns to the real bottom', () => {
    const test = setup('sess-up-return')
    test.clearScrollCalls()

    test.state.onScrollBeginDrag(scrollEvent(MAX_OFFSET))
    test.state.onListScroll(scrollEvent(MAX_OFFSET - 20))
    test.state.onListDragEnd(scrollEvent(MAX_OFFSET))
    flushScroll(test.render)
    expect(test.scrollCalls()).toBe(0)

    test.appendMessage()
    flushScroll(test.render)
    expect(test.scrollCalls()).toBeGreaterThan(0)
  })

  it('re-arms follow after an iOS rubber-band bounce settles at the end', () => {
    const test = setup('sess-ios-bounce', 'ios')
    test.clearScrollCalls()

    test.state.onScrollBeginDrag(scrollEvent(MAX_OFFSET))
    test.state.onListScroll(scrollEvent(MAX_OFFSET + 40))
    test.state.onListDragEnd(scrollEvent(MAX_OFFSET + 40))
    test.state.onMomentumScrollBegin()
    test.state.onListScroll(scrollEvent(MAX_OFFSET + 10))
    test.state.onListMomentumEnd(scrollEvent(MAX_OFFSET))
    flushScroll(test.render)
    expect(test.scrollCalls()).toBe(0)

    test.appendMessage()
    flushScroll(test.render)
    expect(test.scrollCalls()).toBeGreaterThan(0)
  })

  it('releases the tail anchor when older history finishes loading at the bottom', () => {
    const test = setup('sess-history-anchor')
    vi.advanceTimersByTime(250)

    // Arm anchoring by reading older rows, then jump to the bottom while the
    // older page is still loading: releasing is deferred.
    test.state.onListScroll(scrollEvent(0))
    test.read()
    test.state.onScrollBeginDrag(scrollEvent(0))
    test.read()
    expect(test.read().maintainVisibleContentPosition).toEqual({ minIndexForVisible: 0 })

    test.setHistoryLoadingOlder(true)
    test.state.jumpToLatest()
    test.read()
    expect(test.read().maintainVisibleContentPosition).toEqual({ minIndexForVisible: 0 })

    // Once loading settles with follow mode owning the viewport, the anchor
    // must not linger at the bottom.
    test.setHistoryLoadingOlder(false)
    expect(test.read().maintainVisibleContentPosition).toBeUndefined()
  })

  it('keeps the tail anchor through the prepend and releases it after layout while still reading', () => {
    const test = setup('sess-history-reading')
    vi.advanceTimersByTime(250)
    test.state.onListScroll(scrollEvent(0))
    test.read()
    test.state.onScrollBeginDrag(scrollEvent(0))
    test.read()
    expect(test.read().maintainVisibleContentPosition).toEqual({ minIndexForVisible: 0 })

    test.setHistoryLoadingOlder(true)
    test.read()
    test.setHistoryLoadingOlder(false)
    expect(test.read().maintainVisibleContentPosition).toEqual({ minIndexForVisible: 0 })
    flushScroll(test.render)
    expect(test.read().maintainVisibleContentPosition).toBeUndefined()
  })

  it('retries a short programmatic settle while its guard is still active', () => {
    const test = setup('sess-retry-guard')
    vi.advanceTimersByTime(250)
    test.clearScrollCalls()
    const flushSoon = () => {
      vi.advanceTimersByTime(40)
      flushRafs()
      test.read()
    }

    test.state.onListScroll(scrollEvent(MAX_OFFSET, 0, CONTENT_HEIGHT + 300))
    flushSoon()
    expect(test.scrollCalls()).toBe(1)

    // The second event arrives within the 180ms guard of the first command.
    // It must still retry (the guard only suppresses upward misclassification).
    test.state.onListScroll(scrollEvent(MAX_OFFSET, 0, CONTENT_HEIGHT + 300))
    flushSoon()
    expect(test.scrollCalls()).toBe(2)
  })

  it('uses measured scrollToOffset on iOS and follows content growth', () => {
    const test = setup('sess-ios-offset', 'ios')
    expect(test.scrollToOffset).toHaveBeenCalledWith({ offset: MAX_OFFSET, animated: false })

    test.clearScrollCalls()
    test.state.onListContentSizeChange(400, CONTENT_HEIGHT + 300)
    flushScroll(test.render)
    expect(test.scrollToOffset).toHaveBeenCalledWith({ offset: MAX_OFFSET + 300, animated: false })
    expect(test.responderScrollToEnd).not.toHaveBeenCalled()
  })

  it('restores the left-latest state when a send is rolled back', () => {
    const test = setup('sess-send-rollback')
    test.state.onScrollBeginDrag(scrollEvent(MAX_OFFSET))
    test.state.onListScroll(scrollEvent(MAX_OFFSET - 20))
    test.state.onListDragEnd(scrollEvent(MAX_OFFSET - 20))
    flushScroll(test.render)
    test.clearScrollCalls()

    const restore = test.state.beginSendScroll()
    flushScroll(test.render)
    test.clearScrollCalls()
    restore()
    flushScroll(test.render)
    test.clearScrollCalls()

    // Content shrinks so the current offset becomes the new end. If the
    // rollback lost leftLatest, this non-moving scroll event would silently
    // re-pin follow mode.
    test.state.onListScroll(scrollEvent(MAX_OFFSET - 20, 0, CONTENT_HEIGHT - 20))
    test.read()
    test.appendMessage()
    flushScroll(test.render)
    expect(test.scrollCalls()).toBe(0)
  })

  const graceCases = [
    { platform: 'android' as const, velocity: 0 },
    { platform: 'android' as const, velocity: 1 },
    { platform: 'ios' as const, velocity: 1 },
  ]

  it('suppresses streaming and layout scrolls during drag-to-momentum grace', scrollCases(graceCases, ({ platform, velocity }) => {
    const test = setup('grace-updates', platform)
    test.clearScrollCalls()
    test.state.onScrollBeginDrag(scrollEvent(MAX_OFFSET - 200))
    test.state.onListScroll(scrollEvent(MAX_OFFSET))
    test.state.onListDragEnd(scrollEvent(MAX_OFFSET, velocity))

    test.appendMessage()
    test.state.onListContentSizeChange(400, CONTENT_HEIGHT + 300)
    test.state.onListLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 400, height: VIEWPORT_HEIGHT - 100 } } } as never)
    vi.advanceTimersByTime(119)
    flushRafs()
    test.read()
    expect(test.scrollCalls()).toBe(0)

    test.state.onMomentumScrollBegin()
    vi.advanceTimersByTime(1)
    flushRafs()
    test.read()
    expect(test.scrollCalls()).toBe(0)

    // The cancelled drag fallback must not steal control from an active fling.
    test.state.onListContentSizeChange(400, CONTENT_HEIGHT + 400)
    vi.advanceTimersByTime(40)
    flushRafs()
    expect(test.scrollCalls()).toBe(0)

    test.state.onListMomentumEnd(scrollEvent(MAX_OFFSET + 400, 0, CONTENT_HEIGHT + 400))
    test.state.onListContentSizeChange(400, CONTENT_HEIGHT + 500)
    flushScroll(test.render)
    expect(test.scrollCalls()).toBeGreaterThan(0)
  }))

  it('settles at 120ms when edge release has no momentum', scrollCases(graceCases, ({ platform, velocity }) => {
    const test = setup('grace-no-momentum', platform)
    test.state.onListScroll(scrollEvent(MAX_OFFSET - 260))
    test.clearScrollCalls()
    test.state.onScrollBeginDrag(scrollEvent(MAX_OFFSET - 260))
    test.state.onListScroll(scrollEvent(MAX_OFFSET - 30))
    test.state.onListDragEnd(scrollEvent(MAX_OFFSET - 30, velocity))

    vi.advanceTimersByTime(119)
    flushRafs()
    expect(test.scrollCalls()).toBe(0)
    vi.advanceTimersByTime(1)
    flushRafs()
    expect(test.scrollCalls()).toBeGreaterThan(0)

    test.clearScrollCalls()
    test.appendMessage()
    flushScroll(test.render)
    expect(test.scrollCalls()).toBeGreaterThan(0)
  }))

  it('keeps following after send supersedes the drag grace deadline', scrollCases(graceCases, ({ platform, velocity }) => {
    const test = setup('grace-send', platform)
    test.state.onScrollBeginDrag(scrollEvent(MAX_OFFSET))
    test.state.onListScroll(scrollEvent(MAX_OFFSET - 300))
    test.state.onListDragEnd(scrollEvent(MAX_OFFSET - 300, velocity))
    vi.advanceTimersByTime(60)
    test.clearScrollCalls()

    test.state.beginSendScroll()
    flushRafs()
    expect(test.scrollCalls()).toBeGreaterThan(0)
    expect(test.read().awayFromLatest).toBe(false)

    vi.advanceTimersByTime(59)
    flushRafs()
    test.clearScrollCalls()
    vi.advanceTimersByTime(1)
    flushRafs()
    expect(test.read().awayFromLatest).toBe(false)
    test.appendMessage()
    flushScroll(test.render)
    expect(test.scrollCalls()).toBeGreaterThan(0)
  }))

  it('ignores an already queued drag fallback after send changes the scroll intent', () => {
    const test = setup('grace-stale-intent')
    test.state.onScrollBeginDrag(scrollEvent(MAX_OFFSET))
    test.state.onListScroll(scrollEvent(MAX_OFFSET - 300))
    const timerSpy = vi.spyOn(globalThis, 'setTimeout')
    test.state.onListDragEnd(scrollEvent(MAX_OFFSET - 300))
    const fallback = timerSpy.mock.calls.find(([, delay]) => delay === 120)?.[0]
    timerSpy.mockRestore()
    expect(typeof fallback).toBe('function')

    test.state.beginSendScroll()
    // Simulate a native callback already dispatched when its timer is cancelled.
    if (typeof fallback === 'function') fallback()
    expect(test.read().awayFromLatest).toBe(false)
    test.clearScrollCalls()
    test.appendMessage()
    flushScroll(test.render)
    expect(test.scrollCalls()).toBeGreaterThan(0)
  })

  it('does not treat the end of an upward fling as a reason to snap back', () => {
    const test = setup('sess-up-fling')
    test.clearScrollCalls()

    test.state.onScrollBeginDrag(scrollEvent(MAX_OFFSET))
    test.state.onListScroll(scrollEvent(MAX_OFFSET - 12))
    test.state.onListDragEnd(scrollEvent(MAX_OFFSET - 15))
    test.state.onMomentumScrollBegin()
    test.state.onListScroll(scrollEvent(MAX_OFFSET - 300))
    test.state.onListMomentumEnd(scrollEvent(MAX_OFFSET - 300))
    flushScroll(test.render)

    expect(test.scrollCalls()).toBe(0)
    expect(test.read().awayFromLatest).toBe(true)
  })

  it('settles after a downward fling that reaches the edge', () => {
    const test = setup('sess-down-fling')
    test.state.onListScroll(scrollEvent(MAX_OFFSET - 600))
    test.clearScrollCalls()

    test.state.onScrollBeginDrag(scrollEvent(MAX_OFFSET - 600))
    test.state.onListScroll(scrollEvent(MAX_OFFSET - 300))
    test.state.onListDragEnd(scrollEvent(MAX_OFFSET - 300))
    test.state.onMomentumScrollBegin()
    test.state.onListScroll(scrollEvent(MAX_OFFSET - 50))
    test.state.onListMomentumEnd(scrollEvent(MAX_OFFSET - 30))
    flushScroll(test.render)

    expect(test.scrollCalls()).toBeGreaterThan(0)
  })
})

it('retains live tail anchors while streaming and rebuilds for paging, earlier edits and changed ownership', () => {
  const layout = createTranscriptLayout({ parseBlocks: () => [], extractFiles: () => [] })
  const reply = (id: string, turn: string, text: string): ChatItem => ({
    kind: 'message', role: 'assistant', sessionId: 's', createdAt: 1, id, turn, text, streaming: true,
  })
  const head = reply('a', '1', 'first')
  const tail = reply('b', '2', 'next')
  const initial = layout([head, tail], true)
  const changed = reply('b', '2', 'updated')
  const next = layout([head, changed], true)
  expect(next.chunkedSections[0]).toBe(initial.chunkedSections[0])
  expect(next.chunkedSections).toEqual(chatSections([head, changed]))
  expect(initial.chunkedSections).toEqual(chatSections([head, tail]))
  const earlier = reply('prefix', '2', 'earlier')
  const paged = layout([head, earlier, changed], true)
  expect(paged.chunkedSections.at(-1)?.key).toBe(initial.chunkedSections.at(-1)?.key)
  const corrected = reply('a', '1', 'corrected')
  const edited = layout([corrected, earlier, tail], true)
  expect(edited.visibleSections).toEqual(chatSections([corrected, earlier, tail], paged.visibleSections))
  const moved = reply('b', '3', 'moved')
  expect(layout([corrected, earlier, moved], false).visibleSections)
    .toEqual(chatSections([corrected, earlier, moved], edited.visibleSections))
})
