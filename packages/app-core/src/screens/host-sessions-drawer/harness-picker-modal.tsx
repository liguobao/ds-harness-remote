import { memo } from 'react'
import { ScrollView, Text, View } from 'react-native'
import { Check, X } from 'lucide-react-native'
import type { AgentBackend } from '../../types'
import { strings } from '../../locales/i18n'
import { harnessDisplayName } from '../../lib/handoff-preview'
import { GroupCard, GroupRow, IconButton } from '../../ui/components'
import { SheetModal } from '../../ui/sheet'
import type { ThemeColors } from '../../ui/theme-context'
import { useBotTeamLoad } from '../bot-sidebar-section'
import { usePickerListMaxHeight } from '../chat/modal'
import { HARNESS_OPTIONS, type DrawerStyles } from './types'

export const BotTeamLoadBridge = memo(function BotTeamLoadBridge({ enabled }: { enabled: boolean }) {
  useBotTeamLoad(enabled)
  return null
})

export interface HarnessPickerModalProps {
  visible: boolean
  language: string
  backend: AgentBackend
  backends: AgentBackend[]
  customAcpBackends: readonly string[]
  colors: ThemeColors
  styles: DrawerStyles
  onClose: () => void
  onDismiss: () => void
  onSelect: (target: AgentBackend) => void
}

export const HarnessPickerModal = memo(function HarnessPickerModal({
  visible,
  language: _language,
  backend,
  backends,
  customAcpBackends,
  colors,
  styles,
  onClose,
  onDismiss,
  onSelect,
}: HarnessPickerModalProps) {
  const listMaxHeight = usePickerListMaxHeight()

  return (
    <SheetModal visible={visible} onClose={onClose} onClosed={onDismiss}>
      <View style={styles.harnessHeader}>
        <Text style={styles.harnessTitle} accessibilityRole="header">{strings.sessions.switchHarness}</Text>
        <IconButton label={strings.common.close} icon={X} onPress={onClose} />
      </View>
      <ScrollView style={{ flexShrink: 1, maxHeight: listMaxHeight }} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.harnessList} nestedScrollEnabled>
        <GroupCard>
          {[
            ...HARNESS_OPTIONS,
            ...customAcpBackends.map(id => ({ value: id as AgentBackend, name: harnessDisplayName(id) })),
          ].filter(option => backends.includes(option.value)).map((option, index) => {
            const chosen = option.value === backend
            const descriptionMap = strings.sessions.backendDescriptions as Record<string, string | undefined>
            return (
              <GroupRow
                key={option.value}
                first={index === 0}
                label={option.name}
                detail={descriptionMap[option.value] ?? strings.sessions.customAcpDescription}
                selected={chosen}
                chevron={false}
                accessory={chosen ? <Check size={19} color={colors.primary} strokeWidth={2.2} /> : undefined}
                onPress={() => onSelect(option.value)}
              />
            )
          })}
        </GroupCard>
      </ScrollView>
    </SheetModal>
  )
})
