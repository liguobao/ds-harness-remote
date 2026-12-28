import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeyPair } from '@ds-harness-remote/crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IdentityStore, type HostIdentity } from '../src/identity-store.js'
import { ClientServerApi, HostServerApi } from '../src/server-api.js'
import { ServerCredentialStore } from '../src/server-credentials.js'

const directories: string[] = []

const cleanupApiDirectories = async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
}
afterEach(cleanupApiDirectories)

function apiCases<T extends string>(rows: readonly T[], check: (row: T) => Promise<void>) {
  return () => runScenarios(rows.map(row => ({
    name: row || 'production gateway',
    run: () => check(row),
  })), cleanupApiDirectories)
}

describe('HostServerApi', () => {
  it('bypasses an undeletable gateway across failed discovery and failed writes until a new route is saved', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-host-bypass-'))
    directories.push(directory)
    const store = new ServerCredentialStore(directory)
    const identity = hostIdentity()
    const primary = 'https://account.example'
    const origin = 'https://replacement.example'
    await store.save({ serverUrl: primary, deviceId: identity.deviceId, authorizationMethod: 'account', ...tokens() })
    await store.saveGateway(primary, identity.deviceId, 'standard', 'https://old.example')
    const route = { lane: 'standard', apiBaseUrl: origin, deviceWsUrl: 'wss://replacement.example/ws/v1/connect' }
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(errorJson('CONNECTION_FAILED', 'unavailable', 503))
      .mockResolvedValueOnce(json(route)).mockResolvedValueOnce(json(route))
    const api = new HostServerApi(primary, store, fetcher)
    vi.spyOn(store, 'forgetGateway').mockRejectedValueOnce(new Error('unlink failed'))
    vi.spyOn(store, 'saveGateway').mockRejectedValueOnce(new Error('write failed'))
    try {
      await expect(api.forgetHostGateway()).rejects.toThrow('unlink failed')
      await expect(api.discoverHostGateway(identity)).rejects.toMatchObject({ status: 503 })
      expect(await api.discoverHostGateway(identity)).toEqual({ origin, source: 'discovery' })
      expect(await api.discoverHostGateway(identity)).toEqual({ origin, source: 'discovery' })
      expect(await api.discoverHostGateway(identity)).toEqual({ origin, source: 'cache' })
      expect(fetcher).toHaveBeenCalledTimes(3)
    } finally { api.close() }
  })

  it('discovers on the issuing server, scopes TURN to Pro and falls back only for a missing route', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-host-discovery-'))
    directories.push(directory)
    const identity = hostIdentity()
    const store = new ServerCredentialStore(directory)
    const primary = 'https://account.example:8443'
    const pro = 'https://dedicated.example.net:9443'
    const moved = 'https://replacement.example.net'
    await store.save({ serverUrl: primary, deviceId: identity.deviceId, authorizationMethod: 'account', ...tokens() })
    const route = (base: string) => ({ lane: 'pro', apiBaseUrl: base, deviceWsUrl: base.replace('https:', 'wss:') + '/ws/v1/connect' })
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json(route(pro)))
      .mockResolvedValueOnce(json({ iceServers: [] }))
      .mockResolvedValueOnce(json(route(moved)))
      .mockResolvedValueOnce(errorJson('METHOD_NOT_FOUND', 'old server', 404))
      .mockResolvedValueOnce(errorJson('DEVICE_NOT_FOUND', 'device missing', 404))
      .mockResolvedValueOnce(errorJson('CONNECTION_FAILED', 'temporarily unavailable', 503))
      .mockResolvedValueOnce(json({ ...route('https://other.example'), deviceWsUrl: 'wss://other.example:9443/ws/v1/connect' }))
    await store.saveGateway(primary, identity.deviceId, 'pro') // Legacy lane-only cache must be rediscovered.
    const api = new HostServerApi(primary, store, fetcher)
    expect(await api.discoverHostGateway(identity)).toEqual({ origin: pro, source: 'discovery' })
    const restarted = new HostServerApi(primary, new ServerCredentialStore(directory), fetcher)
    expect(await restarted.discoverHostGateway(identity)).toEqual({ origin: pro, source: 'cache' })
    await api.turnCredentials('connection', pro)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 301_000)
    try { expect(await restarted.discoverHostGateway(identity)).toEqual({ origin: moved, source: 'discovery' }) }
    finally { clock.mockRestore() }
    await api.forgetHostGateway()
    expect(await api.discoverHostGateway(identity)).toBeUndefined()
    await api.forgetHostGateway()
    await expect(api.discoverHostGateway(identity)).rejects.toMatchObject({ status: 404, code: 'DEVICE_NOT_FOUND', phase: 'gateway_discovery' })
    await expect(api.discoverHostGateway(identity)).rejects.toMatchObject({ status: 503, phase: 'gateway_discovery' })
    await expect(api.discoverHostGateway(identity)).rejects.toMatchObject({ code: 'INVALID_MESSAGE', phase: 'gateway_discovery' })
    for (const [url, init] of fetcher.mock.calls) {
      expect(new Headers(init?.headers).get('X-DSH-Shared-Gateway')).toBe(String(url).endsWith('/routing/host') ? '1' : null)
    }
    const requests = fetcher.mock.calls.map(([url]) => String(url))
    expect(requests[1]).toBe(pro + '/api/v1/turn/credentials?connection_id=connection')
    expect(requests.filter((_, i) => i !== 1)).toEqual(Array(6).fill(primary + '/api/v1/routing/host'))
    expect(fetcher.mock.calls.every(([, init]) => init?.redirect === 'error')).toBe(true)
  })

  it('tags gateway discovery transport failures with phase gateway_discovery while preserving credential_refresh phase', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-gateway-phase-'))
    directories.push(directory)
    const primary = 'https://test-dsh.r2049.cn'
    const identity = hostIdentity()
    const store = new ServerCredentialStore(directory)
    await store.save({ serverUrl: primary, deviceId: identity.deviceId, authorizationMethod: 'account', ...tokens() })

    await runScenarios([
      {
        name: 'timeout during /api/v1/routing/host sets phase gateway_discovery and reason timeout',
        run: async () => {
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
          try {
            let resolveStarted!: () => void
            const started = new Promise<void>(resolve => { resolveStarted = resolve })
            const fetcher = vi.fn<typeof fetch>((_url, init) => {
              resolveStarted()
              return new Promise((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
              })
            })
            const api = new HostServerApi(primary, store, fetcher)
            const pending = api.discoverHostGateway(identity).catch((error: unknown) => error)
            await started
            await vi.advanceTimersByTimeAsync(10_000)
            await expect(pending).resolves.toMatchObject({
              code: 'CONNECTION_FAILED',
              retryable: true,
              phase: 'gateway_discovery',
              reason: 'timeout',
            })
          } finally {
            vi.useRealTimers()
          }
        },
      },
      {
        name: 'network error during /api/v1/routing/host sets phase gateway_discovery and reason network_error',
        run: async () => {
          const fetcher = vi.fn<typeof fetch>(async () => { throw new TypeError('fetch failed') })
          const api = new HostServerApi(primary, store, fetcher)
          await expect(api.discoverHostGateway(identity)).rejects.toMatchObject({
            code: 'CONNECTION_FAILED',
            retryable: true,
            phase: 'gateway_discovery',
            reason: 'network_error',
          })
        },
      },
      {
        name: 'expired access token refresh failure inside discoverHostGateway keeps phase credential_refresh',
        run: async () => {
          const expiredDir = await mkdtemp(join(tmpdir(), 'dsh-gateway-refresh-phase-'))
          directories.push(expiredDir)
          const expiredStore = new ServerCredentialStore(expiredDir)
          await expiredStore.save({
            serverUrl: primary,
            deviceId: identity.deviceId,
            authorizationMethod: 'account',
            ...tokens(),
            accessTokenExpiresAt: Date.now() - 1_000,
          })
          const fetcher = vi.fn<typeof fetch>(async () => { throw new TypeError('refresh network down') })
          const api = new HostServerApi(primary, expiredStore, fetcher)
          await expect(api.discoverHostGateway(identity)).rejects.toMatchObject({
            code: 'CONNECTION_FAILED',
            retryable: true,
            phase: 'credential_refresh',
            reason: 'network_error',
          })
        },
      },
    ])
  })

  const issuers = ['https://test-dsh.r2049.cn', 'https://test-pro.r2049.cn', 'https://issuer.example:7443']
  it('caches each Host on the issuing server and rediscovers after invalidation', apiCases(issuers, async issuer => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-client-discovery-'))
    directories.push(directory)
    const primary = 'https://entry.example:7443'
    const pro = 'https://premium.example.org:8443'
    const route = (lane: 'standard' | 'pro', base: string) => ({ lane, apiBaseUrl: base,
      deviceWsUrl: base.replace('https:', 'wss:') + '/ws/v1/connect' })
    const identity = hostIdentity()
    const store = new ServerCredentialStore(directory)
    await store.save({ serverUrl: issuer, deviceId: identity.deviceId, authorizationMethod: 'account', ...tokens() })
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json(route('pro', pro)))
      .mockResolvedValueOnce(json(route('standard', primary)))
      .mockResolvedValueOnce(errorJson('METHOD_NOT_FOUND', 'old server', 404))
      .mockResolvedValueOnce(errorJson('HOST_OFFLINE', 'offline', 409))
      .mockResolvedValueOnce(errorJson('MEMBERSHIP_REQUIRED', 'no access', 403))
      .mockResolvedValueOnce(json({ ...route('pro', 'https://untrusted.example'), deviceWsUrl: 'ws://untrusted.example/ws/v1/connect' }))
      .mockResolvedValueOnce(json({ ...route('pro', pro), deviceWsUrl: 'wss://untrusted.example/ws/v1/connect' }))
    const api = new ClientServerApi(issuer, store, fetcher)
    api.bindIdentity(identity)
    try {
      const discover = () => api.discoverPeerGateway('target/host')
      await expect(discover()).resolves.toBe(pro)
      await expect(discover()).resolves.toBe(pro)
      expect(fetcher).toHaveBeenCalledTimes(1)
      api.forgetPeerGateway('target/host', pro)
      await expect(discover()).resolves.toBe(primary)
      api.forgetPeerGateway('target/host', pro)
      await expect(discover()).resolves.toBe(primary)
      api.forgetPeerGateway('target/host', primary)
      await expect(discover()).resolves.toBe(issuer)
      await expect(discover()).rejects.toMatchObject({ code: 'HOST_OFFLINE' })
      await expect(discover()).rejects.toMatchObject({ code: 'MEMBERSHIP_REQUIRED' })
      await expect(discover()).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
      await expect(discover()).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
      expect(fetcher.mock.calls).toHaveLength(7)
      for (const [url, init] of fetcher.mock.calls) {
        expect(String(url)).toBe(issuer + '/api/v1/routing/hosts/target%2Fhost')
        expect(init).toMatchObject({ redirect: 'error', cache: 'no-store' })
        expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer access-token-value')
      }
    } finally { api.close() }
  }))

  it('rediscovers a self-hosted standard assignment and uses its own gateway origin for Host, Client and TURN', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-host-gateway-cache-'))
    directories.push(directory)
    const primary = 'https://self.example'
    const identity = hostIdentity()
    const store = new ServerCredentialStore(directory)
    await store.save({ serverUrl: primary, deviceId: identity.deviceId, authorizationMethod: 'account', ...tokens() })
    await store.saveGateway(primary, identity.deviceId, 'standard')
    const gateway = 'https://west.example.net:9443'
    const route = { lane: 'standard', gatewayId: 'node-29', apiBaseUrl: gateway, deviceWsUrl: 'wss://west.example.net:9443/ws/v1/connect' }
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ lane: 'standard' }))
      .mockResolvedValueOnce(json(route))
      .mockResolvedValueOnce(json(route))
      .mockResolvedValueOnce(json({ iceServers: [] }))
      .mockResolvedValueOnce(json({ lane: 'standard' }))
    const host = new HostServerApi(primary, store, fetcher)
    const client = new ClientServerApi(primary, store, fetcher)
    client.bindIdentity(identity)
    try {
      expect(await host.discoverHostGateway(identity)).toEqual({ origin: primary, source: 'discovery' })
      expect(await host.discoverHostGateway(identity)).toEqual({ origin: primary, source: 'cache' })
      expect(fetcher).toHaveBeenCalledTimes(1)
      await host.forgetHostGateway()
      expect(await host.discoverHostGateway(identity)).toEqual({ origin: gateway, source: 'discovery' })
      const restarted = new HostServerApi(primary, new ServerCredentialStore(directory), fetcher)
      try { expect(await restarted.discoverHostGateway(identity)).toEqual({ origin: gateway, source: 'cache' }) } finally { restarted.close() }
      const origin = await client.discoverPeerGateway('target')
      expect(origin).toBe(gateway)
      await client.turnCredentials('conn', origin)
      expect(fetcher.mock.calls[3]?.[0]).toBe(gateway + '/api/v1/turn/credentials?connection_id=conn')
      expect(await client.discoverPeerGateway('target')).toBe(gateway)
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 301_000)
      try {
        expect(await host.discoverHostGateway(identity)).toEqual({ origin: primary, source: 'discovery' })
        fetcher.mockResolvedValueOnce(json({ lane: 'standard' }))
        expect(await client.discoverPeerGateway('target')).toBe(primary)
      } finally { clock.mockRestore() }
      expect(fetcher).toHaveBeenCalledTimes(6)
      expect(await store.cachedGateway(primary, 'another-host')).toBeUndefined()
    } finally { host.close(); client.close() }
  })

  it('routes Host, Client and TURN to a validated shared gateway and rediscovers on reconnect', apiCases(['', 'test-'], async prefix => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-shared-discovery-'))
    directories.push(directory)
    const primary = `https://${prefix}dsh.r2049.cn`
    const identity = hostIdentity()
    const store = new ServerCredentialStore(directory)
    await store.save({ serverUrl: primary, deviceId: identity.deviceId, authorizationMethod: 'account', ...tokens() })
    await store.saveGateway(primary, identity.deviceId, 'standard')
    const shared = (id: string) => ({ lane: 'standard', gatewayId: id, apiBaseUrl: `https://${prefix}${id}.r2049.cn`,
      deviceWsUrl: `wss://${prefix}${id}.r2049.cn/ws/v1/connect` })
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json(shared('gw03')))
      .mockResolvedValueOnce(json(shared('gw03')))
      .mockResolvedValueOnce(json({ iceServers: [] }))
      .mockResolvedValueOnce(json(shared('gw06')))
      .mockResolvedValueOnce(json({ lane: 'standard', apiBaseUrl: primary }))
    const host = new HostServerApi(primary, store, fetcher)
    const client = new ClientServerApi(primary, store, fetcher)
    client.bindIdentity(identity)
    try {
      expect(await host.discoverHostGateway(identity)).toEqual({ origin: shared('gw03').apiBaseUrl, source: 'discovery' })
      const origin = await client.discoverPeerGateway('target')
      expect(origin).toBe(shared('gw03').apiBaseUrl)
      await client.turnCredentials('connection', origin)
      expect(fetcher.mock.calls[2]?.[0]).toBe(origin + '/api/v1/turn/credentials?connection_id=connection')
      expect(await host.discoverHostGateway(identity)).toEqual({ origin, source: 'cache' })
      await host.forgetHostGateway()
      expect(await host.discoverHostGateway(identity)).toEqual({ origin: shared('gw06').apiBaseUrl, source: 'discovery' })
      await host.forgetHostGateway()
      expect(await host.discoverHostGateway(identity)).toEqual({ origin: primary, source: 'discovery' })
      client.forgetPeerGateway('target', origin)
      for (const invalid of [
        { ...shared('gw01'), gatewayId: '' }, { ...shared('gw01'), lane: 'pro' },
        { ...shared('gw01'), apiBaseUrl: 'https://evil.example' },
        { ...shared('gw01'), deviceWsUrl: shared('gw02').deviceWsUrl },
        { ...shared('gw01'), deviceWsUrl: shared('gw01').deviceWsUrl + '?other' },
        { ...shared('gw01'), apiBaseUrl: shared('gw01').apiBaseUrl + ':8443' },
        { ...shared('gw01'), apiBaseUrl: 'http://other.example', deviceWsUrl: 'ws://other.example/ws/v1/connect' },
        { ...shared('gw01'), apiBaseUrl: 'https://a@b.example', deviceWsUrl: 'wss://a@b.example/ws/v1/connect' },
      ]) {
        fetcher.mockResolvedValueOnce(json(invalid))
        await expect(client.discoverPeerGateway('target')).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
      }
    } finally { host.close(); client.close() }
  }))

  it('waits to register until account verification succeeds on the issuing Server', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-server-2fa-'))
    directories.push(directory)
    const identity = hostIdentity()
    const serverUrl = 'https://dsh.r2049.cn'
    const challenge = 'A'.repeat(43)
    const verification = { challenge, serverUrl, code: 'recovery-code' }
    const account = 'host@example.com'
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ twoFactorRequired: true, challenge }))
      .mockResolvedValueOnce(errorJson('TWO_FACTOR_INVALID', 'Invalid code', 400))
      .mockResolvedValueOnce(json({ token: 'web-account-token-value', expiresAt: 123456, account, isAdmin: false }))
      .mockResolvedValueOnce(json(tokens()))
    const api = new HostServerApi(serverUrl, new ServerCredentialStore(directory), fetchMock)

    await expect(api.authorizeWithAccount(identity, account, 'password')).rejects.toMatchObject({
      code: 'TWO_FACTOR_REQUIRED', challenge, serverUrl,
    })
    await expect(api.authorizeWithAccount(identity, '', '', undefined, { ...verification, serverUrl: 'https://other.example' }))
      .rejects.toMatchObject({ code: 'TWO_FACTOR_EXPIRED' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await expect(api.authorizeWithAccount(identity, '', '', undefined, verification))
      .rejects.toMatchObject({ code: 'TWO_FACTOR_INVALID' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await expect(api.authorizeWithAccount(identity, '', '', undefined, verification))
      .resolves.toMatchObject({ method: 'account', account })
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      serverUrl + '/api/v1/auth/login',
      serverUrl + '/api/v1/auth/2fa/verify',
      serverUrl + '/api/v1/auth/2fa/verify',
      serverUrl + '/api/v1/devices/register',
    ])
    expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body))).toEqual({ challenge, code: 'recovery-code' })
  })

  it('reauthorizes an existing Host identity without falling back to registration or rotating keys', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-server-reauthorize-'))
    directories.push(directory)
    const identity = hostIdentity()
    const serverUrl = 'https://dsh.r2049.cn'
    const account = 'host@example.com'
    const fresh = tokens({ accessToken: 'renewed-access-token', refreshToken: 'renewed-refresh-token' })
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ token: 'web-account-token-value', expiresAt: 123456, account, isAdmin: false }))
      .mockResolvedValueOnce(json(fresh))
    const store = new ServerCredentialStore(directory)
    const api = new HostServerApi(serverUrl, store, fetchMock)
    await expect(api.reauthorizeWithAccount(identity, account, 'password')).resolves.toMatchObject({
      method: 'account', account,
    })
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      serverUrl + '/api/v1/auth/login',
      serverUrl + '/api/v1/devices/reauthorize',
    ])
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toMatchObject({
      v: 1,
      device: { deviceId: identity.deviceId, role: 'host', identityKey: identity.publicKey },
    })
    expect(new Headers(fetchMock.mock.calls[1]?.[1]?.headers).get('Authorization')).toBe('Bearer web-account-token-value')
    await expect(store.load(serverUrl, identity.deviceId)).resolves.toMatchObject({
      accessToken: fresh.accessToken,
      refreshToken: fresh.refreshToken,
      authorizationMethod: 'account',
      account,
    })
  })

  it('does not upgrade a pairing-only Host to an account device through reauthorization', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-server-reauthorize-restricted-'))
    directories.push(directory)
    const identity = hostIdentity()
    const serverUrl = 'https://dsh.r2049.cn'
    const store = new ServerCredentialStore(directory)
    await store.restrictPairingHostOnly()
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ token: 'web-account-token-value', expiresAt: 123456, account: 'host@example.com', isAdmin: false }))
    const api = new HostServerApi(serverUrl, store, fetchMock)
    await expect(api.reauthorizeWithAccount(identity, 'host@example.com', 'password'))
      .rejects.toMatchObject({ code: 'DEVICE_SCOPE_REQUIRED' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(await store.pairingHostOnly()).toBe(true)
    expect(await store.load(serverUrl, identity.deviceId)).toBeUndefined()
  })

  it('fails before submitting reauthorization when credentials change during account login', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-server-reauthorize-race-'))
    directories.push(directory)
    const identity = hostIdentity()
    const serverUrl = 'https://dsh.r2049.cn'
    const store = new ServerCredentialStore(directory)
    await store.save({
      serverUrl,
      deviceId: identity.deviceId,
      authorizationMethod: 'account',
      ...tokens({ accessToken: 'old-access-token-value', refreshToken: 'old-refresh-token-value' }),
    })
    const refreshed = {
      serverUrl,
      deviceId: identity.deviceId,
      authorizationMethod: 'account' as const,
      ...tokens({ accessToken: 'host-refreshed-access', refreshToken: 'host-refreshed-refresh' }),
    }
    const fetchMock = vi.fn<typeof fetch>(async input => {
      const url = String(input)
      if (url.endsWith('/auth/login')) {
        await store.save(refreshed)
        return json({ token: 'web-account-token-value', expiresAt: 123456, account: 'host@example.com', isAdmin: false })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    const api = new HostServerApi(serverUrl, store, fetchMock)
    await expect(api.reauthorizeWithAccount(identity, 'host@example.com', 'password'))
      .rejects.toMatchObject({ code: 'CONNECTION_CLOSED' })
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      serverUrl + '/api/v1/auth/login',
    ])
    await expect(store.load(serverUrl, identity.deviceId)).resolves.toMatchObject({
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken,
    })
  })

  it('supports two-factor verification during reauthorization', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-server-reauthorize-2fa-'))
    directories.push(directory)
    const identity = hostIdentity()
    const serverUrl = 'https://dsh.r2049.cn'
    const challenge = 'A'.repeat(43)
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ twoFactorRequired: true, challenge }))
      .mockResolvedValueOnce(json({ token: 'web-account-token-value', expiresAt: 123456, account: 'host@example.com', isAdmin: false }))
      .mockResolvedValueOnce(json(tokens()))
    const api = new HostServerApi(serverUrl, new ServerCredentialStore(directory), fetchMock)
    await expect(api.reauthorizeWithAccount(identity, 'host@example.com', 'password')).rejects.toMatchObject({
      code: 'TWO_FACTOR_REQUIRED', challenge, serverUrl,
    })
    await expect(api.reauthorizeWithAccount(identity, '', '', { challenge, code: '123456', serverUrl })).resolves.toMatchObject({
      method: 'account', account: 'host@example.com',
    })
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      serverUrl + '/api/v1/auth/login',
      serverUrl + '/api/v1/auth/2fa/verify',
      serverUrl + '/api/v1/devices/reauthorize',
    ])
  })

  it('maps older Server 404 responses to REAUTHORIZE_UNSUPPORTED without registering or saving credentials', async () => {
    await runScenarios([
      { name: 'JSON METHOD_NOT_FOUND', response: () => errorJson('METHOD_NOT_FOUND', 'missing route', 404) },
      { name: 'empty 404', response: () => new Response(null, { status: 404 }) },
      { name: 'HTML 404', response: () => new Response('<html>not found</html>', { status: 404 }) },
    ].map(({ name, response }) => ({ name, run: async () => {
      const directory = await mkdtemp(join(tmpdir(), 'dsh-server-reauthorize-unsupported-'))
      directories.push(directory)
      const identity = hostIdentity()
      const serverUrl = 'https://dsh.r2049.cn'
      const fetchMock = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(json({ token: 'web-account-token-value', expiresAt: 123456, account: 'host@example.com', isAdmin: false }))
        .mockResolvedValueOnce(response())
      const store = new ServerCredentialStore(directory)
      const api = new HostServerApi(serverUrl, store, fetchMock)
      await expect(api.reauthorizeWithAccount(identity, 'host@example.com', 'password'))
        .rejects.toMatchObject({ code: 'REAUTHORIZE_UNSUPPORTED', status: 404 })
      expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
        serverUrl + '/api/v1/auth/login',
        serverUrl + '/api/v1/devices/reauthorize',
      ])
      await expect(store.load(serverUrl, identity.deviceId)).resolves.toBeUndefined()
    } })))
  })

  it('keeps DEVICE_NOT_FOUND, DEVICE_REVOKED and identity mismatches distinct during reauthorization', async () => {
    await runScenarios([
      { name: 'missing record', response: errorJson('DEVICE_NOT_FOUND', 'missing', 404), code: 'DEVICE_NOT_FOUND', status: 404 },
      { name: 'revoked record', response: errorJson('DEVICE_REVOKED', 'revoked', 403), code: 'DEVICE_REVOKED', status: 403 },
      { name: 'identity mismatch', response: errorJson('PEER_IDENTITY_MISMATCH', 'mismatch', 409), code: 'PEER_IDENTITY_MISMATCH', status: 409 },
    ].map(({ name, response, code, status }) => ({ name, run: async () => {
      const directory = await mkdtemp(join(tmpdir(), 'dsh-server-reauthorize-errors-'))
      directories.push(directory)
      const identity = hostIdentity()
      const serverUrl = 'https://dsh.r2049.cn'
      const fetchMock = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(json({ token: 'web-account-token-value', expiresAt: 123456, account: 'host@example.com', isAdmin: false }))
        .mockResolvedValueOnce(response)
      const store = new ServerCredentialStore(directory)
      const api = new HostServerApi(serverUrl, store, fetchMock)
      await expect(api.reauthorizeWithAccount(identity, 'host@example.com', 'password'))
        .rejects.toMatchObject({ code, status })
      expect(fetchMock).toHaveBeenCalledTimes(2)
      await expect(store.load(serverUrl, identity.deviceId)).resolves.toBeUndefined()
    } })))
  })

  it('reauthorizes an existing Host identity through OAuth QR without registration or key rotation', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-server-reauthorize-qr-'))
    directories.push(directory)
    const identity = hostIdentity()
    const serverUrl = 'https://dsh.r2049.cn'
    const qrId = 'github-qr-session-1234567890'
    const fresh = tokens({ accessToken: 'qr-renewed-access-token', refreshToken: 'qr-renewed-refresh-token' })
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ status: 'complete', token: 'web-account-token-value' }))
      .mockResolvedValueOnce(json({ account: 'host@example.com', isAdmin: false }))
      .mockResolvedValueOnce(json(fresh))
    const store = new ServerCredentialStore(directory)
    const api = new HostServerApi(serverUrl, store, fetchMock)
    await expect(api.reauthorizeWithOAuthQr(identity, qrId)).resolves.toMatchObject({
      status: 'complete',
      authorization: { method: 'account', account: 'host@example.com' },
    })
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      serverUrl + `/api/v1/auth/oauth/qr/${qrId}`,
      serverUrl + '/api/v1/auth/me',
      serverUrl + '/api/v1/devices/reauthorize',
    ])
    expect(new Headers(fetchMock.mock.calls[1]?.[1]?.headers).get('Authorization')).toBe('Bearer web-account-token-value')
    await expect(store.load(serverUrl, identity.deviceId)).resolves.toMatchObject({
      accessToken: fresh.accessToken,
      refreshToken: fresh.refreshToken,
      authorizationMethod: 'account',
      account: 'host@example.com',
    })
  })

  it('keeps OAuth QR reauthorization fail-closed for revoked identities and older Servers', async () => {
    await runScenarios([
      { name: 'revoked identity', response: () => errorJson('DEVICE_REVOKED', 'revoked', 403), code: 'DEVICE_REVOKED', status: 403 },
      { name: 'older server', response: () => errorJson('METHOD_NOT_FOUND', 'missing route', 404), code: 'REAUTHORIZE_UNSUPPORTED', status: 404 },
    ].map(({ name, response, code, status }) => ({ name, run: async () => {
      const directory = await mkdtemp(join(tmpdir(), 'dsh-server-reauthorize-qr-errors-'))
      directories.push(directory)
      const identity = hostIdentity()
      const serverUrl = 'https://dsh.r2049.cn'
      const qrId = 'github-qr-session-1234567890'
      const fetchMock = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(json({ status: 'complete', token: 'web-account-token-value' }))
        .mockResolvedValueOnce(json({ account: 'host@example.com', isAdmin: false }))
        .mockResolvedValueOnce(response())
      const store = new ServerCredentialStore(directory)
      const api = new HostServerApi(serverUrl, store, fetchMock)
      await expect(api.reauthorizeWithOAuthQr(identity, qrId)).rejects.toMatchObject({ code, status })
      expect(fetchMock).toHaveBeenCalledTimes(3)
      await expect(store.load(serverUrl, identity.deviceId)).resolves.toBeUndefined()
    } })))
  })

  it('reports a directory refresh lock without making an authentication request', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-server-directory-lock-'))
    directories.push(directory)
    await mkdir(join(directory, 'server-credentials.json.refresh-lock'))
    const identity = hostIdentity()
    const store = new ServerCredentialStore(directory)
    await store.save({
      serverUrl: 'https://dsh.r2049.cn',
      deviceId: identity.deviceId,
      authorizationMethod: 'account',
      ...tokens({ accessTokenExpiresAt: Date.now() - 1 }),
    })
    const fetchMock = vi.fn<typeof fetch>()
    const api = new HostServerApi('https://dsh.r2049.cn', store, fetchMock)
    await expect(api.authenticate(identity)).rejects.toMatchObject({ code: 'SERVER_CREDENTIALS_LOCK_DIRECTORY', retryable: false })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('cancels runtime-owned HTTP work through response consumption and rejects requests after close', async () => {
    await runScenarios([
      { name: 'close before response headers', body: false, timeout: false },
      { name: 'close during response body', body: true, timeout: false },
      { name: 'deadline during response body', body: true, timeout: true },
    ].map(scenario => ({ name: scenario.name, run: async () => {
      const directory = await mkdtemp(join(tmpdir(), 'dsh-server-close-'))
      directories.push(directory)
      let started!: () => void
      const ready = new Promise<void>(resolve => { started = resolve })
      let requestSignal: AbortSignal | null | undefined
      const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
        requestSignal = init?.signal
        if (!scenario.body) return new Promise<Response>((_resolve, reject) => {
          requestSignal!.addEventListener('abort', () => reject(requestSignal!.reason), { once: true })
          started()
        })
        return new Response(new ReadableStream({ start(controller) {
          requestSignal!.addEventListener('abort', () => controller.error(requestSignal!.reason), { once: true })
          started()
        } }))
      })
      const api = new HostServerApi('https://example.invalid', new ServerCredentialStore(directory), fetchMock)
      if (scenario.timeout) vi.useFakeTimers()
      try {
        const rejected = expect(api.oauthProviders()).rejects.toMatchObject({
          code: scenario.timeout ? 'CONNECTION_FAILED' : 'CONNECTION_CLOSED',
          retryable: scenario.timeout,
        })
        await ready
        if (scenario.timeout) await vi.advanceTimersByTimeAsync(10_000)
        else api.close()
        await rejected
        expect(requestSignal?.aborted).toBe(true)
        api.close()
        await expect(api.oauthProviders()).rejects.toMatchObject({ code: 'CONNECTION_CLOSED', retryable: false })
        expect(fetchMock).toHaveBeenCalledTimes(1)
      } finally {
        api.close()
        vi.useRealTimers()
      }
    } })))
  })
  it('enables device pairing only for an explicit supported server capability', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-pairing-discovery-'))
    directories.push(directory)
    for (const capability of [undefined, false, 'dsh-pairing-v2', 'dsh-pairing-v1']) {
      const api = new HostServerApi('https://dsh.r2049.cn', new ServerCredentialStore(directory),
        vi.fn(async () => json({ items: [], capabilities: { devicePairing: capability } })) as unknown as typeof fetch)
      expect((await api.oauthProviders()).some(item => item.devicePairing === true)).toBe(capability === 'dsh-pairing-v1')
    }
  })

  it('discovers future providers and uses their advertised QR entry without account credentials', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-oauth-discovery-'))
    directories.push(directory)
    const provider = { ...oauthProvider('future-provider'), displayName: 'Future Provider',
      qrStartUrl: '/api/v1/auth/oauth/future/qr/start?mode=desktop' }
    const fetchMock = vi.fn(async (input, init) => {
      expect(init?.headers).not.toHaveProperty('Authorization')
      if (String(input).endsWith('/oauth/providers')) return json({ items: [provider], futureField: true })
      expect(String(input)).toBe(`https://dsh.r2049.cn${provider.qrStartUrl}`)
      expect(init?.method).toBe('POST')
      return json({ qrId: 'future-qr-session-1234567890', scanUrl: 'https://dsh.r2049.cn/api/v1/auth/q/future', expiresIn: 600, provider: provider.id })
    }) as unknown as typeof fetch
    const api = new HostServerApi('https://dsh.r2049.cn', new ServerCredentialStore(directory), fetchMock)
    expect(await api.oauthProviders()).toEqual([provider])
    await expect(api.startOAuthQrLogin(provider.id)).resolves.toMatchObject({ expiresIn: 600 })
    await expect(api.startOAuthQrLogin('unlisted')).rejects.toMatchObject({ code: 'OAUTH_PROVIDER_UNAVAILABLE' })
  })

  it('rejects unsafe discovery and mismatched future-provider QR sessions', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-oauth-discovery-invalid-'))
    directories.push(directory)
    const valid = oauthProvider('future-provider')
    await runScenarios([
      { name: 'external entry', provider: { ...valid, qrStartUrl: 'https://evil.example/start' } },
      { name: 'protocol-relative entry', provider: { ...valid, startUrl: '//evil.example/start' } },
      { name: 'traversal entry', provider: { ...valid, qrStartUrl: '/api/v1/auth/../devices' } },
      { name: 'encoded traversal', provider: { ...valid, qrStartUrl: '/api/v1/auth/%2e%2e/devices' } },
      { name: 'control character in name', provider: { ...valid, displayName: 'Future\u001b[31m' } },
      { name: 'invalid ID', provider: { ...valid, id: 'future&provider=github' } },
      { name: 'mismatched QR provider', provider: valid },
    ].map(scenario => ({ name: scenario.name, run: async () => {
      const fetchMock = vi.fn(async input => String(input).endsWith('/oauth/providers')
        ? json({ items: [scenario.provider] })
        : json({ qrId: 'future-qr-session-1234567890', scanUrl: 'https://dsh.r2049.cn/api/v1/auth/q/future', expiresIn: 600, provider: 'github' })) as unknown as typeof fetch
      const api = new HostServerApi('https://dsh.r2049.cn', new ServerCredentialStore(directory), fetchMock)
      await expect(api.startOAuthQrLogin('future-provider')).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
    } })))
  })

  it('falls back to configured legacy providers only when discovery is absent', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-oauth-legacy-'))
    directories.push(directory)
    const fetchMock = vi.fn(async input => {
      const path = String(input)
      if (path.endsWith('/oauth/providers')) return json({}, 404)
      if (path.endsWith('/oauth/github/status')) return json({ configured: true })
      if (path.endsWith('/oauth/status')) return json({ configured: false })
      throw new Error(`Unexpected request: ${path}`)
    }) as unknown as typeof fetch
    const api = new HostServerApi('https://dsh.r2049.cn', new ServerCredentialStore(directory), fetchMock)
    expect(await api.oauthProviders()).toEqual([oauthProvider('github')])
  })

  it('starts a GitHub QR login through the provider-aware Server endpoint', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-server-github-qr-'))
    directories.push(directory)
    const fetchMock = vi.fn(async input => String(input).endsWith('/oauth/providers') ? json({ items: [oauthProvider('github')] }) : json({
      qrId: 'github-qr-session-1234567890',
      scanUrl: 'HTTPS://DSH.R2049.CN:443/api/v1/auth/q/github-qr-session-1234567890',
      expiresIn: 600,
      provider: 'github',
    })) as unknown as typeof fetch
    const api = new HostServerApi(
      'https://dsh.r2049.cn',
      new ServerCredentialStore(directory),
      fetchMock,
    )

    await expect(api.startOAuthQrLogin('github')).resolves.toMatchObject({
      qrId: 'github-qr-session-1234567890',
      scanUrl: 'https://dsh.r2049.cn/api/v1/auth/q/github-qr-session-1234567890',
      expiresIn: 600,
    })
    expect(String(vi.mocked(fetchMock).mock.calls[1]?.[0])).toBe(
      'https://dsh.r2049.cn/api/v1/auth/oauth/qr/start?provider=github',
    )
  })

  it('rejects QR login URLs containing terminal control characters', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-server-unsafe-qr-'))
    directories.push(directory)
    const fetchMock = vi.fn(async input => String(input).endsWith('/oauth/providers') ? json({ items: [oauthProvider('github')] }) : json({
      qrId: 'github-qr-session-1234567890',
      scanUrl: 'https://dsh.r2049.cn/api/v1/auth/q/qr\u001b]8;;https://evil.example\u0007',
      expiresIn: 600,
      provider: 'github',
    })) as unknown as typeof fetch
    const api = new HostServerApi(
      'https://dsh.r2049.cn',
      new ServerCredentialStore(directory),
      fetchMock,
    )

    await expect(api.startOAuthQrLogin('github')).rejects.toMatchObject({
      code: 'INVALID_MESSAGE',
      retryable: false,
    })
  })

  it('retries a completed QR login with a recovered device identity', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-server-qr-revoked-'))
    directories.push(directory)
    const qrId = 'qr-complete-session-1234567890'
    const identity = hostIdentity()
    const recoveredIdentity: HostIdentity = {
      ...identity,
      deviceId: '0198a2d0-0000-7000-8000-000000000002',
      fingerprint: '1111 1111 1111',
      ...generateKeyPair(new Uint8Array(32).fill(8)),
    }
    const calls: Array<{ url: string; init?: RequestInit }> = []
    let registerCalls = 0
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, init })
      if (url.endsWith(`/auth/oauth/qr/${qrId}`)) return json({
        status: 'complete',
        token: 'web-account-token-value',
      })
      if (url.endsWith('/auth/me')) return json({
        account: 'client@example.com',
        isAdmin: false,
      })
      if (url.endsWith('/devices/register')) {
        registerCalls += 1
        if (registerCalls === 1) return errorJson('DEVICE_REVOKED', 'device was revoked', 403)
        return json(tokens({ accessToken: 'client-access-token-value', refreshToken: 'client-refresh-token-value' }))
      }
      throw new Error(`unexpected request: ${url}`)
    }) as unknown as typeof fetch
    const store = new ServerCredentialStore(directory)
    const api = new ClientServerApi('https://dsh.r2049.cn', store, fetchMock)
    const recoverIdentity = vi.fn(async () => recoveredIdentity)

    await expect(api.pollOAuthQrLogin(identity, qrId, recoverIdentity)).resolves.toEqual({
      status: 'complete',
      authorization: { method: 'account', account: 'client@example.com', isAdmin: false },
    })

    expect(recoverIdentity).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(calls[2]?.init?.body))).toMatchObject({
      device: { deviceId: identity.deviceId, role: 'client', identityKey: identity.publicKey },
    })
    expect(JSON.parse(String(calls[3]?.init?.body))).toMatchObject({
      device: { deviceId: recoveredIdentity.deviceId, role: 'client', identityKey: recoveredIdentity.publicKey },
    })
    expect(calls[2]?.init?.headers).toMatchObject({ Authorization: 'Bearer web-account-token-value' })
    expect(calls[3]?.init?.headers).toMatchObject({ Authorization: 'Bearer web-account-token-value' })
    await expect(store.load('https://dsh.r2049.cn', recoveredIdentity.deviceId)).resolves.toMatchObject({
      authorizationMethod: 'account',
      account: 'client@example.com',
      accessToken: 'client-access-token-value',
    })
  })

  it('retries account login with a recovered Host identity after device removal', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-server-account-revoked-'))
    directories.push(directory)
    const identity = hostIdentity()
    const recoveredIdentity: HostIdentity = {
      ...identity,
      deviceId: '0198a2d0-0000-7000-8000-000000000003',
      fingerprint: '2222 2222 2222',
      ...generateKeyPair(new Uint8Array(32).fill(7)),
    }
    let registerCalls = 0
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/auth/login')) return json({
        token: 'web-account-token-value',
        expiresAt: Date.now() + 600_000,
        account: 'host@example.com',
        profile: {},
        isAdmin: false,
      })
      if (url.endsWith('/devices/register')) {
        registerCalls += 1
        return registerCalls === 1
          ? errorJson('DEVICE_REVOKED', 'device was revoked', 403)
          : json(tokens({ accessToken: 'recovered-access-token-value' }))
      }
      throw new Error(`unexpected request: ${url}`)
    }) as unknown as typeof fetch
    const api = new HostServerApi('https://dsh.r2049.cn', new ServerCredentialStore(directory), fetchMock)
    const recoverIdentity = vi.fn(async () => recoveredIdentity)

    await expect(api.authorizeWithAccount(identity, 'host@example.com', 'correct horse battery staple', recoverIdentity))
      .resolves.toMatchObject({ method: 'account', account: 'host@example.com' })
    expect(recoverIdentity).toHaveBeenCalledOnce()
    expect(JSON.parse(String(vi.mocked(fetchMock).mock.calls[1]?.[1]?.body))).toMatchObject({
      device: { deviceId: identity.deviceId },
    })
    expect(JSON.parse(String(vi.mocked(fetchMock).mock.calls[2]?.[1]?.body))).toMatchObject({
      device: { deviceId: recoveredIdentity.deviceId },
    })
    await expect(new ServerCredentialStore(directory).load('https://dsh.r2049.cn', recoveredIdentity.deviceId))
      .resolves.toMatchObject({ accessToken: 'recovered-access-token-value' })
  })

  it('authorizes Host enrollment through account, code or owned-role credentials', async () => {
    await runScenarios(
      [
        {
          name: 'logs in, authorizes Host registration, persists device credentials, and authenticates peer lookup',
          run: async () => {
            const directory = await mkdtemp(join(tmpdir(), 'dsh-server-api-'))
            directories.push(directory)
            const calls: Array<{ url: string; init?: RequestInit }> = []
            const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
              const url = String(input)
              calls.push({ url, init })
              if (url.endsWith('/auth/login'))
                return json({
                  token: 'web-account-token-value',
                  expiresAt: Date.now() + 600_000,
                  account: 'host@example.com',
                  profile: {},
                  isAdmin: false,
                })
              if (url.endsWith('/devices/register')) return json(tokens())
              if (url.endsWith('/devices/client-1'))
                return json({
                  deviceId: 'client-1',
                  name: 'Browser',
                  role: 'client',
                  platform: 'web',
                  identityKey: generateKeyPair(new Uint8Array(32).fill(4)).publicKey,
                  membershipId: 'membership-1',
                })
              throw new Error(`unexpected request: ${url}`)
            }) as unknown as typeof fetch
            const store = new ServerCredentialStore(directory)
            const api = new HostServerApi('https://dsh.r2049.cn/', store, fetchMock)
            api.setHarnessVersion('0.1.0-rc.8')
            const identity = hostIdentity()

            await api.authorizeWithAccount(identity, 'host@example.com', 'correct horse battery staple')
            await api.deviceFor('client-1')

            expect(calls[0]?.url).toBe('https://dsh.r2049.cn/api/v1/auth/login')
            expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
              email: 'host@example.com',
              password: 'correct horse battery staple',
            })
            expect(calls[1]?.url).toBe('https://dsh.r2049.cn/api/v1/devices/register')
            expect(calls[1]?.init?.headers).toMatchObject({ Authorization: 'Bearer web-account-token-value' })
            const registeredDevice = JSON.parse(String(calls[1]?.init?.body))
            expect(registeredDevice).toMatchObject({
              v: 1,
              device: { deviceId: identity.deviceId, role: 'host', identityKey: identity.publicKey },
            })
            expect(registeredDevice.device).toHaveProperty('harnessVersion', '0.1.0-rc.8')
            expect(calls[2]?.init?.headers).toMatchObject({ Authorization: 'Bearer access-token-value' })
            const stored = await readFile(join(directory, 'server-credentials.json'), 'utf8')
            expect(stored).toContain('host@example.com')
            expect(stored).not.toContain('correct horse battery staple')
            expect(stored).not.toContain('web-account-token-value')
            if (process.platform !== 'win32') {
              expect((await stat(join(directory, 'server-credentials.json'))).mode & 0o777).toBe(0o600)
            }

            const reloaded = new HostServerApi('https://dsh.r2049.cn', store, fetchMock)
            await reloaded.authenticate(identity)
            expect(fetchMock).toHaveBeenCalledTimes(3)
            expect(reloaded.currentAuthorization()).toMatchObject({
              method: 'account',
              account: 'host@example.com',
            })
          },
        },
        {
          name: 'registers a Host with a one-time account enrollment code',
          run: async () => {
            const directory = await mkdtemp(join(tmpdir(), 'dsh-server-code-'))
            directories.push(directory)
            const fetchMock = vi.fn(async () => json(tokens())) as unknown as typeof fetch
            const store = new ServerCredentialStore(directory)
            const api = new HostServerApi('https://dsh.r2049.cn', store, fetchMock)
            api.setHarnessVersion('0.1.0-rc.8')
            const identity = hostIdentity()

            await expect(api.authorizeHostWithCode(identity, 'abcd-efgh')).resolves.toEqual({
              method: 'host_registration_code',
            })

            expect(String(vi.mocked(fetchMock).mock.calls[0]?.[0])).toBe(
              'https://dsh.r2049.cn/api/v1/devices/register-with-code',
            )
            expect(JSON.parse(String(vi.mocked(fetchMock).mock.calls[0]?.[1]?.body))).toMatchObject({
              code: 'ABCD-EFGH',
              device: {
                deviceId: identity.deviceId,
                role: 'host',
                identityKey: identity.publicKey,
                harnessVersion: '0.1.0-rc.8',
              },
            })
            await expect(store.load('https://dsh.r2049.cn', identity.deviceId)).resolves.toMatchObject({
              authorizationMethod: 'host_registration_code',
            })
          },
        },
        {
          name: 'authorizes the opposite role from an already owned device credential',
          run: async () => {
            const directory = await mkdtemp(join(tmpdir(), 'dsh-server-owned-role-'))
            directories.push(directory)
            const fetchMock = vi.fn(async () => json(tokens())) as unknown as typeof fetch
            const store = new ServerCredentialStore(directory)
            const api = new ClientServerApi('https://dsh.r2049.cn', store, fetchMock)
            api.setHarnessVersion('0.1.0-rc.8')
            const identity = hostIdentity()

            await expect(
              api.authorizeOwnedRole(identity, 'authorizing-device-token', 'owner@example.com'),
            ).resolves.toEqual({
              method: 'owned_device',
              account: 'owner@example.com',
            })

            expect(String(vi.mocked(fetchMock).mock.calls[0]?.[0])).toBe(
              'https://dsh.r2049.cn/api/v1/devices/register-owned-role',
            )
            expect(vi.mocked(fetchMock).mock.calls[0]?.[1]?.headers).toMatchObject({
              Authorization: 'Bearer authorizing-device-token',
            })
            const registeredDevice = JSON.parse(String(vi.mocked(fetchMock).mock.calls[0]?.[1]?.body))
            expect(registeredDevice).toMatchObject({
              device: { deviceId: identity.deviceId, role: 'client' },
            })
            expect(registeredDevice.device).not.toHaveProperty('harnessVersion')
            await expect(store.load('https://dsh.r2049.cn', identity.deviceId)).resolves.toMatchObject({
              authorizationMethod: 'owned_device',
              account: 'owner@example.com',
            })
          },
        },
      ],
      async () => {
        await cleanupApiDirectories()
      },
    )
  }, 15000)

  it('revokes the current Server device before clearing local credentials', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-server-sign-out-'))
    directories.push(directory)
    const identity = hostIdentity()
    const store = new ServerCredentialStore(directory)
    await store.save({
      serverUrl: 'https://dsh.r2049.cn',
      deviceId: identity.deviceId,
      authorizationMethod: 'account',
      account: 'owner@example.com',
      ...tokens(),
    })
    const fetchMock = vi.fn(async () => json({ deviceId: identity.deviceId })) as unknown as typeof fetch
    const api = new HostServerApi('https://dsh.r2049.cn', store, fetchMock)
    api.bindIdentity(identity)

    await api.revokeCurrentDevice()

    expect(String(vi.mocked(fetchMock).mock.calls[0]?.[0])).toBe('https://dsh.r2049.cn/api/v1/devices/self')
    expect(vi.mocked(fetchMock).mock.calls[0]?.[1]).toMatchObject({
      method: 'DELETE',
      headers: { Authorization: 'Bearer access-token-value' },
    })
    await expect(store.load('https://dsh.r2049.cn', identity.deviceId)).resolves.toBeUndefined()
  })

  it('reports account authorization when a fresh Host cannot register anonymously', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-server-account-required-'))
    directories.push(directory)
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      error: { code: 'ACCOUNT_AUTH_REQUIRED', message: 'host registration requires account login', retryable: false },
    }), { status: 401, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch
    const api = new HostServerApi('https://dsh.r2049.cn', new ServerCredentialStore(directory), fetchMock)

    await expect(api.authenticate(hostIdentity())).rejects.toMatchObject({ code: 'ACCOUNT_AUTH_REQUIRED', retryable: false })
  })

  it('reads all membership pages, supports legacy Servers and rejects broken continuations', async () => {
    const host = (id: number) => ({ deviceId: `host-${id}`, role: 'host', name: `Host ${id}`, platform: 'linux', membershipId: `member-${id}` })
    await runScenarios([
      { name: 'multiple pages', bodies: [{ items: [host(0)], nextCursor: 'cursor+/=' }, { items: [host(1)], nextCursor: null }], count: 2 },
      { name: 'legacy ignores limit', bodies: [{ items: Array.from({ length: 301 }, (_, i) => host(i)) }], count: 301 },
      { name: 'empty list', bodies: [{ items: [], nextCursor: null }], count: 0 },
      { name: 'repeated cursor', bodies: [{ items: [host(0)], nextCursor: 'same' }, { items: [host(1)], nextCursor: 'same' }] },
      { name: 'invalid cursor type', bodies: [{ items: [host(0)], nextCursor: 42 }] },
      { name: 'empty continuation', bodies: [{ items: [], nextCursor: 'next' }] },
      { name: 'duplicate device', bodies: [{ items: [host(0)], nextCursor: 'next' }, { items: [host(0)], nextCursor: null }] },
    ].map(scenario => ({ name: scenario.name, run: async () => {
      const directory = await mkdtemp(join(tmpdir(), 'dsh-device-pages-'))
      directories.push(directory)
      const identity = hostIdentity(), store = new ServerCredentialStore(directory)
      const origin = 'https://example.invalid'
      await store.save({ serverUrl: origin, deviceId: identity.deviceId, authorizationMethod: 'account', ...tokens() })
      let index = 0
      const fetchMock = vi.fn<typeof fetch>(async input => {
        const url = new URL(String(input))
        expect(url.pathname).toBe('/api/v1/devices')
        expect(url.searchParams.get('limit')).toBe('50')
        expect(url.searchParams.get('cursor')).toBe(index === 0 ? null : (scenario.bodies[index - 1] as { nextCursor?: unknown }).nextCursor)
        return json(scenario.bodies[index++]!)
      })
      const api = new ClientServerApi(origin, store, fetchMock)
      api.bindIdentity(identity)
      try {
        if (scenario.count === undefined) await expect(api.listDevices()).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
        else expect(await api.listDevices()).toHaveLength(scenario.count)
        expect(fetchMock).toHaveBeenCalledTimes(scenario.bodies.length)
      } finally { api.close() }
    } })), cleanupApiDirectories)
  })

  it('refreshes a server-rejected access token once for a read before requiring a login', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-client-read-refresh-'))
    directories.push(directory)
    const identity = hostIdentity()
    const store = new ServerCredentialStore(directory)
    const url = 'https://example.invalid'
    await store.save({ serverUrl: url, deviceId: identity.deviceId, authorizationMethod: 'account', ...tokens() })
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(errorJson('AUTH_INVALID', 'invalid access token', 401))
      .mockResolvedValueOnce(json(tokens({ accessToken: 'replacement-access-token', refreshToken: 'replacement-refresh-token' })))
      .mockResolvedValueOnce(json({ items: [] }))
    const api = new ClientServerApi(url, store, fetchMock)
    api.bindIdentity(identity)
    await expect(api.listDevices()).resolves.toEqual([])
    expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      '/api/v1/devices', '/api/v1/auth/refresh', '/api/v1/devices',
    ])
    expect(new Headers(fetchMock.mock.calls[2]?.[1]?.headers).get('Authorization')).toBe('Bearer replacement-access-token')
    fetchMock.mockClear()
      .mockResolvedValueOnce(errorJson('TOKEN_EXPIRED', 'expired access token', 401))
      .mockResolvedValueOnce(json(tokens()))
      .mockResolvedValueOnce(errorJson('AUTH_INVALID', 'still invalid', 401))
    await expect(api.listDevices()).rejects.toMatchObject({ code: 'AUTH_INVALID' })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    fetchMock.mockClear().mockResolvedValueOnce(errorJson('AUTH_INVALID', 'rejected', 401))
    await expect(api.revokeCurrentDevice()).rejects.toMatchObject({ code: 'AUTH_INVALID' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('preserves authorization for temporary and unclassified device-list failures', async () => {
    await runScenarios([
      { name: 'Server outage with misleading auth code', response: errorJson('AUTH_INVALID', 'unavailable', 503), code: 'CONNECTION_FAILED' },
      { name: 'network failure', response: new Error('offline'), code: 'CONNECTION_FAILED' },
      { name: 'refresh outage', response: errorJson('AUTH_INVALID', 'unavailable', 503), code: 'CONNECTION_FAILED', expiredAccess: true },
      { name: 'unclassified unauthorized response', response: json({}, 401), code: 'CONNECTION_FAILED', retryable: true },
      { name: 'unclassified forbidden response', response: json({}, 403), code: 'CONNECTION_FAILED', retryable: true },
      { name: 'auth code on unrelated status', response: errorJson('DEVICE_REVOKED', 'unexpected', 400), code: 'INVALID_MESSAGE' },
      { name: 'explicit credential rejection', response: errorJson('AUTH_INVALID', 'expired', 401), code: 'AUTH_INVALID' },
    ].map(scenario => ({ name: scenario.name, run: async () => {
      const directory = await mkdtemp(join(tmpdir(), 'dsh-server-auth-errors-'))
      directories.push(directory)
      const identity = hostIdentity()
      const store = new ServerCredentialStore(directory)
      await store.save({
        serverUrl: 'https://dsh.r2049.cn',
        deviceId: identity.deviceId,
        authorizationMethod: 'account',
        ...tokens(scenario.expiredAccess ? { accessTokenExpiresAt: Date.now() - 1 } : {}),
      })
      const api = new ClientServerApi('https://dsh.r2049.cn', store, vi.fn(async () => {
        if (scenario.response instanceof Error) throw scenario.response
        return scenario.response.clone()
      }) as unknown as typeof fetch)
      api.bindIdentity(identity)
      await expect(api.listDevices()).rejects.toMatchObject({
        code: scenario.code, ...('retryable' in scenario ? { retryable: scenario.retryable } : {}),
      })
      await expect(store.load('https://dsh.r2049.cn', identity.deviceId)).resolves.toMatchObject({
        accessToken: 'access-token-value',
        refreshToken: 'refresh-token-value',
      })
    } })))
  })

  it('single-flights credential rotation and releases failed refresh locks', async () => {
    await runScenarios(
      [
        {
          name: 'rotates an expiring access token through the refresh endpoint',
          run: async () => {
            const directory = await mkdtemp(join(tmpdir(), 'dsh-server-refresh-'))
            directories.push(directory)
            const identity = hostIdentity()
            const store = new ServerCredentialStore(directory)
            await store.save({
              serverUrl: 'https://dsh.r2049.cn',
              deviceId: identity.deviceId,
              authorizationMethod: 'account',
              account: 'host@example.com',
              ...tokens({ accessTokenExpiresAt: Date.now() + 1_000 }),
            })
            const fetchMock = vi.fn(async () =>
              json(tokens({ accessToken: 'rotated-access-value', refreshToken: 'rotated-refresh-value' })),
            ) as unknown as typeof fetch
            const api = new HostServerApi('https://dsh.r2049.cn', store, fetchMock)

            await expect(api.authenticate(identity)).resolves.toMatchObject({
              accessToken: 'rotated-access-value',
            })
            await expect(store.load('https://dsh.r2049.cn', identity.deviceId)).resolves.toMatchObject({
              account: 'host@example.com',
            })
            expect(JSON.parse(String(vi.mocked(fetchMock).mock.calls[0]?.[1]?.body))).toMatchObject({
              deviceId: identity.deviceId,
              refreshToken: 'refresh-token-value',
            })
          },
        },
        {
          name: 'serializes expired-token refresh across independent API/store instances',
          run: async () => {
            const directory = await mkdtemp(join(tmpdir(), 'dsh-shared-refresh-'))
            directories.push(directory)
            const identity = hostIdentity()
            const store = new ServerCredentialStore(directory)
            await store.save({
              serverUrl: 'https://dsh.r2049.cn',
              deviceId: identity.deviceId,
              authorizationMethod: 'owned_device',
              ...tokens({ accessTokenExpiresAt: Date.now() - 1 }),
            })
            const fetchMock = vi.fn(async () => {
              await new Promise((resolve) => setTimeout(resolve, 75))
              return json(
                tokens({ accessToken: 'rotated-access-value', refreshToken: 'rotated-refresh-value' }),
              )
            }) as unknown as typeof fetch
            const first = new HostServerApi('https://dsh.r2049.cn', store, fetchMock)
            const second = new HostServerApi(
              'https://dsh.r2049.cn',
              new ServerCredentialStore(directory),
              fetchMock,
            )
            const results = await Promise.all([first.authenticate(identity), second.authenticate(identity)])
            expect(fetchMock).toHaveBeenCalledTimes(1)
            expect(results.map((result) => result.accessToken)).toEqual([
              'rotated-access-value',
              'rotated-access-value',
            ])
            expect(results[1]?.authorizationMethod).toBe('owned_device')
          },
        },
        {
          name: 'shares a rotation between explicit handshake recovery and authenticate',
          run: async () => {
            const directory = await mkdtemp(join(tmpdir(), 'dsh-shared-recovery-'))
            directories.push(directory)
            const identity = hostIdentity()
            const store = new ServerCredentialStore(directory)
            await store.save({
              serverUrl: 'https://dsh.r2049.cn',
              deviceId: identity.deviceId,
              authorizationMethod: 'account',
              ...tokens({ accessTokenExpiresAt: Date.now() - 1 }),
            })
            const fetchMock = vi.fn(async () => {
              await new Promise((resolve) => setTimeout(resolve, 75))
              return json(
                tokens({ accessToken: 'rotated-access-value', refreshToken: 'rotated-refresh-value' }),
              )
            }) as unknown as typeof fetch
            const api = new HostServerApi('https://dsh.r2049.cn', store, fetchMock)
            api.bindIdentity(identity)
            const results = await Promise.all([
              api.refreshCredentials('access-token-value'),
              api.authenticate(identity),
              api.refreshCredentials('access-token-value'),
            ])
            expect(fetchMock).toHaveBeenCalledTimes(1)
            expect(results.every((result) => result.accessToken === 'rotated-access-value')).toBe(true)
          },
        },
        {
          name: 'rotates a recovered refresh response whose access token already expired before returning',
          run: async () => {
            const directory = await mkdtemp(join(tmpdir(), 'dsh-recovered-expired-refresh-'))
            directories.push(directory)
            const identity = hostIdentity()
            const store = new ServerCredentialStore(directory)
            await store.save({
              serverUrl: 'https://dsh.r2049.cn',
              deviceId: identity.deviceId,
              authorizationMethod: 'owned_device',
              ...tokens({
                accessToken: 'rotated-access-step-0',
                accessTokenExpiresAt: Date.now() - 1_800_000,
                refreshToken: 'rotated-refresh-step-0',
              }),
            })
            const fetchMock = vi.fn<typeof fetch>()
              .mockResolvedValueOnce(
                json(
                  tokens({
                    accessToken: 'rotated-access-step-1',
                    accessTokenExpiresAt: Date.now() - 60_000,
                    refreshToken: 'rotated-refresh-step-1',
                  }),
                ),
              )
              .mockResolvedValueOnce(
                json(
                  tokens({
                    accessToken: 'rotated-access-step-2',
                    accessTokenExpiresAt: Date.now() + 3_600_000,
                    refreshToken: 'rotated-refresh-step-2',
                  }),
                ),
              )
            const api = new HostServerApi('https://dsh.r2049.cn', store, fetchMock)
            await expect(api.authenticate(identity)).resolves.toMatchObject({
              accessToken: 'rotated-access-step-2',
              refreshToken: 'rotated-refresh-step-2',
            })
            expect(fetchMock).toHaveBeenCalledTimes(2)
            expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
              deviceId: identity.deviceId,
              refreshToken: 'rotated-refresh-step-0',
            })
            expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
              deviceId: identity.deviceId,
              refreshToken: 'rotated-refresh-step-1',
            })
            fetchMock.mockClear()
              .mockResolvedValueOnce(
                json(
                  tokens({
                    accessToken: 'rotated-access-step-3',
                    accessTokenExpiresAt: Date.now() - 60_000,
                    refreshToken: 'rotated-refresh-step-3',
                  }),
                ),
              )
              .mockResolvedValueOnce(
                json(
                  tokens({
                    accessToken: 'rotated-access-step-4',
                    accessTokenExpiresAt: Date.now() - 30_000,
                    refreshToken: 'rotated-refresh-step-4',
                  }),
                ),
              )
            const secondApi = new HostServerApi('https://dsh.r2049.cn', store, fetchMock)
            await store.save({
              serverUrl: 'https://dsh.r2049.cn',
              deviceId: identity.deviceId,
              authorizationMethod: 'owned_device',
              ...tokens({
                accessToken: 'rotated-access-step-2',
                accessTokenExpiresAt: Date.now() - 120_000,
                refreshToken: 'rotated-refresh-step-2',
              }),
            })
            await expect(secondApi.authenticate(identity)).rejects.toMatchObject({
              code: 'CONNECTION_FAILED',
              retryable: true,
              phase: 'credential_refresh',
            })
            expect(fetchMock).toHaveBeenCalledTimes(2)
            await expect(store.load('https://dsh.r2049.cn', identity.deviceId)).resolves.toMatchObject({
              refreshToken: 'rotated-refresh-step-4',
            })
          },
        },
        {
          name: 'preserves refresh rejection and releases the lock without retrying the token',
          run: async () => {
            const directory = await mkdtemp(join(tmpdir(), 'dsh-rejected-refresh-'))
            directories.push(directory)
            const identity = hostIdentity()
            const store = new ServerCredentialStore(directory)
            await store.save({
              serverUrl: 'https://dsh.r2049.cn',
              deviceId: identity.deviceId,
              authorizationMethod: 'account',
              ...tokens({ accessTokenExpiresAt: Date.now() - 1 }),
            })
            const fetchMock = vi.fn(async () =>
              errorJson('AUTH_INVALID', 'refresh token reuse detected', 401),
            ) as unknown as typeof fetch
            const api = new HostServerApi('https://dsh.r2049.cn', store, fetchMock)
            await expect(api.authenticate(identity)).rejects.toMatchObject({
              code: 'AUTH_INVALID',
              phase: 'credential_refresh',
              retryable: false,
            })
            expect(fetchMock).toHaveBeenCalledTimes(1)
            expect(await readFile(join(directory, 'server-credentials.json.refresh-lock'), 'utf8')).toBe('DSH_REFRESH_LOCK_V2\n')
          },
        },
      ],
      async () => {
        await cleanupApiDirectories()
      },
    )
  }, 20000)

  it('registers the local remote-mode identity as a client device', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-server-client-'))
    directories.push(directory)
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/auth/login')) return json({
        token: 'web-account-token-value',
        expiresAt: Date.now() + 600_000,
        account: 'client@example.com',
        profile: {},
        isAdmin: false,
      })
      return json(tokens())
    }) as unknown as typeof fetch
    const identity = hostIdentity()
    const api = new ClientServerApi('https://dsh.r2049.cn', new ServerCredentialStore(directory), fetchMock)

    await api.authorizeWithAccount(identity, 'client@example.com', 'correct horse battery staple')

    expect(JSON.parse(String(vi.mocked(fetchMock).mock.calls[1]?.[1]?.body))).toMatchObject({
      device: { deviceId: identity.deviceId, role: 'client' },
    })
    expect(vi.mocked(fetchMock).mock.calls[1]?.[1]?.headers).toMatchObject({ Authorization: 'Bearer web-account-token-value' })
  })
})

