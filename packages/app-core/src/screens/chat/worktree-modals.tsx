import { useEffect, useMemo, useState } from 'react'
import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native'
import { AlertTriangle, FolderGit2, GitBranch, Trash2, X } from 'lucide-react-native'
import type {
  WorkspaceWorktreeInspectResult,
  WorkspaceWorktreeListItem,
  WorkspaceWorktreeRemoveResult,
  WorktreeBranchSpec,
} from '@dsh-remote/protocol'
import { buildHandoffPacket, type HandoffPacket } from '../../lib/handoff-context'
import { friendlyError } from '../../lib/errors'
import { strings } from '../../locales/i18n'
import { inspectWorkspaceWorktree } from '../../services/workspace-worktree'
import { useAppStore } from '../../state/store'
import type { ForkWorktreeResult } from '../../state/store-state'
import type { AgentBackend, RemoteSession, WorkspaceView } from '../../types'
import { Button, ErrorBanner, FilterChip, IconButton } from '../../ui/components'
import { maskPersonalPath } from '../../ui/mention-helpers'
import { continuousRadius, monoFontFamily } from '../../ui/platform-style'
import { useResponsiveLayout } from '../../ui/responsive'
import { SheetModal } from '../../ui/sheet'
import { radius, spacing, type, type ThemeColors } from '../../ui/theme'
import { useTheme } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import {
  extractWorktreeErrorCode,
  formatWorktreePreviewPath,
  worktreeReasonMessage,
  WorktreeBranchBadge,
} from './worktree-badge'

type BranchMode = 'auto' | 'create' | 'existing'

