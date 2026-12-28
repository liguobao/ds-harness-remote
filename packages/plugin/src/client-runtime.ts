import { AGENT_SHARE_SCOPE } from '@ds-harness-remote/protocol'
import { connectPluginStream } from './plugin-stream.js'
import type { ServerResponse } from 'node:http'
import { DesktopWorkspaceDownload } from './desktop-workspace-download.js'
import { parseCodexSessionId } from './codex/session-id.js'
import { uploadRemoteBuffer } from './remote-file-upload.js'
import { formatWorkspaceUploadBytes, workspaceUploadMaxBytes } from './workspace-transfer-limits.js'
import { withLocalMentions } from './local-mention-upload.js'
import type { ControlResult } from './control-result.js'
import { AgentAcpClient, CodexRemoteClient } from '@ds-harness-remote/client-core'
import { attentionAckUnreadRequestSchema } from '@ds-harness-remote/protocol'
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
import { CodexManualOrder } from './codex/virtual-order.js'
import { codexImageDimensions } from './codex/codex-image-codec.js'
import type { ResolvedConfig } from './config.js'
import type { HostWebServerLike } from './control-route.js'
import { registerControlRoute } from './control-route.js'
import { legacyDesktopTarget } from './harness-carrier-compat.js'
import { harnessSessionGeneration, hasWorkspaceLocation } from './harness-version.js'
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
import { FederatedSessions } from './federated-sessions.js'
import { RemoteSessionTools, type SessionToolOperation } from './remote-session-tools.js'
import type { AccountVerification, OAuthProvider } from './server-api.js'
import { ClientServerApi } from './server-api.js'
import type { RemoteTypertGatewayTarget, TypertGatewayLike } from './typert-gateway-contract.js'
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

function isRemoteAlive(remote: ConnectedRemote): boolean {
  return remote.client.getStats?.().connected !== false
}

interface FederatedVirtualEntry {
  readonly gateway: CodexVirtualHarness | AcpVirtualHarness
  readonly remote: ConnectedRemote
  readonly targetDeviceId: string
  readonly backend: string
  readonly workspaceId: string
}

export class ClientModeRuntime {
  async acceptAgentShareInvite(code: string, signal?: AbortSignal) {
    this.assertHostAuthorizationForDeviceDiscovery()
    await this.ensureIdentity()
    return this.server.acceptAgentShareInvite(code, signal)
  }

  async receivedAgentShares(signal?: AbortSignal) {
    this.assertHostAuthorizationForDeviceDiscovery()
    await this.ensureIdentity()
    return this.server.agentShares(signal)
  }

  async openPluginStream(ctx: import('@deepseek-ai/cordis').Context, deviceId: string, packageName: string, endpoint: string, signal?: AbortSignal) {
    if (!deviceId || deviceId.trim() !== deviceId || this.closed || this.host?.hostStatus().pairingHostOnly) {
      throw new Error('Invalid plugin stream target')
    }
    const lifetime = new AbortController()
    const dispose = ctx.effect(() => () => lifetime.abort())
    const combined = AbortSignal.any([lifetime.signal, this.sessionLifetime.signal, ...(signal ? [signal] : [])])
    let remote: ConnectedRemote | undefined
    let shared = false
    const release = () => {
      if (remote && shared) void remote.client.close().catch(() => undefined)
      else if (remote) this.releaseBorrowRemote(remote)
      remote = undefined
      void dispose()
    }
    try {
      combined.throwIfAborted()
      try {
        remote = await this.acquireBorrowRemote(deviceId, combined)
      } catch (error) {
        if (!(error instanceof ClientModeError) || error.code !== 'MEMBERSHIP_REQUIRED'
          || packageName !== 'dsh-agent-share' || endpoint !== AGENT_SHARE_SCOPE) throw error
        const grants = (await this.receivedAgentShares(combined)).filter(grant => grant.hostDeviceId === deviceId)
        if (grants.length !== 1) throw error
        // Never put a restricted channel into the ordinary UI/tools/borrow pool.
        shared = true
        remote = await this.connection.connect(deviceId, combined, { background: true, share: grants[0]! })
      }
      if (remote.target.deviceId !== deviceId || !remote.features.pluginStream || (!shared && this.peerSlots.get(deviceId)?.remote !== remote)) {
        throw new Error('Plugin stream unavailable')
      }
      return await connectPluginStream(remote.client, deviceId, packageName, endpoint, combined, release)
    } catch (error) {
      release()
      throw error
    }
  }

