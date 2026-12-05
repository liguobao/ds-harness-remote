import {
  WORKSPACE_GIT_MAX_CONCURRENT,
  WORKSPACE_GIT_MAX_STATUS_STDOUT_BYTES,
  WORKSPACE_WORKTREE_MAX_BRANCHES,
  WORKSPACE_WORKTREE_MAX_WORKTREES,
  isSafeGitBranchName,
  isSafeWorktreeName,
  worktreeBranchNameSchema,
  worktreeDirNameSchema,
  workspaceWorktreeCreateParamsSchema,
  workspaceWorktreeInspectParamsSchema,
  workspaceWorktreeListParamsSchema,
  workspaceWorktreeRemoveParamsSchema,
  type WorktreeTarget,
  type WorkspaceWorktreeCreateParams,
  type WorkspaceWorktreeCreateResult,
  type WorkspaceWorktreeInspectBranch,
  type WorkspaceWorktreeInspectEntry,
  type WorkspaceWorktreeInspectReason,
  type WorkspaceWorktreeInspectResult,
  type WorkspaceWorktreeListItem,
  type WorkspaceWorktreeListResult,
  type WorkspaceWorktreeRemoveResult,
} from '@dsh-remote/protocol'
import type { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from 'node:path'
import type { WorktreeRouteBody } from './plugin-route-bridge.js'
import { RpcError } from './safe-error.js'
import { assertSafeLayout, validateWorktreeResult } from './worktree-route-guard.js'
import {
  GitRepoRunner,
  isBareRepoStderr,
  isNotGitRepoStderr,
  isPathOutside,
  normalizeDirForCompare,
  parsePorcelainZ,
  splitNulTerminated,
  validateWorkspaceDirectory,
  type FilterOverrides,
} from './workspace-git.js'

const DEFAULT_WORKTREE_TIMEOUT_MS = 30_000
const MAX_OPERATION_CACHE = 256
const MAX_WORKTREE_STDOUT_BYTES = 1024 * 1024
const MANAGED_PARENT_SEGMENTS = ['.dsh', 'gitworktree'] as const

export interface WorktreeResolvedTarget {
  backend: string
  workspacePath: string
  workspaceId?: string
}

export interface WorktreeAuthority {
  resolveTarget(target: WorktreeTarget, signal: AbortSignal): Promise<WorktreeResolvedTarget | undefined>
  /** Optional scoped resolver reused across a single `list()` call to share catalog lookups. */
  openLookupScope?(): (target: WorktreeTarget, signal: AbortSignal) => Promise<WorktreeResolvedTarget | undefined>
  /** Check whether any active or running session is bound to or running in `worktreePath` across all backends. */
  hasActiveSession?(worktreePath: string, signal: AbortSignal): Promise<boolean>
  registerWorktreeWorkspace(
    backend: string,
    worktreePath: string,
    title: string | undefined,
    parentWorkspaceId: string | undefined,
    signal: AbortSignal,
    options?: { requireDedicated?: boolean },
  ): Promise<string | undefined>
  unregisterWorktreeWorkspace(
    backend: string,
    worktreePath: string,
    signal: AbortSignal,
  ): Promise<boolean>
}

export interface HarnessWorktreeRoute {
  resolveMainWorkspace(
    mainRepoRoot: string,
    preferredWorkspaceId: string | undefined,
    signal: AbortSignal,
  ): Promise<{ workspaceId: string; repoPath: string } | undefined>
  createWorktree(
    body: WorktreeRouteBody,
    signal: AbortSignal,
  ): Promise<{ status: number; json: unknown }>
}

export interface WorkspaceWorktreeHostOptions {
  timeoutMs?: number
  maxConcurrent?: number
  now?: () => number
  gitExecutable?: string | (() => Promise<string | undefined>)
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  spawnProcess?: typeof spawn
  harnessWorktreeRoute?: HarnessWorktreeRoute
}

type RepoVerifyOutcome =
  | {
    kind: 'ready'
    canonicalWorkspacePath: string
    canonicalToplevel: string
    mainRepoRoot: string
    canonicalCommonDir: string
    managedParent: string
    isWorktree: boolean
    isManagedWorktree: boolean
    hasHead: boolean
    headShortSha?: string
    currentBranch?: string
    dirty: boolean
    changedFilesCount: number
    filterOverrides?: FilterOverrides
  }
  | {
    kind: 'invalid'
    reason: WorkspaceWorktreeInspectReason
    workspacePath?: string
  }

interface OperationEntry {
  fingerprint: string
  pending: Promise<WorkspaceWorktreeCreateResult>
}

/**
 * Per-connection Host service for `workspace.worktree.{inspect,list,create,remove}`.
 * Resolves all targets strictly through `WorktreeAuthority`, enforces Git
 * ownership/symlink/filter safety invariants, and isolates managed worktrees
 * under `<mainRepoRoot>/.dsh/gitworktree/<worktreeName>`.
 */
export class WorkspaceWorktreeHost {
  private readonly runner: GitRepoRunner
  private readonly operations = new Map<string, OperationEntry>()
  private readonly harnessWorktreeRoute?: HarnessWorktreeRoute

  constructor(
    private readonly authority: WorktreeAuthority,
    options: WorkspaceWorktreeHostOptions = {},
  ) {
    this.harnessWorktreeRoute = options.harnessWorktreeRoute
    this.runner = new GitRepoRunner({
      timeoutMs: options.timeoutMs ?? DEFAULT_WORKTREE_TIMEOUT_MS,
      maxConcurrent: options.maxConcurrent ?? WORKSPACE_GIT_MAX_CONCURRENT,
      now: options.now,
      gitExecutable: options.gitExecutable,
      env: options.env,
      platform: options.platform,
      spawnProcess: options.spawnProcess,
      errorCodes: {
        closed: 'WORKTREE_CLOSED',
        unavailable: 'WORKTREE_UNAVAILABLE',
        unsafeRepo: 'WORKTREE_UNSAFE_REPO',
        failed: 'WORKTREE_FAILED',
      },
    })
  }

  private get platform(): NodeJS.Platform { return this.runner.platform }
  private get now(): () => number { return this.runner.now }
  private get timeoutMs(): number { return this.runner.timeoutMs }

  async close(): Promise<void> {
    this.operations.clear()
    await this.runner.closeAll()
  }

  async inspect(input: unknown): Promise<WorkspaceWorktreeInspectResult> {
    const params = workspaceWorktreeInspectParamsSchema.parse(input)
    return this.runner.withConcurrencySlot(async () => {
      const deadlineMs = this.now() + this.timeoutMs
      const signal = this.createSignal(deadlineMs)
      const resolved = await this.resolveTargetStrict(params.target, signal)
      const repo = await this.verifyRepo(resolved.workspacePath, { includeDirty: true, deadlineMs, signal })
      if (repo.kind === 'invalid') {
        return {
          isGitRepo: false,
          reason: repo.reason,
          ...(repo.workspacePath === undefined ? {} : { workspacePath: repo.workspacePath }),
          isWorktree: false,
          isManagedWorktree: false,
          hasHead: false,
          dirty: false,
          changedFilesCount: 0,
          branches: [],
          worktrees: [],
        }
      }

      const [worktrees, branches] = await Promise.all([
        this.listRepoWorktrees(repo, deadlineMs, signal),
        this.listRepoBranches(repo, deadlineMs, signal),
      ])

      const checkedOutBranches = new Set(
        worktrees.map(item => item.branch).filter((b): b is string => b !== undefined),
      )
      const branchEntries: WorkspaceWorktreeInspectBranch[] = branches.map(item => ({
        name: item.name,
        current: item.name === repo.currentBranch || item.current,
        checkedOutInWorktree: checkedOutBranches.has(item.name),
      }))

      return {
        isGitRepo: true,
        mainRepoPath: repo.mainRepoRoot,
        workspacePath: repo.canonicalWorkspacePath,
        isWorktree: repo.isWorktree,
        isManagedWorktree: repo.isManagedWorktree,
        ...(repo.currentBranch === undefined ? {} : { currentBranch: repo.currentBranch }),
        ...(repo.headShortSha === undefined ? {} : { headShortSha: repo.headShortSha }),
        hasHead: repo.hasHead,
        dirty: repo.dirty,
        changedFilesCount: repo.changedFilesCount,
        branches: branchEntries,
        worktrees,
      }
    })
  }

  async list(input: unknown): Promise<WorkspaceWorktreeListResult> {
    const params = workspaceWorktreeListParamsSchema.parse(input)
    return this.runner.withConcurrencySlot(async () => {
      const deadlineMs = this.now() + this.timeoutMs
      const signal = this.createSignal(deadlineMs)
      const includeDirty = params.includeDirty === true
      const resolveTarget = this.authority.openLookupScope?.()
        ?? ((target: WorktreeTarget, targetSignal: AbortSignal) => this.authority.resolveTarget(target, targetSignal))
      const repoByRawPath = new Map<string, RepoVerifyOutcome>()
      const readyByCanonicalPath = new Map<string, Extract<RepoVerifyOutcome, { kind: 'ready' }>>()
      const items: WorkspaceWorktreeListItem[] = []

      for (const target of params.targets) {
        this.runner.assertLive()
        let resolved: WorktreeResolvedTarget | undefined
        try {
          resolved = await resolveTarget(target, signal)
        } catch (error) {
          this.runner.assertLive()
          if (error instanceof RpcError && (error.code === 'WORKTREE_CLOSED' || error.code === 'RPC_TIMEOUT')) {
            throw error
          }
          resolved = undefined
        }

        if (resolved === undefined) {
          items.push({
            target,
            isGitRepo: false,
            isWorktree: false,
            isManagedWorktree: false,
          })
          continue
        }

        const resolvedKey = normalizeDirForCompare(resolve(resolved.workspacePath), this.platform)
        let repo = repoByRawPath.get(resolvedKey)
        if (repo === undefined) {
          const leafStat = await lstat(resolved.workspacePath).catch(() => undefined)
          const canonicalPath = leafStat !== undefined && !leafStat.isSymbolicLink()
            ? await realpath(resolved.workspacePath).catch(() => undefined)
            : undefined
          const canonicalKey = canonicalPath === undefined
            ? undefined
            : normalizeDirForCompare(canonicalPath, this.platform)
          const cachedReady = canonicalKey === undefined ? undefined : readyByCanonicalPath.get(canonicalKey)
          if (cachedReady !== undefined) {
            repo = cachedReady
          } else {
            repo = await this.verifyRepo(resolved.workspacePath, { includeDirty, deadlineMs, signal })
            if (repo.kind === 'ready' && canonicalKey !== undefined) {
              readyByCanonicalPath.set(canonicalKey, repo)
            }
          }
          repoByRawPath.set(resolvedKey, repo)
        }
        if (repo.kind === 'invalid') {
          items.push({
            target,
            isGitRepo: false,
            isWorktree: false,
            isManagedWorktree: false,
          })
          continue
        }

        items.push({
          target,
          isGitRepo: true,
          isWorktree: repo.isWorktree,
          isManagedWorktree: repo.isManagedWorktree,
          mainRepoPath: repo.mainRepoRoot,
          worktreePath: repo.canonicalToplevel,
          ...(repo.currentBranch === undefined ? {} : { branch: repo.currentBranch }),
          ...(repo.headShortSha === undefined ? {} : { headShortSha: repo.headShortSha }),
          ...(includeDirty ? { dirty: repo.dirty, changedFilesCount: repo.changedFilesCount } : {}),
        })
      }

      return { items }
    })
  }

  async create(input: unknown): Promise<WorkspaceWorktreeCreateResult> {
    const params = workspaceWorktreeCreateParamsSchema.parse(input)
    const operationId = params.operationId
    if (operationId !== undefined) {
      const fingerprint = createFingerprint(params)
      const existing = this.operations.get(operationId)
      if (existing !== undefined) {
        if (existing.fingerprint !== fingerprint) {
          throw new RpcError('REQUEST_CONFLICT', 'The operationId was already used with different worktree parameters.')
        }
        return existing.pending
      }
      const entry: OperationEntry = {
        fingerprint,
        pending: undefined!,
      }
      let mutated = false
      let rolledBack = false
      const pending = this.executeCreate(params, () => { mutated = true }, () => { rolledBack = true }).catch(error => {
        if ((!mutated || rolledBack) && this.operations.get(operationId) === entry) {
          this.operations.delete(operationId)
        }
        throw error
      })
      entry.pending = pending
      this.rememberOperation(operationId, entry)
      return pending
    }

    return this.executeCreate(params, () => undefined, () => undefined)
  }

  async remove(input: unknown): Promise<WorkspaceWorktreeRemoveResult> {
    const params = workspaceWorktreeRemoveParamsSchema.parse(input)
    return this.runner.withConcurrencySlot(async () => {
      const deadlineMs = this.now() + this.timeoutMs
      const signal = this.createSignal(deadlineMs)
      const resolved = await this.resolveTargetStrict(params.target, signal)
      const repo = await this.requireReadyRepo(resolved.workspacePath, { includeDirty: true, deadlineMs, signal })

      if (
        !repo.isWorktree
        || !repo.isManagedWorktree
        || normalizeDirForCompare(repo.canonicalWorkspacePath, this.platform) !== normalizeDirForCompare(repo.canonicalToplevel, this.platform)
      ) {
        throw new RpcError('WORKTREE_NOT_MANAGED', 'Only Host-managed worktrees under .dsh/gitworktree can be removed.')
      }

      if (await this.authority.hasActiveSession?.(repo.canonicalToplevel, signal)) {
        throw new RpcError(
          'WORKTREE_ACTIVE_SESSION',
          'Cannot remove a worktree while a session is active or running in it.',
          {
            worktreePath: repo.canonicalToplevel,
            ...(repo.currentBranch === undefined ? {} : { branch: repo.currentBranch }),
          },
        )
      }

      if (repo.dirty) {
        throw new RpcError(
          'WORKTREE_DIRTY',
          'Worktree has uncommitted changes. Commit or clean them locally on the Host before removing.',
          {
            dirty: true,
            changedFilesCount: repo.changedFilesCount,
            ...(repo.currentBranch === undefined ? {} : { branch: repo.currentBranch }),
            worktreePath: repo.canonicalToplevel,
          },
        )
      }

      const removeResult = await this.runner.runGit(['worktree', 'remove', '--', repo.canonicalToplevel], {
        cwd: repo.mainRepoRoot,
        allowTruncate: false,
        maxStdoutBytes: MAX_WORKTREE_STDOUT_BYTES,
        filterOverrides: repo.filterOverrides,
        deadlineMs,
        signal,
      })
      if (removeResult.exitCode !== 0) {
        throw new RpcError('WORKTREE_FAILED', 'Failed to remove the Git worktree.')
      }

      let workspaceUnregistered = false
      if (params.unregisterWorkspace !== false) {
        workspaceUnregistered = await this.authority
          .unregisterWorktreeWorkspace(resolved.backend, repo.canonicalToplevel, signal)
          .catch(() => false)
      }

      return {
        removed: true,
        worktreePath: repo.canonicalToplevel,
        ...(repo.currentBranch === undefined ? {} : { branch: repo.currentBranch }),
        workspaceUnregistered,
      }
    })
  }

  private async executeCreate(
    params: WorkspaceWorktreeCreateParams,
    onMutated: () => void,
    onRolledBack: () => void,
  ): Promise<WorkspaceWorktreeCreateResult> {
    return this.runner.withConcurrencySlot(async () => {
      const deadlineMs = this.now() + this.timeoutMs
      const signal = this.createSignal(deadlineMs)
      const resolved = await this.resolveTargetStrict(params.target, signal)
      const repo = await this.requireReadyRepo(resolved.workspacePath, { includeDirty: false, deadlineMs, signal })

      const worktrees = await this.listRepoWorktrees(repo, deadlineMs, signal)
      if (worktrees.length >= WORKSPACE_WORKTREE_MAX_WORKTREES) {
        throw new RpcError('WORKTREE_FAILED', 'Maximum number of worktrees reached for this repository.')
      }

      const { branchSpec } = params
      if (branchSpec.mode === 'create' || branchSpec.mode === 'existing') {
        await this.assertValidBranchName(branchSpec.branch, repo.mainRepoRoot, repo.filterOverrides, deadlineMs, signal)
      }
      if (branchSpec.mode !== 'existing' && branchSpec.baseBranch !== undefined) {
        await this.assertValidBranchName(branchSpec.baseBranch, repo.mainRepoRoot, repo.filterOverrides, deadlineMs, signal)
      }

      if (branchSpec.mode !== 'existing' && !repo.hasHead) {
        throw new RpcError('WORKTREE_UNBORN_HEAD', 'Cannot create a new branch because the repository has no commits yet.')
      }

      let startPoint: string
      let resolvedBaseBranch: string | undefined
      if (branchSpec.mode === 'existing') {
        startPoint = 'HEAD'
      } else if (branchSpec.baseBranch !== undefined) {
        const exists = await this.localBranchExists(
          repo.mainRepoRoot,
          branchSpec.baseBranch,
          repo.filterOverrides,
          deadlineMs,
          signal,
        )
        if (!exists) {
          throw new RpcError('WORKTREE_BASE_BRANCH_NOT_FOUND', 'The requested base branch does not exist.')
        }
        startPoint = `refs/heads/${branchSpec.baseBranch}`
        resolvedBaseBranch = branchSpec.baseBranch
      } else {
        // Evaluate HEAD inside the source worktree (canonicalToplevel), not
        // mainRepoRoot, so branching/forking from a worktree starts from that
        // worktree's commit even when mainRepoRoot is on another branch.
        const headFullResult = await this.runner.runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], {
          cwd: repo.canonicalToplevel,
          allowTruncate: false,
          maxStdoutBytes: 1024,
          filterOverrides: repo.filterOverrides,
          deadlineMs,
          signal,
        })
        const fullHeadSha = headFullResult.exitCode === 0 ? headFullResult.stdout.toString('utf8').trim() : ''
        if (!/^[0-9a-f]{40,64}$/i.test(fullHeadSha)) {
          throw new RpcError('WORKTREE_FAILED', 'Failed to resolve the source worktree HEAD commit.')
        }
        startPoint = fullHeadSha
        resolvedBaseBranch = repo.currentBranch
      }

      await assertSafeWorktreeLayout(repo.mainRepoRoot)

      let branchName: string
      let worktreeName: string
      if (branchSpec.mode === 'auto') {
        const slug = sanitizeSlug(params.name ?? resolvedBaseBranch ?? 'session')
        const derived = await this.deriveAutoBranchAndName(
          repo.mainRepoRoot,
          repo.managedParent,
          slug,
          params.name,
          repo.filterOverrides,
          deadlineMs,
          signal,
        )
        branchName = derived.branchName
        worktreeName = derived.worktreeName
      } else if (branchSpec.mode === 'create') {
        branchName = branchSpec.branch
        const exists = await this.localBranchExists(repo.mainRepoRoot, branchName, repo.filterOverrides, deadlineMs, signal)
        if (exists) {
          throw new RpcError('WORKTREE_BRANCH_EXISTS', 'The requested Git branch already exists.')
        }
        worktreeName = await this.resolveCreateDirName(repo.managedParent, branchName, params.name)
      } else {
        branchName = branchSpec.branch
        const exists = await this.localBranchExists(repo.mainRepoRoot, branchName, repo.filterOverrides, deadlineMs, signal)
        if (!exists) {
          throw new RpcError('WORKTREE_BRANCH_NOT_FOUND', 'The requested Git branch does not exist.')
        }
        if (worktrees.some(item => item.branch === branchName)) {
          throw new RpcError('WORKTREE_BRANCH_IN_USE', 'The requested Git branch is already checked out in another worktree.')
        }
        worktreeName = await this.resolveCreateDirName(repo.managedParent, branchName, params.name)
      }

      if (!isSafeWorktreeName(worktreeName)) {
        throw new RpcError('WORKTREE_INVALID_NAME', 'The worktree directory name is invalid.')
      }

      let canonicalWorktreePath: string
      let headShortSha: string | undefined
      let createdByThisCall = true

      if (resolved.backend === 'harness') {
        if (this.harnessWorktreeRoute === undefined) {
          throw new RpcError('WORKTREE_UNAVAILABLE', 'The git-worktree plugin route is unavailable on this Host.')
        }
        const mainWorkspace = await this.harnessWorktreeRoute.resolveMainWorkspace(
          repo.mainRepoRoot,
          resolved.workspaceId,
          signal,
        )
        if (mainWorkspace === undefined) {
          throw new RpcError('WORKSPACE_NOT_FOUND', 'The main Git repository workspace must be registered in Harness.')
        }

        const routeBranch = branchSpec.mode === 'existing'
          ? branchName
          : (branchSpec.baseBranch ?? repo.currentBranch ?? startPoint)
        const routeCutout = branchSpec.mode !== 'existing'
        const routeName = branchSpec.mode === 'existing' ? params.name : worktreeName

        let routeResponse: { status: number; json: unknown }
        try {
          routeResponse = await this.harnessWorktreeRoute.createWorktree({
            workspaceId: mainWorkspace.workspaceId,
            repoPath: mainWorkspace.repoPath,
            branch: routeBranch,
            ...(routeCutout ? { cutout: true } : {}),
            ...(routeName === undefined ? {} : { name: routeName }),
          }, signal)
        } catch (error) {
          if (error instanceof RpcError && (
            error.code === 'FEATURE_NOT_SUPPORTED'
            || error.code === 'INVALID_MESSAGE'
            || error.code === 'WORKSPACE_NOT_FOUND'
          )) {
            throw error
          }
          // Once dispatched, the plugin may have already mutated Git state.
          onMutated()
          if (error instanceof RpcError) throw error
          throw new RpcError('WORKTREE_FAILED', 'Failed to create the Git worktree via plugin route.')
        }

        if (routeResponse.status === 404 || routeResponse.status === 503) {
          throw new RpcError('WORKTREE_UNAVAILABLE', 'The git-worktree plugin is unavailable on this Host.')
        }
        if (routeResponse.status !== 200) {
          onMutated()
          throw new RpcError('WORKTREE_FAILED', 'Failed to create the Git worktree.')
        }

        let validated: { path: string; created: boolean }
        try {
          validated = await validateWorktreeResult(repo.mainRepoRoot, routeResponse.json, signal)
        } catch (error) {
          onMutated()
          throw error
        }

        createdByThisCall = validated.created
        if (createdByThisCall) {
          onMutated()
        }
        canonicalWorktreePath = validated.path
        worktreeName = basename(canonicalWorktreePath)

        let createdBranchOnDisk: string | undefined
        try {
          const verified = await this.inspectCreatedWorktreeState(
            repo.mainRepoRoot,
            canonicalWorktreePath,
            repo.filterOverrides,
            deadlineMs,
            signal,
          )
          createdBranchOnDisk = verified.currentBranch
          headShortSha = verified.headShortSha
          if (branchSpec.mode === 'existing') {
            if (verified.currentBranch !== branchName) {
              throw new RpcError('WORKTREE_FAILED', 'The worktree plugin checked out an unexpected branch.')
            }
          } else if (branchSpec.mode === 'create') {
            if (verified.currentBranch !== branchName) {
              if (
                createdByThisCall
                && verified.currentBranch !== undefined
                && !(await this.localBranchExists(repo.mainRepoRoot, branchName, repo.filterOverrides, deadlineMs, signal))
              ) {
                const renameRes = await this.runner.runGit(['branch', '-m', '--', verified.currentBranch, branchName], {
                  cwd: repo.mainRepoRoot,
                  allowTruncate: false,
                  maxStdoutBytes: 4 * 1024,
                  filterOverrides: repo.filterOverrides,
                  deadlineMs,
                  signal,
                })
                if (renameRes.exitCode !== 0) {
                  throw new RpcError('WORKTREE_FAILED', 'Failed to rename the created worktree branch.')
                }
                createdBranchOnDisk = branchName
              } else {
                branchName = verified.currentBranch ?? branchName
              }
            }
          } else {
            branchName = verified.currentBranch ?? branchName
          }
        } catch (error) {
          if (createdByThisCall) {
            const rollback = await this.rollbackCreatedWorktree(
              repo.mainRepoRoot,
              canonicalWorktreePath,
              branchSpec.mode === 'existing' ? undefined : createdBranchOnDisk,
              repo.filterOverrides,
            )
            if (rollback === 'confirmed') onRolledBack()
          }
          throw error
        }
      } else {
        await mkdir(repo.managedParent, { recursive: true })
        await assertSafeWorktreeLayout(repo.mainRepoRoot)

        const targetPath = join(repo.managedParent, worktreeName)
        if (normalizeDirForCompare(dirname(targetPath), this.platform) !== normalizeDirForCompare(repo.managedParent, this.platform)) {
          throw new RpcError('WORKTREE_INVALID_NAME', 'The worktree directory escapes the managed parent directory.')
        }

        const addArgs = branchSpec.mode === 'existing'
          ? ['worktree', 'add', '--', targetPath, branchName]
          : ['worktree', 'add', '-b', branchName, '--', targetPath, startPoint]

        const addResult = await this.runner.runGit(addArgs, {
          cwd: repo.mainRepoRoot,
          allowTruncate: false,
          maxStdoutBytes: MAX_WORKTREE_STDOUT_BYTES,
          filterOverrides: repo.filterOverrides,
          deadlineMs,
          signal,
        })
        if (addResult.exitCode !== 0) {
          throw new RpcError('WORKTREE_FAILED', 'Failed to create the Git worktree.')
        }
        onMutated()

        try {
          const validated = await validateWorktreeResult(repo.mainRepoRoot, { path: targetPath, created: true }, signal)
          canonicalWorktreePath = validated.path
          const verified = await this.inspectCreatedWorktreeState(
            repo.mainRepoRoot,
            canonicalWorktreePath,
            repo.filterOverrides,
            deadlineMs,
            signal,
          )
          headShortSha = verified.headShortSha
        } catch (error) {
          const rollback = await this.rollbackCreatedWorktree(
            repo.mainRepoRoot,
            targetPath,
            branchSpec.mode === 'existing' ? undefined : branchName,
            repo.filterOverrides,
          )
          if (rollback === 'confirmed') onRolledBack()
          throw error
        }
      }

      let workspaceId: string | undefined
      if (params.registerWorkspace !== false) {
        try {
          workspaceId = await this.authority.registerWorktreeWorkspace(
            resolved.backend,
            canonicalWorktreePath,
            worktreeName,
            resolved.workspaceId,
            signal,
            ...(params.requireDedicatedWorkspace === true ? [{ requireDedicated: true }] : []),
          )
          if (
            params.requireDedicatedWorkspace === true
            && (workspaceId === undefined || workspaceId === resolved.workspaceId)
          ) {
            throw new RpcError(
              resolved.backend === 'codex' ? 'WORKTREE_CODEX_UNSUPPORTED' : 'WORKTREE_FAILED',
              resolved.backend === 'codex'
                ? 'This CodeX App Server version does not support creating standalone project workspaces for Git worktrees.'
                : 'Failed to register a dedicated worktree workspace.',
            )
          }
        } catch (error) {
          if (createdByThisCall) {
            const rollback = await this.rollbackCreatedWorktree(
              repo.mainRepoRoot,
              canonicalWorktreePath,
              branchSpec.mode === 'existing' ? undefined : branchName,
              repo.filterOverrides,
            )
            if (rollback === 'confirmed') onRolledBack()
          }
          if (error instanceof RpcError) throw error
          throw new RpcError('WORKTREE_FAILED', 'Failed to register the created worktree workspace.')
        }
      }

      return {
        backend: resolved.backend,
        mainRepoPath: repo.mainRepoRoot,
        worktreePath: canonicalWorktreePath,
        worktreeName,
        branch: branchName,
        ...(resolvedBaseBranch === undefined ? {} : { baseBranch: resolvedBaseBranch }),
        ...(headShortSha === undefined ? {} : { headShortSha }),
        created: createdByThisCall,
        ...(workspaceId === undefined ? {} : { workspaceId }),
      }
    })
  }

  private createSignal(deadlineMs: number): AbortSignal {
    const remainingMs = this.runner.remainingTimeoutMs(deadlineMs)
    return AbortSignal.any([this.runner.lifetime.signal, AbortSignal.timeout(remainingMs)])
  }

  private rememberOperation(operationId: string, entry: OperationEntry): void {
    this.operations.delete(operationId)
    this.operations.set(operationId, entry)
    while (this.operations.size > MAX_OPERATION_CACHE) {
      const oldest = this.operations.keys().next().value
      if (oldest === undefined) break
      this.operations.delete(oldest)
    }
  }

  private async resolveTargetStrict(target: WorktreeTarget, signal: AbortSignal): Promise<WorktreeResolvedTarget> {
    this.runner.assertLive()
    let resolved: WorktreeResolvedTarget | undefined
    try {
      resolved = await this.authority.resolveTarget(target, signal)
    } catch (error) {
      this.runner.assertLive()
      if (error instanceof RpcError) {
        if (error.code === 'WORKTREE_CLOSED' || error.code === 'RPC_TIMEOUT' || error.code.startsWith('WORKTREE_')) {
          throw error
        }
      }
      throw new RpcError('WORKTREE_UNAVAILABLE', 'The target workspace or session is unavailable.')
    }
    this.runner.assertLive()
    if (resolved === undefined || resolved.workspacePath.length === 0 || !isAbsolute(resolved.workspacePath)) {
      throw new RpcError('WORKTREE_UNAVAILABLE', 'The target workspace or session is unavailable.')
    }
    return resolved
  }

  private async requireReadyRepo(
    workspacePath: string,
    options: { includeDirty: boolean; deadlineMs: number; signal: AbortSignal },
  ) {
    const repo = await this.verifyRepo(workspacePath, options)
    if (repo.kind === 'ready') return repo
    switch (repo.reason) {
      case 'not-git-repo':
        throw new RpcError('WORKTREE_NOT_GIT_REPO', 'The workspace is not a Git repository.')
      case 'bare-repo':
        throw new RpcError('WORKTREE_UNSUPPORTED_REPO', 'Bare Git repositories are not supported for worktrees.')
      case 'unsafe-repo':
        throw new RpcError('WORKTREE_UNSAFE_REPO', 'The Git repository failed safety verification.')
      case 'git-unavailable':
        throw new RpcError('WORKTREE_UNAVAILABLE', 'Git is unavailable on this Host.')
    }
  }

  private async verifyRepo(
    sourcePath: string,
    options: { includeDirty: boolean; deadlineMs: number; signal: AbortSignal },
  ): Promise<RepoVerifyOutcome> {
    let rawInfo
    try {
      rawInfo = await lstat(sourcePath)
    } catch {
      return { kind: 'invalid', reason: 'not-git-repo' }
    }
    if (rawInfo.isSymbolicLink()) {
      return { kind: 'invalid', reason: 'unsafe-repo' }
    }
    if (!rawInfo.isDirectory()) {
      return { kind: 'invalid', reason: 'not-git-repo' }
    }

    let canonicalWorkspacePath: string
    try {
      canonicalWorkspacePath = await validateWorkspaceDirectory(sourcePath)
    } catch {
      return { kind: 'invalid', reason: 'unsafe-repo' }
    }

    let revResult
    try {
      revResult = await this.runner.runGit(
        ['rev-parse', '--is-inside-work-tree', '--is-bare-repository', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'],
        {
          cwd: canonicalWorkspacePath,
          allowTruncate: false,
          maxStdoutBytes: 32 * 1024,
          deadlineMs: options.deadlineMs,
          signal: options.signal,
        },
      )
    } catch (error) {
      if (error instanceof RpcError) {
        if (error.code === 'WORKTREE_UNAVAILABLE') {
          return { kind: 'invalid', reason: 'git-unavailable', workspacePath: canonicalWorkspacePath }
        }
        if (error.code === 'WORKTREE_UNSAFE_REPO') {
          return { kind: 'invalid', reason: 'unsafe-repo', workspacePath: canonicalWorkspacePath }
        }
      }
      throw error
    }

    if (revResult.exitCode !== 0) {
      if (isBareRepoStderr(revResult.stderr)) {
        return { kind: 'invalid', reason: 'bare-repo', workspacePath: canonicalWorkspacePath }
      }
      if (isNotGitRepoStderr(revResult.stderr)) {
        return { kind: 'invalid', reason: 'not-git-repo', workspacePath: canonicalWorkspacePath }
      }
      throw new RpcError('WORKTREE_FAILED', 'Failed to inspect the Git repository.')
    }

    const lines = splitOutputLines(revResult.stdout)
    const isInsideWorkTree = lines[0] === 'true'
    const isBare = lines[1] === 'true'
    const rawToplevel = lines[2] ?? ''
    const rawGitDir = lines[3] ?? ''
    const rawCommonDir = lines[4] ?? ''

    if (isBare) {
      return { kind: 'invalid', reason: 'bare-repo', workspacePath: canonicalWorkspacePath }
    }
    if (!isInsideWorkTree || rawToplevel.length === 0 || rawGitDir.length === 0 || rawCommonDir.length === 0) {
      return { kind: 'invalid', reason: 'not-git-repo', workspacePath: canonicalWorkspacePath }
    }

    let canonicalToplevel: string
    let canonicalCommonDir: string
    let canonicalGitDir: string
    try {
      const toplevelStat = await lstat(rawToplevel)
      if (toplevelStat.isSymbolicLink() || !toplevelStat.isDirectory()) {
        return { kind: 'invalid', reason: 'unsafe-repo', workspacePath: canonicalWorkspacePath }
      }
      canonicalToplevel = await validateWorkspaceDirectory(rawToplevel)

      if (this.platform === 'win32' && process.platform === 'win32') {
        if (parse(canonicalToplevel).root.toLowerCase() !== parse(canonicalWorkspacePath).root.toLowerCase()) {
          return { kind: 'invalid', reason: 'unsafe-repo', workspacePath: canonicalWorkspacePath }
        }
      }
      if (isPathOutside(relative(canonicalToplevel, canonicalWorkspacePath))) {
        return { kind: 'invalid', reason: 'unsafe-repo', workspacePath: canonicalWorkspacePath }
      }

      const toplevelDotGitStat = await lstat(join(canonicalToplevel, '.git'))
      if (toplevelDotGitStat.isSymbolicLink()) {
        return { kind: 'invalid', reason: 'unsafe-repo', workspacePath: canonicalWorkspacePath }
      }

      await this.runner.verifyGitDirOwnership(canonicalToplevel, rawGitDir, options.deadlineMs, options.signal)

      const resolvedCommon = resolve(canonicalWorkspacePath, rawCommonDir)
      const commonStat = await lstat(resolvedCommon)
      if (commonStat.isSymbolicLink() || !commonStat.isDirectory()) {
        return { kind: 'invalid', reason: 'unsafe-repo', workspacePath: canonicalWorkspacePath }
      }
      canonicalCommonDir = await realpath(resolvedCommon)

      const gitDirStat = await lstat(rawGitDir)
      if (gitDirStat.isSymbolicLink() || !gitDirStat.isDirectory()) {
        return { kind: 'invalid', reason: 'unsafe-repo', workspacePath: canonicalWorkspacePath }
      }
      canonicalGitDir = await realpath(rawGitDir)
    } catch (error) {
      if (error instanceof RpcError && (error.code === 'WORKTREE_CLOSED' || error.code === 'RPC_TIMEOUT')) {
        throw error
      }
      return { kind: 'invalid', reason: 'unsafe-repo', workspacePath: canonicalWorkspacePath }
    }

    const commonBasename = this.platform === 'win32'
      ? basename(canonicalCommonDir).toLowerCase()
      : basename(canonicalCommonDir)
    if (commonBasename !== '.git') {
      return { kind: 'invalid', reason: 'unsafe-repo', workspacePath: canonicalWorkspacePath }
    }

    let mainRepoRoot: string
    try {
      const candidateMain = dirname(canonicalCommonDir)
      const mainStat = await lstat(candidateMain)
      if (mainStat.isSymbolicLink() || !mainStat.isDirectory()) {
        return { kind: 'invalid', reason: 'unsafe-repo', workspacePath: canonicalWorkspacePath }
      }
      mainRepoRoot = await realpath(candidateMain)
      const mainDotGit = join(mainRepoRoot, '.git')
      const mainDotGitStat = await lstat(mainDotGit)
      if (mainDotGitStat.isSymbolicLink() || !mainDotGitStat.isDirectory()) {
        return { kind: 'invalid', reason: 'unsafe-repo', workspacePath: canonicalWorkspacePath }
      }
      const mainDotGitCanonical = await realpath(mainDotGit)
      if (normalizeDirForCompare(mainDotGitCanonical, this.platform) !== normalizeDirForCompare(canonicalCommonDir, this.platform)) {
        return { kind: 'invalid', reason: 'unsafe-repo', workspacePath: canonicalWorkspacePath }
      }
      await assertSafeWorktreeLayout(mainRepoRoot)
    } catch (error) {
      if (error instanceof RpcError && (error.code === 'WORKTREE_CLOSED' || error.code === 'RPC_TIMEOUT')) {
        throw error
      }
      return { kind: 'invalid', reason: 'unsafe-repo', workspacePath: canonicalWorkspacePath }
    }

    const isWorktree = normalizeDirForCompare(canonicalGitDir, this.platform) !== normalizeDirForCompare(canonicalCommonDir, this.platform)
      || normalizeDirForCompare(canonicalToplevel, this.platform) !== normalizeDirForCompare(mainRepoRoot, this.platform)
    if (isWorktree) {
      try {
        const dotGitStat = await lstat(join(canonicalToplevel, '.git'))
        if (dotGitStat.isSymbolicLink() || !dotGitStat.isFile()) {
          return { kind: 'invalid', reason: 'unsafe-repo', workspacePath: canonicalWorkspacePath }
        }
      } catch {
        return { kind: 'invalid', reason: 'unsafe-repo', workspacePath: canonicalWorkspacePath }
      }
    }

    const managedParent = join(mainRepoRoot, ...MANAGED_PARENT_SEGMENTS)
    const isManagedWorktree = isWorktree
      && normalizeDirForCompare(dirname(canonicalToplevel), this.platform) === normalizeDirForCompare(managedParent, this.platform)

    let filterOverrides: FilterOverrides | undefined
    try {
      filterOverrides = await this.runner.collectFilterOverrides(canonicalWorkspacePath, options.deadlineMs, options.signal)
    } catch (error) {
      if (error instanceof RpcError && error.code === 'WORKTREE_UNSAFE_REPO') {
        return { kind: 'invalid', reason: 'unsafe-repo', workspacePath: canonicalWorkspacePath }
      }
      throw error
    }

    const [headResult, branchResult, statusResult] = await Promise.all([
      this.runner.runGit(['rev-parse', '--verify', '--quiet', '--short', 'HEAD'], {
        cwd: canonicalToplevel,
        allowTruncate: false,
        maxStdoutBytes: 1024,
        filterOverrides,
        deadlineMs: options.deadlineMs,
        signal: options.signal,
      }),
      this.runner.runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], {
        cwd: canonicalToplevel,
        allowTruncate: false,
        maxStdoutBytes: 1024,
        filterOverrides,
        deadlineMs: options.deadlineMs,
        signal: options.signal,
      }),
      options.includeDirty
        ? this.runner.runGit(
            ['--literal-pathspecs', 'status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=all', '--', '.'],
            {
              cwd: canonicalToplevel,
              allowTruncate: true,
              maxStdoutBytes: WORKSPACE_GIT_MAX_STATUS_STDOUT_BYTES,
              filterOverrides,
              deadlineMs: options.deadlineMs,
              signal: options.signal,
            },
          )
        : Promise.resolve(undefined),
    ])

    const hasHead = headResult.exitCode === 0
    const rawSha = hasHead ? headResult.stdout.toString('utf8').trim() : ''
    const headShortSha = rawSha.length > 0 ? rawSha.slice(0, 64) : undefined

    const rawBranch = branchResult.exitCode === 0 ? branchResult.stdout.toString('utf8').trim() : ''
    const currentBranch = rawBranch.length > 0 ? rawBranch.slice(0, 256) : undefined

    let dirty = false
    let changedFilesCount = 0
    if (statusResult !== undefined && statusResult.exitCode === 0) {
      const parsed = parsePorcelainZ(statusResult.stdout, statusResult.stdoutTruncated)
      const nonIgnored = parsed.entries.filter(entry => !(entry.x === '!' && entry.y === '!'))
      changedFilesCount = nonIgnored.length
      dirty = changedFilesCount > 0 || parsed.truncated
      if (dirty && changedFilesCount === 0) changedFilesCount = 1
    }

    return {
      kind: 'ready',
      canonicalWorkspacePath,
      canonicalToplevel,
      mainRepoRoot,
      canonicalCommonDir,
      managedParent,
      isWorktree,
      isManagedWorktree,
      hasHead,
      headShortSha,
      currentBranch,
      dirty,
      changedFilesCount,
      filterOverrides,
    }
  }

  private async listRepoWorktrees(
    repo: Extract<RepoVerifyOutcome, { kind: 'ready' }>,
    deadlineMs: number,
    signal: AbortSignal,
  ): Promise<WorkspaceWorktreeInspectEntry[]> {
    const result = await this.runner.runGit(['worktree', 'list', '--porcelain', '-z'], {
      cwd: repo.mainRepoRoot,
      allowTruncate: true,
      maxStdoutBytes: MAX_WORKTREE_STDOUT_BYTES,
      filterOverrides: repo.filterOverrides,
      deadlineMs,
      signal,
    })
    if (result.exitCode !== 0) {
      throw new RpcError('WORKTREE_FAILED', 'Failed to list repository worktrees.')
    }

    const { tokens } = splitNulTerminated(result.stdout)
    const entries: WorkspaceWorktreeInspectEntry[] = []
    let current: { path?: string; head?: string; branch?: string; bare?: boolean } = {}

    const flush = async () => {
      if (current.path === undefined || entries.length >= WORKSPACE_WORKTREE_MAX_WORKTREES) {
        current = {}
        return
      }
      const rawPath = current.path
      const canonical = await realpath(rawPath).catch(() => resolve(rawPath))
      const isMain = normalizeDirForCompare(canonical, this.platform) === normalizeDirForCompare(repo.mainRepoRoot, this.platform)
      const managed = !isMain
        && normalizeDirForCompare(dirname(canonical), this.platform) === normalizeDirForCompare(repo.managedParent, this.platform)
      const isCurrent = normalizeDirForCompare(canonical, this.platform) === normalizeDirForCompare(repo.canonicalToplevel, this.platform)
      const headShortSha = current.head && /^[0-9a-f]{7,64}$/i.test(current.head) && !/^0+$/.test(current.head)
        ? current.head.slice(0, 7)
        : undefined
      entries.push({
        path: canonical,
        ...(current.branch === undefined ? {} : { branch: current.branch }),
        ...(headShortSha === undefined ? {} : { headShortSha }),
        isMain,
        managed,
        isCurrent,
      })
      current = {}
    }

    for (const token of tokens) {
      if (token.length === 0) {
        await flush()
        continue
      }
      if (token.startsWith('worktree ')) {
        current.path = token.slice('worktree '.length)
      } else if (token.startsWith('HEAD ')) {
        current.head = token.slice('HEAD '.length)
      } else if (token.startsWith('branch ')) {
        const ref = token.slice('branch '.length)
        current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
      } else if (token === 'bare') {
        current.bare = true
      }
    }
    await flush()
    return entries
  }

  private async listRepoBranches(
    repo: Extract<RepoVerifyOutcome, { kind: 'ready' }>,
    deadlineMs: number,
    signal: AbortSignal,
  ): Promise<Array<{ name: string; current: boolean }>> {
    const result = await this.runner.runGit(
      ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)%09%(HEAD)', 'refs/heads'],
      {
        cwd: repo.mainRepoRoot,
        allowTruncate: true,
        maxStdoutBytes: MAX_WORKTREE_STDOUT_BYTES,
        filterOverrides: repo.filterOverrides,
        deadlineMs,
        signal,
      },
    )
    if (result.exitCode !== 0) {
      throw new RpcError('WORKTREE_FAILED', 'Failed to list repository branches.')
    }

    const lines = splitOutputLines(result.stdout)
    const branches: Array<{ name: string; current: boolean }> = []
    for (const line of lines) {
      if (line.length === 0) continue
      const tabIndex = line.indexOf('\t')
      const name = (tabIndex >= 0 ? line.slice(0, tabIndex) : line).slice(0, 256)
      const mark = tabIndex >= 0 ? line.slice(tabIndex + 1).trim() : ''
      if (name.length === 0) continue
      branches.push({ name, current: mark === '*' })
      if (branches.length >= WORKSPACE_WORKTREE_MAX_BRANCHES) break
    }
    return branches
  }

  private async assertValidBranchName(
    branch: string,
    mainRepoRoot: string,
    filterOverrides: FilterOverrides | undefined,
    deadlineMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (!worktreeBranchNameSchema.safeParse(branch).success) {
      throw new RpcError('WORKTREE_INVALID_BRANCH', 'The requested Git branch name is invalid.')
    }
    const check = await this.runner.runGit(['check-ref-format', '--branch', branch], {
      cwd: mainRepoRoot,
      allowTruncate: false,
      maxStdoutBytes: 1024,
      filterOverrides,
      deadlineMs,
      signal,
    })
    if (check.exitCode !== 0) {
      throw new RpcError('WORKTREE_INVALID_BRANCH', 'The requested Git branch name is invalid.')
    }
  }

  private async localBranchExists(
    mainRepoRoot: string,
    branch: string,
    filterOverrides: FilterOverrides | undefined,
    deadlineMs: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    const res = await this.runner.runGit(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], {
      cwd: mainRepoRoot,
      allowTruncate: false,
      maxStdoutBytes: 1024,
      filterOverrides,
      deadlineMs,
      signal,
    })
    return res.exitCode === 0
  }

  private async deriveAutoBranchAndName(
    mainRepoRoot: string,
    managedParent: string,
    slug: string,
    explicitName: string | undefined,
    filterOverrides: FilterOverrides | undefined,
    deadlineMs: number,
    signal: AbortSignal,
  ): Promise<{ branchName: string; worktreeName: string }> {
    if (explicitName !== undefined) {
      if (!worktreeDirNameSchema.safeParse(explicitName).success) {
        throw new RpcError('WORKTREE_INVALID_NAME', 'The worktree directory name is invalid.')
      }
      if (await pathExistsLstat(join(managedParent, explicitName))) {
        throw new RpcError('WORKTREE_ALREADY_EXISTS', 'A worktree with this name already exists.')
      }
    }

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const hex = randomBytes(3).toString('hex')
      const candidateBranch = `wt/${slug}-${hex}`.slice(0, 128)
      if (!isSafeGitBranchName(candidateBranch)) continue
      const check = await this.runner.runGit(['check-ref-format', '--branch', candidateBranch], {
        cwd: mainRepoRoot,
        allowTruncate: false,
        maxStdoutBytes: 1024,
        filterOverrides,
        deadlineMs,
        signal,
      })
      if (check.exitCode !== 0) continue
      const branchExists = await this.localBranchExists(mainRepoRoot, candidateBranch, filterOverrides, deadlineMs, signal)
      if (branchExists) continue

      const candidateDir = explicitName ?? sanitizeWorktreeDirName(`${slug}-${hex}`)
      if (explicitName === undefined && await pathExistsLstat(join(managedParent, candidateDir))) {
        continue
      }
      return { branchName: candidateBranch, worktreeName: candidateDir }
    }

    throw new RpcError('WORKTREE_FAILED', 'Could not allocate a unique worktree branch and directory name.')
  }

  private async resolveCreateDirName(
    managedParent: string,
    branchName: string,
    explicitName: string | undefined,
  ): Promise<string> {
    if (explicitName !== undefined) {
      if (!worktreeDirNameSchema.safeParse(explicitName).success) {
        throw new RpcError('WORKTREE_INVALID_NAME', 'The worktree directory name is invalid.')
      }
      if (await pathExistsLstat(join(managedParent, explicitName))) {
        throw new RpcError('WORKTREE_ALREADY_EXISTS', 'A worktree with this name already exists.')
      }
      return explicitName
    }

    const base = sanitizeWorktreeDirName(branchName)
    if (!(await pathExistsLstat(join(managedParent, base)))) {
      return base
    }
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const hex = randomBytes(3).toString('hex')
      const candidate = sanitizeWorktreeDirName(`${base.slice(0, 100)}-${hex}`)
      if (!(await pathExistsLstat(join(managedParent, candidate)))) {
        return candidate
      }
    }
    throw new RpcError('WORKTREE_ALREADY_EXISTS', 'A worktree directory with this name already exists.')
  }

  private async inspectCreatedWorktreeState(
    mainRepoRoot: string,
    canonicalWorktreePath: string,
    filterOverrides: FilterOverrides | undefined,
    deadlineMs: number,
    signal: AbortSignal,
  ): Promise<{ currentBranch?: string; headShortSha?: string }> {
    const [headResult, branchResult] = await Promise.all([
      this.runner.runGit(['rev-parse', '--verify', '--quiet', '--short', 'HEAD'], {
        cwd: canonicalWorktreePath,
        allowTruncate: false,
        maxStdoutBytes: 1024,
        filterOverrides,
        deadlineMs,
        signal,
      }),
      this.runner.runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], {
        cwd: canonicalWorktreePath,
        allowTruncate: false,
        maxStdoutBytes: 1024,
        filterOverrides,
        deadlineMs,
        signal,
      }),
    ])
    const rawHead = headResult.exitCode === 0 ? headResult.stdout.toString('utf8').trim() : ''
    const rawBranch = branchResult.exitCode === 0 ? branchResult.stdout.toString('utf8').trim() : ''
    void mainRepoRoot
    return {
      ...(rawHead.length > 0 ? { headShortSha: rawHead.slice(0, 64) } : {}),
      ...(rawBranch.length > 0 ? { currentBranch: rawBranch.slice(0, 256) } : {}),
    }
  }

  private async rollbackCreatedWorktree(
    mainRepoRoot: string,
    worktreePath: string,
    createdBranch: string | undefined,
    filterOverrides: FilterOverrides | undefined,
  ): Promise<'confirmed' | 'unknown'> {
    const rollbackSignal = AbortSignal.timeout(5_000)
    let worktreeRemoved = false
    try {
      const removeRes = await this.runner.runGit(['worktree', 'remove', '--force', '--', worktreePath], {
        cwd: mainRepoRoot,
        allowTruncate: false,
        maxStdoutBytes: 8 * 1024,
        filterOverrides,
        signal: rollbackSignal,
      })
      if (removeRes.exitCode === 0) {
        worktreeRemoved = true
      }
    } catch {
      worktreeRemoved = false
    }

    if (!worktreeRemoved) {
      const stillExists = await pathExistsLstat(worktreePath)
      if (!stillExists) {
        try {
          const listRes = await this.runner.runGit(['worktree', 'list', '--porcelain', '-z'], {
            cwd: mainRepoRoot,
            allowTruncate: true,
            maxStdoutBytes: MAX_WORKTREE_STDOUT_BYTES,
            filterOverrides,
            signal: rollbackSignal,
          })
          if (listRes.exitCode === 0) {
            const { tokens } = splitNulTerminated(listRes.stdout)
            const normalizedTarget = normalizeDirForCompare(resolve(worktreePath), this.platform)
            const listed = tokens.some(token =>
              token.startsWith('worktree ')
              && normalizeDirForCompare(resolve(token.slice('worktree '.length)), this.platform) === normalizedTarget)
            worktreeRemoved = !listed
          }
        } catch {
          worktreeRemoved = false
        }
      }
    }

    let branchRemoved = true
    if (createdBranch !== undefined && isSafeGitBranchName(createdBranch)) {
      branchRemoved = false
      try {
        const delRes = await this.runner.runGit(['branch', '-D', '--', createdBranch], {
          cwd: mainRepoRoot,
          allowTruncate: false,
          maxStdoutBytes: 4 * 1024,
          filterOverrides,
          signal: rollbackSignal,
        })
        if (delRes.exitCode === 0) {
          branchRemoved = true
        }
      } catch {
        branchRemoved = false
      }
      if (!branchRemoved) {
        try {
          const showRes = await this.runner.runGit(['show-ref', '--verify', '--quiet', `refs/heads/${createdBranch}`], {
            cwd: mainRepoRoot,
            allowTruncate: false,
            maxStdoutBytes: 1024,
            filterOverrides,
            signal: rollbackSignal,
          })
          if (showRes.exitCode === 1) {
            branchRemoved = true
          }
        } catch {
          branchRemoved = false
        }
      }
    }

    return worktreeRemoved && branchRemoved ? 'confirmed' : 'unknown'
  }
}

