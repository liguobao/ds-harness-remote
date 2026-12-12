import { heartbeatMessageBody } from '../../ui/heartbeat-message'
import { ChatImageView } from '../../ui/chat-image'
import { ArrowRightLeft, ArrowUp, Bot, Check, CircleCheck, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Code2, FilePenLine, FileSearch, GitCompareArrows, HelpCircle, ListTree, RefreshCw, ShieldAlert, Sparkles, Terminal, Wrench, User, X } from 'lucide-react-native'
import { createContext, memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { WorkspaceGitTurnSummary } from '@ds-harness-remote/protocol'
import { matchTurnSummaryForSection } from '../../lib/turn-diff-matching'
import {
  AccessibilityInfo,
  ActivityIndicator,
  Animated,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native'
import { Alert } from '../../ui/alert'
import * as Clipboard from 'expo-clipboard'
import { triggerLightHaptic } from '../../ui/haptics'
import { tabularNumsStyle } from '../../ui/platform-style'
import Svg, { Path } from 'react-native-svg'
import { parseHandoffMessage, type ParsedHandoffMessage } from '../../lib/handoff-context'
import { parseDiffReviewPrompt, type ParsedDiffReviewPrompt } from '../../lib/unified-diff'
import { strings as zhCN } from '../../locales/i18n'
import { foldHistory, hasVisibleMessageText } from '../../state/event-reducer'
import { readToolHistoryDetail, useAppStore } from '../../state/store'
import { formatQuoteDraftSnippet } from '../../ui/quote-helpers'
import { IconChecklistOutline, IconCheckOutline, IconCopyOutline, IconDatabaseOutline } from '../../ui/dsh-icons'
import type { UiArtifact } from '../../state/ui-artifacts'
import type {
  ApprovalActivity,
  ChatImage,
  ChatItem,
  ChatMessage,
  QuestionActivity,
  ToolActivity,
  ToolDisplayDetail,
} from '../../types'
import { Button, IconButton } from '../../ui/components'
import { FISH_LOGO_PATH, FISH_LOGO_VIEWBOX } from '../../ui/fish-logo'
import { NativeMarkdown, parseMarkdownBlocks, useWorkspaceFilePress } from '../../ui/markdown'
import { parseMessageQuotes, QuoteMarkIcon, QuotePreview } from '../../ui/quote-preview'
import { PresentedFileGroup, type PresentedFileItem } from '../../ui/file-card'
import { extractUserSubmittedFiles } from './submitted-files'
import { SubmittedFileStack } from './submitted-file-stack'
import { SubmittedReviewCard } from '../../ui/review-card'
import { COLOR_PALETTES, getUserBubblePalettes, hexToRgba } from '../../ui/theme'
export { getUserBubblePalettes, type UserBubblePalettes } from '../../ui/theme'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { highlightCode, syntaxPaletteForTheme } from '../../ui/syntax-highlight'
import { parseBotReplyPayload } from '../bot/replies'
import { BotReplies } from '../bot/reply-view'
import type { BotObject } from '../../services/bot-catalog'
import type { ProcessActivity, ProcessSegment } from '../chat-process'
import { aggregateTurnUsage, processSummary, processDetail, processSegments, sameUsage, shouldShowTurnResponseActions, toolActivity, toolDisplayName } from '../chat-process'
import { MessageActions } from '../message-actions'
import { SelectableText } from '../../ui/selectable-text'
import { IntelligentUiCard } from '../intelligent-ui-card'
import { harnessDisplayName, handoffPresetLabel } from './handoff-modal'
import { createStyles } from './styles'
import type { MarkdownChunkSection } from './transcript-chunks'
import {
  countChatMessageMatches,
  pagedUserBoundary,
  resolvePagedUserMatchLocation,
  splitHighlightRuns,
  USER_MESSAGE_INLINE_LIMIT,
  USER_MESSAGE_PAGE_SIZE,
  type SearchHighlightState,
} from './chat-search'

function sameSearchHighlight(a: SearchHighlightState | undefined, b: SearchHighlightState | undefined): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return a.query === b.query && a.activeLocalIndex === b.activeLocalIndex
}

function renderPlainSearchRuns(
  text: string,
  highlight: SearchHighlightState | undefined,
  keyPrefix: string,
) {
  if (highlight === undefined || text.length === 0) return text
  const runs = splitHighlightRuns(text, highlight.query)
  if (runs.length === 1 && runs[0]!.matchOffset === null) return text
  return runs.map((run, idx) => {
    if (run.matchOffset === null) return run.text
    const isActive = highlight.activeLocalIndex === run.matchOffset
    return (
      <Text
        key={`${keyPrefix}:hl:${run.matchOffset}:${idx}`}
        style={{
          backgroundColor: isActive ? COLOR_PALETTES.amber.scale[400] : COLOR_PALETTES.amber.scale[200],
          color: COLOR_PALETTES.paper.scale[900],
          fontWeight: isActive ? '700' : undefined,
        }}
      >
        {run.text}
      </Text>
    )
  })
}

export function collectEditedFiles(items: readonly ChatItem[]): PresentedFileItem[] {
  const files: PresentedFileItem[] = []
  const seen = new Set<string>()
  for (const item of items) {
    if (item.kind !== 'tool' || item.state !== 'finished') continue
    const name = (item.toolKey ?? item.toolName).toLowerCase()
    if (!item.arguments) continue
    try {
      const args = JSON.parse(item.arguments) as Record<string, unknown>
      if (name === 'present' || name === 'present_files') {
        if (!Array.isArray(args.files)) continue
        for (const entry of args.files) {
          if (typeof entry !== 'object' || entry === null || typeof entry.path !== 'string' || !entry.path.trim()) continue
          const path = entry.path.trim()
          const file: PresentedFileItem = {
            path,
            action: 'presented',
            description: typeof entry.description === 'string' ? entry.description : undefined,
          }
          const existing = files.findIndex(file => file.path === path)
          if (existing >= 0) files[existing] = file
          else files.push(file)
          seen.add(path)
        }
        continue
      }
      let path: string | undefined
      let action: 'created' | 'edited' = 'edited'
      if (name === 'write' || name === 'write_file' || name === 'write_to_file') {
        path = (args.file_path || args.path || args.filename || args.TargetFile) as string | undefined
        action = 'created'
      } else if (name === 'edit' || name === 'edit_file' || name === 'patch'
        || name === 'replace_file_content' || name === 'multi_replace_file_content') {
        path = (args.file_path || args.path || args.filename || args.TargetFile) as string | undefined
        action = 'edited'
      } else if (name === 'str_replace_editor') {
        const cmd = args.command as string | undefined
        if (cmd === 'view') continue // Read-only command does not modify files
        path = (args.path || args.file_path) as string | undefined
        action = cmd === 'create' ? 'created' : 'edited'
      }
      if (typeof path === 'string' && path.trim() && !seen.has(path.trim())) {
        seen.add(path.trim())
        files.push({ path: path.trim(), action })
      }
    } catch {}
  }
  return files
}

function collectUnavailableUi(items: readonly ChatItem[], availableUiIds: ReadonlySet<string>) {
  return items.filter(item => item.kind === 'tool' && item.state === 'finished'
    && (item.toolKey === 'ui_render' || item.toolKey === 'ui_render_widget' || item.toolKey === 'ui_compose')
    && !availableUiIds.has(item.id)
    && (typeof item.uiResultMeta !== 'object' || item.uiResultMeta === null
      || (item.uiResultMeta as { ok?: unknown }).ok !== false))
}

interface TurnDiffContextValue {
  turns: readonly WorkspaceGitTurnSummary[]
  onOpenTurnDiff?: (turnId?: string) => void
}

const EMPTY_TURN_DIFFS: readonly WorkspaceGitTurnSummary[] = []
const TurnDiffContext = createContext<TurnDiffContextValue>({ turns: EMPTY_TURN_DIFFS })

export function TurnDiffProvider({
  turns,
  onOpenTurnDiff,
  children,
}: {
  turns: readonly WorkspaceGitTurnSummary[]
  onOpenTurnDiff?: (turnId?: string) => void
  children: ReactNode
}) {
  const value = useMemo<TurnDiffContextValue>(
    () => ({ turns, onOpenTurnDiff }),
    [turns, onOpenTurnDiff],
  )
  return <TurnDiffContext.Provider value={value}>{children}</TurnDiffContext.Provider>
}

function TurnDiffChip({
  summary,
  onPress,
}: {
  summary: WorkspaceGitTurnSummary
  onPress: () => void
}) {
  const { colors } = useTheme()
  // Flat footer meta row, same visual language as the `PresentedFileGroup` row:
  // no border/elevation, muted icon + label, full-width 44pt hit target.
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${zhCN.tools.changesTurnChip(summary.totalFiles)} +${summary.totalAdditions} -${summary.totalDeletions}`}
      onPress={() => {
        triggerLightHaptic()
        onPress()
      }}
      style={({ pressed }) => [
        turnDiffChipStyles.chip,
        { backgroundColor: pressed ? colors.surfaceStrong : 'transparent' },
      ]}
    >
      <GitCompareArrows size={17} color={colors.muted} />
      <Text style={[turnDiffChipStyles.label, { color: colors.muted }]} numberOfLines={1}>
        {zhCN.tools.changesTurnChip(summary.totalFiles)}
      </Text>
      {summary.totalAdditions > 0 && (
        <Text style={[turnDiffChipStyles.stat, { color: colors.success }]}>
          +{summary.totalAdditions}
        </Text>
      )}
      {summary.totalDeletions > 0 && (
        <Text style={[turnDiffChipStyles.stat, { color: colors.danger }]}>
          -{summary.totalDeletions}
        </Text>
      )}
      <ChevronRight size={16} color={colors.muted} style={turnDiffChipStyles.chevron} />
    </Pressable>
  )
}

const turnDiffChipStyles = StyleSheet.create({
  chip: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 6,
    borderRadius: 8,
  },
  // Stats hug the label (as in the design mock); the chevron stays pinned to the
  // trailing edge like `PresentedFileGroup`.
  chevron: {
    marginLeft: 'auto',
  },
  label: {
    flexShrink: 1,
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '400',
  },
  stat: {
    fontSize: 11.5,
    fontWeight: '500',
    ...tabularNumsStyle,
  },
})

/** Only activity ranges fold; completing a turn must never hide spoken replies. */
export const ChatProcessGroup = memo(function ChatProcessGroup({ items, turn, artifacts, updatedArtifacts, availableUiIds, busyAction, isTurnRunning = false, turnUsage, hiddenResponseItemId, searchHighlight, turnDiffs, onOpenTurnDiff, onApproval, onQuestion }: {
  items: ChatItem[]
  turn?: string
  artifacts: UiArtifact[]
  updatedArtifacts: UiArtifact[]
  availableUiIds: ReadonlySet<string>
  busyAction?: string
  isTurnRunning?: boolean
  turnUsage?: ChatMessage['usage']
  /** When the final assistant response is split into markdown-chunk FlatList rows, hide it here. */
  hiddenResponseItemId?: string
  searchHighlight?: SearchHighlightState
  turnDiffs?: readonly WorkspaceGitTurnSummary[]
  onOpenTurnDiff?: (turnId?: string) => void
  onApproval: (itemId: string, outcome: 'allowed-once' | 'rejected', sessionId: string) => Promise<void>
  onQuestion: (itemId: string, selected: Record<string, string[]>, custom?: Record<string, string>) => Promise<void>
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const turnDiffCtx = useContext(TurnDiffContext)
  const resolvedTurnDiffs = turnDiffs ?? turnDiffCtx.turns
  const resolvedOpenTurnDiff = onOpenTurnDiff ?? turnDiffCtx.onOpenTurnDiff
  const backend = useAppStore(state => state.selectedSession?.backend)
  const last = items.at(-1)
  const hasActiveItem = items.some(isActiveChatItem)
  const codexClosed = backend === 'codex' && !isTurnRunning && !hasActiveItem
    && last?.kind === 'message' && last.role === 'assistant'
  const end = items.find(item => item.turnEnd !== undefined)?.turnEnd
    ?? (codexClosed ? { reason: 'completed' as const, time: 0 } : undefined)
  const sectionTurn = turn
    ?? items.find(item => item.turn !== undefined)?.turn
    ?? items.find((item): item is ChatMessage => item.kind === 'message' && item.replyGroup !== undefined)?.replyGroup
    ?? items.find((item): item is ChatMessage => item.kind === 'message' && item.codexTurnId !== undefined)?.codexTurnId
  const matchedTurnDiff = useMemo(
    () => (
      hiddenResponseItemId === undefined
      && !isTurnRunning
      && !hasActiveItem
      && end !== undefined
      && resolvedOpenTurnDiff !== undefined
      && resolvedTurnDiffs.length > 0
        ? matchTurnSummaryForSection(resolvedTurnDiffs, sectionTurn, end.time, end.turnId)
        : undefined
    ),
    [hiddenResponseItemId, isTurnRunning, hasActiveItem, end, resolvedOpenTurnDiff, resolvedTurnDiffs, sectionTurn],
  )
  const fallbackTurnUsage = useMemo(() => aggregateTurnUsage(items), [items])
  const resolvedTurnUsage = turnUsage ?? fallbackTurnUsage
  const segments = useMemo(() => processSegments(items).flatMap((segment):
    (ProcessSegment | { kind: 'botReplies'; key: string; rows: BotObject[]; groupRelay: boolean })[] => {
    if (segment.kind === 'response') return [segment]
    const result: (ProcessSegment | { kind: 'botReplies'; key: string; rows: BotObject[]; groupRelay: boolean })[] = []
    let pending: ChatItem[] = []
    for (const item of segment.items) {
      const payload = item.kind === 'tool' && item.state === 'finished'
        ? parseBotReplyPayload(item.resultDetail?.text) : undefined
      if (!payload?.rows.length) { pending.push(item); continue }
      const groupRelay = item.kind === 'tool' && (item.toolKey ?? item.toolName) === 'group_relay'
      // A whole group relay is conversation content, not a visible tool step.
      // A partially recovered or Host-truncated round keeps its expandable tool
      // diagnostics: the visible replies are only a prefix of that round.
      if (!groupRelay || !payload.complete || payload.truncated) pending.push(item)
      if (pending.length) result.push({ kind: 'activity', key: `activity:${pending[0]!.id}`, items: pending })
      pending = []
      result.push({ kind: 'botReplies', key: `bot-replies:${item.id}`, rows: payload.rows, groupRelay })
    }
    if (pending.length) result.push({ kind: 'activity', key: `activity:${pending[0]!.id}`, items: pending })
    return result
  }), [items])
  const unavailableUi = useMemo(
    () => (hiddenResponseItemId !== undefined ? [] : collectUnavailableUi(items, availableUiIds)),
    [hiddenResponseItemId, items, availableUiIds],
  )
  const hasGroupRelayReplies = segments.some(segment => segment.kind === 'botReplies' && segment.groupRelay)
  const hasToolSummary = segments.some(segment => segment.kind === 'activity'
    && segment.items.some(item => item.kind === 'tool'))
  const label = end?.reason === 'stopped' ? zhCN.chatProcess.stopped
    : end?.reason === 'failed' ? zhCN.chat.failed : zhCN.chat.completed
  const onFilePress = useWorkspaceFilePress()
  const editedFiles = useMemo(
    () => (hiddenResponseItemId !== undefined ? [] : collectEditedFiles(items)),
    [hiddenResponseItemId, items],
  )
  const lastResponseIndex = segments.map(s => s.kind).lastIndexOf('response')
  const responseHighlights = useMemo(() => {
    if (searchHighlight === undefined) return undefined
    const map = new Map<number, SearchHighlightState>()
    let offset = 0
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index]!
      if (segment.kind !== 'response') continue
      if (hiddenResponseItemId !== undefined && segment.item.id === hiddenResponseItemId && index === lastResponseIndex) {
        continue
      }
      const count = countChatMessageMatches(segment.item, searchHighlight.query, parseMarkdownBlocks)
      if (count > 0) {
        const activeLocalIndex = searchHighlight.activeLocalIndex !== null
          && searchHighlight.activeLocalIndex >= offset
          && searchHighlight.activeLocalIndex < offset + count
          ? searchHighlight.activeLocalIndex - offset
          : null
        map.set(index, { query: searchHighlight.query, activeLocalIndex })
      }
      offset += count
    }
    return map
  }, [searchHighlight, segments, hiddenResponseItemId, lastResponseIndex])
  return <View style={styles.processGroup}>
    {end !== undefined && !(end.reason === 'completed' && (hasGroupRelayReplies || hasToolSummary)) && <View style={styles.turnProcessHeader}>
      <Text style={styles.turnProcessLabel}>{label}{end.reason !== 'completed' && end.detail !== undefined ? ` · ${end.detail}` : ''}</Text>
    </View>}
    {segments.map((segment, index) => {
      if (segment.kind === 'response') {
        if (hiddenResponseItemId !== undefined && segment.item.id === hiddenResponseItemId && index === lastResponseIndex) {
          return null
        }
        const showActions = shouldShowTurnResponseActions({
          segmentIndex: index,
          lastResponseIndex,
          turnEnded: end !== undefined,
          hasActiveItem,
          isTurnRunning,
        })
        return (
          <MessageBubble
            key={segment.key}
            item={segment.item}
            compact
            showActions={showActions}
            turnUsage={showActions ? resolvedTurnUsage : undefined}
            artifacts={index === lastResponseIndex ? artifacts : undefined}
            editedFiles={index === lastResponseIndex ? editedFiles : undefined}
            onFilePress={onFilePress}
            searchHighlight={responseHighlights?.get(index)}
          />
        )
      }
      if (segment.kind === 'botReplies') return <BotReplies key={segment.key} rows={segment.rows} />
      return (
        <ChatActivityGroup
          key={segment.key}
          items={segment.items}
          closed={end !== undefined || index < segments.length - 1}
          busyAction={busyAction}
          onApproval={onApproval}
          onQuestion={onQuestion}
        />
      )
    })}
    {hiddenResponseItemId === undefined && lastResponseIndex === -1 && <PresentedFileGroup files={editedFiles} onFilePress={onFilePress} />}
    {hiddenResponseItemId === undefined && matchedTurnDiff !== undefined && matchedTurnDiff.totalFiles > 0 && resolvedOpenTurnDiff !== undefined && (
      <TurnDiffChip summary={matchedTurnDiff} onPress={() => resolvedOpenTurnDiff(matchedTurnDiff.turnId)} />
    )}
    {hiddenResponseItemId === undefined && lastResponseIndex === -1 && artifacts.map(ui => <IntelligentUiCard key={ui.hostId + ':' + ui.sessionId + ':' + ui.uiId} artifact={ui} />)}
    {hiddenResponseItemId === undefined && updatedArtifacts.map(ui => <Text key={'updated:' + ui.uiId} style={[styles.pickerHint, { marginTop: 6 }]}>{ui.title || 'Interactive UI'} updated to version {ui.version}; see its original card above.</Text>)}
    {hiddenResponseItemId === undefined && unavailableUi.map(item => <Text key={'ui-missing:' + item.id} style={[styles.pickerHint, { color: colors.danger, marginTop: 6 }]}>Interactive UI could not be restored from this Host result. Check the original tool output and history metadata.</Text>)}
  </View>
}, (prev, next) => {
  // Every field below is a reference that streaming rebuilds, so compare their
  // contents: a group whose text did not change keeps its rendered subtree.
  if (prev.hiddenResponseItemId !== next.hiddenResponseItemId) return false
  if (prev.turn !== next.turn || prev.turnDiffs !== next.turnDiffs || prev.onOpenTurnDiff !== next.onOpenTurnDiff) return false
  if (!sameSearchHighlight(prev.searchHighlight, next.searchHighlight)) return false
  if (prev.busyAction !== next.busyAction) {
    const needsBusy = next.items.some(
      item => (item.kind === 'approval' || item.kind === 'question') && item.outcome === undefined,
    )
    if (needsBusy) return false
  }
  if (prev.isTurnRunning !== next.isTurnRunning) return false
  if (!sameUsage(prev.turnUsage, next.turnUsage)) return false
  if (prev.onApproval !== next.onApproval || prev.onQuestion !== next.onQuestion) return false
  if (prev.items !== next.items) {
    if (prev.items.length !== next.items.length) return false
    for (let index = 0; index < prev.items.length; index += 1) {
      if (prev.items[index] !== next.items[index]) return false
    }
  }
  if (prev.artifacts !== next.artifacts) return false
  if (prev.updatedArtifacts !== next.updatedArtifacts) return false
  const before = prev.availableUiIds
  const after = next.availableUiIds
  if (before !== after) {
    if (before.size !== after.size) return false
    for (const id of before) {
      if (!after.has(id)) return false
    }
  }
  return true
})

export const MarkdownChunkRow = memo(function MarkdownChunkRow({
  section,
  artifacts,
  updatedArtifacts,
  availableUiIds,
  turnUsage,
  searchHighlight,
  turnDiffs,
  onOpenTurnDiff,
}: {
  section: MarkdownChunkSection
  artifacts: UiArtifact[]
  updatedArtifacts: UiArtifact[]
  availableUiIds: ReadonlySet<string>
  turnUsage?: ChatMessage['usage']
  searchHighlight?: SearchHighlightState
  turnDiffs?: readonly WorkspaceGitTurnSummary[]
  onOpenTurnDiff?: (turnId?: string) => void
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const onFilePress = useWorkspaceFilePress()
  const turnDiffCtx = useContext(TurnDiffContext)
  const resolvedTurnDiffs = turnDiffs ?? turnDiffCtx.turns
  const resolvedOpenTurnDiff = onOpenTurnDiff ?? turnDiffCtx.onOpenTurnDiff
  const { item, nodes, referencedFiles, chunkIndex, chunkCount, compact, showActions, isProcessSection, processItems } = section
  const isFirst = chunkIndex === 0
  const isLast = chunkIndex === chunkCount - 1
  const showReasoning = isFirst && !compact && hasVisibleMessageText(item.reasoning ?? '')
  const showImages = isFirst && item.images !== undefined && item.images.length > 0
  const fallbackTurnUsage = useMemo(
    () => (isLast && isProcessSection && processItems !== undefined ? aggregateTurnUsage(processItems) : undefined),
    [isLast, isProcessSection, processItems],
  )
  const resolvedTurnUsage = turnUsage ?? fallbackTurnUsage
  const editedFiles = useMemo(
    () => (isLast && isProcessSection && processItems !== undefined ? collectEditedFiles(processItems) : []),
    [isLast, isProcessSection, processItems],
  )
  const unavailableUi = useMemo(
    () => (isLast && isProcessSection && processItems !== undefined ? collectUnavailableUi(processItems, availableUiIds) : []),
    [isLast, isProcessSection, processItems, availableUiIds],
  )
  const turnEnd = useMemo(
    () => (isLast ? (processItems?.find(entry => entry.turnEnd !== undefined)?.turnEnd ?? item.turnEnd) : undefined),
    [isLast, processItems, item.turnEnd],
  )
  const matchedTurnDiff = useMemo(
    () => (
      isLast
      && !item.streaming
      && (turnEnd !== undefined || isProcessSection)
      && resolvedOpenTurnDiff !== undefined
      && resolvedTurnDiffs.length > 0
        ? matchTurnSummaryForSection(
            resolvedTurnDiffs,
            section.turn ?? item.replyGroup ?? item.codexTurnId,
            turnEnd?.time,
            turnEnd?.turnId,
          )
        : undefined
    ),
    [isLast, item.streaming, item.replyGroup, item.codexTurnId, turnEnd, isProcessSection, resolvedOpenTurnDiff, resolvedTurnDiffs, section.turn],
  )
  const actionsItem = resolvedTurnUsage === undefined || resolvedTurnUsage === item.usage
    ? item
    : { ...item, usage: resolvedTurnUsage }

  return (
    <View
      style={[
        styles.assistantBlock,
        !isFirst && { marginTop: -2 },
        !isLast && { marginBottom: 0, gap: 0 },
      ]}
    >
      {showReasoning && <ReasoningDisclosure item={item} />}
      {showImages && <ChatImages images={item.images!} />}
      <View style={styles.assistantProseWrap}>
        <NativeMarkdown
          text=""
          preparsedNodes={nodes}
          suppressReferencedFiles={!isLast}
          referencedFilesOverride={isLast ? referencedFiles : undefined}
          searchHighlight={searchHighlight}
        />
      </View>
      {isLast && artifacts.map(ui => (
        <IntelligentUiCard key={ui.hostId + ':' + ui.sessionId + ':' + ui.uiId} artifact={ui} />
      ))}
      {isLast && editedFiles.length > 0 && onFilePress ? <PresentedFileGroup files={editedFiles} onFilePress={onFilePress} /> : null}
      {isLast && matchedTurnDiff !== undefined && matchedTurnDiff.totalFiles > 0 && resolvedOpenTurnDiff !== undefined && (
        <TurnDiffChip summary={matchedTurnDiff} onPress={() => resolvedOpenTurnDiff(matchedTurnDiff.turnId)} />
      )}
      {isLast && showActions && !item.streaming && <MessageActions item={actionsItem} />}
      {isLast && updatedArtifacts.map(ui => (
        <Text key={'updated:' + ui.uiId} style={[styles.pickerHint, { marginTop: 6 }]}>
          {ui.title || 'Interactive UI'} updated to version {ui.version}; see its original card above.
        </Text>
      ))}
      {isLast && unavailableUi.map(missing => (
        <Text key={'ui-missing:' + missing.id} style={[styles.pickerHint, { color: colors.danger, marginTop: 6 }]}>
          Interactive UI could not be restored from this Host result. Check the original tool output and history metadata.
        </Text>
      ))}
    </View>
  )
}, (prev, next) => {
  if (prev.section !== next.section) return false
  if (prev.turnDiffs !== next.turnDiffs || prev.onOpenTurnDiff !== next.onOpenTurnDiff) return false
  if (!sameSearchHighlight(prev.searchHighlight, next.searchHighlight)) return false
  if (prev.section.chunkIndex !== prev.section.chunkCount - 1) return true
  if (!sameUsage(prev.turnUsage, next.turnUsage)) return false
  if (prev.artifacts !== next.artifacts) return false
  if (prev.updatedArtifacts !== next.updatedArtifacts) return false
  if (prev.availableUiIds !== next.availableUiIds) {
    if (prev.availableUiIds.size !== next.availableUiIds.size) return false
    for (const id of prev.availableUiIds) {
      if (!next.availableUiIds.has(id)) return false
    }
  }
  return true
})

export const ChatActivityGroup = memo(function ChatActivityGroup({ items, closed, dense = false, busyAction, onApproval, onQuestion }: {
  items: ChatItem[]
  closed: boolean
  dense?: boolean
  busyAction?: string
  onApproval: (itemId: string, outcome: 'allowed-once' | 'rejected', sessionId: string) => Promise<void>
  onQuestion: (itemId: string, selected: Record<string, string[]>, custom?: Record<string, string>) => Promise<void>
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const { height } = useWindowDimensions()
  const [open, setOpen] = useState(false)
  const body = useRef<ScrollView>(null)
  // A card still waiting for the user renders outside the capped tool body:
  // clipped inside it, the card loses its header and its submit button ends up
  // on the scroll edge, where iOS turns a tap that drifts even slightly into a
  // scroll and drops the press.
  const waiting = items.filter(item => (item.kind === 'approval' || item.kind === 'question') && item.outcome === undefined)
  const pending = waiting.length > 0
  const waitingIds = new Set(waiting.map(item => item.id))
  const scrollItems = pending ? items.filter(item => !waitingIds.has(item.id)) : items
  const expanded = pending || open
  const tools = items.filter((item): item is ToolActivity => item.kind === 'tool')
  const latestTool = tools.at(-1)
  const activeTool = closed ? undefined : tools.findLast(item => item.state === 'running')
  const runningReasoning = closed ? undefined : items.findLast(item => item.kind === 'message' && item.streamingPhase === 'reasoning')
  const running = activeTool !== undefined || runningReasoning !== undefined
  const counts = new Map<ProcessActivity, number>()
  for (const tool of tools) counts.set(toolActivity(tool), (counts.get(toolActivity(tool)) ?? 0) + 1)
  const labels = zhCN.chatProcess.processActivity
  const completedSummary = tools.length > 0 && !running && closed
  const label = completedSummary
    ? `${zhCN.chat.completed} · ${tools.length} ${zhCN.chatProcess.toolCalls}`
    : tools.length > 0 ? processSummary(counts) : pending ? labels.questions.running
      : running ? labels[activeTool === undefined ? 'thinking' : toolActivity(activeTool)].running
        : processSummary(counts)
  const primary = activeTool ? toolActivity(activeTool) : [...counts].sort((a, b) => b[1] - a[1])[0]?.[0]
  const ActivityIcon = completedSummary ? CircleCheck : primary === 'commands' || primary === 'code' ? Terminal
    : primary === 'read' || primary === 'search' || primary === 'readImage' ? FileSearch
      : primary === 'edit' || primary === 'write' ? FilePenLine
        : primary === 'plan' ? ListTree : tools.length > 0 ? Wrench : Sparkles
  const detail = latestTool !== undefined ? processDetail(latestTool)
    : runningReasoning && runningReasoning.kind === 'message' ? compactActivityText(runningReasoning.reasoning)?.slice(-160) : undefined
  return <View style={styles.activityGroup}>
    <Pressable accessibilityRole="button" accessibilityLabel={detail === undefined ? label : `${label} · ${detail}`}
      accessibilityState={{ expanded, disabled: pending }} disabled={pending}
      onPress={() => setOpen(value => !value)}
      hitSlop={{ top: 7, bottom: 7 }}
      style={({ pressed }) => [styles.processHeader, dense && { minHeight: 32 }, pressed && styles.reasoningHeaderPressed]}>
      <View style={styles.processIcon}><ActivityIcon size={15} color={running ? colors.ink : colors.muted} /></View>
      <Text style={styles.processLabel} numberOfLines={1} ellipsizeMode="clip">{label}</Text>
      {!pending && (expanded ? <ChevronUp size={16} color={colors.muted} /> : <ChevronDown size={16} color={colors.muted} />)}
    </Pressable>
    {(latestTool !== undefined || running) && !expanded && <View style={styles.processCurrent} accessibilityLiveRegion="polite">
      {latestTool === undefined || (!closed && latestTool.state === 'running')
        ? <ReplyStatusDots />
        : latestTool.state === 'failed' ? <X size={13} color={colors.danger} /> : <CircleCheck size={13} color={colors.muted} />}
      <Text style={styles.processCurrentText} numberOfLines={2}>{latestTool ? toolDisplayName(latestTool) : labels.thinking.running}{detail ? ` · ${detail}` : ''}</Text>
    </View>}
    {expanded && <View style={[styles.processScroll, running && styles.processScrollActive]}>
      {scrollItems.length > 0 && <ScrollView ref={body} style={{ maxHeight: Math.min(400, height / 2) }} nestedScrollEnabled
        keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag"
        onLayout={() => { if (running || pending) body.current?.scrollToEnd({ animated: false }) }}
        onContentSizeChange={() => { if (pending) body.current?.scrollToEnd({ animated: false }) }}
        contentContainerStyle={styles.processBody}>
        {scrollItems.map(item => item.kind === 'message' && item.role === 'assistant' && !hasVisibleMessageText(item.text) && !item.images?.length
          ? <View key={item.id} style={styles.activityReasoning}><NativeMarkdown text={item.reasoning ?? ''} /></View>
          : <ChatItemView key={item.id} item={item} compact={item.kind === 'tool'} busyAction={busyAction} onApproval={onApproval} onQuestion={onQuestion} />)}
      </ScrollView>}
      {/* Sibling of the scroll body, not a child of it: the card that is waiting
          for the user keeps its full height and never puts its submit button on
          a scroll edge. */}
      {waiting.map(item => <ChatItemView key={item.id} item={item} compact={false} busyAction={busyAction} onApproval={onApproval} onQuestion={onQuestion} />)}
    </View>}
  </View>
})

export const ChatItemView = memo(function ChatItemView({ item, busyAction, compact, showActions, turnUsage, onApproval, onQuestion, artifacts, onSendPrompt, userBubble, searchHighlight }: {
  item: ChatItem
  busyAction?: string
  compact: boolean
  showActions?: boolean
  turnUsage?: ChatMessage['usage']
  /** Paint the user's own message as a bubble on the inverse surface (group chats). */
  userBubble?: boolean
  onApproval: (itemId: string, outcome: 'allowed-once' | 'rejected', sessionId: string) => Promise<void>
  onQuestion: (itemId: string, selected: Record<string, string[]>, custom?: Record<string, string>) => Promise<void>
  artifacts?: UiArtifact[]
  onSendPrompt?: (text: string) => Promise<boolean>
  searchHighlight?: SearchHighlightState
}) {
  if (item.kind === 'approval') {
    return (
      <ApprovalCard
        item={item}
        busy={busyAction !== undefined ? busyAction === `approval:${item.id}` : undefined}
        onRespond={onApproval}
      />
    )
  }
  if (item.kind === 'question') {
    return (
      <QuestionCard
        item={item}
        busy={busyAction !== undefined ? busyAction === `question:${item.id}` : undefined}
        onRespond={onQuestion}
      />
    )
  }
  if (item.kind === 'tool') return <ToolRow item={item} compact={compact} />
  const hasArtifacts = artifacts !== undefined && artifacts.length > 0
  if (!compact && item.role === 'assistant'
    && !hasArtifacts
    && !hasVisibleMessageText(item.text) && !item.images?.length
    && hasVisibleMessageText(item.reasoning ?? '')) return <ReasoningDisclosure item={item} />
  return <MessageBubble item={item} compact={compact} showActions={showActions} turnUsage={turnUsage} artifacts={artifacts} onSendPrompt={onSendPrompt} userBubble={userBubble} searchHighlight={searchHighlight} />
})

/** Retry affordance for a kept failed/unconfirmed row, with guarded resend. */
function UserRowResend({ item, status }: { item: ChatMessage; status: string }) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const hasBusyAction = useAppStore(state => state.busyAction !== undefined)
  const missingImages = (item.images?.length ?? 0) > 0 && (item.promptImages?.length ?? 0) === 0
  const disabled = hasBusyAction || missingImages
  const retry = () => {
    const state = useAppStore.getState()
    const backend = state.sessions.find(row => row.sessionId === item.sessionId)?.backend ?? state.selectedSession?.backend
    const resend = () => { void state.retrySendMessage(item.id) }
    // Harness dedupes by request rpcId (official hasPromptRequest), so only
    // the carriers without request ids need the double-execution warning.
    if (item.sendState === 'unconfirmed' && backend !== undefined && backend !== 'harness') {
      Alert.alert(zhCN.chat.sendUnconfirmed, zhCN.chat.resendConfirm, [
        { text: zhCN.common.cancel, style: 'cancel' },
        { text: zhCN.chat.resend, onPress: resend },
      ])
    } else resend()
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${status} · ${zhCN.chat.resend}`}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={retry}
      style={({ pressed }) => [styles.resendRow, pressed && !disabled && styles.resendRowPressed, disabled && styles.resendRowDisabled]}
    >
      <RefreshCw size={13} color={disabled ? colors.muted : colors.danger} />
      <Text style={[styles.resendText, disabled && styles.resendTextMuted, !disabled && styles.resendTextFailed]}>
        {missingImages ? zhCN.chat.resendImageMissing : `${status} · ${zhCN.chat.resend}`}
      </Text>
    </Pressable>
  )
}
function HeartbeatMessage({ text, body, searchHighlight }: { text: string; body: string; searchHighlight?: SearchHighlightState }) {
  const [expanded, setExpanded] = useState(false)
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  return <View>
    <NativeMarkdown text={body} searchHighlight={searchHighlight} />
    <Pressable accessibilityRole="button" accessibilityState={{ expanded }}
      onPress={() => setExpanded(value => !value)} style={styles.reasoningHeader}>
      <Code2 size={16} color={colors.muted} />
      <Text style={styles.reasoningLabel}>{expanded ? zhCN.chat.heartbeatCollapse : zhCN.chat.heartbeatExpand}</Text>
      {expanded ? <ChevronUp size={17} color={colors.muted} /> : <ChevronDown size={17} color={colors.muted} />}
    </Pressable>
    {expanded && <Text selectable style={styles.toolDetailCode}>{text}</Text>}
  </View>
}

