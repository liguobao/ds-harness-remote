import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject, type RefObject } from 'react'
import { Animated, PanResponder } from 'react-native'
import * as Haptics from 'expo-haptics'
import { shouldAllowDrawerClose, type StoreGate } from '../../lib/gated-store'
import { clampDrawerTranslate, shouldConfirmSwipeLeftClose, shouldStartSwipeLeftToClose } from '../../lib/gesture-swipe-rules'

export interface UseDrawerOverlayMotionParams {
  inline: boolean
  open: boolean
  dismissible: boolean
  immediateMount: boolean
  drawerWidth: number
  closedTranslateX: number
  gate: StoreGate
  onClose: () => void
  onUnlockDismissible?: () => void
  backRef?: MutableRefObject<(() => boolean) | undefined>
  closeRef?: MutableRefObject<((options?: { withHaptic?: boolean; force?: boolean }) => void) | undefined>
  bodyResetRef: RefObject<(() => void) | undefined>
  bodyBackRef: RefObject<(() => boolean) | undefined>
  dragActiveRef: RefObject<boolean>
}

export function useDrawerOverlayMotion({
  inline,
  open,
  dismissible,
  immediateMount,
  drawerWidth,
  closedTranslateX,
  gate,
  onClose,
  onUnlockDismissible,
  backRef,
  closeRef,
  bodyResetRef,
  bodyBackRef,
  dragActiveRef,
}: UseDrawerOverlayMotionParams) {
  const initialOpen = !inline && open
  const translateX = useRef(new Animated.Value(initialOpen && immediateMount ? 0 : closedTranslateX)).current
  const overlayOpacity = useRef(new Animated.Value(initialOpen && immediateMount ? 1 : 0)).current
  const hasSettledOpenRef = useRef(initialOpen && immediateMount)
  const dragStartX = useRef(0)
  const [closing, setClosing] = useState(false)
  const closingRef = useRef(false)
  const animSeq = useRef(0)
  const currentAnim = useRef<Animated.CompositeAnimation | null>(null)
  const gestureSeq = useRef(0)
  const dragReady = useRef(false)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const stableOnClose = useCallback(() => {
    onCloseRef.current()
  }, [])
  const dismissibleRef = useRef(dismissible)
  dismissibleRef.current = dismissible
  const openRef = useRef(open)
  openRef.current = open
  const closedTranslateXRef = useRef(closedTranslateX)
  closedTranslateXRef.current = closedTranslateX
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
    animSeq.current++
    currentAnim.current?.stop()
    currentAnim.current = null
  }, [cancelReleaseFreeze])

  const smoothClose = useCallback((withHaptic = true, force = false, unlockOnComplete = false) => {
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
    gestureSeq.current++
    dragReady.current = false
    if (withHaptic) void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined)
    const seq = ++animSeq.current
    currentAnim.current?.stop()

    const anim = Animated.parallel([
      Animated.timing(translateX, { toValue: closedTranslateXRef.current, duration: 200, useNativeDriver: true }),
      Animated.timing(overlayOpacity, { toValue: 0, duration: 200, useNativeDriver: true }),
    ])
    currentAnim.current = anim
    anim.start(({ finished }) => {
      if (seq !== animSeq.current) return
      if (!finished) {
        translateX.setValue(closedTranslateXRef.current)
        overlayOpacity.setValue(0)
      }
      currentAnim.current = null
      hasSettledOpenRef.current = false
      closingRef.current = false
      setClosing(false)
      if (pendingUnlockRef.current) {
        pendingUnlockRef.current = false
        onUnlockDismissibleRef.current?.()
      }
      onCloseRef.current()
    })
  }, [inline, translateX, overlayOpacity, cancelReleaseFreeze])

  const handleBackdropPress = useCallback(() => {
    smoothClose(true)
  }, [smoothClose])

  const skippedInitialHiddenRef = useRef(!inline && !open)
  useEffect(() => {
    if (inline) {
      skippedInitialHiddenRef.current = false
      return
    }
    if (!open) {
      if (skippedInitialHiddenRef.current) {
        skippedInitialHiddenRef.current = false
        return
      }
      animSeq.current++
      cancelReleaseFreeze()
      currentAnim.current?.stop()
      currentAnim.current = null
      closingRef.current = false
      setClosing(false)
      pendingUnlockRef.current = false
      hasSettledOpenRef.current = false
      gestureSeq.current++
      dragReady.current = false
      dragActiveRef.current = false
      translateX.setValue(closedTranslateXRef.current)
      overlayOpacity.setValue(0)
      bodyResetRef.current?.()
      return
    }
    skippedInitialHiddenRef.current = false
    const seq = ++animSeq.current
    currentAnim.current?.stop()
    currentAnim.current = null
    closingRef.current = false
    setClosing(false)
    if (immediateMount || hasSettledOpenRef.current) {
      translateX.setValue(0)
      overlayOpacity.setValue(1)
      hasSettledOpenRef.current = true
      return
    }
    translateX.setValue(closedTranslateXRef.current)
    overlayOpacity.setValue(0)
    const anim = Animated.parallel([
      Animated.timing(translateX, { toValue: 0, duration: 220, useNativeDriver: true }),
      Animated.timing(overlayOpacity, { toValue: 1, duration: 220, useNativeDriver: true }),
    ])
    currentAnim.current = anim
    let stoppedByCleanup = false
    anim.start(({ finished }) => {
      if (stoppedByCleanup || seq !== animSeq.current) return
      if (!finished) {
        translateX.setValue(0)
        overlayOpacity.setValue(1)
      }
      currentAnim.current = null
      hasSettledOpenRef.current = true
    })
    return () => {
      stoppedByCleanup = true
      if (currentAnim.current === anim) {
        anim.stop()
        currentAnim.current = null
      }
    }
  }, [inline, open, immediateMount, translateX, overlayOpacity, cancelReleaseFreeze, bodyResetRef, dragActiveRef])

  const prevClosedTranslateXRef = useRef(closedTranslateX)
  useEffect(() => {
    if (prevClosedTranslateXRef.current === closedTranslateX) return
    prevClosedTranslateXRef.current = closedTranslateX
    if (!inline && !openRef.current && !closingRef.current) {
      translateX.setValue(closedTranslateX)
    }
  }, [inline, closedTranslateX, translateX])

  useEffect(() => {
    if (closeRef === undefined) return
    if (inline || !open) {
      closeRef.current = undefined
      return
    }
    closeRef.current = options => {
      smoothClose(options?.withHaptic ?? true, options?.force ?? false)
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
      smoothClose(true)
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
        onStartShouldSetPanResponderCapture: () => false,
        onMoveShouldSetPanResponder: (_e, g) => (!inline && openRef.current && dismissibleRef.current && !closingRef.current && !dragActiveRef.current ? shouldStartSwipeLeftToClose(g) : false),
        onMoveShouldSetPanResponderCapture: (_e, g) => (!inline && openRef.current && dismissibleRef.current && !closingRef.current && !dragActiveRef.current ? shouldStartSwipeLeftToClose(g) : false),
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: () => {
          if (closingRef.current || !openRef.current) return
          animSeq.current++
          currentAnim.current?.stop()
          const seq = ++gestureSeq.current
          dragReady.current = false
          translateX.stopAnimation(value => {
            if (seq !== gestureSeq.current || closingRef.current || !openRef.current) return
            dragStartX.current = value
            dragReady.current = true
          })
        },
        onPanResponderMove: (_e, g) => {
          if (closingRef.current || !openRef.current || !dragReady.current) return
          const next = clampDrawerTranslate(dragStartX.current + g.dx, drawerWidth)
          translateX.setValue(next)
          overlayOpacity.setValue(Math.max(0, 1 + next / drawerWidth))
        },
        onPanResponderRelease: (_e, g) => {
          if (closingRef.current || !openRef.current) return
          if (shouldConfirmSwipeLeftClose({ dx: g.dx, dy: g.dy, x0: g.x0, vx: g.vx })) {
            smoothClose(true)
          } else {
            const seq = ++animSeq.current
            currentAnim.current?.stop()
            const anim = Animated.parallel([
              Animated.spring(translateX, { toValue: 0, bounciness: 0, speed: 18, useNativeDriver: true }),
              Animated.timing(overlayOpacity, { toValue: 1, duration: 160, useNativeDriver: true }),
            ])
            currentAnim.current = anim
            anim.start(({ finished }) => {
              if (!finished || seq !== animSeq.current) return
              currentAnim.current = null
            })
          }
        },
      }),
    [inline, drawerWidth, translateX, overlayOpacity, smoothClose, dragActiveRef],
  )

  const touchSwipeStartRef = useRef<{ x0: number; y0: number; t0: number } | undefined>(undefined)
  const drawerTouchProps = useMemo(() => ({
    ...panResponder.panHandlers,
    onTouchStart: (e: { nativeEvent: { pageX: number; pageY: number } }) => {
      touchSwipeStartRef.current = { x0: e.nativeEvent.pageX, y0: e.nativeEvent.pageY, t0: Date.now() }
    },
    onTouchEnd: (e: { nativeEvent: { pageX: number; pageY: number } }) => {
      const start = touchSwipeStartRef.current
      touchSwipeStartRef.current = undefined
      if (start === undefined || inline || !openRef.current || !dismissibleRef.current || closingRef.current || dragActiveRef.current) return
      const dx = e.nativeEvent.pageX - start.x0
      const dy = e.nativeEvent.pageY - start.y0
      const dt = Math.max(16, Date.now() - start.t0)
      const vx = dx / dt
      if (
        shouldStartSwipeLeftToClose({ dx, dy, x0: start.x0 })
        && shouldConfirmSwipeLeftClose({ dx, dy, x0: start.x0, vx })
      ) {
        smoothClose(true)
      }
    },
  }), [panResponder, inline, smoothClose, dragActiveRef])

  return {
    translateX,
    overlayOpacity,
    closing,
    stableOnClose,
    releaseFreeze,
    smoothClose,
    handleBackdropPress,
    drawerTouchProps,
  }
}
