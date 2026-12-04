/** Pure gesture math for the fullscreen image viewer. No react-native imports so the unit tests stay direct. */

export const MIN_ZOOM_SCALE = 1
export const MAX_ZOOM_SCALE = 8
export const DOUBLE_TAP_SCALE = 2.5
export const DOUBLE_TAP_WINDOW_MS = 300
export const RESET_SCALE_THRESHOLD = 1.05

export interface Offset { x: number; y: number }
export interface Size { width: number; height: number }

/** Screen distance between the first two active touches; 0 when fewer than two or degenerate. */
export function touchDistance(touches: Array<{ pageX: number; pageY: number }>): number {
  if (touches.length < 2) return 0
  const dx = touches[1]!.pageX - touches[0]!.pageX
  const dy = touches[1]!.pageY - touches[0]!.pageY
  const distance = Math.hypot(dx, dy)
  return Number.isFinite(distance) && distance > 0 ? distance : 0
}

export function touchMidpoint(touches: Array<{ pageX: number; pageY: number }>): Offset {
  if (touches.length === 0) return { x: 0, y: 0 }
  let x = 0
  let y = 0
  for (const touch of touches) {
    x += touch.pageX
    y += touch.pageY
  }
  return { x: x / touches.length, y: y / touches.length }
}

/** Pinch scale from the gesture baseline, clamped to the viewer range; guards zero/NaN spans. */
export function pinchScale(startScale: number, startDistance: number, currentDistance: number): number {
  if (!Number.isFinite(startScale) || startScale <= 0) return MIN_ZOOM_SCALE
  if (!Number.isFinite(startDistance) || !Number.isFinite(currentDistance)) return clampScale(startScale)
  if (startDistance <= 0 || currentDistance <= 0) return clampScale(startScale)
  return clampScale(startScale * (currentDistance / startDistance))
}

export function clampScale(scale: number): number {
  if (!Number.isFinite(scale)) return MIN_ZOOM_SCALE
  return Math.min(MAX_ZOOM_SCALE, Math.max(MIN_ZOOM_SCALE, scale))
}

/**
 * Content and container share the same frame (`resizeMode="contain"` fills the
 * smaller axis), so the pan bounds grow with the zoom overflow on both axes.
 * At 1x the offset is always zero.
 */
export function clampTranslate(scale: number, container: Size, offset: Offset): Offset {
  if (scale <= MIN_ZOOM_SCALE || !Number.isFinite(scale)) return { x: 0, y: 0 }
  if (!Number.isFinite(container.width) || !Number.isFinite(container.height)) return { x: 0, y: 0 }
  const maxX = (scale - 1) * container.width / 2
  const maxY = (scale - 1) * container.height / 2
  const clamp = (value: number, max: number) =>
    Number.isFinite(value) ? Math.min(max, Math.max(-max, value)) : 0
  return { x: clamp(offset.x, maxX), y: clamp(offset.y, maxY) }
}

/** Translate that keeps the content point under `focal` fixed while scaling from `fromScale` to `toScale`. */
export function focalTranslate(
  container: Size,
  offset: Offset,
  focal: Offset,
  fromScale: number,
  toScale: number,
): Offset {
  const target = clampScale(toScale)
  if (target === fromScale) return clampTranslate(target, container, offset)
  const cx = container.width / 2
  const cy = container.height / 2
  const contentX = (focal.x - cx - offset.x) / fromScale
  const contentY = (focal.y - cy - offset.y) / fromScale
  return clampTranslate(target, container, {
    x: focal.x - cx - contentX * target,
    y: focal.y - cy - contentY * target,
  })
}

/** Release target: snap back to 1x near rest, otherwise keep the scale and clamp the pan into bounds. */
export function resolveRelease(
  scale: number,
  container: Size,
  offset: Offset,
): { scale: number; offset: Offset } {
  if (scale < RESET_SCALE_THRESHOLD) return { scale: MIN_ZOOM_SCALE, offset: { x: 0, y: 0 } }
  return { scale: clampScale(scale), offset: clampTranslate(scale, container, offset) }
}

/** Double tap toggle target anchored at the tap point. */
export function doubleTapTarget(scale: number): number {
  return scale < DOUBLE_TAP_SCALE ? DOUBLE_TAP_SCALE : MIN_ZOOM_SCALE
}
