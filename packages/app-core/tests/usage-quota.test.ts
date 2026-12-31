import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { UsageQuotaSnapshot } from '@ds-harness-remote/protocol'
import type { RemoteUsageQuotaClient } from '@ds-harness-remote/client-core'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { cachedUsageQuota } from '../src/services/browse-memory'
import { useUsageQuotaStore } from '../src/state/usage-quota-store'
import {
  aggregateSessionTokens,
  formatCompactTokens,
  formatCurrencyBalance,
  formatResetDuration,
  isLowBalanceWallet,
} from '../src/screens/usage-quota/format'
import type { ChatItem, RemoteSession } from '../src/types'

function sampleSnapshot(overrides: Partial<UsageQuotaSnapshot> = {}): UsageQuotaSnapshot {
  return {
    fetchedAt: 1_700_000_000_000,
    sources: [
      {
        id: 'codex',
        provider: 'codex',
        name: 'Codex',
        kind: 'subscription',
        backend: 'codex',
        status: 'ready',
        planLabel: 'Plus',
        windows: [
          { id: 'five_hour', usedPercent: 25, windowMinutes: 300, resetsAt: 1_700_010_800_000 },
          { id: 'seven_day', usedPercent: 40, windowMinutes: 10_080, resetsAt: 1_700_400_000_000 },
        ],
      },
      {
        id: 'deepseek',
        provider: 'deepseek',
        name: 'DeepSeek',
        kind: 'balance',
        backend: 'harness',
        status: 'ready',
        balances: [
          { currency: 'CNY', totalBalance: '52.40', toppedUpBalance: '40.00', grantedBalance: '12.40' },
        ],
      },
    ],
    ...overrides,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('useUsageQuotaStore', () => {
  beforeEach(() => {
    useUsageQuotaStore.getState().reset()
  })

  it('reuses a scoped snapshot for 30 minutes and lets manual refresh bypass the cache', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(2_000_000_000_000)
    try {
      const read = vi.fn(async () => sampleSnapshot())
      const client = { read } as unknown as RemoteUsageQuotaClient
      const attach = (generation: number, scope = 'server-a') =>
        useUsageQuotaStore.getState().attachConnection({ scope, hostId: 'same-id', generation, supported: true, client })
      attach(1)
      await useUsageQuotaStore.getState().refresh()
      clock.mockReturnValue(2_000_001_799_999)
      attach(2)
      expect(read).toHaveBeenCalledTimes(1)
      clock.mockReturnValue(2_000_001_800_000)
      attach(3)
      await useUsageQuotaStore.getState().refresh()
      expect(read).toHaveBeenCalledTimes(2)
      await useUsageQuotaStore.getState().refresh({ force: true })
      expect(read).toHaveBeenLastCalledWith({ forceRefresh: true }, expect.anything())
      attach(4, 'server-b')
      expect(useUsageQuotaStore.getState().snapshot).toBeUndefined()
      await useUsageQuotaStore.getState().refresh()
      expect(read).toHaveBeenCalledTimes(4)
    } finally {
      clock.mockRestore()
    }
  })

  it('isolates snapshots per host, preserves stale data on refresh error, and fences stale generations', async () => {
    await runScenarios([
      {
        name: 'loads and caches per host without cross-host bleed',
        run: async () => {
          useUsageQuotaStore.getState().reset()
          const snapA = sampleSnapshot({ fetchedAt: 1_700_000_001_000 })
          const snapB = sampleSnapshot({
            fetchedAt: 1_700_000_002_000,
            sources: [{
              id: 'deepseek',
              provider: 'deepseek',
              name: 'DeepSeek',
              kind: 'balance',
              backend: 'harness',
              status: 'ready',
              balances: [{ currency: 'USD', totalBalance: '18.00' }],
            }],
          })
          const clientA = { read: vi.fn(async () => snapA) } as unknown as RemoteUsageQuotaClient
          const clientB = { read: vi.fn(async () => snapB) } as unknown as RemoteUsageQuotaClient

          useUsageQuotaStore.getState().attachConnection({ scope: 'scope-host-a', hostId: 'host-a', generation: 1, supported: true, client: clientA })
          await vi.waitFor(() => expect(useUsageQuotaStore.getState().snapshot?.fetchedAt).toBe(snapA.fetchedAt))

          useUsageQuotaStore.getState().attachConnection({ scope: 'scope-host-b', hostId: 'host-b', generation: 2, supported: true, client: clientB })
          await vi.waitFor(() => expect(useUsageQuotaStore.getState().snapshot?.fetchedAt).toBe(snapB.fetchedAt))

          // Re-attaching host-a immediately surfaces host-a cache without another RPC
          const pendingA = deferred<UsageQuotaSnapshot>()
          const slowClientA = { read: vi.fn(() => pendingA.promise) } as unknown as RemoteUsageQuotaClient
          useUsageQuotaStore.getState().attachConnection({ scope: 'scope-host-a', hostId: 'host-a', generation: 3, supported: true, client: slowClientA })
          expect(slowClientA.read).not.toHaveBeenCalled()
          expect(useUsageQuotaStore.getState().snapshot?.fetchedAt).toBe(snapA.fetchedAt)
          expect(cachedUsageQuota('scope-host-b', 'host-b')?.fetchedAt).toBe(snapB.fetchedAt)

          useUsageQuotaStore.getState().evictHost('host-b')
          expect(cachedUsageQuota('scope-host-b', 'host-b')).toBeUndefined()
          expect(useUsageQuotaStore.getState().snapshot?.fetchedAt).toBe(snapA.fetchedAt)
        },
      },
      {
        name: 'preserves cached balance and marks stale when a manual refresh fails',
        run: async () => {
          useUsageQuotaStore.getState().reset()
          const snap = sampleSnapshot()
          const read = vi.fn<RemoteUsageQuotaClient['read']>()
            .mockResolvedValueOnce(snap)
            .mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'NETWORK_ERROR' }))
          const client = { read } as unknown as RemoteUsageQuotaClient

          useUsageQuotaStore.getState().attachConnection({ scope: 'scope-host-a', hostId: 'host-a', generation: 1, supported: true, client })
          await vi.waitFor(() => expect(useUsageQuotaStore.getState().snapshot).toEqual(snap))

          await useUsageQuotaStore.getState().refresh({ force: true })
          const state = useUsageQuotaStore.getState()
          expect(state.snapshot).toEqual(snap)
          expect(state.stale).toBe(true)
          expect(state.error).toBe('NETWORK_ERROR')
        },
      },
      {
        name: 'discards late RPC response after switching host or disconnecting',
        run: async () => {
          useUsageQuotaStore.getState().reset()
          const lateA = deferred<UsageQuotaSnapshot>()
          const clientA = { read: vi.fn(() => lateA.promise) } as unknown as RemoteUsageQuotaClient

          useUsageQuotaStore.getState().attachConnection({ scope: 'scope-host-a', hostId: 'host-a', generation: 1, supported: true, client: clientA })
          useUsageQuotaStore.getState().detachConnection(1)

          lateA.resolve(sampleSnapshot({ fetchedAt: 9_999 }))
          await Promise.resolve()
          await Promise.resolve()

          expect(useUsageQuotaStore.getState().snapshot).toBeUndefined()
          expect(cachedUsageQuota('scope-host-a', 'host-a')).toBeUndefined()
        },
      },
      {
        name: 'merges partial source refresh without dropping unaffected sources',
        run: async () => {
          useUsageQuotaStore.getState().reset()
          const initial = sampleSnapshot()
          const partial: UsageQuotaSnapshot = {
            fetchedAt: 1_700_000_099_000,
            sources: [{
              id: 'deepseek',
              provider: 'deepseek',
              name: 'DeepSeek',
              kind: 'balance',
              backend: 'harness',
              status: 'ready',
              balances: [{ currency: 'CNY', totalBalance: '48.10', toppedUpBalance: '40.00', grantedBalance: '8.10' }],
            }],
          }
          const read = vi.fn<RemoteUsageQuotaClient['read']>()
            .mockResolvedValueOnce(initial)
            .mockResolvedValueOnce(partial)
          const client = { read } as unknown as RemoteUsageQuotaClient

          useUsageQuotaStore.getState().attachConnection({ scope: 'scope-host-a', hostId: 'host-a', generation: 1, supported: true, client })
          await vi.waitFor(() => expect(useUsageQuotaStore.getState().snapshot?.sources).toHaveLength(2))

          await useUsageQuotaStore.getState().refresh({ force: true, sources: ['deepseek'] })
          const merged = useUsageQuotaStore.getState().snapshot!
          expect(merged.fetchedAt).toBe(1_700_000_099_000)
          expect(merged.sources).toHaveLength(2)
          expect(merged.sources.find(s => s.id === 'codex')?.planLabel).toBe('Plus')
          expect(merged.sources.find(s => s.id === 'deepseek')?.balances?.[0]?.totalBalance).toBe('48.10')
        },
      },
    ])
  })
})

