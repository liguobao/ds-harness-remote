import { Buffer } from 'node:buffer'
import type { SafeLogger } from '../../logging.js'
import {
  ACP_HISTORY_LOAD_TIMEOUT_MS,
  ACP_HISTORY_MAX_RAW_BYTES,
  ACP_HISTORY_MAX_RAW_UPDATES,
  AcpHistoryAccumulator,
  acpHistoryLimitsForBackend,
} from '../history-events.js'
import type { CursorAcpInbound, CursorAcpInboundHandler } from './cursor-process.js'

export interface HistoryReaderClient {
  start(): Promise<void>
  close(): Promise<void>
  isReady(): boolean
  call(method: string, params: unknown, timeoutMs?: number): Promise<unknown>
  respond(id: string | number, result: unknown): Promise<void>
  respondError(id: string | number, code: number, message: string): Promise<void>
  onInbound(handler: CursorAcpInboundHandler): () => void
  onUnavailable(handler: (code: string) => void): () => void
}

export interface AcpHistoryReaderPoolOptions<TClient extends HistoryReaderClient> {
  readonly backend: () => string
  readonly label: () => string
  readonly logger?: () => SafeLogger | undefined
  readonly isClosed: () => boolean
  readonly isReady: () => boolean
  readonly canPrewarm?: () => boolean
  readonly createClient: () => TClient
  readonly maxRetiringStops: number
  readonly waitAndRewarmWhenRetiring?: boolean
  readonly awaitFailedClaimClose?: boolean
  readonly awaitCloseOnReturn?: () => boolean
  readonly cancelPermissionRequests?: boolean
  readonly createClosedError: (duringLoad?: boolean) => Error
  readonly createBusyError: () => Error
  readonly createOverflowError: () => Error
  readonly createMessageFilter?: () => (message: CursorAcpInbound) => boolean
  readonly onKeptUpdate?: (sessionId: string, message: CursorAcpInbound, replayState: Record<string, unknown>) => void
  readonly validateLoadResult?: (sessionId: string, result: unknown) => void
  readonly onLoaded?: (
    sessionId: string,
    result: unknown,
    reader: TClient,
    replayState: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<void> | void
  readonly onFinallyClient?: (client: TClient) => void
}

interface PrewarmedEntry<TClient extends HistoryReaderClient> {
  client: TClient
  ready: Promise<boolean>
  timer: ReturnType<typeof setTimeout>
  unavailable: boolean
}

/**
 * Manages one warm idle temporary ACP history-reader process and serialized
 * bounded `session/load` replay so history reads never interrupt live turns.
 */
export class AcpHistoryReaderPool<TClient extends HistoryReaderClient> {
  private busy = false
  private activeStop?: () => Promise<void>
  private prewarmed?: PrewarmedEntry<TClient>
  private readonly retiringStops = new Set<Promise<void>>()

  constructor(private readonly options: AcpHistoryReaderPoolOptions<TClient>) {}

  prewarm(): void {
    if (this.options.canPrewarm && !this.options.canPrewarm()) return
    if (this.options.isClosed() || !this.options.isReady() || this.prewarmed !== undefined) return
    if (this.options.waitAndRewarmWhenRetiring) {
      if (this.busy) return
      if (this.retiringStops.size > 0) {
        void Promise.all(this.retiringStops).then(() => this.prewarm())
        return
      }
    } else if (this.retiringStops.size >= this.options.maxRetiringStops) {
      return
    }
    const client = this.options.createClient()
    const timer = setTimeout(() => {
      if (this.prewarmed === entry) this.discardPrewarmed()
    }, 60_000)
    timer.unref?.()
    const entry: PrewarmedEntry<TClient> = {
      client,
      ready: Promise.resolve(false),
      timer,
      unavailable: false,
    }
    client.onUnavailable(() => {
      entry.unavailable = true
      if (this.prewarmed === entry) this.discardPrewarmed()
    })
    entry.ready = client.start().then(
      () => !entry.unavailable && !this.options.isClosed() && client.isReady(),
      () => {
        entry.unavailable = true
        if (this.prewarmed === entry) this.discardPrewarmed()
        return false
      },
    )
    this.prewarmed = entry
  }

  discardPrewarmed(): void {
    const entry = this.claimPrewarmed()
    if (!entry) return
    entry.unavailable = true
    this.retireStop(() => entry.client.close())
  }

  stopActive(): Promise<void> | undefined {
    return this.activeStop?.()
  }

  async closeAll(): Promise<void> {
    this.discardPrewarmed()
    await Promise.all([this.activeStop?.(), ...this.retiringStops])
  }

  async withBusyLock<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted()
    if (this.options.isClosed()) throw this.options.createClosedError(false)
    if (this.busy) throw this.options.createBusyError()
    this.busy = true
    try {
      return await operation()
    } finally {
      this.busy = false
    }
  }

