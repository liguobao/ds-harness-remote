import { acpImageLimits } from './image-content.js'
import { acpBackendLabel, createAcpWorkspaceView, nativeWorkspace, recreateWorkspaceFromId } from './virtual-catalog.js'
import type { AcpCatalogBackend, AcpModelSelection, AcpVirtualWorkspaceView } from './virtual-catalog.js'
import { extractSessionId, failure, nativeAcpId, optionalPositiveInteger, requiredString, sessionPrefix, string, success } from './virtual-contract.js'
import type { AcpClientLike, AcpSessionState, JsonRecord } from './virtual-contract.js'
import { contextPressureProjection } from './virtual-live.js'
import type { AcpSessionTitles } from './virtual-titles.js'

const STRICT_DISCOVERY_BACKENDS = new Set<string>(['pi', 'claude', 'hermes', 'kimi', 'copilot'])
type DiscoveredSessionItem = { conversationId: string; title: string; createdAt: number; updatedAt: number; pinned?: boolean }

export interface AcpWorkspaceSessionsContext {
  readonly client: AcpClientLike
  readonly backend: AcpCatalogBackend
  readonly workspaceById: Map<string, AcpVirtualWorkspaceView>
  readonly sessions: Map<string, AcpSessionState>
  readonly archivedSessionIds: Set<string>
  readonly pinnedSessionIds: Set<string>
  readonly titles: AcpSessionTitles
  readonly isClosed: () => boolean
  readonly backendLabel: () => string
  readonly emitRemoteEvent: (event: string, args: unknown[]) => void
  readonly publishProjection: (sessionId: string, key: string, value: unknown, seq?: number) => void
  readonly nextProjectionSeq: (sessionId?: string) => number
  readonly publishWorkspaceBaseline: () => void
  readonly modelSelectionProjection: (sessionId: string) => { lastUsed: AcpModelSelection; next: AcpModelSelection }
  readonly permissionsProjection: (sessionId: string) => unknown
  readonly hydrateSession: (session: AcpSessionState) => Promise<void>
  readonly syncSessionCache: (session: AcpSessionState) => void
  readonly deleteCachedSession: (sessionId: string) => void
}

function isMethodNotFoundError(err: unknown): boolean {
  const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined
  return code === 'METHOD_NOT_FOUND' || code === 'method-not-found' || code === -32601
}

function matchesSessionQuery(session: AcpSessionState, query: string): boolean {
  if (!query) return true
  if ((session.title ?? '').toLowerCase().includes(query) || session.cwd.toLowerCase().includes(query)) return true
  return session.events.some(entry => JSON.stringify(entry.event.data ?? '').toLowerCase().includes(query))
}

export class AcpWorkspaceSessions {
  private _selectedWorkspaceId?: string
  private lastOpenedSessionId?: string
  private readonly openedWorkspaceSessions = new Map<string, string>()
  private readonly workspaceOrder: string[] = []
  private hasExplicitWorkspaceOrder = false

  constructor(private readonly ctx: AcpWorkspaceSessionsContext) {}

  get selectedWorkspaceId(): string | undefined { return this._selectedWorkspaceId }
  get openedSessionId(): string | undefined { return this.lastOpenedSessionId }
  get openedSessions(): ReadonlyMap<string, string> { return new Map(this.openedWorkspaceSessions) }

  private workspaceNotFound(): unknown {
    return failure('workspace-not-found', `The ${this.ctx.backendLabel()} virtual Workspace was not found.`)
  }

  rememberOpenedSession(sessionId: string): void {
    if (this.ctx.isClosed()) return
    this.lastOpenedSessionId = sessionId
    for (const workspace of this.ctx.workspaceById.values()) {
      if (!workspace.sessionIds.includes(sessionId)) continue
      this.openedWorkspaceSessions.delete(workspace.workspaceId)
      this.openedWorkspaceSessions.set(workspace.workspaceId, sessionId)
      if (this.openedWorkspaceSessions.size > 64) this.openedWorkspaceSessions.delete(this.openedWorkspaceSessions.keys().next().value!)
    }
  }

