import {
  WORKSPACE_GIT_DEFAULT_CONTEXT_LINES,
  WORKSPACE_GIT_MAX_CONTEXT_LINES,
  WORKSPACE_GIT_MAX_DIFF_BYTES,
  WORKSPACE_GIT_MAX_DIFF_LINES,
  WORKSPACE_GIT_MAX_FILES,
  WORKSPACE_GIT_MAX_STATUS_STDOUT_BYTES,
  WORKSPACE_GIT_MAX_TURNS,
  WORKSPACE_GIT_TIMEOUT_MS,
  type WorkspaceGitDiffResult,
  type WorkspaceGitFileEntry,
  type WorkspaceGitFileStatus,
  type WorkspaceGitScope,
  type WorkspaceGitStatusResult,
  type WorkspaceGitTurnOutcome,
  type WorkspaceGitTurnSummary,
  type WorkspaceGitTurnsResult,
} from '@dsh-remote/protocol'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { RpcError } from './safe-error.js'
import {
  EMPTY_TREE_SHA,
  classifyTrackedStatus,
  countUnifiedDiffChanges,
  expandWorkspaceUntrackedDirs,
  formatGitDiffPath,
  isAllowedWorkspaceGitPath,
  isBinaryBuffer,
  isNotGitRepoStderr,
  isRegularUntrackedFile,
  isUnmergedPair,
  parsePorcelainZ,
  splitNulTerminated,
  stripRepoPrefix,
  stripUntrackedDirPrefix,
  trimIncompleteUtf8Tail,
  validateTargetPath,
  type GitRunResult,
} from './workspace-git.js'

export const MAX_TURN_SNAPSHOT_FILE_BYTES = 256 * 1024
export const MAX_TURN_BYTES = 2 * 1024 * 1024
export const MAX_GLOBAL_TURN_DIFF_BYTES = 16 * 1024 * 1024
const MAX_PRE_DIRTY_FILES = 500
const MAX_PRE_DIRTY_STATUS_ENTRIES = 2_000
const MAX_PRE_DIRTY_BYTES = 8 * 1024 * 1024
const DEFAULT_MAX_TRACKED_SESSIONS = 256
const DEFAULT_TURN_STARTING_TIMEOUT_MS = 1_200
const MAX_MYERS_PATHOLOGICAL_LINES = 8_192
const MAX_MYERS_PATHOLOGICAL_D = 2_048

export interface TurnDiffLifecycleObserver {
  onTurnStarting(sessionId: string, nativeTurnId?: string): Promise<void> | void
  onTurnStarted(sessionId: string, nativeTurnId?: string): void
  onTurnEnded(sessionId: string, outcome: WorkspaceGitTurnOutcome, nativeTurnId?: string): void
}

export interface TurnDiffGitRunOptions {
  cwd: string
  allowTruncate: boolean
  maxStdoutBytes: number
  deadlineMs?: number
  stdin?: string | Buffer
}

export type TurnDiffGitRunResult = GitRunResult

export interface ResolvedTurnDiffRepo {
  canonicalRoot: string
  isGitRepo: boolean
  prefix: string
  hasHead: boolean
  headShortSha?: string
  branch?: string
  runGit(args: readonly string[], options: TurnDiffGitRunOptions): Promise<TurnDiffGitRunResult>
}

export interface ComputeUnifiedDiffOptions {
  oldMissing?: boolean
  newMissing?: boolean
  maxBytes?: number
  maxLines?: number
}

export interface ComputedUnifiedDiff {
  diff: string
  bytes: number
  lines: number
  additions: number
  deletions: number
  truncated: boolean
  truncatedReason?: 'max-bytes' | 'max-lines'
}

export interface WorkspaceTurnDiffStoreOptions {
  maxSnapshotFileBytes?: number
  maxTurnBytes?: number
  maxGlobalBytes?: number
  maxTurnsPerSession?: number
  maxFilesPerTurn?: number
  maxTrackedSessions?: number
  operationTimeoutMs?: number
  now?: () => number
}

type FileSnapshot =
  | { kind: 'missing' }
  | { kind: 'text'; text: string; sha256: string; bytes: number; mtimeMs?: number; fromGitBlob?: boolean }
  | { kind: 'binary'; sha256: string; bytes: number; mtimeMs?: number; fromGitBlob?: boolean }
  | { kind: 'too-large'; sha256: string; bytes: number; isBinary: boolean; mtimeMs?: number; fromGitBlob?: boolean }

interface DirtyStatusInfo {
  status: WorkspaceGitFileStatus
  oldPath?: string
  staged: boolean
  unstaged: boolean
}

interface ActiveTurnState {
  startedAt: number
  nativeTurnId?: string
  baseHeadSha?: string
  preDirtyFiles: Map<string, FileSnapshot>
  omittedPreDirtyPaths: Set<string>
}

interface StoredTurnFile {
  entry: WorkspaceGitFileEntry
  oldPath?: string
  beforeMissing: boolean
  afterMissing: boolean
  beforeText: string
  afterText: string
  tooLarge: boolean
}

interface StoredTurnRecord {
  turnId: string
  nativeTurnId?: string
  turnIndex: number
  startedAt: number
  endedAt: number
  outcome: WorkspaceGitTurnOutcome
  branch?: string
  headShortSha?: string
  hasHead: boolean
  files: StoredTurnFile[]
  totalFiles: number
  truncated: boolean
  totalAdditions: number
  totalDeletions: number
  storedBytes: number
}

interface SessionTurnState {
  chain: Promise<void>
  activeTurn?: ActiveTurnState
  nextTurnIndex: number
  turns: StoredTurnRecord[]
  lastEndSnapshots?: Map<string, FileSnapshot>
}

interface DiffOp {
  kind: 'equal' | 'delete' | 'insert'
  oldIdx: number
  newIdx: number
}

/**
 * Bound `onTurnStarting` so prompt dispatch never stalls on slow git metadata
 * inspection while allowing the baseline capture to continue on the session chain.
 */
