import { ControlLease } from '@ds-harness-remote/webrtc'
import { runScenarios, scenarioName } from '../../../scripts/test-scenarios.mjs'
import { NoiseIkSession, createNoisePrologue, generateKeyPair, toBase64Url } from '@ds-harness-remote/crypto'
import { createControlFrame, createEvent, createRpcRequest, createRpcResponse, decodeMessage, encodeMessage, SecureMessageCodec, type RemoteMessage } from '@ds-harness-remote/protocol'
import { describe, expect, it, vi } from 'vitest'
import { ConnectionController } from '../src/connection-controller.js'
import type { RpcRouter } from '../src/rpc-router.js'
import type { ResolvedConfig } from '../src/config.js'
import type { HostIdentity, IdentityStore, TrustedPeer } from '../src/identity-store.js'
import { SafeLogger } from '../src/logging.js'
import { ServerApiError, HostServerApi } from '../src/server-api.js'
import { HostServerConnection, resolveWebRtcNegotiateTimeoutMs, ServerNoiseChannel } from '../src/server-connection.js'
import { filterSessionListProjections } from '../src/session-list-cache.js'
import type { AuthenticatedPeerChannel } from '../src/types.js'
import { PLUGIN_VERSION } from '../src/version.js'
import { ServerCredentialStore } from '../src/server-credentials.js'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RtcDataChannelTransport, type RtcPeerConnectionFactory } from '@ds-harness-remote/webrtc'
import {
  buildExternalNativeRtcFactory,
  disableExternalNativeRtc,
  isExternalNativeRtcDisabled,
  resetExternalNativeRtcCacheForTests,
} from '../src/native-rtc-helper.js'
import {
  loadWeriftFactory,
  wrapNativeRuntimeFallbackFactory,
} from '../src/werift-rtc.js'

