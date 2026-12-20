import React, { useMemo, useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { ChevronDown, ChevronUp, FileDiff } from 'lucide-react-native'
import type { ParsedDiffReviewPrompt } from '../lib/unified-diff'
import { strings } from '../locales/i18n'
import { triggerSelectionHaptic } from './haptics'
import { continuousRadius, elevationStyle, monoFontFamily, tabularNumsStyle } from './platform-style'
import { spacing, type ThemeColors } from './theme'
import { useTheme } from './theme-context'

const PREVIEW_ROW_LIMIT = 3

function fileBaseName(path: string): string {
  const trimmed = path.trim()
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return idx >= 0 && idx < trimmed.length - 1 ? trimmed.slice(idx + 1) : trimmed
}

function normalizeExcerpt(body: string): string {
  return body.replace(/\s+/g, ' ').trim()
}

function DiffSnippet({ snippet, colors }: { snippet: string; colors: ThemeColors }) {
  const lines = useMemo(() => snippet.split(/\r?\n/), [snippet])
  const styles = useMemo(() => createStyles(colors), [colors])
  return (
    <View style={styles.snippetBox}>
      {lines.map((line, idx) => {
        const isHunk = line.startsWith('@@')
        const isAdd = !isHunk && line.startsWith('+')
        const isDel = !isHunk && line.startsWith('-')
        return (
          <View
            key={`${idx}-${line.slice(0, 12)}`}
            style={[
              styles.snippetLine,
              isAdd && { backgroundColor: colors.successSoft },
              isDel && { backgroundColor: colors.dangerSoft },
            ]}
          >
            <Text
              selectable
              selectionColor={colors.outlineWidth > 0 ? colors.selectionBg : undefined}
              style={[
                styles.snippetText,
                isAdd && { color: colors.success },
                isDel && { color: colors.danger },
                isHunk && { color: colors.muted },
              ]}
            >
              {line.length > 0 ? line : ' '}
            </Text>
          </View>
        )
      })}
    </View>
  )
}

export function SubmittedReviewCard({ parsed }: { parsed: ParsedDiffReviewPrompt }) {
  const { colors } = useTheme()
  const [expanded, setExpanded] = useState(false)
  const styles = useMemo(() => createStyles(colors), [colors])

  const uniqueFileCount = useMemo(() => {
    const seen = new Set<string>()
    for (const item of parsed.items) {
      seen.add(item.path)
    }
    return seen.size
  }, [parsed.items])

  const previewItems = useMemo(() => parsed.items.slice(0, PREVIEW_ROW_LIMIT), [parsed.items])
  const hiddenCount = Math.max(0, parsed.items.length - PREVIEW_ROW_LIMIT)

  const toggleExpanded = () => {
    triggerSelectionHaptic()
    setExpanded((prev) => !prev)
  }

  return (
    <View style={styles.card}>
      <Pressable
        onPress={toggleExpanded}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        testID="submitted-review-card-toggle"
        style={({ pressed }) => [styles.header, pressed && styles.headerPressed]}
      >
        <View style={styles.iconTile}>
          <FileDiff size={20} color={colors.muted} strokeWidth={1.9} />
        </View>
        <View style={styles.headerMeta}>
          <Text numberOfLines={1} style={styles.title}>
            {strings.tools.changesReviewCardTitle}
          </Text>
          <Text numberOfLines={1} style={styles.subtitle}>
            {strings.tools.changesReviewCardSummary(parsed.items.length, uniqueFileCount)}
          </Text>
        </View>
        <View style={styles.chevronWrap}>
          {expanded
            ? <ChevronUp size={16} color={colors.muted} />
            : <ChevronDown size={16} color={colors.muted} />}
        </View>
      </Pressable>

      {!expanded ? (
        <Pressable
          onPress={toggleExpanded}
          accessibilityRole="button"
          accessibilityState={{ expanded: false }}
          style={({ pressed }) => [styles.previewSection, pressed && styles.headerPressed]}
        >
          {previewItems.map((entry, idx) => (
            <View
              key={`${entry.index}-${entry.path}`}
              style={[styles.previewRow, idx > 0 && styles.previewRowSpaced]}
            >
              <View style={styles.previewTopRow}>
                <Text numberOfLines={1} style={styles.previewFileName}>
                  {fileBaseName(entry.path)}
                </Text>
                <View style={styles.anchorPill}>
                  <Text numberOfLines={1} style={styles.anchorPillText}>
                    {entry.anchorLabel}
                  </Text>
                </View>
              </View>
              <Text numberOfLines={1} style={styles.previewComment}>
                {normalizeExcerpt(entry.body)}
              </Text>
            </View>
          ))}
          {hiddenCount > 0 && (
            <Text style={styles.moreCount}>+{hiddenCount}</Text>
          )}
        </Pressable>
      ) : (
        <View style={styles.detailsSection}>
          {parsed.items.map((entry, idx) => (
            <View
              key={`${entry.index}-${entry.path}`}
              style={[styles.detailItem, idx > 0 && styles.detailItemBorder]}
            >
              <View style={styles.detailHeaderRow}>
                <View style={styles.indexPill}>
                  <Text style={styles.indexPillText}>#{entry.index}</Text>
                </View>
                <Text selectable selectionColor={colors.outlineWidth > 0 ? colors.selectionBg : undefined} numberOfLines={1} style={styles.detailPath}>
                  {entry.path}
                </Text>
                <View style={styles.anchorPill}>
                  <Text numberOfLines={1} style={styles.anchorPillText}>
                    {entry.anchorLabel}
                  </Text>
                </View>
                {entry.turnLabel !== undefined && (
                  <View style={styles.turnPill}>
                    <Text numberOfLines={1} style={styles.turnPillText}>
                      {entry.turnLabel}
                    </Text>
                  </View>
                )}
              </View>
              <Text selectable selectionColor={colors.outlineWidth > 0 ? colors.selectionBg : undefined} style={styles.detailComment}>
                {entry.body}
              </Text>
              {entry.hunkSnippet.trim().length > 0 && (
                <DiffSnippet snippet={entry.hunkSnippet} colors={colors} />
              )}
            </View>
          ))}
        </View>
      )}
    </View>
  )
}

function createStyles(colors: ThemeColors) {
  const hairline = StyleSheet.hairlineWidth
  return StyleSheet.create({
    card: {
      width: '100%',
      maxWidth: 380,
      backgroundColor: colors.card,
      borderWidth: 1,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
      overflow: 'hidden',
      ...continuousRadius(18),
      ...elevationStyle(colors, 1),
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      paddingHorizontal: 14,
      paddingVertical: 12,
    },
    headerPressed: {
      opacity: colors.outlineWidth > 0 ? 0.92 : 0.9,
    },
    iconTile: {
      width: 42,
      height: 42,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.surfaceStrong,
      ...continuousRadius(12),
    },
    headerMeta: {
      flex: 1,
      minWidth: 0,
      gap: 2,
    },
    title: {
      fontSize: 15,
      fontWeight: '600',
      letterSpacing: -0.2,
      color: colors.ink,
    },
    subtitle: {
      fontSize: 12.5,
      lineHeight: 16,
      color: colors.muted,
      ...tabularNumsStyle,
    },
    chevronWrap: {
      width: 24,
      height: 24,
      alignItems: 'center',
      justifyContent: 'center',
    },
    previewSection: {
      borderTopWidth: hairline,
      borderTopColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
      paddingHorizontal: 14,
      paddingVertical: 10,
      gap: 8,
    },
    previewRow: {
      gap: 3,
    },
    previewRowSpaced: {
      paddingTop: 6,
      borderTopWidth: hairline,
      borderTopColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
    },
    previewTopRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    previewFileName: {
      flex: 1,
      minWidth: 0,
      fontSize: 13,
      fontWeight: '600',
      color: colors.ink,
    },
    previewComment: {
      fontSize: 12.5,
      lineHeight: 17,
      color: colors.muted,
    },
    moreCount: {
      fontSize: 12,
      fontWeight: '500',
      color: colors.muted,
      ...tabularNumsStyle,
    },
    anchorPill: {
      paddingHorizontal: 7,
      paddingVertical: 2,
      backgroundColor: colors.surfaceStrong,
      ...continuousRadius(7),
    },
    anchorPillText: {
      fontSize: 11,
      fontWeight: '600',
      color: colors.ink,
      ...tabularNumsStyle,
    },
    detailsSection: {
      borderTopWidth: hairline,
      borderTopColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
    },
    detailItem: {
      paddingHorizontal: 14,
      paddingVertical: 12,
      gap: 8,
    },
    detailItemBorder: {
      borderTopWidth: hairline,
      borderTopColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
    },
    detailHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      flexWrap: 'wrap',
      gap: 6,
    },
    indexPill: {
      paddingHorizontal: 6,
      paddingVertical: 1.5,
      backgroundColor: colors.surfaceMuted ?? colors.separator,
      ...continuousRadius(6),
    },
    indexPillText: {
      fontSize: 11,
      fontWeight: '600',
      color: colors.muted,
      ...tabularNumsStyle,
    },
    detailPath: {
      flexShrink: 1,
      minWidth: 0,
      fontSize: 12.5,
      fontWeight: '600',
      color: colors.ink,
    },
    turnPill: {
      paddingHorizontal: 6,
      paddingVertical: 1.5,
      backgroundColor: colors.surfaceMuted ?? colors.separator,
      ...continuousRadius(6),
    },
    turnPillText: {
      fontSize: 11,
      fontWeight: '500',
      color: colors.muted,
      ...tabularNumsStyle,
    },
    detailComment: {
      fontSize: 13.5,
      lineHeight: 20,
      color: colors.ink,
    },
    snippetBox: {
      marginTop: spacing.xs / 2,
      backgroundColor: colors.codeSurface ?? colors.surfaceMuted ?? colors.card,
      borderWidth: hairline,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
      paddingVertical: 6,
      overflow: 'hidden',
      ...continuousRadius(10),
    },
    snippetLine: {
      paddingHorizontal: 10,
      paddingVertical: 1.5,
    },
    snippetText: {
      fontFamily: monoFontFamily,
      fontSize: 11.5,
      lineHeight: 17,
      color: colors.ink,
    },
  })
}
