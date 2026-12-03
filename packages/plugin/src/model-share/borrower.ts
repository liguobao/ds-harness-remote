/**
 * [model-sharing] Borrower runtime: keep one registered provider per lending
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

interface RegisteredHost {
  handle: AdapterRegistrationHandle
  models: SharedModel[]
  /** Shared with the adapter so a refresh updates its live catalog. */
  holder: { models: SharedModel[] }
}

export class BorrowerRuntime {
  private readonly registered = new Map<string, RegisteredHost>()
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
   */
  async refresh(
    hostId: string,
    hostName: string,
    transport: Omit<BorrowTransport, 'models' | 'hostName'> & {
      hostName?: string
      /** Ask the Host what it currently lends to this device. */
      list(): Promise<{ enabled: boolean; models: readonly SharedModel[] }>
    },
  ): Promise<void> {
    if (this.closed) return
    const { borrower } = await this.store.read()
    const source = borrower.sources[hostId]
    if (source === undefined || !source.enabled) {
      this.unregister(hostId)
      return
    }

    let lent: readonly SharedModel[]
    try {
      const listed = await transport.list()
      if (!listed.enabled) {
        this.unregister(hostId)
        return
      }
      lent = listed.models
    } catch (error: unknown) {
      // A Host that stopped answering must not leave a dead provider behind.
      this.logger?.warn('model-share: model list failed, withdrawing provider', {
        hostId,
        reason: error instanceof Error ? error.name : 'unknown',
      })
      this.unregister(hostId)
      return
    }

    const bound: BorrowTransport = {
      hostId,
      hostName,
      models: () => [],
      open: request => transport.open(request),
      drain: (streamId, waitMs) => transport.drain(streamId, waitMs),
      close: streamId => transport.close(streamId),
    }
    await this.reconcile(hostId, hostName, bound, lent)
  }

  /**
   * Reconcile one Host's provider with the models it currently lends.
   *
   * `models` is already filtered by the Host for this device. This method
   * applies the *borrower's* own selection on top, so a user can disable a
   * model locally even when the Host still lends it.
   */
  async reconcile(hostId: string, hostName: string, transport: BorrowTransport, models: readonly SharedModel[]): Promise<void> {
    if (this.closed) return
    const { borrower } = await this.store.read()
    const source = borrower.sources[hostId]
    const providerId = providerIdForHost(hostId)

    // Not enabled locally: withdraw anything previously registered.
    if (source === undefined || !source.enabled) {
      this.unregister(hostId)
      return
    }

    const selected = source.models.length === 0
      ? models
      : models.filter(entry => source.models.includes(entry.id))

    if (selected.length === 0) {
      this.unregister(hostId)
      return
    }

    const existing = this.registered.get(hostId)
    if (existing !== undefined) {
      // Same Host, same provider id: update the live catalog in place so the
      // selector keeps its position and any open session keeps working.
      existing.holder.models = [...selected]
      existing.models = existing.holder.models
      return
    }

    const holder: { models: SharedModel[] } = { models: [...selected] }
    const adapter = new RemoteModelAdapter({
      hostId,
      hostName,
      // The holder is the single source of truth for the catalog: `replace()`
      // on the registration cannot change model metadata, so reconcile writes
      // the new set here and the adapter reads it on every call.
      models: () => holder.models,
      open: request => transport.open(request),
      drain: (streamId, waitMs) => transport.drain(streamId, waitMs),
      close: streamId => transport.close(streamId),
    }, this.logger)

    try {
      const handle = this.llm.registerAdapter([providerId], adapter)
      this.registered.set(hostId, { handle, models: holder.models, holder })
      this.logger?.info('model-share: borrower provider registered', {
        hostId,
        providerId,
        models: holder.models.length,
      })
    } catch (error: unknown) {
      this.logger?.warn('model-share: provider registration failed', {
        hostId,
        providerId,
        reason: error instanceof Error ? error.message : 'unknown',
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
    this.registered.delete(hostId)
    this.logger?.info('model-share: borrower provider withdrawn', { hostId })
  }

  /** Withdraw everything; used on plugin unload. */
  close(): void {
    this.closed = true
    for (const hostId of [...this.registered.keys()]) this.unregister(hostId)
  }

  /** Hosts currently exposed in the local selector. */
  activeHosts(): string[] {
    return [...this.registered.keys()]
  }
}
