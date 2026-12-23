import { afterEach, describe, expect, it, vi } from 'vitest'
import { createControlFrame } from '@ds-harness-remote/protocol'
import { AdaptiveTransport, type AdaptiveDisconnectDiagnostic } from '../src/adaptive-transport.js'

const CONNECT_URL = 'wss://remote.example/ws/v1/connect'

class FakeRelaySocket {
  static readonly OPEN = 1
  static instances: FakeRelaySocket[] = []
  readyState = 0
  binaryType = ''
  bufferedAmount = 0
  sent: string[] = []
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string | ArrayBuffer | Blob }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: ((event: { code: number; reason: string }) => void) | null = null

  constructor(readonly url: string) {
    FakeRelaySocket.instances.push(this)
  }

  open(): void {
    this.readyState = FakeRelaySocket.OPEN
    this.onopen?.()
  }

  receive(value: unknown): void {
    this.onmessage?.({ data: JSON.stringify(value) })
  }

  send(value: string): void {
    this.sent.push(value)
  }

  close(): void {
    this.readyState = 3
  }
}

type AdaptiveInternals = {
  connectionId?: string
  dataSocket?: FakeRelaySocket
  lease?: { stop(): void }
  recoveryTimer?: ReturnType<typeof setTimeout>
  relayCounter: number
  controlLost(error: Error, diagnostic: AdaptiveDisconnectDiagnostic): void
  reopenControl(): Promise<void>
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  FakeRelaySocket.instances = []
})

async function connectRelay(refreshAccessToken?: () => Promise<string>) {
  vi.stubGlobal('WebSocket', FakeRelaySocket)
  const transport = new AdaptiveTransport(CONNECT_URL, {
    role: 'client',
    deviceId: 'client-1',
    accessToken: 'access-token',
    targetDeviceId: 'host-1',
    forceRelay: true,
    ...(refreshAccessToken === undefined ? {} : { refreshAccessToken }),
  })
  const connecting = transport.connect()
  const control = FakeRelaySocket.instances[0]!
  control.open()
  control.receive(createControlFrame('hello.ack', {
    protocol: 1,
    serverVersion: '0.1.0',
    connectionSessionId: 'control-1',
    heartbeatIntervalMs: 25_000,
    maxControlFrameBytes: 65_536,
    maxRelayFrameBytes: 1_048_576,
    capabilities: ['transport.relay', 'transport.relay.attach', 'transport.relay.resume.v1'],
  }))
  control.receive(createControlFrame('connect.accepted', {
    connectionId: 'connection-1',
    relayEndpoint: 'wss://relay.example/ws',
    relayTicket: 'attach',
    relayNodeId: 'relay-1',
    relayEpoch: 4,
    relayRecoveryTicket: 'recovery',
  }))
  await vi.waitFor(() => expect(FakeRelaySocket.instances).toHaveLength(2))
  const data = FakeRelaySocket.instances[1]!
  data.open()
  data.receive({ v: 1, id: 'ready', type: 'relay.ready', timestamp: Date.now(), payload: { connectionId: 'connection-1', epoch: 4 } })
  await connecting
  return { transport, control, data }
}

function authorizeLease(transport: AdaptiveTransport, control: FakeRelaySocket): void {
  transport.markSecureReady()
  const request = lastPayload(control, 'connection.lease.request')
  control.receive(createControlFrame('connection.lease.ack', { ...request, ticket: 'renewed', leaseMs: 300_000 }))
}

function sentFrames(socket: FakeRelaySocket): Array<{ type: string; payload: Record<string, unknown> }> {
  return socket.sent.map(raw => JSON.parse(raw) as { type: string; payload: Record<string, unknown> })
}

function lastPayload(socket: FakeRelaySocket, type: string): Record<string, unknown> {
  const frame = sentFrames(socket).findLast(entry => entry.type === type)
  if (frame === undefined) throw new Error(`Missing ${type} frame`)
  return frame.payload
}

