export type GestureSample = {
  dx: number
  dy: number
  x0: number
  vx?: number
}

/** Right swipe to open drawer starts from the left edge up to 240dp. */
export const SWIPE_OPEN_EDGE_MIN = 0
export const SWIPE_OPEN_EDGE_MAX = 240

/** Distance, direction, progress, and velocity thresholds. */
export const SWIPE_START_MIN_DX = 12
export const SWIPE_DIRECTION_RATIO = 1.4 // |dx| > |dy| * ratio

export const SWIPE_OPEN_PROGRESS_THRESHOLD = 0.35
export const SWIPE_CLOSE_PROGRESS_THRESHOLD = 0.65

export const SWIPE_OPEN_FLICK_VX = 0.45
export const SWIPE_CANCEL_FLICK_VX = 0.35
export const SWIPE_FLICK_MIN_PROGRESS = 0.04

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  if (value <= 0) return 0
  if (value >= 1) return 1
  return value
}

/** Phase 1: Check if gesture should claim responder while swiping right. */
export function shouldStartSwipeRightToOpen(
  g: GestureSample,
  trajectory: boolean,
): boolean {
  if (trajectory) return false
  if (!Number.isFinite(g.x0) || !Number.isFinite(g.dx) || !Number.isFinite(g.dy)) return false
  if (g.x0 < SWIPE_OPEN_EDGE_MIN || g.x0 > SWIPE_OPEN_EDGE_MAX) return false
  if (g.dx < SWIPE_START_MIN_DX) return false
  return g.dx > Math.abs(g.dy) * SWIPE_DIRECTION_RATIO
}

/** Phase 1: Check if gesture should claim responder while swiping left to close drawer. */
export function shouldStartSwipeLeftToClose(g: GestureSample): boolean {
  if (!Number.isFinite(g.dx) || !Number.isFinite(g.dy)) return false
  if (g.dx > -SWIPE_START_MIN_DX) return false
  return Math.abs(g.dx) > Math.abs(g.dy) * SWIPE_DIRECTION_RATIO
}

/** Compute normalized drawer progress in [0, 1] from a drag starting progress and delta. */
export function computeDragProgress(
  startProgress: number,
  dx: number,
  drawerWidth: number,
): number {
  if (!Number.isFinite(dx) || !Number.isFinite(drawerWidth) || drawerWidth <= 0) {
    return clamp01(startProgress)
  }
  return clamp01(startProgress + dx / drawerWidth)
}

/** Phase 2: Check on release if an interactive open drag should commit open. */
export function shouldCommitDrawerOpen(progress: number, vx = 0): boolean {
  if (!Number.isFinite(progress) || progress <= 0) return false
  if (Number.isFinite(vx) && vx <= -SWIPE_CANCEL_FLICK_VX) return false
  if (progress >= SWIPE_OPEN_PROGRESS_THRESHOLD) return true
  if (progress >= SWIPE_FLICK_MIN_PROGRESS && Number.isFinite(vx) && vx >= SWIPE_OPEN_FLICK_VX) {
    return true
  }
  return false
}

/** Phase 2: Check on release if an interactive close drag should commit closed. */
export function shouldCommitDrawerClose(progress: number, vx = 0): boolean {
  if (!Number.isFinite(progress) || progress >= 1) return false
  if (Number.isFinite(vx) && vx >= SWIPE_CANCEL_FLICK_VX) return false
  if (progress <= SWIPE_CLOSE_PROGRESS_THRESHOLD) return true
  if (progress <= 1 - SWIPE_FLICK_MIN_PROGRESS && Number.isFinite(vx) && vx <= -SWIPE_OPEN_FLICK_VX) {
    return true
  }
  return false
}

/** Resolve settle animation duration (ms) proportional to remaining travel and flick velocity. */
export function resolveDrawerSettleDuration(
  fromProgress: number,
  toProgress: number,
  vx = 0,
  drawerWidth = 360,
  reduceMotion = false,
): number {
  if (!Number.isFinite(fromProgress) || !Number.isFinite(toProgress)) {
    return reduceMotion ? 150 : 220
  }
  const distance = Math.abs(toProgress - fromProgress)
  if (distance < 0.001) return 0
  if (reduceMotion) {
    return Math.min(150, Math.max(40, Math.round(distance * 120)))
  }
  const base = Math.round(90 + distance * 150)
  if (Number.isFinite(vx) && Math.abs(vx) > 0.35 && Number.isFinite(drawerWidth) && drawerWidth > 0) {
    const velocityMs = Math.round(((distance * drawerWidth) / Math.abs(vx)) * 1.15)
    return Math.min(base, Math.max(80, velocityMs))
  }
  return base
}

/** Resolve touch start X before PanResponder grant (RN keeps `g.x0 === 0` pre-grant). */
export function resolveSwipeStartX(
  recordedStartX: number | undefined,
  currentPageX: number | undefined,
  dx: number,
): number {
  if (recordedStartX !== undefined && Number.isFinite(recordedStartX)) {
    return recordedStartX
  }
  if (currentPageX !== undefined && Number.isFinite(currentPageX) && Number.isFinite(dx)) {
    return currentPageX - dx
  }
  return Number.NaN
}

/** Preserve pre-grant horizontal travel after RN resets `g.dx = 0` inside `onResponderGrant`. */
export function computePreGrantDx(
  recordedStartX: number | undefined,
  grantX: number | undefined,
  fallbackDx = 0,
  direction: 'right' | 'left' = 'right',
): number {
  const raw = recordedStartX !== undefined
    && Number.isFinite(recordedStartX)
    && grantX !== undefined
    && Number.isFinite(grantX)
    ? grantX - recordedStartX
    : (Number.isFinite(fallbackDx) ? fallbackDx : 0)
  return direction === 'left' ? Math.min(0, raw) : Math.max(0, raw)
}

/** Clamp translation to [-drawerWidth, 0]; positive translation clamps smoothly to 0. */
export function clampDrawerTranslate(value: number, drawerWidth: number): number {
  if (value > 0) return 0
  if (value < -drawerWidth) return -drawerWidth
  return value
}

/**
 * The overlay chat only shares the drawer's slide while that drawer is
 * visible or being dragged. Leaving the native translateX attached after it
 * closes makes Android hit testing miss presses inside the chat pane.
 */
export function shouldTranslateOverlayChat(
  splitNav: boolean,
  sessionsOpen: boolean,
  draggingOpen: boolean,
): boolean {
  return !splitNav && (sessionsOpen || draggingOpen)
}
