import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { DetachedApprovalBudget } from '../src/detached-approval-budget.js'
import { SafeLogger } from '../src/logging.js'
import { RpcError } from '../src/safe-error.js'
import { CODEX_THREAD_UNMATERIALIZED, type CodexAppServerLike } from '../src/codex/app-server.js'
import { CodexApprovalTurnCoordinator } from '../src/codex/approval-turn-coordinator.js'
import { CodexRemoteDomain } from '../src/codex/domain.js'
import { CodexFrameBuffer } from '../src/codex/frame-buffer.js'
import { CodexHistoryReader } from '../src/codex/history-reader.js'
import type { AllowedCodexAppMethod } from '../src/codex/method-policy.js'
import type { CodexPeerBridge } from '../src/codex/peer-bridge.js'
import { dispatchCodexRpcCall, type CodexRpcContext } from '../src/codex/rpc-handlers.js'
import { CodexThreadLifecycle } from '../src/codex/thread-lifecycle.js'
import {
  CodexWorkspaceAuthorityService,
  containsCodexPath,
  filterProjectListByWorkspaceGuard,
  filterThreadListByWorkspaceAuthority,
} from '../src/codex/workspace-authority.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createLogger(): SafeLogger {
  return new SafeLogger({
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  })
}

afterEach(() => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('CodexWorkspaceAuthorityService', () => {
  it('keeps catalogued home chats read-only even during concurrent resume checks', async () => {
    const root = makeTempDir('codex-workspace-')
    const chat = { id: 'legacy', cwd: homedir(), name: 'Example' }
    const service = new CodexWorkspaceAuthorityService(async method => {
      if (method === 'project/list') return { data: [{ id: 'p', name: 'Project', roots: [{ path: root }] }] }
      if (method === 'thread/list') return { data: [chat] }
      if (method === 'thread/read') return { thread: chat }
      throw new Error('unexpected request')
    }, true)
    const authority = await service.readWorkspaceAuthority()
    const result = await filterThreadListByWorkspaceAuthority({ data: [chat] }, authority, true)
    expect(result).toEqual({ data: [{ id: 'legacy', name: 'Example', historyOnly: true }] })
    await Promise.all([
      expect(service.readHistoryThread(chat.id)).resolves.toMatchObject({ thread: chat }),
      expect(service.readKnownThread(chat.id)).rejects.toMatchObject({ code: 'CODEX_THREAD_NOT_ALLOWED' }),
    ])
    await expect(service.assertResultThreadAllowed({ thread: chat })).rejects.toMatchObject({ code: 'CODEX_THREAD_NOT_ALLOWED' })
  })

  it('opts into exact catalogued projectless chats without granting roots or accepting stale IDs', async () => {
    const root = makeTempDir('codex-workspace-')
    const scratch = makeTempDir('codex-scratch-')
    const chat = { id: 'chat', cwd: scratch }
    const other = { id: 'other', cwd: scratch, projectId: 'not-visible' }
    let data = [chat, other, { id: 'relative', cwd: 'relative' }, { id: 'protected', cwd: sep }]
    const upstream = async (method: string) => {
      if (method === 'project/list') return { data: [{ id: 'p', name: 'Project', roots: [{ path: root }] }] }
      if (method === 'thread/list') return { data }
      if (method === 'thread/read') return { thread: chat }
      throw new Error('unexpected request')
    }
    const files = new CodexWorkspaceAuthorityService(upstream)
    const chats = new CodexWorkspaceAuthorityService(upstream, true)
    const authority = await chats.readWorkspaceAuthority(data)
    expect(authority.roots).toEqual([root])
    expect(await filterThreadListByWorkspaceAuthority({ data }, authority)).toMatchObject({ data: [] })
    expect(await filterThreadListByWorkspaceAuthority({ data }, authority, true)).toMatchObject({ data: [chat] })
    await expect(files.readKnownThread(chat.id)).rejects.toMatchObject({ code: 'CODEX_THREAD_NOT_ALLOWED' })
    await expect(chats.readKnownThread(chat.id)).resolves.toMatchObject({ thread: chat })
    await expect(chats.assertResultThreadAllowed({ thread: chat })).resolves.toBeUndefined()
    await expect(chats.requireCodexWorkspacePath(scratch)).rejects.toMatchObject({ code: 'CODEX_PATH_NOT_ALLOWED' })
    data = [{ ...chat, cwd: root }]
    await expect(chats.readKnownThread(chat.id)).rejects.toMatchObject({ code: 'CODEX_THREAD_NOT_ALLOWED' })
    data = []
    await expect(chats.assertResultThreadAllowed({ thread: chat })).rejects.toMatchObject({ code: 'CODEX_THREAD_NOT_ALLOWED' })
  })

  it('enforces fail-closed lexical and canonical path checks and excludes symlink escapes in directory listing', async () => {
    const root = makeTempDir('codex-auth-root-')
    const outside = makeTempDir('codex-auth-outside-')
    const validSubdir = join(root, 'packages')
    const filePath = join(root, 'README.md')
    const escapeLink = join(root, 'escape-link')
    mkdirSync(validSubdir)
    writeFileSync(filePath, 'hello')
    symlinkSync(outside, escapeLink, process.platform === 'win32' ? 'junction' : 'dir')

    const callUpstream = vi.fn(async (method: string) => {
      if (method === 'project/list') {
        return { data: [{ id: 'proj-1', name: 'Repo', roots: [{ path: root }] }], nextCursor: null }
      }
      throw new RpcError('METHOD_NOT_FOUND', 'Unexpected method')
    })

    const service = new CodexWorkspaceAuthorityService(callUpstream)

    await expect(service.requireCodexWorkspacePath(validSubdir)).resolves.toBe(validSubdir)
    await expect(service.requireCodexWorkspacePath('relative/path')).rejects.toMatchObject({ code: 'CODEX_PATH_NOT_ALLOWED' })
    await expect(service.requireCodexWorkspacePath(filePath)).rejects.toMatchObject({ code: 'CODEX_PATH_NOT_ALLOWED' })
    await expect(service.requireCodexWorkspacePath(escapeLink)).rejects.toMatchObject({ code: 'CODEX_PATH_NOT_ALLOWED' })
    await expect(service.requireCodexWorkspacePath(outside)).rejects.toMatchObject({ code: 'CODEX_PATH_NOT_ALLOWED' })

    const listing = await service.listCodexDirectory(root)
    expect(listing.entries.map(entry => entry.name)).toEqual(['packages'])

    await expect(service.requireNewCodexProjectPath('relative/project')).rejects.toMatchObject({ code: 'CODEX_PATH_NOT_ALLOWED' })
    await expect(service.requireNewCodexProjectPath('/etc')).rejects.toMatchObject({ code: 'CODEX_PATH_NOT_ALLOWED' })
  })

  it('deduplicates concurrent authority reads, clears promises after settlement, and resets in-flight state', async () => {
    const root = makeTempDir('codex-auth-uncached-')
    let resolveFirst!: (value: unknown) => void
    let calls = 0
    const callUpstream = vi.fn((method: string) => {
      if (method !== 'project/list') throw new Error(`unexpected ${method}`)
      calls += 1
      if (calls === 1) {
        return new Promise(resolve => { resolveFirst = resolve })
      }
      return Promise.resolve({
        data: [{ id: `proj-${calls}`, name: 'Repo', roots: [{ path: root }] }],
        nextCursor: null,
      })
    })

    const service = new CodexWorkspaceAuthorityService(callUpstream)

    const p1 = service.readWorkspaceAuthority()
    const p2 = service.readWorkspaceAuthority()
    expect(calls).toBe(1)

    // Resetting clears the in-flight promise so a subsequent request starts fresh.
    service.reset()
    const p3 = service.readWorkspaceAuthority()
    expect(calls).toBe(2)

    resolveFirst({ data: [{ id: 'proj-1', name: 'Repo', roots: [{ path: root }] }], nextCursor: null })
    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    expect(r1.projectIds.has('proj-1')).toBe(true)
    expect(r2.projectIds.has('proj-1')).toBe(true)
    expect(r3.projectIds.has('proj-2')).toBe(true)

    // After settlement, workspace authority is never cached.
    const r4 = await service.readWorkspaceAuthority()
    expect(calls).toBe(3)
    expect(r4.projectIds.has('proj-3')).toBe(true)
  })
})

describe('CodexWorkspaceAuthorityService workspace-path-guard enforcement', () => {
  async function withIsolatedHomeEnv<T>(
    homeDir: string,
    dshHomeDir: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prevHome = process.env.HOME
    const prevUserProfile = process.env.USERPROFILE
    const prevDshHome = process.env.DSH_HOME
    process.env.HOME = homeDir
    if (process.platform === 'win32') process.env.USERPROFILE = homeDir
    process.env.DSH_HOME = dshHomeDir
    try {
      return await fn()
    } finally {
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      if (process.platform === 'win32') {
        if (prevUserProfile === undefined) delete process.env.USERPROFILE
        else process.env.USERPROFILE = prevUserProfile
      }
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
    }
  }

  it('normalizes POSIX and Windows paths in containsCodexPath to block dot-dot escapes', async () => {
    const cases: Array<{ name: string; root: string; candidate: string; expected: boolean }> = [
      { name: 'posix exact match', root: '/allowed/project', candidate: '/allowed/project/', expected: true },
      { name: 'posix nested subdir', root: '/allowed/project', candidate: '/allowed/project/packages/app', expected: true },
      { name: 'posix dir starting with two dots', root: '/allowed/project', candidate: '/allowed/project/..cache', expected: true },
      { name: 'posix dot-dot escape to .dsh', root: '/allowed/project', candidate: '/allowed/project/../.dsh/ds-harness-remote', expected: false },
      { name: 'posix sibling prefix', root: '/allowed/project', candidate: '/allowed/project-other', expected: false },
      { name: 'posix relative candidate', root: '/allowed/project', candidate: 'packages/app', expected: false },
      { name: 'posix nul byte', root: '/allowed/project', candidate: '/allowed/project\0/sub', expected: false },
      { name: 'win32 mixed slashes and drive case', root: 'C:\\Users\\dev\\project', candidate: 'c:/Users/dev/project/packages', expected: true },
      { name: 'win32 extended prefix', root: '\\\\?\\C:\\Users\\dev\\project', candidate: 'C:\\Users\\dev\\project\\sub', expected: true },
      { name: 'win32 forward-slash extended prefix root', root: '//?/C:/Users/dev/project', candidate: 'C:\\Users\\dev\\project\\sub', expected: true },
      { name: 'win32 forward-slash extended prefix candidate', root: 'C:\\Users\\dev\\project', candidate: '//?/C:/Users/dev/project/sub', expected: true },
      { name: 'win32 forward-slash extended prefix dot-dot escape', root: '//?/C:/Users/dev/project', candidate: '//?/C:/Users/dev/project/../.dsh', expected: false },
      { name: 'win32 forward-slash extended UNC root', root: '//?/UNC/server/share/project', candidate: '\\\\server\\share\\project\\sub', expected: true },
      { name: 'win32 forward-slash UNC root', root: '//server/share/project', candidate: '\\\\server\\share\\project\\sub', expected: true },
      { name: 'win32 forward-slash UNC candidate', root: '\\\\server\\share\\project', candidate: '//server/share/project/sub', expected: true },
      { name: 'win32 forward-slash UNC dot-dot escape', root: '//server/share/project', candidate: '//server/share/project/../secret', expected: false },
      { name: 'win32 dot-dot escape to .dsh', root: 'C:\\Users\\dev\\project', candidate: 'C:\\Users\\dev\\project\\..\\.dsh\\ds-harness-remote', expected: false },
      { name: 'win32 different drive', root: 'C:\\Users\\dev\\project', candidate: 'D:\\Users\\dev\\project\\sub', expected: false },
      { name: 'mixed posix and win32', root: '/allowed/project', candidate: 'C:\\allowed\\project', expected: false },
    ]

    await runScenarios(cases.map(entry => ({
      name: entry.name,
      run: () => {
        expect(containsCodexPath(entry.root, entry.candidate)).toBe(entry.expected)
      },
    })))
  })

  it('revalidates a previous provider’s fallback workspace and busy thread on page 33', async () => {
    const cwd = makeTempDir('codex-provider-')
    const service = new CodexWorkspaceAuthorityService(async (method, params) => {
      if (method === 'project/list') return { data: [] }
      if (method === 'thread/read') throw new RpcError('CODEX_THREAD_BUSY', 'Busy')
      expect(method).toBe('thread/list')
      expect(params).toMatchObject({ modelProviders: [], archived: false })
      const page = Number((params as { cursor?: string }).cursor ?? 0)
      return page < 32 ? { data: [], nextCursor: String(page + 1) } : { data: [{ id: 'previous', cwd }] }
    })
    expect((await service.readWorkspaceAuthority()).roots).toEqual([cwd])
    await expect(service.readKnownThread('previous')).resolves.toMatchObject({ cwd })
    await expect(service.readKnownThread('unknown')).rejects.toMatchObject({ code: 'CODEX_THREAD_NOT_ALLOWED' })
  })

  it('lists writer-locked and exec-lineage threads by requesting the complete state-db catalog', async () => {
    // Distinct cwds per lineage: dropping either default must lose exactly
    // one root, so neither parameter can regress behind the other.
    const stateDbCwd = makeTempDir('codex-visibility-state-db-')
    const execCwd = makeTempDir('codex-visibility-exec-')
    const service = new CodexWorkspaceAuthorityService(async (method, params) => {
      if (method === 'project/list') return { data: [] }
      expect(method).toBe('thread/list')
      const stateDb = (params as Record<string, unknown>).useStateDbOnly === true
      const sourceKinds = (params as Record<string, unknown>).sourceKinds
      const fullLineage = Array.isArray(sourceKinds)
        && ['cli', 'vscode', 'exec', 'appServer', 'unknown'].every(kind => sourceKinds.includes(kind))
      return { data: [
        ...(stateDb ? [{ id: 'writer-locked', cwd: stateDbCwd }] : []),
        ...(fullLineage ? [{ id: 'exec-lineage', cwd: execCwd }] : []),
      ] }
    })
    expect([...(await service.readWorkspaceAuthority()).roots].sort())
      .toEqual([stateDbCwd, execCwd].sort())
  })

  it('degrades past a rejected sourceKinds default instead of failing the catalog', async () => {
    const cwd = makeTempDir('codex-source-kind-fallback-')
    const seen: Record<string, unknown>[] = []
    const service = new CodexWorkspaceAuthorityService(async (method, params) => {
      if (method === 'project/list') return { data: [] }
      expect(method).toBe('thread/list')
      const record = params as Record<string, unknown>
      seen.push(record)
      // Older servers reject the lineage parameter itself with the same
      // generic upstream code; only withdrawing it may succeed.
      if (record.sourceKinds !== undefined) throw new RpcError('CODEX_UPSTREAM_ERROR', 'unknown source kind')
      return { data: [{ id: 'visible', cwd }] }
    })
    expect((await service.readWorkspaceAuthority()).roots).toEqual([cwd])
    expect(seen.map(params => [params.useStateDbOnly === true, params.sourceKinds !== undefined])).toEqual([
      [true, true],
      [false, true],
      [false, false],
    ])
  })

  it('retries the first rejected state-db page without re-adding useStateDbOnly', async () => {
    const cwd = makeTempDir('codex-state-db-fallback-')
    const seen: Record<string, unknown>[] = []
    let rejectFirst = true
    const service = new CodexWorkspaceAuthorityService(async (method, params) => {
      if (method === 'project/list') return { data: [] }
      expect(method).toBe('thread/list')
      const record = params as Record<string, unknown>
      seen.push(record)
      if (rejectFirst) {
        rejectFirst = false
        throw new RpcError('CODEX_UPSTREAM_ERROR', 'no state db')
      }
      return { data: [{ id: 'visible', cwd }] }
    })
    expect((await service.readWorkspaceAuthority()).roots).toEqual([cwd])
    expect(seen.map(params => params.useStateDbOnly)).toEqual([true, undefined])
    expect(seen.every(params => Array.isArray(params.sourceKinds) && params.sourceKinds.length === 5)).toBe(true)
  })

  it('degrades on wire-shaped plain errors and keeps the degraded scan shape for later pages', async () => {
    const cwd = makeTempDir('codex-wire-fallback-')
    const secondCwd = makeTempDir('codex-wire-fallback-second-')
    const seen: Record<string, unknown>[] = []
    const service = new CodexWorkspaceAuthorityService(async (method, params) => {
      if (method === 'project/list') return { data: [] }
      expect(method).toBe('thread/list')
      const record = params as Record<string, unknown>
      seen.push(record)
      // Over the wire (virtual catalog) rejections arrive as plain Errors
      // carrying a code, never as plugin RpcErrors.
      const wire = (message: string) => Object.assign(new Error(message), { code: 'CODEX_UPSTREAM_ERROR' })
      if (record.useStateDbOnly === true) throw wire('no state db')
      if (record.sourceKinds !== undefined && record.cursor === undefined) throw wire('unknown source kind')
      return record.cursor === undefined
        ? { data: [{ id: 'first', cwd }], nextCursor: 'page-2' }
        : { data: [{ id: 'second', cwd: secondCwd }], nextCursor: null }
    })
    expect([...(await service.readWorkspaceAuthority()).roots].sort()).toEqual([cwd, secondCwd].sort())
    expect(seen.map(params => [params.useStateDbOnly === true, params.sourceKinds !== undefined, params.cursor !== undefined]))
      .toEqual([[true, true, false], [false, true, false], [false, false, false], [false, false, true]])
  })

  it('never retries a later rejected page by mixing cursor families', async () => {
    const cwd = makeTempDir('codex-later-page-')
    let laterAttempts = 0
    const service = new CodexWorkspaceAuthorityService(async (method, params) => {
      if (method === 'project/list') return { data: [] }
      expect(method).toBe('thread/list')
      if (params && typeof params === 'object' && (params as Record<string, unknown>).cursor !== undefined) {
        laterAttempts += 1
        throw new RpcError('CODEX_UPSTREAM_ERROR', 'page rejected')
      }
      return { data: [{ id: 'first', cwd }], nextCursor: 'page-2' }
    })
    await expect(service.readWorkspaceAuthority()).rejects.toMatchObject({ code: 'CODEX_UPSTREAM_ERROR' })
    expect(laterAttempts).toBe(1)
  })

  it('rejects cyclic or incomplete thread scans without granting partial workspace authority', async () => {
    const cwd = makeTempDir('codex-pages-')
    await runScenarios([
      { name: 'fallback roots', project: false, cycle: true },
      { name: 'busy thread lookup', project: true, cycle: true },
      { name: 'page budget exhausted', project: false, cycle: false },
    ].map(({ name, project, cycle }) => ({ name, run: async () => {
      let calls = 0
      const service = new CodexWorkspaceAuthorityService(async method => {
        if (method === 'project/list') return { data: project ? [{ id: 'p', name: 'P', roots: [{ path: cwd }] }] : [] }
        if (method === 'thread/read') throw new RpcError('CODEX_THREAD_BUSY', 'Busy')
        expect(method).toBe('thread/list')
        calls += 1
        return { data: [{ id: 'partial', cwd }], nextCursor: String(cycle ? calls % 2 : calls) }
      })
      const result = project ? service.readKnownThread('missing') : service.readWorkspaceAuthority()
      await expect(result).rejects.toMatchObject({ code: 'CODEX_INVALID_RESPONSE' })
      expect(calls).toBe(cycle ? 3 : 256)
    } })))
  })

  it('enforces workspace-path-guard across thread/start, dsh/directoryList, thread/list, thread/read, and resolveThreadWorkspace', async () => {
    const fakeHome = makeTempDir('codex-guard-home-')
    const fakeDshHome = join(fakeHome, '.dsh')
    const fakeDshRemote = join(fakeDshHome, 'ds-harness-remote')
    const allowedProject = join(fakeHome, 'project')
    const allowedSubdir = join(allowedProject, 'packages')
    const nestedDsh = join(allowedProject, '.dsh-nested')
    const siblingDir = join(fakeHome, 'other-project')
    const linkToDsh = join(allowedProject, 'dsh-link')
    mkdirSync(fakeDshRemote, { recursive: true })
    mkdirSync(allowedSubdir, { recursive: true })
    mkdirSync(nestedDsh, { recursive: true })
    mkdirSync(siblingDir, { recursive: true })
    symlinkSync(fakeDshHome, linkToDsh, process.platform === 'win32' ? 'junction' : 'dir')

    const fsRoot = process.platform === 'win32' ? `${(process.env.SystemDrive || 'C:').slice(0, 2)}\\` : '/'
    const systemDir = process.platform === 'win32' ? (process.env.SystemRoot || 'C:\\Windows') : '/etc'
    const dotDotToDsh = `${allowedProject}${sep}..${sep}.dsh${sep}ds-harness-remote`
    const dotDotToSibling = `${allowedProject}${sep}..${sep}other-project`

    const threads: Record<string, Record<string, unknown>> = {
      'thr-allowed': { id: 'thr-allowed', projectId: 'proj-allowed', cwd: allowedSubdir },
      'thr-dsh-home-proj': { id: 'thr-dsh-home-proj', projectId: 'proj-home', cwd: fakeDshRemote },
      'thr-dsh-allowed-proj': { id: 'thr-dsh-allowed-proj', projectId: 'proj-allowed', cwd: fakeDshRemote },
      'thr-home': { id: 'thr-home', projectId: 'proj-home', cwd: fakeHome },
      'thr-root': { id: 'thr-root', projectId: 'proj-allowed', cwd: fsRoot },
      'thr-system': { id: 'thr-system', projectId: 'proj-allowed', cwd: systemDir },
      'thr-symlink-dsh': { id: 'thr-symlink-dsh', projectId: 'proj-allowed', cwd: linkToDsh },
      'thr-dotdot-dsh': { id: 'thr-dotdot-dsh', cwd: dotDotToDsh },
      'thr-dotdot-sibling': { id: 'thr-dotdot-sibling', cwd: dotDotToSibling },
    }

    await withIsolatedHomeEnv(fakeHome, fakeDshHome, async () => {
      const upstreamThreadStarts: string[] = []
      const fakeAppServer: CodexAppServerLike = {
        start: async () => undefined,
        close: async () => undefined,
        isReady: () => true,
        call: async (method: string, params?: unknown) => {
          const record = (params ?? {}) as Record<string, unknown>
          if (method === 'account/read') {
            return { account: { type: 'chatgpt' }, requiresOpenaiAuth: false }
          }
          if (method === 'project/list') {
            return {
              data: [
                { id: 'proj-home', name: 'Home', roots: [{ path: fakeHome }] },
                { id: 'proj-mixed', name: 'Mixed', roots: [{ path: fakeHome }, { path: fakeDshHome }, { path: linkToDsh }, { path: allowedProject }] },
                { id: 'proj-allowed', name: 'Project', roots: [{ path: allowedProject }] },
              ],
              nextCursor: null,
            }
          }
          if (method === 'thread/list') {
            return { data: Object.values(threads), nextCursor: null }
          }
          if (method === 'thread/read') {
            const thread = threads[String(record.threadId)]
            if (thread === undefined) throw new RpcError('CODEX_UPSTREAM_ERROR', 'not found')
            return { thread }
          }
          if (method === 'thread/start') {
            upstreamThreadStarts.push(String(record.cwd))
            return { thread: { id: 'thr-created', projectId: 'proj-allowed', cwd: record.cwd } }
          }
          throw new RpcError('METHOD_NOT_FOUND', `Unexpected ${method}`)
        },
        respond: async () => undefined,
        respondError: async () => undefined,
        onInbound: () => () => undefined,
        onUnavailable: () => () => undefined,
      }

      const domain = new CodexRemoteDomain(
        { enabled: true, binary: 'codex' },
        createLogger(),
        () => fakeAppServer,
      )
      await domain.start()
      try {
        const peer = domain.createPeer(
          { connectionId: 'conn-1', peerDeviceId: 'dev-1', peerName: 'Test Peer' } as never,
          async () => undefined,
        )!

        // 0. project/list RPC filters disallowed projects and strips disallowed roots from mixed multi-root projects
        const listedProjects = await peer.call({
          method: 'project/list',
          params: {},
        }) as { data: Array<{ id: string; roots: Array<{ path: string }> }>; nextCursor: string | null }
        expect(listedProjects).toEqual({
          data: [
            { id: 'proj-mixed', name: 'Mixed', roots: [{ path: allowedProject }] },
            { id: 'proj-allowed', name: 'Project', roots: [{ path: allowedProject }] },
          ],
          nextCursor: null,
        })

        // 1. thread/start rejects disallowed paths (including NUL-byte paths as RpcError) and allows legitimate project subdir
        await runScenarios([
          { name: 'thread/start rejects DSH_HOME', path: fakeDshHome },
          { name: 'thread/start rejects DSH_HOME child', path: fakeDshRemote },
          { name: 'thread/start rejects HOME even when upstream root is HOME', path: fakeHome },
          { name: 'thread/start rejects filesystem root', path: fsRoot },
          { name: 'thread/start rejects system directory', path: systemDir },
          { name: 'thread/start rejects symlink to DSH_HOME', path: linkToDsh },
          { name: 'thread/start rejects dot-dot escape to DSH_HOME', path: dotDotToDsh },
          { name: 'thread/start rejects NUL-byte path as RpcError', path: `${allowedProject}\0` },
        ].map(entry => ({
          name: entry.name,
          run: async () => {
            await expect(peer.call({
              method: 'thread/start',
              params: { cwd: entry.path },
            })).rejects.toSatisfy((error: unknown) => error instanceof RpcError && error.code === 'CODEX_PATH_NOT_ALLOWED')
          },
        })))
        expect(upstreamThreadStarts).toEqual([])

        await expect(peer.call({
          method: 'thread/start',
          params: { cwd: allowedSubdir },
        })).resolves.toMatchObject({ thread: { id: 'thr-created', cwd: allowedSubdir } })
        expect(upstreamThreadStarts).toEqual([allowedSubdir])

        // 2. dsh/directoryList rejects disallowed paths (including NUL-byte paths as RpcError) and omits disallowed / symlinked children
        await runScenarios([
          { name: 'directoryList rejects DSH_HOME', path: fakeDshHome },
          { name: 'directoryList rejects DSH_HOME child', path: fakeDshRemote },
          { name: 'directoryList rejects HOME', path: fakeHome },
          { name: 'directoryList rejects filesystem root', path: fsRoot },
          { name: 'directoryList rejects system directory', path: systemDir },
          { name: 'directoryList rejects symlink to DSH_HOME', path: linkToDsh },
          { name: 'directoryList rejects NUL-byte path as RpcError', path: `${allowedProject}\0` },
        ].map(entry => ({
          name: entry.name,
          run: async () => {
            await expect(peer.call({
              method: 'dsh/directoryList',
              params: { path: entry.path },
            })).rejects.toSatisfy((error: unknown) => error instanceof RpcError && error.code === 'CODEX_PATH_NOT_ALLOWED')
          },
        })))

        await withIsolatedHomeEnv(fakeHome, nestedDsh, async () => {
          const listing = await peer.call({
            method: 'dsh/directoryList',
            params: { path: allowedProject },
          }) as { entries: Array<{ name: string }> }
          expect(listing.entries.map(entry => entry.name)).toEqual(['packages'])
        })

        // 3. thread/list returns only threads with allowed workspace paths
        const listed = await peer.call({
          method: 'thread/list',
          params: {},
        }) as { data: Array<{ id: string }> }
        expect(listed.data.map(item => item.id)).toEqual(['thr-allowed'])

        // 4. thread/read and resolveThreadWorkspace reject every disallowed or escaped thread
        const deniedThreadIds = [
          'thr-dsh-home-proj',
          'thr-dsh-allowed-proj',
          'thr-home',
          'thr-root',
          'thr-system',
          'thr-symlink-dsh',
          'thr-dotdot-dsh',
          'thr-dotdot-sibling',
        ]
        await runScenarios(deniedThreadIds.map(threadId => ({
          name: `thread/read and resolveThreadWorkspace reject ${threadId}`,
          run: async () => {
            await expect(peer.call({
              method: 'thread/read',
              params: { threadId, includeTurns: false },
            })).rejects.toMatchObject({ code: 'CODEX_THREAD_NOT_ALLOWED' })
            await expect(domain.resolveThreadWorkspace('conn-1', threadId))
              .rejects.toMatchObject({ code: 'CODEX_THREAD_UNAVAILABLE' })
          },
        })))

        // 5. Positive controls for legitimate thread
        await expect(peer.call({
          method: 'thread/read',
          params: { threadId: 'thr-allowed', includeTurns: false },
        })).resolves.toMatchObject({ thread: { id: 'thr-allowed', cwd: allowedSubdir } })
        await expect(domain.resolveThreadWorkspace('conn-1', 'thr-allowed')).resolves.toBe(allowedSubdir)
      } finally {
        await domain.close()
      }
    })
  })

  it('returns an empty project/list when upstream only has disallowed projects and deduplicates repeated async path checks', async () => {
    const fakeHome = makeTempDir('codex-guard-fallback-home-')
    const fakeDshHome = join(fakeHome, '.dsh')
    const fakeDshRemote = join(fakeDshHome, 'ds-harness-remote')
    const allowedProject = join(fakeHome, 'project')
    const allowedSubdir = join(allowedProject, 'packages')
    mkdirSync(fakeDshRemote, { recursive: true })
    mkdirSync(allowedSubdir, { recursive: true })

    await withIsolatedHomeEnv(fakeHome, fakeDshHome, async () => {
      const fakeAppServer: CodexAppServerLike = {
        start: async () => undefined,
        close: async () => undefined,
        isReady: () => true,
        call: async (method: string) => {
          if (method === 'account/read') {
            return { account: { type: 'chatgpt' }, requiresOpenaiAuth: false }
          }
          if (method === 'project/list') {
            return {
              data: [
                { id: 'proj-home', name: 'Home', roots: [{ path: fakeHome }] },
                { id: 'proj-dsh', name: 'DSH', roots: [{ path: fakeDshHome }] },
              ],
              nextCursor: null,
            }
          }
          if (method === 'thread/list') {
            return {
              data: [
                { id: 'thr-allowed-1', cwd: allowedSubdir },
                { id: 'thr-allowed-2', cwd: allowedSubdir },
                { id: 'thr-home', cwd: fakeHome },
                { id: 'thr-dsh', cwd: fakeDshRemote },
              ],
              nextCursor: null,
            }
          }
          throw new RpcError('METHOD_NOT_FOUND', `Unexpected ${method}`)
        },
        respond: async () => undefined,
        respondError: async () => undefined,
        onInbound: () => () => undefined,
        onUnavailable: () => () => undefined,
      }

      const domain = new CodexRemoteDomain(
        { enabled: true, binary: 'codex' },
        createLogger(),
        () => fakeAppServer,
      )
      await domain.start()
      try {
        const peer = domain.createPeer(
          { connectionId: 'conn-1', peerDeviceId: 'dev-1', peerName: 'Test Peer' } as never,
          async () => undefined,
        )!

        // Upstream only has disallowed projects -> project/list returns empty so client falls back to thread/list consistently with Host
        const listedProjects = await peer.call({ method: 'project/list', params: {} })
        expect(listedProjects).toEqual({ data: [], nextCursor: null })

        // thread/list falls back to deriving allowed workspaces from threads and keeps only allowed threads
        const listedThreads = await peer.call({ method: 'thread/list', params: {} }) as {
          data: Array<{ id: string }>
        }
        expect(listedThreads.data.map(item => item.id)).toEqual(['thr-allowed-1', 'thr-allowed-2'])
      } finally {
        await domain.close()
      }

      // Per-call deduplication in filterProjectListByWorkspaceGuard
      const projectCache = new Map<string, Promise<boolean>>()
      const filteredProjects = await filterProjectListByWorkspaceGuard({
        data: [
          { id: 'p1', name: 'One', roots: [{ path: allowedProject }, { path: fakeHome }] },
          { id: 'p2', name: 'Two', roots: [{ path: allowedProject }, { path: fakeHome }] },
        ],
        nextCursor: null,
      }, projectCache)
      expect(filteredProjects.data).toEqual([
        { id: 'p1', name: 'One', roots: [{ path: allowedProject }] },
        { id: 'p2', name: 'Two', roots: [{ path: allowedProject }] },
      ])
      expect(projectCache.size).toBe(2)

      // Repeated cwd async validation in filterThreadListByWorkspaceAuthority
      const repeatedThreads = [
        ...Array.from({ length: 15 }, (_, index) => ({
          id: `thr-ok-${index}`,
          projectId: 'proj-allowed',
          cwd: allowedSubdir,
        })),
        ...Array.from({ length: 10 }, (_, index) => ({
          id: `thr-bad-${index}`,
          projectId: 'proj-allowed',
          cwd: fakeDshRemote,
        })),
      ]
      const filteredThreads = await filterThreadListByWorkspaceAuthority(
        { data: repeatedThreads, nextCursor: null },
        { projectIds: new Set(['proj-allowed']), roots: [allowedProject] },
      ) as { data: Array<{ id: string }> }
      expect(filteredThreads.data).toHaveLength(15)
      expect(filteredThreads.data.every(item => item.id.startsWith('thr-ok-'))).toBe(true)
    })
  })
})

describe('CodexApprovalTurnCoordinator', () => {
  function createCoordinatorHarness(options?: { turnSilenceTimeoutMs?: number }) {
    const publishedToThread: Array<{ threadId: string; frame: { method: string; params: unknown } }> = []
    const publishedInbound: Array<{ threadId: string; frame: { method: string; params: unknown } }> = []
    let resolveRespond!: () => void
    let delayRespond = false
    const appServer: CodexAppServerLike = {
      start: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      isReady: () => true,
      call: vi.fn(async () => ({})),
      respond: vi.fn(async () => {
        if (delayRespond) {
          await new Promise<void>(resolve => { resolveRespond = resolve })
        }
      }),
      respondError: vi.fn(async () => undefined),
      onInbound: vi.fn(() => () => undefined),
      onUnavailable: vi.fn(() => () => undefined),
    }
    const peer = {
      hasThreadSubscription: vi.fn(() => true),
      publishInbound: vi.fn(async (threadId: string, frame: { method: string; params: unknown }) => {
        publishedInbound.push({ threadId, frame })
      }),
      publishReplayFrame: vi.fn(async () => undefined),
    } as unknown as CodexPeerBridge
    const peers = new Map<string, CodexPeerBridge>([['conn-1', peer]])
    const budget = new DetachedApprovalBudget()
    const retryThreadLifecycle = vi.fn(async () => undefined)
    const coordinator = new CodexApprovalTurnCoordinator({
      detachedApprovalGraceMs: 60_000,
      turnSilenceTimeoutMs: options?.turnSilenceTimeoutMs ?? 500,
      detachedApprovalBudget: budget,
      logger: createLogger(),
      isClosed: () => false,
      getAppServer: () => appServer,
      requireAppServer: () => appServer,
      isAvailable: () => true,
      hasPeer: id => peers.has(id),
      getPeer: id => peers.get(id),
      getPeerDeviceId: id => `dev-${id}`,
      isThreadActive: () => true,
      retryThreadLifecycle,
      attentionSessionInfo: threadId => ({ backend: 'codex', mode: 'agent', sessionId: `codex:${threadId}` }),
      publishToThread: async (threadId, frame) => { publishedToThread.push({ threadId, frame }) },
    })
    return {
      coordinator,
      appServer,
      publishedInbound,
      publishedToThread,
      setDelayRespond: (value: boolean) => { delayRespond = value },
      releaseRespond: () => resolveRespond(),
      budget,
    }
  }

  it('enforces true single-assignment deletion before the first await on concurrent respond calls', async () => {
    const h = createCoordinatorHarness()
    h.coordinator.claimTurn('thr-1', 'conn-1', 'turn/start')
    await h.coordinator.handleServerRequest({
      kind: 'request',
      id: 'req-1',
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 'thr-1', command: 'echo hi' },
    })

    const requestHandle = (h.publishedInbound[0]!.frame.params as { requestHandle: string }).requestHandle
    h.setDelayRespond(true)

    const first = h.coordinator.respond('conn-1', { requestHandle, decision: 'accept' })
    const second = h.coordinator.respond('conn-1', { requestHandle, decision: 'decline' })

    await expect(second).rejects.toMatchObject({ code: 'CODEX_APPROVAL_NOT_FOUND' })
    h.releaseRespond()
    await expect(first).resolves.toEqual({ resolved: true })
    expect(h.appServer.respond).toHaveBeenCalledTimes(1)
    expect(h.appServer.respond).toHaveBeenCalledWith('req-1', { decision: 'accept' })
  })

  it('pauses the turn silence watchdog while an approval is pending and re-arms after resolution', async () => {
    vi.useFakeTimers()
    const h = createCoordinatorHarness({ turnSilenceTimeoutMs: 500 })
    h.coordinator.claimTurn('thr-1', 'conn-1', 'turn/start')
    h.coordinator.armTurnWatchdog('thr-1')

    await h.coordinator.handleServerRequest({
      kind: 'request',
      id: 'req-2',
      method: 'item/fileChange/requestApproval',
      params: { threadId: 'thr-1', path: '/tmp/a.txt' },
    })
    const requestHandle = (h.publishedInbound[0]!.frame.params as { requestHandle: string }).requestHandle

    // Advance past silence timeout while approval is pending — watchdog must remain paused.
    await vi.advanceTimersByTimeAsync(1_000)
    expect(h.publishedToThread).toHaveLength(0)
    expect(h.coordinator.hasTurnOwner('thr-1')).toBe(true)

    // Resolving the approval re-arms the silence watchdog.
    await h.coordinator.respond('conn-1', { requestHandle, decision: 'accept' })
    await vi.advanceTimersByTimeAsync(500)
    expect(h.publishedToThread).toHaveLength(1)
    expect(h.publishedToThread[0]!.frame.method).toBe('turn/completed')
    expect(h.coordinator.hasTurnOwner('thr-1')).toBe(false)
  })

  it('clears approvals, owners, and timers on resetAndCollectPending()', async () => {
    const h = createCoordinatorHarness()
    h.coordinator.claimTurn('thr-1', 'conn-1', 'turn/start')
    await h.coordinator.handleServerRequest({
      kind: 'request',
      id: 'req-3',
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 'thr-1', command: 'ls' },
    })

    const collected = h.coordinator.resetAndCollectPending()
    expect(collected).toHaveLength(1)
    expect(collected[0]!.upstreamId).toBe('req-3')
    expect(h.coordinator.hasPendingApprovalForThread('thr-1')).toBe(false)
    expect(h.coordinator.hasTurnOwner('thr-1')).toBe(false)
  })
})

