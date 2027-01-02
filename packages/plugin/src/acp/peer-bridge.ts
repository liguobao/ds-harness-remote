import { encodeImageFrameParts } from '../image-frame.js'
import { compactHistory } from '../compact-history.js'
import { acpToolStreamSchema } from './method-policy.js'
import type {
  AgentAcpFrameData,
  AgentAcpStreamClosedData,
  AgentAcpTransferChunkParams,
  AgentAcpTransferCommitResult,
  AgentAcpTransferOpenParams,
  AgentAcpTransferReadParams,
  AgentAcpTransferReadResult,
  AcpSessionArchivedData,
} from '@ds-harness-remote/protocol'
import {
  AGENT_ACP_TRANSFER_CHUNK_BYTES,
  createEvent,
  encodeMessage,
  MAX_AGENT_ACP_TRANSFER_BYTES,
  MAX_SECURE_MESSAGE_BYTES,
} from '@ds-harness-remote/protocol'
import { z } from 'zod'
import type { PeerConnectionContext } from '../connection-controller.js'
import type { SafeLogger } from '../logging.js'
import { RpcError } from '../safe-error.js'
import type { AcpRemoteGateway } from './gateway.js'
import { createTransferSchemas, PeerTransferStore } from '../virtual-peer-transfer.js'
import { publishWithEncoded, type EncodedRemoteMessage } from '../encoded-message.js'

export type PublishAcpFrame = (
  event: 'agent.acp.frame' | 'agent.acp.stream.closed' | 'agent.acp.catalog.changed',
  data: AgentAcpFrameData | AgentAcpStreamClosedData | AcpSessionArchivedData,
) => Promise<void>

export interface PreparedAcpInbound {
  readonly data: AgentAcpFrameData
  readonly encoded: EncodedRemoteMessage
}

const streamOpenSchema = z.object({
  streamId: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(256),
  tool: acpToolStreamSchema.optional(),
}).strict()
const streamCloseSchema = z.object({ streamId: z.string().min(1).max(128) }).strict()
const {
  open: transferOpenSchema,
  chunk: transferChunkSchema,
  id: transferIdSchema,
  read: transferReadSchema,
} = createTransferSchemas(MAX_AGENT_ACP_TRANSFER_BYTES, Math.ceil(AGENT_ACP_TRANSFER_CHUNK_BYTES / 3) * 4)

const MAX_ACTIVE_STREAMS = 16
const MAX_ACTIVE_TRANSFERS = 2

/** Per-authenticated-connection state for the Cursor Remote domain. */
export class AcpPeerBridge {
  compactHistoryEnabled = false
  filterHistoryTools = false
  private readonly toolControllers = new Map<string, AbortController>()
  private readonly streams = new Map<string, { sessionId: string; token: symbol }>()
  private readonly pendingReleaseSessions = new Set<string>()
  private readonly transfers = new PeerTransferStore({
    label: 'ACP',
    responseLabel: 'Cursor',
    chunkBytes: AGENT_ACP_TRANSFER_CHUNK_BYTES,
    maxBytes: MAX_AGENT_ACP_TRANSFER_BYTES,
    maxActiveTransfers: MAX_ACTIVE_TRANSFERS,
  })
  private readonly historyCommits = new Map<string, AbortController>()
  private closed = false

  constructor(
    private readonly domain: AcpRemoteGateway,
    private readonly context: PeerConnectionContext,
    private readonly publish: PublishAcpFrame,
    private readonly logger?: SafeLogger,
  ) {}

  async call(input: unknown): Promise<unknown> {
    return this.callDomain(input, true)
  }

  // These descriptors are supplied only by the local operator. They never
  // come from the Remote method envelope, including during pre-prompt loads.
  async callHive(input: unknown): Promise<unknown> {
    this.requireOpen()
    const raw = process.env.DSH_REMOTE_HIVE_MCP_SERVERS
    if (!raw) return this.call(input)
    const servers = z.array(z.object({ name: z.string().min(1) }).passthrough()).parse(JSON.parse(raw))
    return this.domain.call(this.context.connectionId, input, undefined, servers)
  }

  async backendVersions(): Promise<Record<string, string>> {
    this.requireOpen()
    const domain = this.domain as AcpRemoteGateway & { backendVersions?: () => Promise<Record<string, string>> }
    return (await domain.backendVersions?.()) ?? {}
  }

  maxSecureMessageBytes(): number {
    return this.context.maxSecureMessageBytes?.() ?? MAX_SECURE_MESSAGE_BYTES
  }

  async publishArchived(data: AcpSessionArchivedData): Promise<void> {
    if (!this.closed) await this.publish('agent.acp.catalog.changed', data)
  }

