import type { RefObject } from 'react'
import { Animated, Keyboard, Pressable, Text, TextInput, View } from 'react-native'
import { useInputFocus } from '../../ui/themed-text-input'
import {
  ArrowLeft,
  ChevronDown,
  ChevronsUpDown,
  FolderPlus,
  Laptop,
  LayoutGrid,
  Monitor,
  MoreVertical,
  Puzzle,
  Search,
  Server,
  Settings,
  Sliders,
  X,
} from 'lucide-react-native'
import type { AgentBackend } from '../../types'
import { strings } from '../../locales/i18n'
import { harnessDisplayName } from '../../lib/handoff-preview'
import { getWorkspacePlugin } from '../../plugins/registry'
import type { DrawerMode } from '../../plugins/types'
import { IconButton } from '../../ui/components'
import type { ThemeColors } from '../../ui/theme-context'
import { AttentionInboxPill } from '../attention-inbox-sheet'
import { openMembershipPlan } from '../setup-screens'
import type { DrawerStyles } from './types'

export interface DrawerBrandHeaderProps {
  inline: boolean
  drawerMode: DrawerMode
  pendingPluginCount: number
  membershipLinkHidden: boolean
  hasSettings: boolean
  colors: ThemeColors
  styles: DrawerStyles
  onLayoutHeight: (height: number) => void
  onDismissMembership: () => void
  onBackToAgent: () => void
  onOpenExtensions: () => void
  onOpenAppMenu: () => void
}

export function DrawerBrandHeader({
  inline,
  drawerMode,
  pendingPluginCount,
  membershipLinkHidden,
  hasSettings,
  colors,
  styles,
  onLayoutHeight,
  onDismissMembership,
  onBackToAgent,
  onOpenExtensions,
  onOpenAppMenu,
}: DrawerBrandHeaderProps) {
  const brandName = inline ? 'DSH Remote' : 'DS Harness Remote'
  const inPluginMode = drawerMode !== 'agent'
  const pluginTitle = inPluginMode ? getWorkspacePlugin(drawerMode).title : undefined
  const extensionsLabel = pendingPluginCount > 0
    ? strings.extensions.openLauncherWithPending(pendingPluginCount)
    : strings.extensions.openLauncher

  return (
    <View
      style={styles.brandHeader}
      onLayout={event => {
        const nextHeight = Math.round(event.nativeEvent.layout.height)
        if (nextHeight > 0) onLayoutHeight(nextHeight)
      }}
    >
      <View style={styles.brandTitleSlot}>
        {inPluginMode ? (
          <>
            <IconButton
              dense
              round
              label={strings.extensions.backToAgent}
              icon={ArrowLeft}
              onPress={() => { Keyboard.dismiss(); onBackToAgent() }}
            />
            <Text style={styles.brandTitle} numberOfLines={1}>
              {pluginTitle}
            </Text>
          </>
        ) : (
          <>
            <Text style={[styles.brandTitle, !membershipLinkHidden && styles.brandTitleCompact]} numberOfLines={1}>
              {brandName}
            </Text>
            {!membershipLinkHidden && (
              <View style={styles.membershipChip}>
                <Pressable
                  accessibilityRole="link"
                  hitSlop={{ top: 4, bottom: 8, left: 6 }}
                  onPress={() => void openMembershipPlan()}
                  style={({ pressed }) => [styles.membershipLink, pressed && styles.pressedFade]}
                >
                  <Text numberOfLines={1} style={styles.membershipText}>{strings.settings.membership.plan}</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={strings.settings.membership.hideLink}
                  hitSlop={{ top: 4, bottom: 8, right: 6 }}
                  onPress={onDismissMembership}
                  style={({ pressed }) => [styles.dismissMembership, pressed && styles.pressedFade]}
                >
                  <X size={11} color={colors.muted} strokeWidth={2} />
                </Pressable>
              </View>
            )}
          </>
        )}
      </View>
      <View style={styles.brandActions}>
        <View style={styles.extensionsTriggerWrap}>
          <IconButton
            dense
            round
            label={extensionsLabel}
            icon={Puzzle}
            onPress={() => { Keyboard.dismiss(); onOpenExtensions() }}
          />
          {pendingPluginCount > 0 && (
            <View pointerEvents="none" style={styles.extensionsBadge}>
              <Text style={styles.extensionsBadgeText}>
                {pendingPluginCount > 99 ? '99+' : String(pendingPluginCount)}
              </Text>
            </View>
          )}
        </View>
        {!inline && hasSettings && (
          <IconButton
            dense
            round
            label={strings.settings.more}
            icon={MoreVertical}
            onPress={() => { Keyboard.dismiss(); onOpenAppMenu() }}
          />
        )}
      </View>
    </View>
  )
}

