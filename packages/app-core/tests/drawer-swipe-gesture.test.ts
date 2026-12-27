import { describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'

const animHarness = vi.hoisted(() => {
  type FinishFn = (res: { finished: boolean }) => void
  const active: Array<{ toValue: number; finish: FinishFn; stop: () => void; stopped: boolean }> = []
  const refs: Array<{ current: unknown }> = []
  const cleanups: Array<() => void> = []
  class MockAnimatedValue {
    value: number
    constructor(initial: number) {
      this.value = initial
    }
    setValue(next: number) {
      this.value = next
    }
    stopAnimation(cb?: (value: number) => void) {
      cb?.(this.value)
    }
    interpolate() {
      return 0
    }
  }
  return {
    active,
    refs,
    cleanups,
    MockAnimatedValue,
    reset() {
      active.length = 0
      refs.length = 0
      while (cleanups.length > 0) cleanups.pop()?.()
    },
    timing(value: MockAnimatedValue, config: { toValue: number }) {
      let onFinish: FinishFn | undefined
      const entry = {
        toValue: config.toValue,
        stopped: false,
        finish: (res: { finished: boolean }) => {
          if (res.finished) value.setValue(config.toValue)
          onFinish?.(res)
        },
        stop: () => {
          entry.stopped = true
        },
      }
      return {
        start(cb?: FinishFn) {
          onFinish = cb
          active.push(entry)
        },
        stop() {
          entry.stop()
        },
      }
    },
  }
})

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useRef: <T,>(initial: T) => {
      const ref = { current: initial }
      animHarness.refs.push(ref)
      return ref
    },
    useMemo: <T,>(factory: () => T) => factory(),
    useEffect: (fn: () => void | (() => void)) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') animHarness.cleanups.push(cleanup)
    },
  }
})

vi.mock('react-native', () => ({
  Animated: {
    View: 'Animated.View',
    Value: animHarness.MockAnimatedValue,
    timing: animHarness.timing,
  },
  Easing: { bezier: () => (t: number) => t },
  Modal: 'Modal',
  PanResponder: { create: () => ({ panHandlers: {} }) },
  Platform: { OS: 'ios', isPad: false },
  Pressable: 'Pressable',
  StyleSheet: {
    create: <T,>(styles: T) => styles,
    hairlineWidth: 0.5,
    absoluteFill: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 },
  },
  View: 'View',
  useWindowDimensions: () => ({ width: 390, height: 844 }),
}))
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}))
vi.mock('lucide-react-native', () => ({ Check: 'Check' }))
vi.mock('../src/ui/menu-row', () => ({ MenuActionRow: 'MenuActionRow' }))
vi.mock('../src/ui/theme-context', () => ({ useTheme: () => ({ colors: {}, scheme: 'light' }) }))
vi.mock('../src/ui/use-themed-styles', () => ({ useThemedStyles: () => ({}) }))
vi.mock('../src/ui/use-native-modal-dismiss', () => ({
  useNativeModalDismiss: () => ({ phase: 'unmounted', mounted: false, interactive: false, handleModalDismiss: vi.fn() }),
}))
vi.mock('../src/ui/use-popover-entrance-animation', () => ({
  usePopoverEntranceAnimation: () => ({}),
}))

import {
  SWIPE_OPEN_EDGE_MAX,
  SWIPE_OPEN_EDGE_MIN,
  computeDragProgress,
  computePreGrantDx,
  resolveDrawerSettleDuration,
  resolveSwipeStartX,
  shouldCommitDrawerClose,
  shouldCommitDrawerOpen,
  shouldStartSwipeLeftToClose,
  shouldStartSwipeRightToOpen,
  shouldTranslateOverlayChat,
} from '../src/lib/gesture-swipe-rules'
import { useOverlayDrawerMotionController } from '../src/screens/host-sessions-drawer/use-drawer-overlay-motion'
import { isDrawerHostHidden } from '../src/screens/bot/popover-menu'
import { DRAWER_MAX_WIDTH, resolveOverlayDrawerWidth } from '../src/ui/responsive'

