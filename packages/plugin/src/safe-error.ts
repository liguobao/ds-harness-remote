import { z } from 'zod'

export class RemoteSessionToolError extends Error {
  constructor(message: string, readonly explicit = false) { super(message) }
}

const SAFE_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{2,63}$/

export class SafeCodedError<Code extends string = string> extends Error {
  readonly code: Code
  constructor(code: Code, message: string) {
    super(message)
    this.code = code
  }
}

export class RpcError extends SafeCodedError {
  constructor(code: string, message: string, readonly details?: unknown, readonly retryable = false) {
    super(code, message)
  }
}

export function isZodErrorLike(error: unknown): error is { name: string; issues: readonly unknown[] } {
  return error instanceof z.ZodError
    || (error instanceof Error && error.name === 'ZodError' && Array.isArray((error as { issues?: unknown }).issues))
}

export function safeErrorCode(error: unknown): string {
  if (error instanceof RpcError) return error.code
  if (error instanceof SafeCodedError) return SAFE_ERROR_CODE_RE.test(error.code) ? error.code : 'INTERNAL_ERROR'
  if (isZodErrorLike(error)) return 'INVALID_MESSAGE'
  return 'INTERNAL_ERROR'
}

/**
 * Stable, non-sensitive reasons for workspace file denials. They are safe to
 * expose on the wire and to log: they describe the rule, never a path, file
 * name, file body or raw filesystem error.
 */
export const WORKSPACE_FILE_FAILURE_REASONS = [
  'scope-missing',
  'authority-unavailable',
  'root-invalid',
  'outside-root',
  'symlink',
  'not-regular-file',
  'not-found',
  'too-large',
  'io',
] as const

export type WorkspaceFileFailureReason = typeof WORKSPACE_FILE_FAILURE_REASONS[number]

const workspaceFileFailureReasons = new Set<string>(WORKSPACE_FILE_FAILURE_REASONS)

export function workspaceFileFailureReason(error: unknown): WorkspaceFileFailureReason | undefined {
  if (typeof error !== 'object' || error === null || !('details' in error)) return undefined
  const details = (error as { details?: unknown }).details
  if (typeof details !== 'object' || details === null) return undefined
  const reason = (details as Record<string, unknown>).reason
  return typeof reason === 'string' && workspaceFileFailureReasons.has(reason)
    ? reason as WorkspaceFileFailureReason
    : undefined
}

export function workspaceFileFailure(
  code: 'WORKSPACE_UNAVAILABLE' | 'WORKSPACE_PATH_DENIED' | 'WORKSPACE_TOO_LARGE',
  message: string,
  reason: WorkspaceFileFailureReason,
): RpcError {
  return new RpcError(code, message, { reason })
}

const SAFE_STARTUP_CODES = new Set([
  'IDENTITY_INVALID',
  'IDENTITY_LOCKED',
  'STORAGE_CONFLICT',
  'SERVER_CREDENTIALS_INVALID',
  'SERVER_CREDENTIALS_BUSY',
  'SERVER_CREDENTIALS_LOCK_DIRECTORY',
  'SERVER_CREDENTIALS_LOCK_UNSUPPORTED',
])

export const CREDENTIALS_LOCK_DIRECTORY_MESSAGE = 'The credential refresh lock is a directory. Stop all Harness instances, then move the old lock directory aside and restart.'

export const CREDENTIALS_LOCK_UNSUPPORTED_MESSAGE = 'Cannot create a credential lock hard link in DSH_HOME. Check write permissions and file system hard link support.'

const SAFE_STATIC_STARTUP_MESSAGES = new Set([
  'device identity is incomplete; repair it explicitly before reconnecting',
  'device public and private keys do not match',
  'device identity is locked by another process; stop other DSH instances and retry',
  'Remote storage fallback record is invalid; no credentials were changed.',
  'Both Remote storage directories exist; stop all Harness instances and resolve them manually. No credentials were overwritten.',
  'Legacy Remote storage changed after fallback; inspect it before reconnecting.',
  'Pinned Remote storage is missing; no replacement identity was created.',
  'Remote storage ownership could not be verified; nothing was moved. Inspect the legacy directory manually.',
  'Remote storage must be a real directory; symbolic links are not migrated.',
  'Remote storage contains a lock or symbolic link; stop all Harness instances and inspect it before migration.',
])

