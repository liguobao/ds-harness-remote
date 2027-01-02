import {
  HARNESS_API_TRANSFER_CHUNK_BYTES, MEMBER_RELAY_UPLOAD_CAPABILITY, LAN_DOWNLOAD_CAPABILITY, LAN_DOWNLOAD_MIN_BYTES,
  WORKSPACE_DOWNLOAD_4M_CAPABILITY, WORKSPACE_DOWNLOAD_4M_BYTES,
  WORKSPACE_DOWNLOAD_2M_CAPABILITY, WORKSPACE_DOWNLOAD_2M_BYTES,
  CODEX_DOWNLOAD_CAPABILITY, WORKSPACE_DOWNLOAD_CAPABILITY, WORKSPACE_DOWNLOAD_LARGE_CHUNK_BYTES,
  WORKSPACE_DOWNLOAD_WINDOW, WORKSPACE_DOWNLOAD_WINDOW_CAPABILITY,
  WORKSPACE_DOWNLOAD_LARGE_CHUNK_CAPABILITY, WORKSPACE_OFFICE_DOWNLOAD_CAPABILITY,
  workspaceDownloadDescriptorSchema, workspaceUploadMaxBytes, parseWorkspaceUploadRelayMaxBytes,
} from '@ds-harness-remote/protocol'
import type { RemoteClientCore } from './index.js'
import { RemoteGatewayError } from './remote-gateway.js'

type Request = {
  sessionId: string
  path: string
  signal?: AbortSignal
  maxBytes: number
  expectedBytes?: number
}
type Office = 'officeKit' | 'officeToPdf'
type Write = (bytes: Uint8Array, offset: number, total: number) => void | Promise<void>

function invalid() {
  return new RemoteGatewayError('INVALID_MESSAGE', 'Invalid workspace download response.')
}

type DownloadChannel = Pick<RemoteClientCore, 'rpc' | 'close'>
type OpenLanDownload = (sessionId: string, transferId: string, signal: AbortSignal) => Promise<DownloadChannel | undefined>

/** Never replay an open or switch carriers after requesting a chunk. */
export class WorkspaceDownloads {
  private readonly openLan?: OpenLanDownload
  readonly binary: boolean
  readonly office: boolean
  private readonly windowed: boolean
  private readonly member: boolean
  private readonly maxUploadBytes?: number
  private readonly chunkBytes?: number
  private readonly direct2m: boolean
  private readonly direct4m: boolean
  readonly codexBinary: boolean

  constructor(
    private readonly client: Pick<RemoteClientCore, 'rpc' | 'getStats'> & { readonly largeMessagesNegotiated?: boolean },
    capabilities: readonly string[],
    openLan?: OpenLanDownload,
  ) {
    if (capabilities.includes(LAN_DOWNLOAD_CAPABILITY)) this.openLan = openLan
    this.direct4m = capabilities.includes(WORKSPACE_DOWNLOAD_4M_CAPABILITY)
    this.direct2m = capabilities.includes(WORKSPACE_DOWNLOAD_2M_CAPABILITY)
    this.windowed = capabilities.includes(WORKSPACE_DOWNLOAD_WINDOW_CAPABILITY)
    this.member = capabilities.includes(MEMBER_RELAY_UPLOAD_CAPABILITY)
    this.maxUploadBytes = parseWorkspaceUploadRelayMaxBytes(capabilities)
    this.binary = capabilities.includes(WORKSPACE_DOWNLOAD_CAPABILITY)
    this.codexBinary = this.binary && capabilities.includes(CODEX_DOWNLOAD_CAPABILITY)
    this.office = this.binary && capabilities.includes(WORKSPACE_OFFICE_DOWNLOAD_CAPABILITY)
    if (capabilities.includes(WORKSPACE_DOWNLOAD_LARGE_CHUNK_CAPABILITY)) this.chunkBytes = WORKSPACE_DOWNLOAD_LARGE_CHUNK_BYTES
  }

  maxBytes() {
    return workspaceUploadMaxBytes(this.client.getStats().mode, this.member, this.maxUploadBytes)
  }

  async render(request: Request, office: Office, timeoutMs: number) {
    let pdf: Uint8Array | undefined
    const metadata = await this.stream(request, (chunk, offset, total) => {
      pdf ??= new Uint8Array(total)
      pdf.set(chunk, offset)
    }, { office, timeoutMs })
    if (!metadata || !pdf) throw invalid()
    return { ...metadata, bytes: pdf.byteLength, data: pdf, offset: 0, eof: true }
  }

