import { WORKSPACE_DOWNLOAD_LARGE_CHUNK_BYTES, type RemoteMessage } from './index.js'

export const BINARY_WORKSPACE_READ_CAPABILITY = 'workspace.read.binary.v1' as const
const MAGIC = Uint8Array.of(0x44, 0x53, 0x48, 0x52, 0x44, 1, 0, 0)
const PREFIX_BYTES = 12
const MAX_HEADER_BYTES = 4096

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function chunkResult(message: unknown): Record<string, unknown> | undefined {
  if (!record(message) || message.type !== 'rpc.response' || !record(message.payload)) return
  const result = message.payload.result
  if (record(result) && result.kind === 'workspace.binary.chunk') return result
}

export function encodeBinaryWorkspaceRead(message: RemoteMessage): Uint8Array | undefined {
  const result = chunkResult(message)
  if (result === undefined || !(result.data instanceof Uint8Array)) return
  const { data, ...metadata } = result
  const header = new TextEncoder().encode(JSON.stringify({
    ...message, payload: { ...message.payload as object, result: metadata },
  }))
  if (header.byteLength > MAX_HEADER_BYTES || data.byteLength < 1 || data.byteLength > WORKSPACE_DOWNLOAD_LARGE_CHUNK_BYTES) {
    throw new Error('Invalid binary workspace chunk bounds')
  }
  const frame = new Uint8Array(PREFIX_BYTES + header.byteLength + data.byteLength)
  frame.set(MAGIC)
  new DataView(frame.buffer).setUint32(8, header.byteLength)
  frame.set(header, PREFIX_BYTES)
  frame.set(data, PREFIX_BYTES + header.byteLength)
  return frame
}

export function decodeBinaryWorkspaceRead(data: Uint8Array | string): unknown | undefined {
  if (typeof data === 'string' || !MAGIC.subarray(0, 5).every((byte, index) => data[index] === byte)) return
  if (data.byteLength < PREFIX_BYTES || !MAGIC.every((byte, index) => data[index] === byte)) {
    throw new Error('Invalid binary workspace chunk prefix')
  }
  const headerBytes = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(8)
  const chunkStart = PREFIX_BYTES + headerBytes
  const chunkBytes = data.byteLength - chunkStart
  if (headerBytes < 1 || headerBytes > MAX_HEADER_BYTES || chunkBytes < 1 || chunkBytes > WORKSPACE_DOWNLOAD_LARGE_CHUNK_BYTES) {
    throw new Error('Invalid binary workspace chunk bounds')
  }
  const message: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(PREFIX_BYTES, chunkStart)))
  const result = chunkResult(message)
  if (result === undefined || 'data' in result) throw new Error('Invalid binary workspace chunk header')
  result.data = data.subarray(chunkStart)
  return message
}
