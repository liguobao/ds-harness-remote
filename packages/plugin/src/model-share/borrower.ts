/**
 * Borrower runtime: keep the borrowed-model catalog in sync with what each
 * lending Host currently lends.
 *
 * This is the only place that calls `ctx.llm.registerAdapter`, and it does so
 * exactly once: DSH allows one adapter per provider id, so every Host is served
 * by a single aggregate adapter under {@link REMOTE_HOST_PROVIDER_ID}. Adding a
 * Host attaches its transport; removing one detaches it, so a source going away
 * drops only its own models instead of the whole provider.
 */
import type { AdapterRegistrationHandle } from '@deepseek-ai/dsh-llm'
import type { SafeLogger } from '../logging.js'
import { REMOTE_HOST_PROVIDER_ID, RemoteModelAdapter, type BorrowTransport } from './adapter.js'
import type { SharedModel } from './protocol.js'
import type { ModelShareStoreFile } from './settings-store.js'

/** The part of `ctx.llm` this module needs. */
export interface LlmRegistryLike {
  registerAdapter(providers: string[], adapter: import('@deepseek-ai/dsh-llm').LlmAdapter): AdapterRegistrationHandle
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

function sameStringList(left: readonly string[] | undefined, right: readonly string[] | undefined): boolean {
  if (left === undefined || right === undefined) return left === right
  return left.length === right.length && left.every((value, index) => value === right[index])
}

/**
 * A catalog refresh must republish when anything the picker or the call path
 * reads changes, not just when models are added or removed. Same-id edits to
 * the label, context window, output limit, reasoning efforts or input
 * modalities all change what a user can select or what a call may send.
 */
function sameSharedModel(left: SharedModel | undefined, right: SharedModel): boolean {
  return left !== undefined
    && left.id === right.id
    && left.name === right.name
    && left.contextWindow === right.contextWindow
    && left.maxTokens === right.maxTokens
    && sameStringList(left.reasoningEfforts, right.reasoningEfforts)
    && sameStringList(left.inputModalities, right.inputModalities)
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
  /** Safe model labels for the settings page, copied from the registered catalog. */
  models: Array<{ id: string; name: string }>
  outcome: BorrowerSyncOutcome
  /** Failure reason when `outcome` is `'failed'`. */
  error?: string
  errorCode?: string
}

interface HostSyncState {
  outcome: BorrowerSyncOutcome
  error?: string
  errorCode?: string
}

function syncErrorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

export class BorrowerRuntime {
  private readonly registered = new Map<string, RegisteredHost>()
  /** Enabled sources keep their connection even while their catalog is empty. */
  private readonly idleTransports = new Map<string, Pick<BorrowTransport, 'release'>>()
  /**
   * The one adapter registered under {@link REMOTE_HOST_PROVIDER_ID}.
   *
   * DSH permits a single registration per provider id, so every Host is served
   * by this instance rather than each getting its own provider.
   */
  private aggregate: RemoteModelAdapter | undefined
  private aggregateHandle: AdapterRegistrationHandle | undefined
  /** Last sync outcome per Host, for the settings status line. */
  private readonly states = new Map<string, HostSyncState>()
  /** Monotonic per-host sync epoch so slow older refreshes cannot overwrite newer state. */
  private readonly hostEpochs = new Map<string, number>()
  /** Latest transport release callback seen per Host so shared transports are not closed when superseded. */
  private readonly latestTransportRelease = new Map<string, (() => void) | undefined>()
  private closed = false

  constructor(
    private readonly llm: LlmRegistryLike,
    private readonly store: ModelShareStoreFile,
    private readonly logger?: SafeLogger,
  ) {}

  private bumpHostEpoch(hostId: string): number {
    const next = (this.hostEpochs.get(hostId) ?? 0) + 1
    this.hostEpochs.set(hostId, next)
    return next
  }

  private isCurrentEpoch(hostId: string, epoch: number): boolean {
    return !this.closed && this.hostEpochs.get(hostId) === epoch
  }

