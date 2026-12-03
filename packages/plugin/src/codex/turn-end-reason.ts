import type { JsonRecord } from './virtual-values.js'
import { projectSessionUpstreamFailure } from '../session-upstream-failure.js'
import { string } from './virtual-values.js'

/**
 * Map an upstream CodeX turn into the virtual Harness `turn/end` reason.
 * Preserve provider failure text and `codex_error_info` so Remote clients can
 * show usage limits / rate limits instead of a generic "CodeX turn failed."
 */
export function turnEndReason(turn: JsonRecord): JsonRecord {
  if (turn.status === 'failed' || turn.error !== undefined && turn.error !== null) {
    return { kind: 'error', error: projectTurnError(turn.error) }
  }
  if (turn.status === 'interrupted' || turn.status === 'cancelled' || turn.status === 'canceled' || turn.status === 'aborted') {
    return { kind: 'interrupted' }
  }
  return { kind: 'completed' }
}

export function projectTurnError(error: unknown): JsonRecord {
  const value = projectSessionUpstreamFailure(error) ?? {}
  const message = string(value.message)?.trim() || string(value.rawText)?.trim()
  const codexInfo = string(value.codex_error_info)?.trim() || string(value.codexErrorInfo)?.trim()
  const rawCode = typeof value.code === 'number' && Number.isFinite(value.code)
    ? value.code
    : string(value.code)?.trim() || undefined
  const code = codexInfo !== undefined && codexInfo !== ''
    ? codexInfo
    : rawCode !== undefined
      ? rawCode
      : 'codex-turn-failed'
  return {
    ...value,
    message: message || 'CodeX turn failed.',
    code,
  }
}
