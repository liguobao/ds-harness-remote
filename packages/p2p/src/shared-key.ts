import type { RtcDataChannelTransport, RtcRole } from './rtc-data-channel.js'

function encode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

/** Generate a fresh 256-bit secret to share with one peer over a trusted channel. */
export function generateSharedKey(): string {
  return encode(crypto.getRandomValues(new Uint8Array(32)))
}

export async function pairingKey(secret: string | Uint8Array): Promise<{ key: CryptoKey; roomId: string }> {
  const invalid = new Error('Expected a 32-byte shared key from generateSharedKey().')
  let bytes: Uint8Array<ArrayBuffer>
  if (typeof secret === 'string') {
    if (!/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(secret)) throw invalid
    bytes = Uint8Array.from(atob(secret.replaceAll('-', '+').replaceAll('_', '/') + '='), c => c.charCodeAt(0))
  } else {
    if (!(secret instanceof Uint8Array) || secret.byteLength !== 32) throw invalid
    bytes = new Uint8Array(secret)
  }

  const key = await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
  bytes.fill(0)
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
): Promise<void> {
  const nonce = crypto.getRandomValues(new Uint8Array(32))
  const local = encode(nonce)
  return new Promise((resolve, reject) => {
    let stopped = false
    let received = 0
    let expected: Uint8Array<ArrayBuffer>
    const fail = () => {
      stop()
      reject(new Error('P2P peer authentication failed.'))
    }
    const stop = () => {
      stopped = true
      unsubscribe()
      signal.removeEventListener('abort', fail)
    }

    // The remote nonce can arrive while local connect() is collecting path stats.
    // Serialize at most two frames behind the open event and Web Crypto operations.
    let pending: Promise<void>
    const unsubscribe = transport.onMessage(bytes => {
      const step = ++received
      if (step > 2 || bytes.byteLength !== 32) return fail()
      const frame = new Uint8Array(bytes)
      pending = pending.then(async () => {
        if (stopped) return
        if (step === 1) {
          const { role, sessionId, offer, answer } = session
          if (!offer || !answer) return fail()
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
        } else {
          if (!await crypto.subtle.verify('HMAC', key, frame, expected)) return fail()
          stop()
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
