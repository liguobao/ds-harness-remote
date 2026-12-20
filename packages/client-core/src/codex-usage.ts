/**
 * Shared CodeX token-usage parser for `thread/tokenUsage/updated` frames.
 * Consumed by the Host-side virtual harness (projection publishing) and by
 * mobile clients that receive the raw app-server stream directly.
 */

/** Normalized usage projections shared with the DSH Harness / ACP surfaces. */
export interface CodexUsageProjections {
  /** `{uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens}` (disjoint buckets). */
  readonly tokenUsage: Record<string, number>
  /** `{used, size, ratio}` context-window occupancy for a status display. */
  readonly contextPressure?: { used: number; size: number; ratio: number }
}

interface CodexUsageBreakdown {
  inputTokens: number
  cachedInputTokens: number
  cacheWriteInputTokens: number
  outputTokens: number
  totalTokens: number | undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function readBreakdown(value: unknown): CodexUsageBreakdown | undefined {
  if (!isRecord(value)) return undefined
  // v2 notifications use camelCase; some deployments serialize snake_case.
  // Both carry inclusive semantics: `inputTokens` is the total prompt, with
  // cache reads and writes as subsets of it.
  const input = nonNegative(value.inputTokens ?? value.input_tokens)
  const output = nonNegative(value.outputTokens ?? value.output_tokens)
  if (input === undefined || output === undefined) return undefined
  const cached = nonNegative(value.cachedInputTokens ?? value.cached_input_tokens) ?? 0
  const cacheWrite = nonNegative(value.cacheWriteInputTokens ?? value.cache_write_input_tokens) ?? 0
  const total = nonNegative(value.totalTokens ?? value.total_tokens)
  return {
    inputTokens: input,
    cachedInputTokens: cached,
    cacheWriteInputTokens: cacheWrite,
    outputTokens: output,
    totalTokens: total,
  }
}

/**
 * Parse one `thread/tokenUsage/updated` notification into the shared
 * projection shapes. Returns undefined for malformed frames; callers ignore
 * those silently — usage is advisory display data, never a fail-closed
 * surface. The window occupancy comes from the LAST turn only: the cumulative
 * total of a long session regularly exceeds the single-request window, so
 * without a `last` breakdown the context share stays hidden rather than
 * reporting a near-full window.
 */
export function parseCodexTokenUsage(params: unknown): CodexUsageProjections | undefined {
  if (!isRecord(params)) return undefined
  const raw = isRecord(params.tokenUsage) ? params.tokenUsage
    : isRecord(params.token_usage) ? params.token_usage
    : undefined
  if (raw === undefined) return undefined
  const total = readBreakdown(raw.total ?? raw.total_token_usage)
  if (total === undefined) return undefined
  const last = readBreakdown(raw.last ?? raw.last_token_usage)
  const contextWindow = nonNegative(raw.modelContextWindow ?? raw.model_context_window)

  const uncached = Math.max(0, total.inputTokens - total.cachedInputTokens - total.cacheWriteInputTokens)
  const tokenUsage: Record<string, number> = {
    uncachedInputTokens: uncached,
    outputTokens: total.outputTokens,
    cacheReadTokens: total.cachedInputTokens,
    cacheWriteTokens: total.cacheWriteInputTokens,
  }
  if (last === undefined || contextWindow === undefined) return { tokenUsage }
  // The next request's prompt carries the last input plus its own output, so
  // the last total (input + output) approximates the window occupancy; it is
  // a display reference, never billing input.
  const used = last.totalTokens ?? last.inputTokens + last.outputTokens
  const contextPressure = {
    used,
    size: contextWindow,
    ratio: contextWindow > 0 ? Math.min(1, Math.max(0, used / contextWindow)) : 0,
  }
  return { tokenUsage, contextPressure }
}
