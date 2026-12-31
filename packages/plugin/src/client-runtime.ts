import type { ServerResponse } from 'node:http'
import { attentionAckUnreadRequestSchema } from '@ds-harness-remote/protocol'
import type { RtcPeerConnectionFactory } from '@ds-harness-remote/webrtc'
import { ClientAttentionFollow } from './client-attention.js'
import { ClientAuthEnrollment } from './client-auth-enrollment.js'
import { remoteHostFeatures } from './client-capabilities.js'
import { ClientCodexStreams } from './client-codex-streams.js'
import { ClientConnectionPool } from './client-connection-pool.js'
import { ClientConnection } from './client-connection.js'
import { ClientControl } from './client-control.js'
import { ClientModelShareTransport, type ModelShareImageReader } from './client-model-share-transport.js'
import { ClientReconnect } from './client-reconnect.js'
import type {
  CodexLoopbackStream,
  ConnectedRemote,
  ConnectionProgressState,
  HostAuthorizationControl,
  HostConnectionHandle,
} from './client-runtime-contract.js'
import { ClientModeError, fail, shortId } from './client-runtime-contract.js'
import { ClientWorkspaceSession } from './client-workspace-session.js'
import type { ResolvedConfig } from './config.js'
import type { ControlResult } from './control-result.js'
import type { HostWebServerLike } from './control-route.js'
import { registerControlRoute } from './control-route.js'
import { DesktopWorkspaceDownload } from './desktop-workspace-download.js'
import type { HarnessMode } from './harness-target.js'
import type { IdentityStore } from './identity-store.js'
import type { SafeLogger } from './logging.js'
import { LoopbackPreview } from './loopback-preview.js'
import { RemoteSessionTools, type SessionToolOperation } from './remote-session-tools.js'
import { safeErrorCode } from './safe-error.js'
import type { AccountVerification, ClientServerApi, OAuthProvider } from './server-api.js'
import type { TypertGatewayLike } from './typert-gateway-contract.js'
import { TypertGatewaySwitch } from './typert-gateway-switch.js'
import type { WeriftFactoryOptions } from './werift-rtc.js'
import { loadNodeRtcFactory } from './werift-rtc.js'

export class ClientModeRuntime {
  private readonly workspaceDownload = new DesktopWorkspaceDownload(() => this.activeRemote())
  private readonly connection: ClientConnection
  private readonly pool: ClientConnectionPool
  private readonly auth: ClientAuthEnrollment
  private readonly modelShare: ClientModelShareTransport
  private readonly workspaceSession: ClientWorkspaceSession
  private readonly control: ClientControl
  private readonly codexStreamBridge: ClientCodexStreams
  private readonly gatewaySwitch: TypertGatewaySwitch
  private readonly attentionFollow: ClientAttentionFollow
  private readonly reconnect: ClientReconnect
  private readonly sessionTools = new RemoteSessionTools((hostId, signal, query) => this.withToolRemote(hostId, signal, query))

  private preview?: LoopbackPreview
  private started = false
  private connected?: ConnectedRemote
  private readonly codexStreams = new Map<string, CodexLoopbackStream>()
  private connectionProgress?: ConnectionProgressState
  private connectionProgressRun = 0
  private closed = false
  private sessionLifetime = new AbortController()
  private remoteLifetime = new AbortController()
  private selectionLifetime = new AbortController()
  private recoverable?: ConnectedRemote
  private recoveryGeneration = 0

  /** Read one local image for a borrowed call (injected by the plugin runtime). */
  modelShareImageReader?: ModelShareImageReader

