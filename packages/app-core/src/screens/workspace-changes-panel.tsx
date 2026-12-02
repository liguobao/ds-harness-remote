import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  ActivityIndicator,
  Animated,
  Easing,
  FlatList,
  Keyboard,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native'
import * as Clipboard from 'expo-clipboard'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleCheck,
  Copy,
  FileDiff,
  GitBranch,
  MessageSquare,
  MessageSquarePlus,
  MoveHorizontal,
  Pencil,
  RefreshCw,
  Send,
  TextWrap,
  Trash2,
  X,
} from 'lucide-react-native'
import type {
  WorkspaceGitDiffResult,
  WorkspaceGitFileEntry,
  WorkspaceGitFileStatus,
  WorkspaceGitScope,
  WorkspaceGitStatusResult,
  WorkspaceGitTurnSummary,
  WorkspaceGitTurnsResult,
} from '@dsh-remote/protocol'
import {
  formatDiffLineAnchorLabel,
  formatDiffReference,
  formatDiffReviewPrompt,
  hunkQuoteRange,
  parseUnifiedDiff,
  resolveSelectedDiffAnchor,
  type DiffLineAnchor,
  type DiffReviewComment,
  type ParsedDiffHunk,
  type ParsedDiffLine,
} from '../lib/unified-diff'
import { strings as t } from '../locales/i18n'
import {
  fetchWorkspaceGitDiff,
  fetchWorkspaceGitStatus,
  fetchWorkspaceGitTurns,
} from '../services/workspace-git'
import { BlurHeaderFrame, Button, IconButton, TopBar } from '../ui/components'
import { triggerLightHaptic } from '../ui/haptics'
import { easingCurve, motionTokens } from '../ui/motion'
import { continuousRadius, elevationStyle, monoFontFamily, tabularNumsStyle } from '../ui/platform-style'
import { useResponsiveLayout } from '../ui/responsive'
import { floatingShadow, radius, spacing, type, type ThemeColors } from '../ui/theme'
import { useTheme } from '../ui/theme-context'
import { useReduceMotion } from '../ui/use-reduce-motion'
import { sessionToolsError } from './session-tools-error'

export interface WorkspaceChangesPanelProps {
  sessionId: string
  initialTurnId?: string
  turnsSupported?: boolean
  onClose: () => void
  onRegisterBackHandler?: (handler: (() => boolean) | undefined) => void
  onQuoteToComposer?: (reference: string) => void
  onInsertToComposer?: (prompt: string) => void
  reviewComments?: readonly DiffReviewComment[]
  onAddReviewComment?: (draft: Omit<DiffReviewComment, 'id' | 'createdAt'>) => void
  onUpdateReviewComment?: (id: string, body: string) => void
  onDeleteReviewComment?: (id: string) => void
  onClearReviewComments?: () => void
  onSubmitReviewComments?: (prompt: string) => Promise<boolean> | boolean | void
  headerAccessory?: ReactNode
}

type ChangesViewMode = 'workspace' | 'turn'

interface LineSelection {
  hunkIndex: number
  anchorIndex: number
  focusIndex: number
}

type CommentDrawerState =
  | {
      mode: 'create'
      path: string
      hunkHeader: string
      hunkSnippet: string
      anchor: DiffLineAnchor
      turnId?: string
      turnLabel?: string
      body: string
    }
  | {
      mode: 'edit'
      comment: DiffReviewComment
      body: string
    }

interface HunkRenderSegment {
  startIndex: number
  lines: ParsedDiffLine[]
  commentsAfter: DiffReviewComment[]
}

const EMPTY_COMMENTS: readonly DiffReviewComment[] = []
const COPY_FEEDBACK_MS = 1_800
const EXPAND_EASING = Easing.bezier(...easingCurve('expand'))

function useEntranceAnimation(visible: boolean, travel: number, duration: number, reduceMotion: boolean) {
  const opacity = useRef(new Animated.Value(visible ? 1 : 0)).current
  const translateY = useRef(new Animated.Value(visible || reduceMotion ? 0 : travel)).current

  useEffect(() => {
    if (!visible) {
      opacity.setValue(0)
      translateY.setValue(reduceMotion ? 0 : travel)
      return
    }
    opacity.setValue(0)
    translateY.setValue(reduceMotion ? 0 : travel)
    const effectiveDuration = reduceMotion ? motionTokens.duration.reduced : duration
    const anim = Animated.parallel([
      Animated.timing(opacity, {
        toValue: 1,
        duration: effectiveDuration,
        easing: EXPAND_EASING,
        useNativeDriver: true,
      }),
      ...(reduceMotion
        ? []
        : [
            Animated.timing(translateY, {
              toValue: 0,
              duration: effectiveDuration,
              easing: EXPAND_EASING,
              useNativeDriver: true,
            }),
          ]),
    ])
    anim.start()
    return () => anim.stop()
  }, [visible, travel, duration, reduceMotion, opacity, translateY])

  return { opacity, translateY }
}

function fileBasename(filePath: string): string {
  const index = filePath.lastIndexOf('/')
  return index >= 0 ? filePath.slice(index + 1) : filePath
}

function fileDirname(filePath: string): string {
  const index = filePath.lastIndexOf('/')
  return index >= 0 ? filePath.slice(0, index) : ''
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function statusBadgeMeta(
  status: WorkspaceGitFileStatus,
  colors: ThemeColors,
): { letter: string; background: string; foreground: string } {
  switch (status) {
    case 'modified':
      return { letter: 'M', background: colors.warningSoft, foreground: colors.warning }
    case 'added':
      return { letter: 'A', background: colors.successSoft, foreground: colors.success }
    case 'deleted':
      return { letter: 'D', background: colors.dangerSoft, foreground: colors.danger }
    case 'renamed':
      return { letter: 'R', background: colors.primarySoft, foreground: colors.primary }
    case 'copied':
      return { letter: 'C', background: colors.primarySoft, foreground: colors.primary }
    case 'untracked':
      return { letter: '?', background: colors.successSoft, foreground: colors.success }
    case 'unmerged':
      return { letter: 'U', background: colors.dangerSoft, foreground: colors.danger }
  }
}

function hunkRangeLabel(hunk: ParsedDiffHunk, fileDeleted: boolean): string {
  if (!fileDeleted && hunk.newCount > 0 && hunk.newStart > 0) {
    const end = hunk.newStart + hunk.newCount - 1
    return hunk.newCount === 1 ? `L${hunk.newStart}` : `L${hunk.newStart}–L${end}`
  }
  if (hunk.oldCount > 0 && hunk.oldStart > 0) {
    const end = hunk.oldStart + hunk.oldCount - 1
    return hunk.oldCount === 1 ? `-L${hunk.oldStart}` : `-L${hunk.oldStart}–L${end}`
  }
  if (hunk.newStart > 0) {
    return `L${hunk.newStart}`
  }
  return hunk.header
}

function matchCommentLineIndex(
  hunk: ParsedDiffHunk,
  comment: DiffReviewComment,
  fileDeleted: boolean,
): number | undefined {
  const targetRange = (fileDeleted ? comment.anchor.oldRange : comment.anchor.newRange)
    ?? comment.anchor.newRange
    ?? comment.anchor.oldRange
  if (targetRange === undefined) return undefined
  const start = Math.min(targetRange.start, targetRange.end)
  const end = Math.max(targetRange.start, targetRange.end)
  const useOld = fileDeleted || comment.anchor.newRange === undefined
  let matchedIndex: number | undefined
  for (let index = 0; index < hunk.lines.length; index += 1) {
    const line = hunk.lines[index]
    if (line === undefined || line.kind === 'meta') continue
    const num = useOld ? line.oldLine : line.newLine
    if (num !== undefined && num >= start && num <= end) {
      matchedIndex = index
    }
  }
  return matchedIndex
}

function mapCommentsToHunks(
  hunks: readonly ParsedDiffHunk[],
  comments: readonly DiffReviewComment[],
  fileDeleted: boolean,
): Map<number, Map<number, DiffReviewComment[]>> {
  const result = new Map<number, Map<number, DiffReviewComment[]>>()
  if (hunks.length === 0 || comments.length === 0) return result

  const pushComment = (hunkIndex: number, lineIndex: number, comment: DiffReviewComment) => {
    let byLine = result.get(hunkIndex)
    if (byLine === undefined) {
      byLine = new Map()
      result.set(hunkIndex, byLine)
    }
    const list = byLine.get(lineIndex)
    if (list === undefined) {
      byLine.set(lineIndex, [comment])
    } else {
      list.push(comment)
    }
  }

  for (const comment of comments) {
    let placed = false
    for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex += 1) {
      const hunk = hunks[hunkIndex]!
      if (hunk.header !== comment.hunkHeader) continue
      const lineIndex = matchCommentLineIndex(hunk, comment, fileDeleted)
      if (lineIndex !== undefined) {
        pushComment(hunkIndex, lineIndex, comment)
        placed = true
        break
      }
    }
    if (placed) continue
    for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex += 1) {
      const lineIndex = matchCommentLineIndex(hunks[hunkIndex]!, comment, fileDeleted)
      if (lineIndex !== undefined) {
        pushComment(hunkIndex, lineIndex, comment)
        break
      }
    }
  }
  return result
}

function buildHunkRenderSegments(
  lines: ParsedDiffLine[],
  commentsByLine: ReadonlyMap<number, DiffReviewComment[]> | undefined,
): HunkRenderSegment[] {
  if (commentsByLine === undefined || commentsByLine.size === 0) {
    return [{ startIndex: 0, lines, commentsAfter: [] }]
  }
  const segments: HunkRenderSegment[] = []
  let segmentStart = 0
  let buffer: ParsedDiffLine[] = []
  for (let index = 0; index < lines.length; index += 1) {
    buffer.push(lines[index]!)
    const comments = commentsByLine.get(index)
    if (comments !== undefined && comments.length > 0) {
      segments.push({ startIndex: segmentStart, lines: buffer, commentsAfter: comments })
      segmentStart = index + 1
      buffer = []
    }
  }
  if (buffer.length > 0) {
    segments.push({ startIndex: segmentStart, lines: buffer, commentsAfter: [] })
  }
  return segments
}

function defaultTurnIdFromResult(turns: readonly WorkspaceGitTurnSummary[]): string | undefined {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    if (turns[index]!.totalFiles > 0) return turns[index]!.turnId
  }
  return turns.at(-1)?.turnId
}

