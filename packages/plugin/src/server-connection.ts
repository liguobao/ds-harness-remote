import { HostRelaySettings } from './relay-settings.js'
import { reserveRelay } from './independent-relay.js'
import { reconnectDelay } from './reconnect-delay.js'
import { AgentShareLease } from './agent-share.js'
import { createHash } from 'node:crypto'
import { RelaySendPacer, waitForRelayCapacity, SerialSend, ControlLease } from '@ds-harness-remote/webrtc'
import {
  NoiseIkSession,
  createNoisePrologue,
  fromBase64Url,
  toBase64Url,
} from '@ds-harness-remote/crypto'
import {
  AGENT_SHARE_CAPABILITY,
  AGENT_SHARE_CLOSE_CAPABILITY,
  agentShareClosedSchema,
  AGENT_SHARE_SCOPE,
  agentShareLeaseSchema,
  ATTENTION_SIGNAL_CAPABILITY,
  MAX_WORKSPACE_UPLOAD_BYTES,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_PREVIOUS_LEG_DRAIN_MS,
  PROTOCOL_VERSION,
  PRIVATE_RELAY_CAPABILITY,
  SequencedCiphertextReorderBuffer,
  wireFromTransportTier,
  FAST_LAN_CAPABILITY,
  ICE_PREFETCH_CAPABILITY,
  WEBRTC_RESUME_CAPABILITY,
  RELAY_RESUME_CAPABILITY,
  attentionDigestSchema,
  classifyControlClose,
  type AttentionDigest,
  type ConnectionLeaseAck,
  SecureMessageCodec,
  acceptNegotiatedCapabilities,
  createControlFrame,
  createRelayDataFrame,
  decodeControlFrame,
  decodeRelayDataFrame,
  decodeMessage,
  encodeControlFrame,
  encodeMessage,
  encodeRelayDataFrame,
  type ControlFrameByteLimits,
  type ConnectIncomingPayload,
  type ControlErrorPayload,
  type HelloAckPayload,
  type RelayPayload,
  type RemoteMessage,
  type SameLinkIpv6Pair,
  type SecureHandshakePayload,
  type SelectedTransport,
  type SignalIcePayload,
  type SignalPayload,
  type TransportSelectedPayload,
} from '@ds-harness-remote/protocol'
import {
  RtcConnectError,
  RtcDataChannelTransport,
  stunOnlyIceServers,
  type RtcConnectionDiagnostics,
  type RtcIceServer,
  type RtcPeerConnectionFactory,
  type RtcSelectedTransport,
  type RtcSignal,
} from '@ds-harness-remote/webrtc'
import { safeControlLogCode as allowlistedControlLogCode, type ConnectionCloseDetail, type ConnectionController } from './connection-controller.js'
import type { ResolvedConfig } from './config.js'
import type { HostIdentity, IdentityStore, TrustedPeer } from './identity-store.js'
import type { SafeLogger } from './logging.js'
import type { AuthorizedPeerDevice, HostServerApi } from './server-api.js'
import { ServerApiError } from './server-api.js'
import { credentialGeneration } from './server-credentials.js'
import { createNodeWebSocket } from './node-websocket.js'
import { TransportUpgradeHost, wrapUpgradedTransportFrame } from './transport-upgrade.js'
import type { AuthenticatedPeerChannel } from './types.js'
import { PLUGIN_VERSION } from './version.js'
import { isIpv6OnLink } from './ipv6-on-link.js'
import { hasStunIceServer, warnIfNoStunIceServer } from './ice-servers.js'

interface WebSocketLike {
  readonly readyState: number
  binaryType?: string
  onopen: ((event: unknown) => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onerror: ((event: unknown) => void) | null
  onclose: ((event: { code: number; reason: string }) => void) | null
  send(data: string): void
  close(code?: number, reason?: string): void
}

type RelayAssignment = Pick<ConnectIncomingPayload, 'relayEndpoint' | 'relayTicket' | 'relayNodeId' | 'relayEpoch'>

export type WebSocketFactory = (url: string) => WebSocketLike

interface PendingTunnel {
  memberUploadExpiresAt?: number
  maxUploadBytes?: number
  recoveryTicket?: string
  relayRecoveryTicket?: string
  lease?: ControlLease
  connectionId: string
  membershipId?: string
  share?: AgentShareLease
  shareCloseTimer?: ReturnType<typeof setTimeout>
  peer: TrustedPeer | Pick<TrustedPeer, 'deviceId' | 'publicKey'>
  preferredTransports: ConnectIncomingPayload['preferredTransports']
  noise: NoiseIkSession
  transport: 'negotiating' | SelectedTransport
  transportMode?: 'LAN' | 'P2P' | 'TURN'
  rtc?: RtcDataChannelTransport
  fastLan?: boolean
  iceRequest?: {
    controller: AbortController
    result: Promise<{ servers: RtcIceServer[] } | { error: unknown }>
  }
  rtcOfferCount?: number
  drainingRtcs?: Set<RtcDataChannelTransport>
  channel?: ServerNoiseChannel
  pendingHandshake?: SecureHandshakePayload
  /** ICE candidates that arrived while the offer handler was still preparing the RTC backend. */
  pendingIce?: SignalIcePayload['candidate'][]
  privateRelay?: boolean
  relayAssignment?: RelayAssignment
  dataSocket?: WebSocketLike
  dataReady?: boolean
  dataSocketOpening?: Promise<void>
  abortDataSocketOpen?: () => void
  relayPacer?: RelaySendPacer
}

const DEFAULT_WEBRTC_NEGOTIATE_TIMEOUT_MS = 12_000
const MIN_WEBRTC_NEGOTIATE_TIMEOUT_MS = 2_000
const MAX_WEBRTC_NEGOTIATE_TIMEOUT_MS = 60_000

export function resolveWebRtcNegotiateTimeoutMs(hint: unknown): number {
  if (typeof hint !== 'number' || !Number.isSafeInteger(hint) || hint <= 0) {
    return DEFAULT_WEBRTC_NEGOTIATE_TIMEOUT_MS
  }
  return Math.min(MAX_WEBRTC_NEGOTIATE_TIMEOUT_MS, Math.max(MIN_WEBRTC_NEGOTIATE_TIMEOUT_MS, hint))
}

type StoredAuthorizationRevision = { captured: true; revision: string | undefined } | { captured: false }

export class HostServerConnection {
  private socket?: WebSocketLike
  private forceCloseSocket?: (code: number, reason: string) => void
  private running?: Promise<void>
  private stopped = true
  private online = false
  private onlineSince?: number
  private retryAttempt = 0
  private retryWake?: () => void
  private readonly tunnels = new Map<string, PendingTunnel>()
  private terminalError?: string
  private lastActiveAt?: number
  private reconnectRequested = false
  private resumeQueued = false
  private awaitingStartupDelay = false
  private awaitingCredentialRenewal = false
  private failedCredentialRevision: StoredAuthorizationRevision | undefined
  private authRecoveryAttempted = false
  private rtcFactory?: RtcPeerConnectionFactory
  readonly relaySettings: HostRelaySettings
  private readonly relayRetryAfter = new Map<string, number>()
  private negotiatedCapabilities: string[] = ['transport.relay']
  private serverWebRtcEnabled = true
  private controlFrameLimits: ControlFrameByteLimits = {}
  private gatewayBaseUrl?: string
  private heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS
  private webRtcNegotiateTimeoutMs = DEFAULT_WEBRTC_NEGOTIATE_TIMEOUT_MS

  constructor(
    private readonly config: ResolvedConfig,
    private readonly identity: HostIdentity,
    private readonly identities: IdentityStore,
    private readonly api: HostServerApi,
    private readonly connections: ConnectionController,
    private readonly logger: SafeLogger,
    private readonly createWebSocket: WebSocketFactory = url => createNodeWebSocket(url) as unknown as WebSocketLike,
    private readonly rtcFactoryProvider?: () => Promise<RtcPeerConnectionFactory | undefined>,
    private readonly hostCapabilities: () => readonly string[] = () => [],
    private readonly harnessVersion?: string,
    private readonly onOnline?: () => void,
    private readonly credentialRenewalPollMs: number = CREDENTIAL_RENEWAL_POLL_MS,
  ) {
    this.relaySettings = new HostRelaySettings(identities.directory, config.serverUrl ?? '', identity.deviceId)
  }

  privateRelayCount(): number {
    return [...this.tunnels.values()].filter(tunnel =>
      tunnel.privateRelay && tunnel.dataReady && tunnel.channel?.mode === 'Relay' && tunnel.dataSocket?.readyState === 1).length
  }

  async configureRelay(input?: unknown): Promise<{ endpoint: string | null }> {
    const view = await this.relaySettings.settings(input)
    if (input !== undefined) this.relayRetryAfter.clear()
    return view
  }

  start(options?: { delayMs?: number }): void {
    if (this.running !== undefined) return
    this.stopped = false
    const delayMs = options?.delayMs !== undefined && Number.isFinite(options.delayMs)
      ? Math.max(0, Math.floor(options.delayMs))
      : 0
    this.running = this.run(delayMs).finally(() => { this.running = undefined })
  }

  resume(): void {
    this.terminalError = undefined
    this.stopped = false
    if (this.running === undefined) {
      this.start()
      return
    }
    if (this.awaitingStartupDelay) {
      this.retryWake?.()
      return
    }
    this.retryWake?.()
    if (this.resumeQueued) return
    this.resumeQueued = true
    void this.running.finally(() => {
      this.resumeQueued = false
      if (!this.stopped && this.terminalError !== 'CONNECTION_REPLACED') this.start()
    })
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.reconnectRequested = false
    this.retryWake?.()
    this.retryWake = undefined
    for (const tunnel of this.tunnels.values()) this.notifyTunnelClosed(tunnel)
    if (this.forceCloseSocket) this.forceCloseSocket(1000, 'plugin stopped')
    else this.socket?.close(1000, 'plugin stopped')
    await this.running
    await this.dropTunnels()
  }

  isOnline(): boolean { return this.online }

  /**
   * Publish a zero-plaintext `AttentionDigest` on the Control WebSocket.
   * Strictly gated on an online control channel that negotiated `attention.signal.v1`.
   */
  publishAttentionDigest(digest: AttentionDigest): void {
    if (!this.online || this.socket === undefined || this.socket.readyState !== 1) return
    if (!this.negotiatedCapabilities.includes(ATTENTION_SIGNAL_CAPABILITY)) return
    const validated = attentionDigestSchema.parse(digest)
    try {
      this.sendControl('host.attention.signal', { digest: validated })
    } catch (error) {
      this.logger.debug('host attention signal skipped', { code: safeControlLogCode(errorCode(error)) })
    }
  }

  recoveryExpiresAt(): number | undefined {
    const remaining = [...this.tunnels.values()].flatMap(tunnel => {
      const ms = tunnel.lease?.remainingMs()
      return ms === undefined ? [] : [ms]
    })
    return remaining.length ? Date.now() + Math.min(...remaining) : undefined
  }

  lastError(): string | undefined { return this.terminalError }

  lastActivity(): number | undefined { return this.lastActiveAt }

  isReconnecting(): boolean {
    return !this.online && !this.stopped && this.running !== undefined && !this.awaitingCredentialRenewal
  }

  reconnect(): void {
    this.online = false
    this.terminalError = undefined
    this.stopped = false
    if (this.running === undefined) {
      this.start()
      return
    }
    if (this.awaitingStartupDelay) {
      this.retryWake?.()
      return
    }
    this.reconnectRequested = true
    this.retryWake?.()
    if (this.forceCloseSocket) this.forceCloseSocket(4000, 'manual reconnect')
    else this.socket?.close(4000, 'manual reconnect')
    void this.running.finally(() => {
      if (!this.reconnectRequested || this.stopped) return
      this.reconnectRequested = false
      this.start()
    })
  }

  private async run(initialDelayMs = 0): Promise<void> {
    this.authRecoveryAttempted = false
    if (initialDelayMs > 0) {
      await this.waitForStartupDelay(initialDelayMs)
      if (this.stopped) return
      this.reconnectRequested = false
    }
    let retryAfterDisconnect = false
    while (!this.stopped) {
      try {
        await this.connectOnce(retryAfterDisconnect)
        retryAfterDisconnect = !this.reconnectRequested
      } catch (error) {
        retryAfterDisconnect = false
        if (this.stopped) return
        const code = errorCode(error)
        if (code === 'CREDENTIALS_REFRESHED') continue
        this.terminalError = code
        this.logger.warn('server control connection failed', {
          code: safeControlLogCode(code, error instanceof ControlConnectionError ? error.closeCode : undefined),
          retryable: isRetryable(error),
          ...(error instanceof ServerApiError && error.phase !== undefined ? { phase: error.phase } : {}),
          ...(error instanceof ServerApiError && error.status !== undefined ? { status: error.status } : {}),
          ...(error instanceof ServerApiError && error.reason !== undefined ? { reason: error.reason } : {}),
          ...(error instanceof ControlConnectionError && error.phase !== undefined ? { phase: error.phase } : {}),
          ...(error instanceof ControlConnectionError && error.closeCode !== undefined ? { closeCode: error.closeCode } : {}),
          ...(error instanceof ControlConnectionError && error.reason !== undefined ? { reason: error.reason } : {}),
        })
        if (code === 'UNSUPPORTED_VERSION') {
          this.logger.warn('Server does not support the Remote protocol version; automatic reconnect is paused.')
        }
        if (TERMINAL_AUTH_ERRORS.has(code)) {
          this.logger.warn(code === 'CONNECTION_REPLACED'
            ? 'Another instance is using this Host identity. Stop it or use a separate DSH_HOME; automatic reconnect is paused.'
            : 'Host authorization failed. Authorize this Host again from a Remote client or in Remote settings.')
        }
        if (TERMINAL_AUTH_ERRORS.has(code) || code === 'UNSUPPORTED_VERSION'
          || code === 'SERVER_CREDENTIALS_LOCK_DIRECTORY' || code === 'SERVER_CREDENTIALS_LOCK_UNSUPPORTED') {
          await this.dropTunnels()
          if (code === 'CONNECTION_REPLACED') {
            // A wake queued before the replacement must not reclaim the control socket.
            this.reconnectRequested = false
            return
          }
          if (this.config.reconnect.enabled
            && (code === 'ACCOUNT_AUTH_REQUIRED' || code === 'AUTH_INVALID' || code === 'TOKEN_EXPIRED')
            && await this.waitForCredentialRenewal(this.failedCredentialRevision)) continue
          if (!this.stopped && this.reconnectRequested) {
            this.reconnectRequested = false
            continue
          }
          return
        }
        if (!this.config.reconnect.enabled) return
      }
      if (this.stopped) return
      if (this.reconnectRequested) {
        this.reconnectRequested = false
        continue
      }
      if (!this.config.reconnect.enabled) return
      await this.waitBeforeRetry()
      if (this.reconnectRequested) {
        retryAfterDisconnect = false
        this.reconnectRequested = false
        continue
      }
    }
  }