  async stream(request: Request, write: Write, render?: { office: Office; timeoutMs: number }) {
    if (!this.binary || (render && !this.office)) throw new RemoteGatewayError('FEATURE_NOT_SUPPORTED', 'Download unavailable.')
    const { sessionId, path, signal, maxBytes, expectedBytes } = request
    const check = (total: number) => {
      if (signal?.aborted) throw new RemoteGatewayError('RPC_ABORTED', 'Download cancelled.')
      const limit = this.maxBytes()
      if (total > limit) throw new RemoteGatewayError('WORKSPACE_TOO_LARGE', 'Download exceeds connection limit.', { maxBytes: limit })
      if (total > maxBytes) throw new RemoteGatewayError('RESPONSE_TOO_LARGE', 'Download exceeds local limit.', { maxBytes })
      if (expectedBytes !== undefined && total !== expectedBytes) throw new RemoteGatewayError('WORKSPACE_CHANGED', 'File size changed.')
    }
    check(expectedBytes ?? 0)
    const direct = () => {
      const mode = this.client.getStats().mode
      return mode === 'LAN' || mode === 'P2P'
    }
    const window = this.windowed && direct() ? WORKSPACE_DOWNLOAD_WINDOW : undefined
    let requestedBytes = this.chunkBytes
    if (direct() && this.direct2m) requestedBytes = WORKSPACE_DOWNLOAD_2M_BYTES
    if (direct() && this.direct4m && this.client.largeMessagesNegotiated) requestedBytes = WORKSPACE_DOWNLOAD_4M_BYTES
    const opened = await this.client.rpc<{ transferId?: unknown }>('workspace.download.open', {
      sessionId, path, ...(window && { window }), ...(requestedBytes && { chunkBytes: requestedBytes }), ...(render && { office: render.office }),
    }, signal, render && { timeoutMs: render.timeoutMs })
    const id = workspaceDownloadDescriptorSchema.shape.transferId.safeParse(opened?.transferId)
    if (!id.success) throw invalid()
    const transferId = id.data
    let lan: DownloadChannel | undefined
    const controller = new AbortController()
    const cancel = () => controller.abort()
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      const parsed = workspaceDownloadDescriptorSchema.safeParse(opened)
      if (!parsed.success) throw invalid()
      const { totalBytes, chunkBytes, office } = parsed.data
      if (parsed.data.window !== window || chunkBytes !== requestedBytes || Boolean(office) !== Boolean(render) || (office && !totalBytes)) throw invalid()
      const step = chunkBytes ?? HARNESS_API_TRANSFER_CHUNK_BYTES
      check(totalBytes)
      if (!render && this.openLan && totalBytes >= LAN_DOWNLOAD_MIN_BYTES && this.client.getStats().mode === 'LAN') {
        lan = await this.openLan(sessionId, transferId, controller.signal)
        check(totalBytes)
      }
      // Pin the entire stream. Never retry an unconfirmed chunk on another carrier.
      const channel = lan ?? this.client
      const fetchChunk = (index: number) => channel.rpc<Record<string, unknown>>(
        'workspace.download.chunk', { transferId, index }, controller.signal,
      ).then(chunk => ({ chunk }), (error: unknown) => ({ error }))
      const pending: ReturnType<typeof fetchChunk>[] = []
      let next = 0
      for (let offset = 0, index = 0; offset < totalBytes; index += 1) {
        check(totalBytes)
        // Refill only after the previous write. Drain outstanding reads if the carrier changes.
        const capacity = window && direct() ? window : 1
        while (pending.length < capacity && next * step < totalBytes) pending.push(fetchChunk(next++))
        const result = await pending.shift()!
        if ('error' in result) throw result.error
        const { chunk } = result
        check(totalBytes)
        if (chunk?.kind !== 'workspace.binary.chunk' || chunk.transferId !== transferId || chunk.index !== index
          || !(chunk.data instanceof Uint8Array) || chunk.data.byteLength !== Math.min(step, totalBytes - offset)) throw invalid()
        await write(chunk.data, offset, totalBytes)
        offset += chunk.data.byteLength
      }
      check(totalBytes)
      return office
    } finally {
      signal?.removeEventListener('abort', cancel)
      cancel()
      await lan?.close().catch(() => undefined)
      await this.client.rpc('workspace.download.close', { transferId }, undefined, { timeoutMs: 5000 }).catch(() => undefined)
    }
  }
}
