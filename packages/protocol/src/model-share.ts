/**
 * [model-sharing] Wire contract for the cross-device model lending feature.
 *
 * All of this lives inside the existing ds-harness-remote Noise-encrypted
 * channel: the method names below are added to the Host RPC allowlist and the
 * capability is added to HOST_CAPABILITIES. Nothing here decrypts, proxies or
 * re-implements transport.
 */
import { z } from 'zod'

/**
 * The channel limit this feature sizes against.
 *
 * Mirrors `NEGOTIATED_SECURE_MESSAGE_BYTES` in the protocol index. It is
 * restated rather than imported because `index.ts` imports this module, so a
 * reverse import would create a cycle; a unit test pins the two together.
 */
export const MODEL_SHARE_CHANNEL_MESSAGE_BYTES = 16 * 1024 * 1024

/** Host capability announced through `harness.transport.describe`. */
export const MODEL_SHARE_CAPABILITY = 'model.share.v1'

/**
 * Base64 ceiling for one attached image.
 *
 * A `model.share.attach` call is a normal encrypted RPC, so its bound is the
 * channel's message limit — and that is not the 4 MiB default: both sides
 * negotiate `NEGOTIATED_SECURE_MESSAGE_BYTES` (16 MiB) through the
 * `remote.secure.16m.v1` capability during connection setup, which already
 * happens for the borrowed transport.
 *
 * Base64 expands by 4/3 and the JSON envelope adds some overhead, so the payload
 * limit leaves headroom rather than letting the transport reject an image the
 * Host would have accepted. It is expressed against the negotiated channel size
 * instead of a hand-picked number so raising that later raises this with it.
 *
 * The 4 MiB default only applies before negotiation; every borrowed transport
 * negotiates 16 MiB during connection setup.
 */
export const MODEL_SHARE_ATTACH_MAX_BASE64 = Math.floor(MODEL_SHARE_CHANNEL_MESSAGE_BYTES * 0.75)

/**
 * Raw-byte ceiling for one attached image, before base64 expansion.
 *
 * Derived from the base64 limit so the sender can reject an over-size image with
 * a specific message instead of letting the transport fail with a generic one.
 */
export const MODEL_SHARE_ATTACH_MAX_BYTES = Math.floor(MODEL_SHARE_ATTACH_MAX_BASE64 / 4) * 3

/**
 * Codes this feature originates itself.
 *
 * Provider failures are *not* classified: their own code is forwarded as-is
 * (see `modelShareFailureSchema`). Only the two below are produced by the
 * sharing layer — a generic failure fallback and the stream-buffer limit, which
 * is a property of this transport rather than a provider answer.
 */
export const MODEL_SHARE_FAILURE_CODES = {
  FAILED: 'MODEL_SHARE_HOST_FAILED',
  BUFFER_LIMIT: 'MODEL_SHARE_BUFFER_LIMIT',
} as const

/** RPC method names understood by the Host router. */
export const MODEL_SHARE_METHODS = [
  'model.share.list',
  'model.share.open',
  'model.share.chunk',
  'model.share.close',
  'model.share.attach',
] as const

export type ModelShareMethod = (typeof MODEL_SHARE_METHODS)[number]

/**
 * `model.share.attach` — hand one image to the Host so its messages can cite a
 * reference the Host can resolve.
 *
 * Image attachment ids are opaque handles into one machine's attachment store.
 * A borrower therefore cannot cite its own copy: the Host's model request would
 * fail with `ATTACHMENT_NOT_FOUND`. The bytes are sent instead and stored on the
 * Host, which answers with its own reference.
 *
 * `data` is base64 on the wire; the limit mirrors what one encrypted message can
 * carry, so an image that fits a normal plugin call fits here too.
 */
export const attachRequestSchema = z.object({
  mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
  data: z.string().min(1).max(MODEL_SHARE_ATTACH_MAX_BASE64),
}).strict()

/**
 * The reference the Host minted for a stored image.
 *
 * The full reference travels back, not just the id: the Host normalizes the
 * image on save, so `mediaType`, `bytes`, `width` and `height` describe the
 * *stored* object and may differ from what the borrower sent. A borrower that
 * spliced its own metadata onto the new id would build a reference that fails
 * the Host's own read-time validation.
 */
