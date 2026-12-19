import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { ClientAttentionFollow } from '../src/client-attention.js'
import { ClientModeRuntime } from '../src/client-runtime.js'
import type { ConnectedRemote, RemoteHostFeatures } from '../src/client-runtime-contract.js'
import type { ResolvedConfig } from '../src/config.js'
import { IdentityStore } from '../src/identity-store.js'
import type { SafeLogger } from '../src/logging.js'
import { ClientServerApi } from '../src/server-api.js'

const directories: string[] = []

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

function logger(): SafeLogger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as SafeLogger
}

function digest(revision: number) {
  return {
    revision,
    pendingApprovals: 0,
    pendingQuestions: 0,
    runningSessions: 0,
    completedUnread: 1,
    urgentKind: 'turn_completed' as const,
    urgency: 'silent' as const,
    updatedAt: revision,
  }
}

function item(overrides: Record<string, unknown> = {}) {
  return {
    id: 'item-1',
    backend: 'harness' as const,
    mode: 'agent' as const,
    sessionId: 'sess-1',
    sessionTitle: 'Fix login',
    status: 'completed_unread' as const,
    updatedAt: 1,
    ...overrides,
  }
}

function features(attentionInbox: boolean): RemoteHostFeatures {
  return {
    commandList: true,
    terminal: false,
    remoteGateway: true,
    codex: false,
    cursor: false,
    antigravity: false,
    opencode: false,
    pluginRoute: false,
    ...(attentionInbox ? { attentionInbox: true } : {}),
  }
}

function createCore(initial: unknown) {
  const listeners = new Set<(envelope: { event: string; data: unknown }) => void>()
  const rpc = vi.fn(async (method: string) => {
    if (method === 'attention.follow') {
      if (initial instanceof Error) throw initial
      return initial
    }
    if (method === 'attention.unfollow') return {}
    if (method === 'attention.ackUnread') return { ok: true, revision: 2 }
    throw new Error(method)
  })
  return {
    rpc,
    onEvent: (handler: (envelope: { event: string; data: unknown }) => void) => {
      listeners.add(handler)
      return () => { listeners.delete(handler) }
    },
    emit(data: unknown) {
      for (const listener of listeners) listener({ event: 'attention.follow.event', data })
    },
  }
}

function remote(core: ReturnType<typeof createCore>, attentionInbox = true, deviceId = 'host-a'): ConnectedRemote {
  return {
    client: core as never,
    target: { deviceId, name: 'Host A' } as ConnectedRemote['target'],
    transport: {} as ConnectedRemote['transport'],
    features: features(attentionInbox),
    progressRunId: 1,
  }
}

