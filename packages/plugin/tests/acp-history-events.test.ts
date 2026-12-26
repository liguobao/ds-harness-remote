import { compactHistory } from '../src/compact-history.js'
import { describe, expect, it } from 'vitest'
import { acpHistoryEvents, AcpHistoryAccumulator, commandTitleArguments } from '../src/acp/history-events.js'

const update = (sessionId: string, value: Record<string, unknown>) => ({
  kind: 'notification' as const,
  method: 'session/update',
  params: { sessionId, update: value },
})

it('preserves native ACP thoughts as reasoning before the answer', () => {
  const events = acpHistoryEvents([
    update('s', { sessionUpdate: 'agent_thought', content: 'first' }),
    update('s', { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: ' second' } }),
    update('s', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } }),
  ], 's', 'antigravity')
  expect(events).toContainEqual(expect.objectContaining({ event: expect.objectContaining({
    type: 'assistant/message',
    data: expect.objectContaining({ message: expect.objectContaining({ content: [
      { type: 'reasoning', text: 'first second' }, { type: 'text', text: 'answer' },
    ] }) }),
  }) }))
})

it('keeps distinct ACP message IDs in separate steps and merges a final snapshot with its chunks', () => {
  const events = acpHistoryEvents([
    update('s', { sessionUpdate: 'agent_message_chunk', messageId: 'a', text: 'one' }),
    update('s', { sessionUpdate: 'agent_message', messageId: 'a', text: 'one more' }),
    update('s', { sessionUpdate: 'agent_message', messageId: 'b', text: 'one more' }),
    update('s', { sessionUpdate: 'tool_call', toolCallId: 'tool', status: 'completed' }),
    update('s', { sessionUpdate: 'agent_message_chunk', messageId: 'c', text: 'done' }),
  ], 's', 'claude') as Array<{ event: { type: string; data: unknown } }>
  expect(events.filter(row => row.event.type === 'assistant/message').map(row => row.event.data)).toMatchObject([
    { step: 1, acpMessageId: 'a', message: { content: [{ text: 'one more' }] } },
    { step: 2, acpMessageId: 'b', message: { content: [{ text: 'one more' }] } },
    { step: 3, acpMessageId: 'c', message: { content: [{ text: 'done' }] } },
  ])
})

function calls(events: unknown[]): Array<Record<string, unknown>> {
  return (events as Array<{ event: { type: string; data: Record<string, unknown> } }>)
    .filter(row => row.event.type === 'tool/call')
    .map(row => row.event.data)
}

