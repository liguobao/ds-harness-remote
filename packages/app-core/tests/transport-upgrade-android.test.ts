vi.mock('expo', () => ({ requireOptionalNativeModule: () => undefined }))
import { describe, expect, it, vi } from 'vitest'
import { generateKeyPair, NoiseIkSession, createNoisePrologue } from '@dsh-remote/crypto'
import { ClientLiveTransportUpgrader, RemoteClientCore } from '@dsh-remote/client-core'
import {
  SecureMessageCodec,
  SequencedCiphertextReorderBuffer,
  createRpcResponse,
  decodeMessage,
  encodeMessage,
  unwrapUpgradedTransportFrame,
  wrapUpgradedTransportFrame,
  type RemoteMessage,
} from '@dsh-remote/protocol'
import {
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
    const markDrainingSpy = vi.fn((isUpgradedLegActive?: () => boolean) => {
      capturedUpgradedAlive = isUpgradedLegActive
    })
    const retireSpy = vi.fn((isUpgradedLegActive?: () => boolean) => {
      capturedUpgradedAlive = isUpgradedLegActive
      dataSocketOnClose = null
      dataSocketOpen = false
    })
    inner.markRelayDataSocketDraining = markDrainingSpy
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
    // Relay socket marked draining immediately on switchover, but not retired until both directions drain.
    expect(markDrainingSpy).toHaveBeenCalledOnce()
    expect(retireSpy).not.toHaveBeenCalled()

    const hostCodec = new SecureMessageCodec()
    const c0 = hostNoise.encrypt(hostCodec.encode(new TextEncoder().encode('trailing-relay-0'))[0]!)
    const c1 = hostNoise.encrypt(hostCodec.encode(new TextEncoder().encode('upgraded-lan-1'))[0]!)

    secure.markPreviousLegEndCounter(1, lanLeg)
    onSeq?.(1, c1)
    expect(retireSpy).not.toHaveBeenCalled()

    // Trailing Relay frame arrives -> inbound watermark satisfied, still waits for Host outbound drain confirmation.
    deliverRelay(c0)
    expect(received).toEqual(['trailing-relay-0', 'upgraded-lan-1'])
    expect(retireSpy).not.toHaveBeenCalled()

    // Host confirms outbound drain -> inner.retireRelayDataSocket fires immediately.
    secure.markPreviousLegOutboundDrained(lanLeg)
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

  it('does not pc.close() the old P2P leg before Host receives a concurrent post-activate Client->Host RPC over slow P2P', async () => {
    const { clientKeys, hostKeys, hostNoise, inner } = createPairedHandshake()
    const hostIncoming = new SecureMessageCodec()
    const hostOutgoing = new SecureMessageCodec()
    let tier: 'P2P' | 'LAN' = 'P2P'
    const clientDcs: RtcDataChannel[] = []
    const clientPcClosed = [false, false]
    const pendingP2pDeliveries = new Set<ReturnType<typeof setTimeout>>()
    let hostFailedCode: string | undefined
    let hostReceivedConcurrentRpcBeforeP2pClose: boolean | undefined
    let concurrentRpcPromise: Promise<unknown> | undefined
    let p2pClosedAt: number | undefined
    let hostGotConcurrentAt: number | undefined

    const hostReorder = new SequencedCiphertextReorderBuffer({
      gapTimeoutMs: 250,
      onGapTimeout: () => {
        hostFailedCode = 'SECURE_CHANNEL_FAILED'
      },
    })

    const hostRtcChunkOut = [new RtcChunkCodec(), new RtcChunkCodec()]
    const hostRtcChunkIn = [new RtcChunkCodec(), new RtcChunkCodec()]
    const sendFromHostOnDc = (dcIndex: number, msg: RemoteMessage, delayMs = 0) => {
      const encoded = encodeMessage(msg)
      for (const pt of hostOutgoing.encode(encoded)) {
        const cipher = hostNoise.encrypt(pt)
        const ctr = Number(hostNoise.sendingCounter() - 1n)
        const framed = wrapUpgradedTransportFrame(ctr, cipher)
        for (const rtch of hostRtcChunkOut[dcIndex]!.encode(framed)) {
          const buf = rtch.buffer.slice(rtch.byteOffset, rtch.byteOffset + rtch.byteLength) as ArrayBuffer
          const deliver = () => clientDcs[dcIndex]?.onmessage?.({ data: buf })
          if (delayMs > 0) setTimeout(deliver, delayMs)
          else deliver()
        }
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

    const deliverToHostInOrder = (counter: number, ciphertext: Uint8Array, sourceDcIndex: number) => {
      const expected = Number(hostNoise.receivingCounter())
      if (counter < expected) return
      if (counter > expected) {
        hostReorder.push(counter, expected, ciphertext)
        return
      }
      const processDecrypted = (cipher: Uint8Array) => {
        const pt = hostIncoming.decode(hostNoise.decrypt(cipher))
        hostReorder.onExpectedAdvanced(Number(hostNoise.receivingCounter()))
        if (!pt) return
        const req = decodeMessage(pt) as RemoteMessage<{ method: string; params: Record<string, unknown> }>
        if (req.payload.method === 'remote.transport.upgrade.offer') {
          sendFromHostOnDc(sourceDcIndex, createRpcResponse(req.id, { attemptId: req.payload.params.attemptId, sdp: 'v=0\r\nans2' }))
        } else if (req.payload.method === 'remote.transport.upgrade.activate') {
          // Fast LAN activate response overtakes delayed P2P frames.
          sendFromHostOnDc(1, createRpcResponse(req.id, {
            activated: true,
            mode: 'LAN',
            previousLegEndCounter: Number(hostNoise.sendingCounter()),
          }), 5)
        } else if (req.payload.method === 'remote.transport.upgrade.drain') {
          const received = Number(hostNoise.receivingCounter())
          const watermark = req.payload.params.previousLegEndCounter as number
          const drained = received >= watermark
          sendFromHostOnDc(sourceDcIndex, createRpcResponse(req.id, drained ? { ok: true, drained: true } : { ok: true }))
        } else {
          if ((req.payload.params as { concurrent?: boolean })?.concurrent) {
            hostGotConcurrentAt = Date.now()
            hostReceivedConcurrentRpcBeforeP2pClose = !clientPcClosed[0]
          }
          sendFromHostOnDc(clientDcs[1] ? 1 : sourceDcIndex, createRpcResponse(req.id, { ok: true, echo: req.payload.params }))
        }
      }
      processDecrypted(ciphertext)
      while (true) {
        const buffered = hostReorder.takeNext(Number(hostNoise.receivingCounter()))
        if (!buffered) break
        processDecrypted(buffered)
      }
    }

    let core!: RemoteClientCore
    let hop2OfferDelivered = false
    let hop2ActivateIntercepted = false
    const factory: RtcPeerConnectionFactory = {
      create() {
        const idx = clientDcs.length
        const dc: RtcDataChannel = {
          label: 'dsh', ordered: true, readyState: 'connecting', bufferedAmount: 0, binaryType: 'arraybuffer',
          onopen: null, onmessage: null, onclose: null, onerror: null, onbufferedamountlow: null,
          send: raw => {
            if (dc.readyState !== 'open' || clientPcClosed[idx]) throw new Error('DC already closed')
            const assembled = hostRtcChunkIn[idx]!.decode(new Uint8Array(raw as ArrayBuffer))
            if (!assembled) return
            const { counter, ciphertext } = unwrapUpgradedTransportFrame(assembled)
            if (idx === 0 && tier === 'LAN') {
              if (!hop2OfferDelivered) {
                hop2OfferDelivered = true
                deliverToHostInOrder(counter, ciphertext, 0)
                return
              }
              // On old P2P leg during P2P->LAN switchover:
              // `activate` reaches Host fast (5ms), then Client fires a concurrent RPC on P2P
              // whose SCTP delivery is delayed (60ms) so fast LAN `activate` reply arrives first.
              if (!hop2ActivateIntercepted) {
                hop2ActivateIntercepted = true
                const t = setTimeout(() => {
                  pendingP2pDeliveries.delete(t)
                  if (!clientPcClosed[0]) deliverToHostInOrder(counter, ciphertext, 0)
                }, 5)
                pendingP2pDeliveries.add(t)
                queueMicrotask(() => {
                  concurrentRpcPromise = core.rpc('harness.transport.describe', { concurrent: true })
                })
                return
              }
              const t = setTimeout(() => {
                pendingP2pDeliveries.delete(t)
                if (!clientPcClosed[0]) deliverToHostInOrder(counter, ciphertext, 0)
              }, 60)
              pendingP2pDeliveries.add(t)
              return
            }
            deliverToHostInOrder(counter, ciphertext, idx)
          },
          close: () => {
            if (dc.readyState !== 'closed') {
              dc.readyState = 'closed'
              dc.onclose?.()
            }
          },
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
          close: () => {
            clientPcClosed[idx] = true
            if (idx === 0) {
              p2pClosedAt = Date.now()
              // pc.close() aborts SCTP: any undelivered in-flight P2P frames are dropped!
              for (const t of pendingP2pDeliveries) clearTimeout(t)
              pendingP2pDeliveries.clear()
            }
            dc.close()
          },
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
    core = new RemoteClientCore(secure)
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
    const upgraded = await upgrader.promote({ preferLan: true })
    await new Promise(resolve => setTimeout(resolve, 320))

    expect(upgraded).toBe(true)
    expect(hostFailedCode).toBeUndefined()
    expect(closed).toBe(false)
    expect(hostReceivedConcurrentRpcBeforeP2pClose).toBe(true)
    expect(p2pClosedAt).toBeDefined()
    expect(hostGotConcurrentAt).toBeDefined()
    expect(p2pClosedAt!).toBeGreaterThanOrEqual(hostGotConcurrentAt!)
    await expect(concurrentRpcPromise).resolves.toEqual({ ok: true, echo: { concurrent: true } })
    expect(clientPcClosed[0]).toBe(true)
    expect(secure.getStats().mode).toBe('LAN')

    hostReorder.clear()
    await upgrader.close()
    await core.close()
  })

  it('keeps old P2P leg alive across fallback drain window for older Hosts that return { ok: true } without drained flag', async () => {
    try {
      const { clientKeys, hostKeys, hostNoise, inner } = createPairedHandshake()
    const hostIncoming = new SecureMessageCodec()
    const hostOutgoing = new SecureMessageCodec()
    let tier: 'P2P' | 'LAN' = 'P2P'
    const clientDcs: RtcDataChannel[] = []
    const clientPcClosed = [false, false]
    const pendingP2pDeliveries = new Set<ReturnType<typeof setTimeout>>()
    let hostReceivedConcurrentRpcBeforeP2pClose: boolean | undefined
    let concurrentRpcPromise: Promise<unknown> | undefined

    const hostReorder = new SequencedCiphertextReorderBuffer({
      gapTimeoutMs: 500,
      onGapTimeout: () => undefined,
    })

    const hostRtcChunkOut = [new RtcChunkCodec(), new RtcChunkCodec()]
    const hostRtcChunkIn = [new RtcChunkCodec(), new RtcChunkCodec()]
    const sendFromHostOnDc = (dcIndex: number, msg: RemoteMessage, delayMs = 0) => {
      const encoded = encodeMessage(msg)
      for (const pt of hostOutgoing.encode(encoded)) {
        const cipher = hostNoise.encrypt(pt)
        const ctr = Number(hostNoise.sendingCounter() - 1n)
        const framed = wrapUpgradedTransportFrame(ctr, cipher)
        for (const rtch of hostRtcChunkOut[dcIndex]!.encode(framed)) {
          const buf = rtch.buffer.slice(rtch.byteOffset, rtch.byteOffset + rtch.byteLength) as ArrayBuffer
          const deliver = () => clientDcs[dcIndex]?.onmessage?.({ data: buf })
          if (delayMs > 0) setTimeout(deliver, delayMs)
          else deliver()
        }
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

    const deliverToHostInOrder = (counter: number, ciphertext: Uint8Array, sourceDcIndex: number) => {
      const expected = Number(hostNoise.receivingCounter())
      if (counter < expected) return
      if (counter > expected) {
        hostReorder.push(counter, expected, ciphertext)
        return
      }
      const processDecrypted = (cipher: Uint8Array) => {
        const pt = hostIncoming.decode(hostNoise.decrypt(cipher))
        hostReorder.onExpectedAdvanced(Number(hostNoise.receivingCounter()))
        if (!pt) return
        const req = decodeMessage(pt) as RemoteMessage<{ method: string; params: Record<string, unknown> }>
        if (req.payload.method === 'remote.transport.upgrade.offer') {
          sendFromHostOnDc(sourceDcIndex, createRpcResponse(req.id, { attemptId: req.payload.params.attemptId, sdp: 'v=0\r\nans2' }))
        } else if (req.payload.method === 'remote.transport.upgrade.activate') {
          sendFromHostOnDc(1, createRpcResponse(req.id, {
            activated: true,
            mode: 'LAN',
            previousLegEndCounter: Number(hostNoise.sendingCounter()),
          }), 5)
        } else if (req.payload.method === 'remote.transport.upgrade.drain') {
          // Legacy Host omits `drained: true`.
          sendFromHostOnDc(sourceDcIndex, createRpcResponse(req.id, { ok: true }))
        } else {
          if ((req.payload.params as { legacyHost?: boolean })?.legacyHost) {
            hostReceivedConcurrentRpcBeforeP2pClose = !clientPcClosed[0]
          }
          sendFromHostOnDc(clientDcs[1] ? 1 : sourceDcIndex, createRpcResponse(req.id, { ok: true, echo: req.payload.params }))
        }
      }
      processDecrypted(ciphertext)
      while (true) {
        const buffered = hostReorder.takeNext(Number(hostNoise.receivingCounter()))
        if (!buffered) break
        processDecrypted(buffered)
      }
    }

    let core!: RemoteClientCore
    let hop2OfferDelivered = false
    let hop2ActivateIntercepted = false
    const factory: RtcPeerConnectionFactory = {
      create() {
        const idx = clientDcs.length
        const dc: RtcDataChannel = {
          label: 'dsh', ordered: true, readyState: 'connecting', bufferedAmount: 0, binaryType: 'arraybuffer',
          onopen: null, onmessage: null, onclose: null, onerror: null, onbufferedamountlow: null,
          send: raw => {
            if (dc.readyState !== 'open' || clientPcClosed[idx]) throw new Error('DC already closed')
            const assembled = hostRtcChunkIn[idx]!.decode(new Uint8Array(raw as ArrayBuffer))
            if (!assembled) return
            const { counter, ciphertext } = unwrapUpgradedTransportFrame(assembled)
            if (idx === 0 && tier === 'LAN') {
              if (!hop2OfferDelivered) {
                hop2OfferDelivered = true
                deliverToHostInOrder(counter, ciphertext, 0)
                return
              }
              if (!hop2ActivateIntercepted) {
                hop2ActivateIntercepted = true
                const t = setTimeout(() => {
                  pendingP2pDeliveries.delete(t)
                  if (!clientPcClosed[0]) deliverToHostInOrder(counter, ciphertext, 0)
                }, 5)
                pendingP2pDeliveries.add(t)
                queueMicrotask(() => {
                  concurrentRpcPromise = core.rpc('harness.transport.describe', { legacyHost: true })
                })
                return
              }
              const t = setTimeout(() => {
                pendingP2pDeliveries.delete(t)
                if (!clientPcClosed[0]) deliverToHostInOrder(counter, ciphertext, 0)
              }, 60)
              pendingP2pDeliveries.add(t)
              return
            }
            deliverToHostInOrder(counter, ciphertext, idx)
          },
          close: () => {
            if (dc.readyState !== 'closed') {
              dc.readyState = 'closed'
              dc.onclose?.()
            }
          },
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
          close: () => {
            clientPcClosed[idx] = true
            if (idx === 0) {
              for (const t of pendingP2pDeliveries) clearTimeout(t)
              pendingP2pDeliveries.clear()
            }
            dc.close()
          },
        }
        return pc
      },
    }

    const secure = new SecureTransport(
      inner,
      { deviceId: 'client-1', name: 'Phone', platform: 'android', publicKey: clientKeys.publicKey, privateKey: clientKeys.privateKey },
      { deviceId: 'host-1', name: 'Mac', platform: 'darwin', identityKey: hostKeys.publicKey, membershipId: 'm1', online: true, trusted: true },
    )
    core = new RemoteClientCore(secure)
    await core.connect()

    const upgrader = new ClientLiveTransportUpgrader({
      connectionId: 'conn-android-upg',
      rpc: core,
      channel: secure,
      rtcFactory: factory,
    })

    expect(await upgrader.promote()).toBe(true)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    tier = 'LAN'
    const p2 = upgrader.promote({ preferLan: true })
    await vi.advanceTimersByTimeAsync(300)
    expect(await p2).toBe(true)

    // Still open immediately after activate and across the 5s reorder window (no 0ms or 3s kill when Host omits `drained: true`).
    expect(clientPcClosed[0]).toBe(false)
    await expect(concurrentRpcPromise).resolves.toEqual({ ok: true, echo: { legacyHost: true } })
    expect(hostReceivedConcurrentRpcBeforeP2pClose).toBe(true)

    await vi.advanceTimersByTimeAsync(5_500)
    expect(clientPcClosed[0]).toBe(false)

    // Fallback drain timer (12s) eventually disposes the old leg cleanly without hanging.
    await vi.advanceTimersByTimeAsync(7_000)
    expect(clientPcClosed[0]).toBe(true)

    hostReorder.clear()
    await upgrader.close()
    await core.close()
    } finally {
      vi.useRealTimers()
    }
  })
})