function relayDataFrames(socket: FakeRelaySocket): Array<{ type: string; payload: Record<string, unknown> }> {
  return sentFrames(socket).filter(frame => frame.type === 'relay')
}

function useCapacityWaitTimers(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
}

describe('AdaptiveTransport relay capacity boundaries', () => {
  it('rejects when the control lease is invalidated while waiting for relay capacity', async () => {
    const { transport, control, data } = await connectRelay()
    try {
      authorizeLease(transport, control)
      useCapacityWaitTimers()
      data.bufferedAmount = 600_000
      const pending = transport.send(Uint8Array.of(1, 2, 3))
      const internals = transport as unknown as AdaptiveInternals
      internals.lease!.stop()
      data.bufferedAmount = 0
      vi.advanceTimersByTime(10)

      await expect(pending).rejects.toThrow('Control lease expired')
      expect(relayDataFrames(data)).toHaveLength(0)
      expect(relayDataFrames(control)).toHaveLength(0)
      expect(transport.getStats().bytesSent).toBe(0)
      expect(internals.relayCounter).toBe(0)
    } finally { await transport.close() }
  })

  it('rejects when authorization disappears while waiting for relay capacity', async () => {
    const { transport, control, data } = await connectRelay()
    try {
      authorizeLease(transport, control)
      useCapacityWaitTimers()
      data.bufferedAmount = 600_000
      const pending = transport.send(Uint8Array.of(1, 2, 3))
      const internals = transport as unknown as AdaptiveInternals
      internals.connectionId = undefined
      data.bufferedAmount = 0
      vi.advanceTimersByTime(10)

      await expect(pending).rejects.toThrow('adaptive transport has not been authorized')
      expect(relayDataFrames(data)).toHaveLength(0)
      expect(relayDataFrames(control)).toHaveLength(0)
      expect(transport.getStats().bytesSent).toBe(0)
      expect(internals.relayCounter).toBe(0)
    } finally { await transport.close() }
  })

  it('rejects when the relay data socket is replaced while waiting for capacity', async () => {
    const { transport, control, data } = await connectRelay()
    const replacement = new FakeRelaySocket('wss://relay.example/ws?replacement')
    replacement.readyState = FakeRelaySocket.OPEN
    try {
      authorizeLease(transport, control)
      useCapacityWaitTimers()
      data.bufferedAmount = 600_000
      const pending = transport.send(Uint8Array.of(1, 2, 3))
      const internals = transport as unknown as AdaptiveInternals
      internals.dataSocket = replacement
      data.bufferedAmount = 0
      vi.advanceTimersByTime(10)

      await expect(pending).rejects.toThrow('relay data socket changed while awaiting capacity')
      expect(relayDataFrames(data)).toHaveLength(0)
      expect(relayDataFrames(replacement)).toHaveLength(0)
      expect(transport.getStats().bytesSent).toBe(0)
      expect(internals.relayCounter).toBe(0)
    } finally {
      data.close()
      await transport.close()
    }
  })

  it('rejects when the relay data socket disconnects after capacity is reported available', async () => {
    const { transport, control, data } = await connectRelay()
    try {
      authorizeLease(transport, control)
      useCapacityWaitTimers()
      data.bufferedAmount = 600_000
      const pending = transport.send(Uint8Array.of(1, 2, 3))
      data.bufferedAmount = 0
      vi.advanceTimersByTime(10)
      queueMicrotask(() => { data.readyState = 3 })

      await expect(pending).rejects.toThrow('adaptive transport disconnected while awaiting capacity')
      expect(relayDataFrames(data)).toHaveLength(0)
      expect(relayDataFrames(control)).toHaveLength(0)
      expect(transport.getStats().bytesSent).toBe(0)
      expect((transport as unknown as AdaptiveInternals).relayCounter).toBe(0)
    } finally { await transport.close() }
  })

  it('rejects when a new data socket appears while a control-socket send waits for capacity', async () => {
    const { transport, control, data } = await connectRelay()
    const replacement = new FakeRelaySocket('wss://relay.example/ws?replacement')
    replacement.readyState = FakeRelaySocket.OPEN
    try {
      authorizeLease(transport, control)
      transport.retireRelayDataSocket()
      useCapacityWaitTimers()
      control.bufferedAmount = 600_000
      const pending = transport.send(Uint8Array.of(1, 2, 3))
      const internals = transport as unknown as AdaptiveInternals
      internals.dataSocket = replacement
      control.bufferedAmount = 0
      vi.advanceTimersByTime(10)

      await expect(pending).rejects.toThrow('adaptive transport disconnected while awaiting capacity')
      expect(relayDataFrames(control)).toHaveLength(0)
      expect(relayDataFrames(replacement)).toHaveLength(0)
      expect(relayDataFrames(data)).toHaveLength(0)
      expect(transport.getStats().bytesSent).toBe(0)
      expect(internals.relayCounter).toBe(0)
    } finally { await transport.close() }
  })
})

