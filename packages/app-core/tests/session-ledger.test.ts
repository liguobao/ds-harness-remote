import { expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import type { ChatMessage } from '../src/types'
import { mergeHistoryAndLive } from '../src/state/message-helpers'

it('keeps confirmed assistant outcomes when stale history has the same reply revision', async () => {
  const reply: ChatMessage = {
    kind: 'message', role: 'assistant', id: 'reply', sessionId: 's', turn: 't',
    createdAt: 1, text: 'partial', nativeRevisionSeq: 7,
  }
  const history: ChatMessage = { ...reply, turnEnd: { turnId: 't', reason: 'completed', time: 8 } }
  await runScenarios((['stopped', 'failed'] as const).map(reason => ({
    name: reason,
    run: () => {
      const live: ChatMessage = { ...reply, turnEnd: { turnId: 't', reason, time: 9 } }
      expect(mergeHistoryAndLive([history], [live])).toEqual([live])
    },
  })))
})

it('keeps a shorter authoritative retry and does not transfer outcomes across turns', async () => {
  const live: ChatMessage = {
    kind: 'message', role: 'assistant', id: 'reply', sessionId: 's', turn: 't',
    createdAt: 1, text: 'partial', nativeRevisionSeq: 7,
    turnEnd: { turnId: 't', reason: 'stopped', time: 9 },
  }
  await runScenarios([
    { name: 'new revision', turn: 't', revision: 8 },
    { name: 'different turn', turn: 'other', revision: 7 },
  ].map(({ name, turn, revision }) => ({
    name,
    run: () => {
      const history: ChatMessage = {
        ...live, turn, text: 'ok', nativeRevisionSeq: revision,
        turnEnd: { turnId: turn, reason: 'completed', time: 8 },
      }
      expect(mergeHistoryAndLive([history], [live])).toEqual([history])
    },
  })))
})
