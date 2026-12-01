import type { ReactNode } from 'react'
import { ScrollView, StyleSheet, Text, View } from 'react-native'
import { X } from 'lucide-react-native'
import { strings } from '../locales/i18n'
import { IconButton } from './components'
import { SheetModal } from './sheet'
import { spacing, uiType, type ThemeColors } from './theme'
import { useThemedStyles } from './use-themed-styles'

/** Short editing tasks share keyboard avoidance, scrollable actions and modal dismissal. */
export function FormDialog({ visible, title, onClose, busy = false, onClosed, children }: {
  visible: boolean
  title: string
  onClose: () => void
  busy?: boolean
  onClosed?: () => void
  children: ReactNode
}) {
  const styles = useThemedStyles(createStyles)
  return (
    <SheetModal visible={visible} onClose={() => { if (!busy) onClose() }} presentation="dialog" avoidKeyboard showHandle={false} onClosed={onClosed} sheetStyle={styles.surface}>
      <ScrollView style={styles.scroll} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <View style={styles.header}>
          <Text style={styles.title} accessibilityRole="header">{title}</Text>
          <IconButton label={strings.common.close} icon={X} onPress={onClose} disabled={busy} />
        </View>
        {children}
      </ScrollView>
    </SheetModal>
  )
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  surface: { backgroundColor: colors.surface },
  scroll: { flexGrow: 0, flexShrink: 1 },
  content: { gap: spacing.sm },
  header: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  title: { ...uiType.dialogTitle, flex: 1, color: colors.ink },
})
