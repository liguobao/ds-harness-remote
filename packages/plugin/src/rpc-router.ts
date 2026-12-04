import type { DshWebLanPeer } from './dsh-web-lan.js'
import { DSH_WEB_CAPABILITY, DSH_WEB_SERVICE_CAPABILITY, DSH_WEB_LAN_CAPABILITY, DSH_WEB_LAN_IPV6_CAPABILITY } from '@dsh-remote/protocol'
import type { DshWebPeer } from './dsh-web-host.js'
import type { LanUploadHost } from './lan-upload.js'
import { TRANSPORT_UPGRADE_CAPABILITY, type TransportUpgradeHost } from './transport-upgrade.js'
import {
  ATTENTION_INBOX_CAPABILITY,
  BINARY_UPLOAD_CAPABILITY,
  NEGOTIATED_SECURE_MESSAGE_BYTES,
  LARGE_SECURE_MESSAGES_CAPABILITY,
  BINARY_WORKSPACE_READ_CAPABILITY,
  WORKSPACE_DOWNLOAD_CAPABILITY,
  WORKSPACE_DOWNLOAD_LARGE_CHUNK_CAPABILITY,
  LAN_UPLOAD_CAPABILITY,
  attentionAckUnreadRequestSchema,
  attentionFollowRequestSchema,
  attentionResolveTokenRequestSchema,
  attentionRpcMethods,
  WORKSPACE_GIT_CAPABILITY,
  WORKSPACE_GIT_METHODS,
  TRANSPORT_UPGRADE_METHODS,
  WORKSPACE_GIT_TURN_CAPABILITY,
  createRpcError,
  createRpcResponse,
  parseRemoteWorkspaceTypes,
  sameLinkIpv6PairSchema,
  REMOTE_COMPACTION_CAPABILITY,
  sessionTransferMethods,
  type RemoteMessage,
  type RemoteWorkspaceTypeDescription,
  type RpcErrorPayload,
  type RpcRequestPayload,
} from '@dsh-remote/protocol'
import { z } from 'zod'
import type { AttentionPeerRoute } from './attention-tracker.js'
import type { LoopbackHost } from './loopback-host.js'
import type { HarnessRemoteBridge } from './harness-remote-bridge.js'
import type { SafeLogger } from './logging.js'
import type { AuthenticatedPeerChannel } from './types.js'
import type { CodexPeerBridge } from './codex/peer-bridge.js'
import type { AcpPeerBridge } from './acp/peer-bridge.js'
import { RpcError, safeErrorCode, workspaceFileFailureReason } from './safe-error.js'
import type { WorkspaceGitHost } from './workspace-git.js'
import type { WorkspaceUploadHost } from './workspace-upload.js'
import type { PluginRouteBridge } from './plugin-route-bridge.js'
import type { RemoteCompactionOperations, RemoteCompactionOwner } from './remote-compaction-operations.js'
// [model-sharing] BEGIN
import { MODEL_SHARE_CAPABILITY, MODEL_SHARE_METHODS, type ModelShareMethod } from './model-share/protocol.js'
import type { ModelShareHost } from './model-share/host.js'
// [model-sharing] END

import type { SessionTransferPeer } from './session-transfer.js'

export { RpcError } from './safe-error.js'

