import { RTC_CHUNK_MAX_MESSAGE_BYTES } from './rtc-chunking.js'
import type { RtcDataChannelTransport, RtcRole } from './rtc-data-channel.js'

function encode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

// Reject obvious patterns, not an estimate of entropy. Apply the same checks
// to both input forms, including repeated Base64URL text before its final digit.
function predictable(bytes: Uint8Array): boolean {
  if (new Set(bytes).size < 16) return true
  const raw = String.fromCharCode(...bytes)
  const encoded = encode(bytes).slice(0, -1)
  for (const value of [raw, encoded]) {
    for (let period = 1; period <= value.length / 2; period++) {
      if (value.startsWith(value.slice(period))) return true
    }
    // Also catch partial padding and arithmetic runs, including byte wraparound.
    let run = 1
    let previous = -1
    for (let i = 1; i < value.length; i++) {
      const delta = (value.charCodeAt(i) - value.charCodeAt(i - 1)) & 255
      run = delta === previous ? run + 1 : 2
      if (run >= 12) return true
      previous = delta
    }
  }
  return false
}

/** Generate a fresh 256-bit secret to share with one peer over a trusted channel. */
export function generatePairKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  try {
    if (predictable(bytes)) throw new Error('Random source produced a weak shared key.')
    return encode(bytes)
  } finally {
    bytes.fill(0)
  }
}

export async function pairingKey(secret: string | Uint8Array): Promise<{ key: CryptoKey; roomId: string }> {
  const invalid = new Error('Expected pairKey to be 32 bytes, either as a Uint8Array or an unpadded Base64URL string.')
  let bytes: Uint8Array<ArrayBuffer>
  if (typeof secret === 'string') {
    if (!/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(secret)) throw invalid
    bytes = Uint8Array.from(atob(secret.replaceAll('-', '+').replaceAll('_', '/') + '='), c => c.charCodeAt(0))
  } else {
    if (!(secret instanceof Uint8Array) || secret.byteLength !== 32) throw invalid
    bytes = new Uint8Array(secret)
  }

  let key: CryptoKey
  try {
    if (predictable(bytes)) throw new Error('Weak pairKey. Use generatePairKey() or 32 cryptographically random bytes.')
    key = await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
  } finally {
    bytes.fill(0)
  }
  // This domain is part of the existing gateway protocol, independent of the npm name.
  const label = new TextEncoder().encode('rtc-channel-core/room/v1')
  const roomId = encode(new Uint8Array(await crypto.subtle.sign('HMAC', key, label)))
  return { key, roomId }
}

export interface Negotiation {
  role: RtcRole
  sessionId: string
  offer?: string
  answer?: string
}

// The first two ordered messages in each direction are a nonce and a proof.
// Bind the proof to the actual SDP (including DTLS fingerprints), not just
// to values chosen by the signaling server. Never pass these frames to the app.
export function authenticate(
  transport: Pick<RtcDataChannelTransport, 'connect' | 'send' | 'onMessage'>,
  key: CryptoKey,
  session: Negotiation,
  signal: AbortSignal,
  confirmReady = false,
  onLanReady?: (queued: readonly Uint8Array[]) => void,
): Promise<void> {
  const nonce = crypto.getRandomValues(new Uint8Array(32))
  const local = encode(nonce)
  return new Promise((resolve, reject) => {
    let stopped = false
    let received = 0
    const queued: Uint8Array[] = []
    let queuedBytes = 0
    let remoteNonce: Uint8Array
    let expected: Uint8Array<ArrayBuffer>
    const fail = () => {
      queued.length = 0
      stop()
      reject(new Error('P2P peer authentication failed.'))
    }
    const stop = () => {
      stopped = true
      unsubscribe()
      signal.removeEventListener('abort', fail)
    }

    // The remote nonce can arrive while local connect() is collecting path stats.
    // Serialize handshake frames behind the open event and Web Crypto operations.
    let pending: Promise<void>
    const unsubscribe = transport.onMessage(bytes => {
      if (stopped) return
      // Ordered SCTP can dispatch more messages in the same turn as the
      // ready echo, before the asynchronous proof verification has settled.
      if (confirmReady && received === 3) {
        if (queued.length >= 64 || queuedBytes + bytes.byteLength > RTC_CHUNK_MAX_MESSAGE_BYTES) return fail()
        queuedBytes += bytes.byteLength
        queued.push(new Uint8Array(bytes))
        return
      }
      const step = ++received
      if (bytes.byteLength !== 32 || (step === 3 && (!confirmReady || encode(bytes) !== local))) return fail()
      const frame = new Uint8Array(bytes)
      pending = pending.then(async () => {
        if (stopped) return
        if (step === 1) {
          const { role, sessionId, offer, answer } = session
          if (!offer || !answer) return fail()
          remoteNonce = frame
          const remote = encode(frame)
          if (local === remote) return fail()
          const initiator = role === 'initiator'
          const nonces = initiator ? [local, remote] : [remote, local]
          const proof = (sender: RtcRole) => new TextEncoder().encode(JSON.stringify([
            'ds-harness-remote-p2p/auth/v1', sender, sessionId, ...nonces, offer, answer,
          ]))
          expected = proof(initiator ? 'responder' : 'initiator')
          const tag = await crypto.subtle.sign('HMAC', key, proof(role))
          if (!stopped) await transport.send(new Uint8Array(tag))
        } else if (step === 2) {
          if (!await crypto.subtle.verify('HMAC', key, frame, expected)) return fail()
          // LAN has no server ready barrier. Echo the peer nonce over the
          // ordered channel only after validating its proof.
          if (confirmReady && !stopped) return transport.send(remoteNonce)
        }
        if (step > 1 && !stopped) {
          stop()
          // Install the application listener and drain in this microtask,
          // outside the transport's live Set iteration for the ready echo.
          if (confirmReady) onLanReady?.(queued)
          resolve()
        }
      }).catch(fail)
    })
    signal.addEventListener('abort', fail, { once: true })
    pending = transport.connect().then(() => {
      if (!stopped) return transport.send(nonce)
    }).catch(error => {
      stop()
      reject(error)
    })
  })
}