describe('ACP history tool calls keep their real arguments', () => {
  it('settles streamed partial arguments from a later tool_call_update instead of freezing the fragment', () => {
    const events = acpHistoryEvents([
      update('s', { sessionUpdate: 'tool_call', toolCallId: 'read-1', title: 'read', status: 'pending', rawInput: '{ "par' }),
      update('s', { sessionUpdate: 'tool_call_update', toolCallId: 'read-1', status: 'in_progress', rawInput: { path: 'a.ts' } }),
      update('s', { sessionUpdate: 'tool_call_update', toolCallId: 'read-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'body' } }] }),
    ], 's', 'pi')
    expect(calls(events)).toEqual([
      { turn: 1, step: 1, callId: 'read-1', name: 'read', arguments: JSON.stringify({ path: 'a.ts' }) },
    ])
    const toolCall = (events as Array<{ event: { type: string } }>).find(row => row.event.type === 'tool/call')!
    const result = (events as Array<{ event: { type: string } }>).find(row => row.event.type === 'tool/result')!
    expect(events.indexOf(toolCall)).toBeLessThan(events.indexOf(result))
  })

  it('never fabricates {} when the backend replays a call without rawInput', () => {
    const events = acpHistoryEvents([
      update('s', { sessionUpdate: 'tool_call', toolCallId: 'write-1', title: 'write', kind: 'edit', status: 'completed', rawInput: null, rawOutput: { path: 'a.ts' } }),
      update('s', { sessionUpdate: 'tool_call_update', toolCallId: 'write-1', status: 'completed', rawOutput: { path: 'a.ts' } }),
      update('s', { sessionUpdate: 'tool_call', toolCallId: 'bash-1', title: 'bash', kind: 'execute', status: 'completed' }),
    ], 's', 'pi')
    expect(calls(events).map(call => call.arguments)).toEqual(['', ''])
  })

  it('surfaces an execute-kind title as the command line when no rawInput exists', () => {
    const events = acpHistoryEvents([
      update('s', { sessionUpdate: 'tool_call', toolCallId: 'bash-1', title: 'git status --short', kind: 'execute', status: 'in_progress' }),
      update('s', { sessionUpdate: 'tool_call_update', toolCallId: 'bash-1', status: 'completed', _meta: { terminal_output: { data: 'clean' }, terminal_exit: { exit_code: 0 } } }),
    ], 's', 'pi')
    expect(calls(events)).toEqual([
      { turn: 1, step: 1, callId: 'bash-1', name: 'git status --short', arguments: JSON.stringify({ command: 'git status --short' }) },
    ])
    const results = (events as Array<{ event: { type: string; data: { message: { content: Array<{ content: unknown }> } } } }>)
      .filter(row => row.event.type === 'tool/result')
      .map(row => row.event.data.message.content[0]!.content)
    expect(results).toEqual([[{ type: 'text', text: 'clean' }]])
  })

  it('exposes the streamed fragment until the final object settles it', () => {
    const accumulator = new AcpHistoryAccumulator('s', 'pi', { hardMaxBytes: 1_000_000 })
    accumulator.push(update('s', { sessionUpdate: 'tool_call', toolCallId: 'read-1', title: 'read', status: 'pending', rawInput: '{ "path": "a' }))
    expect(calls(accumulator.finish().events)[0]!.arguments).toBe('{ "path": "a')
  })

  it('treats an absent rawInput like null for other backends and keeps their result', () => {
    const events = acpHistoryEvents([
      update('s', { sessionUpdate: 'tool_call', toolCallId: 'grep-1', title: 'Grep', status: 'in_progress' }),
      update('s', { sessionUpdate: 'tool_call_update', toolCallId: 'grep-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '2 matches' } }] }),
    ], 's', 'claude')
    expect(calls(events)[0]!.arguments).toBe('')
    const results = (events as Array<{ event: { type: string; data: { message: { content: Array<{ content: unknown }> } } } }>)
      .filter(row => row.event.type === 'tool/result').map(row => row.event.data.message.content[0]!.content)
    expect(results).toEqual([[{ type: 'text', text: '2 matches' }]])
  })

  it('replays older bounded windows without renumbering or dropping turns at the page boundary', () => {
    const replay = (beforeSeq: number) => {
      const accumulator = new AcpHistoryAccumulator('s', 'antigravity', { maxBytes: 2000, hardMaxBytes: 20_000 }, beforeSeq)
      for (let i = 0; i < 4; i++) {
        accumulator.push(update('s', { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: String(i) } }))
        accumulator.push(update('s', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'a'.repeat(3000) } }))
      }
      return accumulator.finish().events.map(value => (value as { event: { seq: number } }).event.seq)
    }
    let before = Number.MAX_SAFE_INTEGER
    const pages: number[] = []
    for (let i = 0; i < 4; i++) {
      const page = replay(before)
      expect(page.length).toBeGreaterThan(0)
      expect(page.at(-1)!).toBeLessThan(before)
      pages.unshift(...page)
      before = page[0]!
    }
    expect(pages).toEqual(Array.from({length: pages.length}, (_, i) => i))
  })

  it('counts settled arguments toward the retention budget so older turns are evicted', () => {
    const accumulator = new AcpHistoryAccumulator('s', 'pi', { maxBytes: 2_000, hardMaxBytes: 1_000_000 })
    accumulator.push(update('s', { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'first' } }))
    accumulator.push(update('s', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'turn one' } }))
    accumulator.push(update('s', { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'second' } }))
    accumulator.push(update('s', { sessionUpdate: 'tool_call', toolCallId: 'write-1', title: 'write', status: 'pending', rawInput: '{ "path"' }))
    const big = 'x'.repeat(3_000)
    accumulator.push(update('s', { sessionUpdate: 'tool_call_update', toolCallId: 'write-1', status: 'completed', rawInput: { path: 'big.txt', content: big } }))
    const result = accumulator.finish()
    expect(result.overflow).toBe(false)
    expect(result.truncated).toBe(true)
    expect(result.events.map(row => (row as { event: { type: string } }).event.type)).not.toContain('assistant/message')
    expect(calls(result.events)[0]!.arguments).toBe(JSON.stringify({ path: 'big.txt', content: big }))
  })

  it('carries a backend tool key separate from the display title', () => {
    const events = acpHistoryEvents([
      update('s', { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Reading a.ts', name: 'read', status: 'completed', rawInput: { path: 'a.ts' } }),
    ], 's', 'claude')
    expect(calls(events)[0]).toMatchObject({ name: 'Reading a.ts', toolName: 'read', arguments: JSON.stringify({ path: 'a.ts' }) })
  })

  it('ignores non-execute or bare-label titles for the command fallback', () => {
    expect(commandTitleArguments({ kind: 'execute', title: 'bash' })).toBe('')
    expect(commandTitleArguments({ kind: 'read', title: 'a.ts b.ts' })).toBe('')
    expect(commandTitleArguments({ kind: 'execute', title: '  ' })).toBe('')
    expect(commandTitleArguments({ kind: 'execute', title: 'ls -la' })).toBe(JSON.stringify({ command: 'ls -la' }))
  })
})

