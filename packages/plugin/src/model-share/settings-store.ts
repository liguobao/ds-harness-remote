/**
 * [model-sharing] Persistent policy store shared by both sides.
 *
 * The Host keeps its lending grants; the borrower keeps its per-source
 * enablement. Both live in a single JSON document under the plugin data
 * directory so that a single file copy moves the whole feature.
 */
import { watch } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** A Host-side lending grant. */
export interface LendingGrant {
  /**
   * Restrict this grant to one borrower device. Omitted means the grant
   * applies to every authenticated peer.
   */
  deviceId?: string
  /** Host-local provider route, e.g. `workbuddy-global`. */
  provider: string
  /**
   * Model ids this grant exposes. An empty array means "every model the
   * provider currently advertises".
   */
  models: string[]
}

export interface HostLendingPolicy {
  /** Master switch. When false the Host lends nothing regardless of grants. */
  enabled: boolean
  /**
   * Optional peer allowlist. Empty means "any peer already authorized by the
   * Remote account membership" — the Remote transport is the outer gate.
   */
  allowedDevices: string[]
  grants: LendingGrant[]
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
    grants: [],
    maxConcurrent: 2,
  },
  borrower: {
    sources: {},
  },
}

/** Deep-ish merge that keeps unknown-but-valid user edits intact. */
export function normalizeStore(input: unknown): ModelShareStore {
  const raw = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>
  const hostRaw = (typeof raw.host === 'object' && raw.host !== null ? raw.host : {}) as Record<string, unknown>
  const borrowerRaw = (typeof raw.borrower === 'object' && raw.borrower !== null ? raw.borrower : {}) as Record<string, unknown>

  const grants: LendingGrant[] = Array.isArray(hostRaw.grants)
    ? hostRaw.grants.flatMap(entry => {
        if (typeof entry !== 'object' || entry === null) return []
        const grant = entry as Record<string, unknown>
        const provider = typeof grant.provider === 'string' ? grant.provider.trim() : ''
        if (provider === '') return []
        return [{
          ...(typeof grant.deviceId === 'string' && grant.deviceId.trim() !== '' ? { deviceId: grant.deviceId.trim() } : {}),
          provider,
          models: Array.isArray(grant.models)
            ? grant.models.filter((model): model is string => typeof model === 'string' && model.trim() !== '').map(model => model.trim())
            : [],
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
      enabled: hostRaw.enabled === true,
      allowedDevices: Array.isArray(hostRaw.allowedDevices)
        ? hostRaw.allowedDevices.filter((id): id is string => typeof id === 'string' && id.trim() !== '').map(id => id.trim())
        : [],
      grants,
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
  private writing: Promise<void> = Promise.resolve()
  /** Active directory watcher, if `watch()` was called. */
  private watcher: (() => void) | undefined

  constructor(private readonly directory: string, private readonly fileName = 'model-share.json') {}

  get path(): string {
    return join(this.directory, this.fileName)
  }

  async read(): Promise<ModelShareStore> {
    if (this.cache !== undefined) return this.cache
    try {
      const text = await readFile(this.path, 'utf8')
      this.cache = normalizeStore(JSON.parse(text))
    } catch {
      this.cache = normalizeStore(undefined)
    }
    return this.cache
  }

  async write(next: ModelShareStore): Promise<ModelShareStore> {
    const normalized = normalizeStore(next)
    this.cache = normalized
    const path = this.path
    this.writing = this.writing.catch(() => undefined).then(async () => {
      await mkdir(dirname(path), { recursive: true })
      const temporary = `${path}.${process.pid}.tmp`
      await writeFile(temporary, `${JSON.stringify(normalized, undefined, 2)}\n`, 'utf8')
      await rename(temporary, path)
    })
    await this.writing
    return normalized
  }

  /** Read-modify-write helper for concurrent callers. */
  async update(mutate: (current: ModelShareStore) => ModelShareStore): Promise<ModelShareStore> {
    const current = await this.read()
    return this.write(mutate(current))
  }

  /**
   * Observe on-disk policy changes so a CLI edit or a hand-edited JSON takes
   * effect without restarting the Harness. Returns an unsubscribe function.
   *
   * The watcher is best-effort: a missing directory simply yields no events,
   * and a failed watch never throws into the caller.
   */
  watch(onChange: (store: ModelShareStore) => void): () => void {
    if (this.watcher !== undefined) return this.watcher
    let closed = false
    let timer: NodeJS.Timeout | undefined

    const emit = (): void => {
      if (closed) return
      // Drop the cache so the reload sees the new bytes, not the old snapshot.
      this.cache = undefined
      void this.read().then(store => {
        if (!closed) onChange(store)
      }).catch(() => undefined)
    }

    try {
      const directory = this.directory
      const fileName = this.fileName
      const handle = watch(directory, { persistent: false }, (_event, changed) => {
        // `changed` is null on some platforms; a null name means "something in
        // this directory", which is good enough to trigger a reload.
        if (changed != null && String(changed) !== fileName) return
        if (timer !== undefined) clearTimeout(timer)
        timer = setTimeout(emit, 120)
        ;(timer as { unref?: () => void }).unref?.()
      })
      handle.on('error', () => undefined)
      const stop = (): void => {
        closed = true
        if (timer !== undefined) clearTimeout(timer)
        try {
          handle.close()
        } catch {
          // Closing an already-closed watcher is not an error worth surfacing.
        }
      }
      this.watcher = stop
      return stop
    } catch {
      // No watcher: the caller still has the startup sync.
      const stop = (): void => { closed = true }
      this.watcher = stop
      return stop
    }
  }
}
