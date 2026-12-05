import { describe, expect, it, vi } from 'vitest'
import { CONTROL_FALLBACK_RPC_PREFIX, CONTROL_RPC_PREFIX } from '../src/control-route.js'
import { callControlChannel, controlChannelOrder, isMissingControlRoute } from '../src/client/control-channel.js'

describe('browser control channel fallback', () => {
  it('calls a write request only once after an ordinary transport failure', async () => {
    const call = vi.fn(async () => {
      throw new Error('transport failure: connection closed')
    })
    const outcome = await callControlChannel(call, controlChannelOrder(undefined), isMissingControlRoute)
    expect(call).toHaveBeenCalledTimes(1)
    expect(call).toHaveBeenCalledWith(CONTROL_RPC_PREFIX)
    expect(outcome.status).toBe('error')
  })

  it('switches to the owned prefix only when the route is confirmed missing', async () => {
    const call = vi.fn(async (channel: string) => {
      if (channel === CONTROL_RPC_PREFIX) throw new Error(`transport failure for ${channel}/mode.set: HTTP 404`)
      return 'written'
    })
    const outcome = await callControlChannel(call, controlChannelOrder(undefined), isMissingControlRoute)
    expect(call).toHaveBeenCalledTimes(2)
    expect(call).toHaveBeenLastCalledWith(CONTROL_FALLBACK_RPC_PREFIX)
    expect(outcome).toEqual({ status: 'ok', value: 'written', channel: CONTROL_FALLBACK_RPC_PREFIX })
  })

  it('tries the channel that last worked first', async () => {
    const call = vi.fn(async () => 'ok')
    const outcome = await callControlChannel(call, controlChannelOrder(CONTROL_FALLBACK_RPC_PREFIX), isMissingControlRoute)
    expect(call).toHaveBeenCalledTimes(1)
    expect(call).toHaveBeenCalledWith(CONTROL_FALLBACK_RPC_PREFIX)
    expect(outcome).toMatchObject({ status: 'ok', channel: CONTROL_FALLBACK_RPC_PREFIX })
  })
})
