import { expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { extractToolSemanticView } from '../src/screens/chat/tool-semantics'
import { applyCursorFrame, foldAcpHistory } from '../src/services/cursor'
import { foldHistory } from '../src/state/event-reducer'
import type { ChatItem } from '../src/types'

const command = 'git status'
const description = 'Inspect changes'
const frame = (update: Record<string, unknown>) => ({
  streamId: 's', frame: { method: 'session/update', params: { update: { toolCallId: 'c', ...update } } },
})

function checkCommand(items: ChatItem[], expected: string) {
  expect(items).toHaveLength(1)
  const item = items[0]
  if (item?.kind !== 'tool') throw new Error('Missing command call')
  expect(item.callDetail?.text).toContain(command)
  expect(extractToolSemanticView(item)).toMatchObject({
    archetype: 'terminal', primaryTarget: expected, primaryMonospace: expected === command,
  })
}

it('preserves command inputs and descriptions across ACP updates and native history', async () => {
  await runScenarios([
    { backend: 'antigravity', name: 'run_command', input: { CommandLine: command, toolSummary: description } },
    { backend: 'claude', name: 'Bash', input: { command, description } },
    { backend: 'opencode', name: 'shell', input: { command, description: '  ', cwd: '/project' } },
  ].map(({ backend, name, input }) => ({
    name: backend,
    run() {
      const session = backend + ':s'
      const expected = backend === 'opencode' ? command : description
      const start = applyCursorFrame([], session, frame({
        sessionUpdate: 'tool_call', name, title: command, kind: 'execute', rawInput: input,
      }))
      checkCommand(start, expected)
      const end = applyCursorFrame(start, session, frame({
        sessionUpdate: 'tool_call_update', status: 'completed', output: 'done',
      }))
      checkCommand(end, expected)
      expect(end[0]).toMatchObject({ state: 'finished', resultDetail: { text: 'done' } })
      checkCommand(foldAcpHistory([
        { event: { type: 'tool/call', data: { callId: 'c', name: command, toolName: name, arguments: JSON.stringify(input) } } },
        { event: { type: 'tool/result', data: { message: { source: { callId: 'c' } } } } },
      ], session), expected)
    },
  })))
})

it('accepts Kimi streamed Bash arguments only before completion and keeps the output separate', () => {
  const update = (items: ChatItem[], status: string, text: string) => applyCursorFrame(items, 'kimi:s', frame({
    sessionUpdate: 'tool_call_update', status, content: [{ type: 'content', content: { type: 'text', text } }],
  }))
  const start = applyCursorFrame([], 'kimi:s', frame({ sessionUpdate: 'tool_call', title: 'Bash', kind: 'execute' }))
  const partial = update(start, 'in_progress', '{"command":')
  expect(partial[0]).not.toHaveProperty('arguments')
  const input = update(partial, 'in_progress', JSON.stringify({ command, description }))
  checkCommand(input, description)
  expect(input[0]).not.toHaveProperty('resultDetail.text')
  const output = JSON.stringify({ command: 'other', description: 'result' })
  const end = update(input, 'completed', output)
  checkCommand(end, description)
  expect(end[0]).toMatchObject({ state: 'finished', resultDetail: { text: output } })
  expect(update(start, 'completed', output)[0]).not.toHaveProperty('arguments')
})

it('keeps the Harness call description with its command after a terminal result', () => {
  checkCommand(foldHistory([
    { event: { type: 'tool/call', seq: 1, time: 1, data: { callId: 'c', name: 'bash', arguments: JSON.stringify({ command }) } },
      view: { for: 'call', view: { card: 'terminal', title: command, description, cwd: '/project' } } },
    { event: { type: 'tool/result', seq: 2, time: 2, data: { callId: 'c' } },
      view: { for: 'result', view: { card: 'terminal', cwd: '/project', exitCode: 0, description: 'Result' } } },
  ], 's'), description)
})
