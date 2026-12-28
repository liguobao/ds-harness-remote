import { AgentAcpClient } from '@ds-harness-remote/client-core'
import { ACP_TOOL_STREAM_ENDPOINTS } from '@ds-harness-remote/protocol'
import { AcpSessionHistoryCache } from '../session-history-cache.js'
import type { RemoteTypertGatewayTarget, TypertGatewayRequest, TypertRpcResult } from '../typert-gateway-contract.js'
import type { AcpCatalogBackend, AcpModelSelection, AcpVirtualWorkspaceView } from './virtual-catalog.js'
import { acpBackendLabel, discoverAcpVirtualWorkspaces, nativeWorkspace, nativeEnvironment } from './virtual-catalog.js'
import type {
  AcpClientLike,
  AcpPermissionPreset,
  AcpSessionState,
  FollowState,
  PendingApproval,
} from './virtual-contract.js'
import {
  AsyncValueQueue,
  carrierArgs,
  nativeAcpId,
  record,
  requestArg,
  requiredString,
  sessionPrefix,
} from './virtual-contract.js'
import { AcpEventCarrier } from './virtual-event-carrier.js'
import { AcpVirtualHistory, type ImageAttachmentEntry } from './virtual-history.js'
import { AcpLiveProjection } from './virtual-live.js'
import { AcpPromptCommands } from './virtual-prompt-commands.js'
import {
  dispatchAcpVirtualRpc,
  isAllowedHostCarrierOpen,
  type AcpRpcRouterContext,
} from './virtual-rpc-router.js'
import { AcpSessionTitles } from './virtual-titles.js'
import { AcpWorkspaceSessions } from './virtual-workspace-sessions.js'

/**
 * Browser-safe, in-memory Harness projection for the independent Agent ACP domain. Projects
 * cwd workspaces and ACP sessions onto the native DSH Workspace / Session /
 * Composer surface without writing DSH SessionStore.
 */
export class AcpVirtualHarness implements RemoteTypertGatewayTarget {
  private readonly live: AcpLiveProjection
  private readonly events: AcpEventCarrier
  private readonly titles: AcpSessionTitles
  private readonly history: AcpVirtualHistory
  private readonly workspaceSessions: AcpWorkspaceSessions
  private readonly promptCommands: AcpPromptCommands
  private readonly rpcContext: AcpRpcRouterContext

  private readonly workspaceById = new Map<string, AcpVirtualWorkspaceView>()
  private readonly sessions = new Map<string, AcpSessionState>()
  private readonly workspaceStreams = new Set<AsyncValueQueue>()
  private readonly controlStreams = new Set<AsyncValueQueue>()
  private readonly eventStreams = new Map<string, AsyncValueQueue>()
  private readonly follows = new Set<FollowState>()
  private readonly pendingApprovals = new Map<string, PendingApproval>()
  private readonly selectedModels = new Map<string, AcpModelSelection>()
  private readonly selectedPermissions = new Map<string, AcpPermissionPreset>()
  private readonly imageAttachments = new Map<string, ImageAttachmentEntry>()
  private readonly archivedSessionIds = new Set<string>()
  private readonly pinnedSessionIds = new Set<string>()
  private lastProjectionSeq = 0
  private closed = false
  private readonly unsubscribeArchived?: () => void

