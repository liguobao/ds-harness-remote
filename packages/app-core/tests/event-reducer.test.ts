import { runScenarios, scenarioName } from '../../../scripts/test-scenarios.mjs'
import { describe, expect, it, vi } from 'vitest'
import type { ChatItem, ChatMessage, MuxStreamFrame, NativeSessionEvent } from '../src/types'
import { applyMuxFrame, applyMuxFrameToMessages, foldHistory, hasVisibleMessageText, sessionRunningForMuxFrame, settleTurnItems } from '../src/state/event-reducer'
import { mergeHistoryAndLive, mergeReplyReasoning } from '../src/state/message-helpers'

let syntheticSeq = 0
function sessionEvent(event: Partial<NativeSessionEvent> & { type: string; data: Record<string, unknown> }): NativeSessionEvent {
  const seq = event.seq ?? syntheticSeq
  syntheticSeq = Math.max(syntheticSeq, seq + 1)
  return {
    seq,
    time: 1786000000000,
    ...event,
  } as NativeSessionEvent
}

function frame(rpcId: string, payload: { type: string } & Record<string, unknown>): MuxStreamFrame {
  return { rpcId, payload: payload as MuxStreamFrame['payload'] }
}

describe('remote mux frame reducer', () => {
  it('keeps continued timed questions answerable across turn end and updates the same card', () => {
    const id = 'timed-question:s1:c1'
    let items = applyMuxFrame([], frame(id, { type: 'question/requested', sessionId: 's1', callId: 'c1',
      questionState: 'open', deadline: 123, questions: [{ id: 'q1', question: 'Continue?' }] }))
    items = applyMuxFrame(items, frame(id, { type: 'question/requested', sessionId: 's1', callId: 'c1',
      questionState: 'continued', questions: [{ id: 'q1', question: 'Continue?' }] }))
    items = applyMuxFrame(items, frame('', { type: 'session/event', sessionId: 's1',
      event: sessionEvent({ type: 'turn/end', data: {} }) }))
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ kind: 'question', callId: 'c1', questionState: 'continued' })
    expect(items[0]).not.toHaveProperty('deadline')
    expect((items[0] as { outcome?: string }).outcome).toBeUndefined()
    items = applyMuxFrame(items, frame('', { type: 'question/resolved', sessionId: 's1', questionRpcId: id, outcome: 'answered' }))
    expect(items[0]).toMatchObject({ outcome: 'answered' })
  })

  it('projects Harness turn lifecycle into the session running state', () => {
    const start = frame('', {
      type: 'session/event',
      sessionId: 's1',
      event: sessionEvent({ type: 'turn/start', data: {} }),
    })
    const end = frame('', {
      type: 'session/event',
      sessionId: 's1',
      event: sessionEvent({ type: 'turn/end', data: {} }),
    })

    expect(sessionRunningForMuxFrame(start)).toBe(true)
    expect(sessionRunningForMuxFrame(end)).toBe(false)
    const step = frame('', {
      type: 'session/event',
      sessionId: 's1',
      event: sessionEvent({ type: 'step/start', data: {} }),
    })
    expect(sessionRunningForMuxFrame(step)).toBeUndefined()
  })

  it('settles an older stream at turn/start without changing its reply anchor', () => {
    const original: ChatItem[] = [{ kind: 'message', id: 'old', sessionId: 's1', role: 'assistant',
      text: 'partial', streaming: true, turn: '3', createdAt: 1000, nativeSeq: 10, nativeTime: 1000 }]
    const start = sessionEvent({ type: 'turn/start', seq: 20, time: 2000, data: { turn: 4 } })
    expect(applyMuxFrame(original, frame('', { type: 'session/event', sessionId: 's1', event: start }))[0])
      .toMatchObject({ streaming: false, nativeSeq: 10, nativeTime: 1000, turn: '3' })
  })

  it('retains turn-end evidence without moving message and tool sequence anchors', async () => {
    const rows = [
      ['completed', 'completed'],
      ['aborted', 'stopped'],
      ['interrupted', 'stopped'],
      ['error', 'failed'],
      ['blocked', 'failed'],
      ['max-tokens', 'failed'],
      ['forked', 'failed'],
    ] as const
    await runScenarios(
      rows.map((row, index) => {
        const [kind, reason] = row
        return {
          name: scenarioName(
            'retains %s turn-end evidence without moving message and tool sequence anchors',
            row,
            index,
          ),
          run: () => {
            const events = [
              sessionEvent({
                type: 'assistant/message',
                seq: 10,
                time: 1000,
                data: {
                  turn: 3,
                  step: 1,
                  message: { id: 'reply', content: [{ type: 'text', text: 'Working' }] },
                },
              }),
              sessionEvent({
                type: 'tool/call',
                seq: 11,
                time: 1100,
                data: { turn: 3, name: 'bash', callId: 'call', arguments: '{"command":"true"}' },
              }),
              sessionEvent({
                type: 'assistant/message',
                seq: 12,
                time: 1200,
                data: {
                  turn: 4,
                  step: 1,
                  message: { id: 'other', content: [{ type: 'text', text: 'Another turn' }] },
                },
              }),
            ]
            const original = foldHistory(
              events.map((event) => ({ event })),
              's1',
            )
            const end = sessionEvent({
              type: 'turn/end',
              seq: 13,
              time: 1300,
              data: { turn: 3, reason: { kind } },
            })
            const live = applyMuxFrame(
              original,
              frame('', { type: 'session/event', sessionId: 's1', event: end }),
            )
            const history = foldHistory(
              [...events, end].map((event) => ({ event })),
              's1',
            )
            expect(live).toEqual(history)
            expect(live.slice(0, 2).map((item) => item.turnEnd)).toEqual([
              { reason, time: 1300 },
              { reason, time: 1300 },
            ])
            expect(live.map((item) => item.nativeSeq)).toEqual([10, 11, 12])
            expect(live.map((item) => item.nativeTime)).toEqual([1000, 1100, 1200])
            expect(live[2]).toBe(original[2])
            expect(live[1]).toMatchObject({ toolKey: 'bash', state: 'failed' })
          },
        }
      }),
    )
  })

  it('keeps each failure beside its prompt when reopening consecutive turns without output', () => {
    const events = [1, 2, 3].flatMap(turn => [
      sessionEvent({ type: 'user/message', seq: 2 * turn - 1, data: { turn,
        message: { id: `p${turn}`, source: { kind: 'user', rpcId: `r${turn}` }, content: [{ type: 'text', text: String(turn) }] } } }),
      sessionEvent({ type: 'turn/end', seq: 2 * turn, data: { turn, reason: { kind: 'error', error: { message: `e${turn}` } } } }),
    ])
    const history = foldHistory(events.map(event => ({ event })), 's1')
    const merged = mergeHistoryAndLive(history, history, 6)
    expect(merged.map(item => item.kind === 'message' && (item.role === 'user' ? item.text : item.turnEnd?.detail)))
      .toEqual(['1', 'e1', '2', 'e2', '3', 'e3'])
  })

  it('preserves failure evidence when a turn has no non-user activity', async () => {
    const prompt = sessionEvent({ type: 'user/message', seq: 1, time: 1001,
      data: { turn: 1, message: { id: 'prompt', source: { kind: 'user', rpcId: 'rpc' },
        content: [{ type: 'text', text: 'hello' }] } } })
    await runScenarios([
      { name: 'failure before any history', events: [], reason: { kind: 'error', error: { message: 'rate limited' } }, failed: true },
      { name: 'failure after the user prompt', events: [prompt], reason: { kind: 'error', error: { message: 'rate limited' } }, failed: true },
      { name: 'failure with hidden context', events: [prompt, sessionEvent({ type: 'developer/message', seq: 2,
        data: { turn: 1, message: { id: 'context', content: [{ type: 'text', text: 'context' }] } } })],
        reason: { kind: 'error', error: { message: 'rate limited' } }, failed: true },
      { name: 'completion after the user prompt', events: [prompt], reason: { kind: 'completed' }, failed: false },
      { name: 'user stop after the prompt', events: [prompt], reason: { kind: 'aborted' }, failed: false },
      { name: 'legacy end without failure evidence', events: [prompt], reason: undefined, failed: false },
    ].map(({ name, events, reason, failed }) => ({ name, run: () => {
      const end = sessionEvent({ type: 'turn/end', seq: 3, time: 1002, data: { turn: 1, reason } })
      const original = foldHistory(events.map(event => ({ event })), 's1', true)
      const live = applyMuxFrame(original, frame('', { type: 'session/event', sessionId: 's1', event: end }))
      expect(live).toEqual(foldHistory([...events, end].map(event => ({ event })), 's1', true))
      const activity = live.filter(item => item.kind !== 'message' || (item.role === 'assistant' && !item.context))
      expect(activity).toHaveLength(failed ? 1 : 0)
      if (failed) expect(activity[0]).toMatchObject({ kind: 'message', role: 'assistant', turn: '1',
        turnEnd: { reason: 'failed', time: 1002, detail: 'rate limited' } })
      // Repeated end frames must update the evidence without duplicating a row.
      expect(applyMuxFrame(live, frame('', { type: 'session/event', sessionId: 's1', event: end }))).toEqual(live)
      if (events.length > 0) expect(live[0]).toMatchObject({ id: 'prompt', nativeSeq: 1, nativeTime: 1001 })
    } })))
  })

  it('preserves assistant text and reasoning through stream finalization', async () => {
    await runScenarios([
      {
        name: 'assembles streaming assistant chunks into a finalized message',
        run: () => {
          const chunk: MuxStreamFrame = frame('', {
            type: 'session/event',
            sessionId: 's1',
            event: sessionEvent({
              type: 'assistant/chunk',
              data: { turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: 'Hello ' } },
            }),
          })
          const chunkTwo: MuxStreamFrame = frame('', {
            type: 'session/event',
            sessionId: 's1',
            event: sessionEvent({
              type: 'assistant/chunk',
              data: { turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: 'Android' } },
            }),
          })
          const finalized: MuxStreamFrame = frame('', {
            type: 'session/event',
            sessionId: 's1',
            event: sessionEvent({
              type: 'assistant/message',
              data: {
                turn: 1,
                step: 1,
                message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Hello Android' }] },
              },
            }),
          })
          let items = applyMuxFrame([], chunk)
          items = applyMuxFrame(items, chunkTwo)
          expect(items).toMatchObject([
            { kind: 'message', role: 'assistant', text: 'Hello Android', streaming: true },
          ])
          items = applyMuxFrame(items, finalized)
          expect(items).toEqual([
            expect.objectContaining({ kind: 'message', id: 'm1', role: 'assistant', text: 'Hello Android' }),
          ])
          expect(items[0]).not.toHaveProperty('streaming')
        },
      },
      {
        name: 'keeps reasoning separate while it streams and after the answer is finalized',
        run: () => {
          const events = [
            sessionEvent({
              type: 'assistant/chunk',
              data: { turn: 1, step: 1, chunk: { type: 'reasoning-delta', index: 0, text: '先检查' } },
            }),
            sessionEvent({
              type: 'assistant/chunk',
              data: { turn: 1, step: 1, chunk: { type: 'reasoning-delta', index: 0, text: '状态。' } },
            }),
            sessionEvent({
              type: 'assistant/chunk',
              data: { turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: '已完成。' } },
            }),
          ]

          let items = foldHistory(
            events.map((event) => ({ event })),
            's1',
          )
          expect(items).toEqual([
            expect.objectContaining({
              kind: 'message',
              text: '已完成。',
              reasoning: '先检查状态。',
              streaming: true,
              streamingPhase: 'text',
            }),
          ])

          items = applyMuxFrame(
            items,
            frame('', {
              type: 'session/event',
              sessionId: 's1',
              event: sessionEvent({
                type: 'assistant/message',
                data: {
                  turn: 1,
                  step: 1,
                  message: {
                    id: 'm-reasoning',
                    role: 'assistant',
                    content: [{ type: 'text', text: '已完成。' }],
                  },
                },
              }),
            }),
          )
          expect(items).toEqual([
            expect.objectContaining({
              id: 'm-reasoning',
              text: '已完成。',
              reasoning: '先检查状态。',
            }),
          ])
          expect(items[0]).not.toHaveProperty('streamingPhase')
        },
      },
      {
        name: 'keeps visible streamed text when the final assistant event has no text',
        run: () => {
          const visibleChunk = sessionEvent({
            type: 'assistant/chunk',
            data: { turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: '完成' } },
          })
          const emptyFinal = sessionEvent({
            type: 'assistant/message',
            data: {
              turn: 1,
              step: 1,
              message: { id: 'm1', role: 'assistant', content: [{ type: 'tool-call', callId: 'c1' }] },
            },
          })

          expect(foldHistory([{ event: visibleChunk }, { event: emptyFinal }], 's1')).toEqual([
            expect.objectContaining({ kind: 'message', id: 'm1', text: '完成' }),
          ])
        },
      },
    ])
  }, 15000)

  it('adds user messages and tool activities from history events', () => {
    const events = [
      sessionEvent({
        type: 'user/message',
        data: { message: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Check the repo' }], source: { kind: 'user' } } },
      }),
      sessionEvent({ type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: '{"command":"git status"}' } }),
    ]
    const items = foldHistory(events.map(event => ({ event })), 's1')
    expect(items).toMatchObject([
      { kind: 'message', id: 'u1', role: 'user', text: 'Check the repo' },
      { kind: 'tool', id: 'c1', toolName: 'bash', state: 'running' },
    ])
  })

  it('projects safe user image blocks from native history', async () => {
    await runScenarios([
      {
        name: 'keeps image-only user prompts visible in history',
        run: () => {
          const event = sessionEvent({
            type: 'user/message',
            data: {
              message: {
                id: 'u-image',
                role: 'user',
                content: [{ type: 'image', attachmentId: 'attachment-1', name: 'diagram.png' }],
                source: { kind: 'user' },
              },
            },
          })

          expect(foldHistory([{ event }], 's1')).toEqual([
            expect.objectContaining({
              kind: 'message',
              id: 'u-image',
              role: 'user',
              text: '',
              images: [{ attachmentId: 'attachment-1', sessionId: 's1', name: 'diagram.png' }],
            }),
          ])
        },
      },
      {
        name: 'retains image-only assistant and nested tool results from native history',
        run: () => {
          const image = { type: 'image', attachment: { attachmentId: 'ai-image', name: 'result.png' } }
          const assistant = sessionEvent({ type: 'assistant/message', data: { message: { id: 'ai', content: [image] } } })
          const call = sessionEvent({ type: 'tool/call', data: { callId: 'c1', name: 'read_image' } })
          const result = sessionEvent({ type: 'tool/result', data: { callId: 'c1', message: {
            content: [{ type: 'tool-result', content: [image] }],
          } } })
          const rows = foldHistory([{ event: assistant }, { event: call }, { event: result }], 's1')
          expect(rows).toHaveLength(2)
          for (const row of rows) expect(row).toMatchObject({ images: [{ attachmentId: 'ai-image', sessionId: 's1', name: 'result.png' }] })
        },
      },
      {
        name: 'renders safe data image blocks from native history',
        run: () => {
          const event = sessionEvent({
            type: 'user/message',
            data: {
              message: {
                id: 'u-data-image',
                role: 'user',
                content: [
                  { type: 'image', url: 'data:image/png;base64,aW1hZ2U=', name: 'screen.png' },
                  { type: 'image', url: 'https://example.test/not-allowed.png', name: 'external.png' },
                ],
                source: { kind: 'user' },
              },
            },
          })

          expect(foldHistory([{ event }], 's1')).toEqual([
            expect.objectContaining({
              kind: 'message',
              id: 'u-data-image',
              role: 'user',
              images: [{ uri: 'data:image/png;base64,aW1hZ2U=', name: 'screen.png' }],
            }),
          ])
        },
      },
    ])
  }, 10000)

  it('merges a tool result using message.source.callId and uses native views', () => {
    const call = sessionEvent({
      type: 'tool/call',
      data: { callId: 'c1', name: 'run_code', arguments: '{"code":"long input"}' },
    })
    const result = sessionEvent({
      type: 'tool/result',
      data: { message: { source: { callId: 'c1' } }, content: [{ type: 'text', text: 'private output' }] },
    })
    const items = foldHistory([
      { event: call, view: { for: 'call', view: { title: '运行代码', description: '检查 PowerShell 脚本' } } },
      { event: result, view: { for: 'result', view: { title: '运行代码' } } },
    ], 's1')

    expect(items).toEqual([expect.objectContaining({
      kind: 'tool', id: 'c1', toolName: '运行代码', summary: '检查 PowerShell 脚本', state: 'finished',
    })])
  })

  it('reconciles an optimistic user message through the native prompt rpcId', () => {
    const optimistic: ChatItem = {
      kind: 'message',
      id: 'local-1',
      sessionId: 's1',
      role: 'user',
      text: 'Check the repo',
      requestRpcId: 'prompt-rpc-1',
      createdAt: 1,
    }
    const echoed = frame('push-1', {
      type: 'session/event',
      sessionId: 's1',
      event: sessionEvent({
        type: 'user/message',
        data: {
          message: {
            id: 'user-message-1',
            role: 'user',
            content: [{ type: 'text', text: 'Check the repo' }],
            source: { kind: 'user', rpcId: 'prompt-rpc-1' },
          },
        },
      }),
    })
    expect(applyMuxFrame([optimistic], echoed)).toEqual([
      expect.objectContaining({ id: 'user-message-1', text: 'Check the repo' }),
    ])
  })

  it('routes aggregated mux frames to their owning session', () => {
    const s2Approval = frame('rpc-approval-s2', {
      type: 'approval/requested',
      sessionId: 's2',
      approvalId: 'approval-s2',
      toolName: 'bash',
    })
    const messages = applyMuxFrameToMessages({ s1: [] }, s2Approval)
    expect(messages.s1).toEqual([])
    expect(messages.s2).toEqual([
      expect.objectContaining({ sessionId: 's2', frameRpcId: 'rpc-approval-s2' }),
    ])
  })

  it('correlates and settles approval and question requests', async () => {
    await runScenarios([
      {
        name: 'adds and resolves approval requests with the frame rpcId',
        run: () => {
          const requested: MuxStreamFrame = frame('rpc-approval-1', {
            type: 'approval/requested',
            sessionId: 's1',
            approvalId: 'a1',
            toolName: 'bash',
            reason: 'Run npm test',
          })
          const resolved: MuxStreamFrame = frame('', {
            type: 'approval/resolved',
            sessionId: 's1',
            approvalId: 'a1',
            outcome: 'allowed-once',
          })
          let items = applyMuxFrame([], requested)
          expect(items).toMatchObject([
            {
              kind: 'approval',
              id: 'approval:a1',
              approvalId: 'a1',
              frameRpcId: 'rpc-approval-1',
              toolName: 'bash',
            },
          ])
          items = applyMuxFrame(items, resolved)
          expect(items).toMatchObject([{ kind: 'approval', outcome: 'allowed-once' }])
        },
      },
      {
        name: 'adds and resolves question requests',
        run: () => {
          const requested: MuxStreamFrame = frame('rpc-question-1', {
            type: 'question/requested',
            sessionId: 's1',
            questions: [{ id: 'q1', question: 'Continue?', options: [{ label: 'Yes' }, { label: 'No' }] }],
          })
          const resolved: MuxStreamFrame = frame('', {
            type: 'question/resolved',
            sessionId: 's1',
            questionRpcId: 'rpc-question-1',
            outcome: 'answered',
          })
          let items = applyMuxFrame([], requested)
          expect(items).toMatchObject([
            { kind: 'question', frameRpcId: 'rpc-question-1', questions: [{ id: 'q1' }] },
          ])
          items = applyMuxFrame(items, resolved)
          expect(items).toMatchObject([{ kind: 'question', outcome: 'answered' }])
        },
      },
      {
        name: 'settles approval and question requests when their owning turn ends',
        run: () => {
          const tool = sessionEvent({
            type: 'tool/call',
            seq: 10,
            data: { turn: 3, name: 'bash', callId: 'call' },
          })
          const current = foldHistory([{ event: tool }], 's1')
          const approval = frame('rpc-approval-2', {
            type: 'approval/requested',
            sessionId: 's1',
            approvalId: 'a2',
            toolName: 'bash',
          })
          const question = frame('rpc-question-2', {
            type: 'question/requested',
            sessionId: 's1',
            questions: [{ id: 'q2', question: 'Continue?' }],
          })
          const end = frame('', {
            type: 'session/event',
            sessionId: 's1',
            event: sessionEvent({
              type: 'turn/end',
              seq: 13,
              data: { turn: 3, reason: { kind: 'aborted' } },
            }),
          })
          const items = applyMuxFrame(applyMuxFrame(applyMuxFrame(current, approval), question), end)
          expect(items).toMatchObject([
            { kind: 'tool', state: 'failed' },
            { kind: 'approval', turn: '3', outcome: 'unavailable' },
            { kind: 'question', turn: '3', outcome: 'cancelled' },
          ])
        },
      },
      {
        name: 'attaches background questions and approvals arriving before turn/start or tool/call to the active turn and revives re-emitted cards',
        run: () => {
          const closedTurn = foldHistory([
            { event: sessionEvent({ type: 'assistant/message', seq: 1, data: { turn: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Done' }] } } }) },
            { event: sessionEvent({ type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } }) },
          ], 's1')
          const backgroundQuestion = frame('rpc-question-bg', {
            type: 'question/requested',
            sessionId: 's1',
            questions: [{ id: 'q-bg', question: 'Which branch?' }],
          })
          const backgroundApproval = frame('rpc-approval-bg', {
            type: 'approval/requested',
            sessionId: 's1',
            approvalId: 'app-bg',
            toolName: 'bash',
          })
          const withPending = applyMuxFrame(applyMuxFrame(closedTurn, backgroundQuestion), backgroundApproval)
          expect(withPending.find(item => item.kind === 'question')?.turn).toBeUndefined()
          expect(withPending.find(item => item.kind === 'question')?.outcome).toBeUndefined()
          expect(withPending.find(item => item.kind === 'approval')?.turn).toBeUndefined()
          expect(withPending.find(item => item.kind === 'approval')?.outcome).toBeUndefined()
          const turnStart = frame('', {
            type: 'session/event',
            sessionId: 's1',
            event: sessionEvent({ type: 'turn/start', seq: 3, data: { turn: 2 } }),
          })
          const afterStart = applyMuxFrame(withPending, turnStart)
          expect(afterStart.find(item => item.kind === 'question')).toMatchObject({
            kind: 'question',
            turn: '2',
          })
          expect(afterStart.find(item => item.kind === 'question')?.outcome).toBeUndefined()
          expect(afterStart.find(item => item.kind === 'approval')).toMatchObject({
            kind: 'approval',
            turn: '2',
          })
          expect(afterStart.find(item => item.kind === 'approval')?.outcome).toBeUndefined()
          // If settled prematurely, a re-emitted live request frame revives the card.
          const cancelled = applyMuxFrame(afterStart, frame('', {
            type: 'question/resolved',
            sessionId: 's1',
            questionRpcId: 'rpc-question-bg',
            outcome: 'cancelled',
          }))
          expect(cancelled.find(item => item.kind === 'question')?.outcome).toBe('cancelled')
          const revived = applyMuxFrame(cancelled, backgroundQuestion)
          expect(revived.find(item => item.kind === 'question')?.outcome).toBeUndefined()
        },
      },
      {
        name: 'settles unowned pending approval on turn/end when earlier turns are already closed, while preserving it if another turn is open',
        run: () => {
          const closedTurn1 = foldHistory([
            { event: sessionEvent({ type: 'assistant/message', seq: 1, data: { turn: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Done 1' }] } } }) },
            { event: sessionEvent({ type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } }) },
          ], 's1')
          const unownedApproval = frame('rpc-approval-unowned', {
            type: 'approval/requested',
            sessionId: 's1',
            approvalId: 'app-unowned',
            toolName: 'bash',
          })
          const turn2End = frame('', {
            type: 'session/event',
            sessionId: 's1',
            event: sessionEvent({ type: 'turn/end', seq: 3, data: { turn: 2, reason: { kind: 'aborted' } } }),
          })
          const settled = applyMuxFrame(applyMuxFrame(closedTurn1, unownedApproval), turn2End)
          expect(settled.find(item => item.kind === 'approval')).toMatchObject({
            approvalId: 'app-unowned',
            outcome: 'unavailable',
          })

          // Guard: if another turn is actively open, a late turn/end for an earlier turn must not clear it.
          const withOpenTurn4 = applyMuxFrame(
            applyMuxFrame(closedTurn1, unownedApproval),
            frame('', {
              type: 'session/event',
              sessionId: 's1',
              event: sessionEvent({ type: 'assistant/message', seq: 4, data: { turn: 4, message: { id: 'a4', role: 'assistant', content: [{ type: 'text', text: 'Running' }] } } }),
            }),
          )
          const lateTurn3End = frame('', {
            type: 'session/event',
            sessionId: 's1',
            event: sessionEvent({ type: 'turn/end', seq: 5, data: { turn: 3, reason: { kind: 'completed' } } }),
          })
          const preserved = applyMuxFrame(withOpenTurn4, lateTurn3End)
          expect(preserved.find(item => item.kind === 'approval')?.outcome).toBeUndefined()
        },
      },
    ])
  }, 15000)

})


describe('image attachment metadata tolerance', () => {
  it('reads image metadata from alternate attachment field names', () => {
    const event = sessionEvent({
      type: 'user/message',
      data: {
        message: {
          id: 'u-meta', role: 'user', source: { kind: 'user' },
          content: [{ type: 'image', attachment: {
            attachmentId: 'a1', mimeType: 'image/png', byteLength: 79, size: 79,
            imageWidth: 4, imageHeight: 2, fileName: 'diagram.png',
          } }],
        },
      },
    })
    expect(foldHistory([{ event }], 's1')).toEqual([
      expect.objectContaining({
        kind: 'message', id: 'u-meta', role: 'user',
        images: [{
          attachmentId: 'a1', sessionId: 's1', name: 'diagram.png',
          mediaType: 'image/png', bytes: 79, width: 4, height: 2,
        }],
      }),
    ])
  })
})

describe('assistant message recovery', () => {
  it('settles incomplete live output exactly like history without retaining the final stream', async () => {
    const step = { turn: 2, step: 1 }
    const usage = { inputTokens: 12, outputTokens: 8, reasoningTokens: 3 }
    const message = { id: 'final', role: 'assistant', content: [
      { type: 'reasoning', text: 'checked' },
      { type: 'text', text: 'complete reply' },
    ] }
    const delta = (seq: number, type: string, text: string) => sessionEvent({
      type: 'assistant/chunk', seq, data: { ...step, chunk: { type, text } },
    })
    const thought = delta(1.5, 'reasoning-delta', 'check')
    const prefix = delta(1.6, 'text-delta', 'com')
    const suffix = delta(1.8, 'text-delta', 'reply')
    const abandoned = sessionEvent({ type: 'assistant/attempt-abandoned', seq: 1.7, data: { ...step, attemptId: 'old' } })
    const stream = [
      { type: 'reasoning-chunks', index: 0, time0: 10, texts: ['check', 'ed'], dt: [1] },
      { type: 'text-chunks', index: 1, time0: 12, texts: ['com', 'plete ', 'reply'], dt: [1, 1] },
      { type: 'chunk', time: 15, chunk: { type: 'usage', usage } },
    ]
    const full = sessionEvent({ type: 'assistant/message', seq: 2, data: { ...step, message, stream } })
    const projected = { ...full, data: { ...step, message, usage } }
    const expected = foldHistory([{ event: full }], 's1')
    expect(expected).toMatchObject([{ id: 'final', nativeSeq: 2, reasoning: 'checked', text: 'complete reply', usage }])
    expect(foldHistory([{ event: projected }], 's1')).toStrictEqual(expected)
    const receive = (items: ChatItem[], event: NativeSessionEvent) =>
      applyMuxFrame(items, frame('', { type: 'session/event', sessionId: 's1', event }))
    await runScenarios([
      { name: 'no chunks', events: [] },
      { name: 'disconnected after prefix', events: [thought, prefix] },
      { name: 'joined late', events: [suffix] },
      { name: 'missing middle', events: [prefix, suffix] },
      { name: 'retry', events: [delta(1.5, 'text-delta', 'obsolete'), abandoned, suffix] },
    ].map(({ name, events }) => ({ name, run() {
      const pending = events.reduce<ChatItem[]>(receive, [])
      expect(receive(pending, full)).toStrictEqual(expected)
      expect(receive(pending, projected)).toStrictEqual(expected)
    } })))
  })
})

describe('assistant attempt abandonment', () => {
  it('clears only the matching streaming item on assistant/attempt-abandoned so retry chunks start clean', () => {
    const finalizedOtherStep = sessionEvent({
      type: 'assistant/message',
      seq: 1,
      data: { turn: 2, step: 0, message: { id: 'settled-step', role: 'assistant', content: [{ type: 'text', text: 'Kept' }] } },
    })
    const attempt1Reasoning = sessionEvent({
      type: 'assistant/chunk',
      seq: 1.5,
      data: { turn: 2, step: 1, chunk: { type: 'reasoning-delta', index: 0, text: 'stale thought' } },
    })
    const attempt1Text = sessionEvent({
      type: 'assistant/chunk',
      seq: 1.6666666666666667,
      data: { turn: 2, step: 1, chunk: { type: 'text-delta', index: 1, text: 'abandoned partial' } },
    })

    let items = foldHistory([
      { event: finalizedOtherStep },
      { event: attempt1Reasoning },
      { event: attempt1Text },
    ], 's1')
    expect(items.map(item => item.id)).toEqual(['settled-step', 'stream:2:1'])

    // Abandonment clears stream:2:1 without touching settled-step.
    items = applyMuxFrame(items, frame('', {
      type: 'session/event',
      sessionId: 's1',
      event: sessionEvent({
        type: 'assistant/attempt-abandoned',
        seq: 1.75,
        data: { turn: 2, step: 1, attemptId: 'att-1' },
      }),
    }))
    expect(items.map(item => item.id)).toEqual(['settled-step'])

    // Retry chunks in the same (turn, step) rebuild stream:2:1 cleanly and finalize.
    items = applyMuxFrame(items, frame('', {
      type: 'session/event',
      sessionId: 's1',
      event: sessionEvent({
        type: 'assistant/chunk',
        seq: 1.8,
        data: { turn: 2, step: 1, chunk: { type: 'text-delta', index: 0, text: 'fresh reply' } },
      }),
    }))
    expect(items).toEqual([
      expect.objectContaining({ id: 'settled-step', text: 'Kept' }),
      expect.objectContaining({ id: 'stream:2:1', text: 'fresh reply', streaming: true, nativeOrderSeq: 1.8 }),
    ])
    expect((items[1] as { reasoning?: string }).reasoning).toBeUndefined()

    items = applyMuxFrame(items, frame('', {
      type: 'session/event',
      sessionId: 's1',
      event: sessionEvent({
        type: 'assistant/message',
        seq: 2,
        data: { turn: 2, step: 1, message: { id: 'final-step', role: 'assistant', content: [{ type: 'text', text: 'fresh reply' }] } },
      }),
    }))
    expect(items).toEqual([
      expect.objectContaining({ id: 'settled-step', text: 'Kept' }),
      expect.objectContaining({ id: 'final-step', text: 'fresh reply' }),
    ])
  })

  it('preserves reference identity on no-op turns and matches slow-path metadata on fast-path appends', () => {
    const base = foldHistory([
      { event: sessionEvent({ type: 'user/message', seq: 1, time: 10, data: { turn: 1, message: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }] } } }) },
      { event: sessionEvent({ type: 'assistant/message', seq: 2, time: 20, data: { turn: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] } } }) },
    ], 's1')
    expect(settleTurnItems(base, '1')).toBe(base)
    const noopTurnStart = applyMuxFrame(base, frame('', {
      type: 'session/event',
      sessionId: 's1',
      event: sessionEvent({ type: 'turn/start', seq: 3, time: 30, data: {} }),
    }))
    expect(noopTurnStart).toBe(base)

    const withOpenApproval = applyMuxFrame([], frame('rpc-app-1', {
      type: 'approval/requested',
      sessionId: 's1',
      approvalId: 'ap1',
      toolName: 'bash',
    }))
    const backfilled = applyMuxFrame(withOpenApproval, frame('', {
      type: 'session/event',
      sessionId: 's1',
      event: sessionEvent({ type: 'assistant/message', seq: 4, time: 40, data: { turn: 2, message: { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'next' }] } } }),
    }))
    expect(backfilled.find(item => item.kind === 'approval')).toMatchObject({ turn: '2' })

    const olderOverwrite = applyMuxFrame(base, frame('', {
      type: 'session/event',
      sessionId: 's1',
      event: sessionEvent({ type: 'assistant/message', seq: 1, time: 5, data: { turn: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'stale' }] } } }),
    }))
    expect(olderOverwrite.find(item => item.id === 'a1')).toMatchObject({ text: 'ok', nativeSeq: 2 })
  })
})