const SAFE_STORAGE_CONFLICT_PREFIXES = [
  'Remote storage ownership could not be verified; nothing was moved. Inspect the legacy directory manually. ',
  'Remote storage ownership could not be verified; nothing was moved. Legacy directory contains no Remote identity records and may belong to another plugin. Skip legacy migration in Remote settings, or inspect it manually. ',
  'Remote storage ownership could not be verified; nothing was moved. Legacy directory contains no Remote identity records and matches another Remote/tunnel plugin layout. Skip legacy migration in Remote settings to start with fresh ds-harness-remote storage. ',
]
const SAFE_SINGLE_CONFLICT_ENTRY_RE = /^Unexpected entry "[A-Za-z0-9._-]{1,160}" was found\.$/
const SAFE_MULTIPLE_CONFLICT_ENTRIES_RE = /^Unexpected entries "[A-Za-z0-9._-]{1,160}"(?:, "[A-Za-z0-9._-]{1,160}"){1,7}(?: \(and [1-9]\d{0,5} more\))? were found\.$/

function isSafeStorageConflictEntryMessage(message: string): boolean {
  const prefix = SAFE_STORAGE_CONFLICT_PREFIXES.find(candidate => message.startsWith(candidate))
  if (prefix === undefined) return false
  const suffix = message.slice(prefix.length)
  return SAFE_SINGLE_CONFLICT_ENTRY_RE.test(suffix) || SAFE_MULTIPLE_CONFLICT_ENTRIES_RE.test(suffix)
}

export interface SafeZodIssueSummary {
  code: string
  path: string
  expected?: string
  received?: string
  format?: string
}

export type StartupFailureStage =
  | 'settings'
  | 'config'
  | 'storage'
  | 'runtime-init'
  | 'runtime-start'
  | 'control-route'

export interface SafeStartupErrorLogFields extends Record<string, unknown> {
  code: string
  message: string
  stage?: StartupFailureStage
  errorName?: string
  errorType?: string
  errno?: string
  zodIssue?: SafeZodIssueSummary
  zodIssueCount?: number
  causeName?: string
}

const SAFE_ZOD_CODE_RE = /^[a-z][a-z0-9_]{1,47}$/
const SAFE_ZOD_TYPE_RE = /^[A-Za-z][A-Za-z0-9_|-]{0,31}$/
const SAFE_ZOD_PATH_SEGMENT_RE = /^[A-Za-z0-9_.-]{1,64}$/
const SENSITIVE_PATH_SEGMENT_RE = /authorization|cookie|token|secret|password|passphrase|credential|apiKey|private|shared|ciphertext|payload|prompt|source|workspace|output|registrationCode|deviceCode/i
const ZOD_V4_INVALID_TYPE_MESSAGE_RE = /^Invalid input: expected ([A-Za-z][A-Za-z0-9_|-]{0,31}), received ([A-Za-z][A-Za-z0-9_|-]{0,31})$/
const SAFE_ERROR_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/
const SAFE_ERRNO_CODE_RE = /^(?:E[A-Z0-9_]{1,31}|ERR_[A-Z0-9_]{1,48})$/

function formatSafeZodPath(rawPath: unknown): string {
  if (!Array.isArray(rawPath) || rawPath.length === 0) return '$'
  const segments = rawPath.slice(0, 8).map(segment => {
    if (typeof segment === 'number' && Number.isInteger(segment) && segment >= 0 && segment <= 999_999) {
      return String(segment)
    }
    if (typeof segment === 'string' && SAFE_ZOD_PATH_SEGMENT_RE.test(segment) && !SENSITIVE_PATH_SEGMENT_RE.test(segment)) {
      return segment
    }
    return '[redacted]'
  })
  const joined = segments.join('.')
  return rawPath.length > 8 ? `${joined}....` : joined
}

function extractFirstZodIssue(error: unknown): { issue?: SafeZodIssueSummary; count: number } | undefined {
  if (!isZodErrorLike(error)) return undefined
  const count = error.issues.length
  const first = error.issues[0]
  if (count === 0 || typeof first !== 'object' || first === null) {
    return { count }
  }
  const record = first as Record<string, unknown>
  const code = typeof record.code === 'string' && SAFE_ZOD_CODE_RE.test(record.code) ? record.code : 'invalid_value'
  const path = formatSafeZodPath(record.path)
  let expected = typeof record.expected === 'string' && SAFE_ZOD_TYPE_RE.test(record.expected) ? record.expected : undefined
  let received = typeof record.received === 'string' && SAFE_ZOD_TYPE_RE.test(record.received) ? record.received : undefined
  if ((expected === undefined || received === undefined) && typeof record.message === 'string') {
    const match = ZOD_V4_INVALID_TYPE_MESSAGE_RE.exec(record.message)
    if (match !== null) {
      expected = expected ?? match[1]
      received = received ?? match[2]
    }
  }
  const format = typeof record.format === 'string' && SAFE_ZOD_TYPE_RE.test(record.format) ? record.format : undefined
  return {
    count,
    issue: {
      code,
      path,
      ...(expected === undefined ? {} : { expected }),
      ...(received === undefined ? {} : { received }),
      ...(format === undefined ? {} : { format }),
    },
  }
}

