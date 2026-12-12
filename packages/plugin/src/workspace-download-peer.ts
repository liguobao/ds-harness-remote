import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { HARNESS_API_TRANSFER_CHUNK_BYTES, MAX_ACTIVE_TRANSFERS_PER_DIRECTION, TRANSFER_IDLE_MS, WORKSPACE_DOWNLOAD_LARGE_CHUNK_BYTES } from '@ds-harness-remote/protocol'
import { RpcError, workspaceFileFailure } from './safe-error.js'
import type { TypertRpcResult } from './typert-gateway-contract.js'

export const workspaceDownloadFileSchema = z.object({
  sessionId: z.string().min(1).max(512),
  path: z.string().min(1).max(4096).refine(path => !path.includes('\0')),
}).strict()

const openRequest = workspaceDownloadFileSchema.extend({ chunkBytes: z.literal(WORKSPACE_DOWNLOAD_LARGE_CHUNK_BYTES).optional() })
const transferId = z.string().uuid()
const chunkRequest = z.object({ transferId, index: z.number().int().nonnegative() }).strict()
const closeRequest = z.object({ transferId }).strict()
const fileIdentity = z.object({
  absolutePath: z.string().min(1),
  version: z.string().min(1),
  bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
})
const fileChunk = fileIdentity.extend({
  offset: z.number().int().nonnegative(),
  data: z.instanceof(Uint8Array),
  eof: z.boolean(),
})

type ReadFile = (endpoint: 'stat' | 'readBytes', args: Record<string, unknown>) => Promise<TypertRpcResult>
type FileIdentity = z.infer<typeof fileIdentity>
type Download = {
  args: { workspaceFileScopeId: string; path: string }
  file: FileIdentity
  index: number
  chunkBytes: number
  touchedAt: number
  reading: boolean
}

export class WorkspaceDownloadPeer {
  private readonly active = new Map<string, Download>()
  private opening = 0
  private closed = false

  constructor(private readonly read: ReadFile, private readonly limit: () => number) {}

  async open(input: unknown) {
    if (this.closed) throw new RpcError('TRANSPORT_CLOSED', 'The download connection is closed.')
    const { sessionId, path, chunkBytes } = openRequest.parse(input)
    this.prune()
    if (this.opening + this.active.size >= MAX_ACTIVE_TRANSFERS_PER_DIRECTION) {
      throw new RpcError('RATE_LIMITED', 'Too many workspace downloads are active.')
    }
    const args = { workspaceFileScopeId: sessionId, path }
    this.opening += 1
    try {
      const file = fileIdentity.parse(unwrap(await this.read('stat', args)))
      this.checkSize(file.bytes)
      if (this.closed) throw new RpcError('TRANSPORT_CLOSED', 'The download connection is closed.')
      const transferId = randomUUID()
      if (file.bytes > 0) this.active.set(transferId, { args, file, index: 0, chunkBytes: chunkBytes ?? HARNESS_API_TRANSFER_CHUNK_BYTES, touchedAt: Date.now(), reading: false })
      return { transferId, totalBytes: file.bytes, ...(chunkBytes === undefined ? {} : { chunkBytes }) }
    } finally {
      this.opening -= 1
    }
  }

  async chunk(input: unknown) {
    const { transferId, index } = chunkRequest.parse(input)
    this.prune()
    const download = this.active.get(transferId)
    if (!download) throw new RpcError('TRANSFER_NOT_FOUND', 'The workspace download is no longer active.')
    if (download.reading) throw new RpcError('RATE_LIMITED', 'A workspace download chunk is already pending.')
    download.reading = true
    try {
      this.checkSize(download.file.bytes)
      if (index !== download.index) throw new RpcError('INVALID_MESSAGE', 'Unexpected workspace download chunk index.')
      const offset = index * download.chunkBytes
      const length = Math.min(download.chunkBytes, download.file.bytes - offset)
      const chunk = fileChunk.parse(unwrap(await this.read('readBytes', { ...download.args, range: { offset, length } })))
      const last = offset + length === download.file.bytes
      if (!sameFile(download.file, chunk) || chunk.offset !== offset || chunk.data.byteLength !== length || chunk.eof !== last) {
        throw changedFile()
      }
      if (last && !sameFile(download.file, fileIdentity.parse(unwrap(await this.read('stat', download.args))))) {
        throw changedFile()
      }
      this.checkSize(download.file.bytes)
      if (this.active.get(transferId) !== download) throw new RpcError('TRANSFER_NOT_FOUND', 'The workspace download was closed.')
      download.index += 1
      download.touchedAt = Date.now()
      if (last) this.active.delete(transferId)
      return { kind: 'workspace.binary.chunk', transferId, index, data: chunk.data }
    } catch (error) {
      this.active.delete(transferId)
      throw error
    } finally {
      download.reading = false
    }
  }

  close(input: unknown) {
    return { closed: this.active.delete(closeRequest.parse(input).transferId) }
  }

  closeAll(): void {
    this.closed = true
    this.active.clear()
  }

  private checkSize(bytes: number): void {
    if (bytes > this.limit()) {
      throw workspaceFileFailure('WORKSPACE_TOO_LARGE', 'The file exceeds the current connection download limit.', 'too-large')
    }
  }

  private prune(): void {
    const now = Date.now()
    for (const [id, download] of this.active) {
      if (!download.reading && now - download.touchedAt >= TRANSFER_IDLE_MS) this.active.delete(id)
    }
  }
}

function unwrap(result: TypertRpcResult): unknown {
  if (result.ok) return result.value
  throw new RpcError(result.error.code, result.error.message, result.error.details)
}

function sameFile(a: FileIdentity, b: FileIdentity): boolean {
  return a.absolutePath === b.absolutePath && a.version === b.version && a.bytes === b.bytes
}

function changedFile(): RpcError {
  return new RpcError('WORKSPACE_CHANGED', 'The workspace file changed during download.')
}
