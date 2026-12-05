/**
 * Borrower side: an LlmAdapter whose "provider" is another DSH
 * machine, reached over the Remote Noise channel.
 *
 * The adapter is deliberately thin. It owns no credentials and no endpoint; it
 * forwards a normalized request to the lending Host and re-emits the Host's
 * StreamChunk stream locally so the agent loop, tool execution, session log and
 * compaction all stay on the borrowing machine.
 */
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
import { parseRouteKey } from './host.js'
import {
  explainHostRejection,
  explainModelGone,
  explainStreamGone,
  explainTransportFailure,
} from './failures.js'
import type { SharedModel } from './protocol.js'
import { MODEL_SHARE_FAILURE_CODES, MODEL_SHARE_IMAGE_UNSUPPORTED, MODEL_SHARE_IMAGE_MESSAGE, type ModelShareFailure } from './protocol.js'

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
  }): Promise<{ streamId: string }>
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

let streamCounter = 0

function nextStreamId(): string {
  streamCounter += 1
  return `${Date.now().toString(36)}-${streamCounter.toString(36)}`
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
      '响应产生过快，超出了模型共享流的缓冲上限（这是共享传输的限制，不是 provider 的错误）。请稍后重试。',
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

  /** Provider identity is the Host's device name, as the Remote UI shows it. */
  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: this.transport.hostName }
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
    return this.toModelInfo(provider, entry)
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

  private toModelInfo(provider: string, entry: SharedModel): LlmResolvedModelInfo {
    // Show the lender-side provider in the name so users can tell models
    // apart when several providers lend the same model (e.g. hy4flash-free
    // from workbuddy and workbuddy-global). Applies to every borrowed model,
    // not just the duplicates, for a consistent picker.
    const sourceProvider = entry.provider || provider
    return {
      provider,
      // Route key, unique across providers; entry.id is provider::model.
      id: entry.id,
      name: `${sourceProvider} / ${entry.name}`,
      // Pass the lender's modalities through unchanged.
      //
      // Overriding this to `['text']` looks honest but is wrong: `LlmRuntime`
      // substitutes every image with `textOnlyImageText` *before* dispatching to
      // a route whose modalities lack `image`. A borrowed picture would then be
      // quietly replaced by a placeholder and the call would "succeed" without
      // the model ever seeing it — exactly the silent drop this feature must
      // avoid. Keeping the real modalities means DSH's own vision check runs
      // first, and the refusal comes from this adapter's explicit image check
      // further down rather than from a text substitution.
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


  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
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
    const onAbort = (): void => {
      aborted = true
      if (opened) void this.transport.close(streamId).catch(() => undefined)
    }
    if (aborted) {
      yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'The call was cancelled by the borrower.' } } }
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    try {
      // Images cannot cross to the lending Host: its model request resolves
      // attachment references against its *own* store, and there is no
      // request-level read entry point yet, so serving a picture would require
      // persisting a copy there. Refuse here, before `open`, so the call fails
      // with a clear reason instead of a reply that silently ignored the image.
      if ((options.messages as unknown[]).some(hasRetainedImage)) {
        yield failureChunk(MODEL_SHARE_IMAGE_UNSUPPORTED, MODEL_SHARE_IMAGE_MESSAGE)
        return
      }
      const messages = options.messages as unknown[]
      // Re-check before asking the Host to start a model request.
      if (aborted || signal?.aborted === true) {
        if (opened) await this.transport.close(streamId).catch(() => undefined)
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
      })
      opened = true
    } catch (error: unknown) {
      signal?.removeEventListener('abort', onAbort)
      if (aborted) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'The call was cancelled by the borrower.' } } }
        return
      }
      // A rejection here usually means the lender tightened its rules; refresh
      // the catalog right away, and say precisely why the call failed.
      this.transport.onStale?.('model-missing')
      const failure = explainHostRejection(error, this.transport.hostName, this.transport.hostId, route)
      yield failureChunk(failure.code, failure.message)
      return
    }

    try {
      for (;;) {
        if (aborted) {
          if (opened) {
            await this.transport.close(streamId).catch(() => undefined)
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
      if (opened) void this.transport.close(streamId).catch(() => undefined)
    }
  }
}
