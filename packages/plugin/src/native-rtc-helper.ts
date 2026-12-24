import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir as nodeHomeDir } from 'node:os'
import { delimiter, dirname, isAbsolute as isAbsolutePath, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  RtcDataChannel,
  RtcDataChannelInit,
  RtcIceCandidateInit,
  RtcIceServer,
  RtcPeerConnection,
  RtcPeerConnectionConfiguration,
  RtcPeerConnectionFactory,
  RtcSessionDescriptionInit,
  RtcStats,
  RtcStatsEntry,
} from '@ds-harness-remote/webrtc'
import { normalizeSdpMLineIndex } from '@ds-harness-remote/protocol'

interface HelperResponse {
  id: number
  ok: boolean
  value?: unknown
  error?: string
}

type HelperEvent =
  | {
      event: 'state'
      connectionState: string
      iceConnectionState: string
      iceGatheringState: string
      signalingState: string
    }
  | { event: 'icecandidate'; candidate: RtcIceCandidateInit | null }
  | {
      event: 'datachannel'
      channelId: number
      label: string
      ordered: boolean
      readyState: RtcDataChannel['readyState']
      bufferedAmount: number
    }
  | {
      event: 'channel-state'
      channelId: number
      readyState: RtcDataChannel['readyState']
      bufferedAmount: number
    }
  | { event: 'channel-message'; channelId: number; text?: string; base64?: string }
  | { event: 'channel-error'; channelId: number }

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

// Count encoded commands until the helper confirms each send.
const MAX_HELPER_IPC_BUFFER_BYTES = 1024 * 1024

function normalizeBufferedAmount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

interface HelperWrite {
  line: string
  bytes: number
  channel?: ExternalNativeDataChannel
  sendId?: number
}

export interface ExternalNativeCrashEvent {
  code: number | null
  signal: NodeJS.Signals | null
  error?: Error
}

export interface ExternalNativeRtcOptions {
  onUnexpectedCrash?: (event: ExternalNativeCrashEvent) => void
}

let externalNativeDisabled = false

export function isExternalNativeRtcDisabled(): boolean {
  return externalNativeDisabled
}

export function disableExternalNativeRtc(): void {
  externalNativeDisabled = true
  cachedExternalFactory = undefined
}

export function resetExternalNativeRtcCacheForTests(): void {
  externalNativeDisabled = false
  cachedExternalFactory = undefined
  cachedExternalFactoryResolved = false
  probeFailure = 'unusable'
}

let cachedExternalFactory: RtcPeerConnectionFactory | undefined
let cachedExternalFactoryResolved = false
let probeFailure: Exclude<ExternalNodeProbeResult, 'usable'> = 'unusable'

export function externalNativeRtcFailureReason() {
  return externalNativeDisabled ? 'helper-crashed' : probeFailure
}

export async function loadExternalNativeRtcFactory(): Promise<RtcPeerConnectionFactory | undefined> {
  if (externalNativeDisabled) return undefined
  if (cachedExternalFactory !== undefined) return cachedExternalFactory
  if (cachedExternalFactoryResolved) return undefined
  cachedExternalFactoryResolved = true
  const nodeBinary = resolveExternalNodeBinaryForRtc()
  if (nodeBinary === undefined) return undefined
  cachedExternalFactory = buildExternalNativeRtcFactory(nodeBinary, undefined, { onUnexpectedCrash: disableExternalNativeRtc })
  return cachedExternalFactory
}

export function buildExternalNativeRtcFactory(
  nodeBinary: string,
  requireFrom = resolveNativeRtcRequireFrom(),
  options: ExternalNativeRtcOptions = {},
): RtcPeerConnectionFactory {
  return {
    create(configuration) {
      return new ExternalNativePeerConnection(nodeBinary, requireFrom, configuration, options.onUnexpectedCrash)
    },
  }
}

/**
 * Resolve dependencies from the plugin's physical package location.
 *
 * DSH profiles load plugins through a top-level symlink (or a Windows
 * junction), while pnpm links optional dependencies such as `@roamhq/wrtc`
 * beside the physical package under `.pnpm`. Using the surfaced plugin path
 * makes Node skip that virtual dependency directory and incorrectly reports
 * that the installed native backend is missing.
 */
