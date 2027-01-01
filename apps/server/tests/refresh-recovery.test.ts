import { parseRefreshPolicy } from '../src/config.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { generateKeyPair } from '../../../packages/crypto/src/index.js'
import { Store, hash, secret } from '../src/store.js'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'

const account = 'owner@example.com', password = 'test-only-password'
let dir: string, file: string, store: Store, now: number
const descriptor = () => ({
  deviceId: randomUUID(), name: 'test', identityKey: generateKeyPair().publicKey,
  role: 'client' as const, platform: 'linux', clientVersion: '0.6.3',
})
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'refresh-recovery-')); file = join(dir, 'state.json')
  now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  store = new Store(file, account, password)
})
afterEach(async () => {
  await store.flush().catch(() => {})
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})
const saved = () => JSON.parse(readFileSync(file, 'utf8'))
function rewrite(change: (state: ReturnType<typeof saved>) => void) {
  const state = saved(); change(state); writeFileSync(file, JSON.stringify(state))
  store = new Store(file, account, password)
}

it('recovers after the access bearer expires and is pruned without extending refresh lifetime', async () => {
  const d = descriptor(), original = await store.register(d), rotated = await store.refresh(d.deviceId, original.refreshToken)
  now += 2 * 60 * 60_000
  await store.register(descriptor()) // normal expiry cleanup removes the old access bearer
  store = new Store(file, account, password)
  expect(await store.refresh(d.deviceId, original.refreshToken)).toEqual(rotated)
  expect(() => store.authenticate(rotated.accessToken)).toThrow()
  const next = await store.refresh(d.deviceId, rotated.refreshToken)
  expect(next.refreshTokenExpiresAt).toBe(original.refreshTokenExpiresAt)
  expect(store.authenticate(next.accessToken).descriptor.deviceId).toBe(d.deviceId)
  now = original.refreshTokenExpiresAt
  await expect(store.refresh(d.deviceId, original.refreshToken)).rejects.toThrow('TOKEN_EXPIRED')
  await expect(store.refresh(d.deviceId, next.refreshToken)).rejects.toThrow('TOKEN_EXPIRED')
})

it('keeps revoke, registration, account and device boundaries on recoverable tokens', async () => {
  await runScenarios(['revoke', 'register', 'password', 'account', 'other-device', 'invalid-token'].map(kind => ({
    name: kind, run: async () => {
      const path = join(dir, kind + '.json'), d = descriptor(), other = descriptor()
      let s = new Store(path, account, password)
      const old = await s.register(d), pair = await s.refresh(d.deviceId, old.refreshToken)
      const unrelated = await s.register(other)
      if (kind === 'revoke') await s.revoke(d.deviceId)
      if (kind === 'register') {
        const replacement = await s.register(d)
        expect(s.authenticate(replacement.accessToken).descriptor.deviceId).toBe(d.deviceId)
      }
      if (kind === 'password') s = new Store(path, account, 'changed-password')
      if (kind === 'account') s = new Store(path, 'different@example.com', password)
      const target = kind === 'other-device' ? other.deviceId : d.deviceId
      const token = kind === 'invalid-token' ? secret() : old.refreshToken
      await expect(s.refresh(target, token)).rejects.toThrow()
      if (kind === 'other-device' || kind === 'invalid-token') {
        expect(await s.refresh(d.deviceId, old.refreshToken)).toEqual(pair)
        expect(s.authenticate(unrelated.accessToken).descriptor.deviceId).toBe(other.deviceId)
      } else expect(() => s.authenticate(pair.accessToken)).toThrow()
    },
  })))
})

it('rotates legacy unused tokens but rejects legacy consumed tokens without revoking the successor', async () => {
  const d = descriptor(), old = await store.register(d)
  // Old state has no optional recovery field; it remains readable.
  store = new Store(file, account, password)
  const pair = await store.refresh(d.deviceId, old.refreshToken)
  rewrite(state => { delete state.tokens[hash(old.refreshToken)].recovery })
  await expect(store.refresh(d.deviceId, old.refreshToken)).rejects.toThrow('AUTH_INVALID')
  expect(store.authenticate(pair.accessToken).descriptor.deviceId).toBe(d.deviceId)
  expect((await store.refresh(d.deviceId, pair.refreshToken)).refreshToken).not.toBe(pair.refreshToken)
})