  constructor(
    private readonly client: AcpClientLike,
    private readonly host: { deviceId: string; name: string },
    readonly backend: AcpCatalogBackend = 'cursor',
    /**
     * Host gateway used for endpoints this virtual Harness does not project
     * (settings, plugins, models, credentials, …). A real Harness workspace
     * serves them from the Host; without this fallback the native Client would
     * see `method-not-found` for every global surface and can fail its render.
     */
    private readonly hostCarrier?: RemoteTypertGatewayTarget,
    private readonly historyCache: AcpSessionHistoryCache = new AcpSessionHistoryCache(),
    sessionOrders = new Map<string, string[]>(),
  ) {
    const owner = this
    const backendLabel = () => acpBackendLabel(this.backend)

    this.titles = new AcpSessionTitles(backend, client, this.sessions, (sessionId, title) => {
      const session = this.sessions.get(sessionId)
      if (session !== undefined) this.history.syncSessionCache(session)
      this.publishProjection(sessionId, 'title', title)
    })

    this.events = new AcpEventCarrier({
      archivedSessionIds: this.archivedSessionIds,
      workspaceStreams: this.workspaceStreams,
      visibleWorkspaces: () => owner.workspaceSessions.visibleWorkspaces(),
      controlStreams: this.controlStreams,
      eventStreams: this.eventStreams,
      get selectedWorkspaceId() { return owner.workspaceSessions.selectedWorkspaceId },
      workspaceById: this.workspaceById,
      backendLabel,
      pendingApprovals: this.pendingApprovals,
      client: this.client,
      sessions: this.sessions,
      nextProjectionSeq: () => owner.nextProjectionSeq(),
      pinnedSessionIds: this.pinnedSessionIds,
    })

    this.history = new AcpVirtualHistory({
      client: this.client,
      backend: this.backend,
      historyCache: this.historyCache,
      selectedModels: this.selectedModels,
      selectedPermissions: this.selectedPermissions,
      imageAttachments: this.imageAttachments,
      lookupSession: sessionId => owner.workspaceSessions.lookupSession(sessionId),
      rememberOpenedSession: sessionId => owner.workspaceSessions.rememberOpenedSession(sessionId),
      modelSelectionProjection: sessionId => owner.promptCommands.modelSelectionProjection(sessionId),
      permissionsProjection: sessionId => owner.promptCommands.permissionsProjection(sessionId),
      applyPromptTitle: (session, text) => owner.titles.applyPrompt(session, text),
    })

    this.workspaceSessions = new AcpWorkspaceSessions({
      sessionOrders,
      publishOrder: workspaceIds => {
        for (const queue of this.workspaceStreams) queue.push({ type: 'order', workspaceIds })
      },
      client: this.client,
      backend: this.backend,
      workspaceById: this.workspaceById,
      sessions: this.sessions,
      archivedSessionIds: this.archivedSessionIds,
      pinnedSessionIds: this.pinnedSessionIds,
      titles: this.titles,
      isClosed: () => owner.closed,
      backendLabel,
      emitRemoteEvent: (event, args) => owner.events.emitRemoteEvent(event, args),
      publishProjection: (sessionId, key, value, seq) => owner.publishProjection(sessionId, key, value, seq),
      nextProjectionSeq: sessionId => owner.nextProjectionSeq(sessionId),
      publishWorkspaceBaseline: () => owner.publishWorkspaceBaseline(),
      modelSelectionProjection: sessionId => owner.promptCommands.modelSelectionProjection(sessionId),
      permissionsProjection: sessionId => owner.promptCommands.permissionsProjection(sessionId),
      hydrateSession: session => owner.history.hydrateSession(session),
      syncSessionCache: session => owner.history.syncSessionCache(session),
      deleteCachedSession: sessionId => {
        owner.promptCommands.uploads.clear(sessionId)
        owner.history.deleteCachedSession(sessionId)
      },
    })

    this.live = new AcpLiveProjection({
      lookupSession: sessionId => owner.workspaceSessions.lookupSession(sessionId),
      sessions: this.sessions,
      hydrateSession: session => owner.history.hydrateSession(session),
      historyPage: (session, options) => owner.history.historyPage(session, options),
      follows: this.follows,
      backend: this.backend,
      modelSelectionProjection: sessionId => owner.promptCommands.modelSelectionProjection(sessionId),
      client: this.client,
      emitRemoteEvent: (event, args) => owner.events.emitRemoteEvent(event, args),
      selectedModels: this.selectedModels,
      publishProjection: (sessionId, key, value, seq) => owner.publishProjection(sessionId, key, value, seq),
      nextProjectionSeq: sessionId => owner.nextProjectionSeq(sessionId),
      refreshSessionTitle: session => owner.titles.refresh(session),
      applySessionTitle: (session, title) => owner.titles.applyNative(session, title),
      publishWorkspaceBaseline: () => owner.publishWorkspaceBaseline(),
      pendingApprovals: this.pendingApprovals,
      emitApproval: input => owner.events.emitApproval(input),
      modelSelection: sessionId => owner.promptCommands.modelSelection(sessionId),
      permissionsProjection: sessionId => owner.promptCommands.permissionsProjection(sessionId),
      rememberOpenedSession: sessionId => owner.workspaceSessions.rememberOpenedSession(sessionId),
      syncSessionCache: (session, appendedEvent) => owner.history.syncSessionCache(session, appendedEvent),
    })

    this.promptCommands = new AcpPromptCommands({
      isClosed: () => owner.closed,
      client: this.client,
      backend: this.backend,
      sessions: this.sessions,
      follows: this.follows,
      selectedModels: this.selectedModels,
      selectedPermissions: this.selectedPermissions,
      imageAttachments: this.imageAttachments,
      live: this.live,
      events: this.events,
      titles: this.titles,
      backendLabel,
      lookupSession: sessionId => owner.workspaceSessions.lookupSession(sessionId),
      resolveSessionId: rawId => owner.workspaceSessions.resolveSessionId(rawId),
      preferredSessionId: () => owner.workspaceSessions.preferredSessionId(),
      hydrateSession: session => owner.history.hydrateSession(session),
      syncSessionCache: session => owner.history.syncSessionCache(session),
      cacheImageAttachments: (sessionId, content) => owner.history.cacheImageAttachments(sessionId, content),
      publishProjection: (sessionId, key, value, seq) => owner.publishProjection(sessionId, key, value, seq),
      nextProjectionSeq: sessionId => owner.nextProjectionSeq(sessionId),
      publishWorkspaceBaseline: () => owner.publishWorkspaceBaseline(),
    })

    this.rpcContext = {
      client: this.client,
      backend: this.backend,
      hostCarrier: this.hostCarrier,
      workspaceById: this.workspaceById,
      sessions: this.sessions,
      archivedSessionIds: this.archivedSessionIds,
      pinnedSessionIds: this.pinnedSessionIds,
      events: this.events,
      history: this.history,
      workspaceSessions: this.workspaceSessions,
      promptCommands: this.promptCommands,
      backendLabel,
    }

    this.unsubscribeArchived = client.onSessionArchived?.(data => {
      if (this.closed || data.backend !== this.backend) return
      this.workspaceSessions.applyArchived(`${sessionPrefix(this.backend)}${data.sessionId}`)
    })
  }

