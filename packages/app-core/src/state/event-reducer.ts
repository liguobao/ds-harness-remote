import type { HistoryEntry, ApprovalOutcome, ChatFile, ChatItem, ChatMessage, MuxStreamFrame, NativeSessionEvent, ToolActivity, ToolDisplayDetail } from '../types'
import { parseMessageFileAttachmentBlock } from '../screens/chat/submitted-files'

type UnknownRecord = Record<string, unknown>

const MAX_TOOL_DETAIL_CHARS = 64_000
const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const DATA_IMAGE_URL = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/u
const VISIBLE_MESSAGE_CHAR_RE = /[^\s\u00AD\u034F\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/u
const NON_BASE64_CHAR_RE = /[^A-Za-z0-9+/]/

/** Fold a native history event window into ordered chat items. */
export function foldHistory(events: HistoryEntry[], sessionId: string, captureContext = false): ChatItem[] {
  if (events.length === 0) return []
  let items: ChatItem[] = []
  // Maintain an O(1) index for active streaming assistant messages during bulk folding.
  const streamIndex = new Map<string, number>()
  let hasUnownedPending = false
  for (let i = 0; i < events.length; i += 1) {
    const entry = events[i]!
    const event = entry.event
    // Fast O(1) path for assistant/chunk (dominant event type in history windows).
    if (event.type === 'assistant/chunk' && !hasUnownedPending) {
      const data = isRecord(event.data) ? event.data : {}
      const chunk = isRecord(data.chunk) ? data.chunk : {}
      if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
        const delta = typeof chunk.text === 'string' ? chunk.text : ''
        if (delta.length === 0) continue
        const streamId = `stream:${stepKey(event)}`
        const existingIdx = streamIndex.get(streamId)
        const time = typeof event.time === 'number' && Number.isFinite(event.time) && event.time > 0 ? event.time : undefined
        const eventTurn = replyGroup(data)
        const usage = nativeUsage(data)
        if (existingIdx !== undefined) {
          const existing = items[existingIdx]
          if (existing !== undefined && existing.kind === 'message' && existing.id === streamId) {
            const updated: ChatMessage = chunk.type === 'reasoning-delta'
              ? { ...existing, reasoning: `${existing.reasoning ?? ''}${delta}`, streaming: true, streamingPhase: 'reasoning' }
              : { ...existing, text: `${existing.text}${delta}`, streaming: true, streamingPhase: 'text' }
            items[existingIdx] = finalizeNativeItem(updated, existing, event, time, eventTurn, usage)
            continue
          }
        }
        if (!hasVisibleMessageText(delta)) continue
        const created: ChatMessage = {
          kind: 'message', id: streamId, sessionId, role: 'assistant',
          ...(eventTurn === undefined ? {} : { replyGroup: eventTurn }),
          text: chunk.type === 'text-delta' ? delta : '',
          ...(chunk.type === 'reasoning-delta' ? { reasoning: delta } : {}),
          streaming: true,
          streamingPhase: chunk.type === 'reasoning-delta' ? 'reasoning' : 'text',
          createdAt: now(data),
        }
        const finalized = finalizeNativeItem(created, undefined, event, time, eventTurn, usage)
        streamIndex.set(streamId, items.length)
        items.push(finalized)
        continue
      }
    }
    const prevLen = items.length
    const prevRef = items
    items = applyNativeEvent(items, event, sessionId, entry.view, captureContext)
    if (items !== prevRef || items.length !== prevLen) {
      // Rebuild sparse stream index only when non-chunk events restructure or mutate the array.
      streamIndex.clear()
      hasUnownedPending = false
      for (let j = 0; j < items.length; j += 1) {
        const it = items[j]!
        if (it.kind === 'message' && it.id.startsWith('stream:')) {
          // Match applyAssistantChunk's first-match semantics, including settled streams
          // that may receive a late chunk after turn/end.
          if (!streamIndex.has(it.id)) streamIndex.set(it.id, j)
        } else if (it.turn === undefined && (it.kind === 'approval' || it.kind === 'question') && it.outcome === undefined) {
          hasUnownedPending = true
        }
      }
    }
  }
  return items
}

/** Apply one live mux frame to the current chat items. */
export function applyMuxFrame(current: ChatItem[], frame: MuxStreamFrame, captureContext = false): ChatItem[] {
  const payload = frame.payload
  if (payload.type === 'session/event' && isRecord(payload.event)) {
    const sessionId = stringValue(payload.sessionId)
    if (sessionId === undefined) return current
    return applyNativeEvent(current, payload.event as NativeSessionEvent, sessionId, historyView(payload.view), captureContext)
  }
  if (payload.type === 'approval/requested') {
    return addApproval(current, payload as unknown as UnknownRecord, frame.rpcId)
  }
  if (payload.type === 'approval/resolved') {
    return resolveApproval(current, payload as unknown as UnknownRecord)
  }
  if (payload.type === 'question/requested') {
    return addQuestion(current, payload as unknown as UnknownRecord, frame.rpcId)
  }
  if (payload.type === 'question/resolved') {
    return resolveQuestion(current, payload as unknown as UnknownRecord)
  }
  return current
}

/**
 * Project the Harness turn lifecycle carried by a mux frame into the session
 * list state. The message reducer intentionally ignores lifecycle events, but
 * the UI still needs `turn/end` to clear its generating indicator after a
 * completed or cancelled turn.
 */
export function sessionRunningForMuxFrame(frame: MuxStreamFrame): boolean | undefined {
  const payload = frame.payload
  if (payload.type !== 'session/event' || payload.event === undefined) return undefined
  if (payload.event.type === 'turn/start') return true
  if (payload.event.type === 'turn/end') return false
  return undefined
}

/** Route one aggregated mux frame into the message bucket owned by its session. */
export function applyMuxFrameToMessages(
  current: Record<string, ChatItem[]>,
  frame: MuxStreamFrame,
): Record<string, ChatItem[]> {
  const sessionId = stringValue(frame.payload.sessionId)
  if (sessionId === undefined) return current
  return {
    ...current,
    [sessionId]: applyMuxFrame(current[sessionId] ?? [], frame, true),
  }
}

