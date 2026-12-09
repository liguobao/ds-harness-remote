import { describe, expect, it } from 'vitest'
import { chacha20poly1305 } from '@noble/ciphers/chacha'
import { assertModel, assertProperty, arb } from '../../../scripts/pbt.mjs'
import {
  NoiseIkSession,
  createNoisePrologue,
  decryptFrame,
  encryptFrame,
  fromBase64Url,
  generateKeyPair,
  toBase64Url,
} from '../src/index.js'
import { createNodeChaChaCiphers, encodeNoiseNonce } from '../src/node-chacha-poly.js'

describe('crypto property-based tests (PBT-CRYPTO-01..02)', () => {
  it('PBT-CRYPTO-01: base64url round-trips arbitrary byte slices and Node OpenSSL ChaCha20 matches @noble byte-for-byte', async () => {
    const nodeCiphers = createNodeChaChaCiphers()
    expect(nodeCiphers).toBeDefined()

    await assertProperty({
      id: 'PBT-CRYPTO-01',
      arbitrary: arb.record({
        key: arb.uint8Array({ minLength: 32, maxLength: 32 }),
        nonceLow: arb.integer(0, 1_000_000),
        nonceHigh: arb.integer(0, 1_000_000),
        ad: arb.uint8Array({ minLength: 0, maxLength: 64 }),
        plaintext: arb.uint8Array({ minLength: 0, maxLength: 2048 }),
        tamperOffset: arb.integer(0, 2063),
      }),
      runs: 80,
      predicate: ({ key, nonceLow, nonceHigh, ad, plaintext, tamperOffset }) => {
        // 1. Base64URL round-trip bijectivity
        const encoded = toBase64Url(plaintext)
        const decoded = fromBase64Url(encoded)
        expect(decoded).toEqual(plaintext)

        // 2. Differential equivalence: Node OpenSSL vs @noble ChaCha20-Poly1305
        const nonce = (BigInt(nonceHigh) << 32n) | BigInt(nonceLow)
        const iv = encodeNoiseNonce(nonce)
        const nobleCiphertext = chacha20poly1305(key, iv, ad).encrypt(plaintext)
        const nodeCiphertext = nodeCiphers!.encrypt(key, nonce, ad, plaintext)
        expect(nodeCiphertext).toEqual(nobleCiphertext)
        expect(nodeCiphers!.decrypt(key, nonce, ad, nobleCiphertext)).toEqual(plaintext)

        // 3. Single-bit tamper rejection (fail-closed)
        const tampered = Uint8Array.from(nodeCiphertext)
        tampered[tamperOffset % tampered.length]! ^= 0x01
        expect(() => nodeCiphers!.decrypt(key, nonce, ad, tampered)).toThrow()

        // 4. encryptFrame / decryptFrame round-trip
        const frame = encryptFrame(key, plaintext)
        expect(decryptFrame(key, frame)).toEqual(plaintext)
      },
    })
  })

  it('PBT-CRYPTO-02: NoiseIkSession enforces handshake binding, monotonic counters, and fail-closed replay/tamper rejection', async () => {
    const hostKp = generateKeyPair()
    const clientKp = generateKeyPair()
    const attackerKp = generateKeyPair()

    const cmdArb = arb.oneOf(
      arb.uint8Array({ minLength: 0, maxLength: 512 }).map(payload => ({
        name: `sendC2H(${payload.length}B)`,
        run: (m: { c2h: Uint8Array[]; h2c: Uint8Array[]; c2hCount: bigint; h2cCount: bigint }, s: { init: NoiseIkSession; resp: NoiseIkSession }) => {
          const ct = s.init.encrypt(payload)
          m.c2hCount += 1n
          expect(s.init.sendingCounter()).toBe(m.c2hCount)
          m.c2h.push(ct)
          const pt = s.resp.decrypt(ct)
          expect(pt).toEqual(payload)
          expect(s.resp.receivingCounter()).toBe(m.c2hCount)
        },
      })),
      arb.uint8Array({ minLength: 0, maxLength: 512 }).map(payload => ({
        name: `sendH2C(${payload.length}B)`,
        run: (m: { c2h: Uint8Array[]; h2c: Uint8Array[]; c2hCount: bigint; h2cCount: bigint }, s: { init: NoiseIkSession; resp: NoiseIkSession }) => {
          const ct = s.resp.encrypt(payload)
          m.h2cCount += 1n
          expect(s.resp.sendingCounter()).toBe(m.h2cCount)
          m.h2c.push(ct)
          const pt = s.init.decrypt(ct)
          expect(pt).toEqual(payload)
          expect(s.init.receivingCounter()).toBe(m.h2cCount)
        },
      })),
      arb.constant({
        name: 'replayOldC2H',
        run: (m: { c2h: Uint8Array[]; c2hCount: bigint }, s: { resp: NoiseIkSession }) => {
          if (m.c2h.length === 0) return
          const prevCounter = s.resp.receivingCounter()
          expect(() => s.resp.decrypt(m.c2h[0]!)).toThrow()
          expect(s.resp.receivingCounter()).toBe(prevCounter)
        },
      }),
      arb.constant({
        name: 'tamperAndVerifyNoCounterAdvance',
        run: (m: { c2h: Uint8Array[] }, s: { init: NoiseIkSession; resp: NoiseIkSession }) => {
          const ct = s.init.encrypt(new Uint8Array([1, 2, 3]))
          const tampered = Uint8Array.from(ct)
          tampered[0]! ^= 0xff
          const before = s.resp.receivingCounter()
          expect(() => s.resp.decrypt(tampered)).toThrow()
          expect(s.resp.receivingCounter()).toBe(before)
          // Deliver the authentic ciphertext next so session stays synced.
          expect(s.resp.decrypt(ct)).toEqual(new Uint8Array([1, 2, 3]))
          m.c2hCount += 1n
          m.c2h.push(ct)
        },
      }),
    )

    await assertModel({
      id: 'PBT-CRYPTO-02',
      commandsArb: arb.array(cmdArb, { minLength: 1, maxLength: 15 }),
      runs: 40,
      createModel: () => ({ c2h: [] as Uint8Array[], h2c: [] as Uint8Array[], c2hCount: 0n, h2cCount: 0n }),
      createSut: () => {
        const prologue = createNoisePrologue('conn-pbt', 'host-pbt', 'client-pbt')
        const init = new NoiseIkSession({
          role: 'initiator',
          localPrivateKey: clientKp.privateKey,
          localPublicKey: clientKp.publicKey,
          remotePublicKey: hostKp.publicKey,
          prologue,
        })
        const resp = new NoiseIkSession({
          role: 'responder',
          localPrivateKey: hostKp.privateKey,
          localPublicKey: hostKp.publicKey,
          remotePublicKey: clientKp.publicKey,
          prologue,
        })
        // Mismatched remote identity must fail closed on handshake
        const wrongResp = new NoiseIkSession({
          role: 'responder',
          localPrivateKey: hostKp.privateKey,
          localPublicKey: hostKp.publicKey,
          remotePublicKey: attackerKp.publicKey,
          prologue,
        })
        const m1 = init.writeHandshake()
        expect(() => wrongResp.readHandshake(m1)).toThrow()
        resp.readHandshake(m1)
        const m2 = resp.writeHandshake()
        init.readHandshake(m2)
        return { init, resp }
      },
      teardown: sut => {
        sut.init.destroy()
        sut.resp.destroy()
      },
    })
  })
})
