/**
 * [model-sharing] Persistent policy store shared by both sides.
 *
 * The Host keeps its lending grants; the borrower keeps its per-source
 * enablement. Both live in a single JSON document under the plugin data
 * directory so that a single file copy moves the whole feature.
 */
import { watch } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withIdentityLock } from '../identity-store.js'

/**
 * [model-sharing] One lending rule: a set of models (possibly across
 * providers) plus the devices it applies to. The provider is a property of
 * each model route (`provider::model`), not the rule's skeleton — one rule
 * can mix providers freely.
 */
export interface LendingRule {
  /**
   * Model route keys in `provider::model` form. An entry may also carry a
   * provider-level wildcard `provider::*`, meaning "every model that
   * provider currently advertises".
   */
  models: string[]
  /**
   * Borrower device ids this rule applies to. An empty array means the rule
   * covers every authenticated peer.
   */
  devices: string[]
}

export interface HostLendingPolicy {
  /** Master switch. When false the Host lends nothing regardless of rules. */
  enabled: boolean
  /**
   * Optional peer allowlist. Empty means "any peer already authorized by the
   * Remote account membership" — the Remote transport is the outer gate.
   */
  allowedDevices: string[]
  /** Lending rules; a model is lent when any rule covers it and the device. */
  rules: LendingRule[]
  /** Maximum concurrent bridged streams across all borrowers. */
  maxConcurrent: number
}

/** Borrower-side preference for one lending Host. */
export interface BorrowSource {
  /** Whether models from this Host are exposed in the local selector. */
  enabled: boolean
  /**
   * Model route keys to borrow. Empty means "everything the Host lends that
   * this device is allowed to see".
   */
  models: string[]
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
    enabled: false,
    allowedDevices: [],
    rules: [],
    maxConcurrent: 2,
  },
  borrower: {
    sources: {},
  },
}

/** Model-route key shape: `provider::model`, or `provider::*` for "all". */
function normalizeRoute(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const route = value.trim()
  const separator = route.indexOf('::')
  if (separator <= 0 || route.length > 256 || /[\u0000-\u001f\u007f]/.test(route)) return undefined
  const provider = route.slice(0, separator)
  const model = route.slice(separator + 2)
  if (provider.length > 128 || provider.trim() !== provider || model.length === 0 || model.trim() !== model) return undefined
  return route
}

function normalizeDevices(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || !value.every(id => typeof id === 'string' && id.trim() !== '')) return undefined
  return [...new Set(value.map(id => (id as string).trim()))]
}

/** Deep-ish merge that keeps unknown-but-valid user edits intact. */
export function normalizeStore(input: unknown): ModelShareStore {
  const raw = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>
  const hostRaw = (typeof raw.host === 'object' && raw.host !== null ? raw.host : {}) as Record<string, unknown>
  const borrowerRaw = (typeof raw.borrower === 'object' && raw.borrower !== null ? raw.borrower : {}) as Record<string, unknown>
  const allowedDevices = normalizeDevices(hostRaw.allowedDevices)

  const rules: LendingRule[] = Array.isArray(hostRaw.rules)
    ? hostRaw.rules.flatMap(entry => {
        if (typeof entry !== 'object' || entry === null) return []
        const rule = entry as Record<string, unknown>
        const devices = normalizeDevices(rule.devices)
        if (devices === undefined) return []
        const models = Array.isArray(rule.models)
          ? [...new Set(rule.models.map(normalizeRoute).filter((route): route is string => route !== undefined))]
          : []
        if (models.length === 0) return []
        return [{
          models,
          devices,
        }]
      })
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
      models: Array.isArray(source.models)
        ? source.models.filter((model): model is string => typeof model === 'string' && model.trim() !== '').map(model => model.trim())
        : [],
      ...(typeof source.hostName === 'string' && source.hostName.trim() !== ''
        ? { hostName: source.hostName.trim() }
        : {}),
    }
  }

  const maxConcurrentRaw = typeof hostRaw.maxConcurrent === 'number' ? Math.trunc(hostRaw.maxConcurrent) : DEFAULT_STORE.host.maxConcurrent

  return {
    version: 1,
    host: {
      enabled: hostRaw.enabled === true && allowedDevices !== undefined,
      allowedDevices: allowedDevices ?? [],
      rules,
      maxConcurrent: Number.isFinite(maxConcurrentRaw) ? Math.min(Math.max(maxConcurrentRaw, 1), 16) : DEFAULT_STORE.host.maxConcurrent,
    },
    borrower: { sources },
  }
}

/**
 * Small atomic JSON store. Writes go through `writeFile` + `rename` so a crash
 * never leaves a half-written policy behind.
 */
export class ModelShareStoreFile {
  private cache: ModelShareStore | undefined
  /** Active directory watcher and every callback it serves, if `watch()` was called. */
  private watcher: { listeners: Set<(store: ModelShareStore) => void>; stop: () => void } | undefined

  constructor(private readonly directory: string, private readonly fileName = 'model-share.json') {}

  get path(): string {
    return join(this.directory, this.fileName)
  }

  async read(): Promise<ModelShareStore> {
    if (this.cache !== undefined) return this.cache
    this.cache = await this.readDisk()
    return this.cache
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
    this.cache = normalized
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
      this.cache = undefined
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
