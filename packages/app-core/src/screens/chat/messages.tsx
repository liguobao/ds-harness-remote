import { editAnswer, type QuestionDraft } from './question-draft'
import { heartbeatMessageBody } from '../../ui/heartbeat-message'
import { ChatImageView } from '../../ui/chat-image'
import { workspaceImageKey } from '../../services/chat-image-loader'
import { ArrowRightLeft, ArrowUp, Bot, Check, CornerDownRight, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Code2, FileDiff, FilePlus2, FileText, FolderSearch, GitCompareArrows, Globe, HelpCircle, Image as ImageIcon, ListChecks, ListTree, RefreshCw, Search, ShieldAlert, Terminal, TextSelect, Wrench, User, X } from 'lucide-react-native'
import { createContext, memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { WorkspaceGitTurnSummary } from '@ds-harness-remote/protocol'
import { matchTurnSummaryForSection } from '../../lib/turn-diff-matching'
import {
  AccessibilityInfo,
  ActivityIndicator,
  Animated,
  DeviceEventEmitter,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native'
import { ThemedTextInput } from '../../ui/themed-text-input'
import { Alert } from '../../ui/alert'
import { SheetModal } from '../../ui/sheet'
import * as Clipboard from 'expo-clipboard'
import { copyText } from '../../ui/copy-text'
import { triggerLightHaptic, triggerSelectionHaptic } from '../../ui/haptics'
import { useReduceMotion } from '../../ui/use-reduce-motion'
import {
  ToolActivityLabel,
  ToolDisclosureBody,
  ToolDisclosureChevron,
  ToolInteractivePressable,
  ToolLeadingGlyph,
  ToolLifecycleEntrance,
} from './tool-call-effects'
import {
  computeToolGroupProgress,
  extractToolSemanticView,
  type ToolSemanticArchetype,
  type ToolSemanticView,
} from './tool-semantics'
import type { ToolLifecycleState } from '../../ui/motion'
import { tabularNumsStyle } from '../../ui/platform-style'
import Svg, { Path } from 'react-native-svg'
import { parseHandoffMessage, type ParsedHandoffMessage } from '../../lib/handoff-context'
import { parseDiffReviewPrompt, type ParsedDiffReviewPrompt } from '../../lib/unified-diff'
import { isCjkLanguage, strings as zhCN } from '../../locales/i18n'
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
import { NativeMarkdown, markdownPlainText, parseMarkdownBlocks, useWorkspaceFilePress } from '../../ui/markdown'
import { parseMessageQuotes, QuoteMarkIcon, QuotePreview } from '../../ui/quote-preview'
import { PresentedFileGroup, type PresentedFileItem } from '../../ui/file-card'
import { extractUserSubmittedFiles } from './submitted-files'
import { SubmittedFileStack } from './submitted-file-stack'
import { SubmittedReviewCard } from '../../ui/review-card'
import { SEARCH_HIGHLIGHT_TOKENS, getUserBubblePalettes, isDarkHex } from '../../ui/theme'
export { getUserBubblePalettes, type UserBubblePalettes } from '../../ui/theme'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { highlightCode, partitionHighlightedCodeTokens, syntaxPaletteForTheme, type SyntaxPalette, type SyntaxToken } from '../../ui/syntax-highlight'
import { shouldSplitCodeBlockByLine } from '../../ui/code-block'
import { parseBotReplyPayload } from '../bot/replies'
import { BotReplies } from '../bot/reply-view'
import type { BotObject } from '../../services/bot-catalog'
import type { ProcessActivity, ProcessSegment } from '../chat-process'
import { aggregateTurnUsage, isActiveChatItem, isCodexImageView, processSummary, processDetail, processSegments, sameUsage, shouldShowTurnResponseActions, toolActivity, turnResponseText, turnSelectionParts } from '../chat-process'
export { isActiveChatItem } from '../chat-process'
import { MessageActions } from '../message-actions'
import { SelectableText, TextSelectionAskAgentContext, TextSelectionScopeProvider, TextSelectionSheet, clearActiveAndroidSelectionScope } from '../../ui/selectable-text'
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

function resolveSearchHighlightPalette(palette: ThemeColors) {
  const fallback = SEARCH_HIGHLIGHT_TOKENS[isDarkHex(palette.background) ? 'dark' : 'light']
  return {
    bg: palette.searchMatchBg ?? fallback.bg,
    fg: palette.searchMatchFg ?? fallback.fg,
    activeBg: palette.searchMatchActiveBg ?? fallback.activeBg,
    activeFg: palette.searchMatchActiveFg ?? fallback.activeFg,
  }
}

function renderPlainSearchRuns(
  text: string,
  highlight: SearchHighlightState | undefined,
  keyPrefix: string,
  palette: ThemeColors,
) {
  if (highlight === undefined || text.length === 0) return text
  const runs = splitHighlightRuns(text, highlight.query)
  if (runs.length === 1 && runs[0]!.matchOffset === null) return text
  const hl = resolveSearchHighlightPalette(palette)
  return runs.map((run, idx) => {
    if (run.matchOffset === null) return run.text
    const isActive = highlight.activeLocalIndex === run.matchOffset
    return (
      <Text
        key={`${keyPrefix}:hl:${run.matchOffset}:${idx}`}
        style={{
          backgroundColor: isActive ? hl.activeBg : hl.bg,
          color: isActive ? hl.activeFg : hl.fg,
          fontWeight: isActive ? '700' : undefined,
        }}
      >
        {run.text}
      </Text>
    )
  })
}

const PRESENT_FILE_TOOL_NAMES = new Set(['present', 'present_files'])
const FILE_WRITE_TOOL_NAMES = new Set(['write', 'write_file', 'write_to_file'])
const FILE_EDIT_TOOL_NAMES = new Set(['edit', 'edit_file', 'patch', 'replace_file_content', 'multi_replace_file_content'])
const toolArgumentCache = new WeakMap<ToolActivity, Record<string, unknown> | null>()

/** Parse one immutable tool item once; streaming rebuilds keep the previous item refs. */
function parsedToolArguments(item: ToolActivity): Record<string, unknown> | null {
  if (toolArgumentCache.has(item)) return toolArgumentCache.get(item) ?? null
  let parsed: Record<string, unknown> | null = null
  try {
    const value: unknown = JSON.parse(item.arguments ?? '')
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>
  } catch {}
  toolArgumentCache.set(item, parsed)
  return parsed
}

export function collectEditedFiles(items: readonly ChatItem[]): PresentedFileItem[] {
  const files: PresentedFileItem[] = []
  const seen = new Set<string>()
  for (const item of items) {
    if (item.kind !== 'tool' || item.state !== 'finished' || !item.arguments) continue
    const name = (item.toolKey ?? item.toolName).toLowerCase()
    if (!PRESENT_FILE_TOOL_NAMES.has(name) && !FILE_WRITE_TOOL_NAMES.has(name)
      && !FILE_EDIT_TOOL_NAMES.has(name) && name !== 'str_replace_editor') continue
    const args = parsedToolArguments(item)
    if (args === null) continue
    if (PRESENT_FILE_TOOL_NAMES.has(name)) {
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
    if (FILE_WRITE_TOOL_NAMES.has(name)) {
      path = (args.file_path || args.path || args.filename || args.TargetFile) as string | undefined
      action = 'created'
    } else if (FILE_EDIT_TOOL_NAMES.has(name)) {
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
      onPress={onPress}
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

const botReplyPayloadCache = new WeakMap<ToolActivity, { value: ReturnType<typeof parseBotReplyPayload> }>()

function cachedBotReplyPayload(item: ToolActivity): ReturnType<typeof parseBotReplyPayload> {
  const hit = botReplyPayloadCache.get(item)
  if (hit !== undefined) return hit.value
  const value = parseBotReplyPayload(item.resultDetail?.text)
  botReplyPayloadCache.set(item, { value })
  return value
}

function isInlineActivity(segment: ProcessSegment | { kind: 'botReplies' } | undefined) {
  return segment?.kind === 'activity' && !segment.items.some(item =>
    ((item.kind === 'approval' || item.kind === 'question') && item.outcome === undefined)
    || (item.kind === 'tool' && item.images?.length))
}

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
        ? cachedBotReplyPayload(item) : undefined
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
  const responseImages = useMemo(() => new Set(segments.flatMap(segment =>
    segment.kind === 'response'
      ? (segment.item.images ?? []).map(image => image.attachmentId ?? image.uri) : [])), [segments])
  const unavailableUi = useMemo(
    () => (hiddenResponseItemId !== undefined ? [] : collectUnavailableUi(items, availableUiIds)),
    [hiddenResponseItemId, items, availableUiIds],
  )
  const hasGroupRelayReplies = segments.some(segment => segment.kind === 'botReplies' && segment.groupRelay)
  const hasToolSummary = segments.some(segment => segment.kind === 'activity'
    && segment.items.some(item => item.kind === 'tool'))
  const harnessFailed = end?.reason === 'failed' && (backend ?? 'harness') === 'harness'
  const label = harnessFailed ? zhCN.chat.turnFailed
    : end?.reason === 'stopped' ? zhCN.chatProcess.stopped
    : end?.reason === 'failed' ? zhCN.chat.failed : zhCN.chat.completed
  // The failure detail is the evidence users report upstream, so it must be
  // long-press selectable/copyable like message prose, not plain Text (#985).
  const rawEndDetail = end?.reason !== 'completed' ? end?.detail : undefined
  const endDetail = rawEndDetail !== undefined && rawEndDetail.trim().length > 0 ? rawEndDetail : undefined
  const endLabel = harnessFailed ? <Text style={{ color: colors.danger }}>{label}</Text> : label
  const endSuffix = endDetail ? ` · ${endDetail}` : ''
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
      {endDetail ? (
        <SelectableText selectionText={label + endSuffix} style={styles.turnProcessLabel}>{endLabel}{endSuffix}</SelectableText>
      ) : (
        <Text style={styles.turnProcessLabel}>{endLabel}</Text>
      )}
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
            afterActivity={isInlineActivity(segments[index - 1])}
            beforeActivity={isInlineActivity(segments[index + 1])}
            showActions={showActions}
            processItems={items}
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
          responseImages={responseImages}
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
      {showImages && <ReplyImages item={item} />}
      <View style={styles.assistantProseWrap}>
        <TextSelectionScopeProvider
          rawText={item.text}
          group={processItems ?? item}
          getParts={processItems && (() => turnSelectionParts(processItems, item.id))}
          getPlainText={markdownPlainText}
        >
          <NativeMarkdown
            text=""
            preparsedNodes={nodes}
            suppressReferencedFiles={!isLast}
            referencedFilesOverride={isLast ? referencedFiles : undefined}
            searchHighlight={searchHighlight}
          />
        </TextSelectionScopeProvider>
      </View>
      {isLast && artifacts.map(ui => (
        <IntelligentUiCard key={ui.hostId + ':' + ui.sessionId + ':' + ui.uiId} artifact={ui} />
      ))}
      {isLast && editedFiles.length > 0 && onFilePress ? <PresentedFileGroup files={editedFiles} onFilePress={onFilePress} /> : null}
      {isLast && matchedTurnDiff !== undefined && matchedTurnDiff.totalFiles > 0 && resolvedOpenTurnDiff !== undefined && (
        <TurnDiffChip summary={matchedTurnDiff} onPress={() => resolvedOpenTurnDiff(matchedTurnDiff.turnId)} />
      )}
      {isLast && showActions && !item.streaming && <MessageActions item={actionsItem} actionText={processItems && turnResponseText(processItems)} />}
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

function renderToolSemanticIcon(archetype: ToolSemanticArchetype, color: string, size = 14): ReactNode {
  switch (archetype) {
    case 'fileRead': return <FileText size={size} color={color} strokeWidth={1.85} />
    case 'imageRead': return <ImageIcon size={size} color={color} strokeWidth={1.85} />
    case 'contentSearch': return <Search size={size} color={color} strokeWidth={1.85} />
    case 'fileFind': return <FolderSearch size={size} color={color} strokeWidth={1.85} />
    case 'terminal': return <Terminal size={size} color={color} strokeWidth={1.85} />
    case 'codeRun': return <Code2 size={size} color={color} strokeWidth={1.85} />
    case 'codeEdit': return <FileDiff size={size} color={color} strokeWidth={1.85} />
    case 'fileWrite': return <FilePlus2 size={size} color={color} strokeWidth={1.85} />
    case 'subagent': return <Bot size={size} color={color} strokeWidth={1.85} />
    case 'plan': return <ListChecks size={size} color={color} strokeWidth={1.85} />
    case 'web': return <Globe size={size} color={color} strokeWidth={1.85} />
    case 'question': return <HelpCircle size={size} color={color} strokeWidth={1.85} />
    default: return <Wrench size={size} color={color} strokeWidth={1.85} />
  }
}

/**
 * Personalized semantic content layout tailored to each tool archetype:
 * - Terminal/code: plain description or a monospace `$ command` fallback
 * - Search/find: lightweight monospace query + muted scope
 * - File read: focal basename + muted parent path + unboxed `L1–120` range
 * - Code edit/write: focal basename + muted path + `+N -M` tabular diff stats
 * - Subagent: muted role + delegated objective
 * - Plan: active step + mini inline progress bar + unboxed `done/total` counter
 * - Web/generic: semantic action + target
 */
function ToolSemanticInlineContent({
  semantic,
  emphasized,
  styles,
}: {
  semantic: ToolSemanticView
  emphasized: boolean
  styles: ReturnType<typeof createStyles>
}) {
  if (semantic.archetype === 'terminal' || semantic.archetype === 'codeRun') {
    if (semantic.primaryMonospace && semantic.primaryTarget !== undefined) {
      return (
        <View style={styles.toolCommandWrap}>
          <Text style={styles.toolCommandPrompt}>$</Text>
          <Text style={styles.toolCommandText} numberOfLines={1} ellipsizeMode="middle">{semantic.primaryTarget}</Text>
        </View>
      )
    }
    return (
      <Text style={[styles.toolSemanticPrimary, !emphasized && styles.toolSemanticPrimarySettled]} numberOfLines={1}>
        {semantic.primaryTarget ?? semantic.actionLabel}
      </Text>
    )
  }

  if (semantic.archetype === 'contentSearch' || semantic.archetype === 'fileFind') {
    return (
      <View style={styles.toolSemanticRow}>
        {semantic.primaryTarget !== undefined ? (
          <Text style={styles.toolQueryInline} numberOfLines={1}>{semantic.primaryTarget}</Text>
        ) : (
          <Text style={[styles.toolSemanticPrimary, !emphasized && styles.toolSemanticPrimarySettled]} numberOfLines={1}>
            {semantic.actionLabel}
          </Text>
        )}
        {semantic.secondaryContext !== undefined && (
          <Text style={styles.toolSemanticSecondary} numberOfLines={1} ellipsizeMode="head">{semantic.secondaryContext}</Text>
        )}
      </View>
    )
  }

  if (semantic.archetype === 'fileRead' || semantic.archetype === 'imageRead') {
    return (
      <View style={styles.toolSemanticRow}>
        <Text style={[styles.toolSemanticPrimary, !emphasized && styles.toolSemanticPrimarySettled]} numberOfLines={1}>
          {semantic.primaryTarget ?? semantic.actionLabel}
        </Text>
        {semantic.secondaryContext !== undefined && (
          <Text style={styles.toolSemanticSecondary} numberOfLines={1} ellipsizeMode="head">{semantic.secondaryContext}</Text>
        )}
        {semantic.metaBadge !== undefined && (
          <Text style={styles.toolMetaInline}>{semantic.metaBadge}</Text>
        )}
      </View>
    )
  }

  if (semantic.archetype === 'codeEdit' || semantic.archetype === 'fileWrite') {
    const diff = semantic.diffStats
    return (
      <View style={styles.toolSemanticRow}>
        <Text style={[styles.toolSemanticPrimary, !emphasized && styles.toolSemanticPrimarySettled]} numberOfLines={1}>
          {semantic.primaryTarget ?? semantic.actionLabel}
        </Text>
        {semantic.secondaryContext !== undefined && (
          <Text style={styles.toolSemanticSecondary} numberOfLines={1} ellipsizeMode="head">{semantic.secondaryContext}</Text>
        )}
        {diff !== undefined && (
          <View style={styles.toolDiffGroup}>
            {diff.added > 0 && <Text style={styles.toolDiffAdded}>+{diff.added}</Text>}
            {diff.removed > 0 && <Text style={styles.toolDiffRemoved}>-{diff.removed}</Text>}
          </View>
        )}
      </View>
    )
  }

  if (semantic.archetype === 'subagent') {
    return (
      <View style={styles.toolSemanticRow}>
        {semantic.metaBadge !== undefined && (
          <>
            <Text style={styles.toolRoleInline} numberOfLines={1}>{semantic.metaBadge}</Text>
            <Text style={styles.activitySeparator}>·</Text>
          </>
        )}
        <Text style={[styles.toolSemanticPrimary, !emphasized && styles.toolSemanticPrimarySettled]} numberOfLines={1}>
          {semantic.primaryTarget ?? semantic.actionLabel}
        </Text>
      </View>
    )
  }

  if (semantic.archetype === 'plan') {
    const progress = semantic.planProgress
    const ratio = progress !== undefined && progress.total > 0 ? Math.min(1, progress.done / progress.total) : undefined
    return (
      <View style={styles.toolSemanticRow}>
        <Text style={[styles.toolSemanticPrimary, !emphasized && styles.toolSemanticPrimarySettled]} numberOfLines={1}>
          {semantic.primaryTarget ?? semantic.actionLabel}
        </Text>
        {ratio !== undefined && (
          <View style={styles.toolPlanBarTrack}>
            <View style={[styles.toolPlanBarFill, { width: `${Math.round(ratio * 100)}%` }]} />
          </View>
        )}
        {semantic.metaBadge !== undefined && (
          <Text style={styles.toolMetaInline}>{semantic.metaBadge}</Text>
        )}
      </View>
    )
  }

  return (
    <View style={styles.toolSemanticRow}>
      <Text style={[styles.toolSemanticPrimary, !emphasized && styles.toolSemanticPrimarySettled]} numberOfLines={1}>
        {semantic.actionLabel}
      </Text>
      {semantic.primaryTarget !== undefined && (
        <Text style={styles.toolSemanticSecondary} numberOfLines={1}>{semantic.primaryTarget}</Text>
      )}
    </View>
  )
}

function InlineSelectionActions({
  text,
  isMarkdown = false,
  monospace = false,
}: {
  text: string
  isMarkdown?: boolean
  monospace?: boolean
}) {
  const { colors } = useTheme()
  const [copied, setCopied] = useState(false)
  const [sheetState, setSheetState] = useState<{ text: string; alternateText?: string }>()
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => () => {
    if (timeoutRef.current) clearTimeout(timeoutRef.current)
  }, [])

  if (text.trim().length === 0) return null

  const handleCopy = () => {
    const content = isMarkdown ? markdownPlainText(text) : text
    copyText(content)
      .then(() => {
        setCopied(true)
        AccessibilityInfo.announceForAccessibility(zhCN.messageActions.copied)
        if (timeoutRef.current) clearTimeout(timeoutRef.current)
        timeoutRef.current = setTimeout(() => {
          setCopied(false)
          timeoutRef.current = null
        }, 1800)
      })
      .catch(() => {})
  }

  const openSelect = () => {
    if (isMarkdown) {
      const plain = markdownPlainText(text)
      setSheetState({ text: plain, alternateText: plain !== text ? text : undefined })
    } else {
      setSheetState({ text })
    }
  }

  const hitSlop = Platform.OS === 'ios' ? 0 : { top: 6, bottom: 6, left: 3, right: 3 }

  return (
    <>
      <View style={inlineSelectionActionStyles.row}>
        {Platform.OS !== 'android' && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={zhCN.messageActions.selectText}
            hitSlop={hitSlop}
            onPress={openSelect}
            style={({ pressed }) => [
              inlineSelectionActionStyles.button,
              pressed && { opacity: colors.outlineWidth > 0 ? 0.92 : 0.65 },
            ]}
          >
            <TextSelect size={13} color={colors.muted} />
          </Pressable>
        )}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={copied ? zhCN.messageActions.copied : zhCN.messageActions.copy}
          hitSlop={hitSlop}
          onPress={handleCopy}
          style={({ pressed }) => [
            inlineSelectionActionStyles.button,
            pressed && { opacity: colors.outlineWidth > 0 ? 0.92 : 0.65 },
          ]}
        >
          {copied ? <IconCheckOutline size={13} color={colors.muted} /> : <IconCopyOutline size={13} color={colors.muted} />}
        </Pressable>
      </View>
      {sheetState !== undefined && (
        <TextSelectionSheet
          text={sheetState.text}
          alternateText={sheetState.alternateText}
          modeLabels={sheetState.alternateText !== undefined
            ? { primary: zhCN.tools.selectionModePlain, alternate: zhCN.tools.selectionModeSource }
            : undefined}
          monospace={monospace}
          onClosed={() => setSheetState(undefined)}
        />
      )}
    </>
  )
}

const inlineSelectionActionStyles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: Platform.OS === 'ios' ? 4 : 6,
    marginTop: 2,
  },
  button: {
    width: Platform.OS === 'ios' ? 34 : 26,
    height: Platform.OS === 'ios' ? 32 : 26,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 6,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  headerLabel: {
    flexShrink: 1,
  },
})

const COLLAPSED_TOOL_IMAGE_LIMIT = 4

function sameItemReferences(a: readonly ChatItem[], b: readonly ChatItem[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false
  }
  return true
}

function sameOptionalReferenceSet(
  a: ReadonlySet<string | undefined> | undefined,
  b: ReadonlySet<string | undefined> | undefined,
): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined || a.size !== b.size) return false
  for (const value of a) {
    if (!b.has(value)) return false
  }
  return true
}