/**
 * In-place free text selection on assistant prose (Figure 2 / IMG_1488).
 * Allows the user to freely select any snippet using native handles.
 * When text is selected, floating callout menu [询问智能体] [拷贝] appears
 * right above the selection.
 */
function AssistantMessageCallout({ item, searchHighlight }: { item: ChatMessage; searchHighlight?: SearchHighlightState }) {
  const styles = useThemedStyles(createStyles)
  const body = heartbeatMessageBody(item.text, 'assistant')
  return (
    <View style={styles.assistantProseWrap}>
      {body === undefined
        ? <NativeMarkdown text={item.text} searchHighlight={searchHighlight} />
        : <HeartbeatMessage text={item.text} body={body} searchHighlight={searchHighlight} />}
    </View>
  )
}

function HandoffContextCard({
  parsed,
  userBubble,
  isSolid,
  solidText,
  palette,
  hasTrailingBody,
}: {
  parsed: ParsedHandoffMessage
  userBubble: boolean
  isSolid: boolean
  solidText: string
  palette: ReturnType<typeof useTheme>['colors']
  hasTrailingBody: boolean
}) {
  const { colors, scheme } = useTheme()
  const styles = useThemedStyles(createStyles)
  const [expanded, setExpanded] = useState(true)
  const { meta } = parsed
  const darkSolidText = isSolid && !/^#(?:fff|ffffff)$/iu.test(solidText.trim())
  const cardBg = userBubble
    ? hexToRgba(colors.onInverse, scheme === 'dark' ? 0.08 : 0.12)
    : isSolid
      ? hexToRgba(solidText, darkSolidText ? 0.08 : 0.14)
      : colors.surface
  const cardBorder = userBubble
    ? hexToRgba(colors.onInverse, scheme === 'dark' ? 0.16 : 0.22)
    : isSolid
      ? hexToRgba(solidText, darkSolidText ? 0.14 : 0.24)
      : palette.surfaceStrong
  const chipBg = userBubble
    ? hexToRgba(colors.onInverse, scheme === 'dark' ? 0.12 : 0.18)
    : isSolid
      ? (darkSolidText ? hexToRgba(solidText, 0.12) : palette.surfaceStrong)
      : colors.surfaceStrong
  const chipText = palette.ink
  const bodyBg = userBubble
    ? hexToRgba(colors.onInverse, scheme === 'dark' ? 0.08 : 0.16)
    : isSolid
      ? hexToRgba(solidText, darkSolidText ? 0.08 : 0.14)
      : (colors.codeSurface ?? colors.surfaceStrong)
  const stats = meta.filesCount > 0
    ? zhCN.handoff.cardStats(meta.turnsCount, meta.filesCount)
    : zhCN.handoff.cardStatsNoFiles(meta.turnsCount)
  const title = zhCN.handoff.cardTitle(
    harnessDisplayName(meta.sourceBackend),
    harnessDisplayName(meta.targetBackend),
  )

  return (
    <View
      style={[
        styles.handoffCard,
        hasTrailingBody && styles.handoffCardSpacing,
        { backgroundColor: cardBg, borderColor: cardBorder },
      ]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={expanded ? zhCN.handoff.collapseContext : zhCN.handoff.expandContext}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(value => !value)}
        style={styles.handoffCardHeader}
      >
        <View style={styles.handoffCardTitleRow}>
          <ArrowRightLeft size={14} color={palette.ink} />
          <Text style={[styles.handoffCardTitle, { color: palette.ink }]} numberOfLines={2}>
            {title}
          </Text>
          {meta.preset !== 'custom' && (
            <View style={[styles.handoffCardPresetChip, { backgroundColor: chipBg }]}>
              <Text style={[styles.handoffCardPresetText, { color: chipText }]}>
                {handoffPresetLabel(meta.preset)}
              </Text>
            </View>
          )}
        </View>
        <View style={styles.handoffCardMetaRow}>
          <Text
            style={[styles.handoffCardStats, { color: palette.muted }, (userBubble || isSolid) && { opacity: 0.82 }]}
            numberOfLines={1}
          >
            {stats}
          </Text>
          {expanded
            ? <ChevronUp size={15} color={palette.muted} />
            : <ChevronDown size={15} color={palette.muted} />}
        </View>
      </Pressable>
      {expanded && (
        <View style={[styles.handoffCardBody, { borderTopColor: cardBorder, backgroundColor: bodyBg }]}>
          <ScrollView style={styles.handoffCardBodyScroll} nestedScrollEnabled showsVerticalScrollIndicator>
            <Text selectable style={[styles.handoffCardBodyText, { color: palette.ink }]}>
              {parsed.contextBody}
            </Text>
          </ScrollView>
        </View>
      )}
    </View>
  )
}