  private async connect(targetDeviceId: string, signal?: AbortSignal): Promise<ConnectedRemote> {
    const lifetime = this.remoteLifetime.signal
    const connectionSignal = signal === undefined ? lifetime : AbortSignal.any([lifetime, signal])
    return this.acquirePeerRemote(targetDeviceId, connectionSignal, { foreground: true, leaseKind: 'tool' })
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
  private codexCommandLocale = 'en'
  private codexVirtual?: CodexVirtualHarness
  private codexVirtualSelection?: { targetDeviceId: string; workspaceId: string }
  private readonly codexOpenedSessions = new Map<string, string>()
  private codexOpenGeneration = 0
  private cursorVirtual?: AcpVirtualHarness
  private cursorVirtualSelection?: { targetDeviceId: string; workspaceId: string; backend: string }
  private readonly acpOpenedSessions = new Map<string, string>()
  private acpVirtualBackend = 'cursor'
  private readonly remoteHistoryCaches = new Map<string, RemoteSessionHistoryCache>()
  private readonly codexViews = new Map<string, { history: CodexSessionHistoryCache; order: CodexManualOrder }>()
  private readonly acpViews = new Map<string, { history: AcpSessionHistoryCache; sessionOrders: Map<string, string[]> }>()
  /** Selected non-DSH Workspaces bridged into the local Session view. */
  private readonly federatedVirtuals = new Map<string, FederatedVirtualEntry>()
  private federationEpoch = 0
  private federationAbort = new AbortController()
  /** Per-Host invalidation keeps a transport loss from cancelling another Host's selection. */
  private readonly federationTargetEpochs = new Map<string, number>()
  private readonly federationTargetAborts = new Map<string, AbortController>()
  private federationMutationQueue: Promise<void> = Promise.resolve()
  private readonly gatewaySwitch: TypertGatewaySwitch
  private readonly federation: FederatedSessions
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
      const devices = await this.devices(undefined, false)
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
      activeBackend: () => owner.status().backend,
      devices: () => owner.devices(undefined, false),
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
      setCodexCommandLocale: locale => {
        owner.codexCommandLocale = locale
        owner.codexVirtual?.setCommandLocale(locale)
      },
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
      clearFederatedHosts: () => owner.clearFederatedHosts(),
      removeFederatedWorkspace: (...args) => owner.removeFederatedWorkspace(...args),
      applyFederatedSelection: (...args) => owner.applyFederatedSelection(...args),
    })
    this.codexStreamBridge = new ClientCodexStreams({
      activeRemote: (...args) => owner.activeRemote(...args),
      get codexStreams() { return owner.codexStreams },
      get host() { return owner.host },
    })

    this.gatewaySwitch = new TypertGatewaySwitch(typertGateway)
    this.attentionFollow = new ClientAttentionFollow(logger)
    this.federation = new FederatedSessions({
      invoke: async (deviceId, request) => {
        const entry = this.federatedVirtuals.get(deviceId)
        if (entry !== undefined) {
          return await this.federatedVirtualTarget(entry).invoke({
            ...request, signal: request.signal ?? this.sessionLifetime.signal,
          })
        }
        return await this.withToolRemote(
          deviceId,
          request.signal ?? this.sessionLifetime.signal,
          async (remote, activeSignal) => await this.federatedRemoteTarget(remote).invoke({ ...request, signal: activeSignal }),
        )
      },
      dispatch: async (deviceId, endpoint, payload, signal) => {
        const entry = this.federatedVirtuals.get(deviceId)
        if (entry !== undefined) return await this.federatedVirtualTarget(entry).dispatch(endpoint, payload, signal)
        return await this.withToolRemote(
          deviceId,
          signal,
          async (remote, activeSignal) => await this.federatedRemoteTarget(remote).dispatch(endpoint, payload, activeSignal),
        )
      },
      open: async (deviceId, endpoint, payload, signal) => await this.openFederatedStream(deviceId, endpoint, payload, signal),
    }, {
      onRemoteFailure: (operation, host, error) => {
        this.logger.warn('federated Remote request failed', {
          operation,
          targetDeviceId: shortId(host.deviceId),
          code: safeErrorCode(error),
        })
      },
    })
    this.gatewaySwitch.setFederation(this.federation)
  }

  private openFederatedStream(
    deviceId: string,
    endpoint: string,
    payload: unknown,
    signal: AbortSignal,
  ): AsyncIterable<unknown> {
    const self = this
    return (async function* () {
      const activeSignal = AbortSignal.any([signal, self.sessionLifetime.signal])
      self.assertHostAuthorizationForDeviceDiscovery()
      if (self.closed) throw new ClientModeError('CANCELLED', 'The Remote runtime is closed.')
      const entry = self.federatedVirtuals.get(deviceId)
      if (entry !== undefined) {
        const stream = await self.federatedVirtualTarget(entry).open(endpoint, payload, activeSignal)
        for await (const frame of stream) {
          if (activeSignal.aborted) break
          yield frame
        }
        return
      }
      const remote = await self.acquirePeerRemote(deviceId, activeSignal, { foreground: false, leaseKind: 'tool' })
      try {
        const stream = await self.federatedRemoteTarget(remote).open(endpoint, payload, activeSignal)
        for await (const frame of stream) {
          if (activeSignal.aborted) break
          yield frame
        }
      } finally {
        self.releaseToolLease(remote)
      }
    })()
  }

  private federatedRemoteTarget(remote: ConnectedRemote): RemoteTypertGatewayTarget {
    const gateway = this.remoteTypertGateway(remote)
    return withLocalMentions(hasWorkspaceLocation(remote.harnessVersion) ? gateway : legacyDesktopTarget(gateway))
  }

  private federatedVirtualTarget(entry: FederatedVirtualEntry): RemoteTypertGatewayTarget {
    const virtual = entry.gateway
    return withLocalMentions(legacyDesktopTarget(virtual), {
      remote: entry.remote,
      resolveRoot: (sessionId, signal) => virtual.assertDesktopUploadSession(sessionId, signal),
      assertCurrent: () => {
        if (this.closed || this.sessionLifetime.signal.aborted
          || ![...this.federatedVirtuals.values()].includes(entry)) {
          throw new ClientModeError('REMOTE_NOT_CONNECTED', 'The selected remote workspace changed.')
        }
      },
    })
  }

  async start(): Promise<void> {
    if (this.closed) throw new Error('client remote-mode runtime is closed')
    this.started = true
    if (this.host?.hostStatus().pairingHostOnly) { this.gatewaySwitch.install(); return }
    const identity = await this.ensureIdentity()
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

  clearFederatedHosts(): Record<string, unknown> {
    this.invalidateFederationOperations()
    this.federation.clear()
    void this.closeFederatedVirtuals()
    return this.status()
  }

  /** Invalidate in-flight federation mutations without disturbing other modes. */
  private invalidateFederationOperations(): void {
    const reason = new ClientModeError('CANCELLED', 'The federated Workspace selection was superseded or closed.')
    this.federationEpoch += 1
    this.federationAbort.abort(reason)
    this.federationAbort = new AbortController()
    for (const abort of this.federationTargetAborts.values()) abort.abort(reason)
    this.federationTargetAborts.clear()
    this.federationTargetEpochs.clear()
  }

  private federationTargetSignal(targetDeviceId: string): AbortSignal {
    let abort = this.federationTargetAborts.get(targetDeviceId)
    if (abort === undefined) {
      abort = new AbortController()
      this.federationTargetAborts.set(targetDeviceId, abort)
    }
    return abort.signal
  }

  private federationTargetEpoch(targetDeviceId: string): number {
    return this.federationTargetEpochs.get(targetDeviceId) ?? 0
  }

  private invalidateFederationTarget(targetDeviceId: string): void {
    this.federationTargetEpochs.set(targetDeviceId, this.federationTargetEpoch(targetDeviceId) + 1)
    const abort = this.federationTargetAborts.get(targetDeviceId)
    this.federationTargetAborts.delete(targetDeviceId)
    abort?.abort(new ClientModeError('CANCELLED', 'The federated Workspace selection was superseded or disconnected.'))
  }

  private enqueueFederationMutation<T>(mutation: () => Promise<T>): Promise<T> {
    const run = this.federationMutationQueue.then(mutation, mutation)
    this.federationMutationQueue = run.then(() => undefined, () => undefined)
    return run
  }

  private assertFederationCurrent(
    epoch: number,
    sourceAbort: AbortSignal,
    targetDeviceId: string,
    targetEpoch: number,
  ): void {
    if (epoch !== this.federationEpoch || sourceAbort.aborted
      || targetEpoch !== this.federationTargetEpoch(targetDeviceId)) {
      throw new ClientModeError('CANCELLED', 'The federated Workspace selection was superseded or closed.')
    }
  }

  private federatedVirtualKey(deviceId: string, backend: string, workspaceId: string): string {
    return `${deviceId}#virtual#${backend}#${workspaceId}`
  }

  private closeFederatedVirtuals(): Promise<void> {
    const entries = [...this.federatedVirtuals.entries()]
    this.federatedVirtuals.clear()
    for (const [key] of entries) this.federation.remove(key)
    return Promise.allSettled(entries.map(async ([, entry]) => {
      try { await entry.gateway.close() } finally { this.releaseToolLease(entry.remote, true) }
    })).then(() => undefined)
  }

  private discardFederatedVirtual(entry: FederatedVirtualEntry): Promise<void> {
    return entry.gateway.close().catch(() => undefined).finally(() => this.releaseToolLease(entry.remote, true))
  }

  private async createFederatedVirtual(
    targetDeviceId: string,
    backend: string,
    workspaceId: string,
    activeSignal: AbortSignal,
    createPath?: string,
  ): Promise<{ entry: FederatedVirtualEntry; workspace?: unknown }> {
    const remote = await this.acquirePeerRemote(targetDeviceId, activeSignal, { foreground: false, leaseKind: 'tool' })
    let virtual: CodexVirtualHarness | AcpVirtualHarness | undefined
    let resolvedWorkspaceId = workspaceId
    let workspace: unknown
    try {
      await this.refreshRemoteFeatures(remote)
      activeSignal.throwIfAborted()
      this.assertLocalHarnessCarrierAvailable()
      if (backend === 'codex') {
        if (remote.features.codex !== true) {
          throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not provide CodeX workspaces.')
        }
        const view = this.codexView(remote.target.deviceId)
        const codex = CodexVirtualHarness.remote(remote.client, {
          deviceId: remote.target.deviceId, name: remote.target.name,
        }, harnessSessionGeneration(this.host?.localHarnessVersion?.()), this.remoteTypertGateway(remote),
        view.history, remote.features, view.order)
        virtual = codex
        workspace = await codex.selectWorkspace(workspaceId, activeSignal)
      } else {
        if (!hasAcpFeature(remote.features, backend)) {
          throw new ClientModeError('FEATURE_NOT_SUPPORTED', `The selected Host does not provide ${backend} workspaces.`)
        }
        const view = this.acpView(remote.target.deviceId, backend)
        const acp = AcpVirtualHarness.remote(remote.client, {
          deviceId: remote.target.deviceId, name: remote.target.name,
        }, backend, remoteAcpCapabilities(remote.features), this.remoteTypertGateway(remote), view.history, view.sessionOrders)
        virtual = acp
        if (createPath === undefined) {
          await acp.selectWorkspace(workspaceId, activeSignal)
        } else {
          workspace = await acp.selectOrCreateWorkspace(createPath, undefined, activeSignal)
          resolvedWorkspaceId = (workspace as { workspaceId: string }).workspaceId
        }
      }
      activeSignal.throwIfAborted()
      return {
        entry: {
          gateway: virtual,
          remote,
          targetDeviceId: remote.target.deviceId,
          backend,
          workspaceId: resolvedWorkspaceId,
        },
        ...(workspace === undefined ? {} : { workspace }),
      }
    } catch (error) {
      if (virtual !== undefined) await virtual.close().catch(() => undefined)
      this.releaseToolLease(remote, true)
      throw error
    }
  }

  /**
   * Add one selected Codex/ACP Workspace to the local composite Session view.
   * The virtual Harness stays leased until the Host is disconnected.
   */
  async addFederatedWorkspace(targetDeviceId: string, backend: string, workspaceId: string, signal?: AbortSignal): Promise<void> {
    const epoch = this.federationEpoch
    const sourceAbort = this.federationAbort.signal
    const targetEpoch = this.federationTargetEpoch(targetDeviceId)
    const targetSignal = this.federationTargetSignal(targetDeviceId)
    const callerSignal = signal ?? this.sessionLifetime.signal
    await this.enqueueFederationMutation(async () => {
      this.assertFederationCurrent(epoch, sourceAbort, targetDeviceId, targetEpoch)
      const key = this.federatedVirtualKey(targetDeviceId, backend, workspaceId)
      if (this.federatedVirtuals.has(key)) return
      const activeSignal = AbortSignal.any([callerSignal, sourceAbort, targetSignal, this.sessionLifetime.signal])
      const { entry } = await this.createFederatedVirtual(targetDeviceId, backend, workspaceId, activeSignal)
      try {
        this.assertFederationCurrent(epoch, sourceAbort, targetDeviceId, targetEpoch)
        activeSignal.throwIfAborted()
        // A virtual source only projects its selected backend Workspace. It
        // does not implicitly select every native DSH Workspace of the Host.
        this.federatedVirtuals.set(key, entry)
        this.federation.add(key, entry.remote.target.name, [workspaceId], true)
        this.logger.info('Remote Workspace added to the local Session view', { backend })
      } catch (error) {
        await this.discardFederatedVirtual(entry)
        throw error
      }
    })
  }

  /** Apply one complete checked Workspace set for a Host in a single operation. */
  async applyFederatedSelection(
    targetDeviceId: string,
    dshWorkspaceIds: readonly string[],
    workspaces: ReadonlyArray<{ backend: string; workspaceId: string }>,
    signal?: AbortSignal,
  ): Promise<void> {
    const epoch = this.federationEpoch
    const sourceAbort = this.federationAbort.signal
    const targetEpoch = this.federationTargetEpoch(targetDeviceId)
    const targetSignal = this.federationTargetSignal(targetDeviceId)
    const callerSignal = signal ?? this.sessionLifetime.signal
    await this.enqueueFederationMutation(async () => {
      this.assertFederationCurrent(epoch, sourceAbort, targetDeviceId, targetEpoch)
      const activeSignal = AbortSignal.any([callerSignal, sourceAbort, targetSignal, this.sessionLifetime.signal])
      const desired = new Map<string, { backend: string; workspaceId: string }>()
      for (const workspace of workspaces) {
        desired.set(`${workspace.backend}\u0000${workspace.workspaceId}`, workspace)
      }
      let hostName = ''
      await this.withToolRemote(targetDeviceId, activeSignal, async (remote, callSignal) => {
        this.assertRemoteCompatible(remote)
        hostName = remote.target.name
        callSignal.throwIfAborted()
      })
      this.assertFederationCurrent(epoch, sourceAbort, targetDeviceId, targetEpoch)
      activeSignal.throwIfAborted()
      const staged: Array<{ key: string; entry: FederatedVirtualEntry }> = []
      try {
        for (const workspace of desired.values()) {
          const key = this.federatedVirtualKey(targetDeviceId, workspace.backend, workspace.workspaceId)
          if (this.federatedVirtuals.has(key)) continue
          this.assertFederationCurrent(epoch, sourceAbort, targetDeviceId, targetEpoch)
          activeSignal.throwIfAborted()
          staged.push({
            key,
            entry: (await this.createFederatedVirtual(targetDeviceId, workspace.backend, workspace.workspaceId, activeSignal)).entry,
          })
        }
        this.assertFederationCurrent(epoch, sourceAbort, targetDeviceId, targetEpoch)
        activeSignal.throwIfAborted()
      } catch (error) {
        await Promise.allSettled(staged.map(item => this.discardFederatedVirtual(item.entry)))
        throw error
      }
      // From here on every state change is synchronous. Only install the new
      // selection after every requested virtual source has validated.
      for (const item of staged) {
        this.federatedVirtuals.set(item.key, item.entry)
        this.federation.add(item.key, item.entry.remote.target.name, [item.entry.workspaceId], true)
      }
      for (const [key, entry] of [...this.federatedVirtuals.entries()]) {
        if (entry.targetDeviceId === targetDeviceId
          && !desired.has(`${entry.backend}\u0000${entry.workspaceId}`)) {
          this.closeFederatedVirtual(key)
        }
      }
      if (dshWorkspaceIds.length === 0 && desired.size === 0) {
        this.federation.remove(targetDeviceId)
      } else {
        this.federation.add(targetDeviceId, hostName, dshWorkspaceIds)
      }
      this.logger.info('Federated Workspace selection applied', {
        dshWorkspaceIds,
        virtualWorkspaces: [...desired.values()].map(workspace => workspace.backend),
      })
    })
  }

  private closeFederatedVirtual(key: string): void {
    const entry = this.federatedVirtuals.get(key)
    if (entry === undefined) return
    this.federatedVirtuals.delete(key)
    this.federation.remove(key)
    void entry.gateway.close().catch(() => undefined).finally(() => this.releaseToolLease(entry.remote, true))
  }

  removeFederatedWorkspace(targetDeviceId: string, backend: string, workspaceId: string): Record<string, unknown> {
    // Removing is a selection change: any add/apply for this Host still in
    // flight must not commit after this point.
    this.invalidateFederationTarget(targetDeviceId)
    const key = this.federatedVirtualKey(targetDeviceId, backend, workspaceId)
    this.closeFederatedVirtual(key)
    const selection = this.federation.workspaceSelection(targetDeviceId)
    if (selection !== undefined && selection.length === 0
      && ![...this.federatedVirtuals.values()].some(entry => entry.targetDeviceId === targetDeviceId)) {
      this.federation.remove(targetDeviceId)
    }
    return this.status()
  }

  authorizeHostByDefault(): Promise<void> {
    if (this.defaultHostAuthorization) return this.defaultHostAuthorization
    const pending = this.ensureHostAuthorization().finally(() => {
      if (this.defaultHostAuthorization === pending) this.defaultHostAuthorization = undefined
    })
    this.defaultHostAuthorization = pending
    return pending
  }

  private invalidateHostEnrollment(): void {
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
      (ticket, response) => this.serveWorkspaceDownload(ticket, response))
  }

  status(): Record<string, unknown> {
    const targetStatus = this.gatewaySwitch.status()
    return {
      available: this.config.serverUrl !== undefined,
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
      federatedHosts: this.federation.list(),
      sessionAggregation: this.config.sessionAggregation?.enabled === true,
      federatedWorkspaces: [...this.federatedVirtuals.values()].map(({ targetDeviceId, backend, workspaceId }) => ({
        targetDeviceId, backend, workspaceId,
      })),
      federatedDshWorkspaces: Object.fromEntries(
        [...new Set(this.federation.list()
          .filter(host => !this.federatedVirtuals.has(host.deviceId))
          .map(host => host.deviceId))]
          .map(deviceId => [deviceId, this.federation.workspaceSelection(deviceId)] as const)
          .filter((entry): entry is readonly [string, string[]] => entry[1] !== undefined),
      ),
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

  async devices(signal?: AbortSignal, includeShares = true): Promise<RemoteDeviceView[]> {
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
    if (includeShares) {
      // Older Servers lack this optional directory. Never lose ordinary peers.
      const grants = await this.receivedAgentShares(signal).catch(() => [])
      const known = new Set(devices.map(device => device.deviceId))
      for (const grant of grants) {
        signal.throwIfAborted()
        if (known.has(grant.hostDeviceId)) continue
        known.add(grant.hostDeviceId)
        const online = await this.server.discoverShareGateway(grant, signal).then(() => true, () => false)
        devices.push({ deviceId: grant.hostDeviceId, name: grant.hostName, platform: 'unknown',
          authorization: 'agent-share', grantId: grant.grantId, expiresAt: grant.expiresAt, online })
      }
      signal.throwIfAborted()
      this.assertHostAuthorizationForDeviceDiscovery()
    }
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
    this.invalidateHostEnrollment()
    this.sessionTools.invalidate()
    this.federation.clear()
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

  async setMode(mode: HarnessMode, targetDeviceId?: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (mode === 'local') {
      this.federation.clear()
      await this.leaveRemote()
      this.logger.info('Harness target switched', { mode: 'local' })
      return this.status()
    }
    if (targetDeviceId === undefined || targetDeviceId.length === 0) {
      throw new ClientModeError('INVALID_MESSAGE', 'A targetDeviceId is required for remote mode.')
    }
    if (this.config.sessionAggregation?.enabled === true) {
      await this.federateHost(targetDeviceId, signal)
      return this.status()
    }
    signal = this.beginSelection(signal)
    const lifetime = this.remoteLifetime.signal
    const { remote: next, release } = await this.acquireForegroundRemote(targetDeviceId, signal)
    let committed = false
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
        throw new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.')
      }
      this.pinUiRemote(next)
      committed = true
      this.connected = next
      this.attentionFollow.sync(next)
      this.connection.clearConnectionProgress(next.progressRunId)
      this.pendingWorkspaceSelection = undefined
      await this.closeCodexVirtual()
      this.assertRemoteCurrent(next, signal)
      await this.closeCursorVirtual()
      this.assertRemoteCurrent(next, signal)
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
    return readRemoteWorkspaceBaseline(new RemoteTypertGateway(remote.client), signal, 'recent')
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

  async openRemoteWorkspace(targetDeviceId: string, path: string, signal?: AbortSignal, existingWorkspaceId?: string): Promise<Record<string, unknown>> {
    if (existingWorkspaceId === undefined && path.trim() === '') throw new ClientModeError('INVALID_MESSAGE', 'A remote working directory is required.')
    if (this.config.sessionAggregation?.enabled === true) {
      // Aggregated view never replaces the Gateway target. Selecting an
      // existing Workspace by id must not ask the Host to create a directory
      // from a possibly stale client path.
      await this.federateHost(targetDeviceId, signal, existingWorkspaceId === undefined ? path : undefined)
      return this.status()
    }
    const remote = await this.ensureConnected(targetDeviceId, signal)
    this.assertRemoteCompatible(remote)
    const gateway = new RemoteTypertGateway(remote.client)
    let workspace: { workspace: unknown; created: boolean }
    if (existingWorkspaceId !== undefined) {
      const rows = await readRemoteWorkspaceBaseline(gateway, signal)
      const existing = rows.find(row => row.workspaceId === existingWorkspaceId)
      if (existing === undefined) throw new ClientModeError('WORKSPACE_NOT_FOUND', 'The selected remote Workspace is no longer available.')
      // The Host already owns this Workspace. Opening it is a read-only
      // selection, not workspace/create with a client-provided directory.
      workspace = { workspace: existing, created: false }
    } else {
      workspace = await gateway.invoke({
        namespace: 'workspace', method: 'create',
        args: { request: { path } },
        ...(signal === undefined ? {} : { signal }),
      }) as { workspace: unknown; created: boolean }
    }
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
    const workspaces = await discoverCodexVirtualWorkspaces(new CodexRemoteClient(remote.client), signal, 'recent')
    this.codexViews.get(targetDeviceId)?.order.apply(workspaces)
    return workspaces
  }

  async openCodexWorkspace(
    targetDeviceId: string,
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (this.config.sessionAggregation?.enabled === true) {
      await this.addFederatedWorkspace(targetDeviceId, 'codex', workspaceId, signal)
      return this.status()
    }
    const generation = ++this.codexOpenGeneration
    const remote = await this.ensureConnected(targetDeviceId, signal, () => this.codexOpenGeneration === generation)
    const assertCurrent = (): void => {
      signal?.throwIfAborted()
      if (this.closed || this.connected !== remote || this.codexOpenGeneration !== generation) {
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
    }, harnessSessionGeneration(this.host?.localHarnessVersion?.()), this.remoteTypertGateway(remote), view.history, remote.features, view.order)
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
    if (this.config.sessionAggregation?.enabled === true) {
      const epoch = this.federationEpoch
      const sourceAbort = this.federationAbort.signal
      const targetEpoch = this.federationTargetEpoch(targetDeviceId)
      const targetSignal = this.federationTargetSignal(targetDeviceId)
      const callerSignal = signal ?? this.sessionLifetime.signal
      return await this.enqueueFederationMutation(async () => {
        this.assertFederationCurrent(epoch, sourceAbort, targetDeviceId, targetEpoch)
        const activeSignal = AbortSignal.any([callerSignal, sourceAbort, targetSignal, this.sessionLifetime.signal])
        let workspaceId: string | undefined
        await this.withToolRemote(targetDeviceId, activeSignal, async (remote, callSignal) => {
          await this.refreshRemoteFeatures(remote)
          callSignal.throwIfAborted()
          if (!remote.features.codex) {
            throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not provide CodeX workspaces.')
          }
          this.assertLocalHarnessCarrierAvailable()
          const result = record(await new CodexRemoteClient(remote.client).request('project/create', {
            name: remoteWorkspaceTitle(trimmedPath),
            roots: [{ path: trimmedPath }],
            idempotencyKey: uuidV7(),
          }, callSignal))
          const project = record(result.project)
          if (typeof project.id !== 'string' || project.id.length === 0) {
            throw new ClientModeError('INVALID_MESSAGE', 'The Host returned an invalid CodeX project.')
          }
          workspaceId = codexProjectWorkspaceId(project.id)
        })
        this.assertFederationCurrent(epoch, sourceAbort, targetDeviceId, targetEpoch)
        activeSignal.throwIfAborted()
        if (workspaceId === undefined) {
          throw new ClientModeError('INVALID_MESSAGE', 'The Host returned an invalid CodeX project.')
        }
        const created = await this.createFederatedVirtual(targetDeviceId, 'codex', workspaceId, activeSignal)
        try {
          this.assertFederationCurrent(epoch, sourceAbort, targetDeviceId, targetEpoch)
          activeSignal.throwIfAborted()
          const { entry } = created
          const key = this.federatedVirtualKey(targetDeviceId, 'codex', entry.workspaceId)
          if (this.federatedVirtuals.has(key)) {
            await this.discardFederatedVirtual(entry)
          } else {
            this.federatedVirtuals.set(key, entry)
            this.federation.add(key, entry.remote.target.name, [entry.workspaceId], true)
          }
          this.logger.info('codex virtual workspace created', { targetDeviceId: shortId(entry.remote.target.deviceId) })
          return { ...this.status(), workspace: created.workspace }
        } catch (error) {
          await this.discardFederatedVirtual(created.entry)
          throw error
        }
      })
    }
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
    if (this.config.sessionAggregation?.enabled === true) {
      await this.addFederatedWorkspace(targetDeviceId, backend, workspaceId, signal)
      return this.status()
    }
    const remote = await this.ensureConnected(targetDeviceId, signal)
    await this.refreshRemoteFeatures(remote)
    if (!hasAcpFeature(remote.features, backend)) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', `The selected Host does not provide ${backend} workspaces.`)
    }
    this.assertLocalHarnessCarrierAvailable()
    const view = this.acpView(remote.target.deviceId, backend)
    const virtual = AcpVirtualHarness.remote(
      remote.client,
      {
        deviceId: remote.target.deviceId,
        name: remote.target.name,
      },
      backend,
      remoteAcpCapabilities(remote.features),
      this.remoteTypertGateway(remote),
      view.history, view.sessionOrders,
    )
    let workspace: AcpVirtualWorkspaceView
    try {
      try {
        workspace = await virtual.selectWorkspace(workspaceId, signal)
      } catch {
        this.assertRemoteCurrent(remote, signal)
        throw new ClientModeError('WORKSPACE_NOT_FOUND', `The selected ${backend} workspace is no longer available.`)
      }
      this.assertRemoteCurrent(remote, signal)
      await this.closeCodexVirtual()
      this.assertRemoteCurrent(remote, signal)
      await this.closeCursorVirtual()
      this.assertRemoteCurrent(remote, signal)
      const selectionKey = JSON.stringify([remote.target.deviceId, backend, workspace.workspaceId])
      const rememberedSessionId = this.acpOpenedSessions.get(selectionKey)
      const preferredSessionId = rememberedSessionId === undefined
        ? await virtual.preferredSessionId()
        : await virtual.preferredSessionId(rememberedSessionId)
      this.assertRemoteCurrent(remote, signal)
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
    if (this.config.sessionAggregation?.enabled === true) {
      const epoch = this.federationEpoch
      const sourceAbort = this.federationAbort.signal
      const targetEpoch = this.federationTargetEpoch(targetDeviceId)
      const targetSignal = this.federationTargetSignal(targetDeviceId)
      const callerSignal = signal ?? this.sessionLifetime.signal
      return await this.enqueueFederationMutation(async () => {
        this.assertFederationCurrent(epoch, sourceAbort, targetDeviceId, targetEpoch)
        const activeSignal = AbortSignal.any([callerSignal, sourceAbort, targetSignal, this.sessionLifetime.signal])
        const created = await this.createFederatedVirtual(targetDeviceId, backend, '', activeSignal, trimmedPath)
        try {
          this.assertFederationCurrent(epoch, sourceAbort, targetDeviceId, targetEpoch)
          activeSignal.throwIfAborted()
          const { entry } = created
          const key = this.federatedVirtualKey(targetDeviceId, backend, entry.workspaceId)
          if (this.federatedVirtuals.has(key)) {
            await this.discardFederatedVirtual(entry)
          } else {
            this.federatedVirtuals.set(key, entry)
            this.federation.add(key, entry.remote.target.name, [entry.workspaceId], true)
          }
          this.logger.info(`${backend} virtual workspace created`, { targetDeviceId: shortId(entry.remote.target.deviceId) })
          return { ...this.status(), workspace: created.workspace }
        } catch (error) {
          await this.discardFederatedVirtual(created.entry)
          throw error
        }
      })
    }
    const remote = await this.ensureConnected(targetDeviceId, signal)
    await this.refreshRemoteFeatures(remote)
    if (!hasAcpFeature(remote.features, backend)) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', `The selected Host does not provide ${backend} workspaces.`)
    }
    this.assertLocalHarnessCarrierAvailable()
    const view = this.acpView(remote.target.deviceId, backend)
    const virtual = AcpVirtualHarness.remote(
      remote.client,
      {
        deviceId: remote.target.deviceId,
        name: remote.target.name,
      },
      backend,
      remoteAcpCapabilities(remote.features),
      this.remoteTypertGateway(remote),
      view.history, view.sessionOrders,
    )
    try {
      const workspace = await virtual.selectOrCreateWorkspace(trimmedPath, undefined, signal)
      this.assertRemoteCurrent(remote, signal)
      await this.closeCodexVirtual()
      this.assertRemoteCurrent(remote, signal)
      await this.closeCursorVirtual()
      this.assertRemoteCurrent(remote, signal)
      this.cursorVirtual = virtual
      this.cursorVirtualSelection = { targetDeviceId: remote.target.deviceId, workspaceId: workspace.workspaceId, backend }
      this.acpVirtualBackend = backend
      this.selectVirtualTarget(virtual, remote)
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
      && (pending.backend ?? 'harness') === (selection.backend ?? 'harness')) {
      this.pendingWorkspaceSelection = undefined
    }
    return this.status()
  }

  private async federateHost(targetDeviceId: string, signal?: AbortSignal, createWorkspacePath?: string): Promise<void> {
    const epoch = this.federationEpoch
    const sourceAbort = this.federationAbort.signal
    const targetEpoch = this.federationTargetEpoch(targetDeviceId)
    const targetSignal = this.federationTargetSignal(targetDeviceId)
    const callerSignal = signal ?? this.sessionLifetime.signal
    await this.enqueueFederationMutation(async () => {
      this.assertFederationCurrent(epoch, sourceAbort, targetDeviceId, targetEpoch)
      const activeSignal = AbortSignal.any([callerSignal, sourceAbort, targetSignal, this.sessionLifetime.signal])
      let createdWorkspaceId: string | undefined
      await this.withToolRemote(targetDeviceId, activeSignal, async (remote, callSignal) => {
        this.assertRemoteCompatible(remote)
        if (createWorkspacePath !== undefined) {
          const created = await this.remoteTypertGateway(remote).invoke({
            namespace: 'workspace', method: 'create', args: { request: { path: createWorkspacePath } }, signal: callSignal,
          }) as { workspace?: unknown }
          createdWorkspaceId = workspaceRecordId(created.workspace)
        }
        callSignal.throwIfAborted()
        this.assertFederationCurrent(epoch, sourceAbort, targetDeviceId, targetEpoch)
        const currentSelection = this.federation.workspaceSelection(remote.target.deviceId)
        // Adding a Workspace to an already filtered Host extends the filter;
        // it must not reset an existing subset selection back to "all".
        const nextSelection = currentSelection === undefined || createdWorkspaceId === undefined
          ? currentSelection
          : [...new Set([...currentSelection, createdWorkspaceId])]
        this.federation.add(remote.target.deviceId, remote.target.name, nextSelection)
      })
    })
    this.logger.info('Remote Host added to the local Session view', { targetDeviceId: shortId(targetDeviceId) })
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.started = false
    this.sessionTools.invalidate()
    this.federation.clear()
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
    this.invalidateFederationOperations()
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
      this.closeFederatedVirtuals(),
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
    const virtual = this.codexVirtual ?? this.cursorVirtual
    if (route === 'api/session/uploadFileBinary' && virtual !== undefined) {
      const request = record(body)
      const payload = record(request.payload)
      const sessionId = payload.sessionId
      const data = typeof payload.data === 'string' ? payload.data : undefined
      const mode = remote.client.getStats().mode
      const limit = workspaceUploadMaxBytes(mode, remote.features.memberRelayUpload, remote.features.maxUploadBytes)
      if (typeof sessionId !== 'string' || (virtual === this.codexVirtual && !parseCodexSessionId(sessionId)) || data === undefined
        || (request.endpoint !== 'file' && request.endpoint !== 'image')) {
        throw new ClientModeError('INVALID_MESSAGE', 'The remote upload is invalid.')
      }
      const checkSize = (oversized: boolean) => {
        if (!oversized) return
        const size = formatWorkspaceUploadBytes(limit)
        const relay = (mode === 'Relay' || mode === 'TURN') && remote.features.maxUploadBytes === undefined
        const tiers = relay
          ? ' Relay and TURN allow 20 MiB per file, or 100 MiB on connections with member upload support.'
          : ''
        throw new UploadSizeError(limit, relay, `The file exceeds the current upload limit of ${size}.${tiers}`)
      }
      checkSize(data.length > Math.ceil(limit / 3) * 4)
      const assertCurrent = () => {
        this.assertRemoteCurrent(remote, signal)
        if ((this.codexVirtual ?? this.cursorVirtual) !== virtual) throw new ClientModeError('REMOTE_NOT_CONNECTED', 'The selected remote workspace changed.')
      }
      assertCurrent()
      await virtual.assertDesktopUploadSession(sessionId, signal)
      assertCurrent()
      const bytes = Buffer.from(data, 'base64')
      checkSize(bytes.length > limit)
      if (bytes.toString('base64') !== data) {
        throw new ClientModeError('INVALID_MESSAGE', 'The remote upload is invalid.')
      }
      const name = typeof payload.name === 'string' && payload.name.length > 0 ? payload.name : 'attachment'
      const receiptId = uuidV7()
      if (request.endpoint === 'image') {
        const mediaType = payload.mediaType
        if (typeof mediaType !== 'string' || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mediaType)
          || bytes.length === 0 || bytes.length > 20 * 1024 * 1024) {
          throw new ClientModeError('INVALID_MESSAGE', 'The remote image is unsupported or exceeds the image limit.')
        }
        const dimensions = codexImageDimensions(mediaType, data)
        if (!dimensions) throw new ClientModeError('INVALID_MESSAGE', 'The remote image dimensions are invalid.')
        virtual.registerDesktopUpload(sessionId, receiptId, { type: 'image', mediaType, data })
        return { status: 200, json: { ok: true, value: {
          receiptId, image: { attachmentId: receiptId, name, mediaType, bytes: bytes.length, ...dimensions },
        } } }
      }
      if (!remote.features.workspaceUpload) throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The Host does not support workspace uploads.')
      const uploaded = await uploadRemoteBuffer(remote.client, sessionId, name, bytes, signal, assertCurrent, remote.features)
      assertCurrent()
      virtual.registerDesktopUpload(sessionId, receiptId, {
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
    this.gatewaySwitch.selectRemote(withLocalMentions(hasWorkspaceLocation(remote.harnessVersion) ? gateway : legacyDesktopTarget(gateway)), undefined, target)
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

  private codexView(deviceId: string) {
    const view = this.codexViews.get(deviceId) ?? { history: new CodexSessionHistoryCache(), order: new CodexManualOrder() }
    this.codexViews.delete(deviceId)
    this.codexViews.set(deviceId, view)
    while (this.codexViews.size > 16) {
      const oldest = this.codexViews.keys().next().value
      if (oldest === undefined) break
      this.codexViews.get(oldest)?.history.clear()
      this.codexViews.delete(oldest)
    }
    return view
  }

  private acpView(deviceId: string, backend: string) {
    const key = JSON.stringify([deviceId, backend])
    const view = this.acpViews.get(key) ?? { history: new AcpSessionHistoryCache(), sessionOrders: new Map<string, string[]>() }
    this.acpViews.delete(key)
    this.acpViews.set(key, view)
    while (this.acpViews.size > 32) {
      const oldest = this.acpViews.keys().next().value
      if (oldest === undefined) break
      this.acpViews.get(oldest)?.history.clear()
      this.acpViews.delete(oldest)
    }
    return view
  }

  private clearHistoryCaches(): void {
    for (const cache of this.remoteHistoryCaches.values()) cache.clear()
    for (const view of this.codexViews.values()) view.history.clear()
    for (const view of this.acpViews.values()) view.history.clear()
    this.remoteHistoryCaches.clear()
    this.codexViews.clear()
    this.acpViews.clear()
  }

  private selectVirtualTarget(virtual: CodexVirtualHarness | AcpVirtualHarness, remote: ConnectedRemote): void {
    this.recoverable = undefined
    const target = { deviceId: remote.target.deviceId, name: remote.target.name }
    const selected = withLocalMentions(legacyDesktopTarget(virtual), {
      remote,
      resolveRoot: (sessionId, signal) => virtual.assertDesktopUploadSession(sessionId, signal),
      assertCurrent: () => {
        this.assertRemoteCurrent(remote)
        if ((this.codexVirtual ?? this.cursorVirtual) !== virtual) {
          throw new ClientModeError('REMOTE_NOT_CONNECTED', 'The selected remote workspace changed.')
        }
      },
    })
    this.gatewaySwitch.selectRemote(selected, undefined, target)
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
  ): Promise<ConnectedRemote> {
    const lifetime = this.remoteLifetime.signal
    if (this.connected?.target.deviceId === targetDeviceId) return this.connected
    signal = this.beginSelection(signal)
    const { remote: next, release } = await this.acquireForegroundRemote(targetDeviceId, signal)
    let committed = false
    const assertCurrent = (): void => {
      signal?.throwIfAborted()
      if (this.closed || lifetime.aborted || isCurrent?.() === false) {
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
    this.dropFederatedVirtualsForRemote(remote)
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

  /**
   * Drop only virtual sources bound to this exact transport. A pooled connection
   * may be closed for idle cleanup or after its last virtual lease is released;
   * that must not remove the Host's native DSH filter or another Host's work.
   */
  private dropFederatedVirtualsForRemote(remote: ConnectedRemote): void {
    let dropped = false
    for (const [key, entry] of [...this.federatedVirtuals.entries()]) {
      if (entry.remote !== remote) continue
      dropped = true
      this.closeFederatedVirtual(key)
    }
    if (dropped) this.invalidateFederationTarget(remote.target.deviceId)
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
