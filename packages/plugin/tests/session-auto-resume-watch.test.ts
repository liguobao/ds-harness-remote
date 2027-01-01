import { createRpcRequest, decodeMessage, encodeMessage } from '@ds-harness-remote/protocol'
import { describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { HarnessRemoteBridge } from '../src/harness-remote-bridge.js'
import { RpcRouter } from '../src/rpc-router.js'
import type { LocalTypertGateway } from '../src/typert-gateway-contract.js'

const endpoint = 'sessionAutoResume/watch'
const absent = 'gateway/invocation-unavailable'
const view = { previousRun: 'settled', selectionLimit: 4, items: [], earlierRuns: [] }

function fixture(code = absent, reported = endpoint) {
  const failure = new Error('internal diagnostic')
  const open = vi.fn<LocalTypertGateway['open']>().mockRejectedValue(failure)
  const gateway: LocalTypertGateway = {
    open, supportsCarrier: true,
    invoke: async () => undefined, dispatch: async () => ({ ok: true }),
    failure: () => ({ code, message: failure.message, details: { endpoint: reported, extra: 'internal detail' } }),
  }
  const publish = vi.fn(async () => undefined)
  const bridge = new HarnessRemoteBridge(gateway, publish)
  const router = new RpcRouter({ harnessRemote: bridge })
  async function request(target = endpoint) {
    const input = { streamId: 'watch', endpoint: target, payload: { args: {} } }
    const result = await router.handle(createRpcRequest('harness.remote.stream.open', input))
    return decodeMessage(encodeMessage(result))
  }
  return { request, publish, open, bridge }
}

describe('optional Host startup recovery watch', () => {
  it('preserves exact absence on the RPC wire and allows a later real watch on the same stream id', async () => {
    const { request, publish, open, bridge } = fixture()
    const result = await request()
    expect(result).toMatchObject({
      type: 'rpc.error', payload: { code: absent, retryable: false, details: { endpoint } },
    })
    expect(JSON.stringify(result)).not.toContain('internal')
    expect(publish).not.toHaveBeenCalled()
    expect(open.mock.calls[0]?.[2].aborted).toBe(true)
    open.mockResolvedValueOnce((async function* () { yield view })())
    expect(await request()).toMatchObject({ type: 'rpc.response', payload: { result: { opened: true } } })
    await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('harness.remote.frame', expect.objectContaining({
      streamId: 'watch', value: view,
    })))
    await bridge.closeAll()
  })

  it('does not turn lifecycle errors, denials or another endpoint into unsupported', async () => {
    await runScenarios([
      { code: 'gateway/service-unavailable' }, { code: 'gateway/definition-unavailable' },
      { code: 'remote-access/denied' }, { code: 'gateway/arguments-invalid' },
      { code: absent, reported: 'other/watch' }, { code: absent, target: 'sessionStatus/follow' },
    ].map(({ code, reported, target }) => ({
      name: [code, reported, target].join(' '),
      run: async () => {
        const { request, publish, bridge } = fixture(code, reported ?? target)
        expect(await request(target)).toMatchObject({ type: 'rpc.error', payload: { code: 'INTERNAL_ERROR' } })
        expect(publish).not.toHaveBeenCalled()
        await bridge.closeAll()
      },
    })))
  })
})
