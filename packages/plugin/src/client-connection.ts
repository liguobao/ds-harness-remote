import { connectPreferredTransport } from './preferred-connection.js'
import type { AdaptiveTransportOptions } from '@ds-harness-remote/webrtc'
import {
  RemoteClientCore,
  type AdmissionTokenStore,
  type RemoteClientAdmissionOptions,
} from '@ds-harness-remote/client-core'
import { canonicalConnectionAdmissionOrigin } from '@ds-harness-remote/protocol'
import type { RtcIceServer, RtcPeerConnectionFactory } from '@ds-harness-remote/webrtc'
import { AdaptiveTransport, DEFAULT_ADAPTIVE_CAPABILITIES } from '@ds-harness-remote/webrtc'
import { probeRemoteHostFeatures } from './client-capabilities.js'
import type {
  ConnectedRemote,
  ConnectionProgressState,
  TransportAttempt,
} from './client-runtime-contract.js'
import {
  assertAuthorizedHost,
  ClientModeError,
  DIRECT_LAN_PROGRESS_DISPLAY_MS,
  iceServersForAttempt,
  preferredTransportsForAttempt,
  rtcFailureCode,
  shortId,
  transportPreferenceForMode,
  webrtcDiagnosticsLogFields,
  websocketUrl,
} from './client-runtime-contract.js'
import { ClientSecureTransport } from './client-secure-transport.js'
import type { ClientAdmissionSession } from './client-admission.js'
import type { ResolvedConfig } from './config.js'
import type { HostIdentity, IdentityStore, TrustedPeer } from './identity-store.js'
import type { SafeLogger } from './logging.js'
import type { ServerHostDevice } from './server-api.js'
import { ClientServerApi } from './server-api.js'
import type { WeriftFactoryOptions } from './werift-rtc.js'
import { hasStunIceServer, warnIfNoStunIceServer } from './ice-servers.js'

/** Collaborates with one ClientModeRuntime; never creates a second session or connection state. */
export interface ClientConnectionContext {
  connectionProgressRun: number
  connectionProgress: ConnectionProgressState | undefined
  readonly requireIdentity: () => HostIdentity
  readonly server: ClientServerApi
  readonly config: ResolvedConfig
  readonly rtcFactoryProvider: (options?: WeriftFactoryOptions) => Promise<RtcPeerConnectionFactory | undefined>
  readonly logger: SafeLogger
  readonly identities: IdentityStore
  /** Optional DSH credentials adapter; absent means admission cannot remember a token. */
  readonly admissionTokenStore?: AdmissionTokenStore
  /** Creates one interactive handler per dial. No factory means enabled policies fail closed. */
  readonly createAdmissionSession?: (
    target: { deviceId: string; name: string },
    cancel: () => void,
  ) => ClientAdmissionSession
  readonly beforeGatewayConnect?: (
    gatewayBaseUrl: string,
    targetDeviceId: string,
    signal: AbortSignal | undefined,
    options: { background?: boolean },
  ) => Promise<((succeeded: boolean) => void) | void> | ((succeeded: boolean) => void) | void
  readonly onGatewayParallelConnections?: (gatewayBaseUrl: string, supported: boolean) => void
  readonly bindDialProgress?: (
    targetDeviceId: string,
    signal: AbortSignal | undefined,
    attach: (runId: number | undefined) => void,
    initialRunId?: number,
  ) => () => void
}

export class ClientConnection {
  constructor(private readonly context: ClientConnectionContext) {}

