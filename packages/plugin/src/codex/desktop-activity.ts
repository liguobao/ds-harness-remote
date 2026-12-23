import { array, record, string, type JsonRecord } from '../virtual-harness-core.js'

// A separate app-server rewrites InProgress to Interrupted when its own
// thread manager has no writer. The paginated timeline still has the real
// turn boundaries. Never ask for a resume or publish raw timeline items.
export interface DesktopActivity {
  turnId: string
  itemId: string
  until: number
}

type Read = (method: string, params: unknown, timeout: number) => Promise<unknown>
const freshness = 120_000

function ordinaryFinal(item: JsonRecord) {
  return item.type === 'agentMessage' && item.phase === 'final_answer' && item.delivery == null
}

export function desktopCandidate(thread: JsonRecord) {
  if (thread.historyMode !== 'paginated' || thread.archived === true || record(thread.status).type !== 'notLoaded') return
  const last = record(array(thread.turns).at(-1))
  if (last.status !== 'interrupted' || last.completedAt !== null || last.durationMs != null || last.error != null) return
  const turnId = string(last.id)
  const items = array(last.items)
  const itemId = string(record(items.at(-1)).id)
  // An immediately delivered progress update can have phase final_answer
  // while its turn keeps running. Only an ordinary final reply is terminal.
  if (!turnId || !itemId || items.some(raw => ordinaryFinal(record(raw)))) return
  return { turnId, itemId }
}

// Check only the newest page. An overlap is mandatory. A gap, a new message,
// any closing boundary (even an interruption without a timestamp) or a
// different turn needs a canonical read. Cursor data is private to the Host.
export async function desktopActivity(
  read: Read, check: () => void, threadId: string, cursor: Pick<DesktopActivity, 'turnId' | 'itemId'>,
  previous?: DesktopActivity,
): Promise<DesktopActivity | undefined> {
  check()
  const result = await read('thread/timeline/list', { threadId, limit: 8 }, 3000)
  check()
  const page = array(record(result).data).map(record)
  if (page.some(entry => entry.turnId === cursor.turnId && entry.type === 'turnCompleted')) return
  const overlap = page.findIndex(entry => entry.type === 'item' && entry.turnId === cursor.turnId &&
    record(entry.item).id === cursor.itemId)
  if (overlap < 0) return
  const tail = page.slice(overlap)
  for (const [i, entry] of tail.entries()) {
    const item = record(entry.item)
    if (entry.type !== 'item' || entry.turnId !== cursor.turnId || !string(item.id) ||
      (i > 0 && previous && (item.type === 'agentMessage' || item.type === 'userMessage'))) return
  }
  const newest = record(tail.at(-1)?.item)
  if (ordinaryFinal(newest)) return
  if (previous && tail.length === 1) return previous.until > Date.now() ? previous : undefined
  // updatedAt can also reflect edits to the title. Require a recent item
  // timestamp so opening an abandoned session does not restart its spinner.
  const recent = await read('thread/items/list', { threadId, limit: 1, sortDirection: 'desc' }, 3000)
  check()
  const event = record(array(record(recent).data)[0])
  if (event.turnId !== cursor.turnId || record(event.item).id !== newest.id) return
  const at = event.completedAtMs ?? event.startedAtMs
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at > Date.now() + 5000 || at + freshness <= Date.now()) return
  // If a visible item raced the initial full read, keep the original cursor
  // so the very next probe reconciles the missing text.
  return { turnId: cursor.turnId, itemId: previous ? String(newest.id) : cursor.itemId, until: at + freshness }
}
