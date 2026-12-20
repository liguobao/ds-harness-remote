import { useCallback, useEffect, useRef, useState } from 'react'
import { Platform } from 'react-native'
import { nextModalDismissPhase, type ModalDismissPhase } from './motion'

export interface UseNativeModalDismissOptions {
  visible: boolean
  fallbackMs: number
  onDismiss?: () => void
  /**
   * Runs synchronously before `onDismiss` exclusively when native iOS dismissal
   * settles (not invoked on Android immediate unmount).
   */
  onNativeDismissSettled?: () => void
}

export interface UseNativeModalDismissResult {
  phase: ModalDismissPhase
  /** True while the Modal should stay mounted (open or waiting for iOS `onDismiss`). */
  mounted: boolean
  /** True when the Modal is visible and interactive. */
  interactive: boolean
  /** Handler to pass to `<Modal onDismiss={...}>`. */
  handleModalDismiss: (() => void) | undefined
}

/**
 * Coordinates the 3-phase native `Modal` dismiss lifecycle (`unmounted`, `open`,
 * `dismissing`) so iOS waits for UIKit `onDismiss` (bounded by `fallbackMs`)
 * before unmounting or reopening, while Android unmounts immediately.
 */
export function useNativeModalDismiss({
  visible,
  fallbackMs,
  onDismiss,
  onNativeDismissSettled,
}: UseNativeModalDismissOptions): UseNativeModalDismissResult {
  const waitForNativeDismiss = Platform.OS === 'ios'
  const [phase, setPhase] = useState<ModalDismissPhase>(() => (visible ? 'open' : 'unmounted'))
  const phaseRef = useRef<ModalDismissPhase>(phase)
  phaseRef.current = phase
  const dismissTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const onDismissRef = useRef(onDismiss)
  onDismissRef.current = onDismiss
  const onNativeDismissSettledRef = useRef(onNativeDismissSettled)
  onNativeDismissSettledRef.current = onNativeDismissSettled

  const settleNativeDismiss = useCallback(() => {
    if (phaseRef.current !== 'dismissing') return
    phaseRef.current = 'unmounted'
    if (dismissTimerRef.current !== undefined) {
      clearTimeout(dismissTimerRef.current)
      dismissTimerRef.current = undefined
    }
    setPhase(current => (current === 'dismissing' ? 'unmounted' : current))
    try {
      onNativeDismissSettledRef.current?.()
    } finally {
      onDismissRef.current?.()
    }
  }, [])

  useEffect(() => {
    const next = nextModalDismissPhase(phase, visible, waitForNativeDismiss)
    if (next === phase) return
    setPhase(next)
    if (phase === 'open' && next === 'unmounted') {
      onDismissRef.current?.()
    }
  }, [visible, phase, waitForNativeDismiss])

  useEffect(() => {
    if (phase !== 'dismissing' || phaseRef.current !== 'dismissing') return
    if (dismissTimerRef.current !== undefined) {
      clearTimeout(dismissTimerRef.current)
    }
    const timer = setTimeout(() => {
      if (dismissTimerRef.current === timer) {
        dismissTimerRef.current = undefined
      }
      settleNativeDismiss()
    }, fallbackMs)
    dismissTimerRef.current = timer
    return () => {
      clearTimeout(timer)
      if (dismissTimerRef.current === timer) {
        dismissTimerRef.current = undefined
      }
    }
  }, [fallbackMs, phase, settleNativeDismiss])

  useEffect(() => () => {
    phaseRef.current = 'unmounted'
    if (dismissTimerRef.current !== undefined) {
      clearTimeout(dismissTimerRef.current)
      dismissTimerRef.current = undefined
    }
  }, [])

  return {
    phase,
    mounted: phase !== 'unmounted' && (visible || waitForNativeDismiss),
    interactive: visible && phase === 'open',
    handleModalDismiss: waitForNativeDismiss ? settleNativeDismiss : onDismiss,
  }
}
