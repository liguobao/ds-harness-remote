/**
 * WebRTC transport-level chunking (webrtc-implementation-plan workaround).
 *
 * werift's SCTP `send()` blocks until a whole message is handed to the wire
 * through the slow-start congestion window, which stalls for large messages
 * when the peer is Chromium. To keep every DataChannel message small, large
 * Noise ciphertext frames are split here — *below* the DataChannel, *above*
 * Noise — and transparently reassembled on the other side. The Remote Protocol
 * and Noise semantics are untouched; this layer only changes how ciphertext
 * bytes are framed over the DataChannel.
 *
 * Frame layout (only when the payload exceeds the chunk size):
 *
 *   [0..4)  magic  "RTCH"
 *   [4..8)  messageId  uint32
 *   [8..10) index      uint16
 *   [10..12) total     uint16
 *   [12..)  payload    up to RTC_CHUNK_PAYLOAD_BYTES
 */

export const RTC_CHUNK_MAGIC = new Uint8Array([0x52, 0x54, 0x43, 0x48]) // "RTCH"
export const RTC_CHUNK_HEADER_BYTES = 12
export const RTC_CHUNK_PAYLOAD_BYTES = 8 * 1024
export const RTC_CHUNK_MAX_MESSAGE_BYTES = 4 * 1024 * 1024
const RTC_CHUNK_MAX_TOTAL = Math.ceil(RTC_CHUNK_MAX_MESSAGE_BYTES / RTC_CHUNK_PAYLOAD_BYTES)
const MAX_IN_FLIGHT_MESSAGES = 8
const MAX_ASSEMBLY_AGE_MS = 30_000

interface Assembly {
  messageId: number
  total: number
  receivedCount: number
  receivedBytes: number
  buffer: Uint8Array
  updatedAt: number
}

export class RtcChunkCodec {
  private nextMessageId = 1
  private readonly assemblies = new Map<number, Assembly>()

  encode(data: Uint8Array): Uint8Array[] {
    if (data.byteLength <= RTC_CHUNK_PAYLOAD_BYTES) return [data]
    if (data.byteLength > RTC_CHUNK_MAX_MESSAGE_BYTES) {
      throw new Error('WebRTC transport message exceeds the reassembly limit.')
    }
    const messageId = this.nextMessageId
    this.nextMessageId = messageId === 0xffff_ffff ? 1 : messageId + 1
    const total = Math.ceil(data.byteLength / RTC_CHUNK_PAYLOAD_BYTES)
    const frames = new Array<Uint8Array>(total)
    for (let index = 0; index < total; index += 1) {
      const start = index * RTC_CHUNK_PAYLOAD_BYTES
      const chunk = data.subarray(start, Math.min(data.byteLength, start + RTC_CHUNK_PAYLOAD_BYTES))
      const frame = new Uint8Array(RTC_CHUNK_HEADER_BYTES + chunk.byteLength)
      frame[0] = 0x52
      frame[1] = 0x54
      frame[2] = 0x43
      frame[3] = 0x48
      frame[4] = (messageId >>> 24) & 0xff
      frame[5] = (messageId >>> 16) & 0xff
      frame[6] = (messageId >>> 8) & 0xff
      frame[7] = messageId & 0xff
      frame[8] = (index >>> 8) & 0xff
      frame[9] = index & 0xff
      frame[10] = (total >>> 8) & 0xff
      frame[11] = total & 0xff
      frame.set(chunk, RTC_CHUNK_HEADER_BYTES)
      frames[index] = frame
    }
    return frames
  }

  decode(frame: Uint8Array): Uint8Array | undefined {
    if (!isChunk(frame)) {
      if (frame.byteLength > RTC_CHUNK_MAX_MESSAGE_BYTES) {
        throw new Error('WebRTC transport message exceeds the reassembly limit.')
      }
      return frame
    }
    if (frame.byteLength < RTC_CHUNK_HEADER_BYTES) throw new Error('WebRTC transport chunk header is invalid.')
    const messageId = ((frame[4]! << 24) | (frame[5]! << 16) | (frame[6]! << 8) | frame[7]!) >>> 0
    const index = (frame[8]! << 8) | frame[9]!
    const total = (frame[10]! << 8) | frame[11]!
    if (messageId === 0 || total < 2 || total > RTC_CHUNK_MAX_TOTAL || index >= total) {
      throw new Error('WebRTC transport chunk metadata is invalid.')
    }
    const chunk = frame.subarray(RTC_CHUNK_HEADER_BYTES)
    if (chunk.byteLength > RTC_CHUNK_PAYLOAD_BYTES
      || (index < total - 1 && chunk.byteLength !== RTC_CHUNK_PAYLOAD_BYTES)
      || (index === total - 1 && chunk.byteLength === 0)) {
      throw new Error('WebRTC transport chunk length is invalid.')
    }

    const now = Date.now()
    if (this.assemblies.size > 0) this.pruneStale(now)
    let assembly = this.assemblies.get(messageId)
    if (assembly === undefined) {
      if (index !== 0 || this.assemblies.size >= MAX_IN_FLIGHT_MESSAGES) {
        throw new Error('WebRTC transport chunk sequence is invalid.')
      }
      const maxBytes = Math.min(RTC_CHUNK_MAX_MESSAGE_BYTES, total * RTC_CHUNK_PAYLOAD_BYTES)
      assembly = { messageId, total, receivedCount: 0, receivedBytes: 0, buffer: new Uint8Array(maxBytes), updatedAt: now }
      this.assemblies.set(messageId, assembly)
    }
    if (assembly.total !== total || index !== assembly.receivedCount) {
      this.assemblies.delete(messageId)
      throw new Error('WebRTC transport chunk sequence is invalid.')
    }
    const receivedBytes = assembly.receivedBytes + chunk.byteLength
    if (receivedBytes > RTC_CHUNK_MAX_MESSAGE_BYTES) {
      this.assemblies.delete(messageId)
      throw new Error('WebRTC transport message exceeds the reassembly limit.')
    }
    assembly.buffer.set(chunk, assembly.receivedBytes)
    assembly.receivedBytes = receivedBytes
    assembly.receivedCount += 1
    assembly.updatedAt = now
    if (assembly.receivedCount < total) return undefined
    this.assemblies.delete(messageId)
    return assembly.receivedBytes === assembly.buffer.byteLength
      ? assembly.buffer
      : assembly.buffer.subarray(0, assembly.receivedBytes)
  }

  reset(): void {
    this.nextMessageId = 1
    this.assemblies.clear()
  }

  private pruneStale(now: number): void {
    for (const [messageId, assembly] of this.assemblies) {
      if (now - assembly.updatedAt > MAX_ASSEMBLY_AGE_MS) this.assemblies.delete(messageId)
    }
  }
}

function isChunk(frame: Uint8Array): boolean {
  return frame.byteLength >= 4
    && frame[0] === 0x52
    && frame[1] === 0x54
    && frame[2] === 0x43
    && frame[3] === 0x48
}