describe('ClientAttentionFollow', () => {
  it('follows only advertised attention.inbox.v1 hosts and publishes a sanitized inbox', async () => {
    const core = createCore({
      revision: 1,
      digest: digest(1),
      items: [item({ summary: 'tests passed' })],
    })
    const follow = new ClientAttentionFollow(logger())
    follow.sync(remote(core, false))
    expect(core.rpc).not.toHaveBeenCalled()
    expect(follow.snapshot()).toBeUndefined()

    follow.sync(remote(core))
    await vi.waitFor(() => { expect(follow.snapshot()).toMatchObject({ hostId: 'host-a', revision: 1 }) })
    expect(core.rpc).toHaveBeenCalledWith('attention.follow', { enabled: true }, expect.anything(), undefined)
    expect(follow.snapshot()).toEqual({
      hostId: 'host-a',
      revision: 1,
      items: [{
        id: 'item-1',
        backend: 'harness',
        mode: 'agent',
        sessionId: 'sess-1',
        sessionTitle: 'Fix login',
        status: 'completed_unread',
        summary: 'tests passed',
        updatedAt: 1,
      }],
    })
    expect(JSON.stringify(follow.snapshot())).not.toContain('digest')

    core.emit({
      type: 'upsert',
      revision: 2,
      digest: digest(2),
      item: item({ id: 'item-2', sessionId: 'sess-2', status: 'failed_unread', updatedAt: 2 }),
    })
    expect(follow.snapshot()?.revision).toBe(2)
    expect(follow.snapshot()?.items.map(row => row.id)).toEqual(['item-2', 'item-1'])

    core.emit({ type: 'snapshot', revision: 3, digest: { plaintext: true }, items: [] })
    expect(follow.snapshot()?.revision).toBe(2)

    await expect(follow.ackUnread(['item-2'])).resolves.toEqual({ ok: true })
    expect(core.rpc).toHaveBeenCalledWith('attention.ackUnread', { itemIds: ['item-2'] }, undefined, undefined)

    follow.stop()
    expect(follow.snapshot()).toBeUndefined()
    await vi.waitFor(() => { expect(core.rpc).toHaveBeenCalledWith('attention.unfollow', {}, undefined, undefined) })
    await expect(follow.ackUnread(['item-2'])).rejects.toMatchObject({ code: 'REMOTE_NOT_CONNECTED' })
  })

  it('retries a failed follow and clears the published inbox when the connection drops', async () => {
    vi.useFakeTimers()
    const core = createCore(new Error('follow failed'))
    const follow = new ClientAttentionFollow(logger())
    follow.sync(remote(core))
    await Promise.resolve()
    await Promise.resolve()
    expect(follow.snapshot()).toBeUndefined()
    expect(core.rpc.mock.calls.filter(call => call[0] === 'attention.follow')).toHaveLength(1)

    core.rpc.mockImplementation(async (method: string) => {
      if (method === 'attention.follow') return { revision: 1, digest: digest(1), items: [item()] }
      if (method === 'attention.unfollow') return {}
      return { ok: true, revision: 2 }
    })
    await vi.advanceTimersByTimeAsync(2_000)
    await vi.waitFor(() => { expect(follow.snapshot()?.revision).toBe(1) })

    follow.sync(undefined)
    expect(follow.snapshot()).toBeUndefined()
  })

  it('keeps a handshake upsert that arrives before the follow snapshot is applied', async () => {
    let releaseFollow: ((value: unknown) => void) | undefined
    const listeners = new Set<(envelope: { event: string; data: unknown }) => void>()
    const core = {
      rpc: vi.fn(async (method: string) => {
        if (method === 'attention.follow') {
          return await new Promise(resolve => { releaseFollow = resolve })
        }
        if (method === 'attention.unfollow') return {}
        throw new Error(method)
      }),
      onEvent: (handler: (envelope: { event: string; data: unknown }) => void) => {
        listeners.add(handler)
        return () => { listeners.delete(handler) }
      },
      emit(data: unknown) {
        for (const listener of listeners) listener({ event: 'attention.follow.event', data })
      },
    }
    const follow = new ClientAttentionFollow(logger())
    follow.sync(remote(core as never))
    await vi.waitFor(() => { expect(releaseFollow).toEqual(expect.any(Function)) })
    core.emit({
      type: 'upsert',
      revision: 2,
      digest: digest(2),
      item: item({ id: 'new-2', sessionId: 'sess-2', updatedAt: 2 }),
    })
    releaseFollow!({
      revision: 1,
      digest: digest(1),
      items: [item({ id: 'old-1' })],
    })
    await vi.waitFor(() => { expect(follow.snapshot()?.revision).toBe(2) })
    expect(follow.snapshot()?.items.map(row => row.id)).toEqual(['new-2', 'old-1'])
  })
})

describe('attention.ackUnread control route', () => {
  it('fail-closes invalid acknowledgements and refuses ack without a live follow', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-attention-ack-'))
    directories.push(directory)
    const runtime = new ClientModeRuntime(
      config(),
      new IdentityStore({ directory }),
      { bindIdentity: vi.fn() } as unknown as ClientServerApi,
      gatewayWithCarrier(),
      logger(),
    )
    const signal = new AbortController().signal
    await runScenarios([
      {
        name: 'rejects extra fields and empty item ids',
        run: async () => {
          await expect(runtime.handleControl('attention.ackUnread', { itemIds: [''], extra: true }, signal))
            .resolves.toMatchObject({ ok: false, error: { details: { remoteCode: 'INVALID_MESSAGE' } } })
          await expect(runtime.handleControl('attention.ackUnread', { itemIds: [''] }, signal))
            .resolves.toMatchObject({ ok: false, error: { details: { remoteCode: 'INVALID_MESSAGE' } } })
        },
      },
      {
        name: 'valid ack fails closed when no remote follow is active',
        run: async () => {
          await expect(runtime.handleControl('attention.ackUnread', { itemIds: ['item-1'] }, signal))
            .resolves.toMatchObject({ ok: false, error: { details: { remoteCode: 'REMOTE_NOT_CONNECTED' } } })
        },
      },
    ])
  })
})

function config(): ResolvedConfig {
  return {
    modelShare: { enabled: true },
    terminal: { enabled: false },
    httpServerAllowlist: [],
    remoteRpcAllowlist: [],
    sidebar: { entry: 'standard' },
    loopback: { ports: [] },
    enabled: true,
    role: 'both',
    serverUrl: 'https://dsh.r2049.cn',
    deviceName: 'Local Harness',
    forceRelay: false,
    rotatePinnedPeerKey: false,
    logLevel: 'error',
    reconnect: { enabled: true, initialDelayMs: 100, maxDelayMs: 1_000, jitter: 0 },
    codex: { enabled: false, binary: 'codex' },
    cursor: { enabled: false, binary: 'agent' },
  }
}

function gatewayWithCarrier() {
  const open = vi.fn(async () => (async function* () {})())
  return {
    invoke: vi.fn(async () => undefined),
    stream: vi.fn(async () => (async function* () {})()),
    dispatchRpc: vi.fn(async () => ({ ok: true as const })),
    openWireStream: open,
    wireStream: {
      open,
      failure: () => ({ code: 'internal', message: 'failed', details: {} }),
    },
  }
}
