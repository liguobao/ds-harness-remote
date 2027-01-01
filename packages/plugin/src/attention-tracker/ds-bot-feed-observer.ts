import type { PluginRouteCallResult } from '@ds-harness-remote/protocol'
import type { SafeLogger } from '../logging.js'
import type { LocalTypertGateway } from '../typert-gateway-contract.js'
import {
  CancellableBackoff,
  TERMINAL_OBSERVER_ERROR_CODES,
  isRecord,
  unwrapDsBotEnvelope,
  type AttentionObservationReason,
  type AttentionObservationState,
  type AttentionObserverSnapshot,
} from './helpers.js'

interface DsBotFeedObserverHost {
  isClosed: () => boolean
  now: () => number
  observerBackoffMs: readonly number[]
  logger?: SafeLogger
  observeBotResponse: (
    route: string,
    body: { endpoint: string; payload?: Record<string, unknown> | null },
    result: PluginRouteCallResult,
  ) => void
  onTaskStarted: () => void
  onTaskFinished: (gateway: LocalTypertGateway) => void
}

interface DsBotAttemptOutcome {
  terminal: boolean
  attempt: number
}

export class DsBotFeedObserver {
  private started = false
  private controller?: AbortController
  private iterator?: AsyncIterator<unknown>
  private task?: Promise<void>
  private readonly backoff = new CancellableBackoff()
  private stateSyncTimer?: ReturnType<typeof setTimeout>
  private stateSyncInFlight = false
  private stateSyncPendingFull = false
  private stateSyncPendingLive = false
  private stateRevision: number | undefined
  private stateLiveKey: string | undefined
  private observationState: AttentionObservationState = 'unavailable'
  private observationReason: AttentionObservationReason | undefined = 'not_started'
  private passiveSubscription = false
  private lastSyncedAt: number | undefined

  constructor(private readonly host: DsBotFeedObserverHost) {}

  observability(): AttentionObserverSnapshot {
    return {
      observation: this.observationState,
      passiveSubscription: this.passiveSubscription,
      ...(this.observationReason === undefined ? {} : { reason: this.observationReason }),
      ...(this.lastSyncedAt === undefined ? {} : { syncedAt: this.lastSyncedAt }),
    }
  }

  markUnavailable(reason: AttentionObservationReason): void {
    this.observationState = 'unavailable'
    this.passiveSubscription = false
    this.observationReason = reason
  }

  isStarted(): boolean {
    return this.started
  }

  start(observerGateway: LocalTypertGateway): void {
    if (this.host.isClosed() || this.started) return
    this.started = true
    this.observationState = 'connecting'
    this.passiveSubscription = true
    this.observationReason = 'awaiting_baseline'
    this.host.onTaskStarted()
    this.task = this.runDsBotObserver(observerGateway).finally(() => {
      if (this.task !== undefined) this.task = undefined
      this.host.onTaskFinished(observerGateway)
    })
  }

  cancelTimersAndWakes(): void {
    this.backoff.cancel()
    if (this.stateSyncTimer !== undefined) {
      clearTimeout(this.stateSyncTimer)
      this.stateSyncTimer = undefined
    }
  }

  detachLifecycle(): {
    controller?: AbortController
    iterator?: AsyncIterator<unknown>
    task?: Promise<void>
  } {
    const lifecycle = {
      controller: this.controller,
      iterator: this.iterator,
      task: this.task,
    }
    this.controller = undefined
    this.iterator = undefined
    this.task = undefined
    return lifecycle
  }

  clearState(): void {
    this.stateRevision = undefined
    this.stateLiveKey = undefined
    this.stateSyncInFlight = false
    this.stateSyncPendingFull = false
    this.stateSyncPendingLive = false
    this.markUnavailable('closed')
  }

  private async runDsBotObserver(gateway: LocalTypertGateway): Promise<void> {
    let attempt = 0
    while (!this.host.isClosed()) {
      const outcome = await this.runDsBotObserverAttempt(gateway, attempt)
      attempt = outcome.attempt
      if (this.host.isClosed()) break
      if (outcome.terminal) {
        this.markUnavailable('terminal_error')
        break
      }
      this.observationState = 'connecting'
      this.passiveSubscription = true
      this.observationReason = 'reconnecting'
      const delayMs = this.host.observerBackoffMs[Math.min(attempt, this.host.observerBackoffMs.length - 1)] ?? 60_000
      attempt += 1
      await this.backoff.wait(delayMs, this.host.isClosed)
    }
  }

  private async runDsBotObserverAttempt(
    gateway: LocalTypertGateway,
    initialAttempt: number,
  ): Promise<DsBotAttemptOutcome> {
    const controller = new AbortController()
    this.controller = controller
    let iterator: AsyncIterator<unknown> | undefined
    let attempt = initialAttempt
    let terminal = false
    try {
      const helloReady = await this.probeDsBotHello(gateway, controller, attempt)
      if (!helloReady || this.host.isClosed() || controller.signal.aborted) {
        return { terminal: !helloReady, attempt }
      }
      const stream = await gateway.open('dsBot/feed', { args: {} }, controller.signal)
      if (this.host.isClosed() || controller.signal.aborted) {
        return { terminal: false, attempt }
      }
      iterator = stream[Symbol.asyncIterator]()
      this.iterator = iterator
      this.scheduleBotStateSync(gateway, true)
      attempt = await this.consumeDsBotFeedStream(gateway, controller, iterator, attempt)
    } catch (error) {
      if (!this.host.isClosed() && !controller.signal.aborted) {
        const failure = gateway.failure(error)
        this.host.logger?.debug('ds-bot attention feed observer degraded', {
          code: failure.code,
          attempt,
        })
        terminal = this.isTerminalDsBotError(failure.code, attempt)
      }
    } finally {
      if (this.iterator === iterator) this.iterator = undefined
      if (this.controller === controller) this.controller = undefined
      controller.abort()
      await iterator?.return?.().catch(() => undefined)
    }
    return { terminal, attempt }
  }

