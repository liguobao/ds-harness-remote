import { acpContentBlocks } from '@ds-harness-remote/protocol'
import { parseAcpImage, type AcpImage } from '../../image-content.js'

/** Legacy stream-json and transcript rows can contain structured message/tool content. */
export function agyReply(content: unknown, images?: unknown): { text: string; images: AcpImage[] } {
  const blocks = [...acpContentBlocks(content), ...acpContentBlocks(images)]
  const text = typeof content === 'string' ? content : blocks.flatMap(block =>
    block.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('')
  return {
    text,
    images: blocks.flatMap(block => {
      if (block.type !== 'image') return []
      try { return [parseAcpImage(block)] } catch { return [] }
    }),
  }
}
