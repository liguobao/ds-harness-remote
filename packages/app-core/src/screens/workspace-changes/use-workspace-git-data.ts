import { useCallback, useEffect, useMemo, useState } from 'react'
import type {
  WorkspaceGitDiffResult,
  WorkspaceGitFileEntry,
  WorkspaceGitScope,
  WorkspaceGitStatusResult,
  WorkspaceGitTurnSummary,
  WorkspaceGitTurnsResult,
} from '@ds-harness-remote/protocol'
import { parseUnifiedDiff } from '../../lib/unified-diff'
import {
  fetchWorkspaceGitDiff,
  fetchWorkspaceGitStatus,
  fetchWorkspaceGitTurns,
} from '../../services/workspace-git'
import { sessionToolsError } from '../session-tools-error'
import {
  defaultTurnIdFromResult,
  isAbortError,
  reconcileSelectedFile,
  type ChangesViewMode,
} from './model'

export interface UseWorkspaceGitDataParams {
  sessionId: string
  initialTurnId?: string
  turnsSupported: boolean
}

export function useWorkspaceGitData({
  sessionId,
  initialTurnId,
  turnsSupported,
}: UseWorkspaceGitDataParams) {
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

  useEffect(() => {
    setScope('all')
    setStatus(undefined)
    setStatusError(undefined)
    setTurnsResult(undefined)
    setTurnsError(undefined)
    setSelectedFile(undefined)
    setDiffResult(undefined)
    setDiffError(undefined)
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
  const diffContextKey = useMemo(
    () => JSON.stringify([
      sessionId,
      effectiveMode,
      effectiveDiffScope,
      effectiveTurnId ?? null,
      selectedPath ?? null,
      diffRevision,
      turnsLoading,
    ]),
    [sessionId, effectiveMode, effectiveDiffScope, effectiveTurnId, selectedPath, diffRevision, turnsLoading],
  )
  useEffect(() => {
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

  const clearSelectedFile = useCallback(() => {
    setSelectedFile(undefined)
    setDiffResult(undefined)
    setDiffError(undefined)
  }, [])

  const applyReconciliation = useCallback((nextFiles: readonly WorkspaceGitFileEntry[] | undefined) => {
    const reconciled = reconcileSelectedFile(selectedFile, nextFiles)
    setSelectedFile(reconciled.nextSelectedFile)
    if (reconciled.clearDiff) {
      setDiffResult(undefined)
      setDiffError(undefined)
    }
  }, [selectedFile])

  const selectMode = useCallback((nextMode: ChangesViewMode): boolean => {
    if (nextMode === effectiveMode) return false
    if (nextMode === 'turn') {
      const targetId = activeTurnId ?? (turnsResult ? defaultTurnIdFromResult(turnsResult.turns) : undefined)
      const targetTurn = turnsResult?.turns.find(turn => turn.turnId === targetId)
      setActiveTurnId(targetId)
      setViewMode('turn')
      if (selectedFile !== undefined) {
        applyReconciliation(targetTurn?.files)
      }
      return true
    }
    setViewMode('workspace')
    if (selectedFile !== undefined && status !== undefined) {
      applyReconciliation(status.files)
    }
    return true
  }, [activeTurnId, applyReconciliation, effectiveMode, selectedFile, status, turnsResult])

  const selectTurn = useCallback((turn: WorkspaceGitTurnSummary) => {
    setActiveTurnId(turn.turnId)
    if (selectedFile !== undefined) {
      applyReconciliation(turn.files)
    }
  }, [applyReconciliation, selectedFile])

  const selectScope = useCallback((nextScope: WorkspaceGitScope): boolean => {
    if (nextScope === scope) return false
    setScope(nextScope)
    setSelectedFile(undefined)
    setDiffResult(undefined)
    setDiffError(undefined)
    return true
  }, [scope])

  const refresh = useCallback(() => {
    if (selectedFile !== undefined) {
      setDiffRevision(v => v + 1)
    } else if (effectiveMode === 'turn') {
      setTurnsRevision(v => v + 1)
    } else {
      setStatusRevision(v => v + 1)
    }
  }, [effectiveMode, selectedFile])

  const retryList = useCallback(() => {
    if (effectiveMode === 'turn') {
      setTurnsRevision(v => v + 1)
    } else {
      setStatusRevision(v => v + 1)
    }
  }, [effectiveMode])

  const retryDiff = useCallback(() => {
    setDiffRevision(v => v + 1)
  }, [])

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
  const refreshBusy = selectedFile !== undefined ? diffLoading : listLoading
  const diffAdditions = diffResult?.additions ?? selectedFile?.additions
  const diffDeletions = diffResult?.deletions ?? selectedFile?.deletions

  return {
    effectiveMode,
    activeTurn,
    effectiveTurnId,
    orderedTurns,
    scope,
    status,
    turnsResult,
    selectedFile,
    diffResult,
    diffLoading,
    diffError,
    diffContextKey,
    parsedFiles,
    allHunks,
    isDiffBinary,
    isSelectedDeleted,
    listLoading,
    listError,
    listIsGitRepo,
    listFiles,
    branchLabel,
    summaryTotalFiles,
    summaryAdditions,
    summaryDeletions,
    summaryTruncated,
    refreshBusy,
    diffAdditions,
    diffDeletions,
    selectFile: setSelectedFile,
    clearSelectedFile,
    selectMode,
    selectTurn,
    selectScope,
    refresh,
    retryList,
    retryDiff,
  }
}
