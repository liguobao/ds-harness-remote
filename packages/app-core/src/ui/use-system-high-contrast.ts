import { useEffect, useState } from 'react'
import { AccessibilityInfo, Platform } from 'react-native'

export interface SystemHighContrast {
  /** Latest known OS high-contrast value; false until the first query lands. */
  enabled: boolean
  /** False while the first OS query is still pending, so callers can hold the splash gate. */
  resolved: boolean
}

const SYSTEM_HIGH_CONTRAST_RESOLVE_TIMEOUT_MS = 2000

/**
 * System high-contrast signal for the `system` high-contrast preference.
 * Android exposes high text contrast and iOS exposes darker system colors
 * ("Increase Contrast") through RN AccessibilityInfo, each with a live change
 * event. Platforms without a signal stay false (fail-safe to normal theme)
 * and report resolved immediately.
 */
export function useSystemHighContrast(): SystemHighContrast {
  const supported = Platform.OS === 'android' || Platform.OS === 'ios'
  const [state, setState] = useState<SystemHighContrast>(() => ({ enabled: false, resolved: !supported }))

  useEffect(() => {
    if (!supported) return undefined
    let mounted = true
    // A hung native query must never hold the splash gate forever.
    const timeout = setTimeout(() => {
      if (mounted) setState(previous => previous.resolved ? previous : { ...previous, resolved: true })
    }, SYSTEM_HIGH_CONTRAST_RESOLVE_TIMEOUT_MS)
    try {
      const query = Platform.OS === 'android'
        ? () => AccessibilityInfo.isHighTextContrastEnabled()
        : () => AccessibilityInfo.isDarkerSystemColorsEnabled()
      const eventName = Platform.OS === 'android' ? 'highTextContrastChanged' : 'darkerSystemColorsChanged'
      void Promise.resolve()
        .then(query)
        .then(value => {
          if (mounted) setState({ enabled: value, resolved: true })
        })
        .catch(() => {
          if (mounted) setState(previous => ({ enabled: previous.enabled, resolved: true }))
        })
      const subscription = AccessibilityInfo.addEventListener(eventName, value => {
        if (mounted) setState({ enabled: value, resolved: true })
      })
      return () => {
        mounted = false
        clearTimeout(timeout)
        subscription.remove()
      }
    } catch {
      mounted = false
      clearTimeout(timeout)
      setState(previous => ({ enabled: previous.enabled, resolved: true }))
      return undefined
    }
  }, [supported])

  return state
}
