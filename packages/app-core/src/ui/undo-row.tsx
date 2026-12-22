import { Text, View } from 'react-native'
import { strings } from '../locales/i18n'
import { Button } from './components'
import { useTheme } from './theme-context'
import { spacing } from './theme'

export function UndoRow({ message, disabled, onUndo }: {
  message: string
  disabled?: boolean
  onUndo: () => void
}) {
  const { colors } = useTheme()
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: spacing.md, backgroundColor: colors.surface }}>
      <Text accessibilityLiveRegion="polite" numberOfLines={2} style={{ flex: 1, color: colors.ink }}>{message}</Text>
      <Button variant="quiet" label={strings.chat.undo} disabled={disabled} onPress={onUndo} />
    </View>
  )
}
