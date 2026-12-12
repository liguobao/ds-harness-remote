import { parseCodexTokenUsage, type CodexUsageProjections } from '@ds-harness-remote/client-core'
import type { JsonRecord } from './virtual-values.js'

/**
 * Latest CodeX token usage for one session, normalized into the projection
 * shapes shared with the DSH Harness (`tokenUsage`) and ACP
 * (`contextPressure`) surfaces so clients apply one parser for all backends.
 * The parser itself lives in `@ds-harness-remote/client-core` so mobile clients that
 * consume the raw app-server stream share the exact same semantics.
 */
export type CodexUsageState = CodexUsageProjections

export { parseCodexTokenUsage }

/** Spread a stored usage state into virtual-harness projection `values`. */
export function usageProjectionValues(state: CodexUsageState | undefined): JsonRecord {
  if (state === undefined) return {}
  // A snapshot is merged client-side too, so an absent window share must be
  // stated explicitly (`null`) to invalidate a value seen on an earlier attach.
  return {
    tokenUsage: state.tokenUsage,
    contextPressure: state.contextPressure ?? null,
  }
}
