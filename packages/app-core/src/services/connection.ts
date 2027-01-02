import { MEMBER_RELAY_UPLOAD_CAPABILITY, workspaceUploadMaxBytes } from '@ds-harness-remote/protocol'
import {
  ACP_FORK_MESSAGE_CAPABILITY,
  WORKSPACE_GIT_CAPABILITY,
  WORKSPACE_GIT_TURN_CAPABILITY,
  ATTENTION_INBOX_CAPABILITY,
  ATTENTION_SIGNAL_CAPABILITY,
  USAGE_QUOTA_CAPABILITY,
  DSH_WEB_CAPABILITY,
  DSH_WEB_SERVICE_CAPABILITY,
  DSH_WEB_LAN_CAPABILITY,
  DSH_WEB_LAN_IPV6_CAPABILITY,
  LAN_DOWNLOAD_CAPABILITY,
  LAN_UPLOAD_CAPABILITY,
  PUSH_WAKE_CAPABILITY,
  RELAY_RESUME_CAPABILITY,
  TRANSPORT_UPGRADE_CAPABILITY,
  WEBRTC_RESUME_CAPABILITY,
  classifyControlClose,
  dshWebLanGrantSchema,
  historyConfigureSchema,
  sameLinkIpv6PairSchema,
} from '@ds-harness-remote/protocol'
import { LanUploadRoutes } from './lan-upload'
import { nativeWebSocketSender } from './native-websocket-binary'
import {
  AgentAcpClient,
  ClientLiveTransportUpgrader,
  CodexRemoteClient,
  HarnessAlphaClient,
  RemoteClientCore,
  RemoteClientError,
  RemoteGatewayError,
  RemoteTypertGateway,
  WorkspaceDownloads,
  createAttentionRpcTransport,
  createRemoteAttentionClient,
  createRemoteUsageQuotaClient,
  createUsageQuotaRpcTransport,
  probeRemoteHostFeatures,
  remoteWorkspaceTypeAvailable,
  type RemoteAttentionClient,
  type RemoteHostFeatures,
  type RemoteUsageQuotaClient,
} from '@ds-harness-remote/client-core'
import { AdaptiveTransport, type RtcIceServer } from '@ds-harness-remote/webrtc'
import { websocketUrl } from '../lib/server-url'
import { registerAcpBackendId } from '../lib/session-backend'
import { connectionErrorCode, connectionFailure, connectionLog, type ConnectionLogEndpoints } from './connection-log'
import { strings } from '../locales/i18n'
import type { ConnectionNetworkDetails, DeviceIdentity, MuxStreamFrame, RemoteDevice } from '../types'
import { AcpSessionTools, HarnessSessionTools, type SessionTools } from './session-tools'
import { RelayUpgrade, type UpgradeRoute } from './relay-upgrade'
import { SecureTransport } from './secure-transport'
import { nativeRtcFactory } from './native-rtc-binary'
import { BotRemoteClient } from './bot-catalog'
import { compactionStore } from './compaction-store'

function getIpv6Pair(path: NonNullable<ConnectionNetworkDetails['webRtc']>) {
  if (path.transport !== 'p2p' || path.remoteAddressScope !== 'public' || path.localAddressScope !== 'public'
    || path.remoteAddress === undefined || path.localAddress === undefined) return undefined
  const hostSeparator = path.remoteAddress.lastIndexOf(':')
  const peerSeparator = path.localAddress.lastIndexOf(':')
  const pair = sameLinkIpv6PairSchema.safeParse({
    hostAddress: path.remoteAddress.slice(0, hostSeparator),
    hostPort: Number(path.remoteAddress.slice(hostSeparator + 1)),
    peerAddress: path.localAddress.slice(0, peerSeparator),
    peerPort: Number(path.localAddress.slice(peerSeparator + 1)),
  })
  return pair.success ? pair.data : undefined
}

// The probe guards a carrier whose business RPCs get a 35s budget, so it must
// not be stricter than the work it guards: 15s absorbs relay queueing and host
// contention spikes on a carrier that still delivers, stays below the 25s
// schedule period so probes never overlap, and still retires a truly silent
// carrier after the confirmation probe.
const HEALTH_PROBE_TIMEOUT_MS = 15_000
const TRANSIENT_STREAM_FAILURES = new Set([
  'RPC_TIMEOUT', 'STREAM_TIMEOUT', 'CONNECTION_FAILED', 'DISCONNECTED', 'internal',
  'gateway/service-unavailable', 'gateway/invocation-unavailable',
])
const SUSPENDED_PROBE_TIMEOUT_MS = 2_000
// A health timer delayed this far past its deadline means the JS runtime was
// suspended; the carrier it guards cannot be trusted to have survived.
const SUSPENDED_TIMER_GAP_MS = 10_000

export type MuxFrameHandler = (frame: MuxStreamFrame) => void
export type CloseHandler = (options?: { retryable: boolean; rediscoverGateway?: boolean; lastTransport?: 'lan' | 'p2p' | 'turn' | 'relay' }) => void
type RemoteHarnessClient = HarnessAlphaClient

export interface AndroidConnectionOptions {
  fastLan?: boolean
  localNetwork?: boolean
  /** Process-local counter only, unrelated to device or connection IDs. */
  generation?: number
  onFollowInterrupted?: (matches: (sessionId: string) => boolean) => void
  onOpencodeArchived?: (sessionId: string) => void
  preferredTransports?: Array<'lan' | 'p2p' | 'turn' | 'relay'>
  forceRelay?: boolean
  refreshAccessToken?: () => Promise<string>
  fetchIceServers?: (connectionId: string) => Promise<RtcIceServer[]>
  /** Allow in-band upgrade after initial direct negotiation has fallen back to Relay. */
  liveTransportUpgrade?: boolean
  canUpgrade?: () => boolean
  deferredUpgrade?: { preferLan: boolean }
  onTransportUpgraded?: () => void
  onSecureHandshake?: () => void
  onWebRtcFallback?: () => void
  onClose?: CloseHandler
}

