import { describe, expect, it, vi } from 'vitest'
import { HarnessRemoteBridge } from '../src/harness-remote-bridge.js'
import { SafeLogger } from '../src/logging.js'
import { HiveHost } from '../src/hive/host.js'
import type { LocalTypertGateway } from '../src/typert-gateway-contract.js'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'

const envelope = (request: unknown) => ({ args: { request } })
const call = (request: unknown) => ({ endpoint: 'agentBackends/call', payload: envelope(request) })
const watch = { streamId: 'watch', endpoint: 'agentBackends/watch', payload: envelope({ node: 'phone' }) }

function fixture(enabled = true) {
  const gateway: LocalTypertGateway = {
    invoke: vi.fn(), dispatch: vi.fn(), open: vi.fn(), failure: vi.fn(), supportsCarrier: true,
  }
  const publish = vi.fn(async (_event: string, _data: unknown) => {})
  const codex = { call: vi.fn(), respond: vi.fn(), openStream: vi.fn(), closeStream: vi.fn() }
  const acp = { call: vi.fn(), callHive: vi.fn(), respond: vi.fn(), openStream: vi.fn(), closeStream: vi.fn() }
  const hive = new HiveHost(codex, () => true, acp, () => ['claude'])
  const bridge = new HarnessRemoteBridge(gateway, publish, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, enabled ? hive : undefined)
  return { hive, gateway, codex, acp, bridge, publish }
}