function PagedUserText({
  text,
  tint,
  searchHighlight,
}: {
  text: string
  tint: string
  searchHighlight?: SearchHighlightState
}) {
  const styles = useThemedStyles(createStyles)
  const [selectedPage, setSelectedPage] = useState(0)
  const count = Math.ceil(text.length / USER_MESSAGE_PAGE_SIZE)
  const matchLoc = useMemo(
    () => (searchHighlight !== undefined && searchHighlight.activeLocalIndex !== null
      ? resolvePagedUserMatchLocation(text, searchHighlight.query, searchHighlight.activeLocalIndex)
      : undefined),
    [text, searchHighlight],
  )
  useEffect(() => {
    if (matchLoc !== undefined && matchLoc.pageLocalActiveIndex !== null) {
      setSelectedPage(matchLoc.page)
    }
  }, [matchLoc])
  const page = Math.min(selectedPage, count - 1)
  const slice = text.slice(pagedUserBoundary(text, page), pagedUserBoundary(text, page + 1))
  const pageHighlight: SearchHighlightState | undefined = searchHighlight === undefined
    ? undefined
    : {
        query: searchHighlight.query,
        activeLocalIndex: matchLoc !== undefined && matchLoc.page === page ? matchLoc.pageLocalActiveIndex : null,
      }
  return <View>
    <SelectableText selectionText={slice} style={[styles.userMessageInlineText, { color: tint }]}>
      {renderPlainSearchRuns(slice, pageHighlight, `paged:${page}`)}
    </SelectableText>
    <View style={styles.userTextPagination}>
      <IconButton dense label={zhCN.tools.previous} icon={ChevronLeft} tint={tint} disabled={page === 0} onPress={() => setSelectedPage(page - 1)} />
      <Text style={[styles.userTextPaginationLabel, { color: tint }]}>{page + 1} / {count}</Text>
      <IconButton dense label={zhCN.tools.next} icon={ChevronRight} tint={tint} disabled={page + 1 === count} onPress={() => setSelectedPage(page + 1)} />
    </View>
  </View>
}

