import { useEffect, type RefObject } from 'react'
import { ActivityIndicator, Animated, Keyboard, Pressable, Text, TextInput, View } from 'react-native'
import {
  Bot,
  ChevronDown,
  ListFilter,
  MoreVertical,
  Plus,
  Search,
  Settings,
  X,
} from 'lucide-react-native'
import { harnessDisplayName } from '../../lib/handoff-preview'
import { strings } from '../../locales/i18n'
import type { AgentBackend } from '../../types'
import { ModeSwitchButton } from '../../ui/mode-switch-button'
import { useInputFocus } from '../../ui/themed-text-input'
import type { ThemeColors } from '../../ui/theme-context'
import { AttentionInboxPill } from '../attention-inbox-sheet'
import type { DrawerStyles } from './types'

export interface DrawerTopDeviceBarProps {
  inline: boolean
  drawerMode: 'agent' | 'bot'
  connected: boolean
  hasTrustedHost: boolean
  showConfigModal: boolean
  hasSettings: boolean
  toolbarRef: RefObject<View | null>
  actionsPillRef: RefObject<View | null>
  colors: ThemeColors
  styles: DrawerStyles
  onLayoutHeight: (height: number) => void
  onLayoutAnchor?: () => void
  onSwitchMode: (nextMode: 'agent' | 'bot') => void
  onOpenAttentionInbox?: () => void
  onToggleConfig: () => void
  onOpenSettings?: () => void
  onOpenAppMenu: () => void
}

export function DrawerTopDeviceBar({
  inline,
  drawerMode,
  connected,
  hasTrustedHost,
  showConfigModal,
  hasSettings,
  toolbarRef,
  actionsPillRef,
  colors,
  styles,
  onLayoutHeight,
  onLayoutAnchor,
  onSwitchMode,
  onOpenAttentionInbox,
  onToggleConfig,
  onOpenSettings,
  onOpenAppMenu,
}: DrawerTopDeviceBarProps) {
  const brandName = inline ? 'DSH Remote' : 'DS Harness Remote'
  const showInbox = (connected || hasTrustedHost) && onOpenAttentionInbox !== undefined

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
        <Text style={styles.brandTitle} numberOfLines={1} ellipsizeMode="tail">
          {drawerMode === 'bot' ? 'DS Bot' : brandName}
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
        <ModeSwitchButton
          round
          target={drawerMode === 'bot' ? 'agent' : 'bot'}
          onPress={() => {
            Keyboard.dismiss()
            onSwitchMode(drawerMode === 'bot' ? 'agent' : 'bot')
          }}
        />
        <View
          ref={actionsPillRef}
          collapsable={false}
          onLayout={onLayoutAnchor}
          style={[styles.headerActionsPill, inline && styles.headerActionsPillInline]}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={strings.sessions.viewOptions}
            accessibilityState={{ expanded: showConfigModal }}
            hitSlop={4}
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
              color={showConfigModal ? colors.primary : colors.ink}
              strokeWidth={2}
            />
          </Pressable>
          {hasSettings && onOpenSettings !== undefined && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={strings.settings.title}
              hitSlop={4}
              onPress={() => {
                Keyboard.dismiss()
                onOpenSettings()
              }}
              style={({ pressed }) => [
                styles.headerActionBtn,
                inline && styles.headerActionBtnInline,
                pressed && styles.pressedBg,
              ]}
            >
              <Settings size={18} color={colors.ink} strokeWidth={1.9} />
            </Pressable>
          )}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={strings.settings.more}
            hitSlop={4}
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

export interface DrawerAgentBarProps {
  inline: boolean
  backend: AgentBackend
  colors: ThemeColors
  styles: DrawerStyles
  onOpenHarnessPicker: () => void
}

export function DrawerAgentBar({
  inline,
  backend,
  colors,
  styles,
  onOpenHarnessPicker,
}: DrawerAgentBarProps) {
  const agentName = harnessDisplayName(backend)
  return (
    <View style={[styles.agentBarRow, inline && styles.agentBarRowInline]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${strings.sessions.agentPlatform} · ${agentName}`}
        hitSlop={4}
        onPress={() => {
          Keyboard.dismiss()
          onOpenHarnessPicker()
        }}
        style={({ pressed }) => [styles.agentSelectorPill, pressed && styles.floatingPillPressed]}
      >
        <Bot size={15} color={colors.ink} strokeWidth={1.9} />
        <Text style={styles.agentSelectorText} numberOfLines={1} ellipsizeMode="tail">
          {agentName}
        </Text>
        <ChevronDown size={14} color={colors.muted} strokeWidth={2} />
      </Pressable>
    </View>
  )
}

export interface DrawerBottomActionBarProps {
  hasBottomInset: boolean
  connected: boolean
  creatingSession: boolean
  busy: boolean
  deviceName?: string
  showSearch: boolean
  searchMounted: boolean
  searchMotion: Animated.Value
  searchQuery: string
  reduceMotion: boolean
  colors: ThemeColors
  styles: DrawerStyles
  onCreateSession: () => void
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
  showSearch,
  searchMounted,
  searchMotion,
  searchQuery,
  reduceMotion,
  colors,
  styles,
  onCreateSession,
  onOpenSearch,
  onCloseSearch,
  onChangeSearchQuery,
}: DrawerBottomActionBarProps) {
  const searchFocus = useInputFocus()
  const canCreate = connected && !creatingSession && !busy
  const newSessionLabel = deviceName
    ? strings.sessions.newOnHost(deviceName)
    : strings.sessions.newSession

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
            accessibilityLabel={newSessionLabel}
            accessibilityState={{ disabled: !canCreate, busy: creatingSession }}
            disabled={!canCreate}
            onPress={() => {
              Keyboard.dismiss()
              onCreateSession()
            }}
            style={({ pressed }) => [
              styles.newSessionPill,
              !canCreate && styles.newSessionPillDisabled,
              pressed && canCreate && styles.floatingPillPressed,
            ]}
          >
            {creatingSession ? (
              <ActivityIndicator size="small" color={colors.muted} />
            ) : (
              <Plus size={18} color={canCreate ? colors.ink : colors.muted} strokeWidth={2.1} />
            )}
            <Text
              numberOfLines={1}
              ellipsizeMode="tail"
              style={[styles.newSessionPillText, !canCreate && styles.newSessionPillTextDisabled]}
            >
              {newSessionLabel}
            </Text>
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
                {...searchFocus.inputProps}
                value={searchQuery}
                maxLength={500}
                onChangeText={onChangeSearchQuery}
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
              {searchQuery.length > 0 && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={strings.common.close}
                  hitSlop={8}
                  onPress={() => {
                    onChangeSearchQuery('')
                    Keyboard.dismiss()
                    onCloseSearch()
                  }}
                  style={({ pressed }) => [styles.searchClearBtn, pressed && styles.pressedBg]}
                >
                  <X size={15} color={colors.muted} strokeWidth={2.1} />
                </Pressable>
              )}
            </View>
          </Animated.View>
        )}
      </View>
    </View>
  )
}
