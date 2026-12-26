import type { ChatItem } from '../types'

function revision(item: ChatItem): number {
  return item.nativeRevisionSeq ?? item.nativeSeq ?? item.nativeOrderSeq ?? -1
}

/** A turn/end does not advance the reply revision. Compare its evidence separately. */
export function reconcileMatchedItem(history: ChatItem, live: ChatItem): ChatItem {
  const delta = revision(live) - revision(history)
  if (delta > 0) return live
  if (delta !== 0 || history.kind !== 'message' || history.role !== 'assistant'
    || live.kind !== 'message' || live.role !== 'assistant'
    || history.sessionId !== live.sessionId || history.id !== live.id) return history

  const end = live.turnEnd
  const snapshot = history.turnEnd
  if (!end || end.reason === 'completed' || snapshot?.reason !== 'completed'
    || end.time < snapshot.time) return history
  const turn = end.turnId ?? live.turn
  if (!turn || turn !== (snapshot.turnId ?? history.turn)) return history
  return { ...history, turnEnd: end }
}
