import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as remotePlugin from '../src/index.js'
import type { Config } from '../src/config.js'
import type { ControlRouteHandler } from '../src/control-route.js'

const directories: string[] = []
const disabledAgentDomains = { codex: { enabled: false }, acp: { enabled: false } }
const LIFECYCLE_WAIT_OPTIONS = { timeout: 5_000 } as const

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })))
})

describe('Cordis plugin lifecycle', () => {
  it('upgrades through the scheduled production path only on an idle Harness Host with local permission', async () => {
    const home = await mkdtemp(join(tmpdir(), 'remote-idle-'))
    directories.push(home)
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    let handler!: ControlRouteHandler
    let config: Config = {
      ...disabledAgentDomains, serverUrl: 'https://idle.example.com', hostControl: { enabled: false },
      loopback: { ports: [3000] },
    }
    const schedule = vi.fn(async () => ({ items: [], shown: 0, total: 0, limit: 1, offset: 0 }))
    let live: unknown[] = []
    ctx.provide('sessions', { list: () => live } as never)
    ctx.provide('agents', { list: () => [] } as never)
    ctx.provide('jobs', { list: () => [] } as never)
    ctx.provide('schedule', { list: schedule } as never)
    ctx.provide('settings', { register: () => ({
      get: () => config, replace: async (value: Config) => { config = value },
    }) } as never)
    ctx.provide('typertGateway', typertGateway())
    ctx.provide('connection', { rpc: { handle: (_channel: string, value: ControlRouteHandler) => {
      handler = value
      return async () => undefined
    } } } as never)
    const updateBundle = vi.fn(async () => ({ result: { application: 'applied' } }))
    const listBundles = vi.fn(async () => [{ name: 'ds-harness-remote', update: 'registry' }])
    ctx.provide('pluginManager', { listBundles, updateBundle } as never)
    const request = vi.fn(async () => Response.json({ latest: '999.0.0' }))
    vi.stubGlobal('fetch', request)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const fiber = await ctx.plugin(remotePlugin, config)
    try {
      await vi.waitFor(() => {
        expect(ctx.dsHarnessRemote.idleForUpgrade()).toBe(true)
        expect(ctx.dsHarnessRemoteClient.idleForUpgrade()).toBe(true)
      }, LIFECYCLE_WAIT_OPTIONS)
      await vi.advanceTimersByTimeAsync(90_000)
      expect(request).toHaveBeenCalled()
      expect(updateBundle).not.toHaveBeenCalled()
      const signal = new AbortController().signal
      expect(await handler('settings.updates.set', { channel: 'stable', autoUpgrade: true }, signal)).toMatchObject({ ok: true })
      expect(config.updates?.autoUpgrade).toBe(true)
      expect(await handler('plugin.check', {}, signal)).toMatchObject({ ok: true, value: { checked: true } })
      expect(updateBundle).not.toHaveBeenCalled()
      listBundles.mockClear()
      live = [{}]
      await vi.advanceTimersByTimeAsync(6 * 3_600_000)
      expect(listBundles).not.toHaveBeenCalled()
      live = []
      listBundles.mockImplementationOnce(async () => {
        live = [{}]
        return [{ name: 'ds-harness-remote', update: 'registry' }]
      })
      await vi.advanceTimersByTimeAsync(6 * 3_600_000)
      expect(listBundles).toHaveBeenCalled()
      expect(updateBundle).not.toHaveBeenCalled()
      live = []
      await vi.advanceTimersByTimeAsync(6 * 3_600_000)
      expect(schedule).toHaveBeenCalledTimes(4)
      expect(updateBundle).toHaveBeenCalledTimes(1)
      expect(updateBundle).toHaveBeenCalledWith('ds-harness-remote', '999.0.0', { requestId: expect.any(String) })
    } finally {
      vi.useRealTimers()
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  }, 15_000)

  it('migrates only owned legacy entries without disabling an unrelated plugin', async () => {
    const dshHome = await mkdtemp(join(tmpdir(), 'dsh-remote-legacy-ownership-'))
    directories.push(dshHome)
    vi.stubEnv('DSH_HOME', dshHome)
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline fixture') }))
    const entries = [
      { id: 'current', options: { id: 'current', name: '@dsh-remote/plugin', disabled: false } },
      { id: 'foreign', options: { id: 'foreign', name: 'dsh-remote', disabled: false } },
      { id: 'foreign-null', options: { id: 'foreign-null', name: 'dsh-remote', disabled: null } },
      { id: 'foreign-disabled', options: { id: 'foreign-disabled', name: 'dsh-remote', disabled: true } },
      { id: 'owned', options: { id: 'owned', name: '@dsh-remote/plugin', disabled: false } },
      { id: 'owned-disabled', options: { id: 'owned-disabled', name: '@dsh-remote/plugin', disabled: true } },
      { id: 'other', options: { id: 'other', name: 'another-plugin', disabled: false } },
    ]
    const update = vi.fn(async (id: string, options: { disabled?: boolean | null }) => {
      Object.assign(entries.find(entry => entry.id === id)!.options, options)
    })
    const ctx = new Context()
    ctx.provide('loader', { locate: () => 'current', entries: () => entries, update } as never)
    ctx.provide('settings', settings({ deviceName: 'Cordis ownership test host' }))
    ctx.provide('typertGateway', typertGateway())
    ctx.provide('connection', connection())
    const fiber = await ctx.plugin(remotePlugin, { ...disabledAgentDomains, deviceName: 'Cordis ownership test host' })
    try {
      await vi.waitFor(() => expect(ctx.dsHarnessRemote.currentIdentity()).toBeDefined(), LIFECYCLE_WAIT_OPTIONS)
      expect(update.mock.calls).toEqual([['owned', { disabled: true }]])
      expect(entries.map(entry => [entry.id, entry.options.disabled])).toEqual([
        ['current', false], ['foreign', false], ['foreign-null', null], ['foreign-disabled', true],
        ['owned', true], ['owned-disabled', true], ['other', false],
      ])
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('keeps the entry Config on a registry that resolves a registration without a stored section', async () => {
    const dshHome = await mkdtemp(join(tmpdir(), 'dsh-remote-legacy-registry-'))
    directories.push(dshHome)
    vi.stubEnv('DSH_HOME', dshHome)
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline fixture') }))
    const config: Config = {
      ...disabledAgentDomains,
      serverUrl: 'https://legacy.example.com',
      loopback: { ports: [8080] },
      acp: { enabled: true },
    }
    // `dsh-settings@0.2.1-rc.3` resolves a registration as
    // `schema(mergeLayers(base, user))`; a plugin with no stored section has no
    // override layer, and `mergeLayers` then returns that layer unchanged, so
    // `base` never reaches the schema. The registry also calls the schema
    // directly, so a volatile entry schema resolves to a `{ get }` accessor.
    let registerSchema: ((input?: unknown) => unknown) | undefined
    let resolvedFromSchema: unknown
    const register = vi.fn((_ns: string, schema: (input?: unknown) => unknown, options?: { validate?: (value: unknown) => void }) => {
      registerSchema = schema
      resolvedFromSchema = schema(undefined)
      options?.validate?.(resolvedFromSchema)
      return { get: () => resolvedFromSchema, replace: async () => undefined }
    })
    const ctx = new Context()
    ctx.provide('settings', { register } as never)
    ctx.provide('typertGateway', typertGateway())
    ctx.provide('connection', connection())
    const fiber = await ctx.plugin(remotePlugin, config)
    try {
      await vi.waitFor(() => {
        expect(ctx.get('dsHarnessRemote')).toBeDefined()
        expect(ctx.get('dsHarnessRemoteClient')).toBeDefined()
      }, LIFECYCLE_WAIT_OPTIONS)
      expect(register).toHaveBeenCalledOnce()
      expect(ctx.dsHarnessRemoteClient.status().serverUrl).toBe('https://legacy.example.com')
      // Nested entry Config must survive: schemastery resolves `loopback` and
      // `acp` to default-only containers, which previously overwrote the entry
      // Config when it was merged as a flat layer on read.
      expect(resolvedFromSchema).toMatchObject({ loopback: { ports: [8080] }, acp: { enabled: true } })
      // A stored section still wins, including an explicit reset to an empty list.
      expect(registerSchema?.({ loopback: { ports: [] } })).toMatchObject({ loopback: { ports: [] } })
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('switches Server authority live and cancels discovery belonging to the old Server', async () => {
    const dshHome = await mkdtemp(join(tmpdir(), 'dsh-remote-server-switch-'))
    directories.push(dshHome)
    vi.stubEnv('DSH_HOME', dshHome)
    let config: Config = { ...disabledAgentDomains, serverUrl: 'https://old.example.com' }
    let handler!: ControlRouteHandler
    let oldRequestSignal: AbortSignal | null | undefined
    const requests: string[] = []
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input)
      requests.push(url)
      if (url === 'https://old.example.com/api/v1/auth/oauth/providers') {
        oldRequestSignal = init?.signal
        return new Promise<Response>((_resolve, reject) => {
          oldRequestSignal!.addEventListener('abort', () => reject(oldRequestSignal!.reason), { once: true })
        })
      }
      if (url === 'https://new.example.com/api/v1/auth/oauth/providers') {
        return Response.json({ items: [{ id: 'github', displayName: 'GitHub',
          startUrl: '/api/v1/auth/oauth/github/start', qrStartUrl: '/api/v1/auth/oauth/qr/start?provider=github' }] })
      }
      return Response.json({ error: { code: 'AUTHORIZATION_REQUIRED', message: 'Sign in required' } }, { status: 401 })
    }))
    const ctx = new Context()
    ctx.provide('settings', { register: () => ({
      get: () => config, replace: async (value: Config) => { config = value },
    }) } as never)
    ctx.provide('typertGateway', typertGateway())
    ctx.provide('connection', { rpc: { handle: (_channel: string, value: ControlRouteHandler) => {
      handler = value
      return async () => undefined
    } } } as never)
    const fiber = await ctx.plugin(remotePlugin, config)
    const call = (endpoint: string, payload: unknown = {}) => handler(endpoint, payload, new AbortController().signal)
    try {
      await vi.waitFor(() => {
        expect(handler).toBeDefined()
        expect(ctx.dsHarnessRemote.currentIdentity()).toBeDefined()
        expect(ctx.dsHarnessRemoteClient.status().serverUrl).toBe(config.serverUrl)
      }, LIFECYCLE_WAIT_OPTIONS)
      const oldHost = ctx.dsHarnessRemote, oldClient = ctx.dsHarnessRemoteClient
      const hostClose = vi.spyOn(oldHost, 'close'), clientClose = vi.spyOn(oldClient, 'close')
      const pending = call('client.account.providers')
      await vi.waitFor(() => { expect(oldRequestSignal).toBeDefined() }, LIFECYCLE_WAIT_OPTIONS)
      await expect(call('settings.server.set', { serverUrl: 'https://new.example.com/' })).resolves.toMatchObject({
        ok: true, value: { config: { serverUrl: 'https://new.example.com' }, applies: 'live', associations: {} },
      })
      expect(oldRequestSignal?.aborted).toBe(true)
      await expect(pending).resolves.toMatchObject({ ok: false })
      expect(hostClose).toHaveBeenCalledOnce()
      expect(clientClose).toHaveBeenCalledOnce()
      expect(ctx.dsHarnessRemote).not.toBe(oldHost)
      expect(ctx.dsHarnessRemoteClient).not.toBe(oldClient)
      expect(ctx.dsHarnessRemote.currentIdentity().deviceId).not.toBe(oldHost.currentIdentity().deviceId)
      await expect(call('status')).resolves.toMatchObject({ ok: true, value: { serverUrl: 'https://new.example.com' } })
      await expect(call('client.account.providers')).resolves.toMatchObject({ ok: true, value: [{ id: 'github' }] })
      const newHost = ctx.dsHarnessRemote
      await call('settings.server.set', { serverUrl: 'https://new.example.com' })
      expect(ctx.dsHarnessRemote).toBe(newHost)
      expect(requests.filter(url => url === 'https://new.example.com/api/v1/auth/oauth/providers')).toHaveLength(1)
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('does not block Harness startup while runtime services are unavailable', async () => {
    const ctx = new Context()
    const fiber = await ctx.plugin(remotePlugin, { ...disabledAgentDomains, deviceName: 'Cordis pending host' })

    expect(fiber.state).toBe(2)
    expect(fiber.inject).toEqual({})
    expect(ctx.get('dsHarnessRemote')).toBeUndefined()

    await fiber.dispose()
    await ctx.fiber.dispose()
  })

  it('automatically migrates storage on upgrade before loading Typert and disposes its runtime', async () => {
    const dshHome = await mkdtemp(join(tmpdir(), 'dsh-remote-cordis-'))
    directories.push(dshHome)
    vi.stubEnv('DSH_HOME', dshHome)

    const original = await new remotePlugin.IdentityStore({ directory: join(dshHome, 'remote') }).loadOrCreate('Cordis test host')

    const ctx = new Context()
    let identityReadyWhenControlRegistered: boolean | undefined
    ctx.provide('settings', settings({ deviceName: 'Cordis test host' }))
    ctx.provide('typertGateway', typertGateway())
    ctx.provide('connection', connection(() => {
      try {
        ctx.dsHarnessRemote.currentIdentity()
        identityReadyWhenControlRegistered = true
      } catch {
        identityReadyWhenControlRegistered = false
      }
    }))
    const fiber = await ctx.plugin(remotePlugin, { ...disabledAgentDomains, deviceName: 'Cordis test host' })

    await vi.waitFor(() => {
      expect(ctx.dsHarnessRemote.currentIdentity()).toMatchObject({ name: 'Cordis test host' })
      expect(ctx.dsHarnessRemote.diagnostics()).toMatchObject({
        loaded: true,
        capabilities: expect.arrayContaining(['harness.remote.v1', 'harness.remote.transfer.v1']),
      })
    }, LIFECYCLE_WAIT_OPTIONS)
    expect(ctx.dsHarnessRemote.currentIdentity()).toEqual(original)

    expect(identityReadyWhenControlRegistered).toBe(false)

    await fiber.dispose()
    expect(ctx.get('dsHarnessRemote')).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('migrates legacy storage with interrupted credential temp files and dead lock, then refreshes expired Host accessToken on startup', async () => {
    const dshHome = await mkdtemp(join(tmpdir(), 'dsh-remote-367-upgrade-'))
    directories.push(dshHome)
    vi.stubEnv('DSH_HOME', dshHome)

    const serverUrl = 'https://dsh.r2049.cn'
    const legacyRoot = join(dshHome, 'remote')
    const hostDir = remotePlugin.serverStorageDirectory(legacyRoot, serverUrl, 'host')
    const clientDir = remotePlugin.serverStorageDirectory(legacyRoot, serverUrl, 'client')
    const hostStore = new remotePlugin.IdentityStore({ directory: hostDir, role: 'host' })
    const hostIdentity = await hostStore.loadOrCreate('Host')
    const clientIdentity = await new remotePlugin.IdentityStore({ directory: clientDir, role: 'client' }).loadOrCreate('Client')
    const trustedPeer = await hostStore.trustPeer({
      deviceId: clientIdentity.deviceId,
      name: 'Client',
      platform: 'linux',
      publicKey: clientIdentity.publicKey,
    })
    const now = Date.now()
    await new remotePlugin.ServerCredentialStore(hostDir).save({
      serverUrl,
      deviceId: hostIdentity.deviceId,
      authorizationMethod: 'account',
      account: 'host@example.com',
      accessToken: 'expired-access-token-0000',
      accessTokenExpiresAt: now - 345_000,
      refreshToken: 'valid-refresh-token-0000',
      refreshTokenExpiresAt: now + 86_400_000,
    })
    const { readFile, writeFile } = await import('node:fs/promises')
    const { createHash } = await import('node:crypto')
    const { spawn } = await import('node:child_process')
    const firstChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 50)'], { stdio: 'ignore' })
    const secondChild = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
    await Promise.all([
      new Promise<void>(resolve => firstChild.once('exit', () => resolve())),
      new Promise<void>(resolve => secondChild.once('exit', () => resolve())),
    ])
    const exitedOwnerPid = firstChild.pid!
    const exitedTakeoverPid = secondChild.pid!
    const lockRecord = `${exitedOwnerPid}\n`
    const takeoverName = `device.lock.takeover-${createHash('sha256').update(lockRecord).digest('hex').slice(0, 16)}`
    const hostDeviceBytes = await readFile(join(hostDir, 'device.json'))
    const hostKeyBytes = await readFile(join(hostDir, 'device.key'))
    const hostPeersBytes = await readFile(join(hostDir, 'trusted-peers.json'))
    await writeFile(join(hostDir, `server-credentials.json.${exitedOwnerPid}.01a1b6d8-e8b5-7000-8000-000000000002.tmp`), '{partial', { mode: 0o600 })
    await writeFile(join(hostDir, 'device.lock'), lockRecord, { mode: 0o600 })
    await writeFile(join(hostDir, takeoverName), `${exitedTakeoverPid}\n`, { mode: 0o600 })

    const refreshedAccessToken = 'refreshed-access-token-1111'
    const refreshedExpiresAt = now + 597_000
    const refreshCalls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      refreshCalls.push(url)
      if (url.endsWith('/api/v1/auth/refresh')) {
        return Response.json({
          accessToken: refreshedAccessToken,
          accessTokenExpiresAt: refreshedExpiresAt,
          refreshToken: 'valid-refresh-token-1111',
          refreshTokenExpiresAt: now + 86_400_000,
        })
      }
      return Response.json({ items: [] })
    }))

    const ctx = new Context()
    ctx.provide('settings', settings({ deviceName: 'Host', serverUrl }))
    ctx.provide('typertGateway', typertGateway())
    ctx.provide('connection', connection())
    const fiber = await ctx.plugin(remotePlugin, { ...disabledAgentDomains, deviceName: 'Host', serverUrl })
    try {
      const migratedHostDir = remotePlugin.serverStorageDirectory(join(dshHome, 'ds-harness-remote'), serverUrl, 'host')
      await vi.waitFor(async () => {
        expect(refreshCalls.some(url => url.endsWith('/api/v1/auth/refresh'))).toBe(true)
        const updated = await new remotePlugin.ServerCredentialStore(migratedHostDir).load(serverUrl, hostIdentity.deviceId)
        expect(updated?.accessToken).toBe(refreshedAccessToken)
        expect(updated?.accessTokenExpiresAt).toBe(refreshedExpiresAt)
      }, LIFECYCLE_WAIT_OPTIONS)
      expect(ctx.dsHarnessRemote.currentIdentity()).toEqual(hostIdentity)
      expect(await readFile(join(migratedHostDir, 'device.json'))).toEqual(hostDeviceBytes)
      expect(await readFile(join(migratedHostDir, 'device.key'))).toEqual(hostKeyBytes)
      expect(await readFile(join(migratedHostDir, 'trusted-peers.json'))).toEqual(hostPeersBytes)
      const reloadedStore = new remotePlugin.IdentityStore({ directory: migratedHostDir, role: 'host' })
      await reloadedStore.loadOrCreate('Host')
      expect(reloadedStore.listTrustedPeers()).toEqual([trustedPeer])
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  }, 15_000)

  it('waits for Desktop connection before activating even when Typert is ready', async () => {
    const dshHome = await mkdtemp(join(tmpdir(), 'dsh-remote-late-connection-'))
    directories.push(dshHome)
    vi.stubEnv('DSH_HOME', dshHome)

    const ctx = new Context()
    const handle = vi.fn(() => async () => undefined)
    ctx.provide('settings', settings({ deviceName: 'Cordis delayed connection host' }))
    ctx.provide('typertGateway', typertGateway())
    const fiber = await ctx.plugin(remotePlugin, { ...disabledAgentDomains, deviceName: 'Cordis delayed connection host' })

    expect(ctx.get('dsHarnessRemote')).toBeUndefined()
    ctx.provide('connection', { rpc: { handle } } as never)
    await vi.waitFor(() => {
      expect(ctx.dsHarnessRemote.currentIdentity()).toMatchObject({ name: 'Cordis delayed connection host' })
    }, LIFECYCLE_WAIT_OPTIONS)
    expect(handle).toHaveBeenCalledWith('/ds-harness-remote', expect.any(Function), {
      authority: 'loopback',
    })

    await fiber.dispose()
    expect(ctx.get('dsHarnessRemote')).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('keeps a carrier-less Desktop unavailable even when legacy ApiProxy is provided', async () => {
    const dshHome = await mkdtemp(join(tmpdir(), 'dsh-remote-late-apiproxy-'))
    directories.push(dshHome)
    vi.stubEnv('DSH_HOME', dshHome)

    const ctx = new Context()
    const handlers: Array<{
      channel: string
      handler: (endpoint: string, payload: unknown, signal: AbortSignal) => Promise<unknown>
      disposed: boolean
    }> = []
    ctx.provide('settings', settings({ deviceName: 'Cordis delayed rc.2 host' }))
    ctx.provide('typertGateway', { invoke: vi.fn() } as never)
    ctx.provide('connection', {
      rpc: {
        handle: vi.fn((channel: string, handler: typeof handlers[number]['handler']) => {
          const entry = { channel, handler, disposed: false }
          handlers.push(entry)
          return async () => { entry.disposed = true }
        }),
      },
    } as never)
    const fiber = await ctx.plugin(remotePlugin, { ...disabledAgentDomains, deviceName: 'Cordis delayed rc.2 host' })

    expect(ctx.get('dsHarnessRemote')).toBeUndefined()
    await vi.waitFor(() => expect(handlers).toHaveLength(1), LIFECYCLE_WAIT_OPTIONS)
    expect(handlers[0]?.channel).toBe('/ds-harness-remote')
    await expect(handlers[0]?.handler('status', {}, new AbortController().signal)).resolves.toMatchObject({
      ok: true,
      value: {
        mode: 'local',
        available: false,
        hostAuthorizationAvailable: false,
      },
    })
    ctx.provide('apiProxy', {} as never)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(ctx.get('dsHarnessRemote')).toBeUndefined()
    expect(handlers[0]?.disposed).toBe(false)

    await fiber.dispose()
    expect(ctx.get('dsHarnessRemote')).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('keeps loopback control alive when legacy storage has a credentialed corrupt client and recovers live on reset', async () => {
    const dshHome = await mkdtemp(join(tmpdir(), 'dsh-remote-corrupt-recovery-'))
    directories.push(dshHome)
    vi.stubEnv('DSH_HOME', dshHome)
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(
      { error: { code: 'AUTHORIZATION_REQUIRED', message: 'Sign in required' } },
      { status: 401 },
    )))

    const serverUrl = 'https://dsh.r2049.cn'
    const legacyRoot = join(dshHome, 'remote')
    const hostDir = remotePlugin.serverStorageDirectory(legacyRoot, serverUrl, 'host')
    const clientDir = remotePlugin.serverStorageDirectory(legacyRoot, serverUrl, 'client')
    const hostIdentity = await new remotePlugin.IdentityStore({ directory: hostDir, role: 'host' }).loadOrCreate('Host')
    const clientIdentity = await new remotePlugin.IdentityStore({ directory: clientDir, role: 'client' }).loadOrCreate('Client')
    const { writeFile } = await import('node:fs/promises')
    await writeFile(join(clientDir, 'device.key'), 'corrupted-key\n')
    await new remotePlugin.ServerCredentialStore(clientDir).save({
      serverUrl,
      deviceId: clientIdentity.deviceId,
      authorizationMethod: 'owned_device',
      accessToken: 'c'.repeat(24),
      accessTokenExpiresAt: Date.now() + 60_000,
      refreshToken: 'r'.repeat(24),
      refreshTokenExpiresAt: Date.now() + 600_000,
    })

    let config: Config = { ...disabledAgentDomains, serverUrl }
    let handler!: ControlRouteHandler
    const ctx = new Context()
    ctx.provide('settings', { register: () => ({
      get: () => config,
      replace: async (value: Config) => { config = value },
    }) } as never)
    ctx.provide('typertGateway', typertGateway())
    ctx.provide('connection', { rpc: { handle: (_channel: string, value: ControlRouteHandler) => {
      handler = value
      return async () => undefined
    } } } as never)

    const fiber = await ctx.plugin(remotePlugin, config)
    const call = (endpoint: string, payload: unknown = {}) => handler(endpoint, payload, new AbortController().signal)
    try {
      await vi.waitFor(() => expect(handler).toBeDefined(), LIFECYCLE_WAIT_OPTIONS)
      await expect(call('status')).resolves.toMatchObject({
        ok: true,
        value: {
          available: false,
          controlUnavailable: false,
          startupError: { code: 'IDENTITY_INVALID' },
        },
      })
      await expect(call('settings.identity.reset', { role: 'client' })).resolves.toMatchObject({
        ok: true,
        value: { applies: 'live' },
      })
      expect(ctx.dsHarnessRemote.currentIdentity().deviceId).toBe(hostIdentity.deviceId)
      const statusAfter = await call('status')
      expect(statusAfter).toMatchObject({
        ok: true,
        value: {
          available: true,
          identityReady: true,
        },
      })
      expect((statusAfter as { value?: { startupError?: unknown } }).value?.startupError).toBeUndefined()
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('registers loopback control, remote tools, and live Server switching alongside another plugin providing the legacy service keys', async () => {
    const dshHome = await mkdtemp(join(tmpdir(), 'dsh-remote-service-conflict-'))
    directories.push(dshHome)
    vi.stubEnv('DSH_HOME', dshHome)
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(
      { error: { code: 'AUTHORIZATION_REQUIRED', message: 'Sign in required' } },
      { status: 401 },
    )))

    let config: Config = { ...disabledAgentDomains, serverUrl: 'https://old.example.com' }
    let handler: ControlRouteHandler | undefined
    const registeredTools: string[] = []
    const foreignHostService = { apiVersion: 1 }
    const foreignClientService = { foreignClient: true }

    const ctx = new Context()
    ctx.provide('settings', { register: () => ({
      get: () => config,
      replace: async (value: Config) => { config = value },
    }) } as never)
    ctx.provide('typertGateway', typertGateway())
    ctx.provide('connection', { rpc: { handle: (_channel: string, value: ControlRouteHandler) => {
      handler = value
      return async () => undefined
    } } } as never)
    ctx.provide('tools', {
      register: (tool: { name: string }) => {
        registeredTools.push(tool.name)
        return () => undefined
      },
    } as never)

    const foreignFiber = await ctx.plugin({
      name: 'dsh-remote',
      apply(peerCtx: Context) {
        peerCtx.provide('dshRemote', foreignHostService as never)
        peerCtx.provide('dshRemoteClient', foreignClientService as never)
      },
    })
    const fiber = await ctx.plugin(remotePlugin, config)
    const call = (endpoint: string, payload: unknown = {}) => handler!(endpoint, payload, new AbortController().signal)
    try {
      await vi.waitFor(() => {
        expect(handler).toBeDefined()
        expect(registeredTools).toContain('remote_list_hosts')
      }, LIFECYCLE_WAIT_OPTIONS)
      expect(ctx.get('dshRemote')).toBe(foreignHostService)
      expect(ctx.get('dshRemoteClient')).toBe(foreignClientService)
      expect(ctx.dsHarnessRemote.currentIdentity()).toBeDefined()
      expect(ctx.dsHarnessRemoteClient.status().serverUrl).toBe('https://old.example.com')
      await expect(call('status')).resolves.toMatchObject({
        ok: true,
        value: {
          available: true,
          serverUrl: 'https://old.example.com',
        },
      })
      await expect(call('settings.server.set', { serverUrl: 'https://new.example.com/' })).resolves.toMatchObject({
        ok: true,
        value: {
          config: { serverUrl: 'https://new.example.com' },
          applies: 'live',
        },
      })
      expect(ctx.get('dshRemote')).toBe(foreignHostService)
      expect(ctx.get('dshRemoteClient')).toBe(foreignClientService)

      expect(ctx.dsHarnessRemote.currentIdentity()).toBeDefined()
      expect(ctx.dsHarnessRemoteClient.status().serverUrl).toBe('https://new.example.com')
    } finally {
      await fiber.dispose()
      await foreignFiber.dispose()
      await ctx.fiber.dispose()
    }
  }, 15_000)

  it('surfaces pre-registration startup failures on control status, settings, and HostLogStore', async () => {
    const dshHome = await mkdtemp(join(tmpdir(), 'dsh-remote-prereg-failure-'))
    directories.push(dshHome)
    vi.stubEnv('DSH_HOME', dshHome)
    vi.stubEnv('DSH_PROFILE', 'pre-fail')

    let registeredRoute: {
      path: string
      auth?: string
      handler(req: unknown, res: unknown, peer?: unknown): Promise<void> | void
    } | undefined
    const ctx = new Context()
    ctx.provide('settings', settings({}))
    ctx.provide('typertGateway', typertGateway())
    ctx.provide('connection', {
      admit: () => { throw new Error('cannot get property "authentication" without inject') },
      rpc: {},
    } as never)
    ctx.provide('webServer', {
      register: (route: typeof registeredRoute) => {
        registeredRoute = route
        return async () => undefined
      },
    } as never)

    const fiber = await ctx.plugin(remotePlugin, {
      ...disabledAgentDomains,
      httpServerAllowlist: ['http://invalid-entry'],
    })
    const ownerPeer = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    const callHttp = async (method: string) => {
      const { Readable } = await import('node:stream')
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({
        type: 'client-request', rpcId: 'req-1', method, payload: {},
      }))]), {
        method: 'POST',
        url: `/ds-harness-remote/${method}`,
        headers: { 'content-type': 'application/json' },
      })
      let status = 0
      let text = ''
      await registeredRoute!.handler(req, {
        writeHead: (code: number) => { status = code },
        end: (chunk?: unknown) => { if (chunk !== undefined) text += String(chunk) },
      }, ownerPeer)
      return { status, body: JSON.parse(text) }
    }

    try {
      await vi.waitFor(() => expect(registeredRoute?.path).toBe('/ds-harness-remote'), LIFECYCLE_WAIT_OPTIONS)
      expect(registeredRoute?.auth).toBe('required')
      await expect(callHttp('status')).resolves.toMatchObject({
        status: 200,
        body: {
          result: {
            ok: true,
            value: {
              available: false,
              controlUnavailable: false,
              startupError: { code: 'INTERNAL_ERROR' },
            },
          },
        },
      })
      await expect(callHttp('settings.get')).resolves.toMatchObject({
        status: 200,
        body: {
          result: {
            ok: true,
            value: {
              startupError: { code: 'INTERNAL_ERROR' },
            },
          },
        },
      })
      const logsRes = await callHttp('settings.logs.get')
      expect(logsRes.body.result).toMatchObject({ ok: true })
      expect(logsRes.body.result.value.entries.some((entry: { line: string }) =>
        entry.line.includes('Remote plugin startup failed'))).toBe(true)
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('mounts late webServer and survives webServer reloads without restarting Host runtime', async () => {
    const { runScenarios } = await import('../../../scripts/test-scenarios.mjs')
    await runScenarios([true, false].map(enabled => ({
      name: enabled ? 'enabled' : 'disabled',
      run: async () => {
        const dshHome = await mkdtemp(join(tmpdir(), `dsh-remote-late-ws-${enabled ? 'on' : 'off'}-`))
        directories.push(dshHome)
        vi.stubEnv('DSH_HOME', dshHome)

        let rpcMounts = 0
        let rpcDisposals = 0
        const ctx = new Context()
        ctx.provide('settings', settings({ enabled, deviceName: 'Late WebServer Host' }))
        ctx.provide('typertGateway', typertGateway())
        ctx.provide('connection', {
          rpc: {
            handle: vi.fn(() => {
              rpcMounts += 1
              return async () => { rpcDisposals += 1 }
            }),
          },
        } as never)

        const fiber = await ctx.plugin(remotePlugin, { ...disabledAgentDomains, enabled })
        try {
          await vi.waitFor(() => {
            expect(rpcMounts).toBe(1)
            if (enabled) expect(ctx.dsHarnessRemote.currentIdentity()).toBeDefined()
          }, LIFECYCLE_WAIT_OPTIONS)
          const initialHost = enabled ? ctx.dsHarnessRemote : undefined
          const initialDeviceId = initialHost?.currentIdentity().deviceId

          const ws1Disposed = vi.fn()
          let ws1Route: { handler(req: unknown, res: unknown): Promise<void> | void } | undefined
          const ws1Fiber = await ctx.plugin({
            name: 'mock-ws-1',
            apply(peerCtx: Context) {
              peerCtx.provide('webServer', {
                register: (route: typeof ws1Route) => {
                  ws1Route = route
                  return async () => { ws1Disposed() }
                },
              } as never)
            },
          })

          await vi.waitFor(() => {
            expect(ws1Route).toBeDefined()
            expect(rpcDisposals).toBe(1)
          }, LIFECYCLE_WAIT_OPTIONS)
          if (enabled) {
            expect(ctx.dsHarnessRemote).toBe(initialHost)
            expect(ctx.dsHarnessRemote.currentIdentity().deviceId).toBe(initialDeviceId)
          }

          await ws1Fiber.dispose()
          await vi.waitFor(() => {
            expect(ws1Disposed).toHaveBeenCalledOnce()
            expect(rpcMounts).toBe(2)
          }, LIFECYCLE_WAIT_OPTIONS)

          const ws2Disposed = vi.fn()
          let ws2RouteRegistered = false
          const ws2Fiber = await ctx.plugin({
            name: 'mock-ws-2',
            apply(peerCtx: Context) {
              peerCtx.provide('webServer', {
                register: () => {
                  ws2RouteRegistered = true
                  return async () => { ws2Disposed() }
                },
              } as never)
            },
          })

          await vi.waitFor(() => {
            expect(ws2RouteRegistered).toBe(true)
            expect(rpcDisposals).toBe(2)
          }, LIFECYCLE_WAIT_OPTIONS)

          await fiber.dispose()
          expect(ws2Disposed).toHaveBeenCalledOnce()
          await ws2Fiber.dispose()
        } finally {
          await ctx.fiber.dispose()
        }
      },
    })))
  }, 15_000)

  it('resolves log profile name from profileContext, baseUrl, and Symbol.for(cordis.root)', async () => {
    const { runScenarios } = await import('../../../scripts/test-scenarios.mjs')
    await runScenarios(['profileContext', 'baseUrl', 'nonProfileCtxBaseUrl', 'symbolRoot', 'throwingSymbolRoot'].map(mode => ({
      name: mode,
      run: async () => {
        const dshHome = await mkdtemp(join(tmpdir(), `dsh-remote-profile-${mode}-`))
        directories.push(dshHome)
        vi.stubEnv('DSH_HOME', dshHome)
        vi.stubEnv('DSH_PROFILE', '')

        let handler!: ControlRouteHandler
        const ctx = new Context()
        ctx.provide('settings', settings({ deviceName: 'Profile Resolve Host' }))
        ctx.provide('typertGateway', typertGateway())
        ctx.provide('connection', {
          rpc: {
            handle: (_ch: string, fn: ControlRouteHandler) => {
              handler = fn
              return async () => undefined
            },
          },
        } as never)

        if (mode === 'profileContext') {
          ctx.provide('profileContext', { name: 'desktop-ctx' } as never)
        } else if (mode === 'baseUrl') {
          (ctx as { baseUrl?: string }).baseUrl = 'file:///tmp/user/.dsh/profiles/desktop-url/'
        } else if (mode === 'nonProfileCtxBaseUrl') {
          const fakeRoot = Object.assign(new Context(), {
            baseUrl: 'file:///C:/Users/Alice%20Smith/.dsh/profiles/root-url/',
          })
          Reflect.set(ctx, Symbol.for('cordis.root'), fakeRoot)
          ;(ctx as { baseUrl?: string }).baseUrl = 'file:///C:/app/plugins/ds-harness-remote/index.js'
        } else if (mode === 'symbolRoot') {
          const fakeRoot = Object.assign(new Context(), {
            baseDir: '/tmp/user/.dsh/profiles/sym-prof',
          })
          Reflect.set(ctx, Symbol.for('cordis.root'), fakeRoot)
          Object.defineProperty(ctx, 'root', {
            configurable: true,
            get() { throw new Error('cannot get property "root" without inject') },
          })
        } else {
          Object.defineProperty(ctx, Symbol.for('cordis.root'), {
            configurable: true,
            get() { throw new Error('throwing cordis.root symbol getter') },
          })
          ;(ctx as { baseUrl?: string }).baseUrl = 'file:///tmp/user/.dsh/profiles/sym-fallback/'
        }

        const expectedFile = mode === 'profileContext'
          ? 'desktop-ctx.log'
          : mode === 'baseUrl'
            ? 'desktop-url.log'
            : mode === 'nonProfileCtxBaseUrl'
              ? 'root-url.log'
              : mode === 'symbolRoot'
                ? 'sym-prof.log'
                : 'sym-fallback.log'

        const fiber = await ctx.plugin(remotePlugin, disabledAgentDomains)
        try {
          await vi.waitFor(() => expect(handler).toBeDefined(), LIFECYCLE_WAIT_OPTIONS)
          const logs = await handler('settings.logs.get', {}, new AbortController().signal) as {
            ok: boolean
            value?: { filePath?: string }
          }
          expect(logs.ok).toBe(true)
          expect(logs.value?.filePath).toBe(join(dshHome, 'logs', 'ds-harness-remote', expectedFile))
        } finally {
          await fiber.dispose()
          await ctx.fiber.dispose()
        }
      },
    })))
  }, 15_000)

  it('recovers RPC fallback route when webServer disappears pre-reload or its disposer throws', async () => {
    const { runScenarios } = await import('../../../scripts/test-scenarios.mjs')
    await runScenarios(['vanishingWebServer', 'throwingDisposer'].map(mode => ({
      name: mode,
      run: async () => {
        const dshHome = await mkdtemp(join(tmpdir(), `dsh-remote-ws-edge-${mode}-`))
        directories.push(dshHome)
        vi.stubEnv('DSH_HOME', dshHome)

        let rpcMounts = 0
        const ctx = new Context()
        ctx.provide('settings', settings({ enabled: false }))
        ctx.provide('typertGateway', typertGateway())
        ctx.provide('connection', {
          rpc: {
            handle: vi.fn(() => {
              rpcMounts += 1
              return async () => undefined
            }),
          },
        } as never)

        let webServerRegistered = false
        const wsFiber = await ctx.plugin({
          name: 'mock-ws-edge',
          apply(peerCtx: Context) {
            peerCtx.provide('webServer', {
              register: () => {
                webServerRegistered = true
                return async () => {
                  if (mode === 'throwingDisposer') throw new Error('ws dispose boom')
                }
              },
            } as never)
          },
        })

        const fiber = await ctx.plugin(remotePlugin, { ...disabledAgentDomains, enabled: false })
        try {
          if (mode === 'vanishingWebServer') {
            await wsFiber.dispose()
            await vi.waitFor(() => expect(rpcMounts).toBe(1), LIFECYCLE_WAIT_OPTIONS)
          } else {
            await vi.waitFor(() => expect(webServerRegistered).toBe(true), LIFECYCLE_WAIT_OPTIONS)
            expect(rpcMounts).toBe(0)
            await wsFiber.dispose()
            await vi.waitFor(() => expect(rpcMounts).toBe(1), LIFECYCLE_WAIT_OPTIONS)
          }
        } finally {
          await fiber.dispose()
          await ctx.fiber.dispose()
        }
      },
    })))
  }, 15_000)

  it('watches model-share.json in applyTuiHost and revokes active streams on live volatile hostControl disable', async () => {
    const dshHome = await mkdtemp(join(tmpdir(), 'dsh-remote-tui-revoke-'))
    directories.push(dshHome)
    vi.stubEnv('DSH_HOME', dshHome)
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline fixture') }))

    const storePath = join(dshHome, 'ds-harness-remote', 'model-share.json')
    let releaseTuiStream!: () => void
    const tuiStreamGate = new Promise<void>(resolve => { releaseTuiStream = resolve })
    const ctxTui = new Context()
    ctxTui.provide('settings', settings({ hostControl: { enabled: true }, modelShare: { enabled: true } }))
    ctxTui.provide('typertGateway', {
      invoke: vi.fn(async () => undefined),
      dispatchRpc: vi.fn(async () => ({ ok: true })),
      openWireStream: vi.fn(async (endpoint: string) => (async function* () {
        if (endpoint === '$events') yield { type: 'ready', clientId: 'probe', host: { home: dshHome } }
      })()),
    } as never)
    ctxTui.provide('connection', connection())
    ctxTui.provide('llm', {
      listProviders: () => [{ id: 'provider-a', name: 'Provider A' }],
      listModels: async () => [{ id: 'model-1', name: 'M1', vision: false }],
      resolveModelInfo: async () => ({ id: 'model-1', name: 'M1', vision: false }),
      stream: vi.fn(async function* () {
        yield { type: 'text', delta: 'tui-hello' }
        await tuiStreamGate
      }),
    } as never)
    const tuiFiber = await ctxTui.plugin({
      name: 'test-tui-host',
      apply: remotePlugin.applyTuiHost,
    }, { ...disabledAgentDomains, hostControl: { enabled: true }, modelShare: { enabled: true } } as never)
    try {
      await vi.waitFor(() => expect(ctxTui.get('dsHarnessRemote')).toBeDefined(), LIFECYCLE_WAIT_OPTIONS)
      const runtime = ctxTui.get('dsHarnessRemote') as unknown as {
        modelShareFactory?: (deviceId: string) => {
          listShared: (deviceId: string) => Promise<{ models: Array<{ id: string }> }>
          open: (deviceId: string, req: unknown) => Promise<unknown>
          drain: (deviceId: string, req: unknown) => Promise<{ done: boolean }>
        } | undefined
      }
      await writeFile(storePath, JSON.stringify({
        version: 1,
        host: { models: ['provider-a::model-1'], maxConcurrent: 2 },
        borrower: { sources: {} },
      }), 'utf8')
      const host = runtime.modelShareFactory?.('peer-tui')
      expect(host).toBeDefined()
      await vi.waitFor(async () => {
        await expect(host!.listShared('peer-tui')).resolves.toMatchObject({ models: [{ id: 'provider-a::model-1' }] })
      }, LIFECYCLE_WAIT_OPTIONS)
      await host!.open('peer-tui', {
        streamId: 'tui-stream',
        modelId: 'provider-a::model-1',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })
      const firstTui = await host!.drain('peer-tui', { streamId: 'tui-stream', waitMs: 5_000 })
      expect(firstTui.done).toBe(false)
      const parkedTui = host!.drain('peer-tui', { streamId: 'tui-stream', waitMs: 5_000 })
      await writeFile(storePath, JSON.stringify({
        version: 1,
        host: { models: [], maxConcurrent: 2 },
        borrower: { sources: {} },
      }), 'utf8')
      const drainedTui = await Promise.race([
        parkedTui,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('applyTuiHost store watch did not revoke stream')), 2_500)),
      ])
      expect(drainedTui.done).toBe(true)
    } finally {
      releaseTuiStream?.()
      await tuiFiber.dispose()
      await ctxTui.fiber.dispose()
    }

    const dshHome2 = await mkdtemp(join(tmpdir(), 'dsh-remote-volatile-revoke-'))
    directories.push(dshHome2)
    vi.stubEnv('DSH_HOME', dshHome2)
    const volatileStorePath = join(dshHome2, 'ds-harness-remote', 'model-share.json')
    let volatileHostControl = true
    let volatileAllowlist: string[] = ['dynamicCordisRunner/getClientCode']
    const llmChunk = { type: 'text', delta: 'hello' }
    let releaseStream!: () => void
    const streamGate = new Promise<void>(resolve => { releaseStream = resolve })
    const entryRef = {
      get: () => ({
        ...disabledAgentDomains,
        hostControl: { enabled: volatileHostControl },
        modelShare: { enabled: true },
        remoteRpcAllowlist: volatileAllowlist,
      }),
    }
    const ctx = new Context()
    ctx.provide('settings', settings({ hostControl: { enabled: true }, modelShare: { enabled: true } }))
    ctx.provide('typertGateway', typertGateway())
    ctx.provide('connection', connection())
    ctx.provide('llm', {
      listProviders: () => [{ id: 'p', name: 'Provider P' }],
      listModels: async () => [{ id: 'm1', name: 'M1', vision: false }],
      resolveModelInfo: async () => ({ id: 'm1', name: 'M1', vision: false }),
      stream: vi.fn(async function* () {
        yield llmChunk
        await streamGate
      }),
    } as never)
    const fiber = await ctx.plugin({
      name: 'test-volatile-host',
      apply: (pluginContext: Context) => remotePlugin.apply(pluginContext, entryRef as never),
    })
    try {
      await vi.waitFor(() => expect(ctx.get('dsHarnessRemote')).toBeDefined(), LIFECYCLE_WAIT_OPTIONS)
      await writeFile(volatileStorePath, JSON.stringify({
        version: 1,
        host: { models: ['p::m1'], maxConcurrent: 2 },
        borrower: { sources: {} },
      }), 'utf8')
      const hostRuntime = ctx.get('dsHarnessRemote') as unknown as {
        remoteRpcAllowlist?: ReadonlySet<string>
        modelShareFactory?: (deviceId: string) => {
          listShared: (deviceId: string) => Promise<{ models: Array<{ id: string }> }>
          open: (deviceId: string, req: unknown) => Promise<unknown>
          drain: (deviceId: string, req: unknown) => Promise<{ done: boolean; finished?: { reason: string } }>
        } | undefined
      }
      expect(hostRuntime.remoteRpcAllowlist?.size).toBe(0)
      const host = hostRuntime.modelShareFactory?.('peer-volatile')
      expect(host).toBeDefined()
      await vi.waitFor(async () => {
        await expect(host!.listShared('peer-volatile')).resolves.toMatchObject({ models: [{ id: 'p::m1' }] })
      }, LIFECYCLE_WAIT_OPTIONS)
      await host!.open('peer-volatile', {
        streamId: 'vol-stream',
        modelId: 'p::m1',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })
      const firstVol = await host!.drain('peer-volatile', { streamId: 'vol-stream', waitMs: 5_000 })
      expect(firstVol.done).toBe(false)
      const parked = host!.drain('peer-volatile', { streamId: 'vol-stream', waitMs: 5_000 })
      volatileHostControl = false
      volatileAllowlist = ['usageMonitor/getSettings']
      const selfFilter = Object.create(fiber.ctx) as Record<symbol, unknown>
      selfFilter[Context.filter] = (owner: { fiber: unknown }) => owner.fiber === fiber
      ;(fiber.ctx as unknown as { emit: (thisArg: unknown, event: string, paths: unknown) => void })
        .emit(selfFilter, 'loader/volatile-update', [['hostControl', 'enabled'], ['remoteRpcAllowlist']])
      const drained = await Promise.race([
        parked,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('parked drain did not wake on volatile hostControl disable')), 1_500)),
      ])
      expect(drained.done).toBe(true)
      expect(hostRuntime.remoteRpcAllowlist?.has('usageMonitor/getSettings')).toBe(true)
      volatileAllowlist = ['usageMonitor/getSettings', 'account/logout']
      ;(fiber.ctx as unknown as { emit: (thisArg: unknown, event: string, paths: unknown) => void })
        .emit(selfFilter, 'loader/volatile-update', [['remoteRpcAllowlist']])
      expect(hostRuntime.remoteRpcAllowlist?.size).toBe(0)
    } finally {
      releaseStream?.()
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  }, 15_000)

  it('starts the borrow coordinator on first boot so a configured source is synced', async () => {
    // The Client runtime created during startup holds the only path to the
    // lending Host. If nothing starts the borrow coordinator there, the source
    // never syncs and the settings page shows an empty catalog while the
    // lending side looks healthy — the failure mode this test pins down.
    const dshHome = await mkdtemp(join(tmpdir(), 'dsh-remote-borrow-boot-'))
    directories.push(dshHome)
    vi.stubEnv('DSH_HOME', dshHome)
    vi.stubEnv('DSH_PROFILE', '')
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline fixture') }))

    // The source points at an unreachable Host, so the first sync fails. What
    // matters is that a sync ran at all: `describeBorrower()` only lists a host
    // once the coordinator has observed it. Without the coordinator those maps
    // stay empty and `sources` is [], which is exactly the reported symptom.
    await mkdir(join(dshHome, 'ds-harness-remote'), { recursive: true })
    await writeFile(join(dshHome, 'ds-harness-remote', 'model-share.json'), JSON.stringify({
      version: 1,
      host: { models: [], maxConcurrent: 2 },
      borrower: { sources: { 'boot-host': { enabled: true, hostName: 'Boot Host' } } },
    }), 'utf8')

    let handler!: ControlRouteHandler
    const ctx = new Context()
    ctx.provide('settings', settings({
      serverUrl: 'https://boot.example.com',
      deviceName: 'Borrow Boot',
      modelShare: { enabled: true },
    }))
    ctx.provide('typertGateway', typertGateway())
    ctx.provide('connection', { rpc: { handle: (_channel: string, value: ControlRouteHandler) => {
      handler = value
      return async () => undefined
    } } } as never)
    const ctxLlm = {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async (_provider: string, id: string) => ({ id }),
      registerAdapter: () => ({ dispose: () => undefined }),
      stream: vi.fn(async function* () { yield { type: 'finish', reason: { kind: 'stop' } } }),
    }
    ctx.provide('llm', ctxLlm as never)

    const fiber = await ctx.plugin(remotePlugin, {
      ...disabledAgentDomains,
      serverUrl: 'https://boot.example.com',
      deviceName: 'Borrow Boot',
      modelShare: { enabled: true },
    } as never)
    try {
      await vi.waitFor(() => {
        expect(handler).toBeDefined()
        expect(ctx.get('dsHarnessRemoteClient')).toBeDefined()
      }, LIFECYCLE_WAIT_OPTIONS)
      const call = (endpoint: string, payload: unknown = {}) => handler(endpoint, payload, new AbortController().signal)
      // The configured source has to appear in the borrower diagnostics: the
      // coordinator records a host as soon as it attempts a sync, whether or
      // not that sync succeeded.
      await vi.waitFor(async () => {
        const result = await call('modelshare.get') as { ok: boolean; value?: { borrowerDiagnostics?: { sources?: Array<{ hostId: string }> } } }
        expect(result.value?.borrowerDiagnostics?.sources?.map(source => source.hostId)).toEqual(['boot-host'])
      }, LIFECYCLE_WAIT_OPTIONS)
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  }, 15_000)

})

function settings(value: Record<string, unknown>) {
  return {
    configure: () => () => undefined,
    // These tests exercise Harness registration/disposal, not installed Agent
    // CLIs. Keep optional processes out of the fixture (including the bundled
    // CodeX fallback, which is discoverable even with an isolated PATH).
    describe: () => [{ ns: 'ds-harness-remote', value: {
      ...disabledAgentDomains,
      ...value,
    } }],
    replace: vi.fn(async () => undefined),
  } as never
}

type ControlHandler = (endpoint: string, payload: unknown, signal: AbortSignal) => Promise<unknown>

function connection(onHandle?: () => void) {
  return {
    rpc: {
      handle: vi.fn(() => {
        onHandle?.()
        return async () => undefined
      }),
    },
  } as never
}

function typertGateway() {
  return { invoke: vi.fn(async () => undefined), dispatchRpc: vi.fn(async () => ({ ok: true })), openWireStream: vi.fn(async () => (async function* () {})()) } as never
}
