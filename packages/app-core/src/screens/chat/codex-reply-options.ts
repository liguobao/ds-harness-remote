import type { ChatItem } from '../../types'

// Plain-text suggestions only. Never resolve an approval or invoke a tool.
export function codexReplyOptions(items: readonly ChatItem[]): string[] {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!
    if (item.kind === 'approval' || item.kind === 'question') return []
    if (item.kind !== 'message') continue
    if (item.role === 'user') return []
    if (item.role !== 'assistant' || !item.text.trim()) continue
    const text = item.text.trimEnd()
    if (!/[?？]/.test(text) || /^ {0,3}(?:```|~~~)/m.test(text)) return []
    const options: string[] = []
    for (const line of text.split('\n').reverse()) {
      if (!line.trim()) continue
      const match = /^ {0,3}(?:[-*+]|\d+[.)、])\s+(.+)$/.exec(line)
      if (!match) {
        return /[?？][*_]*\s*$/.test(line) && options.length >= 2 ? options : []
      }
      const option = match[1]!.trim()
      if (!option || option.startsWith('/') || option.length > 240 || options.length >= 6 || options.includes(option)) return []
      options.unshift(option)
    }
    return []
  }
  return []
}
