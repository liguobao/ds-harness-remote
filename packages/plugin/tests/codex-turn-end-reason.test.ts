import { describe, expect, it } from 'vitest'
import { projectTurnError, turnEndReason } from '../src/codex/turn-end-reason.js'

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

  it('preserves finite numeric JSON-RPC code and camelCase codexErrorInfo', () => {
    expect(projectTurnError({
      code: -32042,
      message: 'Provider HTTP 429 rate limit exceeded',
    })).toEqual({
      code: -32042,
      message: 'Provider HTTP 429 rate limit exceeded',
    })

    expect(projectTurnError({
      code: 0,
      message: 'Zero numeric code preserved',
    })).toEqual({
      code: 0,
      message: 'Zero numeric code preserved',
    })

    expect(projectTurnError({
      code: -32000,
      codexErrorInfo: 'context_window_exceeded',
      message: 'Context limit exceeded',
    })).toEqual({
      code: 'context_window_exceeded',
      codexErrorInfo: 'context_window_exceeded',
      message: 'Context limit exceeded',
    })
  })

  it('redacts host paths, credentials, stacks, and hidden prompts while preserving safe URLs', () => {
    const result = projectTurnError({
      code: 'provider_error',
      message: [
        'Request to https://api.openai.com/v1/responses?model=gpt-5&api_key=sk-proj-secret1234567890 failed.',
        'Auth: Bearer secret-token-1234567890 sk-ant-secret1234567890',
        'Files: file:///Users/alice/app.ts path:/var/lib/dsh/state.db [/opt/service/trace.js] \\\\fileserver\\share\\secret.env',
        '<system-reminder>TOP_SECRET_PROMPT</system-reminder>',
        '    at runTurn (/Users/alice/project/src/turn.ts:42:10)',
      ].join('\n'),
      stack: 'Error: secret\n    at foo (/Users/alice/secret.ts:1:1)',
      cwd: '/Users/alice/project',
    })

    expect(result.code).toBe('provider_error')
    expect(result.stack).toBeUndefined()
    expect(result.cwd).toBeUndefined()
    const message = String(result.message)
    expect(message).toContain('https://api.openai.com/v1/responses?model=gpt-5&api_key=REDACTED')
    expect(message).not.toContain('sk-proj-secret1234567890')
    expect(message).not.toContain('secret-token-1234567890')
    expect(message).not.toContain('sk-ant-secret1234567890')
    expect(message).not.toContain('/Users/alice')
    expect(message).not.toContain('/var/lib/dsh')
    expect(message).not.toContain('/opt/service/trace.js')
    expect(message).not.toContain('\\\\fileserver\\share\\secret.env')
    expect(message).not.toContain('TOP_SECRET_PROMPT')
    expect(message).not.toContain('at runTurn')
  })
})
