import {
  createEvent,
  encodeMessage,
  MAX_SECURE_MESSAGE_BYTES,
} from '@ds-harness-remote/protocol'
import { homedir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'
import { mayExceedJsonUtf8Limit } from '../../frame-size-guard.js'
import type { LogLevel, SafeLogger } from '../../logging.js'
import { RpcError } from '../../safe-error.js'
import { readSessionUpstreamFailure } from '../../session-upstream-failure.js'
import { AntigravityAcpError } from '../adapters/antigravity-process.js'
import { CursorAcpError } from '../adapters/cursor-process.js'
import { OpencodeAcpError } from '../adapters/opencode-process.js'
import { isValidAcpBackendId } from '../method-policy.js'
import {
  ACP_ENVELOPE_UPPER_BOUND_BYTES,
  MAX_PROMPT_FALLBACK_TITLE_CHARS,
  OPENCODE_DEFAULT_TITLE,
  type AcpDirectoryEntry,
  type PendingApproval,
} from './types.js'

export class CachedBinaryUnavailableError extends CursorAcpError {}

export interface RespondEnvelope {
  requestHandle: string
  decision: 'allow-once' | 'reject-once' | 'cancel'
  result?: unknown
}

export function parseCallEnvelope(input: unknown): { method: string; params: unknown } {
  if (!isRecord(input) || typeof input.method !== 'string') {
    throw new RpcError('INVALID_MESSAGE', 'The Cursor call envelope is invalid.')
  }
  return { method: input.method, params: input.params ?? {} }
}

const VALID_RESPOND_KEYS = new Set(['requestHandle', 'decision', 'result'])
const VALID_RESPOND_DECISIONS = new Set(['allow-once', 'reject-once', 'cancel'])

export function parseRespondEnvelope(input: unknown): RespondEnvelope {
  if (
    !isRecord(input)
    || typeof input.requestHandle !== 'string'
    || input.requestHandle.length === 0
    || Object.keys(input).some(key => !VALID_RESPOND_KEYS.has(key))
    || typeof input.decision !== 'string'
    || !VALID_RESPOND_DECISIONS.has(input.decision)
  ) {
    throw new RpcError('INVALID_MESSAGE', 'The ACP respond envelope is invalid.')
  }
  return input as unknown as RespondEnvelope
}

const VALID_PERMISSION_KINDS = new Set(['allow_once', 'allow_always', 'reject_once', 'reject_always'])

function parsePermissionOption(option: unknown, seenIds: Set<string>): { kind: string; optionId: string } {
  if (
    !isRecord(option)
    || typeof option.optionId !== 'string'
    || !option.optionId
    || typeof option.kind !== 'string'
    || !VALID_PERMISSION_KINDS.has(option.kind)
    || seenIds.has(option.optionId)
  ) {
    throw new Error('Invalid permission option')
  }
  seenIds.add(option.optionId)
  return { kind: option.kind, optionId: option.optionId }
}

export function permissionOptions(params: unknown): PendingApproval['options'] {
  if (!isRecord(params) || !Array.isArray(params.options) || params.options.length === 0) {
    throw new Error('Missing permission options')
  }
  const ids = new Set<string>()
  const options = params.options.map(option => parsePermissionOption(option, ids))
  for (const kind of ['allow_once', 'reject_once']) {
    if (options.filter(option => option.kind === kind).length > 1) {
      throw new Error('Ambiguous permission option')
    }
  }
  return options
}

function invalidApprovalResult(): RpcError {
  return new RpcError('INVALID_MESSAGE', 'The ACP approval result is not allowed.')
}

export function mapRequestPermissionDecision(params: RespondEnvelope, pending: PendingApproval): unknown {
  if (params.result !== undefined) throw invalidApprovalResult()
  if (params.decision === 'cancel') return undefined
  const kind = params.decision === 'allow-once' ? 'allow_once' : 'reject_once'
  const option = pending.options.find(item => item.kind === kind)
  if (!option) throw invalidApprovalResult()
  return { outcome: { outcome: 'selected', optionId: option.optionId } }
}

const ALLOWED_ASK_QUESTION_KEYS = new Set(['outcome', 'answers', 'selectedOptionIds', 'response'])

export function mapAskQuestionDecision(params: RespondEnvelope): unknown {
  if (params.result === undefined) return { outcome: { outcome: 'answered' } }
  if (!isRecord(params.result)) throw invalidApprovalResult()
  const outcomeRecord = isRecord(params.result.outcome) ? params.result.outcome : params.result
  const outcomeKind = typeof outcomeRecord.outcome === 'string' ? outcomeRecord.outcome : 'answered'
  if (outcomeKind !== 'answered' && outcomeKind !== 'selected') throw invalidApprovalResult()
  if (Object.keys(outcomeRecord).some(key => !ALLOWED_ASK_QUESTION_KEYS.has(key))) throw invalidApprovalResult()
  return {
    outcome: {
      outcome: outcomeKind,
      ...(outcomeRecord.answers !== undefined ? { answers: outcomeRecord.answers } : {}),
      ...(outcomeRecord.selectedOptionIds !== undefined ? { selectedOptionIds: outcomeRecord.selectedOptionIds } : {}),
      ...(typeof outcomeRecord.response === 'string' ? { response: outcomeRecord.response } : {}),
    },
  }
}

export function mapPlanDecision(params: RespondEnvelope, pending: PendingApproval): unknown {
  const outcome = pending.method === 'cursor/create_plan'
    ? params.decision === 'allow-once' ? 'accepted' : params.decision === 'cancel' ? 'cancelled' : 'rejected'
    : 'cancelled'
  if (params.result !== undefined) {
    const valid = isRecord(params.result)
      && Object.keys(params.result).length === 1
      && isRecord(params.result.outcome)
      && Object.keys(params.result.outcome).length === 1
      && params.result.outcome.outcome === outcome
    if (!valid) throw invalidApprovalResult()
  }
  return { outcome: { outcome } }
}

export function mapPermissionDecision(params: RespondEnvelope, pending: PendingApproval): unknown {
  if (pending.method === 'session/request_permission') {
    return mapRequestPermissionDecision(params, pending)
  }
  if (pending.method === 'cursor/ask_question' && params.decision === 'allow-once') {
    return mapAskQuestionDecision(params)
  }
  return mapPlanDecision(params, pending)
}

export function readSessionId(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  return typeof value.sessionId === 'string' ? value.sessionId : undefined
}

export function readNestedSessionId(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  if (isRecord(value.update) && typeof value.update.sessionId === 'string') return value.update.sessionId
  return undefined
}

const SESSION_RESULT_KEYS = new Set(['sessionId', 'stopReason', 'mode', 'currentModeId', 'modes'])

export function sanitizeSessionResult(value: unknown): unknown {
  if (!isRecord(value)) return value
  const next: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (SESSION_RESULT_KEYS.has(key)) next[key] = entry
  }
  return Object.keys(next).length > 0 ? next : value
}

