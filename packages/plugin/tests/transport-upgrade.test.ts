import { describe, expect, it, vi } from 'vitest'
import { generateKeyPair, NoiseIkSession, createNoisePrologue } from '@dsh-remote/crypto'
import {
  SecureMessageCodec,
  SequencedCiphertextReorderBuffer,
  createRpcRequest,
  createRpcResponse,
  decodeMessage,
  encodeMessage,
  type RemoteMessage,
} from '@dsh-remote/protocol'
import { ClientLiveTransportUpgrader, RemoteClientCore, type UpgradeableSecureChannel } from '@dsh-remote/client-core'
import {
  isSequencedOutboundTransport,
  type RtcDataChannel,
  type RtcPeerConnection,
  type RtcPeerConnectionFactory,
  type RtcStats,
  type SequencedOutboundTransport,
} from '@dsh-remote/webrtc'
import { ServerNoiseChannel } from '../src/server-connection.js'
import * as ipv6OnLink from '../src/ipv6-on-link.js'
import { TransportUpgradeHost, wrapUpgradedTransportFrame, type TransportTier } from '../src/transport-upgrade.js'

function makeStats(tier: 'LAN' | 'P2P' | 'TURN' | 'unverified'): RtcStats {
  if (tier === 'unverified') return new Map()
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

function createPairedRtcFactories(hostTier: () => 'LAN' | 'P2P' | 'TURN' | 'unverified', clientTier?: () => 'LAN' | 'P2P' | 'TURN' | 'unverified') {
  const pairs: Array<{ clientDc?: RtcDataChannel; hostDc?: RtcDataChannel; hostPcClosed: boolean; clientPcClosed: boolean; closeHostDc: () => void }> = []
  let pendingPair: typeof pairs[number] | undefined

  const clientFactory: RtcPeerConnectionFactory = {
    create() {
      const pair: typeof pairs[number] = { hostPcClosed: false, clientPcClosed: false, closeHostDc: () => undefined }
      pairs.push(pair)
      pendingPair = pair
      const dc: RtcDataChannel = {
        label: 'dsh', ordered: true, readyState: 'connecting', bufferedAmount: 0, binaryType: 'arraybuffer',
        onopen: null, onmessage: null, onclose: null, onerror: null, onbufferedamountlow: null,
        send: data => {
          if (pair.hostDc && pair.hostDc.readyState === 'open') {
            pair.hostDc.onmessage?.({ data })
          }
        },
        close: () => { dc.readyState = 'closed'; dc.onclose?.() },
      }
      pair.clientDc = dc
      const pc: RtcPeerConnection = {
        connectionState: 'new', iceConnectionState: 'new', iceGatheringState: 'new', signalingState: 'stable',
        onicecandidate: null, ondatachannel: null, onconnectionstatechange: null, oniceconnectionstatechange: null, onicegatheringstatechange: null,
        createDataChannel: () => dc,
        createOffer: async () => ({ type: 'offer', sdp: 'v=0\r\noffer' }),
        createAnswer: async () => ({ type: 'answer', sdp: 'v=0\r\nanswer' }),
        setLocalDescription: async () => {
          pc.onicecandidate?.({ candidate: { candidate: 'candidate:1 1 udp 1 192.168.1.10 5000 typ host', sdpMid: '0' } })
        },
        setRemoteDescription: async () => {
          queueMicrotask(() => {
            if (pair.clientPcClosed || pair.hostPcClosed) return
            dc.readyState = 'open'
            dc.onopen?.()
            if (pair.hostDc) {
              pair.hostDc.readyState = 'open'
              pair.hostDc.onopen?.()
            }
          })
        },
        addIceCandidate: async () => undefined,
        getStats: async () => makeStats((clientTier ?? hostTier)()),
        close: () => { pair.clientPcClosed = true; dc.readyState = 'closed' },
      }
      return pc
    },
  }

  const hostFactory: RtcPeerConnectionFactory = {
    create() {
      const pair: typeof pairs[number] = pendingPair ?? { hostPcClosed: false, clientPcClosed: false, closeHostDc: () => undefined }
      const dc: RtcDataChannel = {
        label: 'dsh', ordered: true, readyState: 'connecting', bufferedAmount: 0, binaryType: 'arraybuffer',
        onopen: null, onmessage: null, onclose: null, onerror: null, onbufferedamountlow: null,
        send: data => {
          if (pair.clientDc && pair.clientDc.readyState === 'open') {
            pair.clientDc.onmessage?.({ data })
          }
        },
        close: () => { dc.readyState = 'closed'; dc.onclose?.() },
      }
      pair.hostDc = dc
      pair.closeHostDc = () => { dc.readyState = 'closed'; dc.onclose?.(); pair.clientDc?.onclose?.() }
      const pc: RtcPeerConnection = {
        connectionState: 'new', iceConnectionState: 'new', iceGatheringState: 'new', signalingState: 'stable',
        onicecandidate: null, ondatachannel: null, onconnectionstatechange: null, oniceconnectionstatechange: null, onicegatheringstatechange: null,
        createDataChannel: () => dc,
        createOffer: async () => ({ type: 'offer', sdp: 'v=0\r\noffer' }),
        createAnswer: async () => ({ type: 'answer', sdp: 'v=0\r\nanswer' }),
        setLocalDescription: async () => {
          pc.onicecandidate?.({ candidate: { candidate: 'candidate:2 1 udp 1 192.168.1.20 5000 typ host', sdpMid: '0' } })
          pc.ondatachannel?.({ channel: dc })
        },
        setRemoteDescription: async () => undefined,
        addIceCandidate: async () => undefined,
        getStats: async () => makeStats(hostTier()),
        close: () => { pair.hostPcClosed = true; dc.readyState = 'closed' },
      }
      return pc
    },
  }

  return { clientFactory, hostFactory, pairs }
}

describe('LAN Web address selection', () => {
  it.each([
    ['LAN', 'loopback', '::1:53718', '127.0.0.1'],
    ['LAN', 'loopback', '127.0.0.1:53718', '127.0.0.1'],
    ['LAN', 'private', '192.168.1.10:53718', '192.168.1.10'],
    ['LAN', 'unknown', undefined, undefined],
    ['P2P', 'loopback', '::1:53718', undefined],
  ] as const)('uses the verified %s %s endpoint %s', async (mode, localAddressScope, localAddress, expected) => {
    const rtc = { connectionDetails: async () => ({
      transport: mode === 'LAN' ? 'lan' : 'p2p', dataChannelState: 'open', localAddressScope, localAddress,
    }) }
    const channel = new ServerNoiseChannel({
      connectionId: 'c', membershipId: 'm', peer: { deviceId: 'p', publicKey: 'k' }, rtc,
    } as never, async () => {}, async () => {}, mode)
    expect(await channel.lanWebAddress()).toBe(expected)
  })

  it('uses the current Host ICE pair after switching from public IPv6 to private IPv4', async () => {
    let transport: 'lan' | 'p2p' | undefined = 'p2p'
    const rtc = { connectionDetails: async () => ({
      transport, dataChannelState: 'open',
      localAddressScope: transport === 'lan' ? 'private' : 'public',
      localAddress: transport === 'lan' ? '192.168.1.10:53718' : '[2001:db8::1]:53718',
    }) }
    const channel = new ServerNoiseChannel({
      connectionId: 'c', membershipId: 'm', peer: { deviceId: 'p', publicKey: 'k' }, rtc,
    } as never, async () => {}, async () => {}, 'P2P')

    expect(await channel.lanWebAddress()).toBeUndefined()
    transport = 'lan'
    expect(await channel.lanWebAddress()).toBe('192.168.1.10')
    expect(channel.mode).toBe('LAN')
    transport = undefined
    expect(await channel.lanWebAddress()).toBeUndefined()
    transport = 'p2p'
    expect(await channel.lanWebAddress()).toBeUndefined()
    expect(channel.mode).toBe('P2P')
  })
})

describe('IPv6 on-link display probe', () => {
  it('requires an explicitly selected Host pair, matching ports and a kernel neighbor', async () => {
    const verify = vi.spyOn(ipv6OnLink, 'isIpv6OnLink').mockResolvedValue(true)
    try {
      const pair = { hostAddress: '2001:db8::1', hostPort: 50_000, peerAddress: '2001:db8::2', peerPort: 50_001 }
      const path = {
        dataChannelState: 'open', explicitlySelected: true, transport: 'p2p',
        localCandidateType: 'host', localAddress: '2001:db8::1:50000',
        remoteCandidateType: 'prflx', remotePort: pair.peerPort,
      }
      const rtc = { connectionDetails: async () => path }
      const channel = new ServerNoiseChannel({
        connectionId: 'c', membershipId: 'm', peer: { deviceId: 'p', publicKey: 'k' }, rtc,
      } as never, async () => {}, async () => {}, 'P2P')

      await expect(channel.sameLinkIpv6Endpoints({ ...pair, hostPort: 50_002 })).resolves.toEqual([])
      await expect(channel.sameLinkIpv6Endpoints({ ...pair, peerPort: 50_002 })).resolves.toEqual([])
      path.explicitlySelected = false
      await expect(channel.sameLinkIpv6Endpoints(pair)).resolves.toEqual([])
      expect(verify).not.toHaveBeenCalled()

      path.explicitlySelected = true
      verify.mockResolvedValueOnce(false)
      await expect(channel.sameLinkIpv6Endpoints(pair)).resolves.toEqual([])
      await expect(channel.sameLinkIpv6Endpoints(pair)).resolves.toEqual(['2001:db8::1:50000'])
      await expect(channel.lanWebAddress(pair)).resolves.toBe('2001:db8::1')
      await expect(channel.lanWebAddress({ ...pair, peerPort: 50_002 })).resolves.toBeUndefined()
      expect(verify).toHaveBeenCalledWith(pair.hostAddress, pair.peerAddress)
      expect(channel.mode).toBe('P2P')
    } finally {
      verify.mockRestore()
    }
  })
})

describe('In-band Transport Upgrade & Reorder / Drain Boundaries', () => {
  it('strictly trusts Host ICE stats over inflated Client transport claims and rejects unverified paths', async () => {
    let mode: TransportTier = 'Relay'
    let hostObserved: 'LAN' | 'P2P' | 'TURN' | 'unverified' = 'TURN'
    const { clientFactory, hostFactory } = createPairedRtcFactories(() => hostObserved, () => 'LAN')

    const host = new TransportUpgradeHost({
      connectionId: 'conn-strict',
      peerDeviceId: 'peer-1',
      currentMode: () => mode,
      outboundCounter: () => 0,
      loadRtcFactory: async () => hostFactory,
      fetchIceServers: async () => [],
      onReceiveSequencedCiphertext: () => undefined,
      adoptRtc: async (_rtc, verified) => { mode = verified; return 0 },
      publishEvent: async () => undefined,
    })

    // Client creates PC first (just like real initiator), claims 'lan', while Host ICE stats observe 'TURN'
    const clientPc = clientFactory.create({})
    clientPc.createDataChannel('dsh')
    const ans = await host.offer({ attemptId: 'a1', sdp: 'v=0\r\noffer' })
    await clientPc.setRemoteDescription({ type: 'answer', sdp: ans.sdp })
    const res = await host.activate({ attemptId: 'a1', transport: 'lan', previousLegEndCounter: 0 })
    expect(res.activated).toBe(true)
    expect(res.mode).toBe('TURN')
    // Two-phase commit: Host stays on Relay until Client confirms switchover via drain.
    expect(mode).toBe('Relay')
    await host.drain({ attemptId: 'a1', previousLegEndCounter: 0 })
    expect(mode).toBe('TURN')

    // Unverified stats on Host -> rejected cleanly without elevating tier
    hostObserved = 'unverified'
    const clientPc2 = clientFactory.create({})
    clientPc2.createDataChannel('dsh')
    const ans2 = await host.offer({ attemptId: 'a2', sdp: 'v=0\r\noffer2' })
    await clientPc2.setRemoteDescription({ type: 'answer', sdp: ans2.sdp })
    const res2 = await host.activate({ attemptId: 'a2', transport: 'lan' })
    expect(res2.activated).toBe(false)
    expect(mode).toBe('TURN')

    await host.closeAll()
  })

  it('enforces reorder buffer frame limit, total byte budget, and gap timeout', async () => {
    vi.useFakeTimers()
    try {
      let timedOutAt: number | undefined
      const buf = new SequencedCiphertextReorderBuffer({
        maxFrames: 3,
        maxBytes: 100,
        gapTimeoutMs: 500,
        onGapTimeout: missing => { timedOutAt = missing },
      })

      buf.push(1, 0, new Uint8Array(40))
      buf.push(2, 0, new Uint8Array(40))
      // Exceeding maxBytes (40 + 40 + 30 > 100) throws immediately
      expect(() => buf.push(3, 0, new Uint8Array(30))).toThrow(/exceeded its limit/)
      // Duplicate buffered counter throws
      expect(() => buf.push(1, 0, new Uint8Array(10))).toThrow(/Duplicate/)

      // Gap timeout fires after 500ms if counter 0 never arrives
      vi.advanceTimersByTime(499)
      expect(timedOutAt).toBeUndefined()
      vi.advanceTimersByTime(2)
      expect(timedOutAt).toBe(0)
      buf.clear()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reassembles out-of-order frames when fast upgraded WebRTC frames overtake trailing Relay frames and drains old WebRTC leg by counter watermark', async () => {
    const hostKeys = generateKeyPair()
    const clientKeys = generateKeyPair()
    const connectionId = 'conn-reorder-1'
    const prologue = createNoisePrologue(connectionId, 'host-1', 'client-1')
    const clientNoise = new NoiseIkSession({
      role: 'initiator',
      localPrivateKey: clientKeys.privateKey,
      localPublicKey: clientKeys.publicKey,
      remotePublicKey: hostKeys.publicKey,
      prologue,
    })
    const hostNoise = new NoiseIkSession({
      role: 'responder',
      localPrivateKey: hostKeys.privateKey,
      localPublicKey: hostKeys.publicKey,
      remotePublicKey: clientKeys.publicKey,
      prologue,
    })
    hostNoise.readHandshake(clientNoise.writeHandshake())
    clientNoise.readHandshake(hostNoise.writeHandshake())

    const relaySentByHost: Uint8Array[] = []
    const hostReceived: RemoteMessage[] = []
    let channelClosed = false
    const serverChannel = new ServerNoiseChannel(
      {
        connectionId,
        membershipId: 'mem-1',
        peer: { deviceId: 'client-1', name: 'Client', platform: 'android', publicKey: clientKeys.publicKey, membershipId: 'mem-1', trustedAt: '2026-01-01T00:00:00Z' },
        preferredTransports: ['lan', 'p2p', 'relay'],
        noise: hostNoise,
        transport: 'relay',
      } as never,
      async cipher => { relaySentByHost.push(cipher) },
      async () => { channelClosed = true },
      'Relay',
    )
    serverChannel.onMessage(msg => hostReceived.push(msg))

    // Client encrypts 3 messages: counter 0 (delayed on Relay), counter 1 & 2 (fast on upgraded P2P)
    const encodeClientMsg = (id: string) => {
      const req = createRpcRequest('harness.transport.describe', {})
      req.id = id
      return clientNoise.encrypt(new TextEncoder().encode(JSON.stringify(req)))
    }
    const c0 = encodeClientMsg('m0')
    const c1 = encodeClientMsg('m1')
    const c2 = encodeClientMsg('m2')

    // Fast P2P frames c2 and c1 arrive BEFORE trailing Relay frame c0!
    serverChannel.receive(2, c2)
    serverChannel.receive(1, c1)
    expect(hostReceived).toHaveLength(0)

    // Trailing Relay frame c0 arrives -> all 3 decrypt strictly in order (m0, m1, m2)!
    serverChannel.receive(0, c0)
    expect(channelClosed).toBe(false)
    expect(hostReceived.map(m => m.id)).toEqual(['m0', 'm1', 'm2'])

    // Two-phase watermark draining of old WebRTC leg on P2P -> LAN switch:
    let oldP2pDisposed = false
    const fakeOldRtc = {} as never
    const c3 = encodeClientMsg('m3') // counter 3 still in flight on old P2P leg
    const c4 = encodeClientMsg('m4') // counter 4 sent on new LAN leg
    await serverChannel.upgradeTransport('LAN', async () => undefined, fakeOldRtc, 'att-lan', () => { oldP2pDisposed = true })
    // Never closed immediately during activate before Client switches outbound!
    expect(oldP2pDisposed).toBe(false)

    // Client confirms drain watermark = 4 over new LAN leg, and c4 arrives on LAN before trailing c3:
    expect(serverChannel.confirmPreviousLegDrain('att-lan', 4)).toBe(false)
    serverChannel.receive(4, c4)
    expect(oldP2pDisposed).toBe(false)

    // Trailing c3 arrives from old P2P leg -> receivingCounter reaches 5 >= 4, old P2P leg disposes immediately!
    serverChannel.receive(3, c3)
    expect(oldP2pDisposed).toBe(true)
    expect(serverChannel.confirmPreviousLegDrain('att-lan', 4)).toBe(true)
    expect(hostReceived.map(m => m.id)).toEqual(['m0', 'm1', 'm2', 'm3', 'm4'])
  })

  it('runs end-to-end ClientLiveTransportUpgrader + TransportUpgradeHost across Relay -> P2P -> LAN, concurrent supersede, abort race, and post-upgrade drop', async () => {
    let currentNetTier: 'LAN' | 'P2P' | 'TURN' = 'P2P'
    const { clientFactory, hostFactory, pairs } = createPairedRtcFactories(() => currentNetTier)

    let hostMode: TransportTier = 'Relay'
    let hostClosed = false
    let clientClosed = false
    let clientOutboundCounter = 0
    let hostOutboundCounter = 0
    let relaySentBytes = 120
    let relayReceivedBytes = 340
    let clientMsgHandler: ((data: Uint8Array) => void) | undefined
    let hostUpgrade!: TransportUpgradeHost

    const channel: UpgradeableSecureChannel = {
      get outboundCounter() { return clientOutboundCounter },
      attachIncomingLeg: () => undefined,
      switchOutboundLeg: async () => clientOutboundCounter,
      detachLeg: async leg => { await leg.close() },
      relayTrafficBytes: () => ({ sent: relaySentBytes, received: relayReceivedBytes }),
    }

    // In-memory RPC bridge between RemoteClientCore and TransportUpgradeHost
    const clientTransport = {
      connect: async () => undefined,
      send: async (bytes: Uint8Array) => {
        clientOutboundCounter += 1
        const msg = JSON.parse(new TextDecoder().decode(bytes)) as RemoteMessage<{ method: string; params: unknown }>
        if (msg.type === 'rpc.request') {
          let result: unknown
          switch (msg.payload.method) {
            case 'remote.transport.upgrade.offer': result = await hostUpgrade.offer(msg.payload.params); break
            case 'remote.transport.upgrade.ice': result = await hostUpgrade.addIce(msg.payload.params); break
            case 'remote.transport.upgrade.activate': result = await hostUpgrade.activate(msg.payload.params); break
            case 'remote.transport.upgrade.drain': result = await hostUpgrade.drain(msg.payload.params); break
            case 'remote.transport.upgrade.abort': result = await hostUpgrade.abort(msg.payload.params); break
          }
          const resp = createRpcResponse(msg.id, result)
          hostOutboundCounter += 1
          clientMsgHandler?.(new TextEncoder().encode(JSON.stringify(resp)))
        }
      },
      onMessage: (cb: (data: Uint8Array) => void) => { clientMsgHandler = cb; return () => { clientMsgHandler = undefined } },
      onClose: () => () => undefined,
      close: async () => { clientClosed = true },
      getStats: () => ({ mode: hostMode, connected: !clientClosed, bytesSent: 0, bytesReceived: 0 }),
    }

    const clientCore = new RemoteClientCore(clientTransport)
    await clientCore.connect()

    hostUpgrade = new TransportUpgradeHost({
      connectionId: 'conn-e2e',
      peerDeviceId: 'client-1',
      currentMode: () => hostMode,
      outboundCounter: () => hostOutboundCounter,
      loadRtcFactory: async () => hostFactory,
      fetchIceServers: async () => [],
      onReceiveSequencedCiphertext: () => undefined,
      adoptRtc: async (rtc, nextMode) => {
        hostMode = nextMode
        rtc.onClose(() => { hostClosed = true })
        return hostOutboundCounter
      },
      confirmPreviousLegDrain: () => true,
      publishEvent: async evt => {
        clientMsgHandler?.(new TextEncoder().encode(JSON.stringify(evt)))
      },
    })

    const telemetries: unknown[] = []
    const upgrader = new ClientLiveTransportUpgrader({
      connectionId: 'conn-e2e',
      rpc: clientCore,
      channel,
      rtcFactory: clientFactory,
      onTelemetry: t => telemetries.push(t),
    })

    // 1. Climb Relay -> P2P via waitForInitialWindow
    const fastReady = await upgrader.waitForInitialWindow(500)
    expect(fastReady).toBe(true)
    expect(upgrader.currentMode).toBe('P2P')
    expect(hostMode).toBe('P2P')

    // 2. Same-tier P2P attempt is skipped cleanly without interrupting active P2P
    const skipped = await upgrader.promote()
    expect(skipped).toBe(false)
    expect(upgrader.currentMode).toBe('P2P')
    expect(hostClosed).toBe(false)

    // 3. Climb P2P -> LAN when moving onto Wi-Fi
    currentNetTier = 'LAN'
    const climbedLan = await upgrader.promote({ preferLan: true })
    expect(climbedLan).toBe(true)
    expect(upgrader.currentMode).toBe('LAN')
    expect(hostMode).toBe('LAN')
    expect(telemetries.length).toBe(3)

    // 4. Post-upgrade DataChannel drop triggers tunnel close (never silently pretends to fall back to Relay)
    pairs[pairs.length - 1]!.closeHostDc()
    expect(hostClosed).toBe(true)

    await upgrader.close()
    await hostUpgrade.closeAll()
    await clientCore.close()
  })

  it('keeps existing Relay channel intact when pre-activation offer/abort/close fails or races', async () => {
    let mode: TransportTier = 'Relay'
    const { hostFactory } = createPairedRtcFactories(() => 'P2P')
    const host = new TransportUpgradeHost({
      connectionId: 'conn-race',
      peerDeviceId: 'peer-1',
      currentMode: () => mode,
      outboundCounter: () => 0,
      loadRtcFactory: async () => hostFactory,
      fetchIceServers: async () => [],
      onReceiveSequencedCiphertext: () => undefined,
      adoptRtc: async (_rtc, next) => { mode = next; return 0 },
      publishEvent: async () => undefined,
    })

    // Duplicate / concurrent offer supersedes the older attempt cleanly
    await host.offer({ attemptId: 'old', sdp: 'v=0\r\noffer1' })
    await host.offer({ attemptId: 'new', sdp: 'v=0\r\noffer2' })
    await expect(host.activate({ attemptId: 'old' })).rejects.toThrow(/no longer active/)

    // Abort before activate rejects subsequent activate while keeping Relay intact
    await host.abort({ attemptId: 'new' })
    await expect(host.activate({ attemptId: 'new' })).rejects.toThrow(/no longer active/)
    expect(mode).toBe('Relay')

    await host.closeAll()
  })

  it('survives Client activate RPC timeout racing Host activate without tearing down the healthy old leg or splitting Noise counters', async () => {
    const runTimeoutRaceScenario = async (activateRelayDelayMs: number, expectUpgraded: boolean) => {
      vi.useFakeTimers()
      try {
        const hostKeys = generateKeyPair()
        const clientKeys = generateKeyPair()
        const connectionId = `conn-activate-race-${activateRelayDelayMs}`
        const prologue = createNoisePrologue(connectionId, 'host-1', 'client-1')
        const clientNoise = new NoiseIkSession({
          role: 'initiator',
          localPrivateKey: clientKeys.privateKey,
          localPublicKey: clientKeys.publicKey,
          remotePublicKey: hostKeys.publicKey,
          prologue,
        })
        const hostNoise = new NoiseIkSession({
          role: 'responder',
          localPrivateKey: hostKeys.privateKey,
          localPublicKey: hostKeys.publicKey,
          remotePublicKey: clientKeys.publicKey,
          prologue,
        })
        hostNoise.readHandshake(clientNoise.writeHandshake())
        clientNoise.readHandshake(hostNoise.writeHandshake())

        const { clientFactory, hostFactory, pairs } = createPairedRtcFactories(() => 'P2P')
        const clientCodecIn = new SecureMessageCodec()
        const clientCodecOut = new SecureMessageCodec()
        const attachedLegs = new Set<SequencedOutboundTransport>()
        const detachedLegs: SequencedOutboundTransport[] = []
        let clientActiveLeg: SequencedOutboundTransport | undefined
        let clientMsgCb: ((data: Uint8Array) => void) | undefined
        let hostDroppedTunnel = false
        let hostActiveRtc: unknown
        let hostMode: TransportTier = 'Relay'

        // Propagate Client PC/DC close to Host DC after one RTT, matching real SCTP close propagation.
        const propagatingClientFactory: RtcPeerConnectionFactory = {
          create(cfg) {
            const pc = clientFactory.create(cfg)
            const pair = pairs[pairs.length - 1]!
            const origClose = pc.close.bind(pc)
            pc.close = () => {
              origClose()
              setTimeout(() => {
                if (pair.hostDc && pair.hostDc.readyState !== 'closed') {
                  pair.hostDc.readyState = 'closed'
                  pair.hostDc.onclose?.()
                }
              }, 80)
            }
            return pc
          },
        }

        const deliverToClient = (counter: number | undefined, ciphertext: Uint8Array) => {
          if (counter !== undefined && counter !== Number(clientNoise.receivingCounter())) {
            throw new Error(`Client Noise counter mismatch: got ${counter}, expected ${clientNoise.receivingCounter()}`)
          }
          const pt = clientCodecIn.decode(clientNoise.decrypt(ciphertext))
          if (pt !== undefined) clientMsgCb?.(pt)
        }

        let hostChannel!: ServerNoiseChannel
        const hostUpgrade = new TransportUpgradeHost({
          connectionId,
          peerDeviceId: 'client-1',
          currentMode: () => hostChannel.mode,
          outboundCounter: () => hostChannel.outboundCounter,
          loadRtcFactory: async () => hostFactory,
          fetchIceServers: async () => [],
          onReceiveSequencedCiphertext: (counter, cipher, src) => hostChannel.receive(counter, cipher, src),
          adoptRtc: async (rtc, nextMode, attemptId) => {
            hostActiveRtc = rtc
            hostMode = nextMode
            rtc.onClose(() => {
              if (hostActiveRtc === rtc) {
                hostDroppedTunnel = true
                void hostChannel.close('CONNECTION_FAILED')
              }
            })
            return hostChannel.upgradeTransport(
              nextMode,
              async (counter, ciphertext) => {
                const framed = wrapUpgradedTransportFrame(counter, ciphertext)
                await rtc.send(framed)
              },
              undefined,
              attemptId,
            )
          },
          confirmPreviousLegDrain: (attemptId, ctr) => hostChannel.confirmPreviousLegDrain(attemptId, ctr),
          publishEvent: async () => undefined,
        })

        hostChannel = new ServerNoiseChannel(
          {
            connectionId,
            membershipId: 'mem-1',
            peer: {
              deviceId: 'client-1',
              name: 'Client',
              platform: 'android',
              publicKey: clientKeys.publicKey,
              membershipId: 'mem-1',
              trustedAt: '2026-01-01T00:00:00Z',
            },
            preferredTransports: ['lan', 'p2p', 'relay'],
            noise: hostNoise,
            transport: 'relay',
          } as never,
          async ciphertext => {
            setTimeout(() => {
              if (!hostDroppedTunnel) deliverToClient(undefined, ciphertext)
            }, 10)
          },
          async () => { hostDroppedTunnel = true },
          'Relay',
        )

        hostChannel.onMessage(msg => {
          if (msg.type !== 'rpc.request') return
          const payload = msg.payload as { method: string; params: unknown }
          void (async () => {
            let result: unknown
            switch (payload.method) {
              case 'remote.transport.upgrade.offer': result = await hostUpgrade.offer(payload.params); break
              case 'remote.transport.upgrade.ice': result = await hostUpgrade.addIce(payload.params); break
              case 'remote.transport.upgrade.activate': result = await hostUpgrade.activate(payload.params); break
              case 'remote.transport.upgrade.drain': result = await hostUpgrade.drain(payload.params); break
              case 'remote.transport.upgrade.abort': result = await hostUpgrade.abort(payload.params); break
              case 'ping.health': result = { ok: true }; break
            }
            await hostChannel.send(createRpcResponse(msg.id, result))
          })()
        })

        const clientChannel: UpgradeableSecureChannel = {
          get outboundCounter() { return Number(clientNoise.sendingCounter()) },
          attachIncomingLeg: leg => {
            attachedLegs.add(leg)
            leg.onSequencedMessage((counter, cipher) => deliverToClient(counter, cipher))
          },
          switchOutboundLeg: async leg => {
            clientActiveLeg = leg
            return Number(clientNoise.sendingCounter())
          },
          detachLeg: async leg => {
            attachedLegs.delete(leg)
            detachedLegs.push(leg)
            await leg.close()
          },
        }

        let nextRelayArrivalAt = 0
        const clientTransport = {
          connect: async () => undefined,
          send: async (bytes: Uint8Array) => {
            for (const pt of clientCodecOut.encode(bytes)) {
              const cipher = clientNoise.encrypt(pt)
              const counter = Number(clientNoise.sendingCounter() - 1n)
              if (clientActiveLeg !== undefined && isSequencedOutboundTransport(clientActiveLeg)) {
                await clientActiveLeg.sendSequenced(counter, cipher)
              } else {
                const text = new TextDecoder().decode(bytes)
                const now = Date.now()
                const baseDelay = text.includes('remote.transport.upgrade.activate')
                  ? activateRelayDelayMs
                  : 10
                nextRelayArrivalAt = Math.max(nextRelayArrivalAt + 15, now + baseDelay)
                const delayMs = Math.max(10, nextRelayArrivalAt - now)
                setTimeout(() => {
                  hostChannel.receive(counter, cipher)
                }, delayMs)
              }
            }
          },
          onMessage: (cb: (data: Uint8Array) => void) => { clientMsgCb = cb; return () => { clientMsgCb = undefined } },
          onClose: () => () => undefined,
          close: async () => undefined,
          getStats: () => ({ mode: hostMode, connected: !hostDroppedTunnel, bytesSent: 0, bytesReceived: 0 }),
        }

        const clientCore = new RemoteClientCore(clientTransport)
        await clientCore.connect()

        const upgrader = new ClientLiveTransportUpgrader({
          connectionId,
          rpc: clientCore,
          channel: clientChannel,
          rtcFactory: propagatingClientFactory,
        })

        const promotePromise = upgrader.promote()
        await vi.advanceTimersByTimeAsync(9_000)
        const upgraded = await promotePromise
        expect(upgraded).toBe(expectUpgraded)
        if (!expectUpgraded) {
          expect(detachedLegs).toHaveLength(1)
        }
        expect(attachedLegs.size).toBe(expectUpgraded ? 1 : 0)

        await vi.advanceTimersByTimeAsync(1_000)

        // Healthy session must survive intact without Noise counter split or Host dropTunnel.
        expect(hostDroppedTunnel).toBe(false)
        expect(hostChannel.mode).toBe(expectUpgraded ? 'P2P' : 'Relay')
        const pingPromise = clientCore.rpc('ping.health', {}, undefined, 2_000)
        await vi.advanceTimersByTimeAsync(100)
        await expect(pingPromise).resolves.toEqual({ ok: true })

        await upgrader.close()
        await hostUpgrade.closeAll()
        await clientCore.close()
      } finally {
        vi.useRealTimers()
      }
    }

    // 1. 6.005s delay: beats 8s Client timeout cleanly after fix; used to race 6s Client timeout and trigger dropTunnel.
    await runTimeoutRaceScenario(6_005, true)
    // 2. 8.005s delay: exceeds even 8s Client timeout so Client aborts & closes RTC before Host receives activate;
    //    Host must stay on Relay without adopting/tearing down the tunnel, and Noise counters must stay aligned.
    await runTimeoutRaceScenario(8_005, false)
  })

  it('does not roll back or close the upgraded leg if onUpgraded throws after switchOutboundLeg commits', async () => {
    const { clientFactory, hostFactory, pairs } = createPairedRtcFactories(() => 'P2P')
    let hostMode: TransportTier = 'Relay'
    let abortCalled = false
    let detachCalled = false
    let clientMsgHandler: ((data: Uint8Array) => void) | undefined
    let hostUpgrade!: TransportUpgradeHost

    const channel: UpgradeableSecureChannel = {
      get outboundCounter() { return 1 },
      attachIncomingLeg: () => undefined,
      switchOutboundLeg: async () => 1,
      detachLeg: async leg => { detachCalled = true; await leg.close() },
    }
    const clientTransport = {
      connect: async () => undefined,
      send: async (bytes: Uint8Array) => {
        const msg = JSON.parse(new TextDecoder().decode(bytes)) as RemoteMessage<{ method: string; params: unknown }>
        if (msg.type !== 'rpc.request') return
        let result: unknown
        switch (msg.payload.method) {
          case 'remote.transport.upgrade.offer': result = await hostUpgrade.offer(msg.payload.params); break
          case 'remote.transport.upgrade.ice': result = await hostUpgrade.addIce(msg.payload.params); break
          case 'remote.transport.upgrade.activate': result = await hostUpgrade.activate(msg.payload.params); break
          case 'remote.transport.upgrade.drain': result = await hostUpgrade.drain(msg.payload.params); break
          case 'remote.transport.upgrade.abort': abortCalled = true; result = await hostUpgrade.abort(msg.payload.params); break
        }
        clientMsgHandler?.(new TextEncoder().encode(JSON.stringify(createRpcResponse(msg.id, result))))
      },
      onMessage: (cb: (data: Uint8Array) => void) => { clientMsgHandler = cb; return () => { clientMsgHandler = undefined } },
      onClose: () => () => undefined,
      close: async () => undefined,
      getStats: () => ({ mode: hostMode, connected: true, bytesSent: 0, bytesReceived: 0 }),
    }
    const clientCore = new RemoteClientCore(clientTransport)
    await clientCore.connect()

    hostUpgrade = new TransportUpgradeHost({
      connectionId: 'conn-post-commit',
      peerDeviceId: 'client-1',
      currentMode: () => hostMode,
      outboundCounter: () => 0,
      loadRtcFactory: async () => hostFactory,
      fetchIceServers: async () => [],
      onReceiveSequencedCiphertext: () => undefined,
      adoptRtc: async (_rtc, next) => { hostMode = next; return 0 },
      publishEvent: async evt => { clientMsgHandler?.(new TextEncoder().encode(JSON.stringify(evt))) },
    })

    const upgrader = new ClientLiveTransportUpgrader({
      connectionId: 'conn-post-commit',
      rpc: clientCore,
      channel,
      rtcFactory: clientFactory,
      onUpgraded: () => { throw new Error('UI callback failure') },
    })

    await expect(upgrader.promote()).resolves.toBe(true)
    expect(upgrader.currentMode).toBe('P2P')
    expect(abortCalled).toBe(false)
    expect(detachCalled).toBe(false)
    expect(pairs[0]?.clientDc?.readyState).toBe('open')

    await upgrader.close()
    await hostUpgrade.closeAll()
    await clientCore.close()
  })

  it('rejects disconnected candidate RTC in activate and drain without calling adoptRtc', async () => {
    let adoptCalls = 0
    const { clientFactory, hostFactory, pairs } = createPairedRtcFactories(() => 'P2P')
    const host = new TransportUpgradeHost({
      connectionId: 'conn-disconnected-guard',
      peerDeviceId: 'peer-1',
      currentMode: () => 'Relay',
      outboundCounter: () => 0,
      loadRtcFactory: async () => hostFactory,
      fetchIceServers: async () => [],
      onReceiveSequencedCiphertext: () => undefined,
      adoptRtc: async () => { adoptCalls += 1; return 0 },
      publishEvent: async () => undefined,
    })

    const pc1 = clientFactory.create({})
    pc1.createDataChannel('dsh')
    const ans1 = await host.offer({ attemptId: 'disc-1', sdp: 'v=0\r\noffer1' })
    await pc1.setRemoteDescription({ type: 'answer', sdp: ans1.sdp })
    // Wait for RtcDataChannelTransport.resolveSelectedTransport() to finish opening, then mark DC closed.
    await new Promise(resolve => setTimeout(resolve, 350))
    pairs[0]!.hostDc!.readyState = 'closed'
    const act1 = await host.activate({ attemptId: 'disc-1' })
    expect(act1.activated).toBe(false)
    expect(adoptCalls).toBe(0)

    // Simulate Host DataChannel disconnecting after activate succeeded, right before drain arrives.
    const pc2 = clientFactory.create({})
    pc2.createDataChannel('dsh')
    const ans2 = await host.offer({ attemptId: 'disc-2', sdp: 'v=0\r\noffer2' })
    await pc2.setRemoteDescription({ type: 'answer', sdp: ans2.sdp })
    await Promise.resolve()
    const act2 = await host.activate({ attemptId: 'disc-2' })
    expect(act2.activated).toBe(true)
    pairs[1]!.hostDc!.readyState = 'closed'
    await expect(host.drain({ attemptId: 'disc-2', previousLegEndCounter: 0 })).rejects.toThrow(/no longer connected|closed/)
    expect(adoptCalls).toBe(0)

    await host.closeAll()
  })

  it('defers Host disposal of old WebRTC leg until Client finishes draining when Host sent extra frames between activate and drain', async () => {
    const hostKeys = generateKeyPair()
    const clientKeys = generateKeyPair()
    const connectionId = 'conn-p2p-lan-inflight'
    const prologue = createNoisePrologue(connectionId, 'host-1', 'client-1')
    const clientNoise = new NoiseIkSession({
      role: 'initiator',
      localPrivateKey: clientKeys.privateKey,
      localPublicKey: clientKeys.publicKey,
      remotePublicKey: hostKeys.publicKey,
      prologue,
    })
    const hostNoise = new NoiseIkSession({
      role: 'responder',
      localPrivateKey: hostKeys.privateKey,
      localPublicKey: hostKeys.publicKey,
      remotePublicKey: clientKeys.publicKey,
      prologue,
    })
    hostNoise.readHandshake(clientNoise.writeHandshake())
    clientNoise.readHandshake(hostNoise.writeHandshake())

    const { clientFactory, hostFactory } = createPairedRtcFactories(() => 'LAN')
    let oldP2pClosed = false
    const oldP2pRtc = { close: vi.fn(async () => { oldP2pClosed = true }) } as never
    let hostChannel!: ServerNoiseChannel
    let awaitPeerCloseSeen: boolean | undefined

    const hostUpgrade = new TransportUpgradeHost({
      connectionId,
      peerDeviceId: 'client-1',
      currentMode: () => hostChannel.mode,
      outboundCounter: () => hostChannel.outboundCounter,
      loadRtcFactory: async () => hostFactory,
      fetchIceServers: async () => [],
      onReceiveSequencedCiphertext: (counter, cipher, src) => hostChannel.receive(counter, cipher, src),
      adoptRtc: async (rtc, nextMode, attemptId, adoptOptions) => {
        awaitPeerCloseSeen = adoptOptions?.awaitPeerCloseBeforeDispose
        return hostChannel.upgradeTransport(
          nextMode,
          async (counter, cipher) => { await rtc.send(wrapUpgradedTransportFrame(counter, cipher)) },
          oldP2pRtc,
          attemptId,
          () => { oldP2pClosed = true },
          adoptOptions?.awaitPeerCloseBeforeDispose,
        )
      },
      confirmPreviousLegDrain: (attemptId, ctr) => hostChannel.confirmPreviousLegDrain(attemptId, ctr),
      publishEvent: async () => undefined,
    })

    const sentOnOldP2p: Uint8Array[] = []
    hostChannel = new ServerNoiseChannel(
      {
        connectionId,
        membershipId: 'mem-1',
        peer: { deviceId: 'client-1', name: 'Client', platform: 'android', publicKey: clientKeys.publicKey, membershipId: 'mem-1', trustedAt: '2026-01-01T00:00:00Z' },
        preferredTransports: ['lan', 'p2p', 'relay'],
        noise: hostNoise,
        transport: 'p2p',
      } as never,
      async cipher => { sentOnOldP2p.push(cipher) },
      async () => undefined,
      'P2P',
    )

    const pc = clientFactory.create({})
    pc.createDataChannel('dsh')
    const ans = await hostUpgrade.offer({ attemptId: 'p2p-lan-1', sdp: 'v=0\r\noffer' })
    await pc.setRemoteDescription({ type: 'answer', sdp: ans.sdp })

    // Simulate activate returning, activateResp sent (ctr 0), plus an extra Host app event sent on old P2P (ctr 1) before drain!
    const act = await hostUpgrade.activate({ attemptId: 'p2p-lan-1' })
    expect(act.activated).toBe(true)
    await hostChannel.send(createRpcResponse('act-id', act))
    await hostChannel.send(createRpcRequest('harness.transport.describe', { step: 'between-activate-and-drain' }))
    expect(sentOnOldP2p).toHaveLength(2)

    // Now Client sends drain on LAN: Host must NOT unilaterally close oldP2pRtc because ctr 1 may still be in flight!
    const drained = await hostUpgrade.drain({ attemptId: 'p2p-lan-1', previousLegEndCounter: 0 })
    expect(drained.previousLegEndCounter).toBe(2)
    expect(awaitPeerCloseSeen).toBe(true)
    expect(oldP2pClosed).toBe(false)

    // Client receives both old P2P frames in order and then releases oldP2pRtc cleanly.
    const c0 = clientNoise.decrypt(sentOnOldP2p[0]!)
    const c1 = clientNoise.decrypt(sentOnOldP2p[1]!)
    expect(decodeMessage(c0).type).toBe('rpc.response')
    expect(decodeMessage(c1).type).toBe('rpc.request')
    hostChannel.releaseDrainingLeg(oldP2pRtc)

    await hostUpgrade.closeAll()
  })

  it('keeps pendingConfirm alive across 8s activate + 5s reorder delay (12s) and reports drained=true', async () => {
    vi.useFakeTimers()
    try {
      let adoptCalls = 0
      const { clientFactory, hostFactory } = createPairedRtcFactories(() => 'LAN')
      const host = new TransportUpgradeHost({
        connectionId: 'conn-confirm-ttl',
        peerDeviceId: 'peer-1',
        currentMode: () => 'Relay',
        outboundCounter: () => 0,
        loadRtcFactory: async () => hostFactory,
        fetchIceServers: async () => [],
        onReceiveSequencedCiphertext: () => undefined,
        adoptRtc: async () => { adoptCalls += 1; return 4 },
        confirmPreviousLegDrain: () => true,
        publishEvent: async () => undefined,
      })

      const pc = clientFactory.create({})
      pc.createDataChannel('dsh')
      const ans = await host.offer({ attemptId: 'ttl-1', sdp: 'v=0\r\noffer' })
      await pc.setRemoteDescription({ type: 'answer', sdp: ans.sdp })
      await vi.advanceTimersByTimeAsync(350)

      const act = await host.activate({ attemptId: 'ttl-1' })
      expect(act.activated).toBe(true)

      // Simulate slow activate delivery + reorder delay totaling 12s (< 15s DEFAULT_CONFIRM_TTL_MS).
      await vi.advanceTimersByTimeAsync(12_000)
      const drained = await host.drain({ attemptId: 'ttl-1', previousLegEndCounter: 2 })
      expect(drained).toEqual({ ok: true, drained: true, previousLegEndCounter: 4 })
      expect(adoptCalls).toBe(1)

      await host.closeAll()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps draining old Relay leg open across the 5s reorder window so slow in-flight Relay frames are not dropped at 3s', async () => {
    vi.useFakeTimers()
    try {
      const hostKeys = generateKeyPair()
      const clientKeys = generateKeyPair()
      const connectionId = 'conn-relay-drain-window'
      const prologue = createNoisePrologue(connectionId, 'host-1', 'client-1')
      const clientNoise = new NoiseIkSession({
        role: 'initiator',
        localPrivateKey: clientKeys.privateKey,
        localPublicKey: clientKeys.publicKey,
        remotePublicKey: hostKeys.publicKey,
        prologue,
      })
      const hostNoise = new NoiseIkSession({
        role: 'responder',
        localPrivateKey: hostKeys.privateKey,
        localPublicKey: hostKeys.publicKey,
        remotePublicKey: clientKeys.publicKey,
        prologue,
      })
      hostNoise.readHandshake(clientNoise.writeHandshake())
      clientNoise.readHandshake(hostNoise.writeHandshake())

      const hostReceived: RemoteMessage[] = []
      let channelClosed = false
      let oldRelayDisposed = false
      const oldRelaySocket = {}
      const serverChannel = new ServerNoiseChannel(
        {
          connectionId,
          membershipId: 'mem-1',
          peer: { deviceId: 'client-1', name: 'Client', platform: 'android', publicKey: clientKeys.publicKey, membershipId: 'mem-1', trustedAt: '2026-01-01T00:00:00Z' },
          preferredTransports: ['lan', 'p2p', 'relay'],
          noise: hostNoise,
          transport: 'relay',
        } as never,
        async () => undefined,
        async () => { channelClosed = true },
        'Relay',
      )
      serverChannel.onMessage(msg => hostReceived.push(msg))

      const encodeClientMsg = (id: string) => {
        const req = createRpcRequest('harness.transport.describe', {})
        req.id = id
        return clientNoise.encrypt(new TextEncoder().encode(JSON.stringify(req)))
      }
      const c0 = encodeClientMsg('slow-relay-0')
      const c1 = encodeClientMsg('fast-webrtc-1')

      await serverChannel.upgradeTransport('LAN', async () => undefined, oldRelaySocket, 'att-1', () => {
        oldRelayDisposed = true
      })

      // Fast WebRTC frame c1 overtakes slow Relay frame c0 at +100ms, arming the 5s reorder window.
      vi.advanceTimersByTime(100)
      serverChannel.receive(1, c1)
      expect(hostReceived).toHaveLength(0)

      // At +4,500ms (past the old 3s drain timer, still within the 5s reorder window),
      // the old Relay leg must STILL be alive so trailing c0 is not dropped.
      vi.advanceTimersByTime(4_400)
      expect(oldRelayDisposed).toBe(false)
      expect(channelClosed).toBe(false)

      serverChannel.receive(0, c0)
      expect(hostReceived.map(m => m.id)).toEqual(['slow-relay-0', 'fast-webrtc-1'])
      expect(channelClosed).toBe(false)

      expect(serverChannel.confirmPreviousLegDrain('att-1', 2)).toBe(true)
      expect(oldRelayDisposed).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})
