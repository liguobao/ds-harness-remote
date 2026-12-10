export interface NodeAeadCipher {
  setAAD(buffer: Uint8Array): unknown
  update(data: Uint8Array): Uint8Array
  final(): Uint8Array
  getAuthTag(): Uint8Array
}

export interface NodeAeadDecipher {
  setAAD(buffer: Uint8Array): unknown
  setAuthTag(tag: Uint8Array): unknown
  update(data: Uint8Array): Uint8Array
  final(): Uint8Array
}

export interface NodeHashLike {
  update(data: Uint8Array): NodeHashLike
  digest(): Uint8Array
}

export interface NodeCryptoLike {
  createCipheriv(
    algorithm: 'chacha20-poly1305',
    key: Uint8Array,
    iv: Uint8Array,
    options: { authTagLength: 16 },
  ): NodeAeadCipher
  createDecipheriv(
    algorithm: 'chacha20-poly1305',
    key: Uint8Array,
    iv: Uint8Array,
    options: { authTagLength: 16 },
  ): NodeAeadDecipher
  createHash?(algorithm: 'sha256'): NodeHashLike
  createHmac?(algorithm: 'sha256', key: Uint8Array): NodeHashLike
}

export type NodeChaChaEncryptor = (
  key: Uint8Array,
  nonce: bigint,
  ad: Uint8Array,
  plaintext: Uint8Array,
) => Uint8Array

export type NodeChaChaDecryptor = (
  key: Uint8Array,
  nonce: bigint,
  ad: Uint8Array,
  ciphertext: Uint8Array,
) => Uint8Array

export type NodeChaChaEncryptInto = (
  key: Uint8Array,
  nonce: bigint,
  ad: Uint8Array,
  plaintext: Uint8Array,
  out: Uint8Array,
) => void

export type NodeChaChaDecryptInto = (
  key: Uint8Array,
  nonce: bigint,
  ad: Uint8Array,
  ciphertext: Uint8Array,
  out: Uint8Array,
) => void

export interface NodeChaChaCiphers {
  encrypt: NodeChaChaEncryptor
  decrypt: NodeChaChaDecryptor
  encryptInto: NodeChaChaEncryptInto
  decryptInto: NodeChaChaDecryptInto
  encryptRawIv(key: Uint8Array, iv: Uint8Array, ad: Uint8Array, plaintext: Uint8Array): Uint8Array
  decryptRawIv(key: Uint8Array, iv: Uint8Array, ad: Uint8Array, ciphertext: Uint8Array): Uint8Array
  sha256?: (data: Uint8Array) => Uint8Array
  hmacSha256?: (key: Uint8Array, data: Uint8Array) => Uint8Array
  hmacSha256Many?: (key: Uint8Array, parts: readonly Uint8Array[]) => Uint8Array
}

const CHACHA_POLY_TAG_BYTES = 16
const CHACHA_POLY_OPTIONS = { authTagLength: 16 } as const
const MAX_NOISE_NONCE = 0xffff_ffff_ffff_ffffn
const SCRATCH_IV = new Uint8Array(12)
const SCRATCH_IV_VIEW = new DataView(SCRATCH_IV.buffer)

/**
 * Cross-provider test vector matching NATIVE_CHACHA_VECTOR (unpadded base64url),
 * exercising a >2^53 Noise nonce: (1n << 53n) + 1n.
 */
export const NODE_CHACHA_VECTOR = {
  key: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  nonce: 'AAAAAAEAAAAAACAA',
  nonceValue: (1n << 53n) + 1n,
  ad: 'RFNIIG5hdGl2ZSBDaGFDaGFQb2x5IHNlbGYtdGVzdA',
  plaintext: 'TmF0aXZlIHByb3ZpZGVyIGJ5dGUgY29tcGF0aWJpbGl0eQ',
  expected: 'VhiMtTUfroGQG-Xjv1dXbT0r9RNYHK2HC1P9_4bNGrV7C9P_qCcrRRc-6l8wAQCKF3M',
} as const