class FakeWebSocket {
  readyState = 0
  sent: string[] = []
  onopen: ((event: unknown) => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  onclose: ((event: { code: number; reason: string }) => void) | null = null
  onSend?: (frame: unknown) => void

  open(): void { this.readyState = 1; this.onopen?.({}) }
  receive(frame: unknown): void { this.onmessage?.({ data: JSON.stringify(frame) }) }
  send(data: string): void {
    this.sent.push(data)
    this.onSend?.(JSON.parse(data))
  }
  close(code = 1000, reason = ''): void { this.readyState = 3; this.onclose?.({ code, reason }) }
}

describe('HostServerConnection', () => {
  it('limits only the cached reconnect upgrade and keeps bounded exponential jitter before rediscovery', async () => {
    vi.useFakeTimers()
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const sockets: FakeWebSocket[] = []
    const origin = 'https://gateway.example'
    const api = {
      baseUrl: 'https://server.example',
      discoverHostGateway: vi.fn()
        .mockResolvedValueOnce({ origin, source: 'cache' })
        .mockResolvedValueOnce({ origin, source: 'cache' })
        .mockResolvedValue({ origin, source: 'discovery' }),
      forgetHostGateway: vi.fn(async () => {}),
      authenticate: async () => ({ accessToken: 'token' }),
    }
    const server = new HostServerConnection(
      { ...config(), reconnect: { enabled: true, initialDelayMs: 4_000, maxDelayMs: 30_000, jitter: 0 } },
      { schemaVersion: 1, deviceId: 'host', name: 'Host', fingerprint: 'HOST', ...generateKeyPair() },
      {} as IdentityStore, api as unknown as HostServerApi,
      { close: async () => {} } as unknown as ConnectionController, logger(),
      () => { const socket = new FakeWebSocket(); sockets.push(socket); return socket },
    )
    try {
      server.start()
      await vi.advanceTimersByTimeAsync(29_999)
      sockets[0]!.open()
      sockets[0]!.receive(createControlFrame('hello.ack', helloAck('before-loss')))
      await vi.advanceTimersByTimeAsync(0)
      expect(server.isOnline()).toBe(true)
      sockets[0]!.close(1006)
      await vi.advanceTimersByTimeAsync(2_999)
      expect(sockets).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(sockets).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(9_999)
      expect(api.forgetHostGateway).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(api.forgetHostGateway).toHaveBeenCalledOnce()
      expect(sockets[1]!.readyState).toBe(3)
      await vi.advanceTimersByTimeAsync(5_999)
      expect(api.discoverHostGateway).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1)
      expect(sockets).toHaveLength(3)
      // A fresh assignment may point at the same origin. Its normal budget still applies.
      await vi.advanceTimersByTimeAsync(29_999)
      expect(sockets[2]!.readyState).toBe(0)
      sockets[2]!.open()
      sockets[2]!.receive(createControlFrame('hello.ack', helloAck('after-loss')))
      await vi.advanceTimersByTimeAsync(0)
      expect(server.isOnline()).toBe(true)
    } finally { await server.stop(); random.mockRestore(); vi.useRealTimers() }
  })

  it('invalidates a failed gateway without mistaking authentication or limits for routing failures', async () => {
    await runScenarios([
      { name: 'HTTP 503', status: 503, forget: true },
      { name: 'HTTP 429', status: 429, forget: false },
      { name: 'explicit redirect', code: 1013, reason: 'rediscover gateway', forget: true },
      { name: 'hello rate limit', code: 4007, forget: false },
      { name: 'credential refresh', code: 4002, forget: false },
      { name: 'replaced', code: 4003, forget: false },
      { name: 'unsupported version', code: 4011, forget: false },
    ].map(row => ({ name: row.name, run: async () => {
      vi.useFakeTimers()
      const socket = new FakeWebSocket()
      const api = {
        baseUrl: 'https://server.example', discoverHostGateway: async () => undefined,
        authenticate: async () => ({ accessToken: 'token' }),
        refreshCredentials: vi.fn(async () => {}), forgetHostGateway: vi.fn(async () => {}),
      }
      const server = new HostServerConnection(
        config(), { schemaVersion: 1, deviceId: 'host', name: 'Host', fingerprint: 'HOST', ...generateKeyPair() },
        {} as IdentityStore, api as unknown as HostServerApi,
        { close: async () => {} } as unknown as ConnectionController, logger(), () => socket,
      )
      try {
        server.start()
        await vi.advanceTimersByTimeAsync(0)
        if (row.status) socket.onerror?.({ error: new Error('Unexpected server response: ' + row.status) })
        else { socket.open(); socket.close(row.code, row.reason) }
        await vi.advanceTimersByTimeAsync(0)
        expect(api.forgetHostGateway).toHaveBeenCalledTimes(row.forget ? 1 : 0)
        expect(api.refreshCredentials).toHaveBeenCalledTimes(row.code === 4002 ? 1 : 0)
      } finally { await server.stop(); vi.useRealTimers() }
    } })))
  })

  it('rediscovers before reconnecting and follows a changed assignment with the same identity', async () => {
    const primary = 'https://test-dsh.r2049.cn'
    const discover = vi.fn().mockResolvedValueOnce({ origin: 'https://test-pro.r2049.cn', source: 'cache' }).mockResolvedValueOnce(undefined)
    const forgetHostGateway = vi.fn(async () => {})
    const api = { baseUrl: primary, forgetHostGateway, discoverHostGateway: discover, authenticate: async () => ({ accessToken: 'token' }) }
    const sockets: FakeWebSocket[] = []
    const open = vi.fn((_url: string) => { const socket = new FakeWebSocket(); sockets.push(socket); return socket })
    const identity = { deviceId: 'host', name: 'Host', ...generateKeyPair() } as HostIdentity
    const server = new HostServerConnection({ ...config(), reconnect: { enabled: true, maxDelayMs: 1, initialDelayMs: 1, jitter: 0 } },
      identity, {} as IdentityStore, api as unknown as HostServerApi, { close: async () => {} } as unknown as ConnectionController, logger(), open)
    try {
      server.start()
      await vi.waitFor(() => expect(sockets).toHaveLength(1))
      sockets[0]!.open()
      sockets[0]!.receive(createControlFrame('hello.ack', helloAck('before-handoff')))
      await vi.waitFor(() => expect(server.isOnline()).toBe(true))
      sockets[0]!.close(1013, 'rediscover gateway')
      await vi.waitFor(() => expect(sockets).toHaveLength(2))
      expect(open.mock.calls.map(([url]) => url)).toEqual([
        'wss://test-pro.r2049.cn/ws/v1/connect', 'wss://test-dsh.r2049.cn/ws/v1/connect',
      ])
      expect(discover.mock.calls).toEqual([[identity], [identity]])
      expect(forgetHostGateway).toHaveBeenCalledTimes(1)
    } finally { await server.stop() }
  })

  it('pauses on an unsupported credential lock and reconnects on explicit request after repair', async () => {
    vi.useFakeTimers()
    const socket = new FakeWebSocket()
    const createSocket = vi.fn(() => socket)
    const authenticate = vi.fn()
      .mockRejectedValueOnce(new ServerApiError('SERVER_CREDENTIALS_LOCK_UNSUPPORTED', 'hard links unavailable', false))
      .mockResolvedValue({ accessToken: 'test-token' })
    const options = config()
    options.reconnect.enabled = true
    const server = new HostServerConnection(options,
      { schemaVersion: 1, deviceId: 'host-1', name: 'Host', fingerprint: 'HOST', ...generateKeyPair() },
      {} as IdentityStore, { baseUrl: 'https://remote.test', forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined, authenticate } as unknown as HostServerApi,
      { close: async () => {} } as unknown as ConnectionController, logger(), createSocket)
    try {
      server.start()
      await vi.advanceTimersByTimeAsync(options.reconnect.maxDelayMs + 1)
      expect(authenticate).toHaveBeenCalledTimes(1)
      expect(createSocket).not.toHaveBeenCalled()
      expect(server.lastError()).toBe('SERVER_CREDENTIALS_LOCK_UNSUPPORTED')
      expect(server.isReconnecting()).toBe(false)
      server.reconnect()
      await vi.advanceTimersByTimeAsync(0)
      expect(createSocket).toHaveBeenCalledTimes(1)
      socket.open()
      socket.receive(createControlFrame('hello.ack', helloAck('control-repaired')))
      await vi.advanceTimersByTimeAsync(0)
      expect(server.isOnline()).toBe(true)
      expect(server.lastError()).toBeUndefined()
    } finally {
      try { await server.stop() } finally { vi.useRealTimers() }
    }
  })

  it('starts the hello timeout after the WebSocket upgrade completes', async () => {
    vi.useFakeTimers()
    const socket = new FakeWebSocket()
    const api = {
      baseUrl: 'https://remote.test',
      forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined,
      authenticate: async () => ({ accessToken: 'test-token' }),
    } as unknown as HostServerApi
    const server = new HostServerConnection(
      config(),
      { schemaVersion: 1, deviceId: 'host-1', name: 'Host', fingerprint: 'HOST',
        ...generateKeyPair(new Uint8Array(32).fill(51)) },
      { trustedPeer: () => undefined } as unknown as IdentityStore,
      api,
      { close: async () => {} } as unknown as ConnectionController,
      logger(),
      () => socket,
    )
    try {
      server.start()
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(15_000)
      expect(socket.readyState).toBe(0)

      socket.open()
      socket.receive(createControlFrame('hello.ack', helloAck('control-1')))
      await vi.advanceTimersByTimeAsync(0)
      expect(server.isOnline()).toBe(true)
    } finally {
      try {
        await server.stop()
        expect(vi.getTimerCount()).toBe(0)
      } finally { vi.useRealTimers(); vi.restoreAllMocks() }
    }
  })

  it('respects bounded Server RTC fallback hints and filters invalid or extreme values', async () => {
    for (const invalid of [undefined, null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, 3000.5, '3000']) {
      expect(resolveWebRtcNegotiateTimeoutMs(invalid)).toBe(12_000)
    }
    expect(resolveWebRtcNegotiateTimeoutMs(1)).toBe(2_000)
    expect(resolveWebRtcNegotiateTimeoutMs(1_999)).toBe(2_000)
    expect(resolveWebRtcNegotiateTimeoutMs(3_000)).toBe(3_000)
    expect(resolveWebRtcNegotiateTimeoutMs(60_000)).toBe(60_000)
    expect(resolveWebRtcNegotiateTimeoutMs(60_001)).toBe(60_000)

    await runScenarios([
      { name: 'twenty-second Server', timeout: 20_000, expected: 20_000 },
      { name: 'legacy Server without timeout', timeout: undefined, expected: 12_000 },
      { name: 'no-TURN Server short budget', timeout: 3_000, expected: 3_000 },
      { name: 'eight-second Server budget', timeout: 8_000, expected: 8_000 },
      { name: 'tiny Server budget clamped to minimum', timeout: 500, expected: 2_000 },
      { name: 'excessive Server budget clamped to ceiling', timeout: 120_000, expected: 60_000 },
    ].map(row => ({ name: row.name, run: async () => {
      vi.useFakeTimers()
      const hostKeys = generateKeyPair(new Uint8Array(32).fill(51))
      const clientKeys = generateKeyPair(new Uint8Array(32).fill(52))
      const peer = { deviceId: 'client-1', name: 'Client', platform: 'linux', publicKey: clientKeys.publicKey,
        fingerprint: 'CLIENT', membershipId: 'member', trustedAt: 1 }
      const socket = new FakeWebSocket()
      const pc = { connectionState: 'new', iceConnectionState: 'new', iceGatheringState: 'new',
        setRemoteDescription: async () => {}, createAnswer: async () => ({ type: 'answer', sdp: 'answer' }),
        setLocalDescription: async () => {}, getStats: async () => [], close: vi.fn() }
      const server = new HostServerConnection({ ...config(), forceRelay: false },
        { schemaVersion: 1, deviceId: 'host-1', name: 'Host', fingerprint: 'HOST', ...hostKeys },
        { trustedPeer: () => peer } as unknown as IdentityStore,
        { baseUrl: 'https://remote.test', forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined, authenticate: async () => ({ accessToken: 'test-token' }),
          deviceFor: async () => ({ ...peer, role: 'client', identityKey: clientKeys.publicKey }),
          turnCredentials: async () => [],
        } as unknown as HostServerApi,
        { close: async () => {} } as unknown as ConnectionController, logger(), () => socket,
        async () => ({ create: () => pc }) as unknown as RtcPeerConnectionFactory)
      try {
        server.start()
        await vi.advanceTimersByTimeAsync(0)
        socket.open()
        socket.receive(createControlFrame('hello.ack', { ...helloAck('control-1'),
          capabilities: ['transport.p2p', 'transport.turn', 'transport.relay'],
          ...(row.timeout === undefined ? {} : { webrtcFallbackTimeoutMs: row.timeout }),
        }))
        socket.receive(createControlFrame('connect.incoming', { connectionId: 'connection-1',
          clientDeviceId: 'client-1', clientIdentityKey: clientKeys.publicKey,
          authorization: 'account', preferredTransports: ['p2p', 'turn', 'relay'],
        }))
        socket.receive(createControlFrame('signal.offer', { connectionId: 'connection-1', targetDeviceId: 'host-1', sdp: 'offer' }))
        await vi.advanceTimersByTimeAsync(row.expected - 1)
        expect(socket.sent.map(frame => JSON.parse(frame).type)).toContain('signal.answer')
        expect(pc.close).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        expect(pc.close).toHaveBeenCalledOnce()
        expect(socket.readyState).toBe(1)
      } finally {
        try {
          await server.stop()
          expect(vi.getTimerCount()).toBe(0)
        } finally { vi.useRealTimers(); vi.restoreAllMocks() }
      }
    } })))
  })

  it('scopes ICE prefetch to an accepted WebRTC tunnel and handles the HTTP/WS race', async () => {
    await runScenarios(['fast', 'legacy', 'prefetch', 'pending', 'forbidden', 'cancel', 'relay'].map(row => ({ name: row, run: async () => {
      vi.useFakeTimers()
      const hostKeys = generateKeyPair(new Uint8Array(32).fill(51))
      const clientKeys = generateKeyPair(new Uint8Array(32).fill(52))
      const peer = { deviceId: 'client-1', name: 'Client', platform: 'linux', publicKey: clientKeys.publicKey,
        fingerprint: 'CLIENT', membershipId: 'member', trustedAt: 1 }
      const socket = new FakeWebSocket()
      const pc = { connectionState: 'new', iceConnectionState: 'new', iceGatheringState: 'new',
        setRemoteDescription: async () => {}, createAnswer: async () => ({ type: 'answer', sdp: 'answer' }),
        setLocalDescription: async () => {}, getStats: async () => [], close: vi.fn() }
      const turnCredentials = vi.fn(async (_id: string, _gateway: string, signal: AbortSignal) => {
        if (row === 'pending' && turnCredentials.mock.calls.length === 1) {
          throw new ServerApiError('CONNECTION_NOT_FOUND', 'pending', false, 404)
        }
        if (row === 'forbidden') throw new ServerApiError('AUTH_INVALID', 'forbidden', false, 403)
        if (row === 'cancel') await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve()))
        return []
      })
      const server = new HostServerConnection({ ...config(), forceRelay: false },
        { schemaVersion: 1, deviceId: 'host-1', name: 'Host', fingerprint: 'HOST', ...hostKeys },
        { trustedPeer: () => peer } as unknown as IdentityStore,
        { baseUrl: 'https://remote.test', forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined, authenticate: async () => ({ accessToken: 'test-token' }),
          deviceFor: async () => ({ ...peer, role: 'client', identityKey: clientKeys.publicKey }),
          turnCredentials,
        } as unknown as HostServerApi,
        { close: async () => {} } as unknown as ConnectionController, logger(), () => socket,
        async () => ({ create: () => pc }) as unknown as RtcPeerConnectionFactory)
      try {
        server.start()
        await vi.advanceTimersByTimeAsync(0)
        socket.open()
        socket.receive(createControlFrame('hello.ack', { ...helloAck('control-1'),
          capabilities: [...(row === 'fast' ? ['transport.lan', 'transport.lan.fast.v1'] : []),
            'transport.p2p', 'transport.turn', 'transport.relay', ...(row === 'legacy' ? [] : ['transport.ice.prefetch.v1'])],
        }))
        socket.receive(createControlFrame('connect.incoming', { connectionId: 'connection-1',
          clientDeviceId: 'client-1', clientIdentityKey: clientKeys.publicKey,
          ...(row === 'fast' && { fastLan: true }),
          authorization: 'account', preferredTransports: row === 'fast' ? ['lan', 'relay'] : row === 'relay' ? ['relay'] : ['p2p', 'turn', 'relay'],
        }))
        await vi.advanceTimersByTimeAsync(0)
        expect(socket.sent.map(frame => JSON.parse(frame).type)).toContain('connect.accepted')
        expect(turnCredentials).toHaveBeenCalledTimes(row === 'fast' || row === 'legacy' || row === 'relay' ? 0 : 1)
        if (row === 'relay') return
        if (row === 'cancel') {
          socket.receive(createControlFrame('transport.selected', { connectionId: 'connection-1', targetDeviceId: 'host-1', transport: 'relay' }))
          await vi.advanceTimersByTimeAsync(0)
          expect(turnCredentials.mock.calls[0][2].aborted).toBe(true)
          return
        }
        const offer = createControlFrame('signal.offer', { connectionId: 'connection-1', targetDeviceId: 'host-1', sdp: 'offer' })
        socket.receive(offer)
        socket.receive(offer)
        await vi.advanceTimersByTimeAsync(0)
        expect(turnCredentials).toHaveBeenCalledTimes(row === 'fast' ? 0 : row === 'pending' ? 2 : 1)
        expect(socket.sent.filter(frame => JSON.parse(frame).type === 'signal.answer')).toHaveLength(1)
      } finally {
        try { await server.stop() } finally { vi.useRealTimers() }
      }
    } })))
  })

  it('logs fetched ICE/TURN availability and the peer TURN preference', async () => {
    await runScenarios([
      { name: 'peer allows TURN', preferred: ['p2p', 'turn', 'relay'], allowed: true, iceServerCount: 2 },
      { name: 'peer omits TURN', preferred: ['p2p', 'relay'], allowed: false, iceServerCount: 1 },
    ].map(row => ({ name: row.name, run: async () => {
      vi.useFakeTimers()
      const hostKeys = generateKeyPair(new Uint8Array(32).fill(51))
      const clientKeys = generateKeyPair(new Uint8Array(32).fill(52))
      const peer = { deviceId: 'client-1', name: 'Client', platform: 'linux', publicKey: clientKeys.publicKey,
        fingerprint: 'CLIENT', membershipId: 'member', trustedAt: 1 }
      const socket = new FakeWebSocket()
      const pc = { connectionState: 'new', iceConnectionState: 'new', iceGatheringState: 'new',
        setRemoteDescription: async () => {}, createAnswer: async () => ({ type: 'answer', sdp: 'answer' }),
        setLocalDescription: async () => {}, getStats: async () => [], close: vi.fn() }
      const debug = vi.fn()
      const log = { debug, info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as SafeLogger
      const server = new HostServerConnection({ ...config(), forceRelay: false },
        { schemaVersion: 1, deviceId: 'host-1', name: 'Host', fingerprint: 'HOST', ...hostKeys },
        { trustedPeer: () => peer } as unknown as IdentityStore,
        { baseUrl: 'https://remote.test', forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined, authenticate: async () => ({ accessToken: 'test-token' }),
          deviceFor: async () => ({ ...peer, role: 'client', identityKey: clientKeys.publicKey }),
          turnCredentials: async () => [
            { urls: 'stun:stun.example.test:3478' },
            { urls: 'turn:turn.example.test:3479?transport=udp', username: 'user', credential: 'secret' },
          ],
        } as unknown as HostServerApi,
        { close: async () => {} } as unknown as ConnectionController, log, () => socket,
        async () => ({ create: () => pc }) as unknown as RtcPeerConnectionFactory)
      try {
        server.start()
        await vi.advanceTimersByTimeAsync(0)
        socket.open()
        socket.receive(createControlFrame('hello.ack', { ...helloAck('control-1'),
          capabilities: ['transport.p2p', 'transport.turn', 'transport.relay'],
        }))
        socket.receive(createControlFrame('connect.incoming', { connectionId: 'connection-1',
          clientDeviceId: 'client-1', clientIdentityKey: clientKeys.publicKey,
          authorization: 'account', preferredTransports: row.preferred,
        }))
        socket.receive(createControlFrame('signal.offer', { connectionId: 'connection-1', targetDeviceId: 'host-1', sdp: 'offer' }))
        await vi.advanceTimersByTimeAsync(0)
        const entry = debug.mock.calls.find(([message]) => message === 'webrtc ICE servers resolved')
        expect(entry?.[1]).toMatchObject({
          fetchedIceServerCount: 2,
          hasStun: true,
          hasTurn: true,
          turnAllowedByPeer: row.allowed,
          iceServerCount: row.iceServerCount,
        })
        expect(JSON.stringify(debug.mock.calls)).not.toContain('secret')
      } finally {
        try { await server.stop() } finally { vi.useRealTimers() }
      }
    } })))
  })

  it('drops only the timed-out tunnel on late WebRTC transport.selected while still rejecting unoffered WebRTC', async () => {
    await runScenarios([
      { name: 'late WebRTC after responder fallback', sendOffer: true },
      { name: 'unoffered WebRTC before data channel', sendOffer: false },
    ].map(row => ({ name: row.name, run: async () => {
      vi.useFakeTimers()
      const hostKeys = generateKeyPair(new Uint8Array(32).fill(53))
      const clientKeys = generateKeyPair(new Uint8Array(32).fill(54))
      const peer = { deviceId: 'client-1', name: 'Client', platform: 'linux', publicKey: clientKeys.publicKey,
        fingerprint: 'CLIENT', membershipId: 'member', trustedAt: 1 }
      const socket = new FakeWebSocket()
      const pc = { connectionState: 'new', iceConnectionState: 'new', iceGatheringState: 'new',
        setRemoteDescription: async () => {}, createAnswer: async () => ({ type: 'answer', sdp: 'answer' }),
        setLocalDescription: async () => {}, getStats: async () => [], close: vi.fn() }
      const server = new HostServerConnection({ ...config(), forceRelay: false },
        { schemaVersion: 1, deviceId: 'host-1', name: 'Host', fingerprint: 'HOST', ...hostKeys },
        { trustedPeer: () => peer } as unknown as IdentityStore,
        { baseUrl: 'https://remote.test', forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined, authenticate: async () => ({ accessToken: 'test-token' }),
          deviceFor: async () => ({ ...peer, role: 'client', identityKey: clientKeys.publicKey }),
          turnCredentials: async () => [],
        } as unknown as HostServerApi,
        { close: async () => {} } as unknown as ConnectionController, logger(), () => socket,
        async () => ({ create: () => pc }) as unknown as RtcPeerConnectionFactory)
      try {
        server.start()
        await vi.advanceTimersByTimeAsync(0)
        socket.open()
        socket.receive(createControlFrame('hello.ack', { ...helloAck('control-1'),
          capabilities: ['transport.p2p', 'transport.relay'],
          webrtcFallbackTimeoutMs: 3_000,
        }))
        socket.receive(createControlFrame('connect.incoming', { connectionId: 'connection-1',
          clientDeviceId: 'client-1', clientIdentityKey: clientKeys.publicKey,
          authorization: 'account', preferredTransports: ['p2p', 'relay'],
        }))
        if (row.sendOffer) {
          socket.receive(createControlFrame('signal.offer', { connectionId: 'connection-1', targetDeviceId: 'host-1', sdp: 'offer' }))
          await vi.advanceTimersByTimeAsync(3_000)
          expect(pc.close).toHaveBeenCalledOnce()
        } else {
          await vi.advanceTimersByTimeAsync(0)
        }
        socket.receive(createControlFrame('transport.selected', {
          connectionId: 'connection-1', targetDeviceId: 'host-1', transport: 'p2p',
        }))
        await vi.advanceTimersByTimeAsync(0)
        if (row.sendOffer) {
          expect(socket.readyState).toBe(1)
          const errors = socket.sent.map(frame => JSON.parse(frame)).filter(frame => frame.type === 'error')
          expect(errors.map(frame => frame.payload)).toContainEqual(expect.objectContaining({
            code: 'CONNECTION_FAILED',
            connectionId: 'connection-1',
            retryable: true,
          }))
        } else {
          expect(socket.readyState).toBe(3)
        }
      } finally {
        try {
          await server.stop()
          expect(vi.getTimerCount()).toBe(0)
        } finally { vi.useRealTimers(); vi.restoreAllMocks() }
      }
    } })))
  })

  it('matches the deployed Server frames and exposes RPC only after Noise IK', async () => {
    const hostKeys = generateKeyPair(new Uint8Array(32).fill(11))
    const clientKeys = generateKeyPair(new Uint8Array(32).fill(12))
    const identity: HostIdentity = {
      schemaVersion: 1,
      deviceId: 'host-1',
      name: 'Host',
      fingerprint: 'HOST',
      ...hostKeys,
    }
    const peer: TrustedPeer = {
      deviceId: 'client-1',
      name: 'Phone',
      platform: 'android',
      publicKey: clientKeys.publicKey,
      fingerprint: 'CLIENT',
      trustedAt: 1,
      membershipId: 'membership-1',
    }
    const socket = new FakeWebSocket()
    let accepted: AuthenticatedPeerChannel | undefined
    let acceptedAtHandshakeReply: AuthenticatedPeerChannel | undefined
    socket.onSend = frame => {
      const value = frame as { type?: unknown; payload?: { step?: unknown } }
      if (value.type === 'secure.handshake' && value.payload?.step === 2) {
        acceptedAtHandshakeReply = accepted
      }
    }
    const connections = {
      accept: vi.fn(async (channel: AuthenticatedPeerChannel) => { accepted = channel }),
      closeConnection: vi.fn(async (connectionId: string, code?: string) => {
        if (accepted?.security.connectionId !== connectionId) return false
        await accepted.close(code)
        return true
      }),
      close: vi.fn(async () => undefined),
    } as unknown as ConnectionController
    const api = {
      baseUrl: 'https://dsh.r2049.cn',
      forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined,
      authenticate: vi.fn(async () => ({ accessToken: 'access-token-value' })),
      refreshCredentials: vi.fn(),
      deviceFor: vi.fn(async () => ({
        deviceId: peer.deviceId,
        name: peer.name,
        role: 'client',
        platform: peer.platform,
        identityKey: peer.publicKey,
        membershipId: peer.membershipId!,
      })),
    } as unknown as HostServerApi
    const trustPeer = vi.fn(async (input: Omit<TrustedPeer, 'fingerprint' | 'trustedAt'>) => ({
      ...input,
      fingerprint: 'CLIENT',
      trustedAt: 1,
    }))
    const log = logger()
    const server = new HostServerConnection(
      config(),
      identity,
      { trustedPeer: vi.fn(() => undefined), trustPeer } as unknown as IdentityStore,
      api,
      connections,
      log,
      () => socket,
      undefined,
      () => ['harness.api.v1'],
      '0.1.0-rc.8',
    )
    server.start()
    await flush()
    socket.open()
    expect(JSON.parse(socket.sent[0]!)).toMatchObject({
      type: 'hello',
      payload: {
        role: 'host',
        deviceId: 'host-1',
        clientVersion: PLUGIN_VERSION,
        harnessVersion: '0.1.0-rc.8',
        capabilities: ['transport.relay.resume.v1', 'attention.signal.v1', 'transport.relay', 'transport.relay.attach', 'harness.api.v1', 'agent-share-v1', 'agent-share.close.v1', 'gateway.discovery.v1'],
      },
    })
    socket.receive(createControlFrame('hello.ack', {
      protocol: 1,
      serverVersion: '0.1.0',
      connectionSessionId: 'control-1',
      heartbeatIntervalMs: 25_000,
      maxControlFrameBytes: 65_536,
      maxRelayFrameBytes: 1_048_576,
      capabilities: ['transport.relay', 'harness.api.v1'],
    }))
    socket.receive(createControlFrame('connect.incoming', {
      connectionId: 'connection-1',
      clientDeviceId: 'client-1',
      clientIdentityKey: clientKeys.publicKey,
      authorization: 'account',
      preferredTransports: ['relay'],
    }))
    await flush()
    expect(JSON.parse(socket.sent[1]!)).toEqual(expect.objectContaining({
      type: 'connect.accepted',
      payload: { connectionId: 'connection-1' },
    }))
    expect(trustPeer).toHaveBeenCalledWith(expect.objectContaining({
      deviceId: 'client-1',
      publicKey: clientKeys.publicKey,
      membershipId: 'membership-1',
    }))

    const clientNoise = new NoiseIkSession({
      role: 'initiator',
      localPrivateKey: clientKeys.privateKey,
      localPublicKey: clientKeys.publicKey,
      remotePublicKey: hostKeys.publicKey,
      prologue: createNoisePrologue('connection-1', 'host-1', 'client-1'),
    })
    const firstHandshake = createControlFrame('secure.handshake', {
      connectionId: 'connection-1',
      targetDeviceId: 'host-1',
      step: 1,
      data: toBase64Url(clientNoise.writeHandshake()),
    })
    socket.receive(firstHandshake)
    await flush()
    const handshakeReply = JSON.parse(socket.sent[2]!)
    expect(handshakeReply).toMatchObject({ type: 'secure.handshake', payload: { step: 2, targetDeviceId: 'client-1' } })
    expect(acceptedAtHandshakeReply).toBe(accepted)
    clientNoise.readHandshake(fromBase64UrlForTest(handshakeReply.payload.data))
    expect(accepted?.security).toEqual({
      protocol: 'Noise_IK_25519_ChaChaPoly_SHA256',
      connectionId: 'connection-1',
      membershipId: 'membership-1',
    })

    let received: RemoteMessage | undefined
    accepted!.onMessage(message => { received = message })
    const request = createRpcRequest('harness.api.call', { method: 'host.describe', rpcId: 'native-1', payload: {} })
    socket.receive(createControlFrame('relay', {
      connectionId: 'connection-1',
      targetDeviceId: 'host-1',
      counter: 0,
      ciphertext: toBase64Url(clientNoise.encrypt(encodeMessage(request))),
    }))
    await flush()
    expect(received).toEqual(request)

    await accepted!.send(request)
    const relay = JSON.parse(socket.sent[3]!)
    expect(relay).toMatchObject({ type: 'relay', payload: { counter: 0, targetDeviceId: 'client-1' } })
    expect(decodeMessage(clientNoise.decrypt(fromBase64UrlForTest(relay.payload.ciphertext)))).toEqual(request)

    socket.receive(createControlFrame('error', {
      code: 'CONNECTION_FAILED',
      message: 'the remote peer disconnected',
      retryable: true,
      connectionId: 'connection-1',
    }))
    await flush()
    expect(connections.closeConnection).toHaveBeenCalledWith(
      'connection-1',
      'CONNECTION_FAILED',
      { closedBy: 'server', retryable: true },
    )
    // The default log level must show that the Server closed this tunnel.
    // CONNECTION_FAILED is also the Host's local fallback code, so a debug-only
    // message made both paths look identical in production logs.
    expect(log.info).toHaveBeenCalledWith('server closed a remote connection', {
      code: 'CONNECTION_FAILED',
      connectionId: 'connection-1',
      retryable: true,
    })
    expect(log.debug).not.toHaveBeenCalledWith(
      'server closed a remote connection',
      expect.anything(),
    )
    expect(server.lastError()).toBeUndefined()
    expect(socket.readyState).toBe(1)

    // A disconnected Client can leave an already-queued Relay frame behind.
    // The stale connection must be isolated instead of taking down the Host's
    // long-lived Server control socket or another Client tunnel.
    socket.receive(createControlFrame('relay', {
      connectionId: 'connection-1',
      targetDeviceId: 'host-1',
      counter: 1,
      ciphertext: toBase64Url(clientNoise.encrypt(encodeMessage(request))),
    }))
    socket.receive(firstHandshake)
    socket.receive(createControlFrame('ping', { nonce: 'after-disconnect' }))
    await flush()
    expect(JSON.parse(socket.sent.at(-1)!)).toMatchObject({ type: 'pong', payload: { nonce: 'after-disconnect' } })
    expect(connections.accept).toHaveBeenCalledTimes(1)
    expect(socket.readyState).toBe(1)

    await server.stop()
  })

  it('still rejects a wrong target or handshake step even when the tunnel has disappeared', async () => {
    const server = new HostServerConnection(
      config(), { schemaVersion: 1, deviceId: 'host-1', name: 'Host', fingerprint: 'HOST', ...generateKeyPair() },
      {} as IdentityStore, {} as HostServerApi, {} as ConnectionController, logger(),
    )
    const internals = server as unknown as { handleHandshake(payload: unknown): Promise<void> }
    await runScenarios([
      { name: 'wrong target', targetDeviceId: 'host-2', step: 1 },
      { name: 'wrong step', targetDeviceId: 'host-1', step: 2 },
    ].map(({ name, targetDeviceId, step }) => ({
      name, run: async () => {
        await expect(internals.handleHandshake({ connectionId: 'gone', targetDeviceId, step, data: '' }))
          .rejects.toMatchObject({ code: 'SECURE_CHANNEL_FAILED' })
      },
    })))
  })

  async function openAssignedRelay(handshakeFirst: boolean, log = logger()) {
    const hostKeys = generateKeyPair(new Uint8Array(32).fill(71))
    const clientKeys = generateKeyPair(new Uint8Array(32).fill(72))
    const identity: HostIdentity = {
      schemaVersion: 1,
      deviceId: 'host-relay',
      name: 'Host',
      fingerprint: 'HOST',
      ...hostKeys,
    }
    const peer: TrustedPeer = {
      deviceId: 'client-relay',
      name: 'Phone',
      platform: 'android',
      publicKey: clientKeys.publicKey,
      fingerprint: 'CLIENT',
      trustedAt: 1,
      membershipId: 'membership-relay',
    }
    const control = new FakeWebSocket()
    const sockets = [control]
    const createWebSocket = vi.fn((url: string) => {
      if (url.endsWith('/ws/v1/connect')) return control
      const socket = new FakeWebSocket()
      sockets.push(socket)
      return socket
    })
    let accepted: AuthenticatedPeerChannel | undefined
    const connections = {
      accept: vi.fn(async (channel: AuthenticatedPeerChannel) => { accepted = channel }),
      closeConnection: vi.fn(async () => true),
      close: vi.fn(async () => undefined),
    } as unknown as ConnectionController
    const api = {
      baseUrl: 'https://dsh.r2049.cn',
      forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined,
      authenticate: vi.fn(async () => ({ accessToken: 'access-token-value' })),
      deviceFor: vi.fn(async () => ({
        deviceId: peer.deviceId,
        name: peer.name,
        role: 'client',
        platform: peer.platform,
        identityKey: peer.publicKey,
        membershipId: peer.membershipId!,
      })),
    } as unknown as HostServerApi
    const server = new HostServerConnection(
      { ...config(), forceRelay: true },
      identity,
      { trustedPeer: vi.fn(() => undefined), trustPeer: vi.fn(async (input: Omit<TrustedPeer, 'fingerprint' | 'trustedAt'>) => ({ ...input, fingerprint: 'CLIENT', trustedAt: 1 })) } as unknown as IdentityStore,
      api,
      connections,
      log,
      createWebSocket,
    )
    server.start()
    await flush()
    control.open()
    control.receive(createControlFrame('hello.ack', { ...helloAck('control-relay'), capabilities: ['transport.relay', 'transport.relay.attach'] }))
    const incoming = {
      connectionId: 'connection-relay',
      clientDeviceId: peer.deviceId,
      clientIdentityKey: peer.publicKey,
      authorization: 'account',
      preferredTransports: ['relay'],
      relayEndpoint: 'wss://relay.example/ws',
      relayTicket: 'dshrt.host-ticket',
      relayNodeId: 'relay-1',
      relayEpoch: 4,
    }
    control.receive(createControlFrame('connect.incoming', incoming))
    await flush()
    expect(JSON.parse(control.sent[1]!)).toMatchObject({ type: 'connect.accepted', payload: { connectionId: 'connection-relay' } })
    control.receive(createControlFrame('transport.selected', {
      connectionId: 'connection-relay',
      targetDeviceId: identity.deviceId,
      transport: 'relay',
    }))
    await flush()
    expect(sockets).toHaveLength(2)
    const data = sockets[1]!
    data.open()
    expect(JSON.parse(data.sent[0]!)).toMatchObject({
      type: 'relay.attach',
      payload: {
        connectionId: 'connection-relay',
        deviceId: identity.deviceId,
        peerDeviceId: peer.deviceId,
        ticket: 'dshrt.host-ticket',
      },
    })
    const clientNoise = new NoiseIkSession({
      role: 'initiator',
      localPrivateKey: clientKeys.privateKey,
      localPublicKey: clientKeys.publicKey,
      remotePublicKey: hostKeys.publicKey,
      prologue: createNoisePrologue('connection-relay', identity.deviceId, peer.deviceId),
    })
    const handshake = createControlFrame('secure.handshake', {
      connectionId: 'connection-relay',
      targetDeviceId: identity.deviceId,
      step: 1,
      data: toBase64Url(clientNoise.writeHandshake()),
    })
    if (handshakeFirst) control.receive(handshake)
    // The data socket may take seconds to attach. Control heartbeats must
    // continue, and authentication must wait for both prerequisites.
    control.receive(createControlFrame('ping', { nonce: 'while-attaching' }))
    await flush()
    expect(JSON.parse(control.sent.at(-1)!)).toMatchObject({ type: 'pong', payload: { nonce: 'while-attaching' } })
    expect(accepted).toBeUndefined()
    data.receive({ v: 1, id: 'ready', type: 'relay.ready', timestamp: Date.now(), payload: { connectionId: 'connection-relay', epoch: 4 } })
    await flush()
    if (!handshakeFirst) {
      control.receive(handshake)
      await flush()
    }
    const handshakeReply = JSON.parse(control.sent.find(frame => JSON.parse(frame).type === 'secure.handshake')!)
    clientNoise.readHandshake(fromBase64UrlForTest(handshakeReply.payload.data))
    expect(accepted).toBeDefined()
    return { server, connections, accepted: accepted!, identity, peer, clientKeys, hostKeys, incoming, sockets, control, data, clientNoise }
  }

  it('attaches assigned Relay data sockets and keeps ciphertext off control', async () => {
    const { server, accepted, identity, peer, control, data, clientNoise } = await openAssignedRelay(false)
    const request = createRpcRequest('harness.api.call', { method: 'host.describe', rpcId: 'relay-1', payload: {} })
    data.receive({
      v: 1,
      id: 'relay-in',
      type: 'relay',
      timestamp: Date.now(),
      payload: {
        connectionId: 'connection-relay',
        targetDeviceId: identity.deviceId,
        counter: 0,
        ciphertext: toBase64Url(clientNoise.encrypt(encodeMessage(request))),
      },
    })
    await flush()
    await accepted.send(request)
    const outgoing = JSON.parse(data.sent[1]!)
    expect(outgoing).toMatchObject({ type: 'relay', payload: { connectionId: 'connection-relay', targetDeviceId: peer.deviceId, counter: 0 } })
    expect(control.sent.filter(frame => JSON.parse(frame).type === 'relay')).toHaveLength(0)
    await server.stop()
  })

  it('records the reason for an active Relay data failure without logging raw wire data', async () => {
    const sensitive = 'example-secret-not-for-logs'
    const frame = (type: string) => ({ v: 1, id: 'test', type, timestamp: Date.now(), payload: { reason: sensitive } })
    const rows = [
      { name: 'socket close', trigger: (data: FakeWebSocket) => data.close(1006, sensitive), reasonCode: 'relay_socket_closed', closeCode: 1006 },
      { name: 'relay detach', trigger: (data: FakeWebSocket) => data.receive(frame('relay.detach')), reasonCode: 'relay_detached' },
      { name: 'invalid frame', trigger: (data: FakeWebSocket) => data.onmessage?.({ data: sensitive }), reasonCode: 'relay_invalid_frame' },
      { name: 'unsupported frame', trigger: (data: FakeWebSocket) => data.receive(frame(sensitive)), reasonCode: 'relay_frame_handler_failed' },
    ]
    await runScenarios(rows.map(row => ({
      name: row.name,
      async run() {
        const warn = vi.fn<(message: string) => void>()
        const log = new SafeLogger({ debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() }, 'debug')
        const { server, connections, data, control, clientNoise } = await openAssignedRelay(false, log)
        try {
          row.trigger(data)
          await flush()
          expect(connections.closeConnection).toHaveBeenCalledTimes(1)
          expect(connections.closeConnection).toHaveBeenCalledWith('connection-relay', 'CONNECTION_FAILED')
          expect(control.readyState).toBe(1)
          const failures = warn.mock.calls.map(([line]) => line).filter(line => line.includes('relay data connection failed; disconnecting peer'))
          expect(failures).toHaveLength(1)
          const fields = JSON.parse(failures[0]!.slice(failures[0]!.indexOf('{')))
          expect(fields).toMatchObject({ connectionId: 'connecti…elay', transport: 'relay', reasonCode: row.reasonCode })
          if (row.closeCode !== undefined) expect(fields).toMatchObject({ closeCode: row.closeCode, reason: 'abnormal_closure' })
          expect(failures[0]).not.toContain(sensitive)
        } finally {
          clientNoise.destroy()
          await server.stop()
        }
      },
    })))
  })

  it('does not report intentional Relay teardown as a transport failure', async () => {
    const log = logger()
    const { server, connections, control, clientNoise } = await openAssignedRelay(false, log)
    clientNoise.destroy()
    await server.stop()
    expect(control.readyState).toBe(3)
    expect(connections.close).toHaveBeenCalled()
    expect(log.warn).not.toHaveBeenCalledWith('relay data connection failed; disconnecting peer', expect.anything())
  })

  it('keeps the active Relay channel when a second attach is cancelled before relay.ready', async () => {
    const { server, connections, incoming, identity, control, sockets, accepted, data } = await openAssignedRelay(true)
    // Delayed duplicates of the original connect must not replace its
    // live data plane. A new connection ID can proceed independently.
    control.receive(createControlFrame('connect.incoming', incoming))
    await flush()
    expect(control.sent.filter(frame => JSON.parse(frame).type === 'connect.accepted')).toHaveLength(1)

    const cancelledId = 'connection-cancelled'
    control.receive(createControlFrame('connect.incoming', { ...incoming, connectionId: cancelledId }))
    control.receive(createControlFrame('transport.selected', { connectionId: cancelledId, targetDeviceId: identity.deviceId, transport: 'relay' }))
    await flush()
    const cancelled = sockets[2]!
    cancelled.open()
    control.receive(createControlFrame('error', {
      code: 'CONNECTION_FAILED', message: 'remote disconnected', retryable: true, connectionId: cancelledId,
    }))
    await flush()
    expect(cancelled.readyState).toBe(3)
    expect(control.sent.filter(frame => JSON.parse(frame).type === 'error')).toHaveLength(0)
    expect(connections.accept).toHaveBeenCalledTimes(1)

    await accepted.send(createRpcRequest('harness.transport.describe', {}))
    expect(data.sent).toHaveLength(2)
    await server.stop()
  })

  it('does not send a late handshake reply when a second Relay channel closes during registration', async () => {
    const { server, connections, incoming, identity, control, sockets, accepted, data, clientKeys, hostKeys, peer } = await openAssignedRelay(true)
    // A second connection for the same client can disappear while its
    // registration is queued. Its delayed callback must never publish step 2.
    const connectionId = 'connection-interrupted'
    let finishAccept!: () => void
    const stalled = new Promise<void>(resolve => { finishAccept = resolve })
    vi.mocked(connections.accept).mockImplementationOnce(() => stalled)
    vi.mocked(connections.closeConnection).mockResolvedValueOnce(false)
    const secondNoise = new NoiseIkSession({
      role: 'initiator',
      localPrivateKey: clientKeys.privateKey,
      localPublicKey: clientKeys.publicKey,
      remotePublicKey: hostKeys.publicKey,
      prologue: createNoisePrologue(connectionId, identity.deviceId, peer.deviceId),
    })
    control.receive(createControlFrame('connect.incoming', { ...incoming, connectionId }))
    control.receive(createControlFrame('transport.selected', { connectionId, targetDeviceId: identity.deviceId, transport: 'relay' }))
    control.receive(createControlFrame('secure.handshake', {
      connectionId, targetDeviceId: identity.deviceId, step: 1, data: toBase64Url(secondNoise.writeHandshake()),
    }))
    await flush()
    const interrupted = sockets[2]!
    interrupted.open()
    interrupted.receive({ v: 1, id: 'ready', type: 'relay.ready', timestamp: Date.now(), payload: { connectionId, epoch: 4 } })
    await flush()
    expect(connections.accept).toHaveBeenCalledTimes(2)
    const interruptedChannel = vi.mocked(connections.accept).mock.calls[1]![0]
    interrupted.close()
    await flush()
    finishAccept()
    await flush()
    expect(() => interruptedChannel.onMessage(() => {})).toThrow(/closed/i)
    expect(control.sent.filter(frame => JSON.parse(frame).type === 'secure.handshake')).toHaveLength(1)
    expect(connections.closeConnection).toHaveBeenCalledTimes(1)
    expect(connections.closeConnection).toHaveBeenCalledWith(connectionId, 'CONNECTION_FAILED')
    expect(control.readyState).toBe(1)
    await accepted.send(createRpcRequest('harness.transport.describe', {}))
    expect(data.sent).toHaveLength(2)
    await server.stop()
  })

  it('stops reconnecting until account authorization is supplied', async () => {
    const keys = generateKeyPair(new Uint8Array(32).fill(13))
    const api = {
      baseUrl: 'https://dsh.r2049.cn',
      forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined,
      authenticate: vi.fn(async () => {
        throw new ServerApiError('ACCOUNT_AUTH_REQUIRED', 'account login required', false, 401)
      }),
    } as unknown as HostServerApi
    const server = new HostServerConnection(
      { ...config(), reconnect: { ...config().reconnect, enabled: true } },
      { schemaVersion: 1, deviceId: 'host-2', name: 'Host', fingerprint: 'HOST', ...keys },
      { trustedPeer: vi.fn() } as unknown as IdentityStore,
      api,
      { close: vi.fn(async () => undefined) } as unknown as ConnectionController,
      logger(),
      () => new FakeWebSocket(),
    )

    server.start()
    await flush()
    expect(api.authenticate).toHaveBeenCalledTimes(1)
    expect(server.lastError()).toBe('ACCOUNT_AUTH_REQUIRED')
    await server.stop()
  })

  it('resumes automatically once external reauthorization writes usable credentials', async () => {
    const keys = generateKeyPair(new Uint8Array(32).fill(13))
    let usable = false
    const sockets: FakeWebSocket[] = []
    const api = {
      baseUrl: 'https://dsh.r2049.cn',
      forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined,
      authenticate: vi.fn()
        .mockRejectedValueOnce(new ServerApiError('ACCOUNT_AUTH_REQUIRED', 'refresh token expired', false, 401, 'credential_lookup', 'refresh_token_expired'))
        .mockResolvedValue({ accessToken: 'renewed-access-token' }),
      hasUsableStoredAuthorization: vi.fn(async () => usable),
    } as unknown as HostServerApi
    const server = new HostServerConnection(
      { ...config(), reconnect: { ...config().reconnect, enabled: true } },
      { schemaVersion: 1, deviceId: 'host-2', name: 'Host', fingerprint: 'HOST', ...keys },
      { trustedPeer: vi.fn() } as unknown as IdentityStore,
      api,
      { close: vi.fn(async () => undefined) } as unknown as ConnectionController,
      logger(),
      () => {
        const socket = new FakeWebSocket()
        sockets.push(socket)
        return socket
      },
      undefined, undefined, undefined, undefined, 5,
    )

    server.start()
    await flush()
    expect(api.authenticate).toHaveBeenCalledTimes(1)
    expect(server.lastError()).toBe('ACCOUNT_AUTH_REQUIRED')
    expect(server.isReconnecting()).toBe(false)

    usable = true
    await vi.waitFor(() => expect(api.authenticate).toHaveBeenCalledTimes(2))
    expect(sockets.length).toBeGreaterThanOrEqual(1)
    await server.stop()
  })

  it('waits for a newer credential revision before resuming rejected authorization', async () => {
    const failures = [
      { code: 'AUTH_INVALID', message: 'stale token' },
      { code: 'TOKEN_EXPIRED', message: 'expired token' },
    ] as const
    await runScenarios(failures.map(({ code, message }) => ({
      name: code,
      async run() {
        const keys = generateKeyPair(new Uint8Array(32).fill(13))
        let revision = 'rev-1'
        const api = {
          baseUrl: 'https://dsh.r2049.cn',
          forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined,
          authenticate: vi.fn()
            .mockRejectedValueOnce(new ServerApiError(code, message, false, 401))
            .mockResolvedValue({ accessToken: 'renewed-access-token' }),
          hasUsableStoredAuthorization: vi.fn(async () => true),
          storedAuthorizationRevision: vi.fn(async () => revision),
          resetCachedCredentials: vi.fn(),
        } as unknown as HostServerApi
        const server = new HostServerConnection(
          { ...config(), reconnect: { ...config().reconnect, enabled: true } },
          { schemaVersion: 1, deviceId: 'host-2', name: 'Host', fingerprint: 'HOST', ...keys },
          { trustedPeer: vi.fn() } as unknown as IdentityStore,
          api,
          { close: vi.fn(async () => undefined) } as unknown as ConnectionController,
          logger(),
          () => new FakeWebSocket(),
          undefined, undefined, undefined, undefined, 5,
        )

        try {
          server.start()
          await flush()
          expect(api.authenticate).toHaveBeenCalledTimes(1)
          expect(server.lastError()).toBe(code)
          await new Promise(resolve => setTimeout(resolve, 25))
          expect(api.authenticate).toHaveBeenCalledTimes(1)

          revision = 'rev-2'
          await vi.waitFor(() => expect(api.authenticate).toHaveBeenCalledTimes(2))
          expect(api.resetCachedCredentials).toHaveBeenCalledTimes(1)
        } finally {
          await server.stop()
        }
      },
    })))
  })

  it('captures the failed credential revision before external renewal can advance it', async () => {
    const keys = generateKeyPair(new Uint8Array(32).fill(13))
    let revision = 'rev-1'
    const api = {
      baseUrl: 'https://dsh.r2049.cn',
      forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined,
      authenticate: vi.fn()
        .mockImplementationOnce(async () => {
          revision = 'rev-2'
          throw new ServerApiError('AUTH_INVALID', 'stale token', false, 401)
        })
        .mockResolvedValue({ accessToken: 'renewed-access-token' }),
      hasUsableStoredAuthorization: vi.fn(async () => true),
      storedAuthorizationRevision: vi.fn(async () => revision),
      resetCachedCredentials: vi.fn(),
    } as unknown as HostServerApi
    const server = new HostServerConnection(
      { ...config(), reconnect: { ...config().reconnect, enabled: true } },
      { schemaVersion: 1, deviceId: 'host-2', name: 'Host', fingerprint: 'HOST', ...keys },
      { trustedPeer: vi.fn() } as unknown as IdentityStore,
      api,
      { close: vi.fn(async () => undefined) } as unknown as ConnectionController,
      logger(),
      () => new FakeWebSocket(),
      undefined, undefined, undefined, undefined, 5,
    )

    server.start()
    await vi.waitFor(() => expect(api.authenticate).toHaveBeenCalledTimes(2))
    expect(api.resetCachedCredentials).toHaveBeenCalledTimes(1)
    await server.stop()
  })

  it('compares rejected cached credentials with their own generation when a CLI renewal already finished', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-cached-reauthorize-'))
    const store = new ServerCredentialStore(directory)
    const record = {
      serverUrl: 'https://remote.test', deviceId: 'host-renewed', authorizationMethod: 'account' as const,
      accessTokenExpiresAt: Date.now() + 120_000, refreshTokenExpiresAt: Date.now() + 240_000,
    }
    const identity = { schemaVersion: 1 as const, deviceId: record.deviceId, name: 'Host', fingerprint: 'HOST', ...generateKeyPair() }
    const api = new HostServerApi(record.serverUrl, store)
    vi.spyOn(api, 'discoverHostGateway').mockResolvedValue(undefined)
    vi.spyOn(api, 'refreshCredentials').mockRejectedValue(new ServerApiError('AUTH_INVALID', 'stale token', false))
    const sockets: FakeWebSocket[] = []
    const server = new HostServerConnection(
      { ...config(), reconnect: { ...config().reconnect, enabled: true } }, identity, {} as IdentityStore, api,
      { close: async () => {} } as unknown as ConnectionController, logger(),
      () => { const socket = new FakeWebSocket(); sockets.push(socket); return socket },
    )
    try {
      await store.save({ ...record, accessToken: 'stale-access-token', refreshToken: 'stale-refresh-token' })
      await api.authenticate(identity)
      await store.save({ ...record, accessToken: 'renewed-access-token', refreshToken: 'renewed-refresh-token' })
      server.start()
      await vi.waitFor(() => expect(sockets).toHaveLength(1))
      sockets[0]!.open()
      expect(JSON.parse(sockets[0]!.sent[0]!).payload.accessToken).toBe('stale-access-token')
      sockets[0]!.close(4001, 'AUTH_INVALID')
      await vi.waitFor(() => expect(sockets).toHaveLength(2))
      sockets[1]!.open()
      expect(JSON.parse(sockets[1]!.sent[0]!).payload.accessToken).toBe('renewed-access-token')
    } finally {
      await server.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('does not wait for credential renewal when reconnect is disabled', async () => {
    const keys = generateKeyPair(new Uint8Array(32).fill(13))
    const api = {
      baseUrl: 'https://dsh.r2049.cn',
      forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined,
      authenticate: vi.fn(async () => {
        throw new ServerApiError('ACCOUNT_AUTH_REQUIRED', 'account login required', false, 401)
      }),
      hasUsableStoredAuthorization: vi.fn(async () => true),
      storedAuthorizationRevision: vi.fn(async () => 'rev-1'),
      resetCachedCredentials: vi.fn(),
    } as unknown as HostServerApi
    const server = new HostServerConnection(
      { ...config(), reconnect: { ...config().reconnect, enabled: false } },
      { schemaVersion: 1, deviceId: 'host-2', name: 'Host', fingerprint: 'HOST', ...keys },
      { trustedPeer: vi.fn() } as unknown as IdentityStore,
      api,
      { close: vi.fn(async () => undefined) } as unknown as ConnectionController,
      logger(),
      () => new FakeWebSocket(),
      undefined, undefined, undefined, undefined, 5,
    )

    server.start()
    await flush()
    expect(api.authenticate).toHaveBeenCalledTimes(1)
    expect(server.lastError()).toBe('ACCOUNT_AUTH_REQUIRED')
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(api.hasUsableStoredAuthorization).not.toHaveBeenCalled()
    expect(api.authenticate).toHaveBeenCalledTimes(1)
    expect(server.isReconnecting()).toBe(false)
    await server.stop()
  })

  it('reconnects immediately on request and retains the last Server activity time', async () => {
    const keys = generateKeyPair(new Uint8Array(32).fill(14))
    const sockets = [new FakeWebSocket(), new FakeWebSocket()]
    let socketIndex = 0
    const createWebSocket = vi.fn(() => sockets[socketIndex++]!)
    const api = {
      baseUrl: 'https://dsh.r2049.cn',
      forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined,
      authenticate: vi.fn(async () => ({ accessToken: 'access-token-value' })),
    } as unknown as HostServerApi
    const server = new HostServerConnection(
      config(),
      { schemaVersion: 1, deviceId: 'host-3', name: 'Host', fingerprint: 'HOST', ...keys },
      { trustedPeer: vi.fn() } as unknown as IdentityStore,
      api,
      { close: vi.fn(async () => undefined) } as unknown as ConnectionController,
      logger(),
      createWebSocket,
    )

    server.start()
    await flush()
    sockets[0]!.open()
    sockets[0]!.receive(createControlFrame('hello.ack', helloAck('control-1')))
    await flush()
    expect(server.isOnline()).toBe(true)
    expect(server.lastActivity()).toEqual(expect.any(Number))

    server.reconnect()
    expect(server.isOnline()).toBe(false)
    expect(server.lastError()).toBeUndefined()
    expect(sockets[0]!.readyState).toBe(3)
    await flush()
    expect(createWebSocket).toHaveBeenCalledTimes(2)
    expect(server.isReconnecting()).toBe(true)
    expect(server.lastError()).toBeUndefined()

    sockets[1]!.open()
    sockets[1]!.receive(createControlFrame('hello.ack', helloAck('control-2')))
    await flush()
    expect(server.isOnline()).toBe(true)
    expect(server.lastError()).toBeUndefined()
    await server.stop()
  })

  it('reports a real connection failure on the attempt after a manual reconnect', async () => {
    const sockets: FakeWebSocket[] = []
    const server = new HostServerConnection(config(),
      { schemaVersion: 1, deviceId: 'manual-host', name: 'Host', fingerprint: 'HOST', ...generateKeyPair() },
      {} as IdentityStore,
      { baseUrl: 'https://remote.test', forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined,
        authenticate: async () => ({ accessToken: 'test-token' }) } as unknown as HostServerApi,
      { close: async () => {} } as unknown as ConnectionController, logger(),
      () => { const socket = new FakeWebSocket(); sockets.push(socket); return socket })
    try {
      server.start()
      await flush()
      sockets[0]!.open()
      sockets[0]!.receive(createControlFrame('hello.ack', helloAck('before-manual')))
      await flush()
      expect(server.isOnline()).toBe(true)
      server.reconnect()
      await flush()
      expect(sockets).toHaveLength(2)
      expect(server.lastError()).toBeUndefined()
      sockets[1]!.close(1006, '')
      await flush()
      expect(server.isOnline()).toBe(false)
      expect(server.lastError()).toBe('CONNECTION_FAILED')
    } finally { await server.stop() }
  })

  it('recovers control authentication only within the authorized retry budget', async () => {
    const rows = [
      'recover',
      'recover-error-frame',
      'recover-4001-token-expired',
      'recover-after-heartbeat-timeout',
      'reject-again',
      'reject-again-error-frame',
      'refresh-rejected',
      'revoked',
      'revoked-frame',
      'revoked-superseded',
      'replaced',
      'replaced-before-ack',
      'stopped',
    ] as const
    await runScenarios(
      rows.map((row, index) => {
        const scenario = row
        return {
          name: scenarioName('handles control authentication recovery: %s', row, index),
          run: async () => {
            const keys = generateKeyPair(new Uint8Array(32).fill(24))
            const sockets: FakeWebSocket[] = []
            let refreshed = false
            const api = {
              baseUrl: 'https://dsh.r2049.cn',
              forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined,
              authenticate: vi.fn(async () => ({
                accessToken: refreshed ? 'new-access-value' : 'old-access-value',
              })),
              refreshCredentials: vi.fn(async () => {
                if (scenario === 'refresh-rejected')
                  throw new ServerApiError('AUTH_INVALID', 'refresh rejected', false, 401, 'credential_refresh')
                refreshed = true
              }),
              clearAuthorization: vi.fn(async () => {
                if (scenario === 'revoked-superseded') { refreshed = true; return false }
                return true
              }),
            } as unknown as HostServerApi
            const logs = logger()
            const server = new HostServerConnection(
              { ...config(), reconnect: { enabled: true, initialDelayMs: 1, maxDelayMs: 1, jitter: 0 } },
              { schemaVersion: 1, deviceId: 'host-recovery', name: 'Host', fingerprint: 'HOST', ...keys },
              { trustedPeer: vi.fn() } as unknown as IdentityStore,
              api,
              { close: vi.fn(async () => undefined) } as unknown as ConnectionController,
              logs,
              () => {
                const socket = new FakeWebSocket()
                sockets.push(socket)
                return socket
              },
            )
            try {
              server.start()
              await flush()
              sockets[0]!.open()
              if (scenario === 'replaced') {
                sockets[0]!.receive(createControlFrame('hello.ack', helloAck('control-first')))
                await flush()
                server.resume()
              }
              if (scenario === 'stopped') await server.stop()
              else if (scenario === 'revoked-frame' || scenario === 'revoked-superseded') {
                sockets[0]!.receive(createControlFrame('hello.ack', helloAck('control-revoked')))
                await flush()
                sockets[0]!.receive(
                  createControlFrame('error', {
                    code: 'DEVICE_REVOKED',
                    message: 'device revoked',
                    retryable: false,
                  }),
                )
              } else if (scenario === 'recover-error-frame' || scenario === 'reject-again-error-frame') {
                sockets[0]!.receive(
                  createControlFrame('error', {
                    code: 'AUTH_INVALID',
                    message: 'invalid access token',
                    retryable: false,
                  }),
                )
              } else if (scenario === 'recover-4001-token-expired') {
                sockets[0]!.receive(
                  createControlFrame('error', {
                    code: 'TOKEN_EXPIRED',
                    message: 'TOKEN_EXPIRED',
                    retryable: false,
                  }),
                )
                sockets[0]!.close(4001, 'TOKEN_EXPIRED')
              } else if (scenario === 'recover-after-heartbeat-timeout') {
                sockets[0]!.receive(createControlFrame('hello.ack', helloAck('control-initial')))
                await flush()
                sockets[0]!.close(4009, 'heartbeat timeout')
                await new Promise((resolve) => setTimeout(resolve, 15))
                expect(sockets).toHaveLength(2)
                sockets[1]!.open()
                sockets[1]!.receive(
                  createControlFrame('error', {
                    code: 'AUTH_INVALID',
                    message: 'invalid access token',
                    retryable: false,
                  }),
                )
              } else {
                sockets[0]!.close(scenario.startsWith('replaced') ? 4003 : scenario === 'revoked' ? 4004 : 4002)
              }
              await flush()
              if (scenario === 'revoked-superseded') {
                expect(api.clearAuthorization).toHaveBeenCalledOnce()
                expect(api.refreshCredentials).not.toHaveBeenCalled()
                expect(sockets).toHaveLength(2)
                sockets[1]!.open()
                expect(JSON.parse(sockets[1]!.sent[0]!).payload.accessToken).toBe('new-access-value')
                sockets[1]!.receive(createControlFrame('hello.ack', helloAck('control-new-authorization')))
                await flush()
                expect(server.isOnline()).toBe(true)
                expect(server.lastError()).toBeUndefined()
              } else if (scenario === 'recover-after-heartbeat-timeout') {
                expect(sockets).toHaveLength(3)
                expect(api.refreshCredentials).toHaveBeenCalledWith('old-access-value')
                sockets[2]!.open()
                expect(JSON.parse(sockets[2]!.sent[0]!).payload.accessToken).toBe('new-access-value')
                sockets[2]!.receive(createControlFrame('hello.ack', helloAck('control-recovered-after-4009')))
                await flush()
                expect(server.isOnline()).toBe(true)
                expect(server.lastError()).toBeUndefined()
                expect(api.refreshCredentials).toHaveBeenCalledTimes(1)
              } else if (
                scenario === 'recover'
                || scenario === 'recover-error-frame'
                || scenario === 'recover-4001-token-expired'
                || scenario === 'reject-again'
                || scenario === 'reject-again-error-frame'
              ) {
                expect(sockets).toHaveLength(2)
                expect(api.refreshCredentials).toHaveBeenCalledWith('old-access-value')
                sockets[1]!.open()
                expect(JSON.parse(sockets[1]!.sent[0]!).payload.accessToken).toBe('new-access-value')
                if (
                  scenario === 'recover'
                  || scenario === 'recover-error-frame'
                  || scenario === 'recover-4001-token-expired'
                ) {
                  sockets[1]!.receive(createControlFrame('hello.ack', helloAck('control-recovered')))
                  await flush()
                  expect(server.isOnline()).toBe(true)
                  expect(server.lastError()).toBeUndefined()
                } else {
                  if (scenario === 'reject-again-error-frame') {
                    sockets[1]!.receive(
                      createControlFrame('error', {
                        code: 'AUTH_INVALID',
                        message: 'invalid access token',
                        retryable: false,
                      }),
                    )
                  } else {
                    sockets[1]!.close(4002)
                  }
                  await new Promise((resolve) => setTimeout(resolve, 20))
                  expect(sockets).toHaveLength(2)
                  expect(server.lastError()).toBe('AUTH_INVALID')
                  expect(server.isReconnecting()).toBe(false)
                }
                expect(api.refreshCredentials).toHaveBeenCalledTimes(1)
              } else {
                await new Promise((resolve) => setTimeout(resolve, 20))
                expect(sockets).toHaveLength(1)
                expect(server.isReconnecting()).toBe(false)
                expect(api.refreshCredentials).toHaveBeenCalledTimes(scenario === 'refresh-rejected' ? 1 : 0)
                expect(api.clearAuthorization).toHaveBeenCalledTimes(scenario.startsWith('revoked') ? 1 : 0)
                if (scenario.startsWith('revoked')) {
                  expect(api.clearAuthorization).toHaveBeenCalledWith(await vi.mocked(api.authenticate).mock.results[0]!.value)
                }
                if (scenario !== 'stopped')
                  expect(server.lastError()).toBe(
                    scenario.startsWith('replaced')
                      ? 'CONNECTION_REPLACED'
                      : scenario.startsWith('revoked')
                        ? 'DEVICE_REVOKED'
                        : 'AUTH_INVALID',
                  )
                if (scenario === 'refresh-rejected')
                  expect(logs.warn).toHaveBeenCalledWith('server control connection failed', {
                    code: 'AUTH_INVALID',
                    retryable: false,
                    phase: 'credential_refresh',
                    status: 401,
                  })
              }
            } finally {
              await server.stop()
            }
          },
        }
      }),
    )
  })

  it('recovers retryable refresh failures without spending the handshake retry', async () => {
    const rows = ['RATE_LIMITED', 'CONNECTION_FAILED', 'SERVER_CREDENTIALS_BUSY'] as const
    await runScenarios(
      rows.map((row, index) => {
        const code = row
        return {
          name: scenarioName(
            'recovers after a retryable refresh failure (%s) without spending the handshake retry',
            row,
            index,
          ),
          run: async () => {
            const sockets: FakeWebSocket[] = []
            let accessToken = 'old-access-value'
            const refreshCredentials = vi
              .fn()
              .mockRejectedValueOnce(
                new ServerApiError(
                  code,
                  'temporary refresh failure',
                  true,
                  code === 'RATE_LIMITED' ? 429 : undefined,
                  'credential_refresh',
                ),
              )
              .mockImplementation(async () => {
                accessToken = 'new-access-value'
              })
            const api = {
              baseUrl: 'https://dsh.r2049.cn',
              forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined,
              authenticate: vi.fn(async () => ({ accessToken })),
              refreshCredentials,
            } as unknown as HostServerApi
            const server = new HostServerConnection(
              { ...config(), reconnect: { enabled: true, initialDelayMs: 1, maxDelayMs: 1, jitter: 0 } },
              {
                schemaVersion: 1,
                deviceId: 'host-retry-refresh',
                name: 'Host',
                fingerprint: 'HOST',
                ...generateKeyPair(),
              },
              { trustedPeer: vi.fn() } as unknown as IdentityStore,
              api,
              { close: vi.fn(async () => undefined) } as unknown as ConnectionController,
              logger(),
              () => {
                const socket = new FakeWebSocket()
                sockets.push(socket)
                return socket
              },
            )
            try {
              server.start()
              await vi.waitFor(() => expect(sockets).toHaveLength(1))
              sockets[0]!.open()
              sockets[0]!.close(4002)
              await vi.waitFor(() => expect(sockets).toHaveLength(2))
              expect(server.lastError()).toBe(code)
              expect(server.isReconnecting()).toBe(true)
              sockets[1]!.open()
              expect(JSON.parse(sockets[1]!.sent[0]!).payload.accessToken).toBe('old-access-value')
              sockets[1]!.close(4002)
              await vi.waitFor(() => expect(sockets).toHaveLength(3))
              expect(refreshCredentials).toHaveBeenCalledTimes(2)
              expect(refreshCredentials).toHaveBeenNthCalledWith(2, 'old-access-value')
              sockets[2]!.open()
              expect(JSON.parse(sockets[2]!.sent[0]!).payload.accessToken).toBe('new-access-value')
              sockets[2]!.receive(createControlFrame('hello.ack', helloAck('control-retry-refresh')))
              await vi.waitFor(() => expect(server.isOnline()).toBe(true))
              expect(server.lastError()).toBeUndefined()
            } finally {
              await server.stop()
            }
          },
        }
      }),
    )
  })

  it('detaches a closed channel before RTC cleanup can race a replacement with the same ID', async () => {
    const connections = {
      closeConnection: vi.fn(async () => true),
      close: vi.fn(async () => undefined),
    }
    const server = new HostServerConnection(
      config(), { schemaVersion: 1, deviceId: 'host-1', name: 'Host', fingerprint: 'HOST', ...generateKeyPair() },
      {} as IdentityStore, {} as HostServerApi, connections as unknown as ConnectionController, logger(),
    )
    const internals = server as unknown as {
      tunnels: Map<string, unknown>
      dropTunnel(id: string): Promise<void>
    }
    const connectionId = 'connection-reused'
    let completeClose!: () => void
    const closing = new Promise<void>(resolve => { completeClose = resolve })
    const rtc = { close: () => closing }
    internals.tunnels.set(connectionId, { connectionId, rtc, channel: {} })
    const dropping = internals.dropTunnel(connectionId)
    expect(connections.closeConnection).toHaveBeenCalledOnce()
    const dataSocket = { close: vi.fn() }
    const draining = { close: vi.fn(async () => undefined) }
    const replacement = {
      connectionId,
      channel: { close: vi.fn(async () => undefined) },
      rtc: { close: vi.fn(async () => { throw new Error('RTC already gone') }) },
      drainingRtcs: new Set([draining]),
      dataSocket,
    }
    internals.tunnels.set(connectionId, replacement)
    completeClose()
    await dropping
    expect(connections.closeConnection).toHaveBeenCalledOnce()
    expect(replacement.channel.close).not.toHaveBeenCalled()
    expect(internals.tunnels.get(connectionId)).toBe(replacement)
    await server.stop()
    expect(replacement.channel.close).toHaveBeenCalledOnce()
    expect(replacement.rtc.close).toHaveBeenCalledOnce()
    expect(draining.close).toHaveBeenCalledOnce()
    expect(replacement.drainingRtcs.size).toBe(0)
    expect(dataSocket.close).toHaveBeenCalledOnce()
    expect(connections.close).toHaveBeenCalledOnce()
  })

  it('notifies the Server and closes the RTC when an authenticated channel is closed directly', async () => {
    const hostKeys = generateKeyPair()
    const clientKeys = generateKeyPair()
    const noise = new NoiseIkSession({ role: 'responder', localPrivateKey: hostKeys.privateKey,
      localPublicKey: hostKeys.publicKey, remotePublicKey: clientKeys.publicKey,
      prologue: createNoisePrologue('connection-1', 'host-1', 'client-1') })
    const initiator = new NoiseIkSession({ role: 'initiator', localPrivateKey: clientKeys.privateKey,
      localPublicKey: clientKeys.publicKey, remotePublicKey: hostKeys.publicKey,
      prologue: createNoisePrologue('connection-1', 'host-1', 'client-1') })
    const rtc = { send: vi.fn(async () => undefined), close: vi.fn(async () => undefined) }
    const dataSocket = { close: vi.fn() }
    const socket = new FakeWebSocket()
    socket.readyState = 1
    let channel: AuthenticatedPeerChannel | undefined
    const server = new HostServerConnection(
      config(), { schemaVersion: 1, deviceId: 'host-1', name: 'Host', fingerprint: 'HOST', ...hostKeys },
      {} as IdentityStore, { baseUrl: 'https://dsh.r2049.cn' } as HostServerApi,
      { accept: vi.fn(async (value: AuthenticatedPeerChannel) => { channel = value }), close: vi.fn(async () => undefined) } as unknown as ConnectionController,
      logger(), () => socket,
    )
    const requests: Array<{ connectionId: string; requestId: string; ticket: string }> = []
    const lease = new ControlLease('connection-1', 'ticket', payload => { requests.push(payload) }, () => {})
    lease.start()
    lease.acknowledge({ ...requests[0]!, ticket: 'confirmed', leaseMs: 300_000 })
    const tunnel = { connectionId: 'connection-1', membershipId: 'membership-1',
      peer: { deviceId: 'client-1', publicKey: clientKeys.publicKey }, noise, transport: 'p2p', rtc, dataSocket, lease }
    const internals = server as unknown as { socket: FakeWebSocket; tunnels: Map<string, unknown>; completeHandshake(tunnel: unknown, payload: unknown): Promise<void>; dropTunnel(id: string): Promise<void> }
    internals.socket = socket
    internals.tunnels.set('connection-1', tunnel)
    try {
      await internals.completeHandshake(tunnel, { connectionId: 'connection-1', targetDeviceId: 'host-1', step: 1, data: toBase64Url(initiator.writeHandshake()) })
      await channel!.close()
      await channel!.close()
      await internals.dropTunnel('connection-1')
      expect(socket.sent.map(raw => JSON.parse(raw)).filter(frame => frame.type === 'connection.lease.close'))
        .toEqual([expect.objectContaining({ payload: { connectionId: 'connection-1' } })])
      expect(rtc.close).toHaveBeenCalledOnce()
      expect(dataSocket.close).toHaveBeenCalledOnce()
      expect(lease.canDetach()).toBe(false)
      expect(internals.tunnels.size).toBe(0)
    } finally { lease.stop(); initiator.destroy(); await server.stop() }
  })

  it('disconnects an authenticated peer when its selected WebRTC channel fails', async () => {
    const keys = generateKeyPair(new Uint8Array(32).fill(15))
    const closeConnection = vi.fn(async () => true)
    const rtc = { close: vi.fn(async () => undefined) }
    const tunnel = {
      connectionId: 'connection-rtc',
      membershipId: 'membership-rtc',
      peer: { deviceId: 'client-rtc' },
      noise: { destroy: vi.fn() },
      transport: 'p2p',
      rtc,
      channel: {},
    }
    const server = new HostServerConnection(
      config(),
      { schemaVersion: 1, deviceId: 'host-rtc', name: 'Host', fingerprint: 'HOST', ...keys },
      { trustedPeer: vi.fn() } as unknown as IdentityStore,
      { baseUrl: 'https://dsh.r2049.cn' } as HostServerApi,
      { closeConnection } as unknown as ConnectionController,
      logger(),
      () => new FakeWebSocket(),
    )
    const internals = server as unknown as {
      tunnels: Map<string, unknown>
      handleRtcFailed(tunnel: unknown, rtc: unknown, error: Error): Promise<void>
    }
    internals.tunnels.set(tunnel.connectionId, tunnel)

    await internals.handleRtcFailed(tunnel, rtc, new Error('data channel closed'))

    expect(closeConnection).toHaveBeenCalledWith(tunnel.connectionId, 'CONNECTION_FAILED')
    expect(rtc.close).toHaveBeenCalledOnce()
    expect(internals.tunnels.has(tunnel.connectionId)).toBe(false)
  })

  it('releases only a negotiated share tunnel on a normal close, once and without a failure code', async () => {
    const closeConnection = vi.fn(async () => true)
    const server = new HostServerConnection(
      config(),
      { schemaVersion: 1, deviceId: 'host', name: 'Host', fingerprint: 'HOST', ...generateKeyPair() },
      {} as IdentityStore,
      { baseUrl: 'https://dsh.r2049.cn' } as HostServerApi,
      { closeConnection } as unknown as ConnectionController,
      logger(),
      () => new FakeWebSocket(),
    )
    const state = server as unknown as {
      tunnels: Map<string, unknown>
      negotiatedCapabilities: string[]
      handleFrame(frame: unknown): Promise<void>
    }
    const share = { stop: vi.fn() }
    state.tunnels.set('shared', { connectionId: 'shared', share, channel: {} })
    state.tunnels.set('account', { connectionId: 'account', channel: {} })
    const close = (connectionId: string) => state.handleFrame(createControlFrame('agent-share.closed', { connectionId }))
    state.negotiatedCapabilities = ['agent-share-v1']
    await close('shared')
    expect(share.stop).not.toHaveBeenCalled()
    state.negotiatedCapabilities.push('agent-share.close.v1')
    await close('account')
    await close('shared')
    await close('shared')
    expect([...state.tunnels.keys()]).toEqual(['account'])
    expect(share.stop).toHaveBeenCalledOnce()
    expect(closeConnection.mock.calls).toEqual([['shared', undefined]])
  })

  it('waits for the share close notification after RTC closes but still reports an unconfirmed loss', async () => {
    vi.useFakeTimers()
    try {
      const closeConnection = vi.fn(async () => true)
      const log = logger()
      const server = new HostServerConnection(
        config(),
        { schemaVersion: 1, deviceId: 'host', name: 'Host', fingerprint: 'HOST', ...generateKeyPair() },
        {} as IdentityStore,
        { baseUrl: 'https://dsh.r2049.cn' } as HostServerApi,
        { closeConnection } as unknown as ConnectionController,
        log,
        () => new FakeWebSocket(),
      )
      const state = server as unknown as {
        tunnels: Map<string, unknown>
        negotiatedCapabilities: string[]
        handleRtcClosed(tunnel: unknown, rtc: unknown): void
        handleFrame(frame: unknown): Promise<void>
      }
      state.negotiatedCapabilities = ['agent-share-v1', 'agent-share.close.v1']
      for (const connectionId of ['normal', 'lost']) {
        const rtc = { close: vi.fn(async () => undefined) }
        const tunnel = { connectionId, transport: 'p2p', share: { stop: vi.fn() }, rtc, channel: {} }
        state.tunnels.set(connectionId, tunnel)
        state.handleRtcClosed(tunnel, rtc)
      }
      await vi.advanceTimersByTimeAsync(500)
      expect(closeConnection).not.toHaveBeenCalled()
      await state.handleFrame(createControlFrame('agent-share.closed', { connectionId: 'normal' }))
      expect(log.warn).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(1)
      await vi.advanceTimersByTimeAsync(500)
      expect(log.warn).toHaveBeenCalledOnce()
      expect(closeConnection.mock.calls).toEqual([['normal', undefined], ['lost', 'CONNECTION_FAILED']])
      expect(state.tunnels.size).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })

  it('clears a pending share close timer when a new RTC takes over and still tears down once on its close', async () => {
    vi.useFakeTimers()
    try {
      const closeConnection = vi.fn(async () => true)
      const log = logger()
      const server = new HostServerConnection(
        config(),
        { schemaVersion: 1, deviceId: 'host', name: 'Host', fingerprint: 'HOST', ...generateKeyPair() },
        {} as IdentityStore,
        { baseUrl: 'https://dsh.r2049.cn' } as HostServerApi,
        { closeConnection } as unknown as ConnectionController,
        log,
        () => new FakeWebSocket(),
      )
      const state = server as unknown as {
        tunnels: Map<string, unknown>
        negotiatedCapabilities: string[]
        handleRtcClosed(tunnel: unknown, rtc: unknown): void
        adoptUpgradedRtc(
          tunnel: unknown,
          channel: unknown,
          rtc: unknown,
          mode: 'LAN' | 'P2P' | 'TURN',
          attemptId: string,
        ): Promise<number>
      }
      state.negotiatedCapabilities = ['agent-share-v1', 'agent-share.close.v1']
      const oldRtc = {
        onClose: vi.fn(() => () => undefined),
        onError: vi.fn(() => () => undefined),
        close: vi.fn(async () => undefined),
        send: vi.fn(),
      }
      let newRtcClose: (() => void) | undefined
      const newRtc = {
        onClose: vi.fn((handler: () => void) => { newRtcClose = handler; return () => undefined }),
        onError: vi.fn(() => () => undefined),
        close: vi.fn(async () => undefined),
        send: vi.fn(),
      }
      const channel = {
        upgradeTransport: vi.fn(async () => 0),
        releaseDrainingLeg: vi.fn(),
        close: vi.fn(async () => undefined),
      }
      const tunnel = {
        connectionId: 'shared-upgrade',
        transport: 'p2p',
        transportMode: 'P2P',
        rtc: oldRtc,
        channel,
        share: { stop: vi.fn() },
        drainingRtcs: undefined as Set<unknown> | undefined,
      }
      state.tunnels.set(tunnel.connectionId, tunnel)
      state.handleRtcClosed(tunnel, oldRtc)
      expect(vi.getTimerCount()).toBe(1)

      await state.adoptUpgradedRtc(tunnel, channel, newRtc, 'LAN', 'att-1')
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(closeConnection).not.toHaveBeenCalled()
      expect(state.tunnels.has(tunnel.connectionId)).toBe(true)

      const closeHandler = newRtcClose
      if (closeHandler === undefined) throw new Error('Missing upgraded RTC close handler')
      closeHandler()
      expect(vi.getTimerCount()).toBe(1)
      await vi.advanceTimersByTimeAsync(999)
      expect(closeConnection).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(closeConnection).toHaveBeenCalledTimes(1)
      expect(closeConnection).toHaveBeenCalledWith('shared-upgrade', 'CONNECTION_FAILED')
      expect(state.tunnels.has(tunnel.connectionId)).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
      expect(log.warn).toHaveBeenCalledWith('webrtc data channel failed; disconnecting peer', expect.objectContaining({
        reasonCode: 'RTC_CLOSED',
      }))
      closeHandler()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(closeConnection).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('closes an established WebRTC peer when the Server Control socket closes', async () => {
    const socket = new FakeWebSocket()
    const rtc = { close: vi.fn(async () => undefined) }
    const channel = { close: vi.fn(async () => undefined) }
    const connections = { close: vi.fn(async () => undefined) } as unknown as ConnectionController
    const server = new HostServerConnection(
      config(),
      { schemaVersion: 1, deviceId: 'host-rtc', name: 'Host', fingerprint: 'HOST', ...generateKeyPair() },
      { trustedPeer: vi.fn() } as unknown as IdentityStore,
      { baseUrl: 'https://dsh.r2049.cn', forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined, authenticate: vi.fn(async () => ({ accessToken: 'access-token' })) } as unknown as HostServerApi,
      connections,
      logger(),
      () => socket,
    )
    const internals = server as unknown as { tunnels: Map<string, unknown> }
    try {
      server.start()
      await flush()
      socket.open()
      socket.receive(createControlFrame('hello.ack', helloAck('control-rtc')))
      await vi.waitFor(() => expect(server.isOnline()).toBe(true))
      internals.tunnels.set('connection-rtc', { transport: 'p2p', rtc, channel })

      socket.close(1012, 'Server restart')

      await vi.waitFor(() => expect(channel.close).toHaveBeenCalledOnce())
      expect(rtc.close).toHaveBeenCalledOnce()
      expect(connections.close).toHaveBeenCalledOnce()
      expect(internals.tunnels.size).toBe(0)
    } finally {
      await server.stop()
    }
  })

  it('closes a confirmed RTC tunnel when control fails and automatic reconnect is disabled', async () => {
    const socket = new FakeWebSocket()
    const rtc = { close: vi.fn(async () => undefined) }
    const channel = { close: vi.fn(async () => undefined) }
    const connections = { close: vi.fn(async () => undefined) } as unknown as ConnectionController
    const cfg = config()
    const server = new HostServerConnection(
      { ...cfg, forceRelay: false },
      { schemaVersion: 1, deviceId: 'host-rtc', name: 'Host', fingerprint: 'HOST', ...generateKeyPair() },
      { trustedPeer: vi.fn() } as unknown as IdentityStore,
      { baseUrl: 'https://dsh.r2049.cn', forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined, authenticate: vi.fn(async () => ({ accessToken: 'access-token' })) } as unknown as HostServerApi,
      connections, logger(), () => socket, async () => undefined,
    )
    const requests: Array<{ connectionId: string; requestId: string; ticket: string }> = []
    const lease = new ControlLease('connection-rtc', 'ticket', payload => { requests.push(payload) }, () => {})
    lease.start()
    lease.acknowledge({ ...requests[0]!, ticket: 'confirmed', leaseMs: 300_000 })
    try {
      server.start()
      await flush()
      socket.open()
      socket.receive(createControlFrame('hello.ack', { ...helloAck('control-rtc'), capabilities: ['transport.p2p', 'transport.webrtc.resume.v1'] }))
      await vi.waitFor(() => expect(server.isOnline()).toBe(true))
      const internals = server as unknown as { tunnels: Map<string, unknown> }
      internals.tunnels.set('connection-rtc', { connectionId: 'connection-rtc', transport: 'p2p', rtc, channel, lease })
      socket.close(1012, 'Server restart')
      await vi.waitFor(() => expect(channel.close).toHaveBeenCalledOnce())
      expect(rtc.close).toHaveBeenCalledOnce()
      expect(internals.tunnels.size).toBe(0)
      expect(lease.canDetach()).toBe(false)
    } finally {
      await server.stop()
      lease.stop()
    }
  })

  it('retains confirmed RTC on recovery and falls back safely after a Server rollback', async () => {
    // Hosted Server shutdown closes with 4001/'server shutdown'; apps/server
    // uses 4009. Both must retain because the reason string is the semantic
    // key; the label only names the row.
    await runScenarios(['supported Server', 'rolled-back Server', 'recovery rejected', 'legacy recovery rejected', 'expired access token', 'Server unavailable', 'new gateway after 503', '4009 shutdown', '4001 shutdown', '4009 heartbeat timeout'].map(name => ({ name, run: async () => {
    const sockets: FakeWebSocket[] = []
    const forgetHostGateway = vi.fn(async () => {})
    const changeGateway = name === 'new gateway after 503'
    const discoverHostGateway = async () => changeGateway && forgetHostGateway.mock.calls.length > 0
      ? { origin: 'https://replacement.example', source: 'discovery' } : undefined
    const rtc = { close: vi.fn(async () => undefined) }
    const channel = { close: vi.fn(async () => undefined) }
    const cfg = config()
    const server = new HostServerConnection(
      // Backoff draws from [0, maxDelayMs]; keep the window tight so the
      // multi-step recovery scenario rows finish well inside the test timeout.
      { ...cfg, forceRelay: false, reconnect: { ...cfg.reconnect, enabled: true, initialDelayMs: 20, maxDelayMs: 120 } },
      { schemaVersion: 1, deviceId: 'host-rtc', name: 'Host', fingerprint: 'HOST', ...generateKeyPair() },
      { trustedPeer: vi.fn() } as unknown as IdentityStore,
      { baseUrl: 'https://dsh.r2049.cn', forgetHostGateway, discoverHostGateway, authenticate: vi.fn(async () => ({ accessToken: 'access-token' })), refreshCredentials: vi.fn(async () => undefined) } as unknown as HostServerApi,
      { close: vi.fn(async () => undefined) } as unknown as ConnectionController,
      logger(),
      () => { const socket = new FakeWebSocket(); sockets.push(socket); return socket },
      async () => undefined,
    )
    const requests: Array<{ connectionId: string; requestId: string; ticket: string }> = []
    const lease = new ControlLease('connection-rtc', 'ticket', payload => { requests.push(payload) }, () => {})
    lease.start()
    lease.acknowledge({ ...requests[0]!, ticket: 'confirmed', leaseMs: 300_000 })
    try {
      server.start()
      await flush()
      const socket = sockets[0]!
      socket.open()
      socket.receive(createControlFrame('hello.ack', { ...helloAck('control-rtc'), capabilities: ['transport.p2p', 'transport.webrtc.resume.v1'] }))
      await vi.waitFor(() => expect(server.isOnline()).toBe(true))
      const internals = server as unknown as { tunnels: Map<string, unknown> }
      internals.tunnels.set('connection-rtc', { connectionId: 'connection-rtc', transport: 'p2p', rtc, channel, lease })
      if (name === '4009 shutdown') socket.close(4009, 'server shutdown')
      else if (name === '4001 shutdown') socket.close(4001, 'server shutdown')
      else if (name === '4009 heartbeat timeout') socket.close(4009, 'heartbeat timeout')
      else socket.close(1012, 'Server restart')
      await vi.waitFor(() => expect(sockets).toHaveLength(2))
      expect(rtc.close).not.toHaveBeenCalled()
      expect(channel.close).not.toHaveBeenCalled()
      const next = sockets[1]!
      const unavailable = name === 'Server unavailable' || changeGateway
      if (unavailable) {
        if (changeGateway) next.onerror?.({ error: new Error('Unexpected server response: 503') })
        else next.close(1006, 'offline')
        await vi.waitFor(() => expect(sockets).toHaveLength(3))
        expect(rtc.close).toHaveBeenCalledTimes(changeGateway ? 1 : 0)
        expect(channel.close).toHaveBeenCalledTimes(changeGateway ? 1 : 0)
      }
      const reconnect = unavailable ? sockets[2]! : next
      reconnect.open()
      expect(JSON.parse(reconnect.sent[0]!).payload.recoveryTickets).toEqual(changeGateway ? undefined : ['confirmed'])
      if (name === 'rolled-back Server' || name === 'recovery rejected' || name === 'legacy recovery rejected' || name === 'expired access token') {
        // Keep each row's historical (code, reason) pair: 'legacy recovery
        // rejected' is 4002 + a distinct reason, not a shutdown.
        next.close(name === 'rolled-back Server' ? 4008 : name === 'recovery rejected' ? 4012 : 4002, name === 'legacy recovery rejected' ? 'recovery authorization rejected' : 'rejected')
        await vi.waitFor(() => expect(sockets).toHaveLength(3))
        const legacy = sockets[2]!
        legacy.open()
        if (name === 'expired access token') {
          expect(JSON.parse(legacy.sent[0]!).payload.recoveryTickets).toEqual(['confirmed'])
          expect(rtc.close).not.toHaveBeenCalled()
          legacy.receive(createControlFrame('hello.ack', { ...helloAck('recovered'), capabilities: ['transport.p2p', 'transport.webrtc.resume.v1'] }))
        } else {
          expect(JSON.parse(legacy.sent[0]!).payload.recoveryTickets).toBeUndefined()
          legacy.receive(createControlFrame('hello.ack', helloAck('legacy')))
        }
      } else {
        reconnect.receive(createControlFrame('hello.ack', { ...helloAck('recovered'), capabilities: ['transport.p2p', 'transport.webrtc.resume.v1'] }))
      }
      await vi.waitFor(() => expect(server.isOnline()).toBe(true))
      expect(internals.tunnels.size).toBe(changeGateway || ['rolled-back Server', 'recovery rejected', 'legacy recovery rejected'].includes(name) ? 0 : 1)
      expect(forgetHostGateway).toHaveBeenCalledTimes(unavailable ? 1 : 0)
    } finally {
      await server.stop()
      lease.stop()
    }
    expect(rtc.close).toHaveBeenCalledOnce()
    expect(channel.close).toHaveBeenCalledOnce()
    } })))
  })

  it('backs off the first reconnect after every close into the initial jitter window', async () => {
    await runScenarios([
      { name: '4001/server shutdown', code: 4001, reason: 'server shutdown' },
      { name: '4009/server shutdown', code: 4009, reason: 'server shutdown' },
      { name: '4009/heartbeat timeout', code: 4009, reason: 'heartbeat timeout' },
      { name: '1006/network drop', code: 1006, reason: '' },
    ].map(row => ({ name: row.name, run: async () => {
      vi.useFakeTimers()
      try {
        const sockets: FakeWebSocket[] = []
        const cfg = config()
        const server = new HostServerConnection(
          // First retry uses the configured initial window for every retryable close.
          { ...cfg, forceRelay: false, reconnect: { ...cfg.reconnect, enabled: true, initialDelayMs: 100, maxDelayMs: 400, jitter: 0 } },
          { schemaVersion: 1, deviceId: 'host-shutdown', name: 'Host', fingerprint: 'HOST', ...generateKeyPair() },
          { trustedPeer: vi.fn() } as unknown as IdentityStore,
          { baseUrl: 'https://dsh.r2049.cn', forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined, authenticate: vi.fn(async () => ({ accessToken: 'access-token' })) } as unknown as HostServerApi,
          { close: vi.fn(async () => undefined) } as unknown as ConnectionController,
          logger(), () => { const socket = new FakeWebSocket(); sockets.push(socket); return socket }, async () => undefined,
        )
        const random = vi.spyOn(Math, 'random')
        random.mockReturnValue(0.9)
        try {
          server.start()
          await vi.advanceTimersByTimeAsync(0)
          for (let round = 0; round < 3; round++) {
            sockets[round]!.open()
            sockets[round]!.receive(createControlFrame('hello.ack', helloAck('control-shutdown')))
            await vi.advanceTimersByTimeAsync(0)
            expect(server.isOnline()).toBe(true)
            // A short flap keeps the growing window; a stable connection resets it.
            if (round === 2) await vi.advanceTimersByTimeAsync(5_000)
            sockets[round]!.close(row.code, row.reason)
            await vi.advanceTimersByTimeAsync(0)
            const delay = round === 1 ? 190 : 95
            await vi.advanceTimersByTimeAsync(delay - 1)
            expect(sockets).toHaveLength(round + 1)
            await vi.advanceTimersByTimeAsync(1)
            expect(sockets).toHaveLength(round + 2)
            expect(server.isOnline()).toBe(false)
          }
        } finally { await server.stop() }
      } finally {
        vi.useRealTimers()
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
      }
    } })))
  })

  it('closes retained tunnels and stops retrying when the Server rejects the protocol version', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(1)
    const sockets: FakeWebSocket[] = []
    const rtc = { close: vi.fn(async () => undefined) }
    const channel = { close: vi.fn(async () => undefined) }
    const cfg = config()
    const server = new HostServerConnection(
      { ...cfg, forceRelay: false, reconnect: { ...cfg.reconnect, enabled: true } },
      { schemaVersion: 1, deviceId: 'host-rtc', name: 'Host', fingerprint: 'HOST', ...generateKeyPair() },
      { trustedPeer: vi.fn() } as unknown as IdentityStore,
      { baseUrl: 'https://dsh.r2049.cn', forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined, authenticate: vi.fn(async () => ({ accessToken: 'access-token' })) } as unknown as HostServerApi,
      { close: vi.fn(async () => undefined) } as unknown as ConnectionController,
      logger(), () => { const socket = new FakeWebSocket(); sockets.push(socket); return socket }, async () => undefined,
    )
    const requests: Array<{ connectionId: string; requestId: string; ticket: string }> = []
    const lease = new ControlLease('connection-rtc', 'ticket', payload => { requests.push(payload) }, () => {})
    lease.start()
    lease.acknowledge({ ...requests[0]!, ticket: 'confirmed', leaseMs: 300_000 })
    try {
      server.start()
      await vi.advanceTimersByTimeAsync(0)
      sockets[0]!.open()
      sockets[0]!.receive(createControlFrame('hello.ack', { ...helloAck('control-rtc'), capabilities: ['transport.p2p', 'transport.webrtc.resume.v1'] }))
      await vi.advanceTimersByTimeAsync(0)
      expect(server.isOnline()).toBe(true)
      const internals = server as unknown as { tunnels: Map<string, unknown> }
      internals.tunnels.set('connection-rtc', { connectionId: 'connection-rtc', transport: 'p2p', rtc, channel, lease })
      sockets[0]!.close(1012, 'Server restart')
      // Exercise the maximum jitter delay without racing a wall-clock timeout.
      await vi.advanceTimersByTimeAsync(cfg.reconnect.initialDelayMs - 1)
      expect(sockets).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(sockets).toHaveLength(2)
      sockets[1]!.open()
      sockets[1]!.close(4011, 'unsupported protocol version')
      await vi.advanceTimersByTimeAsync(0)
      expect(channel.close).toHaveBeenCalledOnce()
      expect(rtc.close).toHaveBeenCalledOnce()
      expect(internals.tunnels.size).toBe(0)
      expect(server.lastError()).toBe('UNSUPPORTED_VERSION')
      await vi.advanceTimersByTimeAsync(cfg.reconnect.maxDelayMs * 2)
      expect(sockets).toHaveLength(2)
    } finally {
      try { await server.stop(); lease.stop() }
      finally { vi.useRealTimers(); vi.restoreAllMocks() }
    }
  })

  it('keeps an authenticated Relay fallback when the parallel WebRTC negotiation later fails', async () => {
    const keys = generateKeyPair(new Uint8Array(32).fill(16))
    const closeConnection = vi.fn(async () => true)
    const rtc = { close: vi.fn(async () => undefined) }
    const tunnel = {
      connectionId: 'connection-negotiating',
      membershipId: 'membership-negotiating',
      peer: { deviceId: 'client-negotiating' },
      noise: { destroy: vi.fn() },
      transport: 'relay',
      rtc,
      channel: {},
    }
    const server = new HostServerConnection(
      config(),
      { schemaVersion: 1, deviceId: 'host-negotiating', name: 'Host', fingerprint: 'HOST', ...keys },
      { trustedPeer: vi.fn() } as unknown as IdentityStore,
      { baseUrl: 'https://dsh.r2049.cn' } as HostServerApi,
      { closeConnection } as unknown as ConnectionController,
      logger(),
      () => new FakeWebSocket(),
    )
    const internals = server as unknown as {
      tunnels: Map<string, unknown>
      handleRtcFailed(tunnel: unknown, rtc: unknown, error: Error): Promise<void>
    }
    internals.tunnels.set(tunnel.connectionId, tunnel)

    await internals.handleRtcFailed(tunnel, rtc, new Error('negotiation failed'))

    expect(tunnel.transport).toBe('relay')
    expect(tunnel.rtc).toBeUndefined()
    expect(rtc.close).toHaveBeenCalledOnce()
    expect(closeConnection).not.toHaveBeenCalled()
    expect(internals.tunnels.get(tunnel.connectionId)).toBe(tunnel)
    expect(tunnel.channel).toEqual({})
  })

  it('binds Noise replies to WebRTC when Server forwarding delivers the handshake before P2P selection', async () => {
    const hostKeys = generateKeyPair(new Uint8Array(32).fill(17))
    const clientKeys = generateKeyPair(new Uint8Array(32).fill(18))
    const socket = new FakeWebSocket()
    socket.open()
    let accepted: AuthenticatedPeerChannel | undefined
    const connections = {
      accept: vi.fn(async (channel: AuthenticatedPeerChannel) => { accepted = channel }),
    } as unknown as ConnectionController
    const server = new HostServerConnection(
      { ...config(), forceRelay: false },
      { schemaVersion: 1, deviceId: 'host-race', name: 'Host', fingerprint: 'HOST', ...hostKeys },
      {} as IdentityStore,
      {} as HostServerApi,
      connections,
      logger(),
      () => socket,
    )
    const rtcSend = vi.fn(async (_ciphertext: Uint8Array) => undefined)
    const rtc = {
      send: rtcSend,
      close: vi.fn(async () => undefined),
      selectedPathMode: vi.fn(() => 'LAN' as const),
    }
    const tunnel = {
      connectionId: 'connection-race',
      membershipId: 'membership-race',
      peer: {
        deviceId: 'client-race',
        name: 'Client',
        platform: 'linux',
        publicKey: clientKeys.publicKey,
        fingerprint: 'CLIENT',
        trustedAt: 1,
        membershipId: 'membership-race',
      },
      preferredTransports: ['lan', 'p2p', 'turn', 'relay'],
      noise: new NoiseIkSession({
        role: 'responder',
        localPrivateKey: hostKeys.privateKey,
        localPublicKey: hostKeys.publicKey,
        remotePublicKey: clientKeys.publicKey,
        prologue: createNoisePrologue('connection-race', 'host-race', 'client-race'),
      }),
      transport: 'negotiating',
      rtc,
    }
    const internals = server as unknown as {
      socket: FakeWebSocket
      negotiatedCapabilities: string[]
      tunnels: Map<string, unknown>
      handleTransportSelected(payload: unknown): Promise<void>
      handleHandshake(payload: unknown): Promise<void>
    }
    internals.socket = socket
    internals.negotiatedCapabilities = ['transport.lan', 'transport.p2p', 'transport.turn', 'transport.relay']
    internals.tunnels.set(tunnel.connectionId, tunnel)

    const clientNoise = new NoiseIkSession({
      role: 'initiator',
      localPrivateKey: clientKeys.privateKey,
      localPublicKey: clientKeys.publicKey,
      remotePublicKey: hostKeys.publicKey,
      prologue: createNoisePrologue('connection-race', 'host-race', 'client-race'),
    })
    await internals.handleHandshake({
      connectionId: tunnel.connectionId,
      targetDeviceId: 'host-race',
      step: 1,
      data: toBase64Url(clientNoise.writeHandshake()),
    })
    expect(accepted).toBeUndefined()
    expect(socket.sent).toHaveLength(0)

    await internals.handleTransportSelected({
      connectionId: tunnel.connectionId,
      targetDeviceId: 'host-race',
      transport: 'lan',
    })
    expect(tunnel).toMatchObject({ transport: 'lan', transportMode: 'LAN' })
    const handshakeReply = socket.sent.map(frame => JSON.parse(frame))
      .find(frame => frame.type === 'secure.handshake')
    clientNoise.readHandshake(fromBase64UrlForTest(handshakeReply.payload.data))

    const response = createRpcRequest('harness.transport.describe', {})
    await accepted!.send(response)

    expect(accepted?.mode).toBe('LAN')
    expect(rtcSend).toHaveBeenCalledOnce()
    expect(socket.sent.map(frame => JSON.parse(frame)).some(frame => frame.type === 'relay')).toBe(false)
    expect(decodeMessage(clientNoise.decrypt(rtcSend.mock.calls[0]![0]))).toEqual(response)
  })

  it('downgrades a selected LAN path for an older Server without transport.lan', () => {
    const server = new HostServerConnection(
      config(),
      {} as HostIdentity,
      {} as IdentityStore,
      {} as HostServerApi,
      {} as ConnectionController,
      logger(),
    )
    const socket = new FakeWebSocket()
    const rtc = {
      selectedPathMode: vi.fn(() => 'LAN' as const),
      diagnostics: vi.fn(() => undefined),
    }
    const tunnel = {
      connectionId: 'connection-lan-compat',
      peer: { deviceId: 'client-1' },
      noise: { destroy: vi.fn() },
      rtc,
      transport: 'negotiating',
    }
    const internals = server as unknown as {
      socket: FakeWebSocket
      negotiatedCapabilities: string[]
      tunnels: Map<string, unknown>
      handleRtcOpened(value: unknown, transport: 'lan' | 'p2p' | 'turn'): void
    }
    internals.socket = socket
    socket.open()
    internals.negotiatedCapabilities = ['transport.p2p', 'transport.relay']
    internals.tunnels.set(tunnel.connectionId, tunnel)

    internals.handleRtcOpened(tunnel, 'lan')

    expect(tunnel).toMatchObject({ transport: 'p2p' })
    expect(socket.sent.map(frame => JSON.parse(frame))).toContainEqual(expect.objectContaining({
      type: 'transport.selected',
      payload: expect.objectContaining({ transport: 'p2p' }),
    }))
  })

  it('rejects selected transports outside negotiated capabilities', async () => {
    const rows = [
      { negotiated: 'transport.turn', selected: 'p2p' as const, relay: true },
      { negotiated: 'transport.p2p', selected: 'turn' as const, relay: false },
    ] as const
    await runScenarios(
      rows.map((row, index) => {
        const { negotiated, selected, relay } = row
        return {
          name: scenarioName('rejects $selected when only $negotiated was negotiated', row, index),
          run: async () => {
            const server = new HostServerConnection(
              config(),
              {} as HostIdentity,
              {} as IdentityStore,
              {} as HostServerApi,
              {} as ConnectionController,
              logger(),
            )
            const rtc = {
              close: vi.fn(async () => undefined),
              diagnostics: vi.fn(() => undefined),
            }
            const tunnel = {
              connectionId: 'connection-1',
              peer: { deviceId: 'client-1' },
              noise: { destroy: vi.fn() },
              rtc,
              transport: 'negotiating',
            }
            const internals = server as unknown as {
              negotiatedCapabilities: string[]
              tunnels: Map<string, unknown>
              handleRtcOpened(value: unknown, transport: 'lan' | 'p2p' | 'turn'): void
            }
            internals.negotiatedCapabilities = relay ? [negotiated, 'transport.relay'] : [negotiated]
            internals.tunnels.set(tunnel.connectionId, tunnel)

            internals.handleRtcOpened(tunnel, selected)
            await flush()

            expect(rtc.close).toHaveBeenCalledOnce()
            if (relay) {
              expect(tunnel).toMatchObject({ transport: 'relay', rtc: undefined })
            } else {
              expect(internals.tunnels.has(tunnel.connectionId)).toBe(false)
              expect(tunnel.noise.destroy).toHaveBeenCalledOnce()
            }
          },
        }
      }),
    )
  })
})

function helloAck(connectionSessionId: string) {
  return {
    protocol: 1,
    serverVersion: '0.1.0',
    connectionSessionId,
    heartbeatIntervalMs: 25_000,
    maxControlFrameBytes: 65_536,
    maxRelayFrameBytes: 1_048_576,
  }
}

function config(): ResolvedConfig {
  return {
    modelShare: { enabled: true },
    terminal: { enabled: false },
    httpServerAllowlist: [],
    remoteRpcAllowlist: [],
    sidebar: { entry: 'standard' },
    loopback: { ports: [] },
    enabled: true,
    role: 'host',
    serverUrl: 'https://dsh.r2049.cn',
    deviceName: 'Host',
    forceRelay: true,
    rotatePinnedPeerKey: false,
    logLevel: 'error',
    reconnect: { enabled: false, initialDelayMs: 100, maxDelayMs: 1_000, jitter: 0 },
    codex: { enabled: false, binary: 'codex' },
    cursor: { enabled: false, binary: 'agent' },
  }
}

function logger(): SafeLogger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as SafeLogger
}

function fromBase64UrlForTest(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value.replaceAll('-', '+').replaceAll('_', '/'), 'base64'))
}

async function flush(): Promise<void> { await new Promise(resolve => setTimeout(resolve, 0)) }

describe('pinned peer identity rotation', () => {
  const OLD_KEY = generateKeyPair(new Uint8Array(32).fill(61)).publicKey
  const NEW_KEY = generateKeyPair(new Uint8Array(32).fill(62)).publicKey
  const stalePin: TrustedPeer = {
    deviceId: 'client-1',
    name: 'Phone',
    platform: 'android',
    publicKey: OLD_KEY,
    fingerprint: 'STALE',
    trustedAt: 1,
    membershipId: 'membership-1',
  }

  async function rotationHarness(opts: { rotate: boolean; descriptorMembershipId?: string }) {
    const peer = { ...stalePin, publicKey: NEW_KEY }
    const socket = new FakeWebSocket()
    const api = {
      baseUrl: 'https://dsh.r2049.cn',
      forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined,
      authenticate: vi.fn(async () => ({ accessToken: 'access-token-value' })),
      refreshCredentials: vi.fn(),
      deviceFor: vi.fn(async () => ({
        deviceId: peer.deviceId,
        name: peer.name,
        role: 'client',
        platform: peer.platform,
        identityKey: peer.publicKey,
        membershipId: opts.descriptorMembershipId ?? peer.membershipId!,
      })),
    } as unknown as HostServerApi
    const trustPeer = vi.fn(async (input: Omit<TrustedPeer, 'fingerprint' | 'trustedAt'>) => ({
      ...input,
      fingerprint: 'ROTATED',
      trustedAt: 2,
    }))
    const connections = {
      accept: vi.fn(async () => undefined),
      closeConnection: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    } as unknown as ConnectionController
    const identity = { schemaVersion: 1, deviceId: 'host-1', name: 'Host', fingerprint: 'HOST',
      ...generateKeyPair(new Uint8Array(32).fill(51)) } as unknown as HostIdentity
    const resolvedConfig = { ...config(), rotatePinnedPeerKey: opts.rotate } as ResolvedConfig
    const server = new HostServerConnection(
      resolvedConfig,
      identity,
      { trustedPeer: vi.fn(() => stalePin), trustPeer } as unknown as IdentityStore,
      api,
      connections,
      logger(),
      () => socket,
      undefined,
      () => ['harness.api.v1'],
      '0.1.0-rc.8',
    )
    try {
      server.start()
      await flush()
      socket.open()
      await flush()
      socket.receive(createControlFrame('hello.ack', {
        protocol: 1,
        serverVersion: '0.1.0',
        connectionSessionId: 'control-1',
        heartbeatIntervalMs: 25_000,
        maxControlFrameBytes: 65_536,
        maxRelayFrameBytes: 1_048_576,
        capabilities: ['transport.relay'],
      }))
      await flush()
      socket.receive(createControlFrame('connect.incoming', {
        connectionId: 'connection-rotation',
        clientDeviceId: 'client-1',
        clientIdentityKey: NEW_KEY,
        authorization: 'account',
        preferredTransports: ['relay'],
      }))
      await flush()
      const types = socket.sent.map(frame => (JSON.parse(frame) as { type?: string }).type)
      return { trustPeer, types }
    } finally {
      await server.stop()
    }
  }

  it('rejects stale pins without opt-in or with a different membership', async () => {
    const cases = [
      { name: 'rotation disabled', rotate: false },
      { name: 'cross-membership', rotate: true, descriptorMembershipId: 'membership-OTHER' },
    ]
    await runScenarios(cases.map(({ name, ...options }) => ({
      name,
      async run() {
        const { trustPeer, types } = await rotationHarness(options)
        expect(types).toContain('connect.rejected')
        expect(types).not.toContain('connect.accepted')
        expect(trustPeer).not.toHaveBeenCalled()
      },
    })))
  })

  it('rotates the stale pin for the same membership when opted in', async () => {
    const { trustPeer, types } = await rotationHarness({ rotate: true })
    expect(types).not.toContain('connect.rejected')
    expect(types).toContain('connect.accepted')
    expect(trustPeer).toHaveBeenCalledWith(expect.objectContaining({
      deviceId: 'client-1',
      publicKey: NEW_KEY,
      membershipId: 'membership-1',
    }))
  })
})

it('reconnects after temporary 1013 handshakes without spending another credential refresh', async () => {
  await runScenarios([
    { name: 'temporary failures before authentication recovery', closes: [1013, 1013, 4002] },
    { name: 'temporary failures after authentication recovery', closes: [4002, 1013, 1013] },
    { name: 'only temporary failures', closes: [1013, 1013] },
  ].map(row => ({ name: row.name, run: async () => {
    const sockets: FakeWebSocket[] = []
    let accessToken = 'old-access-value'
    const api = {
      baseUrl: 'https://dsh.r2049.cn',
      forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined,
      authenticate: vi.fn(async () => ({ accessToken })),
      refreshCredentials: vi.fn(async () => { accessToken = 'new-access-value' }),
      clearAuthorization: vi.fn(),
    }
    const server = new HostServerConnection(
      { ...config(), reconnect: { enabled: true, initialDelayMs: 1, maxDelayMs: 1, jitter: 0 } },
      { schemaVersion: 1, deviceId: 'host-temporary', name: 'Host', fingerprint: 'HOST', ...generateKeyPair() },
      {} as IdentityStore, api as unknown as HostServerApi,
      { close: vi.fn(async () => undefined) } as unknown as ConnectionController,
      logger(), () => { const socket = new FakeWebSocket(); sockets.push(socket); return socket },
    )
    try {
      server.start()
      for (const [index, code] of row.closes.entries()) {
        await vi.waitFor(() => expect(sockets).toHaveLength(index + 1))
        sockets[index]!.open()
        sockets[index]!.close(code)
      }
      await vi.waitFor(() => expect(sockets).toHaveLength(row.closes.length + 1))
      const last = sockets.at(-1)!
      last.open()
      expect(JSON.parse(last.sent[0]!).payload.accessToken).toBe(accessToken)
      last.receive(createControlFrame('hello.ack', helloAck('recovered-after-startup')))
      await vi.waitFor(() => expect(server.isOnline()).toBe(true))
      expect(api.refreshCredentials).toHaveBeenCalledTimes(row.closes.filter(code => code === 4002).length)
      expect(api.clearAuthorization).not.toHaveBeenCalled()
      expect(server.lastError()).toBeUndefined()
    } finally { await server.stop() }
  } })))
})

it('keeps reconnecting through non-protocol gateway 401 responses and becomes online after recovery', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-connection-gateway-'))
  let server: HostServerConnection | undefined
  try {
    const identity: HostIdentity = {
      schemaVersion: 1, deviceId: 'host-gateway', name: 'Host', fingerprint: 'HOST', ...generateKeyPair(),
    }
    const store = new ServerCredentialStore(directory)
    const initial = await store.save({
      serverUrl: 'https://dsh.r2049.cn', deviceId: identity.deviceId, authorizationMethod: 'account',
      accessToken: 'old-access-token-value', accessTokenExpiresAt: Date.now() - 1,
      refreshToken: 'old-refresh-token-value', refreshTokenExpiresAt: Date.now() + 86400000,
    })
    const responses = [
      new Response('<html>gateway challenge</html>', { status: 401 }),
      new Response('', { status: 401 }),
      new Response('{"detail":"gateway startup"}', { status: 401 }),
      new Response(JSON.stringify({
        accessToken: 'recovered-access-token', accessTokenExpiresAt: Date.now() + 600000,
        refreshToken: 'recovered-refresh-token', refreshTokenExpiresAt: initial.refreshTokenExpiresAt,
      }), { status: 200 }),
    ]
    const fetcher = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).endsWith('/api/v1/routing/host')) return new Response('', { status: 404 })
      expect(await store.load('https://dsh.r2049.cn', identity.deviceId)).toEqual(initial)
      return responses.shift()!
    })
    const api = new HostServerApi('https://dsh.r2049.cn', store, fetcher)
    const sockets: FakeWebSocket[] = []
    const logs = logger()
    server = new HostServerConnection(
      { ...config(), reconnect: { enabled: true, initialDelayMs: 1, maxDelayMs: 1, jitter: 0 } },
      identity, {} as IdentityStore, api,
      { close: vi.fn(async () => undefined) } as unknown as ConnectionController,
      logs, () => { const socket = new FakeWebSocket(); sockets.push(socket); return socket },
    )
    server.start()
    await vi.waitFor(() => expect(sockets).toHaveLength(1))
    sockets[0]!.open()
    expect(JSON.parse(sockets[0]!.sent[0]!).payload.accessToken).toBe('recovered-access-token')
    sockets[0]!.receive(createControlFrame('hello.ack', helloAck('gateway-recovered')))
    await vi.waitFor(() => expect(server!.isOnline()).toBe(true))
    expect(fetcher).toHaveBeenCalledTimes(5)
    expect(responses).toHaveLength(0)
    expect(logs.warn).not.toHaveBeenCalledWith('server control connection failed', expect.objectContaining({ code: 'AUTH_INVALID' }))
    expect((await store.load('https://dsh.r2049.cn', identity.deviceId))?.refreshToken).toBe('recovered-refresh-token')
  } finally {
    await server?.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

it('reconnects when the control WebSocket goes silent beyond 3x heartbeatIntervalMs, even on a half-open socket', async () => {
  vi.useFakeTimers()
  const sockets: FakeWebSocket[] = []
  const logs = logger()
  const api = {
    baseUrl: 'https://dsh.r2049.cn',
    forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined,
    authenticate: vi.fn(async () => ({ accessToken: 'access-token' })),
  } as unknown as HostServerApi
  const server = new HostServerConnection(
    { ...config(), reconnect: { enabled: true, initialDelayMs: 10, maxDelayMs: 100, jitter: 0 } },
    { schemaVersion: 1, deviceId: 'host-watchdog', name: 'Host', fingerprint: 'HOST', ...generateKeyPair() },
    { trustedPeer: () => undefined } as unknown as IdentityStore,
    api,
    { close: vi.fn(async () => undefined) } as unknown as ConnectionController,
    logs,
    () => {
      const socket = new FakeWebSocket()
      // Simulate a half-open TCP socket where close() does not fire onclose on its own.
      socket.close = vi.fn(() => { socket.readyState = 2 })
      sockets.push(socket)
      return socket
    },
  )
  try {
    server.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(sockets).toHaveLength(1)
    sockets[0]!.open()
    sockets[0]!.receive(createControlFrame('hello.ack', helloAck('watchdog-1')))
    await vi.advanceTimersByTimeAsync(0)
    expect(server.isOnline()).toBe(true)

    // Pings arriving inside the 75s window reset the silence watchdog.
    await vi.advanceTimersByTimeAsync(50_000)
    sockets[0]!.receive(createControlFrame('ping', { nonce: 'n-1' }))
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(50_000)
    expect(server.isOnline()).toBe(true)
    expect(sockets).toHaveLength(1)

    // Silence reaching 75_000ms after the last frame triggers close + reconnect.
    await vi.advanceTimersByTimeAsync(25_000)
    expect(logs.warn).toHaveBeenCalledWith(
      'server control heartbeat timeout; reconnecting',
      expect.objectContaining({ heartbeatIntervalMs: 25_000 }),
    )
    expect(server.isOnline()).toBe(false)

    await vi.advanceTimersByTimeAsync(200)
    expect(sockets).toHaveLength(2)
    sockets[1]!.open()
    sockets[1]!.receive(createControlFrame('hello.ack', helloAck('watchdog-2')))
    await vi.advanceTimersByTimeAsync(0)
    expect(server.isOnline()).toBe(true)
  } finally {
    await server.stop()
    expect(vi.getTimerCount()).toBe(0)
    vi.useRealTimers()
    vi.restoreAllMocks()
  }
})

it('completes watchdog reconnect and stop even when an async control frame handler is stalled, and ignores late completion', async () => {
  vi.useFakeTimers()
  const sockets: FakeWebSocket[] = []
  let resolveDeviceLookup: ((value: unknown) => void) | undefined
  const api = {
    baseUrl: 'https://dsh.r2049.cn',
    forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined,
    authenticate: vi.fn(async () => ({ accessToken: 'access-token' })),
    deviceFor: vi.fn(() => new Promise(resolve => { resolveDeviceLookup = resolve })),
  } as unknown as HostServerApi
  const server = new HostServerConnection(
    { ...config(), reconnect: { enabled: true, initialDelayMs: 10, maxDelayMs: 100, jitter: 0 } },
    { schemaVersion: 1, deviceId: 'host-stalled', name: 'Host', fingerprint: 'HOST', ...generateKeyPair() },
    { trustedPeer: () => undefined } as unknown as IdentityStore,
    api,
    { close: vi.fn(async () => undefined) } as unknown as ConnectionController,
    logger(),
    () => {
      const socket = new FakeWebSocket()
      socket.close = vi.fn(() => { socket.readyState = 2 })
      sockets.push(socket)
      return socket
    },
  )
  try {
    server.start()
    await vi.advanceTimersByTimeAsync(0)
    sockets[0]!.open()
    sockets[0]!.receive(createControlFrame('hello.ack', helloAck('stalled-1')))
    await vi.advanceTimersByTimeAsync(0)
    expect(server.isOnline()).toBe(true)

    // Start an async connect.incoming handler whose deviceFor lookup never resolves yet.
    const clientKeys = generateKeyPair()
    sockets[0]!.receive(createControlFrame('connect.incoming', {
      connectionId: 'conn-stalled-1',
      clientDeviceId: 'client-stalled-1',
      clientIdentityKey: clientKeys.publicKey,
      authorization: 'account',
      preferredTransports: ['relay'],
    }))
    await vi.advanceTimersByTimeAsync(0)
    expect(api.deviceFor).toHaveBeenCalledTimes(1)

    // Also simulate a lease callback setting readyState = 2 (CLOSING) without firing onclose.
    sockets[0]!.readyState = 2

    // Watchdog expiry still settles the half-open/CLOSING socket and reconnects despite the stalled handler.
    await vi.advanceTimersByTimeAsync(75_000)
    expect(server.isOnline()).toBe(false)
    await vi.advanceTimersByTimeAsync(200)
    expect(sockets).toHaveLength(2)
    sockets[1]!.open()
    sockets[1]!.receive(createControlFrame('hello.ack', helloAck('stalled-2')))
    await vi.advanceTimersByTimeAsync(0)
    expect(server.isOnline()).toBe(true)

    // Late resolution of the old socket's stalled deviceFor lookup must not send frames on sockets[1].
    const sentBefore = sockets[1]!.sent.length
    resolveDeviceLookup?.({
      deviceId: 'client-stalled-1',
      role: 'client',
      name: 'Client',
      platform: 'android',
      identityKey: clientKeys.publicKey,
      membershipId: 'membership-1',
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(sockets[1]!.sent).toHaveLength(sentBefore)
    expect(server.isOnline()).toBe(true)

    // Wire a real ControlLease onto an active tunnel and verify its heartbeat-expiry
    // callback path when socket.close() rejects non-WHATWG codes (like 1012) and
    // sets readyState = 2 (CLOSING) without emitting onclose.
    let closedCode: number | undefined
    const terminated = vi.fn()
    ;(sockets[1] as unknown as { terminate: () => void }).terminate = terminated
    sockets[1]!.close = vi.fn((code?: number) => {
      if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) {
        throw new Error('InvalidAccessError: close code out of range')
      }
      closedCode = code
      sockets[1]!.readyState = 2
    })
    const hostKeys = (server as unknown as { identity: { privateKey: string; publicKey: string; deviceId: string } }).identity
    const responder = new NoiseIkSession({
      role: 'responder',
      localPrivateKey: hostKeys.privateKey,
      localPublicKey: hostKeys.publicKey,
      remotePublicKey: clientKeys.publicKey,
      prologue: createNoisePrologue('conn-lease-1', hostKeys.deviceId, 'client-stalled-1'),
    })
    const initiator = new NoiseIkSession({
      role: 'initiator',
      localPrivateKey: clientKeys.privateKey,
      localPublicKey: clientKeys.publicKey,
      remotePublicKey: hostKeys.publicKey,
      prologue: createNoisePrologue('conn-lease-1', hostKeys.deviceId, 'client-stalled-1'),
    })
    const internals = server as unknown as {
      lastActiveAt?: number
      negotiatedCapabilities: string[]
      tunnels: Map<string, unknown>
      connections: { accept: ReturnType<typeof vi.fn> }
      completeHandshake(tunnel: unknown, payload: unknown): Promise<void>
    }
    internals.connections.accept = vi.fn(async () => undefined)
    internals.negotiatedCapabilities = ['transport.relay', 'transport.webrtc.resume']
    const leaseTunnel = {
      connectionId: 'conn-lease-1',
      membershipId: 'membership-1',
      peer: { deviceId: 'client-stalled-1', publicKey: clientKeys.publicKey },
      noise: responder,
      rtc: { send: vi.fn(async () => undefined), close: vi.fn(async () => undefined) },
      transport: 'p2p',
      recoveryTicket: 'lease-ticket-1',
    }
    internals.tunnels.set('conn-lease-1', leaseTunnel)
    await internals.completeHandshake(leaseTunnel, {
      connectionId: 'conn-lease-1',
      targetDeviceId: hostKeys.deviceId,
      step: 1,
      data: toBase64Url(initiator.writeHandshake()),
    })
    expect(leaseTunnel).toHaveProperty('lease')
    internals.lastActiveAt = Date.now() - 80_000
    ;(leaseTunnel as unknown as { lease: { tick(force?: boolean): void } }).lease.tick(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(closedCode).toBe(4009)
    expect(terminated).toHaveBeenCalledTimes(1)
    expect(sockets[1]!.onopen).toBeNull()
    expect(sockets[1]!.onmessage).toBeNull()
    expect(sockets[1]!.onerror).toBeTypeOf('function')
    expect(server.isOnline()).toBe(false)
    await vi.advanceTimersByTimeAsync(200)
    expect(sockets).toHaveLength(3)
    sockets[2]!.open()
    sockets[2]!.receive(createControlFrame('hello.ack', helloAck('stalled-3')))
    await vi.advanceTimersByTimeAsync(0)
    expect(server.isOnline()).toBe(true)
    initiator.destroy()
  } finally {
    await server.stop()
    expect(vi.getTimerCount()).toBe(0)
    vi.useRealTimers()
    vi.restoreAllMocks()
  }
})

it('automatically recovers from a stalled CONNECTING upgrade or stalled 4002 credential refresh, and disposes late-opening abandoned sockets', async () => {
  vi.useFakeTimers()
  const sockets: FakeWebSocket[] = []
  let resolveRefresh: (() => void) | undefined
  let resolveSlowLookup: ((value: unknown) => void) | undefined
  const api = {
    baseUrl: 'https://dsh.r2049.cn',
    forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined,
    authenticate: vi.fn(async () => ({ accessToken: 'access-token' })),
    refreshCredentials: vi.fn(() => new Promise<void>(resolve => { resolveRefresh = resolve })),
    deviceFor: vi.fn(() => new Promise(resolve => { resolveSlowLookup = resolve })),
  } as unknown as HostServerApi
  const server = new HostServerConnection(
    { ...config(), reconnect: { enabled: true, initialDelayMs: 10, maxDelayMs: 100, jitter: 0 } },
    { schemaVersion: 1, deviceId: 'host-cancel', name: 'Host', fingerprint: 'HOST', ...generateKeyPair() },
    {
      trustedPeer: () => undefined,
      trustPeer: vi.fn(async (input: Record<string, unknown>) => ({ ...input, fingerprint: 'CLIENT', trustedAt: 1 })),
    } as unknown as IdentityStore,
    api,
    { close: vi.fn(async () => undefined) } as unknown as ConnectionController,
    logger(),
    () => {
      const socket = new FakeWebSocket()
      if (sockets.length === 0) {
        // First socket remains stuck in CONNECTING (readyState 0) and throws on close() while CONNECTING,
        // but succeeds once readyState transitions to OPEN (1).
        const originalClose = socket.close.bind(socket)
        socket.close = vi.fn((code?: number, reason?: string) => {
          if (socket.readyState === 0) throw new Error('closing while CONNECTING')
          originalClose(code, reason)
        })
      }
      sockets.push(socket)
      return socket
    },
  )
  try {
    server.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(sockets).toHaveLength(1)

    // Without any manual reconnect(), the 30_000ms upgrade deadline automatically
    // abandons the stalled CONNECTING socket and opens a replacement socket.
    await vi.advanceTimersByTimeAsync(30_000)
    expect(sockets[0]!.onopen).toBeTypeOf('function')
    await vi.advanceTimersByTimeAsync(200)
    expect(sockets).toHaveLength(2)

    // Establish the second socket, then let the abandoned first socket finish opening:
    // the disposal onopen handler must immediately close sockets[0] (readyState -> 3)
    // and produce no sends, timers, or state changes on sockets[1].
    sockets[1]!.open()
    sockets[1]!.receive(createControlFrame('hello.ack', helloAck('cancel-2')))
    await vi.advanceTimersByTimeAsync(0)
    expect(server.isOnline()).toBe(true)
    const sentOnSecond = sockets[1]!.sent.length
    sockets[0]!.open()
    expect(sockets[0]!.readyState).toBe(3)
    expect(sockets[0]!.onopen).toBeNull()
    expect(sockets[1]!.sent).toHaveLength(sentOnSecond)

    // Close sockets[1] with 4002 so handleClose enters pending refreshCredentials.
    // Without calling reconnect(), the 15_000ms refresh timeout automatically settles
    // and reconnects onto sockets[2].
    sockets[1]!.close(4002, 'expired token')
    await vi.advanceTimersByTimeAsync(60)
    expect(api.refreshCredentials).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(15_000)
    await vi.advanceTimersByTimeAsync(200)
    expect(sockets).toHaveLength(3)
    sockets[2]!.open()
    sockets[2]!.receive(createControlFrame('hello.ack', helloAck('cancel-3')))
    await vi.advanceTimersByTimeAsync(0)
    expect(server.isOnline()).toBe(true)

    // Resolving the old refresh promise afterward must not mutate authRecoveryAttempted on the live connection.
    resolveRefresh?.()
    await vi.advanceTimersByTimeAsync(0)
    expect((server as unknown as { authRecoveryAttempted: boolean }).authRecoveryAttempted).toBe(false)

    // Verify that on a natural close, even if a preceding handler stays stalled beyond
    // the 50ms drain window, a queued terminal error (UNSUPPORTED_VERSION) is still
    // recorded and stops automatic retries.
    const clientKeys = generateKeyPair()
    sockets[2]!.receive(createControlFrame('connect.incoming', {
      connectionId: 'conn-drain-1',
      clientDeviceId: 'client-drain-1',
      clientIdentityKey: clientKeys.publicKey,
      authorization: 'account',
      preferredTransports: ['relay'],
    }))
    sockets[2]!.receive(createControlFrame('error', {
      code: 'UNSUPPORTED_VERSION',
      message: 'unsupported version',
      retryable: false,
    }))
    sockets[2]!.close(1000, 'closing after terminal error')
    await vi.advanceTimersByTimeAsync(200)
    expect(server.lastError()).toBe('UNSUPPORTED_VERSION')
    expect(server.isReconnecting()).toBe(false)
    expect(sockets).toHaveLength(3)
    resolveSlowLookup?.({
      deviceId: 'client-drain-1',
      role: 'client',
      name: 'Client',
      platform: 'android',
      identityKey: clientKeys.publicKey,
      membershipId: 'membership-1',
    })
    await vi.advanceTimersByTimeAsync(0)
  } finally {
    await server.stop()
    expect(vi.getTimerCount()).toBe(0)
    vi.useRealTimers()
    vi.restoreAllMocks()
  }
})

it('stops sending remaining fragments when a relay tunnel is dropped mid-send', async () => {
  const hostKeys = generateKeyPair(new Uint8Array(32).fill(71))
  const clientKeys = generateKeyPair(new Uint8Array(32).fill(72))
  const socket = new FakeWebSocket()
  socket.open()
  let accepted: AuthenticatedPeerChannel | undefined
  const server = new HostServerConnection(
    config(),
    { schemaVersion: 1, deviceId: 'host-frag', name: 'Host', fingerprint: 'HOST', ...hostKeys },
    { trustedPeer: () => undefined } as unknown as IdentityStore,
    { baseUrl: 'https://dsh.r2049.cn' } as HostServerApi,
    {
      accept: vi.fn(async (ch: AuthenticatedPeerChannel) => { accepted = ch }),
      closeConnection: vi.fn(async () => false),
      close: vi.fn(async () => undefined),
    } as unknown as ConnectionController,
    logger(),
    () => socket,
  )
  const noise = new NoiseIkSession({
    role: 'responder',
    localPrivateKey: hostKeys.privateKey,
    localPublicKey: hostKeys.publicKey,
    remotePublicKey: clientKeys.publicKey,
    prologue: createNoisePrologue('connection-frag', 'host-frag', 'client-frag'),
  })
  const initiator = new NoiseIkSession({
    role: 'initiator',
    localPrivateKey: clientKeys.privateKey,
    localPublicKey: clientKeys.publicKey,
    remotePublicKey: hostKeys.publicKey,
    prologue: createNoisePrologue('connection-frag', 'host-frag', 'client-frag'),
  })
  const tunnel = {
    connectionId: 'connection-frag',
    membershipId: 'membership-frag',
    peer: { deviceId: 'client-frag', publicKey: clientKeys.publicKey },
    noise,
    transport: 'relay',
  }
  const internals = server as unknown as {
    socket: FakeWebSocket
    tunnels: Map<string, unknown>
    completeHandshake(tunnel: unknown, payload: unknown): Promise<void>
    dropTunnel(id: string, code?: string): Promise<void>
  }
  internals.socket = socket
  internals.tunnels.set('connection-frag', tunnel)
  let relaySent = 0
  socket.onSend = frame => {
    if ((frame as { type?: unknown }).type === 'relay') {
      relaySent += 1
      if (relaySent === 1) void internals.dropTunnel('connection-frag', 'CONNECTION_FAILED')
    }
  }
  try {
    await internals.completeHandshake(tunnel, {
      connectionId: 'connection-frag',
      targetDeviceId: 'host-frag',
      step: 1,
      data: toBase64Url(initiator.writeHandshake()),
    })
    const largePayload = 'x'.repeat(200_000)
    await expect(
      accepted!.send(createRpcRequest('harness.api.call', { method: 'host.describe', rpcId: 'big-1', payload: { text: largePayload } })),
    ).rejects.toThrow(/Relay tunnel closed|Secure channel closed/)
    expect(relaySent).toBe(1)
  } finally {
    initiator.destroy()
    await server.stop()
  }
})

it('retires the old Relay data socket after WebRTC upgrade drain so idle close cannot drop the upgraded tunnel', async () => {
  const hostKeys = generateKeyPair(new Uint8Array(32).fill(81))
  const clientKeys = generateKeyPair(new Uint8Array(32).fill(82))
  const identity: HostIdentity = {
    schemaVersion: 1,
    deviceId: 'host-upgrade-retire',
    name: 'Host',
    fingerprint: 'HOST',
    ...hostKeys,
  }
  const peer: TrustedPeer = {
    deviceId: 'client-upgrade-retire',
    name: 'Phone',
    platform: 'android',
    publicKey: clientKeys.publicKey,
    fingerprint: 'CLIENT',
    trustedAt: 1,
    membershipId: 'membership-upgrade-retire',
  }
  const control = new FakeWebSocket()
  const dataSockets: FakeWebSocket[] = []
  const createWebSocket = vi.fn((url: string) => {
    if (url.endsWith('/ws/v1/connect')) return control
    const ws = new FakeWebSocket()
    dataSockets.push(ws)
    return ws
  })
  let accepted: AuthenticatedPeerChannel | undefined
  const closeConnection = vi.fn(async () => true)
  const connections = {
    accept: vi.fn(async (channel: AuthenticatedPeerChannel) => { accepted = channel }),
    closeConnection,
    close: vi.fn(async () => undefined),
  } as unknown as ConnectionController
  const api = {
    baseUrl: 'https://dsh.r2049.cn',
    forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined,
    authenticate: vi.fn(async () => ({ accessToken: 'access-token-value' })),
    deviceFor: vi.fn(async () => ({
      deviceId: peer.deviceId,
      name: peer.name,
      role: 'client',
      platform: peer.platform,
      identityKey: peer.publicKey,
      membershipId: peer.membershipId!,
    })),
    turnCredentials: vi.fn(async () => []),
  } as unknown as HostServerApi
  const lanStats = new Map([
    ['L1', { id: 'L1', type: 'local-candidate', candidateType: 'host', address: '192.168.1.10' }],
    ['R1', { id: 'R1', type: 'remote-candidate', candidateType: 'host', address: '192.168.1.20' }],
    ['P1', { id: 'P1', type: 'candidate-pair', localCandidateId: 'L1', remoteCandidateId: 'R1', state: 'succeeded', nominated: true }],
    ['T1', { id: 'T1', type: 'transport', selectedCandidatePairId: 'P1' }],
  ])
  const createdChannels: Array<{ readyState: string; close(): void }> = []
  const rtcFactory: RtcPeerConnectionFactory = {
    create() {
      const dc = {
        label: 'dsh', ordered: true, readyState: 'connecting' as 'connecting' | 'open' | 'closed',
        bufferedAmount: 0, binaryType: 'arraybuffer',
        onopen: null as (() => void) | null,
        onmessage: null as ((event: { data: ArrayBuffer | string }) => void) | null,
        onclose: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onbufferedamountlow: null as (() => void) | null,
        send: vi.fn(),
        close() { this.readyState = 'closed'; this.onclose?.() },
      }
      createdChannels.push(dc)
      const pc = {
        connectionState: 'new', iceConnectionState: 'new', iceGatheringState: 'new', signalingState: 'stable',
        onicecandidate: null,
        ondatachannel: null as ((event: { channel: typeof dc }) => void) | null,
        onconnectionstatechange: null, oniceconnectionstatechange: null, onicegatheringstatechange: null,
        createDataChannel: () => dc,
        createOffer: async () => ({ type: 'offer' as const, sdp: 'v=0\r\noffer' }),
        createAnswer: async () => ({ type: 'answer' as const, sdp: 'v=0\r\nanswer' }),
        setLocalDescription: async () => {
          pc.ondatachannel?.({ channel: dc })
          queueMicrotask(() => { dc.readyState = 'open'; dc.onopen?.() })
        },
        setRemoteDescription: async () => undefined,
        addIceCandidate: async () => undefined,
        getStats: async () => lanStats,
        close: vi.fn(),
      }
      return pc as unknown as ReturnType<RtcPeerConnectionFactory['create']>
    },
  }
  const log = logger()
  const server = new HostServerConnection(
    { ...config(), forceRelay: false },
    identity,
    { trustedPeer: () => peer } as unknown as IdentityStore,
    api,
    connections,
    log,
    createWebSocket,
    async () => rtcFactory,
  )
  const clientNoise = new NoiseIkSession({
    role: 'initiator',
    localPrivateKey: clientKeys.privateKey,
    localPublicKey: clientKeys.publicKey,
    remotePublicKey: hostKeys.publicKey,
    prologue: createNoisePrologue('conn-retire-ds', identity.deviceId, peer.deviceId),
  })
  try {
    server.start()
    await flush()
    control.open()
    control.receive(createControlFrame('hello.ack', {
      ...helloAck('control-retire'),
      capabilities: ['transport.lan', 'transport.p2p', 'transport.relay', 'transport.relay.attach'],
    }))
    control.receive(createControlFrame('connect.incoming', {
      connectionId: 'conn-retire-ds',
      clientDeviceId: peer.deviceId,
      clientIdentityKey: peer.publicKey,
      authorization: 'account',
      preferredTransports: ['lan', 'p2p', 'relay'],
      relayEndpoint: 'wss://relay.example/ws',
      relayTicket: 'dshrt.retire-ticket',
      relayNodeId: 'relay-1',
      relayEpoch: 1,
    }))
    await flush()
    control.receive(createControlFrame('transport.selected', {
      connectionId: 'conn-retire-ds',
      targetDeviceId: identity.deviceId,
      transport: 'relay',
    }))
    await flush()
    expect(dataSockets).toHaveLength(1)
    const oldDataSocket = dataSockets[0]!
    oldDataSocket.open()
    oldDataSocket.receive({ v: 1, id: 'r1', type: 'relay.ready', timestamp: Date.now(), payload: { connectionId: 'conn-retire-ds', epoch: 1 } })
    await flush()
    control.receive(createControlFrame('secure.handshake', {
      connectionId: 'conn-retire-ds',
      targetDeviceId: identity.deviceId,
      step: 1,
      data: toBase64Url(clientNoise.writeHandshake()),
    }))
    await flush()
    const reply = JSON.parse(control.sent.find(raw => JSON.parse(raw).type === 'secure.handshake')!)
    clientNoise.readHandshake(fromBase64UrlForTest(reply.payload.data))
    expect(accepted?.mode).toBe('Relay')

    const received: RemoteMessage[] = []
    accepted!.onMessage(msg => received.push(msg))
    const upgrader = accepted!.createTransportUpgradeHost!(async () => undefined)
    if (upgrader === undefined) throw new Error('Expected TransportUpgradeHost')
    await upgrader.offer({ attemptId: 'att-1', sdp: 'v=0\r\noffer' })
    const activated = await upgrader.activate({ attemptId: 'att-1', transport: 'lan' })
    expect(activated).toMatchObject({ activated: true, mode: 'LAN' })
    expect(accepted!.mode).toBe('Relay')

    // Trailing frame still in-flight on the old Relay dataSocket is delivered before drain completes.
    const trailing = createRpcRequest('harness.transport.describe', {})
    oldDataSocket.receive({
      v: 1,
      id: 'trail-0',
      type: 'relay',
      timestamp: Date.now(),
      payload: {
        connectionId: 'conn-retire-ds',
        targetDeviceId: identity.deviceId,
        counter: 0,
        ciphertext: toBase64Url(clientNoise.encrypt(encodeMessage(trailing))),
      },
    })
    await flush()
    expect(received).toHaveLength(1)

    // Confirming drain commits adoptRtc and retires/closes the old Relay dataSocket without dropping the upgraded LAN tunnel.
    const drained = await upgrader.drain({ attemptId: 'att-1', previousLegEndCounter: 1 })
    expect(drained).toMatchObject({ ok: true, drained: true })
    expect(accepted!.mode).toBe('LAN')
    expect(oldDataSocket.readyState).toBe(3)
    expect(oldDataSocket.onmessage).toBeNull()
    expect(oldDataSocket.onclose).toBeNull()
    expect(oldDataSocket.onerror).toBeNull()
    expect(closeConnection).not.toHaveBeenCalled()
    expect(log.warn).not.toHaveBeenCalledWith('relay data connection failed; disconnecting peer', expect.anything())
    expect((server as unknown as { tunnels: Map<string, unknown> }).tunnels.has('conn-retire-ds')).toBe(true)

    const upgradedChannel = createdChannels.at(-1)!
    expect(upgradedChannel.readyState).toBe('open')
    upgradedChannel.close()
    await flush()
    expect(log.warn).toHaveBeenCalledWith('webrtc data channel failed; disconnecting peer', expect.objectContaining({
      reasonCode: 'RTC_CLOSED',
    }))
    expect(closeConnection).toHaveBeenCalledWith('conn-retire-ds', 'CONNECTION_FAILED')

    await upgrader.closeAll()
  } finally {
    clientNoise.destroy()
    await server.stop()
  }
})

it('gates in-band transport upgrade on negotiated server and tunnel WebRTC capabilities', async () => {
  const rtcFactory: RtcPeerConnectionFactory = {
    create() {
      throw new Error('RTC factory should not be called during handshake gating test')
    },
  }
  const cases = [
    {
      name: 'relay-only server capabilities block upgrade and skip RTC warmup',
      capabilities: ['transport.relay'],
      webrtcEnabled: false,
      preferredTransports: ['relay'] as ('lan' | 'p2p' | 'turn' | 'relay')[],
      expectUpgrade: false,
      expectWarmup: false,
    },
    {
      name: 'hello.ack webrtcEnabled=false blocks upgrade and skips RTC warmup',
      capabilities: ['transport.lan', 'transport.p2p', 'transport.relay'],
      webrtcEnabled: false,
      preferredTransports: ['lan', 'p2p', 'relay'] as ('lan' | 'p2p' | 'turn' | 'relay')[],
      expectUpgrade: false,
      expectWarmup: false,
    },
    {
      name: 'relay-only tunnel on WebRTC server blocks upgrade',
      capabilities: ['transport.lan', 'transport.p2p', 'transport.relay'],
      webrtcEnabled: true,
      preferredTransports: ['relay'] as ('lan' | 'p2p' | 'turn' | 'relay')[],
      expectUpgrade: false,
      expectWarmup: true,
    },
    {
      name: 'WebRTC-negotiated tunnel falling back to Relay preserves in-band upgrade',
      capabilities: ['transport.lan', 'transport.p2p', 'transport.relay'],
      webrtcEnabled: true,
      preferredTransports: ['lan', 'p2p', 'relay'] as ('lan' | 'p2p' | 'turn' | 'relay')[],
      expectUpgrade: true,
      expectWarmup: true,
    },
  ]
  await runScenarios(cases.map((entry, index) => ({
    name: entry.name,
    run: async () => {
      const hostKeys = generateKeyPair(new Uint8Array(32).fill(90 + index * 2))
      const clientKeys = generateKeyPair(new Uint8Array(32).fill(91 + index * 2))
      const identity: HostIdentity = {
        schemaVersion: 1,
        deviceId: `host-upgrade-gate-${index}`,
        name: 'Host',
        fingerprint: 'HOST',
        ...hostKeys,
      }
      const peer: TrustedPeer = {
        deviceId: `client-upgrade-gate-${index}`,
        name: 'Phone',
        platform: 'android',
        publicKey: clientKeys.publicKey,
        fingerprint: 'CLIENT',
        trustedAt: 1,
        membershipId: `membership-upgrade-gate-${index}`,
      }
      const control = new FakeWebSocket()
      let accepted: AuthenticatedPeerChannel | undefined
      const connections = {
        accept: vi.fn(async (channel: AuthenticatedPeerChannel) => { accepted = channel }),
        close: vi.fn(async () => undefined),
        closeConnection: vi.fn(async () => true),
      } as unknown as ConnectionController
      const api = {
        baseUrl: 'https://dsh.r2049.cn',
        forgetHostGateway: async () => {},
        discoverHostGateway: async () => undefined,
        authenticate: vi.fn(async () => ({ accessToken: 'access-token-value' })),
        deviceFor: vi.fn(async () => ({
          deviceId: peer.deviceId,
          name: peer.name,
          role: 'client' as const,
          platform: peer.platform,
          clientVersion: '1.0.0',
          identityKey: peer.publicKey,
          online: true,
          membershipId: peer.membershipId!,
        })),
        turnCredentials: vi.fn(async () => []),
      } as unknown as HostServerApi
      const loadRtcFactory = vi.fn(async () => rtcFactory)
      const server = new HostServerConnection(
        { ...config(), forceRelay: false },
        identity,
        { trustedPeer: () => peer } as unknown as IdentityStore,
        api,
        connections,
        logger(),
        () => control,
        loadRtcFactory,
      )
      const connectionId = `conn-upgrade-gate-${index}`
      const clientNoise = new NoiseIkSession({
        role: 'initiator',
        localPrivateKey: clientKeys.privateKey,
        localPublicKey: clientKeys.publicKey,
        remotePublicKey: hostKeys.publicKey,
        prologue: createNoisePrologue(connectionId, identity.deviceId, peer.deviceId),
      })
      try {
        server.start()
        await flush()
        control.open()
        control.receive(createControlFrame('hello.ack', {
          ...helloAck(`control-upgrade-gate-${index}`),
          capabilities: entry.capabilities,
          webrtcEnabled: entry.webrtcEnabled,
        }))
        await flush()
        expect(loadRtcFactory).toHaveBeenCalledTimes(entry.expectWarmup ? 1 : 0)
        control.receive(createControlFrame('connect.incoming', {
          connectionId,
          clientDeviceId: peer.deviceId,
          clientIdentityKey: peer.publicKey,
          authorization: 'account',
          preferredTransports: entry.preferredTransports,
        }))
        await flush()
        control.receive(createControlFrame('transport.selected', {
          connectionId,
          targetDeviceId: identity.deviceId,
          transport: 'relay',
        }))
        await flush()
        control.receive(createControlFrame('secure.handshake', {
          connectionId,
          targetDeviceId: identity.deviceId,
          step: 1,
          data: toBase64Url(clientNoise.writeHandshake()),
        }))
        await flush()
        expect(accepted?.mode).toBe('Relay')
        if (entry.expectUpgrade) {
          expect(accepted?.createTransportUpgradeHost).toBeTypeOf('function')
          const upgrader = accepted!.createTransportUpgradeHost!(async () => undefined)
          expect(upgrader).toBeDefined()
          await upgrader?.closeAll()
        } else {
          expect(accepted?.createTransportUpgradeHost).toBeUndefined()
        }
      } finally {
        clientNoise.destroy()
        await server.stop()
      }
    },
  })))
})

it('isolates WebRTC signaling and selection on a single tunnel when hello.ack disables WebRTC', async () => {
  const hostKeys = generateKeyPair(new Uint8Array(32).fill(98))
  const activeKeys = generateKeyPair(new Uint8Array(32).fill(99))
  const rogueKeys = generateKeyPair(new Uint8Array(32).fill(100))
  const identity: HostIdentity = {
    schemaVersion: 1,
    deviceId: 'host-webrtc-disabled-isolation',
    name: 'Host',
    fingerprint: 'HOST',
    ...hostKeys,
  }
  const activePeer: TrustedPeer = {
    deviceId: 'client-active',
    name: 'Active Phone',
    platform: 'android',
    publicKey: activeKeys.publicKey,
    fingerprint: 'ACTIVE',
    trustedAt: 1,
    membershipId: 'membership-active',
  }
  const roguePeer: TrustedPeer = {
    deviceId: 'client-rogue',
    name: 'Rogue Phone',
    platform: 'harmony',
    publicKey: rogueKeys.publicKey,
    fingerprint: 'ROGUE',
    trustedAt: 1,
    membershipId: 'membership-rogue',
  }
  const control = new FakeWebSocket()
  const accepted: AuthenticatedPeerChannel[] = []
  const connections = {
    accept: vi.fn(async (channel: AuthenticatedPeerChannel) => { accepted.push(channel) }),
    close: vi.fn(async () => undefined),
    closeConnection: vi.fn(async () => true),
  } as unknown as ConnectionController
  const peers = new Map([[activePeer.deviceId, activePeer], [roguePeer.deviceId, roguePeer]])
  const api = {
    baseUrl: 'https://dsh.r2049.cn',
    forgetHostGateway: async () => {},
    discoverHostGateway: async () => undefined,
    authenticate: vi.fn(async () => ({ accessToken: 'access-token-value' })),
    deviceFor: vi.fn(async (deviceId: string) => {
      const target = peers.get(deviceId)!
      return {
        deviceId: target.deviceId,
        name: target.name,
        role: 'client' as const,
        platform: target.platform,
        clientVersion: '1.0.0',
        identityKey: target.publicKey,
        online: true,
        membershipId: target.membershipId!,
      }
    }),
    turnCredentials: vi.fn(async () => []),
  } as unknown as HostServerApi
  const server = new HostServerConnection(
    { ...config(), forceRelay: false },
    identity,
    { trustedPeer: (deviceId: string) => peers.get(deviceId) } as unknown as IdentityStore,
    api,
    connections,
    logger(),
    () => control,
    async () => ({ create() { throw new Error('RTC factory must not be used when server disables WebRTC') } }),
  )
  const activeNoise = new NoiseIkSession({
    role: 'initiator',
    localPrivateKey: activeKeys.privateKey,
    localPublicKey: activeKeys.publicKey,
    remotePublicKey: hostKeys.publicKey,
    prologue: createNoisePrologue('conn-active', identity.deviceId, activePeer.deviceId),
  })
  try {
    server.start()
    await flush()
    control.open()
    control.receive(createControlFrame('hello.ack', {
      ...helloAck('control-webrtc-disabled-isolation'),
      capabilities: ['transport.lan', 'transport.p2p', 'transport.relay'],
      webrtcEnabled: false,
    }))
    await flush()

    // Establish an active Relay tunnel for Client A.
    control.receive(createControlFrame('connect.incoming', {
      connectionId: 'conn-active',
      clientDeviceId: activePeer.deviceId,
      clientIdentityKey: activePeer.publicKey,
      authorization: 'account',
      preferredTransports: ['lan', 'p2p', 'relay'],
    }))
    await flush()
    control.receive(createControlFrame('transport.selected', {
      connectionId: 'conn-active',
      targetDeviceId: identity.deviceId,
      transport: 'relay',
    }))
    await flush()
    control.receive(createControlFrame('secure.handshake', {
      connectionId: 'conn-active',
      targetDeviceId: identity.deviceId,
      step: 1,
      data: toBase64Url(activeNoise.writeHandshake()),
    }))
    await flush()
    expect(accepted).toHaveLength(1)
    expect(accepted[0]?.mode).toBe('Relay')

    // Client B sends signaling and non-relay selection while webrtcEnabled=false.
    control.receive(createControlFrame('connect.incoming', {
      connectionId: 'conn-rogue',
      clientDeviceId: roguePeer.deviceId,
      clientIdentityKey: roguePeer.publicKey,
      authorization: 'account',
      preferredTransports: ['lan', 'p2p', 'relay'],
    }))
    await flush()
    control.receive(createControlFrame('signal.offer', {
      connectionId: 'conn-rogue',
      targetDeviceId: identity.deviceId,
      sdp: 'v=0 offer',
    }))
    control.receive(createControlFrame('signal.ice', {
      connectionId: 'conn-rogue',
      targetDeviceId: identity.deviceId,
      candidate: { candidate: 'candidate:0 1 udp 2122260223 192.168.1.5 5000 typ host' },
    }))
    control.receive(createControlFrame('signal.ice', {
      connectionId: 'conn-unknown',
      targetDeviceId: identity.deviceId,
      candidate: { candidate: 'candidate:0 1 udp 2122260223 192.168.1.6 5001 typ host' },
    }))
    await flush()
    expect(control.readyState).toBe(1)
    expect(control.sent.map(frame => JSON.parse(frame).type)).not.toContain('signal.answer')

    control.receive(createControlFrame('transport.selected', {
      connectionId: 'conn-rogue',
      targetDeviceId: identity.deviceId,
      transport: 'lan',
    }))
    await flush()

    expect(control.readyState).toBe(1)
    expect(connections.close).not.toHaveBeenCalled()
    const sentErrors = control.sent.map(frame => JSON.parse(frame)).filter(frame => frame.type === 'error')
    expect(sentErrors.map(frame => frame.payload)).toContainEqual(expect.objectContaining({
      code: 'CAPABILITY_NOT_SUPPORTED',
      connectionId: 'conn-rogue',
      retryable: false,
    }))
    expect(connections.closeConnection).not.toHaveBeenCalledWith('conn-active', expect.anything(), expect.anything())
  } finally {
    activeNoise.destroy()
    await server.stop()
  }
})

it('closes the draining WebRTC PeerConnection when the remote peer closes the drained old RTC data channel', async () => {
  const hostKeys = generateKeyPair(new Uint8Array(32).fill(87))
  const clientKeys = generateKeyPair(new Uint8Array(32).fill(88))
  const identity: HostIdentity = {
    schemaVersion: 1,
    deviceId: 'host-p2p-drain-close',
    name: 'Host',
    fingerprint: 'HOST',
    ...hostKeys,
  }
  const peer: TrustedPeer = {
    deviceId: 'client-p2p-drain-close',
    name: 'Phone',
    platform: 'android',
    publicKey: clientKeys.publicKey,
    fingerprint: 'CLIENT',
    trustedAt: 1,
    membershipId: 'membership-p2p-drain-close',
  }
  const control = new FakeWebSocket()
  let accepted: AuthenticatedPeerChannel | undefined
  const closeConnection = vi.fn(async () => true)
  const connections = {
    accept: vi.fn(async (channel: AuthenticatedPeerChannel) => { accepted = channel }),
    closeConnection,
    close: vi.fn(async () => undefined),
  } as unknown as ConnectionController
  const api = {
    baseUrl: 'https://dsh.r2049.cn',
    discoverHostGateway: async () => undefined,
    forgetHostGateway: async () => {},
    authenticate: vi.fn(async () => ({ accessToken: 'access-token-value' })),
    deviceFor: vi.fn(async () => ({
      deviceId: peer.deviceId,
      name: peer.name,
      role: 'client',
      platform: peer.platform,
      identityKey: peer.publicKey,
      membershipId: peer.membershipId!,
    })),
    turnCredentials: vi.fn(async () => []),
  } as unknown as HostServerApi
  const p2pStats = new Map([
    ['L1', { id: 'L1', type: 'local-candidate', candidateType: 'srflx', address: '203.0.113.10' }],
    ['R1', { id: 'R1', type: 'remote-candidate', candidateType: 'srflx', address: '198.51.100.20' }],
    ['P1', { id: 'P1', type: 'candidate-pair', localCandidateId: 'L1', remoteCandidateId: 'R1', state: 'succeeded', nominated: true }],
    ['T1', { id: 'T1', type: 'transport', selectedCandidatePairId: 'P1' }],
  ])
  const lanStats = new Map([
    ['L1', { id: 'L1', type: 'local-candidate', candidateType: 'host', address: '192.168.1.10' }],
    ['R1', { id: 'R1', type: 'remote-candidate', candidateType: 'host', address: '192.168.1.20' }],
    ['P1', { id: 'P1', type: 'candidate-pair', localCandidateId: 'L1', remoteCandidateId: 'R1', state: 'succeeded', nominated: true }],
    ['T1', { id: 'T1', type: 'transport', selectedCandidatePairId: 'P1' }],
  ])
  const pcs: Array<{ close: ReturnType<typeof vi.fn> }> = []
  const dcs: Array<{ readyState: 'connecting' | 'open' | 'closed'; onclose: (() => void) | null }> = []
  const rtcFactory: RtcPeerConnectionFactory = {
    create() {
      const stats = pcs.length === 0 ? p2pStats : lanStats
      const dc = {
        label: 'dsh', ordered: true, readyState: 'connecting' as 'connecting' | 'open' | 'closed',
        bufferedAmount: 0, binaryType: 'arraybuffer',
        onopen: null as (() => void) | null,
        onmessage: null as ((event: { data: ArrayBuffer | string }) => void) | null,
        onclose: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onbufferedamountlow: null as (() => void) | null,
        send: vi.fn(),
        close() { this.readyState = 'closed'; this.onclose?.() },
      }
      const pc = {
        connectionState: 'new', iceConnectionState: 'new', iceGatheringState: 'new', signalingState: 'stable',
        onicecandidate: null,
        ondatachannel: null as ((event: { channel: typeof dc }) => void) | null,
        onconnectionstatechange: null, oniceconnectionstatechange: null, onicegatheringstatechange: null,
        createDataChannel: () => dc,
        createOffer: async () => ({ type: 'offer' as const, sdp: 'v=0\r\noffer' }),
        createAnswer: async () => ({ type: 'answer' as const, sdp: 'v=0\r\nanswer' }),
        setLocalDescription: async () => {
          pc.ondatachannel?.({ channel: dc })
          queueMicrotask(() => { dc.readyState = 'open'; dc.onopen?.() })
        },
        setRemoteDescription: async () => undefined,
        addIceCandidate: async () => undefined,
        getStats: async () => stats,
        close: vi.fn(),
      }
      pcs.push(pc)
      dcs.push(dc)
      return pc as unknown as ReturnType<RtcPeerConnectionFactory['create']>
    },
  }
  const server = new HostServerConnection(
    { ...config(), forceRelay: false },
    identity,
    { trustedPeer: () => peer } as unknown as IdentityStore,
    api,
    connections,
    logger(),
    () => control,
    async () => rtcFactory,
  )
  const clientNoise = new NoiseIkSession({
    role: 'initiator',
    localPrivateKey: clientKeys.privateKey,
    localPublicKey: clientKeys.publicKey,
    remotePublicKey: hostKeys.publicKey,
    prologue: createNoisePrologue('conn-p2p-drain-close', identity.deviceId, peer.deviceId),
  })
  try {
    server.start()
    await vi.waitFor(() => expect(control.onopen).toBeTypeOf('function'))
    control.open()
    control.receive(createControlFrame('hello.ack', {
      ...helloAck('control-p2p-drain'),
      capabilities: ['transport.p2p', 'transport.relay'],
    }))
    control.receive(createControlFrame('connect.incoming', {
      connectionId: 'conn-p2p-drain-close',
      clientDeviceId: peer.deviceId,
      clientIdentityKey: peer.publicKey,
      authorization: 'account',
      preferredTransports: ['p2p', 'relay'],
    }))
    await flush()
    control.receive(createControlFrame('signal.offer', {
      connectionId: 'conn-p2p-drain-close',
      targetDeviceId: identity.deviceId,
      sdp: 'v=0\r\noffer',
    }))
    await flush()
    control.receive(createControlFrame('transport.selected', {
      connectionId: 'conn-p2p-drain-close',
      targetDeviceId: identity.deviceId,
      transport: 'p2p',
    }))
    await flush()
    control.receive(createControlFrame('secure.handshake', {
      connectionId: 'conn-p2p-drain-close',
      targetDeviceId: identity.deviceId,
      step: 1,
      data: toBase64Url(clientNoise.writeHandshake()),
    }))
    const reply = await vi.waitFor(() => {
      const frame = control.sent.map(raw => JSON.parse(raw)).find(frame => frame.type === 'secure.handshake')
      expect(frame).toBeDefined()
      return frame
    })
    clientNoise.readHandshake(fromBase64UrlForTest(reply.payload.data))
    expect(accepted?.mode).toBe('P2P')
    expect(pcs).toHaveLength(1)

    const upgrader = accepted!.createTransportUpgradeHost!(async () => undefined)
    if (upgrader === undefined) throw new Error('Expected TransportUpgradeHost')
    await upgrader.offer({ attemptId: 'att-p2p-lan', sdp: 'v=0\r\noffer' })
    const activated = await upgrader.activate({ attemptId: 'att-p2p-lan', transport: 'lan' })
    expect(activated).toMatchObject({ activated: true, mode: 'LAN' })

    // Simulate activate response plus an extra in-flight Host frame so drain awaits peer close on old RTC.
    await accepted!.send(createRpcRequest('harness.transport.describe', { step: 'activate-ack' }))
    await accepted!.send(createRpcRequest('harness.transport.describe', { step: 'in-flight-after-activate' }))

    const drained = await upgrader.drain({ attemptId: 'att-p2p-lan', previousLegEndCounter: 0 })
    expect(drained).toMatchObject({ ok: true, drained: true, previousLegEndCounter: 2 })
    expect(accepted!.mode).toBe('LAN')
    expect(pcs[0]!.close).not.toHaveBeenCalled()

    // Remote peer closing only the drained DataChannel must still close Host's old RTCPeerConnection.
    dcs[0]!.readyState = 'closed'
    dcs[0]!.onclose?.()
    await vi.waitFor(() => expect(pcs[0]!.close).toHaveBeenCalledOnce())
    expect(closeConnection).not.toHaveBeenCalled()

    await upgrader.closeAll()
  } finally {
    clientNoise.destroy()
    await server.stop()
  }
})

it.each(['host', 'client'] as const)('logs one safe RTC fallback summary when the %s selects Relay', async selector => {
  const hostKeys = generateKeyPair(new Uint8Array(32).fill(83))
  const clientKeys = generateKeyPair(new Uint8Array(32).fill(84))
  const identity: HostIdentity = {
    schemaVersion: 1,
    deviceId: 'host-rtc-fallback',
    name: 'Host',
    fingerprint: 'HOST',
    ...hostKeys,
  }
  const peer: TrustedPeer = {
    deviceId: 'client-rtc-fallback',
    name: 'Phone',
    platform: 'android',
    publicKey: clientKeys.publicKey,
    fingerprint: 'CLIENT',
    trustedAt: 1,
    membershipId: 'membership-rtc-fallback',
  }
  const control = new FakeWebSocket()
  const dataSockets: FakeWebSocket[] = []
  const createWebSocket = vi.fn((url: string) => {
    if (url.endsWith('/ws/v1/connect')) return control
    const ws = new FakeWebSocket()
    dataSockets.push(ws)
    return ws
  })
  let accepted: AuthenticatedPeerChannel | undefined
  const connections = {
    accept: vi.fn(async (channel: AuthenticatedPeerChannel) => { accepted = channel }),
    closeConnection: vi.fn(async () => true),
    close: vi.fn(async () => undefined),
  } as unknown as ConnectionController
  const log = logger()
  const stats = new Map([
    ['local', { id: 'local', type: 'local-candidate', candidateType: 'srflx', address: '203.0.113.10' }],
    ['remote', { id: 'remote', type: 'remote-candidate', candidateType: 'relay', address: '198.51.100.20' }],
    ['pair', { id: 'pair', type: 'candidate-pair', localCandidateId: 'local', remoteCandidateId: 'remote', state: 'failed' }],
  ])
  const pc = {
    connectionState: 'new', iceConnectionState: 'new', iceGatheringState: 'new', signalingState: 'stable',
    onicecandidate: null, ondatachannel: null,
    onconnectionstatechange: null as (() => void) | null,
    oniceconnectionstatechange: null as (() => void) | null,
    onicegatheringstatechange: null,
    setRemoteDescription: async () => undefined,
    createAnswer: async () => ({ type: 'answer' as const, sdp: 'v=0\r\nanswer' }),
    setLocalDescription: async () => undefined,
    addIceCandidate: async () => undefined,
    getStats: vi.fn(async () => stats),
    close: vi.fn(),
  }
  const server = new HostServerConnection(
    { ...config(), forceRelay: false },
    identity,
    { trustedPeer: () => peer } as unknown as IdentityStore,
    {
      baseUrl: 'https://dsh.r2049.cn',
      forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined,
      authenticate: vi.fn(async () => ({ accessToken: 'access-token-value' })),
      deviceFor: vi.fn(async () => ({
        deviceId: peer.deviceId, name: peer.name, role: 'client', platform: peer.platform,
        identityKey: peer.publicKey, membershipId: peer.membershipId!,
      })),
      turnCredentials: vi.fn(async () => []),
    } as unknown as HostServerApi,
    connections,
    log,
    createWebSocket,
    async () => ({ create: () => pc }) as unknown as RtcPeerConnectionFactory,
  )
  const clientNoise = new NoiseIkSession({
    role: 'initiator',
    localPrivateKey: clientKeys.privateKey,
    localPublicKey: clientKeys.publicKey,
    remotePublicKey: hostKeys.publicKey,
    prologue: createNoisePrologue('conn-rtc-fallback', identity.deviceId, peer.deviceId),
  })
  try {
    server.start()
    await flush()
    control.open()
    control.receive(createControlFrame('hello.ack', {
      ...helloAck('control-fallback'),
      capabilities: ['transport.p2p', 'transport.relay', 'transport.relay.attach', 'transport.relay.resume.v1'],
    }))
    control.receive(createControlFrame('connect.incoming', {
      connectionId: 'conn-rtc-fallback',
      clientDeviceId: peer.deviceId,
      clientIdentityKey: peer.publicKey,
      authorization: 'account',
      preferredTransports: ['p2p', 'relay'],
      relayEndpoint: 'wss://relay.example/ws',
      relayTicket: 'dshrt.fallback-ticket',
      relayNodeId: 'relay-1',
      relayEpoch: 7,
      relayRecoveryTicket: 'relay-lease-ticket',
    }))
    await flush()
    control.receive(createControlFrame('signal.offer', {
      connectionId: 'conn-rtc-fallback',
      targetDeviceId: identity.deviceId,
      sdp: 'v=0\r\noffer',
    }))
    await flush()
    const rtc = (server as unknown as { tunnels: Map<string, { rtc?: RtcDataChannelTransport }> })
      .tunnels.get('conn-rtc-fallback')?.rtc
    expect(rtc).toBeDefined()
    if (selector === 'host') {
      const failure = vi.spyOn(server as unknown as {
        handleRtcFailed: (...args: unknown[]) => Promise<void>
      }, 'handleRtcFailed').mockResolvedValueOnce(undefined)
      const closeHandler = [...(rtc as unknown as { closeHandlers: Set<() => void> }).closeHandlers][0]
      expect(closeHandler).toBeDefined()
      closeHandler!()
      expect(failure.mock.calls[0]?.[2]).toMatchObject({ code: 'RTC_CLOSED' })
      failure.mockRestore()
    }
    const originalDiagnostics = rtc!.diagnostics.bind(rtc)
    vi.spyOn(rtc!, 'diagnostics').mockImplementation(() => ({
      ...originalDiagnostics(),
      ...(selector === 'host' ? {
        connectionState: 'private.example',
        iceConnectionState: '203.0.113.10',
        iceGatheringState: 'credential=hidden',
      } : {}),
      selectedPath: {
        transport: 'turn', mode: 'TURN', relayUrl: 'turn:private.example?credential=hidden',
        localCandidateType: 'srflx', remoteCandidateType: 'relay',
        localAddressScope: 'public', remoteAddressScope: 'public',
        protocol: 'udp', relayProtocol: 'tcp', currentRoundTripTimeMs: 8,
        availableOutgoingBitrate: 1000,
      },
    }))
    // Handshake step 1 arrives while still negotiating; must stay buffered until relay.ready.
    control.receive(createControlFrame('secure.handshake', {
      connectionId: 'conn-rtc-fallback',
      targetDeviceId: identity.deviceId,
      step: 1,
      data: toBase64Url(clientNoise.writeHandshake()),
    }))
    await flush()
    expect(accepted).toBeUndefined()

    const selectRelay = () => control.receive(createControlFrame('transport.selected', {
      connectionId: 'conn-rtc-fallback',
      targetDeviceId: identity.deviceId,
      transport: 'relay',
    }))
    if (selector === 'host') {
      pc.iceGatheringState = 'complete'
      pc.iceConnectionState = 'failed'
      pc.oniceconnectionstatechange?.()
      await vi.waitFor(() => expect(dataSockets).toHaveLength(1))
      expect(accepted).toBeUndefined()
      selectRelay()
    } else {
      pc.iceGatheringState = 'gathering'
      selectRelay()
      await vi.waitFor(() => expect(dataSockets).toHaveLength(1))
      pc.iceConnectionState = 'failed'
      pc.oniceconnectionstatechange?.()
    }
    await flush()
    expect(dataSockets).toHaveLength(1)
    expect(accepted).toBeUndefined()
    const summaries = vi.mocked(log.warn).mock.calls.filter(([message]) =>
      message === 'webrtc negotiation failed; falling back to relay'
      || message === 'client selected relay during webrtc negotiation')
    expect(summaries).toHaveLength(1)
    expect(summaries[0]?.[1]).toMatchObject({
      rtcOfferCountThisTunnel: 1,
      rtcIceConnectionState: selector === 'host' ? 'unknown' : 'new',
      rtcIceGatheringState: selector === 'host' ? 'unknown' : 'gathering',
      rtcCandidateStatsCollected: selector === 'host',
    })
    expect(pc.getStats).toHaveBeenCalledTimes(selector === 'host' ? 1 : 0)
    if (selector === 'host') {
      expect(summaries[0]?.[1]).toMatchObject({
        rtcCandidatePairCount: 1,
        rtcCandidatePairLocalTypes: { srflx: 1 },
        rtcCandidatePairRemoteTypes: { relay: 1 },
      })
      const debugFields = vi.mocked(log.debug).mock.calls.find(([message]) =>
        message === 'webrtc negotiation failure diagnostics')?.[1]
      expect(debugFields).toMatchObject({
        rtcConnectionState: 'unknown',
        rtcIceConnectionState: 'unknown',
        rtcIceGatheringState: 'unknown',
        rtcSelectedPath: {
          transport: 'turn', mode: 'TURN', localCandidateType: 'srflx', remoteCandidateType: 'relay',
          protocol: 'udp', relayProtocol: 'tcp', currentRoundTripTimeMs: 8,
          availableOutgoingBitrate: 1000,
        },
      })
      expect(JSON.stringify(debugFields)).not.toMatch(/private\.example|credential=hidden/)
    } else {
      expect(summaries[0]?.[1]).not.toHaveProperty('rtcCandidatePairCount')
    }
    expect(JSON.stringify(summaries)).not.toMatch(/203\.0\.113\.10|198\.51\.100\.20|fallback-ticket|access-token-value|private\.example/)

    const ds = dataSockets[0]!
    ds.open()
    expect(JSON.parse(ds.sent[0]!)).toMatchObject({
      type: 'relay.attach',
      payload: { connectionId: 'conn-rtc-fallback', ticket: 'dshrt.fallback-ticket' },
    })
    ds.receive({ v: 1, id: 'ready', type: 'relay.ready', timestamp: Date.now(), payload: { connectionId: 'conn-rtc-fallback', epoch: 7 } })
    await vi.waitFor(() => expect(accepted).toBeDefined())

    const leaseReq = control.sent.map(raw => JSON.parse(raw)).find(frame => frame.type === 'connection.lease.request')
    expect(leaseReq?.payload).toMatchObject({ connectionId: 'conn-rtc-fallback', ticket: 'relay-lease-ticket' })

    const reply = control.sent.map(raw => JSON.parse(raw)).find(frame => frame.type === 'secure.handshake')
    clientNoise.readHandshake(fromBase64UrlForTest(reply.payload.data))
    const msg = createRpcRequest('harness.transport.describe', {})
    await accepted!.send(msg)
    expect(ds.sent.map(raw => JSON.parse(raw)).filter(frame => frame.type === 'relay')).toHaveLength(1)
    expect(control.sent.map(raw => JSON.parse(raw)).filter(frame => frame.type === 'relay')).toHaveLength(0)
  } finally {
    clientNoise.destroy()
    await server.stop()
  }
})

it('does not send connection.lease.request on a reconnecting Host socket before hello.ack', async () => {
  const hostKeys = generateKeyPair(new Uint8Array(32).fill(85))
  const clientKeys = generateKeyPair(new Uint8Array(32).fill(86))
  const sockets: FakeWebSocket[] = []
  const server = new HostServerConnection(
    { ...config(), forceRelay: false, reconnect: { enabled: true, initialDelayMs: 5, maxDelayMs: 10, jitter: 0 } },
    { schemaVersion: 1, deviceId: 'host-lease-gate', name: 'Host', fingerprint: 'HOST', ...hostKeys },
    { trustedPeer: () => undefined } as unknown as IdentityStore,
    { baseUrl: 'https://dsh.r2049.cn', forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined, authenticate: vi.fn(async () => ({ accessToken: 'access-token' })) } as unknown as HostServerApi,
    { accept: vi.fn(async () => undefined), close: vi.fn(async () => undefined), closeConnection: vi.fn(async () => true) } as unknown as ConnectionController,
    logger(),
    () => { const ws = new FakeWebSocket(); sockets.push(ws); return ws },
    async () => undefined,
  )
  const responder = new NoiseIkSession({
    role: 'responder',
    localPrivateKey: hostKeys.privateKey,
    localPublicKey: hostKeys.publicKey,
    remotePublicKey: clientKeys.publicKey,
    prologue: createNoisePrologue('conn-lease-gate', 'host-lease-gate', 'client-lease-gate'),
  })
  const initiator = new NoiseIkSession({
    role: 'initiator',
    localPrivateKey: clientKeys.privateKey,
    localPublicKey: clientKeys.publicKey,
    remotePublicKey: hostKeys.publicKey,
    prologue: createNoisePrologue('conn-lease-gate', 'host-lease-gate', 'client-lease-gate'),
  })
  try {
    server.start()
    await vi.waitFor(() => expect(sockets).toHaveLength(1))
    sockets[0]!.open()
    sockets[0]!.receive(createControlFrame('hello.ack', {
      ...helloAck('control-gate-1'),
      capabilities: ['transport.p2p', 'transport.webrtc.resume.v1'],
    }))
    await vi.waitFor(() => expect(server.isOnline()).toBe(true))
    const internals = server as unknown as {
      tunnels: Map<string, unknown>
      completeHandshake(tunnel: unknown, payload: unknown): Promise<void>
    }
    const tunnel = {
      connectionId: 'conn-lease-gate',
      membershipId: 'mem-1',
      peer: { deviceId: 'client-lease-gate', publicKey: clientKeys.publicKey },
      noise: responder,
      rtc: { send: vi.fn(async () => undefined), close: vi.fn(async () => undefined) },
      transport: 'p2p',
      recoveryTicket: 'initial-lease-ticket',
    }
    internals.tunnels.set('conn-lease-gate', tunnel)
    await internals.completeHandshake(tunnel, {
      connectionId: 'conn-lease-gate',
      targetDeviceId: 'host-lease-gate',
      step: 1,
      data: toBase64Url(initiator.writeHandshake()),
    })
    const initialReq = sockets[0]!.sent.map(raw => JSON.parse(raw)).find(frame => frame.type === 'connection.lease.request')
    expect(initialReq).toBeDefined()
    sockets[0]!.receive(createControlFrame('connection.lease.ack', {
      ...initialReq.payload,
      ticket: 'confirmed-lease-ticket',
      leaseMs: 300_000,
    }))
    await flush()

    // Control drops and reconnects; the new socket opens and sends hello, but hello.ack has not arrived yet.
    sockets[0]!.close(1012, 'restart')
    await vi.waitFor(() => expect(sockets).toHaveLength(2))
    sockets[1]!.open()
    expect(server.isOnline()).toBe(false)
    expect(sockets[1]!.sent.map(raw => JSON.parse(raw).type)).toEqual(['hello'])

    // Even if ControlLease ticks while the new socket is open before hello.ack, it must NOT emit an unauthenticated frame.
    ;(internals.tunnels.get('conn-lease-gate') as { lease?: ControlLease } | undefined)?.lease?.tick(true)
    expect(sockets[1]!.sent.map(raw => JSON.parse(raw).type)).toEqual(['hello'])

    // Once hello.ack arrives, the forced lease renewal fires immediately.
    sockets[1]!.receive(createControlFrame('hello.ack', {
      ...helloAck('control-gate-2'),
      capabilities: ['transport.p2p', 'transport.webrtc.resume.v1'],
    }))
    await vi.waitFor(() => expect(server.isOnline()).toBe(true))
    const renewedReq = sockets[1]!.sent.map(raw => JSON.parse(raw)).find(frame => frame.type === 'connection.lease.request')
    expect(renewedReq?.payload).toMatchObject({ connectionId: 'conn-lease-gate', ticket: 'confirmed-lease-ticket' })
  } finally {
    initiator.destroy()
    await server.stop()
  }
})

it('disconnects an authenticated peer when initial WebRTC DataChannel send fails asynchronously in native helper', async () => {
  const hostKeys = generateKeyPair(new Uint8Array(32).fill(87))
  const clientKeys = generateKeyPair(new Uint8Array(32).fill(88))
  const identity: HostIdentity = {
    schemaVersion: 1,
    deviceId: 'host-rtc-send-fail',
    name: 'Host',
    fingerprint: 'HOST',
    ...hostKeys,
  }
  const peer: TrustedPeer = {
    deviceId: 'client-rtc-send-fail',
    name: 'Phone',
    platform: 'android',
    publicKey: clientKeys.publicKey,
    fingerprint: 'CLIENT',
    trustedAt: 1,
    membershipId: 'membership-rtc-send-fail',
  }
  const control = new FakeWebSocket()
  let accepted: AuthenticatedPeerChannel | undefined
  const connections = {
    accept: vi.fn(async (channel: AuthenticatedPeerChannel) => { accepted = channel }),
    closeConnection: vi.fn(async () => true),
    close: vi.fn(async () => undefined),
  } as unknown as ConnectionController
  let remoteChannel: {
    label: string
    ordered: boolean
    readyState: 'connecting' | 'open' | 'closing' | 'closed'
    bufferedAmount: number
    binaryType: string
    onopen: (() => void) | null
    onmessage: ((event: { data: ArrayBuffer | string }) => void) | null
    onclose: (() => void) | null
    onerror: (() => void) | null
    onbufferedamountlow: (() => void) | null
    send: (data: ArrayBuffer | string) => void
    close: () => void
  } | undefined
  const pc = {
    connectionState: 'connected',
    iceConnectionState: 'connected',
    iceGatheringState: 'complete',
    signalingState: 'stable',
    onicecandidate: null,
    ondatachannel: null as ((event: { channel: NonNullable<typeof remoteChannel> }) => void) | null,
    onconnectionstatechange: null,
    oniceconnectionstatechange: null,
    onicegatheringstatechange: null,
    async setRemoteDescription() {
      remoteChannel = {
        label: 'dsh',
        ordered: true,
        readyState: 'open',
        bufferedAmount: 0,
        binaryType: 'arraybuffer',
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        onbufferedamountlow: null,
        send() {
          queueMicrotask(() => {
            remoteChannel?.onerror?.()
          })
        },
        close: vi.fn(),
      }
      this.ondatachannel?.({ channel: remoteChannel })
      remoteChannel.onopen?.()
    },
    async createAnswer() { return { type: 'answer' as const, sdp: 'v=0\r\nanswer' } },
    async setLocalDescription() {},
    async addIceCandidate() {},
    async getStats() { return [] },
    close: vi.fn(),
  }
  const server = new HostServerConnection(
    { ...config(), forceRelay: false },
    identity,
    { trustedPeer: () => peer } as unknown as IdentityStore,
    {
      baseUrl: 'https://dsh.r2049.cn',
      forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined,
      authenticate: vi.fn(async () => ({ accessToken: 'access-token-value' })),
      deviceFor: vi.fn(async () => ({
        deviceId: peer.deviceId, name: peer.name, role: 'client', platform: peer.platform,
        identityKey: peer.publicKey, membershipId: peer.membershipId!,
      })),
      turnCredentials: vi.fn(async () => []),
    } as unknown as HostServerApi,
    connections,
    logger(),
    () => control,
    async () => ({ create: () => pc }) as unknown as RtcPeerConnectionFactory,
  )
  const clientNoise = new NoiseIkSession({
    role: 'initiator',
    localPrivateKey: clientKeys.privateKey,
    localPublicKey: clientKeys.publicKey,
    remotePublicKey: hostKeys.publicKey,
    prologue: createNoisePrologue('conn-rtc-send-fail', identity.deviceId, peer.deviceId),
  })
  try {
    server.start()
    await flush()
    control.open()
    control.receive(createControlFrame('hello.ack', {
      ...helloAck('control-rtc-send-fail'),
      capabilities: ['transport.p2p', 'transport.relay'],
    }))
    control.receive(createControlFrame('connect.incoming', {
      connectionId: 'conn-rtc-send-fail',
      clientDeviceId: peer.deviceId,
      clientIdentityKey: peer.publicKey,
      authorization: 'account',
      preferredTransports: ['p2p', 'relay'],
    }))
    await flush()
    control.receive(createControlFrame('signal.offer', {
      connectionId: 'conn-rtc-send-fail',
      targetDeviceId: identity.deviceId,
      sdp: 'v=0\r\noffer',
    }))
    await flush()
    await vi.waitFor(() => expect(remoteChannel).toBeDefined())

    control.receive(createControlFrame('transport.selected', {
      connectionId: 'conn-rtc-send-fail',
      targetDeviceId: identity.deviceId,
      transport: 'p2p',
    }))
    await flush()
    control.receive(createControlFrame('secure.handshake', {
      connectionId: 'conn-rtc-send-fail',
      targetDeviceId: identity.deviceId,
      step: 1,
      data: toBase64Url(clientNoise.writeHandshake()),
    }))
    await vi.waitFor(() => expect(accepted).toBeDefined())
    const reply = control.sent.map(raw => JSON.parse(raw)).find(frame => frame.type === 'secure.handshake')
    clientNoise.readHandshake(fromBase64UrlForTest(reply.payload.data))

    await accepted!.send(createRpcRequest('harness.transport.describe', {}))
    await vi.waitFor(() => expect(connections.closeConnection).toHaveBeenCalledWith('conn-rtc-send-fail', 'CONNECTION_FAILED'))
    expect(pc.close).toHaveBeenCalled()
  } finally {
    clientNoise.destroy()
    await server.stop()
  }
})

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

it('keeps Host alive, releases draining native helper on transport-switch crash (#670), and falls back to real werift on next connection', async () => {
  if (process.platform === 'win32') return
  resetExternalNativeRtcCacheForTests()
  const sandboxDir = await mkdtemp(join(tmpdir(), 'dsh-switch-crash-'))
  const previousPidLog = process.env.DSH_TEST_HELPER_PID_LOG
  const pidLogPath = join(sandboxDir, 'helper-pids.log')
  process.env.DSH_TEST_HELPER_PID_LOG = pidLogPath

  const wrtcDir = join(sandboxDir, 'node_modules', '@roamhq', 'wrtc')
  await mkdir(wrtcDir, { recursive: true })
  await writeFile(join(sandboxDir, 'package.json'), '{"name":"switch-crash-fixture","private":true}\n', 'utf8')
  await writeFile(
    join(wrtcDir, 'index.js'),
    `
const fs = require('node:fs')
const pidLog = process.env.DSH_TEST_HELPER_PID_LOG
class FakeNativeDataChannel {
  constructor(label, ordered) {
    this.label = label
    this.ordered = ordered
    this.readyState = 'connecting'
    this.bufferedAmount = 0
    this.binaryType = 'arraybuffer'
    this.onopen = null
    this.onmessage = null
    this.onclose = null
    this.onerror = null
  }
  send() {}
  close() {
    if (this.readyState === 'closed') return
    this.readyState = 'closed'
    this.onclose && this.onclose()
  }
}
class FakeNativePeerConnection {
  constructor() {
    fs.appendFileSync(pidLog, String(process.pid) + '\\n')
    const count = fs.readFileSync(pidLog, 'utf8').trim().split('\\n').filter(Boolean).length
    this.spawnIndex = count
    this.connectionState = 'new'
    this.iceConnectionState = 'new'
    this.iceGatheringState = 'complete'
    this.signalingState = 'stable'
    this.onconnectionstatechange = null
    this.oniceconnectionstatechange = null
    this.onicegatheringstatechange = null
    this.onicecandidate = null
    this.ondatachannel = null
    this.channels = []
  }
  async createAnswer() { return { type: 'answer', sdp: 'v=0\\r\\nanswer' } }
  async setLocalDescription() {
    this.signalingState = 'stable'
    this.connectionState = 'connected'
    this.iceConnectionState = 'connected'
    this.onconnectionstatechange && this.onconnectionstatechange()
    this.oniceconnectionstatechange && this.oniceconnectionstatechange()
  }
  async setRemoteDescription() {
    this.signalingState = 'have-remote-offer'
    const dc = new FakeNativeDataChannel('dsh', true)
    this.channels.push(dc)
    this.ondatachannel && this.ondatachannel({ channel: dc })
    queueMicrotask(() => {
      dc.readyState = 'open'
      dc.onopen && dc.onopen()
    })
  }
  async addIceCandidate() {}
  async getStats() {
    const isP2p = this.spawnIndex === 1
    return new Map([
      ['L1', { id: 'L1', type: 'local-candidate', candidateType: isP2p ? 'srflx' : 'host', address: isP2p ? '203.0.113.10' : '192.168.1.10' }],
      ['R1', { id: 'R1', type: 'remote-candidate', candidateType: isP2p ? 'srflx' : 'host', address: isP2p ? '198.51.100.20' : '192.168.1.20' }],
      ['P1', { id: 'P1', type: 'candidate-pair', localCandidateId: 'L1', remoteCandidateId: 'R1', state: 'succeeded', nominated: true }],
      ['T1', { id: 'T1', type: 'transport', selectedCandidatePairId: 'P1' }],
    ])
  }
  close() {
    for (const ch of this.channels) ch.close()
    this.connectionState = 'closed'
    this.iceConnectionState = 'closed'
    this.onconnectionstatechange && this.onconnectionstatechange()
  }
}
exports.RTCPeerConnection = FakeNativePeerConnection
`,
    'utf8',
  )

  const hostKeys = generateKeyPair(new Uint8Array(32).fill(91))
  const clientKeys = generateKeyPair(new Uint8Array(32).fill(92))
  const identity: HostIdentity = {
    schemaVersion: 1,
    deviceId: 'host-switch-crash',
    name: 'Host',
    fingerprint: 'HOST',
    ...hostKeys,
  }
  const peer: TrustedPeer = {
    deviceId: 'client-switch-crash',
    name: 'Phone',
    platform: 'android',
    publicKey: clientKeys.publicKey,
    fingerprint: 'CLIENT',
    trustedAt: 1,
    membershipId: 'membership-switch-crash',
  }
  const control = new FakeWebSocket()
  const acceptedChannels = new Map<string, AuthenticatedPeerChannel>()
  const closeConnection = vi.fn(async () => true)
  const connections = {
    accept: vi.fn(async (channel: AuthenticatedPeerChannel) => {
      acceptedChannels.set(channel.security.connectionId, channel)
    }),
    closeConnection,
    close: vi.fn(async () => undefined),
  } as unknown as ConnectionController
  const api = {
    baseUrl: 'https://dsh.r2049.cn',
    discoverHostGateway: async () => undefined,
    forgetHostGateway: async () => {},
    authenticate: vi.fn(async () => ({ accessToken: 'access-token-value' })),
    deviceFor: vi.fn(async () => ({
      deviceId: peer.deviceId,
      name: peer.name,
      role: 'client',
      platform: peer.platform,
      identityKey: peer.publicKey,
      membershipId: peer.membershipId!,
    })),
    turnCredentials: vi.fn(async () => []),
  } as unknown as HostServerApi

  const crashEvents: number[] = []
  const nativeFactory = buildExternalNativeRtcFactory(
    process.execPath,
    join(sandboxDir, 'package.json'),
    {
      onUnexpectedCrash: () => {
        crashEvents.push(Date.now())
        disableExternalNativeRtc()
      },
    },
  )
  const rtcFactory = wrapNativeRuntimeFallbackFactory(
    nativeFactory,
    {},
    () => loadWeriftFactory(),
  )
  const server = new HostServerConnection(
    { ...config(), forceRelay: false },
    identity,
    { trustedPeer: () => peer } as unknown as IdentityStore,
    api,
    connections,
    logger(),
    () => control,
    async () => rtcFactory,
  )

  const noise1 = new NoiseIkSession({
    role: 'initiator',
    localPrivateKey: clientKeys.privateKey,
    localPublicKey: clientKeys.publicKey,
    remotePublicKey: hostKeys.publicKey,
    prologue: createNoisePrologue('conn-switch-crash', identity.deviceId, peer.deviceId),
  })
  const noise2 = new NoiseIkSession({
    role: 'initiator',
    localPrivateKey: clientKeys.privateKey,
    localPublicKey: clientKeys.publicKey,
    remotePublicKey: hostKeys.publicKey,
    prologue: createNoisePrologue('conn-after-crash', identity.deviceId, peer.deviceId),
  })

  let upgrader: ReturnType<NonNullable<AuthenticatedPeerChannel['createTransportUpgradeHost']>> | undefined
  let client2Rtc: RtcDataChannelTransport | undefined
  try {
    server.start()
    await vi.waitFor(() => expect(control.onopen).toBeTypeOf('function'))
    control.open()
    control.receive(createControlFrame('hello.ack', {
      ...helloAck('control-switch-crash'),
      capabilities: ['transport.lan', 'transport.p2p', 'transport.relay'],
    }))
    await vi.waitFor(() => expect(server.isOnline()).toBe(true))

    // 1. Establish initial P2P connection via isolated native helper #1.
    control.receive(createControlFrame('connect.incoming', {
      connectionId: 'conn-switch-crash',
      clientDeviceId: peer.deviceId,
      clientIdentityKey: peer.publicKey,
      authorization: 'account',
      preferredTransports: ['p2p', 'lan', 'relay'],
    }))
    await flush()
    control.receive(createControlFrame('signal.offer', {
      connectionId: 'conn-switch-crash',
      targetDeviceId: identity.deviceId,
      sdp: 'v=0\r\noffer',
    }))
    await vi.waitFor(async () => {
      const pids = (await readFile(pidLogPath, 'utf8')).trim().split('\n').filter(Boolean)
      expect(pids).toHaveLength(1)
    })
    await vi.waitFor(() => {
      const ans = control.sent.map(raw => JSON.parse(raw)).find(
        frame => frame.type === 'signal.answer' && frame.payload?.connectionId === 'conn-switch-crash',
      )
      expect(ans).toBeDefined()
    })
    control.receive(createControlFrame('transport.selected', {
      connectionId: 'conn-switch-crash',
      targetDeviceId: identity.deviceId,
      transport: 'p2p',
    }))
    await flush()
    control.receive(createControlFrame('secure.handshake', {
      connectionId: 'conn-switch-crash',
      targetDeviceId: identity.deviceId,
      step: 1,
      data: toBase64Url(noise1.writeHandshake()),
    }))
    await vi.waitFor(() => expect(acceptedChannels.get('conn-switch-crash')).toBeDefined(), { timeout: 5_000 })
    const reply1 = control.sent.map(raw => JSON.parse(raw)).find(
      frame => frame.type === 'secure.handshake' && frame.payload?.connectionId === 'conn-switch-crash',
    )
    expect(reply1).toBeDefined()
    noise1.readHandshake(fromBase64UrlForTest(reply1.payload.data))
    const accepted1 = acceptedChannels.get('conn-switch-crash')!
    expect(accepted1.mode).toBe('P2P')

    // 2. Start #670 two-phase upgrade (P2P -> LAN via helper #2), activate LAN, leaving helper #1 draining.
    upgrader = accepted1.createTransportUpgradeHost!(async () => undefined)
    if (upgrader === undefined) throw new Error('Expected TransportUpgradeHost')
    await upgrader.offer({ attemptId: 'att-switch-crash', sdp: 'v=0\r\noffer' })
    const activated = await upgrader.activate({ attemptId: 'att-switch-crash', transport: 'lan' })
    expect(activated).toMatchObject({ activated: true, mode: 'LAN' })

    const pidsAfterActivate = (await readFile(pidLogPath, 'utf8')).trim().split('\n').filter(Boolean).map(Number)
    expect(pidsAfterActivate).toHaveLength(2)
    const [helper1Pid, helper2Pid] = pidsAfterActivate as [number, number]
    expect(isPidAlive(helper1Pid)).toBe(true)
    expect(isPidAlive(helper2Pid)).toBe(true)

    // Trigger in-flight Host frames after activate, then commit two-phase drain so helper #1 stays in drainingRtcs.
    await accepted1.send(createRpcRequest('harness.transport.describe', { step: 'before-drain-1' }))
    await accepted1.send(createRpcRequest('harness.transport.describe', { step: 'before-drain-2' }))
    const drained = await upgrader.drain({ attemptId: 'att-switch-crash', previousLegEndCounter: 0 })
    expect(drained).toMatchObject({ ok: true, drained: true })
    expect(accepted1.mode).toBe('LAN')
    expect(isPidAlive(helper1Pid)).toBe(true)

    // Crash helper #2 while old helper #1 is still draining.
    process.kill(helper2Pid, 'SIGKILL')

    // 3. Host survives, drops the failed connection, disables native RTC, and releases draining helper #1.
    await vi.waitFor(() => expect(closeConnection).toHaveBeenCalledWith('conn-switch-crash', 'CONNECTION_FAILED'), { timeout: 5_000 })
    expect(server.isOnline()).toBe(true)
    expect(isExternalNativeRtcDisabled()).toBe(true)
    expect(crashEvents).toHaveLength(1)
    await vi.waitFor(() => expect(isPidAlive(helper1Pid)).toBe(false), { timeout: 5_000 })
    await upgrader.closeAll()

    // 4. Subsequent connection establishes over real built-in werift without spawning any new native helper.
    const clientWeriftFactory = await loadWeriftFactory()
    expect(clientWeriftFactory).toBeDefined()
    const client2Frames: Uint8Array[] = []
    client2Rtc = new RtcDataChannelTransport({
      role: 'initiator',
      factory: clientWeriftFactory!,
      negotiateTimeoutMs: 15_000,
      onSignal: signal => {
        if (signal.type === 'offer') {
          control.receive(createControlFrame('signal.offer', {
            connectionId: 'conn-after-crash',
            targetDeviceId: identity.deviceId,
            sdp: signal.sdp,
          }))
        } else if (signal.type === 'ice') {
          control.receive(createControlFrame('signal.ice', {
            connectionId: 'conn-after-crash',
            targetDeviceId: identity.deviceId,
            candidate: signal.candidate,
          }))
        }
      },
    })
    client2Rtc.onMessage(frame => client2Frames.push(frame))
    control.onSend = raw => {
      const frame = raw as { type?: string; payload?: { connectionId?: string; sdp?: string; candidate?: unknown } }
      if (frame.payload?.connectionId !== 'conn-after-crash') return
      if (frame.type === 'signal.answer' && typeof frame.payload.sdp === 'string') {
        client2Rtc?.handleSignal({ type: 'answer', sdp: frame.payload.sdp })
      } else if (frame.type === 'signal.ice') {
        client2Rtc?.handleSignal({ type: 'ice', candidate: (frame.payload.candidate ?? null) as never })
      }
    }

    control.receive(createControlFrame('connect.incoming', {
      connectionId: 'conn-after-crash',
      clientDeviceId: peer.deviceId,
      clientIdentityKey: peer.publicKey,
      authorization: 'account',
      preferredTransports: ['lan', 'p2p', 'relay'],
    }))
    await client2Rtc.connect()

    const selectedMode2 = client2Rtc.selectedTransport() ?? 'lan'
    expect(['lan', 'p2p']).toContain(selectedMode2)
    control.receive(createControlFrame('transport.selected', {
      connectionId: 'conn-after-crash',
      targetDeviceId: identity.deviceId,
      transport: selectedMode2,
    }))
    control.receive(createControlFrame('secure.handshake', {
      connectionId: 'conn-after-crash',
      targetDeviceId: identity.deviceId,
      step: 1,
      data: toBase64Url(noise2.writeHandshake()),
    }))
    await vi.waitFor(() => expect(acceptedChannels.get('conn-after-crash')).toBeDefined(), { timeout: 10_000 })
    const reply2 = control.sent.map(raw => JSON.parse(raw)).find(
      frame => frame.type === 'secure.handshake' && frame.payload?.connectionId === 'conn-after-crash',
    )
    expect(reply2).toBeDefined()
    noise2.readHandshake(fromBase64UrlForTest(reply2.payload.data))

    const accepted2 = acceptedChannels.get('conn-after-crash')!
    expect(['LAN', 'P2P']).toContain(accepted2.mode)

    const probeMsg = createRpcRequest('harness.transport.describe', { phase: 'werift-after-crash' })
    await accepted2.send(probeMsg)
    await vi.waitFor(() => expect(client2Frames).toHaveLength(1), { timeout: 10_000 })
    expect(decodeMessage(noise2.decrypt(client2Frames[0]!))).toEqual(probeMsg)

    const finalPids = (await readFile(pidLogPath, 'utf8')).trim().split('\n').filter(Boolean)
    expect(finalPids).toHaveLength(2)
  } finally {
    control.onSend = undefined
    if (previousPidLog === undefined) delete process.env.DSH_TEST_HELPER_PID_LOG
    else process.env.DSH_TEST_HELPER_PID_LOG = previousPidLog
    await client2Rtc?.close().catch(() => undefined)
    await upgrader?.closeAll().catch(() => undefined)
    noise1.destroy()
    noise2.destroy()
    await server.stop()
    resetExternalNativeRtcCacheForTests()
    await rm(sandboxDir, { recursive: true, force: true })
  }
}, 25_000)

it('prioritizes interactive responses over queued large responses and reports secure channel closure instead of Control lease expired', async () => {
  await runScenarios((['Relay', 'P2P'] as const).map(mode => ({
    name: mode,
    run: () => verifyResponsePriority(mode),
  })))
})

async function verifyResponsePriority(mode: 'Relay' | 'P2P') {
  const hostKeys = generateKeyPair(new Uint8Array(32).fill(87))
  const clientKeys = generateKeyPair(new Uint8Array(32).fill(88))
  const initiator = new NoiseIkSession({
    role: 'initiator',
    localPrivateKey: clientKeys.privateKey,
    localPublicKey: clientKeys.publicKey,
    remotePublicKey: hostKeys.publicKey,
    prologue: createNoisePrologue('conn-prio', 'host-prio', 'client-prio'),
  })
  const responder = new NoiseIkSession({
    role: 'responder',
    localPrivateKey: hostKeys.privateKey,
    localPublicKey: hostKeys.publicKey,
    remotePublicKey: clientKeys.publicKey,
    prologue: createNoisePrologue('conn-prio', 'host-prio', 'client-prio'),
  })
  responder.readHandshake(initiator.writeHandshake())
  initiator.readHandshake(responder.writeHandshake())

  const incomingCodec = new SecureMessageCodec()
  const deliveredOrder: string[] = []
  let releaseFirstFrame!: () => void
  let failNextFrame = false
  let frameCount = 0
  const lease = new ControlLease('conn-prio', 'ticket-prio', () => {}, () => {})
  lease.start()

  const channel = new ServerNoiseChannel(
    {
      connectionId: 'conn-prio',
      membershipId: 'mem-prio',
      peer: {
        deviceId: 'client-prio',
        name: 'Phone',
        platform: 'android',
        publicKey: clientKeys.publicKey,
        fingerprint: 'CLIENT',
        trustedAt: 1,
        membershipId: 'mem-prio',
      },
      preferredTransports: [mode === 'Relay' ? 'relay' : 'p2p'],
      noise: responder,
      transport: mode === 'Relay' ? 'relay' : 'p2p',
      lease,
    } as never,
    async ciphertext => {
      frameCount += 1
      if (frameCount === 1) {
        await new Promise<void>(resolve => { releaseFirstFrame = resolve })
      }
      if (failNextFrame) {
        throw new Error('Relay transport closed')
      }
      const plaintext = incomingCodec.decode(initiator.decrypt(ciphertext))
      if (plaintext !== undefined) {
        const msg = decodeMessage(plaintext)
        const payload = msg.payload as { requestId?: string; data?: { seq?: number } }
        if (msg.type === 'rpc.response' && typeof payload.requestId === 'string') {
          deliveredOrder.push(payload.requestId)
        } else if (msg.type === 'event') {
          deliveredOrder.push(`event:${payload.data?.seq}`)
        }
      }
    },
    async () => {
      lease.stop()
    },
    mode,
  )

  try {
    const bigText = 'x'.repeat(64 * 1024)
    // Start 1st large response (occupies active slot)
    const r1 = channel.send(createRpcResponse('big-1', { text: bigText }))
    await vi.waitFor(() => expect(frameCount).toBe(1))

    // Queue 2 more large responses + 2 ordered events + 1 small interactive response
    const r2 = channel.send(createRpcResponse('big-2', { text: bigText }))
    const r3 = channel.send(createRpcResponse('big-3', { text: bigText }))
    const ev1 = channel.send(createEvent('harness.remote.frame', { seq: 1, large: bigText }))
    const ev2 = channel.send(createEvent('harness.remote.frame', { seq: 2 }))
    const small = channel.send(createRpcResponse('prompt-ack', { ok: true }))

    releaseFirstFrame()
    await Promise.all([r1, r2, r3, ev1, ev2, small])

    // Small interactive response and ordered events must overtake queued large rpc.responses
    expect(deliveredOrder[0]).toBe('big-1')
    expect(deliveredOrder.indexOf('prompt-ack')).toBeLessThan(deliveredOrder.indexOf('big-2'))
    expect(deliveredOrder.indexOf('event:1')).toBeLessThan(deliveredOrder.indexOf('event:2'))
    expect(deliveredOrder.indexOf('event:2')).toBeLessThan(deliveredOrder.indexOf('big-2'))

    // Now test failure propagation when lease stops during channel close
    frameCount = 0
    const f1 = channel.send(createRpcResponse('fail-1', { ok: true }))
    await vi.waitFor(() => expect(frameCount).toBe(1))
    const f2 = channel.send(createRpcResponse('queued-after-fail', { ok: true }))
    failNextFrame = true
    releaseFirstFrame()

    await expect(f1).rejects.toThrow(/Relay transport closed/)
    await expect(f2).rejects.toThrow(/secure channel is closed/i)
  } finally {
    lease.stop()
    initiator.destroy()
    await channel.close().catch(() => undefined)
  }
}

it('paces bursts of 4 concurrent large session/list responses over HostServerConnection Relay without leaking timers', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] })
  const hostKeys = generateKeyPair(new Uint8Array(32).fill(89))
  const clientKeys = generateKeyPair(new Uint8Array(32).fill(90))
  const control = new FakeWebSocket()
  const data = new FakeWebSocket()
  const createWebSocket = vi.fn((url: string) => (url.endsWith('/ws/v1/connect') ? control : data))
  let accepted: AuthenticatedPeerChannel | undefined
  const server = new HostServerConnection(
    config(),
    { schemaVersion: 1, deviceId: 'host-pace', name: 'Host', fingerprint: 'HOST', ...hostKeys },
    {
      trustedPeer: () => ({
        deviceId: 'client-pace',
        name: 'Phone',
        platform: 'android',
        publicKey: clientKeys.publicKey,
        fingerprint: 'CLIENT',
        trustedAt: 1,
        membershipId: 'mem-pace',
      }),
    } as unknown as IdentityStore,
    {
      baseUrl: 'https://dsh.r2049.cn',
      forgetHostGateway: async () => {},
      discoverHostGateway: async () => undefined,
      authenticate: vi.fn(async () => ({ accessToken: 'token' })),
      deviceFor: vi.fn(async () => ({
        deviceId: 'client-pace',
        name: 'Phone',
        role: 'client',
        platform: 'android',
        identityKey: clientKeys.publicKey,
        membershipId: 'mem-pace',
      })),
    } as unknown as HostServerApi,
    {
      accept: vi.fn(async (ch: AuthenticatedPeerChannel) => { accepted = ch }),
      closeConnection: vi.fn(async () => true),
      close: vi.fn(async () => undefined),
    } as unknown as ConnectionController,
    logger(),
    createWebSocket,
  )
  const clientNoise = new NoiseIkSession({
    role: 'initiator',
    localPrivateKey: clientKeys.privateKey,
    localPublicKey: clientKeys.publicKey,
    remotePublicKey: hostKeys.publicKey,
    prologue: createNoisePrologue('conn-pace', 'host-pace', 'client-pace'),
  })
  try {
    server.start()
    await vi.advanceTimersByTimeAsync(0)
    control.open()
    control.receive(createControlFrame('hello.ack', {
      ...helloAck('control-pace'),
      capabilities: ['transport.relay', 'transport.relay.attach'],
    }))
    control.receive(createControlFrame('connect.incoming', {
      connectionId: 'conn-pace',
      clientDeviceId: 'client-pace',
      clientIdentityKey: clientKeys.publicKey,
      authorization: 'account',
      preferredTransports: ['relay'],
      relayEndpoint: 'wss://relay.example/ws',
      relayTicket: 'dshrt.pace',
      relayNodeId: 'relay-1',
      relayEpoch: 1,
    }))
    await vi.advanceTimersByTimeAsync(0)
    control.receive(createControlFrame('transport.selected', {
      connectionId: 'conn-pace',
      targetDeviceId: 'host-pace',
      transport: 'relay',
    }))
    await vi.advanceTimersByTimeAsync(0)
    data.open()
    data.receive({ v: 1, id: 'ready', type: 'relay.ready', timestamp: Date.now(), payload: { connectionId: 'conn-pace', epoch: 1 } })
    await vi.advanceTimersByTimeAsync(0)
    control.receive(createControlFrame('secure.handshake', {
      connectionId: 'conn-pace',
      targetDeviceId: 'host-pace',
      step: 1,
      data: toBase64Url(clientNoise.writeHandshake()),
    }))
    await vi.advanceTimersByTimeAsync(0)
    expect(accepted).toBeDefined()

    const handshake = JSON.parse(control.sent.find(raw => JSON.parse(raw).type === 'secure.handshake')!)
    clientNoise.readHandshake(fromBase64UrlForTest(handshake.payload.data))
    const items = Array.from({ length: 1_290 }, (_, i) => ({
      sessionId: String(i), title: 'x'.repeat(400), updatedAt: i, running: false, blank: false,
    }))
    const result = filterSessionListProjections('session/list', { ok: true, value: { items } })
    expect(result).toEqual({ ok: true, value: { items } })
    expect(Buffer.byteLength(JSON.stringify(result))).toBeGreaterThan(512 * 1024)
    const responses = [1, 2, 3, 4].map(idx => createRpcResponse(`list-${idx}`, result))
    const sends = responses.map(response => accepted!.send(response))
    await vi.advanceTimersByTimeAsync(0)
    const initialBytes = data.sent.slice(1).reduce((sum, raw) => sum + Buffer.byteLength(raw, 'utf8'), 0)
    expect(initialBytes).toBeGreaterThan(0)
    expect(initialBytes).toBeLessThanOrEqual(256 * 1024)

    // Tokens refill while the socket is slow. The next full frame still has to fit.
    const socket = Object.assign(data, { bufferedAmount: 240 * 1024 })
    const before = data.sent.length
    await vi.advanceTimersByTimeAsync(250)
    expect(data.sent).toHaveLength(before)
    socket.bufferedAmount = 0

    await vi.advanceTimersByTimeAsync(5_000)
    await Promise.all(sends)
    const incoming = new SecureMessageCodec()
    const decoded: RemoteMessage[] = []
    for (const raw of data.sent) {
      const frame = JSON.parse(raw)
      if (frame.type !== 'relay') continue
      const bytes = incoming.decode(clientNoise.decrypt(fromBase64UrlForTest(frame.payload.ciphertext)))
      if (bytes !== undefined) decoded.push(decodeMessage(bytes))
    }
    expect(decoded).toEqual(responses)
  } finally {
    try {
      clientNoise.destroy()
      await server.stop()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  }
})

