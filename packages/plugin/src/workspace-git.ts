import {
  WORKSPACE_GIT_DEFAULT_CONTEXT_LINES,
  WORKSPACE_GIT_MAX_CONCURRENT,
  WORKSPACE_GIT_MAX_DIFF_BYTES,
  WORKSPACE_GIT_MAX_FILES,
  WORKSPACE_GIT_MAX_STATUS_STDOUT_BYTES,
  WORKSPACE_GIT_TIMEOUT_MS,
  workspaceGitDiffParamsSchema,
  workspaceGitStatusParamsSchema,
  workspaceGitTurnsParamsSchema,
  type WorkspaceGitDiffResult,
  type WorkspaceGitFileEntry,
  type WorkspaceGitScope,
  type WorkspaceGitStatusResult,
  type WorkspaceGitTurnsResult,
} from '@ds-harness-remote/protocol'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, realpath, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { ExecHostWorkspaceClient } from './exec-host-workspace.js'
import { RpcError, workspaceFileFailure } from './safe-error.js'
import type { ResolvedTurnDiffRepo, WorkspaceTurnDiffStore } from './workspace-turn-diff.js'
import type { ResolvedWorkspaceTarget } from './workspace-upload-authority.js'
import { buildDiffArgs, emptyDiffResult, formatDiffOutput } from './workspace-git/diff.js'
import {
  buildNumstatArgs, emptyStatusResult, isAllowedWorkspaceGitPath, isDubiousOwnershipStderr,
  isNotGitRepoStderr, isStrictAbsolutePath, mapExecHostGitError, mergeNumstatIntoEntries,
  normalizeExecHostGitOutput, parseHeadAndBranchInfo, parseNumstatZ, parsePorcelainZ,
  parseRevParseToplevel, readPathEnv, stripOuterQuotes, summarizeStatusTotals,
} from './workspace-git/parsers.js'
import {
  collectFilterOverrides, createExecHostGitFs, isInsideCanonicalRoot, localWorkspaceGitFs,
  normalizeDirForCompare, validateCanonicalDirectory, validateTargetPath, verifyGitDirOwnership,
  type FilterOverrides, type GitRunResult, type TargetPathCheck, type WorkspaceGitFs,
} from './workspace-git/security.js'
import {
  buildExecHostTurnDiffCallbacks, collectStatusEntries, createUntrackedStatusEntry,
  expandWorkspaceUntrackedDirs, sampleUntrackedFileStats, synthesizeUntrackedFileDiff,
} from './workspace-git/untracked.js'

export { countUnifiedDiffChanges, formatGitDiffPath, isBinaryBuffer, trimIncompleteUtf8Tail } from './workspace-git/diff.js'
export {
  EMPTY_TREE_SHA, classifyTrackedStatus, isAllowedWorkspaceGitPath, isNotGitRepoStderr,
  isUnmergedPair, parsePorcelainZ, splitNulTerminated, stripRepoPrefix, stripUntrackedDirPrefix,
  type ParsedPorcelainEntry,
} from './workspace-git/parsers.js'
export { validateTargetPath, type GitRunResult, type WorkspaceGitFs, type WorkspaceGitFsStat } from './workspace-git/security.js'
export { expandWorkspaceUntrackedDirs, isRegularUntrackedFile } from './workspace-git/untracked.js'

const ROOT_CACHE_TTL_MS = 5_000
const ROOT_CACHE_MAX_ENTRIES = 64
const MAX_STDERR_BYTES = 16 * 1024
const CLOSE_GRACE_MS = 2_000

const SAFE_GIT_ARGS = [
  '--no-pager',
  '--no-optional-locks',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.quotepath=false',
  '-c', 'core.sshCommand=false',
  '-c', 'credential.helper=',
  '-c', 'protocol.allow=never',
  '-c', 'protocol.ext.allow=never',
  '-c', 'diff.external=',
  '-c', 'diff.noprefix=false',
  '-c', 'diff.mnemonicPrefix=false',
  '-c', 'diff.submodule=short',
  '-c', 'status.submoduleSummary=false',
  '-c', 'color.ui=never',
  '-c', 'safe.bareRepository=explicit',
  '-c', 'i18n.logOutputEncoding=UTF-8',
] as const

export interface ResolveGitExecutableOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
}

export interface WorkspaceGitHostOptions {
  timeoutMs?: number
  maxConcurrent?: number
  rootCacheTtlMs?: number
  now?: () => number
  gitExecutable?: string | (() => Promise<string | undefined>)
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  spawnProcess?: typeof spawn
  turnDiffStore?: WorkspaceTurnDiffStore
  execHostWorkspace?: ExecHostWorkspaceClient
}

interface RepoInspection {
  isGitRepo: boolean
  canonicalToplevel?: string
  prefix: string
  hasHead: boolean
  headShortSha?: string
  branch?: string
  filterOverrides?: FilterOverrides
}

interface CachedRoot {
  sourceRoot: string
  root: string
  hostId?: string
  platform?: NodeJS.Platform
  checkedAt: number
}

interface ActiveChild {
  child: ChildProcess
  done: Promise<void>
}

