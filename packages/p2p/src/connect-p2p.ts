import { browserRtcFactory, type RtcIceServer, type RtcPeerConnectionFactory } from './rtc-adapter.js'
import { RtcConnectError, RtcDataChannelTransport, type RtcSignal } from './rtc-data-channel.js'
import { authenticate, pairingKey, type Negotiation } from './shared-key.js'

export interface ConnectOptions {
  /** Override the public signaling server at wss://share.r2049.cn/ws/v1/p2p. */
  host?: string
  /** A fresh generateKey() value or 32 random bytes, shared out of band. */
  key: string | Uint8Array
  /** Register before either side can send application data. */
  onText?: (text: string) => void
  /** Raw bytes, including UTF-8 bytes sent by send(string). */
  onMessage?: (data: Uint8Array) => void
  /** Cancels pairing, including the wait for the other device. */
  signal?: AbortSignal
  /** Overall pairing deadline in milliseconds, including WebRTC negotiation. */
  timeoutMs?: number
  factory?: RtcPeerConnectionFactory
}

export type Peer = Pick<RtcDataChannelTransport,
  'onMessage' | 'close' | 'onClose' | 'onError' | 'getStats' | 'connectionDetails'> & {
  send(data: string | Uint8Array): Promise<void>
  onText(handler: (text: string) => void): () => void
}

export function asPeer(transport: RtcDataChannelTransport): Peer {
  const decoder = new TextDecoder()
  return {
    send: data => transport.send(typeof data === 'string' ? new TextEncoder().encode(data) : data),
    onText: handler => transport.onMessage(bytes => handler(decoder.decode(bytes))),
    onMessage: handler => transport.onMessage(handler),
    onClose: handler => transport.onClose(handler),
    onError: handler => transport.onError(handler),
    close: () => transport.close(),
    getStats: () => transport.getStats(),
    connectionDetails: () => transport.connectionDetails(),
  }
}

function signalingUrl(host = 'wss://share.r2049.cn/ws/v1/p2p'): string {
  const invalid = new TypeError('Expected a secure signaling host, e.g. wss://signal.example.com.')
  let url: URL
  try { url = new URL(host) } catch { throw invalid }
  if (url.username || url.password || url.search || url.hash ||
      (url.pathname !== '/' && url.pathname !== '/ws/v1/p2p')) throw invalid
  if (url.protocol === 'https:') url.protocol = 'wss:'
  if (url.protocol === 'http:') url.protocol = 'ws:'
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
  if (url.protocol !== 'wss:' && !(local && url.protocol === 'ws:')) throw invalid
  return url.origin + '/ws/v1/p2p'
}

function invalidSignal(): RtcConnectError {
  return new RtcConnectError('P2P_INVALID_SIGNAL', 'Unexpected P2P signaling message.')
}

function stunServers(input: unknown): RtcIceServer[] {
  if (!Array.isArray(input) || input.length > 16) throw invalidSignal()
  return input.map(server => {
    const urls = Array.isArray(server?.urls) ? server.urls : [server?.urls]
    if (!urls.length || urls.length > 16 || !urls.every((url: unknown) =>
      typeof url === 'string' && /^stuns?:(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::\d{1,5})?$/i.test(url))) throw invalidSignal()
    return { urls }
  })
}

// Record the exact descriptions at each end for the authenticated transcript.
// ICE can arrive before SDP. A second offer/answer or a relay is never expected.
function checkSignal(session: Negotiation, frame: RtcSignal, outgoing: boolean): void {
  if (frame.type === 'ice') {
    const candidate = frame.candidate?.candidate
    if (typeof candidate !== 'string' || candidate.length > 1024 || /\btyp\s+relay\b/i.test(candidate)) throw invalidSignal()
    return
  }
  const offer = (session.role === 'initiator') === outgoing
  if (frame.type !== (offer ? 'offer' : 'answer') || session[frame.type] || (!offer && !session.offer) ||
      typeof frame.sdp !== 'string' || !frame.sdp.startsWith('v=0\r\n') || frame.sdp.length > 32768 ||
      /\btyp\s+relay\b/i.test(frame.sdp)) throw invalidSignal()
  session[frame.type] = frame.sdp
}

