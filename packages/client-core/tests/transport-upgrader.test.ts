import { describe, expect, it, vi } from 'vitest'
import { createRpcResponse, decodeMessage, encodeMessage } from '@ds-harness-remote/protocol'
import {
  BaseTransport,
  type RtcDataChannel,
  type RtcPeerConnection,
  type RtcPeerConnectionFactory,
  type RtcStats,
  type SequencedOutboundTransport,
} from '@ds-harness-remote/webrtc'
import { RemoteClientCore } from '../src/index.js'
import {
  ClientLiveTransportUpgrader,
  type LiveTransportUpgradeTelemetry,
  type UpgradeableSecureChannel,
} from '../src/transport-upgrader.js'

interface Deferred<T = void> {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface RecordedRpcRequest {
  id: string
  method: string
  params: Record<string, unknown>
}

class ControlledLoopbackTransport extends BaseTransport {
  readonly requests: RecordedRpcRequest[] = []
  closed = false

  constructor(private readonly onRequest: (req: RecordedRpcRequest) => void) {
    super()
  }

  async connect(): Promise<void> {}

  async send(data: Uint8Array): Promise<void> {
    if (this.closed) throw new Error('Loopback transport is closed.')
    const msg = decodeMessage(data)
    if (msg.type === 'rpc.request') {
      const payload = msg.payload as { method: string; params?: Record<string, unknown> }
      const req: RecordedRpcRequest = {
        id: msg.id,
        method: payload.method,
        params: payload.params ?? {},
      }
      this.requests.push(req)
      this.onRequest(req)
    }
  }

  respond(id: string, result: unknown): void {
    this.emit(encodeMessage(createRpcResponse(id, result)))
  }

  async close(): Promise<void> {
    this.closed = true
  }

