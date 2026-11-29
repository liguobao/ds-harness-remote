vi.mock('expo', () => ({ requireOptionalNativeModule: () => undefined }))
import { describe, expect, it, vi } from 'vitest'
import { generateKeyPair, NoiseIkSession, createNoisePrologue } from '@dsh-remote/crypto'
import { ClientLiveTransportUpgrader, RemoteClientCore } from '@dsh-remote/client-core'
import {
  SecureMessageCodec,
  createRpcResponse,
  decodeMessage,
  encodeMessage,
  unwrapUpgradedTransportFrame,
  wrapUpgradedTransportFrame,
  type RemoteMessage,
} from '@dsh-remote/protocol'
import {
  AdaptiveTransport,
  RtcChunkCodec,
  type RtcDataChannel,
  type RtcPeerConnection,
  type RtcPeerConnectionFactory,
  type RtcStats,
  type SecureHandshakeTransport,
  type SequencedOutboundTransport,
} from '@dsh-remote/webrtc'
import { SecureTransport } from '../src/services/secure-transport'

function createPairedHandshake() {
  const clientKeys = generateKeyPair()
  const hostKeys = generateKeyPair()
  const connectionId = 'conn-android-upg'
  const hostNoise = new NoiseIkSession({
    role: 'responder',
    localPrivateKey: hostKeys.privateKey,
    localPublicKey: hostKeys.publicKey,
    remotePublicKey: clientKeys.publicKey,
    prologue: createNoisePrologue(connectionId, 'host-1', 'client-1'),
  })
  let onMsg: ((data: Uint8Array) => void) | undefined
  let onHs: ((step: number, data: Uint8Array) => void) | undefined
  const relayOutbound: Uint8Array[] = []
  const inner: SecureHandshakeTransport = {
    connect: async () => undefined,
    connectionInfo: () => ({ connectionId, localDeviceId: 'client-1', remoteDeviceId: 'host-1' }),
    sendHandshake: async (_step, data) => {
      hostNoise.readHandshake(data)
      onHs?.(2, hostNoise.writeHandshake())
    },
    onHandshake: cb => { onHs = cb; return () => { onHs = undefined } },
    send: async data => { relayOutbound.push(data) },
    onMessage: cb => { onMsg = cb; return () => { onMsg = undefined } },
    onClose: () => () => undefined,
    close: async () => undefined,
    getStats: () => ({ mode: 'Relay', connected: true, bytesSent: 0, bytesReceived: 0 }),
  }
  return { clientKeys, hostKeys, hostNoise, inner, relayOutbound, deliverRelay: (cipher: Uint8Array) => onMsg?.(cipher) }
}

function makeStats(tier: 'LAN' | 'P2P' | 'TURN'): RtcStats {
  const localType = tier === 'TURN' ? 'relay' : tier === 'P2P' ? 'srflx' : 'host'
  const localAddr = tier === 'LAN' ? '192.168.1.10' : '203.0.113.10'
  const remoteAddr = tier === 'LAN' ? '192.168.1.20' : '198.51.100.20'
  return new Map([
    ['L1', { id: 'L1', type: 'local-candidate', candidateType: localType, address: localAddr }],
    ['R1', { id: 'R1', type: 'remote-candidate', candidateType: localType === 'relay' ? 'srflx' : localType, address: remoteAddr }],
    ['P1', { id: 'P1', type: 'candidate-pair', localCandidateId: 'L1', remoteCandidateId: 'R1', state: 'succeeded', nominated: true }],
    ['T1', { id: 'T1', type: 'transport', selectedCandidatePairId: 'P1' }],
  ])
}

