import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createSocket } from 'node:dgram'
import { createRequire } from 'node:module'
import type { NetworkInterfaceInfo } from 'node:os'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  RtcDataChannelTransport,
  summarizeIceCandidate,
  type RtcPeerConnection,
  type RtcPeerConnectionFactory,
  type RtcSignal,
  type RtcSessionDescriptionInit,
} from '@ds-harness-remote/webrtc'
import { describe, expect, it, vi } from 'vitest'
import { SafeLogger } from '../src/logging.js'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import {
  buildExternalNativeRtcFactory,
  disableExternalNativeRtc,
  isExternalNativeRtcDisabled,
  resetExternalNativeRtcCacheForTests,
  loadExternalNativeRtcFactory,
  resolveNativeRtcRequireFrom,
} from '../src/native-rtc-helper.js'
import {
  buildWeriftFactory,
  detectBlockedHostAddresses,
  detectHostIpv4Candidates,
  detectHostIpv6Candidates,
  parseWindowsIpv4DefaultGatewayInterfaces,
  shouldAdvertiseFilteredLocalCandidate,
  shouldUseWeriftForLinuxLibc,
  loadNodeRtcFactory,
  loadWeriftFactory,
  orderIceServersForWerift,
  collectProbeableStunUrls,
  resolveWeriftStunIceServers,
  shouldAdvertiseCandidate,
  wrapLocalCandidateFilterFactory,
  wrapNativeRuntimeFallbackFactory,
} from '../src/werift-rtc.js'

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
const require = createRequire(import.meta.url)

async function waitFor(condition: () => boolean, label: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`${label} timed out after ${timeoutMs}ms`)
    await sleep(20)
  }
}

class CapturingWeriftPeerConnection {
  static configs: unknown[] = []
  static instances: CapturingWeriftPeerConnection[] = []

  connectionState = 'new'
  iceConnectionState = 'new'
  iceGatheringState = 'new'
  signalingState = 'stable'
  onconnectionstatechange: (() => void) | null = null
  oniceconnectionstatechange: (() => void) | null = null
  onicegatheringstatechange: (() => void) | null = null
  onicecandidate: ((event: { candidate?: { toJSON(): unknown } }) => void) | null = null
  ondatachannel: ((event: { channel: unknown }) => void) | null = null

  constructor(config?: unknown) {
    CapturingWeriftPeerConnection.configs.push(config)
    CapturingWeriftPeerConnection.instances.push(this)
  }

  setConfiguration(config: unknown): void { CapturingWeriftPeerConnection.configs.push(config) }
  createDataChannel(): never { throw new Error('not used') }
  async createOffer(): Promise<{ type: 'offer'; sdp: string }> { return { type: 'offer', sdp: 'v=0' } }
  async createAnswer(): Promise<{ type: 'answer'; sdp: string }> { return { type: 'answer', sdp: 'v=0' } }
  async setLocalDescription(): Promise<void> {}
  async setRemoteDescription(): Promise<void> {}
  async addIceCandidate(): Promise<void> {}
  async getStats(): Promise<[]> { return [] }
  async close(): Promise<void> {}
}

