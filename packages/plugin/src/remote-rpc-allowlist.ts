/**
 * Host-local opt-in allowlist for additional Harness Remote unary endpoints.
 *
 * Built-in Harness namespaces keep their dedicated Host-side validation and
 * can never be extended from configuration. Additional entries are exact
 * `<namespace>/<method>` matches and only apply to unary `call()`; streams,
 * transfers and plugin-management routes remain on their fixed allowlists.
 */

export const MAX_ADDITIONAL_REMOTE_RPC_ENDPOINTS = 64
export const MAX_ADDITIONAL_REMOTE_RPC_ENDPOINT_LENGTH = 128

const ENDPOINT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * Namespaces owned by built-in Harness / Remote surfaces. Lower-cased for
 * comparison so casing variants cannot bypass the deny-by-prefix guard.
 */
export const RESERVED_REMOTE_RPC_NAMESPACES: ReadonlySet<string> = new Set([
  '$events',
  'actioncards',
  'agentbackends',
  'agentpresets',
  'agentteams',
  'claudecodemods',
  'commands',
  'cottranslation',
  'credentials',
  'desktopfiles',
  'devicehub',
  'directorypicker',
  'ds-harness-remote',
  'dsbot',
  'dsh-remote',
  'filereferences',
  'fileuploads',
  'goals',
  'hive',
  'job',
  'llm',
  'mcpmanager',
  'messagefeedback',
  'models',
  'officekit',
  'officetopdf',
  'permissionpresets',
  'plugininventory',
  'pluginmanager',
  'pluginrecommendations',
  'remoteaccess',
  'remoteimages',
  'remoteuploads',
  'schedule',
  'session',
  'sessionautoresume',
  'sessionreferenceresolver',
  'sessionstatus',
  'settings',
  'skills',
  'speech',
  'subagent',
  'subagents',
  'terminal',
  'toolresults',
  'userquestions',
  'workspace',
  'workspacefiles',
])

export function isValidAdditionalRemoteRpcEndpoint(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ADDITIONAL_REMOTE_RPC_ENDPOINT_LENGTH) {
    return false
  }
  if (!ENDPOINT_PATTERN.test(value)) return false
  const slash = value.indexOf('/')
  const namespace = value.slice(0, slash)
  const method = value.slice(slash + 1)
  if (PROTOTYPE_KEYS.has(namespace) || PROTOTYPE_KEYS.has(method)) return false
  return !RESERVED_REMOTE_RPC_NAMESPACES.has(namespace.toLowerCase())
}

/** Trim, validate, de-duplicate and bound a configured additional allowlist. */
export function normalizeRemoteRpcAllowlist(values: unknown): string[] {
  if (values === undefined || values === null) return []
  if (!Array.isArray(values)) throw new TypeError('remoteRpcAllowlist must be an array of endpoint names')
  if (values.length > MAX_ADDITIONAL_REMOTE_RPC_ENDPOINTS) {
    throw new TypeError(`remoteRpcAllowlist supports at most ${MAX_ADDITIONAL_REMOTE_RPC_ENDPOINTS} endpoints`)
  }
  const normalized: string[] = []
  const seen = new Set<string>()
  for (const raw of values) {
    if (typeof raw !== 'string') throw new TypeError('remoteRpcAllowlist entries must be strings')
    const value = raw.trim()
    if (!isValidAdditionalRemoteRpcEndpoint(value)) {
      throw new TypeError(`remoteRpcAllowlist contains an invalid or reserved endpoint: ${value}`)
    }
    if (seen.has(value)) continue
    seen.add(value)
    normalized.push(value)
  }
  return normalized
}

/** Re-validate at use time so a stale or hand-edited value cannot widen access. */
export function isAdditionalRemoteRpcEndpointAllowed(
  endpoint: string,
  allowlist: ReadonlySet<string> | undefined,
): boolean {
  return allowlist !== undefined
    && allowlist.has(endpoint)
    && isValidAdditionalRemoteRpcEndpoint(endpoint)
}
