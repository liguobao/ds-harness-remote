/**
 * Host-local opt-in allowlist for additional Harness Remote unary endpoints.
 *
 * Built-in Harness namespaces keep their dedicated Host-side validation and
 * can never be extended from configuration. Additional entries are exact
 * `<namespace>/<method>` matches and only apply to unary `call()`; streams,
 * transfers and plugin-management routes remain on their fixed allowlists.
 */

import { LOCAL_ONLY_NAMESPACES } from './typert-gateway-contract.js'
import { MAX_ADDITIONAL_REMOTE_RPC_ENDPOINTS, MAX_ADDITIONAL_REMOTE_RPC_ENDPOINT_LENGTH } from './remote-rpc-limits.js'

export { MAX_ADDITIONAL_REMOTE_RPC_ENDPOINTS, MAX_ADDITIONAL_REMOTE_RPC_ENDPOINT_LENGTH }

const ENDPOINT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * Namespaces owned by built-in Harness / Remote surfaces. Lower-cased for
 * comparison. This also covers Host APIs with no entry in the fixed Remote
 * allowlist (account, plugin installation, desktop control and native I/O).
 */
export const RESERVED_REMOTE_RPC_NAMESPACES: ReadonlySet<string> = new Set([
  ...Array.from(LOCAL_ONLY_NAMESPACES, name => name.toLowerCase()),
  '$events',
  'account',
  'acp',
  'actioncards',
  'agent',
  'agentbackends',
  'agentpresets',
  'agentteams',
  'appcast',
  'approval',
  'approvals',
  'browser',
  'claudecodemods',
  'codex',
  'commandfeedback',
  'commands',
  'computer',
  'computeruse',
  'configeditor',
  'connectoraccounts',
  'cordis',
  'cottranslation',
  'credentials',
  'cuaaccess',
  'deepseekaccount',
  'desktop',
  'desktopfiles',
  'devicehub',
  'directorypicker',
  'ds-harness-remote',
  'ds-remote',
  'dsbot',
  'dsh-remote',
  'dynamiccordis',
  'exechostoption',
  'filepicker',
  'filereferences',
  'files',
  'filesystem',
  'fileuploads',
  'fs',
  'gateway',
  'goals',
  'harness',
  'hive',
  'host',
  'job',
  'llm',
  'loopback',
  'mcpmanager',
  'messagefeedback',
  'models',
  'native',
  'officekit',
  'officetopdf',
  'permission',
  'permissionpresets',
  'permissions',
  'plugin',
  'plugininventory',
  'pluginmanager',
  'pluginmarket',
  'pluginrecommendations',
  'pluginregistryprobe',
  'plugins',
  'process',
  'productanalytics',
  'remote',
  'remoteaccess',
  'remotedesktop',
  'remoteimages',
  'remoteuploads',
  'schedule',
  'session',
  'sessionautoresume',
  'sessionfeedback',
  'sessionreferenceresolver',
  'sessionreferences',
  'sessionstatus',
  'settings',
  'shell',
  'skills',
  'speech',
  'subagent',
  'subagents',
  'subprocess',
  'terminal',
  'toolresults',
  'transfer',
  'userapproval',
  'userquestions',
  'web',
  'webserver',
  'workspace',
  'workspacefiles',
  'worktreeui',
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
      throw new TypeError('remoteRpcAllowlist contains an invalid or reserved endpoint.')
    }
    if (seen.has(value)) continue
    seen.add(value)
    normalized.push(value)
  }
  return normalized
}

/**
 * A hand-edited or older profile may include invalid or newly reserved names.
 * Disable the entire extension, without disabling unrelated Host settings.
 * Explicit saves still use the strict normalizer and reject invalid input.
 */
export function storedRemoteRpcAllowlist(values: unknown): string[] {
  try {
    return normalizeRemoteRpcAllowlist(values)
  } catch {
    return []
  }
}

/** Re-validate at use time so a stale or hand-edited value cannot widen access. */
export function isAdditionalRemoteRpcEndpointAllowed(
  endpoint: string,
  allowlist: Pick<ReadonlySet<string>, 'has'> | undefined,
): boolean {
  return allowlist !== undefined
    && allowlist.has(endpoint)
    && isValidAdditionalRemoteRpcEndpoint(endpoint)
}
