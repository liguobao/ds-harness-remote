import {
  MAX_SECURE_MESSAGE_BYTES,
  createRpcError,
  encodeMessage,
  errorCodes,
  type RemoteMessage,
} from '@ds-harness-remote/protocol'
import type { IdentityStore } from './identity-store.js'
import type { SafeLogger } from './logging.js'
import { RelaySessionQueue } from './relay-session-queue.js'
import type { AgentShareLease } from './agent-share.js'
import type { RpcRouter } from './rpc-router.js'
import type { AuthenticatedPeerChannel } from './types.js'

type PeerRouter = Pick<RpcRouter, 'handle' | 'closePeerStreams'>

interface ActiveConnection {
  channel: AuthenticatedPeerChannel
  router: PeerRouter
  unsubscribe: () => void
  relay?: RelaySessionQueue
}

export interface PeerConnectionContext {
  share?: AgentShareLease
  peerIdentityKey?: string
  sameLinkIpv6Endpoints?: AuthenticatedPeerChannel['sameLinkIpv6Endpoints']
  lanWebAddress?: AuthenticatedPeerChannel['lanWebAddress']
  memberRelayUpload?: () => boolean
  maxUploadBytes?: () => number | undefined
  transportMode?: () => AuthenticatedPeerChannel['mode']
  enableLargeSecureMessages?: () => void
  maxSecureMessageBytes?: () => number
  createTransportUpgradeHost?: AuthenticatedPeerChannel['createTransportUpgradeHost']
  connectionId: string
  peerDeviceId: string
}

export interface ConnectedPeer {
  deviceId: string
  mode?: 'LAN' | 'P2P' | 'TURN' | 'Relay'
}

/**
 * Who closed the logical peer connection. `CONNECTION_FAILED` exists as both
 * a Server-issued code and a Host fallback, so the disconnect log must name the
 * source or operators cannot tell the two paths apart.
 */
export interface ConnectionCloseDetail {
  closedBy: 'server' | 'host'
  retryable?: boolean
}

export type RpcRouterFactory = (
  context: PeerConnectionContext,
  send: (message: RemoteMessage, encoded?: Uint8Array) => Promise<void>,
) => PeerRouter

export class ConnectionController {
  private readonly active = new Map<string, ActiveConnection>()
  private acceptQueue: Promise<void> = Promise.resolve()
  private closeEpoch = 0

  constructor(
    private readonly identities: IdentityStore,
    private readonly createRouter: RpcRouterFactory,
    private readonly logger?: SafeLogger,
  ) {}

  accept(channel: AuthenticatedPeerChannel, share?: AgentShareLease): Promise<void> {
    const epoch = this.closeEpoch
    const operation = this.acceptQueue.then(() => this.acceptOne(channel, epoch, share))
    this.acceptQueue = operation.catch(() => undefined)
    return operation
  }

  private async acceptOne(channel: AuthenticatedPeerChannel, epoch: number, share?: AgentShareLease): Promise<void> {
    if (this.closeEpoch !== epoch) {
      await channel.close('CONNECTION_CLOSED')
      throw new ConnectionRejectedError('CONNECTION_CLOSED', 'The connection controller was closed.')
    }
    if (channel.security?.protocol !== 'Noise_IK_25519_ChaChaPoly_SHA256'
      || channel.security.connectionId === ''
      || (share ? channel.security.membershipId !== undefined : !channel.security.membershipId)) {
      await channel.close('SECURE_CHANNEL_FAILED')
      throw new ConnectionRejectedError('SECURE_CHANNEL_FAILED', 'The channel is missing its authenticated Noise or membership context.')
    }
    const authorized = () => share
      ? share.matches(channel.security.connectionId, channel.peerDeviceId, channel.peerIdentityKey)
      : this.identities.isTrusted(channel.peerDeviceId, channel.peerIdentityKey)
    if (!authorized()) {
      await channel.close('PEER_IDENTITY_MISMATCH')
      throw new ConnectionRejectedError('PEER_IDENTITY_MISMATCH', 'The peer identity does not match local trust.')
    }
    const connectionId = channel.security.connectionId
    const connectionConflict = this.active.get(connectionId)
    if (connectionConflict !== undefined && connectionConflict.channel.peerDeviceId !== channel.peerDeviceId) {
      await channel.close('SECURE_CHANNEL_FAILED')
      throw new ConnectionRejectedError('SECURE_CHANNEL_FAILED', 'The connection id is already bound to another peer.')
    }

    // Browser tabs share a trusted device identity but own independent channels.
    if (connectionConflict !== undefined) {
      await this.disconnect(connectionConflict, 'CONNECTION_REPLACED')
    }
    if (this.closeEpoch !== epoch) {
      await channel.close('CONNECTION_CLOSED')
      throw new ConnectionRejectedError('CONNECTION_CLOSED', 'The connection controller was closed.')
    }
    if (!authorized()) {
      await channel.close('PEER_IDENTITY_MISMATCH')
      throw new ConnectionRejectedError('PEER_IDENTITY_MISMATCH', 'The peer identity does not match local trust.')
    }

    const router = this.createRouter(
      { connectionId, share, peerDeviceId: channel.peerDeviceId, peerIdentityKey: channel.peerIdentityKey, memberRelayUpload: () => channel.memberRelayUpload === true, maxUploadBytes: () => channel.maxUploadBytes, transportMode: () => channel.mode, enableLargeSecureMessages: channel.enableLargeSecureMessages?.bind(channel), maxSecureMessageBytes: () => channel.maxSecureMessageBytes ?? MAX_SECURE_MESSAGE_BYTES, sameLinkIpv6Endpoints: channel.sameLinkIpv6Endpoints?.bind(channel), lanWebAddress: channel.lanWebAddress?.bind(channel), createTransportUpgradeHost: channel.createTransportUpgradeHost?.bind(channel) },
      (message, encoded) => this.sendTo(connectionId, channel, message, encoded),
    )
    const connection: ActiveConnection = {
      channel,
      router,
      relay: channel.mode === 'Relay' ? new RelaySessionQueue(channel) : undefined,
      unsubscribe: () => undefined,
    }
    this.active.set(connectionId, connection)
    try {
      connection.unsubscribe = channel.onMessage(message => { void this.handle(connection, message) })
    } catch (error) {
      await this.disconnect(connection)
      throw error
    }
    this.logger?.info('peer connection accepted', {
      peerDeviceId: shortId(channel.peerDeviceId),
      connectionId: shortId(connectionId),
      mode: channel.mode,
    })
  }

