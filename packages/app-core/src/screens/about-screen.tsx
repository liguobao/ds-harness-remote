import * as Application from 'expo-application'
import { ActivityIndicator, Image, StyleSheet, Text, View } from 'react-native'
import { Download, ExternalLink, Globe, Info, Terminal, UserRound } from 'lucide-react-native'
import { SOURCE_CODE_URL } from '../lib/links'
import { updateUrl, useUpdateCheck } from '../services/app-update'
import { openSettingsUrl } from '../services/membership'
import { BlurHeaderFrame, GroupCard, GroupRow, Screen, TopBar } from '../ui/components'
import { radius, spacing, type } from '../ui/theme'
import { useTheme, type ThemeColors } from '../ui/theme-context'
import { SETTINGS_DETAIL_MAX_WIDTH, useResponsiveLayout } from '../ui/responsive'
import { useThemedStyles } from '../ui/use-themed-styles'
import { strings as zhCN } from '../locales/i18n'

const developerUrl = 'https://www.zhihu.com/people/codelover'
const twitterUrl = 'https://x.com/liguobao2077'

export function AboutScreen({ onBack, embedded = false }: { onBack: () => void; embedded?: boolean }) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const { contentMaxWidth, landscape } = useResponsiveLayout()
  const { phase, progress, latestVersion, checkForUpdates } = useUpdateCheck()
  const appVersion = Application.nativeApplicationVersion ?? zhCN.common.unavailable
  const buildVersion = Application.nativeBuildVersion
  const versionLabel = buildVersion === null ? appVersion : `${appVersion} (${buildVersion})`
  const updateSubtitle = phase === 'checking'
    ? zhCN.settings.checkingUpdates
    : phase === 'downloading'
      ? progress === null
        ? zhCN.settings.downloadingUpdate
        : `${zhCN.settings.downloadingUpdate} ${progress}%`
      : latestVersion !== null
        ? `${zhCN.settings.updateFoundTitle} v${latestVersion}`
        : versionLabel

  return (
    <View style={styles.flex}>
      <BlurHeaderFrame inset={embedded} header={<TopBar title={zhCN.settings.about} onBack={embedded ? undefined : onBack} />}>
        <Screen>
          <View style={[styles.contentColumn, embedded ? styles.settingsDetailColumn : landscape && { maxWidth: contentMaxWidth }]}>
            <View style={styles.aboutHero}>
              <Image source={require('../../assets/icon.png')} style={styles.aboutLogo} resizeMode="contain" />
              <Text style={styles.aboutProductName}>DS Harness Remote</Text>
              <Text style={styles.aboutVersion}>{versionLabel}</Text>
            </View>

            <GroupCard>
              {!embedded && (
                <GroupRow
                  first
                  icon={Download}
                  label={zhCN.settings.checkUpdates}
                  detail={updateSubtitle}
                  disabled={phase !== 'idle'}
                  chevron={phase === 'idle'}
                  accessory={phase !== 'idle' ? <ActivityIndicator size="small" color={colors.primary} /> : undefined}
                  onPress={() => void checkForUpdates()}
                />
              )}
              <GroupRow
                first={embedded}
                icon={UserRound}
                label={zhCN.settings.developer}
                detail={zhCN.settings.developerValue}
                chevron={false}
                accessory={<ExternalLink size={17} color={colors.subtle} />}
                onPress={() => void openSettingsUrl(developerUrl)}
              />
              <GroupRow
                icon={Globe}
                label={zhCN.settings.twitter}
                detail={twitterUrl}
                chevron={false}
                accessory={<ExternalLink size={17} color={colors.subtle} />}
                onPress={() => void openSettingsUrl(twitterUrl)}
              />
              <GroupRow
                icon={Terminal}
                label={zhCN.settings.sourceCodeUrl}
                detail={SOURCE_CODE_URL}
                chevron={false}
                accessory={<ExternalLink size={17} color={colors.subtle} />}
                onPress={() => void openSettingsUrl(SOURCE_CODE_URL)}
              />
              <GroupRow
                icon={Info}
                label={zhCN.settings.updateUrl}
                detail={updateUrl}
                chevron={false}
                accessory={<ExternalLink size={17} color={colors.subtle} />}
                onPress={() => void openSettingsUrl(updateUrl)}
              />
            </GroupCard>
          </View>
        </Screen>
      </BlurHeaderFrame>
    </View>
  )
}

function createStyles(colors: ThemeColors) {
  return StyleSheet.create({
    flex: { flex: 1, backgroundColor: colors.background },
    contentColumn: { width: '100%', alignSelf: 'center' },
    settingsDetailColumn: { width: '100%', maxWidth: SETTINGS_DETAIL_MAX_WIDTH, alignSelf: 'center' },
    aboutHero: { alignItems: 'center', paddingVertical: spacing.xxl, gap: spacing.xs },
    aboutLogo: { width: 84, height: 84, borderRadius: radius.xl, marginBottom: spacing.sm },
    aboutProductName: { ...type.title, color: colors.ink, textAlign: 'center' },
    aboutVersion: { ...type.small, color: colors.muted, textAlign: 'center' },
  })
}
