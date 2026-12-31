import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants as fsConstants, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, statfs, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ExecHostWorkspaceClient } from '../src/exec-host-workspace.js'
import { WorkspaceGitHost } from '../src/workspace-git.js'
import { WorkspaceUploadHost } from '../src/workspace-upload.js'
import { WorkspaceUploadBudget } from '../src/workspace-upload-budget.js'
import { WorkspaceTurnDiffStore } from '../src/workspace-turn-diff.js'
import { createExec, createFakeExecHostRegistry, gitArgvOfExec } from './exec-host-fixture.js'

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
        await writeFile(join(root, 'new.txt'), 'hello\n')
        await mkdir(join(root, 'dir'))
        await writeFile(join(root, 'dir', 'nested.txt'), 'nested\n')
        store.onTurnEnded('s1', 'completed', 'turn-1')
        const turns = await store.listTurns('s1')
        expect(turns.turns).toHaveLength(1)
        expect(turns.turns[0]).toMatchObject({ nativeTurnId: 'turn-1', totalFiles: 3, truncated: false })
        expect(turns.turns[0]!.files.map(file => file.path).sort()).toEqual(['a.txt', 'dir/nested.txt', 'new.txt'])
        const diff = await store.getTurnDiff('s1', turns.turns[0]!.turnId, 'a.txt', 'all', 3)
        expect(diff.diff).toContain('+two')
        const untrackedDiff = await store.getTurnDiff('s1', turns.turns[0]!.turnId, 'new.txt', 'all', 3)
        expect(untrackedDiff.diff).toContain('+hello')
      } finally {
        store.close()
        await host.closeAll()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('reads files larger than the 32 KiB runner buffer without repeating chunks', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-exec-read-'))
    try {
      const data = Buffer.alloc(70 * 1024)
      for (let index = 0; index < data.length; index += 1) data[index] = index % 251
      const file = join(root, 'big.bin')
      await writeFile(file, data)
      const client = new ExecHostWorkspaceClient(() => createFakeExecHostRegistry())
      const result = await client.readFile(HOST_ID, file, data.length, new AbortController().signal)
      expect(result.data.equals(data)).toBe(true)
      expect(result.exceededLimit).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('computes open flags on the execution host and rejects a final symlink', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-exec-flags-'))
    try {
      const opened: Array<{ path: string; flags: number }> = []
      const calls: Array<{ runner: string; args: Record<string, unknown> }> = []
      const client = new ExecHostWorkspaceClient(() => createFakeExecHostRegistry(process.platform, {
        onOpen: (path, flags) => { opened.push({ path, flags }) },
        onCall: (runner, args) => { calls.push({ runner, args }) },
      }))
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
      const uploadId = randomUUID()
      await host.call('workspace.upload.open', { sessionId: 's1', uploadId, name: 'x.txt', totalBytes: 1 })
      const tempOpen = opened.find(entry => entry.path.endsWith('.part'))
      expect(tempOpen).toBeDefined()
      expect(tempOpen!.flags & (fsConstants.O_CREAT ?? 0)).not.toBe(0)
      expect(tempOpen!.flags & (fsConstants.O_EXCL ?? 0)).not.toBe(0)
      await host.call('workspace.upload.abort', { sessionId: 's1', uploadId })
      await host.closeAll()

      const file = join(root, 'x.txt')
      await writeFile(file, 'x')
      opened.length = 0
      await client.readFile(HOST_ID, file, 10, new AbortController().signal)
      if (fsConstants.O_NOFOLLOW !== undefined) {
        expect(opened[0]!.flags & fsConstants.O_NOFOLLOW).not.toBe(0)
      }
      // Host-side numeric open flags must never cross to a possibly different platform.
      expect(calls.some(call => 'flags' in call.args)).toBe(false)
      const link = join(root, 'link.txt')
      await symlink('/etc/passwd', link)
      await expect(client.readFile(HOST_ID, link, 10, new AbortController().signal)).rejects.toMatchObject({ code: 'ELOOP' })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('removes the temp file when an execution-host upload begin fails after creation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-exec-begin-fail-'))
    try {
      let failStatfs = true
      const client = new ExecHostWorkspaceClient(() => createFakeExecHostRegistry(process.platform, {
        statfs: async (path: string) => {
          if (failStatfs) {
            failStatfs = false
            throw Object.assign(new Error('statfs failed'), { code: 'EIO' })
          }
          return statfs(path)
        },
      }))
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
      await expect(host.call('workspace.upload.open', {
        sessionId: 's1', uploadId: randomUUID(), name: 'x.txt', totalBytes: 1,
      })).rejects.toMatchObject({ code: 'UPLOAD_FAILED' })
      expect((await readdir(root)).filter(name => name.startsWith('.dsh-upload-'))).toEqual([])
      await host.closeAll()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('sanitizes inherited GIT_* variables for execution-host git', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-exec-git-env-'))
    const previousGitDir = process.env.GIT_DIR
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
      git('init', '-b', 'main')
      git('config', 'user.email', 'test@example.invalid')
      git('config', 'user.name', 'Test')
      await writeFile(join(root, 'a.txt'), 'one\n')
      git('add', 'a.txt')
      git('commit', '-m', 'initial')
      process.env.GIT_DIR = join(root, 'not-a-repo')
      const client = new ExecHostWorkspaceClient(() => createFakeExecHostRegistry())
      const host = new WorkspaceGitHost(async () => ({ root, hostId: HOST_ID }), { execHostWorkspace: client })
      try {
        const status = await host.status({ sessionId: 's1', scope: 'all' })
        expect(status).toMatchObject({ isGitRepo: true, branch: 'main' })
      } finally {
        await host.closeAll()
      }
    } finally {
      if (previousGitDir === undefined) delete process.env.GIT_DIR
      else process.env.GIT_DIR = previousGitDir
      await rm(root, { recursive: true, force: true })
    }
  })

  it('detects a same-size change beyond the snapshot prefix in an execution-host turn', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-exec-turn-large-'))
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
      git('init', '-b', 'main')
      git('config', 'user.email', 'test@example.invalid')
      git('config', 'user.name', 'Test')
      const file = join(root, 'big.txt')
      const before = Buffer.alloc(300 * 1024, 'a')
      await writeFile(file, before)
      git('add', 'big.txt')
      git('commit', '-m', 'initial')

      const client = new ExecHostWorkspaceClient(() => createFakeExecHostRegistry())
      const host = new WorkspaceGitHost(async () => ({ root, hostId: HOST_ID }), { execHostWorkspace: client })
      const store = new WorkspaceTurnDiffStore((sessionId, signal) => host.inspectSessionRepo(sessionId, signal))
      try {
        await store.onTurnStarting('s1', 'turn-large')
        const after = Buffer.from(before)
        after[after.length - 1] = 'b'.charCodeAt(0)
        await writeFile(file, after)
        const future = new Date(Date.now() + 2_000)
        await utimes(file, future, future)
        store.onTurnEnded('s1', 'completed', 'turn-large')
        const turns = await store.listTurns('s1')
        expect(turns.turns).toHaveLength(1)
        expect(turns.turns[0]).toMatchObject({ nativeTurnId: 'turn-large', totalFiles: 1, truncated: false })
      } finally {
        store.close()
        await host.closeAll()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('reports a missing git binary as WORKSPACE_GIT_UNAVAILABLE on an execution host', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-exec-nogit-'))
    try {
      const hostWith = (exitCode: number, stderr: string) => {
        const client = new ExecHostWorkspaceClient(() => createFakeExecHostRegistry(process.platform, {
          exec: async () => ({
            exitCode,
            signal: null,
            stdout: '',
            stderr,
            stdoutTruncated: false,
            stderrTruncated: false,
          }),
        }))
        return new WorkspaceGitHost(async () => ({ root, hostId: HOST_ID }), { execHostWorkspace: client })
      }

      // POSIX `/bin/sh -c 'exec git "$@"'` exits 127 with "not found".
      const posix = hostWith(127, 'sh: 1: exec: git: not found\n')
      try {
        await expect(posix.inspectSessionRepo('s1')).rejects.toMatchObject({ code: 'WORKSPACE_GIT_UNAVAILABLE' })
      } finally {
        await posix.closeAll()
      }

      // PowerShell reports a non-zero exit with "not recognized".
      const windows = hostWith(1, "The term 'git' is not recognized as the name of a cmdlet, function, script file, or operable program.\r\n")
      try {
        await expect(windows.inspectSessionRepo('s1')).rejects.toMatchObject({ code: 'WORKSPACE_GIT_UNAVAILABLE' })
      } finally {
        await windows.closeAll()
      }

      // The PowerShell wrapper's own marker when git is absent.
      const wrapper = hostWith(127, 'git: command not found\n')
      try {
        await expect(wrapper.inspectSessionRepo('s1')).rejects.toMatchObject({ code: 'WORKSPACE_GIT_UNAVAILABLE' })
      } finally {
        await wrapper.closeAll()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('does not treat a successful git command whose warning mentions suspicious words as missing git', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-exec-git-warning-'))
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
      git('init', '-b', 'main')
      git('config', 'user.email', 'test@example.invalid')
      git('config', 'user.name', 'Test')
      await writeFile(join(root, 'a.txt'), 'one\n')
      git('add', 'a.txt')
      git('commit', '-m', 'initial')
      await writeFile(join(root, 'a.txt'), 'one\ntwo\n')

      const client = new ExecHostWorkspaceClient(() => createFakeExecHostRegistry(process.platform, {
        exec: async (argv, options) => {
          const result = await createExec(argv, options)
          if (result.exitCode === 0 && gitArgvOfExec(argv).includes('--porcelain=v1')) {
            return {
              ...result,
              stderr: `${result.stderr}warning: in the working copy of 'not recognized.txt', LF will be replaced by CRLF in a.txt.\n`,
            }
          }
          return result
        },
      }))
      const host = new WorkspaceGitHost(async () => ({ root, hostId: HOST_ID }), { execHostWorkspace: client })
      try {
        const status = await host.status({ sessionId: 's1', scope: 'all' })
        expect(status).toMatchObject({ isGitRepo: true, branch: 'main' })
        expect(status.files.find(file => file.path === 'a.txt')).toMatchObject({ status: 'modified' })
      } finally {
        await host.closeAll()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('classifies dubious ownership before looking for missing-git markers', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-exec-git-unsafe-'))
    try {
      const stderr = [
        "fatal: detected dubious ownership in repository at '/home/u/not recognized/repo'",
        "To add an exception for this directory, call:",
        "\tgit config --global --add safe.directory '/home/u/not recognized/repo'",
        '',
      ].join('\n')
      const client = new ExecHostWorkspaceClient(() => createFakeExecHostRegistry(process.platform, {
        exec: async () => ({
          exitCode: 128,
          signal: null,
          stdout: '',
          stderr,
          stdoutTruncated: false,
          stderrTruncated: false,
        }),
      }))
      const host = new WorkspaceGitHost(async () => ({ root, hostId: HOST_ID }), { execHostWorkspace: client })
      try {
        await expect(host.inspectSessionRepo('s1')).rejects.toMatchObject({ code: 'WORKSPACE_GIT_UNSAFE_REPO' })
      } finally {
        await host.closeAll()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('does not flag a successful git command whose warning mentions dubious ownership', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-exec-git-unsafe-warning-'))
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
      git('init', '-b', 'main')
      git('config', 'user.email', 'test@example.invalid')
      git('config', 'user.name', 'Test')
      await writeFile(join(root, 'a.txt'), 'one\n')
      git('add', 'a.txt')
      git('commit', '-m', 'initial')
      await writeFile(join(root, 'a.txt'), 'one\ntwo\n')

      const client = new ExecHostWorkspaceClient(() => createFakeExecHostRegistry(process.platform, {
        exec: async (argv, options) => {
          const result = await createExec(argv, options)
          if (result.exitCode === 0 && gitArgvOfExec(argv).includes('--porcelain=v1')) {
            return {
              ...result,
              stderr: `${result.stderr}warning: in the working copy of 'dubious ownership.txt', LF will be replaced by CRLF in a.txt.\n`,
            }
          }
          return result
        },
      }))
      const host = new WorkspaceGitHost(async () => ({ root, hostId: HOST_ID }), { execHostWorkspace: client })
      try {
        const status = await host.status({ sessionId: 's1', scope: 'all' })
        expect(status).toMatchObject({ isGitRepo: true, branch: 'main' })
        expect(status.files.find(file => file.path === 'a.txt')).toMatchObject({ status: 'modified' })
      } finally {
        await host.closeAll()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('keeps execution-host untracked files visible when the Remote host cannot see the execution-host path', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-exec-untracked-'))
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
      git('init', '-b', 'main')
      git('config', 'user.email', 'test@example.invalid')
      git('config', 'user.name', 'Test')
      await writeFile(join(root, 'a.txt'), 'one\n')
      git('add', 'a.txt')
      git('commit', '-m', 'initial')
      await writeFile(join(root, 'new.txt'), 'hello\n')
      await mkdir(join(root, 'dir'))
      await writeFile(join(root, 'dir', 'nested.txt'), 'nested\n')

      const virtualRoot = `/dsh-exec-host-${randomUUID()}/workspace`
      const client = new ExecHostWorkspaceClient(() => createFakeExecHostRegistry(process.platform, {
        rootMap: { virtual: virtualRoot, real: root },
      }))
      const host = new WorkspaceGitHost(async () => ({ root: virtualRoot, hostId: HOST_ID }), { execHostWorkspace: client })
      try {
        // The path exists only in the execution-host namespace.
        await expect(lstat(virtualRoot)).rejects.toBeDefined()
        const status = await host.status({ sessionId: 's1', scope: 'all' })
        expect(status).toMatchObject({ isGitRepo: true, branch: 'main' })
        expect(status.files.find(file => file.path === 'new.txt')).toMatchObject({ status: 'untracked' })
        expect(status.files.find(file => file.path === 'dir/nested.txt')).toMatchObject({ status: 'untracked' })
        const diff = await host.diff({ sessionId: 's1', path: 'new.txt', scope: 'unstaged' })
        expect(diff.diff).toContain('+hello')
      } finally {
        await host.closeAll()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('completes an execution-host upload when the host performs short writes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-exec-short-write-'))
    try {
      let shortWrites = 0
      const client = new ExecHostWorkspaceClient(() => createFakeExecHostRegistry(process.platform, {
        transformHandle: (handle, path) => {
          if (!path.endsWith('.part')) return handle
          return {
            stat: () => handle.stat(),
            read: (buffer, offset, length, position) => handle.read(buffer, offset, length, position),
            write: async (buffer, offset, length, position) => {
              const result = await handle.write(buffer, offset, Math.min(length, 7), position)
              shortWrites += 1
              return result
            },
            sync: () => handle.sync(),
            close: () => handle.close(),
          }
        },
      }))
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
      const data = Buffer.from('short-write-payload-'.repeat(10))
      const uploadId = randomUUID()
      await host.call('workspace.upload.open', {
        sessionId: 's1', uploadId, name: 'short.txt', totalBytes: data.length,
      })
      await expect(host.call('workspace.upload.chunk', {
        sessionId: 's1', uploadId, offset: 0, data: data.toString('base64'),
      })).resolves.toMatchObject({ uploadId, receivedBytes: data.length })
      await host.call('workspace.upload.commit', { sessionId: 's1', uploadId })
      expect(shortWrites).toBeGreaterThan(1)
      expect(await readFile(join(root, 'short.txt'))).toEqual(data)
      expect((await readdir(root)).sort()).toEqual(['short.txt'])
      await host.closeAll()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('checks remaining disk space without double-counting the written chunk', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-exec-disk-free-'))
    try {
      const limit = 32 * 1024 * 1024
      const total = 1024 * 1024
      const chunk = 64 * 1024
      let freeSpace = limit + total * 2
      const client = new ExecHostWorkspaceClient(() => createFakeExecHostRegistry(process.platform, {
        statfs: async () => ({ bavail: Math.floor(freeSpace / 4096), bsize: 4096 }),
      }))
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
      const uploadId = randomUUID()
      await host.call('workspace.upload.open', {
        sessionId: 's1', uploadId, name: 'disk.bin', totalBytes: total,
      })
      // Free space measured after this 64 KiB chunk lands: limit + total - chunk.
      freeSpace = limit + total - chunk
      await expect(host.call('workspace.upload.chunk', {
        sessionId: 's1', uploadId, offset: 0, data: Buffer.alloc(chunk, 7).toString('base64'),
      })).resolves.toMatchObject({ uploadId, receivedBytes: chunk })
      await host.call('workspace.upload.abort', { sessionId: 's1', uploadId })
      await host.closeAll()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('decodes nested PowerShell-encoded git argv in the exec fixture', () => {
    const gitArgs = ['git', '--literal-pathspecs', 'rev-parse', '--show-toplevel', '--absolute-git-dir']
    const payload = Buffer.from(JSON.stringify(gitArgs), 'utf8').toString('base64')
    const script = `$a = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payload}')) | ConvertFrom-Json; & $a[0] @($a[1..($a.Length-1)])`
    const argv = [
      'powershell.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ]
    expect(gitArgvOfExec(argv)).toEqual(gitArgs)
    expect(gitArgvOfExec(['/bin/sh', '-c', 'exec git "$@"', 'sh', '--literal-pathspecs', 'status', '--porcelain=v1']))
      .toEqual(['--literal-pathspecs', 'status', '--porcelain=v1'])
  })

  it('clears inherited GIT_CONFIG_PARAMETERS on a POSIX execution host', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-exec-git-config-params-'))
    const previous = process.env.GIT_CONFIG_PARAMETERS
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
      git('init', '-b', 'main')
      git('config', 'user.email', 'test@example.invalid')
      git('config', 'user.name', 'Test')
      await writeFile(join(root, 'a.txt'), 'one\n')
      git('add', 'a.txt')
      git('commit', '-m', 'initial')
      await writeFile(join(root, 'new.txt'), 'visible\n')
      const excludeFile = join(root, 'exclude-file')
      await writeFile(excludeFile, 'new.txt\n')
      process.env.GIT_CONFIG_PARAMETERS = `'core.excludesFile=${excludeFile}'`
      const client = new ExecHostWorkspaceClient(() => createFakeExecHostRegistry())
      const host = new WorkspaceGitHost(async () => ({ root, hostId: HOST_ID }), { execHostWorkspace: client })
      try {
        const status = await host.status({ sessionId: 's1', scope: 'all' })
        expect(status.files.find(file => file.path === 'new.txt')).toMatchObject({ status: 'untracked' })
      } finally {
        await host.closeAll()
      }
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_PARAMETERS
      else process.env.GIT_CONFIG_PARAMETERS = previous
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects a file swapped between lstat and open on an execution host', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-exec-read-swap-'))
    try {
      const target = join(root, 'target.bin')
      const replacement = join(root, 'replacement.bin')
      await writeFile(target, 'original')
      await writeFile(replacement, 'swapped-content')
      let swappedOnce = false
      const client = new ExecHostWorkspaceClient(() => createFakeExecHostRegistry(process.platform, {
        onOpen: (path) => {
          if (swappedOnce || path !== target) return
          swappedOnce = true
          unlinkSync(target)
          renameSync(replacement, target)
        },
      }))
      await expect(client.readFile(HOST_ID, target, 1024, new AbortController().signal))
        .rejects.toMatchObject({ code: 'EINVAL' })
      expect(swappedOnce).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('refuses writes and cleanup when the upload inode pin is replaced', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-exec-pin-'))
    const client = new ExecHostWorkspaceClient(() => createFakeExecHostRegistry())
    const host = new WorkspaceUploadHost(
      async () => ({ root, hostId: HOST_ID }), 120_000, () => 'LAN', Date.now,
      new WorkspaceUploadBudget(), () => false, () => undefined, client,
    )
    try {
      const params = { sessionId: 's1', uploadId: randomUUID() }
      await host.call('workspace.upload.open', { ...params, name: 'x.txt', totalBytes: 1 })
      const part = join(root, (await readdir(root)).find(name => name.endsWith('.part'))!)
      const pin = part + '.pin'
      expect((await lstat(part)).nlink).toBe(2)
      unlinkSync(pin)
      await writeFile(pin, 'other')
      await expect(host.call('workspace.upload.chunk', { ...params, offset: 0, data: 'YQ==' }))
        .rejects.toMatchObject({ code: 'UPLOAD_WORKSPACE_CHANGED' })
      await host.closeAll()
      expect(await readFile(pin, 'utf8')).toBe('other')
      expect((await lstat(part)).size).toBe(0)
    } finally {
      await host.closeAll()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('does not write a chunk into a temp file swapped after lstat', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-exec-upload-swap-'))
    try {
      let swapped = false
      let tempPath = ''
      const client = new ExecHostWorkspaceClient(() => createFakeExecHostRegistry(process.platform, {
        onOpen: (path, flags) => {
          if (swapped || path !== tempPath || (flags & (fsConstants.O_CREAT ?? 0)) !== 0) return
          swapped = true
          unlinkSync(tempPath)
          writeFileSync(tempPath, 'replacement')
        },
      }))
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
      try {
        const uploadId = randomUUID()
        await host.call('workspace.upload.open', {
          sessionId: 's1', uploadId, name: 'x.txt', totalBytes: 5,
        })
        const tempName = (await readdir(root)).find(name => name.startsWith('.dsh-upload-') && name.endsWith('.part'))
        expect(tempName).toBeDefined()
        tempPath = join(root, tempName!)
        await expect(host.call('workspace.upload.chunk', {
          sessionId: 's1', uploadId, offset: 0, data: Buffer.from('hello').toString('base64'),
        })).rejects.toMatchObject({ code: 'UPLOAD_WORKSPACE_CHANGED' })
        expect(swapped).toBe(true)
        expect(await readFile(tempPath, 'utf8')).toBe('replacement')
      } finally {
        await host.closeAll()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('does not publish a temp file swapped before the commit hard link', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-exec-commit-swap-'))
    try {
      let swapped = false
      const client = new ExecHostWorkspaceClient(() => createFakeExecHostRegistry(process.platform, {
        onLink: (existingPath, targetPath) => {
          if (swapped || !targetPath.endsWith('final.txt')) return
          swapped = true
          unlinkSync(existingPath)
          writeFileSync(existingPath, 'swapped-content')
        },
      }))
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
      try {
        const data = Buffer.from('hello world')
        const uploadId = randomUUID()
        await host.call('workspace.upload.open', {
          sessionId: 's1', uploadId, name: 'final.txt', totalBytes: data.length,
        })
        await host.call('workspace.upload.chunk', {
          sessionId: 's1', uploadId, offset: 0, data: data.toString('base64'),
        })
        await expect(host.call('workspace.upload.commit', { sessionId: 's1', uploadId }))
          .rejects.toMatchObject({ code: 'UPLOAD_WORKSPACE_CHANGED' })
        expect(swapped).toBe(true)
        await expect(lstat(join(root, 'final.txt'))).rejects.toBeDefined()
      } finally {
        await host.closeAll()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('does not delete a temp path replaced after upload begin fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-exec-begin-replaced-'))
    try {
      let replaced = false
      const client = new ExecHostWorkspaceClient(() => createFakeExecHostRegistry(process.platform, {
        statfs: async (path: string) => {
          if (!replaced) {
            replaced = true
            const tempName = readdirSync(root).find(name => name.startsWith('.dsh-upload-') && name.endsWith('.part'))
            if (tempName !== undefined) {
              const tempPath = join(root, tempName)
              unlinkSync(tempPath)
              writeFileSync(tempPath, 'other-owner')
            }
            throw Object.assign(new Error('statfs failed'), { code: 'EIO' })
          }
          return statfs(path)
        },
      }))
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
      try {
        await expect(host.call('workspace.upload.open', {
          sessionId: 's1', uploadId: randomUUID(), name: 'x.txt', totalBytes: 1,
        })).rejects.toMatchObject({ code: 'UPLOAD_FAILED' })
        const remaining = (await readdir(root)).filter(name => name.startsWith('.dsh-upload-'))
        expect(remaining).toHaveLength(1)
        expect(await readFile(join(root, remaining[0]!), 'utf8')).toBe('other-owner')
      } finally {
        await host.closeAll()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('scopes upload disk reservations by execution host when dev numbers collide', async () => {
    const MiB = 1024 * 1024
    const budget = new WorkspaceUploadBudget(
      { active: 4, reservedBytes: 256 * MiB, sessionBytes: 256 * MiB, diskFreeBytes: 32 * MiB },
      async () => 60 * MiB,
    )
    const a = await budget.reserve('/a', 2080, 'session-a', 20 * MiB, async () => 60 * MiB, 'host-a')
    try {
      const b = await budget.reserve('/b', 2080, 'session-b', 20 * MiB, async () => 60 * MiB, 'host-b')
      b.release()
      await expect(budget.reserve('/c', 2080, 'session-c', 20 * MiB, async () => 60 * MiB, 'host-a'))
        .rejects.toMatchObject({ code: 'UPLOAD_LIMIT' })
    } finally {
      a.release()
    }
  })

  it('begins an upload for a Windows execution-host root on a POSIX Host', async () => {
    const root = 'C:\\work\\project'
    const temp = 'C:\\work\\project\\.dsh-upload-test.part'
    const beginRoots: string[] = []
    const fake = {
      upload: async (_handle: string, request: { op?: string; root?: string }) => {
        if (request.op === 'begin') {
          beginRoots.push(request.root ?? '')
          return { ok: true, op: 'begin', root, temp, dev: 7, ino: 8, tempDev: 9, tempIno: 10, freeBytes: 128 * 1024 * 1024 }
        }
        if (request.op === 'validate') {
          return { ok: true, op: 'validate', root, dev: 7, ino: 8, isDirectory: true, freeBytes: 128 * 1024 * 1024 }
        }
        if (request.op === 'discard') return { ok: true, op: 'discard' }
        return { ok: false, code: 'UPLOAD_FAILED' }
      },
    } as unknown as ExecHostWorkspaceClient
    const host = new WorkspaceUploadHost(
      async () => ({ root, hostId: HOST_ID }),
      120_000,
      () => 'LAN',
      Date.now,
      new WorkspaceUploadBudget(),
      () => false,
      () => undefined,
      fake,
    )
    try {
      const uploadId = randomUUID()
      await expect(host.call('workspace.upload.open', {
        sessionId: 's1', uploadId, name: 'x.txt', totalBytes: 1,
      })).resolves.toMatchObject({ uploadId })
      expect(beginRoots).toEqual([root])
    } finally {
      await host.closeAll()
    }
  })

  it('discards the execution-host temp file when the connection closes during open', async () => {
    const root = '/remote/project'
    const temp = '/remote/project/.dsh-upload-open.part'
    let markValidateStarted: () => void = () => {}
    const validateStarted = new Promise<void>(resolve => { markValidateStarted = resolve })
    let releaseValidate: () => void = () => {}
    const gate = new Promise<void>(resolve => { releaseValidate = resolve })
    const discarded: string[] = []
    let validateCalls = 0
    const fake = {
      upload: async (_handle: string, request: { op?: string; temp?: string }, signal: AbortSignal) => {
        if (request.op === 'begin') {
          return { ok: true, op: 'begin', root, temp, dev: 1, ino: 2, tempDev: 3, tempIno: 4, freeBytes: 128 * 1024 * 1024 }
        }
        if (request.op === 'validate') {
          validateCalls += 1
          if (validateCalls === 1) {
            markValidateStarted()
            await gate
          }
          if (signal.aborted) throw new Error('aborted')
          return { ok: true, op: 'validate', root, dev: 1, ino: 2, isDirectory: true, freeBytes: 128 * 1024 * 1024 }
        }
        if (request.op === 'discard') {
          if (signal.aborted) throw new Error('aborted')
          discarded.push(request.temp ?? '')
          return { ok: true, op: 'discard' }
        }
        return { ok: false, code: 'UPLOAD_FAILED' }
      },
    } as unknown as ExecHostWorkspaceClient
    const host = new WorkspaceUploadHost(
      async () => ({ root, hostId: HOST_ID }),
      120_000,
      () => 'LAN',
      Date.now,
      new WorkspaceUploadBudget(),
      () => false,
      () => undefined,
      fake,
    )
    const opening = host.call('workspace.upload.open', {
      sessionId: 's1', uploadId: randomUUID(), name: 'x.txt', totalBytes: 1,
    })
    const rejection = expect(opening).rejects.toMatchObject({ code: 'UPLOAD_FAILED' })
    await validateStarted
    const closing = host.closeAll()
    releaseValidate()
    await rejection
    await closing
    expect(discarded).toEqual([temp])
  })

  it('marks an execution-host snapshot of exactly max+1 bytes as too large', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-exec-snapshot-size-'))
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
      git('init', '-b', 'main')
      git('config', 'user.email', 'test@example.invalid')
      git('config', 'user.name', 'Test')
      await writeFile(join(root, 'seed.txt'), 'seed\n')
      git('add', 'seed.txt')
      git('commit', '-m', 'initial')
      const client = new ExecHostWorkspaceClient(() => createFakeExecHostRegistry())
      const host = new WorkspaceGitHost(async () => ({ root, hostId: HOST_ID }), { execHostWorkspace: client })
      const store = new WorkspaceTurnDiffStore((sessionId, signal) => host.inspectSessionRepo(sessionId, signal))
      try {
        await store.onTurnStarting('s1', 'turn-size')
        await writeFile(join(root, 'exact.txt'), Buffer.alloc(256 * 1024 + 1, 'a'))
        store.onTurnEnded('s1', 'completed', 'turn-size')
        const turns = await store.listTurns('s1')
        expect(turns.turns).toHaveLength(1)
        const diff = await store.getTurnDiff('s1', turns.turns[0]!.turnId, 'exact.txt', 'all', 3)
        expect(diff).toMatchObject({ truncated: true, truncatedReason: 'max-bytes', diff: '' })
      } finally {
        store.close()
        await host.closeAll()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('preserves non-UTF-8 git blob bytes for execution-host snapshots', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-exec-binary-blob-'))
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
      git('init', '-b', 'main')
      git('config', 'user.email', 'test@example.invalid')
      git('config', 'user.name', 'Test')
      const original = Buffer.alloc(96 * 1024, 0xff)
      await writeFile(join(root, 'raw.txt'), original)
      git('add', 'raw.txt')
      git('commit', '-m', 'initial')
      const client = new ExecHostWorkspaceClient(() => createFakeExecHostRegistry())
      const host = new WorkspaceGitHost(async () => ({ root, hostId: HOST_ID }), { execHostWorkspace: client })
      try {
        const repo = await host.inspectSessionRepo('s1')
        expect(repo).toBeDefined()
        const blob = await repo!.runGit(['cat-file', 'blob', 'HEAD:raw.txt'], {
          cwd: repo!.canonicalRoot,
          allowTruncate: true,
          maxStdoutBytes: 512 * 1024,
        })
        expect(blob.exitCode).toBe(0)
        expect(blob.stdout.equals(original)).toBe(true)
      } finally {
        await host.closeAll()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
