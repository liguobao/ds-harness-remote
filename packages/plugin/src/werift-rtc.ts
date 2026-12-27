/**
 * Node RTC factory (webrtc-implementation-plan.md §6.2).
 *
 * Native libwebrtc is preferred when present because its ICE behavior matches
 * browser Remote Web. werift remains the pure-TypeScript fallback for systems
 * without a loadable native addon. Both backends are loaded lazily so DSH
 * startup remains unaffected when WebRTC is unused or `forceRelay` is enabled.
 */

import { randomBytes } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { isIPv4, isIPv6 } from 'node:net'
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import type {
  RtcCandidateSummary,
  RtcDataChannel,
  RtcDataChannelInit,
  RtcIceCandidateInit,
  RtcIceServer,
  RtcPeerConnection,
  RtcPeerConnectionFactory,
  RtcSessionDescriptionInit,
  RtcStats,
} from '@ds-harness-remote/webrtc'
import { isTailscaleInterface, summarizeAddress, summarizeIceCandidate } from '@ds-harness-remote/webrtc'
import { normalizeSdpMLineIndex } from '@ds-harness-remote/protocol'
import type { SafeLogger } from './logging.js'
import { externalNativeRtcFailureReason, isExternalNativeRtcDisabled, loadExternalNativeRtcFactory } from './native-rtc-helper.js'
import {
  parseWindowsIpv4DefaultGatewayInterfaces,
  probeWindowsGatewayHostIpv4Candidates,
} from './windows-gateway-routes.js'

export { parseWindowsIpv4DefaultGatewayInterfaces }

interface WeriftModule {
  RTCPeerConnection: new (config?: WeriftConfig) => WeriftPeerConnection
}

interface WeriftConfig {
  iceTransportPolicy?: 'all' | 'relay'
  iceServers?: Array<{ urls: string | string[]; username?: string; credential?: string }>
  iceAdditionalHostAddresses?: string[]
  iceFilterCandidatePair?: (pair: WeriftCandidatePair) => boolean
  iceUseIpv4?: boolean
  iceUseIpv6?: boolean
  iceUseLinkLocalAddress?: boolean
  iceInterfaceAddresses?: { udp4?: string; udp6?: string }
}

interface WeriftCandidate {
  host?: string
  type?: string
  relatedAddress?: string
}

interface WeriftCandidatePair {
  localCandidate?: WeriftCandidate
}

interface WeriftPeerConnection {
  setConfiguration(config: WeriftConfig): void
  connectionState: string
  iceConnectionState: string
  iceGatheringState: string
  signalingState: string
  onconnectionstatechange: (() => void) | null
  oniceconnectionstatechange: (() => void) | null
  onicegatheringstatechange: (() => void) | null
  onicecandidate: ((event: { candidate?: { toJSON(): RtcIceCandidateInit } }) => void) | null
  ondatachannel: ((event: { channel: WeriftDataChannel }) => void) | null
  createDataChannel(label: string, options: { ordered: boolean }): WeriftDataChannel
  createOffer(): Promise<{ type: 'offer' | 'answer'; sdp: string }>
  createAnswer(): Promise<{ type: 'offer' | 'answer'; sdp: string }>
  setLocalDescription(description?: { type: string; sdp?: string }): Promise<unknown>
  setRemoteDescription(description: { type: string; sdp?: string }): Promise<void>
  addIceCandidate(candidate?: RtcIceCandidateInit | null): Promise<void>
  getStats(): Promise<RtcStats>
  close(): Promise<void>
}

interface WeriftDataChannel {
  readonly label: string
  readonly ordered: boolean
  readyState: string
  bufferedAmount: number
  onopen: (() => void) | null
  onclose: (() => void) | null
  onerror: (() => void) | null
  onmessage: ((event: { data: string | Uint8Array }) => void) | null
  send(data: Buffer | string): void
  close(): void
}

let cachedFactory: RtcPeerConnectionFactory | undefined
let cachedWerift: WeriftModule | undefined
let cachedNativeFactory: RtcPeerConnectionFactory | undefined

interface NativeRtcModule {
  RTCPeerConnection?: new (config?: { iceServers?: RtcIceServer[]; iceTransportPolicy?: 'all' | 'relay' }) => NativePeerConnection
  default?: {
    RTCPeerConnection?: new (config?: { iceServers?: RtcIceServer[]; iceTransportPolicy?: 'all' | 'relay' }) => NativePeerConnection
  }
}

interface NativePeerConnection {
  connectionState: string
  iceConnectionState: string
  iceGatheringState: string
  signalingState: string
  readonly localDescription?: RtcSessionDescriptionInit | null
  onconnectionstatechange: (() => void) | null
  oniceconnectionstatechange: (() => void) | null
  onicegatheringstatechange: (() => void) | null
  onicecandidate: ((event: { candidate: NativeIceCandidate | null }) => void) | null
  ondatachannel: ((event: { channel: NativeDataChannel }) => void) | null
  createDataChannel(label: string, options?: RtcDataChannelInit): NativeDataChannel
  createOffer(): Promise<RtcSessionDescriptionInit>
  createAnswer(): Promise<RtcSessionDescriptionInit>
  setLocalDescription(description?: RtcSessionDescriptionInit): Promise<void>
  setRemoteDescription(description: RtcSessionDescriptionInit): Promise<void>
  addIceCandidate(candidate?: RtcIceCandidateInit | null): Promise<void>
  getStats(): Promise<RtcStats>
  close(): void
}

interface NativeIceCandidate extends RtcIceCandidateInit {
  toJSON?: () => RtcIceCandidateInit
}

