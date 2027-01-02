import { AgentAcpClient, CodexRemoteClient, type RemoteClientCore } from '@ds-harness-remote/client-core'
import { dshWebServicePortsSchema, type PluginRouteCallResult } from '@ds-harness-remote/protocol'
import type { AcpVirtualWorkspaceView } from './acp/virtual-harness.js'
import { acpCwdWorkspaceId, AcpVirtualHarness, discoverAcpVirtualWorkspaces } from './acp/virtual-harness.js'
import { hasAcpFeature, probeRemoteHostFeatures } from './client-capabilities.js'
import type {
  ConnectedRemote,
  HostAuthorizationControl,
  RemoteDirectoryListing,
  RemoteHostFeatures,
  RemoteWorkspaceSelection,
  RemoteWorkspaceView,
} from './client-runtime-contract.js'
import { ClientModeError, UploadSizeError, record, shortId } from './client-runtime-contract.js'
import { readRemoteWorkspaceBaseline, remoteWorkspaceTitle, workspaceRecordId } from './client-workspace-queries.js'
import { codexImageDimensions } from './codex/codex-image-codec.js'
import { parseCodexSessionId } from './codex/session-id.js'
import type { CodexVirtualWorkspaceView } from './codex/virtual-harness.js'
import { codexProjectWorkspaceId, CodexVirtualHarness, discoverCodexVirtualWorkspaces } from './codex/virtual-harness.js'
import { CodexManualOrder } from './codex/virtual-order.js'
import { legacyDesktopTarget } from './harness-carrier-compat.js'
import { harnessSessionGeneration, hasWorkspaceLocation } from './harness-version.js'
import { uuidV7 } from './ids.js'
import { withLocalMentions } from './local-mention-upload.js'
import type { SafeLogger } from './logging.js'
import { uploadRemoteBuffer } from './remote-file-upload.js'
import { RemoteTypertGateway } from './remote-typert-gateway.js'
import {
  AcpSessionHistoryCache,
  CodexSessionHistoryCache,
  RemoteSessionHistoryCache,
} from './session-history-cache.js'
import type { TypertGatewaySwitch } from './typert-gateway-switch.js'
import { formatWorkspaceUploadBytes, workspaceUploadMaxBytes } from './workspace-transfer-limits.js'

const HARNESS_HISTORY_CACHE_LIMIT = 16
const CODEX_VIEW_CACHE_LIMIT = 16
const ACP_VIEW_CACHE_LIMIT = 32
const OPENED_SESSION_MEMORY_LIMIT = 64
const DESKTOP_IMAGE_MAX_BYTES = 20 * 1024 * 1024
const SUPPORTED_IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

interface ParsedDesktopUpload {
  readonly endpoint: 'file' | 'image'
  readonly sessionId: string
  readonly data: string
  readonly name: string
  readonly mediaType: unknown
  readonly limit: number
  readonly relay: boolean
}

function touchLruEntry<K, V>(
  map: Map<K, V>,
  key: K,
  create: () => V,
  maxSize: number,
  onEvict?: (value: V) => void,
): V {
  const existing = map.get(key)
  const value = existing ?? create()
  if (existing !== undefined) map.delete(key)
  map.set(key, value)
  while (map.size > maxSize) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    const evicted = map.get(oldest)
    if (evicted !== undefined) onEvict?.(evicted)
    map.delete(oldest)
  }
  return value
}

function setLruEntry<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  map.delete(key)
  map.set(key, value)
  if (map.size > maxSize) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
}

function remoteAcpCapabilities(features: RemoteHostFeatures): string[] {
  return [
    ...(features.acpModelLoadsSession ? ['agent.acp.antigravity.model-load.v1'] : []),
    ...(features.acpOpencodeArchive ? ['agent.acp.opencode.archive.v1'] : []),
    ...(features.acpHistoryPage ? ['agent.acp.history.page.v1'] : []),
  ]
}