const USAGE_ALIASES: ReadonlyArray<readonly [string, string]> = [
  ['inputTokens', 'inputTokens'],
  ['input_tokens', 'inputTokens'],
  ['outputTokens', 'outputTokens'],
  ['output_tokens', 'outputTokens'],
  ['cacheReadTokens', 'cacheReadTokens'],
  ['cache_read_tokens', 'cacheReadTokens'],
  ['cachedReadTokens', 'cacheReadTokens'],
  ['cached_read_tokens', 'cacheReadTokens'],
  ['cacheWriteTokens', 'cacheWriteTokens'],
  ['cache_write_tokens', 'cacheWriteTokens'],
  ['cachedWriteTokens', 'cacheWriteTokens'],
  ['cached_write_tokens', 'cacheWriteTokens'],
  ['reasoningTokens', 'reasoningTokens'],
  ['reasoning_tokens', 'reasoningTokens'],
  ['thoughtTokens', 'reasoningTokens'],
  ['thought_tokens', 'reasoningTokens'],
  ['totalTokens', 'totalTokens'],
  ['total_tokens', 'totalTokens'],
]

export function sanitizeUsage(value: unknown): Record<string, number> | undefined {
  if (!isRecord(value)) return undefined
  const normalized: Record<string, number> = {}
  for (const [source, target] of USAGE_ALIASES) {
    const num = value[source]
    if (typeof num === 'number' && Number.isFinite(num) && num >= 0 && normalized[target] === undefined) {
      normalized[target] = num
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined
}

export function parsePublicSessionId(value: string, strictNativeId = false): { prefix: string; backend: string; nativeId: string } | undefined {
  const match = /^([a-z0-9][a-z0-9._-]{0,31}):(.+)$/i.exec(value)
  if (!match) return undefined
  const prefix = match[1]!
  const nativeId = match[2]!
  if (strictNativeId && !/^[A-Za-z0-9_-]{1,240}$/.test(nativeId)) return undefined
  const backend = prefix === 'acp' ? 'antigravity' : prefix
  if (backend === 'codex' || backend === 'harness') return undefined
  if (!isValidAcpBackendId(backend)) return undefined
  return { prefix, backend, nativeId }
}

export function buildCrumbs(path: string, home: string): AcpDirectoryEntry[] {
  const crumbs: AcpDirectoryEntry[] = []
  let current = path
  while (true) {
    crumbs.unshift({
      name: current === home ? '~' : basename(current) || current,
      path: current,
      hidden: false,
    })
    const parent = resolve(current, '..')
    if (parent === current) break
    if (home !== '' && relative(home, current) === '' && current !== home) break
    current = parent
    if (crumbs.length >= 32) break
  }
  return crumbs
}

/**
 * Prefer `~/.local/bin/agent` when the user kept the default command. Explicit
 * binary configuration is never rewritten.
 */
export function cursorBinaryCandidates(configured: string): string[] {
  const userHome = homedir()
  if (configured === 'agy' || configured === 'antigravity') {
    return [join(userHome, '.local', 'bin', 'agy'), 'agy']
  }
  if (configured === 'agent' || configured === 'cursor') {
    return [join(userHome, '.local', 'bin', 'agent'), 'agent']
  }
  if (configured === 'opencode') {
    return [
      // Official installer location (curl -fsSL https://opencode.ai/install | bash).
      join(userHome, '.opencode', 'bin', 'opencode'),
      join(userHome, '.local', 'bin', 'opencode'),
      'opencode',
    ]
  }
  if (configured === 'kimi') {
    return [
      join(userHome, '.kimi-code', 'bin', 'kimi'),
      join(userHome, '.local', 'bin', 'kimi'),
      'kimi',
    ]
  }
  if (configured === 'copilot') {
    return [join(userHome, '.local', 'bin', 'copilot'), 'copilot']
  }
  return [configured]
}

export const SAFE_ACP_ERROR_MESSAGES: Record<string, string> = {
  OPENCODE_HISTORY_TOO_LARGE: 'OpenCode history exceeds the transfer limit.',
  OPENCODE_HISTORY_BUSY: 'An OpenCode history read is already in progress.',
  OPENCODE_CLOSED: 'OpenCode ACP is closed.',
  OPENCODE_UNAVAILABLE: 'OpenCode ACP is not available.',
  OPENCODE_STARTING: 'OpenCode ACP is already starting.',
  OPENCODE_BINARY_UNAVAILABLE: 'OpenCode ACP communication failed.',
  OPENCODE_ACP_EXITED: 'OpenCode ACP exited unexpectedly.',
  OPENCODE_INITIALIZE_FAILED: 'OpenCode ACP initialization failed.',
  OPENCODE_REQUEST_TIMEOUT: 'OpenCode ACP request timed out.',
  OPENCODE_ARCHIVE_UNAVAILABLE: 'The Host OpenCode native API is unavailable.',
  OPENCODE_CLI_PROBE_FAILED: 'The Host OpenCode CLI probe failed.',
  OPENCODE_UPSTREAM_ERROR: 'OpenCode ACP rejected the request.',
  ACP_CLOSED: 'The ACP backend is closed.',
  ACP_INVALID_SESSION: 'The ACP backend returned an invalid session.',
  ACP_PROCESS_LIMIT: 'Too many ACP sessions are active.',
  ACP_HISTORY_TOO_LARGE: 'The ACP session history exceeds the transfer limit.',
  ACP_SESSION_NOT_LOADED: 'Load the ACP session before continuing.',
  ACP_SESSION_BUSY: 'The ACP session is busy.',
  ACP_SESSION_ARCHIVED: 'This ACP session is archived.',
  ACP_AUTH_REQUIRED: 'Authentication is required for the ACP backend.',
  PROMPT_IN_PROGRESS: 'An ACP reply is already in progress.',
  ANTIGRAVITY_INIT_TIMEOUT: 'Antigravity initialization timed out.',
  ANTIGRAVITY_EXITED: 'Antigravity ACP exited unexpectedly.',
  ANTIGRAVITY_TURN_FAILED: 'Antigravity turn failed.',
  SESSION_MISMATCH: 'The ACP session does not match the active conversation.',
  METHOD_NOT_SUPPORTED: 'The ACP backend does not support this method.',
  INVALID_MESSAGE: 'The ACP request parameters are invalid.',
}

export const SAFE_ACP_ERROR_SUFFIXES: ReadonlyArray<readonly [string, string]> = [
  ['_UPSTREAM_ERROR', 'The ACP backend rejected the request.'],
  ['_CLOSED', 'The ACP backend is closed.'],
  ['_UNAVAILABLE', 'The ACP backend is not available.'],
  ['_STARTING', 'The ACP backend is already starting.'],
  ['_BINARY_UNAVAILABLE', 'The ACP backend communication failed.'],
  ['_ACP_EXITED', 'The ACP backend exited unexpectedly.'],
  ['_INITIALIZE_FAILED', 'The ACP backend initialization failed.'],
  ['_REQUEST_TIMEOUT', 'The ACP backend request timed out.'],
  ['_RESPONSE_TOO_LARGE', 'The ACP backend response exceeded the limit.'],
  ['_INVALID_RESPONSE', 'The ACP backend emitted an invalid response.'],
]

export function safeAcpRpcMessage(error: CursorAcpError | OpencodeAcpError | AntigravityAcpError): string {
  if (error instanceof CursorAcpError && error.authDiagnostic?.authStatus === 'auth_required') {
    return 'The ACP backend authentication failed.'
  }
  if (error.code === 'OPENCODE_UPSTREAM_ERROR' && error.message === 'OpenCode ACP authentication failed.') {
    return 'OpenCode ACP authentication failed.'
  }
  const exact = SAFE_ACP_ERROR_MESSAGES[error.code]
  if (exact !== undefined) return exact
  for (const [suffix, message] of SAFE_ACP_ERROR_SUFFIXES) {
    if (error.code.endsWith(suffix)) return message
  }
  return 'The ACP backend could not complete the request.'
}

/**
 * Convert typed OpenCode/Cursor/Antigravity adapter failures into safe RpcErrors
 * at the gateway boundary so RpcRouter preserves specific error codes without ever
 * leaking raw upstream guidance, host paths, or causes onto the wire.
 */
export function mapAcpError(error: unknown, includeUpstreamDetails = false): unknown {
  if (error instanceof RpcError) return error
  if (!(error instanceof OpencodeAcpError || error instanceof CursorAcpError || error instanceof AntigravityAcpError)) return error
  const code = /^[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : 'INTERNAL_ERROR'
  if (code === 'INTERNAL_ERROR') return new RpcError('INTERNAL_ERROR', 'The Host could not complete the request.')
  const upstream = includeUpstreamDetails && (code.endsWith('_UPSTREAM_ERROR') || code === 'ACP_AUTH_REQUIRED' || code === 'ANTIGRAVITY_TURN_FAILED')
    ? readSessionUpstreamFailure(error)
    : undefined
  return new RpcError(code, safeAcpRpcMessage(error), upstream !== undefined ? { upstream } : undefined)
}

export function errorCode(error: unknown): string {
  if (error instanceof CursorAcpError || error instanceof OpencodeAcpError || error instanceof AntigravityAcpError || error instanceof RpcError) return error.code
  return 'CURSOR_UNAVAILABLE'
}

const OVERSIZED_FRAME_ERROR_CODES = new Set(['RESPONSE_TOO_LARGE', 'FRAME_TOO_LARGE', 'PAYLOAD_TOO_LARGE'])
// Live vs replay ACP event envelope difference: `hostTurnActive: true` -> `false` (+1B),
// `,"replayed":true` (+16B), plus margin for timestamp digit rollover.
export const MAX_ACP_REPLAY_ENVELOPE_DELTA_BYTES = 24

export function isOversizedAcpFrame(
  sessionId: string,
  frame: { method: string; params: unknown },
  maxBytes = MAX_SECURE_MESSAGE_BYTES,
): boolean {
  const envelopeBudget = ACP_ENVELOPE_UPPER_BOUND_BYTES + (sessionId.length + frame.method.length) * 6
  if (!mayExceedJsonUtf8Limit(frame.params, maxBytes - envelopeBudget)) return false
  return encodeMessage(createEvent('agent.acp.frame', {
    streamId: `session:${sessionId}`,
    // Budget for the largest delivery envelope, including offline replay.
    hostTurnActive: false,
    replayed: true,
    frame,
  })).byteLength > maxBytes
}

function readErrorMessage(value: unknown): string | undefined {
  if (value instanceof Error) return value.message
  if (isRecord(value) && typeof value.message === 'string') return value.message
  return undefined
}

function readErrorCause(value: unknown): unknown {
  if (value instanceof Error) return value.cause
  if (isRecord(value)) return value.cause
  return undefined
}

export function isResponseTooLarge(error: unknown): boolean {
  const seen = new Set<unknown>()
  let current: unknown = error
  while (current !== undefined && current !== null && !seen.has(current) && seen.size < 8) {
    seen.add(current)
    if (isRecord(current) && typeof current.code === 'string' && OVERSIZED_FRAME_ERROR_CODES.has(current.code)) {
      return true
    }
    const message = readErrorMessage(current)
    if (message !== undefined && /secure message exceeds the reassembly limit|exceeds the secure channel limit/i.test(message)) {
      return true
    }
    current = readErrorCause(current)
  }
  return false
}

export function shortSessionId(sessionId: string): string {
  return sessionId.length <= 16 ? sessionId : `${sessionId.slice(0, 8)}…${sessionId.slice(-4)}`
}

export function takeTurnCatchUp(
  turnCatchUp: Map<string, Array<{ method: string; params: unknown }>>,
  sessionId: string,
): Array<{ method: string; params: unknown }> {
  const list = turnCatchUp.get(sessionId) ?? []
  turnCatchUp.delete(sessionId)
  return list
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function buildAcpApprovalFrameParams(
  rawParams: unknown,
  requestHandle: string,
  sessionId: string,
  method: string,
): Record<string, unknown> {
  return {
    ...(isRecord(rawParams) ? rawParams : {}),
    requestHandle,
    sessionId,
    upstreamMethod: method,
  }
}

export function acpApprovalSummary(method: string, params: unknown): string | undefined {
  if (isRecord(params)) {
    if (isRecord(params.toolCall) && typeof params.toolCall.title === 'string' && params.toolCall.title.trim().length > 0) {
      return params.toolCall.title.trim()
    }
    for (const key of ['question', 'title', 'reason', 'command', 'prompt', 'message']) {
      const candidate = params[key]
      if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim()
    }
  }
  return method === 'cursor/ask_question' ? 'Question requires input' : 'Permission required'
}

export function acpDetachedBudgetKey(backend: string, handle: string): string {
  return `acp:${backend}:${handle}`
}

export function normalizeSessionTitle(title: unknown, backend?: string): string | undefined {
  if (typeof title !== 'string') return undefined
  const trimmed = title.trim()
  if (trimmed.length === 0 || trimmed === 'Untitled Session') return undefined
  if (backend === 'opencode' && OPENCODE_DEFAULT_TITLE.test(trimmed)) return undefined
  return trimmed
}

export function extractPromptFallbackTitle(prompt: unknown): string | undefined {
  if (!Array.isArray(prompt)) return undefined
  for (const part of prompt) {
    if (!isRecord(part) || part.type !== 'text' || typeof part.text !== 'string') continue
    const normalized = part.text.replace(/\s+/g, ' ').trim()
    if (normalized.length > 0) {
      return Array.from(normalized).slice(0, MAX_PROMPT_FALLBACK_TITLE_CHARS).join('')
    }
  }
  return undefined
}

export function raceCatalogWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = () => {
      cleanup()
      rejectPromise(signal.reason)
    }
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => { cleanup(); resolvePromise(value) },
      error => { cleanup(); rejectPromise(error) },
    )
  })
}