async function assertSafeWorktreeLayout(mainRepoRoot: string): Promise<void> {
  try {
    await assertSafeLayout(mainRepoRoot)
  } catch {
    throw new RpcError('WORKTREE_UNSAFE_REPO', 'The worktree directory layout failed safety verification.')
  }
}

async function pathExistsLstat(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    return true
  }
}

function splitOutputLines(buffer: Buffer): string[] {
  return buffer
    .toString('utf8')
    .replace(/\r\n/g, '\n')
    .replace(/\n$/, '')
    .split('\n')
}

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[.-]+/, '')
    .replace(/[.-]+$/, '')
    .slice(0, 48)
    .replace(/[.-]+$/, '')
  return cleaned.length > 0 ? cleaned : 'session'
}

function sanitizeWorktreeDirName(raw: string): string {
  const cleaned = raw
    .replace(/\//g, '-')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[.-]+/, '')
    .replace(/-+/g, '-')
    .slice(0, 120)
    .replace(/[.-]+$/, '')
  if (cleaned.length > 0 && isSafeWorktreeName(cleaned)) {
    return cleaned
  }
  return `wt-${randomBytes(3).toString('hex')}`
}

function createFingerprint(params: WorkspaceWorktreeCreateParams): string {
  return createHash('sha256')
    .update(JSON.stringify([
      params.target,
      params.branchSpec,
      params.name ?? null,
      params.registerWorkspace ?? null,
      params.requireDedicatedWorkspace ?? null,
    ]))
    .digest('hex')
}
