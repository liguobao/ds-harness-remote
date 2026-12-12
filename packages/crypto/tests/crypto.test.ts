import { describe, expect, it } from 'vitest'
import { fromBase64Url as protocolFromBase64Url, toBase64Url as protocolToBase64Url } from '@ds-harness-remote/protocol/base64url'
import {
  decryptFrame,
  deriveSharedKey,
  encryptFrame,
  fromBase64Url,
  generateKeyPair,
  identityFingerprint,
  toBase64Url,
} from '../src/index.js'

describe('secure channel primitives', () => {
  it('derives matching shared keys and decrypts a frame', () => {
    const host = generateKeyPair()
    const client = generateKeyPair()
    const hostKey = deriveSharedKey(host.privateKey, client.publicKey)
    const clientKey = deriveSharedKey(client.privateKey, host.publicKey)
    expect(Buffer.from(hostKey).equals(Buffer.from(clientKey))).toBe(true)

    const plaintext = new TextEncoder().encode('hello remote')
    const frame = encryptFrame(hostKey, plaintext)
    expect(new TextDecoder().decode(decryptFrame(clientKey, frame))).toBe('hello remote')
    expect(identityFingerprint(host.publicKey)).toMatch(/^[A-F0-9]{12}$/)
  })

  it('re-exports base64url helpers from @ds-harness-remote/protocol/base64url', () => {
    expect(toBase64Url).toBe(protocolToBase64Url)
    expect(fromBase64Url).toBe(protocolFromBase64Url)
    const sample = new Uint8Array([0xfb, 0xff, 0xfe, 0x01])
    expect(fromBase64Url(toBase64Url(sample))).toEqual(sample)
  })
})
