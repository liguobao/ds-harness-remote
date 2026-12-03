/**
 * [model-sharing] Policy and routing invariants.
 *
 * These cover the two properties that make the feature safe to enable:
 * the Host decides access (never the borrower), and a lender cannot expose a
 * model it did not grant.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_STORE,
  ModelShareStoreFile,
  normalizeStore,
  type ModelShareStore,
} from '../src/model-share/settings-store.js'
import {
  grantAllows,
  parseRouteKey,
  routeKey,
  type HostLendingPolicy,
} from '../src/model-share/index.js'
import { providerIdForHost } from '../src/model-share/borrower.js'

const directories: string[] = []

async function temporaryStore(): Promise<ModelShareStoreFile> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-model-share-'))
  directories.push(directory)
  return new ModelShareStoreFile(directory)
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

function policy(overrides: Partial<HostLendingPolicy> = {}): HostLendingPolicy {
  return { ...DEFAULT_STORE.host, enabled: true, ...overrides }
}

describe('route keys', () => {
  it('round-trips provider and model', () => {
    const key = routeKey('workbuddy-global', 'glm-5.3')
    expect(key).toBe('workbuddy-global::glm-5.3')
    expect(parseRouteKey(key)).toEqual({ provider: 'workbuddy-global', model: 'glm-5.3' })
  })

  it('keeps separators that appear inside the model id', () => {
    const key = routeKey('p', 'a::b')
    expect(parseRouteKey(key)).toEqual({ provider: 'p', model: 'a::b' })
  })

  it('rejects keys without both halves', () => {
    expect(parseRouteKey('no-separator')).toBeUndefined()
    expect(parseRouteKey('::model')).toBeUndefined()
    expect(parseRouteKey('provider::')).toBeUndefined()
  })
})

describe('lending grants', () => {
  it('lends nothing while disabled', () => {
    expect(grantAllows({ ...policy(), enabled: false }, 'device-a', 'p', 'm')).toBe(false)
  })

  it('lends only granted models when the grant names them', () => {
    const lending = policy({ grants: [{ provider: 'p', models: ['m1'] }] })
    expect(grantAllows(lending, 'device-a', 'p', 'm1')).toBe(true)
    expect(grantAllows(lending, 'device-a', 'p', 'm2')).toBe(false)
  })

  it('treats an empty model list as every model of that provider', () => {
    const lending = policy({ grants: [{ provider: 'p', models: [] }] })
    expect(grantAllows(lending, 'device-a', 'p', 'anything')).toBe(true)
    expect(grantAllows(lending, 'device-a', 'other', 'anything')).toBe(false)
  })

  it('scopes a grant to one borrower device', () => {
    const lending = policy({ grants: [{ provider: 'p', models: [], deviceId: 'device-a' }] })
    expect(grantAllows(lending, 'device-a', 'p', 'm')).toBe(true)
    expect(grantAllows(lending, 'device-b', 'p', 'm')).toBe(false)
  })

  it('honours the peer allowlist before any grant', () => {
    const lending = policy({ allowedDevices: ['device-a'], grants: [{ provider: 'p', models: [] }] })
    expect(grantAllows(lending, 'device-a', 'p', 'm')).toBe(true)
    expect(grantAllows(lending, 'device-b', 'p', 'm')).toBe(false)
  })
})

describe('store normalisation', () => {
  it('falls back to safe defaults for garbage input', () => {
    const store = normalizeStore({ host: 'nope', borrower: 42 })
    expect(store.host.enabled).toBe(false)
    expect(store.host.maxConcurrent).toBe(DEFAULT_STORE.host.maxConcurrent)
    expect(store.host.grants).toEqual([])
    expect(store.borrower.sources).toEqual({})
  })

  it('drops grants without a provider and trims models', () => {
    const store = normalizeStore({
      host: { enabled: true, grants: [{ provider: '  ', models: ['x'] }, { provider: ' p ', models: [' a ', ''] }] },
    })
    expect(store.host.grants).toEqual([{ provider: 'p', models: ['a'] }])
  })

  it('clamps concurrency into the supported range', () => {
    expect(normalizeStore({ host: { maxConcurrent: 0 } }).host.maxConcurrent).toBe(1)
    expect(normalizeStore({ host: { maxConcurrent: 999 } }).host.maxConcurrent).toBe(16)
  })

  it('keeps the cached Host name for offline display', () => {
    const store = normalizeStore({ borrower: { sources: { 'host-1': { enabled: true, models: [], hostName: 'Desk' } } } })
    expect(store.borrower.sources['host-1']).toEqual({ enabled: true, models: [], hostName: 'Desk' })
  })
})

describe('store persistence', () => {
  it('round-trips through disk and caches the result', async () => {
    const store = await temporaryStore()
    const written = await store.update(current => ({
      ...current,
      host: { ...current.host, enabled: true, grants: [{ provider: 'p', models: ['m'] }] },
    }))
    expect(written.host.enabled).toBe(true)

    const reread = await new ModelShareStoreFile(store.path.replace(/[\\/][^\\/]+$/, '')).read()
    expect(reread.host.grants).toEqual([{ provider: 'p', models: ['m'] }])
  })

  it('returns defaults when the file is absent or unreadable', async () => {
    const store = await temporaryStore()
    const loaded: ModelShareStore = await store.read()
    expect(loaded).toEqual(normalizeStore(undefined))
  })
})

describe('borrower provider identity', () => {
  it('derives a stable provider id from the device id', () => {
    expect(providerIdForHost('01KCONN-ABC')).toBe('remote-01kconn-abc')
  })

  it('never produces an empty provider id', () => {
    expect(providerIdForHost('///')).toBe('remote-host')
    expect(providerIdForHost('')).toBe('remote-host')
  })
})

describe('policy hot reload', () => {
  it('reports the new policy after an external write', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-model-share-watch-'))
    directories.push(directory)
    const store = new ModelShareStoreFile(directory)

    const seen: boolean[] = []
    const stop = store.watch(next => seen.push(next.host.enabled))
    try {
      // Simulate an operator editing the file through another process.
      const other = new ModelShareStoreFile(directory)
      await other.update(current => ({ ...current, host: { ...current.host, enabled: true } }))

      const deadline = Date.now() + 5_000
      while (seen.length === 0 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      expect(seen).toContain(true)
    } finally {
      stop()
    }
  })

  it('returns an idempotent unsubscribe', async () => {
    const store = await temporaryStore()
    const stop = store.watch(() => undefined)
    expect(() => { stop(); stop() }).not.toThrow()
  })
})
