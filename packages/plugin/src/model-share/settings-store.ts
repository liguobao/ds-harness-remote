/**
 * Persistent policy store shared by both sides.
 *
 * The Host keeps the set of models it shares; the borrower keeps its
 * per-source enablement. Both live in a single JSON document under the plugin
 * data directory so that a single file copy moves the whole feature.
 */
import { mkdirSync, watch } from 'node:fs'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withIdentityLock } from '../identity-store.js'

/** Upper bound for the lender's concurrent borrowed streams. */
export const MAX_LENDING_CONCURRENCY = 32
/** Upper bound for a lender-supplied model display name. */
export const MAX_MODEL_NAME_LENGTH = 256

export interface HostLendingPolicy {
  /**
   * Shared model routes in `provider::model` form.
   *
   * This is the *only* lending configuration: a model is shared when it is
   * listed here, and nothing is shared while the list is empty. There is no
   * separate enable switch — the list itself says what is shared, so an empty
   * list and a disabled feature can never contradict each other.
   *
   * Which peer may use them is not configurable either: access follows the
   * plugin's host-control switch (`hostControl.enabled`) plus the Remote account
   * membership that authenticates the peer.
   */
  models: string[]
  /**
   * Borrower-facing display names, keyed by the same `provider::model` route.
   *
   * Only entries a lender actually renamed appear here. A route with no entry
   * keeps the raw model name, so this map never has to mirror `models` and a
   * model that stops being shared leaves nothing stale behind once its route is
   * removed.
   */
  modelNames: Record<string, string>
  /** Maximum concurrent bridged streams across all borrowers. */
  maxConcurrent: number
}

/** Borrower-side preference for one lending Host. */
export interface BorrowSource {
  /**
   * Whether models from this Host are exposed in the local selector.
   *
   * Borrowing has no model selection of its own: enabling a Host borrows
   * everything it shares. Per-model narrowing lived here before and is gone, so
   * there is exactly one place to change what this machine uses.
   */
  enabled: boolean
  /**
   * Cached Host display name, so the provider keeps its label even while the
   * Host is offline. Refreshed on every successful sync.
   */
  hostName?: string
}

export interface BorrowerPolicy {
  /** Keyed by Host device id. */
  sources: Record<string, BorrowSource>
}

export interface ModelShareStore {
  version: 1
  host: HostLendingPolicy
  borrower: BorrowerPolicy
}

export const DEFAULT_STORE: ModelShareStore = {
  version: 1,
  host: {
    models: [],
    modelNames: {},
    maxConcurrent: 8,
  },
  borrower: {
    sources: {},
  },
}

/** Model-route key shape: `provider::model`. */
export function normalizeRoute(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const route = value.trim()
  const separator = route.indexOf('::')
  if (separator <= 0 || route.length > 256 || /[\u0000-\u001f\u007f]/.test(route)) return undefined
  const provider = route.slice(0, separator)
  const model = route.slice(separator + 2)
  if (provider.length > 128 || provider.trim() !== provider || model.length === 0 || model.trim() !== model) return undefined
  return route
}

