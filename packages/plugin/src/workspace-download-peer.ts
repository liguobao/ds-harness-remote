import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  LAN_DOWNLOAD_MIN_BYTES, WORKSPACE_DOWNLOAD_LARGE_CHUNK_BYTES, HARNESS_API_TRANSFER_CHUNK_BYTES, MAX_ACTIVE_TRANSFERS_PER_DIRECTION, TRANSFER_IDLE_MS,
  workspaceDownloadOpenSchema, workspaceOfficeMetadataSchema,
} from '@ds-harness-remote/protocol'
import { RpcError, workspaceFileFailure } from './safe-error.js'
import type { TypertRpcResult } from './typert-gateway-contract.js'

export { workspaceDownloadFileSchema } from '@ds-harness-remote/protocol'

const officeResult = workspaceOfficeMetadataSchema.extend({
  offset: z.literal(0),
  eof: z.literal(true),
  bytes: z.number().int().positive().optional(),
  data: z.instanceof(Uint8Array),
  missingFonts: z.array(z.string().min(1).max(256)).transform(fonts => fonts.slice(0, 32)),
})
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
  pdf?: Uint8Array
  timer?: NodeJS.Timeout
  index: number
  chunkBytes: number
  touchedAt: number
  window: number
  pending: number
  tail: Promise<void>
}

export class WorkspaceDownloadPeer {
  private readonly active = new Map<string, Download>()
  private opening = 0
  private closed = false

  constructor(
    private readonly read: ReadFile,
    private readonly limit: () => number,
    private readonly render?: (office: 'officeKit' | 'officeToPdf', args: Download['args']) => Promise<TypertRpcResult>,
  ) {}

  async open(input: unknown) {
    if (this.closed) throw new RpcError('TRANSPORT_CLOSED', 'The download connection is closed.')
    const { sessionId, path, chunkBytes, window, office } = workspaceDownloadOpenSchema.parse(input)
    this.prune()
    if (this.opening + this.active.size >= MAX_ACTIVE_TRANSFERS_PER_DIRECTION) {
      throw new RpcError('RATE_LIMITED', 'Too many workspace downloads are active.')
    }
    const args = { workspaceFileScopeId: sessionId, path }
    this.opening += 1
    try {
      const file = fileIdentity.parse(unwrap(await this.read('stat', args)))
      let pdf: Uint8Array | undefined
      let metadata: z.infer<typeof workspaceOfficeMetadataSchema> | undefined
      if (office) {
        if (!this.render) throw new RpcError('FEATURE_NOT_SUPPORTED', 'Office conversion is unavailable.')
        if (this.closed) throw new RpcError('TRANSPORT_CLOSED', 'The download connection is closed.')
        const result = officeResult.parse(unwrap(await this.render(office, args)))
        if (file.absolutePath !== result.absolutePath || file.version !== result.version) throw changedFile()
        pdf = result.data
        if (!pdf.byteLength || (result.bytes !== undefined && result.bytes !== pdf.byteLength)) {
          throw new RpcError('INVALID_MESSAGE', 'Invalid converted document length.')
        }
        metadata = workspaceOfficeMetadataSchema.parse(result)
      }
      const totalBytes = pdf?.byteLength ?? file.bytes
      this.checkSize(totalBytes)
      if (this.closed) throw new RpcError('TRANSPORT_CLOSED', 'The download connection is closed.')
      const transferId = randomUUID()
      if (totalBytes > 0) {
        const download: Download = {
          args, file, pdf, index: 0, chunkBytes: chunkBytes ?? HARNESS_API_TRANSFER_CHUNK_BYTES, touchedAt: Date.now(),
          window: window ?? 1, pending: 0, tail: Promise.resolve(),
        }
        this.active.set(transferId, download)
        // A converted PDF owns a buffer even when the client abandons the open request.
        if (pdf) download.timer = setTimeout(() => this.release(transferId), TRANSFER_IDLE_MS).unref()
      }
      return { transferId, totalBytes, ...(window && { window }), ...(chunkBytes === undefined ? {} : { chunkBytes }), ...(metadata && { office: metadata }) }
    } finally {
      this.opening -= 1
    }
  }