  async read(sessionId: string, cwd: string, signal?: AbortSignal, beforeSeq?: number): Promise<unknown[]> {
    signal?.throwIfAborted()
    if (this.options.isClosed()) throw this.options.createClosedError(false)
    if (this.busy) throw this.options.createBusyError()
    this.busy = true
    let currentStop: (() => Promise<void>) | undefined
    const makeStop = (target: TClient) => {
      let stopping: Promise<void> | undefined
      return () => stopping ??= target.close()
    }
    const onAbort = () => { void currentStop?.().catch(() => undefined) }
    this.activeStop = () => currentStop?.() ?? Promise.resolve()
    signal?.addEventListener('abort', onAbort, { once: true })

    const backend = this.options.backend()
    const accumulator = new AcpHistoryAccumulator(sessionId, backend, acpHistoryLimitsForBackend(backend), beforeSeq)
    const shouldKeep = this.options.createMessageFilter?.()
    const replayState: Record<string, unknown> = {}
    let client: TClient | undefined
    let unsubscribe: (() => void) | undefined
    let rawBytes = 0
    let rawCount = 0
    let overflow = false

    try {
      const waitLimit = this.options.maxRetiringStops
      while (waitLimit === 0 ? this.retiringStops.size > 0 : this.retiringStops.size >= waitLimit) {
        await Promise.race(this.retiringStops)
        signal?.throwIfAborted()
        if (this.options.isClosed()) throw this.options.createClosedError(true)
      }
      const claimed = this.claimPrewarmed()
      if (claimed) {
        currentStop = makeStop(claimed.client)
        const ok = await claimed.ready
        signal?.throwIfAborted()
        if (this.options.isClosed()) throw this.options.createClosedError(true)
        if (ok && !claimed.unavailable && claimed.client.isReady()) {
          client = claimed.client
        } else if (this.options.awaitFailedClaimClose) {
          await currentStop()
          currentStop = undefined
          signal?.throwIfAborted()
          if (this.options.isClosed()) throw this.options.createClosedError(true)
        } else {
          this.retireStop(currentStop)
          currentStop = undefined
        }
      }
      if (!client) {
        const fresh = this.options.createClient()
        currentStop = makeStop(fresh)
        await fresh.start()
        signal?.throwIfAborted()
        if (this.options.isClosed()) throw this.options.createClosedError(true)
        client = fresh
      }
      const reader = client
      const stopReader = currentStop!
      unsubscribe = reader.onInbound(message => {
        // A history reader has no authority to run tools or wait for approval.
        if (message.kind === 'request') {
          void (this.options.cancelPermissionRequests && message.method === 'session/request_permission'
            ? reader.respond(message.id, { outcome: { outcome: 'cancelled' } })
            : reader.respondError(message.id, -32601, 'History reader does not support requests.')).catch(() => undefined)
          return
        }
        if (message.method !== 'session/update'
          || (message.params as { sessionId?: string } | null)?.sessionId !== sessionId
          || overflow) return
        rawCount++
        rawBytes += Buffer.byteLength(JSON.stringify(message))
        const keep = shouldKeep === undefined || shouldKeep(message)
        if (rawBytes > ACP_HISTORY_MAX_RAW_BYTES || rawCount > ACP_HISTORY_MAX_RAW_UPDATES || (keep && !accumulator.push(message))) {
          overflow = true
          void stopReader().catch(() => undefined)
        } else if (keep) {
          this.options.onKeptUpdate?.(sessionId, message, replayState)
        }
      })
      const result = await reader.call('session/load', { sessionId, cwd, mcpServers: [] }, ACP_HISTORY_LOAD_TIMEOUT_MS)
      signal?.throwIfAborted()
      if (this.options.isClosed()) throw this.options.createClosedError(true)
      this.options.validateLoadResult?.(sessionId, result)
      if (overflow) throw this.options.createOverflowError()
      const folded = accumulator.finish()
      if (folded.overflow) throw this.options.createOverflowError()
      await this.options.onLoaded?.(sessionId, result, reader, replayState, signal)
      if (folded.truncated) {
        this.options.logger?.()?.info(`${this.options.label()} history truncated to recent turns within transfer budget`, {
          retainedEvents: folded.events.length,
        })
      }
      return folded.events
    } catch (error) {
      signal?.throwIfAborted()
      if (overflow) throw this.options.createOverflowError()
      throw error
    } finally {
      signal?.removeEventListener('abort', onAbort)
      unsubscribe?.()
      if (client) this.options.onFinallyClient?.(client)
      const stop = currentStop
      try {
        if (stop) {
          if (this.options.awaitCloseOnReturn?.()) {
            await stop()
          } else {
            this.retireStop(stop)
          }
        }
      } finally {
        this.activeStop = undefined
        this.busy = false
      }
    }
  }

  private claimPrewarmed(): PrewarmedEntry<TClient> | undefined {
    const entry = this.prewarmed
    if (!entry) return undefined
    this.prewarmed = undefined
    clearTimeout(entry.timer)
    return entry
  }

  private retireStop(stop: () => Promise<void>): void {
    const promise = stop().catch(() => undefined).finally(() => {
      this.retiringStops.delete(promise)
    })
    this.retiringStops.add(promise)
  }
}