function oauthProvider(id: string) {
  return { id, displayName: id === 'github' ? 'GitHub' : id,
    startUrl: `/api/v1/auth/oauth/${id}/start`, qrStartUrl: `/api/v1/auth/oauth/qr/start?provider=${id}` }
}

function hostIdentity(): HostIdentity {
  const keys = generateKeyPair(new Uint8Array(32).fill(9))
  return {
    schemaVersion: 1,
    deviceId: '0198a2d0-0000-7000-8000-000000000001',
    name: 'Test Host',
    fingerprint: '0000 0000 0000',
    ...keys,
  }
}

interface TestTokens {
  accessToken: string
  accessTokenExpiresAt: number
  refreshToken: string
  refreshTokenExpiresAt: number
}

function tokens(overrides: Partial<TestTokens> = {}): TestTokens {
  return {
    accessToken: 'access-token-value',
    accessTokenExpiresAt: Date.now() + 600_000,
    refreshToken: 'refresh-token-value',
    refreshTokenExpiresAt: Date.now() + 86_400_000,
    ...overrides,
  }
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
}

function errorJson(code: string, message: string, status: number): Response {
  return new Response(JSON.stringify({
    error: { code, message, retryable: false },
  }), { status, headers: { 'content-type': 'application/json' } })
}