/** Match two key holders and authenticate their direct WebRTC channel before use. */
export async function connect(options: ConnectOptions): Promise<Peer> {
  const { host, signal, timeoutMs = 60_000, factory, onMessage, onText } = options
  const url = signalingUrl(host)
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new RangeError('Invalid P2P connection timeout.')
  }
  const aborted = () => new RtcConnectError('RTC_ABORTED', 'P2P connection aborted.')
  if (signal?.aborted) throw aborted()
  const { key, roomId } = await pairingKey(options.key)
  if (signal?.aborted) throw aborted()

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    const auth = new AbortController()
    const unsubscribe: Array<() => void> = []
    let peer: RtcDataChannelTransport | undefined
    let session: Negotiation | undefined
    let waiting = false
    let ready: Peer | undefined
    let settled = false
    let iceCount = 0
    const timer = setTimeout(() => fail(new RtcConnectError('P2P_TIMEOUT', 'P2P connection timed out.')), timeoutMs)
    const abort = () => fail(aborted())
    signal?.addEventListener('abort', abort, { once: true })

    function cleanup() {
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      ws.onopen = ws.onclose = ws.onerror = ws.onmessage = null
      for (const remove of unsubscribe) remove()
      session = undefined
    }

    function fail(error: Error) {
      if (settled) return
      cleanup()
      auth.abort()
      ws.close()
      void peer?.close()
      reject(error)
    }

    function send(frame: object) {
      if (settled) return
      try {
        if (ws.readyState !== WebSocket.OPEN) throw invalidSignal()
        ws.send(JSON.stringify(frame))
      } catch {
        fail(new RtcConnectError('P2P_SIGNAL_FAILED', 'Could not send P2P signal.'))
      }
    }

    function onSignal(frame: RtcSignal) {
      if (!session || settled || (ready && ws.readyState !== WebSocket.OPEN)) return
      try {
        checkSignal(session, frame, true)
        send(frame)
      } catch { fail(invalidSignal()) }
    }

    function match(message: Record<string, unknown>) {
      const { role, sessionId } = message
      if (peer || (role !== 'initiator' && role !== 'responder') || typeof sessionId !== 'string' ||
          !sessionId || sessionId.length > 128) throw invalidSignal()
      session = { role, sessionId }
      const transport = new RtcDataChannelTransport({
        role,
        factory: factory ?? browserRtcFactory(),
        iceServers: stunServers(message.iceServers),
        negotiateTimeoutMs: timeoutMs,
        onSignal,
      })
      peer = transport
      unsubscribe.push(
        transport.onClose(() => fail(new RtcConnectError('RTC_CLOSED', 'Peer closed during pairing.'))),
        transport.onError(fail),
      )
      void authenticate(transport, key, session, auth.signal).then(() => {
        if (settled) return
        ready = asPeer(transport)
        if (onMessage) ready.onMessage(onMessage)
        if (onText) ready.onText(onText)
        send({ type: 'ready' })
      }).catch(fail)
    }

    ws.onopen = () => send({ type: 'join', roomId })
    ws.onmessage = event => {
      try {
        if (typeof event.data !== 'string' || event.data.length > 65536) throw invalidSignal()
        const frame = JSON.parse(event.data)
        if (frame.type === 'waiting' && !waiting && !peer) {
          waiting = true
        } else if (frame.type === 'matched') {
          match(frame)
        } else {
          if (!peer || !session || (frame.type === 'ice' && ++iceCount > 128)) throw invalidSignal()
          checkSignal(session, frame, false)
          peer.handleSignal(frame)
        }
      } catch { fail(invalidSignal()) }
    }
    ws.onerror = () => fail(new RtcConnectError('P2P_SIGNAL_FAILED', 'P2P signaling failed.'))
    ws.onclose = ({ code }) => {
      if (!ready || !peer || code !== 1000) {
        fail(new RtcConnectError('P2P_SIGNAL_CLOSED', 'P2P signaling ended before pairing completed (' + code + ').'))
        return
      }
      cleanup()
      resolve(ready)
    }
  })
}
