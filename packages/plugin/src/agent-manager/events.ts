export type HistoryLine = { type: string; seq: number; json: string; truncated: boolean }

export type DiffRenderLine = {
  kind: 'add' | 'del' | 'hunk' | 'meta' | 'context'
  text: string
  oldLine?: number
  newLine?: number
}

export type ToolSemanticKind =
  | 'read'
  | 'edit'
  | 'write'
  | 'bash'
  | 'search'
  | 'web'
  | 'todo'
  | 'task'
  | 'mcp'
  | 'other'
export type ImageAttachmentRef = {
  attachmentId: string
  mediaType?: string
  bytes?: number
  width?: number
  height?: number
}

export type TimelineItem =
  | { kind: 'turn'; seq: number; phase: 'start' | 'end'; reason?: string; failed?: boolean }
  | { kind: 'context'; seq: number; sourceKind: string; text: string; truncated: boolean }
  | { kind: 'user'; seq: number; text: string; reminders: string[]; images: number; imageRefs?: ImageAttachmentRef[]; truncated: boolean }
  | { kind: 'reasoning'; seq: number; text: string; truncated: boolean }
  | { kind: 'assistant'; seq: number; text: string; images: number; imageRefs?: ImageAttachmentRef[]; truncated: boolean }
  | {
    kind: 'tool'
    seq: number
    callId?: string
    name: string
    summary: string
    argsText: string
    outputText: string
    diffLines?: DiffRenderLine[]
    status: 'running' | 'done' | 'failed'
    truncated: boolean
  }
  | { kind: 'approval'; seq: number; phase: 'asked' | 'decided'; label: string }
  | { kind: 'other'; seq: number; type: string; raw: string; truncated: boolean }

const PRESERVED_USER_SOURCES = new Set(['user', 'user-question-reply', 'bot', 'schedule'])
const SYSTEM_REMINDER_RE = /<system-reminder>([\s\S]*?)<\/system-reminder>/gi
const UNCLOSED_REMINDER_RE = /<system-reminder>([\s\S]*)$/i
const MAX_SUMMARY = 120

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

function parseEnvelope(json: string): { event: Record<string, unknown>; viewDescription?: string } | undefined {
  try {
    const parsed = JSON.parse(json) as unknown
    const outer = asRecord(parsed)
    const event = asRecord(outer?.event) ?? outer
    if (!event) return undefined
    const viewOuter = asRecord(outer?.view)
    const viewInner = asRecord(viewOuter?.view)
    const viewDescription = viewOuter?.for === 'call'
      ? (typeof viewInner?.description === 'string' && normalizeSummaryText(viewInner.description)
        || (typeof viewInner?.title === 'string' && normalizeSummaryText(viewInner.title))
        || undefined)
      : undefined
    return { event, viewDescription }
  } catch {
    return undefined
  }
}

function normalizeSummaryText(input: string): string {
  const cleaned = input.replace(/\s+/g, ' ').trim()
  const chars = Array.from(cleaned)
  return chars.length <= MAX_SUMMARY ? cleaned : `${chars.slice(0, MAX_SUMMARY - 1).join('').trimEnd()}…`
}

function parseArgsObject(args: unknown): Record<string, unknown> | undefined {
  const direct = asRecord(args)
  if (direct) return direct
  if (typeof args !== 'string') return undefined
  try {
    return asRecord(JSON.parse(args) as unknown)
  } catch {
    return undefined
  }
}

/** Ported from packages/app-core/src/lib/command-description.ts. */
function commandDescription(input: unknown): string | undefined {
  const fields = parseArgsObject(input)
  if (!fields) return undefined
  for (const key of [
    'description', // Harness Bash, Kimi Bash, Claude Code Bash.
    'toolSummary', // Native Antigravity (AGY) run_command, alongside CommandLine.
    'ToolSummary', 'tool_summary', // Compatibility aliases.
  ]) {
    const value = fields[key]
    if (typeof value !== 'string') continue
    const text = normalizeSummaryText(value)
    if (text !== '') return text
  }
  return undefined
}

function extractReminders(input: string): { text: string; reminders: string[] } {
  const reminders: string[] = []
  let text = input.replace(SYSTEM_REMINDER_RE, (_match, body: string) => {
    const trimmed = body.trim()
    if (trimmed) reminders.push(trimmed)
    return ''
  })
  const unclosed = text.match(UNCLOSED_REMINDER_RE)
  if (unclosed) {
    const trimmed = unclosed[1]?.trim()
    if (trimmed) reminders.push(trimmed)
    text = text.slice(0, unclosed.index)
  }
  return { text: text.trim(), reminders }
}

export function formatJsonValue(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (parsed !== null && typeof parsed === 'object') return JSON.stringify(parsed, null, 2)
      } catch { /* keep raw string */ }
    }
    return value
  }
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

const SUMMARY_KEYS = [
  'title', 'description', 'toolSummary', 'ToolSummary', 'tool_summary',
  'objective', 'task', 'task_name', 'TaskName', 'name', 'question', 'questions', 'prompt',
  'message', 'command', 'cmd', 'CommandLine', 'queries', 'query', 'Query', 'pattern', 'Pattern',
  'url', 'Url', 'uri', 'file_path', 'path', 'Path', 'target', 'TargetFile', 'AbsolutePath',
  'DirectoryPath', 'SearchPath', 'action', 'status',
] as const

export function summarizeArgs(name: string, args: unknown, viewDescription?: string): string {
  const obj = parseArgsObject(args)
  if (obj) {
    if ((name === 'todo_write' || name.endsWith('todo_write')) && Array.isArray(obj.todos)) {
      const valid = obj.todos.filter((t): t is { content?: string; status?: string } => typeof t === 'object' && t !== null)
      const done = valid.filter(t => t.status === 'completed').length
      const active = valid.find(t => t.status === 'in_progress')?.content
      return active ? `${done}/${valid.length} · ${normalizeSummaryText(active)}` : `${done}/${valid.length}`
    }
    const description = commandDescription(obj) ?? (viewDescription ? normalizeSummaryText(viewDescription) : undefined)
    if (description) return description
    for (const key of SUMMARY_KEYS) {
      const detail = obj[key]
      if (key === 'questions' && Array.isArray(detail)) {
        for (const question of detail) {
          const qText = asRecord(question)?.question
          if (typeof qText === 'string') {
            const text = normalizeSummaryText(qText)
            if (text) return text
          }
        }
      } else if (typeof detail === 'string') {
        const text = normalizeSummaryText(detail)
        if (text) return text
      } else if (Array.isArray(detail) && detail.every(item => typeof item === 'string')) {
        const text = normalizeSummaryText(detail.join(', '))
        if (text) return text
      }
    }
    for (const [key, val] of Object.entries(obj)) {
      if (typeof val === 'string') {
        const text = normalizeSummaryText(val)
        if (text) return normalizeSummaryText(`${key}: ${text}`)
      }
    }
    return ''
  }
  if (viewDescription) return normalizeSummaryText(viewDescription)
  if (typeof args === 'string') return normalizeSummaryText(args)
  return ''
}

