import { filterHistoryTools, TOOL_EVENT_TYPES } from './filter-history-tools.js'
import { compactBotRound } from './compact-bot-round.js'

/** Read-only history projection. Tool filtering is a separate, negotiated step before field compaction. */
const LIMIT = 512
const MARKER = '\n[Compact history: output omitted]'
/**
 * Total characters one projection may spend on preserved group rounds. The
 * compact snapshot is a single secure frame (4 MiB ceiling) and the Android
 * follow stream has no transfer fallback, so growth has to stay far below it.
 */
const ROUND_BUDGET = 128 * 1024
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

type Budget = { remaining: number }

/** Keep a recognised group round inside the document budget, else fall back to a bounded prefix. */
function preservedRound(text: string, budget: Budget): { text: string; preserved: boolean } | undefined {
  const round = compactBotRound(text)
  if (round === undefined) return undefined
  if (budget.remaining >= LIMIT && round.length <= budget.remaining) {
    budget.remaining -= round.length
    return { text: round, preserved: true }
  }
  return { text: text.slice(0, LIMIT) + MARKER, preserved: false }
}

function summary(value: unknown, budget: Budget): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? ''
  if (text.length <= LIMIT) return text
  return preservedRound(text, budget)?.text ?? text.slice(0, LIMIT) + MARKER
}

function toolValue(value: unknown, budget: Budget): unknown {
  if (Array.isArray(value)) return value.map(item => toolValue(item, budget))
  if (!object(value)) return value
  const result: Record<string, unknown> = { ...value }
  for (const [key, child] of Object.entries(value)) {
    if (['input', 'arguments', 'output', 'result', 'rawInput', 'rawOutput', 'uiResultMeta', 'meta', 'argumentsDelta', 'code'].includes(key)) {
      result[key] = typeof child === 'string' ? summary(child, budget) : { summary: summary(child, budget) }
    } else if (key === 'content' && Array.isArray(child)) {
      let previews = 0
      const blocks = child.flatMap(block => {
        if (object(block) && block.type === 'image') return [{ ...block }]
        // Keep every tool correlation block, even when several share a message.
        if (object(block) && (block.type === 'tool-call' || block.type === 'tool-result')) return [toolValue(block, budget)]
        const preview = object(block) ? block.text ?? block : block
        // A recognised group round is conversation content: keep it even when it
        // would fall outside the two-preview budget. Earlier previews already go
        // through summary(), which preserves the same shape.
        const round = typeof preview === 'string' && preview.length > LIMIT && previews >= 2
          ? preservedRound(preview, budget) : undefined
        if (round?.preserved) return [{ type: 'text', text: round.text }]
        if (previews++ >= 2) return []
        return [{ type: 'text', text: summary(preview, budget) }]
      })
      // An omitted block must never turn a failed result into a success.
      if (child.some(block => object(block) && block.isError === true) && object(blocks[0])) blocks[0].isError = true
      result[key] = blocks
    } else if (key === 'text' && typeof child === 'string') result[key] = summary(child, budget)
    else result[key] = toolValue(child, budget)
  }
  return result
}

function compactMessageSource(value: unknown, isInjectedUser: boolean): unknown {
  if (!object(value)) return value
  let next: Record<string, unknown> = value
  if ('replayState' in next) {
    const { replayState: _replayState, ...rest } = next
    next = rest
  }
  if (isInjectedUser) {
    const { entries: _entries, sections: _sections, changes: _changes, baselineIdentity: _baselineIdentity, ...rest } = next
    next = rest
  }
  return next
}

/**
 * Usage carried by the last usage chunk of a V3 `assistant/message.data.stream`.
 * Mirrors the Android `nativeUsage()` fallback, so omitting `stream` from the
 * compact projection never hides Token usage that client could still derive.
 */
function streamUsage(stream: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(stream)) return undefined
  for (let index = stream.length - 1; index >= 0; index--) {
    const row = stream[index]
    if (object(row) && row.type === 'chunk' && object(row.chunk) && row.chunk.type === 'usage') {
      return object(row.chunk.usage) ? row.chunk.usage : undefined
    }
  }
  return undefined
}

