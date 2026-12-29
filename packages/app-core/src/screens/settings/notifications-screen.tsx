import { useState } from 'react'
import * as Application from 'expo-application'
import * as IntentLauncher from 'expo-intent-launcher'
import { Linking, Platform, StyleSheet, Text, View } from 'react-native'
import { BatteryCharging, Bell, BellRing, ExternalLink, Vibrate } from 'lucide-react-native'
import { strings as zhCN } from '../../locales/i18n'
import { browsePreference, useBrowseMemory } from '../../services/browse-memory'
import { foregroundService } from '../../services/foreground-service'
import { useAppStore } from '../../state/store'
import { Alert } from '../../ui/alert'
import { BlurHeaderFrame, GroupCard, GroupRow, Screen, SectionFooter, SectionTitle, TopBar } from '../../ui/components'
import { SETTINGS_DETAIL_MAX_WIDTH, useResponsiveLayout } from '../../ui/responsive'
import { type } from '../../ui/theme'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { Toggle } from '../../ui/toggle'
import { useThemedStyles } from '../../ui/use-themed-styles'

export function NotificationsSettingsScreen({
  embedded = false,
  onBack,
}: {
  embedded?: boolean
  onBack?: () => void
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const { contentMaxWidth } = useResponsiveLayout()
  const comfort = useBrowseMemory()
  const hapticsEnabled = useAppStore(state => state.hapticsEnabled)
  const setHapticsEnabled = useAppStore(state => state.setHapticsEnabled)
  const [hapticsSaving, setHapticsSaving] = useState(false)

  const toggleHaptics = async (value: boolean) => {
    if (hapticsSaving) return
    setHapticsSaving(true)
    try { await setHapticsEnabled(value) }
    catch { Alert.alert(zhCN.settings.haptics, zhCN.settings.statusBarSaveFailedBody) }
    finally { setHapticsSaving(false) }
  }

  const openNotificationSettings = async () => {
    if (Platform.OS === 'android' && Application.applicationId) {
      try {
        await IntentLauncher.startActivityAsync(IntentLauncher.ActivityAction.APP_NOTIFICATION_SETTINGS, {
          extra: { 'android.provider.extra.APP_PACKAGE': Application.applicationId },
        })
        return
      } catch { /* Some Android variants only expose the app details page. */ }
    }
    await Linking.openSettings()
  }

  const switchColors = { trackColor: { false: colors.disabled, true: colors.primary }, thumbColor: colors.white } as const

  return (
    <View style={styles.flex}>
      <BlurHeaderFrame inset={embedded} hasHeaderChip header={<TopBar title={zhCN.settings.notificationsAndHaptics} onBack={onBack} />}>
        <Screen>
          <View style={[styles.column, embedded ? styles.detailColumn : { maxWidth: contentMaxWidth }]}>
            <SectionTitle>{zhCN.settings.sectionInAppFeedback}</SectionTitle>
            <GroupCard>
              <GroupRow
                first
                icon={Bell}
                label={zhCN.comfort.notifications}
                accessory={<Toggle accessibilityLabel={zhCN.comfort.notifications} value={comfort.notifications}
                  onValueChange={notifications => browsePreference({ notifications })} {...switchColors} />}
              />
              <GroupRow
                icon={Vibrate}
                label={zhCN.settings.haptics}
                accessory={<Toggle accessibilityLabel={zhCN.settings.haptics} value={hapticsEnabled} haptic={false}
                  disabled={hapticsSaving} onValueChange={value => void toggleHaptics(value)} {...switchColors} />}
              />
            </GroupCard>
            {comfort.error !== undefined && (
              <Text style={styles.preferenceError} accessibilityRole="alert">{comfort.error}</Text>
            )}
            <SectionFooter>{zhCN.settings.notificationAndHapticsNote}</SectionFooter>

            <SectionTitle>{zhCN.settings.sectionSystemPermissions}</SectionTitle>
            <GroupCard>
              <GroupRow
                first
                icon={BellRing}
                label={zhCN.comfort.systemNotifications}
                chevron={false}
                accessory={<ExternalLink size={17} color={colors.subtle} />}
                onPress={() => void openNotificationSettings()}
              />
              {Platform.OS === 'android' && (
                <GroupRow
                  icon={BatteryCharging}
                  label={zhCN.comfort.batteryOptimization}
                  chevron={false}
                  accessory={<ExternalLink size={17} color={colors.subtle} />}
                  onPress={async () => {
                    const ok = await foregroundService.requestIgnoreBatteryOptimizations()
                    if (!ok) {
                      Alert.alert(zhCN.comfort.batteryOptimization, zhCN.comfort.batteryOptimizationFailed)
                    }
                  }}
                />
              )}
            </GroupCard>
            {Platform.OS === 'android' && (
              <SectionFooter>{zhCN.comfort.batteryOptimizationDescription}</SectionFooter>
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
    preferenceError: { ...type.caption, color: colors.danger, marginTop: 8, paddingHorizontal: 16 },
    detailColumn: { width: '100%', maxWidth: SETTINGS_DETAIL_MAX_WIDTH, alignSelf: 'center' },
  })
}