describe('HostServerConnection close and failure observability', () => {
  const obsSessionDigest = createHash('sha256').update('sess-obs-1').digest('hex').slice(0, 12)

  it('logs sanitized close code, allowlisted reason, session digest, uptime, and reconnect schedule when an online control connection closes', async () => {
    await runScenarios([
      {
        name: '1006 close with ECONNRESET socket error logs ECONNRESET and retainOnClose',
        code: 1006,
        rawReason: '',
        socketError: { error: Object.assign(new Error('read ECONNRESET 10.1.2.3:443'), { code: 'ECONNRESET' }) },
        expectScheduled: true,
        expected: {
          code: 'CONNECTION_FAILED',
          closeCode: 1006,
          reason: 'ECONNRESET',
          connectionSessionId: obsSessionDigest,
          uptimeMs: 42_000,
          retainOnClose: true,
        },
      },
      {
        name: '1006 close with untrusted wire text redacts reason to abnormal_closure',
        code: 1006,
        rawReason: 'Bearer secret-token-xyz from https://internal.corp/admin',
        expectScheduled: true,
        expected: {
          code: 'CONNECTION_FAILED',
          closeCode: 1006,
          reason: 'abnormal_closure',
          connectionSessionId: obsSessionDigest,
          uptimeMs: 42_000,
          retainOnClose: true,
        },
      },
      {
        name: 'Object.prototype property names and non-allowlisted error frame codes never leak into close logs',
        code: 1006,
        rawReason: 'constructor',
        controlErrorCode: 'CUSTOM_SECRET_PATH_LEAK',
        expectScheduled: true,
        expected: {
          code: 'CONNECTION_FAILED',
          closeCode: 1006,
          reason: 'abnormal_closure',
          connectionSessionId: obsSessionDigest,
          uptimeMs: 42_000,
          retainOnClose: true,
        },
      },
      {
        name: '1013 rediscover gateway logs rediscover_gateway and reroute flag',
        code: 1013,
        rawReason: 'rediscover gateway',
        expectScheduled: true,
        expected: {
          code: 'CONNECTION_FAILED',
          closeCode: 1013,
          reason: 'rediscover_gateway',
          connectionSessionId: obsSessionDigest,
          uptimeMs: 42_000,
          retainOnClose: true,
          reroute: true,
        },
      },
      {
        name: '4001 server shutdown logs server_shutdown and retainOnClose',
        code: 4001,
        rawReason: 'server shutdown',
        expectScheduled: true,
        expected: {
          code: 'CONNECTION_FAILED',
          closeCode: 4001,
          reason: 'server_shutdown',
          connectionSessionId: obsSessionDigest,
          uptimeMs: 42_000,
          retainOnClose: true,
        },
      },
      {
        name: '4002 close after successful credential refresh logs closed event with authRefreshed before immediate retry',
        code: 4002,
        rawReason: 'TOKEN_EXPIRED',
        expectScheduled: false,
        expected: {
          code: 'AUTH_INVALID',
          closeCode: 4002,
          reason: 'token_expired',
          connectionSessionId: obsSessionDigest,
          uptimeMs: 42_000,
          retainOnClose: false,
          authRefreshed: true,
        },
      },
    ].map(scenario => ({
      name: scenario.name,
      run: async () => {
        vi.useFakeTimers()
        try {
          const sockets: FakeWebSocket[] = []
          const logs = logger()
          const api = {
            baseUrl: 'https://server.example',
            discoverHostGateway: vi.fn(async () => undefined),
            forgetHostGateway: vi.fn(async () => undefined),
            authenticate: vi.fn(async () => ({ accessToken: 'token-1' })),
            refreshCredentials: vi.fn(async () => ({ accessToken: 'token-2' })),
          }
          const server = new HostServerConnection(
            { ...config(), reconnect: { enabled: true, initialDelayMs: 100, maxDelayMs: 500, jitter: 0 } },
            { deviceId: 'host-obs', name: 'Host', ...generateKeyPair() } as HostIdentity,
            {} as IdentityStore,
            api as unknown as HostServerApi,
            { close: async () => {} } as unknown as ConnectionController,
            logs,
            () => {
              const socket = new FakeWebSocket()
              sockets.push(socket)
              return socket
            },
          )
          try {
            server.start()
            await vi.advanceTimersByTimeAsync(0)
            sockets[0]!.open()
            sockets[0]!.receive(createControlFrame('hello.ack', helloAck('sess-obs-1')))
            await vi.advanceTimersByTimeAsync(42_000)

            if (scenario.controlErrorCode !== undefined) {
              sockets[0]!.receive(createControlFrame('error', {
                code: scenario.controlErrorCode,
                message: 'untrusted upstream message',
                retryable: true,
              }))
              await vi.advanceTimersByTimeAsync(0)
            }
            if (scenario.socketError !== undefined) {
              sockets[0]!.onerror?.(scenario.socketError)
            }
            sockets[0]!.close(scenario.code, scenario.rawReason)
            await vi.advanceTimersByTimeAsync(0)

            expect(logs.info).toHaveBeenCalledWith('server control connection closed', scenario.expected)
            if (scenario.expectScheduled) {
              expect(logs.debug).toHaveBeenCalledWith('server control reconnect scheduled', { delayMs: expect.any(Number) })
            } else {
              expect(api.refreshCredentials).toHaveBeenCalledTimes(1)
              expect(sockets).toHaveLength(2)
            }
            const serialized = JSON.stringify((logs.info as ReturnType<typeof vi.fn>).mock.calls)
            expect(serialized).not.toContain('sess-obs-1')
            expect(serialized).not.toContain('secret-token-xyz')
            expect(serialized).not.toContain('internal.corp')
            expect(serialized).not.toContain('10.1.2.3')
            expect(serialized).not.toContain('CUSTOM_SECRET_PATH_LEAK')
            expect(serialized).not.toContain('constructor')
          } finally {
            await server.stop()
          }
        } finally {
          vi.useRealTimers()
        }
      },
    })))
  })

  it('logs phase, closeCode, and sanitized reason for pre-online WebSocket upgrade and hello failures', async () => {
    await runScenarios([
      {
        name: 'ws_upgrade socket error extracts safe errno without leaking host details',
        trigger: async (socket: FakeWebSocket) => {
          socket.onerror?.({ error: Object.assign(new Error('connect ETIMEDOUT 203.0.113.10:443'), { code: 'ETIMEDOUT' }) })
        },
        expected: { code: 'CONNECTION_FAILED', retryable: true, phase: 'ws_upgrade', reason: 'ETIMEDOUT' },
      },
      {
        name: 'ws_upgrade unexpected HTTP status extracts http_502',
        trigger: async (socket: FakeWebSocket) => {
          socket.onerror?.({ error: new Error('Unexpected server response: 502') })
        },
        expected: { code: 'CONNECTION_FAILED', retryable: true, phase: 'ws_upgrade', reason: 'http_502' },
      },
      {
        name: 'ws_upgrade untrusted error message falls back to socket_error',
        trigger: async (socket: FakeWebSocket) => {
          socket.onerror?.({ error: new Error('Proxy auth failed for Bearer secret-xyz at https://corp.internal') })
        },
        expected: { code: 'CONNECTION_FAILED', retryable: true, phase: 'ws_upgrade', reason: 'socket_error' },
      },
      {
        name: 'ws_upgrade 30s timeout logs upgrade_timeout and closeCode 4001',
        trigger: async () => {
          await vi.advanceTimersByTimeAsync(30_000)
        },
        expected: { code: 'CONNECTION_FAILED', retryable: true, phase: 'ws_upgrade', closeCode: 4001, reason: 'upgrade_timeout' },
      },
      {
        name: 'ws_hello 10s timeout logs hello_timeout and closeCode 4001',
        trigger: async (socket: FakeWebSocket) => {
          socket.open()
          await vi.advanceTimersByTimeAsync(10_000)
        },
        expected: { code: 'CONNECTION_FAILED', retryable: true, phase: 'ws_hello', closeCode: 4001, reason: 'hello_timeout' },
      },
      {
        name: 'ws_hello early 1006 close redacts untrusted reason to abnormal_closure',
        trigger: async (socket: FakeWebSocket) => {
          socket.open()
          socket.close(1006, 'raw secret-hello-text')
        },
        expected: { code: 'CONNECTION_FAILED', retryable: true, phase: 'ws_hello', closeCode: 1006, reason: 'abnormal_closure' },
      },
    ].map(scenario => ({
      name: scenario.name,
      run: async () => {
        vi.useFakeTimers()
        try {
          const sockets: FakeWebSocket[] = []
          const logs = logger()
          const api = {
            baseUrl: 'https://server.example',
            discoverHostGateway: vi.fn(async () => undefined),
            forgetHostGateway: vi.fn(async () => undefined),
            authenticate: vi.fn(async () => ({ accessToken: 'token-1' })),
            refreshCredentials: vi.fn(async () => ({ accessToken: 'token-2' })),
          }
          const server = new HostServerConnection(
            { ...config(), reconnect: { enabled: false, initialDelayMs: 10, maxDelayMs: 10, jitter: 0 } },
            { deviceId: 'host-obs', name: 'Host', ...generateKeyPair() } as HostIdentity,
            {} as IdentityStore,
            api as unknown as HostServerApi,
            { close: async () => {} } as unknown as ConnectionController,
            logs,
            () => {
              const socket = new FakeWebSocket()
              sockets.push(socket)
              return socket
            },
          )
          try {
            server.start()
            await vi.advanceTimersByTimeAsync(0)
            await scenario.trigger(sockets[0]!)
            await vi.advanceTimersByTimeAsync(50)

            expect(logs.warn).toHaveBeenCalledWith('server control connection failed', scenario.expected)
            const serialized = JSON.stringify((logs.warn as ReturnType<typeof vi.fn>).mock.calls)
            expect(serialized).not.toContain('203.0.113.10')
            expect(serialized).not.toContain('secret-xyz')
            expect(serialized).not.toContain('corp.internal')
            expect(serialized).not.toContain('secret-hello-text')
          } finally {
            await server.stop()
          }
        } finally {
          vi.useRealTimers()
        }
      },
    })))
  })

  it('emits digested session IDs and allowlisted remote error codes through real SafeLogger info and warn outputs', async () => {
    await runScenarios([
      {
        name: 'digests short path-like connectionSessionId in online/closed info logs and preserves authRefreshed without redaction',
        run: async () => {
          vi.useFakeTimers()
          try {
            const pathSessionId = '/tmp/sec.key'
            const expectedDigest = createHash('sha256').update(pathSessionId).digest('hex').slice(0, 12)
            const infoLines: string[] = []
            const warnLines: string[] = []
            const safeLogs = new SafeLogger({
              debug: () => {},
              info: line => infoLines.push(line),
              warn: line => warnLines.push(line),
              error: () => {},
            }, 'debug')
            const sockets: FakeWebSocket[] = []
            const api = {
              baseUrl: 'https://server.example',
              discoverHostGateway: vi.fn(async () => undefined),
              forgetHostGateway: vi.fn(async () => undefined),
              authenticate: vi.fn(async () => ({ accessToken: 'token-1' })),
              refreshCredentials: vi.fn(async () => ({ accessToken: 'token-2' })),
            }
            const server = new HostServerConnection(
              { ...config(), reconnect: { enabled: true, initialDelayMs: 100, maxDelayMs: 500, jitter: 0 } },
              { deviceId: 'host-obs', name: 'Host', ...generateKeyPair() } as HostIdentity,
              {} as IdentityStore,
              api as unknown as HostServerApi,
              { close: async () => {} } as unknown as ConnectionController,
              safeLogs,
              () => {
                const socket = new FakeWebSocket()
                sockets.push(socket)
                return socket
              },
            )
            try {
              server.start()
              await vi.advanceTimersByTimeAsync(0)
              sockets[0]!.open()
              sockets[0]!.receive(createControlFrame('hello.ack', helloAck(pathSessionId)))
              await vi.advanceTimersByTimeAsync(15_000)

              sockets[0]!.close(4002, 'TOKEN_EXPIRED')
              await vi.advanceTimersByTimeAsync(0)

              const onlineLine = infoLines.find(line => line.includes('server control connection online'))
              const closedLine = infoLines.find(line => line.includes('server control connection closed'))
              expect(onlineLine).toBeDefined()
              expect(closedLine).toBeDefined()
              expect(onlineLine).toContain(`"connectionSessionId":"${expectedDigest}"`)
              expect(closedLine).toContain(`"connectionSessionId":"${expectedDigest}"`)
              expect(closedLine).toContain('"authRefreshed":true')
              expect(closedLine).toContain('"retainOnClose":false')
              expect(closedLine).toContain('"closeCode":4002')
              expect(closedLine).toContain('"reason":"token_expired"')
              for (const line of [...infoLines, ...warnLines]) {
                expect(line).not.toContain(pathSessionId)
                expect(line).not.toContain('sec.key')
                expect(line).not.toContain('[REDACTED]')
              }
            } finally {
              await server.stop()
            }
          } finally {
            vi.useRealTimers()
          }
        },
      },
      {
        name: 'filters non-allowlisted remote error codes in real SafeLogger warn and downstream ConnectionController info logs',
        run: async () => {
          vi.useFakeTimers()
          try {
            const infoLines: string[] = []
            const warnLines: string[] = []
            const safeLogs = new SafeLogger({
              debug: () => {},
              info: line => infoLines.push(line),
              warn: line => warnLines.push(line),
              error: () => {},
            }, 'debug')
            const sockets: FakeWebSocket[] = []
            const hostKeys = generateKeyPair(new Uint8Array(32).fill(81))
            const clientKeys = generateKeyPair(new Uint8Array(32).fill(82))
            const hostId = { deviceId: 'host-obs', name: 'Host', ...hostKeys } as HostIdentity
            const peer = {
              deviceId: 'client-obs',
              name: 'Client',
              platform: 'android',
              publicKey: clientKeys.publicKey,
              fingerprint: 'CLIENT-OBS',
              membershipId: 'member-obs',
              trustedAt: 1,
            } satisfies TrustedPeer
            const identityStore = {
              isTrusted: (deviceId: string, publicKey: string) => deviceId === peer.deviceId && publicKey === peer.publicKey,
              trustedPeer: (deviceId: string) => deviceId === peer.deviceId ? peer : undefined,
            } as unknown as IdentityStore
            const realConnections = new ConnectionController(
              identityStore,
              () => ({ handle: vi.fn(), closePeerStreams: vi.fn(async () => undefined) } as unknown as RpcRouter),
              safeLogs,
            )
            const api = {
              baseUrl: 'https://server.example',
              discoverHostGateway: vi.fn(async () => undefined),
              forgetHostGateway: vi.fn(async () => undefined),
              authenticate: vi.fn(async () => ({ accessToken: 'token-1' })),
              refreshCredentials: vi.fn(async () => ({ accessToken: 'token-2' })),
              deviceFor: vi.fn(async () => ({
                deviceId: peer.deviceId,
                name: peer.name,
                role: 'client' as const,
                platform: peer.platform,
                identityKey: peer.publicKey,
                membershipId: peer.membershipId,
              })),
            }
            const server = new HostServerConnection(
              { ...config(), reconnect: { enabled: true, initialDelayMs: 10, maxDelayMs: 10, jitter: 0 } },
              hostId,
              identityStore,
              api as unknown as HostServerApi,
              realConnections,
              safeLogs,
              () => {
                const socket = new FakeWebSocket()
                sockets.push(socket)
                return socket
              },
            )
            const clientNoise = new NoiseIkSession({
              role: 'initiator',
              localPrivateKey: clientKeys.privateKey,
              localPublicKey: clientKeys.publicKey,
              remotePublicKey: hostKeys.publicKey,
              prologue: createNoisePrologue('conn-warn-1', hostId.deviceId, peer.deviceId),
            })
            try {
              server.start()
              await vi.advanceTimersByTimeAsync(0)
              // 1) Pre-online remote error frame with an uppercase non-allowlisted code
              sockets[0]!.open()
              sockets[0]!.receive(createControlFrame('error', {
                code: 'CUSTOM_SECRET_HOST_CODE',
                message: 'secret upstream failure',
                retryable: true,
              }))
              await vi.advanceTimersByTimeAsync(100)

              // 2) Next attempt comes online, establishes a real authenticated tunnel
              //    registered in ConnectionController, then receives a non-retryable
              //    remote tunnel close with a path-like remote error code.
              sockets[1]!.open()
              sockets[1]!.receive(createControlFrame('hello.ack', helloAck('C:\\priv\\s1')))
              await vi.advanceTimersByTimeAsync(0)
              sockets[1]!.receive(createControlFrame('connect.incoming', {
                connectionId: 'conn-warn-1',
                clientDeviceId: peer.deviceId,
                clientIdentityKey: peer.publicKey,
                authorization: 'account',
                preferredTransports: ['relay'],
              }))
              await vi.advanceTimersByTimeAsync(0)
              sockets[1]!.receive(createControlFrame('secure.handshake', {
                connectionId: 'conn-warn-1',
                targetDeviceId: hostId.deviceId,
                step: 1,
                data: toBase64Url(clientNoise.writeHandshake()),
              }))
              await vi.advanceTimersByTimeAsync(0)
              expect(realConnections.connectedPeers()).toHaveLength(1)

              sockets[1]!.receive(createControlFrame('error', {
                code: '/Users/alice/private.key',
                message: 'tunnel failed',
                retryable: false,
                connectionId: 'conn-warn-1',
              }))
              await vi.advanceTimersByTimeAsync(0)
              expect(realConnections.connectedPeers()).toHaveLength(0)

              const controlErrorWarn = warnLines.find(line => line.includes('server returned a control error'))
              const failedWarn = warnLines.find(line => line.includes('server control connection failed'))
              const remoteClosedWarn = warnLines.find(line => line.includes('server closed a remote connection'))
              const peerDisconnectedInfo = infoLines.find(line => line.includes('peer connection disconnected'))
              expect(controlErrorWarn).toBe('[ds-harness-remote] server returned a control error {"code":"CONNECTION_FAILED","retryable":true}')
              expect(failedWarn).toBe('[ds-harness-remote] server control connection failed {"code":"CONNECTION_FAILED","retryable":true,"phase":"ws_hello","closeCode":4001,"reason":"closed"}')
              expect(remoteClosedWarn).toBe('[ds-harness-remote] server closed a remote connection {"code":"CONNECTION_FAILED","connectionId":"conn-warn-1","retryable":false}')
              expect(peerDisconnectedInfo).toBe('[ds-harness-remote] peer connection disconnected {"peerDeviceId":"client-obs","connectionId":"conn-warn-1","code":"CONNECTION_FAILED","closedBy":"server","retryable":false}')
              for (const line of [...infoLines, ...warnLines]) {
                expect(line).not.toContain('CUSTOM_SECRET_HOST_CODE')
                expect(line).not.toContain('/Users/alice/private.key')
                expect(line).not.toContain('alice')
                expect(line).not.toContain('C:\\priv\\s1')
                expect(line).not.toContain('[REDACTED]')
              }
            } finally {
              clientNoise.destroy()
              await server.stop()
            }
          } finally {
            vi.useRealTimers()
          }
        },
      },
    ])
  })

  it('supports cancellable cold-start connection delay across unattended boot, manual reconnect, resume, stop, and duplicate start', async () => {
    const setup = () => {
      const keys = generateKeyPair(new Uint8Array(32).fill(41))
      const sockets: FakeWebSocket[] = []
      const discoverHostGateway = vi.fn(async () => undefined)
      const authenticate = vi.fn(async () => ({ accessToken: 'host-access-token' }))
      const createWebSocket = vi.fn(() => {
        const socket = new FakeWebSocket()
        sockets.push(socket)
        return socket
      })
      const api = {
        baseUrl: 'https://dsh.r2049.cn',
        forgetHostGateway: async () => undefined,
        discoverHostGateway,
        authenticate,
        clearAuthorization: vi.fn(async () => true),
      } as unknown as HostServerApi
      const server = new HostServerConnection(
        { ...config(), reconnect: { ...config().reconnect, enabled: true } },
        { schemaVersion: 1, deviceId: 'host-startup-delay', name: 'Host', fingerprint: 'HOST', ...keys },
        { trustedPeer: vi.fn() } as unknown as IdentityStore,
        api,
        { close: vi.fn(async () => undefined) } as unknown as ConnectionController,
        logger(),
        createWebSocket,
      )
      return { server, sockets, discoverHostGateway, authenticate, createWebSocket }
    }

    await runScenarios([
      {
        name: 'unattended startup waits for delayMs then connects and comes online automatically',
        async run() {
          vi.useFakeTimers()
          const { server, sockets, discoverHostGateway, authenticate, createWebSocket } = setup()
          try {
            server.start({ delayMs: 3_000 })
            await vi.advanceTimersByTimeAsync(2_999)
            expect(discoverHostGateway).not.toHaveBeenCalled()
            expect(authenticate).not.toHaveBeenCalled()
            expect(createWebSocket).not.toHaveBeenCalled()
            expect(server.isOnline()).toBe(false)
            expect(server.isReconnecting()).toBe(true)

            await vi.advanceTimersByTimeAsync(1)
            expect(discoverHostGateway).toHaveBeenCalledTimes(1)
            expect(authenticate).toHaveBeenCalledTimes(1)
            expect(createWebSocket).toHaveBeenCalledTimes(1)
            sockets[0]!.open()
            sockets[0]!.receive(createControlFrame('hello.ack', helloAck('startup-session-1')))
            await vi.advanceTimersByTimeAsync(0)
            expect(server.isOnline()).toBe(true)
          } finally {
            await server.stop()
            vi.useRealTimers()
          }
        },
      },
      {
        name: 'manual reconnect skips startup delay immediately without duplicate connects',
        async run() {
          vi.useFakeTimers()
          const { server, sockets, discoverHostGateway, authenticate, createWebSocket } = setup()
          try {
            server.start({ delayMs: 10_000 })
            await vi.advanceTimersByTimeAsync(500)
            expect(createWebSocket).not.toHaveBeenCalled()

            server.reconnect()
            server.reconnect()
            await vi.advanceTimersByTimeAsync(0)
            expect(discoverHostGateway).toHaveBeenCalledTimes(1)
            expect(authenticate).toHaveBeenCalledTimes(1)
            expect(createWebSocket).toHaveBeenCalledTimes(1)
            sockets[0]!.open()
            sockets[0]!.receive(createControlFrame('hello.ack', helloAck('manual-session-1')))
            await vi.advanceTimersByTimeAsync(0)
            expect(server.isOnline()).toBe(true)

            // Advancing past the original delay must not trigger a second connection.
            await vi.advanceTimersByTimeAsync(15_000)
            expect(createWebSocket).toHaveBeenCalledTimes(1)
          } finally {
            await server.stop()
            vi.useRealTimers()
          }
        },
      },
      {
        name: 'consecutive resume calls skip startup delay immediately without queuing an extra restart',
        async run() {
          vi.useFakeTimers()
          const { server, sockets, authenticate, createWebSocket } = setup()
          try {
            server.start({ delayMs: 10_000 })
            await vi.advanceTimersByTimeAsync(200)
            expect(createWebSocket).not.toHaveBeenCalled()

            // Two synchronous resume() calls before run() resumes must both
            // take the startup-delay wake path without arming resumeQueued.
            server.resume()
            server.resume()
            await vi.advanceTimersByTimeAsync(0)
            expect(authenticate).toHaveBeenCalledTimes(1)
            expect(createWebSocket).toHaveBeenCalledTimes(1)
            sockets[0]!.open()
            sockets[0]!.receive(createControlFrame('hello.ack', helloAck('resume-session-1')))
            await vi.advanceTimersByTimeAsync(0)
            expect(server.isOnline()).toBe(true)

            // A terminal close must end the loop without a queued extra start.
            sockets[0]!.close(4004, 'device revoked')
            await vi.advanceTimersByTimeAsync(15_000)
            expect(server.lastError()).toBe('DEVICE_REVOKED')
            expect(authenticate).toHaveBeenCalledTimes(1)
            expect(createWebSocket).toHaveBeenCalledTimes(1)
          } finally {
            await server.stop()
            vi.useRealTimers()
          }
        },
      },
      {
        name: 'stop during startup delay cancels timer and never triggers a late connection',
        async run() {
          vi.useFakeTimers()
          const { server, discoverHostGateway, authenticate, createWebSocket } = setup()
          try {
            server.start({ delayMs: 3_000 })
            await vi.advanceTimersByTimeAsync(500)
            await server.stop()
            await vi.advanceTimersByTimeAsync(10_000)
            expect(discoverHostGateway).not.toHaveBeenCalled()
            expect(authenticate).not.toHaveBeenCalled()
            expect(createWebSocket).not.toHaveBeenCalled()
            expect(server.isOnline()).toBe(false)
            expect(server.isReconnecting()).toBe(false)
          } finally {
            vi.useRealTimers()
          }
        },
      },
      {
        name: 'repeated start calls do not create multiple timers or duplicate connections',
        async run() {
          vi.useFakeTimers()
          const { server, createWebSocket } = setup()
          try {
            server.start({ delayMs: 3_000 })
            server.start({ delayMs: 3_000 })
            server.start({ delayMs: 100 })
            expect(vi.getTimerCount()).toBe(1)

            await vi.advanceTimersByTimeAsync(2_999)
            expect(createWebSocket).not.toHaveBeenCalled()

            await vi.advanceTimersByTimeAsync(1)
            expect(createWebSocket).toHaveBeenCalledTimes(1)
          } finally {
            await server.stop()
            vi.useRealTimers()
          }
        },
      },
    ])
  })
})
