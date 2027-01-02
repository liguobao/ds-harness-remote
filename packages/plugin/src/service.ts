import { agentShareRouter } from './agent-share.js'
import { PluginStreamPeer } from './plugin-stream.js'
import { ACP_FORK_MESSAGE_CAPABILITY, ACP_SESSION_TOOLS_CAPABILITY, MEMBER_RELAY_UPLOAD_CAPABILITY, REMOTE_SESSION_LIST_ARCHIVE_FILTER_CAPABILITY, REMOTE_SESSION_LIST_SCOPE_CAPABILITY, REMOTE_SESSION_LIST_PAGINATION_CAPABILITY, workspaceUploadRelayMaxCapability } from '@ds-harness-remote/protocol'
import { DshWebLanPeer } from './dsh-web-lan.js'
import { DshWebPeer, type DshWebRuntime } from './dsh-web-host.js'
import { HostAttentionTracker } from './attention-tracker.js'
import { publicAttentionSnapshot, type ClientAttentionSnapshot } from './client-attention.js'
import { DetachedApprovalBudget } from './detached-approval-budget.js'
import { SessionTransferHost, type TransferServices } from './session-transfer.js'
import { LanUploadHost } from './lan-upload.js'
import { HostPairing } from './host-pairing.js'
import type { HostPairingView } from './pairing-contract.js'
import { WorkspaceGitHost } from './workspace-git.js'
import { WorkspaceTurnDiffStore } from './workspace-turn-diff.js'
import { WorkspaceUploadHost } from './workspace-upload.js'
import { WorkspaceUploadBudget } from './workspace-upload-budget.js'
import {
  resolveSessionWorkspaceTarget, workspaceUploadRootResolver,
  type WorkspaceTargetResolver,
} from './workspace-upload-authority.js'
import { ExecHostWorkspaceClient, type ExecHostRegistryLike } from './exec-host-workspace.js'
import { LoopbackHost } from './loopback-host.js'
import { TerminalPolicy } from './terminal-policy.js'
import { createEvent, REMOTE_SESSION_EVENTS_CAPABILITY, type RemoteWorkspaceTypeDescription } from '@ds-harness-remote/protocol'
import { ConnectionController } from './connection-controller.js'
import { BOT_ENDPOINT } from './plugin-http-policy.js'
import { RemoteRpcPolicy, type RemoteRpcCatalog, type RemoteRpcPlugin } from './remote-rpc-plugins.js'
import { clampStartupConnectDelayMs, type ResolvedConfig } from './config.js'
import type { HostIdentity, IdentityStore } from './identity-store.js'
import {
  harnessSessionGeneration,
  isLiveSessionEventsHarnessVersion,
  readHarnessDistributionVersion,
} from './harness-version.js'
import type { SafeLogger } from './logging.js'
import { safeErrorCode } from './safe-error.js'
import type { ModelShareHost } from './model-share/host.js'
import { RpcRouter } from './rpc-router.js'
import {
  HostServerApi,
  ServerApiError,
  type AccountVerification,
  type DeviceAuthorization,
  type OwnedRoleSource,
  type OAuthProvider,
  type OAuthProviderInfo,
  type OAuthQrPollResult,
  type OAuthQrSession,
} from './server-api.js'
import { HostServerConnection } from './server-connection.js'
import { ServerCredentialStore, type AuthorizationReset } from './server-credentials.js'
import type { MessageFileAttachment } from './message-file-attachment.js'
import {
  dispatchCommandForHost, HarnessRemoteBridge,
  type ScheduleCreateService, type WorkspaceFileScopeService,
} from './harness-remote-bridge.js'
import { HostSessionListCache, readArchivedSessionIdsSafe, type ReadArchivedSessionIds } from './session-list-cache.js'
import { readCompactionConfirmation, RemoteCompactionOperations } from './remote-compaction-operations.js'
import type { PluginRouteDispatcher } from './plugin-route-bridge.js'
import { PluginRouteBridge } from './plugin-route-bridge.js'
import { guardWorktreeRoute } from './worktree-route-guard.js'
import type { LocalTypertGateway } from './typert-gateway-contract.js'
import { loadNodeRtcFactory } from './werift-rtc.js'
import { acpBackendLabel } from './acp/virtual-catalog.js'
import { attachEncodedPublish } from './encoded-message.js'
import type { AuthenticatedPeerChannel } from './types.js'
import { CodexRemoteDomain } from './codex/domain.js'
import { AcpGateway, StdioAcpAdapter } from './acp.js'
import type { CodexPeerBridge, PublishCodexFrame } from './codex/peer-bridge.js'
import { AcpRemoteGateway } from './acp/gateway.js'
import { BackendProbeCache } from './acp/backend-probe-cache.js'
import { AcpWorkspaceStore } from './acp/workspace-store.js'
import type { AcpPeerBridge, PublishAcpFrame } from './acp/peer-bridge.js'
import { RpcError, workspaceFileFailure } from './safe-error.js'
import { CodexWorkspaceBridge, CodexWorkspaceState, type RemoteTerminalSpawner } from './codex-workspace-bridge.js'
import { HiveHost } from './hive/host.js'
import { CodexSubmissions } from './hive/codex-submissions.js'
import type { HiveChange } from './hive/settings.js'
import { UsageQuotaHost } from './usage-quota.js'

export interface HostConnectedClient {
  deviceId: string
  name: string
  platform?: string
  mode?: 'LAN' | 'P2P' | 'TURN' | 'Relay'
}

export interface HostRemoteStatus {
  deviceId?: string
  configured: boolean
  online: boolean
  reconnecting: boolean
  recoveryExpiresAt?: number
  lastActiveAt?: number
  error?: string
  account?: string
  authorized: boolean
  accountRequired: boolean
  pairingHostOnly?: boolean
  connectedClients: HostConnectedClient[]
}

const CODEX_STARTUP_GRACE_MS = 1_500

export class HostPluginRuntime {
  createAgentShareInvite(signal?: AbortSignal) {
    if (this.closed || !this.serverApi) throw new Error('Host unavailable')
    return this.serverApi.createAgentShareInvite(signal)
  }

  createdAgentShares(signal?: AbortSignal) {
    if (this.closed || !this.serverApi) throw new Error('Host unavailable')
    return this.serverApi.agentShares(signal)
  }

  registerPluginStream(ctx: import('@deepseek-ai/cordis').Context, endpoint: string, handler: import('../public.js').PluginStreamHandler) {
    if (!this.rpcCatalog) throw new Error('Plugin streams unavailable')
    return this.rpcCatalog.register(ctx, endpoint, handler)
  }

