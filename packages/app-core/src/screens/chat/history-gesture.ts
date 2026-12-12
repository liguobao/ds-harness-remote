import type { MutableRefObject } from 'react'

const HISTORY_EDGE_PX = 160

/** Arm on drag start and consume at most once across the drag and its momentum. */
export function reachedHistoryEdge(offset: MutableRefObject<number | null>, y: number): boolean {
  const previous = offset.current
  if (previous === null) return false
  if (y > HISTORY_EDGE_PX || y >= previous) {
    offset.current = y
    return false
  }
  offset.current = null
  return true
}
