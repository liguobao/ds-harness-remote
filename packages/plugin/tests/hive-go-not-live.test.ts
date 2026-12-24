import { afterEach, describe, expect, it, vi } from 'vitest'
import { HarnessRemoteBridge } from '../src/harness-remote-bridge.js'
import { HiveHost, NotLive } from '../src/hive/host.js'
import type { LocalTypertGateway } from '../src/typert-gateway-contract.js'

const unavailable = { code: 'internal', message: 'Unavailable', details: {} }
const bridges: HarnessRemoteBridge[] = []
afterEach(async () => {
  vi.unstubAllEnvs()
  for (const bridge of bridges.splice(0)) await bridge.closeAll()
})

async function fixture() {
  vi.stubEnv('DSH_GO_OWNER_WATCH', '1')
  const gateway: LocalTypertGateway = {
    supportsCarrier: true, invoke: async () => undefined, dispatch: async () => ({ ok: true }),
    open: async () => (async function* () { yield { ready: true }; throw new NotLive() })(),
    failure: () => unavailable,
  }
  const peer = {
    call: vi.fn(), respond: vi.fn(), openStream: vi.fn(), closeStream: vi.fn(),
    readHiveHistory: vi.fn(async () => { throw new Error('not-live') }),
  }
  const publish = vi.fn(async () => undefined)
  const bridge = new HarnessRemoteBridge(gateway, publish)
  bridges.push(bridge)
  bridge.setHive(new HiveHost(peer, () => true, undefined, undefined, undefined, undefined, undefined, 'paired'))
  const watch = (streamId: string, request: unknown) => bridge.openStream({
    streamId, endpoint: 'agentBackends/watch', payload: { args: { request } },
  })
  await watch('probe', { node: 'phone' })
  await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('harness.remote.stream.closed', {
    streamId: 'probe', reason: 'completed',
  }))
  publish.mockClear()
  return { bridge, watch, publish, peer }
}

describe('Go private watch refusal', () => {
  it('sends the exact not-live failure before any snapshot for a stopped session', async () => {
    const { watch, publish, peer } = await fixture()
    await watch('saved', { key: 'claude/saved' })
    await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('harness.remote.stream.closed', {
      streamId: 'saved', reason: 'failed',
      failure: { code: 'agent-backends/not-live', message: expect.any(String), details: {} },
    }))
    expect(publish).toHaveBeenCalledTimes(1)
    expect(peer.call).not.toHaveBeenCalled()
    expect(peer.openStream).not.toHaveBeenCalled()
  })

  it('never interprets an error message or a different stream as a stopped chat', async () => {
    const { bridge, watch, publish } = await fixture()
    await watch('history', { key: 'codex/chat' })
    await bridge.openStream({ streamId: 'native', endpoint: 'sessionStatus/follow', payload: { args: {} } })
    for (const streamId of ['history', 'native']) {
      await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('harness.remote.stream.closed', {
        streamId, reason: 'failed', failure: unavailable,
      }))
    }
  })
})
