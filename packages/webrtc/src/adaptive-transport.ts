import { ControlLease } from './control-lease.js'
import { waitForRelayCapacity } from './websocket-backpressure.js'
import {
  AGENT_SHARE_CAPABILITY,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  FAST_LAN_CAPABILITY,
  FAST_LAN_TIMEOUT_MS,
  PROTOCOL_VERSION,
  errorCodeSchema,
  type ErrorCode,
  WEBRTC_RESUME_CAPABILITY,
  RELAY_RESUME_CAPABILITY,
  type ConnectionLeaseAck,
  acceptNegotiatedCapabilities,
  createControlFrame,
  createRelayDataFrame,
  decodeControlFrame,
  decodeRelayDataFrame,
  encodeControlFrame,
  encodeRelayDataFrame,
  fromBase64Url,
  toBase64Url,
  type ControlFrameByteLimits,
  type ConnectAcceptedPayload,
  type HelloAckPayload,
  type RelayPayload,
  type SecureHandshakePayload,
  type SelectedTransport,
  type TransportSelectedPayload,
  type TransportStats,
  isHeartbeatTimeoutClose,
  isServerShutdownClose,
} from '@ds-harness-remote/protocol'
import {
  browserRtcFactory,
  type RtcIceServer,
  type RtcPeerConnectionFactory,
  RtcConnectError,
  RtcDataChannelTransport,
  type RtcCloseDiagnostic,
  type RtcConnectionDiagnostics,
  type RtcConnectionDetails,
  type RtcDiagnosticEvent,
  type RtcSelectedTransport,
  type RtcSignal,
} from './rtc.js'
import { BaseTransport } from './transport.js'

type RelayAssignment = Pick<ConnectAcceptedPayload, 'relayEndpoint' | 'relayTicket' | 'relayNodeId' | 'relayEpoch'>

// A hint only: a new connection still authenticates both endpoints.
export function recentLanSuccess(savedAt: number, now = Date.now()): boolean {
  return savedAt > 0 && now >= savedAt && now - savedAt < 30 * 60_000
}

export interface AdaptiveTransportOptions {
  role: 'client'
  deviceId: string
  accessToken: string
  refreshAccessToken?: () => Promise<string>
  targetDeviceId: string
  grantId?: string
  capabilities?: string[]
  preferredTransports?: Array<'lan' | 'p2p' | 'turn' | 'relay'>
  /** Caller has a recent authenticated LAN path on a local-capable network. */
  fastLan?: boolean
  failOnWebRtcFallback?: boolean
  onParallelConnections?: () => void
  onConnectAccepted?: (info: { parallelConnections: boolean; turnAvailable: boolean }) => void
  /** Primary data socket only. Never classify its code as a control close. */
  onRelayClose?: (code: number) => void
  /** Report only a selected Relay path, never a spare assignment or its attach ticket. */
  onRelayPath?: (phase: 'starting' | 'ready', relay: NonNullable<AdaptiveConnectionDetails['relay']>) => void
  onWebRtcStarted?: (timeoutMs: number) => void
  forceRelay?: boolean
  /** Select Relay for initial setup only on routes that do not request LAN; LAN always negotiates WebRTC first. */
  relayFirst?: boolean
  /** Control authorization only, ending at connect.accepted. */
  handshakeTimeoutMs?: number
  /** Opt in to the configured Server budget; other clients retain their local ceiling. */
  useServerNegotiateTimeout?: boolean
  negotiateTimeoutMs?: number
  iceServersTimeoutMs?: number
  signal?: AbortSignal
  rtcFactory?: RtcPeerConnectionFactory
  fetchIceServers?: (connectionId: string, signal?: AbortSignal) => Promise<RtcIceServer[]>
  onWebRtcFallback?: (error: Error, diagnostics?: RtcConnectionDiagnostics) => void
  onWebRtcDiagnostic?: (event: RtcDiagnosticEvent) => void
  /** Payload-free diagnostics for an established carrier closing. */
  onDisconnect?: (event: AdaptiveDisconnectDiagnostic) => void
}

export interface AdaptiveDisconnectDiagnostic {
  rtcClose?: RtcCloseDiagnostic
  rediscoverGateway?: boolean
  reason: 'control-closed' | 'control-error' | 'invalid-control-frame' | 'webrtc-closed'
  closeCode?: number
  errorCode?: ErrorCode
  closeReason?: string
  /** Selected data-plane transport of an established WebRTC path that closed. */
  transport?: 'lan' | 'p2p' | 'turn'
}

export interface AdaptiveConnectionDetails {
  fastLan?: 'hit' | 'miss'
  /** Milestones since socket creation, except Relay socket, attach, ICE fetch and Noise which are phase durations. */
  timings?: {
    relaySocketOpenMs?: number
    relayAttachMs?: number
    controlReadyMs?: number
    acceptedMs?: number
    clientIceMs?: number
    rtcReadyMs?: number
    noiseReadyMs?: number
  }
  connectionId?: string
  connectedAt?: number
  heartbeatIntervalMs?: number
  lastControlReceivedAt?: number
  lastControlSentAt?: number
  recoveryExpiresAt?: number
  controlChannelUrl: string
  controlChannelState: 'connecting' | 'open' | 'closing' | 'closed'
  preferredTransports: Array<'lan' | 'p2p' | 'turn' | 'relay'>
  negotiatedCapabilities: string[]
  webRtcEnabled: boolean
  relay?: { path: 'control' } | { path: 'node'; host?: string; id?: string }
  webRtc?: RtcConnectionDetails
}

export const DEFAULT_ADAPTIVE_CAPABILITIES = [WEBRTC_RESUME_CAPABILITY, RELAY_RESUME_CAPABILITY, 'transport.lan', 'transport.p2p', 'transport.turn', 'transport.relay', 'transport.relay.attach', 'harness.api.v1'] as const
const DEFAULT_PREFERRED_TRANSPORTS = ['lan', 'p2p', 'turn', 'relay'] as const

/**
 * Client-side adaptive transport: `p2p -> turn -> relay` (webrtc plan §4/§6.4).
 *
 * Owns the Server control WebSocket and negotiates the data plane after
 * `connect.accepted`. WebRTC (initiator) is attempted first unless
 * `forceRelay` is set or no RTC backend is available; every failure path
 * closes the RTC state and falls back to the WebSocket Relay data plane.
 * Noise IK always runs over `secure.handshake` control frames; only the Noise
 * ciphertext moves to the DataChannel once WebRTC is established.
 */
