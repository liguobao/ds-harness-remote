import { Platform } from 'react-native'
import { requireNativeView, requireOptionalNativeModule } from 'expo'
import type { InlineSelectionProps } from './inline-selection'

export const InlineSelection = Number.parseInt(String(Platform.Version), 10) >= 17 && requireOptionalNativeModule('DshInlineSelection')
  ? requireNativeView<InlineSelectionProps>('DshInlineSelection')
  : undefined