export async function raceTurnStarting(
  observer: TurnDiffLifecycleObserver | undefined,
  sessionId: string,
  nativeTurnId?: string,
  timeoutMs = DEFAULT_TURN_STARTING_TIMEOUT_MS,
): Promise<void> {
  if (observer === undefined) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.resolve(observer.onTurnStarting(sessionId, nativeTurnId)).catch(() => undefined),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Compute an exact line-level Myers unified diff with common-prefix/suffix
 * trimming and git-compatible headers, hunks, and byte/line truncation.
 */
export function computeUnifiedDiff(
  oldText: string,
  newText: string,
  path: string,
  contextLines = WORKSPACE_GIT_DEFAULT_CONTEXT_LINES,
  options: ComputeUnifiedDiffOptions = {},
): ComputedUnifiedDiff {
  const oldMissing = options.oldMissing === true
  const newMissing = options.newMissing === true
  const maxBytes = options.maxBytes ?? WORKSPACE_GIT_MAX_DIFF_BYTES
  const maxLines = options.maxLines ?? WORKSPACE_GIT_MAX_DIFF_LINES
  const clampedContext = Math.max(0, Math.min(WORKSPACE_GIT_MAX_CONTEXT_LINES, Math.floor(contextLines)))

  if (!oldMissing && !newMissing && oldText === newText) {
    return { diff: '', bytes: 0, lines: 0, additions: 0, deletions: 0, truncated: false }
  }

  const oldHeaderPath = formatGitDiffPath('a/', path)
  const newHeaderPath = formatGitDiffPath('b/', path)

  if (oldMissing && newText.length === 0) {
    return formatCandidateDiffLines(
      [`diff --git ${oldHeaderPath} ${newHeaderPath}`, 'new file mode 100644'],
      maxBytes,
      maxLines,
    )
  }
  if (newMissing && oldText.length === 0) {
    return formatCandidateDiffLines(
      [`diff --git ${oldHeaderPath} ${newHeaderPath}`, 'deleted file mode 100644'],
      maxBytes,
      maxLines,
    )
  }

  const oldSplit = splitDiffLines(oldMissing ? '' : oldText)
  const newSplit = splitDiffLines(newMissing ? '' : newText)
  const ops = computeLineOps(oldSplit.lines, newSplit.lines, oldSplit.noNewline, newSplit.noNewline)
  const hunks = groupOpsIntoHunks(ops, clampedContext)

  if (hunks.length === 0 && !oldMissing && !newMissing) {
    return { diff: '', bytes: 0, lines: 0, additions: 0, deletions: 0, truncated: false }
  }

  const candidateLines: string[] = [`diff --git ${oldHeaderPath} ${newHeaderPath}`]
  if (oldMissing) {
    candidateLines.push('new file mode 100644', '--- /dev/null', `+++ ${newHeaderPath}`)
  } else if (newMissing) {
    candidateLines.push('deleted file mode 100644', `--- ${oldHeaderPath}`, '+++ /dev/null')
  } else {
    candidateLines.push(`--- ${oldHeaderPath}`, `+++ ${newHeaderPath}`)
  }

  for (const hunk of hunks) {
    const orderedOps = orderHunkOps(ops.slice(hunk.startOp, hunk.endOp))
    let oldCount = 0
    let newCount = 0
    for (const op of orderedOps) {
      if (op.kind === 'equal') {
        oldCount += 1
        newCount += 1
      } else if (op.kind === 'delete') {
        oldCount += 1
      } else {
        newCount += 1
      }
    }
    const oldStart = oldCount === 0 ? hunk.oldBefore : hunk.oldBefore + 1
    const newStart = newCount === 0 ? hunk.newBefore : hunk.newBefore + 1
    candidateLines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)

    for (let idx = 0; idx < orderedOps.length; idx += 1) {
      const op = orderedOps[idx]!
      if (op.kind === 'equal') {
        candidateLines.push(` ${oldSplit.lines[op.oldIdx]!}`)
        if (
          op.oldIdx === oldSplit.lines.length - 1
          && op.newIdx === newSplit.lines.length - 1
          && oldSplit.noNewline
          && newSplit.noNewline
        ) {
          candidateLines.push('\\ No newline at end of file')
        }
      } else if (op.kind === 'delete') {
        candidateLines.push(`-${oldSplit.lines[op.oldIdx]!}`)
        if (op.oldIdx === oldSplit.lines.length - 1 && oldSplit.noNewline) {
          candidateLines.push('\\ No newline at end of file')
        }
      } else {
        candidateLines.push(`+${newSplit.lines[op.newIdx]!}`)
        if (op.newIdx === newSplit.lines.length - 1 && newSplit.noNewline) {
          candidateLines.push('\\ No newline at end of file')
        }
      }
    }
  }

  return formatCandidateDiffLines(candidateLines, maxBytes, maxLines)
}

/**
 * Host-wide bounded in-memory store for per-turn Git diff capture across
 * Native Harness, ACP, and CodeX sessions.
 */
export class WorkspaceTurnDiffStore implements TurnDiffLifecycleObserver {
  private readonly lifetime = new AbortController()
  private readonly sessions = new Map<string, SessionTurnState>()
  private readonly globalOrder = new Map<string, { sessionId: string; turnId: string; bytes: number }>()
  private readonly maxSnapshotFileBytes: number
  private readonly maxTurnBytes: number
  private readonly maxGlobalBytes: number
  private readonly maxTurnsPerSession: number
  private readonly maxFilesPerTurn: number
  private readonly maxTrackedSessions: number
  private readonly operationTimeoutMs: number
  private readonly now: () => number
  private totalBytes = 0
  private closed = false

  constructor(
    private readonly resolveRepo: (sessionId: string, signal: AbortSignal) => Promise<ResolvedTurnDiffRepo | undefined>,
    options: WorkspaceTurnDiffStoreOptions = {},
  ) {
    this.maxSnapshotFileBytes = options.maxSnapshotFileBytes ?? MAX_TURN_SNAPSHOT_FILE_BYTES
    this.maxTurnBytes = options.maxTurnBytes ?? MAX_TURN_BYTES
    this.maxGlobalBytes = options.maxGlobalBytes ?? MAX_GLOBAL_TURN_DIFF_BYTES
    this.maxTurnsPerSession = options.maxTurnsPerSession ?? WORKSPACE_GIT_MAX_TURNS
    this.maxFilesPerTurn = options.maxFilesPerTurn ?? WORKSPACE_GIT_MAX_FILES
    this.maxTrackedSessions = Math.max(1, options.maxTrackedSessions ?? DEFAULT_MAX_TRACKED_SESSIONS)
    this.operationTimeoutMs = options.operationTimeoutMs ?? WORKSPACE_GIT_TIMEOUT_MS
    this.now = options.now ?? Date.now
  }

  onTurnStarting(sessionId: string, nativeTurnId?: string): Promise<void> {
    if (this.closed || sessionId.length === 0) return Promise.resolve()
    return this.enqueue(sessionId, () => this.handleTurnStart(sessionId, normalizeNativeTurnId(nativeTurnId)))
  }

  onTurnStarted(sessionId: string, nativeTurnId?: string): void {
    if (this.closed || sessionId.length === 0) return
    void this.enqueue(sessionId, () => this.handleTurnStart(sessionId, normalizeNativeTurnId(nativeTurnId)))
  }

  onTurnEnded(sessionId: string, outcome: WorkspaceGitTurnOutcome, nativeTurnId?: string): void {
    if (this.closed || sessionId.length === 0) return
    void this.enqueue(sessionId, () => this.handleTurnEnd(sessionId, outcome, normalizeNativeTurnId(nativeTurnId)))
  }

  async listTurns(sessionId: string): Promise<WorkspaceGitTurnsResult> {
    this.assertLive()
    await this.flushSession(sessionId)
    this.assertLive()
    const session = this.sessions.get(sessionId)
    if (session === undefined || session.turns.length === 0) {
      return { isGitRepo: true, turns: [] }
    }
    const turns: WorkspaceGitTurnSummary[] = session.turns.map(turn => ({
      turnId: turn.turnId,
      ...(turn.nativeTurnId === undefined ? {} : { nativeTurnId: turn.nativeTurnId }),
      turnIndex: turn.turnIndex,
      startedAt: turn.startedAt,
      endedAt: turn.endedAt,
      outcome: turn.outcome,
      files: turn.files.map(file => ({ ...file.entry })),
      totalFiles: turn.totalFiles,
      truncated: turn.truncated,
      totalAdditions: turn.totalAdditions,
      totalDeletions: turn.totalDeletions,
    }))
    return { isGitRepo: true, turns }
  }

  async getTurnStatus(
    sessionId: string,
    turnId: string,
    scope: WorkspaceGitScope,
    fallbackRepoMeta?: { branch?: string; headShortSha?: string; hasHead: boolean },
  ): Promise<WorkspaceGitStatusResult> {
    this.assertLive()
    await this.flushSession(sessionId)
    this.assertLive()
    const turn = this.findAndTouchTurn(sessionId, turnId)
    const scopedFiles = turn.files
      .filter(file => matchesScope(file.entry, scope))
      .map(file => ({ ...file.entry }))
    let totalAdditions = 0
    let totalDeletions = 0
    for (const file of scopedFiles) {
      if (file.additions !== null) totalAdditions += file.additions
      if (file.deletions !== null) totalDeletions += file.deletions
    }
    const branch = turn.branch ?? fallbackRepoMeta?.branch
    const headShortSha = turn.headShortSha ?? fallbackRepoMeta?.headShortSha
    const hasHead = turn.hasHead || fallbackRepoMeta?.hasHead === true
    return {
      isGitRepo: true,
      ...(branch === undefined ? {} : { branch }),
      ...(headShortSha === undefined ? {} : { headShortSha }),
      hasHead,
      scope,
      turnId: turn.turnId,
      files: scopedFiles,
      totalFiles: scope === 'all' ? turn.totalFiles : scopedFiles.length,
      truncated: scope === 'all' ? turn.truncated : false,
      totalAdditions,
      totalDeletions,
    }
  }