interface NativeDataChannel {
  readonly label: string
  readonly ordered: boolean
  readyState: string
  bufferedAmount: number
  binaryType: string
  onopen: (() => void) | null
  onclose: (() => void) | null
  onerror: (() => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onbufferedamountlow: (() => void) | null
  send(data: Buffer | ArrayBuffer | string): void
  close(): void
}

/**
 * Select the Node WebRTC backend factory.
 *
 * Non-musl platforms default to the isolated external Node subprocess helper so
 * the host process never dlopens `@roamhq/wrtc` (preventing N-API cleanup hook
 * aborts across HMR plugin updates), falling back to werift when unavailable.
 * Set `DSH_REMOTE_WEBRTC_BACKEND=native-inprocess` on non-Electron hosts to opt
 * in to in-process native loading, or `werift` to force werift everywhere.
 */
export async function loadNodeRtcFactory(options: WeriftFactoryOptions = {}): Promise<RtcPeerConnectionFactory | undefined> {
  const backend = process.env.DSH_REMOTE_WEBRTC_BACKEND?.trim().toLowerCase()
  const inProcess = backend === 'native-inprocess' && !isElectronRuntime()
  const useWerift = backend === 'werift' || shouldUseWeriftForLinuxLibc(process.platform, linuxGlibcVersion())
  const nativeFactory = useWerift
    ? undefined
    : inProcess
      ? await loadNativeRtcFactory().catch(() => undefined)
      : await loadExternalNativeRtcFactory().catch(() => undefined)
  // Share one bounded route-probe cache across native SDP/trickle filtering,
  // werift construction, and native->werift fallback so all paths stay in sync
  // across DHCP renewals, route changes, probe timeouts, and late Hyper-V switches.
  const routeCache = createHyperVRouteCache(options)
  if (routeCache !== undefined && hasHyperVSwitch(readInterfaces(options))) {
    await routeCache.refresh(readInterfaces(options))
  }
  const factory = nativeFactory === undefined
    ? await loadWeriftFactoryInternal(options, routeCache)
    : inProcess
      ? nativeFactory
      : wrapNativeRuntimeFallbackFactory(nativeFactory, options, () => loadWeriftFactoryInternal(options, routeCache))
  if (!useWerift && !inProcess && nativeFactory === undefined && factory !== undefined) warnNativeFallback(options.logger)
  return factory === undefined
    ? undefined
    : wrapLocalCandidateFilterFactory(factory, options, routeCache)
}

const warnedFallback = new WeakSet<SafeLogger>()

function warnNativeFallback(logger?: SafeLogger): void {
  if (logger === undefined || warnedFallback.has(logger)) return
  warnedFallback.add(logger)
  logger.warn('native WebRTC helper unavailable; falling back to werift', {
    reason: externalNativeRtcFailureReason(),
    platform: process.platform,
    arch: process.arch,
  })
}

export function shouldUseWeriftForLinuxLibc(platform: NodeJS.Platform, glibcVersion: string | undefined): boolean {
  return platform === 'linux' && glibcVersion === undefined
}

function linuxGlibcVersion(): string | undefined {
  if (process.platform !== 'linux') return undefined
  try {
    const reporter = process.report
    // Resolving active sockets in a diagnostic report can block the control
    // handshake for seconds. Only the libc header is needed here.
    if (!('excludeNetwork' in reporter) || typeof reporter.excludeNetwork !== 'boolean') return undefined
    const previous = reporter.excludeNetwork
    try {
      reporter.excludeNetwork = true
      const report = reporter.getReport() as { header?: { glibcVersionRuntime?: unknown } }
      const version = report.header?.glibcVersionRuntime
      return typeof version === 'string' ? version : undefined
    } finally {
      reporter.excludeNetwork = previous
    }
  } catch { return undefined }
}

/** Load (once) a werift-backed factory, or `undefined` when it cannot be loaded. */
export async function loadWeriftFactory(options: WeriftFactoryOptions = {}): Promise<RtcPeerConnectionFactory | undefined> {
  return loadWeriftFactoryInternal(options)
}

async function loadWeriftFactoryInternal(
  options: WeriftFactoryOptions = {},
  sharedRouteCache?: HyperVRouteCache,
): Promise<RtcPeerConnectionFactory | undefined> {
  const cacheable = sharedRouteCache === undefined && isCacheableFactoryOptions(options)
  if (cacheable && cachedFactory !== undefined) return cachedFactory
  try {
    const werift = cachedWerift ?? ((await import('werift')) as unknown as WeriftModule)
    cachedWerift = werift
    let routeCache = sharedRouteCache
    let factoryOptions = options
    const currentInterfaces = readInterfaces(options)
    const hasHyperV = hasHyperVSwitch(currentInterfaces)
    if (routeCache !== undefined) {
      if (routeCache.needsRefresh(currentInterfaces)) await routeCache.refresh(currentInterfaces)
    } else if (options.preferredHostIpv4Candidates === undefined) {
      routeCache = createHyperVRouteCache(options)
      if (routeCache !== undefined && hasHyperV) {
        await routeCache.refresh(currentInterfaces)
      }
    }
    // Preserve baseline werift UDP route prioritization on hosts without Hyper-V adapters
    // (including Windows multi-NIC hosts where routeCache stays idle until a Hyper-V switch appears).
    if (!hasHyperV && options.preferredHostIpv4Candidates === undefined && (options.routeTargets?.length ?? 0) > 0) {
      const routeCandidates = await detectRouteHostIpv4Candidates(options.routeTargets!, options.routeProbeTimeoutMs)
      factoryOptions = { ...options, preferredHostIpv4Candidates: routeCandidates }
    }
    const factory = buildWeriftFactoryInternal(werift, factoryOptions, routeCache)
    if (cacheable) cachedFactory = factory
    return factory
  } catch {
    return undefined
  }
}

async function loadNativeRtcFactory(): Promise<RtcPeerConnectionFactory | undefined> {
  if (cachedNativeFactory !== undefined) return cachedNativeFactory
  try {
    const wrtc = (await import('@roamhq/wrtc')) as unknown as NativeRtcModule
    const RTCPeerConnection = wrtc.RTCPeerConnection ?? wrtc.default?.RTCPeerConnection
    if (RTCPeerConnection === undefined) return undefined
    cachedNativeFactory = buildNativeRtcFactory(RTCPeerConnection)
    return cachedNativeFactory
  } catch {
    return undefined
  }
}

function isElectronRuntime(): boolean {
  const versions = process.versions as NodeJS.ProcessVersions & { electron?: string }
  return typeof versions.electron === 'string' || process.env.ELECTRON_RUN_AS_NODE === '1'
}

function buildNativeRtcFactory(
  RTCPeerConnection: new (config?: { iceServers?: RtcIceServer[]; iceTransportPolicy?: 'all' | 'relay' }) => NativePeerConnection,
): RtcPeerConnectionFactory {
  return {
    create(configuration) {
      let raw: NativePeerConnection | undefined = new RTCPeerConnection({ iceServers: configuration.iceServers, iceTransportPolicy: configuration.iceTransportPolicy })
      const active = (): NativePeerConnection => {
        if (!raw) throw new Error('Native PeerConnection is closed')
        return raw
      }
      return {
        get connectionState(): string { return raw?.connectionState ?? 'closed' },
        get iceConnectionState(): string { return raw?.iceConnectionState ?? 'closed' },
        get iceGatheringState(): string { return raw?.iceGatheringState ?? 'complete' },
        get signalingState(): string { return raw?.signalingState ?? 'closed' },
        get localDescription(): RtcSessionDescriptionInit | null | undefined { return raw?.localDescription },
        set onconnectionstatechange(value) { if (raw) raw.onconnectionstatechange = value },
        get onconnectionstatechange() { return raw?.onconnectionstatechange ?? null },
        set oniceconnectionstatechange(value) { if (raw) raw.oniceconnectionstatechange = value },
        get oniceconnectionstatechange() { return raw?.oniceconnectionstatechange ?? null },
        set onicegatheringstatechange(value) { if (raw) raw.onicegatheringstatechange = value },
        get onicegatheringstatechange() { return raw?.onicegatheringstatechange ?? null },
        set onicecandidate(value) {
          if (raw) raw.onicecandidate = value === null ? null : event => value({
            candidate: event.candidate === null ? null : normalizeNativeCandidate(event.candidate),
          })
        },
        get onicecandidate() { return (raw?.onicecandidate ?? null) as ((event: { candidate: RtcIceCandidateInit | null }) => void) | null },
        set ondatachannel(value) {
          if (raw) raw.ondatachannel = value === null ? null : event => value({ channel: adaptNativeDataChannel(event.channel) })
        },
        get ondatachannel() { return (raw?.ondatachannel ?? null) as ((event: { channel: RtcDataChannel }) => void) | null },
        createDataChannel(label, options) { return adaptNativeDataChannel(active().createDataChannel(label, options)) },
        createOffer() { return active().createOffer() },
        createAnswer() { return active().createAnswer() },
        setLocalDescription(description) { return active().setLocalDescription(description) },
        setRemoteDescription(description) { return active().setRemoteDescription(description) },
        addIceCandidate(candidate) { return active().addIceCandidate(candidate) },
        getStats() { return active().getStats() },
        close() {
          // A retained transport must not keep wrtc's native factory alive.
          const peer = raw
          if (!peer) return
          raw = undefined
          peer.onconnectionstatechange = null
          peer.oniceconnectionstatechange = null
          peer.onicegatheringstatechange = null
          peer.onicecandidate = null
          peer.ondatachannel = null
          peer.close()
        },
      }
    },
  }
}

/**
 * Wrap a native RTC factory so once an unexpected child crash disables the
 * native backend, subsequent PeerConnections fall back to `werift`.
 */
export function wrapNativeRuntimeFallbackFactory(
  nativeFactory: RtcPeerConnectionFactory,
  options: WeriftFactoryOptions = {},
  loadFallbackFactory: () => Promise<RtcPeerConnectionFactory | undefined> = () => loadWeriftFactory(options),
): RtcPeerConnectionFactory {
  let resolved: RtcPeerConnectionFactory | undefined
  let pending: Promise<RtcPeerConnectionFactory | undefined> | undefined
  const warmFallback = (): Promise<RtcPeerConnectionFactory | undefined> => {
    pending ??= loadFallbackFactory().then(factory => {
      resolved = factory
      if (factory !== undefined) warnNativeFallback(options.logger)
      return factory
    })
    return pending
  }
  return {
    create(configuration) {
      if (!isExternalNativeRtcDisabled()) return nativeFactory.create(configuration)
      if (resolved !== undefined) return resolved.create(configuration)
      return new DeferredFallbackPeerConnection(warmFallback().then(factory => factory?.create(configuration)))
    },
  }
}

const MAX_DEFERRED_SEND_QUEUE_BYTES = 4 * 1024 * 1024

function dataByteLength(data: ArrayBuffer | string): number {
  return typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength
}

class DeferredFallbackDataChannel implements RtcDataChannel {
  readyState: RtcDataChannel['readyState'] = 'connecting'
  binaryType = 'arraybuffer'
  onopen: (() => void) | null = null
  onmessage: ((event: { data: ArrayBuffer | string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  onbufferedamountlow: (() => void) | null = null

  private real: RtcDataChannel | undefined
  private closed = false
  private queuedSends: Array<ArrayBuffer | string> = []
  private queuedBytes = 0

  constructor(readonly label: string, readonly ordered: boolean) {}

  get bufferedAmount(): number {
    return this.real?.bufferedAmount ?? this.queuedBytes
  }

  attach(channel: RtcDataChannel): void {
    if (this.closed || this.readyState === 'closed') {
      channel.close()
      this.queuedSends = []
      this.queuedBytes = 0
      return
    }
    this.real = channel
    channel.binaryType = this.binaryType
    channel.onopen = () => {
      this.readyState = channel.readyState
      this.onopen?.()
    }
    channel.onmessage = event => {
      this.onmessage?.(event)
    }
    channel.onclose = () => {
      this.readyState = channel.readyState
      this.onclose?.()
    }
    channel.onerror = () => {
      this.onerror?.()
    }
    channel.onbufferedamountlow = () => {
      this.onbufferedamountlow?.()
    }
    const pending = this.queuedSends.splice(0)
    this.queuedBytes = 0
    for (const data of pending) channel.send(data)
  }

  fail(): void {
    if (this.readyState === 'closed') return
    this.readyState = 'closed'
    this.queuedSends = []
    this.queuedBytes = 0
    this.onerror?.()
    this.onclose?.()
  }

  send(data: ArrayBuffer | string): void {
    if (this.closed || this.readyState === 'closed') return
    if (this.real !== undefined) {
      this.real.send(data)
      return
    }
    const bytes = dataByteLength(data)
    if (this.queuedSends.length >= 4096 || this.queuedBytes + bytes > MAX_DEFERRED_SEND_QUEUE_BYTES) {
      throw new Error(`deferred fallback data channel send queue exceeded its frame or byte limit`)
    }
    this.queuedSends.push(data)
    this.queuedBytes += bytes
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.readyState = 'closed'
    this.queuedSends = []
    this.queuedBytes = 0
    this.real?.close()
  }
}

class DeferredFallbackPeerConnection implements RtcPeerConnection {
  onconnectionstatechange: (() => void) | null = null
  oniceconnectionstatechange: (() => void) | null = null
  onicegatheringstatechange: (() => void) | null = null
  onicecandidate: ((event: { candidate: RtcIceCandidateInit | null }) => void) | null = null
  ondatachannel: ((event: { channel: RtcDataChannel }) => void) | null = null

  private real: RtcPeerConnection | undefined
  private closed = false
  private failed = false
  private readonly channels: Array<{ label: string; options?: RtcDataChannelInit; wrapper: DeferredFallbackDataChannel }> = []
  private readonly ready: Promise<RtcPeerConnection>

  constructor(realPromise: Promise<RtcPeerConnection | undefined>) {
    this.ready = realPromise.then(real => {
      if (real === undefined) {
        if (!this.closed) this.markFailed()
        throw new Error('werift fallback backend is unavailable')
      }
      if (this.closed) {
        real.close()
        return real
      }
      this.real = real
      real.onconnectionstatechange = () => this.onconnectionstatechange?.()
      real.oniceconnectionstatechange = () => this.oniceconnectionstatechange?.()
      real.onicegatheringstatechange = () => this.onicegatheringstatechange?.()
      real.onicecandidate = event => this.onicecandidate?.(event)
      real.ondatachannel = event => this.ondatachannel?.(event)
      for (const entry of this.channels) {
        entry.wrapper.attach(real.createDataChannel(entry.label, entry.options))
      }
      return real
    }).catch(error => {
      if (!this.closed) this.markFailed()
      throw error
    })
    void this.ready.catch(() => undefined)
  }

  get connectionState(): string {
    return this.failed ? 'failed' : this.closed ? 'closed' : (this.real?.connectionState ?? 'new')
  }

  get iceConnectionState(): string {
    return this.failed ? 'failed' : this.closed ? 'closed' : (this.real?.iceConnectionState ?? 'new')
  }

  get iceGatheringState(): string {
    return this.real?.iceGatheringState ?? 'new'
  }

  get signalingState(): string {
    return this.closed ? 'closed' : (this.real?.signalingState ?? 'stable')
  }

  createDataChannel(label: string, options?: RtcDataChannelInit): RtcDataChannel {
    if (this.real !== undefined) return this.real.createDataChannel(label, options)
    const wrapper = new DeferredFallbackDataChannel(label, options?.ordered ?? true)
    if (this.closed) {
      wrapper.close()
      return wrapper
    }
    if (this.failed) {
      wrapper.fail()
      return wrapper
    }
    this.channels.push({ label, options, wrapper })
    return wrapper
  }

  async createOffer(): Promise<RtcSessionDescriptionInit> {
    return (await this.ready).createOffer()
  }

  async createAnswer(): Promise<RtcSessionDescriptionInit> {
    return (await this.ready).createAnswer()
  }

  async setLocalDescription(description?: RtcSessionDescriptionInit): Promise<void> {
    await (await this.ready).setLocalDescription(description)
  }

  async setRemoteDescription(description: RtcSessionDescriptionInit): Promise<void> {
    await (await this.ready).setRemoteDescription(description)
  }

  async addIceCandidate(candidate?: RtcIceCandidateInit): Promise<void> {
    await (await this.ready).addIceCandidate(candidate)
  }

  async getStats(): Promise<RtcStats> {
    return (await this.ready).getStats()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const entry of this.channels) entry.wrapper.close()
    this.real?.close()
  }

  private markFailed(): void {
    if (this.failed) return
    this.failed = true
    const real = this.real
    this.real = undefined
    for (const entry of this.channels) entry.wrapper.fail()
    real?.close()
    this.onconnectionstatechange?.()
    this.oniceconnectionstatechange?.()
  }
}

export interface WeriftFactoryOptions {
  logger?: SafeLogger
  interfaces?: NodeJS.Dict<NetworkInterfaceInfo[] | undefined>
  readInterfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[] | undefined>
  preferredHostIpv4Candidates?: readonly string[]
  routeTargets?: readonly string[]
  routeProbeTimeoutMs?: number
  routeCacheTtlMs?: number
  routeFailureRetryMs?: number
  now?: () => number
  stunProbeTimeoutMs?: number
  detectGatewayHostIpv4Candidates?: (timeoutMs: number) => Promise<readonly string[]>
}

type WeriftPeerConfiguration = Parameters<RtcPeerConnectionFactory['create']>[0]

const DEFAULT_STUN_PROBE_TIMEOUT_MS = 500
const STUN_BINDING_REQUEST = 0x0001
const STUN_BINDING_SUCCESS_RESPONSE = 0x0101
const STUN_MAGIC_COOKIE = 0x2112_a442

interface ParsedStunServer {
  host: string
  port: number
}

/** Synchronous factory for tests and callers that already resolved werift. */
export function buildWeriftFactory(werift: WeriftModule, options: WeriftFactoryOptions = {}): RtcPeerConnectionFactory {
  return buildWeriftFactoryInternal(werift, options)
}

function buildWeriftFactoryInternal(
  werift: WeriftModule,
  options: WeriftFactoryOptions = {},
  routeCache?: HyperVRouteCache,
): RtcPeerConnectionFactory {
  return {
    create(configuration) {
      const servers = weriftIceServers(orderIceServersForWerift(configuration.iceServers ?? []))
      const interfaces = readInterfaces(options)
      if (routeCache?.needsRefresh(interfaces)) {
        return new DeferredFallbackPeerConnection(
          routeCache.refresh(interfaces).then(preferred =>
            buildWeriftPeerConnection(werift, servers, configuration, {
              ...options,
              interfaces,
              preferredHostIpv4Candidates: preferred,
            }),
          ),
        )
      }
      return buildWeriftPeerConnection(werift, servers, configuration, {
        ...options,
        interfaces,
        preferredHostIpv4Candidates: routeCache !== undefined && hasHyperVSwitch(interfaces)
          ? routeCache.current()
          : options.preferredHostIpv4Candidates,
      })
    },
  }
}

function buildWeriftPeerConnection(
  werift: WeriftModule,
  orderedIceServers: readonly RtcIceServer[],
  configuration: WeriftPeerConfiguration,
  options: WeriftFactoryOptions,
): RtcPeerConnection {
  const interfaces = readInterfaces(options)
  const hostIpv4Candidates = detectHostIpv4Candidates(interfaces, options.preferredHostIpv4Candidates)
  const hostIpv6Candidates = detectHostIpv6Candidates(interfaces, options.preferredHostIpv4Candidates)
  const allowedHostAddresses = new Set([...hostIpv4Candidates, ...hostIpv6Candidates])
  const raw = new werift.RTCPeerConnection({
    iceServers: [...orderedIceServers] as RtcIceServer[],
    iceTransportPolicy: configuration.iceTransportPolicy,
    iceUseIpv4: true,
    iceUseIpv6: hostIpv6Candidates.length > 0,
    iceUseLinkLocalAddress: false,
    ...(allowedHostAddresses.size === 0
      ? {}
      : {
          iceAdditionalHostAddresses: [...allowedHostAddresses],
          iceFilterCandidatePair: pair => {
            const allowed = shouldUseCandidatePair(pair, allowedHostAddresses)
            if (!allowed) {
              configuration.onDiagnostic?.({
                type: 'candidate-pair-filtered',
                localCandidate: summarizeWeriftCandidate(localCandidate(pair)),
                reason: 'local-host-not-allowed',
              })
            }
            return allowed
          },
        }),
  })

  const stunUrlCount = collectProbeableStunUrls(orderedIceServers).length
  // werift accepts ICE server changes up to the first local description.
  // Overlap the probe with SDP creation and remote description processing.
  const probe = configuration.iceTransportPolicy !== 'relay' && stunUrlCount > 1 ? new AbortController() : undefined
  const selection = probe && resolveWeriftStunIceServers(orderedIceServers, {
    timeoutMs: options.stunProbeTimeoutMs,
    logger: options.logger,
    signal: probe.signal,
  }).then(iceServers => {
    if (!probe.signal.aborted) raw.setConfiguration({ iceServers })
  }).catch(() => {
    if (!probe.signal.aborted) options.logger?.warn('STUN selection failed; keeping configured order', { stunUrlCount })
  })
  let sawReflexiveCandidate = false
  let warnedNoReflexiveCandidate = false
  let onIceCandidate: ((event: { candidate: RtcIceCandidateInit | null }) => void) | null = null
  let onIceGatheringStateChange: (() => void) | null = null
  let onDataChannel: ((event: { channel: RtcDataChannel }) => void) | null = null
  raw.onicecandidate = event => {
    const candidate = event.candidate === undefined ? null : event.candidate.toJSON()
    if (candidate !== null && summarizeIceCandidate(candidate).candidateType === 'srflx') {
      sawReflexiveCandidate = true
    }
    if (onIceCandidate === null) return
    if (candidate !== null && !shouldAdvertiseCandidate(candidate, allowedHostAddresses)) {
      configuration.onDiagnostic?.({
        type: 'local-candidate-filtered',
        candidate: summarizeIceCandidate(candidate),
        reason: 'local-host-not-allowed',
      })
      return
    }
    onIceCandidate({ candidate })
  }
  raw.onicegatheringstatechange = () => {
    if (raw.iceGatheringState === 'complete' && stunUrlCount > 0
      && configuration.iceTransportPolicy !== 'relay'
      && !sawReflexiveCandidate && !warnedNoReflexiveCandidate) {
      warnedNoReflexiveCandidate = true
      options.logger?.warn('STUN configured but no srflx ICE candidate gathered', {
        stunUrlCount,
      })
    }
    onIceGatheringStateChange?.()
  }
  raw.ondatachannel = event => {
    if (onDataChannel === null) return
    onDataChannel({ channel: adaptDataChannel(event.channel) })
  }

  return {
    get connectionState(): string { return raw.connectionState },
    get iceConnectionState(): string { return raw.iceConnectionState },
    get iceGatheringState(): string { return raw.iceGatheringState },
    get signalingState(): string { return raw.signalingState },
    set onconnectionstatechange(value) { raw.onconnectionstatechange = value },
    get onconnectionstatechange() { return raw.onconnectionstatechange },
    set oniceconnectionstatechange(value) { raw.oniceconnectionstatechange = value },
    get oniceconnectionstatechange() { return raw.oniceconnectionstatechange },
    set onicegatheringstatechange(value) { onIceGatheringStateChange = value },
    get onicegatheringstatechange() { return onIceGatheringStateChange },
    set onicecandidate(value) { onIceCandidate = value },
    get onicecandidate() { return onIceCandidate },
    set ondatachannel(value) { onDataChannel = value },
    get ondatachannel() { return onDataChannel },
    createDataChannel(label, options) {
      return adaptDataChannel(raw.createDataChannel(label, { ordered: options?.ordered ?? true }))
    },
    createOffer() { return raw.createOffer() },
    createAnswer() { return raw.createAnswer() },
    async setLocalDescription(description) {
      if (selection) await selection
      if (probe?.signal.aborted) throw new Error('Peer connection closed')
      await raw.setLocalDescription(description)
    },
    setRemoteDescription(description) { return raw.setRemoteDescription(description) },
    addIceCandidate(candidate) { return raw.addIceCandidate(candidate) },
    getStats() { return raw.getStats() },
    close() {
      probe?.abort()
      void raw.close().catch(() => undefined)
    },
  }
}

function parseStunServerUrl(url: string): ParsedStunServer | undefined {
  const matched = /^stun:(?:\/\/)?([^\s:/?#\[\]]+)(?::(\d+))?(?:\?(.*))?$/i.exec(url.trim())
  if (!matched) return undefined
  const [, host, rawPort, query] = matched
  for (const [key, value] of new URLSearchParams(query)) {
    if (key.toLowerCase() === 'transport' && value.toLowerCase() !== 'udp') return undefined
  }
  const port = rawPort === undefined ? 3478 : Number(rawPort)
  return isValidPort(port) ? { host: host!, port } : undefined
}

function isValidPort(port: number): boolean {
  return Number.isSafeInteger(port) && port > 0 && port <= 65_535
}

export function collectProbeableStunUrls(iceServers: readonly RtcIceServer[]): string[] {
  const urls: string[] = []
  const seen = new Set<string>()
  for (const server of iceServers) {
    const list = Array.isArray(server.urls) ? server.urls : [server.urls]
    for (const url of list) {
      const trimmed = url.trim()
      const parsed = parseStunServerUrl(trimmed)
      if (seen.has(trimmed) || parsed === undefined) continue
      seen.add(trimmed)
      urls.push(trimmed)
    }
  }
  return urls
}

// werift gathers srflx only on IPv4 sockets and treats stuns: as plain UDP.
// Do not downgrade secure endpoints or change TURN or IPv6 host candidates.
function weriftIceServers(iceServers: readonly RtcIceServer[]): RtcIceServer[] {
  const result: RtcIceServer[] = []
  for (const server of iceServers) {
    const source = Array.isArray(server.urls) ? server.urls : [server.urls]
    const urls = source.filter(url => {
      if (!/^stuns?:/i.test(url.trim())) return true
      return parseStunServerUrl(url) !== undefined
    })
    if (urls.length === 0) continue
    result.push({ ...server, urls: Array.isArray(server.urls) ? urls : urls[0]! })
  }
  return result
}

export async function resolveWeriftStunIceServers(
  iceServers: readonly RtcIceServer[],
  options: { timeoutMs?: number; logger?: SafeLogger; signal?: AbortSignal } = {},
): Promise<RtcIceServer[]> {
  const usableIceServers = weriftIceServers(iceServers)
  const stunUrls = collectProbeableStunUrls(usableIceServers)
  if (stunUrls.length <= 1) return usableIceServers
  const { parseMessage } = await import('werift')
  const reachable = await firstReachableStunUrl(parseMessage, stunUrls, options.timeoutMs ?? DEFAULT_STUN_PROBE_TIMEOUT_MS, options.signal)
  if (options.signal?.aborted) return usableIceServers
  if (reachable === undefined) {
    options.logger?.warn('no configured STUN server responded; keeping configured order', { stunUrlCount: stunUrls.length })
    return usableIceServers
  }
  return prioritizeStunUrl(usableIceServers, reachable)
}

function prioritizeStunUrl(iceServers: readonly RtcIceServer[], targetUrl: string): RtcIceServer[] {
  const result: RtcIceServer[] = []
  let placed = false
  for (const server of iceServers) {
    const source = Array.isArray(server.urls) ? server.urls : [server.urls]
    if (!source.some(url => parseStunServerUrl(url) !== undefined)) {
      result.push({ ...server, urls: Array.isArray(server.urls) ? [...source] : server.urls })
      continue
    }
    const remaining = source.filter(url => url.trim() !== targetUrl)
    const target = source.find(url => url.trim() === targetUrl)
    const urls = placed ? remaining : [target ?? targetUrl, ...remaining]
    if (!placed) placed = true
    if (urls.length === 0) continue
    result.push({ ...server, urls })
  }
  return result
}

type ParseStunMessage = typeof import('werift').parseMessage

function firstReachableStunUrl(
  parseMessage: ParseStunMessage,
  urls: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (signal?.aborted) return Promise.resolve(undefined)
  const candidates = urls
    .map(url => ({ url, address: parseStunServerUrl(url) }))
    .filter((entry): entry is { url: string; address: ParsedStunServer } => entry.address !== undefined)
  if (candidates.length === 0) return Promise.resolve(undefined)
  return new Promise(resolve => {
    let pending = candidates.length
    let settled = false
    const cancels: Array<() => void> = []
    let onAbort: (() => void) | undefined
    const settle = (url: string | undefined) => {
      if (settled) return
      settled = true
      if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort)
      for (const cancel of cancels) cancel()
      resolve(url)
    }
    onAbort = () => settle(undefined)
    signal?.addEventListener('abort', onAbort, { once: true })
    for (const { url, address } of candidates) {
      cancels.push(startStunProbe(parseMessage, address, timeoutMs, reachable => {
        if (settled) return
        if (reachable) settle(url)
        else if (--pending === 0) settle(undefined)
      }))
    }
  })
}

function startStunProbe(
  parseMessage: ParseStunMessage,
  address: ParsedStunServer,
  timeoutMs: number,
  onResult: (reachable: boolean) => void,
): () => void {
  const socket = createSocket('udp4')
  const transactionId = randomBytes(12)
  const request = Buffer.alloc(20)
  request.writeUInt16BE(STUN_BINDING_REQUEST, 0)
  request.writeUInt16BE(0, 2)
  request.writeUInt32BE(STUN_MAGIC_COOKIE, 4)
  transactionId.copy(request, 8)
  let settled = false
  const cleanup = () => {
    clearTimeout(timer)
    socket.removeAllListeners()
    socket.on('error', () => undefined)
    try { socket.close() } catch { /* already closed */ }
  }
  const finish = (reachable: boolean) => {
    if (settled) return
    settled = true
    cleanup()
    onResult(reachable)
  }
  const timer = setTimeout(() => finish(false), timeoutMs)
  timer.unref?.()
  socket.once('error', () => finish(false))
  socket.on('message', message => {
    if (message.length < 20 || message.readUInt16BE(0) !== STUN_BINDING_SUCCESS_RESPONSE) return
    if (message.readUInt32BE(4) !== STUN_MAGIC_COOKIE || !message.subarray(8, 20).equals(transactionId)) return
    const mapped: unknown = parseMessage(message)?.getAttributeValue('XOR-MAPPED-ADDRESS')
    if (Array.isArray(mapped) && isIPv4(mapped[0]) && mapped[0] !== '0.0.0.0' && isValidPort(mapped[1])) finish(true)
  })
  try {
    socket.connect(address.port, address.host, () => {
      if (!settled) socket.send(request, error => { if (error) finish(false) })
    })
  } catch {
    finish(false)
  }
  socket.unref?.()
  return () => {
    if (settled) return
    settled = true
    cleanup()
  }
}

function adaptDataChannel(raw: WeriftDataChannel): RtcDataChannel {
  return {
    get label(): string { return raw.label },
    get ordered(): boolean { return raw.ordered },
    get readyState() { return raw.readyState as RtcDataChannel['readyState'] },
    get bufferedAmount(): number { return raw.bufferedAmount },
    binaryType: 'arraybuffer',
    set onopen(value: (() => void) | null) { raw.onopen = value },
    get onopen(): (() => void) | null { return raw.onopen },
    set onmessage(value: ((event: { data: ArrayBuffer | string }) => void) | null) {
      raw.onmessage = value === null ? null : event => value({ data: toArrayBuffer(event.data) })
    },
    get onmessage(): ((event: { data: ArrayBuffer | string }) => void) | null { return null },
    set onclose(value: (() => void) | null) { raw.onclose = value },
    get onclose(): (() => void) | null { return raw.onclose },
    set onerror(value: (() => void) | null) { raw.onerror = value },
    get onerror(): (() => void) | null { return raw.onerror },
    onbufferedamountlow: null,
    send(data: ArrayBuffer | string) {
      const bytes = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength
      try {
        raw.send(typeof data === 'string' ? data : Buffer.from(data))
      } catch (error) {
        console.error('[werift-send-error] bytes=' + bytes, error instanceof Error ? error.message : error)
        throw error
      }
    },
    close() { raw.close() },
  }
}

function adaptNativeDataChannel(raw: NativeDataChannel): RtcDataChannel {
  let onmessage: ((event: { data: ArrayBuffer | string }) => void) | null = null
  return {
    get label(): string { return raw.label },
    get ordered(): boolean { return raw.ordered },
    get readyState() { return raw.readyState as RtcDataChannel['readyState'] },
    get bufferedAmount(): number { return raw.bufferedAmount },
    get binaryType(): string { return raw.binaryType },
    set binaryType(value: string) { raw.binaryType = value },
    set onopen(value: (() => void) | null) { raw.onopen = value },
    get onopen(): (() => void) | null { return raw.onopen },
    set onmessage(value: ((event: { data: ArrayBuffer | string }) => void) | null) {
      onmessage = value
      raw.onmessage = value === null ? null : event => value({ data: normalizeNativeMessageData(event.data) })
    },
    get onmessage(): ((event: { data: ArrayBuffer | string }) => void) | null { return onmessage },
    set onclose(value: (() => void) | null) { raw.onclose = value },
    get onclose(): (() => void) | null { return raw.onclose },
    set onerror(value: (() => void) | null) { raw.onerror = value },
    get onerror(): (() => void) | null { return raw.onerror },
    set onbufferedamountlow(value: (() => void) | null) { raw.onbufferedamountlow = value },
    get onbufferedamountlow(): (() => void) | null { return raw.onbufferedamountlow },
    send(data: ArrayBuffer | string) {
      raw.send(typeof data === 'string' ? data : Buffer.from(data))
    },
    close() { raw.close() },
  }
}

function toArrayBuffer(data: string | Uint8Array): ArrayBuffer | string {
  if (typeof data === 'string') return data
  // `Buffer.prototype.slice()` (unlike `Uint8Array.prototype.slice()`) returns a
  // *view* over the pooled 8 KiB receive buffer, so slicing the underlying
  // ArrayBuffer by byte offset/length is required to extract just the message.
  return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer
}

function normalizeNativeCandidate(candidate: NativeIceCandidate): RtcIceCandidateInit {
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
    sdpMLineIndex: normalizeSdpMLineIndex(json.sdpMLineIndex),
  }
}

function normalizeNativeMessageData(data: unknown): ArrayBuffer | string {
  if (typeof data === 'string') return data
  if (data instanceof ArrayBuffer) return data
  if (ArrayBuffer.isView(data)) {
    return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer
  }
  return new Uint8Array().buffer
}

/**
 * Pick the safe IPv4 host addresses for ICE gathering.
 *
 * On macOS a host exposes many interfaces (WiFi `en0`, Thunderbolt `en1-4`,
 * `bridge*`, Apple Wireless Direct Link `awdl0`/`llw0`, and several VPN `utun*`
 * tunnels whose small MTUs drop large SCTP packets). Let werift/ICE compare
 * physical interfaces and recognized Tailscale paths while filtering other
 * virtual and link-local Host candidates.
 */
export function detectHostIpv4Candidates(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[] | undefined>,
  preferredHostIpv4Candidates: readonly string[] = [],
): string[] {
  const candidates: Array<{ name: string; ip: string; score: number }> = []
  const routePreference = new Map(preferredHostIpv4Candidates.map((ip, index) => [ip, 10_000 - index]))
  for (const [name, addresses = []] of Object.entries(interfaces)) {
    const tailscale = isTailscaleInterface(name, addresses)
    for (const address of addresses) {
      if (address.internal || !isIpv4Family(address.family)) continue
      const ip = address.address
      if (!isUsableIpv4(ip)) continue
      const interfaceScore = tailscale ? 0 : physicalInterfaceScore(name, routePreference.has(ip))
      if (interfaceScore === undefined) continue
      if (tailscale ? !isCgnat(ip) : isCgnat(ip)) continue
      candidates.push({
        name,
        ip,
        score: interfaceScore + (isPrivate(ip) ? 1_000 : 0) + (routePreference.get(ip) ?? 0),
      })
    }
  }
  candidates.sort((left, right) => {
    const score = right.score - left.score
    if (score !== 0) return score
    const name = left.name.localeCompare(right.name, 'en')
    return name === 0 ? left.ip.localeCompare(right.ip, 'en', { numeric: true }) : name
  })
  return [...new Set(candidates.map(candidate => candidate.ip))]
}

export async function detectRouteHostIpv4Candidates(
  targets: readonly string[],
  timeoutMs = 500,
): Promise<string[]> {
  const detected = await Promise.all(targets.map(async target => {
    const routeTarget = parseRouteTarget(target)
    return routeTarget === undefined ? undefined : await detectRouteHostIpv4(routeTarget, timeoutMs).catch(() => undefined)
  }))
  return [...new Set(detected.filter((ip): ip is string => ip !== undefined && isUsableIpv4(ip)))]
}

export function detectHostIpv6Candidates(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[] | undefined>,
  preferredHostIpv4Candidates: readonly string[] = [],
): string[] {
  const routedIpv4s = new Set(preferredHostIpv4Candidates)
  const candidates: string[] = []
  for (const [name, addresses = []] of Object.entries(interfaces)) {
    if (physicalInterfaceScore(name, interfaceHasRoutedIpv4(addresses, routedIpv4s)) === undefined) continue
    for (const { address, internal } of addresses) {
      if (internal) continue
      // Only global unicast candidates. Keep ULA and scoped addresses out of ICE.
      if (/^[23][0-9a-f]{3}:/i.test(address) && !address.includes('%') && isIPv6(address)) {
        candidates.push(address)
      }
    }
  }
  return candidates
}

function shouldUseCandidatePair(pair: WeriftCandidatePair, allowedHostAddresses: ReadonlySet<string>): boolean {
  const candidate = localCandidate(pair)
  if (candidate === undefined) return true
  return shouldUseLocalCandidate(candidate, allowedHostAddresses)
}

export function shouldAdvertiseCandidate(candidate: RtcIceCandidateInit, allowedHostAddresses: ReadonlySet<string>): boolean {
  if (allowedHostAddresses.size === 0) return true
  const parsed = parseIceCandidate(candidate)
  if (parsed === undefined) return true
  return shouldUseLocalCandidate(parsed, allowedHostAddresses)
}

function shouldUseLocalCandidate(candidate: WeriftCandidate, allowedHostAddresses: ReadonlySet<string>): boolean {
  if (candidate.type === 'host') return candidate.host !== undefined && allowedHostAddresses.has(candidate.host)
  if (candidate.type === 'srflx' && candidate.relatedAddress !== undefined) {
    return allowedHostAddresses.has(candidate.relatedAddress)
  }
  return true
}

/**
 * Wrap any RtcPeerConnectionFactory with a backend-agnostic local ICE candidate
 * filter covering both SDP `a=candidate:` lines and trickle `onicecandidate`.
 */
export function wrapLocalCandidateFilterFactory(
  factory: RtcPeerConnectionFactory,
  options: Pick<WeriftFactoryOptions, 'interfaces' | 'readInterfaces' | 'preferredHostIpv4Candidates'> & {
    refreshPreferredHostIpv4Candidates?: () => Promise<readonly string[] | undefined>
  } = {},
  routeCache?: HyperVRouteCache,
): RtcPeerConnectionFactory {
  return {
    create(configuration) {
      let currentPreferred = routeCache !== undefined && hasHyperVSwitch(readInterfaces(options))
        ? routeCache.current()
        : options.preferredHostIpv4Candidates
      let blockedHostAddresses = detectBlockedHostAddresses(
        readInterfaces(options),
        currentPreferred,
      )
      const refreshBlockedAddresses = async (): Promise<void> => {
        const currentInterfaces = readInterfaces(options)
        if (routeCache !== undefined) {
          currentPreferred = hasHyperVSwitch(currentInterfaces)
            ? await routeCache.ensureFresh(currentInterfaces)
            : options.preferredHostIpv4Candidates
          blockedHostAddresses = detectBlockedHostAddresses(currentInterfaces, currentPreferred)
          return
        }
        if (options.refreshPreferredHostIpv4Candidates === undefined) return
        const refreshed = await options.refreshPreferredHostIpv4Candidates().catch(() => undefined)
        if (refreshed === undefined) return
        currentPreferred = refreshed
        blockedHostAddresses = detectBlockedHostAddresses(currentInterfaces, currentPreferred)
      }
      const raw = factory.create(configuration)
      let onIceCandidate: ((event: { candidate: RtcIceCandidateInit | null }) => void) | null = null

      const shouldAllow = (candidate: RtcIceCandidateInit): boolean => {
        if (shouldAdvertiseFilteredLocalCandidate(candidate, blockedHostAddresses)) return true
        configuration.onDiagnostic?.({
          type: 'local-candidate-filtered',
          candidate: summarizeIceCandidate(candidate),
          reason: 'local-host-not-allowed',
        })
        return false
      }

      const filterDescription = (
        description: RtcSessionDescriptionInit,
        emitDiagnostic: boolean,
      ): RtcSessionDescriptionInit => {
        if (description.sdp === undefined || description.sdp.length === 0) return description
        const lineEnding = description.sdp.includes('\r\n') ? '\r\n' : '\n'
        const lines = description.sdp.split(/\r?\n/)
        let changed = false
        const keptLines: string[] = []
        for (const line of lines) {
          if (/^a=candidate:/i.test(line)) {
            const candidate: RtcIceCandidateInit = { candidate: line.slice(2) }
            const allowed = emitDiagnostic
              ? shouldAllow(candidate)
              : shouldAdvertiseFilteredLocalCandidate(candidate, blockedHostAddresses)
            if (!allowed) {
              changed = true
              continue
            }
          }
          keptLines.push(line)
        }
        return changed ? { type: description.type, sdp: keptLines.join(lineEnding) } : description
      }

      raw.onicecandidate = event => {
        if (onIceCandidate === null) return
        if (event.candidate !== null && !shouldAllow(event.candidate)) return
        onIceCandidate(event)
      }

      const rawWithLocalDescription = raw as RtcPeerConnection & {
        readonly localDescription?: RtcSessionDescriptionInit | null
      }

      return {
        get connectionState(): string { return raw.connectionState },
        get iceConnectionState(): string { return raw.iceConnectionState },
        get iceGatheringState(): string { return raw.iceGatheringState },
        get signalingState(): string { return raw.signalingState },
        get localDescription(): RtcSessionDescriptionInit | null | undefined {
          const current = rawWithLocalDescription.localDescription
          return current === undefined || current === null ? current : filterDescription(current, false)
        },
        set onconnectionstatechange(value) { raw.onconnectionstatechange = value },
        get onconnectionstatechange() { return raw.onconnectionstatechange },
        set oniceconnectionstatechange(value) { raw.oniceconnectionstatechange = value },
        get oniceconnectionstatechange() { return raw.oniceconnectionstatechange },
        set onicegatheringstatechange(value) { raw.onicegatheringstatechange = value },
        get onicegatheringstatechange() { return raw.onicegatheringstatechange },
        set onicecandidate(value) { onIceCandidate = value },
        get onicecandidate() { return onIceCandidate },
        set ondatachannel(value) { raw.ondatachannel = value },
        get ondatachannel() { return raw.ondatachannel },
        createDataChannel(label, init) { return raw.createDataChannel(label, init) },
        async createOffer() {
          await refreshBlockedAddresses()
          return filterDescription(await raw.createOffer(), true)
        },
        async createAnswer() {
          await refreshBlockedAddresses()
          return filterDescription(await raw.createAnswer(), true)
        },
        async setLocalDescription(description) {
          await refreshBlockedAddresses()
          return raw.setLocalDescription(description === undefined ? undefined : filterDescription(description, false))
        },
        setRemoteDescription(description) { return raw.setRemoteDescription(description) },
        addIceCandidate(candidate) { return raw.addIceCandidate(candidate) },
        getStats() { return raw.getStats() },
        close() {
          onIceCandidate = null
          raw.onicecandidate = null
          raw.close()
        },
      }
    },
  }
}

export function detectBlockedHostAddresses(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[] | undefined>,
  preferredHostIpv4Candidates: readonly string[] = [],
): Set<string> {
  const allowed = new Set<string>()
  const blocked = new Set<string>()
  const routedIpv4s = new Set(preferredHostIpv4Candidates)
  for (const [name, addresses = []] of Object.entries(interfaces)) {
    const tailscale = isTailscaleInterface(name, addresses)
    const interfaceRouted = interfaceHasRoutedIpv4(addresses, routedIpv4s)
    for (const { address, family, internal } of addresses) {
      if (internal) continue
      const normalized = normalizeHostAddress(address)
      if (normalized.length === 0) continue
      if (tailscale) {
        if ((isCgnat(normalized) || isTailscaleIpv6Address(normalized)) && !isBenchmarkHostAddress(normalized)) {
          allowed.add(normalized)
        } else {
          blocked.add(normalized)
        }
        continue
      }
      const routed = isIpv4Family(family) ? routedIpv4s.has(address) : interfaceRouted
      if (physicalInterfaceScore(name, routed) !== undefined) {
        if (!isBenchmarkHostAddress(normalized)) allowed.add(normalized)
        continue
      }
      blocked.add(normalized)
    }
  }
  for (const address of allowed) blocked.delete(address)
  return blocked
}

export function shouldAdvertiseFilteredLocalCandidate(
  candidate: RtcIceCandidateInit,
  blockedHostAddresses: ReadonlySet<string>,
): boolean {
  const parsed = parseIceCandidate(candidate)
  if (parsed === undefined || parsed.type !== 'host' || parsed.host === undefined) return true
  const rawHost = parsed.host.trim().toLowerCase()
  if (isBenchmarkHostAddress(rawHost)) return false
  if (rawHost.startsWith('::ffff:') && blockedHostAddresses.has(rawHost.slice('::ffff:'.length))) {
    return false
  }
  return !blockedHostAddresses.has(normalizeHostAddress(rawHost))
}

function localCandidate(pair: WeriftCandidatePair): WeriftCandidate | undefined {
  try {
    return pair.localCandidate
  } catch {
    return undefined
  }
}

function summarizeWeriftCandidate(candidate: WeriftCandidate | undefined): RtcCandidateSummary | undefined {
  if (candidate === undefined) return undefined
  const address = summarizeAddress(candidate.host)
  const related = summarizeAddress(candidate.relatedAddress)
  return {
    candidateType: candidate.type === 'host' || candidate.type === 'srflx' || candidate.type === 'prflx' || candidate.type === 'relay'
      ? candidate.type
      : 'unknown',
    ...address,
    ...(candidate.relatedAddress === undefined
      ? {}
      : { relatedAddressFamily: related.addressFamily, relatedAddressScope: related.addressScope }),
  }
}

export function orderIceServersForWerift(iceServers: readonly RtcIceServer[]): RtcIceServer[] {
  return iceServers.map(server => {
    const urls = Array.isArray(server.urls) ? [...server.urls] : [server.urls]
    urls.sort((left, right) => iceUrlScore(left) - iceUrlScore(right))
    return { ...server, urls: Array.isArray(server.urls) ? urls : urls[0] ?? server.urls }
  })
}

function iceUrlScore(url: string): number {
  const value = url.trim().toLowerCase()
  if (value.startsWith('stun:') || value.startsWith('stuns:')) return 0
  if (value.startsWith('turn:') && value.includes('transport=tcp')) return 10
  if (value.startsWith('turns:') && value.includes('transport=tcp')) return 20
  if (value.startsWith('turn:') && value.includes('transport=udp')) return 30
  if (value.startsWith('turns:')) return 40
  if (value.startsWith('turn:')) return 50
  return 100
}

interface ParsedRouteTarget {
  host: string
  port: number
}

function parseRouteTarget(value: string): ParsedRouteTarget | undefined {
  try {
    const url = new URL(value)
    const port = Number(url.port || (url.protocol === 'http:' ? '80' : '443'))
    if (!Number.isSafeInteger(port) || port <= 0 || port > 65_535 || url.hostname.length === 0) return undefined
    return { host: url.hostname, port }
  } catch {
    return undefined
  }
}

async function detectRouteHostIpv4(target: ParsedRouteTarget, timeoutMs: number): Promise<string | undefined> {
  const socket = createSocket('udp4')
  try {
    return await new Promise<string | undefined>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup()
        resolve(undefined)
      }, timeoutMs)
      const cleanup = () => {
        clearTimeout(timer)
        socket.off('error', onError)
      }
      const onError = (error: Error) => {
        cleanup()
        reject(error)
      }
      socket.once('error', onError)
      socket.connect(target.port, target.host, () => {
        cleanup()
        const address = socket.address()
        resolve(typeof address === 'string' ? undefined : address.address)
      })
    })
  } finally {
    socket.close()
  }
}

