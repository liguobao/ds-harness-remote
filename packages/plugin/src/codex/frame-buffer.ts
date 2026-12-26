import { createEvent, encodeMessage, MAX_SECURE_MESSAGE_BYTES } from '@ds-harness-remote/protocol'
import { mayExceedJsonUtf8Limit } from '../frame-size-guard.js'
import type { SafeLogger } from '../logging.js'
import {
  extractFrameItemId,
  extractFrameTurnId,
  isRecord,
  isResponseTooLargeError,
  maskId,
} from './sanitizers.js'

export const MAX_BUFFERED_CODEX_FRAMES = 200
const MAX_BUFFERED_CODEX_THREADS = 64
const CODEX_FRAME_BUFFER_TTL_MS = 5 * 60_000
const CODEX_GLOBAL_PRUNE_INTERVAL_MS = 30_000
const MAX_STREAM_ID_PROBE = 'x'.repeat(128)
const CODEX_ENVELOPE_UPPER_BOUND_BYTES = 512

// The domain sends current thread settings separately on every open.
const THREAD_METADATA_METHODS: ReadonlySet<string> = new Set([
  'thread/name/updated',
  'dsh/goalStatus',
  'thread/status/changed',
  'thread/archived',
  'thread/unarchived',
  'model/rerouted',
])

const BUFFERABLE_CODEX_METHODS: ReadonlySet<string> = new Set([
  ...THREAD_METADATA_METHODS,
  'turn/started',
  'turn/plan/updated',
  'turn/completed',
  'item/started',
  'item/completed',
  'item/agentMessage/delta',
  'item/reasoning/summaryPartAdded',
  'item/reasoning/summaryTextDelta',
  'item/reasoning/textDelta',
  'item/plan/delta',
  'item/commandExecution/outputDelta',
  'item/fileChange/outputDelta',
  'item/mcpToolCall/progress',
  'item/fileChange/patchUpdated',
])

export interface BufferedCodexFrame {
  seq: number
  method: string
  params: unknown
  at: number
}

export interface BufferedCodexThread {
  frames: BufferedCodexFrame[]
  truncated: boolean
  truncatedAtSeq: number
  unordered?: boolean
}

export class CodexFrameBuffer {
  private readonly recentFrames = new Map<string, BufferedCodexThread>()
  private nextBufferSeq = 1
  private lastGlobalPruneAt = 0

  constructor(
    private readonly logger: SafeLogger,
    private readonly maxFrames = MAX_BUFFERED_CODEX_FRAMES,
    private readonly maxThreads = MAX_BUFFERED_CODEX_THREADS,
    private readonly ttlMs = CODEX_FRAME_BUFFER_TTL_MS,
  ) {}

  get entries(): Map<string, BufferedCodexThread> {
    return this.recentFrames
  }

  currentSeq(): number {
    return this.nextBufferSeq
  }

  deleteThread(threadId: string): void {
    this.recentFrames.delete(threadId)
  }

  clear(): void {
    this.recentFrames.clear()
    this.lastGlobalPruneAt = 0
  }

  bufferFrame(threadId: string, frame: { method: string; params: unknown }, receivedAt = Date.now()): void {
    if (!BUFFERABLE_CODEX_METHODS.has(frame.method)) return
    if (isOversizedCodexFrame(frame)) {
      this.logger.warn('Skipped buffering oversized Codex frame', {
        threadId: maskId(threadId),
        method: frame.method,
      })
      return
    }
    this.pruneFrameBuffer(threadId, receivedAt)
    const pruneInterval = Math.min(this.ttlMs, CODEX_GLOBAL_PRUNE_INTERVAL_MS)
    if (receivedAt - this.lastGlobalPruneAt >= pruneInterval || receivedAt < this.lastGlobalPruneAt) {
      this.pruneFrameBuffer(undefined, receivedAt)
    }
    const entry = this.recentFrames.get(threadId) ?? { frames: [], truncated: false, truncatedAtSeq: 0 }
    this.recentFrames.delete(threadId)
    const previous = entry.frames.at(-1)
    if (previous !== undefined && receivedAt < previous.at) entry.unordered = true
    entry.frames.push({ seq: this.nextBufferSeq++, method: frame.method, params: frame.params, at: receivedAt })
    if (entry.frames.length > this.maxFrames) {
      entry.frames = entry.frames.slice(entry.frames.length - this.maxFrames)
      entry.truncated = true
      entry.truncatedAtSeq = this.nextBufferSeq
    }
    this.recentFrames.set(threadId, entry)
    this.evictExcessBufferedThreads(receivedAt)
  }

