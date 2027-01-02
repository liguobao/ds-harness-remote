import { useEffect, useRef, type RefObject } from 'react'
import { ActivityIndicator, Animated, Keyboard, Platform, Pressable, Text, TextInput, View } from 'react-native'
import {
  ArrowLeft,
  Bot,
  ChevronDown,
  ChevronLeft,
  ChevronsUpDown,
  FolderPlus,
  Laptop,
  ListFilter,
  Monitor,
  MoreVertical,
  Plus,
  Search,
  Server,
  X,
} from 'lucide-react-native'
import { harnessDisplayName } from '../../lib/handoff-preview'
import { isCjkLanguage, strings } from '../../locales/i18n'
import type { AgentBackend } from '../../types'
import { IconButton } from '../../ui/components'
import { ModeSwitchButton } from '../../ui/mode-switch-button'
import { useInputFocus } from '../../ui/themed-text-input'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { AttentionInboxPill } from '../attention-inbox-sheet'
import type { DrawerStyles } from './types'

function resolveHostStatusMeta(connectionPhase: string, colors: ThemeColors) {
  if (connectionPhase === 'connected') {
    return { dotColor: colors.onlineDot, label: strings.status.online, isOnline: true }
  }
  if (connectionPhase === 'connecting' || connectionPhase === 'reconnecting') {
    return { dotColor: colors.warning, label: strings.status.waiting, isOnline: false }
  }
  return { dotColor: colors.disabled, label: strings.status.offline, isOnline: false }
}

function resolveHostPlatformIcon(platform?: string) {
  if (platform === 'win32') return Monitor
  if (platform === 'linux') return Server
  return Laptop
}

export interface DrawerTopDeviceBarProps {
  inline: boolean
  narrowScreen?: boolean
  language?: string
  drawerMode: 'agent' | 'bot'
  connected: boolean
  hasTrustedHost: boolean
  showConfigModal: boolean
  hasActiveViewFilter?: boolean
  toolbarRef: RefObject<View | null>
  actionsPillRef: RefObject<View | null>
  filterButtonRef?: RefObject<View | null>
  colors: ThemeColors
  styles: DrawerStyles
  onLayoutHeight: (height: number) => void
  onGrind?: () => void
  onOpenUsageQuota?: () => void
  onLayoutAnchor?: () => void
  onSwitchMode: (nextMode: 'agent' | 'bot') => void
  onOpenAttentionInbox?: () => void
  onToggleConfig: () => void
  onOpenAppMenu: () => void
}

export function DrawerTopDeviceBar({
  inline,
  narrowScreen = false,
  language,
  drawerMode,
  connected,
  hasTrustedHost,
  showConfigModal,
  hasActiveViewFilter = false,
  toolbarRef,
  actionsPillRef,
  filterButtonRef,
  colors,
  styles,
  onLayoutHeight,
  onGrind,
  onOpenUsageQuota,
  onLayoutAnchor,
  onSwitchMode,
  onOpenAttentionInbox,
  onToggleConfig,
  onOpenAppMenu,
}: DrawerTopDeviceBarProps) {
  const brandName = inline || narrowScreen ? 'DSH Remote' : 'DS Harness Remote'
  const showInbox = (connected || hasTrustedHost) && onOpenAttentionInbox !== undefined
  const cjk = isCjkLanguage(language)

  return (
    <View
      ref={toolbarRef}
      collapsable={false}
      style={[styles.topDeviceBar, inline && styles.topDeviceBarInline]}
      onLayout={event => {
        const nextHeight = Math.round(event.nativeEvent.layout.height)
        if (nextHeight > 0) onLayoutHeight(nextHeight)
        onLayoutAnchor?.()
      }}
    >
      <View style={styles.brandTitleSlot}>
        <Text
          accessibilityRole="header"
          style={[styles.brandTitle, cjk && styles.brandTitleCjk]}
          numberOfLines={1}
          ellipsizeMode="tail"
        >
          {drawerMode === 'bot' ? 'DS\u00A0Bot' : brandName}
        </Text>
      </View>

      <View style={styles.topRightGroup}>
        {showInbox && (
          <AttentionInboxPill
            hideWhenEmpty
            onPress={() => {
              Keyboard.dismiss()
              onOpenAttentionInbox()
            }}
          />
        )}
        {drawerMode === 'bot' ? (
          <IconButton
            dense
            round
            label={strings.common.back}
            icon={Platform.OS === 'ios' ? ChevronLeft : ArrowLeft}
            onPress={() => { Keyboard.dismiss(); onSwitchMode('agent') }}
          />
        ) : (
          <ModeSwitchButton
            round
            onGrind={onGrind}
            onOpenUsageQuota={onOpenUsageQuota}
            onPress={() => { Keyboard.dismiss(); onSwitchMode('bot') }}
          />
        )}
        <View
          ref={actionsPillRef}
          collapsable={false}
          onLayout={onLayoutAnchor}
          style={[styles.headerActionsPill, inline && styles.headerActionsPillInline]}
        >
          {drawerMode === 'agent' && (
            <Pressable
              ref={filterButtonRef}
              accessibilityRole="button"
              accessibilityLabel={strings.sessions.viewOptions}
              accessibilityState={{ expanded: showConfigModal }}
              hitSlop={{ top: 2, bottom: 2, left: 2, right: 1 }}
              onPress={() => {
                Keyboard.dismiss()
                onToggleConfig()
              }}
              style={({ pressed }) => [
                styles.headerActionBtn,
                inline && styles.headerActionBtnInline,
                pressed && styles.pressedBg,
              ]}
            >
              <ListFilter
                size={18}
                color={showConfigModal || hasActiveViewFilter ? colors.primary : colors.ink}
                strokeWidth={2}
              />
              {hasActiveViewFilter && !showConfigModal && (
                <View pointerEvents="none" style={styles.filterActiveDot} />
              )}
            </Pressable>
          )}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={strings.settings.more}
            hitSlop={{ top: 2, bottom: 2, left: 1, right: 2 }}
            onPress={() => {
              Keyboard.dismiss()
              onOpenAppMenu()
            }}
            style={({ pressed }) => [
              styles.headerActionBtn,
              inline && styles.headerActionBtnInline,
              pressed && styles.pressedBg,
            ]}
          >
            <MoreVertical size={18} color={colors.ink} strokeWidth={2} />
          </Pressable>
        </View>
      </View>
    </View>
  )
}

