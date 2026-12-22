export const DONUT_RADIUS = 65
export const DONUT_CIRCUMFERENCE = 2 * Math.PI * DONUT_RADIUS
/** Visible gap (in path units) cut out of each high-contrast donut arc. */
export const HIGH_CONTRAST_DONUT_GAP = 3

export interface DonutArc {
  index: number
  /** Path length from the 12 o'clock start to this arc's boundary. */
  at: number
  /** Full proportional arc length before the high-contrast gap is cut. */
  length: number
  /** Drawn arc length; equals `length` in normal themes and for tiny slices. */
  dashLength: number
  /** Negative dash offset that starts the drawn arc after half the gap. */
  dashOffset: number
}

/**
 * Positions proportional donut arcs around the circle. In high contrast each
 * arc with enough room loses `HIGH_CONTRAST_DONUT_GAP` of visible stroke,
 * split evenly across its two ends, so the remaining slices have a real gap
 * instead of touching. Arc start positions and total proportions are derived
 * from the original (ungapped) lengths.
 */
export function donutArcs(values: readonly number[], magnitude: number, highContrast: boolean): DonutArc[] {
  const total = values.reduce((sum, value) => sum + Math.max(0, value / magnitude), 0)
  let offset = 0
  return values.map((value, index) => {
    const length = total > 0 ? Math.max(0, value / magnitude) / total * DONUT_CIRCUMFERENCE : 0
    const at = offset
    offset += length
    const gap = highContrast && length > HIGH_CONTRAST_DONUT_GAP * 2 ? HIGH_CONTRAST_DONUT_GAP : 0
    return {
      index,
      at,
      length,
      dashLength: Math.max(0, length - gap),
      dashOffset: -(at + gap / 2),
    }
  })
}