const DEFAULT_ROUTE_CACHE_TTL_MS = 30_000
const DEFAULT_ROUTE_FAILURE_RETRY_MS = 2_000

interface HyperVRouteCache {
  current(): readonly string[]
  needsRefresh(interfaces: NodeJS.Dict<NetworkInterfaceInfo[] | undefined>): boolean
  refresh(interfaces: NodeJS.Dict<NetworkInterfaceInfo[] | undefined>): Promise<readonly string[]>
  ensureFresh(interfaces: NodeJS.Dict<NetworkInterfaceInfo[] | undefined>): Promise<readonly string[]>
}

function isCacheableFactoryOptions(options: WeriftFactoryOptions): boolean {
  return options.interfaces === undefined
    && options.readInterfaces === undefined
    && options.preferredHostIpv4Candidates === undefined
    && options.routeTargets === undefined
    && options.routeCacheTtlMs === undefined
    && options.routeFailureRetryMs === undefined
    && options.now === undefined
    && options.detectGatewayHostIpv4Candidates === undefined
}

function readInterfaces(
  options: Pick<WeriftFactoryOptions, 'interfaces' | 'readInterfaces'>,
): NodeJS.Dict<NetworkInterfaceInfo[] | undefined> {
  return options.readInterfaces?.() ?? options.interfaces ?? networkInterfaces()
}

