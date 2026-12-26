import { afterEach, describe, expect, it, vi } from 'vitest'
import { AdaptiveTransport, recoveryDelayMs } from '../src/adaptive-transport.js'

describe('recoveryDelayMs', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('backs off into the full window after any disconnect', () => {
    const random = vi.spyOn(Math, 'random')
    random.mockReturnValue(0.5)
    // Network loss, heartbeat expiry, unknown close, control errors and a
    // Server restart all draw from the same [0, 15s] window.
    for (const diagnostic of [
      { reason: 'control-error' } as const,
      { reason: 'control-closed', closeCode: 1006 } as const,
      { reason: 'control-closed', closeCode: 4009, closeReason: 'heartbeat timeout' } as const,
      { reason: 'control-closed', closeCode: 4001, closeReason: 'AUTH_INVALID' } as const,
      { reason: 'control-closed', closeCode: 4009, closeReason: 'server shutdown' } as const,
      { reason: 'control-closed', closeCode: 4001, closeReason: 'server shutdown' } as const,
    ]) {
      expect(recoveryDelayMs(0, diagnostic), JSON.stringify(diagnostic)).toBe(7_500)
    }
  })

  it('never retries immediately and never exceeds the cap', () => {
    const random = vi.spyOn(Math, 'random')
    random.mockReturnValue(0)
    expect(recoveryDelayMs(0, { reason: 'control-error' })).toBe(0)
    random.mockReturnValue(0.9999)
    for (const attempt of [0, 1, 2, 5, 99]) {
      const delay = recoveryDelayMs(attempt, { reason: 'control-error' })
      expect(delay).toBeGreaterThan(0)
      expect(delay).toBeLessThan(15_000)
    }
  })

  it('keeps the same window for later attempts instead of shrinking', () => {
    const random = vi.spyOn(Math, 'random')
    random.mockReturnValue(0.5)
    for (const attempt of [1, 2, 5, 99]) {
      expect(recoveryDelayMs(attempt, { reason: 'control-error' })).toBe(7_500)
    }
  })
})

describe('AdaptiveTransport default socket factory', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('constructs sockets via globalThis.WebSocket by default', async () => {
    const GlobalWebSocket = vi.fn(function Fake(this: { url: string }, url: string) {
      this.url = url
      return {
        url,
        readyState: 0,
        binaryType: '',
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send: vi.fn(),
        close: vi.fn(),
      }
    })
    vi.stubGlobal('WebSocket', Object.assign(GlobalWebSocket, { OPEN: 1, CONNECTING: 0, CLOSING: 2, CLOSED: 3 }))
    const transport = new AdaptiveTransport('wss://remote.example/ws/v1/connect', {
      role: 'client',
      deviceId: 'client-1',
      accessToken: 'token',
      targetDeviceId: 'host-1',
      forceRelay: true,
    })
    const connecting = transport.connect()
    expect(GlobalWebSocket).toHaveBeenCalledWith('wss://remote.example/ws/v1/connect')
    await transport.close()
    await expect(connecting).rejects.toThrow()
  })
})

it('lets the Host close shared RTC after control shutdown and bounds cleanup if it never responds', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket', { OPEN: 1 })
  try {
    for (const peerCloses of [true, false]) {
      const transport = new AdaptiveTransport('wss://remote.example/ws/v1/connect', {
        role: 'client', deviceId: 'client', targetDeviceId: 'host', accessToken: 'token', grantId: 'grant',
      })
      const socket = { readyState: 1, close: vi.fn() }
      let notify = () => {}
      const rtc = {
        close: vi.fn(),
        onClose(handler: () => void) { notify = handler },
      }
      Object.assign(transport, { socket, rtc, connectedAt: 1, dataMode: 'webrtc' })
      await transport.close()
      expect(socket.close).toHaveBeenCalledWith(1000)
      expect(rtc.close).not.toHaveBeenCalled()
      if (peerCloses) notify()
      expect(vi.getTimerCount()).toBe(peerCloses ? 0 : 1)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(rtc.close).toHaveBeenCalledTimes(peerCloses ? 0 : 1)
    }
  } finally {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