  async workspaces(): Promise<AcpVirtualWorkspaceView[]> {
    for (const workspace of this.ctx.workspaceById.values()) this.sortWorkspaceSessions(workspace)
    return [...this.ctx.workspaceById.values()]
  }

  visibleWorkspaces(): AcpVirtualWorkspaceView[] {
    for (const workspace of this.ctx.workspaceById.values()) this.sortWorkspaceSessions(workspace)
    const ordered: AcpVirtualWorkspaceView[] = []
    for (const id of this.workspaceOrder) {
      const item = this.ctx.workspaceById.get(id)
      if (item !== undefined) ordered.push(item)
    }
    for (const item of this.ctx.workspaceById.values()) {
      if (!ordered.some(existing => existing.workspaceId === item.workspaceId)) ordered.push(item)
    }
    if (this.hasExplicitWorkspaceOrder || this._selectedWorkspaceId === undefined) return ordered
    const selected = this.ctx.workspaceById.get(this._selectedWorkspaceId)
    return selected === undefined ? ordered : [selected, ...ordered.filter(item => item.workspaceId !== selected.workspaceId)]
  }

  rememberWorkspace(workspace: AcpVirtualWorkspaceView): void {
    this.ctx.workspaceById.set(workspace.workspaceId, workspace)
    if (!this.workspaceOrder.includes(workspace.workspaceId)) this.workspaceOrder.push(workspace.workspaceId)
  }

  async selectWorkspace(workspaceId: string): Promise<AcpVirtualWorkspaceView> {
    const workspace = this.ctx.workspaceById.get(workspaceId) ?? recreateWorkspaceFromId(workspaceId, this.ctx.backend)
    if (workspace === undefined) throw new Error(`The selected ${this.ctx.backendLabel()} workspace is no longer available.`)
    return this.activateWorkspace(workspace)
  }

  /** Project only the session just verified by the Host's workspace-scoped status call.
   * It may be older than the initial catalog page. Never bootstrap a blank session here. */
  selectVerifiedSession(workspaceId: string, sessionId: string): AcpVirtualWorkspaceView {
    const workspace = recreateWorkspaceFromId(workspaceId, this.ctx.backend)
    const nativeId = nativeAcpId(sessionId, this.ctx.backend)
    if (!workspace || workspace.workspaceId !== workspaceId || this.ctx.isClosed()
      || this.ctx.archivedSessionIds.has(sessionId) || this.ctx.sessions.has(sessionId)) {
      throw new Error('The selected ACP session is unavailable.')
    }
    this.registerSession(nativeId, workspace.path, undefined, 0, 0, false)
    workspace.sessionIds = [sessionId]
    workspace.sessionCount = 1
    this.rememberWorkspace(workspace)
    this._selectedWorkspaceId = workspaceId
    this.rememberOpenedSession(sessionId)
    this.ctx.publishWorkspaceBaseline()
    return workspace
  }

  async selectOrCreateWorkspace(path: string, title?: string): Promise<AcpVirtualWorkspaceView> {
    const trimmed = path.trim()
    if (trimmed.length === 0) throw new Error(`A ${this.ctx.backendLabel()} working directory is required.`)
    const existing = [...this.ctx.workspaceById.values()].find(item => item.path === trimmed)
    return this.activateWorkspace(existing ?? await this.buildNewWorkspace(trimmed, title))
  }

  private async buildNewWorkspace(trimmedPath: string, title?: string): Promise<AcpVirtualWorkspaceView> {
    let persisted: { path: string; title?: string } | undefined
    if (this.ctx.client.createWorkspace !== undefined) {
      try { persisted = await this.ctx.client.createWorkspace(trimmedPath, this.ctx.backend, title) }
      catch (err) { if (!isMethodNotFoundError(err)) throw err }
    }
    return createAcpWorkspaceView(persisted?.path ?? trimmedPath, this.ctx.backend, persisted?.title ?? title)
  }