function createHyperVRouteCache(options: WeriftFactoryOptions): HyperVRouteCache | undefined {
  if (options.preferredHostIpv4Candidates !== undefined) return undefined
  const canProbeGateways = process.platform === 'win32' || options.detectGatewayHostIpv4Candidates !== undefined
  const hasRouteTargets = (options.routeTargets?.length ?? 0) > 0
  if (!canProbeGateways && !hasRouteTargets) return undefined
  if (!canProbeGateways && options.interfaces === undefined && options.readInterfaces === undefined) return undefined

  const ttlMs = options.routeCacheTtlMs ?? DEFAULT_ROUTE_CACHE_TTL_MS
  const failureRetryMs = options.routeFailureRetryMs ?? DEFAULT_ROUTE_FAILURE_RETRY_MS
  const now = options.now ?? Date.now
  const gatewayProbe: (timeoutMs: number) => Promise<{ candidates: readonly string[]; ok: boolean }> =
    options.detectGatewayHostIpv4Candidates !== undefined
      ? async timeoutMs => {
          try {
            return { candidates: await options.detectGatewayHostIpv4Candidates!(timeoutMs), ok: true }
          } catch {
            return { candidates: [], ok: false }
          }
        }
      : process.platform === 'win32'
        ? probeWindowsGatewayHostIpv4Candidates
        : async () => ({ candidates: [], ok: true })

  let cachedPreferred: readonly string[] = []
  let lastSignature = ''
  let lastResolvedAt: number | undefined
  let lastRetryDelayMs = ttlMs
  let probeGeneration = 0
  let inFlight: { signature: string; generation: number; promise: Promise<readonly string[]> } | undefined

  const needsRefresh = (interfaces: NodeJS.Dict<NetworkInterfaceInfo[] | undefined>): boolean => {
    if (!hasHyperVSwitch(interfaces)) {
      if (lastSignature !== '' || lastResolvedAt !== undefined) {
        probeGeneration += 1
        inFlight = undefined
        lastSignature = ''
        lastResolvedAt = undefined
        cachedPreferred = []
      }
      return false
    }
    const nextSignature = hyperVInterfaceSignature(interfaces)
    if (lastResolvedAt === undefined || nextSignature !== lastSignature) return true
    const elapsed = now() - lastResolvedAt
    return elapsed < 0 || elapsed >= lastRetryDelayMs
  }

  const refresh = async (interfaces: NodeJS.Dict<NetworkInterfaceInfo[] | undefined>): Promise<readonly string[]> => {
    if (!hasHyperVSwitch(interfaces)) {
      probeGeneration += 1
      inFlight = undefined
      lastSignature = ''
      lastResolvedAt = undefined
      cachedPreferred = []
      return cachedPreferred
    }
    const probeSignature = hyperVInterfaceSignature(interfaces)
    if (inFlight !== undefined && inFlight.signature === probeSignature) {
      return await inFlight.promise
    }
    const generation = ++probeGeneration
    const promise = detectHyperVRouteHostIpv4Candidates(
      options.routeTargets ?? [],
      options.routeProbeTimeoutMs,
      gatewayProbe,
    ).then(({ candidates, ok }) => {
      if (generation === probeGeneration) {
        cachedPreferred = candidates
        lastSignature = probeSignature
        lastResolvedAt = now()
        const hasUnverifiedCustomSwitch = probeSignature.length > 0 && candidates.length === 0
        lastRetryDelayMs = !ok || hasUnverifiedCustomSwitch ? failureRetryMs : ttlMs
      }
      return candidates
    }).finally(() => {
      if (inFlight?.generation === generation) inFlight = undefined
    })
    inFlight = { signature: probeSignature, generation, promise }
    return await promise
  }

  return {
    current: () => cachedPreferred,
    needsRefresh,
    refresh,
    ensureFresh: interfaces => (needsRefresh(interfaces) ? refresh(interfaces) : Promise.resolve(cachedPreferred)),
  }
}

