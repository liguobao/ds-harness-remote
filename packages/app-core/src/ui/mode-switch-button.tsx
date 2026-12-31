import { useRef, useState } from 'react'
import { Keyboard, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { Gauge, LayoutGrid, X } from 'lucide-react-native'
import { GrindIcon } from './grind-icon'
import { SheetModal } from './sheet'
import { radius, spacing, type } from './theme'
import { useTheme } from './theme-context'
import Svg, { Path } from 'react-native-svg'
import { strings } from '../locales/i18n'
import { BotAvatar } from '../screens/bot/avatar'
import { IconButton } from './components'
import { FISH_LOGO_PATH, FISH_LOGO_VIEWBOX } from './fish-logo'

/** Same prop shape lucide icons get from `IconButton`, so both glyphs share one container. */
interface ModeIconProps {
  size?: number
  color?: string
  fill?: string
  strokeWidth?: number
}

const DS_BOT_BRAND = { id: '', avatar: { shape: 'whale' }, color: 'deepseek' }

function DeepSeekWhaleModeIcon({ size = 20, color = 'currentColor' }: ModeIconProps) {
  const width = size + 4
  return (
    <Svg
      width={width}
      height={(width * FISH_LOGO_VIEWBOX.height) / FISH_LOGO_VIEWBOX.width}
      viewBox={`0 0 ${FISH_LOGO_VIEWBOX.width} ${FISH_LOGO_VIEWBOX.height}`}
      accessible={false}
    >
      <Path d={FISH_LOGO_PATH} fill={color} />
    </Svg>
  )
}

export function ModeSwitchButton({
  target,
  onPress,
  round = false,
  onGrind,
  onOpenUsageQuota,
}: {
  target: 'bot' | 'agent'
  onPress: () => void
  onGrind?: () => void
  onOpenUsageQuota?: () => void
  /** Draws the control on an elevated circular surface, for standalone header slots. */
  round?: boolean
}) {
  const pending = useRef<(() => void) | undefined>(undefined)
  const [visible, setVisible] = useState(false)
  const { colors } = useTheme()
  if (target === 'agent') {
    return <IconButton dense round={round} label={strings.bots.agent} icon={DeepSeekWhaleModeIcon} onPress={onPress} />
  }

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