describe('CodexFrameBuffer', () => {
  it('prunes pre-watermark frames against idle and active turn history while preserving post-watermark frames', async () => {
    const buffer = new CodexFrameBuffer(createLogger())
    const now = Date.now()

    buffer.bufferFrame('thr-idle', { method: 'item/agentMessage/delta', params: { turnId: 'turn-1', itemId: 'item-1' } }, now)
    const idleWatermark = buffer.currentSeq()
    buffer.bufferFrame('thr-idle', { method: 'item/agentMessage/delta', params: { turnId: 'turn-2', itemId: 'item-2' } }, now + 1)

    buffer.pruneAgainstHistory('thr-idle', {
      turns: [{ id: 'turn-1', status: 'completed', items: [{ id: 'item-1' }] }],
    }, idleWatermark)

    const replayedIdle: Array<{ method: string; params: unknown }> = []
    const idleResult = await buffer.replayBufferedFrames('thr-idle', async frame => { replayedIdle.push(frame) })
    expect(idleResult.count).toBe(1)
    expect(replayedIdle[0]!.params).toEqual({ turnId: 'turn-2', itemId: 'item-2' })

    buffer.bufferFrame('thr-active', { method: 'thread/name/updated', params: { name: 'old' } }, now)
    buffer.bufferFrame('thr-active', { method: 'turn/started', params: { turnId: 'turn-2' } }, now + 1)
    buffer.bufferFrame('thr-active', { method: 'item/agentMessage/delta', params: { turnId: 'turn-1', itemId: 'old-item' } }, now + 2)
    buffer.bufferFrame('thr-active', { method: 'item/agentMessage/delta', params: { turnId: 'turn-2', itemId: 'persisted-item' } }, now + 3)
    buffer.bufferFrame('thr-active', { method: 'item/agentMessage/delta', params: { turnId: 'turn-2', itemId: 'live-item' } }, now + 4)
    const activeWatermark = buffer.currentSeq()
    buffer.bufferFrame('thr-active', { method: 'thread/name/updated', params: { name: 'after-watermark' } }, now + 5)

    buffer.pruneAgainstHistory('thr-active', {
      turns: [
        { id: 'turn-1', status: 'completed', items: [{ id: 'old-item' }] },
        { id: 'turn-2', status: 'inProgress', items: [{ id: 'persisted-item' }] },
      ],
    }, activeWatermark)

    const replayedActive: Array<{ method: string; params: unknown }> = []
    await buffer.replayBufferedFrames('thr-active', async frame => { replayedActive.push(frame) })
    expect(replayedActive).toEqual([
      { method: 'item/agentMessage/delta', params: { turnId: 'turn-2', itemId: 'live-item' } },
      { method: 'thread/name/updated', params: { name: 'after-watermark' } },
    ])
  })

  it('rolls back unsent frames on transient replay error and skips RESPONSE_TOO_LARGE frames', async () => {
    const buffer = new CodexFrameBuffer(createLogger())
    buffer.bufferFrame('thr-1', { method: 'turn/started', params: { turnId: 't1' } })
    buffer.bufferFrame('thr-1', { method: 'item/agentMessage/delta', params: { text: 'big' } })
    buffer.bufferFrame('thr-1', { method: 'turn/completed', params: { turnId: 't1' } })

    let attempts = 0
    await expect(buffer.replayBufferedFrames('thr-1', async frame => {
      attempts += 1
      if (frame.method === 'item/agentMessage/delta') throw { code: 'RESPONSE_TOO_LARGE' }
      if (frame.method === 'turn/completed' && attempts === 3) throw new Error('transport dropped')
    })).rejects.toThrow('transport dropped')

    const retryDelivered: string[] = []
    const res = await buffer.replayBufferedFrames('thr-1', async frame => { retryDelivered.push(frame.method) })
    expect(res.count).toBe(1)
    expect(retryDelivered).toEqual(['turn/completed'])
  })
})

