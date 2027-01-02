import { useLayoutEffect, useMemo, useRef, type ReactNode } from 'react'
import { Animated, Easing, PanResponder, Platform, StyleSheet, useWindowDimensions } from 'react-native'
import { NavigationFocusProvider } from '../ui/mention-popover'
import { motionTokens, shouldCommitEdgeSwipeBack, shouldStartEdgeSwipeBack } from '../ui/motion'
import { useTheme } from '../ui/theme-context'

export interface RouteLayerProps {
  zIndex: number
  animate: boolean
  active: boolean
  exiting: boolean
  canEdgeBack: boolean
  onEdgeBack?: () => void
  onExitComplete?: () => void
  children: ReactNode
}

export function RouteLayer({
  zIndex,
  animate,
  active,
  exiting,
  canEdgeBack,
  onEdgeBack,
  onExitComplete,
  children,
}: RouteLayerProps) {
  const { colors } = useTheme()
  const { width } = useWindowDimensions()
  // One normalized position for push, pop and interactive back. Reversing a
  // push retargets the native animation without adding a second displacement.
  const position = useRef(new Animated.Value(animate ? 1 : 0)).current
  const entering = useRef(animate)
  const swipingOut = useRef(false)
  const onExitCompleteRef = useRef(onExitComplete)
  onExitCompleteRef.current = onExitComplete

  const interactive = active && !exiting
  const canEdgeSwipe = Platform.OS === 'ios' && canEdgeBack && interactive
  const gestureRef = useRef({ canEdgeSwipe, animate, width, onEdgeBack })
  gestureRef.current = { canEdgeSwipe, animate, width, onEdgeBack }

  useLayoutEffect(() => {
    swipingOut.current = false
    if (!animate) {
      entering.current = false
      position.setValue(0)
      if (exiting) onExitCompleteRef.current?.()
      return
    }
    if (!exiting && !entering.current) return
    const animation = Animated.timing(position, {
      toValue: exiting ? 1 : 0,
      duration: exiting ? motionTokens.route.exit : motionTokens.route.enter,
      easing: Easing.bezier(...motionTokens.route.slide),
      useNativeDriver: true,
    })
    animation.start(({ finished }) => {
      if (!finished) return
      entering.current = false
      if (exiting) onExitCompleteRef.current?.()
    })
    return () => animation.stop()
  }, [animate, exiting, position])

  useLayoutEffect(() => {
    if (!canEdgeSwipe && !exiting && !entering.current) {
      swipingOut.current = false
      position.setValue(0)
    }
    return () => {
      if (canEdgeSwipe && !entering.current) {
        swipingOut.current = false
        position.stopAnimation()
      }
    }
  }, [canEdgeSwipe, exiting, position])

  const panResponder = useMemo(() => {
    const springBack = () => {
      Animated.spring(position, {
        toValue: 0,
        ...motionTokens.spring,
        overshootClamping: true,
        useNativeDriver: true,
      }).start()
    }
    return PanResponder.create({
      onStartShouldSetPanResponder: () => false,
      onStartShouldSetPanResponderCapture: () => false,
      onMoveShouldSetPanResponderCapture: (_evt, gesture) =>
        gestureRef.current.canEdgeSwipe && !entering.current && !swipingOut.current
        && shouldStartEdgeSwipeBack(gesture.x0, gesture.dx, gesture.dy),
      onPanResponderGrant: () => position.stopAnimation(),
      onPanResponderMove: (_evt, gesture) => {
        const current = gestureRef.current
        if (!current.canEdgeSwipe || !current.animate || swipingOut.current || current.width <= 0) return
        position.setValue(Math.max(0, Math.min(1, gesture.dx / current.width)))
      },
      onPanResponderTerminationRequest: () => false,
      onPanResponderRelease: (_evt, gesture) => {
        const current = gestureRef.current
        if (!current.canEdgeSwipe || swipingOut.current) return
        if (!shouldCommitEdgeSwipeBack(gesture.dx, gesture.vx, current.width)) {
          if (current.animate) springBack()
          return
        }
        if (!current.animate) {
          current.onEdgeBack?.()
          return
        }
        swipingOut.current = true
        Animated.timing(position, {
          toValue: 1,
          duration: motionTokens.route.swipeFinish,
          easing: Easing.bezier(...motionTokens.route.settle),
          useNativeDriver: true,
        }).start(({ finished }) => {
          if (finished && swipingOut.current) gestureRef.current.onEdgeBack?.()
        })
      },
      onPanResponderTerminate: () => {
        if (gestureRef.current.canEdgeSwipe && gestureRef.current.animate && !swipingOut.current) springBack()
      },
    })
  }, [position])

  const translateX = useMemo(
    () => position.interpolate({ inputRange: [0, 1], outputRange: [0, width], extrapolate: 'clamp' }),
    [position, width],
  )

  return (
    <Animated.View
      {...(canEdgeSwipe ? panResponder.panHandlers : undefined)}
      pointerEvents={interactive ? 'auto' : 'none'}
      accessibilityElementsHidden={!interactive}
      importantForAccessibility={interactive ? 'auto' : 'no-hide-descendants'}
      style={[
        StyleSheet.absoluteFill,
        {
          backgroundColor: colors.background,
          zIndex,
          transform: [{ translateX }],
        },
      ]}
    >
      <NavigationFocusProvider value={interactive}>{children}</NavigationFocusProvider>
    </Animated.View>
  )
}
