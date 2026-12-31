import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { describe, expect, it, vi } from 'vitest'
import {
  AcpVirtualHarness,
  discoverAcpVirtualWorkspaces,
  acpCwdWorkspaceId,
  type AcpClientLike,
} from '../src/acp/virtual-harness.js'
import { ACP_CATALOG_BACKENDS } from '../src/acp/virtual-catalog.js'
import { AcpSessionHistoryCache, MAX_ACP_CACHED_EVENTS_PER_SESSION } from '../src/session-history-cache.js'
import { utf8JsonByteLength, VIRTUAL_HISTORY_MAX_BYTES, VIRTUAL_HISTORY_MAX_MESSAGES } from '../src/virtual-history-pagination.js'
import {
  createRpcResponse,
  encodeMessage,
  MAX_SECURE_MESSAGE_BYTES,
  SecureMessageCodec,
  type AcpSessionArchivedData,
  type AgentAcpFrameData,
} from '@ds-harness-remote/protocol'

type AgentAcpClientLike = AcpClientLike

function fakeAcp() {
  return {
    createSession: vi.fn(async (cwd: string) => ({ sessionId: 'acp_1', cwd })),
    listSessions: vi.fn(async () => [{ conversationId: 'remote-history', title: 'Remote history', createdAt: 1, updatedAt: 2 }]),
    prompt: vi.fn(async () => ({})),
    cancel: vi.fn(async () => ({})),
    listDirectory: vi.fn(async (path: string) => ({
      path,
      home: path,
      crumbs: [{ name: 'repo', path, hidden: false }],
      entries: [],
      truncated: false,
    })),
    openStream: vi.fn(async () => ({ close: async () => undefined })),
    respond: vi.fn(async () => ({})),
  }
}