  static remote(
    core: ConstructorParameters<typeof AgentAcpClient>[0],
    host: { deviceId: string; name: string },
    backend: AcpCatalogBackend = 'cursor',
    capabilities: readonly string[] = [],
    hostCarrier?: RemoteTypertGatewayTarget,
    historyCache?: AcpSessionHistoryCache,
    sessionOrders?: Map<string, string[]>,
  ): AcpVirtualHarness {
    return new AcpVirtualHarness(new AgentAcpClient(core, capabilities), host, backend, hostCarrier, historyCache, sessionOrders)
  }

  get openedSessionId(): string | undefined {
    return this.workspaceSessions.openedSessionId
  }

  get openedSessions(): ReadonlyMap<string, string> {
    return this.workspaceSessions.openedSessions
  }

  private async loadWorkspaceCatalog(signal?: AbortSignal): Promise<void> {
    if (this.workspaceById.size > 0) return
    const items = await discoverAcpVirtualWorkspaces(this.client, this.backend, signal)
    signal?.throwIfAborted()
    for (const item of items) this.workspaceSessions.rememberWorkspace(item)
  }

  workspaces(): Promise<AcpVirtualWorkspaceView[]> {
    return this.workspaceSessions.workspaces()
  }

  async selectWorkspace(workspaceId: string, signal?: AbortSignal): Promise<AcpVirtualWorkspaceView> {
    await this.loadWorkspaceCatalog(signal)
    return this.workspaceSessions.selectWorkspace(workspaceId)
  }

  async selectOrCreateWorkspace(path: string, title?: string, signal?: AbortSignal): Promise<AcpVirtualWorkspaceView> {
    await this.loadWorkspaceCatalog(signal)
    return this.workspaceSessions.selectOrCreateWorkspace(path, title)
  }

  preferredSessionId(preferredSessionId?: string): Promise<string | undefined> {
    return this.workspaceSessions.preferredSessionId(preferredSessionId)
  }

  async assertDesktopUploadSession(sessionId: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted()
    nativeAcpId(sessionId, this.backend)
    const session = this.sessions.get(sessionId)
    const workspace = [...this.workspaceById.values()].find(item => item.sessionIds.includes(sessionId))
    if (this.closed || !session || !workspace || this.archivedSessionIds.has(sessionId)
      || (workspace.workspaceId !== this.workspaceSessions.selectedWorkspaceId && sessionId !== this.openedSessionId)) {
      throw new Error('The selected ACP session is no longer in this workspace.')
    }
    return session.cwd
  }

  registerDesktopUpload(sessionId: string, receiptId: string, part: Record<string, unknown>): void {
    this.promptCommands.registerDesktopUpload(sessionId, receiptId, part)
  }