function MessageBubble({ item, compact, showActions = true, turnUsage, artifacts, editedFiles, onFilePress, onSendPrompt, userBubble, searchHighlight }: {
  item: ChatMessage
  compact: boolean
  showActions?: boolean
  turnUsage?: ChatMessage['usage']
  userBubble?: boolean
  artifacts?: UiArtifact[]
  editedFiles?: PresentedFileItem[]
  onFilePress?: (path: string) => void
  onSendPrompt?: (text: string) => Promise<boolean>
  searchHighlight?: SearchHighlightState
}) {
  const { colors, appearance } = useTheme()
  const styles = useThemedStyles(createStyles)
  const fallbackFilePress = useWorkspaceFilePress()
  const turnDiffCtx = useContext(TurnDiffContext)
  const resolvedFilePress = onFilePress ?? fallbackFilePress
  const user = item.role === 'user'
  const remote = item.role === 'assistant'
  const showReasoning = !compact && remote && hasVisibleMessageText(item.reasoning ?? '')
  const showText = hasVisibleMessageText(item.text)
  const showImages = item.images !== undefined && item.images.length > 0
  const showStreaming = item.streaming === true && item.streamingPhase !== 'reasoning'
  const hasArtifacts = artifacts !== undefined && artifacts.length > 0
  const userMessageParts = useMemo(() => {
    if (!user) return undefined
    const parsedHandoff = parseHandoffMessage(item.text)
    const heartbeatBody = parsedHandoff === undefined ? heartbeatMessageBody(item.text, 'user') : undefined
    const effectiveMessageText = parsedHandoff !== undefined ? parsedHandoff.instruction : item.text
    const { quotes, body } = parseMessageQuotes(effectiveMessageText)
    const extracted = heartbeatBody === undefined
      ? extractUserSubmittedFiles(body, item.files)
      : { files: [], displayText: body }
    const parsedReview: ParsedDiffReviewPrompt | undefined =
      parsedHandoff === undefined && heartbeatBody === undefined
        ? parseDiffReviewPrompt(extracted.displayText)
        : undefined
    return { parsedHandoff, heartbeatBody, quotes, extracted, parsedReview }
  }, [user, item.text, item.files])

  // Harness renders assistant prose directly on the conversation canvas.
  if (remote) {
    const actionsItem = turnUsage === undefined || turnUsage === item.usage ? item : { ...item, usage: turnUsage }
    const standaloneTurnDiff = !compact && showActions && !item.streaming && item.turnEnd !== undefined
      && turnDiffCtx.onOpenTurnDiff !== undefined && turnDiffCtx.turns.length > 0
      ? matchTurnSummaryForSection(
          turnDiffCtx.turns,
          item.turn ?? item.replyGroup ?? item.codexTurnId,
          item.turnEnd.time,
          item.turnEnd.turnId,
        )
      : undefined
    return (
      <View style={styles.assistantBlock}>
        {showReasoning && <ReasoningDisclosure item={item} />}
        {showImages && <ChatImages images={item.images!} />}
        {showText && (
          <AssistantMessageCallout item={item} searchHighlight={searchHighlight} />
        )}
        {showStreaming && (
          <View style={styles.assistantText}>
            <StreamingCursor />
          </View>
        )}
        {artifacts?.map(ui => (
          <IntelligentUiCard key={ui.hostId + ':' + ui.sessionId + ':' + ui.uiId} artifact={ui} onSendPrompt={onSendPrompt} />
        ))}
        {editedFiles?.length && onFilePress ? <PresentedFileGroup files={editedFiles} onFilePress={onFilePress} /> : null}
        {standaloneTurnDiff !== undefined && standaloneTurnDiff.totalFiles > 0 && turnDiffCtx.onOpenTurnDiff !== undefined && (
          <TurnDiffChip summary={standaloneTurnDiff} onPress={() => turnDiffCtx.onOpenTurnDiff!(standaloneTurnDiff.turnId)} />
        )}
        {showActions && !item.streaming && (showText || hasArtifacts) && <MessageActions item={actionsItem} />}
      </View>
    )
  }

  if (user && userMessageParts !== undefined) {
    const undelivered = item.sendState === 'failed' || item.sendState === 'unconfirmed'
    const status = item.sendError ?? (item.sendState === 'failed' ? zhCN.chat.sendFailed : zhCN.chat.sendUnconfirmed)
    const { parsedHandoff, heartbeatBody, quotes, extracted, parsedReview } = userMessageParts
    const submittedFiles = extracted.files
    const displayBody = extracted.displayText
    const hasBubbleText = parsedHandoff !== undefined
      || heartbeatBody !== undefined
      || quotes.length > 0
      || (parsedReview === undefined && hasVisibleMessageText(displayBody))
    const showBubbleContent = hasBubbleText || showImages
    const solidText = colors.onPrimary ?? colors.white
    const isSolid = !userBubble && appearance.bubbleStyle === 'solid'
    const userPalettes = getUserBubblePalettes(colors)
    const activePalette = userBubble ? userPalettes.bubble : isSolid ? userPalettes.solid : userPalettes.soft
    const pagedBody = displayBody.length > USER_MESSAGE_INLINE_LIMIT
      ? <PagedUserText key={item.id} text={displayBody} tint={activePalette.ink} searchHighlight={searchHighlight} />
      : undefined
    const userBubbleStyle = userBubble
      ? styles.userBubble
      : !hasBubbleText
        ? styles.userMediaOnly
        : appearance.bubbleStyle === 'tinted'
          ? styles.userTintedBubble
          : appearance.bubbleStyle === 'solid'
            ? styles.userSolidBubble
            : appearance.bubbleStyle === 'minimal'
              ? styles.userMinimalBubble
              : styles.userSoftBubble
    const quoteTint = activePalette.muted
    const hasTrailingInstruction = quotes.length > 0 || hasVisibleMessageText(displayBody)
    const hasWideMarkdownBlock = parsedHandoff === undefined
      && heartbeatBody === undefined
      && quotes.length === 0
      && pagedBody === undefined
      && /```|~~~|^\|.+\|/mu.test(displayBody)
    return <View style={[styles.userBlock, (hasWideMarkdownBlock || parsedReview !== undefined) && styles.wideUserMessageBlock, parsedHandoff !== undefined && styles.handoffMessageBlock]}>
      {submittedFiles.length > 0 && (
        <SubmittedFileStack files={submittedFiles} sessionId={item.sessionId} onFilePress={resolvedFilePress} />
      )}
      {parsedReview !== undefined && (
        <SubmittedReviewCard parsed={parsedReview} />
      )}
      {showBubbleContent && (
        <View style={[styles.userContent, userBubbleStyle, hasWideMarkdownBlock && styles.wideUserMessageContent, parsedHandoff !== undefined && styles.handoffMessageContent]}>
          {showImages && <ChatImages images={item.images!} alignEnd />}
          {parsedHandoff !== undefined && (
            <HandoffContextCard
              parsed={parsedHandoff}
              userBubble={Boolean(userBubble)}
              isSolid={isSolid}
              solidText={solidText}
              palette={activePalette}
              hasTrailingBody={hasTrailingInstruction}
            />
          )}
          {heartbeatBody !== undefined ? <HeartbeatMessage text={item.text} body={heartbeatBody} searchHighlight={searchHighlight} /> : quotes.length > 0 ? (
            <View style={styles.userMessageInlineWrap}>
              {quotes.map((quoteText, index) => (
                <View key={`quote:${index}`} style={styles.composerInlineQuoteBadge}>
                  <QuoteMarkIcon size={14} color={quoteTint} />
                  <Text numberOfLines={1} style={[styles.composerInlineQuoteText, { color: quoteTint, maxWidth: 200 }]}>
                    “{formatQuoteDraftSnippet(quoteText, 16)}”
                  </Text>
                </View>
              ))}
              {hasVisibleMessageText(displayBody) && (
                pagedBody ?? (
                  <SelectableText selectionText={displayBody} style={[styles.userMessageInlineText, userBubble && { color: colors.onInverse }, isSolid && { color: solidText }]}>
                    {renderPlainSearchRuns(displayBody, searchHighlight, `uquotes:${item.id}`)}
                  </SelectableText>
                )
              )}
            </View>
          ) : (
            hasVisibleMessageText(displayBody) && (
              <View style={styles.userMarkdownWrap}>
                {pagedBody ?? <NativeMarkdown text={displayBody} colors={activePalette} searchHighlight={searchHighlight} />}
              </View>
            )
          )}
        </View>
      )}
      {item.sendState === 'canceled'
        ? <Text style={styles.canceledText}>{zhCN.chat.sendCanceled}</Text>
        : undelivered
          ? <UserRowResend item={item} status={status} />
          : <MessageActions item={item} hideTime={userBubble} />}
      {/* Failed rows keep their actions: losing copy would be a regression. */}
      {undelivered && item.sendState !== 'canceled' && <MessageActions item={item} />}
    </View>
  }

  return (
    <View style={[styles.messageRow, user && styles.messageRowUser]}>
      <View style={[styles.avatar, user ? styles.avatarUser : styles.avatarAssistant]}>
        {user ? (
          <User size={16} color={colors.onInverse} />
        ) : (
          <Bot size={17} color={colors.muted} />
        )}
      </View>
      <View style={[styles.messageBody, user && styles.messageBodyUser]}>
        <Text style={styles.messageLabel}>{user ? zhCN.chat.you : zhCN.chat.system}</Text>
        {showImages && <ChatImages images={item.images!} alignEnd={user} />}
        {showText && <NativeMarkdown text={item.text} searchHighlight={searchHighlight} />}
        {showStreaming && <StreamingCursor />}
      </View>
    </View>
  )
}

function ReasoningDisclosure({ item }: { item: ChatMessage }) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const [expanded, setExpanded] = useState(false)
  const active = item.streamingPhase === 'reasoning'
  const label = active ? zhCN.chat.reasoningActive : zhCN.chat.reasoning
  const preview = compactActivityText(item.reasoning) ?? ''
  const actionLabel = expanded ? zhCN.chat.reasoningCollapse : zhCN.chat.reasoningExpand
  return (
    <View style={styles.reasoningCard}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${actionLabel}。${preview}`}
        accessibilityState={{ expanded }}
        hitSlop={{ top: 7, bottom: 7 }}
        onPress={() => setExpanded(value => !value)}
        style={({ pressed }) => [styles.reasoningHeader, pressed && styles.reasoningHeaderPressed]}
      >
        <View style={styles.processIcon}>
          <Sparkles size={15} color={active ? colors.ink : colors.muted} />
        </View>
        <Text style={[styles.reasoningLabel, active && styles.reasoningLabelActive]}>{label}</Text>
        <Text style={styles.activitySeparator}>·</Text>
        <Text style={styles.reasoningPreview} numberOfLines={1}>{preview}</Text>
        {expanded
          ? <ChevronDown size={16} color={colors.muted} />
          : <ChevronRight size={16} color={colors.muted} />}
      </Pressable>
      {expanded && <View style={styles.reasoningBody}><NativeMarkdown text={item.reasoning ?? ''} /></View>}
    </View>
  )
}

