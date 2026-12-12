import { fromBase64Url, toBase64Url } from '@dsh-remote/protocol/base64url'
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

export { fromBase64Url, toBase64Url } from '@dsh-remote/protocol/base64url'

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