it('preserves credentials through gateway failures and recovers on the next attempt', async () => {
  await runScenarios([502, 503, 504, 429].map(status => ({
    name: `HTML gateway response ${status}`,
    run: async () => {
      const directory = await mkdtemp(join(tmpdir(), 'dsh-gateway-refresh-'))
      directories.push(directory)
      const identity = hostIdentity()
      const store = new ServerCredentialStore(directory)
      const initial = await store.save({ serverUrl: 'https://dsh.r2049.cn', deviceId: identity.deviceId,
        authorizationMethod: 'account', ...tokens({ accessTokenExpiresAt: Date.now() - 1 }) })
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(new Response('<html>gateway unavailable</html>', { status }))
        .mockResolvedValueOnce(json(tokens({ refreshToken: 'recovered-refresh-value' })))
      const api = new HostServerApi('https://dsh.r2049.cn', store, fetchMock)
      await expect(api.authenticate(identity)).rejects.toMatchObject({
        code: status === 429 ? 'RATE_LIMITED' : 'CONNECTION_FAILED', status,
        retryable: true, phase: 'credential_refresh', reason: 'invalid_json',
      })
      expect(await store.load('https://dsh.r2049.cn', identity.deviceId)).toEqual(initial)
      expect((await api.authenticate(identity)).refreshToken).toBe('recovered-refresh-value')
      const bodies = fetchMock.mock.calls.map(call => JSON.parse(call[1].body as string))
      expect(bodies.every(body => body.refreshToken === initial.refreshToken)).toBe(true)
    },
  })), cleanupApiDirectories)
})

