/**
 * Borrower runtime: keep one registered provider per lending
 * Host in sync with what that Host currently lends.
 *
 * This is the only place that calls `ctx.llm.registerAdapter`. Registration is
 * disposable, so a Host going offline cleanly removes its provider from the
 * selector instead of leaving dead entries behind.
 */
import type { AdapterRegistrationHandle } from '@deepseek-ai/dsh-llm'
import type { SafeLogger } from '../logging.js'
import { RemoteModelAdapter, type BorrowTransport } from './adapter.js'
import type { SharedModel } from './protocol.js'
import type { ModelShareStoreFile } from './settings-store.js'

/** The part of `ctx.llm` this module needs. */
export interface LlmRegistryLike {
  registerAdapter(providers: string[], adapter: import('@deepseek-ai/dsh-llm').LlmAdapter): AdapterRegistrationHandle
}

/**
 * Provider ids must be stable, lowercase-ish route keys that cannot collide
 * with a real provider. A device name is display text, so the provider id is
 * derived from the Host device id and the display name is applied through
 * `providerInfo()`.
 */
export function providerIdForHost(hostId: string): string {
  const slug = hostId.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48)
  return `remote-${slug === '' ? 'host' : slug}`
}

/**
 * What this runtime needs from a transport: the call path only. The catalog is
 * not part of it — `reconcile` owns the model set and hands the adapter its own
 * accessor, so a transport never carries a catalog of its own.
 */
type TransportLink = Omit<BorrowTransport, 'models'>

export const MODEL_SHARE_SYNC_OK_MS = 60_000
export const MODEL_SHARE_SYNC_RETRY_MS = 15_000

export function modelShareSyncDue(last: number | undefined, successful: boolean | undefined, now: number): boolean {
  return last === undefined || now - last >= (successful === false ? MODEL_SHARE_SYNC_RETRY_MS : MODEL_SHARE_SYNC_OK_MS)
}

interface RegisteredHost {
  handle: AdapterRegistrationHandle
  models: SharedModel[]
  /** Shared with the adapter so a refresh updates its live catalog. */
  holder: {
    models: SharedModel[]
    current: TransportLink
    /**
     * Current display name for this Host. Kept beside the transport rather than
     * read from it, so renaming a source updates the provider label without
     * replacing the connection that may be carrying a live stream.
     */
    hostName: string
    streams: Map<string, TransportLink>
    retired: Set<TransportLink>
  }
  /**
   * The transport the adapter currently uses. `refresh` binds a fresh
   * transport each round; the previous one is released here so a
   * connection-holding transport drops its connection instead of leaking it.
   */
  transport?: TransportLink
}

/**
 * Outcome of the most recent sync attempt for one lending Host. The settings
 * UI renders this so a missing borrowed provider is never silent.
 */
export type BorrowerSyncOutcome =
  /** The provider is live in the local selector. */
  | 'registered'
  /** The source is disabled on this machine; no sync is attempted. */
  | 'disabled'
  /** The Host answered but lends nothing to this device (or stopped lending). */
  | 'host-disabled'
  /** The sync succeeded but the model selection ended up empty. */
  | 'no-models'
  /** The transport call failed; `error` carries the reason. */
  | 'failed'

/** One Host's borrow-side sync state, as reported by `describeBorrower()`. */
export interface BorrowerHostStatus {
  hostId: string
  /** Whether a provider for this Host is currently registered in the selector. */
  registered: boolean
  /** Models currently registered (0 when nothing is registered). */
  modelCount: number
  outcome: BorrowerSyncOutcome
  /** Failure reason when `outcome` is `'failed'`. */
  error?: string
}

interface HostSyncState {
  outcome: BorrowerSyncOutcome
  error?: string
}

export class BorrowerRuntime {
  private readonly registered = new Map<string, RegisteredHost>()
  /** Last sync outcome per Host, for the settings status line. */
  private readonly states = new Map<string, HostSyncState>()
  /**
   * Highest round that has already published a catalog, per Host.
   *
   * A round may publish only if no *newer* round has already done so. Comparing
   * against "started" would be wrong: two rounds can run back to back with each
   * finishing before the next starts, and the earlier one always finishes first.
   * The failure this guards is an old reply landing after a newer one already
   * took effect, so the committed round — not the started round — is the mark.
   */
  private readonly syncPublished = new Map<string, number>()
  /** Round counter per Host, bumped when a sync starts. */
  private readonly syncRound = new Map<string, number>()
  private closed = false