export class AdaptiveTransport extends BaseTransport {
  private readonly handshakeHandlers = new Set<(step: number, data: Uint8Array) => void>()
  private readonly sequencedHandlers = new Set<(counter: number | undefined, data: Uint8Array) => void>()
  private socket?: WebSocket
  private dataSocket?: WebSocket
  private connectionId?: string
  private relayCounter = 0
  private bytesSent = 0
  private bytesReceived = 0
  private dataMode: 'relay' | 'webrtc' = 'relay'
  private selected?: SelectedTransport
  private rtc?: RtcDataChannelTransport
  private readyResolve?: () => void
  private readyReject?: (error: Error) => void
  private handshakeTimer?: ReturnType<typeof setTimeout>
  private lifetime?: AbortController
  private removeAbort?: () => void
  private webrtcEnabled = true
  private serverNegotiateTimeoutMs?: number
  private negotiatedCapabilities: string[] = ['transport.relay']
  private controlFrameLimits: ControlFrameByteLimits = {}
  private connectedAt?: number
  private heartbeatIntervalMs?: number
  private lastControlReceivedAt?: number
  private lastControlSentAt?: number
  private lastRtcDiagnostics?: RtcConnectionDiagnostics
  private relayAssignment?: RelayAssignment
  private dataReady = false
  private dataSocketTimer?: ReturnType<typeof setTimeout>
  private isUpgradedLegActive?: () => boolean
  private recoveryTicket?: string
  private relayRecoveryTicket?: string
  private lease?: ControlLease
  private recoveryTimer?: ReturnType<typeof setTimeout>
  private recoveryOpeningTimer?: ReturnType<typeof setTimeout>
  private recoveryAttempt = 0
  private controlReady = false
  private offered: readonly string[] = []
  private fastLan = false
  private probeResult?: 'hit' | 'miss'
  private dialStarted = 0
  private noiseStarted?: number
  private timings: NonNullable<AdaptiveConnectionDetails['timings']> = {}
  private parallelConnectionsSupported?: boolean

  constructor(
    private readonly url: string,
    private readonly options: AdaptiveTransportOptions,
  ) {
    super()
  }

  async connect(): Promise<void> {
    if (this.socket !== undefined || this.connectedAt !== undefined) return
    this.probeResult = undefined
    return this.dial(this.options.fastLan === true)
  }