/** Deep-ish merge that keeps unknown-but-valid user edits intact. */
export function normalizeStore(input: unknown): ModelShareStore {
  const raw = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>
  const hostRaw = (typeof raw.host === 'object' && raw.host !== null ? raw.host : {}) as Record<string, unknown>
  const borrowerRaw = (typeof raw.borrower === 'object' && raw.borrower !== null ? raw.borrower : {}) as Record<string, unknown>

  /** Shared routes: a flat list, and the whole lending configuration. */
  const models = Array.isArray(hostRaw.models)
    ? [...new Set(hostRaw.models.map(normalizeRoute).filter((route): route is string => route !== undefined))]
    : []

  const sourcesRaw = (typeof borrowerRaw.sources === 'object' && borrowerRaw.sources !== null
    ? borrowerRaw.sources
    : {}) as Record<string, unknown>
  const sources: Record<string, BorrowSource> = {}
  for (const [deviceId, value] of Object.entries(sourcesRaw)) {
    if (deviceId.trim() === '' || typeof value !== 'object' || value === null) continue
    const source = value as Record<string, unknown>
    sources[deviceId] = {
      enabled: source.enabled === true,
      ...(typeof source.hostName === 'string' && source.hostName.trim() !== ''
        ? { hostName: source.hostName.trim() }
        : {}),
    }
  }

  // Renames only exist for shared routes; drop anything else so an unshared
  // model cannot keep a stale name that would resurface if it is shared again.
  const modelNamesRaw = (typeof hostRaw.modelNames === 'object' && hostRaw.modelNames !== null
    ? hostRaw.modelNames
    : {}) as Record<string, unknown>
  const modelNames: Record<string, string> = {}
  for (const route of models) {
    const value = modelNamesRaw[route]
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (trimmed !== '') modelNames[route] = trimmed.slice(0, MAX_MODEL_NAME_LENGTH)
  }

  const maxConcurrentRaw = typeof hostRaw.maxConcurrent === 'number' ? Math.trunc(hostRaw.maxConcurrent) : DEFAULT_STORE.host.maxConcurrent

  return {
    version: 1,
    host: {
      models,
      modelNames,
      maxConcurrent: Number.isFinite(maxConcurrentRaw) ? Math.min(Math.max(maxConcurrentRaw, 1), MAX_LENDING_CONCURRENCY) : DEFAULT_STORE.host.maxConcurrent,
    },
    borrower: { sources },
  }
}

/**
 * Small atomic JSON store. Writes go through `writeFile` + `rename` so a crash
 * never leaves a half-written policy behind.
 */
interface FileStamp {
  ino: bigint
  size: bigint
  mtimeNs: bigint
  ctimeNs: bigint
}

function sameFileStamp(a: FileStamp | undefined, b: FileStamp | undefined): boolean {
  if (a === undefined && b === undefined) return true
  if (a === undefined || b === undefined) return false
  return a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}

export class ModelShareStoreFile {
  private cache: ModelShareStore | undefined
  private cacheStamp: FileStamp | undefined
  private cacheEpoch = 0
  /** Active directory watcher and every callback it serves, if `watch()` was called. */
  private watcher: { listeners: Set<(store: ModelShareStore) => void>; stop: () => void } | undefined

  constructor(private readonly directory: string, private readonly fileName = 'model-share.json') {}

  get path(): string {
    return join(this.directory, this.fileName)
  }

  private async statStamp(): Promise<FileStamp | undefined> {
    try {
      const info = await stat(this.path, { bigint: true })
      return { ino: info.ino, size: info.size, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs }
    } catch {
      return undefined
    }
  }

  async read(): Promise<ModelShareStore> {
    if (this.cache !== undefined) {
      const currentStamp = await this.statStamp()
      if (sameFileStamp(currentStamp, this.cacheStamp)) return this.cache
    }
    const epoch = this.cacheEpoch
    const stamp = await this.statStamp()
    const loaded = await this.readDisk()
    if (this.cacheEpoch === epoch) {
      this.cache = loaded
      this.cacheStamp = stamp
      return loaded
    }
    if (this.cache !== undefined) return this.cache
    return this.read()
  }

  private async readDisk(): Promise<ModelShareStore> {
    try {
      const text = await readFile(this.path, 'utf8')
      return normalizeStore(JSON.parse(text))
    } catch {
      return normalizeStore(undefined)
    }
  }

  async write(next: ModelShareStore): Promise<ModelShareStore> {
    await mkdir(this.directory, { recursive: true })
    return withIdentityLock(this.directory, () => this.writeLocked(next))
  }

  /** Read-modify-write helper for concurrent callers. */
  async update(mutate: (current: ModelShareStore) => ModelShareStore): Promise<ModelShareStore> {
    await mkdir(this.directory, { recursive: true })
    return withIdentityLock(this.directory, async () => {
      const current = await this.readDisk()
      return this.writeLocked(mutate(current))
    })
  }

