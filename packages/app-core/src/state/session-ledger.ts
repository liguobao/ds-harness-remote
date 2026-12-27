import type { ChatItem, ChatMessage } from '../types'

function revision(item: ChatItem): number {
  return item.nativeRevisionSeq ?? item.nativeSeq ?? item.nativeOrderSeq ?? -1
}

export function isNewerRevision(item: ChatItem, other: ChatItem): boolean {
  return revision(item) > revision(other)
}

/** A turn/end does not advance the reply revision. Compare its evidence separately. */
export function reconcileMatchedItem(history: ChatItem, live: ChatItem): ChatItem {
  if (history.sessionId !== live.sessionId) return history
  const delta = revision(live) - revision(history)
  if (delta > 0) return live
  if (delta !== 0 || history.kind !== 'message' || history.role !== 'assistant'
    || live.kind !== 'message' || live.role !== 'assistant'
    || history.id !== live.id) return history
  return reconcileAssistantOutcome(history, live)
}

export function reconcileAssistantOutcome(history: ChatMessage, live: ChatMessage): ChatMessage {
  const nativeMatch = history.acpMessageId !== undefined && history.acpMessageId === live.acpMessageId
  const end = live.turnEnd
  const snapshot = history.turnEnd
  if (!end || history.sessionId !== live.sessionId) return history
  if (nativeMatch && !snapshot) return { ...history, turnEnd: end }
  if (end.reason === 'completed' || snapshot?.reason !== 'completed'
    || end.time < snapshot.time) return history
  const turn = end.turnId ?? live.turn
  if (nativeMatch) {
    if (end.turnId && snapshot.turnId && end.turnId !== snapshot.turnId) return history
  } else if (!turn || turn !== (snapshot.turnId ?? history.turn)) return history
  return { ...history, turnEnd: end }
}