  private async dial(probe: boolean): Promise<void> {
    throwIfAborted(this.options.signal)
    this.fastLan = false
    const base = this.options.capabilities ?? DEFAULT_ADAPTIVE_CAPABILITIES
    this.offered = base.filter(c => c !== FAST_LAN_CAPABILITY)
    if (probe && !this.options.forceRelay && base.includes('transport.lan')
      && (this.options.preferredTransports ?? DEFAULT_PREFERRED_TRANSPORTS).includes('lan')
      && (this.options.rtcFactory || typeof RTCPeerConnection !== 'undefined')) {
      this.offered = [...this.offered, FAST_LAN_CAPABILITY]
    }
    const lifetime = new AbortController()
    this.lifetime = lifetime
    this.dialStarted = performance.now()
    this.timings = {}
    this.noiseStarted = undefined
    this.webrtcEnabled = true
    this.serverNegotiateTimeoutMs = undefined
    this.dataMode = 'relay'
    this.isUpgradedLegActive = undefined
    this.selected = undefined
    this.connectedAt = undefined
    this.relayCounter = 0
    this.parallelConnectionsSupported = undefined
    this.socket = new WebSocket(this.url)
    this.controlFrameLimits = {}
    this.socket.binaryType = 'arraybuffer'
    await new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve
      this.readyReject = reject
      const onAbort = () => this.endConnection(new Error('Adaptive connection was aborted'))
      this.options.signal?.addEventListener('abort', onAbort, { once: true })
      this.removeAbort = () => this.options.signal?.removeEventListener('abort', onAbort)
      this.handshakeTimer = setTimeout(
        () => this.endConnection(Object.assign(new Error('Adaptive control handshake timed out'), { code: 'TRANSPORT_SETUP_FAILED' })),
        this.options.handshakeTimeoutMs ?? 15_000,
      )
      const socket = this.socket!
      socket.onmessage = event => { if (this.socket === socket) void this.handleSocketMessage(event.data, lifetime) }
      socket.onopen = () => {
        if (this.lifetime !== lifetime) return
        this.sendControl('hello', {
          role: this.options.role,
          deviceId: this.options.deviceId,
          accessToken: this.options.accessToken,
          protocols: [PROTOCOL_VERSION],
          capabilities: this.offered,
          ...(this.options.grantId === undefined ? {} : {
            share: { grantId: this.options.grantId, hostDeviceId: this.options.targetDeviceId },
          }),
        })
      }
      socket.onerror = () => {
        if (this.lifetime !== lifetime || this.socket !== socket) return
        const code = this.connectedAt === undefined ? 'TRANSPORT_SETUP_FAILED' : 'TRANSPORT_CLOSED'
        this.controlLost(Object.assign(new Error('Control socket failed'), { code }), { reason: 'control-error' })
      }
      socket.onclose = event => {
        if (this.lifetime === lifetime && this.socket === socket) this.controlLost(adaptiveControlCloseError(event), { reason: 'control-closed', closeCode: event.code, closeReason: event.reason })
      }
    })
  }

  async send(data: Uint8Array): Promise<void> {
    if (this.lease && !this.lease.valid()) throw new Error('Control lease expired')
    if (this.connectionId === undefined) throw new Error('adaptive transport has not been authorized')
    if (this.dataMode === 'webrtc') {
      const rtc = this.rtc
      if (rtc === undefined) throw new Error('webrtc data channel is not available')
      this.bytesSent += data.byteLength
      await rtc.send(data)
      return
    }
    const socket = this.dataSocket ?? this.socket
    if (socket?.readyState !== WebSocket.OPEN) throw new Error('adaptive transport is not connected')
    await waitForRelayCapacity(socket)
    const payload = {
      connectionId: this.connectionId,
      targetDeviceId: this.options.targetDeviceId,
      counter: this.relayCounter,
      ciphertext: toBase64Url(data),
    } satisfies RelayPayload
    if (this.dataSocket !== undefined) {
      this.dataSocket.send(encodeRelayDataFrame(createRelayDataFrame('relay', payload), this.controlFrameLimits))
    }
    else this.sendControl('relay', payload)
    this.bytesSent += data.byteLength
    this.relayCounter += 1
  }

  connectionInfo(): { connectionId: string; localDeviceId: string; remoteDeviceId: string } {
    if (this.connectionId === undefined) throw new Error('adaptive transport has not been authorized')
    return {
      connectionId: this.connectionId,
      localDeviceId: this.options.deviceId,
      remoteDeviceId: this.options.targetDeviceId,
    }
  }

  getParallelConnectionsSupported(): boolean | undefined {
    return this.parallelConnectionsSupported
  }

  private relayPath(phase: 'starting' | 'ready'): AdaptiveConnectionDetails['relay'] {
    if (this.selected !== 'relay') return
    const assignment = this.relayAssignment
    if (assignment?.relayEndpoint === undefined) {
      return this.socket?.readyState === WebSocket.OPEN ? { path: 'control' } : undefined
    }
    if (phase === 'ready' && (!this.dataReady || this.dataSocket?.readyState !== WebSocket.OPEN)) return
    // React Native's URL.host does not support WebSocket URLs.
    const host = assignment.relayEndpoint.match(/^wss?:\/\/(?:[^/?#]*@)?([^@/?#]+)/i)?.[1]
    return { path: 'node', host, id: assignment.relayNodeId }
  }

  private reportRelayPath(phase: 'starting' | 'ready'): void {
    if (!this.options.onRelayPath) return
    const relay = this.relayPath(phase)
    if (!relay) return
    try { this.options.onRelayPath(phase, relay) } catch { /* Diagnostics cannot interrupt transport selection. */ }
  }

  async connectionDetails(): Promise<AdaptiveConnectionDetails> {
    const remainingMs = this.lease?.remainingMs()
    const relay = this.relayPath('ready')
    return {
      ...(this.connectionId === undefined ? {} : { connectionId: this.connectionId }),
      ...(this.probeResult && { fastLan: this.probeResult }),
      timings: { ...this.timings },
      ...(this.connectedAt === undefined ? {} : { connectedAt: this.connectedAt }),
      ...(this.heartbeatIntervalMs === undefined ? {} : { heartbeatIntervalMs: this.heartbeatIntervalMs }),
      ...(this.lastControlReceivedAt === undefined ? {} : { lastControlReceivedAt: this.lastControlReceivedAt }),
      ...(this.lastControlSentAt === undefined ? {} : { lastControlSentAt: this.lastControlSentAt }),
      recoveryExpiresAt: remainingMs === undefined ? undefined : Date.now() + remainingMs,
      controlChannelUrl: this.url,
      controlChannelState: socketState(this.socket?.readyState),
      preferredTransports: this.options.forceRelay === true
        ? ['relay']
        : [...(this.options.preferredTransports ?? DEFAULT_PREFERRED_TRANSPORTS)],
      negotiatedCapabilities: [...this.negotiatedCapabilities],
      webRtcEnabled: this.webrtcEnabled,
      ...(relay === undefined ? {} : { relay }),
      ...(this.rtc === undefined ? {} : { webRtc: await this.rtc.connectionDetails() }),
    }
  }

  async sendHandshake(step: number, data: Uint8Array): Promise<void> {
    if (this.socket?.readyState !== WebSocket.OPEN || this.connectionId === undefined) {
      throw new Error('adaptive transport has not been authorized')
    }
    if (step === 1) this.noiseStarted = performance.now()
    this.sendControl('secure.handshake', {
      connectionId: this.connectionId,
      targetDeviceId: this.options.targetDeviceId,
      step,
      data: toBase64Url(data),
    } satisfies SecureHandshakePayload)
  }

  onHandshake(cb: (step: number, data: Uint8Array) => void): () => void {
    this.handshakeHandlers.add(cb)
    return () => this.handshakeHandlers.delete(cb)
  }

  onSequencedMessage(cb: (counter: number | undefined, data: Uint8Array) => void): () => void {
    this.sequencedHandlers.add(cb)
    return () => this.sequencedHandlers.delete(cb)
  }

  async close(): Promise<void> {
    this.endConnection()
  }

  getStats(): TransportStats {
    const webrtcConnected = this.dataMode === 'webrtc' && this.rtc?.getStats().connected === true
    const relayConnected = this.dataMode === 'relay'
      && (this.dataSocket?.readyState === WebSocket.OPEN && this.dataReady || this.socket?.readyState === WebSocket.OPEN)
      && this.connectionId !== undefined
    const connected = webrtcConnected || relayConnected
    let mode: TransportStats['mode'] = 'Disconnected'
    if (this.selected === 'relay') mode = relayConnected ? 'Relay' : 'Disconnected'
    else if (this.selected === 'lan' || this.selected === 'turn' || this.selected === 'p2p') {
      mode = webrtcConnected ? this.rtc!.getStats().mode : 'Disconnected'
    }
    return { mode, connected, bytesSent: this.bytesSent, bytesReceived: this.bytesReceived }
  }

  private async handleSocketMessage(raw: string | ArrayBuffer | Blob, lifetime: AbortController): Promise<void> {
    if (this.lifetime !== lifetime) return
    try {
      if (typeof raw !== 'string') throw new Error('Adaptive control frames must be text JSON')
      const frame = decodeControlFrame(raw, this.controlFrameLimits)
      this.lastControlReceivedAt = Date.now()
      if (frame.type === 'hello.ack') {
        this.controlReady = true
        const payload = frame.payload as Partial<HelloAckPayload>
        if (payload.protocol !== PROTOCOL_VERSION) throw new Error('Server selected an unsupported protocol version')
        this.heartbeatIntervalMs = payload.heartbeatIntervalMs
        this.negotiatedCapabilities = acceptNegotiatedCapabilities(this.offered, payload.capabilities)
        this.controlFrameLimits = {
          maxControlFrameBytes: payload.maxControlFrameBytes,
          maxRelayFrameBytes: payload.maxRelayFrameBytes,
        }
        const preferredTransports = this.negotiatedTransports()
        if (preferredTransports.length === 0) {
          throw new Error('Server did not negotiate a supported transport capability')
        }
        if (payload.webrtcEnabled === false) this.webrtcEnabled = false
        if (typeof payload.webrtcFallbackTimeoutMs === 'number'
          && Number.isSafeInteger(payload.webrtcFallbackTimeoutMs)
          && payload.webrtcFallbackTimeoutMs > 0) {
          this.serverNegotiateTimeoutMs = payload.webrtcFallbackTimeoutMs
        }
        if (this.lease) {
          if (!this.negotiatedCapabilities.includes(this.dataMode === 'webrtc' ? WEBRTC_RESUME_CAPABILITY : RELAY_RESUME_CAPABILITY)) throw new Error('Server no longer supports control recovery')
          clearTimeout(this.recoveryOpeningTimer)
          this.recoveryAttempt = 0
          this.lease.tick(true)
          return
        }
        this.timings.controlReadyMs = Math.round(performance.now() - this.dialStarted)
        if (this.options.grantId !== undefined && !this.negotiatedCapabilities.includes(AGENT_SHARE_CAPABILITY)) {
          throw new Error('Agent sharing unavailable')
        }
        this.sendControl('connect.request', {
          ...(this.options.grantId === undefined ? {} : { grantId: this.options.grantId }),
          hostDeviceId: this.options.targetDeviceId,
          preferredTransports,
        })
        return
      }
      if (frame.type === 'connect.accepted') {
        if (this.connectionId !== undefined) throw new Error('Duplicate connect.accepted')
        const payload = frame.payload as Partial<ConnectAcceptedPayload>
        if (typeof payload.connectionId !== 'string' || payload.connectionId.length === 0) {
          throw new Error('connect.accepted did not include a connectionId')
        }
        if (this.options.grantId !== undefined && (payload.recoveryTicket || payload.relayRecoveryTicket)) {
          throw new Error('Unexpected share recovery ticket')
        }
        this.timings.acceptedMs = Math.round(performance.now() - this.dialStarted)
        this.connectionId = payload.connectionId
        if (this.options.useServerNegotiateTimeout && typeof payload.webrtcFallbackTimeoutMs === 'number') {
          this.serverNegotiateTimeoutMs = payload.webrtcFallbackTimeoutMs
        }
        if (payload.fastLan) {
          if (!this.webrtcEnabled || !this.negotiatedCapabilities.includes(FAST_LAN_CAPABILITY)
            || !this.negotiatedTransports().includes('lan')) throw new Error('Unnegotiated fast LAN probe')
          this.fastLan = true
        }
        this.parallelConnectionsSupported = payload.parallelConnections === true
        this.options.onConnectAccepted?.({
          parallelConnections: this.parallelConnectionsSupported,
          turnAvailable: this.webrtcEnabled && this.negotiatedCapabilities.includes('transport.turn'),
        })
        if (!this.fastLan && this.parallelConnectionsSupported) this.options.onParallelConnections?.()
        if (this.negotiatedCapabilities.includes(WEBRTC_RESUME_CAPABILITY)) this.recoveryTicket = payload.recoveryTicket
        if (this.negotiatedCapabilities.includes(RELAY_RESUME_CAPABILITY)) this.relayRecoveryTicket = payload.relayRecoveryTicket
        const assignment = payload as RelayAssignment
        if (typeof assignment.relayEndpoint === 'string' && typeof assignment.relayTicket === 'string') {
          this.relayAssignment = assignment
        }
        this.clearHandshake()
        void this.negotiate(lifetime.signal).catch(error => {
          if (this.lifetime === lifetime) this.endConnection(error instanceof Error ? error : new Error('Adaptive transport negotiation failed'))
        })
        return
      }
      if (frame.type === 'connection.lease.ack') {
        if (!this.lease) throw new Error('Unexpected connection lease')
        this.lease.acknowledge(frame.payload as ConnectionLeaseAck)
        return
      }
      if (frame.type === 'connect.rejected' || frame.type === 'error') {
        const payload = frame.payload as { message?: unknown; code?: unknown; retryable?: unknown }
        const message = typeof payload.message === 'string' ? payload.message : 'Server rejected the connection'
        const failure = Object.assign(new Error(message), { code: payload.code, retryable: payload.retryable })
        const code = errorCodeSchema.safeParse(payload.code)
        this.endConnection(failure, {
          reason: payload.retryable === true ? 'control-error' : 'invalid-control-frame',
          ...(code.success ? { errorCode: code.data } : {}),
        })
        return
      }
      if (frame.type === 'relay') {
        if (this.dataSocket !== undefined) return
        if (this.dataMode !== 'relay') return
        this.handleRelay(frame.payload as Partial<RelayPayload>)
        return
      }
      if (frame.type === 'secure.handshake') {
        const payload = frame.payload as Partial<SecureHandshakePayload>
        if (payload.connectionId !== this.connectionId
          || payload.targetDeviceId !== this.options.deviceId
          || !Number.isSafeInteger(payload.step)
          || typeof payload.data !== 'string') {
          throw new Error('Received a secure handshake frame for an unknown connection')
        }
        const data = fromBase64Url(payload.data)
        for (const handler of this.handshakeHandlers) handler(payload.step!, data)
        return
      }
      if (frame.type === 'signal.answer') {
        const payload = frame.payload as { connectionId?: unknown; targetDeviceId?: unknown; sdp?: unknown }
        if (payload.connectionId === this.connectionId && typeof payload.sdp === 'string') {
          this.rtc?.handleSignal({ type: 'answer', sdp: payload.sdp })
        }
        return
      }
      if (frame.type === 'signal.ice') {
        const payload = frame.payload as { connectionId?: unknown; candidate?: unknown }
        if (payload.connectionId === this.connectionId && isObject(payload.candidate)) {
          this.rtc?.handleSignal({ type: 'ice', candidate: payload.candidate })
        }
        return
      }
      if (frame.type === 'signal.offer' || frame.type === 'transport.selected') return
      if (frame.type === 'ping') this.sendControl('pong', frame.payload)
    } catch (error) {
      const failure = error instanceof Error ? error : new Error('Invalid adaptive control frame')
      if (!('code' in failure)) Object.assign(failure, { code: 'INVALID_MESSAGE' })
      const code = errorCodeSchema.safeParse((failure as Error & { code?: unknown }).code)
      this.endConnection(failure, { reason: 'invalid-control-frame', ...(code.success ? { errorCode: code.data } : {}) })
    }
  }

  private handleRelay(payload: Partial<RelayPayload>): void {
    if (payload.connectionId !== this.connectionId
      || payload.targetDeviceId !== this.options.deviceId
      || !Number.isSafeInteger(payload.counter)
      || typeof payload.ciphertext !== 'string') {
      throw new Error('Received a relay frame for an unknown connection')
    }
    const data = fromBase64Url(payload.ciphertext)
    this.bytesReceived += data.byteLength
    for (const handler of this.sequencedHandlers) handler(payload.counter as number, data)
    this.emit(data)
  }

  private async negotiate(signal: AbortSignal): Promise<void> {
    if (this.connectionId === undefined) return
    const preferred = this.negotiatedTransports()
    // Older Servers expose LAN candidates through transport.p2p. Preserve the
    // caller's LAN intent even when transport.lan is absent from hello.ack.
    const lanRequested = (this.options.preferredTransports ?? DEFAULT_PREFERRED_TRANSPORTS).includes('lan')
    const wantWebRtc = !this.options.forceRelay && (!this.options.relayFirst || lanRequested) && this.webrtcEnabled
      && (preferred.includes('lan') || preferred.includes('p2p') || preferred.includes('turn'))
    let selected: SelectedTransport = 'relay'
    this.lastRtcDiagnostics = undefined
    if (wantWebRtc) {
      try {
        const rtcSelected = (await this.tryWebRtc(signal)).transport
        throwIfAborted(signal)
        if (this.fastLan) {
          if (rtcSelected !== 'lan') throw new Error('Fast probe did not select LAN')
          this.probeResult = 'hit'
        }
        const wireSelected = rtcSelected === 'lan' && !preferred.includes('lan') && preferred.includes('p2p')
          ? 'p2p'
          : rtcSelected
        if (!preferred.includes(wireSelected)) {
          await this.rtc?.close()
          throwIfAborted(signal)
          this.rtc = undefined
          if (!preferred.includes('relay')) {
            throw new Error(`WebRTC selected unnegotiated transport: ${rtcSelected}`)
          }
          this.dataMode = 'relay'
          selected = 'relay'
        } else {
          this.dataMode = 'webrtc'
          this.retireDataSocket(this.dataSocket)
          selected = wireSelected
        }
      } catch (error) {
        throwIfAborted(signal)
        if (this.fastLan) {
          // No path was selected, and no Noise or application bytes were sent.
          // A fresh socket gets a new connectionId and the full normal ICE budget.
          const resolve = this.readyResolve!
          const reject = this.readyReject!
          this.readyReject = undefined
          this.probeResult = 'miss'
          this.endConnection(new Error('LAN probe missed'), undefined, true)
          void this.dial(false).then(resolve, reject)
          return
        }
        const reason = error instanceof Error ? error : new Error('WebRTC negotiation failed.')
        try { this.options.onWebRtcFallback?.(reason, this.lastRtcDiagnostics) } catch { /* diagnostics must not block fallback */ }
        await this.rtc?.close()
        throwIfAborted(signal)
        this.rtc = undefined
        if (this.options.failOnWebRtcFallback) throw Object.assign(new Error('WebRTC attempt failed'), { code: 'RTC_NEGOTIATION_FAILED', cause: reason })
        if (!preferred.includes('relay')) throw reason
        this.dataMode = 'relay'
        selected = 'relay'
      }
    } else {
      if (!preferred.includes('relay')) throw new Error('No negotiated transport is available')
      this.dataMode = 'relay'
      selected = 'relay'
    }
    this.selected = selected
    if (selected === 'relay' && this.relayAssignment !== undefined) {
      this.reportRelayPath('starting')
      await this.openDataSocket(this.relayAssignment)
    }
    const turnNode = selected === 'turn' ? this.rtc?.selectedRelayUrl() : undefined
    this.sendControl('transport.selected', {
      connectionId: this.connectionId,
      targetDeviceId: this.options.targetDeviceId,
      transport: selected,
      ...(turnNode === undefined ? {} : { turnNode }),
    } satisfies TransportSelectedPayload)
    this.finishConnection()
    if (selected === 'relay') this.reportRelayPath('ready')
  }

  private negotiatedTransports(): Array<'lan' | 'p2p' | 'turn' | 'relay'> {
    const preferred = this.options.forceRelay === true
      ? ['relay'] as const
      : this.options.preferredTransports ?? DEFAULT_PREFERRED_TRANSPORTS
    return preferred.filter(transport => {
      if (transport === 'lan') return this.negotiatedCapabilities.includes('transport.lan')
      if (transport === 'p2p') return this.negotiatedCapabilities.includes('transport.p2p')
      return this.negotiatedCapabilities.includes(`transport.${transport}`)
    })
  }

  private async tryWebRtc(signal: AbortSignal): Promise<{ transport: RtcSelectedTransport, relayUrl?: string }> {
    const connectionId = this.connectionId
    if (connectionId === undefined) throw new RtcConnectError('RTC_UNAVAILABLE', 'No connection id for WebRTC negotiation.')
    const factory = this.options.rtcFactory
      ?? (typeof RTCPeerConnection === 'undefined' ? undefined : browserRtcFactory())
    if (factory === undefined) {
      throw new RtcConnectError('RTC_UNAVAILABLE', 'No RTC backend is available in this environment.')
    }
    let iceServers: RtcIceServer[] = []
    if (!this.fastLan) {
      const iceStarted = performance.now()
      try {
        iceServers = await this.fetchIceServers(connectionId, signal)
      } catch {
        // TURN/STUN unavailable: still attempt direct P2P with host candidates.
      }
      throwIfAborted(signal)
      this.timings.clientIceMs = Math.round(performance.now() - iceStarted)
    }
    const negotiatedMs = this.options.useServerNegotiateTimeout
      ? Math.min(2_147_483_647, this.serverNegotiateTimeoutMs ?? this.options.negotiateTimeoutMs ?? 8_000)
      : negotiateTimeout(this.serverNegotiateTimeoutMs, this.options.negotiateTimeoutMs)
    // Without STUN/TURN servers only same-LAN host candidates can succeed;
    // fail fast instead of waiting the full timeout on cross-network links.
    const effectiveNegotiateTimeoutMs = this.fastLan ? Math.min(negotiatedMs ?? FAST_LAN_TIMEOUT_MS, FAST_LAN_TIMEOUT_MS) : iceServers.length === 0
      ? Math.min(negotiatedMs ?? DEFAULT_EMPTY_ICE_NEGOTIATE_TIMEOUT_MS, DEFAULT_EMPTY_ICE_NEGOTIATE_TIMEOUT_MS)
      : negotiatedMs
    if (!this.fastLan) this.options.onWebRtcStarted?.(effectiveNegotiateTimeoutMs ?? 8_000)
    const rtc = new RtcDataChannelTransport({
      role: 'initiator',
      factory,
      iceServers,
      // A TURN-only attempt must constrain ICE itself. Otherwise a faster
      // direct pair wins, then gets rejected as an unnegotiated transport.
      iceTransportPolicy: this.negotiatedTransports().includes('turn')
        && !this.negotiatedTransports().some(transport => transport === 'lan' || transport === 'p2p')
        ? 'relay'
        : 'all',
      onSignal: frame => { if (!signal.aborted) this.sendRtcSignal(frame) },
      negotiateTimeoutMs: effectiveNegotiateTimeoutMs,
      label: `client->${this.options.targetDeviceId}`,
      onDiagnostic: event => {
        if (signal.aborted) return
        this.lastRtcDiagnostics = event.diagnostics
        try { this.options.onWebRtcDiagnostic?.(event) } catch { /* diagnostics must not block negotiation */ }
      },
    })
    this.rtc = rtc
    rtc.onMessage(data => {
      if (signal.aborted || this.rtc !== rtc) return
      if (this.lease && !this.lease.valid()) return
      this.bytesReceived += data.byteLength
      for (const handler of this.sequencedHandlers) handler(undefined, data)
      this.emit(data)
    })
    rtc.onClose(rtcClose => {
      // A negotiation failure closes the provisional data channel before this
      // transport switches to Relay. That is not a loss of the established
      // Adaptive transport, so only surface closes from an active WebRTC path.
      if (this.rtc === rtc && this.dataMode === 'webrtc') {
        const transport = this.selected
        this.endConnection(new Error('Active WebRTC channel closed'), {
          reason: 'webrtc-closed',
          ...(rtcClose && { rtcClose }),
          ...(transport === 'lan' || transport === 'p2p' || transport === 'turn' ? { transport } : {}),
        })
      }
    })
    try {
      await rtc.connect(signal)
      if (!signal.aborted) this.timings.rtcReadyMs = Math.round(performance.now() - this.dialStarted)
    } catch (error) {
      throwIfAborted(signal)
      this.lastRtcDiagnostics = rtc.diagnostics()
      await rtc.close()
      if (this.rtc === rtc) this.rtc = undefined
      throwIfAborted(signal)
      throw error
    }
    throwIfAborted(signal)
    this.lastRtcDiagnostics = rtc.diagnostics()
    return { transport: rtc.selectedTransport() ?? 'p2p', relayUrl: rtc.selectedRelayUrl() }
  }

  markSecureReady(): void {
    if (this.noiseStarted !== undefined) {
      this.timings.noiseReadyMs = Math.round(performance.now() - this.noiseStarted)
      this.noiseStarted = undefined
    }
    const ticket = this.dataMode === 'webrtc' ? this.recoveryTicket : this.dataReady && this.dataSocket?.readyState === WebSocket.OPEN ? this.relayRecoveryTicket : undefined
    if (!ticket || !this.connectionId || this.lease) return
    this.lease = new ControlLease(this.connectionId, ticket, payload => {
      if (!this.controlReady) {
        throw Object.assign(new Error('Adaptive control channel is not authenticated'), { code: 'TRANSPORT_CLOSED' })
      }
      const intervalMs = typeof this.heartbeatIntervalMs === 'number'
        && Number.isFinite(this.heartbeatIntervalMs)
        && this.heartbeatIntervalMs > 0
        ? this.heartbeatIntervalMs
        : DEFAULT_HEARTBEAT_INTERVAL_MS
      const heartbeatTimeoutMs = Math.max(15_000, intervalMs * 3)
      if (this.lastControlReceivedAt !== undefined && Date.now() - this.lastControlReceivedAt >= heartbeatTimeoutMs) {
        this.controlLost(new Error('Control heartbeat timed out'), { reason: 'control-error' })
        throw new Error('Control heartbeat timed out')
      }
      this.sendControl('connection.lease.request', payload)
    }, () => this.endConnection(Object.assign(new Error('Control authorization lease expired'), { code: 'TRANSPORT_CLOSED', retryable: true })))
    this.lease.start()
  }

  /**
   * Register the upgraded-leg liveness predicate while the Relay data socket
   * is draining after switchover, so Host-initiated `relay.detach` or socket
   * close retires only `dataSocket` while failing closed if the upgraded leg
   * itself drops during the drain window.
   */
  markRelayDataSocketDraining(isUpgradedLegActive?: () => boolean): void {
    if (isUpgradedLegActive !== undefined) {
      this.isUpgradedLegActive = isUpgradedLegActive
    }
  }

  /**
   * Retire the independent Relay data socket once an in-band upgrade has moved
   * traffic onto WebRTC, so an idle close on the old Relay leg cannot tear down
   * the healthy upgraded connection.
   */
  retireRelayDataSocket(isUpgradedLegActive?: () => boolean): void {
    if (isUpgradedLegActive !== undefined) {
      this.isUpgradedLegActive = isUpgradedLegActive
    }
    this.retireDataSocket(this.dataSocket)
  }

  private isRelayPrimaryDataPlane(): boolean {
    return this.dataMode === 'relay' && this.isUpgradedLegActive?.() !== true
  }

  private controlLost(error: Error, diagnostic: AdaptiveDisconnectDiagnostic): void {
    if (diagnostic.closeCode === 1013 && diagnostic.closeReason === 'rediscover gateway') {
      // A lease can recover on the same gateway only. Let the App resolve the next endpoint.
      // Before establishment connect() rejects without an onDisconnect callback.
      this.endConnection(Object.assign(error, { rediscoverGateway: true }), { ...diagnostic, rediscoverGateway: true })
      return
    }
    const dataPlaneAlive = this.dataMode === 'webrtc'
      ? this.rtc?.getStats().connected === true
      : (this.dataReady && this.dataSocket?.readyState === WebSocket.OPEN) || this.isUpgradedLegActive?.() === true
    if ((error as Error & { retryable?: boolean }).retryable === false || !this.lease?.canDetach() || !dataPlaneAlive) {
      this.endConnection(error, diagnostic)
      return
    }
    const socket = this.socket
    this.controlReady = false
    this.socket = undefined
    clearTimeout(this.recoveryOpeningTimer)
    socket?.close()
    if (this.recoveryTimer !== undefined) return
    const delay = recoveryDelayMs(this.recoveryAttempt, diagnostic)
    this.recoveryAttempt++
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = undefined
      void this.reopenControl()
    }, delay)
  }

  private async reopenControl(): Promise<void> {
    const lifetime = this.lifetime
    if (!lifetime || !this.lease?.canDetach()) return
    try {
      const token = this.options.refreshAccessToken ? await this.options.refreshAccessToken() : this.options.accessToken
      if (this.lifetime !== lifetime || !this.lease?.canDetach()) return
      const socket = new WebSocket(this.url)
      this.socket = socket
      socket.binaryType = 'arraybuffer'
      this.recoveryOpeningTimer = setTimeout(() => {
        if (this.socket === socket) this.controlLost(new Error('Control recovery handshake timed out'), { reason: 'control-error' })
      }, 15_000)
      socket.onopen = () => {
        if (this.socket !== socket || this.lifetime !== lifetime) return
        this.sendControl('hello', { role: this.options.role, deviceId: this.options.deviceId,
          accessToken: token, protocols: [PROTOCOL_VERSION], capabilities: this.offered })
      }
      socket.onmessage = event => {
        if (this.socket === socket && this.lifetime === lifetime) void this.handleSocketMessage(event.data, lifetime)
      }
      socket.onerror = () => {
        if (this.socket === socket) this.controlLost(new Error('Control recovery failed'), { reason: 'control-error' })
      }
      socket.onclose = event => {
        if (this.socket === socket) this.controlLost(adaptiveControlCloseError(event), { reason: 'control-closed', closeCode: event.code, closeReason: event.reason })
      }
    } catch (error) {
      if (this.lifetime !== lifetime) return
      if (typeof error === 'object' && error && (('retryable' in error && error.retryable === false)
        || ('code' in error && ['AUTH_INVALID', 'DEVICE_REVOKED', 'MEMBERSHIP_REQUIRED', 'PEER_IDENTITY_MISMATCH', 'DEVICE_NOT_FOUND', 'TOKEN_REUSED'].includes(String(error.code))))) {
        this.endConnection(error instanceof Error ? error : new Error('Control recovery authorization failed'))
      } else this.controlLost(new Error('Control recovery unavailable'), { reason: 'control-error' })
    }
  }

  private async fetchIceServers(connectionId: string, signal: AbortSignal): Promise<RtcIceServer[]> {
    if (this.options.fetchIceServers === undefined) return []
    return new Promise<RtcIceServer[]>((resolve, reject) => {
      const request = new AbortController()
      let settled = false
      const finish = (error?: Error, servers: RtcIceServer[] = []) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        if (error) reject(error)
        else resolve(servers)
      }
      const onAbort = () => {
        finish(new Error('ICE configuration request was aborted'))
        request.abort()
      }
      const timer = setTimeout(() => {
        finish(new Error('ICE configuration request timed out'))
        request.abort()
      }, this.options.iceServersTimeoutMs ?? 10_000)
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) { onAbort(); return }
      Promise.resolve().then(() => {
        throwIfAborted(request.signal)
        return this.options.fetchIceServers!(connectionId, request.signal)
      }).then(
        servers => finish(undefined, servers),
        error => finish(error instanceof Error ? error : new Error('ICE configuration request failed')),
      )
    })
  }

  private sendRtcSignal(signal: RtcSignal): void {
    if (this.connectionId === undefined) return
    if (signal.type === 'offer') {
      this.sendControl('signal.offer', {
        connectionId: this.connectionId,
        targetDeviceId: this.options.targetDeviceId,
        sdp: signal.sdp,
      })
    } else if (signal.type === 'answer') {
      this.sendControl('signal.answer', {
        connectionId: this.connectionId,
        targetDeviceId: this.options.targetDeviceId,
        sdp: signal.sdp,
      })
    } else {
      this.sendControl('signal.ice', {
        connectionId: this.connectionId,
        targetDeviceId: this.options.targetDeviceId,
        candidate: signal.candidate,
      })
    }
  }

  private async openDataSocket(assignment: RelayAssignment): Promise<void> {
    if (this.connectionId === undefined || this.dataSocket !== undefined) return
    const socketStarted = performance.now()
    let attachStarted = socketStarted
    const socket = new WebSocket(assignment.relayEndpoint!)
    socket.binaryType = 'arraybuffer'
    this.dataSocket = socket
    await new Promise<void>((resolve, reject) => {
      const clearTimer = (): void => {
        if (this.dataSocketTimer !== undefined) clearTimeout(this.dataSocketTimer)
        this.dataSocketTimer = undefined
      }
      const timer = setTimeout(() => {
        if (this.dataSocket !== socket) return
        clearTimer()
        this.retireDataSocket(socket)
        reject(new Error('Relay data attach timed out'))
      }, this.options.handshakeTimeoutMs ?? 15_000)
      this.dataSocketTimer = timer
      socket.onopen = () => {
        if (this.dataSocket !== socket) return
        attachStarted = performance.now()
        this.timings.relaySocketOpenMs = Math.round(attachStarted - socketStarted)
        socket.send(encodeRelayDataFrame(createRelayDataFrame('relay.attach', {
          connectionId: this.connectionId,
          deviceId: this.options.deviceId,
          peerDeviceId: this.options.targetDeviceId,
          ticket: assignment.relayTicket,
        }), this.controlFrameLimits))
      }
      socket.onmessage = event => {
        if (this.dataSocket !== socket) return
        try {
          if (typeof event.data !== 'string') throw new Error('Relay data frames must be text JSON')
          const data = decodeRelayDataFrame(event.data, this.controlFrameLimits)
          if (data.type === 'relay.ready') {
            if (data.payload.connectionId !== this.connectionId
              || (assignment.relayEpoch !== undefined && data.payload.epoch !== assignment.relayEpoch)) {
              throw new Error('Relay data attach assignment mismatch')
            }
            clearTimer()
            this.timings.relayAttachMs = Math.round(performance.now() - attachStarted)
            this.dataReady = true
            resolve()
            return
          }
          void this.handleDataSocketFrame(socket, data.type, data.payload).catch(error => {
            if (this.dataSocket === socket) {
              if (this.isRelayPrimaryDataPlane()) {
                this.endConnection(error instanceof Error ? error : new Error('Invalid Relay data frame'))
              } else {
                this.retireDataSocket(socket)
              }
            }
          })
        } catch (error) {
          clearTimer()
          reject(error instanceof Error ? error : new Error('Invalid Relay data frame'))
          if (this.dataSocket === socket) {
            if (this.isRelayPrimaryDataPlane()) {
              this.endConnection(error instanceof Error ? error : new Error('Invalid Relay data frame'))
            } else {
              this.retireDataSocket(socket)
            }
          }
        }
      }
      socket.onerror = () => {
        if (this.dataSocket !== socket) return
        clearTimer()
        reject(new Error('Relay data socket failed'))
      }
      socket.onclose = event => {
        if (this.dataSocket !== socket) return
        clearTimer()
        if (!this.dataReady) {
          this.dataSocket = undefined
          reject(new Error('Relay data socket closed before attach'))
        } else if (this.isRelayPrimaryDataPlane()) {
          try { this.options.onRelayClose?.(event.code) } catch { /* Diagnostics cannot block cleanup. */ }
          this.endConnection(new Error('Relay data socket closed'))
        } else {
          this.retireDataSocket(socket)
        }
      }
    })
  }

  private retireDataSocket(socket: WebSocket | undefined): void {
    if (socket === undefined) return
    if (this.dataSocket === socket) {
      this.dataSocket = undefined
      this.dataReady = false
      if (this.dataSocketTimer !== undefined) {
        clearTimeout(this.dataSocketTimer)
        this.dataSocketTimer = undefined
      }
    }
    socket.onopen = null
    socket.onmessage = null
    socket.onerror = socket.readyState === 0 ? () => undefined : null
    socket.onclose = null
    try { socket.close() } catch { /* already closed */ }
  }

  private async handleDataSocketFrame(socket: WebSocket, type: string, payload: Record<string, unknown>): Promise<void> {
    if (this.dataSocket !== socket) return
    if (type === 'relay.detach') {
      if (this.isRelayPrimaryDataPlane()) this.endConnection(new Error('Relay peer detached'))
      else this.retireDataSocket(socket)
      return
    }
    if (type === 'ping') {
      if (this.dataSocket === socket && socket.readyState === WebSocket.OPEN) {
        socket.send(encodeRelayDataFrame(createRelayDataFrame('pong', payload), this.controlFrameLimits))
      }
      return
    }
    if (type === 'relay') {
      if (payload.connectionId !== this.connectionId || payload.targetDeviceId !== this.options.deviceId
        || !Number.isSafeInteger(payload.counter) || typeof payload.ciphertext !== 'string') {
        throw new Error('Received a relay frame for an unknown connection')
      }
      const data = fromBase64Url(payload.ciphertext)
      this.bytesReceived += data.byteLength
      for (const handler of this.sequencedHandlers) handler(payload.counter as number, data)
      this.emit(data)
      return
    }
    if (type === 'secure.handshake') {
      if (payload.connectionId !== this.connectionId || payload.targetDeviceId !== this.options.deviceId
        || !Number.isSafeInteger(payload.step) || typeof payload.data !== 'string') {
        throw new Error('Received a secure handshake frame for an unknown connection')
      }
      const data = fromBase64Url(payload.data)
      for (const handler of this.handshakeHandlers) handler(payload.step as number, data)
    }
  }

  private sendControl(type: Parameters<typeof createControlFrame>[0], payload: unknown): void {
    if (this.socket?.readyState !== WebSocket.OPEN) throw Object.assign(new Error('adaptive control socket is not open'), { code: 'TRANSPORT_CLOSED' })
    this.socket.send(encodeControlFrame(createControlFrame(type, payload), this.controlFrameLimits))
    this.lastControlSentAt = Date.now()
  }

  private finishConnection(): void {
    this.clearHandshake()
    this.removeAbort?.()
    this.removeAbort = undefined
    this.connectedAt ??= Date.now()
    this.readyResolve?.()
    this.readyResolve = undefined
    this.readyReject = undefined
  }

  private endConnection(failure?: Error, diagnostic?: AdaptiveDisconnectDiagnostic, redialing = false): void {
    const error = failure ?? new Error('Adaptive transport closed')
    if (this.lease && this.connectionId && this.socket?.readyState === WebSocket.OPEN) {
      try { this.sendControl('connection.lease.close', { connectionId: this.connectionId }) } catch { /* local cleanup proceeds */ }
    }
    const established = this.connectedAt !== undefined
    this.controlReady = false
    // Start every new connection lifetime from a fresh backoff sequence; the
    // counter is reset on a successful recovery hello too, but a terminal
    // failure here must not inherit (or leak) a previous lifetime's attempt
    // count when the transport is reused.
    this.recoveryAttempt = 0
    this.lease?.stop()
    this.lease = undefined
    this.recoveryTicket = undefined
    this.relayRecoveryTicket = undefined
    clearTimeout(this.recoveryTimer)
    clearTimeout(this.recoveryOpeningTimer)
    this.recoveryTimer = undefined
    this.clearHandshake()
    const reject = this.readyReject
    this.readyResolve = undefined
    this.readyReject = undefined
    this.removeAbort?.()
    this.removeAbort = undefined
    const lifetime = this.lifetime
    this.lifetime = undefined
    const rtc = this.rtc
    const socket = this.socket
    const dataSocket = this.dataSocket
    this.rtc = undefined
    this.socket = undefined
    this.dataSocket = undefined
    this.dataReady = false
    this.isUpgradedLegActive = undefined
    if (this.dataSocketTimer !== undefined) {
      clearTimeout(this.dataSocketTimer)
      this.dataSocketTimer = undefined
    }
    this.relayAssignment = undefined
    this.connectionId = undefined
    this.connectedAt = undefined
    lifetime?.abort()
    reject?.(error)
    const shareSocket = this.options.grantId !== undefined && socket?.readyState === WebSocket.OPEN
    if (shareSocket && !failure && established && rtc && this.dataMode === 'webrtc') {
      // The Host may see a local SCTP shutdown as an error or lose its last
      // write. Let it close RTC after the gateway notification. Application
      // callbacks are already detached, and a missing peer cannot leak RTC.
      const fallback = setTimeout(() => { void rtc.close() }, 1_000)
      rtc.onClose(() => clearTimeout(fallback))
    } else void rtc?.close()
    this.retireDataSocket(dataSocket)
    // A dedicated share socket uses 1000 to acknowledge an intentional close.
    if (shareSocket) {
      socket.close(failure ? 4000 : 1000)
    } else socket?.close()
    if (established && diagnostic !== undefined) {
      try { this.options.onDisconnect?.(diagnostic) } catch { /* diagnostics must not prevent close */ }
    }
    if (!redialing && (socket !== undefined || established)) this.emitClose(error)
  }

  private clearHandshake(): void {
    if (this.handshakeTimer !== undefined) clearTimeout(this.handshakeTimer)
    this.handshakeTimer = undefined
  }
}

