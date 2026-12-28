import { build } from 'esbuild'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createContext, runInContext } from 'node:vm'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const main = join(here, '..', 'entry', 'src', 'main')
const kitStub = `
export let socketFactory: () => object
export let runScript: (script: string) => void
export function configureKit(createSocket: () => object, runJavaScript: (script: string) => void): void {
  socketFactory = createSocket
  runScript = runJavaScript
}
export const webSocket = { createWebSocket: () => socketFactory() }
export const webview = {
  WebviewController: class {
    runJavaScript(script: string): void { runScript(script) }
  }
}
export const hilog = { info() {}, warn() {}, error() {}, debug() {} }
export const cryptoFramework = {
  createRandom: () => ({ generateRandomSync: (length: number) => ({ data: new Uint8Array(length) }) })
}
export const fileIo = {}
`

interface RelayOptions {
  deviceId: string
  accessToken: string
  targetDeviceId: string
  preferredTransports: string[]
  relayFirst: boolean
  iceTransportPolicy: 'all' | 'relay'
  fetchIceServers?: (connectionId: string) => Promise<string>
  iceFetchTimeoutMs: number
  webrtcSignalTimeoutMs: number
  webrtcConnectTimeoutMs: number
  rtc: Bridge
}

interface Bridge {
  markReady(): void
  proxyObject(): Record<string, (value: string) => void>
}

interface Relay {
  connect(): Promise<void>
  sendHandshake(step: number, bytes: Uint8Array): Promise<void>
  close(): void
  transportKind(): string
  webRtcAllowed(): boolean
}

interface HarmonyModule {
  configureKit(createSocket: () => FakeSocket, runJavaScript: (script: string) => void): void
  RelayTransport: new (url: string, options: RelayOptions) => Relay
  RelayTransportOptions: new () => RelayOptions
  RtcBridge: new () => Bridge
}

let bundle: HarmonyModule
let bridgeScript: string
let temporaryDirectory: string | undefined

beforeAll(async () => {
  const html = readFileSync(join(main, 'resources', 'rawfile', 'webrtc-bridge.html'), 'utf8')
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1]
  if (script === undefined) throw new Error('ArkWeb 桥页面缺少脚本')
  bridgeScript = script
  temporaryDirectory = mkdtempSync(join(here, '.webrtc-selection-'))
  const bundlePath = join(temporaryDirectory, 'webrtc-selection.mjs')
  const result = await build({
    stdin: {
      contents: `
export { RelayTransport, RelayTransportOptions } from ${JSON.stringify(join(main, 'ets', 'net', 'RelayTransport.ets'))}
export { RtcBridge } from ${JSON.stringify(join(main, 'ets', 'services', 'RtcBridge.ets'))}
export { configureKit } from '@kit.NetworkKit'
`,
      resolveDir: here,
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'neutral',
    loader: { '.ets': 'ts' },
    resolveExtensions: ['.ets', '.ts', '.js'],
    plugins: [{
      name: 'harmony-kit-stub',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^@kit\./ }, () => ({ path: 'kit', namespace: 'kit-stub' }))
        pluginBuild.onLoad({ filter: /.*/, namespace: 'kit-stub' }, () => ({ contents: kitStub, loader: 'ts' }))
      },
    }],
  })
  writeFileSync(bundlePath, result.outputFiles[0]!.text, 'utf8')
  bundle = await import(pathToFileURL(bundlePath).href) as HarmonyModule
})

afterAll(() => {
  if (temporaryDirectory !== undefined) rmSync(temporaryDirectory, { recursive: true, force: true })
})

type Fields = Record<string, unknown>
type SocketHandler = (error: Error | undefined, value: unknown) => void
interface ControlFrame { type: string; payload: Fields }

class FakeSocket {
  readonly frames: ControlFrame[] = []
  private readonly handlers = new Map<string, SocketHandler>()