it('retains ACP assistant and wrapped tool images across status updates and compact history', () => {
  const image = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=' }
  const events = compactHistory(acpHistoryEvents([
    update('s', { sessionUpdate: 'agent_message_chunk', content: image }),
    update('s', { sessionUpdate: 'agent_message', content: [{ type: 'text', text: 'caption' }, { ...image, data: 'BAD' }] }),
    update('s', { sessionUpdate: 'tool_call', toolCallId: 'tool', content: [{ type: 'content', content: image }] }),
    update('s', { sessionUpdate: 'tool_call_update', toolCallId: 'tool', status: 'completed', rawOutput: 'done' }),
  ], 's', 'claude')) as Array<{ event: { type: string; data: { message: { content: unknown[] } } } }>
  const content = (type: string) => events.find(row => row.event.type === type)!.event.data.message.content
  const expected = { data: image.data, attachment: { mediaType: 'image/png', width: 1, height: 1 } }
  expect(content('assistant/message')).toMatchObject([expected, { text: 'caption' }])
  expect(content('tool/result')).toMatchObject([{ type: 'tool-result', content: [{ text: 'done' }, expected] }])
})

it('matches OpenCode replay outcomes only by native output ID and separates adjacent user messages', () => {
  const history = new AcpHistoryAccumulator('s', 'opencode', {}, undefined,
    key => key === 'message:partial' ? 'aborted' : key === 'tool:failed' ? 'failed' : undefined)
  const user = (messageId: string) => history.push(update('s', { sessionUpdate: 'user_message_chunk', messageId, content: 'text' }))
  user('one')
  history.push(update('s', { sessionUpdate: 'agent_message_chunk', messageId: 'partial', content: 'partial' }))
  user('two')
  history.push(update('s', { sessionUpdate: 'tool_call', toolCallId: 'failed', status: 'failed' }))
  user('three')
  user('four')
  user('four')
  history.push(update('s', { sessionUpdate: 'agent_message_chunk', messageId: 'unknown', content: 'partial' }))
  const events = history.finish().events as Array<{ event: { type: string; data: { reason?: { kind: string } } } }>
  expect(events.filter(row => row.event.type === 'user/message')).toHaveLength(4)
  expect(events.filter(row => row.event.type === 'step/end')).toHaveLength(4)
  expect(events.filter(row => row.event.type === 'turn/end').map(row => row.event.data.reason?.kind))
    .toEqual(['aborted', 'failed'])
})