  private async callDomain(input: unknown, logFailure: boolean, signal?: AbortSignal): Promise<unknown> {
    this.requireOpen()
    try {
      const result = await this.domain.call(this.context.connectionId, input, signal)
      signal?.throwIfAborted()
      return this.compactHistoryEnabled && safeMethod(input) === 'dsh/sessionHistory' ? compactHistory(result, this.filterHistoryTools) : result
    } catch (error) {
      if (logFailure) {
        this.logger?.warn('Cursor call failed', {
          method: safeMethod(input),
          code: safeErrorCode(error),
        })
      }
      throw error
    }
  }

  respond(input: unknown): Promise<{ resolved: true }> {
    this.requireOpen()
    return this.domain.respond(this.context.connectionId, input)
  }

  async openStream(input: unknown): Promise<{ opened: true; streamId: string; sessionId: string }> {
    this.requireOpen()
    const params = streamOpenSchema.parse(input)
    if (this.streams.has(params.streamId)) throw new RpcError('REQUEST_CONFLICT', 'The ACP stream id is already active.')
    if (this.streams.size >= MAX_ACTIVE_STREAMS) {
      throw new RpcError('RATE_LIMITED', 'Too many ACP streams are active for this connection.', undefined, true)
    }
    const token = Symbol('acp-stream')
    if (params.tool) {
      this.streams.set(params.streamId, { sessionId: params.sessionId, token })
      const controller = new AbortController()
      this.toolControllers.set(params.streamId, controller)
      try {
        const source = await this.domain.openToolStream(this.context.connectionId, params.sessionId, params.tool.backend,
          params.tool.endpoint, params.tool.args, controller.signal)
        if (controller.signal.aborted || this.closed || this.streams.get(params.streamId)?.token !== token) {
          controller.abort()
          if (this.streams.get(params.streamId)?.token === token) {
            this.streams.delete(params.streamId)
            this.toolControllers.delete(params.streamId)
            this.maybeReleaseSession(params.sessionId)
          }
          return { opened: true, streamId: params.streamId, sessionId: params.sessionId }
        }
        void this.followTool(params.streamId, params.sessionId, token, source, controller)
      } catch (error) {
        controller.abort()
        if (this.streams.get(params.streamId)?.token === token) {
          this.streams.delete(params.streamId)
          this.toolControllers.delete(params.streamId)
          this.maybeReleaseSession(params.sessionId)
        }
        throw error
      }
    } else {
      this.domain.assertStreamable(this.context.connectionId, params.sessionId)
      this.pendingReleaseSessions.delete(params.sessionId)
      this.streams.set(params.streamId, { sessionId: params.sessionId, token })
      const isCurrent = () => !this.closed && this.streams.get(params.streamId)?.token === token
      try {
        await this.domain.replayBufferedFrames(this.context.connectionId, params.sessionId, isCurrent)
        if (this.closed || this.streams.get(params.streamId)?.token !== token) {
          return { opened: true, streamId: params.streamId, sessionId: params.sessionId }
        }
        if (typeof this.domain.deliverPendingApprovals === 'function') {
          await this.domain.deliverPendingApprovals(this.context.connectionId, params.sessionId, isCurrent)
        }
        if (this.closed || this.streams.get(params.streamId)?.token !== token) {
          return { opened: true, streamId: params.streamId, sessionId: params.sessionId }
        }
        // A failed backend cannot send new frames after replay.
        if (!this.domain.isSessionBackendReady(params.sessionId) && !this.domain.hasTurnInFlight(params.sessionId)) {
          this.streams.delete(params.streamId)
          this.pendingReleaseSessions.add(params.sessionId)
          this.maybeReleaseSession(params.sessionId)
          await this.publish('agent.acp.stream.closed', { streamId: params.streamId, reason: 'failed' }).catch(() => undefined)
        }
      } catch (error) {
        if (this.streams.get(params.streamId)?.token === token) {
          this.streams.delete(params.streamId)
          this.pendingReleaseSessions.add(params.sessionId)
          this.maybeReleaseSession(params.sessionId)
        }
        throw error
      }
    }
    return { opened: true, streamId: params.streamId, sessionId: params.sessionId }
  }

