import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DetachedApprovalBudget } from '../src/detached-approval-budget.js'
import { SafeLogger } from '../src/logging.js'
import { RpcError } from '../src/safe-error.js'
import { CODEX_THREAD_UNMATERIALIZED, type CodexAppServerLike } from '../src/codex/app-server.js'
import { CodexApprovalTurnCoordinator } from '../src/codex/approval-turn-coordinator.js'
import { CodexFrameBuffer } from '../src/codex/frame-buffer.js'
import { CodexHistoryReader } from '../src/codex/history-reader.js'
import type { CodexPeerBridge } from '../src/codex/peer-bridge.js'
import { CodexWorkspaceAuthorityService } from '../src/codex/workspace-authority.js'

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
