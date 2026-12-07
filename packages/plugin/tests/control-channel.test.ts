import { describe, expect, it, vi } from 'vitest'
import { callControlRoute, controlChannelOrder, isMissingControlRoute } from '../src/client/control-channel.js'
import type { ControlResult } from '../src/client/types.js'
import { CONTROL_FALLBACK_RPC_PREFIX, CONTROL_RPC_PREFIX } from '../src/control-route.js'

const write = { email: 'owner@example.com', password: 'secret' }

function transportFailure(channel: string, status: string, endpoint = 'host.account.login'): Error {
  return new Error(`transport failure for ${channel}/${endpoint}: ${status}`)
}

describe('isMissingControlRoute', () => {
  it('accepts only 404/405 for the exact control channels', () => {
    expect(isMissingControlRoute(transportFailure(CONTROL_RPC_PREFIX, 'HTTP 404'))).toBe(true)
    expect(isMissingControlRoute(transportFailure(CONTROL_FALLBACK_RPC_PREFIX, 'HTTP 405'))).toBe(true)
    expect(isMissingControlRoute(transportFailure(CONTROL_RPC_PREFIX, 'HTTP 500'))).toBe(false)
    expect(isMissingControlRoute(new Error(`transport failure for ${CONTROL_RPC_PREFIX}-legacy/status: HTTP 404`))).toBe(false)
    expect(isMissingControlRoute(new Error(`transport failure for ${CONTROL_RPC_PREFIX}/status: timeout`))).toBe(false)
    expect(isMissingControlRoute('transport failure for /ds-harness-remote/status: HTTP 404')).toBe(false)
  })
})

describe('callControlRoute', () => {
  it('calls a write exactly once and rethrows ordinary transport failures', async () => {
    const failures = [
      transportFailure(CONTROL_RPC_PREFIX, 'HTTP 500'),
      transportFailure(CONTROL_RPC_PREFIX, 'disconnected'),
      new Error('timeout after 15000 ms'),
    ]
    for (const failure of failures) {
      const rpcCall = vi.fn(async (): Promise<ControlResult> => { throw failure })
      await expect(callControlRoute(rpcCall, 'host.account.login', write)).rejects.toBe(failure)
      expect(rpcCall).toHaveBeenCalledTimes(1)
      expect(rpcCall).toHaveBeenCalledWith(CONTROL_RPC_PREFIX, 'host.account.login', write)
    }
  })

  it('switches to the owned prefix when the primary route is missing and remembers it', async () => {
    for (const status of ['HTTP 404', 'HTTP 405']) {
      const calls: string[] = []
      const rpcCall = vi.fn(async (channel: string): Promise<ControlResult> => {
        calls.push(channel)
        if (channel === CONTROL_RPC_PREFIX) throw transportFailure(channel, status)
        return { ok: true, value: { accepted: true } }
      })
      const outcome = await callControlRoute(rpcCall, 'host.account.login', write)
      expect(calls).toEqual([CONTROL_RPC_PREFIX, CONTROL_FALLBACK_RPC_PREFIX])
      expect(outcome).toMatchObject({ channel: CONTROL_FALLBACK_RPC_PREFIX, result: { ok: true } })
      expect(controlChannelOrder(outcome!.channel)[0]).toBe(CONTROL_FALLBACK_RPC_PREFIX)
    }
  })

  it('returns to the primary prefix when the preferred alternate reports the route missing', async () => {
    const calls: string[] = []
    const rpcCall = vi.fn(async (channel: string): Promise<ControlResult> => {
      calls.push(channel)
      if (channel === CONTROL_FALLBACK_RPC_PREFIX) throw transportFailure(channel, 'HTTP 404')
      return { ok: true, value: { accepted: true } }
    })
    const outcome = await callControlRoute(rpcCall, 'host.account.login', write, CONTROL_FALLBACK_RPC_PREFIX)
    expect(calls).toEqual([CONTROL_FALLBACK_RPC_PREFIX, CONTROL_RPC_PREFIX])
    expect(outcome?.channel).toBe(CONTROL_RPC_PREFIX)
  })

  it('reports the route unavailable only when both prefixes are missing', async () => {
    const rpcCall = vi.fn(async (channel: string): Promise<ControlResult> => {
      throw transportFailure(channel, 'HTTP 404', 'status')
    })
    await expect(callControlRoute(rpcCall, 'status', {})).resolves.toBeUndefined()
    expect(rpcCall).toHaveBeenCalledTimes(2)
  })
})
