import { useEffect, useState } from 'react'
import * as Application from 'expo-application'
import { copyText } from '../ui/copy-text'
import * as IntentLauncher from 'expo-intent-launcher'
import { ActivityIndicator, BackHandler, Linking, Platform, ScrollView, StyleSheet, Text, View } from 'react-native'
import { ArrowUp, BatteryCharging, Bell, BellRing, Bot, Cable, Check, ChevronDown, ChevronUp, Clock, Copy, Download, ExternalLink, Fingerprint, FolderPen, Globe, Hash, History, Info, KeyRound, Languages, Layers, ListCollapse, LogOut, Network, Palette, PanelTop, RotateCcw, Route, Server, ShieldAlert, ShieldCheck, Smartphone, Terminal, UserRound, Vibrate, X, Zap, type LucideIcon } from 'lucide-react-native'
import { AboutScreen } from './about-screen'
import { DsBotSettingsModal } from './bot/ds-bot-settings-screen'
import { ChatAppearanceScreen } from './chat-appearance-screen'
import { DeviceConnectionInfo } from './device-screens'
import { DiagnosticsScreen } from './diagnostics-screen'
import { ServerProfilesManager } from './server-profiles-sheet'
import { useUpdateCheck } from '../services/app-update'
import { clearDownloads } from '../services/download-cache'
import { browsePreference, useBrowseMemory } from '../services/browse-memory'
import { connectionLogEntries, subscribeConnectionLog } from '../services/connection-log'
import { foregroundService } from '../services/foreground-service'
import { openMembershipPlan, openSettingsUrl } from '../services/membership'
import type { AccountMembership } from '../services/api'
import type { BusySendMode, QuickPromptActionMode } from '../services/storage'
import { useBotTeamStore } from '../state/bot-store'
import { useAppStore } from '../state/store'
import { transportPreferenceOptions, type DefaultPermissionPreset, type DeviceIdentity, type LoginMethod } from '../types'
import { Alert } from '../ui/alert'
import { BlurHeaderFrame, GroupCard, GroupRow, IconButton, Screen, SectionTitle, TopBar } from '../ui/components'
import { SETTINGS_DETAIL_MAX_WIDTH, useResponsiveLayout } from '../ui/responsive'
import { SheetModal } from '../ui/sheet'
import { COLOR_PALETTES, radius, resolveThemePaletteId, spacing, type, type ActivityDockMode } from '../ui/theme'
import { useTheme, type ThemeColors } from '../ui/theme-context'
import { useTransientValue } from '../ui/use-transient-value'
import { Toggle } from '../ui/toggle'
import { useThemedStyles } from '../ui/use-themed-styles'
import { strings as zhCN, type LanguagePreference } from '../locales/i18n'

function loginMethodLabel(method?: LoginMethod): string {
  if (method === 'oauth') return zhCN.setup.oauth
  if (method === 'github-oauth') return zhCN.setup.githubOAuth
  if (method === 'google-oauth') return 'Google'
  if (method === 'qq-oauth') return 'QQ'
  if (method === 'password') return zhCN.setup.passwordMethod
  return zhCN.common.unknown
}

function copySettingsValue(value: string, onCopied?: () => void) {
  void copyText(value).then(
    onCopied,
    () => Alert.alert(zhCN.settings.identityCopyFailed),
  )
}

function AccountMembershipRows({ active, baseUrl, identity }: { active: boolean; baseUrl: string; identity: DeviceIdentity }) {
  const language = useAppStore(state => state.language)
  const [membership, setMembership] = useState<AccountMembership | null>()
  useEffect(() => {
    if (!active) return
    let current = true
    setMembership(undefined)
    void useAppStore.getState().refreshAccountMembership()
      .then(result => { if (current && result !== undefined) setMembership(result) })
      .catch(() => { if (current) setMembership(null) })
    return () => { current = false }
  }, [active, baseUrl, identity])

  const labels = zhCN.settings.membership
  const value = membership === undefined ? labels.loading : membership === null ? zhCN.common.unavailable : labels[membership.status]
  return <>
    <GroupRow
      icon={ShieldCheck}
      label={labels.title}
      value={value}
      accessibilityLabel={`${labels.title} · ${value}`}
      onPress={() => void openMembershipPlan()}
    />
    {membership?.expiresAt !== undefined && (
      <GroupRow icon={Clock} label={labels.expiresAt} value={new Date(membership.expiresAt).toLocaleDateString(language)} />
    )}
  </>
}

type SettingsSection = 'general' | 'chat' | 'bots' | 'permissions' | 'connection' | 'logs' | 'account' | 'about'
type SettingsDetailSubpage = 'language' | 'activityDock' | 'quickPromptAction' | 'busySend'