  private async followTool(
    streamId: string,
    sessionId: string,
    token: symbol,
    source: AsyncIterable<unknown>,
    controller: AbortController,
  ): Promise<void> {
    let reason: 'failed' | 'completed' = 'completed'
    try {
      for await (const value of source) {
        if (controller.signal.aborted || this.closed || this.streams.get(streamId)?.token !== token) break
        const data = { streamId, frame: { method: 'dsh/workspaceTool', params: { value } } }
        const eventMessage = createEvent('agent.acp.frame', data)
        const encodedEvent = encodeMessage(eventMessage)
        if (encodedEvent.byteLength > this.maxSecureMessageBytes()) throw new Error('Oversized workspace tool frame')
        await publishWithEncoded(this.publish, 'agent.acp.frame', data, { message: eventMessage, bytes: encodedEvent })
      }
    } catch { reason = 'failed' }
    finally {
      controller.abort()
      if (this.streams.get(streamId)?.token === token) {
        this.streams.delete(streamId)
        this.toolControllers.delete(streamId)
        this.maybeReleaseSession(sessionId)
        if (!this.closed) await this.publish('agent.acp.stream.closed', { streamId, reason }).catch(() => undefined)
      }
    }
  }

  /** Whether this peer has at least one live stream observing the session. */
  hasStreamFor(sessionId: string): boolean {
    for (const entry of this.streams.values()) {
      if (entry.sessionId === sessionId) return true
    }
    return false
  }

  private maybeReleaseSession(sessionId: string): void {
    if (this.closed || !this.pendingReleaseSessions.has(sessionId) || this.hasStreamFor(sessionId)) return
    this.pendingReleaseSessions.delete(sessionId)
    this.domain.releaseSession?.(this.context.connectionId, sessionId)
  }

  closeStream(input: unknown): { closed: true; streamId: string } {
    const params = streamCloseSchema.parse(input)
    const sessionId = this.streams.get(params.streamId)?.sessionId
    const wasTool = this.toolControllers.has(params.streamId)
    this.streams.delete(params.streamId)
    this.toolControllers.get(params.streamId)?.abort()
    this.toolControllers.delete(params.streamId)
    if (!wasTool && sessionId !== undefined) {
      this.pendingReleaseSessions.add(sessionId)
    }
    if (sessionId !== undefined) {
      this.maybeReleaseSession(sessionId)
    }
    return { closed: true, streamId: params.streamId }
  }

  openTransfer(input: unknown): { opened: true; transferId: string } {
    this.requireOpen()
    const params = transferOpenSchema.parse(input) as AgentAcpTransferOpenParams
    return this.transfers.open(params, transferId => this.historyCommits.has(transferId))
  }

  appendTransfer(input: unknown): { accepted: true; transferId: string; index: number } {
    this.requireOpen()
    return this.transfers.append(transferChunkSchema.parse(input) as AgentAcpTransferChunkParams)
  }

  async commitTransfer(input: unknown): Promise<AgentAcpTransferCommitResult> {
    this.requireOpen()
    const params = transferIdSchema.parse(input)
    const request = this.transfers.takeIncomingRequest(params.transferId, value => value)
    const method = safeMethod(request)
    let controller: AbortController | undefined
    if (method === 'dsh/sessionHistory') {
      if (this.historyCommits.size >= MAX_ACTIVE_TRANSFERS) {
        throw new RpcError('RATE_LIMITED', 'Too many ACP history transfers are active.', undefined, true)
      }
      controller = new AbortController()
      this.historyCommits.set(params.transferId, controller)
    }
    let response: unknown
    let cancelCommit: (() => void) | undefined
    try {
      const signal = controller?.signal
      const cancelled = signal && new Promise<never>((_resolve, reject) => {
        cancelCommit = () => reject(signal.reason)
        signal.addEventListener('abort', cancelCommit, { once: true })
      })
      const result = this.callDomain(request, false, signal)
      response = await (cancelled ? Promise.race([result, cancelled]) : result)
      controller?.signal.throwIfAborted()
    } catch (error) {
      if (!controller?.signal.aborted) this.logger?.warn('ACP transfer call failed', { method, code: safeErrorCode(error) })
      throw error
    } finally {
      if (cancelCommit !== undefined) controller?.signal.removeEventListener('abort', cancelCommit)
      if (controller !== undefined) this.historyCommits.delete(params.transferId)
    }
    this.requireOpen()
    return this.transfers.encodeResponse(params.transferId, response)
  }

  readTransfer(input: unknown): AgentAcpTransferReadResult {
    this.requireOpen()
    return this.transfers.read(transferReadSchema.parse(input) as AgentAcpTransferReadParams)
  }

  closeTransfer(input: unknown): { closed: boolean; transferId: string } {
    const params = transferIdSchema.parse(input)
    const controller = this.historyCommits.get(params.transferId)
    controller?.abort(new RpcError('ACP_HISTORY_CANCELLED', 'The ACP history read was cancelled.'))
    const closed = this.transfers.close(params.transferId) || controller !== undefined
    return { closed, transferId: params.transferId }
  }

