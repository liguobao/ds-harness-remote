import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { RelayUpgrade } from '../src/services/relay-upgrade'

describe('mobile automatic Relay upgrades', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('backs off to 15 minutes, ignores duplicate health ticks and respects the new route cooldown', async () => {
    const promote = vi.fn(async () => false)
    const policy = new RelayUpgrade({ currentMode: 'Relay', promote }, { preferLan: false }, () => true, true)
    await policy.check()
    for (const delay of [30_000, 120_000, 300_000, 900_000, 900_000]) {
      const attempts = promote.mock.calls.length
      vi.advanceTimersByTime(delay - 1)
      await policy.check({ preferLan: false })
      expect(promote).toHaveBeenCalledTimes(attempts)
      vi.advanceTimersByTime(1)
      await policy.check()
      expect(promote).toHaveBeenCalledTimes(attempts + 1)
    }
    promote.mockClear()
    await policy.check({ preferLan: true, cooldownUntil: Date.now() + 60_000 })
    vi.advanceTimersByTime(59_999)
    await policy.check()
    expect(promote).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    await policy.check()
    expect(promote.mock.calls).toEqual([[{ preferLan: true }], [{ preferLan: false }]])
    vi.advanceTimersByTime(30_000)
    await policy.check()
    expect(promote).toHaveBeenCalledTimes(4)
  })

  it('serializes probes and suppresses stale full ICE attempts', async () => {
    await runScenarios(['background', 'route change', 'LAN success', 'LAN failure'].map(outcome => ({
      name: outcome,
      run: async () => {
        let finish!: (ok: boolean) => void
        let active = true
        const promote = vi.fn(async () => false).mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve }))
        const policy = new RelayUpgrade({ currentMode: 'Relay', promote }, { preferLan: true }, () => active, true)
        const initial = policy.check()
        expect(policy.check()).toBe(initial)
        if (outcome === 'background') active = false
        if (outcome === 'route change') expect(policy.check({ preferLan: false })).toBe(initial)
        finish(outcome === 'LAN success')
        await initial
        const fullIce = outcome === 'LAN failure' || outcome === 'route change'
        expect(promote).toHaveBeenCalledTimes(fullIce ? 2 : 1)
        if (fullIce) expect(promote).toHaveBeenLastCalledWith({ preferLan: false })
      },
    })))
  })

  it('coalesces handoffs and checks the latest Wi-Fi route after an in-flight promotion', async () => {
    await runScenarios((['TURN', 'P2P', 'LAN'] as const).map(mode => ({
      name: mode,
      run: async () => {
        let finish!: () => void
        const promote = vi.fn(async (_options?: { preferLan?: boolean }) => true)
          .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(true) }))
        const upgrader: { currentMode: 'Relay' | typeof mode; promote: typeof promote } = { currentMode: 'Relay', promote }
        const policy = new RelayUpgrade(upgrader, { preferLan: false }, () => true, true)
        const first = policy.check()
        for (const preferLan of [true, false, true]) expect(policy.check({ preferLan })).toBe(first)
        expect(promote).toHaveBeenCalledOnce()
        upgrader.currentMode = mode
        finish()
        await first
        const expected = mode === 'LAN' ? [false] : [false, true]
        expect(promote.mock.calls.map(([options]) => options?.preferLan)).toEqual(expected)
        await policy.check()
        expect(promote).toHaveBeenCalledTimes(expected.length)
      },
    })))
  })

  it('skips cellular P2P probes and preserves a pending LAN check across background and cooldown', async () => {
    let active = true
    const promote = vi.fn(async () => true)
    const policy = new RelayUpgrade({ currentMode: 'P2P', promote }, { preferLan: false }, () => active, true)
    await policy.check({ preferLan: false })
    await policy.check({ preferLan: true, cooldownUntil: Date.now() + 30_000 })
    expect(promote).not.toHaveBeenCalled()
    active = false
    vi.advanceTimersByTime(30_000)
    await policy.check()
    expect(promote).not.toHaveBeenCalled()
    active = true
    await policy.check()
    await policy.check()
    expect(promote).toHaveBeenCalledOnce()
    expect(promote).toHaveBeenCalledWith({ preferLan: true })
  })
})
