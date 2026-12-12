const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

const BASE64_LOOKUP = (() => {
  const table = new Int16Array(256).fill(-1)
  for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i
  }
  return table
})()

const HAS_NODE_BUFFER_BASE64 = typeof Buffer === 'function'
  && typeof Buffer.from === 'function'
  && typeof Buffer.isEncoding === 'function'
  && Buffer.isEncoding('base64')

const NON_BASE64_CHAR = /[^A-Za-z0-9+/]/
const WHITESPACE_RE = /\s/
const WHITESPACE_GLOBAL_RE = /\s+/g

export interface Base64DecodeOptions {
  /** Strip whitespace before decoding (used for user-pasted/bot payloads). */
  stripWhitespace?: boolean
  /** Require canonical RFC 4648 encoding (reject spare trailing bits or non-canonical padding). */
  canonical?: boolean
  /** Custom error factory on invalid or non-canonical input. */
  createError?: (reason: 'invalid' | 'non-canonical') => Error
}

/**
 * Pure TypeScript RFC 4648 base64 encoder with zero-copy Node Buffer fast path.
 * Works uniformly across Hermes, JavaScriptCore, browser, and Node.js.
 */
export function bytesToBase64(bytes: Uint8Array): string {
  const len = bytes.length
  if (len === 0) return ''
  if (HAS_NODE_BUFFER_BASE64) {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
  }
  const chunkParts: string[] = []
  const chunkLimit = 12288 // multiple of 3 (4096 * 3 -> 16384 chars)
  let i = 0
  while (i < len) {
    const end = Math.min(len, i + chunkLimit)
    let chunk = ''
    for (; i + 2 < end; i += 3) {
      const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!
      chunk += BASE64_ALPHABET[(n >>> 18) & 0x3f]!
        + BASE64_ALPHABET[(n >>> 12) & 0x3f]!
        + BASE64_ALPHABET[(n >>> 6) & 0x3f]!
        + BASE64_ALPHABET[n & 0x3f]!
    }
    if (i < len && end === len) {
      const a = bytes[i]!
      const hasB = i + 1 < len
      const b = hasB ? bytes[i + 1]! : 0
      const n = (a << 16) | (b << 8)
      chunk += BASE64_ALPHABET[(n >>> 18) & 0x3f]!
        + BASE64_ALPHABET[(n >>> 12) & 0x3f]!
        + (hasB ? BASE64_ALPHABET[(n >>> 6) & 0x3f]! : '=')
        + '='
      i = len
    }
    chunkParts.push(chunk)
  }
  return chunkParts.length === 1 ? chunkParts[0]! : chunkParts.join('')
}

export function base64ToBytes(encoded: string, options: Base64DecodeOptions = {}): Uint8Array {
  const fail = (reason: 'invalid' | 'non-canonical') =>
    options.createError?.(reason) ?? new Error(reason === 'invalid' ? 'Invalid base64 payload' : 'Non-canonical base64 payload')
  const clean = options.stripWhitespace && WHITESPACE_RE.test(encoded)
    ? encoded.replace(WHITESPACE_GLOBAL_RE, '')
    : encoded
  if (options.canonical && clean !== encoded) {
    throw fail('non-canonical')
  }
  const len = clean.length
  if (len === 0) return new Uint8Array(0)
  if ((len & 3) !== 0) {
    throw fail('invalid')
  }
  const padding = clean.charCodeAt(len - 1) === 61
    ? (clean.charCodeAt(len - 2) === 61 ? 2 : 1)
    : 0
  const bodyLen = len - padding
  if (bodyLen < 2) {
    throw fail('invalid')
  }
  // Exact O(1) RFC 4648 canonical spare-bits check (provably equivalent to re-encoding).
  if (options.canonical && padding > 0) {
    const lastCode = clean.charCodeAt(bodyLen - 1)
    const lastVal = lastCode < 256 ? BASE64_LOOKUP[lastCode]! : -1
    if (lastVal < 0) throw fail('invalid')
    if (padding === 1 ? (lastVal & 0x03) !== 0 : (lastVal & 0x0f) !== 0) {
      // Confirm the rest of the input has no invalid characters before reporting non-canonical vs invalid.
      const body = padding === 0 ? clean : clean.slice(0, bodyLen)
      if (NON_BASE64_CHAR.test(body)) throw fail('invalid')
      throw fail('non-canonical')
    }
  }
  if (HAS_NODE_BUFFER_BASE64) {
    // Proven across all 65,536 UTF-16 code units + pigeonhole bit-count bound:
    // Buffer.byteLength(clean, 'utf8') === len guarantees all chars in 0x00..0x7F;
    // excluding '-' and '_' leaves only [A-Za-z0-9+/] accepted by Node base64;
    // any invalid char or misplaced '=' strictly reduces decoded bytes below outLength.
    const outLength = (len >>> 2) * 3 - padding
    if (Buffer.byteLength(clean, 'utf8') !== len
      || clean.indexOf('-') !== -1
      || clean.indexOf('_') !== -1) {
      throw fail('invalid')
    }
    const buf = Buffer.from(clean, 'base64')
    if (buf.byteLength !== outLength) {
      throw fail('invalid')
    }
    return buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength
      ? new Uint8Array(buf.buffer)
      : new Uint8Array(buf)
  }
  const outLength = (len >>> 2) * 3 - padding
  const out = new Uint8Array(outLength)
  let offset = 0
  const fullEnd = padding > 0 ? len - 4 : len
  for (let i = 0; i < fullEnd; i += 4) {
    const code1 = clean.charCodeAt(i)
    const code2 = clean.charCodeAt(i + 1)
    const code3 = clean.charCodeAt(i + 2)
    const code4 = clean.charCodeAt(i + 3)
    const c1 = code1 < 256 ? BASE64_LOOKUP[code1]! : -1
    const c2 = code2 < 256 ? BASE64_LOOKUP[code2]! : -1
    const c3 = code3 < 256 ? BASE64_LOOKUP[code3]! : -1
    const c4 = code4 < 256 ? BASE64_LOOKUP[code4]! : -1
    if ((c1 | c2 | c3 | c4) < 0) throw fail('invalid')
    const triple = (c1 << 18) | (c2 << 12) | (c3 << 6) | c4
    out[offset++] = (triple >>> 16) & 0xff
    out[offset++] = (triple >>> 8) & 0xff
    out[offset++] = triple & 0xff
  }
  if (padding > 0) {
    const code1 = clean.charCodeAt(fullEnd)
    const code2 = clean.charCodeAt(fullEnd + 1)
    const c1 = code1 < 256 ? BASE64_LOOKUP[code1]! : -1
    const c2 = code2 < 256 ? BASE64_LOOKUP[code2]! : -1
    const c3 = padding === 2 ? 0 : (clean.charCodeAt(fullEnd + 2) < 256 ? BASE64_LOOKUP[clean.charCodeAt(fullEnd + 2)]! : -1)
    if ((c1 | c2 | c3) < 0) throw fail('invalid')
    const triple = (c1 << 18) | (c2 << 12) | (c3 << 6)
    out[offset++] = (triple >>> 16) & 0xff
    if (padding === 1) out[offset++] = (triple >>> 8) & 0xff
  }
  return out
}
