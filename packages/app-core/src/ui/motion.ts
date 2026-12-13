/**
 * Motion tokens and pure geometry/state helpers.
 *
 * This module intentionally imports nothing from `react-native` so the shared
 * decisions (durations, reduced-motion fallback, sheet phase machine, anchor
 * geometry) stay unit-testable in Node. The React Native wrappers
 * (`ui/sheet.tsx`, `ui/use-reduce-motion.ts`) consume these values.
 */

export type MotionKind = 'sheet' | 'fullscreen' | 'indicator' | 'micro'

/** Window-space rectangle, as returned by `measureInWindow`. */
export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

/**
 * `opening`/`closing` are in flight, `dismissing` waits for the native iOS
 * Modal view controller to finish dismissing before unmounting, and
 * `open`/`unmounted` are settled. A visible change retargets from the current
 * phase instead of restarting from zero.
 */
export type SheetPhase = 'unmounted' | 'opening' | 'open' | 'closing' | 'dismissing'

/** Phone defaults from the design brief; desktop uses two thirds of these. */
export const motionTokens = {
  duration: {
    micro: 160,
    sheet: 380,
    // Exits read best fast: the scrim and card leave well before the eye has
    // settled on where they were (Material: exits are quicker than entrances).
    sheetExit: 120,
    fullscreen: 480,
    indicator: 420,
    stagger: 25,
    reduced: 150,
  },
  /** Cubic-bezier control points: fast start, long tail. */
  easing: {
    expand: [0.32, 0.72, 0, 1],
    // Accelerated ease-in: the card drops away immediately instead of
    // hovering through a symmetric middle.
    retreat: [0.3, 0, 0.8, 0.15],
  },
  spring: { bounciness: 0, speed: 14 },
} as const

export type EasingCurve = readonly [number, number, number, number]

/** Named cubic-bezier control points, ready to spread into `Easing.bezier`. */
export function easingCurve(name: 'expand' | 'retreat'): EasingCurve {
  return motionTokens.easing[name]
}

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, value))
}

function isRect(value: Rect): boolean {
  return [value.x, value.y, value.width, value.height].every(Number.isFinite)
}

/**
 * Reduced motion keeps the state change but removes travel and scale, and caps
 * every duration at 150ms.
 */
export function resolveMotion(kind: MotionKind, reduceMotion: boolean): {
  duration: number
  translate: number
  scale: number
} {
  if (reduceMotion) {
    return { duration: motionTokens.duration.reduced, translate: 0, scale: 1 }
  }
  switch (kind) {
    case 'sheet': return { duration: motionTokens.duration.sheet, translate: 24, scale: 1 }
    case 'fullscreen': return { duration: motionTokens.duration.fullscreen, translate: 24, scale: 1 }
    case 'indicator': return { duration: motionTokens.duration.indicator, translate: 0, scale: 1 }
    case 'micro': return { duration: motionTokens.duration.micro, translate: 6, scale: 1 }
  }
}

/** Enter is slower than exit so dismissal feels immediate. */
export function sheetPhaseDuration(phase: SheetPhase, reduceMotion: boolean): number {
  const normal = phase === 'opening' ? motionTokens.duration.sheet : motionTokens.duration.sheetExit
  return reduceMotion ? Math.min(normal, motionTokens.duration.reduced) : normal
}

/**
 * Pure phase transition. Closing is never skipped unless another sheet
 * supersedes it during a direct handoff; showing again while closing
 * re-enters `opening` so the animation continues from its current frame.
 * When `waitForNativeDismiss` is true (iOS), a visible transition during
 * `dismissing` stays in `dismissing` until the native Modal finishes closing.
 */
export function nextSheetPhase(
  phase: SheetPhase,
  visible: boolean,
  superseded = false,
  waitForNativeDismiss = false,
): SheetPhase {
  if (visible) {
    return phase === 'unmounted' || phase === 'closing' ? 'opening' : phase
  }
  if (phase === 'unmounted') return 'unmounted'
  if (phase === 'dismissing') return 'dismissing'
  if (superseded) return waitForNativeDismiss ? 'dismissing' : 'unmounted'
  return 'closing'
}

/**
 * Settle the end of the JS closing animation into either `dismissing` (to flip
 * `Modal.visible` to `false` on iOS so `onDismiss` fires) or `unmounted`.
 */
export function finishSheetExit(phase: SheetPhase, waitForNativeDismiss = false): SheetPhase {
  if (phase !== 'closing') return phase
  return waitForNativeDismiss ? 'dismissing' : 'unmounted'
}

/**
 * Three-phase lifecycle for native `Modal`-backed popovers and context menus:
 * `open` while presented, `dismissing` while waiting for iOS UIKit `onDismiss`
 * before unmounting, and `unmounted` when settled.
 */
export type ModalDismissPhase = 'unmounted' | 'open' | 'dismissing'

/**
 * Pure phase transition for `useNativeModalDismiss`. While `dismissing` on iOS,
 * a re-open request stays in `dismissing` until the native dismissal settles
 * through `unmounted` so UIKit never receives a concurrent present.
 */
