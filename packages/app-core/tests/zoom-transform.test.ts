import { describe, expect, it } from 'vitest'
import {
  clampScale,
  clampTranslate,
  DOUBLE_TAP_SCALE,
  doubleTapTarget,
  focalTranslate,
  MAX_ZOOM_SCALE,
  MIN_ZOOM_SCALE,
  pinchScale,
  resolveRelease,
  touchDistance,
  touchMidpoint,
} from '../src/ui/zoom-transform'

describe('touchDistance / touchMidpoint', () => {
  it('returns 0 for fewer than two touches and for coincident fingers', () => {
    expect(touchDistance([])).toBe(0)
    expect(touchDistance([{ pageX: 10, pageY: 10 }])).toBe(0)
    expect(touchDistance([{ pageX: 10, pageY: 10 }, { pageX: 10, pageY: 10 }])).toBe(0)
  })

  it('computes euclidean distance and midpoint', () => {
    expect(touchDistance([{ pageX: 0, pageY: 0 }, { pageX: 3, pageY: 4 }])).toBe(5)
    expect(touchMidpoint([{ pageX: 0, pageY: 0 }, { pageX: 6, pageY: 4 }])).toEqual({ x: 3, y: 2 })
    expect(touchMidpoint([])).toEqual({ x: 0, y: 0 })
  })
})

describe('pinchScale', () => {
  it('scales from the gesture baseline', () => {
    expect(pinchScale(1, 100, 200)).toBe(2)
    expect(pinchScale(2, 200, 100)).toBe(1)
  })

  it('clamps to the viewer range', () => {
    expect(pinchScale(1, 100, 10_000)).toBe(MAX_ZOOM_SCALE)
    expect(pinchScale(1, 10_000, 10)).toBe(MIN_ZOOM_SCALE)
  })

  it('guards zero and NaN spans without exploding', () => {
    expect(pinchScale(1, 0, 100)).toBe(1)
    expect(pinchScale(1, 100, 0)).toBe(1)
    expect(pinchScale(1, NaN, 100)).toBe(1)
    expect(pinchScale(1, 100, NaN)).toBe(1)
    expect(pinchScale(NaN, 100, 100)).toBe(1)
  })

  it('keeps an in-progress zoom when the span measurement is degenerate', () => {
    expect(pinchScale(2.4, 0, 100)).toBe(2.4)
  })
})

describe('clampTranslate', () => {
  const container = { width: 400, height: 300 }

  it('forces zero offset at 1x and non-finite scales', () => {
    expect(clampTranslate(1, container, { x: 50, y: -50 })).toEqual({ x: 0, y: 0 })
    expect(clampTranslate(NaN, container, { x: 50, y: 50 })).toEqual({ x: 0, y: 0 })
  })

  it('limits panning to the scaled overflow on both axes', () => {
    // At 2x the overflow is half the container on each axis.
    expect(clampTranslate(2, container, { x: 10_000, y: -10_000 })).toEqual({ x: 200, y: -150 })
    expect(clampTranslate(3, container, { x: 100, y: 100 })).toEqual({ x: 100, y: 100 })
  })

  it('centers content smaller than the container by forbidding pan at any scale model', () => {
    // The contain-fit frame equals the container, so at 1.5x the bound is strict.
    expect(clampTranslate(1.5, container, { x: 999, y: 0 })).toEqual({ x: 100, y: 0 })
  })

  it('treats NaN offsets as zero', () => {
    expect(clampTranslate(2, container, { x: NaN, y: Infinity })).toEqual({ x: 0, y: 0 })
  })
})

describe('focalTranslate', () => {
  const container = { width: 400, height: 300 }

  it('keeps the content point under the focal fixed while zooming in', () => {
    // Zoom 1x → 2x around the container center keeps the offset at zero.
    const center = { x: 200, y: 150 }
    expect(focalTranslate(container, { x: 0, y: 0 }, center, 1, 2)).toEqual({ x: 0, y: 0 })
  })

  it('anchors an off-center double tap', () => {
    const offset = focalTranslate(container, { x: 0, y: 0 }, { x: 100, y: 75 }, 1, 2)
    // The content point under (100, 75) must stay there after the zoom.
    const contentX = (100 - 200 - offset.x) / 2
    const contentY = (75 - 150 - offset.y) / 2
    expect(contentX).toBeCloseTo(-100)
    expect(contentY).toBeCloseTo(-75)
  })

  it('returns the clamped offset when the scale does not change', () => {
    expect(focalTranslate(container, { x: 0, y: 0 }, { x: 10, y: 10 }, 2, 2)).toEqual({ x: 0, y: 0 })
  })

  it('clamps the result into bounds', () => {
    const offset = focalTranslate(container, { x: 0, y: 0 }, { x: 0, y: 0 }, 1, MAX_ZOOM_SCALE)
    expect(Math.abs(offset.x)).toBeLessThanOrEqual((MAX_ZOOM_SCALE - 1) * 200 + 1e-9)
    expect(Math.abs(offset.y)).toBeLessThanOrEqual((MAX_ZOOM_SCALE - 1) * 150 + 1e-9)
  })
})

describe('resolveRelease', () => {
  const container = { width: 400, height: 300 }

  it('snaps back to 1x below the reset threshold', () => {
    expect(resolveRelease(1.04, container, { x: 30, y: 30 })).toEqual({ scale: 1, offset: { x: 0, y: 0 } })
  })

  it('keeps a deliberate zoom and clamps the pan', () => {
    const release = resolveRelease(2, container, { x: 5_000, y: 5 })
    expect(release.scale).toBe(2)
    expect(release.offset).toEqual({ x: 200, y: 5 })
  })

  it('clamps overshooting scales', () => {
    expect(resolveRelease(99, container, { x: 0, y: 0 }).scale).toBe(MAX_ZOOM_SCALE)
  })
})

describe('doubleTapTarget', () => {
  it('toggles between 1x and the double tap zoom', () => {
    expect(doubleTapTarget(1)).toBe(DOUBLE_TAP_SCALE)
    expect(doubleTapTarget(DOUBLE_TAP_SCALE)).toBe(MIN_ZOOM_SCALE)
    expect(clampScale(50)).toBe(MAX_ZOOM_SCALE)
    expect(clampScale(-5)).toBe(MIN_ZOOM_SCALE)
  })
})
