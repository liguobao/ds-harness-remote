import { describe, expect, it } from 'vitest'
import {
  WORKSPACE_WORKTREE_CAPABILITY,
  WORKSPACE_WORKTREE_MAX_BRANCHES,
  WORKSPACE_WORKTREE_MAX_LIST_TARGETS,
  WORKSPACE_WORKTREE_MAX_WORKTREES,
  WORKSPACE_WORKTREE_METHODS,
  isSafeGitBranchName,
  isSafeWorktreeName,
  rpcMethods,
  workspaceWorktreeCreateParamsSchema,
  workspaceWorktreeCreateResultSchema,
  workspaceWorktreeInspectParamsSchema,
  workspaceWorktreeInspectResultSchema,
  workspaceWorktreeListParamsSchema,
  workspaceWorktreeListResultSchema,
  workspaceWorktreeRemoveParamsSchema,
  workspaceWorktreeRemoveResultSchema,
  worktreeBranchNameSchema,
  worktreeBranchSpecSchema,
  worktreeDirNameSchema,
  worktreeTargetSchema,
} from '../src/index.js'

describe('workspace worktree protocol contract', () => {
  it('registers workspace worktree methods in rpcMethods and exports capability constant', () => {
    expect(WORKSPACE_WORKTREE_CAPABILITY).toBe('workspace.worktree.v1')
    expect(WORKSPACE_WORKTREE_METHODS).toEqual([
      'workspace.worktree.inspect',
      'workspace.worktree.list',
      'workspace.worktree.create',
      'workspace.worktree.remove',
    ])
    for (const method of WORKSPACE_WORKTREE_METHODS) {
      expect(rpcMethods).toContain(method)
    }
  })

  it('validates git branch names strictly and prevents flag injection and traversal', () => {
    const validBranches = [
      'main',
      'wt/feat-auth',
      'feat/123_abc.v1',
      'release/v1.0.0',
      'a'.repeat(128),
    ]
    for (const branch of validBranches) {
      expect(isSafeGitBranchName(branch), branch).toBe(true)
      expect(worktreeBranchNameSchema.parse(branch)).toBe(branch)
    }

    const invalidBranches = [
      '',
      ' ',
      'a'.repeat(129),
      ' main',
      'main ',
      'feat auth',
      'feat\tauth',
      'feat\u0000auth',
      'feat\u001fauth',
      'feat\u007fauth',
      'feat\nauth',
      'feat\rauth',
      '-foo',
      '--orphan',
      '/main',
      '.hidden',
      '..',
      'feat/',
      'feat.',
      'feat.lock',
      'feat.lock/sub',
      'a//b',
      'a..b',
      'a@{b}',
      'a/.hidden',
      'a/./b',
      'a/../b',
      '@',
      'a~b',
      'a^b',
      'a:b',
      'a?b',
      'a*b',
      'a[b',
      'a\\b',
    ]
    for (const branch of invalidBranches) {
      expect(isSafeGitBranchName(branch), JSON.stringify(branch)).toBe(false)
      expect(() => worktreeBranchNameSchema.parse(branch)).toThrow()
    }
  })

  it('validates worktree directory names strictly', () => {
    const validNames = [
      'feat-auth',
      'wt_1.0',
      'Worktree2',
      'a'.repeat(128),
    ]
    for (const name of validNames) {
      expect(isSafeWorktreeName(name), name).toBe(true)
      expect(worktreeDirNameSchema.parse(name)).toBe(name)
    }

    const invalidNames = [
      '',
      'a'.repeat(129),
      '.',
      '..',
      '-foo',
      '.hidden',
      'a/b',
      'a\\b',
      'a b',
      'a:b',
      'a\u0000b',
    ]
    for (const name of invalidNames) {
      expect(isSafeWorktreeName(name), JSON.stringify(name)).toBe(false)
      expect(() => worktreeDirNameSchema.parse(name)).toThrow()
    }
  })

  it('validates worktreeTargetSchema discriminated union', () => {
    const workspaceTarget = { kind: 'workspace', backend: 'harness', workspaceId: 'ws-1' } as const
    const sessionTarget = { kind: 'session', sessionId: 'sess-1' } as const
    expect(worktreeTargetSchema.parse(workspaceTarget)).toEqual(workspaceTarget)
    expect(worktreeTargetSchema.parse(sessionTarget)).toEqual(sessionTarget)

    expect(() => worktreeTargetSchema.parse({
      kind: 'workspace',
      backend: 'harness',
      workspaceId: 'ws-1',
      sessionId: 'sess-1',
    })).toThrow()
    expect(() => worktreeTargetSchema.parse({
      kind: 'session',
      sessionId: 'sess-1',
      backend: 'harness',
    })).toThrow()
    expect(() => worktreeTargetSchema.parse({ kind: 'unknown', id: '1' })).toThrow()
    expect(() => worktreeTargetSchema.parse({ kind: 'workspace', backend: '', workspaceId: 'ws-1' })).toThrow()
    expect(() => worktreeTargetSchema.parse({ kind: 'session', sessionId: '' })).toThrow()
  })

  it('validates worktreeBranchSpecSchema discriminated union and rejects impossible combinations', () => {
    expect(worktreeBranchSpecSchema.parse({ mode: 'auto' })).toEqual({ mode: 'auto' })
    expect(worktreeBranchSpecSchema.parse({ mode: 'auto', baseBranch: 'main' })).toEqual({
      mode: 'auto',
      baseBranch: 'main',
    })
    expect(worktreeBranchSpecSchema.parse({ mode: 'create', branch: 'wt/feat-auth' })).toEqual({
      mode: 'create',
      branch: 'wt/feat-auth',
    })
    expect(worktreeBranchSpecSchema.parse({
      mode: 'create',
      branch: 'wt/feat-auth',
      baseBranch: 'main',
    })).toEqual({
      mode: 'create',
      branch: 'wt/feat-auth',
      baseBranch: 'main',
    })
    expect(worktreeBranchSpecSchema.parse({ mode: 'existing', branch: 'wt/feat-auth' })).toEqual({
      mode: 'existing',
      branch: 'wt/feat-auth',
    })

    // Reject baseBranch with existing mode
    expect(() => worktreeBranchSpecSchema.parse({
      mode: 'existing',
      branch: 'wt/feat-auth',
      baseBranch: 'main',
    })).toThrow()

    // Reject branch with auto mode
    expect(() => worktreeBranchSpecSchema.parse({
      mode: 'auto',
      branch: 'wt/feat-auth',
    })).toThrow()

    // Reject missing branch with create / existing
    expect(() => worktreeBranchSpecSchema.parse({ mode: 'create' })).toThrow()
    expect(() => worktreeBranchSpecSchema.parse({ mode: 'existing' })).toThrow()

    // Reject unsafe branch names inside branchSpec
    expect(() => worktreeBranchSpecSchema.parse({ mode: 'create', branch: '-flag' })).toThrow()
    expect(() => worktreeBranchSpecSchema.parse({ mode: 'auto', baseBranch: 'a..b' })).toThrow()
  })

  it('validates inspect, list, create, and remove params and result schemas strictly', () => {
    const target = { kind: 'workspace', backend: 'codex', workspaceId: 'ws-1' } as const

    // inspect
    expect(workspaceWorktreeInspectParamsSchema.parse({ target })).toEqual({ target })
    expect(() => workspaceWorktreeInspectParamsSchema.parse({ target, extra: true })).toThrow()

    const validInspectResult = {
      isGitRepo: true,
      mainRepoPath: '/repo',
      workspacePath: '/repo/.dsh/gitworktree/feat-auth',
      isWorktree: true,
      isManagedWorktree: true,
      currentBranch: 'wt/feat-auth',
      headShortSha: 'abc1234',
      hasHead: true,
      dirty: false,
      changedFilesCount: 0,
      branches: [{ name: 'main', current: false, checkedOutInWorktree: true }],
      worktrees: [{
        path: '/repo',
        branch: 'main',
        headShortSha: 'abc1234',
        isMain: true,
        managed: false,
        isCurrent: false,
      }],
    }
    expect(workspaceWorktreeInspectResultSchema.parse(validInspectResult)).toEqual(validInspectResult)
    expect(workspaceWorktreeInspectResultSchema.parse({
      isGitRepo: false,
      reason: 'not-git-repo',
      isWorktree: false,
      isManagedWorktree: false,
      hasHead: false,
      dirty: false,
      changedFilesCount: 0,
      branches: [],
      worktrees: [],
    })).toMatchObject({ isGitRepo: false, reason: 'not-git-repo' })
    expect(() => workspaceWorktreeInspectResultSchema.parse({
      ...validInspectResult,
      branches: Array.from({ length: WORKSPACE_WORKTREE_MAX_BRANCHES + 1 }, (_, i) => ({
        name: `b-${i}`,
        current: false,
        checkedOutInWorktree: false,
      })),
    })).toThrow()
    expect(() => workspaceWorktreeInspectResultSchema.parse({
      ...validInspectResult,
      worktrees: Array.from({ length: WORKSPACE_WORKTREE_MAX_WORKTREES + 1 }, (_, i) => ({
        path: `/wt-${i}`,
        isMain: false,
        managed: true,
        isCurrent: false,
      })),
    })).toThrow()

    // list
    expect(workspaceWorktreeListParamsSchema.parse({
      targets: [target],
      includeDirty: true,
    })).toEqual({
      targets: [target],
      includeDirty: true,
    })
    expect(() => workspaceWorktreeListParamsSchema.parse({
      targets: Array.from({ length: WORKSPACE_WORKTREE_MAX_LIST_TARGETS + 1 }, () => target),
    })).toThrow()
    expect(workspaceWorktreeListResultSchema.parse({
      items: [{
        target,
        isGitRepo: true,
        isWorktree: false,
        isManagedWorktree: false,
        mainRepoPath: '/repo',
        branch: 'main',
        headShortSha: 'abc1234',
        dirty: false,
        changedFilesCount: 0,
      }],
    })).toMatchObject({ items: [{ isGitRepo: true }] })

    // create
    const validCreateParams = {
      target,
      branchSpec: { mode: 'create', branch: 'wt/feat-auth', baseBranch: 'main' } as const,
      name: 'feat-auth',
      registerWorkspace: true,
      operationId: 'op_1234567890abcdef',
    }
    expect(workspaceWorktreeCreateParamsSchema.parse(validCreateParams)).toEqual(validCreateParams)
    expect(() => workspaceWorktreeCreateParamsSchema.parse({
      ...validCreateParams,
      operationId: 'short',
    })).toThrow()
    expect(() => workspaceWorktreeCreateParamsSchema.parse({
      ...validCreateParams,
      name: '../escape',
    })).toThrow()
    expect(workspaceWorktreeCreateResultSchema.parse({
      backend: 'codex',
      mainRepoPath: '/repo',
      worktreePath: '/repo/.dsh/gitworktree/feat-auth',
      worktreeName: 'feat-auth',
      branch: 'wt/feat-auth',
      baseBranch: 'main',
      headShortSha: 'abc1234',
      created: true,
      workspaceId: 'ws-2',
    })).toMatchObject({ created: true, worktreeName: 'feat-auth' })

    // remove
    expect(workspaceWorktreeRemoveParamsSchema.parse({
      target: { kind: 'session', sessionId: 'sess-2' },
      unregisterWorkspace: true,
    })).toEqual({
      target: { kind: 'session', sessionId: 'sess-2' },
      unregisterWorkspace: true,
    })
    expect(() => workspaceWorktreeRemoveParamsSchema.parse({
      target,
      force: true,
    })).toThrow()
    expect(() => workspaceWorktreeRemoveParamsSchema.parse({
      target,
      deleteBranch: true,
    })).toThrow()
    expect(() => workspaceWorktreeRemoveParamsSchema.parse({
      target,
      extra: 1,
    })).toThrow()
    expect(workspaceWorktreeRemoveResultSchema.parse({
      removed: true,
      worktreePath: '/repo/.dsh/gitworktree/feat-auth',
      branch: 'wt/feat-auth',
      workspaceUnregistered: true,
    })).toMatchObject({ removed: true, workspaceUnregistered: true })
    expect(() => workspaceWorktreeRemoveResultSchema.parse({
      removed: true,
      worktreePath: '/repo/.dsh/gitworktree/feat-auth',
      branchDeleted: true,
      workspaceUnregistered: true,
    })).toThrow()
  })
})
