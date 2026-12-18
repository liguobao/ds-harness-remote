import { ArrowUp, CornerDownRight } from 'lucide-react-native'
import { Pressable, Text } from 'react-native'
import { strings } from '../../locales/i18n'
import { triggerLightHaptic } from '../../ui/haptics'
import { useTheme } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import type { BusySendMode } from './composer-gate'
import { createStyles } from './styles'

export interface BusyActions {
  preferred: BusySendMode
  submit: (action: BusySendMode) => Promise<boolean>
}

export function BusySendActions({ actions, disabled, onClose }: {
  actions: BusyActions
  disabled: boolean
  onClose?: () => void
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  return <>
    {(['steer', 'queue'] as const).map(action => {
      const primary = actions.preferred === action
      const Icon = action === 'queue' ? ArrowUp : CornerDownRight
      const label = action === 'queue' ? strings.settings.queueAction : strings.settings.steerAction
      const color = primary ? colors.onPrimary ?? colors.white : colors.ink
      return (
        <Pressable
          key={action}
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityHint={action === 'queue' ? strings.settings.busySendQueueNote : strings.settings.busySendSteerNote}
          disabled={disabled}
          accessibilityState={{ disabled }}
          onPress={() => {
            triggerLightHaptic()
            void actions.submit(action).then(sent => { if (sent) onClose?.() })
          }}
          style={({ pressed }) => [
            styles.busySendAction,
            primary && { backgroundColor: colors.primary },
            pressed && styles.plusPressed,
            disabled && styles.plusDisabled,
          ]}
        >
          <Icon size={16} color={color} strokeWidth={2.2} />
          <Text style={[styles.busySendLabel, { color }]}>{label}</Text>
        </Pressable>
      )
    })}
  </>
}