export function resolveNativeRtcRequireFrom(moduleUrl = import.meta.url): string {
  const modulePath = fileURLToPath(moduleUrl)
  try {
    return realpathSync(modulePath)
  } catch {
    return modulePath
  }
}

type ExternalNodeProbeResult = 'usable' | 'missing-package' | 'addon-load-failed' | 'unusable'

function resolveExternalNodeBinaryForRtc(): string | undefined {
  const requireFrom = resolveNativeRtcRequireFrom()
  for (const candidate of nodeBinaryCandidates()) {
    const result = probeExternalNode(candidate, requireFrom)
    if (result === 'usable') return candidate
    if (result !== 'unusable') probeFailure = result
    // Only a missing JS package is independent of the Node binary. macOS
    // library validation can reject the addon in one build but accept another.
    if (result === 'missing-package') break
  }
  return undefined
}

function isElectronRuntime(): boolean {
  const versions = process.versions as NodeJS.ProcessVersions & { electron?: string }
  return typeof versions.electron === 'string' || process.env.ELECTRON_RUN_AS_NODE === '1'
}

function* nodeBinaryCandidates(): Generator<string> {
  const candidates = new Set<string>()
  const add = (value: string | undefined): void => {
    if (value?.trim()) candidates.add(value)
  }
  const node = process.platform === 'win32' ? 'node.exe' : 'node'
  add(process.env.DSH_REMOTE_NODE)
  if (!isElectronRuntime()) add(process.execPath)
  for (const runtime of [process.env.DSH_PRIMARY_RUNTIME, process.env.DSH_BUNDLED_PRIMARY_RUNTIME]) {
    if (runtime?.trim()) add(join(runtime, 'dependencies', 'node', 'bin', node))
  }
  add(process.env.NODE)
  add(process.execPath)
  for (const part of (process.env.PATH ?? '').split(delimiter)) {
    if (isAbsolutePath(part)) add(join(part, node))
  }
  add('/opt/homebrew/bin/node')
  add('/usr/local/bin/node')
  add('/usr/bin/node')
  const home = nodeHomeDir()
  add(join(home, '.volta', 'bin', node))
  add(join(home, '.asdf', 'shims', node))
  add(join(home, '.local', 'bin', node))
  yield* candidates

  // Desktop launched from Finder may not inherit a shell's version manager
  // or keg-only Homebrew PATH. Scan only after the usual binaries failed.
  function* versions(root: string, pattern: RegExp, ...suffix: string[]): Generator<string> {
    let entries: string[]
    try { entries = readdirSync(root) } catch { return }
    const matching = entries.filter(name => pattern.test(name))
    for (const entry of matching.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))) {
      const candidate = join(root, entry, ...suffix, 'bin', node)
      if (candidates.has(candidate)) continue
      candidates.add(candidate)
      yield candidate
    }
  }
  const version = /^v?\d+\.\d+\.\d+$/
  const { NVM_DIR, FNM_DIR } = process.env
  if (NVM_DIR && isAbsolutePath(NVM_DIR)) yield* versions(join(NVM_DIR, 'versions', 'node'), version)
  yield* versions(join(home, '.nvm', 'versions', 'node'), version)
  if (process.platform !== 'darwin') return
  for (const prefix of ['/opt/homebrew', '/usr/local']) {
    yield* versions(join(prefix, 'opt'), /^node@\d+$/)
  }
  if (FNM_DIR && isAbsolutePath(FNM_DIR)) yield* versions(join(FNM_DIR, 'node-versions'), version, 'installation')
  yield* versions(join(home, 'Library', 'Application Support', 'fnm', 'node-versions'), version, 'installation')
  yield* versions(join(home, '.local', 'share', 'fnm', 'node-versions'), version, 'installation')
}

export function isUsableExternalNode(candidate: string, requireFrom: string): boolean {
  return probeExternalNode(candidate, requireFrom) === 'usable'
}

