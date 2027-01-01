import { Buffer } from 'node:buffer'
import type { SafeLogger } from '../../logging.js'
import {
  AcpHistoryAccumulator,
  ACP_HISTORY_LOAD_TIMEOUT_MS,
  ACP_HISTORY_MAX_RAW_BYTES,
  ACP_HISTORY_MAX_RAW_UPDATES,
  acpHistoryLimitsForBackend,
  type AcpTurnOutcome,
} from '../history-events.js'
import type { CursorAcpInbound } from './cursor-process.js'

const DEFAULT_PREWARM_IDLE_TTL_MS = 60_000
const DEFAULT_MAX_RETIRING_READERS = 2

export interface AcpHistoryReaderClient {
  start(): Promise<void>
  isReady(): boolean
  call(method: string, params: unknown, timeoutMs?: number): Promise<unknown>
  respond(id: string | number, result: unknown): Promise<void>
  respondError(id: string | number, code: number, message: string): Promise<void>
  onInbound(handler: (message: CursorAcpInbound) => void): () => void
  onUnavailable(handler: (code: string) => void): () => void
  close(): Promise<void>
}

export interface AcpHistoryLoadedContext<TClient extends AcpHistoryReaderClient> {
  reader: TClient
  result: unknown
  sessionId: string
  signal?: AbortSignal
}

export interface AcpHistoryReadHooks<TClient extends AcpHistoryReaderClient> {
  onUpdate?: (message: CursorAcpInbound) => void
  onLoaded?: (context: AcpHistoryLoadedContext<TClient>) => Promise<void> | void
}

export interface AcpHistoryReaderPoolOptions<TClient extends AcpHistoryReaderClient> {
  backend: () => string
  label: () => string
  logger?: SafeLogger
  createClient: () => TClient
  isClosed: () => boolean
  canPrewarm: () => boolean
  createClosedError: () => Error
  createBusyError: () => Error
  createTooLargeError: () => Error
  createInvalidSessionError: () => Error
  createFilter?: () => (message: CursorAcpInbound) => boolean
  resolveOutcome?: (sessionId: string, key: string) => AcpTurnOutcome | undefined
  awaitCloseOnReturn?: () => boolean
  onLoadConfirmed?: (context: AcpHistoryLoadedContext<TClient>) => void
  onLoaded?: (context: AcpHistoryLoadedContext<TClient>) => Promise<void> | void
  onError?: (error: unknown) => void
  onReaderCleanup?: (client: TClient) => void
  idleTtlMs?: number
  maxRetiring?: number
}

interface PrewarmedReaderEntry<TClient extends AcpHistoryReaderClient> {
  client: TClient
  ready: Promise<boolean>
  timer: ReturnType<typeof setTimeout>
  unavailable: boolean
}

/**
 * Composable single-slot history reader pool shared by ACP process adapters.
 * Manages warm idle reader prewarming/TTL expiry, bounded reader retirement,
 * permission request cancellation, session ID validation, and bounded replay folding.
 */
export class AcpHistoryReaderPool<TClient extends AcpHistoryReaderClient> {
  private busy = false
  private activeStop?: () => Promise<void>
  private prewarmed?: PrewarmedReaderEntry<TClient>
  private readonly retiringStops = new Set<Promise<void>>()
  private readonly idleTtlMs: number
  private readonly maxRetiring: number

  constructor(private readonly options: AcpHistoryReaderPoolOptions<TClient>) {
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_PREWARM_IDLE_TTL_MS
    this.maxRetiring = options.maxRetiring ?? DEFAULT_MAX_RETIRING_READERS
  }

