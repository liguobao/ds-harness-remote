import { useEffect, useMemo, useRef, type ReactNode } from 'react'
import { Animated, Easing, PanResponder, Platform, StyleSheet, useWindowDimensions } from 'react-native'
import { NavigationFocusProvider } from '../ui/mention-popover'
import { easingCurve, motionTokens, shouldCommitEdgeSwipeBack, shouldStartEdgeSwipeBack } from '../ui/motion'
import { useTheme } from '../ui/theme-context'
import { useReduceMotion } from '../ui/use-reduce-motion'

export interface RouteLayerProps {
  zIndex: number
  animateEnter: boolean
  active: boolean
  exiting: boolean
  canEdgeBack: boolean
  onEdgeBack?: () => void
  onExitComplete?: () => void
  children: ReactNode
}

export function RouteLayer({
  zIndex,
  animateEnter,
  active,
  exiting,
  canEdgeBack,
  onEdgeBack,
  onExitComplete,
  children,
}: RouteLayerProps) {
  const { colors } = useTheme()
  const reduceMotion = useReduceMotion()
  const { width: windowWidth } = useWindowDimensions()
  const progress = useRef(new Animated.Value(animateEnter ? 0 : 1)).current
  const exitProgress = useRef(new Animated.Value(0)).current
  const swipeX = useRef(new Animated.Value(0)).current
  const enterAnimRef = useRef<Animated.CompositeAnimation | undefined>(undefined)
  const swipeAnimRef = useRef<Animated.CompositeAnimation | undefined>(undefined)
  const swipingOutRef = useRef(false)
  const unmountedRef = useRef(false)
  const onExitCompleteRef = useRef(onExitComplete)
  onExitCompleteRef.current = onExitComplete

  const canEdgeSwipe = Platform.OS === 'ios' && canEdgeBack && active && !exiting
  const gestureRef = useRef({
    canEdgeSwipe,
    reduceMotion,
    windowWidth,
    onEdgeBack,
  })
  gestureRef.current = {
    canEdgeSwipe,
    reduceMotion,
    windowWidth,
    onEdgeBack,
  }

  useEffect(() => {
    unmountedRef.current = false
    return () => {
      unmountedRef.current = true
      enterAnimRef.current?.stop()
      swipeAnimRef.current?.stop()
    }
  }, [])

  const hasEnteredRef = useRef(!animateEnter)

  useEffect(() => {
    if (!animateEnter || exiting || hasEnteredRef.current) return
    progress.setValue(0)
    const animation = Animated.timing(progress, {
      toValue: 1,
      duration: reduceMotion ? motionTokens.duration.reduced : 220,
      easing: Easing.bezier(...easingCurve('expand')),
      useNativeDriver: true,
    })
    enterAnimRef.current = animation
    animation.start(({ finished }) => {
      if (finished) hasEnteredRef.current = true
    })
    return () => {
      animation.stop()
      if (enterAnimRef.current === animation) enterAnimRef.current = undefined
    }
  }, [animateEnter, exiting, progress, reduceMotion])

  useEffect(() => {
    if (!exiting) return
    enterAnimRef.current?.stop()
    swipingOutRef.current = false
    swipeAnimRef.current?.stop()
    exitProgress.setValue(0)
    let cancelled = false
    const animation = Animated.timing(exitProgress, {
      toValue: 1,
      duration: reduceMotion ? motionTokens.duration.reduced : 180,
      easing: Easing.bezier(...easingCurve('retreat')),
      useNativeDriver: true,
    })
    animation.start(() => {
      if (!cancelled) onExitCompleteRef.current?.()
    })
    return () => {
      cancelled = true
      animation.stop()
    }
  }, [exiting, exitProgress, reduceMotion])

  useEffect(() => {
    if (!canEdgeSwipe && !exiting) {
      swipingOutRef.current = false
      swipeAnimRef.current?.stop()
      swipeX.setValue(0)
    }
  }, [canEdgeSwipe, exiting, swipeX])

  const panResponder = useMemo(() => {
    const springBack = () => {
      swipeAnimRef.current?.stop()
      const anim = Animated.spring(swipeX, {
        toValue: 0,
        bounciness: motionTokens.spring.bounciness,
        speed: motionTokens.spring.speed,
        useNativeDriver: true,
      })
      swipeAnimRef.current = anim
      anim.start()
    }
    return PanResponder.create({
      onStartShouldSetPanResponder: () => false,
      onStartShouldSetPanResponderCapture: () => false,
      onMoveShouldSetPanResponder: (_evt, gesture) =>
        gestureRef.current.canEdgeSwipe
        && !swipingOutRef.current
        && shouldStartEdgeSwipeBack(gesture.x0, gesture.dx, gesture.dy),
      onMoveShouldSetPanResponderCapture: (_evt, gesture) =>
        gestureRef.current.canEdgeSwipe
        && !swipingOutRef.current
        && shouldStartEdgeSwipeBack(gesture.x0, gesture.dx, gesture.dy),
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: () => {
        swipeAnimRef.current?.stop()
      },
      onPanResponderMove: (_evt, gesture) => {
        if (!gestureRef.current.canEdgeSwipe || swipingOutRef.current) return
        swipeX.setValue(Math.max(0, gesture.dx))
      },
      onPanResponderRelease: (_evt, gesture) => {
        const { canEdgeSwipe: enabled, reduceMotion: reduced, windowWidth: width, onEdgeBack: goBack } = gestureRef.current
        if (!enabled || swipingOutRef.current) {
          springBack()
          return
        }
        if (shouldCommitEdgeSwipeBack(gesture.dx, gesture.vx, width)) {
          swipingOutRef.current = true
          swipeAnimRef.current?.stop()
          if (reduced || !Number.isFinite(width) || width <= 0) {
            goBack?.()
            return
          }
          const anim = Animated.timing(swipeX, {
            toValue: width,
            duration: 180,
            easing: Easing.bezier(...easingCurve('retreat')),
            useNativeDriver: true,
          })
          swipeAnimRef.current = anim
          anim.start(() => {
            if (!unmountedRef.current && swipingOutRef.current) goBack?.()
          })
          return
        }
        springBack()
      },
      onPanResponderTerminate: () => {
        if (!swipingOutRef.current) springBack()
      },
    })
  }, [swipeX])

  const enterTranslateX = useMemo(
    () => progress.interpolate({ inputRange: [0, 1], outputRange: [animateEnter && !reduceMotion ? 24 : 0, 0] }),
    [animateEnter, progress, reduceMotion],
  )
  const exitTranslateX = useMemo(
    () => exitProgress.interpolate({ inputRange: [0, 1], outputRange: [0, reduceMotion ? 0 : 28] }),
    [exitProgress, reduceMotion],
  )
  const exitOpacity = useMemo(
    () => exitProgress.interpolate({ inputRange: [0, 1], outputRange: [1, 0] }),
    [exitProgress],
  )
  const translateX = useMemo(
    () => Animated.add(Animated.add(enterTranslateX, swipeX), exitTranslateX),
    [enterTranslateX, exitTranslateX, swipeX],
  )

  const interactive = active && !exiting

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
          opacity: exiting ? exitOpacity : 1,
          transform: [{ translateX }],
        },
      ]}
    >
      <NavigationFocusProvider value={interactive}>{children}</NavigationFocusProvider>
    </Animated.View>
  )
}
