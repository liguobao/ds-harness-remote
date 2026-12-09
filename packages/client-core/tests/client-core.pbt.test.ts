import { describe, expect, it, vi } from 'vitest'
import { assertProperty, arb } from '../../../scripts/pbt.mjs'
import {
  HarnessAlphaClient,
  REMOTE_COMPACTION_CAPABILITY,
  canReplayOversizedResponse,
  parseCodexTokenUsage,
  remoteWorkspaceTypeAvailable,
  type RemoteClientCore,
  type RemoteCompactionRecord,
} from '../src/index.js'

describe('client-core property-based tests (PBT-CC-01..02)', () => {
  it('PBT-CC-01: resumeCompactions never re-submits without operationId and canReplayOversizedResponse blocks all mutations', async () => {
    const mutationEndpoints = [
      'session/prompt',
      'session/create',
      'session/delete',
      'workspace/create',
      'terminal/write',
      'commands/execute',
      '$events/result',
      'settings/update',
    ] as const

    await assertProperty({
      id: 'PBT-CC-01',
      arbitrary: arb.record({
        sessionId: arb.asciiIdentifier({ minLength: 1, maxLength: 12 }),
        requestId: arb.asciiIdentifier({ minLength: 4, maxLength: 16 }),
        mutationEndpoint: arb.constantFrom(...mutationEndpoints),
      }),
      runs: 50,
      predicate: async ({ sessionId, requestId, mutationEndpoint }) => {
        // 1. Mutation endpoints are never replayable on oversized-response retry
        expect(canReplayOversizedResponse(mutationEndpoint)).toBe(false)

        // 2. resumeCompactions with missing operationId MUST NOT call compaction.submit
        let submitCalls = 0
        const core = {
          rpc: vi.fn(async (method: string) => {
            if (method === 'harness.remote.compaction.submit') {
              submitCalls += 1
              return { operationId: 'unexpected-op', state: 'accepted' }
            }
            return { operationId: 'op-1', sessionId, state: 'succeeded' }
          }),
        } as unknown as RemoteClientCore
        const records = new Map<string, RemoteCompactionRecord>([[
          `host-pbt:${sessionId}`,
          { sessionId, requestId, state: 'accepted', updatedAt: Date.now() },
        ]])
        const store = {
          load: async (scope: string, sid: string) => records.get(`${scope}:${sid}`),
          list: async (scope: string) => [...records.entries()].filter(([k]) => k.startsWith(`${scope}:`)).map(([, v]) => v),
          save: async (scope: string, r: RemoteCompactionRecord) => { records.set(`${scope}:${r.sessionId}`, r) },
          remove: async (scope: string, sid: string) => { records.delete(`${scope}:${sid}`) },
        }
        const client = new HarnessAlphaClient(core, { capabilities: [REMOTE_COMPACTION_CAPABILITY] }, undefined, {
          store,
          scope: 'host-pbt',
        })
        const resumed = await client.resumeCompactions()
        expect(submitCalls).toBe(0)
        expect(resumed).toHaveLength(1)
        expect(resumed[0]!.outcome.kind).toBe('unconfirmed')
      },
    })
  })

  it('PBT-CC-02: remoteWorkspaceTypeAvailable never guesses unavailable adapters and parseCodexTokenUsage stays bounded', async () => {
    await assertProperty({
      id: 'PBT-CC-02',
      arbitrary: arb.record({
        inputTokens: arb.integer(0, 500_000),
        outputTokens: arb.integer(0, 500_000),
        windowSize: arb.integer(1, 1_000_000),
        hasLast: arb.boolean(),
        available: arb.boolean(),
      }),
      runs: 80,
      predicate: ({ inputTokens, outputTokens, windowSize, hasLast, available }) => {
        // 1. Explicit capability + availability required (never guess)
        const capabilities = ['agent.acp.v1']
        const workspaceTypes = [{ id: 'cursor', name: 'Cursor', capability: 'agent.acp.v1', available }]
        expect(remoteWorkspaceTypeAvailable(capabilities, workspaceTypes, 'cursor', 'agent.acp.v1')).toBe(available)
        expect(remoteWorkspaceTypeAvailable(capabilities, workspaceTypes, 'unadvertised-backend', 'agent.acp.v1')).toBe(false)
        expect(remoteWorkspaceTypeAvailable([], workspaceTypes, 'cursor', 'agent.acp.v1')).toBe(false)

        // 2. parseCodexTokenUsage bounds
        const raw = {
          total: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
          ...(hasLast ? { last: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens } } : {}),
          modelContextWindow: windowSize,
        }
        const parsed = parseCodexTokenUsage(raw)
        if (parsed !== undefined) {
          if (parsed.totalTokens !== undefined) expect(parsed.totalTokens).toBeGreaterThanOrEqual(0)
          if (parsed.contextWindowTokens !== undefined) expect(parsed.contextWindowTokens).toBeGreaterThan(0)
        }
      },
    })
  })
})
