import { friendlyError } from '../lib/errors'
import { saveFavoriteWorkspaces, saveRecentWorkspaces } from '../services/storage'
import type { DeviceIdentity, WorkspaceShortcut } from '../types'
import type { AppState, StoreAccess } from './store-state'

type ShortcutList = 'favorites' | 'recent'

/** Serializes account-scoped local preference writes with account transitions.
 * Network directory lookups remain outside the queue. */
export class AccountEffects {
  private tail: Promise<unknown> = Promise.resolve()
  private generation = 0
  private confirmationOwner: object = {}

  // Reconnects retain acknowledged IDs. A real account or identity change
  // detaches even acknowledgements that arrive after local data was cleared.
  get receiptOwner(): object { return this.confirmationOwner }

  private changes = 0
  private shortcutOwner: { baseUrl: string | undefined; account: string | undefined; identity: DeviceIdentity | undefined } | undefined
  private shortcutOwnerRevision = 0
  private members: Set<string> | undefined
  private readonly forgotten = new Set<string>()
  // A committed deletion updates memory even if SecureStore is unavailable.
  // Track dirty lists and the error actually shown, not an arbitrary field error.
  private readonly shortcutCleanup = new Set<ShortcutList>()
  private displayedShortcutCleanupError: string | undefined

  needsShortcutCleanup(list: ShortcutList): boolean { return this.shortcutCleanup.has(list) }

  reportShortcutCleanupError(message: string): void {
    this.displayedShortcutCleanupError = message
  }

  clearShortcutCleanup(): void {
    this.shortcutCleanup.clear()
    this.displayedShortcutCleanupError = undefined
  }

  /** Called only inside run(): complete any pending local retry on every successful write. */
  async writeShortcuts(list: ShortcutList, items: WorkspaceShortcut[], set: StoreAccess['set']): Promise<void> {
    const next = items.filter(item => this.allowsHost(item.deviceId))
    if (list === 'favorites') await saveFavoriteWorkspaces(next)
    else await saveRecentWorkspaces(next)
    this.shortcutCleanup.delete(list)
    const repairedError = this.shortcutCleanup.size === 0 ? this.displayedShortcutCleanupError : undefined
    if (this.shortcutCleanup.size === 0) this.displayedShortcutCleanupError = undefined
    set(state => ({
      ...(list === 'favorites' ? { favoriteWorkspaces: next } : { recentWorkspaces: next }),
      ...(repairedError !== undefined && state.error === repairedError ? { error: undefined } : {}),
    }))
  }

  /** Remote deletion is already confirmed; update memory and retry only local writes.
   * The caller owns the account queue. Never repeat the remote mutation. */
  async pruneCommittedShortcuts(
    { get, set }: StoreAccess,
    keep: (item: WorkspaceShortcut) => boolean,
    current: () => boolean,
  ): Promise<string | undefined> {
    if (!current()) return undefined
    const { favoriteWorkspaces, recentWorkspaces } = get()
    const favorites = favoriteWorkspaces.filter(keep)
    const recent = recentWorkspaces.filter(keep)
    const favoriteChanged = favorites.length !== favoriteWorkspaces.length
    const recentChanged = recent.length !== recentWorkspaces.length
    if (favoriteChanged) this.shortcutCleanup.add('favorites')
    if (recentChanged) this.shortcutCleanup.add('recent')
    if (favoriteChanged || recentChanged) set({
      ...(favoriteChanged ? { favoriteWorkspaces: favorites } : {}),
      ...(recentChanged ? { recentWorkspaces: recent } : {}),
    })
    let cleanupError: string | undefined
    for (const list of ['favorites', 'recent'] as const) {
      if (!current()) return cleanupError
      if (!this.needsShortcutCleanup(list)) continue
      try {
        await this.writeShortcuts(list, list === 'favorites' ? favorites : recent, set)
      } catch (error) {
        cleanupError ??= friendlyError(error)
      }
    }
    if (current() && cleanupError !== undefined) {
      this.reportShortcutCleanupError(cleanupError)
      set({ error: cleanupError })
    }
    return cleanupError
  }

  run<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.tail.then(operation)
    this.tail = next.catch(() => undefined)
    return next
  }

  /** Reauth clears credentials/account while keeping the existing shortcut
   * lists. Retain their actual owner until a different account, server or
   * device identity is published; never accept a later switch back as the old
   * transaction. Called under the queue around account transitions. */
  observeShortcutOwner({ config, identity }: Pick<AppState, 'config' | 'identity'>): void {
    const baseUrl = config?.baseUrl
    const account = config?.account
    const owner = this.shortcutOwner
    if (owner === undefined || owner.baseUrl !== baseUrl || owner.identity !== identity
      || (account !== undefined && owner.account !== account)) {
      this.shortcutOwner = { baseUrl, account, identity }
      ++this.shortcutOwnerRevision
    }
  }

  /** For local cleanup of an already-confirmed remote deletion only.
   * Unlike capture(), scheduling a reauth must not cancel this cleanup. */
  captureCommittedShortcutOwner(get: StoreAccess['get']): () => boolean {
    this.observeShortcutOwner(get())
    const revision = this.shortcutOwnerRevision
    return () => {
      this.observeShortcutOwner(get())
      return revision === this.shortcutOwnerRevision
    }
  }

  beginChange(): void {
    ++this.generation
    ++this.changes
  }

  // Invalidation is immediate, but a queued read-only or failed account
  // operation must not erase the membership knowledge of the current account.
  resetMembership(): void {
    this.confirmationOwner = {}
    this.members = undefined
    this.forgotten.clear()
  }

  endChange(): void { --this.changes }

  capture(): () => boolean {
    const generation = this.generation
    const ready = this.changes === 0
    return () => ready && this.changes === 0 && generation === this.generation
  }

  reconcileMembers(ids: readonly string[]): void {
    this.members = new Set(ids)
    this.forgotten.clear()
  }

  forgetMember(id: string): void { this.forgotten.add(id) }

  allowsHost(id: string): boolean { return !this.forgotten.has(id) && (this.members === undefined || this.members.has(id)) }
}
