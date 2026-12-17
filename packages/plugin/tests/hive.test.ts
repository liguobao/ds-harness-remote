import { describe, expect, it, vi } from 'vitest'
import { HarnessRemoteBridge } from '../src/harness-remote-bridge.js'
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
