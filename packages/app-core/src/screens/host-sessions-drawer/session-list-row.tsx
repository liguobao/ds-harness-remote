import { memo, useEffect, useRef } from 'react'
import { Animated, Easing, Pressable, StyleSheet, Text, View } from 'react-native'
import { Archive, LoaderCircle } from 'lucide-react-native'
import type { AttentionStatus } from '@ds-harness-remote/protocol'
import type { RemoteSession } from '../../types'
import { strings } from '../../locales/i18n'
import { spacing } from '../../ui/theme'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { OfficialMenuIcons } from '../../ui/official-menu-icons'
import { attentionStatusVisual } from '../attention-inbox-sheet'
import { HandoffOriginBadge } from '../chat/handoff-badge'
import { nestedSessionIndent, sessionIconSize } from './styles'
import type { DrawerStyles } from './types'

const RunningRing = memo(function RunningRing({
  color,
  strokeWidth,
}: {
  color: string
  strokeWidth: number
}) {
  const spin = useRef(new Animated.Value(0)).current

  useEffect(() => {
    spin.setValue(0)
    const loop = Animated.loop(
      Animated.timing(spin, {
        toValue: 1,
        duration: 850,
        easing: Easing.linear,
        useNativeDriver: true,
        isInteraction: false,
      }),
    )
    loop.start()
    return () => {
      loop.stop()
    }
  }, [spin])

  const rotate = spin.interpolate({
    inputRange: [0, 1],
    outputRange: ['0deg', '360deg'],
  })

  return (
    <Animated.View style={{ transform: [{ rotate }] }}>
      <LoaderCircle size={sessionIconSize} color={color} strokeWidth={strokeWidth} />
    </Animated.View>
  )
})

export interface SessionListRowProps {
  item: RemoteSession
  displayTitle: string
  handoffSourceLabel?: string
  sectionId: string
  accountKey: string
  index: number
  isSelected: boolean
  indented: boolean
  attentionStatus?: AttentionStatus
  animateRunning: boolean
  scheme: Parameters<typeof attentionStatusVisual>[2]
  isPinned: boolean
  isArchived: boolean
  depth: number
  isDragging: boolean
  dropAbove: boolean
  dropBelow: boolean
  timeStr: string
  language: string
  styles: DrawerStyles
  colors: ThemeColors
  onPress: (item: RemoteSession, isSelected: boolean) => void
  onLongPress: (item: RemoteSession, sectionId: string, accountKey: string, index: number, isPinned: boolean) => void
  onOpenMenu: (item: RemoteSession) => void
  onTouchStart: (pageY: number) => void
  onTouchMove: (item: RemoteSession, sectionId: string, pageY: number) => void
  onTouchEnd: (item: RemoteSession, sectionId: string, isPinned: boolean) => void
  onTouchCancel: () => void
}

