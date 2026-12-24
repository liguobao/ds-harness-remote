import { RESERVED_REMOTE_RPC_NAMESPACES } from './remote-rpc-allowlist.js'

export const BOT_ENDPOINT = 'fetch POST /api/bot'
export const TIMELINE_EDIT_ENDPOINT = 'web POST /timeline/edit'
export const TIMELINE_RPC_CHANNEL = '/timeline'
export const TIMELINE_PACKAGE = '@deepseek-ai/dsh-timeline'
export const TIMELINE_OWNER = 'dsh-timeline'
const marketReads = new Set(['/dsh-market/api/v1/capabilities', '/dsh-market/api/v1/updates/summary'])
const forbidden = /^(?:auth|connect|login|logout|token|secret|secrets|password|keychain|credential|install|uninstall|update|upgrade|restart|rollback|restore|backup|exec|execute|upload|download|write|delete|remove|admin|control|proxy|constructor|prototype)$/i

/** The only keys accepted in package snapshots. Manual RPC grants never accept HTTP. */
export function validHttpEndpoint(key: string): boolean {
  if (key === BOT_ENDPOINT || key === TIMELINE_EDIT_ENDPOINT) return true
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
