import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native'
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  Puzzle,
  RefreshCw,
  Settings,
  WifiOff,
  X,
} from 'lucide-react-native'
import { strings } from '../locales/i18n'
import { createModalActionQueue } from '../screens/chat/modal-action-queue'
import { browseScope, getCachedPluginAccess } from '../services/browse-memory'
import { loadPluginInventory, setPluginEnabled, type PluginBundleView } from '../services/plugin-inventory'
import { useBotTeamStore } from '../state/bot-store'
import { useGrindStore } from '../state/grind-store'
import { useAppStore } from '../state/store'
import { Alert } from '../ui/alert'
import { GroupCard, IconButton } from '../ui/components'
import { copyText } from '../ui/copy-text'
import { SheetModal } from '../ui/sheet'
import { radius, spacing, type } from '../ui/theme'
import { useTheme, type ThemeColors } from '../ui/theme-context'
import { useThemedStyles } from '../ui/use-themed-styles'
import {
  partitionLauncherPlugins,
  resolveLauncherPlugins,
  resolvePluginSwitchOutcome,
  type PluginSwitchOutcome,
  type ResolvedLauncherPlugin,
} from './readiness'
import { getWorkspacePlugin, resolvePluginStatusLabel } from './registry'
import type { DrawerMode, WorkspacePluginId } from './types'

export interface ExtensionsLauncherSheetProps {
  visible: boolean
  onClose: () => void
  activeDrawerMode: DrawerMode
  activePluginId?: WorkspacePluginId
  splitNav: boolean
  onSwitchOutcome: (outcome: PluginSwitchOutcome) => void
  onBackToAgent: () => void
  onOpenPluginSettings: (pluginId: WorkspacePluginId) => void
  onOpenHostPlugins: () => void
}

/**
 * Bottom sheet (adaptive dialog on wide screens) listing third-party workspace
 * plugins for the connected Host, with live status, one-tap enable, install
 * guides, and quick links to Host plugin management.
 */