/** Collaborates with one ClientModeRuntime; manages Harness/CodeX/ACP workspaces, isolated caches, and plugin routes. */
export interface ClientWorkspaceSessionContext {
  readonly isClosed: () => boolean
  readonly connected: () => ConnectedRemote | undefined
  readonly gatewaySwitch: TypertGatewaySwitch
  readonly host: HostAuthorizationControl | undefined
  readonly logger: SafeLogger
  readonly status: () => Record<string, unknown>
  readonly ensureConnected: (targetDeviceId: string, signal?: AbortSignal, isCurrent?: () => boolean) => Promise<ConnectedRemote>
  readonly assertRemoteCurrent: (remote: ConnectedRemote, signal?: AbortSignal) => void
  readonly withToolRemote: <T>(
    targetDeviceId: string,
    signal: AbortSignal,
    query: (remote: ConnectedRemote, signal: AbortSignal) => Promise<T>,
  ) => Promise<T>
  readonly setRecoverable: (remote: ConnectedRemote | undefined) => void
  readonly clearClientAuthRequired: () => void
}

export class ClientWorkspaceSession {
  pendingWorkspaceSelection?: RemoteWorkspaceSelection
  codexCommandLocale = 'en'
  codexVirtual?: CodexVirtualHarness
  private codexVirtualSelection?: { targetDeviceId: string; workspaceId: string }
  private readonly codexOpenedSessions = new Map<string, string>()
  private codexOpenGeneration = 0
  cursorVirtual?: AcpVirtualHarness
  private cursorVirtualSelection?: { targetDeviceId: string; workspaceId: string; backend: string }
  private readonly acpOpenedSessions = new Map<string, string>()
  acpVirtualBackend = 'cursor'
  // Strict per-plane cache isolation: Harness (16), CodeX (16), ACP (32).
  private readonly remoteHistoryCaches = new Map<string, RemoteSessionHistoryCache>()
  private readonly codexViews = new Map<string, { history: CodexSessionHistoryCache; order: CodexManualOrder }>()
  private readonly acpViews = new Map<string, { history: AcpSessionHistoryCache; sessionOrders: Map<string, string[]> }>()
  private readonly featureProbePromises = new WeakMap<RemoteClientCore, Promise<RemoteHostFeatures>>()

  constructor(private readonly context: ClientWorkspaceSessionContext) {}

  activeBackend(): string {
    if (this.cursorVirtual !== undefined) return this.acpVirtualBackend
    return this.codexVirtual === undefined ? 'harness' : 'codex'
  }

  setCodexCommandLocale(locale: string): void {
    this.codexCommandLocale = locale
    this.codexVirtual?.setCommandLocale(locale)
  }

  async listRemoteDirectory(targetDeviceId: string, path?: string, signal?: AbortSignal): Promise<RemoteDirectoryListing> {
    const remote = await this.context.ensureConnected(targetDeviceId, signal)
    const value = await new RemoteTypertGateway(remote.client).invoke({
      namespace: 'directoryPicker',
      method: 'list',
      args: path === undefined ? {} : { path },
      ...(signal === undefined ? {} : { signal }),
    })
    return value as RemoteDirectoryListing
  }

  async listRemoteWorkspaces(targetDeviceId: string, signal?: AbortSignal): Promise<RemoteWorkspaceView[]> {
    const remote = await this.context.ensureConnected(targetDeviceId, signal)
    return readRemoteWorkspaceBaseline(new RemoteTypertGateway(remote.client), signal, 'recent')
  }

  async discoverToolWebServices(targetDeviceId: string, signal: AbortSignal): Promise<{ ports: number[] }> {
    return this.context.withToolRemote(targetDeviceId, signal, async (remote, activeSignal) => {
      if (!remote.features.dshWebService) return { ports: [] }
      return dshWebServicePortsSchema.parse(await remote.client.rpc('loopback.call', { op: 'describe' }, activeSignal))
    })
  }