interface InternalRunGitOptions {
  cwd: string
  allowTruncate: boolean
  maxStdoutBytes: number
  filterOverrides?: FilterOverrides
  deadlineMs?: number
  signal?: AbortSignal
}

/**
 * Strip git/pager/askpass overrides from the child process environment so a
 * repository or host shell cannot inject hooks, pagers, or interactive prompts.
 */
export function buildSanitizedGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue
    if (/^GIT_/i.test(key) || /^PAGER$/i.test(key) || /^SSH_ASKPASS$/i.test(key)) continue
    sanitized[key] = value
  }
  sanitized.GIT_TERMINAL_PROMPT = '0'
  sanitized.GIT_OPTIONAL_LOCKS = '0'
  sanitized.GIT_NO_LAZY_FETCH = '1'
  sanitized.GIT_ALLOW_PROTOCOL = ''
  sanitized.GIT_PAGER = 'cat'
  sanitized.LC_ALL = 'C'
  return sanitized
}

async function probeGitCandidateInDir(
  rawEntry: string,
  binaryName: string,
  platform: NodeJS.Platform,
  excludedDirs: ReadonlySet<string>,
): Promise<string | undefined> {
  const dir = stripOuterQuotes(rawEntry, platform)
  if (dir.trim().length === 0 || !isStrictAbsolutePath(dir, platform)) return undefined
  if (excludedDirs.has(normalizeDirForCompare(dir, platform))) return undefined

  let realDir: string
  try {
    realDir = await realpath(dir)
  } catch {
    return undefined
  }
  if (excludedDirs.has(normalizeDirForCompare(realDir, platform))) return undefined

  const candidate = join(dir, binaryName)
  try {
    const info = await stat(candidate)
    if (!info.isFile()) return undefined
    if (excludedDirs.size > 0) {
      const realCandidate = await realpath(candidate)
      if (excludedDirs.has(normalizeDirForCompare(dirname(realCandidate), platform))) return undefined
    }
    await access(candidate, platform === 'win32' ? constants.F_OK : constants.X_OK)
    return candidate
  } catch {
    return undefined
  }
}

/**
 * Resolve the `git` binary by scanning PATH entries explicitly while rejecting
 * empty entries, relative directories, the workspace `cwd`, and non-`.exe`
 * Windows command wrappers (`.cmd`/`.bat`/`.com`).
 */
export async function resolveGitExecutable(options: ResolveGitExecutableOptions = {}): Promise<string | undefined> {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const rawPath = readPathEnv(env, platform)
  if (!rawPath) return undefined

  const delimiter = platform === 'win32' ? ';' : ':'
  const excludedDirs = await collectExcludedDirs(options.cwd, platform)
  const binaryName = platform === 'win32' ? 'git.exe' : 'git'

  for (const rawEntry of rawPath.split(delimiter)) {
    const candidate = await probeGitCandidateInDir(rawEntry, binaryName, platform, excludedDirs)
    if (candidate !== undefined) return candidate
  }

  return undefined
}

/** Per-connection read-only Git status & diff service bound to Host workspace authority. */
export class WorkspaceGitHost {
  private readonly lifetime = new AbortController()
  private readonly activeChildren = new Set<ActiveChild>()
  private readonly rootCache = new Map<string, CachedRoot>()
  private readonly timeoutMs: number
  private readonly maxConcurrent: number
  private readonly rootCacheTtlMs: number
  private readonly now: () => number
  private readonly env: NodeJS.ProcessEnv
  private readonly sanitizedEnv: NodeJS.ProcessEnv
  private readonly platform: NodeJS.Platform
  private readonly gitExecutableOverride?: string | (() => Promise<string | undefined>)
  private readonly spawnProcess: typeof spawn
  private readonly turnDiffStore?: WorkspaceTurnDiffStore
  private readonly execHostWorkspace?: ExecHostWorkspaceClient
  private cachedGitBin?: string
  private inFlight = 0
  private closed = false

  constructor(
    private readonly resolveRoot: (
      sessionId: string,
      signal: AbortSignal,
    ) => Promise<string | ResolvedWorkspaceTarget | undefined>,
    options: WorkspaceGitHostOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? WORKSPACE_GIT_TIMEOUT_MS
    this.maxConcurrent = options.maxConcurrent ?? WORKSPACE_GIT_MAX_CONCURRENT
    this.rootCacheTtlMs = options.rootCacheTtlMs ?? ROOT_CACHE_TTL_MS
    this.now = options.now ?? Date.now
    this.env = options.env ?? process.env
    this.sanitizedEnv = buildSanitizedGitEnv(this.env)
    this.platform = options.platform ?? process.platform
    this.gitExecutableOverride = options.gitExecutable
    this.spawnProcess = options.spawnProcess ?? spawn
    this.turnDiffStore = options.turnDiffStore
    this.execHostWorkspace = options.execHostWorkspace
  }

