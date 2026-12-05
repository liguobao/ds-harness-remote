/**
 * Host side: resolve what this machine lends, and re-drive an
 * approved borrower request through the local `ctx.llm` service.
 *
 * The Host is the only side that ever touches provider credentials. A borrower
 * request carries model identity and messages only; everything else (endpoint,
 * API key, retry policy, reasoning defaults) stays local to this process.
 */
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SafeLogger } from '../logging.js'
import { RpcError } from '../safe-error.js'
import {
  chunkRequestSchema,
  closeRequestSchema,
  attachRequestSchema,
  listRequestSchema,
  openRequestSchema,
  sharedModelSchema,
  MODEL_SHARE_FAILURE_CODES,
  MODEL_SHARE_FAILURE_LIMITS,
  type ChunkBatch,
  type LendingPolicyView,
  type ModelShareFailure,
  type ModelShareMethod,
  type OpenRequest,
  type SharedModel,
} from './protocol.js'
import type { HostLendingPolicy, ModelShareStoreFile } from './settings-store.js'

/** Minimal shape of the `ctx.llm` service this module depends on. */
export interface LlmLike {
  listProviders(): ReadonlyArray<{ id: string; name?: string; models?: number }>
  listModels(provider: string): Promise<ReadonlyArray<LlmModelLike>>
  resolveModelInfo(provider: string, model: string): Promise<LlmModelLike>
  stream(options: Record<string, unknown>): AsyncIterable<StreamChunk>
}

export interface LlmModelLike {
  provider?: string
  id: string
  name?: string
  /**
   * The runtime's `LlmResolvedModelInfo` nests capacity as
   * `context.contextWindow` and the output cap as `defaultMaxTokens`; the
   * flat shapes here are tolerated too so direct-catalog entries (which do
   * carry flat fields) keep working.
   */
  contextWindow?: number
  maxTokens?: number
  context?: { contextWindow?: number }
  defaultMaxTokens?: number
  reasoning?: { efforts?: ReadonlyArray<{ id: string }> }
  inputModalities?: ReadonlyArray<'text' | 'image'>
}

/** One chunk queue per active borrower stream. */
interface ActiveStream {
  streamId: string
  deviceId: string
  /** The model this stream is consuming, so a policy change can re-check it. */
  route: { provider: string; model: string }
  chunks: StreamChunk[]
  bufferedBytes: number
  finished?: { reason: string; failure?: ModelShareFailure }
  abort: AbortController
  lease?: ReturnType<typeof setTimeout>
  /** Resolves waiters when a chunk arrives or the stream ends. */
  notify: (() => void)[]
  startedAt: number
}

/** The slice of the attachment store this module needs. */
export interface ModelShareAttachmentStore {
  saveImage(input: { data: Uint8Array; mediaType: string; name?: string }): Promise<{ attachmentId: unknown }>
}

const ROUTE_SEPARATOR = '::'
const MAX_BUFFERED_BYTES = 512 * 1024
const MAX_BUFFERED_CHUNKS = 512
const MAX_RETAINED_STREAMS = 32
const STREAM_IDLE_MS = 60_000
/**
 * Attachment intake budget, mirroring the shape AGY's private image cache uses
 * (`AGENTS.md` write exception 3): a per-file cap, a total-bytes cap and a
 * time-based sweep. A per-call size limit alone would not bound what an
 * authenticated peer can accumulate over many calls.
 */
const MAX_ATTACH_FILES = 4
const MAX_ATTACH_TOTAL_BYTES = 64 * 1024 * 1024
const ATTACH_RETENTION_MS = 24 * 60 * 60 * 1000

/**
 * Forward what the local provider reported.
 *
 * A borrowed call should fail the same way a local one does, so the borrower
 * sees the provider's own code and message rather than a shared-feature
 * classification that hides the real cause. The optional fields matter as much
 * as the code: `offloadImages` lets DSH offload retained images and retry,
 * `providerRetryAfterMs` drives backoff, and `status`/`requestId` are
 * diagnostics. Only shape is normalised; the values are copied through
 * unchanged, and nothing here logs them.
 */
