import { encodeImageFrameParts, imageFrameParts } from '../image-frame.js'
import { filterHistoryTools } from '../filter-history-tools.js'
import { compactHistory } from '../compact-history.js'
import { previewCall } from './history-preview.js'
import type {
  CodexAppFrameData,
  CodexAppStreamClosedData,
  CodexAppTransferChunkParams,
  CodexAppTransferCommitResult,
  CodexAppTransferOpenParams,
  CodexAppTransferReadParams,
  CodexAppTransferReadResult,
} from '@ds-harness-remote/protocol'
import {
  CODEX_APP_TRANSFER_CHUNK_BYTES,
  createEvent,
  encodeMessage,
  MAX_ACTIVE_TRANSFERS_PER_DIRECTION,
  MAX_IMAGE_FRAME_LENGTH,
  MAX_ALPHA_STREAMS_PER_CONNECTION,
  MAX_CODEX_APP_TRANSFER_BYTES,
  MAX_SECURE_MESSAGE_BYTES,
} from '@ds-harness-remote/protocol'
import { z } from 'zod'
import type { PeerConnectionContext } from '../connection-controller.js'
import type { SafeLogger } from '../logging.js'
import { RpcError } from '../safe-error.js'
import { MAX_BUFFERED_CODEX_FRAMES, type CodexRemoteDomain } from './domain.js'
import { createTransferSchemas, PeerTransferStore } from '../virtual-peer-transfer.js'
import { publishWithEncoded } from '../encoded-message.js'

export type PublishCodexFrame = (
  event: 'codex.app.frame' | 'codex.app.stream.closed',
  data: CodexAppFrameData | CodexAppStreamClosedData,
) => Promise<void>

interface OpeningStream {
  threadId: string
  queue: Array<{ method: string; params: unknown }>
  truncated: boolean
  stagedImageBytes: number
}

const streamOpenSchema = z.object({
  streamId: z.string().min(1).max(128),
  threadId: z.string().min(1).max(256),
}).strict()
const streamCloseSchema = z.object({ streamId: z.string().min(1).max(128) }).strict()
const {
  open: transferOpenSchema,
  chunk: transferChunkSchema,
  id: transferIdSchema,
  read: transferReadSchema,
} = createTransferSchemas(MAX_CODEX_APP_TRANSFER_BYTES, Math.ceil(CODEX_APP_TRANSFER_CHUNK_BYTES / 3) * 4)

const MAX_ACTIVE_STREAMS = MAX_ALPHA_STREAMS_PER_CONNECTION
const MAX_ACTIVE_TRANSFERS = MAX_ACTIVE_TRANSFERS_PER_DIRECTION

/** Per-authenticated-connection state for the Codex Remote domain. */
export class CodexPeerBridge {
  compactHistoryEnabled = false
  filterHistoryTools = false
  private readonly streams = new Map<string, string>()
  private readonly openingStreams = new Map<string, OpeningStream>()
  private readonly pendingOpens = new Map<string, { threadId: string; cancelled: boolean }>()
  private readonly transfers = new PeerTransferStore({
    label: 'Codex',
    chunkBytes: CODEX_APP_TRANSFER_CHUNK_BYTES,
    maxBytes: MAX_CODEX_APP_TRANSFER_BYTES,
    maxActiveTransfers: MAX_ACTIVE_TRANSFERS,
  })
  private closed = false

  constructor(
    private readonly domain: CodexRemoteDomain,
    private readonly context: PeerConnectionContext,
    private readonly publish: PublishCodexFrame,
    private readonly logger?: SafeLogger,
  ) {}

  async call(input: unknown): Promise<unknown> {
    return this.callDomain(input, true)
  }

  // Private Host callback, never a field in a client-supplied request.
  async startHiveTurn(params: unknown, onDispatch: () => void): Promise<unknown> {
    this.requireOpen()
    return this.domain.call(this.context.connectionId, { method: 'turn/start', params }, { onTurnDispatch: onDispatch })
  }

  async resumeHiveThread(threadId: string) {
    this.requireOpen()
    return this.domain.resumeHiveThread(this.context.connectionId, this, threadId)
  }

