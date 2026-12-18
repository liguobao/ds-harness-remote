/**
 * Pure platform-gating helpers for tactile haptics.
 *
 * Kept free of `react-native` and `expo-haptics` imports so gating behavior
 * stays unit-testable in Node.
 */

export function canTriggerHaptics(platformOS: string | undefined): boolean {
  return platformOS === 'ios' || platformOS === 'android'
}

/**
 * Invoke a native haptic trigger only on supported mobile platforms and swallow
 * unsupported-device or test-environment rejections.
 */
export function invokeNativeHaptic(
  platformOS: string | undefined,
  trigger: () => Promise<void>,
  enabled = true,
): boolean {
  if (!enabled || !canTriggerHaptics(platformOS)) return false
  try {
    void trigger().catch(() => undefined)
    return true
  } catch {
    return false
  }
}
