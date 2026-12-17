import { mkdir, mkdtemp, open, realpath, symlink, writeFile, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { createWorkspaceFixture } from './workspace-fixture.js'
import {
  CodexWorkspaceBridge,
  CodexWorkspaceState,
  LIST_LSTAT_CONCURRENCY,
  MAX_LIST_ENTRIES,
  WorkspaceBridge,
  WorkspaceBridgeState,
  listWorkspaceDirectory,
  subprocessTerminalSpawner,
  type ListWorkspaceDirectoryOptions,
  type RemoteTerminalProcess,
  type RemoteTerminalSpawner,
  type WorkspaceDirentLike,
  type WorkspaceStatsLike,
} from '../src/codex-workspace-bridge.js'

const signal = new AbortController().signal
const states: CodexWorkspaceState[] = []
function state(): CodexWorkspaceState { const value = new CodexWorkspaceState(); states.push(value); return value }
afterEach(async () => { await Promise.all(states.splice(0).map(value => value.dispose())) })
afterEach(() => { vi.unstubAllEnvs() })

/** Pull frames as the Host publishes them, so ordering is observable. */
class FakeOutput implements AsyncIterable<string> {
  private values: string[] = []
  private waiters: Array<(value: IteratorResult<string>) => void> = []
  private ends: Array<() => void> = []
  private ended = false
  push(value: string): void {
    const waiter = this.waiters.shift()
    if (waiter) waiter({ done: false, value })
    else this.values.push(value)
  }
  onEnd(listener: () => void): void {
    if (this.ended) listener()
    else this.ends.push(listener)
  }
  end(): void {
    this.ended = true
    while (this.waiters.length) this.waiters.shift()!({ done: true, value: undefined as never })
    for (const listener of this.ends) listener()
    this.ends = []
  }
  next(): Promise<IteratorResult<string>> {
    const value = this.values.shift()
    if (value !== undefined) return Promise.resolve({ done: false, value })
    if (this.ended) return Promise.resolve({ done: true, value: undefined as never })
    return new Promise(resolve => this.waiters.push(resolve))
  }
  [Symbol.asyncIterator](): AsyncIterator<string> { return this }
}

function fakeSpawner() {
  const writes: string[] = []
  const outputs: FakeOutput[] = []
  const spawn: RemoteTerminalSpawner = async (): Promise<RemoteTerminalProcess> => {
    const output = new FakeOutput()
    outputs.push(output)
    // A real process reports its exit when the output stream closes.
    const completed = new Promise<{ exitCode: number | null }>(resolve => { output.onEnd(() => resolve({ exitCode: 0 })) })
    return {
      output,
      write: (data: string) => { writes.push(data) },
      resize: () => undefined,
      terminate: () => { output.end() },
      completed,
    }
  }
  return {
    spawn,
    writes,
    emit: (data: string) => outputs.at(-1)?.push(data),
    latest: () => outputs.at(-1),
  }
}

async function frame(stream: AsyncIterable<unknown> | undefined): Promise<Record<string, unknown>> {
  if (stream === undefined) throw new Error('stream was not opened')
  const next = await stream[Symbol.asyncIterator]().next()
  return next.value as Record<string, unknown>
}

describe('CodeX workspace and terminal bridge', () => {
  it('maps file calls to each thread cwd and rejects traversal', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-codex-'))
    const other = await createWorkspaceFixture('dsh-codex-other-')
    await writeFile(join(root, 'hello.txt'), 'hello')
    await writeFile(join(other, 'secret.txt'), 'secret')
    await symlink(other, join(root, 'dirlink'), process.platform === 'win32' ? 'junction' : 'dir')
    const resolvedRoot = await realpath(root)
    let connected = false
    const bridge = new CodexWorkspaceBridge(async thread => thread === 'one' ? root : other, () => true,
      undefined, undefined, thread => connected && thread === 'one')
    await expect(bridge.call('workspaceFiles/list', { args: { workspaceFileScopeId: 'codex:one', path: '.' } }, signal)).resolves.toMatchObject({ ok: true, value: { entries: [{ name: 'hello.txt' }] } })
    await expect(bridge.call('workspaceFiles/read', { args: { workspaceFileScopeId: 'codex:one', path: 'hello.txt', range: { offset: 0, limit: 5 } } }, signal)).resolves.toMatchObject({ ok: true, value: { text: 'hello', offset: 1, lines: 1, eof: true } })
    await expect(bridge.call('workspaceFiles/stat', { args: { workspaceFileScopeId: 'codex:one', path: 'hello.txt' } }, signal)).resolves.toMatchObject({ ok: true, value: { absolutePath: join(resolvedRoot, 'hello.txt'), version: expect.any(String), bytes: 5 } })
    await expect(bridge.call('workspaceFiles/readBytes', { args: { workspaceFileScopeId: 'codex:one', path: 'hello.txt', range: { offset: 1, length: 3 } } }, signal)).resolves.toMatchObject({ ok: true, value: { absolutePath: join(resolvedRoot, 'hello.txt'), version: expect.any(String), bytes: 5, offset: 1, data: 'ZWxs', eof: false } })
    await expect(bridge.call('workspaceFiles/readBytes', { args: { workspaceFileScopeId: 'codex:one', path: '../secret.txt' } }, signal)).rejects.toMatchObject({ code: 'CODEX_WORKSPACE_PATH_DENIED', details: { reason: 'outside-root' } })
    await expect(bridge.call('workspaceFiles/readBytes', { args: { workspaceFileScopeId: 'codex:one', path: join(other, 'secret.txt') } }, signal)).rejects.toMatchObject({ code: 'CODEX_WORKSPACE_PATH_DENIED', details: { reason: 'outside-root' } })
    await expect(bridge.call('workspaceFiles/readBytes', { args: { workspaceFileScopeId: 'codex:one', path: 'dirlink/secret.txt' } }, signal)).rejects.toMatchObject({ code: 'CODEX_WORKSPACE_PATH_DENIED', details: { reason: 'symlink' } })
    await expect(bridge.call('workspaceFiles/readBytes', { args: { workspaceFileScopeId: 'codex:one', path: 'missing.txt' } }, signal)).rejects.toMatchObject({ code: 'CODEX_WORKSPACE_PATH_DENIED', details: { reason: 'not-found' } })
    await expect(bridge.call('workspaceFiles/list', { args: { workspaceFileScopeId: 'codex:one', path: 'hello.txt' } }, signal)).rejects.toMatchObject({ code: 'CODEX_WORKSPACE_PATH_DENIED', details: { reason: 'not-regular-file' } })
    const external = { args: { workspaceFileScopeId: 'codex:one', path: join(other, 'secret.txt') } }
    connected = true
    await expect(bridge.call('workspaceFiles/readBytes', external, signal)).resolves.toMatchObject({
      ok: true, value: { data: 'c2VjcmV0', eof: true },
    })
    await expect(bridge.call('workspaceFiles/list', { args: { ...external.args, path: other } }, signal))
      .rejects.toMatchObject({ details: { reason: 'outside-root' } })
    connected = false
    await expect(bridge.call('workspaceFiles/readBytes', { args: { ...external.args, range: { offset: 2, length: 2 } } }, signal))
      .rejects.toMatchObject({ details: { reason: 'outside-root' } })
    await expect(bridge.call('workspaceFiles/stat', external, signal))
      .rejects.toMatchObject({ details: { reason: 'outside-root' } })
    await bridge.closeAll(); await rm(root, { recursive: true, force: true }); await rm(other, { recursive: true, force: true })
  })

  it('pages text by one-based line ranges and preserves line endings', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-codex-text-'))
    const bridge = new CodexWorkspaceBridge(async () => root, () => true)
    const firstPage = '第一行🙂\r\n'.repeat(199) + '\r\n'
    const lastPage = '第 201 行\n最后一行'
    const read = (path: string, offset: number, limit = 200) =>
      bridge.call('workspaceFiles/read', { args: { workspaceFileScopeId: 'codex:one', path, range: { offset, limit } } }, signal)
    try {
      await writeFile(join(root, 'paged.txt'), firstPage + lastPage)
      await writeFile(join(root, 'terminated.txt'), '最后一行\r\n')
      await writeFile(join(root, 'empty.txt'), '')

      await expect(read('paged.txt', 1)).resolves.toMatchObject({
        ok: true, value: { text: firstPage, offset: 1, lines: 200, eof: false },
      })
      await expect(read('paged.txt', 201)).resolves.toMatchObject({
        ok: true, value: { text: lastPage, offset: 201, lines: 2, eof: true },
      })
      await expect(read('paged.txt', 203)).resolves.toMatchObject({
        ok: true, value: { text: '', offset: 203, lines: 0, eof: true },
      })
      await expect(read('terminated.txt', 1, 1)).resolves.toMatchObject({
        ok: true, value: { text: '最后一行\r\n', offset: 1, lines: 1, eof: true },
      })
      await expect(read('empty.txt', 1)).resolves.toMatchObject({
        ok: true, value: { text: '', offset: 1, lines: 0, eof: true },
      })
    } finally {
      await bridge.closeAll()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('reads bounded byte ranges of large files while keeping the whole-file text limit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-codex-download-'))
    const bridge = new CodexWorkspaceBridge(async () => root, () => true)
    const path = 'large.apk'
    const args = { workspaceFileScopeId: 'codex:one', path }
    const offset = 8 * 1024 * 1024 * 1024
    try {
      const file = await open(join(root, path), 'wx')
      try {
        await file.write(Buffer.from('end'), 0, 3, offset)
      } finally { await file.close() }
      await expect(bridge.call('workspaceFiles/read', { args }, signal))
        .rejects.toMatchObject({ code: 'CODEX_WORKSPACE_TOO_LARGE' })
      const stat = await bridge.call('workspaceFiles/stat', { args }, signal)
      expect(stat).toMatchObject({ ok: true, value: { bytes: offset + 3, version: expect.any(String) } })
      const tail = await bridge.call('workspaceFiles/readBytes', { args: { ...args, range: { offset, length: 512 } } }, signal)
      expect(tail).toMatchObject({ ok: true, value: {
        bytes: offset + 3, offset, data: Buffer.from('end').toString('base64'), eof: true,
      } })
      await expect(bridge.call('workspaceFiles/readBytes', { args: { ...args, range: { offset: offset + 3, length: 1 } } }, signal))
        .resolves.toMatchObject({ ok: true, value: { bytes: offset + 3, offset: offset + 3, data: '', eof: true } })
    } finally {
      await bridge.closeAll()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('returns stable errors for invalid or cwd-less threads', async () => {
    const bridge = new CodexWorkspaceBridge(async thread => thread === 'missing' ? undefined : '/does/not/exist', () => true)
    await expect(bridge.call('workspaceFiles/list', { args: { workspaceFileScopeId: 'codex:missing', path: '.' } }, signal)).rejects.toMatchObject({ code: 'CODEX_WORKSPACE_UNAVAILABLE' })
    await expect(bridge.call('workspaceFiles/list', { args: { workspaceFileScopeId: 'codex:', path: '.' } }, signal)).rejects.toMatchObject({ code: 'CODEX_SESSION_INVALID' })
    for (const endpoint of ['terminal/create', 'terminal/list', 'terminal/follow', 'terminal/retain']) {
      const payload = { args: { agentId: 'codex:one', workspaceFileScopeId: 'codex:other', id: 't1', request: { id: 't1' } } }
      const result = endpoint === 'terminal/follow' || endpoint === 'terminal/retain'
        ? bridge.open(endpoint, payload, signal) : bridge.call(endpoint, payload, signal)
      await expect(result).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    }
    await bridge.closeAll()
  })

  it('answers the official terminal environment, shells and info shapes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-codex-'))
    const resolved = await realpath(root)
    const bridge = new CodexWorkspaceBridge(async () => root, () => true, state(), fakeSpawner().spawn)
    const environment = await bridge.call('terminal/environment', { args: { agentId: 'codex:one' } }, signal)
    expect(environment).toMatchObject({ ok: true, value: { cwd: resolved, maxInputBytes: expect.any(Number), maxCols: expect.any(Number), maxRows: expect.any(Number), scrollback: expect.any(Number) } })
    const shells = await bridge.call('terminal/shells', { args: { agentId: 'codex:one' } }, signal)
    expect(shells?.ok && shells.value).toEqual(expect.arrayContaining([{ path: expect.any(String), args: expect.any(Array), name: expect.any(String) }]))
    const created = await bridge.call('terminal/create', { args: { agentId: 'codex:one', request: { id: 't1', cols: 80, rows: 24 } } }, signal)
    expect(created).toMatchObject({
      ok: true,
      value: {
        id: 't1', title: expect.any(String), cwd: resolved, cols: 80, rows: 24, state: 'running', exitCode: null,
        shell: { path: expect.any(String), args: expect.any(Array), name: expect.any(String) },
      },
    })
    expect(created?.ok ? (created.value as Record<string, unknown>).controllerId : undefined).toBeUndefined()
    await bridge.closeAll(); await rm(root, { recursive: true, force: true })
  })

  it('keeps terminal contexts isolated per CodeX thread and returns void mutations', async () => {
    const one = await mkdtemp(join(tmpdir(), 'dsh-codex-one-'))
    const two = await mkdtemp(join(tmpdir(), 'dsh-codex-two-'))
    const provider = fakeSpawner()
    const bridge = new CodexWorkspaceBridge(async thread => thread === 'one' ? one : two, () => true, state(), provider.spawn)
    await bridge.call('terminal/create', { args: { agentId: 'codex:one', request: { id: 't1', cols: 80, rows: 24 } } }, signal)
    await expect(bridge.call('terminal/list', { args: { sessionId: 'codex:two' } }, signal)).resolves.toMatchObject({ ok: true, value: [] })
    await expect(bridge.call('terminal/write', { args: { agentId: 'codex:two', id: 't1', attachmentId: 'a1', data: 'x' } }, signal)).rejects.toMatchObject({ code: 'CODEX_TERMINAL_NOT_FOUND' })
    // Only a live attachment may mutate input or dimensions.
    const stream = await bridge.open('terminal/follow', { args: { agentId: 'codex:one', id: 't1', attachmentId: 'a1' } }, signal)
    await frame(stream)
    // Mutations resolve to void, and the stored title still changes.
    await expect(bridge.call('terminal/rename', { args: { agentId: 'codex:one', id: 't1', title: 'renamed' } }, signal)).resolves.toEqual({ ok: true })
    await expect(bridge.call('terminal/resize', { args: { agentId: 'codex:one', id: 't1', attachmentId: 'a1', cols: 100, rows: 30 } }, signal)).resolves.toEqual({ ok: true })
    await expect(bridge.call('terminal/write', { args: { agentId: 'codex:one', id: 't1', attachmentId: 'a1', data: 'ls\n' } }, signal)).resolves.toEqual({ ok: true })
    expect(provider.writes).toEqual(['ls\n'])
    await expect(bridge.call('terminal/list', { args: { sessionId: 'codex:one' } }, signal)).resolves.toMatchObject({ ok: true, value: [{ id: 't1', title: 'renamed', cols: 100, rows: 30 }] })
    await expect(bridge.call('terminal/close', { args: { agentId: 'codex:one', id: 't1' } }, signal)).resolves.toEqual({ ok: true })
    await expect(bridge.call('terminal/list', { args: { sessionId: 'codex:one' } }, signal)).resolves.toMatchObject({ ok: true, value: [] })
    await bridge.closeAll(); await rm(one, { recursive: true, force: true }); await rm(two, { recursive: true, force: true })
  })

  it('acknowledges retention, then replays a snapshot and ordered output to the new controller', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-codex-'))
    const provider = fakeSpawner()
    const bridge = new CodexWorkspaceBridge(async () => root, () => true, state(), provider.spawn)
    await bridge.call('terminal/create', { args: { agentId: 'codex:one', request: { id: 't1', cols: 80, rows: 24 } } }, signal)

    const retention = await bridge.open('terminal/retain', { args: { sessionId: 'codex:one', id: 't1' } }, signal)
    await expect(frame(retention)).resolves.toEqual({ type: 'retained' })

    const first = await bridge.open('terminal/follow', { args: { agentId: 'codex:one', id: 't1', attachmentId: 'a1' } }, signal)
    const snapshot = await frame(first)
    expect(snapshot).toMatchObject({ type: 'snapshot', sequence: 0, screen: '', info: { id: 't1', controllerId: 'a1', state: 'running' } })

    provider.emit('one')
    await expect(frame(first)).resolves.toEqual({ type: 'output', sequence: 1, data: 'one' })
    provider.emit('two')
    await expect(frame(first)).resolves.toEqual({ type: 'output', sequence: 2, data: 'two' })

    // A second attachment takes input ownership and recovers from the journal.
    const second = await bridge.open('terminal/follow', { args: { agentId: 'codex:one', id: 't1', attachmentId: 'a2' } }, signal)
    await expect(frame(second)).resolves.toMatchObject({ type: 'snapshot', sequence: 2, screen: expect.stringContaining('onetwo'), info: { controllerId: 'a2' } })
    await expect(frame(first)).resolves.toMatchObject({ type: 'state', info: { controllerId: 'a2' } })

    await bridge.closeAll(); await rm(root, { recursive: true, force: true })
  })

  it('reports the exit state once the process ends', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-codex-'))
    const provider = fakeSpawner()
    const bridge = new CodexWorkspaceBridge(async () => root, () => true, state(), provider.spawn)
    await bridge.call('terminal/create', { args: { agentId: 'codex:one', request: { id: 't1', cols: 80, rows: 24 } } }, signal)
    const stream = await bridge.open('terminal/follow', { args: { agentId: 'codex:one', id: 't1', attachmentId: 'a1' } }, signal)
    await frame(stream)
    provider.latest()?.end()
    await expect(frame(stream)).resolves.toMatchObject({ type: 'state', info: { state: 'exited', exitCode: 0 } })
    await bridge.closeAll(); await rm(root, { recursive: true, force: true })
  })

  it('drives a Host subprocess terminal through the PTY adapter', async () => {
    vi.stubEnv('GIT_CONFIG_COUNT', undefined)
    const root = await mkdtemp(join(tmpdir(), 'dsh-codex-pty-'))
    const spawns: Record<string, unknown>[] = []
    const writes: string[] = []
    const resizes: number[][] = []
    const output = new PassThrough()
    let settle: (value: { exitCode: number | null }) => void = () => undefined
    const done = new Promise<{ exitCode: number | null }>(resolve => { settle = resolve })
    const handle = {
      output,
      write: async (data: string) => { writes.push(data) },
      resize: async (cols: number, rows: number) => { resizes.push([cols, rows]) },
      terminate: async () => { output.end(); settle({ exitCode: 0 }) },
      done,
    }
    const bridge = new CodexWorkspaceBridge(async () => root, () => true, state(),
      subprocessTerminalSpawner({
        terminalEnvironment: async () => ({ platform: 'posix', defaultShell: '/bin/bash' }),
        resolveExecutable: async file => { if (file !== '/bin/bash' && file !== 'bash') throw Object.assign(new Error(), { name: 'SubprocessExecutableNotFoundError' }); return '/bin/bash' },
        spawnTerminal: async spec => { spawns.push(spec); return handle },
      }))

    const allocation = new AbortController()
    await expect(bridge.call('terminal/create', { args: { agentId: 'codex:one', request: { id: 't1', cols: 90, rows: 30 } } }, allocation.signal))
      .resolves.toMatchObject({ ok: true, value: { id: 't1', cols: 90, rows: 30 } })
    expect(spawns).toEqual([{
      argv: ['/bin/bash', '-i'],
      cwd: await realpath(root),
      cols: 90,
      rows: 30,
      terminalType: 'xterm-256color',
      env: { DSH_SESSION_ID: 'codex:one' },
      shellActivity: true, graceMs: 1000, signal: expect.any(AbortSignal),
    }])
    allocation.abort()
    expect((spawns[0]!.signal as AbortSignal).aborted).toBe(false)

    const stream = await bridge.open('terminal/follow', { args: { agentId: 'codex:one', id: 't1', attachmentId: 'a1' } }, signal)
    await expect(frame(stream)).resolves.toMatchObject({ type: 'snapshot', sequence: 0, info: { controllerId: 'a1' } })
    output.write('ready\n')
    await expect(frame(stream)).resolves.toEqual({ type: 'output', sequence: 1, data: 'ready\n' })

    await bridge.call('terminal/write', { args: { agentId: 'codex:one', id: 't1', attachmentId: 'a1', data: 'ls\n' } }, signal)
    await bridge.call('terminal/resize', { args: { agentId: 'codex:one', id: 't1', attachmentId: 'a1', cols: 100, rows: 40 } }, signal)
    expect(writes).toEqual(['ls\n'])
    expect(resizes).toEqual([[100, 40]])
    await expect(frame(stream)).resolves.toMatchObject({ type: 'state', info: { cols: 100, rows: 40 } })
    await bridge.call('terminal/close', { args: { agentId: 'codex:one', id: 't1' } }, signal)
    await expect(frame(stream)).resolves.toMatchObject({ type: 'state', info: { state: 'exited' } })
    await bridge.closeAll(); await rm(root, { recursive: true, force: true })
  })
})

