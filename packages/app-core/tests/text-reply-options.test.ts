import { expect, it } from 'vitest'
import type { ChatMessage } from '../src/types'
import { textReplyOptions } from '../src/screens/chat/text-reply-options'

const reply: ChatMessage = {
  id: 'a', sessionId: 's', createdAt: 1, kind: 'message', role: 'assistant',
  text: '选择哪一项？\n\n- 第一项\n\n- 第二项\n\n- 第三项',
}

it('keeps the latest choice list through reasoning and clears it on a user turn', () => {
  const items = [reply, { ...reply, id: 'b', text: '', reasoning: '...', streaming: true }]
  expect(textReplyOptions(items)).toEqual({
    id: 'a', question: '选择哪一项？', options: ['第一项', '第二项', '第三项'].map(label => ({ label })),
  })
  expect(textReplyOptions([...items, { ...reply, role: 'user' }])).toBeUndefined()
})

it('rejects ordinary lists, fenced examples and superseded choices', () => {
  for (const text of ['Which?\n- /compact\n- Later', 'Summary\n- a\n- b', '~~~\nWhich?\n1. a\n2. b', 'Which?\n- a\n- b\nDone']) {
    expect(textReplyOptions([reply, { ...reply, id: 'b', text }])).toBeUndefined()
  }
})

it('gives native questions and permissions priority regardless of arrival order', () => {
  const base = { sessionId: 's', id: 'native', createdAt: 2 }
  const question = { ...base, kind: 'question' as const, questions: [{ id: 'q', question: '选择哪一项？' }] }
  const approval = { ...base, kind: 'approval' as const, approvalId: 'p', toolName: 'shell' }
  const tool = { ...base, kind: 'tool' as const, state: 'running' as const, toolName: 'ask_user_question' }
  for (const request of [question, approval, tool]) {
    expect(textReplyOptions([request, reply])).toBeUndefined()
    expect(textReplyOptions([reply, request])).toBeUndefined()
  }
  const answered = { ...question, turn: 'one', outcome: 'answered' as const }
  expect(textReplyOptions([answered, { ...reply, turn: 'one' }])).toBeUndefined()
  expect(textReplyOptions([answered, { ...reply, turn: 'two' }])?.id).toBe(reply.id)
})

it('accepts numbered assistant choices without Codex metadata and ignores tool output', () => {
  const message = { ...reply, text: 'Which?\n1. First\n2. Second' }
  expect(textReplyOptions([message])?.options).toEqual([{ label: 'First' }, { label: 'Second' }])
  expect(textReplyOptions([{ ...message, kind: 'tool', toolName: 'shell', state: 'finished', summary: message.text }])).toBeUndefined()
})
