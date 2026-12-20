export type Feedback = 'selection' | 'light' | 'medium' | 'success' | 'error'

// The app entry point connects the native adapter to the live preference.
// Actions can run without React Native (including before initialization).
let trigger: (kind: Feedback) => void = () => {}

export function bindHaptics(play: (kind: Feedback) => void): void {
  trigger = play
}

export const triggerSelectionHaptic = () => trigger('selection')
export const triggerLightHaptic = () => trigger('light')
export const triggerMediumHaptic = () => trigger('medium')
export const triggerResultHaptic = (result: 'success' | 'error') => trigger(result)
