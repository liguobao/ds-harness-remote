export type SerialSendPriority = 'high' | 'normal'

export interface SerialSendOptions {
  maxBytes?: number
  maxCount?: number
  maxConsecutiveHigh?: number
}

interface QueuedSend {
  bytes: number
  send: () => Promise<void>
  resolve: () => void
  reject: (error: unknown) => void
}

const DEFAULT_MAX_BYTES = 8 * 1024 * 1024
const DEFAULT_MAX_COUNT = 256
const DEFAULT_MAX_CONSECUTIVE_HIGH = 8
const CONTROL_RESERVE_BYTES = 8 * 1024
const CONTROL_RESERVE_COUNT = 2

/** Serialize encryption with transmission, bounded even when the transport stalls. */
export class SerialSend {
  private readonly maxBytes: () => number
  private readonly maxCount: number
  private readonly maxConsecutiveHigh: number
  private readonly highQueue: QueuedSend[] = []
  private readonly normalQueue: QueuedSend[] = []
  private bytes = 0
  private count = 0
  private active = false
  private drainScheduled = false
  private consecutiveHigh = 0
  private wakeHead?: () => void

  constructor(config: SerialSendOptions | (() => number) = {}) {
    const options = typeof config === 'function' ? {} : config
    this.maxBytes = typeof config === 'function' ? config : () => options.maxBytes ?? DEFAULT_MAX_BYTES
    this.maxCount = options.maxCount ?? DEFAULT_MAX_COUNT
    this.maxConsecutiveHigh = options.maxConsecutiveHigh ?? DEFAULT_MAX_CONSECUTIVE_HIGH
  }

  private fits(bytes: number): boolean {
    return this.bytes + bytes <= this.maxBytes() && this.count < this.maxCount
  }

  // A directory must leave room for a heartbeat and a rate-limit reply.
  // On an empty queue let run() enforce the hard cap alone, so a full-size
  // head or a single-slot queue never waits for a send that cannot finish.
  private fitsHead(bytes: number): boolean {
    return this.count === 0 || (this.bytes + bytes + CONTROL_RESERVE_BYTES <= this.maxBytes()
      && this.count + 1 + CONTROL_RESERVE_COUNT <= this.maxCount)
  }

  // One upstream FIFO may keep its head in its own bounded budget while this
  // queue drains. Check and admit in one turn, before a competing sender can
  // take the newly released space. Never retry the send callback itself.
  async runWhenAvailable(bytes: number, send: () => Promise<void>, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    if (this.wakeHead || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > this.maxBytes() || this.maxCount < 1) {
      throw new Error('Encrypted send queue exceeds its limit')
    }
    if (this.fitsHead(bytes)) return this.run(bytes, send)
    return new Promise<void>((resolve, reject) => {
      const cancel = () => {
        this.wakeHead = undefined
        reject(signal.reason)
      }
      this.wakeHead = () => {
        if (!this.fitsHead(bytes)) return
        this.wakeHead = undefined
        signal.removeEventListener('abort', cancel)
        resolve(this.run(bytes, send))
      }
      signal.addEventListener('abort', cancel, { once: true })
    })
  }

  async run(bytes: number, send: () => Promise<void>, priority: SerialSendPriority = 'normal'): Promise<void> {
    const safeBytes = Math.max(0, bytes)
    if (!this.fits(safeBytes)) {
      throw new Error('Encrypted send queue exceeds its limit')
    }
    this.bytes += safeBytes
    this.count += 1
    return await new Promise<void>((resolve, reject) => {
      const item: QueuedSend = { bytes: safeBytes, send, resolve, reject }
      if (priority === 'high') this.highQueue.push(item)
      else this.normalQueue.push(item)
      this.scheduleDrain()
    })
  }

  private scheduleDrain(): void {
    if (this.active || this.drainScheduled) return
    if (this.highQueue.length === 0 && this.normalQueue.length === 0) return
    this.drainScheduled = true
    void Promise.resolve().then(() => {
      this.drainScheduled = false
      void this.drain()
    })
  }

  private nextItem(): QueuedSend | undefined {
    if (this.highQueue.length > 0 && this.normalQueue.length === 0) {
      this.consecutiveHigh = 0
      return this.highQueue.shift()
    }
    if (this.highQueue.length > 0 && this.normalQueue.length > 0) {
      if (this.consecutiveHigh < this.maxConsecutiveHigh) {
        this.consecutiveHigh += 1
        return this.highQueue.shift()
      }
      this.consecutiveHigh = 0
      return this.normalQueue.shift()
    }
    if (this.normalQueue.length > 0) {
      this.consecutiveHigh = 0
      return this.normalQueue.shift()
    }
    return undefined
  }

  private async drain(): Promise<void> {
    if (this.active) return
    this.active = true
    try {
      for (;;) {
        const item = this.nextItem()
        if (item === undefined) break
        try {
          await item.send()
          item.resolve()
        } catch (error) {
          item.reject(error)
        } finally {
          this.bytes -= item.bytes
          this.count -= 1
          this.wakeHead?.()
        }
      }
    } finally {
      this.active = false
      if (this.highQueue.length > 0 || this.normalQueue.length > 0) {
        this.scheduleDrain()
      }
    }
  }
}
