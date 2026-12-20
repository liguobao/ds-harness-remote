import { describe, expect, it } from 'vitest'
import { base64ToBytes, bytesToBase64, parseRtcIceServer, parseRtcIceServers } from '../src/index.js'

describe('protocol base64 helpers', () => {
  it('round-trips arbitrary bytes including empty and padding lengths', () => {
    for (const sample of [
      new Uint8Array([]),
      new Uint8Array([0]),
      new Uint8Array([0, 255]),
      new Uint8Array([1, 2, 3, 4, 250, 251, 252, 253, 254, 255]),
    ]) {
      const encoded = bytesToBase64(sample)
      expect(Array.from(base64ToBytes(encoded, { canonical: true }))).toEqual(Array.from(sample))
    }
  })

  it('rejects malformed and non-canonical payloads fail-closed', () => {
    const reasons: string[] = []
    expect(() => base64ToBytes('!', {
      canonical: true,
      createError: reason => { reasons.push(reason); return new Error(reason) },
    })).toThrow('invalid')

    // Spare non-zero trailing bits in 'AR==' (canonical for [1] is 'AQ==')
    expect(() => base64ToBytes('AR==', {
      canonical: true,
      createError: reason => { reasons.push(reason); return new Error(reason) },
    })).toThrow('non-canonical')

    // Combining stripWhitespace + canonical must still reject whitespace
    expect(() => base64ToBytes(' AQ== ', {
      stripWhitespace: true,
      canonical: true,
      createError: reason => { reasons.push(reason); return new Error(reason) },
    })).toThrow('non-canonical')

    expect(reasons).toEqual(['invalid', 'non-canonical', 'non-canonical'])
    expect(Array.from(base64ToBytes(' AQ==\n', { stripWhitespace: true }))).toEqual([1])
  })
})

describe('protocol ICE server parsing', () => {
  it('accepts string or string[] urls with optional credentials and rejects malformed entries', () => {
    expect(parseRtcIceServer({ urls: 'stun:stun.example.com:3478' })).toEqual({
      urls: 'stun:stun.example.com:3478',
    })
    expect(parseRtcIceServer({
      urls: ['turn:turn.example.com:3478?transport=udp', 'turns:turn.example.com:5349'],
      username: 'u',
      credential: 'p',
      ignored: 123,
    })).toEqual({
      urls: ['turn:turn.example.com:3478?transport=udp', 'turns:turn.example.com:5349'],
      username: 'u',
      credential: 'p',
    })
    expect(parseRtcIceServer({ urls: [123] })).toBeUndefined()
    expect(parseRtcIceServer(null)).toBeUndefined()
    expect(parseRtcIceServers([
      { urls: 'stun:a' },
      { urls: 42 },
      'invalid',
      { urls: ['turn:b'], username: 'x' },
    ])).toEqual([
      { urls: 'stun:a' },
      { urls: ['turn:b'], username: 'x' },
    ])
    expect(parseRtcIceServers('not-an-array')).toEqual([])
  })
})

it('reassembles the ordered ACP image fixture only for its own data plane', async () => {
  const { imageFrameReceiver } = await import('../src/index.js')
  const { readFile } = await import('node:fs/promises')
  const parts = JSON.parse(await readFile(new URL('../fixtures/protocol/v1/acp/image-fragments.json', import.meta.url), 'utf8'))
  expect(parts.map(imageFrameReceiver('codex'))).toEqual([undefined, undefined])
  expect(parts.map(imageFrameReceiver('acp'))).toMatchObject([undefined, {
    streamId: 'session:external', frame: { method: 'session/update', params: {
      sessionId: 'external', update: { content: { type: 'image', data: 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7' } },
    } },
  }])
})