  async invoke(request: TypertGatewayRequest): Promise<unknown> {
    const result = await this.dispatch(
      `${request.namespace}/${request.method}`,
      { args: request.args },
      request.signal ?? new AbortController().signal,
    )
    if (result.ok) return result.value
    throw Object.assign(new Error(result.error.message), {
      isDSHRemoteError: true as const,
      code: result.error.code,
      details: result.error.details,
    })
  }

  dispatch(endpoint: string, payload: unknown, signal: AbortSignal): Promise<TypertRpcResult> {
    return dispatchAcpVirtualRpc(this.rpcContext, endpoint, payload, signal)
  }

  async open(endpoint: string, payload: unknown, signal: AbortSignal): Promise<AsyncIterable<unknown>> {
    const args = carrierArgs(payload)
    if (ACP_TOOL_STREAM_ENDPOINTS.some(item => item === endpoint)) {
      const sessionId = requiredString(args.workspaceFileScopeId ?? args.agentId ?? args.sessionId, 'sessionId')
      const queue = new AsyncValueQueue(signal)
      const stream = await this.client.openStream(nativeAcpId(sessionId, this.backend), frame => {
        if (frame.frame.method === 'dsh/workspaceTool') queue.push(record(frame.frame.params).value)
      }, () => queue.close(), signal, { backend: this.backend, endpoint: endpoint as typeof ACP_TOOL_STREAM_ENDPOINTS[number], args })
      return queue.iterate(() => { void stream.close().catch(() => undefined) })
    }
    if (endpoint === 'workspace/follow') return this.events.workspaceFollow(signal)
    if (endpoint === 'session/control') return this.events.sessionControl(signal)
    if (endpoint === 'session/follow') return this.live.sessionFollow(requestArg(args), signal)
    if (endpoint === '$events') return this.events.remoteEvents(signal)
    if (endpoint === 'job/list' || endpoint === 'job/follow') return this.events.emptyJobStream(endpoint, signal)
    if (this.hostCarrier !== undefined && isAllowedHostCarrierOpen(endpoint)) {
      return this.hostCarrier.open(endpoint, payload, signal)
    }
    throw Object.assign(new Error(`${acpBackendLabel(this.backend)} virtual Harness does not implement stream ${endpoint}.`), {
      isDSHRemoteError: true as const,
      code: 'method-not-found',
      details: {},
    })
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.promptCommands.uploads.clear()
    for (const session of this.sessions.values()) {
      if (session.hydrated || session.events.length > 0) this.history.syncSessionCache(session)
    }
    this.titles.close()
    this.unsubscribeArchived?.()
    for (const stream of this.workspaceStreams) stream.close()
    for (const stream of this.controlStreams) stream.close()
    for (const stream of this.eventStreams.values()) stream.close()
    this.workspaceStreams.clear()
    this.controlStreams.clear()
    this.eventStreams.clear()
    const follows = [...this.follows]
    this.follows.clear()
    for (const follow of follows) {
      follow.closed = true
      follow.queue.close()
      await follow.close?.().catch(() => undefined)
    }
    this.pendingApprovals.clear()
    this.imageAttachments.clear()
  }

  private publishWorkspaceBaseline(): void {
    for (const queue of this.workspaceStreams) {
      for (const workspace of this.workspaceSessions.visibleWorkspaces()) {
        queue.push({ type: 'environment', environment: nativeEnvironment(workspace) })
        queue.push({ type: 'upsert', workspace: nativeWorkspace(workspace) })
      }
      queue.push({ type: 'archived', archivedSessionIds: [...this.archivedSessionIds] })
      queue.push({ type: 'pinned', pinnedSessionIds: [...this.pinnedSessionIds] })
    }
  }

  private publishProjection(
    sessionId: string,
    key: string,
    value: unknown,
    seq = this.nextProjectionSeq(sessionId),
  ): void {
    this.events.publishProjection(sessionId, key, value, seq)
  }

  private nextProjectionSeq(sessionId?: string): number {
    this.lastProjectionSeq += 1
    if (sessionId !== undefined) {
      const session = this.workspaceSessions.lookupSession(sessionId)
      if (session !== undefined) session.projectionSeq = this.lastProjectionSeq
    }
    return this.lastProjectionSeq
  }
}

export { acpCwdWorkspaceId, discoverAcpVirtualWorkspaces, modelCatalog } from './virtual-catalog.js'
export type { AcpVirtualWorkspaceView } from './virtual-catalog.js'
export type { AcpClientLike } from './virtual-contract.js'