  private async activateWorkspace(workspace: AcpVirtualWorkspaceView): Promise<AcpVirtualWorkspaceView> {
    this.rememberWorkspace(workspace)
    this._selectedWorkspaceId = workspace.workspaceId
    await this.discoverAndAttachSessions(workspace)
    if (workspace.sessionIds.length === 0) await this.ensureInitialSession(workspace)
    this.ctx.publishWorkspaceBaseline()
    return this.ctx.workspaceById.get(workspace.workspaceId) ?? workspace
  }

  async createWorkspace(request: JsonRecord): Promise<unknown> {
    const path = string(request.path)?.trim()
    const title = string(request.title)?.trim()
    if (!path) return failure('bad-request', `A ${this.ctx.backendLabel()} working directory is required.`)
    const workspace = await this.selectOrCreateWorkspace(path, title)
    this.ctx.publishWorkspaceBaseline()
    return success({ workspace: nativeWorkspace(workspace), created: true })
  }

  async renameWorkspace(request: JsonRecord): Promise<unknown> {
    const workspaceId = requiredString(request.workspaceId, 'workspaceId')
    const title = string(request.title)?.trim()
    const workspace = this.ctx.workspaceById.get(workspaceId)
    if (workspace === undefined) return this.workspaceNotFound()
    if (!title) return failure('bad-request', 'A Workspace name is required.')
    if (this.ctx.client.renameWorkspace !== undefined) await this.ctx.client.renameWorkspace(workspace.path, this.ctx.backend, title)
    const next = { ...workspace, title, updatedAt: new Date().toISOString() }
    this.ctx.workspaceById.set(workspaceId, next)
    this.ctx.publishWorkspaceBaseline()
    return success({ workspace: nativeWorkspace(next) })
  }

  async deleteWorkspace(request: JsonRecord): Promise<unknown> {
    const workspaceId = requiredString(request.workspaceId, 'workspaceId')
    const workspace = this.ctx.workspaceById.get(workspaceId)
    if (workspace === undefined) return this.workspaceNotFound()
    if (this.ctx.client.deleteWorkspace !== undefined) await this.ctx.client.deleteWorkspace(workspace.path, this.ctx.backend)
    this.ctx.workspaceById.delete(workspaceId)
    const idx = this.workspaceOrder.indexOf(workspaceId)
    if (idx !== -1) this.workspaceOrder.splice(idx, 1)
    if (this._selectedWorkspaceId === workspaceId) this._selectedWorkspaceId = this.visibleWorkspaces()[0]?.workspaceId
    this.ctx.publishWorkspaceBaseline()
    return success({ workspaceIds: this.visibleWorkspaces().map(item => item.workspaceId) })
  }

  async reorderWorkspaces(request: JsonRecord): Promise<unknown> {
    const workspaceId = requiredString(request.workspaceId, 'workspaceId')
    const beforeWorkspaceId = string(request.beforeWorkspaceId)
    const current = this.visibleWorkspaces().map(item => item.workspaceId)
    if (!current.includes(workspaceId)) return this.workspaceNotFound()
    const remaining = current.filter(id => id !== workspaceId)
    const targetIdx = beforeWorkspaceId !== undefined ? remaining.indexOf(beforeWorkspaceId) : -1
    if (targetIdx === -1) remaining.push(workspaceId)
    else remaining.splice(targetIdx, 0, workspaceId)
    this.workspaceOrder.splice(0, this.workspaceOrder.length, ...remaining)
    this.hasExplicitWorkspaceOrder = true
    if (this.ctx.client.reorderWorkspaces !== undefined) {
      const paths = remaining.map(id => this.ctx.workspaceById.get(id)?.path).filter((p): p is string => p !== undefined)
      await this.ctx.client.reorderWorkspaces(this.ctx.backend, paths)
    }
    this.ctx.publishWorkspaceBaseline()
    return success({ workspaceIds: remaining })
  }