describe('werift RTC backend', () => {
  it('uses werift when Linux reports no glibc runtime', () => {
    expect(shouldUseWeriftForLinuxLibc('linux', undefined)).toBe(true)
    expect(shouldUseWeriftForLinuxLibc('linux', '2.39')).toBe(false)
    expect(shouldUseWeriftForLinuxLibc('darwin', undefined)).toBe(false)
  })

  it('selects Node RTC backend by platform, runtime, and DSH_REMOTE_WEBRTC_BACKEND', async () => {
    class CapturingNativePeerConnection extends CapturingWeriftPeerConnection {}
    class CapturingHelperPeerConnection extends CapturingWeriftPeerConnection {}

    const scenarios: Array<{
      name: string
      platform: NodeJS.Platform
      glibcVersion?: string
      excludeNetwork?: boolean
      reportThrows?: boolean
      electron?: boolean
      backendEnv?: string
      helperAvailable?: boolean
      expected: {
        backend: 'helper' | 'native' | 'werift'
        helperCalls: number
        nativeCalls: number
        weriftCalls: number
      }
    }> = [
      {
        name: 'pure Node Windows default uses external helper',
        platform: 'win32',
        expected: { backend: 'helper', helperCalls: 1, nativeCalls: 0, weriftCalls: 0 },
      },
      {
        name: 'pure Node macOS default uses external helper',
        platform: 'darwin',
        expected: { backend: 'helper', helperCalls: 1, nativeCalls: 0, weriftCalls: 0 },
      },
      {
        name: 'pure Node Linux glibc default uses external helper',
        platform: 'linux',
        glibcVersion: '2.39',
        expected: { backend: 'helper', helperCalls: 1, nativeCalls: 0, weriftCalls: 0 },
      },
      {
        name: 'pure Node falls back to werift when external helper is unavailable',
        platform: 'win32',
        helperAvailable: false,
        expected: { backend: 'werift', helperCalls: 1, nativeCalls: 0, weriftCalls: 1 },
      },
      {
        name: 'pure Node Linux glibc opts in to native-inprocess',
        platform: 'linux',
        glibcVersion: '2.39',
        excludeNetwork: true,
        backendEnv: 'native-inprocess',
        expected: { backend: 'native', helperCalls: 0, nativeCalls: 1, weriftCalls: 0 },
      },
      {
        name: 'pure Node Windows trims and lowercases native-inprocess opt-in',
        platform: 'win32',
        backendEnv: ' NATIVE-INPROCESS ',
        expected: { backend: 'native', helperCalls: 0, nativeCalls: 1, weriftCalls: 0 },
      },
      {
        name: 'Electron stays on external helper even with native-inprocess',
        platform: 'win32',
        electron: true,
        backendEnv: 'native-inprocess',
        expected: { backend: 'helper', helperCalls: 1, nativeCalls: 0, weriftCalls: 0 },
      },
      {
        name: 'werift override disables external and in-process native on non-musl',
        platform: 'darwin',
        backendEnv: 'werift',
        expected: { backend: 'werift', helperCalls: 0, nativeCalls: 0, weriftCalls: 1 },
      },
      {
        name: 'Linux restores report settings and uses werift when the glibc probe throws',
        platform: 'linux',
        reportThrows: true,
        expected: { backend: 'werift', helperCalls: 0, nativeCalls: 0, weriftCalls: 1 },
      },
      {
        name: 'Linux without glibc defaults to werift',
        platform: 'linux',
        expected: { backend: 'werift', helperCalls: 0, nativeCalls: 0, weriftCalls: 1 },
      },
      {
        name: 'Linux without glibc stays on werift even with native-inprocess',
        platform: 'linux',
        backendEnv: 'native-inprocess',
        expected: { backend: 'werift', helperCalls: 0, nativeCalls: 0, weriftCalls: 1 },
      },
    ]

    await runScenarios(scenarios.map(scenario => ({
      name: scenario.name,
      run: async () => {
        const previousBackend = process.env.DSH_REMOTE_WEBRTC_BACKEND
        const previousElectronRunAsNode = process.env.ELECTRON_RUN_AS_NODE
        if (scenario.backendEnv === undefined) delete process.env.DSH_REMOTE_WEBRTC_BACKEND
        else process.env.DSH_REMOTE_WEBRTC_BACKEND = scenario.backendEnv
        if (scenario.electron) process.env.ELECTRON_RUN_AS_NODE = '1'
        else delete process.env.ELECTRON_RUN_AS_NODE

        const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue(scenario.platform)
        const networkSettings: boolean[] = []
        const reporter = {
          ...process.report,
          excludeNetwork: scenario.excludeNetwork ?? false,
          getReport() {
            networkSettings.push(this.excludeNetwork)
            if (scenario.reportThrows) throw new Error('diagnostics unavailable')
            return { header: { glibcVersionRuntime: scenario.glibcVersion } } as ReturnType<typeof process.report.getReport>
          },
        }
        const report = vi.spyOn(process, 'report', 'get').mockReturnValue(reporter)

        const helperCreate = vi.fn(() => new CapturingHelperPeerConnection() as unknown as RtcPeerConnection)
        const helperLoad = vi.fn(async () => (scenario.helperAvailable ?? true) ? { create: helperCreate } : undefined)
        const nativeLoad = vi.fn(() => ({ RTCPeerConnection: CapturingNativePeerConnection }))
        const weriftLoad = vi.fn(() => ({ RTCPeerConnection: CapturingWeriftPeerConnection }))

        CapturingWeriftPeerConnection.instances.length = 0
        vi.resetModules()
        vi.doMock('../src/native-rtc-helper.js', () => ({
          loadExternalNativeRtcFactory: helperLoad,
          isExternalNativeRtcDisabled: () => false,
          externalNativeRtcFailureReason: () => 'addon-load-failed',
        }))
        vi.doMock('@roamhq/wrtc', nativeLoad)
        vi.doMock('werift', weriftLoad)
        try {
          const { loadNodeRtcFactory: loadFreshFactory } = await import('../src/werift-rtc.js')
          const warn = vi.fn()
          const logger = new SafeLogger({ warn, debug: vi.fn(), info: vi.fn(), error: vi.fn() })
          const factory = await loadFreshFactory({ preferredHostIpv4Candidates: [], interfaces: {}, logger })
          expect(networkSettings).toEqual(scenario.platform === 'linux' ? [true] : [])
          expect(reporter.excludeNetwork).toBe(scenario.excludeNetwork ?? false)
          expect(factory).toBeDefined()
          const peer = factory!.create({ iceServers: [] })
          expect(helperLoad).toHaveBeenCalledTimes(scenario.expected.helperCalls)
          expect(nativeLoad).toHaveBeenCalledTimes(scenario.expected.nativeCalls)
          expect(weriftLoad).toHaveBeenCalledTimes(scenario.expected.weriftCalls)
          if (scenario.helperAvailable === false) {
            await loadFreshFactory({ logger })
            expect(warn).toHaveBeenCalledOnce()
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('"reason":"addon-load-failed"'))
          } else {
            expect(warn).not.toHaveBeenCalled()
          }
          if (scenario.expected.backend === 'helper') {
            expect(helperCreate).toHaveBeenCalledOnce()
            expect(CapturingWeriftPeerConnection.instances[0]).toBeInstanceOf(CapturingHelperPeerConnection)
          } else if (scenario.expected.backend === 'native') {
            expect(helperCreate).not.toHaveBeenCalled()
            const raw = CapturingWeriftPeerConnection.instances[0]!
            expect(raw).toBeInstanceOf(CapturingNativePeerConnection)
            const close = vi.spyOn(raw, 'close')
            const listener = vi.fn()
            peer.onicecandidate = listener
            peer.onconnectionstatechange = listener
            peer.oniceconnectionstatechange = listener
            peer.onicegatheringstatechange = listener
            peer.ondatachannel = listener
            expect(raw.onicecandidate).toBeTypeOf('function')
            peer.close()
            peer.close()
            expect(close).toHaveBeenCalledOnce()
            expect(raw).toMatchObject({
              onicecandidate: null,
              onconnectionstatechange: null,
              oniceconnectionstatechange: null,
              onicegatheringstatechange: null,
              ondatachannel: null,
            })
            expect(peer.onicecandidate).toBeNull()
            expect(peer.connectionState).toBe('closed')
          } else {
            expect(helperCreate).not.toHaveBeenCalled()
            expect(CapturingWeriftPeerConnection.instances[0]?.constructor).toBe(CapturingWeriftPeerConnection)
          }
        } finally {
          if (previousBackend === undefined) delete process.env.DSH_REMOTE_WEBRTC_BACKEND
          else process.env.DSH_REMOTE_WEBRTC_BACKEND = previousBackend
          if (previousElectronRunAsNode === undefined) delete process.env.ELECTRON_RUN_AS_NODE
          else process.env.ELECTRON_RUN_AS_NODE = previousElectronRunAsNode
          platform.mockRestore()
          report.mockRestore()
          vi.doUnmock('../src/native-rtc-helper.js')
          vi.doUnmock('@roamhq/wrtc')
          vi.doUnmock('werift')
          vi.resetModules()
        }
      },
    })))
  })

  it('resolves native dependencies from a symlinked plugin physical path', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-remote-rtc-'))
    try {
      const physical = join(directory, 'physical')
      const surfaced = join(directory, 'surfaced')
      const entry = join(physical, 'dist', 'index.js')
      mkdirSync(join(physical, 'dist'), { recursive: true })
      writeFileSync(entry, '')
      symlinkSync(physical, surfaced, process.platform === 'win32' ? 'junction' : 'dir')

      expect(resolveNativeRtcRequireFrom(pathToFileURL(join(surfaced, 'dist', 'index.js')).href))
        .toBe(realpathSync(entry))
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('keeps physical IPv4 candidates instead of pinning to a single enumerated address', () => {
    expect(detectHostIpv4Candidates({
      bridge0: [ipv4('192.168.64.1')],
      utun4: [ipv4('10.251.1.1')],
      utun5: [ipv4('100.64.0.8')],
      en7: [ipv4('192.168.50.10')],
    })).toEqual(['192.168.50.10'])

    expect(detectHostIpv4Candidates({
      en7: [ipv4('192.168.50.10')],
      en0: [ipv4('192.168.75.58')],
      eth0: [ipv4('10.0.0.7')],
    })).toEqual(['10.0.0.7', '192.168.75.58', '192.168.50.10'])

    expect(detectHostIpv4Candidates({
      en7: [ipv4('192.168.50.10')],
      en0: [ipv4('192.168.75.58')],
      eth0: [ipv4('10.0.0.7')],
    }, ['192.168.50.10'])).toEqual(['192.168.50.10', '10.0.0.7', '192.168.75.58'])
  })

  it('ignores proxy TUN route preferences while retaining physical LAN candidates (#341)', () => {
    for (const name of ['FlClash', 'Mihomo', 'Clash', 'Meta', 'sing-box', 'tailscale0', 'zerotier', 'ztabcdef', 'wg0', 'wintun', 'ProtonVPN', 'Surge']) {
      expect(detectHostIpv4Candidates({
        [name]: [ipv4('10.99.0.1')],
        wlan0: [ipv4('192.168.31.238')],
      }, ['10.99.0.1'])).toEqual(['192.168.31.238'])
    }
    expect(detectHostIpv4Candidates({
      unknownProxy: [ipv4('198.18.0.1'), ipv4('198.19.255.254')],
      wlan0: [ipv4('192.168.31.238')],
    }, ['198.18.0.1'])).toEqual(['192.168.31.238'])
  })

  it('offers CGNAT IPv4 only on recognized Tailscale interfaces', () => {
    const scenarios = [
      { name: 'Linux Tailscale', interfaces: { tailscale0: [ipv4('100.64.0.8')] }, expected: ['100.64.0.8'] },
      { name: 'Windows Tailscale', interfaces: { Tailscale: [ipv4('100.64.0.8')] }, expected: ['100.64.0.8'] },
      {
        name: 'macOS Tailscale',
        interfaces: { utun5: [ipv4('100.64.0.8'), ipv4('10.0.0.1'), ipv6('fd7a:115c:a1e0::8')] },
        expected: ['100.64.0.8'],
      },
      {
        name: 'unrecognized tunnel and carrier CGNAT',
        interfaces: { utun5: [ipv4('100.64.0.8'), ipv6('fd00::8')], eth0: [ipv4('100.64.0.9')] },
        expected: [],
      },
    ]
    for (const { name, interfaces, expected } of scenarios) {
      expect(detectHostIpv4Candidates({ ...interfaces, en0: [ipv4('192.168.50.10')] }), name)
        .toEqual(['192.168.50.10', ...expected])
    }
  })

  it('filters virtual Host candidates while preserving TURN fallback candidates', () => {
    const allowed = new Set(['192.168.50.10'])

    expect(shouldAdvertiseCandidate({
      candidate: 'candidate:1 1 udp 2130706431 192.168.50.10 5000 typ host generation 0',
    }, allowed)).toBe(true)
    expect(shouldAdvertiseCandidate({
      candidate: 'candidate:2 1 udp 2130706431 192.168.64.1 5001 typ host generation 0',
    }, allowed)).toBe(false)
    expect(shouldAdvertiseCandidate({
      candidate: 'candidate:3 1 udp 1694498815 203.0.113.8 5002 typ srflx raddr 192.168.50.10 rport 5000',
    }, allowed)).toBe(true)
    expect(shouldAdvertiseCandidate({
      candidate: 'candidate:4 1 udp 1694498815 203.0.113.9 5003 typ srflx raddr 192.168.64.1 rport 5001',
    }, allowed)).toBe(false)
    expect(shouldAdvertiseCandidate({
      candidate: 'candidate:5 1 udp 16777215 198.51.100.5 5004 typ relay raddr 0.0.0.0 rport 0',
    }, allowed)).toBe(true)
  })

  it('keeps the Hyper-V external switch uplink and still filters its internal switches (#993)', () => {
    expect(detectHostIpv4Candidates({
      'vEthernet (External Switch)': [ipv4('192.168.50.21')],
      'vEthernet (WSL)': [ipv4('172.29.48.1')],
      'vEthernet (WSL (Hyper-V firewall))': [ipv4('172.24.176.1')],
      'vEthernet (Default Switch)': [ipv4('172.20.16.1')],
    })).toEqual(['192.168.50.21'])

    const blocked = detectBlockedHostAddresses({
      'vEthernet (External Switch)': [ipv4('192.168.50.21')],
      'vEthernet (WSL)': [ipv4('172.29.48.1')],
    })
    expect(blocked.has('192.168.50.21')).toBe(false)
    expect(blocked.has('172.29.48.1')).toBe(true)

    expect(detectHostIpv4Candidates({
      veth0a1b2c3: [ipv4('10.88.0.2')],
      vetha1b2c3d: [ipv4('10.89.0.2')],
      eth0: [ipv4('192.168.50.10')],
    })).toEqual(['192.168.50.10'])
  })

  it('requires a matching route for custom Hyper-V names without overriding internal switches', async () => {
    const ip = '192.168.50.21'
    const other = '192.168.50.22'
    await runScenarios([
      { name: 'Native LAN', routed: true, allowed: true },
      { name: 'Lab', routed: false, allowed: false },
      { name: 'Lab', routed: true, allowed: true },
      { name: 'Internal Switch', routed: true, allowed: false },
      { name: 'NAT', routed: true, allowed: false },
      { name: 'WSL (Hyper-V firewall)', routed: true, allowed: false },
      { name: 'Default Switch', routed: true, allowed: false },
    ].map(({ name, routed, allowed }) => ({
      name: `${name} routed=${routed}`,
      run() {
        const interfaces = { [`vEthernet (${name})`]: [ipv4(ip), ipv4(other)] }
        const routes = routed ? [ip] : []
        expect(detectHostIpv4Candidates(interfaces, routes)).toEqual(allowed ? [ip] : [])
        expect(detectBlockedHostAddresses(interfaces, routes)).toEqual(new Set(allowed ? [other] : [ip, other]))
      },
    })))
  })

  it('parses Windows active IPv4 default-gateway interfaces across locales while ignoring TUN and persistent routes (#1165)', async () => {
    const englishOutput = [
      '===========================================================================',
      'Interface List',
      ' 15...00 15 5d 01 02 03 ......Hyper-V Virtual Ethernet Adapter #2',
      '===========================================================================',
      '',
      'IPv4 Route Table',
      '===========================================================================',
      'Active Routes:',
      'Network Destination        Netmask          Gateway       Interface  Metric',
      '          0.0.0.0          0.0.0.0     192.168.50.1    192.168.50.21     25',
      '          0.0.0.0          0.0.0.0         On-link       198.18.0.1      5',
      '          0.0.0.0          0.0.0.0       198.18.0.2      198.18.0.1      6',
      '          0.0.0.0          0.0.0.0       100.64.0.1      100.64.0.8     10',
      '          0.0.0.0          0.0.0.0    192.168.50.21   192.168.50.21     15',
      '          0.0.0.0          0.0.0.0        127.0.0.1       127.0.0.1    331',
      '          0.0.0.0          0.0.0.0      169.254.0.1     169.254.1.2     50',
      '     172.24.176.0    255.255.240.0         On-link     172.24.176.1    256',
      '===========================================================================',
      'Persistent Routes:',
      '  Network Address          Netmask  Gateway Address  Metric',
      '          0.0.0.0          0.0.0.0     192.168.99.1  Default',
      '          0.0.0.0          0.0.0.0     192.168.99.1    192.168.99.2     1',
      '===========================================================================',
    ].join('\r\n')

    const chineseMojibakeOutput = [
      '===========================================================================',
      '\ufffd\u043f\ufffd',
      '===========================================================================',
      'IPv4 \u8def\u7531\u8868',
      '===========================================================================',
      '\u6d3b\u52a8\u8def\u7531:',
      '          0.0.0.0          0.0.0.0      192.168.1.1     192.168.1.10     35',
      '          0.0.0.0          0.0.0.0     192.168.50.1    192.168.50.21     25',
      '          0.0.0.0          0.0.0.0     192.168.50.2    192.168.50.21     45',
      '          0.0.0.0          0.0.0.0        \u5728\u94fe\u8def\u4e0a       198.18.0.1      5',
      '          0.0.0.0          0.0.0.0       En vinculo     192.168.88.1     10',
      '    192.168.137.0    255.255.255.0        \u5728\u94fe\u8def\u4e0a    192.168.137.1    281',
      '===========================================================================',
      '\u6c38\u4e45\u8def\u7531:',
      '          0.0.0.0          0.0.0.0     10.200.0.1       1',
      '===========================================================================',
    ].join('\n')

    await runScenarios([
      { name: 'English route table with TUN and persistent routes', input: englishOutput, expected: ['192.168.50.21'] },
      { name: 'Chinese/mojibake multi-NIC route table sorted by lowest metric', input: chineseMojibakeOutput, expected: ['192.168.50.21', '192.168.1.10'] },
      { name: 'Empty output fails closed', input: '', expected: [] },
      { name: 'Persistent-only 4-column output fails closed', input: '0.0.0.0 0.0.0.0 192.168.1.1 1', expected: [] },
    ].map(({ name, input, expected }) => ({
      name,
      run() {
        expect(parseWindowsIpv4DefaultGatewayInterfaces(input)).toEqual(expected)
      },
    })))
  })

  it('distinguishes localized external vs internal Hyper-V switches via gateway routes across multi-NIC and TUN setups (#1165)', async () => {
    await runScenarios([
      {
        name: 'localized external switch sole uplink under Mihomo TUN keeps IPv4 and IPv6',
        interfaces: {
          'vEthernet (外部交换机)': [ipv4('192.168.50.21'), ipv6('240e:1234::21'), ipv6('fe80::21')],
          Mihomo: [ipv4('198.18.0.1'), ipv6('fd00:99::1')],
          'vEthernet (WSL)': [ipv4('172.24.176.1')],
        },
        routed: ['192.168.50.21'],
        expectedIpv4: ['192.168.50.21'],
        expectedIpv6: ['240e:1234::21'],
        mustAllowBlockedCheck: ['192.168.50.21', '240e:1234::21'],
        mustBlock: ['198.18.0.1', 'fd00:99::1', '172.24.176.1'],
      },
      {
        name: 'localized internal switch without gateway is strictly blocked even when sole adapter',
        interfaces: {
          'vEthernet (内部交换机)': [ipv4('192.168.137.1'), ipv6('240e:1234::99')],
        },
        routed: [],
        expectedIpv4: [],
        expectedIpv6: [],
        mustAllowBlockedCheck: [],
        mustBlock: ['192.168.137.1', '240e:1234::99'],
      },
      {
        name: 'multi-NIC Wi-Fi + localized external switch + localized internal switch + WSL',
        interfaces: {
          'Wi-Fi': [ipv4('192.168.1.10'), ipv6('240e:1234::10')],
          'vEthernet (外部交换机)': [ipv4('192.168.50.21'), ipv6('240e:1234::21')],
          'vEthernet (内部交换机)': [ipv4('10.10.0.1'), ipv6('240e:1234::55')],
          'vEthernet (WSL)': [ipv4('172.24.176.1')],
        },
        routed: ['192.168.50.21', '192.168.1.10'],
        expectedIpv4: ['192.168.1.10', '192.168.50.21'],
        expectedIpv6: ['240e:1234::10', '240e:1234::21'],
        mustAllowBlockedCheck: ['192.168.50.21', '192.168.1.10', '240e:1234::21', '240e:1234::10'],
        mustBlock: ['10.10.0.1', '240e:1234::55', '172.24.176.1'],
      },
      {
        name: 'multi-NIC Ethernet + secondary External Switch without default gateway preserves both',
        interfaces: {
          Ethernet: [ipv4('192.168.1.10')],
          'vEthernet (External Switch)': [ipv4('192.168.50.21')],
          'vEthernet (Default Switch)': [ipv4('172.20.16.1')],
        },
        routed: ['192.168.1.10'],
        expectedIpv4: ['192.168.1.10', '192.168.50.21'],
        expectedIpv6: [],
        mustAllowBlockedCheck: ['192.168.1.10', '192.168.50.21'],
        mustBlock: ['172.20.16.1'],
      },
      {
        name: 'sibling adapter with only APIPA/link-local/benchmark does not suppress gateway-verified external switch',
        interfaces: {
          'Ethernet 2': [ipv4('169.254.12.34'), ipv6('fe80::1234')],
          unknownProxy: [ipv4('198.18.0.1')],
          'vEthernet (物理网卡桥接)': [ipv4('192.168.50.21'), ipv6('240e:1234::21')],
        },
        routed: ['192.168.50.21'],
        expectedIpv4: ['192.168.50.21'],
        expectedIpv6: ['240e:1234::21'],
        mustAllowBlockedCheck: ['192.168.50.21', '240e:1234::21'],
        mustBlock: [],
        mustFilterCandidate: ['198.18.0.1'],
      },
      {
        name: 'named internal switches stay blocked even when present in routed list',
        interfaces: {
          'vEthernet (WSL)': [ipv4('172.24.176.1'), ipv6('240e:1234::88')],
          'vEthernet (Internal Switch)': [ipv4('10.0.5.1'), ipv6('240e:1234::89')],
        },
        routed: ['172.24.176.1', '10.0.5.1'],
        expectedIpv4: [],
        expectedIpv6: [],
        mustAllowBlockedCheck: [],
        mustBlock: ['172.24.176.1', '240e:1234::88', '10.0.5.1', '240e:1234::89'],
      },
    ].map(row => ({
      name: row.name,
      run() {
        expect(detectHostIpv4Candidates(row.interfaces, row.routed)).toEqual(row.expectedIpv4)
        expect(detectHostIpv6Candidates(row.interfaces, row.routed)).toEqual(row.expectedIpv6)
        const blocked = detectBlockedHostAddresses(row.interfaces, row.routed)
        for (const ip of row.mustAllowBlockedCheck) expect(blocked.has(ip)).toBe(false)
        for (const ip of row.mustBlock) expect(blocked.has(ip)).toBe(true)
        for (const ip of row.mustFilterCandidate ?? []) {
          expect(shouldAdvertiseFilteredLocalCandidate({
            candidate: `candidate:1 1 udp 2130706431 ${ip} 5000 typ host generation 0`,
          }, blocked)).toBe(false)
        }
      },
    })))
  })

  it('uses gateway route discovery in loadNodeRtcFactory and refreshes filtered candidates on DHCP IP change (#1165)', async () => {
    const allowedLine = 'candidate:1 1 udp 2130706431 192.168.50.21 5000 typ host generation 0'
    const allowedIpv6Line = 'candidate:2 1 udp 2130706431 240e:1234::21 5001 typ host generation 0'
    const internalSwitchLine = 'candidate:3 1 udp 2130706431 192.168.137.1 5002 typ host generation 0'
    const tunLine = 'candidate:4 1 udp 2130706431 198.18.0.1 5003 typ host generation 0'
    const updatedIpLine = 'candidate:5 1 udp 2130706431 10.20.30.40 5004 typ host generation 0'

    const sdp = (lines: string[]) => ['v=0', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', ...lines.map(l => `a=${l}`)].join('\r\n')

    const makeRawFactory = (lines: () => string[]): RtcPeerConnectionFactory => ({
      create() {
        const pc: RtcPeerConnection = {
          connectionState: 'new',
          iceConnectionState: 'new',
          iceGatheringState: 'new',
          signalingState: 'stable',
          onconnectionstatechange: null,
          oniceconnectionstatechange: null,
          onicegatheringstatechange: null,
          onicecandidate: null,
          ondatachannel: null,
          createDataChannel() { throw new Error('not used') },
          async createOffer() { return { type: 'offer', sdp: sdp(lines()) } },
          async createAnswer() { return { type: 'answer', sdp: sdp(lines()) } },
          async setLocalDescription() {},
          async setRemoteDescription() {},
          async addIceCandidate() {},
          async getStats() { return [] },
          close() {},
        }
        return pc
      },
    })

    // 1. loadNodeRtcFactory resolves localized external switch via gateway detector without routeTargets
    const prevBackend = process.env.DSH_REMOTE_WEBRTC_BACKEND
    process.env.DSH_REMOTE_WEBRTC_BACKEND = 'werift'
    vi.resetModules()
    CapturingWeriftPeerConnection.configs = []
    CapturingWeriftPeerConnection.instances = []
    vi.doMock('werift', () => ({ RTCPeerConnection: CapturingWeriftPeerConnection }))
    try {
      const { loadNodeRtcFactory: loadFreshFactory } = await import('../src/werift-rtc.js')
      const gatewayProbe = vi.fn(async () => ['192.168.50.21'])
      const factory = await loadFreshFactory({
        interfaces: {
          'vEthernet (外部交换机)': [ipv4('192.168.50.21'), ipv6('240e:1234::21')],
          'vEthernet (内部交换机)': [ipv4('192.168.137.1')],
          Mihomo: [ipv4('198.18.0.1')],
        },
        detectGatewayHostIpv4Candidates: gatewayProbe,
      })
      expect(gatewayProbe).toHaveBeenCalledOnce()
      expect(factory).toBeDefined()
      factory!.create({ iceServers: [] })
      const weriftConfig = CapturingWeriftPeerConnection.configs[0] as { iceAdditionalHostAddresses?: string[]; iceUseIpv6?: boolean }
      expect(weriftConfig.iceAdditionalHostAddresses).toEqual(['192.168.50.21', '240e:1234::21'])
      expect(weriftConfig.iceUseIpv6).toBe(true)
    } finally {
      if (prevBackend === undefined) delete process.env.DSH_REMOTE_WEBRTC_BACKEND
      else process.env.DSH_REMOTE_WEBRTC_BACKEND = prevBackend
      vi.doUnmock('werift')
      vi.resetModules()
    }

    // 2. Real werift backend refreshes internal candidates, pair filter, IPv6 flag, and outer filter across
    //    DHCP IP change, gateway changes with unchanged IP (TTL), probe timeout recovery, and late Hyper-V switch.
    await runScenarios([
      { name: 'werift DHCP IP change refreshes internal candidates, pair filter, and ICE forwarding' },
      { name: 'unchanged IP refreshes after TTL when default gateway is removed and restored' },
      { name: 'first route probe timeout recovers after bounded failure retry' },
      { name: 'late-appearing Hyper-V external switch after Host initialization is discovered automatically' },
      { name: 'native helper fallback to werift uses the latest refreshed route snapshot' },
      { name: 'concurrent in-flight probe for signature A is not reused when interfaces change to signature B' },
      { name: 'non-Hyper-V Windows multi-NIC host preserves baseline werift UDP route priority' },
    ].map(({ name }) => ({
      name,
      run: async () => {
        const prev = process.env.DSH_REMOTE_WEBRTC_BACKEND
        const isNativeFallback = name.startsWith('native helper fallback')
        const isConcurrentSignature = name.startsWith('concurrent in-flight probe')
        const isNonHyperVMultiNic = name.startsWith('non-Hyper-V Windows multi-NIC')
        if (isNativeFallback) delete process.env.DSH_REMOTE_WEBRTC_BACKEND
        else process.env.DSH_REMOTE_WEBRTC_BACKEND = 'werift'

        let helperDisabled = false
        let udpRouteProbeCalls = 0
        const platformSpy = isNonHyperVMultiNic ? vi.spyOn(process, 'platform', 'get').mockReturnValue('win32') : undefined
        const nativeRawInstances: Array<{ createOffer: () => Promise<RtcSessionDescriptionInit> }> = []
        CapturingWeriftPeerConnection.configs = []
        CapturingWeriftPeerConnection.instances = []
        vi.resetModules()
        vi.doMock('werift', () => ({ RTCPeerConnection: CapturingWeriftPeerConnection }))
        if (isNonHyperVMultiNic) {
          vi.doMock('node:dgram', () => ({
            createSocket: () => ({
              once: () => undefined,
              off: () => undefined,
              connect: (_port: number, _host: string, cb?: () => void) => {
                udpRouteProbeCalls += 1
                cb?.()
              },
              address: () => ({ address: '192.168.1.50', family: 'IPv4', port: 54321 }),
              close: () => undefined,
            }),
          }))
        }
        if (isNativeFallback) {
          vi.doMock('../src/native-rtc-helper.js', () => ({
            loadExternalNativeRtcFactory: vi.fn(async () => ({
              create() {
                const inst = {
                  connectionState: 'new',
                  iceConnectionState: 'new',
                  iceGatheringState: 'new',
                  signalingState: 'stable',
                  onconnectionstatechange: null,
                  oniceconnectionstatechange: null,
                  onicegatheringstatechange: null,
                  onicecandidate: null,
                  ondatachannel: null,
                  createDataChannel() { throw new Error('not used') },
                  async createOffer() { return { type: 'offer' as const, sdp: 'v=0' } },
                  async createAnswer() { return { type: 'answer' as const, sdp: 'v=0' } },
                  async setLocalDescription() {},
                  async setRemoteDescription() {},
                  async addIceCandidate() {},
                  async getStats() { return [] },
                  close() {},
                }
                nativeRawInstances.push(inst)
                return inst as unknown as RtcPeerConnection
              },
            })),
            isExternalNativeRtcDisabled: () => helperDisabled,
            externalNativeRtcFailureReason: () => 'helper-crashed',
          }))
        }

        try {
          const { loadNodeRtcFactory: loadFreshFactory } = await import('../src/werift-rtc.js')
          let nowMs = 1_000
          let currentInterfaces: NodeJS.Dict<NetworkInterfaceInfo[] | undefined> = name.startsWith('late-appearing')
            ? { Ethernet: [ipv4('192.168.1.10')] }
            : isNonHyperVMultiNic
              ? {
                  eth0: [ipv4('192.168.1.10')],
                  'Wi-Fi': [ipv4('192.168.1.50')],
                }
              : {
                  'vEthernet (外部交换机)': [ipv4('192.168.50.21'), ipv6('240e:1234::21')],
                  'vEthernet (内部交换机)': [ipv4('192.168.137.1')],
                  Mihomo: [ipv4('198.18.0.1')],
                }

          let probeCalls = 0
          let gatewayResult: { kind: 'ok'; ips: string[] } | { kind: 'throw' } =
            name.startsWith('first route probe timeout')
              ? { kind: 'throw' }
              : { kind: 'ok', ips: ['192.168.50.21'] }
          const pendingDeferredProbes: Array<(ips: string[]) => void> = []
          let deferProbes = false

          const gatewayProbe = vi.fn(async () => {
            probeCalls += 1
            if (deferProbes) {
              return await new Promise<string[]>(resolve => { pendingDeferredProbes.push(resolve) })
            }
            if (gatewayResult.kind === 'throw') throw new Error('route.exe timeout')
            return gatewayResult.ips
          })

          const factory = await loadFreshFactory({
            readInterfaces: () => currentInterfaces,
            detectGatewayHostIpv4Candidates: gatewayProbe,
            ...(isNonHyperVMultiNic ? { routeTargets: ['https://server.example'] } : {}),
            routeCacheTtlMs: 30_000,
            routeFailureRetryMs: 2_000,
            now: () => nowMs,
          })
          expect(factory).toBeDefined()

          type WeriftCapturedConfig = {
            iceAdditionalHostAddresses?: string[]
            iceUseIpv6?: boolean
            iceFilterCandidatePair?: (pair: { localCandidate?: { type?: string; host?: string } }) => boolean
          }

          if (name.startsWith('werift DHCP IP change')) {
            expect(probeCalls).toBe(1)
            const pc1 = factory!.create({ iceServers: [] })
            await pc1.createOffer()
            const cfg1 = CapturingWeriftPeerConnection.configs.at(-1) as WeriftCapturedConfig
            expect(cfg1.iceAdditionalHostAddresses).toEqual(['192.168.50.21', '240e:1234::21'])
            expect(cfg1.iceUseIpv6).toBe(true)
            expect(cfg1.iceFilterCandidatePair?.({ localCandidate: { type: 'host', host: '192.168.50.21' } })).toBe(true)

            // DHCP updates Hyper-V IPv4 + IPv6 immediately without waiting for TTL
            currentInterfaces = {
              'vEthernet (外部交换机)': [ipv4('10.20.30.40'), ipv6('240e:1234::40')],
              'vEthernet (内部交换机)': [ipv4('192.168.137.1')],
              Mihomo: [ipv4('198.18.0.1')],
            }
            gatewayResult = { kind: 'ok', ips: ['10.20.30.40'] }

            const pc2 = factory!.create({ iceServers: [] })
            const emitted: Array<string | null> = []
            pc2.onicecandidate = event => emitted.push(event.candidate?.candidate ?? null)
            await pc2.createOffer()
            expect(probeCalls).toBe(2)

            const cfg2 = CapturingWeriftPeerConnection.configs.at(-1) as WeriftCapturedConfig
            const raw2 = CapturingWeriftPeerConnection.instances.at(-1)!
            expect(cfg2.iceAdditionalHostAddresses).toEqual(['10.20.30.40', '240e:1234::40'])
            expect(cfg2.iceUseIpv6).toBe(true)
            expect(cfg2.iceFilterCandidatePair?.({ localCandidate: { type: 'host', host: '10.20.30.40' } })).toBe(true)
            expect(cfg2.iceFilterCandidatePair?.({ localCandidate: { type: 'host', host: '192.168.50.21' } })).toBe(false)
            expect(cfg2.iceFilterCandidatePair?.({ localCandidate: { type: 'host', host: '192.168.137.1' } })).toBe(false)

            raw2.onicecandidate?.({ candidate: { toJSON: () => ({ candidate: updatedIpLine }) } })
            raw2.onicecandidate?.({ candidate: { toJSON: () => ({ candidate: allowedLine }) } })
            raw2.onicecandidate?.({ candidate: { toJSON: () => ({ candidate: internalSwitchLine }) } })
            expect(emitted).toEqual([updatedIpLine])
          } else if (name.startsWith('unchanged IP refreshes after TTL')) {
            expect(probeCalls).toBe(1)
            // Gateway disappears while IP stays unchanged: cached within 30s TTL
            gatewayResult = { kind: 'ok', ips: [] }
            nowMs += 10_000
            const pcCached = factory!.create({ iceServers: [] })
            await pcCached.createOffer()
            expect(probeCalls).toBe(1)
            expect((CapturingWeriftPeerConnection.configs.at(-1) as WeriftCapturedConfig).iceAdditionalHostAddresses)
              .toEqual(['192.168.50.21', '240e:1234::21'])

            // Past 30s TTL: re-probes and revokes unrouted switch
            nowMs += 25_000
            const pcRevoked = factory!.create({ iceServers: [] })
            await pcRevoked.createOffer()
            expect(probeCalls).toBe(2)
            const cfgRevoked = CapturingWeriftPeerConnection.configs.at(-1) as WeriftCapturedConfig
            expect(cfgRevoked.iceAdditionalHostAddresses).toBeUndefined()
            expect(cfgRevoked.iceUseIpv6).toBe(false)

            // Gateway returns: recovers after short 2s retry window
            gatewayResult = { kind: 'ok', ips: ['192.168.50.21'] }
            nowMs += 2_500
            const pcRestored = factory!.create({ iceServers: [] })
            await pcRestored.createOffer()
            expect(probeCalls).toBe(3)
            const cfgRestored = CapturingWeriftPeerConnection.configs.at(-1) as WeriftCapturedConfig
            expect(cfgRestored.iceAdditionalHostAddresses).toEqual(['192.168.50.21', '240e:1234::21'])
            expect(cfgRestored.iceUseIpv6).toBe(true)
          } else if (name.startsWith('first route probe timeout')) {
            expect(probeCalls).toBe(1)
            const pc1 = factory!.create({ iceServers: [] })
            await pc1.createOffer()
            expect((CapturingWeriftPeerConnection.configs.at(-1) as WeriftCapturedConfig).iceAdditionalHostAddresses)
              .toBeUndefined()

            // Within 2s retry cooldown: bounded, does not immediately re-probe
            gatewayResult = { kind: 'ok', ips: ['192.168.50.21'] }
            nowMs += 500
            const pcCooldown = factory!.create({ iceServers: [] })
            await pcCooldown.createOffer()
            expect(probeCalls).toBe(1)

            // Past 2s retry cooldown: recovers cleanly
            nowMs += 2_000
            const pcRecovered = factory!.create({ iceServers: [] })
            await pcRecovered.createOffer()
            expect(probeCalls).toBe(2)
            const cfgRecovered = CapturingWeriftPeerConnection.configs.at(-1) as WeriftCapturedConfig
            expect(cfgRecovered.iceAdditionalHostAddresses).toEqual(['192.168.50.21', '240e:1234::21'])
            expect(cfgRecovered.iceFilterCandidatePair?.({ localCandidate: { type: 'host', host: '192.168.50.21' } })).toBe(true)
          } else if (name.startsWith('late-appearing Hyper-V')) {
            // No Hyper-V switch at startup: zero gateway probes
            expect(probeCalls).toBe(0)
            const pc1 = factory!.create({ iceServers: [] })
            await pc1.createOffer()
            expect(probeCalls).toBe(0)

            // Hyper-V external switch appears later
            currentInterfaces = {
              Ethernet: [ipv4('192.168.1.10')],
              'vEthernet (外部交换机)': [ipv4('192.168.50.21'), ipv6('240e:1234::21')],
            }
            const pc2 = factory!.create({ iceServers: [] })
            await pc2.createOffer()
            expect(probeCalls).toBe(1)
            const cfg2 = CapturingWeriftPeerConnection.configs.at(-1) as WeriftCapturedConfig
            expect(cfg2.iceAdditionalHostAddresses).toEqual(['192.168.50.21', '192.168.1.10', '240e:1234::21'])
            expect(cfg2.iceUseIpv6).toBe(true)
          } else if (isConcurrentSignature) {
            expect(probeCalls).toBe(1)
            deferProbes = true

            // Connection 1 sees signature A (10.10.10.1) and starts probe A (remains in flight)
            currentInterfaces = {
              'vEthernet (外部交换机)': [ipv4('10.10.10.1')],
              'vEthernet (内部交换机)': [ipv4('192.168.137.1')],
            }
            const pcA = factory!.create({ iceServers: [] })
            const offerA = pcA.createOffer()
            expect(probeCalls).toBe(2)
            expect(pendingDeferredProbes).toHaveLength(1)

            // Before probe A resolves, DHCP switches to signature B (10.20.30.40) and Connection 2 connects
            currentInterfaces = {
              'vEthernet (外部交换机)': [ipv4('10.20.30.40')],
              'vEthernet (内部交换机)': [ipv4('192.168.137.1')],
            }
            const pcB = factory!.create({ iceServers: [] })
            const offerB = pcB.createOffer()
            expect(probeCalls).toBe(3)
            expect(pendingDeferredProbes).toHaveLength(2)

            // Probe B resolves FIRST with 10.20.30.40
            pendingDeferredProbes[1]!(['10.20.30.40'])
            await offerB
            const cfgB = CapturingWeriftPeerConnection.configs.at(-1) as WeriftCapturedConfig
            expect(cfgB.iceAdditionalHostAddresses).toEqual(['10.20.30.40'])
            expect(cfgB.iceFilterCandidatePair?.({ localCandidate: { type: 'host', host: '10.20.30.40' } })).toBe(true)
            expect(cfgB.iceFilterCandidatePair?.({ localCandidate: { type: 'host', host: '10.10.10.1' } })).toBe(false)

            // Late probe A resolves AFTER probe B — must not clobber signature B's cached routes
            pendingDeferredProbes[0]!(['10.10.10.1'])
            await offerA

            deferProbes = false
            const pcC = factory!.create({ iceServers: [] })
            await pcC.createOffer()
            expect(probeCalls).toBe(3)
            const cfgC = CapturingWeriftPeerConnection.configs.at(-1) as WeriftCapturedConfig
            expect(cfgC.iceAdditionalHostAddresses).toEqual(['10.20.30.40'])
          } else if (isNonHyperVMultiNic) {
            expect(probeCalls).toBe(0)
            expect(udpRouteProbeCalls).toBe(1)
            const pc = factory!.create({ iceServers: [] })
            await pc.createOffer()
            const cfg = CapturingWeriftPeerConnection.configs.at(-1) as WeriftCapturedConfig
            // Wi-Fi (192.168.1.50) matched the UDP route probe so it must sort ahead of eth0 (192.168.1.10)
            expect(cfg.iceAdditionalHostAddresses).toEqual(['192.168.1.50', '192.168.1.10'])
          } else {
            // Native helper initially active; DHCP changes IP before helper crashes and falls back to werift
            expect(probeCalls).toBe(1)
            const pcNative = factory!.create({ iceServers: [] })
            await pcNative.createOffer()
            expect(nativeRawInstances).toHaveLength(1)
            expect(CapturingWeriftPeerConnection.configs).toHaveLength(0)

            currentInterfaces = {
              'vEthernet (外部交换机)': [ipv4('10.20.30.40'), ipv6('240e:1234::40')],
              'vEthernet (内部交换机)': [ipv4('192.168.137.1')],
            }
            gatewayResult = { kind: 'ok', ips: ['10.20.30.40'] }
            helperDisabled = true

            const pcFallback = factory!.create({ iceServers: [] })
            await pcFallback.createOffer()
            expect(probeCalls).toBe(2)
            expect(CapturingWeriftPeerConnection.configs).toHaveLength(1)
            const cfgFallback = CapturingWeriftPeerConnection.configs[0] as WeriftCapturedConfig
            expect(cfgFallback.iceAdditionalHostAddresses).toEqual(['10.20.30.40', '240e:1234::40'])
            expect(cfgFallback.iceUseIpv6).toBe(true)
            expect(cfgFallback.iceFilterCandidatePair?.({ localCandidate: { type: 'host', host: '10.20.30.40' } })).toBe(true)
            expect(cfgFallback.iceFilterCandidatePair?.({ localCandidate: { type: 'host', host: '192.168.50.21' } })).toBe(false)
          }
        } finally {
          platformSpy?.mockRestore()
          if (prev === undefined) delete process.env.DSH_REMOTE_WEBRTC_BACKEND
          else process.env.DSH_REMOTE_WEBRTC_BACKEND = prev
          vi.doUnmock('werift')
          if (isNonHyperVMultiNic) vi.doUnmock('node:dgram')
          if (isNativeFallback) vi.doUnmock('../src/native-rtc-helper.js')
          vi.resetModules()
        }
      },
    })))

    // 3. Direct wrapLocalCandidateFilterFactory refresh callback compatibility
    let currentRoutes = ['192.168.50.21']
    const interfaces = {
      'vEthernet (外部交换机)': [ipv4('192.168.50.21'), ipv4('10.20.30.40')],
      'vEthernet (内部交换机)': [ipv4('192.168.137.1')],
      Mihomo: [ipv4('198.18.0.1')],
    }
    const filteredFactory = wrapLocalCandidateFilterFactory(
      makeRawFactory(() => [allowedLine, allowedIpv6Line, internalSwitchLine, tunLine, updatedIpLine]),
      {
        interfaces,
        preferredHostIpv4Candidates: currentRoutes,
        refreshPreferredHostIpv4Candidates: async () => currentRoutes,
      },
    )
    const pc1 = filteredFactory.create({ iceServers: [] })
    expect((await pc1.createOffer()).sdp).toBe(sdp([allowedLine, allowedIpv6Line]))

    currentRoutes = ['10.20.30.40']
    const pc2 = filteredFactory.create({ iceServers: [] })
    expect((await pc2.createAnswer()).sdp).toBe(sdp([allowedIpv6Line, updatedIpLine]))
  })

  it('orders TURN urls for werift so TCP/TLS is not hidden behind UDP', () => {
    expect(orderIceServersForWerift([{
      urls: [
        'turn:turn.example.test:3479?transport=udp',
        'turns:turn.example.test:5349?transport=tcp',
        'stun:turn.example.test:3479',
        'turn:turn.example.test:3479?transport=tcp',
      ],
      username: 'user',
      credential: 'secret',
    }])).toEqual([{
      urls: [
        'stun:turn.example.test:3479',
        'turn:turn.example.test:3479?transport=tcp',
        'turns:turn.example.test:5349?transport=tcp',
        'turn:turn.example.test:3479?transport=udp',
      ],
      username: 'user',
      credential: 'secret',
    }])
  })

  it('passes empty and TURN-only iceServers to werift without injecting a default STUN server (#965)', () => {
    CapturingWeriftPeerConnection.configs = []
    const factory = buildWeriftFactory(
      { RTCPeerConnection: CapturingWeriftPeerConnection },
      { interfaces: { en7: [ipv4('192.168.50.10')] } },
    )

    factory.create({ iceServers: [] })
    factory.create({
      iceServers: [{
        urls: 'turn:turn.example.test:3479?transport=udp',
        username: 'user',
        credential: 'secret',
      }],
    })

    const configs = CapturingWeriftPeerConnection.configs as Array<{
      iceServers?: Array<{ urls: string | string[] }>
    }>
    // The plugin layer must not add any STUN server of its own: an empty
    // list stays empty (host candidates only) and a TURN-only list stays
    // TURN-only. werift's built-in default STUN fallback is removed by
    // patches/werift@0.26.0.patch; see #965.
    expect(configs[0]?.iceServers).toEqual([])
    expect(configs[1]?.iceServers).toEqual([{
      urls: 'turn:turn.example.test:3479?transport=udp',
      username: 'user',
      credential: 'secret',
    }])
    expect(JSON.stringify(configs)).not.toContain('stun.l.google.com')
  })

  it('configures werift to let real interfaces race while blocking bad host pairs', () => {
    CapturingWeriftPeerConnection.configs = []
    CapturingWeriftPeerConnection.instances = []
    const diagnostics: unknown[] = []
    const factory = buildWeriftFactory({
      RTCPeerConnection: CapturingWeriftPeerConnection,
    }, {
      interfaces: {
        bridge0: [ipv4('192.168.64.1')],
        en7: [ipv4('192.168.50.10')],
        tailscale0: [ipv4('100.64.0.8')],
      },
    })

    const pc = factory.create({
      iceServers: [{ urls: 'stun:stun.example.test:3478' }],
      onDiagnostic: event => diagnostics.push(event),
    })
    const config = CapturingWeriftPeerConnection.configs[0] as {
      iceAdditionalHostAddresses?: string[]
      iceFilterCandidatePair?: (pair: { localCandidate?: { type?: string; host?: string; relatedAddress?: string } }) => boolean
      iceInterfaceAddresses?: { udp4?: string }
      iceUseIpv4?: boolean
      iceUseIpv6?: boolean
      iceUseLinkLocalAddress?: boolean
    }

    expect(config.iceUseIpv4).toBe(true)
    expect(config.iceUseIpv6).toBe(false)
    expect(config.iceUseLinkLocalAddress).toBe(false)
    expect(config.iceInterfaceAddresses).toBeUndefined()
    expect(config.iceAdditionalHostAddresses).toEqual(['192.168.50.10', '100.64.0.8'])
    expect(config.iceFilterCandidatePair?.({ localCandidate: { type: 'host', host: '192.168.50.10' } })).toBe(true)
    expect(config.iceFilterCandidatePair?.({ localCandidate: { type: 'host', host: '100.64.0.8' } })).toBe(true)
    expect(config.iceFilterCandidatePair?.({ localCandidate: { type: 'host', host: '192.168.64.1' } })).toBe(false)
    expect(config.iceFilterCandidatePair?.({ localCandidate: { type: 'relay', host: '198.51.100.5' } })).toBe(true)

    const advertise = vi.fn()
    pc.onicecandidate = advertise
    const tailscaleCandidate = { candidate: 'candidate:1 1 udp 2130706431 100.64.0.8 5000 typ host generation 0' }
    CapturingWeriftPeerConnection.instances[0]!.onicecandidate?.({ candidate: { toJSON: () => tailscaleCandidate } })
    expect(advertise).toHaveBeenCalledWith({ candidate: tailscaleCandidate })
    CapturingWeriftPeerConnection.instances[0]!.onicecandidate?.({
      candidate: { toJSON: () => ({ candidate: 'candidate:2 1 udp 2130706431 192.168.64.1 5001 typ host generation 0' }) },
    })
    expect(diagnostics).toContainEqual({
      type: 'candidate-pair-filtered',
      localCandidate: {
        candidateType: 'host',
        addressFamily: 'ipv4',
        addressScope: 'private',
      },
      reason: 'local-host-not-allowed',
    })
    expect(diagnostics).toContainEqual({
      type: 'local-candidate-filtered',
      candidate: {
        candidateType: 'host',
        protocol: 'udp',
        addressFamily: 'ipv4',
        addressScope: 'private',
      },
      reason: 'local-host-not-allowed',
    })
  })

  it.each([
    { name: 'dual-stack Host', ipv4Available: true, globalIpv6Available: true },
    { name: 'IPv6-only Host', ipv4Available: false, globalIpv6Available: true },
    { name: 'Host without eligible IPv6', ipv4Available: true, globalIpv6Available: false },
  ])('filters candidate publication and pairing on a $name', ({ ipv4Available, globalIpv6Available }) => {
    const globalAddress = '240e:1234::1'
    const ipv4Address = '192.168.50.10'
    const factory = buildWeriftFactory({ RTCPeerConnection: CapturingWeriftPeerConnection }, {
      interfaces: {
        en0: [
          ...(ipv4Available ? [ipv4(ipv4Address)] : []),
          ...(globalIpv6Available ? [ipv6(globalAddress)] : []),
          ipv6('fe80::1'),
          ipv6('fd00::1'),
        ],
        utun0: [ipv6('240e:1234::2')],
      },
    })
    const pc = factory.create({})
    const config = CapturingWeriftPeerConnection.configs.at(-1) as {
      iceUseIpv6: boolean
      iceAdditionalHostAddresses: string[]
      iceFilterCandidatePair: (pair: { localCandidate: { type: string; host: string } }) => boolean
    }
    expect(config.iceUseIpv6).toBe(globalIpv6Available)
    expect(config.iceAdditionalHostAddresses).toEqual([
      ...(ipv4Available ? [ipv4Address] : []),
      ...(globalIpv6Available ? [globalAddress] : []),
    ])

    const advertise = vi.fn()
    pc.onicecandidate = advertise
    const raw = CapturingWeriftPeerConnection.instances.at(-1)!
    for (const { host, type, allowed } of [
      { host: ipv4Address, type: 'host', allowed: ipv4Available },
      { host: globalAddress, type: 'host', allowed: globalIpv6Available },
      { host: '240e:1234::2', type: 'host', allowed: false },
      { host: 'fe80::1', type: 'host', allowed: false },
      { host: 'fd00::1', type: 'host', allowed: false },
      { host: '198.51.100.5', type: 'relay', allowed: true },
    ]) {
      expect(config.iceFilterCandidatePair({ localCandidate: { type, host } }), host).toBe(allowed)
      const candidate = { candidate: `candidate:1 1 udp 2130706431 ${host} 5000 typ ${type}` }
      advertise.mockClear()
      raw.onicecandidate?.({ candidate: { toJSON: () => candidate } })
      expect(advertise.mock.calls, host).toEqual(allowed ? [[{ candidate }]] : [])
    }
  })

  it('filters proxy TUN and 198.18.0.0/15 host candidates from native SDP and trickle ICE (#341)', async () => {
    const candidateLines = [
      'candidate:1 1 udp 2130706431 198.18.0.1 5000 typ host generation 0',
      'candidate:2 1 udp 2130706431 198.19.255.254 5001 typ host generation 0',
      'candidate:3 1 udp 2130706431 ::ffff:198.18.0.2 5002 typ host generation 0',
      'candidate:4 1 udp 2130706431 10.99.0.1 5003 typ host generation 0',
      'candidate:5 1 udp 2130706431 fd00:99::1 5004 typ host generation 0',
      'candidate:6 1 udp 2130706431 10.251.1.1 5005 typ host generation 0',
      'candidate:17 1 udp 2130706431 192.168.50.22 5016 typ host generation 0',
      'candidate:18 1 udp 2130706431 192.168.50.21 5017 typ host generation 0',
      'candidate:7 1 udp 2130706431 192.168.31.238 5006 typ host generation 0',
      'candidate:8 1 udp 2130706431 10.0.0.7 5007 typ host generation 0',
      'candidate:9 1 udp 2130706431 100.64.0.8 5008 typ host generation 0',
      'candidate:10 1 udp 2130706431 100.64.0.9 5009 typ host generation 0',
      'candidate:11 1 udp 2130706431 203.0.113.10 5010 typ host generation 0',
      'candidate:12 1 udp 2130706431 240e:1234::1 5011 typ host generation 0',
      'candidate:13 1 udp 2130706431 a1b2c3d4-e5f6-7890-abcd-ef1234567890.local 5012 typ host generation 0',
      'candidate:14 1 udp 1694498815 203.0.113.8 5013 typ srflx raddr 198.18.0.1 rport 5000',
      'candidate:15 1 udp 16777215 198.51.100.5 5014 typ relay raddr 0.0.0.0 rport 0',
      'candidate:16 1 udp 1853824767 203.0.113.9 5015 typ prflx raddr 10.99.0.1 rport 5003',
    ]
    const expectedAllowed = candidateLines.slice(7)
    const buildSdp = (lines: string[]) => [
      'v=0',
      'o=- 1 2 IN IP4 127.0.0.1',
      's=-',
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
      ...lines.map(line => `a=${line}`),
      'a=end-of-candidates',
      '',
    ].join('\r\n')

    const offerSdp = buildSdp(candidateLines)
    const answerSdp = buildSdp(candidateLines)
    let rawInstance: (RtcPeerConnection & { localDescription?: RtcSessionDescriptionInit | null }) | undefined
    const rawFactory: RtcPeerConnectionFactory = {
      create() {
        const pc: RtcPeerConnection & { localDescription?: RtcSessionDescriptionInit | null } = {
          connectionState: 'new',
          iceConnectionState: 'new',
          iceGatheringState: 'new',
          signalingState: 'stable',
          localDescription: { type: 'offer', sdp: offerSdp },
          onconnectionstatechange: null,
          oniceconnectionstatechange: null,
          onicegatheringstatechange: null,
          onicecandidate: null,
          ondatachannel: null,
          createDataChannel() { throw new Error('not used') },
          async createOffer() { return { type: 'offer', sdp: offerSdp } },
          async createAnswer() { return { type: 'answer', sdp: answerSdp } },
          async setLocalDescription(description) { pc.localDescription = description ?? null },
          async setRemoteDescription() {},
          async addIceCandidate() {},
          async getStats() { return [] },
          close() {},
        }
        rawInstance = pc
        return pc
      },
    }

    const diagnostics: unknown[] = []
    const factory = wrapLocalCandidateFilterFactory(rawFactory, {
      preferredHostIpv4Candidates: ['192.168.50.21'],
      interfaces: {
        'vEthernet (Native LAN)': [ipv4('192.168.50.21')],
        'vEthernet (Lab)': [ipv4('192.168.50.22')],
        Mihomo: [ipv4('10.99.0.1'), ipv4('198.18.0.1'), ipv6('fd00:99::1')],
        FlClash: [ipv4('198.18.0.2')],
        utun4: [ipv4('10.251.1.1')],
        utun5: [ipv4('100.64.0.8'), ipv6('fd7a:115c:a1e0::8')],
        tailscale0: [ipv4('100.64.0.9')],
        wlan0: [ipv4('192.168.31.238')],
        eth0: [ipv4('10.0.0.7'), ipv4('203.0.113.10'), ipv6('240e:1234::1')],
      },
    })

    const pc = factory.create({ onDiagnostic: event => diagnostics.push(event) }) as RtcPeerConnection & {
      localDescription?: RtcSessionDescriptionInit | null
    }

    const offer = await pc.createOffer()
    expect(offer.sdp).toBe(buildSdp(expectedAllowed))
    const answer = await pc.createAnswer()
    expect(answer.sdp).toBe(buildSdp(expectedAllowed))
    expect(pc.localDescription?.sdp).toBe(buildSdp(expectedAllowed))

    const advertise = vi.fn()
    pc.onicecandidate = advertise
    for (const line of candidateLines) {
      rawInstance!.onicecandidate?.({ candidate: { candidate: line, sdpMid: '0', sdpMLineIndex: 0 } })
    }
    rawInstance!.onicecandidate?.({ candidate: null })

    expect(advertise.mock.calls).toEqual([
      ...expectedAllowed.map(line => [{ candidate: { candidate: line, sdpMid: '0', sdpMLineIndex: 0 } }]),
      [{ candidate: null }],
    ])
    expect(diagnostics.filter(event => (event as { type?: string }).type === 'local-candidate-filtered')).toHaveLength(21)
    expect(diagnostics).toContainEqual({
      type: 'local-candidate-filtered',
      candidate: {
        candidateType: 'host',
        protocol: 'udp',
        addressFamily: 'ipv4',
        addressScope: 'public',
      },
      reason: 'local-host-not-allowed',
    })
    expect(diagnostics).toContainEqual({
      type: 'local-candidate-filtered',
      candidate: {
        candidateType: 'host',
        protocol: 'udp',
        addressFamily: 'ipv4',
        addressScope: 'private',
      },
      reason: 'local-host-not-allowed',
    })
  })

  it('records filtered local candidates when RtcDataChannelTransport uses wrapped native factory (#341)', async () => {
    let rawInstance: RtcPeerConnection | undefined
    const rawFactory: RtcPeerConnectionFactory = {
      create() {
        const pc: RtcPeerConnection = {
          connectionState: 'new',
          iceConnectionState: 'new',
          iceGatheringState: 'new',
          signalingState: 'stable',
          onconnectionstatechange: null,
          oniceconnectionstatechange: null,
          onicegatheringstatechange: null,
          onicecandidate: null,
          ondatachannel: null,
          createDataChannel(label, options) {
            return {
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
              close() {},
            }
          },
          async createOffer() {
            return {
              type: 'offer',
              sdp: [
                'v=0',
                'a=candidate:1 1 udp 2130706431 198.18.0.1 5000 typ host',
                'a=candidate:2 1 udp 2130706431 192.168.31.238 5001 typ host',
                '',
              ].join('\r\n'),
            }
          },
          async createAnswer() { return { type: 'answer', sdp: 'v=0\r\n' } },
          async setLocalDescription() {},
          async setRemoteDescription() {},
          async addIceCandidate() {},
          async getStats() { return [] },
          close() {},
        }
        rawInstance = pc
        return pc
      },
    }

    const signals: unknown[] = []
    const transport = new RtcDataChannelTransport({
      role: 'initiator',
      factory: wrapLocalCandidateFilterFactory(rawFactory, {
        interfaces: {
          Clash: [ipv4('198.18.0.1')],
          wlan0: [ipv4('192.168.31.238')],
        },
      }),
      onSignal: signal => signals.push(signal),
      negotiateTimeoutMs: 5_000,
    })

    const connecting = transport.connect().catch(() => undefined)
    await waitFor(() => signals.length >= 1, 'filtered offer signal')
    rawInstance!.onicecandidate?.({
      candidate: { candidate: 'candidate:3 1 udp 2130706431 198.18.0.1 5002 typ host', sdpMid: '0', sdpMLineIndex: 0 },
    })
    rawInstance!.onicecandidate?.({
      candidate: { candidate: 'candidate:4 1 udp 2130706431 192.168.31.238 5003 typ host', sdpMid: '0', sdpMLineIndex: 0 },
    })

    expect(signals).toEqual([
      {
        type: 'offer',
        sdp: 'v=0\r\na=candidate:2 1 udp 2130706431 192.168.31.238 5001 typ host\r\n',
      },
      {
        type: 'ice',
        candidate: { candidate: 'candidate:4 1 udp 2130706431 192.168.31.238 5003 typ host', sdpMid: '0', sdpMLineIndex: 0 },
      },
    ])
    expect(transport.diagnostics().filteredLocalCandidates.total).toBe(2)
    await transport.close()
    await connecting
  })

  it('loads and establishes an ordered DataChannel through the adapter', async () => {
    const factory = await loadWeriftFactory()
    expect(factory).toBeDefined()

    const initiatorReceived: Uint8Array[] = []
    const responderReceived: Uint8Array[] = []

    const initiator = new RtcDataChannelTransport({
      role: 'initiator',
      factory: factory!,
      onSignal: signal => responder.handleSignal(signal),
      negotiateTimeoutMs: 8_000,
    })
    const responder = new RtcDataChannelTransport({
      role: 'responder',
      factory: factory!,
      onSignal: signal => initiator.handleSignal(signal),
      negotiateTimeoutMs: 8_000,
    })
    initiator.onMessage(data => initiatorReceived.push(data))
    responder.onMessage(data => responderReceived.push(data))

    await Promise.all([initiator.connect(), responder.connect()])
    await initiator.send(new TextEncoder().encode('hello-from-adapter'))
    await waitFor(() => responderReceived.length === 1, 'responder receive')
    await responder.send(new TextEncoder().encode('reply'))
    await waitFor(() => initiatorReceived.length === 1, 'initiator receive')

    expect(new TextDecoder().decode(responderReceived[0]!)).toBe('hello-from-adapter')
    expect(new TextDecoder().decode(initiatorReceived[0]!)).toBe('reply')
    expect(['lan', 'p2p']).toContain(initiator.selectedTransport() ?? responder.selectedTransport())

    await initiator.close()
    await responder.close()
    expect(initiator.getStats().connected).toBe(false)
    expect(responder.getStats().connected).toBe(false)
  }, 20_000)

  it('loads the default Node RTC backend and establishes an ordered DataChannel', async () => {
    const factory = await loadNodeRtcFactory()
    expect(factory).toBeDefined()
    await assertOrderedDataChannel(factory!, 'hello-from-node-default', ['lan', 'p2p'])
  }, 20_000)

  it('establishes an ordered DataChannel through the isolated native helper when available, falling back to werift', async () => {
    if (!hasNativeRtc()) {
      expect(process.env.DSH_REQUIRE_NATIVE_RTC, '@roamhq/wrtc must be installed when DSH_REQUIRE_NATIVE_RTC=1').not.toBe('1')
      expect(await loadExternalNativeRtcFactory()).toBeUndefined()
      const fallbackFactory = await loadNodeRtcFactory()
      expect(fallbackFactory).toBeDefined()
      await assertOrderedDataChannel(fallbackFactory!, 'hello-from-werift-fallback', ['lan', 'p2p'])
      return
    }
    const factory = buildExternalNativeRtcFactory(process.execPath)
    await assertOrderedDataChannel(factory, 'hello-from-helper', ['lan'], forwardLoopback)
  }, 20_000)

  it('delivers many concurrent ordered frames without loss or reordering', async () => {
    const factory = await loadWeriftFactory()
    expect(factory).toBeDefined()

    const received: string[] = []
    const initiator = new RtcDataChannelTransport({
      role: 'initiator',
      factory: factory!,
      onSignal: signal => responder.handleSignal(signal),
      negotiateTimeoutMs: 8_000,
    })
    const responder = new RtcDataChannelTransport({
      role: 'responder',
      factory: factory!,
      onSignal: signal => initiator.handleSignal(signal),
      negotiateTimeoutMs: 8_000,
    })
    responder.onMessage(data => received.push(new TextDecoder().decode(data)))

    await Promise.all([initiator.connect(), responder.connect()])
    // Fire many sends without awaiting each, exercising the send-chain path.
    const pending = Array.from({ length: 60 }, (_, index) =>
      initiator.send(new TextEncoder().encode(`frame-${index}`)))
    await Promise.all(pending)
    await waitFor(() => received.length === 60, 'all frames received', 15_000)

    expect(received).toEqual(Array.from({ length: 60 }, (_, index) => `frame-${index}`))
    await initiator.close()
    await responder.close()
  }, 30_000)

  it('handles deferred fallback edge cases', async () => {
    resetExternalNativeRtcCacheForTests()
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      const dummyNative: RtcPeerConnectionFactory = {
        create() {
          throw new Error('native should be disabled')
        },
      }
      disableExternalNativeRtc()

      // 1) Fallback rejection marks PeerConnection failed and closes queued DataChannel without unhandledRejection
      const failingWrapped = wrapNativeRuntimeFallbackFactory(
        dummyNative,
        {},
        async () => Promise.reject(new Error('fallback init failed')),
      )
      const failingPc = failingWrapped.create({})
      const failingChannel = failingPc.createDataChannel('dsh')
      let stateChanges = 0
      let iceChanges = 0
      let channelErrored = false
      let channelClosed = false
      failingPc.onconnectionstatechange = () => { stateChanges++ }
      failingPc.oniceconnectionstatechange = () => { iceChanges++ }
      failingChannel.onerror = () => { channelErrored = true }
      failingChannel.onclose = () => { channelClosed = true }

      await expect(failingPc.createOffer()).rejects.toThrow(/fallback init failed/)
      expect(failingPc.connectionState).toBe('failed')
      expect(failingPc.iceConnectionState).toBe('failed')
      expect(stateChanges).toBe(1)
      expect(iceChanges).toBe(1)
      expect(channelErrored).toBe(true)
      expect(channelClosed).toBe(true)

      // 2) Closing before deferred fallback resolves skips attaching handlers or creating channels on real pc
      let resolveReal!: (factory: RtcPeerConnectionFactory | undefined) => void
      const realFactoryPromise = new Promise<RtcPeerConnectionFactory | undefined>(resolve => {
        resolveReal = resolve
      })
      const createDataChannelSpy = vi.fn()
      const closeSpy = vi.fn()
      const realPc: RtcPeerConnection = {
        connectionState: 'new',
        iceConnectionState: 'new',
        iceGatheringState: 'new',
        signalingState: 'stable',
        onconnectionstatechange: null,
        oniceconnectionstatechange: null,
        onicegatheringstatechange: null,
        onicecandidate: null,
        ondatachannel: null,
        createDataChannel: createDataChannelSpy,
        async createOffer() { return { type: 'offer', sdp: 'v=0' } },
        async createAnswer() { return { type: 'answer', sdp: 'v=0' } },
        async setLocalDescription() {},
        async setRemoteDescription() {},
        async addIceCandidate() {},
        async getStats() { return [] },
        close: closeSpy,
      }
      const closingWrapped = wrapNativeRuntimeFallbackFactory(dummyNative, {}, () => realFactoryPromise)
      const closingPc = closingWrapped.create({})
      closingPc.createDataChannel('dsh')
      closingPc.close()
      resolveReal({ create: () => realPc })
      await sleep(20)
      expect(closeSpy).toHaveBeenCalledTimes(1)
      expect(createDataChannelSpy).not.toHaveBeenCalled()
      expect(realPc.onconnectionstatechange).toBeNull()
      expect(realPc.ondatachannel).toBeNull()

      // 3) DeferredFallbackDataChannel.bufferedAmount reflects attached channel's bufferedAmount dynamically
      let dynamicBuffered = 128
      const bufferedFactory = wrapNativeRuntimeFallbackFactory(dummyNative, {}, async () => ({
        create: () => ({
          ...realPc,
          onconnectionstatechange: null,
          oniceconnectionstatechange: null,
          onicegatheringstatechange: null,
          onicecandidate: null,
          ondatachannel: null,
          createDataChannel: (label, opts) => ({
            label,
            ordered: opts?.ordered ?? true,
            readyState: 'open',
            get bufferedAmount() { return dynamicBuffered },
            binaryType: 'arraybuffer',
            onopen: null,
            onmessage: null,
            onclose: null,
            onerror: null,
            onbufferedamountlow: null,
            send() {},
            close() {},
          }),
        }),
      }))
      const bufferedPc = bufferedFactory.create({})
      const deferredChannel = bufferedPc.createDataChannel('dsh')
      expect(deferredChannel.bufferedAmount).toBe(0)
      await bufferedPc.createOffer()
      expect(deferredChannel.bufferedAmount).toBe(128)
      dynamicBuffered = 42
      expect(deferredChannel.bufferedAmount).toBe(42)

      // 4) Pre-attach bufferedAmount tracking, queue cap enforcement, and flushing
      let resolveQueued!: (factory: RtcPeerConnectionFactory | undefined) => void
      const queuedFactoryPromise = new Promise<RtcPeerConnectionFactory | undefined>(resolve => {
        resolveQueued = resolve
      })
      const flushedFrames: Array<ArrayBuffer | string> = []
      const queuedWrapped = wrapNativeRuntimeFallbackFactory(dummyNative, {}, () => queuedFactoryPromise)
      const queuedPc = queuedWrapped.create({})
      const queuedChannel = queuedPc.createDataChannel('dsh')
      queuedChannel.send('héllo')
      queuedChannel.send(new Uint8Array([1, 2, 3, 4]).buffer)
      expect(queuedChannel.bufferedAmount).toBe(10)
      expect(() => queuedChannel.send(new Uint8Array(4 * 1024 * 1024).buffer))
        .toThrow(/send queue exceeded/)
      expect(queuedChannel.bufferedAmount).toBe(10)

      resolveQueued({
        create: () => ({
          ...realPc,
          onconnectionstatechange: null,
          oniceconnectionstatechange: null,
          onicegatheringstatechange: null,
          onicecandidate: null,
          ondatachannel: null,
          createDataChannel: (label, opts) => ({
            label,
            ordered: opts?.ordered ?? true,
            readyState: 'open',
            bufferedAmount: 0,
            binaryType: 'arraybuffer',
            onopen: null,
            onmessage: null,
            onclose: null,
            onerror: null,
            onbufferedamountlow: null,
            send(data) { flushedFrames.push(data) },
            close() {},
          }),
        }),
      })
      await queuedPc.createOffer()
      expect(flushedFrames).toHaveLength(2)
      expect(flushedFrames[0]).toBe('héllo')
      expect(new Uint8Array(flushedFrames[1] as ArrayBuffer)).toEqual(new Uint8Array([1, 2, 3, 4]))
      expect(queuedChannel.bufferedAmount).toBe(0)

      // 5) attach() clears pending queue before sending so mid-flush throw leaves no stale items
      let resolveThrowing!: (factory: RtcPeerConnectionFactory | undefined) => void
      const throwingFactoryPromise = new Promise<RtcPeerConnectionFactory | undefined>(resolve => {
        resolveThrowing = resolve
      })
      let sendAttempt = 0
      const throwingWrapped = wrapNativeRuntimeFallbackFactory(dummyNative, {}, () => throwingFactoryPromise)
      const throwingPc = throwingWrapped.create({})
      const throwingChannel = throwingPc.createDataChannel('dsh')
      let throwingChannelErrored = false
      let throwingChannelClosed = false
      throwingChannel.onerror = () => { throwingChannelErrored = true }
      throwingChannel.onclose = () => { throwingChannelClosed = true }
      throwingChannel.send('frame-1')
      throwingChannel.send('frame-2')
      expect(throwingChannel.bufferedAmount).toBe(14)

      resolveThrowing({
        create: () => ({
          ...realPc,
          onconnectionstatechange: null,
          oniceconnectionstatechange: null,
          onicegatheringstatechange: null,
          onicecandidate: null,
          ondatachannel: null,
          createDataChannel: (label, opts) => ({
            label,
            ordered: opts?.ordered ?? true,
            readyState: 'open',
            bufferedAmount: 0,
            binaryType: 'arraybuffer',
            onopen: null,
            onmessage: null,
            onclose: null,
            onerror: null,
            onbufferedamountlow: null,
            send() {
              sendAttempt += 1
              if (sendAttempt === 2) throw new Error('flush send failed')
            },
            close() {},
          }),
        }),
      })
      await expect(throwingPc.createOffer()).rejects.toThrow(/flush send failed/)
      expect(throwingPc.connectionState).toBe('failed')
      expect(throwingChannel.readyState).toBe('closed')
      expect(throwingChannelErrored).toBe(true)
      expect(throwingChannelClosed).toBe(true)
      expect(throwingChannel.bufferedAmount).toBe(0)
      throwingChannel.send('after-fail')
      expect(throwingChannel.bufferedAmount).toBe(0)
      expect(sendAttempt).toBe(2)

      await sleep(20)
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
      resetExternalNativeRtcCacheForTests()
    }
  }, 20_000)

  it('disables native backend and falls back to werift after a runtime helper crash', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-rtc-runtime-fallback-'))
    const moduleDirectory = join(directory, 'node_modules', '@roamhq', 'wrtc')
    mkdirSync(moduleDirectory, { recursive: true })
    const entry = join(directory, 'entry.js')
    writeFileSync(entry, '')
    const crashStatement = process.platform === 'win32'
      ? 'process.exit(139);'
      : "process.kill(process.pid, 'SIGKILL');"
    writeFileSync(join(moduleDirectory, 'index.js'), `
      exports.RTCPeerConnection = class CrashingPeerConnection {
        connectionState = 'new';
        iceConnectionState = 'new';
        iceGatheringState = 'new';
        signalingState = 'stable';
        createDataChannel(label, options) {
          return { label, ordered: options?.ordered ?? true, readyState: 'open', bufferedAmount: 0, close() {} };
        }
        async createOffer() { ${crashStatement} }
        close() {}
      };
    `)

    resetExternalNativeRtcCacheForTests()
    try {
      let crashed = false
      const rawNativeFactory = buildExternalNativeRtcFactory(process.execPath, entry, {
        onUnexpectedCrash: () => {
          crashed = true
          disableExternalNativeRtc()
        },
      })
      const wrappedFactory = wrapNativeRuntimeFallbackFactory(rawNativeFactory)

      const failingPc = wrappedFactory.create({})
      await expect(failingPc.createOffer()).rejects.toThrow(/crashed|exited|closed/)
      await waitFor(() => crashed && isExternalNativeRtcDisabled(), 'native disabled after crash')

      const subsequentFactory = await loadNodeRtcFactory()
      expect(subsequentFactory).toBeDefined()

      const received: Uint8Array[] = []
      const initiator = new RtcDataChannelTransport({
        role: 'initiator',
        factory: wrappedFactory,
        onSignal: signal => responder.handleSignal(signal),
        negotiateTimeoutMs: 15_000,
      })
      const responder = new RtcDataChannelTransport({
        role: 'responder',
        factory: subsequentFactory!,
        onSignal: signal => initiator.handleSignal(signal),
        negotiateTimeoutMs: 15_000,
      })
      responder.onMessage(data => received.push(data))

      await Promise.all([initiator.connect(), responder.connect()])
      await initiator.send(new TextEncoder().encode('recovered-via-werift'))
      await waitFor(() => received.length === 1, 'post-crash werift receive')

      expect(new TextDecoder().decode(received[0]!)).toBe('recovered-via-werift')
      await initiator.close()
      await responder.close()
    } finally {
      resetExternalNativeRtcCacheForTests()
      rmSync(directory, { recursive: true, force: true })
    }
  }, 20_000)
})