function providerFailure(value: unknown): ModelShareFailure {
  const outer = value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
  const nested = outer.failure !== null && typeof outer.failure === 'object' ? outer.failure as Record<string, unknown> : outer
  const pick = <T>(key: string, guard: (candidate: unknown) => candidate is T): T | undefined => {
    const candidate = nested[key] ?? outer[key]
    return guard(candidate) ? candidate : undefined
  }
  const isText = (candidate: unknown): candidate is string => typeof candidate === 'string' && candidate !== ''
  const isStatus = (candidate: unknown): candidate is number => typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 100 && candidate <= 599
  const isPositive = (candidate: unknown): candidate is number => typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0
  const isCount = (candidate: unknown): candidate is number => typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate > 0
  /**
   * Apply the protocol's length bounds here, not only in the schema.
   *
   * The wire contract caps these strings; if the sender forwards a longer value
   * the borrower's response parse fails and the whole stream surfaces as a
   * transport error. Truncating keeps the useful prefix and stays parseable.
   */
  const text = (key: string, limit: number): string | undefined => {
    const value = pick(key, isText)
    return value === undefined ? undefined : value.slice(0, limit)
  }

  const code = text('code', MODEL_SHARE_FAILURE_LIMITS.code) ?? MODEL_SHARE_FAILURE_CODES.FAILED
  const message = text('message', MODEL_SHARE_FAILURE_LIMITS.message) ?? code
  const status = pick('status', isStatus)
  const providerRetryAfterMs = pick('providerRetryAfterMs', isPositive)
  const requestId = text('requestId', MODEL_SHARE_FAILURE_LIMITS.requestId)
  const offloadImages = pick('offloadImages', isCount)
  return {
    code,
    message,
    ...(status === undefined ? {} : { status }),
    ...(providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs }),
    ...(requestId === undefined ? {} : { requestId }),
    ...(offloadImages === undefined ? {} : { offloadImages }),
  }
}

/**
 * Turn an escaped throw into a provider failure.
 *
 * The LLM service may reject instead of emitting a `finish` chunk; the fields
 * it carried are what the caller needs, so they are preserved rather than
 * collapsed into one generic reason.
 */
function thrownProviderFailure(error: unknown): ModelShareFailure {
  const record = error !== null && typeof error === 'object' ? error as Record<string, unknown> : {}
  const failure = record.failure !== null && typeof record.failure === 'object'
    ? record.failure as Record<string, unknown>
    : undefined
  // Prefer a structured `failure` snapshot on the error, then the error itself.
  const merged = failure === undefined
    ? error
    : { ...record, ...failure, message: error instanceof Error ? error.message : record.message }
  return providerFailure(merged)
}

export function routeKey(provider: string, model: string): string {
  return `${provider}${ROUTE_SEPARATOR}${model}`
}

export function parseRouteKey(key: string): { provider: string; model: string } | undefined {
  const index = key.indexOf(ROUTE_SEPARATOR)
  if (index <= 0) return undefined
  const provider = key.slice(0, index)
  const model = key.slice(index + ROUTE_SEPARATOR.length)
  if (provider === '' || model === '') return undefined
  return { provider, model }
}

/**
 * Decide whether `provider/model` is shared.
 *
 * Access is not per-device: the plugin's host-control switch is the authority
 * for "this machine may be controlled", and the authenticated peer plus account
 * membership is the outer transport gate. Lending therefore only asks whether
 * the master switch is on and whether this route is in the shared set.
 */
export function grantAllows(policy: HostLendingPolicy, provider: string, model: string): boolean {
  if (!policy.enabled) return false
  return policy.models.includes(`${provider}::${model}`) || policy.models.includes(`${provider}::*`)
}

