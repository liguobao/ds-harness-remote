import { describe, expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import {
  cacheHitRate,
  contextPressureFromProjection,
  resolveSessionUsage,
  usageFromTokenUsageProjection,
  usageFromTurns,
} from '../src/lib/session-usage'
import type { ChatItem, ChatMessage, RemoteSession } from '../src/types'

function assistant(id: string, usage: ChatMessage['usage'], overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    kind: 'message',
    id,
    sessionId: 's1',
    role: 'assistant',
    text: '',
    createdAt: 1000,
    turn: '1',
    replyGroup: '1',
    ...overrides,
    ...(usage === undefined ? {} : { usage }),
  }
}

function sessionWithProjections(values: Record<string, unknown> | undefined): RemoteSession {
  return {
    sessionId: 's1',
    updatedAt: 1,
    running: false,
    blank: false,
    ...(values === undefined ? {} : { projections: { values } }),
  }
}

describe('session usage resolution', () => {
  it('maps the tokenUsage projection onto the billed four-bucket summary', async () => {
    await runScenarios([
      {
        name: 'projection with cache buckets',
        run: () => {
          const usage = usageFromTokenUsageProjection({
            uncachedInputTokens: 100, outputTokens: 40, cacheReadTokens: 60, cacheWriteTokens: 20,
          })
          expect(usage).toEqual({ inputTokens: 180, outputTokens: 40, cacheReadTokens: 60, cacheWriteTokens: 20 })
        },
      },
      {
        name: 'projection without cache buckets keeps fields absent',
        run: () => {
          const usage = usageFromTokenUsageProjection({ uncachedInputTokens: 10, outputTokens: 4 })
          expect(usage).toEqual({ inputTokens: 10, outputTokens: 4 })
          expect(cacheHitRate(usage!)).toBeUndefined()
        },
      },
      {
        name: 'invalid projections are rejected',
        run: () => {
          expect(usageFromTokenUsageProjection(undefined)).toBeUndefined()
          expect(usageFromTokenUsageProjection({ outputTokens: 4 })).toBeUndefined()
          expect(usageFromTokenUsageProjection({ uncachedInputTokens: -1, outputTokens: 4 })).toBeUndefined()
        },
      },
    ])
  })

  it('aggregates per-turn usage across disjoint Harness and inclusive ACP shapes', async () => {
    await runScenarios([
      {
        name: 'harness shape: input excludes cached tokens',
        run: () => {
          const items: ChatItem[] = [
            assistant('a1', { inputTokens: 100, outputTokens: 40, cacheReadTokens: 60 }),
            assistant('a2', { inputTokens: 50, outputTokens: 10 }, { usageOnly: true }),
          ]
          expect(usageFromTurns(items)).toEqual({ inputTokens: 210, outputTokens: 50, cacheReadTokens: 60 })
        },
      },
      {
        name: 'acp shape: input includes cached tokens (total below the additive sum)',
        run: () => {
          const items: ChatItem[] = [
            assistant('a1', { inputTokens: 160, outputTokens: 40, totalTokens: 200, cacheReadTokens: 60 }),
          ]
          expect(usageFromTurns(items)).toEqual({ inputTokens: 160, outputTokens: 40, cacheReadTokens: 60 })
        },
      },
    ])
  })

  it('prefers the host projection over client-side turn sums', () => {
    const items: ChatItem[] = [assistant('a1', { inputTokens: 10, outputTokens: 4 })]
    const projected = resolveSessionUsage(sessionWithProjections({
      tokenUsage: { uncachedInputTokens: 500, outputTokens: 90 },
    }), items)
    expect(projected).toEqual({ inputTokens: 500, outputTokens: 90 })
    expect(resolveSessionUsage(sessionWithProjections(undefined), items)).toEqual({ inputTokens: 10, outputTokens: 4 })
  })

  it('cache hit rate is the read share of the billed prompt', () => {
    expect(cacheHitRate({ inputTokens: 200, outputTokens: 10, cacheReadTokens: 60, cacheWriteTokens: 20 })).toBeCloseTo(0.3)
    expect(cacheHitRate({ inputTokens: 200, outputTokens: 10 })).toBeUndefined()
    expect(cacheHitRate({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 })).toBeUndefined()
  })

  it('normalizes both contextPressure wire shapes', async () => {
    await runScenarios([
      {
        name: 'acp/codex shape with used and size',
        run: () => {
          expect(contextPressureFromProjection({ used: 300, size: 1200, ratio: 0.25 })).toEqual({ used: 300, size: 1200, ratio: 0.25 })
        },
      },
      {
        name: 'harness shape prefers projectedTokens over pressureTokens',
        run: () => {
          expect(contextPressureFromProjection({ projectedTokens: 90, pressureTokens: 80, contextWindow: 300 }))
            .toEqual({ used: 90, size: 300, ratio: 0.3 })
          expect(contextPressureFromProjection({ pressureTokens: 80, contextWindow: 300 }))
            .toEqual({ used: 80, size: 300, ratio: 80 / 300 })
        },
      },
      {
        name: 'missing window or usage yields nothing',
        run: () => {
          expect(contextPressureFromProjection({ used: 300 })).toBeUndefined()
          expect(contextPressureFromProjection({ projectedTokens: 90, contextWindow: 0 })).toBeUndefined()
          expect(contextPressureFromProjection({ projectedTokens: 90 })).toBeUndefined()
        },
      },
    ])
  })
})
