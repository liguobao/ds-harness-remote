import { useEffect, useMemo, useRef } from 'react'
import { Animated, Pressable, StyleSheet, Text } from 'react-native'
import { Bell, CheckCircle2, HelpCircle, ShieldAlert } from 'lucide-react-native'
import { strings } from '../../locales/i18n'
import { selectCrossHostAttentionCounts, useAttentionStore } from '../../state/attention-store'
import { useDownloadTasks } from '../../state/download-tasks'
import { useAppStore } from '../../state/store'
import { motionTokens } from '../../ui/motion'
import { useReduceMotion } from '../../ui/use-reduce-motion'
import { radius, type, type ThemeColors } from '../../ui/theme'
import { useTheme } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { resolvePillPriority } from './model'
import { attentionSurfacePalette } from './theme'

function createPillStyles(colors: ThemeColors) {
  return StyleSheet.create({
    inboxPill: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
      gap: 5,
      minHeight: 36,
      minWidth: 36,
      borderRadius: radius.pill,
      overflow: 'hidden',
    },
    inboxPillActive: {
      paddingHorizontal: 10,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
    },
    inboxPillCount: {
      ...type.caption,
      fontWeight: '700',
      fontVariant: ['tabular-nums'],
    },
    pressed: { opacity: colors.outlineWidth > 0 ? 0.92 : 0.72 },
  })
}

function useInboxCounts(viewingAgentSessionId?: string) {
  useAppStore(state => state.language)
  const devices = useAppStore(state => state.devices)
  const selectedDeviceId = useAppStore(state => state.selectedDevice?.deviceId)
  const connectionPhase = useAppStore(state => state.connection.phase)
  const items = useAttentionStore(state => state.items)
  const connectedHostId = connectionPhase === 'connected' ? selectedDeviceId : undefined
  const activeDownloads = useDownloadTasks(state => state.tasks.filter(task => !task.read).length)
  const running = useDownloadTasks(state => state.tasks.filter(task => task.state === 'running').length)
  const failed = useDownloadTasks(state => state.tasks.filter(task => !task.read && task.state === 'attention').length)
  const sessions = useMemo(
    () => selectCrossHostAttentionCounts({ devices, connectedHostId, activeItems: items, viewingAgentSessionId }),
    [devices, connectedHostId, items, viewingAgentSessionId],
  )

  const counts = {
    ...sessions,
    totalActive: sessions.totalActive + activeDownloads,
    runningSessions: sessions.runningSessions + running,
    failedUnread: sessions.failedUnread + failed,
    completedUnread: sessions.completedUnread + activeDownloads - running - failed,
  }
  return counts
}

export function ChatInboxButton({ onPress, sessionId }: { onPress: () => void; sessionId?: string }) {
  const counts = useInboxCounts(sessionId)
  const unread = Math.max(0, counts.totalActive - counts.runningSessions)
  const visible = unread > 0
  const { colors } = useTheme()
  const buttonWidth = unread > 99 ? 52 : 44
  const targetWidth = visible ? buttonWidth : 0
  const reduced = useReduceMotion()
  const width = useRef(new Animated.Value(targetWidth)).current
  useEffect(() => {
    const animation = Animated.timing(width, {
      toValue: targetWidth,
      duration: reduced ? 0 : motionTokens.duration.micro,
      useNativeDriver: false,
    })
    animation.start()
    return () => animation.stop()
  }, [targetWidth, reduced, width])

  return (
    <Animated.View style={{ width, overflow: 'hidden' }}>
      {visible && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={strings.attention.pillA11y(counts.totalUrgent, unread)}
          onPress={onPress}
          style={({ pressed }) => ({
            width: buttonWidth, height: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
            paddingEnd: 6, opacity: pressed ? 0.7 : 1,
          })}
        >
          <Bell size={20} color={colors.primary} strokeWidth={2.05} />
          <Text
            numberOfLines={1}
            maxFontSizeMultiplier={1.2}
            style={{
              bottom: 8, lineHeight: 16, includeFontPadding: false,
              fontSize: 10, fontWeight: '700', color: colors.primary,
            }}
          >
            {unread > 99 ? '99+' : unread}
          </Text>
        </Pressable>
      )}
    </Animated.View>
  )
}

/**
 * Compact pill placed in the HostSessionsDrawer footer to the left of Settings,
 * showing urgent/active counts across connected + online hosts and opening Attention Inbox.
 */
export function AttentionInboxPill({
  onPress,
  hideWhenEmpty = false,
}: {
  onPress: () => void
  hideWhenEmpty?: boolean
}) {
  const counts = useInboxCounts()
  const { colors, scheme, highContrast } = useTheme()
  const palette = useMemo(
    () => attentionSurfacePalette(colors, scheme, highContrast),
    [colors, scheme, highContrast],
  )
  const styles = useThemedStyles(createPillStyles)

  const { severity, displayCount, hasAny } = resolvePillPriority(counts)
  if (hideWhenEmpty && !hasAny) return null

  // 'active' covers both running and completed-unread; when only completed
  // items remain, show the green completed tone instead of the grey bell.
  const onlyCompleted = severity === 'active'
    && counts.runningSessions === 0
    && counts.completedUnread > 0
  const iconTint = severity === 'approval'
    ? palette.approval.fg
    : severity === 'question'
      ? palette.question.fg
      : severity === 'failed'
        ? palette.failed.fg
        : onlyCompleted
          ? palette.completed.fg
          : severity === 'active'
            ? palette.running.fg
            : colors.muted
  const borderTint = severity === 'approval'
    ? palette.approval.border
    : severity === 'question'
      ? palette.question.border
      : severity === 'failed'
        ? palette.failed.border
        : onlyCompleted
          ? palette.completed.border
          : severity === 'active'
            ? palette.running.border
            : colors.border

  const Icon = severity === 'approval'
    ? ShieldAlert
    : severity === 'question'
      ? HelpCircle
      : onlyCompleted
        ? CheckCircle2
        : Bell

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={strings.attention.pillA11y(counts.totalUrgent, counts.totalActive)}
      onPress={onPress}
      hitSlop={6}
      style={({ pressed }) => [
        styles.inboxPill,
        hasAny && [
          styles.inboxPillActive,
          { backgroundColor: colors.elevated, borderColor: borderTint },
        ],
        pressed && styles.pressed,
      ]}
    >
      <Icon size={16} color={iconTint} strokeWidth={2.05} />
      {hasAny && (
        <Text style={[styles.inboxPillCount, { color: colors.ink }]} numberOfLines={1}>
          {displayCount > 99 ? '99+' : displayCount}
        </Text>
      )}
    </Pressable>
  )
}