  private async connectOnce(retryAfterDisconnect: boolean): Promise<void> {
    this.failedCredentialRevision = await this.readStoredAuthorizationRevision()
    const route = await this.api.discoverHostGateway(this.identity)
    const gatewayBaseUrl = route?.origin ?? this.api.baseUrl
    if (this.stopped) return
    // Only shorten the first automatic retry of a previously online, cached endpoint.
    const retryCached = retryAfterDisconnect && route?.source === 'cache' && gatewayBaseUrl === this.gatewayBaseUrl
    if (this.gatewayBaseUrl !== undefined && gatewayBaseUrl !== this.gatewayBaseUrl) await this.dropTunnels()
    this.gatewayBaseUrl = gatewayBaseUrl
    const credentials = await this.api.authenticate(this.identity)
    // Use the receipt of the exact bearer sent in hello. A newer generation can
    // already be on disk when authentication returns a cached credential.
    this.failedCredentialRevision = { captured: true, revision: credentialGeneration(credentials) }
    if (this.stopped) return
    const offeredCapabilities = this.rtcFactoryProvider === undefined || this.config.forceRelay
      ? [RELAY_RESUME_CAPABILITY, ATTENTION_SIGNAL_CAPABILITY, 'transport.relay', 'transport.relay.attach', ...this.hostCapabilities()]
      : [FAST_LAN_CAPABILITY, ICE_PREFETCH_CAPABILITY, WEBRTC_RESUME_CAPABILITY, RELAY_RESUME_CAPABILITY, ATTENTION_SIGNAL_CAPABILITY, 'transport.lan', 'transport.p2p', 'transport.turn', 'transport.relay', 'transport.relay.attach', ...this.hostCapabilities()]
    offeredCapabilities.push(PRIVATE_RELAY_CAPABILITY)
    offeredCapabilities.push(AGENT_SHARE_CAPABILITY, AGENT_SHARE_CLOSE_CAPABILITY)
    const recoveryTickets = [...this.tunnels.values()].flatMap(tunnel => tunnel.lease?.recoveryTicket() ?? []).slice(0, 64)
    let socket: WebSocketLike
    try { socket = this.createWebSocket(websocketUrl(gatewayBaseUrl)) }
    catch (error) {
      await this.api.forgetHostGateway().catch(() => undefined)
      throw error
    }
    this.socket = socket
    this.controlFrameLimits = {}
    this.heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS
    this.webRtcNegotiateTimeoutMs = DEFAULT_WEBRTC_NEGOTIATE_TIMEOUT_MS
    let reroute = false
    let opened = false
    let acknowledged = false
    let onlineAt: number | undefined
    let sessionId: string | undefined
    let retainOnClose = false
    let invalidControl = false
    let socketError: string | undefined
    let lastSocketErrorReason: string | undefined
    let messageQueue = Promise.resolve()
    await new Promise<void>((resolve, reject) => {
      let settled = false
      let closing = false
      let upgradeTimer: ReturnType<typeof setTimeout> | undefined
      let helloTimer: ReturnType<typeof setTimeout> | undefined
      let refreshTimer: ReturnType<typeof setTimeout> | undefined
      let livenessTimer: ReturnType<typeof setTimeout> | undefined
      const clearLiveness = (): void => {
        if (livenessTimer === undefined) return
        clearTimeout(livenessTimer)
        livenessTimer = undefined
      }
      const finish = (error?: Error): void => {
        if (settled) return
        settled = true
        if (upgradeTimer !== undefined) clearTimeout(upgradeTimer)
        if (helloTimer !== undefined) clearTimeout(helloTimer)
        if (refreshTimer !== undefined) clearTimeout(refreshTimer)
        clearLiveness()
        if (this.onlineSince !== undefined && Date.now() - this.onlineSince >= 5_000) this.retryAttempt = 0
        this.onlineSince = undefined
        this.online = false
        socket.onopen = socket.readyState === 0
          ? () => {
              socket.onopen = null
              try {
                socket.close(1000, 'connection abandoned')
              } catch {
                // Ignore close failures on an abandoned socket.
              }
              ;(socket as { terminate?: () => void }).terminate?.()
            }
          : null
        socket.onmessage = null
        // Keep an inert error handler until the abandoned socket finishes closing
        // so asynchronous EventEmitter 'error' emissions on Node `ws` never throw.
        socket.onerror = () => undefined
        socket.onclose = () => {
          socket.onopen = null
          socket.onerror = null
          socket.onclose = null
        }
        if (this.socket === socket) {
          this.socket = undefined
          this.forceCloseSocket = undefined
        }
        const preserve = this.config.reconnect.enabled && !this.stopped && !this.reconnectRequested
          && (error === undefined ? retainOnClose : isRetryable(error)) && !invalidControl && !TERMINAL_AUTH_ERRORS.has(this.terminalError ?? '')
          && [...this.tunnels.values()].some(tunnel => tunnel.lease?.canDetach())
        const cleanup = preserve
          ? Promise.all([...this.tunnels.values()].filter(tunnel => !tunnel.lease?.canDetach()).map(tunnel => this.dropTunnel(tunnel.connectionId)))
          : this.dropTunnels()
        const invalidate = reroute || (!acknowledged && !this.stopped && isGatewayHandshakeFailure(error))
          ? this.api.forgetHostGateway() : Promise.resolve()
        void Promise.allSettled([invalidate, cleanup]).finally(() => error === undefined ? resolve() : reject(error))
      }
      let forceDrainWake: (() => void) | undefined
      const handleClose = (event: { code: number; reason: string }, forced = false): void => {
        if (settled || this.socket !== socket) return
        if (closing) {
          if (forced) {
            forceDrainWake?.()
            if (this.stopped || this.reconnectRequested) finish()
          }
          return
        }
        closing = true
        // Revoke data-plane access before waiting for queued control frames.
        for (const tunnel of this.tunnels.values()) tunnel.share?.stop()
        reroute = event.code === 1013 && event.reason === 'rediscover gateway'
        clearLiveness()
        const closeSemantics = classifyControlClose(event.code, event.reason)
        // Retain authenticated tunnels only for an expected Server outage or a
        // peer heartbeat expiry. Another instance replacing us (4003) and
        // revocation (4004) must never retain; the reason string is the
        // semantic key because deployments disagree on the shutdown code.
        retainOnClose = [1000, 1001, 4007].includes(event.code)
          || (closeSemantics.retryable && !closeSemantics.replaced)
        const close = async (): Promise<void> => {
          if (!forced) {
            let drainTimer: ReturnType<typeof setTimeout> | undefined
            await Promise.race([
              messageQueue.catch(() => undefined),
              new Promise<void>(resolve => {
                forceDrainWake = resolve
                drainTimer = setTimeout(resolve, 50)
              }),
            ])
            if (drainTimer !== undefined) clearTimeout(drainTimer)
          }
          forceDrainWake = undefined
          if (settled) return
          if (this.stopped) { finish(); return }
          if (event.code === 4003 || event.reason === 'CONNECTION_REPLACED' || socketError === 'CONNECTION_REPLACED') {
            finish(new ControlConnectionError('CONNECTION_REPLACED', 'Another instance connected with this Host identity.', {
              ...(acknowledged ? {} : { phase: opened ? 'ws_hello' : 'ws_upgrade' }),
              ...(safeCloseCode(event.code) === undefined ? {} : { closeCode: safeCloseCode(event.code) }),
              reason: 'connection_replaced',
            }))
            return
          }
          if (event.code === 4004 || event.reason === 'DEVICE_REVOKED' || socketError === 'DEVICE_REVOKED' || this.terminalError === 'DEVICE_REVOKED') {
            finish(new ControlConnectionError('DEVICE_REVOKED', 'The Server revoked this Host device.', {
              ...(acknowledged ? {} : { phase: opened ? 'ws_hello' : 'ws_upgrade' }),
              ...(safeCloseCode(event.code) === undefined ? {} : { closeCode: safeCloseCode(event.code) }),
              reason: 'device_revoked',
            }))
            return
          }
          if (event.code === 4011 || event.reason === 'UNSUPPORTED_VERSION' || socketError === 'UNSUPPORTED_VERSION' || this.terminalError === 'UNSUPPORTED_VERSION') {
            finish(new ControlConnectionError('UNSUPPORTED_VERSION', 'The Server does not support the Remote protocol version.', {
              ...(acknowledged ? {} : { phase: opened ? 'ws_hello' : 'ws_upgrade' }),
              ...(safeCloseCode(event.code) === undefined ? {} : { closeCode: safeCloseCode(event.code) }),
              reason: 'unsupported_version',
            }))
            return
          }
          if (!acknowledged && recoveryTickets.length && ([4008, 4012].includes(event.code)
            || (event.code === 4002 && event.reason === 'recovery authorization rejected'))) {
            // A rolled-back Server rejects the additive hello field; a newer
            // Server rejects invalid recovery tickets with a dedicated code.
            // Also accept the exact reason from the earlier implementation.
            // Drop the old sessions, then retry the legacy hello once.
            await this.dropTunnels()
            if (settled) return
            finish(new ControlConnectionError('CREDENTIALS_REFRESHED', 'Retry control without recovery state.'))
            return
          }
          // WHY: Hosted and self-hosted Servers report expired/invalid access
          // tokens differently (close 4002, control `error` frame AUTH_INVALID /
          // TOKEN_EXPIRED, or close 4001 with reason AUTH_INVALID / TOKEN_EXPIRED).
          // All of them must enter the single-attempt refresh recovery path.
          const isAuthRejection = (event.code === 4002 && socketError !== 'MEMBERSHIP_REQUIRED')
            || socketError === 'AUTH_INVALID'
            || socketError === 'TOKEN_EXPIRED'
            || (event.code === 4001 && (event.reason === 'AUTH_INVALID' || event.reason === 'TOKEN_EXPIRED'))
          if (isAuthRejection) {
            if (this.authRecoveryAttempted) {
              finish(new ControlConnectionError('AUTH_INVALID', 'Server rejected refreshed credentials.', {
                ...(acknowledged ? {} : { phase: opened ? 'ws_hello' : 'ws_upgrade' }),
                ...(safeCloseCode(event.code) === undefined ? {} : { closeCode: safeCloseCode(event.code) }),
                reason: classifyControlCloseReason(event.code, event.reason, socketError),
              }))
              return
            }
            this.terminalError = undefined
            try {
              await Promise.race([
                this.api.refreshCredentials(credentials.accessToken),
                new Promise<never>((_, rejectRefresh) => {
                  refreshTimer = setTimeout(
                    () => rejectRefresh(new ControlConnectionError('CONNECTION_FAILED', 'Credential refresh timed out.', {
                      phase: 'credential_refresh',
                      reason: 'timeout',
                    })),
                    15_000,
                  )
                }),
              ])
            } catch (error) {
              if (refreshTimer !== undefined) {
                clearTimeout(refreshTimer)
                refreshTimer = undefined
              }
              if (settled) return
              finish(asError(error))
              return
            }
            if (refreshTimer !== undefined) {
              clearTimeout(refreshTimer)
              refreshTimer = undefined
            }
            if (settled) return
            // Only a successfully refreshed credential consumes the hello retry.
            // Transient refresh errors must remain eligible for normal backoff.
            this.authRecoveryAttempted = true
            this.terminalError = undefined
            if (acknowledged) {
              const safeClose = safeCloseCode(event.code)
              this.logger.info('server control connection closed', {
                code: safeControlLogCode(socketError ?? closeCode(event.code), event.code),
                ...(safeClose === undefined ? {} : { closeCode: safeClose }),
                reason: classifyControlCloseReason(event.code, event.reason, socketError, lastSocketErrorReason),
                ...(sessionId === undefined ? {} : { connectionSessionId: sessionId }),
                ...(onlineAt === undefined ? {} : { uptimeMs: Math.max(0, Date.now() - onlineAt) }),
                retainOnClose,
                authRefreshed: true,
              })
            }
            finish(new ControlConnectionError('CREDENTIALS_REFRESHED', 'Retry hello with refreshed credentials.'))
            return
          }
          // A locally requested close is a transition, not evidence that the
          // Server is unavailable. Real failures on the next attempt still set
          // terminalError through the normal failure path.
          if (this.reconnectRequested && event.code === 4000 && event.reason === 'manual reconnect' && socketError === undefined) {
            finish()
            return
          }
          const finalCode = socketError ?? closeCode(event.code)
          const safeClose = safeCloseCode(event.code)
          const closeReason = classifyControlCloseReason(event.code, event.reason, socketError, lastSocketErrorReason)
          if (acknowledged) {
            if (this.terminalError === undefined) this.terminalError = finalCode
            this.logger.info('server control connection closed', {
              code: safeControlLogCode(finalCode, event.code),
              ...(safeClose === undefined ? {} : { closeCode: safeClose }),
              reason: closeReason,
              ...(sessionId === undefined ? {} : { connectionSessionId: sessionId }),
              ...(onlineAt === undefined ? {} : { uptimeMs: Math.max(0, Date.now() - onlineAt) }),
              retainOnClose,
              ...(reroute ? { reroute: true } : {}),
            })
            finish()
            return
          }
          finish(new ControlConnectionError(finalCode, event.reason || 'Server control connection closed.', {
            phase: opened ? 'ws_hello' : 'ws_upgrade',
            ...(safeClose === undefined ? {} : { closeCode: safeClose }),
            reason: closeReason,
          }))
        }
        void close()
      }
      const closeSocket = (code: number, reason: string): void => {
        try {
          socket.close(code, reason)
        } catch {
          try {
            socket.close(1000, reason)
          } catch {
            // Half-open or CONNECTING sockets may fail to send a close frame; settle below.
          }
        }
        ;(socket as { terminate?: () => void }).terminate?.()
        handleClose({ code, reason }, true)
      }
      this.forceCloseSocket = closeSocket
      const armLiveness = (): void => {
        clearLiveness()
        const timeoutMs = Math.max(15_000, this.heartbeatIntervalMs * 3)
        livenessTimer = setTimeout(() => {
          livenessTimer = undefined
          if (this.stopped || settled || closing || this.socket !== socket) return
          const silentMs = this.lastActiveAt === undefined ? timeoutMs : Math.max(0, Date.now() - this.lastActiveAt)
          this.logger.warn('server control heartbeat timeout; reconnecting', {
            silentMs,
            heartbeatIntervalMs: this.heartbeatIntervalMs,
          })
          closeSocket(4009, 'heartbeat timeout')
        }, timeoutMs)
        ;(livenessTimer as { unref?: () => void }).unref?.()
      }
      upgradeTimer = setTimeout(() => closeSocket(4001, 'upgrade timeout'), retryCached ? 10_000 : 30_000)
      ;(upgradeTimer as { unref?: () => void }).unref?.()
      socket.onopen = () => {
        if (settled || closing || this.socket !== socket) return
        opened = true
        if (upgradeTimer !== undefined) {
          clearTimeout(upgradeTimer)
          upgradeTimer = undefined
        }
        // The hello deadline starts after the WebSocket upgrade. The handshake
        // itself can be slow, and closing a socket while CONNECTING throws in
        // some implementations (including Node's built-in WebSocket).
        helloTimer = setTimeout(() => closeSocket(4001, 'hello timeout'), 10_000)
        this.sendControl('hello', {
          role: 'host',
          deviceId: this.identity.deviceId,
          accessToken: credentials.accessToken,
          protocols: [PROTOCOL_VERSION],
          clientVersion: PLUGIN_VERSION,
          ...(this.harnessVersion === undefined ? {} : { harnessVersion: this.harnessVersion }),
          capabilities: [...new Set([...offeredCapabilities, 'gateway.discovery.v1'])],
          ...(recoveryTickets.length ? { recoveryTickets } : {}),
        })
      }
      socket.onmessage = event => {
        if (settled || closing || this.socket !== socket) return
        try {
          const preview = decodeControl(event.data, this.controlFrameLimits)
          if (preview.type === 'error') {
            const payload = requireControlError(preview.payload)
            if (payload.code === 'AGENT_SHARE_REVOKED' && payload.connectionId !== undefined) {
              this.tunnels.get(payload.connectionId)?.share?.stop()
            }
            if (payload.code === 'DEVICE_REVOKED' || payload.connectionId === undefined) {
              socketError = payload.code
              if (payload.code !== 'AUTH_INVALID' && payload.code !== 'TOKEN_EXPIRED') {
                this.terminalError = payload.code
              }
            }
          }
        } catch {
          // Malformed frames are handled in order by messageQueue below.
        }
        messageQueue = messageQueue.then(async () => {
          if (settled || this.socket !== socket) return
          const frame = decodeControl(event.data, this.controlFrameLimits)
          this.lastActiveAt = Date.now()
          if (acknowledged) armLiveness()
          if (frame.type === 'hello.ack') {
            const payload = requireHelloAck(frame.payload)
            this.heartbeatIntervalMs = payload.heartbeatIntervalMs
            this.webRtcNegotiateTimeoutMs = resolveWebRtcNegotiateTimeoutMs(payload.webrtcFallbackTimeoutMs)
            this.authRecoveryAttempted = false
            this.controlFrameLimits = {
              maxControlFrameBytes: payload.maxControlFrameBytes,
              maxRelayFrameBytes: payload.maxRelayFrameBytes,
            }
            this.negotiatedCapabilities = acceptNegotiatedCapabilities(offeredCapabilities, payload.capabilities)
            this.serverWebRtcEnabled = payload.webrtcEnabled !== false
            if (!this.negotiatedCapabilities.some(capability =>
              capability === 'transport.relay'
              || capability === 'transport.lan'
              || capability === 'transport.p2p'
              || capability === 'transport.turn')) {
              throw new ControlConnectionError('INVALID_MESSAGE', 'Server did not negotiate a transport capability.')
            }
            acknowledged = true
            onlineAt = Date.now()
            sessionId = sessionIdDigest(payload.connectionSessionId)
            clearTimeout(helloTimer)
            armLiveness()
            // Warm the RTC backend right away: loading it lazily inside the
            // first signal.offer handler added seconds to every first WebRTC
            // negotiation and blocked the control frame queue.
            if (this.rtcFactory === undefined && this.rtcFactoryProvider !== undefined && !this.config.forceRelay && this.canUseWebRtc()) {
              void this.rtcFactoryProvider().then(factory => {
                if (factory !== undefined) this.rtcFactory ??= factory
              }).catch(() => undefined)
            }
            for (const tunnel of [...this.tunnels.values()]) {
              const required = tunnel.transport === 'relay' ? RELAY_RESUME_CAPABILITY : WEBRTC_RESUME_CAPABILITY
              if (tunnel.lease && !this.negotiatedCapabilities.includes(required)) await this.dropTunnel(tunnel.connectionId)
            }
            this.onlineSince = Date.now()
            this.online = true
            this.terminalError = undefined
            this.logger.info('server control connection online', {
              serverVersion: payload.serverVersion,
              connectionSessionId: sessionId,
            })
            for (const tunnel of this.tunnels.values()) tunnel.lease?.tick(true)
            this.onOnline?.()
            return
          }
          // WHY: Connection-level `error` frames legitimately arrive before
          // `hello.ack` when the Server rejects `hello` (e.g. expired accessToken,
          // revoked device, unsupported version, or handshake rate limit).
          if (!acknowledged && (frame.type !== 'error' || requireControlError(frame.payload).connectionId !== undefined)) {
            throw new ControlConnectionError('INVALID_MESSAGE', 'Server sent a frame before hello.ack.')
          }
          if (closing && frame.type === 'connect.incoming') return
          await this.handleFrame(frame)
          if (!acknowledged && !closing) closeSocket(4001, socketError ?? 'hello rejected')
        }).catch(error => {
          if (settled || this.socket !== socket) return
          invalidControl = true
          const code = errorCode(error)
          this.terminalError = code
          this.logger.error('server control frame failed', {
            code: safeControlLogCode(code),
            reason: diagnosticReason(error),
          })
          closeSocket(4008, 'invalid control frame')
        })
      }
      socket.onerror = event => {
        const reason = classifySocketErrorReason(event)
        if (reason !== 'socket_error' || lastSocketErrorReason === undefined) {
          lastSocketErrorReason = reason
        }
        if (!acknowledged) {
          finish(new ControlConnectionError('CONNECTION_FAILED', 'Unable to open the Server WebSocket.', {
            phase: opened ? 'ws_hello' : 'ws_upgrade',
            reason,
          }))
        }
      }
      socket.onclose = event => {
        handleClose(event)
      }
    }).catch(async error => {
      if (!this.stopped && errorCode(error) === 'DEVICE_REVOKED') {
        const cleared = await this.api.clearAuthorization(credentials).catch(clearError => {
          this.logger.error('failed to clear revoked Host authorization', { code: safeControlLogCode(errorCode(clearError)) })
        })
        if (cleared === false) {
          this.terminalError = undefined
          this.authRecoveryAttempted = false
          this.logger.info('ignored revocation for superseded Host credentials')
          throw new ControlConnectionError('CREDENTIALS_REFRESHED', 'A newer Host authorization is available.')
        }
      }
      throw error
    })
  }