describe('AdaptiveTransport control recovery single-flight', () => {
  it('keeps one recovery in flight while token refresh is pending', async () => {
    let resolveRefresh!: (token: string) => void
    const refresh = vi.fn(() => new Promise<string>(resolve => { resolveRefresh = resolve }))
    const { transport, control } = await connectRelay(refresh)
    try {
      authorizeLease(transport, control)
      useCapacityWaitTimers()
      vi.spyOn(Math, 'random').mockReturnValue(0)
      const internals = transport as unknown as AdaptiveInternals
      control.readyState = 3
      control.onclose?.({ code: 1012, reason: 'restart' })
      expect(FakeRelaySocket.instances).toHaveLength(2)
      vi.advanceTimersByTime(0)
      await Promise.resolve()
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(FakeRelaySocket.instances).toHaveLength(2)

      internals.controlLost(new Error('concurrent control failure'), { reason: 'control-error' })
      await expect(internals.reopenControl()).resolves.toBeUndefined()
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(FakeRelaySocket.instances).toHaveLength(2)
      expect(internals.recoveryTimer).toBeUndefined()
      expect(vi.getTimerCount()).toBe(0)

      resolveRefresh('fresh-access-token')
      await Promise.resolve()
      await Promise.resolve()
      expect(FakeRelaySocket.instances).toHaveLength(3)
      const recovered = FakeRelaySocket.instances[2]!
      expect(recovered.url).toBe(CONNECT_URL)
      recovered.open()
      expect(lastPayload(recovered, 'hello')).toMatchObject({ accessToken: 'fresh-access-token' })
      expect(refresh).toHaveBeenCalledTimes(1)
    } finally { await transport.close() }
  })

  it('clears the single-flight guard and retries once after a transient refresh failure', async () => {
    const refresh = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('temporary refresh outage'), { retryable: true }))
      .mockResolvedValueOnce('fresh-after-retry')
    const { transport, control } = await connectRelay(refresh)
    try {
      authorizeLease(transport, control)
      useCapacityWaitTimers()
      vi.spyOn(Math, 'random').mockReturnValue(0)
      const internals = transport as unknown as AdaptiveInternals
      control.readyState = 3
      control.onclose?.({ code: 1012, reason: 'restart' })
      vi.advanceTimersByTime(0)
      await Promise.resolve()
      await Promise.resolve()

      expect(refresh).toHaveBeenCalledTimes(1)
      expect(FakeRelaySocket.instances).toHaveLength(2)
      expect(internals.recoveryTimer).toBeDefined()
      expect(vi.getTimerCount()).toBe(1)

      vi.advanceTimersByTime(0)
      await Promise.resolve()
      await Promise.resolve()
      expect(refresh).toHaveBeenCalledTimes(2)
      expect(FakeRelaySocket.instances).toHaveLength(3)
      const recovered = FakeRelaySocket.instances[2]!
      recovered.open()
      expect(lastPayload(recovered, 'hello')).toMatchObject({ accessToken: 'fresh-after-retry' })
    } finally { await transport.close() }
  })
})
