import { describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { RemoteServerApi } from '../src/services/api'
import { AccountRequiredError, ServerSessionManager } from '../src/services/server-session-manager'
import type { DeviceCredentials, DeviceIdentity } from '../src/types'

const identity: DeviceIdentity = {
  deviceId: '0198abc0-1234-7abc-8123-123456789abc',
  name: 'Pixel',
  platform: 'android',
  publicKey: 'A'.repeat(43),
  privateKey: 'B'.repeat(43),
}

function storedCredentials(overrides: Partial<DeviceCredentials> = {}): DeviceCredentials {
  return {
    serverUrl: 'https://remote.example.com',
    deviceId: identity.deviceId,
    authorizationMethod: 'account',
    account: 'user@example.com',
    accessToken: 'expired-access-token',
    accessTokenExpiresAt: Date.now() - 1,
    refreshToken: 'current-refresh-token',
    refreshTokenExpiresAt: Date.now() + 120_000,
    ...overrides,
  }
}

describe('Server credential session', () => {
  it('single-flights refresh token rotation and atomically saves the replacement', async () => {
    const save = vi.fn(async (_credentials: DeviceCredentials) => {})
    const persistence = { load: vi.fn(async () => storedCredentials()), save }
    const fetchImplementation = vi.fn<typeof fetch>(async input => {
      expect(String(input)).toContain('/api/v1/auth/refresh')
      await Promise.resolve()
      return jsonResponse({
        accessToken: 'replacement-access-token',
        accessTokenExpiresAt: Date.now() + 60_000,
        refreshToken: 'replacement-refresh-token',
        refreshTokenExpiresAt: Date.now() + 120_000,
      })
    })
    const manager = new ServerSessionManager(
      persistence,
      (baseUrl, accessToken) => new RemoteServerApi(baseUrl, accessToken, fetchImplementation),
    )

    const [first, second] = await Promise.all([
      manager.authenticate('https://remote.example.com', identity),
      manager.authenticate('https://remote.example.com', identity),
    ])

    expect(fetchImplementation).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledTimes(1)
    expect(first.credentials.accessToken).toBe('replacement-access-token')
    expect(second.credentials).toEqual(first.credentials)
  })

  it('requires a fresh account login when the refresh credential has expired', async () => {
    const expired = storedCredentials({ refreshTokenExpiresAt: Date.now() - 1 })
    const manager = new ServerSessionManager(
      { load: async () => expired, save: async () => {} },
      (baseUrl, accessToken) => new RemoteServerApi(baseUrl, accessToken),
    )
    await expect(manager.authenticate('https://remote.example.com', identity))
      .rejects.toBeInstanceOf(AccountRequiredError)
  })

  it('logs in with the account and registers the client device, storing only device tokens', async () => {
    const save = vi.fn(async (_credentials: DeviceCredentials) => {})
    const fetchImplementation = vi.fn<typeof fetch>(async input => {
      const url = String(input)
      if (url.endsWith('/api/v1/auth/login')) {
        return jsonResponse({
          token: 'account-jwt-token-123456',
          expiresAt: Date.now() + 60_000,
          account: 'user@example.com',
          profile: {},
          isAdmin: false,
        })
      }
      expect(url).toContain('/api/v1/devices/register')
      return jsonResponse({
        accessToken: 'registered-access-token',
        accessTokenExpiresAt: Date.now() + 60_000,
        refreshToken: 'registered-refresh-token',
        refreshTokenExpiresAt: Date.now() + 120_000,
      })
    })
    const manager = new ServerSessionManager(
      { load: async () => undefined, save },
      (baseUrl, accessToken) => new RemoteServerApi(baseUrl, accessToken, fetchImplementation),
    )
    const result = await manager.authenticateWithAccount(
      'https://remote.example.com',
      identity,
      'user@example.com',
      'secret',
    )
    expect(result.credentials).toMatchObject({
      serverUrl: 'https://remote.example.com',
      deviceId: identity.deviceId,
      authorizationMethod: 'account',
      account: 'user@example.com',
      accessToken: 'registered-access-token',
    })
    expect(save).toHaveBeenCalledTimes(1)
    const saved = save.mock.calls[0]?.[0] as DeviceCredentials
    expect(saved.account).toBe('user@example.com')
    expect(saved).not.toHaveProperty('accountToken')
  })

  it('registers a new iOS identity only after the server explicitly rejects the old registration', async () => {
    const oldIdentity: DeviceIdentity = { ...identity, name: 'iPhone', platform: 'ios' }
    const nextIdentity: DeviceIdentity = {
      ...oldIdentity,
      deviceId: '0198abc0-1234-7abc-8123-123456789abd',
      publicKey: 'E'.repeat(43),
    }
    await runScenarios([
      { name: 'other account or legacy owner', status: 403, body: { error: { code: 'DEVICE_OWNERSHIP_REQUIRED' } }, recover: true },
      { name: 'revoked identity', status: 401, body: { error: { code: 'DEVICE_REVOKED' } }, recover: true },
      { name: 'uncoded conflict', status: 409, body: {}, recover: false, code: 'INVALID_MESSAGE' },
      { name: 'pairing required', status: 403, body: { error: { code: 'PAIRING_REQUIRED' } }, recover: false, code: 'PAIRING_REQUIRED' },
      { name: 'account token rejected', status: 401, body: { error: { code: 'AUTH_INVALID' } }, recover: false, code: 'AUTH_INVALID' },
      { name: 'retryable server error', status: 503, body: { error: { code: 'DEVICE_OWNERSHIP_REQUIRED' } }, recover: false, code: 'DEVICE_OWNERSHIP_REQUIRED' },
      { name: 'new registration rejected', status: 403, body: { error: { code: 'DEVICE_OWNERSHIP_REQUIRED' } }, recover: true, code: 'DEVICE_OWNERSHIP_REQUIRED' },
    ].map(scenario => ({ name: scenario.name, run: async () => {
      const baseUrl = 'https://remote.example.com'
      const account = 'user@example.com'
      const accountToken = 'account-jwt-token-123456'
      const posted: Array<{ deviceId: string; identityKey: string; platform: string }> = []
      const recoverIdentity = vi.fn(async () => nextIdentity)
      const save = vi.fn(async (_credentials: DeviceCredentials) => {})
      const fetchImplementation = vi.fn<typeof fetch>(async (input, init) => {
        expect(input).toBe(`${baseUrl}/api/v1/devices/register`)
        expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${accountToken}`)
        posted.push(JSON.parse(init?.body as string).device)
        if (posted.length === 1 || scenario.code !== undefined) return jsonResponse(scenario.body, scenario.status)
        return jsonResponse({
          accessToken: 'registered-access-token', accessTokenExpiresAt: Date.now() + 60_000,
          refreshToken: 'registered-refresh-token', refreshTokenExpiresAt: Date.now() + 120_000,
        })
      })
      const manager = new ServerSessionManager(
        { load: async () => undefined, save },
        (url, accessToken) => new RemoteServerApi(url, accessToken, fetchImplementation),
      )
      const registration = manager.registerWithAccountToken(baseUrl, oldIdentity, accountToken, account, recoverIdentity)
      if (scenario.code === undefined) {
        await expect(registration).resolves.toMatchObject({ credentials: { deviceId: nextIdentity.deviceId, account } })
        expect(save).toHaveBeenCalledTimes(1)
        expect(save).toHaveBeenCalledWith(expect.objectContaining({ deviceId: nextIdentity.deviceId }))
      } else {
        await expect(registration).rejects.toMatchObject({ code: scenario.code })
        expect(save).not.toHaveBeenCalled()
      }
      const identities = scenario.recover ? [oldIdentity, nextIdentity] : [oldIdentity]
      expect(posted).toMatchObject(identities.map(device => ({
        deviceId: device.deviceId, identityKey: device.publicKey, platform: 'ios',
      })))
      expect(recoverIdentity).toHaveBeenCalledTimes(scenario.recover ? 1 : 0)
    } })))
  })
})

describe('ServerSessionManager concurrency guards', () => {
  it('never restores a previous server credential after replacement or local removal', async () => {
    await runScenarios(['replace', 'clear'].map(action => ({ name: action, run: async () => {
      const previous = storedCredentials()
      let stored: DeviceCredentials | undefined = previous
      const started = createDeferred<void>()
      const refresh = createDeferred<DeviceCredentials>()
      const save = vi.fn(async (credentials: DeviceCredentials) => { stored = credentials })
      const manager = new ServerSessionManager({
        load: async (url, id) => stored?.serverUrl === url && stored.deviceId === id ? stored : undefined,
        save,
      }, url => {
        const api = new RemoteServerApi(url)
        api.refreshToken = () => { started.resolve(); return refresh.promise }
        api.registerDevice = async () => ({
          accessToken: 'new-access', refreshToken: 'new-refresh',
          accessTokenExpiresAt: Date.now() + 120_000, refreshTokenExpiresAt: Date.now() + 240_000,
        })
        return api
      })
      const pending = manager.authenticate(previous.serverUrl, identity)
      await started.promise
      if (action === 'replace') {
        await manager.registerWithAccountToken('https://next.example.com', identity, 'login', 'next@example.com')
      } else {
        await manager.clearCredentials(async () => { stored = undefined })
      }
      const expected = stored
      refresh.resolve(storedCredentials({ accessToken: 'stale-response' }))
      const outcome = await pending.catch((error: unknown) => error)
      expect(stored).toBe(expected)
      expect(save).toHaveBeenCalledTimes(action === 'replace' ? 1 : 0)
      expect(outcome).toMatchObject({ name: 'AbortError' })
    } })))
  })

  it('isolates authenticateWithAccount from a concurrent failing or pending authenticate refresh', async () => {
    const baseUrl = 'https://remote.example.com'
    const refreshStarted = createDeferred<void>()
    const refreshGate = createDeferred<Response>()
    let stored: DeviceCredentials | undefined = storedCredentials()
    const save = vi.fn(async (credentials: DeviceCredentials) => {
      stored = credentials
    })
    const load = vi.fn(async (serverUrl: string, deviceId: string) =>
      stored?.serverUrl === serverUrl && stored.deviceId === deviceId ? stored : undefined,
    )
    const calledUrls: string[] = []
    const fetchImplementation = vi.fn<typeof fetch>(async input => {
      const url = String(input)
      calledUrls.push(url)
      if (url.endsWith('/api/v1/auth/refresh')) {
        refreshStarted.resolve()
        return refreshGate.promise
      }
      if (url.endsWith('/api/v1/auth/login')) {
        return jsonResponse({
          token: 'account-jwt-token-123456',
          expiresAt: Date.now() + 60_000,
          account: 'new-user@example.com',
          profile: {},
          isAdmin: false,
        })
      }
      if (url.endsWith('/api/v1/devices/register')) {
        return jsonResponse({
          accessToken: 'explicit-login-access-token',
          accessTokenExpiresAt: Date.now() + 60_000,
          refreshToken: 'explicit-login-refresh-token',
          refreshTokenExpiresAt: Date.now() + 120_000,
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    const manager = new ServerSessionManager(
      { load, save },
      (url, accessToken) => new RemoteServerApi(url, accessToken, fetchImplementation),
    )

    const refreshPromise = manager.authenticate(baseUrl, identity)
    await refreshStarted.promise

    const loginPromise = manager.authenticateWithAccount(baseUrl, identity, 'new-user@example.com', 'secret')
    const loginResult = await loginPromise

    expect(calledUrls).toContain(`${baseUrl}/api/v1/auth/login`)
    expect(calledUrls).toContain(`${baseUrl}/api/v1/devices/register`)
    expect(loginResult.credentials).toMatchObject({
      account: 'new-user@example.com',
      accessToken: 'explicit-login-access-token',
      refreshToken: 'explicit-login-refresh-token',
    })

    refreshGate.resolve(jsonResponse({ error: { code: 'AUTH_INVALID', message: 'revoked' } }, 401))
    await expect(refreshPromise).rejects.toMatchObject({ code: 'AUTH_INVALID' })
    expect(stored?.accessToken).toBe('explicit-login-access-token')
  })

  it('does not let authenticate inherit a concurrent authenticateWithAccount promise', async () => {
    const baseUrl = 'https://remote.example.com'
    const loginStarted = createDeferred<void>()
    const loginGate = createDeferred<Response>()
    const validCreds = storedCredentials({
      accessToken: 'existing-valid-access-token',
      accessTokenExpiresAt: Date.now() + 120_000,
    })
    let stored: DeviceCredentials | undefined = validCreds
    const fetchImplementation = vi.fn<typeof fetch>(async input => {
      const url = String(input)
      if (url.endsWith('/api/v1/auth/login')) {
        loginStarted.resolve()
        return loginGate.promise
      }
      if (url.endsWith('/api/v1/devices/register')) {
        return jsonResponse({
          accessToken: 'fresh-login-access-token',
          accessTokenExpiresAt: Date.now() + 120_000,
          refreshToken: 'fresh-login-refresh-token',
          refreshTokenExpiresAt: Date.now() + 240_000,
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    const manager = new ServerSessionManager(
      {
        load: async (serverUrl, deviceId) =>
          stored?.serverUrl === serverUrl && stored.deviceId === deviceId ? stored : undefined,
        save: async credentials => {
          stored = credentials
        },
      },
      (url, accessToken) => new RemoteServerApi(url, accessToken, fetchImplementation),
    )

    const loginPromise = manager.authenticateWithAccount(baseUrl, identity, 'user@example.com', 'secret')
    await loginStarted.promise

    const authResult = await manager.authenticate(baseUrl, identity)
    expect(authResult.credentials.accessToken).toBe('existing-valid-access-token')

    loginGate.resolve(jsonResponse({
      token: 'account-jwt-token-123456',
      expiresAt: Date.now() + 60_000,
      account: 'user@example.com',
      profile: {},
      isAdmin: false,
    }))
    const loginResult = await loginPromise
    expect(loginResult.credentials.accessToken).toBe('fresh-login-access-token')
  })

  it('skips stale refresh save and returns fresher persisted credentials when registerWithAccountToken completes first (same identity)', async () => {
    const baseUrl = 'https://remote.example.com'
    const refreshStarted = createDeferred<void>()
    const refreshGate = createDeferred<Response>()
    let stored: DeviceCredentials | undefined = storedCredentials()
    const save = vi.fn(async (credentials: DeviceCredentials) => {
      stored = credentials
    })
    const load = vi.fn(async (serverUrl: string, deviceId: string) =>
      stored?.serverUrl === serverUrl && stored.deviceId === deviceId ? stored : undefined,
    )
    const issuedTokens: Array<string | undefined> = []
    const fetchImplementation = vi.fn<typeof fetch>(async input => {
      const url = String(input)
      if (url.endsWith('/api/v1/auth/refresh')) {
        refreshStarted.resolve()
        return refreshGate.promise
      }
      if (url.endsWith('/api/v1/devices/register')) {
        return jsonResponse({
          accessToken: 'newly-registered-access-token',
          accessTokenExpiresAt: Date.now() + 120_000,
          refreshToken: 'newly-registered-refresh-token',
          refreshTokenExpiresAt: Date.now() + 240_000,
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    const manager = new ServerSessionManager(
      { load, save },
      (url, accessToken) => {
        issuedTokens.push(accessToken)
        return new RemoteServerApi(url, accessToken, fetchImplementation)
      },
    )

    const slowRefresh = manager.authenticate(baseUrl, identity)
    await refreshStarted.promise

    const registered = await manager.registerWithAccountToken(
      baseUrl,
      identity,
      'account-jwt-token-123456',
      'fresh@example.com',
    )
    expect(registered.credentials.accessToken).toBe('newly-registered-access-token')
    expect(save).toHaveBeenCalledTimes(1)

    // Subsequent authenticate() should not attach to the evicted stale refresh promise.
    const postRegisterAuth = await manager.authenticate(baseUrl, identity)
    expect(postRegisterAuth.credentials.accessToken).toBe('newly-registered-access-token')

    refreshGate.resolve(jsonResponse({
      accessToken: 'stale-refreshed-access-token',
      accessTokenExpiresAt: Date.now() + 60_000,
      refreshToken: 'stale-refreshed-refresh-token',
      refreshTokenExpiresAt: Date.now() + 120_000,
    }))
    const refreshResult = await slowRefresh

    expect(save).toHaveBeenCalledTimes(1)
    expect(stored).toMatchObject({
      account: 'fresh@example.com',
      accessToken: 'newly-registered-access-token',
      refreshToken: 'newly-registered-refresh-token',
    })
    expect(refreshResult.credentials).toEqual(registered.credentials)
    expect(issuedTokens.at(-1)).toBe('newly-registered-access-token')
  })

  it('does not overwrite newly registered credentials when registerWithAccountToken switches identity via recoverIdentity', async () => {
    const baseUrl = 'https://remote.example.com'
    const oldIdentity: DeviceIdentity = { ...identity, name: 'iPhone', platform: 'ios' }
    const nextIdentity: DeviceIdentity = {
      ...oldIdentity,
      deviceId: '0198abc0-1234-7abc-8123-123456789abd',
      publicKey: 'E'.repeat(43),
    }
    const refreshStarted = createDeferred<void>()
    const refreshGate = createDeferred<Response>()
    let stored: DeviceCredentials | undefined = storedCredentials({ deviceId: oldIdentity.deviceId })
    const save = vi.fn(async (credentials: DeviceCredentials) => {
      stored = credentials
    })
    const load = vi.fn(async (serverUrl: string, deviceId: string) =>
      stored?.serverUrl === serverUrl && stored.deviceId === deviceId ? stored : undefined,
    )
    let registerAttempt = 0
    const fetchImplementation = vi.fn<typeof fetch>(async input => {
      const url = String(input)
      if (url.endsWith('/api/v1/auth/refresh')) {
        refreshStarted.resolve()
        return refreshGate.promise
      }
      if (url.endsWith('/api/v1/devices/register')) {
        registerAttempt += 1
        if (registerAttempt === 1) {
          return jsonResponse({ error: { code: 'DEVICE_REVOKED' } }, 401)
        }
        return jsonResponse({
          accessToken: 'recovered-identity-access-token',
          accessTokenExpiresAt: Date.now() + 120_000,
          refreshToken: 'recovered-identity-refresh-token',
          refreshTokenExpiresAt: Date.now() + 240_000,
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    const manager = new ServerSessionManager(
      { load, save },
      (url, accessToken) => new RemoteServerApi(url, accessToken, fetchImplementation),
    )

    const slowRefresh = manager.authenticate(baseUrl, oldIdentity)
    await refreshStarted.promise

    const registered = await manager.registerWithAccountToken(
      baseUrl,
      oldIdentity,
      'account-jwt-token-123456',
      'recovered@example.com',
      async () => nextIdentity,
    )
    expect(registered.credentials).toMatchObject({
      deviceId: nextIdentity.deviceId,
      accessToken: 'recovered-identity-access-token',
    })
    expect(save).toHaveBeenCalledTimes(1)

    refreshGate.resolve(jsonResponse({
      accessToken: 'stale-old-identity-access-token',
      accessTokenExpiresAt: Date.now() + 60_000,
      refreshToken: 'stale-old-identity-refresh-token',
      refreshTokenExpiresAt: Date.now() + 120_000,
    }))
    await expect(slowRefresh).rejects.toMatchObject({ name: 'AbortError' })

    expect(save).toHaveBeenCalledTimes(1)
    expect(stored).toMatchObject({
      deviceId: nextIdentity.deviceId,
      account: 'recovered@example.com',
      accessToken: 'recovered-identity-access-token',
      refreshToken: 'recovered-identity-refresh-token',
    })
  })

  it('waits for an in-flight async registration save before a new authenticate call loads credentials', async () => {
    const baseUrl = 'https://remote.example.com'
    const saveStarted = createDeferred<void>()
    const saveGate = createDeferred<void>()
    let stored: DeviceCredentials | undefined = storedCredentials()
    const save = vi.fn(async (credentials: DeviceCredentials) => {
      saveStarted.resolve()
      await saveGate.promise
      stored = credentials
    })
    const load = vi.fn(async (serverUrl: string, deviceId: string) =>
      stored?.serverUrl === serverUrl && stored.deviceId === deviceId ? stored : undefined,
    )
    const fetchImplementation = vi.fn<typeof fetch>(async input => {
      const url = String(input)
      if (url.endsWith('/api/v1/devices/register')) {
        return jsonResponse({
          accessToken: 'newly-registered-access-token',
          accessTokenExpiresAt: Date.now() + 120_000,
          refreshToken: 'newly-registered-refresh-token',
          refreshTokenExpiresAt: Date.now() + 240_000,
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    const manager = new ServerSessionManager(
      { load, save },
      (url, accessToken) => new RemoteServerApi(url, accessToken, fetchImplementation),
    )

    const registerPromise = manager.registerWithAccountToken(
      baseUrl,
      identity,
      'account-jwt-token-123456',
      'fresh@example.com',
    )
    await saveStarted.promise

    // While registerWithAccountToken's async save is still pending (storage still has expired creds),
    // a new authenticate() must wait for the save instead of loading expired creds and refreshing.
    const authPromise = manager.authenticate(baseUrl, identity)
    expect(load).not.toHaveBeenCalled()

    saveGate.resolve()
    const [registered, authResult] = await Promise.all([registerPromise, authPromise])

    expect(save).toHaveBeenCalledTimes(1)
    expect(load).toHaveBeenCalledTimes(1)
    expect(fetchImplementation).toHaveBeenCalledTimes(1)
    expect(stored).toEqual(registered.credentials)
    expect(authResult.credentials).toEqual(registered.credentials)
  })

  it('waits for an in-flight async registration save before an in-flight refresh reloads credentials', async () => {
    const baseUrl = 'https://remote.example.com'
    const refreshStarted = createDeferred<void>()
    const refreshTokensGate = createDeferred<Pick<DeviceCredentials, 'accessToken' | 'accessTokenExpiresAt' | 'refreshToken' | 'refreshTokenExpiresAt'>>()
    const registerSaveStarted = createDeferred<void>()
    const registerSaveGate = createDeferred<void>()
    let stored: DeviceCredentials | undefined = storedCredentials()
    const save = vi.fn(async (credentials: DeviceCredentials) => {
      registerSaveStarted.resolve()
      await registerSaveGate.promise
      stored = credentials
    })
    const load = vi.fn(async (serverUrl: string, deviceId: string) =>
      stored?.serverUrl === serverUrl && stored.deviceId === deviceId ? stored : undefined,
    )
    const issuedTokens: Array<string | undefined> = []
    const fetchImplementation = vi.fn<typeof fetch>(async input => {
      const url = String(input)
      if (url.endsWith('/api/v1/devices/register')) {
        return jsonResponse({
          accessToken: 'newly-registered-access-token',
          accessTokenExpiresAt: Date.now() + 120_000,
          refreshToken: 'newly-registered-refresh-token',
          refreshTokenExpiresAt: Date.now() + 240_000,
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    const manager = new ServerSessionManager(
      { load, save },
      (url, accessToken) => {
        issuedTokens.push(accessToken)
        const api = new RemoteServerApi(url, accessToken, fetchImplementation)
        api.refreshToken = () => {
          refreshStarted.resolve()
          return refreshTokensGate.promise
        }
        return api
      },
    )

    const slowRefresh = manager.authenticate(baseUrl, identity)
    await refreshStarted.promise
    expect(load).toHaveBeenCalledTimes(1)

    const registerPromise = manager.registerWithAccountToken(
      baseUrl,
      identity,
      'account-jwt-token-123456',
      'fresh@example.com',
    )
    await registerSaveStarted.promise

    // Refresh resolves while registration's async save is still pending (storage still holds expired creds).
    refreshTokensGate.resolve({
      accessToken: 'stale-refreshed-access-token',
      accessTokenExpiresAt: Date.now() + 60_000,
      refreshToken: 'stale-refreshed-refresh-token',
      refreshTokenExpiresAt: Date.now() + 120_000,
    })
    await refreshTokensGate.promise

    // Reload must wait for the in-flight registration save to finish before reading storage.
    expect(load).toHaveBeenCalledTimes(1)

    registerSaveGate.resolve()
    const [registered, refreshResult] = await Promise.all([registerPromise, slowRefresh])

    expect(save).toHaveBeenCalledTimes(1)
    expect(load).toHaveBeenCalledTimes(2)
    expect(stored).toEqual(registered.credentials)
    expect(refreshResult.credentials).toEqual(registered.credentials)
    expect(issuedTokens.at(-1)).toBe('newly-registered-access-token')
  })

  it('serializes registration save after an already-started slow async refresh save so new credentials win', async () => {
    const baseUrl = 'https://remote.example.com'
    const refreshSaveStarted = createDeferred<void>()
    const refreshSaveGate = createDeferred<void>()
    const registerStarted = createDeferred<void>()
    const registerTokensGate = createDeferred<Pick<DeviceCredentials, 'accessToken' | 'accessTokenExpiresAt' | 'refreshToken' | 'refreshTokenExpiresAt'>>()
    let stored: DeviceCredentials | undefined = storedCredentials()
    const savedTokens: string[] = []
    const save = vi.fn(async (credentials: DeviceCredentials) => {
      savedTokens.push(credentials.accessToken)
      if (credentials.accessToken === 'stale-refreshed-access-token') {
        refreshSaveStarted.resolve()
        await refreshSaveGate.promise
      }
      stored = credentials
    })
    const load = vi.fn(async (serverUrl: string, deviceId: string) =>
      stored?.serverUrl === serverUrl && stored.deviceId === deviceId ? stored : undefined,
    )
    const fetchImplementation = vi.fn<typeof fetch>(async input => {
      const url = String(input)
      if (url.endsWith('/api/v1/auth/refresh')) {
        return jsonResponse({
          accessToken: 'stale-refreshed-access-token',
          accessTokenExpiresAt: Date.now() + 60_000,
          refreshToken: 'stale-refreshed-refresh-token',
          refreshTokenExpiresAt: Date.now() + 120_000,
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    const manager = new ServerSessionManager(
      { load, save },
      (url, accessToken) => {
        const api = new RemoteServerApi(url, accessToken, fetchImplementation)
        api.registerDevice = () => {
          registerStarted.resolve()
          return registerTokensGate.promise
        }
        return api
      },
    )

    const slowRefresh = manager.authenticate(baseUrl, identity)
    await refreshSaveStarted.promise

    const registerPromise = manager.registerWithAccountToken(
      baseUrl,
      identity,
      'account-jwt-token-123456',
      'fresh@example.com',
    )
    await registerStarted.promise

    registerTokensGate.resolve({
      accessToken: 'newly-registered-access-token',
      accessTokenExpiresAt: Date.now() + 120_000,
      refreshToken: 'newly-registered-refresh-token',
      refreshTokenExpiresAt: Date.now() + 240_000,
    })
    await registerTokensGate.promise

    // Registration save must wait for the in-flight slow refresh save instead of racing out of order.
    expect(save).toHaveBeenCalledTimes(1)

    refreshSaveGate.resolve()
    const [refreshResult, registered] = await Promise.all([slowRefresh, registerPromise])

    expect(refreshResult.credentials.accessToken).toBe('stale-refreshed-access-token')
    expect(savedTokens).toEqual([
      'stale-refreshed-access-token',
      'newly-registered-access-token',
    ])
    expect(stored).toEqual(registered.credentials)
  })
})

function createDeferred<T>(): {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
} {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}