  private async handleFrame(frame: ReturnType<typeof decodeControlFrame>): Promise<void> {
    if (frame.type === 'ping') {
      const nonce = objectValue(frame.payload, 'nonce')
      if (typeof nonce !== 'string') throw new ControlConnectionError('INVALID_MESSAGE', 'Control ping has no nonce.')
      this.sendControl('pong', { nonce })
      return
    }
    if (frame.type === 'agent-share.closed') {
      const { connectionId } = agentShareClosedSchema.parse(frame.payload)
      if (this.negotiatedCapabilities.includes(AGENT_SHARE_CLOSE_CAPABILITY) && this.tunnels.get(connectionId)?.share) {
        await this.dropTunnel(connectionId)
      }
      return
    }
    if (frame.type === 'agent-share.lease') {
      const lease = agentShareLeaseSchema.parse(frame.payload)
      this.tunnels.get(lease.connectionId)?.share?.renew(lease.grantId, lease.leaseExpiresAt, frame.timestamp)
      return
    }
    if (frame.type === 'connection.lease.ack') {
      const ack = frame.payload as ConnectionLeaseAck
      this.tunnels.get(ack.connectionId)?.lease?.acknowledge(ack)
      return
    }
    if (frame.type === 'pong') return
    if (frame.type === 'connect.incoming') {
      await this.handleConnectIncoming(requireConnectIncoming(frame.payload), frame.timestamp)
      return
    }
    if (frame.type === 'secure.handshake') {
      await this.handleHandshake(requireHandshake(frame.payload))
      return
    }
    if (frame.type === 'relay') {
      const payload = requireRelay(frame.payload)
      if (this.tunnels.get(payload.connectionId)?.dataSocket !== undefined) return
      await this.handleRelay(payload)
      return
    }
    if (frame.type === 'signal.offer') {
      if (!this.hasNegotiatedWebRtcCapability()) {
        throw new ControlConnectionError('INVALID_MESSAGE', 'Server forwarded WebRTC signaling without negotiating it.')
      }
      // RTC backend loading and the TURN credential fetch must not block the
      // serial control frame queue: ICE candidates and the secure handshake
      // keep flowing while the offer is still being prepared.
      void this.handleSignalOffer(requireSignal(frame.payload)).catch(error => {
        if (this.stopped) return
        this.logger.warn('webrtc offer handling failed', { reason: diagnosticReason(asError(error)) })
      })
      return
    }
    if (frame.type === 'signal.ice') {
      this.handleSignalIce(requireSignalIce(frame.payload))
      return
    }
    if (frame.type === 'transport.selected') {
      await this.handleTransportSelected(requireTransportSelected(frame.payload))
      return
    }
    if (frame.type === 'signal.answer') return
    if (frame.type === 'error') {
      const payload = requireControlError(frame.payload)
      if (payload.code === 'DEVICE_REVOKED') {
        this.terminalError = payload.code
        if (this.forceCloseSocket) this.forceCloseSocket(4004, 'device revoked')
        else this.socket?.close(4004, 'device revoked')
      } else if (payload.connectionId !== undefined) {
        await this.dropTunnel(payload.connectionId, payload.code, {
          closedBy: 'server',
          retryable: payload.retryable,
        })
        const fields = {
          code: safeControlLogCode(payload.code),
          connectionId: shortId(payload.connectionId),
          retryable: payload.retryable,
        }
        // Retryable closes also cover ordinary Client disconnects, so they stay
        // at info. Debug hid the Server-side origin that shares the
        // CONNECTION_FAILED fallback code with local channel failures.
        if (payload.retryable) this.logger.info('server closed a remote connection', fields)
        else this.logger.warn('server closed a remote connection', fields)
      } else if (payload.code === 'AUTH_INVALID' || payload.code === 'TOKEN_EXPIRED') {
        this.logger.warn('server returned a control error', { code: safeControlLogCode(payload.code), retryable: payload.retryable })
        if (this.forceCloseSocket) this.forceCloseSocket(4002, payload.code)
        else this.socket?.close(4002, payload.code)
      } else if (payload.code === 'UNSUPPORTED_VERSION') {
        this.terminalError = payload.code
        this.logger.warn('server returned a control error', { code: safeControlLogCode(payload.code), retryable: payload.retryable })
        if (this.forceCloseSocket) this.forceCloseSocket(4011, 'unsupported version')
        else this.socket?.close(4011, 'unsupported version')
      } else if (payload.code === 'CONNECTION_REPLACED') {
        this.terminalError = payload.code
        this.logger.warn('server returned a control error', { code: safeControlLogCode(payload.code), retryable: payload.retryable })
        if (this.forceCloseSocket) this.forceCloseSocket(4003, 'connection replaced')
        else this.socket?.close(4003, 'connection replaced')
      } else {
        this.terminalError = payload.code
        this.logger.warn('server returned a control error', { code: safeControlLogCode(payload.code), retryable: payload.retryable })
      }
      return
    }
    throw new ControlConnectionError('INVALID_MESSAGE', `Unexpected Server control frame: ${frame.type}`)
  }

  private async handleConnectIncoming(payload: ConnectIncomingPayload, issuedAt: number): Promise<void> {
    // Each connection attempt has a unique ID, even for the same device.
    // A repeated frame must not destroy a live channel or orphan its sockets.
    if (this.tunnels.has(payload.connectionId)) {
      this.logger.warn('duplicate incoming connection ignored', { connectionId: shortId(payload.connectionId) })
      return
    }
    const sourceSocket = this.socket
    if (payload.fastLan && (!this.canUseWebRtc() || !this.negotiatedCapabilities.includes(FAST_LAN_CAPABILITY)
      || !this.negotiatedCapabilities.includes('transport.lan') || !payload.preferredTransports.includes('lan')
      || this.config.forceRelay)) {
      this.sendControl('connect.rejected', { connectionId: payload.connectionId })
      return
    }
    let peer: Pick<TrustedPeer, 'deviceId' | 'publicKey'>
    let membershipId: string | undefined
    let share: AgentShareLease | undefined
    if (payload.authorization === 'agent-share') {
      if (!this.negotiatedCapabilities.includes(AGENT_SHARE_CAPABILITY)
        || payload.scope !== AGENT_SHARE_SCOPE || !payload.grantId || !payload.leaseExpiresAt) {
        this.sendControl('connect.rejected', { connectionId: payload.connectionId })
        return
      }
      share = new AgentShareLease(payload, payload.grantId, payload.leaseExpiresAt, () => {
        if (this.tunnels.get(payload.connectionId)?.share === share) void this.dropTunnel(payload.connectionId, 'AGENT_SHARE_REVOKED')
      }, issuedAt)
      if (!share.valid()) {
        share.stop()
        this.sendControl('connect.rejected', { connectionId: payload.connectionId })
        return
      }
      peer = { deviceId: payload.clientDeviceId, publicKey: payload.clientIdentityKey }
    } else {
      let descriptor: AuthorizedPeerDevice
      try {
        descriptor = await this.api.deviceFor(payload.clientDeviceId)
      } catch (error) {
        if (this.socket !== sourceSocket) return
        this.sendControl('connect.rejected', { connectionId: payload.connectionId })
        this.logger.warn('connection rejected by account authorization', {
          clientDeviceId: shortId(payload.clientDeviceId),
          code: errorCode(error),
          ...(error instanceof ServerApiError && error.phase !== undefined ? { phase: error.phase } : {}),
          ...(error instanceof ServerApiError && error.reason !== undefined ? { reason: error.reason } : {}),
          ...(error instanceof ServerApiError && error.status !== undefined ? { status: error.status } : {}),
        })
        return
      }
      if (this.socket !== sourceSocket) return
      if (descriptor.role !== 'client' || descriptor.deviceId !== payload.clientDeviceId
        || descriptor.identityKey !== payload.clientIdentityKey) {
        this.sendControl('connect.rejected', { connectionId: payload.connectionId })
        this.logger.warn('connection rejected by peer identity validation', {
          clientDeviceId: shortId(payload.clientDeviceId),
        })
        return
      }
      membershipId = descriptor.membershipId
      const existing = this.identities.trustedPeer(descriptor.deviceId)
      const stalePin = existing !== undefined && existing.publicKey !== descriptor.identityKey
      // A stale pin means the peer re-authorized with the account and obtained a new
      // identity key. descriptor.identityKey has already been validated against the
      // account directory above, so rotating the pin for the same membership is safe
      // when the operator opts in via config.rotatePinnedPeerKey.
      const rotateStalePin = stalePin
        && this.config.rotatePinnedPeerKey
        && existing.membershipId === descriptor.membershipId
      if (stalePin && !rotateStalePin) {
        this.sendControl('connect.rejected', { connectionId: payload.connectionId })
        this.logger.warn('connection rejected by pinned peer identity', {
          clientDeviceId: shortId(payload.clientDeviceId),
        })
        return
      }
      if (rotateStalePin) {
        this.logger.warn('rotating pinned peer identity for same-membership device', {
          clientDeviceId: shortId(payload.clientDeviceId),
        })
      }
      peer = existing !== undefined && !stalePin
        && existing.membershipId === descriptor.membershipId
        && existing.name === descriptor.name
        && existing.platform === descriptor.platform
        ? existing
        : await this.identities.trustPeer({
            deviceId: descriptor.deviceId,
            name: descriptor.name,
            platform: descriptor.platform,
            publicKey: descriptor.identityKey,
            membershipId: descriptor.membershipId,
          })
    }
    if (this.socket !== sourceSocket) return
    let personal: Awaited<ReturnType<typeof reserveRelay>>
    if (payload.privateRelay && payload.authorization === 'account'
      && payload.preferredTransports.includes('relay')
      && this.negotiatedCapabilities.includes(PRIVATE_RELAY_CAPABILITY)
      && this.negotiatedCapabilities.includes('transport.relay.attach')
      && (this.relayRetryAfter.get(peer.deviceId) ?? 0) <= Date.now()) {
      const relay = await this.relaySettings.current()
      if (this.stopped || this.socket !== sourceSocket) return
      if (relay && (payload.privateRelay !== 'wss' || relay.endpoint.startsWith('wss://'))) {
        personal = await reserveRelay(relay, payload.connectionId, this.identity.deviceId, peer.deviceId)
          .catch(() => undefined)
      }
      if (this.stopped || this.socket !== sourceSocket) return
    }
    const noise = new NoiseIkSession({
      role: 'responder',
      localPrivateKey: this.identity.privateKey,
      localPublicKey: this.identity.publicKey,
      remotePublicKey: peer.publicKey,
      prologue: createNoisePrologue(payload.connectionId, this.identity.deviceId, peer.deviceId),
    })
    const tunnel: PendingTunnel = {
      memberUploadExpiresAt: payload.memberUploadExpiresAt,
      maxUploadBytes: payload.maxUploadBytes,
      recoveryTicket: this.negotiatedCapabilities.includes(WEBRTC_RESUME_CAPABILITY) ? payload.recoveryTicket : undefined,
      relayRecoveryTicket: !personal && this.negotiatedCapabilities.includes(RELAY_RESUME_CAPABILITY) ? payload.relayRecoveryTicket : undefined,
      connectionId: payload.connectionId,
      membershipId,
      share,
      peer,
      preferredTransports: payload.preferredTransports,
      fastLan: payload.fastLan,
      noise,
      transport: 'negotiating',
      ...(personal ? { privateRelay: true, relayAssignment: { ...personal.host, relayNodeId: 'private' } }
        : typeof payload.relayEndpoint === 'string' && typeof payload.relayTicket === 'string'
        ? { relayAssignment: payload as RelayAssignment }
        : {}),
    }
    this.tunnels.set(payload.connectionId, tunnel)
    this.sendControl('connect.accepted', {
      connectionId: payload.connectionId,
      ...(personal && { privateRelay: personal.client }),
    })
    if (!tunnel.fastLan && !this.config.forceRelay && this.rtcFactoryProvider
      && this.negotiatedCapabilities.includes(ICE_PREFETCH_CAPABILITY)
      && this.tunnelAllowsWebRtc(tunnel)) {
      void this.startIceRequest(tunnel, true)
    }
  }

