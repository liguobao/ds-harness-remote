import type { SessionTarget } from '../remote-session-tools.js'
import {
  normalizeTodoItems,
  parseContextPressure,
  parseTokenUsage,
  type HistoryLine,
  type SessionContextPressure,
  type SessionUsageSnapshot,
  type SessionUsageSummary,
  type TodoItem,
} from './events.js'
import type { State } from './watch.js'

export type { SessionContextPressure, SessionUsageSnapshot, SessionUsageSummary, TodoItem }

export const AGENT_HISTORY_DEFAULT_MESSAGES = 80
export const AGENT_HISTORY_OLDER_MESSAGES = 100
export const AGENT_HISTORY_MAX_MESSAGES = 200
export const MAX_STREAM_RECORDS = 1_200
export const MAX_STREAM_RECORD_CHARS = 16_000
export const MAX_STREAM_SNAPSHOT_BUDGET = 256_000
export const MAX_LIVE_DELTA_CHARS = 128 * 1024

export type HistoryCursor = { throughSeq: number; beforeSeq: number }
export type LiveDelta = { text: string; reasoning: string }

export type ApprovalDecision = 'allow-once' | 'reject-once' | 'cancel'
export type QuestionOption = { label: string; description?: string }
export type PendingQuestionField = {
  id: string
  question: string
  header?: string
  options?: QuestionOption[]
  multiSelect?: boolean
}
export type QuestionAnswer = { id: string; selected: string[]; custom?: string }
export type ModelRetryState = { attempt: number; maxAttempts?: number }
export type PendingInteraction = {
  id: string
  kind: 'approval' | 'question'
  requestHandle: string
  toolName?: string
  summary?: string
  argsText?: string
  reason?: string
  questions?: PendingQuestionField[]
  requiresNative?: boolean
  state?: 'open' | 'continued'
  deadline?: number
  canHoldTimeout?: boolean
}
export type InteractionSubmitResult =
  | { status: 'accepted' }
  | { status: 'expired' }
  | { status: 'rejected'; reason: string }
  | { status: 'unknown' }

export const MAX_QUEUE_ITEM_TEXT_CHARS = 64 * 1024

export type QueuedPromptItem = {
  id: string
  rpcId?: string
  text: string
  attachmentCount?: number
  truncated?: boolean
}

export type QueueActionResult =
  | { status: 'accepted' }
  | { status: 'not_found' }
  | { status: 'rejected'; reason: string }

export type AgentStreamFrame =
  | { type: 'snapshot'; status: State; records: HistoryLine[]; nextCursor: HistoryCursor | null }
  | { type: 'record'; record: HistoryLine }
  | { type: 'delta'; textDelta?: string; reasoningDelta?: string; reset?: boolean }
  | { type: 'status'; status: State }
  | { type: 'projection'; key: 'title'; value: string }
  | { type: 'interactions'; items: PendingInteraction[] }
  | { type: 'queue'; items: QueuedPromptItem[] }
  | { type: 'usage'; contextPressure?: SessionContextPressure | null; tokenUsage?: SessionUsageSummary }
  | { type: 'todos'; items: TodoItem[] }
  | { type: 'retry'; retry: ModelRetryState | null }
  | { type: 'heartbeat' }

const OWN_QUEUE_KINDS = new Set(['user', 'schedule', 'user-question-reply'])

/** Normalize Harness `inbox` projection (`next-turn`) into user-visible queued prompt items. */
export function normalizeInboxQueue(inbox: unknown): QueuedPromptItem[] {
  const row = asRecord(inbox)
  const list = Array.isArray(row['next-turn']) ? row['next-turn'] : []
  const items: QueuedPromptItem[] = []
  for (const raw of list) {
    const entry = asRecord(raw)
    const id = typeof entry.id === 'string' && entry.id.length > 0 ? entry.id : undefined
    if (!id) continue
    const source = asRecord(entry.source)
    if (typeof source.kind === 'string' && !OWN_QUEUE_KINDS.has(source.kind)) continue
    const rpcId = typeof source.rpcId === 'string' && source.rpcId.length > 0 ? source.rpcId : undefined
    const content = Array.isArray(entry.content) ? entry.content : []
    const textParts: string[] = []
    let attachmentCount = 0
    for (const rawBlock of content) {
      const block = asRecord(rawBlock)
      if (block.type === 'text' && typeof block.text === 'string') {
        textParts.push(block.text)
      } else if (block.type === 'file' || block.type === 'image') {
        attachmentCount += 1
      }
    }
    const fullText = textParts.join(' ')
    const truncated = fullText.length > MAX_QUEUE_ITEM_TEXT_CHARS
    const text = truncated ? fullText.slice(0, MAX_QUEUE_ITEM_TEXT_CHARS) : fullText
    items.push({
      id,
      ...(rpcId !== undefined ? { rpcId } : {}),
      text,
      ...(attachmentCount > 0 ? { attachmentCount } : {}),
      ...(truncated ? { truncated: true } : {}),
    })
  }
  return items
}