export function SettingsScreen({
  active = true,
  initialOpenServers = false,
  onServerSwitched,
  onBack,
  onReset,
  onSigningOutChange,
  onOpenAppearance,
  onOpenDiagnostics,
  onOpenAbout,
}: {
  active?: boolean
  initialOpenServers?: boolean
  onServerSwitched?: () => void
  onBack: () => void
  onReset: () => void
  onSigningOutChange?: (busy: boolean) => void
  onOpenAppearance?: () => void
  onOpenDiagnostics?: () => void
  onOpenAbout?: () => void
}) {
  const config = useAppStore(state => state.config)
  const serverProfiles = useAppStore(state => state.serverProfiles)
  const activeServerProfileId = useAppStore(state => state.activeServerProfileId)
  const activeServerProfile = serverProfiles.find(profile => profile.id === activeServerProfileId)
  const serversSummary = serverProfiles.length > 1
    ? `${activeServerProfile?.name ?? ''} (${serverProfiles.length})`.trim()
    : (activeServerProfile?.name ?? zhCN.settings.notConfigured)
  const identity = useAppStore(state => state.identity)
  const account = useAppStore(state => state.account)
  const comfort = useBrowseMemory()
  const preference = useAppStore(state => state.transportPreference)
  const setPreference = useAppStore(state => state.setTransportPreference)
  const languagePreference = useAppStore(state => state.languagePreference)
  const setLanguagePreference = useAppStore(state => state.setLanguagePreference)
  const [languagePickerOpen, setLanguagePickerOpen] = useState(false)
  const currentLanguageLabel = languageOptions().find(o => o.value === languagePreference)?.name ?? zhCN.settings.languageSystem
  const themePreference = useAppStore(state => state.themePreference)
  const { highContrast } = useTheme()
  const { phase: updatePhase, progress: updateProgress, latestVersion, checkForUpdates } = useUpdateCheck()
  const appVersion = Application.nativeApplicationVersion ?? zhCN.common.unavailable
  const buildVersion = Application.nativeBuildVersion
  const versionLabel = buildVersion === null ? appVersion : `${appVersion} (${buildVersion})`
  const showIdentity = (label: string, value?: string) => {
    if (!value) return
    Alert.alert(label, value, [
      { text: zhCN.common.close, style: 'cancel' },
      { text: zhCN.settings.copyIdentity, onPress: () => copySettingsValue(value, () => Alert.alert(zhCN.diagram.copied)) },
    ])
  }
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false)
  const [aboutOpen, setAboutOpen] = useState(false)
  const [appearanceOpen, setAppearanceOpen] = useState(false)
  const [serversOpen, setServersOpen] = useState(Boolean(initialOpenServers))
  const [networkDetailsExpanded, setNetworkDetailsExpanded] = useState(false)
  const [wideNetworkDetailsExpanded, setWideNetworkDetailsExpanded] = useState(false)
  const selectedDeviceId = useAppStore(state => state.selectedDevice?.deviceId)
  const [signingOut, setSigningOut] = useState(false)
  const currentTransportLabel = transportPreferenceOptions().find(option => option.value === preference)?.name ?? zhCN.transport.auto
  const chatAppearance = useAppStore(state => state.chatAppearance)
  const [logCount, setLogCount] = useState(() => connectionLogEntries().length)
  useEffect(() => {
    setLogCount(connectionLogEntries().length)
    return subscribeConnectionLog(() => setLogCount(connectionLogEntries().length))
  }, [])
  const activityDockMode = useAppStore(state => state.activityDockMode)
  const setActivityDockMode = useAppStore(state => state.setActivityDockMode)
  const [activityDockSaving, setActivityDockSaving] = useState(false)
  const [activityDockPickerOpen, setActivityDockPickerOpen] = useState(false)
  const currentActivityDockLabel = activityDockMode === 'cards'
    ? zhCN.settings.activityDockCards
    : activityDockMode === 'hidden'
      ? zhCN.settings.activityDockHidden
      : zhCN.settings.activityDockCompact
  const quickPromptActionMode = useAppStore(state => state.quickPromptActionMode)
  const setQuickPromptActionMode = useAppStore(state => state.setQuickPromptActionMode)
  const [quickPromptActionSaving, setQuickPromptActionSaving] = useState(false)
  const [quickPromptActionPickerOpen, setQuickPromptActionPickerOpen] = useState(false)
  const currentQuickPromptActionLabel = quickPromptActionMode === 'send'
    ? zhCN.settings.quickPromptActionSend
    : zhCN.settings.quickPromptActionFill
  const busySendMode = useAppStore(state => state.busySendMode)
  const setBusySendMode = useAppStore(state => state.setBusySendMode)
  const [busySendSaving, setBusySendSaving] = useState(false)
  const [busySendPickerOpen, setBusySendPickerOpen] = useState(false)
  const currentBusySendLabel = busySendMode === 'steer'
    ? zhCN.settings.busySendSteer
    : zhCN.settings.busySendQueue
  const compactHistory = useAppStore(state => state.compactHistory)
  const setCompactHistory = useAppStore(state => state.setCompactHistory)
  const hapticsEnabled = useAppStore(state => state.hapticsEnabled)
  const setHapticsEnabled = useAppStore(state => state.setHapticsEnabled)
  const [hapticsSaving, setHapticsSaving] = useState(false)
  const [compactSaving, setCompactSaving] = useState(false)
  const statusBarVisible = useAppStore(state => state.statusBarVisible)
  const setStatusBarVisible = useAppStore(state => state.setStatusBarVisible)
  const [statusBarSaving, setStatusBarSaving] = useState(false)
  const defaultPermission = useAppStore(state => state.defaultPermissionPreset)
  const setDefaultPermission = useAppStore(state => state.setDefaultPermissionPreset)
  const [permissionSaving, setPermissionSaving] = useState(false)
  const [dsBotSettingsOpen, setDsBotSettingsOpen] = useState(false)
  const botTeamState = useBotTeamStore(state => state.state)
  const mainBotName = botTeamState?.bots.find(b => b.main)?.name ?? botTeamState?.bots[0]?.name ?? 'Chief'
  const reset = useAppStore(state => state.resetLocalData)
  const signOut = useAppStore(state => state.signOut)
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const { contentMaxWidth, landscape, sheetMaxHeight, splitNav } = useResponsiveLayout()
  const [section, setSection] = useState<SettingsSection>(initialOpenServers ? 'account' : 'general')
  const [sectionResetKey, setSectionResetKey] = useState(0)
  const [detailSubpage, setDetailSubpage] = useState<SettingsDetailSubpage>()
  const detailSubpageOpen = splitNav && (detailSubpage !== undefined || serversOpen)
  useEffect(() => {
    if (!splitNav) {
      setDetailSubpage(undefined)
      return
    }
    setLanguagePickerOpen(false)
    setActivityDockPickerOpen(false)
    setQuickPromptActionPickerOpen(false)
    setBusySendPickerOpen(false)
    setDsBotSettingsOpen(false)
    setAppearanceOpen(false)
    setDiagnosticsOpen(false)
    setAboutOpen(false)
  }, [splitNav])
  useEffect(() => {
    if (!active || (!detailSubpageOpen && !serversOpen)) return
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (serversOpen) {
        setServersOpen(false)
        return true
      }
      setDetailSubpage(undefined)
      return true
    })
    return () => subscription.remove()
  }, [active, detailSubpageOpen, serversOpen])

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

  const toggleHaptics = async (value: boolean) => {
    if (hapticsSaving) return
    setHapticsSaving(true)
    try { await setHapticsEnabled(value) }
    catch { Alert.alert(zhCN.settings.haptics, zhCN.settings.statusBarSaveFailedBody) }
    finally { setHapticsSaving(false) }
  }
  const toggleCompactHistory = async (value: boolean) => {
    if (compactSaving) return
    setCompactSaving(true)
    try { await setCompactHistory(value) }
    catch { Alert.alert(zhCN.settings.compactHistorySaveFailed, zhCN.settings.statusBarSaveFailedBody) }
    finally { setCompactSaving(false) }
  }

  const toggleActivityDockMode = async (value: ActivityDockMode) => {
    if (activityDockSaving || value === activityDockMode) return
    setActivityDockSaving(true)
    try { await setActivityDockMode(value) }
    catch { Alert.alert(zhCN.settings.activityDockModeSaveFailed, zhCN.settings.statusBarSaveFailedBody) }
    finally { setActivityDockSaving(false) }
  }

  const toggleQuickPromptActionMode = async (value: QuickPromptActionMode) => {
    if (quickPromptActionSaving || value === quickPromptActionMode) return
    setQuickPromptActionSaving(true)
    try { await setQuickPromptActionMode(value) }
    catch { Alert.alert(zhCN.settings.quickPromptActionSaveFailed, zhCN.settings.statusBarSaveFailedBody) }
    finally { setQuickPromptActionSaving(false) }
  }

  const toggleBusySendMode = async (value: BusySendMode) => {
    if (busySendSaving || value === busySendMode) return
    setBusySendSaving(true)
    try { await setBusySendMode(value) }
    catch { Alert.alert(zhCN.settings.busySendModeSaveFailed, zhCN.settings.statusBarSaveFailedBody) }
    finally { setBusySendSaving(false) }
  }

  const toggleStatusBar = async (visible: boolean) => {
    if (statusBarSaving) return
    setStatusBarSaving(true)
    try {
      await setStatusBarVisible(visible)
    } catch {
      Alert.alert(zhCN.settings.statusBarSaveFailed, zhCN.settings.statusBarSaveFailedBody)
    } finally {
      setStatusBarSaving(false)
    }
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

  const [clearing, setClearing] = useState(false)
  const [cleared, setCleared] = useTransientValue<boolean>(3000)
  const clearFileCache = async () => {
    if (clearing || signingOut) return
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

  const switchColors = { trackColor: { false: colors.disabled, true: colors.primary }, thumbColor: colors.white } as const
  const inlineSubpageOpen = (diagnosticsOpen && !onOpenDiagnostics) || (aboutOpen && !onOpenAbout) || (appearanceOpen && !onOpenAppearance) || (!splitNav && serversOpen)

  const fontLabel = chatAppearance.fontScale === 'sm' ? zhCN.settings.fontSizeSm
    : chatAppearance.fontScale === 'lg' ? zhCN.settings.fontSizeLg
      : chatAppearance.fontScale === 'xl' ? zhCN.settings.fontSizeXl
        : zhCN.settings.fontSizeMd
  const themeLabel = themePreference === 'light'
    ? zhCN.settings.themeLight
    : themePreference === 'dark'
      ? zhCN.settings.themeDark
      : zhCN.settings.themeSystem
  const appearanceSummary = [
    themeLabel,
    COLOR_PALETTES[resolveThemePaletteId(chatAppearance.accent)].name,
    fontLabel,
    highContrast ? zhCN.settings.highContrast : undefined,
  ].filter(Boolean).join(' · ')

  function settingsPicker<Value extends string>(
    title: string,
    options: ReadonlyArray<{ value: Value; name: string; detail?: string }>,
    selection: Value,
    save: (value: Value) => Promise<void>,
    open: boolean,
    setOpen: (visible: boolean) => void,
  ) {
    return {
      title,
      open,
      setOpen,
      rows: (afterSelection?: () => void) => (
        <GroupCard>
          {options.map((option, index) => {
            const chosen = option.value === selection
            return (
              <GroupRow
                key={option.value}
                first={index === 0}
                label={option.name}
                detail={option.detail}
                selected={chosen}
                chevron={false}
                accessory={chosen ? <Check size={19} color={colors.primary} strokeWidth={2.2} /> : undefined}
                onPress={() => {
                  afterSelection?.()
                  void save(option.value)
                }}
              />
            )
          })}
        </GroupCard>
      ),
    }
  }

  const detailPickers = {
    language: settingsPicker<LanguagePreference>(zhCN.settings.language, languageOptions(), languagePreference, setLanguagePreference,
      languagePickerOpen, setLanguagePickerOpen),
    activityDock: settingsPicker<ActivityDockMode>(zhCN.settings.activityDockMode, [
      { value: 'compact', name: zhCN.settings.activityDockCompact },
      { value: 'cards', name: zhCN.settings.activityDockCards },
      { value: 'hidden', name: zhCN.settings.activityDockHidden },
    ], activityDockMode, toggleActivityDockMode,
      activityDockPickerOpen, setActivityDockPickerOpen),
    quickPromptAction: settingsPicker<QuickPromptActionMode>(zhCN.settings.quickPromptActionMode, [
      { value: 'fill', name: zhCN.settings.quickPromptActionFill },
      { value: 'send', name: zhCN.settings.quickPromptActionSend },
    ], quickPromptActionMode, toggleQuickPromptActionMode,
      quickPromptActionPickerOpen, setQuickPromptActionPickerOpen),
    busySend: settingsPicker<BusySendMode>(zhCN.settings.busySendMode, [
      { value: 'queue', name: zhCN.settings.busySendQueue, detail: zhCN.settings.busySendQueueNote },
      { value: 'steer', name: zhCN.settings.busySendSteer, detail: zhCN.settings.busySendSteerNote },
    ], busySendMode, toggleBusySendMode,
      busySendPickerOpen, setBusySendPickerOpen),
  }
  const detailPicker = splitNav && detailSubpage !== undefined ? detailPickers[detailSubpage] : undefined

  function openSettingsDetail(id: SettingsDetailSubpage) {
    if (splitNav) setDetailSubpage(id)
    else detailPickers[id].setOpen(true)
  }

  const renderPickerSheet = (id: SettingsDetailSubpage) => {
    const picker = detailPickers[id]
    const close = () => picker.setOpen(false)
    return (
      <SheetModal visible={picker.open} onClose={close} sheetStyle={[styles.languageDialog, { maxHeight: sheetMaxHeight }]}>
        <View style={styles.languageHeader}>
          <Text style={styles.languageTitle} accessibilityRole="header">{picker.title}</Text>
          <IconButton label={zhCN.common.close} icon={X} onPress={close} />
        </View>
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.languageList}>
          {picker.rows(close)}
        </ScrollView>
      </SheetModal>
    )
  }

  const languageRow = (
    <GroupRow
      first={splitNav}
      icon={Languages}
      label={zhCN.settings.language}
      value={currentLanguageLabel}
      chevron
      onPress={() => openSettingsDetail('language')}
    />
  )
  const chatRows = (
    <>
      <GroupRow
        first={splitNav}
        icon={Layers}
        label={zhCN.settings.activityDockMode}
        value={currentActivityDockLabel}
        chevron
        onPress={() => openSettingsDetail('activityDock')}
      />
      <GroupRow
        icon={Zap}
        label={zhCN.settings.quickPromptActionMode}
        value={currentQuickPromptActionLabel}
        chevron
        onPress={() => openSettingsDetail('quickPromptAction')}
      />
      <GroupRow
        icon={ArrowUp}
        label={zhCN.settings.busySendMode}
        value={currentBusySendLabel}
        chevron
        onPress={() => openSettingsDetail('busySend')}
      />
    </>
  )
  const statusBarRow = (
    Platform.OS === 'android' && (
      <GroupRow
        icon={PanelTop}
        label={zhCN.settings.statusBar}
        accessory={<Toggle accessibilityLabel={zhCN.settings.statusBar} value={statusBarVisible} disabled={statusBarSaving}
          onValueChange={visible => void toggleStatusBar(visible)} {...switchColors} />}
      />
    )
  )
  const comfortRows = (
    <>
      <GroupRow
        first
        icon={History}
        label={zhCN.comfort.resume}
        accessory={<Toggle accessibilityLabel={zhCN.comfort.resume} value={comfort.resume}
          onValueChange={resume => browsePreference({ resume })} {...switchColors} />}
      />
      <GroupRow
        icon={ListCollapse}
        label={zhCN.settings.compactHistory}
        detail={zhCN.settings.compactHistoryNote}
        accessory={<Toggle accessibilityLabel={zhCN.settings.compactHistory} value={compactHistory}
          disabled={compactSaving} onValueChange={value => void toggleCompactHistory(value)} {...switchColors} />}
      />
      <GroupRow
        icon={Vibrate}
        label={zhCN.settings.haptics}
        detail={zhCN.settings.hapticsNote}
        accessory={<Toggle accessibilityLabel={zhCN.settings.haptics} value={hapticsEnabled} haptic={false}
          disabled={hapticsSaving} onValueChange={value => void toggleHaptics(value)} {...switchColors} />}
      />
      <GroupRow
        icon={Bell}
        label={zhCN.comfort.notifications}
        detail={zhCN.comfort.notificationsNote}
        accessory={<Toggle accessibilityLabel={zhCN.comfort.notifications} value={comfort.notifications}
          onValueChange={notifications => browsePreference({ notifications })} {...switchColors} />}
      />
      <GroupRow
        icon={BellRing}
        label={zhCN.comfort.systemNotifications}
        accessory={<ExternalLink size={17} color={colors.subtle} />}
        onPress={() => void openNotificationSettings()}
      />
      {Platform.OS === 'android' && (
        <GroupRow
          icon={BatteryCharging}
          label={zhCN.comfort.batteryOptimization}
          detail={zhCN.comfort.batteryOptimizationDescription}
          accessory={<ExternalLink size={17} color={colors.subtle} />}
          onPress={async () => {
            const ok = await foregroundService.requestIgnoreBatteryOptimizations()
            if (!ok) {
              Alert.alert(
                zhCN.comfort.batteryOptimization,
                zhCN.comfort.batteryOptimizationFailed,
              )
            }
          }}
        />
      )}
    </>
  )
  const permissionRows = (
    <>
      <GroupCard>
        <View accessibilityRole="radiogroup">
          {([
            { value: 'default', name: zhCN.settings.defaultPermissionHost, description: zhCN.settings.defaultPermissionHostDescription, icon: ShieldCheck },
            { value: 'workspace-write', name: zhCN.chat.permissionWorkspaceWrite, description: zhCN.chat.permissionWorkspaceWriteDescription, icon: FolderPen },
            { value: 'danger-full-access', name: zhCN.chat.permissionFullAccess, description: zhCN.chat.permissionFullAccessDescription, icon: ShieldAlert },
          ] satisfies Array<{ value: DefaultPermissionPreset; name: string; description: string; icon: LucideIcon }>).map((option, index) => {
            const chosen = option.value === defaultPermission
            return (
              <GroupRow
                key={option.value}
                first={index === 0}
                icon={option.icon}
                label={option.name}
                detail={option.description}
                selected={chosen}
                chevron={false}
                disabled={permissionSaving}
                accessory={chosen ? <Check size={19} color={colors.primary} strokeWidth={2.2} /> : undefined}
                onPress={() => pickDefaultPermission(option.value)}
              />
            )
          })}
        </View>
      </GroupCard>
      <Text style={styles.preferenceNote}>{zhCN.settings.defaultPermissionNote}</Text>
    </>
  )
  const transportAndIdentity = (
    <View style={styles.expandedDetailsWrap}>
      <Text style={styles.subSectionLabel}>{zhCN.settings.transport}</Text>
      <GroupCard>
        {transportPreferenceOptions().map((option, index) => {
          const chosen = option.value === preference
          return (
            <GroupRow
              key={option.value}
              first={index === 0}
              icon={option.value === 'auto' ? Route : option.value === 'turn' ? Network : Server}
              label={option.name}
              detail={option.description}
              selected={chosen}
              chevron={false}
              accessory={chosen ? <Check size={19} color={colors.primary} strokeWidth={2.2} /> : undefined}
              onPress={() => void setPreference(option.value)}
            />
          )
        })}
      </GroupCard>
      <Text style={styles.preferenceNote}>{zhCN.settings.transportNote}</Text>

      <Text style={styles.subSectionLabel}>{zhCN.settings.identity}</Text>
      <GroupCard>
        <GroupRow first icon={Smartphone} label={zhCN.settings.thisPhone} value={identity?.name ?? zhCN.settings.androidDevice} onPress={() => showIdentity(zhCN.settings.thisPhone, identity?.name)} disabled={!identity?.name} />
        <GroupRow icon={Hash} label={zhCN.settings.deviceId} value={identity?.deviceId ?? zhCN.common.unavailable} onPress={() => showIdentity(zhCN.settings.deviceId, identity?.deviceId)} disabled={!identity?.deviceId} />
        <GroupRow icon={Fingerprint} label={zhCN.settings.publicKey} value={identity?.publicKey || zhCN.common.unavailable} onPress={() => showIdentity(zhCN.settings.publicKey, identity?.publicKey)} disabled={!identity?.publicKey} />
      </GroupCard>
      <Text style={styles.preferenceNote}>{zhCN.settings.identityHint}</Text>
      <Text style={styles.preferenceNote}>{zhCN.settings.keyNote}</Text>
    </View>
  )
  const accountRows = (
    <GroupCard>
      <GroupRow
        first
        icon={Server}
        label={zhCN.serverProfiles.manageTitle}
        value={serversSummary}
        chevron
        onPress={() => {
          setDetailSubpage(undefined)
          setServersOpen(true)
        }}
      />
      <GroupRow
        icon={Globe}
        label={zhCN.settings.server}
        value={config?.baseUrl.replace(/^https?:\/\//, '') ?? zhCN.settings.notConfigured}
        onPress={config === undefined ? undefined : () => void openSettingsUrl(config.baseUrl)}
      />
      <GroupRow
        icon={UserRound}
        label={zhCN.settings.account}
        value={account ?? zhCN.settings.notSignedIn}
        accessibilityLabel={account === undefined ? undefined : `${zhCN.settings.account} · ${zhCN.settings.copyIdentity}`}
        accessory={account === undefined ? undefined : <Copy size={18} color={colors.muted} />}
        onPress={account === undefined ? undefined : () => copySettingsValue(account)}
      />
      {account !== undefined && config !== undefined && identity !== undefined && (
        <AccountMembershipRows key={JSON.stringify([config.baseUrl, account, identity.deviceId])} active={active} baseUrl={config.baseUrl} identity={identity} />
      )}
      <GroupRow icon={KeyRound} label={zhCN.settings.loginMethod} value={loginMethodLabel(config?.loginMethod)} />
      <GroupRow icon={Cable} label={zhCN.settings.protocol} value="DSH Remote v1" />
    </GroupCard>
  )
  const updateRow = (
    <GroupRow
      first
      icon={Download}
      label={zhCN.settings.checkUpdates}
      detail={
        updatePhase === 'checking'
          ? zhCN.settings.checkingUpdates
          : updatePhase === 'downloading'
            ? updateProgress === null
              ? zhCN.settings.downloadingUpdate
              : `${zhCN.settings.downloadingUpdate} ${updateProgress}%`
            : latestVersion !== null
              ? `${zhCN.settings.updateFoundTitle} v${latestVersion}`
              : undefined
      }
      value={versionLabel}
      disabled={updatePhase !== 'idle'}
      chevron={updatePhase === 'idle'}
      accessory={updatePhase !== 'idle' ? <ActivityIndicator size="small" color={colors.muted} /> : undefined}
      onPress={() => void checkForUpdates()}
    />
  )
  const signOutRows = (
    <GroupCard style={styles.signOutCard}>
      <GroupRow first icon={Download} label={zhCN.tools.clearDownloads} chevron={false}
        detail={cleared ? zhCN.tools.downloadsCleared : zhCN.tools.clearDownloadsBody}
        disabled={signingOut || clearing || cleared} onPress={clearFileCache} />
      <GroupRow icon={LogOut} label={zhCN.settings.signOut} danger chevron={false} disabled={signingOut} onPress={confirmSignOut} />
      <GroupRow icon={RotateCcw} label={zhCN.settings.resetLocal} danger chevron={false} disabled={signingOut} onPress={confirmReset} />
    </GroupCard>
  )

  const sections: Record<SettingsSection, { label: string; icon: LucideIcon }> = {
    general: { label: `${zhCN.settings.general} · ${zhCN.settings.appearance}`, icon: Palette },
    chat: { label: `${zhCN.settings.chat} · ${zhCN.comfort.continueWork}`, icon: Layers },
    bots: { label: zhCN.bots.dsBotSettings, icon: Bot },
    permissions: { label: zhCN.settings.defaultPermission, icon: ShieldCheck },
    connection: { label: zhCN.devices.secureConnection, icon: Network },
    logs: { label: zhCN.settings.connectionLog, icon: Terminal },
    account: { label: zhCN.settings.accountAndServer, icon: UserRound },
    about: { label: zhCN.settings.about, icon: Info },
  }
  const sectionTitle = sections[section].label
  const wideSettings = splitNav && (
    <View style={styles.settingsSplit}>
      <View style={styles.settingsSidebar}>
        <BlurHeaderFrame inset hasHeaderChip header={<TopBar title={zhCN.settings.title} onBack={signingOut ? undefined : onBack} />}>
          <Screen>
            <View style={styles.settingsNav}>
              {(Object.keys(sections) as SettingsSection[]).map(id => {
                const selected = id === section
                return (
                  <View key={id} style={[styles.settingsNavItem, selected && styles.settingsNavSelected]}>
                    <GroupRow first icon={sections[id].icon} label={sections[id].label} selected={selected}
                      chevron={false} onPress={() => {
                        setDetailSubpage(undefined)
                        setServersOpen(false)
                        setSectionResetKey(value => value + 1)
                        setSection(id)
                      }} />
                  </View>
                )
              })}
            </View>
          </Screen>
        </BlurHeaderFrame>
      </View>
      <View style={styles.settingsDetail}>
        <View
          style={styles.flex}
          pointerEvents={detailSubpageOpen ? 'none' : 'auto'}
          accessibilityElementsHidden={detailSubpageOpen}
          importantForAccessibility={detailSubpageOpen ? 'no-hide-descendants' : 'auto'}
        >
          {section === 'general' && (
            <ChatAppearanceScreen active={active && !detailSubpageOpen} onBack={onBack} embeddedTitle={sectionTitle} sectionResetKey={sectionResetKey}>
              <GroupCard style={styles.settingsGeneralRows}>
                {languageRow}
                {statusBarRow}
              </GroupCard>
            </ChatAppearanceScreen>
          )}
          {section === 'bots' && (
            <DsBotSettingsModal visible embeddedTitle={sectionTitle} sectionResetKey={sectionResetKey} active={active} onClose={onBack} />
          )}
          {section === 'logs' && <DiagnosticsScreen embedded onBack={onBack} />}
          {section === 'about' && <AboutScreen embedded onBack={onBack} />}
          {(section === 'chat' || section === 'permissions' || section === 'connection') && (
            <BlurHeaderFrame inset header={<TopBar title={sectionTitle} />}>
              <Screen key={section}>
                <View style={styles.settingsDetailColumn}>
                  {section === 'chat' && (
                    <>
                      <GroupCard>{chatRows}</GroupCard>
                      <SectionTitle>{zhCN.comfort.continueWork}</SectionTitle>
                      <GroupCard>{comfortRows}</GroupCard>
                      {comfort.error !== undefined && <Text style={styles.preferenceError} accessibilityRole="alert">{comfort.error}</Text>}
                    </>
                  )}
                  {section === 'permissions' && permissionRows}
                  {section === 'connection' && (
                    <>
                      <GroupCard>
                        <GroupRow first icon={Network} label={zhCN.devices.networkDetails} value={currentTransportLabel}
                          chevron={false} accessory={wideNetworkDetailsExpanded
                            ? <ChevronUp size={18} color={colors.subtle} /> : <ChevronDown size={18} color={colors.subtle} />}
                          onPress={() => setWideNetworkDetailsExpanded(value => !value)} />
                      </GroupCard>
                      {wideNetworkDetailsExpanded && <DeviceConnectionInfo deviceId={selectedDeviceId} />}
                      {transportAndIdentity}
                    </>
                  )}
                </View>
              </Screen>
            </BlurHeaderFrame>
          )}
          {/* Keep the membership request mounted when switching settings sections. */}
          <View style={section === 'account' ? styles.flex : styles.settingsHidden}>
            <BlurHeaderFrame inset header={<TopBar title={sections.account.label} />}>
              <Screen>
                <View style={styles.settingsDetailColumn}>
                  {accountRows}
                  <GroupCard style={styles.settingsGap}>{updateRow}</GroupCard>
                  {signOutRows}
                </View>
              </Screen>
            </BlurHeaderFrame>
          </View>
        </View>
        {serversOpen ? (
          <View style={styles.settingsDetailSubpage}>
            <BlurHeaderFrame inset hasHeaderChip header={<TopBar title={zhCN.serverProfiles.manageTitle} onBack={() => setServersOpen(false)} />}>
              <Screen key="servers">
                <View style={styles.settingsDetailColumn}>
                  <ServerProfilesManager
                    onSwitched={outcome => {
                      setServersOpen(false)
                      if (outcome === 'switched') onServerSwitched?.()
                    }}
                  />
                </View>
              </Screen>
            </BlurHeaderFrame>
          </View>
        ) : detailPicker !== undefined && (
          <View style={styles.settingsDetailSubpage}>
            <BlurHeaderFrame inset hasHeaderChip header={<TopBar title={detailPicker.title} onBack={() => setDetailSubpage(undefined)} />}>
              <Screen key={detailSubpage}>
                <View style={styles.settingsDetailColumn}>{detailPicker.rows()}</View>
              </Screen>
            </BlurHeaderFrame>
          </View>
        )}
      </View>
    </View>
  )

  return (
    <View style={styles.flex}>
      <View
        style={styles.flex}
        pointerEvents={inlineSubpageOpen || signingOut ? 'none' : 'auto'}
        accessibilityElementsHidden={inlineSubpageOpen}
        importantForAccessibility={inlineSubpageOpen ? 'no-hide-descendants' : 'auto'}
      >
      {splitNav ? wideSettings : (
      <BlurHeaderFrame header={<TopBar title={zhCN.settings.title} onBack={signingOut ? undefined : onBack} />}>
        <Screen>
          <View style={[styles.contentColumn, landscape && { maxWidth: contentMaxWidth }]}>
            <SectionTitle>{zhCN.settings.general}</SectionTitle>
            <GroupCard>
              <GroupRow
                first
                icon={Palette}
                label={zhCN.settings.appearance}
                value={appearanceSummary}
                chevron
                onPress={() => {
                  if (onOpenAppearance) onOpenAppearance()
                  else setAppearanceOpen(true)
                }}
              />
              {languageRow}
              {chatRows}
              {statusBarRow}
            </GroupCard>

            <SectionTitle>{zhCN.comfort.continueWork}</SectionTitle>
            <GroupCard>
              {comfortRows}
              <GroupRow
                icon={Bot}
                label={zhCN.bots.dsBotSettings}
                detail={
                  botTeamState
                    ? zhCN.bots.dsBotSettingsSummary(mainBotName, botTeamState.bots.length)
                    : zhCN.bots.dsBotSettingsDisconnected
                }
                chevron
                onPress={() => setDsBotSettingsOpen(true)}
              />
            </GroupCard>
            {comfort.error !== undefined && <Text style={styles.preferenceError} accessibilityRole="alert">{comfort.error}</Text>}

            <SectionTitle>{zhCN.settings.defaultPermission}</SectionTitle>
            {permissionRows}

            <SectionTitle>{zhCN.devices.secureConnection}</SectionTitle>
            <GroupCard>
              <GroupRow
                first
                icon={Network}
                label={zhCN.devices.networkDetails}
                value={currentTransportLabel}
                chevron={false}
                accessory={networkDetailsExpanded
                  ? <ChevronUp size={18} color={colors.subtle} />
                  : <ChevronDown size={18} color={colors.subtle} />}
                onPress={() => setNetworkDetailsExpanded(prev => !prev)}
              />
              <GroupRow
                icon={Terminal}
                label={zhCN.settings.connectionLog}
                detail={zhCN.settings.diagnosticsLead}
                value={zhCN.settings.logLineCount(logCount)}
                chevron
                onPress={() => {
                  if (onOpenDiagnostics) onOpenDiagnostics()
                  else setDiagnosticsOpen(true)
                }}
              />
            </GroupCard>
            {networkDetailsExpanded && transportAndIdentity}

            <SectionTitle>{zhCN.settings.accountAndServer}</SectionTitle>
            {accountRows}

            <GroupCard style={styles.settingsGap}>
              {updateRow}
              <GroupRow
                icon={Info}
                label={zhCN.settings.about}
                detail={zhCN.settings.aboutLead}
                chevron
                onPress={() => {
                  if (onOpenAbout) onOpenAbout()
                  else setAboutOpen(true)
                }}
              />
            </GroupCard>

            {signOutRows}
          </View>
        </Screen>
      </BlurHeaderFrame>
      )}
      {renderPickerSheet('language')}
      {(!splitNav || dsBotSettingsOpen) && <DsBotSettingsModal visible={dsBotSettingsOpen} onClose={() => setDsBotSettingsOpen(false)} />}
      {renderPickerSheet('activityDock')}
      {renderPickerSheet('quickPromptAction')}
      {renderPickerSheet('busySend')}
      </View>
      {diagnosticsOpen && !onOpenDiagnostics && (
        <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.background, zIndex: 20 }]}>
          <DiagnosticsScreen onBack={() => setDiagnosticsOpen(false)} />
        </View>
      )}
      {aboutOpen && !onOpenAbout && (
        <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.background, zIndex: 20 }]}>
          <AboutScreen onBack={() => setAboutOpen(false)} />
        </View>
      )}
      {appearanceOpen && !onOpenAppearance && (
        <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.background, zIndex: 20 }]}>
          <ChatAppearanceScreen active={active && appearanceOpen} onBack={() => setAppearanceOpen(false)} />
        </View>
      )}
      {!splitNav && serversOpen && (
        <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.background, zIndex: 20 }]}>
          <BlurHeaderFrame header={<TopBar title={zhCN.serverProfiles.manageTitle} onBack={() => setServersOpen(false)} />}>
            <Screen>
              <View style={[styles.contentColumn, landscape && { maxWidth: contentMaxWidth }]}>
                <ServerProfilesManager
                  onSwitched={outcome => {
                    setServersOpen(false)
                    if (outcome === 'switched') onServerSwitched?.()
                  }}
                />
              </View>
            </Screen>
          </BlurHeaderFrame>
        </View>
      )}
    </View>
  )
}

