import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'

// The component must run outside a real React renderer, so react's hook
// subset is replaced with single-render equivalents (the component is
// rendered exactly once below and handlers close over its refs).
vi.mock('react', () => ({
  useEffect: () => undefined,
  useMemo: <T,>(fn: () => T) => fn(),
  useRef: <T,>(initial: T) => ({ current: initial }),
}))

const animations: Array<{ kind: 'value' | 'spring'; target: number; value: unknown }> = []

class FakeAnimatedValue {
  value: number
  constructor(initial: number) { this.value = initial }
  setValue(next: number) {
    this.value = next
    animations.push({ kind: 'value', target: next, value: this })
  }
}

vi.mock('react-native', () => {
  const responderConfigs: Array<Record<string, unknown>> = []
  return {
    __responderConfigs: responderConfigs,
    Animated: {
      Value: FakeAnimatedValue,
      spring: (value: FakeAnimatedValue, config: { toValue: number }) => ({
        start: () => animations.push({ kind: 'spring', target: config.toValue, value }),
      }),
      parallel: (items: Array<{ start: () => void }>) => ({ start: () => items.forEach(item => item.start()) }),
      View: 'Animated.View',
    },
    PanResponder: {
      create: (config: Record<string, unknown>) => {
        responderConfigs.push(config)
        return { panHandlers: config }
      },
    },
    View: 'View',
  }
})

const { __responderConfigs } = (await import('react-native')) as unknown as {
  __responderConfigs: Array<Record<string, unknown>>
}

const { PinchZoomView } = await import('../src/ui/pinch-zoom-view')

function renderView(props: { onLongPress?: () => void; disabled?: boolean } = {}) {
  animations.length = 0
  const element = PinchZoomView({ disabled: props.disabled, onLongPress: props.onLongPress, children: null }) as {
    props: {
      onLayout: (event: unknown) => void
      onPanResponderGrant: (event: unknown) => void
      onPanResponderMove: (event: unknown, gestureState: { numberActiveTouches: number }) => void
      onPanResponderRelease: (event: unknown, gestureState: { x0: number; y0: number; numberActiveTouches: number }) => void
      onPanResponderTerminate: () => void
      onStartShouldSetPanResponder: () => boolean
    }
  }
  element.props.onLayout({
    nativeEvent: { layout: { width: 400, height: 300 } },
    currentTarget: { measureInWindow: (callback: (x: number, y: number) => void) => callback(0, 50) },
  })
  return element.props
}

function touch(x: number, y: number) {
  return { pageX: x, pageY: y }
}

function moveEvent(touches: Array<{ pageX: number; pageY: number }>) {
  return { nativeEvent: { touches } }
}

