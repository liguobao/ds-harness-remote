import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Keyboard } from 'react-native'
import * as Clipboard from 'expo-clipboard'
import type {
  WorkspaceGitFileEntry,
  WorkspaceGitTurnSummary,
} from '@ds-harness-remote/protocol'
import {
  formatDiffLineAnchorLabel,
  formatDiffReference,
  formatDiffReviewPrompt,
  resolveSelectedDiffAnchor,
  type DiffReviewComment,
  type ParsedDiffHunk,
} from '../../lib/unified-diff'
import { strings as t } from '../../locales/i18n'
import { triggerLightHaptic } from '../../ui/haptics'
import {
  EMPTY_COMMENTS,
  mapCommentsToHunks,
  resolveBackDismissalStep,
  type BackDismissalSource,
  type ChangesViewMode,
  type CommentDrawerState,
  type LineSelection,
} from './model'

const COPY_FEEDBACK_MS = 1_800

export interface UseChangesReviewStateParams {
  sessionId: string
  turnsSupported: boolean
  initialTurnId?: string
  effectiveMode: ChangesViewMode
  activeTurn?: WorkspaceGitTurnSummary
  effectiveTurnId?: string
  selectedFile?: WorkspaceGitFileEntry
  diffContextKey?: string
  allHunks: readonly ParsedDiffHunk[]
  isSelectedDeleted: boolean
  reviewComments: readonly DiffReviewComment[]
  onClose: () => void
  onRegisterBackHandler?: (handler: (() => boolean) | undefined) => void
  onQuoteToComposer?: (reference: string) => void
  onInsertToComposer?: (prompt: string) => void
  onAddReviewComment?: (draft: Omit<DiffReviewComment, 'id' | 'createdAt'>) => void
  onUpdateReviewComment?: (id: string, body: string) => void
  onSubmitReviewComments?: (prompt: string) => Promise<boolean> | boolean | void
  onClearSelectedFile: () => void
}

export function useChangesReviewState({
  sessionId,
  turnsSupported,
  initialTurnId,
  effectiveMode,
  activeTurn,
  effectiveTurnId,
  selectedFile,
  diffContextKey,
  allHunks,
  isSelectedDeleted,
  reviewComments,
  onClose,
  onRegisterBackHandler,
  onQuoteToComposer,
  onInsertToComposer,
  onAddReviewComment,
  onUpdateReviewComment,
  onSubmitReviewComments,
  onClearSelectedFile,
}: UseChangesReviewStateParams) {
  const [wrap, setWrap] = useState(true)
  const [copiedPath, setCopiedPath] = useState(false)
  const [selection, setSelection] = useState<LineSelection>()
  const [commentDrawer, setCommentDrawer] = useState<CommentDrawerState>()
  const [draftDrawerOpen, setDraftDrawerOpen] = useState(false)
  const [turnDrawerOpen, setTurnDrawerOpen] = useState(false)
  const [submittingReview, setSubmittingReview] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const clearCopyTimer = useCallback(() => {
    if (copyTimerRef.current !== undefined) {
      clearTimeout(copyTimerRef.current)
      copyTimerRef.current = undefined
    }
  }, [])

  useEffect(() => clearCopyTimer, [clearCopyTimer])

  useEffect(() => {
    clearCopyTimer()
    setSelection(undefined)
    setCopiedPath(false)
    setCommentDrawer(undefined)
    setDraftDrawerOpen(false)
    setTurnDrawerOpen(false)
    setSubmittingReview(false)
  }, [sessionId, turnsSupported, initialTurnId, clearCopyTimer])

  const selectedPath = selectedFile?.path
  useEffect(() => {
    clearCopyTimer()
    setSelection(undefined)
    setCopiedPath(false)
  }, [sessionId, effectiveMode, effectiveTurnId, selectedPath, diffContextKey, clearCopyTimer])

  useEffect(() => {
    if (reviewComments.length === 0 && draftDrawerOpen) {
      setDraftDrawerOpen(false)
    }
  }, [reviewComments.length, draftDrawerOpen])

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

  const dismissBackStep = useCallback((source: BackDismissalSource): boolean => {
    const step = resolveBackDismissalStep({
      commentDrawerOpen: commentDrawer !== undefined,
      draftDrawerOpen,
      turnDrawerOpen,
      hasSelection: selection !== undefined,
      hasSelectedFile: selectedFile !== undefined,
      source,
    })
    switch (step) {
      case 'commentDrawer':
        Keyboard.dismiss()
        setCommentDrawer(undefined)
        return true
      case 'draftDrawer':
        setDraftDrawerOpen(false)
        return true
      case 'turnDrawer':
        setTurnDrawerOpen(false)
        return true
      case 'selection':
        setSelection(undefined)
        return true
      case 'selectedFile':
        onClearSelectedFile()
        setSelection(undefined)
        return true
      case 'close':
        return false
    }
  }, [commentDrawer, draftDrawerOpen, onClearSelectedFile, selectedFile, selection, turnDrawerOpen])

  const handleHardwareBack = useCallback(
    () => dismissBackStep('hardware'),
    [dismissBackStep],
  )

  useEffect(() => {
    if (onRegisterBackHandler === undefined) return
    onRegisterBackHandler(handleHardwareBack)
    return () => onRegisterBackHandler(undefined)
  }, [handleHardwareBack, onRegisterBackHandler])

  const handleBack = useCallback(() => {
    if (!dismissBackStep('header')) {
      onClose()
    }
  }, [dismissBackStep, onClose])

  const handleCopyPath = useCallback(async (filePath: string) => {
    try {
      await Clipboard.setStringAsync(filePath)
      setCopiedPath(true)
      clearCopyTimer()
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = undefined
        setCopiedPath(false)
      }, COPY_FEEDBACK_MS)
    } catch {
      // Ignore clipboard failures on restricted devices.
    }
  }, [clearCopyTimer])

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

  const openTurnDrawer = useCallback(() => {
    triggerLightHaptic()
    setDraftDrawerOpen(false)
    setCommentDrawer(undefined)
    setTurnDrawerOpen(true)
  }, [])

  const closeCommentDrawer = useCallback(() => {
    Keyboard.dismiss()
    setCommentDrawer(undefined)
  }, [])

  const updateCommentDrawerBody = useCallback((body: string) => {
    setCommentDrawer(current => (current === undefined ? undefined : { ...current, body }))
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

  const clearSelection = useCallback(() => {
    setSelection(undefined)
  }, [])

  const toggleWrap = useCallback(() => {
    triggerLightHaptic()
    setWrap(current => !current)
  }, [])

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

  return {
    wrap,
    copiedPath,
    selection,
    commentDrawer,
    draftDrawerOpen,
    turnDrawerOpen,
    submittingReview,
    selectedAnchorInfo,
    selectedAnchorLabel,
    selectedReference,
    hunkCommentsMap,
    fileCommentCounts,
    stagedFileCount,
    showSelectionBar,
    showDraftBar,
    hasBottomBar,
    setDraftDrawerOpen,
    setTurnDrawerOpen,
    handleBack,
    handleCopyPath,
    handleToggleLine,
    openCreateCommentDrawer,
    openEditCommentDrawer,
    openTurnDrawer,
    closeCommentDrawer,
    updateCommentDrawerBody,
    handleSaveComment,
    handleSubmitReview,
    handleInsertDraftToComposer,
    clearSelection,
    toggleWrap,
  }
}
