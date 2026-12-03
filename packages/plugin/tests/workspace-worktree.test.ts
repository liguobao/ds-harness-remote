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
import { RpcRouter } from '../src/rpc-router.js'
import { WorkspaceGitHost, buildSanitizedGitEnv, normalizeDirForCompare } from '../src/workspace-git.js'
import { WorkspaceWorktreeHost, type WorktreeAuthority, type WorktreeResolvedTarget } from '../src/workspace-worktree.js'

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
    failNextRegisterOnce() { failNextRegister = true },
    fallbackSameIdOnce() { fallbackSameIdNext = true },
  }
}

function createWorktreeHost(authority: WorktreeAuthority): WorkspaceWorktreeHost {
  const host = new WorkspaceWorktreeHost(authority)
  hosts.push(host)
  return host
}

describe('WorkspaceWorktreeHost', { timeout: 30_000 }, () => {
  it('provides parallel worktree isolation with independent diffs for the same file', async () => {
    const repo = await initRepo(true)
    const mem = createMemoryAuthority({
      'ws-main': { backend: 'harness', path: repo },
    })
    const host = createWorktreeHost(mem.authority)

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
    const host = createWorktreeHost(mem.authority)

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
    const host = createWorktreeHost(mem.authority)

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
    const host = createWorktreeHost(mem.authority)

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
      force: true,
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

  it('refuses dirty worktree removal without force and removes cleanly with force=true', async () => {
    const repo = await initRepo(true)
    const mem = createMemoryAuthority({
      'ws-main': { backend: 'harness', path: repo },
    })
    const host = createWorktreeHost(mem.authority)

    const created = await host.create({
      target: { kind: 'workspace', backend: 'harness', workspaceId: 'ws-main' },
      branchSpec: { mode: 'create', branch: 'wt/cleanup-test' },
      name: 'cleanup-test',
    })

    // Dirty with an untracked file first.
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
      force: false,
    })).rejects.toMatchObject({
      code: 'WORKTREE_DIRTY',
      details: expect.objectContaining({
        dirty: true,
        changedFilesCount: 2,
      }),
    })

    // Force remove + deleteBranch + unregister.
    const removed = workspaceWorktreeRemoveResultSchema.parse(await host.remove({
      target: { kind: 'workspace', backend: 'harness', workspaceId: created.workspaceId! },
      force: true,
      deleteBranch: true,
    }))
    expect(removed).toEqual({
      removed: true,
      worktreePath: created.worktreePath,
      branch: 'wt/cleanup-test',
      branchDeleted: true,
      workspaceUnregistered: true,
    })
    expect(existsSync(created.worktreePath)).toBe(false)
    expect(mem.workspaces.has(created.workspaceId!)).toBe(false)
    expect(git(repo, ['worktree', 'list', '--porcelain'])).not.toContain('cleanup-test')
    expect(git(repo, ['branch', '--list', 'wt/cleanup-test']).trim()).toBe('')
  })

  it('negotiates workspace.worktree.v1 in RpcRouter and stays backward-compatible when omitted', async () => {
    const repo = await initRepo(true)
    const mem = createMemoryAuthority({
      'ws-main': { backend: 'harness', path: repo },
    })
    const host = createWorktreeHost(mem.authority)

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
      deleteBranch: true,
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
    const host = createWorktreeHost(mem.authority)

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
})