  async replaceIfUnchanged(next: ModelShareStore, expected: ModelShareStore): Promise<ModelShareStore | undefined> {
    await mkdir(this.directory, { recursive: true })
    return withIdentityLock(this.directory, async () => {
      const current = await this.readDisk()
      if (JSON.stringify(current) !== JSON.stringify(normalizeStore(expected))) return undefined
      return this.writeLocked(next)
    })
  }

  private async writeLocked(next: ModelShareStore): Promise<ModelShareStore> {
    const normalized = normalizeStore(next)
    const path = this.path
    const temporary = `${path}.${process.pid}.tmp`
    await writeFile(temporary, `${JSON.stringify(normalized, undefined, 2)}\n`, 'utf8')
    await rename(temporary, path)
    this.cacheEpoch += 1
    this.cache = normalized
    this.cacheStamp = await this.statStamp()
    return normalized
  }

  /**
   * Observe on-disk policy changes so a CLI edit or a hand-edited JSON takes
   * effect without restarting the Harness. Returns an unsubscribe function.
   *
   * The watcher is best-effort: a missing directory simply yields no events,
   * and a failed watch never throws into the caller.
   *
   * One directory handle serves every subscriber. A second `watch()` joins the
   * running watcher instead of replacing its callback, and the handle is closed
   * (freeing the slot) once the last subscriber unsubscribes — so a later
   * `watch()` installs a live watcher rather than handing back a stop function
   * whose handle is already closed.
   */
  watch(onChange: (store: ModelShareStore) => void): () => void {
    const running = this.watcher
    if (running !== undefined) {
      running.listeners.add(onChange)
      return this.unsubscribe(running, onChange)
    }

    const listeners = new Set<(store: ModelShareStore) => void>([onChange])
    let closed = false
    let timer: NodeJS.Timeout | undefined
    let handle: ReturnType<typeof watch> | undefined

    const emit = (): void => {
      if (closed) return
      // Drop the cache so the reload sees the new bytes, not the old snapshot.
      this.cacheEpoch += 1
      this.cache = undefined
      this.cacheStamp = undefined
      void this.read().then(store => {
        if (closed) return
        // Snapshot: a listener may unsubscribe while the reload is in flight.
        for (const listener of [...listeners]) {
          if (closed) return
          listener(store)
        }
      }).catch(() => undefined)
    }

    const stop = (): void => {
      if (closed) return
      // Mark closed and drop the timer first: emit() and the pending debounce
      // both read these, and neither may resurrect the watcher afterwards.
      closed = true
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      // Free the singleton slot before the handle close, which may throw. The
      // identity check keeps a stale stop from evicting a newer subscription
      // installed after this one was already torn down.
      if (this.watcher?.stop === stop) this.watcher = undefined
      try {
        handle?.close()
      } catch {
        // Closing an already-closed watcher is not an error worth surfacing.
      }
    }

    try {
      const directory = this.directory
      const fileName = this.fileName
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      handle = watch(directory, { persistent: false }, (_event, changed) => {
        // `changed` is null on some platforms; a null name means "something in
        // this directory", which is good enough to trigger a reload.
        if (changed != null && String(changed) !== fileName) return
        if (timer !== undefined) clearTimeout(timer)
        timer = setTimeout(emit, 120)
        ;(timer as { unref?: () => void }).unref?.()
      })
      handle.on('error', () => undefined)
    } catch {
      // No watcher: the caller still has the startup sync.
      handle = undefined
    }

    const subscription = { listeners, stop }
    this.watcher = subscription
    return this.unsubscribe(subscription, onChange)
  }

  private unsubscribe(
    subscription: { listeners: Set<(store: ModelShareStore) => void>; stop: () => void },
    onChange: (store: ModelShareStore) => void,
  ): () => void {
    return () => {
      subscription.listeners.delete(onChange)
      // Last subscriber out closes the handle so the next `watch()` starts live.
      if (subscription.listeners.size === 0) subscription.stop()
    }
  }
}