function ToolRow({ item: original, compact }: { item: ToolActivity; compact: boolean }) {
  const [loaded, setLoaded] = useState<ToolActivity>()
  const [loadingDetail, setLoadingDetail] = useState(false)
  const [detailError, setDetailError] = useState<string>()
  const detailAbort = useRef<AbortController | undefined>(undefined)
  const item = loaded ?? original
  useEffect(() => {setLoaded(undefined); setLoadingDetail(false); setDetailError(undefined); return () => detailAbort.current?.abort()}, [original.remoteDetail?.detailId])
  const loadDetail = async () => {
    if (loadingDetail || loaded !== undefined || original.remoteDetail === undefined) return
    const controller = new AbortController(); detailAbort.current = controller
    setLoadingDetail(true); setDetailError(undefined)
    try {
      const record = await readToolHistoryDetail(original.remoteDetail, controller.signal) as {event: import('../../types').NativeSessionEvent; view?: import('../../types').HistoryEntry['view']}
      if (controller.signal.aborted) return
      const full = foldHistory([record], original.sessionId).find(row => row.kind === 'tool' && row.id === original.id)
      if (full?.kind !== 'tool') throw new Error(zhCN.comfort.toolInvalid)
      setLoaded({...original, ...full, callDetail: original.callDetail, remoteDetail: undefined})
    } catch (error) {if (!controller.signal.aborted) setDetailError(error instanceof Error ? error.message : zhCN.comfort.toolUnavailable)}
    finally {if (!controller.signal.aborted) setLoadingDetail(false)}
  }
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const [expanded, setExpanded] = useState(false)
  const stateText = item.state === 'running' ? zhCN.status.running : item.state === 'failed' ? zhCN.chat.failed : zhCN.chat.completed
  const detail = processDetail(item)
  const name = toolDisplayName(item)
  const hasDetail = (item.callDetail !== undefined || item.resultDetail !== undefined || item.remoteDetail !== undefined)
  return (
    <View style={[styles.toolCard, expanded && styles.toolCardExpanded]}>
      <Pressable
        accessibilityRole={hasDetail ? 'button' : undefined}
        accessibilityLabel={hasDetail ? (expanded ? zhCN.chat.toolCollapse(name) : zhCN.chat.toolExpand(name)) : undefined}
        accessibilityState={hasDetail ? { expanded } : undefined}
        disabled={!hasDetail}
        onPress={() => {if (!expanded) void loadDetail(); setExpanded(value => !value)}}
        style={({ pressed }) => [styles.toolRow, pressed && hasDetail && styles.toolRowPressed]}
      >
        <View style={styles.toolIcon}>
          {item.toolName === 'todo_write' || (item.toolKey ?? '').endsWith('todo_write') ? (
            <IconChecklistOutline size={15} color={colors.muted} />
          ) : /command|bash|shell|命令|终端/i.test(item.toolName) ? (
            <Terminal size={15} color={colors.muted} />
          ) : (
            <Code2 size={15} color={colors.muted} />
          )}
        </View>
        <View style={styles.toolCopy}>
          <Text style={styles.toolName} numberOfLines={1}>{name}</Text>
          {detail !== undefined && <Text style={styles.activitySeparator}>·</Text>}
          {detail !== undefined && <Text style={styles.toolSummary} numberOfLines={1}>{detail}</Text>}
        </View>
        {item.state === 'running' && (
          <ActivityIndicator size="small" color={colors.muted} style={{ transform: [{ scale: 0.7 }] }} />
        )}
        {item.state === 'failed' && <Text style={styles.toolFailed}>{stateText}</Text>}
        {hasDetail && (expanded
          ? <ChevronDown size={16} color={colors.muted} />
          : <ChevronRight size={16} color={colors.muted} />)}
      </Pressable>
      {item.images !== undefined && item.images.length > 0 && <ChatImages images={item.images} tool />}
      {expanded && hasDetail && (
        <View style={styles.toolDetails}>
          {loadingDetail && <Text style={styles.toolDetailLabel}>{zhCN.comfort.toolLoading}</Text>}
          {detailError !== undefined && (
            <Pressable accessibilityRole="button" style={styles.toolDetailRetry} onPress={() => void loadDetail()}>
              <Text style={styles.toolDetailLabel}>
                {detailError} · <Text style={styles.toolDetailRetryAction}>{zhCN.common.retry}</Text>
              </Text>
            </Pressable>
          )}
          {item.callDetail !== undefined && <ToolDetailView label={zhCN.chat.toolCall} detail={item.callDetail} />}
          {item.resultDetail !== undefined && <ToolDetailView label={zhCN.chat.toolResult} detail={item.resultDetail} />}
        </View>
      )}
    </View>
  )
}