  private startIceRequest(tunnel: PendingTunnel, prefetch: boolean) {
    const controller = new AbortController()
    const started = performance.now()
    // A speculative request may never have an Offer waiting for it.
    const result = this.api.turnCredentials(tunnel.connectionId, this.gatewayBaseUrl, controller.signal)
      .then(servers => ({ servers }), (error: unknown) => ({ error }))
    void result.then(outcome => {
      if (!controller.signal.aborted) this.logger.info('host ICE configuration', {
        hostIceMs: Math.round(performance.now() - started), prefetch, success: 'servers' in outcome,
      })
    })
    tunnel.iceRequest = { controller, result }
    return result
  }

  private async handleHandshake(payload: SecureHandshakePayload): Promise<void> {
    const tunnel = this.tunnels.get(payload.connectionId)
    if (payload.targetDeviceId !== this.identity.deviceId || payload.step !== 1) {
      throw new ControlConnectionError('SECURE_CHANNEL_FAILED', 'Noise IK handshake is not valid for this connection.')
    }
    if (tunnel === undefined) {
      // A peer may disconnect while its first handshake is still queued.
      // No matching tunnel means no authentication or reply, not a failure
      // of the shared control socket and its other established tunnels.
      this.logger.warn('stale secure handshake ignored', { connectionId: shortId(payload.connectionId) })
      return
    }
    if (tunnel.channel !== undefined) {
      // A queued Relay/WebRTC fallback can deliver the initiator's first
      // handshake again after the authenticated channel is already ready.
      // It belongs to this exact tunnel, so ignore it without taking the
      // Host's shared control connection offline.
      this.logger.warn('duplicate secure handshake ignored', {
        connectionId: shortId(tunnel.connectionId),
        peerDeviceId: shortId(tunnel.peer.deviceId),
      })
      return
    }
    const awaitingRelayData = tunnel.transport === 'relay' && tunnel.relayAssignment !== undefined && !tunnel.dataReady
    if ((tunnel.transport === 'negotiating' && (tunnel.rtc !== undefined || tunnel.relayAssignment !== undefined))
      || awaitingRelayData) {
      // transport.selected and secure.handshake traverse the Server control
      // plane separately. Do not guess Relay if forwarding or the responder's
      // RTC-ready callback delivers the handshake first; resume as soon as
      // either side confirms the selected data plane.
      if (tunnel.pendingHandshake === undefined) tunnel.pendingHandshake = payload
      else this.logger.warn('duplicate pending secure handshake ignored', {
        connectionId: shortId(tunnel.connectionId),
        peerDeviceId: shortId(tunnel.peer.deviceId),
      })
      return
    }
    await this.completeHandshake(tunnel, payload)
  }

  private async completeHandshake(tunnel: PendingTunnel, payload: SecureHandshakePayload): Promise<void> {
    tunnel.noise.readHandshake(fromBase64Url(payload.data))
    const reply = tunnel.noise.writeHandshake()
    if (!tunnel.noise.complete) throw new ControlConnectionError('SECURE_CHANNEL_FAILED', 'Noise IK handshake did not complete.')
    const viaWebRtc = tunnel.rtc !== undefined
      && (tunnel.transport === 'lan' || tunnel.transport === 'p2p' || tunnel.transport === 'turn')
    if (!viaWebRtc && tunnel.transport === 'negotiating') {
      tunnel.iceRequest?.controller.abort()
      tunnel.iceRequest = undefined
      tunnel.transport = 'relay'
    }
    const mode = viaWebRtc
      ? tunnel.transportMode ?? (tunnel.transport === 'turn' ? 'TURN' : tunnel.transport === 'lan' ? 'LAN' : 'P2P')
      : 'Relay'
    const transmit = viaWebRtc
      ? (ciphertext: Uint8Array) => tunnel.rtc!.send(ciphertext)
      : (ciphertext: Uint8Array) => this.sendRelay(tunnel, ciphertext)
    const allowTransportUpgrade = this.rtcFactoryProvider !== undefined
      && !this.config.forceRelay
      && this.tunnelAllowsWebRtc(tunnel)
    const channel: ServerNoiseChannel = new ServerNoiseChannel(tunnel, transmit, async () => {
      // The connection controller may close the channel directly. If it still
      // owns this tunnel, clean up its transport without re-entering the
      // controller's closeConnection path.
      if (this.tunnels.get(tunnel.connectionId) !== tunnel) return
      this.notifyTunnelClosed(tunnel)
      this.tunnels.delete(tunnel.connectionId)
      await this.closeTunnelTransport(tunnel)
    }, mode, !allowTransportUpgrade ? undefined : (publishEvent: (message: RemoteMessage) => Promise<void>): TransportUpgradeHost => new TransportUpgradeHost({
      connectionId: tunnel.connectionId,
      peerDeviceId: tunnel.peer.deviceId,
      currentMode: () => channel.mode,
      outboundCounter: () => channel.outboundCounter,
      loadRtcFactory: async () => {
        if (this.rtcFactory === undefined && this.rtcFactoryProvider !== undefined) {
          this.rtcFactory = await this.rtcFactoryProvider().catch(() => undefined)
        }
        return this.rtcFactory
      },
      fetchIceServers: async id => {
        // Let failures propagate: TransportUpgradeHost logs an explicit
        // no-STUN warning and falls back to host candidates only (#965).
        const servers = await this.api.turnCredentials(id, this.gatewayBaseUrl)
        return tunnel.preferredTransports.includes('turn') ? servers : stunOnlyIceServers(servers)
      },
      onReceiveSequencedCiphertext: (counter, ciphertext, source) => {
        if (this.tunnels.get(tunnel.connectionId) !== tunnel || tunnel.channel !== channel) return
        try {
          channel.receive(counter, ciphertext, source)
        } catch {
          void this.dropTunnel(tunnel.connectionId, 'SECURE_CHANNEL_FAILED')
        }
      },
      adoptRtc: async (rtc, upgradedMode, attemptId, adoptOptions) => {
        const prevRtc = tunnel.rtc
        const drainingRtc = prevRtc !== undefined && prevRtc !== rtc ? prevRtc : undefined
        const drainingDataSocket = drainingRtc === undefined ? tunnel.dataSocket : undefined
        tunnel.rtc = rtc
        tunnel.transport = wireFromTransportTier(upgradedMode)
        tunnel.transportMode = upgradedMode
        rtc.onClose(() => {
          if (this.tunnels.get(tunnel.connectionId) === tunnel && tunnel.rtc === rtc) {
            void this.dropTunnel(tunnel.connectionId, 'CONNECTION_FAILED')
          }
        })
        rtc.onError(() => {
          if (this.tunnels.get(tunnel.connectionId) === tunnel && tunnel.rtc === rtc) {
            void this.dropTunnel(tunnel.connectionId, 'CONNECTION_FAILED')
          }
        })
        if (drainingRtc !== undefined) {
          tunnel.drainingRtcs ??= new Set()
          tunnel.drainingRtcs.add(drainingRtc)
        }
        let unsubscribeDrainingClose: (() => void) | undefined
        if (drainingRtc !== undefined) {
          unsubscribeDrainingClose = drainingRtc.onClose(() => {
            unsubscribeDrainingClose?.()
            unsubscribeDrainingClose = undefined
            tunnel.drainingRtcs?.delete(drainingRtc)
            channel.releaseDrainingLeg(drainingRtc)
            void drainingRtc.close().catch(() => undefined)
          })
        }
        const endCounter = drainingRtc !== undefined
          ? await channel.upgradeTransport(
              upgradedMode,
              (counter: number, ciphertext: Uint8Array) => rtc.send(wrapUpgradedTransportFrame(counter, ciphertext)),
              drainingRtc,
              attemptId,
              (stale: RtcDataChannelTransport) => {
                unsubscribeDrainingClose?.()
                unsubscribeDrainingClose = undefined
                tunnel.drainingRtcs?.delete(stale)
                void stale.close().catch(() => undefined)
              },
              adoptOptions?.awaitPeerCloseBeforeDispose,
            )
          : await channel.upgradeTransport(
              upgradedMode,
              (counter: number, ciphertext: Uint8Array) => rtc.send(wrapUpgradedTransportFrame(counter, ciphertext)),
              drainingDataSocket,
              attemptId,
              drainingDataSocket === undefined
                ? undefined
                : (stale: WebSocketLike) => {
                    this.retireDataSocket(tunnel, stale)
                  },
              adoptOptions?.awaitPeerCloseBeforeDispose,
            )
        return endCounter
      },
      confirmPreviousLegDrain: (attemptId, clientPreviousLegEndCounter) =>
        channel.confirmPreviousLegDrain(attemptId, clientPreviousLegEndCounter),
      publishEvent,
      logger: this.logger,
    }))
    tunnel.channel = channel
    const sourceSocket = this.socket
    try {
      if (tunnel.share) await this.connections.accept(channel, tunnel.share)
      else await this.connections.accept(channel)
    } catch (error) {
      if (this.socket !== sourceSocket || this.tunnels.get(tunnel.connectionId) !== tunnel) return
      throw error
    }
    // Registration can wait behind another peer. Never send step 2 or start
    // a recovery lease after the data channel or control socket was retired.
    if (sourceSocket?.readyState !== 1 || this.socket !== sourceSocket || this.tunnels.get(tunnel.connectionId) !== tunnel) return
    if (tunnel.share && !tunnel.share.valid()) return
    // Publish the responder handshake only after the channel is registered.
    // The Client starts its first RPC as soon as step 2 arrives; sending the
    // reply earlier lets WebRTC deliver that RPC while tunnel.channel is still
    // undefined, which silently drops the request.
    this.sendControl('secure.handshake', {
      connectionId: tunnel.connectionId,
      targetDeviceId: tunnel.peer.deviceId,
      step: 2,
      data: toBase64Url(reply),
    } satisfies SecureHandshakePayload)
    const leaseTicket = viaWebRtc ? tunnel.recoveryTicket
      : tunnel.transport === 'relay' && tunnel.dataReady && tunnel.dataSocket?.readyState === 1 ? tunnel.relayRecoveryTicket : undefined
    if (leaseTicket) {
      tunnel.lease = new ControlLease(tunnel.connectionId, leaseTicket, payload => {
        if (!this.online) {
          throw new ControlConnectionError('CONNECTION_FAILED', 'Server control socket is not authenticated.')
        }
        const heartbeatTimeoutMs = Math.max(15_000, this.heartbeatIntervalMs * 3)
        if (this.lastActiveAt !== undefined && Date.now() - this.lastActiveAt >= heartbeatTimeoutMs) {
          if (this.forceCloseSocket) this.forceCloseSocket(4009, 'heartbeat timeout')
          else this.socket?.close(4009, 'heartbeat timeout')
          throw new Error('Control heartbeat timed out')
        }
        this.sendControl('connection.lease.request', payload)
      }, () => { void this.dropTunnel(tunnel.connectionId, 'CONNECTION_FAILED') }, {
        onAckRejected: event => {
          this.logger.warn('control lease ack rejected', {
            connectionId: shortId(event.connectionId),
            reason: event.reason,
            requestId: event.requestId,
            ...(event.leaseMs === undefined ? {} : { leaseMs: event.leaseMs }),
            ...(event.ageMs === undefined ? {} : { ageMs: event.ageMs }),
            ...(event.remainingMs === undefined ? {} : { remainingMs: Math.round(event.remainingMs) }),
          })
        },
      })
      tunnel.lease.start()
    }
    this.logger.info('authenticated peer channel ready', {
      connectionId: shortId(tunnel.connectionId),
      peerDeviceId: shortId(tunnel.peer.deviceId),
      transport: mode,
    })
  }

  private async resumePendingHandshake(tunnel: PendingTunnel): Promise<void> {
    if (this.tunnels.get(tunnel.connectionId) !== tunnel) return
    if (tunnel.transport === 'relay' && tunnel.relayAssignment !== undefined && !tunnel.dataReady) return
    const payload = tunnel.pendingHandshake
    if (payload === undefined || tunnel.channel !== undefined || tunnel.transport === 'negotiating') return
    tunnel.pendingHandshake = undefined
    await this.completeHandshake(tunnel, payload)
  }

  private async handleRelay(payload: RelayPayload): Promise<void> {
    if (!this.negotiatedCapabilities.includes('transport.relay')) {
      throw new ControlConnectionError('INVALID_MESSAGE', 'Server forwarded Relay without negotiating it.')
    }
    if (payload.targetDeviceId !== this.identity.deviceId) {
      throw new ControlConnectionError('INVALID_MESSAGE', 'Relay frame target does not match this Host.')
    }
    const tunnel = this.tunnels.get(payload.connectionId)
    if (tunnel?.channel === undefined) {
      this.logger.warn('stale relay frame ignored', {
        connectionId: shortId(payload.connectionId),
      })
      return
    }
    try {
      tunnel.channel.receive(payload.counter, fromBase64Url(payload.ciphertext))
    } catch (error) {
      await tunnel.channel.close()
      throw new ControlConnectionError('SECURE_CHANNEL_FAILED', asError(error).message)
    }
  }

