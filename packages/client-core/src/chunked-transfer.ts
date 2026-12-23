import { base64ToBytes, bytesToBase64 } from '@ds-harness-remote/protocol'
import type { RemoteClientCore } from './index.js'

export interface ChunkedTransferCommitInline {
  readonly kind: 'inline'
  readonly response: unknown
}

export interface ChunkedTransferCommitDescriptor {
  readonly kind: 'chunked'
  readonly transferId: string
  readonly totalBytes: number
  readonly totalChunks: number
}

export type ChunkedTransferCommitResult = ChunkedTransferCommitInline | ChunkedTransferCommitDescriptor

export interface ChunkedTransferReadResult {
  readonly transferId: string
  readonly index: number
  readonly data: string
}

export interface ChunkedTransferMethods {
  readonly open: string
  readonly chunk: string
  readonly commit: string
  readonly read: string
  readonly close: string
}

export interface ChunkedRpcTransferOptions {
  readonly core: Pick<RemoteClientCore, 'rpc'>
  readonly methods: ChunkedTransferMethods
  readonly transferId: string
  readonly requestBytes: Uint8Array
  readonly chunkBytes: number
  readonly maxBytes: number
  readonly commitTimeoutMs?: number
  readonly canonicalBase64?: boolean
  readonly closeOnlyIfOpened?: boolean
  /** Match ACP's canonical chunk shape by treating an empty payload as an encoding error. */
  readonly rejectEmptyChunk?: boolean
  /** Set to false to decode oversized base64 before classifying its byte length. */
  readonly enforceEncodedChunkLength?: boolean
  /** Set to false for legacy Codex descriptor checks that only validate numeric bounds and shape. */
  readonly strictDescriptor?: boolean
  readonly signal?: AbortSignal
  readonly onRequestTooLarge: () => Error
  readonly onInvalidDescriptor: () => Error
  readonly onInvalidChunk: (reason: 'ordering' | 'encoding' | 'size') => Error
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

export async function executeChunkedRpcTransfer(options: ChunkedRpcTransferOptions): Promise<unknown> {
  const { core, methods, transferId, requestBytes, chunkBytes, maxBytes, signal } = options
  if (requestBytes.byteLength === 0 || requestBytes.byteLength > maxBytes) {
    throw options.onRequestTooLarge()
  }
  const totalChunks = Math.ceil(requestBytes.byteLength / chunkBytes)
  const maxChunkB64Len = Math.ceil(chunkBytes / 3) * 4
  let opened = false
  try {
    await core.rpc(methods.open, {
      transferId,
      totalBytes: requestBytes.byteLength,
      totalChunks,
    }, signal)
    opened = true
    for (let index = 0; index < totalChunks; index += 1) {
      const start = index * chunkBytes
      const end = Math.min(start + chunkBytes, requestBytes.byteLength)
      await core.rpc(methods.chunk, {
        transferId,
        index,
        data: bytesToBase64(requestBytes.subarray(start, end)),
      }, signal)
    }
    const commit = options.commitTimeoutMs === undefined
      ? await core.rpc<ChunkedTransferCommitResult>(methods.commit, { transferId }, signal)
      : await core.rpc<ChunkedTransferCommitResult>(methods.commit, { transferId }, signal, options.commitTimeoutMs)
    if (commit.kind === 'inline') return commit.response
    const invalidDescriptor = options.strictDescriptor === false
      ? commit.transferId !== transferId
        || commit.totalBytes <= 0
        || commit.totalBytes > maxBytes
        || commit.totalChunks !== Math.ceil(commit.totalBytes / chunkBytes)
      : commit.kind !== 'chunked'
        || commit.transferId !== transferId
        || !Number.isSafeInteger(commit.totalBytes)
        || commit.totalBytes < 1
        || commit.totalBytes > maxBytes
        || commit.totalChunks !== Math.ceil(commit.totalBytes / chunkBytes)
    if (invalidDescriptor) throw options.onInvalidDescriptor()
    const response = new Uint8Array(commit.totalBytes)
    let offset = 0
    for (let index = 0; index < commit.totalChunks; index += 1) {
      const part = await core.rpc<ChunkedTransferReadResult>(methods.read, { transferId, index }, signal)
      if (part.transferId !== transferId || part.index !== index) {
        throw options.onInvalidChunk('ordering')
      }
      if (typeof part.data !== 'string'
        || (options.enforceEncodedChunkLength !== false && part.data.length > maxChunkB64Len)
        || (options.rejectEmptyChunk === true && part.data.length === 0)) {
        throw options.onInvalidChunk('encoding')
      }
      let chunk: Uint8Array
      try {
        chunk = options.canonicalBase64
          ? base64ToBytes(part.data, { canonical: true })
          : base64ToBytes(part.data)
      } catch {
        throw options.onInvalidChunk('encoding')
      }
      const expected = Math.min(chunkBytes, commit.totalBytes - offset)
      if (chunk.byteLength !== expected) {
        throw options.onInvalidChunk('size')
      }
      response.set(chunk, offset)
      offset += chunk.byteLength
    }
    return JSON.parse(utf8Decoder.decode(response)) as unknown
  } finally {
    if (!options.closeOnlyIfOpened || opened) {
      await core.rpc(methods.close, { transferId }).catch(() => undefined)
    }
  }
}