/** True when any question requests local CUA system/app consent that must stay on the native desktop. */
export function isCuaConsentQuestion(questions: readonly { id?: unknown }[]): boolean {
  return questions.some(q => q?.id === 'cua-app-access' || q?.id === 'cua-system-input')
}

export type AgentStreamOpener = (
  payload: { scope: string; args: SessionTarget },
  onFrame: (frame: AgentStreamFrame) => void,
  signal: AbortSignal,
) => Promise<void>

const VALID_STATES = new Set<State>(['running', 'failed', 'idle', 'needs_user_input', 'unknown', 'unavailable'])

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

/** Strip verbose streaming token arrays and static prompt headers before caching or streaming. */
export function compactHistoryEnvelope(row: Record<string, unknown>): Record<string, unknown> {
  const event = asRecord(row.event)
  if (event.type === 'assistant/message') {
    const data = asRecord(event.data)
    if ('stream' in data && Array.isArray(data.stream) && data.stream.length > 0) {
      const { stream: _stream, ...restData } = data
      return { ...row, event: { ...event, data: restData } }
    }
  } else if (event.type === 'request/header') {
    const data = asRecord(event.data)
    const header = asRecord(data.header)
    if ('system' in header || 'tools' in header) {
      const { system: _system, tools: _tools, ...restHeader } = header
      return { ...row, event: { ...event, data: { ...data, header: restHeader } } }
    }
  }
  return row
}

/** Convert a single raw Harness/ACP record envelope into a bounded HistoryLine. */
export function formatStreamRecord(raw: unknown): HistoryLine | undefined {
  const row = asRecord(raw)
  const rowType = row.type
  if (rowType !== 'event' && rowType !== 'chunks') return undefined
  const event = asRecord(row.event)
  const seq = event.seq
  const type = event.type
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0 || typeof type !== 'string' || !type) {
    return undefined
  }
  const json = JSON.stringify(compactHistoryEnvelope(row))
  const text = json.slice(0, MAX_STREAM_RECORD_CHARS)
  return { seq, type, json: text, truncated: text.length < json.length }
}

/** Select the newest history records within the byte budget and compute the paging cursor. */
export function buildBoundedSnapshot(
  rawRecords: readonly unknown[],
  hasMore: boolean,
  throughSeq: number,
): { records: HistoryLine[]; nextCursor: HistoryCursor | null } {
  const valid: Record<string, unknown>[] = []
  for (const raw of rawRecords) {
    const row = asRecord(raw)
    const rowType = row.type
    if (rowType !== 'event' && rowType !== 'chunks') continue
    const event = asRecord(row.event)
    if (typeof event.seq !== 'number' || !Number.isSafeInteger(event.seq) || event.seq < 0 || typeof event.type !== 'string' || !event.type) {
      continue
    }
    valid.push(row)
  }
  const selected: HistoryLine[] = []
  let budget = MAX_STREAM_SNAPSHOT_BUDGET
  for (const row of [...valid].reverse()) {
    const event = asRecord(row.event)
    const json = JSON.stringify(compactHistoryEnvelope(row))
    if (selected.length > 0 && json.length > budget) break
    const text = json.slice(0, Math.min(budget, MAX_STREAM_RECORD_CHARS))
    selected.unshift({
      seq: event.seq as number,
      type: event.type as string,
      json: text,
      truncated: text.length < json.length,
    })
    budget -= text.length
    if (budget <= 0) break
  }
  const more = hasMore || selected.length < valid.length
  const beforeSeq = selected.length === 0 ? undefined : Math.min(...selected.map(row => row.seq))
  return {
    records: selected,
    nextCursor: more && beforeSeq !== undefined && beforeSeq > 0 && Number.isSafeInteger(throughSeq) && throughSeq >= beforeSeq
      ? { throughSeq, beforeSeq }
      : null,
  }
}

/** Replace in place when seq matches, otherwise insert sorted ascending and cap to maxRecords. */
export function mergeStreamRecord(
  existing: readonly HistoryLine[],
  incoming: HistoryLine,
  maxRecords = MAX_STREAM_RECORDS,
): HistoryLine[] {
  const index = existing.findIndex(row => row.seq === incoming.seq)
  let next: HistoryLine[]
  if (index >= 0) {
    next = existing.slice()
    next[index] = incoming
  } else {
    next = [...existing, incoming].sort((a, b) => a.seq - b.seq)
  }
  return next.length > maxRecords ? next.slice(next.length - maxRecords) : next
}

