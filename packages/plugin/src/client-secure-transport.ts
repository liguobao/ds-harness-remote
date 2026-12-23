import { paceRelayFragments, SerialSend } from '@ds-harness-remote/webrtc'
import { NoiseIkSession, createNoisePrologue } from '@ds-harness-remote/crypto'
import { decodeMessage, MAX_SECURE_MESSAGE_BYTES, SecureMessageCodec } from '@ds-harness-remote/protocol'
import type { RemoteTransport, SecureHandshakeTransport } from '@ds-harness-remote/webrtc'
import type { HostIdentity, TrustedPeer } from './identity-store.js'

/** Client-side Noise IK wrapper used by the local Harness remote-mode runtime. */
export class ClientSecureTransport implements RemoteTransport {
  private noise?: NoiseIkSession
  private unsubscribeInner?: () => void
  private readonly incoming = new SecureMessageCodec()
  private readonly outgoing = new SecureMessageCodec()
  private closed = false
  private lifetime?: AbortController
  private readonly sends = new SerialSend(() => 2 * this.outgoing.maxMessageBytes)
  private closeError?: Error
  private admissionObserver?: (method: string) => void

  constructor(
    private readonly inner: SecureHandshakeTransport,
    private readonly identity: HostIdentity,
    private readonly host: TrustedPeer,
  ) {}

  async connect(): Promise<void> {
    const lifetime = new AbortController()
    this.lifetime = lifetime
    this.closed = false
    this.closeError = undefined
    this.incoming.reset()
    this.outgoing.reset()
    await this.inner.connect()
    lifetime.signal.throwIfAborted()
    const info = this.inner.connectionInfo()
    if (info.localDeviceId !== this.identity.deviceId || info.remoteDeviceId !== this.host.deviceId) {
      await this.inner.close()
      throw Object.assign(new Error('The relay connection is bound to an unexpected device.'), { code: 'PEER_IDENTITY_MISMATCH' })
    }
    const noise = new NoiseIkSession({
      role: 'initiator',
      localPrivateKey: this.identity.privateKey,
      localPublicKey: this.identity.publicKey,
      remotePublicKey: this.host.publicKey,
      prologue: createNoisePrologue(info.connectionId, this.host.deviceId, this.identity.deviceId),
    })
    this.noise = noise
    try {
      await waitForResponder(this.inner, noise, lifetime.signal)
      this.inner.markSecureReady?.()
    } catch (error) {
      noise.destroy()
      if (this.lifetime === lifetime) {
        this.noise = undefined
        await this.inner.close()
      }
      throw error
    }
  }

  /** Observe admission RPC names only while one dial is connecting; payloads never leave this method. */
  setAdmissionObserver(observer: ((method: string) => void) | undefined): void {
    this.admissionObserver = observer
  }

  enableLargeSecureMessages(direction: 'incoming' | 'outgoing'): void {
    this[direction].enableLargeMessages()
  }

  async send(data: Uint8Array): Promise<void> {
    if (data.byteLength > this.outgoing.maxMessageBytes) throw new Error('Secure message exceeds the reassembly limit.')
    const noise = this.requireNoise()
    const admissionObserver = this.admissionObserver
    if (admissionObserver !== undefined) {
      try {
        const message = decodeMessage(data)
        if (message.type === 'rpc.request') {
          const method = (message.payload as { method?: unknown }).method
          if (method === 'connection.admission.approval') admissionObserver(method)
        }
      } catch { /* observation must never alter ciphertext delivery */ }
    }
    try {
      await this.sends.run(data.byteLength, async () => {
        if (this.closed || this.noise !== noise) throw new Error('Secure transport replaced')
        const frames = this.outgoing.encode(data)
        const paced = data.byteLength > MAX_SECURE_MESSAGE_BYTES
          ? paceRelayFragments(frames, () => this.inner.getStats().mode === 'Relay')
          : frames
        for await (const plaintext of paced) {
          if (this.closed || this.noise !== noise) throw new Error('Secure transport replaced')
          await this.inner.send(noise.encrypt(plaintext))
        }
      })
    } catch (error) {
      await this.close().catch(() => undefined)
      throw error
    }
  }

  onMessage(handler: (data: Uint8Array) => void): () => void {
    this.unsubscribeInner?.()
    this.unsubscribeInner = this.inner.onMessage(data => {
      const noise = this.noise
      if (noise === undefined || !noise.complete || this.closed) return
      try {
        const message = this.incoming.decode(noise.decrypt(data))
        if (message !== undefined) handler(message)
      } catch {
        this.closeError = Object.assign(new Error('The authenticated Remote channel rejected a frame.'), { code: 'SECURE_CHANNEL_FAILED' })
        void this.close()
      }
    })
    return () => {
      this.unsubscribeInner?.()
      this.unsubscribeInner = undefined
    }
  }

  onClose(handler: (error?: Error) => void): () => void {
    return this.inner.onClose?.(error => handler(this.closeError ?? error)) ?? (() => undefined)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.lifetime?.abort()
    this.lifetime = undefined
    this.unsubscribeInner?.()
    this.unsubscribeInner = undefined
    this.incoming.reset()
    this.outgoing.reset()
    this.noise?.destroy()
    this.noise = undefined
    await this.inner.close()
  }

  getStats() { return this.inner.getStats() }

  private requireNoise(): NoiseIkSession {
    if (this.noise === undefined || !this.noise.complete || this.closed) {
      throw new Error('The authenticated Noise channel is not connected.')
    }
    return this.noise
  }
}

async function waitForResponder(inner: SecureHandshakeTransport, noise: NoiseIkSession, signal: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let settled = false
    let unsubscribe = () => {}
    let unsubscribeClose = () => {}
    const timer = setTimeout(() => finish(new Error('Noise IK handshake timed out.')), 10_000)
    const onAbort = () => finish(new Error('Noise IK handshake was aborted.'))
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      unsubscribe()
      unsubscribeClose()
      signal.removeEventListener('abort', onAbort)
      if (error === undefined) resolve()
      else reject(error)
    }
    unsubscribe = inner.onHandshake((step, data) => {
      if (settled) return
      try {
        if (step !== 2) throw new Error('Noise IK responder sent an out-of-order handshake message.')
        noise.readHandshake(data)
        if (!noise.complete) throw new Error('Noise IK handshake did not complete.')
        finish()
      } catch (error) {
        finish(Object.assign(error instanceof Error ? error : new Error('Noise IK handshake failed.'), { code: 'SECURE_CHANNEL_FAILED' }))
      }
    })
    unsubscribeClose = inner.onClose?.(error => finish(error ?? new Error('Control channel closed during Noise IK handshake.'))) ?? (() => {})
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) { onAbort(); return }
    void inner.sendHandshake(1, noise.writeHandshake()).catch(error => {
      finish(error instanceof Error ? error : new Error('Noise IK handshake failed.'))
    })
  })
}
