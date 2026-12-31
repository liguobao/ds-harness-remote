import type { PluginRouteDispatcher } from './plugin-route-bridge.js'

export interface PluginRouteConnectionLike {
  createSharedFetchHandler?(channel: '/api'): { fetch(request: Request, peer?: unknown): Promise<Response> }
  authenticatedUrl?(baseUrl: string): string
}

const READ_ONLY_BOT_ENDPOINTS = new Set([
  'state', 'hello', 'models', 'efforts', 'providers', 'local-agents',
  'folders', 'folder-list', 'schedules', 'usage', 'usage-summary',
  'memory-view', 'memory-history', 'chat', 'room-chat', 'group-rows',
  'room-progress', 'earlier', 'notices', 'avatar', 'avatar-library',
])

function isReadOnlyBotRoute(route: string, body: unknown): boolean {
  if (route !== 'api/bot' || typeof body !== 'object' || body === null) return false
  const endpoint = (body as { endpoint?: unknown }).endpoint
  return typeof endpoint === 'string' && READ_ONLY_BOT_ENDPOINTS.has(endpoint)
}

/** Resolve lazily: Connection may activate after the Remote plugin. */
export function createPluginRouteDispatcher(
  readConnection: () => PluginRouteConnectionLike | undefined,
  readPort: () => number | undefined,
  peer?: unknown,
  grind?: (body: unknown, signal: AbortSignal) => Promise<{ status: number; json: unknown }>,
): PluginRouteDispatcher {
  let cookie: string | undefined
  return async (route, body, signal) => {
    signal.throwIfAborted()
    if (route === 'grind') {
      if (!grind) return { status: 503, json: { ok: false } }
      return grind(body, signal)
    }
    const connection = readConnection()
    const handler = connection?.createSharedFetchHandler?.('/api')
    const upload = route === 'api/session/uploadFileBinary'
      ? (body as { payload: { sessionId: string; mediaType?: string; name?: string; data: string } }).payload : undefined
    const query = upload === undefined ? '' : `?${new URLSearchParams({ sessionId: upload.sessionId, ...(upload.mediaType === undefined ? {} : { mediaType: upload.mediaType }),
      ...(upload.name === undefined ? {} : { name: upload.name }) })}`
    const contentType = upload === undefined ? 'application/json' : 'application/octet-stream'
    const requestBody = upload === undefined ? JSON.stringify(body ?? {}) : Buffer.from(upload.data, 'base64')
    let response: Response
    if (handler !== undefined && route !== 'plugin/git-worktree/worktree') {
      // The authenticated Remote channel has already admitted this peer. Invoke
      // the official local Fetch carrier, including on Desktop without HTTP.
      response = await withSignal(handler.fetch(new Request(`http://127.0.0.1/${route}${query}`, {
        method: 'POST',
        headers: { 'content-type': contentType },
        body: requestBody,
        signal,
      }), peer), signal)
    } else {
      const port = readPort()
      if (connection?.authenticatedUrl === undefined || typeof port !== 'number') {
        return { status: 503, json: { ok: false, error: { code: 'gateway/unavailable', message: 'The local plugin route carrier is unavailable.' } } }
      }
      const origin = `http://127.0.0.1:${port}`
      const authenticateCookie = async (): Promise<string | undefined> => {
        const launch = await fetch(connection.authenticatedUrl!(`${origin}/`), { redirect: 'manual', signal })
        await launch.body?.cancel()
        const setCookie = typeof launch.headers.getSetCookie === 'function' ? launch.headers.getSetCookie() : []
        return setCookie.map(item => item.split(';', 1)[0]).join('; ') || undefined
      }
      const postFallback = async (): Promise<Response> => fetch(`${origin}/${route}${query}`, {
        method: 'POST',
        headers: { 'content-type': contentType, ...(cookie === undefined ? {} : { cookie }) },
        body: requestBody,
        signal,
      })
      if (cookie === undefined) {
        cookie = await authenticateCookie()
      }
      response = await postFallback()
      if (response.status === 401) {
        cookie = undefined
        if (isReadOnlyBotRoute(route, body)) {
          const refreshedCookie = await authenticateCookie()
          if (refreshedCookie !== undefined) {
            cookie = refreshedCookie
            await response.body?.cancel()
            response = await postFallback()
            if (response.status === 401) cookie = undefined
          }
        }
      }
    }
    const text = await response.text()
    let json: unknown = null
    if (text !== '') {
      try { json = JSON.parse(text) } catch { json = text }
    }
    return { status: response.status, json }
  }
}

export function withSignal<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
    void pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}
