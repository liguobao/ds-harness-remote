import type { ServerResponse } from 'node:http'
import { basename as pathBasename } from 'node:path'
import { DesktopWorkspaceDownload } from './desktop-workspace-download.js'
import { parseCodexSessionId } from './codex/session-id.js'
import { uploadRemoteBuffer, uploadRemoteBufferOutcome } from './remote-file-upload.js'
import { formatWorkspaceUploadBytes, workspaceUploadMaxBytes } from './workspace-transfer-limits.js'
import { uploadLocalMentions } from './local-mention-upload.js'
import type { ControlResult } from './control-result.js'
import { AgentAcpClient, CodexRemoteClient, projectCodexThread } from '@ds-harness-remote/client-core'
import {
  attentionAckUnreadRequestSchema,
  isSafeWorkspaceGitRelativePath,
  workspaceGitDiffResultSchema,
  workspaceGitStatusResultSchema,
  workspaceGitTurnsResultSchema,
  type WorkspaceGitDiffResult,
  type WorkspaceGitScope,
  type WorkspaceGitStatusResult,
  type WorkspaceGitTurnsResult,
} from '@ds-harness-remote/protocol'
import { acpImageLimits, imageDimensions, parseAcpImage } from './acp/image-content.js'
import { ClientAttentionFollow } from './client-attention.js'
import { dshWebServicePortsSchema, type PluginRouteCallResult } from '@ds-harness-remote/protocol'
import type { RtcPeerConnectionFactory } from '@ds-harness-remote/webrtc'
import type { AcpVirtualWorkspaceView } from './acp/virtual-harness.js'
import { acpCwdWorkspaceId, AcpVirtualHarness, discoverAcpVirtualWorkspaces } from './acp/virtual-harness.js'
import type { HarnessMode } from './harness-target.js'
import { hasAcpFeature, probeRemoteHostFeatures, remoteHostFeatures } from './client-capabilities.js'
import { ClientCodexStreams } from './client-codex-streams.js'
import { ClientConnection } from './client-connection.js'
import { ClientReconnect } from './client-reconnect.js'
import { ClientControl } from './client-control.js'
import type {
  CodexLoopbackStream,
  ConnectedRemote,
  ConnectionProgressState,
  HostAuthorizationControl,
  HostConnectionHandle,
  RemoteDeviceView,
  RemoteDirectoryListing,
  RemoteHostFeatures,
  RemoteWorkspaceSelection,
  RemoteWorkspaceView,
} from './client-runtime-contract.js'
import { ClientModeError, UploadSizeError, HOST_AUTHORIZATION_ERRORS, fail, record, shortId } from './client-runtime-contract.js'
import {
  readRemoteWorkspaceBaseline,
  remoteWorkspaceTitle,
  workspaceRecordId,
} from './client-workspace-queries.js'
import type { CodexVirtualWorkspaceView } from './codex/virtual-harness.js'
import {
  codexProjectWorkspaceId,
  CodexVirtualHarness,
  discoverCodexVirtualWorkspaces,
} from './codex/virtual-harness.js'
import {
  CODEX_PROVIDER,
  codexModelParams,
  loadCatalog as loadCodexCatalog,
  loadModelDirectory as loadCodexModelDirectory,
} from './codex/virtual-catalog.js'
import { codexPermissionPresetFromResponse } from './codex/permissions.js'
import { parseCodexTokenUsage } from './codex/virtual-usage.js'
import { CODEX_IMAGE_ATTACHMENT_PREFIX, isLegacySessionHistoryUnsupported } from './codex/virtual-contract.js'
import { collectImageBlocks } from './codex/codex-image-codec.js'
import { turnEndReason } from './codex/turn-end-reason.js'
import {
  commandText,
  enforceCodexHistoryPageBudget,
  isCodexNativeHistoryPage,
  isToolItemType,
  itemEvents,
  paginateCodexNativeHistory,
  projectCodexNativeHistory,
  type CodexNativeHistoryPage,
} from './codex/virtual-history.js'
import type { ResolvedConfig } from './config.js'
import type { HostWebServerLike } from './control-route.js'
import { registerControlRoute } from './control-route.js'
import { harnessSessionGeneration } from './harness-version.js'
import type { HostIdentity, IdentityStore } from './identity-store.js'
import { uuidV7 } from './ids.js'
import type { SafeLogger } from './logging.js'
import { LoopbackPreview } from './loopback-preview.js'
import { RemoteTypertGateway } from './remote-typert-gateway.js'
import {
  AcpSessionHistoryCache,
  CodexSessionHistoryCache,
  RemoteSessionHistoryCache,
} from './session-history-cache.js'
import { safeErrorCode } from './safe-error.js'
import { boundedHistory, RemoteSessionTools, type SessionTarget, type SessionToolOperation } from './remote-session-tools.js'
import { RemoteAcpToolWorkspace } from './remote-acp-session-tools.js'
import { nativeAcpId, sessionPrefix } from './acp/virtual-contract.js'
import { agentControl, parseAgentStreamPayload, agentStream } from './agent-manager/service.js'
import {
  formatJsonValue,
  normalizeTodoItems,
  parseContextPressure,
  parseTokenUsage,
  summarizeArgs,
  type SessionUsageSnapshot,
} from './agent-manager/events.js'
import {
  AGENT_HISTORY_DEFAULT_MESSAGES,
  buildBoundedSnapshot,
  formatStreamRecord,
  isCuaConsentQuestion,
  MAX_LIVE_DELTA_CHARS,
  MAX_STREAM_SNAPSHOT_BUDGET,
  normalizeInboxQueue,
  type AgentStreamFrame,
  type ApprovalDecision,
  type InteractionSubmitResult,
  type ModelRetryState,
  type PendingInteraction,
  type PendingQuestionField,
  type QuestionAnswer,
  type QueueActionResult,
} from './agent-manager/stream.js'
import type { State } from './agent-manager/watch.js'
import type {
  ControlErrorCode,
  ControlSelectResult,
  FileReferenceItem,
  ModelProviderGroup,
  ModelSelection,
  PermissionOption,
  SessionControls,
  SessionModeOption,
  SessionModels,
  SessionPresetOption,
  SlashCommand,
  UploadLimits,
} from './agent-manager/model.js'
import { createHash as hashAgentScope } from 'node:crypto'
import type { AccountVerification, OAuthProvider } from './server-api.js'
import { ClientServerApi } from './server-api.js'
import type { TypertGatewayLike } from './typert-gateway-contract.js'
import { TypertGatewaySwitch } from './typert-gateway-switch.js'
import type { WeriftFactoryOptions } from './werift-rtc.js'
import { loadNodeRtcFactory } from './werift-rtc.js'
import type { BorrowTransport } from './model-share/index.js'
import {
  MODEL_SHARE_ATTACH_MAX_BYTES,
  modelShareChunkResponseSchema,
  modelShareListResponseSchema,
  modelShareOpenResponseSchema,
} from './model-share/index.js'

const DEFAULT_POOL_IDLE_TIMEOUT_MS = 45_000

interface PeerLeases {
  ui: boolean
  tools: number
  /**
   * Borrowed model streams holding this connection.
   *
   * Counted like `tools`, but held for the whole stream rather than one call:
   * the idle timer and every close decision must treat it as ownership, or a
   * borrowed reply would be closed out from under its provider.
   */
  borrow: number
}

interface PeerDialWaiter {
  foreground: boolean
  leaseKind: 'tool' | 'borrow' | 'none'
  resolve: (remote: ConnectedRemote) => void
  reject: (error: unknown) => void
  cleanup: () => void
}

interface PeerDialAttempt {
  readonly targetDeviceId: string
  readonly controller: AbortController
  readonly waiters: Set<PeerDialWaiter>
  foreground: boolean
  progressRunId?: number
  attachProgress?: (runId: number | undefined) => void
  aborted: boolean
  settled: Promise<void>
}

interface PeerConnectionSlot {
  readonly targetDeviceId: string
  remote?: ConnectedRemote
  dial?: PeerDialAttempt
  idleTimer?: ReturnType<typeof setTimeout>
  gatewayBaseUrl?: string
}

interface GatewayPoolState {
  parallelConnections?: boolean
  probeFlight?: Promise<void>
  resolveProbe?: () => void
  legacyActiveHostId?: string
  readonly legacyWaiters: Set<() => void>
}