function formatZodIssueSummary(issue: SafeZodIssueSummary): string {
  const parts = [issue.code, `at ${issue.path}`]
  if (issue.expected !== undefined) parts.push(`expected ${issue.expected}`)
  if (issue.received !== undefined) parts.push(`received ${issue.received}`)
  if (issue.format !== undefined) parts.push(`format ${issue.format}`)
  return parts.join(', ')
}

function safeErrorName(value: unknown): string | undefined {
  if (!(value instanceof Error)) return undefined
  if (typeof value.name === 'string' && SAFE_ERROR_NAME_RE.test(value.name)) return value.name
  const ctorName = (value as { constructor?: { name?: unknown } }).constructor?.name
  if (typeof ctorName === 'string' && SAFE_ERROR_NAME_RE.test(ctorName)) return ctorName
  return 'Error'
}

function safeErrnoCode(value: unknown): string | undefined {
  if (value instanceof Error && 'code' in value && typeof (value as { code?: unknown }).code === 'string') {
    const raw = (value as { code: string }).code
    return SAFE_ERRNO_CODE_RE.test(raw) ? raw : undefined
  }
  return undefined
}

export function safeStartupError(error: unknown): { code: string; message: string } {
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string' && SAFE_STARTUP_CODES.has(error.code)
    ? error.code
    : safeErrorCode(error)
  if (code === 'SERVER_CREDENTIALS_INVALID') {
    return { code, message: 'Local Remote server credentials are invalid.' }
  }
  if (code === 'SERVER_CREDENTIALS_LOCK_DIRECTORY') return { code, message: CREDENTIALS_LOCK_DIRECTORY_MESSAGE }
  if (code === 'SERVER_CREDENTIALS_LOCK_UNSUPPORTED') return { code, message: CREDENTIALS_LOCK_UNSUPPORTED_MESSAGE }
  if (code === 'SERVER_CREDENTIALS_BUSY') {
    return {
      code,
      message: 'Credential refresh is busy. The Host will retry. Remove a legacy refresh lock only after every instance stops.',
    }
  }
  if (code === 'IDENTITY_INVALID' || code === 'IDENTITY_LOCKED' || code === 'STORAGE_CONFLICT') {
    const rawMessage = error instanceof Error ? error.message : ''
    if (SAFE_STATIC_STARTUP_MESSAGES.has(rawMessage)
      || isSafeStorageConflictEntryMessage(rawMessage)
      || /^private key permissions must be 0600, got [0-7]{3,4}$/.test(rawMessage)) {
      return { code, message: rawMessage }
    }
    if (rawMessage.startsWith('device identity is invalid')) {
      return { code, message: 'device identity is invalid' }
    }
    if (rawMessage.startsWith('trusted peer ')) {
      return { code, message: 'trusted peer record is invalid' }
    }
    return {
      code,
      message: code === 'IDENTITY_LOCKED'
        ? 'device identity is locked by another process; stop other DSH instances and retry'
        : code === 'STORAGE_CONFLICT'
          ? 'Remote storage ownership could not be verified; nothing was moved. Inspect the legacy directory manually.'
          : 'device identity is invalid',
    }
  }
  const zodSummary = extractFirstZodIssue(error)
  if (zodSummary !== undefined) {
    const detail = zodSummary.issue === undefined
      ? 'ZodError'
      : `ZodError: ${formatZodIssueSummary(zodSummary.issue)}`
    return { code, message: `Remote plugin failed to start (${detail}).` }
  }
  return { code, message: 'Remote plugin failed to start.' }
}

export function safeStartupErrorLog(error: unknown, stage?: StartupFailureStage): SafeStartupErrorLogFields {
  const fields: SafeStartupErrorLogFields = { ...safeStartupError(error) }
  if (stage !== undefined) {
    fields.stage = stage
  }
  if (error instanceof Error) {
    fields.errorName = safeErrorName(error)
    const errno = safeErrnoCode(error)
    if (errno !== undefined) {
      fields.errno = errno
    }
    const cause = (error as { cause?: unknown }).cause
    const causeName = safeErrorName(cause)
    if (causeName !== undefined) {
      fields.causeName = causeName
    }
    const zodSummary = extractFirstZodIssue(error) ?? extractFirstZodIssue(cause)
    if (zodSummary !== undefined) {
      fields.zodIssueCount = zodSummary.count
      if (zodSummary.issue !== undefined) {
        fields.zodIssue = zodSummary.issue
      }
    }
  } else {
    fields.errorType = error === null ? 'null' : Array.isArray(error) ? 'array' : typeof error
  }
  return fields
}
