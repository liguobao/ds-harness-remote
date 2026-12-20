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
    const { federation } = setupRemote()
    federation.setWorkspaceSelection('host-b', ['ws-remote'])
    const local = vi.fn(async () => ({ items: [] }))
    const result = await federation.invoke({
      namespace: 'session', method: 'list', args: {}, signal: new AbortController().signal,
    }, local)
    expect(result.value).toEqual({ items: [
      expect.objectContaining({ sessionId: remoteId('s-remote') }),
      expect.objectContaining({ sessionId: remoteId('s-archived') }),
    ] })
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
})