  /**
   * Resolve and verify the session's Git repository for Host-side turn-diff
   * capture, sharing the same canonical-root and gitdir safety checks.
   */
  async inspectSessionRepo(sessionId: string, signal?: AbortSignal): Promise<ResolvedTurnDiffRepo | undefined> {
    if (this.closed || this.lifetime.signal.aborted || signal?.aborted) return undefined
    const deadlineMs = this.now() + this.timeoutMs
    let resolved: { root: string; fs: WorkspaceGitFs }
    try {
      resolved = await this.resolveCanonicalRoot(sessionId, deadlineMs, signal)
    } catch (error) {
      if (error instanceof RpcError && error.code === 'WORKSPACE_UNAVAILABLE') return undefined
      throw error
    }
    const { root: canonicalRoot, fs } = resolved
    const repo = await this.inspectRepo(canonicalRoot, true, deadlineMs, signal, fs)
    return {
      canonicalRoot,
      isGitRepo: repo.isGitRepo,
      prefix: repo.prefix,
      hasHead: repo.hasHead,
      ...(repo.headShortSha === undefined ? {} : { headShortSha: repo.headShortSha }),
      ...(repo.branch === undefined ? {} : { branch: repo.branch }),
      runGit: (args, opts) => this.runGit(args, {
        ...opts,
        filterOverrides: repo.filterOverrides,
        signal,
      }, fs),
      ...(fs.execHost ? buildExecHostTurnDiffCallbacks(canonicalRoot, fs) : {}),
    }
  }

  async turns(input: unknown): Promise<WorkspaceGitTurnsResult> {
    const params = workspaceGitTurnsParamsSchema.parse(input)
    return this.withConcurrencySlot(async () => {
      const deadlineMs = this.now() + this.timeoutMs
      const { root: canonicalRoot, fs } = await this.resolveCanonicalRoot(params.sessionId, deadlineMs)
      const repo = await this.inspectRepo(canonicalRoot, true, deadlineMs, undefined, fs)
      if (!repo.isGitRepo) {
        return { isGitRepo: false, turns: [] }
      }
      if (this.turnDiffStore === undefined) {
        return {
          isGitRepo: true,
          ...(repo.branch === undefined ? {} : { branch: repo.branch }),
          ...(repo.headShortSha === undefined ? {} : { headShortSha: repo.headShortSha }),
          turns: [],
        }
      }
      const turnsResult = await this.turnDiffStore.listTurns(params.sessionId)
      return {
        ...turnsResult,
        ...(repo.branch === undefined ? {} : { branch: repo.branch }),
        ...(repo.headShortSha === undefined ? {} : { headShortSha: repo.headShortSha }),
      }
    })
  }

  async status(input: unknown): Promise<WorkspaceGitStatusResult> {
    const params = workspaceGitStatusParamsSchema.parse(input)
    const scope: WorkspaceGitScope = params.scope ?? 'all'
    return this.withConcurrencySlot(async () => {
      const deadlineMs = this.now() + this.timeoutMs
      const { root: canonicalRoot, fs } = await this.resolveCanonicalRoot(params.sessionId, deadlineMs)
      const repo = await this.inspectRepo(canonicalRoot, true, deadlineMs, undefined, fs)
      if (!repo.isGitRepo) return emptyStatusResult(scope)
      if (params.turnId !== undefined) {
        return this.getTurnStatusOrThrow(params.sessionId, params.turnId, scope, repo)
      }

      const porcelain = await this.runGit(
        ['--literal-pathspecs', 'status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=all', '--', '.'],
        {
          cwd: canonicalRoot,
          allowTruncate: true,
          maxStdoutBytes: WORKSPACE_GIT_MAX_STATUS_STDOUT_BYTES,
          filterOverrides: repo.filterOverrides,
          deadlineMs,
        },
        fs,
      )
      if (porcelain.exitCode !== 0) {
        if (isNotGitRepoStderr(porcelain.stderr)) return emptyStatusResult(scope)
        throw new RpcError('WORKSPACE_GIT_FAILED', 'The workspace git status command failed.')
      }

      const parsedPorcelain = parsePorcelainZ(porcelain.stdout, porcelain.stdoutTruncated)
      const collected = await collectStatusEntries(
        parsedPorcelain.entries,
        canonicalRoot,
        repo.prefix,
        scope,
        fs,
        parsedPorcelain.truncated,
      )

      let truncated = collected.truncated
      if (scope !== 'staged' && collected.untrackedDirRelPaths.length > 0) {
        const expanded = await this.expandUntrackedDirs(
          canonicalRoot,
          collected.untrackedDirRelPaths,
          collected.seenPaths,
          Math.max(0, WORKSPACE_GIT_MAX_FILES - collected.entries.length),
          repo.filterOverrides,
          deadlineMs,
          fs,
        )
        if (expanded.truncated) truncated = true
        for (const relPath of expanded.files) {
          collected.entries.push(createUntrackedStatusEntry(relPath))
        }
      }

      const totalFiles = collected.entries.length
      if (totalFiles > WORKSPACE_GIT_MAX_FILES) truncated = true
      const files = collected.entries.slice(0, WORKSPACE_GIT_MAX_FILES)

      if (collected.hasTrackedChanges) {
        const stillGitRepo = await this.applyTrackedNumstat(canonicalRoot, files, scope, repo, deadlineMs, fs)
        if (!stillGitRepo) return emptyStatusResult(scope)
      }

      await sampleUntrackedFileStats(canonicalRoot, files, fs)
      const { totalAdditions, totalDeletions } = summarizeStatusTotals(files)

      return {
        isGitRepo: true,
        ...(repo.branch === undefined ? {} : { branch: repo.branch }),
        ...(repo.headShortSha === undefined ? {} : { headShortSha: repo.headShortSha }),
        hasHead: repo.hasHead,
        scope,
        files,
        totalFiles,
        truncated,
        totalAdditions,
        totalDeletions,
      }
    })
  }