  /** Read-only Agent discovery owns a temporary carrier, never the UI selection. */
  async discoverToolWorkspaces(targetDeviceId: string, signal: AbortSignal): Promise<{
    workspaces: Array<RemoteWorkspaceView & { backend: string }>
    unavailable: Array<{ backend: string; code: string }>
  }> {
    return this.context.withToolRemote(targetDeviceId, signal, async (remote, activeSignal) => {
      const workspaces: Array<RemoteWorkspaceView & { backend: string }> = []
      const unavailable: Array<{ backend: string; code: string }> = []
      const read = async (backend: string, query: () => Promise<RemoteWorkspaceView[]>) => {
        activeSignal.throwIfAborted()
        try {
          for (const row of await query()) {
            workspaces.push({ backend, workspaceId: row.workspaceId, path: row.path, title: row.title })
          }
        } catch {
          activeSignal.throwIfAborted()
          unavailable.push({ backend, code: 'BACKEND_UNAVAILABLE' })
        }
      }
      if (remote.features.remoteGateway) {
        await read('harness', () => readRemoteWorkspaceBaseline(new RemoteTypertGateway(remote.client), activeSignal))
      }
      if (remote.features.codex) {
        await read('codex', () => discoverCodexVirtualWorkspaces(new CodexRemoteClient(remote.client), activeSignal))
      }
      const knownAcpBackends = new Set<string>(['cursor', 'antigravity', 'pi', 'opencode', 'claude', 'hermes', 'kimi', 'copilot'])
      for (const wt of remote.features.workspaceTypes ?? []) {
        if (wt.id !== 'codex' && wt.id !== 'harness' && wt.available) knownAcpBackends.add(wt.id)
      }
      for (const backend of knownAcpBackends) {
        if (!hasAcpFeature(remote.features, backend)) continue
        // Use the existing ACP catalog RPC directly: optional UI discovery swallows
        // backend errors, whereas a tool must distinguish unavailable from empty.
        await read(backend, async () => {
          const rows = await new AgentAcpClient(remote.client).call('dsh/workspaceList', { backend }, activeSignal)
          if (!Array.isArray(rows)) throw new ClientModeError('INVALID_MESSAGE', 'Invalid workspace catalog.')
          return rows.map(row => {
            if (typeof row?.path !== 'string' || !row.path.trim()
              || (row.title !== undefined && typeof row.title !== 'string')) {
              throw new ClientModeError('INVALID_MESSAGE', 'Invalid workspace catalog row.')
            }
            return { workspaceId: acpCwdWorkspaceId(row.path, backend), path: row.path, title: row.title ?? remoteWorkspaceTitle(row.path) }
          })
        })
      }
      return { workspaces, unavailable }
    })
  }

  async openRemoteWorkspace(
    targetDeviceId: string,
    path: string,
    signal?: AbortSignal,
    existingWorkspaceId?: string,
  ): Promise<Record<string, unknown>> {
    if (existingWorkspaceId === undefined && path.trim() === '') {
      throw new ClientModeError('INVALID_MESSAGE', 'A remote working directory is required.')
    }
    const remote = await this.context.ensureConnected(targetDeviceId, signal)
    this.assertRemoteCompatible(remote)
    const gateway = new RemoteTypertGateway(remote.client)
    let workspace: { workspace: unknown; created: boolean }
    if (existingWorkspaceId !== undefined) {
      const rows = await readRemoteWorkspaceBaseline(gateway, signal)
      const existing = rows.find(row => row.workspaceId === existingWorkspaceId)
      if (existing === undefined) {
        throw new ClientModeError('WORKSPACE_NOT_FOUND', 'The selected remote Workspace is no longer available.')
      }
      // The Host already owns this Workspace. Opening it is a read-only
      // selection, not workspace/create with a client-provided directory.
      workspace = { workspace: existing, created: false }
    } else {
      workspace = await gateway.invoke({
        namespace: 'workspace',
        method: 'create',
        args: { request: { path } },
        ...(signal === undefined ? {} : { signal }),
      }) as { workspace: unknown; created: boolean }
    }
    this.context.assertRemoteCurrent(remote, signal)
    await this.closeCodexVirtual()
    this.context.assertRemoteCurrent(remote, signal)
    await this.closeCursorVirtual()
    this.context.assertRemoteCurrent(remote, signal)
    this.selectRemoteTarget(remote)
    const workspaceId = workspaceRecordId(workspace.workspace)
    this.pendingWorkspaceSelection = { targetDeviceId: remote.target.deviceId, workspaceId }
    this.context.logger.info('Remote workspace opened', { targetDeviceId: shortId(remote.target.deviceId) })
    return { ...this.context.status(), workspace }
  }

