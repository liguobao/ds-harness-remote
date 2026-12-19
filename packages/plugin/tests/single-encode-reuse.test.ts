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
import { SafeLogger } from '../src/logging.js'
import type { IdentityStore } from '../src/identity-store.js'
import type { RpcRouter } from '../src/rpc-router.js'
import { ServerNoiseChannel } from '../src/server-connection.js'
import type { AuthenticatedPeerChannel } from '../src/types.js'
import type { LocalTypertGateway } from '../src/typert-gateway-contract.js'

function createNoiseChannelPair(connectionId = 'conn-encode') {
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

  return {
    channel,
    decoded,
    dispose: () => lease.stop(),
  }
}

describe('single encodeMessage reuse on Host hot paths', () => {
  beforeEach(() => {
    encodeMessageSpy.mockClear()
  })

  it('encodes an RPC response once across ConnectionController and ServerNoiseChannel', async () => {
    const { channel, decoded, dispose } = createNoiseChannelPair('conn-rpc')
    try {
      const request = createRpcRequest('harness.api.call', { endpoint: 'session/list', payload: { args: {} } })
      const response = createRpcResponse(request.id, { ok: true, items: ['a', 'b'] })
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
      const controller = new ConnectionController(
        { isTrusted: () => true } as unknown as IdentityStore,
        () => ({
          handle: vi.fn(async () => response),
          closePeerStreams: vi.fn(async () => undefined),
        }) as unknown as RpcRouter,
      )
      await controller.accept(wrappedChannel)

      encodeMessageSpy.mockClear()
      incomingHandler!(request)
      await vi.waitFor(() => {
        expect(decoded).toHaveLength(1)
      })
      expect(decoded[0]).toEqual(response)
      expect(encodeMessageSpy).toHaveBeenCalledTimes(1)
    } finally {
      dispose()
    }
  })

  it('keeps RESPONSE_TOO_LARGE fail-closed without sending the oversized response', async () => {
    const { channel, decoded, dispose } = createNoiseChannelPair('conn-oversized')
    try {
      const request = createRpcRequest('harness.api.call', { endpoint: 'session/page', payload: { args: {} } })
      const oversized = createRpcResponse(request.id, { blob: 'x'.repeat(MAX_SECURE_MESSAGE_BYTES + 128) })
      let incomingHandler: ((msg: RemoteMessage) => void) | undefined
      const sendEncodedSpy = vi.spyOn(channel, 'sendEncoded')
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
      const controller = new ConnectionController(
        { isTrusted: () => true } as unknown as IdentityStore,
        () => ({
          handle: vi.fn(async () => oversized),
          closePeerStreams: vi.fn(async () => undefined),
        }) as unknown as RpcRouter,
      )
      await controller.accept(wrappedChannel)

      incomingHandler!(request)
      await vi.waitFor(() => {
        expect(decoded).toHaveLength(1)
      })
      expect(decoded[0]).toMatchObject({
        type: 'rpc.error',
        payload: { code: 'RESPONSE_TOO_LARGE' },
      })
      expect(sendEncodedSpy).toHaveBeenCalledTimes(1)
      expect(sendEncodedSpy.mock.calls[0]![0]).toMatchObject({ type: 'rpc.error' })
    } finally {
      dispose()
    }
  })

  it('encodes broadcast events once across multiple connected channels', async () => {
    const first = createNoiseChannelPair('conn-b1')
    const second = createNoiseChannelPair('conn-b2')
    try {
      const firstSpy = vi.spyOn(first.channel, 'sendEncoded')
      const secondSpy = vi.spyOn(second.channel, 'sendEncoded')
      const controller = new ConnectionController(
        { isTrusted: () => true } as unknown as IdentityStore,
        () => ({
          handle: vi.fn(),
          closePeerStreams: vi.fn(async () => undefined),
        }) as unknown as RpcRouter,
      )
      await controller.accept(first.channel)
      await controller.accept(second.channel)

      encodeMessageSpy.mockClear()
      const event = createEvent('attention.follow.event', { items: [] })
      await controller.send(event)

      expect(encodeMessageSpy).toHaveBeenCalledTimes(1)
      expect(firstSpy).toHaveBeenCalledTimes(1)
      expect(secondSpy).toHaveBeenCalledTimes(1)
      expect(firstSpy.mock.calls[0]![1]).toBe(secondSpy.mock.calls[0]![1])
      expect(first.decoded[0]).toEqual(event)
      expect(second.decoded[0]).toEqual(event)
    } finally {
      first.dispose()
      second.dispose()
    }
  })

  it('encodes Harness stream frames once when publishing over ServerNoiseChannel', async () => {
    const { channel, decoded, dispose } = createNoiseChannelPair('conn-harness')
    try {
      const gateway: LocalTypertGateway = {
        supportsCarrier: true,
        invoke: vi.fn(),
        dispatch: vi.fn(),
        open: vi.fn(async () => ({
          async *[Symbol.asyncIterator]() {
            yield { type: 'delta', text: 'hello' }
          },
        })),
        failure: error => ({ code: 'INTERNAL_ERROR', message: String(error), details: {} }),
      }
      const publish = attachEncodedPublish<'harness.remote.frame' | 'harness.remote.stream.closed', unknown>(
        async (event, data) => { await channel.send(createEvent(event, data)) },
        async (_event, _data, encoded) => { await channel.sendEncoded(encoded.message, encoded.bytes) },
      )
      const bridge = new HarnessRemoteBridge(gateway, publish)

      encodeMessageSpy.mockClear()
      await bridge.openStream({
        streamId: 'stream-1',
        endpoint: 'session/follow',
        payload: { args: { sessionId: 'sess-1' } },
      })
      await vi.waitFor(() => {
        expect(decoded).toHaveLength(2)
      })
      expect(decoded[0]).toMatchObject({
        type: 'event',
        payload: {
          event: 'harness.remote.frame',
          data: { streamId: 'stream-1', hasValue: true, value: { type: 'delta', text: 'hello' } },
        },
      })
      // 1 encode for harness.remote.frame + 1 encode for harness.remote.stream.closed
      expect(encodeMessageSpy).toHaveBeenCalledTimes(2)
    } finally {
      dispose()
    }
  })

  it('encodes Codex stream frames and image fragments once through attachEncodedPublish', async () => {
    const { channel, decoded, dispose } = createNoiseChannelPair('conn-codex')
    try {
      const domain = {
        openStream: vi.fn(async () => undefined),
        releaseThread: vi.fn(async () => undefined),
      } as unknown as CodexRemoteDomain
      const publish: PublishCodexFrame = attachEncodedPublish(
        async (event, data) => { await channel.send(createEvent(event, data)) },
        async (_event, _data, encoded) => { await channel.sendEncoded(encoded.message, encoded.bytes) },
      )
      const peer = new CodexPeerBridge(
        domain,
        { connectionId: 'conn-codex', peerDeviceId: 'client-1', maxSecureMessageBytes: () => channel.maxSecureMessageBytes },
        publish,
      )
      const streams = (peer as unknown as { streams: Map<string, string> }).streams
      streams.set('stream-codex', 'thread-1')

      encodeMessageSpy.mockClear()
      await peer.publishInbound('thread-1', { method: 'item/agentMessage/delta', params: { delta: 'hi' } })
      expect(decoded).toHaveLength(1)
      expect(encodeMessageSpy).toHaveBeenCalledTimes(1)

      // Oversized image notification: envelope check (1) + initial size check (1) + 1 encode per emitted fragment
      const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB' + 'A'.repeat(MAX_SECURE_MESSAGE_BYTES)
      encodeMessageSpy.mockClear()
      await peer.publishInbound('thread-1', {
        method: 'item/completed',
        params: { threadId: 'thread-1', item: { type: 'imageGeneration', result: data } },
      })
      const fragmentCount = decoded.length - 1
      expect(fragmentCount).toBeGreaterThan(1)
      // Initial single-frame attempt (1) + image envelope measurement (1) + 1 encode per fragment (reused on send)
      expect(encodeMessageSpy).toHaveBeenCalledTimes(2 + fragmentCount)
    } finally {
      dispose()
    }
  })

  it('encodes live ACP frames once from AcpRemoteGateway through ServerNoiseChannel', async () => {
    const { channel, decoded, dispose } = createNoiseChannelPair('conn-acp')
    try {
      const gateway = new AcpRemoteGateway({ enabled: true, backends: [] }, new SafeLogger({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }))
      const deliveredEncoded: EncodedRemoteMessage[] = []
      const publish: PublishAcpFrame = attachEncodedPublish(
        async (event, data) => { await channel.send(createEvent(event, data)) },
        async (_event, _data, encoded) => {
          deliveredEncoded.push(encoded)
          await channel.sendEncoded(encoded.message, encoded.bytes)
        },
      )
      const peer = gateway.createPeer(
        { connectionId: 'conn-acp', peerDeviceId: 'client-1', maxSecureMessageBytes: () => channel.maxSecureMessageBytes },
        publish,
      )!
      const sessionOwners = (gateway as unknown as { sessionOwners: Map<string, string> }).sessionOwners
      sessionOwners.set('cursor:s1', 'conn-acp')
      const streams = (peer as unknown as { streams: Map<string, { sessionId: string; token: symbol }> }).streams
      streams.set('stream-acp', { sessionId: 'cursor:s1', token: Symbol('stream') })

      encodeMessageSpy.mockClear()
      const publishToSession = (gateway as unknown as {
        publishToSession: (sessionId: string, frame: { method: string; params: unknown }) => Promise<void>
      }).publishToSession.bind(gateway)
      await publishToSession('cursor:s1', {
        method: 'session/update',
        params: { sessionId: 'cursor:s1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } } },
      })

      expect(decoded).toHaveLength(1)
      expect(deliveredEncoded).toHaveLength(1)
      expect(encodeMessageSpy).toHaveBeenCalledTimes(1)
      expect(decoded[0]).toEqual(deliveredEncoded[0]!.message)
    } finally {
      dispose()
    }
  })

  it('re-checks exact ACP replay envelope within the 24-byte boundary window', async () => {
    const { channel, decoded, dispose } = createNoiseChannelPair('conn-acp-boundary')
    try {
      const gateway = new AcpRemoteGateway({ enabled: true, backends: [] }, new SafeLogger({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }))
      const maxBytes = 512
      const publish: PublishAcpFrame = attachEncodedPublish(
        async (event, data) => { await channel.send(createEvent(event, data)) },
        async (_event, _data, encoded) => { await channel.sendEncoded(encoded.message, encoded.bytes) },
      )
      const peer = gateway.createPeer(
        { connectionId: 'conn-acp-boundary', peerDeviceId: 'client-1', maxSecureMessageBytes: () => maxBytes },
        publish,
      )!
      const sessionOwners = (gateway as unknown as { sessionOwners: Map<string, string> }).sessionOwners
      const turnCatchUp = (gateway as unknown as { turnCatchUp: Map<string, Array<{ method: string; params: unknown }>> }).turnCatchUp
      sessionOwners.set('cursor:s-bound', 'conn-acp-boundary')
      turnCatchUp.set('cursor:s-bound', [])
      const streams = (peer as unknown as { streams: Map<string, { sessionId: string; token: symbol }> }).streams
      streams.set('stream-acp-bound', { sessionId: 'cursor:s-bound', token: Symbol('stream') })

      // Construct a frame whose live event fits within maxBytes (512B) but whose
      // replay envelope (adding `,"replayed":true`, +16B) exceeds maxBytes.
      const baseFrame = (text: string) => ({
        method: 'session/update',
        params: { sessionId: 'cursor:s-bound', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
      })
      const baseBytes = peer.prepareInbound('cursor:s-bound', baseFrame('')).encoded.bytes.byteLength
      const padLength = maxBytes - baseBytes - 4
      const boundaryFrame = baseFrame('a'.repeat(padLength))

      encodeMessageSpy.mockClear()
      const publishToSession = (gateway as unknown as {
        publishToSession: (sessionId: string, frame: { method: string; params: unknown }) => Promise<void>
      }).publishToSession.bind(gateway)
      await publishToSession('cursor:s-bound', boundaryFrame)

      // Live frame still delivers (fits under 512B), but exact replay check marks
      // it oversized so it is excluded from turnCatchUp.
      expect(decoded).toHaveLength(1)
      expect(turnCatchUp.get('cursor:s-bound')).toHaveLength(0)
      expect(encodeMessageSpy).toHaveBeenCalledTimes(2)
    } finally {
      dispose()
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