  on(event: string, handler: SocketHandler): void { this.handlers.set(event, handler) }
  off(event: string): void { this.handlers.delete(event) }
  connect(_url: string, _options: object, callback: SocketHandler): void { callback(undefined, true) }
  open(): void { this.handlers.get('open')?.(undefined, true) }
  close(callback: SocketHandler): void { callback(undefined, true) }

  send(text: string, callback: SocketHandler): void {
    this.frames.push(JSON.parse(text) as ControlFrame)
    callback(undefined, true)
  }

  receive(type: string, payload: Fields): void {
    const text = JSON.stringify({ v: 1, id: `test-${type}`, type, timestamp: Date.now(), payload })
    this.handlers.get('message')?.(undefined, text)
  }

  selections(): unknown[] {
    return this.frames.filter(frame => frame.type === 'transport.selected').map(frame => frame.payload.transport)
  }
}

class FakeChannel {
  readonly label = 'dsh'
  readyState = 'connecting'
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null

  open(): void {
    this.readyState = 'open'
    this.onopen?.()
  }

  close(): void {
    this.readyState = 'closed'
    this.onclose?.()
  }
}

interface StatsEntry extends Fields { id: string; type: string }
type StatsReport = Map<string, StatsEntry>
type StatsProvider = () => StatsReport | Promise<StatsReport>

class FakePeer {
  readonly channel = new FakeChannel()
  readonly iceConnectionState = 'connected'
  localDescription?: { type: string; sdp: string }
  remoteDescription?: { type: string; sdp: string }
  closed = false

  constructor(readonly configuration: RTCConfiguration, private readonly stats: StatsProvider) {}

  createDataChannel(): FakeChannel { return this.channel }
  async createOffer(): Promise<RTCSessionDescriptionInit> { return { type: 'offer', sdp: 'v=0 test-offer' } }
  async setLocalDescription(description: { type: string; sdp: string }): Promise<void> { this.localDescription = description }
  async setRemoteDescription(description: { type: string; sdp: string }): Promise<void> { this.remoteDescription = description }
  async addIceCandidate(): Promise<void> {}
  async getStats(): Promise<StatsReport> { return this.stats() }
  close(): void { this.closed = true }
}

function report(...entries: StatsEntry[]): StatsReport {
  return new Map(entries.map(entry => [entry.id, entry]))
}

function selectedReport(kind: 'turn' | 'p2p'): StatsReport {
  return report(
    { id: 'local', type: 'local-candidate', candidateType: kind === 'turn' ? 'relay' : 'host', address: '198.51.100.10' },
    { id: 'remote', type: 'remote-candidate', candidateType: 'srflx', address: '198.51.100.11' },
    { id: 'pair', type: 'candidate-pair', state: 'succeeded', localCandidateId: 'local', remoteCandidateId: 'remote' },
    { id: 'transport', type: 'transport', selectedCandidatePairId: 'pair' },
  )
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

const connectionId = 'harmony-selection-test'
const turnServer = { urls: 'turn:turn.example.test:3478', username: 'turn-user', credential: 'turn-secret' }
const turnsServer = { urls: 'turns:turn.example.test:5349', username: 'turn-user', credential: 'turn-secret' }
const fetchBudgetMs = 40
const connectBudgetMs = 2_000
let fixtureTime = 1_800_000_000_000
let activeRelay: Relay | undefined

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  activeRelay?.close()
  activeRelay = undefined
  vi.clearAllTimers()
  vi.useRealTimers()
})

