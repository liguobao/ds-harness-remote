import { homedir as codexHistoryHome } from 'node:os'
import { normalizeNativeEventEntry } from '../acp/virtual-history.js'
import { normalizeTime } from '../codex/virtual-values.js'
import { normalizeCodexPathForCompare } from '../codex/workspace-authority.js'
import { isCodexNativeHistoryPage, type NativeEvent } from '../codex/virtual-history.js'
import { array, record, string, type JsonRecord } from '../virtual-harness-core.js'

export interface GoCodexHistory {
  events: JsonRecord[]
  hasEarlier: boolean
  // Private backfill for a directly attached reader. Not enumerable on the
  // result, so neither JSON nor a spread into a preview exposes the prefix.
  earlierEvents?: JsonRecord[]
  title?: string
  cwd?: string
  turn: number
  seq: number
  activeTurnId?: string
  draft?: import('../codex/visible-drafts.js').DraftSource
  desktopActivity?: import('../codex/desktop-activity.js').DesktopActivity
  historyOnly?: boolean
  revision?: number
  // Internal index only. Never add native turn identifiers to the Go wire events.
  promptTurns?: ReadonlyMap<number, string>
  terminal?: { id: string; previous: string | null | undefined; kind: string }
}

// Native-page fallback for peers that lack the dedicated text projection.
// Only project visible conversation text. Never replay tools or approvals.
export function goCodexHistory(page: unknown, threadId: string, cwd?: string, limit?: number): GoCodexHistory {
  if (!isCodexNativeHistoryPage(page, 'codex:' + threadId) ||
    (cwd && cwd !== '~' && page.header.cwd !== cwd)) throw new Error('history-mismatch')
  const history = projectText(page.records, page.hasMore, true, limit)
  return Object.assign(history, { cwd: page.header.cwd, turn: page.nextTurn, seq: page.cursor + 1, activeTurnId: page.activeTurnId })
}

function withEarlier(history: GoCodexHistory, earlier?: JsonRecord[], title?: string): GoCodexHistory {
  if (title) Object.defineProperty(history, 'title', { value: title, enumerable: false })
  if (earlier) Object.defineProperty(history, 'earlierEvents', { value: earlier, enumerable: false })
  return history
}