// Pre-decoded bytes matching NODE_CHACHA_VECTOR so this module stays a zero-import leaf
// without any circular dependency on ./index.js.
const SELF_TEST_KEY = new Uint8Array(32)
const SELF_TEST_AD = new Uint8Array([
  68, 83, 72, 32, 110, 97, 116, 105, 118, 101, 32, 67, 104, 97, 67, 104,
  97, 80, 111, 108, 121, 32, 115, 101, 108, 102, 45, 116, 101, 115, 116,
])
const SELF_TEST_PLAINTEXT = new Uint8Array([
  78, 97, 116, 105, 118, 101, 32, 112, 114, 111, 118, 105, 100, 101, 114, 32,
  98, 121, 116, 101, 32, 99, 111, 109, 112, 97, 116, 105, 98, 105, 108, 105,
  116, 121,
])
const SELF_TEST_EXPECTED = new Uint8Array([
  86, 24, 140, 181, 53, 31, 174, 129, 144, 27, 229, 227, 191, 87, 87, 109,
  61, 43, 245, 19, 88, 28, 173, 135, 11, 83, 253, 255, 134, 205, 26, 181,
  123, 11, 211, 255, 168, 39, 43, 69, 23, 62, 234, 95, 48, 1, 0, 138, 23, 115,
])

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false
  let diff = 0
  for (let i = 0; i < left.byteLength; i += 1) {
    diff |= left[i]! ^ right[i]!
  }
  return diff === 0
}

export function encodeNoiseNonce(nonce: bigint): Uint8Array {
  if (nonce < 0n || nonce > MAX_NOISE_NONCE) {
    throw new RangeError(`Noise nonce out of uint64 range: ${nonce}`)
  }
  const iv = new Uint8Array(12)
  new DataView(iv.buffer).setBigUint64(4, nonce, true)
  return iv
}

function isNodeCryptoLike(value: unknown): value is NodeCryptoLike {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as { createCipheriv?: unknown; createDecipheriv?: unknown }
  return typeof candidate.createCipheriv === 'function'
    && typeof candidate.createDecipheriv === 'function'
}

function loadDefaultNodeCrypto(): unknown {
  const proc = (globalThis as {
    process?: { getBuiltinModule?: (id: string) => unknown }
  }).process
  if (typeof proc !== 'object' || proc === null) return undefined
  if (typeof proc.getBuiltinModule !== 'function') return undefined
  return proc.getBuiltinModule('node:crypto')
}

function writeNoiseNonce(nonce: bigint, iv: Uint8Array, view: DataView): Uint8Array {
  if (nonce < 0n || nonce > MAX_NOISE_NONCE) {
    throw new RangeError(`Noise nonce out of uint64 range: ${nonce}`)
  }
  iv[0] = 0
  iv[1] = 0
  iv[2] = 0
  iv[3] = 0
  view.setBigUint64(4, nonce, true)
  return iv
}

function encryptRawIvWithNodeCrypto(
  nodeCrypto: NodeCryptoLike,
  key: Uint8Array,
  iv: Uint8Array,
  ad: Uint8Array,
  plaintext: Uint8Array,
): Uint8Array {
  const cipher = nodeCrypto.createCipheriv('chacha20-poly1305', key, iv, CHACHA_POLY_OPTIONS)
  if (ad.byteLength > 0) cipher.setAAD(ad)
  const part1 = cipher.update(plaintext)
  const part2 = cipher.final()
  const tag = cipher.getAuthTag()
  if (tag.byteLength !== CHACHA_POLY_TAG_BYTES) {
    throw new Error(`Unexpected ChaCha20-Poly1305 auth tag length: ${tag.byteLength}`)
  }
  const out = new Uint8Array(part1.byteLength + part2.byteLength + tag.byteLength)
  out.set(part1, 0)
  if (part2.byteLength > 0) out.set(part2, part1.byteLength)
  out.set(tag, part1.byteLength + part2.byteLength)
  return out
}

function encryptIntoWithNodeCrypto(
  nodeCrypto: NodeCryptoLike,
  key: Uint8Array,
  nonce: bigint,
  ad: Uint8Array,
  plaintext: Uint8Array,
  out: Uint8Array,
): void {
  const iv = writeNoiseNonce(nonce, SCRATCH_IV, SCRATCH_IV_VIEW)
  const cipher = nodeCrypto.createCipheriv('chacha20-poly1305', key, iv, CHACHA_POLY_OPTIONS)
  if (ad.byteLength > 0) cipher.setAAD(ad)
  const part1 = cipher.update(plaintext)
  const part2 = cipher.final()
  const tag = cipher.getAuthTag()
  if (tag.byteLength !== CHACHA_POLY_TAG_BYTES) {
    throw new Error(`Unexpected ChaCha20-Poly1305 auth tag length: ${tag.byteLength}`)
  }
  out.set(part1, 0)
  let offset = part1.byteLength
  if (part2.byteLength > 0) {
    out.set(part2, offset)
    offset += part2.byteLength
  }
  out.set(tag, offset)
}

