/**
 * Serve borrowed images to this machine's provider path without writing them.
 *
 * ## Why a service patch
 *
 * A provider adapter resolves image references through
 * `ctx.get('attachments')`, whose read only exists as a durable store, and
 * `GenerateOptions` has no field for request-scoped bytes. DSH deep-freezes
 * agent-loop requests, so a `llm/stream` listener cannot add one either. That
 * leaves the attachment service's own read as the only seam a plugin can reach.
 *
 * ## Registry, not a single slot
 *
 * The wrapper is installed **once** and stays installed; it routes by attachment
 * id into a registry. An id carries the stream it was registered under
 * (`ms-<uuid>:<localId>`), so:
 *
 * - two borrowed calls never resolve each other's bytes — different streams, so
 *   different ids, even for the same picture;
 * - a finishing call only removes its own entries, so it cannot uninstall the
 *   seam another call is using;
 * - there is no install/uninstall race, so no path can leave the service broken.
 *
 * Requests this machine starts on its own are unaffected: their ids are not in
 * the registry, so they fall through to the untouched original read.
 *
 * ## Known limits
 *
 * `width`/`height` come from the registered reference rather than being derived
 * from the provider's requested target, so a route that resizes or re-encodes
 * images sees the source dimensions. That is adequate for the accepted set of
 * screen-sized pictures and is the part a request-level override would replace
 * outright. Nothing else here depends on timing.
 *
 * The clean fix remains a request-level attachment override in `GenerateOptions`;
 * this file should be deleted when that lands.
 */

/** One image registered under a per-stream id. */
export interface EphemeralImage {
  data: Uint8Array
  mediaType: string
  bytes: number
}

/** One image read request as the provider path issues it. */
interface ImageReadRequest {
  attachmentId: string
  width?: number
  height?: number
}

/** The single method this bridge wraps. */
type ReadImageRequest = (ref: ImageReadRequest, target: unknown, signal?: AbortSignal) => Promise<Record<string, unknown>>

/** Whatever the mounted attachment service looks like from here. */
interface AttachmentServiceLike {
  readImageRequest?: ReadImageRequest
}

/**
 * A registry of borrowed images plus the seam that serves them.
 *
 * One instance lives for the plugin's lifetime; entries are added per `attach`
 * and removed when their stream is released.
 */
export class EphemeralImageRegistry {
  private readonly entries = new Map<string, EphemeralImage>()
  private restore?: () => void
  private attached = false

  /** Bytes for one id, or `undefined` when it is not a borrowed reference. */
  resolve(attachmentId: string): EphemeralImage | undefined {
    return this.entries.get(attachmentId)
  }

  add(attachmentId: string, image: EphemeralImage): void {
    this.entries.set(attachmentId, image)
  }

  /** Drop exactly the ids one stream registered; other streams keep theirs. */
  removeStream(streamId: string): number {
    const prefix = `${streamId}:`
    let removed = 0
    for (const id of this.entries.keys()) {
      if (id.startsWith(prefix)) {
        this.entries.delete(id)
        removed += 1
      }
    }
    return removed
  }

  get size(): number {
    return this.entries.size
  }

  /**
   * Install the read wrapper on the mounted service, once.
   *
   * Called when a lending connection starts. A machine with no attachment
   * service cannot serve images at all, so this degrades to a no-op rather than
   * failing the connection.
   */
  attachTo(attachments: AttachmentServiceLike | undefined): void {
    if (this.attached) return
    const original = attachments?.readImageRequest
    if (attachments === undefined || typeof original !== 'function') return
    this.attached = true
    attachments.readImageRequest = (ref, target, signal) => {
      const borrowed = this.resolve(String(ref?.attachmentId ?? ''))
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
    this.restore = () => {
      attachments.readImageRequest = original
    }
  }

  /** Undo the wrapper; safe to call more than once. */
  dispose(): void {
    this.restore?.()
    this.restore = undefined
    this.attached = false
    this.entries.clear()
  }
}