  private async probeDsBotHello(
    gateway: LocalTypertGateway,
    controller: AbortController,
    attempt: number,
  ): Promise<boolean> {
    // Probe hello before opening dsBot/feed so Hosts without DS-Bot v0.4 do not open redundant streams.
    const helloRpc = await gateway.dispatch('dsBot/call', {
      args: { endpoint: 'hello', payload: { api: [1] } },
    }, controller.signal)
    if (this.host.isClosed() || controller.signal.aborted) return true
    if (!isRecord(helloRpc) || helloRpc.ok !== true) {
      const code = extractRpcErrorCode(helloRpc)
      if (code === undefined || this.isTerminalDsBotError(code, attempt)) {
        return false
      }
      throw Object.assign(new Error('dsBot/call hello failed'), { code })
    }
    const helloEnvelope = unwrapDsBotEnvelope(helloRpc.value)
    return isRecord(helloEnvelope) && helloEnvelope.ok === true && isRecord(helloEnvelope.value)
  }

  private async consumeDsBotFeedStream(
    gateway: LocalTypertGateway,
    controller: AbortController,
    iterator: AsyncIterator<unknown>,
    initialAttempt: number,
  ): Promise<number> {
    let attempt = initialAttempt
    while (!this.host.isClosed() && !controller.signal.aborted) {
      const next = await iterator.next()
      if (next.done || this.host.isClosed() || controller.signal.aborted) break
      attempt = 0
      this.handleDsBotFeedFrame(gateway, next.value)
    }
    return attempt
  }

  private isTerminalDsBotError(code: string, attempt: number): boolean {
    if (code === 'gateway/invocation-unavailable' || code === 'gateway/service-unavailable') {
      return attempt >= this.host.observerBackoffMs.length
    }
    return TERMINAL_OBSERVER_ERROR_CODES.has(code)
  }

  private handleDsBotFeedFrame(gateway: LocalTypertGateway, frame: unknown): void {
    if (!isRecord(frame) || typeof frame.event !== 'string') return
    const { event, data } = frame
    if (event === 'hello' || event === 'state' || event === 'revision') {
      this.scheduleBotStateSync(gateway, true)
      return
    }
    if (event === 'live') {
      this.scheduleBotStateSync(gateway, false)
      return
    }
    if (event === 'notice' && isRecord(data)) {
      this.host.observeBotResponse(
        'api/bot',
        { endpoint: 'notices', payload: {} },
        { status: 200, json: { ok: true, value: { notices: [data] } } },
      )
    }
  }

  private scheduleBotStateSync(gateway: LocalTypertGateway, forceFull: boolean): void {
    if (this.host.isClosed()) return
    if (forceFull) this.stateSyncPendingFull = true
    else this.stateSyncPendingLive = true
    if (this.stateSyncTimer !== undefined) return
    this.stateSyncTimer = setTimeout(() => {
      this.stateSyncTimer = undefined
      void this.syncBotStateFromRpc(gateway)
    }, 150)
    this.stateSyncTimer.unref?.()
  }

  private buildBotStateSyncPayload(): Record<string, unknown> {
    const wantFull = this.stateSyncPendingFull
      || this.stateRevision === undefined
      || this.stateLiveKey === undefined
    this.stateSyncPendingFull = false
    this.stateSyncPendingLive = false
    return wantFull
      ? { avatars: 'ref' }
      : { since: this.stateRevision, live: this.stateLiveKey, avatars: 'ref' }
  }

  private applyBotStateRpcResult(payload: Record<string, unknown>, rpcResult: unknown): void {
    if (this.host.isClosed() || !isRecord(rpcResult) || rpcResult.ok !== true) return
    const envelope = unwrapDsBotEnvelope(rpcResult.value)
    if (!isRecord(envelope) || envelope.ok !== true || !isRecord(envelope.value)) return
    if (typeof envelope.value.revision === 'number') this.stateRevision = envelope.value.revision
    if (typeof envelope.value.liveKey === 'string') this.stateLiveKey = envelope.value.liveKey
    this.observationState = 'live'
    this.passiveSubscription = true
    this.observationReason = undefined
    this.lastSyncedAt = Math.max(0, Math.floor(this.host.now()))
    this.host.observeBotResponse(
      'api/bot',
      { endpoint: 'state', payload },
      { status: 200, json: envelope },
    )
  }

  private async syncBotStateFromRpc(gateway: LocalTypertGateway): Promise<void> {
    if (this.host.isClosed() || this.stateSyncInFlight) return
    this.stateSyncInFlight = true
    const payload = this.buildBotStateSyncPayload()
    try {
      const rpcResult = await gateway.dispatch('dsBot/call', {
        args: { endpoint: 'state', payload },
      }, this.controller?.signal ?? AbortSignal.timeout(15_000))
      this.applyBotStateRpcResult(payload, rpcResult)
    } catch {
      // Transient local sync errors recover on subsequent feed events or reconnect.
    } finally {
      this.stateSyncInFlight = false
      if (!this.host.isClosed() && (this.stateSyncPendingFull || this.stateSyncPendingLive)) {
        this.scheduleBotStateSync(gateway, this.stateSyncPendingFull)
      }
    }
  }
}

function extractRpcErrorCode(rpcResult: unknown): string | undefined {
  if (!isRecord(rpcResult) || !isRecord(rpcResult.error)) return undefined
  return typeof rpcResult.error.code === 'string' ? rpcResult.error.code : undefined
}