it('bounds hourly refresh history while preserving recovery across a restart', async () => {
  const d = descriptor(), initial = await store.register(d)
  let current = initial, previous = initial, ancestor = initial
  for (let hour = 0; hour < 12; hour++) {
    now += 3_600_000
    ancestor = previous
    previous = current
    current = await store.refresh(d.deviceId, previous.refreshToken)
  }
  expect(Object.keys(saved().tokens).length).toBeLessThanOrEqual(4)
  store = new Store(file, account, password)
  await expect(store.refresh(d.deviceId, initial.refreshToken)).rejects.toThrow('AUTH_INVALID')
  await expect(store.refresh(d.deviceId, ancestor.refreshToken)).rejects.toThrow('AUTH_INVALID')
  expect(await store.refresh(d.deviceId, previous.refreshToken)).toEqual(current)
  expect(current.refreshTokenExpiresAt).toBe(initial.refreshTokenExpiresAt)
  expect(store.authenticate(current.accessToken).descriptor.deviceId).toBe(d.deviceId)
})

it('reclaims obsolete refresh records at capacity in the same commit as rotation', async () => {
  const d = descriptor(), initial = await store.register(d)
  const pair = await store.refresh(d.deviceId, initial.refreshToken)
  rewrite(state => {
    const history = state.tokens[hash(initial.refreshToken)]
    const count = Object.keys(state.tokens).length
    for (let i = count; i < 16384; i++) state.tokens[hash('ancestor-' + i)] = {
      ...history, recovery: { ...history.recovery, nonce: secret() },
    }
  })
  vi.spyOn(store as unknown as { saveAsync: () => Promise<void> }, 'saveAsync')
    .mockRejectedValueOnce(new Error('write failed'))
  await expect(store.refresh(d.deviceId, pair.refreshToken)).rejects.toThrow('write failed')
  expect(Object.keys(saved().tokens)).toHaveLength(16384)
  expect(await store.refresh(d.deviceId, initial.refreshToken)).toEqual(pair)
  const next = await store.refresh(d.deviceId, pair.refreshToken)
  store = new Store(file, account, password)
  expect(await store.refresh(d.deviceId, pair.refreshToken)).toEqual(next)
  await expect(store.refresh(d.deviceId, initial.refreshToken)).rejects.toThrow('AUTH_INVALID')
  expect(store.authenticate(pair.accessToken).descriptor.deviceId).toBe(d.deviceId)
  await store.register(descriptor())
})

it('preserves another live legacy refresh chain for the same device and expiry', async () => {
  const d = descriptor(), first = await store.register(d)
  const recovered = await store.refresh(d.deviceId, first.refreshToken)
  const firstChain = saved().tokens
  const second = await store.register(d)
  rewrite(state => Object.assign(state.tokens, firstChain))
  const next = await store.refresh(d.deviceId, second.refreshToken)
  expect(await store.refresh(d.deviceId, first.refreshToken)).toEqual(recovered)
  expect(await store.refresh(d.deviceId, second.refreshToken)).toEqual(next)
})

it('does not consume a refresh token on failed persistence or exhausted storage', async () => {
  const d = descriptor(), old = await store.register(d), before = readFileSync(file, 'utf8')
  mkdirSync(file + '.tmp') // force writeFile to fail, even when running as root
  await expect(store.refresh(d.deviceId, old.refreshToken)).rejects.toThrow()
  expect(readFileSync(file, 'utf8')).toBe(before)
  rmSync(file + '.tmp', { recursive: true })
  const pair = await store.refresh(d.deviceId, old.refreshToken)
  expect(await store.refresh(d.deviceId, old.refreshToken)).toEqual(pair)
  rewrite(state => {
    const count = Object.keys(state.tokens).length
    for (let i = count; i < 16383; i++) state.tokens[hash('filler-' + i)] = {
      kind: 'access', deviceId: d.deviceId, expires: now + 60_000, used: false,
    }
  })
  await expect(store.refresh(d.deviceId, pair.refreshToken)).rejects.toThrow('RATE_LIMITED')
  expect(saved().tokens[hash(pair.refreshToken)].used).toBe(false)
  now += 60_001 // fillers expire, retry uses the unconsumed token
  expect((await store.refresh(d.deviceId, pair.refreshToken)).refreshToken).not.toBe(pair.refreshToken)
})

