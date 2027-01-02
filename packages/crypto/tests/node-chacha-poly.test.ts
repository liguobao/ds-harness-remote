import { describe, expect, it, vi } from 'vitest'
import { chachaPoly } from '@lukeburns/clatterjs'
import {
  NoiseIkSession,
  createNoisePrologue,
  fromBase64Url,
  generateKeyPair,
  toBase64Url,
} from '../src/index.js'
import {
  NODE_CHACHA_VECTOR,
  createNodeChaChaCiphers,
  createNodeChaChaDirectCiphers,
  defaultNodeChaChaDecryptor,
  defaultNodeChaChaDirectCiphers,
  defaultNodeChaChaEncryptor,
  encodeNoiseNonce,
  type NodeCryptoLike,
} from '../src/node-chacha-poly.js'

const MAX_UINT64 = (1n << 64n) - 1n

function pureJsEncrypt(key: Uint8Array, nonce: bigint, ad: Uint8Array, plaintext: Uint8Array): Uint8Array {
  const out = new Uint8Array(plaintext.byteLength + 16)
  chachaPoly.encrypt(key, nonce, ad, plaintext, out)
  return out
}

function pureJsDecrypt(key: Uint8Array, nonce: bigint, ad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  const out = new Uint8Array(ciphertext.byteLength - 16)
  chachaPoly.decrypt(key, nonce, ad, ciphertext, out)
  return out
}

function getRealNodeCrypto(): NodeCryptoLike {
  return (globalThis as {
    process?: { getBuiltinModule?: (id: string) => unknown }
  }).process!.getBuiltinModule!('node:crypto') as NodeCryptoLike
}

function withMockedProcess<T>(mockProcess: unknown, fn: () => T): T {
  const processDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'process')
  Object.defineProperty(globalThis, 'process', {
    value: mockProcess,
    configurable: true,
    writable: true,
  })
  try {
    return fn()
  } finally {
    if (processDescriptor) {
      Object.defineProperty(globalThis, 'process', processDescriptor)
    } else {
      Reflect.deleteProperty(globalThis, 'process')
    }
  }
}

