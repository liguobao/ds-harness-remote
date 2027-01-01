import { useEffect, useState, type RefObject } from 'react'
import { useLocales } from 'expo-localization'
import { findNodeHandle, NativeModules, Platform, useWindowDimensions, type TextInput } from 'react-native'

type Offsets = { cjk: number; latin: number }
type ComposerMetrics = { measure: (tag: number) => Promise<Offsets | null> }

export function useComposerTextOffset(inputRef: RefObject<TextInput | null>, text: string, contentHeight: number) {
  const { scale, fontScale } = useWindowDimensions()
  // Android can update the minimum line metrics on a locale change without
  // resizing the input or dispatching another content size event.
  const locales = useLocales()
  const [offsets, setOffsets] = useState<Offsets | null>(null)
  const enabled = Platform.OS === 'android' && text.length > 0
  // The native line can change after mount without changing the field's
  // outer height or the system font scale. Wait for its content size event.
  useEffect(() => {
    if (!enabled || contentHeight <= 0) return
    const metrics = NativeModules?.DshRemoteComposerMetrics as ComposerMetrics | undefined
    const tag = findNodeHandle(inputRef.current)
    if (!metrics || !tag) return
    let active = true
    void metrics.measure(tag).then(value => {
      if (active) setOffsets(value)
    }).catch(() => {
      if (active) setOffsets(null)
    })
    return () => { active = false }
  }, [inputRef, enabled, contentHeight, scale, fontScale, locales])

  if (!offsets || !enabled) return 0
  // Use stable samples so punctuation and individual keystrokes don't move the
  // baseline. Keep the translated input inside the card's vertical padding.
  const offset = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff]/u.test(text) ? offsets.cjk : offsets.latin
  return Math.max(-8, Math.min(8, offset))
}