it('does not treat a 503 authorization-shaped envelope as permanent authorization failure', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-busy-refresh-'))
  directories.push(directory)
  const identity = hostIdentity()
  const store = new ServerCredentialStore(directory)
  await store.save({ serverUrl: 'https://dsh.r2049.cn', deviceId: identity.deviceId,
    authorizationMethod: 'account', ...tokens({ accessTokenExpiresAt: Date.now() - 1 }) })
  const api = new HostServerApi('https://dsh.r2049.cn', store,
    vi.fn(async () => errorJson('AUTH_INVALID', 'server internal failure', 503)) as unknown as typeof fetch)
  await expect(api.authenticate(identity)).rejects.toMatchObject({
    code: 'CONNECTION_FAILED', retryable: true, status: 503, phase: 'credential_refresh', reason: 'http_error',
  })
})

it('uses newly saved credentials after a delayed refresh rejection without retrying the rejected token', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-late-refresh-'))
  directories.push(directory)
  const identity = hostIdentity()
  const store = new ServerCredentialStore(directory)
  const initial = await store.save({ serverUrl: 'https://dsh.r2049.cn', deviceId: identity.deviceId,
    authorizationMethod: 'account', ...tokens({ accessTokenExpiresAt: Date.now() - 1 }) })
  const newer = { ...initial, ...tokens({ accessToken: 'newer-access-token-value', refreshToken: 'newer-refresh-token-value' }) }
  const fetchMock = vi.fn(async () => {
    await store.save(newer)
    return errorJson('AUTH_INVALID', 'obsolete refresh token', 401)
  })
  const api = new HostServerApi('https://dsh.r2049.cn', store, fetchMock as unknown as typeof fetch)
  expect((await api.authenticate(identity)).refreshToken).toBe(newer.refreshToken)
  expect(fetchMock).toHaveBeenCalledTimes(1)
})