describe('Node.js OpenSSL ChaCha20-Poly1305 default helper', () => {
  it('matches NODE_CHACHA_VECTOR for nonce encoding, encryption, and decryption', () => {
    const ciphers = createNodeChaChaCiphers()
    expect(ciphers).toBeDefined()

    const key = fromBase64Url(NODE_CHACHA_VECTOR.key)
    const ad = fromBase64Url(NODE_CHACHA_VECTOR.ad)
    const plaintext = fromBase64Url(NODE_CHACHA_VECTOR.plaintext)
    const expected = fromBase64Url(NODE_CHACHA_VECTOR.expected)

    expect(toBase64Url(encodeNoiseNonce(NODE_CHACHA_VECTOR.nonceValue))).toBe(NODE_CHACHA_VECTOR.nonce)

    const encrypted = ciphers!.encrypt(key, NODE_CHACHA_VECTOR.nonceValue, ad, plaintext)
    expect(encrypted.constructor).toBe(Uint8Array)
    expect(toBase64Url(encrypted)).toBe(NODE_CHACHA_VECTOR.expected)

    const decrypted = ciphers!.decrypt(key, NODE_CHACHA_VECTOR.nonceValue, ad, expected)
    expect(decrypted.constructor).toBe(Uint8Array)
    expect(decrypted).toEqual(plaintext)
  })

  it('handles boundary nonces and rejects out-of-range nonces', () => {
    const ciphers = createNodeChaChaCiphers()!
    const key = new Uint8Array(32).fill(0x5a)
    const ad = new TextEncoder().encode('boundary-nonce-aad')
    const plaintext = new TextEncoder().encode('boundary-nonce-payload')

    for (const nonce of [0n, 1n, (1n << 53n) + 1n, MAX_UINT64]) {
      const nodeCt = ciphers.encrypt(key, nonce, ad, plaintext)
      const jsCt = pureJsEncrypt(key, nonce, ad, plaintext)
      expect(nodeCt).toEqual(jsCt)
      expect(ciphers.decrypt(key, nonce, ad, nodeCt)).toEqual(plaintext)
      expect(pureJsDecrypt(key, nonce, ad, nodeCt)).toEqual(plaintext)
    }

    expect(() => encodeNoiseNonce(-1n)).toThrow(RangeError)
    expect(() => encodeNoiseNonce(1n << 64n)).toThrow(RangeError)
    expect(() => ciphers.encrypt(key, -1n, ad, plaintext)).toThrow(RangeError)
    expect(() => ciphers.encrypt(key, 1n << 64n, ad, plaintext)).toThrow(RangeError)
    expect(() => ciphers.decrypt(key, -1n, ad, new Uint8Array(16))).toThrow(RangeError)
    expect(() => ciphers.decrypt(key, 1n << 64n, ad, new Uint8Array(16))).toThrow(RangeError)
  })

  it('supports empty and non-empty plaintexts and AAD, returning plain Uint8Array', () => {
    const ciphers = createNodeChaChaCiphers()!
    const key = new Uint8Array(32)
    for (let i = 0; i < key.length; i += 1) key[i] = i + 1

    const plaintexts = [new Uint8Array(0), new TextEncoder().encode('hello noise'), new Uint8Array(4096).fill(0xab)]
    const ads = [new Uint8Array(0), new TextEncoder().encode('handshake-hash')]

    let nonce = 0n
    for (const pt of plaintexts) {
      for (const ad of ads) {
        const encrypted = ciphers.encrypt(key, nonce, ad, pt)
        expect(Object.getPrototypeOf(encrypted)).toBe(Uint8Array.prototype)
        expect(encrypted).toEqual(pureJsEncrypt(key, nonce, ad, pt))

        const decrypted = ciphers.decrypt(key, nonce, ad, encrypted)
        expect(Object.getPrototypeOf(decrypted)).toBe(Uint8Array.prototype)
        expect(decrypted).toEqual(pt)
        nonce += 1n
      }
    }
  })

  it('respects non-zero subarray byteOffset views for key, AAD, plaintext, and ciphertext', () => {
    const ciphers = createNodeChaChaCiphers()!
    const backing = new Uint8Array(256)
    for (let i = 0; i < backing.length; i += 1) backing[i] = (i * 17 + 3) & 0xff

    const key = backing.subarray(7, 39)
    const ad = backing.subarray(45, 68)
    const plaintext = backing.subarray(80, 145)

    const encrypted = ciphers.encrypt(key, 42n, ad, plaintext)
    expect(encrypted).toEqual(pureJsEncrypt(key, 42n, ad, plaintext))

    const ctBacking = new Uint8Array(encrypted.byteLength + 23).fill(0xee)
    ctBacking.set(encrypted, 11)
    const ctView = ctBacking.subarray(11, 11 + encrypted.byteLength)

    const decrypted = ciphers.decrypt(key, 42n, ad, ctView)
    expect(decrypted).toEqual(plaintext)
  })

  it('fails closed on tampered tags, wrong keys, wrong AAD, and truncated ciphertexts', () => {
    const ciphers = createNodeChaChaCiphers()!
    const key = new Uint8Array(32).fill(0x11)
    const wrongKey = new Uint8Array(32).fill(0x22)
    const ad = new TextEncoder().encode('aad-a')
    const wrongAd = new TextEncoder().encode('aad-b')
    const plaintext = new TextEncoder().encode('secret-frame')

    const ciphertext = ciphers.encrypt(key, 7n, ad, plaintext)

    const tamperedTag = Uint8Array.from(ciphertext)
    tamperedTag[tamperedTag.byteLength - 1]! ^= 0x01
    expect(() => ciphers.decrypt(key, 7n, ad, tamperedTag)).toThrow()

    const tamperedBody = Uint8Array.from(ciphertext)
    tamperedBody[0]! ^= 0x80
    expect(() => ciphers.decrypt(key, 7n, ad, tamperedBody)).toThrow()

    expect(() => ciphers.decrypt(wrongKey, 7n, ad, ciphertext)).toThrow()
    expect(() => ciphers.decrypt(key, 7n, wrongAd, ciphertext)).toThrow()
    expect(() => ciphers.decrypt(key, 8n, ad, ciphertext)).toThrow()

    for (const shortLen of [0, 1, 15]) {
      expect(() => ciphers.decrypt(key, 7n, ad, new Uint8Array(shortLen))).toThrow(RangeError)
    }
  })

  it('rejects broken providers during self-test', () => {
    const realCrypto = (globalThis as {
      process?: { getBuiltinModule?: (id: string) => unknown }
    }).process!.getBuiltinModule!('node:crypto') as NodeCryptoLike

    // Provider that returns wrong ciphertext on encrypt
    const wrongEncryptProvider: NodeCryptoLike = {
      createCipheriv(alg, key, iv, opts) {
        const inner = realCrypto.createCipheriv(alg, key, iv, opts)
        return {
          setAAD: (buf) => inner.setAAD(buf),
          update: (data) => {
            const out = Uint8Array.from(inner.update(data))
            if (out.byteLength > 0) out[0]! ^= 0xff
            return out
          },
          final: () => inner.final(),
          getAuthTag: () => inner.getAuthTag(),
        }
      },
      createDecipheriv: (...args) => realCrypto.createDecipheriv(...args),
    }
    expect(createNodeChaChaCiphers(() => wrongEncryptProvider)).toBeUndefined()

    // Provider that returns wrong plaintext on decrypt
    const wrongDecryptProvider: NodeCryptoLike = {
      createCipheriv: (...args) => realCrypto.createCipheriv(...args),
      createDecipheriv(alg, key, iv, opts) {
        const inner = realCrypto.createDecipheriv(alg, key, iv, opts)
        return {
          setAAD: (buf) => inner.setAAD(buf),
          setAuthTag: (tag) => inner.setAuthTag(tag),
          update: (data) => {
            const out = Uint8Array.from(inner.update(data))
            if (out.byteLength > 0) out[0]! ^= 0xff
            return out
          },
          final: () => inner.final(),
        }
      },
    }
    expect(createNodeChaChaCiphers(() => wrongDecryptProvider)).toBeUndefined()

    // Provider that skips AEAD tag verification
    const skipsTagVerificationProvider: NodeCryptoLike = {
      createCipheriv: (...args) => realCrypto.createCipheriv(...args),
      createDecipheriv(alg, key, iv, opts) {
        const inner = realCrypto.createDecipheriv(alg, key, iv, opts)
        return {
          setAAD: (buf) => inner.setAAD(buf),
          setAuthTag: (tag) => inner.setAuthTag(tag),
          update: (data) => inner.update(data),
          final: () => {
            try {
              return inner.final()
            } catch {
              return new Uint8Array(0)
            }
          },
        }
      },
    }
    expect(createNodeChaChaCiphers(() => skipsTagVerificationProvider)).toBeUndefined()

    // Provider missing chacha20-poly1305 (e.g. strict FIPS OpenSSL)
    const unsupportedCipherProvider: NodeCryptoLike = {
      createCipheriv() {
        throw new Error('Unknown cipher chacha20-poly1305')
      },
      createDecipheriv() {
        throw new Error('Unknown cipher chacha20-poly1305')
      },
    }
    expect(createNodeChaChaCiphers(() => unsupportedCipherProvider)).toBeUndefined()
  })

  it('falls back to undefined when process, getBuiltinModule, or node:crypto is absent or throws', () => {
    expect(createNodeChaChaCiphers(() => undefined)).toBeUndefined()
    expect(createNodeChaChaCiphers(() => null)).toBeUndefined()
    expect(createNodeChaChaCiphers(() => ({}))).toBeUndefined()
    expect(createNodeChaChaCiphers(() => {
      throw new Error('module unavailable')
    })).toBeUndefined()

    const missingProcessResult = withMockedProcess(undefined, () => createNodeChaChaCiphers())
    const missingGetBuiltinResult = withMockedProcess({ env: {} }, () => createNodeChaChaCiphers())
    const throwingGetBuiltinResult = withMockedProcess(
      {
        getBuiltinModule() {
          throw new Error('blocked')
        },
      },
      () => createNodeChaChaCiphers(),
    )

    expect(missingProcessResult).toBeUndefined()
    expect(missingGetBuiltinResult).toBeUndefined()
    expect(throwingGetBuiltinResult).toBeUndefined()
  })

  it('routes default NoiseIkSession handshake and bidirectional transport through Node OpenSSL without calling pure-JS chachaPoly', async () => {
    vi.resetModules()
    const realCrypto = getRealNodeCrypto()
    const createCipherivSpy = vi.fn(
      (alg: 'chacha20-poly1305', key: Uint8Array, iv: Uint8Array, opts: { authTagLength: 16 }) =>
        realCrypto.createCipheriv(alg, key, iv, opts),
    )
    const createDecipherivSpy = vi.fn(
      (alg: 'chacha20-poly1305', key: Uint8Array, iv: Uint8Array, opts: { authTagLength: 16 }) =>
        realCrypto.createDecipheriv(alg, key, iv, opts),
    )
    const spiedCrypto: NodeCryptoLike = {
      createCipheriv: createCipherivSpy,
      createDecipheriv: createDecipherivSpy,
    }

    const { chachaPoly: freshChaChaPoly } = await import('@lukeburns/clatterjs')
    const { NoiseIkSession: FreshNoiseIkSession } = await import('../src/noise.js')
    const jsEncryptSpy = vi.spyOn(freshChaChaPoly, 'encrypt')
    const jsDecryptSpy = vi.spyOn(freshChaChaPoly, 'decrypt')

    try {
      const host = generateKeyPair()
      const client = generateKeyPair()
      const prologue = createNoisePrologue('conn-openssl-route', 'host-1', 'client-1')

      const { initiator, responder } = withMockedProcess(
        {
          getBuiltinModule(id: string) {
            return id === 'node:crypto' ? spiedCrypto : undefined
          },
        },
        () => ({
          initiator: new FreshNoiseIkSession({
            role: 'initiator',
            localPrivateKey: client.privateKey,
            localPublicKey: client.publicKey,
            remotePublicKey: host.publicKey,
            prologue,
          }),
          responder: new FreshNoiseIkSession({
            role: 'responder',
            localPrivateKey: host.privateKey,
            localPublicKey: host.publicKey,
            remotePublicKey: client.publicKey,
            prologue,
          }),
        }),
      )

      // Clear self-test calls so we only observe NoiseIkSession handshake and transport calls.
      createCipherivSpy.mockClear()
      createDecipherivSpy.mockClear()

      const hs1Payload = new TextEncoder().encode('openssl-hs-1')
      const hs2Payload = new TextEncoder().encode('openssl-hs-2')
      expect(responder.readHandshake(initiator.writeHandshake(hs1Payload))).toEqual(hs1Payload)
      expect(initiator.readHandshake(responder.writeHandshake(hs2Payload))).toEqual(hs2Payload)
      expect(initiator.complete).toBe(true)
      expect(responder.complete).toBe(true)

      const handshakeCipherCalls = createCipherivSpy.mock.calls.length
      const handshakeDecipherCalls = createDecipherivSpy.mock.calls.length
      expect(handshakeCipherCalls).toBeGreaterThan(0)
      expect(handshakeDecipherCalls).toBeGreaterThan(0)
      expect(jsEncryptSpy).not.toHaveBeenCalled()
      expect(jsDecryptSpy).not.toHaveBeenCalled()

      const msg1 = new TextEncoder().encode('client-to-host-openssl')
      const msg2 = new TextEncoder().encode('host-to-client-openssl')
      expect(responder.decrypt(initiator.encrypt(msg1))).toEqual(msg1)
      expect(initiator.decrypt(responder.encrypt(msg2))).toEqual(msg2)

      expect(createCipherivSpy.mock.calls.length).toBe(handshakeCipherCalls + 2)
      expect(createDecipherivSpy.mock.calls.length).toBe(handshakeDecipherCalls + 2)
      expect(jsEncryptSpy).not.toHaveBeenCalled()
      expect(jsDecryptSpy).not.toHaveBeenCalled()
    } finally {
      jsEncryptSpy.mockRestore()
      jsDecryptSpy.mockRestore()
      vi.resetModules()
    }
  })

  it('falls back to pure-JS chachaPoly in NoiseIkSession when process.getBuiltinModule is missing or throws', async () => {
    const scenarios: Array<{ label: string; mockProcess: unknown }> = [
      { label: 'missing getBuiltinModule', mockProcess: { env: {} } },
      {
        label: 'throwing getBuiltinModule',
        mockProcess: {
          getBuiltinModule() {
            throw new Error('blocked')
          },
        },
      },
    ]

    for (const scenario of scenarios) {
      vi.resetModules()
      const { chachaPoly: freshChaChaPoly } = await import('@lukeburns/clatterjs')
      const { NoiseIkSession: FreshNoiseIkSession } = await import('../src/noise.js')
      const jsEncryptSpy = vi.spyOn(freshChaChaPoly, 'encrypt')
      const jsDecryptSpy = vi.spyOn(freshChaChaPoly, 'decrypt')

      try {
        const host = generateKeyPair()
        const client = generateKeyPair()
        const prologue = createNoisePrologue(`conn-fallback-${scenario.label}`, 'host-1', 'client-1')

        const { initiator, responder } = withMockedProcess(scenario.mockProcess, () => ({
          initiator: new FreshNoiseIkSession({
            role: 'initiator',
            localPrivateKey: client.privateKey,
            localPublicKey: client.publicKey,
            remotePublicKey: host.publicKey,
            prologue,
          }),
          responder: new FreshNoiseIkSession({
            role: 'responder',
            localPrivateKey: host.privateKey,
            localPublicKey: host.publicKey,
            remotePublicKey: client.publicKey,
            prologue,
          }),
        }))

        const hs1 = new TextEncoder().encode(`fallback-hs1-${scenario.label}`)
        const hs2 = new TextEncoder().encode(`fallback-hs2-${scenario.label}`)
        expect(responder.readHandshake(initiator.writeHandshake(hs1))).toEqual(hs1)
        expect(initiator.readHandshake(responder.writeHandshake(hs2))).toEqual(hs2)
        expect(initiator.complete).toBe(true)
        expect(responder.complete).toBe(true)

        const toHost = new TextEncoder().encode(`to-host-${scenario.label}`)
        const toClient = new TextEncoder().encode(`to-client-${scenario.label}`)
        expect(responder.decrypt(initiator.encrypt(toHost))).toEqual(toHost)
        expect(initiator.decrypt(responder.encrypt(toClient))).toEqual(toClient)

        expect(jsEncryptSpy).toHaveBeenCalled()
        expect(jsDecryptSpy).toHaveBeenCalled()
      } finally {
        jsEncryptSpy.mockRestore()
        jsDecryptSpy.mockRestore()
        vi.resetModules()
      }
    }
  })

  it('fails closed in NoiseIkSession on tampered handshake, tampered transport frames, and runtime OpenSSL errors without retrying pure JS', async () => {
    const host = generateKeyPair()
    const client = generateKeyPair()
    const prologue = createNoisePrologue('conn-fail-closed', 'host-1', 'client-1')

    // 1. Tampered handshake message fails closed on default Node OpenSSL path
    {
      const initiator = new NoiseIkSession({
        role: 'initiator',
        localPrivateKey: client.privateKey,
        localPublicKey: client.publicKey,
        remotePublicKey: host.publicKey,
        prologue,
      })
      const responder = new NoiseIkSession({
        role: 'responder',
        localPrivateKey: host.privateKey,
        localPublicKey: host.publicKey,
        remotePublicKey: client.publicKey,
        prologue,
      })

      const hs1 = initiator.writeHandshake(new TextEncoder().encode('hello'))
      const tamperedHs1 = Uint8Array.from(hs1)
      tamperedHs1[tamperedHs1.byteLength - 1]! ^= 0x01
      expect(() => responder.readHandshake(tamperedHs1)).toThrow()
      expect(responder.complete).toBe(false)
    }

    // 2. Tampered transport ciphertext / tag throws without advancing receivingCounter()
    {
      const initiator = new NoiseIkSession({
        role: 'initiator',
        localPrivateKey: client.privateKey,
        localPublicKey: client.publicKey,
        remotePublicKey: host.publicKey,
        prologue,
      })
      const responder = new NoiseIkSession({
        role: 'responder',
        localPrivateKey: host.privateKey,
        localPublicKey: host.publicKey,
        remotePublicKey: client.publicKey,
        prologue,
      })
      responder.readHandshake(initiator.writeHandshake())
      initiator.readHandshake(responder.writeHandshake())

      const payload = new TextEncoder().encode('integrity-protected-frame')
      const validFrame = initiator.encrypt(payload)

      const tamperedTag = Uint8Array.from(validFrame)
      tamperedTag[tamperedTag.byteLength - 1]! ^= 0x01
      expect(() => responder.decrypt(tamperedTag)).toThrow()
      expect(responder.receivingCounter()).toBe(0n)

      const tamperedBody = Uint8Array.from(validFrame)
      tamperedBody[0]! ^= 0x80
      expect(() => responder.decrypt(tamperedBody)).toThrow()
      expect(responder.receivingCounter()).toBe(0n)

      // Original valid frame still decrypts cleanly at nonce 0 and advances counter to 1.
      expect(responder.decrypt(validFrame)).toEqual(payload)
      expect(responder.receivingCounter()).toBe(1n)
    }

    // 3. Runtime OpenSSL provider exception fails closed without falling back to pure JS or advancing receivingCounter()
    {
      vi.resetModules()
      const realCrypto = getRealNodeCrypto()
      let failNextEncrypt = false
      let failNextDecrypt = false

      const flakyCrypto: NodeCryptoLike = {
        createCipheriv(alg, key, iv, opts) {
          if (failNextEncrypt) {
            throw new Error('simulated OpenSSL encrypt failure')
          }
          return realCrypto.createCipheriv(alg, key, iv, opts)
        },
        createDecipheriv(alg, key, iv, opts) {
          if (failNextDecrypt) {
            throw new Error('simulated OpenSSL decrypt failure')
          }
          return realCrypto.createDecipheriv(alg, key, iv, opts)
        },
      }

      const { chachaPoly: freshChaChaPoly } = await import('@lukeburns/clatterjs')
      const { NoiseIkSession: FreshNoiseIkSession } = await import('../src/noise.js')
      const jsEncryptSpy = vi.spyOn(freshChaChaPoly, 'encrypt')
      const jsDecryptSpy = vi.spyOn(freshChaChaPoly, 'decrypt')

      try {
        const { initiator, responder } = withMockedProcess(
          {
            getBuiltinModule(id: string) {
              return id === 'node:crypto' ? flakyCrypto : undefined
            },
          },
          () => ({
            initiator: new FreshNoiseIkSession({
              role: 'initiator',
              localPrivateKey: client.privateKey,
              localPublicKey: client.publicKey,
              remotePublicKey: host.publicKey,
              prologue,
            }),
            responder: new FreshNoiseIkSession({
              role: 'responder',
              localPrivateKey: host.privateKey,
              localPublicKey: host.publicKey,
              remotePublicKey: client.publicKey,
              prologue,
            }),
          }),
        )

        responder.readHandshake(initiator.writeHandshake())
        initiator.readHandshake(responder.writeHandshake())

        const validFrame = initiator.encrypt(new TextEncoder().encode('before-runtime-failure'))
        expect(initiator.sendingCounter()).toBe(1n)

        failNextEncrypt = true
        expect(() => initiator.encrypt(new TextEncoder().encode('should-fail-closed'))).toThrow(
          'simulated OpenSSL encrypt failure',
        )
        failNextEncrypt = false
        expect(jsEncryptSpy).not.toHaveBeenCalled()

        failNextDecrypt = true
        expect(() => responder.decrypt(validFrame)).toThrow('simulated OpenSSL decrypt failure')
        failNextDecrypt = false
        expect(responder.receivingCounter()).toBe(0n)
        expect(jsDecryptSpy).not.toHaveBeenCalled()
      } finally {
        jsEncryptSpy.mockRestore()
        jsDecryptSpy.mockRestore()
        vi.resetModules()
      }
    }
  })

  it('provides cached default encryptor and decryptor on Node.js', () => {
    const enc1 = defaultNodeChaChaEncryptor()
    const enc2 = defaultNodeChaChaEncryptor()
    const dec1 = defaultNodeChaChaDecryptor()
    const dec2 = defaultNodeChaChaDecryptor()
    expect(enc1).toBeTypeOf('function')
    expect(dec1).toBeTypeOf('function')
    expect(enc1).toBe(enc2)
    expect(dec1).toBe(dec2)
  })

  it('interoperates bidirectionally in NoiseIkSession between Node OpenSSL default and pure-JS chachaPoly', async () => {
    vi.resetModules()
    const realCrypto = getRealNodeCrypto()
    const createCipherivSpy = vi.fn(
      (alg: 'chacha20-poly1305', key: Uint8Array, iv: Uint8Array, opts: { authTagLength: 16 }) =>
        realCrypto.createCipheriv(alg, key, iv, opts),
    )
    const createDecipherivSpy = vi.fn(
      (alg: 'chacha20-poly1305', key: Uint8Array, iv: Uint8Array, opts: { authTagLength: 16 }) =>
        realCrypto.createDecipheriv(alg, key, iv, opts),
    )
    const spiedCrypto: NodeCryptoLike = {
      createCipheriv: createCipherivSpy,
      createDecipheriv: createDecipherivSpy,
    }

    const { chachaPoly: freshChaChaPoly } = await import('@lukeburns/clatterjs')
    const { NoiseIkSession: FreshNoiseIkSession } = await import('../src/noise.js')
    const jsEncryptSpy = vi.spyOn(freshChaChaPoly, 'encrypt')
    const jsDecryptSpy = vi.spyOn(freshChaChaPoly, 'decrypt')

    try {
      const host = generateKeyPair()
      const client = generateKeyPair()
      const prologue = createNoisePrologue('conn-interop', 'host-1', 'client-1')

      const pureJsOptions = {
        encryptChaChaPoly: () => undefined,
        decryptChaChaPoly: () => undefined,
      }

      // Direction 1: Node OpenSSL initiator <-> pure-JS responder
      {
        const { initiator, responder } = withMockedProcess(
          {
            getBuiltinModule(id: string) {
              return id === 'node:crypto' ? spiedCrypto : undefined
            },
          },
          () => ({
            initiator: new FreshNoiseIkSession({
              role: 'initiator',
              localPrivateKey: client.privateKey,
              localPublicKey: client.publicKey,
              remotePublicKey: host.publicKey,
              prologue,
            }),
            responder: new FreshNoiseIkSession({
              role: 'responder',
              localPrivateKey: host.privateKey,
              localPublicKey: host.publicKey,
              remotePublicKey: client.publicKey,
              prologue,
              ...pureJsOptions,
            }),
          }),
        )

        createCipherivSpy.mockClear()
        createDecipherivSpy.mockClear()
        jsEncryptSpy.mockClear()
        jsDecryptSpy.mockClear()

        const hs1Payload = new TextEncoder().encode('client-hello')
        const hs2Payload = new TextEncoder().encode('host-hello')
        expect(responder.readHandshake(initiator.writeHandshake(hs1Payload))).toEqual(hs1Payload)
        expect(initiator.readHandshake(responder.writeHandshake(hs2Payload))).toEqual(hs2Payload)
        expect(initiator.complete).toBe(true)
        expect(responder.complete).toBe(true)

        for (const size of [0, 1, 256, 4096, 49152]) {
          const msg = new Uint8Array(size)
          for (let i = 0; i < size; i += 1) msg[i] = (i * 31 + size) & 0xff
          expect(responder.decrypt(initiator.encrypt(msg))).toEqual(msg)
          expect(initiator.decrypt(responder.encrypt(msg))).toEqual(msg)
        }

        expect(createCipherivSpy).toHaveBeenCalled()
        expect(createDecipherivSpy).toHaveBeenCalled()
        expect(jsEncryptSpy).toHaveBeenCalled()
        expect(jsDecryptSpy).toHaveBeenCalled()
      }

      // Direction 2: pure-JS initiator <-> Node OpenSSL responder
      {
        const initiator = new FreshNoiseIkSession({
          role: 'initiator',
          localPrivateKey: client.privateKey,
          localPublicKey: client.publicKey,
          remotePublicKey: host.publicKey,
          prologue,
          ...pureJsOptions,
        })
        const responder = new FreshNoiseIkSession({
          role: 'responder',
          localPrivateKey: host.privateKey,
          localPublicKey: host.publicKey,
          remotePublicKey: client.publicKey,
          prologue,
        })

        createCipherivSpy.mockClear()
        createDecipherivSpy.mockClear()
        jsEncryptSpy.mockClear()
        jsDecryptSpy.mockClear()

        const hs1Payload = new TextEncoder().encode('client-hello-2')
        const hs2Payload = new TextEncoder().encode('host-hello-2')
        expect(responder.readHandshake(initiator.writeHandshake(hs1Payload))).toEqual(hs1Payload)
        expect(initiator.readHandshake(responder.writeHandshake(hs2Payload))).toEqual(hs2Payload)

        for (const size of [0, 17, 1024, 49152]) {
          const msg = new Uint8Array(size).fill((size + 7) & 0xff)
          expect(responder.decrypt(initiator.encrypt(msg))).toEqual(msg)
          expect(initiator.decrypt(responder.encrypt(msg))).toEqual(msg)
        }

        expect(createCipherivSpy).toHaveBeenCalled()
        expect(createDecipherivSpy).toHaveBeenCalled()
        expect(jsEncryptSpy).toHaveBeenCalled()
        expect(jsDecryptSpy).toHaveBeenCalled()
      }
    } finally {
      jsEncryptSpy.mockRestore()
      jsDecryptSpy.mockRestore()
      vi.resetModules()
    }
  })

  it('keeps caller-supplied cipher hooks at higher priority than Node OpenSSL defaults', () => {
    const host = generateKeyPair()
    const client = generateKeyPair()
    const prologue = createNoisePrologue('conn-priority', 'host-1', 'client-1')

    const customEncrypt = vi.fn(pureJsEncrypt)
    const customDecrypt = vi.fn(pureJsDecrypt)

    const initiator = new NoiseIkSession({
      role: 'initiator',
      localPrivateKey: client.privateKey,
      localPublicKey: client.publicKey,
      remotePublicKey: host.publicKey,
      prologue,
      encryptChaChaPoly: customEncrypt,
      decryptChaChaPoly: customDecrypt,
    })
    const responder = new NoiseIkSession({
      role: 'responder',
      localPrivateKey: host.privateKey,
      localPublicKey: host.publicKey,
      remotePublicKey: client.publicKey,
      prologue,
    })

    responder.readHandshake(initiator.writeHandshake())
    initiator.readHandshake(responder.writeHandshake())

    const payload = new TextEncoder().encode('custom-hook-priority')
    expect(responder.decrypt(initiator.encrypt(payload))).toEqual(payload)
    expect(initiator.decrypt(responder.encrypt(payload))).toEqual(payload)
    expect(customEncrypt).toHaveBeenCalled()
    expect(customDecrypt).toHaveBeenCalled()
  })
})

