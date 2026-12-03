/**
 * [model-sharing] Wire contract for the cross-device model lending feature.
 *
 * All of this lives inside the existing ds-harness-remote Noise-encrypted
 * channel: the method names below are added to the Host RPC allowlist and the
 * capability is added to HOST_CAPABILITIES. Nothing here decrypts, proxies or
 * re-implements transport.
 */
import { z } from 'zod'

/** Host capability announced through `harness.transport.describe`. */
export const MODEL_SHARE_CAPABILITY = 'model.share.v1'

/** RPC method names understood by the Host router. */
export const MODEL_SHARE_METHODS = [
  'model.share.list',
  'model.share.open',
  'model.share.chunk',
  'model.share.close',
  'model.share.config',
] as const

export type ModelShareMethod = (typeof MODEL_SHARE_METHODS)[number]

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
  /** Optional upstream promo/availability badge text, passed through verbatim. */
  badge: z.string().max(128).optional(),
}).strict()

export type SharedModel = z.infer<typeof sharedModelSchema>

/** `model.share.list` — no parameters. */
export const listRequestSchema = z.object({}).strict()

/**
 * `model.share.config` — Host answers with its lending policy so the borrower
 * can render "what am I allowed to use" without guessing.
 */
export const configRequestSchema = z.object({}).strict()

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
  /** Normalized conversation. Kept loose: the Host re-validates structure. */
  messages: z.array(z.unknown()).min(1),
  tools: z.array(z.unknown()).optional(),
  temperature: z.number().optional(),
  maxTokens: z.number().int().positive().optional(),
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

/** Host lending policy as reported to a borrower peer. */
export interface LendingPolicyView {
  enabled: boolean
  /** Models this peer may use, already filtered by the Host for this device. */
  models: readonly SharedModel[]
  /** True when the Host has a global concurrency slot free right now. */
  accepting: boolean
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