it('fails closed on damaged recovery metadata without revoking valid credentials', async () => {
  await runScenarios(['nonce', 'missing-successor', 'wrong-device', 'missing-access'].map(kind => ({
    name: kind, run: async () => {
      const d = descriptor(), old = await store.register(d), pair = await store.refresh(d.deviceId, old.refreshToken)
      rewrite(state => {
        if (kind === 'nonce') state.tokens[hash(old.refreshToken)].recovery.nonce = secret()
        if (kind === 'missing-successor') delete state.tokens[hash(pair.refreshToken)]
        if (kind === 'wrong-device') state.tokens[hash(pair.refreshToken)].deviceId = randomUUID()
        if (kind === 'missing-access') delete state.tokens[hash(pair.accessToken)]
      })
      try { await store.refresh(d.deviceId, old.refreshToken); expect.unreachable() }
      catch (error) { expect(error).toMatchObject({ code: 'INTERNAL_ERROR', status: 503 }) }
      if (kind !== 'missing-access') expect(store.authenticate(pair.accessToken).descriptor.deviceId).toBe(d.deviceId)
      expect(saved().tokens[hash(old.refreshToken)]).toBeDefined()
    },
  })))
})

describe('serialized async store persistence', () => {
  it('serializes concurrent mutations in FIFO order and recovers idempotently on concurrent refresh', async () => {
    const d = descriptor()
    const initial = await store.register(d)
    const saveSpy = vi.spyOn(store as unknown as { saveAsync: () => Promise<void> }, 'saveAsync')

    const [firstRefresh, secondRefresh] = await Promise.all([
      store.refresh(d.deviceId, initial.refreshToken),
      store.refresh(d.deviceId, initial.refreshToken),
    ])
    expect(secondRefresh).toEqual(firstRefresh)
    expect(saveSpy).toHaveBeenCalledTimes(1)

    const results = await Promise.allSettled([
      store.rename(d.deviceId, 'first-name'),
      store.rename(d.deviceId, 'second-name'),
      store.revoke(d.deviceId),
      store.rename(d.deviceId, 'after-revoke'),
    ])
    expect(results[0]?.status).toBe('fulfilled')
    if (results[0]?.status === 'fulfilled') expect(results[0].value.descriptor.name).toBe('first-name')
    expect(results[1]?.status).toBe('fulfilled')
    if (results[1]?.status === 'fulfilled') expect(results[1].value.descriptor.name).toBe('second-name')
    expect(results[2]).toEqual({ status: 'fulfilled', value: undefined })
    expect(results[3]?.status).toBe('rejected')
    if (results[3]?.status === 'rejected') {
      expect(results[3].reason).toMatchObject({ code: 'DEVICE_REVOKED', status: 403 })
    }
    const persisted = saved().devices[d.deviceId]
    expect(persisted.descriptor.name).toBe('second-name')
    expect(persisted.revoked).toBe(true)
  })

  it('persists register and re-register in a single save and invokes onInvalidate only after save succeeds', async () => {
    const events: string[] = []
    const origSaveAsync = (store as unknown as { saveAsync: () => Promise<void> }).saveAsync.bind(store)
    const saveSpy = vi.spyOn(store as unknown as { saveAsync: () => Promise<void> }, 'saveAsync')
      .mockImplementation(async () => {
        await origSaveAsync()
        events.push('saveAsync:resolved')
      })
    store.onInvalidate = id => events.push(`onInvalidate:${id}`)

    const d = descriptor()
    const first = await store.register(d)
    expect(saveSpy).toHaveBeenCalledTimes(1)
    expect(events).toEqual(['saveAsync:resolved'])

    events.length = 0
    saveSpy.mockClear()
    const second = await store.register({ ...d, name: 're-registered' })
    expect(saveSpy).toHaveBeenCalledTimes(1)
    expect(events).toEqual(['saveAsync:resolved', `onInvalidate:${d.deviceId}`])
    expect(() => store.authenticate(first.accessToken)).toThrow('AUTH_INVALID')
    expect(store.authenticate(second.accessToken).descriptor.name).toBe('re-registered')
  })

  it('coalesces rapid touch updates, cancels pending timer on durable saves, and persists on flush', async () => {
    const d = descriptor()
    await store.register(d)
    const saveSpy = vi.spyOn(store as unknown as { saveAsync: () => Promise<void> }, 'saveAsync')

    now += 100
    store.touch(d.deviceId, '1.0.0')
    now += 100
    store.touch(d.deviceId, '1.0.1')
    now += 100
    store.touch(d.deviceId, '1.0.2')

    expect(store.get(d.deviceId).lastSeenAt).toBe(now)
    expect(store.get(d.deviceId).descriptor.clientVersion).toBe('1.0.2')
    expect(saveSpy).toHaveBeenCalledTimes(0)

    await store.flush()
    expect(saveSpy).toHaveBeenCalledTimes(1)
    const reloaded = new Store(file, account, password)
    expect(reloaded.get(d.deviceId).lastSeenAt).toBe(now)
    expect(reloaded.get(d.deviceId).descriptor.clientVersion).toBe('1.0.2')

    // A durable mutation cancels a pending touch timer and persists both updates in one save.
    saveSpy.mockClear()
    now += 500
    store.touch(d.deviceId, '1.0.3')
    await store.rename(d.deviceId, 'renamed-after-touch')
    await store.flush()
    expect(saveSpy).toHaveBeenCalledTimes(1)
    const afterDurable = new Store(file, account, password)
    expect(afterDurable.get(d.deviceId).descriptor.name).toBe('renamed-after-touch')
    expect(afterDurable.get(d.deviceId).descriptor.clientVersion).toBe('1.0.3')
    expect(afterDurable.get(d.deviceId).lastSeenAt).toBe(now)
  })

  it('catches background debounced touch save errors without poisoning writeQueue', async () => {
    const d = descriptor()
    await store.register(d)
    const persistError = vi.fn()
    store.onPersistError = persistError

    mkdirSync(file + '.tmp')
    try {
      now += 100
      store.touch(d.deviceId, '2.0.0')
      await vi.waitFor(() => {
        expect(persistError).toHaveBeenCalledTimes(1)
      }, { timeout: 2000 })
    } finally {
      rmSync(file + '.tmp', { recursive: true, force: true })
    }

    await store.rename(d.deviceId, 'recovered-after-touch-error')
    expect(saved().devices[d.deviceId].descriptor.name).toBe('recovered-after-touch-error')
    expect(saved().devices[d.deviceId].descriptor.clientVersion).toBe('2.0.0')
  })

  it('rolls back in-memory state on failed writes without invoking onInvalidate or poisoning writeQueue', async () => {
    const d = descriptor()
    const initial = await store.register(d)
    const invalidated = vi.fn()
    store.onInvalidate = invalidated
    const beforeDisk = readFileSync(file, 'utf8')

    mkdirSync(file + '.tmp')
    try {
      const fresh = descriptor()
      await expect(store.register(fresh)).rejects.toThrow()
      expect(() => store.get(fresh.deviceId)).toThrow('DEVICE_NOT_FOUND')

      await expect(store.register({ ...d, name: 'failed-reregister' })).rejects.toThrow()
      expect(store.get(d.deviceId).descriptor.name).toBe(d.name)
      expect(store.authenticate(initial.accessToken).descriptor.deviceId).toBe(d.deviceId)

      await expect(store.rename(d.deviceId, 'failed-rename')).rejects.toThrow()
      expect(store.get(d.deviceId).descriptor.name).toBe(d.name)

      await expect(store.invalidate(d.deviceId)).rejects.toThrow()
      expect(store.authenticate(initial.accessToken).descriptor.deviceId).toBe(d.deviceId)

      await expect(store.revoke(d.deviceId)).rejects.toThrow()
      expect(store.get(d.deviceId).revoked).toBe(false)
      expect(store.authenticate(initial.accessToken).descriptor.deviceId).toBe(d.deviceId)

      expect(invalidated).not.toHaveBeenCalled()
      expect(readFileSync(file, 'utf8')).toBe(beforeDisk)
    } finally {
      rmSync(file + '.tmp', { recursive: true, force: true })
    }

    // Subsequent mutations succeed cleanly after the failure clears.
    await store.rename(d.deviceId, 'after-rollback')
    expect(store.get(d.deviceId).descriptor.name).toBe('after-rollback')
    await store.revoke(d.deviceId)
    expect(invalidated).toHaveBeenCalledWith(d.deviceId)
  })

  it('keeps in-memory state isolated during saveAsync and preserves concurrent touch updates', async () => {
    const d = descriptor()
    const initial = await store.register(d)
    const origSaveAsync = (store as unknown as { saveAsync: (...args: unknown[]) => Promise<void> }).saveAsync.bind(store)

    const holdOnce = (mode: 'resolve' | 'reject') => {
      let markStarted!: () => void
      let release!: () => void
      const started = new Promise<void>(resolve => { markStarted = resolve })
      const gate = new Promise<void>(resolve => { release = resolve })
      const spy = vi.spyOn(store as unknown as { saveAsync: (...args: unknown[]) => Promise<void> }, 'saveAsync')
        .mockImplementationOnce(async (...args: unknown[]) => {
          markStarted()
          await gate
          if (mode === 'reject') throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
          await origSaveAsync(...args)
        })
      return { started, release, spy }
    }

    // 1. New device stays invisible to synchronous readers until saveAsync resolves.
    const fresh = descriptor()
    const newHold = holdOnce('resolve')
    const newPending = store.register(fresh)
    await newHold.started
    expect(() => store.get(fresh.deviceId)).toThrow('DEVICE_NOT_FOUND')
    expect(store.list().map(item => item.descriptor.deviceId)).not.toContain(fresh.deviceId)
    newHold.release()
    await newPending
    newHold.spy.mockRestore()
    expect(store.get(fresh.deviceId).descriptor.deviceId).toBe(fresh.deviceId)

    // 2. Re-registration keeps old tokens valid during saveAsync and preserves concurrent touch on failure and success.
    const failReregHold = holdOnce('reject')
    const failReregPending = store.register({ ...d, name: 'failed-rereg' })
    await failReregHold.started
    expect(store.authenticate(initial.accessToken).descriptor.name).toBe(d.name)
    now += 250
    store.touch(d.deviceId, '9.1.0')
    failReregHold.release()
    await expect(failReregPending).rejects.toThrow('disk full')
    failReregHold.spy.mockRestore()
    expect(store.get(d.deviceId).descriptor.name).toBe(d.name)
    expect(store.get(d.deviceId).descriptor.clientVersion).toBe('9.1.0')
    expect(store.get(d.deviceId).lastSeenAt).toBe(now)
    expect(store.authenticate(initial.accessToken).descriptor.deviceId).toBe(d.deviceId)

    const okReregHold = holdOnce('resolve')
    const okReregPending = store.register({ ...d, name: 'succeeded-rereg' })
    await okReregHold.started
    expect(store.authenticate(initial.accessToken).descriptor.name).toBe(d.name)
    now += 250
    store.touch(d.deviceId, '9.2.0')
    okReregHold.release()
    const replaced = await okReregPending
    okReregHold.spy.mockRestore()
    expect(store.get(d.deviceId).descriptor.name).toBe('succeeded-rereg')
    expect(store.get(d.deviceId).descriptor.clientVersion).toBe('9.2.0')
    expect(store.get(d.deviceId).lastSeenAt).toBe(now)
    expect(() => store.authenticate(initial.accessToken)).toThrow('AUTH_INVALID')
    expect(store.authenticate(replaced.accessToken).descriptor.deviceId).toBe(d.deviceId)

    // 3. Revoke keeps device active and token valid during saveAsync; failed revoke leaves it active.
    const revokeHold = holdOnce('reject')
    const revokePending = store.revoke(d.deviceId)
    await revokeHold.started
    expect(store.get(d.deviceId).revoked).toBe(false)
    expect(store.authenticate(replaced.accessToken).descriptor.deviceId).toBe(d.deviceId)
    revokeHold.release()
    await expect(revokePending).rejects.toThrow('disk full')
    revokeHold.spy.mockRestore()
    expect(store.get(d.deviceId).revoked).toBe(false)
    expect(store.authenticate(replaced.accessToken).descriptor.deviceId).toBe(d.deviceId)
  })

  it('re-arms touch timer after a failed durable save and drains dirty touch state in flush()', async () => {
    const d = descriptor()
    await store.register(d)

    // 1. Durable save clears pending touchTimer then fails transiently: timer must re-arm and persist touch.
    now += 100
    store.touch(d.deviceId, '3.0.0')
    mkdirSync(file + '.tmp')
    try {
      await expect(store.rename(d.deviceId, 'transient-fail')).rejects.toThrow()
    } finally {
      rmSync(file + '.tmp', { recursive: true, force: true })
    }
    await vi.waitFor(() => {
      expect(saved().devices[d.deviceId].descriptor.clientVersion).toBe('3.0.0')
    }, { timeout: 2000 })

    // 2. flush() called while a durable save is in-flight and fails must drain the restored touchDirty state.
    const origSaveAsync = (store as unknown as { saveAsync: (...args: unknown[]) => Promise<void> }).saveAsync.bind(store)
    let markStarted!: () => void
    let release!: () => void
    const started = new Promise<void>(resolve => { markStarted = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    const saveSpy = vi.spyOn(store as unknown as { saveAsync: (...args: unknown[]) => Promise<void> }, 'saveAsync')
      .mockImplementationOnce(async (...args: unknown[]) => {
        markStarted()
        await gate
        mkdirSync(file + '.tmp')
        try {
          await origSaveAsync(...args)
        } finally {
          rmSync(file + '.tmp', { recursive: true, force: true })
        }
      })

    now += 100
    store.touch(d.deviceId, '4.0.0')
    const failingRename = store.rename(d.deviceId, 'fail-during-flush')
    await started
    const flushPending = store.flush()
    release()
    await expect(failingRename).rejects.toThrow()
    await flushPending
    saveSpy.mockRestore()
    expect(saved().devices[d.deviceId].descriptor.clientVersion).toBe('4.0.0')

    // 3. flush() must also persist a touch() that arrives while flush() is awaiting an in-flight write.
    let markSecondStarted!: () => void
    let releaseSecond!: () => void
    const secondStarted = new Promise<void>(resolve => { markSecondStarted = resolve })
    const secondGate = new Promise<void>(resolve => { releaseSecond = resolve })
    const secondSpy = vi.spyOn(store as unknown as { saveAsync: (...args: unknown[]) => Promise<void> }, 'saveAsync')
      .mockImplementationOnce(async (...args: unknown[]) => {
        await origSaveAsync(...args)
        markSecondStarted()
        await secondGate
      })
    const inFlightRename = store.rename(d.deviceId, 'during-flush-touch')
    await secondStarted
    const drainFlush = store.flush()
    now += 100
    store.touch(d.deviceId, '5.0.0')
    releaseSecond()
    await inFlightRename
    await drainFlush
    secondSpy.mockRestore()
    expect(saved().devices[d.deviceId].descriptor.name).toBe('during-flush-touch')
    expect(saved().devices[d.deviceId].descriptor.clientVersion).toBe('5.0.0')
  })

  it('redacts local paths and error details in default onPersistError', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const err = Object.assign(new Error(`ENOSPC: no space left on device, open '${file}.tmp'`), { code: 'ENOSPC' })
    store.onPersistError(err)
    expect(errorSpy).toHaveBeenCalledTimes(1)
    const rendered = errorSpy.mock.calls[0]!.map(String).join(' ')
    expect(rendered).toContain('Error (ENOSPC)')
    expect(rendered).not.toContain(dir)
    expect(rendered).not.toContain('state.json')
    expect(rendered).not.toContain('no space left')
  })

  it('yields the event loop across 512-token serialization chunks at 16,384 tokens', async () => {
    const d = descriptor()
    const other = descriptor()
    await store.register(d)
    const otherTokens = await store.register(other)
    // Seed 16,380 filler tokens + 2 tokens for `other` so re-registering `d` keeps the store at the 16,384-token cap.
    rewrite(state => {
      const keepAccess = state.tokens[hash(otherTokens.accessToken)]
      const keepRefresh = state.tokens[hash(otherTokens.refreshToken)]
      state.tokens = {
        [hash(otherTokens.accessToken)]: keepAccess,
        [hash(otherTokens.refreshToken)]: keepRefresh,
      }
      for (let i = 0; i < 16380; i++) {
        state.tokens[hash(`other-filler-${i}`)] = {
          kind: 'access', deviceId: other.deviceId, expires: now + 3_600_000, used: false,
        }
      }
    })

    const countInterleavedTurns = async (operation: Promise<unknown>) => {
      let done = false
      let immediateTurns = 0
      let authChecks = 0
      void operation.finally(() => { done = true })
      while (!done) {
        await new Promise<void>(resolve => setImmediate(resolve))
        if (done) break
        immediateTurns++
        expect(store.authenticate(otherTokens.accessToken).descriptor.deviceId).toBe(other.deviceId)
        authChecks++
      }
      await operation
      return { immediateTurns, authChecks }
    }

    const regYields = await countInterleavedTurns(store.register({ ...d, name: 'at-16384-cap' }))
    const renameYields = await countInterleavedTurns(store.rename(d.deviceId, 'renamed-at-cap'))

    expect(Object.keys(saved().tokens).length).toBe(16384)
    // 16,384 tokens serialized in 512-entry chunks produces 31 explicit setImmediate yields per save.
    expect(regYields.immediateTurns).toBeGreaterThanOrEqual(31)
    expect(regYields.authChecks).toBeGreaterThanOrEqual(31)
    expect(renameYields.immediateTurns).toBeGreaterThanOrEqual(31)
    expect(renameYields.authChecks).toBeGreaterThanOrEqual(31)
  })
})

it('slides a legacy grant, recovers once across restart and respects its original absolute limit', async () => {
  const day = 86_400_000, start = now
  const d = descriptor(), first = await store.register(d)
  rewrite(state => { delete state.tokens[hash(first.refreshToken)].startedAt })
  const policy = parseRefreshPolicy({ DSH_SERVER_REFRESH_SLIDING_ENABLED: '1', DSH_SERVER_REFRESH_MAX_LIFETIME_DAYS: '60' })
  store = new Store(file, account, password, true, policy)
  now += 20 * day
  const second = await store.refresh(d.deviceId, first.refreshToken)
  expect(second.refreshTokenExpiresAt).toBe(start + 50 * day)
  store = new Store(file, account, password, true, policy)
  now += day
  expect(await store.refresh(d.deviceId, first.refreshToken)).toEqual(second)
  const third = await store.refresh(d.deviceId, second.refreshToken)
  await expect(store.refresh(d.deviceId, first.refreshToken)).rejects.toThrow('AUTH_INVALID')
  now += 20 * day
  const last = await store.refresh(d.deviceId, third.refreshToken)
  expect(last.refreshTokenExpiresAt).toBe(start + 60 * day)
  now = last.refreshTokenExpiresAt
  await expect(store.refresh(d.deviceId, last.refreshToken)).rejects.toThrow('TOKEN_EXPIRED')
})

it('stops recovery at a shortened successor deadline even after pruning and restart', async () => {
  const day = 86_400_000, start = now, d = descriptor()
  store = new Store(file, account, password, true, { sliding: true })
  const first = await store.register(d)
  now += 10 * day
  const previous = await store.refresh(d.deviceId, first.refreshToken)
  expect(previous.refreshTokenExpiresAt).toBe(start + 40 * day)

  const policy = { sliding: true, maxLifetimeDays: 30 }
  store = new Store(file, account, password, true, policy)
  now += 10 * day
  const next = await store.refresh(d.deviceId, previous.refreshToken)
  expect(next.refreshTokenExpiresAt).toBe(start + 30 * day)
  const recover = () => store.refresh(d.deviceId, previous.refreshToken)
  now = next.refreshTokenExpiresAt - 1
  expect(await recover()).toEqual(next)
  now++
  const expired = { code: 'TOKEN_EXPIRED', status: 401 }
  await expect(recover()).rejects.toMatchObject(expired)
  await store.register(descriptor())
  expect(saved().tokens[hash(next.refreshToken)]).toBeUndefined()
  store = new Store(file, account, password, true, policy)
  await expect(recover()).rejects.toMatchObject(expired)
})

it('bounds sliding history and rejects inactive or revoked credentials', async () => {
  store = new Store(file, account, password, true, { sliding: true })
  const d = descriptor(), idle = descriptor(), inactive = await store.register(idle)
  let pair = await store.register(d)
  for (let i = 0; i < 40; i++) {
    now += 86_400_000
    pair = await store.refresh(d.deviceId, pair.refreshToken)
    expect(pair.refreshTokenExpiresAt).toBe(now + 30 * 86_400_000)
  }
  expect(Object.keys(saved().tokens).length).toBeLessThanOrEqual(4)
  await expect(store.refresh(idle.deviceId, inactive.refreshToken)).rejects.toThrow()
  await store.revoke(d.deviceId)
  await expect(store.refresh(d.deviceId, pair.refreshToken)).rejects.toThrow('DEVICE_REVOKED')
})

it('fails startup on ambiguous renewal settings', async () => {
  expect(parseRefreshPolicy({})).toEqual({ sliding: false })
  await runScenarios([['yes', ''], ['0', '365'], ['true', '29'], ['1', '365.5'], ['1', '36501']].map(([flag, days]) => ({
    name: String(flag) + '/' + String(days),
    run: async () => {
      expect(() => parseRefreshPolicy({
        DSH_SERVER_REFRESH_SLIDING_ENABLED: flag, DSH_SERVER_REFRESH_MAX_LIFETIME_DAYS: days,
      })).toThrow()
    },
  })))
})

it('validates device descriptor UTF-8 name bounds in Store.rename before persisting', async () => {
  const d = descriptor()
  await store.register(d)
  for (const validName of ['a'.repeat(100), 'b'.repeat(128), '中'.repeat(42)]) {
    const updated = await store.rename(d.deviceId, validName)
    expect(updated.descriptor.name).toBe(validName)
    store = new Store(file, account, password)
    expect(store.get(d.deviceId).descriptor.name).toBe(validName)
  }
  const persistedBefore = readFileSync(file, 'utf8')
  for (const invalidName of ['中'.repeat(43), '😀'.repeat(33), 'a'.repeat(129), '   ', '']) {
    await expect(store.rename(d.deviceId, invalidName)).rejects.toMatchObject({ code: 'INVALID_MESSAGE', status: 400 })
  }
  expect(store.get(d.deviceId).descriptor.name).toBe('中'.repeat(42))
  expect(readFileSync(file, 'utf8')).toBe(persistedBefore)
  store = new Store(file, account, password)
  expect(store.get(d.deviceId).descriptor.name).toBe('中'.repeat(42))
})