export const SessionListRow = memo(function SessionListRow({
  item,
  displayTitle,
  handoffSourceLabel,
  sectionId,
  accountKey,
  index,
  isSelected,
  indented,
  attentionStatus,
  animateRunning,
  scheme,
  isPinned,
  isArchived,
  depth,
  isDragging,
  dropAbove,
  dropBelow,
  timeStr,
  language: _language,
  styles,
  colors,
  onPress,
  onLongPress,
  onOpenMenu,
  onTouchStart,
  onTouchMove,
  onTouchEnd,
  onTouchCancel,
}: SessionListRowProps) {
  const { highContrast } = useTheme()
  const status = attentionStatus && attentionStatusVisual(attentionStatus, colors, scheme, highContrast)
  const strokeWidth = highContrast ? 2.8 : 2.2
  const isUnreadCompleted = attentionStatus === 'completed_unread'
  const titleStyle = StyleSheet.flatten([
    styles.sessionText,
    (isSelected || isUnreadCompleted) && styles.sessionTextEmphasis,
    isSelected && styles.sessionTextSelected,
    isArchived && styles.archivedText,
  ])
  const handoffLabel = handoffSourceLabel !== undefined
    ? (handoffSourceLabel.length > 0 ? strings.handoff.badgeFrom(handoffSourceLabel) : strings.handoff.title)
    : undefined
  const accessibilityLabel = [
    displayTitle,
    handoffLabel,
    status?.label,
    isPinned ? strings.sessions.pinned : undefined,
    isArchived ? strings.sessions.filterArchivedOnlyShort : undefined,
    !status && timeStr ? timeStr : undefined,
  ].filter(Boolean).join(', ')

  const trailingMeta = status && animateRunning
    ? <RunningRing color={status.fg} strokeWidth={strokeWidth} />
    : isUnreadCompleted
      ? <View style={[styles.unreadDot, { backgroundColor: colors.primary }]} />
      : status
        ? <status.Icon size={sessionIconSize} color={status.fg} strokeWidth={strokeWidth} />
        : timeStr
          ? <Text style={styles.timeText} numberOfLines={1}>{timeStr}</Text>
          : null

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={strings.sessions.moreActions}
      accessibilityState={{ selected: isSelected }}
      accessibilityActions={[
        { name: 'moreActions', label: strings.sessions.moreActions },
        { name: 'longpress', label: strings.sessions.moreActions },
      ]}
      onAccessibilityAction={event => {
        const action = event.nativeEvent.actionName
        if (action === 'moreActions' || action === 'longpress') {
          onOpenMenu(item)
        }
      }}
      onPress={() => onPress(item, isSelected)}
      onLongPress={() => onLongPress(item, sectionId, accountKey, index, isPinned)}
      delayLongPress={300}
      onTouchStart={e => onTouchStart(e.nativeEvent.pageY)}
      onTouchMove={e => onTouchMove(item, sectionId, e.nativeEvent.pageY)}
      onTouchEnd={() => onTouchEnd(item, sectionId, isPinned)}
      onTouchCancel={onTouchCancel}
      style={({ pressed }) => [
        styles.sessionRow,
        indented && styles.sessionRowIndented,
        depth > 0 && { paddingLeft: (indented ? spacing.lg + spacing.xs : spacing.md) + nestedSessionIndent(depth) },
        isSelected && styles.sessionRowSelected,
        pressed && styles.pressedBg,
        isDragging && styles.sessionRowDragging,
        dropAbove && styles.dropTargetAbove,
        dropBelow && styles.dropTargetBelow,
      ]}
    >
      {dropAbove && <View pointerEvents="none" style={styles.dropIndicatorTop} />}
      {dropBelow && <View pointerEvents="none" style={styles.dropIndicatorBottom} />}
      <Text style={titleStyle} numberOfLines={1} ellipsizeMode="tail">
        {displayTitle}
      </Text>
      {handoffSourceLabel !== undefined && (
        <View style={styles.handoffBadgeSlot}>
          <HandoffOriginBadge sourceLabel={handoffSourceLabel} selected={isSelected} compact />
        </View>
      )}
      {isArchived && (
        <View style={styles.archivedIndicator} accessibilityLabel={strings.sessions.filterArchivedOnlyShort}>
          <Archive size={13} color={colors.subtle} strokeWidth={1.8} />
        </View>
      )}
      {isPinned && (
        <View style={styles.pinIndicator} accessibilityLabel={strings.sessions.pinned}>
          <OfficialMenuIcons.pinFill size={12} color={colors.muted} />
        </View>
      )}
      {trailingMeta !== null && (
        <View style={styles.trailingMetaSlot}>
          {trailingMeta}
        </View>
      )}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${displayTitle}, ${strings.sessions.moreActions}`}
        hitSlop={{ top: 3, bottom: 3, left: 4, right: 4 }}
        onPress={e => {
          e.stopPropagation()
          onOpenMenu(item)
        }}
        style={({ pressed }) => [styles.moreActionBtn, pressed && styles.pressedBg]}
      >
        <OfficialMenuIcons.ellipsis size={15} color={colors.muted} />
      </Pressable>
    </Pressable>
  )
})
