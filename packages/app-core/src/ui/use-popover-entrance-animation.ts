import { useEffect, useMemo, useRef } from 'react'
import { Animated, Easing } from 'react-native'
import type { ModalDismissPhase } from './motion'
import { useReduceMotion } from './use-reduce-motion'

const DEFAULT_POPOVER_ENTRANCE_DURATION_MS = 150
const DEFAULT_POPOVER_ENTRANCE_INITIAL_SCALE = 0.94

export interface UsePopoverEntranceAnimationOptions {
  durationMs?: number
  initialScale?: number
}

/**
 * Runs a reduce-motion-aware fade-scale entrance animation for floating
 * popover menus, snapping immediately when reduced motion is enabled.
 */
export function usePopoverEntranceAnimation(
  visible: boolean,
  phase: ModalDismissPhase,
  options?: UsePopoverEntranceAnimationOptions,
): {
  opacity: Animated.Value
  scale: Animated.AnimatedInterpolation<number>
} {
  const durationMs = options?.durationMs ?? DEFAULT_POPOVER_ENTRANCE_DURATION_MS
  const initialScale = options?.initialScale ?? DEFAULT_POPOVER_ENTRANCE_INITIAL_SCALE
  const reduceMotion = useReduceMotion()
  const opacity = useRef(new Animated.Value(0)).current

  useEffect(() => {
    if (phase !== 'open' || !visible) {
      opacity.stopAnimation()
      opacity.setValue(0)
      return
    }
    if (reduceMotion) {
      opacity.stopAnimation()
      opacity.setValue(1)
      return
    }
    opacity.setValue(0)
    const animation = Animated.timing(opacity, {
      toValue: 1,
      duration: durationMs,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    })
    animation.start()
    return () => animation.stop()
  }, [durationMs, opacity, phase, reduceMotion, visible])

  const scale = useMemo(
    () =>
      opacity.interpolate({
        inputRange: [0, 1],
        outputRange: [initialScale, 1],
      }),
    [initialScale, opacity],
  )

  return { opacity, scale }
}
