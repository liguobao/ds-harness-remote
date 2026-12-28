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
import { harnessDisplayName } from '../../lib/handoff-preview'
import { strings } from '../../locales/i18n'
import type { AgentBackend, WorkspaceView } from '../../types'
import { GroupCard, GroupRow, IconButton } from '../../ui/components'
import { continuousRadius } from '../../ui/platform-style'
import { SheetModal } from '../../ui/sheet'
import { compactType, radius, spacing } from '../../ui/theme'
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

export interface NewSessionTargetBarProps {
  deviceName?: string
  devicePlatform?: string
  connectionPhase: string
  backend: AgentBackend
  workspaceTitle?: string
  busy?: boolean
  canSwitchDevice: boolean
  onPressDevice?: () => void
  onPressAgent: () => void
  onPressProject: () => void
}

export const NewSessionTargetBar = memo(function NewSessionTargetBar({
  deviceName,
  devicePlatform,
  connectionPhase,
  backend,
  workspaceTitle,
  busy = false,
  canSwitchDevice,
  onPressDevice,
  onPressAgent,
  onPressProject,
}: NewSessionTargetBarProps) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const HostIcon = resolveHostPlatformIcon(devicePlatform)
  const dotColor = resolveHostDotColor(connectionPhase, colors)
  const deviceLabel = deviceName ?? strings.devices.title
  const agentLabel = harnessDisplayName(backend)
  const projectLabel = workspaceTitle ?? strings.chat.noProject

  return (
    <View style={styles.unifiedBar}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${strings.chat.selectDevice} · ${deviceLabel}`}
        accessibilityState={{ disabled: !canSwitchDevice || onPressDevice === undefined }}
        disabled={!canSwitchDevice || onPressDevice === undefined}
        onPress={() => {
          Keyboard.dismiss()
          onPressDevice?.()
        }}
        style={({ pressed }) => [
          styles.segmentFlex,
          (!canSwitchDevice || onPressDevice === undefined) && styles.segmentDisabled,
          pressed && canSwitchDevice && styles.segmentPressed,
        ]}
      >
        <View style={styles.hostIconWrap}>
          <HostIcon size={14} color={colors.muted} strokeWidth={1.9} />
          <View style={[styles.hostDot, { backgroundColor: dotColor }]} />
        </View>
        <Text numberOfLines={1} ellipsizeMode="tail" style={styles.segmentText}>
          {deviceLabel}
        </Text>
        <ChevronDown size={12} color={colors.muted} strokeWidth={2} />
      </Pressable>

      <View style={styles.segmentDivider} />

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${strings.chat.selectAgent} · ${agentLabel}`}
        accessibilityState={{ disabled: busy }}
        disabled={busy}
        onPress={() => {
          Keyboard.dismiss()
          onPressAgent()
        }}
        style={({ pressed }) => [
          styles.segmentCompact,
          busy && styles.segmentDisabled,
          pressed && !busy && styles.segmentPressed,
        ]}
      >
        <Bot size={14} color={colors.muted} strokeWidth={1.9} />
        <Text numberOfLines={1} ellipsizeMode="tail" style={styles.segmentText}>
          {agentLabel}
        </Text>
        <ChevronDown size={12} color={colors.muted} strokeWidth={2} />
      </Pressable>

      <View style={styles.segmentDivider} />

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${strings.chat.selectProject} · ${projectLabel}`}
        accessibilityState={{ disabled: busy }}
        disabled={busy}
        onPress={() => {
          Keyboard.dismiss()
          onPressProject()
        }}
        style={({ pressed }) => [
          styles.segmentFlex,
          busy && styles.segmentDisabled,
          pressed && !busy && styles.segmentPressed,
        ]}
      >
        {workspaceTitle !== undefined ? (
          <Folder size={14} color={colors.muted} strokeWidth={1.9} />
        ) : (
          <FolderPlus size={14} color={colors.muted} strokeWidth={1.9} />
        )}
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={[styles.segmentText, workspaceTitle === undefined && styles.segmentTextMuted]}
        >
          {projectLabel}
        </Text>
        <ChevronDown size={12} color={colors.muted} strokeWidth={2} />
      </Pressable>
    </View>
  )
})

export interface NewSessionAgentPickerModalProps {
  visible: boolean
  backend: AgentBackend
  backends: readonly AgentBackend[]
  customAcpBackends: readonly string[]
  onClose: () => void
  onDismiss?: () => void
  onSelect: (target: AgentBackend) => void
}

export const NewSessionAgentPickerModal = memo(function NewSessionAgentPickerModal({
  visible,
  backend,
  backends,
  customAcpBackends,
  onClose,
  onDismiss,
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
    <SheetModal visible={visible} onClose={onClose} onDismiss={onDismiss}>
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
  onDismiss?: () => void
  onSelect: (workspace: WorkspaceView) => void
  onCreateWorkspace: () => void
}

export const NewSessionProjectPickerModal = memo(function NewSessionProjectPickerModal({
  visible,
  workspaces,
  currentWorkspaceId,
  connected,
  onClose,
  onDismiss,
  onSelect,
  onCreateWorkspace,
}: NewSessionProjectPickerModalProps) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const listMaxHeight = usePickerListMaxHeight()

  return (
    <SheetModal visible={visible} onClose={onClose} onDismiss={onDismiss}>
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
    unifiedBar: {
      flexDirection: 'row',
      alignItems: 'center',
      height: 36,
      marginBottom: 8,
      ...continuousRadius(radius.pill),
      backgroundColor: colors.surfaceMuted ?? colors.surfaceStrong,
      borderWidth: boundaryWidth,
      borderColor: boundaryColor,
      overflow: 'hidden',
    },
    segmentFlex: {
      flex: 1,
      minWidth: 0,
      height: '100%',
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 5,
      paddingHorizontal: 10,
    },
    segmentCompact: {
      flexShrink: 0,
      maxWidth: '34%',
      height: '100%',
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 5,
      paddingHorizontal: 10,
    },
    segmentDivider: {
      width: boundaryWidth,
      height: 16,
      backgroundColor: boundaryColor,
      flexShrink: 0,
    },
    segmentText: {
      ...t.small,
      fontSize: 12.5,
      lineHeight: 16,
      fontWeight: '500',
      color: colors.ink,
      flexShrink: 1,
    },
    segmentTextMuted: {
      color: colors.muted,
    },
    segmentPressed: {
      backgroundColor: colors.surfaceStrong,
      opacity: highContrast ? 0.94 : 0.85,
    },
    segmentDisabled: {
      opacity: highContrast ? 0.78 : 0.55,
    },
    hostIconWrap: {
      width: 16,
      height: 16,
      alignItems: 'center',
      justifyContent: 'center',
      position: 'relative',
      flexShrink: 0,
    },
    hostDot: {
      position: 'absolute',
      top: -1,
      right: -2,
      width: 6.5,
      height: 6.5,
      borderRadius: 3.25,
      borderWidth: 1.2,
      borderColor: colors.surfaceMuted ?? colors.surfaceStrong,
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