export function ExtensionsLauncherSheet({
  visible,
  onClose,
  activeDrawerMode,
  activePluginId,
  splitNav,
  onSwitchOutcome,
  onBackToAgent,
  onOpenPluginSettings,
  onOpenHostPlugins,
}: ExtensionsLauncherSheetProps) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const connected = useAppStore(state => state.connection.phase === 'connected')
  const hostPluginAccess = useAppStore(state => state.hostPluginAccess)
  const hostPluginRouteSupported = useAppStore(state => state.hostPluginRouteSupported)
  const hostGrindPluginSupported = useAppStore(state => state.hostGrindPluginSupported)
  const refreshPluginAccess = useAppStore(state => state.refreshPluginAccess)
  const scope = useAppStore(browseScope)
  const botState = useBotTeamStore(state => state.state)
  // Subscribe to Grind state so live summary & pending badges re-render immediately.
  useGrindStore(state => state.lastSyncedAt)
  useGrindStore(state => state.pendingCount)

  const [inventoryBundles, setInventoryBundles] = useState<readonly PluginBundleView[]>()
  const [refreshing, setRefreshing] = useState(false)
  const [enablingId, setEnablingId] = useState<WorkspacePluginId>()
  const [discoverableOpen, setDiscoverableOpen] = useState(false)
  const [expandedGuideId, setExpandedGuideId] = useState<WorkspacePluginId>()
  const [copiedId, setCopiedId] = useState<WorkspacePluginId>()

  const modalQueueRef = useRef<ReturnType<typeof createModalActionQueue> | null>(null)
  if (modalQueueRef.current === null) {
    modalQueueRef.current = createModalActionQueue(Platform.OS === 'ios')
  }

  useEffect(() => {
    return () => {
      modalQueueRef.current?.cancel()
    }
  }, [])

  const refreshAll = useCallback(async () => {
    if (!connected) return
    setRefreshing(true)
    try {
      await Promise.allSettled([
        refreshPluginAccess(),
        loadPluginInventory().then(inv => setInventoryBundles(inv.bundles)).catch(() => undefined),
        useBotTeamStore.getState().refresh(true),
        hostGrindPluginSupported ? useGrindStore.getState().refreshOverview(true) : Promise.resolve(),
      ])
    } finally {
      setRefreshing(false)
    }
  }, [connected, hostGrindPluginSupported, refreshPluginAccess])

  useEffect(() => {
    if (visible && connected) {
      void refreshAll()
    }
  }, [visible, connected, refreshAll])

  const cachedPluginAccess = scope ? getCachedPluginAccess(scope) : undefined

  const { installed, discoverable } = useMemo(() => {
    const resolved = resolveLauncherPlugins({
      connected,
      pluginAccess: hostPluginAccess,
      cachedPluginAccess,
      pluginRouteSupported: hostPluginRouteSupported,
      botStateLoaded: botState !== undefined,
      inventoryBundles,
    })
    return partitionLauncherPlugins(resolved)
  }, [connected, hostPluginAccess, cachedPluginAccess, hostPluginRouteSupported, botState, inventoryBundles])

  const handleEnable = useCallback(async (entry: ResolvedLauncherPlugin) => {
    if (!connected || enablingId !== undefined) return
    setEnablingId(entry.metadata.id)
    try {
      const application = await setPluginEnabled('bundle', entry.metadata.packageName, true)
      if (application === 'restart-required') {
        Alert.alert(strings.plugins.title, strings.plugins.restartRequired)
      } else if (application === 'overridden') {
        Alert.alert(strings.plugins.title, strings.plugins.overridden)
      } else if (application === 'cancelled') {
        Alert.alert(strings.plugins.title, strings.plugins.cancelled)
      }
      await refreshAll()
    } catch (cause) {
      Alert.alert(strings.extensions.enableFailed, cause instanceof Error ? cause.message : '')
    } finally {
      setEnablingId(undefined)
    }
  }, [connected, enablingId, refreshAll])

  const handleSelectPlugin = useCallback((entry: ResolvedLauncherPlugin) => {
    const plugin = getWorkspacePlugin(entry.metadata.id)
    const outcome = resolvePluginSwitchOutcome({
      pluginId: entry.metadata.id,
      layout: entry.metadata.layout,
      splitNav,
      readiness: entry.readiness,
      supportsOffline: entry.metadata.supportsOffline,
    })
    if (outcome.kind === 'show-install-guide') {
      setDiscoverableOpen(true)
      setExpandedGuideId(current => (current === entry.metadata.id ? undefined : entry.metadata.id))
      return
    }
    if (outcome.kind === 'blocked-offline') {
      Alert.alert(plugin.title, strings.extensions.offlineBlocked(plugin.title))
      return
    }
    onClose()
    onSwitchOutcome(outcome)
  }, [splitNav, onClose, onSwitchOutcome])

  const handleCopyInstallCommand = useCallback((pluginId: WorkspacePluginId, command: string) => {
    void copyText(command).then(() => {
      setCopiedId(pluginId)
      setTimeout(() => {
        setCopiedId(current => (current === pluginId ? undefined : current))
      }, 1800)
    })
  }, [])

  const inPluginMode = activeDrawerMode !== 'agent' || activePluginId !== undefined

  return (
    <SheetModal
      visible={visible}
      onClose={onClose}
      onDismiss={() => modalQueueRef.current?.onDismiss()}
      sheetStyle={styles.sheet}
    >
      <View style={styles.header}>
        <View style={styles.headerTitleRow}>
          <Text style={styles.headerTitle}>{strings.extensions.title}</Text>
          {!connected && (
            <View style={styles.offlineChip}>
              <WifiOff size={12} color={colors.muted} />
              <Text style={styles.offlineChipText}>{strings.extensions.offlineBadge}</Text>
            </View>
          )}
        </View>
        <View style={styles.headerActions}>
          {connected && (
            <IconButton
              dense
              label={strings.extensions.refresh}
              icon={RefreshCw}
              disabled={refreshing}
              onPress={() => void refreshAll()}
            />
          )}
          <IconButton dense label={strings.common.close} icon={X} onPress={onClose} />
        </View>
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        {!connected && (
          <View style={styles.offlineBanner}>
            <WifiOff size={15} color={colors.muted} />
            <Text style={styles.offlineBannerText}>{strings.extensions.offlineBanner}</Text>
          </View>
        )}

        {installed.length > 0 && (
          <View style={styles.section}>
            <Text style={styles.sectionLabel}>{strings.extensions.installedSection}</Text>
            <GroupCard>
              {installed.map((entry, index) => {
                const plugin = getWorkspacePlugin(entry.metadata.id)
                const isActive = activeDrawerMode === entry.metadata.id || activePluginId === entry.metadata.id
                const pendingCount = plugin.getPendingCount()
                const liveSummary = entry.readiness === 'ready' || (entry.readiness === 'offline' && entry.metadata.supportsOffline)
                  ? plugin.getLiveSummary()
                  : undefined
                const statusLabel = resolvePluginStatusLabel(entry.readiness, entry.metadata.supportsOffline)
                const subtitle = liveSummary ? `${liveSummary} · ${statusLabel}` : statusLabel
                const isEnabling = enablingId === entry.metadata.id

                return (
                  <View
                    key={entry.metadata.id}
                    style={[
                      styles.pluginRowContainer,
                      index > 0 && styles.pluginRowDivider,
                      isActive && styles.pluginRowActive,
                    ]}
                  >
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`${plugin.title} · ${subtitle}${pendingCount > 0 ? ` · ${strings.extensions.pendingCount(pendingCount)}` : ''}`}
                      accessibilityState={{ selected: isActive }}
                      onPress={() => handleSelectPlugin(entry)}
                      style={({ pressed }) => [styles.pluginRowMain, pressed && styles.pluginRowPressed]}
                    >
                      <View style={styles.pluginIconWrap}>{plugin.renderIcon(26)}</View>
                      <View style={styles.pluginCopy}>
                        <View style={styles.pluginTitleRow}>
                          <Text numberOfLines={1} style={styles.pluginTitle}>
                            {plugin.title}
                          </Text>
                          {isActive && (
                            <View style={styles.activePill}>
                              <Check size={12} color={colors.primary} strokeWidth={2.4} />
                              <Text style={styles.activePillText}>{strings.extensions.activePill}</Text>
                            </View>
                          )}
                          {pendingCount > 0 && (
                            <View style={styles.pendingPill}>
                              <Text style={styles.pendingPillText}>
                                {pendingCount > 99 ? '99+' : String(pendingCount)}
                              </Text>
                            </View>
                          )}
                        </View>
                        <Text numberOfLines={2} style={styles.pluginSubtitle}>
                          {subtitle}
                        </Text>
                      </View>
                    </Pressable>

                    <View style={styles.pluginTrailing}>
                      {entry.canEnableFromHost && (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={strings.extensions.enableAction}
                          disabled={isEnabling}
                          onPress={() => void handleEnable(entry)}
                          style={({ pressed }) => [styles.enableButton, pressed && styles.enableButtonPressed]}
                        >
                          {isEnabling ? (
                            <ActivityIndicator size="small" color={colors.primary} />
                          ) : (
                            <Text style={styles.enableButtonText}>{strings.extensions.enableAction}</Text>
                          )}
                        </Pressable>
                      )}
                      {entry.metadata.hasSettings && (
                        <IconButton
                          dense
                          label={strings.extensions.openSettings(plugin.title)}
                          icon={Settings}
                          onPress={() => modalQueueRef.current?.run(onClose, () => onOpenPluginSettings(entry.metadata.id))}
                        />
                      )}
                    </View>
                  </View>
                )
              })}
            </GroupCard>
          </View>
        )}

        {discoverable.length > 0 && (
          <View style={styles.section}>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: discoverableOpen }}
              onPress={() => setDiscoverableOpen(open => !open)}
              style={styles.collapsibleHeader}
            >
              <Text style={styles.sectionLabel}>{strings.extensions.discoverableSection}</Text>
              {discoverableOpen ? (
                <ChevronUp size={16} color={colors.muted} />
              ) : (
                <ChevronDown size={16} color={colors.muted} />
              )}
            </Pressable>

            {discoverableOpen && (
              <GroupCard>
                {discoverable.map((entry, index) => {
                  const plugin = getWorkspacePlugin(entry.metadata.id)
                  const expanded = expandedGuideId === entry.metadata.id
                  const copied = copiedId === entry.metadata.id
                  return (
                    <View key={entry.metadata.id} style={index > 0 ? styles.pluginRowDivider : undefined}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityState={{ expanded }}
                        onPress={() => setExpandedGuideId(current => (current === entry.metadata.id ? undefined : entry.metadata.id))}
                        style={({ pressed }) => [styles.discoverableRow, pressed && styles.pluginRowPressed]}
                      >
                        <View style={styles.pluginIconWrap}>{plugin.renderIcon(24)}</View>
                        <View style={styles.pluginCopy}>
                          <View style={styles.pluginTitleRow}>
                            <Text numberOfLines={1} style={styles.pluginTitle}>{plugin.title}</Text>
                            <View style={styles.notInstalledPill}>
                              <Text style={styles.notInstalledPillText}>{strings.extensions.notInstalledPill}</Text>
                            </View>
                          </View>
                          <Text numberOfLines={2} style={styles.pluginSubtitle}>{plugin.getDescription()}</Text>
                        </View>
                        {expanded ? (
                          <ChevronUp size={18} color={colors.subtle} />
                        ) : (
                          <ChevronDown size={18} color={colors.subtle} />
                        )}
                      </Pressable>

                      {expanded && (
                        <View style={styles.installGuideCard}>
                          <Text style={styles.installGuideTitle}>
                            {strings.extensions.installGuideTitle(plugin.title)}
                          </Text>
                          <View style={styles.installMetaRow}>
                            <Text style={styles.installMetaLabel}>{strings.extensions.installGuidePackage}</Text>
                            <Text style={styles.installMetaValue} selectable>{entry.metadata.packageName}</Text>
                          </View>
                          <Text style={styles.installMetaLabel}>{strings.extensions.installGuideCommand}</Text>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={strings.extensions.installGuideCopy}
                            onPress={() => handleCopyInstallCommand(entry.metadata.id, entry.metadata.installCommand)}
                            style={({ pressed }) => [styles.commandBox, pressed && styles.enableButtonPressed]}
                          >
                            <Text style={styles.commandText} selectable>{entry.metadata.installCommand}</Text>
                            <View style={styles.copyBadge}>
                              {copied ? <Check size={13} color={colors.success} /> : <Copy size={13} color={colors.muted} />}
                              <Text style={[styles.copyBadgeText, copied && { color: colors.success }]}>
                                {copied ? strings.extensions.installGuideCopied : strings.extensions.installGuideCopy}
                              </Text>
                            </View>
                          </Pressable>
                          {entry.metadata.requiresHostAuth && (
                            <Text style={styles.installAuthNote}>{strings.extensions.installGuideHostAuth}</Text>
                          )}
                        </View>
                      )}
                    </View>
                  )
                })}
              </GroupCard>
            )}
          </View>
        )}

        <View style={styles.footerSection}>
          <GroupCard>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={strings.extensions.manageHostPlugins}
              accessibilityState={{ disabled: !connected }}
              disabled={!connected}
              onPress={() => modalQueueRef.current?.run(onClose, onOpenHostPlugins)}
              style={({ pressed }) => [
                styles.footerRow,
                !connected && styles.footerRowDisabled,
                pressed && connected && styles.pluginRowPressed,
              ]}
            >
              <Puzzle size={19} color={colors.ink} />
              <View style={styles.pluginCopy}>
                <Text style={styles.footerRowTitle}>{strings.extensions.manageHostPlugins}</Text>
                <Text style={styles.footerRowDetail}>
                  {connected ? strings.extensions.manageHostPluginsSubtitle : strings.extensions.statusOffline}
                </Text>
              </View>
              <ChevronRight size={18} color={colors.subtle} />
            </Pressable>

            {inPluginMode && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={strings.extensions.switchBackToAgent}
                onPress={() => {
                  onClose()
                  onBackToAgent()
                }}
                style={({ pressed }) => [
                  styles.footerRow,
                  styles.pluginRowDivider,
                  pressed && styles.pluginRowPressed,
                ]}
              >
                <ArrowLeft size={19} color={colors.primary} />
                <Text style={[styles.footerRowTitle, { color: colors.primary, flex: 1 }]}>
                  {strings.extensions.switchBackToAgent}
                </Text>
              </Pressable>
            )}
          </GroupCard>
        </View>
      </ScrollView>
    </SheetModal>
  )
}

