import { Buffer } from 'node:buffer'
import { z } from 'zod'
import { RpcError } from './safe-error.js'

const INLINE_TRANSFER_RESPONSE_BYTES = 2 * 1024 * 1024
const DEFAULT_TRANSFER_IDLE_MS = 2 * 60_000

export function createTransferSchemas(maxBytes: number, maxChunkBase64Length?: number) {
  return {
    open: z.object({
      transferId: z.string().uuid(),
      totalBytes: z.number().int().positive().max(maxBytes),
      totalChunks: z.number().int().positive(),
    }).strict(),
    chunk: z.object({
      transferId: z.string().uuid(),
      index: z.number().int().nonnegative(),
      data: maxChunkBase64Length === undefined
        ? z.string().min(1)
        : z.string().min(1).max(maxChunkBase64Length),
    }).strict(),
    id: z.object({ transferId: z.string().uuid() }).strict(),
    read: z.object({
      transferId: z.string().uuid(),
      index: z.number().int().nonnegative(),
    }).strict(),
  }
}

export interface IncomingTransfer {
  totalBytes: number
  totalChunks: number
  chunks: Uint8Array[]
  receivedBytes: number
  touchedAt: number
}

export interface OutgoingTransfer {
  bytes: Uint8Array
  totalChunks: number
  nextIndex: number
  touchedAt: number
  binary?: boolean
  validate?: () => void
  finish?: (error?: Error) => void
}

export interface PeerTransferStoreOptions {
  label: string
  responseLabel?: string
  chunkBytes: number
  maxBytes: number
  maxActiveTransfers: number
  idleMs?: number
  deleteOnFinalRead?: boolean
}

export interface TransferOpenInput {
  transferId: string
  totalBytes: number
  totalChunks: number
}

export interface TransferChunkInput {
  transferId: string
  index: number
  data: string
}

export interface TransferReadInput {
  transferId: string
  index: number
}

function decodeCanonicalBase64(value: string, label = 'Harness Remote'): Uint8Array {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new RpcError('INVALID_MESSAGE', `The ${label} transfer chunk is not canonical base64.`)
  }
  const bytes = Buffer.from(value, 'base64')
  if (bytes.toString('base64') !== value) {
    throw new RpcError('INVALID_MESSAGE', `The ${label} transfer chunk is not canonical base64.`)
  }
  return bytes
}

function concatChunks(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
  const result = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.byteLength
  }
  return result
}

/**
 * Bounded incoming/outgoing chunked RPC transfer store shared by
 * `HarnessRemoteBridge`, `AcpPeerBridge`, and `CodexPeerBridge`.
 */
export class PeerTransferStore {
  readonly incoming = new Map<string, IncomingTransfer>()
  readonly outgoing = new Map<string, OutgoingTransfer>()
  private readonly idleMs: number

  constructor(private readonly options: PeerTransferStoreOptions) {
    this.idleMs = options.idleMs ?? DEFAULT_TRANSFER_IDLE_MS
  }

  open(params: TransferOpenInput, hasExtraConflict?: (transferId: string) => boolean): { opened: true; transferId: string } {
    this.prune()
    const { label, chunkBytes, maxActiveTransfers } = this.options
    if (params.totalChunks !== Math.ceil(params.totalBytes / chunkBytes)) {
      throw new RpcError('INVALID_MESSAGE', `The ${label} transfer chunk count is invalid.`)
    }
    if (this.incoming.has(params.transferId) || this.outgoing.has(params.transferId) || hasExtraConflict?.(params.transferId)) {
      throw new RpcError('REQUEST_CONFLICT', `The ${label} transfer id is already active.`)
    }
    if (this.incoming.size >= maxActiveTransfers) {
      throw new RpcError('RATE_LIMITED', `Too many ${label} transfers are active.`, undefined, true)
    }
    this.incoming.set(params.transferId, {
      totalBytes: params.totalBytes,
      totalChunks: params.totalChunks,
      chunks: [],
      receivedBytes: 0,
      touchedAt: Date.now(),
    })
    return { opened: true, transferId: params.transferId }
  }

  append(params: TransferChunkInput): { accepted: true; transferId: string; index: number } {
    this.prune()
    const { label, chunkBytes } = this.options
    const transfer = this.incoming.get(params.transferId)
    if (transfer === undefined) {
      throw new RpcError('TRANSFER_NOT_FOUND', `The ${label} transfer is not active.`)
    }
    if (params.index !== transfer.chunks.length || params.index >= transfer.totalChunks) {
      this.incoming.delete(params.transferId)
      throw new RpcError('INVALID_MESSAGE', `${label} transfer chunks must arrive exactly once and in order.`)
    }
    const chunk = decodeCanonicalBase64(params.data, label)
    const expectedBytes = Math.min(chunkBytes, transfer.totalBytes - params.index * chunkBytes)
    if (chunk.byteLength !== expectedBytes) {
      this.incoming.delete(params.transferId)
      throw new RpcError('INVALID_MESSAGE', `The ${label} transfer chunk size is invalid.`)
    }
    transfer.chunks.push(chunk)
    transfer.receivedBytes += chunk.byteLength
    transfer.touchedAt = Date.now()
    return { accepted: true, transferId: params.transferId, index: params.index }
  }