function adaptiveControlCloseError(event: CloseEvent): Error {
  // Close semantics live in @ds-harness-remote/protocol: the reason string is the
  // semantic key because deployments disagree on the code (self-hosted Server
  // sends 4009/'server shutdown', the hosted Server closes with
  // 4001/'server shutdown' and reserves 4009 for heartbeat expiry). Only an
  // expected Server outage, a peer heartbeat expiry or a documented transient
  // code is retryable; authorization, replacement, protocol and unknown
  // application codes stay terminal, exactly as before this change.
  const serverShutdown = isServerShutdownClose(event.code, event.reason)
  const heartbeatTimeout = isHeartbeatTimeoutClose(event.code, event.reason)
  const reason = event.reason.trim().slice(0, 300)
  const detail = reason.length > 0
    ? `${reason} (WebSocket ${event.code})`
    : `WebSocket closed with code ${event.code}`
  return Object.assign(new Error(`Adaptive control channel closed: ${detail}`), {
    // Preserve the specific self-hosted authorization reasons so the Client
    // runtime can surface a terminal reauthorization state instead of a generic
    // transport loss (PR #285). Every other close keeps the shared semantics.
    code: event.code === 4003 ? 'CONNECTION_REPLACED'
      : event.code === 4001 && ['AUTH_INVALID', 'TOKEN_EXPIRED', 'DEVICE_REVOKED'].includes(reason)
        ? reason : 'TRANSPORT_CLOSED',
    retryable: serverShutdown || heartbeatTimeout
      || [1000, 1001, 1006, 1011, 1012, 1013].includes(event.code),
  })
}

