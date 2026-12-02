import { afterEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { acpCwdWorkspaceId } from '../src/acp/virtual-catalog.js'
import { RemoteSessionTools, type RemoteToolConnection } from '../src/remote-session-tools.js'
import { RemoteTypertGateway } from '../src/remote-typert-gateway.js'
import type { ConnectedRemote } from '../src/client-runtime-contract.js'
import { remoteSessionTools } from '../src/remote-tools.js'

const target = { hostId: 'host', backend: 'harness' as const, workspaceId: 'workspace', sessionId: 'session' }
const operationId = 'operation_00000001'
const signal = () => new AbortController().signal
const event = (seq: number, type: string, data: unknown = {}) => ({ type: 'event', event: { seq, type, time: seq, data } })
const cleanup = () => { vi.restoreAllMocks(); vi.useRealTimers() }
afterEach(cleanup)

function fixture() {
  const state = {
    rows: [{ sessionId: 'session', title: 'Session', running: false, blank: false, updatedAt: 1 }] as Record<string, unknown>[],
    ids: ['session'],
    history: [event(1, 'user/message', { content: [{ type: 'text', text: 'Hello' }] })],
    hasMore: false,
    cursor: 1,
    frames: [] as Record<string, unknown>[],
    snapshotProjections: {} as Record<string, unknown>,
    presets: [
      { id: 'standard', isDefault: true, name: 'Standard' },
      { id: 'analytics', isDefault: false, name: 'Analytics', description: 'Data checks' },
      { id: 'broken-preset', isDefault: false, broken: 'missing plugin' },
    ] as Record<string, unknown>[],
    queries: [] as string[],
    closed: 0,
    supported: true,
    pluginRoute: false,
    routeCalls: 0,
    routeStatus: 200,
    routeErrorCode: undefined as string | undefined,
    registerFails: false,
  }
  const invoke = vi.spyOn(RemoteTypertGateway.prototype, 'invoke').mockImplementation(async request => {
    state.queries.push(`${request.namespace}/${request.method}`)
    if (request.namespace === 'session' && request.method === 'list') return { items: state.rows }
    if (request.namespace === 'session' && request.method === 'page') return { records: state.history, hasMore: state.hasMore }
    if (request.namespace === 'workspace' && request.method === 'create') {
      if (state.registerFails) throw Object.assign(new Error('Registration failed'), { code: 'INVALID_MESSAGE' })
      return { workspace: { workspaceId: 'worktree-workspace' } }
    }
    throw new Error('Unexpected query')
  })
  const open = vi.spyOn(RemoteTypertGateway.prototype, 'open').mockImplementation(async (endpoint, _payload, active) => {
    state.queries.push(endpoint)
    return (async function* () {
      try {
        if (endpoint === 'workspace/follow') {
          yield { type: 'baseline', value: { items: [{ workspaceId: 'workspace', path: '/project', title: 'Project', sessionIds: state.ids }] } }
        } else if (endpoint === 'session/follow') {
          yield { type: 'snapshot', cursor: state.cursor, records: state.history, hasMore: state.hasMore, projections: { values: state.snapshotProjections } }
          for (const frame of state.frames) yield frame
          if (!active.aborted) await new Promise<void>(resolve => active.addEventListener('abort', () => resolve(), { once: true }))
        } else throw new Error('Unexpected stream')
      } finally { state.closed++ }
    })()
  })
  const dispatch = vi.spyOn(RemoteTypertGateway.prototype, 'dispatch').mockImplementation(async endpoint => {
    if (endpoint === 'agentPresets/list') return { ok: true, value: { presets: state.presets } }
    return { ok: true, value: { accepted: true } }
  })
  const connect: RemoteToolConnection = async (_host, active, query) => {
    active.throwIfAborted()
    return query({ features: { remoteGateway: state.supported, pluginRoute: state.pluginRoute }, client: {
      rpc: async () => {
        state.routeCalls++
        if (state.routeErrorCode !== undefined) throw Object.assign(new Error('Host rejected the route.'), { code: state.routeErrorCode })
        return { status: state.routeStatus, json: state.routeStatus === 200
          ? { path: '/project/.dsh/gitworktree/branch', created: true }
          : { error: state.routeStatus === 404 ? 'Not Found' : 'Git failed after checkout' } }
      },
    } } as unknown as ConnectedRemote, active)
  }
  const tools = new RemoteSessionTools(connect)
  return { state, tools, invoke, open, dispatch, connect }
}

describe('Native Remote session tool boundaries', () => {
  it('creates one worktree and registers its returned path once per operation key', async () => {
    const f = fixture()
    f.state.pluginRoute = true
    const { sessionId: _, ...source } = target
    const args = { ...source, operationId, branch: 'main', cutout: true, name: 'branch' }
    const first = await f.tools.run('remote_create_worktree', args, signal())
    expect(first).toMatchObject({ status: 'accepted', workspaceId: 'worktree-workspace',
      path: '/project/.dsh/gitworktree/branch', created: true })
    expect(await f.tools.run('remote_create_worktree', args, signal())).toEqual(first)
    expect(f.state.routeCalls).toBe(1)
    expect(f.invoke).toHaveBeenCalledWith({ namespace: 'workspace', method: 'create',
      args: { request: { path: '/project/.dsh/gitworktree/branch' } }, signal: expect.any(AbortSignal) })
    await expect(f.tools.run('remote_create_worktree', { ...args, name: 'other' }, signal())).rejects.toThrow('OPERATION_ID_CONFLICT')
  })
  it('reports an absent plugin without trying workspace registration', async () => {
    const f = fixture()
    f.state.pluginRoute = true
    f.state.routeStatus = 404
    const { sessionId: _, ...source } = target
    const receipt = await f.tools.run('remote_create_worktree', { ...source, operationId, branch: 'main' }, signal())
    expect(receipt).toMatchObject({ status: 'rejected', reason: 'WORKTREE_PLUGIN_UNAVAILABLE' })
    expect(f.invoke).not.toHaveBeenCalled()
  })
  it('releases the operation key when the remote feature preflight fails', async () => {
    const f = fixture()
    const { sessionId: _, ...source } = target
    const args = { ...source, operationId, branch: 'main' }
    expect(await f.tools.run('remote_create_worktree', args, signal()))
      .toMatchObject({ status: 'rejected', reason: 'WORKTREE_UNAVAILABLE' })
    expect(await f.tools.run('remote_get_operation', { operationId }, signal()))
      .toMatchObject({ status: 'not_found' })
    f.state.pluginRoute = true
    expect(await f.tools.run('remote_create_worktree', args, signal()))
      .toMatchObject({ status: 'accepted', workspaceId: 'worktree-workspace' })
    expect(f.state.routeCalls).toBe(1)
  })
  it('reports a Host workspace guard rejection as rejected', async () => {
    for (const code of ['FEATURE_NOT_SUPPORTED', 'INVALID_MESSAGE', 'WORKSPACE_NOT_FOUND']) {
      const f = fixture()
      f.state.pluginRoute = true
      f.state.routeErrorCode = code
      const { sessionId: _, ...source } = target
      const args = { ...source, operationId, branch: 'main' }
      expect(await f.tools.run('remote_create_worktree', args, signal()))
        .toMatchObject({ status: 'rejected', reason: code })
      expect(await f.tools.run('remote_create_worktree', args, signal()))
        .toMatchObject({ status: 'rejected', reason: code })
      expect(f.state.routeCalls).toBe(1)
    }
  })
  it('keeps a Host result validation failure uncertain', async () => {
    const f = fixture()
    f.state.pluginRoute = true
    f.state.routeErrorCode = 'WORKTREE_RESULT_INVALID'
    const { sessionId: _, ...source } = target
    expect(await f.tools.run('remote_create_worktree', { ...source, operationId, branch: 'main' }, signal()))
      .toMatchObject({ status: 'unknown' })
    expect(f.state.routeCalls).toBe(1)
  })
  it('rejects an unsafe worktree name before opening the remote route', async () => {
    const f = fixture()
    f.state.pluginRoute = true
    const { sessionId: _, ...source } = target
    await expect(f.tools.run('remote_create_worktree', {
      ...source, operationId, branch: 'main', name: '../outside',
    }, signal())).rejects.toThrow()
    expect(f.state.routeCalls).toBe(0)
  })
  it('keeps a server error uncertain because Git may have created the worktree', async () => {
    const f = fixture()
    f.state.pluginRoute = true
    f.state.routeStatus = 500
    const { sessionId: _, ...source } = target
    const args = { ...source, operationId, branch: 'main', cutout: true }
    const receipt = await f.tools.run('remote_create_worktree', args, signal())
    expect(receipt).toMatchObject({ status: 'unknown', operationId })
    expect(await f.tools.run('remote_create_worktree', args, signal())).toEqual(receipt)
    expect(f.state.routeCalls).toBe(1)
    expect(f.invoke).not.toHaveBeenCalled()
  })
  it('keeps the created path when workspace registration fails', async () => {
    const f = fixture()
    f.state.pluginRoute = true
    f.state.registerFails = true
    const { sessionId: _, ...source } = target
    const args = { ...source, operationId, branch: 'main' }
    const receipt = await f.tools.run('remote_create_worktree', args, signal())
    expect(receipt).toMatchObject({ status: 'unknown', path: '/project/.dsh/gitworktree/branch', created: true })
    expect(await f.tools.run('remote_create_worktree', args, signal())).toEqual(receipt)
    expect(f.state.routeCalls).toBe(1)
  })
  it('uses workspace membership and excludes foreign and subagent sessions before mutation', async () => {
    await runScenarios(['foreign', 'subagent', 'workspace', 'unsupported'].map(kind => ({ name: kind, run: async () => {
      const f = fixture()
      if (kind === 'foreign') f.state.ids = ['another-session']
      if (kind === 'subagent') f.state.rows[0]!.parentSessionId = 'parent'
      if (kind === 'unsupported') f.state.supported = false
      const args = { ...target, operationId, message: 'Task', ...(kind === 'workspace' ? { workspaceId: 'other' } : {}) }
      await expect(f.tools.run('remote_send_message', args, signal())).rejects.toThrow('REMOTE_PREFLIGHT_FAILED')
      await expect(f.tools.run('remote_download_file', { ...target, ...(kind === 'workspace' ? { workspaceId: 'other' } : {}), path: 'output.bin' }, signal())).rejects.toThrow()
      expect(f.dispatch).not.toHaveBeenCalled()
      expect(await f.tools.run('remote_get_operation', { operationId }, signal())).toMatchObject({ status: 'not_found' })
      if (kind === 'foreign' || kind === 'subagent') {
        const { sessionId: _, ...workspace } = target
        expect(await f.tools.run('remote_list_sessions', workspace, signal())).toMatchObject({ sessions: [] })
      }
    } })), cleanup)
  })

  it('deduplicates accepted, rejected and uncertain writes and binds keys to target and content', async () => {
    await runScenarios(['accepted', 'rejected', 'unknown'].map(outcome => ({ name: outcome, run: async () => {
      const f = fixture()
      if (outcome === 'rejected') f.dispatch.mockResolvedValue({ ok: false, error: { code: 'denied', message: 'private', details: {} } })
      if (outcome === 'unknown') f.dispatch.mockRejectedValue(new Error('token=private'))
      const args = { ...target, operationId, message: 'private prompt body' }
      const results = await Promise.all([f.tools.run('remote_send_message', args, signal()), f.tools.run('remote_send_message', args, signal())])
      expect(results[0]).toEqual(results[1])
      expect(results[0]).toMatchObject({ operationId, status: outcome, sessionId: 'session' })
      expect(f.dispatch).toHaveBeenCalledOnce()
      expect(f.dispatch.mock.calls[0]).toEqual(['session/prompt', { args: { request: {
        sessionId: 'session', requestId: expect.any(String), mode: 'queue', content: [{ type: 'text', text: 'private prompt body' }],
      } } }, expect.any(AbortSignal)])
      expect(await f.tools.run('remote_get_operation', { operationId }, signal())).toEqual(results[0])
      expect(await f.tools.run('remote_send_message', args, signal())).toEqual(results[0])
      for (const changed of [{ message: 'different' }, { hostId: 'other' }, { workspaceId: 'other' }, { sessionId: 'other' }]) {
        await expect(f.tools.run('remote_send_message', { ...args, ...changed }, signal())).rejects.toThrow('OPERATION_ID_CONFLICT')
      }
      expect(f.dispatch).toHaveBeenCalledOnce()
      expect(JSON.stringify(results)).not.toContain('private')
    } })), cleanup)
  })

  it('keeps creation and interruption fixed to their native endpoints and never expands permissions', async () => {
    const f = fixture()
    const { sessionId: _, ...workspace } = target
    f.dispatch.mockResolvedValueOnce({ ok: true, value: { sessionId: 'created' } })
    expect(await f.tools.run('remote_create_session', { ...workspace, operationId }, signal())).toMatchObject({ status: 'accepted', sessionId: 'created' })
    expect(f.dispatch.mock.calls[0]?.slice(0, 2)).toEqual(['session/create', { args: { request: { workspaceId: 'workspace' } } }])
    expect(await f.tools.run('remote_interrupt_session', { ...target, operationId: 'interrupt_0000001' }, signal())).toMatchObject({ status: 'accepted' })
    expect(f.dispatch.mock.calls[1]?.slice(0, 2)).toEqual(['session/cancel', { args: { request: { sessionId: 'session' } } }])
    const definitions = remoteSessionTools(() => ({ runSessionTool: f.tools.run.bind(f.tools) }))
    const send = definitions.find(tool => tool.name === 'remote_send_message')!
    for (const extra of [{ backend: 'codex' }, { permissionPreset: 'danger-full-access' }, { cwd: '/outside' }, { method: 'settings/update' }]) {
      await expect(send.execute({ ...target, operationId, message: 'task', ...extra }, { signal: signal() })).rejects.toThrow()
    }
    expect(f.dispatch).toHaveBeenCalledTimes(2)
  })

  it('lists workspace sessions from a catalogue larger than the client row bound', async () => {
    await runScenarios(['owned roots', 'subagent dominated'].map(name => ({ name, run: async () => {
      const f = fixture()
      const owned = Array.from({ length: 100 }, (_, index) => ({
        sessionId: `owned-${index}`, title: `Owned ${index}`, running: false, blank: false, updatedAt: index,
      }))
      // A shared account catalogue: the workspace owns 100 roots while the rest
      // belongs to other Workspaces and to subagent Sessions.
      f.state.rows = [
        ...owned,
        ...Array.from({ length: 2_900 }, (_, index) => ({
          sessionId: `foreign-${index}`, title: `Foreign ${index}`, running: false, blank: false, updatedAt: index,
        })),
      ]
      f.state.ids = owned.map(row => row.sessionId)
      const { sessionId: _, ...workspace } = target
      const result = await f.tools.run('remote_list_sessions', workspace, signal()) as { sessions: { sessionId: string }[] }
      expect(result.sessions.length).toBe(30)
      expect(result.sessions.every(row => row.sessionId.startsWith('owned-'))).toBe(true)
      expect(f.state.queries).toContain('session/list')
    } })), cleanup)
  })

  it('bounds history while preserving native paging and closes each snapshot subscription', async () => {
    const f = fixture()
    f.state.history = Array.from({ length: 10 }, (_, i) => event(i + 1, 'assistant/message', { message: { content: [{ type: 'text', text: 'x'.repeat(20_000) }] } }))
    f.state.cursor = 10
    const result = await f.tools.run('remote_read_session', target, signal()) as {
      records: { seq: number; json: string; truncated: boolean }[]; nextCursor: { throughSeq: number; beforeSeq: number }; hasMore: boolean
    }
    expect(result.records.reduce((n, row) => n + row.json.length, 0)).toBeLessThanOrEqual(48_000)
    expect(result.records.every(row => row.truncated)).toBe(true)
    expect(result.records.at(-1)?.seq).toBe(10)
    expect(result.hasMore).toBe(true)
    expect(result.nextCursor).toEqual({ throughSeq: 10, beforeSeq: result.records[0]!.seq })
    expect(f.state.closed).toBe(2)
    f.state.history = [event(1, 'user/message')]
    await f.tools.run('remote_read_session', { ...target, cursor: result.nextCursor }, signal())
    expect(f.invoke).toHaveBeenLastCalledWith({ namespace: 'session', method: 'page', args: { request: {
      address: { kind: 'session', sessionId: 'session' }, ...result.nextCursor, maxMessages: 20,
    } }, signal: expect.any(AbortSignal) })
    expect(f.state.closed).toBe(3)
  })

  it('waits for native execution transitions without treating idle as task success or resolving approvals', async () => {
    const cases = [
      { name: 'turn ended', frames: [event(2, 'turn/end', { reason: { kind: 'completed' } })], status: 'idle' },
      { name: 'turn failed', frames: [event(2, 'turn/end', { reason: { kind: 'error', error: { message: 'private' } } })], status: 'failed' },
      { name: 'approval pending', frames: [event(2, 'approval/asked', { id: 'approval' })], status: 'needs_user_input' },
      { name: 'question pending', frames: [event(2, 'tool/call', { name: 'ask_user_question', id: 'question' })], status: 'needs_user_input' },
    ]
    await runScenarios(cases.map(item => ({ name: item.name, run: async () => {
      const f = fixture()
      f.state.rows[0]!.running = true
      f.state.frames = item.frames
      const result = await f.tools.run('remote_wait_sessions', { targets: [target], timeoutMs: 1000 }, signal())
      expect(result).toEqual({ sessions: [{ ...target, status: item.status }], timedOut: false })
      expect(f.dispatch).not.toHaveBeenCalled()
      expect(f.state.closed).toBe(2)
    } })), cleanup)
  })

  it('closes wait streams on timeout and cancellation without sending a cancel RPC', async () => {
    await runScenarios(['timeout', 'cancel'].map(action => ({ name: action, run: async () => {
      const f = fixture()
      f.state.rows[0]!.running = true
      const controller = new AbortController()
      const pending = f.tools.run('remote_wait_sessions', { targets: [target], timeoutMs: action === 'cancel' ? 5000 : 50 }, controller.signal)
      const observed = pending.then(value => ({ value }), error => ({ error }))
      await vi.waitFor(() => expect(f.state.queries).toContain('session/follow'))
      if (action === 'cancel') controller.abort()
      const result = await observed
      if (action === 'cancel') expect(result).toHaveProperty('error')
      else expect(result).toEqual({ value: { sessions: [{ ...target, status: 'running' }], timedOut: true } })
      expect(f.dispatch).not.toHaveBeenCalled()
      expect(f.state.closed).toBe(2)
    } })), cleanup)
  })

  it('rejects late mutation results after authority reset and reports lost receipts conservatively', async () => {
    const f = fixture()
    let finish!: (value: { ok: true }) => void
    f.dispatch.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const pending = f.tools.run('remote_send_message', { ...target, operationId, message: 'task' }, signal())
    const rejected = expect(pending).rejects.toThrow('REMOTE_AUTHORITY_CHANGED')
    await vi.waitFor(() => expect(f.dispatch).toHaveBeenCalledOnce())
    expect(await f.tools.run('remote_get_operation', { operationId }, signal())).toMatchObject({ status: 'pending' })
    f.tools.invalidate()
    finish({ ok: true })
    await rejected
    expect(await f.tools.run('remote_get_operation', { operationId }, signal())).toMatchObject({ status: 'not_found', warning: expect.stringContaining('does not prove') })
  })

  it('lists presets, creates sessions with atomic or fallback preset selection, and preserves sessionId if fallback select fails', async () => {
    const f = fixture()
    const { sessionId: _, ...workspace } = target
    expect(await f.tools.run('remote_list_presets', { hostId: 'host', backend: 'harness' }, signal())).toMatchObject({
      hostId: 'host',
      backend: 'harness',
      presets: [
        { id: 'standard', isDefault: true, name: 'Standard' },
        { id: 'analytics', isDefault: false, name: 'Analytics', description: 'Data checks' },
        { id: 'broken-preset', isDefault: false, broken: 'missing plugin' },
      ],
    })
    expect(await f.tools.run('remote_list_presets', workspace, signal())).toMatchObject({ workspaceId: 'workspace' })

    // Invalid or broken preset is rejected before session/create is ever dispatched, leaving operationId reusable.
    await expect(f.tools.run('remote_create_session', { ...workspace, preset: 'missing', operationId }, signal())).rejects.toThrow('PRESET_NOT_FOUND')
    await expect(f.tools.run('remote_create_session', { ...workspace, preset: 'broken-preset', operationId }, signal())).rejects.toThrow('PRESET_BROKEN')
    expect(f.dispatch.mock.calls.every(([endpoint]) => endpoint !== 'session/create')).toBe(true)

    // Native session/create accepts agentPreset directly in one mutation dispatch.
    f.dispatch.mockImplementation(async (endpoint, payload) => {
      if (endpoint === 'agentPresets/list') return { ok: true, value: { presets: f.state.presets } }
      if (endpoint === 'session/create') {
        const req = (payload as { args: { request: Record<string, unknown> } }).args.request
        return { ok: true, value: { sessionId: 'created-analytics', agentPreset: req.agentPreset } }
      }
      throw new Error(`Unexpected dispatch: ${endpoint}`)
    })
    const created = await f.tools.run('remote_create_session', { ...workspace, preset: 'analytics', operationId }, signal())
    expect(created).toMatchObject({ status: 'accepted', sessionId: 'created-analytics', agentPreset: 'analytics' })
    await expect(f.tools.run('remote_create_session', { ...workspace, preset: 'standard', operationId }, signal())).rejects.toThrow('OPERATION_ID_CONFLICT')

    // Fallback matrix for older Hosts: strictCodec rejection or omitted agentPreset falls back to agentPresets/select and preserves sessionId on failure.
    await runScenarios(['strict-reject-ok', 'omitted-ok', 'select-fails-keeps-id', 'create-race-not-found', 'presets-unavailable'].map(kind => ({ name: kind, run: async () => {
      const s = fixture()
      if (kind === 'presets-unavailable') {
        s.dispatch.mockResolvedValue({ ok: false, error: { code: 'gateway/method-not-found', message: 'private', details: {} } })
        await expect(s.tools.run('remote_list_presets', workspace, signal())).rejects.toThrow('AGENT_PRESETS_UNAVAILABLE')
        await expect(s.tools.run('remote_create_session', { ...workspace, preset: 'analytics', operationId }, signal())).rejects.toThrow('AGENT_PRESETS_UNAVAILABLE')
        return
      }
      let creates = 0
      s.dispatch.mockImplementation(async (endpoint, payload) => {
        if (endpoint === 'agentPresets/list') return { ok: true, value: { presets: s.state.presets } }
        if (endpoint === 'session/create') {
          creates++
          if (kind === 'create-race-not-found') return { ok: false, error: { code: 'agent-preset/not-found', message: 'private', details: {} } }
          if (kind === 'strict-reject-ok' && creates === 1) return { ok: false, error: { code: 'gateway/arguments-invalid', message: 'private', details: {} } }
          return { ok: true, value: { sessionId: `fallback-${creates}` } }
        }
        if (endpoint === 'agentPresets/select') {
          if (kind === 'select-fails-keeps-id') return { ok: false, error: { code: 'agent-preset/invalid', message: 'private', details: {} } }
          const args = (payload as { args: { agentPreset: string } }).args
          return { ok: true, value: args.agentPreset }
        }
        throw new Error(`Unexpected dispatch: ${endpoint}`)
      })
      const result = await s.tools.run('remote_create_session', { ...workspace, preset: 'analytics', operationId }, signal())
      expect(JSON.stringify(result)).not.toContain('private')
      if (kind === 'create-race-not-found') {
        expect(result).toMatchObject({ status: 'rejected', reason: 'PRESET_NOT_FOUND' })
        expect(result).not.toHaveProperty('sessionId')
      } else if (kind === 'select-fails-keeps-id') {
        expect(result).toMatchObject({ status: 'rejected', sessionId: 'fallback-1', reason: 'PRESET_BROKEN' })
      } else {
        expect(result).toMatchObject({ status: 'accepted', sessionId: kind === 'strict-reject-ok' ? 'fallback-2' : 'fallback-1', agentPreset: 'analytics' })
      }
    } })), cleanup)
  })

  it('selects presets only before the first turn and surfaces agentPreset in read and list summaries', async () => {
    const f = fixture()
    f.state.rows = [{ sessionId: 'session', title: 'Session', running: false, blank: true, updatedAt: 2, projections: { values: { agentPreset: 'standard' } } }]
    f.state.snapshotProjections = { agentPreset: 'analytics' }

    expect(await f.tools.run('remote_list_sessions', { hostId: 'host', backend: 'harness', workspaceId: 'workspace' }, signal())).toMatchObject({
      sessions: [{ sessionId: 'session', agentPreset: 'standard', blank: true }],
    })
    expect(await f.tools.run('remote_read_session', target, signal())).toMatchObject({
      sessionId: 'session',
      agentPreset: 'analytics',
    })
    expect(await f.tools.run('remote_read_session', { ...target, cursor: { throughSeq: 2, beforeSeq: 2 } }, signal())).toMatchObject({
      sessionId: 'session',
      agentPreset: 'standard',
    })

    // Select succeeds on blank session.
    f.dispatch.mockImplementation(async (endpoint, payload) => {
      if (endpoint === 'agentPresets/list') return { ok: true, value: { presets: f.state.presets } }
      if (endpoint === 'agentPresets/select') {
        const args = (payload as { args: { agentId: string; agentPreset: string } }).args
        return { ok: true, value: args.agentPreset }
      }
      throw new Error(`Unexpected dispatch: ${endpoint}`)
    })
    const selected = await f.tools.run('remote_select_preset', { ...target, operationId, preset: 'analytics' }, signal())
    expect(selected).toMatchObject({ status: 'accepted', sessionId: 'session', agentPreset: 'analytics' })
    expect(f.dispatch).toHaveBeenLastCalledWith('agentPresets/select', { args: { agentId: 'session', agentPreset: 'analytics' } }, expect.any(AbortSignal))
    expect(await f.tools.run('remote_get_operation', { operationId }, signal())).toEqual(selected)

    // Already started session is rejected cleanly before dispatch, and Host lock race maps to PRESET_LOCKED without leaking details.
    f.state.rows[0]!.blank = false
    await expect(f.tools.run('remote_select_preset', { ...target, operationId: 'operation_00000002', preset: 'analytics' }, signal())).rejects.toThrow('PRESET_LOCKED')
    f.state.rows[0]!.blank = true
    f.dispatch.mockImplementation(async endpoint => {
      if (endpoint === 'agentPresets/list') return { ok: true, value: { presets: f.state.presets } }
      if (endpoint === 'agentPresets/select') return { ok: false, error: { code: 'agent-preset/locked', message: 'private', details: {} } }
      throw new Error(`Unexpected dispatch: ${endpoint}`)
    })
    const locked = await f.tools.run('remote_select_preset', { ...target, operationId: 'operation_00000003', preset: 'analytics' }, signal())
    expect(locked).toMatchObject({ status: 'rejected', sessionId: 'session', reason: 'PRESET_LOCKED' })
    expect(JSON.stringify(locked)).not.toContain('private')
  })

  it('creates isolated Harness and ACP worktree sessions before session dispatch and fails closed without fallback', async () => {
    const repoPath = '/repo/main'
    const wtPath = '/repo/main/.dsh/gitworktree/feat-auth'
    const acpParentId = acpCwdWorkspaceId(repoPath, 'claude')
    const acpWtId = acpCwdWorkspaceId(wtPath, 'claude')

    const callOrder: string[] = []
    let workspaceWorktreeCap = true
    let worktreeErrorCode: string | undefined
    const acpNewCwds: string[] = []
    const harnessCreateWorkspaceIds: string[] = []

    vi.spyOn(RemoteTypertGateway.prototype, 'open').mockImplementation(async (endpoint) => {
      if (endpoint !== 'workspace/follow') throw new Error(`Unexpected open: ${endpoint}`)
      return (async function* () {
        yield { type: 'baseline', value: { items: [{ workspaceId: 'workspace', path: repoPath, title: 'Main', sessionIds: [] }] } }
      })()
    })
    const dispatch = vi.spyOn(RemoteTypertGateway.prototype, 'dispatch').mockImplementation(async (endpoint, payload) => {
      callOrder.push(`harness:${endpoint}`)
      if (endpoint === 'session/create') {
        const req = (payload as { args: { request: { workspaceId: string } } }).args.request
        harnessCreateWorkspaceIds.push(req.workspaceId)
        return { ok: true, value: { sessionId: 'harness-wt-session' } }
      }
      throw new Error(`Unexpected dispatch: ${endpoint}`)
    })

    const connect: RemoteToolConnection = async (_host, active, query) => {
      active.throwIfAborted()
      return query({
        features: {
          remoteGateway: true,
          claude: true,
          acpSessionTools: true,
          workspaceWorktree: workspaceWorktreeCap,
        },
        client: {
          rpc: async (method: string, params: unknown) => {
            if (method === 'workspace.worktree.create') {
              callOrder.push(method)
              if (worktreeErrorCode !== undefined) {
                throw Object.assign(new Error('Worktree rejected'), { code: worktreeErrorCode })
              }
              const req = params as { target: { backend: string } }
              return {
                backend: req.target.backend,
                mainRepoPath: repoPath,
                worktreePath: wtPath,
                worktreeName: 'feat-auth',
                branch: 'wt/feat-auth',
                baseBranch: 'main',
                headShortSha: 'abc1234',
                created: true,
                workspaceId: req.target.backend === 'harness' ? 'harness-wt-workspace' : acpWtId,
              }
            }
            if (method === 'agent.acp.call') {
              const call = params as { method: string; params: Record<string, unknown> }
              callOrder.push(`acp:${call.method}`)
              if (call.method === 'dsh/workspaceList') {
                return [{ path: repoPath, title: 'Main' }]
              }
              if (call.method === 'session/new') {
                acpNewCwds.push(String(call.params.cwd))
                return { sessionId: 'acp-wt-native' }
              }
            }
            throw new Error(`Unexpected RPC: ${method}`)
          },
        },
      } as unknown as ConnectedRemote, active)
    }

    const tools = new RemoteSessionTools(connect)

    // 1. Invalid worktree schema combinations are rejected up front.
    const invalidCases = [
      { mode: 'existing' },
      { mode: 'existing', branch: 'main', baseBranch: 'dev' },
      { mode: 'create' },
      { mode: 'auto', branch: 'wt/x' },
    ]
    for (const badWorktree of invalidCases) {
      await expect(tools.run('remote_create_session', {
        hostId: 'host', backend: 'harness', workspaceId: 'workspace',
        operationId: 'op_invalid_wt_0001',
        worktree: badWorktree,
      }, signal())).rejects.toThrow()
    }
    expect(callOrder).toEqual([])

    // 2. Old Host without workspace.worktree.v1 fails closed with WORKTREE_UNAVAILABLE before session dispatch.
    workspaceWorktreeCap = false
    await expect(tools.run('remote_create_session', {
      hostId: 'host', backend: 'harness', workspaceId: 'workspace',
      operationId: 'op_harness_wt_0001',
      worktree: { mode: 'create', branch: 'wt/feat-auth', baseBranch: 'main' },
    }, signal())).rejects.toThrow('WORKTREE_UNAVAILABLE')
    await expect(tools.run('remote_create_session', {
      hostId: 'host', backend: 'claude', workspaceId: acpParentId,
      operationId: 'op_acp_wt_0000001',
      worktree: { mode: 'auto' },
    }, signal())).rejects.toThrow('WORKTREE_UNAVAILABLE')
    expect(dispatch).not.toHaveBeenCalled()
    expect(acpNewCwds).toEqual([])
    expect(callOrder).not.toContain('workspace.worktree.create')

    // 3. Structured worktree error (WORKTREE_NOT_GIT_REPO) rejects cleanly without falling back to main workspace.
    workspaceWorktreeCap = true
    worktreeErrorCode = 'WORKTREE_NOT_GIT_REPO'
    await expect(tools.run('remote_create_session', {
      hostId: 'host', backend: 'harness', workspaceId: 'workspace',
      operationId: 'op_harness_wt_0001',
      worktree: { mode: 'create', branch: 'wt/feat-auth', baseBranch: 'main' },
    }, signal())).rejects.toThrow('WORKTREE_NOT_GIT_REPO')
    await expect(tools.run('remote_create_session', {
      hostId: 'host', backend: 'claude', workspaceId: acpParentId,
      operationId: 'op_acp_wt_0000001',
      worktree: { mode: 'auto' },
    }, signal())).rejects.toThrow('WORKTREE_NOT_GIT_REPO')
    expect(dispatch).not.toHaveBeenCalled()
    expect(acpNewCwds).toEqual([])

    // 4. Success on Harness: workspace.worktree.create -> session/create with new workspaceId and worktree receipt.
    worktreeErrorCode = undefined
    callOrder.length = 0
    const harnessReceipt = await tools.run('remote_create_session', {
      hostId: 'host', backend: 'harness', workspaceId: 'workspace',
      operationId: 'op_harness_wt_0001',
      worktree: { mode: 'create', branch: 'wt/feat-auth', baseBranch: 'main', name: 'feat-auth' },
    }, signal())
    expect(callOrder).toEqual(['workspace.worktree.create', 'harness:session/create'])
    expect(harnessCreateWorkspaceIds).toEqual(['harness-wt-workspace'])
    expect(harnessReceipt).toMatchObject({
      status: 'accepted',
      sessionId: 'harness-wt-session',
      workspaceId: 'harness-wt-workspace',
      worktree: {
        path: wtPath,
        branch: 'wt/feat-auth',
        baseBranch: 'main',
        mainRepoPath: repoPath,
        worktreeName: 'feat-auth',
        created: true,
      },
    })

    // 5. Success on ACP: workspace.worktree.create -> session/new with cwd = wtPath.
    callOrder.length = 0
    const acpReceipt = await tools.run('remote_create_session', {
      hostId: 'host', backend: 'claude', workspaceId: acpParentId,
      operationId: 'op_acp_wt_0000001',
      worktree: { mode: 'auto', name: 'feat-auth' },
    }, signal())
    expect(callOrder).toEqual(['acp:dsh/workspaceList', 'workspace.worktree.create', 'acp:session/new'])
    expect(acpNewCwds).toEqual([wtPath])
    expect(acpReceipt).toMatchObject({
      status: 'accepted',
      sessionId: 'claude:acp-wt-native',
      workspaceId: acpWtId,
      worktree: {
        path: wtPath,
        branch: 'wt/feat-auth',
        baseBranch: 'main',
        mainRepoPath: repoPath,
        worktreeName: 'feat-auth',
        created: true,
      },
    })
  })

  it('forks an existing Harness or ACP session into an isolated Git worktree with bounded handoff context', async () => {
    const repoPath = '/repo/main'
    const wtPath = '/repo/main/.dsh/gitworktree/fork-wt'
    const acpParentId = acpCwdWorkspaceId(repoPath, 'claude')
    const acpWtId = acpCwdWorkspaceId(wtPath, 'claude')

    const callOrder: string[] = []
    const harnessPrompts: Array<{ sessionId: string; text: string }> = []
    const acpPrompts: Array<{ sessionId: string; text: string }> = []

    vi.spyOn(RemoteTypertGateway.prototype, 'open').mockImplementation(async (endpoint) => {
      if (endpoint === 'workspace/follow') {
        return (async function* () {
          yield { type: 'baseline', value: { items: [{ workspaceId: 'workspace', path: repoPath, title: 'Main', sessionIds: ['src-harness'] }] } }
        })()
      }
      if (endpoint === 'session/follow') {
        return (async function* () {
          yield {
            type: 'snapshot',
            cursor: 2,
            hasMore: false,
            records: [
              event(1, 'user/message', { content: [{ type: 'text', text: 'Implement feature X' }] }),
              event(2, 'agent/message', { content: [{ type: 'text', text: 'Drafted initial plan.' }] }),
            ],
            projections: { values: {} },
          }
        })()
      }
      throw new Error(`Unexpected open: ${endpoint}`)
    })
    vi.spyOn(RemoteTypertGateway.prototype, 'invoke').mockImplementation(async request => {
      if (request.namespace === 'session' && request.method === 'list') {
        return { items: [{ sessionId: 'src-harness', title: 'Source Task', running: false, blank: false, updatedAt: 10 }] }
      }
      throw new Error(`Unexpected invoke: ${request.namespace}/${request.method}`)
    })
    vi.spyOn(RemoteTypertGateway.prototype, 'dispatch').mockImplementation(async (endpoint, payload) => {
      callOrder.push(`harness:${endpoint}`)
      if (endpoint === 'session/create') {
        return { ok: true, value: { sessionId: 'forked-harness' } }
      }
      if (endpoint === 'session/prompt') {
        const req = (payload as { args: { request: { sessionId: string; content: Array<{ text: string }> } } }).args.request
        harnessPrompts.push({ sessionId: req.sessionId, text: req.content[0]!.text })
        return { ok: true, value: { accepted: true } }
      }
      throw new Error(`Unexpected dispatch: ${endpoint}`)
    })

    const transfers = new Map<string, string[]>()
    const connect: RemoteToolConnection = async (_host, active, query) => {
      active.throwIfAborted()
      return query({
        features: {
          remoteGateway: true,
          claude: true,
          acpSessionTools: true,
          workspaceWorktree: true,
        },
        client: {
          rpc: async (method: string, params: unknown) => {
            if (method === 'workspace.worktree.create') {
              callOrder.push(method)
              const req = params as { target: { backend: string } }
              return {
                backend: req.target.backend,
                mainRepoPath: repoPath,
                worktreePath: wtPath,
                worktreeName: 'fork-wt',
                branch: 'wt/fork-auto',
                headShortSha: 'abc1234',
                created: true,
                workspaceId: req.target.backend === 'harness' ? 'harness-fork-ws' : acpWtId,
              }
            }
            if (method === 'agent.acp.transfer.open') {
              const p = params as { transferId: string }
              transfers.set(p.transferId, [])
              return { transferId: p.transferId }
            }
            if (method === 'agent.acp.transfer.chunk') {
              const p = params as { transferId: string; data: string }
              transfers.get(p.transferId)?.push(p.data)
              return {}
            }
            if (method === 'agent.acp.transfer.close') {
              const p = params as { transferId: string }
              transfers.delete(p.transferId)
              return {}
            }
            if (method === 'agent.acp.transfer.commit') {
              const p = params as { transferId: string }
              const encoded = (transfers.get(p.transferId) ?? []).join('')
              const decoded = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as { method: string; params: Record<string, unknown> }
              callOrder.push(`acp:${decoded.method}`)
              if (decoded.method === 'dsh/sessionHistory') {
                return {
                  kind: 'inline',
                  response: {
                    hasMore: false,
                    events: [
                      { seq: 1, type: 'user_message', data: { content: [{ type: 'text', text: 'ACP source question' }] } },
                      { seq: 2, type: 'agent_message', data: { content: [{ type: 'text', text: 'ACP source answer' }] } },
                    ],
                  },
                }
              }
            }
            if (method === 'agent.acp.call') {
              const call = params as { method: string; params: Record<string, unknown> }
              callOrder.push(`acp:${call.method}`)
              if (call.method === 'dsh/workspaceList') return [{ path: repoPath, title: 'Main' }]
              if (call.method === 'session/new') return { sessionId: 'forked-acp-native' }
              if (call.method === 'session/prompt') {
                const promptBlocks = call.params.prompt as Array<{ text: string }>
                acpPrompts.push({ sessionId: String(call.params.sessionId), text: promptBlocks[0]!.text })
                return { accepted: true }
              }
            }
            throw new Error(`Unexpected RPC: ${method}`)
          },
        },
      } as unknown as ConnectedRemote, active)
    }

    const tools = new RemoteSessionTools(connect)

    // Schema rejects disabling worktree when forkFromSessionId is provided, or forkInstruction without forkFromSessionId.
    await expect(tools.run('remote_create_session', {
      hostId: 'host', backend: 'harness', workspaceId: 'workspace',
      operationId: 'op_fork_bad_00001',
      forkFromSessionId: 'src-harness',
      worktree: { enabled: false },
    }, signal())).rejects.toThrow()
    await expect(tools.run('remote_create_session', {
      hostId: 'host', backend: 'harness', workspaceId: 'workspace',
      operationId: 'op_fork_bad_00002',
      forkInstruction: 'Only instruction',
    }, signal())).rejects.toThrow()

    // Harness fork creates auto worktree, creates session, and sends handoff context.
    const harnessFork = await tools.run('remote_create_session', {
      hostId: 'host', backend: 'harness', workspaceId: 'workspace',
      operationId: 'op_fork_harness_01',
      forkFromSessionId: 'src-harness',
      forkInstruction: 'Finish feature X in this worktree',
    }, signal())
    expect(callOrder).toEqual(['workspace.worktree.create', 'harness:session/create', 'harness:session/prompt'])
    expect(harnessFork).toMatchObject({
      status: 'accepted',
      sessionId: 'forked-harness',
      workspaceId: 'harness-fork-ws',
      forkedFromSessionId: 'src-harness',
      handoffDelivered: true,
      worktree: { path: wtPath, branch: 'wt/fork-auto', worktreeName: 'fork-wt' },
    })
    expect(harnessPrompts[0]!.sessionId).toBe('forked-harness')
    expect(harnessPrompts[0]!.text).toContain('<!-- dsh-handoff:v1 ')
    expect(harnessPrompts[0]!.text).toContain('Implement feature X')
    expect(harnessPrompts[0]!.text).toContain('Finish feature X in this worktree')

    // ACP fork snapshots history, creates worktree, creates session in worktree cwd, and sends handoff context.
    callOrder.length = 0
    const acpFork = await tools.run('remote_create_session', {
      hostId: 'host', backend: 'claude', workspaceId: acpParentId,
      operationId: 'op_fork_acp_000001',
      forkFromSessionId: 'claude:src-acp',
    }, signal())
    expect(callOrder).toEqual(['acp:dsh/workspaceList', 'acp:dsh/sessionHistory', 'workspace.worktree.create', 'acp:session/new', 'acp:session/prompt'])
    expect(acpFork).toMatchObject({
      status: 'accepted',
      sessionId: 'claude:forked-acp-native',
      workspaceId: acpWtId,
      forkedFromSessionId: 'claude:src-acp',
      handoffDelivered: true,
    })
    expect(acpPrompts[0]!.text).toContain('ACP source question')
    expect(acpPrompts[0]!.text).toContain('ACP source answer')
  })
})