  constructor(
    private readonly llm: LlmRegistryLike,
    private readonly store: ModelShareStoreFile,
    private readonly logger?: SafeLogger,
  ) {}

  /**
   * Refresh one Host: ask what it lends, apply this machine's own selection,
   * and register/update/withdraw the provider accordingly.
   *
   * `transport` is supplied by the borrower runtime already bound to `hostId`,
   * so the adapter can issue `model.share.*` calls over the warm connection.
   * `models` is not part of it: `reconcile` owns the catalog and hands the
   * adapter its own accessor.
   */
  async refresh(
    hostId: string,
    hostName: string,
    transport: Omit<BorrowTransport, 'models' | 'hostName'> & {
      hostName?: string
    },
  ): Promise<void> {
    if (this.closed) return
    // Claim this round. A round may publish only while nothing newer has
    // already published, so a slow answer cannot land on top of a fresher one.
    const round = (this.syncRound.get(hostId) ?? 0) + 1
    this.syncRound.set(hostId, round)
    /**
     * Whether this round may still publish.
     *
     * True while no newer round has committed a result. A round that started
     * later but has not published yet does not block this one: they are ordered
     * by completion, which is what the catalog reflects.
     */
    const current = (): boolean => !this.closed && (this.syncPublished.get(hostId) ?? 0) < round
    /** Record this round as the published one. */
    const publish = (): void => {
      if (!this.closed) this.syncPublished.set(hostId, round)
    }
    /** Drop a superseded round's transport so its held connection cannot leak. */
    const releaseStale = (): void => {
      try {
        transport.release?.()
      } catch {
        // Best-effort close; the sync still stops.
      }
    }
    /**
     * Drop a transport that will not be registered.
     *
     * `list()` runs on the transport's own held connection, so a poll that ends
     * without a provider leaves that connection open. When nothing was
     * registered yet, `unregister` returns early and `activeHosts()` never
     * reports the Host, so the connection would survive until the runtime
     * shuts down. Release it here instead.
     */
    const dropTransport = (): void => {
      this.unregister(hostId)
      try {
        transport.release?.()
      } catch {
        // Releasing is best-effort; a failed close must not block the sync.
      }
    }
    const { borrower } = await this.store.read()
    // Another round may have started while the policy was read. Its transport
    // will never be used, so its held connection must be released here too —
    // otherwise a Host polled twice in quick succession leaks one connection.
    if (!current()) {
      releaseStale()
      return
    }
    const source = borrower.sources[hostId]
    if (source === undefined || !source.enabled) {
      publish()
      this.states.set(hostId, { outcome: 'disabled' })
      dropTransport()
      return
    }

    let lent: readonly SharedModel[]
    let incomplete = false
    try {
      const listed = await transport.list()
      // A round overtaken by a newer *published* result drops its answer, and
      // its transport along with it: the connection that transport holds would
      // otherwise stay open with nobody using it.
      if (!current()) {
        releaseStale()
        return
      }
      if (!listed.enabled) {
        publish()
        this.states.set(hostId, { outcome: 'host-disabled' })
        dropTransport()
        return
      }
      lent = listed.models
      incomplete = listed.incomplete === true
    } catch (error: unknown) {
      // A late failure must not withdraw a provider a newer round already
      // refreshed: the committed round owns the outcome.
      if (!current()) {
        releaseStale()
        return
      }
      publish()
      // A Host that stopped answering must not leave a dead provider behind.
      this.logger?.warn('model-share: model list failed, withdrawing provider', {
        hostId,
        reason: 'unavailable',
      })
      this.states.set(hostId, { outcome: 'failed', error: error instanceof Error ? error.message : String(error) })
      dropTransport()
      return
    }

    // The adapter only ever sees this bound object, so every optional hook the
    // caller supplied has to be carried across or it dies here: `onStale` is
    // how the adapter asks for an immediate resync, and `release` is how a
    // withdrawal drops the transport's held connection.
    const bound: TransportLink = {
      hostId,
      hostName,
      ...(transport.onStale === undefined ? {} : { onStale: transport.onStale }),
      list: () => transport.list(),
      ...(transport.copyImage === undefined ? {} : { copyImage: (ref, signal) => transport.copyImage!(ref, signal) }),
      open: request => transport.open(request),
      drain: (streamId, waitMs) => transport.drain(streamId, waitMs),
      close: streamId => transport.close(streamId),
      ...(transport.release === undefined ? {} : { release: transport.release }),
    }
    // Final claim before publishing: the committed round is the mark, so a
    // round whose answer arrives after a newer one already took effect drops
    // its models instead of applying them over the fresher catalog.
    if (!current()) {
      releaseStale()
      return
    }
    publish()
    await this.reconcile(hostId, hostName, bound, lent, incomplete)
  }