  takeIncomingRequest<T>(transferId: string, parseRequest: (raw: unknown) => T): T {
    this.prune()
    const { label } = this.options
    const transfer = this.incoming.get(transferId)
    if (transfer === undefined) {
      throw new RpcError('TRANSFER_NOT_FOUND', `The ${label} transfer is not active.`)
    }
    this.incoming.delete(transferId)
    if (transfer.chunks.length !== transfer.totalChunks || transfer.receivedBytes !== transfer.totalBytes) {
      throw new RpcError('INVALID_MESSAGE', `The ${label} transfer is incomplete.`)
    }
    let decoded: unknown
    try {
      decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(concatChunks(transfer.chunks, transfer.totalBytes)))
    } catch {
      throw new RpcError('INVALID_MESSAGE', `The ${label} transfer does not contain a valid request.`)
    }
    return parseRequest(decoded)
  }

  encodeResponse<TResponse>(
    transferId: string,
    response: TResponse,
    validate?: () => void,
  ): { kind: 'inline'; response: TResponse } | { kind: 'chunked'; transferId: string; totalBytes: number; totalChunks: number } {
    const responseBytes = new TextEncoder().encode(JSON.stringify(response))
    if (responseBytes.byteLength <= INLINE_TRANSFER_RESPONSE_BYTES) {
      validate?.()
      return { kind: 'inline', response }
    }
    return this.storeResponse(transferId, responseBytes, false, validate)
  }

  storeResponse(transferId: string, responseBytes: Uint8Array, binary = false, validate?: () => void) {
    this.prune()
    const { label, chunkBytes, maxBytes, maxActiveTransfers } = this.options
    const responseLabel = this.options.responseLabel ?? label
    if (responseBytes.byteLength > maxBytes) {
      throw new RpcError('RESPONSE_TOO_LARGE', `The ${responseLabel} response exceeds the bounded transfer limit.`)
    }
    if (this.outgoing.size >= maxActiveTransfers) {
      throw new RpcError('RATE_LIMITED', `Too many ${responseLabel} response transfers are active.`, undefined, true)
    }
    const totalChunks = Math.ceil(responseBytes.byteLength / chunkBytes)
    this.outgoing.set(transferId, {
      bytes: responseBytes,
      binary,
      validate,
      totalChunks,
      nextIndex: 0,
      touchedAt: Date.now(),
    })
    return { kind: 'chunked' as const, transferId, totalBytes: responseBytes.byteLength, totalChunks }
  }

  read(params: TransferReadInput): { transferId: string; index: number; data: string } {
    const chunk = this.readBytes(params, false)
    return { ...chunk, data: Buffer.from(chunk.data).toString('base64') }
  }

  readBytes(params: TransferReadInput, binary: boolean) {
    this.prune()
    const { label, chunkBytes } = this.options
    const responseLabel = this.options.responseLabel ?? label
    const transfer = this.outgoing.get(params.transferId)
    if (transfer === undefined || Boolean(transfer.binary) !== binary) {
      throw new RpcError('TRANSFER_NOT_FOUND', `The ${responseLabel} response transfer is not active.`)
    }
    if (params.index !== transfer.nextIndex || params.index >= transfer.totalChunks) {
      this.outgoing.delete(params.transferId)
      transfer.finish?.(new Error(`Invalid ${responseLabel} stream transfer order`))
      throw new RpcError('INVALID_MESSAGE', `${responseLabel} response chunks must be read exactly once and in order.`)
    }
    try {
      transfer.validate?.()
    } catch (error) {
      this.outgoing.delete(params.transferId)
      throw error
    }
    const start = params.index * chunkBytes
    const end = Math.min(start + chunkBytes, transfer.bytes.byteLength)
    transfer.nextIndex += 1
    transfer.touchedAt = Date.now()
    if ((this.options.deleteOnFinalRead ?? true) && transfer.nextIndex >= transfer.totalChunks) {
      this.outgoing.delete(params.transferId)
    }
    return {
      transferId: params.transferId,
      index: params.index,
      data: transfer.bytes.subarray(start, end),
    }
  }

  close(transferId: string): boolean {
    const transfer = this.outgoing.get(transferId)
    transfer?.finish?.(
      transfer.nextIndex === transfer.totalChunks
        ? undefined
        : new Error(`Incomplete ${this.options.label} stream transfer`),
    )
    return this.incoming.delete(transferId) || this.outgoing.delete(transferId)
  }

  prune(): void {
    const staleBefore = Date.now() - this.idleMs
    for (const [id, transfer] of this.incoming) {
      if (transfer.touchedAt < staleBefore) this.incoming.delete(id)
    }
    for (const [id, transfer] of this.outgoing) {
      if (transfer.touchedAt < staleBefore) {
        this.outgoing.delete(id)
        transfer.finish?.(new Error(`${this.options.label} stream transfer timed out`))
      }
    }
  }

  clear(): void {
    this.incoming.clear()
    this.outgoing.clear()
  }

  hasActiveCapacity(): boolean {
    return this.outgoing.size < this.options.maxActiveTransfers
  }

  registerOutgoing(
    transferId: string,
    bytes: Uint8Array,
    totalChunks: number,
    finish?: (error?: Error) => void,
  ): OutgoingTransfer {
    const transfer: OutgoingTransfer = {
      bytes,
      totalChunks,
      nextIndex: 0,
      touchedAt: Date.now(),
      ...(finish === undefined ? {} : { finish }),
    }
    this.outgoing.set(transferId, transfer)
    return transfer
  }
}
