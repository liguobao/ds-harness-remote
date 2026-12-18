import { normalizeNativeEventEntry } from '../acp/virtual-history.js'
import { isCodexNativeHistoryPage, type NativeEvent } from '../codex/virtual-history.js'
import { array, record, string, type JsonRecord } from '../virtual-harness-core.js'

// Both preview and the initial live feed use the same authorized history page.
// Only project visible conversation text. Never replay tools or approvals.
export function goCodexHistory(page: unknown, threadId: string, cwd?: string) {
  if (!isCodexNativeHistoryPage(page, 'codex:' + threadId) ||
    (cwd && cwd !== '~' && page.header.cwd !== cwd)) throw new Error('history-mismatch')
  return { ...projectText(page.records, page.hasMore), cwd: page.header.cwd,
    turn: page.nextTurn, seq: page.cursor + 1, activeTurnId: page.activeTurnId }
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

function projectText(records: readonly { event: NativeEvent }[], hasMore: boolean) {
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
      events.push(user
        ? { ...base, type: 'user.message', id, anchor: id, source: 'user', text, blocks: [] }
        : { ...base, type: 'assistant.message', canonical: true, attemptId: id, anchor: id, blocks: [{ type: 'text', text }] })
    }
  }
  // Leave room for host.state and feed envelopes in the 1 MiB replay buffer.
  let bytes = 0
  let start = events.length
  while (start > 0 && events.length - start < 1000) {
    bytes += Buffer.byteLength(JSON.stringify(events[start - 1]))
    if (bytes > 768 * 1024) break
    start--
  }
  if (start > 0 && !events.slice(start).some(event => event.type === 'assistant.message' || event.type === 'user.message')) {
    throw new Error('history-too-large')
  }
  return { events: events.slice(start), hasEarlier: hasMore || start > 0, turn, seq }
}
