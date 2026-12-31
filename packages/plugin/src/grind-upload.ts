import {
  MAX_SECURE_MESSAGE_BYTES,
  type GrindRouteCallResult,
} from '@ds-harness-remote/protocol'
import { z } from 'zod'
import type { GrindHttpDispatcher } from './grind-http.js'
import type { SafeLogger } from './logging.js'
import { RpcError } from './safe-error.js'

/** Maximum decoded bytes allowed in a single `/diagnostic-tutor/book/chunk` call (768 KiB). */
export const MAX_GRIND_UPLOAD_CHUNK_BYTES = 768 * 1024
/** Maximum total decoded bytes allowed for a single uploaded material (32 MiB). */
export const MAX_GRIND_UPLOAD_TOTAL_BYTES = 32 * 1024 * 1024
/** Maximum idle time between chunks before the in-memory upload buffer is discarded (60s). */
export const GRIND_UPLOAD_IDLE_TIMEOUT_MS = 60_000
/** Maximum base64 string length accepted for a 768 KiB chunk (plus padding margin). */
const MAX_CHUNK_BASE64_LENGTH = Math.ceil((MAX_GRIND_UPLOAD_CHUNK_BYTES * 4) / 3) + 4
const MAX_UPLOAD_CHUNKS = 1024

const UPLOAD_ID_RE = /^[A-Za-z0-9._-]{1,128}$/u
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/

export const GRIND_UPLOAD_TARGETS = ['book/add', 'book/photos'] as const
export type GrindUploadTarget = typeof GRIND_UPLOAD_TARGETS[number]

export function isValidGrindMaterialFileName(name: string): boolean {
  if (name.length === 0 || name.length > 256) return false
  if (/[\u0000-\u001f\u007f/\\]/.test(name)) return false
  if (name === '.' || name === '..' || name.includes('..')) return false
  return true
}

const grindBookChunkSchema = z.object({
  uploadId: z.string().regex(UPLOAD_ID_RE),
  target: z.enum(GRIND_UPLOAD_TARGETS).optional(),
  name: z.string().trim().min(1).max(256).refine(isValidGrindMaterialFileName, {
    message: 'Invalid upload file name.',
  }),
  mime: z.string().trim().min(1).max(128).optional(),
  totalBytes: z.number().int().min(1).max(MAX_GRIND_UPLOAD_TOTAL_BYTES),
  totalChunks: z.number().int().min(1).max(MAX_UPLOAD_CHUNKS),
  index: z.number().int().min(0).max(MAX_UPLOAD_CHUNKS - 1),
  data: z.string().min(1).max(MAX_CHUNK_BASE64_LENGTH),
  sessionId: z.string().trim().min(1).max(256).optional(),
}).strict().refine(
  chunk => chunk.index < chunk.totalChunks,
  { message: 'Chunk index must be less than totalChunks.' },
)

interface ActiveGrindUpload {
  readonly uploadId: string
  readonly target: GrindUploadTarget
  readonly name: string
  readonly mime?: string
  readonly sessionId?: string
  readonly totalBytes: number
  readonly totalChunks: number
  readonly chunks: Array<Buffer | undefined>
  receivedCount: number
  receivedBytes: number
  forwarding: boolean
  idleTimer?: ReturnType<typeof setTimeout>
  readonly forwardController: AbortController
  readonly cleanupListeners: Array<() => void>
}

export interface GrindUploadOptions {
  readonly owner: string
  readonly dispatch: GrindHttpDispatcher
  readonly isGrindEnabled: () => boolean
  readonly verifyPrefixOwnership: (normalizedPath: string) => boolean
  readonly idleTimeoutMs?: number
  readonly logger?: SafeLogger
}

function decodeStrictBase64Chunk(encoded: string): Buffer {
  if (encoded.length % 4 !== 0 || !STRICT_BASE64_RE.test(encoded)) {
    throw new RpcError('INVALID_MESSAGE', 'The Grind upload chunk data is not valid base64.')
  }
  const decoded = Buffer.from(encoded, 'base64')
  if (decoded.byteLength === 0 || decoded.byteLength > MAX_GRIND_UPLOAD_CHUNK_BYTES) {
    throw new RpcError('INVALID_MESSAGE', 'The Grind upload chunk exceeds the 768 KiB decoded limit.')
  }
  return decoded
}

function serializedBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength
}

