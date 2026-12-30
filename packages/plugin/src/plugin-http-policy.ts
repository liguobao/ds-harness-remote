import { RESERVED_REMOTE_RPC_NAMESPACES } from './remote-rpc-allowlist.js'

export const BOT_ENDPOINT = 'fetch POST /api/bot'
const marketReads = new Set(['/dsh-market/api/v1/capabilities', '/dsh-market/api/v1/updates/summary'])
const forbidden = /^(?:auth|connect|login|logout|token|secret|secrets|password|keychain|credential|install|uninstall|update|upgrade|restart|rollback|restore|backup|exec|execute|upload|download|write|delete|remove|admin|control|proxy|constructor|prototype)$/i
const httpMethodPattern = /^[A-Z][A-Z0-9!#$%&'*+.^_`|~-]{0,31}$/
const staticPathPattern = /^\/(?:assets|static|node_modules)\//
const staticFilePattern = /\.(?:js|css|html|map|svg|woff2?|png|jpg|ico)$/i

export interface ParsedHttpEndpoint {
  kind: 'fetch' | 'web'
  method: string
  path: string
}

export function isBuiltInPluginPackage(name: string): boolean {
  return name.startsWith('@deepseek-ai/') || name === 'ds-harness-remote' || name === '@dsh-remote/plugin'
}

/** Control, internal, and static paths that are never third-party plugin HTTP routes. */
export function isLocalOnlyBypassPath(path: string, method = 'GET', controlPrefix = '/ds-harness-remote'): boolean {
  if (path === controlPrefix || path.startsWith(`${controlPrefix}/`)
    || path === '/__remote' || path.startsWith('/__remote/')
    || path === '/connect') {
    return true
  }
  if (method !== 'GET' && method !== 'HEAD') return false
  if (path.startsWith('/api/')) return false
  return path === '/' || staticPathPattern.test(path) || staticFilePattern.test(path)
}

/** Coarse non-reserved route scope used to stay fail-closed if the exact-route cache saturates. */
export function routeFallbackScope(key: string): string {
  const parsed = parseHttpEndpointKey(key)
  if (!parsed) return key
  const segments = parsed.path.slice(1).split('/').filter(Boolean)
  if (segments.length === 0) return `${parsed.kind} /`
  if (parsed.kind === 'fetch') {
    const ns = segments[1]
    if (!ns) return 'fetch /api'
    if (RESERVED_REMOTE_RPC_NAMESPACES.has(ns.toLowerCase())) {
      return `fetch /api/${segments.slice(1, 3).join('/')}`
    }
    return `fetch /api/${ns}`
  }
  if (segments[0] === 'plugin' && segments[1] && !RESERVED_REMOTE_RPC_NAMESPACES.has(segments[1].toLowerCase())) {
    return `web /plugin/${segments[1]}`
  }
  if (RESERVED_REMOTE_RPC_NAMESPACES.has(segments[0]!.toLowerCase())) {
    return `web /${segments.slice(0, 2).join('/')}`
  }
  return `web /${segments[0]}`
}

/** Parse any local plugin route lookup key without applying remote forwarding allowlist rules. */
export function parseHttpEndpointKey(key: string): ParsedHttpEndpoint | undefined {
  if (typeof key !== 'string' || key.length === 0) return
  const first = key.indexOf(' ')
  if (first <= 0) return
  const second = key.indexOf(' ', first + 1)
  if (second <= first + 1 || second === key.length - 1) return
  const kind = key.slice(0, first)
  const method = key.slice(first + 1, second)
  const path = key.slice(second + 1)
  if ((kind !== 'fetch' && kind !== 'web') || !httpMethodPattern.test(method)
    || !path.startsWith('/') || /\s/.test(path)) return
  if (kind === 'fetch' ? !path.startsWith('/api/') : path.startsWith('/api/')) return
  return { kind, method, path }
}

/** The only keys accepted in package snapshots. Manual RPC grants never accept HTTP. */
export function validHttpEndpoint(key: string): boolean {
  if (key === BOT_ENDPOINT) return true
  if (key.length > 256 || !/^(fetch|web) (GET|POST) (?:\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}){2,12}$/.test(key)) return false
  const [kind, method, path] = key.split(' ')
  if (kind === 'fetch' ? !path.startsWith('/api/') : path.startsWith('/api/')) return false
  if (path.startsWith('/dsh-market/')) return method === 'GET' && marketReads.has(path)
  const segments = path.slice(1).split('/')
  if (segments[0] === 'api' || segments[0] === 'plugin') segments.shift()
  const ns = segments[0].toLowerCase()
  return ns !== 'bot' && ns !== 'git-worktree' && ns !== 'api' && ns !== 'dsh-market'
    && !RESERVED_REMOTE_RPC_NAMESPACES.has(ns)
    && !segments.some(part => forbidden.test(part))
}