/** Model routes shared by this Host. */
export function allowedRoutes(policy: HostLendingPolicy): Set<string> {
  return policy.enabled ? new Set(policy.models) : new Set<string>()
}

export class ModelShareHost {
  private readonly streams = new Map<string, ActiveStream>()
  private readonly pending = new Map<string, { deviceId: string; abort: AbortController }>()
  /**
   * Attachments this connection copied in, newest last.
   *
   * Kept per Host instance (one authenticated connection) so the budget and the
   * 24h sweep are bounded by what this peer actually pushed, and cleared with
   * the connection: a write accepted here must not outlive the relationship
   * that justified it.
   */
  private readonly attachedImages = new Map<string, { bytes: number; at: number }>()

  constructor(
    private readonly llm: LlmLike,
    private readonly store: ModelShareStoreFile,
    private readonly logger?: SafeLogger,
    /**
     * Authenticated peer device id for this connection. Bound at construction
     * so no RPC parameter can ever select a different borrower identity.
     */
    private readonly deviceId: string = '',
    private readonly concurrency: { active: number; retained?: number; pending?: number } = { active: 0 },
    /**
     * The plugin's host-control switch (`hostControl.enabled`): "this machine
     * may be controlled from a remote device". Read live on every call so the
     * setting takes effect without a restart, and consulted by both `list` and
     * `open`: a device that may not be controlled must not consume this
     * machine's models, and hiding them from the catalog without enforcing it
     * at open time would only be cosmetic.
     */
    private readonly controlAllowed: () => boolean = () => true,
    /**
     * This machine's attachment store, used to accept an image a borrower needs
     * the Host to hold.
     *
     * The user-facing upload route cannot serve this: it resolves an *Agent* for
     * the supplied session id, and a borrowed call has no session here, so every
     * image would be rejected. Storing directly is the only way to mint a
     * reference this Host can later resolve in `ctx.llm.stream()`.
     */
    private readonly attachments?: ModelShareAttachmentStore,
  ) {}

  /**
   * `model.share.attach` — store one image on this machine and return its
   * reference.
   *
   * Image attachment ids are handles into one machine's storage, so a borrower
   * cannot cite its own copy in a request this Host executes. The bytes are
   * copied here and the borrower rewrites the message to cite the returned
   * reference.
   *
   * This accepts writes, so it is gated exactly like lending itself and adds no
   * path of its own: the host-control switch must allow remote control *and*
   * sharing must be on with at least one shared model, otherwise a peer could
   * use this machine as image storage without ever borrowing a model. One image
   * per call, bounded by the protocol limit, so a peer cannot stream unbounded
   * data in.
   */
  async attach(params: unknown): Promise<{ image: { attachmentId: string } }> {
    if (!this.lendingAllowed()) {
      throw new RpcError('PERMISSION_DENIED', 'This device does not allow remote control, so it accepts no shared attachments.')
    }
    const store = this.attachments
    if (store === undefined) throw new RpcError('FEATURE_NOT_SUPPORTED', 'This Host cannot store borrowed images.')
    // Follows the lending policy, not just the control switch: images only
    // travel to serve a borrowed model call.
    const { host } = await this.store.read()
    if (!host.enabled || host.models.length === 0) {
      throw new RpcError('PERMISSION_DENIED', 'This Host is not sharing any models, so it accepts no shared attachments.')
    }
    const request = attachRequestSchema.parse(params)
    const data = Buffer.from(request.data, 'base64')
    if (data.byteLength === 0) throw new RpcError('INVALID_MESSAGE', 'The image is empty.')

    // Bound what this peer accumulates, not just what one call carries: the
    // per-call schema limit says nothing about repeated calls.
    this.sweepAttachments()
    if (this.attachedImages.size >= MAX_ATTACH_FILES) {
      throw new RpcError('RATE_LIMITED', 'This Host already holds the maximum number of borrowed images for this connection.', undefined, true)
    }
    let total = 0
    for (const entry of this.attachedImages.values()) total += entry.bytes
    if (total + data.byteLength > MAX_ATTACH_TOTAL_BYTES) {
      throw new RpcError('RATE_LIMITED', 'This Host is holding too many borrowed image bytes for this connection.', undefined, true)
    }

    const ref = await store.saveImage({ data, mediaType: request.mediaType })
    this.attachedImages.set(String(ref.attachmentId), { bytes: data.byteLength, at: Date.now() })
    // Only the id is needed by the borrower; the rest of the reference is the
    // Host's own bookkeeping and stays here.
    this.logger?.info('model-share: attachment stored', { bytes: data.byteLength })
    return { image: { attachmentId: String(ref.attachmentId) } }
  }