function languageOptions(): Array<{ value: LanguagePreference; name: string }> {
  return [
    { value: 'system', name: zhCN.settings.languageSystem },
    { value: 'zh-CN', name: zhCN.settings.languageChinese },
    { value: 'en-US', name: zhCN.settings.languageEnglish },
    { value: 'ja-JP', name: '日本語' },
    { value: 'zh-TW', name: '繁體中文' },
    { value: 'es-ES', name: 'Español' },
    { value: 'de-DE', name: 'Deutsch' },
    { value: 'fr-FR', name: 'Français' },
    { value: 'ru-RU', name: 'Русский' },
    { value: 'uk-UA', name: 'Українська' },
    { value: 'pt-BR', name: 'Português (Brasil)' },
  ]
}

function createStyles(colors: ThemeColors) {
  return StyleSheet.create({
    flex: { flex: 1, backgroundColor: colors.background },
    // Reading cap for wide landscape tablets; the live width style is applied by
    // the screens that opt in (portrait phones never exceed the cap).
    contentColumn: { width: '100%', alignSelf: 'center' },
    settingsSplit: { flex: 1, flexDirection: 'row' },
    settingsSidebar: { width: 300, borderRightWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth, borderRightColor: colors.outlineWidth > 0 ? colors.outline : colors.separator },
    settingsNav: { paddingTop: spacing.sm, gap: spacing.xs },
    settingsNavItem: { borderRadius: radius.md, overflow: 'hidden' },
    settingsNavSelected: { backgroundColor: colors.primarySoft, borderWidth: colors.outlineWidth, borderColor: colors.outline },
    settingsDetail: { flex: 1, minWidth: 0 },
    settingsDetailSubpage: { ...StyleSheet.absoluteFill, backgroundColor: colors.background },
    settingsDetailColumn: { width: '100%', maxWidth: SETTINGS_DETAIL_MAX_WIDTH, alignSelf: 'center' },
    settingsHidden: { display: 'none' },
    settingsGeneralRows: { marginBottom: spacing.lg },
    preferenceError: { ...type.caption, color: colors.danger },
    preferenceNote: { ...type.caption, fontSize: 13, lineHeight: 18, color: colors.muted, marginTop: spacing.xs, paddingHorizontal: spacing.md },
    settingsGap: { marginTop: spacing.sm },
    expandedDetailsWrap: { marginTop: spacing.xs },
    subSectionLabel: { ...type.caption, fontSize: 13, fontWeight: '600', color: colors.muted, marginTop: spacing.md, marginBottom: spacing.xs, paddingLeft: spacing.md },
    signOutCard: { marginTop: spacing.xxl },
    languageDialog: {
      paddingHorizontal: spacing.lg,
      paddingTop: 0,
      gap: spacing.md,
    },
    languageHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingLeft: spacing.xs },
    languageTitle: { ...type.heading, fontSize: 18, color: colors.ink, fontWeight: '700' },
    languageList: { paddingBottom: spacing.md },
  })
}
