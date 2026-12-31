import { useRef, useState } from 'react'
import { Keyboard, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { Gauge, LayoutGrid, X } from 'lucide-react-native'
import { GrindIcon } from './grind-icon'
import { SheetModal } from './sheet'
import { radius, spacing, type } from './theme'
import { useTheme } from './theme-context'
import { strings } from '../locales/i18n'
import { BotAvatar } from '../screens/bot/avatar'
import { IconButton } from './components'

const DS_BOT_BRAND = { id: '', avatar: { shape: 'whale' }, color: 'deepseek' }

export function ModeSwitchButton({
  onPress,
  round = false,
  onGrind,
  onOpenUsageQuota,
}: {
  onPress: () => void
  onGrind?: () => void
  onOpenUsageQuota?: () => void
  /** Draws the control on an elevated circular surface, for standalone header slots. */
  round?: boolean
}) {
  const pending = useRef<(() => void) | undefined>(undefined)
  const [visible, setVisible] = useState(false)
  const { colors } = useTheme()
  const modules = [
    { name: 'DS Bot', icon: <BotAvatar bot={DS_BOT_BRAND} size={44} />, open: onPress },
    ...(onGrind ? [{ name: 'DSH Grind', icon: <GrindIcon size={34} color={colors.primary} />, open: onGrind }] : []),
    ...(onOpenUsageQuota ? [{ name: strings.usageQuota.nav, icon: <Gauge size={32} color={colors.primary} />, open: onOpenUsageQuota }] : []),
  ]
  const close = () => setVisible(false)
  const openAfterDismiss = () => {
    const open = pending.current
    pending.current = undefined
    open?.()
  }
  return (
    <>
      <IconButton
        dense
        round={round}
        label={strings.modules}
        icon={LayoutGrid}
        onPress={() => { Keyboard.dismiss(); setVisible(true) }}
      />
      <SheetModal presentation="top" visible={visible} onClose={close} onClosed={openAfterDismiss}>
        <View style={styles.header}>
          <Text accessibilityRole="header" style={[styles.title, { color: colors.ink }]}>{strings.modules}</Text>
          <IconButton dense label={strings.common.close} icon={X} onPress={close} />
        </View>
        <ScrollView contentContainerStyle={styles.grid}>
          {modules.map(module => (
            <Pressable
              key={module.name}
              accessibilityRole="button"
              accessibilityLabel={module.name}
              onPress={() => { pending.current = module.open; close() }}
              style={({ pressed }) => [styles.item, pressed && styles.pressed]}
            >
              <View style={[styles.icon, { backgroundColor: colors.primarySoft }]}>{module.icon}</View>
              <Text style={[styles.label, { color: colors.ink }]}>{module.name}</Text>
            </Pressable>
          ))}
        </ScrollView>
      </SheetModal>
    </>
  )
}

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', marginBottom: spacing.md },
  title: { ...type.heading, flex: 1 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', rowGap: spacing.md },
  item: { width: '25%', minWidth: 84, alignItems: 'center', gap: spacing.xs },
  icon: { width: 56, height: 56, borderRadius: radius.lg, alignItems: 'center', justifyContent: 'center' },
  label: { ...type.smallStrong, textAlign: 'center' },
  pressed: { opacity: 0.6 },
})
