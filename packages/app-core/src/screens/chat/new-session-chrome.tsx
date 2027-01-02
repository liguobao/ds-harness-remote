import { memo } from 'react'
import { ActivityIndicator, Keyboard, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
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
import { Alert } from '../../ui/alert'
import { GroupCard, IconButton } from '../../ui/components'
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

export type NewSessionSwitchingSlot = 'device' | 'agent' | 'project'

export interface NewSessionTargetBarProps {
  deviceName?: string
  devicePlatform?: string
  connectionPhase: string
  backend: AgentBackend
  workspaceTitle?: string
  busy?: boolean
  switchingSlot?: NewSessionSwitchingSlot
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
  switchingSlot,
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
  const deviceInteractive = canSwitchDevice && onPressDevice !== undefined
  const deviceBusy = switchingSlot === 'device'
  const agentBusy = switchingSlot === 'agent'
  const projectBusy = switchingSlot === 'project'

  const hostLeading = deviceBusy ? (
    <View style={styles.segmentIconSlot}>
      <ActivityIndicator size="small" color={colors.muted} style={styles.segmentSpinner} />
    </View>
  ) : (
    <View style={styles.segmentIconSlot}>
      <HostIcon size={14} color={colors.muted} strokeWidth={1.9} />
      <View style={[styles.hostDot, { backgroundColor: dotColor }]} />
    </View>
  )

  return (
    <View style={styles.unifiedBar}>
      {deviceInteractive ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${strings.chat.selectDevice} · ${deviceLabel}`}
          accessibilityState={{ disabled: busy, busy: deviceBusy }}
          hitSlop={{ top: 2, bottom: 2, left: 0, right: 0 }}
          onPress={() => {
            if (busy) return
            Keyboard.dismiss()
            onPressDevice()
          }}
          style={({ pressed }) => [
            styles.segmentHost,
            busy && !deviceBusy && styles.segmentDimmed,
            pressed && !busy && styles.segmentPressed,
          ]}
        >
          {hostLeading}
          <Text numberOfLines={1} ellipsizeMode="tail" style={styles.segmentText}>
            {deviceLabel}
          </Text>
          <ChevronDown size={12} color={colors.muted} strokeWidth={2} />
        </Pressable>
      ) : (
        <View
          accessible
          accessibilityLabel={deviceLabel}
          style={styles.segmentHost}
        >
          {hostLeading}
          <Text numberOfLines={1} ellipsizeMode="tail" style={styles.segmentText}>
            {deviceLabel}
          </Text>
        </View>
      )}

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${strings.chat.selectAgent} · ${agentLabel}`}
        accessibilityState={{ disabled: busy, busy: agentBusy }}
        hitSlop={{ top: 2, bottom: 2, left: 0, right: 0 }}
        onPress={() => {
          if (busy) return
          Keyboard.dismiss()
          onPressAgent()
        }}
        style={({ pressed }) => [
          styles.segmentAgent,
          busy && !agentBusy && styles.segmentDimmed,
          pressed && !busy && styles.segmentPressed,
        ]}
      >
        <View style={styles.segmentIconSlot}>
          {agentBusy ? (
            <ActivityIndicator size="small" color={colors.muted} style={styles.segmentSpinner} />
          ) : (
            <Bot size={14} color={colors.muted} strokeWidth={1.9} />
          )}
        </View>
        <Text numberOfLines={1} ellipsizeMode="tail" style={styles.segmentText}>
          {agentLabel}
        </Text>
        <ChevronDown size={12} color={colors.muted} strokeWidth={2} />
      </Pressable>

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${strings.chat.selectProject} · ${projectLabel}`}
        accessibilityState={{ disabled: busy, busy: projectBusy }}
        hitSlop={{ top: 2, bottom: 2, left: 0, right: 0 }}
        onPress={() => {
          if (busy) return
          Keyboard.dismiss()
          onPressProject()
        }}
        style={({ pressed }) => [
          styles.segmentProject,
          busy && !projectBusy && styles.segmentDimmed,
          pressed && !busy && styles.segmentPressed,
        ]}
      >
        <View style={styles.segmentIconSlot}>
          {projectBusy ? (
            <ActivityIndicator size="small" color={colors.muted} style={styles.segmentSpinner} />
          ) : workspaceTitle !== undefined ? (
            <Folder size={14} color={colors.muted} strokeWidth={1.9} />
          ) : (
            <FolderPlus size={14} color={colors.muted} strokeWidth={1.9} />
          )}
        </View>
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
    <SheetModal visible={visible} onClose={onClose} onClosed={onDismiss}>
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
          <View accessibilityRole="radiogroup" accessibilityLabel={strings.chat.selectAgent} style={styles.radioList}>
            {options.map(option => {
              const chosen = option.value === backend
              const descriptionMap = strings.sessions.backendDescriptions as Record<string, string | undefined>
              const detail = descriptionMap[option.value] ?? strings.sessions.customAcpDescription
              return (
                <Pressable
                  key={option.value}
                  accessibilityRole="radio"
                  accessibilityLabel={`${option.name}, ${detail}`}
                  accessibilityState={{ checked: chosen }}
                  onPress={() => onSelect(option.value)}
                  style={({ pressed }) => [
                    styles.radioRow,
                    chosen && styles.radioRowSelected,
                    pressed && styles.radioRowPressed,
                  ]}
                >
                  <View style={styles.radioCopy}>
                    <Text style={[styles.radioLabel, chosen && styles.radioLabelSelected]} numberOfLines={1}>
                      {option.name}
                    </Text>
                    <Text style={styles.radioDetail} numberOfLines={2}>
                      {detail}
                    </Text>
                  </View>
                  {chosen && <Check size={18} color={colors.primary} strokeWidth={2.2} />}
                </Pressable>
              )
            })}
          </View>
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
    <SheetModal visible={visible} onClose={onClose} onClosed={onDismiss}>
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
            <View accessibilityRole="radiogroup" accessibilityLabel={strings.chat.selectProject} style={styles.radioList}>
              {workspaces.map(workspace => {
                const chosen = workspace.workspaceId === currentWorkspaceId
                return (
                  <Pressable
                    key={workspace.workspaceId}
                    accessibilityRole="radio"
                    accessibilityLabel={`${workspace.title}, ${workspace.path}`}
                    accessibilityState={{ checked: chosen }}
                    onPress={() => onSelect(workspace)}
                    style={({ pressed }) => [
                      styles.radioRow,
                      chosen && styles.radioRowSelected,
                      pressed && styles.radioRowPressed,
                    ]}
                  >
                    <View style={styles.radioCopy}>
                      <Text style={[styles.radioLabel, chosen && styles.radioLabelSelected]} numberOfLines={1}>
                        {workspace.title}
                      </Text>
                      <Text style={styles.radioDetail} numberOfLines={1} ellipsizeMode="middle">
                        {workspace.path}
                      </Text>
                    </View>
                    {chosen && <Check size={18} color={colors.primary} strokeWidth={2.2} />}
                  </Pressable>
                )
              })}
            </View>
          </GroupCard>
        ) : (
          <View style={styles.emptyCard}>
            <Text style={styles.emptyTitle}>{strings.chat.workspacePickerEmptyTitle}</Text>
            <Text style={styles.emptyBody}>{strings.chat.workspacePickerEmptyBody}</Text>
          </View>
        )}
        <View style={styles.sheetFooter}>
          <GroupCard>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={connected ? strings.sessions.addWorkspace : `${strings.sessions.addWorkspace} · ${strings.plugins.connectHostFirst}`}
              onPress={() => {
                if (!connected) {
                  Alert.alert(strings.sessions.addWorkspace, strings.plugins.connectHostFirst)
                  return
                }
                onCreateWorkspace()
              }}
              style={({ pressed }) => [
                styles.radioRow,
                !connected && styles.segmentDimmed,
                pressed && styles.radioRowPressed,
              ]}
            >
              <View style={styles.radioCopy}>
                <Text style={styles.radioLabel} numberOfLines={1}>{strings.sessions.addWorkspace}</Text>
                {!connected && (
                  <Text style={styles.radioDetail} numberOfLines={1}>{strings.plugins.connectHostFirst}</Text>
                )}
              </View>
              <FolderPlus size={18} color={connected ? colors.primary : colors.muted} strokeWidth={1.9} />
            </Pressable>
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
  const surfaceFill = colors.surfaceMuted ?? colors.surfaceStrong
  const t = compactType

  return StyleSheet.create({
    unifiedBar: {
      flexDirection: 'row',
      alignItems: 'center',
      minHeight: 44,
      paddingHorizontal: 4,
      paddingVertical: 2,
      gap: 2,
      marginBottom: 8,
      ...continuousRadius(radius.pill),
      backgroundColor: surfaceFill,
      borderWidth: boundaryWidth,
      borderColor: boundaryColor,
    },
    segmentHost: {
      flex: 1.05,
      minWidth: 0,
      minHeight: 40,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 4,
      paddingHorizontal: 8,
      borderRadius: radius.pill,
    },
    segmentAgent: {
      flexShrink: 0,
      maxWidth: '36%',
      minHeight: 40,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 4,
      paddingHorizontal: 8,
      borderRadius: radius.pill,
    },
    segmentProject: {
      flex: 1.15,
      minWidth: 0,
      minHeight: 40,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 4,
      paddingHorizontal: 8,
      borderRadius: radius.pill,
    },
    segmentIconSlot: {
      width: 16,
      height: 16,
      alignItems: 'center',
      justifyContent: 'center',
      position: 'relative',
      flexShrink: 0,
    },
    segmentSpinner: {
      transform: [{ scale: 0.72 }],
    },
    segmentText: {
      ...t.small,
      fontSize: 13,
      lineHeight: 18,
      fontWeight: '500',
      letterSpacing: 0,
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
    segmentDimmed: {
      opacity: highContrast ? 0.78 : 0.6,
    },
    hostDot: {
      position: 'absolute',
      top: -1,
      right: -2,
      width: 6.5,
      height: 6.5,
      borderRadius: 3.25,
      borderWidth: 1.2,
      borderColor: surfaceFill,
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
      lineHeight: 24,
      fontWeight: '700',
      color: colors.ink,
    },
    sheetList: {
      paddingBottom: spacing.md,
    },
    sheetFooter: {
      marginTop: spacing.sm,
    },
    radioList: {
      padding: 4,
      gap: 2,
    },
    radioRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.sm,
      minHeight: 50,
      paddingHorizontal: spacing.sm,
      paddingVertical: 10,
      borderRadius: radius.md,
    },
    radioRowSelected: {
      backgroundColor: colors.primarySoft,
    },
    radioRowPressed: {
      backgroundColor: colors.surfaceStrong,
    },
    radioCopy: {
      flex: 1,
      minWidth: 0,
      gap: 2,
    },
    radioLabel: {
      ...t.body,
      fontSize: 15,
      lineHeight: 21,
      fontWeight: '500',
      color: colors.ink,
    },
    radioLabelSelected: {
      fontWeight: '600',
    },
    radioDetail: {
      ...t.small,
      fontSize: 13,
      lineHeight: 18,
      color: colors.muted,
    },
    emptyCard: {
      paddingVertical: spacing.md,
      paddingHorizontal: spacing.sm,
      gap: spacing.xs,
    },
    emptyTitle: {
      ...t.bodyStrong,
      fontSize: 15,
      lineHeight: 21,
      color: colors.ink,
    },
    emptyBody: {
      ...t.small,
      fontSize: 13,
      lineHeight: 19,
      color: colors.muted,
    },
  })
}