  readonly connections: ConnectionController
  private readonly terminalOwners = new Map<string, string>()
  private readonly uploadBudget = new WorkspaceUploadBudget()
  private readonly loopbackHosts = new Set<LoopbackHost>()
  private readonly codexSubmissions = new CodexSubmissions()
  private readonly hivePeers = new Map<(enabled: boolean) => void, () => HiveHost | undefined>()
  private terminalEnabled: boolean
  private loopbackPorts: readonly number[]
  private remoteRpcAllowlist: RemoteRpcPolicy
  private readonly webServicePolicies = new Map<number, AbortController>()
  private identity?: HostIdentity
  private readonly serverApi?: HostServerApi
  private serverConnection?: HostServerConnection
  private harnessVersion?: string
  private pairing?: HostPairing
  private startFlight?: Promise<void>
  private closed = false
  private readonly detachedApprovalBudget = new DetachedApprovalBudget()
  private readonly turnDiffGitHost: WorkspaceGitHost
  private readonly turnDiff: WorkspaceTurnDiffStore
  private readonly attention: HostAttentionTracker
  private readonly sessionListCache?: HostSessionListCache
  private readonly execHostWorkspace?: ExecHostWorkspaceClient
  private readonly probeCache: BackendProbeCache
  private readonly readArchivedSessionIds: ReadArchivedSessionIds
  private readonly codex: CodexRemoteDomain
  private readonly acp: AcpRemoteGateway
  private readonly usageQuota: UsageQuotaHost
  private acpStartImmediate?: ReturnType<typeof setImmediate>
  private readonly codexWorkspaceState = new CodexWorkspaceState(key => TerminalPolicy.releaseOwner(this.terminalOwners, key))
  /**
   * Host-wide async compaction registry. It deliberately lives on the runtime,
   * not on a connection: disconnecting a client must not abort a compaction.
   */
  private readonly compactionOperations: RemoteCompactionOperations
  private localCodexPeer?: CodexPeerBridge
  private localCodexPublish: PublishCodexFrame = async () => undefined
  private localAcpPeer?: AcpPeerBridge
  private localAcpPublish: PublishAcpFrame = async () => undefined
  private warnedMissingHostApi = false

  private workspaceTargetResolver(
    gateway: LocalTypertGateway | undefined,
    codex: (threadId: string) => Promise<string | undefined>,
    acp: (publicId: string, signal?: AbortSignal) => string | Promise<string | undefined>,
  ): WorkspaceTargetResolver {
    return resolveSessionWorkspaceTarget(
      gateway,
      () => harnessSessionGeneration(this.harnessVersion) === 'v3',
      codex,
      acp,
      () => workspaceFileFailure('WORKSPACE_UNAVAILABLE', 'The session workspace is unavailable.', 'authority-unavailable'),
      this.sessionListCache === undefined
        ? undefined
        : (sessionId, signal) => this.sessionListCache!.resolveWorkspaceRoot(sessionId, signal),
      (sessionId, signal) => {
        const scopes = this.resolveWorkspaceFileScopes?.()
        return scopes === undefined ? Promise.resolve(undefined) : scopes.scopeOf(sessionId, signal)
      },
    )
  }