export function nextModalDismissPhase(
  phase: ModalDismissPhase,
  visible: boolean,
  waitForNativeDismiss = false,
): ModalDismissPhase {
  if (visible) {
    if (phase === 'dismissing') return 'dismissing'
    return 'open'
  }
  if (phase === 'open') {
    return waitForNativeDismiss ? 'dismissing' : 'unmounted'
  }
  return phase
}

/**
 * Vertical travel for a sheet that grows out of its trigger. Bottom-half
 * triggers rise from below; top-half triggers drop in from above so a menu
 * under a toolbar does not slide up from off screen.
 */
export function anchorRise(anchor: Rect | undefined, windowHeight: number): number {
  const fallback = 24
  if (anchor === undefined || !isRect(anchor)) return fallback
  if (!Number.isFinite(windowHeight) || windowHeight <= 0) return fallback
  const center = anchor.y + anchor.height / 2
  return center < windowHeight / 2 ? -16 : fallback
}

/**
 * Claims an iOS left-edge swipe-back gesture only when the touch starts within
 * the left edge strip and moves decisively rightward rather than vertically.
 */
export function shouldStartEdgeSwipeBack(
  startX: number,
  dx: number,
  dy: number,
  edgeWidth = 28,
): boolean {
  if (
    !Number.isFinite(startX)
    || !Number.isFinite(dx)
    || !Number.isFinite(dy)
    || !Number.isFinite(edgeWidth)
    || edgeWidth <= 0
  ) {
    return false
  }
  return startX >= 0 && startX <= edgeWidth && dx > 10 && Math.abs(dx) > Math.abs(dy) * 1.5
}

/**
 * Commits an in-progress edge swipe-back once drag distance clears the screen
 * fraction threshold or a short drag carries sufficient rightward velocity.
 */
export function shouldCommitEdgeSwipeBack(
  dx: number,
  vx: number,
  screenWidth: number,
): boolean {
  if (
    !Number.isFinite(dx)
    || !Number.isFinite(vx)
    || !Number.isFinite(screenWidth)
    || screenWidth <= 0
  ) {
    return false
  }
  return dx > Math.max(72, screenWidth * 0.28) || (dx > 24 && vx > 0.55)
}

export type ToolLifecycleState = 'pending' | 'running' | 'finished' | 'failed'

/**
 * Unified 5-phase task-lifecycle motion tokens shared by ChatActivityGroup,
 * ToolRow, and ReasoningDisclosure:
 * 1. `entrance` — live step/group arrival (skipped on historical mounts)
 * 2. `execution` — calm continuous momentum (progress rail + tool micro-motion)
 * 3. `statusMorph` — critically damped state-transition settle
 * 4. `completion` — one-shot completion confirmation sweep + subtle halo
 * 5. `disclosure` & `press` — coordinated expand/collapse and tactile press
 *
 * Kept pure (no `react-native` import) so reduced-motion & phase contracts stay
 * unit-testable in Node.
 */
export const toolMotionTokens = {
  curves: {
    enter: [0.22, 1, 0.36, 1] as const,
    exit: [0.4, 0, 1, 1] as const,
    standard: [0.25, 0.1, 0.25, 1] as const,
  },
  entrance: {
    duration: 220,
    translateY: 6,
    fromScale: 0.985,
  },
  disclosure: {
    duration: 200,
    exitDuration: 130,
    translateY: -4,
    exitTranslateY: -3,
    spring: { bounciness: 0, speed: 22 },
  },
  press: {
    pressedScale: 0.99,
    pressedOpacity: 0.88,
    reducedPressedOpacity: 0.78,
    spring: { bounciness: 0, speed: 30 },
  },
  orbital: {
    duration: 1050,
  },
  progressRail: {
    sweepDuration: 1350,
    completeDuration: 240,
    holdDuration: 180,
    fadeDuration: 280,
  },
  labelPulse: {
    duration: 1100,
    minOpacity: 0.62,
  },
  pendingPulse: {
    duration: 1200,
    minOpacity: 0.48,
  },
  statusMorph: {
    fromScale: 0.84,
    fromOpacity: 0.35,
    duration: 200,
    spring: { bounciness: 0, speed: 24 },
  },
  completion: {
    haloDuration: 380,
    haloFromScale: 0.82,
    haloToScale: 1.45,
    haloPeakOpacity: 0.42,
  },
} as const

export interface ToolEntranceMotionConfig {
  animated: boolean
  duration: number
  translateY: number
  fromScale: number
}

export function resolveToolEntranceMotion(reduceMotion: boolean): ToolEntranceMotionConfig {
  if (reduceMotion) {
    return {
      animated: false,
      duration: 0,
      translateY: 0,
      fromScale: 1,
    }
  }
  return {
    animated: true,
    duration: toolMotionTokens.entrance.duration,
    translateY: toolMotionTokens.entrance.translateY,
    fromScale: toolMotionTokens.entrance.fromScale,
  }
}

/**
 * Only animate entrance for live/active items entering the stream; historical
 * or already-settled transcript items mount statically to avoid scroll flicker.
 */
export function shouldAnimateToolEntrance(
  state: ToolLifecycleState,
  reduceMotion: boolean,
): boolean {
  if (reduceMotion) return false
  return state === 'running' || state === 'pending'
}