function applyNativeEvent(
  current: ChatItem[], event: NativeSessionEvent, sessionId: string, view?: HistoryEntry['view'], captureContext = false,
): ChatItem[] {
  if (event.type === 'turn/end') {
    const turn = replyGroup(event.data)
    if (turn === undefined) return current
    const reasonData = event.data.reason
    const kind = isRecord(reasonData) ? reasonData.kind : reasonData
    const reason: 'completed' | 'stopped' | 'failed' = kind === 'completed' ? 'completed'
      : kind === 'aborted' || kind === 'interrupted' ? 'stopped'
        : 'failed'
    // Keep the Host's failure detail (auth errors, rate limits, …): a turn that
    // fails before any output must still be visible with its reason (F14).
    // Official shape: `error: { kind: 'error', error: LlmFailure }` and hook
    // interruptions carry `reason: { reason }` — dig into both.
    const detail = turnEndDetail(reasonData)
    const eventTurnId = nonEmptyString(event.data.turnId) ?? nonEmptyString(event.data.nativeTurnId)
    const turnEnd = {
      reason,
      time: event.time,
      ...(detail === undefined ? {} : { detail }),
      ...(eventTurnId === undefined ? {} : { turnId: eventTurnId }),
    }
    const settled: ChatItem[] = settleTurnItems(current, turn).map(item => item.turn === turn || (item.kind === 'message' && item.replyGroup === turn)
      ? { ...item, turnEnd } : item)
    // User bubbles do not render turn-end state, and context/usage-only rows are hidden.
    // A turn with only those rows still needs a process row to carry the failure.
    const owned = settled.some(item => (item.kind !== 'message' || (item.role === 'assistant' && !item.context && !item.usageOnly))
      && (item.turn === turn || (item.kind === 'message' && item.replyGroup === turn)))
    // Only a real failure payload (kind 'failed'/'error') warrants the
    // synthetic row: a bare/legacy turn/end without `reason` must not be
    // rendered as a failure, and a stopped turn is user-initiated.
    if (owned || reason !== 'failed' || !isRecord(reasonData)) return settled
    const failureRow: ChatMessage = {
      kind: 'message',
      id: `turn-failure:${turn}`,
      sessionId,
      role: 'assistant',
      text: '',
      createdAt: event.time,
      turn,
      turnEnd,
    }
    return [...settled, failureRow]
  }
  if (event.type === 'turn/start') return reduceNativeEvent(current, event, sessionId, view)
  // Fast single-element path for live assistant/chunk updates to avoid O(N) Set/Map allocations.
  if (event.type === 'assistant/chunk') {
    const data = isRecord(event.data) ? event.data : {}
    const eventTurn = replyGroup(data)
    let hasUnownedPending = false
    if (eventTurn !== undefined) {
      for (let i = 0; i < current.length; i += 1) {
        const it = current[i]!
        if (it.turn === undefined && (it.kind === 'approval' || it.kind === 'question') && it.outcome === undefined) {
          hasUnownedPending = true
          break
        }
      }
    }
    if (!hasUnownedPending) {
      const chunk = isRecord(data.chunk) ? data.chunk : {}
      if (chunk.type !== 'text-delta' && chunk.type !== 'reasoning-delta') return current
      const delta = typeof chunk.text === 'string' ? chunk.text : ''
      if (delta.length === 0) return current
      const streamId = `stream:${stepKey(event)}`
      let idx = -1
      for (let i = current.length - 1; i >= 0; i -= 1) {
        const it = current[i]!
        if (it.id === streamId && it.kind === 'message') {
          idx = i
          break
        }
      }
      const time = typeof event.time === 'number' && Number.isFinite(event.time) && event.time > 0 ? event.time : undefined
      const usage = nativeUsage(data)
      if (idx < 0) {
        if (!hasVisibleMessageText(delta)) return current
        const created: ChatMessage = {
          kind: 'message', id: streamId, sessionId, role: 'assistant',
          ...(eventTurn === undefined ? {} : { replyGroup: eventTurn }),
          text: chunk.type === 'text-delta' ? delta : '',
          ...(chunk.type === 'reasoning-delta' ? { reasoning: delta } : {}),
          streaming: true,
          streamingPhase: chunk.type === 'reasoning-delta' ? 'reasoning' : 'text',
          createdAt: now(data),
        }
        return [...current, finalizeNativeItem(created, undefined, event, time, eventTurn, usage)]
      }
      const prev = current[idx] as ChatMessage
      const updated: ChatMessage = chunk.type === 'reasoning-delta'
        ? { ...prev, reasoning: `${prev.reasoning ?? ''}${delta}`, streaming: true, streamingPhase: 'reasoning' }
        : { ...prev, text: `${prev.text}${delta}`, streaming: true, streamingPhase: 'text' }
      const finalized = finalizeNativeItem(updated, prev, event, time, eventTurn, usage)
      const out = current.slice()
      out[idx] = finalized
      return out
    }
  }
  const contextEvent = event.type === 'system/message' || event.type === 'developer/message' || (event.type === 'user/message' && !isHumanUserMessage(event.data))
  const next = captureContext && contextEvent
    ? current.some(item => item.id === messageId(event.data)) ? current : [...current, {
        kind: 'message' as const, id: messageId(event.data), sessionId, role: 'system' as const,
        context: event.type !== 'system/message', text: messageText(event.data), createdAt: event.time,
      }]
    : reduceNativeEvent(current, event, sessionId, view)
  const time = typeof event.time === 'number' && Number.isFinite(event.time) && event.time > 0 ? event.time : undefined
  const usage = nativeUsage(event.data)
  const eventTurn = replyGroup(event.data)
  const hasUnownedPendingRequest = eventTurn !== undefined && current.some(
    item => item.turn === undefined && (item.kind === 'approval' || item.kind === 'question') && item.outcome === undefined,
  )
  if (next === current && !hasUnownedPendingRequest) return current
  if (!hasUnownedPendingRequest && isAppendedSingleItem(current, next)) {
    const appended = next[current.length]!
    const previous = current.find(old => old.id === appended.id)
    const enriched = finalizeNativeItem(appended, previous, event, time, eventTurn, usage)
    return enriched === appended ? next : [...current, enriched]
  }
  const currentSet = new Set(current)
  let previousById: Map<string, ChatItem> | undefined
  return next.map(item => {
    if (currentSet.has(item)) {
      if (eventTurn !== undefined && item.turn === undefined && (item.kind === 'approval' || item.kind === 'question') && item.outcome === undefined) {
        return { ...item, turn: eventTurn }
      }
      return item
    }
    if (!previousById) {
      previousById = new Map()
      for (const old of current) {
        if (!previousById.has(old.id)) previousById.set(old.id, old)
      }
    }
    return finalizeNativeItem(item, previousById.get(item.id), event, time, eventTurn, usage)
  })
}