// Native ICE can prefer a public interface even when both helpers run on this
// machine. Constrain the fixture's signaling to actual loopback host candidates.
function forwardLoopback(peer: RtcDataChannelTransport, signal: RtcSignal): void {
  const allowed = (candidate?: string) => {
    const summary = summarizeIceCandidate({ candidate })
    return summary.candidateType === 'host' && summary.addressScope === 'loopback'
  }
  if (signal.type === 'ice') {
    if (allowed(signal.candidate.candidate)) peer.handleSignal(signal)
    return
  }
  const sdp = signal.sdp.split(/\r?\n/)
    .filter(line => !/^a=candidate:/i.test(line) || allowed(line.slice(2)))
    .join('\r\n')
  peer.handleSignal({ ...signal, sdp })
}

async function assertOrderedDataChannel(
  factory: RtcPeerConnectionFactory,
  payload: string,
  expectedTransports: readonly string[],
  forward: (peer: RtcDataChannelTransport, signal: RtcSignal) => void = (peer, signal) => peer.handleSignal(signal),
): Promise<void> {
  const received: Uint8Array[] = []
  const initiator = new RtcDataChannelTransport({
    role: 'initiator',
    factory,
    onSignal: signal => forward(responder, signal),
    negotiateTimeoutMs: 8_000,
  })
  const responder = new RtcDataChannelTransport({
    role: 'responder',
    factory,
    onSignal: signal => forward(initiator, signal),
    negotiateTimeoutMs: 8_000,
  })
  responder.onMessage(data => received.push(data))

  try {
    await Promise.all([initiator.connect(), responder.connect()])
    await initiator.send(new TextEncoder().encode(payload))
    await waitFor(() => received.length === 1, `ordered receive (${payload})`)

    expect(new TextDecoder().decode(received[0]!)).toBe(payload)
    expect(expectedTransports).toContain(initiator.selectedTransport() ?? responder.selectedTransport())
  } finally {
    await Promise.all([initiator.close(), responder.close()])
  }
}

