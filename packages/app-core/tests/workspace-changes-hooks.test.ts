import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  WorkspaceGitDiffResult,
  WorkspaceGitFileEntry,
  WorkspaceGitScope,
  WorkspaceGitStatusResult,
  WorkspaceGitTurnsResult,
} from '@ds-harness-remote/protocol'
import type { DiffReviewComment, ParsedDiffHunk } from '../src/lib/unified-diff'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const hookHarness = vi.hoisted(() => {
  let cursor = 0
  let refSlots: Array<{ current: unknown } | undefined> = []
  let stateSlots: Array<{ value: unknown; setter: (next: unknown) => void } | undefined> = []
  let memoSlots: Array<{ deps?: readonly unknown[]; value: unknown } | undefined> = []
  let effectSlots: Array<{ deps?: readonly unknown[]; cleanup?: () => void } | undefined> = []
  let pendingEffects: Array<{
    idx: number
    deps?: readonly unknown[]
    effect: () => void | (() => void)
    prevCleanup?: () => void
  }> = []
  let dirty = false

  const depsChanged = (prev?: readonly unknown[], next?: readonly unknown[]) =>
    prev === undefined
    || next === undefined
    || prev.length !== next.length
    || prev.some((dep, i) => !Object.is(dep, next[i]))

  const reset = () => {
    for (const slot of effectSlots) slot?.cleanup?.()
    cursor = 0
    refSlots = []
    stateSlots = []
    memoSlots = []
    effectSlots = []
    pendingEffects = []
    dirty = false
  }

  const runRender = <T,>(render: () => T): T => {
    cursor = 0
    dirty = false
    const result = render()
    const effects = pendingEffects.splice(0)
    for (const item of effects) {
      item.prevCleanup?.()
      const existing = effectSlots[item.idx]
      if (existing !== undefined) existing.cleanup = undefined
    }
    for (const item of effects) {
      const cleanup = item.effect()
      effectSlots[item.idx] = {
        deps: item.deps,
        cleanup: typeof cleanup === 'function' ? cleanup : undefined,
      }
    }
    return result
  }

  const flush = <T,>(render: () => T, maxPasses = 8): T => {
    let result = runRender(render)
    for (let pass = 0; pass < maxPasses && dirty; pass += 1) {
      result = runRender(render)
    }
    return result
  }

  return {
    reset,
    runRender,
    flush,
    useRef<T>(initial: T): { current: T } {
      const idx = cursor++
      if (refSlots[idx] === undefined) refSlots[idx] = { current: initial }
      return refSlots[idx] as { current: T }
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = cursor++
      if (stateSlots[idx] === undefined) {
        const value = typeof initial === 'function' ? (initial as () => T)() : initial
        const slot = {
          value,
          setter: (next: unknown) => {
            const resolved = typeof next === 'function'
              ? (next as (prev: T) => T)(slot.value as T)
              : (next as T)
            if (!Object.is(slot.value, resolved)) {
              slot.value = resolved
              dirty = true
            }
          },
        }
        stateSlots[idx] = slot
      }
      const slot = stateSlots[idx]!
      return [slot.value as T, slot.setter as (next: T | ((prev: T) => T)) => void]
    },
    useMemo<T>(factory: () => T, deps?: readonly unknown[]): T {
      const idx = cursor++
      const prev = memoSlots[idx]
      if (prev === undefined || depsChanged(prev.deps, deps)) {
        const value = factory()
        memoSlots[idx] = { deps, value }
        return value
      }
      return prev.value as T
    },
    useCallback<T extends Function>(fn: T, deps?: readonly unknown[]): T {
      return hookHarness.useMemo(() => fn, deps)
    },
    useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void {
      const idx = cursor++
      const prev = effectSlots[idx]
      if (prev === undefined || depsChanged(prev.deps, deps)) {
        pendingEffects.push({ idx, deps, effect, prevCleanup: prev?.cleanup })
      }
    },
  }
})