function probeExternalNode(candidate: string, requireFrom: string): ExternalNodeProbeResult {
  if (!isExecutableFile(candidate)) return 'unusable'
  const env: NodeJS.ProcessEnv = { ...process.env, DSH_REMOTE_RTC_HELPER_REQUIRE_FROM: requireFrom }
  // A candidate can be the Desktop's Electron executable or a launcher for it.
  // Probe in Node mode so it cannot open a second Desktop and leave its Host
  // writing into the probe's closed stdout pipe. Electron is still rejected below.
  env.ELECTRON_RUN_AS_NODE = '1'
  const probe = spawnSync(candidate, [
    '--input-type=module',
    '--eval',
    [
      "import { createRequire } from 'node:module';",
      "const require = createRequire(process.env.DSH_REMOTE_RTC_HELPER_REQUIRE_FROM);",
      "if (process.versions.electron) throw new Error('electron-node');",
      'let resolved = true;',
      "try { require.resolve('@roamhq/wrtc'); } catch (error) {",
      "  if (error?.code === 'MODULE_NOT_FOUND') { resolved = false; console.log('missing-package:@roamhq/wrtc'); }",
      '  else throw error;',
      '}',
      'if (resolved) {',
      '  try {',
      "    const wrtc = require('@roamhq/wrtc');",
      "    const RTCPeerConnection = wrtc.RTCPeerConnection ?? wrtc.default?.RTCPeerConnection;",
      "    if (typeof RTCPeerConnection !== 'function') throw new Error('missing-rtc');",
      "    console.log(`node:${process.versions.node}`);",
      "  } catch { console.log('addon-load-failed'); }",
      '}',
    ].join(''),
  ], {
    cwd: dirname(requireFrom),
    env,
    encoding: 'utf8',
    timeout: 3_000,
    windowsHide: true,
  })
  if (probe.status === 0 && probe.stdout.startsWith('node:')) return 'usable'
  if (probe.status === 0 && probe.stdout.startsWith('missing-package:')) return 'missing-package'
  if (probe.status === 0 && probe.stdout.trim() === 'addon-load-failed') return 'addon-load-failed'
  return 'unusable'
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = statSync(candidate)
    if (!stat.isFile()) return false
    if (process.platform === 'win32') return true
    return (stat.mode & 0o111) !== 0
  } catch {
    return false
  }
}

class ExternalNativePeerConnection implements RtcPeerConnection {
  connectionState = 'new'
  iceConnectionState = 'new'
  iceGatheringState = 'new'
  signalingState = 'stable'
  onconnectionstatechange: (() => void) | null = null
  oniceconnectionstatechange: (() => void) | null = null
  onicegatheringstatechange: (() => void) | null = null
  onicecandidate: ((event: { candidate: RtcIceCandidateInit | null }) => void) | null = null
  ondatachannel: ((event: { channel: RtcDataChannel }) => void) | null = null

  private readonly child: ChildProcessWithoutNullStreams
  private readonly pending = new Map<number, PendingRequest>()
  private readonly channels = new Map<number, ExternalNativeDataChannel>()
  private readonly writes: HelperWrite[] = []
  private readonly pendingSends = new Map<number, { channel: ExternalNativeDataChannel; bytes: number }>()
  private pendingWriteBytes = 0
  private stdinBlocked = false
  private nextRequestId = 1
  private nextChannelId = 1
  private stdout = ''
  private closed = false
  private closeInvoked = false
  private closeRequestedByCaller = false
  private suppressCrashReport = false
  private failedNotified = false
  private crashReported = false
  private readonly ready: Promise<void>

