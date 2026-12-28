import { useEffect, useState } from 'react'
import { Pressable, Text, View } from 'react-native'
import { DownloadRow } from './download-row'
import type { DownloadTask } from '../../state/download-tasks'
import { ChevronRight, Clock } from 'lucide-react-native'
import type { AttentionItem } from '@ds-harness-remote/protocol'
import { resolveAttentionBackendIdentity } from '../../lib/attention-backend'
import { strings } from '../../locales/i18n'
import type { ColorScheme, ThemeColors } from '../../ui/theme'
import { useTheme } from '../../ui/theme-context'
import { useReduceMotion } from '../../ui/use-reduce-motion'
import { ActivityStatusGlyph } from '../chat/activity-card-shared'
import { computeNextCountdownDelayMs, formatDetachedCountdown } from './model'
import type { AttentionInboxStyles } from './styles'
import {
  attentionStatusVisual,
  type AttentionSurfacePalette,
  type AttentionToneTokens,
} from './theme'

export interface AttentionInboxSection {
  key: string
  title: string
  data: AttentionItem[]
  downloads: DownloadTask[]
}

export function DetachedCountdownChip({
  expiresAt,
  tone,
  styles,
}: {
  expiresAt: number
  tone: AttentionToneTokens
  styles: AttentionInboxStyles
}) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const scheduleTick = () => {
      const delayMs = computeNextCountdownDelayMs(expiresAt, Date.now())
      if (delayMs === undefined) return
      timer = setTimeout(() => {
        if (!active) return
        setNow(Date.now())
        scheduleTick()
      }, delayMs)
    }
    setNow(Date.now())
    scheduleTick()
    return () => {
      active = false
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [expiresAt])

  const countdown = formatDetachedCountdown(expiresAt, now)
  if (countdown === undefined) return null

  return (
    <View
      style={[
        styles.countdownPill,
        { backgroundColor: tone.bg, borderColor: tone.border },
      ]}
    >
      <Clock size={11} color={tone.fg} strokeWidth={2.0} />
      <Text style={[styles.countdownText, { color: tone.fg }]}>
        {strings.attention.expiresIn(countdown)}
      </Text>
    </View>
  )
}

export function BackendGlyphBadge({
  accent,
  shortBadge,
  size = 'sm',
  styles,
}: {
  accent: string
  shortBadge: string
  size?: 'sm' | 'md'
  styles: AttentionInboxStyles
}) {
  return (
    <View
      style={[
        styles.backendGlyphMini,
        size === 'md' && styles.backendGlyphMd,
        { borderColor: `${accent}55` },
      ]}
    >
      <Text
        style={[
          styles.backendGlyphMiniText,
          size === 'md' && styles.backendGlyphMdText,
          { color: accent },
        ]}
      >
        {shortBadge}
      </Text>
    </View>
  )
}