  async getTurnDiff(
    sessionId: string,
    turnId: string,
    path: string | undefined,
    scope: WorkspaceGitScope,
    contextLines = WORKSPACE_GIT_DEFAULT_CONTEXT_LINES,
  ): Promise<WorkspaceGitDiffResult> {
    this.assertLive()
    await this.flushSession(sessionId)
    this.assertLive()
    const turn = this.findAndTouchTurn(sessionId, turnId)
    const scopedFiles = turn.files.filter(file => matchesScope(file.entry, scope))

    if (path !== undefined) {
      const target = scopedFiles.find(file => file.entry.path === path)
      if (target === undefined) {
        return emptyTurnDiffResult(scope, turn.turnId, path)
      }
      if (target.entry.isBinary) {
        return {
          isGitRepo: true,
          path,
          scope,
          turnId: turn.turnId,
          diff: '',
          bytes: 0,
          lines: 0,
          additions: 0,
          deletions: 0,
          isBinary: true,
          truncated: false,
        }
      }
      if (target.tooLarge) {
        return {
          isGitRepo: true,
          path,
          scope,
          turnId: turn.turnId,
          diff: '',
          bytes: 0,
          lines: 0,
          additions: 0,
          deletions: 0,
          isBinary: false,
          truncated: true,
          truncatedReason: 'max-bytes',
        }
      }
      const computed = computeUnifiedDiff(target.beforeText, target.afterText, target.entry.path, contextLines, {
        oldMissing: target.beforeMissing,
        newMissing: target.afterMissing,
        maxBytes: WORKSPACE_GIT_MAX_DIFF_BYTES,
        maxLines: WORKSPACE_GIT_MAX_DIFF_LINES,
      })
      return {
        isGitRepo: true,
        path,
        scope,
        turnId: turn.turnId,
        diff: computed.diff,
        bytes: computed.bytes,
        lines: computed.lines,
        additions: computed.additions,
        deletions: computed.deletions,
        isBinary: false,
        truncated: computed.truncated,
        ...(computed.truncated && computed.truncatedReason !== undefined ? { truncatedReason: computed.truncatedReason } : {}),
      }
    }

    const parts: string[] = []
    let totalBytes = 0
    let totalLines = 0
    let totalAdditions = 0
    let totalDeletions = 0
    let anyBinary = false
    let truncated = turn.truncated
    let truncatedReason: 'max-bytes' | 'max-lines' | undefined = turn.truncated ? 'max-bytes' : undefined

    for (const file of scopedFiles) {
      if (totalLines >= WORKSPACE_GIT_MAX_DIFF_LINES) {
        truncated = true
        truncatedReason = 'max-lines'
        break
      }
      if (totalBytes >= WORKSPACE_GIT_MAX_DIFF_BYTES) {
        truncated = true
        truncatedReason = 'max-bytes'
        break
      }

      const remainingBytes = WORKSPACE_GIT_MAX_DIFF_BYTES - totalBytes
      const remainingLines = WORKSPACE_GIT_MAX_DIFF_LINES - totalLines

      if (file.entry.isBinary) {
        anyBinary = true
        const oldHeader = formatGitDiffPath('a/', file.entry.path)
        const newHeader = formatGitDiffPath('b/', file.entry.path)
        const binarySection = formatCandidateDiffLines(
          [
            `diff --git ${oldHeader} ${newHeader}`,
            `Binary files ${file.beforeMissing ? '/dev/null' : oldHeader} and ${file.afterMissing ? '/dev/null' : newHeader} differ`,
          ],
          remainingBytes,
          remainingLines,
        )
        if (binarySection.diff.length > 0) {
          parts.push(binarySection.diff)
          totalBytes += binarySection.bytes
          totalLines += binarySection.lines
        }
        if (binarySection.truncated) {
          truncated = true
          truncatedReason = binarySection.truncatedReason
          break
        }
        continue
      }

      if (file.tooLarge) {
        truncated = true
        truncatedReason ??= 'max-bytes'
        continue
      }

      const computed = computeUnifiedDiff(file.beforeText, file.afterText, file.entry.path, contextLines, {
        oldMissing: file.beforeMissing,
        newMissing: file.afterMissing,
        maxBytes: remainingBytes,
        maxLines: remainingLines,
      })
      if (computed.diff.length > 0) {
        parts.push(computed.diff)
        totalBytes += computed.bytes
        totalLines += computed.lines
        totalAdditions += computed.additions
        totalDeletions += computed.deletions
      }
      if (computed.truncated) {
        truncated = true
        truncatedReason = computed.truncatedReason
        break
      }
    }

    const combinedDiff = parts.join('')
    return {
      isGitRepo: true,
      scope,
      turnId: turn.turnId,
      diff: combinedDiff,
      bytes: Buffer.byteLength(combinedDiff, 'utf8'),
      lines: totalLines,
      additions: totalAdditions,
      deletions: totalDeletions,
      isBinary: anyBinary,
      truncated,
      ...(truncated && truncatedReason !== undefined ? { truncatedReason } : {}),
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.lifetime.abort()
    this.sessions.clear()
    this.globalOrder.clear()
    this.totalBytes = 0
  }

  private assertLive(): void {
    if (this.closed || this.lifetime.signal.aborted) {
      throw new RpcError('WORKSPACE_GIT_CLOSED', 'The workspace git service is closed.')
    }
  }

  private getOrCreateSession(sessionId: string): SessionTurnState {
    let state = this.sessions.get(sessionId)
    if (state !== undefined) {
      this.sessions.delete(sessionId)
      this.sessions.set(sessionId, state)
      return state
    }
    while (this.sessions.size >= this.maxTrackedSessions) {
      let evicted = false
      for (const [candidateId, candidateState] of this.sessions) {
        if (candidateState.activeTurn !== undefined) continue
        for (const turn of candidateState.turns) {
          this.removeFromGlobalOrder(candidateId, turn.turnId, turn.storedBytes)
        }
        candidateState.turns.length = 0
        candidateState.lastEndSnapshots = undefined
        this.sessions.delete(candidateId)
        evicted = true
        break
      }
      if (!evicted) break
    }
    state = {
      chain: Promise.resolve(),
      nextTurnIndex: 1,
      turns: [],
    }
    this.sessions.set(sessionId, state)
    return state
  }

  private pruneSessionIfEmpty(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (session === undefined) return
    if (session.turns.length === 0 && session.activeTurn === undefined) {
      session.lastEndSnapshots = undefined
      this.sessions.delete(sessionId)
    }
  }

  private enqueue(sessionId: string, work: () => Promise<void>): Promise<void> {
    const session = this.getOrCreateSession(sessionId)
    const next = session.chain
      .catch(() => undefined)
      .then(async () => {
        if (this.closed) return
        await work()
      })
      .catch(() => undefined)
    session.chain = next
    return next
  }

  private async flushSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (session === undefined) return
    await session.chain.catch(() => undefined)
  }

  private findAndTouchTurn(sessionId: string, turnId: string): StoredTurnRecord {
    const session = this.sessions.get(sessionId)
    const turn = session?.turns.find(entry => entry.turnId === turnId)
    if (turn === undefined) {
      throw new RpcError('NOT_FOUND', 'The requested turn diff is unavailable.')
    }
    const lruKey = globalTurnKey(sessionId, turnId)
    const existing = this.globalOrder.get(lruKey)
    if (existing !== undefined) {
      this.globalOrder.delete(lruKey)
      this.globalOrder.set(lruKey, existing)
    }
    return turn
  }

