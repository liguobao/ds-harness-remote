import type { AskUserQuestionItem, ChatItem } from '../../types'

// Plain-text suggestions only. Never resolve an approval or invoke a tool.
export function textReplyOptions(items: readonly ChatItem[]): AskUserQuestionItem | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!
    if (item.kind === 'approval' || item.kind === 'question') return undefined
    if (item.kind !== 'message') continue
    if (item.role === 'user') return undefined
    if (item.role !== 'assistant' || !item.text.trim()) continue
    const text = item.text.trimEnd()
    if (!/[?？]/.test(text) || /^ {0,3}(?:```|~~~)/m.test(text)) return undefined
    const options: string[] = []
    for (const line of text.split('\n').reverse()) {
      if (!line.trim()) continue
      const match = /^ {0,3}(?:[-*+]|\d+[.)、])\s+(.+)$/.exec(line)
      if (!match) {
        if (!/[?？][*_]*\s*$/.test(line) || options.length < 2 || line.length > 500) return undefined
        // Native requests can precede the matching prose or arrive out of order.
        // Inspect the full session only once a plausible list has been found.
        const question = line.trim()
        if (items.some(row => {
          if (row.kind === 'approval') return row.outcome === undefined
          if (row.kind === 'question') return row.outcome === undefined
            || (row.turn !== undefined && row.turn === item.turn && row.questions.some(q => q.question.trim() === question))
          return row.kind === 'tool' && row.state === 'running'
            && ['ask_user_question', 'request_user_input', 'ask_question'].includes(row.toolKey ?? row.toolName)
        })) return undefined
        return { id: item.id, question, options: options.map(label => ({ label })) }
      }
      const option = match[1]!.trim()
      if (!option || option.startsWith('/') || option.length > 240 || options.length >= 6 || options.includes(option)) return undefined
      options.unshift(option)
    }
    return undefined
  }
  return undefined
}