export interface DrawerContextBarProps {
  inline: boolean
  drawerMode: 'agent' | 'bot'
  connectionPhase: string
  deviceName?: string
  platform?: string
  backend: AgentBackend
  colors: ThemeColors
  styles: DrawerStyles
  onOpenHostSwitcher?: () => void
  onOpenDeviceInfo?: () => void
  onOpenHarnessPicker: () => void
  onOpenCreateWorkspace: () => void
  onOfflineAction?: (message: string) => void
}

export function DrawerContextBar({
  inline,
  drawerMode,
  connectionPhase,
  deviceName,
  platform,
  backend,
  colors,
  styles,
  onOpenHostSwitcher,
  onOpenDeviceInfo,
  onOpenHarnessPicker,
  onOpenCreateWorkspace,
  onOfflineAction,
}: DrawerContextBarProps) {
  const { highContrast } = useTheme()
  const { dotColor, label: statusLabel, isOnline } = resolveHostStatusMeta(connectionPhase, colors)
  const HostIcon = resolveHostPlatformIcon(platform)
  const hostTitle = deviceName ?? strings.devices.title
  const canOpenDeviceInfo = isOnline && onOpenDeviceInfo !== undefined
  const showStatusText = !isOnline || highContrast || drawerMode === 'bot'
  const agentLabel = harnessDisplayName(backend)

  const hostIconBadge = (
    <View style={styles.deviceIconWrap}>
      <HostIcon size={15} color={colors.ink} strokeWidth={1.9} />
      <View style={[styles.contextStatusDot, { backgroundColor: dotColor }]} />
    </View>
  )

  return (
    <View style={[styles.contextBar, inline && styles.contextBarInline]}>
      <View style={styles.contextHostPill}>
        {canOpenDeviceInfo ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${hostTitle} · ${strings.devices.openInfo}`}
            onPress={() => {
              Keyboard.dismiss()
              onOpenDeviceInfo()
            }}
            style={({ pressed }) => [styles.contextHostIconBtn, pressed && styles.pressedBg]}
          >
            {hostIconBadge}
          </Pressable>
        ) : (
          <View style={styles.contextHostIconBtn} pointerEvents="none">
            {hostIconBadge}
          </View>
        )}

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${hostTitle} · ${statusLabel} · ${strings.remoteHosts.switchTitle}`}
          accessibilityState={{ disabled: onOpenHostSwitcher === undefined }}
          disabled={onOpenHostSwitcher === undefined}
          onPress={() => {
            Keyboard.dismiss()
            onOpenHostSwitcher?.()
          }}
          style={({ pressed }) => [
            styles.contextHostSwitchBtn,
            pressed && onOpenHostSwitcher !== undefined && styles.pressedBg,
          ]}
        >
          <Text style={styles.contextHostName} numberOfLines={1} ellipsizeMode="tail">
            {hostTitle}
          </Text>
          {showStatusText && (
            <Text style={styles.contextHostStatus} numberOfLines={1}>
              {statusLabel}
            </Text>
          )}
          {onOpenHostSwitcher !== undefined && (
            <ChevronsUpDown size={13} color={colors.muted} strokeWidth={1.9} />
          )}
        </Pressable>
      </View>

      {drawerMode === 'agent' && (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${strings.sessions.agentPlatform} · ${agentLabel}`}
            onPress={() => {
              Keyboard.dismiss()
              onOpenHarnessPicker()
            }}
            style={({ pressed }) => [styles.contextAgentPill, pressed && styles.pressedBg]}
          >
            <Bot size={14} color={colors.muted} strokeWidth={1.9} />
            <Text style={styles.contextAgentText} numberOfLines={1} ellipsizeMode="tail">
              {agentLabel}
            </Text>
            <ChevronDown size={12} color={colors.muted} strokeWidth={2} />
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={isOnline ? strings.sessions.addWorkspace : `${strings.sessions.addWorkspace} · ${strings.plugins.connectHostFirst}`}
            onPress={() => {
              Keyboard.dismiss()
              if (!isOnline) {
                onOfflineAction?.(strings.plugins.connectHostFirst)
                return
              }
              onOpenCreateWorkspace()
            }}
            style={({ pressed }) => [
              styles.contextAddWorkspaceBtn,
              !isOnline && styles.contextControlMuted,
              pressed && styles.pressedBg,
            ]}
          >
            <FolderPlus size={17} color={isOnline ? colors.ink : colors.muted} strokeWidth={1.9} />
          </Pressable>
        </>
      )}
    </View>
  )
}

export interface DrawerBottomActionBarProps {
  hasBottomInset: boolean
  connected: boolean
  creatingSession: boolean
  busy: boolean
  deviceName?: string
  backend: AgentBackend
  targetWorkspaceTitle?: string
  showSearch: boolean
  searchMounted: boolean
  searchMotion: Animated.Value
  searchQuery: string
  reduceMotion: boolean
  colors: ThemeColors
  styles: DrawerStyles
  onCreateSession: () => void
  onOpenHostSwitcher?: () => void
  onOfflineAction?: (message: string) => void
  onOpenSearch: () => void
  onCloseSearch: () => void
  onChangeSearchQuery: (query: string) => void
}

export function DrawerBottomActionBar({
  hasBottomInset,
  connected,
  creatingSession,
  busy,
  deviceName,
  backend,
  targetWorkspaceTitle,
  showSearch,
  searchMounted,
  searchMotion,
  searchQuery,
  reduceMotion,
  colors,
  styles,
  onCreateSession,
  onOpenHostSwitcher,
  onOfflineAction,
  onOpenSearch,
  onCloseSearch,
  onChangeSearchQuery,
}: DrawerBottomActionBarProps) {
  const searchFocus = useInputFocus()
  const searchInputRef = useRef<TextInput | null>(null)
  const pending = creatingSession || busy
  const agentLabel = harnessDisplayName(backend)
  const targetPreview = connected
    ? (targetWorkspaceTitle
        ? `${targetWorkspaceTitle} · ${agentLabel}`
        : `${deviceName ?? strings.devices.title} · ${agentLabel}`)
    : `${strings.status.offline} · ${onOpenHostSwitcher ? strings.remoteHosts.switchTitle : strings.plugins.connectHostFirst}`
  const createA11yLabel = connected
    ? (targetWorkspaceTitle
        ? `${strings.workspaces.newSessionIn(targetWorkspaceTitle)} · ${agentLabel}`
        : `${strings.sessions.newSession} · ${agentLabel}`)
    : `${strings.sessions.newSession} · ${strings.status.offline}`

  // Collapse the morphing search pill back into the idle "+ New" + Search bar
  // when the keyboard hides while the query is empty (matches swipe-down/back dismissal).
  useEffect(() => {
    if (!showSearch) return
    const sub = Keyboard.addListener('keyboardDidHide', () => {
      if (searchQuery.trim() === '') onCloseSearch()
    })
    return () => sub.remove()
  }, [showSearch, searchQuery, onCloseSearch])

  const idleOpacity = searchMounted
    ? searchMotion.interpolate({ inputRange: [0, 1], outputRange: [1, 0] })
    : 1
  const idleScale = searchMounted && !reduceMotion
    ? searchMotion.interpolate({ inputRange: [0, 1], outputRange: [1, 0.96] })
    : 1
  const searchTranslateX = reduceMotion
    ? 0
    : searchMotion.interpolate({ inputRange: [0, 1], outputRange: [18, 0] })
  const searchScale = reduceMotion
    ? 1
    : searchMotion.interpolate({ inputRange: [0, 1], outputRange: [0.97, 1] })

  return (
    <View
      pointerEvents="box-none"
      style={[styles.bottomFloatingBar, hasBottomInset && styles.bottomFloatingBarWithInset]}
    >
      <View style={styles.bottomActionStack} pointerEvents="box-none">
        <Animated.View
          pointerEvents={showSearch ? 'none' : 'auto'}
          accessibilityElementsHidden={showSearch}
          importantForAccessibility={showSearch ? 'no-hide-descendants' : 'auto'}
          style={[
            styles.bottomActionRow,
            { opacity: idleOpacity, transform: [{ scale: idleScale }] },
          ]}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={createA11yLabel}
            accessibilityState={{ disabled: pending, busy: creatingSession }}
            onPress={() => {
              if (pending) return
              Keyboard.dismiss()
              if (!connected) {
                if (onOpenHostSwitcher) onOpenHostSwitcher()
                else onOfflineAction?.(strings.plugins.connectHostFirst)
                return
              }
              onCreateSession()
            }}
            style={({ pressed }) => [
              styles.newSessionPill,
              !connected && styles.newSessionPillOffline,
              pressed && !pending && styles.floatingPillPressed,
            ]}
          >
            <View style={styles.newSessionIconSlot}>
              {creatingSession ? (
                <ActivityIndicator size="small" color={colors.muted} />
              ) : (
                <Plus size={18} color={connected ? colors.ink : colors.muted} strokeWidth={2.1} />
              )}
            </View>
            <View style={styles.newSessionTextStack}>
              <Text
                numberOfLines={1}
                ellipsizeMode="tail"
                style={[styles.newSessionPillText, !connected && styles.newSessionPillTextDisabled]}
              >
                {strings.sessions.newSession}
              </Text>
              <Text
                numberOfLines={1}
                ellipsizeMode="tail"
                style={styles.newSessionPillTarget}
              >
                {targetPreview}
              </Text>
            </View>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={strings.comfort.search}
            onPress={onOpenSearch}
            style={({ pressed }) => [styles.floatingCircleBtn, pressed && styles.floatingPillPressed]}
          >
            <Search size={20} color={colors.ink} strokeWidth={2} />
          </Pressable>
        </Animated.View>

        {searchMounted && (
          <Animated.View
            pointerEvents={showSearch ? 'auto' : 'none'}
            accessibilityElementsHidden={!showSearch}
            importantForAccessibility={showSearch ? 'auto' : 'no-hide-descendants'}
            style={[
              styles.floatingSearchOverlay,
              {
                opacity: searchMotion,
                transform: [{ translateX: searchTranslateX }, { scale: searchScale }],
              },
            ]}
          >
            <View style={[styles.floatingSearchPill, searchFocus.frameStyle]}>
              <Search size={18} color={colors.muted} strokeWidth={2} />
              <TextInput
                ref={searchInputRef}
                {...searchFocus.inputProps}
                accessibilityLabel={strings.comfort.search}
                value={searchQuery}
                editable={showSearch}
                maxLength={500}
                onChangeText={onChangeSearchQuery}
                onSubmitEditing={() => Keyboard.dismiss()}
                onBlur={event => {
                  searchFocus.inputProps.onBlur?.(event)
                  if (searchQuery.trim() === '') onCloseSearch()
                }}
                placeholder={strings.comfort.search}
                placeholderTextColor={colors.muted}
                style={styles.floatingSearchInput}
                returnKeyType="search"
                autoFocus
              />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={searchQuery.length > 0 ? strings.workspaces.clearSearch : strings.common.close}
                hitSlop={4}
                onPress={() => {
                  if (searchQuery.length > 0) {
                    onChangeSearchQuery('')
                    searchInputRef.current?.focus()
                    return
                  }
                  Keyboard.dismiss()
                  onCloseSearch()
                }}
                style={({ pressed }) => [styles.searchClearBtn, pressed && styles.pressedBg]}
              >
                <X size={16} color={colors.muted} strokeWidth={2.1} />
              </Pressable>
            </View>
          </Animated.View>
        )}
      </View>
    </View>
  )
}
