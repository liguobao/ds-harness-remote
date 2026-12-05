import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PluginRouteBridge } from '../src/plugin-route-bridge.js'
import { guardWorktreeRoute } from '../src/worktree-route-guard.js'
import type { LocalTypertGateway } from '../src/typert-gateway-contract.js'

const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })

function gateway(path: string): LocalTypertGateway {
  return {
    supportsCarrier: true,
    open: async () => ({ async *[Symbol.asyncIterator]() {
      yield { type: 'baseline', value: { items: [{ workspaceId: 'source', path }] } }
    } }),
  } as unknown as LocalTypertGateway
}

describe('worktree plugin route', () => {
  it('requires a registered Git workspace and strips the local authority field', async () => {
    const root = await mkdtemp(join(tmpdir(), 'remote-worktree-'))
    roots.push(root)
    const canonicalRoot = await realpath(root)
    execFileSync('git', ['init', '-q', canonicalRoot])
    execFileSync('git', ['-C', canonicalRoot, '-c', `core.hooksPath=${join(canonicalRoot, '.test-hooks-disabled')}`,
      '-c', 'user.name=Test User', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'test: initial'])
    const tree = join(canonicalRoot, '.dsh', 'gitworktree', 'new-branch')
    await mkdir(join(canonicalRoot, '.dsh', 'gitworktree'), { recursive: true })
    execFileSync('git', ['-C', canonicalRoot, 'worktree', 'add', '-b', 'new-branch', tree])
    const dispatch = vi.fn(async () => ({ status: 200, json: { path: tree, created: true, privateValue: 'hidden' } }))
    const bridge = new PluginRouteBridge(dispatch, undefined, undefined, undefined,
      (body, signal) => guardWorktreeRoute(gateway(root), body, signal))
    const input = { route: 'plugin/git-worktree/worktree', body: {
      workspaceId: 'source', repoPath: root, branch: 'main', cutout: true, name: 'new-branch',
    } }
    await expect(bridge.call(input)).resolves.toEqual({ status: 200, json: { path: tree, created: true } })
    expect(dispatch).toHaveBeenCalledWith(input.route,
      { repoPath: canonicalRoot, branch: 'main', cutout: true, name: 'new-branch' }, expect.any(AbortSignal))
    await expect(bridge.call({ ...input, body: { ...input.body, repoPath: tmpdir() } }))
      .rejects.toMatchObject({ code: 'WORKSPACE_NOT_FOUND' })
    await expect(bridge.call({ ...input, body: { ...input.body, repoPath: join(root, '.dsh') } }))
      .rejects.toMatchObject({ code: 'WORKSPACE_NOT_FOUND' })
    await expect(bridge.call({ route: input.route, body: { endpoint: 'chat', payload: null } }))
      .rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
    expect(dispatch).toHaveBeenCalledTimes(1)
  })

  it('rejects a linked layout before the plugin can create a worktree', async () => {
    const root = await mkdtemp(join(tmpdir(), 'remote-worktree-'))
    const outside = await mkdtemp(join(tmpdir(), 'remote-outside-'))
    roots.push(root, outside)
    execFileSync('git', ['init', '-q', root])
    await symlink(outside, join(root, '.dsh'))
    const dispatch = vi.fn(async () => ({ status: 200, json: { path: outside, created: true } }))
    const bridge = new PluginRouteBridge(dispatch, undefined, undefined, undefined,
      (body, signal) => guardWorktreeRoute(gateway(root), body, signal))
    await expect(bridge.call({ route: 'plugin/git-worktree/worktree', body: {
      workspaceId: 'source', repoPath: root, branch: 'main',
    } })).rejects.toMatchObject({ code: 'WORKSPACE_NOT_FOUND' })
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('rejects unsafe worktree names before dispatch', async () => {
    const dispatch = vi.fn(async () => ({ status: 200, json: {} }))
    const bridge = new PluginRouteBridge(dispatch)
    for (const name of ['   ', '../outside', 'nested/name', 'nested\\name', 'bad\u0000name']) {
      await expect(bridge.call({ route: 'plugin/git-worktree/worktree', body: {
        workspaceId: 'source', repoPath: '/repo', branch: 'main', name,
      } })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
    }
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('accepts a system-style symlink in a workspace ancestor', async () => {
    const root = await mkdtemp(join(tmpdir(), 'remote-worktree-'))
    const aliasBase = await mkdtemp(join(tmpdir(), 'remote-alias-'))
    roots.push(root, aliasBase)
    const canonicalRoot = await realpath(root)
    await symlink(dirname(canonicalRoot), join(aliasBase, 'parent'))
    const aliasPath = join(aliasBase, 'parent', basename(canonicalRoot))
    execFileSync('git', ['init', '-q', canonicalRoot])
    execFileSync('git', ['-C', canonicalRoot, '-c', `core.hooksPath=${join(canonicalRoot, '.test-hooks-disabled')}`,
      '-c', 'user.name=Test User', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'test: initial'])
    const tree = join(canonicalRoot, '.dsh', 'gitworktree', 'alias-branch')
    await mkdir(join(canonicalRoot, '.dsh', 'gitworktree'), { recursive: true })
    execFileSync('git', ['-C', canonicalRoot, 'worktree', 'add', '-b', 'alias-branch', tree])
    const dispatch = vi.fn(async () => ({ status: 200, json: { path: tree, created: true } }))
    const bridge = new PluginRouteBridge(dispatch, undefined, undefined, undefined,
      (body, signal) => guardWorktreeRoute(gateway(aliasPath), body, signal))
    await expect(bridge.call({ route: 'plugin/git-worktree/worktree', body: {
      workspaceId: 'source', repoPath: aliasPath, branch: 'main',
    } })).resolves.toMatchObject({ status: 200, json: { path: tree, created: true } })
    expect(dispatch).toHaveBeenCalledWith('plugin/git-worktree/worktree',
      { repoPath: canonicalRoot, branch: 'main' }, expect.any(AbortSignal))
  })

  it('rejects a worktree path outside the source repository', async () => {
    const root = await mkdtemp(join(tmpdir(), 'remote-worktree-'))
    const outside = await mkdtemp(join(tmpdir(), 'remote-outside-'))
    roots.push(root, outside)
    execFileSync('git', ['init', '-q', root])
    const bridge = new PluginRouteBridge(async () => ({ status: 200, json: { path: outside, created: true } }),
      undefined, undefined, undefined, (body, signal) => guardWorktreeRoute(gateway(root), body, signal))
    await expect(bridge.call({ route: 'plugin/git-worktree/worktree', body: {
      workspaceId: 'source', repoPath: root, branch: 'main',
    } })).rejects.toMatchObject({ code: 'WORKTREE_PATH_REJECTED' })
  })

  it('rejects a worktree directory whose gitdir backlink does not point back to it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'remote-worktree-'))
    roots.push(root)
    const canonicalRoot = await realpath(root)
    execFileSync('git', ['init', '-q', canonicalRoot])
    execFileSync('git', ['-C', canonicalRoot, '-c', `core.hooksPath=${join(canonicalRoot, '.test-hooks-disabled')}`,
      '-c', 'user.name=Test User', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'test: initial'])
    const realTree = join(canonicalRoot, '.dsh', 'gitworktree', 'real-wt')
    const forgedTree = join(canonicalRoot, '.dsh', 'gitworktree', 'forged-wt')
    await mkdir(join(canonicalRoot, '.dsh', 'gitworktree'), { recursive: true })
    execFileSync('git', ['-C', canonicalRoot, 'worktree', 'add', '-b', 'real-wt', realTree])
    await mkdir(forgedTree, { recursive: true })
    await writeFile(join(forgedTree, '.git'), `gitdir: ${join(canonicalRoot, '.git', 'worktrees', 'real-wt')}\n`)
    const bridge = new PluginRouteBridge(
      async () => ({ status: 200, json: { path: forgedTree, created: true } }),
      undefined, undefined, undefined,
      (body, signal) => guardWorktreeRoute(gateway(root), body, signal),
    )
    await expect(bridge.call({ route: 'plugin/git-worktree/worktree', body: {
      workspaceId: 'source', repoPath: root, branch: 'main',
    } })).rejects.toMatchObject({ code: 'WORKTREE_PATH_REJECTED' })
  })
})