it('retries unstructured authorization responses but preserves explicit protocol rejections', async () => {
  const responses = [
    { name: 'rate limit with revoked code', status: 429, body: JSON.stringify({ error: { code: 'DEVICE_REVOKED', message: 'Retry later', retryable: false } }), limited: true },
    { name: 'HTML 401', status: 401, body: '<html>gateway challenge</html>', reason: 'invalid_json' },
    { name: 'empty 401', status: 401, body: '', reason: 'invalid_error_envelope' },
    { name: 'gateway JSON 401', status: 401, body: '{"detail":"gateway unavailable"}', reason: 'invalid_error_envelope' },
    { name: 'incomplete envelope', status: 401, body: '{"error":{"code":"AUTH_INVALID"}}', reason: 'invalid_error_envelope' },
    { name: 'null JSON', status: 401, body: 'null', reason: 'invalid_error_envelope' },
    { name: 'HTML 403', status: 403, body: '<html>gateway challenge</html>', reason: 'invalid_json' },
    { name: 'empty 403', status: 403, body: '', reason: 'invalid_error_envelope' },
    { name: 'protocol invalid token', status: 401, body: JSON.stringify({ error: { code: 'AUTH_INVALID', message: 'obsolete token', retryable: false } }), terminal: 'AUTH_INVALID' },
    { name: 'protocol revoked device', status: 403, body: JSON.stringify({ error: { code: 'DEVICE_REVOKED', message: 'revoked', retryable: false } }), terminal: 'DEVICE_REVOKED' },
  ]
  await runScenarios(responses.map(row => ({ name: row.name, run: async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-auth-envelope-'))
    directories.push(directory)
    const identity = hostIdentity()
    const store = new ServerCredentialStore(directory)
    const initial = await store.save({ serverUrl: 'https://dsh.r2049.cn', deviceId: identity.deviceId,
      authorizationMethod: 'account', ...tokens({ accessTokenExpiresAt: Date.now() - 1 }) })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(row.body, { status: row.status }))
      .mockResolvedValueOnce(json(tokens({ refreshToken: 'recovered-refresh-value' })))
    const api = new HostServerApi('https://dsh.r2049.cn', store, fetchMock)
    await expect(api.authenticate(identity)).rejects.toMatchObject({
      code: row.terminal ?? (row.limited ? 'RATE_LIMITED' : 'CONNECTION_FAILED'), retryable: row.terminal === undefined,
      status: row.status, phase: 'credential_refresh', reason: row.reason ?? 'http_error',
    })
    expect(await store.load('https://dsh.r2049.cn', identity.deviceId)).toEqual(initial)
    if (row.terminal === undefined) {
      expect((await api.authenticate(identity)).refreshToken).toBe('recovered-refresh-value')
      expect(fetchMock).toHaveBeenCalledTimes(2)
    } else expect(fetchMock).toHaveBeenCalledTimes(1)
  } })), cleanupApiDirectories)
})

