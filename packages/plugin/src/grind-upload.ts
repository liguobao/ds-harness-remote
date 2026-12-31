import type { GrindRequest } from '@ds-harness-remote/protocol'
import { RpcError } from './safe-error.js'

type Chunk = Extract<GrindRequest, { operation: 'book/chunk' }>['payload']

// One bounded in-memory transfer per authenticated dispatcher. No Host paths or temp files.
export class GrindUpload {
  private active?: { registration: object; key: string; offset: number; chunks: Buffer[]; timer: NodeJS.Timeout } | undefined

  constructor(lifetime: AbortSignal) {
    lifetime.addEventListener('abort', () => this.clear(), { once: true })
  }

  private clear() {
    clearTimeout(this.active?.timer)
    this.active = undefined
  }

  accept({ id, name, size, sizes, offset, data }: Chunk, registration: object): Buffer[] | undefined {
    // A reloaded plugin must never inherit bytes from its previous registration.
    if (this.active && this.active.registration !== registration) this.clear()
    const key = JSON.stringify([id, name, size, sizes])
    const bytes = Buffer.from(data, 'base64')
    if (bytes.toString('base64') !== data || offset + bytes.length > size
      || (sizes && sizes.reduce((sum, n) => sum + n, 0) !== size)
      || (offset + bytes.length < size && bytes.length !== 768 * 1024)) {
      throw new RpcError('INVALID_MESSAGE', 'Invalid Grind chunk.')
    }
    if (offset === 0 && this.active?.key !== key) {
      this.clear()
      const timer = setTimeout(() => { this.active = undefined }, 60_000).unref()
      this.active = { registration, key, offset: 0, chunks: [], timer }
    }
    const current = this.active
    if (!current || current.key !== key || offset !== current.offset) {
      throw new RpcError('INVALID_MESSAGE', 'Unexpected Grind chunk.')
    }
    current.chunks.push(bytes)
    current.offset += bytes.length
    if (current.offset < size) {
      current.timer.refresh()
      return undefined
    }
    this.clear()
    return current.chunks
  }
}