export function ChatImages({ images, alignEnd = false, tool = false }: { images: ChatImage[]; alignEnd?: boolean; tool?: boolean }) {
  const styles = useThemedStyles(createStyles)
  return (
    <View style={[styles.messageImages, alignEnd && styles.messageImagesUser, tool && styles.toolImages]}>
      {images.map((image, index) => <ChatImageView key={`${image.attachmentId ?? image.name ?? 'image'}:${index}`} image={image} />)}
    </View>
  )
}

function ToolDetailView({ label, detail }: { label: string; detail: ToolDisplayDetail }) {
  const { colors, scheme, paletteId, appearance } = useTheme()
  const styles = useThemedStyles(createStyles)
  const useDarkCode = appearance.codeTheme === 'dark' || (appearance.codeTheme === 'auto' && scheme === 'dark')
  const codeScheme = useDarkCode ? 'dark' : 'light'
  const palette = syntaxPaletteForTheme(colors, codeScheme, codeScheme === scheme ? undefined : paletteId)
  const trimmed = detail.text.trimStart()
  const likelyJson = detail.format !== 'markdown' && (trimmed.startsWith('{') || trimmed.startsWith('['))
  const tokens = useMemo(
    () => (detail.format === 'markdown' ? [] : highlightCode(detail.text, likelyJson ? 'json' : undefined)),
    [detail.format, detail.text, likelyJson],
  )
  return (
    <View style={styles.toolDetailBlock}>
      <Text style={styles.toolDetailLabel}>{label}</Text>
      {detail.format === 'markdown'
        ? <NativeMarkdown text={detail.text} />
        : (
          <Text
            selectable
            style={[styles.toolDetailCode, { backgroundColor: palette.background, color: palette.plain }]}
          >
            {tokens.map((token, index) => (
              token.kind === 'plain'
                ? token.text
                : <Text key={index} style={{ color: palette[token.kind] }}>{token.text}</Text>
            ))}
          </Text>
        )}
      {detail.truncated && <Text style={styles.toolDetailTruncated}>{zhCN.chat.toolTruncated}</Text>}
    </View>
  )
}

