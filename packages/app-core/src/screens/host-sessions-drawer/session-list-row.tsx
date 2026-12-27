import { memo, useEffect, useRef } from 'react'
import { Animated, Easing, Pressable, StyleSheet, Text, View } from 'react-native'
import type { AttentionStatus } from '@ds-harness-remote/protocol'
import type { RemoteSession } from '../../types'
import { strings } from '../../locales/i18n'
import { hexToRgba, spacing } from '../../ui/theme'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { OfficialMenuIcons } from '../../ui/official-menu-icons'
import { attentionStatusVisual } from '../attention-inbox-sheet'
import { HandoffOriginBadge } from '../chat/handoff-badge'
import type { DrawerStyles } from './types'

const RunningRing = memo(function RunningRing({
  color,
  highContrast,
  scheme,
  style,
}: {
  color: string
  highContrast: boolean
  scheme: Parameters<typeof attentionStatusVisual>[2]
  style: DrawerStyles['statusSpinnerRing']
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
    <Animated.View
      style={[
        style,
        {
          borderColor: hexToRgba(color, highContrast ? 0.36 : scheme === 'dark' ? 0.34 : 0.24),
          borderTopColor: color,
          transform: [{ rotate }],
        },
      ]}
    />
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
  outlinedGroup: boolean
  isFirstInCard: boolean
  isLastInCard: boolean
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
  onTouchStart: (pageY: number) => void
  onTouchMove: (item: RemoteSession, sectionId: string, pageY: number) => void
  onTouchEnd: (item: RemoteSession, sectionId: string, isPinned: boolean) => void
  onTouchCancel: () => void
  onMorePress: (item: RemoteSession) => void
}

export const SessionListRow = memo(function SessionListRow({
  item,
  displayTitle,
  handoffSourceLabel,
  sectionId,
  accountKey,
  index,
  isSelected,
  outlinedGroup,
  isFirstInCard,
  isLastInCard,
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
  onTouchStart,
  onTouchMove,
  onTouchEnd,
  onTouchCancel,
  onMorePress,
}: SessionListRowProps) {
  const { highContrast } = useTheme()
  const status = attentionStatus && attentionStatusVisual(attentionStatus, colors, scheme, highContrast)
  const titleStyle = StyleSheet.flatten([
    styles.sessionText,
    status !== undefined && !isSelected && !isArchived && styles.sessionTextActive,
    isSelected && styles.sessionTextSelected,
    isArchived && styles.archivedText,
  ])
  const handoffLabel = handoffSourceLabel !== undefined
    ? (handoffSourceLabel.length > 0 ? strings.handoff.badgeFrom(handoffSourceLabel) : strings.handoff.title)
    : undefined
  const accessibilityLabel = [displayTitle, handoffLabel, status?.label, isPinned ? strings.sessions.pinned : undefined].filter(Boolean).join(', ')

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected: isSelected }}
      onPress={() => onPress(item, isSelected)}
      onLongPress={() => onLongPress(item, sectionId, accountKey, index, isPinned)}
      delayLongPress={300}
      onTouchStart={e => onTouchStart(e.nativeEvent.pageY)}
      onTouchMove={e => onTouchMove(item, sectionId, e.nativeEvent.pageY)}
      onTouchEnd={() => onTouchEnd(item, sectionId, isPinned)}
      onTouchCancel={onTouchCancel}
      style={({ pressed }) => [
        styles.sessionRow,
        outlinedGroup && styles.groupedSessionRow,
        isFirstInCard && styles.sessionRowCardTop,
        outlinedGroup && isFirstInCard && styles.groupedSessionTop,
        outlinedGroup && isLastInCard && styles.groupedSessionBottom,
        isLastInCard && styles.sessionRowCardBottom,
        depth > 0 && { paddingLeft: spacing.lg + spacing.xs + depth * 14 },
        isSelected && styles.sessionRowSelected,
        pressed && styles.pressedBg,
        isDragging && styles.sessionRowDragging,
        dropAbove && styles.dropTargetAbove,
        dropBelow && styles.dropTargetBelow,
      ]}
    >
      {status && <View pointerEvents="none" style={[styles.statusAccentBar, { backgroundColor: status.border }]} />}
      <View style={styles.statusIndicatorSlot}>
        {status && (
          <View
            style={[
              styles.statusBadge,
              {
                backgroundColor: status.bg,
                borderColor: highContrast
                  ? status.border
                  : scheme === 'dark'
                    ? hexToRgba(status.border, 0.75)
                    : hexToRgba(status.border, 0.45),
                ...(highContrast ? { borderWidth: 1.5 } : scheme === 'dark' ? { borderWidth: 1 } : undefined),
              },
            ]}
          >
            {animateRunning
              ? <RunningRing color={status.fg} highContrast={highContrast} scheme={scheme} style={styles.statusSpinnerRing} />
              : <status.Icon size={12} color={status.fg} strokeWidth={2.4} />}
          </View>
        )}
      </View>
      <Text style={titleStyle} numberOfLines={1}>
        {displayTitle}
      </Text>
      {handoffSourceLabel !== undefined && (
        <View style={styles.handoffBadgeSlot}>
          <HandoffOriginBadge sourceLabel={handoffSourceLabel} selected={isSelected} compact />
        </View>
      )}
      {timeStr ? <Text style={styles.timeText}>{timeStr}</Text> : null}
      {isPinned && (
        <View style={styles.pinIndicator} accessibilityLabel={strings.sessions.pinned}>
          <OfficialMenuIcons.pinFill size={13} color={colors.ink} />
        </View>
      )}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={strings.sessions.moreActions}
        hitSlop={8}
        onPress={e => {
          e.stopPropagation()
          onMorePress(item)
        }}
        style={styles.moreActionBtn}
      >
        <OfficialMenuIcons.ellipsis size={16} color={colors.muted} />
      </Pressable>
    </Pressable>
  )
})
