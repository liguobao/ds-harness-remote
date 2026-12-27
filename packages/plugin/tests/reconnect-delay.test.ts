import { afterEach, expect, it, vi } from 'vitest'
import { reconnectDelay } from '../src/reconnect-delay.js'
import { resolveConfig } from '../src/config.js'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'

afterEach(() => vi.restoreAllMocks())

it('starts below the maximum and widens bounded windows without zero-delay retries', async () => {
  await runScenarios([0, 0.5, 0.999999].map(draw => ({ name: String(draw), run() {
    vi.spyOn(Math, 'random').mockReturnValue(draw)
    const config = resolveConfig({}).reconnect
    const caps = [4_000, 8_000, 16_000, 30_000, 30_000]
    for (let attempt = 0; attempt < caps.length; attempt++) {
      expect(reconnectDelay(config, attempt)).toBe(Math.round(caps[attempt]! * (0.5 + draw * 0.5)))
    }
    expect(reconnectDelay({ ...config, initialDelayMs: 1, maxDelayMs: 1 }, 100)).toBe(1)
    expect(reconnectDelay(config, 1_000_000)).toBeLessThanOrEqual(config.maxDelayMs)
  } })))
})
