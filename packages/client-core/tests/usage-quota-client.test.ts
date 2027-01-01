import { describe, expect, it, vi } from 'vitest'
import type { UsageQuotaSnapshot } from '@ds-harness-remote/protocol'
import {
  createRemoteUsageQuotaClient,
  extractShortAndWeeklyWindows,
  findQuotaSourceForBackend,
  selectPrimaryQuotaWindow,
  summarizeSubscriptionSource,
} from '../src/usage-quota-client.js'

const sampleSnapshot: UsageQuotaSnapshot = {
  fetchedAt: 1_786_000_000_000,
  sources: [
    {
      id: 'codex',
      provider: 'codex',
      backend: 'codex',
      kind: 'subscription',
      name: 'Codex',
      planLabel: 'Plus',
      status: 'ready',
      windows: [
        { id: 'primary', usedPercent: 20, windowMinutes: 300, resetsAt: 1_786_010_000_000 },
        { id: 'secondary', usedPercent: 75, windowMinutes: 10_080, resetsAt: 1_786_500_000_000 },
      ],
      fetchedAt: 1_786_000_000_000,
    },
    {
      id: 'claude',
      provider: 'claude',
      backend: 'claude',
      kind: 'subscription',
      name: 'Claude',
      planLabel: 'Max',
      status: 'ready',
      windows: [
        { id: 'five_hour', usedPercent: 30, windowMinutes: 300, resetsAt: 1_786_010_000_000 },
        { id: 'seven_day', usedPercent: 40, windowMinutes: 10_080, resetsAt: 1_786_500_000_000 },
        { id: 'seven_day_opus', label: 'Opus', modelFamily: 'opus', usedPercent: 92, windowMinutes: 10_080, resetsAt: 1_786_500_000_000 },
      ],
      fetchedAt: 1_786_000_000_000,
    },
    {
      id: 'deepseek',
      provider: 'deepseek',
      backend: 'harness',
      kind: 'balance',
      name: 'DeepSeek',
      status: 'ready',
      balances: [{ currency: 'CNY', totalBalance: '52.40', toppedUpBalance: '40.00', grantedBalance: '12.40' }],
      fetchedAt: 1_786_000_000_000,
    },
  ],
}

describe('RemoteUsageQuotaClient', () => {
  it('validates requests and responses fail-closed', async () => {
    const call = vi.fn(async () => sampleSnapshot)
    const client = createRemoteUsageQuotaClient({ call })
    const result = await client.read({ forceRefresh: true })
    expect(call).toHaveBeenCalledWith('usage.quota.read', { forceRefresh: true }, undefined)
    expect(result.sources).toHaveLength(3)

    const badClient = createRemoteUsageQuotaClient({
      call: async () => ({ fetchedAt: 1, sources: [{ id: 'codex', provider: 'codex', kind: 'subscription', name: 'Codex', status: 'ready', email: 'leak@example.com' }] }),
    })
    await expect(badClient.read()).rejects.toThrow('Invalid usage quota snapshot response.')
  })

  it('selects binding windows, scoped model families, and backend sources', () => {
    const now = 1_786_000_000_000
    const codex = findQuotaSourceForBackend(sampleSnapshot, 'codex')
    const claude = findQuotaSourceForBackend(sampleSnapshot, 'claude')
    const deepseek = findQuotaSourceForBackend(sampleSnapshot, 'harness')
    expect(codex?.id).toBe('codex')
    expect(claude?.id).toBe('claude')
    expect(deepseek?.id).toBe('deepseek')

    // Codex secondary (75% used) is tighter than primary (20% used).
    const codexSummary = summarizeSubscriptionSource(codex, undefined, now)
    expect(codexSummary?.bindingWindow.id).toBe('secondary')
    expect(codexSummary?.remainingPercent).toBe(25)
    expect(codexSummary?.level).toBe('warn')

    // Claude Opus model picks the tighter 92% used scoped Opus window.
    const opusWindow = selectPrimaryQuotaWindow(claude, 'claude-opus-4-6', now)
    expect(opusWindow?.id).toBe('seven_day_opus')
    // Non-opus model ignores Opus-only window and picks seven_day (40%).
    const sonnetWindow = selectPrimaryQuotaWindow(claude, 'claude-sonnet-4-6', now)
    expect(sonnetWindow?.id).toBe('seven_day')

    const pair = extractShortAndWeeklyWindows(codex)
    expect(pair.short?.id).toBe('primary')
    expect(pair.weekly?.id).toBe('secondary')
  })
})
