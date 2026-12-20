import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createNoisePrologue, generateKeyPair, NoiseIkSession } from '@ds-harness-remote/crypto'
import { ControlLease } from '@ds-harness-remote/webrtc'

const { encodeMessageSpy, setRealEncode } = vi.hoisted(() => {
  let realEncode: ((msg: unknown) => Uint8Array) | undefined
  const spy = vi.fn((msg: unknown) => realEncode!(msg))
  return {
    encodeMessageSpy: spy,
    setRealEncode: (fn: (msg: unknown) => Uint8Array) => { realEncode = fn },
  }
})

vi.mock('@ds-harness-remote/protocol', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ds-harness-remote/protocol')>()
  setRealEncode(actual.encodeMessage as (msg: unknown) => Uint8Array)
  return {
    ...actual,
    encodeMessage: (...args: Parameters<typeof actual.encodeMessage>) => encodeMessageSpy(...args),
  }
})

import {
  createEvent,
  createRpcRequest,
  createRpcResponse,
  decodeMessage,
  encodeMessage,
  MAX_SECURE_MESSAGE_BYTES,
  SecureMessageCodec,
  type RemoteMessage,
} from '@ds-harness-remote/protocol'
import type { PublishAcpFrame } from '../src/acp/peer-bridge.js'
import { AcpRemoteGateway } from '../src/acp/gateway.js'
import { CodexPeerBridge, type PublishCodexFrame } from '../src/codex/peer-bridge.js'
import type { CodexRemoteDomain } from '../src/codex/domain.js'
import { ConnectionController } from '../src/connection-controller.js'
import { attachEncodedPublish, type EncodedRemoteMessage } from '../src/encoded-message.js'
import { HarnessRemoteBridge } from '../src/harness-remote-bridge.js'
import type { IdentityStore } from '../src/identity-store.js'
import { SafeLogger } from '../src/logging.js'
import type { RpcRouter } from '../src/rpc-router.js'
import { ServerNoiseChannel } from '../src/server-connection.js'
import type { AuthenticatedPeerChannel } from '../src/types.js'
import type { LocalTypertGateway } from '../src/typert-gateway-contract.js'

const silentLogger = () => new SafeLogger({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} })

function createNoiseChannelPair(connectionId: string) {
  const hostKeys = generateKeyPair()
  const clientKeys = generateKeyPair()
  const prologue = createNoisePrologue(connectionId, 'host-1', 'client-1')
  const initiator = new NoiseIkSession({
    role: 'initiator',
    localPrivateKey: clientKeys.privateKey,
    localPublicKey: clientKeys.publicKey,
    remotePublicKey: hostKeys.publicKey,
    prologue,
  })
  const responder = new NoiseIkSession({
    role: 'responder',
    localPrivateKey: hostKeys.privateKey,
    localPublicKey: hostKeys.publicKey,
    remotePublicKey: clientKeys.publicKey,
    prologue,
  })
  responder.readHandshake(initiator.writeHandshake())
  initiator.readHandshake(responder.writeHandshake())

  const incomingCodec = new SecureMessageCodec()
  const decoded: RemoteMessage[] = []
  const lease = new ControlLease(connectionId, 'ticket-1', () => {}, () => {})
  lease.start()

  const channel = new ServerNoiseChannel(
    {
      connectionId,
      membershipId: 'mem-1',
      peer: {
        deviceId: 'client-1',
        name: 'Client',
        platform: 'web',
        publicKey: clientKeys.publicKey,
        fingerprint: 'CLIENT',
        trustedAt: 1,
        membershipId: 'mem-1',
      },
      preferredTransports: ['relay'],
      noise: responder,
      transport: 'relay',
      lease,
    },
    async (ciphertext) => {
      const plaintext = incomingCodec.decode(initiator.decrypt(ciphertext))
      if (plaintext !== undefined) decoded.push(decodeMessage(plaintext))
    },
    async () => {},
    'Relay',
  )

  let incomingHandler: ((msg: RemoteMessage) => void) | undefined
  const wrappedChannel: AuthenticatedPeerChannel = {
    security: channel.security,
    peerDeviceId: channel.peerDeviceId,
    peerIdentityKey: channel.peerIdentityKey,
    mode: channel.mode,
    maxSecureMessageBytes: channel.maxSecureMessageBytes,
    send: message => channel.send(message),
    sendEncoded: (message, encoded) => channel.sendEncoded(message, encoded),
    onMessage: (handler) => {
      incomingHandler = handler
      return () => { incomingHandler = undefined }
    },
    close: code => channel.close(code),
  }

  return {
    channel,
    wrappedChannel,
    decoded,
    pushIncoming: (msg: RemoteMessage) => incomingHandler!(msg),
    dispose: () => lease.stop(),
  }
}

function createController(response?: RemoteMessage) {
  return new ConnectionController(
    { isTrusted: () => true } as unknown as IdentityStore,
    () => ({
      handle: vi.fn(async () => response),
      closePeerStreams: vi.fn(async () => undefined),
    }) as unknown as RpcRouter,
  )
}

