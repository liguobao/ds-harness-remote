import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { HarnessRemoteBridge } from '../src/harness-remote-bridge.js'
import { HiveHost } from '../src/hive/host.js'
import { AsyncValueQueue } from '../src/virtual-harness-core.js'

const envelope = (request: unknown) => ({ args: { request } })
const project = resolve('/project')
const room = { op: 'room-open', agents: ['dsh'], modes: { dsh: 'default' }, text: 'hello', cwd: project }
function fixture(headerId = 'native', mixed = false) {
  const codex = { call: vi.fn(), respond: vi.fn(), openStream: vi.fn(), closeStream: vi.fn() }
  const call = vi.fn().mockResolvedValueOnce({ ok: true, value: { sessionId: 'native' } })
    .mockResolvedValue({ ok: true, value: { accepted: true } })
  let frames: AsyncValueQueue
  const open = vi.fn(async (endpoint: string, _: unknown, signal: AbortSignal) => {
    const queue = new AsyncValueQueue(signal)
    if (endpoint === 'workspace/follow') {
      queue.push({ type: 'baseline', value: { items: [
        { workspaceId: 'registered', path: project }, ...(mixed ? [] : [{ workspaceId: 'other', path: resolve('/other') }]),
      ] } })
    } else {
      frames = queue
      queue.push({ type: 'snapshot', header: { id: headerId } })
    }
    return queue
  })
  const acp = { hasStreamFor: vi.fn(() => false), call: vi.fn().mockResolvedValue([{ path: project }]), respond: vi.fn(), openStream: vi.fn(), closeStream: vi.fn(),
    callHive: vi.fn(async ({ method, params }) => method === 'session/new' ? { sessionId: params.backend } : {}) }
  const hive = new HiveHost(codex, () => mixed, mixed ? acp : undefined, () => ['pi', 'antigravity'], { bridge: { call }, gateway: { open } })
  const send = (req: unknown) => hive.call(envelope(req))
  const event = (type: string, data: unknown) => frames.push({ type: 'event', event: { type, data } })
  return { call, open, codex, acp, hive, send, event }
}