export function AttentionInboxItemRow({
  item,
  first,
  disabled = false,
  onPress,
  colors,
  scheme,
  palette,
  styles,
}: {
  item: AttentionItem
  first: boolean
  disabled?: boolean
  onPress: () => void
  colors: ThemeColors
  scheme: ColorScheme
  palette: AttentionSurfacePalette
  styles: AttentionInboxStyles
}) {
  const { highContrast } = useTheme()
  const reduceMotion = useReduceMotion()
  const visual = attentionStatusVisual(item.status, colors, scheme, highContrast)
  const StatusIcon = visual.Icon
  const backendMeta = resolveAttentionBackendIdentity(item)
  const backendAccent = scheme === 'dark' ? backendMeta.accentDark : backendMeta.accentLight
  const isRunning = item.status === 'running'
  const isCompleted = item.status === 'completed_unread'
  // Running/completed live in their own titled sections, so the status pill
  // text would only repeat the section header. A leading glyph (spinning arc
  // for running, solid check for completed) scans as a column instead and
  // matches the chat activity glyphs.
  const showLeadingStatusGlyph = isRunning || isCompleted
  const titleText = item.sessionTitle.trim().length > 0
    ? item.sessionTitle.trim()
    : strings.sessions.untitled
  const initialCountdown = item.detachedExpiresAt !== undefined
    ? formatDetachedCountdown(item.detachedExpiresAt, Date.now())
    : undefined
  const a11yLabel = [
    visual.label,
    backendMeta.label,
    titleText,
    item.workspaceLabel,
    initialCountdown ? strings.attention.expiresIn(initialCountdown) : undefined,
  ].filter(Boolean).join(', ')

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={a11yLabel}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        !first && styles.rowBorder,
        pressed && !disabled && styles.rowPressed,
      ]}
    >
      {showLeadingStatusGlyph && (
        <View style={styles.statusGlyphSlot}>
          {isCompleted
            ? <ActivityStatusGlyph visual="completed" colors={colors} size={20} />
            : reduceMotion
              ? <StatusIcon size={18} color={visual.fg} strokeWidth={2.1} />
              : <ActivityStatusGlyph visual="running" colors={colors} size={20} />}
        </View>
      )}
      <View style={styles.rowBody}>
        <View style={styles.badgeRow}>
          {!showLeadingStatusGlyph && (
            <View
              style={[
                styles.statusPill,
                { backgroundColor: visual.bg, borderColor: visual.border },
              ]}
            >
              <StatusIcon size={12} color={visual.fg} strokeWidth={2.1} />
              <Text style={[styles.statusPillText, { color: visual.fg }]}>{visual.label}</Text>
            </View>
          )}
          <View style={styles.backendPill}>
            <BackendGlyphBadge
              accent={backendAccent}
              shortBadge={backendMeta.shortBadge}
              styles={styles}
            />
            <Text style={styles.backendText} numberOfLines={1}>{backendMeta.label}</Text>
          </View>
          {item.detachedExpiresAt !== undefined && (
            <DetachedCountdownChip
              expiresAt={item.detachedExpiresAt}
              tone={palette.approval}
              styles={styles}
            />
          )}
        </View>
        <Text style={[styles.rowTitle, isCompleted && styles.rowTitleFinished]} numberOfLines={1}>{titleText}</Text>
        {item.workspaceLabel ? (
          <Text style={styles.rowWorkspace} numberOfLines={1}>{item.workspaceLabel}</Text>
        ) : null}
        {item.summary ? (
          <Text style={styles.rowSummary} numberOfLines={2}>{item.summary}</Text>
        ) : null}
      </View>
      {!disabled && <ChevronRight size={16} color={colors.subtle} />}
    </Pressable>
  )
}

export function AttentionInboxSections({
  sections,
  disabled = false,
  onPressItem,
  colors,
  scheme,
  palette,
  styles,
}: {
  sections: readonly AttentionInboxSection[]
  disabled?: boolean
  onPressItem: (item: AttentionItem) => void
  colors: ThemeColors
  scheme: ColorScheme
  palette: AttentionSurfacePalette
  styles: AttentionInboxStyles
}) {
  return (
    <>
      {sections.map(section => (
        <View key={section.key} style={styles.sectionBlock}>
          <View style={styles.sectionHeaderRow}>
            <Text style={styles.sectionHeader}>{section.title}</Text>
            <Text style={styles.sectionCountText}>{section.data.length + section.downloads.length}</Text>
          </View>
          <View style={[styles.sectionCard, disabled && styles.sectionCardMuted]}>
            {section.downloads.map((task, idx) => (
              <DownloadRow key={task.ref.key} task={task} first={idx === 0} styles={styles} />
            ))}
            {section.data.map((item, idx) => (
              <AttentionInboxItemRow
                key={item.id}
                item={item}
                first={idx === 0 && !section.downloads.length}
                disabled={disabled}
                onPress={() => onPressItem(item)}
                colors={colors}
                scheme={scheme}
                palette={palette}
                styles={styles}
              />
            ))}
          </View>
        </View>
      ))}
    </>
  )
}