  constructor(
    private readonly config: ResolvedConfig,
    private readonly identities: IdentityStore,
    private readonly logger: SafeLogger,
    private readonly localGateway?: LocalTypertGateway,
    /** Retain positional constructor compatibility for downstream callers. */
    _reserved?: undefined,
    /** PTY-backed terminal provider from the Host `subprocess` service, when present. */
    private readonly terminalSpawner?: RemoteTerminalSpawner,
    private readonly pluginRoutes?: (peer?: unknown) => PluginRouteDispatcher | undefined,
    /** Host `schedule` service; absent on Hosts whose composition omits reminders. */
    private readonly schedule?: ScheduleCreateService,
    transferServices?: () => TransferServices,
    resolveDshWeb?: () => DshWebRuntime | undefined,
    private readonly codexStartupGraceMs: number = CODEX_STARTUP_GRACE_MS,
    attachmentHostPath?: (ref: MessageFileAttachment) => string | undefined,
    // Lending factory. Resolved lazily so a Host without the `llm` service
    // simply lends nothing instead of failing to start.
    private readonly modelShareFactory?: (deviceId: string, localHostId?: string) => ModelShareHost | undefined,
    readArchivedSessionIds?: ReadArchivedSessionIds,
    remoteSettingsEntryId?: string,
    private readonly rpcCatalog?: RemoteRpcCatalog,
    /** Lazily reads DSH 0.4 `workspaceFiles`; absent on older Hosts or compositions without it. */
    private readonly resolveWorkspaceFileScopes?: () => WorkspaceFileScopeService | undefined,
    /** Lazily reads DSH 0.4 `execHosts`; absent on older Hosts or compositions without it. */
    private readonly resolveExecHosts?: () => ExecHostRegistryLike | undefined,
  ) {
    this.execHostWorkspace = resolveExecHosts === undefined
      ? undefined
      : new ExecHostWorkspaceClient(resolveExecHosts)
    this.terminalEnabled = config.terminal.enabled
    this.loopbackPorts = [...config.loopback.ports]
    this.remoteRpcAllowlist = new RemoteRpcPolicy(config.remoteRpcAllowlist, config.remoteRpcPluginGrants, rpcCatalog, config.dsBotEnabled, config.agentShareEnabled)
    for (const port of this.loopbackPorts) this.webServicePolicies.set(port, new AbortController())
    this.readArchivedSessionIds = () => (
      readArchivedSessionIdsSafe(readArchivedSessionIds)
      ?? readArchivedSessionIdsSafe(() => transferServices?.().workspaces?.archivedSessionIds)
    )
    this.sessionListCache = localGateway?.supportsCarrier === true
      ? new HostSessionListCache(localGateway, {
          readArchivedSessionIds: this.readArchivedSessionIds,
          readWorkspaceRegistry: () => transferServices?.().workspaces,
        })
      : undefined
    const lookupHarnessSessionRoot = this.sessionListCache === undefined
      ? undefined
      : (sessionId: string, signal: AbortSignal) => this.sessionListCache!.resolveWorkspaceRoot(sessionId, signal)
    this.turnDiffGitHost = new WorkspaceGitHost(this.workspaceTargetResolver(
      localGateway,
      threadId => this.codex.resolveThreadWorkspaceForHost(threadId),
      (sessionId, signal) => this.acp.resolveSessionWorkspaceForHost(sessionId, signal),
    ), { execHostWorkspace: this.execHostWorkspace })
    this.turnDiff = new WorkspaceTurnDiffStore((sessionId, signal) =>
      this.turnDiffGitHost.inspectSessionRepo(sessionId, signal))
    this.attention = new HostAttentionTracker({
      localGateway,
      onDigest: digest => this.serverConnection?.publishAttentionDigest(digest),
      onHarnessSessionCatalogChanged: () => this.sessionListCache?.invalidate(),
      onHarnessSessionWorkspaceRoot: (sessionId, cwd) => this.sessionListCache?.recordWorkspaceRoot(sessionId, cwd),
      onHarnessSessionRemoved: sessionId => this.sessionListCache?.invalidate({ removedSessionId: sessionId }),
      logger,
      turnDiff: this.turnDiff,
    })
    this.probeCache = BackendProbeCache.inDirectory(identities?.directory)
    this.codex = new CodexRemoteDomain(
      config.codex,
      logger,
      undefined,
      undefined,
      undefined,
      undefined,
      config.detachedApprovalGraceSec,
      this.attention,
      this.detachedApprovalBudget,
      this.turnDiff,
      this.probeCache,
    )
    this.codex.setGoOwnerWatch(config.hive?.enabled === true && config.hive.goOwnerWatch)
    this.acp = new AcpRemoteGateway(
      config.acp ?? { enabled: false, backends: [] },
      logger,
      undefined,
      undefined,
      () => this.terminalEnabled,
      this.terminalSpawner,
      AcpWorkspaceStore.inDirectory(identities?.directory),
      config.detachedApprovalGraceSec,
      this.attention,
      this.detachedApprovalBudget,
      this.turnDiff,
      this.probeCache,
    )
    this.usageQuota = new UsageQuotaHost({
      isCodexEnabled: () => this.codex.isEnabled(),
      readCodexRateLimits: () => this.codex.readRateLimits(),
      isClaudeEnabled: () => this.acp.enabledBackends().includes('claude'),
      localGateway,
      harnessVersion: () => this.harnessVersion,
      logger,
    })
    // Each operation runs on its own owner Peer minted from the Host gateway,
    // so its lifetime is independent of the client connection that submitted it.
    this.compactionOperations = new RemoteCompactionOperations(async (sessionId, signal) => {
      const gateway = this.localGateway?.createPeer?.() ?? this.localGateway
      if (gateway === undefined) throw new RpcError('HARNESS_UNAVAILABLE', 'The Host Harness gateway is unavailable.')
      this.sessionListCache?.invalidate()
      try {
        return await dispatchCommandForHost(
          gateway,
          { args: { agentId: sessionId, line: '/compact' } },
          signal,
          this.harnessVersion,
        )
      } finally {
        this.sessionListCache?.invalidate()
        await gateway.dispose?.()
      }
    }, {
      logger,
      // `commands/execute` stops waiting on abort while the compaction handler
      // keeps running, so lifecycle confirmation comes from the Session log.
      confirm: async (sessionId, acceptedAt, commandId) => {
        const gateway = this.localGateway?.createPeer?.() ?? this.localGateway
        if (gateway === undefined) return { kind: 'unknown' }
        try {
          const result = await gateway.dispatch('session/events', {
            args: { request: { address: { kind: 'session', sessionId }, maxMessages: 128 } },
          }, AbortSignal.timeout(5_000))
          const confirmation = readCompactionConfirmation(result, acceptedAt, commandId)
          if (confirmation.kind === 'finished') this.sessionListCache?.invalidate()
          return confirmation
        } catch {
          return { kind: 'unknown' }
        } finally {
          await gateway.dispose?.()
        }
      },
    })
    const sessionTransfer = transferServices && new SessionTransferHost(transferServices, () => this.sessionListCache?.invalidate())
    this.connections = new ConnectionController(this.identities, (context, send) => {
      if (context.share) {
        return agentShareRouter(context.share, this.rpcCatalog && this.identity
          ? new PluginStreamPeer(this.rpcCatalog, () => this.remoteRpcAllowlist,
            this.identity.deviceId, context.peerDeviceId, frame => send(createEvent('plugin.stream.frame', frame)),
            context.share.valid)
          : undefined)
      }
      let hive: HiveHost | undefined
      const codex = this.codex.createPeer(context, attachEncodedPublish(
        async (event, data) => {
          if (!hive?.consume(data)) await send(createEvent(event, data))
        },
        async (_event, data, preEncoded) => {
          if (!hive?.consume(data)) await send(preEncoded.message, preEncoded.bytes)
        },
      ))
      const cursor = this.acp.createPeer(context, attachEncodedPublish(
        async (event, data) => {
          if ('streamId' in data && hive?.consumeAcp(data)) return
          await send(createEvent(event, data))
        },
        async (_event, data, preEncoded) => {
          if ('streamId' in data && hive?.consumeAcp(data)) return
          await send(preEncoded.message, preEncoded.bytes)
        },
      ))
      const peerGateway = this.localGateway?.createPeer?.() ?? this.localGateway
      const uploadDispatcher = this.pluginRoutes?.(peerGateway?.peer)
      const uploadBridge = uploadDispatcher === undefined ? undefined : new PluginRouteBridge(uploadDispatcher, this.logger)
      const catalog = this.rpcCatalog
      const botAllowed = () => this.remoteRpcAllowlist.allowsHttp('ds-bot', BOT_ENDPOINT)
      const harnessRemote = peerGateway?.supportsCarrier === true
        ? new HarnessRemoteBridge(
            peerGateway,
            attachEncodedPublish(
              (event, data) => send(createEvent(event, data)),
              (_event, _data, preEncoded) => send(preEncoded.message, preEncoded.bytes),
            ),
            this.logger,
            this.harnessVersion,
            new TerminalPolicy(() => this.terminalEnabled, context.peerDeviceId, this.terminalOwners),
            new CodexWorkspaceBridge(
              threadId => this.codex.resolveThreadWorkspace(context.connectionId, threadId),
              () => this.terminalEnabled,
              this.codexWorkspaceState,
              this.terminalSpawner,
              () => this.codex.hasWorkspacePeer(context.connectionId),
            ),
            workspaceUploadRootResolver(
              peerGateway,
              () => harnessSessionGeneration(this.harnessVersion) === 'v3',
              threadId => this.codex.resolveThreadWorkspace(context.connectionId, threadId),
              (sessionId, signal) => this.acp.resolveUploadWorkspace(context.connectionId, sessionId, signal),
              lookupHarnessSessionRoot,
            ),
            this.schedule,
            uploadBridge === undefined ? undefined : body => uploadBridge.call({ route: 'api/session/uploadFileBinary', body }, true),
            attachmentHostPath,
            this.attention.createHarnessBridgeObserver(),
            this.sessionListCache,
            this.turnDiff,
            { mode: context.transportMode, member: context.memberRelayUpload, maxUploadBytes: context.maxUploadBytes },
            this.readArchivedSessionIds,
            undefined,
            () => this.remoteRpcAllowlist,
            remoteSettingsEntryId,
            botAllowed,
            this.resolveWorkspaceFileScopes,
          )
        : undefined
      if (codex && harnessRemote && peerGateway) {
        const dsh = harnessSessionGeneration(this.harnessVersion) === 'v3' ? { bridge: harnessRemote, gateway: peerGateway } : undefined
        const toggle = (enabled: boolean) => {
          if (enabled === Boolean(hive)) {
            hive?.setGoOwnerWatch(this.config.hive?.goOwnerWatch === true)
            return
          }
          hive = enabled ? new HiveHost(codex, () => this.codex.isAvailable(), cursor, () => this.acp.availableBackends(), dsh,
            () => this.codex.hiveWorkspaceRoots(context.connectionId), this.codexSubmissions, context.peerDeviceId, this.config.hive?.goOwnerWatch) : undefined
          harnessRemote.setHive(hive)
        }
        this.hivePeers.set(toggle, () => hive)
        harnessRemote.onDispose(() => this.hivePeers.delete(toggle))
        toggle(this.config.hive?.enabled === true)
      }
      // The dispatcher must resolve inside the callback: the DSH connection
      // service (and its shared fetch handler) may become ready after this
      // plugin is activated.
      const dispatcher = this.pluginRoutes?.(peerGateway?.peer)
      const localDsBotCall = peerGateway?.supportsCarrier === true
        ? async (endpoint: string, payload: Record<string, unknown> | null, signal: AbortSignal) => {
            const rpc = await peerGateway.dispatch('dsBot/call', {
              args: { endpoint, payload: payload ?? {} },
            }, signal)
            return rpc.ok
              ? { ok: true as const, value: rpc.value }
              : { ok: false as const, code: rpc.error.code }
          }
        : undefined
      const pluginRoute = dispatcher === undefined ? undefined : new PluginRouteBridge(
        dispatcher,
        this.logger,
        (route, body, result) => this.attention.observeBotResponse(route, body, result),
        localDsBotCall,
        (body, signal) => guardWorktreeRoute(peerGateway, body, signal),
        catalog && ((body, signal) => catalog.dispatch(body, peerGateway?.peer,
          () => this.remoteRpcAllowlist.allowsHttp(body.packageName, body.endpoint), signal)),
        botAllowed,
      )
      const workspaceUpload = new WorkspaceUploadHost(this.workspaceTargetResolver(
          peerGateway,
          threadId => this.codex.resolveThreadWorkspace(context.connectionId, threadId),
          (sessionId, signal) => this.acp.resolveUploadWorkspace(context.connectionId, sessionId, signal),
        ), undefined, context.transportMode, Date.now, this.uploadBudget, context.memberRelayUpload, context.maxUploadBytes,
        this.execHostWorkspace)
      const workspaceGit = new WorkspaceGitHost(this.workspaceTargetResolver(
        peerGateway,
        threadId => this.codex.resolveThreadWorkspace(context.connectionId, threadId),
        (sessionId, signal) => this.acp.resolveUploadWorkspace(context.connectionId, sessionId, signal),
      ), { turnDiffStore: this.turnDiff, execHostWorkspace: this.execHostWorkspace })
      const lanUpload = context.peerIdentityKey && context.transportMode ? new LanUploadHost(workspaceUpload, {
        connectionId: context.connectionId, peerIdentityKey: context.peerIdentityKey,
        identity: () => this.currentIdentity(), mode: context.transportMode,
      }) : undefined
      return new RpcRouter(
        undefined,
        this.logger,
        undefined,
        harnessRemote,
        () => this.transportCapabilities(peerGateway, context.memberRelayUpload?.(), context.maxUploadBytes?.()),
        codex,
        cursor,
        // Handles and their lifetime belong to this connection; only policy is shared.
        this.createLoopbackHost(),
        () => this.hostWorkspaceTypes(),
        pluginRoute,
        workspaceUpload,
        {
          operations: this.compactionOperations,
          owner: { deviceId: context.peerDeviceId, connectionId: context.connectionId },
        },
        lanUpload,
        context.createTransportUpgradeHost?.(send),
        sessionTransfer?.peer(context.peerDeviceId),
        this.serverApi ? new DshWebPeer(this.serverApi, {
          clientDeviceId: context.peerDeviceId,
          connectionId: context.connectionId,
        }, resolveDshWeb ?? (() => undefined), port => this.webServicePolicies.get(port)?.signal) : undefined,
        resolveDshWeb && context.transportMode && context.lanWebAddress
          ? new DshWebLanPeer(resolveDshWeb, context.transportMode, context.lanWebAddress) : undefined,
        context.sameLinkIpv6Endpoints,
        workspaceGit,
        this.attention.createPeerRoute(
          context.connectionId,
          event => send(createEvent('attention.follow.event', event)),
        ),
        context.enableLargeSecureMessages,
        this.modelShareFactory?.(context.peerDeviceId, this.identity?.deviceId),
        catalog && this.identity ? new PluginStreamPeer(catalog, () => this.remoteRpcAllowlist,
          this.identity.deviceId, context.peerDeviceId, frame => send(createEvent('plugin.stream.frame', frame)),
          () => !!context.peerIdentityKey && this.identities.isTrusted(context.peerDeviceId, context.peerIdentityKey)) : undefined,
        this.usageQuota,
      )
    }, this.logger)
    if (config.serverUrl !== undefined) {
      this.serverApi = new HostServerApi(config.serverUrl, new ServerCredentialStore(identities.directory), fetch, 'host', config.httpServerAllowlist)
    }
  }

