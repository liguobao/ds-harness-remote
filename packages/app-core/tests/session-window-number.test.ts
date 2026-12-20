import { describe, expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import type { RemoteSession } from '../src/types'
import { compareSessionsByWindowNumber } from '../src/lib/session-window-number'

function makeSession(sessionId: string, title?: string): RemoteSession {
  return { sessionId, title, updatedAt: 1000, running: false, blank: false, backend: 'harness' }
}

function ids(sessions: readonly RemoteSession[]): string[] {
  return sessions.map(session => session.sessionId)
}

describe('session window number ordering', () => {
  it('sorts numeric window numbers and leaves unnumbered sessions in their existing order', async () => {
    const invalid = [
      makeSession('date', '2026.12.20 notes'),
      makeSession('dotted', '1.2.3 invalid'),
      makeSession('glued', '1.2abc1 invalid'),
      makeSession('inside', 'note 1.2'),
      makeSession('missing-title'),
      makeSession('plain', 'Other B'),
    ]
    const sessions = [
      invalid[0]!,
      makeSession('two-ten', '2.10 later minor'),
      makeSession('one-two', '1.2 two'),
      makeSession('one-ten', '1.10 ten'),
      makeSession('three-b', '1.3b beta'),
      makeSession('three-a', '1.3A alpha'),
      makeSession('three', '1.3 base'),
      makeSession('one-two-abc', '1.2abc suffix abc'),
      makeSession('leading-zero-suffix', '001.02B｜说明'),
      invalid[1]!,
      invalid[2]!,
      invalid[3]!,
      invalid[4]!,
      makeSession('two-one', '2.1 after one-ten'),
      invalid[5]!,
      makeSession('one-two-two', '1.2 second unsuffixed'),
      makeSession('leading-space', '  0.1 starts with a space'),
      makeSession('zero-two', '0.2 second'),
    ]

    await runScenarios([
      {
        name: 'numeric major/minor, suffix, whitespace, and boundary rules',
        run: () => {
          expect(ids([...sessions].sort(compareSessionsByWindowNumber))).toEqual([
            'leading-space',
            'zero-two',
            'one-two',
            'one-two-two',
            'one-two-abc',
            'leading-zero-suffix',
            'three',
            'three-a',
            'three-b',
            'one-ten',
            'two-one',
            'two-ten',
            'date',
            'dotted',
            'glued',
            'inside',
            'missing-title',
            'plain',
          ])
        },
      },
      {
        name: 'equal keys keep the input order',
        run: () => {
          const equal = [makeSession('first', '4.2 first'), makeSession('second', '4.2 second')]
          expect(ids([...equal].sort(compareSessionsByWindowNumber))).toEqual(['first', 'second'])
        },
      },
    ])
  })
})
