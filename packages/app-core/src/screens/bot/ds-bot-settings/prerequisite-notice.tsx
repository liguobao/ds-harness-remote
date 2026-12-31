import { ActivityIndicator, Text, View } from 'react-native'
import { CircleAlert, Plug, Sparkles } from 'lucide-react-native'
import { strings as s } from '../../../locales/i18n'
import type { RemoteDevice } from '../../../types'
import { GroupCard, GroupRow, SectionFooter, SectionTitle } from '../../../ui/components'
import { spacing } from '../../../ui/theme'
import { useTheme } from '../../../ui/theme-context'
import { useThemedStyles } from '../../../ui/use-themed-styles'
import { DsBotInstallCard } from '../../bot-sidebar-section'
import { createDsBotSettingsSharedStyles } from '../ds-bot-settings-styles'

export interface DsBotPrerequisiteNoticeProps {
  isLiveState: boolean
  connected: boolean
  selectedDevice: RemoteDevice | undefined
  isPluginDisabled: boolean
  enablingPlugin: boolean
  loading: boolean
  checkingPlugin: boolean
  isPluginNotInstalled: boolean
  visibleError: string | undefined
  onRetryAll: () => void
  onEnableDsBot: () => void
  onOpenPluginsModal: () => void
}

export function DsBotPrerequisiteNotice({
  isLiveState,
  connected,
  selectedDevice,
  isPluginDisabled,
  enablingPlugin,
  loading,
  checkingPlugin,
  isPluginNotInstalled,
  visibleError,
  onRetryAll,
  onEnableDsBot,
  onOpenPluginsModal,
}: DsBotPrerequisiteNoticeProps) {
  const { colors } = useTheme()
  const sharedStyles = useThemedStyles(createDsBotSettingsSharedStyles)

  if (isLiveState && !isPluginDisabled) return null

  if (!connected) {
    return (
      <View>
        <SectionTitle>{s.dsBotSettings.pluginStatus}</SectionTitle>
        <GroupCard>
          <GroupRow
            first
            icon={CircleAlert}
            label={s.dsBotSettings.hostNotConnected}
            value={s.common.retry}
            chevron
            onPress={onRetryAll}
          />
        </GroupCard>
        <SectionFooter>
          {selectedDevice
            ? s.dsBotSettings.hostOffline(selectedDevice.name)
            : s.bots.dsBotSettingsDisconnected}
        </SectionFooter>
      </View>
    )
  }

  if (isPluginDisabled) {
    return (
      <View style={{ gap: spacing.sm }}>
        <SectionTitle>{s.dsBotSettings.pluginStatus}</SectionTitle>
        <GroupCard>
          <GroupRow
            first
            icon={CircleAlert}
            label={s.dsBotSettings.pluginDisabled}
            detail={s.dsBotSettings.pluginDisabledDetail}
            chevron={false}
          />
          <GroupRow
            icon={Sparkles}
            label={enablingPlugin ? s.dsBotSettings.enablingPlugin : s.dsBotSettings.enablePlugin}
            disabled={enablingPlugin}
            onPress={onEnableDsBot}
          />
          <GroupRow
            icon={Plug}
            label={s.dsBotSettings.openPluginManager}
            onPress={onOpenPluginsModal}
          />
        </GroupCard>
      </View>
    )
  }

  if (loading || checkingPlugin) {
    return (
      <GroupCard>
        <View style={sharedStyles.loadingCardRow}>
          <ActivityIndicator size="small" color={colors.muted} />
          <Text style={sharedStyles.mutedText}>{s.dsBotSettings.checkingPlugin}</Text>
        </View>
      </GroupCard>
    )
  }

  if (isPluginNotInstalled) {
    return (
      <View style={{ gap: spacing.xs }}>
        <SectionTitle>{s.dsBotSettings.pluginNotFound}</SectionTitle>
        <DsBotInstallCard
          error={visibleError ?? s.bots.notInstalled}
          onRetry={onRetryAll}
        />
        <GroupCard>
          <GroupRow
            first
            icon={Plug}
            label={s.dsBotSettings.checkPluginManager}
            detail={s.dsBotSettings.checkPluginManagerDetail}
            onPress={onOpenPluginsModal}
          />
        </GroupCard>
      </View>
    )
  }

  return null
}