async function detectHyperVRouteHostIpv4Candidates(
  routeTargets: readonly string[],
  timeoutMs: number | undefined,
  probeGateways: (timeoutMs: number) => Promise<{ candidates: readonly string[]; ok: boolean }> = probeWindowsGatewayHostIpv4Candidates,
): Promise<{ candidates: string[]; ok: boolean }> {
  const effectiveTimeout = timeoutMs ?? 500
  const [probeCandidates, gatewayResult] = await Promise.all([
    routeTargets.length > 0 ? detectRouteHostIpv4Candidates(routeTargets, effectiveTimeout) : Promise.resolve([]),
    probeGateways(effectiveTimeout).catch(() => ({ candidates: [] as readonly string[], ok: false })),
  ])
  return {
    candidates: [...new Set([
      ...probeCandidates,
      ...gatewayResult.candidates.filter(ip => isUsableIpv4(ip) && !isCgnat(ip)),
    ])],
    ok: gatewayResult.ok,
  }
}

function hasHyperVSwitch(interfaces: NodeJS.Dict<NetworkInterfaceInfo[] | undefined>): boolean {
  return Object.keys(interfaces).some(name => HYPERV_SWITCH.test(name))
}

function hyperVInterfaceSignature(interfaces: NodeJS.Dict<NetworkInterfaceInfo[] | undefined>): string {
  const entries: string[] = []
  for (const [name, addresses = []] of Object.entries(interfaces)) {
    const switchName = HYPERV_SWITCH.exec(name)?.[1]?.trim()
    if (!switchName || HYPERV_INTERNAL_SWITCH.test(switchName)) continue
    for (const address of addresses) {
      if (address.internal || !isIpv4Family(address.family) || !isUsableIpv4(address.address)) continue
      entries.push(`${name}=${address.address}`)
    }
  }
  entries.sort()
  return entries.join('|')
}

