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
import { chatSections } from '../src/state/message-helpers'
import { updateBrowseEntry } from '../src/services/browse-memory'
import type { DisplayChatSection } from '../src/screens/chat/transcript-chunks'
import { TAIL_EXPAND_STEP, TAIL_WINDOW_SIZE, useChatScroll } from '../src/screens/chat/use-chat-scroll'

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

describe('useChatScroll progressive tail expansion state machine', () => {
  let nextRafId = 1
  const rafQueue = new Map<number, () => void>()
  const originalRaf = globalThis.requestAnimationFrame
  const originalCaf = globalThis.cancelAnimationFrame

  beforeEach(() => {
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
  })

  afterEach(() => {
    ;(Platform as { OS: string }).OS = 'android'
    hookHarness.reset()
    vi.useRealTimers()
    globalThis.requestAnimationFrame = originalRaf
    globalThis.cancelAnimationFrame = originalCaf
  })

  const flushRafs = () => {
    const callbacks = [...rafQueue.values()]
    rafQueue.clear()
    for (const cb of callbacks) cb()
  }

  const settle = <T,>(render: () => T): T => {
    let result = hookHarness.runRender(render)
    for (let guard = 0; guard < 6 && hookHarness.isDirty(); guard += 1) {
      result = hookHarness.runRender(render)
    }
    return result
  }

  it('expands incrementally by TAIL_EXPAND_STEP on top-edge drag with 1-frame anchor handshake instead of dumping all history', () => {
    const session = makeSession('sess-long-1')
    const messages = makeMessages(session.sessionId, 12)
    const visibleSections = chatSections(messages)
    const setTrajectory = vi.fn()
    const render = () => useChatScroll({
      session,
      messages,
      visibleMessages: messages,
      visibleSections,
      memoryScope: 'scope',
      memoryKey: `scope:${session.sessionId}`,
      panelOpen: false,
      historyLoadingOlder: false,
      busy: undefined,
      setTrajectory,
    })

    let state = settle(render)
    expect(state.displaySections).toHaveLength(TAIL_WINDOW_SIZE)
    expect(state.maintainVisibleContentPosition).toBeUndefined()

    // No blind post-switch timer should silently dump earlier history while idle.
    vi.advanceTimersByTime(1_000)
    state = settle(render)
    expect(state.displaySections).toHaveLength(TAIL_WINDOW_SIZE)

    // Dragging near the top edge (offset 0) arms anchoring first and prepends
    // one bounded chunk on the next rAF rather than dumping all 12 sections.
    state.onScrollBeginDrag()
    state = settle(render)
    expect(state.maintainVisibleContentPosition).toEqual({ minIndexForVisible: 0 })
    expect(rafQueue.size).toBe(1)

    flushRafs()
    state = settle(render)
    expect(state.displaySections).toHaveLength(TAIL_WINDOW_SIZE + TAIL_EXPAND_STEP)
  })

  it('fills a short tail slice one row at a time after drawer closes even when flexGrow keeps contentHeight equal to viewportHeight', () => {
    const session = makeSession('sess-short-tail')
    const messages = makeMessages(session.sessionId, 10)
    const visibleSections = chatSections(messages)
    const setTrajectory = vi.fn()
    const drawerOpenRef = { current: true }
    const onDrawerClosedRef: { current: (() => void) | undefined } = { current: undefined }
    const render = () => useChatScroll({
      session,
      messages,
      visibleMessages: messages,
      visibleSections,
      memoryScope: 'scope',
      memoryKey: `scope:${session.sessionId}`,
      panelOpen: false,
      historyLoadingOlder: false,
      busy: undefined,
      setTrajectory,
      drawerOpenRef,
      onDrawerClosedRef,
    })

    let state = settle(render)
    state.onListLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 411, height: 800 } } } as never)
    state.onListContentSizeChange(411, 800)
    // While drawer covers the list, short-tail fill must stay dormant.
    vi.advanceTimersByTime(500)
    state = settle(render)
    expect(state.displaySections).toHaveLength(TAIL_WINDOW_SIZE)

    // Once drawer closes, short-tail fill pulls 1 row after settle delay.
    drawerOpenRef.current = false
    onDrawerClosedRef.current?.()
    vi.advanceTimersByTime(200)
    state = settle(render)
    flushRafs()
    state = settle(render)
    expect(state.displaySections).toHaveLength(TAIL_WINDOW_SIZE + 1)

    // Even without a second onContentSizeChange (flexGrow keeps height === 800),
    // the next step still runs until content exceeds viewport + buffer.
    vi.advanceTimersByTime(200)
    state = settle(render)
    flushRafs()
    state = settle(render)
    expect(state.displaySections).toHaveLength(TAIL_WINDOW_SIZE + 2)

    // Once content grows past viewport + margin, auto-fill stops cleanly.
    state.onListContentSizeChange(411, 1100)
    vi.advanceTimersByTime(500)
    flushRafs()
    state = settle(render)
    expect(state.displaySections).toHaveLength(TAIL_WINDOW_SIZE + 2)
  })

  it('does not poison browseMemory with atBottom:false on programmatic content-growth scroll while bottom-pinned', () => {
    vi.mocked(updateBrowseEntry).mockClear()
    const session = makeSession('sess-pin-guard')
    const messages = makeMessages(session.sessionId, 8)
    const visibleSections = chatSections(messages)
    const setTrajectory = vi.fn()
    const render = () => useChatScroll({
      session,
      messages,
      visibleMessages: messages,
      visibleSections,
      memoryScope: 'scope',
      memoryKey: `scope:${session.sessionId}`,
      panelOpen: false,
      historyLoadingOlder: false,
      busy: undefined,
      setTrajectory,
    })

    const state = settle(render)
    // First land at the bottom so `initialPinRef` clears while `pinToBottomRef` stays true.
    state.onListScroll({
      nativeEvent: {
        contentOffset: { x: 0, y: 400 },
        contentSize: { width: 411, height: 1200 },
        layoutMeasurement: { width: 411, height: 800 },
      },
    } as never)
    vi.mocked(updateBrowseEntry).mockClear()
    vi.advanceTimersByTime(300)

    // Now content grows from 1200 -> 2400 while offset stays at 400 before scrollToEnd lands.
    state.onListScroll({
      nativeEvent: {
        contentOffset: { x: 0, y: 400 },
        contentSize: { width: 411, height: 2400 },
        layoutMeasurement: { width: 411, height: 800 },
      },
    } as never)
    expect(updateBrowseEntry).not.toHaveBeenCalled()
  })

  it('expands the tail window on non-drag upward scroll (mouse wheel/keyboard/TalkBack) and preserves top row when new turns append', () => {
    const session = makeSession('sess-wheel-and-append')
    let messages = makeMessages(session.sessionId, 12)
    let visibleSections = chatSections(messages)
    const setTrajectory = vi.fn()
    const render = () => useChatScroll({
      session,
      messages,
      visibleMessages: messages,
      visibleSections,
      memoryScope: 'scope',
      memoryKey: `scope:${session.sessionId}`,
      panelOpen: false,
      historyLoadingOlder: false,
      busy: undefined,
      setTrajectory,
    })

    let state = settle(render)
    flushRafs()
    state = settle(render)
    expect(state.displaySections).toHaveLength(TAIL_WINDOW_SIZE)

    // Settle at bottom first (`y = 600, contentSize = 1400, viewport = 800`).
    state.onListScroll({
      nativeEvent: {
        contentOffset: { x: 0, y: 600 },
        contentSize: { width: 411, height: 1400 },
        layoutMeasurement: { width: 411, height: 800 },
      },
    } as never)

    // Mouse wheel / TalkBack scrolls upward without emitting onScrollBeginDrag.
    state.onListScroll({
      nativeEvent: {
        contentOffset: { x: 0, y: 480 },
        contentSize: { width: 411, height: 1400 },
        layoutMeasurement: { width: 411, height: 800 },
      },
    } as never)
    state = settle(render)
    flushRafs()
    state = settle(render)
    expect(state.displaySections).toHaveLength(TAIL_WINDOW_SIZE + TAIL_EXPAND_STEP)
    const firstMountedKeyBeforeAppend = state.displaySections[0]!.key

    // While user is reading inside the sliced window, a new turn appends at the bottom.
    // The first mounted row must remain mounted rather than being evicted by `slice(-N)`.
    messages = [
      ...messages,
      {
        kind: 'message',
        id: 'msg-appended',
        sessionId: session.sessionId,
        createdAt: 99_999,
        role: 'assistant',
        text: 'Appended live turn',
      },
    ]
    visibleSections = chatSections(messages)
    state = settle(render)
    expect(state.displaySections[0]!.key).toBe(firstMountedKeyBeforeAppend)
    expect(state.displaySections).toHaveLength(TAIL_WINDOW_SIZE + TAIL_EXPAND_STEP + 1)
  })

  it('cancels an in-flight tail expansion rAF when switching to another session', () => {
    let session = makeSession('sess-a')
    let messages = makeMessages(session.sessionId, 12)
    let visibleSections = chatSections(messages)
    const setTrajectory = vi.fn()
    const render = () => useChatScroll({
      session,
      messages,
      visibleMessages: messages,
      visibleSections,
      memoryScope: 'scope',
      memoryKey: `scope:${session.sessionId}`,
      panelOpen: false,
      historyLoadingOlder: false,
      busy: undefined,
      setTrajectory,
    })

    let state = settle(render)
    flushRafs()
    state.onScrollBeginDrag()
    state = settle(render)
    expect(rafQueue.size).toBe(1)
    const staleTailRafId = [...rafQueue.keys()][0]!

    // Switch session before the rAF fires: previous tail rAF must be cancelled and
    // new session starts cleanly sliced with anchoring disarmed even after scroll rAFs flush.
    session = makeSession('sess-b')
    messages = makeMessages(session.sessionId, 10)
    visibleSections = chatSections(messages)
    state = settle(render)
    expect(rafQueue.has(staleTailRafId)).toBe(false)
    flushRafs()
    state = settle(render)
    expect(state.displaySections).toHaveLength(TAIL_WINDOW_SIZE)
    expect(state.maintainVisibleContentPosition).toBeUndefined()
  })

  it('suppresses auto-scroll while searching and expands tail window without anchoring on scrollToSectionKey', () => {
    const session = makeSession('sess-search-1')
    let messages = makeMessages(session.sessionId, 12)
    let visibleSections = chatSections(messages)
    let searchActive = true
    const setTrajectory = vi.fn()
    const scrollToIndex = vi.fn()
    const scrollToOffset = vi.fn()
    const scrollToEnd = vi.fn()

    const render = () => {
      const hook = useChatScroll({
        session,
        messages,
        visibleMessages: messages,
        visibleSections,
        memoryScope: 'scope',
        memoryKey: `scope:${session.sessionId}`,
        panelOpen: false,
        searchActive,
        historyLoadingOlder: false,
        busy: undefined,
        setTrajectory,
      })
      ;(hook.listRef as { current: unknown }).current = {
        scrollToIndex,
        scrollToOffset,
        scrollToEnd,
      }
      return hook
    }

    let state = settle(render)
    flushRafs()
    vi.advanceTimersByTime(50)
    expect(scrollToEnd).not.toHaveBeenCalled()

    // Streaming delta while searchActive=true must not yank user back to bottom.
    messages = [
      ...messages,
      {
        kind: 'message',
        id: 'sess-search-1-stream',
        sessionId: session.sessionId,
        createdAt: 20_000,
        role: 'assistant',
        text: 'Streaming chunk while searching',
        streaming: true,
      },
    ]
    visibleSections = chatSections(messages)
    state = settle(render)
    flushRafs()
    expect(scrollToEnd).not.toHaveBeenCalled()

    // Jump to an early section outside the initial tail window (index 1 of 13).
    const targetKey = visibleSections[1]!.key
    state.scrollToSectionKey(targetKey)
    state = settle(render)
    expect(state.maintainVisibleContentPosition).toBeUndefined()
    expect(state.displaySections.some(sec => sec.key === targetKey)).toBe(true)

    flushRafs()
    expect(scrollToIndex).toHaveBeenCalledWith({
      index: state.displaySections.findIndex(sec => sec.key === targetKey),
      animated: true,
      viewPosition: 0.35,
    })

    // Bounded retries on onScrollToIndexFailed, cancelled cleanly by user drag.
    scrollToIndex.mockClear()
    state.onScrollToIndexFailed({ index: 2, averageItemLength: 120 })
    expect(scrollToOffset).toHaveBeenCalledWith({ offset: 240, animated: false })
    vi.advanceTimersByTime(60)
    expect(scrollToIndex).toHaveBeenCalledTimes(1)

    state.onScrollToIndexFailed({ index: 2, averageItemLength: 120 })
    state.onScrollBeginDrag()
    vi.advanceTimersByTime(60)
    expect(scrollToIndex).toHaveBeenCalledTimes(1)

    // Exiting search keeps the expanded window intact without shrinking jump.
    const countBeforeExit = state.displaySections.length
    searchActive = false
    state = settle(render)
    expect(state.displaySections).toHaveLength(countBeforeExit)
  })

  it('re-schedules search scrollToIndex when streaming updates cancel the pending rAF before it fires', () => {
    const session = makeSession('sess-search-raf-cancel')
    let messages = makeMessages(session.sessionId, 13)
    let visibleSections = chatSections(messages)
    const scrollToIndex = vi.fn()
    const scrollToOffset = vi.fn()
    const scrollToEnd = vi.fn()
    const setTrajectory = vi.fn()

    const render = () => {
      const hook = useChatScroll({
        session,
        messages,
        visibleMessages: messages,
        visibleSections,
        memoryScope: 'scope',
        memoryKey: `scope:${session.sessionId}`,
        panelOpen: false,
        searchActive: true,
        historyLoadingOlder: false,
        busy: undefined,
        setTrajectory,
      })
      hook.listRef.current = { scrollToIndex, scrollToOffset, scrollToEnd } as never
      return hook
    }

    let state = settle(render)
    flushRafs()
    scrollToIndex.mockClear()

    const targetKey = visibleSections[1]!.key
    state.scrollToSectionKey(targetKey)
    state = settle(render)
    expect(state.displaySections.some(sec => sec.key === targetKey)).toBe(true)
    expect(scrollToIndex).not.toHaveBeenCalled()

    // Streaming delta arrives before the first rAF fires, cancelling the effect rAF.
    messages = [
      ...messages,
      {
        kind: 'message',
        id: 'sess-search-raf-cancel-delta',
        sessionId: session.sessionId,
        createdAt: 30_000,
        role: 'assistant',
        text: 'Streaming update mid-jump',
        streaming: true,
      },
    ]
    visibleSections = chatSections(messages)
    state = settle(render)
    flushRafs()

    const expectedIndex = state.displaySections.findIndex(sec => sec.key === targetKey)
    expect(scrollToIndex).toHaveBeenCalledTimes(1)
    expect(scrollToIndex).toHaveBeenCalledWith({
      index: expectedIndex,
      animated: true,
      viewPosition: 0.35,
    })
  })

  it('uses native ScrollResponder scrollToEnd on Android and measured scrollToOffset on iOS', () => {
    const session = makeSession('sess-platform-scroll')
    const messages = makeMessages(session.sessionId, 4)
    const visibleSections = chatSections(messages)
    const setTrajectory = vi.fn()
    const flatListScrollToEnd = vi.fn()
    const scrollToOffset = vi.fn()
    const responderScrollToEnd = vi.fn()
    let responderAvailable = true

    const render = (sess: RemoteSession) => {
      const hook = useChatScroll({
        session: sess,
        messages,
        visibleMessages: messages,
        visibleSections,
        memoryScope: 'scope',
        memoryKey: `scope:${sess.sessionId}`,
        panelOpen: false,
        historyLoadingOlder: false,
        busy: undefined,
        setTrajectory,
      })
      hook.listRef.current = {
        scrollToEnd: flatListScrollToEnd,
        scrollToOffset,
        scrollToIndex: vi.fn(),
        getScrollResponder: () => (responderAvailable ? { scrollToEnd: responderScrollToEnd } : null),
      } as never
      return hook
    }

    ;(Platform as { OS: string }).OS = 'android'
    let state = settle(() => render(session))
    state.onListLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 400, height: 800 } } } as never)
    state.onListContentSizeChange(400, 2000)
    flushRafs()
    expect(responderScrollToEnd).toHaveBeenCalledWith({ animated: false })
    expect(flatListScrollToEnd).not.toHaveBeenCalled()

    // When responder is null (e.g. pre-mount), Android falls back to measured scrollToOffset,
    // or FlatList.scrollToEnd if unmeasured.
    responderAvailable = false
    scrollToOffset.mockClear()
    vi.advanceTimersByTime(40)
    state.onListContentSizeChange(400, 2100)
    flushRafs()
    expect(scrollToOffset).toHaveBeenCalledWith({ offset: 1300, animated: false })
    expect(flatListScrollToEnd).not.toHaveBeenCalled()

    const unmeasuredSession = makeSession('sess-platform-unmeasured')
    scrollToOffset.mockClear()
    flatListScrollToEnd.mockClear()
    state = settle(() => render(unmeasuredSession))
    vi.advanceTimersByTime(40)
    flushRafs()
    expect(flatListScrollToEnd).toHaveBeenCalledWith({ animated: false })
    responderAvailable = true

    // Switch to iOS on a fresh session: uses measured contentHeight - viewportHeight,
    // including shortConversation (offset: 0) and shrinking content updates.
    ;(Platform as { OS: string }).OS = 'ios'
    responderScrollToEnd.mockClear()
    flatListScrollToEnd.mockClear()
    scrollToOffset.mockClear()
    const iosSession = makeSession('sess-platform-ios')
    state = settle(() => render(iosSession))
    scrollToOffset.mockClear()
    state.onListLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 400, height: 800 } } } as never)
    state.onListContentSizeChange(400, 800)
    vi.advanceTimersByTime(40)
    flushRafs()
    expect(scrollToOffset).toHaveBeenCalledWith({ offset: 0, animated: false })

    scrollToOffset.mockClear()
    vi.advanceTimersByTime(40)
    state.onListContentSizeChange(400, 2450)
    flushRafs()
    expect(scrollToOffset).toHaveBeenCalledWith({ offset: 1650, animated: false })

    // Shrinking content (e.g. ReplyStatusBanner unmount) must use the new smaller height.
    scrollToOffset.mockClear()
    vi.advanceTimersByTime(40)
    state.onListContentSizeChange(400, 1900)
    flushRafs()
    expect(scrollToOffset).toHaveBeenCalledWith({ offset: 1100, animated: false })
    expect(responderScrollToEnd).not.toHaveBeenCalled()
    expect(flatListScrollToEnd).not.toHaveBeenCalled()
  })

  it('guards in-flight programmatic scroll from non-drag upward misdetection and retries boundedly until bottom lands', () => {
    vi.mocked(updateBrowseEntry).mockClear()
    const session = makeSession('sess-guard-retry')
    let messages = makeMessages(session.sessionId, 12)
    let visibleSections = chatSections(messages)
    const setTrajectory = vi.fn()
    const responderScrollToEnd = vi.fn()

    const render = () => {
      const hook = useChatScroll({
        session,
        messages,
        visibleMessages: messages,
        visibleSections,
        memoryScope: 'scope',
        memoryKey: `scope:${session.sessionId}`,
        panelOpen: false,
        historyLoadingOlder: false,
        busy: undefined,
        setTrajectory,
      })
      hook.listRef.current = {
        scrollToEnd: vi.fn(),
        scrollToOffset: vi.fn(),
        scrollToIndex: vi.fn(),
        getScrollResponder: () => ({ scrollToEnd: responderScrollToEnd }),
      } as never
      return hook
    }

    let state = settle(render)
    state.onListLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 400, height: 800 } } } as never)
    state.onListContentSizeChange(400, 2400)
    flushRafs()
    expect(responderScrollToEnd).toHaveBeenCalledTimes(1)

    // Overshoot scroll event followed by a smaller offset while still !atBottom
    // must NOT detach follow mode, expand tail window, or poison browseMemory.
    state.onListScroll({
      nativeEvent: {
        contentOffset: { x: 0, y: 1200 },
        contentSize: { width: 400, height: 2400 },
        layoutMeasurement: { width: 400, height: 800 },
      },
    } as never)
    vi.advanceTimersByTime(40)
    flushRafs()
    expect(responderScrollToEnd).toHaveBeenCalledTimes(2)

    state.onListScroll({
      nativeEvent: {
        contentOffset: { x: 0, y: 900 },
        contentSize: { width: 400, height: 2400 },
        layoutMeasurement: { width: 400, height: 800 },
      },
    } as never)
    state = settle(render)
    expect(state.displaySections).toHaveLength(TAIL_WINDOW_SIZE)
    expect(state.awayFromLatest).toBe(false)
    expect(updateBrowseEntry).not.toHaveBeenCalled()

    // Retries remain bounded to MAX_BOTTOM_SETTLE_RETRIES (3).
    for (let i = 0; i < 6; i += 1) {
      vi.advanceTimersByTime(40)
      flushRafs()
      state.onListScroll({
        nativeEvent: {
          contentOffset: { x: 0, y: 900 },
          contentSize: { width: 400, height: 2400 },
          layoutMeasurement: { width: 400, height: 800 },
        },
      } as never)
    }
    vi.advanceTimersByTime(40)
    flushRafs()
    // 1 initial + 3 retries = 4 total commands despite 7 !atBottom scroll events.
    expect(responderScrollToEnd).toHaveBeenCalledTimes(4)

    // Landing at bottom clears initialPinRef; verify the timed 180ms guard works
    // independently on a streaming update while initialPinRef is false.
    state.onListScroll({
      nativeEvent: {
        contentOffset: { x: 0, y: 1600 },
        contentSize: { width: 400, height: 2400 },
        layoutMeasurement: { width: 400, height: 800 },
      },
    } as never)
    messages = [
      ...messages,
      {
        kind: 'message',
        id: 'sess-guard-stream',
        sessionId: session.sessionId,
        createdAt: 50_000,
        role: 'assistant',
        text: 'Streaming chunk',
        streaming: true,
      },
    ]
    visibleSections = chatSections(messages)
    vi.advanceTimersByTime(40)
    state = settle(render)
    flushRafs()
    expect(responderScrollToEnd).toHaveBeenCalledTimes(5)

    // Within 180ms of programmatic scroll, overshoot -> smaller offset stays pinned.
    vi.advanceTimersByTime(50)
    state.onListScroll({
      nativeEvent: {
        contentOffset: { x: 0, y: 1700 },
        contentSize: { width: 400, height: 2800 },
        layoutMeasurement: { width: 400, height: 800 },
      },
    } as never)
    state.onListScroll({
      nativeEvent: {
        contentOffset: { x: 0, y: 1500 },
        contentSize: { width: 400, height: 2800 },
        layoutMeasurement: { width: 400, height: 800 },
      },
    } as never)
    state = settle(render)
    expect(state.awayFromLatest).toBe(false)

    // Once the 180ms guard expires, non-drag upward scroll detaches and expands normally.
    vi.advanceTimersByTime(200)
    state.onListScroll({
      nativeEvent: {
        contentOffset: { x: 0, y: 480 },
        contentSize: { width: 400, height: 2800 },
        layoutMeasurement: { width: 400, height: 800 },
      },
    } as never)
    state = settle(render)
    flushRafs()
    state = settle(render)
    expect(state.awayFromLatest).toBe(true)
    expect(state.displaySections).toHaveLength(TAIL_WINDOW_SIZE + 1 + TAIL_EXPAND_STEP)
  })

  it('does not deduplicate first onListContentSizeChange after switching to a session with identical content size', () => {
    let session = makeSession('sess-same-size-a')
    let messages = makeMessages(session.sessionId, 3)
    let visibleSections = chatSections(messages)
    const setTrajectory = vi.fn()
    const responderScrollToEnd = vi.fn()

    const render = () => {
      const hook = useChatScroll({
        session,
        messages,
        visibleMessages: messages,
        visibleSections,
        memoryScope: 'scope',
        memoryKey: `scope:${session.sessionId}`,
        panelOpen: false,
        historyLoadingOlder: false,
        busy: undefined,
        setTrajectory,
      })
      hook.listRef.current = {
        scrollToEnd: vi.fn(),
        scrollToOffset: vi.fn(),
        scrollToIndex: vi.fn(),
        getScrollResponder: () => ({ scrollToEnd: responderScrollToEnd }),
      } as never
      return hook
    }

    let state = settle(render)
    state.onListLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 400, height: 800 } } } as never)
    state.onListContentSizeChange(400, 1500)
    flushRafs()
    expect(responderScrollToEnd).toHaveBeenCalledTimes(1)

    // Switch to another session whose content size is also (400, 1500).
    // Drain the 32ms/33ms initial timers and clear mock BEFORE calling onListContentSizeChange
    // so only the non-deduplicated onListContentSizeChange callback can trigger the scroll.
    session = makeSession('sess-same-size-b')
    messages = makeMessages(session.sessionId, 4)
    visibleSections = chatSections(messages)
    state = settle(render)
    vi.advanceTimersByTime(100)
    flushRafs()
    vi.advanceTimersByTime(100)
    flushRafs()
    responderScrollToEnd.mockClear()
    vi.advanceTimersByTime(40)
    expect(responderScrollToEnd).not.toHaveBeenCalled()

    state.onListContentSizeChange(400, 1500)
    flushRafs()
    expect(responderScrollToEnd).toHaveBeenCalledTimes(1)
  })

  it('recomputes tailLimit on cold load when chunked markdown messages arrive and scrolls to bottom', () => {
    const session = makeSession('sess-cold-chunked')
    let messages: ChatItem[] = []
    let visibleSections: DisplayChatSection[] = []
    const setTrajectory = vi.fn()
    const responderScrollToEnd = vi.fn()

    const render = () => {
      const hook = useChatScroll({
        session,
        messages,
        visibleMessages: messages,
        visibleSections,
        memoryScope: 'scope',
        memoryKey: `scope:${session.sessionId}`,
        panelOpen: false,
        historyLoadingOlder: false,
        busy: undefined,
        setTrajectory,
      })
      hook.listRef.current = {
        scrollToEnd: vi.fn(),
        scrollToOffset: vi.fn(),
        scrollToIndex: vi.fn(),
        getScrollResponder: () => ({ scrollToEnd: responderScrollToEnd }),
      } as never
      return hook
    }

    // Initial render while session history is still syncing (0 messages).
    let state = settle(render)
    state.onListLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 400, height: 800 } } } as never)
    expect(state.displaySections).toHaveLength(0)

    // Sync finishes: long assistant reply arrives split into 5 lightweight markdown chunks (weight 1 each).
    const assistantMsg = {
      kind: 'message' as const,
      id: 'cold-msg-1',
      sessionId: session.sessionId,
      createdAt: 1_000,
      role: 'assistant' as const,
      text: 'Long reply',
    }
    messages = [assistantMsg]
    visibleSections = Array.from({ length: 5 }, (_, chunkIndex) => ({
      kind: 'markdown-chunk' as const,
      key: chunkIndex === 0 ? 'cold-msg-1' : `cold-msg-1#md:${chunkIndex}`,
      sourceKey: 'cold-msg-1',
      turn: undefined,
      item: assistantMsg,
      nodes: [],
      referencedFiles: [],
      chunkIndex,
      chunkCount: 5,
      chunkWeight: 1,
      compact: false,
      showActions: true,
      isProcessSection: false,
    }))

    state = settle(render)
    // resolveInitialTailLimit returns 3 (> TAIL_WINDOW_SIZE=2) when tail chunks have weight 1 (< 6).
    expect(state.displaySections).toHaveLength(3)
    expect(state.displaySections.map(sec => sec.key)).toEqual([
      'cold-msg-1#md:2',
      'cold-msg-1#md:3',
      'cold-msg-1#md:4',
    ])

    state.onListContentSizeChange(400, 1800)
    vi.advanceTimersByTime(40)
    flushRafs()
    expect(responderScrollToEnd).toHaveBeenCalledWith({ animated: false })
  })

  it('does not re-pin on upward drag ending within LATEST_EDGE_PX or upward velocity, and preserves tail window across firstKey rename', () => {
    const session = makeSession('sess-upward-guard')
    let messages: ChatItem[] = [
      ...makeMessages(session.sessionId, 10),
      {
        kind: 'message',
        id: 'cursor-assistant-live',
        sessionId: session.sessionId,
        createdAt: 20_000,
        role: 'assistant',
        text: 'Streaming chunk 1',
        streaming: true,
      },
    ]
    let visibleSections = chatSections(messages)
    const setTrajectory = vi.fn()
    const responderScrollToEnd = vi.fn()

    const render = () => {
      const hook = useChatScroll({
        session,
        messages,
        visibleMessages: messages,
        visibleSections,
        memoryScope: 'scope',
        memoryKey: `scope:${session.sessionId}`,
        panelOpen: false,
        historyLoadingOlder: false,
        busy: undefined,
        setTrajectory,
      })
      hook.listRef.current = {
        scrollToEnd: vi.fn(),
        scrollToOffset: vi.fn(),
        scrollToIndex: vi.fn(),
        getScrollResponder: () => ({ scrollToEnd: responderScrollToEnd }),
      } as never
      return hook
    }

    let state = settle(render)
    state.onListLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 400, height: 800 } } } as never)
    state.onListContentSizeChange(400, 2400)
    flushRafs()
    expect(responderScrollToEnd).toHaveBeenCalledTimes(1)

    // Land at bottom
    state.onListScroll({
      nativeEvent: {
        contentOffset: { x: 0, y: 1600 },
        contentSize: { width: 400, height: 2400 },
        layoutMeasurement: { width: 400, height: 800 },
      },
    } as never)

    // Expand tail window first so firstKey is anchored on a real section (e.g. cursor-assistant-live or earlier)
    responderScrollToEnd.mockClear()

    // Simulate upward drag starting at y=1600 and releasing at y=1560 (within LATEST_EDGE_PX = 64) with upward velocity
    state.onScrollBeginDrag({
      nativeEvent: {
        contentOffset: { x: 0, y: 1600 },
        contentSize: { width: 400, height: 2400 },
        layoutMeasurement: { width: 400, height: 800 },
      },
    } as never)
    state.onListScroll({
      nativeEvent: {
        contentOffset: { x: 0, y: 1560 },
        contentSize: { width: 400, height: 2400 },
        layoutMeasurement: { width: 400, height: 800 },
        velocity: { x: 0, y: -1.5 },
      },
    } as never)
    state.onListDragEnd({
      nativeEvent: {
        contentOffset: { x: 0, y: 1560 },
        contentSize: { width: 400, height: 2400 },
        layoutMeasurement: { width: 400, height: 800 },
        velocity: { x: 0, y: -1.5 },
      },
    } as never)
    vi.advanceTimersByTime(50)
    flushRafs()
    // Upward drag release within LATEST_EDGE_PX must NOT re-pin or pull back to bottom
    expect(responderScrollToEnd).not.toHaveBeenCalled()

    // Subsequent streaming content size growth while detached must also NOT pull back to bottom
    messages = [
      ...messages.slice(0, -1),
      {
        kind: 'message',
        id: 'cursor-assistant-live',
        sessionId: session.sessionId,
        createdAt: 20_000,
        role: 'assistant',
        text: 'Streaming chunk 1 + chunk 2',
        streaming: true,
      },
    ]
    visibleSections = chatSections(messages)
    state = settle(render)
    state.onListContentSizeChange(400, 2600)
    vi.advanceTimersByTime(50)
    flushRafs()
    expect(responderScrollToEnd).not.toHaveBeenCalled()

    // Now test effectiveFirstKey disappearance (e.g. cursor-assistant-live finalized or history replaced)
    // Expand tail window first via top-edge scroll
    state.onListScroll({
      nativeEvent: {
        contentOffset: { x: 0, y: 100 },
        contentSize: { width: 400, height: 2600 },
        layoutMeasurement: { width: 400, height: 800 },
      },
    } as never)
    state = settle(render)
    flushRafs()
    state = settle(render)
    const expandedCount = state.displaySections.length
    expect(expandedCount).toBeGreaterThan(TAIL_WINDOW_SIZE)

    // Rename all section keys (simulating history replacement or finalizeAssistantLive renaming)
    messages = messages.map((item, idx) => ({ ...item, id: `renamed-${idx}` }))
    visibleSections = chatSections(messages)
    state = settle(render)
    expect(state.displaySections.length).toBe(expandedCount)
  })
})