const INVISIBLE_CODE_POINTS: readonly number[] = [
  0x00AD, // soft hyphen
  0x034F, // combining grapheme joiner
  0x061C, // Arabic letter mark
  0x180E, // Mongolian vowel separator
  0x200B, 0x200C, 0x200D, 0x200E, 0x200F, // zero-width & directional marks
  0x202A, 0x202B, 0x202C, 0x202D, 0x202E, // bidi embeddings & overrides
  0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0x2065, 0x2066, 0x2067,
  0x2068, 0x2069, 0x206A, 0x206B, 0x206C, 0x206D, 0x206E, 0x206F, // word joiner & invisible operators/isolates
  0xFEFF, // zero-width no-break space / BOM
]

const WHITESPACE_SAMPLES: readonly string[] = [
  ' ', '\t', '\n', '\r', '\f', '\v',
  '\u00A0', '\u1680', '\u2000', '\u200A', '\u2028', '\u2029', '\u202F', '\u205F', '\u3000',
]

describe('hasVisibleMessageText', () => {
  it('returns false for empty strings, whitespace, and every invisible code point', () => {
    expect(hasVisibleMessageText('')).toBe(false)
    for (const ws of WHITESPACE_SAMPLES) {
      expect(hasVisibleMessageText(ws)).toBe(false)
    }
    expect(hasVisibleMessageText(WHITESPACE_SAMPLES.join(''))).toBe(false)

    const allInvisible = INVISIBLE_CODE_POINTS.map(cp => String.fromCodePoint(cp))
    for (const ch of allInvisible) {
      expect(hasVisibleMessageText(ch)).toBe(false)
      expect(hasVisibleMessageText(` \t\n${ch}\r `)).toBe(false)
    }
    expect(hasVisibleMessageText(allInvisible.join(''))).toBe(false)
  })

  it('returns true for visible ASCII, CJK, astral emoji, surrogate pairs, and lone surrogates', () => {
    const visibleSamples = [
      'a',
      '0',
      '你好',
      '🚀',
      '👨‍👩‍👧‍👦',
      '\uD83D\uDE00', // surrogate pair for 😀
      '\uD800', // lone high surrogate
      '\uDC00', // lone low surrogate
      '\u200B\uFEFF\u00ADx\u2060',
      '   \u200B🚀\u200F  ',
    ]
    for (const sample of visibleSamples) {
      expect(hasVisibleMessageText(sample)).toBe(true)
    }
  })

  it('remains stateless across repeated calls', () => {
    const inputs = ['hello', '\u200B\uFEFF', '🚀', '   ', '\uD800', 'a', '']
    for (let round = 0; round < 5; round += 1) {
      expect(inputs.map(hasVisibleMessageText)).toEqual([true, false, true, false, true, true, false])
    }
  })

  it('does not allocate via String.prototype.replace', () => {
    const replaceSpy = vi.spyOn(String.prototype, 'replace')
    let results: boolean[]
    let callCount: number
    try {
      results = [
        hasVisibleMessageText(''),
        hasVisibleMessageText(' \t\n\u200B\uFEFF'),
        hasVisibleMessageText('visible reply text'),
        hasVisibleMessageText('\u200B🚀'),
      ]
      callCount = replaceSpy.mock.calls.length
    } finally {
      replaceSpy.mockRestore()
    }
    expect(results).toEqual([false, false, true, true])
    expect(callCount).toBe(0)
  })
})