const keyboardDismiss = vi.hoisted(() => vi.fn())
const clipboardSetStringAsync = vi.hoisted(() => vi.fn(async () => true))
const mockFetchStatus = vi.hoisted(() => vi.fn())
const mockFetchTurns = vi.hoisted(() => vi.fn())
const mockFetchDiff = vi.hoisted(() => vi.fn())

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useRef: <T,>(initial: T) => hookHarness.useRef(initial),
    useState: <T,>(initial: T | (() => T)) => hookHarness.useState(initial),
    useMemo: <T,>(factory: () => T, deps?: readonly unknown[]) => hookHarness.useMemo(factory, deps),
    useCallback: <T extends Function>(fn: T, deps?: readonly unknown[]) => hookHarness.useCallback(fn, deps),
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) =>
      hookHarness.useEffect(effect, deps),
  }
})

vi.mock('react-native', () => ({
  Keyboard: { dismiss: keyboardDismiss },
  Platform: { OS: 'android' },
}))

vi.mock('expo-clipboard', () => ({
  setStringAsync: clipboardSetStringAsync,
}))

vi.mock('../src/ui/haptics', () => ({
  triggerLightHaptic: vi.fn(),
  triggerSelectionHaptic: vi.fn(),
}))

vi.mock('../src/services/workspace-git', () => ({
  fetchWorkspaceGitStatus: mockFetchStatus,
  fetchWorkspaceGitTurns: mockFetchTurns,
  fetchWorkspaceGitDiff: mockFetchDiff,
}))

import { useWorkspaceGitData } from '../src/screens/workspace-changes/use-workspace-git-data'
import { useChangesReviewState } from '../src/screens/workspace-changes/use-changes-review-state'

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

function makeFile(path: string, additions = 1): WorkspaceGitFileEntry {
  return {
    path,
    status: 'modified',
    staged: false,
    unstaged: true,
    additions,
    deletions: 0,
    isBinary: false,
  }
}

function makeStatus(branch: string, files: WorkspaceGitFileEntry[]): WorkspaceGitStatusResult {
  return {
    isGitRepo: true,
    hasHead: true,
    scope: 'all',
    branch,
    headShortSha: 'abc1234',
    totalFiles: files.length,
    totalAdditions: files.reduce((sum, f) => sum + (f.additions ?? 0), 0),
    totalDeletions: 0,
    truncated: false,
    files,
  }
}

function makeTurns(turnId: string, files: WorkspaceGitFileEntry[]): WorkspaceGitTurnsResult {
  return {
    isGitRepo: true,
    branch: 'main',
    headShortSha: 'abc1234',
    turns: [
      {
        turnId,
        turnIndex: 1,
        startedAt: 1_000,
        endedAt: 2_000,
        outcome: 'completed',
        totalFiles: files.length,
        totalAdditions: files.reduce((sum, f) => sum + (f.additions ?? 0), 0),
        totalDeletions: 0,
        truncated: false,
        files,
      },
    ],
  }
}

function makeDiff(path: string, line: string): WorkspaceGitDiffResult {
  const diff = [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    '@@ -1,1 +1,2 @@',
    ' const a = 1',
    `+${line}`,
    '',
  ].join('\n')
  return {
    isGitRepo: true,
    path,
    scope: 'all',
    isBinary: false,
    truncated: false,
    additions: 1,
    deletions: 0,
    bytes: diff.length,
    lines: 6,
    diff,
  }
}

