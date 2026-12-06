import { describe, expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import {
  MAX_RELAY_FRAME_BYTES,
  createRelayDataFrame,
  createRpcRequest,
  decodeControlFrame,
  decodeMessage,
  decodeRelayDataFrame,
  encodeRelayDataFrame,
} from '../src/index.js'

describe('wire JSON decoding', () => {
  it('rejects duplicate decoded keys in Remote messages', async () => {
    const remote = JSON.stringify(createRpcRequest('harness.transport.describe', {}))
    await runScenarios([
      { name: 'Remote method', run: () => expect(() => decodeMessage(remote.replace('"method":', '"method":"other","method":'))).toThrow('Invalid wire JSON.') },
      { name: 'nested Remote key', run: () => expect(() => decodeMessage(remote.replace('"params":{}', '"params":{"outer":{"id":1,"id":2}}'))).toThrow('Invalid wire JSON.') },
      { name: 'valid Remote', run: () => expect(decodeMessage(remote).type).toBe('rpc.request') },
      { name: 'separate objects', run: () => expect(decodeMessage(JSON.stringify(createRpcRequest('harness.transport.describe', { left: { id: 1 }, right: { id: 2 } }))).type).toBe('rpc.request') },
    ])
  })

  it('rejects invalid UTF-8 without exposing input', async () => {
    const invalid = Uint8Array.from([0x22, 0xc0, 0xaf, 0x22])
    await runScenarios([
      { name: 'Control bytes', run: () => expect(() => decodeControlFrame(invalid)).toThrow('Invalid wire JSON.') },
      { name: 'Remote bytes', run: () => expect(() => decodeMessage(invalid)).toThrow('Invalid wire JSON.') },
    ])
  })

  it('bounds and strictly parses independent Relay data envelopes', async () => {
    const relay = encodeRelayDataFrame(createRelayDataFrame('relay', {
      connectionId: 'connection-1',
      targetDeviceId: 'host-1',
      counter: 0,
      ciphertext: 'AQ',
    }))
    const duplicateEnvelopeId = relay.replace('"id":', '"id":"other","id":')
    const unknownEnvelopeField = relay.replace('"payload":', '"extra":true,"payload":')
    const oversized = `{"v":1,"id":"x","type":"relay","timestamp":1,"payload":${' '.repeat(MAX_RELAY_FRAME_BYTES)}}`
    await runScenarios([
      { name: 'duplicate envelope field', run: () => expect(() => decodeRelayDataFrame(duplicateEnvelopeId)).toThrow('Invalid Relay data frame.') },
      { name: 'unknown envelope field', run: () => expect(() => decodeRelayDataFrame(unknownEnvelopeField)).toThrow('Invalid Relay data frame.') },
      { name: 'oversized before JSON parse', run: () => expect(() => decodeRelayDataFrame(oversized)).toThrow('Relay frame exceeds its limit.') },
      { name: 'negotiated limit', run: () => expect(() => decodeRelayDataFrame(relay, { maxRelayFrameBytes: relay.length - 1 })).toThrow('Relay frame exceeds its limit.') },
    ])
  })
})