  /**
   * Forget intake entries older than the retention window.
   *
   * This drops the bookkeeping, which is what bounds the quota; the stored
   * objects belong to the Host's content-addressed attachment store, which owns
   * its own lifecycle. The point here is that a peer cannot keep a slide of
   * stale entries occupying its budget forever.
   */
  private sweepAttachments(): void {
    const cutoff = Date.now() - ATTACH_RETENTION_MS
    for (const [id, entry] of this.attachedImages) {
      if (entry.at < cutoff) this.attachedImages.delete(id)
    }
  }

  /** Whether remote devices may use this Host's resources at all. */
  private lendingAllowed(): boolean {
    try {
      return this.controlAllowed()
    } catch {
      // An unreadable setting fails closed: never lend while unsure.
      return false
    }
  }

  /**
   * Models this Host lends. Access is gated by the host-control switch rather
   * than by per-device grants; the authenticated peer is the outer gate.
   * Catalog failures degrade to an empty list rather than throwing: a broken
   * local provider must not break the borrower's selector.
   */
  async listShared(_deviceId: string): Promise<LendingPolicyView> {
    // Not controllable → nothing is shared, not even the catalog.
    if (!this.lendingAllowed()) return { enabled: false, models: [] }
    const { host } = await this.store.read()
    if (!host.enabled) return { enabled: false, models: [] }

    // Shared routes. A `provider::*` wildcard expands against the provider's
    // live catalog; exact routes are looked up in the route's own provider.
    const allowed = allowedRoutes(host)
    const wildcardProviders = new Set<string>()
    const exactRoutes = new Set<string>()
    for (const route of allowed) {
      const separator = route.indexOf(ROUTE_SEPARATOR)
      if (separator <= 0) continue
      const provider = route.slice(0, separator)
      const model = route.slice(separator + ROUTE_SEPARATOR.length)
      if (model === '*') wildcardProviders.add(provider)
      else exactRoutes.add(route)
    }

    const models: SharedModel[] = []
    const seen = new Set<string>()
    const emit = async (provider: string, entry: LlmModelLike): Promise<void> => {
      const resolved = await this.safeResolve(provider, entry)
      const id = routeKey(provider, resolved.id)
      if (seen.has(id)) return
      seen.add(id)
      // The runtime nests capacity: `context.contextWindow` wins over a flat
      // `contextWindow`, and `defaultMaxTokens` over a flat `maxTokens`.
      const contextWindow = resolved.context?.contextWindow ?? resolved.contextWindow
      const maxTokens = resolved.defaultMaxTokens ?? resolved.maxTokens
      const parsed = sharedModelSchema.safeParse({
        id,
        provider,
        model: resolved.id,
        name: resolved.name ?? resolved.id,
        ...(contextWindow === undefined ? {} : { contextWindow }),
        ...(maxTokens === undefined ? {} : { maxTokens }),
        ...(resolved.reasoning?.efforts === undefined
          ? {}
          : { reasoningEfforts: resolved.reasoning.efforts.map(effort => effort.id) }),
        ...(resolved.inputModalities === undefined ? {} : { inputModalities: [...resolved.inputModalities] }),
      })
      if (parsed.success) models.push(parsed.data)
    }

    const providers = [...new Set([
      ...wildcardProviders,
      ...Array.from(exactRoutes).map(route => route.slice(0, route.indexOf(ROUTE_SEPARATOR))),
    ])]
    const catalogs = new Map<string, ReadonlyArray<LlmModelLike>>()
    let incomplete = false
    await Promise.all(providers.map(async provider => {
      try {
        catalogs.set(provider, await this.llm.listModels(provider))
      } catch (error: unknown) {
        // A provider catalog that cannot be read right now is *not* the same as
        // a provider with no models. Report the view as incomplete so the
        // borrower keeps its current provider and any stream already running
        // instead of withdrawing and dropping that connection over a transient
        // failure.
        incomplete = true
        this.logger?.warn('model-share: catalog lookup failed', {
          provider,
          reason: error instanceof Error ? error.name : 'unknown',
        })
      }
    }))

    // Wildcards first, so a rule that says "all of provider X" covers every
    // model the provider currently advertises.
    for (const provider of wildcardProviders) {
      for (const entry of catalogs.get(provider) ?? []) await emit(provider, entry)
    }
    for (const route of exactRoutes) {
      const separator = route.indexOf(ROUTE_SEPARATOR)
      const provider = route.slice(0, separator)
      const model = route.slice(separator + ROUTE_SEPARATOR.length)
      const entry = (catalogs.get(provider) ?? []).find(candidate => candidate.id === model)
      if (entry !== undefined) await emit(provider, entry)
    }

    return { enabled: true, models, ...(incomplete ? { incomplete: true } : {}) }
  }