function interfaceHasRoutedIpv4(
  addresses: readonly NetworkInterfaceInfo[],
  routedIpv4s: ReadonlySet<string>,
): boolean {
  if (routedIpv4s.size === 0) return false
  return addresses.some(entry => !entry.internal && isIpv4Family(entry.family) && routedIpv4s.has(entry.address))
}

function parseIceCandidate(candidate: RtcIceCandidateInit): WeriftCandidate | undefined {
  const value = candidate.candidate?.trim()
  if (value === undefined || value.length === 0) return undefined
  const parts = value.replace(/^candidate:/, '').split(/\s+/)
  const typeIndex = parts.indexOf('typ')
  if (typeIndex < 0) return undefined
  const host = parts[4]
  const type = parts[typeIndex + 1]
  const relatedAddressIndex = parts.indexOf('raddr')
  return {
    ...(host === undefined ? {} : { host }),
    ...(type === undefined ? {} : { type }),
    ...(relatedAddressIndex < 0 || parts[relatedAddressIndex + 1] === undefined
      ? {}
      : { relatedAddress: parts[relatedAddressIndex + 1] }),
  }
}

const VIRTUAL_INTERFACE_PATTERN = /^(utun|tun|tap|ppp|bridge|awdl|llw|gif|stf|anpi|ap\d|vmnet|docker|br-|vboxnet|lo|flclash|mihomo|clash|meta|sing-?box|tailscale|zerotier|zt[0-9a-f]|wg\d|wintun|proton|surge)/
const HYPERV_SWITCH = /^vEthernet \((.+)\)$/i
const HYPERV_INTERNAL_SWITCH = /^(?:wsl|default switch|nat|internal|private)\b/i

