import { useEffect, useMemo, useRef } from 'react'
import { Animated, PanResponder, View } from 'react-native'
import {
  clampTranslate,
  DOUBLE_TAP_WINDOW_MS,
  doubleTapTarget,
  focalTranslate,
  pinchScale,
  resolveRelease,
  touchDistance,
  touchMidpoint,
  type Offset,
  type Size,
} from './zoom-transform'

const TAP_MAX_DURATION_MS = 500
const TAP_MAX_TRAVEL = 10
const DOUBLE_TAP_MAX_TRAVEL = 40

interface TouchPoint { pageX: number; pageY: number }

interface GestureRefs {
  size: Size
  origin: Offset
  scale: number
  offset: Offset
  startScale: number
  startDistance: number
  lastTranslateMid: Offset
  activeCount: number
  moved: boolean
  pressAt: number
  pressStart: Offset
  longPressTimer: ReturnType<typeof setTimeout> | undefined
  lastTapAt: number
  lastTapPoint: Offset
}

/**
 * Fullscreen zoom container: pinch to 1–8x, pan while zoomed, double tap to
 * toggle 2.5x, and long press (only at 1x with a single still finger) delegates
 * to `onLongPress` so a pinch can never accidentally trigger a save. All scale
 * math lives in `zoom-transform.ts` and is unit tested there.
 */