  isOnline(): boolean { return this.active.size > 0 }

  connectionCount(): number { return this.active.size }

  peerDeviceIds(): string[] {
    return this.connectedPeers().map(peer => peer.deviceId)
  }

  connectedPeers(): ConnectedPeer[] {
    const peers: ConnectedPeer[] = []
    const seen = new Set<string>()
    for (const connection of this.active.values()) {
      if (!connection.channel.security.membershipId) continue
      const deviceId = connection.channel.peerDeviceId
      if (seen.has(deviceId)) continue
      seen.add(deviceId)
      peers.push({
        deviceId,
        ...(connection.channel.mode === undefined ? {} : { mode: connection.channel.mode }),
      })
    }
    return peers
  }

  peerDeviceId(): string | undefined {
    const peers = this.peerDeviceIds()
    return peers.length === 1 ? peers[0] : undefined
  }

  connectionMode(): 'LAN' | 'P2P' | 'TURN' | 'Relay' | 'Disconnected' {
    const connection = this.active.values().next().value as ActiveConnection | undefined
    return connection?.channel.mode ?? (connection === undefined ? 'Disconnected' : 'Relay')
  }

  async send(message: RemoteMessage): Promise<void> {
    if (this.active.size === 0) return
    const encoded = encodeMessage(message)
    // Account broadcasts must never reach a restricted stream connection.
    await Promise.all([...this.active.values()]
      .filter(connection => connection.channel.security.membershipId)
      .map(connection => this.sendConnection(connection, message, encoded)))
  }

  revoke(deviceId: string): Promise<void> {
    const operation = this.acceptQueue.then(async () => {
      const revoked = [...this.active.values()].filter(connection => connection.channel.peerDeviceId === deviceId)
      await Promise.all(revoked.map(connection => this.disconnect(connection, 'DEVICE_REVOKED')))
    })
    this.acceptQueue = operation.catch(() => undefined)
    return operation
  }

  async closeConnection(connectionId: string, code?: string, detail?: ConnectionCloseDetail): Promise<boolean> {
    const connection = this.active.get(connectionId)
    if (connection === undefined) return false
    await this.disconnect(connection, code, detail)
    return true
  }

  close(): Promise<void> {
    this.closeEpoch += 1
    const operation = this.acceptQueue.then(async () => {
      await Promise.all([...this.active.values()].map(connection => this.disconnect(connection)))
    })
    this.acceptQueue = operation.catch(() => undefined)
    return operation
  }