function physicalInterfaceScore(name: string, routed = false): number | undefined {
  const value = name.toLowerCase()
  if (value.startsWith('veth')) {
    // Linux veth pairs and internal switches are never uplinks. A custom
    // Hyper-V name alone cannot tell us which address carries the route.
    const switchName = HYPERV_SWITCH.exec(value)?.[1]?.trim()
    if (!switchName || HYPERV_INTERNAL_SWITCH.test(switchName)) return undefined
    if (switchName !== 'external switch' && !routed) return undefined
  }
  if (VIRTUAL_INTERFACE_PATTERN.test(value)) {
    return undefined
  }
  if (/^(eth|eno|ens|enp)/.test(value)) return 500
  if (/^(en|wlan|wl|wifi|wi-fi)/.test(value)) return 450
  return 300
}

function isIpv4Family(family: string | number): boolean {
  return family === 'IPv4' || family === 4
}

function parseIpv4Parts(ip: string): number[] | undefined {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return undefined
  return parts
}

function isBenchmarkIpv4Parts(parts: readonly number[]): boolean {
  // Benchmark addresses (RFC 2544: 198.18.0.0/15) are commonly assigned to proxy TUN interfaces.
  return parts[0] === 198 && (parts[1] === 18 || parts[1] === 19)
}

