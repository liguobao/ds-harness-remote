const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

const BASE64_LOOKUP = (() => {
  const table = new Int16Array(256).fill(-1)
  for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i
  }
  return table
})()

export interface Base64DecodeOptions {
  /** Strip whitespace before decoding (used for user-pasted/bot payloads). */
  stripWhitespace?: boolean
  /** Require canonical RFC 4648 encoding (reject spare trailing bits or non-canonical padding). */
  canonical?: boolean
  /** Custom error factory on invalid or non-canonical input. */
  createError?: (reason: 'invalid' | 'non-canonical') => Error
}

/**
 * Pure TypeScript RFC 4648 base64 encoder that works uniformly across
 * Hermes, JavaScriptCore, browser, and Node.js without Buffer or btoa.
 */
export function bytesToBase64(bytes: Uint8Array): string {
  const len = bytes.length
  if (len === 0) return ''
  const out: string[] = []
  let i = 0
  for (; i + 2 < len; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!
    out.push(
      BASE64_ALPHABET[(n >>> 18) & 0x3f]!
      + BASE64_ALPHABET[(n >>> 12) & 0x3f]!
      + BASE64_ALPHABET[(n >>> 6) & 0x3f]!
      + BASE64_ALPHABET[n & 0x3f]!,
    )
  }
  if (i < len) {
    const a = bytes[i]!
    const hasB = i + 1 < len
    const b = hasB ? bytes[i + 1]! : 0
    const n = (a << 16) | (b << 8)
    out.push(
      BASE64_ALPHABET[(n >>> 18) & 0x3f]!
      + BASE64_ALPHABET[(n >>> 12) & 0x3f]!
      + (hasB ? BASE64_ALPHABET[(n >>> 6) & 0x3f]! : '=')
      + '=',
    )
  }
  return out.join('')
}

export function base64ToBytes(encoded: string, options: Base64DecodeOptions = {}): Uint8Array {
  const fail = (reason: 'invalid' | 'non-canonical') =>
    options.createError?.(reason) ?? new Error(reason === 'invalid' ? 'Invalid base64 payload' : 'Non-canonical base64 payload')
  const clean = options.stripWhitespace ? encoded.replace(/\s+/g, '') : encoded
  if (options.canonical && clean !== encoded) {
    throw fail('non-canonical')
  }
  if (clean.length === 0) return new Uint8Array(0)
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0
  const invalid = clean.search(/[^A-Za-z0-9+/]/u)
  if (clean.length % 4 !== 0 || (invalid !== -1 && invalid !== clean.length - padding)) {
    throw fail('invalid')
  }
  const outLength = (clean.length / 4) * 3 - padding
  const out = new Uint8Array(outLength)
  let offset = 0
  for (let i = 0; i < clean.length; i += 4) {
    const c1 = BASE64_LOOKUP[clean.charCodeAt(i)]!
    const c2 = BASE64_LOOKUP[clean.charCodeAt(i + 1)]!
    const c3 = clean[i + 2] === '=' ? 0 : BASE64_LOOKUP[clean.charCodeAt(i + 2)]!
    const c4 = clean[i + 3] === '=' ? 0 : BASE64_LOOKUP[clean.charCodeAt(i + 3)]!
    if (c1 < 0 || c2 < 0 || c3 < 0 || c4 < 0) throw fail('invalid')
    const triple = (c1 << 18) | (c2 << 12) | (c3 << 6) | c4
    if (offset < outLength) out[offset++] = (triple >> 16) & 0xff
    if (offset < outLength) out[offset++] = (triple >> 8) & 0xff
    if (offset < outLength) out[offset++] = triple & 0xff
  }
  if (options.canonical && bytesToBase64(out) !== encoded) {
    throw fail('non-canonical')
  }
  return out
}