export function CreateWorktreeSessionModal({
  workspace,
  backend,
  onClose,
  onCreated,
}: {
  workspace: WorkspaceView | undefined
  backend?: AgentBackend
  onClose: () => void
  onCreated?: () => void
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const { sheetMaxHeight, sheetAsDialog } = useResponsiveLayout()
  const createSession = useAppStore(state => state.createSession)
  const effectiveBackend = backend ?? workspace?.backend ?? 'harness'

  const [inspecting, setInspecting] = useState(false)
  const [inspectResult, setInspectResult] = useState<WorkspaceWorktreeInspectResult | undefined>(undefined)
  const [errorText, setErrorText] = useState<string | undefined>(undefined)
  const [mode, setMode] = useState<BranchMode>('auto')
  const [branchName, setBranchName] = useState('')
  const [baseBranch, setBaseBranch] = useState<string | undefined>(undefined)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    if (workspace === undefined) return
    const controller = new AbortController()
    setInspecting(true)
    setInspectResult(undefined)
    setErrorText(undefined)
    setMode('auto')
    setBranchName('')
    setBaseBranch(undefined)
    setSubmitting(false)

    void inspectWorkspaceWorktree(
      { kind: 'workspace', backend: effectiveBackend, workspaceId: workspace.workspaceId },
      controller.signal,
    ).then(
      res => {
        if (controller.signal.aborted) return
        setInspectResult(res)
        setBaseBranch(undefined)
        setInspecting(false)
      },
      err => {
        if (controller.signal.aborted) return
        setErrorText(worktreeReasonMessage(err))
        setInspecting(false)
      },
    )
    return () => controller.abort()
  }, [workspace?.workspaceId, effectiveBackend])

  const localBranches = useMemo(
    () => (inspectResult?.branches ?? []).map(b => b.name),
    [inspectResult?.branches],
  )
  const currentHeadLabel = inspectResult?.currentBranch
    ? `${strings.worktree.currentHead} (${inspectResult.currentBranch})`
    : inspectResult?.headShortSha
      ? `${strings.worktree.currentHead} (${inspectResult.headShortSha})`
      : strings.worktree.currentHead
  const selectableBaseBranches = useMemo(
    () => (inspectResult?.currentBranch
      ? localBranches.filter(branch => branch !== inspectResult.currentBranch)
      : localBranches),
    [inspectResult?.currentBranch, localBranches],
  )
  const previewBranch = mode === 'create' || mode === 'existing' ? (branchName.trim() || 'wt-branch') : 'wt-auto'
  const pathPreview = formatWorktreePreviewPath(inspectResult?.mainRepoPath ?? workspace?.path, previewBranch)

  const canSubmit = useMemo(() => {
    if (workspace === undefined || inspecting || submitting) return false
    if (!inspectResult?.isGitRepo) return false
    if (mode === 'create' || mode === 'existing') return branchName.trim().length > 0
    return true
  }, [workspace, inspecting, submitting, inspectResult?.isGitRepo, mode, branchName])

  const submit = async () => {
    if (!canSubmit || workspace === undefined) return
    setSubmitting(true)
    setErrorText(undefined)
    const spec: WorktreeBranchSpec = mode === 'auto'
      ? { mode: 'auto', ...(baseBranch ? { baseBranch } : {}) }
      : mode === 'create'
        ? { mode: 'create', branch: branchName.trim(), ...(baseBranch ? { baseBranch } : {}) }
        : { mode: 'existing', branch: branchName.trim() }
    try {
      const ok = await createSession(workspace.workspaceId, effectiveBackend, { worktree: spec })
      if (ok) {
        onCreated?.()
        onClose()
      } else {
        setErrorText(useAppStore.getState().error ?? strings.errors.unknown)
      }
    } catch (error) {
      setErrorText(worktreeReasonMessage(error))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <SheetModal
      visible={workspace !== undefined}
      onClose={onClose}
      avoidKeyboard
      backdropStyle={styles.backdrop}
      sheetStyle={[styles.sheet, sheetAsDialog ? { paddingTop: spacing.lg } : { maxHeight: sheetMaxHeight }]}
    >
      <View style={styles.header}>
        <View style={styles.headerTitleWrap}>
          <FolderGit2 size={18} color={colors.primary} strokeWidth={2} />
          <Text style={styles.title} numberOfLines={1}>{strings.worktree.newIsolatedSession}</Text>
        </View>
        <IconButton label={strings.common.close} icon={X} onPress={onClose} />
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <Text style={styles.hint}>{strings.worktree.toggleHint}</Text>

        {errorText !== undefined && (
          <ErrorBanner message={errorText} onDismiss={() => setErrorText(undefined)} />
        )}

        {inspecting ? (
          <View style={styles.loadingCard}>
            <ActivityIndicator size="small" color={colors.primary} />
            <Text style={styles.loadingText}>{strings.worktree.inspecting}</Text>
          </View>
        ) : inspectResult !== undefined && !inspectResult.isGitRepo ? (
          <View style={styles.warningCard}>
            <AlertTriangle size={16} color={colors.warning} />
            <Text style={styles.warningText}>{worktreeReasonMessage(inspectResult.reason)}</Text>
          </View>
        ) : inspectResult !== undefined ? (
          <>
            <View style={styles.chipRow}>
              <FilterChip label={strings.worktree.modeAuto} selected={mode === 'auto'} onPress={() => setMode('auto')} />
              <FilterChip label={strings.worktree.modeCreate} selected={mode === 'create'} onPress={() => setMode('create')} />
              <FilterChip label={strings.worktree.modeExisting} selected={mode === 'existing'} onPress={() => {
                setMode('existing')
                if (!branchName.trim() && localBranches[0]) setBranchName(localBranches[0])
              }} />
            </View>

            {(mode === 'create' || mode === 'existing') && (
              <View style={styles.fieldBlock}>
                <Text style={styles.fieldLabel}>{strings.worktree.branchName}</Text>
                <TextInput
                  style={styles.input}
                  value={branchName}
                  onChangeText={setBranchName}
                  placeholder={strings.worktree.branchPlaceholder}
                  placeholderTextColor={colors.muted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  editable={!submitting}
                />
              </View>
            )}

            {mode === 'existing' && localBranches.length > 0 && (
              <View style={styles.fieldBlock}>
                <View style={styles.chipRow}>
                  {localBranches.slice(0, 12).map(branch => (
                    <FilterChip
                      key={branch}
                      label={branch}
                      selected={branchName.trim() === branch}
                      icon={GitBranch}
                      onPress={() => setBranchName(branch)}
                    />
                  ))}
                </View>
              </View>
            )}

            {(mode === 'auto' || mode === 'create') && (
              <View style={styles.fieldBlock}>
                <Text style={styles.fieldLabel}>{strings.worktree.baseBranch}</Text>
                <View style={styles.chipRow}>
                  <FilterChip
                    key="__current_head__"
                    label={currentHeadLabel}
                    selected={baseBranch === undefined}
                    icon={GitBranch}
                    onPress={() => setBaseBranch(undefined)}
                  />
                  {selectableBaseBranches.slice(0, 10).map(branch => (
                    <FilterChip
                      key={branch}
                      label={branch}
                      selected={baseBranch === branch}
                      icon={GitBranch}
                      onPress={() => setBaseBranch(branch)}
                    />
                  ))}
                </View>
              </View>
            )}

            <View style={styles.previewCard}>
              <Text style={styles.previewLabel}>{strings.worktree.pathLabel}</Text>
              <Text style={styles.previewPath} numberOfLines={2}>{pathPreview}</Text>
            </View>
          </>
        ) : null}

        <Button
          label={strings.worktree.createAction}
          icon={GitBranch}
          loading={submitting}
          disabled={!canSubmit}
          onPress={() => void submit()}
        />
      </ScrollView>
    </SheetModal>
  )
}

export function ForkWorktreeModal({
  session,
  onClose,
  onSuccess,
}: {
  session: RemoteSession | undefined
  onClose: () => void
  onSuccess?: (result: ForkWorktreeResult) => void
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const { sheetMaxHeight, sheetAsDialog } = useResponsiveLayout()
  const loadSessionHandoffItems = useAppStore(state => state.loadSessionHandoffItems)
  const forkSessionToWorktree = useAppStore(state => state.forkSessionToWorktree)

  const [inspecting, setInspecting] = useState(false)
  const [inspectResult, setInspectResult] = useState<WorkspaceWorktreeInspectResult | undefined>(undefined)
  const [packet, setPacket] = useState<HandoffPacket | undefined>(undefined)
  const [mode, setMode] = useState<'auto' | 'create'>('auto')
  const [branchName, setBranchName] = useState('')
  const [instruction, setInstruction] = useState('')
  const [errorText, setErrorText] = useState<string | undefined>(undefined)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    if (session === undefined) return
    const controller = new AbortController()
    setInspecting(true)
    setInspectResult(undefined)
    setPacket(undefined)
    setMode('auto')
    setBranchName('')
    setInstruction('')
    setErrorText(undefined)
    setSubmitting(false)

    void Promise.all([
      inspectWorkspaceWorktree({ kind: 'session', sessionId: session.sessionId }, controller.signal),
      loadSessionHandoffItems(session).catch(() => []),
    ]).then(
      ([inspect, items]) => {
        if (controller.signal.aborted) return
        setInspectResult(inspect)
        const backend = session.backend ?? 'harness'
        setPacket(buildHandoffPacket({
          items,
          sourceBackend: backend,
          targetBackend: backend,
          sourceSessionId: session.sessionId,
          sourceTitle: session.title,
          cwd: session.cwd,
          preset: 'continue',
        }))
        setInspecting(false)
      },
      err => {
        if (controller.signal.aborted) return
        setErrorText(worktreeReasonMessage(err))
        setInspecting(false)
      },
    )
    return () => controller.abort()
  }, [session?.sessionId, loadSessionHandoffItems])

  const canSubmit = useMemo(() => {
    if (session === undefined || inspecting || submitting) return false
    if (!inspectResult?.isGitRepo) return false
    if (mode === 'create') return branchName.trim().length > 0
    return true
  }, [session, inspecting, submitting, inspectResult?.isGitRepo, mode, branchName])

  const submit = async () => {
    if (!canSubmit || session === undefined) return
    setSubmitting(true)
    setErrorText(undefined)
    const branchSpec: WorktreeBranchSpec = mode === 'auto'
      ? { mode: 'auto' }
      : { mode: 'create', branch: branchName.trim() }
    try {
      const result = await forkSessionToWorktree({
        sessionId: session.sessionId,
        branchSpec,
        instruction,
      })
      if (result.ok) {
        onSuccess?.(result)
        onClose()
      } else {
        setErrorText(result.error ?? strings.errors.unknown)
      }
    } catch (error) {
      setErrorText(worktreeReasonMessage(error))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <SheetModal
      visible={session !== undefined}
      onClose={onClose}
      avoidKeyboard
      backdropStyle={styles.backdrop}
      sheetStyle={[styles.sheet, sheetAsDialog ? { paddingTop: spacing.lg } : { maxHeight: sheetMaxHeight }]}
    >
      <View style={styles.header}>
        <View style={styles.headerTitleWrap}>
          <GitBranch size={18} color={colors.primary} strokeWidth={2} />
          <Text style={styles.title} numberOfLines={1}>{strings.worktree.forkTitle}</Text>
        </View>
        <IconButton label={strings.common.close} icon={X} onPress={onClose} />
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <Text style={styles.hint}>{strings.worktree.forkHint}</Text>

        {errorText !== undefined && (
          <ErrorBanner message={errorText} onDismiss={() => setErrorText(undefined)} />
        )}

        {inspecting ? (
          <View style={styles.loadingCard}>
            <ActivityIndicator size="small" color={colors.primary} />
            <Text style={styles.loadingText}>{strings.worktree.inspecting}</Text>
          </View>
        ) : inspectResult !== undefined && !inspectResult.isGitRepo ? (
          <View style={styles.warningCard}>
            <AlertTriangle size={16} color={colors.warning} />
            <Text style={styles.warningText}>{worktreeReasonMessage(inspectResult.reason)}</Text>
          </View>
        ) : inspectResult !== undefined ? (
          <>
            {packet !== undefined && (
              <View style={styles.previewCard}>
                <Text style={styles.previewLabel}>
                  {strings.worktree.forkContextSummary(packet.meta.turnsCount, packet.meta.filesCount)}
                </Text>
                {inspectResult.currentBranch && (
                  <View style={styles.inlineRow}>
                    <WorktreeBranchBadge branch={inspectResult.currentBranch} dirty={inspectResult.dirty} />
                  </View>
                )}
              </View>
            )}

            <View style={styles.chipRow}>
              <FilterChip label={strings.worktree.modeAuto} selected={mode === 'auto'} onPress={() => setMode('auto')} />
              <FilterChip label={strings.worktree.modeCreate} selected={mode === 'create'} onPress={() => setMode('create')} />
            </View>

            {mode === 'create' && (
              <View style={styles.fieldBlock}>
                <Text style={styles.fieldLabel}>{strings.worktree.branchName}</Text>
                <TextInput
                  style={styles.input}
                  value={branchName}
                  onChangeText={setBranchName}
                  placeholder={strings.worktree.branchPlaceholder}
                  placeholderTextColor={colors.muted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  editable={!submitting}
                />
              </View>
            )}

            <View style={styles.fieldBlock}>
              <TextInput
                style={[styles.input, styles.multilineInput]}
                value={instruction}
                onChangeText={setInstruction}
                placeholder={strings.worktree.forkInstructionPlaceholder}
                placeholderTextColor={colors.muted}
                multiline
                editable={!submitting}
              />
            </View>
          </>
        ) : null}

        <Button
          label={strings.worktree.forkStartAction}
          icon={GitBranch}
          loading={submitting}
          disabled={!canSubmit}
          onPress={() => void submit()}
        />
      </ScrollView>
    </SheetModal>
  )
}

export function RemoveWorktreeModal({
  target,
  onClose,
  onRemoved,
}: {
  target: { worktree: WorkspaceWorktreeListItem; title?: string } | undefined
  onClose: () => void
  onRemoved?: (result: WorkspaceWorktreeRemoveResult) => void
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const { sheetMaxHeight, sheetAsDialog } = useResponsiveLayout()
  const removeWorktree = useAppStore(state => state.removeWorktree)

  const [inspecting, setInspecting] = useState(false)
  const [liveInspect, setLiveInspect] = useState<WorkspaceWorktreeInspectResult | undefined>(undefined)
  const [dirtyBlocked, setDirtyBlocked] = useState(false)
  const [dirtyCount, setDirtyCount] = useState<number>(0)
  const [errorText, setErrorText] = useState<string | undefined>(undefined)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    if (target === undefined) return
    const controller = new AbortController()
    setInspecting(true)
    setLiveInspect(undefined)
    setDirtyBlocked(!!target.worktree.dirty)
    setDirtyCount(target.worktree.changedFilesCount ?? 0)
    setErrorText(undefined)
    setSubmitting(false)

    void inspectWorkspaceWorktree(target.worktree.target, controller.signal).then(
      res => {
        if (controller.signal.aborted) return
        setLiveInspect(res)
        if (res.dirty) {
          setDirtyBlocked(true)
          setDirtyCount(res.changedFilesCount ?? 1)
        }
        setInspecting(false)
      },
      () => {
        if (controller.signal.aborted) return
        setInspecting(false)
      },
    )
    return () => controller.abort()
  }, [target?.worktree.worktreePath])

  const branchLabel = liveInspect?.currentBranch ?? target?.worktree.branch ?? target?.title ?? 'worktree'
  const pathLabel = maskPersonalPath(liveInspect?.workspacePath ?? target?.worktree.worktreePath ?? '')

  const handleRemove = async () => {
    if (target === undefined || submitting || dirtyBlocked) return
    setSubmitting(true)
    setErrorText(undefined)
    try {
      const result = await removeWorktree(target.worktree.target)
      if (result !== undefined) {
        onRemoved?.(result)
        onClose()
      }
    } catch (error) {
      const code = extractWorktreeErrorCode(error)
      if (code === 'WORKTREE_DIRTY') {
        setDirtyBlocked(true)
        setDirtyCount(prev => (prev > 0 ? prev : 1))
      } else if (code === 'WORKTREE_ACTIVE_SESSION') {
        setErrorText(strings.worktree.activeSessionWarning)
      } else {
        setErrorText(friendlyError(error))
      }
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <SheetModal
      visible={target !== undefined}
      onClose={onClose}
      backdropStyle={styles.backdrop}
      sheetStyle={[styles.sheet, sheetAsDialog ? { paddingTop: spacing.lg } : { maxHeight: sheetMaxHeight }]}
    >
      <View style={styles.header}>
        <View style={styles.headerTitleWrap}>
          <Trash2 size={18} color={colors.danger} strokeWidth={2} />
          <Text style={styles.title} numberOfLines={1}>{strings.worktree.cleanupTitle}</Text>
        </View>
        <IconButton label={strings.common.close} icon={X} onPress={onClose} />
      </View>

      <View style={styles.scrollContent}>
        {errorText !== undefined && (
          <ErrorBanner message={errorText} onDismiss={() => setErrorText(undefined)} />
        )}

        <View style={styles.previewCard}>
          <View style={styles.inlineRow}>
            <WorktreeBranchBadge branch={branchLabel} dirty={dirtyBlocked} selected />
          </View>
          <Text style={styles.previewPath} numberOfLines={2}>{pathLabel}</Text>
        </View>

        {inspecting ? (
          <View style={styles.loadingCard}>
            <ActivityIndicator size="small" color={colors.primary} />
            <Text style={styles.loadingText}>{strings.worktree.inspecting}</Text>
          </View>
        ) : dirtyBlocked ? (
          <View style={styles.warningCard}>
            <AlertTriangle size={16} color={colors.danger} />
            <Text style={styles.dangerWarningText}>
              {strings.worktree.dirtyWarning(branchLabel, Math.max(1, dirtyCount))}
            </Text>
          </View>
        ) : (
          <Text style={styles.hint}>{strings.worktree.cleanupConfirmBody(branchLabel)}</Text>
        )}

        <View style={styles.actionsColumn}>
          <Button
            label={strings.worktree.cleanupAction}
            icon={Trash2}
            variant="danger"
            loading={submitting}
            disabled={inspecting || submitting || dirtyBlocked}
            onPress={() => void handleRemove()}
          />
          <Button
            label={strings.common.cancel}
            variant="quiet"
            disabled={submitting}
            onPress={onClose}
          />
        </View>
      </View>
    </SheetModal>
  )
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  backdrop: {
    backgroundColor: colors.modalBackdrop,
  },
  sheet: {
    backgroundColor: colors.cardOpaque,
    borderTopLeftRadius: radius.xl,
    borderTopRightRadius: radius.xl,
    ...continuousRadius(radius.xl),
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.xs,
    paddingBottom: spacing.xl,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    paddingVertical: spacing.xs,
  },
  headerTitleWrap: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    minWidth: 0,
  },
  title: {
    ...type.heading,
    color: colors.ink,
    flexShrink: 1,
  },
  scroll: {
    maxHeight: 520,
  },
  scrollContent: {
    gap: spacing.md,
    paddingTop: spacing.xs,
    paddingBottom: spacing.sm,
  },
  hint: {
    ...type.small,
    color: colors.muted,
    lineHeight: 19,
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  fieldBlock: {
    gap: spacing.xs,
  },
  fieldLabel: {
    ...type.caption,
    color: colors.muted,
    fontWeight: '600',
  },
  input: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    ...continuousRadius(radius.md),
    backgroundColor: colors.surface,
    color: colors.ink,
    fontFamily: monoFontFamily,
    fontSize: 13.5,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  multilineInput: {
    fontFamily: undefined,
    minHeight: 74,
    textAlignVertical: 'top',
  },
  previewCard: {
    backgroundColor: colors.surfaceStrong,
    borderRadius: radius.md,
    ...continuousRadius(radius.md),
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    padding: spacing.md,
    gap: spacing.xs,
  },
  previewLabel: {
    ...type.caption,
    color: colors.muted,
    fontWeight: '600',
  },
  previewPath: {
    ...type.caption,
    fontFamily: monoFontFamily,
    color: colors.ink,
    lineHeight: 17,
  },
  inlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  loadingCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    padding: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.surfaceStrong,
  },
  loadingText: {
    ...type.small,
    color: colors.muted,
  },
  warningCard: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.sm,
    padding: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.warningSoft,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.warning,
  },
  warningText: {
    ...type.small,
    color: colors.ink,
    flex: 1,
    lineHeight: 19,
  },
  dangerWarningText: {
    ...type.small,
    color: colors.danger,
    flex: 1,
    lineHeight: 19,
    fontWeight: '500',
  },
  actionsColumn: {
    gap: spacing.xs,
    marginTop: spacing.xs,
  },
})
