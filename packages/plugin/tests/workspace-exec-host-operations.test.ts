import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ExecHostWorkspaceClient } from '../src/exec-host-workspace.js'
import { WorkspaceGitHost } from '../src/workspace-git.js'
import { WorkspaceUploadHost } from '../src/workspace-upload.js'
import { WorkspaceUploadBudget } from '../src/workspace-upload-budget.js'
import { WorkspaceTurnDiffStore } from '../src/workspace-turn-diff.js'
import { createFakeExecHostRegistry } from './exec-host-fixture.js'

const HOST_ID = 'wsl-Ubuntu'

describe('exec-host workspace operations', () => {
  it('uploads a file through execution-host primitives without leaving a temp entry', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-exec-upload-'))
    try {
      const client = new ExecHostWorkspaceClient(() => createFakeExecHostRegistry())
      const host = new WorkspaceUploadHost(
        async () => ({ root, hostId: HOST_ID }),
        120_000,
        () => 'LAN',
        Date.now,
        new WorkspaceUploadBudget(),
        () => false,
        () => undefined,
        client,
      )
      const data = Buffer.from('hello world')
      const uploadId = randomUUID()
      const opened = await host.call('workspace.upload.open', {
        sessionId: 's1', uploadId, name: 'hello.txt', totalBytes: data.length,
      })
      expect(opened).toMatchObject({ uploadId, chunkBytes: 64 * 1024 })
      await expect(host.call('workspace.upload.chunk', {
        sessionId: 's1', uploadId, offset: 0, data: data.toString('base64'),
      })).resolves.toMatchObject({ uploadId, receivedBytes: data.length })
      await expect(host.call('workspace.upload.commit', { sessionId: 's1', uploadId }))
        .resolves.toEqual({ name: 'hello.txt', path: './hello.txt', bytes: data.length })
      expect(await readFile(join(root, 'hello.txt'))).toEqual(data)
      expect((await readdir(root)).sort()).toEqual(['hello.txt'])

      // Collision suffixes the second publication and keeps the first intact.
      const secondId = randomUUID()
      await host.call('workspace.upload.open', {
        sessionId: 's1', uploadId: secondId, name: 'hello.txt', totalBytes: data.length,
      })
      await host.call('workspace.upload.chunk', {
        sessionId: 's1', uploadId: secondId, offset: 0, data: Buffer.from('second file').toString('base64'),
      })
      await expect(host.call('workspace.upload.commit', { sessionId: 's1', uploadId: secondId }))
        .resolves.toMatchObject({ name: 'hello (1).txt' })
      expect(await readFile(join(root, 'hello.txt'))).toEqual(data)
      expect((await readdir(root)).sort()).toEqual(['hello (1).txt', 'hello.txt'])

      // Abort discards the execution-host temp file.
      const abortId = randomUUID()
      await host.call('workspace.upload.open', {
        sessionId: 's1', uploadId: abortId, name: 'aborted.txt', totalBytes: 4,
      })
      await host.call('workspace.upload.chunk', {
        sessionId: 's1', uploadId: abortId, offset: 0, data: Buffer.from('part').toString('base64'),
      })
      await host.call('workspace.upload.abort', { sessionId: 's1', uploadId: abortId })
      expect((await readdir(root)).sort()).toEqual(['hello (1).txt', 'hello.txt'])
      await host.closeAll()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('reads git status, diffs and untracked files on an execution host', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-exec-git-'))
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
      git('init', '-b', 'main')
      git('config', 'user.email', 'test@example.invalid')
      git('config', 'user.name', 'Test')
      await writeFile(join(root, 'a.txt'), 'one\n')
      git('add', 'a.txt')
      git('commit', '-m', 'initial')
      await writeFile(join(root, 'a.txt'), 'one\ntwo\n')
      await writeFile(join(root, 'new.txt'), 'hello\n')
      await mkdir(join(root, 'dir'))
      await writeFile(join(root, 'dir', 'nested.txt'), 'nested\n')
      await symlink('/etc/passwd', join(root, 'link.txt'))

      const client = new ExecHostWorkspaceClient(() => createFakeExecHostRegistry())
      const host = new WorkspaceGitHost(async () => ({ root, hostId: HOST_ID }), { execHostWorkspace: client })

      const status = await host.status({ sessionId: 's1', scope: 'all' })
      expect(status).toMatchObject({ isGitRepo: true, branch: 'main' })
      const modified = status.files.find(file => file.path === 'a.txt')
      expect(modified).toMatchObject({ status: 'modified', staged: false, unstaged: true, additions: 1, deletions: 0 })
      const untracked = status.files.find(file => file.path === 'new.txt')
      expect(untracked).toMatchObject({ status: 'untracked', additions: 1, deletions: 0 })
      const nested = status.files.find(file => file.path === 'dir/nested.txt')
      expect(nested).toMatchObject({ status: 'untracked', additions: 1, deletions: 0 })

      const trackedDiff = await host.diff({ sessionId: 's1', path: 'a.txt', scope: 'unstaged' })
      expect(trackedDiff).toMatchObject({ isGitRepo: true, path: 'a.txt', isBinary: false })
      expect(trackedDiff.diff).toContain('+two')

      const untrackedDiff = await host.diff({ sessionId: 's1', path: 'new.txt', scope: 'unstaged' })
      expect(untrackedDiff.diff).toContain('+hello')

      await expect(host.diff({ sessionId: 's1', path: 'link.txt', scope: 'unstaged' }))
        .rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })

      const turns = await host.turns({ sessionId: 's1' })
      expect(turns).toMatchObject({ isGitRepo: true, branch: 'main' })
      const repo = await host.inspectSessionRepo('s1')
      expect(repo).toBeDefined()
      const disk = await repo!.readDiskFile?.(repo!.canonicalRoot, 'a.txt', 1024)
      expect(disk?.data.toString('utf8')).toBe('one\ntwo\n')
      expect(disk?.size).toBe(8)
      expect(await repo!.isRegularFile?.(repo!.canonicalRoot, 'link.txt')).toBe(false)
      await host.closeAll()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('captures and diffs a turn on an execution host', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-exec-turn-'))
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
      git('init', '-b', 'main')
      git('config', 'user.email', 'test@example.invalid')
      git('config', 'user.name', 'Test')
      await writeFile(join(root, 'a.txt'), 'one\n')
      git('add', 'a.txt')
      git('commit', '-m', 'initial')

      const client = new ExecHostWorkspaceClient(() => createFakeExecHostRegistry())
      const host = new WorkspaceGitHost(async () => ({ root, hostId: HOST_ID }), { execHostWorkspace: client })
      const store = new WorkspaceTurnDiffStore((sessionId, signal) => host.inspectSessionRepo(sessionId, signal))
      try {
        await store.onTurnStarting('s1', 'turn-1')
        await writeFile(join(root, 'a.txt'), 'one\ntwo\n')
        store.onTurnEnded('s1', 'completed', 'turn-1')
        const turns = await store.listTurns('s1')
        expect(turns.turns).toHaveLength(1)
        expect(turns.turns[0]).toMatchObject({ nativeTurnId: 'turn-1', totalFiles: 1, truncated: false })
        const diff = await store.getTurnDiff('s1', turns.turns[0]!.turnId, 'a.txt', 'all', 3)
        expect(diff.diff).toContain('+two')
      } finally {
        store.close()
        await host.closeAll()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