// Desktop may prefix a prompt with an attachment list or IDE context.
// Use just the request line and never synthesize titles from tool items.
function titleLine(value: unknown): string | undefined {
  if (typeof value !== 'string') return
  let text = value.slice(0, 8192).trimStart()
  if (/^#{1,3}\s*(?:Files mentioned by the user|Context from my IDE|My request)\b/i.test(text)) {
    const marker = /^#{1,3}[ \t]*My request(?: for Codex)?[ \t]*:[ \t]*/im.exec(text)
    if (!marker) return
    text = text.slice(marker.index + marker[0].length).trimStart()
  }
  const line = text.split(/[\r\n]/, 1)[0]!.replace(/\s+/g, ' ').trim()
  if (!line || /^<|^~~~|^[{[]|<\/?[a-z][\w:-]*\b[^>]*>/i.test(line)) return
  if (/^(?:#{1,3}\s*)?(?:AGENTS\.md\b|Files mentioned\b|Context from\b|Distinguish instructions\b|Automation(?: ID| memory)?\s*:|(?:system|developer|tool|assistant)\s*:)/i.test(line)) return
  return line.slice(0, 256).replace(/[\uD800-\uDBFF]$/, '').trimEnd() || undefined
}

// Only a complete automation control response is non-chat text. Prompts,
// quoted examples, code fences and ordinary replies containing it are retained.
const silentHeartbeat = /^\s*<heartbeat>\s*<automation_id>[a-fA-F0-9]{8}-(?:[a-fA-F0-9]{4}-){3}[a-fA-F0-9]{12}<\/automation_id>\s*<decision>DONT_NOTIFY<\/decision>\s*<message>[^<]*<\/message>\s*<\/heartbeat>\s*$/u

function textContent(value: unknown, user: boolean): string {
  if (typeof value === 'string') return value
  return array(value).map(part => {
    if (typeof part === 'string') return part
    const block = record(part)
    if (block.type !== 'text' && block.type !== 'input_text' && block.type !== 'output_text') return ''
    const text = string(block.text) ?? ''
    return user && !text.trim() ? string(block.content) ?? '' : text
  }).filter(part => !user || part.trim()).join(user ? '\n' : '')
}

function visibleText(item: JsonRecord): string {
  if (item.type === 'agentMessage') {
    const moderation = record(item.moderation)
    const display = record(moderation.display)
    if (moderation.moderated === true || moderation.display != null && display.mode !== 'show') return ''
    return string(item.text) ?? textContent(item.content ?? item.input, false)
  }
  for (const value of [item.content, item.input, string(item.text)]) {
    const text = textContent(value, true)
    if (text.trim()) return text
  }
  return ''
}

// Standalone desktop context stays visible with its native ID. A request
// appended to the envelope still owns the phone receipt.
function contextOnly(text: string): boolean {
  let body = text.trim()
  if (/^# AGENTS\.md instructions for [^\r\n]+\r?\n\s*<INSTRUCTIONS>/i.test(body)) {
    const end = /<\/INSTRUCTIONS>/i.exec(body)
    if (!end) return false
    body = body.slice(end.index + end[0].length).trimStart()
    if (!body) return true
  }
  if (/^<environment_context>/i.test(body)) {
    const end = /<\/environment_context>/i.exec(body)
    return !!end && end.index + end[0].length === body.length
  }
  if (/^#{1,3} (?:Context from my IDE|Files mentioned by the user):[ \t]*(?:\r?\n|$)/i.test(body)) {
    return body.split(/\r?\n/).slice(1).every(line =>
      !line.trim() || /^(?:#{1,3} (?:Active file|Open tabs|Selected text):|- |Image attachment: )/i.test(line))
  }
  return /^Automation: [^\r\n]+\r?\nAutomation ID: [^\r\n]+(?:\r?\nAutomation memory: [^\r\n]+)?(?:\r?\nLast run: [^\r\n]+)?$/i.test(body)
}

// Keep item identity and position for writer replay reconciliation. Only
// visible text is needed across pages, never a tool result or image body.
export function goTextItem(item: JsonRecord): JsonRecord {
  const { type, id, createdAt } = item
  if (type !== 'agentMessage' && type !== 'userMessage') return { id }
  const text = visibleText(item)
  return { type, id, createdAt, text, phase: item.phase, delivery: item.delivery == null ? null : true }
}

// A single huge response cannot fit the normal feed. On the direct Go
// reader split only these outliers into valid, independently replayable
// messages. Split at code point boundaries and count escaped JSON bytes.
function messageParts(text: string, splitLarge: boolean): string[] {
  if (!splitLarge || text.length < 120 * 1024 || Buffer.byteLength(JSON.stringify(text)) < 767 * 1024) return [text]
  const parts: string[] = []
  const budget = 40 * 1024
  let start = 0
  while (start < text.length) {
    let end = Math.min(text.length, start + budget)
    while (Buffer.byteLength(JSON.stringify(text.slice(start, end))) > budget + 2) end = start + Math.floor((end - start) / 2)
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!) && /[\uDC00-\uDFFF]/.test(text[end]!)) end--
    parts.push(text.slice(start, end))
    start = end
  }
  return parts
}

// Text first, then bound the reply. Tool payloads, reasoning and attachments
// must never crowd visible history out of the budget or appear in the feed.
export function goCodexThreadHistory(
  thread: JsonRecord, threadId: string, cwd?: string, limit?: number, splitLarge = false,
): GoCodexHistory {
  const path = string(thread.cwd)
  if (thread.id !== threadId || !Array.isArray(thread.turns) || (cwd && cwd !== '~' && path !== cwd)) {
    throw new Error('history-mismatch')
  }
  const historyOnly = thread.archived === true || thread.historyOnly === true || !path ||
    normalizeCodexPathForCompare(path) === normalizeCodexPathForCompare(codexHistoryHome())
  const events: JsonRecord[] = []
  let turn = 0
  let activeTurnId: string | undefined
  const promptTurns = new Map<number, string>()
  let terminal: GoCodexHistory['terminal']
  let title = limit === undefined ? titleLine(thread.name) ?? titleLine(thread.preview) : undefined
  for (const rawTurn of thread.turns) {
    const current = record(rawTurn)
    turn++
    const time = normalizeTime(current.createdAt) || normalizeTime(current.startedAt) || normalizeTime(thread.createdAt)
    const running = current.status === 'inProgress' || current.status === 'running'
    const turnId = string(current.id)
    if (running) activeTurnId = turnId
    let awaitingPrompt = true
    events.push({ type: 'turn.start', seq: events.length + 1, time, turn, origin: 'user' })
    for (const [index, rawItem] of array(current.items).entries()) {
      const item = record(rawItem)
      const user = item.type === 'userMessage'
      if (!user && item.type !== 'agentMessage') continue
      const text = visibleText(item)
      if (!text || (!user && silentHeartbeat.test(text))) continue
      if (limit === undefined && user && !title) title = titleLine(text)
      const id = string(item.id) || 'history-' + (string(current.id) || turn) + '-' + index
      // Decide before slicing the preview. Once the prompt or a reply is
      // visible, a later steer can never take the original receipt.
      if (awaitingPrompt && (!user || !contextOnly(text))) {
        awaitingPrompt = false
        if (user && turnId) promptTurns.set(events.length + 1, turnId)
      }
      const itemTime = normalizeTime(item.createdAt) || time
      for (const [part, body] of messageParts(text, splitLarge).entries()) {
        const base = { seq: events.length + 1, time: itemTime, turn }
        events.push(messageEvent(base, user, part ? id + '-part-' + part : id, body))
      }
    }
    if (running) continue
    const kind = current.status === 'failed' || current.error != null ? 'failed'
      : ['interrupted', 'cancelled', 'canceled', 'aborted'].includes(String(current.status)) ? 'cancelled' : 'completed'
    if (turn === thread.turns.length && turnId &&
      ['completed', 'failed', 'interrupted', 'cancelled', 'canceled', 'aborted'].includes(String(current.status))) {
      const previous = turn === 1 ? null : string(record(thread.turns[turn - 2]).id)
      terminal = { id: turnId, previous, kind }
    }
    events.push({ type: 'turn.end', seq: events.length + 1, turn, reason: { kind },
      time: normalizeTime(current.updatedAt) || normalizeTime(current.completedAt) || time })
  }
  const bounded = boundedText(events, limit)
  if (limit !== undefined && bounded.hasEarlier) {
    const first = Number(bounded.events[0]?.seq ?? events.length + 1)
    for (const seq of promptTurns.keys()) if (seq < first) promptTurns.delete(seq)
  }
  return withEarlier({ ...bounded, promptTurns, terminal, cwd: historyOnly ? '~' : path, seq: events.length, turn, activeTurnId,
    ...(typeof thread.updatedAt === 'number' && Number.isFinite(thread.updatedAt) ? { revision: thread.updatedAt } : {}),
    ...(historyOnly ? { historyOnly: true } : {}) }, limit === undefined ? events.slice(0, events.length - bounded.events.length) : undefined, title)
}

// Go clears a pending send only after observing its original ID. Restore it
// on this device's projection without modifying the stored or shared history.
export function restorePromptIds(history: GoCodexHistory, ids: ReadonlyMap<string, string>): GoCodexHistory {
  const turns = history.promptTurns
  if (!turns?.size || !ids.size) return history
  let changed = false
  const restore = (event: JsonRecord) => {
    if (event.type !== 'user.message' || typeof event.seq !== 'number') return event
    const turnId = turns.get(event.seq)
    const id = turnId && ids.get(turnId)
    if (!id || (id === event.id && id === event.anchor)) return event
    changed = true
    return { ...event, id, anchor: id }
  }
  const events = history.events.map(restore)
  const earlier = history.earlierEvents?.map(restore)
  if (!changed) return history
  const bounded = boundedText(events)
  if (earlier && bounded.hasEarlier) earlier.push(...events.slice(0, events.length - bounded.events.length))
  return withEarlier({ ...history, events: bounded.events, hasEarlier: history.hasEarlier || bounded.hasEarlier }, earlier, history.title)
}

export function goAcpHistory(value: unknown, cwd: string) {
  const page = record(value)
  if (!Array.isArray(page.events) || typeof page.running !== 'boolean' || typeof page.hasMore !== 'boolean') {
    throw new Error('history-unavailable')
  }
  const entries = page.events.map(value => {
    const entry = normalizeNativeEventEntry(value)
    if (!entry || !Number.isSafeInteger(entry.event.seq) || entry.event.seq < 0) throw new Error('history-invalid')
    return entry
  })
  return { ...projectText(entries, page.hasMore), cwd, running: page.running, activeTurnId: undefined }
}

function projectText(records: readonly { event: NativeEvent }[], hasMore: boolean, codex = false, limit?: number) {
  const events: JsonRecord[] = []
  let seq = 0
  let turn = 0
  for (const { event } of records) {
    seq = Math.max(seq, event.seq + 1)
    const data = record(event.data)
    if (typeof data.turn === 'number') turn = data.turn
    const base = { seq: event.seq + 1, time: event.time, turn }
    if (event.type === 'turn/start') {
      events.push({ ...base, type: 'turn.start', origin: 'user' })
    } else if (event.type === 'turn/end') {
      const reason = record(data.reason).kind
      const kind = reason === 'completed' ? 'completed' : reason === 'interrupted' ? 'cancelled' : 'failed'
      events.push({ ...base, type: 'turn.end', reason: { kind } })
    } else if (event.type === 'user/message' || event.type === 'assistant/message') {
      const user = event.type === 'user/message'
      const message = user ? data : record(data.message)
      const text = array(message.content).map(record).filter(block => block.type === 'text')
        .map(block => string(block.text) ?? '').join('')
      if (!text) continue
      const id = string(message.id) || 'history-' + event.seq
      events.push(messageEvent(base, user, id, text))
    }
  }
  const bounded = boundedText(events, limit)
  return withEarlier({ ...bounded, hasEarlier: hasMore || bounded.hasEarlier, turn, seq },
    codex && limit === undefined ? events.slice(0, events.length - bounded.events.length) : undefined)
}

function messageEvent(base: JsonRecord, user: boolean, id: string, text: string): JsonRecord {
  return user
    ? { ...base, type: 'user.message', id, anchor: id, source: 'user', text, blocks: [] }
    : { ...base, type: 'assistant.message', canonical: true, attemptId: id, anchor: id, blocks: [{ type: 'text', text }] }
}

function boundedText(events: JsonRecord[], limit?: number) {
  // Previews have no cursor. Empty completed turns must not fill an entire
  // window and hide older messages. Keep native seq values and active starts,
  // and leave the contiguous direct replay (including its backfill) intact.
  if (limit !== undefined && events.length > 1000) {
    events = events.filter((event, i) => {
      if (event.type === 'turn.start') return events[i + 1]?.type !== 'turn.end' || events[i + 1]?.turn !== event.turn
      if (event.type === 'turn.end') return events[i - 1]?.type !== 'turn.start' || events[i - 1]?.turn !== event.turn
      return true
    })
  }
  // Leave room for host.state and feed envelopes in the 1 MiB replay buffer.
  let bytes = 2
  let start = events.length
  let messages = 0
  while (start > 0 && events.length - start < 1000) {
    const event = events[start - 1]!
    const message = event.type === 'assistant.message' || event.type === 'user.message'
    if (message && limit !== undefined && messages >= limit) break
    bytes += Buffer.byteLength(JSON.stringify(event)) + (start === events.length ? 0 : 1)
    if (bytes > 768 * 1024) break
    if (message) messages++
    start--
  }
  if (start > 0 && !messages && events.length - start < 1000) throw new Error('history-too-large')
  return { events: events.slice(start), hasEarlier: start > 0 }
}