function start(options: {
  stats?: StatsProvider
  fetchIceServers?: RelayOptions['fetchIceServers']
  preference?: 'turn' | 'relay' | 'auto'
  helloAckCapabilities?: string[]
  helloAckWebRtcEnabled?: boolean
} = {}) {
  activeRelay?.close()
  vi.clearAllTimers()
  // 直连失败冷却跨连接保存，各矩阵行使用彼此独立的时刻。
  fixtureTime += 11 * 60_000
  vi.setSystemTime(fixtureTime)
  const peers: FakePeer[] = []
  const events: Array<{ name: string; value: string }> = []
  const vmErrors: unknown[] = []
  const sandbox = {
    RTCPeerConnection: class extends FakePeer {
      constructor(configuration: RTCConfiguration) {
        super(configuration, options.stats ?? (() => report()))
        peers.push(this)
      }
    },
    addEventListener: () => undefined,
    setTimeout, clearTimeout, Date,
    dshBridge: {},
  }
  const context = createContext({ ...sandbox, window: sandbox })
  runInContext(bridgeScript, context, { filename: 'webrtc-bridge.html' })
  const socket = new FakeSocket()
  bundle.configureKit(() => socket, script => {
    try {
      runInContext(script, context)
    } catch (error) {
      vmErrors.push(error)
    }
  })
  const bridge = new bundle.RtcBridge()
  bridge.markReady()
  const sink = bridge.proxyObject()
  sandbox.dshBridge = Object.fromEntries([
    'onLocalSdp', 'onIce', 'onState', 'onIceState', 'onTransport',
    'onDataOpen', 'onDataClosed', 'onDataBinary', 'onError',
  ].map(name => [name, (value: string): void => {
    events.push({ name, value })
    sink[name]!.call(sink, value)
  }]))

  const preference = options.preference ?? 'turn'
  const relayOptions = new bundle.RelayTransportOptions()
  relayOptions.deviceId = 'client-device'
  relayOptions.accessToken = 'test-token'
  relayOptions.targetDeviceId = 'host-device'
  relayOptions.preferredTransports = preference === 'relay' ? ['relay']
    : preference === 'auto' ? ['lan', 'p2p', 'turn', 'relay'] : ['turn', 'relay']
  relayOptions.relayFirst = preference !== 'turn'
  relayOptions.iceTransportPolicy = preference === 'turn' ? 'relay' : 'all'
  relayOptions.fetchIceServers = options.fetchIceServers
  relayOptions.iceFetchTimeoutMs = fetchBudgetMs
  relayOptions.webrtcSignalTimeoutMs = 500
  relayOptions.webrtcConnectTimeoutMs = connectBudgetMs
  relayOptions.rtc = bridge
  const relay = new bundle.RelayTransport('wss://gateway.example.test/ws/v1/connect', relayOptions)
  activeRelay = relay
  let connected = false
  const ready = relay.connect().then(() => { connected = true })
  void ready.catch(() => undefined)
  socket.open()
  const helloAck: Record<string, unknown> = {
    protocol: 1,
    capabilities: options.helloAckCapabilities ?? ['transport.lan', 'transport.p2p', 'transport.turn', 'transport.relay'],
  }
  if (options.helloAckWebRtcEnabled !== undefined) {
    helloAck.webrtcEnabled = options.helloAckWebRtcEnabled
  }
  socket.receive('hello.ack', helloAck)
  socket.receive('connect.accepted', { connectionId })
  return { socket, relay, ready, peers, events, vmErrors, isConnected: () => connected }
}

async function openChannel(fixture: ReturnType<typeof start>): Promise<FakePeer> {
  await vi.advanceTimersByTimeAsync(0)
  for (let index = 0; index < 12; index += 1) await Promise.resolve()
  expect(fixture.vmErrors).toEqual([])
  expect(fixture.peers).toHaveLength(1)
  expect(fixture.socket.frames.map(frame => frame.type)).toEqual(['hello', 'connect.request', 'signal.offer'])
  const peer = fixture.peers[0]!
  fixture.socket.receive('signal.answer', { connectionId, sdp: 'v=0 test-answer' })
  await vi.advanceTimersByTimeAsync(0)
  expect(peer.remoteDescription).toEqual({ type: 'answer', sdp: 'v=0 test-answer' })
  peer.channel.open()
  return peer
}

const fetchTurn = async (): Promise<string> => JSON.stringify({ iceServers: [turnServer] })