type BufferedLogEntry = readonly [LogLevel, string, Record<string, unknown> | undefined]

/**
 * Buffers one candidate launch attempt's adapter logs until the gateway has
 * registered the started client. A candidate that fails to start (e.g. a
 * preferred binary path that does not exist while a later candidate works)
 * must not surface warn/error noise, so its buffered entries are discarded;
 * a successful candidate flushes its buffered entries and then forwards
 * live. The wrapper delegates level filtering and redaction to the wrapped
 * logger on flush, so flushing through it keeps the original semantics.
 */
export class CandidateStartupLogger {
  readonly logger: SafeLogger
  private buffer: BufferedLogEntry[] = []
  private settled = false

  constructor(private readonly target: SafeLogger) {
    const record = (level: LogLevel) => (message: string, fields?: Record<string, unknown>): void => {
      if (this.settled) this.target[level](message, fields)
      else this.buffer.push([level, message, fields])
    }
    // Plain forwarding object, not a SafeLogger instance: level filtering and
    // formatting stay with the wrapped logger, on flush and live alike.
    this.logger = {
      debug: record('debug'),
      info: record('info'),
      warn: record('warn'),
      error: record('error'),
    } as unknown as SafeLogger
  }

  /** Flush buffered entries, then forward all future logs live. */
  release(): void {
    if (this.settled) return
    this.settled = true
    const pending = this.buffer
    this.buffer = []
    for (const [level, message, fields] of pending) {
      try { this.target[level](message, fields) } catch { /* live logs already went out */ }
    }
  }

  /** Drop buffered entries and forward future logs live (the failed client is closed). */
  discard(): void {
    this.settled = true
    this.buffer = []
  }
}