  private async readWindow(download: Download, offset: number, length: number) {
    const chunk = fileChunk.parse(unwrap(await this.read('readBytes', { ...download.args, range: { offset, length } })))
    if (!sameFile(download.file, chunk) || chunk.offset !== offset || chunk.data.byteLength !== length
      || chunk.eof !== (offset + length === download.file.bytes)) throw changedFile()
    return chunk.data
  }

  canOpenLan(sessionId: string, transferId: string): boolean {
    this.prune()
    const download = this.active.get(transferId)
    return !!download && !download.pdf && download.args.workspaceFileScopeId === sessionId
      && download.file.bytes >= LAN_DOWNLOAD_MIN_BYTES && !download.index && !download.pending
  }

  async chunk(input: unknown) {
    const { transferId, index } = chunkRequest.parse(input)
    this.prune()
    const download = this.active.get(transferId)
    if (!download) throw new RpcError('TRANSFER_NOT_FOUND', 'The workspace download is no longer active.')
    if (download.pending >= download.window) throw new RpcError('RATE_LIMITED', 'Workspace download window is full.')
    if (index !== download.index + download.pending) {
      this.release(transferId)
      throw new RpcError('INVALID_MESSAGE', 'Unexpected workspace download chunk index.')
    }
    // Reserve in arrival order. Only one gateway read per transfer may run at a time.
    download.pending += 1
    const previous = download.tail
    let finish!: () => void
    download.tail = new Promise<void>(resolve => { finish = resolve })
    try {
      await previous
      if (this.active.get(transferId) !== download) throw new RpcError('TRANSFER_NOT_FOUND', 'The workspace download was closed.')
      const total = download.pdf?.byteLength ?? download.file.bytes
      this.checkSize(total)
      const offset = index * download.chunkBytes
      const length = Math.min(download.chunkBytes, total - offset)
      const last = offset + length === total
      let data: Uint8Array
      if (download.pdf) {
        data = download.pdf.subarray(offset, offset + length)
      } else {
        // A negotiated wire block may exceed the underlying gateway's read window.
        const block = length > WORKSPACE_DOWNLOAD_LARGE_CHUNK_BYTES ? new Uint8Array(length) : undefined
        data = await this.readWindow(download, offset, Math.min(length, WORKSPACE_DOWNLOAD_LARGE_CHUNK_BYTES))
        if (block) {
          block.set(data)
          for (let pos = data.length; pos < length; pos += WORKSPACE_DOWNLOAD_LARGE_CHUNK_BYTES) {
            if (this.active.get(transferId) !== download) throw new RpcError('TRANSFER_NOT_FOUND', 'The workspace download was closed.')
            this.checkSize(total)
            block.set(await this.readWindow(download, offset + pos, Math.min(length - pos, WORKSPACE_DOWNLOAD_LARGE_CHUNK_BYTES)), pos)
          }
          data = block
        }
      }
      if ((download.pdf || last) && !sameFile(download.file, fileIdentity.parse(unwrap(await this.read('stat', download.args))))) {
        throw changedFile()
      }
      this.checkSize(total)
      if (this.active.get(transferId) !== download) throw new RpcError('TRANSFER_NOT_FOUND', 'The workspace download was closed.')
      download.index += 1
      download.touchedAt = Date.now()
      if (last) this.release(transferId)
      else download.timer?.refresh()
      return { kind: 'workspace.binary.chunk', transferId, index, data }
    } catch (error) {
      this.release(transferId)
      throw error
    } finally {
      download.pending -= 1
      finish()
    }
  }

  close(input: unknown) {
    return { closed: this.release(closeRequest.parse(input).transferId) }
  }

  closeAll(): void {
    this.closed = true
    for (const id of this.active.keys()) this.release(id)
  }

  private release(id: string): boolean {
    clearTimeout(this.active.get(id)?.timer)
    return this.active.delete(id)
  }

  private checkSize(bytes: number): void {
    if (bytes > this.limit()) {
      throw workspaceFileFailure('WORKSPACE_TOO_LARGE', 'The file exceeds the current connection download limit.', 'too-large')
    }
  }

  private prune(): void {
    const now = Date.now()
    for (const [id, download] of this.active) {
      if (!download.pending && now - download.touchedAt >= TRANSFER_IDLE_MS) this.release(id)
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
