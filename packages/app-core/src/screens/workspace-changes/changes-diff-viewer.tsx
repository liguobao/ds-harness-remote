import { useState, type ReactNode } from 'react'
import { ActivityIndicator, Animated, Pressable, ScrollView, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import {
  Check,
  Copy,
  FileDiff,
  MessageSquare,
  MessageSquarePlus,
  MoveHorizontal,
  Pencil,
  TextSelect,
  TextWrap,
} from 'lucide-react-native'
import type {
  WorkspaceGitDiffResult,
  WorkspaceGitFileEntry,
} from '@ds-harness-remote/protocol'
import {
  formatDiffLineAnchorLabel,
  formatDiffReference,
  hunkQuoteRange,
  type DiffReviewComment,
  type ParsedDiffHunk,
  type ParsedDiffLine,
} from '../../lib/unified-diff'
import { strings as t } from '../../locales/i18n'
import { Button } from '../../ui/components'
import { triggerSelectionHaptic } from '../../ui/haptics'
import { elevationStyle } from '../../ui/platform-style'
import { useResponsiveLayout } from '../../ui/responsive'
import { TextSelectionSheet } from '../../ui/selectable-text'
import { projectDiffHunkSelectableText } from '../../ui/selection-helpers'
import { spacing } from '../../ui/theme'
import { useTheme } from '../../ui/theme-context'
import {
  buildHunkRenderSegments,
  hunkRangeLabel,
  type LineSelection,
} from './model'
import { styles } from './styles'

export interface ChangesDiffViewerProps {
  controlsBar?: ReactNode
  selectedFile: WorkspaceGitFileEntry
  diffResult?: WorkspaceGitDiffResult
  diffLoading: boolean
  diffError?: string
  allHunks: readonly ParsedDiffHunk[]
  isDiffBinary: boolean
  isSelectedDeleted: boolean
  diffAdditions?: number | null
  diffDeletions?: number | null
  wrap: boolean
  copiedPath: boolean
  selection?: LineSelection
  hunkCommentsMap: ReadonlyMap<number, Map<number, DiffReviewComment[]>>
  hasBottomBar: boolean
  contentFade: Animated.Value
  contentShift: Animated.Value
  canSelectLines: boolean
  onCopyPath: (filePath: string) => void
  onToggleWrap: () => void
  onQuoteToComposer?: (reference: string) => void
  onToggleLine: (hunkIndex: number, lineIndex: number) => void
  onEditComment: (comment: DiffReviewComment) => void
  onRetryDiff: () => void
}

export function ChangesDiffViewer({
  controlsBar,
  selectedFile,
  diffResult,
  diffLoading,
  diffError,
  allHunks,
  isDiffBinary,
  isSelectedDeleted,
  diffAdditions,
  diffDeletions,
  wrap,
  copiedPath,
  selection,
  hunkCommentsMap,
  hasBottomBar,
  contentFade,
  contentShift,
  canSelectLines,
  onCopyPath,
  onToggleWrap,
  onQuoteToComposer,
  onToggleLine,
  onEditComment,
  onRetryDiff,
}: ChangesDiffViewerProps) {
  const { colors, scheme } = useTheme()
  const { width } = useResponsiveLayout()
  const insets = useSafeAreaInsets()
  const narrow = width < 520
  const [hunkSelection, setHunkSelection] = useState<{ codeText: string; diffText: string }>()
  const canvasBg = scheme === 'dark' ? colors.background : colors.grouped
  const codeSurfaceColor = colors.codeSurface ?? colors.surface
  const codeHeaderColor = colors.codeHeader ?? colors.surfaceStrong

  const renderInlineCommentBubble = (comment: DiffReviewComment) => (
    <Pressable
      key={comment.id}
      accessibilityRole="button"
      accessibilityLabel={`${t.tools.changesEditComment}: ${formatDiffLineAnchorLabel(comment.anchor)}`}
      onPress={() => onEditComment(comment)}
      style={({ pressed }) => [
        styles.inlineCommentCard,
        {
          backgroundColor: colors.surface,
          borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
          borderLeftColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
        },
        elevationStyle(colors, 1),
        pressed && [styles.pressed, colors.outlineWidth > 0 && { opacity: 0.92 }],
      ]}
    >
      <View style={styles.inlineCommentHeader}>
        <View style={styles.inlineCommentMeta}>
          <View style={[styles.inlineAnchorBadge, { backgroundColor: colors.surfaceStrong }]}>
            <MessageSquare size={11} color={colors.muted} />
            <Text style={[styles.inlineCommentAnchor, { color: colors.muted }]} numberOfLines={1}>
              {formatDiffLineAnchorLabel(comment.anchor)}
            </Text>
          </View>
          {comment.turnLabel !== undefined && (
            <View style={[styles.inlineTurnBadge, { backgroundColor: colors.surfaceStrong }]}>
              <Text style={[styles.inlineTurnBadgeText, { color: colors.muted }]} numberOfLines={1}>
                {comment.turnLabel}
              </Text>
            </View>
          )}
        </View>
        <Pencil size={12} color={colors.subtle} />
      </View>
      <Text style={[styles.inlineCommentBody, { color: colors.ink }]}>
        {comment.body}
      </Text>
    </Pressable>
  )

  const renderDiffLine = (
    hunkIndex: number,
    line: ParsedDiffLine,
    lineIndex: number,
    hasComments: boolean,
  ) => {
    const canSelectLine = canSelectLines
      && line.kind !== 'meta'
      && (line.newLine ?? line.oldLine) !== undefined
    const isSelected = selection !== undefined
      && selection.hunkIndex === hunkIndex
      && lineIndex >= Math.min(selection.anchorIndex, selection.focusIndex)
      && lineIndex <= Math.max(selection.anchorIndex, selection.focusIndex)

    const backgroundColor = isSelected
      ? colors.primarySoft
      : line.kind === 'add'
        ? colors.successSoft
        : line.kind === 'del'
          ? colors.dangerSoft
          : codeSurfaceColor

    const accentBarColor = isSelected || hasComments
      ? colors.primary
      : line.kind === 'add'
        ? colors.success
        : line.kind === 'del'
          ? colors.danger
          : 'transparent'

    const sigil = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : line.kind === 'context' ? ' ' : ''
    const sigilColor = line.kind === 'add'
      ? colors.success
      : line.kind === 'del'
        ? colors.danger
        : colors.muted

    const compactLineNumber = line.kind === 'meta'
      ? ''
      : String(isSelectedDeleted ? (line.oldLine ?? line.newLine ?? '') : (line.newLine ?? line.oldLine ?? ''))

    const rowStyle = [
      styles.diffLineRow,
      { backgroundColor, borderLeftColor: accentBarColor },
    ]

    const rowContent = (
      <>
        {narrow ? (
          <Text style={[styles.lineNumSingle, { color: isSelected || hasComments ? colors.primary : colors.muted }]} numberOfLines={1}>
            {compactLineNumber}
          </Text>
        ) : (
          <>
            <Text style={[styles.lineNumDual, { color: isSelected || hasComments ? colors.primary : colors.muted }]} numberOfLines={1}>
              {line.kind === 'meta' ? '' : String(line.oldLine ?? '')}
            </Text>
            <Text style={[styles.lineNumDual, { color: isSelected || hasComments ? colors.primary : colors.muted }]} numberOfLines={1}>
              {line.kind === 'meta' ? '' : String(line.newLine ?? '')}
            </Text>
          </>
        )}
        <Text style={[styles.sigilCol, { color: sigilColor }]}>{sigil}</Text>
        <Text
          style={[
            styles.diffCodeText,
            wrap ? styles.diffCodeWrap : styles.diffCodeNoWrap,
            { color: line.kind === 'meta' ? colors.muted : colors.ink },
            line.kind === 'meta' && styles.metaLineText,
          ]}
        >
          {line.content.length === 0 ? ' ' : line.content}
        </Text>
      </>
    )

    if (!canSelectLine) {
      return (
        <View key={lineIndex} style={rowStyle}>
          {rowContent}
        </View>
      )
    }

    return (
      <Pressable
        key={lineIndex}
        accessibilityRole="button"
        accessibilityState={{ selected: isSelected }}
        onPress={() => onToggleLine(hunkIndex, lineIndex)}
        style={({ pressed }) => [rowStyle, pressed && [styles.pressed, colors.outlineWidth > 0 && { opacity: 0.92 }]]}
      >
        {rowContent}
      </Pressable>
    )
  }

  return (
    <View style={[styles.container, { backgroundColor: canvasBg }]}>
      <View style={[styles.diffToolbar, { backgroundColor: colors.surface, borderBottomColor: colors.outlineWidth > 0 ? colors.outline : colors.separator }]}>
        {controlsBar}

        <View style={styles.diffToolbarTop}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={selectedFile.path}
            onPress={() => {
              onCopyPath(selectedFile.path)
            }}
            style={({ pressed }) => [styles.copyPathButton, pressed && [styles.pressed, colors.outlineWidth > 0 && { opacity: 0.92 }]]}
          >
            <Text style={[styles.diffPathText, { color: colors.ink }]} numberOfLines={1} ellipsizeMode="middle">
              {selectedFile.path}
            </Text>
            {copiedPath
              ? <Check size={13} color={colors.success} />
              : <Copy size={13} color={colors.subtle} />}
          </Pressable>
          <View style={styles.diffRightControls}>
            <View style={styles.summaryStats}>
              {isDiffBinary ? (
                <View style={[styles.binTag, { backgroundColor: colors.surfaceStrong }]}>
                  <Text style={[styles.binTagText, { color: colors.muted }]}>BIN</Text>
                </View>
              ) : (
                <>
                  {diffAdditions !== null && diffAdditions !== undefined && (
                    <Text style={[styles.statAdd, { color: colors.success }]}>+{diffAdditions}</Text>
                  )}
                  {diffDeletions !== null && diffDeletions !== undefined && (
                    <Text style={[styles.statDel, { color: colors.danger }]}>-{diffDeletions}</Text>
                  )}
                </>
              )}
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={wrap ? t.tools.changesWrapOn : t.tools.changesWrapOff}
              accessibilityState={{ selected: wrap }}
              onPress={onToggleWrap}
              style={({ pressed }) => [
                styles.wrapIconButton,
                wrap
                  ? { backgroundColor: colors.primarySoft }
                  : { backgroundColor: colors.surfaceStrong },
                pressed && [styles.pressed, colors.outlineWidth > 0 && { opacity: 0.92 }],
              ]}
            >
              {wrap
                ? <TextWrap size={14} color={colors.primary} />
                : <MoveHorizontal size={14} color={colors.muted} />}
            </Pressable>
            {onQuoteToComposer !== undefined && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t.tools.changesQuoteFile}
                onPress={() => {
                  triggerSelectionHaptic()
                  onQuoteToComposer(formatDiffReference(selectedFile.path))
                }}
                style={({ pressed }) => [
                  styles.toolbarTonalPill,
                  { backgroundColor: colors.surfaceStrong },
                  pressed && [styles.pressed, colors.outlineWidth > 0 && { opacity: 0.92 }],
                ]}
              >
                <MessageSquarePlus size={13} color={colors.ink} />
                <Text style={[styles.toolbarPillText, { color: colors.ink, fontWeight: '600' }]}>
                  {t.tools.changesQuoteShort}
                </Text>
              </Pressable>
            )}
          </View>
        </View>
      </View>

      {diffLoading && (
        <View style={styles.centerNotice}>
          <ActivityIndicator color={colors.muted} />
          <Text style={[styles.noticeText, { color: colors.muted }]}>{t.tools.changesDiffLoading}</Text>
        </View>
      )}

      {!diffLoading && diffError !== undefined && (
        <View style={styles.centerNotice}>
          <Text accessibilityRole="alert" style={[styles.errorText, { color: colors.danger }]}>
            {diffError}
          </Text>
          <Button label={t.tools.retry} onPress={onRetryDiff} />
        </View>
      )}

      {!diffLoading && diffError === undefined && diffResult !== undefined && (
        <ScrollView
          style={styles.container}
          contentContainerStyle={[
            styles.diffScrollContent,
            {
              paddingBottom: hasBottomBar
                ? Math.max(108, insets.bottom + 96)
                : Math.max(spacing.xl, insets.bottom + spacing.md),
            },
          ]}
        >
          {diffResult.truncated && (
            <View style={[styles.banner, { backgroundColor: colors.warningSoft }]}>
              <Text style={[styles.bannerText, { color: colors.warning }]}>{t.tools.changesDiffTruncated}</Text>
            </View>
          )}

          {isDiffBinary ? (
            <View style={styles.emptyWrap}>
              <View style={[styles.emptyIconBox, { backgroundColor: colors.surfaceStrong }]}>
                <FileDiff size={24} color={colors.muted} />
              </View>
              <Text style={[styles.emptyTitle, { color: colors.ink }]}>{t.tools.changesBinary}</Text>
            </View>
          ) : allHunks.length === 0 ? (
            <View style={styles.emptyWrap}>
              <View style={[styles.emptyIconBox, { backgroundColor: colors.surfaceStrong }]}>
                <FileDiff size={24} color={colors.muted} />
              </View>
              <Text style={[styles.emptyTitle, { color: colors.ink }]}>{t.tools.changesEmptyDiff}</Text>
            </View>
          ) : (
            <Animated.View
              style={[
                styles.hunksStack,
                { opacity: contentFade, transform: [{ translateY: contentShift }] },
              ]}
            >
              {allHunks.map((hunk, hunkIndex) => {
                const hunkRange = hunkQuoteRange(hunk, isSelectedDeleted)
                const commentsByLine = hunkCommentsMap.get(hunkIndex)
                const segments = buildHunkRenderSegments(hunk.lines, commentsByLine)

                return (
                  <View
                    key={`${hunk.header}:${hunkIndex}`}
                    style={[
                      styles.hunkCard,
                      { backgroundColor: codeSurfaceColor, borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border },
                    ]}
                  >
                    <View
                      style={[
                        styles.hunkHeader,
                        { backgroundColor: codeHeaderColor, borderBottomColor: colors.outlineWidth > 0 ? colors.outline : colors.border },
                      ]}
                    >
                      <View style={styles.hunkHeaderMeta}>
                        <Text style={[styles.hunkRangeText, { color: colors.ink }]} numberOfLines={1}>
                          {hunkRangeLabel(hunk, isSelectedDeleted)}
                        </Text>
                        {hunk.context !== undefined && (
                          <Text style={[styles.hunkContextText, { color: colors.muted }]} numberOfLines={1}>
                            {hunk.context}
                          </Text>
                        )}
                      </View>
                      <View style={styles.hunkHeaderActions}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t.messageActions.selectText}
                          onPress={() => {
                            triggerSelectionHaptic()
                            setHunkSelection(projectDiffHunkSelectableText(hunk, isSelectedDeleted))
                          }}
                          style={({ pressed }) => [
                            styles.hunkQuoteButton,
                            { backgroundColor: colors.surface, borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border },
                            pressed && [styles.pressed, colors.outlineWidth > 0 && { opacity: 0.92 }],
                          ]}
                        >
                          <TextSelect size={12} color={colors.muted} />
                        </Pressable>
                        {onQuoteToComposer !== undefined && (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t.tools.changesQuoteModify}
                            onPress={() => {
                              triggerSelectionHaptic()
                              onQuoteToComposer(formatDiffReference(selectedFile.path, hunkRange))
                            }}
                            style={({ pressed }) => [
                              styles.hunkQuoteButton,
                              { backgroundColor: colors.surface, borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border },
                              pressed && [styles.pressed, colors.outlineWidth > 0 && { opacity: 0.92 }],
                            ]}
                          >
                            <MessageSquarePlus size={12} color={colors.primary} />
                            <Text style={[styles.hunkQuoteText, { color: colors.ink }]} numberOfLines={1}>
                              {t.tools.changesQuoteShort}
                            </Text>
                          </Pressable>
                        )}
                      </View>
                    </View>

                    {segments.map((segment, segIdx) => {
                      const segmentLines = (
                        <View style={wrap ? styles.linesWrap : styles.linesNoWrap}>
                          {segment.lines.map((line, offset) => {
                            const lineIndex = segment.startIndex + offset
                            const hasComments = (commentsByLine?.get(lineIndex)?.length ?? 0) > 0
                            return renderDiffLine(hunkIndex, line, lineIndex, hasComments)
                          })}
                        </View>
                      )
                      return (
                        <View key={`seg:${segment.startIndex}:${segIdx}`}>
                          {wrap ? (
                            segmentLines
                          ) : (
                            <ScrollView
                              horizontal
                              nestedScrollEnabled
                              showsHorizontalScrollIndicator
                              contentContainerStyle={styles.horizontalScrollContent}
                            >
                              {segmentLines}
                            </ScrollView>
                          )}
                          {segment.commentsAfter.length > 0 && (
                            <View style={[styles.inlineCommentsStack, { backgroundColor: colors.background }]}>
                              {segment.commentsAfter.map(renderInlineCommentBubble)}
                            </View>
                          )}
                        </View>
                      )
                    })}
                  </View>
                )
              })}
            </Animated.View>
          )}
        </ScrollView>
      )}
      {hunkSelection !== undefined && (
        <TextSelectionSheet
          text={hunkSelection.codeText}
          alternateText={hunkSelection.diffText}
          modeLabels={{ primary: t.tools.selectionModeCode, alternate: t.tools.selectionModeDiff }}
          monospace
          onClosed={() => setHunkSelection(undefined)}
        />
      )}
    </View>
  )
}
