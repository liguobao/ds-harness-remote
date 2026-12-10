import { describe, expect, it } from 'vitest'
import {
  createEvent,
  createRpcError,
  createRpcRequest,
  decodeMessage,
  encodeMessage,
  parseRemoteMessage,
  remoteEvents,
  rpcMethods,
  harnessTransportDescriptionSchema,
  helloPayloadSchema,
  MAX_REMOTE_CAPABILITY_ENTRIES,
  MAX_REMOTE_WORKSPACE_TYPE_ENTRIES,
  parseRemoteWorkspaceTypes,
  remoteWorkspaceTypeDescriptionSchema,
  selectCapabilities,
  selectProtocolVersion,
  sharedModelSchema,
  openRequestSchema,
} from '../src/index.js'

describe('protocol envelope', () => {
  it('round-trips RPC messages', () => {
    const message = createRpcRequest('harness.api.call', { method: 'session.list', rpcId: 'native-1', payload: {} })
    expect(decodeMessage(encodeMessage(message))).toEqual(message)
  })

  it('advertises the native Harness bridge as closed protocol methods and events', () => {
    expect(rpcMethods).toContain('harness.api.call')
    expect(rpcMethods).toContain('harness.api.transfer.open')
    expect(rpcMethods).toContain('harness.api.stream.open')
    expect(remoteEvents).toContain('harness.api.frame')
    expect(remoteEvents).toContain('harness.api.stream.closed')
  })

  it('keeps Codex as an explicit Remote domain instead of a Harness session method', () => {
    expect(rpcMethods).toContain('codex.app.call')
    expect(rpcMethods).toContain('codex.app.transfer.commit')
    expect(remoteEvents).toContain('codex.app.frame')
    expect(remoteEvents).toContain('codex.app.stream.closed')
    expect(rpcMethods).not.toContain('harness.api.codex')
  })

  it('rejects unsupported protocol versions', () => {
    expect(() => parseRemoteMessage({ v: 2, id: 'x', type: 'rpc.request', timestamp: Date.now(), payload: {} })).toThrow()
  })

  it('rejects timestamps above the safe integer range', () => {
    const message = createRpcRequest('harness.api.call', { method: 'session.list', rpcId: 'native-1', payload: {} })
    expect(() => parseRemoteMessage({ ...message, timestamp: Number.MAX_SAFE_INTEGER + 1 })).toThrow()
  })

  it('selects the default supported hello protocol version when supported is omitted', () => {
    expect(selectProtocolVersion([1])).toBe(1)
  })

  it('negotiates LAN independently from internet P2P', () => {
    expect(selectCapabilities(
      ['transport.lan', 'transport.p2p'],
      ['transport.lan'],
    )).toEqual(['transport.lan'])
  })

  it('carries event metadata and retryable RPC errors', () => {
    expect(createEvent('harness.api.frame', { streamId: 's1', frame: {} }, { seq: 7, sessionId: 's1' })).toMatchObject({
      payload: { seq: 7, sessionId: 's1', event: 'harness.api.frame' },
    })
    expect(createRpcError('r1', 'RATE_LIMITED', 'Busy', undefined, true)).toMatchObject({
      payload: { requestId: 'r1', retryable: true },
    })
    expect(createRpcRequest('harness.api.stream.close', { streamId: 'stream-1' }).payload.method).toBe('harness.api.stream.close')
  })

  it('validates and safely parses structured workspace type descriptions', () => {
    const valid = {
      id: 'codex',
      name: 'CodeX',
      capability: 'codex.appserver.v1',
      available: true,
    }
    expect(remoteWorkspaceTypeDescriptionSchema.parse(valid)).toEqual(valid)

    // Valid transport description with workspaceTypes
    const transportDesc = {
      capabilities: ['transport.relay', 'codex.appserver.v1'],
      workspaceTypes: [valid],
    }
    expect(harnessTransportDescriptionSchema.parse(transportDesc)).toEqual(transportDesc)

    // Robust parsing of malformed workspaceTypes
    expect(parseRemoteWorkspaceTypes(undefined)).toEqual([])
    expect(parseRemoteWorkspaceTypes(null)).toEqual([])
    expect(parseRemoteWorkspaceTypes('not an array')).toEqual([])
    expect(parseRemoteWorkspaceTypes([
      valid,
      { id: 'bad' }, // missing name, capability, available
      { id: 123, name: 'Invalid', capability: 'codex.appserver.v1', available: true },
      null,
      'just a string',
    ])).toEqual([valid])
  })

  it('bounds remote capability collections before validating every child', () => {
    const oversizedCapabilities = Array.from({ length: MAX_REMOTE_CAPABILITY_ENTRIES + 1 }, () => 123)
    for (const parse of [
      () => helloPayloadSchema.parse({
        role: 'client', deviceId: 'client-1', accessToken: 'token-1', protocols: [1],
        capabilities: oversizedCapabilities,
      }),
      () => harnessTransportDescriptionSchema.parse({ capabilities: oversizedCapabilities }),
    ]) {
      try {
        parse()
        throw new Error('expected oversized capabilities to be rejected')
      } catch (error) {
        expect(error).toMatchObject({ issues: expect.arrayContaining([expect.any(Object)]) })
        expect((error as { issues: unknown[] }).issues).toHaveLength(1)
      }
    }

    const oversizedWorkspaceTypes = Array.from({ length: MAX_REMOTE_WORKSPACE_TYPE_ENTRIES + 1 }, () => ({
      id: 'bad', name: 'bad', capability: 'bad', available: true,
    }))
    expect(parseRemoteWorkspaceTypes(oversizedWorkspaceTypes)).toEqual([])
  })

  it('rejects empty reasoningEfforts and unbounded model-share open requests', () => {
    expect(sharedModelSchema.safeParse({
      id: 'p::m',
      provider: 'p',
      model: 'm',
      name: 'M',
      reasoningEfforts: [],
    }).success).toBe(false)

    expect(openRequestSchema.safeParse({
      modelId: 'p::m',
      streamId: 's1',
      messages: [{}],
      temperature: -1,
    }).success).toBe(false)

    expect(openRequestSchema.safeParse({
      modelId: 'p::m',
      streamId: 's1',
      messages: Array.from({ length: 4097 }, () => ({})),
    }).success).toBe(false)

    expect(openRequestSchema.safeParse({
      modelId: 'p::m',
      streamId: 's1',
      messages: [{}],
      tools: Array.from({ length: 513 }, () => ({})),
    }).success).toBe(false)
  })
})
