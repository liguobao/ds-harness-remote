/**
 * [model-sharing] Host side: resolve what this machine lends, and re-drive an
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
  configRequestSchema,
  listRequestSchema,
  openRequestSchema,
  sharedModelSchema,
  type ChunkBatch,
  type LendingPolicyView,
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
  contextWindow?: number
  maxTokens?: number
  reasoning?: { efforts?: ReadonlyArray<{ id: string }> }
  inputModalities?: ReadonlyArray<'text' | 'image'>
}

/** One chunk queue per active borrower stream. */
interface ActiveStream {
  streamId: string
  deviceId: string
  chunks: StreamChunk[]
  finished?: { reason: string; failure?: { code: string; message: string } }
  abort: AbortController
  /** Resolves waiters when a chunk arrives or the stream ends. */
  notify: (() => void)[]
  startedAt: number
}

const ROUTE_SEPARATOR = '::'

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
 * Decide whether `deviceId` may use `provider/model`.
 *
 * Grants win over the blanket allowlist: a device that matches a grant may use
 * exactly the models that grant names. An empty `models` list means "whatever
 * the provider advertises", expanded by the caller after catalog lookup.
 */
export function grantAllows(policy: HostLendingPolicy, deviceId: string, provider: string, model: string): boolean {
  if (!policy.enabled) return false
  if (policy.allowedDevices.length > 0 && !policy.allowedDevices.includes(deviceId)) return false
  return policy.grants.some(grant => {
    if (grant.provider !== provider) return false
    if (grant.deviceId !== undefined && grant.deviceId !== deviceId) return false
    return grant.models.length === 0 || grant.models.includes(model)
  })
}

export class ModelShareHost {
  private readonly streams = new Map<string, ActiveStream>()
  private activeCount = 0

  constructor(
    private readonly llm: LlmLike,
    private readonly store: ModelShareStoreFile,
    private readonly logger?: SafeLogger,
    /**
     * Authenticated peer device id for this connection. Bound at construction
     * so no RPC parameter can ever select a different borrower identity.
     */
    private readonly deviceId: string = '',
  ) {}

  /**
   * Models this Host lends *to this device*, already filtered by grants.
   * Catalog failures degrade to an empty list rather than throwing: a broken
   * local provider must not break the borrower's selector.
   */
  async listShared(deviceId: string): Promise<LendingPolicyView> {
    const { host } = await this.store.read()
    if (!host.enabled) return { enabled: false, models: [], accepting: false }
    if (host.allowedDevices.length > 0 && !host.allowedDevices.includes(deviceId)) {
      return { enabled: false, models: [], accepting: false }
    }

    const models: SharedModel[] = []
    const seen = new Set<string>()
    for (const grant of host.grants) {
      if (grant.deviceId !== undefined && grant.deviceId !== deviceId) continue
      let catalog: ReadonlyArray<LlmModelLike>
      try {
        catalog = await this.llm.listModels(grant.provider)
      } catch (error: unknown) {
        this.logger?.warn('model-share: catalog lookup failed', {
          provider: grant.provider,
          reason: error instanceof Error ? error.name : 'unknown',
        })
        continue
      }
      for (const entry of catalog) {
        if (grant.models.length > 0 && !grant.models.includes(entry.id)) continue
        const resolved = await this.safeResolve(grant.provider, entry)
        const id = routeKey(grant.provider, resolved.id)
        if (seen.has(id)) continue
        seen.add(id)
        const parsed = sharedModelSchema.safeParse({
          id,
          provider: grant.provider,
          model: resolved.id,
          name: resolved.name ?? resolved.id,
          ...(resolved.contextWindow === undefined ? {} : { contextWindow: resolved.contextWindow }),
          ...(resolved.maxTokens === undefined ? {} : { maxTokens: resolved.maxTokens }),
          ...(resolved.reasoning?.efforts === undefined
            ? {}
            : { reasoningEfforts: resolved.reasoning.efforts.map(effort => effort.id) }),
          ...(resolved.inputModalities === undefined ? {} : { inputModalities: [...resolved.inputModalities] }),
        })
        if (parsed.success) models.push(parsed.data)
      }
    }

    return { enabled: true, models, accepting: this.activeCount < host.maxConcurrent }
  }

  private async safeResolve(provider: string, entry: LlmModelLike): Promise<LlmModelLike> {
    try {
      return await this.llm.resolveModelInfo(provider, entry.id)
    } catch {
      return entry
    }
  }

  /** `model.share.config` — policy summary for this peer. */
  async describePolicy(deviceId: string): Promise<LendingPolicyView> {
    return this.listShared(deviceId)
  }