export class AndroidRemoteConnection {
  private history?: {
    core: RemoteClientCore
    filterTools: boolean
    last?: { compact: boolean; ready: Promise<void> }
  }
  private memberRelayUpload = false
  private maxUploadBytes?: number
  private binaryUploads = false
  private lanWeb = false
  private lanWebIpv6 = false
  private sameLinkIpv6Endpoints: readonly string[] = []
  private sameLinkIpv6PairProbe = false
  private dshWeb = false
  private dshWebService = false
  private lanTransfers?: LanUploadRoutes
  private sessionEventsSupported = false
  private workspaceGitSupported = false
  private workspaceGitTurnsSupported = false
  private acpMessageForkSupported = false
  private pluginRouteSupported = false
  private attentionInboxSupported = false
  private usageQuotaSupported = false
  private pushWakeSupported = false
  private attentionClient?: RemoteAttentionClient
  private usageQuotaClient?: RemoteUsageQuotaClient
  private botClient?: { core: RemoteClientCore; proxy: RemoteHarnessClient; client: BotRemoteClient }
  private core?: RemoteClientCore
  private proxy?: RemoteHarnessClient
  private codex?: CodexRemoteClient
  private cursor?: AgentAcpClient
  private cursorCore?: RemoteClientCore
  private acpBackends = new Set<string>()
  private codexAvailable = false
  private sessionTools?: HarnessSessionTools
  private closeMux?: (notifyRemote?: boolean) => Promise<void>
  private unsubscribeClose?: () => void
  private unsubscribeArchived?: () => void
  private onOpencodeArchived?: (sessionId: string) => void
  private muxHandler?: MuxFrameHandler
  private initialNetworkDetails?: ConnectionNetworkDetails
  getInitialNetworkDetails() { return this.initialNetworkDetails }
  private transport?: AdaptiveTransport
  private secureChannel?: SecureTransport
  private relayUpgrade?: RelayUpgrade
  private upgrader?: ClientLiveTransportUpgrader
  private connectionAttempt = 0
  private healthDueAt = 0
  private healthTimer?: ReturnType<typeof setTimeout>
  private healthFlight?: { core: RemoteClientCore; result: Promise<boolean>; deadline: number }
  /** Consecutive failed health probes for the active core; reset per carrier and on success. */
  private healthCheckFailures = 0
  private healthSuccesses = 0

  async configureHistory(compact: boolean): Promise<void> {
    const history = this.history
    if (!history) return
    const previous = history.last
    if (previous?.compact === compact) return previous.ready

    const apply = async () => {
      if (this.history !== history) throw new RemoteClientError('CLIENT_CLOSED', 'History configuration was superseded.')
      const filterTools = compact && history.filterTools
      const result = await history.core.rpc('remote.history.configure', filterTools ? { compact, filterTools } : { compact })
      if (this.history !== history) throw new RemoteClientError('CLIENT_CLOSED', 'History configuration was superseded.')
      const mode = historyConfigureSchema.safeParse(result)
      if (!mode.success || mode.data.compact !== compact || ('filterTools' in mode.data) !== filterTools) {
        throw new RemoteGatewayError('INVALID_MESSAGE', 'The Host did not confirm the requested history mode.')
      }
    }
    // Only consecutive requests can share an acknowledgement. A → B → A must restore A even if B fails.
    const ready = previous ? previous.ready.then(apply, apply) : apply()
    history.last = { compact, ready }
    try {
      await ready
    } catch (error) {
      if (history.last?.ready === ready) history.last = undefined
      throw error
    }
  }