describe('CodexHistoryReader', () => {
  it('falls back across turns-full -> turns-summary -> legacy thread/read on compatibility errors', async () => {
    const callUpstream = vi.fn(async (method: string, params: unknown) => {
      const record = params as Record<string, unknown>
      if (method === 'thread/turns/list' && record.itemsView === 'full') {
        throw new RpcError('METHOD_NOT_FOUND', 'full view unsupported')
      }
      if (method === 'thread/turns/list' && record.itemsView === 'summary') {
        throw new RpcError('CODEX_UPSTREAM_ERROR', 'summary view unsupported')
      }
      if (method === 'thread/read') {
        return {
          thread: {
            id: 'thr-1',
            turns: [{ id: 'turn-1', items: [{ id: 'item-1', type: 'agentMessage', text: 'hi' }] }],
          },
        }
      }
      throw new Error(`unexpected ${method}`)
    })

    const reader = new CodexHistoryReader(
      async threadId => ({ thread: { id: threadId, cwd: '/repo' }, cwd: '/repo' }),
      callUpstream,
      createLogger(),
    )

    const authorized = vi.fn()
    const thread = await reader.readThreadForHistory('conn-1', 'thr-1', authorized)
    expect(authorized).toHaveBeenCalledOnce()
    expect(thread.turns).toEqual([{ id: 'turn-1', items: [{ id: 'item-1', type: 'agentMessage', text: 'hi' }] }])
  })

  it('stops sibling Go item scans and drains in-flight reads before a format fallback', async () => {
    const calls: string[] = []
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    const reader = new CodexHistoryReader(
      async id => ({ thread: { id, cwd: '/repo' }, cwd: '/repo' }),
      async (method, params) => {
        const { itemsView, turnId, cursor } = params as Record<string, string>
        if (method === 'thread/turns/list') {
          calls.push(itemsView)
          return { data: itemsView === 'full' ? [{ id: 'a' }, { id: 'b' }] : [] }
        }
        calls.push(cursor ?? turnId)
        if (turnId === 'a') throw new RpcError('METHOD_NOT_FOUND', 'Unsupported')
        await blocked
        return { data: [], nextCursor: cursor ? undefined : 'next' }
      },
      createLogger(),
    )
    const read = reader.readThreadForHistory('peer', 'thread', () => {}, item => item)
    await new Promise(resolve => setImmediate(resolve))
    const pending = [...calls]
    release()
    await expect(read).resolves.toMatchObject({ turns: [] })
    expect(pending).toEqual(['full', 'a', 'b'])
    expect(calls).toEqual(['full', 'a', 'b', 'summary'])
  })

  it('projects unmaterialized threads as empty history on page 0 but propagates timeout/busy read failures', async () => {
    const unmaterializedReader = new CodexHistoryReader(
      async threadId => ({ thread: { id: threadId }, cwd: '/repo' }),
      async () => { throw new RpcError(CODEX_THREAD_UNMATERIALIZED, 'not materialized') },
      createLogger(),
    )
    const empty = await unmaterializedReader.readThreadForHistory('conn-1', 'thr-new')
    expect(empty.turns).toEqual([])

    const timeoutCall = vi.fn(async () => {
      throw new RpcError('CODEX_REQUEST_TIMEOUT', 'timed out')
    })
    const failingReader = new CodexHistoryReader(
      async threadId => ({ thread: { id: threadId }, cwd: '/repo' }),
      timeoutCall,
      createLogger(),
    )
    await expect(failingReader.readThreadForHistory('conn-1', 'thr-existing'))
      .rejects.toMatchObject({ code: 'CODEX_REQUEST_TIMEOUT' })
    // Must not fall back to summary or legacy on timeout.
    expect(timeoutCall).toHaveBeenCalledTimes(1)
  })
})

