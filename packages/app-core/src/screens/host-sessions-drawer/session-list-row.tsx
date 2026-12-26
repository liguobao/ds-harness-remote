import { memo } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import type { AttentionStatus } from '@ds-harness-remote/protocol'
import type { RemoteSession } from '../../types'
import { strings } from '../../locales/i18n'
import { spacing } from '../../ui/theme'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { OfficialMenuIcons } from '../../ui/official-menu-icons'
import { attentionStatusVisual } from '../attention-inbox-sheet'
import { HandoffOriginBadge } from '../chat/handoff-badge'
import type { DrawerStyles } from './types'

function RunningDotsGlyph({ color, styles }: { color: string; styles: DrawerStyles }) {
  return (
    <View style={styles.runningGlyphGrid} accessible={false}>
      <View style={[styles.runningGlyphDot, { backgroundColor: color }]} />
      <View style={[styles.runningGlyphDot, { backgroundColor: color }]} />
      <View style={[styles.runningGlyphDot, { backgroundColor: color }]} />
      <View style={[styles.runningGlyphDot, { backgroundColor: color }]} />
    </View>
  )
}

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
    !status && timeStr ? timeStr : undefined,
  ].filter(Boolean).join(', ')

  const trailingMeta = attentionStatus === 'running' && status
    ? <RunningDotsGlyph color={status.fg} styles={styles} />
    : isUnreadCompleted
      ? <View style={[styles.unreadDot, { backgroundColor: colors.primary }]} />
      : status
        ? <status.Icon size={15} color={status.fg} strokeWidth={2.2} />
        : timeStr
          ? <Text style={styles.timeText}>{timeStr}</Text>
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
        depth > 0 && { paddingLeft: (indented ? spacing.lg + spacing.xs : spacing.md) + depth * 14 },
        isSelected && styles.sessionRowSelected,
        pressed && styles.pressedBg,
        isDragging && styles.sessionRowDragging,
        dropAbove && styles.dropTargetAbove,
        dropBelow && styles.dropTargetBelow,
      ]}
    >
      <Text style={titleStyle} numberOfLines={1}>
        {displayTitle}
      </Text>
      {handoffSourceLabel !== undefined && (
        <View style={styles.handoffBadgeSlot}>
          <HandoffOriginBadge sourceLabel={handoffSourceLabel} selected={isSelected} compact />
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
    </Pressable>
  )
})
