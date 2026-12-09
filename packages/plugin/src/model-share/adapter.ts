/**
 * Borrower side: an LlmAdapter whose "provider" is another DSH
 * machine, reached over the Remote Noise channel.
 *
 * The adapter is deliberately thin. It owns no credentials and no endpoint; it
 * forwards a normalized request to the lending Host and re-emits the Host's
 * StreamChunk stream locally so the agent loop, tool execution, session log and
 * compaction all stay on the borrowing machine.
 */
import { randomUUID } from 'node:crypto'
import { LlmAdapter, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmFailure,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  PreparedAdapterCall,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { SafeLogger } from '../logging.js'
import { ClientModeError } from '../client-runtime-contract.js'
import { parseRouteKey } from './host.js'
import {
  explainHostRejection,
  explainModelGone,
  explainStreamGone,
  explainTransportFailure,
} from './failures.js'
import type { SharedModel } from './protocol.js'
import { MODEL_SHARE_FAILURE_CODES, MODEL_SHARE_ATTACH_MAX_TOTAL_BYTES, type ModelShareFailure } from './protocol.js'

/**
 * Display name every borrowed source shares in the model selector.
 *
 * Borrowing is one surface regardless of how many devices are configured: a
 * per-device provider name would grow the selector with the machine count and
 * leak detail the lender never chose to publish.
 */
export const REMOTE_HOST_PROVIDER_NAME = 'Remote Host'

/** How the adapter reaches the lending Host. Supplied by the borrower runtime. */
export interface BorrowTransport {
  /** Host device id this transport talks to. */
  readonly hostId: string
  /** Human-visible Host name; becomes the provider display name. */
  readonly hostName: string
  /** Models the Host lends to this device, refreshed by the runtime. */
  models(): readonly SharedModel[]
  /**
   * Called when a call fails in a way that suggests the local catalog is
   * stale (the Host stopped lending this model, or dropped the connection).
   * The runtime uses it to trigger an immediate resync instead of waiting
   * for the periodic catch-up.
   */
  onStale?(reason: 'model-missing' | 'connection-failed'): void
  /**
   * Ask the Host what it currently shares.
   *
   * This is part of the transport rather than a separate call because it must
   * travel on the connection the streams use. A peer Host keeps one connection
   * per device and closes the previous one (`CONNECTION_REPLACED`) when another
   * arrives, so polling the catalog on a different connection would tear down
   * the one carrying `model.share.chunk` and abort a reply mid-stream.
   *
   * `incomplete` marks a partial view (a provider catalog could not be read),
   * which the runtime must not treat as "nothing is shared".
   */
  list(): Promise<{ enabled: boolean; models: readonly SharedModel[]; incomplete?: boolean }>
  /**
   * Register one local image with the lending Host for the given stream.
   *
   * Attachment ids are opaque handles into one machine's attachment storage, so
   * a reference minted here cannot be resolved there: the Host's model request
   * fails with `ATTACHMENT_NOT_FOUND`. The bytes are sent instead and held by
   * the Host only for the life of `streamId`, which keeps them out of its disk.
   *
   * The Host echoes the id back rather than minting one, so the caller keeps its
   * own metadata and only the id changes in the rewritten message.
   *
   * Optional: a Host without this route cannot receive image context, and the
   * messages are forwarded unchanged.
   */
  copyImage?(ref: { attachmentId: string; mediaType?: string }, streamId: string, signal?: AbortSignal): Promise<{ attachmentId: string; mediaType?: string; bytes?: number }>
  open(request: {
    modelId: string
    streamId: string
    messages: unknown[]
    system?: string
    tools?: unknown[]
    temperature?: number
    maxTokens?: number
    stop?: string[]
    reasoningEffort?: string
  }, signal?: AbortSignal): Promise<{ streamId: string }>
  drain(streamId: string, waitMs: number): Promise<{
    chunks: readonly unknown[]
    done: boolean
    finished?: { reason: string; failure?: ModelShareFailure }
  }>
  close(streamId: string): Promise<void>
  /**
   * Drop the held connection when the borrowing runtime withdraws the
   * provider. The stream-scoped close covers the RPC side; this releases the
   * transport's own connection.
   */
  release?(): void
}

/** Whether one message carries an image that still takes part in the request. */
function hasRetainedImage(message: unknown): boolean {
  if (message === null || typeof message !== 'object') return false
  const content = (message as { content?: unknown }).content
  if (!Array.isArray(content)) return false
  return content.some(block => block !== null && typeof block === 'object'
    && (block as { type?: unknown }).type === 'image'
    && (block as { offloaded?: unknown }).offloaded !== true)
}

/**
 * Mint one stream id that is unique across every borrower, not just in this
 * process.
 *
 * The Host keys registered images by this id, so a collision between two
 * borrowed calls would let one peer cite the other's bytes. A timestamp alone
 * cannot promise that: two machines can pick the same millisecond. A random
 * UUIDv4 makes it practically impossible instead.
 */
function nextStreamId(): string {
  return `ms-${randomUUID()}`
}

/** Terminal failure helper: every error path ends in exactly one finish chunk. */
function failureChunk(code: string, message: string): StreamChunk {
  return { type: 'finish', reason: { kind: 'error', failure: { code, message } } }
}

/**
 * Re-emit a Host-reported failure.
 *
 * Provider failures are forwarded verbatim so the borrower sees the same
 * reason a local call would — including the fields DSH acts on rather than
 * displays: `offloadImages` (with `IMAGE_OFFLOAD_REQUIRED`) drives automatic
 * image offload and retry, `providerRetryAfterMs` drives backoff, and `status`
 * and `requestId` are diagnostics. Dropping them would make a borrowed call
 * behave differently from a local one.
 *
 * Only codes this feature owns (the buffer limit, which is a transport
 * property rather than a provider answer) get our own explanation, because the
 * provider never produced them.
 */
function forwardedFailureChunk(failure: ModelShareFailure | undefined): StreamChunk {
  const code = failure?.code ?? MODEL_SHARE_FAILURE_CODES.FAILED
  if (code === MODEL_SHARE_FAILURE_CODES.BUFFER_LIMIT) {
    return failureChunk(
      MODEL_SHARE_FAILURE_CODES.BUFFER_LIMIT,
      'The response produced output faster than the shared stream can buffer (a limit of the sharing transport, not a provider error). Try again in a moment.',
    )
  }
  return {
    type: 'finish',
    reason: {
      kind: 'error',
      failure: {
        code,
        message: failure?.message ?? code,
        // Copy the structured fields through untouched.
        ...(failure?.status === undefined ? {} : { status: failure.status }),
        ...(failure?.providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs: failure.providerRetryAfterMs }),
        // `requestId` crosses the wire as a plain string; DSH types it as a
        // branded value, so the boundary cast is the only place it is restored.
        ...(failure?.requestId === undefined ? {} : { requestId: failure.requestId as LlmFailure['requestId'] }),
        ...(failure?.offloadImages === undefined ? {} : { offloadImages: failure.offloadImages }),
      },
    },
  }
}