/** Full-jitter window of every control-recovery attempt. */
export const CONTROL_RECOVERY_MAX_DELAY_MS = 15_000

/**
 * Delay before the next control-recovery attempt.
 *
 * `attempt` is the index of the attempt *about to be scheduled*: 0 is the
 * first retry after losing the control channel.
 *
 * Every disconnect backs off into the widest window (`[0, 15s]`, full jitter)
 * and stays there: a short outage still recovers quickly on average, while a
 * tight retry loop against a failing control plane is impossible. The Server
 * restart reason is classified separately for session retention but no longer
 * changes the delay, because a restart is already the worst case of the same
 * window.
 */
export function recoveryDelayMs(_attempt: number, _diagnostic: AdaptiveDisconnectDiagnostic): number {
  return Math.random() * CONTROL_RECOVERY_MAX_DELAY_MS
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function socketState(readyState: number | undefined): AdaptiveConnectionDetails['controlChannelState'] {
  if (readyState === 0) return 'connecting'
  if (readyState === 1) return 'open'
  if (readyState === 2) return 'closing'
  return 'closed'
}

function negotiateTimeout(serverMs: number | undefined, localMs: number | undefined): number | undefined {
  // An explicit local setting wins; the server fallback hint must never be
  // able to stretch a mobile client's WebRTC wait beyond its own budget.
  if (localMs !== undefined) return localMs
  if (serverMs === undefined) return undefined
  return Math.min(SERVER_NEGOTIATE_TIMEOUT_MAX_MS, Math.max(SERVER_NEGOTIATE_TIMEOUT_MIN_MS, serverMs))
}

const DEFAULT_EMPTY_ICE_NEGOTIATE_TIMEOUT_MS = 4_000
const SERVER_NEGOTIATE_TIMEOUT_MIN_MS = 2_000
const SERVER_NEGOTIATE_TIMEOUT_MAX_MS = 12_000

// React Native AbortSignal implementations may omit throwIfAborted().
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error('Adaptive connection was aborted')
}