  private async handleTurnStart(sessionId: string, nativeTurnId?: string): Promise<void> {
    const session = this.getOrCreateSession(sessionId)
    if (session.activeTurn !== undefined) {
      if (nativeTurnId !== undefined) {
        session.activeTurn.nativeTurnId = nativeTurnId
      }
      return
    }

    const startedAt = this.now()
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(this.operationTimeoutMs)])

    let repo: ResolvedTurnDiffRepo | undefined
    try {
      repo = await this.resolveRepo(sessionId, signal)
    } catch {
      this.pruneSessionIfEmpty(sessionId)
      return
    }
    if (this.closed || repo === undefined || !repo.isGitRepo) {
      this.pruneSessionIfEmpty(sessionId)
      return
    }

    const baseHeadSha = repo.hasHead
      ? await this.readFullHeadSha(repo)
      : undefined

    const status = await this.collectDirtyStatus(repo, MAX_PRE_DIRTY_STATUS_ENTRIES)
    const cachedSnapshots = session.lastEndSnapshots
    const preDirtyFiles = new Map<string, FileSnapshot>()
    const omittedPreDirtyPaths = new Set<string>()
    const toRead: string[] = []
    for (const relPath of status.entries.keys()) {
      if (toRead.length >= MAX_PRE_DIRTY_FILES) {
        omittedPreDirtyPaths.add(relPath)
      } else {
        toRead.push(relPath)
      }
    }
    const readResults = await mapWithConcurrency(toRead, 12, async relPath => {
      if (this.closed) return { kind: 'missing' as const }
      return this.readDiskSnapshot(repo.canonicalRoot, relPath, cachedSnapshots?.get(relPath))
    })
    if (this.closed) return
    let preBytes = 0
    for (let i = 0; i < toRead.length; i++) {
      const relPath = toRead[i]!
      const snapshot = readResults[i]!
      if (snapshot.kind === 'text') {
        const textBytes = Buffer.byteLength(snapshot.text, 'utf8')
        if (preBytes + textBytes > MAX_PRE_DIRTY_BYTES) {
          preDirtyFiles.set(relPath, {
            kind: 'too-large',
            sha256: snapshot.sha256,
            bytes: snapshot.bytes,
            isBinary: false,
            ...(snapshot.mtimeMs === undefined ? {} : { mtimeMs: snapshot.mtimeMs }),
          })
          continue
        }
        preBytes += textBytes
      }
      preDirtyFiles.set(relPath, snapshot)
    }

    if (this.closed) return
    session.activeTurn = {
      startedAt,
      ...(nativeTurnId === undefined ? {} : { nativeTurnId }),
      ...(baseHeadSha === undefined ? {} : { baseHeadSha }),
      preDirtyFiles,
      omittedPreDirtyPaths,
    }
  }

  private async handleTurnEnd(
    sessionId: string,
    outcome: WorkspaceGitTurnOutcome,
    nativeTurnId?: string,
  ): Promise<void> {
    const session = this.sessions.get(sessionId)
    const activeTurn = session?.activeTurn
    if (session === undefined || activeTurn === undefined) return
    session.activeTurn = undefined

    const resolvedNativeTurnId = nativeTurnId ?? activeTurn.nativeTurnId
    const endedAt = Math.max(activeTurn.startedAt, this.now())
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(this.operationTimeoutMs)])

    let repo: ResolvedTurnDiffRepo | undefined
    try {
      repo = await this.resolveRepo(sessionId, signal)
    } catch {
      this.pruneSessionIfEmpty(sessionId)
      return
    }
    if (this.closed || repo === undefined || !repo.isGitRepo) {
      this.pruneSessionIfEmpty(sessionId)
      return
    }

    const postHeadSha = repo.hasHead
      ? await this.readFullHeadSha(repo)
      : undefined
    const committedPaths = await this.collectCommittedDiffPaths(
      repo,
      activeTurn.baseHeadSha,
      postHeadSha,
    )
    const committedPathSet = new Set(committedPaths)
    const postStatus = await this.collectDirtyStatus(repo, this.maxFilesPerTurn * 2)

    const candidateSet = new Set<string>()
    for (const relPath of activeTurn.preDirtyFiles.keys()) candidateSet.add(relPath)
    for (const relPath of postStatus.entries.keys()) candidateSet.add(relPath)
    for (const relPath of committedPaths) candidateSet.add(relPath)

    const candidates = [...candidateSet]
      .filter(relPath => isAllowedWorkspaceGitPath(relPath))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

    const storedFiles: StoredTurnFile[] = []
    const nextEndSnapshots = new Map<string, FileSnapshot>()
    for (const [cachedPath, cachedSnap] of activeTurn.preDirtyFiles) {
      if (nextEndSnapshots.size >= MAX_PRE_DIRTY_FILES) break
      if (cachedSnap.kind === 'text' || cachedSnap.kind === 'binary') {
        nextEndSnapshots.set(cachedPath, cachedSnap)
      }
    }
    let turnStoredBytes = 0
    let totalChangedFiles = 0
    let truncated = postStatus.truncated
    let totalAdditions = 0
    let totalDeletions = 0

    // Pre-filter active candidates so git blob and disk reads can run in batch / bounded concurrency.
    const activeCandidates: Array<{ relPath: string; postEntry: DirtyStatusInfo | undefined }> = []
    for (const relPath of candidates) {
      const postEntry = postStatus.entries.get(relPath)
      const isOmittedPreDirty = !committedPathSet.has(relPath) && (
        activeTurn.omittedPreDirtyPaths.has(relPath)
        || (postEntry?.oldPath !== undefined && activeTurn.omittedPreDirtyPaths.has(postEntry.oldPath))
      )
      if (isOmittedPreDirty) {
        truncated = true
        continue
      }
      activeCandidates.push({ relPath, postEntry })
    }

    // Batch-read HEAD blobs via a single `git cat-file --batch` invocation when 2+ specs are needed.
    const batchBlobs = await this.prefetchGitBlobs(repo, activeTurn, activeCandidates)
    if (this.closed) return

    // Concurrently resolve before/after snapshots (bounded concurrency preserves determinism & fd budget).
    const resolvedPairs = await mapWithConcurrency(activeCandidates, 12, async ({ relPath, postEntry }) => {
      if (this.closed) return undefined
      const [before, after] = await Promise.all([
        this.resolveBeforeSnapshot(repo, activeTurn, relPath, postEntry, batchBlobs),
        this.readDiskSnapshot(repo.canonicalRoot, relPath),
      ])
      return { relPath, postEntry, before, after }
    })
    if (this.closed) return

    for (const resolved of resolvedPairs) {
      if (this.closed) return
      if (resolved === undefined) continue
      const { relPath, postEntry, before, after } = resolved
      if (after.kind === 'missing') {
        nextEndSnapshots.delete(relPath)
      } else if (nextEndSnapshots.size < MAX_PRE_DIRTY_FILES || nextEndSnapshots.has(relPath)) {
        nextEndSnapshots.set(relPath, after)
      }

      if (snapshotsIdentical(before, after)) {
        continue
      }

      totalChangedFiles += 1
      if (storedFiles.length >= this.maxFilesPerTurn) {
        truncated = true
        continue
      }

      const beforeMissing = before.kind === 'missing'
      const afterMissing = after.kind === 'missing'
      const isBinary = before.kind === 'binary'
        || after.kind === 'binary'
        || (before.kind === 'too-large' && before.isBinary)
        || (after.kind === 'too-large' && after.isBinary)
      let tooLarge = !isBinary && (before.kind === 'too-large' || after.kind === 'too-large')

      const status = classifyTurnFileStatus(beforeMissing, afterMissing, postEntry)
      const oldPath = (status === 'renamed' || status === 'copied') ? postEntry?.oldPath : undefined
      const staged = postEntry?.staged ?? false
      const unstaged = postEntry?.unstaged ?? false

      let beforeText = before.kind === 'text' ? before.text : ''
      let afterText = after.kind === 'text'
        ? (before.kind === 'text' && before.fromGitBlob === true && after.fromGitBlob !== true
          ? normalizeCrLf(after.text)
          : after.text)
        : ''

      let additions: number | null = null
      let deletions: number | null = null
      if (!isBinary && !tooLarge) {
        const computed = computeUnifiedDiff(beforeText, afterText, relPath, WORKSPACE_GIT_DEFAULT_CONTEXT_LINES, {
          oldMissing: beforeMissing,
          newMissing: afterMissing,
          maxBytes: Number.MAX_SAFE_INTEGER,
          maxLines: Number.MAX_SAFE_INTEGER,
        })
        additions = computed.additions
        deletions = computed.deletions
        totalAdditions += additions
        totalDeletions += deletions

        const entryBytes = Buffer.byteLength(beforeText, 'utf8') + Buffer.byteLength(afterText, 'utf8')
        if (turnStoredBytes + entryBytes > this.maxTurnBytes) {
          tooLarge = true
          beforeText = ''
          afterText = ''
          truncated = true
        } else {
          turnStoredBytes += entryBytes
        }
      }

      storedFiles.push({
        entry: {
          path: relPath,
          ...(oldPath === undefined ? {} : { oldPath }),
          status,
          staged,
          unstaged,
          additions,
          deletions,
          isBinary,
        },
        ...(oldPath === undefined ? {} : { oldPath }),
        beforeMissing,
        afterMissing,
        beforeText,
        afterText,
        tooLarge,
      })
    }

    const turnId = randomUUID()
    const record: StoredTurnRecord = {
      turnId,
      ...(resolvedNativeTurnId === undefined ? {} : { nativeTurnId: resolvedNativeTurnId }),
      turnIndex: session.nextTurnIndex,
      startedAt: activeTurn.startedAt,
      endedAt,
      outcome,
      ...(repo.branch === undefined ? {} : { branch: repo.branch }),
      ...(repo.headShortSha === undefined ? {} : { headShortSha: repo.headShortSha }),
      hasHead: repo.hasHead,
      files: storedFiles,
      totalFiles: totalChangedFiles,
      truncated,
      totalAdditions,
      totalDeletions,
      storedBytes: turnStoredBytes,
    }
    session.nextTurnIndex += 1
    session.lastEndSnapshots = nextEndSnapshots
    this.insertTurnRecord(sessionId, session, record)
  }

  private insertTurnRecord(sessionId: string, session: SessionTurnState, record: StoredTurnRecord): void {
    session.turns.push(record)
    this.totalBytes += record.storedBytes
    this.globalOrder.set(globalTurnKey(sessionId, record.turnId), {
      sessionId,
      turnId: record.turnId,
      bytes: record.storedBytes,
    })

    while (session.turns.length > this.maxTurnsPerSession) {
      const oldest = session.turns.shift()
      if (oldest === undefined) break
      this.removeFromGlobalOrder(sessionId, oldest.turnId, oldest.storedBytes)
    }

    while (this.totalBytes > this.maxGlobalBytes && this.globalOrder.size > 0) {
      const oldest = this.globalOrder.values().next().value
      if (oldest === undefined) break
      this.evictTurn(oldest.sessionId, oldest.turnId)
    }
  }

  private removeFromGlobalOrder(sessionId: string, turnId: string, bytes: number): void {
    const key = globalTurnKey(sessionId, turnId)
    if (this.globalOrder.delete(key)) {
      this.totalBytes = Math.max(0, this.totalBytes - bytes)
    }
  }

  private evictTurn(sessionId: string, turnId: string): void {
    const session = this.sessions.get(sessionId)
    if (session !== undefined) {
      const index = session.turns.findIndex(turn => turn.turnId === turnId)
      if (index >= 0) {
        const [removed] = session.turns.splice(index, 1)
        this.removeFromGlobalOrder(sessionId, turnId, removed?.storedBytes ?? 0)
        this.pruneSessionIfEmpty(sessionId)
        return
      }
    }
    const key = globalTurnKey(sessionId, turnId)
    const entry = this.globalOrder.get(key)
    if (entry !== undefined) {
      this.globalOrder.delete(key)
      this.totalBytes = Math.max(0, this.totalBytes - entry.bytes)
    }
  }

  private async readFullHeadSha(repo: ResolvedTurnDiffRepo): Promise<string | undefined> {
    try {
      const res = await repo.runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], {
        cwd: repo.canonicalRoot,
        allowTruncate: false,
        maxStdoutBytes: 1024,
      })
      if (res.exitCode !== 0) return undefined
      const sha = res.stdout.toString('utf8').trim()
      return sha.length > 0 ? sha : undefined
    } catch {
      return undefined
    }
  }

  private async collectCommittedDiffPaths(
    repo: ResolvedTurnDiffRepo,
    baseHeadSha: string | undefined,
    postHeadSha: string | undefined,
  ): Promise<string[]> {
    if (postHeadSha === undefined || baseHeadSha === postHeadSha) return []
    const baseRef = baseHeadSha ?? EMPTY_TREE_SHA
    try {
      const res = await repo.runGit(
        ['--literal-pathspecs', 'diff', '--name-only', '-z', '--relative', baseRef, postHeadSha, '--', '.'],
        {
          cwd: repo.canonicalRoot,
          allowTruncate: true,
          maxStdoutBytes: WORKSPACE_GIT_MAX_STATUS_STDOUT_BYTES,
        },
      )
      if (res.exitCode !== 0 && !res.stdoutTruncated) return []
      const { tokens } = splitNulTerminated(res.stdout)
      return tokens.filter(token => token.length > 0 && isAllowedWorkspaceGitPath(token))
    } catch {
      return []
    }
  }

  private async collectDirtyStatus(
    repo: ResolvedTurnDiffRepo,
    maxUntrackedFiles: number,
  ): Promise<{ entries: Map<string, DirtyStatusInfo>; truncated: boolean }> {
    const porcelain = await repo.runGit(
      ['--literal-pathspecs', 'status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=all', '--', '.'],
      {
        cwd: repo.canonicalRoot,
        allowTruncate: true,
        maxStdoutBytes: WORKSPACE_GIT_MAX_STATUS_STDOUT_BYTES,
      },
    )
    if (porcelain.exitCode !== 0) {
      if (isNotGitRepoStderr(porcelain.stderr)) {
        return { entries: new Map(), truncated: false }
      }
      return { entries: new Map(), truncated: false }
    }

    const parsed = parsePorcelainZ(porcelain.stdout, porcelain.stdoutTruncated)
    let truncated = parsed.truncated
    const entries = new Map<string, DirtyStatusInfo>()
    const seenPaths = new Set<string>()
    const untrackedDirRelPaths: string[] = []

    for (const item of parsed.entries) {
      if (item.x === '!' && item.y === '!') continue
      if (item.x === '?' && item.y === '?') {
        if (item.rawPath.endsWith('/')) {
          const dirRel = stripUntrackedDirPrefix(item.rawPath, repo.prefix)
          if (dirRel !== undefined) untrackedDirRelPaths.push(dirRel)
          continue
        }
        const relPath = stripRepoPrefix(item.rawPath, repo.prefix)
        if (relPath === undefined || !isAllowedWorkspaceGitPath(relPath) || seenPaths.has(relPath)) continue
        if (!(await isRegularUntrackedFile(repo.canonicalRoot, relPath))) continue
        seenPaths.add(relPath)
        entries.set(relPath, { status: 'untracked', staged: false, unstaged: true })
        continue
      }

      const relPath = stripRepoPrefix(item.rawPath, repo.prefix)
      if (relPath === undefined || !isAllowedWorkspaceGitPath(relPath) || seenPaths.has(relPath)) continue
      const isUnmerged = isUnmergedPair(item.x, item.y)
      const staged = item.x !== ' ' && item.x !== '?'
      const unstaged = item.y !== ' ' && item.y !== '?'
      let oldPath: string | undefined
      if (item.rawOldPath !== undefined) {
        const strippedOld = stripRepoPrefix(item.rawOldPath, repo.prefix)
        if (strippedOld !== undefined && isAllowedWorkspaceGitPath(strippedOld)) {
          oldPath = strippedOld
        }
      }
      seenPaths.add(relPath)
      entries.set(relPath, {
        status: classifyTrackedStatus(item.x, item.y, isUnmerged, 'all'),
        ...(oldPath === undefined ? {} : { oldPath }),
        staged,
        unstaged,
      })
    }

    if (untrackedDirRelPaths.length > 0 && seenPaths.size < maxUntrackedFiles) {
      const expanded = await expandWorkspaceUntrackedDirs(
        repo.canonicalRoot,
        untrackedDirRelPaths,
        seenPaths,
        Math.max(0, maxUntrackedFiles - seenPaths.size),
        (args, opts) => repo.runGit(args, opts),
        () => {
          if (this.closed) throw new RpcError('WORKSPACE_GIT_CLOSED', 'The workspace git service is closed.')
        },
      )
      if (expanded.truncated) truncated = true
      for (const relPath of expanded.files) {
        entries.set(relPath, { status: 'untracked', staged: false, unstaged: true })
      }
    }

    return { entries, truncated }
  }

  private async prefetchGitBlobs(
    repo: ResolvedTurnDiffRepo,
    activeTurn: ActiveTurnState,
    activeCandidates: readonly { relPath: string; postEntry: DirtyStatusInfo | undefined }[],
  ): Promise<Map<string, FileSnapshot>> {
    const result = new Map<string, FileSnapshot>()
    const commitSha = activeTurn.baseHeadSha
    if (commitSha === undefined) return result

    const specs: string[] = []
    const seen = new Set<string>()
    const addSpec = (relPath: string) => {
      const repoPath = `${repo.prefix}${relPath}`
      if (repoPath.includes('\n') || repoPath.includes('\r')) return
      const spec = `${commitSha}:${repoPath}`
      if (seen.has(spec)) return
      seen.add(spec)
      specs.push(spec)
    }

    for (const { relPath, postEntry } of activeCandidates) {
      if (activeTurn.preDirtyFiles.has(relPath)) continue
      if (postEntry?.oldPath !== undefined && activeTurn.preDirtyFiles.has(postEntry.oldPath)) continue
      addSpec(relPath)
      if (postEntry?.oldPath !== undefined) addSpec(postEntry.oldPath)
    }

    if (specs.length < 2) return result

    try {
      const maxBatchStdout = Math.min(16 * 1024 * 1024, specs.length * (this.maxSnapshotFileBytes + 128))
      const res = await repo.runGit(['cat-file', '--batch'], {
        cwd: repo.canonicalRoot,
        allowTruncate: true,
        maxStdoutBytes: maxBatchStdout,
        stdin: `${specs.join('\n')}\n`,
      })
      if (res.exitCode !== 0 && !res.stdoutTruncated) return result
      const buf = res.stdout
      let offset = 0
      for (const spec of specs) {
        if (offset >= buf.length) break
        const nl = buf.indexOf(0x0a, offset)
        if (nl === -1) break
        const header = buf.toString('utf8', offset, nl)
        if (header.endsWith(' missing') || header.endsWith(' ambiguous')) {
          result.set(spec, { kind: 'missing' })
          offset = nl + 1
          continue
        }
        const match = /^[0-9a-f]{40} (\S+) (\d+)$/.exec(header)
        if (match === null) break
        const type = match[1]!
        const size = Number(match[2]!)
        if (!Number.isSafeInteger(size) || size < 0) break
        const contentStart = nl + 1
        const contentEnd = contentStart + size
        if (contentEnd >= buf.length || buf[contentEnd] !== 0x0a) break
        offset = contentEnd + 1
        if (type !== 'blob') {
          result.set(spec, { kind: 'missing' })
          continue
        }
        if (size > this.maxSnapshotFileBytes) {
          const sample = buf.subarray(contentStart, contentStart + this.maxSnapshotFileBytes + 1)
          const isBinary = isBinaryBuffer(sample)
          const sha256 = createHash('sha256').update(sample).digest('hex')
          result.set(spec, { kind: 'too-large', sha256, bytes: sample.length, isBinary, fromGitBlob: true })
          continue
        }
        const data = buf.subarray(contentStart, contentEnd)
        const isBinary = isBinaryBuffer(data)
        const sha256 = createHash('sha256').update(data).digest('hex')
        if (isBinary) {
          result.set(spec, { kind: 'binary', sha256, bytes: data.length, fromGitBlob: true })
        } else {
          result.set(spec, { kind: 'text', text: data.toString('utf8'), sha256, bytes: data.length, fromGitBlob: true })
        }
      }
    } catch {
      // Any batch error or unsupported mock falls back cleanly to per-blob reads.
    }
    return result
  }

  private async resolveBeforeSnapshot(
    repo: ResolvedTurnDiffRepo,
    activeTurn: ActiveTurnState,
    relPath: string,
    postEntry: DirtyStatusInfo | undefined,
    batchBlobs?: ReadonlyMap<string, FileSnapshot>,
  ): Promise<FileSnapshot> {
    const pre = activeTurn.preDirtyFiles.get(relPath)
    if (pre !== undefined) return pre

    if (postEntry?.oldPath !== undefined) {
      const preOld = activeTurn.preDirtyFiles.get(postEntry.oldPath)
      if (preOld !== undefined) return preOld
    }

    if (activeTurn.baseHeadSha !== undefined) {
      const directRepoPath = `${repo.prefix}${relPath}`
      const directSpec = `${activeTurn.baseHeadSha}:${directRepoPath}`
      const directBlob = batchBlobs?.get(directSpec) ?? await this.readGitBlobSnapshot(
        repo,
        activeTurn.baseHeadSha,
        directRepoPath,
      )
      if (directBlob.kind !== 'missing') return directBlob
      if (postEntry?.oldPath !== undefined) {
        const oldRepoPath = `${repo.prefix}${postEntry.oldPath}`
        const oldSpec = `${activeTurn.baseHeadSha}:${oldRepoPath}`
        return batchBlobs?.get(oldSpec) ?? this.readGitBlobSnapshot(
          repo,
          activeTurn.baseHeadSha,
          oldRepoPath,
        )
      }
    }

    return { kind: 'missing' }
  }

  private async readGitBlobSnapshot(
    repo: ResolvedTurnDiffRepo,
    commitSha: string,
    repoPath: string,
  ): Promise<FileSnapshot> {
    try {
      const res = await repo.runGit(['cat-file', 'blob', `${commitSha}:${repoPath}`], {
        cwd: repo.canonicalRoot,
        allowTruncate: true,
        maxStdoutBytes: this.maxSnapshotFileBytes + 1,
      })
      if (res.exitCode !== 0 && !res.stdoutTruncated) {
        return { kind: 'missing' }
      }
      const data = res.stdout
      const isBinary = isBinaryBuffer(data)
      const sha256 = createHash('sha256').update(data).digest('hex')
      if (res.stdoutTruncated || data.length > this.maxSnapshotFileBytes) {
        return { kind: 'too-large', sha256, bytes: data.length, isBinary, fromGitBlob: true }
      }
      if (isBinary) {
        return { kind: 'binary', sha256, bytes: data.length, fromGitBlob: true }
      }
      return { kind: 'text', text: data.toString('utf8'), sha256, bytes: data.length, fromGitBlob: true }
    } catch {
      return { kind: 'missing' }
    }
  }

  private async readDiskSnapshot(
    canonicalRoot: string,
    relPath: string,
    cached?: FileSnapshot,
  ): Promise<FileSnapshot> {
    let check
    try {
      check = await validateTargetPath(canonicalRoot, relPath)
    } catch {
      return { kind: 'missing' }
    }
    if (!check.exists || !check.isFile) {
      return { kind: 'missing' }
    }

    let handle
    try {
      handle = await open(check.absolutePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    } catch {
      return { kind: 'missing' }
    }

    try {
      const info = await handle.stat()
      if (!info.isFile()) return { kind: 'missing' }

      if (
        cached !== undefined
        && cached.kind !== 'missing'
        && cached.fromGitBlob !== true
        && cached.mtimeMs !== undefined
        && cached.mtimeMs === info.mtimeMs
        && cached.bytes === info.size
        && (cached.kind !== 'too-large' || cached.bytes > this.maxSnapshotFileBytes)
      ) {
        return cached
      }

      const hash = createHash('sha256')
      const chunkSize = 32 * 1024
      const buf = Buffer.allocUnsafe(chunkSize)
      const retainedChunks: Buffer[] = []
      let retainedBytes = 0
      let totalBytes = 0
      let exceededSnapshot = false
      let binary = false
      let sniffed = 0

      while (true) {
        const { bytesRead } = await handle.read(buf, 0, chunkSize, totalBytes)
        if (bytesRead === 0) break
        const slice = buf.subarray(0, bytesRead)
        hash.update(slice)

        if (sniffed < 8 * 1024) {
          const sniffLen = Math.min(bytesRead, 8 * 1024 - sniffed)
          if (slice.subarray(0, sniffLen).includes(0)) {
            binary = true
          }
          sniffed += sniffLen
        }

        totalBytes += bytesRead
        if (!exceededSnapshot) {
          if (totalBytes > this.maxSnapshotFileBytes) {
            exceededSnapshot = true
            retainedChunks.length = 0
            retainedBytes = 0
          } else if (!binary) {
            retainedChunks.push(Buffer.from(slice))
            retainedBytes += bytesRead
          }
        }
      }

      const sha256 = hash.digest('hex')
      if (exceededSnapshot) {
        return { kind: 'too-large', sha256, bytes: totalBytes, isBinary: binary, mtimeMs: info.mtimeMs }
      }
      if (binary) {
        return { kind: 'binary', sha256, bytes: totalBytes, mtimeMs: info.mtimeMs }
      }
      const combined = Buffer.concat(retainedChunks, retainedBytes)
      return { kind: 'text', text: combined.toString('utf8'), sha256, bytes: totalBytes, mtimeMs: info.mtimeMs }
    } catch {
      return { kind: 'missing' }
    } finally {
      await handle.close().catch(() => undefined)
    }
  }
}

