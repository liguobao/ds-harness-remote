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

  it('keeps virtual backend Sessions without applying a stale membership snapshot', async () => {
    const { federation, transport } = setupRemote()
    const virtualKey = 'host-b#virtual#codex#ws-remote'
    vi.mocked(transport.invoke).mockImplementation(async (deviceId, request) =>
      deviceId === virtualKey && request.namespace === 'session' && request.method === 'list'
        ? { items: [
          { sessionId: 's-remote', updatedAt: 200, running: false, blank: false, agentAvailable: true },
          { sessionId: 's-new', updatedAt: 400, running: false, blank: false, agentAvailable: true },
        ] }
        : {})
    federation.setWorkspaceSelection('host-b', [])
    federation.add(virtualKey, 'Office PC', ['ws-remote'], true)
    const local = vi.fn(async () => ({ items: [] }))
    const result = await federation.invoke({
      namespace: 'session', method: 'list', args: {}, signal: new AbortController().signal,
    }, local)
    expect(result.value).toEqual({ items: [
      expect.objectContaining({ sessionId: `remote~${encodeURIComponent(virtualKey)}~s-new` }),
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
    const firstKey = 'host-b#virtual#codex#ws-remote'
    const secondKey = 'host-b#virtual#codex#ws-two'
    vi.mocked(transport.invoke).mockImplementation(async (deviceId, request) => {
      const sessionId = deviceId === firstKey ? 's-remote' : 's-two'
      const updatedAt = deviceId === firstKey ? 200 : 300
      if (request.method === 'list' || request.method === 'search') {
        return { items: [
          { sessionId, updatedAt, running: false, blank: false, agentAvailable: true },
        ], hasMore: request.method === 'search' }
      }
      return {}
    })
    federation.setWorkspaceSelection('host-b', [])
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
    }, new AbortController().signal, async () => ({ ok: true, value: undefined }))).resolves.toMatchObject({
      ok: false, error: { code: 'EVENT_ROUTE_LOST' },
    })
    expect(transport.dispatch).not.toHaveBeenCalled()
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

  it('refreshes Workspace membership before forwarding events for a Session created after the baseline', async () => {
    const { federation, transport, workspaceFrame } = setupRemote()
    federation.setWorkspaceSelection('host-b', ['ws-remote'])
    await federation.invoke({
      namespace: 'session', method: 'list', args: {}, signal: new AbortController().signal,
    }, async () => ({ items: [] }))
    workspaceFrame.value.items[0]!.sessionIds.push('s-fresh')
    const originalOpen = vi.mocked(transport.open).getMockImplementation()
    vi.mocked(transport.open).mockImplementation(async (deviceId, endpoint, payload, signal) => {
      if (endpoint === '$events') return streamOf(
        { type: 'ready', clientId: 'remote-client-new' },
        { type: 'emit', event: 'api-session/added', args: [{ sessionId: 's-fresh', updatedAt: 500, blank: false }] },
        { type: 'waterfall', event: 'approval/request', eventId: 'evt-fresh', agentId: 's-fresh',
          request: { sessionId: 's-fresh', toolName: 'bash' } },
      )
      if (originalOpen === undefined) throw new Error('Missing original open implementation.')
      return await originalOpen(deviceId, endpoint, payload, signal)
    })
    const localReady = { type: 'ready', clientId: 'local-client' }
    const stream = await federation.open('$events', { args: {} }, new AbortController().signal,
      async () => streamOf(localReady))
    const frames: unknown[] = []
    for await (const frame of stream!) frames.push(frame)
    expect(frames).toEqual([
      localReady,
      { type: 'emit', event: 'api-session/added', args: [expect.objectContaining({ sessionId: remoteId('s-fresh') })] },
      { type: 'waterfall', event: 'approval/request', eventId: remoteId('evt-fresh'), agentId: remoteId('s-fresh'),
        request: { sessionId: remoteId('s-fresh'), toolName: 'bash' } },
    ])
    expect(vi.mocked(transport.open).mock.calls.filter(([, endpoint]) => endpoint === 'workspace/follow').length)
      .toBeGreaterThan(1)
  })

  it('forwards new virtual-source events and approvals without a stale membership snapshot', async () => {
    const { federation, transport } = setupRemote()
    federation.remove('host-b')
    const virtualKey = 'host-b#virtual#codex#ws-remote'
    federation.add(virtualKey, 'Office PC', ['ws-remote'], true)
    const scoped = (id: string): string => `remote~${encodeURIComponent(virtualKey)}~${id}`
    vi.mocked(transport.open).mockImplementation(async (deviceId, endpoint) => {
      if (deviceId !== virtualKey || endpoint !== '$events') return streamOf()
      return streamOf(
        { type: 'ready', clientId: 'remote-client-virtual' },
        { type: 'emit', event: 'api-session/added', args: [{ sessionId: 'codex:new', updatedAt: 500, blank: true }] },
        { type: 'waterfall', event: 'approval/request', eventId: 'evt-virtual', agentId: 'codex:new',
          request: { sessionId: 'codex:new', toolName: 'bash' } },
      )
    })
    const stream = await federation.open('$events', { args: {} }, new AbortController().signal,
      async () => streamOf({ type: 'ready', clientId: 'local-client' }))
    const frames: unknown[] = []
    for await (const frame of stream!) frames.push(frame)
    expect(frames).toEqual([
      { type: 'ready', clientId: 'local-client' },
      { type: 'emit', event: 'api-session/added', args: [expect.objectContaining({ sessionId: scoped('codex:new') })] },
      { type: 'waterfall', event: 'approval/request', eventId: scoped('evt-virtual'), agentId: scoped('codex:new'),
        request: { sessionId: scoped('codex:new'), toolName: 'bash' } },
    ])
    vi.mocked(transport.dispatch).mockClear()
    await expect(federation.dispatch('$events/result', {
      args: { eventId: scoped('evt-virtual'), clientId: 'local-client', outcome: { kind: 'result', value: 'allow' } },
    }, new AbortController().signal, async () => ({ ok: true, value: undefined })))
      .resolves.toEqual({ ok: true, value: undefined })
    expect(transport.dispatch).toHaveBeenCalledWith(virtualKey, '$events/result', {
      args: { clientId: 'remote-client-virtual', eventId: 'evt-virtual',
        outcome: { kind: 'result', value: 'allow' } },
    }, expect.any(AbortSignal))
  })

  it('does not treat a new Session in an unchecked Workspace as an orphan of a checked Workspace', async () => {
    const { federation, transport, workspaceFrame } = setupRemote()
    workspaceFrame.value.items.push({
      workspaceId: 'ws-other', path: '/srv/other', title: 'Other', sessionIds: ['s-other'],
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
    })
    federation.setWorkspaceSelection('host-b', ['ws-remote'])
    vi.mocked(transport.invoke).mockImplementation(async (_deviceId, request) => {
      if (request.namespace === 'session' && request.method === 'list') {
        return { items: [{ sessionId: 's-new-other', updatedAt: 500, running: false, blank: false, agentAvailable: true }] }
      }
      return {}
    })
    await federation.invoke({
      namespace: 'session', method: 'list', args: {}, signal: new AbortController().signal,
    }, async () => ({ items: [] }))
    // The remote Host adds a Session to an unchecked Workspace after the
    // initial baseline. The next list refresh must pick up that membership.
    workspaceFrame.value.items.find(item => item.workspaceId === 'ws-other')!.sessionIds.push('s-new-other')
    const listed = await federation.invoke({
      namespace: 'session', method: 'list', args: {}, signal: new AbortController().signal,
    }, async () => ({ items: [] }))
    expect(listed.value).toEqual({ items: [] })
    const searched = await federation.invoke({
      namespace: 'session', method: 'search', args: { request: { query: 'anything' } },
      signal: new AbortController().signal,
    }, async () => ({ items: [], hasMore: false }))
    expect(searched.value).toEqual({ items: [], hasMore: false })
  })

  it('keeps the previous Session snapshot when a filtered Workspace refresh fails', async () => {
    const { federation, transport, workspaceFrame } = setupRemote()
    workspaceFrame.value.items.push({
      workspaceId: 'ws-other', path: '/srv/other', title: 'Other', sessionIds: ['s-other'],
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
    })
    federation.setWorkspaceSelection('host-b', ['ws-remote'])
    let sessions: Array<Record<string, unknown>> = [
      { sessionId: 's-remote', updatedAt: 200, running: false, blank: false, agentAvailable: true },
      { sessionId: 's-other', updatedAt: 100, running: false, blank: false, agentAvailable: true },
    ]
    vi.mocked(transport.invoke).mockImplementation(async (_deviceId, request) => {
      if (request.namespace === 'session' && request.method === 'list') return { items: sessions }
      return {}
    })
    const local = vi.fn(async () => ({ items: [] }))
    const signal = new AbortController().signal
    const initial = await federation.invoke({
      namespace: 'session', method: 'list', args: {}, signal,
    }, local)
    expect(initial.value).toEqual({ items: [
      expect.objectContaining({ sessionId: remoteId('s-remote') }),
    ] })

    // The Host adds a Session to the unchecked Workspace while the Workspace
    // baseline refresh fails. The new Session list must not be paired with
    // the stale membership snapshot.
    sessions = [
      ...sessions,
      { sessionId: 's-new-other', updatedAt: 300, running: false, blank: false, agentAvailable: true },
    ]
    const originalOpen = vi.mocked(transport.open).getMockImplementation()
    vi.mocked(transport.open).mockImplementation(async (deviceId, endpoint, payload, signal) => {
      if (endpoint === 'workspace/follow') throw new Error('Workspace baseline unavailable')
      if (endpoint === '$events') return streamOf(
        { type: 'ready', clientId: 'remote-client-stale' },
        { type: 'waterfall', event: 'approval/request', eventId: 'evt-stale-other', agentId: 's-new-other',
          request: { sessionId: 's-new-other', toolName: 'bash' } },
      )
      if (originalOpen === undefined) throw new Error('Missing original open implementation.')
      return await originalOpen(deviceId, endpoint, payload, signal)
    })
    const listed = await federation.invoke({
      namespace: 'session', method: 'list', args: {}, signal,
    }, local)
    expect(listed.value).toEqual({ items: [
      expect.objectContaining({ sessionId: remoteId('s-remote') }),
    ] })

    const events = await federation.open('$events', { args: {} }, new AbortController().signal,
      async () => streamOf({ type: 'ready', clientId: 'local-client' }))
    const frames: unknown[] = []
    for await (const frame of events!) frames.push(frame)
    expect(frames).toEqual([{ type: 'ready', clientId: 'local-client' }])
  })

  it('rejects a payload that mixes scoped identifiers from two Hosts', async () => {
    const { federation, transport } = setupRemote()
    federation.add('host-c', 'Office PC C')
    const args = {
      request: { workspaceId: remoteId('ws-remote'), beforeWorkspaceId: 'remote~host-c~ws-other' },
    }
    const signal = new AbortController().signal
    const localDispatch = vi.fn(async () => ({ ok: true as const, value: 'local' }))
    await expect(federation.dispatch('workspace/insertBefore', { args }, signal, localDispatch))
      .rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
    await expect(federation.invoke({
      namespace: 'workspace', method: 'insertBefore', args, signal,
    }, async () => ({}))).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
    expect(transport.dispatch).not.toHaveBeenCalled()
    expect(transport.invoke).not.toHaveBeenCalled()
    expect(localDispatch).not.toHaveBeenCalled()
  })

  it('normalizes all supported Session search row shapes and filters them by checked membership', async () => {
    const { federation, transport } = setupRemote()
    federation.setWorkspaceSelection('host-b', ['ws-remote'])
    vi.mocked(transport.invoke).mockImplementation(async (_deviceId, request) => {
      if (request.namespace === 'session' && request.method === 'search') {
        return {
          items: [
            { id: 's-remote', snippet: 'by id' },
            { session: { id: 's-remote' }, snippet: 'nested id' },
            { session: { sessionId: 's-remote' }, snippet: 'nested sessionId' },
            { id: 's-other', snippet: 'other workspace' },
          ],
          hasMore: false,
        }
      }
      return {}
    })
    const result = await federation.invoke({
      namespace: 'session', method: 'search', args: { request: { query: 'remote' } },
      signal: new AbortController().signal,
    }, async () => ({ items: [], hasMore: false }))
    const items = (result.value as { items: Array<Record<string, unknown>> }).items
    expect(items).toHaveLength(3)
    expect(items).toEqual(expect.arrayContaining([
      expect.objectContaining({ snippet: 'by id', id: remoteId('s-remote'), sessionId: remoteId('s-remote') }),
      expect.objectContaining({ snippet: 'nested id', sessionId: remoteId('s-remote'),
        session: expect.objectContaining({ id: remoteId('s-remote') }) }),
      expect.objectContaining({ snippet: 'nested sessionId', sessionId: remoteId('s-remote'),
        session: expect.objectContaining({ sessionId: remoteId('s-remote') }) }),
    ]))
  })

  it('merges and filters the Desktop session/searchStream across local and federated sources', async () => {
    const { federation, transport } = setupRemote()
    federation.setWorkspaceSelection('host-b', ['ws-remote'])
    const originalOpen = vi.mocked(transport.open).getMockImplementation()
    let searchPayload: unknown
    vi.mocked(transport.open).mockImplementation(async (deviceId, endpoint, payload, signal) => {
      if (endpoint === 'session/searchStream') {
        searchPayload = payload
        return streamOf(
        { type: 'matches', items: [
          { sessionId: 's-remote', snippet: 'remote hit', title: 'Remote' },
          { sessionId: 's-other', snippet: 'unchecked hit' },
        ] },
        { type: 'done', available: true, complete: true, hasMore: false },
        )
      }
      if (originalOpen === undefined) throw new Error('Missing original open implementation.')
      return await originalOpen(deviceId, endpoint, payload, signal)
    })
    const local = streamOf(
      { type: 'matches', items: [{ sessionId: 's-local', snippet: 'local hit', title: 'Local' }] },
      { type: 'done', available: true, complete: true, hasMore: false },
    )
    const stream = await federation.open('session/searchStream', {
      args: { request: { query: 'hit', seen: ['s-local', remoteId('s-seen'), 'remote~host-c~s-other'] } },
    }, new AbortController().signal, async () => local)
    const frames: unknown[] = []
    for await (const frame of stream!) frames.push(frame)
    expect(frames).toEqual([
      { type: 'matches', items: [
        { sessionId: 's-local', snippet: 'local hit', title: 'Local' },
        { sessionId: remoteId('s-remote'), snippet: 'remote hit', title: 'Remote' },
      ] },
      { type: 'done', available: true, complete: true, hasMore: false },
    ])
    expect(searchPayload).toEqual({ args: { request: { query: 'hit', seen: ['s-seen'] } } })
  })

  it('does not rewrite ID-like fields inside opaque tool payloads and projections', async () => {
    const { federation, transport } = setupRemote()
    vi.mocked(transport.open).mockImplementation(async (_deviceId, endpoint) => {
      if (endpoint !== 'session/follow') return streamOf()
      return streamOf({
        type: 'snapshot',
        header: { id: 's-remote', parentSession: 's-parent' },
        records: [{
          type: 'event',
          event: { type: 'tool/use', seq: 1, time: 1, data: {
            name: 'mcp', sessionId: 's-remote',
            input: { sessionId: 's-1', workspaceId: 'ws-1' },
            output: { sessionId: 's-1' },
          } },
        }],
        projections: { values: { nested: { sessionId: 's-1' } } },
      })
    })
    const stream = await federation.open('session/follow', {
      args: { request: { address: { kind: 'session', sessionId: remoteId('s-remote') } } },
    }, new AbortController().signal, async () => streamOf())
    const frames: unknown[] = []
    for await (const frame of stream!) frames.push(frame)
    const snapshot = frames[0] as {
      header: Record<string, unknown>
      records: Array<{ event: { data: Record<string, unknown> } }>
      projections: { values: { nested: Record<string, unknown> } }
    }
    expect(snapshot.header).toMatchObject({ id: remoteId('s-remote'), parentSession: remoteId('s-parent') })
    expect(snapshot.records[0]!.event.data).toMatchObject({
      sessionId: remoteId('s-remote'),
      input: { sessionId: 's-1', workspaceId: 'ws-1' },
      output: { sessionId: 's-1' },
    })
    expect(snapshot.projections.values.nested.sessionId).toBe('s-1')

    vi.mocked(transport.invoke).mockResolvedValue({ accepted: true })
    await federation.invoke({
      namespace: 'session', method: 'prompt',
      args: { request: {
        sessionId: remoteId('s-remote'),
        content: [{ type: 'text', text: 'hi' }, { type: 'json', data: { sessionId: 's-1', workspaceId: 'ws-1' } }],
      } },
      signal: new AbortController().signal,
    }, async () => ({}))
    const sent = vi.mocked(transport.invoke).mock.calls.at(-1)![1]
    expect(sent.args.request).toEqual({
      sessionId: 's-remote',
      content: [{ type: 'text', text: 'hi' }, { type: 'json', data: { sessionId: 's-1', workspaceId: 'ws-1' } }],
    })
  })

  it('skips a malformed added event without ending the Host event producer', async () => {
    const { federation, transport } = setupRemote()
    vi.mocked(transport.open).mockImplementation(async (_deviceId, endpoint) => {
      if (endpoint !== '$events') return streamOf()
      return streamOf(
        { type: 'ready', clientId: 'remote-client-malformed' },
        { type: 'emit', event: 'api-session/added', args: [null] },
        { type: 'emit', event: 'api-session/status', args: ['s-remote', true] },
      )
    })
    const localReady = { type: 'ready', clientId: 'local-client' }
    const stream = await federation.open('$events', { args: {} }, new AbortController().signal,
      async () => streamOf(localReady))
    const frames: unknown[] = []
    for await (const frame of stream!) frames.push(frame)
    expect(frames).toEqual([
      localReady,
      { type: 'emit', event: 'api-session/status', args: [remoteId('s-remote'), true] },
    ])
  })

  it('forwards a new ungrouped Session event on a filtered Host after refreshing membership', async () => {
    const { federation, transport } = setupRemote()
    federation.setWorkspaceSelection('host-b', ['ws-remote'])
    let includeNew = false
    vi.mocked(transport.invoke).mockImplementation(async (_deviceId, request) => {
      if (request.namespace === 'session' && request.method === 'list') {
        return { items: [
          { sessionId: 's-remote', updatedAt: 200, running: false, blank: false, agentAvailable: true },
          ...(includeNew ? [{ sessionId: 's-new', updatedAt: 500, running: false, blank: false, agentAvailable: true }] : []),
        ] }
      }
      return {}
    })
    await federation.invoke({
      namespace: 'session', method: 'list', args: {}, signal: new AbortController().signal,
    }, async () => ({ items: [] }))
    includeNew = true
    const originalOpen = vi.mocked(transport.open).getMockImplementation()
    vi.mocked(transport.open).mockImplementation(async (deviceId, endpoint, payload, signal) => {
      if (endpoint === '$events') return streamOf(
        { type: 'ready', clientId: 'remote-client-orphan' },
        { type: 'emit', event: 'api-session/added', args: [{ sessionId: 's-new', updatedAt: 500, blank: false }] },
        { type: 'waterfall', event: 'approval/request', eventId: 'evt-orphan', agentId: 's-new',
          request: { sessionId: 's-new', toolName: 'bash' } },
      )
      if (originalOpen === undefined) throw new Error('Missing original open implementation.')
      return await originalOpen(deviceId, endpoint, payload, signal)
    })
    const localReady = { type: 'ready', clientId: 'local-client' }
    const stream = await federation.open('$events', { args: {} }, new AbortController().signal,
      async () => streamOf(localReady))
    const frames: unknown[] = []
    for await (const frame of stream!) frames.push(frame)
    expect(frames).toEqual([
      localReady,
      { type: 'emit', event: 'api-session/added', args: [expect.objectContaining({ sessionId: remoteId('s-new') })] },
      { type: 'waterfall', event: 'approval/request', eventId: remoteId('evt-orphan'), agentId: remoteId('s-new'),
        request: { sessionId: remoteId('s-new'), toolName: 'bash' } },
    ])
  })

  it('keeps all local Session rows when federated rows reach the list row cap', async () => {
    const { federation, transport } = setupRemote()
    const localItems = Array.from({ length: 2_048 }, (_, index) => ({
      sessionId: `local-${index}`, updatedAt: index, running: false, blank: false, agentAvailable: true,
    }))
    vi.mocked(transport.invoke).mockImplementation(async (_deviceId, request) => {
      if (request.namespace === 'session' && request.method === 'list') {
        return { items: Array.from({ length: 20 }, (_, index) => ({
          sessionId: `remote-${index}`, updatedAt: 10_000 + index, running: false, blank: false, agentAvailable: true,
        })) }
      }
      return {}
    })
    const result = await federation.invoke({
      namespace: 'session', method: 'list', args: {}, signal: new AbortController().signal,
    }, async () => ({ items: localItems }))
    const items = (result.value as { items: Array<{ sessionId: string }> }).items
    expect(items).toHaveLength(2_068)
    expect(items.filter(item => item.sessionId.startsWith('local-'))).toHaveLength(2_048)
    expect(items.filter(item => !item.sessionId.startsWith('local-'))).toHaveLength(20)
  })

  it('routes $events/result through Gateway invoke as well as carrier dispatch', async () => {
    const { federation, transport } = setupRemote()
    const signal = new AbortController().signal
    const localReady = { type: 'ready', clientId: 'local-client' }
    const stream = await federation.open('$events', { args: {} }, signal, async () => streamOf(localReady))
    for await (const _frame of stream!) { /* Register the waterfall route. */ }
    const localInvoke = vi.fn(async () => ({ called: 'local' }))
    await expect(federation.invoke({
      namespace: '$events', method: 'result', signal,
      args: { clientId: 'local-client', eventId: remoteId('evt-approval'),
        outcome: { kind: 'result', value: 'allow' } },
    }, localInvoke)).resolves.toEqual({ handled: true, value: undefined })
    expect(localInvoke).not.toHaveBeenCalled()
    expect(transport.dispatch).toHaveBeenCalledWith('host-b', '$events/result', {
      args: { clientId: 'remote-client-1', eventId: 'evt-approval',
        outcome: { kind: 'result', value: 'allow' } },
    }, signal)
  })

  it('fails closed when a remote-scoped $events/result has lost its route', async () => {
    const { federation, transport } = setupRemote()
    const signal = new AbortController().signal
    const stream = await federation.open('$events', { args: {} }, signal,
      async () => streamOf({ type: 'ready', clientId: 'local-client' }))
    for await (const _frame of stream!) { /* Register the waterfall route. */ }
    federation.add('host-c', 'Other PC')
    federation.remove('host-b')
    const args = {
      clientId: 'local-client', eventId: remoteId('evt-approval'),
      outcome: { kind: 'result', value: 'allow' },
    }
    const localDispatch = vi.fn(async (): Promise<TypertRpcResult> => ({ ok: true, value: 'local' }))
    await expect(federation.dispatch('$events/result', { args }, signal, localDispatch)).resolves.toEqual({
      ok: false,
      error: {
        code: 'EVENT_ROUTE_LOST',
        message: 'The Remote event is no longer connected to a projected Host; reopen Remote sessions and try again.',
        details: {},
      },
    })
    expect(localDispatch).not.toHaveBeenCalled()
    expect(transport.dispatch).not.toHaveBeenCalled()

    federation.clear()
    const localInvoke = vi.fn(async () => ({ called: 'local' }))
    await expect(federation.invoke({
      namespace: '$events', method: 'result', signal, args,
    }, localInvoke)).rejects.toMatchObject({ code: 'EVENT_ROUTE_LOST' })
    expect(localInvoke).not.toHaveBeenCalled()
    await expect(federation.invoke({
      namespace: '$events', method: 'result', signal, args: { ...args, eventId: 'local-evt' },
    }, localInvoke)).resolves.toEqual({ handled: false })
    await expect(federation.dispatch('$events/result', {
      args: { ...args, eventId: 'local-evt' },
    }, signal, localDispatch)).resolves.toBeUndefined()
  })

  it('fails a merged event stream whose stalled consumer exceeds the queue budget', async () => {
    const { federation, transport } = setupRemote()
    vi.mocked(transport.open).mockImplementation(async (_deviceId, endpoint) => {
      if (endpoint !== '$events') return streamOf()
      return streamOf(
        { type: 'ready', clientId: 'remote-client-busy' },
        ...Array.from({ length: 300 }, (_, index) => ({
          type: 'emit', event: 'api-session/status', args: ['s-remote', index % 2 === 0],
        })),
      )
    })
    const stream = await federation.open('$events', { args: {} }, new AbortController().signal,
      async () => streamOf({ type: 'ready', clientId: 'local-client' }))
    const iterator = stream![Symbol.asyncIterator]()
    await expect(iterator.next()).resolves.toMatchObject({
      done: false, value: { type: 'ready', clientId: 'local-client' },
    })
    await expect(iterator.next()).resolves.toMatchObject({ done: false })
    await new Promise(resolve => setTimeout(resolve, 20))
    await expect(iterator.next()).rejects.toMatchObject({ code: 'TRANSPORT_CLOSED' })
  })

  it('fails a merged event stream when pending membership events exceed the replay budget', async () => {
    const { federation, transport, workspaceFrame } = setupRemote()
    federation.setWorkspaceSelection('host-b', ['ws-remote'])
    await federation.invoke({
      namespace: 'session', method: 'list', args: {}, signal: new AbortController().signal,
    }, async () => ({ items: [] }))
    const events = controlledStream()
    const originalOpen = vi.mocked(transport.open).getMockImplementation()
    let workspaceOpens = 0
    let releaseWorkspace!: () => void
    const workspaceGate = new Promise<void>(resolve => { releaseWorkspace = resolve })
    vi.mocked(transport.open).mockImplementation(async (deviceId, endpoint, payload, signal) => {
      if (endpoint === '$events') return events.iterable
      if (endpoint === 'workspace/follow') {
        workspaceOpens += 1
        return (async function* () {
          await workspaceGate
          yield workspaceFrame
        })()
      }
      if (originalOpen === undefined) throw new Error('Missing original open implementation.')
      return await originalOpen(deviceId, endpoint, payload, signal)
    })
    const controller = new AbortController()
    controller.signal.addEventListener('abort', () => {
      void events.iterable[Symbol.asyncIterator]().return?.()
    }, { once: true })
    const stream = await federation.open('$events', { args: {} }, controller.signal,
      async () => streamOf({ type: 'ready', clientId: 'local-client' }))
    const iterator = stream![Symbol.asyncIterator]()
    await iterator.next()
    try {
      const pending = iterator.next()
      events.push({ type: 'ready', clientId: 'remote-client-replay' })
      events.push({ type: 'waterfall', event: 'approval/request', eventId: 'evt-replay-0',
        agentId: 's-unknown', request: { sessionId: 's-unknown', toolName: 'bash' } })
      await vi.waitFor(() => expect(workspaceOpens).toBe(1))
      for (let index = 1; index <= 300; index += 1) {
        events.push({ type: 'waterfall', event: 'approval/request', eventId: `evt-replay-${index}`,
          agentId: 's-unknown', request: { sessionId: 's-unknown', toolName: 'bash' } })
      }
      await expect(pending).rejects.toMatchObject({ code: 'TRANSPORT_CLOSED' })
    } finally {
      releaseWorkspace()
      controller.abort()
      await iterator.return?.().catch(() => undefined)
    }
  })

  it('leaves Uint8Array binary results untouched instead of enumerating their bytes', async () => {
    const { federation, transport } = setupRemote()
    const binary = new Uint8Array(32)
    Object.defineProperty(binary, 'sessionId', { value: 's-binary', enumerable: true, writable: true, configurable: true })
    const signal = new AbortController().signal
    vi.mocked(transport.dispatch).mockResolvedValueOnce({ ok: true, value: { data: binary } })
    const dispatched = await federation.dispatch('workspaceFiles/readBytes', {
      args: { workspaceFileScopeId: remoteId('s-remote'), path: 'photo.png' },
    }, signal, async () => ({ ok: true, value: 'local' }))
    expect(dispatched?.ok).toBe(true)
    if (dispatched?.ok !== true) throw new Error('Expected a binary result.')
    const data = (dispatched.value as { data: Uint8Array & { sessionId?: string } }).data
    expect(data).toBe(binary)
    expect(data.sessionId).toBe('s-binary')

    vi.mocked(transport.invoke).mockResolvedValueOnce({ data: binary })
    const invoked = await federation.invoke({
      namespace: 'workspaceFiles', method: 'readBytes', args: { workspaceFileScopeId: remoteId('s-remote'), path: 'photo.png' },
      signal,
    }, async () => ({}))
    expect((invoked.value as { data: Uint8Array }).data).toBe(binary)
  })

  it('marks merged search results incomplete when a remote search stream fails or misses done', async () => {
    const { federation, transport } = setupRemote()
    federation.setWorkspaceSelection('host-b', ['ws-remote'])
    await federation.invoke({
      namespace: 'session', method: 'list', args: {}, signal: new AbortController().signal,
    }, async () => ({ items: [] }))
    const originalOpen = vi.mocked(transport.open).getMockImplementation()
    let mode: 'throw' | 'no-done' = 'throw'
    vi.mocked(transport.open).mockImplementation(async (deviceId, endpoint, payload, signal) => {
      if (endpoint === 'session/searchStream') {
        if (mode === 'throw') throw new Error('Host offline')
        return streamOf({ type: 'matches', items: [{ sessionId: 's-remote', snippet: 'hit' }] })
      }
      if (originalOpen === undefined) throw new Error('Missing original open implementation.')
      return await originalOpen(deviceId, endpoint, payload, signal)
    })
    const local = async () => streamOf({ type: 'done', available: true, complete: true, hasMore: false })
    const signal = new AbortController().signal
    const failed = await federation.open('session/searchStream', { args: { request: { query: 'hit' } } },
      signal, local)
    const failedFrames: unknown[] = []
    for await (const frame of failed!) failedFrames.push(frame)
    expect(failedFrames).toEqual([{ type: 'done', available: true, complete: false, hasMore: false }])

    mode = 'no-done'
    const interrupted = await federation.open('session/searchStream', { args: { request: { query: 'hit' } } },
      signal, local)
    const interruptedFrames: unknown[] = []
    for await (const frame of interrupted!) interruptedFrames.push(frame)
    expect(interruptedFrames).toEqual([
      { type: 'matches', items: [expect.objectContaining({ sessionId: remoteId('s-remote'), snippet: 'hit' })] },
      { type: 'done', available: true, complete: false, hasMore: false },
    ])
  })

  it('marks merged search results incomplete when any source has no search index', async () => {
    const { federation, transport } = setupRemote()
    const originalOpen = vi.mocked(transport.open).getMockImplementation()
    vi.mocked(transport.open).mockImplementation(async (deviceId, endpoint, payload, signal) => {
      if (endpoint === 'session/searchStream') {
        return streamOf({ type: 'done', available: false, complete: true, hasMore: false })
      }
      if (originalOpen === undefined) throw new Error('Missing original open implementation.')
      return await originalOpen(deviceId, endpoint, payload, signal)
    })
    const signal = new AbortController().signal
    const search = async (localAvailable: boolean): Promise<unknown[]> => {
      const stream = await federation.open('session/searchStream',
        { args: { request: { query: 'hit' } } }, signal,
        async () => streamOf({ type: 'done', available: localAvailable, complete: true, hasMore: false }))
      const frames: unknown[] = []
      for await (const frame of stream!) frames.push(frame)
      return frames
    }
    await expect(search(true)).resolves.toEqual([
      { type: 'done', available: true, complete: false, hasMore: false },
    ])
    await expect(search(false)).resolves.toEqual([
      { type: 'done', available: false, complete: true, hasMore: false },
    ])
  })

  it('keeps forwarding allowed Session events while a membership refresh is pending', async () => {
    const { federation, transport, workspaceFrame } = setupRemote()
    federation.setWorkspaceSelection('host-b', ['ws-remote'])
    await federation.invoke({
      namespace: 'session', method: 'list', args: {}, signal: new AbortController().signal,
    }, async () => ({ items: [] }))
    workspaceFrame.value.items[0]!.sessionIds.push('s-fresh')
    const events = controlledStream()
    const originalOpen = vi.mocked(transport.open).getMockImplementation()
    let workspaceOpens = 0
    let releaseWorkspace!: () => void
    const workspaceGate = new Promise<void>(resolve => { releaseWorkspace = resolve })
    vi.mocked(transport.open).mockImplementation(async (deviceId, endpoint, payload, signal) => {
      if (endpoint === '$events') return events.iterable
      if (endpoint === 'workspace/follow') {
        workspaceOpens += 1
        return (async function* () {
          await workspaceGate
          yield workspaceFrame
        })()
      }
      if (originalOpen === undefined) throw new Error('Missing original open implementation.')
      return await originalOpen(deviceId, endpoint, payload, signal)
    })
    const controller = new AbortController()
    controller.signal.addEventListener('abort', () => {
      void events.iterable[Symbol.asyncIterator]().return?.()
    }, { once: true })
    const stream = await federation.open('$events', { args: {} }, controller.signal,
      async () => streamOf({ type: 'ready', clientId: 'local-client' }))
    const iterator = stream![Symbol.asyncIterator]()
    await iterator.next()
    try {
      const immediatePromise = iterator.next()
      events.push({ type: 'ready', clientId: 'remote-client-gated' })
      events.push({ type: 'waterfall', event: 'approval/request', eventId: 'evt-fresh',
        agentId: 's-fresh', request: { sessionId: 's-fresh', toolName: 'bash' } })
      await vi.waitFor(() => expect(workspaceOpens).toBe(1))
      events.push({ type: 'waterfall', event: 'approval/request', eventId: 'evt-now',
        agentId: 's-remote', request: { sessionId: 's-remote', toolName: 'bash' } })
      const immediate = await Promise.race([
        immediatePromise,
        new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), 300)),
      ])
      expect(immediate).not.toBe('timeout')
      expect(immediate).toMatchObject({ done: false, value: {
        type: 'waterfall', eventId: remoteId('evt-now'), agentId: remoteId('s-remote'),
      } })
      expect(workspaceOpens).toBe(1)
      releaseWorkspace()
      await expect(iterator.next()).resolves.toEqual({
        done: false,
        value: expect.objectContaining({
          type: 'waterfall', eventId: remoteId('evt-fresh'), agentId: remoteId('s-fresh'),
        }),
      })
      events.push({ type: 'waterfall', event: 'approval/request', eventId: 'evt-later',
        agentId: 's-fresh', request: { sessionId: 's-fresh', toolName: 'bash' } })
      await expect(iterator.next()).resolves.toEqual({
        done: false,
        value: expect.objectContaining({ type: 'waterfall', eventId: remoteId('evt-later') }),
      })
      expect(workspaceOpens).toBe(1)
    } finally {
      releaseWorkspace()
      controller.abort()
      await iterator.return?.().catch(() => undefined)
    }
  })

  it('remembers an excluded Session after one refresh instead of refreshing for every event', async () => {
    const { federation, transport, workspaceFrame } = setupRemote()
    workspaceFrame.value.items.push({
      workspaceId: 'ws-other', path: '/srv/other', title: 'Other', sessionIds: ['s-excluded'],
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
    })
    federation.setWorkspaceSelection('host-b', ['ws-remote'])
    await federation.invoke({
      namespace: 'session', method: 'list', args: {}, signal: new AbortController().signal,
    }, async () => ({ items: [] }))
    const events = controlledStream()
    const originalOpen = vi.mocked(transport.open).getMockImplementation()
    let workspaceOpens = 0
    vi.mocked(transport.open).mockImplementation(async (deviceId, endpoint, payload, signal) => {
      if (endpoint === '$events') return events.iterable
      if (endpoint === 'workspace/follow') workspaceOpens += 1
      if (originalOpen === undefined) throw new Error('Missing original open implementation.')
      return await originalOpen(deviceId, endpoint, payload, signal)
    })
    const controller = new AbortController()
    controller.signal.addEventListener('abort', () => {
      void events.iterable[Symbol.asyncIterator]().return?.()
    }, { once: true })
    const stream = await federation.open('$events', { args: {} }, controller.signal,
      async () => streamOf({ type: 'ready', clientId: 'local-client' }))
    const iterator = stream![Symbol.asyncIterator]()
    await iterator.next()
    try {
      const allowedEvent = iterator.next()
      events.push({ type: 'ready', clientId: 'remote-client-negative' })
      events.push({ type: 'waterfall', event: 'approval/request', eventId: 'evt-ex-1',
        agentId: 's-excluded', request: { sessionId: 's-excluded', toolName: 'bash' } })
      await vi.waitFor(() => expect(workspaceOpens).toBe(1))
      events.push({ type: 'waterfall', event: 'approval/request', eventId: 'evt-ex-2',
        agentId: 's-excluded', request: { sessionId: 's-excluded', toolName: 'bash' } })
      events.push({ type: 'waterfall', event: 'approval/request', eventId: 'evt-ok-now',
        agentId: 's-remote', request: { sessionId: 's-remote', toolName: 'bash' } })
      await expect(allowedEvent).resolves.toEqual({
        done: false, value: expect.objectContaining({ eventId: remoteId('evt-ok-now') }),
      })
      await new Promise(resolve => setTimeout(resolve, 30))
      events.push({ type: 'waterfall', event: 'approval/request', eventId: 'evt-ex-3',
        agentId: 's-excluded', request: { sessionId: 's-excluded', toolName: 'bash' } })
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(workspaceOpens).toBe(1)
    } finally {
      controller.abort()
      await iterator.return?.().catch(() => undefined)
    }
  })

  it('keeps a shared membership refresh alive when the first event stream closes', async () => {
    const { federation, transport, workspaceFrame } = setupRemote()
    federation.setWorkspaceSelection('host-b', ['ws-remote'])
    await federation.invoke({
      namespace: 'session', method: 'list', args: {}, signal: new AbortController().signal,
    }, async () => ({ items: [] }))
    workspaceFrame.value.items[0]!.sessionIds.push('s-fresh')
    const first = controlledStream()
    const second = controlledStream()
    let eventStreams = 0
    const originalOpen = vi.mocked(transport.open).getMockImplementation()
    let workspaceOpens = 0
    let releaseWorkspace!: () => void
    const workspaceGate = new Promise<void>(resolve => { releaseWorkspace = resolve })
    vi.mocked(transport.open).mockImplementation(async (deviceId, endpoint, payload, signal) => {
      if (endpoint === '$events') return (eventStreams++ === 0 ? first : second).iterable
      if (endpoint === 'workspace/follow') {
        workspaceOpens += 1
        return (async function* () {
          await workspaceGate
          yield workspaceFrame
        })()
      }
      if (originalOpen === undefined) throw new Error('Missing original open implementation.')
      return await originalOpen(deviceId, endpoint, payload, signal)
    })
    const controllerA = new AbortController()
    controllerA.signal.addEventListener('abort', () => {
      void first.iterable[Symbol.asyncIterator]().return?.()
    }, { once: true })
    const controllerB = new AbortController()
    controllerB.signal.addEventListener('abort', () => {
      void second.iterable[Symbol.asyncIterator]().return?.()
    }, { once: true })
    const streamA = await federation.open('$events', { args: {} }, controllerA.signal,
      async () => streamOf({ type: 'ready', clientId: 'local-a' }))
    const streamB = await federation.open('$events', { args: {} }, controllerB.signal,
      async () => streamOf({ type: 'ready', clientId: 'local-b' }))
    const iteratorA = streamA![Symbol.asyncIterator]()
    const iteratorB = streamB![Symbol.asyncIterator]()
    await iteratorA.next()
    await iteratorB.next()
    try {
      const nextA = iteratorA.next()
      const nextB = iteratorB.next()
      first.push({ type: 'ready', clientId: 'remote-a' })
      second.push({ type: 'ready', clientId: 'remote-b' })
      first.push({ type: 'waterfall', event: 'approval/request', eventId: 'evt-a',
        agentId: 's-fresh', request: { sessionId: 's-fresh', toolName: 'bash' } })
      await vi.waitFor(() => expect(workspaceOpens).toBe(1))
      // Stream B joins the refresh that stream A started.
      second.push({ type: 'waterfall', event: 'approval/request', eventId: 'evt-b',
        agentId: 's-fresh', request: { sessionId: 's-fresh', toolName: 'bash' } })
      controllerA.abort()
      await expect(Promise.race([
        nextA,
        new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), 500)),
      ])).resolves.toEqual({ done: true, value: undefined })
      releaseWorkspace()
      await expect(nextB).resolves.toEqual({
        done: false,
        value: expect.objectContaining({ type: 'waterfall', eventId: remoteId('evt-b') }),
      })
    } finally {
      releaseWorkspace()
      controllerA.abort()
      controllerB.abort()
      await iteratorB.return?.().catch(() => undefined)
      await iteratorA.return?.().catch(() => undefined)
    }
  })
})