  /** `model.share.open` — begin one bridged stream. */
  async open(deviceId: string, params: unknown): Promise<{ streamId: string }> {
    const request: OpenRequest = openRequestSchema.parse(params)
    const route = parseRouteKey(request.modelId)
    if (route === undefined) throw new RpcError('INVALID_MESSAGE', 'The model id is not a shared route key.')

    const { host } = await this.store.read()
    if (!grantAllows(host, deviceId, route.provider, route.model)) {
      throw new RpcError('PERMISSION_DENIED', 'This model is not lent to this device.')
    }
    if (this.activeCount >= host.maxConcurrent) {
      throw new RpcError('RATE_LIMITED', 'The lending Host is at its concurrent stream limit.', undefined, true)
    }
    if (this.streams.has(request.streamId)) {
      throw new RpcError('REQUEST_CONFLICT', 'That stream id is already active on this Host.')
    }

    const abort = new AbortController()
    const active: ActiveStream = {
      streamId: request.streamId,
      deviceId,
      chunks: [],
      abort,
      notify: [],
      startedAt: Date.now(),
    }
    this.streams.set(request.streamId, active)
    this.activeCount += 1

    // Pump the local model call into the queue. Errors are terminal, never thrown
    // out of this method: the borrower observes them as a finished stream.
    void this.pump(active, route.provider, route.model, request)

    this.logger?.info('model-share: stream opened', {
      deviceId,
      provider: route.provider,
      model: route.model,
    })
    return { streamId: request.streamId }
  }

  private async pump(active: ActiveStream, provider: string, model: string, request: OpenRequest): Promise<void> {
    try {
      const options: Record<string, unknown> = {
        provider,
        model,
        messages: request.messages,
        signal: active.abort.signal,
        ...(request.tools === undefined ? {} : { tools: request.tools }),
        ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
        ...(request.maxTokens === undefined ? {} : { maxTokens: request.maxTokens }),
        ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }),
      }
      for await (const chunk of this.llm.stream(options)) {
        active.chunks.push(chunk)
        this.wake(active)
        if (chunk.type === 'finish') {
          active.finished = chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted'
            ? {
                reason: chunk.reason.kind,
                failure: {
                  code: chunk.reason.failure.code,
                  message: chunk.reason.failure.message,
                },
              }
            : { reason: chunk.reason.kind }
          break
        }
      }
      if (active.finished === undefined) active.finished = { reason: 'stop' }
    } catch (error: unknown) {
      const code = error instanceof RpcError ? 'INTERNAL_ERROR' : 'INTERNAL_ERROR'
      active.finished = {
        reason: 'error',
        failure: {
          code,
          message: error instanceof Error ? error.message.slice(0, 500) : 'The Host could not run this model call.',
        },
      }
      this.logger?.warn('model-share: stream failed', { streamId: active.streamId, reason: code })
    } finally {
      this.wake(active)
    }
  }

  private wake(active: ActiveStream): void {
    const waiters = active.notify.splice(0, active.notify.length)
    for (const waiter of waiters) waiter()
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

    if (active.chunks.length === 0 && active.finished === undefined && (request.waitMs ?? 0) > 0) {
      await this.waitForChunks(active, request.waitMs ?? 0)
    }

    const chunks = active.chunks.splice(0, active.chunks.length)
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
    const active = this.streams.get(request.streamId)
    if (active !== undefined && active.deviceId === deviceId) {
      active.abort.abort()
      this.release(request.streamId)
    }
    return { closed: true }
  }

  private release(streamId: string): void {
    const active = this.streams.get(streamId)
    if (active === undefined) return
    this.streams.delete(streamId)
    this.activeCount = Math.max(0, this.activeCount - 1)
    this.wake(active)
    this.logger?.info('model-share: stream released', {
      streamId,
      durationMs: Date.now() - active.startedAt,
    })
  }

  /** Drop every stream when the connection or the plugin goes away. */
  closeAll(): void {
    for (const streamId of [...this.streams.keys()]) {
      this.streams.get(streamId)?.abort.abort()
      this.release(streamId)
    }
  }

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
      case 'model.share.config':
        configRequestSchema.parse(params)
        return this.describePolicy(deviceId)
      case 'model.share.open':
        return this.open(deviceId, params)
      case 'model.share.chunk':
        return this.drain(deviceId, params)
      case 'model.share.close':
        return this.close(deviceId, params)
      default:
        throw new RpcError('METHOD_NOT_FOUND', 'The requested model-share method does not exist.')
    }
  }
}