function extractToolOutputText(data: Record<string, unknown>): { text: string; isError: boolean } {
  let isError = data.isError === true || data.status === 'failed'
  const parts: string[] = []
  const msg = asRecord(data.message)
  const content = msg?.content ?? data.content
  const collectBlocks = (value: unknown) => {
    if (typeof value === 'string') {
      if (value) parts.push(value)
      return
    }
    if (!Array.isArray(value)) return
    for (const rawBlock of value) {
      const block = asRecord(rawBlock)
      if (!block) continue
      if (block.isError === true) isError = true
      if (typeof block.text === 'string' && block.text) parts.push(block.text)
      else if (block.type === 'tool-result') {
        collectBlocks(block.content ?? block.result ?? block.output)
      } else if (block.type === 'diff') {
        const path = typeof block.path === 'string' ? block.path : ''
        const oldText = typeof block.oldText === 'string' ? block.oldText.replace(/\r\n/g, '\n').slice(0, 4000) : ''
        const newText = typeof block.newText === 'string' ? block.newText.replace(/\r\n/g, '\n').slice(0, 4000) : ''
        const lines: string[] = [path ? `diff ${path}` : 'diff']
        if (oldText) for (const l of oldText.split('\n')) lines.push(`- ${l}`)
        if (newText) for (const l of newText.split('\n')) lines.push(`+ ${l}`)
        parts.push(lines.join('\n'))
      } else if (block.type === 'image') {
        parts.push('[Image]')
      }
    }
  }
  collectBlocks(content)
  if (!parts.length && data.result !== undefined) parts.push(formatJsonValue(data.result))
  if (!parts.length && data.output !== undefined) parts.push(formatJsonValue(data.output))
  const rawOutput = asRecord(data.rawOutput)
  if (!parts.length && rawOutput) {
    if (rawOutput.content !== undefined) collectBlocks(rawOutput.content)
    else parts.push(formatJsonValue(rawOutput))
  }
  const meta = asRecord(data._meta)
  const terminalOutput = asRecord(meta?.terminal_output)
  if (!parts.length && typeof terminalOutput?.data === 'string' && terminalOutput.data) {
    parts.push(terminalOutput.data)
  }
  return { text: parts.join('\n').trim(), isError }
}

function callIdOf(data: Record<string, unknown>): string | undefined {
  const msg = asRecord(data.message)
  const source = asRecord(msg?.source)
  if (typeof source?.callId === 'string' && source.callId) return source.callId
  if (Array.isArray(msg?.content)) {
    for (const item of msg.content) {
      const b = asRecord(item)
      if (typeof b?.toolCallId === 'string' && b.toolCallId) return b.toolCallId
    }
  }
  if (typeof data.callId === 'string' && data.callId) return data.callId
  if (typeof data.toolCallId === 'string' && data.toolCallId) return data.toolCallId
  if (typeof data.id === 'string' && data.id) return data.id
  return undefined
}

function extractFallbackText(json: string): string | undefined {
  const matches = [...json.matchAll(/"text"\s*:\s*"((?:\\.|[^"\\])*)"/g)]
  if (!matches.length) return undefined
  const pieces: string[] = []
  for (const m of matches) {
    try { pieces.push(JSON.parse(`"${m[1]}"`) as string) } catch { /* skip broken escape */ }
  }
  const joined = pieces.join('\n').trim()
  return joined || undefined
}

/** True when an assistant/message contains visible non-empty text or a valid image attachment. */
export function hasVisibleAssistantReply(row: HistoryLine): boolean {
  if (row.type !== 'assistant/message') return false
  const env = parseEnvelope(row.json)
  if (!env) return row.truncated && extractFallbackText(row.json) !== undefined
  const data = asRecord(env.event.data)
  const msg = asRecord(data?.message)
  const content = msg?.content ?? data?.content
  if (typeof content === 'string') return content.trim().length > 0
  if (Array.isArray(content)) {
    return content.some(item => {
      const b = asRecord(item)
      if (!b) return false
      if (b.type === 'text' && typeof b.text === 'string' && b.text.trim().length > 0) return true
      if (b.type === 'image' && extractImageRef(b) !== undefined) return true
      return false
    })
  }
  return false
}