describe('useWorkspaceGitData abort and session transitions', () => {
  beforeEach(() => {
    hookHarness.reset()
    mockFetchStatus.mockReset()
    mockFetchTurns.mockReset()
    mockFetchDiff.mockReset()
    keyboardDismiss.mockReset()
    clipboardSetStringAsync.mockReset()
  })

  afterEach(() => {
    hookHarness.reset()
  })

  it('aborts in-flight status fetch on session switch and ignores stale responses', async () => {
    const first = createDeferred<WorkspaceGitStatusResult>()
    const second = createDeferred<WorkspaceGitStatusResult>()
    const signals: AbortSignal[] = []

    mockFetchStatus.mockImplementation((sessionId: string, _scope: WorkspaceGitScope, signal: AbortSignal) => {
      signals.push(signal)
      return sessionId === 'session-1' ? first.promise : second.promise
    })

    let props = { sessionId: 'session-1', turnsSupported: false }
    let state = hookHarness.flush(() => useWorkspaceGitData(props))

    expect(mockFetchStatus).toHaveBeenCalledTimes(1)
    expect(signals[0]?.aborted).toBe(false)
    expect(state.listLoading).toBe(true)

    // Switch session while first request is still in flight
    props = { sessionId: 'session-2', turnsSupported: false }
    state = hookHarness.flush(() => useWorkspaceGitData(props))

    expect(signals[0]?.aborted).toBe(true)
    expect(signals[1]?.aborted).toBe(false)
    expect(state.status).toBeUndefined()

    // Stale response from session-1 resolves after abort; must be ignored
    first.resolve(makeStatus('stale-branch', [makeFile('stale.ts')]))
    await flushMicrotasks()
    state = hookHarness.flush(() => useWorkspaceGitData(props))
    expect(state.status).toBeUndefined()
    expect(state.listLoading).toBe(true)

    // Active response from session-2 resolves
    second.resolve(makeStatus('active-branch', [makeFile('fresh.ts')]))
    await flushMicrotasks()
    state = hookHarness.flush(() => useWorkspaceGitData(props))
    expect(state.status?.branch).toBe('active-branch')
    expect(state.listFiles.map(f => f.path)).toEqual(['fresh.ts'])
    expect(state.listLoading).toBe(false)
  })

  it('aborts in-flight diff fetch on file switch and ignores stale diff or AbortError', async () => {
    const statusDeferred = createDeferred<WorkspaceGitStatusResult>()
    const diffA = createDeferred<WorkspaceGitDiffResult>()
    const diffB = createDeferred<WorkspaceGitDiffResult>()
    const diffSignals: AbortSignal[] = []

    mockFetchStatus.mockReturnValue(statusDeferred.promise)
    mockFetchDiff.mockImplementation((params: { path?: string }, signal: AbortSignal) => {
      diffSignals.push(signal)
      return params.path === 'a.ts' ? diffA.promise : diffB.promise
    })

    const fileA = makeFile('a.ts')
    const fileB = makeFile('b.ts')
    const props = { sessionId: 'session-1', turnsSupported: false }
    let state = hookHarness.flush(() => useWorkspaceGitData(props))
    statusDeferred.resolve(makeStatus('main', [fileA, fileB]))
    await flushMicrotasks()
    state = hookHarness.flush(() => useWorkspaceGitData(props))

    // Select file A -> starts diffA
    state.selectFile(fileA)
    state = hookHarness.flush(() => useWorkspaceGitData(props))
    expect(diffSignals).toHaveLength(1)
    expect(diffSignals[0]?.aborted).toBe(false)
    expect(state.diffLoading).toBe(true)

    // Switch to file B before diffA resolves -> aborts diffA, starts diffB
    state.selectFile(fileB)
    state = hookHarness.flush(() => useWorkspaceGitData(props))
    expect(diffSignals[0]?.aborted).toBe(true)
    expect(diffSignals[1]?.aborted).toBe(false)

    // Stale diffA rejects with non-abort error after abort; must be ignored
    diffA.reject(new Error('stale failure'))
    await flushMicrotasks()
    state = hookHarness.flush(() => useWorkspaceGitData(props))
    expect(state.diffError).toBeUndefined()
    expect(state.diffLoading).toBe(true)

    // Active diffB resolves
    diffB.resolve(makeDiff('b.ts', 'const b = 2'))
    await flushMicrotasks()
    state = hookHarness.flush(() => useWorkspaceGitData(props))
    expect(state.diffResult?.path).toBe('b.ts')
    expect(state.diffLoading).toBe(false)
    expect(state.allHunks).toHaveLength(1)
  })

  it('aborts in-flight turns fetch on unmount and reconciles selectedFile across mode switches', async () => {
    const turnsDeferred = createDeferred<WorkspaceGitTurnsResult>()
    const statusDeferred = createDeferred<WorkspaceGitStatusResult>()
    const turnsSignals: AbortSignal[] = []

    mockFetchTurns.mockImplementation((_sessionId: string, signal: AbortSignal) => {
      turnsSignals.push(signal)
      return turnsDeferred.promise
    })
    mockFetchStatus.mockReturnValue(statusDeferred.promise)
    mockFetchDiff.mockResolvedValue(makeDiff('shared.ts', 'const ok = true'))

    const props = { sessionId: 'session-1', turnsSupported: true }
    let state = hookHarness.flush(() => useWorkspaceGitData(props))

    const workspaceShared = makeFile('shared.ts', 2)
    const workspaceOnly = makeFile('only-workspace.ts', 1)
    const turnShared = makeFile('shared.ts', 9)

    statusDeferred.resolve(makeStatus('main', [workspaceShared, workspaceOnly]))
    turnsDeferred.resolve(makeTurns('turn-1', [turnShared]))
    await flushMicrotasks()
    state = hookHarness.flush(() => useWorkspaceGitData(props))

    // Select shared.ts in workspace mode, then switch to turn mode -> keeps matched entry from turn
    state.selectFile(workspaceShared)
    state = hookHarness.flush(() => useWorkspaceGitData(props))
    expect(state.selectMode('turn')).toBe(true)
    state = hookHarness.flush(() => useWorkspaceGitData(props))
    expect(state.effectiveMode).toBe('turn')
    expect(state.selectedFile).toEqual(turnShared)

    // Switch back to workspace, select workspace-only file, then switch to turn -> clears selectedFile
    expect(state.selectMode('workspace')).toBe(true)
    state = hookHarness.flush(() => useWorkspaceGitData(props))
    state.selectFile(workspaceOnly)
    state = hookHarness.flush(() => useWorkspaceGitData(props))
    expect(state.selectMode('turn')).toBe(true)
    state = hookHarness.flush(() => useWorkspaceGitData(props))
    expect(state.selectedFile).toBeUndefined()
    expect(state.diffResult).toBeUndefined()

    // Trigger refresh in turn mode and unmount while pending -> signal must be aborted
    const pendingRefresh = createDeferred<WorkspaceGitTurnsResult>()
    mockFetchTurns.mockImplementationOnce((_sessionId: string, signal: AbortSignal) => {
      turnsSignals.push(signal)
      return pendingRefresh.promise
    })
    state.refresh()
    state = hookHarness.flush(() => useWorkspaceGitData(props))
    expect(turnsSignals[1]?.aborted).toBe(false)

    hookHarness.reset()
    expect(turnsSignals[1]?.aborted).toBe(true)
  })
})

