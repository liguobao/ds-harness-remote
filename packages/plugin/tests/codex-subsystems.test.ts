import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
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
      getPermissionPreset: () => undefined,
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