/** Convert raw Harness/ACP history records into clean, paired UI timeline items. */
export function buildTimeline(records: readonly HistoryLine[]): TimelineItem[] {
  const items: TimelineItem[] = []
  const toolByCallId = new Map<string, Extract<TimelineItem, { kind: 'tool' }>>()
  const pushTool = (tool: Extract<TimelineItem, { kind: 'tool' }>) => {
    items.push(tool)
    if (tool.callId) toolByCallId.set(tool.callId, tool)
  }

  for (const row of records) {
    if (row.type === 'todo/write') continue
    const env = parseEnvelope(row.json)
    if (!env) {
      if (row.type === 'assistant/message' || row.type === 'user/message') {
        const extracted = extractFallbackText(row.json)
        if (extracted) {
          if (row.type === 'user/message') {
            const { text, reminders } = extractReminders(extracted)
            if (text || reminders.length) items.push({ kind: 'user', seq: row.seq, text, reminders, images: 0, truncated: row.truncated })
          } else {
            items.push({ kind: 'assistant', seq: row.seq, text: extracted, images: 0, truncated: row.truncated })
          }
          continue
        }
      }
      items.push({ kind: 'other', seq: row.seq, type: row.type, raw: row.json, truncated: row.truncated })
      continue
    }

    const { event, viewDescription } = env
    const data = asRecord(event.data) ?? {}
    if (row.type === 'turn/start') {
      items.push({ kind: 'turn', seq: row.seq, phase: 'start' })
      continue
    }
    if (row.type === 'turn/end') {
      const reasonRaw = data.reason
      const reasonObj = asRecord(reasonRaw)
      const reason = typeof reasonRaw === 'string' ? reasonRaw
        : typeof reasonObj?.kind === 'string' ? reasonObj.kind : undefined
      const failed = reason === 'error' || reason === 'failed'
      items.push({ kind: 'turn', seq: row.seq, phase: 'end', reason, failed })
      continue
    }
    if (row.type === 'approval/asked' || row.type === 'approval/decided') {
      const label = typeof data.toolName === 'string' ? data.toolName
        : typeof data.name === 'string' ? data.name
          : typeof data.decision === 'string' ? data.decision : row.type
      items.push({ kind: 'approval', seq: row.seq, phase: row.type === 'approval/asked' ? 'asked' : 'decided', label })
      continue
    }
    if (row.type === 'tool/call') {
      const callId = callIdOf(data)
      const name = (typeof data.toolName === 'string' && data.toolName)
        || (typeof data.name === 'string' && data.name)
        || 'tool'
      const rawArgs = data.arguments ?? data.args ?? data.input
      const status = data.status === 'failed' ? 'failed' : data.status === 'finished' ? 'done' : 'running'
      if (name === 'ask_user_question') {
        items.push({ kind: 'approval', seq: row.seq, phase: 'asked', label: 'ask_user_question' })
      }
      const existing = callId ? toolByCallId.get(callId) : undefined
      if (existing) {
        if (name && name !== 'tool') existing.name = name
        const summary = summarizeArgs(existing.name, rawArgs, viewDescription)
        if (summary && (!existing.summary || viewDescription || summary.length > existing.summary.length)) {
          existing.summary = summary
        }
        const argsText = formatJsonValue(rawArgs)
        if (argsText && (!existing.argsText || argsText.length >= existing.argsText.length)) {
          existing.argsText = argsText
        }
        const diffLines = extractEditToolDiff(existing.name, rawArgs)
        if (diffLines && !existing.diffLines) existing.diffLines = diffLines
        if (existing.status === 'running' || status !== 'running') existing.status = status
        if (row.truncated) existing.truncated = true
      } else {
        pushTool({
          kind: 'tool',
          seq: row.seq,
          callId,
          name,
          summary: summarizeArgs(name, rawArgs, viewDescription),
          argsText: formatJsonValue(rawArgs),
          outputText: '',
          diffLines: extractEditToolDiff(name, rawArgs),
          status,
          truncated: row.truncated,
        })
      }
      continue
    }
    if (row.type === 'tool/result') {
      const callId = callIdOf(data)
      const { text, isError } = extractToolOutputText(data)
      const existing = callId ? toolByCallId.get(callId) : undefined
      if (existing) {
        if (text) existing.outputText = existing.outputText ? `${existing.outputText}\n${text}` : text
        if (!existing.diffLines && text) existing.diffLines = parseDiffLines(text)
        existing.status = isError ? 'failed' : 'done'
        if (row.truncated) existing.truncated = true
      } else {
        const name = (typeof data.toolName === 'string' && data.toolName)
          || (typeof data.name === 'string' && data.name)
          || 'tool'
        pushTool({
          kind: 'tool',
          seq: row.seq,
          callId,
          name,
          summary: callId ?? '',
          argsText: '',
          outputText: text,
          diffLines: text ? parseDiffLines(text) : undefined,
          status: isError ? 'failed' : 'done',
          truncated: row.truncated,
        })
      }
      continue
    }
    if (row.type === 'user/message') {
      const msg = asRecord(data.message)
      const source = asRecord(data.source) ?? asRecord(msg?.source)
      const sourceKind = typeof source?.kind === 'string' ? source.kind : undefined
      const content = msg?.content ?? data.content
      const texts: string[] = []
      const imageRefs: ImageAttachmentRef[] = []
      let images = 0
      if (typeof content === 'string') texts.push(content)
      else if (Array.isArray(content)) {
        for (const item of content) {
          const b = asRecord(item)
          if (!b) continue
          if (typeof b.text === 'string') texts.push(b.text)
          else if (b.type === 'image') {
            images++
            const ref = extractImageRef(b)
            if (ref) imageRefs.push(ref)
          }
        }
      }
      const rawText = texts.join('\n').trim()
      if (sourceKind && !PRESERVED_USER_SOURCES.has(sourceKind)) {
        if (rawText || row.truncated) {
          items.push({ kind: 'context', seq: row.seq, sourceKind, text: rawText || row.json, truncated: row.truncated })
        }
        continue
      }
      const { text, reminders } = extractReminders(rawText)
      if (text || reminders.length || images > 0) {
        items.push({
          kind: 'user',
          seq: row.seq,
          text,
          reminders,
          images,
          ...(imageRefs.length ? { imageRefs } : {}),
          truncated: row.truncated,
        })
      }
      continue
    }
    if (row.type === 'assistant/message') {
      const msg = asRecord(data.message)
      const content = msg?.content ?? data.content
      const reasonings: string[] = []
      const texts: string[] = []
      const imageRefs: ImageAttachmentRef[] = []
      let images = 0
      const inlineCalls: Array<{ callId?: string; name: string; args: unknown }> = []
      if (typeof content === 'string') {
        if (content.trim()) texts.push(content)
      } else if (Array.isArray(content)) {
        for (const item of content) {
          const b = asRecord(item)
          if (!b) continue
          if ((b.type === 'reasoning' || b.type === 'thinking') && typeof b.text === 'string' && b.text.trim()) {
            reasonings.push(b.text.trim())
          } else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
            texts.push(b.text)
          } else if (b.type === 'image') {
            images++
            const ref = extractImageRef(b)
            if (ref) imageRefs.push(ref)
          } else if (b.type === 'tool-call' || b.type === 'tool_use') {
            const callId = (typeof b.toolCallId === 'string' && b.toolCallId)
              || (typeof b.callId === 'string' && b.callId)
              || (typeof b.id === 'string' && b.id)
              || undefined
            const name = (typeof b.toolName === 'string' && b.toolName)
              || (typeof b.name === 'string' && b.name)
              || 'tool'
            inlineCalls.push({ callId, name, args: b.arguments ?? b.args ?? b.input })
          }
        }
      }
      if (reasonings.length) {
        items.push({ kind: 'reasoning', seq: row.seq, text: reasonings.join('\n\n'), truncated: row.truncated })
      }
      const joinedText = texts.join('\n\n').trim()
      if (joinedText || images > 0) {
        items.push({
          kind: 'assistant',
          seq: row.seq,
          text: joinedText,
          images,
          ...(imageRefs.length ? { imageRefs } : {}),
          truncated: row.truncated,
        })
      }
      for (const call of inlineCalls) {
        if (call.callId && toolByCallId.has(call.callId)) continue
        pushTool({
          kind: 'tool',
          seq: row.seq,
          callId: call.callId,
          name: call.name,
          summary: summarizeArgs(call.name, call.args),
          argsText: formatJsonValue(call.args),
          outputText: '',
          diffLines: extractEditToolDiff(call.name, call.args),
          status: 'running',
          truncated: row.truncated,
        })
      }
      if (!reasonings.length && !joinedText && images === 0 && !inlineCalls.length && row.truncated) {
        const extracted = extractFallbackText(row.json)
        if (extracted) items.push({ kind: 'assistant', seq: row.seq, text: extracted, images: 0, truncated: true })
        else items.push({ kind: 'other', seq: row.seq, type: row.type, raw: row.json, truncated: true })
      }
      continue
    }
    items.push({ kind: 'other', seq: row.seq, type: row.type, raw: row.json, truncated: row.truncated })
  }
  return items
}