  getStats() {
    return { mode: 'Relay' as const, connected: !this.closed }
  }
}

function makeLanStats(): RtcStats {
  return new Map([
    ['L1', { id: 'L1', type: 'local-candidate', candidateType: 'host', address: '192.168.1.10' }],
    ['R1', { id: 'R1', type: 'remote-candidate', candidateType: 'host', address: '192.168.1.20' }],
    ['P1', { id: 'P1', type: 'candidate-pair', localCandidateId: 'L1', remoteCandidateId: 'R1', state: 'succeeded', nominated: true }],
    ['T1', { id: 'T1', type: 'transport', selectedCandidatePairId: 'P1' }],
  ])
}

interface FakeRtcHarness {
  factory: RtcPeerConnectionFactory
  dropDataChannel: () => void
  getDataChannel: () => RtcDataChannel | undefined
}

function createFakeRtcFactory(): FakeRtcHarness {
  let latestChannel: RtcDataChannel | undefined

  const factory: RtcPeerConnectionFactory = {
    create(): RtcPeerConnection {
      let dc: RtcDataChannel | undefined
      const pc: RtcPeerConnection = {
        connectionState: 'new',
        iceConnectionState: 'new',
        iceGatheringState: 'complete',
        signalingState: 'stable',
        onconnectionstatechange: null,
        oniceconnectionstatechange: null,
        onicegatheringstatechange: null,
        onicecandidate: null,
        ondatachannel: null,
        createDataChannel(label, options) {
          dc = {
            label,
            ordered: options?.ordered ?? true,
            readyState: 'connecting',
            bufferedAmount: 0,
            binaryType: 'arraybuffer',
            onopen: null,
            onmessage: null,
            onclose: null,
            onerror: null,
            onbufferedamountlow: null,
            send() {},
            close() {
              if (this.readyState === 'closed') return
              this.readyState = 'closed'
              this.onclose?.()
            },
          }
          latestChannel = dc
          return dc
        },
        async createOffer() {
          return { type: 'offer', sdp: 'v=0\r\nfake-offer\r\n' }
        },
        async createAnswer() {
          return { type: 'answer', sdp: 'v=0\r\nfake-answer\r\n' }
        },
        async setLocalDescription() {},
        async setRemoteDescription() {
          pc.connectionState = 'connected'
          pc.iceConnectionState = 'connected'
          if (dc !== undefined && dc.readyState === 'connecting') {
            dc.readyState = 'open'
            dc.onopen?.()
          }
        },
        async addIceCandidate() {},
        async getStats() {
          return makeLanStats()
        },
        close() {
          pc.connectionState = 'closed'
          pc.iceConnectionState = 'closed'
        },
      }
      return pc
    },
  }

  return {
    factory,
    dropDataChannel() {
      if (latestChannel === undefined) throw new Error('Expected DataChannel to be created before dropping.')
      latestChannel.readyState = 'closed'
      latestChannel.onclose?.()
    },
    getDataChannel() {
      return latestChannel
    },
  }
}

interface UpgraderTestFixture {
  transport: ControlledLoopbackTransport
  rpc: RemoteClientCore
  channel: UpgradeableSecureChannel & {
    attachIncomingLeg: ReturnType<typeof vi.fn>
    switchOutboundLeg: ReturnType<typeof vi.fn>
    detachLeg: ReturnType<typeof vi.fn>
    markPreviousLegEndCounter: ReturnType<typeof vi.fn>
    markPreviousLegOutboundDrained: ReturnType<typeof vi.fn>
    attachedLegs: Set<SequencedOutboundTransport>
  }
  rtc: FakeRtcHarness
  telemetry: LiveTransportUpgradeTelemetry[]
  onUpgraded: ReturnType<typeof vi.fn>
  upgrader: ClientLiveTransportUpgrader
  activateRequested: Deferred<RecordedRpcRequest>
  drainRequested: Deferred<RecordedRpcRequest>
  abortRequested: Deferred<RecordedRpcRequest>
}

async function createUpgraderFixture(options: { outboundCounter?: number } = {}): Promise<UpgraderTestFixture> {
  const activateRequested = createDeferred<RecordedRpcRequest>()
  const drainRequested = createDeferred<RecordedRpcRequest>()
  const abortRequested = createDeferred<RecordedRpcRequest>()

  const transport = new ControlledLoopbackTransport(req => {
    if (req.method === 'remote.transport.upgrade.offer') {
      transport.respond(req.id, { attemptId: req.params.attemptId, sdp: 'v=0\r\nfake-answer\r\n' })
    } else if (req.method === 'remote.transport.upgrade.activate') {
      activateRequested.resolve(req)
    } else if (req.method === 'remote.transport.upgrade.drain') {
      drainRequested.resolve(req)
      transport.respond(req.id, { ok: true, drained: true, previousLegEndCounter: 12 })
    } else if (req.method === 'remote.transport.upgrade.abort') {
      abortRequested.resolve(req)
      transport.respond(req.id, { ok: true })
    }
  })

  const rpc = new RemoteClientCore(transport)
  await rpc.connect()

  const attachedLegs = new Set<SequencedOutboundTransport>()
  const counter = options.outboundCounter ?? 7
  const channel = {
    outboundCounter: counter,
    attachedLegs,
    attachIncomingLeg: vi.fn((leg: SequencedOutboundTransport) => {
      attachedLegs.add(leg)
    }),
    switchOutboundLeg: vi.fn(async (_leg: SequencedOutboundTransport) => counter),
    detachLeg: vi.fn(async (leg: SequencedOutboundTransport) => {
      attachedLegs.delete(leg)
      await leg.close()
    }),
    markPreviousLegEndCounter: vi.fn(),
    markPreviousLegOutboundDrained: vi.fn(),
    relayTrafficBytes: () => ({ sent: 128, received: 256 }),
  }

  const rtc = createFakeRtcFactory()
  const telemetry: LiveTransportUpgradeTelemetry[] = []
  const onUpgraded = vi.fn()
  const upgrader = new ClientLiveTransportUpgrader({
    connectionId: 'conn-upgrader-test',
    rpc,
    channel,
    rtcFactory: rtc.factory,
    onUpgraded,
    onTelemetry: event => telemetry.push(event),
  })

  return {
    transport,
    rpc,
    channel,
    rtc,
    telemetry,
    onUpgraded,
    upgrader,
    activateRequested,
    drainRequested,
    abortRequested,
  }
}

describe('ClientLiveTransportUpgrader pre-switchover liveness guard', () => {
  it('aborts and detaches without switching outbound leg when the candidate DataChannel closes during activate', async () => {
    const fixture = await createUpgraderFixture()
    const promotePromise = fixture.upgrader.promote()

    const activateReq = await fixture.activateRequested.promise
    expect(fixture.channel.attachIncomingLeg).toHaveBeenCalledTimes(1)
    const attachedLeg = fixture.channel.attachIncomingLeg.mock.calls[0]![0] as SequencedOutboundTransport

    fixture.rtc.dropDataChannel()
    expect(attachedLeg.getStats().connected).toBe(false)

    fixture.transport.respond(activateReq.id, { activated: true, mode: 'LAN', previousLegEndCounter: 3 })

    const promoted = await promotePromise
    const abortReq = await fixture.abortRequested.promise

    expect(promoted).toBe(false)
    expect(abortReq.params).toEqual({ attemptId: activateReq.params.attemptId })
    expect(fixture.channel.switchOutboundLeg).not.toHaveBeenCalled()
    expect(fixture.channel.detachLeg).toHaveBeenCalledTimes(1)
    expect(fixture.channel.detachLeg).toHaveBeenCalledWith(attachedLeg)
    expect(fixture.channel.attachedLegs.size).toBe(0)
    expect(fixture.onUpgraded).not.toHaveBeenCalled()
    expect(fixture.transport.closed).toBe(false)
    expect(fixture.upgrader.currentMode).toBe('Relay')
    expect(fixture.upgrader.activeTransport).toBeUndefined()
    expect(fixture.transport.requests.some(req => req.method === 'remote.transport.upgrade.drain')).toBe(false)
    expect(fixture.telemetry).toEqual([
      expect.objectContaining({
        attemptId: activateReq.params.attemptId,
        from: 'Relay',
        outcome: 'aborted',
      }),
    ])

    await fixture.upgrader.close()
    await fixture.rpc.close()
  })

  it('aborts and detaches without switching outbound leg when upgrader.close() runs during activate', async () => {
    const fixture = await createUpgraderFixture()
    const promotePromise = fixture.upgrader.promote()

    const activateReq = await fixture.activateRequested.promise
    expect(fixture.channel.attachIncomingLeg).toHaveBeenCalledTimes(1)
    const attachedLeg = fixture.channel.attachIncomingLeg.mock.calls[0]![0] as SequencedOutboundTransport

    await fixture.upgrader.close()
    fixture.transport.respond(activateReq.id, { activated: true, mode: 'LAN', previousLegEndCounter: 3 })

    const promoted = await promotePromise
    const abortReq = await fixture.abortRequested.promise

    expect(promoted).toBe(false)
    expect(abortReq.params).toEqual({ attemptId: activateReq.params.attemptId })
    expect(fixture.channel.switchOutboundLeg).not.toHaveBeenCalled()
    expect(fixture.channel.detachLeg).toHaveBeenCalledTimes(1)
    expect(fixture.channel.detachLeg).toHaveBeenCalledWith(attachedLeg)
    expect(fixture.channel.attachedLegs.size).toBe(0)
    expect(fixture.onUpgraded).not.toHaveBeenCalled()
    expect(fixture.transport.closed).toBe(false)
    expect(fixture.upgrader.currentMode).toBe('Relay')
    expect(fixture.upgrader.activeTransport).toBeUndefined()
    expect(fixture.transport.requests.some(req => req.method === 'remote.transport.upgrade.drain')).toBe(false)
    expect(fixture.telemetry).toEqual([
      expect.objectContaining({
        attemptId: activateReq.params.attemptId,
        from: 'Relay',
        outcome: 'aborted',
      }),
    ])

    await fixture.rpc.close()
  })
})

describe('ClientLiveTransportUpgrader healthy upgrade switchover', () => {
  it('activates, switches outbound leg, and sends remote.transport.upgrade.drain when the candidate leg stays connected', async () => {
    const fixture = await createUpgraderFixture({ outboundCounter: 9 })
    const promotePromise = fixture.upgrader.promote()

    const activateReq = await fixture.activateRequested.promise
    const attachedLeg = fixture.channel.attachIncomingLeg.mock.calls[0]![0] as SequencedOutboundTransport
    expect(attachedLeg.getStats().connected).toBe(true)

    fixture.transport.respond(activateReq.id, { activated: true, mode: 'LAN', previousLegEndCounter: 4 })

    const promoted = await promotePromise
    const drainReq = await fixture.drainRequested.promise

    expect(promoted).toBe(true)
    expect(fixture.channel.switchOutboundLeg).toHaveBeenCalledTimes(1)
    expect(fixture.channel.switchOutboundLeg).toHaveBeenCalledWith(attachedLeg, { closePrevious: true })
    expect(fixture.channel.detachLeg).not.toHaveBeenCalled()
    expect(drainReq.params).toEqual({
      attemptId: activateReq.params.attemptId,
      previousLegEndCounter: 9,
    })
    expect(fixture.upgrader.currentMode).toBe('LAN')
    expect(fixture.upgrader.activeTransport).toBe(attachedLeg)
    expect(fixture.onUpgraded).toHaveBeenCalledTimes(1)
    expect(fixture.onUpgraded).toHaveBeenCalledWith('LAN', attachedLeg)
    expect(fixture.transport.requests.some(req => req.method === 'remote.transport.upgrade.abort')).toBe(false)
    expect(fixture.telemetry).toEqual([
      expect.objectContaining({
        attemptId: activateReq.params.attemptId,
        from: 'Relay',
        to: 'LAN',
        outcome: 'activated',
      }),
    ])

    await fixture.upgrader.close()
    await fixture.rpc.close()
  })
})
