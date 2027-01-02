import type { AttentionBackend, AttentionItem, AttentionMode } from '@ds-harness-remote/protocol'

export const DEFAULT_OBSERVER_BACKOFF_MS = [2_000, 5_000, 10_000, 30_000, 60_000] as const

export const TERMINAL_OBSERVER_ERROR_CODES = new Set([
  'gateway/interactions-forbidden',
  'gateway/not-found',
  'gateway/invocation-unavailable',
])

export const MAX_SESSION_METADATA_ENTRIES = 512
export const MAX_TRACKED_TITLES = 2048

export const BOT_INBOX_APPROVAL_KINDS = new Set(['secret', 'connector', 'mail', 'computer', 'handoff', 'learning'])
export const BOT_INBOX_QUESTION_KINDS = new Set(['view', 'goal', 'blocked', 'model', 'paused', 'room-paused'])

export interface AttentionSessionInfo {
  backend: AttentionBackend
  acpAdapter?: string
  mode: AttentionMode
  workspaceId?: string
  workspaceLabel?: string
  sessionId: string
  sessionTitle?: string
  summary?: string
}

export interface AttentionInteractionInfo extends AttentionSessionInfo {
  id: string
  status: 'waiting_approval' | 'waiting_question'
  detachedExpiresAt?: number
}

export type AttentionObservationState = 'live' | 'connecting' | 'unavailable'

export type AttentionObservationReason =
  | 'not_started'
  | 'unsupported_version'
  | 'no_carrier'
  | 'no_observer_peer'
  | 'unsupported'
  | 'awaiting_baseline'
  | 'reconnecting'
  | 'terminal_error'
  | 'closed'

export type AttentionBackendStatus = 'active' | 'idle' | 'unknown'

export interface AttentionObserverSnapshot {
  observation: AttentionObservationState
  passiveSubscription: boolean
  reason?: AttentionObservationReason
  syncedAt?: number
}

export interface AttentionBackendObservability extends AttentionObserverSnapshot {
  backend: AttentionBackend
  status: AttentionBackendStatus
}

export interface HostAttentionObservability {
  status: AttentionBackendStatus
  backends: Record<AttentionBackend, AttentionBackendObservability>
}

/** Insert or refresh a key in an insertion-ordered Map while bounding its size. */
export function setBoundedLru<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

/** Insert or refresh a value in an insertion-ordered Set while bounding its size. Returns true if newly added. */
export function addBoundedLru<T>(set: Set<T>, value: T, maxEntries: number): boolean {
  if (set.has(value)) {
    set.delete(value)
    set.add(value)
    return false
  }
  set.add(value)
  while (set.size > maxEntries) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
  return true
}

/** Cancellable retry backoff timer shared by passive observer loops. */
export class CancellableBackoff {
  private timer?: ReturnType<typeof setTimeout>
  private wake?: () => void

  wait(delayMs: number, isClosed: () => boolean): Promise<void> {
    if (isClosed()) return Promise.resolve()
    return new Promise<void>(resolve => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        if (this.timer !== undefined) {
          clearTimeout(this.timer)
          this.timer = undefined
        }
        if (this.wake === done) {
          this.wake = undefined
        }
        resolve()
      }
      this.wake = done
      this.timer = setTimeout(done, Math.max(0, delayMs))
      this.timer.unref?.()
    })
  }

  cancel(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    const wake = this.wake
    this.wake = undefined
    wake?.()
  }
}

export function sessionItemId(backend: AttentionBackend, sessionId: string, acpAdapter?: string): string {
  return acpAdapter === undefined
    ? truncateId(`${backend}:session:${sessionId}`, 256)
    : truncateId(`${backend}:${acpAdapter}:session:${sessionId}`, 256)
}

export function codexApprovalItemId(requestHandle: string): string {
  return truncateId(`codex:approval:${requestHandle}`, 256)
}

