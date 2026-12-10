import { describe, expect, it } from 'vitest'
import { assertProperty, arb } from '../../../scripts/pbt.mjs'
import {
  MAX_CONTROL_FRAME_BYTES,
  SecureMessageCodec,
  acceptNegotiatedCapabilities,
  base64ToBytes,
  bytesToBase64,
  classifyControlClose,
  createControlFrame,
  createMessage,
  decodeControlFrame,
  decodeMessage,
  encodeControlFrame,
  encodeMessage,
  normalizeSdpMLineIndex,
  parseWireJson,
  selectCapabilities,
} from '../src/index.js'

describe('protocol property-based tests (PBT-PROTO-01..02)', () => {
  it('PBT-PROTO-01: parseWireJson rejects duplicate keys (including escaped keys), matches JSON.parse on valid objects, and canonical base64 round-trips', async () => {
    await assertProperty({
      id: 'PBT-PROTO-01',
      arbitrary: arb.record({
        key: arb.asciiIdentifier({ minLength: 1, maxLength: 12 }),
        val1: arb.string({ minLength: 0, maxLength: 64 }),
        val2: arb.string({ minLength: 0, maxLength: 64 }),
        rawBytes: arb.uint8Array({ minLength: 0, maxLength: 1024 }),
        mLineInput: arb.oneOf(
          arb.integer(-50, 50),
          arb.constant(null),
          arb.constant(undefined),
          arb.constant(1.5),
          arb.constant(Number.NaN),
          arb.constant('0'),
        ),
      }),
      runs: 100,
      predicate: ({ key, val1, val2, rawBytes, mLineInput }) => {
        // 1. Valid JSON round-trip matches JSON.parse exactly (including escapes/quotes/backslashes)
        const validJson = JSON.stringify({ a: val1, nested: { [key]: val2, list: [val1, val2] } })
        expect(parseWireJson(validJson)).toEqual(JSON.parse(validJson))

        // 2. Direct duplicate key must fail closed
        const dupJson = `{"${key}":${JSON.stringify(val1)},"${key}":${JSON.stringify(val2)}}`
        expect(() => parseWireJson(dupJson)).toThrow('Invalid wire JSON.')

        // 3. Unicode-escaped duplicate key must also fail closed
        const escapedFirst = `\\u${key.charCodeAt(0).toString(16).padStart(4, '0')}${key.slice(1)}`
        const escapedDupJson = `{"${key}":1,"${escapedFirst}":2}`
        expect(() => parseWireJson(escapedDupJson)).toThrow('Invalid wire JSON.')

        // 4. Canonical base64 bijectivity and non-canonical spare-bit rejection
        const b64 = bytesToBase64(rawBytes)
        expect(base64ToBytes(b64, { canonical: true })).toEqual(rawBytes)
        if (b64.endsWith('=')) {
          // Flip lowest bit of last base64 digit to create non-zero spare bit
          const pad = b64.endsWith('==') ? 2 : 1
          const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
          const idx = b64.length - pad - 1
          const flipped = alphabet[alphabet.indexOf(b64[idx]!) ^ 1]!
          const nonCanonical = b64.slice(0, idx) + flipped + b64.slice(idx + 1)
          expect(() => base64ToBytes(nonCanonical, { canonical: true })).toThrow()
        }

        // 5. Binary upload frame round-trip when non-empty
        if (rawBytes.byteLength > 0) {
          const uploadMsg = createMessage('rpc.request', {
            method: 'workspace.upload.chunk.binary',
            params: { uploadId: key, offset: 0, data: rawBytes },
          })
          const decoded = decodeMessage(encodeMessage(uploadMsg))
          expect((decoded.payload as { params: { data: Uint8Array } }).params.data).toEqual(rawBytes)
        }

        // 6. normalizeSdpMLineIndex total safety
        const norm = normalizeSdpMLineIndex(mLineInput)
        expect(norm === undefined || norm === null || (Number.isInteger(norm) && norm >= 0)).toBe(true)
      },
    })
  })

  it('PBT-PROTO-02: frame size bounds, capability subset laws, close classification, and SecureMessageCodec fragmentation', async () => {
    const capPool = [
      'transport.lan',
      'transport.p2p',
      'transport.turn',
      'transport.relay',
      'transport.webrtc.resume.v1',
      'attention.signal.v1',
    ] as const

    await assertProperty({
      id: 'PBT-PROTO-02',
      arbitrary: arb.record({
        offered: arb.array(arb.constantFrom(...capPool), { minLength: 1, maxLength: 6 }),
        supported: arb.array(arb.constantFrom(...capPool), { minLength: 1, maxLength: 6 }),
        closeCode: arb.integer(1000, 4999),
        closeReason: arb.constantFrom('', 'server shutting down', 'heartbeat timeout', 'CONNECTION_FAILED', 'CONNECTION_REPLACED'),
        msgLen: arb.oneOf(arb.integer(1, 256), arb.integer(48 * 1024 + 1, 110 * 1024)),
      }),
      runs: 80,
      predicate: ({ offered, supported, closeCode, closeReason, msgLen }) => {
        // 1. Capability negotiation subset law & anti-escalation
        const negotiated = selectCapabilities(offered, supported)
        const offeredSet = new Set(offered)
        const supportedSet = new Set(supported)
        for (const cap of negotiated) {
          expect(offeredSet.has(cap)).toBe(true)
          expect(supportedSet.has(cap)).toBe(true)
        }
        expect(acceptNegotiatedCapabilities(offered, negotiated)).toEqual(negotiated)
        expect(() => acceptNegotiatedCapabilities(offered, [...negotiated, 'unoffered.cap.v99'])).toThrow()

        // 2. Control frame size bound enforcement
        const okPing = createControlFrame('ping', { nonce: 'ok-nonce' })
        expect(decodeControlFrame(encodeControlFrame(okPing)).type).toBe('ping')
        const oversizedPing = createControlFrame('ping', { nonce: 'x'.repeat(MAX_CONTROL_FRAME_BYTES) })
        expect(() => encodeControlFrame(oversizedPing)).toThrow()

        // 3. Close classification totality (mutually consistent boolean flags & 4003 stop-preemption)
        const cls = classifyControlClose(closeCode, closeReason)
        expect(typeof cls.serverShutdown).toBe('boolean')
        expect(typeof cls.heartbeatTimeout).toBe('boolean')
        expect(typeof cls.retryable).toBe('boolean')
        expect(typeof cls.replaced).toBe('boolean')
        if (closeCode === 4003) {
          expect(cls.replaced).toBe(true)
          expect(cls.retryable).toBe(false)
        }
        if (cls.serverShutdown || cls.heartbeatTimeout) {
          expect(cls.retryable).toBe(true)
        }

        // 4. SecureMessageCodec round-trip (JSON-like payload starting with '{')
        const tx = new SecureMessageCodec()
        const rx = new SecureMessageCodec()
        const payload = new Uint8Array(msgLen)
        payload[0] = 0x7b // '{'
        for (let i = 1; i < msgLen; i += 1) payload[i] = (i * 17) & 0xff
        const frames = tx.encode(payload)
        let assembled: Uint8Array | undefined
        for (const f of frames) {
          const out = rx.decode(f)
          if (out !== undefined) assembled = out
        }
        expect(assembled).toEqual(payload)
      },
    })
  })
})