describe('Node.js OpenSSL ChaCha20-Poly1305 direct-out and nonce reuse', () => {
  it('matches pure-JS chachaPoly across payload sizes and boundary nonces without cross-frame IV contamination', () => {
    const direct = createNodeChaChaDirectCiphers()
    expect(direct).toBeDefined()

    const cached1 = defaultNodeChaChaDirectCiphers()
    const cached2 = defaultNodeChaChaDirectCiphers()
    expect(cached1).toBeDefined()
    expect(cached1).toBe(cached2)

    const key = new Uint8Array(32)
    for (let i = 0; i < key.length; i += 1) key[i] = (i * 13 + 7) & 0xff
    const ad = new TextEncoder().encode('direct-out-aad')

    const payloadSizes = [0, 1, 4096, 49152, 65519]
    const boundaryNonces = [0n, 1n, (1n << 53n) + 1n, MAX_UINT64]

    for (const nonce of boundaryNonces) {
      for (const size of payloadSizes) {
        const plaintext = new Uint8Array(size)
        for (let i = 0; i < size; i += 1) {
          plaintext[i] = (i * 29 + size + Number(nonce & 0xffn)) & 0xff
        }

        // Write into a non-zero subarray slice of a larger backing buffer.
        const ctBacking = new Uint8Array(size + 16 + 19).fill(0xcc)
        const ctOut = ctBacking.subarray(7, 7 + size + 16)
        direct!.encryptInto(key, nonce, ad, plaintext, ctOut)

        const expectedCt = pureJsEncrypt(key, nonce, ad, plaintext)
        expect(ctOut).toEqual(expectedCt)
        // Guard bytes around the target slice remain untouched.
        expect(ctBacking.subarray(0, 7)).toEqual(new Uint8Array(7).fill(0xcc))
        expect(ctBacking.subarray(7 + size + 16)).toEqual(new Uint8Array(12).fill(0xcc))

        const ptBacking = new Uint8Array(size + 15).fill(0xdd)
        const ptOut = ptBacking.subarray(5, 5 + size)
        direct!.decryptInto(key, nonce, ad, ctOut, ptOut)
        expect(ptOut).toEqual(plaintext)
        expect(ptBacking.subarray(0, 5)).toEqual(new Uint8Array(5).fill(0xdd))
        expect(ptBacking.subarray(5 + size)).toEqual(new Uint8Array(10).fill(0xdd))
      }
    }

    // Encrypt a sequence of distinct frames back-to-back with the same reused IV buffer
    // and verify every frame decrypts independently in reverse order.
    const frames: Array<{ nonce: bigint; plaintext: Uint8Array; ciphertext: Uint8Array }> = []
    for (let i = 0; i < 16; i += 1) {
      const nonce = BigInt(i) * 1_000_003n
      const plaintext = new Uint8Array(64 + i * 17)
      for (let j = 0; j < plaintext.length; j += 1) plaintext[j] = (i * 41 + j) & 0xff
      const ciphertext = new Uint8Array(plaintext.byteLength + 16)
      direct!.encryptInto(key, nonce, ad, plaintext, ciphertext)
      expect(ciphertext).toEqual(pureJsEncrypt(key, nonce, ad, plaintext))
      frames.push({ nonce, plaintext, ciphertext })
    }

    for (const frame of frames.reverse()) {
      const decrypted = new Uint8Array(frame.plaintext.byteLength)
      direct!.decryptInto(key, frame.nonce, ad, frame.ciphertext, decrypted)
      expect(decrypted).toEqual(frame.plaintext)
    }
  })

  it('interoperates byte-for-byte in NoiseIkSession between default direct-out and pure-JS chachaPoly across 0 B to 65519 B frames', () => {
    const host = generateKeyPair()
    const client = generateKeyPair()
    const prologue = createNoisePrologue('conn-direct-out-sizes', 'host-1', 'client-1')

    const pureJsOptions = {
      encryptChaChaPoly: () => undefined,
      decryptChaChaPoly: () => undefined,
    }

    const initiator = new NoiseIkSession({
      role: 'initiator',
      localPrivateKey: client.privateKey,
      localPublicKey: client.publicKey,
      remotePublicKey: host.publicKey,
      prologue,
    })
    const responder = new NoiseIkSession({
      role: 'responder',
      localPrivateKey: host.privateKey,
      localPublicKey: host.publicKey,
      remotePublicKey: client.publicKey,
      prologue,
      ...pureJsOptions,
    })

    responder.readHandshake(initiator.writeHandshake())
    initiator.readHandshake(responder.writeHandshake())

    for (const size of [0, 1, 4096, 49152, 65519]) {
      const msg = new Uint8Array(size)
      for (let i = 0; i < size; i += 1) msg[i] = (i * 37 + size) & 0xff

      const fromInitiator = initiator.encrypt(msg)
      expect(fromInitiator.byteLength).toBe(size + 16)
      expect(responder.decrypt(fromInitiator)).toEqual(msg)

      const fromResponder = responder.encrypt(msg)
      expect(fromResponder.byteLength).toBe(size + 16)
      expect(initiator.decrypt(fromResponder)).toEqual(msg)
    }
  })

  it('never writes unauthenticated plaintext to out on tampered tags, invalid lengths, or bad bounds, and keeps NoiseIkSession receivingCounter unchanged', () => {
    const direct = createNodeChaChaDirectCiphers()!
    const key = new Uint8Array(32).fill(0x33)
    const ad = new TextEncoder().encode('zero-leak-aad')
    const plaintext = new TextEncoder().encode('sensitive-plaintext-must-not-leak-on-auth-failure')

    const ciphertext = new Uint8Array(plaintext.byteLength + 16)
    direct.encryptInto(key, 99n, ad, plaintext, ciphertext)

    // Tampered tag leaves sentinel-filled output buffer completely untouched.
    const tamperedTag = Uint8Array.from(ciphertext)
    tamperedTag[tamperedTag.byteLength - 1]! ^= 0x01
    const outForTamperedTag = new Uint8Array(plaintext.byteLength).fill(0xa5)
    expect(() => direct.decryptInto(key, 99n, ad, tamperedTag, outForTamperedTag)).toThrow()
    expect(outForTamperedTag).toEqual(new Uint8Array(plaintext.byteLength).fill(0xa5))

    // Tampered body leaves sentinel-filled output buffer completely untouched.
    const tamperedBody = Uint8Array.from(ciphertext)
    tamperedBody[0]! ^= 0x80
    const outForTamperedBody = new Uint8Array(plaintext.byteLength).fill(0xa5)
    expect(() => direct.decryptInto(key, 99n, ad, tamperedBody, outForTamperedBody)).toThrow()
    expect(outForTamperedBody).toEqual(new Uint8Array(plaintext.byteLength).fill(0xa5))

    // Undersized out buffer and out-of-range nonces throw RangeError without mutating out.
    const undersizedEncryptOut = new Uint8Array(plaintext.byteLength + 15).fill(0x5a)
    expect(() => direct.encryptInto(key, 0n, ad, plaintext, undersizedEncryptOut)).toThrow(RangeError)
    expect(undersizedEncryptOut).toEqual(new Uint8Array(plaintext.byteLength + 15).fill(0x5a))

    const undersizedDecryptOut = new Uint8Array(plaintext.byteLength - 1).fill(0x5a)
    expect(() => direct.decryptInto(key, 99n, ad, ciphertext, undersizedDecryptOut)).toThrow(RangeError)
    expect(undersizedDecryptOut).toEqual(new Uint8Array(plaintext.byteLength - 1).fill(0x5a))

    const outBadNonce = new Uint8Array(plaintext.byteLength + 16).fill(0x5a)
    expect(() => direct.encryptInto(key, -1n, ad, plaintext, outBadNonce)).toThrow(RangeError)
    expect(() => direct.encryptInto(key, 1n << 64n, ad, plaintext, outBadNonce)).toThrow(RangeError)
    expect(outBadNonce).toEqual(new Uint8Array(plaintext.byteLength + 16).fill(0x5a))

    // Provider returning mismatched decrypted length after final() does not write to out.
    const realCrypto = getRealNodeCrypto()
    let corruptNextLength = false
    const lengthMismatchProvider: NodeCryptoLike = {
      createCipheriv: (...args) => realCrypto.createCipheriv(...args),
      createDecipheriv(alg, k, iv, opts) {
        const inner = realCrypto.createDecipheriv(alg, k, iv, opts)
        return {
          setAAD: (buf) => inner.setAAD(buf),
          setAuthTag: (tag) => inner.setAuthTag(tag),
          update: (data) => {
            const res = inner.update(data)
            return corruptNextLength ? res.subarray(0, Math.max(0, res.byteLength - 1)) : res
          },
          final: () => inner.final(),
        }
      },
    }
    const directWithMismatch = createNodeChaChaDirectCiphers(() => lengthMismatchProvider)!
    expect(directWithMismatch).toBeDefined()
    corruptNextLength = true
    const outForLengthMismatch = new Uint8Array(plaintext.byteLength).fill(0xa5)
    expect(() => directWithMismatch.decryptInto(key, 99n, ad, ciphertext, outForLengthMismatch)).toThrow(
      /Unexpected ChaCha20-Poly1305 plaintext length/,
    )
    expect(outForLengthMismatch).toEqual(new Uint8Array(plaintext.byteLength).fill(0xa5))

    // NoiseIkSession receivingCounter() stays unchanged on tampered and truncated frames.
    const host = generateKeyPair()
    const client = generateKeyPair()
    const prologue = createNoisePrologue('conn-direct-out-counter', 'host-1', 'client-1')
    const initiator = new NoiseIkSession({
      role: 'initiator',
      localPrivateKey: client.privateKey,
      localPublicKey: client.publicKey,
      remotePublicKey: host.publicKey,
      prologue,
    })
    const responder = new NoiseIkSession({
      role: 'responder',
      localPrivateKey: host.privateKey,
      localPublicKey: host.publicKey,
      remotePublicKey: client.publicKey,
      prologue,
    })
    responder.readHandshake(initiator.writeHandshake())
    initiator.readHandshake(responder.writeHandshake())

    const validFrame = initiator.encrypt(plaintext)
    const badTagFrame = Uint8Array.from(validFrame)
    badTagFrame[badTagFrame.byteLength - 1]! ^= 0x01
    expect(() => responder.decrypt(badTagFrame)).toThrow()
    expect(responder.receivingCounter()).toBe(0n)

    expect(() => responder.decrypt(new Uint8Array(8))).toThrow()
    expect(responder.receivingCounter()).toBe(0n)

    expect(responder.decrypt(validFrame)).toEqual(plaintext)
    expect(responder.receivingCounter()).toBe(1n)
  })
})