const wireRequestSchema = z.object({ method: z.string().min(1), params: z.unknown() }).strict()
const emptyParamsSchema = z.object({}).strict()
const historyConfigureSchema = z.object({ compact: z.boolean() }).strict()
const compactionSessionSchema = z.string().min(1).max(128)
const compactionSubmitSchema = z.object({
  sessionId: compactionSessionSchema,
  requestId: z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/),
  budgetMs: z.number().int().min(60_000).max(7_200_000).optional(),
}).strict()
const compactionOperationSchema = z.object({
  sessionId: compactionSessionSchema,
  operationId: z.string().uuid(),
}).strict()
const apiMethods = new Set([
  ...sessionTransferMethods,
  ...attentionRpcMethods,
  ...WORKSPACE_GIT_METHODS,
  'harness.transport.describe',
  'remote.secure.negotiate',
  'dsh.web.open',
  'dsh.web.close',
  'dsh.web.lan.direct.open',
  'dsh.web.lan.direct.close',
  'remote.history.configure',
  'harness.remote.call',
  'harness.remote.transfer.open',
  'harness.remote.transfer.chunk',
  'harness.remote.transfer.commit',
  'harness.remote.transfer.read',
  'workspace.read.binary.open',
  'workspace.read.binary.chunk',
  'workspace.download.open',
  'workspace.download.chunk',
  'workspace.download.close',
  'harness.remote.transfer.close',
  'harness.remote.stream.open',
  'harness.remote.stream.close',
  'harness.remote.compaction.submit',
  'harness.remote.compaction.status',
  'harness.remote.compaction.cancel',
  'loopback.call',
  'codex.app.call',
  'codex.app.respond',
  'codex.app.stream.open',
  'codex.app.stream.close',
  'codex.app.transfer.open',
  'codex.app.transfer.chunk',
  'codex.app.transfer.commit',
  'codex.app.transfer.read',
  'codex.app.transfer.close',
  'agent.acp.call',
  'agent.acp.respond',
  'agent.acp.stream.open',
  'agent.acp.stream.close',
  'agent.acp.transfer.open',
  'agent.acp.transfer.chunk',
  'agent.acp.transfer.commit',
  'agent.acp.transfer.read',
  'agent.acp.transfer.close',
  'plugin.route.call',
  'workspace.upload.lan.open',
  'workspace.upload.open',
  'workspace.upload.chunk',
  'workspace.upload.chunk.binary',
  'workspace.upload.commit',
  'workspace.upload.abort',
  ...TRANSPORT_UPGRADE_METHODS,
  // [model-sharing] BEGIN — without these the router answers METHOD_NOT_FOUND.
  // [model-sharing] Borrowed-model RPCs on the existing encrypted channel.
  ...MODEL_SHARE_METHODS,
  // [model-sharing] END
])

export const HOST_CAPABILITIES = [
  'harness.remote.v1',
  'harness.remote.transfer.v1',
  'workspace.upload.v1',
  'codex.appserver.v1',
  'codex.appserver.transfer.v1',
  'codex.project.manage.v1',
  'agent.acp.v1',
  'agent.acp.transfer.v1',
] as const

/** Per-connection view of the Host-wide async compaction registry. */
export interface RemoteCompactionRoute {
  operations: RemoteCompactionOperations
  owner: RemoteCompactionOwner
}

export class RpcRouter {
  private active = 0

  constructor(
    private readonly maxPending = 128,
    private readonly logger?: SafeLogger,
    /** Retain positional constructor compatibility for downstream callers. */
    _reserved?: undefined,
    private readonly harnessRemote?: HarnessRemoteBridge,
    private readonly capabilities: () => readonly string[] | Promise<readonly string[]> = () => HOST_CAPABILITIES,
    private readonly codex?: CodexPeerBridge,
    private readonly acp?: AcpPeerBridge,
    private readonly loopback?: LoopbackHost,
    private readonly workspaceTypes?: () => readonly RemoteWorkspaceTypeDescription[],
    private readonly pluginRoute?: PluginRouteBridge,
    private readonly workspaceUpload?: WorkspaceUploadHost,
    private readonly compaction?: RemoteCompactionRoute,
    private readonly lanUpload?: LanUploadHost,
    private readonly transportUpgrade?: TransportUpgradeHost,
    private readonly sessionTransfer?: SessionTransferPeer,
    private readonly dshWeb?: DshWebPeer,
    private readonly lanWeb?: DshWebLanPeer,
    private readonly sameLinkIpv6Endpoints?: AuthenticatedPeerChannel['sameLinkIpv6Endpoints'],
    private readonly workspaceGit?: WorkspaceGitHost,
    private readonly attention?: AttentionPeerRoute,
    private readonly enableLargeSecureMessages?: () => void,
    // [model-sharing] Lending side, bound to this connection's peer device.
    private readonly modelShare?: ModelShareHost,
  ) {}

  async closePeerStreams(): Promise<void> {
    this.lanWeb?.dispose()
    this.attention?.close()
    this.loopback?.closeAll()
    this.sessionTransfer?.close()
    // [model-sharing] Buffered borrower streams die with the connection.
    this.modelShare?.closeAll()
    await Promise.all([
      this.harnessRemote?.closeAll(),
      this.codex?.closeAll(),
      this.acp?.closeAll(),
      this.workspaceUpload?.closeAll(),
      this.lanUpload?.closeAll(),
      this.transportUpgrade?.closeAll(),
      this.dshWeb?.dispose(),
      this.workspaceGit?.closeAll(),
    ])
  }

