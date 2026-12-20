import { aggregateTurnUsage, resolveUncachedInputTokens } from '../screens/chat-process'
import type { ChatItem, ChatMessage, RemoteSession } from '../types'

/**
 * Disjoint four-bucket session usage. `inputTokens` is the billed prompt total
 * (uncached input + cache reads + cache writes), matching the DSH Harness
 * `tokenUsage` projection and the aggregate of per-turn `TokenUsage` events.
 */
export interface SessionUsageSummary {
  /** Billed prompt tokens: uncached input + cache read + cache write. */
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
}

/** Normalized context-window occupancy for a status display (reference value, not billing). */
export interface SessionContextPressure {
  used: number
  size: number
  ratio: number
}

const nonNegative = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Read the Host `tokenUsage` projection: `{uncachedInputTokens, outputTokens, cacheReadTokens?, cacheWriteTokens?}`. */
export function usageFromTokenUsageProjection(value: unknown): SessionUsageSummary | undefined {
  if (!isRecord(value)) return undefined
  const uncached = nonNegative(value.uncachedInputTokens)
  const output = nonNegative(value.outputTokens)
  if (uncached === undefined || output === undefined) return undefined
  const cacheRead = nonNegative(value.cacheReadTokens)
  const cacheWrite = nonNegative(value.cacheWriteTokens)
  return {
    inputTokens: uncached + (cacheRead ?? 0) + (cacheWrite ?? 0),
    outputTokens: output,
    ...(cacheRead === undefined ? {} : { cacheReadTokens: cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWriteTokens: cacheWrite }),
  }
}

/**
 * Aggregate per-turn message usage (Harness `data.usage`, ACP normalized usage)
 * into the session summary. `usageOnly` steps are included on purpose: they are
 * silent tool-only steps retained exactly for turn-level token accounting.
 */
export function usageFromTurns(items: readonly ChatItem[]): SessionUsageSummary | undefined {
  const usage = aggregateTurnUsage(items)
  return usage === undefined ? undefined : summarizeUsage(usage)
}

function summarizeUsage(usage: NonNullable<ChatMessage['usage']>): SessionUsageSummary {
  const uncached = resolveUncachedInputTokens(usage)
  const cacheRead = usage.cacheReadTokens
  const cacheWrite = usage.cacheWriteTokens
  return {
    inputTokens: uncached + (cacheRead ?? 0) + (cacheWrite ?? 0),
    outputTokens: usage.outputTokens,
    ...(cacheRead === undefined ? {} : { cacheReadTokens: cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWriteTokens: cacheWrite }),
  }
}

/**
 * Resolve one session's usage: the Host projection wins (it stays correct
 * after compaction, where client-side turn sums under-count truncated turns),
 * message aggregation is the fallback for Hosts without the projection.
 */
export function resolveSessionUsage(session: RemoteSession | undefined, items: readonly ChatItem[]): SessionUsageSummary | undefined {
  const projected = usageFromTokenUsageProjection(session?.projections?.values?.tokenUsage)
  if (projected !== undefined) return projected
  return usageFromTurns(items)
}

/**
 * Read the `contextPressure` projection. Two wire shapes share the key:
 * ACP/CodeX `{used, size, ratio?}` and DSH Harness
 * `{pressureTokens?, projectedTokens?, contextWindow?}` (last-wins reference).
 */
export function contextPressureFromProjection(value: unknown): SessionContextPressure | undefined {
  if (!isRecord(value)) return undefined
  const acpUsed = nonNegative(value.used)
  const acpSize = nonNegative(value.size)
  if (acpUsed !== undefined && acpSize !== undefined) {
    return { used: acpUsed, size: acpSize, ratio: ratioOf(acpUsed, acpSize) }
  }
  const harnessSize = nonNegative(value.contextWindow)
  if (harnessSize === undefined || harnessSize === 0) return undefined
  const harnessUsed = nonNegative(value.projectedTokens) ?? nonNegative(value.pressureTokens)
  if (harnessUsed === undefined) return undefined
  return { used: harnessUsed, size: harnessSize, ratio: ratioOf(harnessUsed, harnessSize) }
}

/** Cache-read share of the billed prompt; absent when the backend reports no cache split. */
export function cacheHitRate(usage: SessionUsageSummary): number | undefined {
  if (usage.cacheReadTokens === undefined || usage.inputTokens <= 0) return undefined
  return Math.min(1, usage.cacheReadTokens / usage.inputTokens)
}

function ratioOf(used: number, size: number): number {
  return size > 0 ? Math.min(1, Math.max(0, used / size)) : 0
}