describe('usage-quota formatting & token aggregation', () => {
  it('formats currency balances and evaluates low-balance thresholds', () => {
    expect(formatCurrencyBalance('CNY', '52.4')).toBe('¥52.40')
    expect(formatCurrencyBalance('USD', '8.50')).toBe('$8.50')
    expect(formatCurrencyBalance('EUR', '12')).toBe('€12.00')
    expect(formatCurrencyBalance('SGD', '4.2')).toBe('SGD 4.20')
    expect(isLowBalanceWallet({ currency: 'CNY', totalBalance: '9.99' })).toBe(true)
    expect(isLowBalanceWallet({ currency: 'CNY', totalBalance: '10.00' })).toBe(false)
    expect(formatCompactTokens(1_450_000)).toBe('1.4M')
    expect(formatCompactTokens(42_600)).toBe('42.6K')
  })

  it('formats reset durations in compact and full forms and detects expired windows', () => {
    const now = 1_700_000_000_000
    expect(formatResetDuration(now - 1_000, now, false)).toBeTruthy()
    expect(formatResetDuration(now + 3 * 3_600_000 + 20 * 60_000, now, true)).toContain('3')
    expect(formatResetDuration(now + 2 * 86_400_000 + 5 * 3_600_000, now, false)).toContain('2')
    expect(formatResetDuration(null, now, false)).toBeNull()
  })

  it('aggregates session tokens across backends and calculates cache hit ratio', () => {
    const sessions: RemoteSession[] = [
      {
        sessionId: 's-dsh',
        backend: 'harness',
        updatedAt: 1,
        running: false,
        blank: false,
        projections: { values: { tokenUsage: { uncachedInputTokens: 600, cacheReadTokens: 400, outputTokens: 200 } } },
      },
      {
        sessionId: 's-codex',
        backend: 'codex',
        updatedAt: 2,
        running: false,
        blank: false,
        projections: { values: { tokenUsage: { uncachedInputTokens: 300, outputTokens: 100 } } },
      },
    ]
    const messages: Record<string, ChatItem[]> = {}
    const overview = aggregateSessionTokens(sessions, messages)
    expect(overview.sessionCount).toBe(2)
    expect(overview.inputTokens).toBe(1_300)
    expect(overview.outputTokens).toBe(300)
    expect(overview.totalTokens).toBe(1_600)
    expect(overview.cacheHitPercent).toBe(31)
    expect(overview.byBackend.map(b => b.backend)).toEqual(['harness', 'codex'])
  })
})