describe('dispatchCodexRpcCall connection lifecycle', () => {
  function createRpcHarness(options?: {
    disconnectAfterAuthChecks?: number
    upstreamErrorCode?: 'CODEX_UPSTREAM_ERROR' | 'CODEX_REQUEST_TIMEOUT'
  }) {
    const root = makeTempDir('codex-rpc-lifecycle-')
    let connected = true
    let authChecks = 0
    const upstreamCalls: Array<{ method: string; params: unknown }> = []

    const callUpstream = vi.fn(async (method: string, params: unknown) => {
      upstreamCalls.push({ method, params })
      if (options?.upstreamErrorCode !== undefined) {
        connected = false
        throw new RpcError(options.upstreamErrorCode, 'upstream failed')
      }
      return { ok: true }
    })

    const workspaceAuthority = {
      readKnownThread: vi.fn(async (threadId: string) => ({
        thread: { id: threadId, cwd: root },
        cwd: root,
      })),
      requireCodexWorkspacePath: vi.fn(async () => {
        connected = false
        return root
      }),
      assertResultThreadAllowed: vi.fn(async () => undefined),
      readWorkspaceAuthority: vi.fn(async () => ({ projectIds: new Set(['proj-1']), roots: [root] })),
      requireNewCodexProjectPath: vi.fn(async () => root),
      listCodexDirectory: vi.fn(),
      reset: vi.fn(),
    } as unknown as CodexWorkspaceAuthorityService

    const approvalsAndTurns = new CodexApprovalTurnCoordinator({
      detachedApprovalGraceMs: 60_000,
      turnSilenceTimeoutMs: 60_000,
      detachedApprovalBudget: new DetachedApprovalBudget(),
      logger: createLogger(),
      isClosed: () => false,
      getAppServer: () => undefined,
      requireAppServer: () => { throw new Error('unused') },
      isAvailable: () => true,
      hasPeer: () => connected,
      getPeer: () => undefined,
      getPeerDeviceId: id => `dev-${id}`,
      isThreadActive: () => false,
      retryThreadLifecycle: async () => undefined,
      attentionSessionInfo: threadId => ({ backend: 'codex', mode: 'agent', sessionId: `codex:${threadId}` }),
      publishToThread: async () => undefined,
    })

    const threadLifecycle = new CodexThreadLifecycle(
      () => false,
      async () => ({ status: 'unsubscribed' }),
      () => undefined,
      () => undefined,
    )

    const assertCurrent = () => {
      authChecks += 1
      if (!connected) {
        throw new RpcError('CODEX_CONNECTION_CLOSED', 'The Codex connection is closed.')
      }
      if (options?.disconnectAfterAuthChecks !== undefined && authChecks >= options.disconnectAfterAuthChecks) {
        connected = false
      }
    }

    const ctx: CodexRpcContext = {
      hasPeer: () => connected,
      getPeer: () => undefined,
      getPeerDeviceId: id => `dev-${id}`,
      hasSubscriber: () => false,
      callUpstream,
      workspaceAuthority,
      historyReader: {} as CodexHistoryReader,
      frameBuffer: new CodexFrameBuffer(createLogger()),
      approvalsAndTurns,
      threadLifecycle,
      rememberThread: vi.fn(),
      rememberThreadMeta: vi.fn(),
      rememberPermission: vi.fn(),
      getPermissionSnapshot: () => ({ permissionPreset: null }),
      publishPermission: vi.fn(async () => undefined),
      getThreadGoalActive: () => undefined,
      readThreadGoal: vi.fn(async () => ({ active: false, goalActive: false })),
      releaseThread: vi.fn(async () => undefined),
      attentionSessionInfo: threadId => ({ backend: 'codex', mode: 'agent', sessionId: `codex:${threadId}` }),
    }

    return {
      root,
      ctx,
      upstreamCalls,
      approvalsAndTurns,
      assertCurrent,
    }
  }

  it('never assigns a desktop turn to an unsent Go prompt or clears its replacement writer', async () => {
    await runScenarios(['guard refusal', 'desktop event before delivery', 'replacement writer'].map(name => ({
      name,
      run: async () => {
        const replacement = name === 'replacement writer'
        const native = name !== 'guard refusal'
        const { ctx, approvalsAndTurns, assertCurrent, upstreamCalls } = createRpcHarness()
        const threadId = 'thr-1'
        const params = { threadId, input: [{ type: 'text', text: 'hello' }] }
        let ownerDuringWait: ReturnType<typeof approvalsAndTurns.getTurnOwner>
        ctx.turnDiff = {
          async onTurnStarting() {
            await Promise.resolve()
            if (!native) return
            // A native event arrives while the Go sender is awaiting its baseline.
            ctx.threadLifecycle.active(threadId, true)
            approvalsAndTurns.handleTurnStarted(threadId, 'desktop-turn')
            ownerDuringWait = approvalsAndTurns.getTurnOwner(threadId)
            if (replacement) approvalsAndTurns.claimTurn(threadId, 'next', 'turn/interrupt', 'desktop-turn')
          },
          onTurnStarted: vi.fn(),
          onTurnEnded: vi.fn(),
        }
        const onTurnDispatch = vi.fn(() => {
          if (!native) throw new RpcError('CODEX_THREAD_BUSY', 'Go session changed')
        })
        await expect(dispatchCodexRpcCall(ctx, 'phone', { method: 'turn/start', params }, assertCurrent,
          { authorized: false, onTurnDispatch })).rejects.toMatchObject({
          code: replacement ? 'CODEX_TURN_OWNED' : 'CODEX_THREAD_BUSY',
        })
        expect(onTurnDispatch).toHaveBeenCalledTimes(native ? 0 : 1)
        expect(upstreamCalls).toEqual([])
        expect(ownerDuringWait).toBeUndefined()
        expect(approvalsAndTurns.getTurnOwner(threadId)).toEqual(replacement
          ? { connectionId: 'next', peerDeviceId: 'dev-next', turnId: 'desktop-turn' } : undefined)
        expect(ctx.threadLifecycle.isActive(threadId)).toBe(native)
      },
    })))
  })

  it('defaults only the lineage filter for peer thread lists and keeps projectless chats opt-in', async () => {
    const harness = createRpcHarness()
    const root = makeTempDir('codex-peer-list-root-')
    const chatDir = makeTempDir('codex-peer-list-chat-')
    const upstream = vi.fn(async (method: string, _params: unknown) => {
      expect(method).toBe('thread/list')
      return { data: [{ id: 'chat', cwd: chatDir }] }
    })
    const ctx: CodexRpcContext = {
      ...harness.ctx,
      callUpstream: upstream,
      workspaceAuthority: {
        ...harness.ctx.workspaceAuthority,
        includeProjectless: true,
        readWorkspaceAuthority: async () => ({ projectIds: new Set<string>(), roots: [root] }),
      } as unknown as CodexWorkspaceAuthorityService,
    }
    const dispatched = () => dispatchCodexRpcCall(
      ctx, 'conn-1', { method: 'thread/list', params: {} }, harness.assertCurrent, { authorized: false },
    )
    expect(await dispatched()).toMatchObject({ data: [{ id: 'chat', cwd: chatDir }] })
    expect(upstream.mock.calls[0]?.[1]).toMatchObject({
      sourceKinds: ['cli', 'vscode', 'exec', 'appServer', 'unknown'],
    })
    expect(upstream.mock.calls[0]?.[1]).not.toHaveProperty('useStateDbOnly')
    expect(await dispatchCodexRpcCall(
      ctx, 'conn-1', { method: 'thread/list', params: { sourceKinds: ['vscode'], useStateDbOnly: true } },
      harness.assertCurrent, { authorized: false },
    )).toMatchObject({ data: [] })
    expect(upstream.mock.calls[1]?.[1]).toMatchObject({ sourceKinds: ['vscode'], useStateDbOnly: true })
    // The full default lineage set is equivalent to omitting the filter, so
    // clients that always send it keep the projectless opt-in.
    expect(await dispatchCodexRpcCall(
      ctx, 'conn-1',
      { method: 'thread/list', params: { sourceKinds: ['cli', 'vscode', 'exec', 'appServer', 'unknown'] } },
      harness.assertCurrent, { authorized: false },
    )).toMatchObject({ data: [{ id: 'chat', cwd: chatDir }] })
    expect(await dispatchCodexRpcCall(
      ctx, 'conn-1', { method: 'thread/list', params: { sourceKinds: ['vscode'] } },
      harness.assertCurrent, { authorized: false },
    )).toMatchObject({ data: [] })
  })

  it('withdraws only its own filled lineage default when an older server rejects it', async () => {
    const harness = createRpcHarness()
    const root = makeTempDir('codex-peer-list-degraded-root-')
    // Production ctx.callUpstream surfaces plugin RpcErrors (domain maps
    // App Server errors via mapAppServerError); mock that exact shape.
    const upstream = vi.fn(async (_method: string, params: unknown) => {
      if ((params as Record<string, unknown>).sourceKinds !== undefined) {
        throw new RpcError('CODEX_UPSTREAM_ERROR', 'unknown source kind')
      }
      return { data: [{ id: 'chat', cwd: root }] }
    })
    const ctx: CodexRpcContext = {
      ...harness.ctx,
      callUpstream: upstream,
      workspaceAuthority: {
        ...harness.ctx.workspaceAuthority,
        readWorkspaceAuthority: async () => ({ projectIds: new Set<string>(), roots: [root] }),
      } as unknown as CodexWorkspaceAuthorityService,
    }
    const dispatch = (params: Record<string, unknown>) => dispatchCodexRpcCall(
      ctx, 'conn-1', { method: 'thread/list', params }, harness.assertCurrent, { authorized: false },
    )
    // Omitted lineage: the handler filled it, so it may withdraw it —
    // retrying with exactly the caller's original params.
    expect(await dispatch({})).toMatchObject({ data: [{ id: 'chat', cwd: root }] })
    expect(upstream.mock.calls.map(([, params]) => (params as Record<string, unknown>).sourceKinds !== undefined))
      .toEqual([true, false])
    expect(upstream.mock.calls[1]?.[1]).toEqual({})
    // Explicit lineage is the caller's choice: rejection propagates untouched.
    upstream.mockClear()
    await expect(dispatch({ sourceKinds: ['vscode'] })).rejects.toMatchObject({ code: 'CODEX_UPSTREAM_ERROR' })
    expect(upstream).toHaveBeenCalledTimes(1)
    // Non-upstream rejections never trigger withdrawal.
    upstream.mockClear()
    upstream.mockImplementation(async () => { throw new RpcError('CODEX_REQUEST_TIMEOUT', 'slow') })
    await expect(dispatch({})).rejects.toMatchObject({ code: 'CODEX_REQUEST_TIMEOUT' })
    expect(upstream).toHaveBeenCalledTimes(1)
  })

  it('rejects thread write RPCs and never submits upstream writes when connection closes right after authorizeThread', async () => {
    const writeCalls: Array<{ method: AllowedCodexAppMethod; params: Record<string, unknown> }> = [
      { method: 'turn/start', params: { threadId: 'thr-1', input: [{ type: 'text', text: 'hello' }] } },
      { method: 'turn/steer', params: { threadId: 'thr-1', input: [{ type: 'text', text: 'steer' }], expectedTurnId: 'turn-1' } },
      { method: 'turn/interrupt', params: { threadId: 'thr-1', turnId: 'turn-1' } },
      { method: 'thread/name/set', params: { threadId: 'thr-1', name: 'Renamed' } },
      { method: 'thread/archive', params: { threadId: 'thr-1' } },
      { method: 'thread/unarchive', params: { threadId: 'thr-1' } },
      { method: 'thread/goal/set', params: { threadId: 'thr-1', objective: 'Ship fix', origin: 'user' } },
      { method: 'thread/goal/clear', params: { threadId: 'thr-1', origin: 'user' } },
      { method: 'thread/fork', params: { threadId: 'thr-1' } },
      { method: 'thread/resume', params: { threadId: 'thr-1' } },
      { method: 'thread/resume', params: { threadId: 'thr-1', permissionPreset: 'danger-full-access' } },
    ]

    for (const call of writeCalls) {
      // Check #1 is dispatchCodexRpcCall entry; check #2 is inside authorizeThread.
      // Disconnecting right after check #2 simulates a disconnect in the microtask
      // window between authorizeThread resolving and the write handler resuming.
      const harness = createRpcHarness({ disconnectAfterAuthChecks: 2 })
      await expect(
        dispatchCodexRpcCall(harness.ctx, 'conn-1', call, harness.assertCurrent, { authorized: false }),
      ).rejects.toMatchObject({ code: 'CODEX_CONNECTION_CLOSED' })
      expect(harness.upstreamCalls, `${call.method} must not submit upstream after disconnect`).toEqual([])
      expect(harness.approvalsAndTurns.hasTurnOwner('thr-1'), `${call.method} must not retain turn ownership`).toBe(false)
    }
  })

  it('rejects thread/start when connection closes during workspace path authorization', async () => {
    const harness = createRpcHarness()
    await expect(
      dispatchCodexRpcCall(
        harness.ctx,
        'conn-1',
        { method: 'thread/start', params: { cwd: harness.root } },
        harness.assertCurrent,
        { authorized: false },
      ),
    ).rejects.toMatchObject({ code: 'CODEX_CONNECTION_CLOSED' })
    expect(harness.upstreamCalls).toEqual([])
  })

  it('rolls back turn claims and reports CODEX_CONNECTION_CLOSED when connection drops during failing upstream write', async () => {
    const failingWriteCalls: Array<{ method: AllowedCodexAppMethod; params: Record<string, unknown> }> = [
      { method: 'turn/start', params: { threadId: 'thr-1', input: [{ type: 'text', text: 'hello' }] } },
      { method: 'turn/steer', params: { threadId: 'thr-1', input: [{ type: 'text', text: 'steer' }], expectedTurnId: 'turn-1' } },
      { method: 'turn/interrupt', params: { threadId: 'thr-1', turnId: 'turn-1' } },
      { method: 'thread/name/set', params: { threadId: 'thr-1', name: 'Renamed' } },
      { method: 'thread/fork', params: { threadId: 'thr-1' } },
    ]

    for (const call of failingWriteCalls) {
      const harness = createRpcHarness({ upstreamErrorCode: 'CODEX_UPSTREAM_ERROR' })
      await expect(
        dispatchCodexRpcCall(harness.ctx, 'conn-1', call, harness.assertCurrent, { authorized: false }),
      ).rejects.toMatchObject({ code: 'CODEX_CONNECTION_CLOSED' })
      expect(harness.approvalsAndTurns.hasTurnOwner('thr-1')).toBe(false)
    }
  })

  it('does not retain an active thread when turn/start times out after disconnect', async () => {
    const harness = createRpcHarness({ upstreamErrorCode: 'CODEX_REQUEST_TIMEOUT' })
    const params = { threadId: 'thr-1', input: [{ type: 'text', text: 'hello' }] }
    await expect(
      dispatchCodexRpcCall(harness.ctx, 'conn-1', { method: 'turn/start', params }, harness.assertCurrent, { authorized: false }),
    ).rejects.toMatchObject({ code: 'CODEX_CONNECTION_CLOSED' })
    expect(harness.ctx.threadLifecycle.isActive(params.threadId)).toBe(false)
    expect(harness.approvalsAndTurns.hasTurnOwner(params.threadId)).toBe(false)
  })

  it('rejects end-to-end CodexRemoteDomain thread writes when the peer disconnects during authorization', async () => {
    const root = makeTempDir('codex-domain-disconnect-')
    let releaseRead!: () => void
    const readInFlight = new Promise<void>(resolve => {
      releaseRead = resolve
    })
    let resumeRead!: () => void
    const upstreamWrites: string[] = []

    const fakeAppServer: CodexAppServerLike = {
      start: async () => undefined,
      close: async () => undefined,
      isReady: () => true,
      call: async (method: string) => {
        if (method === 'account/read') {
          return { account: { type: 'chatgpt' }, requiresOpenaiAuth: false }
        }
        if (method === 'project/list') {
          return { data: [{ id: 'proj-1', name: 'Repo', roots: [{ path: root }] }], nextCursor: null }
        }
        if (method === 'thread/read') {
          releaseRead()
          await new Promise<void>(resolve => { resumeRead = resolve })
          return { thread: { id: 'thr-1', cwd: root } }
        }
        upstreamWrites.push(method)
        return { ok: true }
      },
      respond: async () => undefined,
      respondError: async () => undefined,
      onInbound: () => () => undefined,
      onUnavailable: () => () => undefined,
    }

    const domain = new CodexRemoteDomain(
      { enabled: true, binary: 'codex' },
      createLogger(),
      () => fakeAppServer,
    )
    await domain.start()
    try {
      const peer = domain.createPeer(
        { connectionId: 'conn-1', peerDeviceId: 'dev-1', peerName: 'Test Peer' } as never,
        async () => undefined,
      )!
      const writePromise = peer.call({
        method: 'turn/start',
        params: { threadId: 'thr-1', input: [{ type: 'text', text: 'do not submit' }] },
      })
      await readInFlight
      await domain.detachPeer('conn-1')
      resumeRead()
      await expect(writePromise).rejects.toMatchObject({ code: 'CODEX_CONNECTION_CLOSED' })
      expect(upstreamWrites).toEqual([])
    } finally {
      await domain.close()
    }
  })
})
