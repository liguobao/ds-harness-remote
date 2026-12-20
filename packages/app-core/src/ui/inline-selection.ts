// Metro resolves the native implementation only in the iOS shell.
import type { ComponentType, ReactNode } from 'react'

export interface InlineSelectionProps {
  children: ReactNode
  groupId: string
  askTitle?: string
  onActiveChange: (event: { nativeEvent: { active: boolean } }) => void
  onAsk: (event: { nativeEvent: { text: string } }) => void
}

export const InlineSelection: ComponentType<InlineSelectionProps> | undefined = undefined
