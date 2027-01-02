import type { WorkspaceGitTurnOutcome } from '@ds-harness-remote/protocol'
import { RpcError } from './rpc-router.js'

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

export function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

export function typertArgsEnvelope(payload: Record<string, unknown>): Record<string, unknown> {
  return isRecord(payload.args) ? payload.args : payload
}

export function parseStrictArgsEnvelope(payload: unknown, message: string): Record<string, unknown> {
  if (!isPlainRecord(payload) || Reflect.ownKeys(payload).length !== 1 || !Object.hasOwn(payload, 'args') || !isPlainRecord(payload.args)) {
    throw new RpcError('INVALID_MESSAGE', message)
  }
  return { ...payload.args }
}

export function parseStrictRequestEnvelope(payload: unknown, message: string): Record<string, unknown> {
  const args = parseStrictArgsEnvelope(payload, message)
  if (Reflect.ownKeys(args).length !== 1 || !Object.hasOwn(args, 'request') || !isPlainRecord(args.request)) {
    throw new RpcError('INVALID_MESSAGE', message)
  }
  return { ...args.request }
}

export function journalSessionId(payload: unknown): string | undefined {
  if (!isPlainRecord(payload) || Reflect.ownKeys(payload).length !== 1 || !Object.hasOwn(payload, 'args') || !isPlainRecord(payload.args)) {
    return undefined
  }
  const args = payload.args
  if (Reflect.ownKeys(args).length !== 1 || !Object.hasOwn(args, 'request') || !isPlainRecord(args.request)) {
    return undefined
  }
  const address = args.request.address
  return isRecord(address) && address.kind === 'session' && typeof address.sessionId === 'string'
    ? address.sessionId : undefined
}

export function isCompactSnapshot(value: unknown): boolean {
  return value !== null && typeof value === 'object' && (value as { type?: unknown }).type === 'snapshot'
}

// RC.4 grants application and system-input access for a session or longer.
// Delegate this delivery to other owner clients without exposing the grant here.
export function requiresLocalCuaConsent(frame: Record<string, unknown>): boolean {
  if (frame.event !== 'user-questions/request' || !isRecord(frame.request)) return false
  const questions = frame.request.questions
  return Array.isArray(questions) && questions.some(question => isRecord(question)
    && (question.id === 'cua-app-access' || question.id === 'cua-system-input'))
}

export function extractHarnessTurnId(data: Record<string, unknown> | undefined): string | undefined {
  if (data === undefined) return undefined
  if (typeof data.nativeTurnId === 'string' && data.nativeTurnId.length > 0) return data.nativeTurnId
  if (typeof data.turn === 'string' && data.turn.length > 0) return data.turn
  if (typeof data.turn === 'number' && Number.isFinite(data.turn)) return String(data.turn)
  return undefined
}

export function mapHarnessTurnEndOutcome(reason: unknown): WorkspaceGitTurnOutcome {
  const kind = typeof reason === 'string'
    ? reason
    : isRecord(reason) && typeof reason.kind === 'string'
      ? reason.kind
      : 'completed'
  if (kind === 'error' || kind === 'failed') return 'failed'
  if (kind === 'interrupted' || kind === 'cancelled' || kind === 'canceled' || kind === 'aborted' || kind === 'stopped') {
    return 'stopped'
  }
  return 'completed'
}

/** Whether this Host reads the 0.2.2 attachment-reference request shape. */
export function isDshV022OrNewer(version: string | undefined): boolean {
  const match = /^(?:dsh-)?v?(\d+)\.(\d+)\.(\d+)(?:-|$)/u.exec(version?.trim() ?? '')
  if (match === null) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  return major > 0 || (major === 0 && (minor > 2 || (minor === 2 && patch >= 2)))
}

export function isDshV02OrNewer(version: string | undefined): boolean {
  const match = /^(?:dsh-)?v?(\d+)\.(\d+)\.(\d+)(?:-|$)/u.exec(version?.trim() ?? '')
  if (match === null) return false
  return Number(match[1]) === 0 && Number(match[2]) >= 2
}

export function requiresWorkspaceChangePath(version: string | undefined): boolean {
  const match = /^(?:dsh-)?v?(\d+)\.(\d+)\.(\d+)(?:-|$)/u.exec(version?.trim() ?? '')
  if (match === null) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  return major > 0 || (major === 0 && (minor > 1 || (minor === 1 && patch >= 7)))
}
