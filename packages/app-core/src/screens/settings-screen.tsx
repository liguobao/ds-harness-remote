import { Fragment, useState } from 'react'
import * as Application from 'expo-application'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { Bell, Bot, Database, Info, Languages, MessageSquare, Network, Palette, Server, type LucideIcon } from 'lucide-react-native'
import {
  isSettingsDetailSubpage,
  sectionForSettingsPage,
  type SettingsPageId,
  type SettingsSectionId,
} from '../lib/navigation'
import { strings as zhCN, type LanguagePreference } from '../locales/i18n'
import { useUpdateCheck } from '../services/app-update'
import type { BusySendMode, QuickPromptActionMode } from '../services/storage'
import { useBotTeamStore } from '../state/bot-store'
import { useAppStore } from '../state/store'
import {
  transportPreferenceOptions,
  type DefaultPermissionPreset,
  type TransportPreference,
} from '../types'
import { Alert } from '../ui/alert'
import { BlurHeaderFrame, GroupCard, GroupRow, Screen, SectionTitle, SettingsDetailContext, TopBar } from '../ui/components'
import { useResponsiveLayout } from '../ui/responsive'
import { radius, spacing, type, type ActivityDockMode, type ChatBubbleStyle, type ChatCodeTheme, type HighContrastPreference } from '../ui/theme'
import { useTheme, type ThemeColors } from '../ui/theme-context'
import { useThemedStyles } from '../ui/use-themed-styles'
import { AboutScreen } from './about-screen'
import { DsBotSettingsModal, type DsBotSettingsGroup, type DsBotSettingsTab } from './bot/ds-bot-settings-screen'
import { ChatAppearanceScreen } from './chat-appearance-screen'
import { DiagnosticsScreen } from './diagnostics-screen'
import { AccountServerScreen } from './settings/account-server-screen'
import { ChatSettingsScreen } from './settings/chat-settings-screen'
import { ConnectionSecurityScreen } from './settings/connection-security-screen'
import { NetworkDetailsScreen } from './settings/network-details-screen'
import { NotificationsSettingsScreen } from './settings/notifications-screen'
import {
  AppearanceAccentPickerScreen,
  AppearanceTypographyPickerScreen,
  SettingsPickerScreen,
  languageOptions,
} from './settings/settings-picker-screen'
import { StorageSettingsScreen } from './settings/storage-screen'

const SIDEBAR_ICON_SIZE = 20
const SIDEBAR_GROUPS: ReadonlyArray<{ key: string; title: () => string; ids: readonly SettingsSectionId[] }> = [
  { key: 'remote', title: () => zhCN.settings.sectionRemoteAndConnection, ids: ['account', 'connection', 'bots'] },
  { key: 'prefs', title: () => zhCN.settings.sectionPreferences, ids: ['appearance', 'picker:language', 'chat', 'notifications'] },
  { key: 'data', title: () => zhCN.settings.sectionDataAndAbout, ids: ['storage', 'about'] },
]

