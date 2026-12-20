import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { isIPv4 } from 'node:net'
import { createSocket } from 'node:dgram'
import { asPeer, checkSignal, type ConnectOptions, type Peer } from './connect-p2p.js'
import { browserRtcFactory } from './rtc-adapter.js'
import { RtcConnectError, RtcDataChannelTransport, type RtcSignal } from './rtc-data-channel.js'
import { authenticate, pairingKey, type Negotiation } from './shared-key.js'

const group = '239.255.42.99'
const port = 45872
const deadline = 60_000

// Each datagram is an authenticated snapshot. Repeating the bounded prefix
// tolerates loss and reordering without a separate reliable control channel.
interface Snapshot {
  from: string
  to?: string
  frames: RtcSignal[]
}

function seal(secret: Buffer, message: Snapshot): Buffer {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', secret, iv)
  const body = cipher.update(JSON.stringify(message))
  return Buffer.concat([iv, body, cipher.final(), cipher.getAuthTag()])
}

function read(secret: Buffer, packet: Buffer): Snapshot | undefined {
  if (packet.length < 28 || packet.length > 60_000) return
  try {
    const cipher = createDecipheriv('aes-256-gcm', secret, packet.subarray(0, 12))
    cipher.setAuthTag(packet.subarray(-16))
    const body = cipher.update(packet.subarray(12, -16))
    cipher.final()
    const value = JSON.parse(body.toString())
    if (typeof value.from === 'string' && /^[a-f0-9]{32}$/.test(value.from) &&
        Array.isArray(value.frames) && value.frames.length <= 129) return value
  } catch {
    // Other applications and unrelated key holders share this group.
  }
}

function privateHost(candidate: string): boolean {
  const fields = candidate.trim().split(/\s+/)
  return fields[6] === 'typ' && fields[7] === 'host' && isIPv4(fields[4]) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(fields[4])
}

function checkLanSignal(session: Negotiation, frame: RtcSignal, outgoing: boolean) {
  checkSignal(session, frame, outgoing)
  if (frame.type !== 'ice' && frame.sdp.split(/\r?\n/).some(line =>
    /^a=candidate:/i.test(line) && !privateHost(line))) {
    throw new RtcConnectError('P2P_INVALID_SIGNAL', 'Unexpected embedded ICE candidate.')
  }
}

export async function connectLan(options: ConnectOptions): Promise<Peer> {
  const { signal, timeoutMs = deadline, host } = options
  if (host !== undefined) throw new TypeError('LAN mode does not accept a signaling host.')
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647) {
    throw new RangeError('Invalid P2P connection timeout.')
  }
  const { key } = await pairingKey(options.pairKey)
  const label = new TextEncoder().encode('ds-harness-remote-p2p/lan/v1')
  const secret = Buffer.from(await crypto.subtle.sign('HMAC', key, label))
  const from = randomBytes(16).toString('hex')
  return new Promise((resolve, reject) => {
    const socket = createSocket({ type: 'udp4', reuseAddr: true })
    const auth = new AbortController()
    const frames: RtcSignal[] = []
    const unsubscribe: Array<() => void> = []
    let remote: string | undefined
    let transport: RtcDataChannelTransport | undefined
    let session: Negotiation | undefined
    let received = 0
    let done = false
    let interval: ReturnType<typeof setInterval> | undefined
    let timer = timeoutMs ? setTimeout(expire, timeoutMs) : undefined

    function finish(error?: unknown, peer?: Peer) {
      if (done) return
      done = true
      clearTimeout(timer)
      clearInterval(interval)
      signal?.removeEventListener('abort', cancel)
      for (const remove of unsubscribe) remove()
      auth.abort()
      secret.fill(0)
      socket.close()
      if (peer) resolve(peer)
      else {
        void transport?.close()
        reject(error)
      }
    }
    const fail = (error: unknown) => finish(error)
    const cancel = () => fail(new RtcConnectError('RTC_ABORTED', 'P2P connection aborted.'))
    function expire() {
      fail(new RtcConnectError('P2P_TIMEOUT', 'LAN pairing timed out.'))
    }

    function announce(to = remote) {
      if (done) return
      const packet = seal(secret, { from, to, frames })
      if (packet.length > 60_000) return fail(new Error('LAN signaling snapshot too large.'))
      socket.send(packet, port, group)
    }

    function match(other: string) {
      remote = other
      announce()
      if (!timeoutMs) timer = setTimeout(expire, deadline)
      const negotiation: Negotiation = {
        role: from < other ? 'initiator' : 'responder',
        sessionId: [from, other].sort().join('.'),
      }
      session = negotiation
      const rtc = new RtcDataChannelTransport({
        role: negotiation.role,
        factory: options.factory ?? browserRtcFactory(),
        iceServers: [],
        negotiateTimeoutMs: timeoutMs || deadline,
        onSignal(frame) {
          if (done) return
          if (frame.type === 'ice' && !privateHost(frame.candidate.candidate ?? '')) return
          try { checkLanSignal(negotiation, frame, true) } catch (error) { return fail(error) }
          if (frames.length >= 129) return fail(new Error('Too many LAN signals.'))
          frames.push(frame)
        },
      })
      transport = rtc
      unsubscribe.push(rtc.onError(fail), rtc.onClose(() => fail(new Error('LAN peer closed.'))))
      void authenticate(rtc, key, negotiation, auth.signal, true, queued => {
        if (done) return
        const peer = asPeer(rtc)
        const { onMessage, onText } = options
        if (onMessage || onText) {
          const decoder = new TextDecoder()
          const deliver = (bytes: Uint8Array) => {
            onMessage?.(bytes)
            onText?.(decoder.decode(bytes))
          }
          peer.onMessage(deliver)
          for (const bytes of queued) {
            if (done) return
            deliver(bytes)
          }
        }
        finish(undefined, peer)
      }).catch(fail)
    }

    socket.on('error', fail)
    socket.on('message', packet => {
      if (done) return
      const msg = read(secret, packet)
      if (!msg || msg.from === from || (remote && remote !== msg.from)) return
      // A replayed discovery cannot reserve a peer. Require an authenticated
      // echo of this attempt's fresh nonce before allocating WebRTC resources.
      if (msg.to === undefined) {
        if (!remote) announce(msg.from)
        return
      }
      if (msg.to !== from) return
      try {
        if (!remote) match(msg.from)
        while (!done && received < msg.frames.length) {
          const frame = msg.frames[received++]
          checkLanSignal(session!, frame, false)
          if (frame.type === 'ice' && !privateHost(frame.candidate.candidate ?? '')) continue
          transport!.handleSignal(frame)
        }
      } catch (error) { fail(error) }
    })
    socket.bind(port, () => {
      if (done) return
      try {
        socket.addMembership(group)
        socket.setMulticastTTL(1)
        interval = setInterval(() => announce(), 400)
        announce()
      } catch (error) { fail(error) }
    })
    if (signal?.aborted) cancel()
    else signal?.addEventListener('abort', cancel, { once: true })
  })
}