function isAppendedSingleItem(current: readonly ChatItem[], next: readonly ChatItem[]): boolean {
  if (next.length !== current.length + 1) return false
  for (let index = 0; index < current.length; index += 1) {
    if (next[index] !== current[index]) return false
  }
  return true
}

function finalizeNativeItem(
  item: ChatItem,
  previous: ChatItem | undefined,
  event: NativeSessionEvent,
  time: number | undefined,
  eventTurn: string | undefined,
  usage: ChatMessage['usage'] | undefined,
): ChatItem {
  const previousSeq = previous?.nativeRevisionSeq ?? previous?.nativeSeq
  if (previousSeq !== undefined && event.seq <= previousSeq) return previous!
  return {
    ...item,
    ...(Number.isSafeInteger(event.seq) && event.seq >= 0 ? { nativeSeq: event.seq } : {}),
    ...(Number.isFinite(event.seq) && event.seq >= 0 ? { nativeOrderSeq: item.nativeOrderSeq ?? event.seq } : {}),
    ...(Number.isFinite(event.seq) && event.seq >= 0 ? { nativeRevisionSeq: event.seq } : {}),
    ...(time === undefined ? {} : { createdAt: time, nativeTime: time }),
    ...(eventTurn === undefined ? {} : { turn: item.turn ?? eventTurn }),
    ...(item.kind === 'message' && usage !== undefined ? { usage } : {}),
  }
}

/** Best-effort Host failure detail from the official turn/end reason shape. */
function turnEndDetail(reasonData: unknown): string | undefined {
  if (!isRecord(reasonData)) return stringValue(reasonData)
  const error = reasonData.error
  if (isRecord(error)) {
    const nested = error.error
    return stringValue(error.message ?? (isRecord(nested) ? nested.message ?? nested.error : nested) ?? error.reason)
  }
  const reason = reasonData.reason
  return stringValue(reasonData.message ?? reasonData.detail
    ?? (isRecord(reason) ? reason.reason ?? reason.message : reason))
}

