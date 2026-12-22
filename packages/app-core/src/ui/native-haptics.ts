import { AppState, Platform } from 'react-native'
import * as Haptics from 'expo-haptics'
import { invokeNativeHaptic } from './haptics-gate'
import type { Feedback } from './haptics'

export function playNativeHaptic(kind: Feedback, enabled: boolean): void {
  invokeNativeHaptic(Platform.OS, async () => {
    if (AppState.currentState !== 'active') return
    if (Platform.OS === 'android') {
      // View.performHapticFeedback respects system settings. Never fall back to Vibrator.
      const android = Haptics.AndroidHaptics
      return Haptics.performAndroidHapticsAsync({
        selection: android.Clock_Tick,
        light: android.Context_Click,
        medium: android.Long_Press,
        success: android.Confirm,
        error: android.Reject,
      }[kind])
    }
    switch (kind) {
      case 'selection': return Haptics.selectionAsync()
      case 'light': return Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
      case 'medium': return Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium)
      case 'success': return Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
      case 'error': return Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)
    }
  }, enabled)
}