  listHiveRooms() {
    return Array.from(this.hivePeers.values()).flatMap(current => current()?.settingsRooms() ?? [])
  }

  async applyHiveChange(target: HiveChange): Promise<boolean> {
    for (const current of this.hivePeers.values()) {
      const change = current()?.applySettingsChange(target)
      if (change) {
        await change
        return true
      }
    }
    return false
  }

  setHiveConfig(config: NonNullable<ResolvedConfig['hive']>): void {
    this.config.hive = config
    this.codex.setGoOwnerWatch(config.enabled && config.goOwnerWatch)
    for (const toggle of this.hivePeers.keys()) toggle(config.enabled)
  }

  setTerminalEnabled(enabled: boolean): void {
    this.terminalEnabled = enabled
  }

  pluginHttpOwner(endpoint: string): string | { kind: 'builtin' } | undefined {
    const resolved = this.rpcCatalog?.resolveHttp(endpoint)
    if (!resolved || resolved.kind === 'none') return undefined
    if (resolved.kind === 'builtin') return { kind: 'builtin' }
    return resolved.kind === 'forwardable' ? resolved.packageName : ''
  }

  remoteRpcPlugins(): RemoteRpcPlugin[] {
    return this.rpcCatalog?.list() ?? []
  }

  setRemoteRpcAllowlist(endpoints: readonly string[], grants: RemoteRpcPlugin[] = [], dsBotEnabled = this.config.dsBotEnabled, agentShareEnabled = this.config.agentShareEnabled): void {
    this.config.remoteRpcAllowlist = [...endpoints]
    this.config.remoteRpcPluginGrants = grants
    this.config.dsBotEnabled = dsBotEnabled
    this.config.agentShareEnabled = agentShareEnabled
    this.remoteRpcAllowlist = new RemoteRpcPolicy(endpoints, grants, this.rpcCatalog, dsBotEnabled, agentShareEnabled)
    this.rpcCatalog?.revalidateStreams()
  }

