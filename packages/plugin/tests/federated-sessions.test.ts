import { describe, expect, it, vi } from 'vitest'
import {
  FederatedSessions,
  type FederatedSessionTransport,
} from '../src/federated-sessions.js'
import type { TypertGatewayRequest, TypertRpcResult } from '../src/typert-gateway-contract.js'
import { TypertGatewaySwitch } from '../src/typert-gateway-switch.js'

async function* streamOf(...values: unknown[]): AsyncGenerator<unknown> {
  for (const value of values) yield value
}

function controlledStream() {
  const values: unknown[] = []
  const waiters: Array<(result: IteratorResult<unknown>) => void> = []
  let closed = false
  let returnCalls = 0
  const close = (): void => {
    if (closed) return
    closed = true
    for (const waiter of waiters.splice(0)) waiter({ done: true, value: undefined })
  }
  const iterator: AsyncIterator<unknown> = {
    async next() {
      if (values.length > 0) return { done: false, value: values.shift()! }
      if (closed) return { done: true, value: undefined }
      return await new Promise<IteratorResult<unknown>>(resolve => waiters.push(resolve))
    },
    async return() {
      returnCalls += 1
      close()
      return { done: true, value: undefined }
    },
  }
  return {
    iterable: { [Symbol.asyncIterator]: () => iterator } as AsyncIterable<unknown>,
    push(value: unknown): void {
      const waiter = waiters.shift()
      if (waiter !== undefined) waiter({ done: false, value })
      else if (!closed) values.push(value)
    },
    close,
    get returnCalls(): number { return returnCalls },
  }
}

const remoteId = (value: string): string => `remote~host-b~${value}`

function setupRemote(overrides: Partial<FederatedSessionTransport> = {}) {
  const workspaceFrame = {
    type: 'baseline',
    value: {
      items: [{
        workspaceId: 'ws-remote',
        path: '/srv/project',
        title: 'Project',
        sessionIds: ['s-remote'],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      }],
      archivedSessionIds: ['s-archived'],
      pinnedSessionIds: ['s-pinned'],
    },
  }
  const transport: FederatedSessionTransport = {
    invoke: vi.fn(async (_deviceId: string, request: TypertGatewayRequest) => {
      if (request.namespace === 'session' && request.method === 'list') {
        return {
          items: [
            { sessionId: 's-remote', updatedAt: 200, running: false, blank: false, agentAvailable: true, parentSessionId: 's-parent' },
            { sessionId: 's-archived', updatedAt: 100, running: false, blank: false, agentAvailable: true },
          ],
        }
      }
      return { sessionId: 's-new' }
    }),
    dispatch: vi.fn(async (_deviceId: string, endpoint: string): Promise<TypertRpcResult> => {
      if (endpoint === '$events/result') return { ok: true, value: undefined }
      if (endpoint === 'session/create') return { ok: true, value: { sessionId: 's-new' } }
      return { ok: true, value: { accepted: true } }
    }),
    open: vi.fn(async (_deviceId: string, endpoint: string) => {
      if (endpoint === 'workspace/follow') return streamOf(workspaceFrame)
      if (endpoint === 'session/follow') {
        return streamOf(
          {
            type: 'snapshot',
            header: { id: 's-remote', parentSession: 's-parent', createdAt: 0, version: 3, isSeeded: false },
            cursor: 1,
            records: [],
            hasMore: false,
            projections: {},
          },
          {
            type: 'append',
            entry: { type: 'event', event: { type: 'assistant/message', seq: 2, time: 1, data: { sessionId: 's-remote' } } },
          },
        )
      }
      if (endpoint === '$events') {
        return streamOf(
          { type: 'ready', clientId: 'remote-client-1', host: { home: '/home/remote' } },
          { type: 'emit', event: 'api-session/status', args: ['s-remote', true] },
          { type: 'emit', event: 'api-session/added', args: [{ sessionId: 's-added', updatedAt: 300, running: false, blank: false, agentAvailable: true }] },
          { type: 'emit', event: 'settings/document-updated', args: ['ignored'] },
          {
            type: 'waterfall',
            event: 'approval/request',
            eventId: 'evt-approval',
            agentId: 's-remote',
            request: { sessionId: 's-remote', toolName: 'bash' },
          },
        )
      }
      return streamOf()
    }),
    ...overrides,
  }
  const federation = new FederatedSessions(transport)
  federation.add('host-b', 'Office PC')
  return { federation, transport, workspaceFrame }
}