function deferredSignal() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

it('clears authorization during a pending refresh response or disk write', apiCases(['refresh response', 'disk write'], async stage => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-clear-refresh-'))
  directories.push(directory)
  const identity = hostIdentity()
  const store = new ServerCredentialStore(directory)
  const url = 'https://dsh.r2049.cn'
  await store.save({ serverUrl: url, deviceId: identity.deviceId, authorizationMethod: 'account', ...tokens() })
  const started = deferredSignal()
  const resume = deferredSignal()
  async function pause() {
    started.resolve()
    await resume.promise
  }
  const save = store.save.bind(store)
  vi.spyOn(store, 'save').mockImplementation(async record => {
    if (stage === 'disk write') await pause()
    return save(record)
  })
  const api = new ClientServerApi(url, store, async () => {
    if (stage === 'refresh response') await pause()
    return json(tokens())
  })
  api.bindIdentity(identity)
  const refresh = expect(api.refreshCredentials('access-token-value')).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' })
  await started.promise
  const clearing = api.clearAuthorization()
  resume.resolve()
  await Promise.all([refresh, clearing])
  expect(await new ServerCredentialStore(directory).load(url, identity.deviceId)).toBeUndefined()
  expect(api.currentAuthorization()).toBeUndefined()
}))

it('discards outstanding policy reads on logout or identity change', apiCases(['logout', 'new identity'], async change => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-stale-policy-'))
  directories.push(directory)
  const store = new ServerCredentialStore(directory)
  const identity = hostIdentity()
  const url = 'https://dsh.r2049.cn'
  const previous = await store.save({ serverUrl: url, deviceId: identity.deviceId, authorizationMethod: 'account',
    pairingRestricted: true, ...tokens() })
  const api = new HostServerApi(url, store)
  api.bindIdentity(identity)
  const started = deferredSignal()
  const resume = deferredSignal()
  vi.spyOn(store, 'load').mockImplementationOnce(async () => {
    started.resolve()
    await resume.promise
    return previous
  })
  const loading = api.loadStoredPolicy()
  await started.promise
  if (change === 'logout') {
    await api.clearAuthorization()
  } else {
    api.bindIdentity({ ...identity, deviceId: 'other-device' })
    await api.loadStoredPolicy()
  }
  resume.resolve()
  await loading
  expect(api.pairingHostOnly()).toBe(false)
  expect(api.currentAuthorization()).toBeUndefined()
}))