  private async handle(connection: ActiveConnection, message: RemoteMessage): Promise<void> {
    if (!this.isActive(connection)) return
    const receivedAt = performance.now()
    const finishRead = connection.relay?.beginRequest(message)
    let delivered: RemoteMessage | undefined
    try {
      const response = await connection.router.handle(message)
      if (!this.isActive(connection)) return
      connection.relay?.transportChanged()
      const encodedResponse = encodeMessage(response)
      const limit = connection.channel.maxSecureMessageBytes ?? MAX_SECURE_MESSAGE_BYTES
      if (encodedResponse.byteLength <= limit) {
        const wait = response.type === 'rpc.response'
          ? connection.relay?.waitForList(message, encodedResponse.byteLength, receivedAt) : undefined
        if (wait === 'full') {
          await connection.channel.send(createRpcError(
            message.id, 'RATE_LIMITED', 'Too many pending directory responses.', undefined, true,
          ))
          return
        }
        if (wait) {
          await wait
          if (!this.isActive(connection)) return
        }
        if (wait && connection.channel.sendDirectory) await connection.channel.sendDirectory(response, encodedResponse)
        else await this.deliverToChannel(connection.channel, response, encodedResponse)
        delivered = response
        if (wait) connection.relay?.sent()
      } else {
        const endpoint = extractEndpoint(message)
        this.logger?.warn('host response exceeds secure channel', {
          endpoint,
          bytes: encodedResponse.byteLength,
          limit,
        })
        const outbound = createRpcError(
          message.id,
          'RESPONSE_TOO_LARGE',
          'The Host response is too large for the secure Remote channel. Request a smaller page.',
          { maxBytes: limit },
          true,
        )
        await connection.channel.send(outbound)
        delivered = outbound
      }
    } catch (error) {
      this.logger?.warn('peer message handling failed; disconnecting', {
        peerDeviceId: shortId(connection.channel.peerDeviceId),
        reason: diagnosticReason(error),
      })
      await this.disconnect(connection)
    } finally {
      finishRead?.(delivered)
    }
  }

  private async sendTo(
    connectionId: string,
    channel: AuthenticatedPeerChannel,
    message: RemoteMessage,
    encoded?: Uint8Array,
  ): Promise<void> {
    const connection = this.active.get(connectionId)
    if (connection === undefined || connection.channel !== channel) {
      throw new Error('peer channel is not active')
    }
    await this.sendConnection(connection, message, encoded)
  }

  private async deliverToChannel(channel: AuthenticatedPeerChannel, message: RemoteMessage, encoded?: Uint8Array): Promise<void> {
    if (encoded !== undefined && channel.sendEncoded !== undefined) {
      await channel.sendEncoded(message, encoded)
    } else {
      await channel.send(message)
    }
  }

  private async sendConnection(connection: ActiveConnection, message: RemoteMessage, encoded?: Uint8Array): Promise<void> {
    if (!this.isActive(connection)) {
      throw new Error('peer channel is not active')
    }
    const finishFrame = connection.relay?.beginFrame(message)
    try {
      await this.deliverToChannel(connection.channel, message, encoded)
      finishFrame?.()
    } catch (error) {
      this.logger?.warn('peer send failed; disconnecting', {
        peerDeviceId: shortId(connection.channel.peerDeviceId),
        messageType: message.type,
        reason: diagnosticReason(error),
      })
      await this.disconnect(connection)
      throw error instanceof Error ? error : new Error('peer send failed', { cause: error })
    }
  }

  private async disconnect(
    connection: ActiveConnection,
    code?: string,
    detail?: ConnectionCloseDetail,
  ): Promise<void> {
    if (!this.isActive(connection)) return
    this.active.delete(connection.channel.security.connectionId)
    connection.relay?.close()
    connection.unsubscribe()
    try {
      await connection.router.closePeerStreams()
    } finally {
      await connection.channel.close(code)
    }
    this.logger?.info('peer connection disconnected', {
      peerDeviceId: shortId(connection.channel.peerDeviceId),
      connectionId: shortId(connection.channel.security.connectionId),
      code: code === undefined ? 'closed' : safeControlLogCode(code),
      closedBy: detail?.closedBy ?? 'host',
      ...(detail?.retryable === undefined ? {} : { retryable: detail.retryable }),
    })
  }

  private isActive(connection: ActiveConnection): boolean {
    return this.active.get(connection.channel.security.connectionId) === connection
  }
}

export class ConnectionRejectedError extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}

function diagnosticReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/\s+/g, ' ').slice(0, 160) || 'Unknown peer connection failure.'
}

function extractEndpoint(message: RemoteMessage): string | undefined {
  if (!isRecord(message) || !isRecord(message.payload)) return undefined
  const payload = message.payload
  if (isRecord(payload.params)) {
    if (typeof payload.params.endpoint === 'string') return payload.params.endpoint
    if (typeof payload.params.method === 'string') return payload.params.method
  }
  if (typeof payload.endpoint === 'string') return payload.endpoint
  if (typeof payload.method === 'string') return payload.method
  return undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const ALLOWED_CONTROL_LOG_CODES = new Set<string>([
  ...errorCodes,
  'REQUEST_REJECTED',
  'IDENTITY_INVALID',
  'IDENTITY_LOCKED',
  'STORAGE_CONFLICT',
  'SERVER_CREDENTIALS_INVALID',
  'SERVER_CREDENTIALS_BUSY',
  'SERVER_CREDENTIALS_LOCK_DIRECTORY',
  'SERVER_CREDENTIALS_LOCK_UNSUPPORTED',
  'CREDENTIALS_REFRESHED',
])

export function safeControlLogCode(code: string, fallback = 'CONNECTION_FAILED'): string {
  return ALLOWED_CONTROL_LOG_CODES.has(code) ? code : fallback
}

function shortId(value: string): string { return value.length <= 12 ? value : `${value.slice(0, 8)}…${value.slice(-4)}` }
