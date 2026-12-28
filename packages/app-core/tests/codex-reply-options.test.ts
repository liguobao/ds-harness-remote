import { expect, it } from 'vitest'
import type { ChatMessage } from '../src/types'
import { codexReplyOptions } from '../src/screens/chat/codex-reply-options'

const reply: ChatMessage = {
  id: 'a', sessionId: 's', createdAt: 1, kind: 'message', role: 'assistant',
  text: '选择哪一项？\n\n- 第一项\n\n- 第二项\n\n- 第三项',
}

it('keeps the latest choice list through reasoning and clears it on a user turn', () => {
  const items = [reply, { ...reply, id: 'b', text: '', reasoning: '...', streaming: true }]
  expect(codexReplyOptions(items)).toEqual({
    id: 'a', question: '选择哪一项？', options: ['第一项', '第二项', '第三项'].map(label => ({ label })),
  })
  expect(codexReplyOptions([...items, { ...reply, role: 'user' }])).toBeUndefined()
})

it('rejects ordinary lists, fenced examples and superseded choices', () => {
  for (const text of ['Which?\n- /compact\n- Later', 'Summary\n- a\n- b', '~~~\nWhich?\n1. a\n2. b', 'Which?\n- a\n- b\nDone']) {
    expect(codexReplyOptions([reply, { ...reply, id: 'b', text }])).toBeUndefined()
  }
})
