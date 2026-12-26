import { array, record, type JsonRecord } from './virtual-harness-core.js'

/** In-memory, one-use receipts owned by a single virtual gateway. */
export class DesktopUploadReceipts {
  private readonly pending = new Map<string, { sessionId: string; part: JsonRecord }>()

  register(sessionId: string, receiptId: string, part: JsonRecord): void {
    if (part.type === 'image' && typeof part.data === 'string') {
      let size = part.data.length
      for (const receipt of this.pending.values()) {
        if (typeof receipt.part.data === 'string') size += receipt.part.data.length
      }
      if (size > Math.ceil(100 * 1024 * 1024 / 3) * 4) throw new Error('Too many pending images.')
    }
    this.pending.set(receiptId, { sessionId, part })
    if (this.pending.size > 64) this.pending.delete(this.pending.keys().next().value!)
  }

  resolve(sessionId: string, raw: unknown) {
    const ids = new Set<string>()
    const content = array(raw).map(part => {
      const block = record(part)
      if (block.type !== 'file' || typeof block.receiptId !== 'string') return part
      const receipt = this.pending.get(block.receiptId)
      // Unresolved file blocks are rejected by the backend's content validator.
      if (receipt?.sessionId !== sessionId || ids.has(block.receiptId)) return part
      ids.add(block.receiptId)
      return receipt.part
    })
    const consume = () => {
      for (const id of ids) if (!this.pending.has(id)) return false
      for (const id of ids) this.pending.delete(id)
      return true
    }
    return { content, consume }
  }

  clear(): void { this.pending.clear() }
}
