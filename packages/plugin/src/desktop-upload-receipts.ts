import { array, record, type JsonRecord } from './virtual-harness-core.js'

const MAX_IMAGE_CHARS = Math.ceil(100 * 1024 * 1024 / 3) * 4
const IMAGE_LIFETIME_MS = 30 * 60 * 1000
type Receipt = { sessionId: string; part: JsonRecord; size: number; expiresAt?: number; timer?: ReturnType<typeof setTimeout> }

/** In-memory, one-use receipts owned by a single virtual gateway. */
export class DesktopUploadReceipts {
  private readonly pending = new Map<string, Receipt>()

  private remove(id: string): void {
    clearTimeout(this.pending.get(id)?.timer)
    this.pending.delete(id)
  }

  private expire(): void {
    const now = Date.now()
    for (const [id, receipt] of this.pending) {
      if (receipt.expiresAt !== undefined && receipt.expiresAt <= now) this.remove(id)
    }
  }

  register(sessionId: string, receiptId: string, part: JsonRecord): void {
    this.expire()
    if (this.pending.has(receiptId)) throw new Error('Duplicate upload receipt.')
    const size = part.type === 'image' && typeof part.data === 'string' ? part.data.length : 0
    const receipt: Receipt = { sessionId, part, size }
    if (size) {
      // Desktop sends no discard event for a removed draft image. Reclaim
      // oldest other-session images only if the entire new upload will fit.
      let total = size
      const victims: string[] = []
      for (const entry of this.pending.values()) total += entry.size
      for (const [id, entry] of this.pending) {
        if (total <= MAX_IMAGE_CHARS) break
        if (!entry.size || entry.sessionId === sessionId) continue
        victims.push(id)
        total -= entry.size
      }
      if (total > MAX_IMAGE_CHARS) throw new Error('Too many pending images.')
      for (const id of victims) this.remove(id)
      receipt.expiresAt = Date.now() + IMAGE_LIFETIME_MS
      receipt.timer = setTimeout(() => this.remove(receiptId), IMAGE_LIFETIME_MS)
      receipt.timer.unref()
    }
    this.pending.set(receiptId, receipt)
    if (this.pending.size > 64) this.remove(this.pending.keys().next().value!)
  }

  resolve(sessionId: string, raw: unknown) {
    this.expire()
    const ids = new Map<string, Receipt>()
    const content = array(raw).map(part => {
      const block = record(part)
      if (block.type !== 'file' || typeof block.receiptId !== 'string') return part
      const receipt = this.pending.get(block.receiptId)
      // Unresolved file blocks are rejected by the backend's content validator.
      if (receipt?.sessionId !== sessionId || ids.has(block.receiptId)) return part
      ids.set(block.receiptId, receipt)
      return receipt.part
    })
    const consume = () => {
      this.expire()
      for (const [id, receipt] of ids) if (this.pending.get(id) !== receipt) return false
      for (const id of ids.keys()) this.remove(id)
      return true
    }
    return { content, consume }
  }

  clear(sessionId?: string): void {
    for (const [id, receipt] of this.pending) {
      if (sessionId === undefined || receipt.sessionId === sessionId) this.remove(id)
    }
  }
}
