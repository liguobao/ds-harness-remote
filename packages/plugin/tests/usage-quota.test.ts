import { createRpcRequest, USAGE_QUOTA_CAPABILITY } from '@ds-harness-remote/protocol'
import { describe, expect, it, vi } from 'vitest'
import { RpcRouter } from '../src/rpc-router.js'
import {
  UsageQuotaHost,
  parseClaudeCliUsageLine,
  parseClaudePlanUsageSource,
  parseCodexRateLimitsSource,
  parseDeepSeekBalanceSource,
} from '../src/usage-quota.js'

describe('UsageQuotaHost parsers', () => {
  it('normalizes Codex rate limits, secondary buckets, credits, and strips PII', () => {
    const fetchedAt = 1_786_000_000_000
    const source = parseCodexRateLimitsSource({
      rateLimits: {
        limitId: 'codex',
        limitName: 'Codex',
        primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_786_010_800 },
        secondary: { usedPercent: 42.5, windowDurationMins: 10_080, resetsAt: 1_786_500_000 },
        credits: { hasCredits: true, unlimited: false, balance: '18.50' },
        planType: 'plus',
        email: 'private@example.com',
      },
      rateLimitsByLimitId: {
        codex: {
          limitId: 'codex',
          primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_786_010_800 },
        },
        spark: {
          limitId: 'spark',
          limitName: 'Spark',
          primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1_786_010_800 },
        },
      },
    }, fetchedAt)

    expect(source).toEqual({
      id: 'codex',
      provider: 'codex',
      backend: 'codex',
      kind: 'subscription',
      name: 'Codex',
      planLabel: 'Plus',
      status: 'ready',
      windows: [
        { id: 'primary', usedPercent: 25, windowMinutes: 300, resetsAt: 1_786_010_800_000 },
        { id: 'secondary', usedPercent: 42.5, windowMinutes: 10_080, resetsAt: 1_786_500_000_000 },
        { id: 'bucket_spark', label: 'Spark', modelFamily: 'spark', usedPercent: 10, windowMinutes: 300, resetsAt: 1_786_010_800_000 },
      ],
      credits: { hasCredits: true, unlimited: false, balance: '18.50', currency: 'USD' },
      fetchedAt,
    })
    expect('email' in source).toBe(false)
  })

  it('normalizes Claude legacy and structured limits plus extra usage', () => {
    const fetchedAt = 1_786_000_000_000
    const source = parseClaudePlanUsageSource({
      subscriptionType: 'max_5x',
      rateLimits: {
        five_hour: { utilization: 60, resets_at: '2026-08-06T12:00:00Z' },
        seven_day: { utilization: 28, resets_at: '2026-08-10T00:00:00Z' },
        seven_day_sonnet: { utilization: 15, resets_at: '2026-08-10T00:00:00Z' },
        extra_usage: { is_enabled: true, used_credits: 4.5, monthly_limit: 50 },
      },
    }, fetchedAt)

    expect(source.status).toBe('ready')
    expect(source.planLabel).toBe('Max 5x')
    expect(source.windows).toHaveLength(3)
    expect(source.windows?.[0]).toMatchObject({ id: 'five_hour', usedPercent: 60, windowMinutes: 300 })
    expect(source.windows?.[2]).toMatchObject({ id: 'seven_day_sonnet', label: 'Sonnet', modelFamily: 'sonnet', usedPercent: 15 })
    expect(source.credits).toEqual({
      hasCredits: true,
      unlimited: false,
      used: 4.5,
      monthlyLimit: 50,
      currency: 'USD',
    })
  })

  it('parses Claude CLI control_response lines safely', () => {
    expect(parseClaudeCliUsageLine('not-json')).toBeNull()
    expect(parseClaudeCliUsageLine(JSON.stringify({
      type: 'control_response',
      response: { request_id: 'other', subtype: 'success', response: {} },
    }))).toBeNull()
    expect(parseClaudeCliUsageLine(JSON.stringify({
      type: 'control_response',
      response: { request_id: 'dsh-remote-usage', subtype: 'success', response: { rate_limits_available: false } },
    }))).toEqual({ usage: null })
    expect(parseClaudeCliUsageLine(JSON.stringify({
      type: 'control_response',
      response: {
        request_id: 'dsh-remote-usage',
        subtype: 'success',
        response: { rate_limits: { five_hour: { utilization: 12 } }, subscription_type: 'pro' },
      },
    }))).toEqual({
      usage: { rateLimits: { five_hour: { utilization: 12 } }, subscriptionType: 'pro' },
    })
  })

  it('merges DeepSeek recharge and bonus wallets by currency including bonus-only accounts', () => {
    const fetchedAt = 1_786_000_000_000
    const bonusOnly = parseDeepSeekBalanceSource({
      status: 'ready',
      value: [],
      bonusWallets: [{ currency: 'CNY', balance: '10.00' }],
    }, fetchedAt)
    expect(bonusOnly).toEqual({
      id: 'deepseek',
      provider: 'deepseek',
      backend: 'harness',
      kind: 'balance',
      name: 'DeepSeek',
      status: 'ready',
      balances: [{ currency: 'CNY', totalBalance: '10.00', toppedUpBalance: '0.00', grantedBalance: '10.00' }],
      fetchedAt,
    })

    const combined = parseDeepSeekBalanceSource({
      status: 'ready',
      value: [{ currency: 'USD', balance: '2.10' }, { currency: 'CNY', balance: '40.00' }],
      bonusWallets: [{ currency: 'CNY', balance: '12.40' }],
    }, fetchedAt)
    expect(combined.balances).toEqual([
      { currency: 'CNY', totalBalance: '52.40', toppedUpBalance: '40.00', grantedBalance: '12.40' },
      { currency: 'USD', totalBalance: '2.10', toppedUpBalance: '2.10', grantedBalance: '0.00' },
    ])

    expect(parseDeepSeekBalanceSource(null, fetchedAt).status).toBe('unconfigured')
    expect(parseDeepSeekBalanceSource({ status: 'failed' }, fetchedAt).status).toBe('unavailable')
  })
})

