export const MAX_SESSION_UPSTREAM_FAILURE_BYTES = 32 * 1024

const MAX_DIAGNOSTIC_DEPTH = 24
const MAX_OBJECT_KEYS = 32
const MAX_ARRAY_ITEMS = 32
const MAX_PRIMARY_MESSAGE_BYTES = 8 * 1024
const MAX_CODEX_INFO_OBJECT_BYTES = 2048

export type SessionUpstreamFailure = Record<string, unknown>

const encoder = new TextEncoder()
const attachedDiagnostics = new WeakMap<object, SessionUpstreamFailure>()

const SENSITIVE_DIAGNOSTIC_KEYS = new Set([
  'authorization',
  'proxyauthorization',
  'apikey',
  'xapikey',
  'token',
  'accesstoken',
  'xaccesstoken',
  'refreshtoken',
  'idtoken',
  'authtoken',
  'xauthtoken',
  'sessiontoken',
  'xsessiontoken',
  'clientsecret',
  'secret',
  'secretkey',
  'xsecretkey',
  'privatekey',
  'password',
  'passwd',
  'pwd',
  'cookie',
  'setcookie',
  'xcsrftoken',
  'csrftoken',
  'headers',
  'requestheaders',
  'responseheaders',
  'credentials',
  'bearer',
  'jwt',
  'stack',
  'stacktrace',
  'backtrace',
  'frames',
  'trace',
  'cwd',
  'workingdirectory',
  'workdir',
  'path',
  'filepath',
  'filename',
  'dirname',
  'directory',
  'root',
  'rootdir',
  'homedir',
  'localpath',
  'remotepath',
  'workspacepath',
  'projectpath',
  'binary',
  'binarypath',
  'executable',
  'execpath',
  'env',
  'environment',
  'argv',
  'args',
  'command',
  'cmd',
  'pid',
  'ppid',
  'uid',
  'gid',
  'hostname',
  'prompt',
  'prompts',
  'systemprompt',
  'system',
  'instructions',
  'developer',
  'messages',
  'input',
  'inputs',
  'source',
  'sourcecode',
  'codecontent',
  'filecontent',
  'body',
  'rawbody',
  'requestbody',
  'responsebody',
  'rawrequest',
  'rawresponse',
  'response',
  'payload',
  'transcript',
  'history',
  'stdin',
  'stdout',
  'stderr',
])

const PROTOTYPE_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const SENSITIVE_DIAGNOSTIC_KEY_SUFFIX_RE = /(?:apikey|authtoken|accesstoken|refreshtoken|idtoken|sessiontoken|secretkey|privatekey|clientsecret|password|passwd|cookie)$/

const SENSITIVE_QUERY_PARAM_RE = /^(?:api[_-]?key|x[_-]?api[_-]?key|key|token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth|auth[_-]?token|x[_-]?auth[_-]?token|secret|password|passwd|pwd|sig|signature|credential|session|jwt|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature|x-goog-credential)$/i

const URL_AND_PATH_TOKEN_RE = new RegExp(
  [
    // 1. Safe HTTP(S) URLs (matched first so later path branches never mangle them)
    'https?:\\/\\/[^\\s"\'<>\\)\\]}]+',
    // 2. file:// URIs
    'file:\\/\\/[^\\s"\'<>\\)\\]}]+',
    // 3. Quoted paths (including spaces)
    '"(?:\\\\\\\\[^"\\r\\n]+|[A-Za-z]:[\\\\/][^"\\r\\n]*|~[\\\\/][^"\\r\\n]*|\\/(?:[^/\\r\\n"]+\\/)+[^"\\r\\n]*)"',
    '\'(?:\\\\\\\\[^\'\\r\\n]+|[A-Za-z]:[\\\\/][^\'\\r\\n]*|~[\\\\/][^\'\\r\\n]*|\\/(?:[^/\\r\\n\']+\\/)+[^\'\\r\\n]*)\'',
    // 4. Unquoted Windows UNC path
    '(?:^|[\\s("\'`=:\\[\\]{},;])\\\\\\\\[A-Za-z0-9._-]+\\\\[^\\s"\'<>),;\\]{}]+',
    // 5. Unquoted Windows drive path
    '(?:^|[\\s("\'`=:\\[\\]{},;])[A-Za-z]:[\\\\/][^\\s"\'<>),;\\]{}]+',
    // 6. Unquoted home-relative path
    '(?:^|[\\s("\'`=:\\[\\]{},;])~[\\\\/][^\\s"\'<>),;\\]{}]+',
    // 7. Unquoted Unix absolute path
    '(?:^|[\\s("\'`=:\\[\\]{},;])\\/(?:(?:Users|home|var|tmp|opt|etc|usr|srv|root|private|Volumes|Library|Applications|mnt|media|proc|sys|dev|run)(?:\\/[^\\s"\'<>),;\\]{}]*)?|[^\\s"\'<>),;\\]{}/]+\\/[^\\s"\'<>),;\\]{}]+)',
  ].join('|'),
  'gi',
)

