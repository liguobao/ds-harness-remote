import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type RefObject } from 'react'
import { FlatList, Keyboard, Platform, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent } from 'react-native'
import { updateBrowseEntry, useBrowseMemory, type ReadingPosition } from '../../services/browse-memory'
import { computeStreamingSignature, LATEST_EDGE_PX } from '../../state/message-helpers'
import type { ChatItem, RemoteSession } from '../../types'
import { reachedHistoryEdge } from './history-gesture'
import { resolveInitialTailLimit, resolveReadingAnchorIndex, type DisplayChatSection } from './transcript-chunks'

type Options = {
  session: RemoteSession | undefined
  messages: ChatItem[]
  visibleMessages: ChatItem[]
  visibleSections: readonly DisplayChatSection[]
  memoryScope: string
  memoryKey: string
  panelOpen: boolean
  searchActive?: boolean
  historyLoadingOlder: boolean
  loadOlder?: () => Promise<void>
  busy: string | undefined
  setTrajectory: (value: boolean) => void
  drawerOpenRef?: RefObject<boolean>
  cancelScrollRef?: MutableRefObject<(() => void) | undefined>
  onDrawerClosedRef?: MutableRefObject<(() => void) | undefined>
}

const MAINTAIN_VISIBLE_POSITION = { minIndexForVisible: 0 } as const
export const TAIL_WINDOW_SIZE = 2
export const TAIL_EXPAND_STEP = 8
const MANUAL_EXPAND_STEP = 16
const MAX_ANCHORED_ROWS = 2 * TAIL_EXPAND_STEP
const DEFAULT_WINDOW_SIZE = 3
const MAX_WINDOW_SIZE = 9
const TOP_EDGE_EXPAND_PX = 480
const SHORT_TAIL_FILL_MARGIN_PX = 160
const SHORT_TAIL_FILL_DELAY_MS = 180
const PROGRAMMATIC_SCROLL_GUARD_MS = 180
const MOMENTUM_START_GRACE_MS = 120
const MAX_BOTTOM_SETTLE_RETRIES = 3
/**
 * Distance from the end that still counts as the real bottom for follow mode.
 * `LATEST_EDGE_PX` is only the "leave the latest turn" threshold (button /
 * browse memory); snapping or re-pinning within that whole band would make a
 * small upward drag jump back to the end before the button ever appears.
 */
const BOTTOM_PIN_PX = 4

/**
 * Slice a bottom-aligned transcript to its latest turns on the initial frame of
 * a session switch; transcripts that already fit within `tailLimit` stay intact.
 */
export function resolveDisplaySections<T>(
  sections: readonly T[],
  tailLimit: number | undefined,
): readonly T[] {
  if (tailLimit === undefined || tailLimit <= 0 || sections.length <= tailLimit) {
    return sections
  }
  return sections.slice(-tailLimit)
}

/** Advance the progressive tail limit one chunk at a time until all sections fit. */
export function nextTailWindowLimit(
  currentLimit: number | undefined,
  totalSections: number,
  step = TAIL_EXPAND_STEP,
): number | undefined {
  if (currentLimit === undefined || currentLimit <= 0) return undefined
  const next = currentLimit + Math.max(1, step)
  return totalSections <= next ? undefined : next
}

// An offset is relative to the mounted slice, not the whole transcript.
// Only restore a small, fully measurable window. Older or changed transcripts
// can still fall back to the first visible section.
function readingWindowSize(sections: readonly DisplayChatSection[], startKey?: string) {
  if (Platform.OS !== 'android' || startKey === undefined) return undefined
  for (let count = 1; count <= MAX_ANCHORED_ROWS && count <= sections.length; count++) {
    if (sections[sections.length - count]?.key === startKey) return count
  }
  return undefined
}

function savedWindowOffset(sections: readonly DisplayChatSection[], saved?: ReadingPosition) {
  if (Platform.OS !== 'android' || !saved || saved.atBottom || sections.length > MAX_ANCHORED_ROWS) return undefined
  return saved.windowStartKey !== undefined && sections[0]?.key === saved.windowStartKey ? saved.offset : undefined
}