export type TimelineStepsGroup = {
  kind: 'steps'
  id: string
  firstSeq: number
  lastSeq: number
  completed: boolean
  items: TimelineItem[]
  toolCount: number
  failedToolCount: number
  reasoningCount: number
  otherCount: number
}

export type TimelineEntry = TimelineItem | TimelineStepsGroup

/**
 * Group intermediate items (reasoning, tool calls, context, progress notes, etc.)
 * between a user prompt and the final assistant reply into a single collapsible group.
 */
export function groupTimeline(
  items: readonly TimelineItem[],
  options: { isRunning: boolean; showRaw: boolean },
): TimelineEntry[] {
  const result: TimelineEntry[] = []
  let segment: TimelineItem[] = []

  const flush = (completed: boolean) => {
    if (!segment.length) return
    const current = segment
    segment = []

    const lastAskedIdx = (() => {
      let lastAsked = -1
      let lastDecided = -1
      for (let i = 0; i < current.length; i++) {
        const it = current[i]!
        if (it.kind === 'approval') {
          if (it.phase === 'asked') lastAsked = i
          else lastDecided = i
        }
      }
      return lastAsked > lastDecided ? lastAsked : -1
    })()

    const pendingApprovals: TimelineItem[] = []
    const working: TimelineItem[] = []
    for (let i = 0; i < current.length; i++) {
      const it = current[i]!
      if (!completed && lastAskedIdx !== -1 && i === lastAskedIdx) {
        pendingApprovals.push(it)
      } else {
        working.push(it)
      }
    }

    let splitIdx = working.length
    while (splitIdx > 0 && working[splitIdx - 1]!.kind === 'assistant') {
      splitIdx--
    }

    const processItems = working.slice(0, splitIdx)
    const finalReplies = working.slice(splitIdx)

    if (processItems.length > 0) {
      let toolCount = 0
      let failedToolCount = 0
      let reasoningCount = 0
      let otherCount = 0
      for (const it of processItems) {
        if (it.kind === 'tool') {
          toolCount++
          if (it.status === 'failed') failedToolCount++
        } else if (it.kind === 'reasoning') {
          reasoningCount++
        } else {
          otherCount++
        }
      }
      result.push({
        kind: 'steps',
        id: `steps-${processItems[0]!.seq}`,
        firstSeq: processItems[0]!.seq,
        lastSeq: processItems.at(-1)!.seq,
        completed,
        items: processItems,
        toolCount,
        failedToolCount,
        reasoningCount,
        otherCount,
      })
    }

    result.push(...finalReplies)
    result.push(...pendingApprovals)
  }

  for (const item of items) {
    if (!options.showRaw && (item.kind === 'other' || (item.kind === 'turn' && item.phase === 'start'))) {
      continue
    }
    if (item.kind === 'user') {
      flush(true)
      result.push(item)
      continue
    }
    if (item.kind === 'turn' && item.phase === 'end') {
      flush(true)
      if (item.failed || options.showRaw) result.push(item)
      continue
    }
    segment.push(item)
  }

  flush(!options.isRunning)
  return result
}

export type MdBlock =
  | { type: 'heading'; level: number; text: string }
  | { type: 'code'; lang: string; code: string }
  | { type: 'math'; tex: string }
  | { type: 'quote'; text: string }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'table'; headers: string[]; alignments: Array<'left' | 'center' | 'right' | null>; rows: string[][] }
  | { type: 'paragraph'; text: string }

function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0
  for (let j = index - 1; j >= 0 && text[j] === '\\'; j -= 1) backslashes += 1
  return (backslashes & 1) === 1
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|') && !isEscapedAt(trimmed, trimmed.length - 1)) trimmed = trimmed.slice(0, -1)
  const cells: string[] = []
  let cur = ''
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!
    if (ch === '\\' && i + 1 < trimmed.length && (trimmed[i + 1] === '|' || trimmed[i + 1] === '\\')) {
      cur += trimmed[i + 1]!
      i += 1
      continue
    }
    if (ch === '|') {
      cells.push(cur.trim())
      cur = ''
      continue
    }
    cur += ch
  }
  cells.push(cur.trim())
  return cells
}

function parseTableSeparator(line: string, expectedCols: number): Array<'left' | 'center' | 'right' | null> | undefined {
  if (!line.includes('|') && expectedCols > 1) return undefined
  const cells = splitTableRow(line)
  if (cells.length !== expectedCols || expectedCols === 0) return undefined
  const alignments: Array<'left' | 'center' | 'right' | null> = []
  for (const cell of cells) {
    if (!/^:?-+:?$/.test(cell)) return undefined
    const left = cell.startsWith(':')
    const right = cell.endsWith(':')
    alignments.push(left && right ? 'center' : right ? 'right' : left ? 'left' : null)
  }
  return alignments
}

const MAX_DIFF_LINES = 400
/** Matches WORKSPACE_GIT_MAX_DIFF_LINES in @ds-harness-remote/protocol without pulling zod into the browser bundle. */
export const WORKSPACE_GIT_DIFF_MAX_LINES = 2500
const DIFF_TOOL_RE = /(?:^|[_:./])(?:edit_file|edit|replace_file_content|multi_replace_file_content|str_replace|patch_file|apply_patch|patch)$/i