const HIDDEN_PROMPT_PAIRED_RE = /<(system-reminder|system_prompt|instructions|developer|system)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi
const HIDDEN_PROMPT_UNCLOSED_RE = /<(?:system-reminder|system_prompt|instructions|developer|system)(?:\s[^>]*)?>[\s\S]*$/gi
const PEM_PAIRED_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g
const PEM_UNCLOSED_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/g

const JS_STACK_RE = /(?:^|\r?\n)[ \t]*at[ \t]+(?:async[ \t]+)?(?:[^(\r\n]+[ \t]+\([^)\r\n]+\)|(?:https?:\/\/|file:\/\/|node:|\/|[A-Za-z]:[\\/])[^\r\n]+:\d+(?::\d+)?)/gm
const PY_STACK_RE = /(?:^|\r?\n)[ \t]*File "[^"\r\n]+", line \d+(?:, in [^\r\n]+)?/gm
const RUST_STACK_RE = /(?:^|\r?\n)[ \t]*\d+:[ \t]+0x[0-9a-f]+[^\r\n]*/gim

const AUTH_HEADER_RE = /\b((?:proxy-)?authorization|x-api-key|api-key|x-auth-token|x-access-token|x-session-token|cookie|set-cookie)\s*([:=])\s*(?!(?:(?:Bearer|Basic|Token)\s+)?(?:\[redacted\]|REDACTED(?=$|[\s,;'"`<>}\]&#])))(?:(?:Bearer|Basic|Token)\s+)?(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;'"`<>}\]&#]+)/gi
const BEARER_BASIC_RE = /\b(Bearer|Basic)\s+(?!\[redacted\]|REDACTED(?=$|[\s,;'"`<>}\]&#]))[A-Za-z0-9._~+/=-]{8,}/gi
const API_KEY_PREFIX_RE = /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{12,}|hf_[A-Za-z0-9]{16,}|dsh_[A-Za-z0-9_-]{16,})\b/g
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g
const CREDENTIAL_KV_RE = /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|session[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|password|passwd|pwd|token|secret)\s*([:=])\s*(?!\[redacted\]|REDACTED(?=$|[\s,;'"`<>}\]&#]))(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;'"`<>}\]&#]+)/gi

const DELIMITER_CHARS = new Set([' ', '\t', '\r', '\n', '(', '"', "'", '`', '=', ':', '[', ']', '{', '}', ',', ';'])

const SCALAR_NUMBER_OR_STRING_KEYS = ['status', 'statusCode', 'httpStatusCode'] as const
const SCALAR_TEXT_KEYS = ['type', 'reason'] as const
const CODEX_INFO_KEYS = ['codex_error_info', 'codexErrorInfo'] as const
const RETRY_SCALAR_KEYS = ['retryAfter', 'retryAfterMs', 'retry_after', 'retry_after_ms'] as const
const CONTEXT_TEXT_KEYS = ['provider', 'model', 'param', 'requestId', 'request_id'] as const
const STRUCTURED_CHILD_KEYS = [
  'details',
  'additionalDetails',
  'additional_details',
  'data',
  'error',
  'errors',
  'cause',
  'info',
  'metadata',
] as const

interface ProjectionBudget {
  remaining: number
}

export function attachSessionUpstreamFailure<T extends object>(error: T, rawUpstreamError: unknown): T {
  const projected = projectSessionUpstreamFailure(rawUpstreamError)
  if (projected !== undefined && Object.keys(projected).length > 0) {
    attachedDiagnostics.set(error, projected)
  }
  return error
}

export function propagateSessionUpstreamFailure<T extends object>(target: T, source: unknown): T {
  const attached = readSessionUpstreamFailure(source)
  if (attached !== undefined && Object.keys(attached).length > 0) {
    attachedDiagnostics.set(target, attached)
  }
  return target
}

export function readSessionUpstreamFailure(error: unknown): SessionUpstreamFailure | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const direct = attachedDiagnostics.get(error)
  if (direct !== undefined) return direct
  if (error instanceof Error && typeof error.cause === 'object' && error.cause !== null) {
    return attachedDiagnostics.get(error.cause)
  }
  return undefined
}

export function isSensitiveDiagnosticKey(key: string): boolean {
  if (PROTOTYPE_POLLUTION_KEYS.has(key.toLowerCase())) return true
  const normalized = key.toLowerCase().replace(/[_-]/g, '')
  return SENSITIVE_DIAGNOSTIC_KEYS.has(normalized) || SENSITIVE_DIAGNOSTIC_KEY_SUFFIX_RE.test(normalized)
}

export function redactDiagnosticText(raw: string): string {
  if (raw.length === 0) return ''
  let text = raw
  // Pass 1: Hidden prompts and PEM private keys
  text = text
    .replace(HIDDEN_PROMPT_PAIRED_RE, '')
    .replace(HIDDEN_PROMPT_UNCLOSED_RE, '')
    .replace(PEM_PAIRED_RE, '[redacted]')
    .replace(PEM_UNCLOSED_RE, '[redacted]')
  // Pass 2: Stack frames
  text = text
    .replace(JS_STACK_RE, '')
    .replace(PY_STACK_RE, '')
    .replace(RUST_STACK_RE, '')
  // Pass 3: Single-pass URL & Host Path tokenizer
  text = text.replace(URL_AND_PATH_TOKEN_RE, token => {
    if (/^https?:\/\//i.test(token)) {
      return sanitizeUrlToken(token)
    }
    if (/^file:\/\//i.test(token)) {
      return '[path]'
    }
    if (token.startsWith('"') && token.endsWith('"')) {
      return '"[path]"'
    }
    if (token.startsWith("'") && token.endsWith("'")) {
      return "'[path]'"
    }
    const first = token[0]
    if (first !== undefined && DELIMITER_CHARS.has(first)) {
      return `${first}[path]`
    }
    return '[path]'
  })
  // Pass 4: Credentials, auth headers, tokens, JWTs
  text = text
    .replace(AUTH_HEADER_RE, (_match, key: string, sep: string) => (sep === ':' ? `${key}: [redacted]` : `${key}=[redacted]`))
    .replace(BEARER_BASIC_RE, '$1 [redacted]')
    .replace(API_KEY_PREFIX_RE, '[redacted]')
    .replace(JWT_RE, '[redacted]')
    .replace(CREDENTIAL_KV_RE, '$1$2[redacted]')
  // Pass 5: Collapse excessive blank lines and trim
  return text.replace(/\n{3,}/g, '\n\n').trim()
}

function sanitizeUrlToken(token: string): string {
  const match = /[.,;:]+$/.exec(token)
  const trailing = match ? match[0] : ''
  const rawUrl = trailing.length > 0 ? token.slice(0, token.length - trailing.length) : token
  try {
    const parsed = new URL(rawUrl)
    parsed.username = ''
    parsed.password = ''
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_PARAM_RE.test(key)) {
        parsed.searchParams.set(key, 'REDACTED')
      }
    }
    return `${parsed.toString()}${trailing}`
  } catch {
    const stripped = rawUrl
      .replace(/\/\/[^/@\s]+@/, '//')
      .replace(
        /([?&])(api[_-]?key|x[_-]?api[_-]?key|key|token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth|auth[_-]?token|x[_-]?auth[_-]?token|secret|password|passwd|pwd|sig|signature|credential|session|jwt|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature|x-goog-credential)=[^&#\s]*/gi,
        '$1$2=REDACTED',
      )
    return stripped === rawUrl && rawUrl.includes('@') ? `[redacted-url]${trailing}` : `${stripped}${trailing}`
  }
}

function utf8Bytes(text: string): number {
  return encoder.encode(text).byteLength
}

function jsonBytes(value: unknown): number {
  return utf8Bytes(JSON.stringify(value))
}

export function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return ''
  if (utf8Bytes(text) <= maxBytes) return text
  const suffix = maxBytes >= 4 ? '…' : ''
  const targetBytes = maxBytes - utf8Bytes(suffix)
  let low = 0
  let high = text.length
  while (low < high) {
    const mid = (low + high + 1) >> 1
    let sliceEnd = mid
    if (sliceEnd > 0) {
      const code = text.charCodeAt(sliceEnd - 1)
      if (code >= 0xd800 && code <= 0xdbff) {
        sliceEnd -= 1
      }
    }
    if (utf8Bytes(text.slice(0, sliceEnd)) <= targetBytes) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  let finalEnd = low
  if (finalEnd > 0) {
    const code = text.charCodeAt(finalEnd - 1)
    if (code >= 0xd800 && code <= 0xdbff) {
      finalEnd -= 1
    }
  }
  return `${text.slice(0, finalEnd)}${suffix}`
}

function sanitizeDiagnosticString(raw: string, maxStringBytes: number): string | undefined {
  const redacted = redactDiagnosticText(raw)
  if (redacted.length === 0) return undefined
  if (maxStringBytes <= 0) return undefined
  // Account for JSON quotes and potential escape overhead iteratively.
  let cap = Math.max(0, maxStringBytes - 2)
  let candidate = truncateUtf8(redacted, cap)
  while (candidate.length > 0 && jsonBytes(candidate) > maxStringBytes) {
    cap = Math.floor(cap * 0.85)
    if (cap <= 0) return undefined
    candidate = truncateUtf8(redacted, cap)
  }
  return candidate.length > 0 ? candidate : undefined
}

export function projectSessionUpstreamFailure(
  raw: unknown,
  maxBytes = MAX_SESSION_UPSTREAM_FAILURE_BYTES,
): SessionUpstreamFailure | undefined {
  if (raw === null || raw === undefined) return undefined
  if (raw instanceof Error) {
    const attached = readSessionUpstreamFailure(raw)
    if (attached !== undefined) return projectSessionUpstreamFailure(attached, maxBytes)
    const rawCode = (raw as { code?: unknown }).code
    const fallback: Record<string, unknown> = {
      ...(typeof rawCode === 'string' || (typeof rawCode === 'number' && Number.isFinite(rawCode))
        ? { code: rawCode }
        : {}),
      message: raw.message,
      ...(raw.cause !== undefined ? { cause: raw.cause } : {}),
    }
    return projectSessionUpstreamFailure(fallback, maxBytes)
  }
  if (typeof raw === 'string') {
    const cap = Math.min(Math.max(0, maxBytes - 16), MAX_PRIMARY_MESSAGE_BYTES)
    const message = sanitizeDiagnosticString(raw, cap)
    return message !== undefined ? { message } : undefined
  }
  if (!isPlainRecord(raw)) return undefined
  const budget: ProjectionBudget = { remaining: Math.max(0, maxBytes - 2) }
  const seen = new Set<object>()
  const projected = projectRecord(raw, 0, budget, seen)
  if (projected === undefined || Object.keys(projected).length === 0) return undefined
  return projected
}

export function sanitizeCodexTurnError(error: unknown): SessionUpstreamFailure | undefined {
  if (error === undefined || error === null) return undefined
  const projected = projectSessionUpstreamFailure(error)
  if (projected === undefined || Object.keys(projected).length === 0) {
    return { message: 'CodeX turn failed.', code: 'codex-turn-failed' }
  }
  return projected
}

function projectRecord(
  source: Record<string, unknown>,
  depth: number,
  budget: ProjectionBudget,
  seen: Set<object>,
): SessionUpstreamFailure | undefined {
  if (depth >= MAX_DIAGNOSTIC_DEPTH || seen.has(source) || budget.remaining <= 2) return undefined
  seen.add(source)
  try {
    const result: SessionUpstreamFailure = {}
    let keyCount = 0
    const processed = new Set<string>()

    const tryAdd = (key: string, producer: (availableValueBytes: number) => unknown): void => {
      if (processed.has(key) || keyCount >= MAX_OBJECT_KEYS) return
      processed.add(key)
      if (PROTOTYPE_POLLUTION_KEYS.has(key.toLowerCase())) return
      if (!Object.prototype.hasOwnProperty.call(source, key)) return
      if (isSensitiveDiagnosticKey(key)) return
      const overhead = utf8Bytes(JSON.stringify(key)) + (keyCount > 0 ? 2 : 1)
      if (budget.remaining <= overhead) return
      const available = budget.remaining - overhead
      const value = producer(available)
      if (value === undefined) return
      const valueBytes = jsonBytes(value)
      if (valueBytes > available) return
      Object.defineProperty(result, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      })
      budget.remaining -= overhead + valueBytes
      keyCount += 1
    }

    // Phase 1: Priority scalar & classification fields (never starved by large nested objects)
    tryAdd('code', available => projectScalarCode(source.code, available))
    for (const key of SCALAR_NUMBER_OR_STRING_KEYS) {
      tryAdd(key, available => projectNumberOrString(source[key], available))
    }
    for (const key of SCALAR_TEXT_KEYS) {
      tryAdd(key, available => projectStringOnly(source[key], available))
    }
    for (const key of CODEX_INFO_KEYS) {
      tryAdd(key, available => projectCodexErrorInfo(source[key], depth, Math.min(available, MAX_CODEX_INFO_OBJECT_BYTES), seen))
    }
    tryAdd('retryable', () => typeof source.retryable === 'boolean' ? source.retryable : undefined)
    for (const key of RETRY_SCALAR_KEYS) {
      tryAdd(key, available => projectNumberOrString(source[key], available))
    }
    for (const key of CONTEXT_TEXT_KEYS) {
      tryAdd(key, available => projectStringOnly(source[key], available))
    }
    tryAdd('message', available => projectStringOnly(source.message, Math.min(available, MAX_PRIMARY_MESSAGE_BYTES)))

    // Phase 2: Structured child fields & remaining safe keys with leftover budget
    if (depth + 1 < MAX_DIAGNOSTIC_DEPTH) {
      for (const key of STRUCTURED_CHILD_KEYS) {
        tryAdd(key, available => {
          const childBudget: ProjectionBudget = { remaining: available }
          return projectChildValue(source[key], depth + 1, childBudget, seen)
        })
      }
      for (const key of Object.keys(source)) {
        if (keyCount >= MAX_OBJECT_KEYS) break
        tryAdd(key, available => {
          const childBudget: ProjectionBudget = { remaining: available }
          return projectChildValue(source[key], depth + 1, childBudget, seen)
        })
      }
    }

    return keyCount > 0 ? result : undefined
  } finally {
    seen.delete(source)
  }
}

function projectScalarCode(value: unknown, availableBytes: number): unknown {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') return sanitizeDiagnosticString(value, Math.min(availableBytes, 256))
  return undefined
}

function projectNumberOrString(value: unknown, availableBytes: number): unknown {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') return sanitizeDiagnosticString(value, Math.min(availableBytes, 1024))
  return undefined
}

function projectStringOnly(value: unknown, availableBytes: number): string | undefined {
  if (typeof value !== 'string') return undefined
  return sanitizeDiagnosticString(value, availableBytes)
}

function projectCodexErrorInfo(
  value: unknown,
  depth: number,
  maxBytes: number,
  seen: Set<object>,
): unknown {
  if (typeof value === 'string') return sanitizeDiagnosticString(value, maxBytes)
  if (isPlainRecord(value) && depth + 1 < MAX_DIAGNOSTIC_DEPTH) {
    const subBudget: ProjectionBudget = { remaining: Math.max(0, maxBytes - 2) }
    return projectRecord(value, depth + 1, subBudget, seen)
  }
  return undefined
}

function projectChildValue(
  value: unknown,
  depth: number,
  budget: ProjectionBudget,
  seen: Set<object>,
): unknown {
  if (value === null || value === undefined || budget.remaining <= 0) return undefined
  if (typeof value === 'boolean') return budget.remaining >= 5 ? value : undefined
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined
    return jsonBytes(value) <= budget.remaining ? value : undefined
  }
  if (typeof value === 'string') {
    return sanitizeDiagnosticString(value, Math.min(budget.remaining, MAX_PRIMARY_MESSAGE_BYTES))
  }
  if (value instanceof Error) {
    const attached = readSessionUpstreamFailure(value)
    if (attached !== undefined) {
      return projectChildValue(attached, depth, budget, seen)
    }
    const rawCode = (value as { code?: unknown }).code
    const fallback: Record<string, unknown> = {
      ...(typeof rawCode === 'string' || (typeof rawCode === 'number' && Number.isFinite(rawCode))
        ? { code: rawCode }
        : {}),
      message: value.message,
      ...(value.cause !== undefined ? { cause: value.cause } : {}),
    }
    return projectChildValue(fallback, depth, budget, seen)
  }
  if (Array.isArray(value)) {
    if (depth >= MAX_DIAGNOSTIC_DEPTH || seen.has(value) || budget.remaining < 2) return undefined
    seen.add(value)
    try {
      const items: unknown[] = []
      let remaining = budget.remaining - 2
      for (let i = 0; i < value.length && items.length < MAX_ARRAY_ITEMS; i += 1) {
        const commaCost = items.length > 0 ? 1 : 0
        if (remaining <= commaCost) break
        const itemBudget: ProjectionBudget = { remaining: remaining - commaCost }
        const projected = projectChildValue(value[i], depth + 1, itemBudget, seen)
        if (projected === undefined) continue
        const bytes = jsonBytes(projected)
        if (bytes + commaCost > remaining) break
        items.push(projected)
        remaining -= bytes + commaCost
      }
      return items.length > 0 ? items : undefined
    } finally {
      seen.delete(value)
    }
  }
  if (isPlainRecord(value)) {
    const subBudget: ProjectionBudget = { remaining: Math.max(0, budget.remaining - 2) }
    return projectRecord(value, depth, subBudget, seen)
  }
  return undefined
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
