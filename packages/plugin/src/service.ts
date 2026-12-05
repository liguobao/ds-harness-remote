import { ACP_SESSION_TOOLS_CAPABILITY, MEMBER_RELAY_UPLOAD_CAPABILITY } from '@dsh-remote/protocol'
import { DshWebLanPeer } from './dsh-web-lan.js'
import { DshWebPeer, type DshWebRuntime } from './dsh-web-host.js'
import { HostAttentionTracker } from './attention-tracker.js'
import { DetachedApprovalBudget } from './detached-approval-budget.js'
import { SessionTransferHost, type TransferServices } from './session-transfer.js'
import { LanUploadHost } from './lan-upload.js'
import { HostPairing } from './host-pairing.js'
import type { HostPairingView } from './pairing-contract.js'
import { isPathOutside, normalizeDirForCompare, WorkspaceGitHost } from './workspace-git.js'
import { WorkspaceWorktreeHost, type WorktreeAuthority } from './workspace-worktree.js'
import { WorkspaceTurnDiffStore } from './workspace-turn-diff.js'
import { WorkspaceUploadHost } from './workspace-upload.js'
import { WorkspaceUploadBudget } from './workspace-upload-budget.js'
import { resolveSessionWorkspaceRoot, workspaceUploadRootResolver } from './workspace-upload-authority.js'
import { LoopbackHost } from './loopback-host.js'
import { TerminalPolicy } from './terminal-policy.js'
import { createEvent, REMOTE_SESSION_EVENTS_CAPABILITY, type RemoteWorkspaceTypeDescription } from '@dsh-remote/protocol'
import { ConnectionController } from './connection-controller.js'
import type { ResolvedConfig } from './config.js'
import type { HostIdentity, IdentityStore } from './identity-store.js'
import {
  harnessSessionGeneration,
  isLiveSessionEventsHarnessVersion,
  readHarnessDistributionVersion,
} from './harness-version.js'
import type { SafeLogger } from './logging.js'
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
import { dispatchCommandForHost, HarnessRemoteBridge, type ScheduleCreateService } from './harness-remote-bridge.js'
import { HostSessionListCache } from './session-list-cache.js'
import { readCompactionConfirmation, RemoteCompactionOperations } from './remote-compaction-operations.js'
import type { PluginRouteDispatcher } from './plugin-route-bridge.js'
import { PluginRouteBridge } from './plugin-route-bridge.js'
import { guardWorktreeRoute, readHarnessWorkspaceBaseline } from './worktree-route-guard.js'
import type { LocalTypertGateway } from './typert-gateway-contract.js'
import { loadNodeRtcFactory } from './werift-rtc.js'
import { acpBackendLabel } from './acp/virtual-catalog.js'
import type { AuthenticatedPeerChannel } from './types.js'
import { CodexRemoteDomain } from './codex/domain.js'
import { AcpGateway, StdioAcpAdapter } from './acp.js'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import type { CodexPeerBridge, PublishCodexFrame } from './codex/peer-bridge.js'
import { AcpRemoteGateway, parsePublicSessionId } from './acp/gateway.js'
import { AcpWorkspaceStore } from './acp/workspace-store.js'
import type { AcpPeerBridge, PublishAcpFrame } from './acp/peer-bridge.js'
import { RpcError, workspaceFileFailure } from './safe-error.js'
import { CodexWorkspaceBridge, CodexWorkspaceState, type RemoteTerminalSpawner } from './codex-workspace-bridge.js'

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
  readonly connections: ConnectionController
  private readonly terminalOwners = new Map<string, string>()
  private readonly uploadBudget = new WorkspaceUploadBudget()
  private readonly loopbackHosts = new Set<LoopbackHost>()
  private terminalEnabled: boolean
  private loopbackPorts: readonly number[]
  private readonly webServicePolicies = new Map<number, AbortController>()
  private identity?: HostIdentity
  private readonly serverApi?: HostServerApi
  private serverConnection?: HostServerConnection
  private harnessVersion?: string
  private pairing?: HostPairing
  private closed = false
  private readonly detachedApprovalBudget = new DetachedApprovalBudget()
  private readonly turnDiffGitHost: WorkspaceGitHost
  private readonly turnDiff: WorkspaceTurnDiffStore
  private readonly attention: HostAttentionTracker
  private readonly sessionListCache?: HostSessionListCache
  private readonly codex: CodexRemoteDomain
  private readonly acp: AcpRemoteGateway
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
  ) {
    this.terminalEnabled = config.terminal.enabled
    this.loopbackPorts = [...config.loopback.ports]
    for (const port of this.loopbackPorts) this.webServicePolicies.set(port, new AbortController())
    this.sessionListCache = localGateway?.supportsCarrier === true ? new HostSessionListCache(localGateway) : undefined
    const lookupHarnessSessionRoot = this.sessionListCache === undefined
      ? undefined
      : (sessionId: string, signal: AbortSignal) => this.sessionListCache!.resolveWorkspaceRoot(sessionId, signal)
    this.turnDiffGitHost = new WorkspaceGitHost(resolveSessionWorkspaceRoot(
      localGateway,
      () => harnessSessionGeneration(this.harnessVersion) === 'v3',
      threadId => this.codex.resolveThreadWorkspaceForHost(threadId),
      async sessionId => this.acp.resolveSessionWorkspaceForHost(sessionId),
      () => workspaceFileFailure('WORKSPACE_UNAVAILABLE', 'The session workspace is unavailable.', 'authority-unavailable'),
      lookupHarnessSessionRoot,
    ))
    this.turnDiff = new WorkspaceTurnDiffStore((sessionId, signal) =>
      this.turnDiffGitHost.inspectSessionRepo(sessionId, signal))
    this.attention = new HostAttentionTracker({
      localGateway,
      onDigest: digest => this.serverConnection?.publishAttentionDigest(digest),
      onHarnessSessionCatalogChanged: () => this.sessionListCache?.invalidate(),
      logger,
      turnDiff: this.turnDiff,
    })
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
    )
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
    )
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
      const peerGateway = this.localGateway?.createPeer?.() ?? this.localGateway
      const uploadDispatcher = this.pluginRoutes?.(peerGateway?.peer)
      const uploadBridge = uploadDispatcher === undefined ? undefined : new PluginRouteBridge(uploadDispatcher, this.logger)
      const harnessRemote = peerGateway?.supportsCarrier === true
        ? new HarnessRemoteBridge(
            peerGateway,
            (event, data) => send(createEvent(event, data)),
            this.logger,
            this.harnessVersion,
            new TerminalPolicy(() => this.terminalEnabled, context.peerDeviceId, this.terminalOwners),
            new CodexWorkspaceBridge(
              (threadId, signal) => this.codex.resolveThreadWorkspace(context.connectionId, threadId),
              () => this.terminalEnabled,
              this.codexWorkspaceState,
              this.terminalSpawner,
            ),
            workspaceUploadRootResolver(
              peerGateway,
              () => harnessSessionGeneration(this.harnessVersion) === 'v3',
              threadId => this.codex.resolveThreadWorkspace(context.connectionId, threadId),
              sessionId => this.acp.resolveUploadWorkspace(context.connectionId, sessionId),
              lookupHarnessSessionRoot,
            ),
            this.schedule,
            uploadBridge === undefined ? undefined : body => uploadBridge.call({ route: 'api/session/uploadFileBinary', body }, true),
            attachmentHostPath,
            this.attention.createHarnessBridgeObserver(),
            this.sessionListCache,
            this.turnDiff,
            { mode: context.transportMode, member: context.memberRelayUpload },
          )
        : undefined
      const codex = this.codex.createPeer(
        context,
        (event, data) => send(createEvent(event, data)),
      )
      const cursor = this.acp.createPeer(
        context,
        (event, data) => send(createEvent(event, data)),
      )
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
      )
      const workspaceUpload = new WorkspaceUploadHost(workspaceUploadRootResolver(
          peerGateway,
          () => harnessSessionGeneration(this.harnessVersion) === 'v3',
          threadId => this.codex.resolveThreadWorkspace(context.connectionId, threadId),
          sessionId => this.acp.resolveUploadWorkspace(context.connectionId, sessionId),
          lookupHarnessSessionRoot,
        ), undefined, context.transportMode, Date.now, this.uploadBudget, context.memberRelayUpload)
      const workspaceGit = new WorkspaceGitHost(resolveSessionWorkspaceRoot(
        peerGateway,
        () => harnessSessionGeneration(this.harnessVersion) === 'v3',
        threadId => this.codex.resolveThreadWorkspace(context.connectionId, threadId),
        sessionId => this.acp.resolveUploadWorkspace(context.connectionId, sessionId),
        () => workspaceFileFailure('WORKSPACE_UNAVAILABLE', 'The session workspace is unavailable.', 'authority-unavailable'),
        lookupHarnessSessionRoot,
      ), { turnDiffStore: this.turnDiff })
      const resolveWorktreeSessionRoot = resolveSessionWorkspaceRoot(
        peerGateway,
        () => harnessSessionGeneration(this.harnessVersion) === 'v3',
        threadId => this.codex.resolveThreadWorkspace(context.connectionId, threadId),
        sessionId => this.acp.resolveSessionWorkspace(context.connectionId, sessionId),
        () => new RpcError('WORKTREE_UNAVAILABLE', 'The session workspace is unavailable.'),
        lookupHarnessSessionRoot,
      )
      const resolveWorktreeTarget = async (
        target: Parameters<WorktreeAuthority['resolveTarget']>[0],
        signal: AbortSignal,
        scope?: {
          harnessBaseline?: Promise<Awaited<ReturnType<typeof readHarnessWorkspaceBaseline>>>
          codexRoots?: Promise<Map<string, string>>
        },
      ): Promise<Awaited<ReturnType<WorktreeAuthority['resolveTarget']>>> => {
        if (target.kind === 'session') {
          const backend = target.sessionId.startsWith('codex:')
            ? 'codex'
            : (parsePublicSessionId(target.sessionId)?.backend ?? 'harness')
          const workspacePath = await resolveWorktreeSessionRoot(target.sessionId, signal)
          if (typeof workspacePath !== 'string' || workspacePath.length === 0) return undefined
          return { backend, workspacePath }
        }
        if (target.backend === 'harness') {
          if (peerGateway?.supportsCarrier !== true) return undefined
          const baselinePromise = scope === undefined
            ? readHarnessWorkspaceBaseline(peerGateway, signal)
            : (scope.harnessBaseline ??= readHarnessWorkspaceBaseline(peerGateway, signal))
          const items = await baselinePromise
          const found = items.find(item => item.workspaceId === target.workspaceId)
          if (found === undefined || found.path.length === 0) return undefined
          return { backend: 'harness', workspacePath: found.path, workspaceId: target.workspaceId }
        }
        if (target.backend === 'codex') {
          let workspacePath: string | undefined
          if (scope !== undefined) {
            const prefix = 'codex-workspace:project:'
            const projectId = target.workspaceId.startsWith(prefix) ? target.workspaceId.slice(prefix.length) : ''
            if (projectId.length > 0) {
              scope.codexRoots ??= this.codex.listWorkspaceRootPaths()
              workspacePath = (await scope.codexRoots).get(projectId)
            }
          } else {
            workspacePath = await this.codex.resolveWorkspacePath(target.workspaceId)
          }
          if (workspacePath === undefined) return undefined
          return { backend: 'codex', workspacePath, workspaceId: target.workspaceId }
        }
        const workspacePath = await this.acp.resolveWorkspacePath(target.backend, target.workspaceId)
        if (workspacePath === undefined) return undefined
        return { backend: target.backend, workspacePath, workspaceId: target.workspaceId }
      }
      const worktreeAuthority: WorktreeAuthority = {
        resolveTarget: (target, signal) => resolveWorktreeTarget(target, signal),
        openLookupScope: () => {
          const scope: {
            harnessBaseline?: Promise<Awaited<ReturnType<typeof readHarnessWorkspaceBaseline>>>
            codexRoots?: Promise<Map<string, string>>
          } = {}
          const resolvedByTarget = new Map<string, ReturnType<WorktreeAuthority['resolveTarget']>>()
          return (target, signal) => {
            const cacheKey = target.kind === 'session'
              ? `s:${target.sessionId}`
              : `w:${target.backend}:${target.workspaceId}`
            let pending = resolvedByTarget.get(cacheKey)
            if (pending === undefined) {
              pending = resolveWorktreeTarget(target, signal, scope)
              resolvedByTarget.set(cacheKey, pending)
            }
            return pending
          }
        },
        hasActiveSession: async (worktreePath, signal) => {
          const canonicalTarget = await realpath(worktreePath).catch(() => resolve(worktreePath))
          const matchesPath = async (candidate: string | undefined): Promise<boolean> => {
            if (typeof candidate !== 'string' || candidate.length === 0) return false
            const canonicalCandidate = await realpath(candidate).catch(() => resolve(candidate))
            return !isPathOutside(relative(canonicalTarget, canonicalCandidate))
          }
          if (peerGateway?.supportsCarrier === true) {
            let sessionListRes = await peerGateway.dispatch('session/list', { args: { _request: {} } }, signal)
            if (!sessionListRes.ok && sessionListRes.error.code === 'gateway/arguments-invalid') {
              sessionListRes = await peerGateway.dispatch('session/list', { args: {} }, signal)
            }
            if (!sessionListRes.ok) {
              throw new RpcError('WORKTREE_UNAVAILABLE', 'Could not verify whether Harness sessions are running in this worktree.')
            }
            const rows = extractSessionListRows(sessionListRes.value)
            const activeRows = rows.filter(row => isHarnessSessionRowActive(row) || (
              typeof row.sessionId === 'string' && this.compactionOperations.hasActiveSession(row.sessionId)
            ))
            if (activeRows.length > 0) {
              let workspacePathBySessionId: Map<string, string> | undefined
              for (const row of activeRows) {
                if (typeof row.cwd === 'string' && await matchesPath(row.cwd)) {
                  return true
                }
                if (typeof row.sessionId === 'string') {
                  if (workspacePathBySessionId === undefined) {
                    workspacePathBySessionId = new Map<string, string>()
                    const baseline = await readHarnessWorkspaceBaseline(peerGateway, signal).catch(() => {
                      throw new RpcError('WORKTREE_UNAVAILABLE', 'Could not verify whether Harness sessions are running in this worktree.')
                    })
                    for (const ws of baseline) {
                      for (const sid of ws.sessionIds ?? []) {
                        workspacePathBySessionId.set(sid, ws.path)
                      }
                    }
                  }
                  if (await matchesPath(workspacePathBySessionId.get(row.sessionId))) {
                    return true
                  }
                }
              }
            }
          }
          if (await this.codex.hasActiveSessionInDirectory(canonicalTarget)) {
            return true
          }
          for (const terminal of this.codexWorkspaceState.terminals.values()) {
            if (terminal.state === 'running' && !terminal.closing && await matchesPath(terminal.cwd)) {
              return true
            }
          }
          if (await this.acp.hasActiveSessionInDirectory(canonicalTarget)) {
            return true
          }
          return false
        },
        registerWorktreeWorkspace: async (backend, worktreePath, title, parentWorkspaceId, signal, options) => {
          if (backend === 'harness') {
            if (peerGateway?.supportsCarrier !== true) {
              throw new RpcError('WORKTREE_UNAVAILABLE', 'Harness workspaces are unavailable.')
            }
            const res = await peerGateway.dispatch('workspace/create', { args: { request: { path: worktreePath } } }, signal)
            if (!res.ok) throw new RpcError('WORKTREE_FAILED', 'Failed to register the created worktree workspace.')
            const value = isPlainRecord(res.value) ? res.value : undefined
            const workspace = value && isPlainRecord(value.workspace) ? value.workspace : value
            const workspaceId = workspace && typeof workspace.workspaceId === 'string' && workspace.workspaceId.length > 0
              ? workspace.workspaceId
              : undefined
            if (workspaceId === undefined) {
              throw new RpcError('WORKTREE_FAILED', 'Failed to register the created worktree workspace.')
            }
            return workspaceId
          }
          if (backend === 'codex') {
            return this.codex.registerWorkspacePath(
              worktreePath,
              title,
              options?.requireDedicated === true ? undefined : parentWorkspaceId,
            )
          }
          return this.acp.registerWorkspacePath(backend, worktreePath, title)
        },
        unregisterWorktreeWorkspace: async (backend, worktreePath, signal) => {
          if (backend === 'harness') {
            if (peerGateway?.supportsCarrier !== true) return false
            const items = await readHarnessWorkspaceBaseline(peerGateway, signal).catch(() => [])
            const canonicalTarget = await realpath(worktreePath).catch(() => worktreePath)
            const normalizedTarget = normalizeDirForCompare(canonicalTarget, process.platform)
            let matchedId: string | undefined
            for (const item of items) {
              const canonicalItem = await realpath(item.path).catch(() => item.path)
              if (normalizeDirForCompare(canonicalItem, process.platform) === normalizedTarget) {
                matchedId = item.workspaceId
                break
              }
            }
            if (matchedId === undefined) return false
            const res = await peerGateway.dispatch('workspace/delete', { args: { request: { workspaceId: matchedId } } }, signal).catch(() => undefined)
            return res?.ok === true
          }
          if (backend === 'codex') {
            return this.codex.unregisterWorkspacePath(worktreePath)
          }
          return this.acp.unregisterWorkspacePath(backend, worktreePath)
        },
      }
      const workspaceWorktree = new WorkspaceWorktreeHost(worktreeAuthority, {
        harnessWorktreeRoute: pluginRoute === undefined
          ? undefined
          : {
              resolveMainWorkspace: async (mainRepoRoot, preferredWorkspaceId, signal) => {
                if (peerGateway?.supportsCarrier !== true) return undefined
                const items = await readHarnessWorkspaceBaseline(peerGateway, signal)
                const normalizedRoot = normalizeDirForCompare(mainRepoRoot, process.platform)
                const matches = async (itemPath: string): Promise<boolean> => {
                  try {
                    if ((await lstat(itemPath)).isSymbolicLink()) return false
                    const canonical = await realpath(itemPath)
                    return normalizeDirForCompare(canonical, process.platform) === normalizedRoot
                  } catch {
                    return false
                  }
                }
                if (preferredWorkspaceId !== undefined) {
                  const preferred = items.find(item => item.workspaceId === preferredWorkspaceId)
                  if (preferred !== undefined && await matches(preferred.path)) {
                    return { workspaceId: preferred.workspaceId, repoPath: preferred.path }
                  }
                }
                for (const item of items) {
                  if (await matches(item.path)) {
                    return { workspaceId: item.workspaceId, repoPath: item.path }
                  }
                }
                return undefined
              },
              createWorktree: (body, signal) => pluginRoute.call(
                { route: 'plugin/git-worktree/worktree', body },
                false,
                signal,
              ),
            },
      })
      const lanUpload = context.peerIdentityKey && context.transportMode ? new LanUploadHost(workspaceUpload, {
        connectionId: context.connectionId, peerIdentityKey: context.peerIdentityKey,
        identity: () => this.currentIdentity(), mode: context.transportMode,
      }) : undefined
      return new RpcRouter(
        undefined,
        this.logger,
        undefined,
        harnessRemote,
        () => this.transportCapabilities(peerGateway, context.memberRelayUpload?.()),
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
        workspaceWorktree,
        context.enableLargeSecureMessages,
      )
    }, this.logger)
    if (config.serverUrl !== undefined) {
      this.serverApi = new HostServerApi(config.serverUrl, new ServerCredentialStore(identities.directory), fetch, 'host', config.httpServerAllowlist)
    }
  }

  setTerminalEnabled(enabled: boolean): void {
    this.terminalEnabled = enabled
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

  async start(): Promise<void> {
    if (this.closed) throw new Error('remote runtime is closed')
    this.identity = await this.identities.loadOrCreate(this.config.deviceName)
    this.serverApi?.bindIdentity(this.identity)
    await this.serverApi?.loadStoredPolicy()
    this.logger.info('host identity ready', {
      deviceId: shortId(this.identity.deviceId),
      fingerprint: this.identity.fingerprint,
      server: this.config.serverUrl ?? 'not configured',
    })
    const timedOut = await waitForStartupGrace(this.codex.start(), this.codexStartupGraceMs)
    if (timedOut) {
      this.logger.info('Codex initialization continuing in background after startup grace')
    }
    void this.acp.start().catch(() => {
      this.logger.warn('ACP background initialization failed', { code: 'ACP_START_FAILED' })
    })
    let attentionHarnessVersion = this.harnessVersion
    if (this.serverApi !== undefined) {
      this.harnessVersion = await this.readHarnessVersion()
      attentionHarnessVersion = this.harnessVersion
      this.serverApi.setHarnessVersion(this.harnessVersion)
      this.initializePairing()
      this.serverConnection = this.createServerConnection(this.identity)
      if (this.config.hostControl?.enabled !== false) {
        this.serverConnection.start()
      } else if (this.serverApi.pairingHostOnly()) {
        this.logger.info('pairing host-only policy overrides disabled hostControl; starting server control connection')
        this.serverConnection.start()
      } else {
        this.logger.info('host control disabled; skipping server control connection')
      }
    } else if (this.localGateway?.supportsCarrier === true && attentionHarnessVersion === undefined) {
      attentionHarnessVersion = await readHarnessDistributionVersion()
    }
    this.attention.start(attentionHarnessVersion)
    this.attention.startBotFeed()
  }

  attentionTracker(): HostAttentionTracker {
    return this.attention
  }

  currentIdentity(): HostIdentity {
    if (this.identity === undefined) throw new Error('remote runtime has not started')
    return this.identity
  }

  acceptAuthenticatedPeer(channel: AuthenticatedPeerChannel): Promise<void> {
    this.currentIdentity()
    this.codex.tryRecoverOnDemand()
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
    if (action === 'start') return this.pairing.start()
    if (action === 'status') return this.pairing.status()
    if (typeof input.sessionId !== 'string') throw new ServerApiError('INVALID_MESSAGE', 'A specific pairing session is required.', false)
    return action === 'confirm' ? this.pairing.confirm(input.sessionId, input.verificationCode) : this.pairing.cancel(input.sessionId)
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
    this.codex.tryRecoverOnDemand()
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
    this.pairing?.close()
    this.turnDiff.close()
    await this.attention.close()
    await this.serverConnection?.stop()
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
        : () => loadNodeRtcFactory({ routeTargets: this.config.serverUrl === undefined ? [] : [this.config.serverUrl] }),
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
    if (this.codex.isAvailable()) capabilities.push('codex.appserver.v1', 'codex.appserver.transfer.v1', 'codex.project.manage.v1')
    // Protocol support is stable during background warmup; workspaceTypes reports readiness.
    if (this.acp.enabledBackends().length > 0) {
      capabilities.push('agent.acp.v1', 'agent.acp.transfer.v1', 'agent.acp.workspace-files.v1', 'agent.acp.history.page.v1', ACP_SESSION_TOOLS_CAPABILITY)
      if (this.acp.enabledBackends().includes('opencode')) capabilities.push('agent.acp.opencode.archive.v1')
      if (this.terminalEnabled) capabilities.push('agent.acp.terminal.v1')
      if (this.acp.enabledBackends().includes('antigravity')) capabilities.push('agent.acp.antigravity.models.v1', 'agent.acp.antigravity.model-load.v1')
      for (const backend of this.acp.enabledBackends()) {
        capabilities.push(`agent.acp.${backend}.v1`)
      }
    }
    return capabilities
  }

  private async transportCapabilities(gateway?: LocalTypertGateway, memberRelayUpload = false): Promise<string[]> {
    const capabilities = this.hostCapabilities()
    if (memberRelayUpload) capabilities.push(MEMBER_RELAY_UPLOAD_CAPABILITY)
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

  private acpAvailable(command: string): boolean {
    if (command === 'opencode') {
      try {
        if (existsSync('/usr/local/bin/opencode') || existsSync('/var/lib/dsh/.opencode/bin/opencode')) return true
      } catch {}
    }
    try { execFileSync(process.platform === 'win32' ? 'where' : 'which', [command], { stdio: 'ignore', windowsHide: true }); return true } catch { return false }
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

function extractSessionListRows(value: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(value)) return value.filter(isPlainRecord)
  if (!isPlainRecord(value)) return []
  if (Array.isArray(value.items)) return value.items.filter(isPlainRecord)
  if (Array.isArray(value.sessions)) return value.sessions.filter(isPlainRecord)
  return []
}

function isHarnessSessionRowActive(row: Record<string, unknown>): boolean {
  if (row.running === true) return true
  const projections = isPlainRecord(row.projections) ? row.projections : undefined
  const values = projections && isPlainRecord(projections.values) ? projections.values : undefined
  const inbox = values && isPlainRecord(values.inbox) ? values.inbox : undefined
  return Array.isArray(inbox?.['next-turn']) && inbox['next-turn'].length > 0
}

async function waitForStartupGrace(promise: Promise<void>, graceMs: number): Promise<boolean> {
  if (graceMs <= 0) {
    void promise.catch(() => undefined)
    return true
  }
  let settledByTimer = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const guarded = promise.then(
    () => false,
    error => {
      if (settledByTimer) return true
      throw error
    },
  )
  try {
    return await Promise.race([
      guarded,
      new Promise<boolean>(resolve => {
        timer = setTimeout(() => {
          settledByTimer = true
          resolve(true)
        }, graceMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