function encryptWithNodeCrypto(
  nodeCrypto: NodeCryptoLike,
  key: Uint8Array,
  nonce: bigint,
  ad: Uint8Array,
  plaintext: Uint8Array,
): Uint8Array {
  const iv = writeNoiseNonce(nonce, SCRATCH_IV, SCRATCH_IV_VIEW)
  return encryptRawIvWithNodeCrypto(nodeCrypto, key, iv, ad, plaintext)
}

function decryptRawIvWithNodeCrypto(
  nodeCrypto: NodeCryptoLike,
  key: Uint8Array,
  iv: Uint8Array,
  ad: Uint8Array,
  ciphertext: Uint8Array,
): Uint8Array {
  if (ciphertext.byteLength < CHACHA_POLY_TAG_BYTES) {
    throw new RangeError(`ChaCha20-Poly1305 ciphertext too short: ${ciphertext.byteLength}`)
  }
  const tagOffset = ciphertext.byteLength - CHACHA_POLY_TAG_BYTES
  const body = ciphertext.subarray(0, tagOffset)
  const tag = ciphertext.subarray(tagOffset)
  const decipher = nodeCrypto.createDecipheriv('chacha20-poly1305', key, iv, CHACHA_POLY_OPTIONS)
  if (ad.byteLength > 0) decipher.setAAD(ad)
  decipher.setAuthTag(tag)
  const part1 = decipher.update(body)
  const part2 = decipher.final()
  if (part2.byteLength === 0) {
    return part1.byteOffset === 0 && part1.byteLength === part1.buffer.byteLength
      ? new Uint8Array(part1.buffer)
      : new Uint8Array(part1)
  }
  const out = new Uint8Array(part1.byteLength + part2.byteLength)
  out.set(part1, 0)
  out.set(part2, part1.byteLength)
  return out
}

function decryptIntoWithNodeCrypto(
  nodeCrypto: NodeCryptoLike,
  key: Uint8Array,
  nonce: bigint,
  ad: Uint8Array,
  ciphertext: Uint8Array,
  out: Uint8Array,
): void {
  if (ciphertext.byteLength < CHACHA_POLY_TAG_BYTES) {
    throw new RangeError(`ChaCha20-Poly1305 ciphertext too short: ${ciphertext.byteLength}`)
  }
  const iv = writeNoiseNonce(nonce, SCRATCH_IV, SCRATCH_IV_VIEW)
  const tagOffset = ciphertext.byteLength - CHACHA_POLY_TAG_BYTES
  const body = ciphertext.subarray(0, tagOffset)
  const tag = ciphertext.subarray(tagOffset)
  const decipher = nodeCrypto.createDecipheriv('chacha20-poly1305', key, iv, CHACHA_POLY_OPTIONS)
  if (ad.byteLength > 0) decipher.setAAD(ad)
  decipher.setAuthTag(tag)
  const part1 = decipher.update(body)
  const part2 = decipher.final()
  out.set(part1, 0)
  if (part2.byteLength > 0) out.set(part2, part1.byteLength)
}

function decryptWithNodeCrypto(
  nodeCrypto: NodeCryptoLike,
  key: Uint8Array,
  nonce: bigint,
  ad: Uint8Array,
  ciphertext: Uint8Array,
): Uint8Array {
  const iv = writeNoiseNonce(nonce, SCRATCH_IV, SCRATCH_IV_VIEW)
  return decryptRawIvWithNodeCrypto(nodeCrypto, key, iv, ad, ciphertext)
}