describe('UsageQuotaHost caching, cooldown, stale fallback & RPC router', () => {
  it('caches within TTL, deduplicates concurrent reads, enforces forceRefresh cooldown, and preserves lastGood as stale on failure', async () => {
    let now = 1_786_000_000_000
    let codexCalls = 0
    let failCodex = false
    let deepseekCalls = 0

    const host = new UsageQuotaHost({
      now: () => now,
      cacheTtlMs: 60_000,
      forceRefreshCooldownMs: 15_000,
      isCodexEnabled: () => true,
      readCodexRateLimits: async () => {
        codexCalls += 1
        if (failCodex) throw new Error('network timeout')
        return {
          rateLimits: {
            primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: Math.floor((now + 3_600_000) / 1000) },
            planType: 'pro',
          },
        }
      },
      readDeepSeekBalance: async () => {
        deepseekCalls += 1
        return {
          status: 'ready',
          value: [{ currency: 'CNY', balance: '25.00' }],
          bonusWallets: [],
        }
      },
    })

    // Concurrent reads share one upstream call per source.
    const [first, second] = await Promise.all([host.read({}), host.read({})])
    expect(codexCalls).toBe(1)
    expect(deepseekCalls).toBe(1)
    expect(first.sources).toHaveLength(2)
    expect(second.sources).toHaveLength(2)

    // Within TTL without forceRefresh -> cached.
    now += 10_000
    await host.read({})
    expect(codexCalls).toBe(1)

    // Within 15s cooldown even with forceRefresh -> still cached.
    await host.read({ forceRefresh: true })
    expect(codexCalls).toBe(1)

    // After cooldown with forceRefresh -> refreshes, and on failure preserves lastGood with stale: true.
    now += 10_000
    failCodex = true
    const afterFailure = await host.read({ forceRefresh: true, sources: ['codex'] })
    expect(codexCalls).toBe(2)
    expect(afterFailure.sources).toHaveLength(1)
    expect(afterFailure.sources[0]).toMatchObject({
      id: 'codex',
      status: 'ready',
      stale: true,
      planLabel: 'Pro',
    })
    expect(afterFailure.sources[0]?.windows?.[0]?.usedPercent).toBe(20)
  })

  it('advertises usage.quota.v1 in harness.transport.describe and routes usage.quota.read', async () => {
    const readDeepSeekBalance = vi.fn(async () => ({
      status: 'ready',
      value: [{ currency: 'CNY', balance: '8.50' }],
      bonusWallets: [{ currency: 'CNY', balance: '1.00' }],
    }))
    const usageQuota = new UsageQuotaHost({
      now: () => 1_786_000_000_000,
      isCodexEnabled: () => false,
      isClaudeEnabled: () => false,
      readDeepSeekBalance,
    })
    const router = new RpcRouter({
      capabilities: () => ['harness.remote.v3'],
      usageQuota,
    })

    const describeRes = await router.handle(createRpcRequest('harness.transport.describe', {}))
    expect(describeRes.type).toBe('rpc.response')
    const capabilities = ((describeRes.payload as { result: { capabilities: string[] } }).result).capabilities
    expect(capabilities).toContain(USAGE_QUOTA_CAPABILITY)

    const quotaRes = await router.handle(createRpcRequest('usage.quota.read', {}))
    expect(quotaRes.type).toBe('rpc.response')
    const result = (quotaRes.payload as { result: { sources: Array<{ id: string; balances?: Array<{ totalBalance: string }> }> } }).result
    expect(result.sources).toHaveLength(1)
    expect(result.sources[0]?.id).toBe('deepseek')
    expect(result.sources[0]?.balances?.[0]?.totalBalance).toBe('9.50')
  })
})
