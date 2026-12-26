import { useEffect, useRef, type RefObject } from 'react'
import { BackHandler, Keyboard, type TextInput } from 'react-native'
import { isAndroidModalVisible } from '../../ui/android-modal-back'

type BackPanel = { open: boolean; close: () => void }

/** Ordered panels keep the existing back priority; the listener always reads current state. */
export function useChatBackHandler(
  input: RefObject<TextInput | null>,
  onBack: () => boolean | void,
  panels: BackPanel[],
  active = true,
  beforePanels?: () => boolean,
) {
  const latest = useRef({ onBack, panels, active, beforePanels })
  latest.current = { onBack, panels, active, beforePanels }
  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (!latest.current.active) return false
      // An Android modal owns back while it is visible. Some ROMs deliver the
      // predictive-back gesture straight to this handler even with a Dialog
      // showing; consuming here (without popping) keeps the modal alive and
      // lets the modal's own handler/trap perform the close.
      if (isAndroidModalVisible()) return true
      if (latest.current.beforePanels?.() === true) return true
      const panel = latest.current.panels.find(panel => panel.open)
      if (panel !== undefined) {
        panel.close()
        return true
      }
      // Focus is authoritative: Android may drop keyboard visibility events.
      if (input.current?.isFocused() === true) {
        Keyboard.dismiss()
        return true
      }
      Keyboard.dismiss()
      return latest.current.onBack() !== false
    })
    return () => subscription.remove()
  }, [input])
}