export function SettingsScreen({
  active = true,
  page = 'root',
  botGroup,
  botTab,
  onNavigate,
  onSelectSection,
  onExitSettings,
  onBack,
  onReset,
  onSigningOutChange,
}: {
  active?: boolean
  page?: SettingsPageId
  botGroup?: DsBotSettingsGroup
  botTab?: DsBotSettingsTab
  onNavigate?: (next: SettingsPageId, nextBotTab?: DsBotSettingsTab, nextBotGroup?: DsBotSettingsGroup) => void
  onSelectSection?: (section: SettingsSectionId) => void
  onExitSettings?: () => void
  onBack: () => void
  onReset: () => void
  onSigningOutChange?: (busy: boolean) => void
}) {
  const config = useAppStore(state => state.config)
  const preference = useAppStore(state => state.transportPreference)
  const setPreference = useAppStore(state => state.setTransportPreference)
  const languagePreference = useAppStore(state => state.languagePreference)
  const setLanguagePreference = useAppStore(state => state.setLanguagePreference)
  const themePreference = useAppStore(state => state.themePreference)
  const highContrastPreference = useAppStore(state => state.highContrastPreference)
  const setHighContrastPreference = useAppStore(state => state.setHighContrastPreference)
  const chatAppearance = useAppStore(state => state.chatAppearance)
  const setChatAppearance = useAppStore(state => state.setChatAppearance)
  const activityDockMode = useAppStore(state => state.activityDockMode)
  const setActivityDockMode = useAppStore(state => state.setActivityDockMode)
  const quickPromptActionMode = useAppStore(state => state.quickPromptActionMode)
  const setQuickPromptActionMode = useAppStore(state => state.setQuickPromptActionMode)
  const busySendMode = useAppStore(state => state.busySendMode)
  const setBusySendMode = useAppStore(state => state.setBusySendMode)
  const defaultPermission = useAppStore(state => state.defaultPermissionPreset)
  const setDefaultPermission = useAppStore(state => state.setDefaultPermissionPreset)
  const reset = useAppStore(state => state.resetLocalData)
  const signOut = useAppStore(state => state.signOut)
  const botTeamState = useBotTeamStore(state => state.state)
  const { latestVersion } = useUpdateCheck()
  const styles = useThemedStyles(createStyles)
  const { colors } = useTheme()
  const { contentMaxWidth, splitNav, width, height } = useResponsiveLayout()

  const [signingOut, setSigningOut] = useState(false)
  const [activityDockSaving, setActivityDockSaving] = useState(false)
  const [quickPromptActionSaving, setQuickPromptActionSaving] = useState(false)
  const [busySendSaving, setBusySendSaving] = useState(false)
  const [permissionSaving, setPermissionSaving] = useState(false)

  const pushPage = (next: SettingsPageId, nextBotTab?: DsBotSettingsTab, nextBotGroup?: DsBotSettingsGroup) => {
    onNavigate?.(next, nextBotTab, nextBotGroup)
  }

  const appVersion = Application.nativeApplicationVersion ?? zhCN.common.unavailable
  const buildVersion = Application.nativeBuildVersion
  const versionLabel = buildVersion === null ? appVersion : `${appVersion} (${buildVersion})`
  const hostLabel = config?.baseUrl.replace(/^https?:\/\//, '') ?? zhCN.settings.notConfigured
  const currentTransportLabel = transportPreferenceOptions().find(option => option.value === preference)?.name ?? zhCN.transport.auto
  const currentLanguageLabel = languageOptions().find(o => o.value === languagePreference)?.name ?? zhCN.settings.languageSystem
  const themeLabel = themePreference === 'light'
    ? zhCN.settings.themeLight
    : themePreference === 'dark'
      ? zhCN.settings.themeDark
      : zhCN.settings.themeSystem
  const mainBotName = botTeamState?.bots.find(b => b.main)?.name ?? botTeamState?.bots[0]?.name ?? 'Chief'
  const botSummary = botTeamState
    ? zhCN.bots.dsBotSettingsSummary(mainBotName, botTeamState.bots.length)
    : zhCN.bots.dsBotSettingsDisconnected
  const aboutSummary = latestVersion !== null
    ? `${zhCN.settings.updateFoundTitle} v${latestVersion}`
    : versionLabel

  const runSignOutOrReset = async (action: () => Promise<void>) => {
    if (signingOut) return
    setSigningOut(true)
    onSigningOutChange?.(true)
    try {
      await action()
      onReset()
    } finally {
      setSigningOut(false)
      onSigningOutChange?.(false)
    }
  }

  const confirmReset = () => Alert.alert(
    zhCN.settings.resetTitle,
    zhCN.settings.resetBody,
    [
      { text: zhCN.common.cancel, style: 'cancel' },
      { text: zhCN.settings.reset, style: 'destructive', onPress: () => void runSignOutOrReset(reset) },
    ],
  )

  const confirmSignOut = () => Alert.alert(
    zhCN.settings.signOutTitle,
    zhCN.settings.signOutBody,
    [
      { text: zhCN.common.cancel, style: 'cancel' },
      { text: zhCN.settings.signOut, style: 'destructive', onPress: () => void runSignOutOrReset(signOut) },
    ],
  )

  const saveActivityDockMode = async (value: ActivityDockMode) => {
    if (activityDockSaving || value === activityDockMode) return
    setActivityDockSaving(true)
    try { await setActivityDockMode(value) }
    catch { Alert.alert(zhCN.settings.activityDockModeSaveFailed, zhCN.settings.statusBarSaveFailedBody) }
    finally { setActivityDockSaving(false) }
  }

  const saveQuickPromptActionMode = async (value: QuickPromptActionMode) => {
    if (quickPromptActionSaving || value === quickPromptActionMode) return
    setQuickPromptActionSaving(true)
    try { await setQuickPromptActionMode(value) }
    catch { Alert.alert(zhCN.settings.quickPromptActionSaveFailed, zhCN.settings.statusBarSaveFailedBody) }
    finally { setQuickPromptActionSaving(false) }
  }

  const saveBusySendMode = async (value: BusySendMode) => {
    if (busySendSaving || value === busySendMode) return
    setBusySendSaving(true)
    try { await setBusySendMode(value) }
    catch { Alert.alert(zhCN.settings.busySendModeSaveFailed, zhCN.settings.statusBarSaveFailedBody) }
    finally { setBusySendSaving(false) }
  }

  const pickDefaultPermission = (preset: DefaultPermissionPreset) => {
    if (permissionSaving || preset === defaultPermission) return
    const save = async () => {
      setPermissionSaving(true)
      try {
        await setDefaultPermission(preset)
      } catch {
        Alert.alert(zhCN.settings.defaultPermissionSaveFailed, zhCN.settings.defaultPermissionSaveFailedBody)
      } finally {
        setPermissionSaving(false)
      }
    }
    if (preset === 'danger-full-access') {
      Alert.alert(zhCN.settings.defaultPermissionFullAccessTitle, zhCN.settings.defaultPermissionFullAccessBody, [
        { text: zhCN.common.cancel, style: 'cancel' },
        { text: zhCN.chat.enable, style: 'destructive', onPress: () => void save() },
      ])
    } else void save()
  }

  const renderPage = (
    targetPage: SettingsPageId,
    opts: {
      embedded: boolean
      onBackPage?: () => void
      onPushPage: (next: SettingsPageId, nextBotTab?: DsBotSettingsTab, nextBotGroup?: DsBotSettingsGroup) => void
      activePage: boolean
    },
  ) => {
    const { embedded, onBackPage, onPushPage, activePage } = opts
    switch (targetPage) {
      case 'account':
        return (
          <AccountServerScreen
            active={activePage}
            embedded={embedded}
            signingOut={signingOut}
            onBack={onBackPage}
            onSignOut={confirmSignOut}
            onReset={confirmReset}
          />
        )
      case 'connection':
        return (
          <ConnectionSecurityScreen
            embedded={embedded}
            onBack={onBackPage}
            onNavigate={onPushPage}
          />
        )
      case 'network-details':
        return (
          <NetworkDetailsScreen
            embedded={embedded}
            onBack={onBackPage}
          />
        )
      case 'bots':
        return (
          <DsBotSettingsModal
            visible
            embeddedTitle={embedded ? zhCN.bots.dsBotSettings : undefined}
            asScreen={!embedded}
            controlledGroup={botGroup ?? null}
            onSelectGroup={nextGroup => onPushPage('bots', undefined, nextGroup)}
            controlledTab={botTab ?? null}
            onSelectTab={nextTab => onPushPage('bots', nextTab, botGroup)}
            active={activePage}
            onClose={onBackPage ?? onBack}
          />
        )
      case 'appearance':
        return (
          <ChatAppearanceScreen
            active={activePage}
            embeddedTitle={embedded ? zhCN.settings.appearance : undefined}
            onBack={onBackPage ?? onBack}
            onOpenPicker={picker => onPushPage(`picker:${picker}`)}
          />
        )
      case 'chat':
        return (
          <ChatSettingsScreen
            embedded={embedded}
            onBack={onBackPage}
            onNavigate={onPushPage}
          />
        )
      case 'notifications':
        return (
          <NotificationsSettingsScreen
            embedded={embedded}
            onBack={onBackPage}
          />
        )
      case 'storage':
        return (
          <StorageSettingsScreen
            embedded={embedded}
            signingOut={signingOut}
            onBack={onBackPage}
          />
        )
      case 'diagnostics':
        return <DiagnosticsScreen embedded={embedded} onBack={onBackPage} />
      case 'about':
        return <AboutScreen embedded={embedded} onBack={onBackPage ?? onBack} />
      case 'picker:language':
        return (
          <SettingsPickerScreen<LanguagePreference>
            title={zhCN.settings.language}
            options={languageOptions()}
            value={languagePreference}
            embedded={embedded}
            onBack={onBackPage}
            onSelect={value => void setLanguagePreference(value)}
          />
        )
      case 'picker:permission':
        return (
          <SettingsPickerScreen<DefaultPermissionPreset>
            title={zhCN.settings.defaultPermission}
            options={[
              { value: 'default', name: zhCN.settings.defaultPermissionHost, detail: zhCN.settings.defaultPermissionHostDescription },
              { value: 'workspace-write', name: zhCN.chat.permissionWorkspaceWrite, detail: zhCN.chat.permissionWorkspaceWriteDescription },
              { value: 'danger-full-access', name: zhCN.chat.permissionFullAccess, detail: zhCN.chat.permissionFullAccessDescription },
            ]}
            value={defaultPermission}
            footer={zhCN.settings.defaultPermissionNote}
            disabled={permissionSaving}
            embedded={embedded}
            onBack={onBackPage}
            onSelect={pickDefaultPermission}
          />
        )
      case 'picker:busySend':
        return (
          <SettingsPickerScreen<BusySendMode>
            title={zhCN.settings.busySendMode}
            options={[
              { value: 'queue', name: zhCN.settings.busySendQueue, detail: zhCN.settings.busySendQueueNote },
              { value: 'steer', name: zhCN.settings.busySendSteer, detail: zhCN.settings.busySendSteerNote },
            ]}
            value={busySendMode}
            disabled={busySendSaving}
            embedded={embedded}
            onBack={onBackPage}
            onSelect={value => void saveBusySendMode(value)}
          />
        )
      case 'picker:quickPrompt':
        return (
          <SettingsPickerScreen<QuickPromptActionMode>
            title={zhCN.settings.quickPromptActionMode}
            options={[
              { value: 'fill', name: zhCN.settings.quickPromptActionFill },
              { value: 'send', name: zhCN.settings.quickPromptActionSend },
            ]}
            value={quickPromptActionMode}
            disabled={quickPromptActionSaving}
            embedded={embedded}
            onBack={onBackPage}
            onSelect={value => void saveQuickPromptActionMode(value)}
          />
        )
      case 'picker:activityDock':
        return (
          <SettingsPickerScreen<ActivityDockMode>
            title={zhCN.settings.activityDockMode}
            options={[
              { value: 'compact', name: zhCN.settings.activityDockCompact },
              { value: 'cards', name: zhCN.settings.activityDockCards },
              { value: 'hidden', name: zhCN.settings.activityDockHidden },
            ]}
            value={activityDockMode}
            disabled={activityDockSaving}
            embedded={embedded}
            onBack={onBackPage}
            onSelect={value => void saveActivityDockMode(value)}
          />
        )
      case 'picker:transport':
        return (
          <SettingsPickerScreen<TransportPreference>
            title={zhCN.settings.transport}
            options={transportPreferenceOptions().map(option => ({
              value: option.value,
              name: option.name,
              detail: option.description,
            }))}
            value={preference}
            footer={zhCN.settings.transportNote}
            embedded={embedded}
            onBack={onBackPage}
            onSelect={value => void setPreference(value)}
          />
        )
      case 'picker:contrast':
        return (
          <SettingsPickerScreen<HighContrastPreference>
            title={zhCN.settings.highContrast}
            options={[
              { value: 'system', name: zhCN.settings.highContrastFollowSystem },
              { value: 'on', name: zhCN.settings.highContrastOn },
              { value: 'off', name: zhCN.settings.highContrastOff },
            ]}
            value={highContrastPreference}
            embedded={embedded}
            onBack={onBackPage}
            onSelect={value => void setHighContrastPreference(value)}
          />
        )
      case 'picker:accent':
        return <AppearanceAccentPickerScreen embedded={embedded} onBack={onBackPage ?? onBack} />
      case 'picker:bubble':
        return (
          <SettingsPickerScreen<ChatBubbleStyle>
            title={zhCN.settings.bubbleStyle}
            options={[
              { value: 'soft', name: zhCN.settings.bubbleSoft },
              { value: 'tinted', name: zhCN.settings.bubbleTinted },
              { value: 'solid', name: zhCN.settings.bubbleSolid },
              { value: 'minimal', name: zhCN.settings.bubbleMinimal },
            ]}
            value={chatAppearance.bubbleStyle}
            embedded={embedded}
            onBack={onBackPage}
            onSelect={value => void setChatAppearance({ bubbleStyle: value })}
          />
        )
      case 'picker:codeTheme':
        return (
          <SettingsPickerScreen<ChatCodeTheme>
            title={zhCN.settings.codeTheme}
            options={[
              { value: 'auto', name: zhCN.settings.codeThemeAuto },
              { value: 'dark', name: zhCN.settings.codeThemeDark },
              { value: 'light', name: zhCN.settings.codeThemeLight },
            ]}
            value={chatAppearance.codeTheme}
            embedded={embedded}
            onBack={onBackPage}
            onSelect={value => void setChatAppearance({ codeTheme: value })}
          />
        )
      case 'picker:fontScale':
        return <AppearanceTypographyPickerScreen embedded={embedded} onBack={onBackPage ?? onBack} />
      case 'root':
        return null
    }
  }

  const indexItems: Record<SettingsSectionId, { label: string; icon: LucideIcon; value?: string }> = {
    account: { label: zhCN.settings.accountAndServer, icon: Server, value: hostLabel },
    connection: { label: zhCN.settings.connectionAndSecurity, icon: Network, value: currentTransportLabel },
    bots: { label: zhCN.bots.dsBotSettings, icon: Bot, value: botSummary },
    appearance: { label: zhCN.settings.appearance, icon: Palette, value: themeLabel },
    'picker:language': { label: zhCN.settings.language, icon: Languages, value: currentLanguageLabel },
    chat: { label: zhCN.settings.chatAndInput, icon: MessageSquare },
    notifications: { label: zhCN.settings.notificationsAndHaptics, icon: Bell },
    storage: { label: zhCN.settings.storage, icon: Database },
    about: { label: zhCN.settings.about, icon: Info, value: aboutSummary },
  }

  // Narrow pushed Level-2 / Level-3 route
  if (!splitNav && page !== 'root') {
    return (
      <View style={styles.flex} pointerEvents={signingOut ? 'none' : 'auto'}>
        {renderPage(page, {
          embedded: false,
          onBackPage: onBack,
          onPushPage: pushPage,
          activePage: active,
        })}
      </View>
    )
  }

  // Wide splitNav master-detail view driven by the exact same navigation stack as narrow mode
  if (splitNav) {
    const sidebarWidth = Math.max(264, Math.min(336, Math.round(width * 0.29)))
    const selectedSection = sectionForSettingsPage(page)
    const activeDetailPage: SettingsPageId = page === 'root' ? 'account' : page
    const canDetailBack = isSettingsDetailSubpage(page, botTab, botGroup)
    return (
      <View style={styles.settingsSplit} pointerEvents={signingOut ? 'none' : 'auto'}>
        <View style={[styles.settingsSidebar, { width: sidebarWidth }]}>
          <BlurHeaderFrame inset hasHeaderChip header={<TopBar title={zhCN.settings.title} onBack={signingOut ? undefined : (onExitSettings ?? onBack)} />}>
            <Screen>
              <View style={[styles.settingsNav, height < 760 && styles.shortNav]}>
                {SIDEBAR_GROUPS.map((group, groupIndex) => (
                  <View key={group.key} style={styles.sidebarGroup}>
                    <Text accessibilityRole="header" style={styles.sidebarHeading}>{group.title()}</Text>
                    {group.ids.map(id => {
                      const selected = id === selectedSection
                      const { icon: Icon, label, value } = indexItems[id]
                      return (
                        <Fragment key={id}>
                          <View style={styles.sidebarDivider} />
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={label}
                            accessibilityValue={value ? { text: value } : undefined}
                            accessibilityState={{ selected }}
                            onPress={() => onSelectSection?.(id)}
                            style={({ pressed }) => [
                              styles.settingsNavItem,
                              selected && styles.settingsNavSelected,
                              pressed && styles.settingsNavPressed,
                            ]}
                          >
                            <Icon size={SIDEBAR_ICON_SIZE} color={selected ? colors.primary : colors.ink} strokeWidth={selected ? 2.2 : 1.8} />
                            <Text style={[styles.sidebarLabel, selected && styles.sidebarLabelSelected]}>{label}</Text>
                          </Pressable>
                        </Fragment>
                      )
                    })}
                    {groupIndex < SIDEBAR_GROUPS.length - 1 && <View style={styles.sidebarDivider} />}
                  </View>
                ))}
              </View>
            </Screen>
          </BlurHeaderFrame>
        </View>
        <View style={styles.settingsDetail}>
          <SettingsDetailContext.Provider value>
            {renderPage(activeDetailPage, {
              embedded: true,
              onBackPage: canDetailBack ? onBack : undefined,
              onPushPage: pushPage,
              activePage: active,
            })}
          </SettingsDetailContext.Provider>
        </View>
      </View>
    )
  }

  // Narrow Level-1 iOS Inset Grouped index (3 groups, 9 rows, no global account card)
  return (
    <View style={styles.flex} pointerEvents={signingOut ? 'none' : 'auto'}>
      <BlurHeaderFrame hasHeaderChip header={<TopBar title={zhCN.settings.title} onBack={signingOut ? undefined : onBack} />}>
        <Screen>
          <View style={[styles.contentColumn, { maxWidth: contentMaxWidth }]}>
            {SIDEBAR_GROUPS.map(group => (
              <View key={group.key}>
                <SectionTitle>{group.title()}</SectionTitle>
                <GroupCard>
                  {group.ids.map((id, index) => {
                    const item = indexItems[id]
                    return (
                      <GroupRow
                        key={id}
                        first={index === 0}
                        icon={item.icon}
                        label={item.label}
                        value={item.value}
                        chevron
                        onPress={() => pushPage(id)}
                      />
                    )
                  })}
                </GroupCard>
              </View>
            ))}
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
    settingsSplit: { flex: 1, flexDirection: 'row', backgroundColor: colors.background },
    settingsSidebar: {
      flexShrink: 0,
      borderRightWidth: 1,
      borderRightColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
    },
    settingsNav: { gap: spacing.xl, paddingTop: spacing.sm, marginHorizontal: -spacing.xs },
    shortNav: { gap: spacing.sm },
    sidebarGroup: { gap: spacing.xxs / 2 },
    sidebarDivider: {
      marginHorizontal: spacing.sm,
      height: 1,
      backgroundColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
    },
    sidebarHeading: { ...type.heading, fontSize: 17, color: colors.muted, paddingHorizontal: spacing.sm, marginBottom: spacing.xxs },
    settingsNavItem: {
      minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: spacing.md,
      paddingHorizontal: spacing.sm, paddingVertical: spacing.xxs, borderRadius: radius.md,
      backgroundColor: colors.background, borderWidth: colors.outlineWidth, borderColor: colors.background,
    },
    settingsNavSelected: { backgroundColor: colors.primarySoft, borderColor: colors.outline },
    settingsNavPressed: { backgroundColor: colors.surfaceStrong },
    sidebarLabel: { ...type.body, flex: 1, color: colors.ink },
    sidebarLabelSelected: { fontWeight: '600', color: colors.primary },
    settingsDetail: { flex: 1, minWidth: 0, backgroundColor: colors.background },
  })
}