  async replayBufferedFrames(
    threadId: string,
    publishReplayFrame: (frame: { method: string; params: unknown }) => Promise<void>,
  ): Promise<{ count: number; truncated: boolean }> {
    this.pruneFrameBuffer(threadId)
    const buffered = this.recentFrames.get(threadId)
    if (buffered === undefined || buffered.frames.length === 0) return { count: 0, truncated: false }
    this.recentFrames.delete(threadId)
    const truncated = buffered.truncated
    let count = 0
    for (let index = 0; index < buffered.frames.length; index += 1) {
      const frame = buffered.frames[index]!
      try {
        await publishReplayFrame({ method: frame.method, params: frame.params })
        count += 1
      } catch (error) {
        if (isResponseTooLargeError(error)) {
          this.logger.warn('Skipped oversized buffered Codex frame during replay', {
            threadId: maskId(threadId),
            method: frame.method,
          })
          continue
        }
        this.restoreBufferedFrames(threadId, buffered.frames.slice(index), truncated, buffered.truncatedAtSeq)
        throw error
      }
    }
    if (count > 0 || truncated) {
      this.logger.debug('Replaying buffered Codex frames', {
        threadId: maskId(threadId),
        count,
        ...(truncated ? { truncated: true } : {}),
      })
    }
    return { count, truncated }
  }

  rebufferOpeningFrames(
    threadId: string,
    frames: ReadonlyArray<{ method: string; params: unknown }>,
    truncated: boolean,
  ): void {
    if (frames.length === 0) return
    for (const frame of frames) this.bufferFrame(threadId, frame)
    if (truncated) {
      const entry = this.recentFrames.get(threadId)
      if (entry !== undefined) {
        entry.truncated = true
        entry.truncatedAtSeq = this.nextBufferSeq
      }
    }
  }