function compactActivityText(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const compact = value.replace(/\\[nrt]/g, ' ').replace(/\s+/g, ' ').trim()
  return compact.length === 0 ? undefined : compact
}

function ApprovalCard({ item, busy, onRespond }: {
  item: ApprovalActivity
  busy?: boolean
  onRespond: (itemId: string, outcome: 'allowed-once' | 'rejected', sessionId: string) => Promise<void>
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const storeBusy = useAppStore(state =>
    busy === undefined && item.outcome === undefined && state.busyAction === `approval:${item.id}`)
  const isBusy = busy ?? storeBusy
  if (item.outcome !== undefined) {
    const denied = item.outcome === 'rejected' || item.outcome === 'cancelled' || item.outcome === 'unavailable'
    const handledElsewhere = item.outcome === 'unavailable'
    return (
      <View style={styles.permissionResolved}>
        {denied && !handledElsewhere ? <X size={18} color={colors.danger} /> : <Check size={18} color={colors.success} />}
        <Text style={styles.permissionResolvedText}>{handledElsewhere ? zhCN.chat.approvalHandled : denied ? zhCN.chat.denied : zhCN.chat.allowedOnce}</Text>
      </View>
    )
  }
  return (
    <View style={styles.permissionCard} accessibilityRole="alert">
      <View style={styles.permissionHeader}>
        <View style={styles.permissionIcon}><ShieldAlert size={18} color={colors.ink} strokeWidth={1.9} /></View>
        <View style={styles.permissionHeaderCopy}>
          <Text style={styles.permissionTitle}>{zhCN.chat.permissionTitle}</Text>
          <Text style={styles.permissionKind}>{zhCN.chat.hostOperation(item.toolName)}</Text>
        </View>
      </View>
      {item.reason !== undefined && item.reason.trim().length > 0 && (
        <View style={styles.permissionDetail}>
          <Text selectable style={styles.permissionText}>{item.reason}</Text>
        </View>
      )}
      <Text style={styles.permissionScope}>{zhCN.chat.permissionScope}</Text>
      <View style={styles.permissionActions}>
        <Button label={zhCN.chat.allowOnce} variant="inverse" onPress={() => void onRespond(item.id, 'allowed-once', item.sessionId)} loading={isBusy} />
        <Button label={zhCN.chat.deny} variant="secondary" onPress={() => void onRespond(item.id, 'rejected', item.sessionId)} disabled={isBusy} />
      </View>
    </View>
  )
}

function QuestionCard({ item, busy, onRespond }: {
  item: QuestionActivity
  busy?: boolean
  onRespond: (itemId: string, selected: Record<string, string[]>, custom?: Record<string, string>) => Promise<void>
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const storeBusy = useAppStore(state =>
    busy === undefined && item.outcome === undefined && state.busyAction === `question:${item.id}`)
  const isBusy = busy ?? storeBusy
  const [selected, setSelected] = useState<Record<string, string[]>>({})
  const [custom, setCustom] = useState<Record<string, string>>({})
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (item.deadline === undefined || item.outcome !== undefined) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(timer)
  }, [item.deadline, item.outcome])
  const remaining = item.deadline === undefined ? undefined : Math.max(0, Math.ceil((item.deadline - now) / 1000))

  if (item.outcome !== undefined) {
    return (
      <View style={styles.permissionResolved}>
        <Check size={18} color={colors.success} />
        <Text style={styles.permissionResolvedText}>{item.outcome === 'answered' ? zhCN.chat.answered : item.outcome === 'queued' ? zhCN.chat.questionQueued : zhCN.chat.questionCancelled}</Text>
      </View>
    )
  }

  const toggle = (questionId: string, label: string, multi: boolean) => {
    const values = selected[questionId] ?? []
    const next = multi
      ? (values.includes(label) ? values.filter(value => value !== label) : [...values, label])
      : values.includes(label) ? [] : [label]
    // Custom text is mutually exclusive with a selection: clear it only when an
    // option becomes selected, never when the user merely deselects.
    if (!multi && next.length > 0) {
      setCustom(current => (current[questionId] ?? '') === '' ? current : { ...current, [questionId]: '' })
    }
    setSelected(current => ({ ...current, [questionId]: next }))
  }

  const allAnswered = item.questions.every(question => (selected[question.id] ?? []).length > 0
    || (custom[question.id] ?? '').trim().length > 0)

  return (
    <View style={styles.questionCard} accessibilityRole="alert">
      <View style={styles.permissionHeader}>
        <View style={styles.permissionIcon}><HelpCircle size={18} color={colors.ink} strokeWidth={1.9} /></View>
        <View style={styles.permissionHeaderCopy}>
          <Text style={styles.permissionTitle}>{zhCN.chat.questionTitle}</Text>
          <Text style={styles.permissionKind}>{item.questionState === 'continued' ? zhCN.chat.questionContinued : remaining === undefined ? zhCN.chat.answerToContinue : zhCN.chat.questionRemaining(remaining)}</Text>
        </View>
      </View>
      {item.questions.map(question => (
        <View key={question.id} style={styles.questionBlock}>
          <Text style={styles.questionText}>{question.question}</Text>
          {question.detail !== undefined && question.detail.trim().length > 0 && <Text selectable style={styles.questionDetail}>{question.detail}</Text>}
          {(question.options ?? []).map(option => {
            const chosen = (selected[question.id] ?? []).includes(option.label)
            return (
              <Pressable
                key={option.label}
                accessibilityRole="button"
                accessibilityState={{ selected: chosen }}
                onPress={() => toggle(question.id, option.label, question.multiSelect === true)}
                style={[styles.optionRow, chosen && styles.optionChosen]}
              >
                <View style={[styles.optionDot, chosen && styles.optionDotChosen]}>{chosen && <Check size={11} color={colors.onInverse} strokeWidth={2.5} />}</View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.optionLabel}>{option.label}</Text>
                  {option.description !== undefined && option.description.trim().length > 0 && (
                    <Text style={styles.optionDescription}>{option.description}</Text>
                  )}
                </View>
              </Pressable>
            )
          })}
          <TextInput
            style={styles.questionCustom}
            accessibilityLabel={zhCN.chat.questionCustomPlaceholder}
            placeholder={zhCN.chat.questionCustomPlaceholder}
            placeholderTextColor={colors.muted}
            value={custom[question.id] ?? ''}
            onChangeText={text => {
              // Official semantics: a single-select question keeps selection and
              // custom text mutually exclusive; multi-select allows both.
              if (question.multiSelect !== true && text.trim().length > 0) {
                setSelected(current => ({ ...current, [question.id]: [] }))
              }
              setCustom(current => ({ ...current, [question.id]: text }))
            }}
            multiline
          />
        </View>
      ))}
      <Button label={zhCN.chat.submitAnswer} variant="inverse" onPress={() => void onRespond(item.id, selected, custom)} loading={isBusy} disabled={!allAnswered || (item.questionState === 'open' && remaining === 0)} />
    </View>
  )
}

