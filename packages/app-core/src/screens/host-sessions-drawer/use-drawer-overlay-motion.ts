import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject, type RefObject } from 'react'
import { Animated, Easing, PanResponder } from 'react-native'
import { shouldAllowDrawerClose, type StoreGate } from '../../lib/gated-store'
import {
  computeDragProgress,
  computePreGrantDx,
  resolveDrawerSettleDuration,
  resolveSwipeStartX,
  shouldCommitDrawerClose,
  shouldStartSwipeLeftToClose,
} from '../../lib/gesture-swipe-rules'
import { clamp, easingCurve } from '../../ui/motion'
import { useReduceMotion } from '../../ui/use-reduce-motion'
import type { OverlayDrawerMotionController } from './types'

export function useOverlayDrawerMotionController(initialProgress: number): OverlayDrawerMotionController {
  const initial = clamp(initialProgress, 0, 1)
  const progress = useRef(new Animated.Value(initial)).current
  const progressValueRef = useRef(initial)
  const animSeqRef = useRef(0)
  const currentAnimRef = useRef<Animated.CompositeAnimation | null>(null)
  const openTransitionActiveRef = useRef(false)

  useEffect(() => {
    const listenerId = typeof progress.addListener === 'function'
      ? progress.addListener(({ value }) => {
          if (Number.isFinite(value)) progressValueRef.current = clamp(value, 0, 1)
        })
      : undefined
    return () => {
      if (listenerId !== undefined && typeof progress.removeListener === 'function') {
        progress.removeListener(listenerId)
      }
      animSeqRef.current += 1
      currentAnimRef.current?.stop()
      currentAnimRef.current = null
    }
  }, [progress])

  return useMemo<OverlayDrawerMotionController>(() => ({
    progress,
    getProgress: () => progressValueRef.current,
    setProgress: (next: number) => {
      const clamped = clamp(next, 0, 1)
      progressValueRef.current = clamped
      progress.setValue(clamped)
    },
    stopAnimation: () => {
      animSeqRef.current += 1
      currentAnimRef.current?.stop()
      currentAnimRef.current = null
      if (typeof progress.stopAnimation === 'function') {
        progress.stopAnimation(value => {
          if (Number.isFinite(value)) progressValueRef.current = clamp(value, 0, 1)
        })
      }
    },
    animateTo: (toValue, options, onComplete) => {
      const target = clamp(toValue, 0, 1)
      const seq = ++animSeqRef.current
      currentAnimRef.current?.stop()
      currentAnimRef.current = null
      if (options.duration <= 0) {
        progressValueRef.current = target
        progress.setValue(target)
        onComplete?.(true)
        return seq
      }
      const anim = Animated.timing(progress, {
        toValue: target,
        duration: options.duration,
        easing: options.easing,
        useNativeDriver: true,
      })
      currentAnimRef.current = anim
      anim.start(({ finished }) => {
        if (seq !== animSeqRef.current) return
        currentAnimRef.current = null
        if (finished) progressValueRef.current = target
        onComplete?.(finished)
      })
      return seq
    },
    currentAnimSeq: () => animSeqRef.current,
    markOpenTransitionActive: () => {
      openTransitionActiveRef.current = true
    },
    claimOpenTransition: () => {
      if (!openTransitionActiveRef.current) return false
      openTransitionActiveRef.current = false
      return true
    },
    clearOpenTransitionActive: () => {
      openTransitionActiveRef.current = false
    },
  }), [progress])
}

export interface UseDrawerOverlayMotionParams {
  inline: boolean
  open: boolean
  dismissible: boolean
  immediateMount: boolean
  drawerWidth: number
  gate: StoreGate
  onClose: () => void
  onUnlockDismissible?: () => void
  backRef?: MutableRefObject<(() => boolean) | undefined>
  closeRef?: MutableRefObject<((options?: { force?: boolean }) => void) | undefined>
  bodyResetRef: RefObject<(() => void) | undefined>
  bodyBackRef: RefObject<(() => boolean) | undefined>
  dragActiveRef: RefObject<boolean>
  motionController?: OverlayDrawerMotionController
  draggingOpen?: boolean
}