  async diff(input: unknown): Promise<WorkspaceGitDiffResult> {
    const params = workspaceGitDiffParamsSchema.parse(input)
    const scope: WorkspaceGitScope = params.scope ?? 'all'
    const contextLines = params.contextLines ?? WORKSPACE_GIT_DEFAULT_CONTEXT_LINES
    const requestedPath = params.path

    if (requestedPath !== undefined && !isAllowedWorkspaceGitPath(requestedPath)) {
      throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is invalid.', 'outside-root')
    }

    return this.withConcurrencySlot(async () => {
      const deadlineMs = this.now() + this.timeoutMs
      const { root: canonicalRoot, fs } = await this.resolveCanonicalRoot(params.sessionId, deadlineMs)
      const targetCheck = requestedPath !== undefined
        ? await validateTargetPath(canonicalRoot, requestedPath, fs)
        : undefined

      const repo = await this.inspectRepo(canonicalRoot, false, deadlineMs, undefined, fs)
      if (!repo.isGitRepo) return emptyDiffResult(scope, requestedPath, false)
      if (params.turnId !== undefined) {
        if (this.turnDiffStore === undefined) {
          throw new RpcError('NOT_FOUND', 'The requested turn diff is unavailable.')
        }
        return this.turnDiffStore.getTurnDiff(params.sessionId, params.turnId, requestedPath, scope, contextLines)
      }

      const untrackedDiff = await this.trySynthesizeUntrackedDiff(
        canonicalRoot,
        requestedPath,
        scope,
        targetCheck,
        repo,
        deadlineMs,
        fs,
      )
      if (untrackedDiff !== undefined) return untrackedDiff

      const diffResult = await this.runGit(buildDiffArgs(scope, repo.hasHead, contextLines, requestedPath), {
        cwd: canonicalRoot,
        allowTruncate: true,
        maxStdoutBytes: WORKSPACE_GIT_MAX_DIFF_BYTES,
        filterOverrides: repo.filterOverrides,
        deadlineMs,
      }, fs)
      if (diffResult.exitCode !== 0) {
        if (isNotGitRepoStderr(diffResult.stderr)) {
          return emptyDiffResult(scope, requestedPath, false)
        }
        throw new RpcError('WORKSPACE_GIT_FAILED', 'The workspace git diff command failed.')
      }

      return formatDiffOutput(diffResult.stdout, diffResult.stdoutTruncated, scope, requestedPath)
    })
  }

