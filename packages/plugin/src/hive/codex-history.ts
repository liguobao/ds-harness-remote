import { isCodexNativeHistoryPage } from '../codex/virtual-history.js'
import { array, record, string, type JsonRecord } from '../virtual-harness-core.js'

// Both preview and the initial live feed use the same authorized history page.
// Only project visible conversation text. Never replay tools or approvals.
export function goCodexHistory(page: unknown, threadId: string, cwd?: string) {
  if (!isCodexNativeHistoryPage(page, 'codex:' + threadId) ||
    (cwd && cwd !== '~' && page.header.cwd !== cwd)) throw new Error('history-mismatch')
  const events: JsonRecord[] = []
  let turn = 0
  for (const { event } of page.records) {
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
  return { cwd: page.header.cwd, events: events.slice(start), hasEarlier: page.hasMore || start > 0,
    turn: page.nextTurn, seq: page.cursor + 1, activeTurnId: page.activeTurnId }
}
