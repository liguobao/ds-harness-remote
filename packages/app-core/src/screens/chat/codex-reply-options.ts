import type { AskUserQuestionItem, ChatItem } from '../../types'

// Plain-text suggestions only. Never resolve an approval or invoke a tool.
export function codexReplyOptions(items: readonly ChatItem[]): AskUserQuestionItem | undefined {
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
        return { id: item.id, question: line.trim(), options: options.map(label => ({ label })) }
      }
      const option = match[1]!.trim()
      if (!option || option.startsWith('/') || option.length > 240 || options.length >= 6 || options.includes(option)) return undefined
      options.unshift(option)
    }
    return undefined
  }
  return undefined
}
