import { useState } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import { ArrowUp, History, Layers, ListCollapse, ShieldCheck, Zap } from 'lucide-react-native'
import type { SettingsPageId } from '../../lib/navigation'
import { strings as zhCN } from '../../locales/i18n'
import { browsePreference, useBrowseMemory } from '../../services/browse-memory'
import { useAppStore } from '../../state/store'
import { Alert } from '../../ui/alert'
import { BlurHeaderFrame, GroupCard, GroupRow, Screen, SectionFooter, SectionTitle, TopBar } from '../../ui/components'
import { SETTINGS_DETAIL_MAX_WIDTH, useResponsiveLayout } from '../../ui/responsive'
import { type } from '../../ui/theme'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { Toggle } from '../../ui/toggle'
import { useThemedStyles } from '../../ui/use-themed-styles'

export function ChatSettingsScreen({
  embedded = false,
  onBack,
  onNavigate,
}: {
  embedded?: boolean
  onBack?: () => void
  onNavigate: (page: SettingsPageId) => void
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const { contentMaxWidth } = useResponsiveLayout()
  const comfort = useBrowseMemory()

  const defaultPermission = useAppStore(state => state.defaultPermissionPreset)
  const busySendMode = useAppStore(state => state.busySendMode)
  const quickPromptActionMode = useAppStore(state => state.quickPromptActionMode)
  const activityDockMode = useAppStore(state => state.activityDockMode)
  const compactHistory = useAppStore(state => state.compactHistory)
  const setCompactHistory = useAppStore(state => state.setCompactHistory)
  const [compactSaving, setCompactSaving] = useState(false)

  const permissionLabel = defaultPermission === 'workspace-write'
    ? zhCN.chat.permissionWorkspaceWrite
    : defaultPermission === 'danger-full-access'
      ? zhCN.chat.permissionFullAccess
      : zhCN.settings.defaultPermissionHost
  const busySendLabel = busySendMode === 'steer' ? zhCN.settings.busySendSteer : zhCN.settings.busySendQueue
  const quickPromptLabel = quickPromptActionMode === 'send' ? zhCN.settings.quickPromptActionSend : zhCN.settings.quickPromptActionFill
  const activityDockLabel = activityDockMode === 'cards'
    ? zhCN.settings.activityDockCards
    : activityDockMode === 'hidden'
      ? zhCN.settings.activityDockHidden
      : zhCN.settings.activityDockCompact

  const toggleCompactHistory = async (value: boolean) => {
    if (compactSaving) return
    setCompactSaving(true)
    try { await setCompactHistory(value) }
    catch { Alert.alert(zhCN.settings.compactHistorySaveFailed, zhCN.settings.statusBarSaveFailedBody) }
    finally { setCompactSaving(false) }
  }

  const switchColors = { trackColor: { false: colors.disabled, true: colors.primary }, thumbColor: colors.white } as const

  return (
    <View style={styles.flex}>
      <BlurHeaderFrame inset={embedded} hasHeaderChip header={<TopBar title={zhCN.settings.chatAndInput} onBack={onBack} />}>
        <Screen>
          <View style={[styles.column, embedded ? styles.detailColumn : { maxWidth: contentMaxWidth }]}>
            <SectionTitle>{zhCN.settings.sectionDefaultPermission}</SectionTitle>
            <GroupCard>
              <GroupRow
                first
                icon={ShieldCheck}
                label={zhCN.settings.defaultPermission}
                value={permissionLabel}
                chevron
                onPress={() => onNavigate('picker:permission')}
              />
            </GroupCard>
            <SectionFooter>{zhCN.settings.defaultPermissionNote}</SectionFooter>

            <SectionTitle>{zhCN.settings.sectionSendingAndPrompts}</SectionTitle>
            <GroupCard>
              <GroupRow
                first
                icon={ArrowUp}
                label={zhCN.settings.busySendMode}
                value={busySendLabel}
                chevron
                onPress={() => onNavigate('picker:busySend')}
              />
              <GroupRow
                icon={Zap}
                label={zhCN.settings.quickPromptActionMode}
                value={quickPromptLabel}
                chevron
                onPress={() => onNavigate('picker:quickPrompt')}
              />
            </GroupCard>

            <SectionTitle>{zhCN.settings.sectionSessionBrowsing}</SectionTitle>
            <GroupCard>
              <GroupRow
                first
                icon={Layers}
                label={zhCN.settings.activityDockMode}
                value={activityDockLabel}
                chevron
                onPress={() => onNavigate('picker:activityDock')}
              />
              <GroupRow
                icon={History}
                label={zhCN.comfort.resume}
                accessory={<Toggle accessibilityLabel={zhCN.comfort.resume} value={comfort.resume}
                  onValueChange={resume => browsePreference({ resume })} {...switchColors} />}
              />
              <GroupRow
                icon={ListCollapse}
                label={zhCN.settings.compactHistory}
                accessory={<Toggle accessibilityLabel={zhCN.settings.compactHistory} value={compactHistory}
                  disabled={compactSaving} onValueChange={value => void toggleCompactHistory(value)} {...switchColors} />}
              />
            </GroupCard>
            <SectionFooter>{zhCN.settings.compactHistoryNote}</SectionFooter>
            {comfort.error !== undefined && (
              <Text style={styles.preferenceError} accessibilityRole="alert">{comfort.error}</Text>
            )}
          </View>
        </Screen>
      </BlurHeaderFrame>
    </View>
  )
}

function createStyles(colors: ThemeColors) {
  return StyleSheet.create({
    flex: { flex: 1, backgroundColor: colors.background },
    column: { width: '100%', alignSelf: 'center' },
    detailColumn: { width: '100%', maxWidth: SETTINGS_DETAIL_MAX_WIDTH, alignSelf: 'center' },
    preferenceError: { ...type.caption, color: colors.danger, marginTop: 8, paddingHorizontal: 16 },
  })
}