export function createNodeChaChaCiphers(
  loader: () => unknown = loadDefaultNodeCrypto,
): NodeChaChaCiphers | undefined {
  let rawModule: unknown
  try {
    rawModule = loader()
  } catch {
    return undefined
  }
  if (!isNodeCryptoLike(rawModule)) return undefined
  const nodeCrypto = rawModule

  const encrypt: NodeChaChaEncryptor = (key, nonce, ad, plaintext) =>
    encryptWithNodeCrypto(nodeCrypto, key, nonce, ad, plaintext)
  const decrypt: NodeChaChaDecryptor = (key, nonce, ad, ciphertext) =>
    decryptWithNodeCrypto(nodeCrypto, key, nonce, ad, ciphertext)
  const encryptInto: NodeChaChaEncryptInto = (key, nonce, ad, plaintext, out) =>
    encryptIntoWithNodeCrypto(nodeCrypto, key, nonce, ad, plaintext, out)
  const decryptInto: NodeChaChaDecryptInto = (key, nonce, ad, ciphertext, out) =>
    decryptIntoWithNodeCrypto(nodeCrypto, key, nonce, ad, ciphertext, out)
  const encryptRawIv = (key: Uint8Array, iv: Uint8Array, ad: Uint8Array, plaintext: Uint8Array) =>
    encryptRawIvWithNodeCrypto(nodeCrypto, key, iv, ad, plaintext)
  const decryptRawIv = (key: Uint8Array, iv: Uint8Array, ad: Uint8Array, ciphertext: Uint8Array) =>
    decryptRawIvWithNodeCrypto(nodeCrypto, key, iv, ad, ciphertext)

  const sha256Fn = typeof nodeCrypto.createHash === 'function'
    ? (data: Uint8Array): Uint8Array => {
        const digest = nodeCrypto.createHash!('sha256').update(data).digest()
        return new Uint8Array(digest.buffer, digest.byteOffset, digest.byteLength)
      }
    : undefined
  const hmacSha256Fn = typeof nodeCrypto.createHmac === 'function'
    ? (key: Uint8Array, data: Uint8Array): Uint8Array => {
        const digest = nodeCrypto.createHmac!('sha256', key).update(data).digest()
        return new Uint8Array(digest.buffer, digest.byteOffset, digest.byteLength)
      }
    : undefined
  const hmacSha256ManyFn = typeof nodeCrypto.createHmac === 'function'
    ? (key: Uint8Array, parts: readonly Uint8Array[]): Uint8Array => {
        const hmac = nodeCrypto.createHmac!('sha256', key)
        for (let i = 0; i < parts.length; i += 1) hmac.update(parts[i]!)
        const digest = hmac.digest()
        return new Uint8Array(digest.buffer, digest.byteOffset, digest.byteLength)
      }
    : undefined

  // Verify encrypt output, valid decrypt output, and fail-closed AEAD tag rejection.
  try {
    const nonce = NODE_CHACHA_VECTOR.nonceValue

    const encrypted = encrypt(SELF_TEST_KEY, nonce, SELF_TEST_AD, SELF_TEST_PLAINTEXT)
    if (!bytesEqual(encrypted, SELF_TEST_EXPECTED)) {
      return undefined
    }

    const decrypted = decrypt(SELF_TEST_KEY, nonce, SELF_TEST_AD, SELF_TEST_EXPECTED)
    if (!bytesEqual(decrypted, SELF_TEST_PLAINTEXT)) {
      return undefined
    }

    const tampered = Uint8Array.from(SELF_TEST_EXPECTED)
    tampered[tampered.byteLength - 1]! ^= 0x01
    let rejected = false
    try {
      decrypt(SELF_TEST_KEY, nonce, SELF_TEST_AD, tampered)
    } catch {
      rejected = true
    }
    if (!rejected) {
      return undefined
    }
  } catch {
    return undefined
  }

  return {
    encrypt,
    decrypt,
    encryptInto,
    decryptInto,
    encryptRawIv,
    decryptRawIv,
    sha256: sha256Fn,
    hmacSha256: hmacSha256Fn,
    hmacSha256Many: hmacSha256ManyFn,
  }
}

let initialized = false
let cachedCiphers: NodeChaChaCiphers | undefined

export function getDefaultNodeChaChaCiphers(): NodeChaChaCiphers | undefined {
  if (!initialized) {
    initialized = true
    cachedCiphers = createNodeChaChaCiphers()
  }
  return cachedCiphers
}

export function defaultNodeChaChaEncryptor(): NodeChaChaEncryptor | undefined {
  return getDefaultNodeChaChaCiphers()?.encrypt
}

export function defaultNodeChaChaDecryptor(): NodeChaChaDecryptor | undefined {
  return getDefaultNodeChaChaCiphers()?.decrypt
}
