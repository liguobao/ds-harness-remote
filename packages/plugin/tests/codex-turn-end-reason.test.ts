import { describe, expect, it } from 'vitest'
import { projectTurnError, turnEndReason } from '../src/codex/turn-end-reason.js'
import { projectCodexNativeHistory } from '../src/codex/virtual-history.js'

describe('turnEndReason', () => {
  it('preserves upstream failure message and codex_error_info', () => {
    expect(turnEndReason({
      status: 'failed',
      error: {
        message: "You've hit your usage limit. Try again at 12:34 PM.",
        codex_error_info: 'usage_limit_exceeded',
      },
    })).toEqual({
      kind: 'error',
      error: {
        message: "You've hit your usage limit. Try again at 12:34 PM.",
        code: 'usage_limit_exceeded',
        codex_error_info: 'usage_limit_exceeded',
      },
    })
  })

  it('falls back to a generic failure when error details are missing', () => {
    expect(turnEndReason({ status: 'failed' })).toEqual({
      kind: 'error',
      error: { message: 'CodeX turn failed.', code: 'codex-turn-failed' },
    })
    expect(projectTurnError(null)).toEqual({
      message: 'CodeX turn failed.',
      code: 'codex-turn-failed',
    })
  })

  it('maps interrupted statuses without inventing an error payload', () => {
    expect(turnEndReason({ status: 'interrupted' })).toEqual({ kind: 'interrupted' })
    expect(turnEndReason({ status: 'completed' })).toEqual({ kind: 'completed' })
  })

  it('用历史失败事件的原生轮次 ID 对齐实时失败，并保留历史轮次编号', () => {
    const providerError = { message: 'HTTP 429', code: 'rate_limit' }
    const history = projectCodexNativeHistory({ turns: [
      { id: 'codex-failed', status: 'failed', error: providerError },
      { id: 'codex-completed', status: 'completed' },
      { id: 'codex-interrupted', status: 'interrupted' },
      { status: 'failed', error: providerError },
    ] }, 'codex:thread', 'v3')
    expect(history.entries.filter(({ event }) => event.type === 'turn/end').map(({ event }) => event.data)).toEqual([
      { turn: 1, nativeTurnId: 'codex-failed', reason: { kind: 'error', error: providerError } },
      { turn: 2, reason: { kind: 'completed' } },
      { turn: 3, reason: { kind: 'interrupted' } },
      { turn: 4, reason: { kind: 'error', error: providerError } },
    ])
  })
})
