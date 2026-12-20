import { Check, Circle, Square } from 'lucide-react-native'
import { Pressable, Text, View } from 'react-native'
import { useTheme } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { createBotStyles } from './styles'

export function BotChoice({ label, description, checked, multiple = false, disabled = false, onPress }: {
  label: string; description?: string; checked: boolean; multiple?: boolean; disabled?: boolean; onPress: () => void
}) {
  const styles = useThemedStyles(createBotStyles)
  const { colors } = useTheme()
  const Mark = checked ? Check : multiple ? Square : Circle
  return <Pressable accessibilityRole={multiple ? 'checkbox' : 'radio'} accessibilityState={{ checked, disabled }} disabled={disabled} onPress={onPress}
    style={({ pressed }) => [styles.choice, checked && styles.selected, pressed && styles.choicePressed, disabled && styles.footerDisabled]}>
    <Mark size={18} color={checked ? colors.primary : colors.subtle} /><View style={styles.choiceBody}><Text style={styles.body}>{label}</Text>{!!description && <Text style={styles.muted}>{description}</Text>}</View>
  </Pressable>
}