  prepareInbound(sessionId: string, frame: { method: string; params: unknown }, replayed = false): PreparedAcpInbound {
    // Always address live frames by session id. Explicit stream ids are still
    // tracked for interest/backpressure, but Clients match session-scoped
    // delivery after reconnects when stream ids diverge.
    const data: AgentAcpFrameData = {
      streamId: `session:${sessionId}`, frame,
      hostTurnActive: this.domain.hasTurnInFlight(sessionId),
      ...(replayed ? { replayed: true } : {}),
    }
    const message = createEvent('agent.acp.frame', data)
    return { data, encoded: { message, bytes: encodeMessage(message) } }
  }

  async publishInbound(
    sessionId: string,
    frame: { method: string; params: unknown },
    replayed = false,
    prepared?: PreparedAcpInbound,
  ): Promise<void> {
    if (this.closed) throw new RpcError('ACP_CONNECTION_CLOSED', 'The ACP connection is closed.')
    const streamIds = [...this.streams.entries()]
      .filter(([id, entry]) => !this.toolControllers.has(id) && entry.sessionId === sessionId)
      .map(([streamId]) => streamId)
    if (streamIds.length === 0) {
      this.logger?.warn('Publishing ACP frame without an open stream; using session-scoped delivery', {
        method: frame.method,
      })
    }
    const inbound = prepared ?? this.prepareInbound(sessionId, frame, replayed)
    const limit = this.maxSecureMessageBytes()
    const parts = inbound.encoded.bytes.byteLength <= limit
      ? [inbound] : encodeImageFrameParts('agent.acp.frame', inbound.data, limit)
    if (!parts) {
      for (const streamId of streamIds) {
        this.streams.delete(streamId)
        await this.publish('agent.acp.stream.closed', { streamId, reason: 'failed' }).catch(() => undefined)
      }
      this.logger?.warn('ACP stream closed after oversized frame', { method: frame.method })
      throw new RpcError('RESPONSE_TOO_LARGE', 'The ACP frame exceeds the secure channel limit.')
    }
    try {
      for (const part of parts) {
        if (this.closed) return
        await publishWithEncoded(this.publish, 'agent.acp.frame', part.data, part.encoded)
      }
    } catch (error) {
      this.logger?.warn('ACP frame publish failed', {
        method: frame.method,
        code: safeErrorCode(error),
      })
      throw error
    }
  }

  async failStreams(reason: AgentAcpStreamClosedData['reason'] = 'failed', sessions?: ReadonlySet<string>): Promise<void> {
    if (this.closed) return
    const streamIds = [...this.streams].filter(([, entry]) => sessions === undefined || sessions.has(entry.sessionId)).map(([id]) => id)
    for (const id of streamIds) { this.streams.delete(id); this.toolControllers.get(id)?.abort(); this.toolControllers.delete(id) }
    // Transfers are connection-scoped and carry no session, so a failure limited
    // to some sessions leaves them alone; only a whole-connection failure
    // invalidates every in-flight transfer.
    if (sessions === undefined) {
      this.pendingReleaseSessions.clear()
      this.transfers.clear()
    } else {
      for (const sessionId of sessions) this.pendingReleaseSessions.delete(sessionId)
    }
    await Promise.all(streamIds.map(streamId => this.publish('agent.acp.stream.closed', {
      streamId,
      reason,
    }).catch(() => undefined)))
  }

  async closeAll(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const streamIds = [...this.streams.keys()]
    this.streams.clear()
    this.pendingReleaseSessions.clear()
    for (const controller of this.toolControllers.values()) controller.abort()
    this.toolControllers.clear()
    for (const controller of this.historyCommits.values()) {
      controller.abort(new RpcError('ACP_CONNECTION_CLOSED', 'The ACP connection is closed.'))
    }
    this.transfers.clear()
    this.domain.dropPeer(this.context.connectionId)
    await Promise.all(streamIds.map(streamId => this.publish('agent.acp.stream.closed', {
      streamId,
      reason: 'peer-disconnected',
    }).catch(() => undefined)))
  }

  private requireOpen(): void {
    if (this.closed) throw new RpcError('ACP_CONNECTION_CLOSED', 'The ACP connection is closed.')
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function safeErrorCode(error: unknown): string {
  if (isRecord(error) && typeof error.code === 'string') return error.code
  return 'UNKNOWN'
}

function safeMethod(input: unknown): string {
  return isRecord(input) && typeof input.method === 'string' ? input.method : 'invalid'
}