function extractImageRef(block: Record<string, unknown>): ImageAttachmentRef | undefined {
  const att = asRecord(block.attachment)
  const rawId = typeof att?.attachmentId === 'string' ? att.attachmentId
    : typeof block.attachmentId === 'string' ? block.attachmentId : undefined
  if (!rawId || rawId.length > 256 || /[\r\n\0]/u.test(rawId)) return undefined
  const mediaType = typeof att?.mediaType === 'string' ? att.mediaType
    : typeof block.mediaType === 'string' ? block.mediaType : undefined
  const bytes = typeof att?.bytes === 'number' && Number.isSafeInteger(att.bytes) && att.bytes > 0 ? att.bytes : undefined
  const width = typeof att?.width === 'number' && Number.isSafeInteger(att.width) && att.width > 0 ? att.width : undefined
  const height = typeof att?.height === 'number' && Number.isSafeInteger(att.height) && att.height > 0 ? att.height : undefined
  return {
    attachmentId: rawId,
    ...(mediaType ? { mediaType } : {}),
    ...(bytes !== undefined ? { bytes } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  }
}

export function parseDiffLines(text: string, force = false, maxLines = MAX_DIFF_LINES): DiffRenderLine[] | undefined {
  const rawLines = text.replace(/\r\n/g, '\n').split('\n')
  if (rawLines.length > 1 && rawLines.at(-1) === '') rawLines.pop()
  if (!force) {
    const hasHunk = rawLines.some(l => /^@@ -\d+/.test(l))
    const hasGitDiff = rawLines.some(l => l.startsWith('diff --git '))
    const hasPairHeaders = rawLines.some(l => l.startsWith('--- ')) && rawLines.some(l => l.startsWith('+++ '))
    const hasSimpleDiff = rawLines.some(l => l.startsWith('diff ')) && rawLines.some(l => l.startsWith('+ ') || l.startsWith('- '))
    if (!hasHunk && !hasGitDiff && !hasPairHeaders && !hasSimpleDiff) return undefined
  }
  const isMetaHeader = (line: string) =>
    line.startsWith('diff ')
    || line.startsWith('index ')
    || line.startsWith('--- ')
    || line.startsWith('+++ ')
    || line.startsWith('Binary files ')
    || line.startsWith('new file mode ')
    || line.startsWith('deleted file mode ')
    || line.startsWith('old mode ')
    || line.startsWith('new mode ')
    || line.startsWith('similarity index ')
    || line.startsWith('dissimilarity index ')
    || line.startsWith('rename from ')
    || line.startsWith('rename to ')
    || line.startsWith('copy from ')
    || line.startsWith('copy to ')
  const out: DiffRenderLine[] = []
  let oldNum: number | undefined
  let newNum: number | undefined
  let remainingOld = 0
  let remainingNew = 0
  const inHunk = () => remainingOld > 0 || remainingNew > 0
  for (const line of rawLines.slice(0, maxLines)) {
    if (!inHunk() && isMetaHeader(line)) {
      oldNum = undefined
      newNum = undefined
      remainingOld = 0
      remainingNew = 0
      out.push({ kind: 'meta', text: line })
    } else if (line.startsWith('@@')) {
      const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
      if (hunk) {
        oldNum = Number(hunk[1])
        remainingOld = hunk[2] !== undefined ? Number(hunk[2]) : 1
        newNum = Number(hunk[3])
        remainingNew = hunk[4] !== undefined ? Number(hunk[4]) : 1
      } else {
        oldNum = undefined
        newNum = undefined
        remainingOld = 0
        remainingNew = 0
      }
      out.push({ kind: 'hunk', text: line })
    } else if (line.startsWith('\\ ')) {
      out.push({ kind: 'meta', text: line })
    } else if (line.startsWith('+')) {
      if (remainingNew > 0) remainingNew -= 1
      const num = newNum !== undefined ? newNum++ : undefined
      if (!inHunk()) { oldNum = undefined; newNum = undefined }
      out.push({ kind: 'add', text: line, ...(num !== undefined ? { newLine: num } : {}) })
    } else if (line.startsWith('-')) {
      if (remainingOld > 0) remainingOld -= 1
      const num = oldNum !== undefined ? oldNum++ : undefined
      if (!inHunk()) { oldNum = undefined; newNum = undefined }
      out.push({ kind: 'del', text: line, ...(num !== undefined ? { oldLine: num } : {}) })
    } else if (!inHunk()) {
      oldNum = undefined
      newNum = undefined
      out.push({ kind: 'context', text: line })
    } else {
      if (remainingOld > 0) remainingOld -= 1
      if (remainingNew > 0) remainingNew -= 1
      const lineOld = oldNum !== undefined ? oldNum++ : undefined
      const lineNew = newNum !== undefined ? newNum++ : undefined
      if (!inHunk()) { oldNum = undefined; newNum = undefined }
      out.push({
        kind: 'context',
        text: line,
        ...(lineOld !== undefined ? { oldLine: lineOld } : {}),
        ...(lineNew !== undefined ? { newLine: lineNew } : {}),
      })
    }
  }
  return out.length ? out : undefined
}

export function countDiffStats(lines: readonly DiffRenderLine[] | undefined): { additions: number; deletions: number } {
  if (!lines || !lines.length) return { additions: 0, deletions: 0 }
  let additions = 0
  let deletions = 0
  for (const line of lines) {
    if (line.kind === 'add') additions += 1
    else if (line.kind === 'del') deletions += 1
  }
  return { additions, deletions }
}

function truncateCodePoints(input: string, max: number): string {
  const chars = Array.from(input)
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : input
}

export function classifyToolKind(name: string): ToolSemanticKind {
  const lower = name.toLowerCase()
  const tail = lower.split(/[.:/]/).pop() ?? lower
  if (lower.startsWith('mcp__') || lower.startsWith('mcp_')) return 'mcp'
  if (/(?:^|_)(?:todo_write|todowrite|todo_read|todoread|update_steps|checklist)(?:$|_)/.test(tail)) return 'todo'
  if (/(?:^|_)(?:bash|shell|exec|run_command|execute_command|command|terminal|sh)$/.test(tail)) return 'bash'
  if (/(?:^|_)(?:read_file|view_file|read|cat|open_file|get_file|read_resource)$/.test(tail)) return 'read'
  if (/(?:^|_)(?:edit_file|edit|replace_file_content|multi_replace_file_content|str_replace|patch_file|apply_patch|patch)$/.test(tail)) return 'edit'
  if (/(?:^|_)(?:write_file|write|create_file|save_file|new_file)$/.test(tail)) return 'write'
  if (/(?:^|_)(?:grep|grep_search|search|find|find_by_name|glob|rg|ripgrep|list_dir|list_files|list_resources|ls)$/.test(tail)) return 'search'
  if (/(?:^|_)(?:web_search|search_web|web_fetch|fetch_url|fetch|browse|http|curl)$/.test(tail)) return 'web'
  if (/(?:^|_)(?:task|subagent|invoke_subagent|agent|spawn|delegate|workflow)$/.test(tail)) return 'task'
  return 'other'
}

export function shortToolLabel(name: string): string {
  const kind = classifyToolKind(name)
  switch (kind) {
    case 'read': return 'Read'
    case 'edit': return 'Edit'
    case 'write': return 'Write'
    case 'bash': return 'Bash'
    case 'search': return 'Search'
    case 'web': return 'Web'
    case 'todo': return 'Todo'
    case 'task': return 'Task'
    case 'mcp': return truncateCodePoints(name.replace(/^mcp__?/i, ''), 24)
    default: return truncateCodePoints(name.split(/[.:/]/).pop() ?? name, 22)
  }
}

export function extractEditToolDiff(name: string, args: unknown): DiffRenderLine[] | undefined {
  if (!DIFF_TOOL_RE.test(name)) return undefined
  const obj = parseArgsObject(args)
  if (!obj) return undefined
  const out: DiffRenderLine[] = []
  let oldNum = 1
  let newNum = 1
  const pushPair = (oldVal: unknown, newVal: unknown, label?: string) => {
    if (typeof oldVal !== 'string' && typeof newVal !== 'string') return
    if (out.length >= MAX_DIFF_LINES - 1) return
    if (label) {
      out.push({ kind: 'hunk', text: label })
      oldNum = 1
      newNum = 1
    }
    if (typeof oldVal === 'string' && oldVal !== '') {
      for (const line of oldVal.replace(/\r\n/g, '\n').split('\n')) {
        if (out.length >= MAX_DIFF_LINES) break
        out.push({ kind: 'del', text: `-${line}`, oldLine: oldNum++ })
      }
    }
    if (typeof newVal === 'string' && newVal !== '') {
      for (const line of newVal.replace(/\r\n/g, '\n').split('\n')) {
        if (out.length >= MAX_DIFF_LINES) break
        out.push({ kind: 'add', text: `+${line}`, newLine: newNum++ })
      }
    }
  }
  const path = typeof obj.Path === 'string' ? obj.Path
    : typeof obj.path === 'string' ? obj.path
      : typeof obj.file_path === 'string' ? obj.file_path
        : typeof obj.TargetFile === 'string' ? obj.TargetFile : undefined
  if (path) out.push({ kind: 'meta', text: path })
  const edits = Array.isArray(obj.Edits) ? obj.Edits : Array.isArray(obj.ReplacementChunks) ? obj.ReplacementChunks : undefined
  if (edits && edits.length > 0) {
    edits.forEach((raw, idx) => {
      const e = asRecord(raw)
      if (!e) return
      pushPair(e.Target ?? e.TargetContent ?? e.old_string ?? e.oldText, e.Replacement ?? e.ReplacementContent ?? e.new_string ?? e.newText, edits.length > 1 ? `@@ edit ${idx + 1} @@` : undefined)
    })
  } else {
    pushPair(obj.Target ?? obj.TargetContent ?? obj.old_string ?? obj.oldText, obj.Replacement ?? obj.ReplacementContent ?? obj.new_string ?? obj.newText)
  }
  return out.some(l => l.kind === 'add' || l.kind === 'del') ? out : undefined
}

export function parseMarkdownBlocks(input: string): MdBlock[] {
  const lines = input.replace(/\r\n/g, '\n').split('\n')
  const blocks: MdBlock[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (!line.trim()) { i++; continue }
    const fence = line.match(/^(`{3,})([^\n]*)$/)
    if (fence) {
      const fenceMark = fence[1]!
      const lang = (fence[2] ?? '').trim().split(/\s+/)[0] ?? ''
      const buf: string[] = []
      i++
      while (i < lines.length && !lines[i]!.startsWith(fenceMark)) {
        buf.push(lines[i]!)
        i++
      }
      if (i < lines.length) i++
      blocks.push({ type: 'code', lang, code: buf.join('\n') })
      continue
    }
    const trimmed = line.trim()
    const mathOpen = trimmed.startsWith('$$') ? '$$' : trimmed.startsWith('\\[') ? '\\[' : undefined
    if (mathOpen) {
      const mathClose = mathOpen === '$$' ? '$$' : '\\]'
      let content = trimmed.slice(mathOpen.length)
      let j = i
      while (!content.trimEnd().endsWith(mathClose) && j + 1 < lines.length) {
        j += 1
        content += '\n' + lines[j]!
      }
      if (content.trimEnd().endsWith(mathClose)) {
        const tex = content.trimEnd().slice(0, -mathClose.length).trim()
        if (tex) {
          blocks.push({ type: 'math', tex })
          i = j + 1
          continue
        }
      }
      // Unclosed or empty display-math delimiter: emit raw text and advance so streaming never loops.
      blocks.push({ type: 'paragraph', text: lines.slice(i, j + 1).join('\n') })
      i = j + 1
      continue
    }
    const heading = line.match(/^(#{1,4})\s+(.+)$/)
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1]!.length, text: heading[2]! })
      i++
      continue
    }
    if (line.includes('|') && i + 1 < lines.length) {
      const headers = splitTableRow(line)
      const alignments = parseTableSeparator(lines[i + 1]!, headers.length)
      if (alignments) {
        const rows: string[][] = []
        i += 2
        while (i < lines.length && lines[i]!.trim() && lines[i]!.includes('|')) {
          const cells = splitTableRow(lines[i]!)
          const normalized = headers.map((_h, idx) => cells[idx] ?? '')
          rows.push(normalized)
          i++
        }
        blocks.push({ type: 'table', headers, alignments, rows })
        continue
      }
    }
    if (line.startsWith('> ')) {
      const buf: string[] = []
      while (i < lines.length && lines[i]!.startsWith('>')) {
        buf.push(lines[i]!.replace(/^>\s?/, ''))
        i++
      }
      blocks.push({ type: 'quote', text: buf.join('\n') })
      continue
    }
    const ul = line.match(/^\s*[-*+]\s+(.+)$/)
    const ol = line.match(/^\s*\d+\.\s+(.+)$/)
    if (ul || ol) {
      const ordered = !!ol
      const items: string[] = []
      const re = ordered ? /^\s*\d+\.\s+(.+)$/ : /^\s*[-*+]\s+(.+)$/
      while (i < lines.length) {
        const m = lines[i]!.match(re)
        if (!m) break
        items.push(m[1]!)
        i++
      }
      blocks.push({ type: 'list', ordered, items })
      continue
    }
    const buf: string[] = []
    while (i < lines.length) {
      const cur = lines[i]!
      const curTrim = cur.trim()
      if (!curTrim) break
      if (buf.length > 0 && (
        cur.startsWith('```')
        || curTrim.startsWith('$$')
        || curTrim.startsWith('\\[')
        || /^(#{1,4})\s+/.test(cur)
        || cur.startsWith('> ')
        || /^\s*(?:[-*+]|\d+\.)\s+/.test(cur)
        || (cur.includes('|') && i + 1 < lines.length && parseTableSeparator(lines[i + 1]!, splitTableRow(cur).length))
      )) break
      buf.push(cur)
      i++
    }
    if (buf.length) blocks.push({ type: 'paragraph', text: buf.join('\n') })
  }
  return blocks
}

export type InlineToken =
  | { type: 'text'; value: string }
  | { type: 'code'; value: string }
  | { type: 'math'; tex: string }
  | { type: 'bold'; value: string }
  | { type: 'italic'; value: string }
  | { type: 'link'; label: string; href: string }

const INLINE_RE = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\((https?:\/\/[^\s)]+)\)|\*[^*\n]+\*)/g