  constructor(
    private readonly config: ResolvedConfig,
    private readonly identities: IdentityStore,
    private readonly server: ClientServerApi,
    typertGateway: TypertGatewayLike,
    private readonly logger: SafeLogger,
    private readonly host?: HostAuthorizationControl,
    private readonly rtcFactoryProvider: (options?: WeriftFactoryOptions) => Promise<RtcPeerConnectionFactory | undefined> = loadNodeRtcFactory,
  ) {
    const owner = this
    this.reconnect = new ClientReconnect(config.reconnect)
    this.gatewaySwitch = new TypertGatewaySwitch(typertGateway)
    this.attentionFollow = new ClientAttentionFollow(logger)

    this.connection = new ClientConnection({
      get connectionProgressRun() { return owner.connectionProgressRun },
      set connectionProgressRun(value) { owner.connectionProgressRun = value },
      get connectionProgress() { return owner.connectionProgress },
      set connectionProgress(value) { owner.connectionProgress = value },
      requireIdentity: () => owner.auth.requireIdentity(),
      get server() { return owner.server },
      get config() { return owner.config },
      get rtcFactoryProvider() { return owner.rtcFactoryProvider },
      get logger() { return owner.logger },
      get identities() { return owner.identities },
      beforeGatewayConnect: (gw, targetId, signal, opts) => owner.pool.beforeGatewayConnect(gw, targetId, signal, opts),
      onGatewayParallelConnections: (gw, supported) => owner.pool.onGatewayParallelConnections(gw, supported),
      bindDialProgress: (targetId, signal, attach, initialRunId) => owner.pool.bindDialProgress(targetId, signal, attach, initialRunId),
    })

    this.pool = new ClientConnectionPool({
      isClosed: () => owner.closed,
      sessionLifetimeSignal: () => owner.sessionLifetime.signal,
      identity: () => owner.auth.identity,
      ensureIdentity: () => owner.auth.ensureIdentity(),
      get connection() { return owner.connection },
      connect: (targetDeviceId, signal) => owner.connect(targetDeviceId, signal),
      connected: () => owner.connected,
      gatewayTargetDeviceId: () => owner.gatewaySwitch.status().target?.deviceId,
      get connectionProgressRun() { return owner.connectionProgressRun },
      set connectionProgressRun(value) { owner.connectionProgressRun = value },
      get connectionProgress() { return owner.connectionProgress },
      set connectionProgress(value) { owner.connectionProgress = value },
      noteClientAuthFailure: error => owner.auth.noteClientAuthFailure(error),
      onRemoteClose: (remote, error) => owner.handleRemoteClose(remote, error),
    })

    this.auth = new ClientAuthEnrollment({
      get config() { return owner.config },
      get identities() { return owner.identities },
      get server() { return owner.server },
      get logger() { return owner.logger },
      get host() { return owner.host },
      get connection() { return owner.connection },
      isStarted: () => owner.started,
      isClosed: () => owner.closed,
      remoteLifetimeSignal: () => owner.remoteLifetime.signal,
      status: () => owner.status(),
      resetGatewayStates: () => owner.pool.resetGatewayStates(),
      beginAuthorizationClear: () => {
        owner.sessionTools.invalidate()
        owner.abortSessionLifetime()
        const cleanup = Promise.allSettled([owner.leaveRemote(), owner.closeAllPooledConnections()])
        owner.workspaceSession.clearOpenedSessions()
        owner.workspaceSession.clearHistoryCaches()
        return cleanup
      },
    })

    this.modelShare = new ClientModelShareTransport({
      isClosed: () => owner.closed,
      sessionLifetimeSignal: () => owner.sessionLifetime.signal,
      identity: () => owner.auth.identity,
      get host() { return owner.host },
      get connection() { return owner.connection },
      get pool() { return owner.pool },
      receivedAgentShares: signal => owner.receivedAgentShares(signal),
      imageReader: () => owner.modelShareImageReader,
    })

    this.workspaceSession = new ClientWorkspaceSession({
      isClosed: () => owner.closed,
      connected: () => owner.connected,
      get gatewaySwitch() { return owner.gatewaySwitch },
      get host() { return owner.host },
      get logger() { return owner.logger },
      status: () => owner.status(),
      ensureConnected: (targetId, signal, isCurrent) => owner.ensureConnected(targetId, signal, isCurrent),
      assertRemoteCurrent: (remote, signal) => owner.assertRemoteCurrent(remote, signal),
      withToolRemote: (targetId, signal, query) => owner.withToolRemote(targetId, signal, query),
      setRecoverable: remote => { owner.recoverable = remote },
      clearClientAuthRequired: () => owner.auth.clearClientAuthRequired(),
    })

    this.codexStreamBridge = new ClientCodexStreams({
      activeRemote: () => owner.activeRemote(),
      get codexStreams() { return owner.codexStreams },
      get host() { return owner.host },
    })

    this.control = new ClientControl({
      detailedStatus: () => owner.detailedStatus(),
      activeBackend: () => owner.status().backend,
      devices: () => owner.devices(undefined, false),
      get server() { return owner.server },
      authorizeClientWithAccount: (...args) => owner.authorizeClientWithAccount(...args),
      startClientOAuthQrLogin: (...args) => owner.startClientOAuthQrLogin(...args),
      pollClientOAuthQrLogin: (...args) => owner.pollClientOAuthQrLogin(...args),
      activeRemote: () => owner.activeRemote(),
      get preview() { return owner.preview },
      set preview(value) { owner.preview = value },
      listRemoteDirectory: (...args) => owner.listRemoteDirectory(...args),
      listRemoteWorkspaces: (...args) => owner.listRemoteWorkspaces(...args),
      listCodexWorkspaces: (...args) => owner.listCodexWorkspaces(...args),
      openRemoteWorkspace: (...args) => owner.openRemoteWorkspace(...args),
      setCodexCommandLocale: locale => owner.workspaceSession.setCodexCommandLocale(locale),
      openCodexWorkspace: (...args) => owner.openCodexWorkspace(...args),
      createCodexWorkspace: (...args) => owner.createCodexWorkspace(...args),
      listCursorWorkspaces: (...args) => owner.listCursorWorkspaces(...args),
      openCursorWorkspace: (...args) => owner.openCursorWorkspace(...args),
      createCursorWorkspace: (...args) => owner.createCursorWorkspace(...args),
      consumeWorkspaceSelection: selection => owner.workspaceSession.consumeWorkspaceSelection(selection),
      ackAttentionUnread: payload => owner.ackAttentionUnread(payload),
      activeCodexRemote: () => owner.codexStreamBridge.activeCodexRemote(),
      requireLocalCodex: () => owner.codexStreamBridge.requireLocalCodex(),
      localCodexAvailable: () => owner.codexStreamBridge.localCodexAvailable(),
      pluginRoute: (route, body, signal) => owner.workspaceSession.pluginRoute(route, body, signal),
      openCodexStream: (...args) => owner.codexStreamBridge.openCodexStream(...args),
      nextCodexFrames: (...args) => owner.codexStreamBridge.nextCodexFrames(...args),
      closeCodexStream: (...args) => owner.codexStreamBridge.closeCodexStream(...args),
      get host() { return owner.host },
      setHostAuthorization: (...args) => owner.setHostAuthorization(...args),
      setMode: (...args) => owner.setMode(...args),
    })
  }

