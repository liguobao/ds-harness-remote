import { describe, expect, it } from 'vitest'
import {
  USAGE_QUOTA_CAPABILITY,
  USAGE_QUOTA_METHODS,
  computeQuotaPace,
  quotaCycleRemainingPercent,
  quotaLevelFromRemaining,
  quotaLevelFromUsed,
  quotaRemainingPercent,
  quotaResetTimeLevel,
  quotaWillLeaveUnused,
  rpcMethods,
  sumDecimalBalances,
  usageQuotaReadParamsSchema,
  usageQuotaSnapshotSchema,
} from '../src/index.js'

describe('usage.quota.v1 protocol contract', () => {
  it('registers capability and RPC method in shared protocol list', () => {
    expect(USAGE_QUOTA_CAPABILITY).toBe('usage.quota.v1')
    expect(USAGE_QUOTA_METHODS).toEqual(['usage.quota.read'])
    expect(rpcMethods).toContain('usage.quota.read')
  })

  it('rejects sensitive or unexpected fields fail-closed', () => {
    expect(() => usageQuotaReadParamsSchema.parse({ token: 'secret' })).toThrow()
    expect(() => usageQuotaSnapshotSchema.parse({
      fetchedAt: 1_786_000_000_000,
      sources: [{
        id: 'deepseek',
        provider: 'deepseek',
        kind: 'balance',
        name: 'DeepSeek',
        status: 'ready',
        accountId: 'acc_123',
      }],
    })).toThrow()
    expect(() => usageQuotaSnapshotSchema.parse({
      fetchedAt: 1_786_000_000_000,
      sources: [{
        id: 'codex',
        provider: 'codex',
        kind: 'subscription',
        name: 'Codex',
        status: 'ready',
        windows: [{ id: 'primary', usedPercent: 10, resetsAt: -1 }],
      }],
    })).toThrow()
  })

  it('computes quota levels, cycle remaining, unused projection, and pace accurately', () => {
    expect(quotaRemainingPercent(22)).toBe(78)
    expect(quotaLevelFromRemaining(78)).toBe('normal')
    expect(quotaLevelFromRemaining(30)).toBe('warn')
    expect(quotaLevelFromRemaining(10)).toBe('crit')
    expect(quotaLevelFromUsed(20, true)).toBe('crit')

    const now = 1_786_000_000_000
    const weekMs = 7 * 24 * 60 * 60_000
    const resetsInOneDay = now + 24 * 60 * 60_000
    expect(Math.round(quotaCycleRemainingPercent({ windowMinutes: 10_080, resetsAt: resetsInOneDay }, now) ?? 0)).toBe(14)

    // 20% used with 6/7 days elapsed -> projected ~23% -> ~77% left unused
    expect(quotaWillLeaveUnused({ usedPercent: 20, windowMinutes: 10_080, resetsAt: resetsInOneDay }, now)).toBe(true)
    // Short 5h window does not trigger multi-day unused expiration
    expect(quotaWillLeaveUnused({ usedPercent: 10, windowMinutes: 300, resetsAt: now + 60 * 60_000 }, now)).toBe(false)
    // Reset time level only elevates when unusedAtReset is true
    expect(quotaResetTimeLevel(5 * 60 * 60_000, true)).toBe('crit')
    expect(quotaResetTimeLevel(12 * 60 * 60_000, true)).toBe('warn')
    expect(quotaResetTimeLevel(5 * 60 * 60_000, false)).toBe('normal')

    // Pace check: 50% elapsed of a 7d window
    const halfLeft = now + weekMs / 2
    expect(computeQuotaPace({ usedPercent: 72, windowMinutes: 10_080, resetsAt: halfLeft }, now)?.trend).toBe('fast')
    expect(computeQuotaPace({ usedPercent: 51, windowMinutes: 10_080, resetsAt: halfLeft }, now)?.trend).toBe('normal')
    expect(computeQuotaPace({ usedPercent: 25, windowMinutes: 10_080, resetsAt: halfLeft }, now)?.trend).toBe('slow')
  })

  it('sums decimal balances without floating-point precision drift', () => {
    expect(sumDecimalBalances(['0.1', '0.2'])).toBe('0.30')
    expect(sumDecimalBalances(['40.00', '12.40'])).toBe('52.40')
    expect(sumDecimalBalances(['0.0005', '0.0005'])).toBe('0.001')
    expect(sumDecimalBalances(['15'])).toBe('15.00')
    expect(sumDecimalBalances([])).toBe('0.00')
  })
})