  private async handleSignalOffer(payload: SignalPayload): Promise<void> {
    const tunnel = this.tunnels.get(payload.connectionId)
    if (tunnel === undefined || payload.targetDeviceId !== this.identity.deviceId) {
      this.logger.warn('stale webrtc offer ignored', { connectionId: shortId(payload.connectionId) })
      return
    }
    if (tunnel.channel !== undefined || tunnel.rtc !== undefined || tunnel.rtcOfferCount !== undefined || tunnel.transport !== 'negotiating') {
      // Late or duplicate offer after relay establishment / RTC start: ignore.
      this.logger.warn('duplicate webrtc offer ignored', { connectionId: shortId(tunnel.connectionId) })
      return
    }
    if (this.config.forceRelay || !this.serverWebRtcEnabled) {
      // Device-level or server-advertised relay-only mode (webrtc plan §11):
      // ignore the offer so only this tunnel falls back to Relay.
      this.logger.warn(
        this.config.forceRelay ? 'webrtc offer ignored: forceRelay is enabled' : 'webrtc offer ignored: server disabled WebRTC',
        { connectionId: shortId(tunnel.connectionId) },
      )
      return
    }
    tunnel.rtcOfferCount = (tunnel.rtcOfferCount ?? 0) + 1
    if (this.rtcFactory === undefined && this.rtcFactoryProvider !== undefined) {
      this.rtcFactory = await this.rtcFactoryProvider().catch(() => undefined)
    }
    if (this.rtcFactory === undefined) {
      tunnel.iceRequest?.controller.abort()
      tunnel.iceRequest = undefined
      // No Node RTC backend on this Host (webrtc plan §6.2): drop the offer so
      // the initiator times out and falls back to the Relay data plane.
      this.logger.warn('webrtc offer ignored: no RTC backend available', { connectionId: shortId(tunnel.connectionId) })
      return
    }
    let iceServers: RtcIceServer[] = []
    let iceFetchFailed = false
    if (!tunnel.fastLan) {
      try {
        if (this.tunnels.get(tunnel.connectionId) !== tunnel || tunnel.transport !== 'negotiating') return
        const prefetched = tunnel.iceRequest
        let result = await (prefetched?.result ?? this.startIceRequest(tunnel, false))
        // HTTP can overtake connect.accepted on the control socket. An Offer
        // proves the gateway has now accepted this particular connection.
        if (prefetched && !prefetched.controller.signal.aborted && 'error' in result
          && result.error instanceof ServerApiError && result.error.status === 404
          && result.error.code === 'CONNECTION_NOT_FOUND' && this.tunnels.get(tunnel.connectionId) === tunnel
          && tunnel.transport === 'negotiating') {
          result = await this.startIceRequest(tunnel, false)
        }
        if ('error' in result) throw result.error
        iceServers = result.servers
      } catch (error) {
        if (this.tunnels.get(tunnel.connectionId) !== tunnel || tunnel.transport !== 'negotiating') return
        iceFetchFailed = true
        this.logger.warn('TURN credentials unavailable; trying direct candidates', {
          connectionId: shortId(tunnel.connectionId),
          code: errorCode(error),
        })
      } finally {
        tunnel.iceRequest = undefined
      }
    }
    // Authorization/credentials can finish after this connection was dropped
    // or after the initiator gave up and selected the relay data plane.
    if (this.stopped || this.tunnels.get(tunnel.connectionId) !== tunnel || tunnel.rtc !== undefined
      || tunnel.channel !== undefined || tunnel.transport !== 'negotiating') return
    const fetchedIceServerCount = iceServers.length
    const fetchedHasStun = hasStunIceServer(iceServers)
    if (!tunnel.preferredTransports.includes('turn')) iceServers = stunOnlyIceServers(iceServers)
    // Empty / TURN-only lists must not silently fall back to a hardcoded
    // public STUN server in the RTC backend (#965): warn explicitly and
    // gather host candidates only (plus TURN relay candidates if present).
    if (!tunnel.fastLan) warnIfNoStunIceServer(this.logger, iceServers, {
      connectionId: shortId(tunnel.connectionId),
      reason: iceFetchFailed
        ? 'fetch-failed'
        : fetchedIceServerCount > 0 && !fetchedHasStun
          ? 'no-stun'
          : undefined,
    })
    const rtc = new RtcDataChannelTransport({
      role: 'responder',
      factory: this.rtcFactory,
      iceServers,
      onSignal: signal => this.sendRtcSignal(tunnel, signal),
      negotiateTimeoutMs: this.webRtcNegotiateTimeoutMs,
      label: `host<-${tunnel.peer.deviceId}`,
      onDiagnostic: event => {
        if (event.type !== 'local-candidate-filtered' && event.type !== 'candidate-pair-filtered') return
        this.logger.debug('webrtc candidate filtered', {
          connectionId: shortId(tunnel.connectionId),
          peerDeviceId: shortId(tunnel.peer.deviceId),
          type: event.type,
          reason: event.reason,
          candidate: event.type === 'local-candidate-filtered' ? event.candidate : event.localCandidate,
        })
      },
    })
    tunnel.rtc = rtc
    rtc.onMessage(data => tunnel.channel?.receive(undefined, data))
    rtc.onClose(() => this.handleRtcClosed(tunnel, rtc))
    rtc.onError(error => {
      void this.handleRtcFailed(tunnel, rtc, error)
    })
    void rtc.connect().then(() => {
      this.handleRtcOpened(tunnel, rtc.selectedTransport() ?? 'p2p')
    }).catch(error => {
      void this.handleRtcFailed(tunnel, rtc, asError(error))
    })
    rtc.handleSignal({ type: 'offer', sdp: payload.sdp })
    // Candidates that arrived while the RTC backend / TURN credentials were
    // still loading. The data-channel transport buffers them itself until the
    // remote description is set, so replay order is safe.
    const buffered = tunnel.pendingIce
    if (buffered !== undefined) {
      tunnel.pendingIce = undefined
      for (const candidate of buffered) rtc.handleSignal({ type: 'ice', candidate })
    }
  }

  private handleSignalIce(payload: SignalIcePayload): void {
    if (!this.hasNegotiatedWebRtcCapability()) {
      throw new ControlConnectionError('INVALID_MESSAGE', 'Server forwarded WebRTC signaling without negotiating it.')
    }
    const tunnel = this.tunnels.get(payload.connectionId)
    if (tunnel === undefined || payload.targetDeviceId !== this.identity.deviceId) return
    if (this.config.forceRelay || !this.serverWebRtcEnabled) return
    const rtc = tunnel.rtc
    if (rtc !== undefined) {
      rtc.handleSignal({ type: 'ice', candidate: payload.candidate })
      return
    }
    // The offer handler is still loading the RTC backend or TURN credentials.
    // Buffer the candidate instead of dropping it: lost trickle ICE was a
    // major source of slow or failed hole punching.
    if (tunnel.channel === undefined) (tunnel.pendingIce ??= []).push(payload.candidate)
  }

  private async handleTransportSelected(payload: TransportSelectedPayload): Promise<void> {
    const tunnel = this.tunnels.get(payload.connectionId)
    if (tunnel === undefined || payload.targetDeviceId !== this.identity.deviceId) {
      this.logger.warn('stale transport selection ignored', { connectionId: shortId(payload.connectionId) })
      return
    }
    if (tunnel.channel !== undefined) {
      // Selection is immutable once Noise has bound the business channel to a
      // data plane. Late duplicate control frames must not switch it beneath
      // an authenticated connection.
      if (tunnel.transport !== payload.transport) {
        this.logger.warn('late transport selection ignored', {
          connectionId: shortId(tunnel.connectionId),
          selected: payload.transport,
        })
      }
      return
    }
    const requiredCapability = `transport.${payload.transport}`
    if (!this.negotiatedCapabilities.includes(requiredCapability)) {
      throw new ControlConnectionError(
        'INVALID_MESSAGE',
        `Client selected unnegotiated transport: ${payload.transport}`,
      )
    }
    if (payload.transport !== 'relay' && !this.serverWebRtcEnabled) {
      this.logger.warn('client selected WebRTC while server disabled WebRTC', {
        connectionId: shortId(tunnel.connectionId),
        peerDeviceId: shortId(tunnel.peer.deviceId),
        transport: payload.transport,
      })
      await this.dropTunnel(tunnel.connectionId, 'CAPABILITY_NOT_SUPPORTED')
      if (this.socket?.readyState === 1) {
        try {
          this.sendControl('error', {
            code: 'CAPABILITY_NOT_SUPPORTED',
            message: 'WebRTC is disabled by the server.',
            retryable: false,
            connectionId: tunnel.connectionId,
          })
        } catch { /* control socket already closed */ }
      }
      return
    }
    if (payload.transport === 'relay') {
      const rtc = tunnel.rtc
      if (tunnel.transport !== 'relay' && (rtc !== undefined || (tunnel.rtcOfferCount ?? 0) > 0)) {
        this.logger.warn('client selected relay during webrtc negotiation', {
          connectionId: shortId(tunnel.connectionId),
          rtcOfferCountThisTunnel: tunnel.rtcOfferCount ?? 0,
          ...webrtcSummaryLogFields(rtc === undefined ? undefined : rtcDiagnostics(rtc)),
        })
      }
      tunnel.iceRequest?.controller.abort()
      tunnel.iceRequest = undefined
      tunnel.rtc = undefined
      tunnel.transport = 'relay'
      tunnel.transportMode = undefined
      await rtc?.close()
      // relay.ready arrives on the assigned data socket and may take up
      // to 15 seconds. Keep servicing control pings, cancellations and new
      // connects in the meantime. handleHandshake queues step 1 until ready.
      if (tunnel.relayAssignment !== undefined) void this.finishRelayHandshake(tunnel)
      else await this.resumePendingHandshake(tunnel)
      return
    }
    if (tunnel.rtc === undefined) {
      if (tunnel.transport === 'relay') {
        this.logger.warn('client selected WebRTC after responder already fell back to relay', {
          connectionId: shortId(tunnel.connectionId),
          peerDeviceId: shortId(tunnel.peer.deviceId),
          transport: payload.transport,
        })
        await this.dropTunnel(tunnel.connectionId, 'CONNECTION_FAILED')
        this.sendControl('error', {
          code: 'CONNECTION_FAILED',
          message: 'WebRTC responder already fell back to relay.',
          retryable: true,
          connectionId: tunnel.connectionId,
        })
        return
      }
      throw new ControlConnectionError('INVALID_MESSAGE', 'Client selected WebRTC before creating a data channel.')
    }

    // The initiator emits transport.selected only after its DataChannel is
    // open, then immediately starts Noise. Apply that ordered control frame
    // before the handshake so a slower responder-side RTC ready callback
    // cannot bind replies to Relay while requests arrive over WebRTC.
    tunnel.transport = payload.transport
    tunnel.transportMode = tunnel.rtc.selectedPathMode()
    if (payload.turnNode !== undefined) {
      this.logger.info('client selected a turn relay', {
        connectionId: shortId(tunnel.connectionId),
        peerDeviceId: shortId(tunnel.peer.deviceId),
        // Hostnames only: never echo arbitrary client-supplied text into logs.
        turnNode: TURN_NODE_TEXT.test(payload.turnNode) ? payload.turnNode : '<invalid>',
      })
    }
    await this.resumePendingHandshake(tunnel)
  }

  private hasNegotiatedWebRtcCapability(): boolean {
    return this.negotiatedCapabilities.includes('transport.lan')
      || this.negotiatedCapabilities.includes('transport.p2p')
      || this.negotiatedCapabilities.includes('transport.turn')
  }

  private canUseWebRtc(): boolean {
    return this.serverWebRtcEnabled && this.hasNegotiatedWebRtcCapability()
  }

  private tunnelAllowsWebRtc(tunnel: Pick<PendingTunnel, 'preferredTransports'>): boolean {
    return this.canUseWebRtc() && Array.isArray(tunnel.preferredTransports) && tunnel.preferredTransports.some(
      transport => transport !== 'relay' && this.negotiatedCapabilities.includes(`transport.${transport}`),
    )
  }

  private sendRtcSignal(tunnel: PendingTunnel, signal: RtcSignal): void {
    if (signal.type === 'answer') {
      this.sendControl('signal.answer', {
        connectionId: tunnel.connectionId,
        targetDeviceId: tunnel.peer.deviceId,
        sdp: signal.sdp,
      } satisfies SignalPayload)
    } else if (signal.type === 'ice') {
      this.sendControl('signal.ice', {
        connectionId: tunnel.connectionId,
        targetDeviceId: tunnel.peer.deviceId,
        candidate: signal.candidate,
      } satisfies SignalIcePayload)
    }
  }

  private handleRtcOpened(tunnel: PendingTunnel, selected: RtcSelectedTransport): void {
    if (this.tunnels.get(tunnel.connectionId) !== tunnel || tunnel.rtc === undefined) return
    const wireSelected = selected === 'lan'
      && !this.negotiatedCapabilities.includes('transport.lan')
      && this.negotiatedCapabilities.includes('transport.p2p')
      ? 'p2p'
      : selected
    const requiredCapability = wireSelected === 'lan'
      ? 'transport.lan'
      : wireSelected === 'turn' ? 'transport.turn' : 'transport.p2p'
    if (!this.negotiatedCapabilities.includes(requiredCapability)) {
      const error = new Error(`WebRTC selected unnegotiated transport: ${selected}`)
      if (!this.negotiatedCapabilities.includes('transport.relay')) {
        void this.dropTunnel(tunnel.connectionId, 'CONNECTION_FAILED')
        return
      }
      void this.handleRtcFailed(
        tunnel,
        tunnel.rtc,
        error,
      )
      return
    }
    tunnel.transport = wireSelected
    tunnel.transportMode = tunnel.rtc.selectedPathMode()
    this.sendTransportSelected(tunnel, wireSelected)
    const diagnostics = rtcDiagnostics(tunnel.rtc)
    this.logger.info('webrtc data channel ready', {
      connectionId: shortId(tunnel.connectionId),
      peerDeviceId: shortId(tunnel.peer.deviceId),
      transport: tunnel.transportMode ?? wireSelected,
    })
    if (diagnostics !== undefined) {
      this.logger.debug('webrtc data channel diagnostics', {
        connectionId: shortId(tunnel.connectionId),
        ...webrtcDiagnosticsLogFields(diagnostics),
      })
    }
    void this.resumePendingHandshake(tunnel).catch(error => {
      if (this.tunnels.get(tunnel.connectionId) !== tunnel) return
      this.logger.warn('pending secure handshake failed', {
        connectionId: shortId(tunnel.connectionId),
        reason: diagnosticReason(error),
      })
      void this.dropTunnel(tunnel.connectionId, 'SECURE_CHANNEL_FAILED')
    })
  }

  private handleRtcClosed(tunnel: PendingTunnel, rtc: RtcDataChannelTransport): void {
    if (this.tunnels.get(tunnel.connectionId) !== tunnel || tunnel.rtc !== rtc) return
    const failed = () => {
      void this.handleRtcFailed(tunnel, rtc, new RtcConnectError('RTC_CLOSED', 'WebRTC data channel closed.'))
    }
    // Direct SCTP shutdown can beat the gateway's close notification. Only
    // defer a bare close, never an explicit RTC error or grant revocation.
    if (tunnel.share && this.negotiatedCapabilities.includes(AGENT_SHARE_CLOSE_CAPABILITY)) {
      tunnel.shareCloseTimer ??= setTimeout(failed, 1_000)
    } else failed()
  }

  private async handleRtcFailed(
    tunnel: PendingTunnel,
    rtc: RtcDataChannelTransport,
    error: Error,
  ): Promise<void> {
    if (this.tunnels.get(tunnel.connectionId) !== tunnel || tunnel.rtc !== rtc) return
    const diagnostics = rtcDiagnostics(rtc)
    if (tunnel.transport === 'lan' || tunnel.transport === 'p2p' || tunnel.transport === 'turn') {
      this.logger.warn('webrtc data channel failed; disconnecting peer', {
        connectionId: shortId(tunnel.connectionId),
        reasonCode: rtcFailureCode(error),
        ...webrtcSummaryLogFields(diagnostics),
      })
      if (diagnostics !== undefined) {
        this.logger.debug('webrtc data channel failure diagnostics', {
          connectionId: shortId(tunnel.connectionId),
          ...webrtcDiagnosticsLogFields(diagnostics),
        })
      }
      await this.dropTunnel(tunnel.connectionId, 'CONNECTION_FAILED')
      return
    }
    tunnel.rtc = undefined
    tunnel.transport = 'relay'
    await rtc.close()
    this.logger.warn('webrtc negotiation failed; falling back to relay', {
      connectionId: shortId(tunnel.connectionId),
      reasonCode: rtcFailureCode(error),
      rtcOfferCountThisTunnel: tunnel.rtcOfferCount ?? 0,
      ...webrtcSummaryLogFields(diagnostics),
    })
    if (diagnostics !== undefined) {
      this.logger.debug('webrtc negotiation failure diagnostics', {
        connectionId: shortId(tunnel.connectionId),
        ...webrtcDiagnosticsLogFields(diagnostics),
      })
    }
    if (this.tunnels.get(tunnel.connectionId) !== tunnel || tunnel.channel !== undefined || tunnel.transport !== 'relay') return
    await this.finishRelayHandshake(tunnel)
  }

  private async finishRelayHandshake(tunnel: PendingTunnel): Promise<void> {
    try {
      if (!await this.attachRelayDataSocket(tunnel)) return
      await this.resumePendingHandshake(tunnel)
    } catch (handshakeError) {
      if (this.tunnels.get(tunnel.connectionId) !== tunnel) return
      this.logger.warn('pending secure handshake failed', {
        connectionId: shortId(tunnel.connectionId),
        reason: diagnosticReason(handshakeError),
      })
      await this.dropTunnel(tunnel.connectionId, 'SECURE_CHANNEL_FAILED')
    }
  }