function messageValue(value: unknown, budget: Budget, isInjectedUser = false): unknown {
  if (Array.isArray(value)) return value.map(item => messageValue(item, budget, isInjectedUser))
  if (!object(value)) return value
  if (value.type === 'tool-call' || value.type === 'tool-result') return toolValue(value, budget)
  if (value.type === 'text' && typeof value.text === 'string' && value.text.length > LIMIT) {
    if (isInjectedUser) return { ...value, text: summary(value.text, budget) }
    const round = preservedRound(value.text, budget)
    if (round !== undefined) return { ...value, text: round.text }
  }
  const out: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value)) {
    if (key === 'stream') continue
    if (key === 'source') out[key] = compactMessageSource(child, isInjectedUser)
    else out[key] = messageValue(child, budget, isInjectedUser)
  }
  // An explicit top-level usage keeps priority, exactly like the client fallback.
  if (value.usage === undefined || value.usage === null) {
    const usage = streamUsage(value.stream)
    if (usage !== undefined) out.usage = messageValue(usage, budget, isInjectedUser)
  }
  return out
}

const PRESERVED_USER_SOURCE_KINDS = new Set(['user', 'user-question-reply', 'bot', 'schedule'])

/**
 * Only non-human context injections carry an explicit `source.kind` other than
 * preserved conversational user/bot/schedule/question-reply records (e.g.
 * `'agent-instructions'`, `'skill-catalog'`, `'runtime-context'`).
 * Human prompts and structured DS-Bot replies are never truncated.
 */
function isInjectedUserEvent(event: Record<string, unknown>): boolean {
  const data = object(event.data) ? event.data : undefined
  const msg = data && object(data.message) ? data.message : data
  const src = msg && object(msg.source) ? msg.source : undefined
  return Boolean(src && typeof src.kind === 'string' && !PRESERVED_USER_SOURCE_KINDS.has(src.kind))
}

function requestHeaderEvent(event: Record<string, unknown>): Record<string, unknown> {
  if (!object(event.data) || !object(event.data.header)) return event
  const { tools: _tools, system: _system, ...restHeader } = event.data.header
  return { ...event, data: { ...event.data, header: restHeader } }
}

function agentBridgeToolEvent(event: Record<string, unknown>): unknown {
  if (!object(event.data)) return event
  const data = { ...event.data }
  for (const key of ['input', 'output', 'error']) {
    if (typeof data[key] === 'string') data[key] = bridgePreview(data[key])
  }
  if (Array.isArray(data.diffs)) {
    data.diffs = data.diffs.map(diff => object(diff) && typeof diff.unifiedDiff === 'string'
      ? { ...diff, unifiedDiff: bridgePreview(diff.unifiedDiff) } : diff)
  }
  return { ...event, data }
}

function bridgePreview(text: string): string {
  if (text.length <= LIMIT) return text
  const end = text.codePointAt(LIMIT - 1)! > 0xffff ? LIMIT - 1 : LIMIT
  return text.slice(0, end) + MARKER
}

function project(value: unknown, budget: Budget): unknown {
  if (Array.isArray(value)) return value.map(item => project(item, budget))
  if (!object(value)) return value
  // Only history containers and recognized events are projected. Other RPCs never use this helper.
  if (object(value.event)) {
    const eventType = String(value.event.type)
    if (eventType === 'plugin:agent-bridge/tool') return { ...value, event: agentBridgeToolEvent(value.event) }
    if (TOOL_EVENT_TYPES.has(eventType)) {
      const { view, ...rest } = value
      const event = toolValue(value.event, budget) as Record<string, unknown>
      const data = object(event.data) ? event.data : {}
      const title = object(view) && object(view.view) ? view.view.title : undefined
      return { ...rest, event: { ...event, data: { ...data, ...(typeof title === 'string' && !data.name && !data.toolName ? { toolName: title } : {}) } } }
    }
    if (eventType === 'request/header') return { ...value, event: requestHeaderEvent(value.event) }
    if (eventType === 'assistant/message') return { ...value, event: messageValue(value.event, budget, false) }
    if (eventType === 'user/message') return { ...value, event: messageValue(value.event, budget, isInjectedUserEvent(value.event)) }
  }
  if (typeof value.type === 'string') {
    if (value.type === 'plugin:agent-bridge/tool') return agentBridgeToolEvent(value)
    if (TOOL_EVENT_TYPES.has(value.type)) return toolValue(value, budget)
    if (value.type === 'request/header') return requestHeaderEvent(value)
    if (value.type === 'assistant/message') return messageValue(value, budget, false)
    if (value.type === 'user/message') return messageValue(value, budget, isInjectedUserEvent(value))
  }
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, project(child, budget)]))
}

export function compactHistory<T>(value: T, filterTools = false): T {
  return project(filterTools ? filterHistoryTools(value) : value, { remaining: ROUND_BUDGET }) as T
}