function findInlineMath(text: string, fromIndex: number, maxEnd = text.length): { end: number; tex: string } | undefined {
  const ch = text[fromIndex]
  const open = (text.startsWith('\\(', fromIndex) && !isEscapedAt(text, fromIndex))
    ? '\\('
    : (ch === '$' && text[fromIndex + 1] !== '$' && text[fromIndex - 1] !== '$' && !isEscapedAt(text, fromIndex))
      ? '$'
      : undefined
  if (!open) return undefined
  const start = fromIndex + open.length
  if (open === '$' && /\s/u.test(text[start] ?? ' ')) return undefined
  const close = open === '$' ? '$' : '\\)'
  let end = start
  while ((end = text.indexOf(close, end)) >= 0) {
    if (end + close.length > maxEnd) return undefined
    if (!isEscapedAt(text, end)) break
    end += close.length
  }
  if (end <= start) return undefined
  const tex = text.slice(start, end)
  if (tex.includes('\n')) return undefined
  if (open === '$' && (/\s/u.test(text[end - 1]!) || /[\d$]/u.test(text[end + 1] ?? ''))) return undefined
  return { end: end + close.length, tex }
}

export function parseInlineMarkdown(text: string): InlineToken[] {
  const tokens: InlineToken[] = []
  const pushText = (chunk: string) => {
    if (!chunk) return
    const prev = tokens.at(-1)
    if (prev && prev.type === 'text') prev.value += chunk
    else tokens.push({ type: 'text', value: chunk })
  }
  let pos = 0
  INLINE_RE.lastIndex = 0
  while (pos < text.length) {
    // Only inline code spans strictly preempt math so `$a * b + c * d$` is not split by italic `*`.
    const nextMatch = (() => {
      INLINE_RE.lastIndex = pos
      return INLINE_RE.exec(text)
    })()
    const nextCodePos = (() => {
      let search = pos
      while (search < text.length) {
        const tick = text.indexOf('`', search)
        if (tick < 0) return text.length
        const close = text.indexOf('`', tick + 1)
        if (close > tick) return tick
        search = tick + 1
      }
      return text.length
    })()
    let mathPos = -1
    let mathHit: { end: number; tex: string } | undefined
    for (let i = pos; i < nextCodePos; i++) {
      if (text[i] === '$' || (text[i] === '\\' && text[i + 1] === '(')) {
        const candidate = findInlineMath(text, i, nextCodePos)
        if (candidate) {
          mathPos = i
          mathHit = candidate
          break
        }
      }
    }
    if (mathHit && mathPos >= 0 && (!nextMatch || mathPos <= nextMatch.index)) {
      pushText(text.slice(pos, mathPos))
      tokens.push({ type: 'math', tex: mathHit.tex })
      pos = mathHit.end
      continue
    }
    if (!nextMatch) {
      pushText(text.slice(pos))
      break
    }
    const start = nextMatch.index
    if (start > pos) pushText(text.slice(pos, start))
    const raw = nextMatch[0]
    if (raw.startsWith('`') && raw.endsWith('`')) {
      tokens.push({ type: 'code', value: raw.slice(1, -1) })
    } else if (raw.startsWith('**') && raw.endsWith('**')) {
      tokens.push({ type: 'bold', value: raw.slice(2, -2) })
    } else if (raw.startsWith('[') && nextMatch[2]) {
      const labelEnd = raw.indexOf('](')
      tokens.push({ type: 'link', label: raw.slice(1, labelEnd), href: nextMatch[2] })
    } else if (raw.startsWith('*') && raw.endsWith('*')) {
      tokens.push({ type: 'italic', value: raw.slice(1, -1) })
    } else {
      pushText(raw)
    }
    pos = start + raw.length
  }
  return tokens
}