  async hiveRevision(threadId: string) {
    this.requireOpen()
    const revision = await this.domain.hiveRevision(this.context.connectionId, this, threadId)
    this.requireOpen()
    return revision
  }

  async probeHiveDesktop(threadId: string, cwd: string, cursor: import('./desktop-activity.js').DesktopActivity) {
    this.requireOpen()
    const activity = await this.domain.probeHiveDesktop(this.context.connectionId, this, threadId, cwd, cursor)
    this.requireOpen()
    return activity
  }

  async readHiveHistory(threadId: string, cwd?: string, limit?: number, prepareResume = false, check?: () => void) {
    this.requireOpen()
    const history = await this.domain.readHiveHistory(this.context.connectionId, this, threadId, cwd, limit, prepareResume, check)
    this.requireOpen()
    return history
  }

  private async callDomain(input: unknown, logFailure: boolean): Promise<unknown> {
    this.requireOpen()
    try {
      const history = this.compactHistoryEnabled && safeMethod(input) === 'dsh/sessionHistory'
      const filter = history && this.filterHistoryTools
      const result = await previewCall(this, input, async value => {
        const page = await this.domain.call(this.context.connectionId, value)
        // Inspect the original result before the preview replaces it with a detail handle.
        return filter ? filterHistoryTools(page) : page
      })
      return history ? compactHistory(result) : result
    } catch (error) {
      if (logFailure) {
        this.logger?.warn('Codex call failed', {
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

  async openStream(input: unknown): Promise<{ opened: true; streamId: string; threadId: string; replayTruncated?: true }> {
    this.requireOpen()
    const params = streamOpenSchema.parse(input)
    if (this.streams.has(params.streamId) || this.openingStreams.has(params.streamId) || this.pendingOpens.has(params.streamId)) {
      throw new RpcError('REQUEST_CONFLICT', 'The Codex stream id is already active.')
    }
    if (this.streams.size + this.openingStreams.size + this.pendingOpens.size >= MAX_ACTIVE_STREAMS) {
      throw new RpcError('RATE_LIMITED', 'Too many Codex streams are active for this connection.', undefined, true)
    }
    const pending = { threadId: params.threadId, cancelled: false }
    this.pendingOpens.set(params.streamId, pending)
    let replayTruncated = false
    try {
      await this.domain.useThread(params.threadId, async () => {
        await this.domain.call(this.context.connectionId, {
          method: 'thread/read',
          params: { threadId: params.threadId, includeTurns: false },
        })
        this.requireOpen()
        if (pending.cancelled || this.pendingOpens.get(params.streamId) !== pending) {
          throw new RpcError('CODEX_CONNECTION_CLOSED', 'The Codex stream was closed while opening.')
        }
        this.pendingOpens.delete(params.streamId)
        if (this.streams.has(params.streamId) || this.openingStreams.has(params.streamId)) {
          throw new RpcError('REQUEST_CONFLICT', 'The Codex stream id is already active.')
        }
        if (this.streams.size + this.openingStreams.size + this.pendingOpens.size >= MAX_ACTIVE_STREAMS) {
          throw new RpcError('RATE_LIMITED', 'Too many Codex streams are active for this connection.', undefined, true)
        }
        const opening: OpeningStream = { threadId: params.threadId, queue: [], truncated: false, stagedImageBytes: 0 }
        this.openingStreams.set(params.streamId, opening)
        try {
          const replay = typeof this.domain.replayBufferedFrames === 'function'
            ? await this.domain.replayBufferedFrames(this.context.connectionId, params.streamId, params.threadId)
            : { replayed: 0, truncated: false }
          replayTruncated = replay.truncated
          while (opening.queue.length > 0) {
            this.requireOpen()
            if (this.openingStreams.get(params.streamId) !== opening) {
              throw new RpcError('CODEX_CONNECTION_CLOSED', 'The Codex stream was closed while opening.')
            }
            if (opening.truncated) {
              replayTruncated = true
              opening.truncated = false
            }
            const frame = opening.queue.shift()!
            try {
              await this.publishReplayFrame(params.streamId, frame)
            } catch (error) {
              if (isResponseTooLargeError(error)) {
                this.logger?.warn('Skipped oversized staged Codex frame during stream open', {
                  streamId: params.streamId,
                  method: frame.method,
                })
                continue
              }
              opening.queue.unshift(frame)
              throw error
            }
          }
          this.requireOpen()
          if (this.openingStreams.get(params.streamId) !== opening) {
            throw new RpcError('CODEX_CONNECTION_CLOSED', 'The Codex stream was closed while opening.')
          }
          if (opening.truncated) replayTruncated = true
          if (typeof this.domain.deliverPendingApprovals === 'function') {
            await this.domain.deliverPendingApprovals(this.context.connectionId, params.streamId, params.threadId)
          }
          this.requireOpen()
          if (this.openingStreams.get(params.streamId) !== opening) {
            throw new RpcError('CODEX_CONNECTION_CLOSED', 'The Codex stream was closed while opening.')
          }
          this.openingStreams.delete(params.streamId)
          this.streams.set(params.streamId, params.threadId)
        } catch (error) {
          if (this.openingStreams.get(params.streamId) === opening) {
            this.openingStreams.delete(params.streamId)
          }
          if (opening.queue.length > 0 && typeof this.domain.rebufferOpeningFrames === 'function') {
            this.domain.rebufferOpeningFrames(params.threadId, opening.queue, replayTruncated || opening.truncated)
          }
          throw error
        }
      })
    } finally {
      if (this.pendingOpens.get(params.streamId) === pending) {
        this.pendingOpens.delete(params.streamId)
      }
    }
    return {
      opened: true,
      streamId: params.streamId,
      threadId: params.threadId,
      ...(replayTruncated ? { replayTruncated: true as const } : {}),
    }
  }

  async closeStream(input: unknown): Promise<{ closed: true; streamId: string }> {
    const params = streamCloseSchema.parse(input)
    const pending = this.pendingOpens.get(params.streamId)
    if (pending !== undefined) {
      pending.cancelled = true
      this.pendingOpens.delete(params.streamId)
    }
    const threadId = this.streams.get(params.streamId) ?? this.openingStreams.get(params.streamId)?.threadId
    this.streams.delete(params.streamId)
    this.openingStreams.delete(params.streamId)
    if (threadId !== undefined) await this.domain.releaseThread(threadId)
    return { closed: true, streamId: params.streamId }
  }

  openTransfer(input: unknown): { opened: true; transferId: string } {
    this.requireOpen()
    return this.transfers.open(transferOpenSchema.parse(input) as CodexAppTransferOpenParams)
  }

  appendTransfer(input: unknown): { accepted: true; transferId: string; index: number } {
    this.requireOpen()
    return this.transfers.append(transferChunkSchema.parse(input) as CodexAppTransferChunkParams)
  }

  async commitTransfer(input: unknown): Promise<CodexAppTransferCommitResult> {
    this.requireOpen()
    const params = transferIdSchema.parse(input)
    const request = this.transfers.takeIncomingRequest(params.transferId, value => value)
    let response: unknown
    try {
      response = await this.callDomain(request, false)
    } catch (error) {
      this.logger?.warn('Codex transfer call failed', {
        method: safeMethod(request),
        code: safeErrorCode(error),
      })
      throw error
    }
    this.requireOpen()
    return this.transfers.encodeResponse(params.transferId, response)
  }

  readTransfer(input: unknown): CodexAppTransferReadResult {
    this.requireOpen()
    return this.transfers.read(transferReadSchema.parse(input) as CodexAppTransferReadParams)
  }

  closeTransfer(input: unknown): { closed: boolean; transferId: string } {
    const params = transferIdSchema.parse(input)
    return { closed: this.transfers.close(params.transferId), transferId: params.transferId }
  }

  hasThreadSubscription(threadId: string): boolean {
    for (const target of this.streams.values()) if (target === threadId) return true
    for (const opening of this.openingStreams.values()) if (opening.threadId === threadId) return true
    return false
  }

  removeThreadSubscriptions(threadId: string): void {
    for (const [streamId, targetThreadId] of this.streams) {
      if (targetThreadId === threadId) this.streams.delete(streamId)
    }
    for (const [streamId, opening] of this.openingStreams) {
      if (opening.threadId === threadId) this.openingStreams.delete(streamId)
    }
    for (const [streamId, pending] of this.pendingOpens) {
      if (pending.threadId !== threadId) continue
      pending.cancelled = true
      this.pendingOpens.delete(streamId)
    }
  }

  async publishReplayFrame(streamId: string, frame: { method: string; params: unknown }): Promise<void> {
    this.requireOpen()
    if (!await this.publishFrame({ streamId, frame })) {
      this.logger?.warn('Skipped oversized buffered Codex frame during replay', { streamId, method: frame.method })
    }
  }

  private async publishFrame(data: CodexAppFrameData): Promise<boolean> {
    const limit = this.context.maxSecureMessageBytes?.() ?? MAX_SECURE_MESSAGE_BYTES
    const eventMessage = createEvent('codex.app.frame', data)
    const encodedEvent = encodeMessage(eventMessage)
    if (encodedEvent.byteLength <= limit) {
      this.requireOpen()
      await publishWithEncoded(this.publish, 'codex.app.frame', data, { message: eventMessage, bytes: encodedEvent })
      return true
    }
    const parts = encodeImageFrameParts('codex.app.frame', data, limit)
    if (!parts) return false
    for (const part of parts) {
      this.requireOpen()
      await publishWithEncoded(this.publish, 'codex.app.frame', part.data, part.encoded)
    }
    return true
  }

  async publishInbound(threadId: string, frame: { method: string; params: unknown }): Promise<void> {
    if (this.closed) return
    for (const [streamId, opening] of this.openingStreams) {
      if (opening.threadId !== threadId) continue
      const limit = this.context.maxSecureMessageBytes?.() ?? MAX_SECURE_MESSAGE_BYTES
      const bytes = encodeMessage(createEvent('codex.app.frame', { streamId, frame })).byteLength
      if (bytes > limit) {
        if (opening.stagedImageBytes + bytes > MAX_IMAGE_FRAME_LENGTH || !imageFrameParts('codex.app.frame', { streamId, frame }, limit)) {
          opening.truncated = true
          this.logger?.warn('Skipped oversized live Codex frame while stream is opening', { streamId, method: frame.method })
          continue
        }
        opening.stagedImageBytes += bytes
      }
      opening.queue.push(frame)
      while (opening.queue.length > MAX_BUFFERED_CODEX_FRAMES) {
        opening.queue.shift()
        opening.truncated = true
      }
    }
    const streamIds = [...this.streams.entries()]
      .filter(([, targetThreadId]) => targetThreadId === threadId)
      .map(([streamId]) => streamId)
    for (const streamId of streamIds) {
      const data: CodexAppFrameData = { streamId, frame }
      if (!await this.publishFrame(data)) {
        this.streams.delete(streamId)
        void this.domain.releaseThread(threadId).catch(() => undefined)
        await this.publish('codex.app.stream.closed', { streamId, reason: 'failed' }).catch(() => undefined)
        this.logger?.warn('Codex stream closed after oversized frame', { streamId })
      }
    }
  }

  private clearStreamState(): string[] {
    const streamIds = [...new Set([...this.streams.keys(), ...this.openingStreams.keys()])]
    for (const pending of this.pendingOpens.values()) pending.cancelled = true
    this.pendingOpens.clear()
    this.streams.clear()
    this.openingStreams.clear()
    this.transfers.clear()
    return streamIds
  }

  async failStreams(reason: CodexAppStreamClosedData['reason'] = 'failed'): Promise<void> {
    if (this.closed) return
    const streamIds = this.clearStreamState()
    await Promise.all(streamIds.map(streamId => this.publish('codex.app.stream.closed', {
      streamId,
      reason,
    }).catch(() => undefined)))
  }

  async closeAll(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const streamIds = this.clearStreamState()
    const detach = this.domain.detachPeer(this.context.connectionId)
    await Promise.all([detach, ...streamIds.map(streamId => this.publish('codex.app.stream.closed', {
      streamId,
      reason: 'peer-disconnected',
    }).catch(() => undefined))])
  }

  private requireOpen(): void {
    if (this.closed) throw new RpcError('CODEX_CONNECTION_CLOSED', 'The Codex connection is closed.')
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