  async workspaceForSession(request: JsonRecord): Promise<unknown> {
    const sessionId = string(request.sessionId)
    const workspace = [...this.ctx.workspaceById.values()].find(item => sessionId !== undefined && item.sessionIds.includes(sessionId))
    return workspace === undefined
      ? this.workspaceNotFound()
      : success({ workspace: nativeWorkspace(workspace) })
  }

  async preferredSessionId(preferred = this.openedWorkspaceSessions.get(this._selectedWorkspaceId ?? '')): Promise<string | undefined> {
    const selected = this._selectedWorkspaceId === undefined ? undefined : this.ctx.workspaceById.get(this._selectedWorkspaceId)
    const sessionIds = selected?.sessionIds ?? []
    if (preferred !== undefined && sessionIds.includes(preferred) && !this.ctx.archivedSessionIds.has(preferred)) return preferred
    return this.findLatestIdleNonBlankSession(sessionIds) ?? this.findFirstIdleSession(sessionIds) ?? sessionIds[0] ?? sessionIds.at(-1)
  }

  private findLatestIdleNonBlankSession(sessionIds: string[]): string | undefined {
    let bestSessionId: string | undefined
    let bestUpdatedAt = -1
    for (const sessionId of sessionIds) {
      const session = this.ctx.sessions.get(sessionId)
      if (session !== undefined && !session.running && !session.blank && session.updatedAt > bestUpdatedAt) {
        bestUpdatedAt = session.updatedAt
        bestSessionId = sessionId
      }
    }
    return bestSessionId
  }

  private findFirstIdleSession(sessionIds: string[]): string | undefined {
    for (const sessionId of sessionIds) {
      const session = this.ctx.sessions.get(sessionId)
      if (session !== undefined && !session.running) return sessionId
    }
    return undefined
  }

  pinSession(request: JsonRecord): Promise<unknown> { return this.updatePinnedSession(request, 'pin') }
  unpinSession(request: JsonRecord): Promise<unknown> { return this.updatePinnedSession(request, 'unpin') }

  private async updatePinnedSession(request: JsonRecord, action: 'pin' | 'unpin'): Promise<unknown> {
    const sessionId = this.resolveSessionId(extractSessionId(request))
    const remoteCall = action === 'pin' ? this.ctx.client.pinSession : this.ctx.client.unpinSession
    if (remoteCall !== undefined) {
      const updated = await remoteCall.call(this.ctx.client, nativeAcpId(sessionId, this.ctx.backend), this.ctx.backend)
      const prefix = sessionPrefix(this.ctx.backend)
      this.ctx.pinnedSessionIds.clear()
      for (const raw of updated) this.ctx.pinnedSessionIds.add(raw.startsWith(prefix) ? raw : `${prefix}${raw}`)
    } else if (action === 'pin') this.ctx.pinnedSessionIds.add(sessionId)
    else this.ctx.pinnedSessionIds.delete(sessionId)
    this.ctx.publishWorkspaceBaseline()
    return success({ pinnedSessionIds: [...this.ctx.pinnedSessionIds] })
  }

