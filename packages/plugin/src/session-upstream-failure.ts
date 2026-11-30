import { MAX_SECURE_MESSAGE_BYTES } from '@dsh-remote/protocol'

const fields = ['code', 'message', 'detail', 'details', 'data', 'reason', 'rawText', 'raw', 'errorText', 'additionalDetails', 'codexErrorInfo', 'codex_error_info'] as const
const nestedFields = [
  ...fields, 'status', 'httpStatusCode', 'retryable', 'retryAfter', 'reasons', 'promptTokens', 'provider', 'name',
] as const
const diagnostics = new WeakMap<Error, Record<string, unknown>>()

/** 诊断独立于 Error.message，仅由已授权的会话出口显式取用。 */
export function retainSessionUpstreamFailure<T extends Error>(error: T, value: unknown): T {
  const diagnostic = projectSessionUpstreamFailure(value)
  if (diagnostic !== undefined) diagnostics.set(error, diagnostic)
  return error
}

export function sessionUpstreamFailure(error: unknown): Record<string, unknown> | undefined {
  return error instanceof Error ? diagnostics.get(error) : undefined
}

export function projectSessionUpstreamFailure(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') value = { rawText: value }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const source = value as Record<string, unknown>
  const budget = { remaining: MAX_SECURE_MESSAGE_BYTES / 4 }
  const result: Record<string, unknown> = {}
  for (const key of fields) {
    if (!Object.hasOwn(source, key)) continue
    const field = source[key]
    if (key === 'code' && typeof field !== 'string' && typeof field !== 'number') continue
    const detail = diagnosticValue(field, budget, 0)
    if (detail !== undefined) result[key] = detail
  }
  return Object.keys(result).length === 0 ? undefined : result
}

function diagnosticValue(value: unknown, budget: { remaining: number }, depth: number): unknown {
  // 预留出站帧空间，使诊断过大时仍能发送轮次终态。
  if (depth > 24 || (budget.remaining -= 16) < 0) return undefined
  if (typeof value === 'string') {
    if (value.length > budget.remaining) return undefined
    const text = redactDiagnosticText(value)
    budget.remaining -= Buffer.byteLength(JSON.stringify(text))
    return budget.remaining >= 0 && text.trim() !== '' ? text : undefined
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value
  if (Array.isArray(value)) {
    const items: unknown[] = []
    for (const entry of value) {
      if (budget.remaining < 0) break
      const safe = diagnosticValue(entry, budget, depth + 1)
      if (safe !== undefined) items.push(safe)
    }
    return items.length > 0 ? items : undefined
  }
  if (typeof value !== 'object') return undefined
  const source = value as Record<string, unknown>
  const result: Record<string, unknown> = {}
  for (const key of nestedFields) {
    if (budget.remaining < 0) break
    if (!Object.hasOwn(source, key)) continue
    budget.remaining -= Buffer.byteLength(JSON.stringify(key))
    const safe = diagnosticValue(source[key], budget, depth + 1)
    if (safe !== undefined) result[key] = safe
  }
  return Object.keys(result).length > 0 ? result : undefined
}

function redactDiagnosticText(text: string): string {
  return text
    .replace(/<(system|developer|hidden)[_ -]?(prompt|instructions)?\b[^>]*>[\s\S]*?<\/\1[_ -]?(?:prompt|instructions)?\s*>/gi, '<redacted>')
    .split('\n')
    .filter(line => !/^\s*(?:at\s+\S|File "[^"\n]+", line |Traceback \(|(?:original\s+(?:request|prompt)|system[ _-]?prompt|developer[ _-]?instructions|request body)\s*[:=])/i.test(line))
    .map(line => line
      .replace(/\b(authorization|cookie|set-cookie|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|password|secret)\s*[:=]\s*(?:Bearer\s+)?(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi, '$1: <redacted>')
      .replace(/\bBearer\s+[\w.+/=-]+/gi, 'Bearer <redacted>')
      .replace(/\b(?:sk-[\w-]+|gh[pousr]_[\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, '<redacted>')
      .replace(/(https?:\/\/)(?:[^/\s@]+@)/gi, '$1<redacted>@')
      .replace(/(^|[\s("'=])(?:[A-Z]:[\\/]|\/)[^\s"'<>),;]+/gi, '$1<host-path>'))
    .join('\n')
}