function setupAcpSession(channel: ServerNoiseChannel, connectionId: string, sessionId: string, maxBytes: number) {
  const gateway = new AcpRemoteGateway({ enabled: true, backends: [] }, silentLogger())
  const deliveredEncoded: EncodedRemoteMessage[] = []
  const publish: PublishAcpFrame = attachEncodedPublish(
    async (event, data) => { await channel.send(createEvent(event, data)) },
    async (_event, _data, encoded) => {
      deliveredEncoded.push(encoded)
      await channel.sendEncoded(encoded.message, encoded.bytes)
    },
  )
  const peer = gateway.createPeer({ connectionId, peerDeviceId: 'client-1', maxSecureMessageBytes: () => maxBytes }, publish)!
  const internal = gateway as unknown as {
    sessionOwners: Map<string, string>
    turnCatchUp: Map<string, Array<{ method: string; params: unknown }>>
    publishToSession: (id: string, frame: { method: string; params: unknown }) => Promise<void>
  }
  internal.sessionOwners.set(sessionId, connectionId)
  internal.turnCatchUp.set(sessionId, [])
  ;(peer as unknown as { streams: Map<string, { sessionId: string; token: symbol }> }).streams.set(`stream-${sessionId}`, {
    sessionId,
    token: Symbol('stream'),
  })
  return {
    peer,
    deliveredEncoded,
    turnCatchUp: internal.turnCatchUp,
    publishToSession: (frame: { method: string; params: unknown }) => internal.publishToSession(sessionId, frame),
  }
}