  async connect(targetDeviceId: string, signal?: AbortSignal, options: { background?: boolean } = {}): Promise<ConnectedRemote> {
    signal?.throwIfAborted()
    let progressRunId = options.background ? -1 : this.context.connectionProgressRun + 1
    let currentPhase: ConnectionProgressState['phase'] = 'checking-host'
    let currentActiveTransports: ConnectionProgressState['activeTransports']
    let probing = false
    let stopProgressTimer: () => void = () => undefined
    const publishProgress = (
      phase: ConnectionProgressState['phase'],
      activeTransports?: ConnectionProgressState['activeTransports'],
    ): void => {
      currentPhase = phase
      currentActiveTransports = activeTransports
      if (progressRunId >= 0) this.updateConnectionProgress(progressRunId, phase, activeTransports)
    }
    if (!options.background) {
      this.context.connectionProgressRun = progressRunId
      this.context.connectionProgress = { runId: progressRunId, targetDeviceId, phase: 'checking-host' }
    }
    const unbindProgress = this.context.bindDialProgress?.(targetDeviceId, signal, runId => {
      if (runId === undefined) {
        stopProgressTimer()
        stopProgressTimer = () => undefined
        if (progressRunId >= 0) this.clearConnectionProgress(progressRunId)
        progressRunId = -1
        return
      }
      if (progressRunId === runId) return
      stopProgressTimer()
      stopProgressTimer = () => undefined
      progressRunId = runId
      this.context.connectionProgress = {
        runId,
        targetDeviceId,
        phase: currentPhase,
        ...(currentActiveTransports === undefined ? {} : { activeTransports: [...currentActiveTransports] }),
      }
      if (probing && currentPhase === 'probing' && currentActiveTransports?.[0] === 'lan') {
        stopProgressTimer = this.beginAttemptProgress(progressRunId, 'direct')
      }
    }, progressRunId >= 0 ? progressRunId : undefined)
    const identity = this.context.requireIdentity()
    let client: RemoteClientCore | undefined
    let admissionSession: ClientAdmissionSession | undefined
    let admissionTransport: ClientSecureTransport | undefined
    let closed = false
    let closeError: Error | undefined
    let releaseGatewayGate: ((succeeded: boolean) => void) | undefined
    let connectSucceeded = false
    let invalidateGateway: (() => void) | undefined
    let observedParallelConnections: boolean | undefined
    // Keep cancellation attached through capability discovery as well as the
    // handshake: the candidate is not yet owned by context.connected there.
    const onAbort = () => { void client?.close().catch(() => undefined) }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const serverDevice = (await this.context.server.listDevices(signal)).find(device => device.deviceId === targetDeviceId)
      signal?.throwIfAborted()
      if (serverDevice === undefined) {
        throw new ClientModeError('MEMBERSHIP_REQUIRED', 'The selected Host is not authorized for this account.')
      }
      publishProgress('authorizing-peer')
      const target = await this.authorizeHostPeer(serverDevice, signal)
      signal?.throwIfAborted()
      const presence = await this.context.server.presenceFor(targetDeviceId, signal)
      signal?.throwIfAborted()
      if (!presence.online) throw new ClientModeError('HOST_OFFLINE', 'The selected Host is offline.', true)
      const gatewayBaseUrl = await this.context.server.discoverPeerGateway(targetDeviceId, signal)
      signal?.throwIfAborted()
      releaseGatewayGate = (await this.context.beforeGatewayConnect?.(gatewayBaseUrl, targetDeviceId, signal, options)) ?? undefined
      signal?.throwIfAborted()
      const credentials = await this.context.server.authenticate(identity)
      signal?.throwIfAborted()
      const rtcFactory = this.context.config.forceRelay
        ? undefined
        : await this.context.rtcFactoryProvider({ logger: this.context.logger, routeTargets: [gatewayBaseUrl] }).catch(() => undefined)
      if (!this.context.config.forceRelay && rtcFactory === undefined) {
        this.context.logger.warn('remote Harness WebRTC backend unavailable; using relay', {
          targetDeviceId: shortId(target.deviceId),
        })
      }
      const forgetRoute = () => this.context.server.forgetPeerGateway?.(targetDeviceId, gatewayBaseUrl)
      invalidateGateway = forgetRoute
      const createTransport = (attempt: TransportAttempt, hooks: Partial<AdaptiveTransportOptions> = {}): AdaptiveTransport => new AdaptiveTransport(
        websocketUrl(gatewayBaseUrl),
        {
          role: 'client',
          capabilities: [...DEFAULT_ADAPTIVE_CAPABILITIES, 'gateway.discovery.v1'],
          deviceId: identity.deviceId,
          accessToken: credentials.accessToken,
          refreshAccessToken: async () => (await this.context.server.authenticate(identity)).accessToken,
          targetDeviceId,
          forceRelay: this.context.config.forceRelay || attempt === 'relay',
          preferredTransports: preferredTransportsForAttempt(attempt),
          ...(rtcFactory === undefined || attempt === 'relay' ? {} : { rtcFactory }),
          fetchIceServers: async connectionId => {
            // A direct attempt without STUN gathers host candidates only;
            // warn explicitly instead of silently relying on any RTC
            // backend default STUN server (#965). TURN attempts are
            // relay-only and do not need STUN, so they stay quiet.
            let fetched: RtcIceServer[]
            try {
              fetched = await this.context.server.turnCredentials(connectionId, gatewayBaseUrl)
            } catch (error) {
              if (attempt === 'direct') {
                warnIfNoStunIceServer(this.context.logger, [], { attempt, reason: 'fetch-failed' })
              }
              throw error
            }
            const servers = iceServersForAttempt(attempt, fetched)
            if (attempt === 'direct') {
              warnIfNoStunIceServer(this.context.logger, servers, {
                attempt,
                reason: fetched.length > 0 && !hasStunIceServer(fetched) ? 'no-stun' : undefined,
              })
            }
            return servers
          },
          ...hooks,
          onDisconnect: event => {
            if (event.rediscoverGateway) forgetRoute()
            hooks.onDisconnect?.(event)
          },
          onConnectAccepted: info => {
            observedParallelConnections = info.parallelConnections
            hooks.onConnectAccepted?.(info)
            this.context.onGatewayParallelConnections?.(gatewayBaseUrl, info.parallelConnections)
          },
          onWebRtcFallback: (error, diagnostics) => {
            this.context.logger.warn(attempt === 'direct'
              ? 'remote Harness direct WebRTC failed; trying TURN'
              : 'remote Harness TURN WebRTC failed; using relay', {
              targetDeviceId: shortId(target.deviceId),
              attempt,
              reasonCode: rtcFailureCode(error),
            })
            if (diagnostics !== undefined) {
              this.context.logger.debug('remote Harness WebRTC fallback diagnostics', {
                targetDeviceId: shortId(target.deviceId),
                attempt,
                ...webrtcDiagnosticsLogFields(diagnostics),
              })
            }
          },
        },
      )
      probing = true
      currentPhase = 'probing'
      currentActiveTransports = ['lan']
      stopProgressTimer = progressRunId < 0 ? () => undefined : this.beginAttemptProgress(progressRunId, 'direct')
      let transport: AdaptiveTransport
      try {
        signal?.throwIfAborted()
        if (this.context.config.forceRelay || rtcFactory === undefined) {
          transport = createTransport('relay', { signal })
          await transport.connect()
        } else {
          transport = await connectPreferredTransport(createTransport, signal)
        }
        const createAdmissionSession = this.context.createAdmissionSession
        if (createAdmissionSession !== undefined) {
          admissionSession = createAdmissionSession(
            { deviceId: target.deviceId, name: target.name },
            () => { void client?.close().catch(() => undefined) },
          )
        }
        const admissionOptions: RemoteClientAdmissionOptions = {
          target: {
            origin: canonicalConnectionAdmissionOrigin(this.context.config.serverUrl ?? 'http://127.0.0.1'),
            hostDeviceId: target.deviceId,
            hostIdentityKey: target.publicKey,
            clientDeviceId: identity.deviceId,
            clientIdentityKey: identity.publicKey,
          },
          ...(this.context.admissionTokenStore === undefined ? {} : { tokenStore: this.context.admissionTokenStore }),
          ...(admissionSession === undefined ? {} : { handler: admissionSession.handler }),
        }
        admissionTransport = new ClientSecureTransport(transport, identity, target)
        if (admissionSession !== undefined) {
          const session = admissionSession
          admissionTransport.setAdmissionObserver(method => { session.approvalRequested() })
        }
        client = new RemoteClientCore(admissionTransport, 60_000, admissionOptions)
        closed = false
        closeError = undefined
        client.onClose(error => { closed = true; closeError = error })
        await client.connect()
        signal?.throwIfAborted()
      } finally {
        admissionTransport?.setAdmissionObserver(undefined)
        admissionTransport = undefined
        admissionSession?.dispose()
        admissionSession = undefined
        probing = false
        stopProgressTimer()
        stopProgressTimer = () => undefined
      }
      invalidateGateway = undefined
      const connectedClient = client
      const connectedTransport = transport
      const connectedPreference = transportPreferenceForMode(connectedClient.getStats().mode)
      publishProgress(
        'connected',
        connectedPreference === undefined ? undefined : [connectedPreference],
      )
      const connectionDetails = await connectedTransport.connectionDetails().catch(() => undefined)
      this.context.logger.info('remote Harness transport ready', {
        targetDeviceId: shortId(target.deviceId),
        transport: connectedClient.getStats().mode,
        ...(connectionDetails === undefined ? {} : {
          preferredTransports: connectionDetails.preferredTransports,
          negotiatedCapabilities: connectionDetails.negotiatedCapabilities,
          webRtcEnabled: connectionDetails.webRtcEnabled,
        }),
      })
      if (connectionDetails?.webRtc?.diagnostics !== undefined) {
        this.context.logger.debug('remote Harness transport diagnostics', {
          targetDeviceId: shortId(target.deviceId),
          ...webrtcDiagnosticsLogFields(connectionDetails.webRtc.diagnostics),
        })
      }
      const features = await probeRemoteHostFeatures(connectedClient, serverDevice.clientVersion)
      signal?.throwIfAborted()
      if (closed) throw closeError ?? new ClientModeError('TRANSPORT_CLOSED', 'The Remote connection closed during discovery.', true)
      connectSucceeded = true
      return {
        client: connectedClient,
        target,
        transport: connectedTransport,
        features,
        progressRunId,
        gatewayBaseUrl,
        ...(observedParallelConnections === undefined ? {} : { parallelConnections: observedParallelConnections }),
        ...(serverDevice.clientVersion === undefined ? {} : { clientVersion: serverDevice.clientVersion }),
        ...(serverDevice.harnessVersion === undefined ? {} : { harnessVersion: serverDevice.harnessVersion }),
      }
    } catch (error) {
      if (!signal?.aborted) invalidateGateway?.()
      this.clearConnectionProgress(progressRunId)
      const failure = closed && closeError !== undefined ? closeError : error
      await client?.close().catch(() => undefined)
      throw failure
    } finally {
      unbindProgress?.()
      releaseGatewayGate?.(connectSucceeded)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  beginAttemptProgress(runId: number, attempt: TransportAttempt): () => void {
    if (attempt !== 'direct') {
      this.updateConnectionProgress(runId, 'probing', [attempt])
      return () => undefined
    }
    this.updateConnectionProgress(runId, 'probing', ['lan'])
    // LAN and P2P candidates are gathered inside one ICE attempt. The
    // linear Remote UI still needs a single active route, so advance the
    // visible cue if direct negotiation takes longer than a local probe.
    const timer = setTimeout(() => {
      if (this.context.connectionProgress?.runId === runId && this.context.connectionProgress.phase === 'probing') {
        this.updateConnectionProgress(runId, 'probing', ['p2p'])
      }
    }, DIRECT_LAN_PROGRESS_DISPLAY_MS)
    return () => clearTimeout(timer)
  }

  updateConnectionProgress(
    runId: number,
    phase: ConnectionProgressState['phase'],
    activeTransports?: ConnectionProgressState['activeTransports'],
  ): void {
    if (this.context.connectionProgress?.runId !== runId) return
    this.context.connectionProgress = {
      runId,
      targetDeviceId: this.context.connectionProgress.targetDeviceId,
      phase,
      ...(activeTransports === undefined ? {} : { activeTransports }),
    }
  }

  clearConnectionProgress(runId: number): void {
    if (this.context.connectionProgress?.runId === runId) this.context.connectionProgress = undefined
  }

  async authorizeHostPeer(serverDevice: ServerHostDevice, signal?: AbortSignal): Promise<TrustedPeer> {
    const descriptor = await this.context.server.deviceFor(serverDevice.deviceId, signal)
    signal?.throwIfAborted()
    assertAuthorizedHost(serverDevice, descriptor)
    const existing = this.context.identities.trustedPeer(descriptor.deviceId)
    if (existing !== undefined && existing.publicKey !== descriptor.identityKey) {
      throw new ClientModeError('PEER_IDENTITY_MISMATCH', 'The authorized Host identity key changed unexpectedly.')
    }
    if (existing !== undefined
      && existing.membershipId === descriptor.membershipId
      && existing.name === descriptor.name
      && existing.platform === descriptor.platform) {
      return existing
    }
    return this.context.identities.trustPeer({
      deviceId: descriptor.deviceId,
      name: descriptor.name,
      platform: descriptor.platform,
      publicKey: descriptor.identityKey,
      membershipId: descriptor.membershipId,
    })
  }
}