  // Test-compatibility accessors preserving direct observation of pool & virtual harness state.
  private get peerSlots() { return this.pool.peerSlots }
  private get remoteLeases() { return this.pool.remoteLeases }
  private get gatewayStates() { return this.pool.gatewayStates }
  private get poolIdleTimeoutMs() { return this.pool.poolIdleTimeoutMs }
  private set poolIdleTimeoutMs(value: number) { this.pool.poolIdleTimeoutMs = value }
  private get codexVirtual() { return this.workspaceSession.codexVirtual }
  private get cursorVirtual() { return this.workspaceSession.cursorVirtual }

  async start(): Promise<void> {
    if (this.closed) throw new Error('client remote-mode runtime is closed')
    this.started = true
    if (this.host?.hostStatus().pairingHostOnly) { this.gatewaySwitch.install(); return }
    const identity = await this.ensureIdentity()
    this.gatewaySwitch.install()
    this.logger.info('client remote-mode identity ready', { deviceId: shortId(identity.deviceId), fingerprint: identity.fingerprint })
    if (this.config.hostControl?.enabled !== false && this.host !== undefined && this.server.hasStoredAuthorization !== undefined) {
      try {
        if (await this.server.hasStoredAuthorization()) await this.authorizeHostByDefault()
      } catch (error) {
        this.logger.warn('automatic Host authorization failed', { code: safeErrorCode(error) })
      }
    }
  }