function isBenchmarkHostAddress(host: string): boolean {
  const normalized = host.trim().toLowerCase()
  const ipv4Parts = parseIpv4Parts(normalized)
  if (ipv4Parts !== undefined) return isBenchmarkIpv4Parts(ipv4Parts)
  if (normalized.startsWith('::ffff:')) {
    const mappedParts = parseIpv4Parts(normalized.slice('::ffff:'.length))
    if (mappedParts !== undefined) return isBenchmarkIpv4Parts(mappedParts)
    const canonical = normalizeHostAddress(normalized)
    if (canonical.startsWith('::ffff:c612:') || canonical.startsWith('::ffff:c613:')) return true
  }
  return false
}

function normalizeHostAddress(address: string): string {
  const trimmed = address.trim().toLowerCase()
  const zoneIndex = trimmed.indexOf('%')
  const withoutZone = zoneIndex < 0 ? trimmed : trimmed.slice(0, zoneIndex)
  if (!withoutZone.includes(':')) return withoutZone
  try {
    const hostname = new URL(`http://[${withoutZone}]/`).hostname
    return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
  } catch {
    return withoutZone
  }
}

function isTailscaleIpv6Address(address: string): boolean {
  return address.startsWith('fd7a:115c:a1e0:')
}

function isUsableIpv4(ip: string): boolean {
  const parts = parseIpv4Parts(ip)
  if (parts === undefined) return false
  if (parts[0] === 0 || parts[0] === 127 || parts[0] >= 224) return false
  if (parts[0] === 169 && parts[1] === 254) return false
  if (isBenchmarkIpv4Parts(parts)) return false
  return true
}

function isCgnat(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127
}

function isPrivate(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4) return false
  if (parts[0] === 10) return true
  if (parts[0] === 192 && parts[1] === 168) return true
  return parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31
}