function normalizeNativeTurnId(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  return trimmed.slice(0, 256)
}

function globalTurnKey(sessionId: string, turnId: string): string {
  return `${sessionId}\0${turnId}`
}

function matchesScope(entry: WorkspaceGitFileEntry, scope: WorkspaceGitScope): boolean {
  if (scope === 'all') return true
  if (scope === 'staged') return entry.staged
  return entry.unstaged
}

function normalizeCrLf(text: string): string {
  return text.includes('\r') ? text.replace(/\r\n/g, '\n') : text
}

function snapshotsIdentical(before: FileSnapshot, after: FileSnapshot): boolean {
  if (before.kind === 'missing' && after.kind === 'missing') return true
  if (before.kind === 'missing' || after.kind === 'missing') return false
  if (before.sha256 === after.sha256) return true
  if (before.fromGitBlob === true && after.fromGitBlob !== true && before.kind === 'text' && after.kind === 'text') {
    return before.text === normalizeCrLf(after.text)
  }
  return false
}

function classifyTurnFileStatus(
  beforeMissing: boolean,
  afterMissing: boolean,
  postEntry: DirtyStatusInfo | undefined,
): WorkspaceGitFileStatus {
  if (beforeMissing && !afterMissing) {
    return postEntry?.status === 'untracked' ? 'untracked' : 'added'
  }
  if (!beforeMissing && afterMissing) {
    return 'deleted'
  }
  if (postEntry?.status === 'renamed' && postEntry.oldPath !== undefined) {
    return 'renamed'
  }
  if (postEntry?.status === 'copied' && postEntry.oldPath !== undefined) {
    return 'copied'
  }
  return 'modified'
}

