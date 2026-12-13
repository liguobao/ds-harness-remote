import { Platform } from 'react-native'
import * as Haptics from 'expo-haptics'
import { invokeNativeHaptic } from './haptics-gate'

/** Trigger a light tactile tap without propagating unsupported-device errors. */
export function triggerLightHaptic(): void {
  invokeNativeHaptic(Platform.OS, () => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light))
}

/** Trigger a subtle selection tick (ideal for toggling disclosure cards and pills). */
export function triggerSelectionHaptic(): void {
  invokeNativeHaptic(Platform.OS, () => Haptics.selectionAsync())
}