  private async attachRelayDataSocket(tunnel: PendingTunnel): Promise<boolean> {
    if (this.tunnels.get(tunnel.connectionId) !== tunnel) return false
    if (tunnel.relayAssignment === undefined || tunnel.dataReady) return true
    try {
      await this.openDataSocket(tunnel)
    } catch (error) {
      if (this.tunnels.get(tunnel.connectionId) !== tunnel) return false
      this.logger.warn('relay data attach failed', {
        connectionId: shortId(tunnel.connectionId),
        peerDeviceId: shortId(tunnel.peer.deviceId),
        reason: diagnosticReason(error),
      })
      const sourceSocket = this.socket
      await this.dropTunnel(tunnel.connectionId, 'CONNECTION_FAILED')
      if (sourceSocket?.readyState === 1 && this.socket === sourceSocket && !this.tunnels.has(tunnel.connectionId)) {
        try {
          this.sendControl('error', {
            code: 'CONNECTION_FAILED',
            message: 'Relay data connection failed.',
            retryable: true,
            connectionId: tunnel.connectionId,
          })
        } catch { /* control socket already closed */ }
      }
      return false
    }
    return this.tunnels.get(tunnel.connectionId) === tunnel && tunnel.transport === 'relay'
  }

  private retireDataSocket(tunnel: PendingTunnel, socket: WebSocketLike | undefined): void {
    if (socket === undefined) return
    tunnel.channel?.releaseDrainingLeg(socket)
    if (tunnel.transport !== 'relay') tunnel.relayPacer?.close()
    if (tunnel.dataSocket === socket) {
      tunnel.dataSocket = undefined
      tunnel.dataReady = false
    }
    socket.onopen = null
    socket.onmessage = null
    if (socket.readyState === 3) {
      socket.onerror = null
      socket.onclose = null
      return
    }
    socket.onerror = () => undefined
    socket.onclose = () => {
      socket.onopen = null
      socket.onerror = null
      socket.onclose = null
    }
    try {
      socket.close(1000, 'transport upgraded')
    } catch {
      socket.onerror = null
      socket.onclose = null
    }
  }

  private sendTransportSelected(tunnel: PendingTunnel, transport: SelectedTransport): void {
    this.sendControl('transport.selected', {
      connectionId: tunnel.connectionId,
      targetDeviceId: tunnel.peer.deviceId,
      transport,
    } satisfies TransportSelectedPayload)
  }

  private async sendRelay(tunnel: PendingTunnel, ciphertext: Uint8Array): Promise<void> {
    if (this.tunnels.get(tunnel.connectionId) !== tunnel || tunnel.channel === undefined) {
      throw new Error('Relay tunnel closed')
    }
    const counter = Number(tunnel.noise.sendingCounter() - 1n)
    if (!Number.isSafeInteger(counter) || counter < 0) throw new ControlConnectionError('FRAME_TOO_LARGE', 'Noise transport counter overflowed.')
    const socket = tunnel.dataSocket ?? this.socket
    if (socket === undefined || socket.readyState !== 1) throw new Error('Relay transport closed')
    const relayPayload = {
      connectionId: tunnel.connectionId,
      targetDeviceId: tunnel.peer.deviceId,
      counter,
      ciphertext: toBase64Url(ciphertext),
    }
    const usingDataSocket = tunnel.dataSocket !== undefined
    const wireFrame = usingDataSocket
      ? encodeRelayDataFrame(createRelayDataFrame('relay', relayPayload), this.controlFrameLimits)
      : encodeControlFrame(createControlFrame('relay', relayPayload), this.controlFrameLimits)
    const wireBytes = Buffer.byteLength(wireFrame, 'utf8')
    const pacer = tunnel.relayPacer ??= new RelaySendPacer({ burstBytes: HOST_RELAY_WINDOW_BYTES })
    await pacer.consume(
      wireBytes,
      () => this.tunnels.get(tunnel.connectionId) === tunnel && tunnel.channel !== undefined && socket.readyState === 1,
    )
    // Reserve space for the encoded frame, including its base64 and envelope overhead.
    await waitForRelayCapacity(socket, { highWaterBytes: Math.max(0, HOST_RELAY_WINDOW_BYTES - wireBytes) })
    if (this.tunnels.get(tunnel.connectionId) !== tunnel || tunnel.channel === undefined) {
      throw new Error('Relay tunnel closed')
    }
    if (usingDataSocket) {
      if (tunnel.dataSocket !== socket || tunnel.dataSocket.readyState !== 1 || !tunnel.dataReady) {
        throw new Error('Relay data transport is not ready')
      }
      socket.send(wireFrame)
      return
    }
    if (this.socket !== socket || tunnel.dataSocket !== undefined || socket.readyState !== 1) {
      throw new Error('Relay transport replaced')
    }
    socket.send(wireFrame)
  }

  private async openDataSocket(tunnel: PendingTunnel): Promise<void> {
    if (this.tunnels.get(tunnel.connectionId) !== tunnel) throw new Error('Relay tunnel closed')
    if (tunnel.dataReady && tunnel.dataSocket !== undefined) return
    if (tunnel.dataSocketOpening !== undefined) return tunnel.dataSocketOpening
    const assignment = tunnel.relayAssignment
    if (assignment === undefined) return
    if (typeof assignment.relayEndpoint !== 'string' || typeof assignment.relayTicket !== 'string') return
    const socket = this.createWebSocket(assignment.relayEndpoint)
    socket.binaryType = 'arraybuffer'
    tunnel.dataSocket = socket
    const opening = new Promise<void>((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => finish(new Error('Relay data attach timed out')), 15_000)
      const finish = (error?: Error): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (tunnel.abortDataSocketOpen === abort) tunnel.abortDataSocketOpen = undefined
        if (tunnel.dataSocketOpening === opening) tunnel.dataSocketOpening = undefined
        if (error === undefined) {
          resolve()
        } else {
          if (!tunnel.dataReady) this.retireDataSocket(tunnel, socket)
          reject(error)
        }
      }
      const abort = (): void => finish(new Error('Relay tunnel closed'))
      tunnel.abortDataSocketOpen = abort
      socket.onopen = () => {
        if (tunnel.dataSocket !== socket) return
        try {
          socket.send(encodeRelayDataFrame(createRelayDataFrame('relay.attach', {
            connectionId: tunnel.connectionId,
            deviceId: this.identity.deviceId,
            peerDeviceId: tunnel.peer.deviceId,
            ticket: assignment.relayTicket,
          }), this.controlFrameLimits))
        } catch (error) {
          finish(asError(error))
        }
      }
      socket.onmessage = event => {
        if (tunnel.dataSocket !== socket) return
        try {
          if (typeof event.data !== 'string') throw new ControlConnectionError('INVALID_MESSAGE', 'Relay data frames must be text JSON.')
          const frame = decodeRelayDataFrame(event.data, this.controlFrameLimits)
          if (frame.type === 'relay.ready') {
            if (this.tunnels.get(tunnel.connectionId) !== tunnel || tunnel.transport !== 'relay') {
              finish(new Error('Relay tunnel closed'))
              return
            }
            if (frame.payload.connectionId !== tunnel.connectionId
              || (assignment.relayEpoch !== undefined && frame.payload.epoch !== assignment.relayEpoch)) {
              throw new ControlConnectionError('INVALID_MESSAGE', 'Relay data attach does not match the assigned connection.')
            }
            tunnel.dataReady = true
            finish()
            return
          }
          void this.handleDataSocketFrame(tunnel, socket, frame.type, frame.payload).catch(error => {
            finish(asError(error))
            if (tunnel.dataSocket === socket && tunnel.transport === 'relay') {
              void this.dropTunnel(tunnel.connectionId, 'CONNECTION_FAILED')
            }
          })
        } catch (error) {
          finish(asError(error))
          if (tunnel.dataSocket === socket && tunnel.transport === 'relay') {
            void this.dropTunnel(tunnel.connectionId, 'CONNECTION_FAILED')
          }
        }
      }
      socket.onerror = () => {
        if (tunnel.dataSocket !== socket) return
        finish(new Error('Relay data socket failed'))
      }
      socket.onclose = () => {
        if (tunnel.dataSocket !== socket) return
        if (!tunnel.dataReady) finish(new Error('Relay data socket closed before attach'))
        else if (tunnel.transport === 'relay') void this.dropTunnel(tunnel.connectionId, 'CONNECTION_FAILED')
        else this.retireDataSocket(tunnel, socket)
      }
    })
    tunnel.dataSocketOpening = opening
    await opening
  }

  private async handleDataSocketFrame(
    tunnel: PendingTunnel,
    socket: WebSocketLike,
    type: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (this.tunnels.get(tunnel.connectionId) !== tunnel || tunnel.dataSocket !== socket) return
    if (type === 'relay.detach') {
      if (tunnel.transport === 'relay') await this.dropTunnel(tunnel.connectionId, 'CONNECTION_FAILED')
      else this.retireDataSocket(tunnel, socket)
      return
    }
    if (type === 'ping') {
      if (tunnel.dataSocket === socket && socket.readyState === 1) {
        socket.send(encodeRelayDataFrame(createRelayDataFrame('pong', payload), this.controlFrameLimits))
      }
      return
    }
    if (type !== 'relay') throw new ControlConnectionError('INVALID_MESSAGE', `Unexpected Relay data frame: ${type}`)
    await this.handleRelay(requireRelay(payload))
  }

  private sendControl(type: Parameters<typeof createControlFrame>[0], payload: unknown): void {
    const socket = this.socket
    if (socket === undefined || socket.readyState !== 1) throw new ControlConnectionError('CONNECTION_FAILED', 'Server control socket is not open.')
    socket.send(encodeControlFrame(createControlFrame(type, payload), this.controlFrameLimits))
  }

  private notifyTunnelClosed(tunnel: PendingTunnel): void {
    if (!tunnel.lease || this.socket?.readyState !== 1) return
    try { this.sendControl('connection.lease.close', { connectionId: tunnel.connectionId }) } catch { /* local cleanup proceeds */ }
  }

  private async closeTunnelTransport(tunnel: PendingTunnel): Promise<void> {
    if (tunnel.privateRelay && !tunnel.channel && (tunnel.transport === 'relay' || tunnel.transport === 'negotiating')) {
      const now = Date.now()
      for (const [deviceId, until] of this.relayRetryAfter) if (until <= now) this.relayRetryAfter.delete(deviceId)
      this.relayRetryAfter.set(tunnel.peer.deviceId, now + 60_000)
    }
    tunnel.iceRequest?.controller.abort()
    clearTimeout(tunnel.shareCloseTimer)
    tunnel.share?.stop()
    tunnel.lease?.stop()
    tunnel.abortDataSocketOpen?.()
    tunnel.relayPacer?.close()
    const dataSocket = tunnel.dataSocket
    tunnel.dataSocket = undefined
    tunnel.dataReady = false
    try {
      dataSocket?.close()
    } catch (error) {
      this.logger.warn('remote connection Relay cleanup failed', {
        connectionId: shortId(tunnel.connectionId),
        reason: diagnosticReason(error),
      })
    }
    // A failed close on one leg must not skip any other transports, the
    // authenticated channel, or the rest of the controller's cleanup.
    const transports = new Set(tunnel.drainingRtcs)
    tunnel.drainingRtcs?.clear()
    if (tunnel.rtc !== undefined) transports.add(tunnel.rtc)
    await Promise.all([...transports].map(async rtc => {
      try {
        await rtc.close()
      } catch (error) {
        this.logger.warn('remote connection RTC cleanup failed', {
          connectionId: shortId(tunnel.connectionId),
          reason: diagnosticReason(error),
        })
      }
    }))
  }

  private async dropTunnels(): Promise<void> {
    const tunnels = [...this.tunnels.values()]
    this.tunnels.clear()
    await Promise.all(tunnels.map(async tunnel => {
      const closing = this.closeTunnelTransport(tunnel)
      if (tunnel.channel !== undefined) await tunnel.channel.close()
      else tunnel.noise.destroy()
      await closing
    }))
    await this.connections.close()
  }

  private async dropTunnel(
    connectionId: string,
    code?: string,
    detail?: ConnectionCloseDetail,
  ): Promise<void> {
    const tunnel = this.tunnels.get(connectionId)
    if (tunnel === undefined) return
    this.notifyTunnelClosed(tunnel)
    this.tunnels.delete(connectionId)
    // closeConnection removes the old channel synchronously by ID. Start
    // it before awaiting RTC shutdown so it can never evict a later reuse.
    const closing = this.closeTunnelTransport(tunnel)
    if (tunnel.channel !== undefined) {
      try {
        const closed = detail === undefined
          ? await this.connections.closeConnection(connectionId, code)
          : await this.connections.closeConnection(connectionId, code, detail)
        if (!closed) await tunnel.channel.close(code)
      } catch (error) {
        await tunnel.channel.close(code).catch(() => undefined)
        this.logger.warn('remote connection channel cleanup failed', {
          connectionId: shortId(connectionId),
          reason: diagnosticReason(error),
        })
      }
    } else {
      tunnel.noise.destroy()
    }
    await closing
  }

  private async readStoredAuthorizationRevision(): Promise<StoredAuthorizationRevision> {
    if (typeof this.api.storedAuthorizationRevision !== 'function') return { captured: false }
    try {
      return { captured: true, revision: await this.api.storedAuthorizationRevision() }
    } catch {
      return { captured: false }
    }
  }

  /** Wait for a new authorization without replaying a rejected credential. */
  private async waitForCredentialRenewal(captured: StoredAuthorizationRevision | undefined): Promise<boolean> {
    if (typeof this.api.hasUsableStoredAuthorization !== 'function') return false
    const revisionProbe = typeof this.api.storedAuthorizationRevision === 'function'
      ? this.api.storedAuthorizationRevision.bind(this.api)
      : undefined
    let initialRevision = captured?.captured === true ? captured.revision : undefined
    if (captured?.captured !== true && revisionProbe !== undefined) {
      try {
        initialRevision = await revisionProbe()
      } catch {
        initialRevision = undefined
      }
    }
    this.awaitingCredentialRenewal = true
    try {
      return await new Promise<boolean>(resolve => {
        let settled = false
        let timer: ReturnType<typeof setTimeout> | undefined
        const finish = (renewed: boolean): void => {
          if (settled) return
          settled = true
          if (timer !== undefined) {
            clearTimeout(timer)
            timer = undefined
          }
          if (this.retryWake === wake) this.retryWake = undefined
          resolve(renewed)
        }
        const check = async (): Promise<void> => {
          if (settled) return
          if (this.stopped || this.reconnectRequested) {
            finish(false)
            return
          }
          let usable = false
          try {
            usable = await this.api.hasUsableStoredAuthorization()
          } catch {
            usable = false
          }
          if (usable && revisionProbe !== undefined) {
            try {
              const currentRevision = await revisionProbe()
              usable = initialRevision === undefined
                ? currentRevision !== undefined
                : currentRevision !== initialRevision
            } catch {
              usable = false
            }
          }
          if (settled) return
          if (usable) {
            this.api.resetCachedCredentials?.()
            this.terminalError = undefined
            finish(true)
            return
          }
          if (this.stopped || this.reconnectRequested) {
            finish(false)
            return
          }
          timer = setTimeout(() => {
            timer = undefined
            void check()
          }, this.credentialRenewalPollMs)
          timer.unref?.()
        }
        const wake = (): void => {
          if (timer !== undefined) {
            clearTimeout(timer)
            timer = undefined
          }
          if (this.stopped || this.reconnectRequested) finish(false)
          else void check()
        }
        this.retryWake = wake
        void check()
      })
    } finally {
      this.awaitingCredentialRenewal = false
    }
  }

  private async waitForStartupDelay(delayMs: number): Promise<void> {
    this.awaitingStartupDelay = true
    this.logger.debug('server control startup connect delayed', { delayMs })
    try {
      await new Promise<void>(resolve => {
        let settled = false
        const finish = (): void => {
          if (settled) return
          settled = true
          if (this.retryWake === wake) this.retryWake = undefined
          resolve()
        }
        const timer = setTimeout(finish, delayMs)
        timer.unref?.()
        const wake = (): void => {
          clearTimeout(timer)
          finish()
        }
        this.retryWake = wake
      })
    } finally {
      this.awaitingStartupDelay = false
    }
  }

  private waitBeforeRetry(): Promise<void> {
    const delay = reconnectDelay(this.config.reconnect, this.retryAttempt)
    this.retryAttempt = Math.min(this.retryAttempt + 1, 30)
    this.logger.debug('server control reconnect scheduled', { delayMs: delay })
    return new Promise(resolve => {
      const timer = setTimeout(() => { this.retryWake = undefined; resolve() }, delay)
      this.retryWake = () => { clearTimeout(timer); resolve() }
    })
  }
}