  /** Keeps at most one warm idle history reader ready for the next `read()` call. */
  prewarm(): void {
    if (
      this.options.isClosed()
      || !this.options.canPrewarm()
      || this.prewarmed !== undefined
      || this.retiringStops.size >= this.maxRetiring
    ) {
      return
    }
    const client = this.options.createClient()
    const timer = setTimeout(() => {
      if (this.prewarmed === entry) this.discardPrewarmed()
    }, this.idleTtlMs)
    timer.unref?.()
    const entry: PrewarmedReaderEntry<TClient> = {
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

  stopActive(): Promise<void> {
    return this.activeStop?.() ?? Promise.resolve()
  }

  /** Run an operation holding the single history-read exclusion slot (e.g. live history replay). */
  async runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    if (this.busy) throw this.options.createBusyError()
    this.busy = true
    try {
      return await operation()
    } finally {
      this.busy = false
    }
  }

  async read(
    sessionId: string,
    cwd: string,
    signal?: AbortSignal,
    beforeSeq?: number,
    hooks?: AcpHistoryReadHooks<TClient>,
  ): Promise<unknown[]> {
    signal?.throwIfAborted()
    if (this.options.isClosed()) throw this.options.createClosedError()
    if (this.busy) throw this.options.createBusyError()
    this.busy = true
    let currentStop: (() => Promise<void>) | undefined
    const makeStop = (target: TClient) => {
      let stopping: Promise<void> | undefined
      return () => stopping ??= target.close()
    }
    const onAbort = () => { void currentStop?.().catch(() => undefined) }
    this.activeStop = () => currentStop?.() ?? Promise.resolve()
    const backend = this.options.backend()
    const resolveOutcome = this.options.resolveOutcome
    const accumulator = new AcpHistoryAccumulator(
      sessionId,
      backend,
      acpHistoryLimitsForBackend(backend),
      beforeSeq,
      resolveOutcome ? key => resolveOutcome(sessionId, key) : undefined,
    )
    const shouldKeep = this.options.createFilter?.() ?? (() => true)
    let rawBytes = 0
    let rawCount = 0
    let overflow = false
    let client: TClient | undefined
    let unsubscribe: (() => void) | undefined
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      while (this.retiringStops.size >= this.maxRetiring) {
        await Promise.race(this.retiringStops)
        signal?.throwIfAborted()
        if (this.options.isClosed()) throw this.options.createClosedError()
      }
      const claimed = this.claimPrewarmed()
      if (claimed) {
        currentStop = makeStop(claimed.client)
        const ok = await claimed.ready
        signal?.throwIfAborted()
        if (this.options.isClosed()) throw this.options.createClosedError()
        if (ok && !claimed.unavailable && claimed.client.isReady()) {
          client = claimed.client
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
        if (this.options.isClosed()) throw this.options.createClosedError()
        client = fresh
      }
      const reader = client
      const stopReader = currentStop!
      unsubscribe = reader.onInbound(message => {
        // A history reader has no authority to run tools or wait for user approval.
        if (message.kind === 'request') {
          void (message.method === 'session/request_permission'
            ? reader.respond(message.id, { outcome: { outcome: 'cancelled' } })
            : reader.respondError(message.id, -32601, 'History reader does not support requests.')
          ).catch(() => undefined)
          return
        }
        if (
          message.method !== 'session/update'
          || (message.params as { sessionId?: string } | null)?.sessionId !== sessionId
          || overflow
        ) {
          return
        }
        rawCount++
        rawBytes += Buffer.byteLength(JSON.stringify(message))
        if (
          rawBytes > ACP_HISTORY_MAX_RAW_BYTES
          || rawCount > ACP_HISTORY_MAX_RAW_UPDATES
          || (shouldKeep(message) && !accumulator.push(message))
        ) {
          overflow = true
          void stopReader().catch(() => undefined)
        } else {
          hooks?.onUpdate?.(message)
        }
      })
      const result = await reader.call('session/load', { sessionId, cwd, mcpServers: [] }, ACP_HISTORY_LOAD_TIMEOUT_MS)
      signal?.throwIfAborted()
      if (this.options.isClosed()) throw this.options.createClosedError()
      const loadedId = (result as { sessionId?: unknown } | null)?.sessionId
      if (loadedId !== undefined && loadedId !== sessionId) {
        throw this.options.createInvalidSessionError()
      }
      const context: AcpHistoryLoadedContext<TClient> = { reader, result, sessionId, signal }
      this.options.onLoadConfirmed?.(context)
      if (overflow) throw this.options.createTooLargeError()
      const folded = accumulator.finish()
      if (folded.overflow) throw this.options.createTooLargeError()
      await this.options.onLoaded?.(context)
      await hooks?.onLoaded?.(context)
      signal?.throwIfAborted()
      if (folded.truncated) {
        this.options.logger?.info(`${this.options.label()} history truncated to recent turns within transfer budget`, {
          retainedEvents: folded.events.length,
        })
      }
      return folded.events
    } catch (error) {
      this.options.onError?.(error)
      signal?.throwIfAborted()
      if (overflow) throw this.options.createTooLargeError()
      throw error
    } finally {
      signal?.removeEventListener('abort', onAbort)
      unsubscribe?.()
      if (client) this.options.onReaderCleanup?.(client)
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

  async close(): Promise<void> {
    this.discardPrewarmed()
    await Promise.all([this.activeStop?.(), ...this.retiringStops])
  }

  private claimPrewarmed(): PrewarmedReaderEntry<TClient> | undefined {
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