function emptyTurnDiffResult(
  scope: WorkspaceGitScope,
  turnId: string,
  path: string | undefined,
): WorkspaceGitDiffResult {
  return {
    isGitRepo: true,
    ...(path === undefined ? {} : { path }),
    scope,
    turnId,
    diff: '',
    bytes: 0,
    lines: 0,
    additions: 0,
    deletions: 0,
    isBinary: false,
    truncated: false,
  }
}

function splitDiffLines(text: string): { lines: string[]; noNewline: boolean } {
  if (text.length === 0) return { lines: [], noNewline: false }
  const noNewline = !text.endsWith('\n')
  const body = noNewline ? text : text.slice(0, -1)
  return { lines: body.split('\n'), noNewline }
}

function computeLineOps(
  oldLines: readonly string[],
  newLines: readonly string[],
  oldNoNewline: boolean,
  newNoNewline: boolean,
): DiffOp[] {
  const ops: DiffOp[] = []
  const lastOld = oldLines.length - 1
  const lastNew = newLines.length - 1
  const linesEqual = (iOld: number, iNew: number): boolean => {
    if (oldLines[iOld] !== newLines[iNew]) return false
    if (oldNoNewline !== newNoNewline && iOld === lastOld && iNew === lastNew) return false
    return true
  }

  let a0 = 0
  let a1 = oldLines.length
  let b0 = 0
  let b1 = newLines.length

  while (a0 < a1 && b0 < b1 && linesEqual(a0, b0)) {
    ops.push({ kind: 'equal', oldIdx: a0, newIdx: b0 })
    a0 += 1
    b0 += 1
  }

  const suffixOps: DiffOp[] = []
  while (a1 > a0 && b1 > b0 && linesEqual(a1 - 1, b1 - 1)) {
    a1 -= 1
    b1 -= 1
    suffixOps.push({ kind: 'equal', oldIdx: a1, newIdx: b1 })
  }
  suffixOps.reverse()

  const workN = a1 - a0
  const workM = b1 - b0
  if (workN === 0) {
    for (let j = b0; j < b1; j += 1) ops.push({ kind: 'insert', oldIdx: a0, newIdx: j })
  } else if (workM === 0) {
    for (let i = a0; i < a1; i += 1) ops.push({ kind: 'delete', oldIdx: i, newIdx: b0 })
  } else {
    myersDiffRange(a0, a1, b0, b1, linesEqual, ops)
  }

  for (const op of suffixOps) ops.push(op)
  return ops
}