describe('AcpVirtualHarness', () => {
  it('keeps confirmed workspace and session moves across refreshes for every ACP backend', async () => {
    await runScenarios([...ACP_CATALOG_BACKENDS, 'custom-test'].map(backend => ({
      name: backend,
      run: async () => {
        const client = {
          ...fakeAcp(),
          listWorkspaces: vi.fn(async () => [{ path: '/a' }, { path: '/b' }]),
          listSessions: vi.fn(async (_path: string) => [
            { conversationId: 'older', title: 'A', createdAt: 1, updatedAt: 2 },
            { conversationId: 'newer', title: 'B', createdAt: 2, updatedAt: 3 },
          ]),
          reorderWorkspaces: vi.fn(async (_backend: string, paths: string[]) => paths),
        }
        const orders = new Map<string, string[]>()
        const create = () => new AcpVirtualHarness(client, { deviceId: 'host', name: 'Host' }, backend, undefined, undefined, orders)
        const target = create()
        const signal = new AbortController().signal
        const a = acpCwdWorkspaceId('/a', backend)
        const b = acpCwdWorkspaceId('/b', backend)
        const move = (beforeWorkspaceId?: string) => target.dispatch('workspace/insertBefore',
          { args: { request: { workspaceId: b, beforeWorkspaceId } } }, signal)
        try {
          const selected = await target.selectWorkspace(b)
          const [newer, older] = selected.sessionIds
          const feed = (await target.open('workspace/follow', { args: {} }, signal))[Symbol.asyncIterator]()
          await expect(feed.next()).resolves.toMatchObject({ value: { type: 'baseline', value: { items: [{ workspaceId: a }, { workspaceId: b }] } } })
          await expect(move('absent')).resolves.toMatchObject({ ok: false })
          await expect(move(b)).resolves.toMatchObject({ ok: true, value: { workspaceIds: [a, b] } })
          expect(client.reorderWorkspaces).not.toHaveBeenCalled()
          client.reorderWorkspaces.mockRejectedValueOnce(new Error('refused'))
          await expect(move(a)).resolves.toMatchObject({ ok: false })
          client.reorderWorkspaces.mockResolvedValueOnce(['/a', '/b'])
          await expect(move(a)).resolves.toMatchObject({ ok: false })
          expect((await target.workspaces()).map(item => item.workspaceId)).toEqual([a, b])
          await expect(move(a)).resolves.toMatchObject({ ok: true, value: { workspaceIds: [b, a] } })
          expect(client.reorderWorkspaces).toHaveBeenLastCalledWith(backend, ['/b', '/a'], signal)
          await expect(feed.next()).resolves.toMatchObject({ value: { type: 'order', workspaceIds: [b, a] } })
          const sessionMove = (workspaceId: string) => target.dispatch('workspace/insertSessionBefore', {
            args: { request: { workspaceId, sessionId: older, beforeSessionId: newer } },
          }, signal)
          await expect(sessionMove(a)).resolves.toMatchObject({ ok: false })
          await expect(sessionMove(b)).resolves.toMatchObject({ ok: true, value: { workspace: { sessionIds: [older, newer] } } })
          await target.dispatch('session/list', { args: {} }, signal)
          expect((await target.workspaces())[0]).toMatchObject({ workspaceId: b, sessionIds: [older, newer] })
          expect(client.createSession).not.toHaveBeenCalled()
          expect(client.listSessions.mock.calls.every(([path]) => path === '/b')).toBe(true)
          await target.close()
          const reopened = create()
          try {
            expect((await reopened.selectWorkspace(b)).sessionIds).toEqual([older, newer])
          } finally { await reopened.close() }
        } finally { await target.close() }
      },
    })))
  })

  it('recovers delayed ACP titles without stale catalog reads replacing newer metadata', async () => {
    await runScenarios(['delayed catalog', 'live rename', 'workspace refresh', 'manual rename', 'closed projection', 'retry exhausted', 'read timeout'].map(name => ({ name, run: async () => {
      vi.useFakeTimers()
      const catalog = (title: string) => [{ conversationId: 'remote-history', title, createdAt: 1, updatedAt: 2 }]
      const placeholder = 'New session - 2026-10-18T14:29:07.000Z'
      let onFrame!: (frame: AgentAcpFrameData) => void
      let resolveRead!: (items: ReturnType<typeof catalog>) => void
      let readSignal: AbortSignal | undefined
      const listSessions = vi.fn(async (_path: string, _backend?: string, _limit?: number, _signal?: AbortSignal) => catalog('Native title'))
        .mockResolvedValueOnce(catalog(placeholder))
        .mockImplementationOnce((_path, _backend, _limit, signal) => {
          readSignal = signal
          return new Promise(resolve => { resolveRead = resolve })
        })
      const client = { ...fakeAcp(), listSessions,
        openStream: vi.fn(async (_id: string, handler: typeof onFrame) => { onFrame = handler; return { close: async () => undefined } }),
      }
      const target = new AcpVirtualHarness(client, { deviceId: 'host', name: 'Host' }, 'opencode')
      const signal = new AbortController().signal
      const request = { sessionId: 'opencode:remote-history' }
      const emit = (update: Record<string, unknown>) => onFrame({ frame: { method: 'session/update', params: { sessionId: 'remote-history', update } } } as AgentAcpFrameData)
      const projection = () => target.dispatch('session/projections', { args: { request } }, signal)
      try {
        await target.selectOrCreateWorkspace('/test')
        await target.dispatch('session/prompt', { args: { request: { ...request, content: [{ type: 'text', text: 'First request' }] } } }, signal)
        const rediscovery = name === 'workspace refresh' ? target.dispatch('session/list', { args: {} }, signal) : undefined
        if (!rediscovery) emit({ sessionUpdate: 'prompt_completed' })
        expect(await projection()).toMatchObject({ ok: true, value: { values: { title: 'First request' } } })
        expect(listSessions).toHaveBeenCalledTimes(2)
        if (name === 'live rename' || name === 'workspace refresh') emit({ sessionUpdate: 'session_info_update', title: 'Live title' })
        if (name === 'manual rename') await target.dispatch('session/rename', { args: { request: { ...request, title: 'Manual title' } } }, signal)
        if (name === 'closed projection') {
          await target.close()
          expect(readSignal?.aborted).toBe(true)
        }
        if (name === 'retry exhausted') listSessions.mockResolvedValue(catalog(placeholder))
        if (name !== 'read timeout') resolveRead(catalog(name === 'delayed catalog' || name === 'retry exhausted' ? placeholder : 'Stale title'))
        await rediscovery
        await vi.advanceTimersByTimeAsync(20_000)
        if (name === 'read timeout') {
          expect(readSignal?.aborted).toBe(true)
          resolveRead(catalog('Late title'))
          await vi.advanceTimersByTimeAsync(0)
        }
        if (name !== 'closed projection') {
          const title = name === 'live rename' || name === 'workspace refresh' ? 'Live title' : name === 'manual rename' ? 'Manual title'
            : name === 'retry exhausted' || name === 'read timeout' ? 'First request' : 'Native title'
          expect(await projection()).toMatchObject({ ok: true, value: { values: { title } } })
        }
        expect(listSessions).toHaveBeenCalledTimes(name === 'delayed catalog' ? 3 : name === 'retry exhausted' ? 6 : 2)
        expect(vi.getTimerCount()).toBe(0)
      } finally { await target.close(); vi.useRealTimers() }
    } })))
  })

  it('restores OpenCode title metadata from history and accepts only its own live updates', async () => {
    await runScenarios(['New session - 2026-10-18T14:29:07.000Z', 'Native title'].map(title => ({ name: title, run: async () => {
      const client = { ...fakeAcp(),
        listSessions: vi.fn(async () => [{ conversationId: 'remote-history', title, createdAt: 1, updatedAt: 2 }]),
        loadSessionHistory: vi.fn(async () => ['Original request', 'Later request'].map((text, seq) => ({ type: 'event', event: {
          type: 'user/message', seq, time: 0, data: { content: [{ type: 'text', text }] },
        } }))),
        openStream: vi.fn(async (_id: string, handler: (frame: AgentAcpFrameData) => void) => { onFrame = handler; return { close: async () => undefined } }),
      }
      let onFrame!: (frame: AgentAcpFrameData) => void
      const target = new AcpVirtualHarness(client, { deviceId: 'host', name: 'Host' }, 'opencode')
      const controller = new AbortController()
      const request = { sessionId: 'opencode:remote-history' }
      const projection = () => target.dispatch('session/projections', { args: { request } }, controller.signal)
      let iterator: AsyncIterator<unknown> | undefined
      try {
        await target.selectOrCreateWorkspace('/test')
        const stream = await target.open('session/follow', { args: { request } }, controller.signal)
        iterator = stream[Symbol.asyncIterator]()
        const expected = title === 'Native title' ? title : 'Original request'
        expect((await iterator.next()).value).toMatchObject({ type: 'snapshot', projections: { values: { title: expected } } })
        // A stale placeholder catalog cannot overwrite the recovered title.
        await target.dispatch('session/list', { args: {} }, controller.signal)
        expect(await projection()).toMatchObject({ ok: true, value: { values: { title: expected } } })
        for (const [sessionId, update] of [
          ['other', { sessionUpdate: 'session_info_update', title: 'Other session' }],
          ['remote-history', { sessionUpdate: 'session_info_update', _meta: { retry: true } }],
        ] as const) onFrame({ frame: { method: 'session/update', params: { sessionId, update } } } as AgentAcpFrameData)
        expect(await projection()).toMatchObject({ ok: true, value: { values: { title: expected } } })
        onFrame({ frame: { method: 'session/update', params: { sessionId: 'remote-history', update: { sessionUpdate: 'session_info_update', title: 'Confirmed title' } } } } as AgentAcpFrameData)
        expect(await projection()).toMatchObject({ ok: true, value: { values: { title: 'Confirmed title' } } })
      } finally { controller.abort(); await iterator?.return?.(); await target.close() }
    } })))
  })

  it('requires exact registered session identities for model reads and changes', async () => {
    await runScenarios([
      { id: 'opencode:remote-history', nativeId: 'remote-history' },
      { id: 'other-history', nativeId: 'other-history' },
      { id: 'history' },
      { id: 'opencode:missing' },
      { id: 'claude:remote-history' },
    ].map(scenario => ({ name: scenario.id, run: async () => {
      const current = { provider: 'opencode', model: 'host/a' }
      const selected = { provider: 'opencode', model: 'host/b' }
      const client = { ...fakeAcp(),
        listSessions: vi.fn(async () => ['remote-history', 'other-history'].map(conversationId => ({ conversationId, title: conversationId, createdAt: 1, updatedAt: 2 }))),
        sessionModels: vi.fn(async () => ({ current, routable: true, failures: [],
          groups: [{ id: 'opencode', name: 'OpenCode', models: [{ id: 'host/a', name: 'A' }, { id: 'host/b', name: 'B' }] }] })),
        selectModel: vi.fn(async () => selected),
      }
      const target = new AcpVirtualHarness(client, { deviceId: 'host', name: 'Host' }, 'opencode')
      const signal = new AbortController().signal
      try {
        await target.selectOrCreateWorkspace('/test')
        const request = { sessionId: scenario.id, ...selected }
        const models = await target.dispatch('session/models', { args: { request } }, signal)
        const selection = await target.dispatch('session/selectModel', { args: { request } }, signal)
        if (scenario.nativeId) {
          expect(models).toMatchObject({ ok: true, value: { current } })
          expect(selection).toMatchObject({ ok: true, value: { selected } })
          expect(client.sessionModels).toHaveBeenCalledWith(scenario.nativeId, 'opencode')
          expect(client.selectModel).toHaveBeenCalledTimes(1)
          expect(client.selectModel).toHaveBeenCalledWith(scenario.nativeId, 'opencode', selected)
        } else {
          expect(models).toMatchObject({ ok: false, error: { code: 'session-not-found' } })
          expect(selection).toMatchObject({ ok: false, error: { code: 'session-not-found' } })
          expect(client.sessionModels).not.toHaveBeenCalled()
          expect(client.selectModel).not.toHaveBeenCalled()
        }
      } finally { await target.close() }
    } })))
  })

  it('prefers exact model IDs and rejects ambiguous aliases before upstream mutation', async () => {
    await runScenarios([
      { model: 'openrouter/anthropic/sonnet', expected: 'openrouter/anthropic/sonnet' },
      { model: 'anthropic/sonnet', expected: 'anthropic/sonnet' },
      { model: 'haiku', expected: 'vendor/haiku' },
      { model: 'router/vendor/haiku', expected: 'vendor/haiku' },
      { model: 'sonnet' },
      { model: 'router/openrouter/anthropic/sonnet' },
      { model: 'missing' },
    ].map(scenario => ({ name: scenario.model, run: async () => {
      const client = { ...fakeAcp(),
        sessionModels: vi.fn(async () => ({ current: { provider: 'opencode', model: 'anthropic/sonnet' }, routable: true, failures: [],
          groups: [{ id: 'opencode', name: 'OpenCode', models: ['anthropic/sonnet', 'openrouter/anthropic/sonnet', 'vendor/haiku'].map(id => ({ id, name: id })) }] })),
        selectModel: vi.fn(async (_id: string, _backend: string, selection: { provider: string; model: string }) => selection),
      }
      const target = new AcpVirtualHarness(client, { deviceId: 'host', name: 'Host' }, 'opencode')
      const signal = new AbortController().signal
      try {
        const workspace = await target.selectOrCreateWorkspace('/test')
        const request = { sessionId: workspace.sessionIds[0]!, provider: 'opencode', model: scenario.model }
        const result = await target.dispatch('session/selectModel', { args: { request } }, signal)
        if (scenario.expected) {
          const selected = { provider: 'opencode', model: scenario.expected }
          expect(result).toMatchObject({ ok: true, value: { selected } })
          expect(client.selectModel).toHaveBeenCalledTimes(1)
          expect(client.selectModel).toHaveBeenCalledWith('remote-history', 'opencode', selected)
          expect(await target.dispatch('session/projections', { args: { request } }, signal)).toMatchObject({ ok: true,
            value: { values: { modelSelection: { next: selected } } } })
        } else {
          expect(result).toMatchObject({ ok: false, error: { code: 'model-unavailable' } })
          expect(client.selectModel).not.toHaveBeenCalled()
        }
      } finally { await target.close() }
    } })))
  })

  it('preserves authoritative history failures and permits recovery after retry', async () => {
    await runScenarios((['pi', 'claude', 'opencode'] as const).map(backend => ({ name: backend, run: async () => {
      const client = { ...fakeAcp(), loadSessionHistory: vi.fn(async () => [] as unknown[]) }
      const target = new AcpVirtualHarness(client, { deviceId: 'host', name: 'Host' }, backend)
      const signal = new AbortController().signal
      try {
        const workspace = await target.selectOrCreateWorkspace('/test')
        const request = { sessionId: workspace.sessionIds[0]! }
        for (const endpoint of ['session/history', 'session/page']) {
          client.loadSessionHistory.mockRejectedValueOnce(Object.assign(new Error('History reader is busy'), { code: 'ACP_HISTORY_BUSY' }))
          expect(await target.dispatch(endpoint, { args: { request } }, signal)).toMatchObject({ ok: false, error: { code: 'ACP_HISTORY_BUSY' } })
          expect(await target.dispatch(endpoint, { args: { request } }, signal)).toMatchObject({ ok: true, value: { records: [] } })
        }
        const events = [{ type: 'event', event: { type: 'user/message', seq: 0, time: 1, data: { content: [{ type: 'text', text: 'Saved prompt' }] } } }]
        client.loadSessionHistory.mockResolvedValueOnce(events)
        expect(await target.dispatch('session/history', { args: { request } }, signal)).toMatchObject({ ok: true, value: { records: events } })
      } finally { await target.close() }
    } })))
  })

  it('deduplicates concurrent ACP history hydration across backends and reuses cached history across workspace switches', async () => {
    await runScenarios((['claude', 'hermes', 'kimi', 'copilot', 'opencode', 'pi'] as const).map(backend => ({ name: backend, run: async () => {
      const event = { type: 'event', event: { type: 'user/message', seq: 0, time: 1, data: { content: [{ type: 'text', text: 'Cached project prompt' }] } } }
      let resolveHistory!: (value: unknown[]) => void
      const client = {
        ...fakeAcp(),
        listSessions: vi.fn(async () => [{ conversationId: 's1', cwd: '/repo-a', title: 'Repo A', createdAt: 10, updatedAt: 20 }]),
        loadSessionHistory: vi.fn(() => new Promise<unknown[]>(resolve => { resolveHistory = resolve })),
      }
      const cache = new AcpSessionHistoryCache()
      const signal = new AbortController().signal
      const first = new AcpVirtualHarness(client, { deviceId: 'host', name: 'Host' }, backend, undefined, cache)
      try {
        const workspace = await first.selectWorkspace(`${backend}:cwd:/repo-a`)
        const request = { sessionId: workspace.sessionIds[0]!, address: { sessionId: workspace.sessionIds[0]! } }
        const projections = first.dispatch('session/projections', { args: { request } }, signal)
        const history = first.dispatch('session/history', { args: { request } }, signal)
        const page = first.dispatch('session/page', { args: { request } }, signal)
        expect(client.loadSessionHistory).toHaveBeenCalledTimes(1)
        resolveHistory([event])
        await expect(projections).resolves.toMatchObject({ ok: true })
        await expect(history).resolves.toMatchObject({ ok: true, value: { records: [event] } })
        await expect(page).resolves.toMatchObject({ ok: true, value: { records: [event] } })
        expect(first.openedSessionId).toBe(workspace.sessionIds[0]!)
      } finally {
        await first.close()
      }

      const second = new AcpVirtualHarness(client, { deviceId: 'host', name: 'Host' }, backend, undefined, cache)
      try {
        const workspace = await second.selectWorkspace(`${backend}:cwd:/repo-a`)
        const request = { sessionId: workspace.sessionIds[0]!, address: { sessionId: workspace.sessionIds[0]! } }
        await expect(second.dispatch('session/history', { args: { request } }, signal)).resolves.toMatchObject({
          ok: true,
          value: { records: [event] },
        })
        expect(client.loadSessionHistory).toHaveBeenCalledTimes(1)
      } finally {
        await second.close()
      }
    } })))
  })

  it('reloads ACP history after switching workspaces when the catalog has no update time', async () => {
    const first = { type: 'event', event: { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: 'Hello' }] } } }
    const reply = { type: 'event', event: { type: 'assistant/message', seq: 2, time: 2, data: { content: [{ type: 'text', text: 'Hi' }] } } }
    const client = {
      ...fakeAcp(),
      listSessions: vi.fn(async () => [{ conversationId: 's1', cwd: '/repo-a', title: 'Repo A', createdAt: 0, updatedAt: 0 }]),
      loadSessionHistory: vi.fn().mockResolvedValueOnce([first]).mockResolvedValueOnce([first, reply]),
    }
    const cache = new AcpSessionHistoryCache()
    for (const records of [[first], [first, reply]]) {
      const target = new AcpVirtualHarness(client, { deviceId: 'host', name: 'Host' }, 'claude', undefined, cache)
      try {
        const workspace = await target.selectWorkspace(acpCwdWorkspaceId('/repo-a', 'claude'))
        const sessionId = workspace.sessionIds[0]!
        const request = { sessionId, address: { sessionId } }
        await expect(target.dispatch('session/history', { args: { request } }, new AbortController().signal))
          .resolves.toMatchObject({ ok: true, value: { records } })
      } finally {
        await target.close()
      }
    }
    expect(client.loadSessionHistory).toHaveBeenCalledTimes(2)
  })

  it('commits ACP model projections only after Host confirmation and fails closed on discovery errors', async () => {
    await runScenarios((['cursor', 'claude', 'pi', 'opencode', 'antigravity'] as const).map(backend => ({ name: backend, run: async () => {
      const current = { provider: backend, model: 'host/a' }
      const client = { ...fakeAcp(),
        sessionModels: vi.fn(async () => ({ current, routable: true, failures: [],
          groups: [{ id: backend, name: backend, models: [{ id: 'host/a', name: 'A' }, { id: 'host/b', name: 'B' }] }] })),
        selectModel: vi.fn(async () => { throw new Error('upstream rejected') }),
      }
      const target = new AcpVirtualHarness(client, { deviceId: 'host', name: 'Host' }, backend)
      const signal = new AbortController().signal
      try {
        const workspace = await target.selectOrCreateWorkspace('/test')
        const sessionId = workspace.sessionIds[0]!
        const request = { sessionId, provider: backend, model: 'host/b' }
        expect(await target.dispatch('session/models', { args: { request } }, signal)).toMatchObject({ ok: true, value: { current } })
        expect(await target.dispatch('session/selectModel', { args: { request } }, signal)).toMatchObject({ ok: false })
        expect(client.selectModel).toHaveBeenCalledWith('remote-history', backend, { provider: backend, model: 'host/b' })
        expect(await target.dispatch('session/projections', { args: { request } }, signal)).toMatchObject({ ok: true,
          value: { values: { modelSelection: { next: current } } } })
        client.sessionModels.mockRejectedValueOnce(new Error('catalog failed'))
        expect(await target.dispatch('session/models', { args: { request } }, signal)).toMatchObject({ ok: false })
      } finally { await target.close() }
    } })))
  })

  it('requires native archive confirmation, retains history and applies shared catalog events', async () => {
    let notify!: (data: AcpSessionArchivedData) => void
    const unsubscribe = vi.fn()
    const client = { ...fakeAcp(), supportsArchive: () => true,
      archiveSession: vi.fn(async () => { throw new Error('native rejected') }),
      onSessionArchived: (handler: typeof notify) => { notify = handler; return unsubscribe },
      loadSessionHistory: vi.fn(async () => []),
    }
    const target = new AcpVirtualHarness(client, { deviceId: 'host', name: 'Host' }, 'opencode')
    const signal = new AbortController().signal
    try {
      const workspace = await target.selectOrCreateWorkspace('/test')
      const sessionId = workspace.sessionIds[0]!
      const invoke = (endpoint: string) => target.dispatch(endpoint, { args: { request: { sessionId } } }, signal)
      expect(await invoke('workspace/archiveSession')).toMatchObject({ ok: false })
      expect(workspace.sessionIds).toContain(sessionId)
      client.archiveSession.mockImplementationOnce(async () => undefined as never)
      expect(await invoke('workspace/archiveSession')).toMatchObject({ ok: true, value: { archivedSessionIds: [sessionId] } })
      expect(client.archiveSession).toHaveBeenLastCalledWith('remote-history', 'opencode')
      expect(await invoke('session/history')).toMatchObject({ ok: true })
      notify({ backend: 'opencode', sessionId: 'other', archived: true })
      expect(await target.dispatch('workspace/list', { args: {} }, signal)).toMatchObject({ ok: true,
        value: { archivedSessionIds: [sessionId, 'opencode:other'] } })
    } finally { await target.close() }
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it('keeps a new AGY follow empty and reuses only the requested blank session', async () => {
    const client = { ...fakeAcp(),
      listSessions: vi.fn(async () => [{ conversationId: 'old', title: 'Old history', createdAt: 1, updatedAt: 2 }]),
      loadSessionHistory: vi.fn(async () => [{ type: 'event', event: { type: 'user/message', seq: 0, time: 1, data: {} } }]),
    }
    client.createSession.mockResolvedValue({ sessionId: 'new', cwd: '/test' })
    const target = new AcpVirtualHarness(client, { deviceId: 'host', name: 'Host' }, 'antigravity')
    const workspace = await target.selectOrCreateWorkspace('/test')
    const signal = new AbortController().signal
    const created = await target.dispatch('session/create', { args: { request: { workspaceId: workspace.workspaceId } } }, signal)
    expect(created).toMatchObject({ ok: true, value: { sessionId: 'acp:new' } })
    const stream = await target.open('session/follow', { args: { request: { address: { kind: 'session', sessionId: 'acp:new' } } } }, signal)
    const iterator = stream[Symbol.asyncIterator]()
    expect((await iterator.next()).value).toMatchObject({ type: 'snapshot', header: { id: 'acp:new' }, records: [], cursor: -1 })
    const initialProjection = await target.dispatch('session/projections', { args: { request: { sessionId: 'acp:new' } } }, signal) as {
      ok: true; value: { kind: string; asOfSeq: number }
    }
    expect(initialProjection).toMatchObject({ ok: true, value: { kind: 'sequenced' } })
    expect(initialProjection.value.asOfSeq).toBeGreaterThanOrEqual(0)
    expect(client.loadSessionHistory).not.toHaveBeenCalled()
    const calls = client.createSession.mock.calls.length
    expect(await target.dispatch('session/create', { args: { request: { workspaceId: workspace.workspaceId, sessionId: 'acp:new' } } }, signal))
      .toMatchObject({ ok: true, value: { sessionId: 'acp:new' } })
    expect(client.createSession.mock.calls).toHaveLength(calls)
    expect(await target.dispatch('session/create', { args: { request: { workspaceId: workspace.workspaceId } } }, signal))
      .toMatchObject({ ok: false, error: { code: 'session-already-exists' } })
    await iterator.return?.()
    await target.close()
  })

  it('passes AGY images and exposes attachments only in their own Session', async () => {
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII='
    let onFrame: ((frame: AgentAcpFrameData) => void) | undefined
    const client = { ...fakeAcp(), listSessions: vi.fn(async () => [{ conversationId: 'old', title: 'Old', createdAt: 1, updatedAt: 2 }]),
      openStream: vi.fn(async (_id: string, handler: (frame: AgentAcpFrameData) => void) => { onFrame = handler; return { close: async () => undefined } }),
    }
    const target = new AcpVirtualHarness(client, { deviceId: 'host', name: 'Host' }, 'antigravity')
    const signal = new AbortController().signal
    try {
      const workspace = await target.selectOrCreateWorkspace('/test')
      await target.dispatch('session/create', { args: { request: { workspaceId: workspace.workspaceId } } }, signal)
      expect(await target.dispatch('session/prompt', { args: { request: { sessionId: 'acp:acp_1', content: [{ type: 'image', mediaType: 'image/png', data }] } } }, signal)).toMatchObject({ ok: true })
      expect(client.prompt).toHaveBeenCalledWith('acp_1', '', signal, [{ type: 'image', mimeType: 'image/png', data }], 'antigravity')
      const history = await target.dispatch('session/history', { args: { request: { sessionId: 'acp:acp_1' } } }, signal) as any
      const image = history.value.records.find((entry: any) => entry.event.type === 'user/message').event.data.content[0]
      expect(image).toMatchObject({ type: 'image', attachment: { mediaType: 'image/png', width: 1, height: 1 } })
      expect(await target.dispatch('session/attachment', { args: { request: { sessionId: 'acp:acp_1', attachmentId: image.attachment.attachmentId } } }, signal)).toMatchObject({ ok: true, value: { data } })
      // 0.2.2 clients send the full image reference instead of the bare id.
      expect(await target.dispatch('session/attachment', { args: { request: { sessionId: 'acp:acp_1', attachment: image.attachment } } }, signal)).toMatchObject({ ok: true, value: { data } })
      expect(await target.dispatch('session/attachment', { args: { request: { sessionId: 'acp:old', attachmentId: image.attachment.attachmentId } } }, signal)).toMatchObject({ ok: false })
      onFrame!({ frame: { method: 'session/update', params: { sessionId: 'acp_1', update: { sessionUpdate: 'prompt_completed' } } } } as AgentAcpFrameData)
    } finally { await target.close() }
  })

  it('passes images and exposes attachments in Hermes and Kimi sessions', async () => {
    await runScenarios((['hermes', 'kimi'] as const).map(backend => ({
      name: backend,
      run: async () => {
        const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII='
        let onFrame: ((frame: AgentAcpFrameData) => void) | undefined
        const nativeSessionId = `${backend}_1`
        const publicSessionId = `${backend}:${nativeSessionId}`
        const client = {
          ...fakeAcp(),
          createSession: vi.fn(async (cwd: string) => ({ sessionId: nativeSessionId, cwd })),
          prompt: vi.fn(async () => ({})),
          openStream: vi.fn(async (_id: string, handler: (frame: AgentAcpFrameData) => void) => { onFrame = handler; return { close: async () => undefined } }),
        }
        const target = new AcpVirtualHarness(client, { deviceId: 'host', name: 'Host' }, backend)
        const signal = new AbortController().signal
        try {
          const workspace = await target.selectOrCreateWorkspace('/test')
          await target.dispatch('session/create', { args: { request: { workspaceId: workspace.workspaceId } } }, signal)
          expect(await target.dispatch('session/prompt', { args: { request: { sessionId: publicSessionId, content: [{ type: 'image', mediaType: 'image/png', data }] } } }, signal)).toMatchObject({ ok: true })
          expect(client.prompt).toHaveBeenCalledWith(nativeSessionId, '', signal, [{ type: 'image', mimeType: 'image/png', data }], backend)
          const history = await target.dispatch('session/history', { args: { request: { sessionId: publicSessionId } } }, signal) as any
          const image = history.value.records.find((entry: any) => entry.event.type === 'user/message').event.data.content[0]
          expect(image).toMatchObject({ type: 'image', attachment: { mediaType: 'image/png', width: 1, height: 1 } })
          expect(await target.dispatch('session/attachment', { args: { request: { sessionId: publicSessionId, attachmentId: image.attachment.attachmentId } } }, signal)).toMatchObject({ ok: true, value: { data } })
          onFrame!({ frame: { method: 'session/update', params: { sessionId: nativeSessionId, update: { sessionUpdate: 'prompt_completed' } } } } as AgentAcpFrameData)
        } finally { await target.close() }
      },
    })))
  })

  it('keeps Copilot text-only in Virtual Harness with zero image limits', async () => {
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII='
    const client = {
      ...fakeAcp(),
      createSession: vi.fn(async (cwd: string) => ({ sessionId: 'copilot_1', cwd })),
      prompt: vi.fn(async () => ({})),
    }
    const target = new AcpVirtualHarness(client, { deviceId: 'host', name: 'Host' }, 'copilot')
    const signal = new AbortController().signal
    try {
      const workspace = await target.selectOrCreateWorkspace('/test')
      await target.dispatch('session/create', { args: { request: { workspaceId: workspace.workspaceId } } }, signal)
      const proj = await target.dispatch('session/projections', { args: { request: { sessionId: 'copilot:copilot_1' } } }, signal) as any
      expect(proj.value.values.imageLimits).toEqual({ maxImageBytes: 0, maxImagesPerMessage: 0, mediaTypes: [] })
      const rejected = await target.dispatch('session/prompt', {
        args: { request: { sessionId: 'copilot:copilot_1', content: [{ type: 'image', mediaType: 'image/png', data }] } },
      }, signal)
      expect(rejected).toMatchObject({ ok: false })
      expect(client.prompt).not.toHaveBeenCalled()
    } finally {
      await target.close()
    }
  })

  it('delegates unprojected global surfaces to the Host gateway', async () => {
    const hostCarrier = {
      invoke: vi.fn(async () => undefined),
      dispatch: vi.fn(async (endpoint: string) => ({ ok: true as const, value: { endpoint } })),
      open: vi.fn(async () => (async function* () { yield { type: 'ready' } })()),
    }
    const target = new AcpVirtualHarness(fakeAcp(), { deviceId: 'host-1', name: 'Host' }, 'antigravity', hostCarrier)
    const signal = new AbortController().signal
    await expect(target.dispatch('settings/describe', { args: {} }, signal))
      .resolves.toEqual({ ok: true, value: { endpoint: 'settings/describe' } })
    expect(hostCarrier.dispatch).toHaveBeenCalledWith('settings/describe', { args: {} }, signal)
    const stream = await target.open('account/watch', { args: {} }, signal)
    await expect(stream[Symbol.asyncIterator]().next()).resolves.toEqual({ done: false, value: { type: 'ready' } })
    expect(hostCarrier.open).toHaveBeenCalledWith('account/watch', { args: {} }, signal)
    await target.close()
  })

  it('provides the required native carrier stream baselines', async () => {
    await runScenarios([
      {
        name: 'opens the Session control stream with the required baseline',
        run: async () => {
          const client = fakeAcp()
          const target = new AcpVirtualHarness(client, { deviceId: 'host-1', name: 'Host' })
          const stream = await target.open('session/control', {}, new AbortController().signal)
          const first = await stream[Symbol.asyncIterator]().next()
          expect(first.value).toEqual({ type: 'baseline', value: { projections: {} } })
          await target.close()
        },
      },
      {
        name: 'opens the Workspace follow stream with the native environment baseline',
        run: async () => {
          const client = fakeAcp()
          const target = new AcpVirtualHarness(client, { deviceId: 'host-1', name: 'Host' })
          await target.selectOrCreateWorkspace('/workspace/repo')
          const stream = await target.open('workspace/follow', {}, new AbortController().signal)
          const iterator = stream[Symbol.asyncIterator]()
          const first = await iterator.next()
          expect(first.value).toMatchObject({
            type: 'baseline',
            value: {
              archivedSessionIds: [], pinnedSessionIds: [],
              items: [expect.objectContaining({ defaultEnvironmentId: 'cursor:cwd:%2Fworkspace%2Frepo:environment' })],
              environments: [{
                environmentId: 'cursor:cwd:%2Fworkspace%2Frepo:environment',
                resources: [{ kind: 'dir', path: '/workspace/repo' }],
                createdAt: expect.any(String), updatedAt: expect.any(String),
              }],
            },
          })
          await target.dispatch('workspace/rename', { args: { request: {
            workspaceId: 'cursor:cwd:%2Fworkspace%2Frepo', title: 'Renamed',
          } } }, new AbortController().signal)
          await expect(iterator.next()).resolves.toMatchObject({ value: {
            type: 'environment', environment: {
              environmentId: 'cursor:cwd:%2Fworkspace%2Frepo:environment',
              resources: [{ kind: 'dir', path: '/workspace/repo' }],
            },
          } })
          await expect(iterator.next()).resolves.toMatchObject({ value: {
            type: 'upsert', workspace: {
              defaultEnvironmentId: 'cursor:cwd:%2Fworkspace%2Frepo:environment', title: 'Renamed',
            },
          } })
          await target.close()
        },
      },
      {
        name: 'opens the event stream with the required ready frame',
        run: async () => {
          const client = fakeAcp()
          const target = new AcpVirtualHarness(client, { deviceId: 'host-1', name: 'Host' })
          await target.selectOrCreateWorkspace('/workspace/repo')
          const stream = await target.open('$events', {}, new AbortController().signal)
          const first = await stream[Symbol.asyncIterator]().next()
          expect(first.value).toMatchObject({ type: 'ready', host: { home: '/workspace/repo' } })
          await target.close()
        },
      },
      {
        name: 'answers the background-job roster without a terminal stream failure',
        run: async () => {
          const client = fakeAcp()
          const target = new AcpVirtualHarness(client, { deviceId: 'host-1', name: 'Host' }, 'antigravity')
          const rosterController = new AbortController()
          const roster = await target.open('job/list', { args: { request: { sessionId: 'acp:job' } } }, rosterController.signal)
          const rosterIterator = roster[Symbol.asyncIterator]()
          await expect(rosterIterator.next()).resolves.toEqual({ done: false, value: { type: 'rows', jobs: [] } })
          rosterController.abort()
          await expect(rosterIterator.next()).resolves.toMatchObject({ done: true })

          const followController = new AbortController()
          const follow = await target.open('job/follow', { args: { request: { jobId: 'job-1' } } }, followController.signal)
          followController.abort()
          await expect(follow[Symbol.asyncIterator]().next()).resolves.toMatchObject({ done: true })
          await target.close()
        },
      },
      {
        name: 'emits opening snapshot with assistantStream baseline in session/follow',
        run: async () => {
          const client = fakeAcp()
          const target = new AcpVirtualHarness(client, { deviceId: 'host-1', name: 'Host' }, 'antigravity')
          await target.selectOrCreateWorkspace('/workspace/repo')
          const created = (await target.dispatch(
            'session/create',
            {
              args: { request: { workspaceId: acpCwdWorkspaceId('/workspace/repo', 'antigravity') } },
            },
            new AbortController().signal,
          )) as { ok: true; value: { sessionId: string } }

          const controller = new AbortController()
          const source = await target.open(
            'session/follow',
            {
              args: {
                request: {
                  address: { kind: 'session', sessionId: created.value.sessionId },
                  assistantStream: true,
                },
              },
            },
            controller.signal,
          )
          const iterator = source[Symbol.asyncIterator]()
          const snapshot = await iterator.next()
          expect(snapshot.value).toMatchObject({
            type: 'snapshot',
            header: { version: 3, id: created.value.sessionId },
            assistantStream: { revision: 0 },
          })
          controller.abort()
          await iterator.return?.()
          await target.close()
        },
      },
    ])
  }, 20000)

  it('accepts a workspace upload receipt only in its owning ACP session and only once', async () => {
    const client = fakeAcp()
    const target = new AcpVirtualHarness(client, { deviceId: 'host-1', name: 'Host' })
    const signal = new AbortController().signal
    try {
      await target.selectOrCreateWorkspace('/workspace/repo')
      await target.dispatch('session/create', {
        args: { request: { workspaceId: acpCwdWorkspaceId('/workspace/repo', 'cursor') } },
      }, signal)
      const sessionId = 'cursor:acp_1'
      await expect(target.assertDesktopUploadSession(sessionId, signal)).resolves.toBe('/workspace/repo')
      await expect(target.assertDesktopUploadSession('claude:acp_1', signal)).rejects.toThrow()
      target.registerDesktopUpload(sessionId, 'file-1', { type: 'text', text: './report.pdf' })
      const send = (id: string) => target.dispatch('session/prompt', {
        args: { request: { sessionId: id, content: [{ type: 'file', receiptId: 'file-1' }] } },
      }, signal)
      expect(await send('cursor:remote-history')).toMatchObject({ ok: false })
      expect(await send(sessionId)).toMatchObject({ ok: true })
      expect(await send(sessionId)).toMatchObject({ ok: false })
      expect(client.prompt).toHaveBeenCalledTimes(1)
      expect(client.prompt).toHaveBeenCalledWith('acp_1', './report.pdf', signal, [], 'cursor')
    } finally { await target.close() }
  })

  it('forwards text prompts to Agent ACP', async () => {
    const client = fakeAcp()
    const target = new AcpVirtualHarness(client, { deviceId: 'host-1', name: 'Host' })
    await target.selectOrCreateWorkspace('/workspace/repo')
    await target.dispatch('session/create', {
      args: { request: { workspaceId: acpCwdWorkspaceId('/workspace/repo', 'cursor') } },
    }, new AbortController().signal)

    const prompted = await target.dispatch('session/prompt', {
      args: { request: {
        sessionId: 'cursor:acp_1',
        content: [{ type: 'text', text: 'List files' }],
      } },
    }, new AbortController().signal)
    expect(prompted.ok).toBe(true)
    expect(client.prompt).toHaveBeenCalledWith('acp_1', 'List files', expect.any(AbortSignal), [], 'cursor')
    expect(client.openStream).toHaveBeenCalled()
    await target.close()
  })

  it('maps Typert approval outcomes to ACP respond decisions', async () => {
    const client = fakeAcp()
    const target = new AcpVirtualHarness(client, { deviceId: 'host-1', name: 'Host' })
    await target.selectOrCreateWorkspace('/workspace/repo')
    await target.dispatch('session/create', {
      args: { request: { workspaceId: acpCwdWorkspaceId('/workspace/repo', 'cursor') } },
    }, new AbortController().signal)

    // Seed a pending approval the same way stream frames would.
    ;(target as unknown as { pendingApprovals: Map<string, { requestHandle: string; sessionId: string }> })
      .pendingApprovals.set('req_1', { requestHandle: 'req_1', sessionId: 'cursor:acp_1' })

    await expect(target.dispatch('$events/result', { args: { eventId: 'req_1', outcome: { kind: 'result', value: 'allowed-once' } } }, new AbortController().signal)).resolves.toMatchObject({ ok: true })
    expect(client.respond).toHaveBeenCalledWith('req_1', 'allow-once', undefined, expect.any(AbortSignal))
    await target.close()
  })

  it('loads and pages history only through the remote ACP authority', async () => {
    await runScenarios([
      {
        name: 'loads session/page with address object from DSH session controller',
        run: async () => {
          const client = fakeAcp()
          const target = new AcpVirtualHarness(client, { deviceId: 'host-1', name: 'Host' }, 'antigravity')
          await target.selectOrCreateWorkspace('/workspace/repo')
          const created = (await target.dispatch(
            'session/create',
            {
              args: { request: { workspaceId: acpCwdWorkspaceId('/workspace/repo', 'antigravity') } },
            },
            new AbortController().signal,
          )) as { ok: true; value: { sessionId: string } }
          const sessionId = created.value.sessionId

          // DSH SessionController sends address instead of sessionId:
          const pageResult = (await target.dispatch(
            'session/page',
            {
              args: {
                request: {
                  address: { kind: 'session', sessionId },
                  throughSeq: 0,
                },
              },
            },
            new AbortController().signal,
          )) as { ok: true; value: { records: unknown[]; hasMore: boolean } }

          expect(pageResult.ok).toBe(true)
          expect(pageResult.value.records).toEqual([])
          expect(pageResult.value.hasMore).toBe(false)

          // Send a prompt to create history events and verify follow snapshot cursor matches tail record seq
          await target.dispatch(
            'session/prompt',
            {
              args: {
                request: {
                  sessionId,
                  content: [{ type: 'text', text: 'Hello Antigravity' }],
                },
              },
            },
            new AbortController().signal,
          )

          const followStream = await target.open(
            'session/follow',
            {
              args: {
                request: {
                  address: { kind: 'session', sessionId },
                  assistantStream: true,
                },
              },
            },
            new AbortController().signal,
          )

          const iterator = followStream[Symbol.asyncIterator]()
          const snapshotFrame = await iterator.next()
          expect(snapshotFrame.done).toBe(false)
          const snapshot = snapshotFrame.value as {
            type: string
            cursor: number
            records: Array<{ event: { seq: number } }>
          }
          expect(snapshot.type).toBe('snapshot')
          expect(snapshot.records.length).toBeGreaterThan(0)
          // The cursor MUST equal the tail entry's seq (assertPageThrough requirement)
          expect(snapshot.cursor).toBe(snapshot.records.at(-1)!.event.seq)

          // And session/page throughSeq returns records up to that seq
          const pageWithThrough = (await target.dispatch(
            'session/page',
            {
              args: {
                request: {
                  address: { kind: 'session', sessionId },
                  throughSeq: 0,
                },
              },
            },
            new AbortController().signal,
          )) as { ok: true; value: { records: Array<{ event: { seq: number } }> } }
          expect(pageWithThrough.ok).toBe(true)
          expect(pageWithThrough.value.records.at(-1)!.event.seq).toBe(0)

          await target.close()
        },
      },
      {
        name: 'uses only the remote ACP history, including empty or unavailable history',
        run: async () => {
          const client = {
            ...fakeAcp(),
            listSessions: vi.fn(async () => [
              { conversationId: 'remote-only', title: 'Remote', createdAt: 1, updatedAt: 2 },
            ]),
            loadSessionHistory: vi.fn(async () => [] as unknown[]),
          }
          const target = new AcpVirtualHarness(client, { deviceId: 'host', name: 'Host' }, 'antigravity')
          try {
            await target.selectOrCreateWorkspace('/workspace/repo')
            const history = () =>
              target.dispatch(
                'session/history',
                { args: { sessionId: 'acp:remote-only' } },
                new AbortController().signal,
              )
            expect(await history()).toMatchObject({ ok: true, value: { records: [] } })
            client.loadSessionHistory.mockRejectedValueOnce(new Error('remote unavailable'))
            expect(await history()).toMatchObject({ ok: true, value: { records: [] } })
            expect(client.loadSessionHistory).toHaveBeenCalledWith('acp:remote-only', 'antigravity')
          } finally {
            await target.close()
          }
        },
      },
      {
        name: 'hydrates session history via client.loadSessionHistory RPC when available',
        run: async () => {
          const mockEvents = [
            { type: 'event', event: { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } } },
            { type: 'event', event: { type: 'step/start', seq: 1, time: 1000, data: { turn: 1, step: 1 } } },
            {
              type: 'event',
              event: {
                type: 'user/message',
                seq: 2,
                time: 1000,
                data: { role: 'user', content: [{ type: 'text', text: 'hello' }] },
                surfaceOp: 'append',
              },
            },
            {
              type: 'event',
              event: {
                type: 'assistant/message',
                seq: 3,
                time: 1001,
                data: { role: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } },
                surfaceOp: 'append',
              },
            },
            { type: 'event', event: { type: 'step/end', seq: 4, time: 1001, data: { turn: 1, step: 1 } } },
            { type: 'event', event: { type: 'turn/end', seq: 5, time: 1001, data: { turn: 1 } } },
          ]
          const client: AcpClientLike = {
            createSession: vi.fn(async () => ({ sessionId: 'new-session' })),
            prompt: vi.fn(async () => {}),
            cancel: vi.fn(async () => {}),
            listDirectory: vi.fn(async () => []),
            openStream: vi.fn(async () => ({ close: async () => {} })),
            respond: vi.fn(async () => {}),
            listSessions: vi.fn(async () => [
              {
                conversationId: 'remote-conv-1',
                title: 'Remote conversation',
                createdAt: 1000,
                updatedAt: 2000,
              },
            ]),
            loadSessionHistory: vi.fn(async () => mockEvents),
          }

          const target = new AcpVirtualHarness(client, { deviceId: 'host-1', name: 'Host' }, 'antigravity')
          const workspaceId = acpCwdWorkspaceId('/var/lib/dsh/workspace/ds-harness-remote', 'antigravity')
          const ws = await target.selectWorkspace(workspaceId)
          expect(client.listSessions).toHaveBeenCalled()
          expect(ws.sessionIds).toContain('acp:remote-conv-1')

          const historyRes = await target.dispatch(
            'session/history',
            {
              args: { sessionId: 'acp:remote-conv-1', maxMessages: 50 },
            },
            new AbortController().signal,
          )

          expect(client.loadSessionHistory).toHaveBeenCalledWith('acp:remote-conv-1', 'antigravity')
          expect(historyRes.ok).toBe(true)
          if (historyRes.ok) {
            const records = (historyRes.value as any).records
            expect(records.length).toBe(6)
            const types = records.map((r: any) => r.event.type)
            expect(types).toContain('user/message')
            expect(types).toContain('assistant/message')
          }
          await target.close()
        },
      },
    ])
  }, 15000)

  it('projects ordered ACP assistant and user turns into native events', async () => {
    await runScenarios([
      {
        name: 'streams assistant response via assistant-stream frames and commits assistant/message event',
        run: async () => {
          let inboundHandler: ((frame: { frame: { method: string; params: unknown } }) => void) | undefined
          const client = {
            ...fakeAcp(),
            openStream: vi.fn(async (_sessionId: string, onFrame: (frame: unknown) => void) => {
              inboundHandler = onFrame as never
              return { close: vi.fn(async () => undefined) }
            }),
          }
          const target = new AcpVirtualHarness(client, { deviceId: 'host-1', name: 'Host' }, 'antigravity')
          await target.selectOrCreateWorkspace('/workspace/repo')
          const created = (await target.dispatch(
            'session/create',
            {
              args: { request: { workspaceId: acpCwdWorkspaceId('/workspace/repo', 'antigravity') } },
            },
            new AbortController().signal,
          )) as { ok: true; value: { sessionId: string } }
          const sessionId = created.value.sessionId

          const followController = new AbortController()
          const followStream = await target.open(
            'session/follow',
            {
              args: {
                request: {
                  address: { kind: 'session', sessionId },
                  assistantStream: true,
                },
              },
            },
            followController.signal,
          )
          const iterator = followStream[Symbol.asyncIterator]()
          const snapshot = await iterator.next()
          expect(snapshot.value).toMatchObject({ type: 'snapshot' })

          // Simulate ACP inbound events: agent_message_chunk -> prompt_completed
          expect(inboundHandler).toBeDefined()
          inboundHandler!({
            frame: {
              method: 'session/update',
              params: {
                sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  text: 'Hello, World!',
                },
              },
            },
          })

          // Should receive turn/start and step/start events before assistant-stream frames
          const turnStart = await iterator.next()
          expect(turnStart.value).toMatchObject({ type: 'event', event: { type: 'turn/start' } })

          const stepStart = await iterator.next()
          expect(stepStart.value).toMatchObject({ type: 'event', event: { type: 'step/start' } })

          // Should receive assistant-stream start and chunk frames
          const startFrame = await iterator.next()
          expect(startFrame.value).toMatchObject({
            type: 'assistant-stream',
            frame: { type: 'start', turn: 1 },
          })

          const chunk1 = await iterator.next()
          expect(chunk1.value).toMatchObject({
            type: 'assistant-stream',
            frame: { type: 'chunk', chunk: { type: 'block-start', blockType: 'text' } },
          })

          const chunk2 = await iterator.next()
          expect(chunk2.value).toMatchObject({
            type: 'assistant-stream',
            frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'Hello, World!' } },
          })

          // Now emit prompt_completed
          inboundHandler!({
            frame: {
              method: 'session/update',
              params: {
                sessionId,
                update: {
                  sessionUpdate: 'prompt_completed',
                  stopReason: 'end_turn',
                },
              },
            },
          })

          // Should receive block-end, finish, assistant/message event, and end frame
          const blockEnd = await iterator.next()
          expect(blockEnd.value).toMatchObject({
            type: 'assistant-stream',
            frame: { type: 'chunk', chunk: { type: 'block-end', block: { text: 'Hello, World!' } } },
          })

          const finish = await iterator.next()
          expect(finish.value).toMatchObject({
            type: 'assistant-stream',
            frame: { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } },
          })

          const msgEvent = await iterator.next()
          expect(msgEvent.value).toMatchObject({
            type: 'event',
            event: {
              type: 'assistant/message',
              surfaceOp: 'append',
              data: {
                message: {
                  role: 'assistant',
                  content: [{ type: 'text', text: 'Hello, World!' }],
                },
              },
            },
          })

          const endFrame = await iterator.next()
          expect(endFrame.value).toMatchObject({
            type: 'assistant-stream',
            frame: {
              type: 'end',
              outcome: {
                kind: 'committed',
                eventType: 'assistant/message',
              },
            },
          })

          // Verify session/page returns the committed assistant/message in history
          const pageResult = (await target.dispatch(
            'session/page',
            {
              args: {
                request: {
                  address: { kind: 'session', sessionId },
                  cursor: -1,
                },
              },
            },
            new AbortController().signal,
          )) as { ok: true; value: { records: Array<{ event: { type: string; data: unknown } }> } }
          expect(pageResult.ok).toBe(true)
          const assistantRecord = pageResult.value.records.find((r) => r.event.type === 'assistant/message')
          expect(assistantRecord).toBeDefined()
          expect(assistantRecord?.event.data).toMatchObject({
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: 'Hello, World!' }],
            },
            stream: [
              {
                type: 'chunk',
                time: expect.any(Number),
                chunk: { type: 'block-start', index: 0, blockType: 'text' },
              },
              {
                type: 'chunk',
                time: expect.any(Number),
                chunk: { type: 'text-delta', index: 0, text: 'Hello, World!' },
              },
              {
                type: 'chunk',
                time: expect.any(Number),
                chunk: { type: 'block-end', index: 0, block: { type: 'text', text: 'Hello, World!' } },
              },
              { type: 'chunk', time: expect.any(Number), chunk: { type: 'finish', reason: { kind: 'stop' } } },
            ],
          })

          followController.abort()
          await iterator.return?.()
          await target.close()
        },
      },
      {
        name: 'encloses user/message in turn/step and associates rpcId across multiple turns',
        run: async () => {
          let inboundHandler: ((frame: AgentAcpFrameData) => void) | undefined
          const client: AgentAcpClientLike = {
            createSession: vi.fn(async () => ({ sessionId: 'acp_multiturn' })),
            prompt: vi.fn(async () => {}),
            cancel: vi.fn(async () => {}),
            listDirectory: vi.fn(async () => []),
            openStream: vi.fn(async (_sid, onFrame) => {
              inboundHandler = onFrame
              return { close: async () => {} }
            }),
            respond: vi.fn(async () => {}),
          }

          const target = new AcpVirtualHarness(client, { deviceId: 'host-1', name: 'Host' }, 'antigravity')
          await target.selectOrCreateWorkspace('/workspace/repo')
          const created = (await target.dispatch(
            'session/create',
            {
              args: {
                request: {
                  workspaceId: acpCwdWorkspaceId('/workspace/repo', 'antigravity'),
                  sessionId: 'acp:acp_multiturn',
                },
              },
            },
            new AbortController().signal,
          )) as { ok: true; value: { sessionId: string } }
          const sessionId = created.value.sessionId

          const followController = new AbortController()
          const followStream = await target.open(
            'session/follow',
            {
              args: {
                request: {
                  address: { kind: 'session', sessionId },
                  assistantStream: true,
                },
              },
            },
            followController.signal,
          )
          const iterator = followStream[Symbol.asyncIterator]()
          await iterator.next() // snapshot

          // Turn 1 prompt
          await target.dispatch(
            'session/prompt',
            {
              args: {
                request: {
                  sessionId,
                  requestId: 'req_turn_1',
                  content: [{ type: 'text', text: 'First question' }],
                },
              },
            },
            new AbortController().signal,
          )

          // Should receive turn/start, step/start, user/message with rpcId
          const t1TurnStart = await iterator.next()
          expect(t1TurnStart.value).toMatchObject({
            type: 'event',
            event: { type: 'turn/start', data: { turn: 1 } },
          })
          const t1StepStart = await iterator.next()
          expect(t1StepStart.value).toMatchObject({
            type: 'event',
            event: { type: 'step/start', data: { turn: 1, step: 1 } },
          })
          const t1UserMsg = await iterator.next()
          expect(t1UserMsg.value).toMatchObject({
            type: 'event',
            event: {
              type: 'user/message',
              surfaceOp: 'append',
              data: {
                role: 'user',
                content: [{ type: 'text', text: 'First question' }],
                source: { kind: 'user', rpcId: 'req_turn_1' },
              },
            },
          })

          // Reply turn 1
          inboundHandler!({
            streamId: 'stream-1',
            frame: {
              method: 'session/update',
              params: {
                sessionId,
                update: { sessionUpdate: 'agent_message_chunk', text: 'First answer' },
              },
            },
          })
          inboundHandler!({
            streamId: 'stream-1',
            frame: {
              method: 'session/update',
              params: {
                sessionId,
                update: { sessionUpdate: 'prompt_completed', stopReason: 'end_turn' },
              },
            },
          })

          // Consume stream frames for turn 1
          let frame = await iterator.next()
          while (
            !frame.done &&
            !(frame.value as { event?: { type: string } }).event?.type?.includes('turn/end')
          ) {
            frame = await iterator.next()
          }

          // Turn 2 prompt
          await target.dispatch(
            'session/prompt',
            {
              args: {
                request: {
                  sessionId,
                  requestId: 'req_turn_2',
                  content: [{ type: 'text', text: 'Second question' }],
                },
              },
            },
            new AbortController().signal,
          )

          // Should receive turn/start (turn 2), step/start (turn 2), user/message with rpcId req_turn_2
          const t2TurnStart = await iterator.next()
          expect(t2TurnStart.value).toMatchObject({
            type: 'event',
            event: { type: 'turn/start', data: { turn: 2 } },
          })
          const t2StepStart = await iterator.next()
          expect(t2StepStart.value).toMatchObject({
            type: 'event',
            event: { type: 'step/start', data: { turn: 2, step: 1 } },
          })
          const t2UserMsg = await iterator.next()
          expect(t2UserMsg.value).toMatchObject({
            type: 'event',
            event: {
              type: 'user/message',
              surfaceOp: 'append',
              data: {
                role: 'user',
                content: [{ type: 'text', text: 'Second question' }],
                source: { kind: 'user', rpcId: 'req_turn_2' },
              },
            },
          })

          followController.abort()
          await iterator.return?.()
          await target.close()
        },
      },
    ])
  }, 10000)

  it('keeps existing empty ACP workspaces read-only through selection and refresh until explicit session creation', async () => {
    await runScenarios([...ACP_CATALOG_BACKENDS, 'custom-example'].map(backend => ({ name: backend, run: async () => {
      const path = '/home/fixture'
      const client = { ...fakeAcp(), listSessions: vi.fn(async () => []), listWorkspaces: vi.fn(async () => [{ path }]) }
      const [row] = await discoverAcpVirtualWorkspaces(client, backend)
      const target = new AcpVirtualHarness(client, { deviceId: 'host', name: 'Host' }, backend)
      const signal = new AbortController().signal
      try {
        const { workspaceId } = await target.selectWorkspace(row!.workspaceId)
        expect(await target.preferredSessionId()).toBeUndefined()
        expect(await target.dispatch('session/list', { args: {} }, signal)).toMatchObject({ ok: true, value: { items: [] } })
        expect(await target.selectWorkspace(workspaceId)).toMatchObject({ path, sessionIds: [], sessionCount: 0 })
        expect(client.createSession).not.toHaveBeenCalled()
        const created = await target.dispatch('session/create', { args: { request: { workspaceId } } }, signal)
        expect(created).toMatchObject({ ok: true, value: { sessionId: expect.any(String) } })
        expect(client.createSession).toHaveBeenCalledTimes(1)
        expect(client.createSession).toHaveBeenCalledWith(path, 'agent', backend, signal)
        expect(created).toMatchObject({ value: { sessionId: await target.preferredSessionId() } })
      } finally { await target.close() }
    } })))
  })

  it('scopes workspace IDs by backend and rejects unscoped or other backend IDs', async () => {
    const cursorId = acpCwdWorkspaceId('/workspace/repo', 'cursor')
    const agyId = acpCwdWorkspaceId('/workspace/repo', 'antigravity')
    expect(cursorId).toBe('cursor:cwd:%2Fworkspace%2Frepo')
    expect(agyId).toBe('antigravity:cwd:%2Fworkspace%2Frepo')
    expect(agyId).not.toBe(cursorId)
    expect(() => acpCwdWorkspaceId('/workspace/repo', undefined as never)).toThrow('explicit ACP workspace backend')
    const catalog = { ...fakeAcp(), listWorkspaces: vi.fn(async () => [{ path: '/workspace/repo' }]) }
    expect((await discoverAcpVirtualWorkspaces(catalog, 'cursor'))[0].workspaceId).toBe(cursorId)
    expect((await discoverAcpVirtualWorkspaces(catalog, 'antigravity'))[0].workspaceId).toBe(agyId)
    const agy = new AcpVirtualHarness(fakeAcp(), { deviceId: 'host', name: 'Host' }, 'antigravity')
    const cursor = new AcpVirtualHarness(fakeAcp(), { deviceId: 'host', name: 'Host' })
    try {
      expect((await agy.selectWorkspace(agyId)).workspaceId).toBe(agyId)
      expect((await cursor.selectWorkspace(cursorId)).workspaceId).toBe(cursorId)
      await expect(agy.selectWorkspace(cursorId)).rejects.toThrow('no longer available')
      await expect(agy.selectWorkspace('/workspace/repo')).rejects.toThrow('no longer available')
      await expect(cursor.selectWorkspace('/workspace/repo')).rejects.toThrow('no longer available')
      await expect(cursor.selectWorkspace(agyId)).rejects.toThrow('no longer available')
    } finally { await agy.close(); await cursor.close() }
  })

  it('requires Host-confirmed ACP permissions and leaves forwarded approvals to the user', async () => {
    let onFrame!: (frame: AgentAcpFrameData) => void
    const client = {
      ...fakeAcp(),
      openStream: vi.fn(async (_id: string, handler: typeof onFrame) => { onFrame = handler; return { close: async () => undefined } }),
      respond: vi.fn(async () => ({})),
      selectPermission: vi.fn(async (_id: string, _backend: string, preset: string): Promise<unknown> => ({ preset })),
    }
    const target = new AcpVirtualHarness(client, { deviceId: 'host', name: 'Host' }, 'opencode')
    const signal = new AbortController().signal
    try {
      const workspace = await target.selectOrCreateWorkspace('/test')
      const sessionId = workspace.sessionIds[0]!
      const request = { sessionId }

      const initial = await target.dispatch('session/projections', { args: { request } }, signal)
      expect(initial).toMatchObject({
        ok: true,
        value: {
          values: {
            permissions: {
              options: [
                { value: 'workspace-write' },
                { value: 'danger-full-access' },
              ],
              currentValue: 'Host settings (not reported)',
            },
          },
        },
      })

      const commands = await target.dispatch('commands/list', { args: { request } }, signal)
      expect(commands).toMatchObject({ ok: true, value: [{ name: 'permission', definitionId: '@deepseek-ai/dsh-permission-presets' }] })

      client.selectPermission.mockResolvedValueOnce({})
      expect(await target.dispatch('session/selectPermission', { args: { request: { sessionId, preset: 'danger-full-access' } } }, signal))
        .toMatchObject({ ok: false })
      expect(await target.dispatch('session/projections', { args: { request } }, signal))
        .toMatchObject({ value: { values: { permissions: { currentValue: 'Host settings (not reported)' } } } })
      const args = { agentId: sessionId, line: '/permission danger-full-access' }
      expect(await target.dispatch('commands/execute', { args: {
        ...args, submittedAttachments: [{ type: 'file', receiptId: 'file' }],
      } }, signal)).toMatchObject({ ok: false })
      expect(client.selectPermission).toHaveBeenCalledTimes(1)
      await runScenarios(['submittedAttachments', 'attachments', 'images'].map(field => ({
        name: field,
        run: async () => {
          const switchResult = await target.dispatch('commands/execute', { args: { ...args, [field]: [] } }, signal)
          expect(switchResult).toMatchObject({ ok: true, value: { result: { kind: 'success', text: 'preset danger-full-access' } } })
        },
      })))
      expect(client.selectPermission).toHaveBeenCalledWith('remote-history', 'opencode', 'danger-full-access', signal)

      const updated = await target.dispatch('session/projections', { args: { request } }, signal)
      expect(updated).toMatchObject({
        ok: true,
        value: {
          values: {
            permissions: {
              currentValue: 'danger-full-access',
            },
          },
        },
      })

      const followStream = await target.open('session/follow', { args: { request } }, signal)
      const iterator = followStream[Symbol.asyncIterator]()
      await iterator.next()

      onFrame({
        frame: {
          method: 'session/request_permission',
          params: {
            requestHandle: 'handle_1',
            toolName: 'bash',
            reason: 'execute command',
          },
        },
      } as AgentAcpFrameData)

      expect(client.respond).not.toHaveBeenCalled()

      await target.dispatch('commands/execute', { args: { agentId: sessionId, line: '/permission workspace-write', images: [] } }, signal)
      const reverted = await target.dispatch('session/projections', { args: { request } }, signal)
      expect(reverted).toMatchObject({
        ok: true,
        value: {
          values: {
            permissions: {
              currentValue: 'workspace-write',
            },
          },
        },
      })
    } finally {
      await target.close()
    }
  })

  it('maintains a single stream per session across ensureFollow, sessionFollow, replacement and onClosed', async () => {
    await runScenarios(['overlap mid-turn', 'supersede consumer', 'background release', 'remote onClosed', 'openStream failure'].map(name => ({ name, run: async () => {
      const streamClose = vi.fn(async () => undefined)
      let onFrame!: (frame: AgentAcpFrameData) => void
      let onClosed!: (closed: { streamId: string; reason: 'completed' | 'cancelled' | 'peer-disconnected' | 'failed' }) => void
      const client = {
        ...fakeAcp(),
        openStream: vi.fn(async (_id: string, handler: typeof onFrame, closed?: typeof onClosed) => {
          onFrame = handler
          onClosed = closed!
          return { close: streamClose }
        }),
      }
      const target = new AcpVirtualHarness(client, { deviceId: 'host-1', name: 'Host' }, 'opencode')
      const signal = new AbortController().signal
      const emit = (update: Record<string, unknown>) =>
        onFrame({ streamId: 's1', frame: { method: 'session/update', params: { sessionId: 'remote-history', update } } })
      try {
        await target.selectOrCreateWorkspace('/test')
        const sessionId = 'opencode:remote-history'
        const eventsStream = await target.open('$events', {}, signal)
        const eventsIter = eventsStream[Symbol.asyncIterator]()
        await eventsIter.next() // ready

        if (name === 'openStream failure') {
          client.openStream.mockRejectedValueOnce(new Error('stream limit reached'))
          await expect(target.dispatch('session/prompt', { args: { request: { sessionId, content: [{ type: 'text', text: 'first' }] } } }, signal))
            .resolves.toMatchObject({ ok: false })
          expect(await target.dispatch('session/prompt', { args: { request: { sessionId, content: [{ type: 'text', text: 'retry' }] } } }, signal))
            .toMatchObject({ ok: true })
          expect(client.openStream).toHaveBeenCalledTimes(2)
          emit({ sessionUpdate: 'prompt_completed', stopReason: 'end_turn' })
          await eventsIter.return?.()
          return
        }

        if (name === 'overlap mid-turn') {
          await target.dispatch('session/prompt', { args: { request: { sessionId, content: [{ type: 'text', text: 'hi' }] } } }, signal)
          emit({ sessionUpdate: 'agent_message_chunk', text: 'part 1 ' })
          const controller = new AbortController()
          const followStream = await target.open('session/follow', { args: { request: { sessionId, assistantStream: true } } }, controller.signal)
          const iter = followStream[Symbol.asyncIterator]()
          const snap = (await iter.next()).value as { type: string; assistantStream: { activeAttempt?: { nextIndex: number; stream: unknown[] } } }
          expect(snap.type).toBe('snapshot')
          expect(snap.assistantStream.activeAttempt).toMatchObject({ nextIndex: 2, turn: 1, step: 1 })
          expect(snap.assistantStream.activeAttempt?.stream).toHaveLength(2)
          expect(client.openStream).toHaveBeenCalledTimes(1)

          emit({ sessionUpdate: 'agent_message_chunk', text: 'part 2' })
          emit({ sessionUpdate: 'prompt_completed', stopReason: 'end_turn' })
          const received: Array<{ type: string; event?: { type: string } }> = []
          for (let i = 0; i < 7; i++) received.push((await iter.next()).value as never)
          expect(received.filter(item => item.event?.type === 'assistant/message')).toHaveLength(1)
          expect(received.filter(item => item.event?.type === 'turn/end')).toHaveLength(1)
          // Stream stays open across turns because a consumer is attached.
          expect(streamClose).not.toHaveBeenCalled()
          controller.abort()
          while (!(await iter.next()).done) { /* drain */ }
          expect(streamClose).toHaveBeenCalledTimes(1)
          await eventsIter.return?.()
          return
        }

        if (name === 'supersede consumer') {
          const c1 = new AbortController()
          const c2 = new AbortController()
          const s1 = await target.open('session/follow', { args: { request: { sessionId } } }, c1.signal)
          const it1 = s1[Symbol.asyncIterator]()
          await it1.next()
          const s2 = await target.open('session/follow', { args: { request: { sessionId } } }, c2.signal)
          const it2 = s2[Symbol.asyncIterator]()
          await it2.next()
          expect(client.openStream).toHaveBeenCalledTimes(1)
          expect(await it1.next()).toEqual({ done: true, value: undefined })
          expect(streamClose).not.toHaveBeenCalled()
          emit({ sessionUpdate: 'agent_message_chunk', text: 'still alive' })
          expect((await it2.next()).value).toMatchObject({ type: 'event', event: { type: 'turn/start' } })
          c2.abort()
          while (!(await it2.next()).done) { /* drain */ }
          expect(streamClose).toHaveBeenCalledTimes(1)
          await eventsIter.return?.()
          return
        }

        if (name === 'background release') {
          await target.dispatch('session/prompt', { args: { request: { sessionId, content: [{ type: 'text', text: 'bg' }] } } }, signal)
          emit({ sessionUpdate: 'agent_message_chunk', text: 'done' })
          emit({ sessionUpdate: 'prompt_completed', stopReason: 'end_turn' })
          expect(streamClose).toHaveBeenCalledTimes(1)
          expect((target as unknown as { follows: Set<unknown> }).follows.size).toBe(0)
          await eventsIter.return?.()
          return
        }

        if (name === 'remote onClosed') {
          const c = new AbortController()
          const followStream = await target.open('session/follow', { args: { request: { sessionId } } }, c.signal)
          const iter = followStream[Symbol.asyncIterator]()
          await iter.next()
          await target.dispatch('session/prompt', { args: { request: { sessionId, content: [{ type: 'text', text: 'run' }] } } }, signal)
          emit({ sessionUpdate: 'agent_message_chunk', text: 'partial' })
          onClosed({ streamId: 's1', reason: 'failed' })
          const items: Array<Record<string, unknown>> = []
          while (true) {
            const next = await iter.next()
            if (next.done) break
            items.push(next.value as Record<string, unknown>)
          }
          expect(items.some(item => item.type === 'event' && (item.event as { type: string; data: { reason?: { kind: string } } }).type === 'turn/end'
            && (item.event as { data: { reason: { kind: string } } }).data.reason.kind === 'error')).toBe(true)
          expect((target as unknown as { follows: Set<unknown> }).follows.size).toBe(0)
          const statusFrames: unknown[] = []
          for (let i = 0; i < 2; i++) statusFrames.push((await eventsIter.next()).value)
          expect(statusFrames.at(-1)).toEqual({ type: 'emit', event: 'api-session/status', args: [sessionId, false] })
          await eventsIter.return?.()
        }
      } finally { await target.close() }
    } })))
  })

  it('projects non-pi reasoning, tool results and terminal outcomes accurately', async () => {
    await runScenarios([
      { name: 'max_tokens with reasoning and tools', update: { sessionUpdate: 'prompt_completed', stopReason: 'max_tokens' }, finish: 'max-tokens', end: 'max-tokens' },
      { name: 'cancelled', update: { sessionUpdate: 'prompt_completed', stopReason: 'cancelled' }, finish: 'aborted', end: 'aborted' },
      { name: 'prompt_failed', update: { sessionUpdate: 'prompt_failed' }, finish: 'error', end: 'error' },
    ].map(scenario => ({ name: scenario.name, run: async () => {
      let onFrame!: (frame: AgentAcpFrameData) => void
      const client = {
        ...fakeAcp(),
        openStream: vi.fn(async (_id: string, handler: typeof onFrame) => { onFrame = handler; return { close: async () => undefined } }),
      }
      const target = new AcpVirtualHarness(client, { deviceId: 'host-1', name: 'Host' }, 'opencode')
      const signal = new AbortController().signal
      const sessionId = 'opencode:remote-history'
      const emit = (update: Record<string, unknown>) =>
        onFrame({ streamId: 's1', frame: { method: 'session/update', params: { sessionId: 'remote-history', update } } })
      try {
        await target.selectOrCreateWorkspace('/test')
        await target.dispatch('session/prompt', { args: { request: { sessionId, content: [{ type: 'text', text: 'inspect' }] } } }, signal)
        emit({ sessionUpdate: 'agent_thought_chunk', text: 'step 1 ' })
        emit({ sessionUpdate: 'agent_thought_chunk', text: 'step 2' })
        emit({ sessionUpdate: 'agent_message_chunk', text: 'answer' })
        emit({ sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'bash', status: 'in_progress', rawInput: { cmd: 'ls' } })
        emit({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed', rawOutput: 'file.txt' })
        emit({ sessionUpdate: 'tool_call', toolCallId: 'call-2', title: 'read', status: 'failed', rawOutput: 'missing' })
        emit({ sessionUpdate: 'agent_message_chunk', messageId: 'progress', text: 'progress' })
        emit({ sessionUpdate: 'agent_message', messageId: 'progress', text: 'progress' })
        emit({ sessionUpdate: 'agent_message_chunk', messageId: 'final', text: 'done' })
        emit(scenario.update)

        const history = await target.dispatch('session/history', { args: { request: { sessionId } } }, signal) as {
          ok: true; value: { records: Array<{ event: { type: string; data: Record<string, unknown> } }> }
        }
        const events = history.value.records.map(r => r.event)
        expect(events.filter(e => e.type === 'tool/call')).toHaveLength(2)
        const results = events.filter(e => e.type === 'tool/result').map(e => (e.data.message as { content: unknown[] }).content[0])
        expect(results).toEqual([
          { type: 'tool-result', toolCallId: 'call-1', content: [{ type: 'text', text: 'file.txt' }] },
          { type: 'tool-result', toolCallId: 'call-2', content: [{ type: 'text', text: 'missing' }], isError: true },
        ])
        const assistant = events.find(e => e.type === 'assistant/message')!.data as {
          message: { content: unknown[] }; stream: Array<{ chunk: { type: string; block?: unknown; reason?: { kind: string } } }>
        }
        expect(assistant.message.content).toEqual([
          { type: 'reasoning', text: 'step 1 step 2' },
          { type: 'text', text: 'answer' },
        ])
        expect(assistant.stream.find(c => c.chunk.type === 'block-end')?.chunk.block).toEqual({ type: 'reasoning', text: 'step 1 step 2' })
        expect(assistant.stream.at(-1)?.chunk).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
        const replies = events.filter(e => e.type === 'assistant/message')
        expect(replies.map(e => e.data.step)).toEqual([1, 2, 3])
        expect(events.indexOf(replies[0]!)).toBeLessThan(events.findIndex(e => e.type === 'tool/call'))
        expect(replies[1]?.data).toMatchObject({ acpMessageId: 'progress', message: { content: [{ text: 'progress' }] } })
        expect(replies[2]?.data).toMatchObject({ acpMessageId: 'final', message: { content: [{ text: 'done' }] } })
        expect((replies[2]!.data.stream as typeof assistant.stream).at(-1)?.chunk).toMatchObject({ type: 'finish', reason: { kind: scenario.finish } })
        expect(events.find(e => e.type === 'turn/end')?.data).toMatchObject({ reason: { kind: scenario.end } })
      } finally { await target.close() }
    } })))
  })

  it('restricts hostCarrier to global allowlists and serves job/kill and skills/list locally', async () => {
    const hostCarrier = {
      invoke: vi.fn(async () => undefined),
      dispatch: vi.fn(async (endpoint: string) => ({ ok: true as const, value: { endpoint } })),
      open: vi.fn(async () => (async function* () { yield { type: 'ready' } })()),
    }
    const target = new AcpVirtualHarness(fakeAcp(), { deviceId: 'host-1', name: 'Host' }, 'antigravity', hostCarrier)
    const signal = new AbortController().signal
    try {
      await target.selectOrCreateWorkspace('/test')
      await expect(target.dispatch('skills/list', { args: { request: { sessionId: 'acp:remote-history' } } }, signal))
        .resolves.toEqual({ ok: true, value: { skills: [] } })
      await expect(target.dispatch('job/kill', { args: { request: { jobId: 'job-1' } } }, signal))
        .resolves.toEqual({ ok: true, value: { outcome: 'already-finished' } })
      expect(hostCarrier.dispatch).not.toHaveBeenCalled()

      for (const blocked of ['schedule/list', 'workspaceFiles/readRelated', 'workspace/unarchiveSession', 'speech/follow', 'speech/arbitrary']) {
        await expect(target.dispatch(blocked, { args: {} }, signal))
          .resolves.toMatchObject({ ok: false, error: { code: 'method-not-found' } })
      }
      expect(hostCarrier.dispatch).not.toHaveBeenCalled()

      for (const allowed of [
        'pluginInventory/list',
        'credentials/list',
        'speech/catalog',
        'speech/transcribe',
        'speech/prepare',
        'speech/configure',
        'speech/cancelPreparation',
      ]) {
        await expect(target.dispatch(allowed, { args: {} }, signal))
          .resolves.toEqual({ ok: true, value: { endpoint: allowed } })
      }
      expect(await target.dispatch('permissionPresets/catalog', { args: {} }, signal)).toMatchObject({
        ok: true, value: { options: [{ value: 'workspace-write' }, { value: 'danger-full-access' }], defaultPreset: 'workspace-write' },
      })
      expect(hostCarrier.dispatch).toHaveBeenCalledTimes(7)

      for (const blockedOpen of ['schedule/watch', 'speech/transcribe', 'speech/arbitrary']) {
        await expect(target.open(blockedOpen, { args: {} }, signal)).rejects.toMatchObject({ code: 'method-not-found' })
      }
      expect(hostCarrier.open).not.toHaveBeenCalled()
      for (const allowedOpenEndpoint of ['remoteAccess/follow', 'speech/follow']) {
        const allowedOpen = await target.open(allowedOpenEndpoint, { args: {} }, signal)
        await expect(allowedOpen[Symbol.asyncIterator]().next()).resolves.toEqual({ done: false, value: { type: 'ready' } })
      }
      expect(hostCarrier.open).toHaveBeenCalledTimes(2)
      expect(hostCarrier.open).toHaveBeenLastCalledWith('speech/follow', { args: {} }, signal)
    } finally { await target.close() }
  })

  it('rejects unknown session IDs without creating ghost sessions', async () => {
    const client = fakeAcp()
    const target = new AcpVirtualHarness(client, { deviceId: 'host-1', name: 'Host' }, 'opencode')
    const signal = new AbortController().signal
    try {
      const workspace = await target.selectOrCreateWorkspace('/test')
      const before = [...workspace.sessionIds]
      await expect(target.dispatch('session/prompt', { args: { request: { sessionId: 'opencode:ghost', content: [{ type: 'text', text: 'hi' }] } } }, signal))
        .resolves.toMatchObject({ ok: false, error: { code: 'session-not-found' } })
      await expect(target.dispatch('session/cancel', { args: { request: { sessionId: 'opencode:ghost' } } }, signal))
        .resolves.toMatchObject({ ok: false, error: { code: 'session-not-found' } })
      await expect(target.dispatch('session/rename', { args: { request: { sessionId: 'opencode:ghost', title: 'X' } } }, signal))
        .resolves.toMatchObject({ ok: false, error: { code: 'session-not-found' } })
      await expect(target.dispatch('session/history', { args: { request: { sessionId: 'opencode:ghost' } } }, signal))
        .resolves.toMatchObject({ ok: false, error: { code: 'session-not-found' } })
      await expect(target.dispatch('session/page', { args: { request: { sessionId: 'opencode:ghost' } } }, signal))
        .resolves.toMatchObject({ ok: false, error: { code: 'session-not-found' } })
      await expect(target.dispatch('session/projections', { args: { request: { sessionId: 'opencode:ghost' } } }, signal))
        .resolves.toEqual({ ok: true, value: null })
      await expect(target.open('session/follow', { args: { request: { sessionId: 'opencode:ghost' } } }, signal))
        .rejects.toThrow('not found')
      expect(workspace.sessionIds).toEqual(before)
      expect(client.prompt).not.toHaveBeenCalled()
    } finally { await target.close() }
  })

  it('rolls back pre-stream prompt failures and settles post-stream prompt failures', async () => {
    await runScenarios(['pre-stream without follow', 'pre-stream with follow', 'post-stream failure'].map(name => ({ name, run: async () => {
      const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII='
      const streamClose = vi.fn(async () => undefined)
      let onFrame!: (frame: AgentAcpFrameData) => void
      const client = {
        ...fakeAcp(),
        listSessions: vi.fn(async () => []),
        openStream: vi.fn(async (_id: string, handler: typeof onFrame) => { onFrame = handler; return { close: streamClose } }),
        prompt: vi.fn(async (): Promise<unknown> => {
          if (name === 'post-stream failure') {
            onFrame({ streamId: 's1', frame: { method: 'session/update', params: { sessionId: 'acp_1', update: { sessionUpdate: 'agent_message_chunk', text: 'partial' } } } })
          }
          throw Object.assign(new Error('Prompt failed'), { code: 'PROMPT_ERR' })
        }),
      }
      const target = new AcpVirtualHarness(client, { deviceId: 'host-1', name: 'Host' }, 'antigravity')
      const signal = new AbortController().signal
      try {
        const workspace = await target.selectOrCreateWorkspace('/test')
        const sessionId = workspace.sessionIds[0]!
        let followIter: AsyncIterator<unknown> | undefined
        if (name === 'pre-stream with follow') {
          const s = await target.open('session/follow', { args: { request: { sessionId } } }, signal)
          followIter = s[Symbol.asyncIterator]()
          await followIter.next()
        }
        const res = await target.dispatch('session/prompt', {
          args: { request: { sessionId, content: [{ type: 'text', text: 'Hello' }, { type: 'image', mediaType: 'image/png', data }] } },
        }, signal)
        expect(res).toMatchObject({ ok: false, error: { code: 'PROMPT_ERR' } })
        const history = await target.dispatch('session/history', { args: { request: { sessionId } } }, signal) as {
          ok: true; value: { records: Array<{ event: { type: string; data: unknown } }> }
        }
        if (name === 'post-stream failure') {
          expect(history.value.records.map(r => r.event.type)).toContain('assistant/message')
          expect(history.value.records.find(r => r.event.type === 'turn/end')?.event.data).toMatchObject({
            reason: { kind: 'error', error: { code: 'PROMPT_ERR', message: 'Prompt failed' } },
          })
          return
        }
        expect(history.value.records).toEqual([])
        expect((target as unknown as { imageAttachments: Map<string, unknown> }).imageAttachments.size).toBe(0)
        expect((target as unknown as { follows: Set<unknown> }).follows.size).toBe(0)
        expect(streamClose).toHaveBeenCalledTimes(1)
        if (followIter) {
          // Consuming the closed follow iterator drains queued pre-prompt items and finishes so UI resyncs cleanly.
          while (!(await followIter.next()).done) { /* drain */ }
        }
        client.prompt.mockResolvedValueOnce({})
        expect(await target.dispatch('session/prompt', { args: { request: { sessionId, content: [{ type: 'text', text: 'Retry' }] } } }, signal))
          .toMatchObject({ ok: true })
      } finally { await target.close() }
    } })))
  })

  it('keeps projection asOfSeq monotonic with seq after >10 history events, validates session/rename and syncs title cache', async () => {
    let onFrame!: (frame: AgentAcpFrameData) => void
    const client = {
      ...fakeAcp(),
      listSessions: vi.fn(async () => [{ conversationId: 'remote-history', title: 'New session - 2026-10-18T14:29:07.000Z', createdAt: 1, updatedAt: 2 }]),
      openStream: vi.fn(async (_id: string, handler: typeof onFrame) => { onFrame = handler; return { close: async () => undefined } }),
    }
    const cache = new AcpSessionHistoryCache()
    const target = new AcpVirtualHarness(client, { deviceId: 'host-1', name: 'Host' }, 'opencode', undefined, cache)
    const signal = new AbortController().signal
    const sessionId = 'opencode:remote-history'
    try {
      await target.selectOrCreateWorkspace('/test')
      const followStream = await target.open('session/follow', { args: { request: { sessionId } } }, signal)
      const iter = followStream[Symbol.asyncIterator]()
      await iter.next()
      for (let i = 0; i < 4; i++) {
        await target.dispatch('session/prompt', { args: { request: { sessionId, content: [{ type: 'text', text: `msg ${i}` }] } } }, signal)
        onFrame({ streamId: 's1', frame: { method: 'session/update', params: { sessionId: 'remote-history', update: { sessionUpdate: 'agent_message_chunk', text: `reply ${i}` } } } })
        onFrame({ streamId: 's1', frame: { method: 'session/update', params: { sessionId: 'remote-history', update: { sessionUpdate: 'prompt_completed', stopReason: 'end_turn' } } } })
      }
      // >10 durable events in history; asOfSeq remains in projection seq space.
      const history = await target.dispatch('session/history', { args: { request: { sessionId } } }, signal) as {
        ok: true; value: { cursor: number; projections: { asOfSeq: number } }
      }
      expect(history.value.cursor).toBeGreaterThan(10)
      expect(history.value.projections.asOfSeq).toBeLessThan(history.value.cursor)
      await expect(target.dispatch('session/list', { args: {} }, signal)).resolves.toMatchObject({
        ok: true,
        value: { items: [expect.objectContaining({ projections: expect.objectContaining({ asOfSeq: history.value.projections.asOfSeq }) })] },
      })

      await expect(target.dispatch('session/rename', { args: { request: { sessionId, title: '   ' } } }, signal))
        .resolves.toMatchObject({ ok: false, error: { code: 'bad-request' } })
      const renamed = await target.dispatch('session/rename', { args: { request: { sessionId, title: '  Renamed Title  ' } } }, signal) as {
        ok: true; value: { title: string; seq: number }
      }
      expect(renamed).toEqual({ ok: true, value: { title: 'Renamed Title', seq: expect.any(Number) } })
      expect(renamed.value.seq).toBeGreaterThan(history.value.projections.asOfSeq)

      // Native title update via live update syncs the history cache.
      const s2 = new AcpVirtualHarness(client, { deviceId: 'host-1', name: 'Host' }, 'opencode', undefined, cache)
      const client2 = { ...fakeAcp(), listSessions: vi.fn(async () => [{ conversationId: 'c2', title: 'Initial', createdAt: 1, updatedAt: 2 }]) }
      const h2 = new AcpVirtualHarness(client2, { deviceId: 'host-1', name: 'Host' }, 'opencode', undefined, cache)
      await h2.selectOrCreateWorkspace('/test2')
      const liveTitles = (h2 as unknown as { titles: { applyNative: (s: unknown, t: string) => void }; sessions: Map<string, unknown> })
      liveTitles.titles.applyNative(liveTitles.sessions.get('opencode:c2'), 'Recovered Title')
      expect(cache.getStale('opencode:c2')?.title).toBe('Recovered Title')
      await h2.close()
      await s2.close()
      await iter.return?.()
    } finally { await target.close() }
  })

  it('bounds large ACP history pages by message cap, turnWindow, and byte budget without gaps or loops', async () => {
    const buildTurns = (turnCount: number, replySize: number) => {
      const events: Array<{ type: 'event'; event: { type: string; seq: number; time: number; data: unknown; surfaceOp?: 'append' } }> = []
      let seq = 0
      for (let turn = 1; turn <= turnCount; turn += 1) {
        const payload = `turn-${turn}:` + 'x'.repeat(replySize)
        events.push(
          { type: 'event', event: { type: 'turn/start', seq: seq++, time: turn, data: { turn } } },
          { type: 'event', event: { type: 'step/start', seq: seq++, time: turn, data: { turn, step: 1 } } },
          { type: 'event', event: { type: 'user/message', seq: seq++, time: turn, data: { id: `u-${turn}`, role: 'user', content: [{ type: 'text', text: `Prompt ${turn}` }] }, surfaceOp: 'append' } },
          { type: 'event', event: { type: 'assistant/message', seq: seq++, time: turn, data: { turn, step: 1, message: { id: `a-${turn}`, role: 'assistant', content: [{ type: 'text', text: payload }] } }, surfaceOp: 'append' } },
          { type: 'event', event: { type: 'step/end', seq: seq++, time: turn, data: { turn, step: 1 } } },
          { type: 'event', event: { type: 'turn/end', seq: seq++, time: turn, data: { turn, reason: { kind: 'completed' } } } },
        )
      }
      return events
    }

    await runScenarios([
      {
        name: 'clamps maxMessages=500 and enforces 256 KiB budget across follow, history, and page with lossless cursor walk',
        run: async () => {
          const events = buildTurns(80, 4 * 1024)
          const client = { ...fakeAcp(), loadSessionHistory: vi.fn(async () => events) }
          const target = new AcpVirtualHarness(client, { deviceId: 'host-1', name: 'Host' }, 'opencode')
          const controller = new AbortController()
          let iterator: AsyncIterator<unknown> | undefined
          try {
            const workspace = await target.selectOrCreateWorkspace('/test')
            const sessionId = workspace.sessionIds[0]!
            const followStream = await target.open(
              'session/follow',
              { args: { request: { address: { kind: 'session', sessionId }, maxMessages: 500 } } },
              controller.signal,
            )
            iterator = followStream[Symbol.asyncIterator]()
            const snapshot = (await iterator.next()).value as {
              type: string
              cursor: number
              hasMore: boolean
              records: Array<{ event: { seq: number } }>
            }
            expect(snapshot.type).toBe('snapshot')
            expect(snapshot.hasMore).toBe(true)
            expect(snapshot.records.length).toBeGreaterThan(0)
            expect(snapshot.records.length).toBeLessThanOrEqual(VIRTUAL_HISTORY_MAX_MESSAGES)
            expect(snapshot.cursor).toBe(snapshot.records.at(-1)!.event.seq)
            expect(utf8JsonByteLength(snapshot)).toBeLessThanOrEqual(VIRTUAL_HISTORY_MAX_BYTES)

            const history = await target.dispatch(
              'session/history',
              { args: { request: { sessionId, maxMessages: 500 } } },
              controller.signal,
            )
            expect(history.ok).toBe(true)
            if (!history.ok) throw new Error('history failed')
            expect(utf8JsonByteLength(history.value)).toBeLessThanOrEqual(VIRTUAL_HISTORY_MAX_BYTES)
            expect((history.value as { hasMore: boolean }).hasMore).toBe(true)

            const collected: number[] = []
            let beforeSeq: number | undefined
            let guard = 0
            while (guard++ < 100) {
              const page = await target.dispatch(
                'session/page',
                { args: { request: { address: { kind: 'session', sessionId }, maxMessages: 500, ...(beforeSeq === undefined ? {} : { beforeSeq }) } } },
                controller.signal,
              )
              expect(page.ok).toBe(true)
              if (!page.ok) throw new Error('page failed')
              const value = page.value as { records: Array<{ event: { seq: number } }>; hasMore: boolean }
              expect(value.records.length).toBeGreaterThan(0)
              expect(value.records.length).toBeLessThanOrEqual(VIRTUAL_HISTORY_MAX_MESSAGES)
              expect(utf8JsonByteLength(value)).toBeLessThanOrEqual(VIRTUAL_HISTORY_MAX_BYTES)
              collected.unshift(...value.records.map(entry => entry.event.seq))
              if (!value.hasMore) break
              beforeSeq = value.records[0]!.event.seq
            }
            expect(collected).toEqual(events.map(entry => entry.event.seq))
          } finally {
            controller.abort()
            await iterator?.return?.()
            await target.close()
          }
        },
      },
      {
        name: 'aligns integer and object turnWindow to turn boundaries and snaps cleanly under byte budget',
        run: async () => {
          const smallEvents = buildTurns(5, 32)
          const smallClient = { ...fakeAcp(), loadSessionHistory: vi.fn(async () => smallEvents) }
          const smallTarget = new AcpVirtualHarness(smallClient, { deviceId: 'host-1', name: 'Host' }, 'opencode')
          const signal = new AbortController().signal
          try {
            const workspace = await smallTarget.selectOrCreateWorkspace('/test')
            const sessionId = workspace.sessionIds[0]!

            const p1 = await smallTarget.dispatch('session/page', { args: { request: { sessionId, turnWindow: 2 } } }, signal)
            expect(p1.ok).toBe(true)
            if (!p1.ok) throw new Error('p1 failed')
            const v1 = p1.value as { records: Array<{ event: { seq: number; type: string } }>; hasMore: boolean }
            expect(v1.records[0]!.event.type).toBe('turn/start')
            expect(v1.records.map(entry => entry.event.seq)).toEqual(smallEvents.slice(18, 30).map(e => e.event.seq))
            expect(v1.hasMore).toBe(true)

            const p2 = await smallTarget.dispatch('session/page', { args: { request: { sessionId, beforeSeq: 18, turnWindow: 2 } } }, signal)
            expect(p2.ok).toBe(true)
            if (!p2.ok) throw new Error('p2 failed')
            const v2 = p2.value as { records: Array<{ event: { seq: number; type: string } }>; hasMore: boolean }
            expect(v2.records[0]!.event.type).toBe('turn/start')
            expect(v2.records.map(entry => entry.event.seq)).toEqual(smallEvents.slice(6, 18).map(e => e.event.seq))
            expect(v2.hasMore).toBe(true)

            const p3 = await smallTarget.dispatch('session/page', { args: { request: { sessionId, beforeSeq: 6, turnWindow: 2 } } }, signal)
            expect(p3.ok).toBe(true)
            if (!p3.ok) throw new Error('p3 failed')
            const v3 = p3.value as { records: Array<{ event: { seq: number; type: string } }>; hasMore: boolean }
            expect(v3.records[0]!.event.type).toBe('turn/start')
            expect(v3.records.map(entry => entry.event.seq)).toEqual(smallEvents.slice(0, 6).map(e => e.event.seq))
            expect(v3.hasMore).toBe(false)

            const objPage = await smallTarget.dispatch(
              'session/page',
              { args: { request: { sessionId, maxMessages: 500, turnWindow: { minMessages: 15, minTurns: 2 } } } },
              signal,
            )
            expect(objPage.ok).toBe(true)
            if (!objPage.ok) throw new Error('objPage failed')
            const objValue = objPage.value as { records: Array<{ event: { seq: number; type: string } }>; hasMore: boolean }
            expect(objValue.records[0]!.event.type).toBe('turn/start')
            expect(objValue.records.map(entry => entry.event.seq)).toEqual(smallEvents.slice(12, 30).map(e => e.event.seq))
            expect(objValue.hasMore).toBe(true)
          } finally {
            await smallTarget.close()
          }

          const heavyEvents = buildTurns(3, 150 * 1024)
          const heavyClient = { ...fakeAcp(), loadSessionHistory: vi.fn(async () => heavyEvents) }
          const heavyTarget = new AcpVirtualHarness(heavyClient, { deviceId: 'host-1', name: 'Host' }, 'opencode')
          try {
            const workspace = await heavyTarget.selectOrCreateWorkspace('/heavy')
            const sessionId = workspace.sessionIds[0]!
            const first = await heavyTarget.dispatch('session/page', { args: { request: { sessionId, turnWindow: 2 } } }, signal)
            expect(first.ok).toBe(true)
            if (!first.ok) throw new Error('heavy first failed')
            const firstVal = first.value as { records: Array<{ event: { seq: number; type: string } }>; hasMore: boolean }
            expect(firstVal.records[0]!.event.type).toBe('turn/start')
            expect(firstVal.records.map(entry => entry.event.seq)).toEqual(heavyEvents.slice(12, 18).map(e => e.event.seq))
            expect(firstVal.hasMore).toBe(true)
            expect(utf8JsonByteLength(firstVal)).toBeLessThanOrEqual(VIRTUAL_HISTORY_MAX_BYTES)
          } finally {
            await heavyTarget.close()
          }
        },
      },
      {
        name: 'returns a single oversized newest event without empty-page infinite loops',
        run: async () => {
          const events = [
            ...buildTurns(1, 32),
            {
              type: 'event' as const,
              event: {
                type: 'assistant/message',
                seq: 6,
                time: 2,
                data: { turn: 2, step: 1, message: { id: 'giant', role: 'assistant', content: [{ type: 'text', text: 'z'.repeat(320 * 1024) }] } },
                surfaceOp: 'append' as const,
              },
            },
          ]
          const client = { ...fakeAcp(), loadSessionHistory: vi.fn(async () => events) }
          const target = new AcpVirtualHarness(client, { deviceId: 'host-1', name: 'Host' }, 'opencode')
          const signal = new AbortController().signal
          try {
            const workspace = await target.selectOrCreateWorkspace('/oversized')
            const sessionId = workspace.sessionIds[0]!
            const first = await target.dispatch('session/page', { args: { request: { sessionId, maxMessages: 200 } } }, signal)
            expect(first.ok).toBe(true)
            if (!first.ok) throw new Error('oversized first failed')
            const firstVal = first.value as { records: Array<{ event: { seq: number } }>; hasMore: boolean }
            expect(firstVal.records.map(entry => entry.event.seq)).toEqual([6])
            expect(firstVal.hasMore).toBe(true)

            const second = await target.dispatch('session/page', { args: { request: { sessionId, beforeSeq: 6, maxMessages: 200 } } }, signal)
            expect(second.ok).toBe(true)
            if (!second.ok) throw new Error('oversized second failed')
            const secondVal = second.value as { records: Array<{ event: { seq: number } }>; hasMore: boolean }
            expect(secondVal.records.map(entry => entry.event.seq)).toEqual([0, 1, 2, 3, 4, 5])
            expect(secondVal.hasMore).toBe(false)
          } finally {
            await target.close()
          }
        },
      },
      {
        name: 'compacts a >4 MiB newest ACP record on session/history below MAX_SECURE_MESSAGE_BYTES without mutating session.events and advances cursor',
        run: async () => {
          const hugePayload = 'q'.repeat(4 * 1024 * 1024 + 64 * 1024)
          const events = [
            ...buildTurns(1, 32),
            {
              type: 'event' as const,
              event: {
                type: 'assistant/message',
                seq: 6,
                time: 2,
                data: {
                  turn: 2,
                  step: 1,
                  message: {
                    id: 'acp-giant-4m',
                    role: 'assistant',
                    content: [{ type: 'text', text: hugePayload }],
                  },
                },
                surfaceOp: 'append' as const,
              },
            },
          ]
          const client = { ...fakeAcp(), loadSessionHistory: vi.fn(async () => events) }
          const target = new AcpVirtualHarness(client, { deviceId: 'host-1', name: 'Host' }, 'opencode')
          const signal = new AbortController().signal
          try {
            const workspace = await target.selectOrCreateWorkspace('/oversized-4m')
            const sessionId = workspace.sessionIds[0]!
            const history = await target.dispatch('session/history', { args: { request: { sessionId, maxMessages: 200 } } }, signal)
            expect(history.ok).toBe(true)
            if (!history.ok) throw new Error('oversized 4m history failed')
            const historyVal = history.value as {
              records: Array<{ event: { seq: number; data: Record<string, unknown> } }>
              events: Array<{ event: { seq: number; data: Record<string, unknown> } }>
              hasMore: boolean
            }
            expect(historyVal.records).toHaveLength(1)
            expect(historyVal.events).toHaveLength(1)
            expect(historyVal.records[0]!.event.seq).toBe(6)
            expect(historyVal.records[0]!.event.data.truncated).toBe(true)
            expect(historyVal.hasMore).toBe(true)

            const rpcBytes = encodeMessage(createRpcResponse('req-acp-4m', history.value))
            expect(rpcBytes.byteLength).toBeLessThanOrEqual(MAX_SECURE_MESSAGE_BYTES)
            expect(() => new SecureMessageCodec().encode(rpcBytes)).not.toThrow()

            // Source session.events must remain untouched.
            const storedSession = (target as unknown as {
              sessions: Map<string, { events: Array<{ event: { data: { message?: { content?: Array<{ text?: string }> } } } }> }>
            }).sessions.get(sessionId)!
            expect(storedSession.events[6]!.event.data.message!.content![0]!.text).toBe(hugePayload)

            // Next page via beforeSeq advances cleanly to older records.
            const older = await target.dispatch('session/page', { args: { request: { sessionId, beforeSeq: 6, maxMessages: 200 } } }, signal)
            expect(older.ok).toBe(true)
            if (!older.ok) throw new Error('oversized 4m older page failed')
            const olderVal = older.value as { records: Array<{ event: { seq: number } }>; hasMore: boolean }
            expect(olderVal.records.map(entry => entry.event.seq)).toEqual([0, 1, 2, 3, 4, 5])
            expect(olderVal.hasMore).toBe(false)
          } finally {
            await target.close()
          }
        },
      },
      {
        name: 'returns explicit response-too-large when ACP projections envelope exceeds transport hard cap',
        run: async () => {
          const events = buildTurns(1, 32)
          const client = { ...fakeAcp(), loadSessionHistory: vi.fn(async () => events) }
          const target = new AcpVirtualHarness(client, { deviceId: 'host-1', name: 'Host' }, 'opencode')
          const signal = new AbortController().signal
          try {
            const workspace = await target.selectOrCreateWorkspace('/oversized-envelope')
            const sessionId = workspace.sessionIds[0]!
            const session = (target as unknown as {
              sessions: Map<string, { title?: string }>
            }).sessions.get(sessionId)!
            session.title = 'T'.repeat(MAX_SECURE_MESSAGE_BYTES)

            const history = await target.dispatch('session/history', { args: { request: { sessionId } } }, signal)
            expect(history).toMatchObject({
              ok: false,
              error: { code: 'response-too-large' },
            })

            await expect(
              target.open('session/follow', { args: { request: { sessionId } } }, signal),
            ).rejects.toMatchObject({
              code: 'response-too-large',
              retryable: false,
            })
          } finally {
            await target.close()
          }
        },
      },
      {
        name: 'hydrates paginated Host history incrementally on session/page and session/attachment without caching partial pages as complete',
        run: async () => {
          const olderEvents = [
            { type: 'event', event: { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } } },
            {
              type: 'event',
              event: {
                type: 'user/message',
                seq: 1,
                time: 2,
                data: {
                  id: 'u-old',
                  role: 'user',
                  content: [
                    { type: 'text', text: 'older' },
                    { type: 'image', attachment: { attachmentId: 'agy-image:old-1', mediaType: 'image/png', bytes: 3 }, data: 'AQID' },
                  ],
                  source: { kind: 'user' },
                },
              },
            },
            { type: 'event', event: { type: 'turn/end', seq: 2, time: 3, data: { turn: 1, reason: { kind: 'completed' } } } },
          ]
          const newerEvents = [
            { type: 'event', event: { type: 'turn/start', seq: 3, time: 4, data: { turn: 2 } } },
            {
              type: 'event',
              event: {
                type: 'user/message',
                seq: 4,
                time: 5,
                data: { id: 'u-new', role: 'user', content: [{ type: 'text', text: 'newer' }], source: { kind: 'user' } },
              },
            },
            { type: 'event', event: { type: 'turn/end', seq: 5, time: 6, data: { turn: 2, reason: { kind: 'completed' } } } },
          ]
          const loadSessionDetails = vi.fn(async (_sid: string, _backend?: string, _signal?: AbortSignal, options?: { beforeSeq?: number; maxMessages?: number }) => {
            if (options?.beforeSeq === undefined) {
              return { events: newerEvents, hasMore: true, oldestSeq: 3 }
            }
            return { events: olderEvents, hasMore: false, oldestSeq: 0 }
          })
          const cache = new AcpSessionHistoryCache()
          const client = {
            ...fakeAcp(),
            supportsHistoryPagination: () => true,
            loadSessionDetails,
          }
          const target = new AcpVirtualHarness(client, { deviceId: 'host-1', name: 'Host' }, 'antigravity', undefined, cache)
          const signal = new AbortController().signal
          try {
            const workspace = await target.selectOrCreateWorkspace('/paged-agy')
            const sessionId = workspace.sessionIds[0]!

            const page1 = await target.dispatch('session/history', { args: { request: { sessionId, maxMessages: 60 } } }, signal)
            expect(page1.ok).toBe(true)
            if (!page1.ok) throw new Error('history page 1 failed')
            expect((page1.value as { hasMore: boolean; records: Array<{ event: { seq: number } }> }).hasMore).toBe(true)
            expect((page1.value as { records: Array<{ event: { seq: number } }> }).records.map(r => r.event.seq)).toEqual([3, 4, 5])
            expect(loadSessionDetails).toHaveBeenCalledWith(sessionId, 'antigravity', undefined, { maxMessages: 60 })
            // Partial Host page must not be treated as a complete full-session cache.
            expect(cache.getFresh(sessionId)).toBeUndefined()

            const page2 = await target.dispatch('session/page', { args: { request: { sessionId, beforeSeq: 3, maxMessages: 60 } } }, signal)
            expect(page2.ok).toBe(true)
            if (!page2.ok) throw new Error('session/page 2 failed')
            expect((page2.value as { hasMore: boolean; records: Array<{ event: { seq: number } }> }).hasMore).toBe(false)
            expect((page2.value as { records: Array<{ event: { seq: number } }> }).records.map(r => r.event.seq)).toEqual([0, 1, 2])
            expect(loadSessionDetails).toHaveBeenLastCalledWith(sessionId, 'antigravity', undefined, { beforeSeq: 3, maxMessages: 60 })

            // Cross-page attachment lookup walks older pages when attachment is not on the first page.
            const target2 = new AcpVirtualHarness(
              { ...fakeAcp(), supportsHistoryPagination: () => true, loadSessionDetails },
              { deviceId: 'host-1', name: 'Host' },
              'antigravity',
            )
            try {
              const ws2 = await target2.selectOrCreateWorkspace('/paged-agy-2')
              const sid2 = ws2.sessionIds[0]!
              const att = await target2.dispatch('session/attachment', { args: { request: { sessionId: sid2, attachmentId: 'agy-image:old-1' } } }, signal)
              expect(att).toMatchObject({ ok: true, value: { data: 'AQID' } })
            } finally {
              await target2.close()
            }
          } finally {
            await target.close()
          }
        },
      },
    ])
  })

  it('uses incremental cache sync during live pushes without calling getStale or full set once cached', async () => {
    let onFrame!: (frame: AgentAcpFrameData) => void
    const seededEvent = {
      type: 'event' as const,
      event: { type: 'user/message', seq: 0, time: 1, data: { content: [{ type: 'text', text: 'Seeded prompt' }] } },
    }
    const client = {
      ...fakeAcp(),
      loadSessionHistory: vi.fn(async () => [seededEvent]),
      openStream: vi.fn(async (_id: string, handler: typeof onFrame) => {
        onFrame = handler
        return { close: async () => undefined }
      }),
    }
    const cache = new AcpSessionHistoryCache()
    const target = new AcpVirtualHarness(client, { deviceId: 'host', name: 'Host' }, 'opencode', undefined, cache)
    const signal = new AbortController().signal
    try {
      const workspace = await target.selectOrCreateWorkspace('/live-cache')
      const sessionId = workspace.sessionIds[0]!
      const request = { sessionId }

      // Initial hydration populates cache via full set once.
      const initialHistory = await target.dispatch('session/history', { args: { request } }, signal)
      expect(initialHistory).toMatchObject({ ok: true, value: { records: [seededEvent] } })

      const getStaleSpy = vi.spyOn(cache, 'getStale')
      const setSpy = vi.spyOn(cache, 'set')
      const appendSpy = vi.spyOn(cache, 'appendEvent')
      const updateMetadataSpy = vi.spyOn(cache, 'updateMetadata')

      // Start a live prompt and stream multiple tool/assistant events.
      await target.dispatch('session/prompt', {
        args: { request: { sessionId, content: [{ type: 'text', text: 'Run incremental check' }] } },
      }, signal)
      for (let i = 0; i < 5; i += 1) {
        onFrame({
          frame: {
            method: 'session/update',
            params: {
              sessionId: 'remote-history',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: `call-${i}`,
                title: `tool-${i}`,
                status: 'completed',
                rawInput: { step: i },
                rawOutput: `ok-${i}`,
              },
            },
          },
        } as AgentAcpFrameData)
      }
      onFrame({
        frame: {
          method: 'session/update',
          params: {
            sessionId: 'remote-history',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done!' } },
          },
        },
      } as AgentAcpFrameData)
      onFrame({
        frame: {
          method: 'session/update',
          params: {
            sessionId: 'remote-history',
            update: { sessionUpdate: 'prompt_completed' },
          },
        },
      } as AgentAcpFrameData)

      expect(getStaleSpy).not.toHaveBeenCalled()
      expect(setSpy).not.toHaveBeenCalled()
      expect(appendSpy).toHaveBeenCalled()
      expect(updateMetadataSpy).toHaveBeenCalled()

      const history = await target.dispatch('session/history', { args: { request } }, signal) as {
        ok: true
        value: { records: Array<{ type: 'event'; event: { seq: number; type: string } }> }
      }
      expect(history.ok).toBe(true)
      const fresh = cache.getFresh(sessionId)
      const stale = cache.getStale(sessionId)
      expect(fresh).toBeDefined()
      expect(stale).toBeDefined()
      expect(fresh!.events).toEqual(history.value.records)
      expect(stale!.events).toEqual(history.value.records)
      expect(fresh!.stale).toBe(false)
      expect(fresh!.hydrated).toBe(true)
    } finally {
      await target.close()
    }
  })

  it('falls back to full set on prompt rollback, LRU eviction, and preserves staleHistory hostUpdatedAt', async () => {
    await runScenarios(['prompt rollback', 'lru eviction', 'staleHistory preservation'].map(name => ({
      name,
      run: async () => {
        const seededEvent = {
          type: 'event' as const,
          event: { type: 'user/message', seq: 0, time: 1, data: { content: [{ type: 'text', text: 'Seeded' }] } },
        }
        let onFrame!: (frame: AgentAcpFrameData) => void
        const client = {
          ...fakeAcp(),
          listSessions: vi.fn(async () => [{ conversationId: 'remote-history', title: 'Remote history', createdAt: 1, updatedAt: 500 }]),
          loadSessionHistory: vi.fn(async () => [seededEvent]),
          openStream: vi.fn(async (_id: string, handler: typeof onFrame) => {
            onFrame = handler
            return { close: async () => undefined }
          }),
        }
        const cache = new AcpSessionHistoryCache()
        const target = new AcpVirtualHarness(client, { deviceId: 'host', name: 'Host' }, 'opencode', undefined, cache)
        const signal = new AbortController().signal
        try {
          const workspace = await target.selectOrCreateWorkspace('/fallback-cases')
          const sessionId = workspace.sessionIds[0]!
          const request = { sessionId }

          if (name === 'prompt rollback') {
            await target.dispatch('session/history', { args: { request } }, signal)
            const setSpy = vi.spyOn(cache, 'set')
            client.prompt.mockRejectedValueOnce(new Error('upstream prompt rejected'))
            const result = await target.dispatch('session/prompt', {
              args: { request: { sessionId, content: [{ type: 'text', text: 'Will fail' }] } },
            }, signal)
            expect(result).toMatchObject({ ok: false })
            // Rollback shrinks session.events back to 1, so updateMetadata returns false and falls back to set.
            expect(setSpy).toHaveBeenCalledTimes(1)
            const cached = cache.getFresh(sessionId)
            expect(cached?.events).toEqual([seededEvent])
            expect(cached?.stale).toBe(false)
          } else if (name === 'lru eviction') {
            await target.dispatch('session/history', { args: { request } }, signal)
            // Evict sessionId by filling 32 other sessions in the LRU cache.
            for (let i = 0; i < 32; i += 1) {
              cache.set(`opencode:evict-${i}`, {
                events: [seededEvent],
                blank: false,
                hydrated: true,
                hostUpdatedAt: i,
              })
            }
            expect(cache.getStale(sessionId)).toBeUndefined()
            const setSpy = vi.spyOn(cache, 'set')
            const appendSpy = vi.spyOn(cache, 'appendEvent')

            await target.dispatch('session/prompt', {
              args: { request: { sessionId, content: [{ type: 'text', text: 'After eviction' }] } },
            }, signal)
            onFrame({
              frame: {
                method: 'session/update',
                params: { sessionId: 'remote-history', update: { sessionUpdate: 'prompt_completed' } },
              },
            } as AgentAcpFrameData)

            // First push after eviction falls back to set once to restore full history; later pushes append incrementally.
            expect(setSpy).toHaveBeenCalledTimes(1)
            expect(appendSpy.mock.results.some(r => r.value === false)).toBe(true)
            expect(appendSpy.mock.results.some(r => typeof r.value === 'number')).toBe(true)
            const cached = cache.getFresh(sessionId)
            expect(cached?.events[0]).toEqual(seededEvent)
            expect(cached?.events.length).toBeGreaterThan(1)
          } else {
            // Seed a stale cached entry with an older hostUpdatedAt (100), then force loadSessionHistory to fail
            // so AcpVirtualHarness restores from stale cache with session.staleHistory = true.
            cache.set(sessionId, {
              events: [seededEvent],
              blank: false,
              hydrated: false,
              stale: true,
              hostUpdatedAt: 100,
            })
            client.loadSessionHistory.mockRejectedValueOnce(new Error('host busy'))
            await target.dispatch('session/history', { args: { request } }, signal)
            const getStaleSpy = vi.spyOn(cache, 'getStale')
            const setSpy = vi.spyOn(cache, 'set')

            await target.dispatch('session/rename', { args: { request: { sessionId, title: 'Renamed while stale' } } }, signal)
            expect(getStaleSpy).not.toHaveBeenCalled()
            expect(setSpy).not.toHaveBeenCalled()
            expect(cache.getHostUpdatedAt(sessionId)).toBe(100)
            const cached = cache.getStale(sessionId)
            expect(cached?.hostUpdatedAt).toBe(100)
            expect(cached?.stale).toBe(true)
            expect(cached?.hydrated).toBe(false)
            expect(cached?.title).toBe('Renamed while stale')
          }
        } finally {
          await target.close()
        }
      },
    })))
  })

  it('enforces MAX_ACP_CACHED_EVENTS_PER_SESSION truncation and mutation isolation in AcpSessionHistoryCache', () => {
    const cache = new AcpSessionHistoryCache()
    const makeEvent = (seq: number, label = `msg-${seq}`) => ({
      type: 'event' as const,
      event: { type: 'user/message', seq, time: seq, data: { nested: { label } } },
    })

    // Seed MAX_ACP_CACHED_EVENTS_PER_SESSION events (seq 0..9999).
    const initialEvents = Array.from({ length: MAX_ACP_CACHED_EVENTS_PER_SESSION }, (_, seq) => makeEvent(seq))
    const selectedModel = { provider: 'opencode', model: 'anthropic/sonnet' }
    const v0 = cache.set('s1', {
      events: initialEvents,
      blank: false,
      hydrated: true,
      stale: false,
      hostUpdatedAt: 10,
      selectedModel,
      permissionPreset: 'workspace-write',
    })

    // Append event #10,000 (total 10,001) -> trims oldest event (seq 0), keeps 1..10000, sets truncated: true.
    const pushed1 = makeEvent(MAX_ACP_CACHED_EVENTS_PER_SESSION, 'mutable-1')
    const mutableModel = { provider: 'opencode', model: 'anthropic/opus' }
    const v1 = cache.appendEvent('s1', pushed1, {
      blank: false,
      hydrated: true,
      stale: false,
      hostUpdatedAt: 11,
      selectedModel: mutableModel,
      permissionPreset: 'danger-full-access',
    }, v0, MAX_ACP_CACHED_EVENTS_PER_SESSION, 0, MAX_ACP_CACHED_EVENTS_PER_SESSION - 1)
    expect(v1).toBeTypeOf('number')

    // Mutate caller objects after appendEvent; cached copy must remain isolated.
    ;(pushed1.event.data as { nested: { label: string } }).nested.label = 'corrupted'
    mutableModel.model = 'corrupted-model'

    // Append event #10,001 (total 10,002) -> still succeeds incrementally while staying capped at 10,000.
    const pushed2 = makeEvent(MAX_ACP_CACHED_EVENTS_PER_SESSION + 1, 'second-over-cap')
    const v2 = cache.appendEvent('s1', pushed2, {
      blank: false,
      hydrated: true,
      stale: false,
      hostUpdatedAt: 12,
      selectedModel: { provider: 'opencode', model: 'anthropic/opus' },
      permissionPreset: 'danger-full-access',
    }, v1 as number, MAX_ACP_CACHED_EVENTS_PER_SESSION + 1, 1, MAX_ACP_CACHED_EVENTS_PER_SESSION)
    expect(v2).toBeTypeOf('number')

    // updateMetadata after truncation preserves truncated: true and isolates metadata mutations.
    const updatedModel = { provider: 'opencode', model: 'anthropic/haiku' }
    const v3 = cache.updateMetadata('s1', {
      blank: false,
      hydrated: true,
      stale: false,
      hostUpdatedAt: 13,
      selectedModel: updatedModel,
    }, v2 as number, MAX_ACP_CACHED_EVENTS_PER_SESSION + 2, 2, MAX_ACP_CACHED_EVENTS_PER_SESSION + 1)
    expect(v3).toBeTypeOf('number')
    updatedModel.model = 'mutated-after-update'

    // Truncated entries are not returned by getFresh, only getStale.
    expect(cache.getFresh('s1')).toBeUndefined()
    const snapshot = cache.getStale('s1')
    expect(snapshot).toBeDefined()
    expect(snapshot!.truncated).toBe(true)
    expect(snapshot!.events).toHaveLength(MAX_ACP_CACHED_EVENTS_PER_SESSION)
    expect(snapshot!.events[0]!.event.seq).toBe(2)
    expect(snapshot!.events[snapshot!.events.length - 2]!.event.data).toEqual({ nested: { label: 'mutable-1' } })
    expect(snapshot!.events[snapshot!.events.length - 1]!.event.seq).toBe(MAX_ACP_CACHED_EVENTS_PER_SESSION + 1)
    expect(snapshot!.selectedModel).toEqual({ provider: 'opencode', model: 'anthropic/haiku' })
    expect(snapshot!.permissionPreset).toBeUndefined()
  })

  it('prevents cross-instance event splicing or metadata tearing on a shared cache with identical (length, lastSeq)', async () => {
    const cache = new AcpSessionHistoryCache()
    const eventsA = [
      { type: 'event' as const, event: { type: 'user/message', seq: 0, time: 1, data: { content: [{ type: 'text', text: 'A0' }] } } },
      { type: 'event' as const, event: { type: 'assistant/message', seq: 1, time: 2, data: { content: [{ type: 'text', text: 'A1' }] } } },
    ]
    const eventsB = [
      { type: 'event' as const, event: { type: 'user/message', seq: 0, time: 10, data: { content: [{ type: 'text', text: 'B0' }] } } },
      { type: 'event' as const, event: { type: 'assistant/message', seq: 1, time: 11, data: { content: [{ type: 'text', text: 'B1' }] } } },
    ]
    let onFrameA!: (frame: AgentAcpFrameData) => void
    const clientA = {
      ...fakeAcp(),
      listSessions: vi.fn(async () => [{ conversationId: 'remote-history', title: 'Title A', createdAt: 1, updatedAt: 100 }]),
      loadSessionHistory: vi.fn(async () => [...eventsA]),
      openStream: vi.fn(async (_id: string, handler: typeof onFrameA) => {
        onFrameA = handler
        return { close: async () => undefined }
      }),
    }
    const clientB = {
      ...fakeAcp(),
      listSessions: vi.fn(async () => [{ conversationId: 'remote-history', title: 'Title B', createdAt: 1, updatedAt: 200 }]),
      loadSessionHistory: vi.fn(async () => [...eventsB]),
    }

    const harnessA = new AcpVirtualHarness(clientA, { deviceId: 'host', name: 'Host' }, 'opencode', undefined, cache)
    const harnessB = new AcpVirtualHarness(clientB, { deviceId: 'host', name: 'Host' }, 'opencode', undefined, cache)
    const signal = new AbortController().signal
    try {
      const wsA = await harnessA.selectOrCreateWorkspace('/shared-cache')
      const sessionId = wsA.sessionIds[0]!
      await harnessA.dispatch('session/history', { args: { request: { sessionId } } }, signal)

      // Open follow stream on A so it can receive a late live frame after B overwrites the cache.
      await harnessA.open('session/follow', { args: { request: { sessionId } } }, signal)

      // Harness B hydrates authoritative [B0, B1] with same (length=2, lastSeq=1) into the shared cache.
      await harnessB.selectOrCreateWorkspace('/shared-cache')
      await harnessB.dispatch('session/history', { args: { request: { sessionId } } }, signal)
      expect(cache.getFresh(sessionId)?.events).toEqual(eventsB)

      // 1) Late live frame on A must fail version check in appendEvent and NOT splice A2 onto [B0, B1].
      const appendSpy = vi.spyOn(cache, 'appendEvent')
      const setSpy = vi.spyOn(cache, 'set')
      onFrameA({
        frame: {
          method: 'session/update',
          params: {
            sessionId: 'remote-history',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'A2-late' } },
          },
        },
      } as AgentAcpFrameData)

      expect(appendSpy).toHaveBeenCalled()
      expect(appendSpy.mock.results[0]?.value).toBe(false)
      expect(setSpy).toHaveBeenCalledTimes(1)
      const afterLatePush = cache.getStale(sessionId)!
      expect(afterLatePush.events.slice(0, 2)).toEqual(eventsA)
      expect(afterLatePush.events.length).toBeGreaterThan(2)

      // 2) Overwrite cache again with B's history matching A's new length and lastSeq,
      //    then rename & close A: updateMetadata must fail version check so A's metadata is never torn onto B's events.
      const eventsBMatched = afterLatePush.events.map((entry, idx) => ({
        type: 'event' as const,
        event: {
          type: entry.event.type,
          seq: entry.event.seq,
          time: 10 + idx,
          data: { content: [{ type: 'text', text: `B${idx}` }] },
        },
      }))
      cache.set(sessionId, {
        events: eventsBMatched,
        blank: false,
        hydrated: true,
        stale: false,
        title: 'Title B',
        hostUpdatedAt: 200,
      })

      const updateSpy = vi.spyOn(cache, 'updateMetadata')
      setSpy.mockClear()
      await harnessA.dispatch('session/rename', { args: { request: { sessionId, title: 'Renamed A' } } }, signal)
      expect(updateSpy).toHaveBeenCalled()
      expect(updateSpy.mock.results[0]?.value).toBe(false)
      expect(setSpy).toHaveBeenCalledTimes(1)
      const afterRename = cache.getStale(sessionId)!
      expect(afterRename.title).toBe('Renamed A')
      expect(afterRename.events.slice(0, 2)).toEqual(eventsA)

      // Overwrite again with B's history, then close A -> must also fail closed rather than applying A's metadata to B's events.
      cache.set(sessionId, {
        events: eventsBMatched,
        blank: false,
        hydrated: true,
        stale: false,
        title: 'Title B',
        hostUpdatedAt: 200,
      })
      updateSpy.mockClear()
      setSpy.mockClear()
      await harnessA.close()
      expect(updateSpy).toHaveBeenCalled()
      expect(updateSpy.mock.results[0]?.value).toBe(false)
      expect(setSpy).toHaveBeenCalledTimes(1)
      const afterClose = cache.getStale(sessionId)!
      expect(afterClose.title).toBe('Renamed A')
      expect(afterClose.events.slice(0, 2)).toEqual(eventsA)
    } finally {
      await harnessA.close()
      await harnessB.close()
    }
  })

  it('forces full cache sync in loadOlderHostPage when prepending and re-sorting at >= MAX_ACP_CACHED_EVENTS_PER_SESSION with unchanged lastSeq', async () => {
    const makeEvent = (seq: number, text = `msg-${seq}`) => ({
      type: 'event' as const,
      event: { type: 'user/message', seq, time: seq, data: { content: [{ type: 'text', text }] } },
    })

    // Initial page has 10,000 events: seq 100..10100 with a hole at seq 500.
    const initialPage: Array<ReturnType<typeof makeEvent>> = []
    for (let seq = 100; seq <= 100 + MAX_ACP_CACHED_EVENTS_PER_SESSION; seq += 1) {
      if (seq === 500) continue
      initialPage.push(makeEvent(seq))
    }
    expect(initialPage).toHaveLength(MAX_ACP_CACHED_EVENTS_PER_SESSION)

    const olderPage = [makeEvent(99, 'older-99'), makeEvent(500, 'backfilled-hole-500')]
    const loadSessionDetails = vi.fn(async (
      _sessionId: string,
      _backend?: string,
      _signal?: AbortSignal,
      options?: { beforeSeq?: number; maxMessages?: number },
    ) => {
      if (options?.beforeSeq === undefined) {
        return { events: initialPage, hasMore: true, oldestSeq: 100 }
      }
      return { events: olderPage, hasMore: false, oldestSeq: 99 }
    })

    const client = {
      ...fakeAcp(),
      supportsHistoryPagination: () => true,
      loadSessionDetails,
    }
    const cache = new AcpSessionHistoryCache()
    const target = new AcpVirtualHarness(client, { deviceId: 'host', name: 'Host' }, 'opencode', undefined, cache)
    const signal = new AbortController().signal
    try {
      const ws = await target.selectOrCreateWorkspace('/older-page-cap')
      const sessionId = ws.sessionIds[0]!
      await target.dispatch('session/history', { args: { request: { sessionId } } }, signal)

      const setSpy = vi.spyOn(cache, 'set')
      const updateSpy = vi.spyOn(cache, 'updateMetadata')

      // Request history before seq 100 to trigger loadOlderHostPage.
      await target.dispatch('session/history', { args: { request: { sessionId, beforeSeq: 100, limit: 1 } } }, signal)

      expect(loadSessionDetails).toHaveBeenCalledTimes(2)
      expect(setSpy).toHaveBeenCalledTimes(1)
      expect(updateSpy).not.toHaveBeenCalled()

      const cached = cache.getStale(sessionId)!
      expect(cached.truncated).toBe(true)
      expect(cached.events).toHaveLength(MAX_ACP_CACHED_EVENTS_PER_SESSION)
      expect(cached.events[0]!.event.seq).toBe(101)
      expect(cached.events[cached.events.length - 1]!.event.seq).toBe(100 + MAX_ACP_CACHED_EVENTS_PER_SESSION)
      expect(cached.events.find(e => e.event.seq === 500)).toEqual(makeEvent(500, 'backfilled-hole-500'))
    } finally {
      await target.close()
    }
  })

  it('refuses to clear cap-truncated flag in updateMetadata and appendEvent when truncated is omitted', () => {
    const cache = new AcpSessionHistoryCache()
    const makeEvent = (seq: number) => ({
      type: 'event' as const,
      event: { type: 'user/message', seq, time: seq, data: { content: [{ type: 'text', text: `m-${seq}` }] } },
    })

    // Case 1: set() triggers cap truncation (10,005 -> keeps 5..10004).
    const overCap = Array.from({ length: MAX_ACP_CACHED_EVENTS_PER_SESSION + 5 }, (_, seq) => makeEvent(seq))
    const vSet = cache.set('cap-set', {
      events: overCap,
      blank: false,
      hydrated: true,
      stale: false,
      hostUpdatedAt: 10,
    })
    expect(cache.getFresh('cap-set')).toBeUndefined()
    expect(cache.updateMetadata(
      'cap-set',
      { blank: false, hydrated: true, stale: false, hostUpdatedAt: 11 },
      vSet,
      MAX_ACP_CACHED_EVENTS_PER_SESSION,
      5,
      MAX_ACP_CACHED_EVENTS_PER_SESSION + 4,
    )).toBe(false)
    expect(cache.getFresh('cap-set')).toBeUndefined()
    expect(cache.getStale('cap-set')?.truncated).toBe(true)

    // Case 2: appendEvent() triggers cap truncation (10,000 -> 10,001 -> keeps 1..10000).
    const exactCap = Array.from({ length: MAX_ACP_CACHED_EVENTS_PER_SESSION }, (_, seq) => makeEvent(seq))
    const v0 = cache.set('cap-append', {
      events: exactCap,
      blank: false,
      hydrated: true,
      stale: false,
      hostUpdatedAt: 10,
    })
    const v1 = cache.appendEvent(
      'cap-append',
      makeEvent(MAX_ACP_CACHED_EVENTS_PER_SESSION),
      { blank: false, hydrated: true, stale: false, hostUpdatedAt: 11 },
      v0,
      MAX_ACP_CACHED_EVENTS_PER_SESSION,
      0,
      MAX_ACP_CACHED_EVENTS_PER_SESSION - 1,
    )
    expect(v1).toBeTypeOf('number')
    expect(cache.updateMetadata(
      'cap-append',
      { blank: false, hydrated: true, stale: false, hostUpdatedAt: 12 },
      v1 as number,
      MAX_ACP_CACHED_EVENTS_PER_SESSION,
      1,
      MAX_ACP_CACHED_EVENTS_PER_SESSION,
    )).toBe(false)
    expect(cache.getFresh('cap-append')).toBeUndefined()
    expect(cache.getStale('cap-append')?.truncated).toBe(true)

    // Case 3: appendEvent() on a non-cap truncated entry must not silently clear truncated.
    const vSmall = cache.set('host-truncated', {
      events: [makeEvent(10), makeEvent(11)],
      blank: false,
      hydrated: true,
      stale: false,
      truncated: true,
      hostUpdatedAt: 10,
    })
    expect(cache.appendEvent(
      'host-truncated',
      makeEvent(12),
      { blank: false, hydrated: true, stale: false, hostUpdatedAt: 11 },
      vSmall,
      2,
      10,
      11,
    )).toBe(false)
    expect(cache.getFresh('host-truncated')).toBeUndefined()
    expect(cache.getStale('host-truncated')?.truncated).toBe(true)
  })

  it('rejects non-safe-integer counts/versions and preserves cache invariants when metadata cloning throws', () => {
    const cache = new AcpSessionHistoryCache()
    const makeEvent = (seq: number) => ({
      type: 'event' as const,
      event: { type: 'user/message', seq, time: seq, data: { content: [{ type: 'text', text: `m-${seq}` }] } },
    })

    const fullEvents = Array.from({ length: MAX_ACP_CACHED_EVENTS_PER_SESSION }, (_, seq) => makeEvent(seq))
    const vCap = cache.set('s-cap', {
      events: fullEvents,
      blank: false,
      hydrated: true,
      stale: false,
      truncated: true,
      hostUpdatedAt: 10,
    })

    for (const badCount of [Infinity, -Infinity, NaN, 10000.5, -1, Number.MAX_SAFE_INTEGER + 1]) {
      expect(cache.appendEvent(
        's-cap',
        makeEvent(MAX_ACP_CACHED_EVENTS_PER_SESSION),
        { blank: false, hydrated: true, stale: false, truncated: true, hostUpdatedAt: 11 },
        vCap,
        badCount,
        0,
        MAX_ACP_CACHED_EVENTS_PER_SESSION - 1,
      )).toBe(false)
      expect(cache.updateMetadata(
        's-cap',
        { blank: false, hydrated: true, stale: false, truncated: true, hostUpdatedAt: 11 },
        vCap,
        badCount,
        0,
        MAX_ACP_CACHED_EVENTS_PER_SESSION - 1,
      )).toBe(false)
    }

    // Throwing getter on selectedModel causes both structuredClone and JSON.stringify fallback to throw;
    // cache must remain untouched and stay at 10,000.
    const uncloneableModel = Object.defineProperty({ provider: 'opencode', model: 'bad' }, 'boom', {
      enumerable: true,
      get() {
        throw new Error('metadata clone boom')
      },
    }) as unknown as {
      provider: string
      model: string
    }
    expect(() => cache.appendEvent(
      's-cap',
      makeEvent(MAX_ACP_CACHED_EVENTS_PER_SESSION),
      { blank: false, hydrated: true, stale: false, truncated: true, hostUpdatedAt: 12, selectedModel: uncloneableModel },
      vCap,
      MAX_ACP_CACHED_EVENTS_PER_SESSION,
      0,
      MAX_ACP_CACHED_EVENTS_PER_SESSION - 1,
    )).toThrow()

    expect(cache.getVersion('s-cap')).toBe(vCap)
    const afterThrowCap = cache.getStale('s-cap')!
    expect(afterThrowCap.events).toHaveLength(MAX_ACP_CACHED_EVENTS_PER_SESSION)
    expect(afterThrowCap.events[afterThrowCap.events.length - 1]!.event.seq).toBe(MAX_ACP_CACHED_EVENTS_PER_SESSION - 1)

    // Same exception-safety guarantee below cap.
    const vSmall = cache.set('s-small', {
      events: [makeEvent(0)],
      blank: false,
      hydrated: true,
      stale: false,
      hostUpdatedAt: 10,
    })
    expect(() => cache.appendEvent(
      's-small',
      makeEvent(1),
      { blank: false, hydrated: true, stale: false, hostUpdatedAt: 11, selectedModel: uncloneableModel },
      vSmall,
      1,
      0,
      0,
    )).toThrow()
    expect(cache.getVersion('s-small')).toBe(vSmall)
    expect(cache.getStale('s-small')!.events).toHaveLength(1)
  })

  it('triggers only a single cache.set on initial OpenCode hydration with a placeholder title', async () => {
    const seededEvent = {
      type: 'event' as const,
      event: { type: 'user/message', seq: 0, time: 1, data: { content: [{ type: 'text', text: 'Explain incremental cache' }] } },
    }
    const client = {
      ...fakeAcp(),
      listSessions: vi.fn(async () => [{
        conversationId: 'remote-history',
        title: 'New session - 2026-01-01T00:00:00.000Z',
        createdAt: 1,
        updatedAt: 100,
      }]),
      loadSessionHistory: vi.fn(async () => [seededEvent]),
    }
    const cache = new AcpSessionHistoryCache()
    const setSpy = vi.spyOn(cache, 'set')
    const updateMetadataSpy = vi.spyOn(cache, 'updateMetadata')
    const target = new AcpVirtualHarness(client, { deviceId: 'host', name: 'Host' }, 'opencode', undefined, cache)
    const signal = new AbortController().signal
    try {
      const ws = await target.selectOrCreateWorkspace('/opencode-placeholder-title')
      const sessionId = ws.sessionIds[0]!
      await target.dispatch('session/history', { args: { request: { sessionId } } }, signal)

      expect(setSpy).toHaveBeenCalledTimes(1)
      expect(updateMetadataSpy).toHaveBeenCalledTimes(1)
      const cached = cache.getFresh(sessionId)
      expect(cached?.title).toBe('Explain incremental cache')
      expect(cached?.titleFromPrompt).toBe(true)
      expect(cached?.blank).toBe(false)
    } finally {
      await target.close()
    }
  })
})