  setHostControlEnabled(enabled: boolean): void { this.config.hostControl = { enabled } }
  authorizeHostByDefault() { return this.auth.authorizeHostByDefault() }
  serveWorkspaceDownload(ticket: string, response: ServerResponse) { return this.workspaceDownload.serve(ticket, response) }
  acceptAgentShareInvite(code: string, signal?: AbortSignal) { return this.auth.acceptAgentShareInvite(code, signal) }
  receivedAgentShares(signal?: AbortSignal) { return this.auth.receivedAgentShares(signal) }
  deviceName(deviceId: string) { return this.auth.deviceName(deviceId) }
  devices(signal?: AbortSignal, includeShares = true) { return this.auth.devices(signal, includeShares) }
  createModelShareTransport(hostId: string, hostName: string) { return this.modelShare.createModelShareTransport(hostId, hostName) }
  modelShareConnection(hostId: string, includeDetails = false) { return this.modelShare.modelShareConnection(hostId, includeDetails) }
  openPluginStream(ctx: import('@deepseek-ai/cordis').Context, deviceId: string, packageName: string, endpoint: string, signal?: AbortSignal) {
    return this.modelShare.openPluginStream(ctx, deviceId, packageName, endpoint, signal)
  }
  authorizeClientWithAccount(email: string, password: string, verification?: AccountVerification) {
    return this.auth.authorizeClientWithAccount(email, password, verification)
  }
  startClientOAuthQrLogin(provider: OAuthProvider) { return this.auth.startClientOAuthQrLogin(provider) }
  pollClientOAuthQrLogin(qrId: string) { return this.auth.pollClientOAuthQrLogin(qrId) }
  clearClientAuthorization() { return this.auth.clearClientAuthorization() }
  setHostAuthorization(enabled: boolean) { return this.auth.setHostAuthorization(enabled) }
  syncIdentityIfStarted(options?: { reload?: boolean }) { return this.auth.syncIdentityIfStarted(options) }
  ensureIdentity(options?: { reload?: boolean }) { return this.auth.ensureIdentity(options) }
  listRemoteDirectory(targetDeviceId: string, path?: string, signal?: AbortSignal) { return this.workspaceSession.listRemoteDirectory(targetDeviceId, path, signal) }
  listRemoteWorkspaces(targetDeviceId: string, signal?: AbortSignal) { return this.workspaceSession.listRemoteWorkspaces(targetDeviceId, signal) }
  discoverToolWebServices(targetDeviceId: string, signal: AbortSignal) { return this.workspaceSession.discoverToolWebServices(targetDeviceId, signal) }
  discoverToolWorkspaces(targetDeviceId: string, signal: AbortSignal) { return this.workspaceSession.discoverToolWorkspaces(targetDeviceId, signal) }
  openRemoteWorkspace(targetDeviceId: string, path: string, signal?: AbortSignal, existingWorkspaceId?: string) {
    return this.workspaceSession.openRemoteWorkspace(targetDeviceId, path, signal, existingWorkspaceId)
  }
  listCodexWorkspaces(targetDeviceId: string, signal?: AbortSignal) { return this.workspaceSession.listCodexWorkspaces(targetDeviceId, signal) }
  openCodexWorkspace(targetDeviceId: string, workspaceId: string, signal?: AbortSignal) { return this.workspaceSession.openCodexWorkspace(targetDeviceId, workspaceId, signal) }
  createCodexWorkspace(targetDeviceId: string, path: string, signal?: AbortSignal) { return this.workspaceSession.createCodexWorkspace(targetDeviceId, path, signal) }
  listCursorWorkspaces(targetDeviceId: string, signal?: AbortSignal, backend = 'cursor') { return this.workspaceSession.listCursorWorkspaces(targetDeviceId, signal, backend) }
  openCursorWorkspace(targetDeviceId: string, workspaceId: string, signal?: AbortSignal, backend = 'cursor') {
    return this.workspaceSession.openCursorWorkspace(targetDeviceId, workspaceId, signal, backend)
  }
  createCursorWorkspace(targetDeviceId: string, path: string, signal?: AbortSignal, backend = 'cursor') {
    return this.workspaceSession.createCursorWorkspace(targetDeviceId, path, signal, backend)
  }

  registerControl(connection: HostConnectionHandle, webServer?: HostWebServerLike): () => Promise<void> {
    return registerControlRoute(connection, (ep, payload, sig) => this.handleControl(ep, payload, sig), webServer, undefined,
      (ticket, response) => this.serveWorkspaceDownload(ticket, response))
  }

  async handleControl(endpoint: string, payload: unknown, signal: AbortSignal): Promise<ControlResult<unknown>> {
    if (endpoint === 'workspace.download.ticket') {
      try {
        return { ok: true, value: this.workspaceDownload.issue(payload) }
      } catch (error) {
        return fail(error)
      }
    }
    return this.control.handleControl(endpoint, payload, signal)
  }

