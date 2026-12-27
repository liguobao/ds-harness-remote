import { asPeer } from '../src/connect-p2p.js'
import { runScenarios } from '../scripts/test-scenarios.mjs'
import { describe, expect, it, vi } from 'vitest'
import type {
  RtcDataChannel,
  RtcIceCandidateInit,
  RtcPeerConnection,
  RtcPeerConnectionFactory,
  RtcStats,
  RtcStatsEntry,
} from '../src/rtc-adapter.js'
import { browserRtcFactory, stunOnlyIceServers } from '../src/rtc-adapter.js'
import { RtcChunkCodec } from '../src/rtc-chunking.js'
import {
  detectSelectedPath,
  detectSelectedTransport,
  inspectCandidatePairs,
  inspectSelectedPath,
  RtcConnectError,
  RtcDataChannelTransport,
  type RtcDiagnosticEvent,
} from '../src/rtc-data-channel.js'

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0))

function asStats(entries: RtcStatsEntry[]): RtcStats {
  return entries.map((entry, index) => [String(index), entry] as const)
}

class FakeChannel implements RtcDataChannel {
  readonly label = 'data'
  readonly ordered = true
  readyState: RtcDataChannel['readyState'] = 'connecting'
  bufferedAmount = 0
  bufferedAmountLowThreshold = 0
  binaryType = ''
  onopen: (() => void) | null = null
  onmessage: ((event: { data: ArrayBuffer | string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  onbufferedamountlow: (() => void) | null = null
  sent: (ArrayBuffer | string)[] = []
  trackBuffered = false

  send(data: ArrayBuffer | string): void {
    this.sent.push(data)
    if (this.trackBuffered) {
      this.bufferedAmount += typeof data === 'string' ? new TextEncoder().encode(data).byteLength : data.byteLength
    }
  }
  drain(bytes: number, emitLow = true): void {
    const previous = this.bufferedAmount
    this.bufferedAmount = Math.max(0, this.bufferedAmount - bytes)
    if (emitLow && previous > this.bufferedAmountLowThreshold && this.bufferedAmount <= this.bufferedAmountLowThreshold) {
      this.onbufferedamountlow?.()
    }
  }
  close(): void { this.readyState = 'closed'; this.onclose?.() }
  open(): void { this.readyState = 'open'; this.onopen?.() }
  receive(data: ArrayBuffer | string): void { this.onmessage?.({ data }) }
}

class FakePeerConnection implements RtcPeerConnection {
  connectionState = 'new'
  iceConnectionState = 'new'
  iceGatheringState = 'new'
  signalingState = 'stable'
  onconnectionstatechange: (() => void) | null = null
  oniceconnectionstatechange: (() => void) | null = null
  onicegatheringstatechange: (() => void) | null = null
  onicecandidate: ((event: { candidate: RtcIceCandidateInit | null }) => void) | null = null
  ondatachannel: ((event: { channel: RtcDataChannel }) => void) | null = null
  localDescription: { type: 'offer' | 'answer'; sdp?: string } | undefined
  remoteDescription: { type: 'offer' | 'answer'; sdp?: string } | undefined
  channels: FakeChannel[] = []
  candidates: RtcIceCandidateInit[] = []
  stats: RtcStatsEntry[] = []

  createDataChannel(): RtcDataChannel {
    const channel = new FakeChannel()
    this.channels.push(channel)
    return channel
  }
  async createOffer(): Promise<{ type: 'offer'; sdp?: string }> { return { type: 'offer', sdp: 'v=0 offer' } }
  async createAnswer(): Promise<{ type: 'answer'; sdp?: string }> { return { type: 'answer', sdp: 'v=0 answer' } }
  async setLocalDescription(description: { type: 'offer' | 'answer'; sdp?: string }): Promise<void> { this.localDescription = description }
  async setRemoteDescription(description: { type: 'offer' | 'answer'; sdp?: string }): Promise<void> { this.remoteDescription = description }
  async addIceCandidate(candidate: RtcIceCandidateInit): Promise<void> { this.candidates.push(candidate) }
  async getStats(): Promise<Iterable<readonly [string, RtcStatsEntry]>> {
    return this.stats.map((entry, index) => [String(index), entry] as const)
  }
  close(): void { this.connectionState = 'closed' }
  emitIceCandidate(candidate: RtcIceCandidateInit | null): void { this.onicecandidate?.({ candidate }) }
  emitDataChannel(channel: RtcDataChannel): void { this.ondatachannel?.({ channel }) }
}

function factoryFor(pc: FakePeerConnection): RtcPeerConnectionFactory {
  return { create: () => pc }
}

function p2pStats(): RtcStatsEntry[] {
  return [
    { type: 'local-candidate', candidateType: 'host', id: 'lc' },
    { type: 'remote-candidate', candidateType: 'srflx', id: 'rc' },
    { type: 'candidate-pair', selected: true, nominated: true, localCandidateId: 'lc', remoteCandidateId: 'rc' },
  ]
}

function lanStats(): RtcStatsEntry[] {
  return [
    { type: 'local-candidate', candidateType: 'host', address: '192.168.1.20', port: 51_001, protocol: 'udp', id: 'lc' },
    { type: 'remote-candidate', candidateType: 'host', address: '192.168.1.30', port: 51_002, protocol: 'udp', id: 'rc' },
    {
      type: 'candidate-pair', id: 'cp', state: 'succeeded', localCandidateId: 'lc', remoteCandidateId: 'rc',
      currentRoundTripTime: 0.0124, availableOutgoingBitrate: 8_500_000, bytesSent: 2_048, bytesReceived: 4_096,
    },
    { type: 'transport', selectedCandidatePairId: 'cp' },
  ]
}

function privatePeerReflexiveLanStats(): RtcStatsEntry[] {
  return [
    { type: 'local-candidate', candidateType: 'host', address: '192.168.31.225', id: 'lc' },
    { type: 'remote-candidate', candidateType: 'prflx', address: '192.168.31.9', id: 'rc' },
    { type: 'candidate-pair', selected: true, nominated: true, localCandidateId: 'lc', remoteCandidateId: 'rc' },
  ]
}

function publicPeerReflexiveP2pStats(): RtcStatsEntry[] {
  return [
    { type: 'local-candidate', candidateType: 'host', address: '192.168.31.225', id: 'lc' },
    { type: 'remote-candidate', candidateType: 'prflx', address: '203.0.113.9', id: 'rc' },
    { type: 'candidate-pair', selected: true, nominated: true, localCandidateId: 'lc', remoteCandidateId: 'rc' },
  ]
}

function hiddenPeerReflexiveLanStats(): RtcStatsEntry[] {
  return [
    { type: 'local-candidate', candidateType: 'host', address: '192.168.31.225', id: 'lc' },
    { type: 'remote-candidate', candidateType: 'prflx', id: 'rc' },
    { type: 'candidate-pair', selected: true, nominated: true, localCandidateId: 'lc', remoteCandidateId: 'rc' },
  ]
}

function tailscaleP2pStats(localType: 'host' | 'prflx' = 'prflx', remoteAddress = 'fd7a:115c:a1e0::c'): RtcStatsEntry[] {
  return [
    { type: 'local-candidate', candidateType: localType, id: 'lc' },
    { type: 'remote-candidate', candidateType: 'host', address: remoteAddress, id: 'rc' },
    { type: 'candidate-pair', selected: true, nominated: true, localCandidateId: 'lc', remoteCandidateId: 'rc' },
  ]
}

function turnStats(): RtcStatsEntry[] {
  return [
    { type: 'local-candidate', candidateType: 'relay', id: 'lc' },
    { type: 'remote-candidate', candidateType: 'host', id: 'rc' },
    { type: 'candidate-pair', selected: true, localCandidateId: 'lc', remoteCandidateId: 'rc' },
  ]
}

describe('detectSelectedTransport', () => {
  it('prefers an explicitly selected pair and ignores pending nominations', () => {
    const entries: RtcStatsEntry[] = [
      { id: 'local', type: 'local-candidate', candidateType: 'host', address: '192.168.1.2' },
      { id: 'public', type: 'remote-candidate', candidateType: 'host', address: '203.0.113.2' },
      { id: 'lan', type: 'remote-candidate', candidateType: 'host', address: '192.168.1.3' },
      { type: 'candidate-pair', nominated: true, state: 'waiting', localCandidateId: 'local', remoteCandidateId: 'public' },
      { type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'local', remoteCandidateId: 'public' },
      { type: 'candidate-pair', selected: true, localCandidateId: 'local', remoteCandidateId: 'lan' },
    ]
    expect(detectSelectedTransport(asStats(entries))).toBe('lan')
    expect(detectSelectedTransport(asStats(entries.slice(0, -2)))).toBeUndefined()
    expect(detectSelectedTransport(asStats(entries.slice(0, -1)))).toBe('p2p')
  })

  it('reports nominated IPv6 endpoints for browser-side selection matching', async () => {
    const local = '2001:db8:1::1'
    const remote = '2001:db8:1::2'
    const port = 51001
    await runScenarios([
      { name: 'successful peer-reflexive nomination', state: 'succeeded', type: 'prflx', expected: [[local, port, remote]] },
      { name: 'pending nomination', state: 'waiting', type: 'host', expected: [] },
      { name: 'ambiguous endpoint with TURN peer', state: 'succeeded', type: 'relay', expected: [[local, port, undefined]] },
    ].map(({ name, state, type, expected }) => ({
      name,
      run: () => {
        const observed: unknown[][] = []
        const stats: RtcStats = [
          ['local', { id: 'local', type: 'local-candidate', candidateType: 'host', address: local, port }],
          ['remote', { id: 'remote', type: 'remote-candidate', candidateType: type, address: remote }],
          ['pair', { type: 'candidate-pair', localCandidateId: 'local', remoteCandidateId: 'remote', nominated: true, state }],
        ]
        inspectSelectedPath(stats, (...addresses) => observed.push(addresses))
        expect(observed).toEqual(expected)
      },
    })))
  })

  it('classifies selected candidate pairs as LAN, P2P or TURN', async () => {
    await runScenarios([
      {
        name: 'classifies a selected private host-to-host pair as LAN on the wire',
        run: () => {
          expect(detectSelectedPath(asStats(lanStats()))).toEqual({ transport: 'lan', mode: 'LAN' })
          expect(detectSelectedTransport(asStats(lanStats()))).toBe('lan')
          expect(inspectSelectedPath(asStats(lanStats()))).toMatchObject({
            localCandidateType: 'host',
            remoteCandidateType: 'host',
            localAddress: '192.168.1.20:51001',
            remoteAddress: '192.168.1.30:51002',
            protocol: 'udp',
            currentRoundTripTimeMs: 12,
            availableOutgoingBitrate: 8_500_000,
            bytesSent: 2_048,
            bytesReceived: 4_096,
          })
          expect(inspectCandidatePairs(asStats(lanStats()))).toMatchObject({
            total: 1,
            byState: { succeeded: 1 },
            byLocalType: { host: 1 },
            byRemoteType: { host: 1 },
            byLocalScope: { private: 1 },
            byRemoteScope: { private: 1 },
          })
        },
      },
      {
        name: 'classifies a private host-to-peer-reflexive pair as LAN',
        run: () => {
          expect(detectSelectedPath(asStats(privatePeerReflexiveLanStats()))).toEqual({
            transport: 'lan',
            mode: 'LAN',
          })
          expect(inspectSelectedPath(asStats(privatePeerReflexiveLanStats()))).toMatchObject({
            localCandidateType: 'host',
            remoteCandidateType: 'prflx',
            localAddressScope: 'private',
            remoteAddressScope: 'private',
          })
        },
      },
      {
        name: 'keeps a public peer-reflexive pair classified as P2P',
        run: () => {
          expect(detectSelectedPath(asStats(publicPeerReflexiveP2pStats()))).toEqual({
            transport: 'p2p',
            mode: 'P2P',
          })
        },
      },
      {
        name: 'classifies an address-hidden peer-reflexive candidate beside a private host as LAN',
        run: () => {
          expect(detectSelectedPath(asStats(hiddenPeerReflexiveLanStats()))).toEqual({
            transport: 'lan',
            mode: 'LAN',
          })
        },
      },
      {
        name: 'classifies a loopback host beside an address-hidden prflx candidate as LAN',
        run: () => {
          expect(
            detectSelectedPath(
              asStats([
                { type: 'local-candidate', candidateType: 'prflx', id: 'lc' },
                { type: 'remote-candidate', candidateType: 'host', address: '127.0.0.1', id: 'rc' },
                {
                  type: 'candidate-pair',
                  selected: true,
                  nominated: true,
                  localCandidateId: 'lc',
                  remoteCandidateId: 'rc',
                },
              ]),
            ),
          ).toEqual({ transport: 'lan', mode: 'LAN' })
        },
      },
      {
        name: 'classifies a Tailscale IPv6 overlay pair as P2P',
        run: () => {
          expect(detectSelectedPath(asStats(tailscaleP2pStats()))).toEqual({ transport: 'p2p', mode: 'P2P' })
          expect(inspectSelectedPath(asStats(tailscaleP2pStats()))).toMatchObject({
            localCandidateType: 'prflx',
            remoteCandidateType: 'host',
            remoteAddressScope: 'cgnat',
          })
        },
      },
      {
        name: 'does not treat host-to-host Tailscale overlay candidates as LAN',
        run: () => {
          for (const address of ['100.64.0.8', 'fd7a:115c:a1e0::c']) {
            expect(detectSelectedPath(asStats(tailscaleP2pStats('host', address))), address)
              .toEqual({ transport: 'p2p', mode: 'P2P' })
          }
        },
      },
      {
        name: 'detects p2p from a selected host/srflx candidate pair',
        run: () => {
          expect(detectSelectedTransport(asStats(p2pStats()))).toBe('p2p')
        },
      },
      {
        name: 'detects turn when any selected candidate is a relay candidate',
        run: () => {
          expect(detectSelectedTransport(asStats(turnStats()))).toBe('turn')
        },
      },
      {
        name: 'returns undefined when no selected pair exists',
        run: () => {
          expect(
            detectSelectedTransport(asStats([{ type: 'local-candidate', candidateType: 'host', id: 'lc' }])),
          ).toBeUndefined()
        },
      },
    ])
  }, 50000)

})

describe('stunOnlyIceServers', () => {
  it('keeps direct STUN URLs and strips TURN URLs and credentials', () => {
    expect(stunOnlyIceServers([
      {
        urls: [
          'stun:turn.example.com:3478',
          'turn:turn.example.com:3478?transport=udp',
          'turns:turn.example.com:5349?transport=tcp',
        ],
        username: 'turn-user',
        credential: 'turn-secret',
      },
      { urls: 'stuns:stun.example.com:5349' },
      { urls: 'turn:relay.example.com:3478?transport=tcp', username: 'relay', credential: 'secret' },
    ])).toEqual([
      { urls: ['stun:turn.example.com:3478'] },
      { urls: 'stuns:stun.example.com:5349' },
    ])
  })
})

describe('RtcDataChannelTransport initiator', () => {
  it('avoids inferring LAN for a hidden peer that offered an overlay path', async () => {
    await runScenarios([
      { name: 'trickled CGNAT host', stats: hiddenPeerReflexiveLanStats(), address: '100.64.1.2', mode: 'P2P' },
      { name: 'visible private pair wins', stats: privatePeerReflexiveLanStats(), address: '100.64.1.2', mode: 'LAN' },
      { name: 'mDNS peer', stats: hiddenPeerReflexiveLanStats(), address: 'peer.local', mode: 'LAN' },
      {
        name: 'overlay in native stats only',
        stats: [...hiddenPeerReflexiveLanStats(),
          { type: 'remote-candidate', candidateType: 'host', address: 'fd7a:115c:a1e0::1', id: 'overlay' }],
        mode: 'P2P',
      },
    ].map(({ name, stats, address, mode }) => ({
      name,
      run: async () => {
        const pc = new FakePeerConnection()
        pc.stats = stats
        const transport = new RtcDataChannelTransport({ role: 'initiator', factory: factoryFor(pc), onSignal: () => undefined })
        const connecting = transport.connect()
        await flush()
        if (address) transport.handleSignal({ type: 'ice', candidate: { candidate: `candidate:1 1 udp 1 ${address} 5000 typ host` } })
        transport.handleSignal({ type: 'answer', sdp: 'v=0 answer' })
        await flush()
        pc.channels[0]!.open()
        await connecting
        expect(transport.selectedPathMode()).toBe(mode)
        await expect(transport.connectionDetails()).resolves.toMatchObject({ mode })
        await transport.close()
      },
    })))
  })

  it('reports LAN for a private host-to-host data path', async () => {
    const pc = new FakePeerConnection()
    pc.stats = lanStats()
    const transport = new RtcDataChannelTransport({
      role: 'initiator',
      factory: factoryFor(pc),
      onSignal: () => undefined,
    })
    const connecting = transport.connect()
    await flush()
    transport.handleSignal({ type: 'answer', sdp: 'v=0 answer' })
    await flush()
    pc.channels[0]!.open()
    await connecting
    expect(transport.selectedTransport()).toBe('lan')
    expect(transport.selectedPathMode()).toBe('LAN')
    expect(transport.getStats().mode).toBe('LAN')
    await expect(transport.connectionDetails()).resolves.toMatchObject({
      mode: 'LAN',
      connectionState: 'new',
      iceConnectionState: 'new',
      dataChannelState: 'open',
      localAddress: '192.168.1.20:51001',
      remoteAddress: '192.168.1.30:51002',
      currentRoundTripTimeMs: 12,
    })
    await transport.close()
  })

  it('waits for native stats to expose the selected LAN candidate pair', async () => {
    const pc = new FakePeerConnection()
    const getStats = vi.spyOn(pc, 'getStats')
      .mockResolvedValueOnce(asStats([]))
      .mockResolvedValue(asStats(lanStats()))
    const transport = new RtcDataChannelTransport({
      role: 'initiator',
      factory: factoryFor(pc),
      onSignal: () => undefined,
    })
    const connecting = transport.connect()
    await flush()
    transport.handleSignal({ type: 'answer', sdp: 'v=0 answer' })
    await flush()
    pc.channels[0]!.open()
    await connecting

    expect(getStats).toHaveBeenCalledTimes(2)
    expect(transport.selectedPathMode()).toBe('LAN')
    expect(transport.getStats()).toMatchObject({ mode: 'LAN', connected: true })
    await transport.close()
  })

  it('skips getStats retries for confirmed P2P pairs while retrying provisional or incomplete P2P snapshots', async () => {
    const nominatedOnlyP2pStats = (): RtcStatsEntry[] => [
      { type: 'local-candidate', candidateType: 'host', address: '192.168.1.20', id: 'lc' },
      { type: 'remote-candidate', candidateType: 'srflx', address: '203.0.113.8', id: 'rc' },
      { type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'lc', remoteCandidateId: 'rc' },
    ]
    const incompleteP2pStats = (): RtcStatsEntry[] => [
      { type: 'local-candidate', candidateType: 'host', address: '192.168.1.20', id: 'lc' },
      { type: 'candidate-pair', selected: true, nominated: true, localCandidateId: 'lc', remoteCandidateId: 'rc' },
    ]

    await runScenarios([
      {
        name: 'resolves confirmed P2P pair with one getStats() call and no retry sleeps',
        run: async () => {
          vi.useFakeTimers()
          try {
            const pc = new FakePeerConnection()
            const getStats = vi.spyOn(pc, 'getStats').mockResolvedValue(asStats(p2pStats()))
            const transport = new RtcDataChannelTransport({
              role: 'initiator',
              factory: factoryFor(pc),
              onSignal: () => undefined,
            })
            let resolved = false
            const connecting = transport.connect().then(() => { resolved = true })
            await vi.advanceTimersByTimeAsync(0)
            transport.handleSignal({ type: 'answer', sdp: 'v=0 answer' })
            await vi.advanceTimersByTimeAsync(0)
            pc.channels[0]!.open()
            await vi.advanceTimersByTimeAsync(0)
            expect(resolved).toBe(true)
            await connecting

            expect(getStats).toHaveBeenCalledTimes(1)
            expect(transport.selectedTransport()).toBe('p2p')
            expect(transport.selectedPathMode()).toBe('P2P')
            expect(transport.getStats()).toMatchObject({ mode: 'P2P', connected: true })
            await transport.close()
          } finally {
            vi.useRealTimers()
          }
        },
      },
      {
        name: 'retries a nominated-only P2P pair and upgrades to LAN on the next getStats() call',
        run: async () => {
          vi.useFakeTimers()
          try {
            const pc = new FakePeerConnection()
            const getStats = vi.spyOn(pc, 'getStats')
              .mockResolvedValueOnce(asStats(nominatedOnlyP2pStats()))
              .mockResolvedValue(asStats(lanStats()))
            const transport = new RtcDataChannelTransport({
              role: 'initiator',
              factory: factoryFor(pc),
              onSignal: () => undefined,
            })
            const connecting = transport.connect()
            await vi.advanceTimersByTimeAsync(0)
            transport.handleSignal({ type: 'answer', sdp: 'v=0 answer' })
            await vi.advanceTimersByTimeAsync(0)
            pc.channels[0]!.open()
            await vi.advanceTimersByTimeAsync(50)
            await connecting

            expect(getStats).toHaveBeenCalledTimes(2)
            expect(transport.selectedTransport()).toBe('lan')
            expect(transport.selectedPathMode()).toBe('LAN')
            expect(transport.getStats()).toMatchObject({ mode: 'LAN', connected: true })
            await transport.close()
          } finally {
            vi.useRealTimers()
          }
        },
      },
      {
        name: 'retries an explicitly selected P2P pair missing remoteCandidateType until LAN candidates populate',
        run: async () => {
          vi.useFakeTimers()
          try {
            const pc = new FakePeerConnection()
            const getStats = vi.spyOn(pc, 'getStats')
              .mockResolvedValueOnce(asStats(incompleteP2pStats()))
              .mockResolvedValue(asStats(lanStats()))
            const transport = new RtcDataChannelTransport({
              role: 'initiator',
              factory: factoryFor(pc),
              onSignal: () => undefined,
            })
            const connecting = transport.connect()
            await vi.advanceTimersByTimeAsync(0)
            transport.handleSignal({ type: 'answer', sdp: 'v=0 answer' })
            await vi.advanceTimersByTimeAsync(0)
            pc.channels[0]!.open()
            await vi.advanceTimersByTimeAsync(50)
            await connecting

            expect(getStats).toHaveBeenCalledTimes(2)
            expect(transport.selectedTransport()).toBe('lan')
            expect(transport.selectedPathMode()).toBe('LAN')
            expect(transport.getStats()).toMatchObject({ mode: 'LAN', connected: true })
            await transport.close()
          } finally {
            vi.useRealTimers()
          }
        },
      },
    ])
  })

  it('creates an offer and resolves with p2p once the data channel opens', async () => {
    const pc = new FakePeerConnection()
    pc.stats = p2pStats()
    const signals: unknown[] = []
    const diagnostics: RtcDiagnosticEvent[] = []
    const transport = new RtcDataChannelTransport({
      role: 'initiator',
      factory: factoryFor(pc),
      onSignal: signal => signals.push(signal),
      onDiagnostic: event => diagnostics.push(event),
    })
    let connected = false
    const connecting = transport.connect().then(() => { connected = true })
    await flush()

    expect(pc.channels).toHaveLength(1)
    expect(pc.localDescription?.type).toBe('offer')
    expect(signals).toEqual([{ type: 'offer', sdp: 'v=0 offer' }])

    const hostCandidate = { candidate: 'candidate:1 1 udp 2130706431 192.168.1.20 5000 typ host generation 0' }
    pc.emitIceCandidate(hostCandidate)
    expect(signals.at(-1)).toEqual({ type: 'ice', candidate: hostCandidate })
    expect(diagnostics).toContainEqual(expect.objectContaining({
      type: 'local-candidate',
      candidate: expect.objectContaining({
        candidateType: 'host',
        protocol: 'udp',
        addressFamily: 'ipv4',
        addressScope: 'private',
      }),
    }))

    transport.handleSignal({ type: 'answer', sdp: 'v=0 answer' })
    await flush()
    expect(pc.remoteDescription?.type).toBe('answer')

    pc.channels[0]!.open()
    await connecting
    expect(connected).toBe(true)
    expect(transport.selectedTransport()).toBe('p2p')
    expect(transport.getStats()).toMatchObject({ mode: 'P2P', connected: true })
    expect(transport.diagnostics()).toMatchObject({
      localCandidates: { total: 1, byType: { host: 1 }, byFamily: { ipv4: 1 }, byScope: { private: 1 } },
      candidatePairs: { total: 1, selected: 1, byState: { selected: 1 } },
      selectedPath: { transport: 'p2p', mode: 'P2P' },
    })

    await transport.send(new Uint8Array([1, 2, 3]))
    expect(pc.channels[0]!.sent).toHaveLength(1)
    await transport.close()
  })

  it('keeps an active or unmonitored send queue connected', async () => {
    await runScenarios([
      {
        name: 'does not treat continued sends as a stalled DataChannel queue',
        run: async () => {
          vi.useFakeTimers()
          try {
            const pc = new FakePeerConnection()
            pc.stats = lanStats()
            const transport = new RtcDataChannelTransport({
              role: 'initiator',
              factory: factoryFor(pc),
              onSignal: () => undefined,
              sendTimeoutMs: 5_000,
            })
            const connecting = transport.connect()
            await vi.advanceTimersByTimeAsync(0)
            transport.handleSignal({ type: 'answer', sdp: 'v=0 answer' })
            await vi.advanceTimersByTimeAsync(0)
            const channel = pc.channels[0]!
            channel.open()
            await connecting

            channel.bufferedAmount = 10
            await transport.send(new Uint8Array([1]))
            await vi.advanceTimersByTimeAsync(4_000)

            // Loading a conversation sends more requests while earlier writes are
            // still draining. The newer send must refresh the watchdog baseline;
            // it is evidence of active traffic, not evidence that the first write
            // has been stuck for five seconds.
            channel.bufferedAmount = 20
            await transport.send(new Uint8Array([2]))
            await vi.advanceTimersByTimeAsync(1_100)
            expect(transport.getStats()).toMatchObject({ mode: 'LAN', connected: true })

            channel.bufferedAmount = 0
            await vi.advanceTimersByTimeAsync(4_000)
            expect(transport.getStats()).toMatchObject({ mode: 'LAN', connected: true })
            await transport.close()
          } finally {
            vi.useRealTimers()
          }
        },
      },
      {
        name: 'does not infer a dead connection from bufferedAmount by default',
        run: async () => {
          vi.useFakeTimers()
          try {
            const pc = new FakePeerConnection()
            pc.stats = lanStats()
            const transport = new RtcDataChannelTransport({
              role: 'initiator',
              factory: factoryFor(pc),
              onSignal: () => undefined,
            })
            const connecting = transport.connect()
            await vi.advanceTimersByTimeAsync(0)
            transport.handleSignal({ type: 'answer', sdp: 'v=0 answer' })
            await vi.advanceTimersByTimeAsync(0)
            const channel = pc.channels[0]!
            channel.open()
            await connecting

            // React Native may retain a positive bufferedAmount even after SCTP has
            // delivered the frame. It is not an acknowledgement or liveness signal.
            channel.bufferedAmount = 64 * 1024
            await transport.send(new Uint8Array([1, 2, 3]))
            await vi.advanceTimersByTimeAsync(60_000)
            expect(transport.getStats()).toMatchObject({ mode: 'LAN', connected: true })
            await transport.close()
          } finally {
            vi.useRealTimers()
          }
        },
      },
    ])
  }, 10000)

  it('detects turn from the selected candidate pair', async () => {
    const pc = new FakePeerConnection()
    pc.stats = turnStats()
    const transport = new RtcDataChannelTransport({
      role: 'initiator',
      factory: factoryFor(pc),
      onSignal: () => undefined,
    })
    const connecting = transport.connect()
    await flush()
    transport.handleSignal({ type: 'answer', sdp: 'v=0 answer' })
    await flush()
    pc.channels[0]!.open()
    await connecting
    expect(transport.selectedTransport()).toBe('turn')
    expect(transport.getStats().mode).toBe('TURN')
    await transport.close()
  })

  it('rejects on negotiation timeout', async () => {
    vi.useFakeTimers()
    try {
      const pc = new FakePeerConnection()
      const transport = new RtcDataChannelTransport({
        role: 'initiator',
        factory: factoryFor(pc),
        onSignal: () => undefined,
        negotiateTimeoutMs: 1000,
      })
      let caught: Error | undefined
      const connecting = transport.connect().catch((error: Error) => { caught = error })
      await vi.advanceTimersByTimeAsync(1100)
      await connecting
      expect(caught).toMatchObject({ code: 'RTC_CONNECT_TIMEOUT' })
      expect(transport.getStats().connected).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects connect() if the data channel closes while getStats() is still pending', async () => {
    await runScenarios([
      { name: 'channel.onclose fires before getStats resolves', fireCloseEvent: true },
      { name: 'channel.readyState turns closed before getStats resolves', fireCloseEvent: false },
    ].map(row => ({
      name: row.name,
      run: async () => {
        const pc = new FakePeerConnection()
        let resolveStats: ((stats: RtcStats) => void) | undefined
        vi.spyOn(pc, 'getStats').mockImplementation(() => new Promise<RtcStats>(resolve => { resolveStats = resolve }))
        const transport = new RtcDataChannelTransport({
          role: 'initiator',
          factory: factoryFor(pc),
          onSignal: () => undefined,
        })
        const closed = vi.fn()
        const received: Uint8Array[] = []
        transport.onClose(closed)
        transport.onMessage(data => received.push(data))
        const connecting = expect(transport.connect()).rejects.toMatchObject({ code: 'RTC_CLOSED' })
        await flush()
        transport.handleSignal({ type: 'answer', sdp: 'v=0 answer' })
        await flush()
        const channel = pc.channels[0]!
        channel.open()
        await vi.waitFor(() => expect(resolveStats).toBeTypeOf('function'))
        // Messages arriving during the async getStats() window are still delivered.
        channel.receive(new Uint8Array([4, 5, 6]).buffer)
        expect(received).toHaveLength(1)

        if (row.fireCloseEvent) {
          channel.close()
        } else {
          channel.readyState = 'closed'
        }
        resolveStats!(asStats(lanStats()))
        await connecting
        expect(transport.getStats().connected).toBe(false)
        expect(closed).not.toHaveBeenCalled()
        await transport.close()
      },
    })))
  })
})

describe('RtcDataChannelTransport responder', () => {
  it('answers an offer and resolves when the remote data channel opens', async () => {
    const pc = new FakePeerConnection()
    pc.stats = p2pStats()
    const signals: unknown[] = []
    const transport = new RtcDataChannelTransport({
      role: 'responder',
      factory: factoryFor(pc),
      onSignal: signal => signals.push(signal),
    })
    let connected = false
    const connecting = transport.connect().then(() => { connected = true })

    transport.handleSignal({ type: 'offer', sdp: 'v=0 offer' })
    await flush()
    expect(pc.remoteDescription?.type).toBe('offer')
    expect(signals).toEqual([{ type: 'answer', sdp: 'v=0 answer' }])

    const channel = new FakeChannel()
    pc.emitDataChannel(channel)
    channel.open()
    await connecting
    expect(connected).toBe(true)

    const received: Uint8Array[] = []
    transport.onMessage(data => received.push(data))
    channel.receive(new Uint8Array([9, 8, 7]).buffer)
    expect(received).toHaveLength(1)
    await transport.close()
  })

  it('answers over an open channel while the selected-path probe is still pending', async () => {
    // A peer that already sees the channel open sends immediately; its frames are
    // delivered during the getStats() probe, so the reply must not be refused.
    await runScenarios(([
      { name: 'replies while getStats() is pending, before connect() resolves', step: 'probe' },
      { name: 'still refuses before the channel reports open', step: 'unopened' },
      { name: 'refuses after the channel closes during the probe', step: 'closed' },
    ] as const).map(row => ({
      name: row.name,
      run: async () => {
        const pc = new FakePeerConnection()
        let resolveStats: ((stats: RtcStats) => void) | undefined
        vi.spyOn(pc, 'getStats').mockImplementation(() => new Promise<RtcStats>(resolve => { resolveStats = resolve }))
        const transport = new RtcDataChannelTransport({
          role: 'responder',
          factory: factoryFor(pc),
          onSignal: () => undefined,
        })
        let connected = false
        const connecting = transport.connect().then(() => { connected = true }, error => error as Error)
        transport.handleSignal({ type: 'offer', sdp: 'v=0 offer' })
        await flush()
        const channel = new FakeChannel()
        pc.emitDataChannel(channel)
        const reply = new Uint8Array([1, 2, 3])

        if (row.step === 'unopened') {
          await expect(transport.send(reply)).rejects.toThrow('WebRTC data channel is not open.')
          expect(channel.sent).toHaveLength(0)
          await transport.close()
          await connecting
          return
        }

        channel.open()
        await vi.waitFor(() => expect(resolveStats).toBeTypeOf('function'))
        const received: Uint8Array[] = []
        transport.onMessage(data => received.push(data))
        channel.receive(new Uint8Array([4, 5, 6]).buffer)
        expect(received).toHaveLength(1)

        if (row.step === 'closed') {
          channel.close()
          expect(await connecting).toMatchObject({ code: 'RTC_CLOSED' })
          await expect(transport.send(reply)).rejects.toThrow('WebRTC data channel is not open.')
          return
        }

        await transport.send(reply)
        expect(connected).toBe(false)
        expect(channel.sent.length).toBeGreaterThan(0)

        resolveStats!(asStats(lanStats()))
        await connecting
        expect(connected).toBe(true)
        expect(transport.selectedTransport()).toBe('lan')
        const sentBeforeOpen = channel.sent.length
        await transport.send(reply)
        expect(channel.sent.length).toBeGreaterThan(sentBeforeOpen)
        await transport.close()
      },
    })))
  })

  it('handles a fast peer Noise handshake immediately on open while selected-path stats resolve asynchronously', async () => {
    await runScenarios(([
      { name: 'replies synchronously from onMessage triggered right after onopen', mode: 'onopen' },
      { name: 'accepts and replies when remote DataChannel is already open on adoption', mode: 'already-open' },
      { name: 'accepts and replies when a frame arrives on an open channel before onopen fires', mode: 'message-before-onopen' },
    ] as const).map(row => ({
      name: row.name,
      run: async () => {
        const pc = new FakePeerConnection()
        let resolveStats: ((stats: RtcStats) => void) | undefined
        vi.spyOn(pc, 'getStats').mockImplementation(() => new Promise<RtcStats>(resolve => { resolveStats = resolve }))
        const transport = new RtcDataChannelTransport({
          role: 'responder',
          factory: factoryFor(pc),
          onSignal: () => undefined,
        })
        const connecting = transport.connect()
        transport.handleSignal({ type: 'offer', sdp: 'v=0 offer' })
        await flush()

        const noiseInitiatorFrame = new Uint8Array([0x01, 0x02, 0x03, 0x04])
        const noiseResponderReply = new Uint8Array([0x0a, 0x0b, 0x0c, 0x0d])
        const received: Uint8Array[] = []
        let replyPromise: Promise<void> | undefined
        transport.onMessage(frame => {
          received.push(frame)
          replyPromise = transport.send(noiseResponderReply)
        })

        const channel = new FakeChannel()
        if (row.mode === 'already-open') {
          channel.readyState = 'open'
          pc.emitDataChannel(channel)
          channel.receive(noiseInitiatorFrame.buffer)
        } else if (row.mode === 'message-before-onopen') {
          pc.emitDataChannel(channel)
          channel.readyState = 'open'
          channel.receive(noiseInitiatorFrame.buffer)
        } else {
          pc.emitDataChannel(channel)
          channel.open()
          channel.receive(noiseInitiatorFrame.buffer)
        }

        expect(received).toHaveLength(1)
        expect(received[0]).toEqual(noiseInitiatorFrame)
        await expect(replyPromise).resolves.toBeUndefined()
        expect(channel.sent.length).toBeGreaterThan(0)

        await vi.waitFor(() => expect(resolveStats).toBeTypeOf('function'))
        resolveStats!(asStats(lanStats()))
        await connecting
        expect(transport.selectedTransport()).toBe('lan')
        await transport.close()
      },
    })))
  })

  it('buffers trickle ICE until the offer is processed', async () => {
    const pc = new FakePeerConnection()
    const diagnostics: RtcDiagnosticEvent[] = []
    const transport = new RtcDataChannelTransport({
      role: 'responder',
      factory: factoryFor(pc),
      onSignal: () => undefined,
      onDiagnostic: event => diagnostics.push(event),
    })
    const connecting = expect(transport.connect()).rejects.toThrow('closed')
    const early: RtcIceCandidateInit = {
      candidate: 'candidate:1 1 udp 1694498815 203.0.113.8 5002 typ srflx raddr 192.168.1.20 rport 5000',
      sdpMid: '0',
      sdpMLineIndex: 0,
    }
    transport.handleSignal({ type: 'ice', candidate: early })
    await flush()
    expect(pc.candidates).toHaveLength(0) // buffered, remote description not set yet
    expect(diagnostics).toContainEqual(expect.objectContaining({
      type: 'remote-candidate',
      action: 'buffered',
      candidate: expect.objectContaining({
        candidateType: 'srflx',
        addressFamily: 'ipv4',
        addressScope: 'public',
        relatedAddressScope: 'private',
      }),
    }))

    transport.handleSignal({ type: 'offer', sdp: 'v=0 offer' })
    await flush()
    expect(pc.candidates).toHaveLength(1)
    expect(transport.diagnostics().remoteCandidates).toMatchObject({
      total: 1,
      byType: { srflx: 1 },
      byScope: { public: 1 },
    })
    await transport.close()
    await connecting
  })

  it('is an idempotent close', async () => {
    const pc = new FakePeerConnection()
    const transport = new RtcDataChannelTransport({
      role: 'responder',
      factory: factoryFor(pc),
      onSignal: () => undefined,
    })
    expect(pc.onicegatheringstatechange).toBeTypeOf('function')
    await transport.close()
    await transport.close()
    expect(pc.onicegatheringstatechange).toBeNull()
    expect(transport.getStats().connected).toBe(false)
  })
})

describe('browser/native RTC policy', () => {
  it('passes relay-only ICE to the native peer connection', () => {
    let configuration: unknown
    class NativePeerConnection {
      constructor(value: unknown) { configuration = value }
    }
    vi.stubGlobal('RTCPeerConnection', NativePeerConnection)
    try {
      new RtcDataChannelTransport({
        role: 'initiator',
        factory: browserRtcFactory(),
        iceTransportPolicy: 'relay',
        iceServers: [{ urls: 'turn:turn.example.test' }],
        onSignal: () => {},
      })
      expect(configuration).toEqual({
        iceTransportPolicy: 'relay',
        iceServers: [{ urls: 'turn:turn.example.test' }],
      })
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

it('sends UTF-8 and raw bytes over the same peer without changing the binary framing', async () => {
  const pc = new FakePeerConnection()
  const transport = new RtcDataChannelTransport({
    role: 'initiator', factory: factoryFor(pc), iceServers: [], onSignal() {},
  })
  const opening = transport.connect()
  const channel = pc.channels[0]!
  channel.open()
  await opening
  const peer = asPeer(transport)
  const text = vi.fn()
  const bytes = vi.fn()
  const remove = peer.onText(text)
  peer.onMessage(bytes)
  try {
    await peer.send('你好 🌐')
    channel.receive(channel.sent[0]!)
    expect(text).toHaveBeenCalledWith('你好 🌐')
    expect(bytes).toHaveBeenCalledWith(new TextEncoder().encode('你好 🌐'))
    remove()
    const binary = new Uint8Array([255, 0, 128])
    await peer.send(binary)
    channel.receive(channel.sent[1]!)
    expect(text).toHaveBeenCalledOnce()
    expect(bytes).toHaveBeenLastCalledWith(binary)
  } finally {
    await peer.close()
  }
})

async function openTestTransport(options: Partial<ConstructorParameters<typeof RtcDataChannelTransport>[0]> = {}) {
  const pc = new FakePeerConnection()
  pc.stats = lanStats()
  const transport = new RtcDataChannelTransport({
    role: 'initiator',
    factory: factoryFor(pc),
    onSignal: () => undefined,
    ...options,
  })
  const connecting = transport.connect()
  await vi.advanceTimersByTimeAsync(0)
  transport.handleSignal({ type: 'answer', sdp: 'v=0 answer' })
  await vi.advanceTimersByTimeAsync(0)
  const channel = pc.channels[0]!
  channel.open()
  await connecting
  return { pc, transport, channel }
}

function decodeAllFrames(frames: (ArrayBuffer | string)[]): Uint8Array[] {
  const codec = new RtcChunkCodec()
  const messages: Uint8Array[] = []
  for (const frame of frames) {
    const bytes = typeof frame === 'string' ? new TextEncoder().encode(frame) : new Uint8Array(frame)
    const decoded = codec.decode(bytes)
    if (decoded !== undefined) messages.push(decoded)
  }
  return messages
}

describe('RtcDataChannelTransport path loss', () => {
  it('releases a half-open channel and blocked sends once on terminal PC and ICE states', async () => {
    await runScenarios([
      ['pc', 'failed'], ['pc', 'closed'], ['ice', 'failed'], ['ice', 'closed'],
    ].map(([source, state]) => ({
      name: source + ' ' + state,
      run: async () => {
        vi.useFakeTimers()
        try {
          const { pc, channel, transport } = await openTestTransport({
            sendHighWaterBytes: 16 * 1024, sendLowWaterBytes: 8 * 1024,
          })
          const closed = vi.fn()
          transport.onClose(closed)
          channel.bufferedAmount = 32 * 1024
          const active = expect(transport.send(new Uint8Array([1]))).rejects.toThrow('not open')
          const queued = expect(transport.send(new Uint8Array([2]))).rejects.toThrow('not open')
          const notify = source === 'ice' ? pc.oniceconnectionstatechange! : pc.onconnectionstatechange!
          if (source === 'ice') pc.iceConnectionState = state
          else pc.connectionState = state
          notify()
          notify()
          await Promise.all([active, queued])
          expect(closed).toHaveBeenCalledOnce()
          expect(closed).toHaveBeenCalledWith(expect.objectContaining({
            closeSource: source + '-terminal', channelState: 'open', bufferedBytes: 32 * 1024,
            [source === 'ice' ? 'iceConnectionState' : 'connectionState']: state,
          }))
          expect(channel.readyState).toBe('closed')
          expect(pc.connectionState).toBe('closed')
          expect(channel.sent).toHaveLength(0)
          expect(vi.getTimerCount()).toBe(0)
        } finally { vi.useRealTimers() }
      },
    })))
  })

  it('keeps an established channel through transient network disconnection', async () => {
    vi.useFakeTimers()
    try {
      const { pc, channel, transport } = await openTestTransport({})
      const closed = vi.fn()
      transport.onClose(closed)
      for (const state of ['disconnected', 'connected']) {
        pc.iceConnectionState = pc.connectionState = state
        pc.oniceconnectionstatechange?.()
        pc.onconnectionstatechange?.()
      }
      await transport.send(new Uint8Array([1]))
      expect(channel.sent).toHaveLength(1)
      expect(closed).not.toHaveBeenCalled()
      await transport.close()
    } finally { vi.useRealTimers() }
  })

  it('does not report a successful connection after ICE failed during the selected path probe', async () => {
    const pc = new FakePeerConnection()
    let finish!: (stats: RtcStats) => void
    vi.spyOn(pc, 'getStats').mockImplementation(() => new Promise<RtcStats>(resolve => { finish = resolve }))
    const transport = new RtcDataChannelTransport({
      role: 'initiator', factory: factoryFor(pc), onSignal: () => undefined,
    })
    const closed = vi.fn()
    transport.onClose(closed)
    const opening = expect(transport.connect()).rejects.toMatchObject({ code: 'RTC_CLOSED' })
    await flush()
    pc.channels[0]!.open()
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    pc.iceConnectionState = 'failed'
    pc.oniceconnectionstatechange?.()
    finish(asStats(lanStats()))
    await opening
    expect(transport.getStats().connected).toBe(false)
    expect(closed).not.toHaveBeenCalled()
  })
})

describe('RtcDataChannelTransport send backpressure', () => {
  it('enforces high/low watermarks via onbufferedamountlow and polling fallback while keeping chunk order', async () => {
    await runScenarios([
      {
        name: 'pauses above high water, respects hysteresis, wakes immediately on onbufferedamountlow, and preserves payload',
        run: async () => {
          vi.useFakeTimers()
          try {
            const { transport, channel } = await openTestTransport({
              sendHighWaterBytes: 32 * 1024,
              sendLowWaterBytes: 16 * 1024,
              sendPollIntervalMs: 500,
            })
            expect(channel.bufferedAmountLowThreshold).toBe(16 * 1024)
            channel.trackBuffered = true
            let maxBuffered = 0
            const origSend = channel.send.bind(channel)
            channel.send = data => {
              origSend(data)
              maxBuffered = Math.max(maxBuffered, channel.bufferedAmount)
            }

            const payload = new Uint8Array(96 * 1024)
            for (let i = 0; i < payload.length; i += 1) payload[i] = i & 0xff
            let completed = false
            const sending = transport.send(payload).then(() => { completed = true })
            await Promise.resolve()

            // Paused after crossing 32 KiB high water instead of blasting all 12 chunks.
            expect(completed).toBe(false)
            expect(channel.sent.length).toBeLessThan(12)
            expect(maxBuffered).toBeLessThanOrEqual(41 * 1024)
            const pausedCount = channel.sent.length

            // Draining to 24 KiB (still above 16 KiB low water) must stay paused.
            channel.drain(channel.bufferedAmount - 24 * 1024, true)
            await Promise.resolve()
            expect(channel.sent.length).toBe(pausedCount)

            // Draining to <= 16 KiB emits onbufferedamountlow and wakes without advancing the 500ms poll timer.
            while (!completed) {
              channel.drain(channel.bufferedAmount, true)
              await Promise.resolve()
              await Promise.resolve()
            }
            await sending
            expect(decodeAllFrames(channel.sent)).toEqual([payload])
            expect(vi.getTimerCount()).toBe(0)
            await transport.close()
          } finally {
            vi.useRealTimers()
          }
        },
      },
      {
        name: 'falls back to polling when the RTC backend never fires onbufferedamountlow',
        run: async () => {
          vi.useFakeTimers()
          try {
            const { transport, channel } = await openTestTransport({
              sendHighWaterBytes: 16 * 1024,
              sendLowWaterBytes: 8 * 1024,
              sendPollIntervalMs: 10,
            })
            channel.trackBuffered = true
            const payload = new Uint8Array(40 * 1024).fill(0x5a)
            let completed = false
            const sending = transport.send(payload).then(() => { completed = true })
            await Promise.resolve()
            expect(completed).toBe(false)

            // Drain without emitting onbufferedamountlow (e.g. werift).
            while (!completed) {
              channel.drain(channel.bufferedAmount, false)
              await vi.advanceTimersByTimeAsync(10)
            }
            await sending
            expect(decodeAllFrames(channel.sent)).toEqual([payload])
            await transport.close()
          } finally {
            vi.useRealTimers()
          }
        },
      },
      {
        name: 'serializes concurrent sends in FIFO order without interleaving chunked frames',
        run: async () => {
          vi.useFakeTimers()
          try {
            const { transport, channel } = await openTestTransport({
              sendHighWaterBytes: 16 * 1024,
              sendLowWaterBytes: 8 * 1024,
              sendPollIntervalMs: 10,
            })
            channel.trackBuffered = true
            const m1 = new Uint8Array(32 * 1024).fill(1)
            const m2 = new Uint8Array(24 * 1024).fill(2)
            const m3 = new Uint8Array([3, 3, 3])
            const done: number[] = []
            const p1 = transport.send(m1).then(() => { done.push(1) })
            const p2 = transport.send(m2).then(() => { done.push(2) })
            const p3 = transport.send(m3).then(() => { done.push(3) })
            await Promise.resolve()
            expect(done).toEqual([])

            while (done.length < 3) {
              channel.drain(channel.bufferedAmount, true)
              await vi.advanceTimersByTimeAsync(0)
            }
            await Promise.all([p1, p2, p3])
            expect(done).toEqual([1, 2, 3])
            expect(decodeAllFrames(channel.sent)).toEqual([m1, m2, m3])
            await transport.close()
          } finally {
            vi.useRealTimers()
          }
        },
      },
      {
        name: 'allows disabling backpressure with sendHighWaterBytes: 0',
        run: async () => {
          vi.useFakeTimers()
          try {
            const { transport, channel } = await openTestTransport({ sendHighWaterBytes: 0 })
            channel.trackBuffered = true
            channel.bufferedAmount = 2 * 1024 * 1024
            const payload = new Uint8Array(32 * 1024).fill(7)
            await transport.send(payload)
            expect(decodeAllFrames(channel.sent)).toEqual([payload])
            await transport.close()
          } finally {
            vi.useRealTimers()
          }
        },
      },
    ])
  })

  it('handles AbortSignal cancellation and close() cleanly without leaking timers or corrupting ordered streams', async () => {
    await runScenarios([
      {
        name: 'cancels cleanly before first chunk on congested channel and keeps transport healthy',
        run: async () => {
          vi.useFakeTimers()
          try {
            const { transport, channel } = await openTestTransport({
              sendHighWaterBytes: 16 * 1024,
              sendLowWaterBytes: 8 * 1024,
              sendPollIntervalMs: 10,
            })
            channel.bufferedAmount = 32 * 1024
            const controller = new AbortController()
            const sending = transport.send(new Uint8Array([1, 2, 3]), { signal: controller.signal })
            await Promise.resolve()
            expect(channel.sent).toHaveLength(0)

            controller.abort()
            await expect(sending).rejects.toMatchObject({ code: 'RTC_SEND_ABORTED' })
            expect(vi.getTimerCount()).toBe(0)
            expect(transport.getStats().connected).toBe(true)

            // Subsequent send succeeds once buffer drains.
            channel.bufferedAmount = 0
            await transport.send(new Uint8Array([4, 5, 6]))
            expect(decodeAllFrames(channel.sent)).toEqual([new Uint8Array([4, 5, 6])])
            await transport.close()
          } finally {
            vi.useRealTimers()
          }
        },
      },
      {
        name: 'cancels a queued concurrent send without disrupting active or later sends',
        run: async () => {
          vi.useFakeTimers()
          try {
            const { transport, channel } = await openTestTransport({
              sendHighWaterBytes: 16 * 1024,
              sendLowWaterBytes: 8 * 1024,
              sendPollIntervalMs: 10,
            })
            channel.trackBuffered = true
            const m1 = new Uint8Array(32 * 1024).fill(1)
            const m2 = new Uint8Array([2, 2])
            const m3 = new Uint8Array([3, 3])
            const c2 = new AbortController()

            const p1 = transport.send(m1)
            const p2 = transport.send(m2, { signal: c2.signal })
            const p3 = transport.send(m3)
            await Promise.resolve()

            c2.abort()
            await expect(p2).rejects.toMatchObject({ code: 'RTC_SEND_ABORTED' })

            let finished = false
            const all = Promise.all([p1, p3]).then(() => { finished = true })
            while (!finished) {
              channel.drain(channel.bufferedAmount, true)
              await vi.advanceTimersByTimeAsync(0)
            }
            await all
            expect(decodeAllFrames(channel.sent)).toEqual([m1, m3])
            expect(transport.getStats().connected).toBe(true)
            await transport.close()
          } finally {
            vi.useRealTimers()
          }
        },
      },
      {
        name: 'fails closed when AbortSignal aborts mid-chunk after partial frames were written',
        run: async () => {
          vi.useFakeTimers()
          try {
            const { transport, channel } = await openTestTransport({
              sendHighWaterBytes: 16 * 1024,
              sendLowWaterBytes: 8 * 1024,
              sendPollIntervalMs: 10,
            })
            channel.trackBuffered = true
            const controller = new AbortController()
            const sending = transport.send(new Uint8Array(32 * 1024).fill(9), { signal: controller.signal })
            await Promise.resolve()
            expect(channel.sent.length).toBeGreaterThan(0)
            expect(channel.sent.length).toBeLessThan(4)

            controller.abort()
            await expect(sending).rejects.toMatchObject({ code: 'RTC_SEND_ABORTED' })
            expect(transport.getStats().connected).toBe(false)
            expect(vi.getTimerCount()).toBe(0)
          } finally {
            vi.useRealTimers()
          }
        },
      },
      {
        name: 'fails closed and rejects queued sends when channel.send() throws mid-chunk while channel stays open',
        run: async () => {
          vi.useFakeTimers()
          try {
            const { transport, channel } = await openTestTransport({
              sendHighWaterBytes: 16 * 1024,
              sendLowWaterBytes: 8 * 1024,
              sendPollIntervalMs: 10,
            })
            channel.trackBuffered = true
            const origSend = channel.send.bind(channel)
            let calls = 0
            channel.send = data => {
              calls += 1
              if (calls === 3) throw new Error('native send failed')
              origSend(data)
            }

            const p1 = transport.send(new Uint8Array(32 * 1024).fill(9))
            const p2 = transport.send(new Uint8Array([7]))
            // Attach rejection handlers before drain triggers synchronous throw on chunk 3.
            const p1Result = expect(p1).rejects.toThrow('native send failed')
            const p2Result = expect(p2).rejects.toThrow('WebRTC data channel is not open.')
            await Promise.resolve()
            expect(channel.sent).toHaveLength(2)

            channel.drain(channel.bufferedAmount, true)
            await p1Result
            await p2Result
            expect(transport.getStats().connected).toBe(false)
            expect(transport.getStats().bytesSent).toBe(0)
            expect(channel.readyState).toBe('closed')
            expect(vi.getTimerCount()).toBe(0)
          } finally {
            vi.useRealTimers()
          }
        },
      },
      {
        name: 'rejects both active backpressured send and queued sends immediately on close()',
        run: async () => {
          vi.useFakeTimers()
          try {
            const { transport, channel } = await openTestTransport({
              sendHighWaterBytes: 16 * 1024,
              sendLowWaterBytes: 8 * 1024,
              sendPollIntervalMs: 10,
            })
            channel.bufferedAmount = 32 * 1024
            const p1 = transport.send(new Uint8Array([1]))
            const p2 = transport.send(new Uint8Array([2]))
            await Promise.resolve()

            await transport.close()
            await expect(p1).rejects.toThrow('WebRTC data channel is not open.')
            await expect(p2).rejects.toThrow('WebRTC data channel is not open.')
            expect(vi.getTimerCount()).toBe(0)
          } finally {
            vi.useRealTimers()
          }
        },
      },
    ])
  })

  it('tolerates slow draining progress, fails on stall timeout, and fails on max-wait timeout', async () => {
    await runScenarios([
      {
        name: 'completes when bufferedAmount drains past sendStallTimeoutMs while staying within sendMaxWaitMs',
        run: async () => {
          vi.useFakeTimers()
          try {
            const { transport, channel } = await openTestTransport({
              sendHighWaterBytes: 16 * 1024,
              sendLowWaterBytes: 8 * 1024,
              sendStallTimeoutMs: 500,
              sendMaxWaitMs: 2_000,
              sendPollIntervalMs: 100,
            })
            channel.bufferedAmount = 20 * 1024
            const sending = transport.send(new Uint8Array([1, 2, 3]))
            // Drain 1 KiB every 100ms for 1.2s (> 500ms stall timeout, < 2000ms maxWait).
            for (let i = 0; i < 12; i += 1) {
              await vi.advanceTimersByTimeAsync(100)
              channel.drain(1024, false)
            }
            await vi.advanceTimersByTimeAsync(100)
            await sending
            expect(decodeAllFrames(channel.sent)).toEqual([new Uint8Array([1, 2, 3])])
            expect(transport.getStats().connected).toBe(true)
            await transport.close()
          } finally {
            vi.useRealTimers()
          }
        },
      },
      {
        name: 'emits RTC_SEND_TIMEOUT and closes transport when bufferedAmount stalls',
        run: async () => {
          vi.useFakeTimers()
          try {
            const { transport, channel } = await openTestTransport({
              sendHighWaterBytes: 16 * 1024,
              sendLowWaterBytes: 8 * 1024,
              sendStallTimeoutMs: 500,
              sendMaxWaitMs: 5_000,
              sendPollIntervalMs: 50,
            })
            const errors: Error[] = []
            transport.onError(error => errors.push(error))
            channel.bufferedAmount = 32 * 1024
            let caught: unknown
            const sending = transport.send(new Uint8Array([1])).catch(error => { caught = error })
            await vi.advanceTimersByTimeAsync(500)
            await sending
            expect(caught).toBeInstanceOf(RtcConnectError)
            expect(caught).toMatchObject({ code: 'RTC_SEND_TIMEOUT' })
            expect(errors).toEqual([expect.objectContaining({ code: 'RTC_SEND_TIMEOUT' })])
            expect(transport.getStats().connected).toBe(false)
            expect(vi.getTimerCount()).toBe(0)
          } finally {
            vi.useRealTimers()
          }
        },
      },
      {
        name: 'emits RTC_SEND_TIMEOUT and closes transport when slow progress exceeds sendMaxWaitMs',
        run: async () => {
          vi.useFakeTimers()
          try {
            const { transport, channel } = await openTestTransport({
              sendHighWaterBytes: 16 * 1024,
              sendLowWaterBytes: 8 * 1024,
              sendStallTimeoutMs: 500,
              sendMaxWaitMs: 1_000,
              sendPollIntervalMs: 100,
            })
            const errors: Error[] = []
            transport.onError(error => errors.push(error))
            channel.bufferedAmount = 64 * 1024
            let caught: unknown
            const sending = transport.send(new Uint8Array([1])).catch(error => { caught = error })
            // Drain only 100 bytes per 100ms so stall timer keeps resetting, hitting maxWaitMs at 1000ms.
            for (let i = 0; i < 10; i += 1) {
              channel.drain(100, false)
              await vi.advanceTimersByTimeAsync(100)
            }
            await sending
            expect(caught).toBeInstanceOf(RtcConnectError)
            expect(caught).toMatchObject({ code: 'RTC_SEND_TIMEOUT' })
            expect(errors).toEqual([expect.objectContaining({ code: 'RTC_SEND_TIMEOUT' })])
            expect(transport.getStats().connected).toBe(false)
            expect(vi.getTimerCount()).toBe(0)
          } finally {
            vi.useRealTimers()
          }
        },
      },
      {
        name: 'clears an earlier sendTimeoutMs watchdog while backpressure wait actively manages drain progress',
        run: async () => {
          vi.useFakeTimers()
          try {
            const { transport, channel } = await openTestTransport({
              sendTimeoutMs: 500,
              sendHighWaterBytes: 16 * 1024,
              sendLowWaterBytes: 8 * 1024,
              sendStallTimeoutMs: 1_000,
              sendMaxWaitMs: 3_000,
              sendPollIntervalMs: 100,
            })
            channel.trackBuffered = true
            // First small send leaves bufferedAmount > 0 and arms sendTimeoutMs (500ms).
            await transport.send(new Uint8Array([1]))
            await vi.advanceTimersByTimeAsync(400)

            // Second chunked send pauses on backpressure; advancing past the first
            // watchdog's 500ms deadline must not false-timeout while draining.
            const sending = transport.send(new Uint8Array(32 * 1024).fill(2))
            await vi.advanceTimersByTimeAsync(200)
            expect(transport.getStats().connected).toBe(true)

            let completed = false
            const done = sending.then(() => { completed = true })
            while (!completed) {
              channel.drain(channel.bufferedAmount, true)
              await vi.advanceTimersByTimeAsync(0)
            }
            await done
            expect(transport.getStats().connected).toBe(true)
            await transport.close()
          } finally {
            vi.useRealTimers()
          }
        },
      },
    ])
  })
})