  async handle(message: RemoteMessage): Promise<RemoteMessage> {
    if (message.type !== 'rpc.request') {
      return createRpcError(message.id, 'INVALID_MESSAGE', 'Only RPC requests are accepted on the Host business channel.')
    }
    const parsedPayload = wireRequestSchema.safeParse(message.payload)
    if (!parsedPayload.success) return createRpcError(message.id, 'INVALID_MESSAGE', 'The RPC request payload is invalid.')
    if (!apiMethods.has(parsedPayload.data.method)) {
      return createRpcError(message.id, 'METHOD_NOT_FOUND', 'The requested method does not exist.')
    }
    const request = message as RemoteMessage<RpcRequestPayload>
    if (this.active >= this.maxPending) {
      return createRpcError(request.id, 'RATE_LIMITED', 'Too many Host requests are already pending.', undefined, true)
    }
    this.active += 1
    const startedAt = performance.now()
    try {
      const result = await this.invoke(request.payload.method, request.payload.params)
      const subMethod = !request.payload.method.startsWith('session.transfer.') && typeof (request.payload.params as Record<string, unknown> | undefined)?.method === 'string'
        ? String((request.payload.params as Record<string, unknown>).method)
        : undefined
      const endpoint = safeLogEndpoint(request.payload.method, request.payload.params)
      this.logger?.info('host rpc ok', {
        method: request.payload.method,
        ...(subMethod ? { subMethod } : {}),
        ...(endpoint ? { endpoint } : {}),
        durationMs: Math.round(performance.now() - startedAt),
      })
      return createRpcResponse(request.id, result)
    } catch (error: unknown) {
      const response = errorResponse(request.id, error)
      const failedEndpoint = safeLogEndpoint(request.payload.method, request.payload.params)
      const reason = workspaceFileFailureReason(error)
      this.logger?.warn('host rpc failed', {
        method: request.payload.method,
        ...(failedEndpoint ? { endpoint: failedEndpoint } : {}),
        durationMs: Math.round(performance.now() - startedAt),
        code: response.payload.code,
        retryable: response.payload.retryable,
        ...(reason === undefined ? {} : { reason }),
      })
      return response
    } finally {
      this.active -= 1
    }
  }