describe('FederatedSessions', () => {
  it('merges remote Session rows into the local list with Host-scoped identities', async () => {
    const { federation, transport } = setupRemote()
    const local = vi.fn(async () => ({
      items: [
        { sessionId: 's-local', updatedAt: 150, running: false, blank: false, agentAvailable: true },
      ],
    }))
    const result = await federation.invoke({
      namespace: 'session', method: 'list', args: {}, signal: new AbortController().signal,
    }, local)
    expect(result.handled).toBe(true)
    expect(result.value).toEqual({
      items: [
        expect.objectContaining({ sessionId: remoteId('s-remote'), parentSessionId: remoteId('s-parent'), updatedAt: 200 }),
        expect.objectContaining({ sessionId: 's-local', updatedAt: 150 }),
        expect.objectContaining({ sessionId: remoteId('s-archived'), updatedAt: 100 }),
      ],
    })
    expect(transport.invoke).toHaveBeenCalledWith('host-b', expect.objectContaining({
      namespace: 'session', method: 'list', args: { _request: {} },
    }))
  })

  it('projects only the selected native DSH Workspaces once a subset is chosen', async () => {
    const { federation } = setupRemote()
    const local = vi.fn(async () => ({
      items: [{ sessionId: 's-local', updatedAt: 150, running: false, blank: false, agentAvailable: true }],
    }))
    const localStream = streamOf({
      type: 'baseline',
      value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] },
    })
    const stream = await federation.open('workspace/follow', { args: {} }, new AbortController().signal, async () => localStream)
    for await (const _frame of stream!) { /* Load the remote Workspace membership. */ }
    federation.setWorkspaceSelection('host-b', [])
    const empty = await federation.invoke({
      namespace: 'session', method: 'list', args: {}, signal: new AbortController().signal,
    }, local)
    expect(empty.value).toEqual({ items: [expect.objectContaining({ sessionId: 's-local' })] })
    federation.setWorkspaceSelection('host-b', ['ws-remote'])
    const selected = await federation.invoke({
      namespace: 'session', method: 'list', args: {}, signal: new AbortController().signal,
    }, local)
    expect(selected.value).toEqual({ items: [
      expect.objectContaining({ sessionId: remoteId('s-remote') }),
      expect.objectContaining({ sessionId: 's-local' }),
      expect.objectContaining({ sessionId: remoteId('s-archived') }),
    ] })
  })

  it('loads Workspace membership before filtering the first Session list', async () => {
    const { federation, transport, workspaceFrame } = setupRemote()
    workspaceFrame.value.items.push({
      workspaceId: 'ws-other', path: '/srv/other', title: 'Other', sessionIds: ['s-other'],
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
    })
    const order: string[] = []
    const originalOpen = vi.mocked(transport.open)
    const originalOpenImpl = originalOpen.getMockImplementation()
    vi.mocked(transport.open).mockImplementation(async (deviceId, endpoint, payload, signal) => {
      if (endpoint === 'workspace/follow') order.push('workspace-snapshot')
      if (originalOpenImpl === undefined) throw new Error('Missing original open implementation.')
      return await originalOpenImpl(deviceId, endpoint, payload, signal)
    })
    vi.mocked(transport.invoke).mockImplementation(async (_deviceId, request) => {
      if (request.namespace === 'session' && request.method === 'list') {
        order.push('session-list')
        return {
          items: [
            { sessionId: 's-remote', updatedAt: 200, running: false, blank: false, agentAvailable: true },
            { sessionId: 's-other', updatedAt: 300, running: false, blank: false, agentAvailable: true },
            { sessionId: 's-archived', updatedAt: 100, running: false, blank: false, agentAvailable: true },
          ],
        }
      }
      return {}
    })
    federation.setWorkspaceSelection('host-b', ['ws-remote'])
    const local = vi.fn(async () => ({ items: [] }))
    const result = await federation.invoke({
      namespace: 'session', method: 'list', args: {}, signal: new AbortController().signal,
    }, local)
    expect(result.value).toEqual({ items: [
      expect.objectContaining({ sessionId: remoteId('s-remote') }),
      expect.objectContaining({ sessionId: remoteId('s-archived') }),
    ] })
    expect(result.value).not.toEqual(expect.objectContaining({
      items: expect.arrayContaining([expect.objectContaining({ sessionId: remoteId('s-other') })]),
    }))
    expect(order).toEqual(['workspace-snapshot', 'session-list'])
  })

  it('keeps a virtual backend source limited to its selected Workspace sessions', async () => {
    const { federation, transport, workspaceFrame } = setupRemote()
    workspaceFrame.value.items.push({
      workspaceId: 'ws-other', path: '/srv/other', title: 'Other', sessionIds: ['s-other'],
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
    })
    vi.mocked(transport.invoke).mockImplementation(async (_deviceId, request) =>
      request.namespace === 'session' && request.method === 'list'
        ? { items: [
          { sessionId: 's-remote', updatedAt: 200, running: false, blank: false, agentAvailable: true },
          { sessionId: 's-other', updatedAt: 300, running: false, blank: false, agentAvailable: true },
        ] }
        : {})
    federation.setWorkspaceSelection('host-b', [])
    const virtualKey = 'host-b#virtual#codex#ws-remote'
    federation.add(virtualKey, 'Office PC', ['ws-remote'], true)
    const local = vi.fn(async () => ({ items: [] }))
    const result = await federation.invoke({
      namespace: 'session', method: 'list', args: {}, signal: new AbortController().signal,
    }, local)
    expect(result.value).toEqual({ items: [
      expect.objectContaining({ sessionId: `remote~${encodeURIComponent(virtualKey)}~s-remote` }),
    ] })
  })

  it('routes a remote Session mutation with a native Session identity and scopes its result', async () => {
    const { federation, transport } = setupRemote()
    const local = vi.fn(async () => ({ items: [] }))
    const result = await federation.invoke({
      namespace: 'session',
      method: 'create',
      args: { request: { workspaceId: remoteId('ws-remote') } },
      signal: new AbortController().signal,
    }, local)
    expect(result).toEqual({ handled: true, value: { sessionId: remoteId('s-new') } })
    expect(local).not.toHaveBeenCalled()
    expect(transport.invoke).toHaveBeenCalledWith('host-b', expect.objectContaining({
      namespace: 'session',
      method: 'create',
      args: { request: { workspaceId: 'ws-remote' } },
    }))
  })

  it('routes carrier unary calls and maps returned identities without touching local calls', async () => {
    const { federation, transport } = setupRemote()
    const localDispatch = vi.fn(async (): Promise<TypertRpcResult> => ({ ok: true, value: 'local' }))
    await expect(federation.dispatch(
      'session/create',
      { args: { request: { workspaceId: remoteId('ws-remote') } } },
      new AbortController().signal,
      localDispatch,
    )).resolves.toEqual({ ok: true, value: { sessionId: remoteId('s-new') } })
    expect(transport.dispatch).toHaveBeenCalledWith('host-b', 'session/create', {
      args: { request: { workspaceId: 'ws-remote' } },
    }, expect.any(AbortSignal))
    expect(localDispatch).not.toHaveBeenCalled()

    localDispatch.mockClear()
    await expect(federation.dispatch('session/list', { args: { query: 'local' } }, new AbortController().signal, localDispatch))
      .resolves.toEqual({ ok: true, value: 'local' })
    expect(localDispatch).toHaveBeenCalledOnce()
  })

  it('passes local Workspace increments through while keeping remote Workspaces grouped and labelled', async () => {
    const { federation } = setupRemote()
    const local = streamOf(
      {
        type: 'baseline',
        value: {
          items: [{ workspaceId: 'ws-local', path: 'D:/local', title: 'Local', sessionIds: ['s-local'], createdAt: '', updatedAt: '' }],
          archivedSessionIds: [], pinnedSessionIds: [],
        },
      },
      { type: 'order', workspaceIds: ['ws-local'] },
      { type: 'archived', archivedSessionIds: [] },
      { type: 'pinned', pinnedSessionIds: [] },
    )
    const stream = await federation.open('workspace/follow', { args: {} }, new AbortController().signal, async () => local)
    const frames = []
    for await (const frame of stream!) frames.push(frame)
    expect(frames[0]).toMatchObject({
      type: 'baseline',
      value: {
        items: [
          { workspaceId: 'ws-local' },
          {
            workspaceId: remoteId('ws-remote'),
            title: 'Office PC · Project',
            sessionIds: [remoteId('s-remote'), remoteId('s-archived')],
          },
        ],
        archivedSessionIds: [remoteId('s-archived')],
        pinnedSessionIds: [remoteId('s-pinned')],
      },
    })
    const baselineWorkspace = (frames[0] as {
      value: { items: Array<Record<string, unknown>> }
    }).value.items[1]
    expect(baselineWorkspace?.sourceSessionIds).toEqual([remoteId('s-remote')])
    expect(frames[1]).toEqual({ type: 'order', workspaceIds: ['ws-local', remoteId('ws-remote')] })
    expect(frames[2]).toEqual({ type: 'archived', archivedSessionIds: [remoteId('s-archived')] })
  })

  it('streams native remote Session follow output with scoped identities', async () => {
    const { federation, transport } = setupRemote()
    const local = vi.fn(async () => streamOf())
    const stream = await federation.open(
      'session/follow',
      { args: { request: { address: { kind: 'session', sessionId: remoteId('s-remote') } } } },
      new AbortController().signal,
      local,
    )
    const frames = []
    for await (const frame of stream!) frames.push(frame)
    expect(local).not.toHaveBeenCalled()
    expect(transport.open).toHaveBeenCalledWith('host-b', 'session/follow', {
      args: { request: { address: { kind: 'session', sessionId: 's-remote' } } },
    }, expect.any(AbortSignal))
    expect(frames).toEqual([
      expect.objectContaining({ type: 'snapshot', header: expect.objectContaining({ id: remoteId('s-remote'), parentSession: remoteId('s-parent') }) }),
      expect.objectContaining({ type: 'append', entry: { type: 'event', event: expect.objectContaining({ data: { sessionId: remoteId('s-remote') } }) } }),
    ])
  })

  it('merges Remote events, scopes waterfall requests, and routes their replies back with the remote client id', async () => {
    const { federation, transport } = setupRemote()
    const signal = new AbortController().signal
    const localReady = { type: 'ready', clientId: 'local-client', host: { home: 'D:/local' } }
    const stream = await federation.open('$events', { args: {} }, signal, async () => streamOf(localReady))
    const iterator = stream![Symbol.asyncIterator]()
    await expect(iterator.next()).resolves.toEqual({ done: false, value: localReady })
    await expect(iterator.next()).resolves.toEqual({
      done: false,
      value: { type: 'emit', event: 'api-session/status', args: [remoteId('s-remote'), true] },
    })
    await expect(iterator.next()).resolves.toEqual({
      done: false,
      value: {
        type: 'emit', event: 'api-session/added',
        args: [expect.objectContaining({ sessionId: remoteId('s-added') })],
      },
    })
    await expect(iterator.next()).resolves.toEqual({
      done: false,
      value: {
        type: 'waterfall', event: 'approval/request', eventId: remoteId('evt-approval'), agentId: remoteId('s-remote'),
        request: { sessionId: remoteId('s-remote'), toolName: 'bash' },
      },
    })
    await iterator.return?.()

    await expect(federation.dispatch('$events/result', {
      args: {
        clientId: 'local-client', eventId: remoteId('evt-approval'),
        outcome: { kind: 'result', value: 'allow' },
      },
    }, signal, async () => ({ ok: true, value: undefined }))).resolves.toEqual({ ok: true, value: undefined })
    expect(transport.dispatch).toHaveBeenCalledWith('host-b', '$events/result', {
      args: {
        clientId: 'remote-client-1', eventId: 'evt-approval',
        outcome: { kind: 'result', value: 'allow' },
      },
    }, signal)
  })

  it('selects the federated path through the installed Gateway while keeping the local authority', async () => {
    const { federation } = setupRemote()
    const localInvoke = vi.fn(async (request: TypertGatewayRequest) => request.namespace === 'session' && request.method === 'list'
      ? { items: [{ sessionId: 's-local', updatedAt: 150 }] }
      : 'local')
    const localDispatch = vi.fn(async (..._args: unknown[]): Promise<TypertRpcResult> => ({
      ok: true, value: { items: [{ sessionId: 's-local', updatedAt: 150 }] },
    }))
    const localOpen = vi.fn(async (..._args: unknown[]): Promise<AsyncIterable<unknown>> =>
      streamOf({ type: 'ready', clientId: 'local-client', host: { home: 'D:/local' } }))
    const gateway = {
      invoke: localInvoke,
      dispatchRpc: localDispatch,
      openWireStream: localOpen,
    }
    const switching = new TypertGatewaySwitch(gateway)
    switching.install()
    switching.setFederation(federation)
    try {
      const signal = new AbortController().signal
      const listed = await gateway.invoke({ namespace: 'session', method: 'list', args: {}, signal })
      expect(listed).toEqual({
        items: [
          expect.objectContaining({ sessionId: remoteId('s-remote') }),
          expect.objectContaining({ sessionId: 's-local' }),
          expect.objectContaining({ sessionId: remoteId('s-archived') }),
        ],
      })
      await expect(gateway.dispatchRpc('session/list', { args: {} }, signal, {})).resolves.toEqual({
        ok: true,
        value: {
          items: [
            expect.objectContaining({ sessionId: remoteId('s-remote') }),
            expect.objectContaining({ sessionId: 's-local' }),
            expect.objectContaining({ sessionId: remoteId('s-archived') }),
          ],
        },
      })
      const stream = await gateway.openWireStream('session/follow', {
        args: { request: { address: { kind: 'session', sessionId: remoteId('s-remote') } } },
      }, signal, {})
      const frames = []
      for await (const frame of stream) frames.push(frame)
      expect(frames[0]).toMatchObject({ type: 'snapshot', header: { id: remoteId('s-remote') } })
      expect(switching.status()).toEqual({ mode: 'local' })
    } finally {
      switching.restore()
    }
  })

  it('filters search hits to checked Workspace membership and maps returned IDs', async () => {
    const { federation, transport, workspaceFrame } = setupRemote()
    workspaceFrame.value.items.push({
      workspaceId: 'ws-other', path: '/srv/other', title: 'Other', sessionIds: ['s-other'],
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
    })
    vi.mocked(transport.invoke).mockImplementation(async (_deviceId, request) => {
      if (request.namespace === 'session' && request.method === 'list') {
        return { items: [
          { sessionId: 's-remote', updatedAt: 200, running: false, blank: false, agentAvailable: true },
          { sessionId: 's-other', updatedAt: 300, running: false, blank: false, agentAvailable: true },
        ] }
      }
      if (request.namespace === 'session' && request.method === 'search') {
        return { items: [
          { sessionId: 's-remote', parentSessionId: 's-parent', updatedAt: 200 },
          { sessionId: 's-other', updatedAt: 300 },
        ], hasMore: true }
      }
      return {}
    })
    await federation.invoke({
      namespace: 'session', method: 'list', args: {}, signal: new AbortController().signal,
    }, async () => ({ items: [] }))
    federation.setWorkspaceSelection('host-b', ['ws-remote'])
    const result = await federation.invoke({
      namespace: 'session', method: 'search', args: { request: { query: 'project' } },
      signal: new AbortController().signal,
    }, async () => ({ items: [], hasMore: false }))
    expect(result.value).toEqual({
      items: [expect.objectContaining({
        sessionId: remoteId('s-remote'), parentSessionId: remoteId('s-parent'),
      })],
      hasMore: true,
    })
  })

  it('keeps multiple virtual backend sources disjoint in merged Session lists and searches', async () => {
    const { federation, transport, workspaceFrame } = setupRemote()
    workspaceFrame.value.items.push({
      workspaceId: 'ws-two', path: '/srv/two', title: 'Two', sessionIds: ['s-two'],
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
    })
    vi.mocked(transport.invoke).mockImplementation(async (_deviceId, request) => {
      if (request.method === 'list' || request.method === 'search') {
        return { items: [
          { sessionId: 's-remote', updatedAt: 200, running: false, blank: false, agentAvailable: true },
          { sessionId: 's-two', updatedAt: 300, running: false, blank: false, agentAvailable: true },
        ], hasMore: request.method === 'search' }
      }
      return {}
    })
    federation.setWorkspaceSelection('host-b', [])
    const firstKey = 'host-b#virtual#codex#ws-remote'
    const secondKey = 'host-b#virtual#codex#ws-two'
    federation.add(firstKey, 'Office PC', ['ws-remote'], true)
    federation.add(secondKey, 'Office PC', ['ws-two'], true)
    const listed = await federation.invoke({
      namespace: 'session', method: 'list', args: {}, signal: new AbortController().signal,
    }, async () => ({ items: [] }))
    expect(listed.value).toEqual({ items: [
      expect.objectContaining({ sessionId: `remote~${encodeURIComponent(secondKey)}~s-two` }),
      expect.objectContaining({ sessionId: `remote~${encodeURIComponent(firstKey)}~s-remote` }),
    ] })
    const searched = await federation.invoke({
      namespace: 'session', method: 'search', args: { request: { query: 'session' } },
      signal: new AbortController().signal,
    }, async () => ({ items: [], hasMore: false }))
    expect(searched.value).toEqual({ items: expect.arrayContaining([
      expect.objectContaining({ sessionId: `remote~${encodeURIComponent(firstKey)}~s-remote` }),
      expect.objectContaining({ sessionId: `remote~${encodeURIComponent(secondKey)}~s-two` }),
    ]), hasMore: true })
    expect((searched.value as { items: unknown[] }).items).toHaveLength(2)
  })

  it('drops forwarded Session events and waterfall routes outside the checked Workspace subset', async () => {
    const { federation, transport, workspaceFrame } = setupRemote()
    workspaceFrame.value.items.push({
      workspaceId: 'ws-other', path: '/srv/other', title: 'Other', sessionIds: ['s-other'],
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
    })
    vi.mocked(transport.invoke).mockImplementation(async (_deviceId, request) => {
      if (request.method === 'list') return { items: [
        { sessionId: 's-remote', updatedAt: 200, running: false, blank: false, agentAvailable: true },
        { sessionId: 's-other', updatedAt: 300, running: false, blank: false, agentAvailable: true },
      ] }
      return {}
    })
    await federation.invoke({
      namespace: 'session', method: 'list', args: {}, signal: new AbortController().signal,
    }, async () => ({ items: [] }))
    federation.setWorkspaceSelection('host-b', ['ws-remote'])
    vi.mocked(transport.open).mockImplementation(async (_deviceId, endpoint) => {
      if (endpoint !== '$events') return streamOf()
      return streamOf(
        { type: 'ready', clientId: 'remote-client-2' },
        { type: 'emit', event: 'api-session/status', args: ['s-other', true] },
        { type: 'emit', event: 'api-session/added', args: [{ sessionId: 's-other', updatedAt: 400, blank: false }] },
        { type: 'waterfall', event: 'approval/request', eventId: 'evt-other', agentId: 's-other',
          request: { sessionId: 's-other', toolName: 'bash' } },
        { type: 'emit', event: 'api-session/status', args: ['s-remote', true] },
        { type: 'waterfall', event: 'approval/request', eventId: 'evt-ok', agentId: 's-remote',
          request: { sessionId: 's-remote', toolName: 'bash' } },
      )
    })
    const localReady = { type: 'ready', clientId: 'local-client', host: { home: '/local' } }
    const stream = await federation.open('$events', { args: {} }, new AbortController().signal, async () => streamOf(localReady))
    const frames: unknown[] = []
    for await (const frame of stream!) frames.push(frame)
    expect(frames).toEqual([
      localReady,
      { type: 'emit', event: 'api-session/status', args: [remoteId('s-remote'), true] },
      {
        type: 'waterfall', event: 'approval/request', eventId: remoteId('evt-ok'), agentId: remoteId('s-remote'),
        request: { sessionId: remoteId('s-remote'), toolName: 'bash' },
      },
    ])
    await expect(federation.dispatch('$events/result', {
      args: { eventId: remoteId('evt-other'), clientId: 'x', outcome: { kind: 'result', value: 'allow' } },
    }, new AbortController().signal, async () => ({ ok: true, value: undefined }))).resolves.toBeUndefined()
  })

  it('routes workspace-file scopes and keeps an inbound remote-prefixed id inside its Host namespace', async () => {
    const { federation, transport } = setupRemote()
    const local = vi.fn(async () => ({ items: [] }))
    await federation.invoke({
      namespace: 'workspaceFiles', method: 'list',
      args: { workspaceFileScopeId: remoteId('s-remote'), path: 'src' },
      signal: new AbortController().signal,
    }, local)
    expect(local).not.toHaveBeenCalled()
    expect(transport.invoke).toHaveBeenCalledWith('host-b', expect.objectContaining({
      namespace: 'workspaceFiles', method: 'list',
      args: { workspaceFileScopeId: 's-remote', path: 'src' },
    }))
    vi.mocked(transport.invoke).mockImplementation(async (_deviceId, request) => {
      if (request.method === 'list') return { items: [
        { sessionId: 'remote~host-b~s-remote', updatedAt: 1, running: false, blank: false, agentAvailable: true },
      ] }
      return {}
    })
    const listed = await federation.invoke({
      namespace: 'session', method: 'list', args: {}, signal: new AbortController().signal,
    }, local)
    expect(listed.value).toEqual({ items: [
      expect.objectContaining({ sessionId: `remote~host-b~remote~host-b~s-remote` }),
    ] })
  })

  it('escapes the Host separator in scoped identifiers and decodes it on the client', async () => {
    const { transport } = setupRemote()
    const federation = new FederatedSessions(transport)
    federation.add('host~a', 'Office PC')
    const listed = await federation.invoke({
      namespace: 'session', method: 'list', args: {}, signal: new AbortController().signal,
    }, async () => ({ items: [] }))
    expect(listed.value).toEqual({ items: [
      expect.objectContaining({ sessionId: 'remote~host%7Ea~s-remote' }),
      expect.objectContaining({ sessionId: 'remote~host%7Ea~s-archived' }),
    ] })
  })

  it('closes event producers without hanging after a consumer stops', async () => {
    const { federation, transport } = setupRemote()
    const local = controlledStream()
    const remote = controlledStream()
    vi.mocked(transport.open).mockImplementation(async (_deviceId, endpoint, _payload, signal) => {
      if (endpoint !== '$events') return streamOf()
      signal.addEventListener('abort', () => { void remote.iterable[Symbol.asyncIterator]().return?.() }, { once: true })
      return remote.iterable
    })
    const signal = new AbortController().signal
    const stream = await federation.open('$events', { args: {} }, signal, async () => local.iterable)
    const iterator = stream![Symbol.asyncIterator]()
    const localReady = { type: 'ready', clientId: 'local-client' }
    local.push(localReady)
    await expect(iterator.next()).resolves.toEqual({ done: false, value: localReady })
    remote.push({ type: 'ready', clientId: 'remote-client' })
    remote.push({ type: 'emit', event: 'api-session/status', args: ['s-remote', true] })
    await expect(iterator.next()).resolves.toEqual({
      done: false, value: { type: 'emit', event: 'api-session/status', args: [remoteId('s-remote'), true] },
    })
    const closed = await Promise.race([
      iterator.return!(),
      new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), 500)),
    ])
    expect(closed).not.toBe('timeout')
    expect(local.returnCalls).toBeGreaterThan(0)
    expect(remote.returnCalls).toBeGreaterThan(0)
  })

  it('cleans up when the event consumer stops immediately after the first local frame', async () => {
    const { federation, transport } = setupRemote()
    const local = controlledStream()
    vi.mocked(transport.open).mockImplementation(async () => controlledStream().iterable)
    const stream = await federation.open('$events', { args: {} }, new AbortController().signal, async () => local.iterable)
    const iterator = stream![Symbol.asyncIterator]()
    local.push({ type: 'ready', clientId: 'local-client' })
    await iterator.next()
    const closed = await Promise.race([
      iterator.return!(),
      new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), 500)),
    ])
    expect(closed).not.toBe('timeout')
    expect(local.returnCalls).toBeGreaterThan(0)
  })

  it('wakes and closes an event consumer when its AbortSignal fires', async () => {
    const { federation, transport } = setupRemote()
    const local = controlledStream()
    const remote = controlledStream()
    vi.mocked(transport.open).mockImplementation(async (_deviceId, endpoint, _payload, signal) => {
      if (endpoint !== '$events') return streamOf()
      signal.addEventListener('abort', () => { void remote.iterable[Symbol.asyncIterator]().return?.() }, { once: true })
      return remote.iterable
    })
    const controller = new AbortController()
    const stream = await federation.open('$events', { args: {} }, controller.signal, async () => local.iterable)
    const iterator = stream![Symbol.asyncIterator]()
    local.push({ type: 'ready', clientId: 'local-client' })
    await iterator.next()
    const pending = iterator.next()
    controller.abort()
    await expect(Promise.race([
      pending,
      new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), 500)),
    ])).resolves.toEqual({ done: true, value: undefined })
    expect(local.returnCalls).toBeGreaterThan(0)
    expect(remote.returnCalls).toBeGreaterThan(0)
  })

  it('discards late events from a removed source after that source is added again', async () => {
    const { federation, transport } = setupRemote()
    const oldRemote = controlledStream()
    const newRemote = controlledStream()
    let eventStreamCount = 0
    vi.mocked(transport.open).mockImplementation(async (_deviceId, endpoint, _payload, signal) => {
      if (endpoint !== '$events') return streamOf()
      if (eventStreamCount++ === 0) return oldRemote.iterable
      signal.addEventListener('abort', () => { void newRemote.iterable[Symbol.asyncIterator]().return?.() }, { once: true })
      return newRemote.iterable
    })
    const oldLocal = controlledStream()
    const oldStream = await federation.open('$events', { args: {} }, new AbortController().signal,
      async () => oldLocal.iterable)
    const oldIterator = oldStream![Symbol.asyncIterator]()
    const localReady = { type: 'ready', clientId: 'local-client' }
    oldLocal.push(localReady)
    await oldIterator.next()
    oldRemote.push({ type: 'ready', clientId: 'old-client' })
    oldRemote.push({ type: 'emit', event: 'api-session/status', args: ['s-remote', true] })
    await oldIterator.next()

    federation.remove('host-b')
    federation.add('host-b', 'Office PC')
    const newLocal = controlledStream()
    const newStream = await federation.open('$events', { args: {} }, new AbortController().signal,
      async () => newLocal.iterable)
    const newIterator = newStream![Symbol.asyncIterator]()
    newLocal.push(localReady)
    await newIterator.next()
    newRemote.push({ type: 'ready', clientId: 'new-client' })
    newRemote.push({ type: 'emit', event: 'api-session/status', args: ['s-remote', true] })
    await expect(newIterator.next()).resolves.toEqual({
      done: false, value: { type: 'emit', event: 'api-session/status', args: [remoteId('s-remote'), true] },
    })

    oldLocal.close()
    const oldNext = oldIterator.next()
    oldRemote.push({ type: 'emit', event: 'api-session/status', args: ['s-remote', false] })
    await expect(Promise.race([
      oldNext,
      new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), 500)),
    ])).resolves.toEqual({ done: true, value: undefined })
    await newIterator.return?.()
  })

  it('opens terminal attach for a scoped Session through the Host-bound follow/write protocol', async () => {
    const { federation, transport } = setupRemote()
    const control = new AbortController()
    let attachmentId = ''
    vi.mocked(transport.open).mockImplementation(async (_deviceId, endpoint, payload, signal) => {
      if (endpoint !== 'terminal/follow') return streamOf()
      const args = (payload as { args: { agentId: string; id: string; attachmentId: string } }).args
      expect(args.agentId).toBe('s-remote')
      attachmentId = args.attachmentId
      return (async function* () {
        yield { type: 'snapshot', sequence: 0, screen: '', info: { id: args.id, state: 'running', controllerId: args.attachmentId } }
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      })()
    })
    vi.mocked(transport.dispatch).mockImplementation(async (_deviceId, endpoint, payload) => {
      if (endpoint === 'terminal/write') {
        expect((payload as { args: { agentId: string } }).args.agentId).toBe('s-remote')
        return { ok: true }
      }
      throw new Error(`unexpected endpoint ${endpoint}`)
    })
    const uplink = (async function* () {
      yield { type: 'write', sequence: 1, data: 'echo ok\r' }
    })()
    try {
      const stream = await federation.openTerminal({ args: { agentId: remoteId('s-remote'), id: 't1' } },
        control.signal, uplink)
      expect(stream).toBeDefined()
      const iterator = stream![Symbol.asyncIterator]()
      await expect(iterator.next()).resolves.toEqual({
        done: false, value: expect.objectContaining({ type: 'snapshot', writable: true }),
      })
      await expect(iterator.next()).resolves.toEqual({ done: false, value: { type: 'ack', sequence: 1 } })
      expect(transport.dispatch).toHaveBeenCalledWith('host-b', 'terminal/write', {
        args: expect.objectContaining({ agentId: 's-remote', id: 't1', attachmentId, data: 'echo ok\r' }),
      }, expect.any(AbortSignal))
      await iterator.return?.()
    } finally {
      control.abort()
    }
  })

  it('backs off a failing remote instead of waiting for it on every local list refresh', async () => {
    const { federation, transport } = setupRemote()
    vi.mocked(transport.invoke).mockRejectedValue(new Error('Host offline'))
    const local = vi.fn(async () => ({ items: [] }))
    await federation.invoke({
      namespace: 'session', method: 'list', args: {}, signal: new AbortController().signal,
    }, local)
    const callsAfterFailure = vi.mocked(transport.invoke).mock.calls.length
    await federation.invoke({
      namespace: 'session', method: 'list', args: {}, signal: new AbortController().signal,
    }, local)
    expect(vi.mocked(transport.invoke).mock.calls.length).toBe(callsAfterFailure)
  })
})
