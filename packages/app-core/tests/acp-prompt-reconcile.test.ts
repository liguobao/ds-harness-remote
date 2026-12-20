import { describe, expect, it } from 'vitest'
import type { ChatItem, ChatMessage, ToolActivity } from '../src/types'
import { reconcileAcpCachedPrompts } from '../src/services/cursor'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'

const item = (overrides: Partial<ChatMessage> & Pick<ChatMessage, 'id' | 'role' | 'text'>): ChatMessage => ({
  kind: 'message',
  sessionId: 'cursor:s1',
  createdAt: 1,
  ...overrides,
})
const tool = (overrides: Partial<ToolActivity> & Pick<ToolActivity, 'id' | 'toolName'>): ToolActivity => ({
  kind: 'tool',
  sessionId: 'cursor:s1',
  state: 'finished',
  createdAt: 1,
  ...overrides,
})
const completed = { reason: 'completed' as const, time: 2 }

describe('reconcileAcpCachedPrompts tail retention', () => {
  it('drops an unmatched local turn once a later anchored prompt is confirmed in history', () => {
    const history: ChatItem[] = [
      item({ id: 'user-1', role: 'user', text: 'A', nativeSeq: 0 }),
      item({ id: 'answer-1', role: 'assistant', text: 'a1', turnEnd: completed }),
      item({ id: 'user-2', role: 'user', text: 'B', nativeSeq: 4 }),
      item({ id: 'answer-2', role: 'assistant', text: 'a2', turnEnd: completed }),
    ]
    const cached: ChatItem[] = [
      // Already-persisted turn: reserves its place and clears the buffer.
      item({ id: 'user-1', role: 'user', text: 'A', nativeSeq: 0 }),
      item({ id: 'answer-1', role: 'assistant', text: 'a1', turnEnd: completed }),
      // Completed local turn whose reply the snapshot no longer carries.
      item({ id: 'local:stale', role: 'user', text: 'X', requestRpcId: 'stale' }),
      item({ id: 'local:stale-reply', role: 'assistant', text: 'x-local', turnEnd: completed }),
      // Acknowledged against the persisted predecessor, still unanswered.
      item({ id: 'local:B1', role: 'user', text: 'B', acpPromptAfter: 'user-1', requestRpcId: 'B1' }),
    ]
    const { confirmedIds, retainedIds, supersededIds } = reconcileAcpCachedPrompts(history, cached)
    expect(confirmedIds.has('local:B1')).toBe(true)
    expect(confirmedIds.has('local:stale')).toBe(false)
    expect(supersededIds).toEqual(new Set(['local:stale']))
    // The confirmed successor proves the snapshot already passed X, so keeping
    // X as a tail would duplicate it on the next read.
    expect(retainedIds.has('local:stale')).toBe(false)
    expect(retainedIds.size).toBe(0)
  })

  it('matches AGY multi-segment whitespace, thought-only, tool-only, and image turns plus chained local anchors', async () => {
    await runScenarios([
      {
        name: 'multi-segment AGY reply with trimmed transcript segments and trailing prompt space',
        history: [
          item({ id: 'user-1', role: 'user', text: 'Run sync', nativeSeq: 0 }),
          item({ id: 'a-1a', role: 'assistant', text: 'Part 1', turnEnd: completed }),
          item({ id: 'a-1b', role: 'assistant', text: 'Part 2', turnEnd: completed }),
        ],
        cached: [
          item({ id: 'local:1', role: 'user', text: 'Run sync ', requestRpcId: '1' }),
          item({ id: 'c-1a', role: 'assistant', text: '\n\nPart 1\n\n', turnEnd: completed }),
          item({ id: 'c-1b', role: 'assistant', text: 'Part 2', turnEnd: completed }),
        ],
        expectedConfirmed: ['local:1'],
      },
      {
        name: 'AGY thought+tool step without text omits thinking in transcript history',
        history: [
          item({ id: 'user-1', role: 'user', text: 'Inspect', nativeSeq: 0 }),
          tool({ id: '5:run_command', toolName: 'run_command', turnEnd: completed }),
        ],
        cached: [
          item({ id: 'local:1', role: 'user', text: 'Inspect', requestRpcId: '1' }),
          item({ id: 'c-1', role: 'assistant', text: '', reasoning: 'Checked files\n\n', turnEnd: completed }),
          tool({ id: 'cursor-tool:acp-live:1:5', toolName: 'run_command', turnEnd: completed }),
        ],
        expectedConfirmed: ['local:1'],
      },
      {
        name: 'AGY tool-only turn with numeric live callId vs step:name history callId',
        history: [
          item({ id: 'user-1', role: 'user', text: 'Check', nativeSeq: 0 }),
          tool({ id: '12:read_file', toolName: 'read_file', turnEnd: completed }),
        ],
        cached: [
          item({ id: 'local:1', role: 'user', text: 'Check', requestRpcId: '1' }),
          tool({ id: 'cursor-tool:acp-live:1:12', toolName: 'read_file', turnEnd: completed }),
        ],
        expectedConfirmed: ['local:1'],
      },
      {
        name: 'image-only assistant turn and cached user image prompt without promptImages',
        history: [
          item({ id: 'user-1', role: 'user', text: 'Draw', images: [{ uri: 'data:image/png;base64,abc' }], nativeSeq: 0 }),
          item({ id: 'a-1', role: 'assistant', text: '', images: [{ uri: 'data:image/png;base64,def' }], turnEnd: completed }),
        ],
        cached: [
          item({ id: 'local:1', role: 'user', text: 'Draw', images: [{ name: 'ref.png' }], requestRpcId: '1' }),
          item({ id: 'c-1', role: 'assistant', text: '', images: [{ uri: 'data:image/png;base64,def' }], turnEnd: completed }),
        ],
        expectedConfirmed: ['local:1'],
      },
      {
        name: 'chained consecutive local prompts whose native anchor was evicted from cache',
        history: [
          item({ id: 'user-0', role: 'user', text: 'Earlier', nativeSeq: 0, nativeTime: 100 }),
          item({ id: 'answer-0', role: 'assistant', text: 'ok', turnEnd: completed }),
          item({ id: 'user-1', role: 'user', text: 'First', nativeSeq: 4 }),
          item({ id: 'answer-1', role: 'assistant', text: 'first reply', turnEnd: completed }),
          item({ id: 'user-2', role: 'user', text: 'Second', nativeSeq: 8 }),
          item({ id: 'answer-2', role: 'assistant', text: 'second reply', turnEnd: completed }),
          item({ id: 'user-3', role: 'user', text: 'Third', nativeSeq: 12 }),
          item({ id: 'answer-3', role: 'assistant', text: 'third reply', turnEnd: completed }),
        ],
        cached: [
          item({ id: 'local:1', role: 'user', text: 'First', acpPromptAfter: 'user-0', requestRpcId: '1' }),
          item({ id: 'local:2', role: 'user', text: 'Second', acpPromptAfter: 'local:1', requestRpcId: '2' }),
          item({ id: 'local:3', role: 'user', text: 'Third', acpPromptAfter: 'local:2', requestRpcId: '3' }),
        ],
        expectedConfirmed: ['local:1', 'local:2', 'local:3'],
      },
    ].map(({ name, history, cached, expectedConfirmed }) => ({
      name,
      run: () => {
        const result = reconcileAcpCachedPrompts(history, cached)
        expect([...result.confirmedIds]).toEqual(expectedConfirmed)
        expect(result.retainedIds.size).toBe(0)
      },
    })))
  })

  it('supersedes stale zombie local rows while preserving genuinely new repeated or paginated prompts', () => {
    const z1 = item({ id: 'local:z1', role: 'user', text: 'Prompt 1', createdAt: 100 })
    const z2 = item({ id: 'local:z2', role: 'user', text: 'Prompt 2', createdAt: 200 })
    const z3 = item({ id: 'local:z3', role: 'user', text: 'Prompt 3', createdAt: 300 })
    const z3Reply = item({ id: 'c-z3', role: 'assistant', text: 'stale reply', turnEnd: completed })
    const failed = item({ id: 'local:failed', role: 'user', text: 'Prompt 1', sendState: 'failed', createdAt: 400 })
    const snapshotItems = new Set<ChatItem>([z1, z2, z3, failed])

    const history: ChatItem[] = [
      item({ id: 'user-1', role: 'user', text: 'Prompt 1', nativeSeq: 0, nativeTime: 150 }),
      item({ id: 'answer-1', role: 'assistant', text: 'a1', turnEnd: completed }),
      item({ id: 'user-2', role: 'user', text: 'Prompt 2', nativeSeq: 4, nativeTime: 250 }),
      item({ id: 'answer-2', role: 'assistant', text: 'a2', turnEnd: completed }),
      item({ id: 'user-3', role: 'user', text: 'Prompt 3', nativeSeq: 8, nativeTime: 350 }),
      item({ id: 'answer-3', role: 'assistant', text: 'a3', turnEnd: completed }),
    ]
    const cached: ChatItem[] = [...history, z1, z2, z3, z3Reply, failed]
    const result = reconcileAcpCachedPrompts(history, cached, {
      snapshotItems,
      historyRunning: false,
      historyHasMore: false,
    })
    expect(result.supersededIds).toEqual(new Set(['local:z1', 'local:z2', 'local:z3']))
    expect(result.retainedIds.size).toBe(0)

    // A genuinely new repeated prompt sent after the tail without an anchor must NOT be dropped.
    const freshRepeat = item({ id: 'local:new-repeat', role: 'user', text: 'Prompt 3', createdAt: 500 })
    const freshSnapshot = new Set<ChatItem>([freshRepeat])
    const keepResult = reconcileAcpCachedPrompts(history, [...history, freshRepeat], {
      snapshotItems: freshSnapshot,
      historyRunning: false,
      historyHasMore: true,
    })
    expect(keepResult.supersededIds.size).toBe(0)

    // An incomplete turn with partial replyIds is still confirmed when anchored to a history turn.
    const partialLocal = item({ id: 'local:partial', role: 'user', text: 'Follow up', acpPromptAfter: 'user-3', createdAt: 600 })
    const partialTool = tool({ id: 'cursor-tool:acp-live:1:9', toolName: 'bash', state: 'running' })
    const partialHistory: ChatItem[] = [
      ...history,
      item({ id: 'user-4', role: 'user', text: 'Follow up', nativeSeq: 12 }),
      tool({ id: '9:bash', toolName: 'bash', state: 'running' }),
    ]
    const partialResult = reconcileAcpCachedPrompts(partialHistory, [...history, partialLocal, partialTool])
    expect(partialResult.confirmedIds).toEqual(new Set(['local:partial']))

    // Turn 0 (acpPromptAfter: null) zombie cases:
    // (a) paged off the first 60-item page (hasMore: true, history only has later turns)
    const firstTurnPagedZombie = item({ id: 'local:first-paged', role: 'user', text: 'First prompt', acpPromptAfter: null, createdAt: 50 })
    const laterHistory: ChatItem[] = [
      item({ id: 'user-2', role: 'user', text: 'Second prompt', nativeSeq: 40, nativeTime: 100_000 }),
      item({ id: 'answer-2', role: 'assistant', text: 'a2', turnEnd: completed }),
    ]
    const firstTurnPagedRes = reconcileAcpCachedPrompts(laterHistory, [...laterHistory, firstTurnPagedZombie], {
      snapshotItems: new Set<ChatItem>([firstTurnPagedZombie]),
      historyRunning: false,
      historyHasMore: true,
    })
    expect(firstTurnPagedRes.supersededIds).toEqual(new Set(['local:first-paged']))

    // (b) present at index 0 in cachedSnapshot (same session without pagination)
    const firstTurnUnpagedZombie = item({ id: 'local:first-unpaged', role: 'user', text: 'First prompt', acpPromptAfter: null, createdAt: 50 })
    const unpagedHistory: ChatItem[] = [
      item({ id: 'user-1', role: 'user', text: 'First prompt', nativeSeq: 0, nativeTime: 100 }),
      item({ id: 'answer-1', role: 'assistant', text: 'a1', turnEnd: completed }),
    ]
    const firstTurnUnpagedRes = reconcileAcpCachedPrompts(unpagedHistory, [...unpagedHistory, firstTurnUnpagedZombie], {
      snapshotItems: new Set<ChatItem>([firstTurnUnpagedZombie]),
      historyRunning: false,
      historyHasMore: false,
    })
    expect(firstTurnUnpagedRes.supersededIds).toEqual(new Set(['local:first-unpaged']))

    // (c) legacy snapshot without acpPromptAfter whose createdAt predates the paged history window
    const legacyFirstZombie = item({ id: 'local:legacy-first', role: 'user', text: 'First prompt', createdAt: 10_000 })
    const legacyPagedRes = reconcileAcpCachedPrompts(laterHistory, [...laterHistory, legacyFirstZombie], {
      snapshotItems: new Set<ChatItem>([legacyFirstZombie]),
      historyRunning: false,
      historyHasMore: true,
    })
    expect(legacyPagedRes.supersededIds).toEqual(new Set(['local:legacy-first']))
  })
})
