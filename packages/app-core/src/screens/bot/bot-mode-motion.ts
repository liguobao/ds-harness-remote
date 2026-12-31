import type { Animated } from 'react-native'

export function runBotConversationEnterMotion(
  enterAnim: Pick<Animated.Value, 'setValue' | 'stopAnimation'>,
  startTiming: (onDone: (result: { finished: boolean }) => void) => { stop: () => void },
  selectedId: string | undefined,
  reduceMotion: boolean,
): (() => void) | undefined {
  enterAnim.stopAnimation()
  if (!selectedId || reduceMotion) {
    enterAnim.setValue(1)
    return undefined
  }
  enterAnim.setValue(0)
  let stoppedByCleanup = false
  const anim = startTiming(({ finished }) => {
    if (!finished && !stoppedByCleanup) {
      enterAnim.setValue(1)
    }
  })
  return () => {
    stoppedByCleanup = true
    anim.stop()
    enterAnim.setValue(1)
  }
}