  async refresh(
    hostId: string,
    hostName: string,
    transport: Omit<BorrowTransport, 'models' | 'hostName'> & {
      hostName?: string
    },
  ): Promise<void> {
    if (this.closed) return
    const epoch = this.bumpHostEpoch(hostId)
    this.latestTransportRelease.set(hostId, transport.release)
    const releaseStale = (): void => this.releaseIfSuperseded(hostId, transport)
    const dropTransport = (): void => {
      this.releaseIfUnregistered(hostId, transport)
    }
    const { borrower } = await this.store.read()
    if (!this.isCurrentEpoch(hostId, epoch)) {
      releaseStale()
      return
    }
    const source = borrower.sources[hostId]
    if (source === undefined || !source.enabled) {
      this.states.set(hostId, { outcome: 'disabled' })
      dropTransport()
      return
    }

    let lent: readonly SharedModel[]
    let incomplete = false
    try {
      const listed = await transport.list()
      if (!this.isCurrentEpoch(hostId, epoch)) {
        releaseStale()
        return
      }
      if (!listed.enabled) {
        this.states.set(hostId, { outcome: 'host-disabled' })
        this.unregister(hostId, null, transport)
        return
      }
      lent = listed.models
      incomplete = listed.incomplete === true
    } catch (error: unknown) {
      if (!this.isCurrentEpoch(hostId, epoch)) {
        releaseStale()
        return
      }
      // A Host that stopped answering must not leave a dead provider behind.
      this.logger?.warn('model-share: model list failed, withdrawing provider', {
        hostId,
        reason: 'unavailable',
      })
      this.states.set(hostId, { outcome: 'failed', error: error instanceof Error ? error.message : String(error), errorCode: syncErrorCode(error) })
      dropTransport()
      return
    }

    const bound: TransportLink = {
      hostId,
      hostName,
      ...(transport.onStale === undefined ? {} : { onStale: transport.onStale }),
      list: () => transport.list(),
      ...(transport.copyImage === undefined ? {} : { copyImage: (ref, streamId, signal) => transport.copyImage!(ref, streamId, signal) }),
      open: (request, signal) => transport.open(request, signal),
      drain: (streamId, waitMs) => transport.drain(streamId, waitMs),
      close: streamId => transport.close(streamId),
      ...(transport.release === undefined ? {} : { release: transport.release }),
    }
    await this.reconcileWithEpoch(hostId, hostName, bound, lent, incomplete, epoch)
  }