describe('useChangesReviewState review state machine and back handling', () => {
  beforeEach(() => {
    hookHarness.reset()
    mockFetchStatus.mockReset()
    mockFetchTurns.mockReset()
    mockFetchDiff.mockReset()
    keyboardDismiss.mockReset()
    clipboardSetStringAsync.mockReset()
    clipboardSetStringAsync.mockResolvedValue(true)
  })

  afterEach(() => {
    hookHarness.reset()
  })

  it('matches origin/main back semantics: hardware clears selection first, header exits selectedFile directly', () => {
    const hunk: ParsedDiffHunk = {
      header: '@@ -1,1 +1,2 @@',
      oldStart: 1,
      oldCount: 1,
      newStart: 1,
      newCount: 2,
      lines: [
        { kind: 'context', content: 'const a = 1', oldLine: 1, newLine: 1 },
        { kind: 'add', content: 'const b = 2', newLine: 2 },
      ],
    }
    const comment: DiffReviewComment = {
      id: 'c1',
      path: 'src/a.ts',
      hunkHeader: hunk.header,
      hunkSnippet: '+const b = 2',
      anchor: { side: 'new', newRange: { start: 2, end: 2 }, displayRange: { start: 2, end: 2 } },
      body: 'Check this',
      createdAt: 1,
    }

    let registeredBackHandler: (() => boolean) | undefined
    const onClose = vi.fn()
    const onClearSelectedFile = vi.fn()
    let selectedFile: WorkspaceGitFileEntry | undefined = makeFile('src/a.ts')

    const renderHook = () => useChangesReviewState({
      sessionId: 'session-1',
      turnsSupported: true,
      effectiveMode: 'workspace',
      selectedFile,
      allHunks: [hunk],
      isSelectedDeleted: false,
      reviewComments: [comment],
      onClose,
      onRegisterBackHandler: handler => { registeredBackHandler = handler },
      onAddReviewComment: vi.fn(),
      onClearSelectedFile: () => {
        onClearSelectedFile()
        selectedFile = undefined
      },
    })

    let state = hookHarness.flush(renderHook)

    // Populate every layer of the back stack: selection -> turnDrawer -> draftDrawer -> commentDrawer
    state.handleToggleLine(0, 1)
    state = hookHarness.flush(renderHook)
    state.setTurnDrawerOpen(true)
    state.setDraftDrawerOpen(true)
    state.openEditCommentDrawer(comment)
    // Re-open draft & turn behind comment drawer to test full priority order
    state.setDraftDrawerOpen(true)
    state.setTurnDrawerOpen(true)
    state = hookHarness.flush(renderHook)

    // 1. Header handleBack dismisses commentDrawer first (and dismisses keyboard)
    state.handleBack()
    state = hookHarness.flush(renderHook)
    expect(keyboardDismiss).toHaveBeenCalledTimes(1)
    expect(state.commentDrawer).toBeUndefined()
    expect(state.draftDrawerOpen).toBe(true)

    // 2. Hardware back dismisses draftDrawer
    expect(registeredBackHandler?.()).toBe(true)
    state = hookHarness.flush(renderHook)
    expect(state.draftDrawerOpen).toBe(false)
    expect(state.turnDrawerOpen).toBe(true)

    // 3. Header handleBack dismisses turnDrawer
    state.handleBack()
    state = hookHarness.flush(renderHook)
    expect(state.turnDrawerOpen).toBe(false)
    expect(state.selection).toBeDefined()

    // 4. Hardware back clears line selection BEFORE exiting selectedFile
    expect(registeredBackHandler?.()).toBe(true)
    state = hookHarness.flush(renderHook)
    expect(state.selection).toBeUndefined()
    expect(onClearSelectedFile).not.toHaveBeenCalled()

    // 5. Re-select a line: header handleBack exits selectedFile directly in one tap and clears selection
    state.handleToggleLine(0, 1)
    state = hookHarness.flush(renderHook)
    expect(state.selection).toBeDefined()
    state.handleBack()
    state = hookHarness.flush(renderHook)
    expect(onClearSelectedFile).toHaveBeenCalledTimes(1)
    expect(state.selection).toBeUndefined()
    expect(onClose).not.toHaveBeenCalled()

    // 6. At root: hardware back returns false, header handleBack calls onClose()
    expect(registeredBackHandler?.()).toBe(false)
    expect(onClose).not.toHaveBeenCalled()
    state.handleBack()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('clears review selection and copiedPath when git.refresh() or git.retryDiff() reloads the same file', async () => {
    const fileA = makeFile('src/a.ts')
    mockFetchStatus.mockResolvedValue(makeStatus('main', [fileA]))
    mockFetchDiff.mockResolvedValue(makeDiff('src/a.ts', 'const b = 2'))

    const renderCombined = () => {
      const git = useWorkspaceGitData({ sessionId: 'session-1', turnsSupported: false })
      const review = useChangesReviewState({
        sessionId: 'session-1',
        turnsSupported: false,
        effectiveMode: git.effectiveMode,
        activeTurn: git.activeTurn,
        effectiveTurnId: git.effectiveTurnId,
        selectedFile: git.selectedFile,
        diffContextKey: git.diffContextKey,
        allHunks: git.allHunks,
        isSelectedDeleted: git.isSelectedDeleted,
        reviewComments: [],
        onClose: vi.fn(),
        onAddReviewComment: vi.fn(),
        onClearSelectedFile: git.clearSelectedFile,
      })
      return { git, review }
    }

    let combined = hookHarness.flush(renderCombined)
    await flushMicrotasks()
    combined = hookHarness.flush(renderCombined)

    // Open src/a.ts and wait for diff to load
    combined.git.selectFile(fileA)
    combined = hookHarness.flush(renderCombined)
    await flushMicrotasks()
    combined = hookHarness.flush(renderCombined)
    expect(combined.git.allHunks).toHaveLength(1)

    // Select a line and copy path
    combined.review.handleToggleLine(0, 1)
    await combined.review.handleCopyPath(fileA.path)
    combined = hookHarness.flush(renderCombined)
    expect(combined.review.selection).toEqual({ hunkIndex: 0, anchorIndex: 1, focusIndex: 1 })
    expect(combined.review.copiedPath).toBe(true)

    // Trigger Refresh with the same selectedPath -> must clear selection and copiedPath
    combined.git.refresh()
    combined = hookHarness.flush(renderCombined)
    expect(combined.review.selection).toBeUndefined()
    expect(combined.review.copiedPath).toBe(false)

    // Wait for refreshed diff, select again, then trigger retryDiff -> must also clear selection
    await flushMicrotasks()
    combined = hookHarness.flush(renderCombined)
    combined.review.handleToggleLine(0, 1)
    combined = hookHarness.flush(renderCombined)
    expect(combined.review.selection).toBeDefined()

    combined.git.retryDiff()
    combined = hookHarness.flush(renderCombined)
    expect(combined.review.selection).toBeUndefined()
  })

  it('enforces single-flight handleSubmitReview and handles false, success, and thrown errors', async () => {
    const comment: DiffReviewComment = {
      id: 'c1',
      path: 'src/a.ts',
      hunkHeader: '@@ -1,1 +1,2 @@',
      hunkSnippet: '+const b = 2',
      anchor: { side: 'new', newRange: { start: 2, end: 2 }, displayRange: { start: 2, end: 2 } },
      body: 'Please rename this',
      createdAt: 1,
    }
    const onSubmitReviewComments = vi.fn()

    const renderHook = () => useChangesReviewState({
      sessionId: 'session-1',
      turnsSupported: false,
      effectiveMode: 'workspace',
      allHunks: [],
      isSelectedDeleted: false,
      reviewComments: [comment],
      onClose: vi.fn(),
      onSubmitReviewComments,
      onClearSelectedFile: vi.fn(),
    })

    // 1. Single-flight guard + return false keeps draft drawer open
    const firstSubmit = createDeferred<boolean>()
    onSubmitReviewComments.mockReturnValueOnce(firstSubmit.promise)

    let state = hookHarness.flush(renderHook)
    state.setDraftDrawerOpen(true)
    state = hookHarness.flush(renderHook)

    const p1 = state.handleSubmitReview()
    state = hookHarness.flush(renderHook)
    expect(state.submittingReview).toBe(true)

    // Second concurrent call while submittingReview === true must be ignored
    await state.handleSubmitReview()
    expect(onSubmitReviewComments).toHaveBeenCalledTimes(1)

    firstSubmit.resolve(false)
    await p1
    state = hookHarness.flush(renderHook)
    expect(state.submittingReview).toBe(false)
    expect(state.draftDrawerOpen).toBe(true)

    // 2. Rejected submit resets submittingReview in finally and keeps drawer open
    onSubmitReviewComments.mockRejectedValueOnce(new Error('network error'))
    await expect(state.handleSubmitReview()).rejects.toThrow('network error')
    state = hookHarness.flush(renderHook)
    expect(state.submittingReview).toBe(false)
    expect(state.draftDrawerOpen).toBe(true)

    // 3. Successful submit closes draft drawer and comment drawer
    onSubmitReviewComments.mockResolvedValueOnce(true)
    state.openEditCommentDrawer(comment)
    state.setDraftDrawerOpen(true)
    state = hookHarness.flush(renderHook)
    expect(state.commentDrawer).toBeDefined()
    expect(state.draftDrawerOpen).toBe(true)

    await state.handleSubmitReview()
    state = hookHarness.flush(renderHook)
    expect(state.submittingReview).toBe(false)
    expect(state.draftDrawerOpen).toBe(false)
    expect(state.commentDrawer).toBeUndefined()
  })

  it('sets copiedPath via handleCopyPath, resets after timer, and clears timer on unmount', async () => {
    vi.useFakeTimers()
    try {
      const renderHook = () => useChangesReviewState({
        sessionId: 'session-1',
        turnsSupported: false,
        effectiveMode: 'workspace',
        allHunks: [],
        isSelectedDeleted: false,
        reviewComments: [],
        onClose: vi.fn(),
        onClearSelectedFile: vi.fn(),
      })

      let state = hookHarness.flush(renderHook)
      await state.handleCopyPath('src/a.ts')
      state = hookHarness.flush(renderHook)
      expect(clipboardSetStringAsync).toHaveBeenCalledWith('src/a.ts')
      expect(state.copiedPath).toBe(true)

      vi.advanceTimersByTime(1_800)
      state = hookHarness.flush(renderHook)
      expect(state.copiedPath).toBe(false)

      // Copy again and unmount before timer expires -> cleanup cancels timer
      await state.handleCopyPath('src/b.ts')
      state = hookHarness.flush(renderHook)
      expect(state.copiedPath).toBe(true)
      expect(vi.getTimerCount()).toBe(1)

      hookHarness.reset()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})
