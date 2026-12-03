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
} from '@dsh-remote/protocol'
import {
  AGENT_ACP_TRANSFER_CHUNK_BYTES,
  createEvent,
  encodeMessage,
  MAX_AGENT_ACP_TRANSFER_BYTES,
  MAX_SECURE_MESSAGE_BYTES,
} from '@dsh-remote/protocol'
import { z } from 'zod'
import type { PeerConnectionContext } from '../connection-controller.js'
import type { SafeLogger } from '../logging.js'
import { RpcError } from '../safe-error.js'
import { MAX_BUFFERED_ACP_FRAMES, type AcpRemoteGateway } from './gateway.js'
import { createTransferSchemas, PeerTransferStore } from '../virtual-peer-transfer.js'

export type PublishAcpFrame = (
  event: 'agent.acp.frame' | 'agent.acp.stream.closed' | 'agent.acp.catalog.changed',
  data: AgentAcpFrameData | AgentAcpStreamClosedData | AcpSessionArchivedData,
) => Promise<void>

interface OpeningStream {
  sessionId: string
  afterSeq?: number
  queue: Array<{ frame: { method: string; params: unknown }; meta?: { streamSeq?: number; hostTurnActive?: boolean } }>
  truncated: boolean
}

const streamOpenSchema = z.object({
  streamId: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(256),
  afterSeq: z.number().int().min(0).safe().optional(),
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
  private readonly toolControllers = new Map<string, AbortController>()
  private readonly streams = new Map<string, string>()
  private readonly openingStreams = new Map<string, OpeningStream>()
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

  async publishArchived(data: AcpSessionArchivedData): Promise<void> {
    if (!this.closed) await this.publish('agent.acp.catalog.changed', data)
  }

  private async callDomain(input: unknown, logFailure: boolean, signal?: AbortSignal): Promise<unknown> {
    this.requireOpen()
    try {
      const result = await this.domain.call(this.context.connectionId, input, signal)
      signal?.throwIfAborted()
      return this.compactHistoryEnabled && safeMethod(input) === 'dsh/sessionHistory' ? compactHistory(result) : result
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

  async openStream(input: unknown): Promise<{
    opened: true
    streamId: string
    sessionId: string
    streamSeq?: number
    replayTruncated?: true
  }> {
    this.requireOpen()
    const params = streamOpenSchema.parse(input)
    if (this.streams.has(params.streamId) || this.openingStreams.has(params.streamId)) {
      throw new RpcError('REQUEST_CONFLICT', 'The ACP stream id is already active.')
    }
    if (this.streams.size + this.openingStreams.size >= MAX_ACTIVE_STREAMS) {
      throw new RpcError('RATE_LIMITED', 'Too many ACP streams are active for this connection.', undefined, true)
    }
    this.domain.assertStreamable(this.context.connectionId, params.sessionId)
    if (params.tool) {
      this.streams.set(params.streamId, params.sessionId)
      const controller = new AbortController()
      this.toolControllers.set(params.streamId, controller)
      try {
        const source = await this.domain.openToolStream(this.context.connectionId, params.sessionId, params.tool.backend,
          params.tool.endpoint, params.tool.args, controller.signal)
        if (controller.signal.aborted || this.closed) { controller.abort(); return { opened: true, streamId: params.streamId, sessionId: params.sessionId } }
        void this.followTool(params.streamId, source, controller)
      } catch (error) {
        controller.abort()
        this.streams.delete(params.streamId)
        this.toolControllers.delete(params.streamId)
        throw error
      }
      return { opened: true, streamId: params.streamId, sessionId: params.sessionId }
    }
    const opening: OpeningStream = {
      sessionId: params.sessionId,
      afterSeq: params.afterSeq,
      queue: [],
      truncated: false,
    }
    this.openingStreams.set(params.streamId, opening)
    let replayTruncated = false
    let lastSentSeq = params.afterSeq ?? 0
    try {
      const replay = await this.domain.replayBufferedFrames(this.context.connectionId, params.sessionId, params.afterSeq)
      if (replay?.truncated) replayTruncated = true
      if (typeof replay?.lastReplayedSeq === 'number') {
        lastSentSeq = Math.max(lastSentSeq, replay.lastReplayedSeq)
      }
      while (opening.queue.length > 0) {
        this.requireOpen()
        if (this.openingStreams.get(params.streamId) !== opening) {
          if (this.closed) throw new RpcError('ACP_CONNECTION_CLOSED', 'The ACP stream was closed while opening.')
          if (opening.queue.length > 0 && typeof this.domain.rebufferOpeningFrames === 'function') {
            this.domain.rebufferOpeningFrames(params.sessionId, opening.queue, replayTruncated || opening.truncated)
          }
          return { opened: true, streamId: params.streamId, sessionId: params.sessionId }
        }
        if (opening.truncated) {
          replayTruncated = true
          opening.truncated = false
        }
        const entry = opening.queue.shift()!
        if (entry.meta?.streamSeq !== undefined && entry.meta.streamSeq <= lastSentSeq) continue
        try {
          await this.publishReplayFrame(params.sessionId, entry.frame, entry.meta)
          if (entry.meta?.streamSeq !== undefined) {
            lastSentSeq = Math.max(lastSentSeq, entry.meta.streamSeq)
          }
        } catch (error) {
          if (isResponseTooLargeError(error)) {
            replayTruncated = true
            this.logger?.warn('Skipped oversized staged ACP frame during stream open', {
              streamId: params.streamId,
              method: entry.frame.method,
            })
            continue
          }
          opening.queue.unshift(entry)
          throw error
        }
      }
      this.requireOpen()
      if (this.openingStreams.get(params.streamId) !== opening) {
        if (this.closed) throw new RpcError('ACP_CONNECTION_CLOSED', 'The ACP stream was closed while opening.')
        if (opening.queue.length > 0 && typeof this.domain.rebufferOpeningFrames === 'function') {
          this.domain.rebufferOpeningFrames(params.sessionId, opening.queue, replayTruncated || opening.truncated)
        }
        return { opened: true, streamId: params.streamId, sessionId: params.sessionId }
      }
      if (opening.truncated) replayTruncated = true
      this.openingStreams.delete(params.streamId)
      this.streams.set(params.streamId, params.sessionId)
      if (typeof this.domain.deliverPendingApprovals === 'function') {
        await this.domain.deliverPendingApprovals(this.context.connectionId, params.sessionId)
      }
      // A failed backend cannot send new frames after replay.
      if (!this.domain.isSessionBackendReady(params.sessionId) && !this.domain.hasTurnInFlight(params.sessionId)) {
        this.streams.delete(params.streamId)
        await this.publish('agent.acp.stream.closed', { streamId: params.streamId, reason: 'failed' }).catch(() => undefined)
      }
    } catch (error) {
      if (this.openingStreams.get(params.streamId) === opening) {
        this.openingStreams.delete(params.streamId)
      }
      this.streams.delete(params.streamId)
      if (opening.queue.length > 0 && typeof this.domain.rebufferOpeningFrames === 'function') {
        this.domain.rebufferOpeningFrames(params.sessionId, opening.queue, replayTruncated || opening.truncated)
      }
      throw error
    }
    const streamSeq = typeof this.domain.currentStreamSeq === 'function'
      ? this.domain.currentStreamSeq(params.sessionId)
      : undefined
    return {
      opened: true,
      streamId: params.streamId,
      sessionId: params.sessionId,
      ...(streamSeq !== undefined ? { streamSeq } : {}),
      ...(replayTruncated ? { replayTruncated: true as const } : {}),
    }
  }

  private async followTool(streamId: string, source: AsyncIterable<unknown>, controller: AbortController): Promise<void> {
    let reason: 'failed' | 'completed' = 'completed'
    try {
      for await (const value of source) {
        if (controller.signal.aborted || this.closed) break
        const data = { streamId, frame: { method: 'dsh/workspaceTool', params: { value } } }
        if (encodeMessage(createEvent('agent.acp.frame', data)).byteLength > MAX_SECURE_MESSAGE_BYTES) throw new Error('Oversized workspace tool frame')
        await this.publish('agent.acp.frame', data)
      }
    } catch { reason = 'failed' }
    finally {
      this.streams.delete(streamId)
      this.toolControllers.delete(streamId)
      controller.abort()
      if (!this.closed) await this.publish('agent.acp.stream.closed', { streamId, reason }).catch(() => undefined)
    }
  }

  /** Whether this peer has at least one live stream observing the session. */
  hasStreamFor(sessionId: string): boolean {
    for (const target of this.streams.values()) {
      if (target === sessionId) return true
    }
    for (const opening of this.openingStreams.values()) {
      if (opening.sessionId === sessionId) return true
    }
    return false
  }

  closeStream(input: unknown): { closed: true; streamId: string } {
    const params = streamCloseSchema.parse(input)
    this.streams.delete(params.streamId)
    this.openingStreams.delete(params.streamId)
    this.toolControllers.get(params.streamId)?.abort()
    this.toolControllers.delete(params.streamId)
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

  async publishReplayFrame(
    sessionId: string,
    frame: { method: string; params: unknown },
    meta?: { streamSeq?: number; hostTurnActive?: boolean },
  ): Promise<void> {
    this.requireOpen()
    const data: AgentAcpFrameData = {
      streamId: `session:${sessionId}`,
      ...(meta?.streamSeq !== undefined ? { streamSeq: meta.streamSeq } : {}),
      ...(meta?.hostTurnActive !== undefined ? { hostTurnActive: meta.hostTurnActive } : {}),
      frame,
    }
    if (encodeMessage(createEvent('agent.acp.frame', data)).byteLength > MAX_SECURE_MESSAGE_BYTES) {
      throw new RpcError('RESPONSE_TOO_LARGE', 'The ACP frame exceeds the secure channel limit.')
    }
    await this.publish('agent.acp.frame', data)
  }

  async publishInbound(
    sessionId: string,
    frame: { method: string; params: unknown },
    meta?: { streamSeq?: number; hostTurnActive?: boolean },
  ): Promise<void> {
    if (this.closed) throw new RpcError('ACP_CONNECTION_CLOSED', 'The ACP connection is closed.')
    const streamIds = [...this.streams.entries()]
      .filter(([id, targetSessionId]) => !this.toolControllers.has(id) && targetSessionId === sessionId)
      .map(([streamId]) => streamId)
    const matchingOpening = [...this.openingStreams.values()].filter(opening => opening.sessionId === sessionId)
    const data: AgentAcpFrameData = {
      streamId: `session:${sessionId}`,
      ...(meta?.streamSeq !== undefined ? { streamSeq: meta.streamSeq } : {}),
      ...(meta?.hostTurnActive !== undefined ? { hostTurnActive: meta.hostTurnActive } : {}),
      frame,
    }
    if (streamIds.length === 0 && matchingOpening.length > 0) {
      if (encodeMessage(createEvent('agent.acp.frame', data)).byteLength > MAX_SECURE_MESSAGE_BYTES) {
        for (const opening of matchingOpening) opening.truncated = true
        this.logger?.warn('Dropped oversized live ACP frame while stream is opening', { method: frame.method })
        throw new RpcError('RESPONSE_TOO_LARGE', 'The ACP frame exceeds the secure channel limit.')
      }
      for (const opening of matchingOpening) {
        opening.queue.push({ frame, meta })
        while (opening.queue.length > MAX_BUFFERED_ACP_FRAMES) {
          opening.queue.shift()
          opening.truncated = true
        }
      }
      return
    }
    if (streamIds.length === 0) {
      this.logger?.warn('Publishing ACP frame without an open stream; using session-scoped delivery', {
        method: frame.method,
      })
    }
    // Always address live frames by session id. Explicit stream ids are still
    // tracked for interest/backpressure, but Clients match session-scoped
    // delivery after reconnects when stream ids diverge.
    if (encodeMessage(createEvent('agent.acp.frame', data)).byteLength > MAX_SECURE_MESSAGE_BYTES) {
      for (const streamId of streamIds) {
        this.streams.delete(streamId)
        await this.publish('agent.acp.stream.closed', { streamId, reason: 'failed' }).catch(() => undefined)
      }
      this.logger?.warn('ACP stream closed after oversized frame', { method: frame.method })
      throw new RpcError('RESPONSE_TOO_LARGE', 'The ACP frame exceeds the secure channel limit.')
    }
    try {
      await this.publish('agent.acp.frame', data)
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
    const activeIds = [...this.streams].filter(([, sessionId]) => sessions === undefined || sessions.has(sessionId)).map(([id]) => id)
    const openingIds = [...this.openingStreams].filter(([, opening]) => sessions === undefined || sessions.has(opening.sessionId)).map(([id]) => id)
    const streamIds = [...new Set([...activeIds, ...openingIds])]
    for (const id of streamIds) {
      this.streams.delete(id)
      this.openingStreams.delete(id)
      this.toolControllers.get(id)?.abort()
      this.toolControllers.delete(id)
    }
    // Transfers are connection-scoped and carry no session, so a failure limited
    // to some sessions leaves them alone; only a whole-connection failure
    // invalidates every in-flight transfer.
    if (sessions === undefined) {
      this.transfers.clear()
    }
    await Promise.all(streamIds.map(streamId => this.publish('agent.acp.stream.closed', {
      streamId,
      reason,
    }).catch(() => undefined)))
  }

  async closeAll(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const streamIds = [...new Set([...this.streams.keys(), ...this.openingStreams.keys()])]
    this.streams.clear()
    this.openingStreams.clear()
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

function isResponseTooLargeError(error: unknown): boolean {
  return isRecord(error) && error.code === 'RESPONSE_TOO_LARGE'
}

function safeMethod(input: unknown): string {
  return isRecord(input) && typeof input.method === 'string' ? input.method : 'invalid'
}