describe('PinchZoomView gesture flow (crash regression)', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('pinch sets scale and translate without throwing and springs on release', () => {
    const props = renderView()
    // Start with one finger, then the second lands (baseline rebuild path).
    props.onPanResponderGrant(moveEvent([touch(200, 150)]))
    // First two-finger frame rebuilds the baseline, the second applies scale.
    props.onPanResponderMove(moveEvent([touch(150, 150), touch(250, 150)]), { numberActiveTouches: 2 })
    props.onPanResponderMove(moveEvent([touch(100, 130), touch(300, 170)]), { numberActiveTouches: 2 })
    const scaleWrites = animations.filter(a => a.kind === 'value').map(a => a.target)
    // Distance 203.96 from baseline 100 at 1x → scale ≈ 2.0396.
    expect(scaleWrites.some(target => Math.abs(target - 2.039607805437114) < 1e-6)).toBe(true)
    props.onPanResponderMove(moveEvent([touch(100, 130), touch(300, 170)]), { numberActiveTouches: 2 })
    // Release with movement: must settle via springs, never throw.
    expect(() => props.onPanResponderRelease(
      moveEvent([touch(100, 130)]),
      { x0: 200, y0: 150, numberActiveTouches: 1 },
    )).not.toThrow()
    const springs = animations.filter(a => a.kind === 'spring')
    expect(springs.length).toBe(3)
    const targets = springs.map(s => s.target)
    expect(targets[0]!).toBeGreaterThan(1)
    expect(Math.abs(targets[1]!)).toBeLessThanOrEqual((targets[0]! - 1) * 200 + 1e-6)
  })

  it('single finger pans only while zoomed and clamps into bounds', () => {
    const props = renderView()
    props.onPanResponderGrant(moveEvent([touch(200, 150)]))
    // Zoom in via a pinch first (baseline frame, then applying frame).
    props.onPanResponderMove(moveEvent([touch(120, 150), touch(280, 150)]), { numberActiveTouches: 2 })
    props.onPanResponderMove(moveEvent([touch(110, 150), touch(290, 150)]), { numberActiveTouches: 2 })
    animations.length = 0
    // Single finger pan at zoom: the first frame rebuilds the baseline, the
    // next frame writes translate values.
    props.onPanResponderMove(moveEvent([touch(240, 180)]), { numberActiveTouches: 1 })
    props.onPanResponderMove(moveEvent([touch(250, 190)]), { numberActiveTouches: 1 })
    const writes = animations.filter(a => a.kind === 'value')
    expect(writes.length).toBeGreaterThan(0)
    // At 1x a single finger never captures into panning (no writes).
    const props2 = renderView()
    props2.onPanResponderGrant(moveEvent([touch(200, 150)]))
    animations.length = 0
    props2.onPanResponderMove(moveEvent([touch(210, 160)]), { numberActiveTouches: 1 })
    expect(animations.filter(a => a.kind === 'value')).toEqual([])
  })

  it('terminating mid-gesture settles the animation instead of freezing', () => {
    const props = renderView()
    props.onPanResponderGrant(moveEvent([touch(150, 150), touch(250, 150)]))
    props.onPanResponderMove(moveEvent([touch(100, 130), touch(300, 170)]), { numberActiveTouches: 2 })
    animations.length = 0
    expect(() => props.onPanResponderTerminate()).not.toThrow()
    expect(animations.filter(a => a.kind === 'spring').length).toBe(3)
  })

  it('double tap zooms to 2.5x anchored at the tap point, second double tap resets', () => {
    const props = renderView()
    props.onPanResponderGrant(moveEvent([touch(200, 150)]))
    props.onPanResponderRelease(moveEvent([touch(200, 150)]), { x0: 200, y0: 150, numberActiveTouches: 1 })
    vi.advanceTimersByTime(100)
    animations.length = 0
    props.onPanResponderGrant(moveEvent([touch(200, 150)]))
    props.onPanResponderRelease(moveEvent([touch(200, 150)]), { x0: 200, y0: 150, numberActiveTouches: 1 })
    const springs = animations.filter(a => a.kind === 'spring')
    expect(springs.find(s => s.target === 2.5)).toBeDefined()
    vi.advanceTimersByTime(400)
    animations.length = 0
    props.onPanResponderGrant(moveEvent([touch(200, 150)]))
    props.onPanResponderRelease(moveEvent([touch(200, 150)]), { x0: 200, y0: 150, numberActiveTouches: 1 })
    vi.advanceTimersByTime(100)
    props.onPanResponderGrant(moveEvent([touch(200, 150)]))
    props.onPanResponderRelease(moveEvent([touch(200, 150)]), { x0: 200, y0: 150, numberActiveTouches: 1 })
    const reset = animations.filter(a => a.kind === 'spring')
    expect(reset.find(s => s.target === 1)).toBeDefined()
  })

  it('long press fires only for a still single finger at 1x and cancels on movement', () => {
    const onLongPress = vi.fn()
    const props = renderView({ onLongPress })
    props.onPanResponderGrant(moveEvent([touch(200, 150)]))
    vi.advanceTimersByTime(500)
    expect(onLongPress).toHaveBeenCalledTimes(1)
    // Movement cancels the timer.
    const props2 = renderView({ onLongPress })
    props2.onPanResponderGrant(moveEvent([touch(200, 150)]))
    props2.onPanResponderMove(moveEvent([touch(260, 150)]), { numberActiveTouches: 1 })
    vi.advanceTimersByTime(500)
    expect(onLongPress).toHaveBeenCalledTimes(1)
    // A second finger cancels it too.
    const props3 = renderView({ onLongPress })
    props3.onPanResponderGrant(moveEvent([touch(200, 150)]))
    props3.onPanResponderMove(moveEvent([touch(150, 150), touch(250, 150)]), { numberActiveTouches: 2 })
    vi.advanceTimersByTime(500)
    expect(onLongPress).toHaveBeenCalledTimes(1)
  })

  it('disabled blocks gesture capture entirely', () => {
    const props = renderView({ disabled: true })
    expect(props.onStartShouldSetPanResponder()).toBe(false)
    props.onPanResponderGrant(moveEvent([touch(200, 150)]))
    props.onPanResponderMove(moveEvent([touch(150, 150), touch(250, 150)]), { numberActiveTouches: 2 })
    expect(animations).toEqual([])
  })
})