  setLoopbackPorts(ports: readonly number[]): void {
    this.loopbackPorts = [...ports]
    for (const [port, policy] of this.webServicePolicies) {
      if (!this.loopbackPorts.includes(port)) {
        this.webServicePolicies.delete(port)
        policy.abort()
      }
    }
    for (const port of this.loopbackPorts) {
      if (!this.webServicePolicies.has(port)) this.webServicePolicies.set(port, new AbortController())
    }
    for (const loopback of this.loopbackHosts) loopback.setPorts(this.loopbackPorts)
  }

  private backendUpdate: Promise<void> = Promise.resolve()

  setAgentBackends(config: ResolvedConfig): Promise<void> {
    const update = this.backendUpdate.catch(() => undefined).then(async () => {
      if (this.closed) throw new Error('remote runtime is closed')
      const codexChanged = JSON.stringify(this.config.codex) !== JSON.stringify(config.codex)
      await Promise.all([this.codex.reconfigure(config.codex), this.acp.reconfigure(config.acp ?? { enabled: false, backends: [] })])
      if (codexChanged) await this.codexWorkspaceState.dispose()
      this.config.codex = config.codex
      this.usageQuota.invalidate()
    })
    this.backendUpdate = update
    return update
  }

  private createLoopbackHost(): LoopbackHost {
    let loopback: LoopbackHost
    loopback = new LoopbackHost(() => this.loopbackPorts, () => this.loopbackHosts.delete(loopback))
    this.loopbackHosts.add(loopback)
    return loopback
  }