  pruneAgainstHistory(
    threadId: string,
    thread: Record<string, unknown>,
    watermark: number,
  ): void {
    this.pruneFrameBuffer(threadId)
    const entry = this.recentFrames.get(threadId)
    if (entry === undefined) return
    const turns = Array.isArray(thread.turns) ? thread.turns.filter(isRecord) : []
    if (turns.length === 0) return
    let activeTurn: Record<string, unknown> | undefined
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      const turn = turns[index]!
      if (turn.status === 'inProgress' || turn.status === 'running') {
        activeTurn = turn
        break
      }
    }
    if (activeTurn === undefined) {
      const next = entry.frames.filter(frame => frame.seq >= watermark)
      if (next.length === 0) this.recentFrames.delete(threadId)
      else {
        entry.frames = next
        if (entry.truncated && entry.truncatedAtSeq < watermark) {
          entry.truncated = false
          entry.truncatedAtSeq = 0
        }
      }
      return
    }
    const activeTurnId = typeof activeTurn.id === 'string' && activeTurn.id.length > 0 ? activeTurn.id : undefined
    const completedTurnIds = new Set<string>()
    const persistedItemIds = new Set<string>()
    for (const turn of turns) {
      if (turn !== activeTurn && typeof turn.id === 'string' && turn.id.length > 0) {
        completedTurnIds.add(turn.id)
      }
      if (Array.isArray(turn.items)) {
        for (const item of turn.items) {
          if (isRecord(item) && typeof item.id === 'string' && item.id.length > 0) {
            persistedItemIds.add(item.id)
          }
        }
      }
    }
    const next = entry.frames.filter(frame => {
      if (frame.seq >= watermark) return true
      if (THREAD_METADATA_METHODS.has(frame.method)) return false
      const frameTurnId = extractFrameTurnId(frame.params)
      if (frameTurnId !== undefined && completedTurnIds.has(frameTurnId)) return false
      if (frame.method === 'turn/started'
        && (activeTurnId === undefined || frameTurnId === undefined || frameTurnId === activeTurnId)) {
        return false
      }
      const frameItemId = extractFrameItemId(frame.params)
      if (frameItemId !== undefined && persistedItemIds.has(frameItemId)) return false
      return true
    })
    if (next.length === 0) this.recentFrames.delete(threadId)
    else entry.frames = next
  }

  private restoreBufferedFrames(
    threadId: string,
    frames: BufferedCodexFrame[],
    truncated: boolean,
    truncatedAtSeq: number,
  ): void {
    if (frames.length === 0) return
    this.pruneFrameBuffer()
    const existing = this.recentFrames.get(threadId)
    const combined = [...frames, ...(existing?.frames ?? [])]
    let nextTruncated = truncated || existing?.truncated === true
    let nextTruncatedAtSeq = Math.max(truncatedAtSeq, existing?.truncatedAtSeq ?? 0)
    while (combined.length > this.maxFrames) {
      combined.shift()
      nextTruncated = true
      nextTruncatedAtSeq = this.nextBufferSeq
    }
    this.recentFrames.delete(threadId)
    const unordered = existing?.unordered === true || hasUnorderedTimestamps(combined)
    this.recentFrames.set(threadId, {
      frames: combined,
      truncated: nextTruncated,
      truncatedAtSeq: nextTruncatedAtSeq,
      ...(unordered ? { unordered: true } : {}),
    })
    this.evictExcessBufferedThreads()
  }

  private pruneFrameBuffer(threadId?: string, now = Date.now()): void {
    const validAfter = now - this.ttlMs
    const pruneEntry = (id: string, entry: BufferedCodexThread): void => {
      const frames = entry.frames
      if (frames.length === 0) {
        this.deleteThread(id)
        return
      }
      if (!entry.unordered) {
        if (frames[0]!.at >= validAfter) return
        if (frames[frames.length - 1]!.at < validAfter) {
          this.deleteThread(id)
          return
        }
        let firstValid = 1
        while (firstValid < frames.length && frames[firstValid]!.at < validAfter) firstValid += 1
        entry.frames = frames.slice(firstValid)
        entry.truncated = true
        entry.truncatedAtSeq = this.nextBufferSeq
        return
      }
      const next = frames.filter(frame => frame.at >= validAfter)
      if (next.length === 0) {
        this.deleteThread(id)
        return
      }
      if (next.length < frames.length) {
        entry.truncated = true
        entry.truncatedAtSeq = this.nextBufferSeq
      }
      entry.frames = next
    }
    if (threadId !== undefined) {
      const entry = this.recentFrames.get(threadId)
      if (entry !== undefined) pruneEntry(threadId, entry)
      return
    }
    this.lastGlobalPruneAt = now
    for (const [id, entry] of this.recentFrames) {
      pruneEntry(id, entry)
    }
  }

  private evictExcessBufferedThreads(now = Date.now()): void {
    if (this.recentFrames.size <= this.maxThreads) return
    this.pruneFrameBuffer(undefined, now)
    while (this.recentFrames.size > this.maxThreads) {
      const oldest = this.recentFrames.keys().next().value
      if (oldest === undefined) break
      this.deleteThread(oldest)
    }
  }
}

function hasUnorderedTimestamps(frames: ReadonlyArray<{ at: number }>): boolean {
  for (let i = 1; i < frames.length; i += 1) {
    if (frames[i]!.at < frames[i - 1]!.at) return true
  }
  return false
}

function isOversizedCodexFrame(frame: { method: string; params: unknown }): boolean {
  const envelopeBudget = CODEX_ENVELOPE_UPPER_BOUND_BYTES + frame.method.length * 6
  if (!mayExceedJsonUtf8Limit(frame.params, MAX_SECURE_MESSAGE_BYTES - envelopeBudget)) return false
  return encodeMessage(createEvent('codex.app.frame', { streamId: MAX_STREAM_ID_PROBE, frame })).byteLength > MAX_SECURE_MESSAGE_BYTES
}
