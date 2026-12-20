const DEFAULT_ACP_HISTORY_PAGE_MESSAGES = 60
const MAX_ACP_HISTORY_PAGE_MESSAGES = 200
const COUNTED_HISTORY_EVENT_TYPES = new Set([
  'user/message',
  'assistant/message',
  'system/message',
  'developer/message',
])

export interface AcpHistoryPageSlice {
  events: unknown[]
  hasMore: boolean
  oldestSeq?: number
}

/**
 * Slices ACP session history events to at most `maxMessages` visible message/tool rows
 * strictly before `beforeSeq`, keeping interleaved `tool/call`+`tool/result` pairs and
 * leading `turn/start`+`step/start` lifecycle markers intact.
 */
export function sliceAcpHistoryEvents(
  events: readonly unknown[],
  beforeSeq?: number,
  maxMessages: number = DEFAULT_ACP_HISTORY_PAGE_MESSAGES,
): AcpHistoryPageSlice {
  const limit = Math.max(1, Math.min(MAX_ACP_HISTORY_PAGE_MESSAGES, Math.floor(maxMessages)))
  const cutoff = beforeSeq === undefined
    ? events.length
    : events.findIndex(row => {
        const seq = acpHistoryEventSeq(row)
        return seq !== undefined && seq >= beforeSeq
      })
  const pool = cutoff === -1 ? events : events.slice(0, cutoff)
  if (pool.length === 0) return { events: [], hasMore: false }

  let startIndex = pool.length
  let visibleCount = 0
  const remainingCalls = new Map<string, number>()
  for (const row of pool) {
    const event = innerEvent(row)
    if (event?.type !== 'tool/call') continue
    const id = extractToolCallId(event.data)
    if (id !== undefined) remainingCalls.set(id, (remainingCalls.get(id) ?? 0) + 1)
  }
  const neededToolCalls = new Set<string>()
  for (let index = pool.length - 1; index >= 0; index -= 1) {
    if (visibleCount >= limit && neededToolCalls.size === 0) break
    startIndex = index
    const inner = innerEvent(pool[index])
    const type = typeof inner?.type === 'string' ? inner.type : ''
    if (type === 'tool/result') {
      const callId = extractToolCallId(inner?.data)
      if (callId !== undefined && remainingCalls.has(callId)) neededToolCalls.add(callId)
      continue
    }
    if (type === 'tool/call') {
      const callId = extractToolCallId(inner?.data)
      if (callId !== undefined) {
        neededToolCalls.delete(callId)
        const remaining = (remainingCalls.get(callId) ?? 1) - 1
        if (remaining === 0) remainingCalls.delete(callId)
        else remainingCalls.set(callId, remaining)
      }
      visibleCount += 1
      continue
    }
    if (COUNTED_HISTORY_EVENT_TYPES.has(type)) visibleCount += 1
  }

  while (startIndex > 0) {
    const prevType = innerEvent(pool[startIndex - 1])?.type
    if (prevType !== 'turn/start' && prevType !== 'step/start') break
    startIndex -= 1
  }

  const sliced = pool.slice(startIndex)
  const oldestSeq = acpHistoryEventSeq(sliced[0])
  return {
    events: sliced,
    hasMore: startIndex > 0,
    ...(oldestSeq !== undefined ? { oldestSeq } : {}),
  }
}

function innerEvent(row: unknown): Record<string, unknown> | undefined {
  if (!isRecord(row)) return undefined
  if (row.type === 'event' && isRecord(row.event)) return row.event
  return row
}

export function acpHistoryEventSeq(row: unknown): number | undefined {
  const seq = innerEvent(row)?.seq
  return typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0 ? seq : undefined
}

function extractToolCallId(data: unknown): string | undefined {
  if (!isRecord(data)) return undefined
  const message = isRecord(data.message) ? data.message : undefined
  const source = message && isRecord(message.source) ? message.source : undefined
  if (typeof source?.callId === 'string' && source.callId.length > 0) return source.callId
  if (typeof data.callId === 'string' && data.callId.length > 0) return data.callId
  if (typeof data.id === 'string' && data.id.length > 0) return data.id
  return undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
