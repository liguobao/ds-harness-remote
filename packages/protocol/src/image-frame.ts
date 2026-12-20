import { z } from 'zod'
import type { CodexAppFrameData } from './index.js'

export const MAX_IMAGE_FRAME_LENGTH = 48 * 1024 * 1024
export const MAX_IMAGE_FRAME_PARTS = 256
export const imageFragmentSchema = z.object({
  id: z.string().uuid(),
  index: z.number().int().min(0).max(MAX_IMAGE_FRAME_PARTS - 1),
  count: z.number().int().min(2).max(MAX_IMAGE_FRAME_PARTS),
  method: z.enum(['session/update', 'item/started', 'item/completed', 'turn/completed']),
}).strict().refine(value => value.index < value.count)
export type ImageFragment = z.infer<typeof imageFragmentSchema>

/** One ordered assembly per subscription. Never dispatch partial JSON to a reducer. */
export function imageFrameReceiver(domain: 'codex' | 'acp') {
  let pending: { start: ImageFragment; streamId: string; parts: string[]; length: number; expires: number } | undefined
  return <T extends CodexAppFrameData>(data: T): T | undefined => {
    const previous = pending
    pending = undefined
    if (data.imageFragment === undefined) return data.frame.method === 'dsh/imageFragment' ? undefined : data
    const meta = imageFragmentSchema.safeParse(data.imageFragment).data
    const part = data.frame.params
    if (!meta || (meta.method === 'session/update') !== (domain === 'acp')
      || data.frame.method !== 'dsh/imageFragment' || typeof part !== 'string' || !part.length) return
    const current = meta.index === 0
      ? { start: meta, streamId: data.streamId, parts: [] as string[], length: 0, expires: Date.now() + 120_000 }
      : previous
    if (!current || current.start.id !== meta.id || current.start.method !== meta.method
      || current.streamId !== data.streamId || current.start.count !== meta.count
      || current.parts.length !== meta.index || current.expires < Date.now()
      || current.length + part.length > MAX_IMAGE_FRAME_LENGTH) return
    current.parts.push(part)
    current.length += part.length
    if (current.parts.length < meta.count) {
      pending = current
      return
    }
    try {
      const params: unknown = JSON.parse(current.parts.join(''))
      if (!params || typeof params !== 'object' || Array.isArray(params)) return
      const result = { ...data, frame: { method: meta.method, params } }
      delete result.imageFragment
      return result
    } catch { return }
  }
}