export type SessionUsageSummary = {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
}

export type SessionContextPressure = {
  used: number
  size: number
  ratio: number
}

export type SessionUsageSnapshot = {
  contextPressure?: SessionContextPressure | null
  tokenUsage?: SessionUsageSummary
}

export type TodoItem = {
  content: string
  status: 'completed' | 'in_progress' | 'pending'
}

const safeNonNeg = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined

/** Normalize ACP/Codex `{used, size}` or Harness `{contextWindow, projectedTokens?, pressureTokens?}`. */
export function parseContextPressure(value: unknown): SessionContextPressure | undefined {
  const obj = asRecord(value)
  if (!obj) return undefined
  const acpUsed = safeNonNeg(obj.used ?? obj.contextUsed)
  const acpSize = safeNonNeg(obj.size ?? obj.contextSize)
  if (acpUsed !== undefined && acpSize !== undefined && acpSize > 0) {
    return { used: acpUsed, size: acpSize, ratio: Math.min(1, Math.max(0, acpUsed / acpSize)) }
  }
  const harnessSize = safeNonNeg(obj.contextWindow)
  if (harnessSize === undefined || harnessSize <= 0) return undefined
  const harnessUsed = safeNonNeg(obj.projectedTokens) ?? safeNonNeg(obj.pressureTokens)
  if (harnessUsed === undefined) return undefined
  return { used: harnessUsed, size: harnessSize, ratio: Math.min(1, Math.max(0, harnessUsed / harnessSize)) }
}