const CREDENTIAL_RENEWAL_POLL_MS = 5_000

const TERMINAL_AUTH_ERRORS = new Set([
  'CONNECTION_REPLACED',
  'ACCOUNT_AUTH_REQUIRED',
  'AUTH_INVALID',
  'DEVICE_OWNERSHIP_REQUIRED',
  'DEVICE_REVOKED',
  'TOKEN_EXPIRED',
])

interface DrainingLeg {
  readonly attemptId: string
  endCounter?: number
  readonly requirePeerClose: boolean
  readonly timer: ReturnType<typeof setTimeout>
  readonly dispose: () => void
}

const HOST_RELAY_WINDOW_BYTES = 256 * 1024
const LARGE_RPC_RESPONSE_PRIORITY_THRESHOLD_BYTES = 32 * 1024

export class ServerNoiseChannel implements AuthenticatedPeerChannel {
  get memberRelayUpload(): boolean { return (this.tunnel.memberUploadExpiresAt ?? 0) > Date.now() }
  get maxUploadBytes(): number | undefined { return this.tunnel.maxUploadBytes }
  private readonly sends = new SerialSend(() => 2 * this.outgoing.maxMessageBytes)
  readonly security
  readonly peerDeviceId: string
  readonly peerIdentityKey: string
  mode: 'LAN' | 'P2P' | 'TURN' | 'Relay'
  readonly createTransportUpgradeHost?: AuthenticatedPeerChannel['createTransportUpgradeHost']
  private transmitSequenced?: (counter: number, ciphertext: Uint8Array) => Promise<void>

  private readonly reorderBuffer: SequencedCiphertextReorderBuffer
  private readonly drainingLegs = new Map<object, DrainingLeg>()
  private readonly handlers = new Set<(message: RemoteMessage) => void>()
  private readonly incoming = new SecureMessageCodec()
  private readonly outgoing = new SecureMessageCodec()
  private closed = false

  constructor(
    private readonly tunnel: PendingTunnel,
    private readonly transmit: (ciphertext: Uint8Array) => Promise<void>,
    private readonly onClose: () => Promise<void>,
    mode: 'LAN' | 'P2P' | 'TURN' | 'Relay',
    createTransportUpgradeHost?: AuthenticatedPeerChannel['createTransportUpgradeHost'],
    reorderOptions?: { maxFrames?: number; maxBytes?: number; gapTimeoutMs?: number },
  ) {
    this.mode = mode
    this.createTransportUpgradeHost = createTransportUpgradeHost
    this.reorderBuffer = new SequencedCiphertextReorderBuffer({
      ...reorderOptions,
      onGapTimeout: () => { void this.close('SECURE_CHANNEL_FAILED') },
    })
    this.security = {
      protocol: 'Noise_IK_25519_ChaChaPoly_SHA256' as const,
      connectionId: tunnel.connectionId,
      membershipId: tunnel.membershipId,
    }
    this.peerDeviceId = tunnel.peer.deviceId
    this.peerIdentityKey = tunnel.peer.publicKey
  }

  async sameLinkIpv6Endpoints(pair?: SameLinkIpv6Pair): Promise<string[]> {
    const rtc = this.tunnel.rtc
    if (rtc === undefined || this.mode === 'TURN' || this.mode === 'Relay') return []
    if (pair !== undefined) {
      const path = await rtc.connectionDetails()
      const hostEndpoint = `${pair.hostAddress}:${pair.hostPort}`
      // Native libwebrtc can mask peer-reflexive addresses but preserves the
      // selected pair and port. If it reports an address, require a match.
      if (path.dataChannelState !== 'open' || path.explicitlySelected !== true
        || path.transport !== 'p2p' || path.localCandidateType !== 'host'
        || path.localAddress?.toLowerCase() !== hostEndpoint.toLowerCase()
        || (path.remoteCandidateType !== 'prflx' && path.remoteCandidateType !== 'host')
        || (path.remoteAddress === undefined ? path.remoteCandidateType !== 'prflx'
          : path.remoteAddress.toLowerCase() !== `${pair.peerAddress.toLowerCase()}:${pair.peerPort}`)
        || path.remotePort !== pair.peerPort || !await isIpv6OnLink(pair.hostAddress, pair.peerAddress)) return []
      return this.closed || rtc !== this.tunnel.rtc ? [] : [hostEndpoint]
    }
    const endpoints = await rtc.nominatedGlobalIpv6Endpoints().catch(() => undefined)
    if (endpoints === undefined || endpoints.size > 8) return []
    const verified = await Promise.all([...endpoints].map(async ([address, { local, remotes }]) => {
      if (remotes.has(undefined) || remotes.size > 2) return undefined
      for (const remote of remotes) {
        if (remote === undefined || !await isIpv6OnLink(local, remote)) return undefined
      }
      return address
    }))
    return this.closed || rtc !== this.tunnel.rtc ? [] : verified.filter(address => address !== undefined)
  }

  async lanWebAddress(pair?: SameLinkIpv6Pair) {
    if (pair !== undefined) {
      const verified = await this.sameLinkIpv6Endpoints(pair)
      return verified.length === 1 ? pair.hostAddress : undefined
    }
    const rtc = this.tunnel.rtc
    const mode = this.mode
    if (this.closed || !rtc || (mode !== 'LAN' && mode !== 'P2P')) return undefined
    const path = await rtc.connectionDetails()
    if (this.closed || rtc !== this.tunnel.rtc || this.mode !== mode || path.dataChannelState !== 'open') return undefined
    // ICE can switch from an early IPv6 pair to IPv4 after Noise has connected.
    // Use fresh local stats before granting access to the LAN listener.
    if (path.transport === 'p2p') this.mode = 'P2P'
    if (path.transport === 'lan') {
      this.mode = 'LAN'
      // A selected loopback interface reaches this machine in either IP family.
      // The browser handoff consistently uses the IPv4 loopback listener.
      if (path.localAddressScope === 'loopback') return '127.0.0.1'
      // RTC diagnostics include the selected candidate port when available.
      return /^(\d+\.\d+\.\d+\.\d+)(?::\d+)?$/.exec(path.localAddress ?? '')?.[1]
    }
    return undefined
  }

  get outboundCounter(): number { return Number(this.tunnel.noise.sendingCounter()) }

  async upgradeTransport<T extends object = RtcDataChannelTransport>(
    nextMode: 'LAN' | 'P2P' | 'TURN',
    nextTransmit: (counter: number, ciphertext: Uint8Array) => Promise<void>,
    previousLeg?: T,
    attemptId = '',
    disposePreviousLeg?: (leg: T) => void,
    requirePeerCloseBeforeDispose = false,
  ): Promise<number> {
    // Do NOT close the previous leg during activate: the Client is still using
    // it as activeOutbound until the activate response arrives and
    // switchOutboundLeg completes. Retain it in drainingLegs until
    // confirmPreviousLegDrain supplies the true final outbound watermark.
    this.mode = nextMode
    this.transmitSequenced = nextTransmit
    const endCounter = Number(this.tunnel.noise.sendingCounter())
    if (previousLeg !== undefined && disposePreviousLeg !== undefined) {
      const existing = this.drainingLegs.get(previousLeg)
      if (existing !== undefined) clearTimeout(existing.timer)
      const timer = setTimeout(() => {
        const leg = this.drainingLegs.get(previousLeg)
        if (leg !== undefined) {
          this.drainingLegs.delete(previousLeg)
          leg.dispose()
        }
      }, DEFAULT_PREVIOUS_LEG_DRAIN_MS)
      timer.unref?.()
      this.drainingLegs.set(previousLeg, {
        attemptId,
        endCounter: undefined,
        requirePeerClose: requirePeerCloseBeforeDispose,
        timer,
        dispose: () => disposePreviousLeg(previousLeg),
      })
    }
    return endCounter
  }

  releaseDrainingLeg(legKey: object): void {
    const leg = this.drainingLegs.get(legKey)
    if (leg !== undefined) {
      clearTimeout(leg.timer)
      this.drainingLegs.delete(legKey)
    }
  }

  confirmPreviousLegDrain(attemptId: string, clientPreviousLegEndCounter: number): boolean {
    if (this.closed) return false
    const received = Number(this.tunnel.noise.receivingCounter())
    for (const [legKey, leg] of this.drainingLegs) {
      if (leg.attemptId !== attemptId) continue
      leg.endCounter = clientPreviousLegEndCounter
      if (!leg.requirePeerClose && received >= clientPreviousLegEndCounter) {
        clearTimeout(leg.timer)
        this.drainingLegs.delete(legKey)
        leg.dispose()
      }
    }
    return received >= clientPreviousLegEndCounter
  }

  get maxSecureMessageBytes(): number { return this.outgoing.maxMessageBytes }

  enableLargeSecureMessages(): void {
    this.incoming.enableLargeMessages()
    this.outgoing.enableLargeMessages()
  }

  async send(message: RemoteMessage): Promise<void> {
    if (this.closed) throw new Error('secure channel is closed')
    await this.sendEncoded(message, encodeMessage(message))
  }

  async sendEncoded(message: RemoteMessage, encoded: Uint8Array): Promise<void> {
    if (this.closed) throw new Error('secure channel is closed')
    // Schedule only whole messages before encryption. Never interleave Noise fragments.
    const prioritizeInteractive = this.mode === 'Relay' || this.mode === 'P2P'
    const priority = prioritizeInteractive && (message.type !== 'rpc.response' || encoded.byteLength <= LARGE_RPC_RESPONSE_PRIORITY_THRESHOLD_BYTES)
      ? 'high'
      : 'normal'
    await this.sends.run(encoded.byteLength, async () => {
      try {
        if (this.closed) throw new Error('secure channel is closed')
        if (this.tunnel.lease && !this.tunnel.lease.valid()) throw new Error('Control lease expired')
        for (const plaintext of this.outgoing.encode(encoded)) {
          if (this.tunnel.share && !this.tunnel.share.valid()) throw new Error('Share lease expired')
          if (this.closed) throw new Error('Secure channel closed')
          const ciphertext = this.tunnel.noise.encrypt(plaintext)
          const frameCounter = Number(this.tunnel.noise.sendingCounter() - 1n)
          if (this.transmitSequenced !== undefined) {
            await this.transmitSequenced(frameCounter, ciphertext)
          } else {
            await this.transmit(ciphertext)
          }
        }
      } catch (error) {
        await this.close().catch(() => undefined)
        throw error
      }
    }, priority)
  }

  onMessage(handler: (message: RemoteMessage) => void): () => void {
    if (this.closed) throw new Error('Secure channel closed before registration')
    this.handlers.add(handler)
    return () => this.handlers.delete(handler)
  }

  private deliverDecrypted(ciphertext: Uint8Array): void {
    const plaintext = this.incoming.decode(this.tunnel.noise.decrypt(ciphertext))
    const currentReceiving = Number(this.tunnel.noise.receivingCounter())
    this.reorderBuffer.onExpectedAdvanced(currentReceiving)
    for (const [legKey, leg] of this.drainingLegs) {
      if (!leg.requirePeerClose && leg.endCounter !== undefined && currentReceiving >= leg.endCounter) {
        clearTimeout(leg.timer)
        this.drainingLegs.delete(legKey)
        leg.dispose()
      }
    }
    if (plaintext === undefined) return
    const message = decodeMessage(plaintext)
    for (const handler of this.handlers) handler(message)
  }

  receive(counter: number | undefined, ciphertext: Uint8Array, _source?: RtcDataChannelTransport): void {
    if (this.tunnel.share && !this.tunnel.share.valid()) return
    if (this.tunnel.lease && !this.tunnel.lease.valid()) return
    if (this.closed) return
    if (counter !== undefined) {
      const expected = Number(this.tunnel.noise.receivingCounter())
      if (!Number.isSafeInteger(counter) || counter < expected) {
        throw new ControlConnectionError('INVALID_MESSAGE', 'Relay counter is duplicated or out of order.')
      }
      if (counter > expected) {
        try {
          this.reorderBuffer.push(counter, expected, ciphertext)
        } catch (error) {
          throw new ControlConnectionError('INVALID_MESSAGE', error instanceof Error ? error.message : 'Reorder buffer overflow.')
        }
        return
      }
    }
    this.deliverDecrypted(ciphertext)
    while (!this.closed) {
      const nextExpected = Number(this.tunnel.noise.receivingCounter())
      const buffered = this.reorderBuffer.takeNext(nextExpected)
      if (buffered === undefined) break
      this.deliverDecrypted(buffered)
    }
  }

  async close(_code?: string): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.reorderBuffer.clear()
    for (const [, leg] of this.drainingLegs) {
      clearTimeout(leg.timer)
      leg.dispose()
    }
    this.drainingLegs.clear()
    this.handlers.clear()
    this.incoming.reset()
    this.outgoing.reset()
    this.tunnel.noise.destroy()
    await this.onClose()
  }
}

type ControlConnectionPhase = 'ws_upgrade' | 'ws_hello' | 'credential_refresh'

interface ControlConnectionErrorMeta {
  phase?: ControlConnectionPhase
  closeCode?: number
  reason?: string
}

class ControlConnectionError extends Error {
  readonly phase?: ControlConnectionPhase
  readonly closeCode?: number
  readonly reason?: string
  constructor(readonly code: string, message: string, meta: ControlConnectionErrorMeta = {}) {
    super(message)
    this.phase = meta.phase
    this.closeCode = meta.closeCode
    this.reason = meta.reason
  }
}

// Authentication, recovery-ticket rejection, throttling and protocol errors do
// not invalidate a working route. Explicit rediscovery is handled separately.
function isGatewayHandshakeFailure(error: Error | undefined): boolean {
  if (!(error instanceof ControlConnectionError) || error.code !== 'CONNECTION_FAILED') return false
  if (error.phase === 'ws_upgrade' && error.reason?.startsWith('http_')) {
    return error.reason !== 'http_429' && error.reason !== 'http_401' && error.reason !== 'http_403'
  }
  return (error.phase === 'ws_upgrade' || error.phase === 'ws_hello')
    && error.closeCode !== 4008 && error.closeCode !== 4012
}

const KNOWN_CONTROL_CLOSE_REASONS: Readonly<Record<string, string>> = {
  'server shutdown': 'server_shutdown',
  'heartbeat timeout': 'heartbeat_timeout',
  'rediscover gateway': 'rediscover_gateway',
  'upgrade timeout': 'upgrade_timeout',
  'hello timeout': 'hello_timeout',
  'hello rejected': 'hello_rejected',
  'invalid control frame': 'invalid_control_frame',
  'manual reconnect': 'manual_reconnect',
  'recovery authorization rejected': 'recovery_authorization_rejected',
  'device revoked': 'device_revoked',
  CONNECTION_FAILED: 'connection_failed',
  CONNECTION_REPLACED: 'connection_replaced',
  DEVICE_REVOKED: 'device_revoked',
  UNSUPPORTED_VERSION: 'unsupported_version',
  AUTH_INVALID: 'auth_invalid',
  TOKEN_EXPIRED: 'token_expired',
  RATE_LIMITED: 'rate_limited',
  MEMBERSHIP_REQUIRED: 'membership_required',
}

