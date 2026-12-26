import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fromBase64Url, toBase64Url } from '../src/index.js'

const OriginalBuffer = globalThis.Buffer

function makePatternBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length)
  for (let i = 0; i < length; i++) {
    bytes[i] = (i * 31 + 17) & 0xff
  }
  return bytes
}

function assertPlainUnpooledUint8Array(out: Uint8Array, expected: Uint8Array): void {
  expect(out).toBeInstanceOf(Uint8Array)
  expect(OriginalBuffer.isBuffer(out)).toBe(false)
  expect(out.byteOffset).toBe(0)
  expect(out.buffer.byteLength).toBe(out.byteLength)
  expect(out.byteLength).toBe(expected.byteLength)
  if (expected.byteLength <= 1024) {
    expect(out).toEqual(expected)
  } else {
    expect(OriginalBuffer.compare(out, expected)).toBe(0)
  }
}

describe('protocol base64url codec', () => {
  function restoreCodecGlobals() {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  }
  afterEach(restoreCodecGlobals)

  const modes: Array<{ name: string; setup: () => void }> = [
    { name: 'native Buffer fast path', setup: () => {} },
    {
      name: 'chunked fallback when Buffer is unavailable',
      setup: () => {
        vi.stubGlobal('Buffer', undefined)
      },
    },
    {
      name: 'chunked fallback when Buffer lacks base64url',
      setup: () => {
        vi.spyOn(Buffer, 'isEncoding').mockReturnValue(false)
      },
    },
    {
      name: 'legacy Buffer base64 fallback when Buffer lacks base64url and btoa/atob are absent',
      setup: () => {
        vi.spyOn(Buffer, 'isEncoding').mockReturnValue(false)
        vi.stubGlobal('btoa', undefined)
        vi.stubGlobal('atob', undefined)
      },
    },
  ]

  function acrossModes(check: () => void) {
    return runScenarios(modes.map(({ name, setup }) => ({
      name,
      run() {
        setup()
        check()
      },
    })), restoreCodecGlobals)
  }

  it('round-trips padding boundaries, 48 KiB fragments and 1 MiB frames across codecs', () =>
    acrossModes(() => {
      for (const size of [0, 1, 2, 3, 4, 48 * 1024, 1024 * 1024]) {
        const input = makePatternBytes(size)
        const encoded = toBase64Url(input)
        expect(encoded, `size ${size}`).toBe(OriginalBuffer.from(input).toString('base64url'))
        expect(encoded).not.toMatch(/[+/=]/)
        assertPlainUnpooledUint8Array(fromBase64Url(encoded), input)
      }
    }))

  it('encodes sliced Uint8Array views without leaking adjacent backing bytes', () =>
    acrossModes(() => {
      const backing = new Uint8Array([0xaa, 0xbb, 0xfb, 0xff, 0xfe, 0x01, 0xcc, 0xdd])
      const view = backing.subarray(2, 6)
      const encoded = toBase64Url(view)
      expect(encoded).toBe(OriginalBuffer.from([0xfb, 0xff, 0xfe, 0x01]).toString('base64url'))
      const decoded = fromBase64Url(encoded)
      assertPlainUnpooledUint8Array(decoded, new Uint8Array([0xfb, 0xff, 0xfe, 0x01]))
    }))

  it('rejects invalid base64url inputs identically', () =>
    acrossModes(() => {
      const invalidInputs = [
        'a',
        'aaaaa',
        'ab+c',
        'ab/c',
        'abcd=',
        'ab==',
        'ab cd',
        'ab\ncd',
        'ab\tcd',
        'ab!c',
        'ab@c',
      ]
      for (const invalid of invalidInputs) {
        expect(() => fromBase64Url(invalid)).toThrow('Invalid base64url input')
      }
    }))

  it('exercises the legacy Buffer base64 encoding and decoding path when base64url and btoa/atob are absent', () => {
    vi.spyOn(Buffer, 'isEncoding').mockReturnValue(false)
    vi.stubGlobal('btoa', undefined)
    vi.stubGlobal('atob', undefined)
    const toStringSpy = vi.spyOn(Buffer.prototype, 'toString')
    const fromSpy = vi.spyOn(Buffer, 'from')

    const input = new Uint8Array([0xfb, 0xff, 0xfe, 0x01])
    const encoded = toBase64Url(input)
    expect(encoded).toBe(OriginalBuffer.from(input).toString('base64url'))
    expect(toStringSpy).toHaveBeenCalledWith('base64')

    const decoded = fromBase64Url(encoded)
    assertPlainUnpooledUint8Array(decoded, input)
    expect(fromSpy).toHaveBeenCalledWith('+//+AQ==', 'base64')
  })
})