function hasNativeRtc(): boolean {
  try {
    require('@roamhq/wrtc')
    return true
  } catch {
    return false
  }
}

function ipv4(address: string): NetworkInterfaceInfo {
  return {
    address,
    netmask: '255.255.255.0',
    family: 'IPv4',
    mac: '00:00:00:00:00:00',
    internal: false,
    cidr: `${address}/24`,
  }
}

function ipv6(address: string): NetworkInterfaceInfo {
  return {
    ...ipv4(address),
    family: 'IPv6',
    netmask: 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
    cidr: `${address}/128`,
    scopeid: 0,
  }
}

async function startUdpStunTestServer(respond: boolean | 'empty'): Promise<{ url: string; close: () => void }> {
  const socket = createSocket('udp4')
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject)
    socket.bind(0, '127.0.0.1', () => resolve())
  })
  socket.on('error', () => undefined)
  if (respond) {
    socket.on('message', (message, remote) => {
      if (message.length < 20 || message.readUInt16BE(0) !== 0x0001) return
      const response = Buffer.alloc(respond === 'empty' ? 20 : 32)
      message.copy(response, 0, 0, 20)
      response.writeUInt16BE(0x0101, 0)
      response.writeUInt16BE(response.length - 20, 2)
      if (respond !== 'empty') {
        response.writeUInt16BE(0x0020, 20) // XOR-MAPPED-ADDRESS
        response.writeUInt16BE(8, 22)
        response[25] = 1
        response.writeUInt16BE(remote.port ^ 0x2112, 26)
        response.writeUInt32BE(0x7f000001 ^ 0x2112a442, 28)
      }
      socket.send(response, remote.port, remote.address)
    })
  }
  const address = socket.address() as { port: number }
  return {
    url: `stun:127.0.0.1:${address.port}`,
    close: () => {
      socket.removeAllListeners()
      socket.close()
    },
  }
}

