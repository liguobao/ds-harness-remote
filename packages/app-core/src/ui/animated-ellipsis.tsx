import { useEffect, useState } from 'react'
import { Text } from 'react-native'
import { useReduceMotion } from './use-reduce-motion'

export function AnimatedEllipsisLabel({ label }: { label: string }) {
  return <>{label.replace(/…$/u, '')}<AnimatedEllipsis /></>
}

/** Keep timer updates local to the suffix, rather than rerendering its screen. */
export function AnimatedEllipsis() {
  const reduceMotion = useReduceMotion()
  const [visible, setVisible] = useState(1)
  useEffect(() => {
    if (reduceMotion) return
    const timer = setInterval(() => setVisible(count => count % 3 + 1), 400)
    return () => clearInterval(timer)
  }, [reduceMotion])
  return (
    <Text accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {/* Punctuation spaces reserve the missing periods without relying on transparent text spans. */}
      {reduceMotion ? '...' : '.'.repeat(visible).padEnd(3, '\u2008')}
    </Text>
  )
}