export const attachResponseSchema = z.object({
  image: z.object({
    attachmentId: z.string().min(1).max(256),
    mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
    bytes: z.number().int().positive(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    name: z.string().min(1).max(512).optional(),
    originalDimensions: z.object({
      width: z.number().int().positive(),
      height: z.number().int().positive(),
    }).strict().optional(),
  }).strict(),
}).strict()

export type AttachRequest = z.infer<typeof attachRequestSchema>

/**
 * One model the Host is willing to lend. `provider`/`model` are Host-local
 * identifiers; the borrowing side never learns anything about how the Host
 * authenticates to that provider.
 */
export const sharedModelSchema = z.object({
  /** Stable route key: `${provider}::${model}`. Also the borrower-facing model id. */
  id: z.string().min(1).max(256),
  provider: z.string().min(1).max(128),
  model: z.string().min(1).max(256),
  /** Display label, defaults to the raw model id. */
  name: z.string().min(1).max(256),
  contextWindow: z.number().int().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
  reasoningEfforts: z.array(z.string().min(1).max(64)).optional(),
  inputModalities: z.array(z.enum(['text', 'image'])).optional(),
}).strict()

export type SharedModel = z.infer<typeof sharedModelSchema>

/** `model.share.list` — no parameters. */
export const listRequestSchema = z.object({}).strict()

/**
 * `model.share.open` — start one streamed inference on the Host.
 *
 * The request carries only model identity and messages. There is deliberately
 * no provider credential, endpoint or header field here: the Host always uses
 * its own configured route.
 */
export const openRequestSchema = z.object({
  /** Stable route key from `model.share.list`. */
  modelId: z.string().min(1).max(256),
  /** Opaque correlation id chosen by the borrower, echoed back in chunks. */
  streamId: z.string().min(1).max(128),
  /** Normalized conversation passed to the Host's local LLM service. */
  messages: z.array(z.unknown()).min(1),
  system: z.string().optional(),
  tools: z.array(z.unknown()).optional(),
  temperature: z.number().optional(),
  maxTokens: z.number().int().positive().optional(),
  stop: z.array(z.string()).optional(),
  reasoningEffort: z.string().min(1).max(64).optional(),
}).strict()

export type OpenRequest = z.infer<typeof openRequestSchema>

/** `model.share.chunk` — pull the next batch of chunks for a stream. */
export const chunkRequestSchema = z.object({
  streamId: z.string().min(1).max(128),
  /** Long-poll budget; the Host answers `done: false` on expiry. */
  waitMs: z.number().int().min(0).max(30_000).optional(),
}).strict()

export type ChunkRequest = z.infer<typeof chunkRequestSchema>

/** `model.share.close` — cancel a stream and release Host resources. */
export const closeRequestSchema = z.object({
  streamId: z.string().min(1).max(128),
}).strict()

export type CloseRequest = z.infer<typeof closeRequestSchema>

export const modelShareListResponseSchema = z.object({
  enabled: z.boolean(),
  models: z.array(sharedModelSchema),
  /**
   * True when the Host could not read one or more provider catalogs, so
   * `models` is a partial (possibly empty) view rather than a definitive
   * answer. A borrower must not treat this as "the Host shares nothing": it
   * keeps its existing provider and streams and retries on the next sync.
   */
  incomplete: z.boolean().optional(),
}).strict()

export const modelShareOpenResponseSchema = z.object({
  streamId: z.string().min(1).max(128),
}).strict()

/**
 * Length bounds shared by the wire schema and the sender.
 *
 * The Host applies these before sending so a long provider string is truncated
 * rather than making the borrower's response parse fail — which would surface
 * the whole stream as a transport error.
 */
export const MODEL_SHARE_FAILURE_LIMITS = {
  code: 128,
  message: 4096,
  requestId: 256,
} as const

/**
 * A provider failure forwarded across the channel.
 *
 * Field-for-field the shape of the runtime's `LlmFailure`, because the borrower
 * hands this back to its own call path and DSH acts on more than the code and
 * message: `IMAGE_OFFLOAD_REQUIRED` + `offloadImages` drives automatic image
 * offload and retry, `providerRetryAfterMs` drives backoff, and `status` and
 * `requestId` are diagnostics. Dropping any of them here would make a borrowed
 * call behave differently from a local one.
 *
 * Bounds mirror the runtime's own validation so a malformed value is rejected
 * at the boundary rather than silently forwarded.
 */
export const modelShareFailureSchema = z.object({
  code: z.string().min(1).max(MODEL_SHARE_FAILURE_LIMITS.code),
  message: z.string().min(1).max(MODEL_SHARE_FAILURE_LIMITS.message),
  status: z.number().int().min(100).max(599).optional(),
  providerRetryAfterMs: z.number().positive().finite().optional(),
  requestId: z.string().min(1).max(MODEL_SHARE_FAILURE_LIMITS.requestId).optional(),
  offloadImages: z.number().int().positive().optional(),
}).strict()

export type ModelShareFailure = z.infer<typeof modelShareFailureSchema>

export const modelShareChunkResponseSchema = z.object({
  streamId: z.string().min(1).max(128),
  chunks: z.array(z.unknown()).max(513),
  done: z.boolean(),
  finished: z.object({
    reason: z.string(),
    failure: modelShareFailureSchema.optional(),
  }).strict().optional(),
}).strict()

export const modelShareCloseResponseSchema = z.object({ closed: z.boolean() }).strict()

/** Host sharing policy as reported to a borrower peer. */
export interface LendingPolicyView {
  enabled: boolean
  /** Models this peer may use. */
  models: readonly SharedModel[]
  /**
   * True when at least one provider catalog could not be read, so `models` is
   * not a definitive answer. Borrowers keep their current provider and any live
   * stream in this case instead of withdrawing.
   */
  incomplete?: boolean
}

export interface ChunkBatch {
  streamId: string
  /** Serialized StreamChunk values, opaque to the Host. */
  chunks: readonly unknown[]
  /** False when the long-poll expired without new chunks. */
  done: boolean
  /** Terminal reason when the stream has ended. */
  finished?: { reason: string; failure?: { code: string; message: string } }
}
