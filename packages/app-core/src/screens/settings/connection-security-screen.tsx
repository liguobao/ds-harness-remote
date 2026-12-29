import { useEffect, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { Activity, Check, Copy, Fingerprint, Hash, Network, Smartphone, Terminal } from 'lucide-react-native'
import type { SettingsPageId } from '../../lib/navigation'
import { strings as zhCN } from '../../locales/i18n'
import { connectionLogEntries, subscribeConnectionLog } from '../../services/connection-log'
import { useAppStore } from '../../state/store'
import { transportPreferenceOptions } from '../../types'
import { Alert } from '../../ui/alert'
import { BlurHeaderFrame, GroupCard, GroupRow, Screen, SectionFooter, SectionTitle, TopBar } from '../../ui/components'
import { copyText } from '../../ui/copy-text'
import { SETTINGS_DETAIL_MAX_WIDTH, useResponsiveLayout } from '../../ui/responsive'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { useTransientValue } from '../../ui/use-transient-value'
import { connectionPath } from '../device-screens'

type IdentityCopyKey = 'name' | 'deviceId' | 'publicKey'

export function ConnectionSecurityScreen({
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
  const preference = useAppStore(state => state.transportPreference)
  const identity = useAppStore(state => state.identity)
  const selectedDeviceId = useAppStore(state => state.selectedDevice?.deviceId)
  const connection = useAppStore(state => state.connection)
  const networkDetails = useAppStore(state => state.connectionNetworkDetails)
  const currentTransportLabel = transportPreferenceOptions().find(option => option.value === preference)?.name ?? zhCN.transport.auto
  const [copiedField, setCopiedField] = useTransientValue<IdentityCopyKey>(1800)

  const [logCount, setLogCount] = useState(() => connectionLogEntries().length)
  useEffect(() => {
    setLogCount(connectionLogEntries().length)
    return subscribeConnectionLog(() => setLogCount(connectionLogEntries().length))
  }, [])

  const isConnected = selectedDeviceId !== undefined && connection.phase === 'connected'
  const rttMs = networkDetails?.webRtc?.currentRoundTripTimeMs
  const pathLabel = isConnected ? connectionPath(connection.stats.mode, networkDetails) : zhCN.status.disconnected
  const networkSummary = isConnected && rttMs !== undefined
    ? `${pathLabel} · ${rttMs.toLocaleString()} ms`
    : pathLabel

  const copyIdentityField = (key: IdentityCopyKey, value?: string) => {
    if (!value) return
    void copyText(value).then(
      () => setCopiedField(key),
      () => Alert.alert(zhCN.settings.identityCopyFailed),
    )
  }

  const showIdentity = (key: IdentityCopyKey, label: string, value: string) => {
    Alert.alert(label, value, [
      { text: zhCN.common.close, style: 'cancel' },
      { text: zhCN.settings.copyIdentity, onPress: () => copyIdentityField(key, value) },
    ])
  }

  const copyAccessory = (key: IdentityCopyKey, value?: string) => {
    if (!value) return undefined
    return copiedField === key
      ? <Check size={17} color={colors.success} strokeWidth={2.2} />
      : <Copy size={17} color={colors.muted} />
  }

  return (
    <View style={styles.flex}>
      <BlurHeaderFrame inset={embedded} hasHeaderChip header={<TopBar title={zhCN.settings.connectionAndSecurity} onBack={onBack} />}>
        <Screen>
          <View style={[styles.column, embedded ? styles.detailColumn : { maxWidth: contentMaxWidth }]}>
            <SectionTitle>{zhCN.settings.sectionConnectionPolicy}</SectionTitle>
            <GroupCard>
              <GroupRow
                first
                icon={Network}
                label={zhCN.settings.transport}
                value={currentTransportLabel}
                chevron
                onPress={() => onNavigate('picker:transport')}
              />
            </GroupCard>
            <SectionFooter>{zhCN.settings.transportNote}</SectionFooter>

            <SectionTitle>{zhCN.settings.sectionConnectionStatus}</SectionTitle>
            <GroupCard>
              <GroupRow
                first
                icon={Activity}
                label={zhCN.devices.networkDetails}
                value={networkSummary}
                chevron
                onPress={() => onNavigate('network-details')}
              />
              <GroupRow
                icon={Terminal}
                label={zhCN.settings.connectionLog}
                value={zhCN.settings.logLineCount(logCount)}
                chevron
                onPress={() => onNavigate('diagnostics')}
              />
            </GroupCard>

            <SectionTitle>{zhCN.settings.identity}</SectionTitle>
            <GroupCard>
              <GroupRow
                first
                icon={Smartphone}
                label={zhCN.settings.thisDevice}
                value={identity?.name ?? zhCN.settings.deviceFallback}
                disabled={!identity?.name}
                chevron={false}
                accessory={copyAccessory('name', identity?.name)}
                onPress={identity?.name ? () => showIdentity('name', zhCN.settings.thisDevice, identity.name) : undefined}
              />
              <GroupRow
                icon={Hash}
                label={zhCN.settings.deviceId}
                value={identity?.deviceId ?? zhCN.common.unavailable}
                disabled={!identity?.deviceId}
                chevron={false}
                accessory={copyAccessory('deviceId', identity?.deviceId)}
                onPress={identity?.deviceId ? () => showIdentity('deviceId', zhCN.settings.deviceId, identity.deviceId) : undefined}
              />
              <GroupRow
                icon={Fingerprint}
                label={zhCN.settings.publicKey}
                value={identity?.publicKey || zhCN.common.unavailable}
                disabled={!identity?.publicKey}
                chevron={false}
                accessory={copyAccessory('publicKey', identity?.publicKey)}
                onPress={identity?.publicKey ? () => showIdentity('publicKey', zhCN.settings.publicKey, identity.publicKey) : undefined}
              />
            </GroupCard>
            <SectionFooter>{`${zhCN.settings.identityHint} ${zhCN.settings.keyNote}`}</SectionFooter>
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
  })
}
