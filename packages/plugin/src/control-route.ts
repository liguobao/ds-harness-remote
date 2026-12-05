import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http'
import type { ControlResult } from './control-result.js'

/** Namespaced loopback RPC prefix shared by the Host runtime and browser UI. */
export const CONTROL_RPC_PREFIX = '/ds-harness-remote'

/**
 * Owned alternate prefix for hosts that already claim the primary prefix.
 *
 * DSH 0.2.2-rc.3 implements `connection.rpc.handle` by calling
 * `webServer.register` for the same channel, so retrying a rejected primary
 * prefix through the RPC carrier collides with the registration that just
 * failed. A distinct prefix owned by this plugin cannot collide with it.
 */
export const CONTROL_FALLBACK_RPC_PREFIX = '/ds-harness-remote-control'

/** Loopback control endpoint carrying the status event stream. */
export const STATUS_STREAM_ENDPOINT = 'status.events'
const DOWNLOAD_TICKET_PATH = /^workspace\.download\/([0-9a-f-]{36})$/u

/** Full URL path of the loopback status event stream. */
export const STATUS_STREAM_PATH = `${CONTROL_RPC_PREFIX}/${STATUS_STREAM_ENDPOINT}`

const ENDPOINT_SEGMENT_PATTERN = /^[A-Za-z0-9_$.-]+$/
const INVALID_REQUEST_RPC_ID = 'invalid-request'

interface HostConnectionHandleLike {
  requestRejection?(request: { headers: IncomingHttpHeaders }): number | undefined
  admit?(request: { headers: IncomingHttpHeaders }): { rejection?: number; peer?: unknown } | undefined
  rpc: {
    handle?(
      channel: string,
      handler: ControlRouteHandler,
      options: { authority: 'loopback' | 'trusted-host' },
    ): () => Promise<void>
  }
}

export interface HostAdmittedPeerLike {
  readonly principal?: { readonly kind?: unknown } | string
  readonly signal?: { readonly aborted?: boolean }
}

export interface HostWebServerLike {
  register(route: {
    kind: 'prefix'
    path: string
    auth?: 'required'
    handler(req: IncomingMessage, res: ServerResponse, peer?: HostAdmittedPeerLike): void | Promise<void>
  }): () => void | Promise<void>
}

export type ControlRouteHandler = (
  endpoint: string,
  payload: unknown,
  signal: AbortSignal,
) => Promise<ControlResult<unknown>>

/** Long-lived loopback response owner for the status event stream. */
export interface ControlStatusStreamLike {
  handle(response: ServerResponse): Promise<void>
  close(): void
}

export function registerControlRoute(
  connection: HostConnectionHandleLike,
  handler: ControlRouteHandler,
  webServer?: HostWebServerLike,
  statusStream?: ControlStatusStreamLike,
  serveDownload?: (ticket: string, response: ServerResponse) => Promise<void>,
): () => Promise<void> {
  if (webServer !== undefined) {
    // DSH 0.2.3+ authorizes `auth: 'required'` routes inside `webServer` and
    // hands the admitted Peer as the third handler argument; older hosts omit
    // the Peer and authorize through `connection.requestRejection` (or `admit`).
    const primary = registerWebRoute(webServer, CONTROL_RPC_PREFIX, connection, handler, statusStream, serveDownload)
    if (primary !== undefined) {
      return async () => {
        statusStream?.close()
        await primary()
      }
    }
    // Never retry the rejected prefix through `connection.rpc.handle`: on DSH
    // 0.2.2-rc.3 that helper is itself a `webServer.register()` call for the
    // channel, so both attempts are rejected on a prefix conflict. Use a
    // prefix this plugin owns instead.
    const alternate = registerWebRoute(webServer, CONTROL_FALLBACK_RPC_PREFIX, connection, handler, statusStream, serveDownload)
    if (alternate !== undefined) {
      console.warn('ds-harness-remote: Web server control route rejected; using the owned alternate prefix.')
      return async () => {
        statusStream?.close()
        await alternate()
      }
    }
    console.warn('ds-harness-remote: Web server rejected both control prefixes; trying the RPC carrier.')
  }

  // A plain RPC channel owns POST only, so the browser falls back to unary
  // status reads on hosts that do not expose the Web server route.
  const rpcHandle = connection.rpc.handle
  // Older or partially initialized carriers may expose neither the Web Server
  // route registry nor the legacy RPC helper.  Do not let that optional
  // compatibility path abort plugin activation and leave the UI stuck in
  // "control is still starting".
  if (rpcHandle === undefined) {
    console.warn('ds-harness-remote: local control unavailable (missing Web server and RPC route registries).')
    return async () => { statusStream?.close() }
  }
  // When a Web server rejected both prefixes, register on the alternate
  // channel; the primary one is known to be taken.
  const channel = webServer === undefined ? CONTROL_RPC_PREFIX : CONTROL_FALLBACK_RPC_PREFIX
  let disposeRpc: () => Promise<void>
  try {
    disposeRpc = rpcHandle(channel, handler, {
      authority: 'loopback',
    })
  } catch (error) {
    console.warn('ds-harness-remote: RPC control carrier rejected; local control unavailable.', describeError(error))
    return async () => { statusStream?.close() }
  }
  return async () => {
    statusStream?.close()
    await disposeRpc()
  }
}