  /** Withdraw failed or disabled sources, including a connection with no provider. */
  private releaseIfUnregistered(hostId: string, transport: Pick<BorrowTransport, 'release'>): void {
    const releases = new Set([this.registered.get(hostId)?.transport?.release, this.idleTransports.get(hostId)?.release])
    this.unregister(hostId, null)
    if (!releases.has(transport.release)) {
      try { transport.release?.() } catch { /* best-effort */ }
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
    const epoch = this.bumpHostEpoch(hostId)
    await this.reconcileWithEpoch(hostId, hostName, transport, models, incomplete, epoch)
  }

  private releaseIfSuperseded(hostId: string, transport: Pick<BorrowTransport, 'release'>): void {
    const activeRelease = this.latestTransportRelease.get(hostId) ?? this.registered.get(hostId)?.transport?.release
    if (activeRelease !== undefined && activeRelease === transport.release) return
    try {
      transport.release?.()
    } catch {
      // Best-effort close; the sync still stops.
    }
  }

  private async reconcileWithEpoch(
    hostId: string,
    hostName: string,
    transport: TransportLink,
    models: readonly SharedModel[],
    incomplete: boolean,
    epoch: number,
  ): Promise<void> {
    if (!this.isCurrentEpoch(hostId, epoch)) {
      this.releaseIfSuperseded(hostId, transport)
      return
    }
    const { borrower } = await this.store.read()
    if (!this.isCurrentEpoch(hostId, epoch)) {
      this.releaseIfSuperseded(hostId, transport)
      return
    }
    const source = borrower.sources[hostId]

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
      this.unregister(hostId, null, transport)
      return
    }

    const idle = this.idleTransports.get(hostId)
    this.idleTransports.delete(hostId)
    if (idle?.release !== transport.release) {
      try { idle?.release?.() } catch { /* best-effort */ }
    }
    const existing = this.registered.get(hostId)
    if (existing !== undefined) {
      // Same Host, same provider id: update the live catalog in place so the
      // selector keeps its position and any open session keeps working.
      const changed = existing.holder.models.length !== selected.length
        || selected.some((entry, index) => !sameSharedModel(existing.holder.models[index], entry))
      existing.holder.models = [...selected]
      existing.models = existing.holder.models
      // `holder` alone is invisible to the host: the model picker reads the
      // adapter registry, so announce the new catalog through a `replace`
      // (which republishes `llm/adapters-updated`). Skipped when nothing
      // changed, to avoid needless picker churn on every sync tick.
      if (changed) {
        try {
          existing.handle.replace([REMOTE_HOST_PROVIDER_ID])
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
          existing.handle.replace([REMOTE_HOST_PROVIDER_ID])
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
    // A stable per-Host facade over the connection. The aggregated adapter
    // holds one of these per device; `holder.current` is rebound on every sync
    // so a replaced connection keeps serving the same facade.
    const bound: BorrowTransport = {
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
      copyImage: async (ref, streamId, signal) => {
        const link = holder.current
        if (link.copyImage === undefined) throw new Error('This Host transport cannot copy images.')
        if (!holder.streams.has(streamId)) holder.streams.set(streamId, link)
        return link.copyImage(ref, streamId, signal)
      },
      open: async (request, signal) => {
        const link = holder.streams.get(request.streamId) ?? holder.current
        holder.streams.set(request.streamId, link)
        try { return await link.open(request, signal) } catch (error) {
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
    }

    try {
      // One registration serves every Host. A second `registerAdapter` on the
      // same provider id throws DUPLICATE_ADAPTER, so the aggregated adapter is
      // created once and each sync only swaps in that Host's transport.
      const existingAggregate = this.aggregate
      if (existingAggregate === undefined) {
        // Seed the catalog *before* registering: DSH reads the adapter's models
        // as soon as it is registered, and an empty adapter would publish an
        // empty provider that only a later republish could fix.
        const fresh = new RemoteModelAdapter([], this.logger)
        fresh.addSource(bound)
        const handle = this.llm.registerAdapter([REMOTE_HOST_PROVIDER_ID], fresh)
        // Only commit the shared state once registration succeeded. Assigning
        // beforehand would leave `aggregate` set with no handle after a failed
        // attempt, and every later retry would skip registration for good.
        this.aggregate = fresh
        this.aggregateHandle = handle
      } else {
        existingAggregate.addSource(bound)
        // Adding a Host changes the catalog, and the picker reads the adapter
        // registry: without a republish the new models stay invisible.
        this.republishCatalog()
      }
      this.registered.set(hostId, { handle: this.aggregateHandle!, models: holder.models, holder, transport })
      this.states.set(hostId, { outcome: 'registered' })
      this.logger?.info('model-share: borrower provider registered', {
        hostId,
        providerId: REMOTE_HOST_PROVIDER_ID,
        models: holder.models.length,
      })
    } catch (error: unknown) {
      this.idleTransports.set(hostId, transport)
      this.logger?.warn('model-share: provider registration failed', {
        hostId,
        providerId: REMOTE_HOST_PROVIDER_ID,
        reason: 'unavailable',
      })
      this.states.set(hostId, {
        outcome: 'failed',
        error: error instanceof Error ? error.message : String(error),
        errorCode: syncErrorCode(error),
      })
    }
  }

  /** Withdraw one Host's provider. Safe to call when nothing is registered. */
  unregister(hostId: string, outcome: BorrowerSyncOutcome | null = 'disabled', keepConnection?: Pick<BorrowTransport, 'release'>): void {
    this.bumpHostEpoch(hostId)
    if (outcome !== null) this.states.set(hostId, { outcome })
    const idle = this.idleTransports.get(hostId)
    this.idleTransports.delete(hostId)
    if (idle?.release !== keepConnection?.release) {
      try { idle?.release?.() } catch { /* best-effort */ }
    }
    if (keepConnection !== undefined) this.idleTransports.set(hostId, keepConnection)
    const existing = this.registered.get(hostId)
    if (existing === undefined) return
    // Only this Host leaves the catalog: the registration itself is shared by
    // every device, so disposing it here would withdraw the other Hosts too.
    this.aggregate?.removeSource(hostId)
    // Removing models must still cancel their streams, but an enabled source
    // keeps the authenticated connection for catalog refresh and diagnostics.
    for (const [streamId, link] of existing.holder.streams) {
      void link.close(streamId).catch(() => undefined)
    }
    existing.holder.streams.clear()
    if (existing.transport?.release !== keepConnection?.release) {
      try { existing.transport?.release?.() } catch { /* best-effort */ }
    }
    for (const retired of existing.holder.retired) {
      try { retired.release?.() } catch { /* best-effort */ }
    }
    existing.holder.retired.clear()
    this.registered.delete(hostId)
    this.republishCatalog()
    this.logger?.info('model-share: borrower provider withdrawn', { hostId })
  }

  /**
   * Announce the aggregated catalog after a Host joined or left.
   *
   * The picker reads the adapter registry, so membership changes have to go
   * through `replace`; without it a newly borrowed Host would not surface until
   * an unrelated republish happened to occur.
   */
  private republishCatalog(): void {
    try {
      this.aggregateHandle?.replace([REMOTE_HOST_PROVIDER_ID])
    } catch {
      this.logger?.warn('model-share: catalog republish failed', { reason: 'unavailable' })
    }
  }

  /** Withdraw everything; used on plugin unload. */
  close(): void {
    this.closed = true
    for (const hostId of new Set([...this.registered.keys(), ...this.idleTransports.keys()])) this.unregister(hostId)
    // Every Host is gone, so the shared registration has nothing left to serve.
    try {
      this.aggregateHandle?.()
    } catch {
      // Disposal is best-effort; a stale handle must not block teardown.
    }
    this.aggregateHandle = undefined
    this.aggregate = undefined
    this.states.clear()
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
        models: existing?.models.map(({ id, name }) => ({ id, name })) ?? [],
        outcome,
        ...(state?.error === undefined ? {} : { error: state.error }),
        ...(state?.errorCode === undefined ? {} : { errorCode: state.errorCode }),
      }
    })
  }
}