/** Apply an incremental text/reasoning delta or reset the transient live buffer. */
export function applyLiveDelta(
  current: LiveDelta | undefined,
  frame: { textDelta?: string; reasoningDelta?: string; reset?: boolean },
): LiveDelta | undefined {
  if (frame.reset) return undefined
  const prevText = current?.text ?? ''
  const prevReasoning = current?.reasoning ?? ''
  const text = typeof frame.textDelta === 'string' && frame.textDelta
    ? (prevText + frame.textDelta).slice(0, MAX_LIVE_DELTA_CHARS)
    : prevText
  const reasoning = typeof frame.reasoningDelta === 'string' && frame.reasoningDelta
    ? (prevReasoning + frame.reasoningDelta).slice(0, MAX_LIVE_DELTA_CHARS)
    : prevReasoning
  if (!text && !reasoning) return undefined
  return { text, reasoning }
}

function isHistoryLine(value: unknown): value is HistoryLine {
  const row = asRecord(value)
  return typeof row.seq === 'number' && Number.isSafeInteger(row.seq) && row.seq >= 0
    && typeof row.type === 'string'
    && typeof row.json === 'string'
    && typeof row.truncated === 'boolean'
}

function isCursor(value: unknown): value is HistoryCursor | null {
  if (value === null) return true
  const obj = asRecord(value)
  return typeof obj.throughSeq === 'number' && Number.isSafeInteger(obj.throughSeq) && obj.throughSeq >= 0
    && typeof obj.beforeSeq === 'number' && Number.isSafeInteger(obj.beforeSeq) && obj.beforeSeq >= 0
}

function isQuestionField(value: unknown): value is PendingQuestionField {
  const obj = asRecord(value)
  if (typeof obj.id !== 'string' || !obj.id || typeof obj.question !== 'string') return false
  if (obj.header !== undefined && typeof obj.header !== 'string') return false
  if (obj.multiSelect !== undefined && typeof obj.multiSelect !== 'boolean') return false
  if (obj.options !== undefined) {
    if (!Array.isArray(obj.options)) return false
    for (const opt of obj.options) {
      const o = asRecord(opt)
      if (typeof o.label !== 'string') return false
      if (o.description !== undefined && typeof o.description !== 'string') return false
    }
  }
  return true
}

function isPendingInteraction(value: unknown): value is PendingInteraction {
  const obj = asRecord(value)
  if (typeof obj.id !== 'string' || !obj.id) return false
  if (obj.kind !== 'approval' && obj.kind !== 'question') return false
  if (typeof obj.requestHandle !== 'string' || !obj.requestHandle) return false
  if (obj.toolName !== undefined && typeof obj.toolName !== 'string') return false
  if (obj.summary !== undefined && typeof obj.summary !== 'string') return false
  if (obj.argsText !== undefined && typeof obj.argsText !== 'string') return false
  if (obj.reason !== undefined && typeof obj.reason !== 'string') return false
  if (obj.requiresNative !== undefined && typeof obj.requiresNative !== 'boolean') return false
  if (obj.state !== undefined && obj.state !== 'open' && obj.state !== 'continued') return false
  if (obj.deadline !== undefined && (typeof obj.deadline !== 'number' || !Number.isSafeInteger(obj.deadline) || obj.deadline <= 0)) return false
  if (obj.canHoldTimeout !== undefined && typeof obj.canHoldTimeout !== 'boolean') return false
  if (obj.questions !== undefined && (!Array.isArray(obj.questions) || !obj.questions.every(isQuestionField))) return false
  return true
}

function isQueuedPromptItem(value: unknown): value is QueuedPromptItem {
  const obj = asRecord(value)
  if (typeof obj.id !== 'string' || !obj.id) return false
  if (typeof obj.text !== 'string') return false
  if (obj.rpcId !== undefined && typeof obj.rpcId !== 'string') return false
  if (obj.attachmentCount !== undefined && (typeof obj.attachmentCount !== 'number' || !Number.isSafeInteger(obj.attachmentCount) || obj.attachmentCount < 0)) {
    return false
  }
  if (obj.truncated !== undefined && typeof obj.truncated !== 'boolean') return false
  return true
}

function isTokenUsageSummary(value: unknown): value is SessionUsageSummary {
  const obj = asRecord(value)
  const validNum = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
  if (!validNum(obj.inputTokens) || !validNum(obj.outputTokens)) return false
  if (obj.cacheReadTokens !== undefined && !validNum(obj.cacheReadTokens)) return false
  if (obj.cacheWriteTokens !== undefined && !validNum(obj.cacheWriteTokens)) return false
  return true
}

