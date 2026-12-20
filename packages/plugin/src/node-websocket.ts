import { Agent as HttpAgent } from 'node:http'
import { Agent as HttpsAgent } from 'node:https'
import WebSocket from 'ws'

/**
 * Host control / Relay data sockets for the Plugin Host process (#353).
 *
 * Scope: `HostServerConnection` only. `dsh web` replaces the process-global
 * `WebSocket` with an implementation that attaches `Origin` from the Harness
 * page. Self-hosted Servers compare that header to `DSH_SERVER_PUBLIC_URL` and
 * reject mismatches (`origin_mismatch` → Host stays offline).
 *
 * The bundled `ws` client omits `Origin` unless `origin` is set. Browser Remote
 * clients and AdaptiveTransport / RelayTransport keep the global `WebSocket`
 * (browsers must send Origin). Plugin Client mode in `dsh web` is out of scope
 * for this fix and needs its own justification and coverage if required later.
 */
export function createNodeWebSocket(url: string): WebSocket {
  const secure = new URL(url).protocol === 'wss:'
  const proxy = secure
    ? process.env.https_proxy ?? process.env.HTTPS_PROXY
    : process.env.http_proxy ?? process.env.HTTP_PROXY
  const Agent = secure ? HttpsAgent : HttpAgent
  const agent = proxy ? new Agent({ proxyEnv: process.env }) : undefined
  return new WebSocket(url, { perMessageDeflate: false, agent })
}