export function WorkspaceChangesPanel({
  sessionId,
  initialTurnId,
  turnsSupported = false,
  onClose,
  onRegisterBackHandler,
  onQuoteToComposer,
  onInsertToComposer,
  reviewComments = EMPTY_COMMENTS,
  onAddReviewComment,
  onUpdateReviewComment,
  onDeleteReviewComment,
  onClearReviewComments,
  onSubmitReviewComments,
  headerAccessory,
}: WorkspaceChangesPanelProps) {
  const { colors, scheme } = useTheme()
  const { width } = useResponsiveLayout()
  const insets = useSafeAreaInsets()
  const reduceMotion = useReduceMotion()
  const narrow = width < 520
  const canvasBg = scheme === 'dark' ? colors.background : colors.grouped

  const [viewMode, setViewMode] = useState<ChangesViewMode>(() =>
    turnsSupported && initialTurnId !== undefined ? 'turn' : 'workspace',
  )
  const [activeTurnId, setActiveTurnId] = useState<string | undefined>(initialTurnId)

  const [turnsResult, setTurnsResult] = useState<WorkspaceGitTurnsResult>()
  const [turnsLoading, setTurnsLoading] = useState(turnsSupported)
  const [turnsError, setTurnsError] = useState<string>()
  const [turnsRevision, setTurnsRevision] = useState(0)

  const [scope, setScope] = useState<WorkspaceGitScope>('all')
  const [status, setStatus] = useState<WorkspaceGitStatusResult>()
  const [statusLoading, setStatusLoading] = useState(() => !(turnsSupported && initialTurnId !== undefined))
  const [statusError, setStatusError] = useState<string>()
  const [statusRevision, setStatusRevision] = useState(0)
  const effectiveMode: ChangesViewMode = turnsSupported && viewMode === 'turn' ? 'turn' : 'workspace'

  const [selectedFile, setSelectedFile] = useState<WorkspaceGitFileEntry>()
  const [diffResult, setDiffResult] = useState<WorkspaceGitDiffResult>()
  const [diffLoading, setDiffLoading] = useState(false)
  const [diffError, setDiffError] = useState<string>()
  const [diffRevision, setDiffRevision] = useState(0)

  const [wrap, setWrap] = useState(true)
  const [copiedPath, setCopiedPath] = useState(false)
  const [selection, setSelection] = useState<LineSelection>()
  const [commentDrawer, setCommentDrawer] = useState<CommentDrawerState>()
  const [draftDrawerOpen, setDraftDrawerOpen] = useState(false)
  const [turnDrawerOpen, setTurnDrawerOpen] = useState(false)
  const [submittingReview, setSubmittingReview] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => () => {
    if (copyTimerRef.current !== undefined) {
      clearTimeout(copyTimerRef.current)
      copyTimerRef.current = undefined
    }
  }, [])

  useEffect(() => {
    setScope('all')
    setStatus(undefined)
    setStatusError(undefined)
    setTurnsResult(undefined)
    setTurnsError(undefined)
    setSelectedFile(undefined)
    setDiffResult(undefined)
    setDiffError(undefined)
    setSelection(undefined)
    setCopiedPath(false)
    setCommentDrawer(undefined)
    setDraftDrawerOpen(false)
    setTurnDrawerOpen(false)
    setSubmittingReview(false)
    setViewMode(turnsSupported && initialTurnId !== undefined ? 'turn' : 'workspace')
    setActiveTurnId(initialTurnId)
  }, [sessionId, turnsSupported, initialTurnId])

  useEffect(() => {
    if (!turnsSupported) {
      setTurnsResult(undefined)
      setTurnsError(undefined)
      setTurnsLoading(false)
      return
    }
    const controller = new AbortController()
    setTurnsLoading(true)
    setTurnsError(undefined)
    void fetchWorkspaceGitTurns(sessionId, controller.signal)
      .then(result => {
        if (controller.signal.aborted) return
        setTurnsResult(result)
        setActiveTurnId(current => {
          if (current !== undefined && result.turns.some(turn => turn.turnId === current)) {
            return current
          }
          if (initialTurnId !== undefined && result.turns.some(turn => turn.turnId === initialTurnId)) {
            return initialTurnId
          }
          return defaultTurnIdFromResult(result.turns)
        })
      })
      .catch(error => {
        if (!controller.signal.aborted && !isAbortError(error)) {
          setTurnsError(sessionToolsError(error, 'changes'))
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setTurnsLoading(false)
      })
    return () => controller.abort()
  }, [sessionId, turnsSupported, turnsRevision, initialTurnId])

  useEffect(() => {
    if (effectiveMode === 'turn') {
      setStatusLoading(false)
      return
    }
    const controller = new AbortController()
    setStatusLoading(true)
    setStatusError(undefined)
    void fetchWorkspaceGitStatus(sessionId, scope, controller.signal)
      .then(result => {
        if (!controller.signal.aborted) setStatus(result)
      })
      .catch(error => {
        if (!controller.signal.aborted && !isAbortError(error)) {
          setStatusError(sessionToolsError(error, 'changes'))
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setStatusLoading(false)
      })
    return () => controller.abort()
  }, [sessionId, scope, statusRevision, effectiveMode])

  const activeTurn = useMemo(
    () => (effectiveMode === 'turn'
      ? (turnsResult?.turns.find(turn => turn.turnId === activeTurnId)
        ?? (turnsResult ? turnsResult.turns.find(turn => turn.turnId === defaultTurnIdFromResult(turnsResult.turns)) : undefined))
      : undefined),
    [effectiveMode, turnsResult, activeTurnId],
  )
  const effectiveTurnId = effectiveMode === 'turn' ? activeTurn?.turnId : undefined
  const effectiveDiffScope: WorkspaceGitScope = effectiveMode === 'turn' ? 'all' : scope
  const orderedTurns = useMemo(
    () => (turnsResult?.turns ? [...turnsResult.turns].reverse() : []),
    [turnsResult?.turns],
  )

  const selectedPath = selectedFile?.path
  useEffect(() => {
    setSelection(undefined)
    setCopiedPath(false)
    if (selectedPath === undefined) {
      setDiffResult(undefined)
      setDiffError(undefined)
      setDiffLoading(false)
      return
    }
    if (effectiveMode === 'turn' && effectiveTurnId === undefined) {
      setDiffResult(undefined)
      setDiffError(undefined)
      setDiffLoading(turnsLoading)
      return
    }
    const controller = new AbortController()
    setDiffLoading(true)
    setDiffError(undefined)
    setDiffResult(undefined)
    void fetchWorkspaceGitDiff(
      {
        sessionId,
        path: selectedPath,
        scope: effectiveDiffScope,
        ...(effectiveTurnId === undefined ? {} : { turnId: effectiveTurnId }),
      },
      controller.signal,
    )
      .then(result => {
        if (!controller.signal.aborted) setDiffResult(result)
      })
      .catch(error => {
        if (!controller.signal.aborted && !isAbortError(error)) {
          setDiffError(sessionToolsError(error, 'changes'))
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setDiffLoading(false)
      })
    return () => controller.abort()
  }, [sessionId, effectiveMode, effectiveDiffScope, effectiveTurnId, selectedPath, diffRevision, turnsLoading])

  const parsedFiles = useMemo(
    () => (diffResult !== undefined ? parseUnifiedDiff(diffResult.diff) : []),
    [diffResult],
  )
  const allHunks = useMemo(
    () => parsedFiles.flatMap(file => file.hunks),
    [parsedFiles],
  )
  const isDiffBinary = diffResult?.isBinary === true || parsedFiles.some(file => file.isBinary)
  const isSelectedDeleted = selectedFile?.status === 'deleted'

  const selectedAnchorInfo = useMemo(() => {
    if (selection === undefined) return undefined
    const hunk = allHunks[selection.hunkIndex]
    if (hunk === undefined) return undefined
    return resolveSelectedDiffAnchor(hunk, selection.anchorIndex, selection.focusIndex, isSelectedDeleted)
  }, [allHunks, isSelectedDeleted, selection])

  const selectedAnchorLabel = useMemo(
    () => (selectedAnchorInfo !== undefined ? formatDiffLineAnchorLabel(selectedAnchorInfo.anchor) : undefined),
    [selectedAnchorInfo],
  )

  const selectedReference = useMemo(() => {
    if (selectedFile === undefined || selectedAnchorInfo === undefined) return undefined
    return formatDiffReference(selectedFile.path, selectedAnchorInfo.anchor.displayRange)
  }, [selectedFile, selectedAnchorInfo])

  const visibleFileComments = useMemo(() => {
    if (selectedFile === undefined) return EMPTY_COMMENTS
    return reviewComments.filter(comment => (
      comment.path === selectedFile.path
      && (effectiveMode === 'workspace' || comment.turnId === undefined || comment.turnId === effectiveTurnId)
    ))
  }, [reviewComments, selectedFile, effectiveMode, effectiveTurnId])

  const hunkCommentsMap = useMemo(
    () => mapCommentsToHunks(allHunks, visibleFileComments, isSelectedDeleted),
    [allHunks, visibleFileComments, isSelectedDeleted],
  )

  const fileCommentCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const comment of reviewComments) {
      counts.set(comment.path, (counts.get(comment.path) ?? 0) + 1)
    }
    return counts
  }, [reviewComments])

  const stagedFileCount = useMemo(
    () => new Set(reviewComments.map(comment => comment.path)).size,
    [reviewComments],
  )

  useEffect(() => {
    if (reviewComments.length === 0 && draftDrawerOpen) {
      setDraftDrawerOpen(false)
    }
  }, [reviewComments.length, draftDrawerOpen])

  useEffect(() => {
    if (onRegisterBackHandler === undefined) return
    onRegisterBackHandler(() => {
      if (commentDrawer !== undefined) {
        Keyboard.dismiss()
        setCommentDrawer(undefined)
        return true
      }
      if (draftDrawerOpen) {
        setDraftDrawerOpen(false)
        return true
      }
      if (turnDrawerOpen) {
        setTurnDrawerOpen(false)
        return true
      }
      if (selection !== undefined) {
        setSelection(undefined)
        return true
      }
      if (selectedFile !== undefined) {
        setSelectedFile(undefined)
        setDiffResult(undefined)
        setDiffError(undefined)
        return true
      }
      return false
    })
    return () => onRegisterBackHandler(undefined)
  }, [commentDrawer, draftDrawerOpen, turnDrawerOpen, onRegisterBackHandler, selectedFile, selection])

  const handleModeChange = useCallback((nextMode: ChangesViewMode) => {
    if (nextMode === effectiveMode) return
    triggerLightHaptic()
    setSelection(undefined)
    setTurnDrawerOpen(false)
    if (nextMode === 'turn') {
      const targetId = activeTurnId ?? (turnsResult ? defaultTurnIdFromResult(turnsResult.turns) : undefined)
      const targetTurn = turnsResult?.turns.find(turn => turn.turnId === targetId)
      setActiveTurnId(targetId)
      setViewMode('turn')
      if (selectedFile !== undefined) {
        const matched = targetTurn?.files.find(file => file.path === selectedFile.path)
        if (matched !== undefined) {
          setSelectedFile(matched)
        } else {
          setSelectedFile(undefined)
          setDiffResult(undefined)
          setDiffError(undefined)
        }
      }
      return
    }
    setViewMode('workspace')
    if (selectedFile !== undefined && status !== undefined) {
      const matched = status.files.find(file => file.path === selectedFile.path)
      if (matched !== undefined) {
        setSelectedFile(matched)
      } else {
        setSelectedFile(undefined)
        setDiffResult(undefined)
        setDiffError(undefined)
      }
    }
  }, [activeTurnId, effectiveMode, selectedFile, status, turnsResult])

  const handleTurnSelect = useCallback((turn: WorkspaceGitTurnSummary) => {
    triggerLightHaptic()
    setTurnDrawerOpen(false)
    setActiveTurnId(turn.turnId)
    setSelection(undefined)
    if (selectedFile !== undefined) {
      const matched = turn.files.find(file => file.path === selectedFile.path)
      if (matched !== undefined) {
        setSelectedFile(matched)
      } else {
        setSelectedFile(undefined)
        setDiffResult(undefined)
        setDiffError(undefined)
      }
    }
  }, [selectedFile])

  const handleScopeChange = useCallback((nextScope: WorkspaceGitScope) => {
    if (nextScope === scope) return
    triggerLightHaptic()
    setScope(nextScope)
    setSelectedFile(undefined)
    setSelection(undefined)
    setDiffResult(undefined)
    setDiffError(undefined)
  }, [scope])

  const handleBack = useCallback(() => {
    if (commentDrawer !== undefined) {
      Keyboard.dismiss()
      setCommentDrawer(undefined)
      return
    }
    if (draftDrawerOpen) {
      setDraftDrawerOpen(false)
      return
    }
    if (turnDrawerOpen) {
      setTurnDrawerOpen(false)
      return
    }
    if (selectedFile !== undefined) {
      setSelectedFile(undefined)
      setSelection(undefined)
      setDiffResult(undefined)
      setDiffError(undefined)
      return
    }
    onClose()
  }, [commentDrawer, draftDrawerOpen, turnDrawerOpen, onClose, selectedFile])

  const handleRefresh = useCallback(() => {
    if (selectedFile !== undefined) {
      setDiffRevision(v => v + 1)
    } else if (effectiveMode === 'turn') {
      setTurnsRevision(v => v + 1)
    } else {
      setStatusRevision(v => v + 1)
    }
  }, [effectiveMode, selectedFile])

  const handleCopyPath = useCallback(async (filePath: string) => {
    try {
      await Clipboard.setStringAsync(filePath)
      setCopiedPath(true)
      if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = undefined
        setCopiedPath(false)
      }, COPY_FEEDBACK_MS)
    } catch {
      // Ignore clipboard failures on restricted devices.
    }
  }, [])

  const handleToggleLine = useCallback((hunkIndex: number, lineIndex: number) => {
    triggerLightHaptic()
    setSelection(current => {
      if (current === undefined || current.hunkIndex !== hunkIndex) {
        return { hunkIndex, anchorIndex: lineIndex, focusIndex: lineIndex }
      }
      if (current.anchorIndex === lineIndex && current.focusIndex === lineIndex) {
        return undefined
      }
      return { hunkIndex, anchorIndex: current.anchorIndex, focusIndex: lineIndex }
    })
  }, [])

  const openCreateCommentDrawer = useCallback(() => {
    if (selectedFile === undefined || selection === undefined || selectedAnchorInfo === undefined) return
    const hunk = allHunks[selection.hunkIndex]
    if (hunk === undefined) return
    setDraftDrawerOpen(false)
    setTurnDrawerOpen(false)
    setCommentDrawer({
      mode: 'create',
      path: selectedFile.path,
      hunkHeader: hunk.header,
      hunkSnippet: selectedAnchorInfo.snippet,
      anchor: selectedAnchorInfo.anchor,
      ...(effectiveMode === 'turn' && activeTurn !== undefined
        ? { turnId: activeTurn.turnId, turnLabel: t.tools.changesTurnLabel(activeTurn.turnIndex) }
        : {}),
      body: '',
    })
  }, [activeTurn, allHunks, effectiveMode, selectedAnchorInfo, selectedFile, selection])

  const openEditCommentDrawer = useCallback((comment: DiffReviewComment) => {
    setDraftDrawerOpen(false)
    setTurnDrawerOpen(false)
    setCommentDrawer({
      mode: 'edit',
      comment,
      body: comment.body,
    })
  }, [])

  const handleSaveComment = useCallback(() => {
    if (commentDrawer === undefined) return
    const trimmed = commentDrawer.body.trim()
    if (trimmed.length === 0) return
    triggerLightHaptic()
    Keyboard.dismiss()
    if (commentDrawer.mode === 'create') {
      onAddReviewComment?.({
        path: commentDrawer.path,
        ...(commentDrawer.turnId === undefined ? {} : { turnId: commentDrawer.turnId }),
        ...(commentDrawer.turnLabel === undefined ? {} : { turnLabel: commentDrawer.turnLabel }),
        hunkHeader: commentDrawer.hunkHeader,
        hunkSnippet: commentDrawer.hunkSnippet,
        anchor: commentDrawer.anchor,
        body: trimmed,
      })
      setSelection(undefined)
    } else {
      onUpdateReviewComment?.(commentDrawer.comment.id, trimmed)
    }
    setCommentDrawer(undefined)
  }, [commentDrawer, onAddReviewComment, onUpdateReviewComment])

  const handleSubmitReview = useCallback(async () => {
    if (reviewComments.length === 0 || onSubmitReviewComments === undefined || submittingReview) return
    const prompt = formatDiffReviewPrompt(reviewComments, t.tools.changesReviewPromptHeader)
    if (prompt.length === 0) return
    triggerLightHaptic()
    Keyboard.dismiss()
    setSubmittingReview(true)
    try {
      const result = await onSubmitReviewComments(prompt)
      if (result !== false) {
        setDraftDrawerOpen(false)
        setCommentDrawer(undefined)
      }
    } finally {
      setSubmittingReview(false)
    }
  }, [onSubmitReviewComments, reviewComments, submittingReview])

  const handleInsertDraftToComposer = useCallback(() => {
    if (reviewComments.length === 0) return
    const prompt = formatDiffReviewPrompt(reviewComments, t.tools.changesReviewPromptHeader)
    if (prompt.length === 0) return
    Keyboard.dismiss()
    setDraftDrawerOpen(false)
    if (onInsertToComposer !== undefined) {
      onInsertToComposer(prompt)
    } else {
      onQuoteToComposer?.(prompt)
    }
  }, [onInsertToComposer, onQuoteToComposer, reviewComments])

  const scopeOptions: ReadonlyArray<{ id: WorkspaceGitScope; label: string }> = [
    { id: 'all', label: t.tools.changesScopeAll },
    { id: 'unstaged', label: t.tools.changesScopeUnstaged },
    { id: 'staged', label: t.tools.changesScopeStaged },
  ]

  const codeSurfaceColor = colors.codeSurface ?? colors.surface
  const codeHeaderColor = colors.codeHeader ?? colors.surfaceStrong
  const onPrimaryColor = colors.onPrimary ?? colors.white
  const listLoading = effectiveMode === 'turn' ? turnsLoading : statusLoading
  const listError = effectiveMode === 'turn' ? turnsError : statusError
  const listIsGitRepo = effectiveMode === 'turn'
    ? (turnsResult?.isGitRepo ?? status?.isGitRepo)
    : status?.isGitRepo
  const listFiles = effectiveMode === 'turn' ? (activeTurn?.files ?? []) : (status?.files ?? [])
  const branchLabel = effectiveMode === 'turn'
    ? (turnsResult?.branch ?? turnsResult?.headShortSha ?? status?.branch ?? status?.headShortSha)
    : (status?.isGitRepo ? (status.branch ?? status.headShortSha ?? 'HEAD') : undefined)
  const summaryTotalFiles = effectiveMode === 'turn' ? activeTurn?.totalFiles : status?.totalFiles
  const summaryAdditions = effectiveMode === 'turn' ? activeTurn?.totalAdditions : status?.totalAdditions
  const summaryDeletions = effectiveMode === 'turn' ? activeTurn?.totalDeletions : status?.totalDeletions
  const summaryTruncated = effectiveMode === 'turn' ? activeTurn?.truncated === true : status?.truncated === true

  const modeTabLayoutsRef = useRef<Partial<Record<ChangesViewMode, { x: number; width: number }>>>({})
  const modeIndicatorX = useRef(new Animated.Value(0)).current
  const modeIndicatorW = useRef(new Animated.Value(0)).current
  const modeIndicatorReadyRef = useRef(false)
  const selectedFilePath = selectedFile?.path

  const animateModeIndicator = useCallback((x: number, tabWidth: number) => {
    if (reduceMotion) {
      modeIndicatorX.setValue(x)
      modeIndicatorW.setValue(tabWidth)
      return
    }
    Animated.parallel([
      Animated.timing(modeIndicatorX, {
        toValue: x,
        duration: motionTokens.duration.micro,
        easing: EXPAND_EASING,
        useNativeDriver: false,
      }),
      Animated.timing(modeIndicatorW, {
        toValue: tabWidth,
        duration: motionTokens.duration.micro,
        easing: EXPAND_EASING,
        useNativeDriver: false,
      }),
    ]).start()
  }, [modeIndicatorW, modeIndicatorX, reduceMotion])

  useEffect(() => {
    modeIndicatorReadyRef.current = false
  }, [selectedFilePath])

  useEffect(() => {
    const layout = modeTabLayoutsRef.current[effectiveMode]
    if (layout === undefined || !modeIndicatorReadyRef.current) return
    animateModeIndicator(layout.x, layout.width)
  }, [animateModeIndicator, effectiveMode])

  const renderModeSwitcher = () => {
    if (!turnsSupported) return null
    const modeOptions: ReadonlyArray<{ id: ChangesViewMode; label: string }> = [
      { id: 'workspace', label: t.tools.changesModeWorkspace },
      { id: 'turn', label: t.tools.changesModeTurn },
    ]
    return (
      <View
        accessibilityRole="tablist"
        style={[
          styles.modeCapsuleTrack,
          { backgroundColor: colors.surfaceStrong, borderColor: colors.separator },
        ]}
      >
        <Animated.View
          pointerEvents="none"
          style={[
            styles.modeCapsuleIndicator,
            {
              backgroundColor: colors.card,
              borderColor: colors.border,
              left: modeIndicatorX,
              width: modeIndicatorW,
            },
            elevationStyle(colors, 1),
          ]}
        />
        {modeOptions.map(option => {
          const active = effectiveMode === option.id
          return (
            <Pressable
              key={option.id}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
              onLayout={event => {
                const { x, width: tabWidth } = event.nativeEvent.layout
                modeTabLayoutsRef.current[option.id] = { x, width: tabWidth }
                if (option.id === effectiveMode) {
                  if (!modeIndicatorReadyRef.current) {
                    modeIndicatorX.setValue(x)
                    modeIndicatorW.setValue(tabWidth)
                    modeIndicatorReadyRef.current = true
                  } else {
                    animateModeIndicator(x, tabWidth)
                  }
                }
              }}
              onPress={() => handleModeChange(option.id)}
              style={({ pressed }) => [
                styles.modeCapsuleOption,
                pressed && !active && styles.pressed,
              ]}
            >
              <Text
                numberOfLines={1}
                ellipsizeMode="tail"
                style={[
                  styles.modeCapsuleLabel,
                  { color: active ? colors.primary : colors.muted },
                  active && styles.modeCapsuleLabelActive,
                ]}
              >
                {option.label}
              </Text>
            </Pressable>
          )
        })}
      </View>
    )
  }

  const renderTurnTrigger = () => {
    if (
      !turnsSupported
      || effectiveMode !== 'turn'
      || !turnsResult?.isGitRepo
      || turnsResult.turns.length === 0
      || activeTurn === undefined
    ) {
      return null
    }
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${t.tools.changesSelectTurn}: ${t.tools.changesTurnPill(activeTurn.turnIndex, activeTurn.totalAdditions, activeTurn.totalDeletions)}`}
        accessibilityState={{ expanded: turnDrawerOpen }}
        onPress={() => {
          triggerLightHaptic()
          setDraftDrawerOpen(false)
          setCommentDrawer(undefined)
          setTurnDrawerOpen(true)
        }}
        style={({ pressed }) => [
          styles.turnTriggerPill,
          {
            backgroundColor: turnDrawerOpen ? colors.primarySoft : colors.card,
            borderColor: turnDrawerOpen ? colors.primary : colors.border,
          },
          elevationStyle(colors, 1),
          pressed && styles.pressed,
        ]}
      >
        <Text
          numberOfLines={1}
          style={[
            styles.turnTriggerText,
            { color: turnDrawerOpen ? colors.primary : colors.ink },
          ]}
        >
          {t.tools.changesTurnLabel(activeTurn.turnIndex)}
        </Text>
        {(activeTurn.totalAdditions > 0 || activeTurn.totalDeletions > 0) && (
          <View style={styles.turnTriggerStats}>
            {activeTurn.totalAdditions > 0 && (
              <Text style={[styles.turnTriggerStat, { color: colors.success }]}>+{activeTurn.totalAdditions}</Text>
            )}
            {activeTurn.totalDeletions > 0 && (
              <Text style={[styles.turnTriggerStat, { color: colors.danger }]}>-{activeTurn.totalDeletions}</Text>
            )}
          </View>
        )}
        <ChevronDown size={13} color={turnDrawerOpen ? colors.primary : colors.muted} />
      </Pressable>
    )
  }

  const renderControlsBar = (compact = false) => {
    const modeSwitcher = renderModeSwitcher()
    const turnTrigger = renderTurnTrigger()
    if (modeSwitcher === null && turnTrigger === null) return null
    return (
      <View style={[styles.controlsBar, compact && styles.controlsBarCompact]}>
        {modeSwitcher}
        {turnTrigger}
      </View>
    )
  }

  const renderInlineCommentBubble = (comment: DiffReviewComment) => (
    <Pressable
      key={comment.id}
      accessibilityRole="button"
      accessibilityLabel={`${t.tools.changesEditComment}: ${formatDiffLineAnchorLabel(comment.anchor)}`}
      onPress={() => openEditCommentDrawer(comment)}
      style={({ pressed }) => [
        styles.inlineCommentCard,
        {
          backgroundColor: colors.surface,
          borderColor: colors.border,
          borderLeftColor: colors.primary,
        },
        elevationStyle(colors, 1),
        pressed && styles.pressed,
      ]}
    >
      <View style={styles.inlineCommentHeader}>
        <View style={styles.inlineCommentMeta}>
          <View style={[styles.inlineAnchorBadge, { backgroundColor: colors.primarySoft }]}>
            <MessageSquare size={11} color={colors.primary} />
            <Text style={[styles.inlineCommentAnchor, { color: colors.primary }]} numberOfLines={1}>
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
    const canSelectLine = (onQuoteToComposer !== undefined || onAddReviewComment !== undefined)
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
        onPress={() => handleToggleLine(hunkIndex, lineIndex)}
        style={({ pressed }) => [rowStyle, pressed && styles.pressed]}
      >
        {rowContent}
      </Pressable>
    )
  }

  const renderFileRow = ({ item, index }: { item: WorkspaceGitFileEntry; index: number }) => {
    const badge = statusBadgeMeta(item.status, colors)
    const dir = fileDirname(item.path)
    const subtitle = item.oldPath !== undefined ? `${item.oldPath} → ${item.path}` : dir
    const commentCount = fileCommentCounts.get(item.path) ?? 0
    const isLast = index === listFiles.length - 1
    return (
      <Pressable
        accessibilityRole="button"
        onPress={() => {
          triggerLightHaptic()
          setSelectedFile(item)
        }}
        style={({ pressed }) => [
          styles.fileRow,
          pressed && { backgroundColor: colors.surfaceStrong },
        ]}
      >
        <View style={[styles.statusBadge, { backgroundColor: badge.background }]}>
          <Text style={[styles.statusBadgeText, { color: badge.foreground }]}>{badge.letter}</Text>
        </View>
        <View style={styles.fileCopy}>
          <View style={styles.fileNameRow}>
            <Text style={[styles.fileName, { color: colors.ink }]} numberOfLines={1} ellipsizeMode="middle">
              {fileBasename(item.path)}
            </Text>
            {effectiveMode === 'workspace' && scope === 'all' && item.staged && (
              <View style={[styles.stagedTag, { backgroundColor: colors.primarySoft }]}>
                <Text style={[styles.stagedTagText, { color: colors.primary }]}>{t.tools.changesStagedBadge}</Text>
              </View>
            )}
            {commentCount > 0 && (
              <View style={[styles.fileCommentBadge, { backgroundColor: colors.primarySoft }]}>
                <MessageSquare size={10} color={colors.primary} />
                <Text style={[styles.fileCommentBadgeText, { color: colors.primary }]}>{commentCount}</Text>
              </View>
            )}
          </View>
          {subtitle.length > 0 && (
            <Text style={[styles.fileDir, { color: colors.muted }]} numberOfLines={1} ellipsizeMode="middle">
              {subtitle}
            </Text>
          )}
        </View>
        <View style={styles.fileStats}>
          {item.isBinary ? (
            <View style={[styles.binTag, { backgroundColor: colors.surfaceStrong }]}>
              <Text style={[styles.binTagText, { color: colors.muted }]}>BIN</Text>
            </View>
          ) : (
            <>
              {item.additions !== null && item.additions > 0 && (
                <Text style={[styles.statAdd, { color: colors.success }]}>+{item.additions}</Text>
              )}
              {item.deletions !== null && item.deletions > 0 && (
                <Text style={[styles.statDel, { color: colors.danger }]}>-{item.deletions}</Text>
              )}
            </>
          )}
          <ChevronRight size={15} color={colors.subtle} />
        </View>
        {!isLast && (
          <View pointerEvents="none" style={[styles.fileRowSeparator, { backgroundColor: colors.separator }]} />
        )}
      </Pressable>
    )
  }

  const refreshBusy = selectedFile !== undefined ? diffLoading : listLoading
  const diffAdditions = diffResult?.additions ?? selectedFile?.additions
  const diffDeletions = diffResult?.deletions ?? selectedFile?.deletions
  const showSelectionBar = selectedFile !== undefined
    && selectedAnchorInfo !== undefined
    && (onQuoteToComposer !== undefined || onAddReviewComment !== undefined)
    && commentDrawer === undefined
    && !draftDrawerOpen
    && !turnDrawerOpen
  const showDraftBar = !showSelectionBar
    && reviewComments.length > 0
    && commentDrawer === undefined
    && !draftDrawerOpen
    && !turnDrawerOpen
  const hasBottomBar = showSelectionBar || showDraftBar

  const selectionBarAnim = useEntranceAnimation(showSelectionBar, 14, motionTokens.duration.micro, reduceMotion)
  const draftBarAnim = useEntranceAnimation(showDraftBar, 14, motionTokens.duration.micro, reduceMotion)
  const commentDrawerAnim = useEntranceAnimation(
    commentDrawer !== undefined,
    motionTokens.duration.micro > 0 ? 28 : 0,
    motionTokens.duration.sheet,
    reduceMotion,
  )
  const draftDrawerAnim = useEntranceAnimation(draftDrawerOpen, 28, motionTokens.duration.sheet, reduceMotion)
  const turnDrawerAnim = useEntranceAnimation(turnDrawerOpen, 28, motionTokens.duration.sheet, reduceMotion)
  const viewKey = `${effectiveMode}:${effectiveTurnId ?? ''}:${scope}:${selectedFile?.path ?? ''}`
  const contentFade = useRef(new Animated.Value(1)).current
  const contentShift = useRef(new Animated.Value(0)).current
  const lastViewKeyRef = useRef(viewKey)

  useEffect(() => {
    if (lastViewKeyRef.current === viewKey) return
    lastViewKeyRef.current = viewKey
    if (reduceMotion) {
      contentFade.setValue(0.85)
      contentShift.setValue(0)
      const a = Animated.timing(contentFade, {
        toValue: 1,
        duration: motionTokens.duration.reduced,
        easing: EXPAND_EASING,
        useNativeDriver: true,
      })
      a.start()
      return () => a.stop()
    }
    contentFade.setValue(0.6)
    contentShift.setValue(4)
    const anim = Animated.parallel([
      Animated.timing(contentFade, {
        toValue: 1,
        duration: motionTokens.duration.micro,
        easing: EXPAND_EASING,
        useNativeDriver: true,
      }),
      Animated.timing(contentShift, {
        toValue: 0,
        duration: motionTokens.duration.micro,
        easing: EXPAND_EASING,
        useNativeDriver: true,
      }),
    ])
    anim.start()
    return () => anim.stop()
  }, [viewKey, reduceMotion, contentFade, contentShift])

  return (
    <View style={styles.container}>
      <BlurHeaderFrame
        inset
        header={
          <View>
            <TopBar
              title={selectedFile ? fileBasename(selectedFile.path) : ''}
              titleLines={1}
              onBack={handleBack}
              action={
                <IconButton
                  label={t.tools.refresh}
                  icon={RefreshCw}
                  onPress={handleRefresh}
                  disabled={refreshBusy}
                />
              }
            />
            {headerAccessory}
          </View>
        }
      >
        {selectedFile === undefined ? (
          <View style={[styles.container, { backgroundColor: canvasBg }]}>
            <View
              style={[
                styles.heroHeaderSurface,
                {
                  backgroundColor: scheme === 'dark' ? colors.background : colors.surface,
                  borderBottomColor: colors.separator,
                },
              ]}
            >
              <View style={styles.heroTitleRow}>
                <Text accessibilityRole="header" style={[styles.heroTitle, { color: colors.ink }]} numberOfLines={1}>
                  {t.tools.changes}
                </Text>
                {branchLabel !== undefined && (
                  <View style={[styles.branchPill, { backgroundColor: canvasBg, borderColor: colors.separator }]}>
                    <GitBranch size={12} color={colors.muted} />
                    <Text style={[styles.branchPillText, { color: colors.muted }]} numberOfLines={1} ellipsizeMode="tail">
                      {branchLabel}
                    </Text>
                  </View>
                )}
              </View>
              {renderControlsBar()}
            </View>

            {((effectiveMode === 'workspace' && status?.isGitRepo) || (effectiveMode === 'turn' && turnsResult?.isGitRepo && activeTurn !== undefined)) && (
              <View style={styles.sectionHeaderBlock}>
                <View style={styles.sectionMetaRow}>
                  <View style={styles.sectionSummaryLeft}>
                    {summaryTotalFiles !== undefined && (
                      <Text style={[styles.sectionSummaryText, { color: colors.muted }]} numberOfLines={1}>
                        {t.tools.changesSummary(summaryTotalFiles)}
                      </Text>
                    )}
                    {summaryAdditions !== undefined && summaryDeletions !== undefined && (
                      <View style={styles.sectionStats}>
                        <Text style={[styles.sectionStatAdd, { color: colors.success }]}>+{summaryAdditions}</Text>
                        <Text style={[styles.sectionStatDel, { color: colors.danger }]}>-{summaryDeletions}</Text>
                      </View>
                    )}
                  </View>
                  {effectiveMode === 'workspace' && status?.isGitRepo && (
                    <View style={[styles.scopeMiniTrack, { backgroundColor: colors.surfaceStrong }]}>
                      {scopeOptions.map(option => {
                        const active = scope === option.id
                        return (
                          <Pressable
                            key={option.id}
                            accessibilityRole="button"
                            accessibilityState={{ selected: active }}
                            onPress={() => handleScopeChange(option.id)}
                            style={({ pressed }) => [
                              styles.scopeMiniPill,
                              active && [{ backgroundColor: colors.card }, elevationStyle(colors, 1)],
                              pressed && !active && styles.pressed,
                            ]}
                          >
                            <Text
                              numberOfLines={1}
                              style={[
                                styles.scopeMiniText,
                                { color: active ? colors.ink : colors.muted },
                                active && styles.scopeMiniTextActive,
                              ]}
                            >
                              {option.label}
                            </Text>
                          </Pressable>
                        )
                      })}
                    </View>
                  )}
                </View>

                {summaryTruncated && (
                  <View style={[styles.banner, { backgroundColor: colors.warningSoft }]}>
                    <Text style={[styles.bannerText, { color: colors.warning }]}>{t.tools.changesTruncated}</Text>
                  </View>
                )}
              </View>
            )}

            {listLoading && (
              <View style={styles.centerNotice}>
                <ActivityIndicator color={colors.primary} />
                <Text style={[styles.noticeText, { color: colors.muted }]}>{t.tools.changesLoading}</Text>
              </View>
            )}

            {!listLoading && listError !== undefined && (
              <View style={styles.centerNotice}>
                <Text accessibilityRole="alert" style={[styles.errorText, { color: colors.danger }]}>
                  {listError}
                </Text>
                <Button
                  label={t.tools.retry}
                  onPress={() => (effectiveMode === 'turn' ? setTurnsRevision(v => v + 1) : setStatusRevision(v => v + 1))}
                />
              </View>
            )}

            {!listLoading && listError === undefined && listIsGitRepo === false && (
              <View style={styles.emptyWrap}>
                <View style={[styles.emptyIconBox, { backgroundColor: colors.surfaceStrong }]}>
                  <GitBranch size={24} color={colors.muted} />
                </View>
                <Text style={[styles.emptyTitle, { color: colors.ink }]}>{t.tools.changesNotGitRepo}</Text>
              </View>
            )}

            {!listLoading && listError === undefined && listIsGitRepo === true && (
              <Animated.View
                style={[
                  styles.container,
                  {
                    paddingBottom: hasBottomBar
                      ? Math.max(96, insets.bottom + 84)
                      : Math.max(spacing.lg, insets.bottom + spacing.md),
                    opacity: contentFade,
                    transform: [{ translateY: contentShift }],
                  },
                ]}
              >
                {listFiles.length === 0 ? (
                  <View style={styles.emptyWrap}>
                    <View style={[styles.emptyIconBox, { backgroundColor: colors.successSoft }]}>
                      <CircleCheck size={24} color={colors.success} />
                    </View>
                    <Text style={[styles.emptyTitle, { color: colors.ink }]}>
                      {effectiveMode === 'turn'
                        ? (turnsResult !== undefined && turnsResult.turns.length === 0
                          ? t.tools.changesTurnsEmpty
                          : t.tools.changesTurnClean)
                        : t.tools.changesClean}
                    </Text>
                  </View>
                ) : (
                  <FlatList
                    data={listFiles}
                    keyExtractor={item => item.path}
                    renderItem={renderFileRow}
                    extraData={`${effectiveMode}:${effectiveTurnId ?? ''}:${scope}:${listFiles.length}`}
                    style={[
                      styles.insetListCard,
                      { backgroundColor: colors.card, borderColor: colors.separator },
                    ]}
                    contentContainerStyle={styles.listContent}
                  />
                )}
              </Animated.View>
            )}
          </View>
        ) : (
          <View style={[styles.container, { backgroundColor: canvasBg }]}>
            <View style={[styles.diffToolbar, { backgroundColor: colors.surface, borderBottomColor: colors.separator }]}>
              {renderControlsBar(true)}

              <View style={styles.diffToolbarTop}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={selectedFile.path}
                  onPress={() => {
                    triggerLightHaptic()
                    void handleCopyPath(selectedFile.path)
                  }}
                  style={({ pressed }) => [styles.copyPathButton, pressed && styles.pressed]}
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
                    onPress={() => {
                      triggerLightHaptic()
                      setWrap(current => !current)
                    }}
                    style={({ pressed }) => [
                      styles.wrapIconButton,
                      wrap
                        ? { backgroundColor: colors.primarySoft }
                        : { backgroundColor: colors.surfaceStrong },
                      pressed && styles.pressed,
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
                        triggerLightHaptic()
                        onQuoteToComposer(formatDiffReference(selectedFile.path))
                      }}
                      style={({ pressed }) => [
                        styles.toolbarTonalPill,
                        { backgroundColor: colors.primarySoft },
                        pressed && styles.pressed,
                      ]}
                    >
                      <MessageSquarePlus size={13} color={colors.primary} />
                      <Text style={[styles.toolbarPillText, { color: colors.primary, fontWeight: '600' }]}>
                        {t.tools.changesQuoteShort}
                      </Text>
                    </Pressable>
                  )}
                </View>
              </View>
            </View>

            {diffLoading && (
              <View style={styles.centerNotice}>
                <ActivityIndicator color={colors.primary} />
                <Text style={[styles.noticeText, { color: colors.muted }]}>{t.tools.changesDiffLoading}</Text>
              </View>
            )}

            {!diffLoading && diffError !== undefined && (
              <View style={styles.centerNotice}>
                <Text accessibilityRole="alert" style={[styles.errorText, { color: colors.danger }]}>
                  {diffError}
                </Text>
                <Button label={t.tools.retry} onPress={() => setDiffRevision(v => v + 1)} />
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
                            { backgroundColor: codeSurfaceColor, borderColor: colors.border },
                          ]}
                        >
                          <View
                            style={[
                              styles.hunkHeader,
                              { backgroundColor: codeHeaderColor, borderBottomColor: colors.border },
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
                            {onQuoteToComposer !== undefined && (
                              <Pressable
                                accessibilityRole="button"
                                accessibilityLabel={t.tools.changesQuoteModify}
                                onPress={() => {
                                  triggerLightHaptic()
                                  onQuoteToComposer(formatDiffReference(selectedFile.path, hunkRange))
                                }}
                                style={({ pressed }) => [
                                  styles.hunkQuoteButton,
                                  { backgroundColor: colors.surface, borderColor: colors.border },
                                  pressed && styles.pressed,
                                ]}
                              >
                                <MessageSquarePlus size={12} color={colors.primary} />
                                <Text style={[styles.hunkQuoteText, { color: colors.ink }]} numberOfLines={1}>
                                  {t.tools.changesQuoteShort}
                                </Text>
                              </Pressable>
                            )}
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
          </View>
        )}
      </BlurHeaderFrame>

      {showSelectionBar && selectedFile !== undefined && selectedAnchorLabel !== undefined && (
        <Animated.View
          style={[
            styles.floatingCapsule,
            {
              backgroundColor: colors.surface,
              borderColor: colors.border,
              bottom: Math.max(spacing.sm, insets.bottom + spacing.xs),
              opacity: selectionBarAnim.opacity,
              transform: [{ translateY: selectionBarAnim.translateY }],
            },
            floatingShadow(colors, 'high'),
          ]}
        >
          <View style={styles.selectionHeaderRow}>
            <View style={[styles.selectionAnchorPill, { backgroundColor: colors.primarySoft }]}>
              <Text style={[styles.selectionRefText, { color: colors.primary }]} numberOfLines={1}>
                {selectedAnchorLabel}
              </Text>
            </View>
            <IconButton
              label={t.tools.changesSelectionClear}
              icon={X}
              dense
              onPress={() => {
                triggerLightHaptic()
                setSelection(undefined)
              }}
            />
          </View>
          <View style={styles.selectionActionRow}>
            {onQuoteToComposer !== undefined && selectedReference !== undefined && (
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  triggerLightHaptic()
                  onQuoteToComposer(selectedReference)
                  setSelection(undefined)
                }}
                style={({ pressed }) => [
                  styles.secondaryBarButton,
                  styles.selectionActionButton,
                  { backgroundColor: colors.primarySoft },
                  pressed && styles.pressed,
                ]}
              >
                <MessageSquarePlus size={14} color={colors.primary} />
                <Text style={[styles.secondaryBarButtonText, { color: colors.primary, fontWeight: '600' }]} numberOfLines={1}>
                  {t.tools.changesQuoteShort}
                </Text>
              </Pressable>
            )}
            {onAddReviewComment !== undefined && (
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  triggerLightHaptic()
                  openCreateCommentDrawer()
                }}
                style={({ pressed }) => [
                  styles.primaryBarButton,
                  styles.selectionActionPrimary,
                  { backgroundColor: colors.primary },
                  pressed && styles.pressed,
                ]}
              >
                <MessageSquarePlus size={14} color={onPrimaryColor} />
                <Text style={[styles.primaryBarButtonText, { color: onPrimaryColor }]} numberOfLines={1}>
                  {t.tools.changesAddComment}
                </Text>
              </Pressable>
            )}
          </View>
        </Animated.View>
      )}

      {showDraftBar && (
        <Animated.View
          style={[
            styles.floatingCapsule,
            {
              backgroundColor: colors.surface,
              borderColor: colors.border,
              bottom: Math.max(spacing.sm, insets.bottom + spacing.xs),
              opacity: draftBarAnim.opacity,
              transform: [{ translateY: draftBarAnim.translateY }],
            },
            floatingShadow(colors, 'high'),
          ]}
        >
          <View style={styles.draftBarRow}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${t.tools.changesDraftOpen}: ${t.tools.changesDraftSummary(reviewComments.length, stagedFileCount)}`}
              onPress={() => {
                triggerLightHaptic()
                setDraftDrawerOpen(true)
              }}
              style={({ pressed }) => [
                styles.draftSummaryPill,
                { backgroundColor: colors.surfaceStrong },
                pressed && styles.pressed,
              ]}
            >
              <MessageSquare size={14} color={colors.primary} />
              <Text style={[styles.draftSummaryText, { color: colors.ink }]} numberOfLines={1}>
                {t.tools.changesDraftSummary(reviewComments.length, stagedFileCount)}
              </Text>
              <ChevronUp size={14} color={colors.muted} />
            </Pressable>
            {onSubmitReviewComments !== undefined && (
              <Pressable
                accessibilityRole="button"
                disabled={submittingReview}
                onPress={() => { void handleSubmitReview() }}
                style={({ pressed }) => [
                  styles.primaryBarButton,
                  { backgroundColor: colors.primary },
                  submittingReview && styles.disabledButton,
                  pressed && !submittingReview && styles.pressed,
                ]}
              >
                {submittingReview
                  ? <ActivityIndicator size="small" color={onPrimaryColor} style={{ transform: [{ scale: 0.75 }] }} />
                  : <Send size={14} color={onPrimaryColor} />}
                <Text style={[styles.primaryBarButtonText, { color: onPrimaryColor }]} numberOfLines={1}>
                  {submittingReview ? t.tools.changesSendingReview : t.tools.changesSendReview}
                </Text>
              </Pressable>
            )}
          </View>
        </Animated.View>
      )}

      {commentDrawer !== undefined && (
        <View style={styles.drawerOverlay} pointerEvents="box-none">
          <Animated.View style={[styles.drawerBackdropWrap, { opacity: commentDrawerAnim.opacity }]}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t.common.close}
              style={[styles.drawerBackdrop, { backgroundColor: colors.menuDismiss }]}
              onPress={() => {
                Keyboard.dismiss()
                setCommentDrawer(undefined)
              }}
            />
          </Animated.View>
          <Animated.View
            style={[
              styles.drawerCard,
              {
                backgroundColor: colors.surface,
                borderTopColor: colors.border,
                paddingBottom: Math.max(spacing.md, insets.bottom + spacing.sm),
                opacity: commentDrawerAnim.opacity,
                transform: [{ translateY: commentDrawerAnim.translateY }],
              },
              floatingShadow(colors, 'high'),
            ]}
          >
            <View style={[styles.sheetHandle, { backgroundColor: colors.border }]} />
            <View style={styles.drawerHeader}>
              <Text style={[styles.drawerTitle, { color: colors.ink }]} numberOfLines={1}>
                {commentDrawer.mode === 'create' ? t.tools.changesAddComment : t.tools.changesEditComment}
              </Text>
              <IconButton
                label={t.common.close}
                icon={X}
                dense
                onPress={() => {
                  Keyboard.dismiss()
                  setCommentDrawer(undefined)
                }}
              />
            </View>

            <View style={styles.drawerMetaRow}>
              <Text style={[styles.drawerPath, { color: colors.ink }]} numberOfLines={1} ellipsizeMode="middle">
                {commentDrawer.mode === 'create' ? commentDrawer.path : commentDrawer.comment.path}
              </Text>
              <View style={[styles.inlineTurnBadge, { backgroundColor: colors.primarySoft }]}>
                <Text style={[styles.inlineTurnBadgeText, { color: colors.primary }]} numberOfLines={1}>
                  {formatDiffLineAnchorLabel(commentDrawer.mode === 'create' ? commentDrawer.anchor : commentDrawer.comment.anchor)}
                </Text>
              </View>
              {(commentDrawer.mode === 'create' ? commentDrawer.turnLabel : commentDrawer.comment.turnLabel) !== undefined && (
                <View style={[styles.inlineTurnBadge, { backgroundColor: colors.surfaceStrong }]}>
                  <Text style={[styles.inlineTurnBadgeText, { color: colors.muted }]} numberOfLines={1}>
                    {commentDrawer.mode === 'create' ? commentDrawer.turnLabel : commentDrawer.comment.turnLabel}
                  </Text>
                </View>
              )}
            </View>

            <View style={[styles.snippetPreviewBox, { backgroundColor: codeSurfaceColor, borderColor: colors.border }]}>
              {(commentDrawer.mode === 'create' ? commentDrawer.hunkSnippet : commentDrawer.comment.hunkSnippet)
                .split('\n')
                .slice(0, 4)
                .map((snippetLine, idx) => {
                  const lineColor = snippetLine.startsWith('+')
                    ? colors.success
                    : snippetLine.startsWith('-')
                      ? colors.danger
                      : snippetLine.startsWith('@@')
                        ? colors.muted
                        : colors.ink
                  return (
                    <Text
                      key={idx}
                      style={[styles.snippetPreviewText, { color: lineColor }]}
                      numberOfLines={1}
                    >
                      {snippetLine}
                    </Text>
                  )
                })}
            </View>

            <TextInput
              style={[
                styles.commentInput,
                {
                  backgroundColor: colors.background,
                  borderColor: colors.border,
                  color: colors.ink,
                },
              ]}
              value={commentDrawer.body}
              onChangeText={body => setCommentDrawer(current => (current === undefined ? undefined : { ...current, body }))}
              placeholder={t.tools.changesCommentPlaceholder}
              placeholderTextColor={colors.muted}
              multiline
              autoFocus
              textAlignVertical="top"
            />

            <View style={styles.drawerFooter}>
              {commentDrawer.mode === 'edit' && onDeleteReviewComment !== undefined ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    Keyboard.dismiss()
                    onDeleteReviewComment(commentDrawer.comment.id)
                    setCommentDrawer(undefined)
                  }}
                  style={({ pressed }) => [
                    styles.secondaryBarButton,
                    { backgroundColor: colors.dangerSoft },
                    pressed && styles.pressed,
                  ]}
                >
                  <Trash2 size={14} color={colors.danger} />
                  <Text style={[styles.secondaryBarButtonText, { color: colors.danger, fontWeight: '600' }]}>
                    {t.tools.changesCommentDelete}
                  </Text>
                </Pressable>
              ) : (
                <View />
              )}

              <View style={styles.drawerFooterRight}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    Keyboard.dismiss()
                    setCommentDrawer(undefined)
                  }}
                  style={({ pressed }) => [
                    styles.ghostBarButton,
                    pressed && styles.pressed,
                  ]}
                >
                  <Text style={[styles.secondaryBarButtonText, { color: colors.muted }]}>
                    {t.common.cancel}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={commentDrawer.body.trim().length === 0}
                  onPress={handleSaveComment}
                  style={({ pressed }) => [
                    styles.primaryBarButton,
                    { backgroundColor: colors.primary },
                    commentDrawer.body.trim().length === 0 && styles.disabledButton,
                    pressed && commentDrawer.body.trim().length > 0 && styles.pressed,
                  ]}
                >
                  <Check size={14} color={onPrimaryColor} />
                  <Text style={[styles.primaryBarButtonText, { color: onPrimaryColor }]}>
                    {t.tools.changesCommentSave}
                  </Text>
                </Pressable>
              </View>
            </View>
          </Animated.View>
        </View>
      )}

      {draftDrawerOpen && (
        <View style={styles.drawerOverlay} pointerEvents="box-none">
          <Animated.View style={[styles.drawerBackdropWrap, { opacity: draftDrawerAnim.opacity }]}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t.common.close}
              style={[styles.drawerBackdrop, { backgroundColor: colors.menuDismiss }]}
              onPress={() => setDraftDrawerOpen(false)}
            />
          </Animated.View>
          <Animated.View
            style={[
              styles.drawerCard,
              {
                backgroundColor: colors.surface,
                borderTopColor: colors.border,
                paddingBottom: Math.max(spacing.md, insets.bottom + spacing.sm),
                opacity: draftDrawerAnim.opacity,
                transform: [{ translateY: draftDrawerAnim.translateY }],
              },
              floatingShadow(colors, 'high'),
            ]}
          >
            <View style={[styles.sheetHandle, { backgroundColor: colors.border }]} />
            <View style={styles.drawerHeader}>
              <Text style={[styles.drawerTitle, { color: colors.ink }]} numberOfLines={1}>
                {t.tools.changesDraftTitle(reviewComments.length)}
              </Text>
              <View style={styles.drawerHeaderRight}>
                {onClearReviewComments !== undefined && (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      onClearReviewComments()
                      setDraftDrawerOpen(false)
                    }}
                    style={({ pressed }) => [
                      styles.clearDraftButton,
                      { backgroundColor: colors.dangerSoft },
                      pressed && styles.pressed,
                    ]}
                  >
                    <Text style={[styles.clearDraftText, { color: colors.danger }]}>
                      {t.tools.changesDraftClearAll}
                    </Text>
                  </Pressable>
                )}
                <IconButton
                  label={t.common.close}
                  icon={X}
                  dense
                  onPress={() => setDraftDrawerOpen(false)}
                />
              </View>
            </View>

            <ScrollView style={styles.draftList} contentContainerStyle={styles.draftListContent}>
              {reviewComments.map(comment => (
                <View
                  key={comment.id}
                  style={[
                    styles.draftItemCard,
                    { backgroundColor: colors.background, borderColor: colors.border },
                  ]}
                >
                  <View style={styles.draftItemTop}>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => openEditCommentDrawer(comment)}
                      style={styles.draftItemMain}
                    >
                      <View style={styles.drawerMetaRow}>
                        <Text style={[styles.drawerPath, { color: colors.ink }]} numberOfLines={1} ellipsizeMode="middle">
                          {comment.path}
                        </Text>
                        <View style={[styles.inlineTurnBadge, { backgroundColor: colors.primarySoft }]}>
                          <Text style={[styles.inlineTurnBadgeText, { color: colors.primary }]} numberOfLines={1}>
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
                      <Text style={[styles.draftItemBody, { color: colors.ink }]}>
                        {comment.body}
                      </Text>
                    </Pressable>
                    <View style={styles.draftItemActions}>
                      <IconButton
                        label={t.tools.changesEditComment}
                        icon={Pencil}
                        dense
                        onPress={() => openEditCommentDrawer(comment)}
                      />
                      {onDeleteReviewComment !== undefined && (
                        <IconButton
                          label={t.tools.changesCommentDelete}
                          icon={Trash2}
                          dense
                          tint={colors.danger}
                          onPress={() => onDeleteReviewComment(comment.id)}
                        />
                      )}
                    </View>
                  </View>
                </View>
              ))}
            </ScrollView>

            <View style={styles.drawerFooterRight}>
              {(onInsertToComposer !== undefined || onQuoteToComposer !== undefined) && (
                <Pressable
                  accessibilityRole="button"
                  onPress={handleInsertDraftToComposer}
                  style={({ pressed }) => [
                    styles.secondaryBarButton,
                    { backgroundColor: colors.surfaceStrong },
                    pressed && styles.pressed,
                  ]}
                >
                  <MessageSquarePlus size={14} color={colors.ink} />
                  <Text style={[styles.secondaryBarButtonText, { color: colors.ink }]}>
                    {t.tools.changesInsertToComposer}
                  </Text>
                </Pressable>
              )}
              {onSubmitReviewComments !== undefined && (
                <Pressable
                  accessibilityRole="button"
                  disabled={submittingReview}
                  onPress={() => { void handleSubmitReview() }}
                  style={({ pressed }) => [
                    styles.primaryBarButton,
                    { backgroundColor: colors.primary },
                    submittingReview && styles.disabledButton,
                    pressed && !submittingReview && styles.pressed,
                  ]}
                >
                  {submittingReview
                    ? <ActivityIndicator size="small" color={onPrimaryColor} style={{ transform: [{ scale: 0.75 }] }} />
                    : <Send size={14} color={onPrimaryColor} />}
                  <Text style={[styles.primaryBarButtonText, { color: onPrimaryColor }]}>
                    {submittingReview ? t.tools.changesSendingReview : t.tools.changesSendReview}
                  </Text>
                </Pressable>
              )}
            </View>
          </Animated.View>
        </View>
      )}

      {turnDrawerOpen && turnsResult?.isGitRepo && turnsResult.turns.length > 0 && (
        <View style={styles.drawerOverlay} pointerEvents="box-none">
          <Animated.View style={[styles.drawerBackdropWrap, { opacity: turnDrawerAnim.opacity }]}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t.common.close}
              style={[styles.drawerBackdrop, { backgroundColor: colors.menuDismiss }]}
              onPress={() => setTurnDrawerOpen(false)}
            />
          </Animated.View>
          <Animated.View
            style={[
              styles.drawerCard,
              {
                backgroundColor: colors.surface,
                borderTopColor: colors.border,
                paddingBottom: Math.max(spacing.md, insets.bottom + spacing.sm),
                opacity: turnDrawerAnim.opacity,
                transform: [{ translateY: turnDrawerAnim.translateY }],
              },
              floatingShadow(colors, 'high'),
            ]}
          >
            <View style={[styles.sheetHandle, { backgroundColor: colors.border }]} />
            <View style={styles.drawerHeader}>
              <View style={styles.turnDrawerHeaderLeft}>
                <Text style={[styles.drawerTitle, { color: colors.ink }]} numberOfLines={1}>
                  {t.tools.changesSelectTurn}
                </Text>
                <View style={[styles.turnDrawerCountPill, { backgroundColor: colors.surfaceStrong }]}>
                  <Text style={[styles.turnDrawerCountText, { color: colors.muted }]}>
                    {turnsResult.turns.length}
                  </Text>
                </View>
              </View>
              <IconButton
                label={t.common.close}
                icon={X}
                dense
                onPress={() => setTurnDrawerOpen(false)}
              />
            </View>

            <ScrollView style={styles.turnDrawerList} contentContainerStyle={styles.turnDrawerListContent}>
              {orderedTurns.map(turn => {
                const active = turn.turnId === effectiveTurnId
                return (
                  <Pressable
                    key={turn.turnId}
                    accessibilityRole="button"
                    accessibilityLabel={t.tools.changesTurnPill(turn.turnIndex, turn.totalAdditions, turn.totalDeletions)}
                    accessibilityState={{ selected: active }}
                    onPress={() => handleTurnSelect(turn)}
                    style={({ pressed }) => [
                      styles.turnDrawerRow,
                      {
                        backgroundColor: active ? colors.primarySoft : colors.background,
                        borderColor: active ? colors.primary : colors.separator,
                        borderWidth: active ? 1 : StyleSheet.hairlineWidth,
                      },
                      pressed && styles.pressed,
                    ]}
                  >
                    <View style={styles.turnDrawerRowMain}>
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.turnDrawerRowTitle,
                          { color: active ? colors.primary : colors.ink },
                        ]}
                      >
                        {t.tools.changesTurnLabel(turn.turnIndex)}
                      </Text>
                      <Text style={[styles.turnDrawerRowMeta, { color: colors.muted }]} numberOfLines={1}>
                        {t.tools.changesSummary(turn.totalFiles)}
                      </Text>
                    </View>
                    <View style={styles.turnDrawerRowRight}>
                      {(turn.totalAdditions > 0 || turn.totalDeletions > 0) && (
                        <View style={styles.turnTriggerStats}>
                          {turn.totalAdditions > 0 && (
                            <Text style={[styles.turnTriggerStat, { color: colors.success }]}>+{turn.totalAdditions}</Text>
                          )}
                          {turn.totalDeletions > 0 && (
                            <Text style={[styles.turnTriggerStat, { color: colors.danger }]}>-{turn.totalDeletions}</Text>
                          )}
                        </View>
                      )}
                      <View style={styles.turnDrawerCheckSlot}>
                        {active && <Check size={16} color={colors.primary} strokeWidth={2.4} />}
                      </View>
                    </View>
                  </Pressable>
                )
              })}
            </ScrollView>
          </Animated.View>
        </View>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  heroHeaderSurface: {
    paddingHorizontal: spacing.md,
    paddingTop: 2,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  heroTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    paddingBottom: 6,
  },
  heroTitle: {
    ...type.title,
    fontSize: 28,
    lineHeight: 34,
    letterSpacing: -0.6,
    flexShrink: 1,
  },
  branchPill: {
    height: 26,
    maxWidth: 160,
    paddingHorizontal: 9,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    flexShrink: 0,
  },
  branchPillText: {
    fontFamily: monoFontFamily,
    fontSize: 11.5,
    fontWeight: '500',
    flexShrink: 1,
    includeFontPadding: false,
  },
  controlsBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: spacing.xs,
    paddingTop: 2,
    paddingBottom: 10,
  },
  controlsBarCompact: {
    paddingTop: 0,
    paddingBottom: 2,
  },
  modeCapsuleTrack: {
    position: 'relative',
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    padding: 3,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  modeCapsuleOption: {
    height: 28,
    paddingHorizontal: 13,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 1,
  },
  modeCapsuleLabel: {
    fontSize: 13,
    lineHeight: 16,
    fontWeight: '500',
    includeFontPadding: false,
  },
  modeCapsuleLabelActive: {
    fontWeight: '600',
  },
  modeCapsuleIndicator: {
    position: 'absolute',
    top: 3,
    bottom: 3,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  turnTriggerPill: {
    height: 34,
    paddingHorizontal: 12,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    flexShrink: 0,
  },
  turnTriggerText: {
    fontSize: 13,
    lineHeight: 16,
    fontWeight: '600',
    includeFontPadding: false,
  },
  turnTriggerStats: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  turnTriggerStat: {
    fontFamily: monoFontFamily,
    fontSize: 11.5,
    fontWeight: '600',
    ...tabularNumsStyle,
    includeFontPadding: false,
  },
  sectionHeaderBlock: {
    paddingHorizontal: spacing.md,
    paddingTop: 14,
    paddingBottom: 8,
    gap: spacing.xs,
  },
  sectionMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    minHeight: 28,
  },
  sectionSummaryLeft: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  sectionSummaryText: {
    ...type.caption,
    fontSize: 12.5,
    fontWeight: '500',
    flexShrink: 1,
  },
  sectionStats: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    flexShrink: 0,
  },
  sectionStatAdd: {
    fontFamily: monoFontFamily,
    fontSize: 12,
    fontWeight: '600',
    ...tabularNumsStyle,
    includeFontPadding: false,
  },
  sectionStatDel: {
    fontFamily: monoFontFamily,
    fontSize: 12,
    fontWeight: '600',
    ...tabularNumsStyle,
    includeFontPadding: false,
  },
  summaryStats: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
  },
  scopeMiniTrack: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 2,
    gap: 1,
    ...continuousRadius(9),
    flexShrink: 0,
  },
  scopeMiniPill: {
    height: 24,
    paddingHorizontal: 9,
    ...continuousRadius(7),
    alignItems: 'center',
    justifyContent: 'center',
  },
  scopeMiniText: {
    fontSize: 12,
    lineHeight: 15,
    fontWeight: '500',
    includeFontPadding: false,
  },
  scopeMiniTextActive: {
    fontWeight: '600',
  },
  banner: {
    ...continuousRadius(radius.sm),
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  bannerText: {
    ...type.caption,
    lineHeight: 17,
  },
  listContent: {
    flexGrow: 0,
  },
  insetListCard: {
    flexGrow: 0,
    flexShrink: 1,
    marginHorizontal: spacing.md,
    ...continuousRadius(16),
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  fileRow: {
    position: 'relative',
    minHeight: 58,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  fileRowSeparator: {
    position: 'absolute',
    left: 52,
    right: 0,
    bottom: 0,
    height: StyleSheet.hairlineWidth,
  },
  statusBadge: {
    width: 26,
    height: 26,
    ...continuousRadius(8),
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  statusBadgeText: {
    fontFamily: monoFontFamily,
    fontSize: 12,
    fontWeight: '700',
    includeFontPadding: false,
  },
  fileCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  fileNameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  fileName: {
    ...type.smallStrong,
    fontSize: 14.5,
    letterSpacing: -0.15,
    flexShrink: 1,
  },
  stagedTag: {
    borderRadius: 4,
    paddingHorizontal: 5,
    paddingVertical: 1,
    flexShrink: 0,
  },
  stagedTagText: {
    fontSize: 10,
    lineHeight: 14,
    fontWeight: '600',
    includeFontPadding: false,
  },
  fileCommentBadge: {
    borderRadius: radius.pill,
    paddingHorizontal: 6,
    paddingVertical: 2,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    flexShrink: 0,
  },
  fileCommentBadgeText: {
    fontSize: 10,
    lineHeight: 12,
    fontWeight: '700',
    includeFontPadding: false,
  },
  fileDir: {
    ...type.caption,
    fontSize: 12,
  },
  fileStats: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
  },
  statAdd: {
    fontFamily: monoFontFamily,
    fontSize: 12.5,
    fontWeight: '600',
    ...tabularNumsStyle,
    includeFontPadding: false,
  },
  statDel: {
    fontFamily: monoFontFamily,
    fontSize: 12.5,
    fontWeight: '600',
    ...tabularNumsStyle,
    includeFontPadding: false,
  },
  binTag: {
    borderRadius: 4,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  binTagText: {
    fontFamily: monoFontFamily,
    fontSize: 11,
    fontWeight: '600',
    includeFontPadding: false,
  },
  centerNotice: {
    padding: spacing.xl,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
  },
  noticeText: {
    ...type.small,
    textAlign: 'center',
  },
  errorText: {
    ...type.small,
    textAlign: 'center',
  },
  emptyWrap: {
    paddingVertical: spacing.xxxl,
    paddingHorizontal: spacing.xl,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
  },
  emptyIconBox: {
    width: 52,
    height: 52,
    borderRadius: radius.lg,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emptyTitle: {
    ...type.smallStrong,
    textAlign: 'center',
  },
  diffToolbar: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    gap: spacing.xs,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  diffToolbarTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.xs,
    minHeight: 32,
  },
  diffRightControls: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
  },
  copyPathButton: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingVertical: 2,
  },
  diffPathText: {
    fontFamily: monoFontFamily,
    fontSize: 12,
    flexShrink: 1,
    includeFontPadding: false,
  },
  wrapIconButton: {
    width: 30,
    height: 30,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  toolbarTonalPill: {
    height: 30,
    paddingHorizontal: 10,
    borderRadius: radius.pill,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  toolbarPillText: {
    ...type.caption,
    fontSize: 12,
  },
  diffScrollContent: {
    padding: spacing.sm,
    gap: spacing.sm,
  },
  hunksStack: {
    gap: spacing.sm,
  },
  hunkCard: {
    ...continuousRadius(radius.md),
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  hunkHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  hunkHeaderMeta: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  hunkRangeText: {
    fontFamily: monoFontFamily,
    fontSize: 12,
    fontWeight: '700',
    includeFontPadding: false,
  },
  hunkContextText: {
    fontFamily: monoFontFamily,
    fontSize: 11,
    includeFontPadding: false,
  },
  hunkQuoteButton: {
    height: 26,
    paddingHorizontal: 9,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    flexShrink: 0,
  },
  hunkQuoteText: {
    fontSize: 11.5,
    fontWeight: '600',
    includeFontPadding: false,
  },
  horizontalScrollContent: {
    minWidth: '100%',
  },
  linesWrap: {
    width: '100%',
  },
  linesNoWrap: {
    minWidth: '100%',
  },
  diffLineRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    borderLeftWidth: 2,
    paddingVertical: 2,
    paddingRight: spacing.xs,
  },
  lineNumSingle: {
    width: 38,
    paddingRight: 6,
    textAlign: 'right',
    fontFamily: monoFontFamily,
    fontSize: 11,
    lineHeight: 19,
    flexShrink: 0,
    includeFontPadding: false,
  },
  lineNumDual: {
    width: 36,
    paddingRight: 6,
    textAlign: 'right',
    fontFamily: monoFontFamily,
    fontSize: 11,
    lineHeight: 19,
    flexShrink: 0,
    includeFontPadding: false,
  },
  sigilCol: {
    width: 14,
    textAlign: 'center',
    fontFamily: monoFontFamily,
    fontSize: 12,
    lineHeight: 19,
    fontWeight: '700',
    flexShrink: 0,
    includeFontPadding: false,
  },
  diffCodeText: {
    fontFamily: monoFontFamily,
    fontSize: 12.5,
    lineHeight: 19,
    includeFontPadding: false,
  },
  diffCodeWrap: {
    flex: 1,
    flexShrink: 1,
  },
  diffCodeNoWrap: {
    flexShrink: 0,
  },
  metaLineText: {
    fontStyle: 'italic',
  },
  inlineCommentsStack: {
    paddingHorizontal: spacing.xs,
    paddingVertical: spacing.xs,
    gap: spacing.xs,
  },
  inlineCommentCard: {
    ...continuousRadius(10),
    borderWidth: StyleSheet.hairlineWidth,
    borderLeftWidth: 3,
    paddingHorizontal: 12,
    paddingVertical: 9,
    gap: 5,
  },
  inlineCommentHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.xs,
  },
  inlineCommentMeta: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  inlineAnchorBadge: {
    borderRadius: radius.pill,
    paddingHorizontal: 7,
    paddingVertical: 2,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  inlineCommentAnchor: {
    fontFamily: monoFontFamily,
    fontSize: 11,
    fontWeight: '700',
    includeFontPadding: false,
  },
  inlineTurnBadge: {
    borderRadius: radius.pill,
    paddingHorizontal: 6,
    paddingVertical: 1,
    flexShrink: 0,
  },
  inlineTurnBadgeText: {
    fontSize: 10.5,
    lineHeight: 14,
    fontWeight: '600',
    includeFontPadding: false,
  },
  inlineCommentBody: {
    ...type.small,
    lineHeight: 19,
  },
  floatingCapsule: {
    position: 'absolute',
    left: spacing.sm,
    right: spacing.sm,
    ...continuousRadius(18),
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 8,
  },
  selectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.xs,
  },
  selectionAnchorPill: {
    borderRadius: radius.pill,
    paddingHorizontal: 9,
    paddingVertical: 3,
    flexShrink: 1,
  },
  selectionRefText: {
    fontFamily: monoFontFamily,
    fontSize: 11.5,
    fontWeight: '700',
    includeFontPadding: false,
  },
  selectionActionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  selectionActionButton: {
    flex: 1,
    justifyContent: 'center',
  },
  selectionActionPrimary: {
    flex: 1.25,
    justifyContent: 'center',
  },
  draftBarRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  draftSummaryPill: {
    flex: 1,
    minWidth: 0,
    minHeight: 36,
    paddingHorizontal: 11,
    borderRadius: radius.pill,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  draftSummaryText: {
    ...type.smallStrong,
    flex: 1,
    flexShrink: 1,
    minWidth: 0,
  },
  ghostBarButton: {
    minHeight: 36,
    paddingHorizontal: 12,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryBarButton: {
    minHeight: 36,
    paddingHorizontal: 12,
    borderRadius: radius.pill,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  secondaryBarButtonText: {
    ...type.caption,
    fontSize: 13,
    fontWeight: '500',
  },
  primaryBarButton: {
    minHeight: 36,
    paddingHorizontal: 15,
    borderRadius: radius.pill,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
  },
  primaryBarButtonText: {
    ...type.caption,
    fontSize: 13,
    fontWeight: '600',
  },
  disabledButton: {
    opacity: 0.45,
  },
  drawerOverlay: {
    ...StyleSheet.absoluteFill,
    justifyContent: 'flex-end',
    zIndex: 20,
  },
  drawerBackdropWrap: {
    ...StyleSheet.absoluteFill,
  },
  drawerBackdrop: {
    ...StyleSheet.absoluteFill,
  },
  drawerCard: {
    maxHeight: '85%',
    borderTopLeftRadius: radius.xl,
    borderTopRightRadius: radius.xl,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.md,
    paddingTop: spacing.xs,
    paddingBottom: spacing.md,
    gap: spacing.sm,
  },
  sheetHandle: {
    alignSelf: 'center',
    width: 36,
    height: 4,
    borderRadius: 2,
    marginBottom: 2,
  },
  drawerHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  drawerHeaderRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  drawerTitle: {
    ...type.bodyStrong,
    flex: 1,
    minWidth: 0,
  },
  drawerMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  drawerPath: {
    fontFamily: monoFontFamily,
    fontSize: 12,
    fontWeight: '600',
    flexShrink: 1,
    includeFontPadding: false,
  },
  snippetPreviewBox: {
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    maxHeight: 88,
  },
  snippetPreviewText: {
    fontFamily: monoFontFamily,
    fontSize: 11,
    lineHeight: 16,
  },
  commentInput: {
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
    minHeight: 88,
    maxHeight: 150,
    ...type.small,
    lineHeight: 20,
  },
  drawerFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  drawerFooterRight: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    flexWrap: 'wrap',
    gap: spacing.xs,
    marginLeft: 'auto',
  },
  clearDraftButton: {
    minHeight: 30,
    paddingHorizontal: 10,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  clearDraftText: {
    ...type.caption,
    fontWeight: '600',
  },
  draftList: {
    maxHeight: 280,
  },
  draftListContent: {
    gap: spacing.xs,
    paddingBottom: spacing.xxs,
  },
  draftItemCard: {
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.sm,
  },
  draftItemTop: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.xs,
  },
  draftItemMain: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  draftItemBody: {
    ...type.small,
    lineHeight: 19,
  },
  draftItemActions: {
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 0,
  },
  turnDrawerHeaderLeft: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  turnDrawerCountPill: {
    minWidth: 22,
    height: 20,
    paddingHorizontal: 7,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  turnDrawerCountText: {
    fontFamily: monoFontFamily,
    fontSize: 11,
    fontWeight: '600',
    ...tabularNumsStyle,
    includeFontPadding: false,
  },
  turnDrawerList: {
    maxHeight: 340,
  },
  turnDrawerListContent: {
    gap: spacing.xs,
    paddingBottom: spacing.xxs,
  },
  turnDrawerRow: {
    ...continuousRadius(12),
    paddingHorizontal: 14,
    paddingVertical: 11,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  turnDrawerRowMain: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  turnDrawerRowTitle: {
    ...type.smallStrong,
    fontSize: 14.5,
  },
  turnDrawerRowMeta: {
    ...type.caption,
    fontSize: 12,
  },
  turnDrawerRowRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    flexShrink: 0,
  },
  turnDrawerCheckSlot: {
    width: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pressed: {
    opacity: 0.72,
  },
})