  private async invoke(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case 'dsh.web.lan.direct.open':
      case 'dsh.web.lan.direct.close':
        if (!this.lanWeb) throw new RpcError('FEATURE_NOT_SUPPORTED', 'LAN Web is unavailable.')
        if (method === 'dsh.web.lan.direct.open') return this.lanWeb.open(params)
        return this.lanWeb.close(params)
      case 'dsh.web.open': {
        const { port } = z.object({ port: z.number().int().min(1024).max(65535).optional() }).strict().parse(params)
        if (!this.dshWeb) throw new RpcError('FEATURE_NOT_SUPPORTED', 'DSH Web is unavailable.')
        return this.dshWeb.open(port)
      }
      case 'dsh.web.close':
        emptyParamsSchema.parse(params)
        await this.dshWeb?.close()
        return { closed: true }
      case 'remote.secure.negotiate': {
        z.object({ maxMessageBytes: z.literal(NEGOTIATED_SECURE_MESSAGE_BYTES) }).strict().parse(params)
        if (!this.enableLargeSecureMessages) throw new RpcError('FEATURE_NOT_SUPPORTED', 'This channel uses the default secure message limit.')
        this.enableLargeSecureMessages()
        return { maxMessageBytes: NEGOTIATED_SECURE_MESSAGE_BYTES }
      }
      case 'harness.transport.describe': {
        const { sameLinkIpv6Pair } = z.object({ sameLinkIpv6Pair: sameLinkIpv6PairSchema.optional() }).strict().parse(params)
        const hostCapabilities = (await this.capabilities()).filter(capability => capability !== BINARY_UPLOAD_CAPABILITY && capability !== LAN_UPLOAD_CAPABILITY && capability !== BINARY_WORKSPACE_READ_CAPABILITY && capability !== WORKSPACE_DOWNLOAD_CAPABILITY && capability !== WORKSPACE_DOWNLOAD_LARGE_CHUNK_CAPABILITY && capability !== LARGE_SECURE_MESSAGES_CAPABILITY)
        const remoteAvailable = hostCapabilities.includes('harness.remote.v1') || hostCapabilities.includes('harness.remote.v3')
        const capabilities = [...new Set([...hostCapabilities, 'remote.history.compact.v1',
          ...(this.enableLargeSecureMessages ? [LARGE_SECURE_MESSAGES_CAPABILITY] : []),
          ...(this.harnessRemote === undefined || !remoteAvailable ? [] : ['harness.remote.stream.transfer.v1']),
          ...(remoteAvailable && this.harnessRemote?.supportsBinaryWorkspaceRead() ? [BINARY_WORKSPACE_READ_CAPABILITY, WORKSPACE_DOWNLOAD_CAPABILITY, WORKSPACE_DOWNLOAD_LARGE_CHUNK_CAPABILITY] : []),
          ...(this.compaction === undefined ? [] : [REMOTE_COMPACTION_CAPABILITY]),
          ...(this.workspaceUpload === undefined || !hostCapabilities.includes('workspace.upload.v1') ? [] : [BINARY_UPLOAD_CAPABILITY, ...(this.lanUpload ? [LAN_UPLOAD_CAPABILITY] : [])]),
          ...(this.workspaceGit === undefined ? [] : [WORKSPACE_GIT_CAPABILITY, WORKSPACE_GIT_TURN_CAPABILITY]),
          ...(this.sessionTransfer?.capabilities() ?? []),
          ...(this.lanWeb?.available() ? [DSH_WEB_LAN_CAPABILITY] : []),
          ...(this.lanWeb?.available() && this.sameLinkIpv6Endpoints && process.platform === 'linux' ? [DSH_WEB_LAN_IPV6_CAPABILITY] : []),
          ...(this.dshWeb?.available() ? [DSH_WEB_CAPABILITY] : []),
          ...(this.dshWeb?.supportsServices() ? [DSH_WEB_SERVICE_CAPABILITY] : []),
          ...(this.transportUpgrade === undefined ? [] : [TRANSPORT_UPGRADE_CAPABILITY]),
          ...(this.attention === undefined ? [] : [ATTENTION_INBOX_CAPABILITY]),
          // [model-sharing] BEGIN — clients gate the whole feature on this flag.
          // [model-sharing] Only advertise lending when this Host can serve it.
          ...(this.modelShare === undefined ? [] : [MODEL_SHARE_CAPABILITY]),
          // [model-sharing] END
        ])]
        let workspaceTypes: RemoteWorkspaceTypeDescription[] | undefined
        if (this.workspaceTypes !== undefined) {
          try {
            workspaceTypes = parseRemoteWorkspaceTypes(this.workspaceTypes())
          } catch {
            workspaceTypes = []
          }
        }
        const sameLinkIpv6Endpoints = await this.sameLinkIpv6Endpoints?.(sameLinkIpv6Pair) ?? []
        if (sameLinkIpv6Endpoints.length > 0) this.logger?.info('nominated IPv6 WebRTC endpoints verified on-link', { mode: 'LAN' })
        return {
          capabilities,
          ...(this.sameLinkIpv6Endpoints ? { sameLinkIpv6PairProbe: true } : {}),
          ...(sameLinkIpv6Endpoints.length > 0 ? { sameLinkIpv6Endpoints } : {}),
          ...(capabilities.includes(DSH_WEB_LAN_CAPABILITY) ? { dshWebLanReady: await this.lanWeb?.onLan() === true } : {}),
          ...(workspaceTypes === undefined ? {} : { workspaceTypes }),
        }
      }
      case 'remote.history.configure': {
        const { compact } = historyConfigureSchema.parse(params)
        for (const bridge of [this.harnessRemote, this.codex, this.acp]) {
          if (bridge !== undefined) bridge.compactHistoryEnabled = compact
        }
        return { compact }
      }
      case 'harness.remote.compaction.submit': {
        const route = this.requireCompaction()
        return route.operations.submit(compactionSubmitSchema.parse(params), route.owner)
      }
      case 'harness.remote.compaction.status': {
        const route = this.requireCompaction()
        return route.operations.status(compactionOperationSchema.parse(params), route.owner)
      }
      case 'harness.remote.compaction.cancel': {
        const route = this.requireCompaction()
        return route.operations.cancel(compactionOperationSchema.parse(params), route.owner)
      }
      case 'harness.remote.call': return this.requireRemoteGateway().call(params)
      case 'harness.remote.transfer.open': return this.requireRemoteGateway().openTransfer(params)
      case 'harness.remote.transfer.chunk': return this.requireRemoteGateway().appendTransfer(params)
      case 'harness.remote.transfer.commit': return this.requireRemoteGateway().commitTransfer(params)
      case 'workspace.download.open': {
        const bridge = this.requireRemoteGateway()
        if (!bridge.supportsBinaryWorkspaceRead()) throw new RpcError('FEATURE_NOT_SUPPORTED', 'Workspace downloads are unavailable.')
        return bridge.workspaceDownloads.open(params)
      }
      case 'workspace.download.chunk': return this.requireRemoteGateway().workspaceDownloads.chunk(params)
      case 'workspace.download.close': return this.requireRemoteGateway().workspaceDownloads.close(params)
      case 'workspace.read.binary.open': return this.requireRemoteGateway().openBinaryWorkspaceRead(params)
      case 'workspace.read.binary.chunk': return this.requireRemoteGateway().readBinaryWorkspaceChunk(params)
      case 'harness.remote.transfer.read': return this.requireRemoteGateway().readTransfer(params)
      case 'harness.remote.transfer.close': return this.requireRemoteGateway().closeTransfer(params)
      case 'harness.remote.stream.open': return this.requireRemoteGateway().openStream(params)
      case 'harness.remote.stream.close': return this.requireRemoteGateway().closeStream(params)
      case 'loopback.call': {
        if (this.loopback === undefined) throw new RpcError('FEATURE_NOT_SUPPORTED', 'Loopback preview is unavailable on this Host.')
        return this.loopback.call(params)
      }
      case 'codex.app.call': return this.requireCodex().call(params)
      case 'codex.app.respond': return this.requireCodex().respond(params)
      case 'codex.app.stream.open': return this.requireCodex().openStream(params)
      case 'codex.app.stream.close': return this.requireCodex().closeStream(params)
      case 'codex.app.transfer.open': return this.requireCodex().openTransfer(params)
      case 'codex.app.transfer.chunk': return this.requireCodex().appendTransfer(params)
      case 'codex.app.transfer.commit': return this.requireCodex().commitTransfer(params)
      case 'codex.app.transfer.read': return this.requireCodex().readTransfer(params)
      case 'codex.app.transfer.close': return this.requireCodex().closeTransfer(params)
      case 'agent.acp.call': return this.requireAcp().call(params)
      case 'agent.acp.respond': return this.requireAcp().respond(params)
      case 'agent.acp.stream.open': return this.requireAcp().openStream(params)
      case 'agent.acp.stream.close': return this.requireAcp().closeStream(params)
      case 'agent.acp.transfer.open': return this.requireAcp().openTransfer(params)
      case 'agent.acp.transfer.chunk': return this.requireAcp().appendTransfer(params)
      case 'agent.acp.transfer.commit': return this.requireAcp().commitTransfer(params)
      case 'agent.acp.transfer.read': return this.requireAcp().readTransfer(params)
      case 'agent.acp.transfer.close': return this.requireAcp().closeTransfer(params)
      case 'workspace.upload.lan.open': {
        if (!this.lanUpload) throw new RpcError('FEATURE_NOT_SUPPORTED', 'LAN upload is unavailable on this Host.')
        return this.lanUpload.open(params)
      }
      case 'workspace.upload.open':
      case 'workspace.upload.chunk':
      case 'workspace.upload.chunk.binary':
      case 'workspace.upload.commit':
      case 'workspace.upload.abort': {
        if (!this.workspaceUpload) throw new RpcError('FEATURE_NOT_SUPPORTED', 'Workspace upload is unavailable on this Host.')
        return this.workspaceUpload.call(method, params)
      }
      case 'workspace.git.status': {
        if (!this.workspaceGit) throw new RpcError('FEATURE_NOT_SUPPORTED', 'Workspace Git is unavailable on this Host.')
        return this.workspaceGit.status(params)
      }
      case 'workspace.git.diff': {
        if (!this.workspaceGit) throw new RpcError('FEATURE_NOT_SUPPORTED', 'Workspace Git is unavailable on this Host.')
        return this.workspaceGit.diff(params)
      }
      case 'workspace.git.turns': {
        if (!this.workspaceGit) throw new RpcError('FEATURE_NOT_SUPPORTED', 'Workspace Git is unavailable on this Host.')
        return this.workspaceGit.turns(params)
      }
      case 'plugin.route.call': return this.requirePluginRoute().call(params)
      case 'remote.transport.upgrade.offer': return this.requireTransportUpgrade().offer(params)
      case 'remote.transport.upgrade.ice': return this.requireTransportUpgrade().addIce(params)
      case 'remote.transport.upgrade.activate': return this.requireTransportUpgrade().activate(params)
      case 'remote.transport.upgrade.drain': return this.requireTransportUpgrade().drain(params)
      case 'remote.transport.upgrade.abort': return this.requireTransportUpgrade().abort(params)
      case 'attention.list':
        emptyParamsSchema.parse(params)
        return this.requireAttention().list()
      case 'attention.follow': {
        const parsed = attentionFollowRequestSchema.parse(params)
        return this.requireAttention().follow(parsed.enabled ?? true)
      }
      case 'attention.unfollow':
        emptyParamsSchema.parse(params)
        return this.requireAttention().unfollow()
      case 'attention.resolveToken': {
        const { token } = attentionResolveTokenRequestSchema.parse(params)
        return this.requireAttention().resolveToken(token)
      }
      case 'attention.ackUnread': {
        const { itemIds } = attentionAckUnreadRequestSchema.parse(params)
        return this.requireAttention().ackUnread(itemIds)
      }
      // [model-sharing] BEGIN — lending dispatch. Every branch re-checks the
      // lending policy host-side; a borrower can never widen its own access.
      case 'model.share.list':
      case 'model.share.open':
      case 'model.share.chunk':
      case 'model.share.close':
        return this.requireModelShare().call(method as ModelShareMethod, params)
      // [model-sharing] END
      default:
        if (method.startsWith('session.transfer.')) {
          if (!this.sessionTransfer) throw new RpcError('FEATURE_NOT_SUPPORTED', 'Session transfer is unavailable on this Host.')
          return this.sessionTransfer.call(method, params)
        }
        throw new RpcError('METHOD_NOT_FOUND', 'The requested method does not exist.')
    }
  }

  private requireCompaction(): RemoteCompactionRoute {
    if (this.compaction === undefined) {
      throw new RpcError('FEATURE_NOT_SUPPORTED', 'This Host does not provide asynchronous Remote compaction.')
    }
    return this.compaction
  }

  private requireRemoteGateway(): HarnessRemoteBridge {
    if (this.harnessRemote === undefined) {
      throw new RpcError('FEATURE_NOT_SUPPORTED', 'This Harness version does not provide the Remote Gateway transport.')
    }
    return this.harnessRemote
  }

  private requireCodex(): CodexPeerBridge {
    if (this.codex === undefined) {
      throw new RpcError('FEATURE_NOT_SUPPORTED', 'Codex Remote is disabled or unavailable on this Host.')
    }
    return this.codex
  }

  private requireAcp(): AcpPeerBridge {
    if (this.acp === undefined) {
      throw new RpcError('FEATURE_NOT_SUPPORTED', 'Agent ACP is disabled or unavailable on this Host.')
    }
    return this.acp
  }

  private requirePluginRoute(): PluginRouteBridge {
    if (this.pluginRoute === undefined) {
      throw new RpcError('FEATURE_NOT_SUPPORTED', 'This Host cannot forward local plugin routes.')
    }
    return this.pluginRoute
  }

  private requireTransportUpgrade(): TransportUpgradeHost {
    if (this.transportUpgrade === undefined) {
      throw new RpcError('CAPABILITY_NOT_SUPPORTED', 'In-band transport upgrade is unavailable on this Host.')
    }
    return this.transportUpgrade
  }

  private requireAttention(): AttentionPeerRoute {
    if (this.attention === undefined) {
      throw new RpcError('FEATURE_NOT_SUPPORTED', 'Attention Inbox is unavailable on this Host.')
    }
    return this.attention
  }

  // [model-sharing] BEGIN
  private requireModelShare(): ModelShareHost {
    if (this.modelShare === undefined) {
      throw new RpcError('FEATURE_NOT_SUPPORTED', 'Model lending is disabled on this Host.')
    }
    return this.modelShare
  }
  // [model-sharing] END
}

const LOGGED_ENDPOINT_METHODS = new Set([
  'harness.remote.call',
  'harness.remote.stream.open',
  'fileviewer.call',
])

function safeLogEndpoint(method: string, params: unknown): string | undefined {
  if (!LOGGED_ENDPOINT_METHODS.has(method)) {
    return undefined
  }
  const endpoint = (params as Record<string, unknown> | undefined)?.endpoint
  return typeof endpoint === 'string' && endpoint.length > 0 ? endpoint : undefined
}

function errorResponse(requestId: string, error: unknown): RemoteMessage<RpcErrorPayload> {
  const code = safeErrorCode(error)
  if (error instanceof RpcError) return createRpcError(requestId, code, error.message, error.details, error.retryable)
  return createRpcError(
    requestId,
    code,
    code === 'INVALID_MESSAGE' ? 'The RPC parameters are invalid.' : 'The Host could not complete the request.',
  )
}