  async connect(
    baseUrl: string,
    identity: DeviceIdentity,
    host: RemoteDevice,
    accessToken: string,
    onFrame: MuxFrameHandler,
    options: AndroidConnectionOptions = {},
  ): Promise<void> {
    // Replacing a connection must not wait for a graceful stream-close RPC:
    // the old data path may be exactly what is being recovered from.
    const attempt = ++this.connectionAttempt
    const startedAt = Date.now()
    const dial = { attempt, generation: options.generation }
    const endpoints: ConnectionLogEndpoints = { gateway: baseUrl }
    let stage = 'cleanup'
    let stageStart = startedAt
    const timing = () => ({ ...dial, stage, stageMs: Date.now() - stageStart, durationMs: Date.now() - startedAt })
    const advance = (next: string) => {
      connectionLog('connect-stage', { ...timing(), to: next })
      stage = next
      stageStart = Date.now()
    }
    const failed = (error: unknown) => connectionLog('connect', {
      ...timing(), phase: 'failed', reason: connectionFailure(error), code: connectionErrorCode(error),
    }, endpoints)
    connectionLog('connect', { ...dial, phase: 'starting', forceRelay: options.forceRelay === true }, endpoints)
    try {
      await this.clearConnection()
      if (attempt !== this.connectionAttempt) throw new Error('The connection attempt was superseded.')
    } catch (error) {
      failed(error)
      throw error
    }
    advance('control')
    this.onOpencodeArchived = options.onOpencodeArchived
    this.muxHandler = onFrame
    let retryableClose = true
    let rediscoverGateway = false
    let lastTransport: 'lan' | 'p2p' | 'turn' | 'relay' | undefined
    const rtcFactory = nativeRtcFactory(options.localNetwork)
    const createTransport = () => new AdaptiveTransport(websocketUrl(baseUrl), {
      role: 'client',
      rtcFactory,
      fastLan: options.fastLan,
      deviceId: identity.deviceId,
      accessToken,
      refreshAccessToken: options.refreshAccessToken,
      targetDeviceId: host.deviceId,
      capabilities: [
        WEBRTC_RESUME_CAPABILITY,
        RELAY_RESUME_CAPABILITY,
        'transport.lan',
        'transport.p2p',
        'transport.turn',
        'transport.relay',
        'transport.relay.attach',
        'gateway.discovery.v1',
        'harness.api.v1',
        ATTENTION_SIGNAL_CAPABILITY,
        PUSH_WAKE_CAPABILITY,
      ],
      forceRelay: options.forceRelay === true,
      preferredTransports: options.forceRelay
        ? ['relay']
        : options.preferredTransports ?? ['lan', 'p2p', 'turn', 'relay'],
      // TURN-only attempts may need extra time for relay allocation and TCP
      // fallback. Keep automatic hole punching on its shorter mobile budget.
      negotiateTimeoutMs: !options.forceRelay
        && options.preferredTransports?.includes('turn')
        && !options.preferredTransports.some(transport => transport === 'lan' || transport === 'p2p')
        ? 12_000
        : 6_000,
      iceServersTimeoutMs: 5_000,
      fetchIceServers: options.fetchIceServers,
      onConnectAccepted: () => advance('negotiation'),
      onRelayPath: (phase, relay) => {
        if (attempt !== this.connectionAttempt) return
        if (phase === 'ready') endpoints.relay = relay
        connectionLog('relay-path', { ...dial, phase, transport: 'Relay', durationMs: Date.now() - startedAt },
          { gateway: baseUrl, relay })
      },
      onDisconnect: event => {
        rediscoverGateway = event.rediscoverGateway === true
        // Refused/replaced credentials, protocol errors and malformed frames
        // need manual recovery; do not automatically compete for ownership.
        const classification = event.closeCode === undefined ? undefined
          : classifyControlClose(event.closeCode, event.closeReason)
        const retryableControlClose = classification?.retryable
        retryableClose = event.reason !== 'invalid-control-frame'
          && !(event.closeCode !== undefined && !retryableControlClose && (event.closeCode >= 4000
            || [1002, 1003, 1007, 1008, 1009].includes(event.closeCode)))
        // Keep the recovery hint separate from the transport displayed in diagnostics.
        lastTransport = event.reason === 'webrtc-closed' ? event.transport : undefined
        connectionLog('disconnect', {
          ...dial, reason: event.reason, closeCode: event.closeCode, transport: event.transport ?? (endpoints.relay && 'Relay'),
          code: event.errorCode, retryable: retryableClose, durationMs: Date.now() - startedAt,
          ...(classification && { heartbeatTimeout: classification.heartbeatTimeout, serverShutdown: classification.serverShutdown }),
        }, endpoints)
      },
      onWebRtcFallback: (error, diagnostics) => {
        options.onWebRtcFallback?.()
        // Do not include credentials, SDP, prompts, or tunnel payloads.
        connectionLog('fallback', { ...dial, reason: connectionFailure(error),
          connectionState: diagnostics?.connectionState,
          iceConnectionState: diagnostics?.iceConnectionState,
          localCandidates: diagnostics?.localCandidates.byType,
          remoteCandidates: diagnostics?.remoteCandidates.byType,
        }, { gateway: baseUrl })
      },
      onWebRtcDiagnostic: event => {
        if (event.type !== 'selected-path') return
        // Selected-path telemetry contains candidate types and address scopes,
        // never the candidate IPs, SDP, credentials, or tunnel payloads.
        const path = event.selectedPath
        connectionLog('selected-path', { ...dial, transport: path.mode, protocol: path.protocol,
          localCandidateType: path.localCandidateType, remoteCandidateType: path.remoteCandidateType,
          localScope: path.localAddressScope, remoteScope: path.remoteAddressScope, rttMs: path.currentRoundTripTimeMs,
          localCandidates: event.diagnostics.localCandidates.byType,
          remoteCandidates: event.diagnostics.remoteCandidates.byType }, { gateway: baseUrl })
      },
    })
    const wantDirectUpgrade = options.liveTransportUpgrade === true
      && !options.forceRelay
      && rtcFactory !== undefined
      && (options.preferredTransports ?? ['lan', 'p2p', 'turn', 'relay']).some(t => t !== 'relay')
    const connectCore = async () => {
      const transport = createTransport()
      this.transport = transport
      const secure = new SecureTransport(transport, identity, host, () => {
        advance('handshake')
        options.onSecureHandshake?.()
      })
      this.secureChannel = secure
      // Host-side Typert calls are capped at 30s. Leave a small delivery
      // margin, then treat silence as an unhealthy business channel.
      const core = new RemoteClientCore(
        secure,
        35_000,
      )
      this.core = core
      // A fresh carrier has no health history: a failure counted on the
      // previous connection must not retire this one after a single probe.
      this.healthCheckFailures = 0
      this.unsubscribeClose = core.onClose(() => {
        // A late close from a replaced connection must not tear down the new
        // connection that may already be stored on this instance.
        if (this.core !== core) return
        this.clearHealthTimer()
        this.relayUpgrade = undefined
        void this.upgrader?.close()
        this.upgrader = undefined
        this.secureChannel = undefined
        void this.lanTransfers?.close()
        this.lanTransfers = undefined
        void this.closeMux?.(false)
        this.closeMux = undefined
        this.core = undefined
        this.history = undefined
        this.proxy = undefined
        this.codex = undefined
        this.sessionEventsSupported = false
        this.workspaceGitSupported = false
        this.workspaceGitTurnsSupported = false
        this.acpMessageForkSupported = false
        this.attentionInboxSupported = false
        this.usageQuotaSupported = false
        this.pushWakeSupported = false
        this.attentionClient = undefined
        this.usageQuotaClient = undefined
        this.codexAvailable = false
        this.cursor = undefined
        this.cursorCore = undefined
        this.onOpencodeArchived = undefined
        this.acpBackends.clear()
        this.sessionTools = undefined
        lastTransport ??= secure.failedUpgradeTransport
        options.onClose?.({ retryable: retryableClose, ...(rediscoverGateway && { rediscoverGateway }), ...(lastTransport !== undefined ? { lastTransport } : {}) })
      })
      await core.connect()
      if (attempt !== this.connectionAttempt || this.core !== core) throw new Error('The connection attempt was superseded.')
      return core
    }
    try {
      // A WebRTC fallback continues on the same connection id: the Host keeps
      // the tunnel alive and switches its data plane to Relay. Rebuilding a
      // second relay-only connection doubled every fallback into two full
      // handshakes and added 10s+ to mobile connections.
      const core = await connectCore()
      const totalMs = Date.now() - startedAt
      advance('path')
      const initialDetails = typeof this.transport?.connectionDetails === 'function'
        ? await this.transport.connectionDetails().catch(() => undefined)
        : undefined
      if (attempt !== this.connectionAttempt || this.core !== core) throw new Error('The connection attempt was superseded.')
      this.initialNetworkDetails = initialDetails
      connectionLog('handshake', { ...dial, ...initialDetails?.timings, totalMs, fastLan: initialDetails?.fastLan })
      this.pushWakeSupported = Array.isArray(initialDetails?.negotiatedCapabilities)
        && initialDetails.negotiatedCapabilities.includes(PUSH_WAKE_CAPABILITY)
      advance('capabilities')
      const features = await probeRemoteHostFeatures(core, host.clientVersion)
      advance('subscriptions')
      if (attempt !== this.connectionAttempt || this.core !== core) throw new Error('The connection attempt was superseded.')
      const serverAllowsWebRtc = initialDetails === undefined
        || (initialDetails.webRtcEnabled !== false && (
          initialDetails.negotiatedCapabilities.includes('transport.lan')
          || initialDetails.negotiatedCapabilities.includes('transport.p2p')
          || initialDetails.negotiatedCapabilities.includes('transport.turn')
        ))
      // Only Relay fallback needs an in-band upgrade. Initial WebRTC legs use
      // unsequenced framing and must not enter the sequenced upgrade path.
      if ((wantDirectUpgrade || options.deferredUpgrade) && serverAllowsWebRtc && rtcFactory !== undefined && this.secureChannel !== undefined
        && this.transport?.getStats().mode === 'Relay'
        && features.capabilities.includes(TRANSPORT_UPGRADE_CAPABILITY)) {
        const preferLan = (options.preferredTransports ?? ['lan']).includes('lan')
        const upgrader = new ClientLiveTransportUpgrader({
          connectionId: this.transport!.connectionInfo().connectionId,
          rpc: core,
          channel: this.secureChannel,
          rtcFactory,
          fetchIceServers: options.fetchIceServers,
          negotiateTimeoutMs: 6_000,
          onUpgraded: () => {
            if (this.core !== core) return
            options.onTransportUpgraded?.()
          },
          onTelemetry: t => {
            if (this.core !== core) return
            connectionLog('transport-upgrade', {
              attempt,
              from: t.from,
              to: t.to,
              outcome: t.outcome,
              durationMs: t.durationMs,
              relaySentBytes: t.relayBytesAtOutcome?.sent,
              relayReceivedBytes: t.relayBytesAtOutcome?.received,
              errorName: t.reason,
            })
          },
        })
        this.upgrader = upgrader
        this.relayUpgrade = new RelayUpgrade(
          upgrader,
          { preferLan: options.deferredUpgrade?.preferLan ?? preferLan },
          () => this.core === core && this.upgrader === upgrader && core.getStats().connected
            && (options.canUpgrade?.() ?? true),
          options.fetchIceServers !== undefined,
          options.deferredUpgrade !== undefined,
          dueAt => {
            // A short retry may finish scheduling after the next regular tick was armed.
            if (this.core === core && this.healthTimer !== undefined && this.healthCheckFailures === 0
              && dueAt < this.healthDueAt) this.scheduleHealthCheck(core)
          },
        )
        void this.relayUpgrade.check()
      }
      const emitFrame = (frame: MuxStreamFrame) => {
        if (this.core !== core) return
        // The typed stream observer below owns recovery, including unexpected completion.
        if (frame.payload.type === 'stream/closed') return
        this.muxHandler?.(frame)
      }
      this.memberRelayUpload = features.capabilities.includes(MEMBER_RELAY_UPLOAD_CAPABILITY)
      this.maxUploadBytes = features.maxUploadBytes
      this.binaryUploads = features.capabilities.includes('workspace.upload.v1') && features.capabilities.includes('workspace.upload.binary.v1')
      const lanUpload = this.binaryUploads && features.capabilities.includes(LAN_UPLOAD_CAPABILITY)
      const lanDownload = features.capabilities.includes(LAN_DOWNLOAD_CAPABILITY)
      const sender = lanUpload || lanDownload ? nativeWebSocketSender() : undefined
      const carrier = this.transport
      const routes = sender && carrier ? new LanUploadRoutes({
        uploadsEnabled: lanUpload,
        control: core, identity, host, sender,
        current: () => this.core === core && this.transport === carrier,
        mode: () => this.getStats()?.mode ?? carrier.getStats().mode,
        details: () => this.getNetworkDetails(),
        connectionId: () => carrier.connectionInfo().connectionId,
      }) : undefined
      this.lanTransfers = routes
      this.applyBackendFeatures(core, features)
      if (features.remoteGateway) {
        this.sessionTools = new HarnessSessionTools(new RemoteTypertGateway(core), new WorkspaceDownloads(core, features.capabilities, routes?.openDownload.bind(routes)))
        const alpha = new HarnessAlphaClient(
          core,
          {
            clientVersion: host.clientVersion,
            harnessVersion: host.harnessVersion,
            capabilities: features.capabilities,
            ...(features.sessionFormat === undefined ? {} : { sessionFormat: features.sessionFormat }),
          },
          frame => emitFrame(frame as unknown as MuxStreamFrame),
          { store: compactionStore, scope: host.deviceId },
          'timeline',
        )
        const retries = new Map<string, number[]>()
        const timers = new Set<ReturnType<typeof setTimeout>>()
        // Let an imminent settlement win. A presentation gap alone must never
        // retire a healthy carrier or consume the transport recovery budget.
        let repairs: number[] = []
        alpha.onAssistantGap = (sessionId, matches) => {
          const timer = setTimeout(() => {
            timers.delete(timer)
            if (this.core !== core || !matches(sessionId) || !options.onFollowInterrupted) return
            const now = Date.now()
            repairs = repairs.filter(time => now - time < 60_000)
            if (repairs.length >= 2) return
            repairs.push(now)
            options.onFollowInterrupted(matches)
          }, 100)
          timers.add(timer)
        }
        const retire = (retryable: boolean) => {
          if (this.core !== core) return
          void this.close().catch(() => undefined)
          options.onClose?.({ retryable })
        }
        alpha.onStreamEnd = (stream, outcome, code, context) => {
          if (this.core !== core) return
          connectionLog(outcome === 'failed' ? 'stream-failed' : 'stream-ended', {
            attempt, stream, outcome, code, retryable: context?.retryable, durationMs: Date.now() - startedAt,
          })
          // Do not redial on a refusal, replaced identity or protocol failure.
          if (context?.retryable === false) return retire(false)
          if (outcome === 'failed' && !TRANSIENT_STREAM_FAILURES.has(code ?? '')) {
            retire(code === 'TRANSPORT_CLOSED' || code === 'CLIENT_CLOSED' || code === 'RATE_LIMITED')
            return
          }
          const now = Date.now()
          const recent = (retries.get(stream) ?? []).filter(time => now - time < 60_000)
          if (recent.length >= 2) {
            retire(true)
            return
          }
          const delayMs = Math.round((recent.length ? 3_000 : 500) + Math.random() * 1_000)
          retries.set(stream, [...recent, now])
          connectionLog('recovery', { phase: 'scheduled', stream, attempt: recent.length + 1, delayMs })
          const timer = setTimeout(() => {
            timers.delete(timer)
            if (this.core !== core) return
            void this.checkHealth().then(healthy => {
              if (this.core !== core) return
              if (!healthy) return retire(true)
              connectionLog('recovery', { phase: 'starting', stream, attempt: recent.length + 1 })
              if (stream !== 'follow') alpha.start(stream)
              else if (context?.matchesFollow && options.onFollowInterrupted) options.onFollowInterrupted(context.matchesFollow)
              else retire(true)
            }).catch(() => retire(true))
          }, delayMs)
          timers.add(timer)
        }
        alpha.start()
        // Reconcile attempts persisted before the disconnect. This only queries
        // the Host; it never submits a new compaction.
        void alpha.resumeCompactions().catch(() => undefined)
        this.proxy = alpha
        this.closeMux = async (notifyRemote = true) => {
          for (const timer of timers) clearTimeout(timer)
          timers.clear()
          await alpha.close(notifyRemote)
        }
      } else if (!features.agentsOnly || features.apiProxy) {
        throw new Error('The remote Host exposes no supported Harness transport.')
      }
      this.scheduleHealthCheck(core)
      connectionLog('connect', { ...timing(), phase: 'ready', transport: core.getStats().mode }, endpoints)
    } catch (error) {
      failed(error)
      if (attempt === this.connectionAttempt) await this.clearConnection()
      throw error
    }
  }

