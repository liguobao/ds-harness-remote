/**
 * [model-sharing] Borrower side: an LlmAdapter whose "provider" is another DSH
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
  LlmImageRequestPricing,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  PreparedAdapterCall,
  ResolvedRetryPolicy,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef, ImageRequestTarget } from '@deepseek-ai/dsh-attachment'
import type { SafeLogger } from '../logging.js'
import { parseRouteKey } from './host.js'
import type { SharedModel } from './protocol.js'

/** How the adapter reaches the lending Host. Supplied by the borrower runtime. */
export interface BorrowTransport {
  /** Host device id this transport talks to. */
  readonly hostId: string
  /** Human-visible Host name; becomes the provider display name. */
  readonly hostName: string
  /** Models the Host lends to this device, refreshed by the runtime. */
  models(): readonly SharedModel[]
  open(request: {
    modelId: string
    streamId: string
    messages: unknown[]
    tools?: unknown[]
    temperature?: number
    maxTokens?: number
    reasoningEffort?: string
  }): Promise<{ streamId: string }>
  drain(streamId: string, waitMs: number): Promise<{
    chunks: readonly unknown[]
    done: boolean
    finished?: { reason: string; failure?: { code: string; message: string } }
  }>
  close(streamId: string): Promise<void>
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

  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy | undefined {
    // Retrying is the borrower's own decision; the Host is a transport, not a
    // provider with a retry policy of its own.
    return undefined
  }

  override imageRequestPricing(_provider: string, _model: string): LlmImageRequestPricing | undefined {
    return undefined
  }

  override imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef): ImageRequestTarget {
    // The borrowing side never re-encodes images: the Host applies its own
    // budget when it re-drives the request, so mirror the source target.
    return {
      width: image.width,
      height: image.height,
      maxImageBytes: image.bytes,
      imageTargetBytes: image.bytes,
    }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return this.transport.models().map(entry => this.toModelInfo(provider, entry))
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

  /** Resolve a borrower-facing model id back to a lent model entry. */
  private findModel(modelId: string): SharedModel | undefined {
    const models = this.transport.models()
    const direct = models.find(entry => entry.id === modelId || entry.model === modelId)
    if (direct !== undefined) return direct
    // Tolerate a bare model id when the Host advertises exactly one match.
    const matches = models.filter(entry => entry.model === modelId)
    return matches.length === 1 ? matches[0] : undefined
  }

  private toModelInfo(provider: string, entry: SharedModel): LlmResolvedModelInfo {
    return {
      provider,
      id: entry.model,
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

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const route = this.resolveRoute(options.model)
    if (route === undefined) {
      yield failureChunk('NO_ADAPTER', `The lending Host no longer advertises model "${options.model}".`)
      return
    }

    const streamId = nextStreamId()
    const signal = options.signal

    try {
      await this.transport.open({
        modelId: route,
        streamId,
        messages: options.messages as unknown[],
        ...(options.tools === undefined ? {} : { tools: options.tools as unknown[] }),
        ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
        ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
        ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
      })
    } catch (error: unknown) {
      yield failureChunk(
        'NO_ADAPTER',
        error instanceof Error
          ? `The lending Host rejected the request: ${error.message}`
          : 'The lending Host rejected the request.',
      )
      return
    }

    let aborted = false
    const onAbort = (): void => {
      aborted = true
      void this.transport.close(streamId).catch(() => undefined)
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    try {
      for (;;) {
        if (aborted) {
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
          yield failureChunk(
            'HTTP_502',
            error instanceof Error
              ? `The lending Host connection failed: ${error.message}`
              : 'The lending Host connection failed.',
          )
          return
        }

        for (const chunk of batch.chunks) yield chunk as StreamChunk

        // A terminal `finish` chunk already arrived inside `batch.chunks`;
        // synthesizing another would violate the one-finish invariant.
        if (batch.finished !== undefined) {
          if (batch.finished.reason === 'error') {
            this.logger?.warn('model-share: borrower stream failed on the Host', {
              hostId: this.transport.hostId,
              code: batch.finished.failure?.code ?? 'INTERNAL_ERROR',
            })
          }
          return
        }
        if (batch.done) return
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
      void this.transport.close(streamId).catch(() => undefined)
    }
  }
}