/**
 * Pure in-memory bounded chunked uploader for Grind materials (`POST /diagnostic-tutor/book/chunk`).
 * Performs zero disk writes, enforces 768 KiB/chunk and 32 MiB/file caps, limits concurrency
 * to one active upload per authenticated owner/connection, and clears buffers + timers on
 * idle timeout, request abort, or connection close.
 */
export class GrindUpload {
  private active?: ActiveGrindUpload
  private readonly connectionController = new AbortController()
  private readonly idleTimeoutMs: number

  constructor(private readonly options: GrindUploadOptions) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? GRIND_UPLOAD_IDLE_TIMEOUT_MS
  }

  hasActiveUpload(): boolean {
    return this.active !== undefined
  }

  private assertAuthorized(targetPath: string, signal: AbortSignal): void {
    signal.throwIfAborted()
    if (!this.options.isGrindEnabled()) {
      throw new RpcError('PERMISSION_DENIED', 'Remote access to Grind is disabled on this Host.')
    }
    if (!this.options.verifyPrefixOwnership(targetPath)) {
      throw new RpcError('PERMISSION_DENIED', 'The Grind route is not owned by dsh-grind on this Host.')
    }
  }

  private clearActiveUpload(reason?: string, abortForward = true): void {
    const current = this.active
    if (current === undefined) return
    this.active = undefined
    if (current.idleTimer !== undefined) {
      clearTimeout(current.idleTimer)
      current.idleTimer = undefined
    }
    for (const cleanup of current.cleanupListeners.splice(0)) {
      cleanup()
    }
    current.chunks.fill(undefined)
    current.chunks.length = 0
    if (abortForward && !current.forwardController.signal.aborted) {
      current.forwardController.abort(reason ? new Error(reason) : undefined)
    }
  }

  private scheduleIdleTimer(upload: ActiveGrindUpload): void {
    if (upload.idleTimer !== undefined) {
      clearTimeout(upload.idleTimer)
    }
    const timer = setTimeout(() => {
      if (this.active === upload) {
        this.options.logger?.debug('grind upload idle timeout cleared')
        this.clearActiveUpload('Grind upload idle timeout.')
      }
    }, this.idleTimeoutMs)
    timer.unref?.()
    upload.idleTimer = timer
  }

  closeAll(): void {
    if (!this.connectionController.signal.aborted) {
      this.connectionController.abort(new Error('Grind upload connection closed.'))
    }
    this.clearActiveUpload('Grind upload connection closed.')
  }

  async handleChunk(
    callerOwner: string,
    rawBody: unknown,
    callerSignal?: AbortSignal,
  ): Promise<GrindRouteCallResult> {
    if (callerOwner !== this.options.owner) {
      throw new RpcError('PERMISSION_DENIED', 'Grind upload owner does not match the active connection.')
    }

    const signal = callerSignal === undefined
      ? this.connectionController.signal
      : AbortSignal.any([this.connectionController.signal, callerSignal])

    if (signal.aborted) {
      this.clearActiveUpload('Grind upload aborted.')
      throw new RpcError('RPC_TIMEOUT', 'The Grind upload was aborted.')
    }

    let parsed: z.infer<typeof grindBookChunkSchema>
    try {
      parsed = grindBookChunkSchema.parse(rawBody)
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new RpcError('INVALID_MESSAGE', 'The Grind upload chunk payload is invalid.')
      }
      throw error
    }

    const target: GrindUploadTarget = parsed.target ?? 'book/add'
    const targetPath = `/diagnostic-tutor/${target}`
    this.assertAuthorized(targetPath, signal)

    const decoded = decodeStrictBase64Chunk(parsed.data)

    const onAbort = () => {
      this.clearActiveUpload('Grind upload signal aborted.')
    }
    signal.addEventListener('abort', onAbort, { once: true })

    try {
      let current = this.active
      if (current === undefined) {
        current = {
          uploadId: parsed.uploadId,
          target,
          name: parsed.name,
          mime: parsed.mime,
          sessionId: parsed.sessionId,
          totalBytes: parsed.totalBytes,
          totalChunks: parsed.totalChunks,
          chunks: new Array<Buffer | undefined>(parsed.totalChunks),
          receivedCount: 0,
          receivedBytes: 0,
          forwarding: false,
          forwardController: new AbortController(),
          cleanupListeners: [],
        }
        this.active = current
      } else {
        if (current.uploadId !== parsed.uploadId) {
          throw new RpcError('RATE_LIMITED', 'Another Grind material upload is already in progress.')
        }
        if (current.forwarding) {
          throw new RpcError('RATE_LIMITED', 'The active Grind upload is already finalizing.')
        }
        if (
          current.target !== target
          || current.name !== parsed.name
          || current.mime !== parsed.mime
          || current.sessionId !== parsed.sessionId
          || current.totalBytes !== parsed.totalBytes
          || current.totalChunks !== parsed.totalChunks
        ) {
          throw new RpcError('INVALID_MESSAGE', 'Grind upload chunk metadata does not match the active upload.')
        }
      }

      if (callerSignal !== undefined) {
        const activeUpload = current
        const onCallerAbort = () => {
          if (this.active === activeUpload) {
            this.clearActiveUpload('Grind upload caller signal aborted.')
          }
        }
        callerSignal.addEventListener('abort', onCallerAbort, { once: true })
        current.cleanupListeners.push(() => callerSignal.removeEventListener('abort', onCallerAbort))
      }

      if (current.chunks[parsed.index] !== undefined) {
        throw new RpcError('INVALID_MESSAGE', 'Duplicate Grind upload chunk index.')
      }
      if (current.receivedBytes + decoded.byteLength > current.totalBytes) {
        this.clearActiveUpload('Grind upload exceeded declared totalBytes.')
        throw new RpcError('INVALID_MESSAGE', 'Grind upload bytes exceed the declared total size.')
      }

      current.chunks[parsed.index] = decoded
      current.receivedCount += 1
      current.receivedBytes += decoded.byteLength

      if (current.receivedCount < current.totalChunks) {
        this.scheduleIdleTimer(current)
        return {
          status: 202,
          json: {
            ok: true,
            uploadId: current.uploadId,
            receivedChunks: current.receivedCount,
            totalChunks: current.totalChunks,
            receivedBytes: current.receivedBytes,
            totalBytes: current.totalBytes,
          },
        }
      }

      if (current.receivedBytes !== current.totalBytes) {
        this.clearActiveUpload('Grind upload totalBytes mismatch.')
        throw new RpcError('INVALID_MESSAGE', 'Grind upload final byte count does not match totalBytes.')
      }

      current.forwarding = true
      if (current.idleTimer !== undefined) {
        clearTimeout(current.idleTimer)
        current.idleTimer = undefined
      }

      const assembled = Buffer.concat(current.chunks as Buffer[], current.receivedBytes)
      current.chunks.fill(undefined)
      current.chunks.length = 0

      const forwardSignal = AbortSignal.any([signal, current.forwardController.signal])
      this.assertAuthorized(targetPath, forwardSignal)

      const forwardBody: Record<string, unknown> = {
        name: current.name,
        size: assembled.byteLength,
        data: assembled.toString('base64'),
        ...(current.mime === undefined ? {} : { mime: current.mime }),
        ...(current.sessionId === undefined ? {} : { sessionId: current.sessionId }),
      }

      let rawResponse: { status: number; contentType?: string; bodyBytes: Uint8Array }
      try {
        rawResponse = await this.options.dispatch({
          method: 'POST',
          path: targetPath,
          body: forwardBody,
          maxResponseBytes: MAX_SECURE_MESSAGE_BYTES,
        }, forwardSignal)
      } catch (error) {
        if (error instanceof RpcError) throw error
        if (forwardSignal.aborted) {
          throw new RpcError('RPC_TIMEOUT', 'The Grind upload was aborted.')
        }
        throw new RpcError('INTERNAL_ERROR', 'The local Grind upload forward failed.')
      } finally {
        if (this.active === current) {
          this.clearActiveUpload(undefined, false)
        }
      }

      // Re-verify abort, local toggle, and route ownership after await boundary.
      this.assertAuthorized(targetPath, forwardSignal)

      const text = new TextDecoder().decode(rawResponse.bodyBytes)
      let parsedJson: unknown = null
      if (text !== '') {
        try {
          parsedJson = JSON.parse(text)
        } catch {
          parsedJson = text
        }
      }

      const output: GrindRouteCallResult = {
        status: rawResponse.status,
        json: parsedJson,
        ...(rawResponse.contentType === undefined ? {} : { contentType: rawResponse.contentType }),
      }
      if (serializedBytes(output) > MAX_SECURE_MESSAGE_BYTES) {
        throw new RpcError('RESPONSE_TOO_LARGE', 'The Grind upload response exceeds the bounded remote limit.')
      }
      return output
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }
}
