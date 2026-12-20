import { randomUUID } from 'node:crypto'
import { Buffer } from 'node:buffer'
import {
  acpContentBlocks, createEvent, encodeMessage, imageFragmentSchema, MAX_IMAGE_FRAME_LENGTH, MAX_IMAGE_FRAME_PARTS,
  type CodexAppFrameData,
} from '@ds-harness-remote/protocol'
import { isImageBase64 } from '@ds-harness-remote/client-core'
import type { EncodedRemoteMessage } from './encoded-message.js'

export interface EncodedImageFramePart<T extends CodexAppFrameData> {
  readonly data: T
  readonly encoded: EncodedRemoteMessage
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function imageLength(value: unknown, raw = false): number {
  if (typeof value !== 'string') return 0
  const prefix = /^data:image\/(?:png|jpeg|gif|webp);base64,/u.exec(value)?.[0]
  if (!prefix && !raw) return 0
  const data = prefix ? value.slice(prefix.length) : value
  return isImageBase64(data) ? data.length : 0
}

function blockLength(block: Record<string, unknown>): number {
  return imageLength(block.data, true) + imageLength(block.url)
    + imageLength(block.image_url) + imageLength(record(block.image_url).url)
}

// Count only known output slots. An image-shaped object in tool arguments or
// arbitrary metadata must not relax the normal secure notification limit.
function imageLengthInFrame(method: string, params: Record<string, unknown>): number {
  if (method === 'session/update') {
    const update = record(params.update)
    const kind = update.sessionUpdate
    const tool = kind === 'tool_call' || kind === 'tool_call_update'
    if (!tool && kind !== 'agent_message_chunk' && kind !== 'agent_message') return 0
    const sources = tool ? [update.content, update.rawOutput, update.output] : [update.content]
    return sources.flatMap(acpContentBlocks).reduce((sum, block) =>
      block.type === 'image' ? sum + blockLength(block) : sum, 0)
  }
  const items = method === 'turn/completed' ? record(params.turn).items : [params.item]
  if (!Array.isArray(items)) return 0
  let total = 0
  for (const raw of items) {
    const item = record(raw)
    if (item.type === 'imageGeneration' || item.type === 'imageView') {
      total += imageLength(item.result, true) + blockLength(item) + blockLength(record(item.result))
    }
    for (const blocks of [item.content, item.input, item.contentItems, item.output, record(item.result).content, record(item.output).content]) {
      if (!Array.isArray(blocks)) continue
      for (const value of blocks) {
        const block = record(value)
        if (block.type === 'image' || block.type === 'input_image') total += blockLength(block)
      }
    }
  }
  return total
}

/** Called only for oversized, ordered notifications. Non-image content must still fit a single event. */
export function encodeImageFrameParts<T extends CodexAppFrameData>(
  event: 'agent.acp.frame' | 'codex.app.frame', data: T, limit: number,
): EncodedImageFramePart<T>[] | undefined {
  const { method, params } = data.frame
  const id = randomUUID()
  const meta = imageFragmentSchema.safeParse({ method, id, index: 0, count: 2 }).data
  if (!meta || (method === 'session/update') !== (event === 'agent.acp.frame')) return
  const imageChars = imageLengthInFrame(method, record(params))
  if (!imageChars || imageChars > MAX_IMAGE_FRAME_LENGTH) return
  const json = JSON.stringify(params)
  if (!json || json.length > MAX_IMAGE_FRAME_LENGTH) return
  const envelope = encodeMessage(createEvent(event, { ...data, frame: { method, params: null } })).length
  if (Buffer.byteLength(json) - imageChars + envelope > limit) return
  // Allow for JSON escaping, including a surrogate pair split across two parts.
  const size = Math.min(1024 * 1024, Math.floor((limit - envelope - 256) / 3))
  if (size <= 0) return
  const count = Math.ceil(json.length / size)
  if (count < 2 || count > MAX_IMAGE_FRAME_PARTS) return
  const parts: EncodedImageFramePart<T>[] = []
  for (let index = 0; index < count; index++) {
    const part = {
      ...data, imageFragment: { ...meta, index, count },
      frame: { method: 'dsh/imageFragment', params: json.slice(index * size, (index + 1) * size) },
    }
    const message = createEvent(event, part)
    const bytes = encodeMessage(message)
    if (bytes.byteLength > limit) return
    parts.push({ data: part, encoded: { message, bytes } })
  }
  return parts
}

export function imageFrameParts<T extends CodexAppFrameData>(
  event: 'agent.acp.frame' | 'codex.app.frame', data: T, limit: number,
): T[] | undefined {
  return encodeImageFrameParts(event, data, limit)?.map(part => part.data)
}
