import {
  WORKSPACE_WORKTREE_CAPABILITY,
  WORKSPACE_WORKTREE_METHODS,
  createRpcRequest,
  workspaceWorktreeCreateResultSchema,
  workspaceWorktreeInspectResultSchema,
  workspaceWorktreeListResultSchema,
  workspaceWorktreeRemoveResultSchema,
} from '@dsh-remote/protocol'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AcpRemoteGateway } from '../src/acp/gateway.js'
import { CodexRemoteDomain } from '../src/codex/domain.js'
import { SafeLogger } from '../src/logging.js'
import { PluginRouteBridge } from '../src/plugin-route-bridge.js'
import { RpcRouter } from '../src/rpc-router.js'
import type { LocalTypertGateway } from '../src/typert-gateway-contract.js'
import { WorkspaceGitHost, buildSanitizedGitEnv, normalizeDirForCompare } from '../src/workspace-git.js'
import {
  WorkspaceWorktreeHost,
  type HarnessWorktreeRoute,
  type WorkspaceWorktreeHostOptions,
  type WorktreeAuthority,
  type WorktreeResolvedTarget,
} from '../src/workspace-worktree.js'
import { guardWorktreeRoute } from '../src/worktree-route-guard.js'

const hosts: WorkspaceWorktreeHost[] = []
const gitHosts: WorkspaceGitHost[] = []
const directories: string[] = []

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(host => host.close()))
  await Promise.all(gitHosts.splice(0).map(host => host.closeAll()))
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })))
})

async function createTempDir(prefix = 'dsh-worktree-test-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  directories.push(dir)
  return realpath(dir)
}

function git(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c', `core.hooksPath=${join(cwd, '.test-hooks-disabled')}`,
      '-c', 'user.name=Test User',
      '-c', 'user.email=test@example.com',
      '-c', 'commit.gpgsign=false',
      '-c', 'core.autocrlf=false',
      '-c', 'core.quotepath=false',
      ...args,
    ],
    {
      cwd,
      encoding: 'utf8',
      env: buildSanitizedGitEnv(process.env),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  )
}

async function initRepo(initialCommit = true): Promise<string> {
  const root = await createTempDir('dsh-worktree-repo-')
  git(root, ['init', '-b', 'main'])
  if (initialCommit) {
    await writeFile(join(root, 'shared.txt'), 'base-line\n')
    git(root, ['add', 'shared.txt'])
    git(root, ['commit', '-m', 'initial'])
  }
  return root
}

async function createSymlinkOrSkip(target: string, linkPath: string, type: 'file' | 'dir' | 'junction'): Promise<boolean> {
  try {
    await symlink(target, linkPath, type)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
      return false
    }
    throw error
  }
}

function createMemoryAuthority(initialWorkspaces: Record<string, { backend: string; path: string }> = {}) {
  const workspaces = new Map<string, { backend: string; path: string }>()
  const sessions = new Map<string, { backend: string; path: string }>()
  for (const [id, entry] of Object.entries(initialWorkspaces)) {
    workspaces.set(id, entry)
  }
  let counter = 0
  let failNextRegister = false
  let fallbackSameIdNext = false
  const activeWorktreePaths = new Set<string>()
  const authority: WorktreeAuthority = {
    async resolveTarget(target): Promise<WorktreeResolvedTarget | undefined> {
      if (target.kind === 'session') {
        const entry = sessions.get(target.sessionId)
        return entry === undefined ? undefined : { backend: entry.backend, workspacePath: entry.path }
      }
      const entry = workspaces.get(target.workspaceId)
      if (entry === undefined || entry.backend !== target.backend) return undefined
      return { backend: entry.backend, workspacePath: entry.path, workspaceId: target.workspaceId }
    },
    async hasActiveSession(worktreePath) {
      const normalized = normalizeDirForCompare(worktreePath, process.platform)
      for (const activePath of activeWorktreePaths) {
        if (normalizeDirForCompare(activePath, process.platform) === normalized) return true
      }
      return false
    },
    async registerWorktreeWorkspace(backend, worktreePath, _title, parentWorkspaceId, _signal, options) {
      if (failNextRegister) {
        failNextRegister = false
        throw new Error('forced registration failure')
      }
      if (fallbackSameIdNext) {
        fallbackSameIdNext = false
        if (options?.requireDedicated !== true && parentWorkspaceId !== undefined) {
          return parentWorkspaceId
        }
        return parentWorkspaceId
      }
      counter += 1
      const id = `ws-wt-${counter}`
      workspaces.set(id, { backend, path: worktreePath })
      return id
    },
    async unregisterWorktreeWorkspace(backend, worktreePath) {
      const normalized = normalizeDirForCompare(worktreePath, process.platform)
      for (const [id, entry] of workspaces) {
        if (entry.backend === backend && normalizeDirForCompare(entry.path, process.platform) === normalized) {
          workspaces.delete(id)
          return true
        }
      }
      return false
    },
  }
  return {
    authority,
    workspaces,
    sessions,
    activeWorktreePaths,
    failNextRegisterOnce() { failNextRegister = true },
    fallbackSameIdOnce() { fallbackSameIdNext = true },
  }
}