  constructor(
    private readonly nodeBinary: string,
    private readonly requireFrom: string,
    configuration: RtcPeerConnectionConfiguration,
    private readonly onUnexpectedCrash?: (event: ExternalNativeCrashEvent) => void,
  ) {
    this.child = spawn(this.nodeBinary, ['--input-type=module', '--eval', HELPER_SOURCE], {
      cwd: dirname(this.requireFrom),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_REMOTE_RTC_HELPER_REQUIRE_FROM: this.requireFrom },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', chunk => this.handleStdout(String(chunk)))
    this.child.stderr.on('data', () => undefined)
    this.child.on('exit', (code, signal) => this.handleExit({ code, signal, reportCrash: true }))
    this.child.on('error', error => this.handleExit({ error, reportCrash: true }))
    this.child.stdin.on('error', error => this.handleExit({
      error: new Error(`native rtc helper stdin is closed: ${error.message}`),
      reportCrash: false,
    }))
    this.child.stdin.on('drain', () => {
      this.stdinBlocked = false
      this.flushWrites()
    })
    this.ready = this.request('init', { iceServers: configuration.iceServers ?? [], iceTransportPolicy: configuration.iceTransportPolicy }).then(() => undefined)
    void this.ready.catch(() => undefined)
  }

  createDataChannel(label: string, options?: RtcDataChannelInit): RtcDataChannel {
    const channelId = this.nextChannelId++
    const channel = new ExternalNativeDataChannel(this, channelId, label, options?.ordered ?? true)
    this.channels.set(channelId, channel)
    this.notify('createDataChannel', { channelId, label, options: { ordered: options?.ordered ?? true } })
    return channel
  }

  async createOffer(): Promise<RtcSessionDescriptionInit> {
    await this.ready
    return this.request('createOffer', {}) as Promise<RtcSessionDescriptionInit>
  }

  async createAnswer(): Promise<RtcSessionDescriptionInit> {
    await this.ready
    return this.request('createAnswer', {}) as Promise<RtcSessionDescriptionInit>
  }

  async setLocalDescription(description?: RtcSessionDescriptionInit): Promise<void> {
    await this.ready
    await this.request('setLocalDescription', { description })
  }

  async setRemoteDescription(description: RtcSessionDescriptionInit): Promise<void> {
    await this.ready
    await this.request('setRemoteDescription', { description })
  }

  async addIceCandidate(candidate?: RtcIceCandidateInit): Promise<void> {
    await this.ready
    await this.request('addIceCandidate', { candidate: candidate ?? null })
  }

  async getStats(): Promise<RtcStats> {
    await this.ready
    return this.request('getStats', {}) as Promise<Array<readonly [string, RtcStatsEntry]>>
  }

  close(): void {
    if (this.closeInvoked) return
    this.closeInvoked = true
    const alreadyClosed = this.closed
    if (!alreadyClosed) this.closeRequestedByCaller = true
    this.closed = true
    if (!alreadyClosed) {
      this.connectionState = 'closed'
      this.iceConnectionState = 'closed'
      this.signalingState = 'closed'
      this.terminateLocalState(new Error('native rtc helper is closed'))
      this.notify('close', {})
    }
    const timer = setTimeout(() => {
      if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill()
    }, 1_000)
    timer.unref?.()
  }

  sendChannelData(channelId: number, data: ArrayBuffer | string): void {
    if (this.closed) throw new Error('native rtc helper is closed')
    const channel = this.channels.get(channelId)
    if (channel === undefined || channel.readyState === 'closed') {
      throw new Error('native rtc helper data channel is closed')
    }
    const payload = typeof data === 'string'
      ? { channelId, text: data }
      : { channelId, base64: Buffer.from(data).toString('base64') }
    this.write({ id: this.nextRequestId++, method: 'channelSend', payload }, channel)
  }

  closeChannel(channelId: number): void {
    this.notify('channelClose', { channelId })
  }

  private request(method: string, payload: unknown): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('native rtc helper is closed'))
    const id = this.nextRequestId++
    const promise = new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
    })
    this.write({ id, method, payload })
    return promise
  }

  private notify(method: string, payload: unknown): void {
    if (this.closed && method !== 'close') return
    this.write({ method, payload })
  }

  private write(message: unknown, channel?: ExternalNativeDataChannel): void {
    if (this.closed && (message as { method?: string }).method !== 'close') return
    let line: string
    let bytes: number
    try {
      line = `${JSON.stringify(message)}\n`
      bytes = Buffer.byteLength(line)
    } catch {
      const error = new Error('native rtc helper stdin is closed')
      this.handleExit({ error })
      if (channel !== undefined) throw error
      return
    }
    if (this.pendingWriteBytes + bytes > MAX_HELPER_IPC_BUFFER_BYTES) {
      const error = new Error('native rtc helper IPC buffer limit exceeded')
      this.handleExit({ error, suppressCrashReport: true })
      try { this.child.kill() } catch { /* already exited */ }
      if (channel !== undefined) throw error
      return
    }
    this.pendingWriteBytes += bytes
    channel?.addIpcBytes(bytes)
    const sendId = channel === undefined ? undefined : (message as { id: number }).id
    if (channel !== undefined && sendId !== undefined) this.pendingSends.set(sendId, { channel, bytes })
    this.writes.push({ line, bytes, channel, sendId })
    const flushError = this.flushWrites()
    if (flushError !== undefined && channel !== undefined) throw flushError
  }

  private flushWrites(): Error | undefined {
    if ((this.closed && !this.closeRequestedByCaller) || this.stdinBlocked) return undefined
    while (this.writes.length > 0 && (!this.closed || this.closeRequestedByCaller)) {
      const write = this.writes.shift()!
      try {
        this.stdinBlocked = !this.child.stdin.write(write.line, () => {
          if (write.sendId === undefined) this.pendingWriteBytes = Math.max(0, this.pendingWriteBytes - write.bytes)
        })
      } catch {
        const error = new Error('native rtc helper stdin is closed')
        this.handleExit({ error })
        return error
      }
      if (this.stdinBlocked) return undefined
    }
    return undefined
  }

  private clearQueuedWrites(): void {
    for (const write of this.writes) {
      if (write.sendId !== undefined) this.pendingSends.delete(write.sendId)
      write.channel?.releaseIpcBytes(write.bytes, false)
      this.pendingWriteBytes = Math.max(0, this.pendingWriteBytes - write.bytes)
    }
    this.writes.length = 0
  }

  private terminateLocalState(reason: Error): void {
    for (const pending of this.pending.values()) pending.reject(reason)
    this.pending.clear()
    this.clearQueuedWrites()
    for (const send of this.pendingSends.values()) send.channel.releaseIpcBytes(send.bytes, false)
    this.pendingSends.clear()
    this.pendingWriteBytes = 0
    for (const channel of this.channels.values()) channel.closeLocal()
  }

  private handleStdout(chunk: string): void {
    if (this.closed) return
    this.stdout += chunk
    for (;;) {
      const newline = this.stdout.indexOf('\n')
      if (newline < 0) return
      const line = this.stdout.slice(0, newline)
      this.stdout = this.stdout.slice(newline + 1)
      if (line.trim() === '') continue
      try {
        this.handleMessage(JSON.parse(line) as HelperResponse | HelperEvent)
      } catch {
        this.handleExit({ error: new Error('native rtc helper sent invalid JSON') })
        return
      }
    }
  }

  private handleMessage(message: HelperResponse | HelperEvent): void {
    if (this.closed) return
    if ('id' in message) {
      const send = this.pendingSends.get(message.id)
      if (send !== undefined) {
        this.pendingSends.delete(message.id)
        this.pendingWriteBytes = Math.max(0, this.pendingWriteBytes - send.bytes)
        if (message.ok) {
          const value = message.value as { bufferedAmount?: unknown } | undefined
          const nativeBuffered = typeof value?.bufferedAmount === 'number' ? value.bufferedAmount : undefined
          send.channel.acknowledgeSend(send.bytes, nativeBuffered)
        } else {
          send.channel.releaseIpcBytes(send.bytes, false)
          send.channel.emitError()
        }
        return
      }
      const pending = this.pending.get(message.id)
      if (pending === undefined) return
      this.pending.delete(message.id)
      if (message.ok) pending.resolve(message.value)
      else pending.reject(new Error(message.error ?? 'native rtc helper command failed'))
      return
    }
    if (message.event === 'state') {
      this.connectionState = message.connectionState
      this.iceConnectionState = message.iceConnectionState
      this.iceGatheringState = message.iceGatheringState
      this.signalingState = message.signalingState
      this.onconnectionstatechange?.()
      this.oniceconnectionstatechange?.()
      this.onicegatheringstatechange?.()
      return
    }
    if (message.event === 'icecandidate') {
      this.onicecandidate?.({ candidate: message.candidate })
      return
    }
    if (message.event === 'datachannel') {
      const channel = this.channelFor(message.channelId, message.label, message.ordered)
      this.ondatachannel?.({ channel })
      channel.updateState(message.readyState, message.bufferedAmount)
      return
    }
    if (message.event === 'channel-state') {
      this.channels.get(message.channelId)?.updateState(message.readyState, message.bufferedAmount)
      return
    }
    if (message.event === 'channel-message') {
      const channel = this.channels.get(message.channelId)
      if (channel === undefined) return
      if (message.text !== undefined) channel.emitMessage(message.text)
      else if (message.base64 !== undefined) channel.emitMessage(bufferToArrayBuffer(Buffer.from(message.base64, 'base64')))
      return
    }
    if (message.event === 'channel-error') {
      this.channels.get(message.channelId)?.emitError()
    }
  }

  private channelFor(channelId: number, label: string, ordered: boolean): ExternalNativeDataChannel {
    const existing = this.channels.get(channelId)
    if (existing !== undefined) return existing
    const channel = new ExternalNativeDataChannel(this, channelId, label, ordered)
    this.channels.set(channelId, channel)
    return channel
  }

  private handleExit(options: {
    error?: Error
    code?: number | null
    signal?: NodeJS.Signals | null
    reportCrash?: boolean
    suppressCrashReport?: boolean
  } = {}): void {
    const { error, code = null, signal = null, reportCrash = false, suppressCrashReport = false } = options
    if (suppressCrashReport) this.suppressCrashReport = true
    const unexpected = !this.closeRequestedByCaller
    this.closed = true
    // Switch backends before channel callbacks can start another connection.
    if (
      reportCrash
      && unexpected
      && !this.suppressCrashReport
      && !this.crashReported
      && (signal !== null || (code !== null && code !== 0) || error !== undefined)
    ) {
      this.crashReported = true
      this.onUnexpectedCrash?.({ code, signal, error })
    }
    const reason = error
      ?? (signal !== null
        ? new Error(`native rtc helper crashed with signal ${signal}`)
        : code !== null && code !== 0
          ? new Error(`native rtc helper exited with code ${code}`)
          : new Error('native rtc helper exited'))
    this.terminateLocalState(reason)
    if (unexpected && !this.failedNotified) {
      this.failedNotified = true
      this.connectionState = 'failed'
      this.iceConnectionState = 'failed'
      this.signalingState = 'closed'
      this.onconnectionstatechange?.()
      this.oniceconnectionstatechange?.()
    }
  }
}