describe('DSH Go Hive', () => {
  it('rejects disabled endpoints, wrong carriers and non-owner operations before any dispatch', async () => {
    const off = fixture(false)
    const on = fixture()
    await expect(off.bridge.call(call({ op: 'list' }))).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    await expect(off.bridge.openStream(watch)).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    await expect(on.bridge.call(watch)).rejects.toThrow()
    await expect(on.bridge.openStream({ ...call({ op: 'list' }), streamId: 's' })).rejects.toThrow()
    await runScenarios([
      { name: 'persistent permission', request: { op: 'permission', key: 'x', requestId: 'a', decision: { kind: 'allow-always' } } },
      { name: 'permission override', request: { op: 'room-open', agents: ['claude'], text: 'x', modes: { claude: 'bypassPermissions' } } },
      { name: 'operator command', request: { op: 'install', backend: 'codex' } },
      { name: 'unconfigured adapter', request: { op: 'open', backend: 'acp:unknown', feed: true, target: { kind: 'create' } } },
      { name: 'foreign node', request: { op: 'frames', node: 'other', frames: [['close', 1]] } },
    ].map(({ name, request }) => ({ name, run: async () => {
      expect(await on.bridge.call(call(request))).toMatchObject({ ok: true, value: { ok: false } })
    } })))
    expect(on.gateway.dispatch).not.toHaveBeenCalled()
    expect(on.gateway.open).not.toHaveBeenCalled()
    expect(on.codex.call).not.toHaveBeenCalled()
    expect(on.acp.call).not.toHaveBeenCalled()
    expect(on.acp.callHive).not.toHaveBeenCalled()
  })

  it('reports rejected sends without leaking values, arbitrary keys or operation names', async () => {
    const { hive, codex } = fixture()
    const logger = new SafeLogger({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() })
    const warn = vi.spyOn(logger, 'warn')
    const secret = 'sensitive-test-data'
    const open = { op: 'room-open', agents: ['codex'], text: secret }
    await runScenarios([
      { name: 'mode', request: { ...open, modes: { [secret]: secret } }, field: 'modes' },
      { name: 'extra key', request: { ...open, [secret]: secret }, field: 'request' },
      { name: 'members', request: { ...open, agents: Array(5).fill('codex') }, field: 'agents' },
      { name: 'length', request: { op: 'room-say', room: secret, text: secret.repeat(1000) }, field: 'text' },
      { name: 'unknown operation', request: { op: secret } },
    ].map(({ name, request, field }) => ({ name, run: async () => {
      warn.mockClear()
      const reply = await hive.call(envelope(request), logger)
      expect(reply).toMatchObject({ ok: false, error: { code: 'unsupported' } })
      if (field) expect(warn.mock.calls[0]?.[1]).toMatchObject({ operation: request.op, field })
      else expect(warn).not.toHaveBeenCalled()
      expect(JSON.stringify([reply, warn.mock.calls])).not.toContain(secret)
    } })))
    expect(codex.call).not.toHaveBeenCalled()
    hive.close()
  })

  it('revokes Hive on an existing connection and starts fresh when enabled again', async () => {
    const { bridge, hive, codex, publish } = fixture(false)
    bridge.setHive(hive)
    await bridge.openStream(watch)
    codex.call.mockResolvedValueOnce({ thread: { id: 't', cwd: '/project' } })
    expect(await bridge.call(call({ op: 'open', backend: 'codex', feed: true, target: { kind: 'create', cwd: '/project' } })))
      .toMatchObject({ value: { ok: true } })
    bridge.setHive(undefined)
    await expect(bridge.call(call({ op: 'list' }))).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('harness.remote.stream.closed', expect.objectContaining({ streamId: 'watch' })))
    expect(codex.closeStream).toHaveBeenCalledTimes(1)
    bridge.setHive(new HiveHost(codex, () => true))
    await bridge.openStream(watch)
    expect(await bridge.call(call({ op: 'list' }))).toMatchObject({ value: { result: { live: [] } } })
    await bridge.closeAll()
  })

  it('binds a reader to its watch, enforces ACK and tears it down on stream close', async () => {
    const { bridge, publish } = fixture()
    await bridge.openStream(watch)
    await vi.waitFor(() => expect(publish.mock.calls.length).toBeGreaterThanOrEqual(2))
    const hello = publish.mock.calls[0]![1] as { value: { node: string } }
    const frames = (frames: unknown[]) => bridge.call(call({ op: 'frames', node: 'phone', frames }))
    const name = hello.value.node + '/hive'
    await frames([['open', 1, name, {}]])
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(3))
    const response = publish.mock.calls[2]![1] as { value: { frames: [string, number, unknown[], { epoch: string }][] } }
    const [type, ch, rows, pos] = response.value.frames[0]!
    expect([type, ch, rows.length]).toEqual(['data', 1, 1])
    expect(await frames([['ack', 1, pos.epoch, 1]])).toMatchObject({ value: { ok: true } })
    bridge.closeStream({ streamId: watch.streamId })
    expect(await frames([['open', 2, name, {}]])).toMatchObject({ value: { ok: false } })
    await bridge.closeAll()
  })

  it('follows only invited devices and accepts results without executing relayed commands', async () => {
    const { hive, codex, acp } = fixture()
    const controller = new AbortController()
    const stream = hive.watch(envelope({ node: 'phone' }), controller.signal)[Symbol.asyncIterator]()
    const self = ((await stream.next()).value as { node: string }).node
    const next = async () => ((await stream.next()).value as { frames: unknown[][] }).frames
    await next()
    const send = (req: unknown) => hive.call(envelope(req))
    const frames = (...frames: unknown[][]) => send({ op: 'frames', node: 'phone', frames })
    const open = { op: 'room-open', agents: ['codex', 'dsh@guest'], first: ['dsh@guest'], text: 'hello', cwd: '/project' }
    await frames(['node', 'phone', 1, [self, 'far'], 'boot'])
    expect(await next()).toEqual([['open', 1, 'far/hive', {}]])
    expect((await send(open)).ok).toBe(false)
    expect(codex.call).not.toHaveBeenCalled()
    await frames(['data', 1, [[1, { here: { id: 'guest', agents: [{ id: 'dsh' }] } }]], { epoch: 'index' }])
    expect(await next()).toEqual([['ack', 1, 'index', 1]])
    codex.call.mockResolvedValueOnce({ thread: { id: 't', cwd: '/project' } })
    const { room } = (await send(open)).result as { room: string }
    await frames(['data', 1, [[2, { room: 'unknown', nodes: [self] }], [3, { room, nodes: [self] }]]])
    expect(await next()).toEqual([['open', 2, 'far/t/' + room, {}], ['ack', 1, 'index', 3]])
    const { task } = (await send({ op: 'room-add', room, title: 'test', to: 'dsh' })).result as { task: string }
    expect((await send({ op: 'room-add', room, title: 'second', to: 'dsh' })).ok).toBe(false)
    const result = { id: '7.guest.abc', by: 'dsh', at: [7, 'guest'], time: 1, say: 'reply', wake: 'codex', to: ['codex'] }
    await frames(['data', 2, [
      [1, { ...result, by: 'you' }], [2, { ...result, at: [7, self] }],
      [3, { ...result, by: 'codex' }], [4, result], [5, result],
    ], { epoch: 'room' }], ['open', 9, self + '/t/' + room, {}])
    const [ack, data] = await next()
    expect(ack).toEqual(['ack', 2, 'room', 5])
    const rows = data![2] as [number, { id: string }][]
    expect(rows).toHaveLength(7)
    expect(rows[3]![1]).toMatchObject({ by: 'you', to: ['dsh'], say: 'hello', start: false })
    expect(rows[6]![1]).toEqual({ id: result.id, at: result.at, time: 1, by: 'dsh', say: 'reply', to: ['you'] })
    const done = { id: '8.guest.done', at: [8, 'guest'], by: 'dsh', task, time: 2, change: { state: 'done', result: 'ok' } }
    await frames(['ack', 9, (data![3] as { epoch: string }).epoch, 7],
      ['data', 2, [[6, { ...done, on: 'stale' }], [7, { ...done, on: rows[5]![1].id }]]])
    expect((await next())[1]![2]).toMatchObject([[8, { task, change: { state: 'done', result: 'ok' } }, {}]])
    await frames(['node', 'phone', 2, [self], 'boot'], ['node', 'phone', 1, [self, 'far'], 'boot'])
    expect(await next()).toEqual([['close', 1], ['close', 2]])
    expect((await send({ op: 'room-say', room, to: 'dsh', text: 'offline' })).ok).toBe(false)
    expect(codex.call).toHaveBeenCalledTimes(1)
    expect(codex.respond).not.toHaveBeenCalled()
    expect(acp.callHive).not.toHaveBeenCalled()
    controller.abort()
    await stream.return?.()
  })

  it('routes room tasks only to the chosen live adapter and limits permission replies to its own handle', async () => {
    const { hive, codex, acp } = fixture()
    const send = (req: unknown) => hive.call(envelope(req))
    codex.call.mockResolvedValueOnce({ thread: { id: 't', cwd: '/project' } }).mockResolvedValue({ turn: { id: 'turn' } })
    acp.callHive.mockResolvedValueOnce({ sessionId: 's' }).mockResolvedValue({ accepted: true })
    const created = await send({ op: 'room-open', agents: ['codex', 'claude'], modes: { codex: 'auto', claude: 'default' }, cwd: '/project', text: 'plan' })
    expect(created.ok).toBe(true)
    expect(acp.callHive).toHaveBeenCalledTimes(1)
    const { room } = created.result as { room: string }
    expect(await send({ op: 'room-add', room, title: 'review', to: 'claude' })).toMatchObject({ ok: true })
    expect(acp.callHive).toHaveBeenCalledWith({ method: 'session/prompt', params: { sessionId: 's', backend: 'claude', prompt: [{ type: 'text', text: 'review' }] } })
    const live = (await send({ op: 'list' })).result as { live: { key: string }[] }
    const respond = (key: string, kind: string) => send({ op: 'permission', key, requestId: 'p', decision: { kind } })
    hive.consumeAcp({ streamId: 'session:s', frame: { method: 'session/request_permission', params: { requestHandle: 'p' } } })
    expect((await respond(live.live[0]!.key, 'allow-once')).ok).toBe(false)
    expect((await respond(live.live[1]!.key, 'allow-always')).ok).toBe(false)
    expect((await respond(live.live[1]!.key, 'allow-once')).ok).toBe(true)
    expect((await respond(live.live[1]!.key, 'allow-once')).ok).toBe(false)
    expect(acp.respond).toHaveBeenCalledTimes(1)
    expect(codex.respond).not.toHaveBeenCalled()
  })
})