describe('Host background authorization', () => {
  const rejections = ['credentials_missing', 'server_url_mismatch', 'device_id_mismatch', 'refresh_token_expired'] as const
  it('reports credential rejection at both entry points without registration', apiCases(rejections, async reason => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-host-auth-'))
    directories.push(directory)
    const identity = hostIdentity()
    const store = new ServerCredentialStore(directory)
    const serverUrl = 'https://dsh.r2049.cn'
    if (reason !== 'credentials_missing') {
      await store.save({
        serverUrl: reason === 'server_url_mismatch' ? 'https://other.example' : serverUrl,
        deviceId: reason === 'device_id_mismatch' ? 'other-device' : identity.deviceId,
        authorizationMethod: 'account',
        ...tokens({ accessTokenExpiresAt: Date.now() - 1, refreshTokenExpiresAt: Date.now() - 1 }),
      })
    }
    const fetchMock = vi.fn<typeof fetch>()
    const api = new HostServerApi(serverUrl, store, fetchMock)
    await expect(api.authenticate(identity)).rejects.toMatchObject({ code: 'ACCOUNT_AUTH_REQUIRED', phase: 'credential_lookup', reason })
    await expect(api.refreshCredentials('rejected')).rejects.toMatchObject({ code: 'ACCOUNT_AUTH_REQUIRED', phase: 'credential_refresh', reason })
    expect(fetchMock).not.toHaveBeenCalled()
  }))

  it('rotates a still-valid refresh token in its final ten seconds', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-host-auth-'))
    directories.push(directory)
    const identity = hostIdentity()
    const store = new ServerCredentialStore(directory)
    const serverUrl = 'https://dsh.r2049.cn'
    await store.save({ serverUrl, deviceId: identity.deviceId, authorizationMethod: 'account',
      ...tokens({ accessTokenExpiresAt: Date.now() - 1, refreshTokenExpiresAt: Date.now() + 10_000 }) })
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(json(tokens()))
    await new HostServerApi(serverUrl, store, fetchMock).authenticate(identity)
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([serverUrl + '/api/v1/auth/refresh'])
  })
})

it('keeps a new grant when the old control connection reports revocation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-stale-revocation-'))
  directories.push(directory)
  const store = new ServerCredentialStore(directory)
  const url = 'https://dsh.r2049.cn'
  const identity = hostIdentity()
  const old = await store.save({ serverUrl: url, deviceId: identity.deviceId, authorizationMethod: 'account', ...tokens() })
  const api = new HostServerApi(url, store)
  await api.authenticate(identity)
  const newer = await new ServerCredentialStore(directory).save({ ...old, ...tokens({
    accessToken: 'replacement-access-token', refreshToken: 'replacement-refresh-token',
  }) })
  await api.clearAuthorization(old)
  expect(await store.load(url, identity.deviceId)).toEqual(newer)
  expect(await api.authenticate(identity)).toEqual(newer)
  await api.clearAuthorization(newer)
  expect(await store.load(url, identity.deviceId)).toBeUndefined()
})

it('only enrolls an empty installer credential slot and fences concurrent authorization', async () => {
  await runScenarios(['before enrollment', 'during enrollment', 'empty slot'].map(change => ({
    name: change,
    run: async () => {
      const directory = await mkdtemp(join(tmpdir(), 'dsh-installer-grant-'))
      directories.push(directory)
      const store = new ServerCredentialStore(directory)
      const otherStore = new ServerCredentialStore(directory)
      const url = 'https://server.example'
      const identity = hostIdentity()
      // The installer's preliminary check has already observed an empty slot.
      await store.withRefreshLock(() => store.requireNoCredentials())
      const replacement = {
        serverUrl: url, deviceId: identity.deviceId, authorizationMethod: 'account' as const,
        account: 'new-account@example.com',
        ...tokens({ accessToken: 'replacement-access-token', refreshToken: 'replacement-refresh-token' }),
      }
      const saveReplacement = () => otherStore.withRefreshLock(() => otherStore.save(replacement))
      const fetcher = vi.fn(async () => {
        if (change === 'during enrollment') await saveReplacement()
        return json(tokens())
      })
      const api = new HostServerApi(url, store, fetcher)
      if (change === 'before enrollment') await saveReplacement()
      const pending = api.authorizeHostWithCode(identity, 'TEST-CODE', { requireMissingCredentials: true })
      if (change === 'empty slot') {
        await expect(pending).resolves.toEqual({ method: 'host_registration_code' })
        expect(await store.load(url, identity.deviceId)).toMatchObject({ authorizationMethod: 'host_registration_code' })
      } else {
        await expect(pending).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' })
        expect(await store.load(url, identity.deviceId)).toMatchObject(replacement)
      }
      expect(fetcher).toHaveBeenCalledTimes(change === 'before enrollment' ? 0 : 1)
    },
  })))
})

it('discards a registration code response after logout or identity switch', apiCases(['logout', 'logout from another instance', 'identity switch'], async change => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-stale-grant-'))
  directories.push(directory)
  const store = new ServerCredentialStore(directory)
  const url = 'https://dsh.r2049.cn'
  const identity = hostIdentity()
  const started = deferredSignal()
  const resume = deferredSignal()
  const api = new HostServerApi(url, store, async () => {
    started.resolve()
    await resume.promise
    return json(tokens())
  })
  const pending = api.authorizeHostWithCode(identity, 'TEST-CODE')
  await started.promise
  if (change === 'logout') await api.clearAuthorization()
  else if (change === 'logout from another instance') await new HostServerApi(url, new ServerCredentialStore(directory)).clearAuthorization()
  else api.bindIdentity({ ...identity, deviceId: 'replacement-host' })
  resume.resolve()
  await expect(pending).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' })
  expect(api.currentAuthorization()).toBeUndefined()
  expect(await store.load(url, identity.deviceId)).toBeUndefined()
}))