it.each(['claude', 'hermes', 'kimi', 'copilot'] as const)('%s routes direct files and terminal streams through ACP tools', async backend => {
  const client = { ...fakeAcp(), workspaceToolCall: vi.fn(async () => ({ entries: [] })) }
  const target = new AcpVirtualHarness(client, { deviceId: 'host', name: 'Host' }, backend)
  const signal = new AbortController().signal
  const scope = `${backend}:saved`
  try {
    const args = { workspaceFileScopeId: scope, path: '.' }
    expect(await target.dispatch('workspaceFiles/list', { args }, signal)).toMatchObject({ ok: true })
    expect(client.workspaceToolCall).toHaveBeenCalledWith('saved', backend, 'workspaceFiles/list', args, signal)
    await target.open('terminal/follow', { args: { agentId: scope, id: 'term', attachmentId: 'attachment' } }, signal)
    expect(client.openStream).toHaveBeenLastCalledWith('saved', expect.any(Function), expect.any(Function), signal,
      { backend, endpoint: 'terminal/follow', args: { agentId: scope, id: 'term', attachmentId: 'attachment' } })
  } finally { await target.close() }
})
it('preserves strictly monotonic seq across high-seq paginated hydration and live session/follow pushes', async () => {
  let onFrame!: (frame: AgentAcpFrameData) => void
  const client = {
    ...fakeAcp(),
    supportsHistoryPagination: () => true,
    loadSessionDetails: vi.fn(async () => ({
      events: [
        { type: 'event', event: { type: 'user/message', seq: 500, time: 10, data: { id: 'u-500', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } } } },
        { type: 'event', event: { type: 'assistant/message', seq: 501, time: 11, data: { turn: 1, message: { id: 'a-501', role: 'assistant', content: [{ type: 'text', text: 'prev' }] } } } },
      ],
      hasMore: true,
      oldestSeq: 500,
    })),
    openStream: vi.fn(async (_sid: string, handler: typeof onFrame) => {
      onFrame = handler
      return { close: async () => undefined }
    }),
  }
  const target = new AcpVirtualHarness(client, { deviceId: 'host', name: 'Host' }, 'antigravity')
  const signal = new AbortController().signal
  try {
    const ws = await target.selectOrCreateWorkspace('/high-seq')
    const sessionId = ws.sessionIds[0]!
    const stream = await target.open('session/follow', { args: { request: { address: { kind: 'session', sessionId } } } }, signal)
    const iterator = stream[Symbol.asyncIterator]()
    const snap = (await iterator.next()).value as { type: string; cursor: number; records: Array<{ event: { seq: number } }> }
    expect(snap).toMatchObject({ type: 'snapshot', cursor: 501 })

    onFrame({ streamId: 's-1', frame: { method: 'session/update', params: { sessionId: 'remote-history', update: { sessionUpdate: 'agent_thought', content: { type: 'text', text: 'thinking' } } } } })
    onFrame({ streamId: 's-1', frame: { method: 'session/update', params: { sessionId: 'remote-history', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } } } } })

    expect((await iterator.next()).value).toMatchObject({ type: 'event', event: { type: 'turn/start', seq: 502 } })
    expect((await iterator.next()).value).toMatchObject({ type: 'event', event: { type: 'step/start', seq: 503 } })
    await iterator.return?.()
  } finally {
    await target.close()
  }
})