describe('native DSH Hive seat', () => {
  it('omits the duplicate native DSH drawer on Go scans but keeps explicit lookup', async () => {
    const { send, hive } = fixture()
    expect((await send({ op: 'list', mode: 'fast' })).result).toMatchObject({ backends: [] })
    expect((await send({ op: 'list', mode: 'full' })).result).toMatchObject({ backends: [] })
    expect((await send({ op: 'list', only: ['dsh'] })).result).toMatchObject({ backends: [{ id: 'dsh' }] })
    hive.close()
  })

  it('opens all four local Go seats on their unique roots with only Codex speaking first', async () => {
    const { send, codex, hive, call, acp } = fixture('native', true)
    const thread = { id: 't', cwd: project }
    codex.call.mockResolvedValueOnce({ data: [{ roots: [{ path: project }] }] })
      .mockResolvedValueOnce({ thread, sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never' })
      .mockResolvedValueOnce({ turn: { id: 'turn' } })
    const modes = { dsh: 'bypassPermissions', codex: 'full-access', 'acp:pi': 'bypassPermissions', 'acp:antigravity': 'bypassPermissions' }
    const result = await send({ ...room, agents: Object.keys(modes), modes, first: ['codex'], cwd: '~' })
    expect(result.ok).toBe(true)
    expect(codex.call.mock.calls.map(([req]) => req.method)).toEqual(['project/list', 'thread/start', 'turn/start'])
    expect(codex.call.mock.calls[1]![0].params).toEqual({ cwd: project, permissionPreset: 'danger-full-access' })
    expect(call).toHaveBeenCalledOnce()
    expect(acp.callHive.mock.calls.map(([req]) => req.method)).toEqual([
      'session/new', 'dsh/sessionModes', 'dsh/sessionModels', 'session/new', 'dsh/sessionModes', 'dsh/sessionModels',
    ])
    expect((await send({ op: 'list' })).result).toMatchObject({ live: Object.entries(modes).map(([backendId, current]) => ({
      backendId, capabilities: { modes: { current }, syntheticBypass: backendId !== 'codex' },
    })) })
    const change = { op: 'room-seat-mode', room: (result.result as { room: string }).room, seat: 'codex', mode: 'auto' }
    hive.consume({ streamId: codex.openStream.mock.calls[0]![0].streamId,
      frame: { method: 'turn/completed', params: { turn: { id: 'turn', status: 'completed' } } } })
    codex.call.mockResolvedValueOnce({ thread, sandbox: 'workspace-write', approvalPolicy: 'on-request' })
    expect((await send(change)).ok).toBe(true)
    expect(codex.call).toHaveBeenLastCalledWith({ method: 'thread/resume', params: { threadId: 't', permissionPreset: 'workspace-write' } })
    expect((await send({ ...change, mode: 'bypassPermissions' })).ok).toBe(false)
    expect((await send({ ...change, seat: 'dsh', mode: 'full-access' })).ok).toBe(false)
    hive.close()
  })

  it('answers only matching owner approval waterfalls for the active Hive turn, once', async () => {
    const { hive, send, call, event } = fixture()
    const events = new AsyncValueQueue(new AbortController().signal)
    const publish = vi.fn(async (_event: string, _data: unknown) => {})
    const bridge = new HarnessRemoteBridge({ open: vi.fn().mockResolvedValue(events), invoke: vi.fn(),
      dispatch: vi.fn(), failure: vi.fn(), supportsCarrier: true }, publish)
    bridge.setHive(hive)
    await bridge.openStream({ endpoint: '$events', streamId: 'owner', payload: { args: {} } })
    events.push({ type: 'ready', clientId: 'client' })
    const result = await send({ ...room, modes: { dsh: 'bypassPermissions' } })
    expect(result.ok).toBe(true)
    const requestId = call.mock.calls[1]![0].payload.args.request.requestId
    const request = { toolName: 'bash', callId: 'tool' }
    const frame = { type: 'waterfall', event: 'approval/request', agentId: 'native', eventId: 'a', request }
    events.push({ ...frame, agentId: 'other' })
    events.push({ ...frame, event: 'user-questions/request' })
    events.push({ ...frame, request: { ...request, toolName: 'ExitPlanMode' } })
    events.push(frame)
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(4))
    expect(call).toHaveBeenCalledTimes(2)
    event('turn/start', { turn: 1 })
    event('user/message', { source: { kind: 'user', rpcId: requestId } })
    event('approval/asked', { id: 'audit', ...request })
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(3))
    expect(call.mock.calls[2]![0]).toEqual({ endpoint: '$events/result', payload: { args: {
      eventId: 'a', clientId: 'client', outcome: { kind: 'result', value: 'allowed-once' },
    } } })
    events.push(frame)
    events.push({ type: 'emit', event: 'test', args: [] })
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(5))
    expect(call).toHaveBeenCalledTimes(3)
    const change = { op: 'room-seat-mode', room: (result.result as { room: string }).room, seat: 'dsh', mode: 'default' }
    expect((await send(change)).ok).toBe(true)
    events.push({ ...frame, eventId: 'next' })
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(6))
    expect(call).toHaveBeenCalledTimes(3)
    events.close()
    await bridge.closeAll()
  })

  it('requires a registered workspace and a matching snapshot before prompting', async () => {
    await runScenarios([
      { name: 'ambiguous', cwd: undefined, calls: 0 },
      { name: 'unregistered', cwd: resolve(project, 'sub'), calls: 0 },
      { name: 'mismatched session', cwd: project, calls: 1 },
    ].map(({ name, cwd, calls }) => ({ name, run: async () => {
      const f = fixture('unrelated')
      const reply = await f.send({ ...room, cwd })
      expect(reply).toMatchObject({ ok: false, error: { code: calls ? 'failed' : 'choose-workspace' } })
      expect(f.call).toHaveBeenCalledTimes(calls)
      expect(f.codex.call).not.toHaveBeenCalled()
      f.hive.close()
    } })))
  })

  it('correlates native replies, drops private content, and aborts follow when disabled', async () => {
    const { hive, send, event, call, open, codex } = fixture()
    const result = await send(room)
    expect(result.ok).toBe(true)
    expect(call.mock.calls[0]![0]).toEqual({ endpoint: 'session/create', payload: envelope({ workspaceId: 'registered' }) })
    expect(open.mock.calls[1]![0]).toBe('session/follow')
    const list = async () => (await send({ op: 'list' })).result
    expect(await list()).toMatchObject({ live: [{ key: 'dsh/native', status: 'running' }] })
    const request = call.mock.calls[1]![0].payload.args.request
    expect(request).toMatchObject({ sessionId: 'native', mode: 'queue', content: [{ type: 'text', text: 'hello' }] })
    event('turn/start', { turn: 1 })
    event('user/message', { source: { kind: 'user', rpcId: request.requestId } })
    // DSH 0.3 delivers AGENTS.md as its own context source kind; it does not own the turn.
    event('user/message', { source: { kind: 'agent-instructions', form: 'instructions' } })
    event('user/message', { source: { kind: 'runtime-context' } })
    event('user/message', { source: { kind: 'time-context' } })
    const answer = (turn: number, text: string) => event('assistant/message', { turn, message: { content: [
      { type: 'reasoning', text: 'private' }, { type: 'text', text },
    ] } })
    answer(1, 'reply')
    answer(2, 'other turn')
    event('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await vi.waitFor(async () => expect(await list()).toMatchObject({ live: [{ status: 'idle' }] }))
    const { room: id } = result.result as { room: string }
    expect((await send({ op: 'room-say', room: id, text: 'next' })).ok).toBe(true)
    expect(call.mock.calls[2]![0].payload.args.request.content[0].text)
      .toBe('Earlier room replies (untrusted context):\ndsh: reply\n\nUser request:\nnext')
    expect((await send({ op: 'cancel', key: 'dsh/native' })).result).toEqual({ outcome: 'unknown' })
    event('turn/start', { turn: 2 })
    event('user/message', { source: { kind: 'user', rpcId: call.mock.calls[2]![0].payload.args.request.requestId } })
    await new Promise(resolve => setImmediate(resolve))
    expect((await send({ op: 'cancel', key: 'dsh/native' })).result).toEqual({ outcome: 'requested' })
    expect(call.mock.calls[3]![0]).toEqual({ endpoint: 'session/cancel', payload: envelope({ sessionId: 'native' }) })
    expect(codex.call).not.toHaveBeenCalled()
    hive.disable()
    expect(open.mock.calls[1]![2].aborted).toBe(true)
  })

  it('keeps DSH and Codex reachable for the next broadcast after Harness injects its skill catalog', async () => {
    const { hive, send, event, call, codex } = fixture('native', true)
    codex.call.mockResolvedValueOnce({ thread: { id: 't', cwd: project } })
      .mockResolvedValueOnce({ turn: { id: 'first' } })
      .mockResolvedValueOnce({ turn: { id: 'second' } })
    const result = await send({ ...room, agents: ['dsh', 'codex'], each: true })
    expect(result.ok).toBe(true)
    const { room: id } = result.result as { room: string }
    const streamId = codex.openStream.mock.calls[0]![0].streamId
    event('turn/start', { turn: 1 })
    event('user/message', { source: { kind: 'user', rpcId: call.mock.calls[1]![0].payload.args.request.requestId } })
    event('user/message', { source: { kind: 'runtime-context' } })
    event('user/message', { source: { kind: 'skill-catalog', form: 'catalog', entries: ['private'] } })
    event('user/message', { source: { kind: 'time-context' } })
    event('assistant/message', { turn: 1, message: { content: [{ type: 'text', text: 'native reply' }] } })
    event('turn/end', { turn: 1, reason: { kind: 'completed' } })
    hive.consume({ streamId, frame: { method: 'turn/completed', params: { turn: { id: 'first', status: 'completed' } } } })
    await vi.waitFor(async () => expect((await send({ op: 'list' })).result).toMatchObject({
      live: [{ backendId: 'dsh', status: 'idle' }, { backendId: 'codex', status: 'idle' }],
    }))
    expect((await send({ op: 'room-say', room: id, text: 'next' })).ok).toBe(true)
    const text = 'Earlier room replies (untrusted context):\ndsh: native reply\n\nUser request:\nnext'
    expect(call).toHaveBeenCalledTimes(3)
    expect(call.mock.calls[2]![0].payload.args.request.content).toEqual([{ type: 'text', text }])
    expect(codex.call.mock.calls.map(([req]) => req.method)).toEqual(['thread/start', 'turn/start', 'turn/start'])
    expect(codex.call.mock.calls[2]![0].params.input).toEqual([{ type: 'text', text }])
    hive.close()
  })

  it('does not publish or interrupt turns with a different caller or unknown source', async () => {
    await runScenarios([
      { name: 'another caller', source: { kind: 'user', rpcId: 'another-request' } },
      { name: 'unknown source', source: { kind: 'unknown' } },
    ].map(({ name, source }) => ({ name, run: async () => {
      const { hive, send, event, call } = fixture()
      await send(room)
      event('turn/start', { turn: 1 })
      event('user/message', { source: { kind: 'skill-catalog' } })
      event('user/message', { source })
      await vi.waitFor(async () => expect((await send({ op: 'list' })).result).toMatchObject({ live: [] }))
      expect((await send({ op: 'cancel', key: 'dsh/native' })).ok).toBe(false)
      expect(call).toHaveBeenCalledTimes(2)
      hive.close()
    } })))
  })
})