export function useChatScroll({
  session,
  messages,
  visibleMessages,
  visibleSections,
  memoryScope,
  memoryKey,
  panelOpen,
  searchActive = false,
  historyLoadingOlder,
  loadOlder,
  busy,
  setTrajectory,
  drawerOpenRef,
  cancelScrollRef,
  onDrawerClosedRef,
}: Options) {
  const sessionId = session?.sessionId
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  const memoryKeyRef = useRef(memoryKey)
  memoryKeyRef.current = memoryKey
  const listRef = useRef<FlatList<DisplayChatSection>>(null)
  const lastAutoScrollAt = useRef(0)
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const dragEndTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const scrollFrameRef = useRef<number | null>(null)
  const tailTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const tailFrameRef = useRef<number | null>(null)
  const pendingExpansion = useRef<(() => void) | undefined>(undefined)
  const searchRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const searchSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingSearchTargetRef = useRef<{ key: string; generation: number; retries: number; dispatched: boolean } | undefined>(undefined)
  const listViewportRef = useRef({ width: 0, height: 0 })
  const lastPinnedDrop = useRef<{ from: number; to: number; at: number } | undefined>(undefined)
  const listContentRef = useRef({ width: 0, height: 0 })
  const contentMeasuredForKeyRef = useRef<string | undefined>(undefined)
  const latestScrollMetricsRef = useRef({ contentHeight: 0, viewportHeight: 0 })
  const programmaticScrollPendingRef = useRef(false)
  const programmaticScrollUntilRef = useRef(0)
  const bottomSettleRetriesRef = useRef(0)
  const historyGesture = useRef<number | null>(null)
  const userScrollingRef = useRef(false)
  const dragStartOffsetRef = useRef<number | null>(null)
  const dragMovedUpRef = useRef(false)
  const momentumStartOffsetRef = useRef<number | null>(null)
  /**
   * Set when the user deliberately left the latest turn; only reaching the real
   * bottom (or an explicit jump/send) may re-arm follow mode. Without it, a
   * layout/IME scroll event within `LATEST_EDGE_PX` re-pins silently.
   */
  const leftLatestRef = useRef(false)
  const hasTrailingScrollRef = useRef(false)
  const pendingScrollStreakRef = useRef(0)
  const scrollIntentGenerationRef = useRef(0)
  /** Keep the viewport on the latest turn until the user scrolls away. */
  const pinToBottomRef = useRef(true)
  /** Re-pin while the first session layout (markdown / images) is still settling. */
  const initialPinRef = useRef(true)
  const [newContent, setNewContent] = useState(false)
  const initialTailSize = resolveInitialTailLimit(visibleSections, TAIL_WINDOW_SIZE)
  // Freeze the entry position for this visit. Saving a subsequent drag must
  // not change the list key or reset its native offset.
  const position = useMemo(() => useBrowseMemory.getState().entries[memoryKey]?.position, [memoryKey])
  const readingSize = position?.atBottom === false
    ? readingWindowSize(visibleSections, position.windowStartKey)
    : undefined
  const initialSize = position?.atBottom === false ? readingSize : initialTailSize
  const initialLimitForCurrent = initialSize !== undefined && visibleSections.length > initialSize ? initialSize : undefined
  const [windowState, setWindowState] = useState<{
    key: string
    tailLimit: number | undefined
    /** First mounted section key while sliced so appending new turns never evicts read rows. */
    firstKey: string | undefined
    windowSize?: number
    filledRows?: number
    anchorEnabled: boolean
    coldPending: boolean
    manualPage?: boolean
  }>(() => {
    const tailLimit = initialLimitForCurrent
    const firstKey = tailLimit !== undefined && visibleSections.length > tailLimit
      ? visibleSections[visibleSections.length - tailLimit]?.key
      : undefined
    return { key: memoryKey, tailLimit, firstKey, filledRows: readingSize, anchorEnabled: false, coldPending: visibleSections.length === 0 }
  })
  const isFreshSessionRender = windowState.key !== memoryKey
  const isColdArrival = !isFreshSessionRender && windowState.coldPending && visibleSections.length > 0
  const deriveFreshWindow = isFreshSessionRender || isColdArrival
  // A history page may insert dozens of rows at once. On Android expose only
  // the nearest batch above the old head, then use the normal tail window for
  // the rest. Compare committed rows so appends and session changes stay put.
  const committedHead = useRef<string | undefined>(undefined)
  const previousHead = committedHead.current
  const inserted = Platform.OS === 'android' && !deriveFreshWindow && !searchActive
    && windowState.firstKey === undefined && previousHead !== undefined && visibleSections[0]?.key !== previousHead
    ? visibleSections.findIndex(section => section.key === previousHead)
    : 0
  // A cached page can arrive without a loading render. Hold the previous
  // head for one commit so native anchoring exists before any row moves.
  // A background refresh above a pinned tail isn't a request to read older
  // rows. Leave them outside the slice until a gesture or short-tail fill.
  const keepHead = inserted > 0 && pinToBottomRef.current && !historyLoadingOlder
  const stagePage = inserted > 0 && (keepHead || !windowState.anchorEnabled)
  const pageStep = windowState.manualPage ? MANUAL_EXPAND_STEP : TAIL_EXPAND_STEP
  const pageLimit = stagePage ? visibleSections.length - inserted
    : inserted > pageStep ? visibleSections.length - inserted + pageStep : undefined
  const rawTailLimit = deriveFreshWindow
    ? initialLimitForCurrent
    : pageLimit ?? windowState.tailLimit
  const effectiveFirstKey = deriveFreshWindow || pageLimit !== undefined
    ? (rawTailLimit !== undefined && visibleSections.length > rawTailLimit
        ? visibleSections[visibleSections.length - rawTailLimit]?.key
        : undefined)
    : windowState.firstKey
  let effectiveTailLimit = rawTailLimit
  if (effectiveTailLimit !== undefined && effectiveFirstKey !== undefined && visibleSections.length > effectiveTailLimit) {
    const anchoredIndex = visibleSections.findIndex(section => section.key === effectiveFirstKey)
    if (anchoredIndex > 0) {
      effectiveTailLimit = Math.max(effectiveTailLimit, visibleSections.length - anchoredIndex)
    } else if (anchoredIndex === 0) {
      effectiveTailLimit = undefined
    }
  }
  const effectiveAnchorEnabled = deriveFreshWindow
    ? false
    : (windowState.anchorEnabled || historyLoadingOlder || (inserted > 0 && !keepHead))
  const displaySections = useMemo(
    () => resolveDisplaySections(visibleSections, effectiveTailLimit),
    [visibleSections, effectiveTailLimit],
  )
  const displaySectionsRef = useRef(displaySections)
  displaySectionsRef.current = displaySections
  const positionRef = useRef(position)
  positionRef.current = position
  // A reader returning to a measured window needs a fresh native scroll view:
  // a reused one can clamp its first offset to the outgoing content height.
  // Keep reusing the list for the common bottom-to-bottom switch.
  const readingListKey = Platform.OS === 'android' && position?.atBottom === false ? memoryKey : undefined
  const initialContentOffset = useMemo(() => {
    void memoryKey
    const y = savedWindowOffset(displaySectionsRef.current, positionRef.current)
    return y === undefined ? undefined : { x: 0, y }
  }, [memoryKey])
  const maintainVisibleContentPosition = effectiveAnchorEnabled ? MAINTAIN_VISIBLE_POSITION : undefined
  const windowSize = deriveFreshWindow ? DEFAULT_WINDOW_SIZE : windowState.windowSize ?? DEFAULT_WINDOW_SIZE
  // Keep both the incoming and previous batch mounted during anchoring.
  // Otherwise FlatList can substitute estimated spacers for tall Markdown
  // blocks or temporarily drop the old tail and clamp the scroll offset.
  // After a short-tail fill the old last row may still be outside RN's
  // render mask for a frame. Keep the small measured batch through release.
  const measuredRows = deriveFreshWindow ? readingSize : windowState.filledRows
  const initialNumToRender = Platform.OS === 'android' && effectiveAnchorEnabled
    ? MAX_ANCHORED_ROWS
    : Math.max(TAIL_WINDOW_SIZE, measuredRows ?? 0)
  const tailLimitRef = useRef(effectiveTailLimit)
  tailLimitRef.current = effectiveTailLimit
  const visibleSectionsRef = useRef(visibleSections)
  visibleSectionsRef.current = visibleSections
  const displaySectionsLengthRef = useRef(displaySections.length)
  displaySectionsLengthRef.current = displaySections.length
  const isTailSliced = displaySections.length < visibleSections.length
  const isTailSlicedRef = useRef(isTailSliced)
  isTailSlicedRef.current = isTailSliced
  const visibleAnchor = useRef<string | undefined>(undefined)
  const laidOutSessionRef = useRef<string | undefined>(undefined)
  const restoringPosition = useRef(false)
  const savedPosition = useRef(useBrowseMemory.getState().entries[memoryKey]?.position)
  const lastPositionSave = useRef(0)
  const lastContentVersion = useMemo(() => visibleMessageVersion(messages), [messages])
  const contentBefore = useRef<{ key: string; version?: string }>({ key: memoryKey })
  const viewability = useRef(({ viewableItems }: { viewableItems: Array<{ key: string }> }) => {
    visibleAnchor.current = viewableItems[0]?.key
  }).current
  /** Last reported scroll offset; content and viewport changes re-check the latest turn from it. */
  const listOffsetRef = useRef(0)
  /** Mirrors the floating jump button so scroll events only re-render on a crossing. */
  const awayFromLatestRef = useRef(false)
  const [awayFromLatest, setAwayFromLatest] = useState(false)
  /** Only re-pin on drawer close if content or session actually changed while the drawer covered the list. */
  const dirtyWhileDrawerOpenRef = useRef(false)
  const historyLoadingOlderRef = useRef(historyLoadingOlder)
  historyLoadingOlderRef.current = historyLoadingOlder
  const wasHistoryLoadingOlderRef = useRef(historyLoadingOlder)
  const baseAutoScrollAllowedRef = useRef(false)
  baseAutoScrollAllowedRef.current = !panelOpen && !searchActive && !historyLoadingOlder && sessionId !== undefined && visibleMessages.length > 0
  const autoScrollAllowedRef = useRef(false)
  autoScrollAllowedRef.current = baseAutoScrollAllowedRef.current && !drawerOpenRef?.current
  const isAutoScrollAllowed = useCallback(
    () => baseAutoScrollAllowedRef.current && !drawerOpenRef?.current,
    [drawerOpenRef],
  )

  const clearSearchTimers = useCallback(() => {
    if (searchRetryTimerRef.current !== null) {
      clearTimeout(searchRetryTimerRef.current)
      searchRetryTimerRef.current = null
    }
    if (searchSettleTimerRef.current !== null) {
      clearTimeout(searchSettleTimerRef.current)
      searchSettleTimerRef.current = null
    }
  }, [])

  const cancelPendingScroll = useCallback(() => {
    if (dragEndTimerRef.current !== null) {
      clearTimeout(dragEndTimerRef.current)
      userScrollingRef.current = false
      dragStartOffsetRef.current = null
      dragMovedUpRef.current = false
    }
    dragEndTimerRef.current = null
    hasTrailingScrollRef.current = false
    pendingScrollStreakRef.current = 0
    if (scrollTimerRef.current !== null) clearTimeout(scrollTimerRef.current)
    if (scrollFrameRef.current !== null) cancelAnimationFrame(scrollFrameRef.current)
    scrollTimerRef.current = null
    scrollFrameRef.current = null
    clearSearchTimers()
  }, [clearSearchTimers])

  const clearTailTimer = useCallback(() => {
    if (tailTimerRef.current !== null) {
      clearTimeout(tailTimerRef.current)
      tailTimerRef.current = null
    }
  }, [])

  const cancelTailExpansion = useCallback(() => {
    clearTailTimer()
    pendingExpansion.current = undefined
    if (tailFrameRef.current !== null) {
      cancelAnimationFrame(tailFrameRef.current)
      tailFrameRef.current = null
    }
  }, [clearTailTimer])

  /**
   * Stop `maintainVisibleContentPosition` once follow mode owns the viewport.
   * Keeping the anchor armed at the end makes every re-measured cell above the
   * viewport fight the bottom-follow scroll (up/down flicker). Anchoring is
   * re-armed by `expandTailWindow` whenever older rows are actually prepended.
   */
  const releaseTailAnchor = useCallback(() => {
    if (historyLoadingOlderRef.current || pendingExpansion.current !== undefined) return
    setWindowState(prev => (prev.anchorEnabled ? { ...prev, anchorEnabled: false } : prev))
  }, [])

  // Keep native anchoring through the prepend commit and its layout frame.
  // Afterwards, remeasurement in a long transcript must not move the reader.
  useEffect(() => {
    if (!windowState.anchorEnabled || tailFrameRef.current !== null) return
    const advance = pendingExpansion.current
    if (advance !== undefined) {
      pendingExpansion.current = undefined
      tailFrameRef.current = requestAnimationFrame(advance)
      return
    }
    if (historyLoadingOlder) return
    const frame = requestAnimationFrame(() => {
      if (tailFrameRef.current === null) releaseTailAnchor()
    })
    return () => cancelAnimationFrame(frame)
  }, [windowState, historyLoadingOlder, releaseTailAnchor])

  const markProgrammaticScroll = useCallback(() => {
    programmaticScrollPendingRef.current = true
    programmaticScrollUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_GUARD_MS
  }, [])

  const scrollListToBottom = useCallback(() => {
    const list = listRef.current
    if (!list) return
    markProgrammaticScroll()
    const responder = typeof list.getScrollResponder === 'function'
      ? (list.getScrollResponder() as { scrollToEnd?: (options?: { animated?: boolean }) => void } | null | undefined)
      : undefined
    // On Android, FlatList.scrollToEnd() relies on VirtualizedList's approximate
    // cell metrics which go stale across reused sessions and unmeasured tails;
    // the underlying ScrollView's scrollToEnd uses the real child height.
    if (Platform?.OS !== 'ios' && typeof responder?.scrollToEnd === 'function') {
      responder.scrollToEnd({ animated: false })
      return
    }
    const measuredContentHeight = contentMeasuredForKeyRef.current === memoryKeyRef.current
      ? listContentRef.current.height
      : 0
    const contentHeight = latestScrollMetricsRef.current.contentHeight > 0
      ? latestScrollMetricsRef.current.contentHeight
      : measuredContentHeight
    const viewportHeight = latestScrollMetricsRef.current.viewportHeight > 0
      ? latestScrollMetricsRef.current.viewportHeight
      : listViewportRef.current.height
    if (contentHeight > 0 && viewportHeight > 0) {
      list.scrollToOffset({
        offset: Math.max(0, contentHeight - viewportHeight),
        animated: false,
      })
      return
    }
    if (typeof responder?.scrollToEnd === 'function') {
      responder.scrollToEnd({ animated: false })
      return
    }
    list.scrollToEnd({ animated: false })
  }, [markProgrammaticScroll])

  // Follow measured content and viewport changes (including the keyboard).
  // Keep a trailing command so the last streaming measurement is never lost,
  // while coalescing high-frequency deltas (~30 Hz) with no React state updates.
  const scheduleScrollToBottom = useCallback(() => {
    if (drawerOpenRef?.current) return
    if (!pinToBottomRef.current && !initialPinRef.current) return
    if (userScrollingRef.current) return

    if (scrollTimerRef.current !== null || scrollFrameRef.current !== null) {
      hasTrailingScrollRef.current = true
      return
    }

    const runScroll = () => {
      scrollFrameRef.current = requestAnimationFrame(() => {
        scrollFrameRef.current = null
        if (!isAutoScrollAllowed() || userScrollingRef.current
          || (!pinToBottomRef.current && !initialPinRef.current)) {
          hasTrailingScrollRef.current = false
          pendingScrollStreakRef.current = 0
          return
        }
        lastAutoScrollAt.current = Date.now()
        // Nonanimated commands also keep native momentum callbacks reserved
        // for user flings, so they cannot disable following during a reply.
        scrollListToBottom()

        if (hasTrailingScrollRef.current && pendingScrollStreakRef.current < 2) {
          hasTrailingScrollRef.current = false
          pendingScrollStreakRef.current += 1
          scheduleScrollToBottom()
        } else {
          hasTrailingScrollRef.current = false
          pendingScrollStreakRef.current = 0
        }
      })
    }

    const elapsed = Date.now() - lastAutoScrollAt.current
    const delay = Math.max(0, 33 - elapsed)
    if (delay === 0) {
      runScroll()
    } else {
      scrollTimerRef.current = setTimeout(() => {
        scrollTimerRef.current = null
        runScroll()
      }, delay)
    }
  }, [drawerOpenRef, isAutoScrollAllowed, scrollListToBottom])

  const scheduleScrollToBottomRef = useRef(scheduleScrollToBottom)
  scheduleScrollToBottomRef.current = scheduleScrollToBottom

  const expandTailWindow = useCallback((immediate = false, step = TAIL_EXPAND_STEP, keepBottom = false) => {
    if (tailLimitRef.current === undefined || (pendingExpansion.current && !immediate)) return
    if (tailTimerRef.current !== null) {
      clearTimeout(tailTimerRef.current)
      tailTimerRef.current = null
    }
    if (tailFrameRef.current !== null) {
      if (!immediate) return
      cancelAnimationFrame(tailFrameRef.current)
      tailFrameRef.current = null
    }
    const activeKey = memoryKeyRef.current
    if (!isTailSlicedRef.current) {
      setWindowState(prev => (
        prev.key !== activeKey || (prev.tailLimit === undefined && prev.firstKey === undefined)
          ? prev
          : { ...prev, tailLimit: undefined, firstKey: undefined }
      ))
      return
    }
    const advanceLimit = (prev: typeof windowState) => {
      if (prev.key !== activeKey || prev.tailLimit === undefined) return prev
      const sections = visibleSectionsRef.current
      const total = sections.length
      const currentCount = Math.max(prev.tailLimit, displaySectionsLengthRef.current)
      const nextLimit = immediate ? undefined : nextTailWindowLimit(currentCount, total, step)
      const nextFirstKey = nextLimit !== undefined && total > nextLimit
        ? sections[total - nextLimit]?.key
        : undefined
      const filledRows = Platform.OS === 'android' && keepBottom && step === 1
        ? Math.min(nextLimit ?? total, MAX_ANCHORED_ROWS)
        : undefined
      return prev.tailLimit === nextLimit && prev.firstKey === nextFirstKey
        ? prev
        : { ...prev, tailLimit: nextLimit, firstKey: nextFirstKey, filledRows }
    }
    // Start the frame from the committed anchor effect. Scheduling it at
    // gesture time can batch anchor installation and insertion in one mount.
    pendingExpansion.current = () => {
      tailFrameRef.current = null
      // The user may have returned to the end between scheduling this chunk
      // and the frame. Prepending then would shift the viewport away from the
      // bottom it is following; short-tail fill passes `keepBottom` instead.
      if (!keepBottom && (pinToBottomRef.current || initialPinRef.current)) {
        releaseTailAnchor()
        return
      }
      setWindowState(advanceLimit)
      if (keepBottom && (pinToBottomRef.current || initialPinRef.current)) {
        scheduleScrollToBottomRef.current()
      }
    }
    setWindowState(prev => prev.key !== activeKey ? prev : { ...prev, anchorEnabled: true })
  }, [releaseTailAnchor])

  useLayoutEffect(() => {
    committedHead.current = visibleSections[0]?.key
    // Consume the tap on the first prepend, or clear it on failure/empty
    // completion so a later automatic fetch uses the smaller batch again.
    if (windowState.manualPage && (inserted > 0 || !historyLoadingOlder)) {
      setWindowState(prev => ({ ...prev, manualPage: false }))
    }
    if (pageLimit === undefined) return
    const firstKey = visibleSections[visibleSections.length - pageLimit]?.key
    setWindowState(prev => ({ ...prev, tailLimit: pageLimit, firstKey, anchorEnabled: !keepHead }))
    if (stagePage && !keepHead) expandTailWindow(false, pageStep, true)
  }, [visibleSections, pageLimit, pageStep, stagePage, keepHead, expandTailWindow, windowState.manualPage, inserted, historyLoadingOlder])

  // Following the latest turn is suspended once the user scrolls away, so the
  // floating button is the only way back without a manual fling. It follows
  // measured metrics rather than a gesture, so an older history page loading
  // above, a window resize or a running reply also re-check it.
  const syncLatestTurnIndicator = useCallback((distanceFromEnd: number) => {
    const away = !pinToBottomRef.current && !initialPinRef.current && distanceFromEnd > LATEST_EDGE_PX
    if (awayFromLatestRef.current === away) return
    awayFromLatestRef.current = away
    setAwayFromLatest(away)
  }, [])

  const sessionUpdatedAt = session?.updatedAt

  // Re-enable follow mode before jumping, so a reply that streams in right
  // after the tap keeps appending at the end. The queued follow pass also
  // re-asserts the end once the rows below finish re-measuring, which a single
  // scroll command cannot guarantee on a virtualized list.
  const jumpToLatest = useCallback(() => {
    historyGesture.current = null
    scrollIntentGenerationRef.current++
    pendingSearchTargetRef.current = undefined
    cancelPendingScroll()
    userScrollingRef.current = false
    dragStartOffsetRef.current = null
    dragMovedUpRef.current = false
    momentumStartOffsetRef.current = null
    leftLatestRef.current = false
    bottomSettleRetriesRef.current = 0
    pinToBottomRef.current = true
    initialPinRef.current = true
    awayFromLatestRef.current = false
    setAwayFromLatest(false)
    setNewContent(false)
    restoringPosition.current = false
    releaseTailAnchor()
    if (sessionId !== undefined) {
      updateBrowseEntry(memoryScope, sessionId, {
        position: { offset: 0, atBottom: true }, seenAt: sessionUpdatedAt,
      })
    }
    scrollListToBottom()
    scheduleScrollToBottom()
  }, [cancelPendingScroll, releaseTailAnchor, scheduleScrollToBottom, scrollListToBottom, memoryScope, sessionId, sessionUpdatedAt])

  // Restore reading position before the reused list can emit scroll events.
  // Keep `listViewportRef` intact because a reused FlatList does not re-fire
  // `onLayout` for the same viewport size.
  // `effectiveTailLimit` and `effectiveAnchorEnabled` already derive the fresh
  // session window synchronously during render, so defer committing `windowState`
  // to `useEffect` to avoid a redundant synchronous pre-paint double-commit.
  useLayoutEffect(() => {
    historyGesture.current = null
    scrollIntentGenerationRef.current++
    pendingSearchTargetRef.current = undefined
    cancelPendingScroll()
    cancelTailExpansion()
    setTrajectory(false)
    savedPosition.current = useBrowseMemory.getState().entries[memoryKey]?.position
    const bottom = savedPosition.current?.atBottom !== false
    pinToBottomRef.current = bottom
    initialPinRef.current = bottom
    restoringPosition.current = !bottom
    visibleAnchor.current = undefined
    setNewContent(prev => (prev ? false : prev))
    laidOutSessionRef.current = undefined
    userScrollingRef.current = false
    dragStartOffsetRef.current = null
    dragMovedUpRef.current = false
    momentumStartOffsetRef.current = null
    // A restored non-bottom position is an intentional leave, same as a
    // gesture, so a layout scroll must not silently re-pin follow mode.
    leftLatestRef.current = !bottom
    // Keep `listContentRef` intact across session switches for the same reason
    // as `listViewportRef`: `shortConversation` sets `flexGrow: 1`, so switching
    // between two <=1-screen slices keeps `contentSize.height === viewportHeight`
    // and RN's ScrollView will not re-emit `onContentSizeChange`.
    lastPinnedDrop.current = undefined
    contentMeasuredForKeyRef.current = undefined
    latestScrollMetricsRef.current = { contentHeight: 0, viewportHeight: 0 }
    bottomSettleRetriesRef.current = 0
    listOffsetRef.current = 0
    lastPositionSave.current = 0
    // The drawer is still sliding away. Showing offset zero until its close
    // callback exposes the top of the reused list before the first follow.
    if (Platform.OS === 'android' && bottom && baseAutoScrollAllowedRef.current && displaySectionsLengthRef.current > 0) {
      scrollListToBottom()
    } else {
      markProgrammaticScroll()
      const offset = savedWindowOffset(displaySectionsRef.current, savedPosition.current) ?? 0
      listRef.current?.scrollToOffset({ offset, animated: false })
    }
    if (drawerOpenRef?.current) dirtyWhileDrawerOpenRef.current = true
    const nextAway = !bottom
    if (awayFromLatestRef.current !== nextAway) {
      awayFromLatestRef.current = nextAway
      setAwayFromLatest(nextAway)
    }
  }, [memoryKey, cancelPendingScroll, cancelTailExpansion, markProgrammaticScroll, scrollListToBottom, setTrajectory, drawerOpenRef])

  const initialLimitRef = useRef({ tailLimit: initialLimitForCurrent, filledRows: readingSize })
  initialLimitRef.current = { tailLimit: initialLimitForCurrent, filledRows: readingSize }
  useEffect(() => {
    const { tailLimit: initialTailLimit, filledRows } = initialLimitRef.current
    const sections = visibleSectionsRef.current
    const coldPending = sections.length === 0
    const initialFirstKey = initialTailLimit !== undefined && sections.length > initialTailLimit
      ? sections[sections.length - initialTailLimit]?.key
      : undefined
    setWindowState(prev =>
      prev.key === memoryKey && prev.tailLimit === initialTailLimit && prev.firstKey === initialFirstKey && !prev.anchorEnabled && prev.coldPending === coldPending
        ? prev
        : { key: memoryKey, tailLimit: initialTailLimit, firstKey: initialFirstKey, filledRows, anchorEnabled: false, coldPending },
    )
  }, [memoryKey])

  // Latch the first mounted section key once cold-loaded sections arrive so
  // subsequent appends at the bottom never shift existing rows out of the slice.
  const firstMountedKey = isTailSliced ? displaySections[0]?.key : undefined
  const hasVisibleSections = visibleSections.length > 0
  useEffect(() => {
    if (firstMountedKey === undefined && !hasVisibleSections) return
    setWindowState(prev => {
      if (prev.key !== memoryKey) return prev
      const shouldClearCold = prev.coldPending && hasVisibleSections
      const resolvedTailLimit = shouldClearCold
        ? initialLimitRef.current.tailLimit
        : prev.tailLimit
      const nextFirstKey = prev.firstKey !== undefined ? prev.firstKey : firstMountedKey
      const resolvedFirstKey = resolvedTailLimit !== undefined ? nextFirstKey : undefined
      if (!shouldClearCold && resolvedTailLimit === prev.tailLimit && resolvedFirstKey === prev.firstKey) {
        return prev
      }
      return {
        ...prev,
        tailLimit: resolvedTailLimit,
        filledRows: shouldClearCold ? initialLimitRef.current.filledRows : prev.filledRows,
        firstKey: resolvedFirstKey,
        coldPending: shouldClearCold ? false : prev.coldPending,
      }
    })
  }, [memoryKey, firstMountedKey, hasVisibleSections])

  useEffect(() => () => {
    cancelPendingScroll()
    cancelTailExpansion()
  }, [cancelPendingScroll, cancelTailExpansion])

  // A sheet or picker owns the user's next touch. Cancel a queued list jump
  // as soon as it opens so a streaming update cannot move the responder under
  // the panel.
  useEffect(() => {
    if (panelOpen || searchActive) cancelPendingScroll()
  }, [panelOpen, searchActive, cancelPendingScroll])

  // Let the first layout frame finish before jumping to the end. This keeps
  // the top bar and Android back dispatch responsive while a large history
  // page is being mounted, without relying on the deprecated InteractionManager.
  useEffect(() => {
    if (panelOpen || searchActive || drawerOpenRef?.current || visibleMessages.length === 0 || historyLoadingOlder || sessionId === undefined) return
    if (!pinToBottomRef.current && !initialPinRef.current) return
    const timer = setTimeout(() => {
      if (!drawerOpenRef?.current && (pinToBottomRef.current || initialPinRef.current)) scheduleScrollToBottom()
    }, 32)
    return () => clearTimeout(timer)
  }, [drawerOpenRef, historyLoadingOlder, panelOpen, searchActive, scheduleScrollToBottom, sessionId, visibleMessages.length])

  // Loading older history prepends above the viewport — do not yank to the end,
  // and keep position anchoring enabled through the prepend.
  useEffect(() => {
    if (!historyLoadingOlder) return
    pinToBottomRef.current = false
    initialPinRef.current = false
    leftLatestRef.current = true
    const activeKey = memoryKeyRef.current
    setWindowState(prev =>
      prev.key === activeKey && prev.anchorEnabled
        ? prev
        : {
            key: activeKey,
            windowSize: prev.key === activeKey ? prev.windowSize : undefined,
            tailLimit: prev.key === activeKey ? prev.tailLimit : undefined,
            firstKey: prev.key === activeKey ? prev.firstKey : undefined,
            manualPage: prev.key === activeKey && prev.manualPage,
            anchorEnabled: true,
            coldPending: prev.key === activeKey ? prev.coldPending : false,
          },
    )
    if (Platform.OS !== 'android' && tailLimitRef.current !== undefined) expandTailWindow(true)
  }, [historyLoadingOlder, expandTailWindow])

  // `releaseTailAnchor` is a no-op while older history is loading. Once that
  // load settles and follow mode owns the viewport again, release the anchor so
  // re-measured cells above cannot keep fighting the bottom settle.
  useEffect(() => {
    const wasLoading = wasHistoryLoadingOlderRef.current
    wasHistoryLoadingOlderRef.current = historyLoadingOlder
    if (!wasLoading || historyLoadingOlder) return
    if (!pinToBottomRef.current && !initialPinRef.current) {
      const distanceFromEnd = listContentRef.current.height - listViewportRef.current.height - listOffsetRef.current
      if (distanceFromEnd > BOTTOM_PIN_PX) return
    }
    releaseTailAnchor()
  }, [historyLoadingOlder, releaseTailAnchor])

  // Streaming deltas keep the same item id, but update text length / reasoning.
  // Compute a cheap signature of the last item so streaming increments trigger auto-scroll.
  const streamingSignature = useMemo(() => computeStreamingSignature(visibleMessages), [visibleMessages])

  // Scroll when a brand-new item is appended or the last message receives streaming tokens.
  useEffect(() => {
    if (visibleMessages.length === 0 || historyLoadingOlder || sessionId === undefined) return
    if (drawerOpenRef?.current) {
      dirtyWhileDrawerOpenRef.current = true
      return
    }
    if (panelOpen || searchActive) return
    if (!pinToBottomRef.current && !initialPinRef.current) return
    scheduleScrollToBottom()
  }, [drawerOpenRef, streamingSignature, visibleMessages.length, historyLoadingOlder, panelOpen, searchActive, scheduleScrollToBottom, sessionId])

  const scheduleShortTailFill = useCallback(() => {
    // If the initial tail slice settles shorter than one screen plus scroll
    // buffer, pull one more chunk after a brief settle delay so the user can
    // always drag upward seamlessly — without triggering premature Frame-0
    // expansion before the initial rows finish measuring.
    const height = listContentRef.current.height
    const viewportHeight = listViewportRef.current.height
    const needsShortTailFill = isTailSlicedRef.current
      && viewportHeight > 0
      && height > 0
      && height < viewportHeight + SHORT_TAIL_FILL_MARGIN_PX
      && !drawerOpenRef?.current
    if (!needsShortTailFill) {
      clearTailTimer()
      return
    }
    if (tailTimerRef.current !== null || tailFrameRef.current !== null || pendingExpansion.current) return
    const expectedKey = memoryKeyRef.current
    tailTimerRef.current = setTimeout(() => {
      tailTimerRef.current = null
      if (
        memoryKeyRef.current !== expectedKey
        || drawerOpenRef?.current
        || !isTailSlicedRef.current
        || listViewportRef.current.height <= 0
        || listContentRef.current.height >= listViewportRef.current.height + SHORT_TAIL_FILL_MARGIN_PX
      ) return
      expandTailWindow(false, 1, true)
    }, SHORT_TAIL_FILL_DELAY_MS)
  }, [clearTailTimer, drawerOpenRef, expandTailWindow])

  const onListLayout = useCallback((event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout
    const previous = listViewportRef.current
    if (previous.width === width && previous.height === height) return
    lastPinnedDrop.current = undefined
    listViewportRef.current = { width, height }
    if (height > 0) {
      latestScrollMetricsRef.current = {
        contentHeight: latestScrollMetricsRef.current.contentHeight,
        viewportHeight: height,
      }
    }
    if (drawerOpenRef?.current) dirtyWhileDrawerOpenRef.current = true
    // The viewport can change while the content stays put (keyboard, rotation,
    // tablet split), which is exactly when the newest turn may leave the screen.
    syncLatestTurnIndicator(listContentRef.current.height - height - listOffsetRef.current)
    scheduleShortTailFill()
    if (!isAutoScrollAllowed() || (!pinToBottomRef.current && !initialPinRef.current)) return
    // A different viewport means a fresh settle target, so the retry budget can
    // restart; scroll events alone must not reset it, otherwise a scroll that
    // never lands at the end keeps re-arming itself.
    bottomSettleRetriesRef.current = 0
    scheduleScrollToBottom()
  }, [drawerOpenRef, isAutoScrollAllowed, scheduleScrollToBottom, scheduleShortTailFill, syncLatestTurnIndicator])

  const onListContentSizeChange = useCallback((width: number, height: number) => {
    const previous = listContentRef.current
    const sameSession = contentMeasuredForKeyRef.current === memoryKeyRef.current
    if (sameSession && previous.width === width && previous.height === height) return
    contentMeasuredForKeyRef.current = memoryKeyRef.current
    const pinned = pinToBottomRef.current || initialPinRef.current
    if (!sameSession || (height !== previous.height && pinned)) {
      bottomSettleRetriesRef.current = 0
    }
    listContentRef.current = { width, height }
    if (height > 0) {
      latestScrollMetricsRef.current = {
        contentHeight: height,
        viewportHeight: listViewportRef.current.height > 0
          ? listViewportRef.current.height
          : latestScrollMetricsRef.current.viewportHeight,
      }
    }
    if (drawerOpenRef?.current) dirtyWhileDrawerOpenRef.current = true
    syncLatestTurnIndicator(height - listViewportRef.current.height - listOffsetRef.current)
    scheduleShortTailFill()
    if (userScrollingRef.current) return
    if (!pinned) {
      // The first scroll command can be clamped to the outgoing list height.
      // Reapply it as soon as the saved window measures under the drawer.
      if (restoringPosition.current && laidOutSessionRef.current === undefined && baseAutoScrollAllowedRef.current) {
        const offset = savedWindowOffset(displaySectionsRef.current, savedPosition.current)
        if (offset !== undefined) listRef.current?.scrollToOffset({ offset, animated: false })
      }
      return
    }
    // A cache miss or a refreshed tail can lay out after the switch commit
    // but before the drawer closes. Only position the incoming conversation.
    if (Platform.OS === 'android' && drawerOpenRef?.current && laidOutSessionRef.current === undefined
      && baseAutoScrollAllowedRef.current) {
      scrollListToBottom()
      return
    }
    if (!isAutoScrollAllowed()) return
    // Android clamps the offset immediately when a tall row shrinks. If a
    // recycled row straddles the new render boundary, FlatList can alternate
    // between a stale spacer and its measured height on every scrollToEnd.
    // Keep an extra viewport mounted on either side through subsequent
    // growth, so the same row cannot immediately restart the cycle.
    const viewport = listViewportRef.current.height
    if (Platform.OS === 'android' && sameSession && previous.width === width
      && previous.height - height > LATEST_EDGE_PX && viewport > 0
      && displaySectionsLengthRef.current > TAIL_WINDOW_SIZE) {
      const key = memoryKeyRef.current
      const drop = lastPinnedDrop.current
      const now = Date.now()
      const repeating = drop && now - drop.at < 1000
        && Math.abs(drop.from - previous.height) <= BOTTOM_PIN_PX
        && Math.abs(drop.to - height) <= BOTTOM_PIN_PX
      lastPinnedDrop.current = { from: previous.height, to: height, at: now }
      const rows = displaySectionsRef.current
      setWindowState(prev => {
        if (prev.key !== key) return prev
        const size = prev.windowSize ?? DEFAULT_WINDOW_SIZE
        // At the end only the leading half of the overscan can contain rows.
        const mountedHeight = viewport * (size + 1) / 2
        const windowSize = size < MAX_WINDOW_SIZE && previous.height > mountedHeight
          ? size + 2 : prev.windowSize
        // A repeated drop means overscan alone didn't stabilize the boundary.
        // FlatList retains initialNumToRender rows from the head. Bound the
        // slice so that includes the entire tail, leaving older rows available
        // through the usual local expansion without re-arming native anchoring.
        if (repeating && rows.length > (prev.filledRows ?? TAIL_WINDOW_SIZE)) {
          const filledRows = Math.min(rows.length, MAX_ANCHORED_ROWS)
          if (rows.length > filledRows) {
            return { ...prev, windowSize, filledRows, tailLimit: filledRows, firstKey: rows[rows.length - filledRows]!.key }
          }
          return { ...prev, windowSize, filledRows }
        }
        return windowSize === prev.windowSize ? prev : { ...prev, windowSize }
      })
    }
    scheduleScrollToBottom()
  }, [drawerOpenRef, isAutoScrollAllowed, scheduleScrollToBottom, scheduleShortTailFill, scrollListToBottom, syncLatestTurnIndicator])

  // Re-check short-tail fill after each progressive tail step: because
  // `shortConversation` uses `flexGrow: 1`, prepending a small chunk while
  // total content is still <= viewport height keeps `contentSize.height` equal
  // to `viewportHeight` so `onContentSizeChange` does not re-fire between steps.
  useEffect(() => {
    scheduleShortTailFill()
  }, [displaySections.length, memoryKey, scheduleShortTailFill])

  const restoreReadingPosition = useCallback(() => {
    // A session switch can render the list before its viewport and markdown
    // rows have measured. Defer one extra frame so the initial jump reaches
    // the actual end rather than the pre-layout content height.
    if (panelOpen || drawerOpenRef?.current || visibleMessages.length === 0 || historyLoadingOlder || sessionId === undefined) return
    if (laidOutSessionRef.current === sessionId) return
    const position = savedPosition.current
    const windowOffset = savedWindowOffset(displaySections, position)
    const anchorIndex = resolveReadingAnchorIndex(displaySections, position?.key)
    if (position?.atBottom === false && anchorIndex < 0 && busy?.startsWith('session:')) return
    laidOutSessionRef.current = sessionId
    if (position?.atBottom === false) {
      requestAnimationFrame(() => {
        if (drawerOpenRef?.current || sessionIdRef.current !== sessionId) {
          if (sessionIdRef.current === sessionId) laidOutSessionRef.current = undefined
          return
        }
        if (windowOffset !== undefined) listRef.current?.scrollToOffset({ offset: windowOffset, animated: false })
        else if (anchorIndex >= 0) listRef.current?.scrollToIndex({ index: anchorIndex, animated: false, viewPosition: 0 })
        else listRef.current?.scrollToOffset({ offset: position.key === undefined ? position.offset : 0, animated: false })
        requestAnimationFrame(() => {
          if (sessionIdRef.current === sessionId) restoringPosition.current = false
        })
      })
    } else scheduleScrollToBottom()
  }, [drawerOpenRef, historyLoadingOlder, panelOpen, scheduleScrollToBottom, sessionId, visibleMessages.length, displaySections, busy])
  useEffect(() => { restoreReadingPosition() }, [restoreReadingPosition])

  const restoreReadingPositionRef = useRef(restoreReadingPosition)
  restoreReadingPositionRef.current = restoreReadingPosition

  useEffect(() => {
    if (cancelScrollRef !== undefined) {
      cancelScrollRef.current = cancelPendingScroll
    }
    if (onDrawerClosedRef !== undefined) {
      onDrawerClosedRef.current = () => {
        if (drawerOpenRef?.current) return
        const dirty = dirtyWhileDrawerOpenRef.current
        dirtyWhileDrawerOpenRef.current = false
        const wasLaidOut = laidOutSessionRef.current === sessionIdRef.current
        restoreReadingPositionRef.current()
        scheduleShortTailFill()
        if (wasLaidOut && dirty && (pinToBottomRef.current || initialPinRef.current)) {
          scheduleScrollToBottom()
        }
      }
    }
    return () => {
      if (cancelScrollRef !== undefined) cancelScrollRef.current = undefined
      if (onDrawerClosedRef !== undefined) onDrawerClosedRef.current = undefined
    }
  }, [cancelScrollRef, onDrawerClosedRef, cancelPendingScroll, drawerOpenRef, scheduleScrollToBottom, scheduleShortTailFill])

  const onListScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>, final = false) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent
    if (contentSize.height > 0 && layoutMeasurement.height > 0) {
      latestScrollMetricsRef.current = {
        contentHeight: contentSize.height,
        viewportHeight: layoutMeasurement.height,
      }
    }
    const prevOffset = listOffsetRef.current
    listOffsetRef.current = contentOffset.y
    const distanceFromEnd = contentSize.height - layoutMeasurement.height - contentOffset.y
    // Content growth and IME resizing can also emit scroll events. Only a
    // user's drag/fling or an explicit upward offset decrease away from the
    // bottom (mouse wheel, trackpad, keyboard, TalkBack/VoiceOver) changes the
    // intent to follow the latest response.
    if (restoringPosition.current) {
      syncLatestTurnIndicator(distanceFromEnd)
      return
    }
    const atBottom = distanceFromEnd <= LATEST_EDGE_PX
    const atEnd = distanceFromEnd <= BOTTOM_PIN_PX
    if (atEnd) {
      programmaticScrollPendingRef.current = false
      // The real end is the only place that refills the settle budget. Refilling
      // it anywhere in the 80 px band let a scroll that never lands keep retrying.
      bottomSettleRetriesRef.current = 0
    }
    const programmaticScrollActive = programmaticScrollPendingRef.current
      && Date.now() <= programmaticScrollUntilRef.current
    const movingUp = contentOffset.y < prevOffset - 1
    const movingDown = contentOffset.y > prevOffset + 1
    const isNonDragUpwardScroll = !userScrollingRef.current
      && !drawerOpenRef?.current
      && !programmaticScrollActive
      && movingUp
      && !atBottom
    if (userScrollingRef.current) {
      if (movingUp
        || (dragStartOffsetRef.current !== null && contentOffset.y < dragStartOffsetRef.current - 1)) {
        dragMovedUpRef.current = true
      }
      if (atEnd) {
        // Landing on the real end re-arms follow, even inside one gesture that
        // started higher up.
        pinToBottomRef.current = true
        initialPinRef.current = false
        leftLatestRef.current = false
        releaseTailAnchor()
      } else if (dragMovedUpRef.current || !atBottom) {
        // A drag that ever moved upward owns the viewport. Do not keep or
        // restore follow mode merely because the release is still within
        // `LATEST_EDGE_PX`; that was the "small drag snaps back" bug.
        pinToBottomRef.current = false
        initialPinRef.current = false
        leftLatestRef.current = true
      }
    } else if (isNonDragUpwardScroll) {
      pinToBottomRef.current = false
      initialPinRef.current = false
      leftLatestRef.current = true
    } else if (atEnd && (movingDown || !leftLatestRef.current)) {
      pinToBottomRef.current = true
      initialPinRef.current = false
      leftLatestRef.current = false
      releaseTailAnchor()
    } else if ((pinToBottomRef.current || initialPinRef.current) && isAutoScrollAllowed()
      && bottomSettleRetriesRef.current < MAX_BOTTOM_SETTLE_RETRIES
      && !movingUp) {
      bottomSettleRetriesRef.current += 1
      scheduleScrollToBottom()
    }
    // Demand-driven top-edge expansion: prepend `TAIL_EXPAND_STEP` sections when
    // the user scrolls near the top of the mounted tail window via touch drag or
    // non-drag input (wheel/trackpad/keyboard/accessibility), never dumping all
    // hidden history on touch start or on blind post-switch timers. Never expand
    // while already at the end or while the gesture is heading back down: that
    // prepend would shift the viewport away from the bottom it is settling on.
    const topExpandThreshold = Math.max(TOP_EDGE_EXPAND_PX, layoutMeasurement.height * 0.9)
    const allowTopEdgeExpand = !atBottom
      && !movingDown
      && (isNonDragUpwardScroll
        || (userScrollingRef.current && historyGesture.current !== null && (movingUp || dragMovedUpRef.current)))
    if (isTailSlicedRef.current && allowTopEdgeExpand && contentOffset.y <= topExpandThreshold) {
      // Old scroll events can arrive after the prepend but before Android
      // reports the adjusted offset. They belong to this same gesture.
      historyGesture.current = null
      expandTailWindow(false)
    } else if (!isTailSlicedRef.current && userScrollingRef.current && !atEnd
      && reachedHistoryEdge(historyGesture, contentOffset.y)
      && loadOlder && !historyLoadingOlderRef.current && !busy?.startsWith('session:')
      && !panelOpen && !searchActive && !drawerOpenRef?.current) {
      void loadOlder()
    }
    syncLatestTurnIndicator(distanceFromEnd)
    if (atBottom) setNewContent(false)
    // Ignore programmatic content-growth scroll events while still bottom-pinned:
    // persisting `atBottom: false` before `scrollToEnd` lands would poison
    // `browseMemory`, jump the user to the top on next visit, and disable the
    // initial tail window.
    const effectiveAtBottom = atBottom || pinToBottomRef.current
    const shouldSavePosition = atBottom || (!pinToBottomRef.current && !initialPinRef.current) || userScrollingRef.current
    if (sessionId !== undefined && shouldSavePosition && (final || Date.now() - lastPositionSave.current > 200 || atBottom)) {
      lastPositionSave.current = Date.now()
      const windowStartKey = Platform.OS === 'android' && !effectiveAtBottom && displaySectionsLengthRef.current <= MAX_ANCHORED_ROWS
        ? displaySectionsRef.current[0]?.key
        : undefined
      updateBrowseEntry(memoryScope, sessionId, {
        position: { key: visibleAnchor.current, windowStartKey, offset: contentOffset.y, atBottom: effectiveAtBottom },
        ...(effectiveAtBottom ? { seenAt: sessionUpdatedAt } : {}),
      })
    }
  }, [busy, loadOlder, panelOpen, searchActive, drawerOpenRef, expandTailWindow, isAutoScrollAllowed, memoryScope, releaseTailAnchor, scheduleScrollToBottom, sessionId, sessionUpdatedAt, syncLatestTurnIndicator])
  useEffect(() => {
    if (contentBefore.current.key === memoryKey && contentBefore.current.version !== undefined
      && contentBefore.current.version !== lastContentVersion && !pinToBottomRef.current) setNewContent(true)
    contentBefore.current = { key: memoryKey, version: lastContentVersion }
  }, [lastContentVersion, memoryKey])

  const finishListScroll = useCallback((nativeEvent: NativeScrollEvent, momentum = false) => {
    if (restoringPosition.current) {
      // A search jump / reading-position restore may briefly start momentum;
      // never reinterpret that programmatic move as follow intent.
      userScrollingRef.current = false
      dragStartOffsetRef.current = null
      dragMovedUpRef.current = false
      momentumStartOffsetRef.current = null
      return
    }
    const releaseOffset = nativeEvent.contentOffset.y
    const dragStart = dragStartOffsetRef.current
    const momentumStart = momentumStartOffsetRef.current
    // `movedUp` means the gesture ended at or above (smaller offset than)
    // where it began. A drag that went up and then came back down past its
    // start is heading toward the end and should settle.
    const movedUp = momentum
      ? momentumStart !== null && releaseOffset < momentumStart - 1
      : dragMovedUpRef.current && (dragStart === null || releaseOffset <= dragStart + 1)
    const movedDown = momentum
      ? momentumStart !== null && releaseOffset > momentumStart + 1
      : dragStart !== null && releaseOffset > dragStart + 1
    userScrollingRef.current = false
    dragStartOffsetRef.current = null
    dragMovedUpRef.current = false
    momentumStartOffsetRef.current = null
    const { contentSize, layoutMeasurement } = nativeEvent
    const distanceFromEnd = contentSize.height - layoutMeasurement.height - releaseOffset
    // The real bottom always wins over gesture direction. Returning to the end
    // (including the iOS rubber-band bounce settling back) must re-arm follow;
    // otherwise the list sits at the end but silently stops following and the
    // jump button stays hidden because the distance never exceeds 80 px.
    if (distanceFromEnd <= BOTTOM_PIN_PX) {
      pinToBottomRef.current = true
      initialPinRef.current = false
      leftLatestRef.current = false
      bottomSettleRetriesRef.current = 0
      releaseTailAnchor()
      // A negative distance means the list is already bouncing past the end;
      // let the native spring settle instead of fighting it with a jump.
      if (distanceFromEnd > 0) scheduleScrollToBottom()
    } else if (movedUp) {
      // Never yank the viewport back down after an intentional upward gesture,
      // even when the drag only moved a few pixels inside `LATEST_EDGE_PX`.
      pinToBottomRef.current = false
      initialPinRef.current = false
      leftLatestRef.current = true
    } else if (movedDown && distanceFromEnd <= LATEST_EDGE_PX) {
      // A downward release inside the edge can report speed without starting
      // momentum; settle it exactly at the end and resume following.
      pinToBottomRef.current = true
      initialPinRef.current = false
      leftLatestRef.current = false
      bottomSettleRetriesRef.current = 0
      releaseTailAnchor()
      scheduleScrollToBottom()
    } else if (distanceFromEnd > LATEST_EDGE_PX) {
      pinToBottomRef.current = false
      initialPinRef.current = false
      leftLatestRef.current = true
    }
    syncLatestTurnIndicator(distanceFromEnd)
  }, [releaseTailAnchor, scheduleScrollToBottom, syncLatestTurnIndicator])

  const onListDragEnd = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    onListScroll(event, true)
    const nativeEvent = event.nativeEvent
    const velocity = nativeEvent.velocity?.y ?? 0
    if (Platform.OS === 'android' || velocity !== 0) {
      // End-drag precedes momentum-begin. Keep the gesture in control during
      // that gap so streaming/layout updates cannot cancel the native fling
      // with scrollToEnd. Android also emits this lifecycle at zero velocity.
      // At an edge RN can report velocity without starting momentum, so retain
      // a bounded fallback for that case.
      if (dragEndTimerRef.current !== null) clearTimeout(dragEndTimerRef.current)
      const generation = scrollIntentGenerationRef.current
      dragEndTimerRef.current = setTimeout(() => {
        if (scrollIntentGenerationRef.current !== generation) return
        dragEndTimerRef.current = null
        finishListScroll(nativeEvent)
      }, MOMENTUM_START_GRACE_MS)
      return
    }
    finishListScroll(nativeEvent)
  }, [onListScroll, finishListScroll])

  const onListMomentumEnd = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    // Android may report the previous fling ending after a new drag began.
    // Its stale offset must not finish or disarm the new history gesture.
    if (dragStartOffsetRef.current !== null) return
    onListScroll(event, true)
    finishListScroll(event.nativeEvent, true)
    historyGesture.current = null
  }, [onListScroll, finishListScroll])

  const executeSearchScroll = useCallback((index: number, generation: number) => {
    if (scrollIntentGenerationRef.current !== generation || drawerOpenRef?.current) return
    listRef.current?.scrollToIndex({ index, animated: true, viewPosition: 0.35 })
    if (searchSettleTimerRef.current !== null) clearTimeout(searchSettleTimerRef.current)
    searchSettleTimerRef.current = setTimeout(() => {
      searchSettleTimerRef.current = null
      if (scrollIntentGenerationRef.current !== generation) return
      restoringPosition.current = false
      syncLatestTurnIndicator(listContentRef.current.height - listViewportRef.current.height - listOffsetRef.current)
    }, 220)
  }, [drawerOpenRef, syncLatestTurnIndicator])

  useEffect(() => {
    const target = pendingSearchTargetRef.current
    if (target === undefined || target.dispatched) return
    if (target.generation !== scrollIntentGenerationRef.current) {
      pendingSearchTargetRef.current = undefined
      return
    }
    const index = displaySections.findIndex(section => section.key === target.key)
    if (index < 0) return
    const generation = target.generation
    const frame = requestAnimationFrame(() => {
      if (scrollIntentGenerationRef.current !== generation || sessionIdRef.current !== sessionId) return
      const currentTarget = pendingSearchTargetRef.current
      if (currentTarget === undefined || currentTarget.generation !== generation) return
      const currentIndex = displaySectionsRef.current.findIndex(section => section.key === currentTarget.key)
      if (currentIndex < 0) return
      currentTarget.dispatched = true
      executeSearchScroll(currentIndex, generation)
    })
    return () => cancelAnimationFrame(frame)
  }, [displaySections, executeSearchScroll, sessionId])

  const beginReadingHistory = useCallback(() => {
    historyGesture.current = null
    scrollIntentGenerationRef.current++
    pendingSearchTargetRef.current = undefined
    cancelPendingScroll()
    cancelTailExpansion()
    pinToBottomRef.current = false
    initialPinRef.current = false
    leftLatestRef.current = true
    dragStartOffsetRef.current = null
    dragMovedUpRef.current = false
    momentumStartOffsetRef.current = null
  }, [cancelPendingScroll, cancelTailExpansion])

  // At offset zero Android may emit no further upward scroll events. A tap
  // must reveal the next local batch even after the last server page arrived.
  const showOlder = useCallback((requestPage: () => Promise<void>) => {
    if (historyLoadingOlderRef.current) return
    beginReadingHistory()
    restoringPosition.current = false
    if (isTailSlicedRef.current) {
      expandTailWindow(false, MANUAL_EXPAND_STEP)
      return
    }
    if (Platform.OS === 'android') setWindowState(prev => ({ ...prev, manualPage: true }))
    void requestPage()
  }, [beginReadingHistory, expandTailWindow])

  const scrollToSectionKey = useCallback((sectionKey: string) => {
    beginReadingHistory()
    const generation = scrollIntentGenerationRef.current
    restoringPosition.current = true
    const mountedIndex = displaySectionsRef.current.findIndex(section => section.key === sectionKey)
    if (mountedIndex >= 0) {
      pendingSearchTargetRef.current = { key: sectionKey, generation, retries: 0, dispatched: true }
      executeSearchScroll(mountedIndex, generation)
      return
    }
    const fullSections = visibleSectionsRef.current
    const fullIndex = fullSections.findIndex(section => section.key === sectionKey)
    if (fullIndex < 0) {
      pendingSearchTargetRef.current = undefined
      restoringPosition.current = false
      return
    }
    const total = fullSections.length
    const needed = total - fullIndex + 2
    const nextLimit = needed >= total ? undefined : needed
    const nextFirstKey = nextLimit !== undefined ? fullSections[total - nextLimit]?.key : undefined
    pendingSearchTargetRef.current = { key: sectionKey, generation, retries: 0, dispatched: false }
    setWindowState({
      key: memoryKeyRef.current,
      tailLimit: nextLimit,
      firstKey: nextFirstKey,
      anchorEnabled: false,
      coldPending: false,
    })
  }, [beginReadingHistory, executeSearchScroll])

  const onScrollToIndexFailed = useCallback((info: { index: number; averageItemLength: number }) => {
    listRef.current?.scrollToOffset({
      offset: Math.max(0, info.averageItemLength * info.index),
      animated: false,
    })
    const target = pendingSearchTargetRef.current
    if (target === undefined || target.generation !== scrollIntentGenerationRef.current || target.retries >= 3) {
      return
    }
    target.retries += 1
    if (searchRetryTimerRef.current !== null) clearTimeout(searchRetryTimerRef.current)
    const generation = target.generation
    searchRetryTimerRef.current = setTimeout(() => {
      searchRetryTimerRef.current = null
      if (scrollIntentGenerationRef.current !== generation) return
      const idx = displaySectionsRef.current.findIndex(section => section.key === target.key)
      if (idx >= 0) executeSearchScroll(idx, generation)
    }, 60)
  }, [executeSearchScroll])

  const beginSendScroll = () => {
    historyGesture.current = null
    const generation = ++scrollIntentGenerationRef.current
    pendingSearchTargetRef.current = undefined
    cancelPendingScroll()
    userScrollingRef.current = false
    const previousPin = pinToBottomRef.current
    const previousInitialPin = initialPinRef.current
    const previousAway = awayFromLatestRef.current
    const previousLeftLatest = leftLatestRef.current
    dragStartOffsetRef.current = null
    dragMovedUpRef.current = false
    momentumStartOffsetRef.current = null
    leftLatestRef.current = false
    pinToBottomRef.current = true
    initialPinRef.current = true
    bottomSettleRetriesRef.current = 0
    pendingScrollStreakRef.current = 0
    awayFromLatestRef.current = false
    setAwayFromLatest(false)
    setNewContent(false)
    releaseTailAnchor()
    scheduleScrollToBottom()
    return () => {
      if (scrollIntentGenerationRef.current !== generation) return
      cancelPendingScroll()
      pinToBottomRef.current = previousPin
      initialPinRef.current = previousInitialPin
      awayFromLatestRef.current = previousAway
      leftLatestRef.current = previousLeftLatest
      setAwayFromLatest(previousAway)
      if (previousPin || previousInitialPin) scheduleScrollToBottom()
    }
  }

  const onScrollBeginDrag = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    lastPinnedDrop.current = undefined
    historyGesture.current = event.nativeEvent.contentOffset.y
    scrollIntentGenerationRef.current++
    pendingSearchTargetRef.current = undefined
    programmaticScrollPendingRef.current = false
    initialPinRef.current = false
    bottomSettleRetriesRef.current = 0
    cancelPendingScroll()
    restoringPosition.current = false
    userScrollingRef.current = true
    dragStartOffsetRef.current = event.nativeEvent.contentOffset.y
    dragMovedUpRef.current = false
    // Expanding at touch-down only helps when the user is reading older rows.
    // At the end there is nothing above to pull in, and arming the anchor there
    // lets re-measured cells fight the bottom-follow settle.
    const distanceFromEnd = listContentRef.current.height - listViewportRef.current.height - listOffsetRef.current
    if (
      isTailSlicedRef.current
      && distanceFromEnd > LATEST_EDGE_PX
      && listOffsetRef.current <= Math.max(TOP_EDGE_EXPAND_PX, listViewportRef.current.height * 0.9)
    ) {
      historyGesture.current = null
      expandTailWindow(false)
    }
    if (typeof Keyboard.isVisible !== 'function' || Keyboard.isVisible()) Keyboard.dismiss()
  }, [cancelPendingScroll, expandTailWindow])
  const onMomentumScrollBegin = useCallback(() => {
    cancelPendingScroll()
    userScrollingRef.current = true
    dragStartOffsetRef.current = null
    dragMovedUpRef.current = false
    momentumStartOffsetRef.current = listOffsetRef.current
  }, [cancelPendingScroll])
  return {
    listRef, readingListKey, initialContentOffset, displaySections, initialNumToRender, windowSize, maintainVisibleContentPosition, viewability, awayFromLatest, newContent,
    hasHiddenSections: isTailSliced, showOlder,
    jumpToLatest, scrollToSectionKey, onScrollToIndexFailed, beginSendScroll, onListLayout, onListContentSizeChange, onListScroll,
    onListDragEnd, onListMomentumEnd, onScrollBeginDrag, onMomentumScrollBegin,
  }
}

function visibleMessageVersion(items: ChatItem[]): string {
  // Streaming appends grow the last item's text/reasoning on every ~100ms flush.
  // A cheap length-based signature keeps this O(1) instead of re-serializing the
  // whole item (O(N²) over one long turn) on the JS thread during streaming.
  return computeStreamingSignature(items)
}
