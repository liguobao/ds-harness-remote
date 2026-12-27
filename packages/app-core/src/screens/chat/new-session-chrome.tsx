import { memo } from 'react'
import { Keyboard, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import {
  Bot,
  Check,
  ChevronDown,
  Folder,
  FolderPlus,
  Laptop,
  Monitor,
  Server,
  X,
} from 'lucide-react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { harnessDisplayName } from '../../lib/handoff-preview'
import { strings } from '../../locales/i18n'
import type { AgentBackend, WorkspaceView } from '../../types'
import { GroupCard, GroupRow, IconButton } from '../../ui/components'
import { continuousRadius } from '../../ui/platform-style'
import { SheetModal } from '../../ui/sheet'
import { compactType, floatingShadow, radius, spacing } from '../../ui/theme'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { HARNESS_OPTIONS } from '../host-sessions-drawer/types'
import { usePickerListMaxHeight } from './modal'

export function resolveNewSessionGreeting(hour = new Date().getHours()): string {
  if (hour >= 5 && hour < 12) return strings.chat.greetingMorning
  if (hour >= 12 && hour < 18) return strings.chat.greetingAfternoon
  return strings.chat.greetingEvening
}

function resolveHostPlatformIcon(platform?: string) {
  if (platform === 'win32') return Monitor
  if (platform === 'linux') return Server
  return Laptop
}

function resolveHostDotColor(connectionPhase: string, colors: ThemeColors) {
  if (connectionPhase === 'connected') return colors.onlineDot
  if (connectionPhase === 'connecting' || connectionPhase === 'reconnecting') return colors.warning
  return colors.disabled
}

export interface NewSessionTopBarProps {
  showCloseButton: boolean
  deviceName?: string
  devicePlatform?: string
  connectionPhase: string
  canSwitchDevice: boolean
  onPressDevice?: () => void
  onClose: () => void
}

export const NewSessionTopBar = memo(function NewSessionTopBar({
  showCloseButton,
  deviceName,
  devicePlatform,
  connectionPhase,
  canSwitchDevice,
  onPressDevice,
  onClose,
}: NewSessionTopBarProps) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const insets = useSafeAreaInsets()
  const HostIcon = resolveHostPlatformIcon(devicePlatform)
  const dotColor = resolveHostDotColor(connectionPhase, colors)
  const deviceLabel = deviceName ?? strings.devices.title

  return (
    <View style={[styles.topBar, { paddingTop: insets.top + spacing.xs }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${strings.chat.selectDevice} · ${deviceLabel}`}
        disabled={!canSwitchDevice || onPressDevice === undefined}
        onPress={() => {
          Keyboard.dismiss()
          onPressDevice?.()
        }}
        style={({ pressed }) => [
          styles.deviceTopPill,
          (!canSwitchDevice || onPressDevice === undefined) && styles.pillDisabled,
          pressed && canSwitchDevice && styles.pillPressed,
        ]}
      >
        <View style={styles.hostIconWrap}>
          <HostIcon size={15} color={colors.ink} strokeWidth={1.9} />
          <View style={[styles.hostDot, { backgroundColor: dotColor }]} />
        </View>
        <Text numberOfLines={1} ellipsizeMode="tail" style={styles.deviceTopPillText}>
          {deviceLabel}
        </Text>
        <ChevronDown size={13} color={colors.muted} strokeWidth={2} />
      </Pressable>

      {showCloseButton && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={strings.chat.openHostSessions}
          hitSlop={6}
          onPress={() => {
            Keyboard.dismiss()
            onClose()
          }}
          style={({ pressed }) => [styles.closeBtn, pressed && styles.pillPressed]}
        >
          <X size={19} color={colors.ink} strokeWidth={2.1} />
        </Pressable>
      )}
    </View>
  )
})

export interface NewSessionTargetBarProps {
  backend: AgentBackend
  workspaceTitle?: string
  busy?: boolean
  onPressAgent: () => void
  onPressProject: () => void
}

export const NewSessionTargetBar = memo(function NewSessionTargetBar({
  backend,
  workspaceTitle,
  busy = false,
  onPressAgent,
  onPressProject,
}: NewSessionTargetBarProps) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const agentLabel = harnessDisplayName(backend)
  const projectLabel = workspaceTitle ?? strings.chat.noProject

  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="always"
      contentContainerStyle={styles.targetBarContent}
      style={styles.targetBar}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${strings.chat.selectAgent} · ${agentLabel}`}
        disabled={busy}
        onPress={() => {
          Keyboard.dismiss()
          onPressAgent()
        }}
        style={({ pressed }) => [
          styles.targetPill,
          busy && styles.pillDisabled,
          pressed && !busy && styles.pillPressed,
        ]}
      >
        <Bot size={15} color={colors.muted} strokeWidth={1.9} />
        <Text numberOfLines={1} ellipsizeMode="tail" style={styles.targetPillText}>
          {agentLabel}
        </Text>
        <ChevronDown size={13} color={colors.muted} strokeWidth={2} />
      </Pressable>

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${strings.chat.selectProject} · ${projectLabel}`}
        disabled={busy}
        onPress={() => {
          Keyboard.dismiss()
          onPressProject()
        }}
        style={({ pressed }) => [
          styles.targetPill,
          busy && styles.pillDisabled,
          pressed && !busy && styles.pillPressed,
        ]}
      >
        {workspaceTitle !== undefined ? (
          <Folder size={15} color={colors.muted} strokeWidth={1.9} />
        ) : (
          <FolderPlus size={15} color={colors.muted} strokeWidth={1.9} />
        )}
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={[styles.targetPillText, workspaceTitle === undefined && styles.targetPillTextMuted]}
        >
          {projectLabel}
        </Text>
        <ChevronDown size={13} color={colors.muted} strokeWidth={2} />
      </Pressable>
    </ScrollView>
  )
})

export interface NewSessionAgentPickerModalProps {
  visible: boolean
  backend: AgentBackend
  backends: readonly AgentBackend[]
  customAcpBackends: readonly string[]
  onClose: () => void
  onSelect: (target: AgentBackend) => void
}

export const NewSessionAgentPickerModal = memo(function NewSessionAgentPickerModal({
  visible,
  backend,
  backends,
  customAcpBackends,
  onClose,
  onSelect,
}: NewSessionAgentPickerModalProps) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const listMaxHeight = usePickerListMaxHeight()
  const options = [
    ...HARNESS_OPTIONS,
    ...customAcpBackends.map(id => ({ value: id as AgentBackend, name: harnessDisplayName(id) })),
  ].filter(option => backends.includes(option.value))

  return (
    <SheetModal visible={visible} onClose={onClose}>
      <View style={styles.sheetHeader}>
        <Text style={styles.sheetTitle} accessibilityRole="header">{strings.chat.selectAgent}</Text>
        <IconButton label={strings.common.close} icon={X} onPress={onClose} />
      </View>
      <ScrollView
        style={{ flexShrink: 1, maxHeight: listMaxHeight }}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.sheetList}
        nestedScrollEnabled
      >
        <GroupCard>
          {options.map((option, index) => {
            const chosen = option.value === backend
            const descriptionMap = strings.sessions.backendDescriptions as Record<string, string | undefined>
            return (
              <GroupRow
                key={option.value}
                first={index === 0}
                label={option.name}
                detail={descriptionMap[option.value] ?? strings.sessions.customAcpDescription}
                selected={chosen}
                chevron={false}
                accessory={chosen ? <Check size={19} color={colors.primary} strokeWidth={2.2} /> : undefined}
                onPress={() => onSelect(option.value)}
              />
            )
          })}
        </GroupCard>
      </ScrollView>
    </SheetModal>
  )
})

export interface NewSessionProjectPickerModalProps {
  visible: boolean
  workspaces: readonly WorkspaceView[]
  currentWorkspaceId?: string
  connected: boolean
  onClose: () => void
  onSelect: (workspace: WorkspaceView) => void
  onCreateWorkspace: () => void
}

export const NewSessionProjectPickerModal = memo(function NewSessionProjectPickerModal({
  visible,
  workspaces,
  currentWorkspaceId,
  connected,
  onClose,
  onSelect,
  onCreateWorkspace,
}: NewSessionProjectPickerModalProps) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const listMaxHeight = usePickerListMaxHeight()

  return (
    <SheetModal visible={visible} onClose={onClose}>
      <View style={styles.sheetHeader}>
        <Text style={styles.sheetTitle} accessibilityRole="header">{strings.chat.selectProject}</Text>
        <IconButton label={strings.common.close} icon={X} onPress={onClose} />
      </View>
      <ScrollView
        style={{ flexShrink: 1, maxHeight: listMaxHeight }}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.sheetList}
        nestedScrollEnabled
      >
        {workspaces.length > 0 ? (
          <GroupCard>
            {workspaces.map((workspace, index) => {
              const chosen = workspace.workspaceId === currentWorkspaceId
              return (
                <GroupRow
                  key={workspace.workspaceId}
                  first={index === 0}
                  label={workspace.title}
                  detail={workspace.path}
                  selected={chosen}
                  chevron={false}
                  accessory={chosen ? <Check size={19} color={colors.primary} strokeWidth={2.2} /> : undefined}
                  onPress={() => onSelect(workspace)}
                />
              )
            })}
          </GroupCard>
        ) : (
          <View style={styles.emptyCard}>
            <Text style={styles.emptyTitle}>{strings.chat.workspacePickerEmptyTitle}</Text>
            <Text style={styles.emptyBody}>{strings.chat.workspacePickerEmptyBody}</Text>
          </View>
        )}
        <View style={styles.sheetFooter}>
          <GroupCard>
            <GroupRow
              first
              label={strings.sessions.addWorkspace}
              disabled={!connected}
              chevron={false}
              accessory={<FolderPlus size={18} color={connected ? colors.primary : colors.muted} strokeWidth={1.9} />}
              onPress={onCreateWorkspace}
            />
          </GroupCard>
        </View>
      </ScrollView>
    </SheetModal>
  )
})

function createStyles(colors: ThemeColors) {
  const highContrast = colors.outlineWidth > 0
  const boundaryWidth = highContrast ? colors.outlineWidth : StyleSheet.hairlineWidth
  const boundaryColor = highContrast ? colors.outline : colors.separator
  const t = compactType

  return StyleSheet.create({
    topBar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingBottom: spacing.xs,
    },
    deviceTopPill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 7,
      height: 36,
      maxWidth: '78%',
      paddingHorizontal: 12,
      ...continuousRadius(radius.pill),
      backgroundColor: colors.surfaceMuted ?? colors.surfaceStrong,
      borderWidth: highContrast ? colors.outlineWidth : 0,
      borderColor: colors.outline,
      flexShrink: 1,
    },
    deviceTopPillText: {
      ...t.small,
      fontSize: 13.5,
      lineHeight: 18,
      fontWeight: '500',
      color: colors.ink,
      flexShrink: 1,
    },
    closeBtn: {
      width: 38,
      height: 38,
      borderRadius: 19,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
      backgroundColor: colors.elevated,
      borderWidth: boundaryWidth,
      borderColor: boundaryColor,
      ...floatingShadow(colors, 'low'),
    },
    targetBar: {
      flexGrow: 0,
      marginBottom: 8,
    },
    targetBarContent: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingHorizontal: 2,
    },
    targetPill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      height: 34,
      maxWidth: 210,
      paddingHorizontal: 12,
      ...continuousRadius(radius.pill),
      backgroundColor: colors.elevated,
      borderWidth: boundaryWidth,
      borderColor: boundaryColor,
    },
    targetPillText: {
      ...t.small,
      fontSize: 13.5,
      lineHeight: 18,
      fontWeight: '500',
      color: colors.ink,
      flexShrink: 1,
    },
    targetPillTextMuted: {
      color: colors.muted,
    },
    hostIconWrap: {
      width: 17,
      height: 17,
      alignItems: 'center',
      justifyContent: 'center',
      position: 'relative',
      flexShrink: 0,
    },
    hostDot: {
      position: 'absolute',
      top: -1,
      right: -2,
      width: 7,
      height: 7,
      borderRadius: 3.5,
      borderWidth: 1.2,
      borderColor: colors.surfaceMuted ?? colors.surfaceStrong,
    },
    pillPressed: {
      backgroundColor: colors.surfaceStrong,
      opacity: highContrast ? 0.94 : 0.88,
    },
    pillDisabled: {
      opacity: highContrast ? 0.78 : 0.55,
    },
    sheetHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingLeft: spacing.xs,
      marginBottom: spacing.xs,
    },
    sheetTitle: {
      ...t.heading,
      fontSize: 18,
      fontWeight: '700',
      color: colors.ink,
    },
    sheetList: {
      paddingBottom: spacing.md,
    },
    sheetFooter: {
      marginTop: spacing.sm,
    },
    emptyCard: {
      paddingVertical: spacing.md,
      paddingHorizontal: spacing.sm,
      gap: spacing.xs,
    },
    emptyTitle: {
      ...t.bodyStrong,
      color: colors.ink,
    },
    emptyBody: {
      ...t.small,
      color: colors.muted,
    },
  })
}