function fakeDirent(name: string, kind: 'dir' | 'file' | 'symlink' | 'unknown' | 'other'): WorkspaceDirentLike {
  return {
    name,
    isDirectory: () => kind === 'dir',
    isSymbolicLink: () => kind === 'symlink',
  }
}

function fakeStats(kind: 'dir' | 'file' | 'symlink' | 'other', size = 0): WorkspaceStatsLike {
  return {
    isSymbolicLink: () => kind === 'symlink',
    isDirectory: () => kind === 'dir',
    isFile: () => kind === 'file',
    size,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createScopedBridge(
  domain: 'CODEX' | 'ACP',
  root: string,
  listOptions?: ListWorkspaceDirectoryOptions,
): WorkspaceBridge {
  const prefix = domain === 'CODEX' ? 'codex:' : 'acp:'
  return new WorkspaceBridge(
    async () => root,
    () => true,
    new WorkspaceBridgeState(),
    undefined,
    {
      domain,
      owns: value => typeof value === 'string' && value.startsWith(prefix),
      parse: value => typeof value === 'string' && value.startsWith(prefix) && value.length > prefix.length
        ? { sessionId: value, nativeId: value.slice(prefix.length) } : undefined,
    },
    listOptions,
  )
}

describe('workspaceFiles/list Dirent fast-path, bounded lstat, error priority, and abort semantics', () => {
  it('skips lstat for directories on all platforms and POSIX symlinks, while deferring DT_UNKNOWN and win32 reparse points to lstat', async () => {
    const entries: WorkspaceDirentLike[] = [
      fakeDirent('dir-a', 'dir'),
      fakeDirent('link-or-reparse', 'symlink'),
      fakeDirent('file-a.txt', 'file'),
      fakeDirent('unknown-dir', 'unknown'),
      fakeDirent('unknown-file.bin', 'unknown'),
      fakeDirent('unknown-link', 'unknown'),
      fakeDirent('unknown-fifo', 'unknown'),
      fakeDirent('other-node', 'other'),
      fakeDirent('dir-b', 'dir'),
    ]

    const posixStatCalls: string[] = []
    const posixResult = await listWorkspaceDirectory('/workspace', signal, {
      platform: 'linux',
      readDir: async () => entries,
      statEntry: async entryPath => {
        const name = entryPath.slice('/workspace'.length + 1)
        posixStatCalls.push(name)
        const map: Record<string, WorkspaceStatsLike> = {
          'file-a.txt': fakeStats('file', 42),
          'unknown-dir': fakeStats('dir'),
          'unknown-file.bin': fakeStats('file', 128),
          'unknown-link': fakeStats('symlink'),
          'unknown-fifo': fakeStats('other'),
          'other-node': fakeStats('other'),
        }
        const info = map[name]
        if (!info) throw new Error(`unexpected lstat on linux for ${name}`)
        return info
      },
    })

    // On POSIX, dir-a, dir-b, and link-or-reparse all skip lstat.
    expect(posixStatCalls).toEqual([
      'file-a.txt',
      'unknown-dir',
      'unknown-file.bin',
      'unknown-link',
      'unknown-fifo',
      'other-node',
    ])
    expect(posixResult).toEqual({
      truncated: false,
      entries: [
        { name: 'dir-a', type: 'directory' },
        { name: 'file-a.txt', type: 'file', size: 42 },
        { name: 'unknown-dir', type: 'directory' },
        { name: 'unknown-file.bin', type: 'file', size: 128 },
        { name: 'unknown-fifo', type: 'other' },
        { name: 'other-node', type: 'other' },
        { name: 'dir-b', type: 'directory' },
      ],
    })

    // On win32, directories still skip lstat, while Dirent.isSymbolicLink()
    // entries defer to lstat so OneDrive/ProjFS non-symlink reparse points are
    // preserved and true symlinks/junctions are filtered out.
    const winEntries: WorkspaceDirentLike[] = [
      fakeDirent('dir-win', 'dir'),
      fakeDirent('onedrive-doc.docx', 'symlink'),
      fakeDirent('projfs-dir', 'symlink'),
      fakeDirent('real-junction', 'symlink'),
      fakeDirent('plain.txt', 'file'),
    ]
    const winStatCalls: string[] = []
    const winResult = await listWorkspaceDirectory('/workspace', signal, {
      platform: 'win32',
      readDir: async () => winEntries,
      statEntry: async entryPath => {
        const name = entryPath.slice('/workspace'.length + 1)
        winStatCalls.push(name)
        const map: Record<string, WorkspaceStatsLike> = {
          'onedrive-doc.docx': fakeStats('file', 4096),
          'projfs-dir': fakeStats('dir'),
          'real-junction': fakeStats('symlink'),
          'plain.txt': fakeStats('file', 7),
        }
        const info = map[name]
        if (!info) throw new Error(`unexpected lstat on win32 for ${name}`)
        return info
      },
    })

    expect(winStatCalls).toEqual(['onedrive-doc.docx', 'projfs-dir', 'real-junction', 'plain.txt'])
    expect(winResult).toEqual({
      truncated: false,
      entries: [
        { name: 'dir-win', type: 'directory' },
        { name: 'onedrive-doc.docx', type: 'file', size: 4096 },
        { name: 'projfs-dir', type: 'directory' },
        { name: 'plain.txt', type: 'file', size: 7 },
      ],
    })
  })

  it('bounds concurrent lstat calls and preserves readdir order when lstat settles out of order', async () => {
    const fileCount = LIST_LSTAT_CONCURRENCY + 6
    const entries: WorkspaceDirentLike[] = [fakeDirent('first-dir', 'dir')]
    for (let i = 0; i < fileCount; i++) {
      entries.push(fakeDirent(`file-${i}.txt`, 'file'))
    }
    entries.push(fakeDirent('last-dir', 'dir'))

    let inFlight = 0
    let peakInFlight = 0
    const gates = new Map<string, ReturnType<typeof deferred<WorkspaceStatsLike>>>()

    const listing = listWorkspaceDirectory('/workspace', signal, {
      platform: 'linux',
      readDir: async () => entries,
      statEntry: async entryPath => {
        const name = entryPath.slice('/workspace'.length + 1)
        inFlight += 1
        if (inFlight > peakInFlight) peakInFlight = inFlight
        const gate = deferred<WorkspaceStatsLike>()
        gates.set(name, gate)
        try {
          return await gate.promise
        } finally {
          inFlight -= 1
        }
      },
    })

    await vi.waitFor(() => {
      expect(gates.size).toBe(LIST_LSTAT_CONCURRENCY)
    })
    expect(peakInFlight).toBe(LIST_LSTAT_CONCURRENCY)

    // Settle in reverse order of arrival to verify output still matches readdir order.
    const resolved = new Set<string>()
    while (resolved.size < fileCount) {
      const pendingNames = [...gates.keys()].filter(name => !resolved.has(name)).reverse()
      for (const name of pendingNames) {
        resolved.add(name)
        const num = Number(name.slice('file-'.length, -'.txt'.length))
        gates.get(name)!.resolve(fakeStats('file', num * 10))
      }
      await Promise.resolve()
    }

    const result = await listing
    expect(peakInFlight).toBe(LIST_LSTAT_CONCURRENCY)
    expect(result.truncated).toBe(false)
    expect(result.entries).toEqual([
      { name: 'first-dir', type: 'directory' },
      ...Array.from({ length: fileCount }, (_, i) => ({ name: `file-${i}.txt`, type: 'file' as const, size: i * 10 })),
      { name: 'last-dir', type: 'directory' },
    ])
  })

  it('selects errors deterministically by readdir index and maps RPC details.reason regardless of completion order', async () => {
    const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    const eacces = Object.assign(new Error('EACCES'), { code: 'EACCES' })

    // Reverse completion: index 1 (EACCES) fails before index 0 (ENOENT); index 2 hangs.
    // Must still reject with index 0's ENOENT without waiting for index 2 or dispatching index 3.
    const gate0 = deferred<WorkspaceStatsLike>()
    const gate1 = deferred<WorkspaceStatsLike>()
    const gate2 = deferred<WorkspaceStatsLike>()
    const started: string[] = []

    const listPromise = listWorkspaceDirectory('/workspace', signal, {
      platform: 'linux',
      concurrency: 3,
      readDir: async () => [
        fakeDirent('a.txt', 'file'),
        fakeDirent('b.txt', 'file'),
        fakeDirent('c.txt', 'file'),
        fakeDirent('d.txt', 'file'),
      ],
      statEntry: async entryPath => {
        const name = entryPath.slice('/workspace'.length + 1)
        started.push(name)
        if (name === 'a.txt') return gate0.promise
        if (name === 'b.txt') return gate1.promise
        if (name === 'c.txt') return gate2.promise
        throw new Error(`should not dispatch ${name}`)
      },
    })

    await vi.waitFor(() => expect(started).toEqual(['a.txt', 'b.txt', 'c.txt']))
    gate1.reject(eacces)
    await Promise.resolve()
    expect(started).toEqual(['a.txt', 'b.txt', 'c.txt'])

    gate0.reject(enoent)
    await expect(listPromise).rejects.toBe(enoent)
    // Late settle of hanging index 2 must not trigger unhandled rejection.
    gate2.reject(new Error('late-error'))
    await Promise.resolve()

    // Bridge-level RPC details.reason determinism across both CODEX and ACP scopes.
    const root = await mkdtemp(join(tmpdir(), 'dsh-err-priority-'))
    try {
      for (const [domain, scopeId] of [['CODEX', 'codex:one'], ['ACP', 'acp:one']] as const) {
        // Case 1: index 0 ENOENT (slow) vs index 1 EACCES (fast) -> reason: 'not-found'
        const a1 = deferred<WorkspaceStatsLike>()
        const b1 = deferred<WorkspaceStatsLike>()
        const started1: string[] = []
        const bridge1 = createScopedBridge(domain, root, {
          platform: 'linux',
          concurrency: 2,
          readDir: async () => [fakeDirent('first.txt', 'file'), fakeDirent('second.txt', 'file')],
          statEntry: async entryPath => {
            const name = basename(entryPath)
            started1.push(name)
            return name === 'first.txt' ? a1.promise : b1.promise
          },
        })
        const call1 = bridge1.call('workspaceFiles/list', { args: { workspaceFileScopeId: scopeId, path: '.' } }, signal)
        await vi.waitFor(() => expect(started1).toHaveLength(2))
        b1.reject(eacces)
        a1.reject(enoent)
        await expect(call1).rejects.toMatchObject({ code: `${domain}_WORKSPACE_UNAVAILABLE`, details: { reason: 'not-found' } })
        await bridge1.closeAll()

        // Case 2: index 0 EACCES (slow) vs index 1 ENOENT (fast) -> reason: 'io'
        const a2 = deferred<WorkspaceStatsLike>()
        const b2 = deferred<WorkspaceStatsLike>()
        const started2: string[] = []
        const bridge2 = createScopedBridge(domain, root, {
          platform: 'linux',
          concurrency: 2,
          readDir: async () => [fakeDirent('first.txt', 'file'), fakeDirent('second.txt', 'file')],
          statEntry: async entryPath => {
            const name = basename(entryPath)
            started2.push(name)
            return name === 'first.txt' ? a2.promise : b2.promise
          },
        })
        const call2 = bridge2.call('workspaceFiles/list', { args: { workspaceFileScopeId: scopeId, path: '.' } }, signal)
        await vi.waitFor(() => expect(started2).toHaveLength(2))
        b2.reject(enoent)
        a2.reject(eacces)
        await expect(call2).rejects.toMatchObject({ code: `${domain}_WORKSPACE_UNAVAILABLE`, details: { reason: 'io' } })
        await bridge2.closeAll()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('aborts promptly during readDir and lstat, propagates raw signal.reason through fileCall, cleans up listeners, and avoids unhandled rejections', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    const root = await mkdtemp(join(tmpdir(), 'dsh-abort-'))
    try {
      // 1. Abort while readDir is pending (direct helper + listener cleanup + late reject).
      const ac1 = new AbortController()
      const removeSpy1 = vi.spyOn(ac1.signal, 'removeEventListener')
      const readDirGate = deferred<WorkspaceDirentLike[]>()
      const readDirStarted = deferred<void>()
      const statSpy = vi.fn(async () => fakeStats('file', 1))
      const customReason1 = new Error('abort-during-readdir')

      const p1 = listWorkspaceDirectory('/workspace', ac1.signal, {
        platform: 'linux',
        readDir: async () => {
          readDirStarted.resolve()
          return readDirGate.promise
        },
        statEntry: statSpy,
      })
      await readDirStarted.promise
      ac1.abort(customReason1)
      await expect(p1).rejects.toBe(customReason1)
      expect(removeSpy1).toHaveBeenCalledWith('abort', expect.any(Function))
      expect(statSpy).not.toHaveBeenCalled()
      readDirGate.reject(new Error('late-readdir-failure'))
      await new Promise(resolve => setImmediate(resolve))
      expect(unhandled).toEqual([])

      // 2. Abort while lstat is pending (direct helper + listener cleanup + late reject + no further dispatch).
      const ac2 = new AbortController()
      const removeSpy2 = vi.spyOn(ac2.signal, 'removeEventListener')
      const statGate = deferred<WorkspaceStatsLike>()
      const statStarted = deferred<void>()
      const dispatched: string[] = []
      const customReason2 = new Error('abort-during-lstat')

      const p2 = listWorkspaceDirectory('/workspace', ac2.signal, {
        platform: 'linux',
        concurrency: 1,
        readDir: async () => [fakeDirent('a.txt', 'file'), fakeDirent('b.txt', 'file')],
        statEntry: async entryPath => {
          dispatched.push(entryPath)
          statStarted.resolve()
          return statGate.promise
        },
      })
      await statStarted.promise
      ac2.abort(customReason2)
      await expect(p2).rejects.toBe(customReason2)
      expect(removeSpy2).toHaveBeenCalledWith('abort', expect.any(Function))
      statGate.reject(new Error('late-lstat-failure'))
      await new Promise(resolve => setImmediate(resolve))
      expect(dispatched).toHaveLength(1)
      expect(unhandled).toEqual([])

      // 3. Mid-flight abort inside WorkspaceBridge.fileCall try/catch (must NOT be wrapped as WORKSPACE_UNAVAILABLE).
      for (const [domain, scopeId] of [['CODEX', 'codex:one'], ['ACP', 'acp:one']] as const) {
        const ac3 = new AbortController()
        const midGate = deferred<WorkspaceDirentLike[]>()
        const midStarted = deferred<void>()
        const midReason = new Error(`mid-flight-${domain}`)
        const bridge = createScopedBridge(domain, root, {
          readDir: async () => {
            midStarted.resolve()
            return midGate.promise
          },
        })
        const call = bridge.call('workspaceFiles/list', { args: { workspaceFileScopeId: scopeId, path: '.' } }, ac3.signal)
        await midStarted.promise
        ac3.abort(midReason)
        await expect(call).rejects.toBe(midReason)
        midGate.reject(new Error('late-bridge-readdir-error'))
        await new Promise(resolve => setImmediate(resolve))
        await bridge.closeAll()
      }
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
      await rm(root, { recursive: true, force: true })
    }
  })

  it('maps readdir ENOTDIR to WORKSPACE_UNAVAILABLE { reason: "io" } unconditionally across platforms', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-enotdir-'))
    const regularFile = join(root, 'not-a-dir.txt')
    await writeFile(regularFile, 'hello')
    const resolvedFile = await realpath(regularFile)
    try {
      for (const [domain, scopeId] of [['CODEX', 'codex:one'], ['ACP', 'acp:one']] as const) {
        const bridge = createScopedBridge(domain, root)
        vi.spyOn(bridge as unknown as { safePath: () => Promise<string> }, 'safePath').mockResolvedValue(resolvedFile)
        await expect(bridge.call('workspaceFiles/list', { args: { workspaceFileScopeId: scopeId, path: '.' } }, signal))
          .rejects.toMatchObject({ code: `${domain}_WORKSPACE_UNAVAILABLE`, details: { reason: 'io' } })
        await bridge.closeAll()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('lists real-FS mixed entries (filtering directory symlinks/junctions) and enforces 500/505 truncation boundaries', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-realfs-'))
    const external = await mkdtemp(join(tmpdir(), 'dsh-realfs-ext-'))
    try {
      // Mixed entries: subdir, file, and directory symlink/junction.
      const mixedDir = join(root, 'mixed')
      await mkdir(mixedDir)
      await mkdir(join(mixedDir, 'sub'))
      await writeFile(join(mixedDir, 'note.txt'), 'abcde')
      await symlink(external, join(mixedDir, 'ext-link'), process.platform === 'win32' ? 'junction' : 'dir')

      const bridge = new CodexWorkspaceBridge(async () => root, () => true)
      const mixedRes = await bridge.call('workspaceFiles/list', { args: { workspaceFileScopeId: 'codex:one', path: 'mixed' } }, signal)
      expect(mixedRes?.ok).toBe(true)
      const mixedVal = (mixedRes as { ok: true; value: { entries: Array<{ name: string; type: string; size?: number }>; truncated: boolean } }).value
      expect(mixedVal.truncated).toBe(false)
      expect(mixedVal.entries).toHaveLength(2)
      expect(mixedVal.entries).toEqual(expect.arrayContaining([
        { name: 'sub', type: 'directory' },
        { name: 'note.txt', type: 'file', size: 5 },
      ]))

      // Exact 500 boundary -> truncated: false.
      const dir500 = join(root, 'exact-500')
      await mkdir(dir500)
      await Promise.all(Array.from({ length: MAX_LIST_ENTRIES }, (_, i) =>
        writeFile(join(dir500, `f-${String(i).padStart(3, '0')}.txt`), 'x'),
      ))
      const res500 = await bridge.call('workspaceFiles/list', { args: { workspaceFileScopeId: 'codex:one', path: 'exact-500' } }, signal)
      expect(res500).toMatchObject({ ok: true, value: { truncated: false } })
      expect((res500 as { ok: true; value: { entries: unknown[] } }).value.entries).toHaveLength(MAX_LIST_ENTRIES)

      // 505 entries including a filtered symlink -> truncated: true and symlink omitted.
      const dir505 = join(root, 'over-505')
      await mkdir(dir505)
      await symlink(external, join(dir505, '000-link'), process.platform === 'win32' ? 'junction' : 'dir')
      await Promise.all(Array.from({ length: MAX_LIST_ENTRIES + 4 }, (_, i) =>
        writeFile(join(dir505, `f-${String(i).padStart(3, '0')}.txt`), 'x'),
      ))
      const res505 = await bridge.call('workspaceFiles/list', { args: { workspaceFileScopeId: 'codex:one', path: 'over-505' } }, signal)
      expect(res505).toMatchObject({ ok: true, value: { truncated: true } })
      const entries505 = (res505 as { ok: true; value: { entries: Array<{ name: string }> } }).value.entries
      expect(entries505.length).toBeLessThanOrEqual(MAX_LIST_ENTRIES)
      expect(entries505.some(entry => entry.name === '000-link')).toBe(false)

      // Deterministic check: when raw entry 0 is a symlink in a 505-entry dir,
      // the 500-entry raw cap still applies -> 499 returned entries and truncated: true.
      const det505 = await listWorkspaceDirectory('/workspace', signal, {
        platform: 'linux',
        readDir: async () => [
          fakeDirent('leading-link', 'symlink'),
          ...Array.from({ length: MAX_LIST_ENTRIES + 4 }, (_, i) => fakeDirent(`d-${i}`, 'dir')),
        ],
        statEntry: async () => { throw new Error('should not stat dirs or POSIX symlinks') },
      })
      expect(det505.truncated).toBe(true)
      expect(det505.entries).toHaveLength(MAX_LIST_ENTRIES - 1)
      expect(det505.entries[0]).toEqual({ name: 'd-0', type: 'directory' })

      await bridge.closeAll()
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(external, { recursive: true, force: true })
    }
  })
})

describe('CodeX WorkspaceBridge external read path guard', () => {
  it('blocks protected DSH_HOME, ~/.dsh, symlinked, and system paths while allowing ordinary external, workspace, and /tmp reads', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-codex-guard-root-'))
    const fixture = await createWorkspaceFixture('dsh-codex-guard-')
    const dshHome = join(fixture, 'dsh-home')
    const dshCanary = join(dshHome, 'canary.txt')
    const dshMissing = join(dshHome, 'missing-key.pem')
    const dshLink = join(fixture, 'dsh-link')
    const ordinaryDir = join(fixture, 'ordinary')
    const ordinaryFile = join(ordinaryDir, 'notes.txt')
    const workspaceFile = join(root, 'inside.txt')
    const storage = join(root, 'private-storage')
    await mkdir(storage)
    await writeFile(join(storage, 'fixture.txt'), 'private fixture')
    // macOS os.tmpdir() can be a different directory under a symlinked /var.
    const tmpBase = process.platform === 'win32' ? undefined : await mkdtemp('/tmp/dsh-codex-guard-')
    const tmpFile = join(tmpBase ?? root, 'tmp.txt')
    const dotDshMissing = join(homedir(), '.dsh', `codex-guard-nonexistent-${process.pid}.key`)
    const systemPath = process.platform === 'win32'
      ? 'C:\\Windows\\System32\\drivers\\etc\\hosts'
      : '/etc/hosts'

    await mkdir(dshHome, { recursive: true })
    await mkdir(ordinaryDir, { recursive: true })
    await writeFile(dshCanary, 'dsh-secret-canary')
    await writeFile(ordinaryFile, 'ordinary-external-text')
    await writeFile(workspaceFile, 'in-workspace-text')
    if (process.platform !== 'win32') {
      await writeFile(tmpFile, 'tmp-external-text')
    }
    await symlink(dshHome, dshLink, process.platform === 'win32' ? 'junction' : 'dir')

    vi.stubEnv('DSH_HOME', dshHome)
    vi.stubEnv('DSH_REMOTE_STORAGE_HOME', storage)
    const bridge = new CodexWorkspaceBridge(async () => root, () => true, undefined, undefined, thread => thread === 'thread-1')
    const endpoints = ['workspaceFiles/stat', 'workspaceFiles/read', 'workspaceFiles/readBytes', 'workspaceFiles/readAll'] as const
    const makePayload = (endpoint: typeof endpoints[number], path: string) => ({
      args: {
        workspaceFileScopeId: 'codex:thread-1',
        path,
        ...(endpoint === 'workspaceFiles/read' ? { range: { offset: 1, limit: 10 } } : {}),
        ...(endpoint === 'workspaceFiles/readBytes' ? { range: { offset: 0, length: 64 } } : {}),
      },
    })

    try {
      await runScenarios([
        ...([
          { label: 'nested Remote storage', path: 'private-storage/fixture.txt', reason: 'dsh-home' },
          { label: 'DSH_HOME canary file', path: dshCanary, reason: 'dsh-home' },
          { label: 'DSH_HOME missing file', path: dshMissing, reason: 'dsh-home' },
          { label: 'symlink/junction to DSH_HOME', path: join(dshLink, 'canary.txt'), reason: 'dsh-home' },
          { label: '~/.dsh protected path', path: dotDshMissing, reason: 'dsh-home' },
          { label: 'disallowed system path', path: systemPath, reason: 'system' },
          { label: 'private configuration', path: join(fixture, '.ssh', 'config'), reason: 'protected-path' },
          { label: 'credential outside hidden folders', path: join(fixture, 'id_ed25519'), reason: 'protected-path' },
          { label: 'environment variables', path: join(fixture, '.env.local'), reason: 'protected-path' },
          { label: 'private key', path: join(fixture, 'private.pem'), reason: 'protected-path' },
          { label: 'desktop data', path: join(fixture, 'Library', 'data'), reason: 'protected-path' },
          { label: 'outside user files', path: join(homedir(), '..', 'other-user', 'data.txt'), reason: 'outside-root' },
        ] as const).flatMap(({ label, path, reason }) =>
          endpoints.map(endpoint => ({
            name: `rejects ${endpoint} for ${label}`,
            run: async () => {
              await expect(bridge.call(endpoint, makePayload(endpoint, path), signal)).rejects.toMatchObject({
                code: 'CODEX_WORKSPACE_PATH_DENIED',
                details: { reason },
              })
            },
          })),
        ),
        ...endpoints.map(endpoint => ({
          name: `allows ${endpoint} for ordinary external file`,
          run: async () => {
            const res = await bridge.call(endpoint, makePayload(endpoint, ordinaryFile), signal)
            expect(res).toMatchObject({ ok: true })
          },
        })),
        ...endpoints.map(endpoint => ({
          name: `allows ${endpoint} for in-workspace file`,
          run: async () => {
            const res = await bridge.call(endpoint, makePayload(endpoint, 'inside.txt'), signal)
            expect(res).toMatchObject({ ok: true })
          },
        })),
        ...(process.platform !== 'win32'
          ? endpoints.map(endpoint => ({
              name: `allows ${endpoint} for /tmp file via tmpFileRoot`,
              run: async () => {
                const res = await bridge.call(endpoint, makePayload(endpoint, tmpFile), signal)
                expect(res).toMatchObject({ ok: true })
              },
            }))
          : []),
      ])

      // Verify post-canonicalization guard catches a target inside DSH_HOME even if safePath resolves there from an ordinary lexical path.
      const canonicalCanary = await realpath(dshCanary)
      vi.spyOn(bridge as unknown as { safePath: () => Promise<string> }, 'safePath').mockResolvedValueOnce(canonicalCanary)
      await expect(bridge.call('workspaceFiles/read', makePayload('workspaceFiles/read', ordinaryFile), signal)).rejects.toMatchObject({
        code: 'CODEX_WORKSPACE_PATH_DENIED',
        details: { reason: 'dsh-home' },
      })
    } finally {
      vi.unstubAllEnvs()
      await bridge.closeAll()
      await rm(root, { recursive: true, force: true })
      if (tmpBase) await rm(tmpBase, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')('blocks DSH_HOME under /tmp via tmpFileRoot regardless of canReadOutside while allowing ordinary /tmp files', async () => {
    const root = await createWorkspaceFixture('.dsh-codex-tmp-root-')
    const tmpBase = await mkdtemp(join('/tmp', 'dsh-codex-tmp-guard-'))
    const dshHome = join(tmpBase, 'dsh-home')
    const dshCanary = join(dshHome, 'identity.json')
    const dshMissing = join(dshHome, 'missing-key.pem')
    const ordinaryTmpFile = join(tmpBase, 'ordinary.txt')

    await mkdir(dshHome, { recursive: true })
    await writeFile(dshCanary, '{"privateKey":"secret"}')
    await writeFile(ordinaryTmpFile, 'ordinary-tmp-preview')

    vi.stubEnv('DSH_HOME', dshHome)
    let allowOutside = false
    const bridge = new CodexWorkspaceBridge(async () => root, () => true, undefined, undefined, () => allowOutside)
    const endpoints = ['workspaceFiles/stat', 'workspaceFiles/read', 'workspaceFiles/readBytes', 'workspaceFiles/readAll'] as const
    const makePayload = (endpoint: typeof endpoints[number], path: string) => ({
      args: {
        workspaceFileScopeId: 'codex:thread-1',
        path,
        ...(endpoint === 'workspaceFiles/read' ? { range: { offset: 1, limit: 10 } } : {}),
        ...(endpoint === 'workspaceFiles/readBytes' ? { range: { offset: 0, length: 64 } } : {}),
      },
    })

    try {
      await runScenarios(
        ([false, true] as const).flatMap(canReadOutside => [
          ...([
            { label: 'existing file in /tmp DSH_HOME', path: dshCanary },
            { label: 'missing file in /tmp DSH_HOME', path: dshMissing },
          ] as const).flatMap(({ label, path }) =>
            endpoints.map(endpoint => ({
              name: `canReadOutside=${String(canReadOutside)} rejects ${endpoint} for ${label}`,
              run: async () => {
                allowOutside = canReadOutside
                await expect(bridge.call(endpoint, makePayload(endpoint, path), signal)).rejects.toMatchObject({
                  code: 'CODEX_WORKSPACE_PATH_DENIED',
                  details: { reason: 'dsh-home' },
                })
              },
            })),
          ),
          ...endpoints.map(endpoint => ({
            name: `canReadOutside=${String(canReadOutside)} allows ${endpoint} for ordinary /tmp file`,
            run: async () => {
              allowOutside = canReadOutside
              const res = await bridge.call(endpoint, makePayload(endpoint, ordinaryTmpFile), signal)
              expect(res).toMatchObject({ ok: true })
            },
          })),
        ]),
      )
    } finally {
      vi.unstubAllEnvs()
      await bridge.closeAll()
      await rm(tmpBase, { recursive: true, force: true })
    }
  })
})