describe('Harmony WebRTC 选路', () => {
  it('收到 DataChannel open 后等待有效候选对，仅提交一次 TURN 选路，再发送 Noise', async () => {
    const delayed = deferred<StatsReport>()
    const fixture = start({ fetchIceServers: fetchTurn, stats: () => delayed.promise })
    const peer = await openChannel(fixture)
    expect(peer.configuration).toMatchObject({ iceTransportPolicy: 'relay', iceServers: [turnServer] })
    await vi.advanceTimersByTimeAsync(20)
    expect(fixture.events.filter(event => event.name === 'onDataOpen')).toHaveLength(1)
    expect(fixture.socket.selections()).toEqual([])
    expect(fixture.isConnected()).toBe(false)

    delayed.resolve(selectedReport('turn'))
    await vi.advanceTimersByTimeAsync(0)
    expect(fixture.events.filter(event => event.name === 'onTransport')).toEqual([{ name: 'onTransport', value: 'turn' }])
    expect(fixture.socket.selections()).toEqual(['turn'])
    await fixture.ready
    expect(fixture.relay.transportKind()).toBe('turn')
    await fixture.relay.sendHandshake(1, new Uint8Array([1, 2, 3]))
    expect(fixture.socket.frames.slice(-2).map(frame => frame.type)).toEqual(['transport.selected', 'secure.handshake'])
    await vi.advanceTimersByTimeAsync(connectBudgetMs)
    expect(fixture.socket.selections()).toEqual(['turn'])
  })

  it('首次 stats 尚无选中候选对时重试，识别随后出现的 TURN', async () => {
    let stats = report()
    const fixture = start({ fetchIceServers: fetchTurn, stats: () => stats })
    await openChannel(fixture)
    await vi.advanceTimersByTimeAsync(0)
    expect(fixture.socket.selections()).toEqual([])
    stats = selectedReport('turn')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(fixture.socket.selections()).toEqual(['turn'])
    await fixture.ready
  })

  it('无法取得有效 TURN 配置时直接选服务器 Relay', async () => {
    const rows: Array<{ name: string; fetch?: RelayOptions['fetchIceServers'] }> = [
      { name: '无请求回调' },
      { name: '仅有 STUN', fetch: async () => JSON.stringify([{ ...turnServer, urls: 'stun:stun.example.test' }]) },
      { name: '空用户名', fetch: async () => JSON.stringify([{ ...turnServer, username: '' }]) },
      { name: '非字符串凭据', fetch: async () => JSON.stringify([{ ...turnServer, credential: 123 }]) },
      { name: '无效 JSON', fetch: async () => '{' },
      { name: '请求失败', fetch: async () => { throw new Error('测试用 TURN 请求失败') } },
    ]
    await runScenarios(rows.map(row => ({ name: row.name, run: async () => {
      const fixture = start({ fetchIceServers: row.fetch })
      await vi.advanceTimersByTimeAsync(0)
      expect(fixture.peers).toHaveLength(0)
      expect(fixture.socket.frames.some(frame => frame.type.startsWith('signal.'))).toBe(false)
      expect(fixture.socket.selections()).toEqual(['relay'])
      await fixture.ready
    } })))
  })

  it('ICE 请求超时后忽略迟到的有效 TURN 凭据', async () => {
    const delayed = deferred<string>()
    const fixture = start({ fetchIceServers: () => delayed.promise })
    await vi.advanceTimersByTimeAsync(fetchBudgetMs - 1)
    expect(fixture.socket.selections()).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(fixture.socket.selections()).toEqual(['relay'])
    await fixture.ready
    delayed.resolve(await fetchTurn())
    await vi.advanceTimersByTimeAsync(0)
    expect(fixture.peers).toHaveLength(0)
    expect(fixture.socket.selections()).toEqual(['relay'])
  })

  it('等待候选对超过连接预算时回落一次，关闭 RTC 并忽略其迟到 stats', async () => {
    const delayed = deferred<StatsReport>()
    const fixture = start({ fetchIceServers: fetchTurn, stats: () => delayed.promise })
    const peer = await openChannel(fixture)
    await vi.advanceTimersByTimeAsync(connectBudgetMs - 1)
    expect(fixture.socket.selections()).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(fixture.socket.selections()).toEqual(['relay'])
    await fixture.ready
    expect(peer.closed).toBe(true)
    delayed.resolve(selectedReport('turn'))
    await vi.advanceTimersByTimeAsync(0)
    expect(fixture.events.filter(event => event.name === 'onTransport')).toEqual([])
    expect(fixture.socket.selections()).toEqual(['relay'])
    expect(fixture.relay.transportKind()).toBe('relay')
  })

  it('TURN 策略拒绝意外出现的直连候选对', async () => {
    const fixture = start({ fetchIceServers: async () => JSON.stringify({ iceServers: [turnsServer] }), stats: () => selectedReport('p2p') })
    await openChannel(fixture)
    await vi.advanceTimersByTimeAsync(connectBudgetMs)
    // 该断言锁定问题1：TURN-only 不能把异常 P2P 结果上报为 transport.selected。
    expect(fixture.socket.selections()).not.toContain('p2p')
    expect(fixture.socket.selections()).toContain('relay')
    await fixture.ready
  })

  it('自动档保留 all 策略并允许直接 P2P', async () => {
    const fixture = start({ preference: 'auto', stats: () => selectedReport('p2p') })
    const peer = await openChannel(fixture)
    expect(peer.configuration.iceTransportPolicy ?? 'all').toBe('all')
    await vi.advanceTimersByTimeAsync(0)
    expect(fixture.socket.selections()).toEqual(['p2p'])
    await fixture.ready
  })

  it('仅服务器中继档跳过 ICE 请求与 RTC', async () => {
    const fetchIceServers = vi.fn(fetchTurn)
    const fixture = start({ preference: 'relay', fetchIceServers })
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchIceServers).not.toHaveBeenCalled()
    expect(fixture.peers).toHaveLength(0)
    expect(fixture.socket.selections()).toEqual(['relay'])
    await fixture.ready
  })

  it('服务端禁用 WebRTC 或仅协商 Relay 时，自动档立即走中继且禁止带内升级', async () => {
    await runScenarios([
      {
        name: 'relay-only capabilities and webrtcEnabled=false',
        capabilities: ['transport.relay'],
        webrtcEnabled: false,
      },
      {
        name: 'WebRTC capabilities with webrtcEnabled=false',
        capabilities: ['transport.lan', 'transport.p2p', 'transport.relay'],
        webrtcEnabled: false,
      },
      {
        name: 'relay-only capabilities without explicit webrtcEnabled',
        capabilities: ['transport.relay'],
        webrtcEnabled: undefined,
      },
    ].map(row => ({
      name: row.name,
      run: async () => {
        const fetchIceServers = vi.fn(fetchTurn)
        const fixture = start({
          preference: 'auto',
          fetchIceServers,
          helloAckCapabilities: row.capabilities,
          helloAckWebRtcEnabled: row.webrtcEnabled,
        })
        await vi.advanceTimersByTimeAsync(0)
        expect(fetchIceServers).not.toHaveBeenCalled()
        expect(fixture.peers).toHaveLength(0)
        expect(fixture.socket.frames.filter(frame => frame.type.startsWith('signal.'))).toEqual([])
        const connectReq = fixture.socket.frames.find(frame => frame.type === 'connect.request')
        expect((connectReq?.payload as { preferredTransports?: string[] } | undefined)?.preferredTransports).toEqual(['relay'])
        expect(fixture.socket.selections()).toEqual(['relay'])
        expect(fixture.relay.transportKind()).toBe('relay')
        expect(fixture.relay.webRtcAllowed()).toBe(false)
        await fixture.ready
      },
    })))
  })
})