  runSessionTool(operation: SessionToolOperation, args: unknown, signal: AbortSignal): Promise<unknown> {
    this.auth.assertHostAuthorizationForDeviceDiscovery()
    if (this.closed) throw new ClientModeError('CANCELLED', 'The Remote runtime is closed.')
    return this.sessionTools.run(operation, args, signal)
  }

  status(): Record<string, unknown> {
    const targetStatus = this.gatewaySwitch.status()
    const identity = this.auth.identity
    const pendingSelection = this.workspaceSession.pendingWorkspaceSelection
    return {
      available: this.config.serverUrl !== undefined,
      identityReady: identity !== undefined,
      deviceId: identity?.deviceId,
      deviceName: identity?.name,
      serverUrl: this.config.serverUrl,
      ...targetStatus,
      connected: this.connected !== undefined,
      binaryWorkspaceDownload: this.connected?.features.binaryWorkspaceDownload === true,
      recoveryGeneration: this.recoveryGeneration,
      ...(this.auth.clientAuthRequired && !this.connected && targetStatus.mode === 'remote' ? { clientAuthRequired: true } : {}),
      transport: this.connected?.client.getStats().mode ?? 'Disconnected',
      connectedTargetDeviceId: this.connected?.target.deviceId,
      preferredTransports: this.config.forceRelay ? ['relay'] : ['lan', 'p2p', 'turn', 'relay'],
      ...(this.connectionProgress === undefined ? {} : {
        connectionProgress: {
          targetDeviceId: this.connectionProgress.targetDeviceId,
          phase: this.connectionProgress.phase,
          ...(this.connectionProgress.activeTransports === undefined ? {} : { activeTransports: [...this.connectionProgress.activeTransports] }),
        },
      }),
      remoteFeatures: this.connected?.features ?? remoteHostFeatures(),
      ...(this.attentionFollow.snapshot() === undefined ? {} : { attention: this.attentionFollow.snapshot() }),
      ...(pendingSelection === undefined ? {} : { workspaceSelection: { ...pendingSelection } }),
      backend: this.workspaceSession.activeBackend(),
      hostAuthorizationAvailable: this.host !== undefined,
      ...(this.host === undefined ? {} : { host: this.host.hostStatus() }),
    }
  }

