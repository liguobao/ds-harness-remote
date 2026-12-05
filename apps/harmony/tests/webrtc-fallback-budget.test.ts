/**
 * Conformance tests for the HarmonyOS client's WebRTC fallback budget.
 *
 * The Gateway advertises its own direct-connect budget as
 * `hello.ack`/`connect.accepted.webrtcFallbackTimeoutMs` (12s with TURN, 3s when only
 * LAN/P2P is available). The Harmony client used to ignore it and always wait a
 * hard-coded 12s for the DataChannel, so on a TURN-less self-hosted server it reached
 * the relay twice as slowly as Android. These tests pin the resolution rules
 * (`net/WebRtcFallbackBudget.ets`) and the wiring inside `RelayTransport`
 * (the `signal.answer` / DataChannel timers actually use the resolved budget).
 *
 * The ETS sources cannot be imported by Node directly, so esbuild bundles them with
 * every `@kit.*` module replaced by a small stub, exactly like
 * `apps/harmony/tests/transport-upgrader.test.ts`.
 */
import { build } from 'esbuild'
import { rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const etsRoot = join(here, '..', 'entry', 'src', 'main', 'ets')
const bundlePath = join(here, '.webrtc-fallback-budget-bundle.mjs')
const entryPath = join(here, '.webrtc-fallback-budget-entry.ts')

// RelayTransport pulls in RtcBridge (@kit.ArkWeb), Log (@kit.PerformanceAnalysisKit),
// Bytes (@kit.CryptoArchitectureKit) and webSocket (@kit.NetworkKit).
const kitStub = `
export const webSocket = {
  createWebSocket: () => {
    throw new Error('webSocket stub must be replaced per test')
  }
}
export const webview = {
  WebviewController: class {
    runJavaScript(): void {}
  }
}
export const cryptoFramework = {
  createRandom: () => ({
    generateRandomSync: (len: number) => ({ data: new Uint8Array(len) })
  })
}
export const hilog = { info: () => undefined, warn: () => undefined, error: () => undefined }
`

interface BudgetModule {
  DEFAULT_DATA_CHANNEL_WAIT_MS: number
  SIGNAL_WAIT_SLACK_MS: number
  MIN_SERVER_FALLBACK_BUDGET_MS: number
  MAX_SERVER_FALLBACK_BUDGET_MS: number
  parseServerFallbackBudgetMs: (raw: unknown) => number
  resolveDataChannelWaitMs: (localDefaultMs: number, serverBudgetMs: number) => number
  resolveSignalWaitMs: (localDefaultMs: number, serverBudgetMs: number) => number
}

interface RelayTransportLike {
  connect(): Promise<void>
  close(): void
  transportKind(): string
  lanSkipReason(): string
}

interface LoadedModule extends BudgetModule {
  RelayTransport: new (url: string, options: any) => RelayTransportLike
  RelayTransportOptions: new () => any
  webSocket: { createWebSocket: () => unknown }
}

let bundleUrl: string
let shared: LoadedModule

beforeAll(async () => {
  const entry = `
export {
  DEFAULT_DATA_CHANNEL_WAIT_MS,
  SIGNAL_WAIT_SLACK_MS,
  MIN_SERVER_FALLBACK_BUDGET_MS,
  MAX_SERVER_FALLBACK_BUDGET_MS,
  parseServerFallbackBudgetMs,
  resolveDataChannelWaitMs,
  resolveSignalWaitMs
} from ${JSON.stringify(join(etsRoot, 'net', 'WebRtcFallbackBudget.ets'))}
export { RelayTransport, RelayTransportOptions } from ${JSON.stringify(join(etsRoot, 'net', 'RelayTransport.ets'))}
export { webSocket } from '@kit.NetworkKit'
`
  writeFileSync(entryPath, entry, 'utf8')
  try {
    const result = await build({
      entryPoints: [entryPath],
      bundle: true,
      format: 'esm',
      write: false,
      platform: 'neutral',
      loader: { '.ets': 'ts' },
      resolveExtensions: ['.ets', '.ts', '.js'],
      plugins: [
        {
          name: 'kit-stub',
          setup(pluginBuild) {
            pluginBuild.onResolve({ filter: /^@kit\./ }, () => ({ path: 'kit', namespace: 'kit-stub' }))
            pluginBuild.onLoad({ filter: /.*/, namespace: 'kit-stub' }, () => ({
              contents: kitStub,
              loader: 'ts'
            }))
          }
        }
      ]
    })
    writeFileSync(bundlePath, result.outputFiles[0].text, 'utf8')
  } finally {
    rmSync(entryPath, { force: true })
  }
  bundleUrl = 'file://' + bundlePath
  shared = (await import(bundleUrl)) as LoadedModule
})

afterAll(() => {
  rmSync(bundlePath, { force: true })
})

// ---------------------------------------------------------------- pure rules

describe('WebRTC fallback budget resolution', () => {
  it('parses only positive safe integers within the protocol limit', () => {
    expect(shared.parseServerFallbackBudgetMs(3_000)).toBe(3_000)
    expect(shared.parseServerFallbackBudgetMs(12_000)).toBe(12_000)
    expect(shared.parseServerFallbackBudgetMs(2_147_483_647)).toBe(2_147_483_647)
    for (const invalid of [0, -1, 1.5, 2_147_483_648, Number.NaN, Number.POSITIVE_INFINITY,
      '3000', null, undefined, true, {}, [3_000]]) {
      expect(shared.parseServerFallbackBudgetMs(invalid)).toBe(0)
    }
  })

  it('uses the local default when the server sent no usable budget', () => {
    expect(shared.resolveDataChannelWaitMs(12_000, 0)).toBe(12_000)
    expect(shared.resolveSignalWaitMs(16_000, 0)).toBe(16_000)
  })

  it('follows the server budget for the DataChannel wait, clamped to 2s..12s', () => {
    // TURN-less self-hosted server: 3s instead of the local 12s.
    expect(shared.resolveDataChannelWaitMs(12_000, 3_000)).toBe(3_000)
    expect(shared.resolveDataChannelWaitMs(12_000, 12_000)).toBe(12_000)
    expect(shared.resolveDataChannelWaitMs(12_000, 1)).toBe(2_000)
    expect(shared.resolveDataChannelWaitMs(12_000, 60_000)).toBe(12_000)
  })

  it('keeps a 4s slack over the server budget while waiting for signal.answer', () => {
    expect(shared.resolveSignalWaitMs(16_000, 3_000)).toBe(7_000)
    // The old hard-coded 16s was exactly "12s host budget + 4s slack".
    expect(shared.resolveSignalWaitMs(16_000, 12_000)).toBe(16_000)
    expect(shared.resolveSignalWaitMs(16_000, 1)).toBe(6_000)
  })

  it('caps the answer wait at the same 2s..12s band as the DataChannel wait', () => {
    // Anything past 12s would outlast the 60s control handshake budget and get
    // killed by fail() instead of falling back to relay.
    expect(shared.resolveSignalWaitMs(16_000, 30_000)).toBe(16_000)
    expect(shared.resolveSignalWaitMs(16_000, 60_000)).toBe(16_000)
    expect(shared.resolveSignalWaitMs(16_000, 2_147_483_647)).toBe(16_000)
  })
})

// ------------------------------------------------------- RelayTransport wiring

type Handler = (...args: any[]) => void

class FakeSocket {
  readonly sent: string[] = []
  readonly url: string = ''
  onSend: ((frame: Record<string, any>) => void) | undefined
  private readonly handlers = new Map<string, Handler[]>()

  on(event: string, callback: Handler): void {
    const list = this.handlers.get(event) ?? []
    list.push(callback)
    this.handlers.set(event, list)
  }

  send(data: string, callback?: (err: any, value: boolean) => void): void {
    this.sent.push(data)
    callback?.(undefined, true)
    this.onSend?.(JSON.parse(data) as Record<string, any>)
  }

  connect(url: string, _options: unknown, callback?: (err: any, value: boolean) => void): void {
    ;(this as any).url = url
    callback?.(undefined, true)
    this.emit('open', undefined, {})
  }

  close(_options?: unknown): void {
    this.emit('close', undefined, { code: 1000, reason: '' })
  }

  emit(event: string, ...args: any[]): void {
    for (const handler of this.handlers.get(event) ?? []) handler(...args)
  }

  framesOfType(type: string): Array<Record<string, any>> {
    const out: Array<Record<string, any>> = []
    for (const text of this.sent) {
      const parsed = JSON.parse(text) as Record<string, any>
      if (parsed.type === type) out.push(parsed)
    }
    return out
  }
}

class FakeWebSocketFactory {
  private readonly queue: FakeSocket[] = []

  queueNext(socket: FakeSocket): void {
    this.queue.push(socket)
  }

  createWebSocket(): FakeSocket {
    return this.queue.shift() ?? new FakeSocket()
  }
}

class FakeRtcBridge {
  onLocalSdp: ((sdp: string) => void) | undefined
  onIce: ((candidate: string) => void) | undefined
  onPath: ((text: string) => void) | undefined
  onTransport: ((kind: string) => void) | undefined
  onDataOpen: (() => void) | undefined
  onDataClosed: (() => void) | undefined
  onDataBinary: ((data: string) => void) | undefined
  onError: ((message: string) => void) | undefined
  closedAll = 0

  isReady(): boolean {
    return true
  }

  beginOffer(_iceJson: string): boolean {
    return true
  }

  applyAnswer(_sdp: string): void {}

  addRemoteIce(_candidate: string): void {}

  send(_payload: string): void {}

  closeAll(): void {
    this.closedAll += 1
  }

  emitLocalSdp(sdp: string): void {
    this.onLocalSdp?.(sdp)
  }
}

function controlFrame(type: string, payload: Record<string, unknown>): string {
  return JSON.stringify({ v: 1, id: 'test', type, timestamp: Date.now(), payload })
}

const HELLO_ACK_CAPABILITIES = ['transport.lan', 'transport.p2p', 'transport.turn', 'transport.relay']
/** `attachRetryDelaysMs[0]`: the renewed `connect.request` after a WebRTC fallback. */
const RENEWED_TICKET_DELAY_MS = 1_200

interface Scenario {
  /** Budget advertised in hello.ack; omitted = the Gateway does not send the field. */
  serverBudgetMs?: number
  /** Budget repeated in the first connect.accepted (a Gateway may override per connection). */
  acceptedBudgetMs?: number
  /** Whether the Host ever answers the offer. */
  answer?: boolean
}

interface Harness {
  control: FakeSocket
  data: FakeSocket
  rtc: FakeRtcBridge
  transport: RelayTransportLike
  done: Promise<void>
}

let instanceCounter = 0

/** Fresh module instance: `lanFailureStreak` / `lanCooldownUntil` are module globals. */
async function loadFreshModule(): Promise<LoadedModule> {
  instanceCounter += 1
  return (await import(`${bundleUrl}?case=${instanceCounter}`)) as LoadedModule
}

/** Minimal Gateway: answers `hello`, every `connect.request` and the relay attach. */
async function startConnection(scenario: Scenario): Promise<Harness> {
  const mod = await loadFreshModule()
  const factory = new FakeWebSocketFactory()
  mod.webSocket.createWebSocket = () => factory.createWebSocket()
  const control = new FakeSocket()
  const data = new FakeSocket()
  factory.queueNext(control)
  factory.queueNext(data)

  const options = new mod.RelayTransportOptions()
  options.deviceId = 'device-client'
  options.accessToken = 'token'
  options.targetDeviceId = 'device-host'
  const rtc = new FakeRtcBridge()
  options.rtc = rtc

  let acceptedCount = 0
  let connectionId = ''
  const accept = (): void => {
    acceptedCount += 1
    connectionId = 'connection-' + acceptedCount
    const payload: Record<string, unknown> = {
      connectionId,
      relayEndpoint: 'wss://relay.example/data',
      relayTicket: 'ticket-' + acceptedCount,
      relayEpoch: 7
    }
    if (acceptedCount === 1 && scenario.acceptedBudgetMs !== undefined) {
      payload.webrtcFallbackTimeoutMs = scenario.acceptedBudgetMs
    }
    control.emit('message', undefined, controlFrame('connect.accepted', payload))
  }
  control.onSend = frame => {
    if (frame.type === 'connect.request') accept()
  }
  data.onSend = frame => {
    if (frame.type === 'relay.attach') {
      data.emit('message', undefined, controlFrame('relay.ready', { connectionId, epoch: 7 }))
    }
  }

  const transport = new mod.RelayTransport('wss://relay.example/control', options)
  const done = transport.connect()

  const helloAck: Record<string, unknown> = {
    protocol: 1,
    serverVersion: 'self-hosted/0.1.0',
    connectionSessionId: 'session',
    heartbeatIntervalMs: 25_000,
    maxControlFrameBytes: 1_048_576,
    maxRelayFrameBytes: 262_144,
    capabilities: HELLO_ACK_CAPABILITIES,
    webrtcEnabled: true
  }
  if (scenario.serverBudgetMs !== undefined) helloAck.webrtcFallbackTimeoutMs = scenario.serverBudgetMs
  control.emit('message', undefined, controlFrame('hello.ack', helloAck))

  if (scenario.answer !== false) {
    rtc.emitLocalSdp('v=0 offer')
    control.emit('message', undefined, controlFrame('signal.answer', { connectionId, sdp: 'v=0 answer' }))
  }
  return { control, data, rtc, transport, done }
}

function expectStillDirect(harness: Harness): void {
  expect(harness.control.framesOfType('connect.request').length).toBe(1)
  expect(harness.data.sent.length).toBe(0)
  expect(harness.transport.transportKind()).toBe('')
}

describe('RelayTransport honours the server WebRTC fallback budget', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('falls back to relay after the advertised 3s instead of the local 12s', async () => {
    const harness = await startConnection({ serverBudgetMs: 3_000 })
    await vi.advanceTimersByTimeAsync(2_999)
    expectStillDirect(harness)
    await vi.advanceTimersByTimeAsync(1)
    // Fallback re-requests a ticket instead of reusing the spent one.
    await vi.advanceTimersByTimeAsync(RENEWED_TICKET_DELAY_MS)
    await harness.done
    expect(harness.transport.transportKind()).toBe('relay')
    expect(harness.rtc.closedAll).toBe(1)
    expect(harness.transport.lanSkipReason()).toContain('DataChannel 没打通（3000ms）')
  })

  it('keeps the local 12s wait when the Gateway sends no budget', async () => {
    const harness = await startConnection({})
    await vi.advanceTimersByTimeAsync(11_999)
    expectStillDirect(harness)
    await vi.advanceTimersByTimeAsync(1)
    await vi.advanceTimersByTimeAsync(RENEWED_TICKET_DELAY_MS)
    await harness.done
    expect(harness.transport.transportKind()).toBe('relay')
    expect(harness.transport.lanSkipReason()).toContain('DataChannel 没打通（12000ms）')
  })

  it('lets connect.accepted override the hello.ack budget', async () => {
    const harness = await startConnection({ serverBudgetMs: 12_000, acceptedBudgetMs: 4_000 })
    await vi.advanceTimersByTimeAsync(3_999)
    expectStillDirect(harness)
    await vi.advanceTimersByTimeAsync(1)
    await vi.advanceTimersByTimeAsync(RENEWED_TICKET_DELAY_MS)
    await harness.done
    expect(harness.transport.lanSkipReason()).toContain('DataChannel 没打通（4000ms）')
  })

  it('waits the advertised budget plus 4s slack for signal.answer', async () => {
    const harness = await startConnection({ serverBudgetMs: 3_000, answer: false })
    await vi.advanceTimersByTimeAsync(6_999)
    expectStillDirect(harness)
    await vi.advanceTimersByTimeAsync(1)
    await vi.advanceTimersByTimeAsync(RENEWED_TICKET_DELAY_MS)
    await harness.done
    expect(harness.transport.transportKind()).toBe('relay')
    expect(harness.transport.lanSkipReason()).toContain('没等到 signal.answer（7000ms）')
  })

  it('clamps an absurd budget instead of waiting for it', async () => {
    const harness = await startConnection({ serverBudgetMs: 2_147_483_647 })
    await vi.advanceTimersByTimeAsync(11_999)
    expectStillDirect(harness)
    await vi.advanceTimersByTimeAsync(1)
    await vi.advanceTimersByTimeAsync(RENEWED_TICKET_DELAY_MS)
    await harness.done
    expect(harness.transport.lanSkipReason()).toContain('DataChannel 没打通（12000ms）')
  })

  it('still falls back to relay with a 60s budget and no answer', async () => {
    // 60s is a legal server value; waiting 64s for signal.answer would trip the
    // 60s control handshake timer and kill the connection before fallback.
    const harness = await startConnection({ serverBudgetMs: 60_000, answer: false })
    await vi.advanceTimersByTimeAsync(15_999)
    expectStillDirect(harness)
    await vi.advanceTimersByTimeAsync(1)
    await vi.advanceTimersByTimeAsync(RENEWED_TICKET_DELAY_MS)
    await harness.done
    expect(harness.transport.transportKind()).toBe('relay')
    expect(harness.transport.lanSkipReason()).toContain('没等到 signal.answer（16000ms）')
    // Past the old 60s handshake deadline the link must still be alive.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(harness.transport.transportKind()).toBe('relay')
  })
})
