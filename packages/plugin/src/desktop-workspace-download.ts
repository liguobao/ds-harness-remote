import { randomUUID } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { HARNESS_API_TRANSFER_CHUNK_BYTES, WORKSPACE_DOWNLOAD_LARGE_CHUNK_BYTES } from '@ds-harness-remote/protocol'
import { z } from 'zod'
import type { ConnectedRemote } from './client-runtime-contract.js'
import { ClientModeError } from './client-runtime-contract.js'
import { workspaceDownloadFileSchema } from './workspace-download-peer.js'

const TICKET_TTL_MS = 30_000
const MAX_TICKETS = 8
const ticketRequest = workspaceDownloadFileSchema.extend({ targetDeviceId: z.string().min(1).max(512) })
const descriptor = z.object({
  transferId: z.string().uuid(),
  totalBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  chunkBytes: z.literal(WORKSPACE_DOWNLOAD_LARGE_CHUNK_BYTES).optional(),
})
const chunkSchema = z.object({
  kind: z.literal('workspace.binary.chunk'),
  transferId: z.string().uuid(),
  index: z.number().int().nonnegative(),
  data: z.instanceof(Uint8Array),
})
type Ticket = { remote: ConnectedRemote; expires: number; file: z.infer<typeof workspaceDownloadFileSchema> }

export class DesktopWorkspaceDownload {
  private readonly tickets = new Map<string, Ticket>()

  constructor(private readonly activeRemote: () => ConnectedRemote | undefined) {}

  issue(input: unknown): { ticket: string } {
    const { targetDeviceId, ...file } = ticketRequest.parse(input)
    const remote = this.activeRemote()
    if (!remote?.features.binaryWorkspaceDownload || remote.target.deviceId !== targetDeviceId) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not support streamed downloads.')
    }
    const now = Date.now()
    for (const [id, ticket] of this.tickets) {
      if (ticket.expires <= now || ticket.remote !== remote) this.tickets.delete(id)
    }
    if (this.tickets.size >= MAX_TICKETS) throw new ClientModeError('RATE_LIMITED', 'Too many pending downloads.')
    const ticket = randomUUID()
    this.tickets.set(ticket, { remote, file, expires: now + TICKET_TTL_MS })
    return { ticket }
  }

  async serve(id: string, response: ServerResponse): Promise<void> {
    const ticket = this.tickets.get(id)
    this.tickets.delete(id)
    if (!ticket || ticket.expires <= Date.now() || ticket.remote !== this.activeRemote()) {
      response.writeHead(404).end()
      return
    }
    const { remote, file } = ticket
    const controller = new AbortController()
    const abort = () => controller.abort()
    response.once('close', abort)
    const assertCurrent = () => {
      controller.signal.throwIfAborted()
      if (remote !== this.activeRemote()) throw new Error('The remote connection changed.')
    }
    let transferId: string | undefined
    try {
      const requestedChunkBytes = remote.features.largeWorkspaceDownloadChunks ? WORKSPACE_DOWNLOAD_LARGE_CHUNK_BYTES : undefined
      const opened = descriptor.parse(await remote.client.rpc('workspace.download.open', {
        ...file, ...(requestedChunkBytes === undefined ? {} : { chunkBytes: requestedChunkBytes }),
      }, controller.signal))
      transferId = opened.transferId
      if (opened.chunkBytes !== requestedChunkBytes) throw new Error('Invalid workspace download chunk size.')
      const chunkBytes = opened.chunkBytes ?? HARNESS_API_TRANSFER_CHUNK_BYTES
      assertCurrent()
      const rawName = (file.path.split(/[\\/]/u).pop() ?? '').replace(/[\u0000-\u001f\u007f]/gu, '')
      const name = Buffer.from(rawName).toString('utf8')
      const filename = encodeURIComponent(!name || name === '.' || name === '..' ? 'download' : name)
        .replace(/['()*]/gu, char => '%' + char.charCodeAt(0).toString(16).toUpperCase())
      response.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename*=UTF-8''${filename}`,
        'Content-Length': opened.totalBytes,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      })
      const chunks = async function* () {
        for (let offset = 0, index = 0; offset < opened.totalBytes; index += 1) {
          assertCurrent()
          const chunk = chunkSchema.parse(await remote.client.rpc('workspace.download.chunk', {
            transferId: opened.transferId, index,
          }, controller.signal))
          assertCurrent()
          if (chunk.transferId !== opened.transferId || chunk.index !== index
            || chunk.data.byteLength !== Math.min(chunkBytes, opened.totalBytes - offset)) {
            throw new Error('Invalid workspace download chunk.')
          }
          offset += chunk.data.byteLength
          yield chunk.data
        }
      }
      await pipeline(Readable.from(chunks(), { objectMode: false, highWaterMark: 1 }), response, { signal: controller.signal })
    } catch (error) {
      if (!response.headersSent && !response.destroyed) {
        const code = error instanceof Error && 'code' in error ? error.code : undefined
        response.writeHead(code === 'WORKSPACE_TOO_LARGE' ? 413 : 502, { 'Cache-Control': 'no-store' }).end()
      } else if (!response.destroyed) {
        response.destroy()
      }
    } finally {
      response.off('close', abort)
      if (transferId !== undefined) {
        await remote.client.rpc('workspace.download.close', { transferId }, undefined, { timeoutMs: 5000 }).catch(() => undefined)
      }
    }
  }
}