  /** Reprobe readiness on workspace refresh so Host backend switches need no reconnect. */
  async refreshBackends(): Promise<void> {
    if (this.core === undefined) throw new Error(strings.runtime.connectHostFirst)
    const core = this.core
    const features = await probeRemoteHostFeatures(core)
    if (this.core !== core) return
    this.applyBackendFeatures(core, features)
  }

  private applyBackendFeatures(core: RemoteClientCore, features: RemoteHostFeatures): void {
    const filterTools = features.capabilities.includes('remote.history.filter-tools.v1')
    if (!features.capabilities.includes('remote.history.compact.v1')) this.history = undefined
    else if (this.history?.core !== core || this.history.filterTools !== filterTools) this.history = { core, filterTools }
    this.sessionEventsSupported = features.sessionEvents
    this.workspaceGitSupported = features.capabilities.includes(WORKSPACE_GIT_CAPABILITY)
    this.workspaceGitTurnsSupported = features.capabilities.includes(WORKSPACE_GIT_TURN_CAPABILITY)
    this.acpMessageForkSupported = features.capabilities.includes(ACP_FORK_MESSAGE_CAPABILITY)
    this.pluginRouteSupported = features.pluginRoute
    if (!this.pluginRouteSupported) this.botClient = undefined
    this.lanWeb = features.capabilities.includes(DSH_WEB_LAN_CAPABILITY)
    this.lanWebIpv6 = features.capabilities.includes(DSH_WEB_LAN_IPV6_CAPABILITY)
    this.sameLinkIpv6Endpoints = features.sameLinkIpv6Endpoints?.map(endpoint => endpoint.toLowerCase()) ?? []
    this.sameLinkIpv6PairProbe = features.sameLinkIpv6PairProbe === true
    this.attentionInboxSupported = features.capabilities.includes(ATTENTION_INBOX_CAPABILITY)
    this.attentionClient = createRemoteAttentionClient(createAttentionRpcTransport(core))
    this.usageQuotaSupported = features.capabilities.includes(USAGE_QUOTA_CAPABILITY)
    this.usageQuotaClient = createRemoteUsageQuotaClient(createUsageQuotaRpcTransport(core))
    this.dshWeb = features.capabilities.includes(DSH_WEB_CAPABILITY)
    this.dshWebService = features.capabilities.includes(DSH_WEB_SERVICE_CAPABILITY)
    this.codexAvailable = features.capabilities.includes('codex.appserver.transfer.v1')
      && remoteWorkspaceTypeAvailable(features.capabilities, features.workspaceTypes, 'codex', 'codex.appserver.v1')
    if (this.codexAvailable) this.codex ??= new CodexRemoteClient(core, true)
    this.acpBackends.clear()
    const candidateBackends = new Set<string>(['cursor', 'antigravity', 'pi', 'opencode', 'claude', 'hermes', 'kimi', 'copilot'])
    for (const wt of features.workspaceTypes ?? []) {
      if (wt.id !== 'codex' && wt.id !== 'harness') candidateBackends.add(wt.id)
    }
    for (const backend of candidateBackends) {
      if (remoteWorkspaceTypeAvailable(features.capabilities, features.workspaceTypes, backend, `agent.acp.${backend}.v1`)) {
        this.acpBackends.add(backend)
        registerAcpBackendId(backend)
      }
    }
    if (this.acpBackends.size > 0) {
      if (this.cursor !== undefined && this.cursorCore === core) {
        this.cursor.updateCapabilities(features.capabilities)
      } else {
        this.unsubscribeArchived?.()
        this.cursor = new AgentAcpClient(core, features.capabilities)
        this.cursorCore = core
        this.unsubscribeArchived = this.cursor.onSessionArchived(data => {
          if (this.core === core) this.onOpencodeArchived?.(data.sessionId)
        })
      }
    } else {
      this.unsubscribeArchived?.()
      this.unsubscribeArchived = undefined
      this.cursor = undefined
      this.cursorCore = undefined
    }
  }