function createHarnessRoute(
  mem: ReturnType<typeof createMemoryAuthority>,
  options: {
    statusOverride?: number
    overridePath?: string
    onDispatch?: (route: string, body: Record<string, unknown>) => void
  } = {},
): HarnessWorktreeRoute {
  const gateway: LocalTypertGateway = {
    supportsCarrier: true,
    open: async () => ({
      async *[Symbol.asyncIterator]() {
        const items = [...mem.workspaces.entries()]
          .filter(([, entry]) => entry.backend === 'harness')
          .map(([workspaceId, entry]) => ({ workspaceId, path: entry.path }))
        yield { type: 'baseline', value: { items } }
      },
    }),
  } as unknown as LocalTypertGateway

  const bridge = new PluginRouteBridge(
    async (route, body) => {
      const payload = body as { repoPath: string; branch: string; cutout?: boolean; name?: string }
      options.onDispatch?.(route, payload)
      if (options.statusOverride !== undefined && options.statusOverride !== 200) {
        return { status: options.statusOverride, json: { error: 'route error' } }
      }
      if (options.overridePath !== undefined) {
        return { status: 200, json: { path: options.overridePath, created: true } }
      }
      const dirName = payload.name ?? payload.branch.replace(/\//g, '-')
      const targetDir = join(payload.repoPath, '.dsh', 'gitworktree', dirName)
      await mkdir(join(payload.repoPath, '.dsh', 'gitworktree'), { recursive: true })
      if (payload.cutout === true) {
        git(payload.repoPath, ['worktree', 'add', '-b', dirName, '--', targetDir, payload.branch])
      } else {
        git(payload.repoPath, ['worktree', 'add', '--', targetDir, payload.branch])
      }
      return { status: 200, json: { path: targetDir, created: true } }
    },
    undefined,
    undefined,
    undefined,
    (body, signal) => guardWorktreeRoute(gateway, body, signal),
  )

  return {
    async resolveMainWorkspace(mainRepoRoot, preferredWorkspaceId) {
      const normalizedRoot = normalizeDirForCompare(mainRepoRoot, process.platform)
      if (preferredWorkspaceId !== undefined) {
        const preferred = mem.workspaces.get(preferredWorkspaceId)
        if (preferred?.backend === 'harness') {
          const canonical = await realpath(preferred.path).catch(() => preferred.path)
          if (normalizeDirForCompare(canonical, process.platform) === normalizedRoot) {
            return { workspaceId: preferredWorkspaceId, repoPath: preferred.path }
          }
        }
      }
      for (const [workspaceId, entry] of mem.workspaces) {
        if (entry.backend !== 'harness') continue
        const canonical = await realpath(entry.path).catch(() => entry.path)
        if (normalizeDirForCompare(canonical, process.platform) === normalizedRoot) {
          return { workspaceId, repoPath: entry.path }
        }
      }
      return undefined
    },
    createWorktree(body, signal) {
      return bridge.call({ route: 'plugin/git-worktree/worktree', body }, false, signal)
    },
  }
}

function createWorktreeHost(
  authority: WorktreeAuthority,
  options: WorkspaceWorktreeHostOptions = {},
): WorkspaceWorktreeHost {
  const host = new WorkspaceWorktreeHost(authority, options)
  hosts.push(host)
  return host
}

describe('WorkspaceWorktreeHost', { timeout: 30_000 }, () => {
  it('provides parallel worktree isolation with independent diffs for the same file', async () => {
    const repo = await initRepo(true)
    const mem = createMemoryAuthority({
      'ws-main': { backend: 'harness', path: repo },
    })
    const host = createWorktreeHost(mem.authority, { harnessWorktreeRoute: createHarnessRoute(mem) })

    const wt1 = workspaceWorktreeCreateResultSchema.parse(await host.create({
      target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-main' },
      branchSpec: { mode: 'create', branch: 'wt/alpha' },
      name: 'alpha',
      operationId: 'op_parallel_alpha_01',
    }))
    const wt2 = workspaceWorktreeCreateResultSchema.parse(await host.create({
      target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-main' },
      branchSpec: { mode: 'create', branch: 'wt/beta' },
      name: 'beta',
      operationId: 'op_parallel_beta_001',
    }))

    expect(wt1.created).toBe(true)
    expect(wt2.created).toBe(true)
    expect(wt1.workspaceId).toBeDefined()
    expect(wt2.workspaceId).toBeDefined()
    expect(wt1.worktreePath).not.toBe(wt2.worktreePath)

    // Modify the SAME file differently in both worktrees.
    await writeFile(join(wt1.worktreePath, 'shared.txt'), 'base-line\nalpha-change\n')
    await writeFile(join(wt2.worktreePath, 'shared.txt'), 'base-line\nbeta-change\n')

    mem.sessions.set('sess-1', { backend: 'harness', path: wt1.worktreePath })
    mem.sessions.set('sess-2', { backend: 'harness', path: wt2.worktreePath })
    mem.sessions.set('sess-main', { backend: 'harness', path: repo })

    const gitHost = new WorkspaceGitHost(async sessionId => mem.sessions.get(sessionId)?.path)
    gitHosts.push(gitHost)

    const [diff1, diff2, diffMain] = await Promise.all([
      gitHost.diff({ sessionId: 'sess-1', path: 'shared.txt' }),
      gitHost.diff({ sessionId: 'sess-2', path: 'shared.txt' }),
      gitHost.diff({ sessionId: 'sess-main', path: 'shared.txt' }),
    ])

    expect(diff1.diff).toContain('+alpha-change')
    expect(diff1.diff).not.toContain('beta-change')
    expect(diff2.diff).toContain('+beta-change')
    expect(diff2.diff).not.toContain('alpha-change')
    expect(diffMain.diff).toBe('')
  })

  it('creates a sibling under mainRepo/.dsh/gitworktree when forked from an existing worktree', async () => {
    const repo = await initRepo(true)
    const mem = createMemoryAuthority({
      'ws-main': { backend: 'harness', path: repo },
    })
    const host = createWorktreeHost(mem.authority, { harnessWorktreeRoute: createHarnessRoute(mem) })

    const first = await host.create({
      target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-main' },
      branchSpec: { mode: 'create', branch: 'wt/first' },
      name: 'first',
    })
    mem.sessions.set('sess-first', { backend: 'harness', path: first.worktreePath })

    const forked = await host.create({
      target: { kind: 'session', sessionId: 'sess-first' },
      branchSpec: { mode: 'auto' },
      name: 'forked-sibling',
    })

    const managedParent = join(repo, '.dsh', 'gitworktree')
    expect(normalizeDirForCompare(forked.mainRepoPath, process.platform))
      .toBe(normalizeDirForCompare(repo, process.platform))
    expect(normalizeDirForCompare(dirname(forked.worktreePath), process.platform))
      .toBe(normalizeDirForCompare(managedParent, process.platform))
    expect(forked.worktreePath.startsWith(first.worktreePath)).toBe(false)

    const inspected = workspaceWorktreeInspectResultSchema.parse(await host.inspect({
      target: { kind: 'session', sessionId: 'sess-first' },
    }))
    expect(inspected.isGitRepo).toBe(true)
    expect(inspected.isWorktree).toBe(true)
    expect(inspected.isManagedWorktree).toBe(true)
    expect(inspected.worktrees.filter(item => item.managed)).toHaveLength(2)
  })

  it('handles non-Git directories, bare repositories, and unborn HEAD safely', async () => {
    const nonGit = await createTempDir('dsh-nongit-')
    const unborn = await initRepo(false)
    const bare = await createTempDir('dsh-bare-')
    git(bare, ['init', '--bare'])

    const mem = createMemoryAuthority({
      'ws-nongit': { backend: 'harness', path: nonGit },
      'ws-unborn': { backend: 'harness', path: unborn },
      'ws-bare': { backend: 'harness', path: bare },
    })
    const host = createWorktreeHost(mem.authority, { harnessWorktreeRoute: createHarnessRoute(mem) })

    const nonGitInspect = workspaceWorktreeInspectResultSchema.parse(await host.inspect({
      target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-nongit' },
    }))
    expect(nonGitInspect).toMatchObject({
      isGitRepo: false,
      reason: 'not-git-repo',
      isWorktree: false,
      isManagedWorktree: false,
      branches: [],
      worktrees: [],
    })

    await expect(host.create({
      target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-nongit' },
      branchSpec: { mode: 'auto' },
    })).rejects.toMatchObject({ code: 'WORKTREE_NOT_GIT_REPO' })

    const bareInspect = workspaceWorktreeInspectResultSchema.parse(await host.inspect({
      target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-bare' },
    }))
    expect(bareInspect).toMatchObject({
      isGitRepo: false,
      reason: 'bare-repo',
    })

    await expect(host.create({
      target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-bare' },
      branchSpec: { mode: 'auto' },
    })).rejects.toMatchObject({ code: 'WORKTREE_UNSUPPORTED_REPO' })

    await expect(host.create({
      target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-unborn' },
      branchSpec: { mode: 'auto' },
    })).rejects.toMatchObject({ code: 'WORKTREE_UNBORN_HEAD' })

    const listed = workspaceWorktreeListResultSchema.parse(await host.list({
      targets: [
        { kind: 'workspace', backend: 'harness', workspaceId: 'ws-nongit' },
        { kind: 'workspace', backend: 'harness', workspaceId: 'ws-unborn' },
        { kind: 'workspace', backend: 'harness', workspaceId: 'ws-missing' },
      ],
    }))
    expect(listed.items).toHaveLength(3)
    expect(listed.items[0]).toMatchObject({ isGitRepo: false, isWorktree: false, isManagedWorktree: false })
    expect(listed.items[1]).toMatchObject({ isGitRepo: true, isWorktree: false, isManagedWorktree: false })
    expect(listed.items[2]).toMatchObject({ isGitRepo: false, isWorktree: false, isManagedWorktree: false })
  })

  it('enforces symlink, lexical, management, idempotency, and rollback boundaries', async () => {
    const repo = await initRepo(true)
    const outside = await createTempDir('dsh-worktree-outside-')
    const mem = createMemoryAuthority({
      'ws-main': { backend: 'harness', path: repo },
    })
    const host = createWorktreeHost(mem.authority, { harnessWorktreeRoute: createHarnessRoute(mem) })

    // Lexical flag injection & path traversal are rejected by schema validation.
    await expect(host.create({
      target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-main' },
      branchSpec: { mode: 'create', branch: '--upload-pack=evil' },
    })).rejects.toThrow()
    await expect(host.create({
      target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-main' },
      branchSpec: { mode: 'auto' },
      name: '../outside',
    })).rejects.toThrow()

    // Main repo and unmanaged external worktree cannot be removed.
    await expect(host.remove({
      target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-main' },
    })).rejects.toMatchObject({ code: 'WORKTREE_NOT_MANAGED' })

    const unmanagedWt = join(outside, 'unmanaged-wt')
    git(repo, ['worktree', 'add', '-b', 'wt/unmanaged', '--', unmanagedWt, 'HEAD'])
    mem.workspaces.set('ws-unmanaged', { backend: 'harness', path: unmanagedWt })
    await expect(host.remove({
      target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-unmanaged' },
    })).rejects.toMatchObject({ code: 'WORKTREE_NOT_MANAGED' })

    // Roll back created worktree & branch if workspace registration fails.
    mem.failNextRegisterOnce()
    await expect(host.create({
      target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-main' },
      branchSpec: { mode: 'create', branch: 'wt/rollback-me' },
      name: 'rollback-me',
    })).rejects.toMatchObject({ code: 'WORKTREE_FAILED' })
    expect(existsSync(join(repo, '.dsh', 'gitworktree', 'rollback-me'))).toBe(false)
    expect(git(repo, ['branch', '--list', 'wt/rollback-me']).trim()).toBe('')

    // Roll back created worktree & branch when requireDedicatedWorkspace=true gets fallback parent ID,
    // while keeping non-strict mode compatible for clients that open by path.
    mem.workspaces.set('codex-ws', { backend: 'codex', path: repo })
    mem.fallbackSameIdOnce()
    await expect(host.create({
      target: { kind: 'workspace', backend: 'codex', workspaceId: 'codex-ws' },
      branchSpec: { mode: 'create', branch: 'wt/rollback-codex' },
      name: 'rollback-codex',
      requireDedicatedWorkspace: true,
    })).rejects.toMatchObject({ code: 'WORKTREE_CODEX_UNSUPPORTED' })
    expect(existsSync(join(repo, '.dsh', 'gitworktree', 'rollback-codex'))).toBe(false)
    expect(git(repo, ['branch', '--list', 'wt/rollback-codex']).trim()).toBe('')

    mem.fallbackSameIdOnce()
    const nonStrict = await host.create({
      target: { kind: 'workspace', backend: 'codex', workspaceId: 'codex-ws' },
      branchSpec: { mode: 'create', branch: 'wt/allow-mobile-fallback' },
      name: 'allow-mobile-fallback',
    })
    expect(nonStrict.workspaceId).toBe('codex-ws')
    await host.remove({
      target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-main' },
    }).catch(() => undefined)

    // Detached HEAD defaults to the detached commit when baseBranch is omitted.
    const detachedRepo = await initRepo(true)
    git(detachedRepo, ['checkout', '--detach', 'HEAD'])
    await writeFile(join(detachedRepo, 'detached-only.txt'), 'detached commit\n')
    git(detachedRepo, ['add', 'detached-only.txt'])
    git(detachedRepo, ['commit', '-m', 'detached only'])
    const detachedHeadSha = git(detachedRepo, ['rev-parse', 'HEAD']).trim()
    mem.workspaces.set('ws-detached', { backend: 'harness', path: detachedRepo })
    const detachedInspect = await host.inspect({
      target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-detached' },
    })
    expect(detachedInspect.currentBranch).toBeUndefined()
    const detachedCreated = await host.create({
      target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-detached' },
      branchSpec: { mode: 'auto' },
      name: 'from-detached',
    })
    expect(git(detachedCreated.worktreePath, ['rev-parse', 'HEAD']).trim()).toBe(detachedHeadSha)
    expect(existsSync(join(detachedCreated.worktreePath, 'detached-only.txt'))).toBe(true)

    // OperationId idempotency & conflict.
    const opParams = {
      target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-main' } as const,
      branchSpec: { mode: 'create', branch: 'wt/idempotent' } as const,
      name: 'idempotent-wt',
      operationId: 'op_idempotent_0001',
    }
    const first = await host.create(opParams)
    const second = await host.create(opParams)
    expect(second).toEqual(first)
    await expect(host.create({ ...opParams, name: 'other-name' })).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' })

    // Reject symlinked .dsh/gitworktree.
    const symlinkRepo = await initRepo(true)
    await mkdir(join(symlinkRepo, '.dsh'), { recursive: true })
    const linkCreated = await createSymlinkOrSkip(
      outside,
      join(symlinkRepo, '.dsh', 'gitworktree'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    if (linkCreated) {
      mem.workspaces.set('ws-sym', { backend: 'harness', path: symlinkRepo })
      await expect(host.create({
        target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-sym' },
        branchSpec: { mode: 'auto' },
      })).rejects.toMatchObject({ code: 'WORKTREE_UNSAFE_REPO' })
      expect(await host.inspect({
        target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-sym' },
      })).toMatchObject({ isGitRepo: false, reason: 'unsafe-repo' })
    }
  })

  it('rejects dirty worktrees, force/deleteBranch params, and clean worktrees with active sessions', async () => {
    const repo = await initRepo(true)
    const mem = createMemoryAuthority({
      'ws-main': { backend: 'harness', path: repo },
    })
    const host = createWorktreeHost(mem.authority, { harnessWorktreeRoute: createHarnessRoute(mem) })

    const created = await host.create({
      target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-main' },
      branchSpec: { mode: 'create', branch: 'wt/cleanup-test' },
      name: 'cleanup-test',
    })

    // Strict schema rejects force and deleteBranch.
    await expect(host.remove({
      target: { kind: 'workspace', backend: 'harness', workspaceId: created.workspaceId! },
      force: true,
    })).rejects.toThrow()
    await expect(host.remove({
      target: { kind: 'workspace', backend: 'harness', workspaceId: created.workspaceId! },
      deleteBranch: true,
    })).rejects.toThrow()

    // Clean worktree with an active/running session must fail closed with WORKTREE_ACTIVE_SESSION.
    mem.activeWorktreePaths.add(created.worktreePath)
    await expect(host.remove({
      target: { kind: 'workspace', backend: 'harness', workspaceId: created.workspaceId! },
    })).rejects.toMatchObject({
      code: 'WORKTREE_ACTIVE_SESSION',
      details: expect.objectContaining({
        worktreePath: created.worktreePath,
      }),
    })
    expect(existsSync(created.worktreePath)).toBe(true)
    mem.activeWorktreePaths.delete(created.worktreePath)

    // Dirty with an untracked file fails closed with WORKTREE_DIRTY.
    await writeFile(join(created.worktreePath, 'untracked.txt'), 'temp\n')
    await expect(host.remove({
      target: { kind: 'workspace', backend: 'harness', workspaceId: created.workspaceId! },
    })).rejects.toMatchObject({
      code: 'WORKTREE_DIRTY',
      details: expect.objectContaining({
        dirty: true,
        changedFilesCount: 1,
        branch: 'wt/cleanup-test',
      }),
    })

    // Also modify tracked file (now 2 dirty items).
    await writeFile(join(created.worktreePath, 'shared.txt'), 'modified\n')
    await expect(host.remove({
      target: { kind: 'workspace', backend: 'harness', workspaceId: created.workspaceId! },
    })).rejects.toMatchObject({
      code: 'WORKTREE_DIRTY',
      details: expect.objectContaining({
        dirty: true,
        changedFilesCount: 2,
      }),
    })

    // Clean the worktree locally, then remove cleanly without deleting the branch.
    await rm(join(created.worktreePath, 'untracked.txt'))
    git(created.worktreePath, ['checkout', '--', 'shared.txt'])
    const removed = workspaceWorktreeRemoveResultSchema.parse(await host.remove({
      target: { kind: 'workspace', backend: 'harness', workspaceId: created.workspaceId! },
    }))
    expect(removed).toEqual({
      removed: true,
      worktreePath: created.worktreePath,
      branch: 'wt/cleanup-test',
      workspaceUnregistered: true,
    })
    expect(existsSync(created.worktreePath)).toBe(false)
    expect(mem.workspaces.has(created.workspaceId!)).toBe(false)
    expect(git(repo, ['worktree', 'list', '--porcelain'])).not.toContain('cleanup-test')
    expect(git(repo, ['branch', '--list', 'wt/cleanup-test']).trim()).toContain('wt/cleanup-test')
  })

  it('negotiates workspace.worktree.v1 in RpcRouter and stays backward-compatible when omitted', async () => {
    const repo = await initRepo(true)
    const mem = createMemoryAuthority({
      'ws-main': { backend: 'harness', path: repo },
    })
    const host = createWorktreeHost(mem.authority, { harnessWorktreeRoute: createHarnessRoute(mem) })

    const routerWithWorktree = new RpcRouter(
      undefined, undefined, undefined, undefined,
      () => ['harness.remote.v3'],
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      host,
    )

    const describeWith = await routerWithWorktree.handle(createRpcRequest('harness.transport.describe', {}))
    expect(describeWith.type).toBe('rpc.response')
    expect((describeWith.payload as { result: { capabilities: string[] } }).result.capabilities)
      .toContain(WORKSPACE_WORKTREE_CAPABILITY)

    const createRes = await routerWithWorktree.handle(createRpcRequest('workspace.worktree.create', {
      target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-main' },
      branchSpec: { mode: 'auto' },
      name: 'rpc-wt',
    }))
    expect(createRes.type).toBe('rpc.response')
    const created = workspaceWorktreeCreateResultSchema.parse((createRes.payload as { result: unknown }).result)

    const inspectRes = await routerWithWorktree.handle(createRpcRequest('workspace.worktree.inspect', {
      target: { kind: 'workspace', backend: 'harness', workspaceId: created.workspaceId! },
    }))
    expect(inspectRes.type).toBe('rpc.response')
    expect(workspaceWorktreeInspectResultSchema.parse((inspectRes.payload as { result: unknown }).result).isManagedWorktree).toBe(true)

    const listRes = await routerWithWorktree.handle(createRpcRequest('workspace.worktree.list', {
      targets: [{ kind: 'workspace', backend: 'harness', workspaceId: created.workspaceId! }],
      includeDirty: true,
    }))
    expect(listRes.type).toBe('rpc.response')
    expect(workspaceWorktreeListResultSchema.parse((listRes.payload as { result: unknown }).result).items[0]?.dirty).toBe(false)

    const removeRes = await routerWithWorktree.handle(createRpcRequest('workspace.worktree.remove', {
      target: { kind: 'workspace', backend: 'harness', workspaceId: created.workspaceId! },
    }))
    expect(removeRes.type).toBe('rpc.response')
    expect(workspaceWorktreeRemoveResultSchema.parse((removeRes.payload as { result: unknown }).result).removed).toBe(true)

    const routerWithoutWorktree = new RpcRouter(
      undefined, undefined, undefined, undefined,
      () => ['harness.remote.v3'],
    )
    const describeWithout = await routerWithoutWorktree.handle(createRpcRequest('harness.transport.describe', {}))
    expect(describeWithout.type).toBe('rpc.response')
    expect((describeWithout.payload as { result: { capabilities: string[] } }).result.capabilities)
      .not.toContain(WORKSPACE_WORKTREE_CAPABILITY)

    for (const method of WORKSPACE_WORKTREE_METHODS) {
      const errRes = await routerWithoutWorktree.handle(createRpcRequest(method, {}))
      expect(errRes.type).toBe('rpc.error')
      expect((errRes.payload as { code: string }).code).toBe('FEATURE_NOT_SUPPORTED')
    }
  })

  it('deduplicates authority scope lookups and Git repo probes across same-path targets in list()', async () => {
    const repo = await initRepo(true)
    const mem = createMemoryAuthority({
      'ws-harness': { backend: 'harness', path: repo },
      'ws-codex': { backend: 'codex', path: repo },
      'ws-claude': { backend: 'claude', path: repo },
    })
    let scopeOpens = 0
    const trackedAuthority: WorktreeAuthority = {
      ...mem.authority,
      openLookupScope() {
        scopeOpens += 1
        const seen = new Map<string, Promise<WorktreeResolvedTarget | undefined>>()
        return (target, signal) => {
          const key = target.kind === 'session' ? target.sessionId : `${target.backend}:${target.workspaceId}`
          let pending = seen.get(key)
          if (pending === undefined) {
            pending = mem.authority.resolveTarget(target, signal)
            seen.set(key, pending)
          }
          return pending
        }
      },
    }
    const host = createWorktreeHost(trackedAuthority)
    const verifySpy = vi.spyOn(host as unknown as { verifyRepo: (...args: unknown[]) => Promise<unknown> }, 'verifyRepo')

    const result = workspaceWorktreeListResultSchema.parse(await host.list({
      targets: [
        { kind: 'workspace', backend: 'harness', workspaceId: 'ws-harness' },
        { kind: 'workspace', backend: 'codex', workspaceId: 'ws-codex' },
        { kind: 'workspace', backend: 'claude', workspaceId: 'ws-claude' },
        { kind: 'workspace', backend: 'claude', workspaceId: 'ws-claude' },
      ],
      includeDirty: true,
    }))

    expect(result.items).toHaveLength(4)
    expect(result.items.every(item => item.isGitRepo && item.mainRepoPath === repo)).toBe(true)
    expect(scopeOpens).toBe(1)
    expect(verifySpy).toHaveBeenCalledTimes(1)
  })

  it('defaults start point to the source worktree HEAD commit when baseBranch is omitted, and respects explicit baseBranch overrides', async () => {
    const repo = await initRepo(true)
    const mainHeadSha = git(repo, ['rev-parse', 'HEAD'])
    const mem = createMemoryAuthority({
      'ws-main': { backend: 'harness', path: repo },
    })
    const host = createWorktreeHost(mem.authority, { harnessWorktreeRoute: createHarnessRoute(mem) })

    const featureWt = await host.create({
      target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-main' },
      branchSpec: { mode: 'create', branch: 'wt/feature' },
      name: 'feature',
    })
    // Advance wt/feature ahead of main while main's HEAD stays on mainHeadSha.
    await writeFile(join(featureWt.worktreePath, 'feature-only.txt'), 'committed in feature worktree\n')
    git(featureWt.worktreePath, ['add', 'feature-only.txt'])
    git(featureWt.worktreePath, ['commit', '-m', 'feature commit'])
    const featureHeadSha = git(featureWt.worktreePath, ['rev-parse', 'HEAD'])
    expect(featureHeadSha).not.toBe(mainHeadSha)

    mem.sessions.set('sess-feature', { backend: 'harness', path: featureWt.worktreePath })

    // Forking without baseBranch from wt/feature must branch from featureHeadSha, not mainHeadSha.
    const forked = await host.create({
      target: { kind: 'session', sessionId: 'sess-feature' },
      branchSpec: { mode: 'auto' },
      name: 'forked-from-feature',
    })
    expect(forked.baseBranch).toBe('wt/feature')
    expect(git(forked.worktreePath, ['rev-parse', 'HEAD'])).toBe(featureHeadSha)
    expect(await readFile(join(forked.worktreePath, 'feature-only.txt'), 'utf8')).toContain('committed in feature worktree')

    // Explicit baseBranch still overrides the source worktree HEAD.
    const explicitMain = await host.create({
      target: { kind: 'session', sessionId: 'sess-feature' },
      branchSpec: { mode: 'create', branch: 'wt/explicit-main', baseBranch: 'main' },
      name: 'explicit-main',
    })
    expect(explicitMain.baseBranch).toBe('main')
    expect(git(explicitMain.worktreePath, ['rev-parse', 'HEAD'])).toBe(mainHeadSha)
    expect(existsSync(join(explicitMain.worktreePath, 'feature-only.txt'))).toBe(false)

    // Detached HEAD inside a worktree also preserves the detached source commit.
    git(featureWt.worktreePath, ['checkout', '--detach', featureHeadSha.trim()])
    const detachedFork = await host.create({
      target: { kind: 'session', sessionId: 'sess-feature' },
      branchSpec: { mode: 'auto' },
      name: 'forked-from-detached',
    })
    expect(detachedFork.baseBranch).toBeUndefined()
    expect(git(detachedFork.worktreePath, ['rev-parse', 'HEAD'])).toBe(featureHeadSha)
  })

  it('routes Harness creation exclusively through plugin/git-worktree/worktree and fails closed when unavailable or invalid', async () => {
    const repo = await initRepo(true)
    const outside = await createTempDir('dsh-worktree-outside-route-')
    const mem = createMemoryAuthority({
      'ws-main': { backend: 'harness', path: repo },
    })

    // 1. Without plugin/git-worktree/worktree route, Harness creation must fail closed (never raw git worktree add).
    const noRouteHost = createWorktreeHost(mem.authority)
    await expect(noRouteHost.create({
      target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-main' },
      branchSpec: { mode: 'create', branch: 'wt/no-route' },
      name: 'no-route',
    })).rejects.toMatchObject({ code: 'WORKTREE_UNAVAILABLE' })
    expect(existsSync(join(repo, '.dsh', 'gitworktree', 'no-route'))).toBe(false)
    expect(git(repo, ['branch', '--list', 'wt/no-route']).trim()).toBe('')

    // 2. HTTP 404 from plugin/git-worktree/worktree fails closed with WORKTREE_UNAVAILABLE and allows retry.
    const host404 = createWorktreeHost(mem.authority, {
      harnessWorktreeRoute: createHarnessRoute(mem, { statusOverride: 404 }),
    })
    await expect(host404.create({
      target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-main' },
      branchSpec: { mode: 'create', branch: 'wt/route-404' },
      name: 'route-404',
      operationId: 'op_route_404_00001',
    })).rejects.toMatchObject({ code: 'WORKTREE_UNAVAILABLE' })

    // 3. HTTP 500 keeps operationId settled as failed so retries fail closed without re-dispatching.
    const dispatches500: unknown[] = []
    const host500 = createWorktreeHost(mem.authority, {
      harnessWorktreeRoute: createHarnessRoute(mem, {
        statusOverride: 500,
        onDispatch: (_route, body) => dispatches500.push(body),
      }),
    })
    await expect(host500.create({
      target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-main' },
      branchSpec: { mode: 'create', branch: 'wt/route-500' },
      name: 'route-500',
      operationId: 'op_route_500_00001',
    })).rejects.toMatchObject({ code: 'WORKTREE_FAILED' })
    await expect(host500.create({
      target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-main' },
      branchSpec: { mode: 'create', branch: 'wt/route-500' },
      name: 'route-500',
      operationId: 'op_route_500_00001',
    })).rejects.toMatchObject({ code: 'WORKTREE_FAILED' })
    expect(dispatches500).toHaveLength(1)

    // 4. Invalid path returned by plugin/git-worktree/worktree is rejected by validateWorktreeResult.
    const hostBadPath = createWorktreeHost(mem.authority, {
      harnessWorktreeRoute: createHarnessRoute(mem, { overridePath: outside }),
    })
    await expect(hostBadPath.create({
      target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-main' },
      branchSpec: { mode: 'create', branch: 'wt/bad-path' },
      name: 'bad-path',
    })).rejects.toMatchObject({ code: 'WORKTREE_PATH_REJECTED' })

    // 5. Existing branch mode maps cutout omitted/false and validates checked-out branch.
    git(repo, ['branch', 'wt/preexisting'])
    const dispatched: Array<{ route: string; body: Record<string, unknown> }> = []
    const okHost = createWorktreeHost(mem.authority, {
      harnessWorktreeRoute: createHarnessRoute(mem, {
        onDispatch: (route, body) => dispatched.push({ route, body }),
      }),
    })
    const existingWt = await okHost.create({
      target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-main' },
      branchSpec: { mode: 'existing', branch: 'wt/preexisting' },
      name: 'preexisting-wt',
    })
    expect(existingWt.branch).toBe('wt/preexisting')
    expect(dispatched[0]).toEqual({
      route: 'plugin/git-worktree/worktree',
      body: {
        repoPath: repo,
        branch: 'wt/preexisting',
        name: 'preexisting-wt',
      },
    })
  })

  it('preserves operationId when rollbackCreatedWorktree fails or returns non-zero exit code', async () => {
    const repo = await initRepo(true)
    const mem = createMemoryAuthority({
      'codex-ws': { backend: 'codex', path: repo },
    })
    const host = createWorktreeHost(mem.authority)
    const runner = (host as unknown as {
      runner: { runGit: (...args: unknown[]) => Promise<{ exitCode: number; stdout: Buffer; stderr: Buffer; stdoutTruncated: boolean }> }
    }).runner
    const originalRunGit = runner.runGit.bind(runner)
    let failRollbackOnce = true
    vi.spyOn(runner, 'runGit').mockImplementation(async (...callArgs: unknown[]) => {
      const gitArgs = callArgs[0] as string[]
      if (failRollbackOnce && gitArgs[0] === 'worktree' && gitArgs[1] === 'remove') {
        failRollbackOnce = false
        return { exitCode: 128, stdout: Buffer.alloc(0), stderr: Buffer.from('simulated rollback failure'), stdoutTruncated: false }
      }
      return originalRunGit(...callArgs)
    })

    mem.failNextRegisterOnce()
    const opParams = {
      target: { kind: 'workspace', backend: 'codex', workspaceId: 'codex-ws' } as const,
      branchSpec: { mode: 'create', branch: 'wt/rollback-unknown' } as const,
      name: 'rollback-unknown',
      operationId: 'op_rollback_unknown_1',
    }
    await expect(host.create(opParams)).rejects.toMatchObject({ code: 'WORKTREE_FAILED' })
    // Rollback failed so worktree/branch were not confirmed removed; retry with same operationId must stay settled and fail closed.
    expect(existsSync(join(repo, '.dsh', 'gitworktree', 'rollback-unknown'))).toBe(true)
    await expect(host.create(opParams)).rejects.toMatchObject({ code: 'WORKTREE_FAILED' })

    // Contrast: when rollback confirms cleanup succeeded, operationId is released and retry succeeds.
    mem.failNextRegisterOnce()
    const opRetryOk = {
      target: { kind: 'workspace', backend: 'codex', workspaceId: 'codex-ws' } as const,
      branchSpec: { mode: 'create', branch: 'wt/rollback-confirmed' } as const,
      name: 'rollback-confirmed',
      operationId: 'op_rollback_confirmed_1',
    }
    await expect(host.create(opRetryOk)).rejects.toMatchObject({ code: 'WORKTREE_FAILED' })
    expect(existsSync(join(repo, '.dsh', 'gitworktree', 'rollback-confirmed'))).toBe(false)
    const retried = await host.create(opRetryOk)
    expect(retried.branch).toBe('wt/rollback-confirmed')
  })

  it('detects active/running sessions in worktree directories across CodeX and ACP domains', async () => {
    const wtDir = await createTempDir('dsh-worktree-occupied-')
    const otherDir = await createTempDir('dsh-worktree-other-')
    const logger = new SafeLogger({
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    }, 'error')

    const codex = new CodexRemoteDomain({ enabled: false, binary: 'codex' }, logger)
    expect(await codex.hasActiveSessionInDirectory(wtDir)).toBe(false)
    ;(codex as unknown as { threadMeta: Map<string, { cwd?: string }> }).threadMeta.set('thread-1', { cwd: wtDir })
    ;(codex as unknown as { turnOwners: Map<string, unknown> }).turnOwners.set('thread-1', { connectionId: 'c1', peerDeviceId: 'd1' })
    expect(await codex.hasActiveSessionInDirectory(wtDir)).toBe(true)
    expect(await codex.hasActiveSessionInDirectory(otherDir)).toBe(false)
    await codex.close()

    const acp = new AcpRemoteGateway({ enabled: false, backends: [] }, logger)
    expect(await acp.hasActiveSessionInDirectory(wtDir)).toBe(false)
    ;(acp as unknown as { sessionCwds: Map<string, { backend: string; cwd: string }> }).sessionCwds.set('sess-acp-1', {
      backend: 'claude',
      cwd: wtDir,
    })
    ;(acp as unknown as { promptsInProgress: Map<string, unknown> }).promptsInProgress.set('sess-acp-1', { backend: 'claude' })
    expect(await acp.hasActiveSessionInDirectory(wtDir)).toBe(true)
    expect(await acp.hasActiveSessionInDirectory(otherDir)).toBe(false)
    await acp.close()
  })
})