describe('mergeReplyReasoning visibility handling', () => {
  function assistantMessage(id: string, overrides: Partial<ChatMessage>): ChatMessage {
    return {
      kind: 'message',
      id,
      sessionId: 's1',
      role: 'assistant',
      text: '',
      createdAt: 1000,
      replyGroup: 'turn-1',
      ...overrides,
    }
  }

  it('treats empty, whitespace, and invisible-only text or reasoning as non-visible while merging visible replies', () => {
    const allInvisible = INVISIBLE_CODE_POINTS.map(cp => String.fromCodePoint(cp)).join('')
    const items: ChatItem[] = [
      assistantMessage('m-empty', { text: '', reasoning: `${WHITESPACE_SAMPLES.join('')}${allInvisible}` }),
      assistantMessage('m-reason-1', { text: allInvisible, reasoning: 'step 1' }),
      assistantMessage('m-reason-2', { text: ' \n\t ', reasoning: '\u200B🚀' }),
      assistantMessage('m-answer', { text: '\uFEFFFinal answer', reasoning: allInvisible }),
    ]

    const merged = mergeReplyReasoning(items)
    expect(merged).toHaveLength(2)
    expect(merged[0]).toMatchObject({ id: 'm-empty' })
    expect(merged[1]).toMatchObject({
      id: 'm-answer',
      text: '\uFEFFFinal answer',
      reasoning: 'step 1\n\n\u200B🚀',
    })
  })

  it('recognizes astral emoji, surrogate pairs, and lone surrogates as visible text and reasoning across repeated calls', () => {
    const samples = ['🚀', '\uD83D\uDE00', '\uD800', '\uDC00']
    for (let round = 0; round < 3; round += 1) {
      for (const sample of samples) {
        const items: ChatItem[] = [
          assistantMessage('m-reason', { text: '\u200B\u2060', reasoning: sample }),
          assistantMessage('m-reply', { text: sample }),
        ]
        const merged = mergeReplyReasoning(items)
        expect(merged).toHaveLength(1)
        expect(merged[0]).toMatchObject({ id: 'm-reply', text: sample, reasoning: sample })
      }
    }
  })

  it('does not call String.prototype.replace when merging reply reasoning', () => {
    const items: ChatItem[] = [
      assistantMessage('m-reason', { text: '\u200B\uFEFF', reasoning: 'thinking' }),
      assistantMessage('m-reply', { text: 'done' }),
    ]
    const replaceSpy = vi.spyOn(String.prototype, 'replace')
    let merged: ChatItem[]
    let callCount: number
    try {
      merged = mergeReplyReasoning(items)
      callCount = replaceSpy.mock.calls.length
    } finally {
      replaceSpy.mockRestore()
    }
    expect(merged).toHaveLength(1)
    expect(merged[0]).toMatchObject({ id: 'm-reply', text: 'done', reasoning: 'thinking' })
    expect(callCount).toBe(0)
  })

  it('preserves historical projections while another turn streams, including late reasoning', () => {
    const history = [
      assistantMessage('reason', { reasoning: 'first' }),
      assistantMessage('answer', { text: 'answer', streaming: true }),
      assistantMessage('late', { reasoning: 'second', streaming: false, streamingPhase: 'reasoning' }),
    ]
    const before = structuredClone(history)
    const initial = mergeReplyReasoning(history)
    const live = assistantMessage('live', { replyGroup: 'turn-2', text: 'a', streaming: true })
    const next = mergeReplyReasoning([...history, live])
    expect(next[0]).toBe(initial[0])
    expect(next[0]).toMatchObject({ reasoning: 'first\n\nsecond', streaming: false, streamingPhase: 'reasoning' })
    expect(history).toEqual(before)
    // Replacement and paging must invalidate without changing prior snapshots.
    const replaced = mergeReplyReasoning([{ ...history[0]!, reasoning: 'changed' }, ...history.slice(1), live])
    expect(replaced[0]).not.toBe(initial[0])
    expect(replaced[0]).toMatchObject({ reasoning: 'changed\n\nsecond' })
    expect(initial[0]).toMatchObject({ reasoning: 'first\n\nsecond' })
    const paged = mergeReplyReasoning([assistantMessage('older', { reasoning: 'older' }), ...history])
    expect(paged[0]).toMatchObject({ reasoning: 'older\n\nfirst\n\nsecond' })
    expect(mergeReplyReasoning(history)[0]).toEqual(initial[0])
  })
})
