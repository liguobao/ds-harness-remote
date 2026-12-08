import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export const DEFAULT_NEGATIVE_PROBE_TTL_MS = 24 * 60 * 60 * 1_000

const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const FUTURE_CLOCK_SKEW_MS = 60_000

export interface BackendProbeFingerprintInput {
  platform?: NodeJS.Platform
  command: string
  args?: readonly string[]
  cwd?: string
  env?: NodeJS.ProcessEnv
}

interface CachedNegativeProbeEntry {
  fingerprint: string
  code: string
  cachedAt: number
}

interface PersistedBackendProbeCacheShape {
  version: 1
  entries: Record<string, CachedNegativeProbeEntry>
}

export function isBinaryUnavailableCode(code: string | undefined): code is string {
  return typeof code === 'string' && /^[A-Z0-9][A-Z0-9_-]*_BINARY_UNAVAILABLE$/.test(code)
}

export function computeBackendProbeFingerprint(input: BackendProbeFingerprintInput): string {
  const env = input.env ?? process.env
  return createHash('sha256')
    .update(JSON.stringify({
      platform: input.platform ?? process.platform,
      command: input.command.trim(),
      args: input.args ?? [],
      cwd: input.cwd ?? '',
      PATH: env.PATH ?? env.Path ?? '',
      PATHEXT: env.PATHEXT ?? '',
      LOCALAPPDATA: env.LOCALAPPDATA ?? '',
    }))
    .digest('hex')
}

function emptyEntries(): Record<string, CachedNegativeProbeEntry> {
  return Object.create(null) as Record<string, CachedNegativeProbeEntry>
}

function createEmptyCache(): PersistedBackendProbeCacheShape {
  return {
    version: 1,
    entries: emptyEntries(),
  }
}

/**
 * Host-local negative probe cache for missing Codex / ACP backend binaries.
 * Persists only SHA-256 fingerprints, error codes, and timestamps inside the
 * plugin's own state directory; never logs or writes paths/env/secrets and
 * never touches DSH SessionStore, Workspace storage, or Harness logs.
 */
export class BackendProbeCache {
  private data: PersistedBackendProbeCacheShape = createEmptyCache()
  private loaded = false
  private loadPromise?: Promise<void>
  private writeChain: Promise<void> = Promise.resolve()

  constructor(
    private readonly filePath?: string,
    private readonly ttlMs: number = DEFAULT_NEGATIVE_PROBE_TTL_MS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  static inDirectory(
    directory?: string,
    ttlMs = DEFAULT_NEGATIVE_PROBE_TTL_MS,
    now: () => number = () => Date.now(),
  ): BackendProbeCache {
    return typeof directory === 'string' && directory.length > 0
      ? new BackendProbeCache(join(directory, 'backend-probe-cache.json'), ttlMs, now)
      : new BackendProbeCache(undefined, ttlMs, now)
  }

  async load(): Promise<void> {
    if (this.loaded) return
    this.loadPromise ??= this.loadOnce().finally(() => { this.loadPromise = undefined })
    return this.loadPromise
  }

  private async loadOnce(): Promise<void> {
    if (this.filePath === undefined) {
      this.loaded = true
      return
    }
    try {
      const raw = await readFile(this.filePath, 'utf8')
      this.data = normalizeCache(JSON.parse(raw) as unknown)
    } catch {
      this.data = createEmptyCache()
    }
    this.loaded = true
  }

  async getNegative(backendId: string, fingerprint: string): Promise<{ code: string; cachedAt: number } | undefined> {
    await this.load()
    if (PROTOTYPE_KEYS.has(backendId) || !Object.hasOwn(this.data.entries, backendId)) {
      return undefined
    }
    const entry = this.data.entries[backendId]
    if (entry === undefined) return undefined
    const currentNow = this.now()
    if (
      entry.fingerprint !== fingerprint
      || !isBinaryUnavailableCode(entry.code)
      || entry.cachedAt > currentNow + FUTURE_CLOCK_SKEW_MS
      || currentNow - entry.cachedAt >= this.ttlMs
    ) {
      delete this.data.entries[backendId]
      return undefined
    }
    return { code: entry.code, cachedAt: entry.cachedAt }
  }

  async recordNegative(backendId: string, fingerprint: string, code: string): Promise<void> {
    if (!isBinaryUnavailableCode(code) || PROTOTYPE_KEYS.has(backendId)) return
    await this.load()
    this.data.entries[backendId] = {
      fingerprint,
      code,
      cachedAt: this.now(),
    }
    await this.persist()
  }

  async clear(backendId: string): Promise<void> {
    if (PROTOTYPE_KEYS.has(backendId)) return
    await this.load()
    if (!Object.hasOwn(this.data.entries, backendId)) return
    delete this.data.entries[backendId]
    await this.persist()
  }

  private persist(): Promise<void> {
    if (this.filePath === undefined) return Promise.resolve()
    const filePath = this.filePath
    const snapshot = JSON.stringify(this.data, null, 2)
    const next = this.writeChain
      .catch(() => undefined)
      .then(async () => {
        const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`
        try {
          await mkdir(dirname(filePath), { recursive: true })
          await writeFile(temp, snapshot, 'utf8')
          await rename(temp, filePath)
        } catch {
          await rm(temp, { force: true }).catch(() => undefined)
        }
      })
    this.writeChain = next
    return next
  }
}

function normalizeCache(value: unknown): PersistedBackendProbeCacheShape {
  if (!isRecord(value) || value.version !== 1) return createEmptyCache()
  const entries = emptyEntries()
  if (isRecord(value.entries)) {
    for (const [key, raw] of Object.entries(value.entries)) {
      if (PROTOTYPE_KEYS.has(key) || !isRecord(raw)) continue
      if (
        typeof raw.fingerprint === 'string'
        && raw.fingerprint.length > 0
        && typeof raw.code === 'string'
        && isBinaryUnavailableCode(raw.code)
        && typeof raw.cachedAt === 'number'
        && Number.isFinite(raw.cachedAt)
      ) {
        entries[key] = {
          fingerprint: raw.fingerprint,
          code: raw.code,
          cachedAt: raw.cachedAt,
        }
      }
    }
  }
  return { version: 1, entries }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