  start(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('remote runtime is closed'))
    if (this.startFlight !== undefined) return this.startFlight
    const flight = this.startInternal().catch(error => {
      if (this.startFlight === flight) this.startFlight = undefined
      throw error
    })
    this.startFlight = flight
    return flight
  }

  private async startInternal(): Promise<void> {
    if (this.closed) throw new Error('remote runtime is closed')
    this.identity = await this.identities.loadOrCreate(this.config.deviceName)
    if (this.closed) return
    this.serverApi?.bindIdentity(this.identity)
    await this.serverApi?.loadStoredPolicy()
    if (this.closed) return
    this.logger.info('host identity ready', {
      deviceId: shortId(this.identity.deviceId),
      fingerprint: this.identity.fingerprint,
      server: this.config.serverUrl ?? 'not configured',
    })
    let attentionHarnessVersion = this.harnessVersion
    if (this.serverApi !== undefined) {
      this.harnessVersion = await this.readHarnessVersion()
      if (this.closed) return
      attentionHarnessVersion = this.harnessVersion
      this.serverApi.setHarnessVersion(this.harnessVersion)
      this.initializePairing()
      this.serverConnection = this.createServerConnection(this.identity)
      if (this.config.hostControl?.enabled !== false) {
        this.serverConnection.start({ delayMs: this.startupConnectDelayMs() })
      } else if (this.serverApi.pairingHostOnly()) {
        this.logger.info('pairing host-only policy overrides disabled hostControl; starting server control connection')
        this.serverConnection.start({ delayMs: this.startupConnectDelayMs() })
      } else {
        this.logger.info('host control disabled; skipping server control connection')
      }
    } else if (this.localGateway?.supportsCarrier === true && attentionHarnessVersion === undefined) {
      attentionHarnessVersion = await readHarnessDistributionVersion()
      if (this.closed) return
    }
    this.attention.start(attentionHarnessVersion)
    this.attention.startBotFeed()
    const timedOut = await waitForStartupGrace(
      () => (this.closed ? Promise.resolve() : this.codex.start()),
      this.codexStartupGraceMs,
    )
    if (this.closed) return
    if (timedOut) {
      this.logger.info('Codex initialization continuing in background after startup grace')
    }
    if (!this.closed) {
      if (this.acpStartImmediate !== undefined) clearImmediate(this.acpStartImmediate)
      this.acpStartImmediate = setImmediate(() => {
        this.acpStartImmediate = undefined
        if (this.closed) return
        void this.acp.start().catch(() => {
          this.logger.warn('ACP background initialization failed', { code: 'ACP_START_FAILED' })
        })
      })
    }
  }

  attentionTracker(): HostAttentionTracker {
    return this.attention
  }

  /** Loopback-safe local Host inbox for Desktop notifications. */
  localAttentionSnapshot(): ClientAttentionSnapshot | undefined {
    if (this.closed) return undefined
    const hostId = this.identity?.deviceId
    if (hostId === undefined || hostId.length === 0) return undefined
    return publicAttentionSnapshot(hostId, this.attention.list())
  }

  ackLocalAttentionUnread(itemIds: readonly string[]): { ok: true } {
    this.attention.ackUnread(itemIds)
    return { ok: true }
  }

  currentIdentity(): HostIdentity {
    if (this.identity === undefined) throw new Error('remote runtime has not started')
    return this.identity
  }

  acceptAuthenticatedPeer(channel: AuthenticatedPeerChannel): Promise<void> {
    this.currentIdentity()
    this.codex.tryRecoverOnDemand()
    this.acp.tryRecoverOnDemand()
    return this.connections.accept(channel)
  }

  hostStatus(): HostRemoteStatus {
    const error = this.serverConnection?.lastError()
    const authorization = this.serverApi?.currentAuthorization()
    return {
      ...(this.identity === undefined ? {} : { deviceId: this.identity.deviceId }),
      configured: this.serverApi !== undefined,
      online: this.serverConnection?.isOnline() ?? false,
      reconnecting: this.serverConnection?.isReconnecting() ?? false,
      recoveryExpiresAt: this.serverConnection?.recoveryExpiresAt(),
      ...(this.serverConnection?.lastActivity() === undefined
        ? {}
        : { lastActiveAt: this.serverConnection.lastActivity() }),
      ...(error === undefined ? {} : { error }),
      ...(authorization?.account === undefined ? {} : { account: authorization.account }),
      authorized: authorization !== undefined,
      pairingHostOnly: this.serverApi?.pairingHostOnly() ?? false,
      accountRequired: error === 'ACCOUNT_AUTH_REQUIRED' || error === 'AUTH_REQUIRED' || error === 'AUTH_INVALID' || error === 'TOKEN_EXPIRED' || error === 'DEVICE_REVOKED' || error === 'DEVICE_OWNERSHIP_REQUIRED',
      connectedClients: this.listConnectedClients(),
    }
  }

  private initializePairing(): void {
    this.pairing?.close()
    if (!this.serverApi || !this.identity || !this.config.serverUrl) { this.pairing = undefined; return }
    this.pairing = new HostPairing(this.config.serverUrl!, this.identities.directory, this.identity, {
      deviceId: this.identity.deviceId, name: this.identity.name, role: 'host', platform: process.platform,
      identityKey: this.identity.publicKey,
      ...(this.harnessVersion === undefined ? {} : { harnessVersion: this.harnessVersion }),
    }, async (result, authorization) => { await this.serverApi!.adoptPairing(result, authorization); if (!this.closed) this.serverConnection?.reconnect() }, fetch, this.config.httpServerAllowlist)
  }

  async pairingControl(action: 'start' | 'status' | 'confirm' | 'cancel', input: { sessionId?: string; verificationCode?: string }): Promise<HostPairingView | undefined> {
    if (this.pairing === undefined || this.closed) throw new ServerApiError('SERVER_NOT_CONFIGURED', 'Configure and save the Server URL before pairing.', false)
    const pairing = this.pairing
    if (action === 'status') return pairing.status()
    if (action === 'start') return await this.pairingWithLog('start', () => pairing.start())
    if (typeof input.sessionId !== 'string') throw new ServerApiError('INVALID_MESSAGE', 'A specific pairing session is required.', false)
    const { sessionId, verificationCode } = input
    return await this.pairingWithLog(action, () => action === 'confirm'
      ? pairing.confirm(sessionId, verificationCode)
      : pairing.cancel(sessionId))
  }

  /** Keep the Server's code in the Host log; QR payloads, tickets and codes never reach it. */
  private async pairingWithLog<T>(action: 'start' | 'confirm' | 'cancel', run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } catch (error) {
      this.logger.warn('Host pairing request failed', { action, code: safeErrorCode(error) })
      throw error
    }
  }

  async hasStoredAuthorization(): Promise<boolean> {
    return this.serverApi?.hasStoredAuthorization() ?? false
  }

  async hasUsableStoredAuthorization(): Promise<boolean> {
    return this.serverApi?.hasUsableStoredAuthorization() ?? false
  }

  private listConnectedClients(): HostConnectedClient[] {
    return this.connections.connectedPeers().map(peer => {
      const trusted = this.identities.trustedPeer(peer.deviceId)
      return {
        deviceId: peer.deviceId,
        name: trusted?.name.trim() ?? '',
        ...(trusted === undefined ? {} : { platform: trusted.platform }),
        ...(peer.mode === undefined ? {} : { mode: peer.mode }),
      }
    })
  }

  localHarnessVersion(): string | undefined {
    return this.harnessVersion
  }

  reconnectHost(): void {
    if (this.closed) throw new Error('remote runtime is closed')
    if (this.serverConnection === undefined) {
      throw new ServerApiError('SERVER_NOT_CONFIGURED', 'Configure serverUrl before reconnecting.', false)
    }
    this.codex.tryRecoverOnDemand({ bypassNegativeCache: true })
    this.acp.tryRecoverOnDemand({ bypassNegativeCache: true })
    this.serverConnection.reconnect()
  }

  async hostOAuthProviders(): Promise<OAuthProviderInfo[]> {
    if (this.serverApi === undefined) {
      throw new ServerApiError('SERVER_NOT_CONFIGURED', 'Remote Host Server is unavailable.', false)
    }
    return this.serverApi.oauthProviders()
  }

  async startHostOAuthQrLogin(provider: OAuthProvider): Promise<OAuthQrSession> {
    if (this.serverApi === undefined) {
      throw new ServerApiError('SERVER_NOT_CONFIGURED', 'Remote Host Server is unavailable.', false)
    }
    return this.serverApi.startOAuthQrLogin(provider)
  }

  async pollHostOAuthQrLogin(qrId: string): Promise<OAuthQrPollResult> {
    if (this.serverApi === undefined) {
      throw new ServerApiError('SERVER_NOT_CONFIGURED', 'Remote Host Server is unavailable.', false)
    }
    const result = await this.serverApi.pollOAuthQrLogin(this.currentIdentity(), qrId, reset => this.recoverHostIdentity(reset))
    if (result.status === 'complete') {
      this.serverConnection?.reconnect()
      this.logger.info('Host account authorized through OAuth QR login')
    }
    return result
  }

  private async recoverHostIdentity(reset: AuthorizationReset): Promise<HostIdentity> {
    const identity = await this.identities.reset(this.config.deviceName, { authorizationReset: reset })
    const oldConnection = this.serverConnection
    this.identity = identity
    this.serverApi!.bindIdentity(identity)
    this.serverConnection = this.createServerConnection(identity)
    this.initializePairing()
    await oldConnection?.stop()
    this.logger.info('Rotated revoked Host identity before account authorization')
    return identity
  }

  async clearHostAuthorization(): Promise<void> {
    await this.pairing?.discard()
    this.pairing = undefined
    await this.serverConnection?.stop()
    let revokeFailure: unknown
    if (this.identity === undefined) {
      await this.serverApi?.clearAuthorization()
    } else {
      this.serverApi?.bindIdentity(this.identity)
      try {
        await this.serverApi?.revokeCurrentDevice()
      } catch (error) {
        revokeFailure = error
      }
    }
    this.identity = await this.identities.reset(this.config.deviceName, { clearPairingPolicy: true })
    this.serverApi?.bindIdentity(this.identity)
    if (this.serverApi !== undefined) {
      await this.serverApi.loadStoredPolicy()
      this.serverConnection = this.createServerConnection(this.identity)
    }
    this.initializePairing()
    this.logger.info('Host authorization cleared')
    if (revokeFailure !== undefined) throw revokeFailure
  }

  async authorizeHostAsOwned(accessToken: string, account?: string, source?: OwnedRoleSource): Promise<DeviceAuthorization> {
    if (this.serverApi === undefined) {
      throw new ServerApiError('SERVER_NOT_CONFIGURED', 'Configure serverUrl before enabling Host access.', false)
    }
    // DEVICE_REVOKED can refer to the authorizing Client. Only explicit
    // account reauthorization can replace a revoked Host identity.
    const result = await this.serverApi.authorizeOwnedRole(this.currentIdentity(), accessToken, account, source)
    this.serverConnection?.resume()
    this.logger.info('Host authorized as an owned device')
    return result
  }

  async authorizeHostWithAccount(email: string, password: string, verification?: AccountVerification): Promise<DeviceAuthorization> {
    if (this.serverApi === undefined) {
      throw new ServerApiError('SERVER_NOT_CONFIGURED', 'Configure serverUrl before signing in.', false)
    }
    const result = await this.serverApi.authorizeWithAccount(this.currentIdentity(), email, password, reset => this.recoverHostIdentity(reset), verification)
    this.serverConnection?.resume()
    this.logger.info('Host account authorized')
    return result
  }

  async authorizeHostWithCode(code: string): Promise<DeviceAuthorization> {
    if (this.serverApi === undefined) {
      throw new ServerApiError('SERVER_NOT_CONFIGURED', 'Configure serverUrl before entering a Host registration code.', false)
    }
    const result = await this.serverApi.authorizeHostWithCode(this.currentIdentity(), code)
    this.serverConnection?.resume()
    this.logger.info('Host registration code authorized')
    return result
  }

  async revokePeer(deviceId: string): Promise<boolean> {
    const revoked = await this.identities.revokePeer(deviceId)
    if (revoked) await this.connections.revoke(deviceId)
    return revoked
  }

  codexStatus(): ReturnType<CodexRemoteDomain['status']> {
    return this.codex.status()
  }

  codexCall(input: unknown): Promise<unknown> {
    return this.requireLocalCodexPeer().call(input)
  }

  codexRespond(input: unknown): Promise<{ resolved: true }> {
    return this.requireLocalCodexPeer().respond(input)
  }

  codexOpenStream(input: unknown, publish: PublishCodexFrame): Promise<unknown> {
    this.localCodexPublish = publish
    return this.requireLocalCodexPeer().openStream(input)
  }

  async codexCloseStream(input: unknown): Promise<unknown> {
    const peer = this.localCodexPeer
    if (peer !== undefined) return peer.closeStream(input)
    const streamId = isPlainRecord(input) && typeof input.streamId === 'string' ? input.streamId : undefined
    if (streamId === undefined) throw new RpcError('INVALID_MESSAGE', 'A Codex stream is required.')
    return { closed: false, streamId }
  }

  acpStatus(): ReturnType<AcpRemoteGateway['status']> {
    return this.acp.status()
  }

  acpDiagnostics(): ReturnType<AcpRemoteGateway['diagnostics']> {
    return this.acp.diagnostics()
  }

  acpCall(input: unknown): Promise<unknown> {
    return this.requireLocalAcpPeer().call(input)
  }

  acpRespond(input: unknown): Promise<{ resolved: true }> {
    return this.requireLocalAcpPeer().respond(input)
  }

  acpOpenStream(input: unknown, publish: PublishAcpFrame): Promise<unknown> {
    this.localAcpPublish = publish
    return this.requireLocalAcpPeer().openStream(input)
  }

  async acpCloseStream(input: unknown): Promise<unknown> {
    const peer = this.localAcpPeer
    if (peer !== undefined) return peer.closeStream(input)
    const streamId = isPlainRecord(input) && typeof input.streamId === 'string' ? input.streamId : undefined
    if (streamId === undefined) throw new RpcError('INVALID_MESSAGE', 'A Cursor stream is required.')
    return { closed: false, streamId }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (this.acpStartImmediate !== undefined) {
      clearImmediate(this.acpStartImmediate)
      this.acpStartImmediate = undefined
    }
    this.pairing?.close()
    this.usageQuota.close()
    this.turnDiff.close()
    await Promise.all([this.attention.close(), this.serverConnection?.stop()])
    this.compactionOperations.closeAll()
    await this.connections.close()
    await this.sessionListCache?.close()
    this.serverApi?.close()
    await this.localCodexPeer?.closeAll()
    this.localCodexPeer = undefined
    await this.localAcpPeer?.closeAll()
    this.localAcpPeer = undefined
    const shutdown = await Promise.allSettled([
      this.turnDiffGitHost.closeAll(),
      this.codexWorkspaceState.dispose(),
      this.codex.close(),
      this.acp.close(),
    ])
    if (shutdown.some(result => result.status === 'rejected')) throw new RpcError('HOST_SHUTDOWN_FAILED', 'Some Host backend processes could not be stopped.')
    this.logger.info('host runtime stopped')
  }

  diagnostics() {
    return {
      loaded: this.identity !== undefined,
      deviceId: this.identity === undefined ? undefined : shortId(this.identity.deviceId),
      identityValid: this.identity !== undefined,
      serverConfigured: this.config.serverUrl !== undefined,
      serverOnline: this.serverConnection?.isOnline() ?? false,
      serverError: this.serverConnection?.lastError(),
      online: this.connections.isOnline(),
      activeConnections: this.connections.connectionCount(),
      peerDeviceId: this.connections.peerDeviceId() === undefined ? undefined : shortId(this.connections.peerDeviceId()!),
      peerDeviceIds: this.connections.peerDeviceIds().map(shortId),
      trustedPeers: this.identities.listTrustedPeers().length,
      capabilities: this.hostCapabilities(),
      workspaceTypes: this.hostWorkspaceTypes(),
      codex: this.codex.status(),
      acp: this.acp.status(),
      acpDiagnostics: this.acp.diagnostics(),
    }
  }

  private startupConnectDelayMs(): number {
    if (this.serverApi?.currentAuthorization() === undefined) return 0
    return clampStartupConnectDelayMs(this.config.startupConnectDelayMs)
  }

  private createServerConnection(identity: HostIdentity): HostServerConnection {
    return new HostServerConnection(
      this.config,
      identity,
      this.identities,
      this.serverApi!,
      this.connections,
      this.logger,
      undefined,
      this.config.forceRelay
        ? undefined
        : () => loadNodeRtcFactory({ logger: this.logger, routeTargets: this.config.serverUrl === undefined ? [] : [this.config.serverUrl] }),
      () => this.hostCapabilities(),
      this.harnessVersion,
      () => this.attention.publishCurrentDigestIfActive(),
    )
  }

  private async readHarnessVersion(): Promise<string | undefined> {
    const version = await readHarnessDistributionVersion()
    if (version === undefined) {
      this.logger.warn(
        'Harness version is unavailable; the Host will advertise the legacy Session v1 wire and current clients will refuse it. '
        + 'Set DSH_REMOTE_HARNESS_VERSION to the installed DSH version for installs without a discoverable runtime manifest.',
      )
    }
    return version
  }

  private hostCapabilities(): string[] {
    const capabilities: string[] = ['workspace.upload.v1']
    if (this.loopbackPorts.length > 0) capabilities.push('loopback.http-ws.v1')
    if (this.localGateway?.supportsCarrier === true) {
      capabilities.push(
        harnessSessionGeneration(this.harnessVersion) === 'v3' ? 'harness.remote.v3' : 'harness.remote.v1',
        'harness.remote.transfer.v1',
      )
    }
    if (this.localGateway?.supportsCarrier && this.terminalEnabled) capabilities.push('harness.terminal.v1')
    if (this.pluginRoutes?.() !== undefined) capabilities.push('plugin.route.v1')
    if (this.codex.isAvailable()) capabilities.push('codex.appserver.v1', 'codex.appserver.transfer.v1', 'codex.project.manage.v1', 'codex.commands.v1')
    // Protocol support is stable during background warmup; workspaceTypes reports readiness.
    if (this.acp.enabledBackends().length > 0) {
      capabilities.push('agent.acp.v1', 'agent.acp.transfer.v1', 'agent.acp.workspace-files.v1', 'agent.acp.history.page.v1', ACP_SESSION_TOOLS_CAPABILITY)
      if (this.acp.supportsOpencodeArchive()) capabilities.push('agent.acp.opencode.archive.v1')
      if (this.terminalEnabled) capabilities.push('agent.acp.terminal.v1')
      if (this.acp.enabledBackends().includes('antigravity')) capabilities.push('agent.acp.antigravity.models.v1', 'agent.acp.antigravity.model-load.v1', ACP_FORK_MESSAGE_CAPABILITY)
      for (const backend of this.acp.enabledBackends()) {
        capabilities.push(`agent.acp.${backend}.v1`)
      }
    }
    return capabilities
  }

  private async transportCapabilities(gateway?: LocalTypertGateway, memberRelayUpload = false, maxUploadBytes?: number): Promise<string[]> {
    const capabilities = this.hostCapabilities()
    if (memberRelayUpload) capabilities.push(MEMBER_RELAY_UPLOAD_CAPABILITY)
    const relayMax = maxUploadBytes === undefined ? undefined : workspaceUploadRelayMaxCapability(maxUploadBytes)
    if (relayMax !== undefined) capabilities.push(relayMax)
    if (gateway?.supportsCarrier !== true) return capabilities
    let result: Awaited<ReturnType<LocalTypertGateway['dispatch']>>
    try {
      // The Gateway resolves the endpoint before rejecting unknown arguments, and
      // rejects them before invoking the Session handler. Never enumerate persisted
      // sessions during capability discovery: cold history can take minutes to read.
      result = await gateway.dispatch('session/list', { args: { __remoteCapabilityProbe: true } }, AbortSignal.timeout(5_000))
    } catch {
      throw new RpcError('CONNECTION_FAILED', 'Cannot verify the Host Session API.', undefined, true)
    }
    if (!result.ok && result.error.code === 'gateway/arguments-invalid') {
      if (Array.isArray(this.readArchivedSessionIds())) {
        capabilities.push(REMOTE_SESSION_LIST_ARCHIVE_FILTER_CAPABILITY)
        if (this.sessionListCache?.supportsScope()) capabilities.push(REMOTE_SESSION_LIST_SCOPE_CAPABILITY, REMOTE_SESSION_LIST_PAGINATION_CAPABILITY)
      }
      if (isLiveSessionEventsHarnessVersion(this.harnessVersion) && await this.probeLiveSessionEvents(gateway)) {
        capabilities.push(REMOTE_SESSION_EVENTS_CAPABILITY)
      }
      return capabilities
    }
    if (result.ok) {
      throw new RpcError('CONNECTION_FAILED', 'The Host Gateway did not reject the Session API probe.', undefined, true)
    }
    if (result.error.code === 'gateway/service-unavailable') {
      throw new RpcError('CONNECTION_FAILED', 'The Host Session API is not ready.', undefined, true)
    }
    if (result.error.code !== 'gateway/invocation-unavailable') {
      throw new RpcError('CONNECTION_FAILED', 'Cannot verify the Host Session API.', undefined, true)
    }
    if (!this.warnedMissingHostApi) {
      this.warnedMissingHostApi = true
      this.logger.warn('Host Remote API is incomplete. Install @deepseek-ai/dsh-api-remotes and its Host API packages.')
    }
    return capabilities.filter(value => !value.startsWith('harness.remote.') && value !== 'harness.terminal.v1')
  }

  private async probeLiveSessionEvents(gateway: LocalTypertGateway): Promise<boolean> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 2_000)
    let iterator: AsyncIterator<unknown> | undefined
    try {
      const stream = await gateway.open('$events', { args: {} }, controller.signal)
      iterator = stream[Symbol.asyncIterator]()
      const first = await iterator.next()
      return !first.done
        && typeof first.value === 'object'
        && first.value !== null
        && !Array.isArray(first.value)
        && (first.value as { type?: unknown }).type === 'ready'
    } catch {
      return false
    } finally {
      clearTimeout(timeout)
      controller.abort()
      await iterator?.return?.().catch(() => undefined)
    }
  }

  private hostWorkspaceTypes(): RemoteWorkspaceTypeDescription[] {
    const types: RemoteWorkspaceTypeDescription[] = []
    if (this.codex.isAvailable()) {
      types.push({
        id: 'codex',
        name: 'CodeX',
        capability: 'codex.appserver.v1',
        available: true,
      })
    }
    const readyBackends = this.acp.availableBackends()
    for (const backend of this.acp.enabledBackends()) {
      types.push({
        id: backend,
        name: acpBackendLabel(backend),
        capability: `agent.acp.${backend}.v1`,
        available: readyBackends.includes(backend),
      })
    }
    return types
  }

  private requireLocalCodexPeer(): CodexPeerBridge {
    if (!this.codex.isAvailable()) {
      throw new RpcError('CODEX_UNAVAILABLE', 'Local CodeX is disabled or unavailable on this Host.')
    }
    if (this.localCodexPeer !== undefined) return this.localCodexPeer
    const identity = this.currentIdentity()
    const peer = this.codex.createPeer({
      connectionId: `loopback:${identity.deviceId}`,
      peerDeviceId: identity.deviceId,
    }, (event, data) => this.localCodexPublish(event, data))
    if (peer === undefined) {
      throw new RpcError('CODEX_UNAVAILABLE', 'Local CodeX is disabled or unavailable on this Host.')
    }
    this.localCodexPeer = peer
    return peer
  }

  private requireLocalAcpPeer(): AcpPeerBridge {
    if (!this.acp.isAvailable()) {
      throw new RpcError('CURSOR_UNAVAILABLE', 'Local Agent ACP is disabled or unavailable on this Host.')
    }
    if (this.localAcpPeer !== undefined) return this.localAcpPeer
    const identity = this.currentIdentity()
    const peer = this.acp.createPeer({
      connectionId: `loopback:${identity.deviceId}`,
      peerDeviceId: identity.deviceId,
    }, (event, data) => this.localAcpPublish(event, data))
    if (peer === undefined) {
      throw new RpcError('CURSOR_UNAVAILABLE', 'Local Agent ACP is disabled or unavailable on this Host.')
    }
    this.localAcpPeer = peer
    return peer
  }
}

function shortId(value: string): string { return value.length <= 12 ? value : `${value.slice(0, 8)}…${value.slice(-4)}` }

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function waitForStartupGrace(startTask: () => Promise<void>, graceMs: number): Promise<boolean> {
  if (graceMs <= 0) {
    setImmediate(() => {
      void Promise.resolve().then(startTask).catch(() => undefined)
    })
    return true
  }
  let settledByTimer = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let immediate: ReturnType<typeof setImmediate> | undefined
  try {
    return await new Promise<boolean>((resolve, reject) => {
      timer = setTimeout(() => {
        settledByTimer = true
        resolve(true)
      }, graceMs)
      timer.unref?.()
      immediate = setImmediate(() => {
        Promise.resolve().then(startTask).then(
          () => {
            if (!settledByTimer) resolve(false)
          },
          error => {
            if (settledByTimer) return
            reject(error)
          },
        )
      })
    })
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (immediate !== undefined) clearImmediate(immediate)
  }
}