function registerWebRoute(
  webServer: HostWebServerLike,
  path: string,
  connection: HostConnectionHandleLike,
  handler: ControlRouteHandler,
  statusStream?: ControlStatusStreamLike,
  serveDownload?: (ticket: string, response: ServerResponse) => Promise<void>,
): (() => void | Promise<void>) | undefined {
  try {
    return webServer.register({
      kind: 'prefix',
      path,
      auth: 'required',
      handler: (req, res, peer) => handleControlRequest(connection, handler, req, res, path, statusStream, peer, serveDownload),
    })
  } catch (error) {
    console.warn(
      `ds-harness-remote: Web server rejected control prefix ${JSON.stringify(path)}.`,
      describeError(error),
    )
    return undefined
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function handleControlRequest(
  connection: HostConnectionHandleLike,
  handler: ControlRouteHandler,
  req: IncomingMessage,
  res: ServerResponse,
  channel: string,
  statusStream?: ControlStatusStreamLike,
  admittedPeer?: HostAdmittedPeerLike,
  serveDownload?: (ticket: string, response: ServerResponse) => Promise<void>,
): Promise<void> {
  const rejection = requestRejectionStatus(connection, req, admittedPeer)
  if (rejection !== undefined) {
    res.writeHead(rejection)
    res.end(rejection === 401 ? 'unauthorized' : rejection === 503 ? 'authentication unavailable' : 'forbidden')
    return
  }

  const endpoint = endpointFromPath(channel, new URL(req.url ?? '/', 'http://dsh.internal').pathname)
  if (req.method === 'GET' && endpoint === STATUS_STREAM_ENDPOINT && statusStream !== undefined) {
    await statusStream.handle(res)
    return
  }
  const download = req.method === 'GET' ? DOWNLOAD_TICKET_PATH.exec(endpoint ?? '') : null
  if (download && serveDownload) {
    await serveDownload(download[1]!, res)
    return
  }
  if (req.method !== 'POST' || endpoint === undefined) {
    writeText(res, 404, 'not found')
    return
  }
  if (contentType(req.headers) !== 'application/json') {
    writeText(res, 415, 'content type must be application/json')
    return
  }

  let body: unknown
  try {
    body = await readJsonBody(req)
  } catch {
    writeText(res, 400, 'body is not JSON')
    return
  }

  const message = clientRequest(body)
  if (message === undefined) {
    writeJson(res, 200, errorResponse(rpcId(body), {
      code: 'gateway/bad-request',
      message: 'invalid client-request message',
      details: { issues: [] },
    }))
    return
  }
  if (message.method !== endpoint) {
    writeJson(res, 200, errorResponse(message.rpcId, {
      code: 'gateway/bad-request',
      message: `method ${JSON.stringify(message.method)} does not match endpoint ${JSON.stringify(endpoint)}`,
      details: { issues: [] },
    }))
    return
  }

  try {
    const result = await handler(endpoint, message.payload, requestSignal(req))
    writeJson(res, 200, fullResponse(message.rpcId, result))
  } catch (error) {
    writeText(res, 500, `handler failure: ${String(error)}`)
  }
}

function endpointFromPath(channel: string, pathname: string): string | undefined {
  if (!pathname.startsWith(`${channel}/`)) return undefined
  const endpoint = pathname.slice(channel.length + 1)
  if (endpoint.split('/').some(segment => segment === '' || segment === '.' || segment === '..' || !ENDPOINT_SEGMENT_PATTERN.test(segment))) {
    return undefined
  }
  return endpoint
}

function contentType(headers: IncomingHttpHeaders): string | undefined {
  const raw = headers['content-type']
  const value = Array.isArray(raw) ? raw[0] : raw
  return value?.split(';', 1)[0]?.trim().toLowerCase()
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function requestSignal(req: IncomingMessage): AbortSignal {
  const abort = new AbortController()
  req.on('close', () => {
    if (!req.complete) abort.abort()
  })
  return abort.signal
}

interface ClientRequestWire {
  type: 'client-request'
  rpcId: string
  method: string
  payload: unknown
}

function clientRequest(value: unknown): ClientRequestWire | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record.type !== 'client-request' || typeof record.rpcId !== 'string' || typeof record.method !== 'string') return undefined
  return { type: 'client-request', rpcId: record.rpcId, method: record.method, payload: record.payload }
}

function rpcId(value: unknown): string {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return INVALID_REQUEST_RPC_ID
  const record = value as Record<string, unknown>
  return typeof record.rpcId === 'string' ? record.rpcId : INVALID_REQUEST_RPC_ID
}

function errorResponse(rpcId: string, error: { code: string; message: string; details: Record<string, unknown> }): Record<string, unknown> {
  return fullResponse(rpcId, { ok: false, error })
}

function fullResponse(rpcId: string, result: unknown): Record<string, unknown> {
  return { type: 'server-response', rpcId, result }
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

function requestRejectionStatus(
  connection: HostConnectionHandleLike,
  req: IncomingMessage,
  admittedPeer?: HostAdmittedPeerLike,
): number | undefined {
  if (typeof connection.requestRejection === 'function') {
    let rejection: number | undefined
    try {
      rejection = connection.requestRejection(req)
    } catch {
      return 503
    }
    if (rejection !== undefined) return normalizeRejectionStatus(rejection)
    return admittedPeer === undefined ? undefined : peerRejectionStatus(admittedPeer)
  }
  if (admittedPeer !== undefined) {
    return peerRejectionStatus(admittedPeer)
  }
  if (typeof connection.admit === 'function') {
    let admission: { rejection?: number; peer?: unknown } | undefined
    try {
      admission = connection.admit(req)
    } catch {
      return 503
    }
    if (typeof admission !== 'object' || admission === null) return 403
    if (typeof admission.rejection === 'number') return normalizeRejectionStatus(admission.rejection)
    return peerRejectionStatus(admission.peer)
  }
  return 403
}

function peerRejectionStatus(peer: unknown): number | undefined {
  if (typeof peer !== 'object' || peer === null) return 403
  const candidate = peer as HostAdmittedPeerLike
  if (candidate.signal?.aborted === true) return 401
  const principal = candidate.principal
  if (typeof principal === 'string') return principal === 'owner' ? undefined : 403
  if (typeof principal === 'object' && principal !== null) {
    return principal.kind === 'owner' ? undefined : 403
  }
  return 403
}

function normalizeRejectionStatus(code: unknown): number {
  return typeof code === 'number' && Number.isInteger(code) && code >= 400 && code <= 599 ? code : 403
}

function writeText(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status)
  res.end(body)
}
