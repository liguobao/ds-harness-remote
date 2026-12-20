import { describe, expect, it } from 'vitest'
import type { WorkspaceGitTurnSummary } from '@ds-harness-remote/protocol'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { matchTurnSummaryForSection } from '../src/lib/turn-diff-matching'

function makeTurn(overrides: Partial<WorkspaceGitTurnSummary> & Pick<WorkspaceGitTurnSummary, 'turnId' | 'turnIndex' | 'endedAt'>): WorkspaceGitTurnSummary {
  return {
    startedAt: Math.max(0, overrides.endedAt - 1_000),
    outcome: 'completed',
    files: [
      {
        path: 'src/index.ts',
        status: 'modified',
        staged: false,
        unstaged: true,
        additions: 2,
        deletions: 1,
        isBinary: false,
      },
    ],
    totalFiles: 1,
    truncated: false,
    totalAdditions: 2,
    totalDeletions: 1,
    ...overrides,
  }
}

describe('matchTurnSummaryForSection', () => {
  it('matches Harness, CodeX, live ACP, and reloaded ACP history turns accurately', async () => {
    await runScenarios([
      {
        name: 'returns undefined when turns list is empty',
        run: () => {
          expect(matchTurnSummaryForSection([], '1', 1_700_000_000_000, 'turn-1')).toBeUndefined()
        },
      },
      {
        name: 'prioritizes exact turnEnd.turnId over sectionTurn and timestamps (live ACP)',
        run: () => {
          const turns = [
            makeTurn({ turnId: 'host-turn-1', turnIndex: 1, endedAt: 1_700_000_010_000 }),
            makeTurn({ turnId: 'host-turn-2', turnIndex: 2, endedAt: 1_700_000_020_000 }),
          ]
          // Live ACP uses synthetic sectionTurn like 'acp-live:1', while turnEnd.turnId carries the Host turnId.
          const matched = matchTurnSummaryForSection(turns, 'acp-live:1', 1_700_000_019_500, 'host-turn-1')
          expect(matched?.turnId).toBe('host-turn-1')
        },
      },
      {
        name: 'matches CodeX sections via nativeTurnId on sectionTurn or turnEnd.turnId',
        run: () => {
          const turns = [
            makeTurn({ turnId: 'wt-1', nativeTurnId: 'codex-thread-turn-a', turnIndex: 1, endedAt: 1_700_000_010_000 }),
            makeTurn({ turnId: 'wt-2', nativeTurnId: 'codex-thread-turn-b', turnIndex: 2, endedAt: 1_700_000_020_000 }),
          ]
          expect(matchTurnSummaryForSection(turns, 'codex-thread-turn-b', 0)?.turnId).toBe('wt-2')
          expect(matchTurnSummaryForSection(turns, '1', 1_700_000_010_000, 'codex-thread-turn-a')?.turnId).toBe('wt-1')
        },
      },
      {
        name: 'matches Harness numeric turns via turnId, nativeTurnId, or ordinal when timestamp is absent',
        run: () => {
          const turns = [
            makeTurn({ turnId: 'h-1', turnIndex: 1, endedAt: 1_700_000_010_000 }),
            makeTurn({ turnId: 'h-2', nativeTurnId: '2', turnIndex: 2, endedAt: 1_700_000_020_000 }),
          ]
          expect(matchTurnSummaryForSection(turns, '2', undefined)?.turnId).toBe('h-2')
          expect(matchTurnSummaryForSection(turns, '1', 0)?.turnId).toBe('h-1')
        },
      },
      {
        name: 'matches reloaded ACP history by closest endedAt within 60s and rejects distant turns',
        run: () => {
          const turns = [
            makeTurn({ turnId: 'acp-1', turnIndex: 1, endedAt: 1_700_000_010_000 }),
            makeTurn({ turnId: 'acp-2', turnIndex: 2, endedAt: 1_700_000_030_000 }),
          ]
          expect(matchTurnSummaryForSection(turns, '2', 1_700_000_031_200)?.turnId).toBe('acp-2')
          expect(matchTurnSummaryForSection(turns, '1', 1_700_000_009_000)?.turnId).toBe('acp-1')
          // Over 60s away must not falsely match even if sectionTurn ordinal happens to be '1'
          expect(matchTurnSummaryForSection(turns, '1', 1_700_000_120_000)).toBeUndefined()
        },
      },
      {
        name: 'uses sectionTurn ordinal as tie-breaker when two turns share the same endedAt within 60s',
        run: () => {
          const turns = [
            makeTurn({ turnId: 't-1', turnIndex: 1, endedAt: 1_700_000_010_000 }),
            makeTurn({ turnId: 't-2', turnIndex: 2, endedAt: 1_700_000_010_000 }),
          ]
          expect(matchTurnSummaryForSection(turns, '2', 1_700_000_010_500)?.turnId).toBe('t-2')
        },
      },
    ])
  })
})