  async listCodexWorkspaces(targetDeviceId: string, signal?: AbortSignal): Promise<CodexVirtualWorkspaceView[]> {
    const remote = await this.context.ensureConnected(targetDeviceId, signal)
    await this.refreshRemoteFeatures(remote)
    if (!remote.features.codex) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not provide CodeX workspaces.')
    }
    const workspaces = await discoverCodexVirtualWorkspaces(new CodexRemoteClient(remote.client), signal, 'recent')
    this.codexViews.get(targetDeviceId)?.order.apply(workspaces)
    return workspaces
  }

  async openCodexWorkspace(
    targetDeviceId: string,
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const generation = ++this.codexOpenGeneration
    const remote = await this.context.ensureConnected(targetDeviceId, signal, () => this.codexOpenGeneration === generation)
    const assertCurrent = (): void => {
      signal?.throwIfAborted()
      if (this.context.isClosed() || this.context.connected() !== remote || this.codexOpenGeneration !== generation) {
        throw new ClientModeError('CANCELLED', 'The CodeX workspace selection was superseded or disconnected.')
      }
    }
    assertCurrent()
    await this.refreshRemoteFeatures(remote)
    assertCurrent()
    if (!remote.features.codex) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not provide CodeX workspaces.')
    }
    this.assertLocalHarnessCarrierAvailable()
    const view = this.codexView(remote.target.deviceId)
    const virtual = CodexVirtualHarness.remote(remote.client, {
      deviceId: remote.target.deviceId,
      name: remote.target.name,
    }, harnessSessionGeneration(this.context.host?.localHarnessVersion?.()), this.remoteTypertGateway(remote), view.history, remote.features, view.order)
    try {
      let workspace: CodexVirtualWorkspaceView
      try {
        workspace = await virtual.selectWorkspace(workspaceId, signal)
      } catch {
        assertCurrent()
        throw new ClientModeError('WORKSPACE_NOT_FOUND', 'The selected CodeX workspace is no longer available.')
      }
      assertCurrent()
      await this.closeCodexVirtual(false)
      assertCurrent()
      await this.closeCursorVirtual()
      assertCurrent()
      const selectionKey = JSON.stringify([remote.target.deviceId, workspaceId])
      const preferredSessionId = await virtual.preferredSessionId(signal, this.codexOpenedSessions.get(selectionKey))
      assertCurrent()
      virtual.setCommandLocale(this.codexCommandLocale)
      this.codexVirtual = virtual
      this.codexVirtualSelection = { targetDeviceId: remote.target.deviceId, workspaceId }
      this.selectVirtualTarget(virtual, remote)
      this.pendingWorkspaceSelection = {
        targetDeviceId: remote.target.deviceId,
        workspaceId,
        backend: 'codex',
        ...(preferredSessionId === undefined ? {} : { sessionId: preferredSessionId }),
      }
      this.context.logger.info('CodeX virtual workspace opened', { targetDeviceId: shortId(remote.target.deviceId) })
      return { ...this.context.status(), workspace }
    } catch (error) {
      await virtual.close()
      throw error
    }
  }

  async createCodexWorkspace(
    targetDeviceId: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const trimmedPath = path.trim()
    if (trimmedPath === '') throw new ClientModeError('INVALID_MESSAGE', 'A CodeX project directory is required.')
    const remote = await this.context.ensureConnected(targetDeviceId, signal)
    await this.refreshRemoteFeatures(remote)
    if (!remote.features.codex) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not provide CodeX workspaces.')
    }
    this.assertLocalHarnessCarrierAvailable()
    const result = record(await new CodexRemoteClient(remote.client).request('project/create', {
      name: remoteWorkspaceTitle(trimmedPath),
      roots: [{ path: trimmedPath }],
      idempotencyKey: uuidV7(),
    }, signal))
    const project = record(result.project)
    this.context.assertRemoteCurrent(remote, signal)
    if (typeof project.id !== 'string' || project.id.length === 0) {
      throw new ClientModeError('INVALID_MESSAGE', 'The Host returned an invalid CodeX project.')
    }
    return this.openCodexWorkspace(targetDeviceId, codexProjectWorkspaceId(project.id), signal)
  }

  async listCursorWorkspaces(targetDeviceId: string, signal?: AbortSignal, backend = 'cursor'): Promise<AcpVirtualWorkspaceView[]> {
    const remote = await this.context.ensureConnected(targetDeviceId, signal)
    await this.refreshRemoteFeatures(remote)
    if (!hasAcpFeature(remote.features, backend)) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', `The selected Host does not provide ${backend} workspaces.`)
    }
    if (this.cursorVirtual !== undefined && this.context.connected()?.target.deviceId === targetDeviceId && this.acpVirtualBackend === backend) {
      return this.cursorVirtual.workspaces()
    }
    return discoverAcpVirtualWorkspaces(new AgentAcpClient(remote.client), backend, signal)
  }

  async openCursorWorkspace(
    targetDeviceId: string,
    workspaceId: string,
    signal?: AbortSignal,
    backend = 'cursor',
  ): Promise<Record<string, unknown>> {
    const remote = await this.context.ensureConnected(targetDeviceId, signal)
    await this.refreshRemoteFeatures(remote)
    if (!hasAcpFeature(remote.features, backend)) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', `The selected Host does not provide ${backend} workspaces.`)
    }
    this.assertLocalHarnessCarrierAvailable()
    const view = this.acpView(remote.target.deviceId, backend)
    const virtual = AcpVirtualHarness.remote(
      remote.client,
      { deviceId: remote.target.deviceId, name: remote.target.name },
      backend,
      remoteAcpCapabilities(remote.features),
      this.remoteTypertGateway(remote),
      view.history,
      view.sessionOrders,
    )
    let workspace: AcpVirtualWorkspaceView
    try {
      try {
        workspace = await virtual.selectWorkspace(workspaceId, signal)
      } catch {
        this.context.assertRemoteCurrent(remote, signal)
        throw new ClientModeError('WORKSPACE_NOT_FOUND', `The selected ${backend} workspace is no longer available.`)
      }
      this.context.assertRemoteCurrent(remote, signal)
      await this.closeCodexVirtual()
      this.context.assertRemoteCurrent(remote, signal)
      await this.closeCursorVirtual()
      this.context.assertRemoteCurrent(remote, signal)
      const selectionKey = JSON.stringify([remote.target.deviceId, backend, workspace.workspaceId])
      const rememberedSessionId = this.acpOpenedSessions.get(selectionKey)
      const preferredSessionId = rememberedSessionId === undefined
        ? await virtual.preferredSessionId()
        : await virtual.preferredSessionId(rememberedSessionId)
      this.context.assertRemoteCurrent(remote, signal)
      this.cursorVirtual = virtual
      this.cursorVirtualSelection = { targetDeviceId: remote.target.deviceId, workspaceId: workspace.workspaceId, backend }
      this.acpVirtualBackend = backend
      this.selectVirtualTarget(virtual, remote)
      this.pendingWorkspaceSelection = {
        targetDeviceId: remote.target.deviceId,
        workspaceId: workspace.workspaceId,
        backend,
        ...(preferredSessionId === undefined ? {} : { sessionId: preferredSessionId }),
      }
    } catch (error) {
      await virtual.close()
      throw error
    }
    this.context.logger.info(`${backend} virtual workspace opened`, { targetDeviceId: shortId(remote.target.deviceId) })
    return { ...this.context.status(), workspace }
  }

  async createCursorWorkspace(
    targetDeviceId: string,
    path: string,
    signal?: AbortSignal,
    backend = 'cursor',
  ): Promise<Record<string, unknown>> {
    const trimmedPath = path.trim()
    if (trimmedPath === '') throw new ClientModeError('INVALID_MESSAGE', `A ${backend} project directory is required.`)
    const remote = await this.context.ensureConnected(targetDeviceId, signal)
    await this.refreshRemoteFeatures(remote)
    if (!hasAcpFeature(remote.features, backend)) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', `The selected Host does not provide ${backend} workspaces.`)
    }
    this.assertLocalHarnessCarrierAvailable()
    const view = this.acpView(remote.target.deviceId, backend)
    const virtual = AcpVirtualHarness.remote(
      remote.client,
      { deviceId: remote.target.deviceId, name: remote.target.name },
      backend,
      remoteAcpCapabilities(remote.features),
      this.remoteTypertGateway(remote),
      view.history,
      view.sessionOrders,
    )
    try {
      const workspace = await virtual.selectOrCreateWorkspace(trimmedPath, undefined, signal)
      this.context.assertRemoteCurrent(remote, signal)
      await this.closeCodexVirtual()
      this.context.assertRemoteCurrent(remote, signal)
      await this.closeCursorVirtual()
      this.context.assertRemoteCurrent(remote, signal)
      this.cursorVirtual = virtual
      this.cursorVirtualSelection = { targetDeviceId: remote.target.deviceId, workspaceId: workspace.workspaceId, backend }
      this.acpVirtualBackend = backend
      this.selectVirtualTarget(virtual, remote)
      this.pendingWorkspaceSelection = {
        targetDeviceId: remote.target.deviceId,
        workspaceId: workspace.workspaceId,
        backend,
      }
      this.context.logger.info(`${backend} virtual workspace created`, { targetDeviceId: shortId(remote.target.deviceId) })
      return { ...this.context.status(), workspace }
    } catch (error) {
      await virtual.close()
      throw error
    }
  }

  consumeWorkspaceSelection(selection: RemoteWorkspaceSelection): Record<string, unknown> {
    const pending = this.pendingWorkspaceSelection
    if (pending?.targetDeviceId === selection.targetDeviceId
      && pending.workspaceId === selection.workspaceId
      && (pending.backend ?? 'harness') === (selection.backend ?? 'harness')) {
      this.pendingWorkspaceSelection = undefined
    }
    return this.context.status()
  }

  async pluginRoute(route: string, body: unknown, signal: AbortSignal): Promise<PluginRouteCallResult> {
    const remote = this.context.connected()
    if (remote === undefined || this.context.status().mode !== 'remote') {
      throw new ClientModeError('REMOTE_NOT_CONNECTED', 'No Remote Host is selected.', true)
    }
    if (route === 'plugin.http' && this.activeBackend() !== 'harness') {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'Plugin HTTP requires a Harness workspace.')
    }
    const virtual = this.codexVirtual ?? this.cursorVirtual
    if (route === 'api/session/uploadFileBinary' && virtual !== undefined) {
      return this.handleCodexDesktopUpload(remote, virtual, body, signal)
    }
    if (!remote.features.pluginRoute) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The connected Host cannot forward plugin routes.')
    }
    if (route === 'api/session/uploadFileBinary') {
      const result = await this.remoteTypertGateway(remote).dispatch('remoteUploads/upload', { args: body }, signal)
      if (!result.ok) throw new ClientModeError(result.error.code, result.error.message)
      return result.value as PluginRouteCallResult
    }
    return remote.client.rpc('plugin.route.call', { route, body }, signal)
  }

  selectRemoteTarget(remote: ConnectedRemote): void {
    this.assertRemoteCompatible(remote)
    this.context.clearClientAuthRequired()
    const target = { deviceId: remote.target.deviceId, name: remote.target.name }
    const gateway = this.remoteTypertGateway(remote)
    this.context.gatewaySwitch.selectRemote(
      withLocalMentions(hasWorkspaceLocation(remote.harnessVersion) ? gateway : legacyDesktopTarget(gateway)),
      undefined,
      target,
    )
    this.context.setRecoverable(remote)
  }

  async closeCodexVirtual(invalidatePending = true): Promise<void> {
    if (invalidatePending) this.codexOpenGeneration += 1
    const virtual = this.codexVirtual
    const selection = this.codexVirtualSelection
    this.codexVirtual = undefined
    this.codexVirtualSelection = undefined
    // Keep only navigation IDs in memory, scoped to the Host and Workspace.
    // Capture before the first await: transport close clears `connected` first.
    if (selection !== undefined && virtual !== undefined) {
      for (const [workspaceId, sessionId] of virtual.openedSessions) {
        setLruEntry(this.codexOpenedSessions, JSON.stringify([selection.targetDeviceId, workspaceId]), sessionId, OPENED_SESSION_MEMORY_LIMIT)
      }
    }
    await virtual?.close()
  }

  async closeCursorVirtual(): Promise<void> {
    const virtual = this.cursorVirtual
    const selection = this.cursorVirtualSelection
    this.cursorVirtual = undefined
    this.cursorVirtualSelection = undefined
    if (selection !== undefined && virtual !== undefined && virtual.openedSessions !== undefined) {
      for (const [workspaceId, sessionId] of virtual.openedSessions) {
        setLruEntry(this.acpOpenedSessions, JSON.stringify([selection.targetDeviceId, selection.backend, workspaceId]), sessionId, OPENED_SESSION_MEMORY_LIMIT)
      }
    }
    await virtual?.close()
  }

  clearOpenedSessions(): void {
    this.codexOpenedSessions.clear()
    this.acpOpenedSessions.clear()
  }

  clearHistoryCaches(): void {
    for (const cache of this.remoteHistoryCaches.values()) cache.clear()
    for (const view of this.codexViews.values()) view.history.clear()
    for (const view of this.acpViews.values()) view.history.clear()
    this.remoteHistoryCaches.clear()
    this.codexViews.clear()
    this.acpViews.clear()
  }

  assertRemoteCompatible(remote: ConnectedRemote): void {
    const localRemoteGateway = this.context.gatewaySwitch.supportsCarrier()
    const localSessionGeneration = harnessSessionGeneration(this.context.host?.localHarnessVersion?.())
    if (localRemoteGateway && remote.features.remoteGateway) {
      if (localSessionGeneration === 'v3' || remote.features.sessionFormat !== 3) return
      throw new ClientModeError(
        'HARNESS_VERSION_INCOMPATIBLE',
        'The selected Host uses Harness Session V3, but this Client uses the legacy Typert Remote session format.',
      )
    }
    throw new ClientModeError(
      'HARNESS_VERSION_INCOMPATIBLE',
      'Both this Client and the selected Host must provide a compatible Harness Typert Remote Gateway transport.',
    )
  }

  private async handleCodexDesktopUpload(
    remote: ConnectedRemote,
    virtual: CodexVirtualHarness | AcpVirtualHarness,
    body: unknown,
    signal: AbortSignal,
  ): Promise<PluginRouteCallResult> {
    const upload = this.parseDesktopUpload(remote, virtual, body)
    this.assertDesktopUploadSize(upload.data.length > Math.ceil(upload.limit / 3) * 4, upload.limit, upload.relay)
    const assertCurrent = () => {
      this.context.assertRemoteCurrent(remote, signal)
      if ((this.codexVirtual ?? this.cursorVirtual) !== virtual) {
        throw new ClientModeError('REMOTE_NOT_CONNECTED', 'The selected remote workspace changed.')
      }
    }
    assertCurrent()
    await virtual.assertDesktopUploadSession(upload.sessionId, signal)
    assertCurrent()
    const bytes = Buffer.from(upload.data, 'base64')
    this.assertDesktopUploadSize(bytes.length > upload.limit, upload.limit, upload.relay)
    if (bytes.toString('base64') !== upload.data) {
      throw new ClientModeError('INVALID_MESSAGE', 'The remote upload is invalid.')
    }
    const receiptId = uuidV7()
    if (upload.endpoint === 'image') {
      return this.registerDesktopImageUpload(virtual, upload, bytes, receiptId)
    }
    return this.registerDesktopFileUpload(remote, virtual, upload, bytes, receiptId, signal, assertCurrent)
  }

  private parseDesktopUpload(
    remote: ConnectedRemote,
    virtual: CodexVirtualHarness | AcpVirtualHarness,
    body: unknown,
  ): ParsedDesktopUpload {
    const request = record(body)
    const payload = record(request.payload)
    const sessionId = payload.sessionId
    const data = typeof payload.data === 'string' ? payload.data : undefined
    const mode = remote.client.getStats().mode
    const limit = workspaceUploadMaxBytes(mode, remote.features.memberRelayUpload, remote.features.maxUploadBytes)
    const endpoint = request.endpoint
    if (typeof sessionId !== 'string' || (virtual === this.codexVirtual && !parseCodexSessionId(sessionId)) || data === undefined
      || (endpoint !== 'file' && endpoint !== 'image')) {
      throw new ClientModeError('INVALID_MESSAGE', 'The remote upload is invalid.')
    }
    return {
      endpoint,
      sessionId,
      data,
      name: typeof payload.name === 'string' && payload.name.length > 0 ? payload.name : 'attachment',
      mediaType: payload.mediaType,
      limit,
      relay: (mode === 'Relay' || mode === 'TURN') && remote.features.maxUploadBytes === undefined,
    }
  }

  private assertDesktopUploadSize(oversized: boolean, limit: number, relay: boolean): void {
    if (!oversized) return
    const size = formatWorkspaceUploadBytes(limit)
    const tiers = relay
      ? ' Relay and TURN allow 20 MiB per file, or 100 MiB on connections with member upload support.'
      : ''
    throw new UploadSizeError(limit, relay, `The file exceeds the current upload limit of ${size}.${tiers}`)
  }

  private registerDesktopImageUpload(
    virtual: CodexVirtualHarness | AcpVirtualHarness,
    upload: ParsedDesktopUpload,
    bytes: Buffer,
    receiptId: string,
  ): PluginRouteCallResult {
    const mediaType = upload.mediaType
    if (typeof mediaType !== 'string' || !SUPPORTED_IMAGE_MEDIA_TYPES.has(mediaType)
      || bytes.length === 0 || bytes.length > DESKTOP_IMAGE_MAX_BYTES) {
      throw new ClientModeError('INVALID_MESSAGE', 'The remote image is unsupported or exceeds the image limit.')
    }
    const dimensions = codexImageDimensions(mediaType, upload.data)
    if (!dimensions) throw new ClientModeError('INVALID_MESSAGE', 'The remote image dimensions are invalid.')
    virtual.registerDesktopUpload(upload.sessionId, receiptId, { type: 'image', mediaType, data: upload.data })
    return {
      status: 200,
      json: {
        ok: true,
        value: {
          receiptId,
          image: { attachmentId: receiptId, name: upload.name, mediaType, bytes: bytes.length, ...dimensions },
        },
      },
    }
  }

  private async registerDesktopFileUpload(
    remote: ConnectedRemote,
    virtual: CodexVirtualHarness | AcpVirtualHarness,
    upload: ParsedDesktopUpload,
    bytes: Buffer,
    receiptId: string,
    signal: AbortSignal,
    assertCurrent: () => void,
  ): Promise<PluginRouteCallResult> {
    if (!remote.features.workspaceUpload) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The Host does not support workspace uploads.')
    }
    const uploaded = await uploadRemoteBuffer(remote.client, upload.sessionId, upload.name, bytes, signal, assertCurrent, remote.features)
    assertCurrent()
    virtual.registerDesktopUpload(upload.sessionId, receiptId, {
      type: 'text',
      text: `\nAttached workspace file: ${JSON.stringify(uploaded.path)}\n`,
    })
    return {
      status: 200,
      json: {
        ok: true,
        value: {
          receiptId,
          file: { attachmentId: receiptId, name: uploaded.name, bytes: uploaded.bytes },
        },
      },
    }
  }

  private remoteTypertGateway(remote: ConnectedRemote): RemoteTypertGateway {
    const localSessionGeneration = harnessSessionGeneration(this.context.host?.localHarnessVersion?.())
    return new RemoteTypertGateway(
      remote.client,
      localSessionGeneration === 'v3' && remote.features.sessionFormat !== 3 ? 'legacy-to-v3' : undefined,
      remote.harnessVersion,
      true,
      this.remoteHistoryCache(remote.target.deviceId),
    )
  }

  private remoteHistoryCache(deviceId: string): RemoteSessionHistoryCache {
    return touchLruEntry(
      this.remoteHistoryCaches,
      deviceId,
      () => new RemoteSessionHistoryCache(),
      HARNESS_HISTORY_CACHE_LIMIT,
      cache => cache.clear(),
    )
  }

  private codexView(deviceId: string) {
    return touchLruEntry(
      this.codexViews,
      deviceId,
      () => ({ history: new CodexSessionHistoryCache(), order: new CodexManualOrder() }),
      CODEX_VIEW_CACHE_LIMIT,
      view => view.history.clear(),
    )
  }

  private acpView(deviceId: string, backend: string) {
    return touchLruEntry(
      this.acpViews,
      JSON.stringify([deviceId, backend]),
      () => ({ history: new AcpSessionHistoryCache(), sessionOrders: new Map<string, string[]>() }),
      ACP_VIEW_CACHE_LIMIT,
      view => view.history.clear(),
    )
  }

  private selectVirtualTarget(virtual: CodexVirtualHarness | AcpVirtualHarness, remote: ConnectedRemote): void {
    this.context.setRecoverable(undefined)
    const target = { deviceId: remote.target.deviceId, name: remote.target.name }
    const selected = withLocalMentions(legacyDesktopTarget(virtual), {
      remote,
      resolveRoot: (sessionId, signal) => virtual.assertDesktopUploadSession(sessionId, signal),
      assertCurrent: () => {
        this.context.assertRemoteCurrent(remote)
        if ((this.codexVirtual ?? this.cursorVirtual) !== virtual) {
          throw new ClientModeError('REMOTE_NOT_CONNECTED', 'The selected remote workspace changed.')
        }
      },
    })
    this.context.gatewaySwitch.selectRemote(selected, undefined, target)
  }

  private assertLocalHarnessCarrierAvailable(): void {
    if (this.context.gatewaySwitch.supportsCarrier()) return
    throw new ClientModeError(
      'HARNESS_VERSION_INCOMPATIBLE',
      'This Client does not provide a compatible Harness carrier for the selected remote workspace.',
    )
  }

  private async refreshRemoteFeatures(remote: ConnectedRemote): Promise<RemoteHostFeatures> {
    const key = remote.client
    let pending = this.featureProbePromises.get(key)
    if (pending === undefined) {
      pending = probeRemoteHostFeatures(remote.client, remote.clientVersion)
      this.featureProbePromises.set(key, pending)
      void pending.finally(() => {
        if (this.featureProbePromises.get(key) === pending) this.featureProbePromises.delete(key)
      }).catch(() => undefined)
    }
    const features = await pending
    remote.features = features
    return features
  }
}
