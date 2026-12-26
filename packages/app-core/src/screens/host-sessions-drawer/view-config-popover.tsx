import { Animated, Keyboard, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { Check, ChevronRight, FolderPlus, Laptop, Monitor, Server } from 'lucide-react-native'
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
  const canOpenDeviceInfo = connectionPhase === 'connected' && onOpenDeviceInfo !== undefined

  return (
    <View style={styles.popoverLayer} pointerEvents="box-none">
      {/* 全屏透明遮罩：点击关闭浮窗，不会穿透到下层 */}
      <Pressable
        style={StyleSheet.absoluteFill}
        accessibilityRole="button"
        accessibilityLabel={strings.common.close}
        onPress={onClose}
      />
      {/* 浮窗内容：位于遮罩之上，点击不会穿透 */}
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
          <Text style={styles.modalSectionLabel}>{strings.devices.title}</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${hostTitle} · ${hostStatusLabel} · ${strings.remoteHosts.switchTitle}`}
            disabled={onOpenHostSwitcher === undefined}
            style={({ pressed }) => [styles.modalItem, pressed && styles.pressedBg]}
            onPress={() => {
              Keyboard.dismiss()
              onClose()
              onOpenHostSwitcher?.()
            }}
          >
            <View style={styles.modalDeviceLeading}>
              <View style={styles.deviceIconWrap}>
                <HostIcon size={16} color={colors.ink} strokeWidth={1.9} />
                <View style={[styles.popoverDeviceStatusDot, { backgroundColor: hostStatusDotColor }]} />
              </View>
              <Text style={styles.modalItemText} numberOfLines={1}>{hostTitle}</Text>
            </View>
            <View style={styles.modalItemTrailing}>
              <Text style={styles.modalItemValue} numberOfLines={1}>{hostStatusLabel}</Text>
              {onOpenHostSwitcher !== undefined && (
                <ChevronRight size={14} color={colors.muted} strokeWidth={2} />
              )}
            </View>
          </Pressable>
          {canOpenDeviceInfo && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={strings.devices.openInfo}
              style={({ pressed }) => [styles.modalItem, pressed && styles.pressedBg]}
              onPress={() => {
                Keyboard.dismiss()
                onClose()
                onOpenDeviceInfo()
              }}
            >
              <Text style={styles.modalItemText} numberOfLines={1}>{strings.devices.info}</Text>
              <ChevronRight size={14} color={colors.muted} strokeWidth={2} />
            </Pressable>
          )}

          {drawerMode === 'agent' && (
            <>
              <View style={styles.modalDivider} />

              <Text style={styles.modalSectionLabel}>{strings.sessions.workspaces}</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`${strings.sessions.agentPlatform} · ${harnessDisplayName(backend)}`}
                style={({ pressed }) => [styles.modalItem, pressed && styles.pressedBg]}
                onPress={() => {
                  onClose()
                  onOpenHarnessPicker()
                }}
              >
                <Text style={styles.modalItemText} numberOfLines={1}>{strings.sessions.agentPlatform}</Text>
                <View style={styles.modalItemTrailing}>
                  <Text style={styles.modalItemValue} numberOfLines={1}>{harnessDisplayName(backend)}</Text>
                  <ChevronRight size={14} color={colors.muted} strokeWidth={2} />
                </View>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={strings.sessions.addWorkspace}
                style={({ pressed }) => [styles.modalItem, pressed && styles.pressedBg]}
                onPress={() => {
                  onClose()
                  onOpenCreateWorkspace()
                }}
              >
                <Text style={styles.modalItemText} numberOfLines={1}>{strings.sessions.addWorkspace}</Text>
                <FolderPlus size={15} color={colors.muted} strokeWidth={1.9} />
              </Pressable>

              <View style={styles.modalDivider} />

              <Text style={styles.modalSectionLabel}>{strings.sessions.groupBy}</Text>
              <Pressable style={({ pressed }) => [styles.modalItem, pressed && styles.pressedBg]} onPress={() => { onSelectGroupBy('workspace'); onClose() }}>
                <Text style={styles.modalItemText}>{strings.sessions.groupByWorkspace}</Text>
                {groupBy === 'workspace' && <Check size={16} color={colors.primary} strokeWidth={2.2} />}
              </Pressable>
              <Pressable style={({ pressed }) => [styles.modalItem, pressed && styles.pressedBg]} onPress={() => { onSelectGroupBy('workspace-tree'); onClose() }}>
                <Text style={styles.modalItemText}>{strings.sessions.groupByWorkspaceTree}</Text>
                {groupBy === 'workspace-tree' && <Check size={16} color={colors.primary} strokeWidth={2.2} />}
              </Pressable>
              <Pressable style={({ pressed }) => [styles.modalItem, pressed && styles.pressedBg]} onPress={() => { onSelectGroupBy('list'); onClose() }}>
                <Text style={styles.modalItemText}>{strings.sessions.groupByList}</Text>
                {groupBy === 'list' && <Check size={16} color={colors.primary} strokeWidth={2.2} />}
              </Pressable>

              <View style={styles.modalDivider} />

              <Text style={styles.modalSectionLabel}>{strings.sessions.orderBy}</Text>
              <Pressable style={({ pressed }) => [styles.modalItem, pressed && styles.pressedBg]} onPress={() => { onSelectOrderBy('manual'); onClose() }}>
                <Text style={styles.modalItemText}>{strings.sessions.orderManual}</Text>
                {orderBy === 'manual' && <Check size={16} color={colors.primary} strokeWidth={2.2} />}
              </Pressable>
              <Pressable style={({ pressed }) => [styles.modalItem, pressed && styles.pressedBg]} onPress={() => { onSelectOrderBy('updated'); onClose() }}>
                <Text style={styles.modalItemText}>{strings.sessions.orderUpdated}</Text>
                {orderBy === 'updated' && <Check size={16} color={colors.primary} strokeWidth={2.2} />}
              </Pressable>

              <View style={styles.modalDivider} />

              <Text style={styles.modalSectionLabel}>{strings.sessions.filterSessions}</Text>
              <Pressable style={({ pressed }) => [styles.modalItem, pressed && styles.pressedBg]} onPress={() => { onSelectFilterMode('hideArchived'); onClose() }}>
                <Text style={styles.modalItemText}>{strings.sessions.filterHideArchived}</Text>
                {filterMode === 'hideArchived' && <Check size={16} color={colors.primary} strokeWidth={2.2} />}
              </Pressable>
              <Pressable style={({ pressed }) => [styles.modalItem, pressed && styles.pressedBg]} onPress={() => { onSelectFilterMode('all'); onClose() }}>
                <Text style={styles.modalItemText}>{strings.sessions.filterAll}</Text>
                {filterMode === 'all' && <Check size={16} color={colors.primary} strokeWidth={2.2} />}
              </Pressable>
              <Pressable style={({ pressed }) => [styles.modalItem, pressed && styles.pressedBg]} onPress={() => { onSelectFilterMode('archivedOnly'); onClose() }}>
                <Text style={styles.modalItemText}>{strings.sessions.filterArchivedOnly}</Text>
                {filterMode === 'archivedOnly' && <Check size={16} color={colors.primary} strokeWidth={2.2} />}
              </Pressable>
            </>
          )}
        </ScrollView>
      </Animated.View>
    </View>
  )
}