function myersDiffRange(
  startA: number,
  endA: number,
  startB: number,
  endB: number,
  linesEqual: (iOld: number, iNew: number) => boolean,
  out: DiffOp[],
): void {
  let a0 = startA
  let a1 = endA
  let b0 = startB
  let b1 = endB

  while (a0 < a1 && b0 < b1 && linesEqual(a0, b0)) {
    out.push({ kind: 'equal', oldIdx: a0, newIdx: b0 })
    a0 += 1
    b0 += 1
  }

  const suffix: DiffOp[] = []
  while (a1 > a0 && b1 > b0 && linesEqual(a1 - 1, b1 - 1)) {
    a1 -= 1
    b1 -= 1
    suffix.push({ kind: 'equal', oldIdx: a1, newIdx: b1 })
  }
  suffix.reverse()

  const n = a1 - a0
  const m = b1 - b0
  if (n === 0) {
    for (let j = b0; j < b1; j += 1) out.push({ kind: 'insert', oldIdx: a0, newIdx: j })
    for (const op of suffix) out.push(op)
    return
  }
  if (m === 0) {
    for (let i = a0; i < a1; i += 1) out.push({ kind: 'delete', oldIdx: i, newIdx: b0 })
    for (const op of suffix) out.push(op)
    return
  }

  const snake = findMiddleSnake(a0, a1, b0, b1, linesEqual)
  if (snake === undefined) {
    for (let i = a0; i < a1; i += 1) out.push({ kind: 'delete', oldIdx: i, newIdx: b0 })
    for (let j = b0; j < b1; j += 1) out.push({ kind: 'insert', oldIdx: a1, newIdx: j })
    for (const op of suffix) out.push(op)
    return
  }

  myersDiffRange(a0, snake.xStart, b0, snake.yStart, linesEqual, out)
  for (let i = 0; i < snake.xEnd - snake.xStart; i += 1) {
    out.push({ kind: 'equal', oldIdx: snake.xStart + i, newIdx: snake.yStart + i })
  }
  myersDiffRange(snake.xEnd, a1, snake.yEnd, b1, linesEqual, out)
  for (const op of suffix) out.push(op)
}

