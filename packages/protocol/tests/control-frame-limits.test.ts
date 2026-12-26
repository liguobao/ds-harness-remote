import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { describe, expect, it } from 'vitest'
import {
  MAX_CONTROL_FRAME_BYTES,
  MAX_RELAY_FRAME_BYTES,
  createControlFrame,
  decodeControlFrame,
  decodeRelayDataFrame,
  encodeControlFrame,
  encodeRelayDataFrame,
} from '../src/index.js'

describe('Control frame byte limits', () => {
  it('exports the protocol defaults', () => {
    expect(MAX_CONTROL_FRAME_BYTES).toBe(64 * 1024)
    expect(MAX_RELAY_FRAME_BYTES).toBe(1024 * 1024)
  })

  it('enforces a negotiated Control limit in UTF-8 bytes', () => {
    const frame = createControlFrame('ping', { nonce: '你好' })
    const encoded = encodeControlFrame(frame)
    const encodedBytes = new TextEncoder().encode(encoded)
    const bytes = encodedBytes.byteLength

    expect(encodeControlFrame(frame, { maxControlFrameBytes: bytes })).toBe(encoded)
    expect(decodeControlFrame(encodedBytes, { maxControlFrameBytes: bytes })).toEqual(frame)
    expect(() => encodeControlFrame(frame, { maxControlFrameBytes: bytes - 1 })).toThrow('Control frame exceeds')
    expect(() => decodeControlFrame(encoded, { maxControlFrameBytes: bytes - 1 })).toThrow('Control frame exceeds')
  })

  it('rejects invalid negotiated limits in both directions for Control and Relay', async () => {
    const limits = [NaN, Infinity, -Infinity, 0, -1, 128.5, MAX_RELAY_FRAME_BYTES + 0.5, Number.MAX_SAFE_INTEGER + 1]
    const control = createControlFrame('ping', { nonce: 'nonce-1' })
    const relay = createControlFrame('relay', {
      connectionId: 'connection-1',
      targetDeviceId: 'host-1',
      counter: 0,
      ciphertext: 'AQIDBA',
    })
    const invalidLimit = 'Control frame limit is invalid.'
    await runScenarios(limits.map(limit => ({
      name: String(limit),
      run() {
        const controlLimits = { maxControlFrameBytes: limit }
        const relayLimits = { maxRelayFrameBytes: limit }
        expect(() => encodeControlFrame(control, controlLimits)).toThrow(invalidLimit)
        expect(() => decodeControlFrame(encodeControlFrame(control), controlLimits)).toThrow(invalidLimit)
        expect(() => encodeControlFrame(relay, relayLimits)).toThrow(invalidLimit)
        expect(() => decodeControlFrame(encodeControlFrame(relay), relayLimits)).toThrow(invalidLimit)
        expect(() => encodeRelayDataFrame(relay, relayLimits)).toThrow(invalidLimit)
        expect(() => decodeRelayDataFrame(encodeRelayDataFrame(relay), relayLimits)).toThrow(invalidLimit)
      },
    })))
  })

  it('uses the separate Relay limit', () => {
    const frame = createControlFrame('relay', {
      connectionId: 'connection-1',
      targetDeviceId: 'host-1',
      counter: 0,
      ciphertext: 'A'.repeat(MAX_CONTROL_FRAME_BYTES),
    })
    const encoded = encodeControlFrame(frame)
    expect(new TextEncoder().encode(encoded).byteLength).toBeGreaterThan(MAX_CONTROL_FRAME_BYTES)
    expect(decodeControlFrame(encoded)).toEqual(frame)

    const limits = { maxControlFrameBytes: 1, maxRelayFrameBytes: Number.MAX_SAFE_INTEGER }
    expect(encodeControlFrame(frame, limits)).toBe(encoded)
    expect(decodeControlFrame(encoded, limits)).toEqual(frame)
    expect(encodeRelayDataFrame(frame, limits)).toBe(encoded)
    expect(decodeRelayDataFrame(encoded, limits)).toEqual(frame)
  })

  it('rejects frames above the protocol defaults', () => {
    const limits = {
      maxControlFrameBytes: Number.MAX_SAFE_INTEGER,
      maxRelayFrameBytes: Number.MAX_SAFE_INTEGER,
    }
    const control = createControlFrame('signal.offer', {
      connectionId: 'connection-1',
      targetDeviceId: 'host-1',
      sdp: 'a'.repeat(MAX_CONTROL_FRAME_BYTES),
    })
    expect(() => encodeControlFrame(control)).toThrow('Control frame exceeds')
    expect(() => encodeControlFrame(control, limits)).toThrow('Control frame exceeds')
    expect(() => decodeControlFrame(JSON.stringify(control), limits)).toThrow('Control frame exceeds')

    const relay = createControlFrame('relay', {
      connectionId: 'connection-1',
      targetDeviceId: 'host-1',
      counter: 0,
      ciphertext: 'A'.repeat(MAX_RELAY_FRAME_BYTES),
    })
    expect(() => encodeControlFrame(relay)).toThrow('Relay frame exceeds')
    expect(() => encodeControlFrame(relay, limits)).toThrow('Relay frame exceeds')
    expect(() => decodeControlFrame(JSON.stringify(relay), limits)).toThrow('Relay frame limit')
    expect(() => encodeRelayDataFrame(relay, limits)).toThrow('Relay frame exceeds')
    expect(() => decodeRelayDataFrame(JSON.stringify(relay), limits)).toThrow('Relay frame exceeds')
  })

  it('preserves each decoder rejection before parsing oversized wire input', () => {
    const oversized = ' '.repeat(MAX_RELAY_FRAME_BYTES + 1)
    const limits = { maxControlFrameBytes: Number.MAX_SAFE_INTEGER, maxRelayFrameBytes: Number.MAX_SAFE_INTEGER }
    for (const input of [oversized, new TextEncoder().encode(oversized)]) {
      expect(() => decodeControlFrame(input, limits)).toThrow('Control frame exceeds the Relay frame limit.')
      expect(() => decodeRelayDataFrame(input, limits)).toThrow('Relay frame exceeds its limit.')
    }
  })
})