  /**
   * Withdraw a Host and make sure its transport's connection is dropped.
   *
   * `unregister` already releases the transport of a *registered* Host. When
   * nothing was registered (first sync, or a Host that never lent anything),
   * `unregister` returns early and the transport keeps the connection that
   * `list()` opened, so this releases it directly. Streams still running on a
   * previously registered transport are handled by `unregister`'s retire path.
   */
  private releaseIfUnregistered(hostId: string, transport: TransportLink): void {
    if (this.registered.has(hostId)) {
      this.unregister(hostId)
      return
    }
    try {
      transport.release?.()
    } catch {
      // Releasing is best-effort; a failed close must not block the sync.
    }
  }

  /**
   * Reconcile one Host's provider with the models it currently shares.
   *
   * `models` is what the Host shares, filtered only by the host-control switch
   * on the Host side — there is no per-device filtering to apply. This method
   * applies the *borrower's* own selection on top, so a user can hide a model
   * locally even while the Host still shares it.
   */
  async reconcile(
    hostId: string,
    hostName: string,
    transport: TransportLink,
    models: readonly SharedModel[],
    /** The Host could not read every catalog, so `models` is a partial view. */
    incomplete = false,
  ): Promise<void> {
    if (this.closed) return
    const { borrower } = await this.store.read()
    const source = borrower.sources[hostId]
    const providerId = providerIdForHost(hostId)

    // Not enabled locally: withdraw anything previously registered.
    if (source === undefined || !source.enabled) {
      this.states.set(hostId, { outcome: 'disabled' })
      this.releaseIfUnregistered(hostId, transport)
      return
    }

    // Borrowing has no model selection of its own: enabling a Host borrows
    // everything it shares.
    const selected = models

    /**
     * A partial view must never shrink the catalog.
     *
     * When one provider's catalog could not be read, the Host still answers
     * with the providers that did succeed, flagged `incomplete`. Applying that
     * would silently drop the failed provider's models from the picker — which
     * looks exactly like "the Host stopped sharing them", even though the Host
     * never said so. So while a registered provider exists, an incomplete view
     * is ignored wholesale and the previous catalog stays; the next complete
     * answer replaces it. Keeping the whole old set (rather than merging per
     * provider) also keeps this predictable: nothing is added or removed until
     * the Host gives a definitive answer.
     */
    if (incomplete && this.registered.has(hostId)) {
      // The connection stays warm and any live stream on it is untouched.
      this.states.set(hostId, { outcome: 'registered' })
      return
    }

    if (selected.length === 0) {
      this.states.set(hostId, { outcome: 'no-models' })
      this.releaseIfUnregistered(hostId, transport)
      return
    }

    const existing = this.registered.get(hostId)
    if (existing !== undefined) {
      // Same Host, same provider id: update the live catalog in place so the
      // selector keeps its position and any open session keeps working.
      const changed = existing.holder.models.length !== selected.length
        || selected.some((entry, index) => existing.holder.models[index]?.id !== entry.id)
      existing.holder.models = [...selected]
      existing.models = existing.holder.models
      // `holder` alone is invisible to the host: the model picker reads the
      // adapter registry, so announce the new catalog through a `replace`
      // (which republishes `llm/adapters-updated`). Skipped when nothing
      // changed, to avoid needless picker churn on every sync tick.
      if (changed) {
        try {
          existing.handle.replace([providerId])
        } catch {
          this.logger?.warn('model-share: catalog republish failed', {
            hostId,
            reason: 'unavailable',
          })
        }
      }
      // Rebind the transport: a connection-holding transport from the last
      // round is released before the new one takes over. `refresh` builds a
      // fresh bound object every round while the caller usually reuses one
      // underlying transport, so compare the release hooks: the same closure
      // means the same held connection, which must stay warm.
      if (existing.transport !== transport) {
        if (existing.transport !== undefined && existing.transport.release !== transport.release) {
          const previous = existing.transport
          if ([...existing.holder.streams.values()].some(link => link.release === previous.release)) existing.holder.retired.add(previous)
          else try { previous.release?.() } catch { /* best-effort */ }
        }
        existing.transport = transport
        existing.holder.current = transport
      }
      // The display name is independent of the connection: a rename must take
      // effect without touching the transport, which still carries any live
      // stream. Re-publish so the picker shows the new label.
      if (existing.holder.hostName !== hostName) {
        existing.holder.hostName = hostName
        try {
          existing.handle.replace([providerId])
        } catch {
          this.logger?.warn('model-share: provider rename republish failed', {
            hostId,
            reason: 'unavailable',
          })
        }
      }
      this.states.set(hostId, { outcome: 'registered' })
      return
    }

    const holder: RegisteredHost['holder'] = { models: [...selected], current: transport, hostName, streams: new Map(), retired: new Set() }
    const releaseRetired = (link: TransportLink): void => {
      if ([...holder.streams.values()].some(value => value.release === link.release)) return
      for (const retired of holder.retired) {
        if (retired.release !== link.release) continue
        holder.retired.delete(retired)
        try { retired.release?.() } catch { /* best-effort */ }
      }
    }
    const adapter = new RemoteModelAdapter({
      hostId,
      get hostName() { return holder.hostName },
      // The holder is the single source of truth for the catalog: `replace()`
      // on the registration cannot change model metadata, so reconcile writes
      // the new set here and the adapter reads it on every call.
      models: () => holder.models,
      // The stale hook has to reach the adapter, not stop at the bound object:
      // the adapter is what notices a missing model or a dropped connection.
      onStale: reason => holder.current.onStale?.(reason),
      list: () => holder.current.list(),
      // Follows `holder.current`, which is rebound on every reconcile, so a
      // transport replaced later still routes image copying correctly.
      copyImage: (ref, signal) => holder.current.copyImage?.(ref, signal)
        ?? Promise.reject(new Error('This Host transport cannot copy images.')),
      open: async request => {
        const link = holder.current
        holder.streams.set(request.streamId, link)
        try { return await link.open(request) } catch (error) {
          holder.streams.delete(request.streamId)
          releaseRetired(link)
          throw error
        }
      },
      drain: (streamId, waitMs) => (holder.streams.get(streamId) ?? holder.current).drain(streamId, waitMs),
      close: async streamId => {
        const link = holder.streams.get(streamId)
        holder.streams.delete(streamId)
        if (link !== undefined) {
          try { await link.close(streamId) } finally { releaseRetired(link) }
        }
      },
    }, this.logger)

    try {
      const handle = this.llm.registerAdapter([providerId], adapter)
      this.registered.set(hostId, { handle, models: holder.models, holder, transport })
      this.states.set(hostId, { outcome: 'registered' })
      this.logger?.info('model-share: borrower provider registered', {
        hostId,
        providerId,
        models: holder.models.length,
      })
    } catch (error: unknown) {
      this.logger?.warn('model-share: provider registration failed', {
        hostId,
        providerId,
        reason: 'unavailable',
      })
      this.states.set(hostId, {
        outcome: 'failed',
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  /** Withdraw one Host's provider. Safe to call when nothing is registered. */
  unregister(hostId: string): void {
    const existing = this.registered.get(hostId)
    if (existing === undefined) return
    try {
      existing.handle()
    } catch {
      // Disposal is best-effort; a stale handle must not block reconciliation.
    }
    // A connection-holding transport drops its held connection here.
    try {
      existing.transport?.release?.()
    } catch {
      // Release failures must not block withdrawal either.
    }
    for (const retired of existing.holder.retired) {
      try { retired.release?.() } catch { /* best-effort */ }
    }
    existing.holder.retired.clear()
    this.registered.delete(hostId)
    this.logger?.info('model-share: borrower provider withdrawn', { hostId })
  }

  /** Withdraw everything; used on plugin unload. */
  close(): void {
    this.closed = true
    this.states.clear()
    for (const hostId of [...this.registered.keys()]) this.unregister(hostId)
  }

  /** Hosts currently exposed in the local selector. */
  activeHosts(): string[] {
    return [...this.registered.keys()]
  }

  /**
   * Diagnostic snapshot for the settings UI: one entry per Host this runtime
   * has observed, covering both the latest sync outcome and what is currently
   * registered. Never throws; used read-only by `modelshare.get`.
   */
  describeBorrower(): BorrowerHostStatus[] {
    const hostIds = new Set<string>([...this.registered.keys(), ...this.states.keys()])
    return [...hostIds].map(hostId => {
      const existing = this.registered.get(hostId)
      const state = this.states.get(hostId)
      const outcome: BorrowerSyncOutcome = state?.outcome
        ?? (existing !== undefined ? 'registered' : 'disabled')
      return {
        hostId,
        registered: existing !== undefined,
        modelCount: existing?.models.length ?? 0,
        outcome,
        ...(state?.error === undefined ? {} : { error: state.error }),
      }
    })
  }
}