class ExternalNativeDataChannel implements RtcDataChannel {
  readyState: RtcDataChannel['readyState'] = 'connecting'
  private nativeBufferedAmount = 0
  private ipcBytes = 0
  bufferedAmountLowThreshold = 0
  get bufferedAmount(): number { return this.nativeBufferedAmount + this.ipcBytes }
  binaryType = 'arraybuffer'
  onopen: (() => void) | null = null
  onmessage: ((event: { data: ArrayBuffer | string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  onbufferedamountlow: (() => void) | null = null

  constructor(
    private readonly owner: ExternalNativePeerConnection,
    private readonly channelId: number,
    readonly label: string,
    readonly ordered: boolean,
  ) {}

  send(data: ArrayBuffer | string): void {
    this.owner.sendChannelData(this.channelId, data)
  }

  close(): void {
    this.owner.closeChannel(this.channelId)
  }

  updateState(readyState: RtcDataChannel['readyState'], bufferedAmount: number): void {
    if (this.readyState === 'closed') return
    const previous = this.readyState
    const before = this.bufferedAmount
    this.readyState = readyState
    this.nativeBufferedAmount = normalizeBufferedAmount(bufferedAmount)
    if (previous !== 'open' && readyState === 'open') this.onopen?.()
    if (readyState === 'closed') this.onclose?.()
    this.emitBufferedAmountLow(before)
  }

  addIpcBytes(bytes: number): void {
    this.ipcBytes += bytes
  }

  acknowledgeSend(bytes: number, nativeBufferedAmount?: number): void {
    const before = this.bufferedAmount
    if (nativeBufferedAmount !== undefined) {
      this.nativeBufferedAmount = normalizeBufferedAmount(nativeBufferedAmount)
    }
    this.ipcBytes = Math.max(0, this.ipcBytes - bytes)
    this.emitBufferedAmountLow(before)
  }

  releaseIpcBytes(bytes: number, emitLow = true): void {
    const before = this.bufferedAmount
    this.ipcBytes = Math.max(0, this.ipcBytes - bytes)
    if (emitLow) this.emitBufferedAmountLow(before)
  }

  closeLocal(): void {
    const previous = this.readyState
    this.readyState = 'closed'
    this.nativeBufferedAmount = 0
    this.ipcBytes = 0
    if (previous !== 'closed') this.onclose?.()
  }

  private emitBufferedAmountLow(before: number): void {
    if (this.readyState === 'open' && before > this.bufferedAmountLowThreshold && this.bufferedAmount <= this.bufferedAmountLowThreshold) {
      this.onbufferedamountlow?.()
    }
  }

  emitMessage(data: ArrayBuffer | string): void {
    this.onmessage?.({ data })
  }

  emitError(): void {
    this.onerror?.()
  }
}

function bufferToArrayBuffer(buffer: Buffer): ArrayBuffer {
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer
}

const HELPER_SOURCE = String.raw`
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'

if (process.versions.electron) throw new Error('electron-node')
const require = createRequire(process.env.DSH_REMOTE_RTC_HELPER_REQUIRE_FROM || (process.cwd() + '/package.json'))
const wrtc = require('@roamhq/wrtc')
const RTCPeerConnection = wrtc.RTCPeerConnection ?? wrtc.default?.RTCPeerConnection
if (typeof RTCPeerConnection !== 'function') throw new Error('missing RTCPeerConnection')

let pc
let nextRemoteChannelId = 100000
const channels = new Map()
const bufferedPolls = new Map()
const BUFFERED_POLL_INTERVAL_MS = 20
let chain = Promise.resolve()

function readBufferedAmount(channel) {
  const value = channel?.bufferedAmount
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function stopBufferedPoll(channelId) {
  const entry = bufferedPolls.get(channelId)
  if (entry === undefined) return
  clearInterval(entry.timer)
  bufferedPolls.delete(channelId)
}

function stopAllBufferedPolls() {
  for (const entry of bufferedPolls.values()) clearInterval(entry.timer)
  bufferedPolls.clear()
}

function scheduleBufferedPoll(channelId, channel, reportedAmount) {
  if (reportedAmount <= 0 || channel.readyState !== 'open') {
    stopBufferedPoll(channelId)
    return
  }
  const existing = bufferedPolls.get(channelId)
  if (existing !== undefined) {
    existing.lastReported = reportedAmount
    return
  }
  const entry = { timer: null, lastReported: reportedAmount }
  entry.timer = setInterval(() => {
    if (channels.get(channelId) !== channel || channel.readyState !== 'open') {
      stopBufferedPoll(channelId)
      return
    }
    const current = readBufferedAmount(channel)
    if (current !== entry.lastReported) {
      entry.lastReported = current
      send({
        event: 'channel-state',
        channelId,
        readyState: channel.readyState,
        bufferedAmount: current,
      })
    }
    if (current === 0) stopBufferedPoll(channelId)
  }, BUFFERED_POLL_INTERVAL_MS)
  entry.timer.unref?.()
  bufferedPolls.set(channelId, entry)
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n')
}

function respond(id, ok, value, error) {
  if (id === undefined) return
  send(ok ? { id, ok: true, value } : { id, ok: false, error: String(error?.message ?? error ?? 'command failed') })
}

function state() {
  return {
    event: 'state',
    connectionState: pc?.connectionState ?? 'closed',
    iceConnectionState: pc?.iceConnectionState ?? 'closed',
    iceGatheringState: pc?.iceGatheringState ?? 'complete',
    signalingState: pc?.signalingState ?? 'closed',
  }
}

function emitState() {
  send(state())
}

function normalizeHelperSdpMLineIndex(value) {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return null
  return value
}

function normalizeCandidate(candidate) {
  if (candidate === null || candidate === undefined) return null
  const json = typeof candidate.toJSON === 'function'
    ? candidate.toJSON()
    : {
        candidate: candidate.candidate,
        sdpMid: candidate.sdpMid,
        sdpMLineIndex: candidate.sdpMLineIndex,
        usernameFragment: candidate.usernameFragment,
      }
  return {
    ...json,
    sdpMLineIndex: normalizeHelperSdpMLineIndex(json.sdpMLineIndex),
  }
}

function attachChannel(channelId, channel) {
  channels.set(channelId, channel)
  try { channel.binaryType = 'arraybuffer' } catch {}
  const emitChannel = () => {
    const bufferedAmount = readBufferedAmount(channel)
    if (channel.readyState === 'open' && bufferedAmount > 0) {
      scheduleBufferedPoll(channelId, channel, bufferedAmount)
    } else {
      stopBufferedPoll(channelId)
    }
    send({
      event: 'channel-state',
      channelId,
      readyState: channel.readyState,
      bufferedAmount,
    })
  }
  channel.onopen = emitChannel
  channel.onclose = emitChannel
  channel.onbufferedamountlow = () => {
    const current = readBufferedAmount(channel)
    const entry = bufferedPolls.get(channelId)
    if (entry !== undefined) entry.lastReported = current
    send({
      event: 'channel-state',
      channelId,
      readyState: channel.readyState,
      bufferedAmount: current,
    })
    if (current === 0) stopBufferedPoll(channelId)
  }
  channel.onerror = () => send({ event: 'channel-error', channelId })
  channel.onmessage = event => {
    const data = event.data
    if (typeof data === 'string') {
      send({ event: 'channel-message', channelId, text: data })
      return
    }
    send({ event: 'channel-message', channelId, base64: Buffer.from(data).toString('base64') })
  }
  send({
    event: 'datachannel',
    channelId,
    label: channel.label,
    ordered: channel.ordered,
    readyState: channel.readyState,
    bufferedAmount: readBufferedAmount(channel),
  })
}

function serializeStats(stats) {
  const entries = []
  const push = (key, value) => {
    const copy = {}
    for (const [entryKey, entryValue] of Object.entries(value ?? {})) {
      if (typeof entryValue !== 'function') copy[entryKey] = entryValue
    }
    entries.push([String(key), copy])
  }
  if (typeof stats?.forEach === 'function') stats.forEach((value, key) => push(key, value))
  else for (const [key, value] of stats ?? []) push(key, value)
  return entries
}

async function handle(command) {
  const { id, method, payload = {} } = command
  try {
    if (method === 'init') {
      pc = new RTCPeerConnection({ iceServers: payload.iceServers ?? [], iceTransportPolicy: payload.iceTransportPolicy })
      pc.onconnectionstatechange = emitState
      pc.oniceconnectionstatechange = emitState
      pc.onicegatheringstatechange = emitState
      pc.onsignalingstatechange = emitState
      pc.onicecandidate = event => send({ event: 'icecandidate', candidate: normalizeCandidate(event.candidate) })
      pc.ondatachannel = event => attachChannel(nextRemoteChannelId++, event.channel)
      emitState()
      respond(id, true, {})
      return
    }
    if (method === 'createDataChannel') {
      const channel = pc.createDataChannel(payload.label, payload.options)
      attachChannel(payload.channelId, channel)
      respond(id, true, {})
      return
    }
    if (method === 'createOffer') {
      respond(id, true, await pc.createOffer())
      return
    }
    if (method === 'createAnswer') {
      respond(id, true, await pc.createAnswer())
      return
    }
    if (method === 'setLocalDescription') {
      await pc.setLocalDescription(payload.description)
      emitState()
      respond(id, true, {})
      return
    }
    if (method === 'setRemoteDescription') {
      await pc.setRemoteDescription(payload.description)
      emitState()
      respond(id, true, {})
      return
    }
    if (method === 'addIceCandidate') {
      await pc.addIceCandidate(payload.candidate)
      emitState()
      respond(id, true, {})
      return
    }
    if (method === 'getStats') {
      respond(id, true, serializeStats(await pc.getStats()))
      return
    }
    if (method === 'channelSend') {
      const channel = channels.get(payload.channelId)
      if (channel === undefined) throw new Error('unknown data channel')
      channel.send(payload.text ?? Buffer.from(payload.base64, 'base64'))
      const bufferedAmount = readBufferedAmount(channel)
      scheduleBufferedPoll(payload.channelId, channel, bufferedAmount)
      respond(id, true, { bufferedAmount })
      return
    }
    if (method === 'channelClose') {
      stopBufferedPoll(payload.channelId)
      channels.get(payload.channelId)?.close()
      respond(id, true, {})
      return
    }
    if (method === 'close') {
      stopAllBufferedPolls()
      for (const channel of channels.values()) {
        try { channel.close() } catch {}
      }
      channels.clear()
      try { pc?.close() } catch {}
      respond(id, true, {})
      setTimeout(() => process.exit(0), 0)
      return
    }
    throw new Error('unknown method ' + method)
  } catch (error) {
    if (id !== undefined) respond(id, false, undefined, error)
    else if (typeof payload?.channelId === 'number') {
      send({ event: 'channel-error', channelId: payload.channelId })
    }
  }
}

const rl = createInterface({ input: process.stdin })
rl.on('line', line => {
  chain = chain.then(() => handle(JSON.parse(line))).catch(error => {
    send({ id: -1, ok: false, error: String(error?.message ?? error) })
  })
})
process.stdin.on('end', () => {
  stopAllBufferedPolls()
  try { pc?.close() } catch {}
  process.exit(0)
})
`