describe('drawer interactive swipe rules', () => {
  it('only translates the overlay chat while the drawer is open or dragged', () => {
    expect(shouldTranslateOverlayChat(false, false, false)).toBe(false)
    expect(shouldTranslateOverlayChat(false, true, false)).toBe(true)
    expect(shouldTranslateOverlayChat(false, false, true)).toBe(true)
    expect(shouldTranslateOverlayChat(true, false, true)).toBe(false)
  })

  it('claims right-swipe open gestures from the left edge without intercepting vertical scroll or trajectory mode', async () => {
    await runScenarios([
      {
        name: 'starts from x0=0 right edge',
        run: () => expect(shouldStartSwipeRightToOpen({ x0: SWIPE_OPEN_EDGE_MIN, dx: 14, dy: 2 }, false)).toBe(true),
      },
      {
        name: 'starts inside left band',
        run: () => expect(shouldStartSwipeRightToOpen({ x0: 120, dx: 18, dy: 5 }, false)).toBe(true),
      },
      {
        name: 'rejects beyond max edge',
        run: () => expect(shouldStartSwipeRightToOpen({ x0: SWIPE_OPEN_EDGE_MAX + 1, dx: 30, dy: 0 }, false)).toBe(false),
      },
      {
        name: 'rejects below minimum dx',
        run: () => expect(shouldStartSwipeRightToOpen({ x0: 10, dx: 11, dy: 0 }, false)).toBe(false),
      },
      {
        name: 'rejects mostly vertical drag',
        run: () => expect(shouldStartSwipeRightToOpen({ x0: 10, dx: 20, dy: 16 }, false)).toBe(false),
      },
      {
        name: 'rejects leftward drag',
        run: () => expect(shouldStartSwipeRightToOpen({ x0: 10, dx: -24, dy: 0 }, false)).toBe(false),
      },
      {
        name: 'rejects while trajectory view is open',
        run: () => expect(shouldStartSwipeRightToOpen({ x0: 10, dx: 24, dy: 0 }, true)).toBe(false),
      },
      {
        name: 'rejects non-finite coordinates',
        run: () => {
          expect(shouldStartSwipeRightToOpen({ x0: Number.NaN, dx: 24, dy: 0 }, false)).toBe(false)
          expect(shouldStartSwipeRightToOpen({ x0: 10, dx: Number.POSITIVE_INFINITY, dy: 0 }, false)).toBe(false)
          expect(shouldStartSwipeRightToOpen({ x0: 10, dx: 24, dy: Number.NaN }, false)).toBe(false)
        },
      },
    ])
  })

  it('claims left-swipe close gestures decisively and rejects vertical or invalid drags', async () => {
    await runScenarios([
      {
        name: 'claims horizontal left swipe',
        run: () => expect(shouldStartSwipeLeftToClose({ x0: 200, dx: -16, dy: 4 })).toBe(true),
      },
      {
        name: 'rejects small left nudge',
        run: () => expect(shouldStartSwipeLeftToClose({ x0: 200, dx: -11, dy: 0 })).toBe(false),
      },
      {
        name: 'rejects rightward drag',
        run: () => expect(shouldStartSwipeLeftToClose({ x0: 200, dx: 20, dy: 0 })).toBe(false),
      },
      {
        name: 'rejects vertical scroll',
        run: () => expect(shouldStartSwipeLeftToClose({ x0: 200, dx: -20, dy: 18 })).toBe(false),
      },
      {
        name: 'rejects non-finite delta',
        run: () => {
          expect(shouldStartSwipeLeftToClose({ x0: 200, dx: Number.NaN, dy: 0 })).toBe(false)
          expect(shouldStartSwipeLeftToClose({ x0: 200, dx: -20, dy: Number.NaN })).toBe(false)
        },
      },
    ])
  })

  it('computes clamped drag progress across start positions and invalid widths', async () => {
    await runScenarios([
      {
        name: 'tracks 1:1 from closed',
        run: () => expect(computeDragProgress(0, 100, 400)).toBeCloseTo(0.25),
      },
      {
        name: 'tracks from mid-animation start',
        run: () => expect(computeDragProgress(0.4, -80, 400)).toBeCloseTo(0.2),
      },
      {
        name: 'clamps overshoot to [0, 1]',
        run: () => {
          expect(computeDragProgress(0.8, 200, 400)).toBe(1)
          expect(computeDragProgress(0.2, -200, 400)).toBe(0)
        },
      },
      {
        name: 'holds clamped start on invalid width or dx',
        run: () => {
          expect(computeDragProgress(0.35, 100, 0)).toBeCloseTo(0.35)
          expect(computeDragProgress(1.4, Number.NaN, 400)).toBe(1)
          expect(computeDragProgress(-0.2, 50, -10)).toBe(0)
        },
      },
    ])
  })

  it('supports peek-and-abandon, threshold commit, flick commit, and reverse-flick cancellation', async () => {
    await runScenarios([
      {
        name: 'open: slow short drag cancels back to closed',
        run: () => expect(shouldCommitDrawerOpen(0.2, 0.1)).toBe(false),
      },
      {
        name: 'open: crossing 35% commits open',
        run: () => expect(shouldCommitDrawerOpen(0.35, 0)).toBe(true),
      },
      {
        name: 'open: fast rightward flick past minimum commits',
        run: () => expect(shouldCommitDrawerOpen(0.08, 0.5)).toBe(true),
      },
      {
        name: 'open: tiny flick below minimum distance does not commit',
        run: () => expect(shouldCommitDrawerOpen(0.03, 1.2)).toBe(false),
      },
      {
        name: 'open: reverse flick cancels even past 35%',
        run: () => expect(shouldCommitDrawerOpen(0.6, -0.4)).toBe(false),
      },
      {
        name: 'close: slow short drag snaps back open',
        run: () => expect(shouldCommitDrawerClose(0.8, -0.1)).toBe(false),
      },
      {
        name: 'close: crossing 65% commits closed',
        run: () => expect(shouldCommitDrawerClose(0.65, 0)).toBe(true),
      },
      {
        name: 'close: fast leftward flick past minimum commits closed',
        run: () => expect(shouldCommitDrawerClose(0.92, -0.5)).toBe(true),
      },
      {
        name: 'close: tiny leftward flick does not commit',
        run: () => expect(shouldCommitDrawerClose(0.97, -1.2)).toBe(false),
      },
      {
        name: 'close: reverse rightward flick keeps drawer open even below 65%',
        run: () => expect(shouldCommitDrawerClose(0.4, 0.4)).toBe(false),
      },
    ])
  })

  it('scales settle duration by distance, flick velocity, and reduced motion', async () => {
    await runScenarios([
      {
        name: 'zero remaining distance settles immediately',
        run: () => expect(resolveDrawerSettleDuration(1, 1, 0, 390, false)).toBe(0),
      },
      {
        name: 'short travel is quicker than full travel',
        run: () => {
          const shortMs = resolveDrawerSettleDuration(0.8, 1, 0, 390, false)
          const fullMs = resolveDrawerSettleDuration(0, 1, 0, 390, false)
          expect(shortMs).toBeGreaterThanOrEqual(90)
          expect(shortMs).toBeLessThan(fullMs)
          expect(fullMs).toBe(240)
        },
      },
      {
        name: 'fast flick shortens settle duration with floor',
        run: () => {
          const slow = resolveDrawerSettleDuration(0.2, 1, 0, 390, false)
          const fast = resolveDrawerSettleDuration(0.2, 1, 2.5, 390, false)
          expect(fast).toBeLessThan(slow)
          expect(fast).toBeGreaterThanOrEqual(80)
        },
      },
      {
        name: 'reduced motion caps settle duration at 150ms',
        run: () => {
          expect(resolveDrawerSettleDuration(0, 1, 0, 390, true)).toBeLessThanOrEqual(150)
          expect(resolveDrawerSettleDuration(0.95, 1, 0, 390, true)).toBe(40)
        },
      },
    ])
  })

  it('keeps drawer host visible while dragging and shares overlay width calculation', async () => {
    await runScenarios([
      {
        name: 'hidden only when closed, not closing, and not dragging',
        run: () => {
          expect(isDrawerHostHidden(false, false, false, false)).toBe(true)
          expect(isDrawerHostHidden(false, false, false)).toBe(true)
          expect(isDrawerHostHidden(false, false, false, true)).toBe(false)
          expect(isDrawerHostHidden(false, true, false, false)).toBe(false)
          expect(isDrawerHostHidden(false, false, true, false)).toBe(false)
          expect(isDrawerHostHidden(true, false, false, false)).toBe(false)
        },
      },
      {
        name: 'resolves overlay width consistently for compact, medium, and non-dismissible windows',
        run: () => {
          expect(resolveOverlayDrawerWidth(390, true)).toBe(390)
          expect(resolveOverlayDrawerWidth(700, true)).toBe(DRAWER_MAX_WIDTH)
          expect(resolveOverlayDrawerWidth(700, false)).toBe(700)
          expect(resolveOverlayDrawerWidth(0, true)).toBe(DRAWER_MAX_WIDTH)
          expect(resolveOverlayDrawerWidth(Number.NaN, true)).toBe(DRAWER_MAX_WIDTH)
        },
      },
    ])
  })

  it('resolves pre-grant start X and preserves pre-grant drag distance (RN g.x0===0 / g.dx reset)', async () => {
    await runScenarios([
      {
        name: '20dp start + 160dp right swipe opens even when pre-grant g.x0 is 0',
        run: () => {
          const startX = resolveSwipeStartX(20, 180, 160)
          expect(startX).toBe(20)
          expect(shouldStartSwipeRightToOpen({ x0: startX, dx: 160, dy: 4 }, false)).toBe(true)
        },
      },
      {
        name: '270dp start + 100dp fast right swipe is rejected using recorded pageX',
        run: () => {
          const startX = resolveSwipeStartX(270, 370, 100)
          expect(startX).toBe(270)
          expect(shouldStartSwipeRightToOpen({ x0: startX, dx: 100, dy: 0 }, false)).toBe(false)
        },
      },
      {
        name: '270dp start + 100dp fast right swipe is rejected via pageX - dx fallback',
        run: () => {
          const startX = resolveSwipeStartX(undefined, 370, 100)
          expect(startX).toBe(270)
          expect(shouldStartSwipeRightToOpen({ x0: startX, dx: 100, dy: 0 }, false)).toBe(false)
        },
      },
      {
        name: 'missing or non-finite coordinates fail closed instead of falling back to 0',
        run: () => {
          const startX = resolveSwipeStartX(undefined, undefined, 100)
          expect(Number.isNaN(startX)).toBe(true)
          expect(shouldStartSwipeRightToOpen({ x0: startX, dx: 100, dy: 0 }, false)).toBe(false)
        },
      },
      {
        name: 'preserves pre-grant drag offset when RN resets g.dx to 0 on grant',
        run: () => {
          expect(computePreGrantDx(20, 36, 0)).toBe(16)
          expect(computePreGrantDx(0, 18, 0)).toBe(18)
          expect(computePreGrantDx(40, 30, 0)).toBe(0)
          expect(computePreGrantDx(undefined, undefined, 14)).toBe(14)
          expect(computePreGrantDx(undefined, undefined, Number.NaN)).toBe(0)
          expect(computePreGrantDx(200, 184, 0, 'left')).toBe(-16)
          expect(computePreGrantDx(200, 210, 0, 'left')).toBe(0)
          expect(computePreGrantDx(undefined, undefined, -14, 'left')).toBe(-14)
          expect(computePreGrantDx(undefined, undefined, Number.NaN, 'left')).toBe(0)
        },
      },
      {
        name: 'keeps right-open and left-close thresholds symmetric on 390dp window with 16dp pre-grant travel',
        run: () => {
          const width = 390
          const grantOffset = 16
          const cases = [
            { distance: 135, expected: false },
            { distance: 140, expected: true },
            { distance: 150, expected: true },
            { distance: 160, expected: true },
          ]
          for (const { distance, expected } of cases) {
            const postGrant = distance - grantOffset
            const openPre = computePreGrantDx(20, 20 + grantOffset, 0, 'right')
            const openProgress = computeDragProgress(0, openPre + postGrant, width)
            expect(shouldCommitDrawerOpen(openProgress, 0)).toBe(expected)

            const closePre = computePreGrantDx(200, 200 - grantOffset, 0, 'left')
            const closeProgress = computeDragProgress(1, closePre - postGrant, width)
            expect(shouldCommitDrawerClose(closeProgress, 0)).toBe(expected)
          }
        },
      },
    ])
  })

  it('ignores stale settle callbacks after rapid reverse swipe and resets progress on forced close during snap-back', () => {
    animHarness.reset()
    const controller = useOverlayDrawerMotionController(0)

    // 1. Open drag commits at 0.5 -> marks open transition active and starts settle-to-1.
    controller.setProgress(0.5)
    controller.markOpenTransitionActive()
    let openCompleteCalls = 0
    controller.animateTo(1, { duration: 165 }, () => {
      openCompleteCalls += 1
      controller.setProgress(1)
      controller.clearOpenTransitionActive()
    })
    expect(controller.claimOpenTransition()).toBe(true)
    const openAnim = animHarness.active[0]!
    expect(openAnim.toValue).toBe(1)

    // 2. User immediately swipes left to close before settle-to-1 finishes.
    controller.clearOpenTransitionActive()
    controller.setProgress(0.35)
    let closeCompleteCalls = 0
    controller.animateTo(0, { duration: 140 }, () => {
      closeCompleteCalls += 1
      controller.setProgress(0)
    })
    expect(openAnim.stopped).toBe(true)

    // Late finish event from the interrupted settle-to-1 animation must be ignored.
    openAnim.finish({ finished: false })
    expect(openCompleteCalls).toBe(0)
    expect(controller.getProgress()).toBeCloseTo(0.35)

    // Close animation completes cleanly at 0.
    animHarness.active[1]!.finish({ finished: true })
    expect(closeCompleteCalls).toBe(1)
    expect(controller.getProgress()).toBe(0)

    // 3. Short drag snaps back and is paused at 0.205 when external navigation forces close.
    controller.setProgress(0.205)
    let snapBackCompleteCalls = 0
    controller.animateTo(0, { duration: 120 }, () => {
      snapBackCompleteCalls += 1
    })
    const snapBackAnim = animHarness.active[2]!

    // Mirror forceCloseOverlayDrawer(): clear, stop, setProgress(0).
    controller.clearOpenTransitionActive()
    controller.stopAnimation()
    controller.setProgress(0)
    expect(snapBackAnim.stopped).toBe(true)
    expect(controller.getProgress()).toBe(0)
    snapBackAnim.finish({ finished: false })
    expect(snapBackCompleteCalls).toBe(0)
  })
})
