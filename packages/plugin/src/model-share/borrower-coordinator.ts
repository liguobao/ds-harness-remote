/**
 * Owns the borrow side of model sharing for exactly one Client runtime.
 *
 * Everything that has a lifetime lives here and nowhere else: the provider
 * registrations, the per-Host connection-holding transports, the sync timer,
 * the store watcher and the throttle state. `close()` is therefore the single
 * answer to "this configuration is going away" — a server switch calls it, and
 * so does plugin shutdown.
 *
 * Previously these pieces were scattered across `createRuntimes` closures and
 * three module-level variables, which is what let a borrow runtime outlive the
 * Client runtime that created it.
 */
import type { SafeLogger } from '../logging.js'
import type { HostLendingPolicy, ModelShareStoreFile } from './settings-store.js'
import { BorrowerRuntime, MODEL_SHARE_SYNC_RETRY_MS, modelShareSyncDue, type LlmRegistryLike } from './borrower.js'
import type { BorrowTransport } from './adapter.js'

/** The slice of `ClientModeRuntime` this coordinator drives. */
export interface BorrowClient {
  createModelShareTransport(hostId: string, hostName: string): BorrowTransport
  /**
   * Resolve a device's current display name.
   *
   * The Remote device directory is the source of truth, so borrowed model
   * labels match what the settings page shows. Returns `undefined` when the
   * name is not known — discovery disabled, offline and never cached — and the
   * caller falls back to whatever the policy last cached.
   */
  deviceName?(deviceId: string): Promise<string | undefined>
}

export interface BorrowerCoordinatorOptions {
  llm: LlmRegistryLike
  store: ModelShareStoreFile
  client: BorrowClient
  logger?: SafeLogger
  /** Aborts lending streams that lost authorization; owned by the lending side. */
  applyLendingPolicy?(policy: HostLendingPolicy): number
  /** False once the owning plugin is shutting down. */
  isClosed(): boolean
}

export class BorrowerCoordinator {
  private readonly borrower: BorrowerRuntime
  /** Connection-holding transports, one per lending Host. */
  private readonly transports = new Map<string, BorrowTransport>()
  /** Sync throttle: a working source refreshes slowly, a failing one quickly. */
  private readonly lastSyncAt = new Map<string, number>()
  /** Hosts currently being resynced after a stale-catalog signal. */
  private readonly staleHosts = new Set<string>()
  private readonly timer: ReturnType<typeof setInterval>
  private readonly stopWatching: () => void
  private closed = false

  constructor(private readonly options: BorrowerCoordinatorOptions) {
    this.borrower = new BorrowerRuntime(options.llm, options.store, options.logger)
    // A policy edit is a user action: reflect it immediately rather than on the
    // next periodic tick.
    this.stopWatching = options.store.watch(() => {
      void this.sync(true)
    })
    this.timer = setInterval(() => { void this.sync() }, MODEL_SHARE_SYNC_RETRY_MS)
    ;(this.timer as unknown as { unref?: () => void }).unref?.()
    void this.sync()
  }

  /** Refresh every configured source now (used by the settings endpoint). */
  resync(): Promise<void> {
    return this.sync(true)
  }

  /** Per-source borrow diagnostics for the settings view. */
  describe(): ReturnType<BorrowerRuntime['describeBorrower']> {
    return this.borrower.describeBorrower()
  }

  /**
   * Reconcile one round.
   *
   * `force` bypasses the throttle so a user action (enabling a source, editing
   * the policy, a stale-catalog signal from the adapter) takes effect at once
   * instead of up to a minute later.
   */
  private async sync(force = false): Promise<void> {
    if (this.closed || this.options.isClosed()) return
    const { borrower: policy } = await this.options.store.read()
    if (this.closed || this.options.isClosed()) return

    // Withdraw sources that are no longer configured, so disabling a source
    // takes effect without waiting for a restart.
    for (const hostId of this.transports.keys()) {
      if (policy.sources[hostId]?.enabled !== true) {
        this.borrower.unregister(hostId)
        try { this.transports.get(hostId)?.release?.() } catch { /* best-effort */ }
        this.transports.delete(hostId)
        this.lastSyncAt.delete(hostId)
      }
    }

    const now = Date.now()
    const statuses = new Map(this.borrower.describeBorrower().map(entry => [entry.hostId, entry]))
    const tasks: Promise<void>[] = []
    // Names resolved this round, so the policy cache can be brought up to date
    // in one write at the end instead of one write per device.
    const renamed = new Map<string, string>()
    for (const [hostId, source] of Object.entries(policy.sources)) {
      if (!source.enabled) continue
      const lastOk = statuses.get(hostId)?.outcome !== 'failed'
      if (!force && !modelShareSyncDue(this.lastSyncAt.get(hostId), lastOk, now)) continue
      this.lastSyncAt.set(hostId, now)
      // Prefer the device directory over the cached policy name: the borrower
      // shows "device / model", and that device label must match what the
      // Remote settings page shows for the same machine.
      const resolved = await this.options.client.deviceName?.(hostId).catch(() => undefined)
      if (this.closed || this.options.isClosed()) return
      const deviceName = resolved ?? source.hostName ?? hostId
      if (resolved !== undefined && resolved !== source.hostName) renamed.set(hostId, resolved)
      let transport = this.transports.get(hostId)
      if (transport === undefined) {
        transport = this.options.client.createModelShareTransport(hostId, deviceName)
        this.transports.set(hostId, transport)
      }
      tasks.push(this.borrower.refresh(hostId, deviceName, {
        ...transport,
        onStale: reason => {
          this.options.logger?.info('model-share: stale catalog detected', { hostId, reason })
          this.resyncStale(hostId)
        },
      }).catch(() => {
        if (!this.closed) this.lastSyncAt.delete(hostId)
      }))
    }
    await Promise.all(tasks)

    // Persist the names the directory reported. Without this the cached label
    // would keep the name a device had when the source was first enabled, which
    // is what made a renamed device look like a different, offline machine.
    if (renamed.size > 0) {
      try {
        await this.options.store.update(current => {
          const sources = { ...current.borrower.sources }
          for (const [hostId, name] of renamed) {
            const existing = sources[hostId]
            // Skip if the source vanished or changed while syncing.
            if (existing === undefined || existing.hostName === name) continue
            sources[hostId] = { ...existing, hostName: name }
          }
          return { ...current, borrower: { sources } }
        })
      } catch {
        // A failed cache write only costs a stale label until the next sync.
      }
    }
  }

  /** Refresh one Host immediately, collapsing concurrent stale signals. */
  private resyncStale(hostId: string): void {
    if (this.staleHosts.has(hostId)) return
    this.staleHosts.add(hostId)
    void this.sync(true).finally(() => this.staleHosts.delete(hostId))
  }

  /**
   * Dispose everything this coordinator owns.
   *
   * Idempotent, and safe to call while a sync round is in flight: transports are
   * released so their held connections close, and the provider registrations are
   * withdrawn so a stale provider cannot linger in the selector.
   */
  close(): void {
    if (this.closed) return
    this.closed = true
    clearInterval(this.timer)
    try { this.stopWatching() } catch { /* best-effort */ }
    for (const transport of this.transports.values()) {
      try { transport.release?.() } catch { /* best-effort */ }
    }
    this.transports.clear()
    this.lastSyncAt.clear()
    this.staleHosts.clear()
    this.borrower.close()
  }
}