describe('werift STUN reachability fallback (#1116)', () => {
  it('probes all STUN urls concurrently and prioritizes the first reachable one', async () => {
    const silent = await startUdpStunTestServer(false)
    const responder = await startUdpStunTestServer(true)
    try {
      const resolved = await resolveWeriftStunIceServers([
        { urls: [silent.url, responder.url] },
        { urls: 'turn:turn.example.test:3479?transport=udp', username: 'user', credential: 'secret' },
      ], { timeoutMs: 200 })
      expect(resolved).toEqual([
        { urls: [responder.url, silent.url] },
        { urls: 'turn:turn.example.test:3479?transport=udp', username: 'user', credential: 'secret' },
      ])
    } finally {
      silent.close()
      responder.close()
    }
  })

  it('keeps configured order and logs a warning when no STUN server responds', async () => {
    const first = await startUdpStunTestServer(false)
    const second = await startUdpStunTestServer(false)
    const warn = vi.fn()
    const logger = new SafeLogger({ warn, debug: vi.fn(), info: vi.fn(), error: vi.fn() })
    try {
      const resolved = await resolveWeriftStunIceServers([
        { urls: [first.url, second.url] },
      ], { timeoutMs: 150, logger })
      expect(resolved).toEqual([{ urls: [first.url, second.url] }])
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0]?.[0]).toContain('no configured STUN server responded')
      const warning = warn.mock.calls[0]?.[0]
      expect(warning).toContain('"stunUrlCount":2')
      expect(warning).not.toContain('127.0.0.1')
      expect(warning).not.toContain(first.url)
      expect(warning).not.toContain(second.url)
    } finally {
      first.close()
      second.close()
    }
  })

  it('gathers a real werift srflx candidate when only the second local STUN server responds', async () => {
    const silent = await startUdpStunTestServer(false)
    const responder = await startUdpStunTestServer(true)
    const factory = await loadWeriftFactory()
    const pc = factory!.create({ iceServers: [{ urls: [silent.url, responder.url] }] })
    let mapped = false
    pc.onicecandidate = ({ candidate }) => {
      if (candidate?.candidate?.includes(' typ srflx ')) mapped = true
    }
    try {
      pc.createDataChannel('test')
      await pc.setLocalDescription(await pc.createOffer())
      expect(mapped).toBe(true)
    } finally {
      pc.close()
      silent.close()
      responder.close()
    }
  }, 10000)

  it('ignores a Binding success without a mapped address', async () => {
    const silent = await startUdpStunTestServer(false)
    const empty = await startUdpStunTestServer('empty')
    try {
      const servers = [{ urls: [silent.url, empty.url] }]
      expect(await resolveWeriftStunIceServers(servers, { timeoutMs: 100 })).toEqual(servers)
    } finally {
      silent.close()
      empty.close()
    }
  })

  it('never hands secure or TCP STUN to the UDP-only backend and preserves TURN credentials', () => {
    CapturingWeriftPeerConnection.configs = []
    const factory = buildWeriftFactory({ RTCPeerConnection: CapturingWeriftPeerConnection })
    const turn = { urls: 'turns:turn.example.test:5349', username: 'user', credential: 'test' }
    const pc = factory.create({ iceServers: [
      { urls: ['STUNS:secure.example.test', 'stun:tcp.example.test?transport=tcp', 'stun:plain.example.test'] }, turn,
    ] })
    expect(CapturingWeriftPeerConnection.configs.at(-1)).toMatchObject({
      iceServers: [{ urls: ['stun:plain.example.test'] }, turn],
    })
    pc.close()
  })

  it('creates the peer immediately and selects a reachable STUN server before gathering', async () => {
    const silent = await startUdpStunTestServer(false)
    const responder = await startUdpStunTestServer(true)
    CapturingWeriftPeerConnection.configs = []
    try {
      const factory = buildWeriftFactory({ RTCPeerConnection: CapturingWeriftPeerConnection }, {
        interfaces: { en7: [ipv4('192.168.50.10')] },
        stunProbeTimeoutMs: 200,
      })
      const pc = factory.create({ iceServers: [{ urls: [silent.url, responder.url] }] })
      expect(CapturingWeriftPeerConnection.configs).toHaveLength(1)
      await pc.setLocalDescription(await pc.createOffer())
      pc.close()
      const config = CapturingWeriftPeerConnection.configs.at(-1) as {
        iceServers?: Array<{ urls: string | string[] }>
      }
      expect(config.iceServers).toEqual([{ urls: [responder.url, silent.url] }])
    } finally {
      silent.close()
      responder.close()
    }
  })

  it('warns when STUN is configured but gathering completes with only host candidates', () => {
    const warn = vi.fn()
    const logger = new SafeLogger({ warn, debug: vi.fn(), info: vi.fn(), error: vi.fn() })
    CapturingWeriftPeerConnection.configs = []
    CapturingWeriftPeerConnection.instances = []
    const factory = buildWeriftFactory({ RTCPeerConnection: CapturingWeriftPeerConnection }, {
      interfaces: { en7: [ipv4('192.168.50.10')] },
      logger,
    })
    const pc = factory.create({ iceServers: [{ urls: 'stun:stun.example.test:3478?token=probe-canary' }] })
    const raw = CapturingWeriftPeerConnection.instances.at(-1)!
    const gathering = vi.fn()
    pc.onicegatheringstatechange = gathering
    raw.onicecandidate?.({
      candidate: { toJSON: () => ({ candidate: 'candidate:1 1 udp 2130706431 192.168.50.10 5000 typ host generation 0' }) },
    })
    raw.iceGatheringState = 'complete'
    raw.onicegatheringstatechange?.()
    expect(gathering).toHaveBeenCalledOnce()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]?.[0]).toContain('no srflx ICE candidate gathered')
    const warning = warn.mock.calls[0]?.[0]
    expect(warning).toContain('"stunUrlCount":1')
    expect(warning).not.toContain('stun.example.test')
    expect(warning).not.toContain('probe-canary')
    raw.onicegatheringstatechange?.()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('does not warn when a reflexive candidate is gathered', () => {
    const warn = vi.fn()
    const logger = new SafeLogger({ warn, debug: vi.fn(), info: vi.fn(), error: vi.fn() })
    CapturingWeriftPeerConnection.configs = []
    CapturingWeriftPeerConnection.instances = []
    const factory = buildWeriftFactory({ RTCPeerConnection: CapturingWeriftPeerConnection }, {
      interfaces: { en7: [ipv4('192.168.50.10')] },
      logger,
    })
    const pc = factory.create({ iceServers: [{ urls: 'stun:stun.example.test:3478' }] })
    const raw = CapturingWeriftPeerConnection.instances.at(-1)!
    pc.onicecandidate = vi.fn()
    raw.onicecandidate?.({
      candidate: {
        toJSON: () => ({
          candidate: 'candidate:2 1 udp 1694498815 203.0.113.5 5000 typ srflx raddr 192.168.50.10 rport 5000 generation 0',
        }),
      },
    })
    raw.iceGatheringState = 'complete'
    raw.onicegatheringstatechange?.()
    expect(warn).not.toHaveBeenCalled()
  })

  it('excludes IPv6 STUN literals from probing so werift keeps its IPv4 path', () => {
    expect(collectProbeableStunUrls([{
      urls: [
        'stun:stun.example.test:3478',
        'stun:[2001:db8::1]:3478',
        'stun:203.0.113.1:3478',
      ],
    }])).toEqual(['stun:stun.example.test:3478', 'stun:203.0.113.1:3478'])
  })

  it('strips IPv6 STUN URLs so a lone IPv4 STUN becomes werift’s first server', async () => {
    const resolved = await resolveWeriftStunIceServers([{
      urls: ['stun:[2001:db8::1]:3478', 'stun:203.0.113.1:3478'],
    }])
    expect(resolved).toEqual([{ urls: ['stun:203.0.113.1:3478'] }])
  })

  it('skips STUN probing and srflx warnings in relay-only mode', async () => {
    const first = await startUdpStunTestServer(false)
    const second = await startUdpStunTestServer(false)
    const warn = vi.fn()
    const logger = new SafeLogger({ warn, debug: vi.fn(), info: vi.fn(), error: vi.fn() })
    CapturingWeriftPeerConnection.configs = []
    CapturingWeriftPeerConnection.instances = []
    try {
      const factory = buildWeriftFactory({ RTCPeerConnection: CapturingWeriftPeerConnection }, {
        interfaces: { en7: [ipv4('192.168.50.10')] },
        stunProbeTimeoutMs: 5_000,
        logger,
      })
      const pc = factory.create({
        iceServers: [{ urls: [first.url, second.url] }],
        iceTransportPolicy: 'relay',
      })
      expect(CapturingWeriftPeerConnection.instances).toHaveLength(1)
      const raw = CapturingWeriftPeerConnection.instances[0]!
      raw.iceGatheringState = 'complete'
      raw.onicegatheringstatechange?.()
      expect(warn).not.toHaveBeenCalled()
      pc.close()
    } finally {
      first.close()
      second.close()
    }
  })

  it('cancels pending STUN probes and prevents gathering after close', async () => {
    const first = await startUdpStunTestServer(false)
    const second = await startUdpStunTestServer(false)
    CapturingWeriftPeerConnection.configs = []
    CapturingWeriftPeerConnection.instances = []
    try {
      const factory = buildWeriftFactory({ RTCPeerConnection: CapturingWeriftPeerConnection }, {
        interfaces: { en7: [ipv4('192.168.50.10')] },
        stunProbeTimeoutMs: 200,
      })
      const pc = factory.create({ iceServers: [{ urls: [first.url, second.url] }] })
      const gathering = pc.setLocalDescription(await pc.createOffer())
      pc.close()
      await expect(gathering).rejects.toThrow('Peer connection closed')
      expect(CapturingWeriftPeerConnection.configs).toHaveLength(1)
    } finally {
      first.close()
      second.close()
    }
  })
})
