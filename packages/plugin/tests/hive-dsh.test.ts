import { describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { HiveHost } from '../src/hive/host.js'
import { AsyncValueQueue } from '../src/virtual-harness-core.js'

const envelope = (request: unknown) => ({ args: { request } })
const room = { op: 'room-open', agents: ['dsh'], modes: { dsh: 'default' }, text: 'hello', cwd: '/project' }
function fixture(headerId = 'native') {
  const codex = { call: vi.fn(), respond: vi.fn(), openStream: vi.fn(), closeStream: vi.fn() }
  const call = vi.fn().mockResolvedValueOnce({ ok: true, value: { sessionId: 'native' } })
    .mockResolvedValue({ ok: true, value: { accepted: true } })
  let frames: AsyncValueQueue
  const open = vi.fn(async (endpoint: string, _: unknown, signal: AbortSignal) => {
    const queue = new AsyncValueQueue(signal)
    if (endpoint === 'workspace/follow') {
      queue.push({ type: 'baseline', value: { items: [
        { workspaceId: 'registered', path: '/project' }, { workspaceId: 'other', path: '/other' },
      ] } })
    } else {
      frames = queue
      queue.push({ type: 'snapshot', header: { id: headerId } })
    }
    return queue
  })
  const hive = new HiveHost(codex, () => false, undefined, undefined, { bridge: { call }, gateway: { open } })
  const send = (req: unknown) => hive.call(envelope(req))
  const event = (type: string, data: unknown) => frames.push({ type: 'event', event: { type, data } })
  return { call, open, codex, hive, send, event }
}

describe('native DSH Hive seat', () => {
  it('requires a registered workspace and a matching snapshot before prompting', async () => {
    await runScenarios([
      { name: 'ambiguous', cwd: undefined, calls: 0 },
      { name: 'unregistered', cwd: '/project/sub', calls: 0 },
      { name: 'mismatched session', cwd: '/project', calls: 1 },
    ].map(({ name, cwd, calls }) => ({ name, run: async () => {
      const f = fixture('unrelated')
      expect((await f.send({ ...room, cwd })).ok).toBe(false)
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

  it('does not publish or interrupt a different native caller’s turn', async () => {
    const { hive, send, event, call } = fixture()
    await send(room)
    event('turn/start', { turn: 1 })
    event('user/message', { source: { kind: 'user', rpcId: 'another-request' } })
    await vi.waitFor(async () => expect((await send({ op: 'list' })).result).toMatchObject({ live: [] }))
    expect((await send({ op: 'cancel', key: 'dsh/native' })).ok).toBe(false)
    expect(call).toHaveBeenCalledTimes(2)
    hive.close()
  })
})
