export const TOOL_EVENT_TYPES = new Set([
  'tool/call',
  'tool/result',
  'tool/ptc-dispatch',
  'tool/ptc-dispatch-start',
  'tool/code-dispatch',
  'tool/code-dispatch-start',
])

type Row = Record<string, unknown>
const isRow = (value: unknown): value is Row => value !== null && typeof value === 'object' && !Array.isArray(value)
const eventOf = (row: unknown) => isRow(row) ? isRow(row.event) ? row.event : row : undefined

// These tools carry conversation content, file cards or interactive state.
const retainedTools = new Set([
  'present', 'present_files', 'write', 'write_file', 'write_to_file', 'edit', 'edit_file', 'patch',
  'replace_file_content', 'multi_replace_file_content', 'str_replace_editor', 'group_relay',
  'ask_user_question', 'remote_download_file', 'remote_upload_file', 'codex.filechange', 'codex.image', 'codex.subagent',
])

function keepPayload(value: unknown): boolean {
  if (typeof value === 'string') return value.includes('"replies"') || value.includes('\\"replies\\"')
  if (Array.isArray(value)) return value.some(keepPayload)
  if (!isRow(value)) return false
  if (value.failed === true || value.isError === true || value.success === false || value.ok === false
    || value.error || (typeof value.exitCode === 'number' && value.exitCode !== 0)
    || (typeof value.status === 'string' && !['completed', 'success', 'finished', 'succeeded'].includes(value.status))
    || value.type === 'image' || value.type === 'file' || value.attachment || value.images || value.files
    || value.uiResultMeta || value.replies) return true
  return Object.values(value).some(keepPayload)
}

function callId(data: Row): string | undefined {
  const message = isRow(data.message) ? data.message : {}
  const source = isRow(message.source) ? message.source : {}
  const id = source.callId ?? data.callId ?? message.toolCallId ?? data.toolCallId ?? data.id
  return typeof id === 'string' && id.length ? id : undefined
}

function assistantBlocks(data: Row): unknown[] {
  const message = isRow(data.message) ? data.message : data
  return Array.isArray(message.content) ? message.content : []
}

/** Only discard unambiguous, successful pairs in this page. Never infer the
 * outcome of a call whose result might be on another page or still in flight. */
function filterPage(rows: unknown[], active: boolean): { rows: unknown[]; oldest: number } | undefined {
  const started = new Set<string>()
  const calls = new Set<string>()
  const finished = new Set<string>()
  const keep = new Set<string>()
  const closedTurns = new Set<unknown>()
  const turns = new Map<string, unknown>()
  let oldest = Infinity

  function observe(data: Row, result: boolean) {
    const id = callId(data)
    if (!id) return
    const name = String(data.toolName ?? data.name ?? '').toLowerCase()
    if (retainedTools.has(name) || name.startsWith('ui_') || keepPayload(data)) keep.add(id)
    if (data.turn !== undefined) {
      if (turns.has(id) && turns.get(id) !== data.turn) keep.add(id)
      turns.set(id, data.turn)
    }
    if (result) {
      if (!started.has(id) || finished.has(id)) keep.add(id)
      finished.add(id)
    } else {
      if (finished.has(id)) keep.add(id)
      started.add(id)
    }
  }

  for (const row of rows) {
    const event = eventOf(row)
    if (!event || typeof event.seq !== 'number' || !Number.isSafeInteger(event.seq) || event.seq < 0) return
    oldest = Math.min(oldest, event.seq)
    if (!isRow(event.data)) continue
    const data = event.data
    if (event.type === 'turn/end' && data.turn !== undefined) closedTurns.add(data.turn)
    if (event.type === 'assistant/message') {
      for (const block of assistantBlocks(data)) {
        if (isRow(block) && block.type === 'tool-call') observe(block, false)
      }
    } else if (typeof event.type === 'string' && event.type.startsWith('tool/')) {
      if (TOOL_EVENT_TYPES.has(event.type)) {
        const id = callId(data)
        if (id && event.type === 'tool/call') {
          if (calls.has(id)) keep.add(id)
          calls.add(id)
        }
        if (id && isRow(row) && keepPayload(row.view)) keep.add(id)
        // A single result envelope can also carry other tools' blocks.
        if (id && isRow(data.message) && Array.isArray(data.message.content)
          && data.message.content.some(block => isRow(block) && block.type === 'tool-result' && block.toolCallId !== id)) keep.add(id)
        observe(data, event.type === 'tool/result')
      } else {
        const id = callId(data)
        if (id) keep.add(id)
      }
    }
  }
  for (const id of finished) {
    if (keep.has(id) || (active && !closedTurns.has(turns.get(id)))) finished.delete(id)
  }
  if (!finished.size) return

  const filtered = rows.flatMap(row => {
    const event = eventOf(row)!
    if (!isRow(event.data)) return [row]
    const data = event.data
    if (typeof event.type === 'string' && event.type.startsWith('tool/') && finished.has(callId(data) ?? '')) return []
    if (event.type !== 'assistant/message') return [row]
    // Keep the assistant envelope even for a silent step: usage, reasoning,
    // surface replacements and ordering still belong to the turn.
    const blocks = assistantBlocks(data)
    const content = blocks.filter(block => !isRow(block) || block.type !== 'tool-call' || !finished.has(callId(block) ?? ''))
    if (content.length === blocks.length) return [row]
    const next = { ...event, data: isRow(data.message)
      ? { ...data, message: { ...data.message, content } } : { ...data, content } }
    return [isRow(row) && isRow(row.event) ? { ...row, event: next } : next]
  })
  return { rows: filtered, oldest }
}

export function filterHistoryTools(value: unknown): unknown {
  if (!isRow(value)) return value
  if (value.ok === true && isRow(value.value)) return { ...value, value: filterHistoryTools(value.value) }
  let page = value
  for (const key of ['records', 'events']) {
    if (!Array.isArray(value[key])) continue
    const filtered = filterPage(value[key], Boolean(value.activeTurnId || value.running))
    if (filtered) page = { ...page, [key]: filtered.rows, compactOldestSeq: filtered.oldest }
  }
  return page
}