export interface DrawerWorkspacesToolbarProps {
  toolbarRef: RefObject<View | null>
  backend: AgentBackend
  showSearch: boolean
  searchMounted: boolean
  searchMotion: Animated.Value
  searchQuery: string
  showConfigModal: boolean
  colors: ThemeColors
  styles: DrawerStyles
  onOpenHarnessPicker: () => void
  onToggleSearch: () => void
  onChangeSearchQuery: (query: string) => void
  onToggleConfig: () => void
  onOpenCreateWorkspace: () => void
}

export function DrawerWorkspacesToolbar({
  toolbarRef,
  backend,
  showSearch,
  searchMounted,
  searchMotion,
  searchQuery,
  showConfigModal,
  colors,
  styles,
  onOpenHarnessPicker,
  onToggleSearch,
  onChangeSearchQuery,
  onToggleConfig,
  onOpenCreateWorkspace,
}: DrawerWorkspacesToolbarProps) {
  const searchFocus = useInputFocus()
  return (
    <>
      <View ref={toolbarRef} style={styles.workspacesToolbarArea} collapsable={false}>
        <View style={styles.workspacesToolbar}>
          <View style={styles.workspacesTitleGroup}>
            <Text style={styles.workspacesTitle} numberOfLines={1}>{strings.sessions.workspaces}</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${strings.sessions.agentPlatform} · ${harnessDisplayName(backend)}`}
              hitSlop={6}
              onPress={onOpenHarnessPicker}
              style={({ pressed }) => [styles.platformChip, pressed && styles.pressedFade]}
            >
              <Text style={styles.platformChipText} numberOfLines={1}>{harnessDisplayName(backend)}</Text>
              <ChevronDown size={13} color={colors.muted} strokeWidth={2.1} />
            </Pressable>
          </View>
          <View style={styles.toolbarActions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={strings.comfort.search}
              hitSlop={6}
              onPress={onToggleSearch}
              style={styles.iconBtn}
            >
              <Search size={17} color={showSearch ? colors.ink : colors.muted} />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={strings.sessions.viewOptions}
              hitSlop={6}
              onPress={onToggleConfig}
              style={styles.iconBtn}
            >
              <Sliders size={17} color={showConfigModal ? colors.ink : colors.muted} />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={strings.sessions.addWorkspace}
              hitSlop={6}
              onPress={onOpenCreateWorkspace}
              style={styles.iconBtn}
            >
              <FolderPlus size={17} color={colors.muted} />
            </Pressable>
          </View>
        </View>
      </View>

      {searchMounted && (
        <Animated.View
          style={[styles.searchContainer, searchFocus.frameStyle, {
            opacity: searchMotion,
            transform: [{ translateY: searchMotion.interpolate({ inputRange: [0, 1], outputRange: [-8, 0] }) }],
          }]}
        >
          <Search size={16} color={colors.muted} />
          <TextInput
            {...searchFocus.inputProps}
            value={searchQuery}
            maxLength={500}
            onChangeText={onChangeSearchQuery}
            placeholder={strings.comfort.search}
            placeholderTextColor={colors.muted}
            style={styles.searchInput}
            autoFocus
          />
        </Animated.View>
      )}
    </>
  )
}

export interface DrawerHostFooterProps {
  inline: boolean
  hasBottomInset: boolean
  connected: boolean
  hasTrustedHost: boolean
  connectionPhase: string
  deviceName?: string
  platform?: string
  footerToolbarRef: RefObject<View | null>
  colors: ThemeColors
  styles: DrawerStyles
  onLayoutAnchor?: () => void
  onOpenDeviceInfo?: () => void
  onOpenHostSwitcher?: () => void
  onOpenAttentionInbox?: () => void
  onOpenSettings?: () => void
  onOpenInlineMenu: () => void
}

function resolveHostStatusMeta(connectionPhase: string, colors: ThemeColors) {
  if (connectionPhase === 'connected') {
    return { dotColor: colors.onlineDot, label: strings.status.online }
  }
  if (connectionPhase === 'connecting' || connectionPhase === 'reconnecting') {
    return { dotColor: colors.warning, label: strings.status.waiting }
  }
  return { dotColor: colors.disabled, label: strings.status.offline }
}

function resolveHostPlatformIcon(platform?: string) {
  if (platform === 'win32') return Monitor
  if (platform === 'linux') return Server
  return Laptop
}

export function DrawerHostFooter({
  inline,
  hasBottomInset,
  connected,
  hasTrustedHost,
  connectionPhase,
  deviceName,
  platform,
  footerToolbarRef,
  colors,
  styles,
  onLayoutAnchor,
  onOpenDeviceInfo,
  onOpenHostSwitcher,
  onOpenAttentionInbox,
  onOpenSettings,
  onOpenInlineMenu,
}: DrawerHostFooterProps) {
  const { dotColor: hostStatusDotColor, label: hostStatusLabel } = resolveHostStatusMeta(connectionPhase, colors)
  const FooterHostIcon = resolveHostPlatformIcon(platform)
  const hostTitle = deviceName ?? strings.devices.title
  const showInbox = (connected || hasTrustedHost) && onOpenAttentionInbox !== undefined
  const inboxPill = showInbox && (
    <AttentionInboxPill
      onPress={() => {
        Keyboard.dismiss()
        onOpenAttentionInbox()
      }}
    />
  )

  return (
    <View style={[styles.hostFooterBar, hasBottomInset && styles.hostFooterBarWithInset, inline && styles.inlineFooterBar]} onLayout={onLayoutAnchor}>
      <View style={[styles.hostFooterLeft, inline && styles.inlineHostRow]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${hostTitle} · ${strings.devices.openInfo}`}
          disabled={connectionPhase !== 'connected' || onOpenDeviceInfo === undefined}
          onPress={() => {
            Keyboard.dismiss()
            onOpenDeviceInfo?.()
          }}
          hitSlop={4}
          style={({ pressed }) => [styles.hostFooterIcon, pressed && styles.pressedBg]}
        >
          <FooterHostIcon size={17} color={colors.ink} strokeWidth={1.8} />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${hostTitle} · ${strings.remoteHosts.switchTitle}`}
          disabled={onOpenHostSwitcher === undefined}
          onPress={() => { Keyboard.dismiss(); onOpenHostSwitcher?.() }}
          hitSlop={4}
          style={({ pressed }) => [styles.hostFooterInfo, pressed && styles.pressedBg]}
        >
          <View style={[styles.hostFooterNameRow, inline && styles.inlineHostNameRow]}>
            <Text numberOfLines={inline ? undefined : 1} style={styles.hostFooterName}>{hostTitle}</Text>
          </View>
          <View style={styles.hostFooterStatusRow}>
            <View style={[styles.hostFooterDot, { backgroundColor: hostStatusDotColor }]} />
            <Text numberOfLines={1} style={styles.hostFooterStatusText}>{hostStatusLabel}</Text>
          </View>
          {onOpenHostSwitcher !== undefined && <ChevronsUpDown size={13} color={colors.muted} strokeWidth={1.8} />}
        </Pressable>
      </View>
      {(showInbox || onOpenSettings !== undefined) && (
        <View
          ref={inline ? footerToolbarRef : undefined}
          collapsable={inline ? false : undefined}
          onLayout={onLayoutAnchor}
          style={[styles.hostFooterRight, inline && styles.inlineToolbar]}
        >
          {inboxPill && (inline ? <View style={styles.inlineToolSlot}>{inboxPill}</View> : inboxPill)}
          {inline && onOpenSettings !== undefined && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={strings.settings.more}
              onPress={() => { Keyboard.dismiss(); onOpenInlineMenu() }}
              style={({ pressed }) => [styles.inlineToolSlot, pressed && styles.pressedBg]}
            >
              <LayoutGrid size={18} color={colors.ink} strokeWidth={1.9} />
            </Pressable>
          )}
          {onOpenSettings !== undefined && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={strings.settings.title}
              onPress={() => {
                Keyboard.dismiss()
                onOpenSettings()
              }}
              hitSlop={inline ? { top: 8, bottom: 8 } : 6}
              style={({ pressed }) => [inline ? styles.inlineToolSlot : styles.footerSettingsBtn, pressed && styles.pressedBg]}
            >
              <Settings size={inline ? 18 : 17} color={colors.ink} strokeWidth={1.9} />
            </Pressable>
          )}
        </View>
      )}
    </View>
  )
}