describe('single encodeMessage reuse on Host hot paths', () => {
  beforeEach(() => {
    encodeMessageSpy.mockClear()
  })

  it('encodes an RPC response once and keeps RESPONSE_TOO_LARGE fail-closed', async () => {
    const okPair = createNoiseChannelPair('conn-rpc')
    const oversizedPair = createNoiseChannelPair('conn-oversized')
    try {
      const req1 = createRpcRequest('harness.api.call', { endpoint: 'session/list', payload: { args: {} } })
      const res1 = createRpcResponse(req1.id, { ok: true, items: ['a', 'b'] })
      await createController(res1).accept(okPair.wrappedChannel)
      encodeMessageSpy.mockClear()
      okPair.pushIncoming(req1)
      await vi.waitFor(() => { expect(okPair.decoded).toHaveLength(1) })
      expect(okPair.decoded[0]).toEqual(res1)
      expect(encodeMessageSpy).toHaveBeenCalledTimes(1)

      const req2 = createRpcRequest('harness.api.call', { endpoint: 'session/page', payload: { args: {} } })
      const res2 = createRpcResponse(req2.id, { blob: 'x'.repeat(MAX_SECURE_MESSAGE_BYTES + 128) })
      const sendEncodedSpy = vi.spyOn(oversizedPair.channel, 'sendEncoded')
      await createController(res2).accept(oversizedPair.wrappedChannel)
      oversizedPair.pushIncoming(req2)
      await vi.waitFor(() => { expect(oversizedPair.decoded).toHaveLength(1) })
      expect(oversizedPair.decoded[0]).toMatchObject({ type: 'rpc.error', payload: { code: 'RESPONSE_TOO_LARGE' } })
      expect(sendEncodedSpy).toHaveBeenCalledTimes(1)
      expect(sendEncodedSpy.mock.calls[0]![0]).toMatchObject({ type: 'rpc.error' })
    } finally {
      okPair.dispose()
      oversizedPair.dispose()
    }
  })

  it('encodes broadcast events once across multiple connected channels', async () => {
    const first = createNoiseChannelPair('conn-b1')
    const second = createNoiseChannelPair('conn-b2')
    try {
      const firstSpy = vi.spyOn(first.channel, 'sendEncoded')
      const secondSpy = vi.spyOn(second.channel, 'sendEncoded')
      const controller = createController()
      await controller.accept(first.channel)
      await controller.accept(second.channel)

      encodeMessageSpy.mockClear()
      const event = createEvent('attention.follow.event', { items: [] })
      await controller.send(event)
      expect(encodeMessageSpy).toHaveBeenCalledTimes(1)
      expect(firstSpy.mock.calls[0]![1]).toBe(secondSpy.mock.calls[0]![1])
      expect(first.decoded[0]).toEqual(event)
      expect(second.decoded[0]).toEqual(event)
    } finally {
      first.dispose()
      second.dispose()
    }
  })

  it('encodes Harness stream frames once over ServerNoiseChannel', async () => {
    const { channel, decoded, dispose } = createNoiseChannelPair('conn-harness')
    try {
      const gateway: LocalTypertGateway = {
        supportsCarrier: true,
        invoke: vi.fn(),
        dispatch: vi.fn(),
        open: vi.fn(async () => ({ async *[Symbol.asyncIterator]() { yield { type: 'delta', text: 'hello' } } })),
        failure: error => ({ code: 'INTERNAL_ERROR', message: String(error), details: {} }),
      }
      const publish = attachEncodedPublish<'harness.remote.frame' | 'harness.remote.stream.closed', unknown>(
        async (event, data) => { await channel.send(createEvent(event, data)) },
        async (_event, _data, encoded) => { await channel.sendEncoded(encoded.message, encoded.bytes) },
      )
      encodeMessageSpy.mockClear()
      await new HarnessRemoteBridge(gateway, publish).openStream({
        streamId: 'stream-1',
        endpoint: 'session/follow',
        payload: { args: { sessionId: 'sess-1' } },
      })
      await vi.waitFor(() => { expect(decoded).toHaveLength(2) })
      expect(decoded[0]).toMatchObject({ payload: { event: 'harness.remote.frame', data: { value: { type: 'delta', text: 'hello' } } } })
      // 1 encode for harness.remote.frame + 1 encode for harness.remote.stream.closed
      expect(encodeMessageSpy).toHaveBeenCalledTimes(2)
    } finally {
      dispose()
    }
  })

  it('encodes Codex stream frames and image fragments once', async () => {
    const { channel, decoded, dispose } = createNoiseChannelPair('conn-codex')
    try {
      const publish: PublishCodexFrame = attachEncodedPublish(
        async (event, data) => { await channel.send(createEvent(event, data)) },
        async (_event, _data, encoded) => { await channel.sendEncoded(encoded.message, encoded.bytes) },
      )
      const peer = new CodexPeerBridge(
        { releaseThread: vi.fn(async () => undefined) } as unknown as CodexRemoteDomain,
        { connectionId: 'conn-codex', peerDeviceId: 'client-1', maxSecureMessageBytes: () => channel.maxSecureMessageBytes },
        publish,
      )
      ;(peer as unknown as { streams: Map<string, string> }).streams.set('stream-codex', 'thread-1')

      encodeMessageSpy.mockClear()
      await peer.publishInbound('thread-1', { method: 'item/agentMessage/delta', params: { delta: 'hi' } })
      expect(decoded).toHaveLength(1)
      expect(encodeMessageSpy).toHaveBeenCalledTimes(1)

      const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB' + 'A'.repeat(MAX_SECURE_MESSAGE_BYTES)
      encodeMessageSpy.mockClear()
      await peer.publishInbound('thread-1', { method: 'item/completed', params: { threadId: 'thread-1', item: { type: 'imageGeneration', result: data } } })
      const fragmentCount = decoded.length - 1
      expect(fragmentCount).toBeGreaterThan(1)
      // Initial frame check (1) + image envelope measurement (1) + 1 encode per fragment
      expect(encodeMessageSpy).toHaveBeenCalledTimes(2 + fragmentCount)
    } finally {
      dispose()
    }
  })

  it('encodes live ACP frames once and re-checks exact replay envelope within the 24-byte boundary', async () => {
    const normal = createNoiseChannelPair('conn-acp')
    const boundary = createNoiseChannelPair('conn-acp-bound')
    try {
      const session1 = setupAcpSession(normal.channel, 'conn-acp', 'cursor:s1', normal.channel.maxSecureMessageBytes)
      encodeMessageSpy.mockClear()
      await session1.publishToSession({
        method: 'session/update',
        params: { sessionId: 'cursor:s1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } } },
      })
      expect(normal.decoded).toEqual([session1.deliveredEncoded[0]!.message])
      expect(encodeMessageSpy).toHaveBeenCalledTimes(1)

      const maxBytes = 512
      const session2 = setupAcpSession(boundary.channel, 'conn-acp-bound', 'cursor:s2', maxBytes)
      const makeFrame = (text: string) => ({
        method: 'session/update',
        params: { sessionId: 'cursor:s2', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
      })
      const pad = maxBytes - session2.peer.prepareInbound('cursor:s2', makeFrame('')).encoded.bytes.byteLength - 4
      encodeMessageSpy.mockClear()
      await session2.publishToSession(makeFrame('a'.repeat(pad)))
      expect(boundary.decoded).toHaveLength(1)
      expect(session2.turnCatchUp.get('cursor:s2')).toHaveLength(0)
      expect(encodeMessageSpy).toHaveBeenCalledTimes(2)
    } finally {
      normal.dispose()
      boundary.dispose()
    }
  })

  it('rejects ServerNoiseChannel.sendEncoded fail-closed after channel close', async () => {
    const { channel, dispose } = createNoiseChannelPair('conn-closed')
    try {
      const msg = createEvent('attention.follow.event', { items: [] })
      const bytes = encodeMessage(msg)
      await channel.close('TEST_CLOSED')
      await expect(channel.sendEncoded(msg, bytes)).rejects.toThrow('secure channel is closed')
    } finally {
      dispose()
    }
  })
})