  get agentsOnly(): boolean { return this.core !== undefined && this.proxy === undefined }

  /** Harness business client; only available while connected. */
  requireProxy(): RemoteHarnessClient {
    if (this.proxy === undefined) throw new Error(strings.runtime.connectHostFirst)
    return this.proxy
  }

  /**
   * Read an existing session attachment through its native carrier; never accept
   * a filesystem path. 0.2.2 Hosts require the full image reference (id, media
   * type, byte length and dimensions are verified), while older Hosts only know
   * the durable id. Always carry that id: a 0.2.2 Host can recover the verified
   * reference from session events even when only partial fields are available.
   */
  async readSessionImageAttachment(
    sessionId: string,
    attachment: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown> {
    const core = this.core
    const proxy = this.requireProxy()
    if (core === undefined) throw new Error(strings.runtime.connectHostFirst)
    const attachmentId = typeof attachment.attachmentId === 'string' ? attachment.attachmentId : undefined
    if (attachmentId === undefined) throw new Error(strings.common.unavailable)
    const fullReference = typeof attachment.mediaType === 'string' && typeof attachment.bytes === 'number'
      && typeof attachment.width === 'number' && typeof attachment.height === 'number'
    const request: Record<string, unknown> = { sessionId, attachmentId }
    if (fullReference) request.attachment = attachment
    const value = await new RemoteTypertGateway(core).call<unknown>('session/attachment', {
      args: { request },
    }, signal, { maxResponseBytes: 12 * 1024 * 1024 })
    if (this.core !== core || this.proxy !== proxy || signal.aborted) throw new Error(strings.runtime.connectHostFirst)
    // Typert versions may preserve the official business Result inside the carrier result.
    if (typeof value === 'object' && value !== null && 'ok' in value) {
      if (value.ok === true && 'value' in value) return value.value
      throw new Error(strings.common.unavailable)
    }
    return value
  }

  requireBotClient(): BotRemoteClient {
    const core = this.core
    const proxy = this.proxy
    if (core === undefined || proxy === undefined) throw new Error(strings.runtime.connectHostFirst)
    if (!this.pluginRouteSupported) throw new Error(strings.bots.unsupported)
    if (this.botClient !== undefined && this.botClient.core === core && this.botClient.proxy === proxy) {
      return this.botClient.client
    }
    const current = () => {
      if (this.core !== core || this.proxy !== proxy) throw new Error(strings.runtime.connectHostFirst)
      if (!this.pluginRouteSupported) throw new Error(strings.bots.unsupported)
    }
    const gateway = new RemoteTypertGateway(core)
    const client = new BotRemoteClient(
      (body, signal) => { current(); return core.rpc('plugin.route.call', { route: 'api/bot', body }, signal) },
      () => { current(); return proxy.sessionList() },
      current,
      {
        call: (endpoint, payload, signal) => {
          current()
          return gateway.call('dsBot/call', { args: { endpoint, payload: payload ?? {} } }, signal, {
            maxResponseBytes: 32 * 1024 * 1024,
          })
        },
        openFeed: async signal => {
          current()
          const stream = await gateway.open('dsBot/feed', { args: {} }, signal)
          return (async function* () {
            try {
              for await (const frame of stream) {
                current()
                if (typeof frame !== 'object' || frame === null || !('event' in frame)) continue
                const record = frame as { event?: unknown; data?: unknown }
                if (typeof record.event === 'string') {
                  yield { event: record.event, data: record.data }
                }
              }
            } finally {
              await stream.close()
            }
          })()
        },
      },
    )
    this.botClient = { core, proxy, client }
    return client
  }

  openLanWeb(onFailure: () => void) {
    const core = this.core
    if (!core || !this.lanWeb) return undefined
    const mode = core.getStats().mode
    if (mode !== 'LAN' && (mode !== 'P2P' || !this.lanWebIpv6)) return undefined
    return (async () => {
      const path = mode === 'P2P' ? (await this.getNetworkDetails())?.webRtc : undefined
      const pair = path && getIpv6Pair(path)
      if (this.core !== core || core.getStats().mode !== mode || (mode === 'P2P' && !pair)) {
        throw Object.assign(new Error('LAN Web is unavailable.'), { code: 'FEATURE_NOT_SUPPORTED' })
      }
      const result = await core.rpc('dsh.web.lan.direct.open', pair ? { sameLinkIpv6Pair: pair } : {})
      const grant = dshWebLanGrantSchema.parse(result)
      const close = async () => {
        await core.rpc('dsh.web.lan.direct.close', { sessionId: grant.sessionId }).catch(() => undefined)
      }
      const hostname = new URL(grant.url).hostname
      const matchesHost = pair ? hostname === new URL(`http://[${pair.hostAddress}]`).hostname : !hostname.startsWith('[')
      if (this.core !== core || core.getStats().mode !== mode || !matchesHost || grant.expiresAt <= Date.now()) {
        await close()
        throw new Error('LAN Web session expired')
      }
      const unsubscribe = core.onClose(onFailure)
      return { ...grant, close: async () => { unsubscribe(); await close() } }
    })()
  }

  supportsDshWeb(): boolean {
    const mode = this.getStats()?.mode
    return this.core !== undefined && (this.dshWeb || (this.lanWeb && (mode === 'LAN' || (this.lanWebIpv6 && mode === 'P2P'))))
  }

  supportsDshWebService(): boolean { return this.core !== undefined && this.dshWebService }

  supportsDshWebTunnel(): boolean { return this.core !== undefined && this.dshWeb }

  supportsBinaryUpload(): boolean { return this.core !== undefined && this.binaryUploads }

  supportsPushWake(): boolean { return this.core !== undefined && this.pushWakeSupported }

  hasAttentionInbox(): boolean { return this.core !== undefined && this.attentionInboxSupported }

  getAttentionClient(): RemoteAttentionClient | undefined { return this.core !== undefined ? this.attentionClient : undefined }

  async rpc<T = unknown>(method: string, params: unknown, signal?: AbortSignal): Promise<T> {
    if (this.core === undefined) throw new Error(strings.runtime.connectHostFirst)
    return this.lanTransfers ? this.lanTransfers.rpc<T>(method, params, signal) : this.core.rpc<T>(method, params, signal)
  }

  /** Optional CodeX business client; available only when the Host advertises both domain capabilities. */
  requireCodex(): CodexRemoteClient {
    if (this.codex === undefined || !this.codexAvailable) throw new Error(strings.runtime.codexUnavailable)
    return this.codex
  }

  requireSessionTools(sessionId?: string): SessionTools {
    for (const backend of this.acpBackends) {
      if (sessionId?.startsWith(`${backend}:`) && this.cursor !== undefined) {
        return new AcpSessionTools(this.cursor, backend, () => workspaceUploadMaxBytes(this.getStats()?.mode, this.memberRelayUpload, this.maxUploadBytes))
      }
    }
    if (this.sessionTools === undefined) throw Object.assign(new Error('Native session tools require a compatible Host.'), { code: 'FEATURE_NOT_SUPPORTED' })
    return this.sessionTools
  }

  acpBackendIds(): string[] {
    return [...this.acpBackends]
  }

  customAcpBackends(): string[] {
    return [...this.acpBackends].filter(id => !['cursor', 'antigravity', 'pi', 'opencode', 'claude', 'hermes', 'kimi', 'copilot'].includes(id))
  }

  hasAcpBackend(backend: string): boolean {
    return this.cursor !== undefined && this.acpBackends.has(backend)
  }

  requireAcpBackend(backend: string): AgentAcpClient {
    if (this.cursor === undefined || !this.acpBackends.has(backend)) {
      const messages: Record<string, string> = {
        claude: strings.runtime.claudeUnavailable,
        hermes: strings.runtime.hermesUnavailable,
        kimi: strings.runtime.kimiUnavailable,
        copilot: strings.runtime.copilotUnavailable,
        opencode: strings.runtime.opencodeUnavailable,
        pi: strings.runtime.piUnavailable,
        antigravity: strings.runtime.antigravityUnavailable,
        cursor: strings.runtime.cursorUnavailable,
      }
      throw new Error(messages[backend] ?? strings.runtime.cursorUnavailable)
    }
    return this.cursor
  }

  hasSessionEvents(): boolean {
    return this.sessionEventsSupported
  }

  hasWorkspaceGit(): boolean {
    return this.workspaceGitSupported
  }

  hasWorkspaceGitTurns(): boolean {
    return this.workspaceGitTurnsSupported
  }

  hasUsageQuota(): boolean {
    return this.usageQuotaSupported
  }

  getUsageQuotaClient(): RemoteUsageQuotaClient | undefined {
    return this.usageQuotaClient
  }

  hasAcpMessageFork(): boolean {
    return this.acpMessageForkSupported
  }

  hasCodex(): boolean {
    return this.codex !== undefined && this.codexAvailable
  }

  /** Optional Agent ACP client (Cursor UI backend); available when the Host advertises agent.acp.cursor.v1. */
  requireCursor(): AgentAcpClient { return this.requireAcpBackend('cursor') }
  hasCursor(): boolean { return this.hasAcpBackend('cursor') }

  /** Optional Agent ACP client (Antigravity UI backend); available when the Host advertises agent.acp.antigravity.v1. */
  requireAntigravity(): AgentAcpClient { return this.requireAcpBackend('antigravity') }
  hasAntigravity(): boolean { return this.hasAcpBackend('antigravity') }

  requirePi(): AgentAcpClient { return this.requireAcpBackend('pi') }
  hasPi(): boolean { return this.hasAcpBackend('pi') }

  /** Optional Agent ACP client (OpenCode UI backend); available when the Host advertises agent.acp.opencode.v1. */
  requireOpencode(): AgentAcpClient { return this.requireAcpBackend('opencode') }
  hasOpencodeArchive(): boolean { return this.hasOpencode() && this.cursor?.supportsArchive('opencode') === true }
  hasOpencode(): boolean { return this.hasAcpBackend('opencode') }

  requireClaude(): AgentAcpClient { return this.requireAcpBackend('claude') }
  hasClaude(): boolean { return this.hasAcpBackend('claude') }

  /** Optional Agent ACP client (Hermes Agent UI backend); available when the Host advertises agent.acp.hermes.v1. */
  requireHermes(): AgentAcpClient { return this.requireAcpBackend('hermes') }
  hasHermes(): boolean { return this.hasAcpBackend('hermes') }

  /** Optional Agent ACP client (Kimi Code UI backend); available when the Host advertises agent.acp.kimi.v1. */
  requireKimi(): AgentAcpClient { return this.requireAcpBackend('kimi') }
  hasKimi(): boolean { return this.hasAcpBackend('kimi') }

  /** Optional Agent ACP client (GitHub Copilot CLI UI backend); available when the Host advertises agent.acp.copilot.v1. */
  requireCopilot(): AgentAcpClient { return this.requireAcpBackend('copilot') }
  hasCopilot(): boolean { return this.hasAcpBackend('copilot') }

  getStats() {
    const stats = this.core?.getStats()
    if (!stats) return stats
    return {
      ...stats,
      ...(this.memberRelayUpload ? { memberRelayUpload: true } : {}),
      ...(this.maxUploadBytes === undefined ? {} : { maxUploadBytes: this.maxUploadBytes }),
    }
  }

  /** A locally open socket can be half-open after the OS suspends networking. */
  checkHealth(timeoutMs = HEALTH_PROBE_TIMEOUT_MS, options?: { confirm?: boolean; fresh?: boolean; progressTimeoutMs?: number }): Promise<boolean> {
    const core = this.core
    if (core === undefined || !core.getStats().connected) return Promise.resolve(false)
    const progressTimeoutMs = options?.confirm ? Math.min(timeoutMs, 3_000, options.progressTimeoutMs ?? 3_000) : 0
    const flight = this.healthFlight
    if (flight?.core === core && !options?.fresh) {
      // A second deadline on the same stalled periodic RPC is not an
      // independent confirmation. Accept success from either read-only RPC.
      if (options?.confirm) {
        const pending = this.raceHealthDeadline(flight.result, timeoutMs)
        const fresh = this.probeHealth(core, timeoutMs, progressTimeoutMs)
        return Promise.race([pending, fresh]).then(ok => ok || Promise.all([pending, fresh]).then(([a, b]) => a || b))
      }
      // A caller with a tighter budget must not inherit the longer budget of an
      // in-flight probe: a resume that races the periodic probe still has to
      // respect its own deadline. Only share the result when the probe will
      // settle within the caller's budget; otherwise settle the caller at its
      // own deadline without disturbing the shared flight for the core.
      return flight.deadline - Date.now() <= timeoutMs
        ? flight.result
        : this.raceHealthDeadline(flight.result, timeoutMs)
    }
    const result = this.probeHealth(core, timeoutMs, progressTimeoutMs)
    this.healthFlight = { core, result, deadline: Date.now() + timeoutMs }
    void result.finally(() => {
      if (this.healthFlight?.result === result) this.healthFlight = undefined
    })
    return result
  }

  private raceHealthDeadline(result: Promise<boolean>, timeoutMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<boolean>(resolve => {
      timer = setTimeout(() => resolve(false), timeoutMs)
    })
    return Promise.race([result, deadline]).finally(() => {
      if (timer !== undefined) clearTimeout(timer)
    })
  }

  private async probeHealth(core: RemoteClientCore, timeoutMs: number, progressTimeoutMs = 0): Promise<boolean> {
    const startedAt = Date.now()
    const before = this.secureChannel?.authenticatedReceiveCount
    try {
      // Existing authenticated, encrypted capability RPC; no new wire heartbeat.
      await core.rpc('harness.transport.describe', {}, undefined, { timeoutMs })
      if (this.core !== core) return false
      this.healthSuccesses++
      this.healthCheckFailures = 0
      return true
    } catch (error) {
      if (this.core === core) connectionLog('carrier-check', {
        attempt: this.connectionAttempt, outcome: 'failed', stage: 'capabilities', timeoutMs,
        durationMs: Date.now() - startedAt, code: connectionErrorCode(error), reason: connectionFailure(error),
      })
      // One-way traffic buys one bounded read-only check, never a successful
      // verdict, a lease renewal or an unlimited extension of a silent uplink.
      if (progressTimeoutMs > 0 && error instanceof RemoteClientError && error.code === 'RPC_TIMEOUT'
        && this.core === core && core.getStats().connected && before !== undefined
        && (this.secureChannel?.authenticatedReceiveCount ?? 0n) > before) {
        connectionLog('carrier-check', { phase: 'recheck', reason: 'authenticated-progress', timeoutMs: progressTimeoutMs })
        const success = await this.probeHealth(core, progressTimeoutMs)
        if (this.core === core) {
          connectionLog('carrier-check', { reason: 'authenticated-progress', outcome: success ? 'kept' : 'failed' })
        }
        return success
      }
      return false
    }
  }

  private scheduleHealthCheck(core: RemoteClientCore, delayMs = 25_000, timeoutMs = HEALTH_PROBE_TIMEOUT_MS): void {
    this.clearHealthTimer()
    const now = Date.now()
    // Keep failure confirmation independent of upgrade backoff.
    const upgradeAt = this.healthCheckFailures === 0 ? this.relayUpgrade?.probeDueAt : undefined
    const dueAt = Math.min(now + delayMs, upgradeAt ?? Infinity)
    this.healthDueAt = dueAt
    this.healthTimer = setTimeout(() => {
      this.healthTimer = undefined
      if (this.core !== core) return
      // A timer that fires well past its deadline proves the JS runtime was
      // suspended (Android screen-off freeze): the guarded socket is stale, so
      // confirm it with a short budget instead of two full relay deadlines.
      const lateMs = Math.max(0, Date.now() - dueAt)
      const probeTimeoutMs = lateMs >= SUSPENDED_TIMER_GAP_MS
        ? SUSPENDED_PROBE_TIMEOUT_MS
        : timeoutMs
      const successes = this.healthSuccesses
      void this.checkHealth(probeTimeoutMs, { confirm: this.healthCheckFailures > 0 }).then(healthy => {
        if (this.core !== core) return
        // A later resume confirmation can succeed before this older RPC times out.
        if (healthy || successes !== this.healthSuccesses) {
          void this.relayUpgrade?.check()
          this.scheduleHealthCheck(core)
          return
        }
        // A single slow probe (congested relay, brief radio gap) must not kill
        // a carrier that still delivers: every forced close sends the user
        // through a full reconnect + session history catch-up before live
        // streaming resumes. Confirm with one fast retry first.
        this.healthCheckFailures += 1
        if (this.healthCheckFailures >= 2) {
          connectionLog('health-failed', { phase: 'closed', reason: 'periodic', attempt: this.healthCheckFailures, lateMs, timeoutMs: probeTimeoutMs })
          // close() on the core publishes the same offline/recovery transition
          // as a socket close, including when the OS never delivered onclose.
          void core.close().catch(() => undefined)
        } else {
          connectionLog('health-failed', { phase: 'checking', reason: 'periodic', attempt: this.healthCheckFailures, delayMs: 5_000, lateMs, timeoutMs: probeTimeoutMs })
          this.scheduleHealthCheck(core, 5_000, probeTimeoutMs)
        }
      })
    }, dueAt - now)
  }

  private clearHealthTimer(): void {
    if (this.healthTimer !== undefined) clearTimeout(this.healthTimer)
    this.healthTimer = undefined
  }

  promoteTransport(route?: UpgradeRoute): Promise<boolean> {
    return this.relayUpgrade?.check(route) ?? Promise.resolve(false)
  }

  async getNetworkDetails(): Promise<ConnectionNetworkDetails | undefined> {
    const core = this.core
    const base = await this.transport?.connectionDetails()
    const upgraded = await this.upgrader?.connectionDetails()
    if (base === undefined || this.core !== core) return undefined
    const details = upgraded === undefined ? base : { ...base, webRtcEnabled: true, webRtc: upgraded }
    const path = details.webRtc
    if (core?.getStats().mode === 'P2P' && path?.transport === 'p2p'
        && path.remoteAddressScope === 'public' && path.remoteAddress !== undefined) {
      const hostEndpoint = path.remoteAddress.toLowerCase()
      if (this.sameLinkIpv6Endpoints.includes(hostEndpoint)) return { ...details, sameLinkIpv6: true }
      if (this.sameLinkIpv6PairProbe && path.localAddressScope === 'public' && path.localAddress !== undefined) {
        const pair = getIpv6Pair(path)
        if (pair) {
          const reply = await core.rpc<{ sameLinkIpv6Endpoints?: string[] }>('harness.transport.describe',
            { sameLinkIpv6Pair: pair }, undefined, { timeoutMs: 2_500 }).catch(() => undefined)
          if (this.core !== core) return undefined
          if (core.getStats().mode === 'P2P' && Array.isArray(reply?.sameLinkIpv6Endpoints)
              && reply.sameLinkIpv6Endpoints.includes(hostEndpoint)) return { ...details, sameLinkIpv6: true }
        }
      }
    }
    return details
  }

  async close(): Promise<void> {
    ++this.connectionAttempt
    await this.clearConnection()
  }

  private async clearConnection(): Promise<void> {
    this.initialNetworkDetails = undefined
    this.clearHealthTimer()
    this.muxHandler = undefined
    const mux = this.closeMux
    this.closeMux = undefined
    const core = this.core
    this.core = undefined
    this.history = undefined
    this.sameLinkIpv6Endpoints = []
    this.sameLinkIpv6PairProbe = false
    this.lanWebIpv6 = false
    this.memberRelayUpload = false
    this.maxUploadBytes = undefined
    this.binaryUploads = false
    this.relayUpgrade = undefined
    const upgrader = this.upgrader
    this.upgrader = undefined
    this.secureChannel = undefined
    await upgrader?.close()
    const lanTransfers = this.lanTransfers
    this.lanTransfers = undefined
    await lanTransfers?.close()
    // Closing the whole transport makes a remote stream-close redundant.
    // Only remove the local subscription here so a half-open RTC path cannot
    // add another RPC timeout before recovery begins.
    this.unsubscribeClose?.()
    this.unsubscribeClose = undefined
    this.unsubscribeArchived?.()
    this.unsubscribeArchived = undefined
    this.onOpencodeArchived = undefined
    this.transport = undefined
    this.proxy = undefined
    this.pluginRouteSupported = false
    this.botClient = undefined
    this.codex = undefined
    this.codexAvailable = false
    this.workspaceGitSupported = false
    this.workspaceGitTurnsSupported = false
    this.acpMessageForkSupported = false
    this.attentionInboxSupported = false
    this.usageQuotaSupported = false
    this.pushWakeSupported = false
    this.attentionClient = undefined
    this.usageQuotaClient = undefined
    this.cursor = undefined
    this.cursorCore = undefined
    this.acpBackends.clear()
    this.sessionTools = undefined
    if (mux !== undefined) await mux(false).catch(() => undefined)
    if (core !== undefined) await core.close()
  }
}