/** True when a stream error represents a permanent failure (e.g. HTTP 400/403/404) that should not retry. */
export function isFatalStreamError(error: unknown): boolean {
  return error !== null && typeof error === 'object' && (error as { fatal?: unknown }).fatal === true
}

/** Safely parse and validate one NDJSON frame line emitted by `agents.stream`. */
export function parseAgentStreamFrame(line: string): AgentStreamFrame | undefined {
  const trimmed = line.trim()
  if (!trimmed) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  const frame = asRecord(parsed)
  switch (frame.type) {
    case 'heartbeat':
      return { type: 'heartbeat' }
    case 'status':
      return typeof frame.status === 'string' && VALID_STATES.has(frame.status as State)
        ? { type: 'status', status: frame.status as State }
        : undefined
    case 'snapshot': {
      if (typeof frame.status !== 'string' || !VALID_STATES.has(frame.status as State)) return undefined
      if (!Array.isArray(frame.records) || !frame.records.every(isHistoryLine)) return undefined
      if (!isCursor(frame.nextCursor)) return undefined
      return { type: 'snapshot', status: frame.status as State, records: frame.records, nextCursor: frame.nextCursor }
    }
    case 'record':
      return isHistoryLine(frame.record) ? { type: 'record', record: frame.record } : undefined
    case 'delta': {
      const reset = frame.reset === true
      const textDelta = typeof frame.textDelta === 'string' ? frame.textDelta : undefined
      const reasoningDelta = typeof frame.reasoningDelta === 'string' ? frame.reasoningDelta : undefined
      if (!reset && textDelta === undefined && reasoningDelta === undefined) return undefined
      return {
        type: 'delta',
        ...(reset ? { reset: true } : {}),
        ...(textDelta !== undefined ? { textDelta } : {}),
        ...(reasoningDelta !== undefined ? { reasoningDelta } : {}),
      }
    }
    case 'projection':
      return frame.key === 'title' && typeof frame.value === 'string'
        ? { type: 'projection', key: 'title', value: frame.value }
        : undefined
    case 'interactions':
      return Array.isArray(frame.items) && frame.items.every(isPendingInteraction)
        ? { type: 'interactions', items: frame.items }
        : undefined
    case 'queue':
      return Array.isArray(frame.items) && frame.items.every(isQueuedPromptItem)
        ? { type: 'queue', items: frame.items }
        : undefined
    case 'usage': {
      const hasPressure = Object.hasOwn(frame, 'contextPressure')
      const contextPressure = frame.contextPressure === null
        ? null
        : hasPressure ? parseContextPressure(frame.contextPressure) : undefined
      if (hasPressure && frame.contextPressure !== undefined && contextPressure === undefined) return undefined
      const rawTu = frame.tokenUsage
      let tokenUsage: SessionUsageSummary | undefined
      if (rawTu !== undefined) {
        if (isTokenUsageSummary(rawTu)) {
          tokenUsage = {
            inputTokens: rawTu.inputTokens,
            outputTokens: rawTu.outputTokens,
            ...(rawTu.cacheReadTokens === undefined ? {} : { cacheReadTokens: rawTu.cacheReadTokens }),
            ...(rawTu.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: rawTu.cacheWriteTokens }),
          }
        } else {
          tokenUsage = parseTokenUsage(rawTu)
        }
        if (tokenUsage === undefined) return undefined
      }
      if (contextPressure === undefined && tokenUsage === undefined) return undefined
      return {
        type: 'usage',
        ...(contextPressure !== undefined ? { contextPressure } : {}),
        ...(tokenUsage !== undefined ? { tokenUsage } : {}),
      }
    }
    case 'todos': {
      const items = normalizeTodoItems(frame.items)
      return items === undefined ? undefined : { type: 'todos', items }
    }
    case 'retry': {
      if (frame.retry === null) return { type: 'retry', retry: null }
      const obj = asRecord(frame.retry)
      if (typeof obj.attempt !== 'number' || !Number.isSafeInteger(obj.attempt) || obj.attempt < 1) return undefined
      if (obj.maxAttempts !== undefined && (typeof obj.maxAttempts !== 'number' || !Number.isSafeInteger(obj.maxAttempts) || obj.maxAttempts < obj.attempt)) {
        return undefined
      }
      return {
        type: 'retry',
        retry: {
          attempt: obj.attempt,
          ...(obj.maxAttempts !== undefined ? { maxAttempts: obj.maxAttempts } : {}),
        },
      }
    }
    default:
      return undefined
  }
}
