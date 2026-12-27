import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { ForegroundConnectionRecovery } from '../src/services/connection-recovery'
import { connectionLogEntries } from '../src/services/connection-log'

type RecoveryState = ReturnType<ConstructorParameters<typeof ForegroundConnectionRecovery>[0]>

let state: RecoveryState
let recovery: ForegroundConnectionRecovery
let reconnect: ReturnType<typeof vi.fn<(options: { forceRelay?: boolean }) => Promise<boolean>>>
let exhausted: ReturnType<typeof vi.fn>

function prepare() {
  vi.clearAllTimers()
  vi.useFakeTimers()
  state = {
    connection: { phase: 'connected', stats: { mode: 'P2P' } },
    selectedDevice: { deviceId: 'host-1' }, reauthRequired: false, transportPreference: 'auto',
  }
  reconnect = vi.fn(async () => false)
  exhausted = vi.fn()
  recovery = new ForegroundConnectionRecovery(() => state, reconnect, exhausted)
  recovery.setActive(true)
}

function offline() {
  state = { ...state, connection: { phase: 'offline', stats: { mode: 'Disconnected' } } }
  recovery.update()
}

beforeEach(() => {
  prepare()
  vi.spyOn(Math, 'random').mockReturnValue(0.5)
})
afterEach(() => { recovery.setActive(false); vi.restoreAllMocks(); vi.useRealTimers() })