function nativeUsage(data: UnknownRecord): ChatMessage['usage'] {
  const records = Array.isArray(data.stream) ? data.stream : []
  const last = [...records].reverse().find(row => isRecord(row) && row.type === 'chunk' && isRecord(row.chunk) && row.chunk.type === 'usage')
  const value = data.usage ?? (isRecord(last) && isRecord(last.chunk) ? last.chunk.usage : undefined)
  if (!isRecord(value)) return undefined
  const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
  if (!count(value.inputTokens) || !count(value.outputTokens)) return undefined
  const usage: NonNullable<ChatMessage['usage']> = { inputTokens: value.inputTokens, outputTokens: value.outputTokens }
  for (const key of ['totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const) {
    if (value[key] === undefined) continue
    if (!count(value[key])) return undefined
    usage[key] = value[key]
  }
  if (usage.reasoningTokens !== undefined && usage.reasoningTokens > usage.outputTokens) return undefined
  const knownPrompt = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
  if (!Number.isSafeInteger(knownPrompt)) return undefined
  if (usage.totalTokens !== undefined && (usage.totalTokens < knownPrompt + usage.outputTokens
    || (usage.cacheReadTokens !== undefined && usage.cacheWriteTokens !== undefined && usage.totalTokens !== knownPrompt + usage.outputTokens))) return undefined
  if (usage.totalTokens === undefined && usage.cacheReadTokens !== undefined && usage.cacheWriteTokens !== undefined) {
    const total = knownPrompt + usage.outputTokens
    if (Number.isSafeInteger(total)) usage.totalTokens = total
  }
  return usage
}

function reduceNativeEvent(
  current: ChatItem[],
  event: NativeSessionEvent,
  sessionId: string,
  view?: HistoryEntry['view'],
): ChatItem[] {
  const data = isRecord(event.data) ? event.data : {}
  if (event.type === 'turn/end') return settleTurnItems(current, replyGroup(data))
  if (event.type === 'turn/start') {
    const turn = replyGroup(data)
    return turn === undefined ? current : settleTurnItems(current, undefined, turn)
  }
  if (event.type === 'user/message') return addUserMessage(current, data, sessionId)
  if (event.type === 'assistant/message') return addAssistantMessage(current, data, sessionId, event)
  if (event.type === 'assistant/chunk') return applyAssistantChunk(current, data, sessionId, event)
  if (event.type === 'assistant/attempt-abandoned') {
    const streamId = `stream:${stepKey(event)}`
    return current.some(item => item.kind === 'message' && item.streaming === true && item.id === streamId)
      ? current.filter(item => !(item.kind === 'message' && item.streaming === true && item.id === streamId))
      : current
  }
  if (event.type === 'tool/call') return applyToolCall(current, data, sessionId, 'running', view)
  if (event.type === 'tool/result') return applyToolCall(current, data, sessionId, 'finished', view)
  return current
}

/** A closed turn must not leave stale streams or actionable approvals behind. */
export function settleTurnItems(current: ChatItem[], turn?: string, exceptTurn?: string): ChatItem[] {
  const hasOtherOpenTurn = turn !== undefined && current.some(item => {
    if (item.turnEnd !== undefined) return false
    const owner = item.turn ?? (item.kind === 'message' ? item.replyGroup : undefined)
    return owner !== undefined && owner !== turn
  })
  let changed = false
  for (const item of current) {
    const owner = item.turn ?? (item.kind === 'message' ? item.replyGroup : undefined)
    if ((turn !== undefined && ((owner !== undefined && owner !== turn) || (owner === undefined && hasOtherOpenTurn)))
      || (exceptTurn !== undefined && owner === exceptTurn)) continue
    if ((turn === undefined && exceptTurn !== undefined && owner === undefined
      && (item.kind === 'approval' || item.kind === 'question') && item.outcome === undefined)
      || (item.kind === 'message' && item.streaming)
      || (item.kind === 'tool' && item.state === 'running')
      || (item.kind === 'approval' && item.outcome === undefined)
      || (item.kind === 'question' && item.callId === undefined && item.outcome === undefined)) {
      changed = true
      break
    }
  }
  if (!changed) return current
  return current.map(item => {
    const owner = item.turn ?? (item.kind === 'message' ? item.replyGroup : undefined)
    if ((turn !== undefined && ((owner !== undefined && owner !== turn) || (owner === undefined && hasOtherOpenTurn)))
      || (exceptTurn !== undefined && owner === exceptTurn)) return item
    // WHY: `$events` waterfalls can arrive before `turn/start` or `tool/call` on `session/follow`;
    // attach an unowned pending request to the active turn instead of cancelling it on turn open/reconcile.
    if (turn === undefined && exceptTurn !== undefined && owner === undefined
      && (item.kind === 'approval' || item.kind === 'question') && item.outcome === undefined) {
      return { ...item, turn: exceptTurn }
    }
    if (item.kind === 'message' && item.streaming) return { ...item, streaming: false, streamingPhase: undefined }
    // Without a result we cannot claim a tool succeeded.
    if (item.kind === 'tool' && item.state === 'running') return { ...item, state: 'failed' }
    if (item.kind === 'approval' && item.outcome === undefined) return { ...item, outcome: 'unavailable' }
    if (item.kind === 'question' && item.callId === undefined && item.outcome === undefined) return { ...item, outcome: 'cancelled' }
    return item
  })
}

/**
 * Settle local optimistic `queued` rows that are no longer backed by the Host
 * `inbox` after a turn ends or the session goes idle. Prompts still present in
 * `queuedRpcIds` remain `'queued'` for the next turn.
 */
export function settleOrphanedQueuedItems(
  current: ChatItem[],
  queuedRpcIds?: ReadonlySet<string>,
): ChatItem[] {
  let changed = false
  const next = current.map(item => {
    if (item.kind !== 'message' || item.role !== 'user' || !item.id.startsWith('local:')
      || item.nativeSeq !== undefined
      || !(item.sendState === 'queued' || (item.queuedAdopted === true && item.sendState === undefined))) {
      return item
    }
    if (item.requestRpcId !== undefined && queuedRpcIds?.has(item.requestRpcId)) {
      return item
    }
    changed = true
    return { ...item, sendState: 'unconfirmed' as const, sendError: undefined }
  })
  return changed ? next : current
}

function addUserMessage(current: ChatItem[], data: UnknownRecord, sessionId: string): ChatItem[] {
  // Harness also records model-facing plugin context (instructions, snapshots,
  // notices, and similar injected material) as `user/message`. Only the
  // explicit human source belongs in the conversation transcript.
  if (!isHumanUserMessage(data)) return current
  const id = messageId(data)
  const text = messageText(data)
  const persistedImages = messageImages(data, sessionId)
  const persistedFiles = messageFiles(data)
  if (text.length === 0 && persistedImages.length === 0 && persistedFiles.length === 0) return current
  const rpcId = messageRequestRpcId(data)
  const optimisticIndex = rpcId === undefined
    ? -1
    : current.findIndex(item => item.kind === 'message' && item.requestRpcId === rpcId)
  const optimistic = optimisticIndex < 0 ? undefined : current[optimisticIndex]
  const images = persistedImages.length > 0 ? persistedImages
    : optimistic?.kind === 'message' ? optimistic.images ?? [] : []
  const files = persistedFiles.length > 0 ? persistedFiles
    : optimistic?.kind === 'message' ? optimistic.files ?? [] : []
  const message: ChatMessage = {
    kind: 'message', id, sessionId, role: 'user', text, createdAt: now(data),
    ...(rpcId === undefined ? {} : { requestRpcId: rpcId }),
    ...(images.length === 0 ? {} : { images }),
    ...(files.length === 0 ? {} : { files }),
  }
  if (optimisticIndex >= 0) {
    return current.map((item, index) => index === optimisticIndex ? message : item)
  }
  const existing = current.find(item => item.id === id)
  if (existing !== undefined) return current
  return [...current, message]
}

function isHumanUserMessage(data: UnknownRecord): boolean {
  const message = isRecord(data.message) ? data.message : data
  const source = isRecord(message.source) ? message.source : undefined
  return source?.kind === 'user'
}

function addAssistantMessage(current: ChatItem[], data: UnknownRecord, sessionId: string, event: NativeSessionEvent): ChatItem[] {
  const id = messageId(data)
  const text = messageText(data)
  const reasoning = messageReasoning(data)
  const images = messageImages(data, sessionId)
  const key = stepKey(event)
  const streamingIndex = current.findIndex(item =>
    item.kind === 'message' && item.streaming === true && item.id === `stream:${key}`)
  const streamed = streamingIndex < 0 ? undefined : current[streamingIndex]
  const finalText = hasVisibleMessageText(text)
    ? text
    : streamed?.kind === 'message' ? streamed.text : ''
  const finalReasoning = hasVisibleMessageText(reasoning)
    ? reasoning
    : streamed?.kind === 'message' ? streamed.reasoning : undefined
  const group = replyGroup(data) ?? (streamed?.kind === 'message' ? streamed.replyGroup : undefined)
  if (images.length === 0 && !hasVisibleMessageText(finalText) && !hasVisibleMessageText(finalReasoning ?? '')) {
    // Native assistant messages may contain only tool/content metadata. They
    // are not visible chat text, but when the step carries LLM usage we retain
    // a silent usage-only ledger row so multi-step turn totals stay accurate.
    if (group !== undefined && nativeUsage(data) !== undefined) {
      const ledger: ChatMessage = {
        kind: 'message', id, sessionId, role: 'assistant', text: '', createdAt: now(data),
        replyGroup: group, usageOnly: true,
      }
      if (streamingIndex >= 0) {
        return current.map((item, index) => index === streamingIndex ? ledger : item)
      }
      if (current.some(item => item.id === id)) return current
      return [...current, ledger]
    }
    if (streamingIndex < 0) return current
    return current.filter((_, index) => index !== streamingIndex)
  }
  const message: ChatMessage = {
    kind: 'message', id, sessionId, role: 'assistant', text: finalText, createdAt: now(data),
    ...(typeof data.codexTurnId === 'string' ? { codexTurnId: data.codexTurnId } : {}),
    ...(images.length === 0 ? {} : { images }),
    ...(group === undefined ? {} : { replyGroup: group }),
    ...(finalReasoning === undefined ? {} : { reasoning: finalReasoning }),
  }
  if (streamingIndex >= 0) {
    return current.map((item, index) => index === streamingIndex ? message : item)
  }
  const existing = current.find(item => item.id === id)
  if (existing !== undefined) return current
  return [...current, message]
}

function applyAssistantChunk(
  current: ChatItem[],
  data: UnknownRecord,
  sessionId: string,
  event: NativeSessionEvent,
): ChatItem[] {
  const chunk = isRecord(data.chunk) ? data.chunk : {}
  if (chunk.type !== 'text-delta' && chunk.type !== 'reasoning-delta') return current
  const delta = typeof chunk.text === 'string' ? chunk.text : ''
  if (delta.length === 0) return current
  const key = stepKey(event)
  const streamId = `stream:${key}`
  const index = current.findIndex(item => item.id === streamId && item.kind === 'message')
  if (index < 0) {
    // Whitespace and format-control-only chunks are framing noise. Waiting for
    // visible text avoids creating an empty avatar/"Remote" row.
    if (!hasVisibleMessageText(delta)) return current
    return [...current, {
      kind: 'message', id: streamId, sessionId, role: 'assistant',
      ...(replyGroup(data) === undefined ? {} : { replyGroup: replyGroup(data) }),
      text: chunk.type === 'text-delta' ? delta : '',
      ...(chunk.type === 'reasoning-delta' ? { reasoning: delta } : {}),
      streaming: true,
      streamingPhase: chunk.type === 'reasoning-delta' ? 'reasoning' : 'text',
      createdAt: now(data),
    } satisfies ChatMessage]
  }
  return current.map((item, itemIndex) => itemIndex === index && item.kind === 'message'
    ? chunk.type === 'reasoning-delta'
      ? { ...item, reasoning: `${item.reasoning ?? ''}${delta}`, streaming: true, streamingPhase: 'reasoning' }
      : { ...item, text: `${item.text}${delta}`, streaming: true, streamingPhase: 'text' }
    : item)
}

/** True when text contains something that can produce visible chat content. */
export function hasVisibleMessageText(text: string): boolean {
  return text.length > 0 && VISIBLE_MESSAGE_CHAR_RE.test(text)
}

function applyToolCall(
  current: ChatItem[],
  data: UnknownRecord,
  sessionId: string,
  state: ToolActivity['state'],
  entryView?: HistoryEntry['view'],
): ChatItem[] {
  // Harness places the correlation id for a result on message.source. Using
  // only data.callId creates a second anonymous "Tool" row for every result.
  const message = isRecord(data.message) ? data.message : {}
  const source = isRecord(message.source) ? message.source : {}
  const id = stringValue(source.callId) ?? stringValue(data.callId) ?? stringValue(data.id) ?? localId('tool')
  const expectedView = state === 'running' ? 'call' : 'result'
  const view = entryView?.for === expectedView && isRecord(entryView.view) ? entryView.view : undefined
  const name = stringValue(view?.title) ?? stringValue(data.name) ?? stringValue(data.toolName) ?? 'Tool'
  const argumentsText = stringValue(data.arguments) ?? stringValue(data.argumentsDelta) ?? ''
  const summary = stringValue(view?.description) ?? stringValue(view?.cwd) ?? stringValue(data.summary)
  const detail = state === 'running'
    ? toolCallDetail(view, argumentsText)
    : toolResultDetail(view, data)
  const images = state === 'finished' ? messageImages(data, sessionId) : []
  const failed = state === 'finished' && toolResultFailed(data)
  const uiMeta = state === 'finished' && !failed && ['ui_render', 'ui_patch', 'ui_render_widget', 'ui_compose'].includes(stringValue(data.name) ?? stringValue(data.toolName) ?? (current.find(item => item.id === id && item.kind === 'tool') as ToolActivity | undefined)?.toolKey ?? '')
    ? data.meta : undefined
  const toolKey = stringValue(data.toolName) ?? stringValue(data.name)
  const next: ToolActivity = {
    kind: 'tool',
    id,
    sessionId,
    toolName: name,
    ...(isRecord(data.remoteDetail) && typeof data.remoteDetail.threadId === 'string' && typeof data.remoteDetail.detailId === 'string'
      ? {remoteDetail: {threadId: data.remoteDetail.threadId, detailId: data.remoteDetail.detailId}} : {}),
    ...(toolKey === undefined ? {} : { toolKey }),
    ...(argumentsText.length > 0 ? { arguments: argumentsText } : {}),
    ...(summary === undefined ? {} : { summary }),
    ...(uiMeta === undefined ? {} : { uiResultMeta: uiMeta }),
    ...(state === 'running' && detail !== undefined ? { callDetail: detail } : {}),
    ...(state === 'finished' && detail !== undefined ? { resultDetail: detail } : {}),
    ...(images.length === 0 ? {} : { images }),
    state: failed ? 'failed' : state,
    createdAt: now(data),
  }
  const existing = current.find(item => item.id === id)
  if (existing?.kind !== 'tool') return [...current, next]
  return current.map(item => item.id === id && item.kind === 'tool'
    ? {
        ...item,
        toolName: name === 'Tool' ? item.toolName : name,
        ...(next.toolKey === undefined ? {} : { toolKey: next.toolKey }),
        ...(summary === undefined ? {} : { summary }),
        ...(next.callDetail === undefined ? {} : { callDetail: next.callDetail }),
        ...(next.resultDetail === undefined ? {} : { resultDetail: next.resultDetail }),
        ...(state === 'finished' ? {remoteDetail: next.remoteDetail} : {}),
        // A new terminal result must not inherit an earlier success marker.
        ...(state === 'finished' ? { uiResultMeta: next.uiResultMeta } : {}),
        ...(state === 'finished' ? { images: next.images } : {}),
        state: next.state,
      }
    : item)
}

function toolCallDetail(view: UnknownRecord | undefined, argumentsText: string): ToolDisplayDetail | undefined {
  if (view !== undefined) {
    const card = stringValue(view.card)
    if (card === 'terminal') {
      const command = stringValue(view.title)
      const cwd = stringValue(view.cwd)
      const text = [cwd === undefined ? undefined : `cwd: ${cwd}`, command === undefined ? undefined : `$ ${command}`]
        .filter((value): value is string => value !== undefined).join('\n')
      const detail = boundedToolDetail(text, 'code')
      if (detail !== undefined) return detail
    }
    if (card === 'diff') {
      const detail = boundedToolDetail(formatDiffs(view.diffs), 'code')
      if (detail !== undefined) return detail
    }
    if (card === 'generic') {
      const rawInput = displayJson(view.rawInput)
      const content = contentBlocksText(view.content)
      const detail = boundedToolDetail([rawInput, content].filter(isVisibleString).join('\n\n'), content === undefined ? 'code' : 'markdown')
      if (detail !== undefined) return detail
    }
  }
  return boundedToolDetail(prettyJsonString(argumentsText), 'code')
}

function toolResultDetail(view: UnknownRecord | undefined, data: UnknownRecord): ToolDisplayDetail | undefined {
  if (view !== undefined) {
    const card = stringValue(view.card)
    if (card === 'terminal') {
      const output = stringValue(view.output)
      const exitCode = typeof view.exitCode === 'number' ? `exit: ${view.exitCode}` : undefined
      const signal = stringValue(view.signal)
      const detail = boundedToolDetail([output, exitCode, signal === undefined ? undefined : `signal: ${signal}`]
        .filter((value): value is string => value !== undefined).join('\n'), 'code')
      if (detail !== undefined) return detail
    }
    if (card === 'diff') {
      const detail = boundedToolDetail(formatDiffs(view.diffs), 'code')
      if (detail !== undefined) return detail
    }
    if (card === 'search') {
      const detail = boundedToolDetail(formatSearchResult(view), 'code')
      if (detail !== undefined) return detail
    }
    if (card === 'read') {
      const detail = boundedToolDetail(formatReadResult(view), 'code')
        ?? boundedToolDetail(contentBlocksText(view.content), 'markdown')
      if (detail !== undefined) return detail
    }
    if (card === 'web') {
      const detail = boundedToolDetail(formatWebResult(view), 'markdown')
      if (detail !== undefined) return detail
    }
    if (card === 'generic') {
      const detail = boundedToolDetail(contentBlocksText(view.content), 'markdown')
      if (detail !== undefined) return detail
    }
  }
  return boundedToolDetail(toolResultContentText(data), 'markdown')
}

function toolResultContentText(data: UnknownRecord): string | undefined {
  const message = isRecord(data.message) ? data.message : {}
  const blocks = Array.isArray(message.content) ? message.content : []
  const nested = blocks.flatMap(block => isRecord(block) && block.type === 'tool-result' && Array.isArray(block.content)
    ? block.content
    : [block])
  return contentBlocksText(nested)
}

function toolResultFailed(data: UnknownRecord): boolean {
  if (isRecord(data.error) || data.isError === true) return true
  const message = isRecord(data.message) ? data.message : {}
  if (message.isError === true) return true
  const blocks = Array.isArray(message.content) ? message.content : []
  return blocks.some(block => isRecord(block) && block.type === 'tool-result' && block.isError === true)
}

function contentBlocksText(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined
  const chunks = value.flatMap(block => {
    if (!isRecord(block)) return []
    if ((block.type === 'text' || block.type === 'reasoning') && typeof block.text === 'string') return [block.text]
    if (block.type === 'image') return ['[图片]']
    if (block.type === 'tool-result') return [contentBlocksText(block.content) ?? '']
    const fallback = displayJson(block)
    return fallback === undefined ? [] : [fallback]
  }).filter(isVisibleString)
  return chunks.length === 0 ? undefined : chunks.join('\n\n')
}

function formatDiffs(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined
  const diffs = value.flatMap(item => {
    if (!isRecord(item)) return []
    const path = stringValue(item.path)
    const newText = stringValue(item.newText)
    if (path === undefined || newText === undefined) return []
    const oldText = item.oldText === null ? '(新文件)' : stringValue(item.oldText) ?? ''
    return [`文件: ${path}\n\n--- 修改前 ---\n${oldText}\n\n+++ 修改后 +++\n${newText}`]
  })
  return diffs.length === 0 ? undefined : diffs.join('\n\n')
}

function formatSearchResult(view: UnknownRecord): string | undefined {
  if (view.shape === 'paths' && Array.isArray(view.paths)) {
    return view.paths.filter((path): path is string => typeof path === 'string').join('\n')
  }
  if (view.shape !== 'matches' || !Array.isArray(view.files)) return undefined
  const files = view.files.flatMap(file => {
    if (!isRecord(file) || typeof file.path !== 'string' || !Array.isArray(file.matches)) return []
    const matches = file.matches.flatMap(match => isRecord(match) && typeof match.line === 'string'
      ? [`${typeof match.lineNumber === 'number' ? `${match.lineNumber}: ` : ''}${match.line}`]
      : [])
    return [`${file.path}\n${matches.join('\n')}`]
  })
  return files.length === 0 ? undefined : files.join('\n\n')
}

function formatReadResult(view: UnknownRecord): string | undefined {
  if (!Array.isArray(view.lines)) return undefined
  const path = stringValue(view.path)
  const lines = view.lines.flatMap(line => isRecord(line) && typeof line.text === 'string'
    ? [`${typeof line.number === 'number' ? `${line.number} | ` : ''}${line.text}`]
    : [])
  const header = [path, typeof view.totalLines === 'number' ? `共 ${view.totalLines} 行` : undefined]
    .filter((value): value is string => value !== undefined).join(' · ')
  return [header, lines.join('\n')].filter(isVisibleString).join('\n')
}

function formatWebResult(view: UnknownRecord): string | undefined {
  if (view.kind === 'fetch') {
    const url = stringValue(view.url)
    const status = typeof view.statusCode === 'number' ? `HTTP ${view.statusCode}` : undefined
    return [status, url].filter((value): value is string => value !== undefined).join('\n')
  }
  if (view.kind !== 'search' || !Array.isArray(view.sources)) return undefined
  const answer = stringValue(view.answer)
  const sources = view.sources.flatMap(source => {
    if (!isRecord(source) || typeof source.url !== 'string') return []
    return [[stringValue(source.title), source.url, stringValue(source.snippet)]
      .filter((value): value is string => value !== undefined).join('\n')]
  })
  return [answer, ...sources].filter(isVisibleString).join('\n\n')
}

function prettyJsonString(value: string): string | undefined {
  if (!isVisibleString(value)) return undefined
  try {
    return JSON.stringify(JSON.parse(value), null, 2)
  } catch {
    return value
  }
}

function displayJson(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function boundedToolDetail(text: string | undefined, format: ToolDisplayDetail['format']): ToolDisplayDetail | undefined {
  if (!isVisibleString(text)) return undefined
  if (text.length <= MAX_TOOL_DETAIL_CHARS) return { text, format }
  return { text: text.slice(0, MAX_TOOL_DETAIL_CHARS), format, truncated: true }
}

function isVisibleString(value: string | undefined): value is string {
  return value !== undefined && hasVisibleMessageText(value)
}

function addApproval(current: ChatItem[], payload: UnknownRecord, frameRpcId: string): ChatItem[] {
  const approvalId = stringValue(payload.approvalId)
  const sessionId = stringValue(payload.sessionId)
  if (approvalId === undefined || sessionId === undefined) return current
  const id = `approval:${approvalId}`
  const existing = current.find(item => item.id === id)
  const callId = stringValue(payload.callId)
  const turn = requestTurn(current, payload, callId)
  const activity: import('../types').ApprovalActivity = {
    kind: 'approval' as const,
    id,
    sessionId,
    approvalId,
    toolName: stringValue(payload.toolName) ?? 'Harness',
    ...(callId === undefined ? {} : { callId }),
    ...(turn === undefined ? {} : { turn }),
    ...(stringValue(payload.reason) === undefined ? {} : { reason: stringValue(payload.reason) }),
    ...(frameRpcId.length === 0 ? {} : { frameRpcId }),
    createdAt: Date.now(),
  }
  if (existing === undefined) return [...current, activity]
  if (existing.kind === 'approval' && (existing.outcome === 'allowed-once' || existing.outcome === 'rejected')) return current
  return current.map(item => item.id === id ? {
    ...activity,
    createdAt: item.createdAt,
    ...(item.turn !== undefined && activity.turn === undefined ? { turn: item.turn } : {}),
  } : item)
}

function resolveApproval(current: ChatItem[], payload: UnknownRecord): ChatItem[] {
  const approvalId = stringValue(payload.approvalId)
  const outcome = stringValue(payload.outcome)
  if (approvalId === undefined || outcome === undefined) return current
  if (outcome !== 'allowed-once' && outcome !== 'rejected' && outcome !== 'cancelled' && outcome !== 'unavailable') return current
  return current.map(item => item.kind === 'approval' && item.approvalId === approvalId
    ? { ...item, outcome: outcome as ApprovalOutcome }
    : item)
}

function addQuestion(current: ChatItem[], payload: UnknownRecord, frameRpcId: string): ChatItem[] {
  const sessionId = stringValue(payload.sessionId)
  const questions = Array.isArray(payload.questions) ? payload.questions : []
  if (sessionId === undefined || questions.length === 0) return current
  const id = `question:${frameRpcId || questions[0]?.id || localId('question')}`
  const existing = current.find(item => item.id === id)
  const callId = typeof payload.callId === 'string' ? payload.callId : undefined
  const turn = requestTurn(current, payload, callId)
  const activity: import('../types').QuestionActivity = {
    kind: 'question',
    ...(callId === undefined ? {} : { callId }),
    ...(payload.questionState === 'open' || payload.questionState === 'continued' ? { questionState: payload.questionState } : {}),
    ...(typeof payload.deadline === 'number' ? { deadline: payload.deadline } : {}),
    id,
    sessionId,
    ...(turn === undefined ? {} : { turn }),
    ...(frameRpcId.length === 0 ? {} : { frameRpcId }),
    questions,
    createdAt: Date.now(),
  }
  if (existing === undefined) return [...current, activity]
  return current.map(item => {
    if (item.id !== id) return item
    const preservedOutcome = item.kind === 'question' && (item.outcome === 'answered' || item.outcome === 'queued')
      ? item.outcome
      : undefined
    return {
      ...activity,
      createdAt: item.createdAt,
      ...(item.turn !== undefined && activity.turn === undefined ? { turn: item.turn } : {}),
      ...(preservedOutcome === undefined ? {} : { outcome: preservedOutcome }),
    }
  })
}

/** Approval/question frames may omit their turn; use the active transcript owner. */
function requestTurn(current: ChatItem[], payload: UnknownRecord, callId?: string): string | undefined {
  const explicit = replyGroup(payload)
  if (explicit !== undefined) return explicit
  if (callId !== undefined) {
    const matched = current.find(item => item.kind === 'tool' && (item.id === callId || item.id.endsWith(`:${callId}`)))
    if (matched?.turn !== undefined) return matched.turn
  }
  for (let index = current.length - 1; index >= 0; index -= 1) {
    const item = current[index]!
    if (item.turnEnd !== undefined) return undefined
    const owner = item.turn ?? (item.kind === 'message' ? item.replyGroup : undefined)
    if (owner !== undefined) return owner
    if (item.kind === 'message' && item.role === 'user' && !item.context) return undefined
  }
  return undefined
}

function resolveQuestion(current: ChatItem[], payload: UnknownRecord): ChatItem[] {
  const questionRpcId = stringValue(payload.questionRpcId)
  const outcome = stringValue(payload.outcome)
  if (questionRpcId === undefined || outcome === undefined) return current
  return current.map(item => item.kind === 'question' && item.frameRpcId === questionRpcId
    ? { ...item, outcome: outcome === 'answered' ? 'answered' as const : outcome === 'queued' ? 'queued' as const : 'cancelled' as const }
    : item)
}

function messageId(data: UnknownRecord): string {
  const message = isRecord(data.message) ? data.message : data
  return stringValue(message.id) ?? localId('message')
}

function messageText(data: UnknownRecord): string {
  const message = isRecord(data.message) ? data.message : data
  const content = Array.isArray(message.content) ? message.content : []
  return content.flatMap(block => isRecord(block) && block.type === 'text' && typeof block.text === 'string'
    ? [block.text]
    : []).join('\n')
}

function messageReasoning(data: UnknownRecord): string {
  const message = isRecord(data.message) ? data.message : data
  const content = Array.isArray(message.content) ? message.content : []
  return content.flatMap(block => isRecord(block) && block.type === 'reasoning' && typeof block.text === 'string'
    ? [block.text]
    : []).join('\n')
}

function messageImages(data: UnknownRecord, sessionId: string): NonNullable<ChatMessage['images']> {
  const message = isRecord(data.message) ? data.message : data
  const content = Array.isArray(message.content) ? message.content : []
  const blocks = content.flatMap(block => isRecord(block) && block.type === 'tool-result' && Array.isArray(block.content) ? block.content : [block])
  return blocks.flatMap(block => {
    if (!isRecord(block) || block.type !== 'image') return []
    const attachment: Record<string, unknown> = isRecord(block.attachment) ? block.attachment : {}
    const attachmentId = stringValue(block.attachmentId) ?? stringValue(attachment.attachmentId)
    const uri = imageDataUri(block)
    if (uri === undefined && attachmentId === undefined) return []
    // Image attachments have been recorded under several field names across
    // Harness releases; accept whichever variant the Host persisted.
    const name = firstString(block, ['name']) ?? firstString(attachment, ['name', 'fileName'])
    const mediaType = firstString(block, ['mediaType', 'mimeType'])
      ?? firstString(attachment, ['mediaType', 'mimeType', 'contentType'])
    const bytes = firstNumber(block, ['bytes'])
      ?? firstNumber(attachment, ['bytes', 'byteLength', 'size'])
    const width = firstNumber(block, ['width']) ?? firstNumber(attachment, ['width', 'imageWidth'])
    const height = firstNumber(block, ['height']) ?? firstNumber(attachment, ['height', 'imageHeight'])
    return [{
      ...(attachmentId === undefined ? {} : { attachmentId, sessionId }),
      ...(uri === undefined ? {} : { uri }),
      ...(name === undefined ? {} : { name }),
      ...(mediaType === undefined ? {} : { mediaType }),
      ...(bytes === undefined ? {} : { bytes }),
      ...(width === undefined ? {} : { width }),
      ...(height === undefined ? {} : { height }),
    }]
  })
}

function messageFiles(data: UnknownRecord): ChatFile[] {
  const message = isRecord(data.message) ? data.message : data
  const content = Array.isArray(message.content) ? message.content : []
  const files: ChatFile[] = []
  const seen = new Set<string>()
  for (const block of content) {
    const file = parseMessageFileAttachmentBlock(block)
    if (file === undefined || seen.has(file.path)) continue
    seen.add(file.path)
    files.push(file)
  }
  return files
}

/** Return the first string/number value found under any of the candidate keys. */
function firstString(source: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = stringValue(source[key])
    if (value !== undefined) return value
  }
  return undefined
}
function firstNumber(source: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return undefined
}

function imageDataUri(block: UnknownRecord): string | undefined {
  const url = stringValue(block.url) ?? stringValue(block.uri)
  const parsed = url === undefined ? undefined : parseDataImageUrl(url)
  if (parsed !== undefined) return parsed
  const data = stringValue(block.data)
  const mediaType = stringValue(block.mediaType) ?? stringValue(block.mimeType)
  if (data === undefined || mediaType === undefined || !IMAGE_MEDIA_TYPES.has(mediaType) || !isCanonicalBase64(data)) {
    return undefined
  }
  return `data:${mediaType};base64,${data}`
}

function parseDataImageUrl(value: string): string | undefined {
  const match = DATA_IMAGE_URL.exec(value)
  if (match === null) return undefined
  const mediaType = match[1]!
  const data = match[2]!
  if (!IMAGE_MEDIA_TYPES.has(mediaType) || !isCanonicalBase64(data)) return undefined
  return `data:${mediaType};base64,${data}`
}

function isCanonicalBase64(value: string): boolean {
  const len = value.length
  if (len < 4 || (len & 3) !== 0) return false
  const padding = value.charCodeAt(len - 1) === 61
    ? (value.charCodeAt(len - 2) === 61 ? 2 : 1)
    : 0
  const body = padding === 0 ? value : value.slice(0, len - padding)
  return body.length >= 2 && !NON_BASE64_CHAR_RE.test(body)
}

function messageRequestRpcId(data: UnknownRecord): string | undefined {
  const message = isRecord(data.message) ? data.message : data
  const source = isRecord(message.source) ? message.source : undefined
  return source?.kind === 'user' ? stringValue(source.rpcId) : undefined
}

function historyView(value: unknown): HistoryEntry['view'] | undefined {
  if (!isRecord(value) || (value.for !== 'call' && value.for !== 'result')) return undefined
  return { for: value.for, view: value.view }
}

function stepKey(event: NativeSessionEvent): string {
  const data = isRecord(event.data) ? event.data : {}
  return `${keyPart(data.turn)}:${keyPart(data.step)}`
}

function replyGroup(data: UnknownRecord): string | undefined {
  const turn = data.turn
  return typeof turn === 'string' || typeof turn === 'number' ? String(turn) : undefined
}

function now(data: UnknownRecord): number {
  return typeof data.time === 'number' ? data.time : Date.now()
}

function keyPart(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '?'
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function localId(prefix: string): string {
  return `${prefix}:${Date.now()}:${Math.random().toString(36).slice(2)}`
}