it('fences delayed registration after cross-instance refresh or identity replacement', apiCases(['refresh', 'identity replacement'], async change => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-registration-revision-'))
  directories.push(directory)
  const url = 'https://server.example'
  const ids = new IdentityStore({ directory })
  const identity = await ids.loadOrCreate('Host')
  const store = new ServerCredentialStore(directory)
  const initial = await store.save({ serverUrl: url, deviceId: identity.deviceId, authorizationMethod: 'owned_device', ...tokens() })
  const started = deferredSignal()
  const resume = deferredSignal()
  const first = new HostServerApi(url, store, async () => {
    started.resolve()
    await resume.promise
    return json(tokens())
  })
  const pending = first.authorizeOwnedRole(identity, 'source-device-access')
  await started.promise
  const other = new HostServerApi(url, new ServerCredentialStore(directory), async () => json(tokens({ refreshToken: 'replacement-refresh-token' })))
  const current = change === 'refresh' ? identity : await new IdentityStore({ directory }).reset('Host')
  other.bindIdentity(current)
  try {
    if (change === 'refresh') await other.refreshCredentials(initial.accessToken)
    else await other.authorizeHostWithCode(current, 'ABCD-EFGH')
  } finally { resume.resolve() }
  await expect(pending).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' })
  expect(await store.load(url, current.deviceId)).toMatchObject({ refreshToken: 'replacement-refresh-token' })
}))

it('distinguishes two successful saves even when the Server returns the identical token pair', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-reissued-pair-'))
  directories.push(directory)
  const url = 'https://server.example'
  const identity = hostIdentity()
  const pair = tokens()
  const store = new ServerCredentialStore(directory)
  const oldApi = new HostServerApi(url, store, async () => json(pair))
  await oldApi.authorizeOwnedRole(identity, 'source-device-access')
  const oldHello = await oldApi.authenticate()
  const currentApi = new HostServerApi(url, new ServerCredentialStore(directory), async () => json(pair))
  await currentApi.authorizeOwnedRole(identity, 'source-device-access')
  await oldApi.clearAuthorization(oldHello)
  expect(await store.load(url, identity.deviceId)).toMatchObject(pair)
  await currentApi.clearAuthorization(await currentApi.authenticate())
  expect(await store.load(url, identity.deviceId)).toBeUndefined()
})

it('authenticates a legacy credential without a generation file and clears a matching revocation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-legacy-revocation-'))
  directories.push(directory)
  const url = 'https://server.example'
  const identity = hostIdentity()
  const record = { schemaVersion: 1, serverUrl: url, deviceId: identity.deviceId, authorizationMethod: 'account', ...tokens() }
  await writeFile(join(directory, 'server-credentials.json'), JSON.stringify(record), { mode: 0o600 })
  const store = new ServerCredentialStore(directory)
  const fetcher = vi.fn<typeof fetch>()
  const api = new HostServerApi(url, store, fetcher)
  api.bindIdentity(identity)
  await api.loadStoredPolicy()
  const hello = await api.authenticate()
  expect(hello).toEqual(record)
  expect(await api.clearAuthorization(hello)).toBe(true)
  expect(await store.load(url, identity.deviceId)).toBeUndefined()
  expect(fetcher).not.toHaveBeenCalled()
})

it('distinguishes an expired stored Host authorization from a missing credential', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-expired-host-'))
  directories.push(directory)
  const identity = hostIdentity()
  const store = new ServerCredentialStore(directory)
  const api = new HostServerApi('https://server.example', store)
  api.bindIdentity(identity)
  await store.save({ serverUrl: api.baseUrl, deviceId: identity.deviceId, authorizationMethod: 'owned_device',
    ...tokens({ refreshTokenExpiresAt: Date.now() - 1 }) })
  expect(await api.hasStoredAuthorization()).toBe(true)
  expect(await api.hasUsableStoredAuthorization()).toBe(false)
})

it('refuses to register a stale identity after another runtime already replaced it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-old-account-recovery-'))
  directories.push(directory)
  const identities = new IdentityStore({ directory })
  const stale = await identities.loadOrCreate('Host')
  const replacement = await new IdentityStore({ directory }).reset('Host')
  const store = new ServerCredentialStore(directory)
  const url = 'https://server.example'
  const current = await store.save({ serverUrl: url, deviceId: replacement.deviceId, authorizationMethod: 'account', ...tokens() })
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(json({ token: 'web-account-token-value', account: 'user@example.com', expiresAt: Date.now() + 600_000, isAdmin: false }))
    .mockResolvedValueOnce(errorJson('DEVICE_REVOKED', 'device revoked', 403))
  const api = new HostServerApi(url, store, fetcher)
  await expect(api.authorizeWithAccount(stale, 'user@example.com', 'password', authorizationReset =>
    identities.reset('Host', { authorizationReset }))).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' })
  expect((await new IdentityStore({ directory }).loadExisting())?.deviceId).toBe(replacement.deviceId)
  expect(await store.load(url, replacement.deviceId)).toEqual(current)
  expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([url + '/api/v1/auth/login'])
})

it('keeps the Host grant boundary while refreshing the authorizing Client', apiCases(['unchanged', 'replaced'] as const, async state => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-owned-role-retry-'))
  directories.push(directory)
  const url = 'https://server.example'
  const identity = hostIdentity()
  const store = new ServerCredentialStore(directory)
  const newer = tokens({ refreshToken: 'independent-host-refresh' })
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(errorJson('TOKEN_EXPIRED', 'Client access token expired', 401))
    .mockResolvedValueOnce(json(tokens()))
  const api = new HostServerApi(url, store, fetcher)
  const refreshSource = vi.fn(async () => {
    if (state === 'replaced') await new ServerCredentialStore(directory).save({
      serverUrl: url, deviceId: identity.deviceId, authorizationMethod: 'account', ...newer,
    })
    return 'renewed-client-bearer'
  })
  const enrolling = api.authorizeOwnedRole(identity, 'old-client-bearer', 'owner@example.com', { refresh: refreshSource, assertCurrent: async () => {} })
  if (state === 'replaced') {
    await expect(enrolling).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' })
    expect(fetcher).toHaveBeenCalledOnce()
    expect(await store.load(url, identity.deviceId)).toMatchObject(newer)
  } else {
    await expect(enrolling).resolves.toMatchObject({ method: 'owned_device' })
    expect(fetcher.mock.calls[1]?.[1]?.headers).toMatchObject({ Authorization: 'Bearer renewed-client-bearer' })
  }
  expect(refreshSource).toHaveBeenCalledOnce()
}))

it('discards an account recovery when the runtime switches identity during the reset callback', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-recovery-identity-switch-'))
  directories.push(directory)
  const store = new ServerCredentialStore(directory)
  const url = 'https://server.example'
  const initial = hostIdentity()
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(json({ token: 'web-account-token-value', account: 'old@example.com', expiresAt: Date.now() + 600_000, isAdmin: false }))
    .mockResolvedValueOnce(errorJson('DEVICE_REVOKED', 'device revoked', 403))
    .mockResolvedValueOnce(json(tokens()))
  const api = new HostServerApi(url, store, fetcher)
  const pending = api.authorizeWithAccount(initial, 'old@example.com', 'password', async () => {
    api.bindIdentity({ ...initial, deviceId: 'current-identity' })
    return { ...initial, deviceId: 'stale-recovery-identity' }
  })
  await expect(pending).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' })
  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(await store.load(url, 'stale-recovery-identity')).toBeUndefined()
})

it('a delayed lookup or refresh cannot replace a newer grant in the runtime cache', apiCases(['lookup', 'refresh'], async stage => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-delayed-cache-'))
  directories.push(directory)
  const identity = hostIdentity()
  const store = new ServerCredentialStore(directory)
  const url = 'https://server.example'
  await store.save({ serverUrl: url, deviceId: identity.deviceId, authorizationMethod: 'account', ...tokens() })
  const fresh = tokens({ accessToken: 'newly-granted-access', refreshToken: 'newly-granted-refresh' })
  const api = new HostServerApi(url, store, async input => json(String(input).endsWith('/auth/refresh') ? tokens() : fresh))
  api.bindIdentity(identity)
  const unlock = store.withRefreshLock.bind(store)
  const ready = deferredSignal()
  const resume = deferredSignal()
  vi.spyOn(store, 'withRefreshLock').mockImplementationOnce(async operation => {
    const result = await unlock(operation)
    ready.resolve()
    await resume.promise
    return result
  })
  const pending = stage === 'lookup' ? api.authenticate() : api.refreshCredentials('access-token-value')
  await ready.promise
  try { await api.authorizeOwnedRole(identity, 'client-bearer-token') } finally { resume.resolve() }
  await pending
  expect(await api.authenticate()).toMatchObject(fresh)
}))

it('binds Agent invites to the authenticated role and filters account-wide grants by device and expiry', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-share-api-'))
  directories.push(directory)
  const store = new ServerCredentialStore(directory)
  const serverUrl = 'https://test.example'
  const host = hostIdentity()
  const client = { ...hostIdentity(), deviceId: '0198a2d0-0000-7000-8000-000000000002' }
  const grant = { grantId: 'grant', hostDeviceId: host.deviceId, hostName: 'Host', hostIdentityKey: host.publicKey,
    clientDeviceId: client.deviceId, clientName: 'Client', createdAt: Date.now(), expiresAt: Date.now() + 60000 }
  const invite = { code: 'opaque', expiresAt: Date.now() + 60000 }
  const request = vi.fn<typeof fetch>()
  const owner = new HostServerApi(serverUrl, store, request)
  const receiver = new ClientServerApi(serverUrl, store, request)
  owner.bindIdentity(host)
  receiver.bindIdentity(client)
  for (const [api, identity] of [[owner, host], [receiver, client]] as const) {
    vi.spyOn(api, 'authenticate').mockResolvedValue({ schemaVersion: 1, serverUrl, deviceId: identity.deviceId,
      authorizationMethod: 'account', ...tokens() })
  }
  const prefix = serverUrl + '/api/v1/agent-shares/'
  request.mockResolvedValueOnce(json(invite)).mockResolvedValueOnce(json(grant))
  await expect(owner.createAgentShareInvite()).resolves.toEqual(invite)
  await expect(receiver.acceptAgentShareInvite(invite.code)).resolves.toEqual(grant)
  expect(request).toHaveBeenNthCalledWith(1, prefix + 'invites', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ hostDeviceId: host.deviceId }), redirect: 'error',
  }))
  expect(request).toHaveBeenNthCalledWith(2, prefix + 'invites/accept', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ code: invite.code, clientDeviceId: client.deviceId }), redirect: 'error',
  }))
  await expect(receiver.createAgentShareInvite()).rejects.toThrow()
  await expect(owner.acceptAgentShareInvite(invite.code)).rejects.toThrow()
  expect(request).toHaveBeenCalledTimes(2)
  request.mockResolvedValueOnce(json({ items: [grant, { ...grant, clientDeviceId: 'other' }, { ...grant, expiresAt: 1 }] }))
    .mockResolvedValueOnce(json({ items: [grant, { ...grant, hostDeviceId: 'other' }] }))
  await expect(receiver.agentShares()).resolves.toEqual([grant])
  await expect(owner.agentShares()).resolves.toEqual([grant])
  expect(request.mock.calls.slice(2).map(call => call[0])).toEqual([prefix + 'received', prefix + 'created'])
  await runScenarios(['AGENT_SHARE_LIMIT', 'AGENT_SHARE_EXISTS', 'AGENT_SHARE_FORBIDDEN', 'TOKEN_EXPIRED'].map(code => ({
    name: code, run: async () => {
      request.mockClear().mockResolvedValueOnce(json({ error: { code, message: 'Denied', retryable: false } },
        code === 'TOKEN_EXPIRED' ? 401 : 409))
      await expect(receiver.acceptAgentShareInvite(invite.code)).rejects.toMatchObject({ code })
      expect(request).toHaveBeenCalledOnce()
    },
  })))
})
