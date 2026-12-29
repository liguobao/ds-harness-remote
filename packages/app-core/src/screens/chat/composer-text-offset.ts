import { useEffect, useState, type RefObject } from 'react'
import { findNodeHandle, NativeModules, Platform, useWindowDimensions, type TextInput } from 'react-native'

type Offsets = { cjk: number; latin: number }
type ComposerMetrics = { measure: (tag: number) => Promise<Offsets | null> }

export function useComposerTextOffset(inputRef: RefObject<TextInput | null>, text: string) {
  const { scale, fontScale } = useWindowDimensions()
  const [offsets, setOffsets] = useState<Offsets | null>(null)
  useEffect(() => {
    if (Platform.OS !== 'android') return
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
  }, [inputRef, scale, fontScale])

  if (!offsets || !text) return 0
  // Use stable samples so punctuation and individual keystrokes don't move the
  // baseline. Keep the translated input inside the card's vertical padding.
  const offset = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff]/u.test(text) ? offsets.cjk : offsets.latin
  return Math.max(-8, Math.min(8, offset))
}