export function PinchZoomView({
  disabled = false,
  longPressMs = 450,
  onLongPress,
  children,
}: {
  disabled?: boolean
  longPressMs?: number
  onLongPress?: () => void
  children?: React.ReactNode
}) {
  const scaleValue = useRef<Animated.Value | undefined>(undefined)
  const translateXValue = useRef<Animated.Value | undefined>(undefined)
  const translateYValue = useRef<Animated.Value | undefined>(undefined)
  const gesture = useRef<GestureRefs>({
    size: { width: 0, height: 0 },
    origin: { x: 0, y: 0 },
    scale: 1,
    offset: { x: 0, y: 0 },
    startScale: 1,
    startDistance: 0,
    lastTranslateMid: { x: 0, y: 0 },
    activeCount: 0,
    moved: false,
    pressAt: 0,
    pressStart: { x: 0, y: 0 },
    longPressTimer: undefined,
    lastTapAt: 0,
    lastTapPoint: { x: 0, y: 0 },
  })

  if (scaleValue.current === undefined) scaleValue.current = new Animated.Value(1)
  if (translateXValue.current === undefined) translateXValue.current = new Animated.Value(0)
  if (translateYValue.current === undefined) translateYValue.current = new Animated.Value(0)

  const clearLongPress = () => {
    const state = gesture.current
    if (state.longPressTimer !== undefined) {
      clearTimeout(state.longPressTimer)
      state.longPressTimer = undefined
    }
  }

  useEffect(() => () => clearLongPress(), [])

  const animateTo = (scale: number, offset: Offset) => {
    const state = gesture.current
    state.scale = scale
    state.offset = offset
    Animated.parallel([
      Animated.spring(scaleValue.current!, { toValue: scale, speed: 24, bounciness: 5, useNativeDriver: false }),
      Animated.spring(translateXValue.current!, { toValue: offset.x, speed: 24, bounciness: 5, useNativeDriver: false }),
      Animated.spring(translateYValue.current!, { toValue: offset.y, speed: 24, bounciness: 5, useNativeDriver: false }),
    ]).start()
  }

  const relativeFocal = (mid: Offset): Offset => ({
    x: mid.x - gesture.current.origin.x,
    y: mid.y - gesture.current.origin.y,
  })

  const panResponder = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => !disabled,
    onStartShouldSetPanResponderCapture: () => false,
    onMoveShouldSetPanResponder: () => !disabled,
    onMoveShouldSetPanResponderCapture: () => false,
    onPanResponderTerminationRequest: () => false,
    onPanResponderGrant: event => {
      const state = gesture.current
      const touches = event.nativeEvent.touches as TouchPoint[]
      const single = touches.length === 1
      state.moved = false
      state.pressAt = Date.now()
      state.pressStart = single ? { x: touches[0]!.pageX, y: touches[0]!.pageY } : { x: 0, y: 0 }
      state.activeCount = touches.length
      state.startScale = state.scale
      state.startDistance = touchDistance(touches)
      const mid = touchMidpoint(touches)
      state.lastTranslateMid = { x: mid.x, y: mid.y }
      // Long press only at rest zoom with one still finger; any extra finger or
      // movement cancels it, so pinching never fires a save.
      if (single && !disabled && onLongPress !== undefined && state.scale <= 1) {
        clearLongPress()
        state.longPressTimer = setTimeout(() => {
          state.longPressTimer = undefined
          if (!state.moved && state.activeCount === 1 && state.scale <= 1) {
            // Treat the press as consumed so the following release cannot run
            // the tap/double-tap branch while a save is in progress.
            state.moved = true
            onLongPress()
          }
        }, longPressMs)
      }
    },
    onPanResponderMove: (event, gestureState) => {
      const state = gesture.current
      const touches = event.nativeEvent.touches as TouchPoint[]
      const count = gestureState.numberActiveTouches
      if (touches.length < count) return
      const mid = touchMidpoint(touches)
      const travel = Math.hypot(
        mid.x - state.pressStart.x,
        mid.y - state.pressStart.y,
      )
      if (travel > TAP_MAX_TRAVEL) {
        state.moved = true
        clearLongPress()
      }
      if (count !== state.activeCount || (count >= 2 && state.startDistance === 0)) {
        // Finger count changed mid-gesture: rebuild the pinch baseline because
        // PanResponder does not reset it for us.
        state.activeCount = count
        state.startScale = state.scale
        state.startDistance = touchDistance(touches)
        state.lastTranslateMid = mid
        return
      }
      if (count >= 2) {
        clearLongPress()
        state.moved = true
        const scale = pinchScale(state.startScale, state.startDistance, touchDistance(touches))
        const offset = focalTranslate(state.size, state.offset, relativeFocal(mid), state.scale, scale)
        state.scale = scale
        state.offset = offset
        scaleValue.current!.setValue(scale)
        translateXValue.current!.setValue(offset.x)
        translateYValue.current!.setValue(offset.y)
      } else if (state.scale > 1) {
        state.moved = true
        const offset = clampTranslate(state.scale, state.size, {
          x: state.offset.x + (mid.x - state.lastTranslateMid.x),
          y: state.offset.y + (mid.y - state.lastTranslateMid.y),
        })
        state.offset = offset
        translateXValue.current!.setValue(offset.x)
        translateYValue.current!.setValue(offset.y)
      }
      state.lastTranslateMid = mid
    },
    onPanResponderRelease: (_event, gestureState) => {
      const state = gesture.current
      clearLongPress()
      const touches = _event.nativeEvent.touches as TouchPoint[]
      const duration = Date.now() - state.pressAt
      const travel = Math.hypot(
        (touches[0]?.pageX ?? gestureState.x0) - state.pressStart.x,
        (touches[0]?.pageY ?? gestureState.y0) - state.pressStart.y,
      )
      if (!state.moved && duration < TAP_MAX_DURATION_MS && travel <= TAP_MAX_TRAVEL && state.activeCount === 1) {
        const point = relativeFocal({ x: gestureState.x0, y: gestureState.y0 })
        const isDoubleTap = state.lastTapAt !== 0
          && Date.now() - state.lastTapAt < DOUBLE_TAP_WINDOW_MS
          && Math.hypot(point.x - state.lastTapPoint.x, point.y - state.lastTapPoint.y) <= DOUBLE_TAP_MAX_TRAVEL
        state.lastTapAt = isDoubleTap ? 0 : Date.now()
        state.lastTapPoint = point
        if (isDoubleTap) {
          const target = doubleTapTarget(state.scale)
          if (target === 1) {
            animateTo(1, { x: 0, y: 0 })
          } else {
            const offset = focalTranslate(state.size, state.offset, point, state.scale, target)
            animateTo(target, offset)
          }
        }
      } else {
        const release = resolveRelease(state.scale, state.size, state.offset)
        animateTo(release.scale, release.offset)
      }
    },
    onPanResponderTerminate: () => {
      const state = gesture.current
      clearLongPress()
      state.activeCount = 0
      state.startDistance = 0
      state.lastTapAt = 0
      state.pressAt = 0
      // The system took the gesture away mid-flight: settle to the nearest
      // legal zoom so the view never freezes at an arbitrary transform.
      const release = resolveRelease(state.scale, state.size, state.offset)
      animateTo(release.scale, release.offset)
    },
  }), [disabled, longPressMs, onLongPress])

  return <View
    style={{ flex: 1, overflow: 'hidden' }}
    {...panResponder.panHandlers}
    onLayout={event => {
      const state = gesture.current
      state.size = { width: event.nativeEvent.layout.width, height: event.nativeEvent.layout.height }
      event.currentTarget.measureInWindow((x, y) => {
        gesture.current.origin = { x, y }
      })
    }}
  >
    <Animated.View style={{ flex: 1, transform: [
      { translateX: translateXValue.current! },
      { translateY: translateYValue.current! },
      { scale: scaleValue.current! },
    ] }}>
      {children}
    </Animated.View>
  </View>
}