export interface ToolDisclosureMotionConfig {
  animated: boolean
  duration: number
  exitDuration: number
  translateY: number
  exitTranslateY: number
  spring: { readonly bounciness: number; readonly speed: number }
}

export function resolveToolDisclosureMotion(reduceMotion: boolean): ToolDisclosureMotionConfig {
  if (reduceMotion) {
    return {
      animated: false,
      duration: 0,
      exitDuration: 0,
      translateY: 0,
      exitTranslateY: 0,
      spring: toolMotionTokens.disclosure.spring,
    }
  }
  return {
    animated: true,
    duration: toolMotionTokens.disclosure.duration,
    exitDuration: toolMotionTokens.disclosure.exitDuration,
    translateY: toolMotionTokens.disclosure.translateY,
    exitTranslateY: toolMotionTokens.disclosure.exitTranslateY,
    spring: toolMotionTokens.disclosure.spring,
  }
}

export interface ToolPressMotionConfig {
  animated: boolean
  pressedScale: number
  pressedOpacity: number
  spring: { readonly bounciness: number; readonly speed: number }
}

export function resolveToolPressMotion(reduceMotion: boolean): ToolPressMotionConfig {
  if (reduceMotion) {
    return {
      animated: false,
      pressedScale: 1,
      pressedOpacity: toolMotionTokens.press.reducedPressedOpacity,
      spring: toolMotionTokens.press.spring,
    }
  }
  return {
    animated: true,
    pressedScale: toolMotionTokens.press.pressedScale,
    pressedOpacity: toolMotionTokens.press.pressedOpacity,
    spring: toolMotionTokens.press.spring,
  }
}

export interface ToolLiveEffectConfig {
  spinIcon: boolean
  progressRail: boolean
  pendingPulse: boolean
  labelPulse: boolean
  morphOnSettle: boolean
}

/**
 * Coordinates continuous lifecycle effects by state and reduced-motion preference:
 * - `running`: active tool micro-motion, progress rail, and subtle label cadence
 * - `pending`: calm waiting-for-user amber pulse only (no spinner/progress sweep)
 * - `finished` / `failed`: zero continuous motion; allows one-shot settle morph
 */
export function resolveToolLiveEffect(
  state: ToolLifecycleState,
  reduceMotion: boolean,
): ToolLiveEffectConfig {
  if (reduceMotion) {
    return {
      spinIcon: false,
      progressRail: false,
      pendingPulse: false,
      labelPulse: false,
      morphOnSettle: false,
    }
  }
  if (state === 'running') {
    return {
      spinIcon: true,
      progressRail: true,
      pendingPulse: false,
      labelPulse: true,
      morphOnSettle: false,
    }
  }
  if (state === 'pending') {
    return {
      spinIcon: false,
      progressRail: false,
      pendingPulse: true,
      labelPulse: false,
      morphOnSettle: false,
    }
  }
  return {
    spinIcon: false,
    progressRail: false,
    pendingPulse: false,
    labelPulse: false,
    morphOnSettle: true,
  }
}

/**
 * Only animate a status-glyph morph on genuine live lifecycle transitions
 * (`running -> finished | failed`, `pending -> running | finished | failed`),
 * avoiding pop-in noise on initial mount or historical transcript renders.
 */
export function shouldAnimateStatusTransition(
  prevState: ToolLifecycleState | undefined,
  nextState: ToolLifecycleState,
  reduceMotion: boolean,
): boolean {
  if (reduceMotion || prevState === undefined || prevState === nextState) return false
  if (prevState === 'running') {
    return nextState === 'finished' || nextState === 'failed' || nextState === 'pending'
  }
  if (prevState === 'pending') {
    return nextState === 'running' || nextState === 'finished' || nextState === 'failed'
  }
  return false
}

export type ProgressRailSettlingOutcome = 'finished' | 'failed' | null

export interface ProgressRailSettleAction {
  kind: 'start' | 'clear'
  outcome: ProgressRailSettlingOutcome
  fromScale: number
}

/**
 * Resolves the `ToolProgressRail` settle effect on `state` / `reduceMotion` changes.
 * Keeping `ratio` outside the effect dependency array avoids cancelling an active
 * settle sweep when late tools join the group, while non-transition reruns (e.g.
 * enabling `reduceMotion` mid-settle) always clear stale `settlingOutcome` state.
 */
export function resolveProgressRailSettleAction(params: {
  prevState: ToolLifecycleState | undefined
  nextState: ToolLifecycleState
  reduceMotion: boolean
  ratio?: number
}): ProgressRailSettleAction {
  const { prevState, nextState, reduceMotion, ratio } = params
  if (
    shouldAnimateStatusTransition(prevState, nextState, reduceMotion)
    && (nextState === 'finished' || nextState === 'failed')
  ) {
    return {
      kind: 'start',
      outcome: nextState,
      fromScale: ratio !== undefined && ratio > 0.1 ? Math.min(0.92, ratio) : 0.35,
    }
  }
  return {
    kind: 'clear',
    outcome: null,
    fromScale: 0,
  }
}

