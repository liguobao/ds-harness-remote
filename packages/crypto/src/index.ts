import { chacha20poly1305 } from '@noble/ciphers/chacha'
import { randomBytes } from '@noble/ciphers/webcrypto'
import { x25519 } from '@noble/curves/ed25519'
import { hkdf } from '@noble/hashes/hkdf'
import { sha256 } from '@noble/hashes/sha256'
import { getDefaultNodeChaChaCiphers } from './node-chacha-poly.js'

const UTF8_ENCODER = new TextEncoder()
const DEFAULT_AAD_STR = 'dsh-remote-v1'
const DEFAULT_AAD_BYTES = UTF8_ENCODER.encode(DEFAULT_AAD_STR)
const REMOTE_CHANNEL_BYTES = UTF8_ENCODER.encode('remote-channel')
function hasNativeBufferBase64Url(): boolean {
  return typeof Buffer === 'function'
    && typeof Buffer.isEncoding === 'function'
    && Buffer.isEncoding('base64url')
}
const HEX_UPPER = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0').toUpperCase())

function encodeAad(aad: string): Uint8Array {
  return aad === DEFAULT_AAD_STR ? DEFAULT_AAD_BYTES : UTF8_ENCODER.encode(aad)
}

export interface KeyPair {
  publicKey: string
  privateKey: string
}

export interface EncryptedFrame {
  nonce: string
  ciphertext: string
}

export function generateKeyPair(privateKeyBytes?: Uint8Array): KeyPair {
  const privateKey = privateKeyBytes ?? x25519.utils.randomPrivateKey()
  if (privateKey.byteLength !== 32) throw new Error('X25519 private keys must be 32 bytes')
  const publicKey = x25519.getPublicKey(privateKey)
  return {
    privateKey: toBase64Url(privateKey),
    publicKey: toBase64Url(publicKey),
  }
}

export function deriveSharedKey(privateKey: string, peerPublicKey: string, salt = 'dsh-remote-v1'): Uint8Array {
  const shared = x25519.getSharedSecret(fromBase64Url(privateKey), fromBase64Url(peerPublicKey))
  return hkdf(sha256, shared, encodeAad(salt), REMOTE_CHANNEL_BYTES, 32)
}

export function encryptFrame(key: Uint8Array, plaintext: Uint8Array, aad = 'dsh-remote-v1'): EncryptedFrame {
  const nonce = randomBytes(12)
  const aadBytes = encodeAad(aad)
  const nodeCiphers = getDefaultNodeChaChaCiphers()
  const ciphertext = nodeCiphers
    ? nodeCiphers.encryptRawIv(key, nonce, aadBytes, plaintext)
    : chacha20poly1305(key, nonce, aadBytes).encrypt(plaintext)
  return {
    nonce: toBase64Url(nonce),
    ciphertext: toBase64Url(ciphertext),
  }
}

export function decryptFrame(key: Uint8Array, frame: EncryptedFrame, aad = 'dsh-remote-v1'): Uint8Array {
  const nonce = fromBase64Url(frame.nonce)
  const ciphertext = fromBase64Url(frame.ciphertext)
  const aadBytes = encodeAad(aad)
  const nodeCiphers = getDefaultNodeChaChaCiphers()
  if (nodeCiphers && key.byteLength === 32 && nonce.byteLength === 12) {
    return nodeCiphers.decryptRawIv(key, nonce, aadBytes, ciphertext)
  }
  return chacha20poly1305(key, nonce, aadBytes).decrypt(ciphertext)
}

const BASE64URL_CHUNK_SIZE = 8192
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/

export function toBase64Url(bytes: Uint8Array): string {
  if (hasNativeBufferBase64Url()) {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url')
  }
  if (typeof btoa === 'function') {
    let binary = ''
    for (let i = 0; i < bytes.length; i += BASE64URL_CHUNK_SIZE) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + BASE64URL_CHUNK_SIZE) as unknown as number[])
    }
    return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
  }
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    .toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
}

export function fromBase64Url(value: string): Uint8Array {
  const len = value.length
  if ((len & 3) === 1) {
    throw new Error('Invalid base64url input')
  }
  if (hasNativeBufferBase64Url()) {
    if (len === 0) return new Uint8Array(0)
    const expectedLen = (len >>> 2) * 3 + ((len & 3) === 0 ? 0 : (len & 3) - 1)
    if (Buffer.byteLength(value, 'utf8') !== len
      || value.indexOf('+') !== -1
      || value.indexOf('/') !== -1
      || value.indexOf('=') !== -1) {
      throw new Error('Invalid base64url input')
    }
    const buf = Buffer.from(value, 'base64url')
    if (buf.byteLength !== expectedLen) {
      throw new Error('Invalid base64url input')
    }
    return buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength
      ? new Uint8Array(buf.buffer)
      : new Uint8Array(buf)
  }
  if (!BASE64URL_PATTERN.test(value)) {
    throw new Error('Invalid base64url input')
  }
  const normalized = value.replaceAll('-', '+').replaceAll('_', '/')
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=')
  if (typeof atob === 'function') {
    const binary = atob(padded)
    const out = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i)
    }
    return out
  }
  const buf = Buffer.from(padded, 'base64')
  return buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength
    ? new Uint8Array(buf.buffer)
    : new Uint8Array(buf)
}

export function identityFingerprint(publicKey: string): string {
  const raw = fromBase64Url(publicKey)
  const nodeSha = getDefaultNodeChaChaCiphers()?.sha256
  const digest = nodeSha ? nodeSha(raw) : sha256(raw)
  return HEX_UPPER[digest[0]!]!
    + HEX_UPPER[digest[1]!]!
    + HEX_UPPER[digest[2]!]!
    + HEX_UPPER[digest[3]!]!
    + HEX_UPPER[digest[4]!]!
    + HEX_UPPER[digest[5]!]!
}

export {
  NOISE_IK_PROTOCOL,
  NoiseIkSession,
  NoiseSessionError,
  createNoisePrologue,
} from './noise.js'
export type { NoiseIkSessionOptions } from './noise.js'
