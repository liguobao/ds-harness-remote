import { describe, expect, it } from 'vitest'
import {
  HEADER_OVERLAY_GAP,
  HEADER_OVERLAY_MIN_LEFT,
  HEADER_OVERLAY_MIN_RIGHT,
  HEADER_OVERLAY_NARROW_MIN_RIGHT,
  measureHeaderOverlayClearance,
  type HeaderBox,
} from '../src/client/header-clearance.js'

function box(left: number, right: number, top = 10, bottom = 38): HeaderBox {
  return { left, right, top, bottom, width: right - left, height: bottom - top }
}

describe('measureHeaderOverlayClearance', () => {
  it('keeps the caption floor when no titlebar chrome shares the overlay band', () => {
    expect(measureHeaderOverlayClearance({
      viewportWidth: 1280,
      narrow: false,
      overlay: { top: 6, bottom: 46 },
      chrome: [box(1100, 1180, 56, 84)],
    })).toEqual({ left: HEADER_OVERLAY_MIN_LEFT, right: HEADER_OVERLAY_MIN_RIGHT })
  })

  it('moves the strip left of session utilities that sit on the overlay band', () => {
    const utilities = box(1048, 1168)
    const corner = box(1176, 1204)
    const clearance = measureHeaderOverlayClearance({
      viewportWidth: 1220,
      narrow: false,
      overlay: { top: 6, bottom: 46 },
      chrome: [utilities, corner, box(12, 40)],
    })
    expect(clearance.right).toBe(1220 - 1048 + HEADER_OVERLAY_GAP)
    expect(clearance.right).toBeGreaterThan(HEADER_OVERLAY_MIN_RIGHT)
    expect(clearance.left).toBe(HEADER_OVERLAY_MIN_LEFT)
  })

  it('ignores a full-width title row so the strip keeps a visible span', () => {
    const clearance = measureHeaderOverlayClearance({
      viewportWidth: 1280,
      narrow: false,
      overlay: { top: 6, bottom: 46 },
      chrome: [box(280, 1240), box(1048, 1216)],
    })
    expect(clearance.right).toBe(1280 - 1048 + HEADER_OVERLAY_GAP)
    expect(1280 - clearance.left - clearance.right).toBeGreaterThanOrEqual(320)
  })

  it('uses the narrow caption floor when the measured cluster is shorter', () => {
    expect(measureHeaderOverlayClearance({
      viewportWidth: 720,
      narrow: true,
      overlay: { top: 6, bottom: 46 },
      chrome: [box(640, 700)],
    }).right).toBe(HEADER_OVERLAY_NARROW_MIN_RIGHT)
  })
})