  private async safeResolve(provider: string, entry: LlmModelLike): Promise<LlmModelLike> {
    try {
      return await this.llm.resolveModelInfo(provider, entry.id)
    } catch {
      return entry
    }
  }

  /** `model.share.open` — begin one bridged stream. */
  async open(deviceId: string, params: unknown): Promise<{ streamId: string }> {
    const request: OpenRequest = openRequestSchema.parse(params)
    const route = parseRouteKey(request.modelId)
    if (route === undefined) throw new RpcError('INVALID_MESSAGE', 'The model id is not a shared route key.')

    if (this.streams.has(request.streamId) || this.pending.has(request.streamId)) {
      throw new RpcError('REQUEST_CONFLICT', 'That stream id is already active on this Host.')
    }
    if ((this.concurrency.retained ?? 0) + (this.concurrency.pending ?? 0) >= MAX_RETAINED_STREAMS) {
      throw new RpcError('RATE_LIMITED', 'The lending Host has too many unread streams.', undefined, true)
    }
    const pending = new AbortController()
    this.pending.set(request.streamId, { deviceId, abort: pending })
    this.concurrency.pending = (this.concurrency.pending ?? 0) + 1
    try {
      // Same gate as `listShared`: a device that may not control this machine
      // cannot consume its models either. Checked on every open so revoking
      // control stops new streams immediately.
      if (!this.lendingAllowed()) {
        throw new RpcError('PERMISSION_DENIED', 'This device does not allow remote control, so its models are not lent.')
      }
      const { host } = await this.store.read()
      if (pending.signal.aborted) throw new RpcError('CANCELLED', 'The model sharing request was cancelled.')
      if (!grantAllows(host, route.provider, route.model)) {
        throw new RpcError('PERMISSION_DENIED', 'This model is not shared by the lending Host.')
      }
      if (this.concurrency.active >= host.maxConcurrent) {
        throw new RpcError('RATE_LIMITED', 'The lending Host is at its concurrent stream limit.', undefined, true)
      }
      if ((this.concurrency.retained ?? 0) >= MAX_RETAINED_STREAMS) {
        throw new RpcError('RATE_LIMITED', 'The lending Host has too many unread streams.', undefined, true)
      }

      const abort = new AbortController()
      const active: ActiveStream = {
        streamId: request.streamId,
        deviceId,
        // The route is remembered so a policy change can decide whether *this*
        // stream is still authorized instead of aborting all or nothing.
        route: { provider: route.provider, model: route.model },
        chunks: [],
        bufferedBytes: 0,
        abort,
        notify: [],
        startedAt: Date.now(),
      }
      this.streams.set(request.streamId, active)
      this.concurrency.active += 1
      this.concurrency.retained = (this.concurrency.retained ?? 0) + 1
      this.renewLease(active)

      // The borrower observes errors as a finished stream.
      void this.pump(active, route.provider, route.model, request)
      this.logger?.info('model-share: stream opened', {
        deviceId,
        provider: route.provider,
        model: route.model,
      })
      return { streamId: request.streamId }
    } finally {
      this.pending.delete(request.streamId)
      this.concurrency.pending = Math.max(0, (this.concurrency.pending ?? 0) - 1)
    }
  }

