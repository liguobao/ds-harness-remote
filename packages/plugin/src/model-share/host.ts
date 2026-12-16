/**
 * Host side: resolve what this machine lends, and re-drive an
 * approved borrower request through the local `ctx.llm` service.
 *
 * The Host is the only side that ever touches provider credentials. A borrower
 * request carries model identity and messages only; everything else (endpoint,
 * API key, retry policy, reasoning defaults) stays local to this process.
 */
import { offloadedImageText, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { AttachmentError, type ImageAttachmentRef, type ImageRequestTarget } from '@deepseek-ai/dsh-attachment'
import { base64ToBytes } from '@ds-harness-remote/protocol'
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
  MODEL_SHARE_ATTACH_MAX_TOTAL_BYTES,
  type ChunkBatch,
  type LendingPolicyView,
  type ModelShareFailure,
  type ModelShareMethod,
  type OpenRequest,
  type SharedModel,
} from './protocol.js'
import type { HostLendingPolicy, ModelShareStoreFile } from './settings-store.js'

/** One image buffered in memory for a single borrowed request. */
export interface StagedImage {
  data: Uint8Array
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
  bytes: number
}

/** Request-scoped attachment store passed directly into `GenerateOptions`. */
export interface RequestAttachmentStore {
  readImageRequest(
    ref: { attachmentId: string; mediaType?: string; bytes?: number; width?: number; height?: number },
    target: ImageRequestTarget,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>>
  imageHostPath(ref: { attachmentId: string }): string | undefined
}

/** Shared cross-connection resource budget for one lending Host runtime. */
export interface HostLendingBudget {
  active: number
  retained?: number
  pending?: number
  stagedBytes?: number
}

/** Minimal shape of the `ctx.llm` service this module depends on. */
export interface LlmLike {
  listProviders(): ReadonlyArray<{ id: string; name?: string; models?: number }>
  listModels(provider: string): Promise<ReadonlyArray<LlmModelLike>>
  resolveModelInfo(provider: string, model: string): Promise<LlmModelLike>
  stream(options: Record<string, unknown>): AsyncIterable<StreamChunk>
  /**
   * True only when this LLM runtime passes `options.attachments` directly to
   * provider adapters without consulting the global `ctx.attachments` service
   * or persisting upload-index records. Absent/false fails closed for image calls.
   */
  supportsRequestAttachments?: boolean
  /**
   * In-memory request-image encoder required for shared images,
   * honoring provider `target` dimension and byte limits without touching disk.
   */
  deriveRequestImage?(
    stored: {
      ref: { attachmentId: string; mediaType: string; bytes: number; width: number; height: number; name?: string }
      data: Uint8Array
    },
    target: ImageRequestTarget,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>>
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

interface StagedStream {
  streamId: string
  deviceId: string
  bytes: number
  images: Map<string, StagedImage>
  lease?: ReturnType<typeof setTimeout>
}

interface PendingOpen {
  deviceId: string
  route: { provider: string; model: string }
  abort: AbortController
  reservedPendingSlot: boolean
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
  /** Borrowed-image bytes registered under this stream, for per-call and Host ceilings. */
  bytes: number
  images: Map<string, StagedImage>
  imagesReleased: boolean
}

const ROUTE_SEPARATOR = '::'
const LEGACY_REMOTE_HOST_PROVIDER_ID = 'remote-host'
const MAX_BUFFERED_BYTES = 512 * 1024
const MAX_BUFFERED_CHUNKS = 512
const MAX_RETAINED_STREAMS = 32
const MAX_HOST_STAGED_IMAGE_BYTES = 64 * 1024 * 1024
const STREAM_IDLE_MS = 60_000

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
  const text = (key: string, limit: number): string | undefined => {
    const candidate = pick(key, isText)
    return candidate === undefined ? undefined : candidate.slice(0, limit)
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

function thrownProviderFailure(error: unknown): ModelShareFailure {
  const record = error !== null && typeof error === 'object' ? error as Record<string, unknown> : {}
  const failure = record.failure !== null && typeof record.failure === 'object'
    ? record.failure as Record<string, unknown>
    : undefined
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

/** Decide whether `provider/model` is shared. */
export function grantAllows(policy: HostLendingPolicy, provider: string, model: string): boolean {
  return policy.enabled && policy.models.includes(`${provider}::${model}`)
}

/** Model routes shared by this Host. */
export function allowedRoutes(policy: HostLendingPolicy): Set<string> {
  return new Set(policy.enabled ? policy.models : [])
}

/**
 * Restore Host-native `source.provider` / `source.model` on assistant messages
 * sent by older borrowers (`<= 0.6.11`) that did not unwrap `remote-host`
 * history before `model.share.open`.
 *
 * Fails closed unless `localHostId` is known and `source.model` explicitly
 * starts with `${localHostId}::` followed by a valid `<provider>::<model>`
 * route key: bare routes and other Hosts' prefixes remain under `remote-host`
 * so Host-side `LlmRuntime.forAdapter()` strips their `replayState`.
 *
 * Copy-on-write: returns the input array unchanged when nothing needs
 * rewriting and never mutates frozen input messages.
 */
function restoreLegacyBorrowedSources(
  messages: unknown[],
  localHostId?: string,
): unknown[] {
  if (localHostId === undefined || localHostId === '') return messages
  const hostPrefix = `${localHostId}${ROUTE_SEPARATOR}`
  let rewritten: unknown[] | undefined
  for (const [index, message] of messages.entries()) {
    if (message === null || typeof message !== 'object') {
      rewritten?.push(message)
      continue
    }
    const record = message as Record<string, unknown>
    if (record.role !== 'assistant') {
      rewritten?.push(message)
      continue
    }
    const source = record.source
    if (source === null || typeof source !== 'object') {
      rewritten?.push(message)
      continue
    }
    const src = source as Record<string, unknown>
    if (
      src.kind !== 'model'
      || src.provider !== LEGACY_REMOTE_HOST_PROVIDER_ID
      || typeof src.model !== 'string'
      || !src.model.startsWith(hostPrefix)
    ) {
      rewritten?.push(message)
      continue
    }
    const restored = parseRouteKey(src.model.slice(hostPrefix.length))
    if (restored === undefined) {
      rewritten?.push(message)
      continue
    }
    rewritten ??= messages.slice(0, index)
    rewritten.push({
      ...record,
      source: {
        ...src,
        provider: restored.provider,
        model: restored.model,
      },
    })
  }
  return rewritten ?? messages
}

/** Collect retained (non-offloaded) image attachment ids and replace offloaded image blocks with Host-safe placeholders. */
function inspectAndProjectImages(messages: unknown[]): {
  retainedAttachmentIds: string[]
  projectedMessages: unknown[]
} {
  const retainedAttachmentIds: string[] = []
  let rewritten: unknown[] | undefined
  for (const [messageIndex, message] of messages.entries()) {
    if (message === null || typeof message !== 'object') continue
    const content = (message as { content?: unknown }).content
    if (!Array.isArray(content)) continue
    let nextContent: unknown[] | undefined
    for (const [blockIndex, block] of content.entries()) {
      if (block === null || typeof block !== 'object') {
        nextContent?.push(block)
        continue
      }
      const candidate = block as { type?: unknown; offloaded?: unknown; attachment?: unknown }
      if (candidate.type !== 'image') {
        nextContent?.push(block)
        continue
      }
      if (candidate.offloaded === true) {
        const ref = candidate.attachment
        const placeholderText = ref !== null && typeof ref === 'object' && typeof (ref as { attachmentId?: unknown }).attachmentId === 'string'
          ? offloadedImageText(ref as ImageAttachmentRef, undefined)
          : '[image omitted to fit request image limits. No local normalized image path is available; ask the user to attach it again if needed.]'
        nextContent ??= content.slice(0, blockIndex)
        nextContent.push({ type: 'text', text: placeholderText })
        continue
      }
      const attachmentId = candidate.attachment !== null && typeof candidate.attachment === 'object'
        ? (candidate.attachment as { attachmentId?: unknown }).attachmentId
        : undefined
      if (typeof attachmentId !== 'string' || attachmentId === '') {
        throw new RpcError('INVALID_MESSAGE', 'Image block is missing its attachment reference.')
      }
      retainedAttachmentIds.push(attachmentId)
      nextContent?.push(block)
    }
    if (nextContent !== undefined) {
      rewritten ??= messages.slice(0, messageIndex)
      rewritten.push({ ...(message as object), content: nextContent })
    } else {
      rewritten?.push(message)
    }
  }
  return {
    retainedAttachmentIds,
    projectedMessages: rewritten ?? messages,
  }
}

export class ModelShareHost {
  private readonly streams = new Map<string, ActiveStream>()
  private readonly pending = new Map<string, PendingOpen>()
  private readonly staged = new Map<string, StagedStream>()
  /**
   * Attachments that have parsed but are still awaiting the Host's store read.
   * A close arriving in that window must stop the read's continuation from
   * committing a staged image nobody owns any more.
   */
  private readonly attachIntents = new Map<string, { deviceId: string; abort: AbortController }>()
  private revocationEpoch = 0
  private closed = false

  constructor(
    private readonly llm: LlmLike,
    private readonly store: ModelShareStoreFile,
    private readonly logger?: SafeLogger,
    /** Authenticated peer device id bound at connection setup. */
    private readonly deviceId: string = '',
    private readonly concurrency: HostLendingBudget = { active: 0 },
    private readonly controlAllowed: () => boolean = () => true,
    /** This lending Host's own device id, used to unwrap legacy borrower history. */
    private readonly localHostId?: string,
  ) {}

  /** `model.share.attach` — stage one image in memory for a single request. */
  async attach(deviceId: string, params: unknown): Promise<{ attachmentId: string }> {
    const revokeEpoch = this.revocationEpoch
    if (this.closed || !this.lendingAllowed()) {
      throw new RpcError('PERMISSION_DENIED', 'This device does not allow remote control, so it accepts no shared attachments.')
    }
    this.requireImageSupport()
    const request = attachRequestSchema.parse(params)
    if (this.attachIntents.has(request.streamId)) {
      throw new RpcError('REQUEST_CONFLICT', 'An image upload is already pending for this stream.')
    }
    const intent = { deviceId, abort: new AbortController() }
    this.attachIntents.set(request.streamId, intent)
    try {
      const { host } = await this.store.read()
      if (this.closed || this.revocationEpoch !== revokeEpoch || !this.lendingAllowed()) {
        throw new RpcError('PERMISSION_DENIED', 'This device does not allow remote control, so it accepts no shared attachments.')
      }
      if (intent.abort.signal.aborted) {
        throw new RpcError('CANCELLED', 'The request was cancelled before the image was registered.')
      }
      if (!host.enabled || host.models.length === 0) {
        throw new RpcError('PERMISSION_DENIED', 'This Host is not sharing any models, so it accepts no shared attachments.')
      }
      const data = base64ToBytes(request.data, {
        canonical: true,
        createError: () => new RpcError('INVALID_MESSAGE', 'The image payload is not canonical base64.'),
      })
      if (data.byteLength === 0) throw new RpcError('INVALID_MESSAGE', 'The image is empty.')

      if (this.streams.has(request.streamId) || this.pending.has(request.streamId)) {
        throw new RpcError('REQUEST_CONFLICT', 'Cannot attach images while this stream is active or opening.')
      }
      const staged = this.staged.get(request.streamId)
      if (staged !== undefined && staged.deviceId !== deviceId) {
        throw new RpcError('PERMISSION_DENIED', 'That stream belongs to a different device.')
      }
      if (staged !== undefined && staged.images.has(request.attachmentId)) {
        throw new RpcError('REQUEST_CONFLICT', 'That attachment id is already registered for this stream.')
      }
      if ((staged?.bytes ?? 0) + data.byteLength > MODEL_SHARE_ATTACH_MAX_TOTAL_BYTES) {
        throw new RpcError('RATE_LIMITED', 'This call already carries the maximum borrowed image bytes.', undefined, true)
      }
      if ((this.concurrency.stagedBytes ?? 0) + data.byteLength > MAX_HOST_STAGED_IMAGE_BYTES) {
        throw new RpcError('RATE_LIMITED', 'The lending Host image memory budget is full.', undefined, true)
      }
      if (staged === undefined) {
        if ((this.concurrency.retained ?? 0) + (this.concurrency.pending ?? 0) >= MAX_RETAINED_STREAMS) {
          throw new RpcError('RATE_LIMITED', 'The lending Host has too many staged or unread streams.', undefined, true)
        }
        const created: StagedStream = {
          streamId: request.streamId,
          deviceId,
          bytes: 0,
          images: new Map(),
        }
        this.staged.set(request.streamId, created)
        this.concurrency.retained = (this.concurrency.retained ?? 0) + 1
        this.recordImage(created, request.attachmentId, {
          data,
          mediaType: request.mediaType,
          bytes: data.byteLength,
        })
        this.renewStagedLease(created)
        this.logger?.info('model-share: image registered for stream', { bytes: data.byteLength, total: created.bytes })
        return { attachmentId: request.attachmentId }
      }

      this.recordImage(staged, request.attachmentId, {
        data,
        mediaType: request.mediaType,
        bytes: data.byteLength,
      })
      this.renewStagedLease(staged)
      this.logger?.info('model-share: image registered for stream', { bytes: data.byteLength, total: staged.bytes })
      return { attachmentId: request.attachmentId }
    } finally {
      if (this.attachIntents.get(request.streamId) === intent) this.attachIntents.delete(request.streamId)
    }
  }

  private recordImage(
    target: Pick<StagedStream, 'bytes' | 'images'>,
    attachmentId: string,
    image: StagedImage,
  ): void {
    target.images.set(attachmentId, image)
    target.bytes += image.bytes
    this.concurrency.stagedBytes = (this.concurrency.stagedBytes ?? 0) + image.bytes
  }

  private lendingAllowed(): boolean {
    try {
      return this.controlAllowed()
    } catch {
      return false
    }
  }

  async listShared(_deviceId: string): Promise<LendingPolicyView> {
    if (this.closed || !this.lendingAllowed()) return { enabled: false, models: [] }
    const revokeEpoch = this.revocationEpoch
    const { host } = await this.store.read()
    const exactRoutes = allowedRoutes(host)

    const models: SharedModel[] = []
    const seen = new Set<string>()
    const emit = async (provider: string, entry: LlmModelLike): Promise<void> => {
      const resolved = await this.safeResolve(provider, entry)
      const id = routeKey(provider, resolved.id)
      if (seen.has(id)) return
      seen.add(id)
      const contextWindow = resolved.context?.contextWindow ?? resolved.contextWindow
      const maxTokens = resolved.defaultMaxTokens ?? resolved.maxTokens
      const efforts = resolved.reasoning?.efforts?.map(effort => effort.id).filter(Boolean)
      // A lender rename replaces the model's own name; both are just "the name"
      // to the borrower, which prefixes the device on top.
      const renamed = host.modelNames?.[id]?.trim()
      const parsed = sharedModelSchema.safeParse({
        id,
        provider,
        model: resolved.id,
        name: renamed === undefined || renamed === '' ? resolved.name ?? resolved.id : renamed,
        ...(contextWindow === undefined ? {} : { contextWindow }),
        ...(maxTokens === undefined ? {} : { maxTokens }),
        ...(efforts === undefined || efforts.length === 0 ? {} : { reasoningEfforts: efforts }),
        inputModalities: (resolved.inputModalities ?? ['text']).filter(modality => modality !== 'image' || this.supportsImages()),
      })
      if (parsed.success) models.push(parsed.data)
    }

    const providers = [...new Set([...exactRoutes].map(route => route.slice(0, route.indexOf(ROUTE_SEPARATOR))))]
    const catalogs = new Map<string, ReadonlyArray<LlmModelLike>>()
    let incomplete = false
    await Promise.all(providers.map(async provider => {
      try {
        catalogs.set(provider, await this.llm.listModels(provider))
      } catch (error: unknown) {
        incomplete = true
        this.logger?.warn('model-share: catalog lookup failed', {
          provider,
          reason: error instanceof Error ? error.name : 'unknown',
        })
      }
    }))

    for (const route of exactRoutes) {
      const separator = route.indexOf(ROUTE_SEPARATOR)
      const provider = route.slice(0, separator)
      const model = route.slice(separator + ROUTE_SEPARATOR.length)
      const entry = (catalogs.get(provider) ?? []).find(candidate => candidate.id === model)
      if (entry !== undefined) await emit(provider, entry)
    }

    if (this.closed || this.revocationEpoch !== revokeEpoch || !this.lendingAllowed()) {
      return { enabled: false, models: [] }
    }
    return { enabled: exactRoutes.size > 0, models, ...(incomplete ? { incomplete: true } : {}) }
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

    if (this.closed) {
      throw new RpcError('PERMISSION_DENIED', 'This Host connection is closed.')
    }
    const revokeEpoch = this.revocationEpoch
    if (this.streams.has(request.streamId) || this.pending.has(request.streamId)) {
      throw new RpcError('REQUEST_CONFLICT', 'That stream id is already active on this Host.')
    }
    const staged = this.staged.get(request.streamId)
    if (staged !== undefined && staged.deviceId !== deviceId) {
      throw new RpcError('PERMISSION_DENIED', 'That stream belongs to a different device.')
    }
    if (staged === undefined && (this.concurrency.retained ?? 0) + (this.concurrency.pending ?? 0) >= MAX_RETAINED_STREAMS) {
      throw new RpcError('RATE_LIMITED', 'The lending Host has too many unread streams.', undefined, true)
    }
    if (staged?.lease !== undefined) {
      clearTimeout(staged.lease)
      staged.lease = undefined
    }

    const pendingAbort = new AbortController()
    const reservedPendingSlot = staged === undefined
    this.pending.set(request.streamId, {
      deviceId,
      route: { provider: route.provider, model: route.model },
      abort: pendingAbort,
      reservedPendingSlot,
    })
    if (reservedPendingSlot) this.concurrency.pending = (this.concurrency.pending ?? 0) + 1

    try {
      const { retainedAttachmentIds, projectedMessages } = inspectAndProjectImages(request.messages)
      if (retainedAttachmentIds.length > 0) {
        this.requireImageSupport()
        // Every cited image has to be registered for this stream: the provider
        // resolves it through this request's store, which rejects unknown ids.
        for (const id of retainedAttachmentIds) {
          if (staged?.images.has(id) !== true) {
            throw new RpcError('INVALID_MESSAGE', 'Image attachment is missing or not registered for this stream.')
          }
        }
      }

      if (!this.lendingAllowed()) {
        throw new RpcError('PERMISSION_DENIED', 'This device does not allow remote control, so its models are not lent.')
      }
      const { host } = await this.store.read()
      if (this.closed || pendingAbort.signal.aborted || this.revocationEpoch !== revokeEpoch) {
        throw new RpcError('CANCELLED', 'The model sharing request was cancelled.')
      }
      if (!this.lendingAllowed() || !grantAllows(host, route.provider, route.model)) {
        throw new RpcError('PERMISSION_DENIED', 'This model is not shared by the lending Host.')
      }
      if (this.concurrency.active >= host.maxConcurrent) {
        throw new RpcError('RATE_LIMITED', 'The lending Host is at its concurrent stream limit.', undefined, true)
      }
      if (staged === undefined && (this.concurrency.retained ?? 0) >= MAX_RETAINED_STREAMS) {
        throw new RpcError('RATE_LIMITED', 'The lending Host has too many unread streams.', undefined, true)
      }

      if (staged !== undefined) this.staged.delete(request.streamId)
      const abort = new AbortController()
      const active: ActiveStream = {
        streamId: request.streamId,
        deviceId,
        route: { provider: route.provider, model: route.model },
        chunks: [],
        bufferedBytes: 0,
        abort,
        notify: [],
        startedAt: Date.now(),
        bytes: staged?.bytes ?? 0,
        images: staged?.images ?? new Map(),
        imagesReleased: (staged?.bytes ?? 0) === 0 && (staged?.images.size ?? 0) === 0,
      }
      this.streams.set(request.streamId, active)
      this.concurrency.active += 1
      if (staged === undefined) this.concurrency.retained = (this.concurrency.retained ?? 0) + 1
      this.renewLease(active)

      const projectedRequest: OpenRequest = projectedMessages === request.messages
        ? request
        : { ...request, messages: projectedMessages }
      void this.pump(active, route.provider, route.model, projectedRequest)
      this.logger?.info('model-share: stream opened', {
        deviceId,
        provider: route.provider,
        model: route.model,
      })
      return { streamId: request.streamId }
    } catch (error) {
      this.releaseStaged(request.streamId)
      throw error
    } finally {
      this.pending.delete(request.streamId)
      if (reservedPendingSlot) this.concurrency.pending = Math.max(0, (this.concurrency.pending ?? 0) - 1)
    }
  }

  private supportsImages(): boolean {
    return this.llm.supportsRequestAttachments === true && typeof this.llm.deriveRequestImage === 'function'
  }

  private requireImageSupport(): void {
    if (!this.supportsImages()) {
      throw new RpcError('UNSUPPORTED_CONTENT', 'This Host runtime cannot safely serve shared images in request scope. Use a text-only request or a local image-capable model.')
    }
  }

  private buildRequestAttachments(active: ActiveStream): RequestAttachmentStore | undefined {
    if (active.images.size === 0) return undefined
    this.requireImageSupport()
    const images = active.images
    const derive = this.llm.deriveRequestImage!.bind(this.llm)
    return {
      readImageRequest: async (ref, target, signal) => {
        const lifetime = signal === undefined ? active.abort.signal : AbortSignal.any([signal, active.abort.signal])
        lifetime.throwIfAborted()
        const id = String(ref?.attachmentId ?? '')
        const stored = images.get(id)
        if (stored === undefined) {
          throw new AttachmentError('Attachment not found in request scope.', 'ATTACHMENT_NOT_FOUND')
        }
        const normalizedRef = {
          attachmentId: id,
          mediaType: stored.mediaType,
          bytes: stored.bytes,
          width: ref.width !== undefined && ref.width > 0 ? ref.width : 1,
          height: ref.height !== undefined && ref.height > 0 ? ref.height : 1,
        }
        const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
        if (!positive(target.width) || !positive(target.height) || !positive(target.maxImageBytes) || !positive(target.imageTargetBytes) || target.imageTargetBytes > target.maxImageBytes) {
          throw new AttachmentError('The provider image target is invalid.', 'ATTACHMENT_PROJECTION_UNSUPPORTED')
        }
        const projected = await derive({ ref: normalizedRef, data: stored.data }, target, lifetime)
        lifetime.throwIfAborted()
        if (images.get(id) !== stored) {
          throw new AttachmentError('The request image has been released.', 'ATTACHMENT_NOT_FOUND')
        }
        if (!(projected.data instanceof Uint8Array) || projected.data.byteLength === 0
          || projected.bytes !== projected.data.byteLength
          || !positive(projected.width) || !positive(projected.height)
          || projected.width > target.width || projected.height > target.height
          || projected.data.byteLength > target.maxImageBytes) {
          throw new AttachmentError('The projected image exceeds the provider request limits.', 'IMAGE_REQUEST_TOO_LARGE')
        }
        return projected
      },
      imageHostPath: () => undefined,
    }
  }

  private releaseStreamImages(active: ActiveStream): void {
    if (active.imagesReleased) return
    active.imagesReleased = true
    const count = active.images.size
    const bytes = active.bytes
    active.images.clear()
    active.bytes = 0
    if (bytes > 0) {
      this.concurrency.stagedBytes = Math.max(0, (this.concurrency.stagedBytes ?? 0) - bytes)
    }
    if (count > 0 || bytes > 0) {
      this.logger?.info('model-share: released borrowed images', {
        streamId: active.streamId,
        count,
        bytes,
      })
    }
  }

  private async pump(active: ActiveStream, provider: string, model: string, request: OpenRequest): Promise<void> {
    try {
      const requestAttachments = this.buildRequestAttachments(active)
      const messages = restoreLegacyBorrowedSources(request.messages, this.localHostId)
      const options: Record<string, unknown> = {
        provider,
        model,
        messages,
        ...(request.system === undefined ? {} : { system: request.system }),
        signal: active.abort.signal,
        ...(requestAttachments === undefined ? {} : { attachments: requestAttachments }),
        ...(request.tools === undefined ? {} : { tools: request.tools }),
        ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
        ...(request.maxTokens === undefined ? {} : { maxTokens: request.maxTokens }),
        ...(request.stop === undefined ? {} : { stop: request.stop }),
        ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }),
      }
      for await (const chunk of this.llm.stream(options)) {
        const forwarded: StreamChunk = chunk.type === 'finish' && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')
          ? {
              type: 'finish',
              reason: {
                kind: chunk.reason.kind,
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
            ? { reason: forwarded.reason.kind, failure: forwarded.reason.failure }
            : { reason: forwarded.reason.kind }
          break
        }
      }
      if (active.finished === undefined) active.finished = { reason: 'stop' }
    } catch (error: unknown) {
      const failure = thrownProviderFailure(error)
      active.finished = { reason: 'error', failure }
      this.logger?.warn('model-share: stream failed', { streamId: active.streamId, reason: failure.code })
    } finally {
      this.releaseStreamImages(active)
      this.concurrency.active = Math.max(0, this.concurrency.active - 1)
      this.wake(active)
    }
  }

  private wake(active: ActiveStream): void {
    const waiters = active.notify.splice(0, active.notify.length)
    for (const waiter of waiters) waiter()
  }

  private renewStagedLease(staged: StagedStream): void {
    if (staged.lease !== undefined) clearTimeout(staged.lease)
    staged.lease = setTimeout(() => {
      this.releaseStaged(staged.streamId)
    }, STREAM_IDLE_MS)
    staged.lease.unref?.()
  }

  private renewLease(active: ActiveStream): void {
    if (active.lease !== undefined) clearTimeout(active.lease)
    active.lease = setTimeout(() => {
      active.abort.abort()
      this.release(active.streamId, 'cancelled')
    }, STREAM_IDLE_MS)
    active.lease.unref?.()
  }

  /** `model.share.chunk` — drain whatever the local model produced so far. */
  async drain(deviceId: string, params: unknown): Promise<ChunkBatch> {
    const request = chunkRequestSchema.parse(params)
    const active = this.streams.get(request.streamId)
    if (active === undefined || active.deviceId !== deviceId) {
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
      this.release(active.streamId, finished.reason)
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
      ;(timer as { unref?: () => void }).unref?.()
      active.notify.push(finish)
    })
  }

  /** `model.share.close` — cancel and release. Idempotent. */
  async close(deviceId: string, params: unknown): Promise<{ closed: boolean }> {
    const request = closeRequestSchema.parse(params)
    const intent = this.attachIntents.get(request.streamId)
    if (intent?.deviceId === deviceId) intent.abort.abort()
    const pending = this.pending.get(request.streamId)
    if (pending?.deviceId === deviceId) pending.abort.abort()
    const staged = this.staged.get(request.streamId)
    if (staged?.deviceId === deviceId) this.releaseStaged(request.streamId)
    const active = this.streams.get(request.streamId)
    if (active !== undefined && active.deviceId === deviceId) {
      active.abort.abort()
      this.release(request.streamId, 'cancelled')
    }
    return { closed: true }
  }

  private releaseStaged(streamId: string): void {
    const staged = this.staged.get(streamId)
    if (staged === undefined) return
    this.staged.delete(streamId)
    if (staged.lease !== undefined) clearTimeout(staged.lease)
    const count = staged.images.size
    const bytes = staged.bytes
    staged.images.clear()
    if (bytes > 0) {
      this.concurrency.stagedBytes = Math.max(0, (this.concurrency.stagedBytes ?? 0) - bytes)
    }
    this.concurrency.retained = Math.max(0, (this.concurrency.retained ?? 0) - 1)
    if (count > 0 || bytes > 0) {
      this.logger?.info('model-share: released staged images', { streamId, count, bytes })
    }
  }

  private release(streamId: string, reason = 'cancelled'): void {
    const active = this.streams.get(streamId)
    if (active === undefined) return
    this.streams.delete(streamId)
    if (active.lease !== undefined) clearTimeout(active.lease)
    active.finished ??= { reason }
    this.releaseStreamImages(active)
    this.concurrency.retained = Math.max(0, (this.concurrency.retained ?? 0) - 1)
    this.wake(active)
    this.logger?.info('model-share: stream released', {
      streamId,
      durationMs: Date.now() - active.startedAt,
    })
  }

  revokeAll(): number {
    this.revocationEpoch += 1
    for (const intent of this.attachIntents.values()) intent.abort.abort()
    const streamIds = [...this.streams.keys()]
    for (const streamId of streamIds) {
      const active = this.streams.get(streamId)
      if (active === undefined) continue
      active.abort.abort()
      this.release(streamId, 'cancelled')
    }
    for (const stagedId of [...this.staged.keys()]) this.releaseStaged(stagedId)
    for (const pending of this.pending.values()) pending.abort.abort()
    if (streamIds.length > 0) {
      this.logger?.info('model-share: lending revoked, streams aborted', { count: streamIds.length })
    }
    return streamIds.length
  }

  applyPolicy(policy: HostLendingPolicy): number {
    if (!policy.enabled || policy.models.length === 0) return this.revokeAll()
    let revoked = 0
    for (const [streamId, active] of [...this.streams]) {
      if (grantAllows(policy, active.route.provider, active.route.model)) continue
      active.abort.abort()
      this.release(streamId, 'cancelled')
      revoked += 1
    }
    for (const pending of this.pending.values()) {
      if (!grantAllows(policy, pending.route.provider, pending.route.model)) {
        pending.abort.abort()
      }
    }
    if (revoked > 0) {
      this.logger?.info('model-share: policy change revoked streams', { count: revoked })
    }
    return revoked
  }

  hasActiveStreams(): boolean {
    return this.streams.size > 0
  }

  concurrencySnapshot(): { active: number; retained: number; pending: number; stagedBytes: number } {
    return {
      active: this.concurrency.active,
      retained: this.concurrency.retained ?? 0,
      pending: this.concurrency.pending ?? 0,
      stagedBytes: this.concurrency.stagedBytes ?? 0,
    }
  }

  closeAll(): void {
    this.closed = true
    this.revocationEpoch += 1
    for (const intent of this.attachIntents.values()) intent.abort.abort()
    for (const pending of this.pending.values()) pending.abort.abort()
    for (const stagedId of [...this.staged.keys()]) this.releaseStaged(stagedId)
    for (const streamId of [...this.streams.keys()]) {
      this.streams.get(streamId)?.abort.abort()
      this.release(streamId, 'cancelled')
    }
    try {
      this.onClosed?.()
    } catch {
      // A failing hook must not block teardown of the remaining bridges.
    }
  }

  setClosedHook(hook: () => void): void {
    this.onClosed = hook
  }
  private onClosed?: () => void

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
        return this.attach(deviceId, params)
      default:
        throw new RpcError('METHOD_NOT_FOUND', 'The requested model-share method does not exist.')
    }
  }
}