/** Normalize Harness/Codex `tokenUsage` projection into disjoint total input/output/cache buckets. */
export function parseTokenUsage(value: unknown): SessionUsageSummary | undefined {
  const obj = asRecord(value)
  if (!obj) return undefined
  const uncached = safeNonNeg(obj.uncachedInputTokens)
  const output = safeNonNeg(obj.outputTokens)
  if (uncached === undefined || output === undefined) return undefined
  const hasCacheRead = Object.hasOwn(obj, 'cacheReadTokens') && obj.cacheReadTokens !== undefined
  const hasCacheWrite = Object.hasOwn(obj, 'cacheWriteTokens') && obj.cacheWriteTokens !== undefined
  const cacheRead = hasCacheRead ? safeNonNeg(obj.cacheReadTokens) : undefined
  const cacheWrite = hasCacheWrite ? safeNonNeg(obj.cacheWriteTokens) : undefined
  if ((hasCacheRead && cacheRead === undefined) || (hasCacheWrite && cacheWrite === undefined)) return undefined
  const inputTokens = uncached + (cacheRead ?? 0) + (cacheWrite ?? 0)
  if (!Number.isSafeInteger(inputTokens)) return undefined
  return {
    inputTokens,
    outputTokens: output,
    ...(cacheRead === undefined ? {} : { cacheReadTokens: cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWriteTokens: cacheWrite }),
  }
}

/** Cache-read share of billed prompt tokens; absent when no cache split is reported. */
export function cacheHitRate(usage: SessionUsageSummary): number | undefined {
  if (usage.cacheReadTokens === undefined || usage.inputTokens <= 0) return undefined
  return Math.min(1, Math.max(0, usage.cacheReadTokens / usage.inputTokens))
}

export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return '0'
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`
  if (tokens >= 10_000) return `${Math.round(tokens / 1_000)}k`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`
  return String(Math.round(tokens))
}

export function normalizeTodoItems(raw: unknown): TodoItem[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const items: TodoItem[] = []
  for (const entry of raw.slice(0, 100)) {
    const obj = asRecord(entry)
    if (!obj) continue
    const rawContent = typeof obj.content === 'string' ? obj.content
      : typeof obj.step === 'string' ? obj.step
        : typeof obj.task === 'string' ? obj.task
          : typeof obj.title === 'string' ? obj.title : undefined
    const content = rawContent?.trim()
    if (!content) continue
    const rawStatus = typeof obj.status === 'string' ? obj.status : 'pending'
    const status: TodoItem['status'] = (rawStatus === 'completed' || rawStatus === 'done')
      ? 'completed'
      : (rawStatus === 'in_progress' || rawStatus === 'inProgress')
        ? 'in_progress'
        : 'pending'
    items.push({ content: content.slice(0, 300), status })
  }
  return items
}

function isTodoToolName(name: unknown): boolean {
  if (typeof name !== 'string') return false
  return name === 'todo_write' || name === 'TodoWrite' || name.endsWith('todo_write') || name.endsWith('TodoWrite')
}

/** Extract the most recent todo checklist from history/stream records (newest wins, [] clears). */
export function extractLatestTodos(records: readonly HistoryLine[]): TodoItem[] {
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const row = records[i]!
    if (row.type !== 'todo/write' && row.type !== 'tool/call' && row.type !== 'assistant/message') continue
    const env = parseEnvelope(row.json)
    if (!env) {
      if (row.type === 'todo/write' && row.truncated) return []
      continue
    }
    const data = asRecord(env.event.data)
    if (!data) continue
    if (row.type === 'todo/write') {
      const todos = normalizeTodoItems(data.todos)
      if (todos !== undefined) return todos
      continue
    }
    if (row.type === 'tool/call') {
      const name = data.toolName ?? data.name
      if (!isTodoToolName(name)) continue
      const args = parseArgsObject(data.arguments ?? data.args ?? data.input)
      const todos = normalizeTodoItems(args?.todos)
      if (todos !== undefined) return todos
      continue
    }
    const msg = asRecord(data.message)
    const content = msg?.content ?? data.content
    if (Array.isArray(content)) {
      for (let j = content.length - 1; j >= 0; j -= 1) {
        const block = asRecord(content[j])
        if (!block || (block.type !== 'tool-call' && block.type !== 'tool_use')) continue
        if (!isTodoToolName(block.toolName ?? block.name)) continue
        const args = parseArgsObject(block.arguments ?? block.args ?? block.input)
        const todos = normalizeTodoItems(args?.todos)
        if (todos !== undefined) return todos
      }
    }
  }
  return []
}

/** Return the lowercase slash command prefix when draft is a single leading `/cmd` token. */
export function extractSlashQuery(draft: string): string | null {
  const match = /^\/([a-zA-Z0-9_-]*)$/.exec(draft)
  return match ? match[1]!.toLowerCase() : null
}

/** Return the `@file` token ending at `caret` when preceded by start-of-string or whitespace. */
export function extractMentionQuery(
  draft: string,
  caret: number,
): { start: number; end: number; query: string } | null {
  const end = Math.max(0, Math.min(draft.length, Math.floor(caret)))
  let i = end
  let scanned = 0
  while (i > 0 && scanned < 128) {
    const ch = draft[i - 1]!
    if (/\s/.test(ch) || /[\u0000-\u001f\u007f]/.test(ch)) break
    i -= 1
    scanned += 1
    if (ch === '@') {
      if (i > 0 && !/\s/.test(draft[i - 1]!)) return null
      const query = draft.slice(i + 1, end)
      if (/["'\u0000-\u001f\u007f]/.test(query)) return null
      return { start: i, end, query }
    }
  }
  return null
}

/** Format byte limits compactly for upload notices (e.g. `20 MiB`, `512 KiB`, `64 B`). */
export function formatByteLimit(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  const mib = 1024 * 1024
  if (bytes >= mib) {
    const val = bytes / mib
    return `${Number.isInteger(val) ? val : val.toFixed(1)} MiB`
  }
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`
  return `${Math.round(bytes)} B`
}