export function useDrawerOverlayMotion({
  inline,
  open,
  dismissible,
  immediateMount,
  drawerWidth,
  gate,
  onClose,
  onUnlockDismissible,
  backRef,
  closeRef,
  bodyResetRef,
  bodyBackRef,
  dragActiveRef,
  motionController,
  draggingOpen = false,
}: UseDrawerOverlayMotionParams) {
  const initialOpen = !inline && open
  const fallbackController = useOverlayDrawerMotionController(initialOpen && immediateMount ? 1 : 0)
  const controller = motionController ?? fallbackController
  const reduceMotion = useReduceMotion()
  const reduceMotionRef = useRef(reduceMotion)
  reduceMotionRef.current = reduceMotion
  const hasSettledOpenRef = useRef(initialOpen && immediateMount)
  const dragStartProgressRef = useRef(1)
  const touchStartXRef = useRef<number | undefined>(undefined)
  const preGrantDxRef = useRef(0)
  const [closing, setClosing] = useState(false)
  const closingRef = useRef(false)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const stableOnClose = useCallback(() => {
    onCloseRef.current()
  }, [])
  const dismissibleRef = useRef(dismissible)
  dismissibleRef.current = dismissible
  const openRef = useRef(open)
  openRef.current = open
  const drawerWidthRef = useRef(drawerWidth)
  drawerWidthRef.current = drawerWidth
  const draggingOpenRef = useRef(draggingOpen)
  draggingOpenRef.current = draggingOpen
  const onUnlockDismissibleRef = useRef(onUnlockDismissible)
  onUnlockDismissibleRef.current = onUnlockDismissible
  const pendingUnlockRef = useRef(false)
  const releaseFreezeRafRef = useRef<number | null>(null)

  const cancelReleaseFreeze = useCallback(() => {
    if (releaseFreezeRafRef.current !== null) {
      cancelAnimationFrame(releaseFreezeRafRef.current)
      releaseFreezeRafRef.current = null
    }
  }, [])

  // Safety net for pre-freeze actions (`onSelect`, `onSelectBot`, workspace
  // auto-open): if the action fails or stays open without closing the drawer,
  // re-activate the store gate on the next frame so the open drawer never
  // remains permanently frozen.
  const releaseFreeze = useCallback(() => {
    cancelReleaseFreeze()
    releaseFreezeRafRef.current = requestAnimationFrame(() => {
      releaseFreezeRafRef.current = null
      if (!inline && openRef.current && !closingRef.current) {
        gate.setActive(true)
      }
    })
  }, [cancelReleaseFreeze, gate, inline])

  useEffect(() => () => {
    cancelReleaseFreeze()
  }, [cancelReleaseFreeze])

  const smoothClose = useCallback((force = false, unlockOnComplete = false, vx = 0) => {
    if (!shouldAllowDrawerClose({
      inline,
      open: openRef.current,
      closing: closingRef.current,
      dismissible: dismissibleRef.current,
      force,
    })) {
      return
    }
    cancelReleaseFreeze()
    closingRef.current = true
    setClosing(true)
    if (unlockOnComplete) pendingUnlockRef.current = true
    controller.clearOpenTransitionActive()
    const duration = resolveDrawerSettleDuration(
      controller.getProgress(),
      0,
      vx,
      drawerWidthRef.current,
      reduceMotionRef.current,
    )
    controller.animateTo(
      0,
      { duration, easing: Easing.bezier(...easingCurve('expand')) },
      finished => {
        if (!finished) controller.setProgress(0)
        hasSettledOpenRef.current = false
        closingRef.current = false
        setClosing(false)
        if (pendingUnlockRef.current) {
          pendingUnlockRef.current = false
          onUnlockDismissibleRef.current?.()
        }
        onCloseRef.current()
      },
    )
  }, [inline, controller, cancelReleaseFreeze])

  const handleBackdropPress = useCallback(() => {
    smoothClose()
  }, [smoothClose])

  const skippedInitialHiddenRef = useRef(!inline && !open)
  useEffect(() => {
    if (inline) {
      skippedInitialHiddenRef.current = false
      return
    }
    if (!open) {
      if (draggingOpenRef.current) {
        skippedInitialHiddenRef.current = false
        return
      }
      if (skippedInitialHiddenRef.current) {
        skippedInitialHiddenRef.current = false
        return
      }
      cancelReleaseFreeze()
      controller.clearOpenTransitionActive()
      controller.stopAnimation()
      closingRef.current = false
      setClosing(false)
      pendingUnlockRef.current = false
      hasSettledOpenRef.current = false
      dragActiveRef.current = false
      touchStartXRef.current = undefined
      preGrantDxRef.current = 0
      controller.setProgress(0)
      bodyResetRef.current?.()
      return
    }
    skippedInitialHiddenRef.current = false
    closingRef.current = false
    setClosing(false)
    if (controller.claimOpenTransition()) {
      hasSettledOpenRef.current = true
      return
    }
    controller.stopAnimation()
    if (immediateMount || hasSettledOpenRef.current) {
      controller.setProgress(1)
      hasSettledOpenRef.current = true
      return
    }
    const from = controller.getProgress()
    const duration = resolveDrawerSettleDuration(
      from,
      1,
      0,
      drawerWidthRef.current,
      reduceMotionRef.current,
    )
    const seq = controller.animateTo(
      1,
      { duration, easing: Easing.bezier(...easingCurve('expand')) },
      finished => {
        if (!finished) controller.setProgress(1)
        hasSettledOpenRef.current = true
      },
    )
    return () => {
      if (controller.currentAnimSeq() === seq) {
        controller.stopAnimation()
      }
    }
  }, [inline, open, immediateMount, controller, cancelReleaseFreeze, bodyResetRef, dragActiveRef])

  useEffect(() => {
    if (closeRef === undefined) return
    if (inline || !open) {
      closeRef.current = undefined
      return
    }
    closeRef.current = options => {
      smoothClose(options?.force ?? false)
    }
    return () => {
      closeRef.current = undefined
    }
  }, [closeRef, inline, open, smoothClose])

  useEffect(() => {
    if (backRef === undefined) return
    if (inline || !open) {
      backRef.current = undefined
      return
    }
    backRef.current = () => {
      if (bodyBackRef.current?.()) return true
      if (!dismissibleRef.current) return false
      smoothClose()
      return true
    }
    return () => {
      backRef.current = undefined
    }
  }, [backRef, bodyBackRef, inline, open, smoothClose])

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onStartShouldSetPanResponderCapture: e => {
          const pageX = e.nativeEvent?.pageX
          touchStartXRef.current = Number.isFinite(pageX) ? pageX : undefined
          preGrantDxRef.current = 0
          return false
        },
        onMoveShouldSetPanResponder: (e, g) => {
          if (touchStartXRef.current === undefined) {
            const inferredStart = resolveSwipeStartX(undefined, e.nativeEvent?.pageX, g.dx)
            if (Number.isFinite(inferredStart)) touchStartXRef.current = inferredStart
          }
          return (
            !inline
            && openRef.current
            && dismissibleRef.current
            && !closingRef.current
            && !dragActiveRef.current
              ? shouldStartSwipeLeftToClose(g)
              : false
          )
        },
        onMoveShouldSetPanResponderCapture: (e, g) => {
          if (touchStartXRef.current === undefined) {
            const inferredStart = resolveSwipeStartX(undefined, e.nativeEvent?.pageX, g.dx)
            if (Number.isFinite(inferredStart)) touchStartXRef.current = inferredStart
          }
          return (
            !inline
            && openRef.current
            && dismissibleRef.current
            && !closingRef.current
            && !dragActiveRef.current
              ? shouldStartSwipeLeftToClose(g)
              : false
          )
        },
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: (e, g) => {
          if (closingRef.current || !openRef.current) return
          controller.clearOpenTransitionActive()
          controller.stopAnimation()
          const grantX = Number.isFinite(g.x0) && g.x0 !== 0 ? g.x0 : e.nativeEvent?.pageX
          const preGrantDx = computePreGrantDx(touchStartXRef.current, grantX, g.dx, 'left')
          preGrantDxRef.current = preGrantDx
          dragStartProgressRef.current = controller.getProgress()
          controller.setProgress(
            computeDragProgress(dragStartProgressRef.current, preGrantDx, drawerWidthRef.current),
          )
        },
        onPanResponderMove: (_e, g) => {
          if (closingRef.current || !openRef.current) return
          controller.setProgress(
            computeDragProgress(
              dragStartProgressRef.current,
              preGrantDxRef.current + g.dx,
              drawerWidthRef.current,
            ),
          )
        },
        onPanResponderRelease: (_e, g) => {
          const totalDx = preGrantDxRef.current + g.dx
          touchStartXRef.current = undefined
          preGrantDxRef.current = 0
          if (closingRef.current || !openRef.current) return
          const finalProgress = computeDragProgress(
            dragStartProgressRef.current,
            totalDx,
            drawerWidthRef.current,
          )
          controller.setProgress(finalProgress)
          if (shouldCommitDrawerClose(finalProgress, g.vx)) {
            smoothClose(false, false, g.vx)
          } else {
            const duration = resolveDrawerSettleDuration(
              finalProgress,
              1,
              g.vx,
              drawerWidthRef.current,
              reduceMotionRef.current,
            )
            controller.animateTo(1, { duration, easing: Easing.bezier(...easingCurve('expand')) })
          }
        },
        onPanResponderTerminate: () => {
          touchStartXRef.current = undefined
          preGrantDxRef.current = 0
          if (closingRef.current || !openRef.current) return
          const current = controller.getProgress()
          const duration = resolveDrawerSettleDuration(
            current,
            1,
            0,
            drawerWidthRef.current,
            reduceMotionRef.current,
          )
          controller.animateTo(1, { duration, easing: Easing.bezier(...easingCurve('expand')) })
        },
      }),
    [inline, controller, smoothClose, dragActiveRef],
  )

  const translateX = useMemo(
    () => controller.progress.interpolate({
      inputRange: [0, 1],
      outputRange: [-drawerWidth, 0],
      extrapolate: 'clamp',
    }),
    [controller.progress, drawerWidth],
  )
  const overlayOpacity = controller.progress
  const hostOpacity = useMemo(
    () => controller.progress.interpolate({
      inputRange: [0, 0.001, 1],
      outputRange: [0, 1, 1],
      extrapolate: 'clamp',
    }),
    [controller.progress],
  )

  return {
    translateX,
    overlayOpacity,
    hostOpacity,
    closing,
    stableOnClose,
    releaseFreeze,
    smoothClose,
    handleBackdropPress,
    drawerTouchProps: panResponder.panHandlers,
  }
}
