/**
 * Serve borrowed images to this machine's providers without writing them to disk.
 *
 * ## Why a service wrapper
 *
 * A provider adapter resolves an `ImageAttachmentRef` through
 * `ctx.get('attachments')`, whose only read is the durable store, and the
 * locked DSH runtime has no request-scoped attachment input on
 * `GenerateOptions`. The reference a borrower sends names bytes this machine
 * never stored, so without a seam the provider looks it up in the local store
 * and fails with `INVALID_ATTACHMENT_REF`.
 *
 * The seam is that read. While a borrowed call runs, its stream's registry is
 * consulted first; an id the registry does not own falls through to the
 * original method untouched, so this machine's own images and every other
 * caller behave exactly as before.
 *
 * ## Isolation
 *
 * Registries are per stream: `register` binds a resolver to one stream and
 * returns a disposer that drops only that entry, so a finishing call never
 * removes a concurrent call's images. Ids are the borrower's stream-qualified
 * ones (`ms-<uuid>:sha256:…`), which the local store can never mint, so
 * concurrent borrowed calls cannot resolve each other's bytes and a local call
 * cannot resolve a borrowed one.
 *
 * ## Lifetime
 *
 * One bridge serves the whole plugin, because the attachment service is a
 * singleton: wrapping it per connection would stack a closure on every
 * reconnect and could not be undone without breaking the others. `install`
 * patches it once and reports whether a readable service was found; the plugin
 * calls `dispose` on unload to restore the original method. Nothing here is
 * persisted.
 */

/** One image registered for a single borrowed request. */
export interface EphemeralImage {
  data: Uint8Array
  mediaType: string
  /** Encoded byte length of `data`, before any provider-side resize. */
  bytes: number
}

/** Resolve one id to bytes, or `undefined` when the registry does not own it. */
export type EphemeralResolve = (attachmentId: string) => EphemeralImage | undefined

/** One image read request as the provider path issues it. */
interface ImageReadRequest {
  attachmentId: string
  mediaType?: string
  bytes?: number
  width?: number
  height?: number
}

/** The single method this wrapper replaces. */
type ReadImageRequest = (
  ref: ImageReadRequest,
  target: unknown,
  signal?: AbortSignal,
) => Promise<Record<string, unknown>>

/** Whatever the mounted attachment service looks like from here. */
interface AttachmentServiceLike {
  readImageRequest?: ReadImageRequest
}

/**
 * The mounted attachment service patched to answer borrowed references.
 *
 * One instance serves the whole plugin. `install` is idempotent and `dispose`
 * restores the original method, so a reconnect never stacks wrappers.
 */
export class EphemeralAttachmentBridge {
  /** Per-stream resolvers, keyed by the stream they were registered for. */
  private readonly streams = new Map<string, EphemeralResolve>()
  private service?: AttachmentServiceLike
  private original?: ReadImageRequest
  private installed = false

  /**
   * Register one stream's resolver for as long as that stream lives.
   *
   * Returns a disposer that removes exactly this stream's entry: a finishing
   * call must not drop a concurrent call's images.
   */
  register(streamId: string, resolve: EphemeralResolve): () => void {
    this.streams.set(streamId, resolve)
    return () => {
      if (this.streams.get(streamId) === resolve) this.streams.delete(streamId)
    }
  }

  /**
   * Patch the service so a registered id resolves from memory.
   *
   * Returns whether the wrapper is in place. `false` means this machine has no
   * readable attachment service, which the Host must treat as "images cannot be
   * served" — never as success, or `attach` would accept bytes nothing can read.
   *
   * Idempotent: a second call keeps the first patch, because the original method
   * to restore is the one captured before any patching.
   */
  install(attachments: AttachmentServiceLike | undefined): boolean {
    if (this.installed) return true
    const original = attachments?.readImageRequest
    if (attachments === undefined || typeof original !== 'function') return false
    this.installed = true
    this.service = attachments
    this.original = original
    attachments.readImageRequest = (ref, target, signal) => {
      signal?.throwIfAborted()
      const borrowed = this.resolve(String(ref?.attachmentId ?? ''))
      // Anything this feature did not register belongs to the caller: hand it to
      // the untouched method so local images keep their normal behaviour.
      if (borrowed === undefined) return original.call(attachments, ref, target, signal)
      return Promise.resolve({
        attachment: ref,
        data: borrowed.data,
        mediaType: borrowed.mediaType,
        bytes: borrowed.bytes,
        width: ref.width !== undefined && ref.width > 0 ? ref.width : 1,
        height: ref.height !== undefined && ref.height > 0 ? ref.height : 1,
        depth: 'uchar',
        space: 'srgb',
        hasAlpha: false,
        variantId: `ephemeral:${ref.attachmentId}`,
      })
    }
    return true
  }

  /** Undo the patch and drop every stream. Safe to call more than once. */
  dispose(): void {
    if (this.service !== undefined && this.original !== undefined) {
      this.service.readImageRequest = this.original
    }
    this.service = undefined
    this.original = undefined
    this.installed = false
    this.streams.clear()
  }

  private resolve(attachmentId: string): EphemeralImage | undefined {
    for (const entry of this.streams.values()) {
      const hit = entry(attachmentId)
      if (hit !== undefined) return hit
    }
    return undefined
  }
}
