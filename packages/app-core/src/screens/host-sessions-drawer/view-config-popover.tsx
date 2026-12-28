import { Animated, Keyboard, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { Bot, ChevronRight, FolderPlus, Info, Laptop, Monitor, Server } from 'lucide-react-native'
import { harnessDisplayName } from '../../lib/handoff-preview'
import { strings } from '../../locales/i18n'
import type { SessionFilterMode, SessionGroupBy, SessionOrderBy } from '../../services/storage'
import type { AgentBackend } from '../../types'
import type { ThemeColors } from '../../ui/theme-context'
import type { DrawerStyles } from './types'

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

interface SegmentOption<T extends string> {
  value: T
  label: string
  accessibilityLabel: string
}

function PopoverSegmentedControl<T extends string>({
  label,
  value,
  options,
  styles,
  onChange,
}: {
  label: string
  value: T
  options: readonly SegmentOption<T>[]
  styles: DrawerStyles
  onChange: (next: T) => void
}) {
  return (
    <View style={styles.popoverSegBlock}>
      <Text style={styles.popoverSegLabel}>{label}</Text>
      <View style={styles.popoverSegTrack} accessibilityRole="radiogroup" accessibilityLabel={label}>
        {options.map(option => {
          const active = option.value === value
          return (
            <Pressable
              key={option.value}
              accessibilityRole="radio"
              accessibilityLabel={option.accessibilityLabel}
              accessibilityState={{ selected: active, checked: active }}
              onPress={() => onChange(option.value)}
              style={({ pressed }) => [
                styles.popoverSegBtn,
                active && styles.popoverSegBtnActive,
                pressed && !active && styles.pressedFade,
              ]}
            >
              <Text
                numberOfLines={1}
                adjustsFontSizeToFit
                minimumFontScale={0.8}
                style={[styles.popoverSegText, active && styles.popoverSegTextActive]}
              >
                {option.label}
              </Text>
            </Pressable>
          )
        })}
      </View>
    </View>
  )
}

export interface ViewConfigPopoverProps {
  visible: boolean
  drawerMode: 'agent' | 'bot'
  popoverTop: number
  popoverRight: number
  maxHeight: number
  configMotion: Animated.Value
  connectionPhase: string
  deviceName?: string
  platform?: string
  backend: AgentBackend
  groupBy: SessionGroupBy
  orderBy: SessionOrderBy
  filterMode: SessionFilterMode
  colors: ThemeColors
  styles: DrawerStyles
  onOpenHostSwitcher?: () => void
  onOpenDeviceInfo?: () => void
  onOpenHarnessPicker: () => void
  onOpenCreateWorkspace: () => void
  onSelectGroupBy: (next: SessionGroupBy) => void
  onSelectOrderBy: (next: SessionOrderBy) => void
  onSelectFilterMode: (next: SessionFilterMode) => void
  onClose: () => void
}

export function ViewConfigPopover({
  visible,
  drawerMode,
  popoverTop,
  popoverRight,
  maxHeight,
  configMotion,
  connectionPhase,
  deviceName,
  platform,
  backend,
  groupBy,
  orderBy,
  filterMode,
  colors,
  styles,
  onOpenHostSwitcher,
  onOpenDeviceInfo,
  onOpenHarnessPicker,
  onOpenCreateWorkspace,
  onSelectGroupBy,
  onSelectOrderBy,
  onSelectFilterMode,
  onClose,
}: ViewConfigPopoverProps) {
  if (!visible) return null

  const { dotColor: hostStatusDotColor, label: hostStatusLabel } = resolveHostStatusMeta(connectionPhase, colors)
  const HostIcon = resolveHostPlatformIcon(platform)
  const hostTitle = deviceName ?? strings.devices.title
  const isConnected = connectionPhase === 'connected'
  const canOpenDeviceInfo = isConnected && onOpenDeviceInfo !== undefined

  const groupOptions: SegmentOption<SessionGroupBy>[] = [
    { value: 'workspace', label: strings.sessions.groupByWorkspaceShort, accessibilityLabel: strings.sessions.groupByWorkspace },
    { value: 'workspace-tree', label: strings.sessions.groupByWorkspaceTreeShort, accessibilityLabel: strings.sessions.groupByWorkspaceTree },
    { value: 'list', label: strings.sessions.groupByListShort, accessibilityLabel: strings.sessions.groupByList },
  ]
  const orderOptions: SegmentOption<SessionOrderBy>[] = [
    { value: 'manual', label: strings.sessions.orderManualShort, accessibilityLabel: strings.sessions.orderManual },
    { value: 'updated', label: strings.sessions.orderUpdatedShort, accessibilityLabel: strings.sessions.orderUpdated },
  ]
  const filterOptions: SegmentOption<SessionFilterMode>[] = [
    { value: 'hideArchived', label: strings.sessions.filterHideArchivedShort, accessibilityLabel: strings.sessions.filterHideArchived },
    { value: 'all', label: strings.sessions.filterAllShort, accessibilityLabel: strings.sessions.filterAll },
    { value: 'archivedOnly', label: strings.sessions.filterArchivedOnlyShort, accessibilityLabel: strings.sessions.filterArchivedOnly },
  ]

  return (
    <View style={styles.popoverLayer} pointerEvents="box-none">
      <Pressable
        style={StyleSheet.absoluteFill}
        accessibilityRole="button"
        accessibilityLabel={strings.common.close}
        onPress={onClose}
      />
      <Animated.View
        style={[
          styles.configPopover,
          { top: popoverTop, right: popoverRight, maxHeight },
          {
            opacity: configMotion,
            transform: [{ translateY: configMotion.interpolate({ inputRange: [0, 1], outputRange: [-6, 0] }) }],
          },
        ]}
      >
        <ScrollView bounces={false} showsVerticalScrollIndicator={false} nestedScrollEnabled>
          <View style={styles.popoverDeviceHeaderRow}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${hostTitle} · ${hostStatusLabel} · ${strings.remoteHosts.switchTitle}`}
              disabled={onOpenHostSwitcher === undefined}
              style={({ pressed }) => [styles.popoverDeviceSwitchBtn, pressed && styles.pressedBg]}
              onPress={() => {
                Keyboard.dismiss()
                onClose()
                onOpenHostSwitcher?.()
              }}
            >
              <View style={styles.deviceIconWrap}>
                <HostIcon size={16} color={colors.ink} strokeWidth={1.9} />
                <View style={[styles.popoverDeviceStatusDot, { backgroundColor: hostStatusDotColor }]} />
              </View>
              <Text style={styles.modalItemText} numberOfLines={1}>{hostTitle}</Text>
              <Text style={styles.modalItemValue} numberOfLines={1}>{hostStatusLabel}</Text>
              {onOpenHostSwitcher !== undefined && (
                <ChevronRight size={14} color={colors.muted} strokeWidth={2} />
              )}
            </Pressable>
            {canOpenDeviceInfo && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={strings.devices.openInfo}
                hitSlop={4}
                style={({ pressed }) => [styles.popoverDeviceInfoBtn, pressed && styles.pressedBg]}
                onPress={() => {
                  Keyboard.dismiss()
                  onClose()
                  onOpenDeviceInfo()
                }}
              >
                <Info size={15} color={colors.muted} strokeWidth={1.9} />
              </Pressable>
            )}
          </View>

          {drawerMode === 'agent' && (
            <>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`${strings.sessions.agentPlatform} · ${harnessDisplayName(backend)}`}
                style={({ pressed }) => [styles.popoverDeviceSwitchBtn, pressed && styles.pressedBg]}
                onPress={() => {
                  Keyboard.dismiss()
                  onClose()
                  onOpenHarnessPicker()
                }}
              >
                <View style={styles.deviceIconWrap}>
                  <Bot size={16} color={colors.ink} strokeWidth={1.9} />
                </View>
                <Text style={styles.modalItemText} numberOfLines={1}>{strings.sessions.agentPlatform}</Text>
                <Text style={styles.modalItemValue} numberOfLines={1}>{harnessDisplayName(backend)}</Text>
                <ChevronRight size={14} color={colors.muted} strokeWidth={2} />
              </Pressable>

              <View style={styles.modalDivider} />
              <View style={styles.popoverSegStack}>
                <PopoverSegmentedControl
                  label={strings.sessions.groupBy}
                  value={groupBy}
                  options={groupOptions}
                  styles={styles}
                  onChange={onSelectGroupBy}
                />
                <PopoverSegmentedControl
                  label={strings.sessions.orderBy}
                  value={orderBy}
                  options={orderOptions}
                  styles={styles}
                  onChange={onSelectOrderBy}
                />
                <PopoverSegmentedControl
                  label={strings.sessions.filterSessions}
                  value={filterMode}
                  options={filterOptions}
                  styles={styles}
                  onChange={onSelectFilterMode}
                />
              </View>

              <View style={styles.modalDivider} />

              <Pressable
                accessibilityRole="button"
                accessibilityLabel={strings.sessions.addWorkspace}
                accessibilityState={{ disabled: !isConnected }}
                disabled={!isConnected}
                style={({ pressed }) => [
                  styles.popoverActionRow,
                  !isConnected && styles.btnDisabled,
                  pressed && isConnected && styles.pressedBg,
                ]}
                onPress={() => {
                  Keyboard.dismiss()
                  onClose()
                  onOpenCreateWorkspace()
                }}
              >
                <FolderPlus size={15} color={isConnected ? colors.ink : colors.muted} strokeWidth={1.9} />
                <Text style={styles.modalItemText} numberOfLines={1}>{strings.sessions.addWorkspace}</Text>
              </Pressable>
            </>
          )}
        </ScrollView>
      </Animated.View>
    </View>
  )
}