  private async pump(active: ActiveStream, provider: string, model: string, request: OpenRequest): Promise<void> {
    try {
      const options: Record<string, unknown> = {
        provider,
        model,
        messages: request.messages,
        ...(request.system === undefined ? {} : { system: request.system }),
        signal: active.abort.signal,
        ...(request.tools === undefined ? {} : { tools: request.tools }),
        ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
        ...(request.maxTokens === undefined ? {} : { maxTokens: request.maxTokens }),
        ...(request.stop === undefined ? {} : { stop: request.stop }),
        ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }),
      }
      for await (const chunk of this.llm.stream(options)) {
        // One normalised failure per terminal chunk, used for both the chunk
        // the borrower reads and the `finished` summary. Rebuilding the summary
        // from `code`/`message` alone is what previously made the two disagree.
        const forwarded: StreamChunk = chunk.type === 'finish' && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')
          ? {
              type: 'finish',
              reason: {
                kind: chunk.reason.kind,
                // The runtime brands `requestId`; the value crosses the wire as
                // a plain string, so restore the brand at this boundary only.
                failure: providerFailure(chunk.reason.failure) as unknown as typeof chunk.reason.failure,
              },
            }
          : chunk
        const bytes = Buffer.byteLength(JSON.stringify(forwarded), 'utf8')
        if (active.chunks.length >= MAX_BUFFERED_CHUNKS || active.bufferedBytes + bytes > MAX_BUFFERED_BYTES) {
          const failure = { code: MODEL_SHARE_FAILURE_CODES.BUFFER_LIMIT, message: 'The model response exceeded the buffering limit.' }
          active.abort.abort()
          active.chunks.push({ type: 'finish', reason: { kind: 'error', failure } })
          active.finished = { reason: 'error', failure }
          this.wake(active)
          break
        }
        active.chunks.push(forwarded)
        active.bufferedBytes += bytes
        this.wake(active)
        if (forwarded.type === 'finish') {
          active.finished = forwarded.reason.kind === 'error' || forwarded.reason.kind === 'aborted'
            ? {
                reason: forwarded.reason.kind,
                // Same object as the chunk above, so `finished.failure` carries
                // every field the borrower is promised — including the ones DSH
                // acts on (`offloadImages`, `providerRetryAfterMs`).
                failure: forwarded.reason.failure,
              }
            : { reason: forwarded.reason.kind }
          break
        }
      }
      if (active.finished === undefined) active.finished = { reason: 'stop' }
    } catch (error: unknown) {
      // A provider that rejects instead of emitting `finish` reports the same
      // information through the throw; keep its code and message so the
      // borrower sees what a local call would have shown.
      const failure = thrownProviderFailure(error)
      active.finished = {
        reason: 'error',
        failure,
      }
      this.logger?.warn('model-share: stream failed', { streamId: active.streamId, reason: failure.code })
    } finally {
      // The provider call is over, so the concurrent-stream slot it held is
      // free again. This is the only place `active` is returned: `release`
      // only retires a buffered stream, and a cancelled provider that is still
      // winding down must keep holding its slot.
      this.concurrency.active = Math.max(0, this.concurrency.active - 1)
      this.wake(active)
    }
  }

  private wake(active: ActiveStream): void {
    const waiters = active.notify.splice(0, active.notify.length)
    for (const waiter of waiters) waiter()
  }

  private renewLease(active: ActiveStream): void {
    if (active.lease !== undefined) clearTimeout(active.lease)
    active.lease = setTimeout(() => {
      active.abort.abort()
      this.release(active.streamId)
    }, STREAM_IDLE_MS)
    active.lease.unref?.()
  }

  /** `model.share.chunk` — drain whatever the local model produced so far. */
  async drain(deviceId: string, params: unknown): Promise<ChunkBatch> {
    const request = chunkRequestSchema.parse(params)
    const active = this.streams.get(request.streamId)
    if (active === undefined || active.deviceId !== deviceId) {
      // A close/cancel raced the poll; report it as an ended stream instead of
      // a hard error so the borrower's iterator terminates cleanly.
      return { streamId: request.streamId, chunks: [], done: true, finished: { reason: 'cancelled' } }
    }
    this.renewLease(active)

    if (active.chunks.length === 0 && active.finished === undefined && (request.waitMs ?? 0) > 0) {
      await this.waitForChunks(active, request.waitMs ?? 0)
    }

    const chunks = active.chunks.splice(0, active.chunks.length)
    active.bufferedBytes = 0
    const finished = active.finished
    if (finished !== undefined && active.chunks.length === 0) {
      this.release(active.streamId)
    }
    return {
      streamId: request.streamId,
      chunks,
      done: finished !== undefined && chunks.length === 0,
      ...(finished === undefined ? {} : { finished }),
    }
  }

  private waitForChunks(active: ActiveStream, waitMs: number): Promise<void> {
    return new Promise<void>(resolve => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(finish, Math.min(waitMs, 30_000))
      // `unref` keeps the Host process free to exit while a poll is parked.
      ;(timer as { unref?: () => void }).unref?.()
      active.notify.push(finish)
    })
  }

  /** `model.share.close` — cancel and release. Idempotent. */
  async close(deviceId: string, params: unknown): Promise<{ closed: boolean }> {
    const request = closeRequestSchema.parse(params)
    const pending = this.pending.get(request.streamId)
    if (pending?.deviceId === deviceId) pending.abort.abort()
    const active = this.streams.get(request.streamId)
    if (active !== undefined && active.deviceId === deviceId) {
      active.abort.abort()
      this.release(request.streamId)
    }
    return { closed: true }
  }

  /**
   * Retire a stream record: drop it from the map and free its *retained* slot.
   *
   * Two counters exist and they are released independently:
   *
   * - `retained` counts stream records held for the borrower to read, and is
   *   returned here.
   * - `active` counts provider calls still in flight, and is returned by
   *   `pump()`'s `finally` once the underlying call actually exits.
   *
   * They must stay separate: a cancelled call that is still unwinding keeps
   * occupying its `active` slot, so a new request cannot exceed the provider's
   * real concurrency.
   */
  private release(streamId: string): void {
    const active = this.streams.get(streamId)
    if (active === undefined) return
    this.streams.delete(streamId)
    if (active.lease !== undefined) clearTimeout(active.lease)
    this.concurrency.retained = Math.max(0, (this.concurrency.retained ?? 0) - 1)
    this.wake(active)
    this.logger?.info('model-share: stream released', {
      streamId,
      durationMs: Date.now() - active.startedAt,
    })
  }

  /**
   * Revoke every in-flight stream, because sharing was switched off or the
   * ability to be controlled was withdrawn.
   *
   * Streams already running are aborted rather than left to complete: the
   * operator just said this machine must not be used remotely, so continuing to
   * burn its models for a peer would contradict that. The borrower sees a
   * normal `cancelled` finish (via `drain`), not a hang. The *retained* slot is
   * returned here; the *active* slot returns when the aborted provider call
   * exits (`pump`'s `finally`), which is why capacity may stay occupied briefly
   * while the cancellation unwinds.
   */
  revokeAll(): number {
    const streamIds = [...this.streams.keys()]
    for (const streamId of streamIds) {
      const active = this.streams.get(streamId)
      if (active === undefined) continue
      active.abort.abort()
      this.release(streamId)
    }
    for (const pending of this.pending.values()) pending.abort.abort()
    if (streamIds.length > 0) {
      this.logger?.info('model-share: lending revoked, streams aborted', { count: streamIds.length })
    }
    return streamIds.length
  }

  /**
   * Apply a new lending policy to streams that are already running.
   *
   * This is the single entry point for "the policy changed, what happens to
   * open streams?", used by the settings page, the CLI and the store watcher.
   * A stream whose model is no longer authorized is aborted; a stream on a
   * model that is still shared keeps running, so removing one model does not
   * disturb replies using another.
   */
  applyPolicy(policy: HostLendingPolicy): number {
    // Nothing may be shared at all: same outcome as an explicit revocation.
    if (!policy.enabled || policy.models.length === 0) return this.revokeAll()
    let revoked = 0
    for (const [streamId, active] of [...this.streams]) {
      if (grantAllows(policy, active.route.provider, active.route.model)) continue
      active.abort.abort()
      this.release(streamId)
      revoked += 1
    }
    // A pending open has not resolved its grant yet; it re-checks on its own,
    // so only streams that were already bridged are considered here.
    if (revoked > 0) {
      this.logger?.info('model-share: policy change revoked streams', { count: revoked })
    }
    return revoked
  }

  /** Whether any stream is currently bridged (used by the revocation watcher). */
  hasActiveStreams(): boolean {
    return this.streams.size > 0
  }

  /** Current concurrency counters, for tests and diagnostics. */
  concurrencySnapshot(): { active: number; retained: number; pending: number } {
    return {
      active: this.concurrency.active,
      retained: this.concurrency.retained ?? 0,
      pending: this.concurrency.pending ?? 0,
    }
  }

  /** Drop every stream when the connection or the plugin goes away. */
  closeAll(): void {
    for (const pending of this.pending.values()) pending.abort.abort()
    for (const streamId of [...this.streams.keys()]) {
      this.streams.get(streamId)?.abort.abort()
      this.release(streamId)
    }
    // Intake bookkeeping dies with the connection that justified it, so a
    // reconnect starts from a clean budget instead of inheriting a spent one.
    this.attachedImages.clear()
    // This instance is bound to one authenticated connection. Once it closes,
    // the owner must forget it: otherwise every reconnect would add another
    // permanent entry to the registry that later policy passes iterate.
    try {
      this.onClosed?.()
    } catch {
      // A failing hook must not block teardown of the remaining bridges.
    }
  }

  /** Register the hook that unregisters this Host from its owner. */
  setClosedHook(hook: () => void): void {
    this.onClosed = hook
  }
  private onClosed?: () => void

  /**
   * Single entry point used by the Host RPC router. The caller identity is the
   * one bound at construction (the authenticated connection peer), never a
   * client-supplied value.
   */
  async call(method: ModelShareMethod, params: unknown): Promise<unknown> {
    const deviceId = this.deviceId
    switch (method) {
      case 'model.share.list':
        listRequestSchema.parse(params)
        return this.listShared(deviceId)
      case 'model.share.open':
        return this.open(deviceId, params)
      case 'model.share.chunk':
        return this.drain(deviceId, params)
      case 'model.share.close':
        return this.close(deviceId, params)
      case 'model.share.attach':
        return this.attach(params)
      default:
        throw new RpcError('METHOD_NOT_FOUND', 'The requested model-share method does not exist.')
    }
  }
}