  searchSessions(request: JsonRecord): { items: unknown[]; hasMore: boolean } {
    const query = (string(request.query) ?? '').trim().toLowerCase()
    const workspaceId = string(request.workspaceId)
    const allowedWorkspace = workspaceId !== undefined ? this.ctx.workspaceById.get(workspaceId) : undefined
    const allowedIds = allowedWorkspace !== undefined ? new Set(allowedWorkspace.sessionIds) : undefined
    const limit = optionalPositiveInteger(request.limit) ?? 30
    const matched = [...this.ctx.sessions.values()]
      .filter(s => !this.ctx.archivedSessionIds.has(s.sessionId) && (allowedIds === undefined || allowedIds.has(s.sessionId)) && matchesSessionQuery(s, query))
      .sort((a, b) => b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId))
    const slice = matched.slice(0, limit).map(session => this.sessionSummary(session, session.projectionSeq ?? -1))
    return { items: slice, hasMore: matched.length > slice.length }
  }

  async forkSession(request: JsonRecord, signal: AbortSignal): Promise<unknown> {
    const source = this.lookupSession(extractSessionId(request))
    if (source === undefined) return failure('session-not-found', 'The Session was not found.')
    if (this.ctx.client.forkSession === undefined) return failure('fork-unavailable', `${this.ctx.backendLabel()} Remote does not support session fork yet.`)
    const forked = await this.ctx.client.forkSession(source.acpSessionId, this.ctx.backend, signal)
    const session = this.registerSession(forked.sessionId, source.cwd, source.title ? `${source.title} (fork)` : undefined, Date.now(), Date.now(), source.blank)
    if (source.modes !== undefined) session.modes = { ...source.modes }
    if (source.agentPreset !== undefined) session.agentPreset = source.agentPreset
    this.announceNewSession(session, source.cwd)
    return success({ sessionId: session.sessionId })
  }

  async archiveSession(request: JsonRecord): Promise<unknown> {
    const sessionId = extractSessionId(request)
    if (this.ctx.backend !== 'opencode') return failure('archive-unavailable', `Native session archiving is unavailable for ${this.ctx.backendLabel()}.`)
    if (!this.ctx.client.supportsArchive?.(this.ctx.backend) || !this.ctx.client.archiveSession) {
      return failure('archive-unavailable', 'Update the Host plugin to archive OpenCode conversations.')
    }
    await this.ctx.client.archiveSession(nativeAcpId(sessionId, this.ctx.backend), this.ctx.backend)
    this.applyArchived(sessionId)
    return success({ archivedSessionIds: [...this.ctx.archivedSessionIds] })
  }

  applyArchived(sessionId: string): void {
    this.ctx.archivedSessionIds.add(sessionId)
    this.ctx.deleteCachedSession(sessionId)
    for (const [workspaceId, workspace] of this.ctx.workspaceById) {
      if (!workspace.sessionIds.includes(sessionId)) continue
      const sessionIds = workspace.sessionIds.filter(id => id !== sessionId)
      this.ctx.workspaceById.set(workspaceId, { ...workspace, sessionIds, sessionCount: sessionIds.length, updatedAt: new Date().toISOString() })
    }
    this.ctx.emitRemoteEvent('api-session/removed', [sessionId])
    this.ctx.publishWorkspaceBaseline()
  }

  async createSession(request: JsonRecord, signal: AbortSignal): Promise<unknown> {
    const workspaceId = string(request.workspaceId) ?? this._selectedWorkspaceId
    const workspace = workspaceId === undefined ? undefined : this.ctx.workspaceById.get(workspaceId)
    const cwd = string(request.cwd) ?? workspace?.path
    if (cwd === undefined) return this.workspaceNotFound()
    const requestedSessionId = string(request.sessionId)
    const reusable = requestedSessionId === undefined ? undefined : this.ctx.sessions.get(requestedSessionId)
    if (reusable !== undefined && reusable.cwd === cwd && reusable.blank && !reusable.running) return success({ sessionId: reusable.sessionId })
    const created = await this.ctx.client.createSession(cwd, 'agent', this.ctx.backend, signal)
    if (this.ctx.backend !== 'cursor' && this.ctx.sessions.has(`${sessionPrefix(this.ctx.backend)}${created.sessionId}`)) {
      return failure('session-already-exists', 'The backend returned an existing conversation for a new Session.')
    }
    const session = this.registerSession(created.sessionId, cwd, workspace?.title)
    this.announceNewSession(session, cwd)
    return success({ sessionId: session.sessionId })
  }

  private announceNewSession(session: AcpSessionState, cwd: string): void {
    this.attachSessionToWorkspace(cwd, session.sessionId)
    this.ctx.publishWorkspaceBaseline()
    const summarySeq = this.ctx.nextProjectionSeq(session.sessionId)
    this.ctx.emitRemoteEvent('api-session/added', [this.sessionSummary(session, summarySeq)])
    this.ctx.publishProjection(session.sessionId, 'title', session.title ?? this.ctx.backendLabel(), this.ctx.nextProjectionSeq(session.sessionId))
    this.ctx.publishProjection(session.sessionId, 'modelSelection', this.ctx.modelSelectionProjection(session.sessionId), this.ctx.nextProjectionSeq(session.sessionId))
  }

  registerSession(acpSessionId: string, cwd: string, title?: string, createdAt = Date.now(), updatedAt = Date.now(), blank = true): AcpSessionState {
    const nativeTitle = this.ctx.titles.nativeTitle(title)
    const session: AcpSessionState = {
      sessionId: `${sessionPrefix(this.ctx.backend)}${acpSessionId}`, acpSessionId, cwd,
      ...(nativeTitle === undefined ? {} : { title: nativeTitle }), blank, running: false, createdAt, updatedAt, events: [],
    }
    this.ctx.sessions.set(session.sessionId, session)
    return session
  }

  async discoverAndAttachSessions(workspace: AcpVirtualWorkspaceView): Promise<void> {
    const previousTitles = new Map([...this.ctx.sessions].map(([id, session]) => [id, session.title]))
    try {
      for (const item of await this.fetchDiscoveredSessions(workspace.path)) this.mergeDiscoveredSession(workspace, item, previousTitles)
      workspace.sessionCount = workspace.sessionIds.length
      this.sortWorkspaceSessions(workspace)
      workspace.updatedAt = new Date().toISOString()
    } catch (error) { if (STRICT_DISCOVERY_BACKENDS.has(this.ctx.backend)) throw error }
  }

  private async fetchDiscoveredSessions(cwd: string): Promise<DiscoveredSessionItem[]> {
    if (this.ctx.client.listSessions === undefined) return []
    try { return await this.ctx.client.listSessions(cwd, this.ctx.backend, 30) }
    catch (error) { if (STRICT_DISCOVERY_BACKENDS.has(this.ctx.backend)) throw error; return [] }
  }

  private mergeDiscoveredSession(workspace: AcpVirtualWorkspaceView, item: DiscoveredSessionItem, previousTitles: ReadonlyMap<string, string | undefined>): void {
    const sessionId = `${sessionPrefix(this.ctx.backend)}${item.conversationId}`
    const existing = this.ctx.sessions.get(sessionId) ?? this.registerSession(item.conversationId, workspace.path, item.title, item.createdAt, item.updatedAt, false)
    if (Number.isFinite(item.updatedAt)) existing.updatedAt = Math.max(existing.updatedAt, item.updatedAt)
    if (!previousTitles.has(sessionId) || existing.title === previousTitles.get(sessionId)) this.ctx.titles.applyNative(existing, item.title)
    if (item.pinned) this.ctx.pinnedSessionIds.add(sessionId)
    if (!this.ctx.archivedSessionIds.has(sessionId) && !workspace.sessionIds.includes(sessionId)) workspace.sessionIds.push(sessionId)
  }

  attachSessionToWorkspace(cwd: string, sessionId: string): void {
    const workspace = [...this.ctx.workspaceById.values()].find(item => item.path === cwd) ?? createAcpWorkspaceView(cwd, this.ctx.backend)
    const sessionIds = [sessionId, ...workspace.sessionIds.filter(id => id !== sessionId)]
    const next = { ...workspace, sessionIds, sessionCount: sessionIds.length, updatedAt: new Date().toISOString() }
    this.rememberWorkspace(next)
    if (this._selectedWorkspaceId === undefined) this._selectedWorkspaceId = next.workspaceId
  }

  async ensureInitialSession(workspace: AcpVirtualWorkspaceView): Promise<AcpSessionState> {
    const created = await this.ctx.client.createSession(workspace.path, 'agent', this.ctx.backend)
    const title = this.ctx.backend === 'antigravity' ? 'Antigravity' : this.ctx.backend === 'opencode' ? 'OpenCode' : workspace.title
    const session = this.registerSession(created.sessionId, workspace.path, title)
    this.announceNewSession(session, workspace.path)
    return session
  }

  async handleSessionList(): Promise<unknown[]> {
    for (const workspace of this.ctx.workspaceById.values()) {
      await this.discoverAndAttachSessions(workspace)
      if (workspace.sessionIds.length === 0) await this.ensureInitialSession(workspace)
    }
    return this.sessionSummaries()
  }

  sessionSummaries(): unknown[] {
    const selected = this._selectedWorkspaceId === undefined ? undefined : this.ctx.workspaceById.get(this._selectedWorkspaceId)
    const allowed = new Set(selected?.sessionIds ?? [...this.ctx.sessions.keys()])
    return [...this.ctx.sessions.values()]
      .filter(session => allowed.has(session.sessionId) && !this.ctx.archivedSessionIds.has(session.sessionId))
      .sort((a, b) => b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId))
      .map(session => this.sessionSummary(session, session.projectionSeq ?? -1))
  }

  sortWorkspaceSessions(workspace: AcpVirtualWorkspaceView): void {
    workspace.sessionIds.sort((a, b) => (this.ctx.sessions.get(b)?.updatedAt ?? 0) - (this.ctx.sessions.get(a)?.updatedAt ?? 0) || a.localeCompare(b))
  }

  sessionSummary(session: AcpSessionState, asOfSeq: number): JsonRecord {
    return {
      sessionId: session.sessionId, agentAvailable: true, running: session.running, blank: session.blank, cwd: session.cwd, updatedAt: session.updatedAt,
      projections: {
        kind: 'sequenced', asOfSeq,
        values: {
          title: session.title ?? acpBackendLabel(this.ctx.backend),
          sessionListMetadata: { blank: session.blank, lastPromptAt: null },
          modelSelection: this.ctx.modelSelectionProjection(session.sessionId),
          permissions: this.ctx.permissionsProjection(session.sessionId),
          imageLimits: acpImageLimits(this.ctx.backend),
          ...(session.agentPreset !== undefined ? { agentPreset: session.agentPreset } : {}),
          ...(session.todos !== undefined ? { todos: session.todos } : {}),
          ...(session.contextUsage !== undefined ? { contextPressure: contextPressureProjection(session.contextUsage) } : {}),
        },
      },
    }
  }

  async sessionProjections(request: JsonRecord): Promise<unknown> {
    const session = this.lookupSession(extractSessionId(request))
    if (session === undefined) return success(null)
    await this.ctx.hydrateSession(session)
    return success(this.sessionSummary(session, session.projectionSeq ?? -1).projections)
  }

  async renameSession(request: JsonRecord): Promise<unknown> {
    const title = string(request.title)?.trim()
    const session = this.lookupSession(extractSessionId(request))
    if (session === undefined) return failure('session-not-found', 'The Session was not found.')
    if (!title) return failure('bad-request', 'A Session title is required.')
    session.title = title
    session.titleOverridden = true
    session.updatedAt = Date.now()
    this.ctx.syncSessionCache(session)
    const seq = this.ctx.nextProjectionSeq(session.sessionId)
    this.ctx.publishProjection(session.sessionId, 'title', title, seq)
    return success({ title, seq })
  }

  lookupSession(sessionId: string): AcpSessionState | undefined {
    const direct = this.ctx.sessions.get(sessionId)
    return direct !== undefined ? direct : this.ctx.backend === 'cursor' ? undefined : this.ctx.sessions.get(`${sessionPrefix(this.ctx.backend)}${sessionId}`)
  }

  resolveSessionId(rawId: string): string {
    if (this.ctx.sessions.has(rawId)) return rawId
    const prefixed = `${sessionPrefix(this.ctx.backend)}${rawId}`
    if (this.ctx.sessions.has(prefixed)) return prefixed
    throw Object.assign(new Error('The Session was not found.'), { code: 'session-not-found' })
  }
}