/** Compact DSH QueueDock mirror: queued prompts waiting for the next turn. */
export function QueueDock({ items, onSteer, showSteer = true, disabled = false }: {
  items: { id?: string; rpcId?: string; preview: string }[]
  onSteer?: (id: string, rpcId?: string) => Promise<void>
  showSteer?: boolean
  disabled?: boolean
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const [pendingById, setPendingById] = useState<Record<string, 'steer' | 'remove'>>({})
  const pendingIdsRef = useRef<Set<string>>(new Set())

  const handleQueueAction = async (itemId: string, action: 'steer' | 'remove', rpcId?: string) => {
    if (pendingIdsRef.current.has(itemId)) return
    pendingIdsRef.current.add(itemId)
    triggerLightHaptic()
    setPendingById(current => ({ ...current, [itemId]: action }))
    try {
      if (action === 'steer' && onSteer !== undefined) await onSteer(itemId, rpcId)
      else await useAppStore.getState().updateQueueItem(itemId, action, rpcId)
    } finally {
      pendingIdsRef.current.delete(itemId)
      setPendingById(current => {
        if (current[itemId] === undefined) return current
        const next = { ...current }
        delete next[itemId]
        return next
      })
    }
  }

  return (
    <View style={styles.queueDock} accessibilityRole="summary" accessibilityLabel={zhCN.chat.queueTitle(items.length)}>
      <View style={styles.queueDockHeader}>
        <ListTree size={14} color={colors.muted} />
        <Text style={styles.queueDockTitle}>{zhCN.chat.queueTitle(items.length)}</Text>
      </View>
      {items.map((item, index) => {
        const itemId = item.id
        const pendingAction = itemId === undefined ? undefined : pendingById[itemId]
        const actionDisabled = disabled || itemId === undefined || pendingAction !== undefined
        return (
          <View key={itemId ?? `local:${index}`} style={styles.queueDockRow}>
            <Text style={styles.queueDockText} numberOfLines={1}>{item.preview.trim().length > 0 ? item.preview.trim() : zhCN.chat.queuePending}</Text>
            {showSteer && (onSteer === undefined || itemId !== undefined) && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={zhCN.chat.queueSteer}
                accessibilityState={{ disabled: actionDisabled, busy: pendingAction === 'steer' }}
                disabled={actionDisabled}
                hitSlop={4}
                onPress={() => { if (itemId !== undefined) void handleQueueAction(itemId, 'steer', item.rpcId) }}
                style={({ pressed }) => [
                  styles.queueDockSteerButton,
                  pressed && !actionDisabled && styles.queueDockSteerPressed,
                  actionDisabled && styles.queueDockSteerDisabled,
                ]}
              >
                {pendingAction === 'steer'
                  ? <ActivityIndicator size="small" color={colors.muted} style={{ transform: [{ scale: 0.7 }] }} />
                  : <ArrowUp size={13} color={colors.ink} strokeWidth={2.4} />}
                <Text style={styles.queueDockSteerText}>{zhCN.chat.queueSteer}</Text>
              </Pressable>
            )}
            {itemId !== undefined && (
              <IconButton
                label={zhCN.chat.queueRemove}
                icon={X}
                dense
                disabled={actionDisabled}
                onPress={() => void handleQueueAction(itemId, 'remove', item.rpcId)}
              />
            )}
          </View>
        )
      })}
    </View>
  )
}

export function ReplyStatusBanner({ label, stopping }: { label: string; stopping: boolean }) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  return (
    <View
      accessible
      accessibilityLabel={label}
      accessibilityLiveRegion="polite"
      style={styles.replyStatus}
    >
      <Svg width={15} height={15} viewBox={`0 0 ${FISH_LOGO_VIEWBOX.width} ${FISH_LOGO_VIEWBOX.height}`} accessible={false}>
        <Path d={FISH_LOGO_PATH} fill={colors.muted} />
      </Svg>
      <Text style={styles.replyStatusText}>{label}</Text>
      {!stopping && <ReplyStatusDots />}
    </View>
  )
}

export function WelcomeMessage({ policyHint }: { policyHint?: string } = {}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  return (
    <View style={styles.welcome}>
      <Svg
        width={64}
        height={(64 * FISH_LOGO_VIEWBOX.height) / FISH_LOGO_VIEWBOX.width}
        viewBox={`0 0 ${FISH_LOGO_VIEWBOX.width} ${FISH_LOGO_VIEWBOX.height}`}
      >
        <Path d={FISH_LOGO_PATH} fill={colors.ink} />
      </Svg>
      <View style={styles.welcomeRow}>
        <Text style={styles.welcomeSlogan}>{zhCN.chat.welcomeSlogan}</Text>
        <View style={styles.welcomeBadge}>
          <Text style={styles.welcomeBadgeText}>{zhCN.chat.welcomeBadge}</Text>
        </View>
      </View>
      {policyHint !== undefined && policyHint.length > 0 && (
        <Text style={styles.welcomePolicyHint} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.85}>
          {policyHint}
        </Text>
      )}
    </View>
  )
}

function StreamingCursor() {
  const opacity = useRef(new Animated.Value(1)).current
  const styles = useThemedStyles(createStyles)

  useEffect(() => {
    const animation = Animated.loop(Animated.sequence([
      Animated.timing(opacity, { toValue: 0.2, duration: 450, useNativeDriver: true }),
      Animated.timing(opacity, { toValue: 1, duration: 450, useNativeDriver: true }),
    ]))
    animation.start()
    return () => animation.stop()
  }, [opacity])

  return <Animated.View style={[styles.streamingCursor, { opacity }]} accessibilityLabel={zhCN.chat.generating} />
}

export function ReplyStatusDots() {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const progress = useRef(new Animated.Value(0)).current
  const [reduceMotion, setReduceMotion] = useState(false)

  useEffect(() => {
    let mounted = true
    void AccessibilityInfo.isReduceMotionEnabled().then(enabled => {
      if (mounted) setReduceMotion(enabled)
    })
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', setReduceMotion)
    return () => {
      mounted = false
      subscription.remove()
    }
  }, [])

  useEffect(() => {
    if (reduceMotion) return
    const animation = Animated.loop(Animated.timing(progress, {
      toValue: 3,
      duration: 900,
      useNativeDriver: true,
    }))
    animation.start()
    return () => animation.stop()
  }, [progress, reduceMotion])

  return (
    <View style={styles.replyDots} importantForAccessibility="no-hide-descendants">
      {[0, 1, 2].map(index => (
        <Animated.Text
          key={index}
          style={[styles.replyDot, {
            color: colors.muted, opacity: reduceMotion ? 1 : progress.interpolate({
              inputRange: [index, index + 0.5, index + 1],
              outputRange: [0.25, 1, 0.25],
              extrapolate: 'clamp',
            })
          }]}
        >·</Animated.Text>
      ))}
    </View>
  )
}

export function isActiveChatItem(item: ChatItem): boolean {
  if (item.turnEnd !== undefined) return false
  if (item.kind === 'message') return item.streaming === true
  if (item.kind === 'tool') return item.state === 'running'
  if (item.kind === 'approval' || item.kind === 'question') return item.outcome === undefined
  return false
}
