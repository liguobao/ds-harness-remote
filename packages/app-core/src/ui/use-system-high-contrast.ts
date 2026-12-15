import { useEffect, useState } from 'react'
import { AccessibilityInfo, Platform } from 'react-native'

/**
 * System high-contrast signal for the `system` high-contrast preference.
 * Android exposes high text contrast and iOS exposes darker system colors
 * ("Increase Contrast") through RN AccessibilityInfo, each with a live change
 * event. Platforms without a signal stay false (fail-safe to normal theme).
 */
export function useSystemHighContrast(): boolean {
  const [enabled, setEnabled] = useState(false)

  useEffect(() => {
    if (Platform.OS !== 'android' && Platform.OS !== 'ios') return undefined
    let mounted = true
    try {
      const query = Platform.OS === 'android'
        ? () => AccessibilityInfo.isHighTextContrastEnabled()
        : () => AccessibilityInfo.isDarkerSystemColorsEnabled()
      const eventName = Platform.OS === 'android' ? 'highTextContrastChanged' : 'darkerSystemColorsChanged'
      void Promise.resolve()
        .then(query)
        .then(value => {
          if (mounted) setEnabled(value)
        })
        .catch(() => undefined)
      const subscription = AccessibilityInfo.addEventListener(eventName, setEnabled)
      return () => {
        mounted = false
        subscription.remove()
      }
    } catch {
      mounted = false
      return undefined
    }
  }, [])

  return enabled
}