export function acpApprovalItemId(backend: string, requestHandle: string): string {
  return truncateId(`acp:${backend}:approval:${requestHandle}`, 256)
}

export function harnessApprovalItemId(eventId: string): string {
  return truncateId(`harness:approval:${eventId}`, 256)
}

export function harnessQuestionItemId(eventId: string): string {
  return truncateId(`harness:question:${eventId}`, 256)
}

export function harnessProjectedQuestionItemId(sessionId: string, callId: string): string {
  return truncateId(`harness:question:${sessionId}:${callId}`, 256)
}

export function botApprovalItemId(approvalId: string): string {
  return truncateId(`ds-bot:approval:${approvalId}`, 256)
}

export function botQuestionItemId(sessionId: string, questionId: string): string {
  return truncateId(`ds-bot:question:${sessionId}:${questionId}`, 256)
}

export function botInboxItemId(kind: string, itemId: string): string {
  return truncateId(`ds-bot:inbox:${kind}:${itemId}`, 256)
}

export function truncateText(value: string, maxChars: number): string {
  const normalized = value.replace(/\s+/g, ' ').trim()
  if (normalized.length <= maxChars) return normalized
  // Never keep half of a surrogate pair at the cut.
  const end = normalized.codePointAt(maxChars - 1)! > 0xffff ? maxChars - 1 : maxChars
  return normalized.slice(0, end)
}

export function truncateId(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : value.slice(0, maxChars)
}

export function itemsEquivalent(left: AttentionItem, right: AttentionItem): boolean {
  return left.id === right.id
    && left.backend === right.backend
    && left.acpAdapter === right.acpAdapter
    && left.mode === right.mode
    && left.workspaceId === right.workspaceId
    && left.workspaceLabel === right.workspaceLabel
    && left.sessionId === right.sessionId
    && left.sessionTitle === right.sessionTitle
    && left.status === right.status
    && left.summary === right.summary
    && left.detachedExpiresAt === right.detachedExpiresAt
}

export function isBotWorkActive(value: unknown): boolean {
  if (value === true) return true
  if (typeof value === 'number') return value > 0
  if (typeof value === 'string') return value.trim().length > 0 && value !== 'idle'
  if (Array.isArray(value)) return value.length > 0
  if (isRecord(value)) {
    if (value.active === false || value.running === false || value.status === 'idle') return false
    return Object.keys(value).length > 0
  }
  return false
}

export function extractHarnessQuestionSummary(request: Record<string, unknown>): string | undefined {
  if (Array.isArray(request.questions)) {
    for (const entry of request.questions) {
      const text = extractQuestionEntryText(entry)
      if (text !== undefined) return text
    }
  }
  return firstNonEmptyString(request.question, request.prompt, request.title)
}

function extractQuestionEntryText(entry: unknown): string | undefined {
  if (isRecord(entry)) {
    return firstNonEmptyString(entry.question, entry.header, entry.prompt, entry.title)
  }
  if (typeof entry === 'string' && entry.trim().length > 0) {
    return entry.trim()
  }
  return undefined
}

export function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

export function sameStringSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false
  for (const item of left) {
    if (!right.has(item)) return false
  }
  return true
}

export function controlStateSignature(value: unknown): string {
  if (value === undefined) return 'u'
  if (value === null) return 'n'
  if (typeof value === 'string') return `s:${value}`
  if (typeof value === 'number' || typeof value === 'boolean') return `p:${String(value)}`
  try {
    const serialized = JSON.stringify(value)
    if (typeof serialized === 'string') {
      return serialized.length <= 256 ? `j:${serialized}` : `h:${serialized.length}:${serialized.slice(0, 128)}`
    }
  } catch {
    // Fall back to an opaque tag if the projection payload cannot be serialized.
  }
  return 'o'
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function unwrapDsBotEnvelope(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.ok === 'boolean') return value
  return { ok: true, value }
}