describe('Android SecureTransport live upgrade & cross-leg reorder', () => {
  it('switches outbound leg without re-handshaking, tracks Relay byte cost separately, and reorders fast DataChannel frames overtaking Relay frames', async () => {
    const { clientKeys, hostKeys, hostNoise, inner, relayOutbound, deliverRelay } = createPairedHandshake()
    const secure = new SecureTransport(
      inner,
      { deviceId: 'client-1', name: 'Phone', platform: 'android', publicKey: clientKeys.publicKey, privateKey: clientKeys.privateKey },
      { deviceId: 'host-1', name: 'Mac', platform: 'darwin', identityKey: hostKeys.publicKey, membershipId: 'm1', online: true, trusted: true },
    )
    const received: string[] = []
    secure.onMessage(msg => received.push(new TextDecoder().decode(msg)))
    await secure.connect()

    await secure.send(new TextEncoder().encode('hello-relay'))
    expect(relayOutbound).toHaveLength(1)
    const relaySentBeforeUpgrade = secure.relayTrafficBytes().sent

    let onSeq: ((counter: number, cipher: Uint8Array) => void) | undefined
    const dcSent: Array<{ counter: number; cipher: Uint8Array }> = []
    const lanLeg: SequencedOutboundTransport = {
      isSequencedUpgradeLeg: true,
      mode: 'LAN',
      selectedTransport: 'lan',
      connect: async () => undefined,
      send: async () => { throw new Error('unused') },
      sendSequenced: async (counter, cipher) => { dcSent.push({ counter, cipher }) },
      onSequencedMessage: cb => { onSeq = cb; return () => { onSeq = undefined } },
      onMessage: () => () => undefined,
      onClose: () => () => undefined,
      close: async () => undefined,
      getStats: () => ({ mode: 'LAN', connected: true, bytesSent: 100, bytesReceived: 200 }),
      connectionDetails: async () => ({ mode: 'LAN', transport: 'lan', connectionState: 'connected', iceConnectionState: 'connected', diagnostics: {} as never }),
    }

    secure.attachIncomingLeg(lanLeg)
    const endCounter = await secure.switchOutboundLeg(lanLeg, { closePrevious: true })
    expect(endCounter).toBe(1)
    expect(secure.getStats().mode).toBe('LAN')

    await secure.send(new TextEncoder().encode('hello-lan'))
    expect(dcSent).toHaveLength(1)
    expect(dcSent[0]!.counter).toBe(1)
    expect(secure.relayTrafficBytes().sent).toBe(relaySentBeforeUpgrade)

    const hostCodec = new SecureMessageCodec()
    const c0 = hostNoise.encrypt(hostCodec.encode(new TextEncoder().encode('snap-0'))[0]!)
    const c1 = hostNoise.encrypt(hostCodec.encode(new TextEncoder().encode('delta-1'))[0]!)

    onSeq?.(1, c1)
    expect(received).toEqual([])
    deliverRelay(c0)
    expect(received).toEqual(['snap-0', 'delta-1'])

    await secure.close()
  })

  it('survives old P2P DataChannel closing as soon as drain RPC arrives on second upgrade (P2P -> LAN)', async () => {
    const { clientKeys, hostKeys, hostNoise, inner } = createPairedHandshake()
    const hostIncoming = new SecureMessageCodec()
    const hostOutgoing = new SecureMessageCodec()
    let tier: 'P2P' | 'LAN' = 'P2P'
    const clientDcs: RtcDataChannel[] = []
    const drainWatermarks: number[] = []

    const hostRtcChunkOut = new RtcChunkCodec()
    const hostRtcChunkIn = new RtcChunkCodec()
    const sendFromHostOnDc = (dcIndex: number, msg: RemoteMessage, delayMs = 0) => {
      const encoded = encodeMessage(msg)
      for (const pt of hostOutgoing.encode(encoded)) {
        const cipher = hostNoise.encrypt(pt)
        const ctr = Number(hostNoise.sendingCounter() - 1n)
        const framed = wrapUpgradedTransportFrame(ctr, cipher)
        for (const rtch of hostRtcChunkOut.encode(framed)) {
          const buf = rtch.buffer.slice(rtch.byteOffset, rtch.byteOffset + rtch.byteLength) as ArrayBuffer
          const deliver = () => clientDcs[dcIndex]?.onmessage?.({ data: buf })
          if (delayMs > 0) setTimeout(deliver, delayMs)
          else deliver()
        }
      }
    }

    // Intercept Relay sends during first upgrade
    inner.send = async cipher => {
      const pt = hostIncoming.decode(hostNoise.decrypt(cipher))
      if (!pt) return
      const req = decodeMessage(pt) as RemoteMessage<{ method: string; params: Record<string, unknown> }>
      if (req.payload.method === 'remote.transport.upgrade.offer') {
        sendFromHostOnRelay(createRpcResponse(req.id, { attemptId: req.payload.params.attemptId, sdp: 'v=0\r\nans' }))
      } else if (req.payload.method === 'remote.transport.upgrade.activate') {
        sendFromHostOnDc(0, createRpcResponse(req.id, { activated: true, mode: 'P2P', previousLegEndCounter: Number(hostNoise.sendingCounter()) }))
      }
    }
    let relaySeqCb: ((ctr: number | undefined, d: Uint8Array) => void) | undefined
    inner.onSequencedMessage = cb => { relaySeqCb = cb; return () => { relaySeqCb = undefined } }
    const sendFromHostOnRelay = (msg: RemoteMessage) => {
      for (const pt of hostOutgoing.encode(encodeMessage(msg))) {
        const cipher = hostNoise.encrypt(pt)
        const ctr = Number(hostNoise.sendingCounter() - 1n)
        relaySeqCb?.(ctr, cipher)
      }
    }

    const factory: RtcPeerConnectionFactory = {
      create() {
        const idx = clientDcs.length
        const dc: RtcDataChannel = {
          label: 'dsh', ordered: true, readyState: 'connecting', bufferedAmount: 0, binaryType: 'arraybuffer',
          onopen: null, onmessage: null, onclose: null, onerror: null, onbufferedamountlow: null,
          send: raw => {
            if (dc.readyState !== 'open') throw new Error('DC already closed')
            const assembled = hostRtcChunkIn.decode(new Uint8Array(raw as ArrayBuffer))
            if (!assembled) return
            const { ciphertext } = unwrapUpgradedTransportFrame(assembled)
            const pt = hostIncoming.decode(hostNoise.decrypt(ciphertext))
            if (!pt) return
            const req = decodeMessage(pt) as RemoteMessage<{ method: string; params: Record<string, unknown> }>
            if (req.payload.method === 'remote.transport.upgrade.offer') {
              sendFromHostOnDc(idx, createRpcResponse(req.id, { attemptId: req.payload.params.attemptId, sdp: 'v=0\r\nans2' }))
            } else if (req.payload.method === 'remote.transport.upgrade.activate') {
              // Host does NOT close dc[0] during activate; responds on new dc[1] after 25ms!
              sendFromHostOnDc(1, createRpcResponse(req.id, { activated: true, mode: 'LAN', previousLegEndCounter: Number(hostNoise.sendingCounter()) }), 25)
            } else if (req.payload.method === 'remote.transport.upgrade.drain') {
              drainWatermarks.push(req.payload.params.previousLegEndCounter as number)
              if (idx === 1) {
                // On 2nd hop (P2P -> LAN), immediately close superseded P2P dc[0] firing real client dc.onclose()!
                clientDcs[0]!.readyState = 'closed'
                clientDcs[0]!.onclose?.()
              }
              sendFromHostOnDc(idx, createRpcResponse(req.id, { ok: true }))
            } else {
              sendFromHostOnDc(idx, createRpcResponse(req.id, { ok: true, echo: req.payload.params }))
            }
          },
          close: () => { if (dc.readyState !== 'closed') { dc.readyState = 'closed'; dc.onclose?.() } },
        }
        clientDcs.push(dc)
        const pc: RtcPeerConnection = {
          connectionState: 'new', iceConnectionState: 'new', iceGatheringState: 'new', signalingState: 'stable',
          onicecandidate: null, ondatachannel: null, onconnectionstatechange: null, oniceconnectionstatechange: null, onicegatheringstatechange: null,
          createDataChannel: () => dc,
          createOffer: async () => ({ type: 'offer', sdp: 'v=0\r\noffer' }),
          createAnswer: async () => ({ type: 'answer', sdp: 'v=0\r\nanswer' }),
          setLocalDescription: async () => undefined,
          setRemoteDescription: async () => {
            queueMicrotask(() => {
              pc.connectionState = 'connected'
              pc.iceConnectionState = 'connected'
              dc.readyState = 'open'
              dc.onopen?.()
            })
          },
          addIceCandidate: async () => undefined,
          getStats: async () => makeStats(tier),
          close: () => dc.close(),
        }
        return pc
      },
    }

    let closed = false
    const secure = new SecureTransport(
      inner,
      { deviceId: 'client-1', name: 'Phone', platform: 'android', publicKey: clientKeys.publicKey, privateKey: clientKeys.privateKey },
      { deviceId: 'host-1', name: 'Mac', platform: 'darwin', identityKey: hostKeys.publicKey, membershipId: 'm1', online: true, trusted: true },
    )
    const core = new RemoteClientCore(secure)
    core.onClose(() => { closed = true })
    await core.connect()

    const upgrader = new ClientLiveTransportUpgrader({
      connectionId: 'conn-android-upg',
      rpc: core,
      channel: secure,
      rtcFactory: factory,
    })

    expect(await upgrader.promote()).toBe(true)
    expect(secure.getStats().mode).toBe('P2P')

    tier = 'LAN'
    const p = upgrader.promote({ preferLan: true })
    await new Promise(resolve => setTimeout(resolve, 5))
    const inFlightRpc = core.rpc('harness.transport.describe', { during: 'activate' })
    const [ok, res] = await Promise.all([p, inFlightRpc])
    expect(ok).toBe(true)
    expect(res).toEqual({ ok: true, echo: { during: 'activate' } })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(drainWatermarks.length).toBe(2)
    expect(clientDcs[0]!.readyState).toBe('closed')
    expect(closed).toBe(false)
    expect(secure.getStats().mode).toBe('LAN')

    await upgrader.close()
    await core.close()
  })

  it('retires inner Relay dataSocket after upgrade drain so old dataSocket close cannot tear down LAN while preserving upgraded-leg liveness', async () => {
    const { clientKeys, hostKeys, hostNoise, inner, deliverRelay } = createPairedHandshake()
    let dataSocketOpen = true
    let dataSocketOnClose: (() => void) | null = () => {
      if (dataSocketOpen) {
        dataSocketOpen = false
        innerCloseCb?.(new Error('Relay data socket closed'))
      }
    }
    let innerCloseCb: ((error?: Error) => void) | undefined
    inner.onClose = cb => { innerCloseCb = cb; return () => { innerCloseCb = undefined } }

    let capturedUpgradedAlive: (() => boolean) | undefined
    const retireSpy = vi.fn((isUpgradedLegActive?: () => boolean) => {
      capturedUpgradedAlive = isUpgradedLegActive
      dataSocketOnClose = null
      dataSocketOpen = false
    })
    inner.retireRelayDataSocket = retireSpy

    const secure = new SecureTransport(
      inner,
      { deviceId: 'client-1', name: 'Phone', platform: 'android', publicKey: clientKeys.publicKey, privateKey: clientKeys.privateKey },
      { deviceId: 'host-1', name: 'Mac', platform: 'darwin', identityKey: hostKeys.publicKey, membershipId: 'm1', online: true, trusted: true },
    )
    const closed = vi.fn()
    const received: string[] = []
    secure.onClose(closed)
    secure.onMessage(msg => received.push(new TextDecoder().decode(msg)))
    await secure.connect()

    let lanConnected = true
    let onSeq: ((counter: number, cipher: Uint8Array) => void) | undefined
    const lanLeg: SequencedOutboundTransport = {
      isSequencedUpgradeLeg: true,
      mode: 'LAN',
      selectedTransport: 'lan',
      connect: async () => undefined,
      send: async () => { throw new Error('unused') },
      sendSequenced: async () => undefined,
      onSequencedMessage: cb => { onSeq = cb; return () => { onSeq = undefined } },
      onMessage: () => () => undefined,
      onClose: () => () => undefined,
      close: async () => { lanConnected = false },
      getStats: () => ({ mode: 'LAN', connected: lanConnected, bytesSent: 0, bytesReceived: 0 }),
      connectionDetails: async () => ({ mode: 'LAN', transport: 'lan', connectionState: 'connected', iceConnectionState: 'connected', diagnostics: {} as never }),
    }

    secure.attachIncomingLeg(lanLeg)
    await secure.switchOutboundLeg(lanLeg, { closePrevious: true })
    // Not retired until drain completes (trailing frame 0 still in flight on Relay).
    expect(retireSpy).not.toHaveBeenCalled()

    const hostCodec = new SecureMessageCodec()
    const c0 = hostNoise.encrypt(hostCodec.encode(new TextEncoder().encode('trailing-relay-0'))[0]!)
    const c1 = hostNoise.encrypt(hostCodec.encode(new TextEncoder().encode('upgraded-lan-1'))[0]!)

    secure.markPreviousLegEndCounter(1)
    onSeq?.(1, c1)
    expect(retireSpy).not.toHaveBeenCalled()

    // Trailing Relay frame arrives -> watermark satisfied -> inner.retireRelayDataSocket fires immediately.
    deliverRelay(c0)
    expect(received).toEqual(['trailing-relay-0', 'upgraded-lan-1'])
    expect(retireSpy).toHaveBeenCalledOnce()
    expect(dataSocketOpen).toBe(false)
    expect(dataSocketOnClose).toBeNull()
    expect(capturedUpgradedAlive?.()).toBe(true)
    expect(closed).not.toHaveBeenCalled()

    // Old Relay dataSocket closing afterwards cannot tear down the healthy LAN tunnel.
    ;(dataSocketOnClose as (() => void) | null)?.()
    expect(closed).not.toHaveBeenCalled()
    expect(secure.getStats().mode).toBe('LAN')

    // Once the upgraded leg disconnects or SecureTransport closes, liveness reports false.
    lanConnected = false
    expect(capturedUpgradedAlive?.()).toBe(false)

    await secure.close()
  })

  it('keeps SecureTransport + AdaptiveTransport healthy when Host closes dataSocket during drain, and fails closed if un-upgraded or upgraded leg died', async () => {
    class MockRelayWs {
      static readonly OPEN = 1
      static instances: MockRelayWs[] = []
      readyState = 0
      binaryType = ''
      sent: string[] = []
      onopen: (() => void) | null = null
      onmessage: ((event: { data: string }) => void) | null = null
      onerror: (() => void) | null = null
      onclose: ((event: { code: number; reason: string }) => void) | null = null
      constructor(readonly url: string) { MockRelayWs.instances.push(this) }
      open(): void { this.readyState = 1; this.onopen?.() }
      receive(value: unknown): void { this.onmessage?.({ data: JSON.stringify(value) }) }
      send(value: string): void { this.sent.push(value) }
      close(): void { this.readyState = 3 }
    }

    const setupSession = async () => {
      MockRelayWs.instances = []
      vi.stubGlobal('WebSocket', MockRelayWs)
      const clientKeys = generateKeyPair()
      const hostKeys = generateKeyPair()
      const connectionId = 'conn-adaptive-drain'
      const hostNoise = new NoiseIkSession({
        role: 'responder',
        localPrivateKey: hostKeys.privateKey,
        localPublicKey: hostKeys.publicKey,
        remotePublicKey: clientKeys.publicKey,
        prologue: createNoisePrologue(connectionId, 'host-1', 'client-1'),
      })
      const adaptive = new AdaptiveTransport('wss://remote.example/ws/v1/connect', {
        role: 'client',
        deviceId: 'client-1',
        accessToken: 'access-token',
        targetDeviceId: 'host-1',
        forceRelay: true,
      })
      const secure = new SecureTransport(
        adaptive,
        { deviceId: 'client-1', name: 'Phone', platform: 'android', publicKey: clientKeys.publicKey, privateKey: clientKeys.privateKey },
        { deviceId: 'host-1', name: 'Mac', platform: 'darwin', identityKey: hostKeys.publicKey, membershipId: 'm1', online: true, trusted: true },
      )
      const connecting = secure.connect()
      await vi.waitFor(() => expect(MockRelayWs.instances).toHaveLength(1))
      const control = MockRelayWs.instances[0]!
      control.open()
      control.receive({
        v: 1,
        id: 'ha',
        type: 'hello.ack',
        timestamp: Date.now(),
        payload: {
          protocol: 1,
          serverVersion: '0.1.0',
          connectionSessionId: 'ctrl-1',
          heartbeatIntervalMs: 25_000,
          maxControlFrameBytes: 65_536,
          maxRelayFrameBytes: 1_048_576,
          capabilities: ['transport.relay', 'transport.relay.attach', 'transport.relay.resume.v1'],
        },
      })
      await Promise.resolve()
      control.receive({
        v: 1,
        id: 'ca',
        type: 'connect.accepted',
        timestamp: Date.now(),
        payload: {
          connectionId,
          relayEndpoint: 'wss://relay.example/ws',
          relayTicket: 'ticket-1',
          relayNodeId: 'relay-1',
          relayEpoch: 1,
          relayRecoveryTicket: 'rec-1',
        },
      })
      await vi.waitFor(() => expect(MockRelayWs.instances).toHaveLength(2))
      const data = MockRelayWs.instances[1]!
      data.open()
      data.receive({ v: 1, id: 'rr', type: 'relay.ready', timestamp: Date.now(), payload: { connectionId, epoch: 1 } })
      await vi.waitFor(() => expect(control.sent.some(s => JSON.parse(s).type === 'secure.handshake')).toBe(true))
      const hs1 = JSON.parse(control.sent.find(s => JSON.parse(s).type === 'secure.handshake')!)
      const hsBytes = Uint8Array.from(Buffer.from(hs1.payload.data, 'base64url'))
      hostNoise.readHandshake(hsBytes)
      const hsReply = Buffer.from(hostNoise.writeHandshake()).toString('base64url')
      control.receive({
        v: 1,
        id: 'hs2',
        type: 'secure.handshake',
        timestamp: Date.now(),
        payload: { connectionId, targetDeviceId: 'client-1', step: 2, data: hsReply },
      })
      await connecting
      return { adaptive, secure, control, data, hostNoise }
    }

    try {
      // Case 1: Upgraded leg active, dataSocket still draining (markPreviousLegEndCounter NOT yet satisfied)
      const s1 = await setupSession()
      const closed1 = vi.fn()
      const received1: string[] = []
      s1.secure.onClose(closed1)
      s1.secure.onMessage(msg => received1.push(new TextDecoder().decode(msg)))

      let lanConnected = true
      let onLanSeq: ((counter: number, cipher: Uint8Array) => void) | undefined
      const lanSent: Array<{ counter: number; cipher: Uint8Array }> = []
      const lanLeg: SequencedOutboundTransport = {
        isSequencedUpgradeLeg: true,
        mode: 'LAN',
        selectedTransport: 'lan',
        connect: async () => undefined,
        send: async () => { throw new Error('unused') },
        sendSequenced: async (counter, cipher) => { lanSent.push({ counter, cipher }) },
        onSequencedMessage: cb => { onLanSeq = cb; return () => { onLanSeq = undefined } },
        onMessage: () => () => undefined,
        onClose: () => () => undefined,
        close: async () => { lanConnected = false },
        getStats: () => ({ mode: 'LAN', connected: lanConnected, bytesSent: 0, bytesReceived: 0 }),
        connectionDetails: async () => ({ mode: 'LAN', transport: 'lan', connectionState: 'connected', iceConnectionState: 'connected', diagnostics: {} as never }),
      }

      s1.secure.attachIncomingLeg(lanLeg)
      await s1.secure.switchOutboundLeg(lanLeg, { closePrevious: true })
      // Host closes its dataSocket while Client is still draining -> relay.detach + onclose arrive BEFORE retireRelayDataSocket!
      s1.data.receive({ v: 1, id: 'det', type: 'relay.detach', timestamp: Date.now(), payload: {} })
      await Promise.resolve()
      s1.data.readyState = 3
      s1.data.onclose?.({ code: 1000, reason: 'transport upgraded' })

      expect(closed1).not.toHaveBeenCalled()
      expect(s1.data.readyState).toBe(3)
      expect(s1.data.onmessage).toBeNull()

      // Upgraded LAN leg continues sending and receiving normally.
      await s1.secure.send(new TextEncoder().encode('post-detach-send'))
      expect(lanSent).toHaveLength(1)
      const hostCodec = new SecureMessageCodec()
      const msg0 = s1.hostNoise.encrypt(hostCodec.encode(new TextEncoder().encode('post-detach-recv'))[0]!)
      onLanSeq?.(0, msg0)
      expect(received1).toEqual(['post-detach-recv'])

      // If the upgraded leg later dies while dataSocket had NOT been retired yet (in a fresh session):
      await s1.secure.close()

      // Case 2: Un-upgraded pure Relay connection receiving relay.detach still fails closed.
      const s2 = await setupSession()
      const closed2 = vi.fn()
      s2.secure.onClose(closed2)
      s2.data.receive({ v: 1, id: 'det2', type: 'relay.detach', timestamp: Date.now(), payload: {} })
      await vi.waitFor(() => expect(closed2).toHaveBeenCalledOnce())
      await s2.secure.close()

      // Case 3: Upgraded leg disconnected (lanConnected = false) before dataSocket detaches -> fails closed.
      const s3 = await setupSession()
      const closed3 = vi.fn()
      s3.secure.onClose(closed3)
      let lan3Connected = true
      const lan3: SequencedOutboundTransport = {
        isSequencedUpgradeLeg: true,
        mode: 'LAN',
        selectedTransport: 'lan',
        connect: async () => undefined,
        send: async () => undefined,
        sendSequenced: async () => undefined,
        onSequencedMessage: () => () => undefined,
        onMessage: () => () => undefined,
        onClose: () => () => undefined,
        close: async () => { lan3Connected = false },
        getStats: () => ({ mode: 'LAN', connected: lan3Connected, bytesSent: 0, bytesReceived: 0 }),
        connectionDetails: async () => ({ mode: 'LAN', transport: 'lan', connectionState: 'connected', iceConnectionState: 'connected', diagnostics: {} as never }),
      }
      s3.secure.attachIncomingLeg(lan3)
      await s3.secure.switchOutboundLeg(lan3, { closePrevious: true })
      lan3Connected = false
      s3.data.receive({ v: 1, id: 'det3', type: 'relay.detach', timestamp: Date.now(), payload: {} })
      await vi.waitFor(() => expect(closed3).toHaveBeenCalledOnce())
      await s3.secure.close()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