function createStyles(colors: ThemeColors) {
  return StyleSheet.create({
    sheet: { maxHeight: '84%', paddingBottom: spacing.md },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.xs,
      paddingBottom: spacing.sm,
    },
    headerTitleRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, flex: 1 },
    headerTitle: { ...type.title, color: colors.ink, fontSize: 18 },
    headerActions: { flexDirection: 'row', alignItems: 'center', gap: 2 },
    offlineChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      backgroundColor: colors.surfaceStrong,
      borderRadius: radius.pill,
      paddingHorizontal: spacing.sm,
      paddingVertical: 2,
    },
    offlineChipText: { ...type.caption, color: colors.muted, fontWeight: '600' },
    scroll: { flexGrow: 0 },
    scrollContent: { paddingHorizontal: spacing.lg, paddingBottom: spacing.lg, gap: spacing.md },
    offlineBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      backgroundColor: colors.surfaceStrong,
      borderRadius: radius.md,
      padding: spacing.sm,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
    },
    offlineBannerText: { ...type.caption, color: colors.muted, flex: 1, lineHeight: 18 },
    section: { gap: spacing.xs },
    sectionLabel: {
      ...type.caption,
      color: colors.muted,
      fontWeight: '600',
      paddingHorizontal: spacing.xs,
    },
    collapsibleHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingVertical: 4,
      paddingRight: spacing.xs,
    },
    pluginRowContainer: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingVertical: spacing.sm,
      paddingHorizontal: spacing.md,
      gap: spacing.xs,
    },
    pluginRowActive: { backgroundColor: colors.primarySoft },
    pluginRowDivider: {
      borderTopWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderTopColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
    },
    pluginRowMain: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingVertical: 2 },
    pluginRowPressed: { opacity: 0.72 },
    pluginIconWrap: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center' },
    pluginCopy: { flex: 1, gap: 2 },
    pluginTitleRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, flexWrap: 'wrap' },
    pluginTitle: { ...type.body, fontWeight: '600', color: colors.ink },
    pluginSubtitle: { ...type.caption, color: colors.muted, lineHeight: 17 },
    pluginTrailing: { flexDirection: 'row', alignItems: 'center', gap: 4 },
    activePill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 3,
      backgroundColor: colors.surface,
      borderRadius: radius.pill,
      paddingHorizontal: 6,
      paddingVertical: 2,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.primary,
    },
    activePillText: { ...type.caption, color: colors.primary, fontWeight: '600', fontSize: 11 },
    pendingPill: {
      minWidth: 20,
      height: 20,
      borderRadius: 10,
      backgroundColor: colors.danger,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 5,
    },
    pendingPillText: { color: colors.onInverse, fontSize: 11, fontWeight: '700' },
    enableButton: {
      backgroundColor: colors.primarySoft,
      borderRadius: radius.pill,
      paddingHorizontal: spacing.sm,
      paddingVertical: 6,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.primary,
    },
    enableButtonPressed: { opacity: 0.78 },
    enableButtonText: { ...type.caption, color: colors.primary, fontWeight: '600' },
    discoverableRow: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingVertical: spacing.sm,
      paddingHorizontal: spacing.md,
      gap: spacing.sm,
    },
    notInstalledPill: {
      backgroundColor: colors.surfaceStrong,
      borderRadius: radius.pill,
      paddingHorizontal: 6,
      paddingVertical: 2,
    },
    notInstalledPillText: { ...type.caption, color: colors.muted, fontSize: 11, fontWeight: '600' },
    installGuideCard: {
      paddingHorizontal: spacing.md,
      paddingBottom: spacing.md,
      paddingTop: spacing.xs,
      gap: spacing.xs,
    },
    installGuideTitle: { ...type.caption, color: colors.ink, fontWeight: '600' },
    installMetaRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm },
    installMetaLabel: { ...type.caption, color: colors.muted },
    installMetaValue: { ...type.caption, color: colors.ink, fontFamily: 'monospace' },
    commandBox: {
      backgroundColor: colors.surfaceStrong,
      borderRadius: radius.md,
      padding: spacing.sm,
      gap: spacing.xs,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
    },
    commandText: { ...type.caption, color: colors.ink, fontFamily: 'monospace' },
    copyBadge: { flexDirection: 'row', alignItems: 'center', gap: 4, alignSelf: 'flex-end' },
    copyBadgeText: { ...type.caption, color: colors.muted, fontWeight: '600' },
    installAuthNote: { ...type.caption, color: colors.muted, lineHeight: 17, marginTop: 2 },
    footerSection: { marginTop: spacing.xs },
    footerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingVertical: spacing.md,
      paddingHorizontal: spacing.md,
    },
    footerRowDisabled: { opacity: 0.5 },
    footerRowTitle: { ...type.body, fontWeight: '600', color: colors.ink },
    footerRowDetail: { ...type.caption, color: colors.muted },
  })
}
