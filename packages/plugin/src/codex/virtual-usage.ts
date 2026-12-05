import { isRecord, type JsonRecord } from './virtual-values.js'

/**
 * Latest CodeX token usage for one session, normalized into the projection
 * shapes shared with the DSH Harness (`tokenUsage`) and ACP
 * (`contextPressure`) surfaces so clients apply one parser for all backends.
 */
export interface CodexUsageState {
  /** `{uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens}` (disjoint buckets). */
  readonly tokenUsage: JsonRecord
  /** `{used, size, ratio}` context-window occupancy for a status display. */
  readonly contextPressure?: JsonRecord
}

interface CodexUsageBreakdown {
  inputTokens: number
  cachedInputTokens: number
  cacheWriteInputTokens: number
  outputTokens: number
  totalTokens: number | undefined
}

function nonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function readBreakdown(value: unknown): CodexUsageBreakdown | undefined {
  if (!isRecord(value)) return undefined
  // v2 notifications use camelCase; the persisted rollout `token_count` event
  // uses snake_case. Both carry disjoint-cache semantics: `inputTokens` is the
  // total prompt (cache reads and writes are subsets of it).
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
 * projection shapes. The field names are accepted in both camelCase (v2 wire)
 * and snake_case (serde fallback). Returns undefined for malformed frames;
 * callers ignore those silently.
 */
export function parseCodexTokenUsage(params: unknown): CodexUsageState | undefined {
  if (!isRecord(params)) return undefined
  const raw = isRecord(params.tokenUsage) ? params.tokenUsage
    : isRecord(params.token_usage) ? params.token_usage
    : undefined
  if (raw === undefined) return undefined
  const total = readBreakdown(raw.total ?? raw.total_token_usage)
  if (total === undefined) return undefined
  // The window occupancy must come from the LAST turn only: the cumulative
  // total of a long session regularly exceeds the single-request window, so
  // without a `last` breakdown the context share stays hidden rather than
  // reporting a near-full window.
  const last = readBreakdown(raw.last ?? raw.last_token_usage)
  const contextWindow = nonNegative(raw.modelContextWindow ?? raw.model_context_window)

  const uncached = Math.max(0, total.inputTokens - total.cachedInputTokens - total.cacheWriteInputTokens)
  const tokenUsage: JsonRecord = {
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
  const contextPressure: JsonRecord = {
    used,
    size: contextWindow,
    ratio: contextWindow > 0 ? Math.min(1, Math.max(0, used / contextWindow)) : 0,
  }
  return { tokenUsage, contextPressure }
}

/** Spread a stored usage state into virtual-harness projection `values`. */
export function usageProjectionValues(state: CodexUsageState | undefined): JsonRecord {
  if (state === undefined) return {}
  return {
    tokenUsage: state.tokenUsage,
    ...(state.contextPressure === undefined ? {} : { contextPressure: state.contextPressure }),
  }
}