function collapsedToolImagePreviews(
  items: readonly ChatItem[],
  responseImages: ReadonlySet<string | undefined> | undefined,
  limit: number,
): { rows: { key: string; images: ChatImage[] }[]; hidden: number } {
  const rows: { key: string; images: ChatImage[] }[] = []
  let total = 0
  let remaining = limit
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!
    if (item.kind !== 'tool' || !item.images?.length || isCodexImageView(item)) continue
    const images = item.images.filter(image => !responseImages?.has(image.attachmentId ?? image.uri))
    total += images.length
    if (images.length === 0 || remaining <= 0) continue
    const start = Math.max(0, images.length - remaining)
    rows.push({ key: item.id, images: images.slice(start) })
    remaining -= images.length - start
  }
  return { rows: rows.reverse(), hidden: Math.max(0, total - Math.min(total, limit)) }
}

export const ChatActivityGroup = memo(function ChatActivityGroup({ items, responseImages, closed, dense = false, busyAction, onApproval, onQuestion }: {
  responseImages?: ReadonlySet<string | undefined>
  items: ChatItem[]
  closed: boolean
  dense?: boolean
  busyAction?: string
  onApproval: (itemId: string, outcome: 'allowed-once' | 'rejected', sessionId: string) => Promise<void>
  onQuestion: (itemId: string, selected: Record<string, string[]>, custom?: Record<string, string>) => Promise<void>
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const reduceMotion = useReduceMotion()
  const [open, setOpen] = useState(false)
  const waiting = useMemo(
    () => items.filter(item => (item.kind === 'approval' || item.kind === 'question') && item.outcome === undefined),
    [items],
  )
  const pending = waiting.length > 0
  const waitingIds = new Set(waiting.map(item => item.id))
  const scrollItems = pending ? items.filter(item => !waitingIds.has(item.id)) : items
  const expanded = pending || open
  const collapsedImages = useMemo(
    () => (expanded
      ? { rows: [], hidden: 0 }
      : collapsedToolImagePreviews(items, responseImages, COLLAPSED_TOOL_IMAGE_LIMIT)),
    [expanded, items, responseImages],
  )
  const tools = useMemo(() => items.filter((item): item is ToolActivity => item.kind === 'tool'), [items])
  const latestTool = tools.at(-1)
  const activeTool = closed ? undefined : tools.findLast(item => item.state === 'running')
  const runningReasoning = closed ? undefined : items.findLast(item => item.kind === 'message' && item.streamingPhase === 'reasoning')
  const running = activeTool !== undefined || runningReasoning !== undefined
  const progress = useMemo(() => computeToolGroupProgress(tools, closed), [tools, closed])
  const groupState: ToolLifecycleState = pending
    ? 'pending'
    : running
      ? 'running'
      : progress.failed > 0
        ? 'failed'
        : 'finished'
  const counts = new Map<ProcessActivity, number>()
  for (const tool of tools) counts.set(toolActivity(tool), (counts.get(toolActivity(tool)) ?? 0) + 1)
  const labels = zhCN.chatProcess.processActivity
  const completedSummary = tools.length > 0 && !running && !pending && closed
  // Retain only the last successful step in this open group, never a running
  // status after the tool has stopped or a preview behind an approval.
  const retainedLabel = !closed && !expanded && !activeTool && latestTool?.state === 'finished' && !progress.failed
    ? labels[toolActivity(latestTool)].done
    : undefined
  const label = retainedLabel ?? (pending
    ? labels.questions.running
    : running
      ? labels[activeTool === undefined ? 'thinking' : toolActivity(activeTool)].running
      : completedSummary
        ? progress.failed > 0
          ? progress.completed > 0
            ? zhCN.chatProcess.completedRatio(progress.completed, progress.total)
            : zhCN.chatProcess.toolCallCount(tools.length)
          : `${zhCN.chat.completed} · ${zhCN.chatProcess.toolCallCount(tools.length)}`
        : processSummary(counts))
  const focusTool = activeTool ?? latestTool
  const focusSemantic = useMemo(
    () => (focusTool !== undefined ? extractToolSemanticView(focusTool) : undefined),
    [focusTool],
  )
  const commandPreview = focusSemantic?.archetype === 'terminal' || focusSemantic?.archetype === 'codeRun'
  const detail = focusTool !== undefined ? (commandPreview ? focusSemantic.primaryTarget : processDetail(focusTool))
    : runningReasoning && runningReasoning.kind === 'message' ? compactActivityText(runningReasoning.reasoning)?.slice(-160) : undefined
  // Without a target or metadata the inline tool falls back to its action label.
  const repeatsLabel = focusSemantic?.actionLabel === label
    && !focusSemantic.primaryTarget && !focusSemantic.secondaryContext
    && !focusSemantic.metaBadge && !focusSemantic.diffStats && !focusSemantic.planProgress
  const showPreview = !expanded && !closed && !repeatsLabel && (
    activeTool !== undefined || retainedLabel !== undefined
    || (focusTool === undefined && runningReasoning !== undefined && detail !== undefined)
  )
  const showStepCounter = (running || retainedLabel !== undefined) && progress.total > 1
  const stepCounter = showStepCounter ? `${progress.completed}/${progress.total}` : undefined
  const failedCount = !running && !pending && progress.failed > 0 ? zhCN.chatProcess.failedCount(progress.failed) : undefined

  return (
    <ToolLifecycleEntrance
      state={groupState}
      reduceMotion={reduceMotion}
      style={[styles.activityGroup, pending && styles.activityGroupPending]}
    >
      <ToolInteractivePressable
        accessibilityRole="button"
        accessibilityLabel={[label, showPreview && detail, stepCounter, failedCount].filter(Boolean).join(' · ')}
        accessibilityState={{ expanded, disabled: pending }}
        disabled={pending}
        reduceMotion={reduceMotion}
        onPress={() => {
          triggerSelectionHaptic()
          setOpen(value => !value)
        }}
        style={[
          styles.processHeader,
          dense && styles.processHeaderCompact,
          groupState === 'pending' && styles.processHeaderPending,
        ]}
        pressedStyle={styles.processHeaderPressed}
      >
        {(groupState === 'pending' || groupState === 'failed') && (
          <ToolLeadingGlyph state={groupState} colors={colors} reduceMotion={reduceMotion} size={16} settledIcon={null} />
        )}
        <View
          accessibilityLiveRegion={showPreview ? 'polite' : undefined}
          style={showPreview ? styles.processHeaderCopy : styles.processLabelWrap}
        >
          <View style={showPreview ? styles.processLabelCapped : undefined}>
            <ToolActivityLabel
              active={groupState === 'running'}
              reduceMotion={reduceMotion || colors.outlineWidth > 0}
              style={[
                styles.processLabel,
                (groupState === 'running' || retainedLabel !== undefined) && styles.processLabelActive,
                groupState === 'pending' && styles.processLabelPending,
              ]}
            >
              {label}
            </ToolActivityLabel>
          </View>
          {showPreview && <Text style={styles.activitySeparator}>·</Text>}
          {showPreview && (
            <View style={styles.processDetailSlot}>
              {focusSemantic !== undefined ? (
                <ToolSemanticInlineContent semantic={focusSemantic} emphasized styles={styles} />
              ) : (
                <Text style={[styles.processDetailText, running && styles.processDetailTextActive]} numberOfLines={1}>
                  {detail ?? labels.thinking.running}
                </Text>
              )}
            </View>
          )}
        </View>
        {stepCounter && <Text style={styles.processCountText}>{stepCounter}</Text>}
        {failedCount && (
          <View style={styles.processCountPillFailed}>
            <Text style={[styles.processCountText, styles.processCountTextFailed]}>{failedCount}</Text>
          </View>
        )}
        {!pending && <ToolDisclosureChevron expanded={expanded} reduceMotion={reduceMotion} color={colors.outlineWidth > 0 ? colors.ink : colors.muted} />}
      </ToolInteractivePressable>
      {!expanded && collapsedImages.rows.map(row => <ChatImages key={row.key} images={row.images} tool />)}
      {!expanded && collapsedImages.hidden > 0 && (
        <Text style={[styles.pickerHint, { marginLeft: 48 }]}>+{collapsedImages.hidden}</Text>
      )}
      <ToolDisclosureBody expanded={expanded} reduceMotion={reduceMotion} style={pending && styles.processScrollPending}>
        {scrollItems.length > 0 && (
          <View style={styles.processTimeline}>
            {scrollItems.map(item => item.kind === 'message' && item.role === 'assistant' && !hasVisibleMessageText(item.text) && !item.images?.length
              ? <ReasoningDisclosure key={item.id} item={item} compact />
              : <ChatItemView key={item.id} item={item} compact={item.kind === 'tool'} busyAction={busyAction} onApproval={onApproval} onQuestion={onQuestion} />)}
          </View>
        )}
        {waiting.map(item => <ChatItemView key={item.id} item={item} compact={false} busyAction={busyAction} onApproval={onApproval} onQuestion={onQuestion} />)}
      </ToolDisclosureBody>
    </ToolLifecycleEntrance>
  )
}, (prev, next) => {
  if (prev.closed !== next.closed || prev.dense !== next.dense || prev.busyAction !== next.busyAction) return false
  if (prev.onApproval !== next.onApproval || prev.onQuestion !== next.onQuestion) return false
  if (!sameItemReferences(prev.items, next.items)) return false
  return sameOptionalReferenceSet(prev.responseImages, next.responseImages)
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
        key={item.id}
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
function HeartbeatMessage({ text, body, palette, searchHighlight }: { text: string; body: string; palette?: ThemeColors; searchHighlight?: SearchHighlightState }) {
  const [expanded, setExpanded] = useState(false)
  const { colors } = useTheme()
  const activeColors = palette ?? colors
  const styles = useThemedStyles(createStyles)
  return <View>
    <NativeMarkdown text={body} colors={palette} searchHighlight={searchHighlight} />
    <Pressable accessibilityRole="button" accessibilityState={{ expanded }}
      onPress={() => setExpanded(value => !value)} style={styles.reasoningHeader}>
      <Code2 size={16} color={activeColors.muted} />
      <Text style={[styles.reasoningLabel, { color: activeColors.muted }]}>{expanded ? zhCN.chat.heartbeatCollapse : zhCN.chat.heartbeatExpand}</Text>
      {expanded ? <ChevronUp size={17} color={activeColors.muted} /> : <ChevronDown size={17} color={activeColors.muted} />}
    </Pressable>
    {expanded && <SelectableText selectionText={text} monospace selectionColor={activeColors.outlineWidth > 0 ? activeColors.selectionBg : undefined} style={[styles.toolDetailCode, palette !== undefined && { color: activeColors.ink, backgroundColor: activeColors.toolSurface ?? activeColors.surfaceStrong }]}>{text}</SelectableText>}
  </View>
}

/**
 * In-place free text selection on assistant prose (Figure 2 / IMG_1488).
 * Allows the user to freely select any snippet using native handles.
 * When text is selected, floating callout menu [询问智能体] [拷贝] appears
 * right above the selection.
 */
function AssistantMessageCallout({ item, processItems, searchHighlight, beforeActivity }: { item: ChatMessage; beforeActivity?: boolean; processItems?: ChatItem[]; searchHighlight?: SearchHighlightState }) {
  const styles = useThemedStyles(createStyles)
  const body = heartbeatMessageBody(item.text, 'assistant')
  return (
    <View style={styles.assistantProseWrap}>
      <TextSelectionScopeProvider
        rawText={body ?? item.text}
        group={processItems ?? item}
        getParts={processItems && (() => turnSelectionParts(processItems, item.id))}
        getPlainText={markdownPlainText}
      >
        {body === undefined
          ? <NativeMarkdown text={item.text} searchHighlight={searchHighlight} trimLastParagraph={beforeActivity} />
          : <HeartbeatMessage text={item.text} body={body} searchHighlight={searchHighlight} />}
      </TextSelectionScopeProvider>
    </View>
  )
}

function HandoffContextCard({
  parsed,
  userBubble,
  isSolid,
  palette,
  hasTrailingBody,
}: {
  parsed: ParsedHandoffMessage
  userBubble: boolean
  isSolid: boolean
  palette: ReturnType<typeof useTheme>['colors']
  hasTrailingBody: boolean
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const [expanded, setExpanded] = useState(true)
  const { meta } = parsed
  const nestedContrastSurface = userBubble || isSolid
  const cardBg = nestedContrastSurface
    ? (palette.toolSurface ?? palette.surfaceStrong)
    : colors.surface
  const cardBorder = nestedContrastSurface
    ? palette.border
    : colors.outlineWidth > 0
      ? colors.separator
      : palette.surfaceStrong
  const chipBg = nestedContrastSurface
    ? palette.surfaceStrong
    : colors.surfaceStrong
  const chipText = palette.ink
  const bodyBg = nestedContrastSurface
    ? 'transparent'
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
            <SelectableText selectionText={parsed.contextBody} selectionColor={palette.outlineWidth > 0 ? palette.selectionBg : undefined} style={[styles.handoffCardBodyText, { color: palette.ink }]}>
              {parsed.contextBody}
            </SelectableText>
          </ScrollView>
        </View>
      )}
    </View>
  )
}

function PagedUserText({
  text,
  tint,
  palette,
  searchHighlight,
}: {
  text: string
  tint: string
  palette: ThemeColors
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
    <SelectableText selectionColor={palette.selectionBg} selectionText={slice} style={[styles.userMessageInlineText, { color: tint }]}>
      {renderPlainSearchRuns(slice, pageHighlight, `paged:${page}`, palette)}
    </SelectableText>
    <View style={styles.userTextPagination}>
      <IconButton dense label={zhCN.tools.previous} icon={ChevronLeft} tint={tint} disabled={page === 0} onPress={() => setSelectedPage(page - 1)} />
      <Text style={[styles.userTextPaginationLabel, { color: tint }]}>{page + 1} / {count}</Text>
      <IconButton dense label={zhCN.tools.next} icon={ChevronRight} tint={tint} disabled={page + 1 === count} onPress={() => setSelectedPage(page + 1)} />
    </View>
  </View>
}

function MessageBubble({ item, compact, afterActivity, beforeActivity, showActions = true, processItems, turnUsage, artifacts, editedFiles, onFilePress, onSendPrompt, userBubble, searchHighlight }: {
  item: ChatMessage
  compact: boolean
  afterActivity?: boolean
  beforeActivity?: boolean
  showActions?: boolean
  processItems?: ChatItem[]
  turnUsage?: ChatMessage['usage']
  userBubble?: boolean
  artifacts?: UiArtifact[]
  editedFiles?: PresentedFileItem[]
  onFilePress?: (path: string) => void
  onSendPrompt?: (text: string) => Promise<boolean>
  searchHighlight?: SearchHighlightState
}) {
  const { colors, appearance, highContrast } = useTheme()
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
    const endsWithProse = beforeActivity && showText && !showActions && !hasArtifacts && !editedFiles?.length && !showStreaming
    const actionText = showActions && processItems ? turnResponseText(processItems) : undefined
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
      <View style={[
        styles.assistantBlock,
        afterActivity && showText && !showImages && styles.proseAfterActivity,
        endsWithProse && styles.proseBeforeActivity,
      ]}>
        {showReasoning && <ReasoningDisclosure item={item} />}
        {showImages && <ReplyImages item={item} />}
        {showText && (
          <AssistantMessageCallout item={item} beforeActivity={endsWithProse} processItems={processItems} searchHighlight={searchHighlight} />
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
        {showActions && !item.streaming && (showText || hasArtifacts || !!actionText) && <MessageActions item={actionsItem} actionText={actionText} />}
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
    const userPalettes = getUserBubblePalettes(colors, highContrast)
    const activePalette = userBubble ? userPalettes.bubble : isSolid ? userPalettes.solid : userPalettes.soft
    const pagedBody = displayBody.length > USER_MESSAGE_INLINE_LIMIT
      ? <PagedUserText key={item.id} text={displayBody} tint={activePalette.ink} palette={activePalette} searchHighlight={searchHighlight} />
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
              palette={activePalette}
              hasTrailingBody={hasTrailingInstruction}
            />
          )}
          {heartbeatBody !== undefined ? <HeartbeatMessage text={item.text} body={heartbeatBody} palette={activePalette} searchHighlight={searchHighlight} /> : quotes.length > 0 ? (
            <TextSelectionScopeProvider rawText={displayBody} style={styles.userMessageInlineWrap}>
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
                  <SelectableText selectionColor={activePalette.selectionBg} selectionText={displayBody} style={[styles.userMessageInlineText, userBubble && { color: colors.onInverse }, isSolid && { color: solidText }]}>
                    {renderPlainSearchRuns(displayBody, searchHighlight, `uquotes:${item.id}`, activePalette)}
                  </SelectableText>
                )
              )}
            </TextSelectionScopeProvider>
          ) : (
            hasVisibleMessageText(displayBody) && (
              <TextSelectionScopeProvider rawText={displayBody} getPlainText={markdownPlainText} style={styles.userMarkdownWrap}>
                {pagedBody ?? <NativeMarkdown text={displayBody} colors={activePalette} searchHighlight={searchHighlight} />}
              </TextSelectionScopeProvider>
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

function ReasoningDisclosure({ item, compact = false }: { item: ChatMessage; compact?: boolean }) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const reduceMotion = useReduceMotion()
  const [expanded, setExpanded] = useState(false)
  const active = item.streamingPhase === 'reasoning'
  const label = active ? zhCN.chat.reasoningActive : zhCN.chat.reasoning
  const preview = compactActivityText(item.reasoning) ?? ''
  const actionLabel = expanded ? zhCN.chat.reasoningCollapse : zhCN.chat.reasoningExpand
  const reasoningText = item.reasoning ?? ''
  return (
    <View style={styles.activityGroup}>
      <ToolInteractivePressable
        accessibilityRole="button"
        accessibilityLabel={`${actionLabel}。${preview}`}
        accessibilityState={{ expanded }}
        reduceMotion={reduceMotion}
        onPress={() => {
          triggerSelectionHaptic()
          setExpanded(value => !value)
        }}
        style={[styles.processHeader, compact && styles.processStepHeader]}
        pressedStyle={styles.processHeaderPressed}
      >
        <ToolActivityLabel
          active={active}
          reduceMotion={reduceMotion || colors.outlineWidth > 0}
          style={[styles.processLabel, active && styles.processLabelActive]}
        >
          {label}
        </ToolActivityLabel>
        {!expanded && preview.length > 0 && <Text style={styles.activitySeparator}>·</Text>}
        {!expanded && preview.length > 0 && <Text style={styles.reasoningPreview} numberOfLines={1}>{preview}</Text>}
        <ToolDisclosureChevron expanded={expanded} reduceMotion={reduceMotion} color={colors.outlineWidth > 0 ? colors.ink : colors.muted} />
      </ToolInteractivePressable>
      <ToolDisclosureBody expanded={expanded} reduceMotion={reduceMotion} style={styles.processTimeline}>
        <TextSelectionScopeProvider rawText={reasoningText} getPlainText={markdownPlainText}>
          <NativeMarkdown text={reasoningText} compact />
        </TextSelectionScopeProvider>
        <InlineSelectionActions text={reasoningText} isMarkdown />
      </ToolDisclosureBody>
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
  const reduceMotion = useReduceMotion()
  const parentAskAgent = useContext(TextSelectionAskAgentContext)
  const [sheetOpen, setSheetOpen] = useState(false)
  useEffect(() => {
    if (Platform.OS !== 'android' || !sheetOpen) return
    const sub = DeviceEventEmitter.addListener('onProcessText', () => {
      setSheetOpen(false)
    })
    return () => sub.remove()
  }, [sheetOpen])
  const wrappedAskAgent = useMemo(
    () => (parentAskAgent === undefined
      ? undefined
      : (selectedText: string) => {
        setSheetOpen(false)
        parentAskAgent(selectedText)
      }),
    [parentAskAgent],
  )
  const running = item.state === 'running'
  const failed = item.state === 'failed'
  const stateText = running ? zhCN.status.running : failed ? zhCN.chat.failed : zhCN.chat.completed
  const semantic = useMemo(() => extractToolSemanticView(item), [item])
  const name = (semantic.archetype === 'terminal' || semantic.archetype === 'codeRun')
    ? semantic.primaryTarget ?? semantic.actionLabel : semantic.actionLabel
  const hasDetail = (item.callDetail !== undefined || item.resultDetail !== undefined || item.remoteDetail !== undefined)
  const settledIcon = item.toolName === 'todo_write' || (item.toolKey ?? '').endsWith('todo_write')
    ? <IconChecklistOutline size={16} color={colors.muted} />
    : renderToolSemanticIcon(semantic.archetype, colors.muted, 16)
  const sheetTitle = semantic.primaryTarget ?? semantic.actionLabel
  const sheetSubtitle = [
    semantic.primaryTarget !== undefined ? semantic.actionLabel : undefined,
    semantic.secondaryContext,
    semantic.metaBadge,
  ].filter((part): part is string => part !== undefined && part.length > 0).join(' · ')

  return (
    <ToolLifecycleEntrance
      state={item.state}
      reduceMotion={reduceMotion}
      style={[
        styles.toolCard,
        failed && styles.toolCardFailed,
      ]}
    >
      <ToolInteractivePressable
        accessibilityRole={hasDetail ? 'button' : undefined}
        accessibilityLabel={failed
          ? hasDetail ? `${zhCN.chat.toolExpand(name)} · ${stateText}` : stateText
          : hasDetail ? zhCN.chat.toolExpand(name) : undefined}
        disabled={!hasDetail}
        reduceMotion={reduceMotion}
        onPress={() => {
          triggerSelectionHaptic()
          void loadDetail()
          setSheetOpen(true)
        }}
        style={[styles.processHeader, compact && styles.processStepHeader]}
        pressedStyle={hasDetail ? styles.processHeaderPressed : undefined}
      >
        <View style={styles.toolGlyphSlot}>
          <ToolLeadingGlyph
            state={item.state}
            archetype={semantic.archetype}
            colors={colors}
            reduceMotion={reduceMotion}
            size={16}
            settledIcon={settledIcon}
          />
        </View>
        <View style={styles.toolCopy}>
          <ToolSemanticInlineContent semantic={semantic} emphasized={running} styles={styles} />
        </View>
        <View style={styles.toolStateGroup}>
          {hasDetail ? (
            <ChevronRight size={15} color={colors.subtle} strokeWidth={1.9} />
          ) : (
            <View style={styles.toolTrailingSpacer} />
          )}
        </View>
      </ToolInteractivePressable>
      {item.images !== undefined && item.images.length > 0 && <ChatImages images={item.images} tool />}
      {hasDetail && (
        <SheetModal
          visible={sheetOpen}
          onClose={() => setSheetOpen(false)}
          presentation="adaptive"
          showHandle
        >
          <View
            style={styles.toolSheetHeader}
            onStartShouldSetResponderCapture={Platform.OS === 'android'
              ? () => {
                clearActiveAndroidSelectionScope()
                return false
              }
              : undefined}
          >
            <View style={styles.toolSheetHeaderCopy}>
              <ToolLeadingGlyph
                state={item.state}
                archetype={semantic.archetype}
                colors={colors}
                reduceMotion={reduceMotion}
                size={16}
                settledIcon={settledIcon}
              />
              <View style={styles.toolSheetTitleWrap}>
                <Text style={styles.toolSheetTitle} numberOfLines={2}>{sheetTitle}</Text>
                {sheetSubtitle.length > 0 && (
                  <Text style={styles.toolSheetSubtitle} numberOfLines={2}>{sheetSubtitle}</Text>
                )}
              </View>
            </View>
            {failed && (
              <View style={styles.toolFailedPill}>
                <Text style={styles.toolFailed}>{stateText}</Text>
              </View>
            )}
            <IconButton label={zhCN.common.close} icon={X} dense onPress={() => setSheetOpen(false)} />
          </View>
          <ScrollView
            style={styles.toolSheetScroll}
            contentContainerStyle={styles.toolSheetContent}
            keyboardShouldPersistTaps="handled"
            onStartShouldSetResponderCapture={Platform.OS === 'android'
              ? () => {
                clearActiveAndroidSelectionScope()
                return false
              }
              : undefined}
          >
            <TextSelectionAskAgentContext.Provider value={wrappedAskAgent}>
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
            </TextSelectionAskAgentContext.Provider>
          </ScrollView>
        </SheetModal>
      )}
    </ToolLifecycleEntrance>
  )
}

function ReplyImages({ item }: { item: ChatMessage }) {
  const cwd = useAppStore(state => state.selectedSession?.sessionId === item.sessionId ? state.selectedSession.cwd : undefined)
  const images = useMemo(() => {
    const all = item.images ?? []
    if (!item.sessionId.startsWith('codex:') || !item.text.includes('![')) return all
    // Keep the author's inline placement when a generated file is also embedded.
    const embedded = new Set<string>()
    const nodes = [...parseMarkdownBlocks(item.text)]
    while (nodes.length) {
      const node = nodes.pop()!
      nodes.push(...node.children)
      if (node.token.type !== 'inline') continue
      for (const child of node.token.children ?? []) {
        if (child.type !== 'image') continue
        const key = workspaceImageKey(child.attrGet('src') ?? '', cwd)
        if (key) embedded.add(key)
      }
    }
    return all.filter(image => {
      if (image.attachmentId || !image.uri) return true
      const key = workspaceImageKey(image.uri, cwd)
      return !key || !embedded.has(key)
    })
  }, [item.images, item.sessionId, item.text, cwd])
  return images.length ? <ChatImages images={images} /> : null
}

export function ChatImages({ images, alignEnd = false, tool = false }: { images: ChatImage[]; alignEnd?: boolean; tool?: boolean }) {
  const styles = useThemedStyles(createStyles)
  return (
    <View style={[styles.messageImages, alignEnd && styles.messageImagesUser, tool && styles.toolImages]}>
      {images.map((image, index) => <ChatImageView key={`${image.attachmentId ?? image.name ?? 'image'}:${index}`} image={image} />)}
    </View>
  )
}

function renderToolDetailTokens(tokens: readonly SyntaxToken[], palette: SyntaxPalette): ReactNode[] {
  const out: ReactNode[] = []
  let plainBuffer = ''
  const flushPlain = () => {
    if (plainBuffer.length > 0) {
      out.push(plainBuffer)
      plainBuffer = ''
    }
  }
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (token.kind === 'plain' || token.text.trim().length === 0 || palette[token.kind] === palette.plain) {
      plainBuffer += token.text
      continue
    }
    flushPlain()
    out.push(<Text key={index} style={{ color: palette[token.kind] }}>{token.text}</Text>)
  }
  flushPlain()
  return out
}

function ToolDetailView({ label, detail }: { label: string; detail: ToolDisplayDetail }) {
  const { colors, scheme, paletteId, appearance, highContrast } = useTheme()
  const styles = useThemedStyles(createStyles)
  const useDarkCode = appearance.codeTheme === 'dark' || (appearance.codeTheme === 'auto' && scheme === 'dark')
  const codeScheme = useDarkCode ? 'dark' : 'light'
  const palette = syntaxPaletteForTheme(colors, codeScheme, codeScheme === scheme ? undefined : paletteId, highContrast)
  const trimmed = detail.text.trimStart()
  const likelyJson = detail.format !== 'markdown' && (trimmed.startsWith('{') || trimmed.startsWith('['))
  const tokens = useMemo(
    () => (detail.format === 'markdown' ? [] : highlightCode(detail.text, likelyJson ? 'json' : undefined)),
    [detail.format, detail.text, likelyJson],
  )
  const splitByLine = Platform.OS === 'android' && detail.format !== 'markdown' && shouldSplitCodeBlockByLine(tokens, palette)
  const chunkedTokens = useMemo(
    () => (splitByLine ? partitionHighlightedCodeTokens(tokens) : null),
    [splitByLine, tokens],
  )
  return (
    <View style={styles.toolDetailBlock}>
      <View style={inlineSelectionActionStyles.headerRow}>
        <Text style={[styles.toolDetailLabel, inlineSelectionActionStyles.headerLabel]}>{label}</Text>
        <InlineSelectionActions
          text={detail.text}
          isMarkdown={detail.format === 'markdown'}
          monospace={detail.format !== 'markdown'}
        />
      </View>
      {detail.format === 'markdown'
        ? (
          <TextSelectionScopeProvider rawText={detail.text} getPlainText={markdownPlainText}>
            <NativeMarkdown text={detail.text} compact />
          </TextSelectionScopeProvider>
        )
        : chunkedTokens !== null ? (
          <View style={[styles.toolDetailCode, { backgroundColor: palette.background }]}>
            {chunkedTokens.map((chunk, chunkIdx) => (
              <Text
                key={chunkIdx}
                selectable
                selectionColor={palette.selectionBg}
                style={{
                  fontFamily: styles.toolDetailCode.fontFamily,
                  fontSize: styles.toolDetailCode.fontSize,
                  lineHeight: styles.toolDetailCode.lineHeight,
                  letterSpacing: styles.toolDetailCode.letterSpacing,
                  color: palette.plain,
                }}
              >
                {chunk.length === 0 ? ' ' : renderToolDetailTokens(chunk, palette)}
              </Text>
            ))}
          </View>
        ) : (
          <SelectableText
            selectionText={detail.text}
            monospace
            selectionColor={palette.selectionBg}
            style={[styles.toolDetailCode, { backgroundColor: palette.background, color: palette.plain }]}
          >
            {renderToolDetailTokens(tokens, palette)}
          </SelectableText>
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

export function ApprovalCard({ item, busy, onRespond, dock }: {
  dock?: { count: number; disabled: boolean; maxHeight: number }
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
  const details = (
    <>
      <View style={styles.permissionHeader}>
        <View style={styles.permissionIcon}><ShieldAlert size={18} color={colors.ink} strokeWidth={1.9} /></View>
        <View style={styles.permissionHeaderCopy}>
          <Text style={styles.permissionTitle}>{zhCN.chat.permissionTitle}{dock && dock.count > 1 ? ` (1/${dock.count})` : ''}</Text>
          <Text style={styles.permissionKind}>{zhCN.chat.hostOperation(item.toolName)}</Text>
        </View>
      </View>
      {item.reason !== undefined && item.reason.trim().length > 0 && (
        <View style={styles.permissionDetail}>
          <SelectableText selectionText={item.reason} selectionColor={colors.outlineWidth > 0 ? colors.selectionBg : undefined} style={styles.permissionText}>{item.reason}</SelectableText>
        </View>
      )}
      <Text style={styles.permissionScope}>{zhCN.chat.permissionScope}</Text>
    </>
  )
  return (
    <View style={[styles.permissionCard, dock && styles.dockedPermissionCard]} accessibilityRole="alert">
      {dock ? (
        <ScrollView style={{ maxHeight: dock.maxHeight }} contentContainerStyle={styles.approvalDetails} keyboardShouldPersistTaps="handled">
          {details}
        </ScrollView>
      ) : details}
      <View style={dock ? styles.dockedPermissionActions : styles.permissionActions}>
        <View style={dock && styles.dockedPermissionButton}>
          <Button label={zhCN.chat.allowOnce} variant="inverse" onPress={() => void onRespond(item.id, 'allowed-once', item.sessionId)} loading={isBusy} disabled={dock?.disabled} />
        </View>
        <View style={dock && styles.dockedPermissionButton}>
          <Button label={zhCN.chat.deny} variant="secondary" onPress={() => void onRespond(item.id, 'rejected', item.sessionId)} disabled={isBusy || dock?.disabled} />
        </View>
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

  const attend = () => {
    if (item.questionState === 'open' && item.callId === undefined) useAppStore.getState().holdQuestionTimeout(item.id)
  }
  return (
    <QuestionForm questions={item.questions} busy={isBusy} onAttend={attend}
      disabled={item.questionState === 'open' && remaining === 0}
      onAnswer={(selected, custom) => onRespond(item.id, selected, custom)}>
      <View style={styles.permissionHeader}>
        <View style={styles.permissionIcon}><HelpCircle size={18} color={colors.ink} strokeWidth={1.9} /></View>
        <View style={styles.permissionHeaderCopy}>
          <Text style={styles.permissionTitle}>{zhCN.chat.questionTitle}</Text>
          <Text style={styles.permissionKind}>{item.questionState === 'continued' ? zhCN.chat.questionContinued : remaining === undefined ? zhCN.chat.answerToContinue : zhCN.chat.questionRemaining(remaining)}</Text>
        </View>
      </View>
    </QuestionForm>
  )
}

export function QuestionForm({ questions, busy, disabled, onAttend, onAnswer, children, onClose }: {
  questions: QuestionActivity['questions']
  busy?: boolean
  disabled?: boolean
  onAttend?: () => void
  onAnswer: (selected: Record<string, string[]>, custom: Record<string, string>) => Promise<void>
  children?: ReactNode
  onClose?: () => void
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const [draft, setDraft] = useState<QuestionDraft>({ page: 0, selected: {}, custom: {} })
  const { page, selected, custom } = draft
  const setPage = (page: number) => setDraft({ ...draft, page })
  const submitting = useRef(false)
  const index = Math.min(page, questions.length - 1)
  const question = questions[index]
  if (!question) return null
  const last = index === questions.length - 1
  const locked = Boolean(busy || disabled)
  const answered = ({ id }: typeof question) => Boolean(selected[id]?.length || custom[id]?.trim())
  const ready = last ? questions.every(answered) : answered(question)
  const advance = async () => {
    if (locked || !ready || submitting.current) return
    if (!last) {
      setPage(index + 1)
      return
    }
    submitting.current = true
    try {
      await onAnswer(selected, custom)
    } finally {
      submitting.current = false
    }
  }
  const choose = (label: string) => {
    onAttend?.()
    triggerSelectionHaptic()
    setDraft(editAnswer(draft, questions, { label }))
  }

  return (
    <View style={styles.questionCard} accessibilityRole="alert">
      {children}
      <View key={question.id} style={styles.questionBlock}>
        <View style={{ flexDirection: 'row', alignItems: 'center' }}>
          <Text style={[styles.questionText, { flex: 1 }]}>{question.question}</Text>
          {onClose && <IconButton dense label={zhCN.common.close} icon={X} onPress={onClose} />}
        </View>
        {question.detail !== undefined && question.detail.trim().length > 0 && <SelectableText selectionText={question.detail} selectionColor={colors.outlineWidth > 0 ? colors.selectionBg : undefined} style={styles.questionDetail}>{question.detail}</SelectableText>}
        {(question.options ?? []).map(option => {
          const chosen = (selected[question.id] ?? []).includes(option.label)
          return (
            <Pressable
              key={option.label}
              accessibilityRole={question.multiSelect ? "checkbox" : "radio"}
              disabled={locked}
              accessibilityState={{ checked: chosen, disabled: locked }}
              onPress={() => choose(option.label)}
              style={[styles.optionRow, chosen && styles.optionChosen]}
            >
              <View style={[styles.optionDot, question.multiSelect && { borderRadius: 4 }, chosen && styles.optionDotChosen]}>{chosen && <Check size={11} color={colors.onPrimary ?? colors.white} strokeWidth={2.5} />}</View>
              <View style={{ flex: 1 }}>
                <Text style={styles.optionLabel}>{option.label}</Text>
                {option.description !== undefined && option.description.trim().length > 0 && (
                  <Text style={styles.optionDescription}>{option.description}</Text>
                )}
              </View>
            </Pressable>
          )
        })}
        <ThemedTextInput
          editable={!locked}
          onFocus={onAttend}
          submitBehavior="submit"
          returnKeyType={last ? 'send' : 'next'}
          onSubmitEditing={advance}
          style={styles.questionCustom}
          accessibilityLabel={zhCN.chat.questionCustomPlaceholder}
          placeholder={zhCN.chat.questionCustomPlaceholder}
          placeholderTextColor={colors.muted}
          value={custom[question.id] ?? ''}
          onChangeText={text => setDraft(current => current.page === index
            ? editAnswer(current, questions, { text }) : current)}
          multiline
        />
      </View>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        {questions.length > 1 && <>
          <IconButton dense label={zhCN.tools.previous} icon={ChevronLeft} disabled={index === 0 || locked} onPress={() => setPage(index - 1)} />
          <Text style={styles.optionLabel}>{index + 1} / {questions.length}</Text>
        </>}
        <View style={{ flex: 1 }}>
          <Button label={last ? zhCN.chat.submitAnswer : zhCN.tools.next} onPress={() => void advance()} loading={busy} disabled={locked || !ready} />
        </View>
      </View>
    </View>
  )
}

/** Compact DSH QueueDock mirror: queued prompts waiting for the next turn. */
export function QueueDock({ sessionId, items, onSteer, showSteer = true, disabled = false, collapsible = false }: {
  sessionId: string
  collapsible?: boolean
  items: { id?: string; rpcId?: string; preview: string }[]
  onSteer?: (id: string, rpcId?: string) => Promise<boolean>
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
    setPendingById(current => ({ ...current, [itemId]: action }))
    try {
      const applied = action === 'steer' && onSteer !== undefined
        ? await onSteer(itemId, rpcId)
        : await useAppStore.getState().updateQueueItem(itemId, action, rpcId)
      if (applied && useAppStore.getState().selectedSession?.sessionId === sessionId) {
        if (action === 'steer') triggerLightHaptic()
        else triggerSelectionHaptic()
      }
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

  const [expanded, setExpanded] = useState(false)
  const title = zhCN.chat.queueTitle(items.length)
  const SteerIcon = collapsible ? CornerDownRight : ArrowUp
  const steerLabel = collapsible ? zhCN.settings.steerAction : zhCN.chat.queueSteer
  const rows = () => items.map((item, index) => {
    const preview = item.preview.trim() || zhCN.chat.queuePending
    const itemId = item.id
    const pendingAction = itemId === undefined ? undefined : pendingById[itemId]
    const actionDisabled = disabled || itemId === undefined || pendingAction !== undefined
    return (
      <View key={itemId ?? `local:${index}`} style={styles.queueDockRow}>
        {collapsible ? (
          <Pressable
            accessibilityRole="button"
            style={{ flex: 1, minHeight: 44, justifyContent: 'center' }}
            onPress={() => Alert.alert(title, preview)}
          >
            <Text style={styles.queueDockPreview} numberOfLines={1}>{index + 1}   {preview}</Text>
          </Pressable>
        ) : <Text style={styles.queueDockText} numberOfLines={1}>{preview}</Text>}
        {showSteer && (onSteer === undefined || itemId !== undefined) && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={steerLabel}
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
              : <SteerIcon size={13} color={colors.ink} strokeWidth={2.4} />}
            <Text style={styles.queueDockSteerText}>{steerLabel}</Text>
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
  })

  if (collapsible) {
    const Chevron = expanded ? ChevronDown : ChevronUp
    return (
      <View>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => setExpanded(value => !value)}
          style={[styles.queueDockHeader, { minHeight: 36, paddingHorizontal: 8 }]}
        >
          <ListTree size={16} color={colors.muted} />
          <Text accessibilityLiveRegion="polite" numberOfLines={1} style={[styles.queueDockTitle, { flexShrink: 1 }]}>{title}</Text>
          <Text style={styles.queueDockText} numberOfLines={1}>{expanded ? '' : items[0]?.preview}</Text>
          <Chevron size={16} color={colors.muted} />
        </Pressable>
        {expanded && (
          <ScrollView keyboardShouldPersistTaps="handled" nestedScrollEnabled style={{ maxHeight: 132, paddingHorizontal: 8 }}>
            {rows()}
          </ScrollView>
        )}
      </View>
    )
  }
  return (
    <View style={styles.queueDock} accessibilityRole="summary" accessibilityLabel={title}>
      <View style={styles.queueDockHeader}>
        <ListTree size={14} color={colors.muted} />
        <Text style={styles.queueDockTitle}>{title}</Text>
      </View>
      {rows()}
    </View>
  )
}

export function ReplyStatusBanner({ label, stopping }: { label: string; stopping: boolean }) {
  const styles = useThemedStyles(createStyles)
  return (
    <View
      accessible
      accessibilityLabel={label}
      accessibilityLiveRegion="polite"
      style={styles.replyStatus}
    >
      <Text style={styles.replyStatusText}>{label}</Text>
      {!stopping && <ReplyStatusDots />}
    </View>
  )
}

export function WelcomeMessage({
  policyHint,
  variant = 'default',
  greeting,
}: {
  policyHint?: string
  variant?: 'default' | 'new-session'
  greeting?: string
} = {}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  if (variant === 'new-session') {
    const resolvedGreeting = greeting ?? (() => {
      const hour = new Date().getHours()
      if (hour >= 5 && hour < 12) return zhCN.chat.greetingMorning
      if (hour >= 12 && hour < 18) return zhCN.chat.greetingAfternoon
      return zhCN.chat.greetingEvening
    })()
    const cjk = isCjkLanguage()
    return (
      <View style={[styles.welcome, styles.welcomeNewSession]}>
        <Svg
          accessible={false}
          importantForAccessibility="no"
          width={52}
          height={(52 * FISH_LOGO_VIEWBOX.height) / FISH_LOGO_VIEWBOX.width}
          viewBox={`0 0 ${FISH_LOGO_VIEWBOX.width} ${FISH_LOGO_VIEWBOX.height}`}
        >
          <Path d={FISH_LOGO_PATH} fill={colors.ink} />
        </Svg>
        <Text
          accessibilityRole="header"
          style={[styles.welcomeGreeting, cjk && styles.welcomeGreetingCjk]}
        >
          {resolvedGreeting}
        </Text>
        <Text textBreakStrategy="balanced" style={styles.welcomePrompt}>
          {zhCN.chat.newSessionPrompt}
        </Text>
      </View>
    )
  }
  return (
    <View style={styles.welcome}>
      <Svg
        accessible={false}
        importantForAccessibility="no"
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
        <Text style={styles.welcomePolicyHint} numberOfLines={2}>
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
