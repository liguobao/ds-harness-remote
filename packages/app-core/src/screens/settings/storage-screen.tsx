import { useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { Check, Database, Download } from 'lucide-react-native'
import { strings as zhCN } from '../../locales/i18n'
import { clearDownloads } from '../../services/download-cache'
import { Alert } from '../../ui/alert'
import { BlurHeaderFrame, GroupCard, GroupRow, Screen, SectionFooter, SectionTitle, TopBar } from '../../ui/components'
import { SETTINGS_DETAIL_MAX_WIDTH, useResponsiveLayout } from '../../ui/responsive'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { useTransientValue } from '../../ui/use-transient-value'

export function StorageSettingsScreen({
  embedded = false,
  signingOut = false,
  onBack,
}: {
  embedded?: boolean
  signingOut?: boolean
  onBack?: () => void
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const { contentMaxWidth } = useResponsiveLayout()
  const [clearing, setClearing] = useState(false)
  const [cleared, setCleared] = useTransientValue<boolean>(3000)

  const runClearCache = async () => {
    if (clearing || signingOut || cleared) return
    setClearing(true)
    try {
      await clearDownloads()
      setCleared(true)
    } catch {
      Alert.alert(zhCN.tools.failed)
    } finally {
      setClearing(false)
    }
  }

  const handleClearCache = () => {
    if (clearing || signingOut || cleared) return
    Alert.alert(
      zhCN.tools.clearDownloads,
      zhCN.tools.clearDownloadsBody,
      [
        { text: zhCN.common.cancel, style: 'cancel' },
        { text: zhCN.tools.clearDownloads, onPress: () => void runClearCache() },
      ],
    )
  }

  return (
    <View style={styles.flex}>
      <BlurHeaderFrame inset={embedded} hasHeaderChip header={<TopBar title={zhCN.settings.storage} onBack={onBack} />}>
        <Screen>
          <View style={[styles.column, embedded ? styles.detailColumn : { maxWidth: contentMaxWidth }]}>
            <SectionTitle>{zhCN.settings.sectionOfflineCache}</SectionTitle>
            <GroupCard>
              <GroupRow
                first
                icon={Database}
                label={zhCN.settings.storageQuotaLabel}
                value={zhCN.settings.storageQuotaValue}
              />
              <GroupRow
                icon={cleared ? Check : Download}
                label={cleared ? zhCN.tools.downloadsCleared : zhCN.tools.clearDownloads}
                chevron={false}
                accessory={cleared ? <Check size={17} color={colors.success} strokeWidth={2.2} /> : undefined}
                disabled={signingOut || clearing || cleared}
                onPress={() => void handleClearCache()}
              />
            </GroupCard>
            <SectionFooter>{zhCN.settings.storageFooter}</SectionFooter>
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