  async closeAll(): Promise<void> {
    this.closed = true
    this.lifetime.abort()
    this.rootCache.clear()
    const pending: Promise<void>[] = []
    for (const active of this.activeChildren) {
      killProcess(active.child)
      pending.push(active.done)
    }
    if (pending.length === 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, CLOSE_GRACE_MS)
        timer.unref?.()
      }),
    ])
    if (timer !== undefined) clearTimeout(timer)
  }

  private getTurnStatusOrThrow(
    sessionId: string,
    turnId: string,
    scope: WorkspaceGitScope,
    repo: RepoInspection,
  ): Promise<WorkspaceGitStatusResult> {
    if (this.turnDiffStore === undefined) {
      throw new RpcError('NOT_FOUND', 'The requested turn diff is unavailable.')
    }
    return this.turnDiffStore.getTurnStatus(sessionId, turnId, scope, {
      branch: repo.branch,
      headShortSha: repo.headShortSha,
      hasHead: repo.hasHead,
    })
  }

  private async applyTrackedNumstat(
    canonicalRoot: string,
    files: readonly WorkspaceGitFileEntry[],
    scope: WorkspaceGitScope,
    repo: RepoInspection,
    deadlineMs: number,
    fs: WorkspaceGitFs,
  ): Promise<boolean> {
    const numstat = await this.runGit(buildNumstatArgs(scope, repo.hasHead), {
      cwd: canonicalRoot,
      allowTruncate: true,
      maxStdoutBytes: WORKSPACE_GIT_MAX_STATUS_STDOUT_BYTES,
      filterOverrides: repo.filterOverrides,
      deadlineMs,
    }, fs)
    if (numstat.exitCode === 0) {
      mergeNumstatIntoEntries(files, parseNumstatZ(numstat.stdout, numstat.stdoutTruncated))
      return true
    }
    return !isNotGitRepoStderr(numstat.stderr)
  }

  private async trySynthesizeUntrackedDiff(
    canonicalRoot: string,
    requestedPath: string | undefined,
    scope: WorkspaceGitScope,
    targetCheck: TargetPathCheck | undefined,
    repo: RepoInspection,
    deadlineMs: number,
    fs: WorkspaceGitFs,
  ): Promise<WorkspaceGitDiffResult | undefined> {
    if (requestedPath === undefined || scope === 'staged' || !targetCheck?.exists || !targetCheck.isFile) {
      return undefined
    }
    const [tracked, ignored] = await Promise.all([
      this.isPathTrackedInIndexOrHead(
        canonicalRoot,
        requestedPath,
        repo.prefix,
        repo.hasHead,
        repo.filterOverrides,
        deadlineMs,
        fs,
      ),
      this.isPathIgnored(canonicalRoot, requestedPath, repo.filterOverrides, deadlineMs, fs),
    ])
    if (tracked) return undefined
    if (ignored) return emptyDiffResult(scope, requestedPath, true)
    return synthesizeUntrackedFileDiff(targetCheck.absolutePath, requestedPath, scope, fs)
  }

  private async withConcurrencySlot<T>(operation: () => Promise<T>): Promise<T> {
    this.assertLive()
    if (this.inFlight >= this.maxConcurrent) {
      throw new RpcError('RATE_LIMITED', 'Too many workspace git requests are pending.', undefined, true)
    }
    this.inFlight += 1
    try {
      return await operation()
    } finally {
      this.inFlight -= 1
    }
  }

  private assertLive(): void {
    if (this.closed || this.lifetime.signal.aborted) {
      throw new RpcError('WORKSPACE_GIT_CLOSED', 'The workspace git service is closed.')
    }
  }

  private remainingTimeoutMs(deadlineMs?: number): number {
    if (deadlineMs === undefined) return this.timeoutMs
    const remaining = deadlineMs - this.now()
    if (remaining <= 0) {
      throw new RpcError('RPC_TIMEOUT', 'The workspace git command timed out.', undefined, true)
    }
    return Math.min(this.timeoutMs, remaining)
  }

  private async workspaceFsFor(hostId?: string, platform?: NodeJS.Platform): Promise<WorkspaceGitFs> {
    if (hostId === undefined) return localWorkspaceGitFs
    const client = this.execHostWorkspace
    if (client === undefined) {
      throw workspaceFileFailure('WORKSPACE_UNAVAILABLE', 'The session workspace is unavailable.', 'authority-unavailable')
    }
    let resolvedPlatform = platform
    if (resolvedPlatform === undefined) {
      try {
        resolvedPlatform = await client.platform(
          hostId,
          AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(this.timeoutMs)]),
        ) as NodeJS.Platform
      } catch {
        throw workspaceFileFailure('WORKSPACE_UNAVAILABLE', 'The session workspace is unavailable.', 'authority-unavailable')
      }
    }
    return createExecHostGitFs(
      client,
      hostId,
      resolvedPlatform ?? 'linux' as NodeJS.Platform,
      this.lifetime.signal,
      this.timeoutMs,
    )
  }

  private async tryResolveCachedRoot(sessionId: string): Promise<{ root: string; fs: WorkspaceGitFs } | undefined> {
    const cached = this.rootCache.get(sessionId)
    if (cached === undefined || this.now() - cached.checkedAt >= this.rootCacheTtlMs) {
      return undefined
    }
    try {
      const fs = await this.workspaceFsFor(cached.hostId, cached.platform)
      const canonical = await validateCanonicalDirectory(cached.sourceRoot, fs)
      if (canonical === cached.root) return { root: canonical, fs }
    } catch {
      // Fall through to re-resolve through authority on mismatch or change.
    }
    this.rootCache.delete(sessionId)
    return undefined
  }

  private cacheCanonicalRoot(
    sessionId: string,
    sourceRoot: string,
    canonical: string,
    hostId: string | undefined,
    platform: NodeJS.Platform,
  ): void {
    this.rootCache.delete(sessionId)
    this.rootCache.set(sessionId, {
      sourceRoot,
      root: canonical,
      ...(hostId === undefined ? {} : { hostId }),
      platform,
      checkedAt: this.now(),
    })
    if (this.rootCache.size > ROOT_CACHE_MAX_ENTRIES) {
      const oldest = this.rootCache.keys().next().value
      if (oldest !== undefined) this.rootCache.delete(oldest)
    }
  }

  private async resolveCanonicalRoot(
    sessionId: string,
    deadlineMs?: number,
    externalSignal?: AbortSignal,
  ): Promise<{ root: string; fs: WorkspaceGitFs }> {
    this.assertLive()
    if (externalSignal?.aborted) {
      throw new RpcError('WORKSPACE_GIT_CLOSED', 'The workspace git operation was aborted.')
    }
    const cached = await this.tryResolveCachedRoot(sessionId)
    if (cached !== undefined) return cached

    const remainingMs = this.remainingTimeoutMs(deadlineMs)
    const signal = AbortSignal.any([
      this.lifetime.signal,
      ...(externalSignal === undefined ? [] : [externalSignal]),
      AbortSignal.timeout(remainingMs),
    ])
    let source: string | ResolvedWorkspaceTarget | undefined
    try {
      source = await this.resolveRoot(sessionId, signal)
    } catch {
      this.assertLive()
      throw workspaceFileFailure('WORKSPACE_UNAVAILABLE', 'The session workspace is unavailable.', 'authority-unavailable')
    }
    this.assertLive()

    const target: ResolvedWorkspaceTarget = typeof source === 'string' ? { root: source } : (source ?? { root: '' })
    if (typeof target.root !== 'string' || target.root.length === 0) {
      throw workspaceFileFailure('WORKSPACE_UNAVAILABLE', 'The session workspace is unavailable.', 'authority-unavailable')
    }
    const fs = await this.workspaceFsFor(target.hostId)
    if (!fs.path.isAbsolute(target.root)) {
      throw workspaceFileFailure('WORKSPACE_UNAVAILABLE', 'The session workspace is unavailable.', 'root-invalid')
    }

    let canonical: string
    try {
      canonical = await validateCanonicalDirectory(target.root, fs)
    } catch {
      throw workspaceFileFailure('WORKSPACE_UNAVAILABLE', 'The session workspace is unavailable.', 'root-invalid')
    }

    this.cacheCanonicalRoot(sessionId, target.root, canonical, target.hostId, fs.platform)
    return { root: canonical, fs }
  }

  private async getGitBin(cwd: string): Promise<string> {
    if (typeof this.gitExecutableOverride === 'string') {
      return this.gitExecutableOverride
    }
    if (typeof this.gitExecutableOverride === 'function') {
      const resolved = await this.gitExecutableOverride()
      if (!resolved) {
        throw new RpcError('WORKSPACE_GIT_UNAVAILABLE', 'Git is unavailable on this Host.')
      }
      return resolved
    }
    if (this.cachedGitBin !== undefined) {
      const binDir = dirname(this.cachedGitBin)
      if (!(await isSameDirectory(binDir, cwd, this.platform))) {
        return this.cachedGitBin
      }
    }
    const resolved = await resolveGitExecutable({ cwd, env: this.env, platform: this.platform })
    if (resolved === undefined) {
      throw new RpcError('WORKSPACE_GIT_UNAVAILABLE', 'Git is unavailable on this Host.')
    }
    this.cachedGitBin = resolved
    return resolved
  }

  private async inspectRepo(
    canonicalRoot: string,
    includeBranchInfo: boolean,
    deadlineMs?: number,
    signal?: AbortSignal,
    fs: WorkspaceGitFs = localWorkspaceGitFs,
  ): Promise<RepoInspection> {
    const toplevelResult = await this.runGit(['rev-parse', '--show-toplevel', '--absolute-git-dir'], {
      cwd: canonicalRoot,
      allowTruncate: false,
      maxStdoutBytes: 16 * 1024,
      deadlineMs,
      signal,
    }, fs)
    if (toplevelResult.exitCode !== 0) {
      if (isNotGitRepoStderr(toplevelResult.stderr)) {
        return { isGitRepo: false, prefix: '', hasHead: false }
      }
      throw new RpcError('WORKSPACE_GIT_FAILED', 'Failed to inspect the Git repository.')
    }

    const { rawToplevel, rawGitDir } = parseRevParseToplevel(toplevelResult.stdout)
    if (rawToplevel.length === 0) {
      return { isGitRepo: false, prefix: '', hasHead: false }
    }

    let canonicalToplevel: string
    try {
      canonicalToplevel = await fs.realpath(rawToplevel)
    } catch {
      throw workspaceFileFailure('WORKSPACE_UNAVAILABLE', 'The session workspace is unavailable.', 'root-invalid')
    }

    if (!isInsideCanonicalRoot(canonicalToplevel, canonicalRoot, fs)) {
      throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The workspace is outside its Git repository.', 'outside-root')
    }
    const rel = fs.path.relative(canonicalToplevel, canonicalRoot)
    const prefix = rel.length === 0 ? '' : `${rel.split(fs.path.sep).join('/')}/`

    const boundRunGit = (args: readonly string[], opts: InternalRunGitOptions) => this.runGit(args, opts, fs)
    await verifyGitDirOwnership(canonicalToplevel, rawGitDir, boundRunGit, deadlineMs, signal, fs)

    const [headResult, branchResult, filterOverrides] = await Promise.all([
      this.runGit(['rev-parse', '--verify', '--quiet', '--short', 'HEAD'], {
        cwd: canonicalRoot,
        allowTruncate: false,
        maxStdoutBytes: 1024,
        deadlineMs,
        signal,
      }, fs),
      includeBranchInfo
        ? this.runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], {
            cwd: canonicalRoot,
            allowTruncate: false,
            maxStdoutBytes: 1024,
            deadlineMs,
            signal,
          }, fs)
        : Promise.resolve(undefined),
      collectFilterOverrides(canonicalRoot, this.sanitizedEnv, boundRunGit, deadlineMs, signal, fs),
    ])

    const { hasHead, headShortSha, branch } = parseHeadAndBranchInfo(headResult, branchResult)
    return {
      isGitRepo: true,
      canonicalToplevel,
      prefix,
      hasHead,
      headShortSha,
      branch,
      filterOverrides,
    }
  }

  private async isPathTrackedInIndexOrHead(
    canonicalRoot: string,
    relPath: string,
    prefix: string,
    hasHead: boolean,
    filterOverrides?: FilterOverrides,
    deadlineMs?: number,
    fs: WorkspaceGitFs = localWorkspaceGitFs,
  ): Promise<boolean> {
    const lsFiles = await this.runGit(['--literal-pathspecs', 'ls-files', '--error-unmatch', '--', relPath], {
      cwd: canonicalRoot,
      allowTruncate: false,
      maxStdoutBytes: 8 * 1024,
      filterOverrides,
      deadlineMs,
    }, fs)
    if (lsFiles.exitCode === 0) return true
    if (!hasHead) return false

    const inHead = await this.runGit(['cat-file', '-e', `HEAD:${prefix}${relPath}`], {
      cwd: canonicalRoot,
      allowTruncate: false,
      maxStdoutBytes: 1024,
      filterOverrides,
      deadlineMs,
    }, fs)
    return inHead.exitCode === 0
  }

  private async isPathIgnored(
    canonicalRoot: string,
    relPath: string,
    filterOverrides?: FilterOverrides,
    deadlineMs?: number,
    fs: WorkspaceGitFs = localWorkspaceGitFs,
  ): Promise<boolean> {
    const check = await this.runGit(['check-ignore', '-q', '--', relPath], {
      cwd: canonicalRoot,
      allowTruncate: false,
      maxStdoutBytes: 4 * 1024,
      filterOverrides,
      deadlineMs,
    }, fs)
    if (check.exitCode === 0) return true
    if (check.exitCode === 1) return false
    return true
  }

  private async expandUntrackedDirs(
    canonicalRoot: string,
    dirRelPaths: readonly string[],
    seenPaths: Set<string>,
    remainingBudget: number,
    filterOverrides?: FilterOverrides,
    deadlineMs?: number,
    fs: WorkspaceGitFs = localWorkspaceGitFs,
  ): Promise<{ files: string[]; truncated: boolean }> {
    return expandWorkspaceUntrackedDirs(
      canonicalRoot,
      dirRelPaths,
      seenPaths,
      remainingBudget,
      (args, opts) => this.runGit(args, { ...opts, filterOverrides }, fs),
      () => this.assertLive(),
      deadlineMs,
      fs,
    )
  }

  private async runGit(
    args: readonly string[],
    options: InternalRunGitOptions,
    fs: WorkspaceGitFs = localWorkspaceGitFs,
  ): Promise<GitRunResult> {
    this.assertLive()
    if (options.signal?.aborted) {
      throw new RpcError('WORKSPACE_GIT_CLOSED', 'The workspace git operation was aborted.')
    }
    if (fs.execHost) return this.runExecHostGit(args, options, fs)
    const remainingMs = this.remainingTimeoutMs(options.deadlineMs)
    const gitBin = await this.getGitBin(options.cwd)
    this.assertLive()
    if (options.signal?.aborted) {
      throw new RpcError('WORKSPACE_GIT_CLOSED', 'The workspace git operation was aborted.')
    }
    const childTimeoutMs = this.remainingTimeoutMs(options.deadlineMs)
    const spawnArgs = options.filterOverrides !== undefined
      ? [...SAFE_GIT_ARGS, ...options.filterOverrides.args, ...args]
      : [...SAFE_GIT_ARGS, ...args]
    const spawnEnv = options.filterOverrides !== undefined
      ? options.filterOverrides.env
      : this.sanitizedEnv

    return new Promise<GitRunResult>((resolvePromise, rejectPromise) => {
      const child = this.spawnProcess(gitBin, spawnArgs, {
        cwd: options.cwd,
        env: spawnEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })

      let settled = false
      let timedOut = false
      let aborted = false
      let stdoutTruncated = false
      let stdoutBytes = 0
      let stderrBytes = 0
      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []

      let markDone!: () => void
      const done = new Promise<void>(resolveDone => {
        markDone = resolveDone
      })
      const activeEntry: ActiveChild = { child, done }
      this.activeChildren.add(activeEntry)

      const cleanup = () => {
        clearTimeout(timer)
        this.lifetime.signal.removeEventListener('abort', onAbort)
        options.signal?.removeEventListener('abort', onAbort)
        this.activeChildren.delete(activeEntry)
        markDone()
      }

      const onAbort = () => {
        aborted = true
        killProcess(child)
      }
      this.lifetime.signal.addEventListener('abort', onAbort, { once: true })
      options.signal?.addEventListener('abort', onAbort, { once: true })
      if (this.lifetime.signal.aborted || options.signal?.aborted) {
        onAbort()
      }

      const timer = setTimeout(() => {
        timedOut = true
        killProcess(child)
      }, Math.min(remainingMs, childTimeoutMs))
      timer.unref?.()

      child.stdout.on('data', (chunk: Buffer) => {
        if (stdoutTruncated) return
        if (stdoutBytes + chunk.length > options.maxStdoutBytes) {
          const remaining = options.maxStdoutBytes - stdoutBytes
          if (remaining > 0) {
            stdoutChunks.push(chunk.subarray(0, remaining))
            stdoutBytes += remaining
          }
          stdoutTruncated = true
          killProcess(child)
          return
        }
        stdoutChunks.push(chunk)
        stdoutBytes += chunk.length
      })

      child.stderr.on('data', (chunk: Buffer) => {
        if (stderrBytes >= MAX_STDERR_BYTES) return
        const remaining = MAX_STDERR_BYTES - stderrBytes
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
        stderrChunks.push(slice)
        stderrBytes += slice.length
      })

      child.once('error', (error: NodeJS.ErrnoException) => {
        if (settled) return
        settled = true
        cleanup()
        if (aborted) {
          rejectPromise(new RpcError('WORKSPACE_GIT_CLOSED', 'The workspace git service is closed.'))
          return
        }
        if (error.code === 'ENOENT') {
          rejectPromise(new RpcError('WORKSPACE_GIT_UNAVAILABLE', 'Git is unavailable on this Host.'))
          return
        }
        rejectPromise(new RpcError('WORKSPACE_GIT_FAILED', 'The workspace git command failed.'))
      })

      child.once('close', (code) => {
        if (settled) return
        settled = true
        cleanup()
        const stdout = Buffer.concat(stdoutChunks)
        const stderr = Buffer.concat(stderrChunks).toString('utf8')

        if (aborted) {
          rejectPromise(new RpcError('WORKSPACE_GIT_CLOSED', 'The workspace git service is closed.'))
          return
        }
        if (timedOut) {
          rejectPromise(new RpcError('RPC_TIMEOUT', 'The workspace git command timed out.', undefined, true))
          return
        }
        if (stdoutTruncated && options.allowTruncate) {
          resolvePromise({ exitCode: 0, stdout, stderr, stdoutTruncated: true })
          return
        }
        if (code !== 0 && isDubiousOwnershipStderr(stderr)) {
          rejectPromise(new RpcError(
            'WORKSPACE_GIT_UNSAFE_REPO',
            'Git rejected this workspace because of repository ownership checks.',
          ))
          return
        }
        resolvePromise({
          exitCode: code ?? 1,
          stdout,
          stderr,
          stdoutTruncated,
        })
      })
    })
  }

  private async runExecHostGit(
    args: readonly string[],
    options: InternalRunGitOptions,
    fs: WorkspaceGitFs,
  ): Promise<GitRunResult> {
    this.assertLive()
    if (options.signal?.aborted) {
      throw new RpcError('WORKSPACE_GIT_CLOSED', 'The workspace git operation was aborted.')
    }
    const remainingMs = this.remainingTimeoutMs(options.deadlineMs)
    const client = this.execHostWorkspace
    if (client === undefined || fs.hostId === undefined) {
      throw new RpcError('WORKSPACE_GIT_UNAVAILABLE', 'Git is unavailable on this execution host.')
    }
    const spawnArgs = options.filterOverrides !== undefined
      ? [...SAFE_GIT_ARGS, ...options.filterOverrides.args, ...args]
      : [...SAFE_GIT_ARGS, ...args]
    // Blob content is raw bytes; env.exec only returns UTF-8 text, so ask the
    // runner to base64-encode stdout on the execution host.
    const binaryStdout = args.includes('cat-file') && args.includes('blob')
    const timeout = new AbortController()
    const timer = setTimeout(() => {
      timeout.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
    }, remainingMs)
    timer.unref?.()
    const signal = AbortSignal.any([
      this.lifetime.signal,
      ...(options.signal === undefined ? [] : [options.signal]),
      timeout.signal,
    ])
    try {
      const result = await client.git(fs.hostId, ['git', ...spawnArgs], options.cwd, signal, binaryStdout
        ? { encoding: 'base64', rcMarker: `dsh-remote-rc-${randomUUID()}` }
        : undefined)
      return normalizeExecHostGitOutput(result, options.maxStdoutBytes, options.allowTruncate)
    } catch (error) {
      throw mapExecHostGitError(error, this.lifetime.signal.aborted || Boolean(options.signal?.aborted), timeout.signal.aborted)
    } finally {
      clearTimeout(timer)
    }
  }
}

async function collectExcludedDirs(cwd: string | undefined, platform: NodeJS.Platform): Promise<Set<string>> {
  const excluded = new Set<string>()
  if (!cwd) return excluded
  excluded.add(normalizeDirForCompare(cwd, platform))
  try {
    const canonical = await realpath(cwd)
    excluded.add(normalizeDirForCompare(canonical, platform))
  } catch {
    // Missing cwd still excludes the literal path string.
  }
  return excluded
}

async function isSameDirectory(left: string, right: string, platform: NodeJS.Platform): Promise<boolean> {
  if (normalizeDirForCompare(left, platform) === normalizeDirForCompare(right, platform)) return true
  try {
    const [realLeft, realRight] = await Promise.all([realpath(left), realpath(right)])
    return normalizeDirForCompare(realLeft, platform) === normalizeDirForCompare(realRight, platform)
  } catch {
    return false
  }
}

function killProcess(child: ChildProcess): void {
  try {
    child.kill('SIGKILL')
  } catch {
    // Process may have already exited.
  }
}
