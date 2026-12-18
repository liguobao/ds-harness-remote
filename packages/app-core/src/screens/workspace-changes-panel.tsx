import { useCallback, type ReactNode } from 'react'
import { View } from 'react-native'
import { RefreshCw } from 'lucide-react-native'
import type { WorkspaceGitScope, WorkspaceGitTurnSummary } from '@ds-harness-remote/protocol'
import type { DiffReviewComment } from '../lib/unified-diff'
import { strings as t } from '../locales/i18n'
import { BlurHeaderFrame, IconButton, TopBar } from '../ui/components'
import { triggerSelectionHaptic } from '../ui/haptics'
import { useReduceMotion } from '../ui/use-reduce-motion'
import { ChangesControlsBar } from './workspace-changes/changes-controls-bar'
import { ChangesDiffViewer } from './workspace-changes/changes-diff-viewer'
import { useContentTransition } from './workspace-changes/changes-drawer-shell'
import { ChangesDrawers } from './workspace-changes/changes-drawers'
import { ChangesFileList } from './workspace-changes/changes-file-list'
import { ChangesFloatingBars } from './workspace-changes/changes-floating-bars'
import { EMPTY_COMMENTS, fileBasename, type ChangesViewMode } from './workspace-changes/model'
import { styles } from './workspace-changes/styles'
import { useChangesReviewState } from './workspace-changes/use-changes-review-state'
import { useWorkspaceGitData } from './workspace-changes/use-workspace-git-data'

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
  const reduceMotion = useReduceMotion()
  const git = useWorkspaceGitData({ sessionId, initialTurnId, turnsSupported })
  const review = useChangesReviewState({
    sessionId,
    turnsSupported,
    initialTurnId,
    effectiveMode: git.effectiveMode,
    activeTurn: git.activeTurn,
    effectiveTurnId: git.effectiveTurnId,
    selectedFile: git.selectedFile,
    diffContextKey: git.diffContextKey,
    allHunks: git.allHunks,
    isSelectedDeleted: git.isSelectedDeleted,
    reviewComments,
    onClose,
    onRegisterBackHandler,
    onQuoteToComposer,
    onInsertToComposer,
    onAddReviewComment,
    onUpdateReviewComment,
    onSubmitReviewComments,
    onClearSelectedFile: git.clearSelectedFile,
  })

  const viewKey = `${git.effectiveMode}:${git.effectiveTurnId ?? ''}:${git.scope}:${git.selectedFile?.path ?? ''}`
  const { contentFade, contentShift } = useContentTransition(viewKey, reduceMotion)

  const { selectMode, selectTurn, selectScope } = git
  const {
    clearSelection,
    setTurnDrawerOpen,
    setDraftDrawerOpen,
    handleCopyPath: copyPath,
    handleSubmitReview: submitReview,
  } = review

  const handleModeChange = useCallback((nextMode: ChangesViewMode) => {
    if (!selectMode(nextMode)) return
    triggerSelectionHaptic()
    clearSelection()
    setTurnDrawerOpen(false)
  }, [clearSelection, selectMode, setTurnDrawerOpen])

  const handleTurnSelect = useCallback((turn: WorkspaceGitTurnSummary) => {
    triggerSelectionHaptic()
    setTurnDrawerOpen(false)
    clearSelection()
    selectTurn(turn)
  }, [clearSelection, selectTurn, setTurnDrawerOpen])

  const handleScopeChange = useCallback((nextScope: WorkspaceGitScope) => {
    if (!selectScope(nextScope)) return
    triggerSelectionHaptic()
    clearSelection()
  }, [clearSelection, selectScope])

  const handleQuoteSelection = useCallback((reference: string) => {
    onQuoteToComposer?.(reference)
    clearSelection()
  }, [clearSelection, onQuoteToComposer])

  const handleCopyPath = useCallback((filePath: string) => {
    void copyPath(filePath)
  }, [copyPath])

  const handleSubmitReview = useCallback(() => {
    void submitReview()
  }, [submitReview])

  const handleCloseDraftDrawer = useCallback(() => {
    setDraftDrawerOpen(false)
  }, [setDraftDrawerOpen])

  const handleOpenDraftDrawer = useCallback(() => {
    setDraftDrawerOpen(true)
  }, [setDraftDrawerOpen])

  const handleCloseTurnDrawer = useCallback(() => {
    setTurnDrawerOpen(false)
  }, [setTurnDrawerOpen])

  const canSelectLines = onQuoteToComposer !== undefined || onAddReviewComment !== undefined
  const controlsBar = turnsSupported ? (
    <ChangesControlsBar
      turnsSupported={turnsSupported}
      effectiveMode={git.effectiveMode}
      turnsResult={git.turnsResult}
      activeTurn={git.activeTurn}
      turnDrawerOpen={review.turnDrawerOpen}
      reduceMotion={reduceMotion}
      compact={git.selectedFile !== undefined}
      onModeChange={handleModeChange}
      onOpenTurnDrawer={review.openTurnDrawer}
    />
  ) : null

  return (
    <View style={styles.container}>
      <BlurHeaderFrame
        inset
        header={
          <View>
            <TopBar
              title={git.selectedFile ? fileBasename(git.selectedFile.path) : t.tools.changes}
              subtitle={git.selectedFile === undefined ? git.branchLabel : undefined}
              centered
              titleLines={1}
              onBack={review.handleBack}
              action={
                <IconButton
                  label={t.tools.refresh}
                  icon={RefreshCw}
                  onPress={git.refresh}
                  disabled={git.refreshBusy}
                />
              }
            />
            {headerAccessory}
          </View>
        }
      >
        {git.selectedFile === undefined ? (
          <ChangesFileList
            controlsBar={controlsBar}
            effectiveMode={git.effectiveMode}
            scope={git.scope}
            status={git.status}
            turnsResult={git.turnsResult}
            activeTurn={git.activeTurn}
            effectiveTurnId={git.effectiveTurnId}
            listLoading={git.listLoading}
            listError={git.listError}
            listIsGitRepo={git.listIsGitRepo}
            listFiles={git.listFiles}
            summaryTotalFiles={git.summaryTotalFiles}
            summaryAdditions={git.summaryAdditions}
            summaryDeletions={git.summaryDeletions}
            summaryTruncated={git.summaryTruncated}
            fileCommentCounts={review.fileCommentCounts}
            hasBottomBar={review.hasBottomBar}
            contentFade={contentFade}
            contentShift={contentShift}
            onScopeChange={handleScopeChange}
            onSelectFile={git.selectFile}
            onRetry={git.retryList}
          />
        ) : (
          <ChangesDiffViewer
            controlsBar={controlsBar}
            selectedFile={git.selectedFile}
            diffResult={git.diffResult}
            diffLoading={git.diffLoading}
            diffError={git.diffError}
            allHunks={git.allHunks}
            isDiffBinary={git.isDiffBinary}
            isSelectedDeleted={git.isSelectedDeleted}
            diffAdditions={git.diffAdditions}
            diffDeletions={git.diffDeletions}
            wrap={review.wrap}
            copiedPath={review.copiedPath}
            selection={review.selection}
            hunkCommentsMap={review.hunkCommentsMap}
            hasBottomBar={review.hasBottomBar}
            contentFade={contentFade}
            contentShift={contentShift}
            canSelectLines={canSelectLines}
            onCopyPath={handleCopyPath}
            onToggleWrap={review.toggleWrap}
            onQuoteToComposer={onQuoteToComposer}
            onToggleLine={review.handleToggleLine}
            onEditComment={review.openEditCommentDrawer}
            onRetryDiff={git.retryDiff}
          />
        )}
      </BlurHeaderFrame>

      <ChangesFloatingBars
        showSelectionBar={review.showSelectionBar}
        showDraftBar={review.showDraftBar}
        reduceMotion={reduceMotion}
        selectedAnchorLabel={review.selectedAnchorLabel}
        selectedReference={review.selectedReference}
        reviewCommentsCount={reviewComments.length}
        stagedFileCount={review.stagedFileCount}
        submittingReview={review.submittingReview}
        canQuoteToComposer={onQuoteToComposer !== undefined}
        canAddReviewComment={onAddReviewComment !== undefined}
        canSubmitReviewComments={onSubmitReviewComments !== undefined}
        onClearSelection={review.clearSelection}
        onQuoteSelection={handleQuoteSelection}
        onOpenCreateComment={review.openCreateCommentDrawer}
        onOpenDraftDrawer={handleOpenDraftDrawer}
        onSubmitReview={handleSubmitReview}
      />

      <ChangesDrawers
        reduceMotion={reduceMotion}
        commentDrawer={review.commentDrawer}
        draftDrawerOpen={review.draftDrawerOpen}
        turnDrawerOpen={review.turnDrawerOpen}
        reviewComments={reviewComments}
        submittingReview={review.submittingReview}
        turnsResult={git.turnsResult}
        orderedTurns={git.orderedTurns}
        effectiveTurnId={git.effectiveTurnId}
        canInsertDraftToComposer={onInsertToComposer !== undefined || onQuoteToComposer !== undefined}
        canSubmitReviewComments={onSubmitReviewComments !== undefined}
        onCloseCommentDrawer={review.closeCommentDrawer}
        onChangeCommentBody={review.updateCommentDrawerBody}
        onSaveComment={review.handleSaveComment}
        onDeleteReviewComment={onDeleteReviewComment}
        onCloseDraftDrawer={handleCloseDraftDrawer}
        onClearReviewComments={onClearReviewComments}
        onEditComment={review.openEditCommentDrawer}
        onInsertDraftToComposer={review.handleInsertDraftToComposer}
        onSubmitReview={handleSubmitReview}
        onCloseTurnDrawer={handleCloseTurnDrawer}
        onSelectTurn={handleTurnSelect}
      />
    </View>
  )
}