const SAFE_SOCKET_ERROR_CODE_RE = /^(?:E[A-Z0-9_]{2,31}|ERR_TLS_[A-Z0-9_]{2,40}|CERT_[A-Z0-9_]{2,40}|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT(?:_LOCALLY)?)$/
const UNEXPECTED_SERVER_RESPONSE_RE = /\bUnexpected server response:\s*([1-5]\d{2})\b/

function safeCloseCode(code: number): number | undefined {
  return Number.isSafeInteger(code) && code >= 0 && code <= 65_535 ? code : undefined
}

function safeControlLogCode(code: string, wsCloseCode?: number): string {
  return allowlistedControlLogCode(code, wsCloseCode === undefined ? 'CONNECTION_FAILED' : closeCode(wsCloseCode))
}

/**
 * Digest a Server-supplied control session ID so logs can correlate online and
 * closed events without ever echoing raw characters (including short values or
 * path-like strings).
 */
function sessionIdDigest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12)
}

/**
 * Map a WebSocket error event to a small allowlisted diagnostic token without
 * leaking hostnames, URLs, tokens or raw TLS/network error messages.
 */
function classifySocketErrorReason(event: unknown): string {
  const err = typeof event === 'object' && event !== null && 'error' in event
    ? (event as { error?: unknown }).error
    : event
  if (typeof err === 'object' && err !== null) {
    const code = 'code' in err ? (err as { code?: unknown }).code : undefined
    if (typeof code === 'string' && SAFE_SOCKET_ERROR_CODE_RE.test(code)) return code
    const message = 'message' in err ? (err as { message?: unknown }).message : undefined
    if (typeof message === 'string') {
      const status = UNEXPECTED_SERVER_RESPONSE_RE.exec(message)?.[1]
      if (status !== undefined) return `http_${status}`
    }
  }
  return 'socket_error'
}

/**
 * Classify a WebSocket close into a fixed allowlist of safe reason tokens.
 * Never echo untrusted wire close text verbatim into logs.
 */
function classifyControlCloseReason(
  code: number,
  rawReason: string | undefined,
  socketError?: string,
  socketErrorReason?: string,
): string {
  if (socketError !== undefined && Object.hasOwn(KNOWN_CONTROL_CLOSE_REASONS, socketError)) {
    return KNOWN_CONTROL_CLOSE_REASONS[socketError]!
  }
  const trimmed = typeof rawReason === 'string' ? rawReason.trim() : ''
  if (trimmed.length > 0 && Object.hasOwn(KNOWN_CONTROL_CLOSE_REASONS, trimmed)) {
    return KNOWN_CONTROL_CLOSE_REASONS[trimmed]!
  }
  if (code === 1006 && socketErrorReason !== undefined && socketErrorReason !== 'socket_error') {
    return socketErrorReason
  }
  if (code === 1000) return 'normal_closure'
  if (code === 1001) return 'going_away'
  if (code === 1006) return 'abnormal_closure'
  if (code === 1011) return 'server_error'
  if (code === 1012) return 'service_restart'
  if (code === 1013) return 'try_again_later'
  if (code === 4007) return 'rate_limited'
  if (code === 4008) return 'invalid_control_frame'
  if (code === 4012) return 'recovery_authorization_rejected'
  return 'closed'
}

function websocketUrl(baseUrl: string): string {
  const url = new URL(baseUrl)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.pathname = `${url.pathname.replace(/\/$/, '')}/ws/v1/connect`
  return url.toString()
}

function decodeControl(data: unknown, limits: ControlFrameByteLimits): ReturnType<typeof decodeControlFrame> {
  if (typeof data !== 'string') throw new ControlConnectionError('INVALID_MESSAGE', 'Server control frames must be text JSON.')
  try { return decodeControlFrame(data, limits) } catch { throw new ControlConnectionError('INVALID_MESSAGE', 'Server sent an invalid control frame.') }
}

function requireHelloAck(value: unknown): HelloAckPayload {
  const payload = requireObject(value)
  if (payload.protocol !== PROTOCOL_VERSION || typeof payload.serverVersion !== 'string'
    || typeof payload.connectionSessionId !== 'string' || !Number.isSafeInteger(payload.heartbeatIntervalMs) || (payload.heartbeatIntervalMs as number) <= 0
    || !Number.isSafeInteger(payload.maxControlFrameBytes) || !Number.isSafeInteger(payload.maxRelayFrameBytes)) {
    throw new ControlConnectionError('INVALID_MESSAGE', 'hello.ack payload is invalid.')
  }
  return payload as unknown as HelloAckPayload
}

function requireConnectIncoming(value: unknown): ConnectIncomingPayload {
  const payload = requireObject(value)
  if (typeof payload.connectionId !== 'string' || typeof payload.clientDeviceId !== 'string'
    || typeof payload.clientIdentityKey !== 'string' || (payload.authorization !== 'account' && payload.authorization !== 'agent-share')
    || !Array.isArray(payload.preferredTransports)
    || (payload.maxUploadBytes !== undefined
      && (typeof payload.maxUploadBytes !== 'number'
        || !Number.isSafeInteger(payload.maxUploadBytes)
        || payload.maxUploadBytes <= 0
        || payload.maxUploadBytes > MAX_WORKSPACE_UPLOAD_BYTES))) {
    throw new ControlConnectionError('INVALID_MESSAGE', 'connect.incoming payload is invalid.')
  }
  return payload as unknown as ConnectIncomingPayload
}

function requireHandshake(value: unknown): SecureHandshakePayload {
  const payload = requireObject(value)
  if (typeof payload.connectionId !== 'string' || typeof payload.targetDeviceId !== 'string'
    || !Number.isSafeInteger(payload.step) || typeof payload.data !== 'string') {
    throw new ControlConnectionError('INVALID_MESSAGE', 'secure.handshake payload is invalid.')
  }
  return payload as unknown as SecureHandshakePayload
}

function requireRelay(value: unknown): RelayPayload {
  const payload = requireObject(value)
  if (typeof payload.connectionId !== 'string' || typeof payload.targetDeviceId !== 'string'
    || !Number.isSafeInteger(payload.counter) || typeof payload.ciphertext !== 'string') {
    throw new ControlConnectionError('INVALID_MESSAGE', 'relay payload is invalid.')
  }
  return payload as unknown as RelayPayload
}

function requireSignal(value: unknown): SignalPayload {
  const payload = requireObject(value)
  if (typeof payload.connectionId !== 'string' || typeof payload.targetDeviceId !== 'string'
    || typeof payload.sdp !== 'string' || payload.sdp.length === 0) {
    throw new ControlConnectionError('INVALID_MESSAGE', 'signal offer/answer payload is invalid.')
  }
  return payload as unknown as SignalPayload
}

function requireSignalIce(value: unknown): SignalIcePayload {
  const payload = requireObject(value)
  if (typeof payload.connectionId !== 'string' || typeof payload.targetDeviceId !== 'string'
    || typeof payload.candidate !== 'object' || payload.candidate === null || Array.isArray(payload.candidate)) {
    throw new ControlConnectionError('INVALID_MESSAGE', 'signal.ice payload is invalid.')
  }
  return payload as unknown as SignalIcePayload
}

function requireTransportSelected(value: unknown): TransportSelectedPayload {
  const payload = requireObject(value)
  if (typeof payload.connectionId !== 'string' || typeof payload.targetDeviceId !== 'string'
    || (payload.transport !== 'lan' && payload.transport !== 'p2p'
      && payload.transport !== 'turn' && payload.transport !== 'relay')) {
    throw new ControlConnectionError('INVALID_MESSAGE', 'transport.selected payload is invalid.')
  }
  return payload as unknown as TransportSelectedPayload
}

function requireControlError(value: unknown): ControlErrorPayload {
  const payload = requireObject(value)
  if (typeof payload.code !== 'string' || typeof payload.message !== 'string'
    || (payload.connectionId !== undefined && (typeof payload.connectionId !== 'string' || payload.connectionId === ''))) {
    throw new ControlConnectionError('INVALID_MESSAGE', 'error payload is invalid.')
  }
  return payload as unknown as ControlErrorPayload
}

function requireObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ControlConnectionError('INVALID_MESSAGE', 'Control payload must be an object.')
  }
  return value as Record<string, unknown>
}

function objectValue(value: unknown, key: string): unknown { return requireObject(value)[key] }
function shortId(value: string): string { return value.length <= 12 ? value : `${value.slice(0, 8)}…${value.slice(-4)}` }

/** Client-reported TURN relay hostnames (IPv4/IPv6[:port]) may enter logs. */
const TURN_NODE_TEXT = /^[A-Za-z0-9.[\]:-]+$/
function asError(error: unknown): Error { return error instanceof Error ? error : new Error('Unknown Server connection error.') }
function diagnosticReason(error: unknown): string {
  const message = asError(error).message.replace(/[\r\n]+/g, ' ').slice(0, 160)
  return message || 'Unknown Server connection error.'
}
function rtcFailureCode(error: Error): string {
  const code = (error as Error & { code?: unknown }).code
  return typeof code === 'string' && /^RTC_(?:FAILED|CLOSED|ABORTED|INVALID_STATE|CONNECT_TIMEOUT|SEND_TIMEOUT)$/.test(code)
    ? code : 'RTC_FAILED'
}
function safeRtcState(state: string): string {
  return /^(?:new|connecting|connected|disconnected|failed|closed|checking|completed|gathering|complete)$/.test(state)
    ? state : 'unknown'
}
function candidateTypeCounts(types: RtcConnectionDiagnostics['localCandidates']['byType']): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const type of ['host', 'srflx', 'prflx', 'relay'] as const) {
    const count = types[type]
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) counts[type] = count
  }
  return counts
}
function webrtcSummaryLogFields(diagnostics: RtcConnectionDiagnostics | undefined): Record<string, unknown> {
  if (diagnostics === undefined) return {}
  const selected = diagnostics.selectedPath
  return {
    rtcConnectionState: safeRtcState(diagnostics.connectionState),
    rtcIceConnectionState: safeRtcState(diagnostics.iceConnectionState),
    rtcIceGatheringState: safeRtcState(diagnostics.iceGatheringState),
    rtcCandidateStatsCollected: diagnostics.candidatePairsCollected,
    ...(diagnostics.candidatePairsCollected ? {
      rtcCandidatePairCount: diagnostics.candidatePairs.total,
      rtcCandidatePairLocalTypes: candidateTypeCounts(diagnostics.candidatePairs.byLocalType),
      rtcCandidatePairRemoteTypes: candidateTypeCounts(diagnostics.candidatePairs.byRemoteType),
    } : {}),
    rtcLocalCandidateTypes: candidateTypeCounts(diagnostics.localCandidates.byType),
    rtcRemoteCandidateTypes: candidateTypeCounts(diagnostics.remoteCandidates.byType),
    ...(selected === undefined ? {} : {
      rtcSelectedCandidateTypes: {
        local: selected.localCandidateType && /^(?:host|srflx|prflx|relay)$/.test(selected.localCandidateType)
          ? selected.localCandidateType : 'unknown',
        remote: selected.remoteCandidateType && /^(?:host|srflx|prflx|relay)$/.test(selected.remoteCandidateType)
          ? selected.remoteCandidateType : 'unknown',
      },
    }),
  }
}
function safeRtcSelectedPath(path: NonNullable<RtcConnectionDiagnostics['selectedPath']>): Record<string, unknown> {
  const safeType = (value: string | undefined): string | undefined =>
    value !== undefined && /^(?:host|srflx|prflx|relay)$/.test(value) ? value : undefined
  const safeScope = (value: string | undefined): string | undefined =>
    value !== undefined && /^(?:private|public|loopback|link-local|cgnat|reserved|unknown)$/.test(value) ? value : undefined
  const safeProtocol = (value: string | undefined): string | undefined =>
    value !== undefined && /^(?:udp|tcp|tls)$/.test(value.toLowerCase()) ? value.toLowerCase() : undefined
  const safeNumber = (value: number | undefined): number | undefined =>
    value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined
  return {
    ...(path.transport === 'lan' || path.transport === 'p2p' || path.transport === 'turn' ? { transport: path.transport } : {}),
    ...(path.mode === 'LAN' || path.mode === 'P2P' || path.mode === 'TURN' ? { mode: path.mode } : {}),
    ...(safeType(path.localCandidateType) === undefined ? {} : { localCandidateType: safeType(path.localCandidateType) }),
    ...(safeType(path.remoteCandidateType) === undefined ? {} : { remoteCandidateType: safeType(path.remoteCandidateType) }),
    ...(safeScope(path.localAddressScope) === undefined ? {} : { localAddressScope: safeScope(path.localAddressScope) }),
    ...(safeScope(path.remoteAddressScope) === undefined ? {} : { remoteAddressScope: safeScope(path.remoteAddressScope) }),
    ...(safeProtocol(path.protocol) === undefined ? {} : { protocol: safeProtocol(path.protocol) }),
    ...(safeProtocol(path.relayProtocol) === undefined ? {} : { relayProtocol: safeProtocol(path.relayProtocol) }),
    ...(safeNumber(path.currentRoundTripTimeMs) === undefined ? {} : { currentRoundTripTimeMs: safeNumber(path.currentRoundTripTimeMs) }),
    ...(safeNumber(path.availableOutgoingBitrate) === undefined ? {} : { availableOutgoingBitrate: safeNumber(path.availableOutgoingBitrate) }),
  }
}
function webrtcDiagnosticsLogFields(diagnostics: RtcConnectionDiagnostics | undefined): Record<string, unknown> {
  if (diagnostics === undefined) return {}
  return {
    rtcConnectionState: safeRtcState(diagnostics.connectionState),
    rtcIceConnectionState: safeRtcState(diagnostics.iceConnectionState),
    rtcIceGatheringState: safeRtcState(diagnostics.iceGatheringState),
    rtcLocalCandidates: diagnostics.localCandidates,
    rtcRemoteCandidates: diagnostics.remoteCandidates,
    rtcCandidatePairs: diagnostics.candidatePairs,
    rtcFilteredLocalCandidates: diagnostics.filteredLocalCandidates,
    rtcFilteredCandidatePairs: diagnostics.filteredCandidatePairs,
    rtcCandidateStatsCollected: diagnostics.candidatePairsCollected,
    ...(diagnostics.selectedPath === undefined ? {} : { rtcSelectedPath: safeRtcSelectedPath(diagnostics.selectedPath) }),
  }
}
function rtcDiagnostics(rtc: RtcDataChannelTransport): RtcConnectionDiagnostics | undefined {
  try {
    const candidate = rtc as RtcDataChannelTransport & { diagnostics?: () => RtcConnectionDiagnostics }
    return typeof candidate.diagnostics === 'function' ? candidate.diagnostics() : undefined
  } catch {
    return undefined
  }
}
function errorCode(error: unknown): string { return error instanceof ServerApiError || error instanceof ControlConnectionError ? error.code : 'CONNECTION_FAILED' }
function isRetryable(error: unknown): boolean { return errorCode(error) !== 'UNSUPPORTED_VERSION' && !TERMINAL_AUTH_ERRORS.has(errorCode(error)) && (!(error instanceof ServerApiError) || error.retryable) }
function closeCode(code: number): string {
  if (code === 4002) return 'AUTH_INVALID'
  if (code === 4003) return 'CONNECTION_REPLACED'
  if (code === 4004) return 'DEVICE_REVOKED'
  if (code === 4007) return 'RATE_LIMITED'
  if (code === 4011) return 'UNSUPPORTED_VERSION'
  return 'CONNECTION_FAILED'
}
