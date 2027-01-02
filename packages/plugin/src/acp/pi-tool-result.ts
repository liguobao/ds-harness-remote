function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Browser-safe decoding of published pi-acp tool result notifications. */
export function piToolResult(update: Record<string, unknown>): { content: Array<{ type: 'text'; text: string }>; isError: boolean } {
  let content: Array<{ type: 'text'; text: string }> = Array.isArray(update.content)
    ? update.content.flatMap((item: unknown) => {
      if (!isRecord(item)) return []
      if (item.type === 'text' && typeof item.text === 'string') return [{ type: 'text' as const, text: item.text }]
      if (item.type === 'content' && isRecord(item.content) && item.content.type === 'text' && typeof item.content.text === 'string') {
        return [{ type: 'text' as const, text: item.content.text }]
      }
      if (item.type === 'diff' && typeof item.path === 'string' && typeof item.newText === 'string'
        && (item.oldText === null || typeof item.oldText === 'string')) {
        return [{ type: 'text' as const, text: `File: ${item.path}\n--- before\n${item.oldText ?? ''}\n+++ after\n${item.newText}` }]
      }
      return []
    }) : []
  const rawOutput = isRecord(update.rawOutput) ? update.rawOutput : undefined
  if (!content.length && Array.isArray(rawOutput?.content)) {
    content = rawOutput.content.flatMap((item: unknown) => (
      isRecord(item) && item.type === 'text' && typeof item.text === 'string'
        ? [{ type: 'text' as const, text: item.text }]
        : []
    ))
  }
  const meta = isRecord(update._meta) ? update._meta : undefined
  const terminalOutput = isRecord(meta?.terminal_output) ? meta.terminal_output : undefined
  const output = terminalOutput?.data
  if (typeof output === 'string') content.push({ type: 'text', text: output })
  return { content, isError: update.status === 'failed' || rawOutput?.isError === true }
}