export class RemoteModelAdapter extends LlmAdapter {
  constructor(
    private readonly transport: BorrowTransport,
    private readonly logger?: SafeLogger,
  ) {
    super()
  }

  /**
   * Every borrowed source collapses into one provider.
   *
   * From the borrower's side a lending Host is just another provider, and which
   * machine served a model is an implementation detail the lender does not need
   * to expose. A single stable label keeps the selector short no matter how many
   * devices are configured.
   */
  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: REMOTE_HOST_PROVIDER_NAME }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    // Use the route key as the model id: the same bare model name can be
    // advertised by several providers on the Host (e.g. hy4flash-free in
    // both workbuddy and workbuddy-global), and DSH requires ids to be
    // unique within a provider's catalog.
    return this.deduplicated().map(entry => this.toModelInfo(provider, entry))
  }

  override async resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const entry = this.findModel(model)
    if (entry === undefined) return { provider, id: model, name: model }
    return this.toModelInfo(provider, entry, model)
  }

  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: options => this.stream(options),
    }
  }

  /**
   * The Host may lend the same bare model name from several providers. DSH
   * requires unique ids within one provider's catalog, so drop later entries
   * whose route key (and therefore stable id) repeats.
   */
  private deduplicated(): readonly SharedModel[] {
    const seen = new Set<string>()
    return this.transport.models().filter(entry => {
      if (seen.has(entry.id)) return false
      seen.add(entry.id)
      return true
    })
  }

  /** Resolve a borrower-facing model id back to a lent model entry. */
  private findModel(modelId: string): SharedModel | undefined {
    const models = this.transport.models()
    // Prefer an exact route-key match; a bare model name is ambiguous when
    // several providers lend the same model.
    const exact = models.find(entry => entry.id === modelId)
    if (exact !== undefined) return exact
    const bare = models.filter(entry => entry.model === modelId)
    return bare.length === 1 ? bare[0] : undefined
  }

  private toModelInfo(provider: string, entry: SharedModel, modelId = entry.id): LlmResolvedModelInfo {
    return {
      provider,
      // The route key stays the id: DSH requires ids to be unique inside one
      // provider, and two Hosts can lend the same bare model name.
      id: modelId,
      // The label is the lender's own name for the model. It carries no source
      // provider or device, so the selector reads the same as a local model.
      name: entry.name,
      ...(entry.inputModalities === undefined ? {} : { inputModalities: [...entry.inputModalities] }),
      ...(entry.contextWindow === undefined ? {} : { context: { contextWindow: entry.contextWindow } }),
      ...(entry.maxTokens === undefined ? {} : { defaultMaxTokens: entry.maxTokens }),
      ...(entry.reasoningEfforts === undefined
        ? {}
        : {
            // The Host lends effort ids only; the label mirrors the id because
            // effort naming is provider-local and never crosses the wire.
            reasoning: { efforts: entry.reasoningEfforts.map(id => ({ id: ReasoningEffortId(id), name: id })) },
          }),
    }
  }

  /** Map the borrower-facing model id to the Host route key. */
  private resolveRoute(model: string): string | undefined {
    if (parseRouteKey(model) !== undefined) return model
    return this.findModel(model)?.id
  }

  /**
   * Send the images this call still needs and rewrite their references.
   *
   * A message's image block carries an `ImageAttachmentRef` whose
   * `attachmentId` is an opaque handle into *this* machine's attachment store.
   * Forwarding it unchanged makes the Host's model request fail with
   * `ATTACHMENT_NOT_FOUND`, because the Host holds no such object. The bytes are
   * sent instead and registered against `streamId`, so the Host resolves them
   * from memory while this call runs and forgets them afterwards.
   *
   * Only images that still take part in the request are sent: a block marked
   * `offloaded` was already replaced by a text placeholder upstream, so sending
   * its bytes would be waste.
   *
   * The cache is per call, not per attachment id across calls: the Host keeps
   * nothing past the stream, so a later call must send its pictures again. That
   * is the direct consequence of a request-scoped store, and it is why this map
   * lives on this method's stack rather than on the adapter.
   */
  private async remapImageAttachments(messages: unknown[], streamId: string, signal?: AbortSignal): Promise<unknown[]> {
    const copy = this.transport.copyImage?.bind(this.transport)
    if (copy === undefined) return messages
    // Fast path: most calls carry no image at all. Returning before any `await`
    // keeps cancellation timing identical to the previous behaviour, where an
    // abort during `open` was still observed synchronously.
    if (!messages.some(hasRetainedImage)) return messages
    /** One transfer per distinct attachment in this call, so a repeated block is not re-sent. */
    const sent = new Map<string, { attachmentId: string; mediaType?: string; bytes?: number }>()
    let transferredBytes = 0
    let rewritten: unknown[] | undefined
    for (const [messageIndex, message] of messages.entries()) {
      // Stop between images, not only at the end: preparing several can take a
      // while, and a cancelled call should not keep reading and uploading.
      signal?.throwIfAborted()
      if (message === null || typeof message !== 'object') continue
      const content = (message as { content?: unknown }).content
      if (!Array.isArray(content)) continue
      // Accumulate every block of *this* message into one array. Re-copying the
      // original per block would make a later block overwrite an earlier
      // rewrite, leaving those images pointing at this machine's storage.
      let nextContent: unknown[] | undefined
      for (const [blockIndex, block] of content.entries()) {
        if (block === null || typeof block !== 'object') continue
        const image = block as { type?: unknown; offloaded?: unknown; attachment?: unknown }
        if (image.type !== 'image' || image.offloaded === true) continue
        const ref = image.attachment as { attachmentId?: unknown } | undefined
        if (ref === undefined || typeof ref.attachmentId !== 'string') continue

        let hosted = sent.get(ref.attachmentId)
        if (hosted === undefined) {
          signal?.throwIfAborted()
          hosted = await copy(ref as never, streamId, signal)
          sent.set(ref.attachmentId, hosted)
          transferredBytes += hosted.bytes ?? 0
          if (transferredBytes > MODEL_SHARE_ATTACH_MAX_TOTAL_BYTES) {
            const limitMb = (MODEL_SHARE_ATTACH_MAX_TOTAL_BYTES / 1024 ** 2).toFixed(0)
            throw new ClientModeError(
              'INVALID_MESSAGE',
              `The images in this request exceed the ${limitMb} MiB total limit for borrowing a remote model. Send fewer or smaller images, or use a local model for them.`,
            )
          }
        }
        nextContent ??= [...content]
        nextContent[blockIndex] = {
          ...image,
          // The cited id carries the stream it was registered under, so two
          // borrowed calls can never resolve each other's bytes even if a local
          // attachment id repeats. Nothing was normalized on the Host, so our
          // own metadata still describes the bytes exactly.
          attachment: { ...(ref as object), attachmentId: hosted.attachmentId },
        }
      }
      if (nextContent !== undefined) {
        rewritten ??= [...messages]
        rewritten[messageIndex] = { ...(message as object), content: nextContent }
      }
    }
    return rewritten ?? messages
  }

  /**
   * Run one borrowed call.
   *
   * There is no `ATTACHMENT_NOT_FOUND` recovery pass any more. The Host holds
   * borrowed images in memory for exactly the life of one stream, so a
   * reference cannot outlive its bytes: the only way to get that error is to
   * cite an image this call never registered, which is a bug rather than a
   * recoverable state.
   */
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield* this.streamOnce(options)
  }

  private async *streamOnce(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const route = this.resolveRoute(options.model)
    if (route === undefined) {
      // The local catalog no longer matches the lender's grants: ask for an
      // immediate resync so the picker reflects reality on the next lookup.
      this.transport.onStale?.('model-missing')
      const gone = explainModelGone(this.transport.hostName, this.transport.hostId, options.model)
      yield failureChunk(gone.code, gone.message)
      return
    }

    const streamId = nextStreamId()
    const signal = options.signal
    let aborted = signal?.aborted === true
    let opened = false
    // Cancellation can arrive during image preparation, during `open`, and again
    // while draining. The stream must be closed at most once so a borrower
    // cancel cannot double-send the Host-side release.
    let closePromise: Promise<void> | undefined
    const requestClose = (): Promise<void> => {
      closePromise ??= this.transport.close(streamId).catch(() => undefined)
      return closePromise
    }
    const onAbort = (): void => {
      aborted = true
      // Always tell the Host. The transport registers the stream before sending
      // `open`, so this reaches a request that is still waiting on Host policy
      // or attachment reads, not just one that already returned.
      void requestClose()
    }
    if (aborted) {
      yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'The call was cancelled by the borrower.' } } }
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    const classifyStartFailure = (error: unknown, duringOpen: boolean): StreamChunk => {
      const code = (error as { code?: unknown } | null)?.code
      const message = error instanceof Error ? error.message : String(error)
      if (code === 'INVALID_MESSAGE' || code === 'UNSUPPORTED_CONTENT') {
        return failureChunk(code, message)
      }
      const failure = explainHostRejection(error, this.transport.hostName, this.transport.hostId, route)
      if (failure.code === 'BORROW_NOT_CONNECTED') {
        this.transport.onStale?.('connection-failed')
      } else if (duringOpen && (failure.code === 'BORROW_NOT_LENT' || failure.code === 'BORROW_MODEL_GONE')) {
        this.transport.onStale?.('model-missing')
      }
      return failureChunk(failure.code, failure.message)
    }

    const hadRetainedImages = (options.messages as unknown[]).some(hasRetainedImage)
    let messages: unknown[]
    try {
      // Only hop through the attachment pass when an image is actually present:
      // awaiting it unconditionally would delay `open` by a microtask and change
      // how a cancellation arriving during `open` is observed.
      messages = hadRetainedImages
        ? await this.remapImageAttachments(options.messages as unknown[], streamId, signal)
        : options.messages as unknown[]
    } catch (error: unknown) {
      signal?.removeEventListener('abort', onAbort)
      if (hadRetainedImages) void requestClose()
      if (aborted || signal?.aborted === true) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'The call was cancelled by the borrower.' } } }
        return
      }
      yield classifyStartFailure(error, false)
      return
    }

    try {
      // Copying images can take a while; a cancel arriving during it only set
      // `aborted`, because `open` had not started yet. Re-check here so a
      // cancelled call never asks the Host to start a model request.
      if (aborted || signal?.aborted === true) {
        if (hadRetainedImages) void requestClose()
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'The call was cancelled by the borrower.' } } }
        return
      }
      await this.transport.open({
        modelId: route,
        streamId,
        messages,
        ...(options.system === undefined ? {} : { system: options.system }),
        ...(options.tools === undefined ? {} : { tools: options.tools as unknown[] }),
        ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
        ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
        ...(options.stop === undefined ? {} : { stop: options.stop }),
        ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
      }, signal)
      opened = true
    } catch (error: unknown) {
      signal?.removeEventListener('abort', onAbort)
      if (hadRetainedImages) void requestClose()
      if (aborted || signal?.aborted === true) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'The call was cancelled by the borrower.' } } }
        return
      }
      yield classifyStartFailure(error, true)
      return
    }

    try {
      for (;;) {
        if (aborted) {
          if (opened) {
            await requestClose()
            opened = false
          }
          yield {
            type: 'finish',
            reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'The call was cancelled by the borrower.' } },
          }
          return
        }

        let batch: Awaited<ReturnType<BorrowTransport['drain']>>
        try {
          batch = await this.transport.drain(streamId, 20_000)
        } catch (error: unknown) {
          if (aborted) continue
          this.transport.onStale?.('connection-failed')
          const failure = explainTransportFailure(error, this.transport.hostName, this.transport.hostId)
          yield failureChunk(failure.code, failure.message)
          return
        }

        if (aborted) continue

        let terminalSeen = false
        for (const chunk of batch.chunks) {
          if (chunk !== null && typeof chunk === 'object'
            && (chunk as { type?: unknown }).type === 'finish') {
            terminalSeen = true
            const reason = (chunk as { reason?: { kind?: string; failure?: ModelShareFailure } }).reason
            if (reason?.kind === 'error') {
              // The Host already forwarded the provider's own code and message.
              // Pass them through so a borrowed call fails exactly like a local
              // one; only a shared-layer code needs our own wording.
              yield forwardedFailureChunk(reason.failure)
              continue
            }
            if (reason?.kind === 'aborted') {
              yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'The lending Host cancelled the model call.' } } }
              continue
            }
          }
          yield chunk as StreamChunk
        }

        // A terminal `finish` chunk already arrived inside `batch.chunks`;
        // synthesizing another would violate the one-finish invariant.
        if (batch.finished !== undefined) {
          if (batch.finished.reason === 'cancelled' && !terminalSeen && !aborted) {
            const failure = explainStreamGone(this.transport.hostName, this.transport.hostId)
            yield failureChunk(failure.code, failure.message)
          }
          if (batch.finished.reason === 'error') {
            // Log the code only: provider text and request content never go to
            // this machine's log just because they are forwarded to the UI.
            this.logger?.warn('model-share: borrower stream failed on the Host', {
              hostId: this.transport.hostId,
              code: batch.finished.failure?.code ?? MODEL_SHARE_FAILURE_CODES.FAILED,
            })
            if (!terminalSeen) yield forwardedFailureChunk(batch.finished.failure)
          }
          return
        }
        if (batch.done) return
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
      if (opened) void requestClose()
    }
  }
}