function waitCancellable(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.reject(new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.'))
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.'))
    signal.addEventListener('abort', onAbort, { once: true })
    void promise.then(
      () => { signal.removeEventListener('abort', onAbort); resolve() },
      error => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(signal.reason ?? new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.'))
    signal.addEventListener('abort', onAbort, { once: true })
    void promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value) },
      error => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.'))
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function isRemoteAlive(remote: ConnectedRemote): boolean {
  return remote.client.getStats?.().connected !== false
}

export class ClientModeRuntime {
  private async connect(targetDeviceId: string, signal?: AbortSignal): Promise<ConnectedRemote> {
    const lifetime = this.remoteLifetime.signal
    const connectionSignal = signal === undefined ? lifetime : AbortSignal.any([lifetime, signal])
    return this.acquirePeerRemote(targetDeviceId, connectionSignal, { foreground: true, leaseKind: 'tool' })
  }

  async handleControl(endpoint: string, payload: unknown, signal: AbortSignal): Promise<ControlResult<unknown>> {
    if (endpoint.startsWith('agents.')) {
      const startedAt = Date.now()
      const meta = agentLogMeta(payload)
      try {
        const timeout = endpoint === 'agents.selectModel'
          ? 285_000
          : endpoint === 'agents.history' || endpoint === 'agents.models'
            ? 165_000
            : 65_000
        const active = AbortSignal.any([signal, this.sessionLifetime.signal, this.agentLifetime.signal, AbortSignal.timeout(timeout)])
        const value = await agentControl(this, endpoint, payload, () => this.agentScope(), active)
        if (AGENT_INFO_LOG_ENDPOINTS.has(endpoint)) {
          this.logger?.info('agent control ok', { endpoint, ...meta, durationMs: Date.now() - startedAt })
        }
        return { ok: true, value }
      } catch (error) {
        // Never serialize validation errors containing user input or remote data.
        this.logger?.warn('agent control failed', {
          endpoint,
          ...meta,
          code: remoteRpcErrorCode(error),
          ...(error instanceof Error && error.name ? { errorName: error.name } : {}),
          durationMs: Date.now() - startedAt,
        })
        return fail(new ClientModeError('AGENT_REQUEST_FAILED', 'Remote agent request unavailable.'))
      }
    }
    if (endpoint === 'workspace.download.ticket') {
      try {
        return { ok: true, value: this.workspaceDownload.issue(payload) }
      } catch (error) {
        return fail(error)
      }
    }
    return this.control.handleControl(endpoint, payload, signal)
  }

  serveWorkspaceDownload(ticket: string, response: ServerResponse): Promise<void> {
    return this.workspaceDownload.serve(ticket, response)
  }

  private readonly workspaceDownload = new DesktopWorkspaceDownload(() => this.activeRemote())
  private readonly connection: ClientConnection
  private readonly control: ClientControl
  private readonly codexStreamBridge: ClientCodexStreams

  private preview?: LoopbackPreview
  private identity?: HostIdentity
  private identityLoadFlight?: Promise<HostIdentity>
  private started = false
  private defaultHostAuthorization?: Promise<void>
  private clientAuthorizationEpoch = 0
  private connected?: ConnectedRemote
  private readonly attentionFollow: ClientAttentionFollow
  private pendingWorkspaceSelection?: RemoteWorkspaceSelection
  private codexVirtual?: CodexVirtualHarness
  private codexVirtualSelection?: { targetDeviceId: string; workspaceId: string }
  private readonly codexOpenedSessions = new Map<string, string>()
  private codexOpenGeneration = 0
  private cursorVirtual?: AcpVirtualHarness
  private cursorVirtualSelection?: { targetDeviceId: string; workspaceId: string; backend: string }
  private readonly acpOpenedSessions = new Map<string, string>()
  private acpVirtualBackend = 'cursor'
  private readonly remoteHistoryCaches = new Map<string, RemoteSessionHistoryCache>()
  private readonly codexHistoryCaches = new Map<string, CodexSessionHistoryCache>()
  private readonly acpHistoryCaches = new Map<string, AcpSessionHistoryCache>()
  private readonly gatewaySwitch: TypertGatewaySwitch
  private readonly codexStreams = new Map<string, CodexLoopbackStream>()
  private connectionProgress?: ConnectionProgressState
  private connectionProgressRun = 0
  private closed = false
  private sessionLifetime = new AbortController()
  private remoteLifetime = new AbortController()
  private selectionLifetime = new AbortController()
  private readonly peerSlots = new Map<string, PeerConnectionSlot>()
  private readonly remoteLeases = new Map<ConnectedRemote, PeerLeases>()
  /** Borrowed streams listening for this connection dropping. */
  private readonly peerDropListeners = new Map<ConnectedRemote, Set<() => void>>()
  private readonly gatewayStates = new Map<string, GatewayPoolState>()
  private poolIdleTimeoutMs = DEFAULT_POOL_IDLE_TIMEOUT_MS
  private readonly reconnect: ClientReconnect
  private readonly featureProbePromises = new WeakMap<object, Promise<RemoteHostFeatures>>()
  private recoverable?: ConnectedRemote
  private recoveryGeneration = 0
  private clientAuthRequired = false

  private noteClientAuthFailure(error: unknown): void {
    if (error instanceof Error && 'code' in error && typeof error.code === 'string'
      && (error.code === 'AUTH_REQUIRED' || HOST_AUTHORIZATION_ERRORS.has(error.code))) {
      this.clientAuthRequired = true
    }
  }
  private readonly sessionTools = new RemoteSessionTools((hostId, signal, query) => this.withToolRemote(hostId, signal, query))

  runSessionTool(operation: SessionToolOperation, args: unknown, signal: AbortSignal): Promise<unknown> {
    this.assertHostAuthorizationForDeviceDiscovery()
    if (this.closed) throw new ClientModeError('CANCELLED', 'The Remote runtime is closed.')
    return this.sessionTools.run(operation, args, signal)
  }

  /**
   * Read one local image for a borrowed call.
   *
   * Injected by the plugin runtime, which can reach the ttachments service.
   */
  modelShareImageReader?: (ref: { attachmentId: string; mediaType?: string }, signal?: AbortSignal) =>
    Promise<{ ref: { mediaType: string }; data: Uint8Array }>

  /**
   * Current display name of one device, as the Remote UI shows it.
   *
   * Connected peers are answered from the host status without a network round
   * trip; otherwise the device directory is asked once. Returns `undefined`
   * rather than a placeholder so the caller keeps its own fallback — a wrong
   * name is worse than a cached one.
   */
  async deviceName(deviceId: string): Promise<string | undefined> {
    const connected = this.host?.hostStatus().connectedClients?.find(peer => peer.deviceId === deviceId)
    if (connected?.name !== undefined && connected.name.trim() !== '') return connected.name
    try {
      const devices = await this.devices()
      const match = devices.find(device => device.deviceId === deviceId)
      return match?.name !== undefined && match.name.trim() !== '' ? match.name : undefined
    } catch {
      // Discovery can be disabled or the Server unreachable; the caller falls
      // back to the name cached in the borrow policy.
      return undefined
    }
  }

  createModelShareTransport(hostId: string, hostName: string): BorrowTransport {
    let held: { remote: ConnectedRemote; controller: AbortController; unsubscribeDrop: () => void } | undefined
    let acquiring: { promise: Promise<{ remote: ConnectedRemote; signal: AbortSignal }>; controller: AbortController } | undefined
    let generation = 0
    interface BorrowStreamEntry {
      connection: { remote: ConnectedRemote; signal: AbortSignal }
      closeSent: boolean
    }
    const streams = new Map<string, BorrowStreamEntry>()
    // A stream has several independent cancel paths (adapter abort, transport
    // release, generation change). They share one entry so the Host sees at
    // most one `model.share.close` per stream.
    const closeStream = async (streamId: string, entry: BorrowStreamEntry, signal = entry.connection.signal): Promise<void> => {
      if (entry.closeSent) return
      entry.closeSent = true
      await entry.connection.remote.client.rpc('model.share.close', { streamId }, signal).catch(() => undefined)
    }

    const releaseHeld = (remote?: ConnectedRemote, releaseSlot = true): void => {
      const target = remote ?? held?.remote
      if (held !== undefined && (remote === undefined || held.remote === remote)) {
        held.unsubscribeDrop()
        held.controller.abort(new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.'))
        held = undefined
      }
      if (releaseSlot && target !== undefined) {
        this.releaseBorrowRemote(target)
      }
    }

    const acquire = async (expectedGeneration?: number): Promise<{ remote: ConnectedRemote; signal: AbortSignal }> => {
      const guardActive = (): void => {
        if (this.closed || this.sessionLifetime.signal.aborted
          || (expectedGeneration !== undefined && expectedGeneration !== generation)) {
          throw new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.')
        }
      }
      guardActive()
      if (held !== undefined) {
        if (isRemoteAlive(held.remote) && this.peerSlots.get(hostId)?.remote === held.remote) {
          return {
            remote: held.remote,
            signal: AbortSignal.any([this.sessionLifetime.signal, held.controller.signal]),
          }
        }
        releaseHeld(held.remote, true)
      }
      if (acquiring !== undefined) {
        const current = await acquiring.promise
        guardActive()
        return current
      }
      const acquiredGeneration = generation
      const controller = new AbortController()
      const acquireSignal = AbortSignal.any([this.sessionLifetime.signal, controller.signal])
      const promise = (async () => {
        const remote = await this.acquireBorrowRemote(hostId, acquireSignal)
        if (generation !== acquiredGeneration || this.closed || this.sessionLifetime.signal.aborted) {
          this.releaseBorrowRemote(remote)
          throw new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.')
        }
        let listeners = this.peerDropListeners.get(remote)
        if (listeners === undefined) {
          listeners = new Set()
          this.peerDropListeners.set(remote, listeners)
        }
        const onDrop = () => {
          if (held?.remote === remote) releaseHeld(remote, false)
        }
        listeners.add(onDrop)
        const unsubscribeDrop = () => {
          const set = this.peerDropListeners.get(remote)
          if (set === undefined) return
          set.delete(onDrop)
          if (set.size === 0) this.peerDropListeners.delete(remote)
        }
        held = { remote, controller, unsubscribeDrop }
        return {
          remote,
          signal: AbortSignal.any([this.sessionLifetime.signal, controller.signal]),
        }
      })()
      acquiring = { promise, controller }
      try {
        const result = await promise
        guardActive()
        return result
      } finally {
        if (acquiring?.promise === promise) acquiring = undefined
      }
    }

    return {
      hostId,
      hostName,
      models: () => [],
      list: async () => {
        const callGeneration = generation
        const connection = await acquire(callGeneration)
        if (generation !== callGeneration) {
          throw new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.')
        }
        const response = modelShareListResponseSchema.parse(
          await connection.remote.client.rpc('model.share.list', {}, connection.signal),
        )
        return response
      },
      copyImage: async (ref, streamId, signal) => {
        const callGeneration = generation
        const read = this.modelShareImageReader
        if (read === undefined) {
          throw new ClientModeError('CANCELLED', 'This machine has no attachment store to read the image from.')
        }
        const stored = await read(ref as never, signal)
        if (generation !== callGeneration) {
          throw new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.')
        }
        if (stored.data.byteLength > MODEL_SHARE_ATTACH_MAX_BYTES) {
          const limitMb = (MODEL_SHARE_ATTACH_MAX_BYTES / 1024 ** 2).toFixed(1)
          throw new ClientModeError(
            'INVALID_MESSAGE',
            `This image is about ${(stored.data.byteLength / 1024 ** 2).toFixed(1)} MiB, over the ${limitMb} MiB per-image limit for borrowing a remote model. Compress or crop it, or use a local model for this image.`,
          )
        }

        const connection = await acquire(callGeneration)
        if (generation !== callGeneration) {
          throw new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.')
        }
        let entry = streams.get(streamId)
        if (entry === undefined) {
          entry = { connection, closeSent: false }
          streams.set(streamId, entry)
        }
        const attachSignal = signal === undefined
          ? entry.connection.signal
          : AbortSignal.any([signal, entry.connection.signal])
        signal?.throwIfAborted()
        const result = await entry.connection.remote.client.rpc('model.share.attach', {
          streamId,
          attachmentId: `${streamId}:${String(ref.attachmentId)}`,
          mediaType: stored.ref.mediaType,
          data: Buffer.from(stored.data).toString('base64'),
        }, attachSignal) as { attachmentId?: unknown; code?: unknown; message?: unknown }
        if (generation !== callGeneration) {
          streams.delete(streamId)
          void closeStream(streamId, entry, this.sessionLifetime.signal)
          throw new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.')
        }
        if (typeof result?.attachmentId !== 'string') {
          const detail = typeof result?.message === 'string' ? ` ${result.message}` : ''
          throw new ClientModeError('INVALID_MESSAGE', `The lending Host could not accept the image.${detail}`)
        }
        return {
          attachmentId: result.attachmentId,
          mediaType: stored.ref.mediaType,
          bytes: stored.data.byteLength,
        }
      },
      open: async (request, signal) => {
        const openGeneration = generation
        const connection = await acquire(openGeneration)
        if (generation !== openGeneration) throw new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.')
        signal?.throwIfAborted()
        // Register before the RPC: a cancel arriving while the Host is still
        // reading policy or request attachments must be able to close this
        // pending stream instead of racing past it.
        let entry = streams.get(request.streamId)
        if (entry === undefined) {
          entry = { connection, closeSent: false }
          streams.set(request.streamId, entry)
        }
        const openSignal = signal === undefined
          ? entry.connection.signal
          : AbortSignal.any([entry.connection.signal, signal])
        let result: unknown
        try {
          result = await entry.connection.remote.client.rpc('model.share.open', request, openSignal)
        } catch (error) {
          streams.delete(request.streamId)
          void closeStream(request.streamId, entry, this.sessionLifetime.signal)
          throw error
        }
        if (generation !== openGeneration) {
          streams.delete(request.streamId)
          await closeStream(request.streamId, entry, this.sessionLifetime.signal)
          throw new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.')
        }
        const parsed = modelShareOpenResponseSchema.safeParse(result)
        if (!parsed.success || parsed.data.streamId !== request.streamId) {
          streams.delete(request.streamId)
          void closeStream(request.streamId, entry, this.sessionLifetime.signal)
          throw new ClientModeError('INVALID_MESSAGE', 'The lending Host returned an unexpected stream id.')
        }
        return parsed.data
      },
      drain: async (streamId, waitMs) => {
        const entry = streams.get(streamId)
        if (entry === undefined) throw new ClientModeError('TRANSPORT_CLOSED', 'The borrowed-stream connection is unavailable.', true)
        const response = modelShareChunkResponseSchema.parse(await entry.connection.remote.client.rpc('model.share.chunk', { streamId, waitMs }, entry.connection.signal))
        if (response.streamId !== streamId) throw new ClientModeError('INVALID_MESSAGE', 'The lending Host returned an unexpected stream id.')
        return response
      },
      close: async streamId => {
        const entry = streams.get(streamId)
        streams.delete(streamId)
        if (entry !== undefined) await closeStream(streamId, entry)
      },
      release: () => {
        generation += 1
        acquiring?.controller.abort(new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.'))
        for (const [streamId, entry] of streams) {
          void closeStream(streamId, entry, this.sessionLifetime.signal)
        }
        streams.clear()
        releaseHeld()
      },
    }
  }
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
    this.connection = new ClientConnection({
      get connectionProgressRun() { return owner.connectionProgressRun },
      set connectionProgressRun(value) { owner.connectionProgressRun = value },
      get connectionProgress() { return owner.connectionProgress },
      set connectionProgress(value) { owner.connectionProgress = value },
      requireIdentity: (...args) => owner.requireIdentity(...args),
      get server() { return owner.server },
      get config() { return owner.config },
      get rtcFactoryProvider() { return owner.rtcFactoryProvider },
      get logger() { return owner.logger },
      get identities() { return owner.identities },
      beforeGatewayConnect: (gatewayBaseUrl, targetDeviceId, signal, options) =>
        owner.beforeGatewayConnect(gatewayBaseUrl, targetDeviceId, signal, options),
      onGatewayParallelConnections: (gatewayBaseUrl, supported) =>
        owner.onGatewayParallelConnections(gatewayBaseUrl, supported),
      bindDialProgress: (targetDeviceId, signal, attach, initialRunId) =>
        owner.bindDialProgress(targetDeviceId, signal, attach, initialRunId),
    })
    this.control = new ClientControl({
      detailedStatus: (...args) => owner.detailedStatus(...args),
      devices: (...args) => owner.devices(...args),
      get server() { return owner.server },
      authorizeClientWithAccount: (...args) => owner.authorizeClientWithAccount(...args),
      startClientOAuthQrLogin: (...args) => owner.startClientOAuthQrLogin(...args),
      pollClientOAuthQrLogin: (...args) => owner.pollClientOAuthQrLogin(...args),
      activeRemote: (...args) => owner.activeRemote(...args),
      get preview() { return owner.preview },
      set preview(value) { owner.preview = value },
      listRemoteDirectory: (...args) => owner.listRemoteDirectory(...args),
      listRemoteWorkspaces: (...args) => owner.listRemoteWorkspaces(...args),
      listCodexWorkspaces: (...args) => owner.listCodexWorkspaces(...args),
      openRemoteWorkspace: (...args) => owner.openRemoteWorkspace(...args),
      openCodexWorkspace: (...args) => owner.openCodexWorkspace(...args),
      createCodexWorkspace: (...args) => owner.createCodexWorkspace(...args),
      listCursorWorkspaces: (...args) => owner.listCursorWorkspaces(...args),
      openCursorWorkspace: (...args) => owner.openCursorWorkspace(...args),
      createCursorWorkspace: (...args) => owner.createCursorWorkspace(...args),
      consumeWorkspaceSelection: (...args) => owner.consumeWorkspaceSelection(...args),
      ackAttentionUnread: (...args) => owner.ackAttentionUnread(...args),
      activeCodexRemote: (...args) => owner.codexStreamBridge.activeCodexRemote(...args),
      requireLocalCodex: (...args) => owner.codexStreamBridge.requireLocalCodex(...args),
      localCodexAvailable: (...args) => owner.codexStreamBridge.localCodexAvailable(...args),
      pluginRoute: (...args) => owner.pluginRoute(...args),
      openCodexStream: (...args) => owner.codexStreamBridge.openCodexStream(...args),
      nextCodexFrames: (...args) => owner.codexStreamBridge.nextCodexFrames(...args),
      closeCodexStream: (...args) => owner.codexStreamBridge.closeCodexStream(...args),
      get host() { return owner.host },
      setHostAuthorization: (...args) => owner.setHostAuthorization(...args),
      setMode: (...args) => owner.setMode(...args),
    })
    this.codexStreamBridge = new ClientCodexStreams({
      activeRemote: (...args) => owner.activeRemote(...args),
      get codexStreams() { return owner.codexStreams },
      get host() { return owner.host },
    })

    this.gatewaySwitch = new TypertGatewaySwitch(typertGateway)
    this.attentionFollow = new ClientAttentionFollow(logger)
  }

  async start(): Promise<void> {
    if (this.closed) throw new Error('client remote-mode runtime is closed')
    this.started = true
    if (this.host?.hostStatus().pairingHostOnly) { this.gatewaySwitch.install(); return }
    const identity = await this.ensureIdentity()
    await this.server.loadStoredPolicy?.().catch(() => undefined)
    this.gatewaySwitch.install()
    this.logger.info('client remote-mode identity ready', {
      deviceId: shortId(identity.deviceId),
      fingerprint: identity.fingerprint,
    })
    // A previously authorized Client should make the local Host controllable
    // on startup as well. Do not register an anonymous Client just to probe:
    // only persisted Client credentials opt into this default.
    if (this.config.hostControl?.enabled !== false
      && this.host !== undefined
      && this.server.hasStoredAuthorization !== undefined) {
      try {
        if (await this.server.hasStoredAuthorization()) {
          await this.authorizeHostByDefault()
        }
      } catch (error) {
        this.logger.warn('automatic Host authorization failed', { code: safeErrorCode(error) })
      }
    }
  }

  setHostControlEnabled(enabled: boolean): void {
    this.config.hostControl = { enabled }
  }

  authorizeHostByDefault(): Promise<void> {
    if (this.defaultHostAuthorization) return this.defaultHostAuthorization
    const pending = this.ensureHostAuthorization().finally(() => {
      if (this.defaultHostAuthorization === pending) this.defaultHostAuthorization = undefined
    })
    this.defaultHostAuthorization = pending
    return pending
  }

  private invalidateHostEnrollment(signedOut = false): void {
    if (this.pendingWorkspaceSelection?.exact) this.pendingWorkspaceSelection = undefined
    this.agentLifetime.abort()
    this.clearAllAgentInteractions()
    this.agentInteractionOps.clear()
    this.clearAgentCodexState()
    if (!signedOut) this.agentLifetime = new AbortController()
    this.clientAuthorizationEpoch++
    this.defaultHostAuthorization = undefined
  }

  private async ensureHostAuthorization(): Promise<void> {
    const epoch = this.clientAuthorizationEpoch
    try {
      if (this.host === undefined) return
      if (this.config.hostControl?.enabled === false) return
      const status = this.host.hostStatus()
      if (status.pairingHostOnly) return
      if (!status.accountRequired) {
        if (this.host.hasUsableStoredAuthorization) {
          if (await this.host.hasUsableStoredAuthorization()) return
        } else if (status.authorized || await this.host.hasStoredAuthorization?.()) return
      }
      if (epoch === this.clientAuthorizationEpoch) await this.enrollLocalHost(this.host, status.deviceId, true)
    } catch (error) {
      this.logger.warn('automatic Host authorization failed', { code: safeErrorCode(error) })
    }
  }

  registerControl(connection: HostConnectionHandle, webServer?: HostWebServerLike): () => Promise<void> {
    return registerControlRoute(connection, (endpoint, payload, signal) => this.handleControl(endpoint, payload, signal), webServer, undefined,
      (ticket, response) => this.serveWorkspaceDownload(ticket, response),
      (payload, response, signal) => this.serveAgentStream(payload, response, signal))
  }

  async serveAgentStream(payload: unknown, response: ServerResponse, signal: AbortSignal): Promise<void> {
    const startedAt = Date.now()
    let parsed: ReturnType<typeof parseAgentStreamPayload>
    try {
      parsed = parseAgentStreamPayload(payload, () => this.agentScope())
    } catch (error) {
      const code = error instanceof Error && error.message === 'Authority changed' ? 403 : 400
      this.logger?.warn('agent stream rejected', {
        status: code,
        code: remoteRpcErrorCode(error),
        ...(error instanceof Error && error.name ? { errorName: error.name } : {}),
      })
      response.writeHead(code)
      response.end('unavailable')
      return
    }
    const { scope } = parsed
    const streamMeta = {
      backend: parsed.target.backend,
      hostId: shortId(parsed.target.hostId),
      sessionId: shortId(parsed.target.sessionId),
    }
    this.logger?.info('agent stream opened', streamMeta)
    const stop = new AbortController()
    const active = AbortSignal.any([signal, stop.signal, this.sessionLifetime.signal, this.agentLifetime.signal])
    let headersWritten = false
    const ensureHeaders = (): void => {
      if (headersWritten || response.headersSent) return
      headersWritten = true
      response.writeHead(200, {
        'content-type': 'application/x-ndjson',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
    }
    const writeFrame = (frame: AgentStreamFrame): void => {
      if (active.aborted || response.destroyed || response.writableEnded) {
        stop.abort()
        return
      }
      if (scope !== this.agentScope()) {
        stop.abort()
        return
      }
      try {
        ensureHeaders()
        response.write(`${JSON.stringify(frame)}\n`)
      } catch {
        stop.abort()
      }
    }
    const heartbeat = setInterval(() => {
      if (scope !== this.agentScope()) {
        stop.abort()
        return
      }
      writeFrame({ type: 'heartbeat' })
    }, 15_000)
    heartbeat.unref?.()
    try {
      await agentStream(this, payload, () => this.agentScope(), writeFrame, active)
    } catch (error) {
      if (!signal.aborted) {
        this.logger?.warn('agent stream failed', {
          ...streamMeta,
          code: remoteRpcErrorCode(error),
          headersWritten,
          durationMs: Date.now() - startedAt,
        })
      }
      if (!headersWritten && !response.headersSent && !response.writableEnded && !response.destroyed) {
        const code = remoteRpcErrorCode(error)
        const status = error instanceof Error && error.message === 'Authority changed'
          ? 403
          : code === 'FEATURE_NOT_SUPPORTED'
            || code === 'ACP_SESSION_TOOLS_UNAVAILABLE'
            || code === 'WORKSPACE_NOT_FOUND'
            || code === 'SESSION_NOT_IN_WORKSPACE'
            ? 404
            : 503
        response.writeHead(status)
        response.end('unavailable')
      }
      // Never write raw remote errors or user input to the loopback stream.
    } finally {
      clearInterval(heartbeat)
      stop.abort()
      if (!response.writableEnded && !response.destroyed) response.end()
      this.logger?.info('agent stream closed', {
        ...streamMeta,
        aborted: signal.aborted,
        durationMs: Date.now() - startedAt,
      })
    }
  }

  private agentLifetime = new AbortController()
  private readonly agentInstance = uuidV7()
  private readonly agentInteractions = new Map<string, TrackedAgentInteraction>()
  private readonly agentInteractionOps = new Map<string, { fingerprint: string; pending: Promise<InteractionSubmitResult> }>()
  private readonly agentCodexBlankThreads = new Map<string, { hostId: string; workspaceId: string; cwd: string; createdAt: number }>()
  private readonly agentCodexModels = new Map<string, ModelSelection>()
  private readonly agentCodexPermissions = new Map<string, 'workspace-write' | 'danger-full-access'>()
  private readonly agentCodexActiveTurns = new Map<string, string>()
  private readonly agentCodexUsage = new Map<string, SessionUsageSnapshot>()
  private agentCodexCatalogCache?: Map<string, { catalog: Awaited<ReturnType<typeof loadCodexCatalog>>; loadedAt: number }>
  private agentCodexCatalogFlights?: Map<string, Promise<Awaited<ReturnType<typeof loadCodexCatalog>>>>
  private agentCodexHistoryFlights?: Map<string, Promise<CodexNativeHistoryPage>>
  private agentCodexTransferChains?: Map<string, Promise<void>>
  private readonly agentWriteOps = new Map<string, AgentCodexOpEntry>()
  private readonly agentCompactionOps = new Map<string, { fingerprint: string; pending?: Promise<AgentCompactionResult>; result?: AgentCompactionResult }>()
  private readonly agentUploadOps = new Map<string, { fingerprint: string; pending?: Promise<AgentUploadResult>; result?: AgentUploadResult }>()
  private readonly agentFileUploadOps = new Map<string, { fingerprint: string; pending?: Promise<AgentFileUploadResult>; result?: AgentFileUploadResult }>()
  private readonly agentStagedUploads = new Map<string, { targetKey: string; mediaType: string; data: string; name?: string; bytes: number; createdAt: number }>()

  private pruneAgentStagedUploads(): void {
    const cutoff = Date.now() - 30 * 60 * 1000
    for (const [id, entry] of this.agentStagedUploads) {
      if (entry.createdAt < cutoff) this.agentStagedUploads.delete(id)
    }
  }

  private clearAgentCodexState(): void {
    this.agentCodexBlankThreads.clear()
    this.agentCodexModels.clear()
    this.agentCodexPermissions.clear()
    this.agentCodexActiveTurns.clear()
    this.agentCodexUsage.clear()
    this.agentCodexCatalogCache?.clear()
    this.agentCodexCatalogFlights?.clear()
    this.agentCodexHistoryFlights?.clear()
    this.agentCodexTransferChains?.clear()
    this.agentWriteOps.clear()
    this.agentCompactionOps.clear()
    this.agentUploadOps.clear()
    this.agentFileUploadOps.clear()
    this.agentStagedUploads.clear()
  }

  private agentScope(): string | undefined {
    const authorization = this.server.currentAuthorization?.()
    const principal = authorization ? (authorization.account || authorization.method) : undefined
    const host = this.host?.hostStatus()
    if (!principal || !this.identity || !this.config.serverUrl || this.closed || this.clientAuthRequired || this.agentLifetime.signal.aborted
      || host?.pairingHostOnly || (host?.error && HOST_AUTHORIZATION_ERRORS.has(host.error))) return undefined
    const key = hashAgentScope('sha256').update(JSON.stringify([
      this.config.serverUrl, 'client', this.identity.deviceId, principal,
    ])).digest('hex')
    return [key, this.agentInstance, this.clientAuthorizationEpoch].join('.')
  }

  async openAgentSession(target: SessionTarget, signal: AbortSignal, assertAuthority?: () => void): Promise<void> {
    const { hostId, backend, workspaceId, sessionId } = target
    assertAuthority?.()
    if (backend === 'harness') await this.setMode('remote', hostId, signal, assertAuthority)
    else await this.withToolRemote(hostId, signal, (remote, active) =>
      this.selectAcpWorkspace(remote, workspaceId, active, backend, sessionId, assertAuthority))
    signal.throwIfAborted()
    assertAuthority?.()
    if (this.connected?.target.deviceId !== hostId || this.status().backend !== backend) {
      throw new ClientModeError('CANCELLED', 'Selection changed.')
    }
    this.pendingWorkspaceSelection = { targetDeviceId: hostId, workspaceId, backend, sessionId, exact: true }
  }

  status(): Record<string, unknown> {
    const targetStatus = this.gatewaySwitch.status()
    return {
      available: this.config.serverUrl !== undefined,
      agentScope: this.agentScope(),
      identityReady: this.identity !== undefined,
      deviceId: this.identity?.deviceId,
      deviceName: this.identity?.name,
      serverUrl: this.config.serverUrl,
      ...targetStatus,
      connected: this.connected !== undefined,
      binaryWorkspaceDownload: this.connected?.features.binaryWorkspaceDownload === true,
      recoveryGeneration: this.recoveryGeneration,
      ...(this.clientAuthRequired && !this.connected && targetStatus.mode === 'remote' ? { clientAuthRequired: true } : {}),
      transport: this.connected?.client.getStats().mode ?? 'Disconnected',
      connectedTargetDeviceId: this.connected?.target.deviceId,
      preferredTransports: this.config.forceRelay ? ['relay'] : ['lan', 'p2p', 'turn', 'relay'],
      ...(this.connectionProgress === undefined ? {} : {
        connectionProgress: {
          targetDeviceId: this.connectionProgress.targetDeviceId,
          phase: this.connectionProgress.phase,
          ...(this.connectionProgress.activeTransports === undefined
            ? {}
            : { activeTransports: [...this.connectionProgress.activeTransports] }),
        },
      }),
      remoteFeatures: this.connected?.features ?? remoteHostFeatures(),
      ...(this.attentionFollow.snapshot() === undefined ? {} : { attention: this.attentionFollow.snapshot() }),
      ...(this.pendingWorkspaceSelection === undefined
        ? {}
        : { workspaceSelection: { ...this.pendingWorkspaceSelection } }),
      backend: this.cursorVirtual !== undefined
        ? this.acpVirtualBackend
        : this.codexVirtual === undefined ? 'harness' : 'codex',
      hostAuthorizationAvailable: this.host !== undefined,
      ...(this.host === undefined ? {} : { host: this.host.hostStatus() }),
    }
  }

  private async closePreview(): Promise<void> {
    const preview = this.preview; this.preview = undefined
    await preview?.close()
  }

  /** Observe only the existing borrower lease; never dial or select a workspace. */
  async modelShareConnection(hostId: string, includeDetails = false) {
    const dial = this.peerSlots.get(hostId)?.dial
    const connecting = !this.closed && dial !== undefined && !dial.aborted && [...dial.waiters].some(waiter => waiter.leaseKind === 'borrow')
    const disconnected = { connected: false, transport: 'Disconnected' as const, ...(connecting ? { connecting: true } : {}) }
    const remote = this.peerSlots.get(hostId)?.remote
    const isCurrent = (): boolean => !this.closed && remote !== undefined
      && this.peerSlots.get(hostId)?.remote === remote
      && (this.remoteLeases.get(remote)?.borrow ?? 0) > 0
      && isRemoteAlive(remote)
    if (remote === undefined || !isCurrent()) return disconnected
    const details = includeDetails ? await remote.transport.connectionDetails() : undefined
    // Stats may resolve after a disconnect, replacement, or borrower withdrawal.
    if (!isCurrent()) return disconnected
    return {
      connected: true,
      transport: remote.client.getStats().mode,
      ...(details === undefined || this.identity === undefined ? {} : {
        network: {
          ...details,
          local: { deviceId: this.identity.deviceId, name: this.identity.name, platform: process.platform },
          remote: { deviceId: remote.target.deviceId, name: remote.target.name, platform: remote.target.platform },
        },
      }),
    }
  }

  private async detailedStatus(): Promise<Record<string, unknown>> {
    const connected = this.connected
    if (connected === undefined || this.identity === undefined) return this.status()
    const details = await connected.transport.connectionDetails()
    if (this.connected !== connected) return this.status()
    return {
      ...this.status(),
      network: {
        ...details,
        local: {
          deviceId: this.identity.deviceId,
          name: this.identity.name,
          platform: process.platform,
        },
        remote: {
          deviceId: connected.target.deviceId,
          name: connected.target.name,
          platform: connected.target.platform,
        },
      },
    }
  }

  async devices(signal?: AbortSignal): Promise<RemoteDeviceView[]> {
    signal = signal === undefined ? this.remoteLifetime.signal : AbortSignal.any([signal, this.remoteLifetime.signal])
    signal?.throwIfAborted()
    if (this.closed) throw new ClientModeError('CANCELLED', 'The Remote runtime is closed.')
    this.assertHostAuthorizationForDeviceDiscovery()
    await this.ensureIdentity()
    const devices: RemoteDeviceView[] = []
    for await (const page of this.server.devicePages(signal)) {
      const remoteDevices = page.filter(device => device.deviceId !== this.host?.hostStatus().deviceId)
      const resolved: RemoteDeviceView[] = new Array(remoteDevices.length)
      let next = 0
      let failed = false
      // Bound authorization/presence fan-out even when an older Server ignores
      // pagination. Finish this page before fetching the next one.
      const workers = await Promise.allSettled(Array.from({ length: Math.min(8, remoteDevices.length) }, async () => {
        try {
          while (!failed && next < remoteDevices.length) {
            signal.throwIfAborted()
            this.assertHostAuthorizationForDeviceDiscovery()
            const index = next++
            const device = remoteDevices[index]!
            await this.connection.authorizeHostPeer(device, signal)
            const presence = await this.server.presenceFor(device.deviceId, signal).catch(() => ({ online: false }))
            signal.throwIfAborted()
            this.assertHostAuthorizationForDeviceDiscovery()
            resolved[index] = { ...device, ...presence }
          }
        } catch (error) { failed = true; throw error }
      }))
      signal.throwIfAborted()
      this.assertHostAuthorizationForDeviceDiscovery()
      const failure = workers.find(result => result.status === 'rejected')
      if (failure?.status === 'rejected') throw failure.reason
      devices.push(...resolved)
    }
    signal.throwIfAborted()
    this.assertHostAuthorizationForDeviceDiscovery()
    return devices
  }

  /**
   * Device discovery is exposed through the local app control route. When this
   * installation also runs a Host, keep that route closed after the Host's
   * Server credential has become terminally invalid. The Client credential can
   * remain usable for a short time after a revoke, so checking only
   * `ClientServerApi.listDevices()` would otherwise leak the device directory
   * from a Host that the user has already been told to re-authorize.
   */
  private assertHostAuthorizationForDeviceDiscovery(): void {
    const status = this.host?.hostStatus()
    if (status?.pairingHostOnly) throw new ClientModeError('DEVICE_SCOPE_REQUIRED', 'This Host only accepts incoming Remote connections.')
    if (status === undefined || status.error === undefined || !HOST_AUTHORIZATION_ERRORS.has(status.error)) return
    const message = status.error === 'DEVICE_REVOKED'
      ? 'The local Host was revoked on the Server. Sign out and authorize this Host again.'
      : 'The local Host authorization is no longer valid. Sign out and authorize this Host again.'
    throw new ClientModeError(status.error, message)
  }

  async authorizeClientWithAccount(email: string, password: string, verification?: AccountVerification): Promise<unknown> {
    const authorization = await this.server.authorizeWithAccount(await this.ensureIdentity(), email, password, async authorizationReset => {
      this.identity = await this.identities.reset(this.config.deviceName, { authorizationReset })
      return this.identity
    }, verification)
    this.invalidateHostEnrollment()
    await this.authorizeHostByDefault()
    this.clientAuthRequired = false
    this.logger.info('Client account authorized')
    return authorization
  }

  async startClientOAuthQrLogin(provider: OAuthProvider): Promise<unknown> {
    return this.server.startOAuthQrLogin(provider)
  }

  async pollClientOAuthQrLogin(qrId: string): Promise<unknown> {
    let result: Awaited<ReturnType<ClientServerApi['pollOAuthQrLogin']>>
    try {
      result = await this.server.pollOAuthQrLogin(await this.ensureIdentity(), qrId, async authorizationReset => {
        this.identity = await this.identities.reset(this.config.deviceName, { authorizationReset })
        this.server.bindIdentity(this.identity)
        this.logger.info('Rotated revoked Client identity before QR authorization retry')
        return this.identity
      })
    } catch (error) {
      this.logger.warn('Client QR login failed', { code: safeErrorCode(error) })
      throw error
    }
    if (result.status === 'complete') this.logger.info('Client account authorized with QR login')
    if (result.status === 'complete') {
      this.invalidateHostEnrollment()
      this.clientAuthRequired = false
      await this.authorizeHostByDefault()
    }
    return result
  }

  async clearClientAuthorization(): Promise<void> {
    this.invalidateHostEnrollment(true)
    this.sessionTools.invalidate()
    this.clearAllAgentInteractions()
    this.agentInteractionOps.clear()
    this.clearAgentCodexState()
    this.abortSessionLifetime()
    const cleanup = Promise.allSettled([this.leaveRemote(), this.closeAllPooledConnections()])
    this.codexOpenedSessions.clear()
    this.acpOpenedSessions.clear()
    this.clearHistoryCaches()
    if (this.identity === undefined) {
      const [cleanupResults] = await Promise.all([cleanup, this.server.clearAuthorization()])
      if (this.started && !this.closed && !this.host?.hostStatus().pairingHostOnly) {
        await this.ensureIdentity()
      }
      const cleanupFailure = cleanupResults.find(result => result.status === 'rejected')
      if (cleanupFailure?.status === 'rejected') throw cleanupFailure.reason
      return
    }
    const [cleanupResults, revokeResults] = await Promise.all([
      cleanup,
      Promise.allSettled([this.server.revokeCurrentDevice()]),
    ])
    // A Host-only installation never creates a Client identity on logout.
    if (this.host?.hostStatus().pairingHostOnly) this.identity = undefined
    else { this.identity = await this.identities.reset(this.config.deviceName); this.server.bindIdentity(this.identity) }
    const cleanupFailure = cleanupResults.find(result => result.status === 'rejected')
    if (cleanupFailure?.status === 'rejected') throw cleanupFailure.reason
    const revokeFailure = revokeResults.find(result => result.status === 'rejected')
    if (revokeFailure?.status === 'rejected') throw revokeFailure.reason
  }

  async setHostAuthorization(enabled: boolean): Promise<unknown> {
    if (this.host === undefined) throw new ClientModeError('METHOD_NOT_ALLOWED', 'This plugin is not running as a Host.')
    if (!enabled) {
      await this.host.clearHostAuthorization()
      return this.status()
    }
    await this.enrollLocalHost(this.host, this.host.hostStatus().deviceId, false)
    return this.status()
  }

  private async enrollLocalHost(host: HostAuthorizationControl, hostId: string | undefined, automatic: boolean): Promise<void> {
    const epoch = this.clientAuthorizationEpoch
    const client = await this.ensureIdentity()
    let credentials = await this.server.authenticate(client)
    const assertCurrent = (): void => {
      const status = host.hostStatus()
      if (epoch !== this.clientAuthorizationEpoch || this.closed || this.identity?.deviceId !== client.deviceId || status.deviceId !== hostId
        || status.pairingHostOnly || (automatic && this.config.hostControl?.enabled === false)) {
        throw new ClientModeError('CONNECTION_CLOSED', 'Local authorization changed while enabling the Host.')
      }
    }
    assertCurrent()
    await host.authorizeHostAsOwned(credentials.accessToken, credentials.account, {
      assertCurrent: async () => {
        await this.server.requireCurrentAuthorization(credentials)
        assertCurrent()
      },
      refresh: async () => {
        assertCurrent()
        const next = await this.server.refreshCredentials(credentials.accessToken)
        assertCurrent()
        if (next.account !== credentials.account || next.deviceId !== credentials.deviceId) {
          throw new ClientModeError('CONNECTION_CLOSED', 'The authorizing Client changed.')
        }
        credentials = next
        return next.accessToken
      },
    })
  }

  async setMode(
    mode: HarnessMode,
    targetDeviceId?: string,
    signal?: AbortSignal,
    assertAuthority?: () => void,
  ): Promise<Record<string, unknown>> {
    if (mode === 'local') {
      await this.leaveRemote()
      this.logger.info('Harness target switched', { mode: 'local' })
      return this.status()
    }
    if (targetDeviceId === undefined || targetDeviceId.length === 0) {
      throw new ClientModeError('INVALID_MESSAGE', 'A targetDeviceId is required for remote mode.')
    }
    assertAuthority?.()
    signal = this.beginSelection(signal)
    const lifetime = this.remoteLifetime.signal
    const { remote: next, release } = await this.acquireForegroundRemote(targetDeviceId, signal)
    let committed = false
    const checkAuthority = (): void => {
      try { assertAuthority?.() } catch (error) {
        this.connection.clearConnectionProgress(next.progressRunId)
        throw error
      }
    }
    try {
      try {
        this.assertRemoteCompatible(next)
      } catch (error) {
        this.connection.clearConnectionProgress(next.progressRunId)
        throw error
      }
      const previous = this.connected
      await this.closePreview()
      if (signal.aborted || lifetime.aborted || this.closed) {
        this.connection.clearConnectionProgress(next.progressRunId)
        throw new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.')
      }
      checkAuthority()
      this.pinUiRemote(next)
      committed = true
      this.connected = next
      this.attentionFollow.sync(next)
      this.connection.clearConnectionProgress(next.progressRunId)
      this.pendingWorkspaceSelection = undefined
      await this.closeCodexVirtual()
      this.assertRemoteCurrent(next, signal)
      checkAuthority()
      await this.closeCursorVirtual()
      this.assertRemoteCurrent(next, signal)
      checkAuthority()
      this.selectRemoteTarget(next)
      await this.codexStreamBridge.closeCodexStreams(previous?.client)
      if (previous !== undefined && previous !== next) {
        await this.unpinUiRemote(previous, true).catch(() => undefined)
      }
      this.logger.info('Harness target switched', { mode: 'remote', targetDeviceId: shortId(next.target.deviceId) })
      return this.status()
    } finally {
      release(!committed)
    }
  }

  async listRemoteDirectory(targetDeviceId: string, path?: string, signal?: AbortSignal): Promise<RemoteDirectoryListing> {
    const remote = await this.ensureConnected(targetDeviceId, signal)
    const value = await new RemoteTypertGateway(remote.client).invoke({
      namespace: 'directoryPicker', method: 'list',
      args: path === undefined ? {} : { path },
      ...(signal === undefined ? {} : { signal }),
    })
    return value as RemoteDirectoryListing
  }

  async listRemoteWorkspaces(targetDeviceId: string, signal?: AbortSignal): Promise<RemoteWorkspaceView[]> {
    const remote = await this.ensureConnected(targetDeviceId, signal)
    return readRemoteWorkspaceBaseline(new RemoteTypertGateway(remote.client), signal)
  }

  async discoverToolWebServices(targetDeviceId: string, signal: AbortSignal): Promise<{ ports: number[] }> {
    return this.withToolRemote(targetDeviceId, signal, async (remote, activeSignal) => {
      if (!remote.features.dshWebService) return { ports: [] }
      return dshWebServicePortsSchema.parse(await remote.client.rpc('loopback.call', { op: 'describe' }, activeSignal))
    })
  }

  /** Read-only Agent discovery owns a temporary carrier, never the UI selection. */
  async discoverToolWorkspaces(targetDeviceId: string, signal: AbortSignal): Promise<{
    workspaces: Array<RemoteWorkspaceView & { backend: string }>
    unavailable: Array<{ backend: string; code: string }>
  }> {
    return this.withToolRemote(targetDeviceId, signal, async (remote, activeSignal) => {
      const workspaces: Array<RemoteWorkspaceView & { backend: string }> = []
      const unavailable: Array<{ backend: string; code: string }> = []
      const read = async (backend: string, query: () => Promise<RemoteWorkspaceView[]>) => {
        activeSignal.throwIfAborted()
        try {
          for (const row of await query()) {
            workspaces.push({ backend, workspaceId: row.workspaceId, path: row.path, title: row.title })
          }
        } catch (error) {
          activeSignal.throwIfAborted()
          this.logger?.warn('agent workspace discovery failed', {
            backend,
            hostId: shortId(targetDeviceId),
            code: remoteRpcErrorCode(error),
          })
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

  private async withToolRemote<T>(
    targetDeviceId: string,
    signal: AbortSignal,
    query: (remote: ConnectedRemote, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    this.assertHostAuthorizationForDeviceDiscovery()
    if (this.closed) throw new ClientModeError('CANCELLED', 'The Remote runtime is closed.')
    const activeSignal = AbortSignal.any([signal, this.sessionLifetime.signal])
    // Preserve compatibility with tests that inject `state.connected` directly
    // without going through the connection pool.
    const injected = this.connected
    if (injected?.target.deviceId === targetDeviceId && !this.remoteLeases.has(injected)) {
      this.assertRemoteCurrent(injected, activeSignal)
      const result = await query(injected, activeSignal)
      this.assertRemoteCurrent(injected, activeSignal)
      this.assertHostAuthorizationForDeviceDiscovery()
      return result
    }
    const remote = await this.acquirePeerRemote(targetDeviceId, activeSignal, { foreground: false, leaseKind: 'tool' })
    try {
      activeSignal.throwIfAborted()
      const result = await query(remote, activeSignal)
      activeSignal.throwIfAborted()
      this.assertHostAuthorizationForDeviceDiscovery()
      return result
    } finally {
      this.releaseToolLease(remote)
    }
  }

  async openRemoteWorkspace(targetDeviceId: string, path: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (path.trim() === '') throw new ClientModeError('INVALID_MESSAGE', 'A remote working directory is required.')
    const remote = await this.ensureConnected(targetDeviceId, signal)
    this.assertRemoteCompatible(remote)
    const workspace = await new RemoteTypertGateway(remote.client).invoke({
      namespace: 'workspace', method: 'create',
      args: { request: { path } },
      ...(signal === undefined ? {} : { signal }),
    }) as { workspace: unknown; created: boolean }
    this.assertRemoteCurrent(remote, signal)
    await this.closeCodexVirtual()
    this.assertRemoteCurrent(remote, signal)
    await this.closeCursorVirtual()
    this.assertRemoteCurrent(remote, signal)
    this.selectRemoteTarget(remote)
    const workspaceId = workspaceRecordId(workspace.workspace)
    this.pendingWorkspaceSelection = { targetDeviceId: remote.target.deviceId, workspaceId }
    this.logger.info('Remote workspace opened', { targetDeviceId: shortId(remote.target.deviceId) })
    return { ...this.status(), workspace }
  }

  async listCodexWorkspaces(targetDeviceId: string, signal?: AbortSignal): Promise<CodexVirtualWorkspaceView[]> {
    const remote = await this.ensureConnected(targetDeviceId, signal)
    await this.refreshRemoteFeatures(remote)
    if (!remote.features.codex) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not provide CodeX workspaces.')
    }
    return discoverCodexVirtualWorkspaces(new CodexRemoteClient(remote.client), signal)
  }

  async openCodexWorkspace(
    targetDeviceId: string,
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const generation = ++this.codexOpenGeneration
    const remote = await this.ensureConnected(targetDeviceId, signal, () => this.codexOpenGeneration === generation)
    return this.selectCodexWorkspace(remote, workspaceId, generation, signal)
  }

  private sharedAgentLifetimeSignal(): AbortSignal | undefined {
    const signals = [this.sessionLifetime?.signal, this.agentLifetime?.signal]
      .filter((s): s is AbortSignal => s !== undefined)
    if (signals.length === 0) return undefined
    return signals.length === 1 ? signals[0] : AbortSignal.any(signals)
  }

  private async loadAgentCodexCatalog(
    hostId: string,
    codex: CodexRemoteClient,
    signal: AbortSignal,
    forceRefresh = false,
  ): Promise<{ catalog: Awaited<ReturnType<typeof loadCodexCatalog>>; fromCache: boolean }> {
    const cache = (this.agentCodexCatalogCache ??= new Map())
    const flights = (this.agentCodexCatalogFlights ??= new Map())
    const now = Date.now()
    if (!forceRefresh) {
      const hit = cache.get(hostId)
      if (hit && now - hit.loadedAt < 2_000) {
        return { catalog: hit.catalog, fromCache: true }
      }
      const inFlight = flights.get(hostId)
      if (inFlight) {
        return { catalog: await raceAbort(inFlight, signal), fromCache: false }
      }
    }
    const flightSignal = this.sharedAgentLifetimeSignal()
    const flight = loadCodexCatalog(codex, flightSignal).then(catalog => {
      if (cache.has(hostId)) cache.delete(hostId)
      else if (cache.size >= 32) {
        const oldest = cache.keys().next().value
        if (oldest !== undefined) cache.delete(oldest)
      }
      cache.set(hostId, { catalog, loadedAt: Date.now() })
      return catalog
    })
    if (!forceRefresh) {
      flights.set(hostId, flight)
      void flight.finally(() => {
        if (flights.get(hostId) === flight) flights.delete(hostId)
      }).catch(() => undefined)
    }
    return { catalog: await raceAbort(flight, signal), fromCache: false }
  }

  private async runCodexTransfer<T>(
    hostId: string,
    signal: AbortSignal,
    fn: () => Promise<T>,
  ): Promise<T> {
    const chains = (this.agentCodexTransferChains ??= new Map())
    const prev = chains.get(hostId) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>(resolve => { release = resolve })
    const chained = prev.then(() => next)
    chains.set(hostId, chained)
    try {
      await raceAbort(prev, signal)
      signal.throwIfAborted()
      try {
        return await fn()
      } catch (error) {
        if (signal.aborted || remoteRpcErrorCode(error) !== 'RATE_LIMITED') throw error
        this.logger?.warn('agent codex transfer rate-limited; retrying', { hostId: shortId(hostId) })
        await abortableDelay(250, signal)
        return await fn()
      }
    } finally {
      release()
      if (chains.get(hostId) === chained) chains.delete(hostId)
    }
  }

  async listAgentCodexSessions(
    hostId: string,
    workspaceId: string,
    offset: number,
    limit: number,
    signal: AbortSignal,
  ): Promise<{
    hostId: string
    backend: 'codex'
    workspaceId: string
    sessions: Array<{ sessionId: string; title: string; running: boolean; blank: boolean; updatedAt: number }>
    nextOffset: number | null
  }> {
    return this.withToolRemote(hostId, signal, async (remote, active) => {
      if (!remote.features.codex) {
        await this.refreshRemoteFeatures?.(remote).catch(() => undefined)
      }
      if (!remote.features.codex) {
        throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not provide CodeX workspaces.')
      }
      const codex = new CodexRemoteClient(remote.client)
      let { catalog, fromCache } = await this.loadAgentCodexCatalog(hostId, codex, active, false)
      let workspace = catalog.workspaces.find(item => item.workspaceId === workspaceId)
      if (workspace === undefined && fromCache) {
        ;({ catalog } = await this.loadAgentCodexCatalog(hostId, codex, active, true))
        workspace = catalog.workspaces.find(item => item.workspaceId === workspaceId)
      }
      if (workspace === undefined) {
        throw new ClientModeError('WORKSPACE_NOT_FOUND', 'The selected CodeX workspace is no longer available.')
      }
      const allowed = new Set(workspace.sessionIds)
      const owned = catalog.sessions
        .filter(item => allowed.has(item.id))
        .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
      const slice = owned.slice(offset, offset + limit).map(item => ({
        sessionId: item.id,
        title: (item.title ?? item.preview ?? '').slice(0, 500),
        running: item.status === 'running' || item.status === 'waiting',
        blank: false,
        updatedAt: item.updatedAt,
      }))
      return {
        hostId,
        backend: 'codex',
        workspaceId,
        sessions: slice,
        nextOffset: offset + slice.length < owned.length ? offset + slice.length : null,
      }
    })
  }

  private async verifyCodexWorkspace(
    remote: ConnectedRemote,
    hostId: string,
    workspaceId: string,
    sessionId: string | undefined,
    signal: AbortSignal,
  ) {
    if (!remote.features.codex) {
      await this.refreshRemoteFeatures?.(remote).catch(() => undefined)
    }
    if (!remote.features.codex) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not provide CodeX workspaces.')
    }
    const parsed = sessionId === undefined ? undefined : parseCodexSessionId(sessionId)
    if (sessionId !== undefined && !parsed) {
      throw new ClientModeError('CODEX_SESSION_INVALID', 'The CodeX session identifier is invalid.')
    }
    const codex = new CodexRemoteClient(remote.client)
    let { catalog, fromCache } = await this.loadAgentCodexCatalog(hostId, codex, signal, false)
    let workspace = catalog.workspaces.find(item => item.workspaceId === workspaceId)
    if (workspace === undefined && fromCache) {
      ;({ catalog, fromCache } = await this.loadAgentCodexCatalog(hostId, codex, signal, true))
      workspace = catalog.workspaces.find(item => item.workspaceId === workspaceId)
    }
    if (workspace === undefined) {
      throw new ClientModeError('WORKSPACE_NOT_FOUND', 'The selected CodeX workspace is no longer available.')
    }
    let isBlank = false
    if (sessionId !== undefined) {
      const blankKey = `${hostId}\0${sessionId}`
      let inCatalog = workspace.sessionIds.includes(sessionId)
      isBlank = !inCatalog && this.agentCodexBlankThreads.get(blankKey)?.workspaceId === workspaceId
      if (!inCatalog && !isBlank && fromCache) {
        ;({ catalog } = await this.loadAgentCodexCatalog(hostId, codex, signal, true))
        workspace = catalog.workspaces.find(item => item.workspaceId === workspaceId)
        if (workspace === undefined) {
          throw new ClientModeError('WORKSPACE_NOT_FOUND', 'The selected CodeX workspace is no longer available.')
        }
        inCatalog = workspace.sessionIds.includes(sessionId)
        isBlank = !inCatalog && this.agentCodexBlankThreads.get(blankKey)?.workspaceId === workspaceId
      }
      if (!inCatalog && !isBlank) {
        throw new ClientModeError('SESSION_NOT_IN_WORKSPACE', 'The selected CodeX session does not belong to this workspace.')
      }
      if (inCatalog) this.agentCodexBlankThreads.delete(blankKey)
    }
    const catalogSession = sessionId === undefined ? undefined : catalog.sessions.find(item => item.id === sessionId)
    return { codex, catalog, workspace, parsed, isBlank, catalogSession }
  }

  private async readCodexPage(
    codex: CodexRemoteClient,
    threadId: string,
    sessionId: string,
    options: { cursor?: { throughSeq: number; beforeSeq: number }; maxMessages?: number },
    isBlank: boolean,
    signal: AbortSignal,
    meta?: { hostId?: string; workspaceId?: string },
  ): Promise<CodexNativeHistoryPage> {
    const maxMessages = options.maxMessages ?? AGENT_HISTORY_DEFAULT_MESSAGES
    const maxBytes = 512 * 1024
    const hostId = meta?.hostId ?? ''
    const flightKey = JSON.stringify([
      hostId,
      threadId,
      options.cursor?.beforeSeq ?? null,
      options.cursor?.throughSeq ?? null,
      maxMessages,
    ])
    const flights = (this.agentCodexHistoryFlights ??= new Map())
    const existingFlight = flights.get(flightKey)
    if (existingFlight) {
      return raceAbort(existingFlight, signal)
    }
    const flightSignal = this.sharedAgentLifetimeSignal() ?? signal
    const loadPage = async (): Promise<CodexNativeHistoryPage> => {
      let rawPage: unknown
      try {
        rawPage = asRecord(await this.runCodexTransfer(hostId, flightSignal, () => codex.request('dsh/sessionHistory', {
          threadId,
          ...(options.cursor ? { beforeSeq: options.cursor.beforeSeq, throughSeq: options.cursor.throughSeq } : {}),
          maxMessages,
        }, flightSignal)))
      } catch (error) {
        if (flightSignal.aborted) throw error
        if (isBlank && remoteRpcErrorCode(error) === 'CODEX_UPSTREAM_ERROR') {
          return {
            header: { version: 1, id: sessionId, createdAt: Date.now() },
            cursor: -1,
            nextTurn: 0,
            records: [],
            hasMore: false,
          }
        }
        if (!isLegacySessionHistoryUnsupported(error)) {
          this.logger?.warn('agent codex history read failed', {
            hostId: shortId(hostId),
            sessionId: shortId(sessionId),
            stage: 'dsh/sessionHistory',
            code: remoteRpcErrorCode(error),
          })
          throw error
        }
        this.logger?.info('agent codex history fallback to thread/read', {
          hostId: shortId(hostId),
          sessionId: shortId(sessionId),
          code: remoteRpcErrorCode(error),
        })
        let thread: Record<string, unknown>
        try {
          const readRes = asRecord(await this.runCodexTransfer(hostId, flightSignal, () => codex.request('thread/read', { threadId, includeTurns: true }, flightSignal)))
          thread = asRecord(readRes.thread)
        } catch (readError) {
          if (flightSignal.aborted) throw readError
          if (isBlank && remoteRpcErrorCode(readError) === 'CODEX_UPSTREAM_ERROR') {
            return {
              header: { version: 1, id: sessionId, createdAt: Date.now() },
              cursor: -1,
              nextTurn: 0,
              records: [],
              hasMore: false,
            }
          }
          this.logger?.warn('agent codex history read failed', {
            hostId: shortId(hostId),
            sessionId: shortId(sessionId),
            stage: 'thread/read',
            code: remoteRpcErrorCode(readError),
          })
          throw readError
        }
        if (thread.id !== threadId) {
          throw new ClientModeError('INVALID_MESSAGE', 'CodeX returned an invalid Thread history.')
        }
        const projected = projectCodexNativeHistory(thread, sessionId, 'legacy')
        rawPage = paginateCodexNativeHistory(projected, {
          beforeSeq: options.cursor?.beforeSeq,
          throughSeq: options.cursor?.throughSeq,
          maxMessages,
          maxBytes,
        })
      }
      if (!isCodexNativeHistoryPage(rawPage, sessionId)) {
        throw new ClientModeError('INVALID_MESSAGE', 'CodeX Remote returned an invalid paginated History.')
      }
      if (meta?.hostId && meta.workspaceId) {
        const targetKey = agentTargetKey({ hostId: meta.hostId, backend: 'codex', workspaceId: meta.workspaceId, sessionId })
        const rawObj = asRecord(rawPage)
        const preset = rawObj.permissionPreset
        if (this.agentCodexPermissions && (preset === 'workspace-write' || preset === 'danger-full-access')) {
          this.setBoundedCodexMap(this.agentCodexPermissions, targetKey, preset, 256)
        }
        if (this.agentCodexUsage) {
          const cp = parseContextPressure(rawObj.contextPressure)
          const tu = parseTokenUsage(rawObj.tokenUsage)
          if (cp || tu) {
            this.setBoundedCodexMap(this.agentCodexUsage, targetKey, {
              ...(cp ? { contextPressure: cp } : {}),
              ...(tu ? { tokenUsage: tu } : {}),
            }, 256)
          }
        }
      }
      const page = enforceCodexHistoryPageBudget(rawPage, { maxMessages, maxBytes })
      for (const entry of page.records) {
        const ev = asRecord(asRecord(entry).event)
        if (!Number.isSafeInteger(ev.seq) || (ev.seq as number) < 0 || typeof ev.type !== 'string') {
          throw new ClientModeError('INVALID_MESSAGE', 'CodeX Remote returned an invalid History record.')
        }
      }
      if (options.cursor && page.records.some(entry => entry.event.seq >= options.cursor!.beforeSeq)) {
        throw new ClientModeError('INVALID_HISTORY_PAGE', 'Invalid CodeX history page.')
      }
      return page
    }
    const flight = loadPage()
    flights.set(flightKey, flight)
    void flight.finally(() => {
      if (flights.get(flightKey) === flight) flights.delete(flightKey)
    }).catch(() => undefined)
    return raceAbort(flight, signal)
  }

  private setBoundedCodexMap<V>(map: Map<string, V>, key: string, value: V, limit: number): void {
    if (map.has(key)) map.delete(key)
    else if (map.size >= limit) {
      const oldest = map.keys().next().value
      if (oldest !== undefined) map.delete(oldest)
    }
    map.set(key, value)
  }

  private codexStatusFrom(
    catalogStatus: string | undefined,
    page?: { activeTurnId?: string; records: ReadonlyArray<{ event: { type: string; data: unknown } }> },
    isTailPage = true,
  ): 'idle' | 'running' | 'needs_user_input' | 'failed' {
    let status: 'idle' | 'running' | 'needs_user_input' | 'failed' = catalogStatus === 'waiting'
      ? 'needs_user_input'
      : catalogStatus === 'running'
        ? 'running'
        : catalogStatus === 'failed'
          ? 'failed'
          : 'idle'
    if (page && status === 'idle' && typeof page.activeTurnId === 'string' && page.activeTurnId.length > 0) {
      status = 'running'
    } else if (page && status === 'idle' && isTailPage) {
      for (let index = page.records.length - 1; index >= 0; index -= 1) {
        const event = page.records[index]!.event
        if (event.type !== 'turn/end') continue
        const reason = asRecord(event.data).reason
        if (reason === 'error' || reason === 'failed' || asRecord(reason).kind === 'error' || asRecord(reason).kind === 'failed') {
          status = 'failed'
        }
        break
      }
    }
    return status
  }

  readAgentSessionHistory(
    target: SessionTarget,
    options: { cursor?: { throughSeq: number; beforeSeq: number }; maxMessages?: number },
    signal: AbortSignal,
  ): Promise<unknown> {
    return this.sessionTools.readForDesktop(
      {
        ...target,
        ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
        maxMessages: options.maxMessages ?? AGENT_HISTORY_DEFAULT_MESSAGES,
      },
      signal,
      MAX_STREAM_SNAPSHOT_BUDGET,
    )
  }

  async readAgentCodexHistory(
    hostId: string,
    workspaceId: string,
    sessionId: string,
    options: { cursor?: { throughSeq: number; beforeSeq: number }; maxMessages?: number },
    signal: AbortSignal,
  ): Promise<{
    hostId: string
    backend: 'codex'
    workspaceId: string
    sessionId: string
    status: 'idle' | 'running' | 'needs_user_input' | 'failed'
    records: Array<{ seq: number; type: string; json: string; truncated: boolean }>
    hasMore: boolean
    nextCursor: { throughSeq: unknown; beforeSeq: number } | null
  }> {
    return this.withToolRemote(hostId, signal, async (remote, active) => {
      const { codex, parsed, isBlank, catalogSession } = await this.verifyCodexWorkspace(
        remote,
        hostId,
        workspaceId,
        sessionId,
        active,
      )
      // Pure in-memory read: do not mutate codexVirtual, codexHistoryCaches, or SessionStore.
      const page = await this.readCodexPage(codex, parsed!.threadId, sessionId, options, isBlank, active, { hostId, workspaceId })
      const targetKey = agentTargetKey({ hostId, backend: 'codex', workspaceId, sessionId })
      if (typeof page.activeTurnId === 'string' && page.activeTurnId.length > 0) {
        this.setBoundedCodexMap(this.agentCodexActiveTurns, targetKey, page.activeTurnId, 256)
      } else if (options.cursor === undefined) {
        this.agentCodexActiveTurns.delete(targetKey)
      }
      const maxSeq = page.records.reduce((max, entry) => Math.max(max, entry.event.seq), -1)
      const throughSeq = options.cursor?.throughSeq ?? Math.max(page.cursor, maxSeq)
      const effectiveHasMore = page.hasMore && (page.records.length === 0 || page.records[0]!.event.seq > 0)
      const history = boundedHistory(
        page.records as unknown as Record<string, unknown>[],
        effectiveHasMore,
        throughSeq,
        MAX_STREAM_SNAPSHOT_BUDGET,
      )
      const status = this.codexStatusFrom(catalogSession?.status, page, options.cursor === undefined)
      return {
        hostId,
        backend: 'codex',
        workspaceId,
        sessionId,
        status,
        ...history,
      }
    })
  }

  private runAgentCodexOp(
    scopedOperationId: string,
    fingerprint: string,
    sessionId: string | undefined,
    work: (receipt: AgentCodexReceipt) => Promise<AgentCodexReceipt>,
  ): Promise<AgentCodexReceipt> {
    if (this.sessionTools?.hasOperation(scopedOperationId)) {
      return Promise.resolve({ operationId: scopedOperationId, status: 'rejected', reason: 'OPERATION_ID_CONFLICT' })
    }
    const existing = this.agentWriteOps.get(scopedOperationId)
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return Promise.resolve({ operationId: scopedOperationId, status: 'rejected', reason: 'OPERATION_ID_CONFLICT' })
      }
      return existing.pending
    }
    // No FIFO eviction: dropping an old key would allow an uncertain mutation to replay.
    if (this.agentWriteOps.size >= 1024) {
      return Promise.resolve({ operationId: scopedOperationId, status: 'rejected', reason: 'OPERATION_RECEIPT_LIMIT' })
    }
    const receipt: AgentCodexReceipt = {
      operationId: scopedOperationId,
      ...(sessionId === undefined ? {} : { sessionId }),
      status: 'pending',
    }
    const entry: AgentCodexOpEntry = { fingerprint, receipt, pending: undefined! }
    entry.pending = Promise.resolve().then(() => work(receipt)).then(
      settled => {
        Object.assign(receipt, settled)
        return receipt
      },
      () => {
        receipt.status = 'unknown'
        return receipt
      },
    )
    this.agentWriteOps.set(scopedOperationId, entry)
    return entry.pending
  }

  createAgentCodexSession(
    hostId: string,
    workspaceId: string,
    scopedOpId: string,
    signal: AbortSignal,
  ): Promise<AgentCodexReceipt> {
    const fingerprint = hashAgentScope('sha256').update(JSON.stringify(['codex.create', hostId, workspaceId])).digest('hex')
    return this.runAgentCodexOp(scopedOpId, fingerprint, undefined, async receipt => {
      let dispatched = false
      try {
        return await this.withToolRemote(hostId, signal, async (remote, active) => {
          const { codex, workspace } = await this.verifyCodexWorkspace(remote, hostId, workspaceId, undefined, active)
          const directory = await loadCodexModelDirectory(codex, active)
          active.throwIfAborted()
          dispatched = true
          const result = asRecord(await codex.request('thread/start', {
            cwd: workspace.path,
            model: directory.default.model,
            permissionPreset: 'workspace-write',
          }, active))
          const rawThread = asRecord(result.thread)
          const projected = projectCodexThread({ ...rawThread, cwd: workspace.path, turns: Array.isArray(rawThread.turns) ? rawThread.turns : [] })
          if (!projected) return { ...receipt, status: 'unknown' }
          const blankKey = `${hostId}\0${projected.id}`
          this.setBoundedCodexMap(this.agentCodexBlankThreads, blankKey, {
            hostId,
            workspaceId,
            cwd: workspace.path,
            createdAt: Date.now(),
          }, 64)
          const targetKey = agentTargetKey({ hostId, backend: 'codex', workspaceId, sessionId: projected.id })
          this.setBoundedCodexMap(this.agentCodexModels, targetKey, directory.default, 256)
          const effectivePerm = codexPermissionPresetFromResponse(result) ?? 'workspace-write'
          this.setBoundedCodexMap(this.agentCodexPermissions, targetKey, effectivePerm, 256)
          this.agentCodexCatalogCache?.delete(hostId)
          return { ...receipt, sessionId: projected.id, status: 'accepted' }
        })
      } catch (error) {
        if (!dispatched) {
          this.agentWriteOps.delete(scopedOpId)
          return { ...receipt, status: 'rejected', reason: remoteRpcErrorCode(error) }
        }
        return { ...receipt, status: 'unknown' }
      }
    })
  }

  sendAgentCodexMessage(
    target: SessionTarget,
    message: string,
    scopedOpId: string,
    signal: AbortSignal,
    attachments?: Array<{ receiptId: string }>,
  ): Promise<AgentCodexReceipt> {
    const receiptIds = attachments?.map(a => a.receiptId) ?? []
    const fingerprint = hashAgentScope('sha256').update(JSON.stringify([
      'codex.send',
      target.hostId,
      target.workspaceId,
      target.sessionId,
      message,
      receiptIds,
    ])).digest('hex')
    return this.runAgentCodexOp(scopedOpId, fingerprint, target.sessionId, async receipt => {
      let dispatched = false
      try {
        return await this.withToolRemote(target.hostId, signal, async (remote, active) => {
          const { codex, parsed, isBlank, catalogSession } = await this.verifyCodexWorkspace(
            remote,
            target.hostId,
            target.workspaceId,
            target.sessionId,
            active,
          )
          const targetKey = agentTargetKey(target)
          if (
            catalogSession?.status === 'running'
            || catalogSession?.status === 'waiting'
            || this.agentCodexActiveTurns.has(targetKey)
          ) {
            this.agentWriteOps.delete(scopedOpId)
            return { ...receipt, status: 'rejected', reason: 'CODEX_SESSION_BUSY' }
          }
          const staged: Array<{ mediaType: string; data: string }> = []
          if (receiptIds.length > 0) {
            this.pruneAgentStagedUploads()
            const limits = this.computeAgentUploadLimits(remote, 'codex')
            let totalBytes = 0
            for (const rid of receiptIds) {
              const entry = this.agentStagedUploads.get(rid)
              if (!entry || entry.targetKey !== targetKey) {
                this.agentWriteOps.delete(scopedOpId)
                return { ...receipt, status: 'rejected', reason: 'ATTACHMENT_EXPIRED' }
              }
              totalBytes += entry.bytes
              if (totalBytes > limits.maxMessageBytes) {
                this.agentWriteOps.delete(scopedOpId)
                return { ...receipt, status: 'rejected', reason: 'UPLOAD_TOO_LARGE' }
              }
              staged.push({ mediaType: entry.mediaType, data: entry.data })
            }
          }
          const knownSelection = this.agentCodexModels.get(targetKey)
            ?? (catalogSession?.model
              ? {
                provider: CODEX_PROVIDER,
                model: catalogSession.model,
                ...(catalogSession.reasoningEffort ? { reasoningEffort: catalogSession.reasoningEffort } : {}),
              }
              : undefined)
          const selection = knownSelection ?? (await loadCodexModelDirectory(codex, active)).default
          let permission = this.agentCodexPermissions.get(targetKey)
          if (!isBlank) {
            const resumeRes = await codex.request('thread/resume', {
              threadId: parsed!.threadId,
              model: selection.model,
            }, active)
            const serverPreset = codexPermissionPresetFromResponse(resumeRes)
            if (permission === undefined && serverPreset !== undefined) {
              permission = serverPreset
              this.setBoundedCodexMap(this.agentCodexPermissions, targetKey, serverPreset, 256)
            }
          }
          active.throwIfAborted()
          for (const rid of receiptIds) this.agentStagedUploads.delete(rid)
          const input: Array<Record<string, unknown>> = [
            ...(message.trim().length > 0 ? [{ type: 'text', text: message }] : []),
            ...staged.map(s => ({ type: 'image', mediaType: s.mediaType, data: s.data })),
          ]
          dispatched = true
          const started = asRecord(await codex.request('turn/start', {
            threadId: parsed!.threadId,
            input,
            ...codexModelParams(selection),
            ...(permission === undefined ? {} : { permissionPreset: permission }),
          }, active))
          const turnId = asRecord(started.turn).id
          if (typeof turnId === 'string' && turnId.length > 0) {
            this.setBoundedCodexMap(this.agentCodexActiveTurns, targetKey, turnId, 256)
          }
          this.agentCodexBlankThreads.delete(`${target.hostId}\0${target.sessionId}`)
          return { ...receipt, status: 'accepted' }
        })
      } catch (error) {
        if (!dispatched) {
          this.agentWriteOps.delete(scopedOpId)
          return { ...receipt, status: 'rejected', reason: remoteRpcErrorCode(error) }
        }
        return { ...receipt, status: 'unknown' }
      }
    })
  }

  updateAgentQueue(
    target: SessionTarget,
    itemId: string,
    action: 'steer' | 'remove',
    signal: AbortSignal,
  ): Promise<QueueActionResult> {
    if (target.backend !== 'harness') {
      return Promise.reject(new ClientModeError('INVALID_MESSAGE', 'Queue actions are only supported for Harness sessions.'))
    }
    return this.withToolRemote(target.hostId, signal, async (remote, active) => {
      if (!remote.features.remoteGateway) {
        throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose the remote gateway.')
      }
      const gateway = new RemoteTypertGateway(remote.client)
      await this.verifyHarnessWorkspaceSession(gateway, target.workspaceId, target.sessionId, active)
      const res = await gateway.dispatch('session/updateQueue', {
        args: {
          request: {
            sessionId: target.sessionId,
            itemId,
            action: { kind: action },
          },
        },
      }, active)
      if (res.ok) return { status: 'accepted' }
      const code = res.error?.code ?? ''
      const message = typeof res.error?.message === 'string' ? res.error.message : ''
      if (
        code === 'queue-item-not-found'
        || code === 'session/queue-item-not-found'
        || code === 'queue_item_not_found'
        || /queue[\s_-]*item.*not[\s_-]*found/i.test(message)
      ) {
        return { status: 'not_found' }
      }
      return { status: 'rejected', reason: code || 'QUEUE_ACTION_FAILED' }
    })
  }

  steerAgentCodexMessage(
    target: SessionTarget,
    message: string,
    scopedOpId: string,
    signal: AbortSignal,
    attachments?: Array<{ receiptId: string }>,
  ): Promise<AgentCodexReceipt> {
    const receiptIds = attachments?.map(a => a.receiptId) ?? []
    const fingerprint = hashAgentScope('sha256').update(JSON.stringify([
      'codex.steer',
      target.hostId,
      target.workspaceId,
      target.sessionId,
      message,
      receiptIds,
    ])).digest('hex')
    return this.runAgentCodexOp(scopedOpId, fingerprint, target.sessionId, async receipt => {
      let dispatched = false
      try {
        return await this.withToolRemote(target.hostId, signal, async (remote, active) => {
          const { codex, parsed, isBlank, catalogSession } = await this.verifyCodexWorkspace(
            remote,
            target.hostId,
            target.workspaceId,
            target.sessionId,
            active,
          )
          const targetKey = agentTargetKey(target)
          if (catalogSession?.status === 'waiting') {
            this.agentWriteOps.delete(scopedOpId)
            return { ...receipt, status: 'rejected', reason: 'CODEX_SESSION_WAITING' }
          }
          const savedStaged: Array<{
            rid: string
            entry: { targetKey: string; mediaType: string; data: string; name?: string; bytes: number; createdAt: number }
          }> = []
          const staged: Array<{ mediaType: string; data: string }> = []
          if (receiptIds.length > 0) {
            this.pruneAgentStagedUploads()
            const limits = this.computeAgentUploadLimits(remote, 'codex')
            let totalBytes = 0
            for (const rid of receiptIds) {
              const entry = this.agentStagedUploads.get(rid)
              if (!entry || entry.targetKey !== targetKey) {
                this.agentWriteOps.delete(scopedOpId)
                return { ...receipt, status: 'rejected', reason: 'ATTACHMENT_EXPIRED' }
              }
              totalBytes += entry.bytes
              if (totalBytes > limits.maxMessageBytes) {
                this.agentWriteOps.delete(scopedOpId)
                return { ...receipt, status: 'rejected', reason: 'UPLOAD_TOO_LARGE' }
              }
              savedStaged.push({ rid, entry })
              staged.push({ mediaType: entry.mediaType, data: entry.data })
            }
          }
          let activeTurnId = this.agentCodexActiveTurns.get(targetKey)
          if (!activeTurnId && catalogSession?.status === 'running') {
            const page = await this.readCodexPage(
              codex,
              parsed!.threadId,
              target.sessionId,
              { maxMessages: 1 },
              isBlank,
              active,
              { hostId: target.hostId, workspaceId: target.workspaceId },
            ).catch(() => undefined)
            if (page?.activeTurnId) {
              activeTurnId = page.activeTurnId
              this.setBoundedCodexMap(this.agentCodexActiveTurns, targetKey, activeTurnId, 256)
            } else {
              this.agentWriteOps.delete(scopedOpId)
              return { ...receipt, status: 'rejected', reason: 'CODEX_SESSION_BUSY' }
            }
          }
          const knownSelection = this.agentCodexModels.get(targetKey)
            ?? (catalogSession?.model
              ? {
                provider: CODEX_PROVIDER,
                model: catalogSession.model,
                ...(catalogSession.reasoningEffort ? { reasoningEffort: catalogSession.reasoningEffort } : {}),
              }
              : undefined)
          const selection = knownSelection ?? (await loadCodexModelDirectory(codex, active)).default
          let permission = this.agentCodexPermissions.get(targetKey)
          active.throwIfAborted()
          const input: Array<Record<string, unknown>> = [
            ...(message.trim().length > 0 ? [{ type: 'text', text: message }] : []),
            ...staged.map(s => ({ type: 'image', mediaType: s.mediaType, data: s.data })),
          ]
          if (activeTurnId) {
            for (const { rid } of savedStaged) this.agentStagedUploads.delete(rid)
            dispatched = true
            try {
              await codex.request('turn/steer', {
                threadId: parsed!.threadId,
                expectedTurnId: activeTurnId,
                input,
              }, active)
              return { ...receipt, status: 'accepted' }
            } catch (steerError) {
              const code = remoteRpcErrorCode(steerError)
              const msg = steerError instanceof Error ? steerError.message : ''
              const isTransportUncertainty = active.aborted
                || code === 'TIMEOUT'
                || code === 'REQUEST_TIMEOUT'
                || code === 'CONNECTION_CLOSED'
                || code === 'DISCONNECTED'
                || code === 'NETWORK_ERROR'
                || code === 'DATA_CHANNEL_CLOSED'
              const turnEnded = /turn.*not.*active|no active turn|turn.*completed|already completed|expected.*turn.*completed/i.test(msg)
              if (isTransportUncertainty || !turnEnded) throw steerError
              this.agentCodexActiveTurns.delete(targetKey)
              dispatched = false
              for (const { rid, entry } of savedStaged) this.agentStagedUploads.set(rid, entry)
            }
          }
          if (!isBlank) {
            const resumeRes = await codex.request('thread/resume', {
              threadId: parsed!.threadId,
              model: selection.model,
            }, active)
            const serverPreset = codexPermissionPresetFromResponse(resumeRes)
            if (permission === undefined && serverPreset !== undefined) {
              permission = serverPreset
              this.setBoundedCodexMap(this.agentCodexPermissions, targetKey, serverPreset, 256)
            }
          }
          active.throwIfAborted()
          for (const { rid } of savedStaged) this.agentStagedUploads.delete(rid)
          dispatched = true
          const started = asRecord(await codex.request('turn/start', {
            threadId: parsed!.threadId,
            input,
            ...codexModelParams(selection),
            ...(permission === undefined ? {} : { permissionPreset: permission }),
          }, active))
          const turnId = asRecord(started.turn).id
          if (typeof turnId === 'string' && turnId.length > 0) {
            this.setBoundedCodexMap(this.agentCodexActiveTurns, targetKey, turnId, 256)
          }
          this.agentCodexBlankThreads.delete(`${target.hostId}\0${target.sessionId}`)
          return { ...receipt, status: 'accepted' }
        })
      } catch (error) {
        if (!dispatched) {
          this.agentWriteOps.delete(scopedOpId)
          return { ...receipt, status: 'rejected', reason: remoteRpcErrorCode(error) }
        }
        return { ...receipt, status: 'unknown' }
      }
    })
  }

  interruptAgentCodexSession(
    target: SessionTarget,
    scopedOpId: string,
    signal: AbortSignal,
  ): Promise<AgentCodexReceipt> {
    const fingerprint = hashAgentScope('sha256').update(JSON.stringify([
      'codex.interrupt',
      target.hostId,
      target.workspaceId,
      target.sessionId,
    ])).digest('hex')
    return this.runAgentCodexOp(scopedOpId, fingerprint, target.sessionId, async receipt => {
      let dispatched = false
      try {
        return await this.withToolRemote(target.hostId, signal, async (remote, active) => {
          const { codex, parsed, isBlank } = await this.verifyCodexWorkspace(
            remote,
            target.hostId,
            target.workspaceId,
            target.sessionId,
            active,
          )
          const targetKey = agentTargetKey(target)
          let turnId = this.agentCodexActiveTurns.get(targetKey)
          if (!turnId && !isBlank) {
            const page = await this.readCodexPage(codex, parsed!.threadId, target.sessionId, { maxMessages: 1 }, false, active, { hostId: target.hostId, workspaceId: target.workspaceId })
            if (typeof page.activeTurnId === 'string' && page.activeTurnId.length > 0) turnId = page.activeTurnId
          }
          if (!turnId) {
            this.agentWriteOps.delete(scopedOpId)
            return { ...receipt, status: 'rejected', reason: 'CODEX_SESSION_IDLE' }
          }
          active.throwIfAborted()
          dispatched = true
          await codex.request('turn/interrupt', { threadId: parsed!.threadId, turnId }, active)
          return { ...receipt, status: 'accepted' }
        })
      } catch (error) {
        if (!dispatched) {
          this.agentWriteOps.delete(scopedOpId)
          return { ...receipt, status: 'rejected', reason: remoteRpcErrorCode(error) }
        }
        return { ...receipt, status: 'unknown' }
      }
    })
  }

  getAgentCodexReceipt(scopedOpId: string): AgentCodexReceipt | undefined {
    const existing = this.agentWriteOps.get(scopedOpId)?.receipt
    return existing ? { ...existing } : undefined
  }

  private normalizeDirectoryListing(raw: unknown, fallbackPath: string): {
    path: string
    home?: string
    crumbs: Array<{ name: string; path: string }>
    entries: Array<{ name: string; path: string; hidden?: boolean }>
    truncated: boolean
  } {
    const obj = asRecord(raw)
    const dirPath = typeof obj.path === 'string' && obj.path.length > 0 ? obj.path : fallbackPath
    if (!dirPath) throw new ClientModeError('INVALID_MESSAGE', 'The Host returned an invalid directory listing.')
    const home = typeof obj.home === 'string' && obj.home.length > 0 ? obj.home : undefined
    const crumbs = Array.isArray(obj.crumbs)
      ? obj.crumbs.slice(0, 64).flatMap(item => {
        const c = asRecord(item)
        return typeof c.name === 'string' && typeof c.path === 'string' && c.path.length > 0
          ? [{ name: c.name.slice(0, 256), path: c.path.slice(0, 4096) }]
          : []
      })
      : []
    const rawEntries = Array.isArray(obj.entries) ? obj.entries : []
    const entries = rawEntries.slice(0, 500).flatMap(item => {
      const e = asRecord(item)
      const name = typeof e.name === 'string' && e.name.length > 0 ? e.name.slice(0, 256) : undefined
      const path = typeof e.path === 'string' && e.path.length > 0 ? e.path.slice(0, 4096) : undefined
      if (!name || !path) return []
      return [{ name, path, ...(e.hidden === true ? { hidden: true } : {}) }]
    })
    return {
      path: dirPath.slice(0, 4096),
      ...(home ? { home: home.slice(0, 4096) } : {}),
      crumbs,
      entries,
      truncated: obj.truncated === true || rawEntries.length > 500,
    }
  }

  async listAgentDirectory(
    hostId: string,
    backend: string | undefined,
    path: string | undefined,
    signal: AbortSignal,
  ): Promise<{
    path: string
    home?: string
    crumbs: Array<{ name: string; path: string }>
    entries: Array<{ name: string; path: string; hidden?: boolean }>
    truncated: boolean
  }> {
    return this.withToolRemote(hostId, signal, async (remote, active) => {
      if (backend === 'codex') {
        if (!remote.features.codex) {
          throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not provide CodeX workspaces.')
        }
        if (!path) {
          if (remote.features.remoteGateway) {
            const gateway = new RemoteTypertGateway(remote.client)
            const raw = await gateway.invoke({
              namespace: 'directoryPicker',
              method: 'list',
              args: {},
              signal: active,
            })
            return this.normalizeDirectoryListing(raw, '')
          }
          return { path: '', crumbs: [], entries: [], truncated: false }
        }
        const codex = new CodexRemoteClient(remote.client)
        const raw = await codex.request('dsh/directoryList', { path }, active)
        return this.normalizeDirectoryListing(raw, path)
      }
      if (backend === 'harness' || (backend === undefined && remote.features.remoteGateway) || (path === undefined && remote.features.remoteGateway)) {
        if (!remote.features.remoteGateway) {
          throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose directory listing.')
        }
        const gateway = new RemoteTypertGateway(remote.client)
        const raw = await gateway.invoke({
          namespace: 'directoryPicker',
          method: 'list',
          args: path === undefined ? {} : { path },
          signal: active,
        })
        return this.normalizeDirectoryListing(raw, path ?? '')
      }
      if (!remote.features.acpSessionTools) {
        throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose directory listing.')
      }
      if (!path) {
        throw new ClientModeError('INVALID_MESSAGE', 'A directory path is required.')
      }
      const acp = new AgentAcpClient(remote.client)
      const raw = await acp.call('dsh/directoryList', { path }, active)
      return this.normalizeDirectoryListing(raw, path)
    })
  }

  async createAgentWorkspace(
    hostId: string,
    backend: string,
    path: string,
    title: string | undefined,
    signal: AbortSignal,
    idempotencyKey?: string,
  ): Promise<{ hostId: string; backend: string; workspaceId: string; title: string; path: string }> {
    return this.withToolRemote(hostId, signal, async (remote, active) => {
      if (backend === 'codex') {
        if (!remote.features.codex) {
          throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not provide CodeX workspaces.')
        }
        const codex = new CodexRemoteClient(remote.client)
        const desiredName = (title?.trim() || pathBasename(path) || path).slice(0, 256)
        const res = asRecord(await codex.request('project/create', {
          name: desiredName,
          roots: [{ path }],
          idempotencyKey: idempotencyKey && idempotencyKey.length >= 16 ? idempotencyKey : `codex-ws-${uuidV7()}`,
        }, active))
        const project = asRecord(res.project)
        const projectId = typeof project.id === 'string' && project.id.length > 0 ? project.id : undefined
        if (!projectId) throw new ClientModeError('INVALID_MESSAGE', 'The Host returned an invalid CodeX project.')
        const roots = Array.isArray(project.roots) ? project.roots : []
        const firstRoot = asRecord(roots[0])
        const projectPath = typeof firstRoot.path === 'string' && firstRoot.path ? firstRoot.path : path
        const projectName = typeof project.name === 'string' && project.name.trim() ? project.name.trim() : desiredName
        this.agentCodexCatalogCache?.delete(hostId)
        return {
          hostId,
          backend: 'codex',
          workspaceId: codexProjectWorkspaceId(projectId),
          title: projectName.slice(0, 256),
          path: projectPath,
        }
      }
      if (backend === 'harness') {
        if (!remote.features.remoteGateway) {
          throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose the remote gateway.')
        }
        const gateway = new RemoteTypertGateway(remote.client)
        const res = asRecord(await gateway.invoke({
          namespace: 'workspace',
          method: 'create',
          args: { request: { path } },
          signal: active,
        }))
        const ws = asRecord(res.workspace)
        const workspaceId = typeof ws.workspaceId === 'string' && ws.workspaceId ? ws.workspaceId : undefined
        if (!workspaceId) throw new ClientModeError('INVALID_MESSAGE', 'The Host returned an invalid workspace.')
        const wsPath = typeof ws.path === 'string' && ws.path ? ws.path : path
        const wsTitle = typeof ws.title === 'string' && ws.title.trim() ? ws.title.trim() : (title?.trim() || pathBasename(wsPath) || wsPath)
        return { hostId, backend: 'harness', workspaceId, title: wsTitle.slice(0, 256), path: wsPath }
      }
      if (!remote.features.acpSessionTools || !hasAcpFeature(remote.features, backend)) {
        throw new ClientModeError('ACP_SESSION_TOOLS_UNAVAILABLE', 'The selected ACP backend is unavailable.')
      }
      const acp = new AgentAcpClient(remote.client)
      const res = await acp.createWorkspace(path, backend, title, active)
      const workspaceId = acpCwdWorkspaceId(res.path, backend)
      const wsTitle = res.title?.trim() || title?.trim() || pathBasename(res.path) || res.path
      return { hostId, backend, workspaceId, title: wsTitle.slice(0, 256), path: res.path }
    })
  }

  private async verifyHarnessWorkspace(
    gateway: RemoteTypertGateway,
    workspaceId: string,
    signal: AbortSignal,
  ): Promise<{ workspaceId: string; path: string; sessionIds: string[] }> {
    const stop = new AbortController()
    const active = AbortSignal.any([signal, stop.signal])
    const source = await gateway.open('workspace/follow', { args: {} }, active)
    const iterator = source[Symbol.asyncIterator]()
    try {
      const first = await iterator.next()
      if (first.done) throw new ClientModeError('INVALID_MESSAGE', 'The remote Host closed the Workspace stream.')
      const baseline = record(first.value)
      if (baseline.type !== 'baseline') throw new ClientModeError('INVALID_MESSAGE', 'Invalid Workspace baseline.')
      const items = record(baseline.value).items
      if (!Array.isArray(items)) throw new ClientModeError('INVALID_MESSAGE', 'Invalid Workspace baseline items.')
      const workspace = items.find(row => record(row).workspaceId === workspaceId)
      if (!workspace) throw new ClientModeError('WORKSPACE_NOT_FOUND', 'The selected Workspace is no longer available.')
      const ws = asRecord(workspace)
      const sessionIds = Array.isArray(ws.sessionIds) ? ws.sessionIds.filter((s): s is string => typeof s === 'string') : []
      return { workspaceId, path: typeof ws.path === 'string' ? ws.path : '', sessionIds }
    } finally {
      stop.abort()
      await iterator.return?.()
    }
  }

  async deleteAgentWorkspace(
    hostId: string,
    backend: string,
    workspaceId: string,
    signal: AbortSignal,
  ): Promise<{ deleted: true }> {
    return this.withToolRemote(hostId, signal, async (remote, active) => {
      if (backend === 'codex') {
        if (!remote.features.codex) {
          throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not provide CodeX workspaces.')
        }
        const prefix = 'codex-workspace:project:'
        if (!workspaceId.startsWith(prefix)) {
          throw new ClientModeError('WORKSPACE_NOT_FOUND', 'The selected CodeX project cannot be deleted.')
        }
        const projectId = workspaceId.slice(prefix.length)
        if (!projectId || projectId.startsWith('cwd-')) {
          throw new ClientModeError('WORKSPACE_NOT_FOUND', 'Derived CodeX cwd workspaces cannot be deleted.')
        }
        const codex = new CodexRemoteClient(remote.client)
        // Confirm the project actually exists in project/list (reject synthetic cwd-* fallbacks).
        const projectIds = new Set<string>()
        let cursor: string | undefined
        for (let page = 0; page < 32; page += 1) {
          const raw = asRecord(await codex.request('project/list', {
            limit: 100,
            ...(cursor ? { cursor } : {}),
          }, active))
          const data = Array.isArray(raw.data) ? raw.data : []
          for (const row of data) {
            const id = asRecord(row).id
            if (typeof id === 'string' && id) projectIds.add(id)
          }
          cursor = typeof raw.nextCursor === 'string' && raw.nextCursor ? raw.nextCursor : undefined
          if (!cursor) break
        }
        if (!projectIds.has(projectId)) {
          throw new ClientModeError('WORKSPACE_NOT_FOUND', 'The selected CodeX project is no longer available.')
        }
        await codex.request('project/delete', { projectId }, active)
        this.agentCodexCatalogCache?.delete(hostId)
        for (const [k, entry] of this.agentCodexBlankThreads) {
          if (entry.hostId === hostId && entry.workspaceId === workspaceId) this.agentCodexBlankThreads.delete(k)
        }
        return { deleted: true }
      }
      if (backend === 'harness') {
        if (!remote.features.remoteGateway) {
          throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose the remote gateway.')
        }
        const gateway = new RemoteTypertGateway(remote.client)
        await this.verifyHarnessWorkspace(gateway, workspaceId, active)
        await gateway.invoke({
          namespace: 'workspace',
          method: 'delete',
          args: { request: { workspaceId } },
          signal: active,
        })
        return { deleted: true }
      }
      if (!remote.features.acpSessionTools || !hasAcpFeature(remote.features, backend)) {
        throw new ClientModeError('ACP_SESSION_TOOLS_UNAVAILABLE', 'The selected ACP backend is unavailable.')
      }
      const acp = new AgentAcpClient(remote.client)
      const rawList = await acp.call('dsh/workspaceList', { backend }, active)
      if (!Array.isArray(rawList)) {
        throw new ClientModeError('WORKSPACE_NOT_FOUND', 'The selected Workspace is no longer available.')
      }
      const row = rawList.find(item => {
        const p = asRecord(item).path
        return typeof p === 'string' && acpCwdWorkspaceId(p, backend) === workspaceId
      })
      const workspacePath = asRecord(row).path
      if (typeof workspacePath !== 'string') {
        throw new ClientModeError('WORKSPACE_NOT_FOUND', 'The selected Workspace is no longer available.')
      }
      await acp.deleteWorkspace(workspacePath, backend, active)
      return { deleted: true }
    })
  }

  async renameAgentSession(
    target: SessionTarget,
    title: string,
    signal: AbortSignal,
  ): Promise<{ sessionId: string; title: string }> {
    const trimmed = title.trim()
    if (!trimmed || trimmed.length > 256 || /[\r\n\0]/u.test(trimmed)) {
      throw new ClientModeError('INVALID_MESSAGE', 'The session title is invalid.')
    }
    return this.withToolRemote(target.hostId, signal, async (remote, active) => {
      if (target.backend === 'harness') {
        if (!remote.features.remoteGateway) {
          throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose the remote gateway.')
        }
        const gateway = new RemoteTypertGateway(remote.client)
        await this.verifyHarnessWorkspaceSession(gateway, target.workspaceId, target.sessionId, active)
        const res = asRecord(await gateway.invoke({
          namespace: 'session',
          method: 'rename',
          args: { request: { sessionId: target.sessionId, title: trimmed } },
          signal: active,
        }))
        const confirmed = typeof res.title === 'string' && res.title.trim() ? res.title.trim() : trimmed
        return { sessionId: target.sessionId, title: confirmed.slice(0, 256) }
      }
      if (target.backend === 'codex') {
        const { codex, parsed } = await this.verifyCodexWorkspace(remote, target.hostId, target.workspaceId, target.sessionId, active)
        await codex.request('thread/name/set', { threadId: parsed!.threadId, name: trimmed }, active)
        this.agentCodexCatalogCache?.delete(target.hostId)
        return { sessionId: target.sessionId, title: trimmed }
      }
      const { acp, nativeId } = await this.verifyAcpWorkspace(remote, target, active)
      const res = await acp.renameSession(nativeId, target.backend, trimmed, active)
      return { sessionId: target.sessionId, title: res.title.slice(0, 256) }
    })
  }

  async pinAgentSession(
    target: SessionTarget,
    pinned: boolean,
    signal: AbortSignal,
  ): Promise<{ sessionId: string; pinned: boolean }> {
    if (target.backend === 'codex') {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'CodeX sessions do not support pinning.')
    }
    return this.withToolRemote(target.hostId, signal, async (remote, active) => {
      if (target.backend === 'harness') {
        if (!remote.features.remoteGateway) {
          throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose the remote gateway.')
        }
        const gateway = new RemoteTypertGateway(remote.client)
        await this.verifyHarnessWorkspaceSession(gateway, target.workspaceId, target.sessionId, active)
        await gateway.invoke({
          namespace: 'workspace',
          method: pinned ? 'pinSession' : 'unpinSession',
          args: { request: { sessionId: target.sessionId } },
          signal: active,
        })
        return { sessionId: target.sessionId, pinned }
      }
      const { acp, nativeId } = await this.verifyAcpWorkspace(remote, target, active)
      if (pinned) await acp.pinSession(nativeId, target.backend, active)
      else await acp.unpinSession(nativeId, target.backend, active)
      return { sessionId: target.sessionId, pinned }
    })
  }

  async archiveAgentSession(
    target: SessionTarget,
    archived: boolean,
    signal: AbortSignal,
  ): Promise<{ sessionId: string; archived: boolean }> {
    return this.withToolRemote(target.hostId, signal, async (remote, active) => {
      if (target.backend === 'harness') {
        if (!remote.features.remoteGateway) {
          throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose the remote gateway.')
        }
        const gateway = new RemoteTypertGateway(remote.client)
        await this.verifyHarnessWorkspaceSession(gateway, target.workspaceId, target.sessionId, active)
        await gateway.invoke({
          namespace: 'workspace',
          method: archived ? 'archiveSession' : 'unarchiveSession',
          args: { request: archived ? { sessionId: target.sessionId, stopActivity: true } : { sessionId: target.sessionId } },
          signal: active,
        })
        return { sessionId: target.sessionId, archived }
      }
      if (target.backend === 'codex') {
        if (!archived) {
          throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'CodeX sessions cannot be unarchived remotely.')
        }
        const { codex, parsed } = await this.verifyCodexWorkspace(remote, target.hostId, target.workspaceId, target.sessionId, active)
        await codex.request('thread/archive', { threadId: parsed!.threadId }, active)
        this.agentCodexBlankThreads.delete(`${target.hostId}\0${target.sessionId}`)
        this.agentCodexActiveTurns.delete(agentTargetKey(target))
        this.agentCodexCatalogCache?.delete(target.hostId)
        return { sessionId: target.sessionId, archived: true }
      }
      if (target.backend !== 'opencode' || !archived) {
        throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'Only OpenCode ACP sessions support archiving.')
      }
      if (!remote.features.acpOpencodeArchive) {
        throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'Update the Host plugin to support OpenCode native archiving.')
      }
      const { acp, nativeId } = await this.verifyAcpWorkspace(remote, target, active)
      const res = asRecord(await acp.call('dsh/sessionArchive', { sessionId: nativeId, backend: 'opencode' }, active))
      if (res.backend !== 'opencode' || res.sessionId !== nativeId || res.archived !== true) {
        throw new ClientModeError('INVALID_MESSAGE', 'OpenCode did not confirm the session archive state.')
      }
      return { sessionId: target.sessionId, archived: true }
    })
  }

  async forkAgentSession(
    target: SessionTarget,
    signal: AbortSignal,
    atSeq?: number,
  ): Promise<{ sessionId: string }> {
    if (atSeq !== undefined && target.backend !== 'harness') {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'Forking at a specific message is only supported for Harness sessions.')
    }
    if (atSeq !== undefined && (!Number.isSafeInteger(atSeq) || atSeq < 0)) {
      throw new ClientModeError('INVALID_MESSAGE', 'Invalid fork boundary.')
    }
    return this.withToolRemote(target.hostId, signal, async (remote, active) => {
      if (target.backend === 'harness') {
        if (!remote.features.remoteGateway) {
          throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose the remote gateway.')
        }
        const gateway = new RemoteTypertGateway(remote.client)
        await this.verifyHarnessWorkspaceSession(gateway, target.workspaceId, target.sessionId, active)
        const request = atSeq === undefined ? { sessionId: target.sessionId } : { sessionId: target.sessionId, atSeq }
        const res = asRecord(await gateway.invoke({
          namespace: 'session',
          method: 'fork',
          args: { request },
          signal: active,
        }))
        const sessionId = typeof res.sessionId === 'string' && res.sessionId.length > 0 ? res.sessionId : undefined
        if (!sessionId) throw new ClientModeError('INVALID_MESSAGE', 'The Host returned an invalid fork result.')
        return { sessionId }
      }
      if (target.backend === 'codex') {
        const { codex, workspace, parsed } = await this.verifyCodexWorkspace(remote, target.hostId, target.workspaceId, target.sessionId, active)
        const res = asRecord(await codex.request('thread/fork', { threadId: parsed!.threadId }, active))
        const projected = projectCodexThread(asRecord(res.thread))
        if (!projected) throw new ClientModeError('INVALID_MESSAGE', 'CodeX returned an invalid forked Thread.')
        this.setBoundedCodexMap(this.agentCodexBlankThreads, `${target.hostId}\0${projected.id}`, {
          hostId: target.hostId,
          workspaceId: target.workspaceId,
          cwd: workspace.path,
          createdAt: Date.now(),
        }, 64)
        const srcKey = agentTargetKey(target)
        const dstKey = agentTargetKey({ ...target, sessionId: projected.id })
        const model = this.agentCodexModels.get(srcKey)
        if (model) this.setBoundedCodexMap(this.agentCodexModels, dstKey, model, 256)
        const perm = codexPermissionPresetFromResponse(res) ?? this.agentCodexPermissions.get(srcKey)
        if (perm) this.setBoundedCodexMap(this.agentCodexPermissions, dstKey, perm, 256)
        this.agentCodexCatalogCache?.delete(target.hostId)
        return { sessionId: projected.id }
      }
      const { acp, nativeId } = await this.verifyAcpWorkspace(remote, target, active)
      const forked = await acp.forkSession(nativeId, target.backend, active)
      const prefix = sessionPrefix(target.backend)
      const sessionId = forked.sessionId.startsWith(prefix) ? forked.sessionId : `${prefix}${forked.sessionId}`
      return { sessionId }
    })
  }

  async listAgentArchivedSessions(
    target: { hostId: string; backend: 'harness'; workspaceId: string },
    offset: number,
    limit: number,
    signal: AbortSignal,
  ): Promise<{
    hostId: string
    backend: 'harness'
    workspaceId: string
    sessions: Array<{
      sessionId: string
      title: string
      updatedAt: number
      running: boolean
      agentPreset?: string
      pinned: boolean
      archived: true
    }>
    nextOffset: number | null
  }> {
    return this.withToolRemote(target.hostId, signal, async (remote, active) => {
      if (!remote.features.remoteGateway) {
        throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose the remote gateway.')
      }
      const gateway = new RemoteTypertGateway(remote.client)
      const stop = new AbortController()
      const followSignal = AbortSignal.any([active, stop.signal])
      const source = await gateway.open('workspace/follow', { args: {} }, followSignal)
      const iterator = source[Symbol.asyncIterator]()
      let allowed: Set<string>
      let archivedSet: Set<string>
      try {
        const first = await iterator.next()
        if (first.done) throw new ClientModeError('INVALID_MESSAGE', 'The remote Host closed the Workspace stream.')
        const baseline = record(first.value)
        if (baseline.type !== 'baseline') throw new ClientModeError('INVALID_MESSAGE', 'Invalid Workspace baseline.')
        const value = record(baseline.value)
        const items = value.items
        if (!Array.isArray(items)) throw new ClientModeError('INVALID_MESSAGE', 'Invalid Workspace baseline items.')
        const workspace = items.find(row => record(row).workspaceId === target.workspaceId)
        if (!workspace) throw new ClientModeError('WORKSPACE_NOT_FOUND', 'The selected Workspace is no longer available.')
        const sessionIds = record(workspace).sessionIds
        allowed = new Set(Array.isArray(sessionIds) ? sessionIds.filter((v): v is string => typeof v === 'string') : [])
        const rawArchived = value.archivedSessionIds
        archivedSet = new Set(Array.isArray(rawArchived) ? rawArchived.filter((v): v is string => typeof v === 'string') : [])
      } finally {
        stop.abort()
        await iterator.return?.()
      }
      if (archivedSet.size === 0 || allowed.size === 0) {
        return { ...target, sessions: [], nextOffset: null }
      }
      const response = asRecord(await gateway.invoke({
        namespace: 'session',
        method: 'list',
        args: { _request: {} },
        signal: active,
      }))
      const rawItems = Array.isArray(response.items) ? response.items : []
      const rows: Array<{
        sessionId: string
        title: string
        updatedAt: number
        running: boolean
        agentPreset?: string
        pinned: boolean
        archived: true
      }> = []
      for (const item of rawItems) {
        const obj = asRecord(item)
        const sessionId = typeof obj.sessionId === 'string' ? obj.sessionId : ''
        if (!sessionId || !allowed.has(sessionId) || !archivedSet.has(sessionId)) continue
        if (obj.parentSessionId !== undefined || obj.origin !== undefined) continue
        const title = typeof obj.title === 'string' && obj.title.trim() ? obj.title : sessionId
        const updatedAt = typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : 0
        const running = obj.running === true || obj.status === 'running'
        const agentPreset = typeof obj.agentPreset === 'string' && obj.agentPreset ? obj.agentPreset : undefined
        rows.push({
          sessionId,
          title,
          updatedAt,
          running,
          ...(agentPreset ? { agentPreset } : {}),
          pinned: false,
          archived: true,
        })
      }
      rows.sort((a, b) => b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId))
      const slice = rows.slice(offset, offset + limit)
      return {
        ...target,
        sessions: slice,
        nextOffset: offset + slice.length < rows.length ? offset + slice.length : null,
      }
    })
  }

  private async verifyAgentSessionTarget(
    remote: ConnectedRemote,
    target: SessionTarget,
    active: AbortSignal,
  ): Promise<{ gateway?: RemoteTypertGateway; acp?: AgentAcpClient; nativeId?: string; scopeId: string }> {
    if (target.backend === 'harness') {
      if (!remote.features.remoteGateway) {
        throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose the remote gateway.')
      }
      const gateway = new RemoteTypertGateway(remote.client)
      await this.verifyHarnessWorkspaceSession(gateway, target.workspaceId, target.sessionId, active)
      return { gateway, scopeId: target.sessionId }
    }
    if (target.backend === 'codex') {
      await this.verifyCodexWorkspace(remote, target.hostId, target.workspaceId, target.sessionId, active)
      return {
        gateway: remote.features.remoteGateway ? new RemoteTypertGateway(remote.client) : undefined,
        scopeId: target.sessionId,
      }
    }
    const { acp, nativeId } = await this.verifyAcpWorkspace(remote, target, active)
    const scopePrefix = target.backend === 'antigravity' ? 'acp' : target.backend
    return { acp, nativeId, scopeId: `${scopePrefix}:${nativeId}` }
  }

  async getAgentGitStatus(
    target: SessionTarget,
    opts: { scope?: WorkspaceGitScope; turnId?: string },
    signal: AbortSignal,
  ): Promise<WorkspaceGitStatusResult> {
    return this.withToolRemote(target.hostId, signal, async (remote, active) => {
      await this.verifyAgentSessionTarget(remote, target, active)
      const raw = await remote.client.rpc('workspace.git.status', {
        sessionId: target.sessionId,
        ...(opts.scope !== undefined ? { scope: opts.scope } : {}),
        ...(opts.turnId !== undefined ? { turnId: opts.turnId } : {}),
      }, active)
      return workspaceGitStatusResultSchema.parse(raw)
    })
  }

  async getAgentGitDiff(
    target: SessionTarget,
    opts: { path?: string; scope?: WorkspaceGitScope; contextLines?: number; turnId?: string },
    signal: AbortSignal,
  ): Promise<WorkspaceGitDiffResult> {
    if (opts.path !== undefined && !isSafeWorkspaceGitRelativePath(opts.path)) {
      throw new ClientModeError('INVALID_MESSAGE', 'Invalid workspace relative path.')
    }
    return this.withToolRemote(target.hostId, signal, async (remote, active) => {
      await this.verifyAgentSessionTarget(remote, target, active)
      const raw = await remote.client.rpc('workspace.git.diff', {
        sessionId: target.sessionId,
        ...(opts.path !== undefined ? { path: opts.path } : {}),
        ...(opts.scope !== undefined ? { scope: opts.scope } : {}),
        ...(opts.contextLines !== undefined ? { contextLines: opts.contextLines } : {}),
        ...(opts.turnId !== undefined ? { turnId: opts.turnId } : {}),
      }, active)
      return workspaceGitDiffResultSchema.parse(raw)
    })
  }

  async getAgentGitTurns(
    target: SessionTarget,
    signal: AbortSignal,
  ): Promise<WorkspaceGitTurnsResult> {
    return this.withToolRemote(target.hostId, signal, async (remote, active) => {
      await this.verifyAgentSessionTarget(remote, target, active)
      const raw = await remote.client.rpc('workspace.git.turns', {
        sessionId: target.sessionId,
      }, active)
      return workspaceGitTurnsResultSchema.parse(raw)
    })
  }

  private async callAgentWorkspaceFiles(
    remote: ConnectedRemote,
    target: SessionTarget,
    endpoint: 'workspaceFiles/list' | 'workspaceFiles/read' | 'workspaceFiles/stat' | 'workspaceFiles/readBytes',
    args: Record<string, unknown>,
    active: AbortSignal,
  ): Promise<unknown> {
    const verified = await this.verifyAgentSessionTarget(remote, target, active)
    if (target.backend === 'harness' || target.backend === 'codex') {
      if (!verified.gateway) {
        throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose the remote gateway.')
      }
      const res = await verified.gateway.dispatch(endpoint, {
        args: { workspaceFileScopeId: verified.scopeId, ...args },
      }, active)
      if (!res.ok) {
        throw new ClientModeError(res.error?.code || 'REMOTE_ERROR', res.error?.message || 'Workspace file request failed.')
      }
      return res.value
    }
    return verified.acp!.workspaceToolCall(verified.nativeId!, target.backend, endpoint, {
      workspaceFileScopeId: verified.scopeId,
      ...args,
    }, active)
  }

  async listAgentWorkspaceFiles(
    target: SessionTarget,
    path: string,
    signal: AbortSignal,
  ): Promise<{ path: string; entries: Array<{ name: string; type: 'file' | 'directory' | 'other'; size?: number }>; truncated: boolean }> {
    const normalizedPath = path === '.' ? '' : path
    if (normalizedPath !== '' && !isSafeWorkspaceGitRelativePath(normalizedPath)) {
      throw new ClientModeError('INVALID_MESSAGE', 'Invalid workspace directory path.')
    }
    return this.withToolRemote(target.hostId, signal, async (remote, active) => {
      const value = asRecord(await this.callAgentWorkspaceFiles(
        remote,
        target,
        'workspaceFiles/list',
        { path: normalizedPath === '' ? '.' : normalizedPath },
        active,
      ))
      const rawEntries = Array.isArray(value.entries) ? value.entries : []
      const entries: Array<{ name: string; type: 'file' | 'directory' | 'other'; size?: number }> = []
      for (const row of rawEntries) {
        if (entries.length >= 500) break
        const obj = asRecord(row)
        const name = typeof obj.name === 'string' ? obj.name : ''
        if (!name || name === '.' || name === '..' || /[/\\\r\n\0]/u.test(name)) continue
        const type: 'file' | 'directory' | 'other' = obj.type === 'directory' ? 'directory' : obj.type === 'file' ? 'file' : 'other'
        const size = typeof obj.size === 'number' && Number.isFinite(obj.size) && obj.size >= 0 ? obj.size : undefined
        entries.push({ name, type, ...(size !== undefined ? { size } : {}) })
      }
      entries.sort((a, b) => {
        const rank = (t: 'file' | 'directory' | 'other') => t === 'directory' ? 0 : t === 'file' ? 1 : 2
        const diff = rank(a.type) - rank(b.type)
        return diff !== 0 ? diff : a.name.localeCompare(b.name)
      })
      return {
        path: normalizedPath,
        entries,
        truncated: value.truncated === true || rawEntries.length > 500,
      }
    })
  }

  async readAgentWorkspaceFile(
    target: SessionTarget,
    path: string,
    offset: number,
    limit: number,
    signal: AbortSignal,
  ): Promise<{ path: string; text: string; offset: number; lines: number; eof: boolean; version: string }> {
    if (!isSafeWorkspaceGitRelativePath(path)) {
      throw new ClientModeError('INVALID_MESSAGE', 'Invalid workspace relative path.')
    }
    const safeOffset = Math.max(1, Math.min(1_000_000, Math.floor(offset)))
    const safeLimit = Math.max(1, Math.min(400, Math.floor(limit)))
    return this.withToolRemote(target.hostId, signal, async (remote, active) => {
      const value = asRecord(await this.callAgentWorkspaceFiles(
        remote,
        target,
        'workspaceFiles/read',
        { path, range: { offset: safeOffset, limit: safeLimit } },
        active,
      ))
      const text = typeof value.text === 'string' ? value.text : ''
      const version = typeof value.version === 'string' ? value.version : ''
      const retOffset = typeof value.offset === 'number' && Number.isFinite(value.offset) ? value.offset : safeOffset
      const lines = typeof value.lines === 'number' && Number.isFinite(value.lines) ? value.lines : (text ? text.split('\n').length : 0)
      // Never expose Host absolutePath to the renderer.
      return { path, text, offset: retOffset, lines, eof: value.eof === true, version }
    })
  }

  async downloadAgentWorkspaceFile(
    target: SessionTarget,
    path: string,
    signal: AbortSignal,
  ): Promise<{ name: string; bytes: number; data: string }> {
    if (!isSafeWorkspaceGitRelativePath(path)) {
      throw new ClientModeError('INVALID_MESSAGE', 'Invalid workspace relative path.')
    }
    const rawBase = path.split('/').at(-1) ?? ''
    const safeName = rawBase.replace(/[^\p{L}\p{N}._-]/gu, '_').slice(0, 120)
    const name = !safeName || safeName === '.' || safeName === '..' ? 'download' : safeName
    const MAX_DOWNLOAD_BYTES = 16 * 1024 * 1024
    const CHUNK_BYTES = 256 * 1024
    return this.withToolRemote(target.hostId, signal, async (remote, active) => {
      const mode = remote.client.getStats().mode
      const maxBytes = Math.min(MAX_DOWNLOAD_BYTES, workspaceUploadMaxBytes(mode, remote.features.memberRelayUpload === true, remote.features.maxUploadBytes))
      const before = asRecord(await this.callAgentWorkspaceFiles(remote, target, 'workspaceFiles/stat', { path }, active))
      const beforeAbsPath = typeof before.absolutePath === 'string' ? before.absolutePath : ''
      const beforeVersion = typeof before.version === 'string' && before.version.length > 0 ? before.version : ''
      const beforeBytes = typeof before.bytes === 'number' && Number.isInteger(before.bytes) && before.bytes >= 0 ? before.bytes : -1
      if (!beforeVersion || beforeBytes < 0) {
        throw new ClientModeError('INVALID_MESSAGE', 'Invalid workspace file metadata.')
      }
      if (beforeBytes > maxBytes) {
        throw new ClientModeError('WORKSPACE_TOO_LARGE', 'The requested file exceeds the download limit.')
      }
      if (beforeBytes === 0) {
        return { name, bytes: 0, data: '' }
      }
      const chunks: Uint8Array[] = []
      let offset = 0
      for (;;) {
        active.throwIfAborted()
        const length = Math.min(CHUNK_BYTES, beforeBytes - offset)
        const chunk = asRecord(await this.callAgentWorkspaceFiles(
          remote,
          target,
          'workspaceFiles/readBytes',
          { path, range: { offset, length } },
          active,
        ))
        const chunkVersion = typeof chunk.version === 'string' ? chunk.version : ''
        const chunkBytesTotal = typeof chunk.bytes === 'number' ? chunk.bytes : -1
        const chunkOffset = typeof chunk.offset === 'number' ? chunk.offset : -1
        const chunkEof = chunk.eof === true
        let bytesData: Uint8Array | undefined
        if (chunk.data instanceof Uint8Array) {
          bytesData = chunk.data
        } else if (typeof chunk.data === 'string') {
          if (chunk.data.length === 0) {
            bytesData = new Uint8Array(0)
          } else if (chunk.data.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/u.test(chunk.data)) {
            bytesData = new Uint8Array(Buffer.from(chunk.data, 'base64'))
          }
        }
        if (
          !bytesData
          || chunkVersion !== beforeVersion
          || chunkBytesTotal !== beforeBytes
          || chunkOffset !== offset
          || bytesData.byteLength > length
          || offset + bytesData.byteLength > beforeBytes
          || (chunkEof ? offset + bytesData.byteLength !== beforeBytes : (bytesData.byteLength === 0 || offset + bytesData.byteLength === beforeBytes))
        ) {
          throw new ClientModeError('WORKSPACE_CHANGED', 'The workspace file changed or returned an invalid chunk.')
        }
        chunks.push(bytesData)
        offset += bytesData.byteLength
        if (chunkEof) break
      }
      const after = asRecord(await this.callAgentWorkspaceFiles(remote, target, 'workspaceFiles/stat', { path }, active))
      if (after.version !== beforeVersion || after.bytes !== beforeBytes || (beforeAbsPath && after.absolutePath !== beforeAbsPath)) {
        throw new ClientModeError('WORKSPACE_CHANGED', 'The workspace file changed during download.')
      }
      const combined = Buffer.concat(chunks)
      if (combined.byteLength !== beforeBytes) {
        throw new ClientModeError('WORKSPACE_CHANGED', 'Downloaded file size mismatch.')
      }
      // Never write to disk or expose Host absolutePath.
      return { name, bytes: beforeBytes, data: combined.toString('base64') }
    })
  }

  async searchAgentSessions(
    target: Omit<SessionTarget, 'sessionId'>,
    query: string,
    signal: AbortSignal,
  ): Promise<{ items: Array<{ sessionId: string; title?: string; snippet: string }>; hasMore: boolean }> {
    const trimmed = query.trim()
    if (!trimmed || trimmed.length > 500 || /[\r\n\0]/u.test(trimmed)) {
      throw new ClientModeError('INVALID_MESSAGE', 'Invalid session search query.')
    }
    const needle = trimmed.toLocaleLowerCase()
    return this.withToolRemote(target.hostId, signal, async (remote, active) => {
      if (target.backend === 'harness') {
        if (!remote.features.remoteGateway) {
          throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose the remote gateway.')
        }
        const gateway = new RemoteTypertGateway(remote.client)
        const ws = await this.verifyHarnessWorkspace(gateway, target.workspaceId, active)
        const allowed = new Set(ws.sessionIds)
        const res = asRecord(await gateway.invoke({
          namespace: 'session',
          method: 'search',
          args: { request: { query: trimmed } },
          signal: active,
        }))
        const rawItems = Array.isArray(res.items) ? res.items : []
        const matches = rawItems.flatMap(entry => {
          const item = asRecord(entry)
          const sess = asRecord(item.session)
          const id = item.sessionId ?? item.id ?? sess.sessionId ?? sess.id
          if (typeof id !== 'string' || !allowed.has(id)) return []
          const snippet = typeof item.snippet === 'string' ? item.snippet.slice(0, 240) : ''
          const title = typeof item.title === 'string' && item.title.trim()
            ? item.title.trim().slice(0, 256)
            : typeof sess.title === 'string' && sess.title.trim() ? sess.title.trim().slice(0, 256) : undefined
          return [{ sessionId: id, ...(title ? { title } : {}), snippet }]
        })
        return {
          items: matches.slice(0, 20),
          hasMore: res.hasMore === true || matches.length > 20,
        }
      }
      if (target.backend === 'codex') {
        const { catalog, workspace } = await this.verifyCodexWorkspace(remote, target.hostId, target.workspaceId, undefined, active)
        const allowed = new Set(workspace.sessionIds)
        const matches = catalog.sessions.flatMap(session => {
          if (!allowed.has(session.id)) return []
          const candidates = [session.title, session.preview, session.cwd, session.nativeId]
            .filter((v): v is string => typeof v === 'string' && v.length > 0)
          const snippet = candidates.find(v => v.toLocaleLowerCase().includes(needle))
          if (snippet === undefined) return []
          return [{
            sessionId: session.id,
            ...(session.title ? { title: session.title.slice(0, 256) } : {}),
            snippet: snippet.slice(0, 240),
          }]
        })
        return { items: matches.slice(0, 20), hasMore: matches.length > 20 }
      }
      if (!remote.features.acpSessionTools || !hasAcpFeature(remote.features, target.backend)) {
        throw new ClientModeError('ACP_SESSION_TOOLS_UNAVAILABLE', 'The selected ACP backend is unavailable.')
      }
      const acp = new AgentAcpClient(remote.client)
      const rawWs = await acp.call('dsh/workspaceList', { backend: target.backend }, active)
      if (!Array.isArray(rawWs)) throw new ClientModeError('WORKSPACE_NOT_FOUND', 'The selected Workspace is no longer available.')
      const wsRow = rawWs.find(item => {
        const p = asRecord(item).path
        return typeof p === 'string' && acpCwdWorkspaceId(p, target.backend) === target.workspaceId
      })
      const workspacePath = asRecord(wsRow).path
      if (typeof workspacePath !== 'string') {
        throw new ClientModeError('WORKSPACE_NOT_FOUND', 'The selected Workspace is no longer available.')
      }
      const rawList = await acp.call('dsh/sessionList', {
        backend: target.backend,
        path: workspacePath,
        limit: 100,
        offset: 0,
        prewarm: false,
      }, active)
      const listObj = asRecord(rawList)
      const rows = Array.isArray(listObj.items)
        ? listObj.items
        : Array.isArray(rawList)
          ? rawList
          : Array.isArray(listObj.sessions) ? listObj.sessions : []
      const prefix = sessionPrefix(target.backend)
      const matches = rows.flatMap(entry => {
        const row = asRecord(entry)
        const rawId = typeof row.conversationId === 'string' && row.conversationId
          ? row.conversationId
          : typeof row.sessionId === 'string' && row.sessionId
            ? row.sessionId
            : typeof row.id === 'string' ? row.id : undefined
        if (!rawId) return []
        const fullId = rawId.startsWith(prefix) ? rawId : `${prefix}${rawId}`
        const title = typeof row.title === 'string' && row.title.trim() ? row.title.trim() : undefined
        const snippet = [title, rawId, fullId].find(v => typeof v === 'string' && v.toLocaleLowerCase().includes(needle))
        if (snippet === undefined) return []
        return [{
          sessionId: fullId,
          ...(title ? { title: title.slice(0, 256) } : {}),
          snippet: snippet.slice(0, 240),
        }]
      })
      return { items: matches.slice(0, 20), hasMore: listObj.hasMore === true || matches.length > 20 }
    })
  }

  async readAgentAttachment(
    target: SessionTarget,
    attachmentId: string,
    attachmentRef: { attachmentId: string; mediaType?: string; bytes?: number; width?: number; height?: number } | undefined,
    signal: AbortSignal,
  ): Promise<{ mediaType: string; data: string }> {
    const allowedMimes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
    const maxBytes = 10 * 1024 * 1024
    const maxBase64 = Math.ceil((maxBytes * 4) / 3) + 16
    const validateImage = (mediaType: unknown, data: unknown): { mediaType: string; data: string } => {
      if (typeof mediaType !== 'string' || !allowedMimes.has(mediaType)) {
        throw new ClientModeError('INVALID_MESSAGE', 'Unsupported image media type.')
      }
      if (typeof data !== 'string' || data.length === 0 || data.length % 4 !== 0 || data.length > maxBase64 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(data)) {
        throw new ClientModeError('INVALID_MESSAGE', 'Invalid or oversized image attachment.')
      }
      const bytes = Buffer.from(data, 'base64').byteLength
      if (bytes === 0 || bytes > maxBytes) {
        throw new ClientModeError('INVALID_MESSAGE', 'Image attachment exceeds the 10 MiB preview limit.')
      }
      return { mediaType, data }
    }
    return this.withToolRemote(target.hostId, signal, async (remote, active) => {
      if (target.backend === 'harness') {
        if (!remote.features.remoteGateway) {
          throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose the remote gateway.')
        }
        const gateway = new RemoteTypertGateway(remote.client)
        await this.verifyHarnessWorkspaceSession(gateway, target.workspaceId, target.sessionId, active)
        const res = asRecord(await gateway.invoke({
          namespace: 'session',
          method: 'attachment',
          args: {
            request: {
              sessionId: target.sessionId,
              attachmentId,
              ...(attachmentRef ? { attachment: attachmentRef } : {}),
            },
          },
          signal: active,
        }))
        const mediaType = asRecord(res.attachment).mediaType ?? res.mediaType ?? attachmentRef?.mediaType
        return validateImage(mediaType, res.data)
      }
      if (target.backend === 'codex') {
        if (!attachmentId.startsWith(CODEX_IMAGE_ATTACHMENT_PREFIX)) {
          throw new ClientModeError('INVALID_MESSAGE', 'Invalid CodeX image attachment identifier.')
        }
        const { codex, parsed } = await this.verifyCodexWorkspace(remote, target.hostId, target.workspaceId, target.sessionId, active)
        const readRes = asRecord(await this.runCodexTransfer(target.hostId, active, () => codex.request('thread/read', { threadId: parsed!.threadId, includeTurns: true }, active)))
        const thread = asRecord(readRes.thread)
        if (thread.id !== parsed!.threadId) {
          throw new ClientModeError('INVALID_MESSAGE', 'CodeX returned an invalid Thread history.')
        }
        let matched: { mediaType: unknown; data: unknown } | undefined
        const checkBlocks = (value: unknown) => {
          if (matched) return
          for (const block of collectImageBlocks(value)) {
            const att = asRecord(block.attachment)
            if (att.attachmentId === attachmentId && typeof block.data === 'string') {
              matched = { mediaType: att.mediaType ?? block.mediaType, data: block.data }
              return
            }
          }
        }
        const projected = projectCodexNativeHistory(thread, target.sessionId, 'legacy', checkBlocks)
        if (!matched) {
          for (const entry of projected.entries) {
            checkBlocks(entry.event.data)
            if (matched) break
          }
        }
        if (!matched) throw new ClientModeError('INVALID_MESSAGE', 'Image attachment not found.')
        return validateImage(matched.mediaType, matched.data)
      }
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'Image attachment preview is not available for ACP sessions.')
    })
  }

  private computeAgentUploadLimits(remote: ConnectedRemote, backend: string): UploadLimits {
    const mode = remote.client.getStats?.()?.mode
    const member = remote.features.memberRelayUpload === true
    const transportLimit = workspaceUploadMaxBytes(mode, member, remote.features.maxUploadBytes)
    const fileMaxBytes = Math.min(20 * 1024 * 1024, transportLimit)
    const fileSupported = fileMaxBytes > 0
    if (backend !== 'harness' && backend !== 'codex') {
      const maxImg = Number(acpImageLimits(backend).maxImageBytes ?? 0)
      if (!Number.isFinite(maxImg) || maxImg <= 0) {
        return {
          maxFileBytes: 0,
          maxMessageBytes: 0,
          maxFiles: fileSupported ? 4 : 0,
          fileMaxBytes,
          fileSupported,
          ...(mode ? { transportMode: mode } : {}),
          memberRelayUpload: member,
          supported: false,
        }
      }
      return {
        maxFileBytes: Math.min(maxImg, transportLimit),
        maxMessageBytes: Math.min(32 * 1024 * 1024, transportLimit),
        maxFiles: 4,
        fileMaxBytes,
        fileSupported,
        ...(mode ? { transportMode: mode } : {}),
        memberRelayUpload: member,
        supported: true,
      }
    }
    return {
      maxFileBytes: Math.min(20 * 1024 * 1024, transportLimit),
      maxMessageBytes: Math.min(100 * 1024 * 1024, transportLimit),
      maxFiles: 4,
      fileMaxBytes,
      fileSupported,
      ...(mode ? { transportMode: mode } : {}),
      memberRelayUpload: member,
      supported: true,
    }
  }

  async listAgentCommands(
    target: SessionTarget,
    signal: AbortSignal,
  ): Promise<{ commands: SlashCommand[]; supportsAsyncCompaction: boolean }> {
    const normalize = (raw: unknown): SlashCommand[] => {
      const list = Array.isArray(raw)
        ? raw
        : Array.isArray(asRecord(raw).commands)
          ? asRecord(raw).commands as unknown[]
          : Array.isArray(asRecord(raw).items)
            ? asRecord(raw).items as unknown[]
            : []
      const seen = new Set<string>()
      const out: SlashCommand[] = []
      for (const item of list) {
        if (out.length >= 64) break
        const obj = asRecord(item)
        const rawName = typeof obj.name === 'string' ? obj.name.trim().replace(/^\/+/, '') : ''
        if (!/^[a-zA-Z0-9_-]{1,64}$/u.test(rawName)) continue
        const key = rawName.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        const description = typeof obj.description === 'string' && obj.description.trim()
          ? obj.description.trim().slice(0, 200)
          : undefined
        const hintRaw = asRecord(obj.input).hint ?? obj.hint
        const hint = typeof hintRaw === 'string' && hintRaw.trim() ? hintRaw.trim().slice(0, 80) : undefined
        out.push({
          name: rawName,
          ...(description ? { description } : {}),
          ...(hint ? { hint } : {}),
        })
      }
      return out
    }
    return this.withToolRemote(target.hostId, signal, async (remote, active) => {
      if (target.backend === 'codex') {
        await this.verifyCodexWorkspace(remote, target.hostId, target.workspaceId, target.sessionId, active)
        return {
          commands: [{ name: 'permission', description: 'Switch sandbox and approval policy', hint: '<preset>' }],
          supportsAsyncCompaction: false,
        }
      }
      if (target.backend !== 'harness') {
        const { acp, nativeId } = await this.verifyAcpWorkspace(remote, target, active)
        const raw = await acp.sessionCommands(nativeId, target.backend, active).catch(() => [])
        return { commands: normalize(raw), supportsAsyncCompaction: false }
      }
      if (!remote.features.remoteGateway) {
        throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose the remote gateway.')
      }
      const gateway = new RemoteTypertGateway(remote.client)
      await this.verifyHarnessWorkspaceSession(gateway, target.workspaceId, target.sessionId, active)
      const raw = await gateway.invoke({
        namespace: 'commands',
        method: 'list',
        args: { request: { agentId: target.sessionId } },
        signal: active,
      }).catch(() => [])
      const commands = normalize(raw)
      if (!commands.some(cmd => cmd.name.toLowerCase() === 'compact')) {
        commands.unshift({ name: 'compact', description: 'Compact conversation context' })
      }
      return {
        commands,
        supportsAsyncCompaction: remote.features.remoteCompaction === true,
      }
    })
  }

  async compactAgentSession(
    target: SessionTarget,
    scopedOpId: string,
    signal: AbortSignal,
  ): Promise<AgentCompactionResult> {
    if (target.backend !== 'harness') {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'Context compaction is only available for Harness sessions.')
    }
    const fingerprint = hashAgentScope('sha256').update(JSON.stringify([
      'compact',
      target.hostId,
      target.workspaceId,
      target.sessionId,
    ])).digest('hex')
    const existing = this.agentCompactionOps.get(scopedOpId)
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new ClientModeError('INVALID_MESSAGE', 'OPERATION_ID_CONFLICT')
      }
      return existing.pending ?? existing.result ?? { status: 'unconfirmed' }
    }
    if (this.agentCompactionOps.size >= 512) {
      return { status: 'rejected', reason: 'OPERATION_RECEIPT_LIMIT' }
    }
    const entry: { fingerprint: string; pending?: Promise<AgentCompactionResult>; result?: AgentCompactionResult } = { fingerprint }
    const pending = (async (): Promise<AgentCompactionResult> => {
      let dispatched = false
      try {
        return await this.withToolRemote(target.hostId, signal, async (remote, active) => {
          if (!remote.features.remoteGateway) {
            throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose the remote gateway.')
          }
          const gateway = new RemoteTypertGateway(remote.client)
          await this.verifyHarnessWorkspaceSession(gateway, target.workspaceId, target.sessionId, active)
          active.throwIfAborted()
          if (remote.features.remoteCompaction === true) {
            dispatched = true
            const res = asRecord(await remote.client.rpc('harness.remote.compaction.submit', {
              sessionId: target.sessionId,
              requestId: scopedOpId,
            }, active))
            const remoteOperationId = typeof res.operationId === 'string' && res.operationId.length > 0 ? res.operationId : undefined
            if (!remoteOperationId) return { status: 'unconfirmed' }
            return { status: mapCompactionState(res.state), remoteOperationId }
          }
          dispatched = true
          const res = await gateway.dispatch('commands/execute', {
            args: {
              agentId: target.sessionId,
              line: '/compact',
              ...(remote.features.sessionFormat === 3 ? { submittedAttachments: [] } : { images: [] }),
            },
          }, active)
          if (!res.ok) {
            return { status: 'failed', ...(res.error?.message ? { message: res.error.message.slice(0, 400) } : {}) }
          }
          const inner = asRecord(asRecord(res.value).result)
          const msg = typeof inner.text === 'string' && inner.text.trim() ? inner.text.trim().slice(0, 400) : undefined
          if (inner.kind === 'success') return { status: 'succeeded', ...(msg ? { message: msg } : {}) }
          if (inner.kind === 'error') return { status: 'failed', ...(msg ? { message: msg } : {}) }
          return { status: 'unconfirmed' }
        })
      } catch (error) {
        if (!dispatched) {
          this.agentCompactionOps.delete(scopedOpId)
          return { status: 'rejected', reason: remoteRpcErrorCode(error) }
        }
        return { status: 'unconfirmed' }
      }
    })().then(result => {
      entry.pending = undefined
      entry.result = result
      return result
    })
    entry.pending = pending
    this.agentCompactionOps.set(scopedOpId, entry)
    return pending
  }

  async getAgentCompactionStatus(
    target: SessionTarget,
    remoteOperationId: string,
    signal: AbortSignal,
  ): Promise<AgentCompactionResult> {
    if (target.backend !== 'harness') {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'Context compaction status is only available for Harness sessions.')
    }
    return this.withToolRemote(target.hostId, signal, async (remote, active) => {
      if (!remote.features.remoteGateway) {
        throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose the remote gateway.')
      }
      const gateway = new RemoteTypertGateway(remote.client)
      await this.verifyHarnessWorkspaceSession(gateway, target.workspaceId, target.sessionId, active)
      const res = asRecord(await remote.client.rpc('harness.remote.compaction.status', {
        sessionId: target.sessionId,
        operationId: remoteOperationId,
      }, active))
      const msg = typeof res.message === 'string' && res.message.trim() ? res.message.trim().slice(0, 400) : undefined
      return {
        status: mapCompactionState(res.state),
        remoteOperationId,
        ...(msg ? { message: msg } : {}),
      }
    })
  }

  async listAgentFileReferences(
    target: SessionTarget,
    query: string,
    signal: AbortSignal,
  ): Promise<{ items: FileReferenceItem[] }> {
    if (target.backend !== 'harness') {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'File references are only available for Harness sessions.')
    }
    return this.withToolRemote(target.hostId, signal, async (remote, active) => {
      if (!remote.features.remoteGateway) {
        throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose the remote gateway.')
      }
      const gateway = new RemoteTypertGateway(remote.client)
      await this.verifyHarnessWorkspaceSession(gateway, target.workspaceId, target.sessionId, active)
      const res = await gateway.dispatch('fileReferences/list', {
        args: { agentId: target.sessionId, query },
      }, active)
      if (!res.ok) {
        throw new ClientModeError(res.error?.code || 'REMOTE_ERROR', res.error?.message || 'Failed to list file references.')
      }
      const rawList = Array.isArray(res.value)
        ? res.value
        : Array.isArray(asRecord(res.value).items)
          ? asRecord(res.value).items as unknown[]
          : []
      const seen = new Set<string>()
      const items: FileReferenceItem[] = []
      for (const row of rawList) {
        if (items.length >= 30) break
        const obj = asRecord(row)
        const p = typeof obj.path === 'string' ? obj.path : ''
        if (!p || p.length > 1024 || /[\r\n\0]/u.test(p) || seen.has(p)) continue
        seen.add(p)
        items.push({ path: p, kind: obj.kind === 'directory' ? 'directory' : 'file' })
      }
      return { items }
    })
  }

  async uploadAgentAttachment(
    target: SessionTarget,
    attachment: { mediaType: string; name?: string; data: string },
    scopedOpId: string,
    signal: AbortSignal,
  ): Promise<AgentUploadResult> {
    const allowedMimes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
    if (!allowedMimes.has(attachment.mediaType)) {
      return { status: 'rejected', reason: 'UNSUPPORTED_MIME' }
    }
    if (
      typeof attachment.data !== 'string'
      || attachment.data.length === 0
      || attachment.data.length % 4 !== 0
      || !/^[A-Za-z0-9+/]+={0,2}$/u.test(attachment.data)
    ) {
      return { status: 'rejected', reason: 'INVALID_IMAGE' }
    }
    const bytes = Buffer.from(attachment.data, 'base64').byteLength
    if (bytes <= 0) return { status: 'rejected', reason: 'INVALID_IMAGE' }
    const tail = attachment.data.slice(-4)
    if (Buffer.from(tail, 'base64').toString('base64') !== tail || !imageDimensions(attachment.mediaType, attachment.data, 20 * 1024 * 1024)) {
      return { status: 'rejected', reason: 'INVALID_IMAGE' }
    }
    const dataHash = hashAgentScope('sha256').update(attachment.data).digest('hex')
    const fingerprint = hashAgentScope('sha256').update(JSON.stringify([
      'upload',
      target.hostId,
      target.backend,
      target.workspaceId,
      target.sessionId,
      attachment.mediaType,
      attachment.name ?? '',
      dataHash,
    ])).digest('hex')
    const existing = this.agentUploadOps.get(scopedOpId)
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new ClientModeError('INVALID_MESSAGE', 'OPERATION_ID_CONFLICT')
      }
      return existing.pending ?? existing.result ?? { status: 'unknown' }
    }
    if (this.agentUploadOps.size >= 512) {
      return { status: 'rejected', reason: 'OPERATION_RECEIPT_LIMIT' }
    }
    const entry: { fingerprint: string; pending?: Promise<AgentUploadResult>; result?: AgentUploadResult } = { fingerprint }
    const pending = (async (): Promise<AgentUploadResult> => {
      let dispatched = false
      try {
        return await this.withToolRemote(target.hostId, signal, async (remote, active) => {
          const limits = this.computeAgentUploadLimits(remote, target.backend)
          if (!limits.supported) {
            this.agentUploadOps.delete(scopedOpId)
            return { status: 'rejected', reason: 'UNSUPPORTED_BACKEND' }
          }
          if (bytes > limits.maxFileBytes) {
            this.agentUploadOps.delete(scopedOpId)
            return { status: 'rejected', reason: 'UPLOAD_TOO_LARGE' }
          }
          if (target.backend === 'harness') {
            if (!remote.features.remoteGateway) {
              throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose the remote gateway.')
            }
            const gateway = new RemoteTypertGateway(remote.client)
            await this.verifyHarnessWorkspaceSession(gateway, target.workspaceId, target.sessionId, active)
            active.throwIfAborted()
            dispatched = true
            const res = await gateway.dispatch('fileUploads/upload', {
              args: {
                agentId: target.sessionId,
                request: {
                  data: attachment.data,
                  ...(attachment.name ? { name: attachment.name } : {}),
                },
              },
            }, active)
            if (!res.ok) {
              return { status: 'rejected', reason: res.error?.code || 'UPLOAD_REJECTED' }
            }
            const receiptId = asRecord(res.value).receiptId
            if (typeof receiptId === 'string' && receiptId.length > 0) {
              return { status: 'accepted', receiptId, bytes }
            }
            return { status: 'unknown' }
          }
          if (target.backend === 'codex') {
            await this.verifyCodexWorkspace(remote, target.hostId, target.workspaceId, target.sessionId, active)
          } else {
            await this.verifyAcpWorkspace(remote, target, active)
            try {
              parseAcpImage({ type: 'image', mimeType: attachment.mediaType, data: attachment.data })
            } catch {
              this.agentUploadOps.delete(scopedOpId)
              return { status: 'rejected', reason: 'INVALID_IMAGE' }
            }
          }
          this.pruneAgentStagedUploads()
          let totalStagedBytes = 0
          for (const s of this.agentStagedUploads.values()) totalStagedBytes += s.bytes
          if (this.agentStagedUploads.size >= 64 || totalStagedBytes + bytes > 100 * 1024 * 1024) {
            this.agentUploadOps.delete(scopedOpId)
            return { status: 'rejected', reason: 'STAGED_UPLOAD_LIMIT' }
          }
          const receiptId = `staged:${uuidV7()}`
          this.agentStagedUploads.set(receiptId, {
            targetKey: agentTargetKey(target),
            mediaType: attachment.mediaType,
            data: attachment.data,
            ...(attachment.name ? { name: attachment.name } : {}),
            bytes,
            createdAt: Date.now(),
          })
          return { status: 'accepted', receiptId, bytes }
        })
      } catch (error) {
        if (!dispatched) {
          this.agentUploadOps.delete(scopedOpId)
          return { status: 'rejected', reason: remoteRpcErrorCode(error) }
        }
        return { status: 'unknown' }
      }
    })().then(result => {
      entry.pending = undefined
      entry.result = result
      return result
    })
    entry.pending = pending
    this.agentUploadOps.set(scopedOpId, entry)
    return pending
  }

  discardAgentStagedUpload(target: SessionTarget, receiptId: string): boolean {
    const entry = this.agentStagedUploads.get(receiptId)
    if (!entry || entry.targetKey !== agentTargetKey(target)) return false
    return this.agentStagedUploads.delete(receiptId)
  }

  async uploadAgentWorkspaceFile(
    target: SessionTarget,
    file: { name: string; data: string },
    scopedOpId: string,
    signal: AbortSignal,
  ): Promise<AgentFileUploadResult> {
    if (
      !file.name
      || Buffer.byteLength(file.name, 'utf8') > 220
      || file.name === '.'
      || file.name === '..'
      || file.name.toLowerCase() === '.git'
      || file.name.startsWith('.dsh-upload-')
      || /[/\\\u0000-\x1f\x7f<>:"|?*]/u.test(file.name)
      || /[. ]$/u.test(file.name)
      || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(file.name)
    ) {
      return { status: 'rejected', reason: 'INVALID_FILE_NAME' }
    }
    if (
      typeof file.data !== 'string'
      || file.data.length === 0
      || file.data.length % 4 !== 0
      || !/^[A-Za-z0-9+/]+={0,2}$/u.test(file.data)
    ) {
      return { status: 'rejected', reason: 'INVALID_FILE' }
    }
    const tail = file.data.slice(-4)
    if (Buffer.from(tail, 'base64').toString('base64') !== tail) {
      return { status: 'rejected', reason: 'INVALID_FILE' }
    }
    const buffer = Buffer.from(file.data, 'base64')
    if (buffer.byteLength <= 0 || buffer.byteLength > 20 * 1024 * 1024) {
      return { status: 'rejected', reason: buffer.byteLength <= 0 ? 'INVALID_FILE' : 'UPLOAD_TOO_LARGE' }
    }
    const dataHash = hashAgentScope('sha256').update(buffer).digest('hex')
    const fingerprint = hashAgentScope('sha256').update(JSON.stringify([
      'uploadFile',
      target.hostId,
      target.backend,
      target.workspaceId,
      target.sessionId,
      file.name,
      dataHash,
    ])).digest('hex')
    const existing = this.agentFileUploadOps.get(scopedOpId)
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new ClientModeError('INVALID_MESSAGE', 'OPERATION_ID_CONFLICT')
      }
      return existing.pending ?? existing.result ?? { status: 'unknown' }
    }
    if (this.agentFileUploadOps.size >= 512) {
      return { status: 'rejected', reason: 'OPERATION_RECEIPT_LIMIT' }
    }
    const entry: { fingerprint: string; pending?: Promise<AgentFileUploadResult>; result?: AgentFileUploadResult } = { fingerprint }
    const pending = (async (): Promise<AgentFileUploadResult> => {
      let dispatched = false
      try {
        return await this.withToolRemote(target.hostId, signal, async (remote, active) => {
          const mode = remote.client.getStats?.()?.mode
          const transportLimit = workspaceUploadMaxBytes(mode, remote.features.memberRelayUpload === true, remote.features.maxUploadBytes)
          if (buffer.byteLength > transportLimit) {
            this.agentFileUploadOps.delete(scopedOpId)
            return { status: 'rejected', reason: 'UPLOAD_TOO_LARGE' }
          }
          if (target.backend === 'harness') {
            if (!remote.features.remoteGateway) {
              throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose the remote gateway.')
            }
            const gateway = new RemoteTypertGateway(remote.client)
            await this.verifyHarnessWorkspaceSession(gateway, target.workspaceId, target.sessionId, active)
          } else if (target.backend === 'codex') {
            await this.verifyCodexWorkspace(remote, target.hostId, target.workspaceId, target.sessionId, active)
          } else {
            await this.verifyAcpWorkspace(remote, target, active)
          }
          active.throwIfAborted()
          dispatched = true
          const outcome = await uploadRemoteBufferOutcome(
            remote.client,
            target.sessionId,
            file.name,
            buffer,
            active,
            () => { active.throwIfAborted() },
            remote.features,
          )
          if (outcome.status === 'accepted') {
            return { status: 'accepted', name: outcome.name, path: outcome.path, bytes: outcome.bytes }
          }
          if (outcome.status === 'unknown') {
            return { status: 'unknown' }
          }
          this.agentFileUploadOps.delete(scopedOpId)
          return { status: 'rejected', reason: 'UPLOAD_FAILED' }
        })
      } catch (error) {
        if (!dispatched) {
          this.agentFileUploadOps.delete(scopedOpId)
          return { status: 'rejected', reason: remoteRpcErrorCode(error) }
        }
        return { status: 'unknown' }
      }
    })().then(result => {
      entry.pending = undefined
      entry.result = result
      return result
    })
    entry.pending = pending
    this.agentFileUploadOps.set(scopedOpId, entry)
    return pending
  }

  getAgentAttachmentSendReceipt(scopedOpId: string): AgentCodexReceipt | undefined {
    const entry = this.agentWriteOps.get(scopedOpId)
    return entry ? { ...entry.receipt } : undefined
  }

  sendAgentMessageWithAttachments(
    target: SessionTarget,
    message: string,
    attachments: Array<{ receiptId: string }>,
    scopedOpId: string,
    signal: AbortSignal,
  ): Promise<AgentCodexReceipt> {
    const receiptIds = attachments.map(a => a.receiptId)
    const fingerprint = hashAgentScope('sha256').update(JSON.stringify([
      'attach.send',
      target.hostId,
      target.backend,
      target.workspaceId,
      target.sessionId,
      message,
      receiptIds,
    ])).digest('hex')
    if (this.sessionTools?.hasOperation(scopedOpId)) {
      return Promise.resolve({ operationId: scopedOpId, status: 'rejected', reason: 'OPERATION_ID_CONFLICT' })
    }
    const existing = this.agentWriteOps.get(scopedOpId)
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return Promise.resolve({ operationId: scopedOpId, status: 'rejected', reason: 'OPERATION_ID_CONFLICT' })
      }
      return existing.pending
    }
    if (this.agentWriteOps.size >= 1024) {
      return Promise.resolve({ operationId: scopedOpId, status: 'rejected', reason: 'OPERATION_RECEIPT_LIMIT' })
    }
    const receipt: AgentCodexReceipt = {
      operationId: scopedOpId,
      sessionId: target.sessionId,
      status: 'pending',
    }
    const entry: AgentCodexOpEntry = { fingerprint, receipt, pending: undefined! }
    entry.pending = (async (): Promise<AgentCodexReceipt> => {
      let dispatched = false
      try {
        return await this.withToolRemote(target.hostId, signal, async (remote, active) => {
          if (target.backend === 'harness') {
            if (!remote.features.remoteGateway) {
              throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose the remote gateway.')
            }
            const gateway = new RemoteTypertGateway(remote.client)
            await this.verifyHarnessWorkspaceSession(gateway, target.workspaceId, target.sessionId, active)
            const content: Array<Record<string, unknown>> = [
              ...receiptIds.map(receiptId => ({ type: 'file', receiptId })),
              ...(message.trim().length > 0 ? [{ type: 'text', text: message }] : []),
            ]
            active.throwIfAborted()
            dispatched = true
            const res = await gateway.dispatch('session/prompt', {
              args: {
                request: {
                  sessionId: target.sessionId,
                  requestId: scopedOpId,
                  mode: 'queue',
                  content,
                },
              },
            }, active)
            if (!res.ok) return { ...receipt, status: 'rejected', reason: res.error?.code || 'REMOTE_ERROR' }
            return { ...receipt, status: 'accepted' }
          }
          if (target.backend === 'codex') {
            this.agentWriteOps.delete(scopedOpId)
            throw new ClientModeError('INVALID_MESSAGE', 'Use sendAgentCodexMessage for CodeX sessions.')
          }
          const { acp, nativeId, workspacePath } = await this.verifyAcpWorkspace(remote, target, active)
          const statusRes = asRecord(await acp.call('dsh/sessionStatus', {
            backend: target.backend,
            workspacePath,
            sessionId: nativeId,
          }, active))
          if (statusRes.status === 'running' || statusRes.status === 'needs_user_input') {
            this.agentWriteOps.delete(scopedOpId)
            return { ...receipt, status: 'rejected', reason: 'ACP_SESSION_BUSY' }
          }
          this.pruneAgentStagedUploads()
          const targetKey = agentTargetKey(target)
          const limits = this.computeAgentUploadLimits(remote, target.backend)
          const staged: Array<{ type: 'image'; mimeType: string; data: string }> = []
          let totalBytes = 0
          for (const rid of receiptIds) {
            const item = this.agentStagedUploads.get(rid)
            if (!item || item.targetKey !== targetKey) {
              this.agentWriteOps.delete(scopedOpId)
              return { ...receipt, status: 'rejected', reason: 'ATTACHMENT_EXPIRED' }
            }
            totalBytes += item.bytes
            if (totalBytes > limits.maxMessageBytes) {
              this.agentWriteOps.delete(scopedOpId)
              return { ...receipt, status: 'rejected', reason: 'UPLOAD_TOO_LARGE' }
            }
            staged.push({ type: 'image', mimeType: item.mediaType, data: item.data })
          }
          active.throwIfAborted()
          for (const rid of receiptIds) this.agentStagedUploads.delete(rid)
          const promptBlocks: Array<Record<string, unknown>> = [
            ...(message.trim().length > 0 ? [{ type: 'text', text: message }] : []),
            ...staged,
          ]
          dispatched = true
          const response = asRecord(await acp.transferCall('session/prompt', {
            backend: target.backend,
            workspacePath,
            sessionId: nativeId,
            prompt: promptBlocks,
            _meta: { 'openandroidintelligence/clientRequestId': scopedOpId },
          }, active))
          return response.accepted === true
            ? { ...receipt, status: 'accepted' }
            : { ...receipt, status: 'unknown' }
        })
      } catch (error) {
        if (!dispatched) {
          this.agentWriteOps.delete(scopedOpId)
          return { ...receipt, status: 'rejected', reason: remoteRpcErrorCode(error) }
        }
        return { ...receipt, status: 'unknown' }
      }
    })().then(settled => {
      Object.assign(receipt, settled)
      return receipt
    })
    this.agentWriteOps.set(scopedOpId, entry)
    return entry.pending
  }

  async waitAgentCodexSessions(
    targets: SessionTarget[],
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<{ sessions: Array<SessionTarget & { status: State }> }> {
    const byHost = new Map<string, SessionTarget[]>()
    for (const t of targets) {
      const list = byHost.get(t.hostId) ?? []
      list.push(t)
      byHost.set(t.hostId, list)
    }
    const deadline = Date.now() + Math.min(Math.max(0, timeoutMs), 15_000)
    const pollHost = async (hostId: string, hostTargets: SessionTarget[]): Promise<Array<SessionTarget & { status: State }>> => {
      const sample = async (): Promise<Array<SessionTarget & { status: State }>> => {
        try {
          return await this.withToolRemote(hostId, signal, async (remote, active) => {
            if (!remote.features.codex) {
              return hostTargets.map(t => ({ ...t, status: 'unavailable' as const }))
            }
            const catalog = await loadCodexCatalog(new CodexRemoteClient(remote.client), active)
            return hostTargets.map(t => {
              const ws = catalog.workspaces.find(w => w.workspaceId === t.workspaceId)
              if (!ws) return { ...t, status: 'unavailable' as const }
              const blankKey = `${hostId}\0${t.sessionId}`
              const inCatalog = ws.sessionIds.includes(t.sessionId)
              const isBlank = !inCatalog && this.agentCodexBlankThreads.get(blankKey)?.workspaceId === t.workspaceId
              if (!inCatalog && !isBlank) return { ...t, status: 'unavailable' as const }
              const session = catalog.sessions.find(s => s.id === t.sessionId)
              return { ...t, status: this.codexStatusFrom(session?.status) }
            })
          })
        } catch {
          if (signal.aborted) throw signal.reason
          return hostTargets.map(t => ({ ...t, status: 'unavailable' as const }))
        }
      }
      let results = await sample()
      while (timeoutMs > 0 && Date.now() < deadline && !signal.aborted && results.every(r => r.status === 'running')) {
        const waitMs = Math.min(3_000, Math.max(0, deadline - Date.now()))
        if (waitMs <= 0) break
        await new Promise<void>(resolve => {
          const onAbort = () => { clearTimeout(timer); resolve() }
          const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, waitMs)
          signal.addEventListener('abort', onAbort, { once: true })
        })
        if (signal.aborted) break
        results = await sample()
      }
      return results
    }
    const groups = await Promise.all([...byHost.entries()].map(([hostId, list]) => pollHost(hostId, list)))
    const statusByKey = new Map<string, State>()
    for (const group of groups) {
      for (const row of group) statusByKey.set(agentTargetKey(row), row.status)
    }
    return {
      sessions: targets.map(t => ({ ...t, status: statusByKey.get(agentTargetKey(t)) ?? 'unavailable' })),
    }
  }

  async openAgentCodexWorkspace(
    hostId: string,
    workspaceId: string,
    signal: AbortSignal,
    assertAuthority?: () => void,
    sessionId?: string,
  ): Promise<void> {
    const generation = ++this.codexOpenGeneration
    await this.withToolRemote(hostId, signal, async (remote, active) => {
      await this.selectCodexWorkspace(remote, workspaceId, generation, active, true, assertAuthority, sessionId)
    })
  }

  private async verifyHarnessWorkspaceSession(
    gateway: RemoteTypertGateway,
    workspaceId: string,
    sessionId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const stop = new AbortController()
    const active = AbortSignal.any([signal, stop.signal])
    const source = await gateway.open('workspace/follow', { args: {} }, active)
    const iterator = source[Symbol.asyncIterator]()
    try {
      const first = await iterator.next()
      if (first.done) throw new ClientModeError('INVALID_MESSAGE', 'The remote Host closed the Workspace stream.')
      const baseline = record(first.value)
      if (baseline.type !== 'baseline') throw new ClientModeError('INVALID_MESSAGE', 'Invalid Workspace baseline.')
      const items = record(baseline.value).items
      if (!Array.isArray(items)) throw new ClientModeError('INVALID_MESSAGE', 'Invalid Workspace baseline items.')
      const workspace = items.find(row => record(row).workspaceId === workspaceId)
      if (!workspace) throw new ClientModeError('WORKSPACE_NOT_FOUND', 'The selected Workspace is no longer available.')
      const sessionIds = record(workspace).sessionIds
      if (!Array.isArray(sessionIds) || !sessionIds.includes(sessionId)) {
        throw new ClientModeError('SESSION_NOT_IN_WORKSPACE', 'The selected session does not belong to this Workspace.')
      }
    } finally {
      stop.abort()
      await iterator.return?.()
    }
  }

  async getAgentSessionModels(target: SessionTarget, signal: AbortSignal): Promise<SessionModels> {
    return this.withToolRemote(target.hostId, signal, async (remote, active) => {
      if (target.backend === 'codex') {
        const { codex, catalogSession } = await this.verifyCodexWorkspace(remote, target.hostId, target.workspaceId, target.sessionId, active)
        const directory = await loadCodexModelDirectory(codex, active)
        const targetKey = agentTargetKey(target)
        const current = this.agentCodexModels.get(targetKey)
          ?? (catalogSession?.model
            ? {
              provider: CODEX_PROVIDER,
              model: catalogSession.model,
              ...(catalogSession.reasoningEffort ? { reasoningEffort: catalogSession.reasoningEffort } : {}),
            }
            : directory.default)
        return { current, routable: true, groups: directory.groups }
      }
      if (target.backend !== 'harness') {
        const { acp, nativeId, workspacePath } = await this.verifyAcpWorkspace(remote, target, active)
        const parseAcpModels = (raw: unknown): SessionModels | undefined => {
          const obj = asRecord(raw)
          const rawCurrent = asRecord(obj.current)
          const current = parseModelSelectionValue(
            typeof rawCurrent.provider === 'string' && rawCurrent.provider
              ? rawCurrent
              : typeof rawCurrent.model === 'string' && rawCurrent.model
                ? { ...rawCurrent, provider: target.backend }
                : obj.current,
          )
          if (!current) return undefined
          return {
            current,
            routable: obj.routable !== false,
            groups: normalizeModelGroups(obj.groups),
          }
        }
        try {
          const raw = await acp.sessionModels(nativeId, target.backend, active)
          const parsed = parseAcpModels(raw)
          if (!parsed) throw new ClientModeError('INVALID_MESSAGE', 'The Host returned an invalid ACP model selection.')
          return parsed
        } catch (error) {
          if (active.aborted) throw error
          const code = remoteRpcErrorCode(error)
          const historyMeta = await acp.transferCall('dsh/sessionHistory', {
            backend: target.backend,
            workspacePath,
            sessionId: target.sessionId,
            maxMessages: 1,
          }, active).catch(() => undefined)
          const cached = parseAcpModels(asRecord(historyMeta).models)
          if (cached) {
            this.logger?.info('agent acp models fallback', {
              backend: target.backend,
              hostId: shortId(target.hostId),
              sessionId: shortId(target.sessionId),
              code,
              via: 'history',
            })
            return cached
          }
          if (code === 'ACP_SESSION_NOT_LOADED' || code === 'ACP_WORKSPACE_UNAVAILABLE') {
            this.logger?.info('agent acp models fallback', {
              backend: target.backend,
              hostId: shortId(target.hostId),
              sessionId: shortId(target.sessionId),
              code,
              via: 'session_load',
            })
            await acp.call('session/load', { sessionId: nativeId, backend: target.backend }, active)
            const retried = parseAcpModels(await acp.sessionModels(nativeId, target.backend, active))
            if (!retried) throw new ClientModeError('INVALID_MESSAGE', 'The Host returned an invalid ACP model selection.')
            return retried
          }
          throw error
        }
      }
      if (!remote.features.remoteGateway) {
        throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose the remote gateway.')
      }
      const gateway = new RemoteTypertGateway(remote.client)
      await this.verifyHarnessWorkspaceSession(gateway, target.workspaceId, target.sessionId, active)
      let rawCatalog: unknown
      try {
        rawCatalog = await gateway.invoke({ namespace: 'models', method: 'catalog', args: {}, signal: active })
      } catch {
        rawCatalog = await gateway.invoke({ namespace: 'session', method: 'modelCatalog', args: {}, signal: active })
      }
      const catalog = record(rawCatalog)
      const groups = normalizeModelGroups(catalog.groups)
      let current: ModelSelection | undefined
      try {
        const listRes = record(await gateway.invoke({ namespace: 'session', method: 'list', args: { _request: {} }, signal: active }))
        if (Array.isArray(listRes.items)) {
          const row = listRes.items.find(item => asRecord(item).sessionId === target.sessionId)
          current = parseModelSelectionValue(asRecord(asRecord(asRecord(row).projections).values).modelSelection)
        }
      } catch { /* Fall back to catalog default. */ }
      current ??= parseModelSelectionValue(catalog.default)
      if (!current) {
        const firstGroup = groups[0]
        const firstModel = firstGroup?.models[0]
        if (!firstGroup || !firstModel) throw new ClientModeError('INVALID_MESSAGE', 'The Host returned an empty model catalog.')
        current = { provider: firstGroup.id, model: firstModel.id }
      }
      const routable = Array.isArray(catalog.routableProviders)
        ? catalog.routableProviders.includes(current.provider)
        : groups.length > 0
      return { current, routable, groups }
    })
  }

  async selectAgentSessionModel(target: SessionTarget, selection: ModelSelection, signal: AbortSignal): Promise<ModelSelection> {
    return this.withToolRemote(target.hostId, signal, async (remote, active) => {
      if (target.backend === 'codex') {
        const { codex } = await this.verifyCodexWorkspace(remote, target.hostId, target.workspaceId, target.sessionId, active)
        const directory = await loadCodexModelDirectory(codex, active)
        const available = directory.models.get(selection.model)
        if (selection.provider !== CODEX_PROVIDER || !available) {
          throw new ClientModeError('INVALID_MESSAGE', 'The selected CodeX model is unavailable on this Host.')
        }
        const supportedEfforts = available.reasoning?.efforts.map(e => e.id) ?? []
        if (selection.reasoningEffort !== undefined && !supportedEfforts.includes(selection.reasoningEffort)) {
          throw new ClientModeError('INVALID_MESSAGE', 'The selected reasoning effort is unavailable for this CodeX model.')
        }
        const selected: ModelSelection = {
          provider: CODEX_PROVIDER,
          model: selection.model,
          ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
        }
        this.setBoundedCodexMap(this.agentCodexModels, agentTargetKey(target), selected, 256)
        return selected
      }
      if (target.backend !== 'harness') {
        const { acp, nativeId } = await this.verifyAcpWorkspace(remote, target, active)
        let confirmed: unknown
        try {
          confirmed = await acp.selectModel(nativeId, target.backend, selection, active)
        } catch (error) {
          if (active.aborted) throw error
          const code = remoteRpcErrorCode(error)
          if (code === 'ACP_SESSION_NOT_LOADED' || code === 'ACP_WORKSPACE_UNAVAILABLE') {
            this.logger?.info('agent acp selectModel retrying after session/load', {
              backend: target.backend,
              hostId: shortId(target.hostId),
              sessionId: shortId(target.sessionId),
              code,
            })
            await acp.call('session/load', { sessionId: nativeId, backend: target.backend }, active)
            confirmed = await acp.selectModel(nativeId, target.backend, selection, active)
          } else {
            throw error
          }
        }
        const parsed = parseModelSelectionValue(confirmed)
        if (!parsed) throw new ClientModeError('INVALID_MESSAGE', 'ACP returned an invalid model selection.')
        return parsed
      }
      if (!remote.features.remoteGateway) {
        throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose the remote gateway.')
      }
      const gateway = new RemoteTypertGateway(remote.client)
      await this.verifyHarnessWorkspaceSession(gateway, target.workspaceId, target.sessionId, active)
      const result = record(await gateway.invoke({
        namespace: 'session',
        method: 'selectModel',
        args: {
          request: {
            sessionId: target.sessionId,
            provider: selection.provider,
            model: selection.model,
            ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
          },
        },
        signal: active,
      }))
      const selected = parseModelSelectionValue(result.selected)
      if (!selected) throw new ClientModeError('INVALID_MESSAGE', 'The Host returned an invalid model selection.')
      return selected
    })
  }

  private async verifyAcpWorkspace(
    remote: ConnectedRemote,
    target: SessionTarget,
    signal: AbortSignal,
  ): Promise<{ acp: AgentAcpClient; nativeId: string; workspacePath: string }> {
    if (!remote.features.acpSessionTools || !hasAcpFeature(remote.features, target.backend)) {
      throw new ClientModeError('ACP_SESSION_TOOLS_UNAVAILABLE', 'The selected ACP backend is unavailable.')
    }
    const nativeId = nativeAcpId(target.sessionId, target.backend)
    if (!nativeId || nativeId.length > 256) {
      throw new ClientModeError('INVALID_MESSAGE', 'The selected ACP session identifier is invalid.')
    }
    const acp = new AgentAcpClient(remote.client, remoteAcpCapabilities(remote.features))
    const rawList = await acp.call('dsh/workspaceList', { backend: target.backend }, signal)
    if (!Array.isArray(rawList)) {
      throw new ClientModeError('WORKSPACE_NOT_FOUND', 'The selected Workspace is no longer available.')
    }
    const workspace = rawList.find(row => {
      const path = asRecord(row).path
      return typeof path === 'string' && acpCwdWorkspaceId(path, target.backend) === target.workspaceId
    })
    const workspacePath = asRecord(workspace).path
    if (typeof workspacePath !== 'string') {
      throw new ClientModeError('WORKSPACE_NOT_FOUND', 'The selected Workspace is no longer available.')
    }
    // Verify that the session actually belongs to this workspace on the Host
    // without claiming session ownership.
    await acp.call('dsh/sessionStatus', {
      backend: target.backend,
      workspacePath,
      sessionId: nativeId,
    }, signal)
    return { acp, nativeId, workspacePath }
  }

  async getAgentSessionControls(target: SessionTarget, signal: AbortSignal): Promise<SessionControls> {
    return this.withToolRemote(target.hostId, signal, async (remote, active) => {
      if (target.backend === 'codex') {
        const { codex, parsed } = await this.verifyCodexWorkspace(remote, target.hostId, target.workspaceId, target.sessionId, active)
        const targetKey = agentTargetKey(target)
        let current = this.agentCodexPermissions.get(targetKey)
        let usage = this.agentCodexUsage.get(targetKey)
        if (!current || !usage) {
          try {
            const raw = asRecord(await this.runCodexTransfer(target.hostId, active, () => codex.request('dsh/sessionHistory', { threadId: parsed!.threadId, maxMessages: 1 }, active)))
            const preset = raw.permissionPreset
            if (!current && (preset === 'workspace-write' || preset === 'danger-full-access')) {
              current = preset
              this.setBoundedCodexMap(this.agentCodexPermissions, targetKey, preset, 256)
            }
            if (!usage) {
              const cp = parseContextPressure(raw.contextPressure)
              const tu = parseTokenUsage(raw.tokenUsage)
              if (cp || tu) {
                usage = { ...(cp ? { contextPressure: cp } : {}), ...(tu ? { tokenUsage: tu } : {}) }
                this.setBoundedCodexMap(this.agentCodexUsage, targetKey, usage, 256)
              }
            }
          } catch {
            // Optional permission/usage probe for older Codex hosts.
          }
        }
        return {
          permissions: {
            ...(current ? { current } : {}),
            options: [
              {
                value: 'workspace-write',
                name: 'workspace-write',
                description: 'Write inside the workspace; wider command and file access requires one-time approval.',
              },
              {
                value: 'danger-full-access',
                name: 'danger-full-access',
                description: 'Full Host file access without approval prompts for subsequent turns.',
              },
            ],
          },
          ...(usage ? { usage } : {}),
          uploadLimits: this.computeAgentUploadLimits(remote, 'codex'),
        }
      }
      if (target.backend !== 'harness') {
        const { acp, nativeId, workspacePath } = await this.verifyAcpWorkspace(remote, target, active)
        const [modesRaw, historyMeta] = await Promise.all([
          acp.sessionModes(nativeId, target.backend, active).catch(() => undefined),
          acp.transferCall('dsh/sessionHistory', {
            backend: target.backend,
            workspacePath,
            sessionId: target.sessionId,
            maxMessages: 1,
          }, active).catch(() => undefined),
        ])
        const historyObj = asRecord(historyMeta)
        const rawPerm = historyObj.permissionPreset
        const currentPerm = rawPerm === 'workspace-write' || rawPerm === 'danger-full-access'
          ? rawPerm
          : 'workspace-write'
        const permissions: SessionControls['permissions'] = {
          current: currentPerm,
          options: [
            {
              value: 'workspace-write',
              name: 'workspace-write',
              description: 'Interactive one-time approval for tool executions and commands.',
            },
            {
              value: 'danger-full-access',
              name: 'danger-full-access',
              description: 'Auto-approve tool requests for subsequent turns in this session.',
            },
          ],
        }
        const modes = normalizeModesControl(
          modesRaw && modesRaw.availableModes.length > 0 ? modesRaw : historyObj.modes,
        )
        const acpPressure = parseContextPressure(historyObj.contextUsage ?? historyObj.contextPressure)
        const acpUsage = acpPressure ? { contextPressure: acpPressure } : undefined
        return {
          permissions,
          ...(modes ? { modes } : {}),
          ...(acpUsage ? { usage: acpUsage } : {}),
          uploadLimits: this.computeAgentUploadLimits(remote, target.backend),
        }
      }
      if (!remote.features.remoteGateway) {
        throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose the remote gateway.')
      }
      const gateway = new RemoteTypertGateway(remote.client)
      await this.verifyHarnessWorkspaceSession(gateway, target.workspaceId, target.sessionId, active)
      const [rawPermCatalog, rawPresets, rawList] = await Promise.all([
        gateway.invoke({ namespace: 'permissionPresets', method: 'catalog', args: {}, signal: active }).catch(() => undefined),
        gateway.invoke({ namespace: 'agentPresets', method: 'list', args: {}, signal: active }).catch(() => undefined),
        gateway.invoke({ namespace: 'session', method: 'list', args: { _request: {} }, signal: active }).catch(() => undefined),
      ])
      const listItems = asRecord(rawList).items
      const row = Array.isArray(listItems)
        ? listItems.find(item => asRecord(item).sessionId === target.sessionId)
        : undefined
      const rowObj = asRecord(row)
      const projValues = asRecord(asRecord(rowObj.projections).values)
      const projPerm = asRecord(projValues.permissions)
      const catalogPermOptions = normalizePermissionOptions(asRecord(rawPermCatalog).options)
      const permOptions = catalogPermOptions.length > 0
        ? catalogPermOptions
        : normalizePermissionOptions(projPerm.options)
      const currentPerm = typeof projPerm.currentValue === 'string' && projPerm.currentValue
        ? projPerm.currentValue
        : undefined
      const permissions = permOptions.length > 0 || currentPerm !== undefined
        ? { ...(currentPerm !== undefined ? { current: currentPerm } : {}), options: permOptions }
        : undefined

      const presetOptions = normalizePresetOptions(asRecord(rawPresets).presets)
      const currentPreset = Object.hasOwn(projValues, 'agentPreset')
        ? (projValues.agentPreset === null ? null : typeof projValues.agentPreset === 'string' ? projValues.agentPreset : undefined)
        : Object.hasOwn(rowObj, 'agentPreset')
          ? (rowObj.agentPreset === null ? null : typeof rowObj.agentPreset === 'string' ? rowObj.agentPreset : undefined)
          : undefined
      const presets = presetOptions.length > 0 || (typeof currentPreset === 'string' && currentPreset.length > 0)
        ? { ...(currentPreset !== undefined ? { current: currentPreset } : {}), options: presetOptions }
        : undefined

      const harnessPressure = projValues.contextPressure === null ? null : parseContextPressure(projValues.contextPressure)
      const harnessTokenUsage = parseTokenUsage(projValues.tokenUsage)
      const harnessUsage = harnessPressure !== undefined || harnessTokenUsage !== undefined
        ? {
          ...(harnessPressure !== undefined ? { contextPressure: harnessPressure } : {}),
          ...(harnessTokenUsage !== undefined ? { tokenUsage: harnessTokenUsage } : {}),
        }
        : undefined
      return {
        ...(permissions ? { permissions } : {}),
        ...(presets ? { presets } : {}),
        ...(harnessUsage ? { usage: harnessUsage } : {}),
        uploadLimits: this.computeAgentUploadLimits(remote, 'harness'),
      }
    })
  }

  async selectAgentSessionPermission(
    target: SessionTarget,
    preset: string,
    signal: AbortSignal,
  ): Promise<ControlSelectResult> {
    return this.withToolRemote(target.hostId, signal, async (remote, active) => {
      if (target.backend === 'codex') {
        if (preset !== 'workspace-write' && preset !== 'danger-full-access') {
          throw new ClientModeError('INVALID_MESSAGE', 'Unsupported CodeX permission preset.')
        }
        const { codex, parsed } = await this.verifyCodexWorkspace(remote, target.hostId, target.workspaceId, target.sessionId, active)
        try {
          const res = await codex.request('thread/resume', { threadId: parsed!.threadId, permissionPreset: preset }, active)
          const effective = codexPermissionPresetFromResponse(res)
          if (effective !== preset) return { status: 'rejected', reason: 'PERMISSION_REJECTED' }
          this.setBoundedCodexMap(this.agentCodexPermissions, agentTargetKey(target), preset, 256)
          return { status: 'accepted', value: preset }
        } catch (error) {
          if (active.aborted) throw error
          return { status: 'rejected', reason: 'PERMISSION_REJECTED' }
        }
      }
      if (target.backend !== 'harness') {
        if (preset !== 'workspace-write' && preset !== 'danger-full-access') {
          throw new ClientModeError('INVALID_MESSAGE', 'Unsupported ACP permission preset.')
        }
        const { acp, nativeId } = await this.verifyAcpWorkspace(remote, target, active)
        let confirmed: unknown
        try {
          confirmed = await acp.selectPermission(nativeId, target.backend, preset, active)
        } catch (error) {
          if (active.aborted) throw error
          const code = remoteRpcErrorCode(error)
          const reason: ControlErrorCode = code === 'PROMPT_IN_PROGRESS'
            ? 'PROMPT_IN_PROGRESS'
            : code === 'CURSOR_SESSION_OWNED' || code === 'METHOD_NOT_ALLOWED' || code === 'INVALID_MESSAGE'
              ? 'PERMISSION_REJECTED'
              : 'CONTROL_SELECT_FAILED'
          return { status: 'rejected', reason }
        }
        const confirmedPreset = asRecord(confirmed).preset
        const effective = confirmedPreset === 'workspace-write' || confirmedPreset === 'danger-full-access'
          ? confirmedPreset
          : preset
        return { status: 'accepted', value: effective }
      }
      if (!remote.features.remoteGateway) {
        throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose the remote gateway.')
      }
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(preset) || preset === 'custom') {
        throw new ClientModeError('INVALID_MESSAGE', 'Unsupported Harness permission preset.')
      }
      const gateway = new RemoteTypertGateway(remote.client)
      await this.verifyHarnessWorkspaceSession(gateway, target.workspaceId, target.sessionId, active)
      const exec = await gateway.dispatch('commands/execute', {
        args: {
          agentId: target.sessionId,
          line: `/permission ${preset}`,
          submittedAttachments: [],
        },
      }, active)
      if (!exec.ok) return { status: 'rejected', reason: 'PERMISSION_REJECTED' }
      const result = asRecord(asRecord(exec.value).result)
      if (result.kind === 'error') return { status: 'rejected', reason: 'PERMISSION_REJECTED' }
      if (result.kind !== 'success') return { status: 'rejected', reason: 'CONTROL_SELECT_FAILED' }
      // Read back the authoritative projection; never fabricate an accepted grant.
      const listRes = asRecord(await gateway.invoke({
        namespace: 'session',
        method: 'list',
        args: { _request: {} },
        signal: active,
      }))
      const items = listRes.items
      const row = Array.isArray(items) ? items.find(item => asRecord(item).sessionId === target.sessionId) : undefined
      const currentValue = asRecord(asRecord(asRecord(asRecord(row).projections).values).permissions).currentValue
      if (currentValue !== preset) return { status: 'rejected', reason: 'PERMISSION_REJECTED' }
      return { status: 'accepted', value: preset }
    })
  }

  async selectAgentSessionMode(
    target: SessionTarget,
    modeId: string,
    signal: AbortSignal,
  ): Promise<ControlSelectResult> {
    if (target.backend === 'harness' || target.backend === 'codex') {
      throw new ClientModeError('INVALID_MESSAGE', 'Only ACP sessions support modes.')
    }
    return this.withToolRemote(target.hostId, signal, async (remote, active) => {
      const { acp, nativeId } = await this.verifyAcpWorkspace(remote, target, active)
      try {
        const res = await acp.setMode(nativeId, target.backend, modeId, active)
        return { status: 'accepted', value: res.currentModeId || modeId }
      } catch (error) {
        if (active.aborted) throw error
        const code = remoteRpcErrorCode(error)
        const reason: ControlErrorCode = code === 'PROMPT_IN_PROGRESS'
          ? 'PROMPT_IN_PROGRESS'
          : code === 'METHOD_NOT_ALLOWED' || code === 'METHOD_NOT_FOUND' || code === 'CURSOR_UNAVAILABLE'
            ? 'MODE_UNAVAILABLE'
            : 'CONTROL_SELECT_FAILED'
        return { status: 'rejected', reason }
      }
    })
  }

  async selectAgentSessionPreset(
    target: SessionTarget,
    preset: string,
    signal: AbortSignal,
  ): Promise<ControlSelectResult> {
    if (target.backend !== 'harness') {
      throw new ClientModeError('INVALID_MESSAGE', 'Only Harness sessions support agent presets.')
    }
    if (preset.trim().length === 0 || preset.length > 128 || /[\u0000-\u001f\u007f]/u.test(preset)) {
      throw new ClientModeError('INVALID_MESSAGE', 'Invalid agent preset identifier.')
    }
    return this.withToolRemote(target.hostId, signal, async (remote, active) => {
      if (!remote.features.remoteGateway) {
        throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose the remote gateway.')
      }
      const gateway = new RemoteTypertGateway(remote.client)
      await this.verifyHarnessWorkspaceSession(gateway, target.workspaceId, target.sessionId, active)
      const res = await gateway.dispatch('agentPresets/select', {
        args: { agentId: target.sessionId, agentPreset: preset },
      }, active)
      if (!res.ok) {
        let reason: ControlErrorCode = 'CONTROL_SELECT_FAILED'
        switch (res.error.code) {
          case 'agent-preset/locked': reason = 'PRESET_LOCKED'; break
          case 'agent-preset/invalid': reason = 'PRESET_BROKEN'; break
          case 'agent-preset/not-found': reason = 'PRESET_NOT_FOUND'; break
          case 'agent-preset/conflict':
          case 'gateway/method-not-found':
          case 'gateway/invocation-unavailable':
            reason = 'AGENT_PRESETS_UNAVAILABLE'; break
          default: break
        }
        return { status: 'rejected', reason }
      }
      const committed = typeof res.value === 'string' && res.value.length > 0 ? res.value : preset
      return { status: 'accepted', value: committed }
    })
  }

  async streamAgentSession(
    target: SessionTarget,
    emit: (frame: AgentStreamFrame) => void,
    signal: AbortSignal,
  ): Promise<void> {
    await this.withToolRemote(target.hostId, signal, async (remote, active) => {
      if (target.backend === 'codex') {
        const { codex, parsed, isBlank, catalogSession } = await this.verifyCodexWorkspace(
          remote,
          target.hostId,
          target.workspaceId,
          target.sessionId,
          active,
        )
        const targetKey = agentTargetKey(target)
        const streamToken = Symbol('codex-agent-stream')
        const streamStop = new AbortController()
        const streamSignal = AbortSignal.any([active, streamStop.signal])
        let snapshotSent = false
        let currentStatus: State = 'idle'
        let nextSeq = 0
        let turn = 0
        let turnGen = 0
        let activeTurnId: string | undefined
        let codexRetryAttempt = 0
        const startedItems = new Set<string>()
        const completedItems = new Set<string>()
        const buffered: Array<{ method: string; params: unknown }> = []
        const clearCodexRetry = () => {
          if (codexRetryAttempt > 0) {
            codexRetryAttempt = 0
            emit({ type: 'retry', retry: null })
          }
        }
        const setStatus = (next: State) => {
          if (currentStatus === next) return
          if (next === 'running' || next === 'needs_user_input') turnGen += 1
          else clearCodexRetry()
          currentStatus = next
          emit({ type: 'status', status: next })
        }
        const currentSelection = () => this.agentCodexModels.get(targetKey)
          ?? (catalogSession?.model
            ? {
              provider: CODEX_PROVIDER,
              model: catalogSession.model,
              ...(catalogSession.reasoningEffort ? { reasoningEffort: catalogSession.reasoningEffort } : {}),
            }
            : { provider: CODEX_PROVIDER, model: 'codex' })
        const isCodexActivityFrame = (frame: { method: string }): boolean =>
          frame.method === 'turn/started'
          || frame.method === 'item/agentMessage/delta'
          || frame.method === 'item/reasoning/summaryTextDelta'
          || frame.method === 'item/reasoning/textDelta'
          || frame.method === 'item/plan/delta'
          || frame.method === 'item/started'
          || frame.method === 'item/commandExecution/requestApproval'
          || frame.method === 'item/fileChange/requestApproval'
        const handleCodexFrame = (frame: { method: string; params: unknown }) => {
          if (streamSignal.aborted) return
          const params = asRecord(frame.params)
          if (frame.method === 'thread/name/updated') {
            const name = typeof params.threadName === 'string' ? params.threadName.trim() : ''
            if (name) emit({ type: 'projection', key: 'title', value: name.slice(0, 256) })
            return
          }
          if (frame.method === 'thread/tokenUsage/updated') {
            const parsedUsage = parseCodexTokenUsage(params)
            if (parsedUsage) {
              const tokenUsage = parseTokenUsage(parsedUsage.tokenUsage)
              const contextPressure = parsedUsage.contextPressure ? parseContextPressure(parsedUsage.contextPressure) ?? null : null
              const snap: SessionUsageSnapshot = {
                contextPressure,
                ...(tokenUsage ? { tokenUsage } : {}),
              }
              this.setBoundedCodexMap(this.agentCodexUsage, targetKey, snap, 256)
              emit({ type: 'usage', ...snap })
            }
            return
          }
          if (frame.method === 'turn/plan/updated') {
            const todos = normalizeTodoItems(params.plan)
            if (todos !== undefined) emit({ type: 'todos', items: todos })
            return
          }
          if (frame.method === 'thread/status/changed') {
            const st = asRecord(params.status)
            if (st.type === 'systemError') setStatus('failed')
            else if (st.type === 'active') {
              const waiting = Array.isArray(st.activeFlags) && st.activeFlags.includes('waitingOnApproval')
              setStatus(waiting ? 'needs_user_input' : 'running')
            } else if (st.type === 'idle' && !activeTurnId) {
              setStatus('idle')
            }
            return
          }
          if (frame.method === 'error' && params.willRetry === true) {
            codexRetryAttempt += 1
            emit({ type: 'retry', retry: { attempt: codexRetryAttempt } })
            return
          }
          if (frame.method === 'turn/started') {
            const t = asRecord(params.turn)
            turn += 1
            turnGen += 1
            clearCodexRetry()
            activeTurnId = typeof t.id === 'string' && t.id ? t.id : undefined
            if (activeTurnId) this.setBoundedCodexMap(this.agentCodexActiveTurns, targetKey, activeTurnId, 256)
            startedItems.clear()
            completedItems.clear()
            emit({ type: 'delta', reset: true })
            const rec = formatStreamRecord({ type: 'event', event: { seq: nextSeq++, type: 'turn/start', data: { turn } } })
            if (rec) emit({ type: 'record', record: rec })
            setStatus('running')
            return
          }
          if (frame.method === 'item/agentMessage/delta') {
            const delta = typeof params.delta === 'string' ? params.delta : ''
            if (delta) {
              clearCodexRetry()
              setStatus('running')
              emit({ type: 'delta', textDelta: delta })
            }
            return
          }
          if (
            frame.method === 'item/reasoning/summaryTextDelta'
            || frame.method === 'item/reasoning/textDelta'
            || frame.method === 'item/plan/delta'
          ) {
            const delta = typeof params.delta === 'string' ? params.delta : ''
            if (delta) {
              clearCodexRetry()
              setStatus('running')
              emit({ type: 'delta', reasoningDelta: delta })
            }
            return
          }
          if (frame.method === 'item/started') {
            const item = asRecord(params.item)
            const itemId = typeof item.id === 'string' && item.id ? item.id : undefined
            const itemType = typeof item.type === 'string' ? item.type : undefined
            if (itemId && isToolItemType(itemType)) {
              clearCodexRetry()
              if (!startedItems.has(itemId)) {
                startedItems.add(itemId)
                for (const ev of itemEvents(item, turn, 1, undefined, currentSelection(), target.sessionId)) {
                  if (ev.type !== 'tool/call') continue
                  const rec = formatStreamRecord({
                    type: 'event',
                    event: { seq: nextSeq++, type: ev.type, data: ev.data },
                    ...(ev.view ? { view: ev.view } : {}),
                  })
                  if (rec) emit({ type: 'record', record: rec })
                }
              }
              setStatus('running')
            }
            return
          }
          if (frame.method === 'item/completed') {
            const item = asRecord(params.item)
            const itemId = typeof item.id === 'string' && item.id ? item.id : undefined
            if (itemId) {
              if (completedItems.has(itemId)) return
              completedItems.add(itemId)
            }
            for (const ev of itemEvents(item, turn, 1, undefined, currentSelection(), target.sessionId)) {
              if (ev.type === 'tool/call' && itemId && startedItems.has(itemId)) continue
              const rec = formatStreamRecord({
                type: 'event',
                event: { seq: nextSeq++, type: ev.type, data: ev.data },
                ...(ev.view ? { view: ev.view } : {}),
              })
              if (rec) emit({ type: 'record', record: rec })
              if (ev.type === 'assistant/message') emit({ type: 'delta', reset: true })
            }
            return
          }
          if (frame.method === 'item/commandExecution/requestApproval' || frame.method === 'item/fileChange/requestApproval') {
            const requestHandle = typeof params.requestHandle === 'string' && params.requestHandle ? params.requestHandle : undefined
            if (!requestHandle) return
            const isFileChange = frame.method.includes('fileChange')
            const toolName = isFileChange ? 'CodeX file change' : 'CodeX command'
            const cmd = commandText(params.command)
            const summary = isFileChange ? undefined : cmd ? cmd.slice(0, 120) : undefined
            const rawArgs = isFileChange ? params.changes : params.command
            const argsText = rawArgs !== undefined ? formatJsonValue(rawArgs).slice(0, 8192) : undefined
            const reason = typeof params.reason === 'string' && params.reason
              ? params.reason.slice(0, 2000)
              : cmd ? cmd.slice(0, 2000) : undefined
            this.setAgentInteraction(targetKey, {
              targetKey,
              source: 'codex',
              streamToken,
              item: {
                id: requestHandle,
                kind: 'approval',
                requestHandle,
                toolName,
                ...(summary ? { summary } : {}),
                ...(argsText ? { argsText } : {}),
                ...(reason ? { reason } : {}),
              },
            })
            setStatus('needs_user_input')
            emit({ type: 'interactions', items: this.collectAgentInteractions(targetKey) })
            return
          }
          if (frame.method === 'serverRequest/resolved') {
            const handle = typeof params.requestHandle === 'string' && params.requestHandle
              ? params.requestHandle
              : typeof params.requestId === 'string' && params.requestId ? params.requestId : undefined
            if (handle && this.deleteAgentInteraction(`${targetKey}\0${handle}`)) {
              emit({ type: 'interactions', items: this.collectAgentInteractions(targetKey) })
            }
            return
          }
          if (frame.method === 'turn/completed') {
            const t = asRecord(params.turn)
            clearCodexRetry()
            this.clearAgentInteractionsByToken(streamToken)
            emit({ type: 'interactions', items: this.collectAgentInteractions(targetKey) })
            activeTurnId = undefined
            this.agentCodexActiveTurns.delete(targetKey)
            startedItems.clear()
            completedItems.clear()
            emit({ type: 'delta', reset: true })
            const reason = turnEndReason(t)
            const rec = formatStreamRecord({ type: 'event', event: { seq: nextSeq++, type: 'turn/end', data: { turn, reason } } })
            if (rec) emit({ type: 'record', record: rec })
            const myGen = ++turnGen
            setStatus(reason.kind === 'error' ? 'failed' : 'idle')
            void this.readCodexPage(codex, parsed!.threadId, target.sessionId, { maxMessages: AGENT_HISTORY_DEFAULT_MESSAGES }, isBlank, streamSignal, { hostId: target.hostId, workspaceId: target.workspaceId })
              .then(page => {
                if (streamSignal.aborted || myGen !== turnGen || currentStatus === 'running') return
                const maxSeq = page.records.reduce((max, entry) => Math.max(max, entry.event.seq), -1)
                const throughSeq = Math.max(page.cursor, maxSeq)
                const effectiveHasMore = page.hasMore && (page.records.length === 0 || page.records[0]!.event.seq > 0)
                const history = boundedHistory(
                  page.records as unknown as Record<string, unknown>[],
                  effectiveHasMore,
                  throughSeq,
                  MAX_STREAM_SNAPSHOT_BUDGET,
                )
                nextSeq = Math.max(nextSeq, throughSeq + 1, maxSeqOfHistoryLines(history.records) + 1)
                emit({
                  type: 'snapshot',
                  status: currentStatus,
                  records: history.records,
                  nextCursor: history.nextCursor as { throughSeq: number; beforeSeq: number } | null,
                })
              })
              .catch(() => undefined)
          }
        }
        const stream = await codex.subscribe(
          parsed!.threadId,
          frame => {
            if (!snapshotSent) {
              if (buffered.length < 256) buffered.push(frame)
              return
            }
            handleCodexFrame(frame)
          },
          streamSignal,
          () => { streamStop.abort() },
        )
        try {
          const page = await this.readCodexPage(codex, parsed!.threadId, target.sessionId, { maxMessages: AGENT_HISTORY_DEFAULT_MESSAGES }, isBlank, streamSignal, { hostId: target.hostId, workspaceId: target.workspaceId })
          const maxSeq = page.records.reduce((max, entry) => Math.max(max, entry.event.seq), -1)
          const throughSeq = Math.max(page.cursor, maxSeq)
          const effectiveHasMore = page.hasMore && (page.records.length === 0 || page.records[0]!.event.seq > 0)
          const history = boundedHistory(
            page.records as unknown as Record<string, unknown>[],
            effectiveHasMore,
            throughSeq,
            MAX_STREAM_SNAPSHOT_BUDGET,
          )
          currentStatus = this.codexStatusFrom(catalogSession?.status, page, true)
          turn = page.nextTurn
          activeTurnId = typeof page.activeTurnId === 'string' && page.activeTurnId.length > 0 ? page.activeTurnId : undefined
          if (activeTurnId) this.setBoundedCodexMap(this.agentCodexActiveTurns, targetKey, activeTurnId, 256)
          else this.agentCodexActiveTurns.delete(targetKey)
          nextSeq = Math.max(throughSeq + 1, maxSeqOfHistoryLines(history.records) + 1)
          emit({
            type: 'snapshot',
            status: currentStatus,
            records: history.records,
            nextCursor: history.nextCursor as { throughSeq: number; beforeSeq: number } | null,
          })
          const cachedUsage = this.agentCodexUsage.get(targetKey)
          if (cachedUsage) emit({ type: 'usage', ...cachedUsage })
          snapshotSent = true
          let replayRest = currentStatus === 'running'
          for (const frame of buffered.splice(0)) {
            if (!replayRest && isCodexActivityFrame(frame)) replayRest = true
            if (replayRest) handleCodexFrame(frame)
          }
          if (!streamSignal.aborted) {
            await new Promise<void>(resolve => {
              streamSignal.addEventListener('abort', () => resolve(), { once: true })
            })
          }
        } finally {
          this.clearAgentInteractionsByToken(streamToken)
          if (!streamSignal.aborted) emit({ type: 'interactions', items: this.collectAgentInteractions(targetKey) })
          await stream.close().catch(() => undefined)
        }
        return
      }
      if (target.backend === 'harness') {
        if (!remote.features.remoteGateway) {
          throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose the remote gateway.')
        }
        const gateway = new RemoteTypertGateway(remote.client)
        await this.verifyHarnessWorkspaceSession(gateway, target.workspaceId, target.sessionId, active)
        const listRes = asRecord(await gateway.invoke({
          namespace: 'session',
          method: 'list',
          args: { _request: {} },
          signal: active,
        }).catch(() => undefined))
        const row = Array.isArray(listRes.items)
          ? asRecord(listRes.items.find(item => asRecord(item).sessionId === target.sessionId))
          : {}
        const tracker = new HarnessStreamStatusTracker(row)
        const targetKey = agentTargetKey(target)
        const streamToken = Symbol('harness-agent-stream')
        const publishInteractions = () => {
          if (active.aborted) return
          emit({ type: 'interactions', items: this.collectAgentInteractions(targetKey) })
        }
        const source = await gateway.open('session/follow', {
          args: {
            request: {
              address: { kind: 'session', sessionId: target.sessionId },
              maxMessages: AGENT_HISTORY_DEFAULT_MESSAGES,
              assistantStream: true,
            },
          },
        }, active)
        const eventsStop = new AbortController()
        const eventsSignal = AbortSignal.any([active, eventsStop.signal])
        let eventClientId: string | undefined
        const eventsLoop = (async () => {
          let eventIterator: AsyncIterator<unknown> | undefined
          try {
            const eventSource = await gateway.open('$events', { args: {} }, eventsSignal)
            eventIterator = eventSource[Symbol.asyncIterator]()
            while (!eventsSignal.aborted) {
              const ev = await eventIterator.next()
              if (ev.done || eventsSignal.aborted) break
              const msg = asRecord(ev.value)
              if (msg.type === 'ready') {
                eventClientId = typeof msg.clientId === 'string' && msg.clientId ? msg.clientId : undefined
                if (eventClientId) {
                  for (const entry of this.agentInteractions.values()) {
                    if (entry.streamToken === streamToken && entry.source === 'harness-event' && !entry.eventClientId) {
                      entry.eventClientId = eventClientId
                    }
                  }
                }
              } else if (msg.type === 'waterfall' && typeof msg.eventId === 'string' && msg.agentId === target.sessionId) {
                const req = asRecord(msg.request)
                if (msg.event === 'approval/request') {
                  const toolName = typeof req.toolName === 'string' && req.toolName ? req.toolName : 'Harness tool'
                  const rawArgs = req.arguments ?? req.args ?? req.input
                  const summary = summarizeArgs(toolName, rawArgs)
                  const argsText = formatJsonValue(rawArgs).slice(0, 8192)
                  const reason = typeof req.reason === 'string' && req.reason ? req.reason.slice(0, 2000) : undefined
                  this.setAgentInteraction(targetKey, {
                    targetKey,
                    source: 'harness-event',
                    streamToken,
                    eventClientId,
                    gateway,
                    item: {
                      id: msg.eventId,
                      kind: 'approval',
                      requestHandle: msg.eventId,
                      toolName,
                      ...(summary ? { summary } : {}),
                      ...(argsText ? { argsText } : {}),
                      ...(reason ? { reason } : {}),
                    },
                  })
                  publishInteractions()
                } else if (msg.event === 'user-questions/request') {
                  const questions = normalizeQuestionFields(req.questions)
                  const wait = asRecord(req.wait)
                  const callId = typeof wait.callId === 'string' && wait.callId ? wait.callId : undefined
                  const requiresNative = isCuaConsentQuestion(questions)
                  const rawTimeoutId = asRecord(req.timeout).id
                  const timeoutId = !requiresNative && typeof rawTimeoutId === 'string' && rawTimeoutId ? rawTimeoutId : undefined
                  const timeoutStop = timeoutId ? new AbortController() : undefined
                  const tracked: TrackedAgentInteraction = {
                    targetKey,
                    source: 'harness-event',
                    streamToken,
                    eventClientId,
                    gateway,
                    callId,
                    ...(timeoutId ? { timeoutId } : {}),
                    ...(timeoutStop ? { timeoutStop } : {}),
                    item: {
                      id: msg.eventId,
                      kind: 'question',
                      requestHandle: msg.eventId,
                      questions,
                      state: 'open',
                      ...(requiresNative ? { requiresNative: true } : {}),
                      ...(timeoutId ? { canHoldTimeout: true } : {}),
                    },
                  }
                  this.setAgentInteraction(targetKey, tracked)
                  publishInteractions()
                  if (timeoutId && timeoutStop) {
                    const watchSignal = AbortSignal.any([eventsSignal, timeoutStop.signal])
                    const watchKey = `${targetKey}\0${msg.eventId}`
                    void (async () => {
                      let timeoutIterator: AsyncIterator<unknown> | undefined
                      try {
                        const timeoutStream = await gateway.open('userQuestions/watchTimeout', {
                          args: { agentId: target.sessionId, id: timeoutId },
                        }, watchSignal)
                        timeoutIterator = timeoutStream[Symbol.asyncIterator]()
                        while (!watchSignal.aborted) {
                          const tick = await timeoutIterator.next()
                          if (tick.done || watchSignal.aborted) break
                          const current = this.agentInteractions.get(watchKey)
                          if (current !== tracked || current.timeoutId !== timeoutId) break
                          const value = asRecord(tick.value)
                          if (value.held === true) {
                            this.clearTrackedQuestionTimeout(tracked)
                            publishInteractions()
                            break
                          }
                          const ms = value.remainingMs
                          if (typeof ms === 'number' && Number.isSafeInteger(ms) && ms >= 0 && ms <= 2_147_483_647) {
                            tracked.item = {
                              ...tracked.item,
                              deadline: Date.now() + ms,
                              canHoldTimeout: true,
                            }
                            publishInteractions()
                          }
                        }
                      } catch {
                        // Older Hosts without watchTimeout degrade cleanly without affecting answers.
                      } finally {
                        await timeoutIterator?.return?.().catch(() => undefined)
                      }
                    })()
                  }
                }
              } else if (msg.type === 'cancel' && typeof msg.eventId === 'string') {
                if (this.deleteAgentInteraction(`${targetKey}\0${msg.eventId}`)) {
                  publishInteractions()
                }
              }
            }
          } catch {
            // Optional live approval stream; durable projections and manual fallback still work.
          } finally {
            await eventIterator?.return?.().catch(() => undefined)
          }
        })()
        const iterator = source[Symbol.asyncIterator]()
        try {
          const first = await iterator.next()
          active.throwIfAborted()
          if (first.done || asRecord(first.value).type !== 'snapshot') {
            throw new ClientModeError('INVALID_MESSAGE', 'The Host returned an invalid session snapshot.')
          }
          const snapshot = asRecord(first.value)
          const rawRecords = Array.isArray(snapshot.records) ? snapshot.records : []
          const activeAttempt = asRecord(asRecord(snapshot.assistantStream).activeAttempt)
          const hasActiveAttempt = Object.keys(activeAttempt).length > 0
          const projValues = asRecord(asRecord(snapshot.projections).values)
          tracker.snapshot(rawRecords, projValues.inbox, hasActiveAttempt)
          if (Object.hasOwn(projValues, 'userQuestions')) {
            this.syncHarnessUserQuestions(targetKey, streamToken, projValues.userQuestions)
          }
          const throughSeq = typeof snapshot.cursor === 'number' && Number.isSafeInteger(snapshot.cursor) && snapshot.cursor >= -1
            ? snapshot.cursor
            : maxSeqOfRecords(rawRecords)
          const bounded = buildBoundedSnapshot(rawRecords, snapshot.hasMore === true, throughSeq)
          emit({ type: 'snapshot', status: tracker.status, records: bounded.records, nextCursor: bounded.nextCursor })
          if (tracker.modelRetry) emit({ type: 'retry', retry: tracker.modelRetry })
          emit({ type: 'queue', items: Object.hasOwn(projValues, 'inbox') ? normalizeInboxQueue(projValues.inbox) : [] })
          const snapPressure = projValues.contextPressure === null ? null : parseContextPressure(projValues.contextPressure)
          const snapTokenUsage = parseTokenUsage(projValues.tokenUsage)
          if (snapPressure !== undefined || snapTokenUsage !== undefined) {
            emit({
              type: 'usage',
              ...(snapPressure !== undefined ? { contextPressure: snapPressure } : {}),
              ...(snapTokenUsage !== undefined ? { tokenUsage: snapTokenUsage } : {}),
            })
          }
          if (this.collectAgentInteractions(targetKey).length > 0) publishInteractions()

          const attemptStream = activeAttempt.stream
          if (Array.isArray(attemptStream)) {
            let textDelta = ''
            let reasoningDelta = ''
            for (const item of attemptStream) {
              const entry = asRecord(item)
              const chunk = asRecord(entry.chunk ?? entry)
              const chunkText = extractChunkText(chunk)
              if (!chunkText) continue
              if (chunk.type === 'text-delta' && textDelta.length < MAX_LIVE_DELTA_CHARS) {
                textDelta = (textDelta + chunkText).slice(0, MAX_LIVE_DELTA_CHARS)
              } else if (chunk.type === 'reasoning-delta' && reasoningDelta.length < MAX_LIVE_DELTA_CHARS) {
                reasoningDelta = (reasoningDelta + chunkText).slice(0, MAX_LIVE_DELTA_CHARS)
              }
            }
            if (textDelta || reasoningDelta) {
              emit({
                type: 'delta',
                ...(textDelta ? { textDelta } : {}),
                ...(reasoningDelta ? { reasoningDelta } : {}),
              })
            }
          }

          while (!active.aborted) {
            const next = await iterator.next()
            if (next.done || active.aborted) break
            const frame = asRecord(next.value)
            if (frame.type === 'event' || frame.type === 'chunks') {
              const prevStatus = tracker.status
              const prevRetryKey = tracker.modelRetry ? `${tracker.modelRetry.attempt}:${tracker.modelRetry.maxAttempts ?? ''}` : ''
              const ev = asRecord(frame.event)
              tracker.event(ev)
              const nextRetryKey = tracker.modelRetry ? `${tracker.modelRetry.attempt}:${tracker.modelRetry.maxAttempts ?? ''}` : ''
              if (tracker.status !== prevStatus) emit({ type: 'status', status: tracker.status })
              if (nextRetryKey !== prevRetryKey) emit({ type: 'retry', retry: tracker.modelRetry ?? null })
              const rec = formatStreamRecord(frame)
              if (rec) {
                emit({ type: 'record', record: rec })
                if (rec.type === 'assistant/message' || rec.type === 'turn/end') {
                  emit({ type: 'delta', reset: true })
                }
                if (rec.type === 'turn/end') {
                  this.clearAgentInteractionsByToken(streamToken)
                  publishInteractions()
                }
              }
            } else if (frame.type === 'assistant-stream') {
              const asFrame = asRecord(frame.frame)
              if (asFrame.type === 'start') {
                emit({ type: 'delta', reset: true })
                if (tracker.markRunning()) emit({ type: 'status', status: tracker.status })
              } else if (asFrame.type === 'chunk') {
                const chunk = asRecord(asFrame.chunk)
                const chunkText = extractChunkText(chunk)
                if (chunkText && chunk.type === 'text-delta') {
                  if (tracker.clearRetry()) emit({ type: 'retry', retry: null })
                  emit({ type: 'delta', textDelta: chunkText })
                } else if (chunkText && chunk.type === 'reasoning-delta') {
                  if (tracker.clearRetry()) emit({ type: 'retry', retry: null })
                  emit({ type: 'delta', reasoningDelta: chunkText })
                }
              } else if (asFrame.type === 'end') {
                if (asRecord(asFrame.outcome).kind === 'abandoned') emit({ type: 'delta', reset: true })
              }
            } else if (frame.type === 'projection') {
              if (frame.key === 'inbox') {
                const prevStatus = tracker.status
                tracker.projection('inbox', frame.value)
                if (tracker.status !== prevStatus) emit({ type: 'status', status: tracker.status })
                emit({ type: 'queue', items: normalizeInboxQueue(frame.value) })
              } else if (frame.key === 'userQuestions') {
                this.syncHarnessUserQuestions(targetKey, streamToken, frame.value)
                publishInteractions()
              } else if (frame.key === 'title' && typeof frame.value === 'string' && frame.value.trim()) {
                emit({ type: 'projection', key: 'title', value: frame.value.trim() })
              } else if (frame.key === 'contextPressure') {
                if (frame.value === null) emit({ type: 'usage', contextPressure: null })
                else {
                  const cp = parseContextPressure(frame.value)
                  if (cp) emit({ type: 'usage', contextPressure: cp })
                }
              } else if (frame.key === 'tokenUsage') {
                const tu = parseTokenUsage(frame.value)
                if (tu) emit({ type: 'usage', tokenUsage: tu })
              }
            }
          }
        } finally {
          eventsStop.abort()
          await Promise.allSettled([iterator.return?.(), eventsLoop])
          this.clearAgentInteractionsByToken(streamToken)
        }
        return
      }

      const { acp, nativeId, workspacePath } = await this.verifyAcpWorkspace(remote, target, active)
      const targetKey = agentTargetKey(target)
      const streamToken = Symbol('acp-agent-stream')
      const streamStop = new AbortController()
      const streamSignal = AbortSignal.any([active, streamStop.signal])
      let snapshotSent = false
      let currentStatus: State = 'idle'
      let nextSeq = 0
      let turnGen = 0
      const activeToolCalls = new Set<string>()
      const toolCallInfo = new Map<string, { name: string; args?: unknown }>()
      const buffered: unknown[] = []
      const setStatus = (next: State) => {
        if (currentStatus === next) return
        if (next === 'running' || next === 'needs_user_input') turnGen += 1
        currentStatus = next
        emit({ type: 'status', status: next })
      }
      const handleAcpFrame = (rawFrame: unknown) => {
        if (streamSignal.aborted) return
        const outer = asRecord(rawFrame)
        const inner = asRecord(outer.frame)
        const method = inner.method
        const params = asRecord(inner.params)
        if (method === 'session/request_permission' || method === 'cursor/ask_question' || method === 'cursor/create_plan') {
          setStatus('needs_user_input')
          const requestHandle = typeof params.requestHandle === 'string' && params.requestHandle ? params.requestHandle : undefined
          if (requestHandle) {
            if (method === 'cursor/ask_question' && Array.isArray(params.questions) && params.questions.length > 0) {
              const questions = normalizeQuestionFields(params.questions, typeof params.title === 'string' ? params.title : undefined)
              const requiresNative = isCuaConsentQuestion(questions)
              this.setAgentInteraction(targetKey, {
                targetKey,
                source: 'acp',
                acpMethod: method,
                streamToken,
                item: {
                  id: requestHandle,
                  kind: 'question',
                  requestHandle,
                  questions,
                  state: 'open',
                  ...(requiresNative ? { requiresNative: true } : {}),
                },
              })
            } else {
              const toolCall = asRecord(params.toolCall)
              const toolName = method === 'cursor/create_plan'
                ? (typeof params.name === 'string' && params.name ? params.name : 'plan')
                : method === 'cursor/ask_question'
                  ? (typeof params.title === 'string' && params.title ? params.title : 'question')
                  : (typeof params.toolName === 'string' && params.toolName
                    ? params.toolName
                    : typeof toolCall.title === 'string' && toolCall.title ? toolCall.title : 'permission')
              const rawArgs = toolCall.rawInput ?? params.parameters ?? params.rawInput
              const summary = method === 'cursor/create_plan'
                ? (typeof params.overview === 'string' ? params.overview : typeof params.plan === 'string' ? params.plan : undefined)
                : summarizeArgs(toolName, rawArgs)
              const argsText = method === 'cursor/create_plan'
                ? (typeof params.plan === 'string' ? params.plan.slice(0, 8192) : undefined)
                : formatJsonValue(rawArgs).slice(0, 8192)
              const reason = typeof params.reason === 'string' && params.reason
                ? params.reason.slice(0, 2000)
                : typeof asRecord(toolCall.rawInput).message === 'string'
                  ? String(asRecord(toolCall.rawInput).message).slice(0, 2000)
                  : undefined
              this.setAgentInteraction(targetKey, {
                targetKey,
                source: 'acp',
                acpMethod: method,
                streamToken,
                item: {
                  id: requestHandle,
                  kind: 'approval',
                  requestHandle,
                  toolName,
                  ...(summary ? { summary } : {}),
                  ...(argsText ? { argsText } : {}),
                  ...(reason ? { reason } : {}),
                },
              })
            }
            emit({ type: 'interactions', items: this.collectAgentInteractions(targetKey) })
          }
          return
        }
        if (method !== 'session/update') return
        const update = asRecord(params.update && typeof params.update === 'object' ? params.update : params)
        const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate
          : typeof update.type === 'string' ? update.type : ''
        if (kind === 'session_info_update') {
          if (typeof update.title === 'string' && update.title.trim()) {
            emit({ type: 'projection', key: 'title', value: update.title.trim() })
          }
          return
        }
        if (kind === 'usage_update') {
          const cp = parseContextPressure(update)
          if (cp) emit({ type: 'usage', contextPressure: cp })
          return
        }
        if (kind === 'cursor/update_todos' || kind === 'plan') {
          const todos = normalizeTodoItems(update.todos ?? update.entries ?? update.items)
          if (todos !== undefined) emit({ type: 'todos', items: todos })
          return
        }
        if (kind === 'agent_message_chunk' || kind === 'agent_message') {
          const text = extractAcpUpdateText(update)
          if (text) {
            setStatus('running')
            emit({ type: 'delta', textDelta: text })
          }
          return
        }
        if (kind === 'agent_thought_chunk' || kind === 'agent_thought') {
          const text = extractAcpUpdateText(update)
          if (text) {
            setStatus('running')
            emit({ type: 'delta', reasoningDelta: text })
          }
          return
        }
        if (kind === 'tool_call' || kind === 'tool_call_update') {
          const statusStr = typeof update.status === 'string' ? update.status : ''
          const terminal = statusStr === 'completed' || statusStr === 'failed'
          if (kind === 'tool_call_update' && !terminal && statusStr !== 'in_progress' && statusStr !== 'pending') {
            return
          }
          setStatus('running')
          const callId = typeof update.toolCallId === 'string' && update.toolCallId
            ? update.toolCallId
            : typeof update.callId === 'string' && update.callId ? update.callId : undefined
          const prev = callId ? toolCallInfo.get(callId) : undefined
          const toolName = typeof update.title === 'string' && update.title
            ? update.title
            : typeof update.toolName === 'string' && update.toolName
              ? update.toolName
              : typeof update.name === 'string' && update.name
                ? update.name
                : prev?.name ?? 'tool'
          const args = update.parameters !== undefined
            ? update.parameters
            : update.rawInput !== undefined ? update.rawInput : prev?.args
          if (callId) toolCallInfo.set(callId, { name: toolName, ...(args !== undefined ? { args } : {}) })
          if (!terminal) {
            if (callId && activeToolCalls.has(callId)) return
            const rec = formatStreamRecord({
              type: 'event',
              event: {
                seq: nextSeq++,
                type: 'tool/call',
                data: {
                  ...(callId ? { callId, toolCallId: callId } : {}),
                  name: toolName,
                  toolName,
                  ...(args !== undefined ? { arguments: args } : {}),
                  status: 'running',
                },
              },
            })
            if (rec) emit({ type: 'record', record: rec })
            if (callId) activeToolCalls.add(callId)
            return
          }
          if (callId && !activeToolCalls.has(callId)) {
            const callRec = formatStreamRecord({
              type: 'event',
              event: {
                seq: nextSeq++,
                type: 'tool/call',
                data: {
                  callId,
                  toolCallId: callId,
                  name: toolName,
                  toolName,
                  ...(args !== undefined ? { arguments: args } : {}),
                  status: statusStr === 'failed' ? 'failed' : 'finished',
                },
              },
            })
            if (callRec) emit({ type: 'record', record: callRec })
          }
          const hasTerminalOutput = typeof asRecord(asRecord(update._meta).terminal_output).data === 'string'
          const rec = formatStreamRecord({
            type: 'event',
            event: {
              seq: nextSeq++,
              type: 'tool/result',
              data: {
                ...(callId ? { callId, toolCallId: callId } : {}),
                name: toolName,
                toolName,
                isError: statusStr === 'failed',
                ...(update.content !== undefined ? { content: update.content } : {}),
                ...(update.rawOutput !== undefined ? { rawOutput: update.rawOutput } : {}),
                ...(hasTerminalOutput ? { _meta: update._meta } : {}),
              },
            },
          })
          if (rec) emit({ type: 'record', record: rec })
          if (callId) {
            activeToolCalls.delete(callId)
            toolCallInfo.delete(callId)
          }
          return
        }
        if (kind === 'prompt_completed' || kind === 'prompt_failed') {
          activeToolCalls.clear()
          toolCallInfo.clear()
          this.clearAgentInteractionsByToken(streamToken)
          emit({ type: 'interactions', items: this.collectAgentInteractions(targetKey) })
          const myGen = ++turnGen
          emit({ type: 'delta', reset: true })
          const seq = nextSeq++
          const turnEnd = formatStreamRecord({
            type: 'event',
            event: {
              seq,
              type: 'turn/end',
              data: { reason: kind === 'prompt_failed' ? 'error' : 'completed' },
            },
          })
          if (turnEnd) emit({ type: 'record', record: turnEnd })
          setStatus(kind === 'prompt_failed' ? 'failed' : 'idle')
          void acp.transferCall('dsh/sessionHistory', {
            backend: target.backend,
            workspacePath,
            sessionId: target.sessionId,
            maxMessages: AGENT_HISTORY_DEFAULT_MESSAGES,
          }, streamSignal).then(historyRaw => {
            if (streamSignal.aborted || myGen !== turnGen || currentStatus === 'running') return
            const snap = buildAcpSnapshot(historyRaw)
            nextSeq = Math.max(nextSeq, maxSeqOfHistoryLines(snap.records) + 1)
            emit({ type: 'snapshot', status: currentStatus, records: snap.records, nextCursor: snap.nextCursor })
          }).catch(() => undefined)
        }
      }

      const isNewActivityFrame = (rawFrame: unknown): boolean => {
        const inner = asRecord(asRecord(rawFrame).frame)
        const method = inner.method
        if (method === 'session/request_permission' || method === 'cursor/ask_question' || method === 'cursor/create_plan') return true
        if (method !== 'session/update') return false
        const params = asRecord(inner.params)
        const update = asRecord(params.update && typeof params.update === 'object' ? params.update : params)
        const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate
          : typeof update.type === 'string' ? update.type : ''
        return kind === 'agent_message_chunk'
          || kind === 'agent_message'
          || kind === 'agent_thought_chunk'
          || kind === 'agent_thought'
          || kind === 'tool_call'
      }

      const stream = await acp.openStream(
        nativeId,
        frame => {
          if (!snapshotSent) {
            if (buffered.length < 256) buffered.push(frame)
            return
          }
          handleAcpFrame(frame)
        },
        () => { streamStop.abort() },
        streamSignal,
      )
      try {
        const [historyRaw, statusRaw] = await Promise.all([
          acp.transferCall('dsh/sessionHistory', {
            backend: target.backend,
            workspacePath,
            sessionId: target.sessionId,
            maxMessages: AGENT_HISTORY_DEFAULT_MESSAGES,
          }, streamSignal),
          acp.call('dsh/sessionStatus', {
            backend: target.backend,
            workspacePath,
            sessionId: nativeId,
          }, streamSignal),
        ])
        const snap = buildAcpSnapshot(historyRaw)
        const historyObj = asRecord(historyRaw)
        const rawState = asRecord(statusRaw).status
        currentStatus = rawState === 'running' || rawState === 'needs_user_input' || rawState === 'idle' ? rawState : 'idle'
        nextSeq = maxSeqOfHistoryLines(snap.records) + 1
        emit({ type: 'snapshot', status: currentStatus, records: snap.records, nextCursor: snap.nextCursor })
        const initPressure = parseContextPressure(historyObj.contextUsage ?? historyObj.contextPressure)
        if (initPressure) emit({ type: 'usage', contextPressure: initPressure })
        const initTodos = normalizeTodoItems(historyObj.todos)
        if (initTodos && initTodos.length > 0) emit({ type: 'todos', items: initTodos })
        snapshotSent = true
        let replayRest = currentStatus === 'running'
        for (const frame of buffered.splice(0)) {
          if (!replayRest && isNewActivityFrame(frame)) replayRest = true
          if (replayRest) handleAcpFrame(frame)
        }
        if (!streamSignal.aborted) {
          await new Promise<void>(resolve => {
            streamSignal.addEventListener('abort', () => resolve(), { once: true })
          })
        }
      } finally {
        this.clearAgentInteractionsByToken(streamToken)
        if (!streamSignal.aborted) emit({ type: 'interactions', items: this.collectAgentInteractions(targetKey) })
        await stream.close().catch(() => undefined)
      }
    })
  }

  private clearTrackedQuestionTimeout(entry: TrackedAgentInteraction): void {
    entry.timeoutStop?.abort()
    entry.timeoutStop = undefined
    entry.timeoutId = undefined
    const { deadline: _deadline, canHoldTimeout: _canHold, ...rest } = entry.item
    entry.item = rest
  }

  private deleteAgentInteraction(key: string): boolean {
    const existing = this.agentInteractions.get(key)
    if (!existing) return false
    existing.timeoutStop?.abort()
    existing.timeoutStop = undefined
    return this.agentInteractions.delete(key)
  }

  private clearAllAgentInteractions(): void {
    for (const entry of this.agentInteractions.values()) {
      entry.timeoutStop?.abort()
      entry.timeoutStop = undefined
    }
    this.agentInteractions.clear()
  }

  private setAgentInteraction(targetKey: string, entry: TrackedAgentInteraction): void {
    const key = `${targetKey}\0${entry.item.id}`
    const prev = this.agentInteractions.get(key)
    if (prev && prev !== entry) {
      prev.timeoutStop?.abort()
      prev.timeoutStop = undefined
    }
    if (this.agentInteractions.size >= 256 && !prev) {
      const oldest = this.agentInteractions.keys().next().value
      if (oldest !== undefined) this.deleteAgentInteraction(oldest)
    }
    this.agentInteractions.set(key, entry)
  }

  private clearAgentInteractionsByToken(token: symbol): void {
    for (const [k, entry] of this.agentInteractions) {
      if (entry.streamToken === token) this.deleteAgentInteraction(k)
    }
  }

  private runAgentInteractionOp(
    scopedOperationId: string,
    fingerprint: string,
    work: (markDispatched: () => void) => Promise<InteractionSubmitResult>,
  ): Promise<InteractionSubmitResult> {
    const existing = this.agentInteractionOps.get(scopedOperationId)
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return Promise.resolve({ status: 'rejected', reason: 'OPERATION_ID_CONFLICT' })
      }
      return existing.pending
    }
    // No eviction: dropping an old key would allow an uncertain interaction to replay.
    if (this.agentInteractionOps.size >= 1024) {
      return Promise.resolve({ status: 'rejected', reason: 'OPERATION_RECEIPT_LIMIT' })
    }
    let dispatched = false
    const markDispatched = () => { dispatched = true }
    const entry: { fingerprint: string; pending: Promise<InteractionSubmitResult> } = {
      fingerprint,
      pending: undefined!,
    }
    const pending = Promise.resolve().then(() => work(markDispatched)).catch((error: unknown): InteractionSubmitResult => {
      if (!dispatched) {
        if (this.agentInteractionOps.get(scopedOperationId) === entry) {
          this.agentInteractionOps.delete(scopedOperationId)
        }
        throw error
      }
      return { status: 'unknown' }
    })
    entry.pending = pending
    this.agentInteractionOps.set(scopedOperationId, entry)
    pending.catch(() => undefined)
    return pending
  }

  private syncHarnessUserQuestions(targetKey: string, streamToken: symbol, raw: unknown): void {
    const items = extractHarnessUserQuestions(raw)
    const activeIds = new Set(items.map(item => item.id))
    for (const [k, entry] of this.agentInteractions) {
      if (entry.targetKey === targetKey && entry.source === 'harness-question' && !activeIds.has(entry.item.id)) {
        this.deleteAgentInteraction(k)
      }
    }
    for (const item of items) {
      const existing = this.agentInteractions.get(`${targetKey}\0${item.id}`)
      if (existing && existing.source === 'harness-event') continue
      this.setAgentInteraction(targetKey, {
        targetKey,
        source: 'harness-question',
        streamToken,
        callId: item.id,
        item,
      })
    }
  }

  private collectAgentInteractions(targetKey: string): PendingInteraction[] {
    const live: TrackedAgentInteraction[] = []
    const liveCallIds = new Set<string>()
    const durable: TrackedAgentInteraction[] = []
    for (const entry of this.agentInteractions.values()) {
      if (entry.targetKey !== targetKey) continue
      if (entry.source === 'harness-question') durable.push(entry)
      else {
        live.push(entry)
        if (entry.callId) liveCallIds.add(entry.callId)
      }
    }
    const items = live.map(e => e.item)
    for (const entry of durable) {
      if (!liveCallIds.has(entry.item.id)) items.push(entry.item)
    }
    return items
  }

  async getAgentPendingInteractions(
    target: SessionTarget,
    signal: AbortSignal,
  ): Promise<{ items: PendingInteraction[] }> {
    return this.withToolRemote(target.hostId, signal, async (remote, active) => {
      const targetKey = agentTargetKey(target)
      if (target.backend === 'codex') {
        await this.verifyCodexWorkspace(remote, target.hostId, target.workspaceId, target.sessionId, active)
        return { items: this.collectAgentInteractions(targetKey) }
      }
      if (target.backend !== 'harness') {
        await this.verifyAcpWorkspace(remote, target, active)
        return { items: this.collectAgentInteractions(targetKey) }
      }
      if (!remote.features.remoteGateway) {
        throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose the remote gateway.')
      }
      const gateway = new RemoteTypertGateway(remote.client)
      await this.verifyHarnessWorkspaceSession(gateway, target.workspaceId, target.sessionId, active)
      let snapshotQuestions: PendingInteraction[] = []
      try {
        const stop = new AbortController()
        const snapSignal = AbortSignal.any([active, stop.signal])
        const source = await gateway.open('session/follow', {
          args: { request: { address: { kind: 'session', sessionId: target.sessionId }, maxMessages: 1 } },
        }, snapSignal)
        const iterator = source[Symbol.asyncIterator]()
        try {
          const first = await iterator.next()
          if (!first.done && asRecord(first.value).type === 'snapshot') {
            const values = asRecord(asRecord(first.value).projections).values
            const projValues = asRecord(values)
            if (Object.hasOwn(projValues, 'userQuestions')) {
              snapshotQuestions = extractHarnessUserQuestions(projValues.userQuestions)
            }
          }
        } finally {
          stop.abort()
          await iterator.return?.().catch(() => undefined)
        }
      } catch {
        // Return any live tracked interactions if snapshot probe fails.
      }
      const items = this.collectAgentInteractions(targetKey)
      const knownIds = new Set(items.map(item => item.id))
      const liveCallIds = new Set<string>()
      for (const entry of this.agentInteractions.values()) {
        if (entry.targetKey === targetKey && entry.callId) liveCallIds.add(entry.callId)
      }
      for (const q of snapshotQuestions) {
        if (!knownIds.has(q.id) && !liveCallIds.has(q.id)) items.push(q)
      }
      return { items }
    })
  }

  respondAgentApproval(
    target: SessionTarget,
    requestHandle: string,
    decision: ApprovalDecision,
    scopedOperationId: string,
    signal: AbortSignal,
  ): Promise<InteractionSubmitResult> {
    const fingerprint = hashAgentScope('sha256').update(JSON.stringify([
      'approval',
      target.hostId,
      target.backend,
      target.workspaceId,
      target.sessionId,
      requestHandle,
      decision,
    ])).digest('hex')
    return this.runAgentInteractionOp(scopedOperationId, fingerprint, markDispatched =>
      this.withToolRemote(target.hostId, signal, async (remote, active) => {
        const targetKey = agentTargetKey(target)
        const tracked = this.agentInteractions.get(`${targetKey}\0${requestHandle}`)
        if (tracked?.item.requiresNative) {
          return { status: 'rejected', reason: 'REQUIRES_NATIVE' }
        }
        if (target.backend === 'codex') {
          const { codex } = await this.verifyCodexWorkspace(remote, target.hostId, target.workspaceId, target.sessionId, active)
          if (!tracked || tracked.source !== 'codex') {
            return { status: 'expired' }
          }
          const codexDecision = decision === 'allow-once' ? 'accept' : decision === 'reject-once' ? 'decline' : 'cancel'
          active.throwIfAborted()
          markDispatched()
          try {
            await codex.respond(requestHandle, codexDecision, active)
            this.deleteAgentInteraction(`${targetKey}\0${requestHandle}`)
            return { status: 'accepted' }
          } catch (error) {
            if (active.aborted) return { status: 'unknown' }
            const code = remoteRpcErrorCode(error)
            if (code === 'CODEX_APPROVAL_NOT_FOUND') {
              this.deleteAgentInteraction(`${targetKey}\0${requestHandle}`)
              return { status: 'expired' }
            }
            if (code === 'INVALID_MESSAGE' || code === 'METHOD_NOT_ALLOWED') {
              return { status: 'rejected', reason: 'APPROVAL_REJECTED' }
            }
            return { status: 'unknown' }
          }
        }
        if (target.backend !== 'harness') {
          const { acp } = await this.verifyAcpWorkspace(remote, target, active)
          active.throwIfAborted()
          markDispatched()
          try {
            await acp.respond(requestHandle, decision, undefined, active)
            this.deleteAgentInteraction(`${targetKey}\0${requestHandle}`)
            return { status: 'accepted' }
          } catch (error) {
            if (active.aborted) return { status: 'unknown' }
            const code = remoteRpcErrorCode(error)
            if (code === 'CURSOR_APPROVAL_NOT_FOUND') {
              this.deleteAgentInteraction(`${targetKey}\0${requestHandle}`)
              return { status: 'expired' }
            }
            if (code === 'INVALID_MESSAGE' || code === 'REQUEST_CONFLICT' || code === 'METHOD_NOT_ALLOWED') {
              return { status: 'rejected', reason: 'APPROVAL_REJECTED' }
            }
            return { status: 'unknown' }
          }
        }
        if (!remote.features.remoteGateway) {
          throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose the remote gateway.')
        }
        const gateway = new RemoteTypertGateway(remote.client)
        await this.verifyHarnessWorkspaceSession(gateway, target.workspaceId, target.sessionId, active)
        if (!tracked || tracked.source !== 'harness-event' || !tracked.eventClientId) {
          return { status: 'expired' }
        }
        active.throwIfAborted()
        markDispatched()
        try {
          const targetGateway = tracked.gateway ?? gateway
          const res = await targetGateway.dispatch('$events/result', {
            args: {
              clientId: tracked.eventClientId,
              eventId: requestHandle,
              outcome: { kind: 'result', value: decision === 'allow-once' ? 'allowed-once' : 'rejected' },
            },
          }, active)
          if (res.ok) {
            this.deleteAgentInteraction(`${targetKey}\0${requestHandle}`)
            return { status: 'accepted' }
          }
          const code = res.error.code.toLowerCase()
          if (code.includes('not-found') || code.includes('expired') || code.includes('settled')) {
            this.deleteAgentInteraction(`${targetKey}\0${requestHandle}`)
            return { status: 'expired' }
          }
          return { status: 'rejected', reason: 'APPROVAL_REJECTED' }
        } catch {
          return { status: 'unknown' }
        }
      }))
  }

  answerAgentQuestion(
    target: SessionTarget,
    requestId: string,
    answers: QuestionAnswer[],
    scopedOperationId: string,
    signal: AbortSignal,
  ): Promise<InteractionSubmitResult> {
    if (target.backend === 'codex') {
      return Promise.reject(new ClientModeError('INVALID_MESSAGE', 'CodeX sessions do not support ask_user_question.'))
    }
    if (isCuaConsentQuestion(answers)) {
      return Promise.resolve({ status: 'rejected', reason: 'REQUIRES_NATIVE' })
    }
    const fingerprint = hashAgentScope('sha256').update(JSON.stringify([
      'question',
      target.hostId,
      target.backend,
      target.workspaceId,
      target.sessionId,
      requestId,
      answers,
    ])).digest('hex')
    return this.runAgentInteractionOp(scopedOperationId, fingerprint, markDispatched =>
      this.withToolRemote(target.hostId, signal, async (remote, active) => {
        const targetKey = agentTargetKey(target)
        const tracked = this.agentInteractions.get(`${targetKey}\0${requestId}`)
        if (tracked?.item.requiresNative) {
          return { status: 'rejected', reason: 'REQUIRES_NATIVE' }
        }
        if (target.backend !== 'harness') {
          const { acp } = await this.verifyAcpWorkspace(remote, target, active)
          active.throwIfAborted()
          markDispatched()
          try {
            await acp.respond(requestId, 'allow-once', { answers }, active)
            this.deleteAgentInteraction(`${targetKey}\0${requestId}`)
            return { status: 'accepted' }
          } catch (error) {
            if (active.aborted) return { status: 'unknown' }
            const code = remoteRpcErrorCode(error)
            if (code === 'CURSOR_APPROVAL_NOT_FOUND') {
              this.deleteAgentInteraction(`${targetKey}\0${requestId}`)
              return { status: 'expired' }
            }
            if (code === 'INVALID_MESSAGE' || code === 'REQUEST_CONFLICT' || code === 'METHOD_NOT_ALLOWED') {
              return { status: 'rejected', reason: 'QUESTION_REJECTED' }
            }
            return { status: 'unknown' }
          }
        }
        if (!remote.features.remoteGateway) {
          throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not expose the remote gateway.')
        }
        const gateway = new RemoteTypertGateway(remote.client)
        await this.verifyHarnessWorkspaceSession(gateway, target.workspaceId, target.sessionId, active)
        if (tracked?.source === 'harness-event' && tracked.item.state !== 'continued') {
          if (tracked.eventClientId) {
            active.throwIfAborted()
            markDispatched()
            try {
              const targetGateway = tracked.gateway ?? gateway
              const res = await targetGateway.dispatch('$events/result', {
                args: {
                  clientId: tracked.eventClientId,
                  eventId: requestId,
                  outcome: { kind: 'result', value: { answers } },
                },
              }, active)
              if (res.ok) {
                this.deleteAgentInteraction(`${targetKey}\0${requestId}`)
                return { status: 'accepted' }
              }
              const code = res.error.code.toLowerCase()
              if (code.includes('not-found') || code.includes('expired') || code.includes('settled')) {
                this.deleteAgentInteraction(`${targetKey}\0${requestId}`)
                return { status: 'expired' }
              }
              return { status: 'rejected', reason: 'QUESTION_REJECTED' }
            } catch {
              return { status: 'unknown' }
            }
          }
          // Never pass a live eventId as callId to userQuestions/answer when callId is absent.
          if (!tracked.callId) {
            return { status: 'expired' }
          }
        }
        active.throwIfAborted()
        markDispatched()
        try {
          const res = await gateway.dispatch('userQuestions/answer', {
            args: {
              agentId: target.sessionId,
              callId: tracked?.callId ?? requestId,
              answer: { answers },
            },
          }, active)
          if (!res.ok) {
            return { status: 'rejected', reason: 'QUESTION_REJECTED' }
          }
          if (res.value === true || asRecord(res.value).value === true) {
            this.deleteAgentInteraction(`${targetKey}\0${requestId}`)
            return { status: 'accepted' }
          }
          if (res.value === false || asRecord(res.value).value === false) {
            this.deleteAgentInteraction(`${targetKey}\0${requestId}`)
            return { status: 'expired' }
          }
          return { status: 'unknown' }
        } catch {
          return { status: 'unknown' }
        }
      }))
  }

  async holdAgentQuestionTimeout(
    target: SessionTarget,
    requestId: string,
    signal: AbortSignal,
  ): Promise<{ held: boolean }> {
    if (target.backend !== 'harness') return { held: false }
    const key = `${agentTargetKey(target)}\0${requestId}`
    const tracked = this.agentInteractions.get(key)
    if (
      !tracked
      || tracked.source !== 'harness-event'
      || tracked.item.kind !== 'question'
      || tracked.item.requiresNative
      || !tracked.timeoutId
      || !tracked.gateway
      || tracked.holdingTimeout
    ) {
      return { held: false }
    }
    const timeoutId = tracked.timeoutId
    const timeoutStop = tracked.timeoutStop
    const active = timeoutStop ? AbortSignal.any([signal, timeoutStop.signal]) : signal
    tracked.holdingTimeout = true
    try {
      const res = await tracked.gateway.dispatch('userQuestions/holdTimeout', {
        args: { agentId: target.sessionId, id: timeoutId },
      }, active)
      if (res.ok && res.value === true && this.agentInteractions.get(key) === tracked && tracked.timeoutId === timeoutId) {
        this.clearTrackedQuestionTimeout(tracked)
        return { held: true }
      }
      return { held: false }
    } catch {
      return { held: false }
    } finally {
      tracked.holdingTimeout = false
    }
  }

  private async selectCodexWorkspace(remote: ConnectedRemote, workspaceId: string, generation: number,
    signal?: AbortSignal, borrowed = false, assertAuthority?: () => void, requiredSessionId?: string): Promise<Record<string, unknown>> {
    const assertCurrent = (): void => {
      signal?.throwIfAborted()
      assertAuthority?.()
      if (this.closed || (!borrowed && this.connected !== remote) || this.codexOpenGeneration !== generation) {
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
    const virtual = CodexVirtualHarness.remote(remote.client, {
      deviceId: remote.target.deviceId,
      name: remote.target.name,
    }, harnessSessionGeneration(this.host?.localHarnessVersion?.()), this.remoteTypertGateway(remote), this.codexHistoryCache(remote.target.deviceId))
    try {
      let workspace: CodexVirtualWorkspaceView
      try {
        workspace = await virtual.selectWorkspace(workspaceId, signal)
      } catch {
        assertCurrent()
        throw new ClientModeError('WORKSPACE_NOT_FOUND', 'The selected CodeX workspace is no longer available.')
      }
      assertCurrent()
      const selectionKey = JSON.stringify([remote.target.deviceId, workspaceId])
      const currentSessionId = this.codexVirtualSelection?.targetDeviceId === remote.target.deviceId
        ? this.codexVirtual?.openedSessions.get(workspaceId) : undefined
      const preferredSessionId = await virtual.preferredSessionId(
        signal,
        requiredSessionId ?? currentSessionId ?? this.codexOpenedSessions.get(selectionKey),
      )
      assertCurrent()
      if (requiredSessionId !== undefined && (preferredSessionId !== requiredSessionId || workspace.workspaceId !== workspaceId)) {
        throw new ClientModeError('SESSION_NOT_FOUND', 'Session unavailable.')
      }
      if (borrowed) {
        await this.ensureConnected(
          remote.target.deviceId,
          signal,
          () => { assertAuthority?.(); return this.codexOpenGeneration === generation },
          remote,
        )
        borrowed = false
        assertCurrent()
      }
      await this.closeCodexVirtual(false)
      assertCurrent()
      await this.closeCursorVirtual()
      assertCurrent()
      this.codexVirtual = virtual
      this.codexVirtualSelection = { targetDeviceId: remote.target.deviceId, workspaceId }
      this.selectCodexTarget(virtual, remote)
      this.pendingWorkspaceSelection = {
        targetDeviceId: remote.target.deviceId,
        workspaceId,
        backend: 'codex',
        ...(requiredSessionId === undefined ? {} : { exact: true }),
        ...(preferredSessionId === undefined ? {} : { sessionId: preferredSessionId }),
      }
      this.logger.info('CodeX virtual workspace opened', { targetDeviceId: shortId(remote.target.deviceId) })
      return { ...this.status(), workspace }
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
    const remote = await this.ensureConnected(targetDeviceId, signal)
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
    this.assertRemoteCurrent(remote, signal)
    if (typeof project.id !== 'string' || project.id.length === 0) {
      throw new ClientModeError('INVALID_MESSAGE', 'The Host returned an invalid CodeX project.')
    }
    return this.openCodexWorkspace(targetDeviceId, codexProjectWorkspaceId(project.id), signal)
  }

  async listCursorWorkspaces(targetDeviceId: string, signal?: AbortSignal, backend = 'cursor'): Promise<AcpVirtualWorkspaceView[]> {
    const remote = await this.ensureConnected(targetDeviceId, signal)
    await this.refreshRemoteFeatures(remote)
    if (!hasAcpFeature(remote.features, backend)) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', `The selected Host does not provide ${backend} workspaces.`)
    }
    if (this.cursorVirtual !== undefined && this.connected?.target.deviceId === targetDeviceId && this.acpVirtualBackend === backend) {
      return this.cursorVirtual.workspaces()
    }
    const acpClient = new AgentAcpClient(remote.client)
    const workspaces = await discoverAcpVirtualWorkspaces(acpClient, backend, signal)
    return workspaces
  }

  async openCursorWorkspace(
    targetDeviceId: string,
    workspaceId: string,
    signal?: AbortSignal,
    backend = 'cursor',
  ): Promise<Record<string, unknown>> {
    return this.selectAcpWorkspace(await this.ensureConnected(targetDeviceId, signal), workspaceId, signal, backend)
  }

  private async selectAcpWorkspace(remote: ConnectedRemote, workspaceId: string, signal: AbortSignal | undefined,
    backend: string, requiredSessionId?: string, assertAuthority?: () => void): Promise<Record<string, unknown>> {
    await this.refreshRemoteFeatures(remote)
    if (!hasAcpFeature(remote.features, backend)) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', `The selected Host does not provide ${backend} workspaces.`)
    }
    this.assertLocalHarnessCarrierAvailable()
    if (requiredSessionId !== undefined) {
      if (!signal) throw new ClientModeError('CANCELLED', 'Missing selection lifetime.')
      const scoped = await RemoteAcpToolWorkspace.open(remote, { backend, workspaceId }, signal)
      await scoped.status(requiredSessionId)
      signal.throwIfAborted()
    }
    const virtual = AcpVirtualHarness.remote(
      remote.client,
      {
        deviceId: remote.target.deviceId,
        name: remote.target.name,
      },
      backend,
      remoteAcpCapabilities(remote.features),
      this.remoteTypertGateway(remote),
      this.acpHistoryCache(remote.target.deviceId, backend),
    )
    let workspace: AcpVirtualWorkspaceView
    try {
      try {
        workspace = requiredSessionId === undefined
          ? await virtual.selectWorkspace(workspaceId)
          : virtual.selectVerifiedSession(workspaceId, requiredSessionId)
      } catch {
        signal?.throwIfAborted()
        throw new ClientModeError('WORKSPACE_NOT_FOUND', `The selected ${backend} workspace is no longer available.`)
      }
      const selectionKey = JSON.stringify([remote.target.deviceId, backend, workspace.workspaceId])
      const currentSessionId = this.cursorVirtualSelection?.targetDeviceId === remote.target.deviceId
        && this.cursorVirtualSelection.backend === backend ? this.cursorVirtual?.openedSessions.get(workspaceId) : undefined
      const rememberedSessionId = requiredSessionId ?? currentSessionId ?? this.acpOpenedSessions.get(selectionKey)
      const preferredSessionId = rememberedSessionId === undefined
        ? await virtual.preferredSessionId()
        : await virtual.preferredSessionId(rememberedSessionId)
      if (requiredSessionId !== undefined) {
        if (preferredSessionId !== requiredSessionId || workspace.workspaceId !== workspaceId) {
          throw new ClientModeError('SESSION_NOT_FOUND', 'Session unavailable.')
        }
        assertAuthority?.()
        await this.ensureConnected(
          remote.target.deviceId,
          signal,
          () => { assertAuthority?.(); return true },
          remote,
        )
      }
      assertAuthority?.()
      this.assertRemoteCurrent(remote, signal)
      await this.closeCodexVirtual()
      assertAuthority?.()
      this.assertRemoteCurrent(remote, signal)
      await this.closeCursorVirtual()
      assertAuthority?.()
      this.assertRemoteCurrent(remote, signal)
      this.cursorVirtual = virtual
      this.cursorVirtualSelection = { targetDeviceId: remote.target.deviceId, workspaceId: workspace.workspaceId, backend }
      this.acpVirtualBackend = backend
      this.selectCursorTarget(virtual, remote)
      this.pendingWorkspaceSelection = {
        targetDeviceId: remote.target.deviceId,
        workspaceId: workspace.workspaceId,
        backend,
        ...(requiredSessionId === undefined ? {} : { exact: true }),
        ...(preferredSessionId === undefined ? {} : { sessionId: preferredSessionId }),
      }
    } catch (error) {
      await virtual.close()
      throw error
    }
    this.logger.info(`${backend} virtual workspace opened`, { targetDeviceId: shortId(remote.target.deviceId) })
    return { ...this.status(), workspace }
  }

  async createCursorWorkspace(
    targetDeviceId: string,
    path: string,
    signal?: AbortSignal,
    backend = 'cursor',
  ): Promise<Record<string, unknown>> {
    const trimmedPath = path.trim()
    if (trimmedPath === '') throw new ClientModeError('INVALID_MESSAGE', `A ${backend} project directory is required.`)
    const remote = await this.ensureConnected(targetDeviceId, signal)
    await this.refreshRemoteFeatures(remote)
    if (!hasAcpFeature(remote.features, backend)) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', `The selected Host does not provide ${backend} workspaces.`)
    }
    this.assertLocalHarnessCarrierAvailable()
    const virtual = AcpVirtualHarness.remote(
      remote.client,
      {
        deviceId: remote.target.deviceId,
        name: remote.target.name,
      },
      backend,
      remoteAcpCapabilities(remote.features),
      this.remoteTypertGateway(remote),
      this.acpHistoryCache(remote.target.deviceId, backend),
    )
    try {
      const workspace = await virtual.selectOrCreateWorkspace(trimmedPath)
      this.assertRemoteCurrent(remote, signal)
      await this.closeCodexVirtual()
      this.assertRemoteCurrent(remote, signal)
      await this.closeCursorVirtual()
      this.assertRemoteCurrent(remote, signal)
      this.cursorVirtual = virtual
      this.cursorVirtualSelection = { targetDeviceId: remote.target.deviceId, workspaceId: workspace.workspaceId, backend }
      this.acpVirtualBackend = backend
      this.selectCursorTarget(virtual, remote)
      this.pendingWorkspaceSelection = {
        targetDeviceId: remote.target.deviceId,
        workspaceId: workspace.workspaceId,
        backend,
      }
      this.logger.info(`${backend} virtual workspace created`, { targetDeviceId: shortId(remote.target.deviceId) })
      return { ...this.status(), workspace }
    } catch (error) {
      await virtual.close()
      throw error
    }
  }

  private async ackAttentionUnread(payload: unknown): Promise<{ ok: true }> {
    const parsed = attentionAckUnreadRequestSchema.safeParse(payload)
    if (!parsed.success) throw new ClientModeError('INVALID_MESSAGE', 'Attention unread acknowledgement is invalid.')
    return this.attentionFollow.ackUnread(parsed.data.itemIds)
  }

  private consumeWorkspaceSelection(selection: RemoteWorkspaceSelection): Record<string, unknown> {
    const pending = this.pendingWorkspaceSelection
    if (pending?.targetDeviceId === selection.targetDeviceId
      && pending.workspaceId === selection.workspaceId
      && (!pending.exact || pending.sessionId === selection.sessionId)
      && (pending.backend ?? 'harness') === (selection.backend ?? 'harness')) {
      this.pendingWorkspaceSelection = undefined
    }
    return this.status()
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.started = false
    this.sessionTools.invalidate()
    this.clearAllAgentInteractions()
    this.agentInteractionOps.clear()
    this.clearAgentCodexState()
    this.abortSessionLifetime()
    this.server.close?.()
    try {
      await Promise.allSettled([this.leaveRemote(), this.closeAllPooledConnections()])
    } finally {
      this.clearHistoryCaches()
      this.gatewaySwitch.restore()
    }
  }

  private async leaveRemote(): Promise<void> {
    this.clientAuthRequired = false
    this.beginSelection()
    this.remoteLifetime.abort(new ClientModeError('CANCELLED', 'The Remote connection was closed.'))
    this.remoteLifetime = new AbortController()
    const previous = this.connected
    this.connected = undefined
    this.attentionFollow.stop()
    this.connectionProgress = undefined
    this.pendingWorkspaceSelection = undefined
    this.gatewaySwitch.selectLocal()
    // Detach authority synchronously. Closing the carrier also releases pending
    // stream RPCs; one failed stream/preview must never skip carrier cleanup.
    // Release only the UI lease on `previous`: if background tool leases are
    // active, keep the pooled connection open until those leases finish.
    const results = await Promise.allSettled([
      this.closeCodexVirtual(),
      this.closeCursorVirtual(),
      this.closePreview(),
      this.codexStreamBridge.closeCodexStreams(previous?.client),
      previous === undefined ? undefined : this.unpinUiRemote(previous, true),
    ])
    const failure = results.find(result => result.status === 'rejected')
    if (failure?.status === 'rejected') throw failure.reason
  }

  private async pluginRoute(route: string, body: unknown, signal: AbortSignal): Promise<PluginRouteCallResult> {
    const remote = this.connected
    if (remote === undefined || this.status().mode !== 'remote') {
      throw new ClientModeError('REMOTE_NOT_CONNECTED', 'No Remote Host is selected.', true)
    }
    if (route === 'plugin.http' && this.status().backend !== 'harness') {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'Plugin HTTP requires a Harness workspace.')
    }
    if (route === 'api/session/uploadFileBinary' && this.codexVirtual !== undefined) {
      const virtual = this.codexVirtual
      const request = record(body)
      const payload = record(request.payload)
      const session = parseCodexSessionId(payload.sessionId)
      const data = typeof payload.data === 'string' ? payload.data : undefined
      const mode = remote.client.getStats().mode
      const limit = workspaceUploadMaxBytes(mode, remote.features.memberRelayUpload, remote.features.maxUploadBytes)
      if (session === undefined || data === undefined
        || (request.endpoint !== 'file' && request.endpoint !== 'image')) {
        throw new ClientModeError('INVALID_MESSAGE', 'The CodeX upload is invalid.')
      }
      const checkSize = (oversized: boolean) => {
        if (!oversized) return
        const size = formatWorkspaceUploadBytes(limit)
        const tiers = (mode === 'Relay' || mode === 'TURN') && remote.features.maxUploadBytes === undefined
          ? ' Relay and TURN allow 20 MiB per file, or 100 MiB on connections with member upload support.'
          : ''
        throw new UploadSizeError(limit, mode === 'Relay' || mode === 'TURN', `The file exceeds the current upload limit of ${size}.${tiers}`)
      }
      checkSize(data.length > Math.ceil(limit / 3) * 4)
      const assertCurrent = () => {
        this.assertRemoteCurrent(remote, signal)
        if (this.codexVirtual !== virtual) throw new ClientModeError('REMOTE_NOT_CONNECTED', 'The selected CodeX workspace changed.')
      }
      assertCurrent()
      await virtual.assertDesktopUploadSession(session.sessionId, signal)
      assertCurrent()
      const bytes = Buffer.from(data, 'base64')
      checkSize(bytes.length > limit)
      if (bytes.toString('base64') !== data) {
        throw new ClientModeError('INVALID_MESSAGE', 'The CodeX upload is invalid.')
      }
      const name = typeof payload.name === 'string' && payload.name.length > 0 ? payload.name : 'attachment'
      const receiptId = uuidV7()
      if (request.endpoint === 'image') {
        const mediaType = payload.mediaType
        if (typeof mediaType !== 'string' || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mediaType)
          || bytes.length === 0 || bytes.length > 20 * 1024 * 1024) {
          throw new ClientModeError('INVALID_MESSAGE', 'The CodeX image is unsupported or exceeds the image limit.')
        }
        virtual.registerDesktopUpload(session.sessionId, receiptId, { type: 'image', mediaType, data })
        return { status: 200, json: { ok: true, value: { receiptId, file: { attachmentId: receiptId, name, bytes: bytes.length } } } }
      }
      const uploaded = await uploadRemoteBuffer(remote.client, session.sessionId, name, bytes, signal, assertCurrent, remote.features)
      assertCurrent()
      virtual.registerDesktopUpload(session.sessionId, receiptId, {
        type: 'text', text: `\nAttached workspace file: ${JSON.stringify(uploaded.path)}\n`,
      })
      return { status: 200, json: { ok: true, value: {
        receiptId, file: { attachmentId: receiptId, name: uploaded.name, bytes: uploaded.bytes },
      } } }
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

  private activeRemote(): ConnectedRemote | undefined {
    return this.connected
  }

  private selectRemoteTarget(remote: ConnectedRemote): void {
    this.assertRemoteCompatible(remote)
    this.clientAuthRequired = false
    const target = { deviceId: remote.target.deviceId, name: remote.target.name }
    const gateway = this.remoteTypertGateway(remote)
    const selected = {
      invoke: async (request: Parameters<typeof gateway.invoke>[0]) => {
        if (`${request.namespace}/${request.method}` !== 'session/prompt') return gateway.invoke(request)
        const payload = await uploadLocalMentions({ args: request.args }, gateway, request.signal ?? new AbortController().signal)
        return gateway.invoke({ ...request, args: (payload as { args: typeof request.args }).args })
      },
      dispatch: async (endpoint: string, payload: unknown, signal: AbortSignal) => gateway.dispatch(endpoint,
        endpoint === 'session/prompt' ? await uploadLocalMentions(payload, gateway, signal) : payload, signal),
      open: (endpoint: string, payload: unknown, signal: AbortSignal) => gateway.open(endpoint, payload, signal),
    }
    this.gatewaySwitch.selectRemote(selected, undefined, target)
    this.recoverable = remote
  }

  private remoteTypertGateway(remote: ConnectedRemote): RemoteTypertGateway {
    const localSessionGeneration = harnessSessionGeneration(this.host?.localHarnessVersion?.())
    return new RemoteTypertGateway(
      remote.client,
      localSessionGeneration === 'v3' && remote.features.sessionFormat !== 3 ? 'legacy-to-v3' : undefined,
      remote.harnessVersion,
      true,
      this.remoteHistoryCache(remote.target.deviceId),
    )
  }

  private remoteHistoryCache(deviceId: string): RemoteSessionHistoryCache {
    let cache = this.remoteHistoryCaches.get(deviceId)
    if (cache === undefined) {
      cache = new RemoteSessionHistoryCache()
    } else {
      this.remoteHistoryCaches.delete(deviceId)
    }
    this.remoteHistoryCaches.set(deviceId, cache)
    while (this.remoteHistoryCaches.size > 16) {
      const oldest = this.remoteHistoryCaches.keys().next().value
      if (oldest === undefined) break
      this.remoteHistoryCaches.get(oldest)?.clear()
      this.remoteHistoryCaches.delete(oldest)
    }
    return cache
  }

  private codexHistoryCache(deviceId: string): CodexSessionHistoryCache {
    let cache = this.codexHistoryCaches.get(deviceId)
    if (cache === undefined) {
      cache = new CodexSessionHistoryCache()
    } else {
      this.codexHistoryCaches.delete(deviceId)
    }
    this.codexHistoryCaches.set(deviceId, cache)
    while (this.codexHistoryCaches.size > 16) {
      const oldest = this.codexHistoryCaches.keys().next().value
      if (oldest === undefined) break
      this.codexHistoryCaches.get(oldest)?.clear()
      this.codexHistoryCaches.delete(oldest)
    }
    return cache
  }

  private acpHistoryCache(deviceId: string, backend: string): AcpSessionHistoryCache {
    const key = `${deviceId}:${backend}`
    let cache = this.acpHistoryCaches.get(key)
    if (cache === undefined) {
      cache = new AcpSessionHistoryCache()
    } else {
      this.acpHistoryCaches.delete(key)
    }
    this.acpHistoryCaches.set(key, cache)
    while (this.acpHistoryCaches.size > 32) {
      const oldest = this.acpHistoryCaches.keys().next().value
      if (oldest === undefined) break
      this.acpHistoryCaches.get(oldest)?.clear()
      this.acpHistoryCaches.delete(oldest)
    }
    return cache
  }

  private clearHistoryCaches(): void {
    for (const cache of this.remoteHistoryCaches.values()) cache.clear()
    for (const cache of this.codexHistoryCaches.values()) cache.clear()
    for (const cache of this.acpHistoryCaches.values()) cache.clear()
    this.remoteHistoryCaches.clear()
    this.codexHistoryCaches.clear()
    this.acpHistoryCaches.clear()
  }

  private selectCodexTarget(virtual: CodexVirtualHarness, remote: ConnectedRemote): void {
    this.recoverable = undefined
    const target = { deviceId: remote.target.deviceId, name: remote.target.name }
    this.gatewaySwitch.selectRemote(virtual, undefined, target)
  }

  private async closeCodexVirtual(invalidatePending = true): Promise<void> {
    if (invalidatePending) this.codexOpenGeneration += 1
    const virtual = this.codexVirtual
    const selection = this.codexVirtualSelection
    this.codexVirtual = undefined
    this.codexVirtualSelection = undefined
    // Keep only navigation IDs in memory, scoped to the Host and Workspace.
    // Capture before the first await: transport close clears `connected` first.
    if (selection !== undefined && virtual !== undefined) {
      for (const [workspaceId, sessionId] of virtual.openedSessions) {
        const key = JSON.stringify([selection.targetDeviceId, workspaceId])
        this.codexOpenedSessions.delete(key)
        this.codexOpenedSessions.set(key, sessionId)
        if (this.codexOpenedSessions.size > 64) {
          this.codexOpenedSessions.delete(this.codexOpenedSessions.keys().next().value!)
        }
      }
    }
    await virtual?.close()
  }

  private async closeCursorVirtual(): Promise<void> {
    const virtual = this.cursorVirtual
    const selection = this.cursorVirtualSelection
    this.cursorVirtual = undefined
    this.cursorVirtualSelection = undefined
    if (selection !== undefined && virtual !== undefined && virtual.openedSessions !== undefined) {
      for (const [workspaceId, sessionId] of virtual.openedSessions) {
        const key = JSON.stringify([selection.targetDeviceId, selection.backend, workspaceId])
        this.acpOpenedSessions.delete(key)
        this.acpOpenedSessions.set(key, sessionId)
        if (this.acpOpenedSessions.size > 64) {
          this.acpOpenedSessions.delete(this.acpOpenedSessions.keys().next().value!)
        }
      }
    }
    await virtual?.close()
  }

  private selectCursorTarget(virtual: AcpVirtualHarness, remote: ConnectedRemote): void {
    this.recoverable = undefined
    const target = { deviceId: remote.target.deviceId, name: remote.target.name }
    this.gatewaySwitch.selectRemote(virtual, undefined, target)
  }

  private assertRemoteCompatible(remote: ConnectedRemote): void {
    const localRemoteGateway = this.gatewaySwitch.supportsCarrier()
    const localSessionGeneration = harnessSessionGeneration(this.host?.localHarnessVersion?.())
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

  private assertLocalHarnessCarrierAvailable(): void {
    if (this.gatewaySwitch.supportsCarrier()) return
    throw new ClientModeError(
      'HARNESS_VERSION_INCOMPATIBLE',
      'This Client does not provide a compatible Harness carrier for the selected remote workspace.',
    )
  }

  private async refreshRemoteFeatures(remote: ConnectedRemote): Promise<RemoteHostFeatures> {
    const key = remote.client as unknown as object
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

  private async ensureConnected(
    targetDeviceId: string,
    signal?: AbortSignal,
    isCurrent?: () => boolean,
    verified?: ConnectedRemote,
  ): Promise<ConnectedRemote> {
    const lifetime = this.remoteLifetime.signal
    if (this.connected?.target.deviceId === targetDeviceId) {
      if (isCurrent?.() === false) {
        throw new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.')
      }
      if (verified) this.assertRemoteCurrent(verified, signal)
      return this.connected
    }
    signal = this.beginSelection(signal)
    const { remote: next, release } = await this.acquireForegroundRemote(targetDeviceId, signal)
    let committed = false
    const assertCurrent = (): void => {
      signal?.throwIfAborted()
      if (this.closed || lifetime.aborted || isCurrent?.() === false || (verified && next !== verified)) {
        throw new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.')
      }
    }
    try {
      try {
        // Reject a stale connection before it can detach a newer Host or restore
        // authority after sign-out. Also fence the preview-close await below.
        assertCurrent()
        await this.closePreview()
        assertCurrent()
      } catch (error) {
        this.connection.clearConnectionProgress(next.progressRunId)
        throw error
      }
      const previous = this.connected
      this.pinUiRemote(next)
      committed = true
      this.connected = next
      this.attentionFollow.sync(next)
      this.connection.clearConnectionProgress(next.progressRunId)
      if (previous !== undefined && previous !== next) {
        await this.unpinUiRemote(previous, true).catch(() => undefined)
      }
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

  async syncIdentityIfStarted(options?: { reload?: boolean }): Promise<void> {
    if (!this.started || this.closed || this.host?.hostStatus().pairingHostOnly) return
    if (options?.reload) {
      this.invalidateHostEnrollment()
      this.server.resetCachedCredentials?.()
      this.resetGatewayStates()
      this.clientAuthRequired = false
    }
    await this.ensureIdentity(options)
    await this.server.loadStoredPolicy?.().catch(() => undefined)
  }

  async ensureIdentity(options?: { reload?: boolean }): Promise<HostIdentity> {
    if (this.host?.hostStatus().pairingHostOnly) {
      throw new ClientModeError('DEVICE_SCOPE_REQUIRED', 'This Host only accepts incoming Remote connections.')
    }
    if (!options?.reload && this.identityLoadFlight === undefined && this.identity !== undefined) return this.identity
    if (!this.started || this.closed) {
      throw new ClientModeError('IDENTITY_INVALID', 'The client identity is not ready.')
    }
    if (!options?.reload && this.identityLoadFlight !== undefined) return this.identityLoadFlight
    const previous = this.identityLoadFlight
    const flight = (async () => {
      if (previous !== undefined) await previous.catch(() => undefined)
      if (this.host?.hostStatus().pairingHostOnly) {
        throw new ClientModeError('DEVICE_SCOPE_REQUIRED', 'This Host only accepts incoming Remote connections.')
      }
      if (!this.started || this.closed) {
        throw new ClientModeError('IDENTITY_INVALID', 'The client identity is not ready.')
      }
      const identity = await this.identities.loadOrCreate(this.config.deviceName)
      if (this.host?.hostStatus().pairingHostOnly) {
        throw new ClientModeError('DEVICE_SCOPE_REQUIRED', 'This Host only accepts incoming Remote connections.')
      }
      if (!this.started || this.closed) {
        throw new ClientModeError('IDENTITY_INVALID', 'The client identity is not ready.')
      }
      this.identity = identity
      this.server.bindIdentity(identity)
      return identity
    })()
    this.identityLoadFlight = flight
    try {
      return await flight
    } finally {
      if (this.identityLoadFlight === flight) this.identityLoadFlight = undefined
    }
  }

  private requireIdentity(): HostIdentity {
    if (this.host?.hostStatus().pairingHostOnly) throw new ClientModeError('DEVICE_SCOPE_REQUIRED', 'This Host only accepts incoming Remote connections.')
    if (this.identity === undefined) throw new ClientModeError('IDENTITY_INVALID', 'The client identity is not ready.')
    return this.identity
  }

  private beginSelection(signal?: AbortSignal): AbortSignal {
    this.reconnect.cancel()
    this.recoverable = undefined
    this.selectionLifetime.abort(new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.'))
    this.selectionLifetime = new AbortController()
    return AbortSignal.any([this.selectionLifetime.signal, this.remoteLifetime.signal, ...(signal === undefined ? [] : [signal])])
  }

  private handleRemoteClose(remote: ConnectedRemote, error?: Error): void {
    if (this.connected !== remote) return
    const recover = this.recoverable === remote
    this.recoverable = undefined
    this.connected = undefined
    this.attentionFollow.stop()
    if (this.connectionProgress?.targetDeviceId === remote.target.deviceId) {
      this.connectionProgress = undefined
    }
    this.pendingWorkspaceSelection = undefined
    this.gatewaySwitch.disconnectRemote()
    const cleanup = Promise.allSettled([
      this.closePreview(), this.closeCodexVirtual(), this.closeCursorVirtual(),
      this.codexStreamBridge.closeCodexStreams(remote.client), remote.client.close(),
    ])
    this.logger.warn('remote Harness transport closed', { targetDeviceId: shortId(remote.target.deviceId) })
    // CodeX/ACP have separate virtual workspace lifetimes; never replace them
    // with Harness authority after a disconnect.
    if (!this.closed && this.gatewaySwitch.status().mode === 'remote') this.noteClientAuthFailure(error)
    if (!recover || this.closed) return
    this.reconnect.start(async signal => {
      await cleanup
      signal.throwIfAborted()
      const { remote: next, release } = await this.acquireForegroundRemote(remote.target.deviceId, signal)
      let committed = false
      try {
        signal.throwIfAborted()
        this.selectRemoteTarget(next)
        this.pinUiRemote(next)
        committed = true
        this.connected = next
        this.attentionFollow.sync(next)
        this.connection.clearConnectionProgress(next.progressRunId)
        this.recoveryGeneration += 1
      } finally {
        release(!committed)
      }
    }, error)
  }

  private getOrCreateSlot(targetDeviceId: string): PeerConnectionSlot {
    let slot = this.peerSlots.get(targetDeviceId)
    if (slot === undefined) {
      slot = { targetDeviceId }
      this.peerSlots.set(targetDeviceId, slot)
    }
    return slot
  }

  private getOrCreateGatewayState(gatewayBaseUrl: string): GatewayPoolState {
    let state = this.gatewayStates.get(gatewayBaseUrl)
    if (state === undefined) {
      state = { legacyWaiters: new Set() }
      this.gatewayStates.set(gatewayBaseUrl, state)
    }
    return state
  }

  private isRemoteAlive(remote: ConnectedRemote): boolean {
    if (typeof remote.client.getStats === 'function') {
      return remote.client.getStats().connected === true
    }
    return true
  }

  private clearSlotIdleTimer(slot: PeerConnectionSlot): void {
    if (slot.idleTimer !== undefined) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = undefined
    }
  }

  private armSlotIdleTimer(slot: PeerConnectionSlot, remote: ConnectedRemote): void {
    this.clearSlotIdleTimer(slot)
    if (this.closed || this.sessionLifetime.signal.aborted) {
      void this.closePooledRemote(remote)
      return
    }
    const timer = setTimeout(() => {
      if (slot.idleTimer === timer) slot.idleTimer = undefined
      if (slot.remote !== remote) return
      const leases = this.remoteLeases.get(remote)
      if (leases !== undefined && this.remoteLeaseHeld(leases)) return
      if (slot.dial !== undefined && slot.dial.waiters.size > 0) return
      void this.closePooledRemote(remote)
    }, this.poolIdleTimeoutMs)
    timer.unref?.()
    slot.idleTimer = timer
  }

  private async acquireForegroundRemote(
    targetDeviceId: string,
    signal: AbortSignal,
  ): Promise<{ remote: ConnectedRemote; release: (closeIfUnused: boolean) => void }> {
    const remote = await this.connect(targetDeviceId, signal)
    let released = false
    return {
      remote,
      release: (closeIfUnused: boolean) => {
        if (released) return
        released = true
        if (!this.remoteLeases.has(remote)) {
          if (closeIfUnused) void remote.client.close().catch(() => undefined)
          return
        }
        this.releaseToolLease(remote, closeIfUnused)
      },
    }
  }

  private async acquirePeerRemote(
    targetDeviceId: string,
    signal: AbortSignal,
    options: { foreground: boolean; leaseKind: 'tool' | 'borrow' | 'none' },
  ): Promise<ConnectedRemote> {
    if (this.closed) throw new ClientModeError('CANCELLED', 'The Remote runtime is closed.')
    signal.throwIfAborted()
    if (this.identity === undefined) await this.ensureIdentity()
    signal.throwIfAborted()
    if (this.closed) throw new ClientModeError('CANCELLED', 'The Remote runtime is closed.')

    while (true) {
      signal.throwIfAborted()
      if (this.closed) throw new ClientModeError('CANCELLED', 'The Remote runtime is closed.')
      const slot = this.getOrCreateSlot(targetDeviceId)

      if (slot.remote !== undefined) {
        if (this.isRemoteAlive(slot.remote)) {
          this.clearSlotIdleTimer(slot)
          this.addRemoteLease(slot.remote, options.leaseKind)
          return slot.remote
        }
        // Stale dead remote still sitting in slot; purge before dialing.
        this.purgePooledRemote(slot.remote)
      }

      if (slot.dial !== undefined && slot.dial.aborted) {
        await waitCancellable(slot.dial.settled, signal)
        continue
      }

      if (slot.dial !== undefined) {
        return this.joinDial(slot.dial, signal, options)
      }

      return this.startDial(slot, signal, options)
    }
  }

  private joinDial(
    dial: PeerDialAttempt,
    signal: AbortSignal,
    options: { foreground: boolean; leaseKind: 'tool' | 'borrow' | 'none' },
  ): Promise<ConnectedRemote> {
    if (signal.aborted) {
      return Promise.reject(new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.'))
    }
    if (options.foreground && !dial.foreground) {
      dial.foreground = true
      const runId = ++this.connectionProgressRun
      dial.progressRunId = runId
      if (dial.attachProgress !== undefined) {
        dial.attachProgress(runId)
      } else {
        this.connectionProgress = { runId, targetDeviceId: dial.targetDeviceId, phase: 'checking-host' }
      }
      const slot = this.peerSlots.get(dial.targetDeviceId)
      if (slot?.gatewayBaseUrl !== undefined) {
        const gw = this.gatewayStates.get(slot.gatewayBaseUrl)
        if (gw !== undefined) this.wakeLegacyWaiters(gw)
      }
    }
    return new Promise<ConnectedRemote>((resolve, reject) => {
      const waiter: PeerDialWaiter = {
        foreground: options.foreground,
        leaseKind: options.leaseKind,
        resolve,
        reject,
        cleanup: () => signal.removeEventListener('abort', onAbort),
      }
      const onAbort = () => {
        if (!dial.waiters.delete(waiter)) return
        waiter.cleanup()
        const hadForeground = dial.foreground
        if (dial.waiters.size === 0) {
          dial.aborted = true
          dial.foreground = false
          const runId = dial.progressRunId
          dial.progressRunId = undefined
          dial.attachProgress?.(undefined)
          if (runId !== undefined) this.connection.clearConnectionProgress(runId)
          dial.controller.abort(new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.'))
        } else if (waiter.foreground && ![...dial.waiters].some(item => item.foreground)) {
          dial.foreground = false
          const runId = dial.progressRunId
          dial.progressRunId = undefined
          dial.attachProgress?.(undefined)
          if (runId !== undefined) this.connection.clearConnectionProgress(runId)
        }
        if (hadForeground && !dial.foreground) {
          const slot = this.peerSlots.get(dial.targetDeviceId)
          const gw = slot?.gatewayBaseUrl === undefined ? undefined : this.gatewayStates.get(slot.gatewayBaseUrl)
          if (gw !== undefined) this.wakeLegacyWaiters(gw)
        }
        reject(new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.'))
      }
      dial.waiters.add(waiter)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  private startDial(
    slot: PeerConnectionSlot,
    signal: AbortSignal,
    options: { foreground: boolean; leaseKind: 'tool' | 'borrow' | 'none' },
  ): Promise<ConnectedRemote> {
    const controller = new AbortController()
    const onSessionAbort = () => {
      dial.aborted = true
      controller.abort(new ClientModeError('CANCELLED', 'The Remote session was closed.'))
    }
    this.sessionLifetime.signal.addEventListener('abort', onSessionAbort, { once: true })

    const dial: PeerDialAttempt = {
      targetDeviceId: slot.targetDeviceId,
      controller,
      waiters: new Set(),
      foreground: options.foreground,
      aborted: false,
      settled: Promise.resolve(),
    }
    slot.dial = dial

    const promise = this.joinDial(dial, signal, options)

    dial.settled = (async () => {
      try {
        const remote = await this.connection.connect(
          slot.targetDeviceId,
          controller.signal,
          options.foreground ? undefined : { background: true },
        )
        if (dial.aborted || controller.signal.aborted || this.closed || dial.waiters.size === 0) {
          await remote.client.close().catch(() => undefined)
          const gwUrl = remote.gatewayBaseUrl ?? slot.gatewayBaseUrl
          if (gwUrl !== undefined) this.releaseLegacyGatewayOwner(gwUrl, slot.targetDeviceId)
          const cancelled = new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.')
          for (const waiter of [...dial.waiters]) {
            dial.waiters.delete(waiter)
            waiter.cleanup()
            waiter.reject(cancelled)
          }
          return
        }
        if (typeof remote.client.getStats === 'function' && !remote.client.getStats().connected) {
          await remote.client.close().catch(() => undefined)
          const gwUrl = remote.gatewayBaseUrl ?? slot.gatewayBaseUrl
          if (gwUrl !== undefined) this.releaseLegacyGatewayOwner(gwUrl, slot.targetDeviceId)
          const failed = new ClientModeError('TRANSPORT_CLOSED', 'The Remote connection closed before it became ready.', true)
          for (const waiter of [...dial.waiters]) {
            dial.waiters.delete(waiter)
            waiter.cleanup()
            waiter.reject(failed)
          }
          return
        }
        const leases: PeerLeases = { ui: false, tools: 0, borrow: 0 }
        this.remoteLeases.set(remote, leases)
        const previousSlotRemote = slot.remote
        if (previousSlotRemote !== undefined && previousSlotRemote !== remote) {
          this.clearSlotIdleTimer(slot)
          const prevLeases = this.remoteLeases.get(previousSlotRemote)
          if (prevLeases === undefined || !this.remoteLeaseHeld(prevLeases)) {
            void this.closePooledRemote(previousSlotRemote)
          }
        }
        slot.remote = remote
        if (remote.gatewayBaseUrl !== undefined) slot.gatewayBaseUrl = remote.gatewayBaseUrl
        if (typeof remote.client.onClose === 'function') {
          remote.client.onClose(error => this.handlePoolRemoteClose(remote, error))
        }
        const activeWaiters = [...dial.waiters]
        dial.waiters.clear()
        for (const waiter of activeWaiters) {
          waiter.cleanup()
          this.addRemoteLeaseTo(leases, waiter.leaseKind)
        }
        for (const waiter of activeWaiters) {
          waiter.resolve(remote)
        }
      } catch (error) {
        if (!dial.aborted && !controller.signal.aborted && !this.connected
          && this.gatewaySwitch.status().target?.deviceId === slot.targetDeviceId) {
          this.noteClientAuthFailure(error)
        }
        const activeWaiters = [...dial.waiters]
        dial.waiters.clear()
        for (const waiter of activeWaiters) {
          waiter.cleanup()
          waiter.reject(error)
        }
      } finally {
        this.sessionLifetime.signal.removeEventListener('abort', onSessionAbort)
        if (slot.dial === dial) slot.dial = undefined
        if (slot.remote === undefined && slot.dial === undefined && this.peerSlots.get(slot.targetDeviceId) === slot) {
          this.peerSlots.delete(slot.targetDeviceId)
        }
      }
    })()

    return promise
  }

  private bindDialProgress(
    targetDeviceId: string,
    signal: AbortSignal | undefined,
    attach: (runId: number | undefined) => void,
    initialRunId?: number,
  ): () => void {
    const slot = this.peerSlots.get(targetDeviceId)
    const dial = slot?.dial
    if (dial === undefined || dial.controller.signal !== signal) return () => undefined
    dial.attachProgress = attach
    if (initialRunId !== undefined && dial.progressRunId === undefined) {
      dial.progressRunId = initialRunId
    }
    if (!dial.foreground) {
      if (initialRunId !== undefined || dial.progressRunId !== undefined) {
        dial.progressRunId = undefined
        attach(undefined)
      }
    } else if (dial.progressRunId !== undefined) {
      attach(dial.progressRunId)
    }
    return () => {
      if (dial.attachProgress === attach) dial.attachProgress = undefined
    }
  }

  private pinUiRemote(remote: ConnectedRemote): void {
    let leases = this.remoteLeases.get(remote)
    if (leases === undefined) {
      leases = { ui: true, tools: 0, borrow: 0 }
      this.remoteLeases.set(remote, leases)
    } else {
      leases.ui = true
    }
    const slot = this.peerSlots.get(remote.target.deviceId)
    if (slot?.remote === remote) this.clearSlotIdleTimer(slot)
    const gatewayBaseUrl = remote.gatewayBaseUrl ?? slot?.gatewayBaseUrl
    if (gatewayBaseUrl !== undefined) {
      const gw = this.gatewayStates.get(gatewayBaseUrl)
      if (gw !== undefined) this.wakeLegacyWaiters(gw)
    }
  }

  private async unpinUiRemote(remote: ConnectedRemote, closeIfIdle: boolean): Promise<void> {
    const leases = this.remoteLeases.get(remote)
    if (leases === undefined) {
      // Untracked/injected remote (e.g. direct unit-test injection).
      await remote.client.close()
      return
    }
    leases.ui = false
    if (this.remoteLeaseHeld(leases)) return
    const slot = this.peerSlots.get(remote.target.deviceId)
    if (closeIfIdle || slot?.remote !== remote) {
      await this.closePooledRemote(remote)
      return
    }
    this.armSlotIdleTimer(slot, remote)
  }

  /** Whether these leases keep the connection open for any reason. */
  private remoteLeaseHeld(leases: PeerLeases): boolean {
    return leases.ui || leases.tools > 0 || leases.borrow > 0
  }

  /**
   * Take the connection for one borrowed model stream.
   *
   * A borrow lease is held for the whole stream, so the pool must count it as
   * ownership: the idle timer and every close decision go through
   * `remoteLeaseHeld`, otherwise a reply would lose its connection mid-stream.
   */
  private acquireBorrowRemote(hostId: string, signal: AbortSignal): Promise<ConnectedRemote> {
    return this.acquirePeerRemote(hostId, signal, { foreground: false, leaseKind: 'borrow' })
  }

  /** Release one borrowed-stream lease taken by `acquireBorrowRemote`. */
  private releaseBorrowRemote(remote: ConnectedRemote): void {
    this.releaseBorrowLease(remote)
  }

  /** Add one lease of the given kind to an existing counter. */
  private addRemoteLeaseTo(leases: PeerLeases, kind: 'tool' | 'borrow' | 'none'): void {
    if (kind === 'tool') leases.tools += 1
    else if (kind === 'borrow') leases.borrow += 1
  }

  /** Take one lease on a live connection, creating its counters if needed. */
  private addRemoteLease(remote: ConnectedRemote, kind: 'tool' | 'borrow' | 'none'): void {
    if (kind === 'none') return
    const leases = this.remoteLeases.get(remote) ?? { ui: false, tools: 0, borrow: 0 }
    this.addRemoteLeaseTo(leases, kind)
    this.remoteLeases.set(remote, leases)
  }

  private releaseToolLease(remote: ConnectedRemote, closeIfUnused = false): void {
    const leases = this.remoteLeases.get(remote)
    if (leases === undefined) return
    leases.tools = Math.max(0, leases.tools - 1)
    const slot = this.peerSlots.get(remote.target.deviceId)
    const gatewayBaseUrl = remote.gatewayBaseUrl ?? slot?.gatewayBaseUrl
    const gw = gatewayBaseUrl === undefined ? undefined : this.gatewayStates.get(gatewayBaseUrl)
    if (leases.ui) {
      // A foreground Host switch on a legacy gateway may be waiting for the
      // previous UI Host's background tool leases to drain before closing it.
      if (leases.tools === 0 && !this.borrowHeld(leases) && gw?.parallelConnections === false && gw.legacyWaiters.size > 0) {
        this.wakeLegacyWaiters(gw)
      }
      return
    }
    if (this.remoteLeaseHeld(leases)) return
    if (closeIfUnused || slot?.remote !== remote || this.closed || this.sessionLifetime.signal.aborted) {
      void this.closePooledRemote(remote)
      return
    }
    if (gw?.parallelConnections === false && gw.legacyWaiters.size > 0) {
      void this.closePooledRemote(remote)
      return
    }
    if (gatewayBaseUrl !== undefined) {
      this.releaseLegacyGatewayOwner(gatewayBaseUrl, remote.target.deviceId)
    }
    this.armSlotIdleTimer(slot, remote)
  }

  /** Whether a borrowed stream still holds this connection. */
  private borrowHeld(leases: PeerLeases): boolean {
    return leases.borrow > 0
  }

  /**
   * Release one borrowed-stream lease.
   *
   * A borrow lease is held for a whole model stream, so a released connection
   * is closed when nothing else wants it — the same policy `releaseToolLease`
   * applies to short-lived tool calls.
   */
  private releaseBorrowLease(remote: ConnectedRemote, closeIfUnused = false): void {
    const leases = this.remoteLeases.get(remote)
    if (leases === undefined) return
    leases.borrow = Math.max(0, leases.borrow - 1)
    const slot = this.peerSlots.get(remote.target.deviceId)
    const gatewayBaseUrl = remote.gatewayBaseUrl ?? slot?.gatewayBaseUrl
    const gw = gatewayBaseUrl === undefined ? undefined : this.gatewayStates.get(gatewayBaseUrl)
    if (leases.ui) {
      if (leases.tools === 0 && !this.borrowHeld(leases) && gw?.parallelConnections === false && gw.legacyWaiters.size > 0) {
        this.wakeLegacyWaiters(gw)
      }
      return
    }
    if (this.remoteLeaseHeld(leases)) return
    if (closeIfUnused || slot?.remote !== remote || this.closed || this.sessionLifetime.signal.aborted) {
      void this.closePooledRemote(remote)
      return
    }
    if (gw?.parallelConnections === false && gw.legacyWaiters.size > 0) {
      void this.closePooledRemote(remote)
      return
    }
    if (gatewayBaseUrl !== undefined) {
      this.releaseLegacyGatewayOwner(gatewayBaseUrl, remote.target.deviceId)
    }
    this.armSlotIdleTimer(slot, remote)
  }

  private detachPooledRemote(remote: ConnectedRemote): string | undefined {
    this.remoteLeases.delete(remote)
    const slot = this.peerSlots.get(remote.target.deviceId)
    const gatewayBaseUrl = remote.gatewayBaseUrl ?? slot?.gatewayBaseUrl
    if (slot?.remote === remote) {
      this.clearSlotIdleTimer(slot)
      slot.remote = undefined
      if (slot.dial === undefined && this.peerSlots.get(remote.target.deviceId) === slot) {
        this.peerSlots.delete(remote.target.deviceId)
      }
    }
    return gatewayBaseUrl
  }

  private purgePooledRemote(remote: ConnectedRemote): void {
    const gatewayBaseUrl = this.detachPooledRemote(remote)
    if (gatewayBaseUrl !== undefined) {
      this.releaseLegacyGatewayOwner(gatewayBaseUrl, remote.target.deviceId)
    }
  }

  private async closePooledRemote(remote: ConnectedRemote): Promise<void> {
    const gatewayBaseUrl = this.detachPooledRemote(remote)
    try {
      await remote.client.close()
    } finally {
      if (gatewayBaseUrl !== undefined) {
        this.releaseLegacyGatewayOwner(gatewayBaseUrl, remote.target.deviceId)
      }
    }
  }

  private handlePoolRemoteClose(remote: ConnectedRemote, error?: Error): void {
    this.purgePooledRemote(remote)
    this.handleRemoteClose(remote, error)
  }

  private abortSessionLifetime(): void {
    this.sessionLifetime.abort(new ClientModeError('CANCELLED', 'The Remote session was closed.'))
    if (!this.closed) this.sessionLifetime = new AbortController()
    this.resetGatewayStates()
  }

  private resetGatewayStates(): void {
    for (const state of this.gatewayStates.values()) {
      state.resolveProbe?.()
      for (const wake of state.legacyWaiters) wake()
      state.legacyWaiters.clear()
    }
    this.gatewayStates.clear()
  }

  private async closeAllPooledConnections(): Promise<void> {
    const remotes = new Set<ConnectedRemote>(this.remoteLeases.keys())
    for (const slot of this.peerSlots.values()) {
      this.clearSlotIdleTimer(slot)
      if (slot.remote !== undefined) remotes.add(slot.remote)
      if (slot.dial !== undefined) {
        slot.dial.aborted = true
        slot.dial.controller.abort(new ClientModeError('CANCELLED', 'The Remote session was closed.'))
      }
    }
    this.peerSlots.clear()
    this.remoteLeases.clear()
    const results = await Promise.allSettled([...remotes].map(remote => remote.client.close()))
    const failure = results.find(result => result.status === 'rejected')
    if (failure?.status === 'rejected') throw failure.reason
  }

  private onGatewayParallelConnections(gatewayBaseUrl: string, supported: boolean): void {
    const gw = this.getOrCreateGatewayState(gatewayBaseUrl)
    gw.parallelConnections = supported
    if (supported) gw.legacyActiveHostId = undefined
    const resolveProbe = gw.resolveProbe
    gw.probeFlight = undefined
    gw.resolveProbe = undefined
    resolveProbe?.()
    this.wakeLegacyWaiters(gw)
  }

  private wakeLegacyWaiters(gw: GatewayPoolState): void {
    for (const wake of [...gw.legacyWaiters]) {
      gw.legacyWaiters.delete(wake)
      wake()
    }
  }

  private releaseLegacyGatewayOwner(gatewayBaseUrl: string, hostId: string): void {
    const gw = this.gatewayStates.get(gatewayBaseUrl)
    if (gw === undefined) return
    if (gw.legacyActiveHostId === hostId) {
      const slot = this.peerSlots.get(hostId)
      const leases = slot?.remote === undefined ? undefined : this.remoteLeases.get(slot.remote)
      const stillActive = slot?.remote !== undefined && leases !== undefined && this.remoteLeaseHeld(leases)
      if (!stillActive) {
        gw.legacyActiveHostId = undefined
      }
    }
    this.wakeLegacyWaiters(gw)
  }

  private isHostUiPinnedOnGateway(gatewayBaseUrl: string, excludeHostId: string): boolean {
    if (this.connected !== undefined && this.connected.target.deviceId !== excludeHostId) {
      const slot = this.peerSlots.get(this.connected.target.deviceId)
      const connGw = this.connected.gatewayBaseUrl ?? slot?.gatewayBaseUrl
      if (connGw === gatewayBaseUrl) return true
    }
    for (const [remote, leases] of this.remoteLeases) {
      if (!leases.ui || remote.target.deviceId === excludeHostId) continue
      const slot = this.peerSlots.get(remote.target.deviceId)
      const remoteGw = remote.gatewayBaseUrl ?? slot?.gatewayBaseUrl
      if (remoteGw === gatewayBaseUrl) return true
    }
    for (const [hostId, slot] of this.peerSlots) {
      if (hostId === excludeHostId || slot.gatewayBaseUrl !== gatewayBaseUrl) continue
      if (slot.dial !== undefined && !slot.dial.aborted && slot.dial.foreground) return true
    }
    return false
  }

  private hasOtherActiveHostOnGateway(gatewayBaseUrl: string, excludeHostId: string): boolean {
    for (const [hostId, slot] of this.peerSlots) {
      if (hostId === excludeHostId || slot.gatewayBaseUrl !== gatewayBaseUrl) continue
      if (slot.remote !== undefined) {
        const leases = this.remoteLeases.get(slot.remote)
        if (leases !== undefined && this.remoteLeaseHeld(leases)) return true
      }
    }
    return false
  }

  private async closeIdleHostsOnGateway(gatewayBaseUrl: string, excludeHostId: string, includeUnleasedUi = false): Promise<void> {
    const toClose: ConnectedRemote[] = []
    for (const [hostId, slot] of this.peerSlots) {
      if (hostId === excludeHostId || slot.gatewayBaseUrl !== gatewayBaseUrl) continue
      if (slot.remote === undefined) continue
      const leases = this.remoteLeases.get(slot.remote)
      // A borrowed stream keeps its connection regardless of the UI lease: the
      // reply is still streaming and closing it would abort the call.
      if (leases === undefined || !this.remoteLeaseHeld(leases)
        || (includeUnleasedUi && leases.tools === 0 && leases.borrow === 0)) {
        toClose.push(slot.remote)
      }
    }
    if (toClose.length > 0) {
      await Promise.allSettled(toClose.map(remote => this.closePooledRemote(remote)))
    }
  }

  private async beforeGatewayConnect(
    gatewayBaseUrl: string,
    targetDeviceId: string,
    signal: AbortSignal | undefined,
    options: { background?: boolean },
  ): Promise<((succeeded: boolean) => void) | void> {
    const slot = this.peerSlots.get(targetDeviceId)
    if (slot !== undefined) slot.gatewayBaseUrl = gatewayBaseUrl

    while (true) {
      signal?.throwIfAborted()
      if (this.closed) throw new ClientModeError('CANCELLED', 'The Remote runtime is closed.')
      const gw = this.getOrCreateGatewayState(gatewayBaseUrl)

      if (gw.parallelConnections === true) return undefined

      if (gw.parallelConnections === undefined) {
        if (gw.probeFlight !== undefined) {
          await waitCancellable(gw.probeFlight, signal)
          continue
        }
        let resolveProbe!: () => void
        const probeFlight = new Promise<void>(resolve => { resolveProbe = resolve })
        gw.probeFlight = probeFlight
        gw.resolveProbe = resolveProbe
        gw.legacyActiveHostId = targetDeviceId
        return (succeeded: boolean) => {
          if (gw.probeFlight === probeFlight) {
            gw.probeFlight = undefined
            gw.resolveProbe = undefined
            resolveProbe()
          }
          if (!succeeded && gw.legacyActiveHostId === targetDeviceId) {
            gw.legacyActiveHostId = undefined
          }
          this.wakeLegacyWaiters(gw)
        }
      }

      // Confirmed legacy single-socket gateway (`parallelConnections === false`).
      const isForeground = !options.background || (slot?.dial?.foreground === true)
      if (this.isHostUiPinnedOnGateway(gatewayBaseUrl, targetDeviceId)) {
        if (!isForeground) {
          throw new ClientModeError(
            'PARALLEL_CONNECTIONS_UNSUPPORTED',
            'The connected Server does not support concurrent multi-Host connections while Remote UI is active. Switch Remote UI to Local mode or upgrade the Server.',
            false,
          )
        }
        // Foreground UI switch on a legacy gateway: close the previous UI Host
        // if it has no active background tool leases before opening the next socket.
        await this.closeIdleHostsOnGateway(gatewayBaseUrl, targetDeviceId, true)
        signal?.throwIfAborted()
      }

      if ((gw.legacyActiveHostId !== undefined && gw.legacyActiveHostId !== targetDeviceId)
        || this.hasOtherActiveHostOnGateway(gatewayBaseUrl, targetDeviceId)) {
        let wake!: () => void
        const waitPromise = new Promise<void>(resolve => {
          wake = resolve
          gw.legacyWaiters.add(resolve)
        })
        try {
          await waitCancellable(waitPromise, signal)
        } finally {
          gw.legacyWaiters.delete(wake)
        }
        continue
      }

      await this.closeIdleHostsOnGateway(gatewayBaseUrl, targetDeviceId, false)
      signal?.throwIfAborted()
      if ((gw.legacyActiveHostId !== undefined && gw.legacyActiveHostId !== targetDeviceId)
        || this.hasOtherActiveHostOnGateway(gatewayBaseUrl, targetDeviceId)) {
        continue
      }
      gw.legacyActiveHostId = targetDeviceId
      return (succeeded: boolean) => {
        if (!succeeded && gw.legacyActiveHostId === targetDeviceId) {
          gw.legacyActiveHostId = undefined
        }
        this.wakeLegacyWaiters(gw)
      }
    }
  }
}

function parseModelSelectionValue(value: unknown): ModelSelection | undefined {
  const obj = asRecord(value)
  for (const candidate of [asRecord(obj.next), asRecord(obj.lastUsed), obj]) {
    if (typeof candidate.provider !== 'string' || !candidate.provider
      || typeof candidate.model !== 'string' || !candidate.model) continue
    return {
      provider: candidate.provider,
      model: candidate.model,
      ...(typeof candidate.reasoningEffort === 'string' && candidate.reasoningEffort
        ? { reasoningEffort: candidate.reasoningEffort }
        : {}),
    }
  }
  return undefined
}

function normalizeModelGroups(raw: unknown): ModelProviderGroup[] {
  if (!Array.isArray(raw)) return []
  const groups: ModelProviderGroup[] = []
  for (const item of raw) {
    const group = asRecord(item)
    if (typeof group.id !== 'string' || !group.id || !Array.isArray(group.models)) continue
    const models: ModelProviderGroup['models'] = []
    for (const rawModel of group.models) {
      const m = asRecord(rawModel)
      if (typeof m.id !== 'string' || !m.id) continue
      const reasoningRaw = asRecord(m.reasoning)
      const effortsRaw = Array.isArray(reasoningRaw.efforts) ? reasoningRaw.efforts : []
      const efforts = effortsRaw.flatMap(rawEffort => {
        const eff = asRecord(rawEffort)
        if (typeof eff.id !== 'string' || !eff.id) return []
        return [{
          id: eff.id,
          name: typeof eff.name === 'string' && eff.name ? eff.name : eff.id,
          ...(typeof eff.description === 'string' && eff.description ? { description: eff.description } : {}),
        }]
      })
      const defaultEffort = typeof reasoningRaw.defaultEffort === 'string' && reasoningRaw.defaultEffort
        ? reasoningRaw.defaultEffort : undefined
      models.push({
        id: m.id,
        name: typeof m.name === 'string' && m.name ? m.name : m.id,
        ...(typeof m.description === 'string' && m.description ? { description: m.description } : {}),
        ...(efforts.length ? { reasoning: { efforts, ...(defaultEffort ? { defaultEffort } : {}) } } : {}),
      })
    }
    if (models.length) {
      groups.push({
        id: group.id,
        name: typeof group.name === 'string' && group.name ? group.name : group.id,
        models,
      })
    }
  }
  return groups
}

function normalizePermissionOptions(raw: unknown): PermissionOption[] {
  if (!Array.isArray(raw)) return []
  const options: PermissionOption[] = []
  for (const item of raw) {
    const opt = asRecord(item)
    if (typeof opt.value !== 'string' || !opt.value || typeof opt.name !== 'string' || !opt.name) continue
    options.push({
      value: opt.value,
      name: opt.name,
      ...(typeof opt.description === 'string' && opt.description ? { description: opt.description } : {}),
    })
  }
  return options
}

function normalizeModesControl(raw: unknown): SessionControls['modes'] | undefined {
  const obj = asRecord(raw)
  const list = obj.availableModes
  if (!Array.isArray(list)) return undefined
  const options: SessionModeOption[] = []
  for (const item of list) {
    const mode = asRecord(item)
    if (typeof mode.id !== 'string' || !mode.id || typeof mode.name !== 'string' || !mode.name) continue
    options.push({
      id: mode.id,
      name: mode.name,
      ...(typeof mode.description === 'string' && mode.description ? { description: mode.description } : {}),
    })
  }
  if (!options.length) return undefined
  return {
    ...(typeof obj.currentModeId === 'string' && obj.currentModeId ? { current: obj.currentModeId } : {}),
    options,
  }
}

function normalizePresetOptions(raw: unknown): SessionPresetOption[] {
  if (!Array.isArray(raw)) return []
  const options: SessionPresetOption[] = []
  for (const item of raw) {
    const row = asRecord(item)
    if (typeof row.id !== 'string' || !row.id) continue
    options.push({
      id: row.id,
      name: typeof row.name === 'string' && row.name ? row.name : row.id,
      ...(typeof row.description === 'string' && row.description ? { description: row.description } : {}),
      ...(row.isDefault === true ? { isDefault: true } : {}),
      ...(typeof row.broken === 'string' ? { broken: row.broken } : {}),
    })
  }
  return options
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

const AGENT_INFO_LOG_ENDPOINTS = new Set([
  'agents.workspaces',
  'agents.sessions',
  'agents.history',
  'agents.models',
  'agents.selectModel',
  'agents.controls',
  'agents.open',
  'agents.create',
  'agents.send',
  'agents.interrupt',
])

function agentLogMeta(payload: unknown): Record<string, string> {
  const args = asRecord(asRecord(payload).args)
  const meta: Record<string, string> = {}
  if (typeof args.backend === 'string' && args.backend.length > 0) meta.backend = args.backend.slice(0, 32)
  if (typeof args.hostId === 'string' && args.hostId.length > 0) meta.hostId = shortId(args.hostId)
  if (typeof args.sessionId === 'string' && args.sessionId.length > 0) meta.sessionId = shortId(args.sessionId)
  return meta
}

function remoteRpcErrorCode(error: unknown): string {
  if (error instanceof Error && error.name === 'ZodError') return 'INVALID_INPUT'
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') return error.code
  return safeErrorCode(error)
}

interface AgentCodexReceipt {
  operationId: string
  sessionId?: string
  status: 'pending' | 'accepted' | 'rejected' | 'unknown'
  reason?: string
}

interface AgentCompactionResult {
  remoteOperationId?: string
  status: 'accepted' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unconfirmed' | 'rejected'
  message?: string
  reason?: string
}

interface AgentUploadResult {
  status: 'accepted' | 'rejected' | 'unknown'
  receiptId?: string
  bytes?: number
  reason?: string
}

interface AgentFileUploadResult {
  status: 'accepted' | 'rejected' | 'unknown'
  name?: string
  path?: string
  bytes?: number
  reason?: string
}

function mapCompactionState(raw: unknown): AgentCompactionResult['status'] {
  if (raw === 'accepted' || raw === 'running' || raw === 'succeeded' || raw === 'failed') return raw
  if (raw === 'cancelling') return 'running'
  if (raw === 'cancelled' || raw === 'interrupted') return 'cancelled'
  return 'unconfirmed'
}

interface AgentCodexOpEntry {
  fingerprint: string
  receipt: AgentCodexReceipt
  pending: Promise<AgentCodexReceipt>
}

interface TrackedAgentInteraction {
  targetKey: string
  source: 'harness-event' | 'harness-question' | 'acp' | 'codex'
  streamToken: symbol
  eventClientId?: string
  gateway?: RemoteTypertGateway
  callId?: string
  acpMethod?: string
  timeoutId?: string
  timeoutStop?: AbortController
  holdingTimeout?: boolean
  item: PendingInteraction
}

function agentTargetKey(target: SessionTarget): string {
  return JSON.stringify([target.hostId, target.backend, target.workspaceId, target.sessionId])
}

function normalizeQuestionFields(raw: unknown, fallbackHeader?: string): PendingQuestionField[] {
  if (!Array.isArray(raw)) return []
  const fields: PendingQuestionField[] = []
  for (const [idx, entry] of raw.entries()) {
    const obj = asRecord(entry)
    const prompt = typeof obj.prompt === 'string' && obj.prompt
      ? obj.prompt
      : typeof obj.question === 'string' && obj.question ? obj.question : undefined
    if (!prompt) continue
    const id = typeof obj.id === 'string' && obj.id ? obj.id : `q-${idx + 1}`
    const header = typeof obj.header === 'string' && obj.header ? obj.header : fallbackHeader
    const options = Array.isArray(obj.options)
      ? obj.options.flatMap(opt => {
        const o = asRecord(opt)
        const label = typeof o.label === 'string' && o.label
          ? o.label
          : typeof o.id === 'string' && o.id ? o.id : undefined
        if (!label) return []
        return [{
          label,
          ...(typeof o.description === 'string' && o.description ? { description: o.description } : {}),
        }]
      })
      : undefined
    const multiSelect = obj.multiSelect === true || obj.allowMultiple === true
    fields.push({
      id,
      question: prompt,
      ...(header ? { header } : {}),
      ...(options && options.length > 0 ? { options } : {}),
      ...(multiSelect ? { multiSelect: true } : {}),
    })
  }
  return fields
}

function extractHarnessUserQuestions(value: unknown): PendingInteraction[] {
  const active = asRecord(value).active
  if (!Array.isArray(active)) return []
  const items: PendingInteraction[] = []
  for (const row of active) {
    const obj = asRecord(row)
    const callId = typeof obj.callId === 'string' && obj.callId ? obj.callId : undefined
    const state = obj.state === 'open' || obj.state === 'continued' ? obj.state : undefined
    if (!callId || !state) continue
    const questions = normalizeQuestionFields(obj.questions)
    const requiresNative = isCuaConsentQuestion(questions)
    items.push({
      id: callId,
      kind: 'question',
      requestHandle: callId,
      questions,
      state,
      ...(requiresNative ? { requiresNative: true } : {}),
    })
  }
  return items
}

function maxSeqOfRecords(records: readonly unknown[]): number {
  let max = -1
  for (const raw of records) {
    const seq = asRecord(asRecord(raw).event).seq
    if (typeof seq === 'number' && Number.isSafeInteger(seq) && seq > max) max = seq
  }
  return max
}

function maxSeqOfHistoryLines(lines: readonly { seq: number }[]): number {
  let max = -1
  for (const line of lines) if (line.seq > max) max = line.seq
  return max
}

function extractChunkText(chunk: Record<string, unknown>): string {
  if (typeof chunk.text === 'string') return chunk.text
  if (typeof chunk.delta === 'string') return chunk.delta
  return ''
}

function extractAcpUpdateText(update: Record<string, unknown>): string {
  const content = update.content
  if (typeof content === 'string') return content
  const contentObj = asRecord(content)
  if (typeof contentObj.text === 'string') return contentObj.text
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const item of content) {
      const text = asRecord(item).text
      if (typeof text === 'string' && text) parts.push(text)
    }
    if (parts.length) return parts.join('')
  }
  if (typeof update.text === 'string') return update.text
  if (typeof update.delta === 'string') return update.delta
  return ''
}

function buildAcpSnapshot(historyRaw: unknown) {
  const obj = asRecord(historyRaw)
  const rawEvents = Array.isArray(obj.events) ? obj.events : []
  const wrapped = rawEvents.map(value => {
    const row = asRecord(value)
    return row.type === 'event' || row.type === 'chunks' ? row : { type: 'event', event: row }
  })
  const throughSeq = maxSeqOfRecords(wrapped)
  return buildBoundedSnapshot(wrapped, obj.hasMore === true, throughSeq)
}

class HarnessStreamStatusTracker {
  status: State
  modelRetry?: ModelRetryState
  private running: boolean
  private queued = false
  private failed = false
  private readonly approvals = new Set<string>()
  private readonly questions = new Set<string>()

  constructor(row: Record<string, unknown>) {
    this.running = row.running === true
    this.status = this.running ? 'running' : 'idle'
    this.projection('inbox', asRecord(asRecord(row.projections).values).inbox)
  }

  snapshot(rawRecords: readonly unknown[], inbox: unknown, hasActiveAttempt = false): void {
    for (const raw of rawRecords) this.event(asRecord(asRecord(raw).event))
    if (inbox !== undefined) this.projection('inbox', inbox)
    if (hasActiveAttempt) {
      this.running = true
      this.failed = false
    }
    this.update()
  }

  markRunning(): boolean {
    const prev = this.status
    this.failed = false
    this.running = true
    this.queued = false
    this.update()
    return this.status !== prev
  }

  clearRetry(): boolean {
    if (!this.modelRetry) return false
    this.modelRetry = undefined
    return true
  }

  event(event: Record<string, unknown>): void {
    const data = asRecord(event.data)
    const id = typeof data.id === 'string' ? data.id : undefined
    if (event.type === 'turn/start') {
      this.failed = false
      this.modelRetry = undefined
      this.approvals.clear()
      this.questions.clear()
      this.running = true
      this.queued = false
    } else if (event.type === 'turn/end') {
      this.failed = data.reason === 'error' || data.reason === 'failed'
        || asRecord(data.reason).kind === 'error' || asRecord(data.reason).kind === 'failed'
      this.modelRetry = undefined
      this.approvals.clear()
      this.questions.clear()
      this.running = false
    } else if (event.type === 'llm/retry' && this.running) {
      const retry = data.retry
      const maxRetries = data.maxRetries
      if (typeof retry === 'number' && Number.isSafeInteger(retry) && retry >= 1) {
        const validMax = typeof maxRetries === 'number' && Number.isSafeInteger(maxRetries) && maxRetries >= retry
          ? maxRetries : undefined
        this.modelRetry = {
          attempt: retry,
          ...(validMax !== undefined ? { maxAttempts: validMax } : {}),
        }
      }
    } else if (
      this.modelRetry !== undefined
      && (event.type === 'assistant/chunk' || event.type === 'assistant/message' || event.type === 'tool/call' || event.type === 'step/start')
    ) {
      this.modelRetry = undefined
    } else if (event.type === 'approval/asked' && id) {
      this.approvals.add(id)
    } else if (event.type === 'approval/decided' && id) {
      this.approvals.delete(id)
    }
    const callId = asRecord(asRecord(data.message).source).callId ?? data.callId ?? data.id
    if (event.type === 'tool/call' && (data.name ?? data.toolName) === 'ask_user_question' && typeof callId === 'string') {
      this.questions.add(callId)
    } else if (event.type === 'tool/result' && typeof callId === 'string') {
      this.questions.delete(callId)
    }
    this.update()
  }

  projection(key: string, value: unknown): void {
    if (key === 'inbox') {
      const nextTurn = asRecord(value)['next-turn']
      this.queued = Array.isArray(nextTurn) && nextTurn.length > 0
      this.update()
    }
  }

  private update(): void {
    this.status = this.running && (this.approvals.size > 0 || this.questions.size > 0)
      ? 'needs_user_input'
      : this.running || this.queued ? 'running' : this.failed ? 'failed' : 'idle'
    if (this.status !== 'running') this.modelRetry = undefined
  }
}

function remoteAcpCapabilities(features: RemoteHostFeatures): string[] {
  return [
    ...(features.acpModelLoadsSession ? ['agent.acp.antigravity.model-load.v1'] : []),
    ...(features.acpOpencodeArchive ? ['agent.acp.opencode.archive.v1'] : []),
    ...(features.acpHistoryPage ? ['agent.acp.history.page.v1'] : []),
  ]
}

export { probeRemoteHostFeatures, remoteHostFeatures } from './client-capabilities.js'
export { ClientModeError } from './client-runtime-contract.js'
export type { HostAuthorizationControl, HostConnectionHandle, HostConnectionRpc, RemoteDeviceView, RemoteDirectoryEntry, RemoteDirectoryListing, RemoteHostFeatures, RemoteWorkspaceView } from './client-runtime-contract.js'