interface MiddleSnake {
  xStart: number
  yStart: number
  xEnd: number
  yEnd: number
}

function findMiddleSnake(
  a0: number,
  a1: number,
  b0: number,
  b1: number,
  linesEqual: (iOld: number, iNew: number) => boolean,
): MiddleSnake | undefined {
  const n = a1 - a0
  const m = b1 - b0
  const delta = n - m
  const odd = (delta & 1) !== 0
  const maxD = Math.ceil((n + m) / 2)
  const dLimit = n + m > MAX_MYERS_PATHOLOGICAL_LINES ? Math.min(maxD, MAX_MYERS_PATHOLOGICAL_D) : maxD
  const offset = dLimit + 1
  const size = 2 * dLimit + 3
  const vf = new Int32Array(size)
  const vb = new Int32Array(size)
  vf[offset + 1] = 0
  vb[offset + 1] = n + 1

  for (let d = 0; d <= dLimit; d += 1) {
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && vf[offset + k - 1]! < vf[offset + k + 1]!))
        ? vf[offset + k + 1]!
        : vf[offset + k - 1]! + 1
      let y = x - k
      const xStart = x
      const yStart = y
      while (x < n && y < m && linesEqual(a0 + x, b0 + y)) {
        x += 1
        y += 1
      }
      vf[offset + k] = x
      if (odd) {
        const c = k - delta
        if (c >= -(d - 1) && c <= d - 1 && x >= vb[offset + c]!) {
          return {
            xStart: a0 + xStart,
            yStart: b0 + yStart,
            xEnd: a0 + x,
            yEnd: b0 + y,
          }
        }
      }
    }

    for (let c = -d; c <= d; c += 2) {
      const k = c + delta
      let x = (c === -d || (c !== d && vb[offset + c - 1]! >= vb[offset + c + 1]!))
        ? vb[offset + c + 1]! - 1
        : vb[offset + c - 1]!
      let y = x - k
      const xEnd = x
      const yEnd = y
      while (x > 0 && y > 0 && linesEqual(a0 + x - 1, b0 + y - 1)) {
        x -= 1
        y -= 1
      }
      vb[offset + c] = x
      if (!odd && k >= -d && k <= d && vf[offset + k]! >= x) {
        return {
          xStart: a0 + x,
          yStart: b0 + y,
          xEnd: a0 + xEnd,
          yEnd: b0 + yEnd,
        }
      }
    }
  }

  return undefined
}

interface HunkSpan {
  startOp: number
  endOp: number
  oldBefore: number
  newBefore: number
}

function groupOpsIntoHunks(ops: readonly DiffOp[], contextLines: number): HunkSpan[] {
  const changeIndices: number[] = []
  for (let i = 0; i < ops.length; i += 1) {
    if (ops[i]!.kind !== 'equal') changeIndices.push(i)
  }
  if (changeIndices.length === 0) return []

  const oldPrefixCount: number[] = new Array(ops.length + 1)
  const newPrefixCount: number[] = new Array(ops.length + 1)
  oldPrefixCount[0] = 0
  newPrefixCount[0] = 0
  for (let i = 0; i < ops.length; i += 1) {
    const op = ops[i]!
    oldPrefixCount[i + 1] = oldPrefixCount[i]! + (op.kind !== 'insert' ? 1 : 0)
    newPrefixCount[i + 1] = newPrefixCount[i]! + (op.kind !== 'delete' ? 1 : 0)
  }

  const hunks: HunkSpan[] = []
  let clusterStart = changeIndices[0]!
  let clusterEnd = changeIndices[0]!

  const flushCluster = (startChange: number, endChange: number) => {
    const prevEnd = hunks.length > 0 ? hunks[hunks.length - 1]!.endOp : 0
    const startOp = Math.max(prevEnd, startChange - contextLines)
    const endOp = Math.min(ops.length, endChange + 1 + contextLines)
    hunks.push({
      startOp,
      endOp,
      oldBefore: oldPrefixCount[startOp]!,
      newBefore: newPrefixCount[startOp]!,
    })
  }

  for (let i = 1; i < changeIndices.length; i += 1) {
    const idx = changeIndices[i]!
    if (idx - clusterEnd - 1 <= contextLines * 2) {
      clusterEnd = idx
    } else {
      flushCluster(clusterStart, clusterEnd)
      clusterStart = idx
      clusterEnd = idx
    }
  }
  flushCluster(clusterStart, clusterEnd)
  return hunks
}

function orderHunkOps(hunkOps: readonly DiffOp[]): DiffOp[] {
  const ordered: DiffOp[] = []
  const deletes: DiffOp[] = []
  const inserts: DiffOp[] = []
  const flushEdits = () => {
    for (const op of deletes) ordered.push(op)
    for (const op of inserts) ordered.push(op)
    deletes.length = 0
    inserts.length = 0
  }
  for (const op of hunkOps) {
    if (op.kind === 'equal') {
      flushEdits()
      ordered.push(op)
    } else if (op.kind === 'delete') {
      deletes.push(op)
    } else {
      inserts.push(op)
    }
  }
  flushEdits()
  return ordered
}

function formatCandidateDiffLines(
  candidateLines: readonly string[],
  maxBytes: number,
  maxLines: number,
): ComputedUnifiedDiff {
  const keptLines: string[] = []
  let keptBytes = 0
  let endedWithNewline = true
  let truncated = false
  let truncatedReason: 'max-bytes' | 'max-lines' | undefined

  for (const line of candidateLines) {
    if (keptLines.length >= maxLines) {
      truncated = true
      truncatedReason = 'max-lines'
      break
    }
    const lineBytes = Buffer.byteLength(line, 'utf8') + 1
    if (keptBytes + lineBytes > maxBytes) {
      const remaining = maxBytes - keptBytes
      const hasContentChange = keptLines.some(existing =>
        (existing.startsWith('+') && !existing.startsWith('+++ '))
        || (existing.startsWith('-') && !existing.startsWith('--- ')))
      if (remaining > 1 && (line.startsWith('+') || line.startsWith('-')) && !hasContentChange) {
        const sliced = trimIncompleteUtf8Tail(Buffer.from(line, 'utf8').subarray(0, remaining)).toString('utf8')
        if (sliced.length > 0) {
          keptLines.push(sliced)
          keptBytes += Buffer.byteLength(sliced, 'utf8')
          endedWithNewline = false
        }
      }
      truncated = true
      truncatedReason = 'max-bytes'
      break
    }
    keptLines.push(line)
    keptBytes += lineBytes
  }

  const diff = keptLines.length === 0
    ? ''
    : endedWithNewline ? `${keptLines.join('\n')}\n` : keptLines.join('\n')
  const { additions, deletions } = countUnifiedDiffChanges(keptLines)
  return {
    diff,
    bytes: Buffer.byteLength(diff, 'utf8'),
    lines: keptLines.length,
    additions,
    deletions,
    truncated,
    ...(truncated && truncatedReason !== undefined ? { truncatedReason } : {}),
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workers = Math.min(limit, items.length)
  await Promise.all(Array.from({ length: workers }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++
      results[idx] = await worker(items[idx]!, idx)
    }
  }))
  return results
}