describe('foreground carrier recovery', () => {
  it('keeps simultaneous gateway failures and suspended wakeups spread across seconds', async () => {
    await runScenarios(['foreground', 'frozen'].map(mode => ({ name: mode, run: async () => {
      let seed = 5154
      vi.mocked(Math.random).mockImplementation(() => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        return seed / 2 ** 32
      })
      const buckets = new Map<number, number>()
      const start = Date.now()
      const timers = vi.spyOn(globalThis, 'setTimeout')
      const clients = Array.from({ length: 256 }, () => {
        const device: RecoveryState = { ...state, connection: { phase: 'connected', stats: { mode: 'Relay' } } }
        const client = new ForegroundConnectionRecovery(() => device, async () => {
          const second = Math.floor((Date.now() - start) / 1_000)
          buckets.set(second, (buckets.get(second) ?? 0) + 1)
          return false
        })
        client.setActive(true)
        client.setBackground(mode === 'frozen')
        device.connection = { phase: 'offline', stats: { mode: 'Disconnected' }, errorCode: 'CONNECTION_FAILED' }
        client.update()
        return client
      })
      const firstCallbacks = timers.mock.calls.map(([callback]) => callback)
      timers.mockRestore()
      // Deliver all first timers at the same instant, like a thawed JS queue.
      if (mode === 'frozen') {
        vi.clearAllTimers()
        vi.setSystemTime(start + 180_000)
        for (const callback of firstCallbacks) callback()
        expect(buckets.size).toBe(0)
      }
      await vi.advanceTimersByTimeAsync(30_000)
      expect([...buckets.values()].reduce((total, count) => total + count, 0)).toBeGreaterThanOrEqual(clients.length)
      expect(Math.max(...buckets.values())).toBeLessThan(clients.length / 3)
      for (const client of clients) client.setActive(false)
    } })), prepare)
  })

  it('does not refill the Android budget on short connections or repeated connected updates', async () => {
    recovery.setBackground(true)
    const start = Date.now()
    const dials: number[] = []
    reconnect.mockImplementation(async () => {
      dials.push(Date.now() - start)
      state.connection = { phase: 'connected', stats: { mode: 'Relay' } }
      recovery.update()
      setTimeout(() => recovery.update(), 500)
      setTimeout(offline, 1_000)
      return true
    })
    offline()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(dials).toEqual([12_500, 90_000, 200_000])
    expect(exhausted).toHaveBeenCalledOnce()
  })

  it('only refills after 30 continuous seconds, retaining the original deadline across flaps', async () => {
    await runScenarios([29_999, 30_000].map(duration => ({ name: String(duration), run: async () => {
      recovery.setBackground(true)
      offline()
      recovery.setNetworkAvailable(false)
      await vi.advanceTimersByTimeAsync(195_000)
      recovery.setNetworkAvailable(true)
      reconnect.mockImplementationOnce(async () => {
        state.connection = { phase: 'connected', stats: { mode: 'Relay' } }
        recovery.update()
        return true
      })
      await vi.advanceTimersByTimeAsync(5_500)
      await vi.advanceTimersByTimeAsync(duration)
      offline()
      await vi.advanceTimersByTimeAsync(15_000)
      expect(reconnect).toHaveBeenCalledTimes(duration === 30_000 ? 2 : 1)
      expect(exhausted).toHaveBeenCalledTimes(duration === 30_000 ? 0 : 1)
    } })), prepare)
  })

  it('spreads overdue background callbacks without using slots or extending the deadline', async () => {
    await runScenarios([180_000, 238_000, 255_000].map(wake => ({ name: String(wake), run: async () => {
      recovery.setBackground(true)
      offline()
      // Jump wall time without running timers, then deliver the overdue callback.
      vi.setSystemTime(Date.now() + wake - 12_500)
      await vi.advanceTimersByTimeAsync(12_500)
      if (wake === 180_000) {
        const logs = connectionLogEntries().slice(-2)
        expect(logs[0]).toContain('"lateMs":167500')
        expect(logs[1]).toContain('"delayMs":5500')
        expect(logs.join()).not.toContain('host-1')
      }
      expect(reconnect).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(5_499)
      expect(reconnect).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(reconnect).toHaveBeenCalledTimes(wake === 180_000 ? 1 : 0)
      await vi.advanceTimersByTimeAsync(90_000)
      expect(reconnect).toHaveBeenCalledTimes(wake === 180_000 ? 3 : 0)
      expect(exhausted).toHaveBeenCalledOnce()
    } })), prepare)
  })

  it('jitters foreground gateway loss, fast failures and network returns while keeping the ladder', async () => {
    await runScenarios([0, 0.5, 0.9999].map(draw => ({ name: String(draw), run: async () => {
      vi.mocked(Math.random).mockReturnValue(draw)
      state.connection = { phase: 'offline', stats: { mode: 'Disconnected' }, errorCode: 'CONNECTION_FAILED' }
      recovery.update()
      const first = Math.round(1_000 + 8_000 * draw)
      const second = Math.round(4_000 + 10_000 * draw)
      await vi.advanceTimersByTimeAsync(first - 1)
      expect(reconnect).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(reconnect).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(second - 1)
      expect(reconnect).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(1)
      expect(reconnect).toHaveBeenCalledTimes(2)
      recovery.setNetworkAvailable(false)
      await vi.advanceTimersByTimeAsync(60_000)
      recovery.setNetworkAvailable(true)
      const restored = Math.round(500 + 1_000 * draw)
      await vi.advanceTimersByTimeAsync(restored - 1)
      recovery.setNetworkAvailable(true)
      expect(reconnect).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1)
      expect(reconnect).toHaveBeenCalledTimes(3)
    } })), prepare)
  })

  it('keeps cold connections and explicit Host outages on their original backoff after a network return', async () => {
    await runScenarios(['cold', 'HOST_OFFLINE', 'DEVICE_OFFLINE'].map(mode => ({ name: mode, run: async () => {
      if (mode === 'cold') {
        state.connection.phase = 'disconnected'
        recovery.update()
      }
      recovery.setNetworkAvailable(false)
      state.connection = {
        phase: 'offline', stats: { mode: 'Disconnected' },
        errorCode: mode === 'cold' ? 'CONNECTION_FAILED' : mode,
      }
      recovery.update()
      recovery.setNetworkAvailable(true)
      const delay = mode === 'cold' ? 5_000 : 2_250
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(reconnect).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(reconnect).toHaveBeenCalledOnce()
      expect(reconnect).toHaveBeenLastCalledWith(mode === 'cold' ? { forceRelay: true } : {})
    } })), prepare)
  })

  it('spreads three Android attempts across maintenance and stops after the Host returns', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    try {
      await runScenarios([60, 180].map(seconds => ({ name: String(seconds), run: async () => {
        const started = Date.now()
        const times: number[] = []
        recovery.setBackground(true)
        reconnect.mockImplementation(async () => {
          const elapsed = Date.now() - started
          times.push(elapsed)
          if (elapsed >= seconds * 1_000) {
            state.connection = { phase: 'connected', stats: { mode: 'Relay' } }
            return true
          }
          state.connection.errorCode = 'HOST_OFFLINE'
          return false
        })
        offline()
        await vi.advanceTimersByTimeAsync(300_000)
        expect(times).toEqual(seconds === 60 ? [12_500, 90_000] : [12_500, 90_000, 200_000])
        expect(state.connection.phase).toBe('connected')
        expect(exhausted).not.toHaveBeenCalled()
      } })), prepare)
    } finally { random.mockRestore() }
  })

  it('accelerates a network return but reserves the last background dial across radio flaps', async () => {
    recovery.setBackground(true)
    offline()
    await vi.advanceTimersByTimeAsync(21_000)
    expect(reconnect).toHaveBeenCalledOnce()
    recovery.setNetworkAvailable(false)
    recovery.setNetworkAvailable(true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(reconnect).toHaveBeenCalledTimes(2)
    recovery.setNetworkAvailable(false)
    recovery.setNetworkAvailable(true)
    await vi.advanceTimersByTimeAsync(149_000)
    expect(reconnect).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(36_000)
    expect(reconnect).toHaveBeenCalledTimes(3)
    expect(exhausted).toHaveBeenCalledOnce()
  })

  it('waits for network without spending attempts or retaining the service indefinitely', async () => {
    await runScenarios(['return', 'deadline', 'disconnect', 'switched', 'revoked'].map(action => ({
      name: action, run: async () => {
        recovery.setBackground(true)
        offline()
        recovery.setNetworkAvailable(false)
        await vi.advanceTimersByTimeAsync(180_000)
        expect(reconnect).not.toHaveBeenCalled()
        expect(exhausted).not.toHaveBeenCalled()
        if (action === 'deadline') await vi.advanceTimersByTimeAsync(60_000)
        if (action === 'disconnect') state.connection.phase = 'disconnected'
        if (action === 'switched') state.selectedDevice = { deviceId: 'other' }
        if (action === 'revoked') state.reauthRequired = true
        reconnect.mockImplementation(async () => {
          state.connection = { phase: 'connected', stats: { mode: 'Relay' } }
          return true
        })
        recovery.setNetworkAvailable(true)
        recovery.setNetworkAvailable(true)
        await vi.advanceTimersByTimeAsync(60_000)
        expect(reconnect).toHaveBeenCalledTimes(action === 'return' ? 1 : 0)
        expect(exhausted).toHaveBeenCalledTimes(action === 'deadline' ? 1 : 0)
      },
    })), prepare)
  })

  it('releases the Android service after three background failures and rearms on foreground', async () => {
    recovery.setBackground(true)
    offline()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(reconnect).toHaveBeenCalledTimes(3)
    expect(exhausted).toHaveBeenCalledOnce()
    recovery.setBackground(true)
    recovery.update()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(reconnect).toHaveBeenCalledTimes(3)
    recovery.setBackground(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(reconnect).toHaveBeenCalledTimes(4)
    expect(reconnect.mock.calls.map(([options]) => options)).toEqual([{ forceRelay: true }, {}, {}, {}])
  })

  it('bounds retries and preserves explicit transport choices', async () => {
    await runScenarios(['auto', 'turn', 'relay'].map(preference => ({ name: preference, run: async () => {
      state.transportPreference = preference as RecoveryState['transportPreference']
      offline()
      recovery.update()
      // First retry is immediate (0ms) so a dropped P2P path heals over the
      // relay without a fixed startup delay.
      await vi.advanceTimersByTimeAsync(0)
      expect(reconnect).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(9_000)
      expect(reconnect).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(11_000)
      expect(reconnect).toHaveBeenCalledTimes(3)
      await vi.advanceTimersByTimeAsync(16_000)
      expect(reconnect).toHaveBeenCalledTimes(4)
      await vi.advanceTimersByTimeAsync(15_000 + 30_000 + 30_000 + 60_000)
      expect(reconnect).toHaveBeenCalledTimes(8)
      expect(exhausted).toHaveBeenCalledOnce()
      recovery.update()
      expect(exhausted).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(reconnect).toHaveBeenCalledTimes(8)
      expect(reconnect.mock.calls.map(([options]) => options)).toEqual(
        Array.from({ length: 8 }, (_, i) => preference === 'auto' && i === 0 ? { forceRelay: true } : {}),
      )
    } })), prepare)
  })

  it('preserves the retry deadline across live route changes and recovers from repeated short connections', async () => {
    state.connection = { phase: 'connected', stats: { mode: 'Relay' } }
    recovery.update()
    for (let i = 0; i < 10; i++) {
      offline()
      await vi.advanceTimersByTimeAsync(4_000)
      recovery.setNetworkAvailable(true, true)
      await vi.advanceTimersByTimeAsync(999)
      expect(reconnect).toHaveBeenCalledTimes(i)
      await vi.advanceTimersByTimeAsync(1)
      expect(reconnect).toHaveBeenCalledTimes(i + 1)
      state.connection = { phase: 'connected', stats: { mode: 'Relay' } }
      recovery.update()
      await vi.advanceTimersByTimeAsync(10_000)
    }
    expect(exhausted).not.toHaveBeenCalled()
  })

  it('brings a long foreground backoff forward on a new route without repeatedly postponing it', async () => {
    offline()
    await vi.advanceTimersByTimeAsync(171_000)
    expect(reconnect).toHaveBeenCalledTimes(8)
    recovery.setNetworkAvailable(true, true)
    await vi.advanceTimersByTimeAsync(4_000)
    recovery.setNetworkAvailable(true, true)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(reconnect).toHaveBeenCalledTimes(9)
  })

  it('releases a service reacquired by a failed low-frequency probe and never extends background retries', async () => {
    offline()
    await vi.advanceTimersByTimeAsync(171_000)
    expect(reconnect).toHaveBeenCalledTimes(8)
    expect(exhausted).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(reconnect).toHaveBeenCalledTimes(9)
    expect(reconnect).toHaveBeenLastCalledWith({})
    expect(exhausted).toHaveBeenCalledTimes(2)
    recovery.setBackground(true)
    await vi.advanceTimersByTimeAsync(360_000)
    expect(reconnect).toHaveBeenCalledTimes(9)
    expect(exhausted).toHaveBeenCalledTimes(2)
  })

  it('cancels stale retries on lifecycle, identity and security transitions', async () => {
    await runScenarios(['background', 'disconnect', 'switch-host', 'reauth', 'refused', 'manual-connect', 'never-connected']
      .map(action => ({ name: action, run: async () => {
        if (action === 'never-connected') {
          state.connection.phase = 'disconnected'
          recovery.update()
        }
        offline()
        if (action === 'background') recovery.setActive(false)
        if (action === 'disconnect') state.connection.phase = 'disconnected'
        if (action === 'switch-host') state.selectedDevice = { deviceId: 'host-2' }
        if (action === 'reauth') state.reauthRequired = true
        if (action === 'refused') state.connection.retryable = false
        if (action === 'manual-connect') state.connection.phase = 'connecting'
        recovery.update()
        if (action === 'never-connected') {
          // A cold dial receives two bounded retries, with a spread first slot.
          await vi.advanceTimersByTimeAsync(4_999)
          expect(reconnect).not.toHaveBeenCalled()
          await vi.advanceTimersByTimeAsync(1)
          expect(reconnect).toHaveBeenCalledTimes(1)
          expect(reconnect).toHaveBeenLastCalledWith({ forceRelay: true })
          await vi.advanceTimersByTimeAsync(1_000)
          expect(reconnect).toHaveBeenCalledTimes(2)
          await vi.advanceTimersByTimeAsync(300_000)
          expect(reconnect).toHaveBeenCalledTimes(2)
          expect(exhausted).toHaveBeenCalledOnce()
          return
        }
        await vi.advanceTimersByTimeAsync(30_000)
        expect(reconnect).not.toHaveBeenCalled()
        if (action === 'refused') expect(exhausted).toHaveBeenCalledOnce()
      } })), prepare)
  })

  it('allows only one recovery flight and rearms after a healthy connection', async () => {
    let finish!: (value: boolean) => void
    reconnect.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    offline()
    await vi.advanceTimersByTimeAsync(0)
    recovery.update()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(reconnect).toHaveBeenCalledOnce()
    state.connection = { phase: 'connected', stats: { mode: 'Relay' } }
    recovery.update()
    finish(true)
    await vi.advanceTimersByTimeAsync(30_000)
    offline()
    reconnect.mockImplementationOnce(async () => { throw new Error('unavailable') })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(reconnect).toHaveBeenLastCalledWith({})
    await vi.advanceTimersByTimeAsync(9_000)
    expect(reconnect).toHaveBeenLastCalledWith({})
    recovery.setActive(false)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(reconnect).toHaveBeenCalledTimes(3)
    // Foreground re-arms the jittered first slot even during backoff.
    recovery.setActive(true)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(reconnect).toHaveBeenCalledTimes(4)
  })

  it('skips the 0ms fast-retry and uses jittered exponential backoff when the Host or device is offline', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    try {
      for (const errorCode of ['HOST_OFFLINE', 'DEVICE_OFFLINE'] as const) {
        prepare()
        state = {
          ...state,
          connection: { phase: 'offline', stats: { mode: 'Disconnected' }, errorCode },
        }
        recovery.update()
        // 0.5 -> 0.5 + 0.25 = 0.75 * [3000, 6000, 12000, 24000, 30000, 60000, 60000, 60000]
        const expectedDelays = [2_250, 4_500, 9_000, 18_000, 22_500, 45_000, 45_000, 45_000]
        for (let i = 0; i < expectedDelays.length; i++) {
          const delay = expectedDelays[i]!
          await vi.advanceTimersByTimeAsync(delay - 1)
          expect(reconnect).toHaveBeenCalledTimes(i)
          await vi.advanceTimersByTimeAsync(1)
          expect(reconnect).toHaveBeenCalledTimes(i + 1)
        }
        expect(exhausted).toHaveBeenCalledOnce()

        // After the 8-attempt ladder exhausts, a low-frequency 60s jittered probe (0.75 * 60_000 = 45_000ms)
        // continues while the Host remains offline, even if a probe transitions to another retryable
        // error (CONNECTION_FAILED -> 120_000ms probe), and automatically recovers once the Host returns.
        reconnect.mockImplementationOnce(async () => {
          state = {
            ...state,
            connection: { phase: 'offline', stats: { mode: 'Disconnected' }, errorCode: 'CONNECTION_FAILED' },
          }
          recovery.update()
          return false
        })
        await vi.advanceTimersByTimeAsync(44_999)
        expect(reconnect).toHaveBeenCalledTimes(8)
        await vi.advanceTimersByTimeAsync(1)
        expect(reconnect).toHaveBeenCalledTimes(9)

        reconnect.mockImplementationOnce(async () => {
          state = {
            ...state,
            connection: { phase: 'connected', stats: { mode: 'Relay' } },
          }
          recovery.update()
          return true
        })
        await vi.advanceTimersByTimeAsync(119_999)
        expect(reconnect).toHaveBeenCalledTimes(9)
        await vi.advanceTimersByTimeAsync(1)
        expect(reconnect).toHaveBeenCalledTimes(10)
        expect(state.connection.phase).toBe('connected')
      }
    } finally {
      random.mockRestore()
    }
  })
})