  async setMode(mode: HarnessMode, targetDeviceId?: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (mode === 'local') {
      await this.leaveRemote()
      this.logger.info('Harness target switched', { mode: 'local' })
      return this.status()
    }
    if (targetDeviceId === undefined || targetDeviceId.length === 0) {
      throw new ClientModeError('INVALID_MESSAGE', 'A targetDeviceId is required for remote mode.')
    }
    signal = this.beginSelection(signal)
    const lifetime = this.remoteLifetime.signal
    const { remote: next, release } = await this.pool.acquireForegroundRemote(targetDeviceId, signal)
    let committed = false
    try {
      try {
        this.workspaceSession.assertRemoteCompatible(next)
      } catch (error) {
        this.connection.clearConnectionProgress(next.progressRunId)
        throw error
      }
      const previous = this.connected
      await this.closePreview()
      if (signal.aborted || lifetime.aborted || this.closed) {
        throw new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.')
      }
      this.commitForegroundRemote(next)
      committed = true
      this.workspaceSession.pendingWorkspaceSelection = undefined
      await this.closeCodexVirtual()
      this.assertRemoteCurrent(next, signal)
      await this.workspaceSession.closeCursorVirtual()
      this.assertRemoteCurrent(next, signal)
      this.workspaceSession.selectRemoteTarget(next)
      await this.codexStreamBridge.closeCodexStreams(previous?.client)
      if (previous !== undefined && previous !== next) await this.pool.unpinUiRemote(previous, true).catch(() => undefined)
      this.logger.info('Harness target switched', { mode: 'remote', targetDeviceId: shortId(next.target.deviceId) })
      return this.status()
    } finally {
      release(!committed)
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.started = false
    this.sessionTools.invalidate()
    this.abortSessionLifetime()
    this.server.close?.()
    try {
      await Promise.allSettled([this.leaveRemote(), this.closeAllPooledConnections()])
    } finally {
      this.workspaceSession.clearHistoryCaches()
      this.gatewaySwitch.restore()
    }
  }

  private commitForegroundRemote(next: ConnectedRemote): void {
    this.pool.pinUiRemote(next)
    this.connected = next
    this.attentionFollow.sync(next)
    this.connection.clearConnectionProgress(next.progressRunId)
  }

  private async connect(targetDeviceId: string, signal?: AbortSignal): Promise<ConnectedRemote> {
    const lifetime = this.remoteLifetime.signal
    const connectionSignal = signal === undefined ? lifetime : AbortSignal.any([lifetime, signal])
    return this.pool.acquirePeerRemote(targetDeviceId, connectionSignal, { foreground: true, leaseKind: 'tool' })
  }

  private closeAllPooledConnections() { return this.pool.closeAllPooledConnections() }
  private joinDial(...args: Parameters<ClientConnectionPool['joinDial']>) { return this.pool.joinDial(...args) }
  private bindDialProgress(...args: Parameters<ClientConnectionPool['bindDialProgress']>) { return this.pool.bindDialProgress(...args) }
  private closeCodexVirtual(invalidatePending = true) { return this.workspaceSession.closeCodexVirtual(invalidatePending) }
  private activeRemote() { return this.connected }

  private async closePreview(): Promise<void> {
    const preview = this.preview
    this.preview = undefined
    await preview?.close()
  }

  private async detailedStatus(): Promise<Record<string, unknown>> {
    const connected = this.connected
    const identity = this.auth.identity
    if (connected === undefined || identity === undefined) return this.status()
    const details = await connected.transport.connectionDetails()
    if (this.connected !== connected) return this.status()
    return {
      ...this.status(),
      network: {
        ...details,
        local: { deviceId: identity.deviceId, name: identity.name, platform: process.platform },
        remote: { deviceId: connected.target.deviceId, name: connected.target.name, platform: connected.target.platform },
      },
    }
  }

  private async withToolRemote<T>(
    targetDeviceId: string,
    signal: AbortSignal,
    query: (remote: ConnectedRemote, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    this.auth.assertHostAuthorizationForDeviceDiscovery()
    if (this.closed) throw new ClientModeError('CANCELLED', 'The Remote runtime is closed.')
    const activeSignal = AbortSignal.any([signal, this.sessionLifetime.signal])
    // Preserve compatibility with tests that inject `state.connected` directly without the pool.
    const injected = this.connected
    if (injected?.target.deviceId === targetDeviceId && !this.pool.remoteLeases.has(injected)) {
      this.assertRemoteCurrent(injected, activeSignal)
      const result = await query(injected, activeSignal)
      this.assertRemoteCurrent(injected, activeSignal)
      this.auth.assertHostAuthorizationForDeviceDiscovery()
      return result
    }
    const remote = await this.pool.acquirePeerRemote(targetDeviceId, activeSignal, { foreground: false, leaseKind: 'tool' })
    try {
      activeSignal.throwIfAborted()
      const result = await query(remote, activeSignal)
      activeSignal.throwIfAborted()
      this.auth.assertHostAuthorizationForDeviceDiscovery()
      return result
    } finally {
      this.pool.releaseToolLease(remote)
    }
  }

  private async ackAttentionUnread(payload: unknown): Promise<{ ok: true }> {
    const parsed = attentionAckUnreadRequestSchema.safeParse(payload)
    if (!parsed.success) throw new ClientModeError('INVALID_MESSAGE', 'Attention unread acknowledgement is invalid.')
    return this.attentionFollow.ackUnread(parsed.data.itemIds)
  }

  private async leaveRemote(): Promise<void> {
    this.auth.clearClientAuthRequired()
    this.beginSelection()
    this.remoteLifetime.abort(new ClientModeError('CANCELLED', 'The Remote connection was closed.'))
    this.remoteLifetime = new AbortController()
    const previous = this.connected
    this.connected = undefined
    this.attentionFollow.stop()
    this.connectionProgress = undefined
    this.workspaceSession.pendingWorkspaceSelection = undefined
    this.gatewaySwitch.selectLocal()
    const results = await Promise.allSettled([
      this.closeCodexVirtual(),
      this.workspaceSession.closeCursorVirtual(),
      this.closePreview(),
      this.codexStreamBridge.closeCodexStreams(previous?.client),
      previous === undefined ? undefined : this.pool.unpinUiRemote(previous, true),
    ])
    const failure = results.find(result => result.status === 'rejected')
    if (failure?.status === 'rejected') throw failure.reason
  }

  private async ensureConnected(targetDeviceId: string, signal?: AbortSignal, isCurrent?: () => boolean): Promise<ConnectedRemote> {
    const lifetime = this.remoteLifetime.signal
    if (this.connected?.target.deviceId === targetDeviceId) return this.connected
    signal = this.beginSelection(signal)
    const { remote: next, release } = await this.pool.acquireForegroundRemote(targetDeviceId, signal)
    let committed = false
    const assertCurrent = (): void => {
      signal?.throwIfAborted()
      if (this.closed || lifetime.aborted || isCurrent?.() === false) {
        throw new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.')
      }
    }
    try {
      try {
        assertCurrent()
        await this.closePreview()
        assertCurrent()
      } catch (error) {
        this.connection.clearConnectionProgress(next.progressRunId)
        throw error
      }
      const previous = this.connected
      this.commitForegroundRemote(next)
      committed = true
      if (previous !== undefined && previous !== next) await this.pool.unpinUiRemote(previous, true).catch(() => undefined)
      return next
    } finally {
      release(!committed)
    }
  }

  private assertRemoteCurrent(remote: ConnectedRemote, signal?: AbortSignal): void {
    signal?.throwIfAborted()
    if (this.closed || this.connected !== remote) {
      throw new ClientModeError('CANCELLED', 'The Remote workspace request was superseded or closed.')
    }
  }

  private beginSelection(signal?: AbortSignal): AbortSignal {
    this.reconnect.cancel()
    this.recoverable = undefined
    this.selectionLifetime.abort(new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.'))
    this.selectionLifetime = new AbortController()
    return AbortSignal.any([this.selectionLifetime.signal, this.remoteLifetime.signal, ...(signal === undefined ? [] : [signal])])
  }

  private abortSessionLifetime(): void {
    this.sessionLifetime.abort(new ClientModeError('CANCELLED', 'The Remote session was closed.'))
    if (!this.closed) this.sessionLifetime = new AbortController()
    this.pool.resetGatewayStates()
  }

  private handleRemoteClose(remote: ConnectedRemote, error?: Error): void {
    if (this.connected !== remote) return
    const recover = this.recoverable === remote
    this.recoverable = undefined
    this.connected = undefined
    this.attentionFollow.stop()
    if (this.connectionProgress?.targetDeviceId === remote.target.deviceId) this.connectionProgress = undefined
    this.workspaceSession.pendingWorkspaceSelection = undefined
    this.gatewaySwitch.disconnectRemote()
    const cleanup = Promise.allSettled([
      this.closePreview(),
      this.closeCodexVirtual(),
      this.workspaceSession.closeCursorVirtual(),
      this.codexStreamBridge.closeCodexStreams(remote.client),
      remote.client.close(),
    ])
    this.logger.warn('remote Harness transport closed', { targetDeviceId: shortId(remote.target.deviceId) })
    if (!this.closed && this.gatewaySwitch.status().mode === 'remote') this.auth.noteClientAuthFailure(error)
    if (!recover || this.closed) return
    this.reconnect.start(async signal => {
      await cleanup
      signal.throwIfAborted()
      const { remote: next, release } = await this.pool.acquireForegroundRemote(remote.target.deviceId, signal)
      let committed = false
      try {
        signal.throwIfAborted()
        this.workspaceSession.selectRemoteTarget(next)
        this.commitForegroundRemote(next)
        committed = true
        this.recoveryGeneration += 1
      } finally {
        release(!committed)
      }
    }, error)
  }
}

export { probeRemoteHostFeatures, remoteHostFeatures } from './client-capabilities.js'
export { ClientModeError } from './client-runtime-contract.js'
export type {
  HostAuthorizationControl,
  HostConnectionHandle,
  HostConnectionRpc,
  RemoteDeviceView,
  RemoteDirectoryEntry,
  RemoteDirectoryListing,
  RemoteHostFeatures,
  RemoteWorkspaceView,
} from './client-runtime-contract.js'
