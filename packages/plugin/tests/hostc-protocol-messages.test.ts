import { describe, expect, it } from 'vitest'
import { ProtocolError } from '../src/hostc/protocol/frame.js'
import {
  decodeClose,
  decodeText,
  decodeWindow,
  encodeClose,
  encodeText,
  encodeWindow,
  parseSubprotocols,
  sendableCloseCode,
  sendableCloseReason,
} from '../src/hostc/protocol/messages.js'

describe('hostc protocol messages', () => {
  describe('sendableCloseReason', () => {
    it('returns empty string for undefined or empty input', () => {
      expect(sendableCloseReason(undefined)).toBe('')
      expect(sendableCloseReason('')).toBe('')
    })

    it('preserves strings at the exact 123-byte UTF-8 boundary across 1-, 2-, 3-, and 4-byte code points', () => {
      const ascii123 = 'a'.repeat(123)
      expect(sendableCloseReason(ascii123)).toBe(ascii123)
      expect(encodeText(sendableCloseReason(ascii123)).byteLength).toBe(123)

      const twoByte123 = `a${'é'.repeat(61)}`
      expect(encodeText(twoByte123).byteLength).toBe(123)
      expect(sendableCloseReason(twoByte123)).toBe(twoByte123)

      const threeByte123 = '中'.repeat(41)
      expect(encodeText(threeByte123).byteLength).toBe(123)
      expect(sendableCloseReason(threeByte123)).toBe(threeByte123)

      const fourByte123 = `aaa${'😀'.repeat(30)}`
      expect(encodeText(fourByte123).byteLength).toBe(123)
      expect(sendableCloseReason(fourByte123)).toBe(fourByte123)
    })

    it('trims multi-byte characters at code-point boundaries without splitting surrogate pairs', () => {
      const asciiOver = 'a'.repeat(124)
      expect(sendableCloseReason(asciiOver)).toBe('a'.repeat(123))

      const twoByteOver = 'é'.repeat(62)
      const twoByteTrimmed = sendableCloseReason(twoByteOver)
      expect(twoByteTrimmed).toBe('é'.repeat(61))
      expect(encodeText(twoByteTrimmed).byteLength).toBe(122)
      expect(decodeText(encodeText(twoByteTrimmed))).toBe(twoByteTrimmed)

      const threeByteOver = '中'.repeat(42)
      const threeByteTrimmed = sendableCloseReason(threeByteOver)
      expect(threeByteTrimmed).toBe('中'.repeat(41))
      expect(encodeText(threeByteTrimmed).byteLength).toBe(123)
      expect(decodeText(encodeText(threeByteTrimmed))).toBe(threeByteTrimmed)

      // 120 ASCII + 4-byte emoji = 124 bytes: must drop the emoji completely rather than split its surrogate pair
      const emojiOverflow = `${'a'.repeat(120)}😀`
      const emojiOverflowTrimmed = sendableCloseReason(emojiOverflow)
      expect(emojiOverflowTrimmed).toBe('a'.repeat(120))
      expect(encodeText(emojiOverflowTrimmed).byteLength).toBe(120)
      expect(decodeText(encodeText(emojiOverflowTrimmed))).toBe(emojiOverflowTrimmed)

      // 119 ASCII + 4-byte emoji = 123 bytes: must keep the full emoji
      const emojiExact = `${'a'.repeat(119)}😀`
      const emojiExactTrimmed = sendableCloseReason(emojiExact)
      expect(emojiExactTrimmed).toBe(emojiExact)
      expect(encodeText(emojiExactTrimmed).byteLength).toBe(123)
      expect(decodeText(encodeText(emojiExactTrimmed))).toBe(emojiExactTrimmed)
    })

    it('accounts for pre-existing lone surrogates as 3 UTF-8 bytes so encoded output never exceeds 123 bytes', () => {
      const high = '\ud800'
      const low = '\udc00'
      const reversed = '\udc00\ud800'
      const highBeforePair = '\ud800😀'

      for (const sample of [
        `${'a'.repeat(120)}${high}`,
        `${'a'.repeat(121)}${high}`,
        `${'a'.repeat(120)}${low}`,
        `${'a'.repeat(121)}${low}`,
        `${'a'.repeat(117)}${reversed}`,
        `${'a'.repeat(118)}${reversed}`,
        `${'a'.repeat(116)}${highBeforePair}`,
        `${'a'.repeat(117)}${highBeforePair}`,
        `${'a'.repeat(120)}${highBeforePair}`,
        high.repeat(50),
        low.repeat(50),
      ]) {
        const trimmed = sendableCloseReason(sample)
        expect(encodeText(trimmed).byteLength).toBeLessThanOrEqual(123)
      }

      expect(sendableCloseReason(`${'a'.repeat(120)}${high}`)).toBe(`${'a'.repeat(120)}${high}`)
      expect(sendableCloseReason(`${'a'.repeat(121)}${high}`)).toBe('a'.repeat(121))
      expect(sendableCloseReason(`${'a'.repeat(116)}${highBeforePair}`)).toBe(`${'a'.repeat(116)}${highBeforePair}`)
      expect(sendableCloseReason(`${'a'.repeat(117)}${highBeforePair}`)).toBe(`${'a'.repeat(117)}${high}`)
    })

    it('trims oversized inputs in bounded steps with exact output', () => {
      const hugeAscii = 'x'.repeat(200_000)
      expect(sendableCloseReason(hugeAscii)).toBe('x'.repeat(123))

      const hugeEmoji = '😀'.repeat(100_000)
      const trimmedEmoji = sendableCloseReason(hugeEmoji)
      expect(trimmedEmoji).toBe('😀'.repeat(30))
      expect(encodeText(trimmedEmoji).byteLength).toBe(120)
      expect(decodeText(encodeText(trimmedEmoji))).toBe(trimmedEmoji)
    })
  })

  describe('decodeClose', () => {
    it('maps an empty 0-byte payload to code 1005 with empty reason', () => {
      expect(decodeClose(new Uint8Array(0))).toEqual({ code: 1005, reason: '' })
    })

    it('rejects a truncated 1-byte payload with ProtocolError', () => {
      expect(() => decodeClose(new Uint8Array([0x03]))).toThrow(ProtocolError)
      expect(() => decodeClose(new Uint8Array([0x03]))).toThrow('invalid CLOSE payload')
    })

    it('decodes valid >= 2-byte payloads including non-zero byteOffset subarrays and reasons > 123 bytes', () => {
      expect(decodeClose(encodeClose({ code: 1000, reason: '' }))).toEqual({ code: 1000, reason: '' })

      const longReason = 'r'.repeat(250)
      const encoded = encodeClose({ code: 1011, reason: longReason })
      const padded = new Uint8Array(5 + encoded.byteLength + 3)
      padded.fill(0xff)
      padded.set(encoded, 5)
      const view = padded.subarray(5, 5 + encoded.byteLength)

      expect(view.byteOffset).toBe(5)
      expect(decodeClose(view)).toEqual({ code: 1011, reason: longReason })
    })

    it('rejects invalid UTF-8 in close reasons with ProtocolError', () => {
      const badUtf8 = new Uint8Array([0x03, 0xe8, 0xc3, 0x28])
      expect(() => decodeClose(badUtf8)).toThrow(ProtocolError)
    })
  })

  describe('encodeWindow', () => {
    it('round-trips valid boundary values with decodeWindow', () => {
      expect(decodeWindow(encodeWindow(1))).toBe(1)
      expect(decodeWindow(encodeWindow(0xffff_ffff))).toBe(0xffff_ffff)
    })

    it('rejects zero, negative, fractional, non-finite, and overflowing values with ProtocolError', () => {
      for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0x1_0000_0000]) {
        expect(() => encodeWindow(invalid)).toThrow(ProtocolError)
      }
    })
  })

  describe('sendableCloseCode', () => {
    it('preserves valid sendable integer close codes', () => {
      for (const valid of [1000, 1001, 1002, 1003, 1007, 1008, 1009, 1010, 1011, 1012, 1013, 1014, 3000, 3500, 4999]) {
        expect(sendableCloseCode(valid)).toBe(valid)
      }
    })

    it('maps undefined, reserved, out-of-range, non-finite, and fractional codes to 1000', () => {
      for (const invalid of [
        undefined,
        1004,
        1005,
        1006,
        1015,
        -1,
        0,
        999,
        1016,
        2999,
        5000,
        65535,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        1000.5,
        3000.5,
      ]) {
        expect(sendableCloseCode(invalid)).toBe(1000)
      }
    })
  })

  describe('parseSubprotocols', () => {
    it('returns empty array only when header is null', () => {
      expect(parseSubprotocols(null)).toEqual([])
    })

    it('parses valid comma-separated HTTP tokens with SP/HTAB OWS', () => {
      expect(parseSubprotocols('chat')).toEqual(['chat'])
      expect(parseSubprotocols(' \tchat\t ,  superchat ')).toEqual(['chat', 'superchat'])
      expect(parseSubprotocols("v1.0, v2-alpha!#$%&'*+.^_`|~")).toEqual(['v1.0', "v2-alpha!#$%&'*+.^_`|~"])
    })

    it('rejects empty, duplicate, and non-HTTP-whitespace headers as null', () => {
      for (const invalid of [
        '',
        '   ',
        '\t',
        ',',
        'chat,',
        ',chat',
        'chat, chat',
        'chat\n',
        'chat\r',
        '\r\nchat',
        '\u00a0chat',
        'chat\u00a0',
        'chat\v',
        'chat, bad token',
      ]) {
        expect(parseSubprotocols(invalid)).toBeNull()
      }
    })

    it('rejects oversized OWS-interleaved malformed headers without quadratic backtracking', () => {
      expect(parseSubprotocols(`a${' '.repeat(100_000)}b`)).toBeNull()
      expect(parseSubprotocols(`a${'\t'.repeat(100_000)}b`)).toBeNull()
      expect(parseSubprotocols(`chat, a${' \t'.repeat(50_000)}b`)).toBeNull()
    })
  })
})
