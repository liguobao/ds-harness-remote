import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { EventEmitter } from 'node:events'
import { readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defaultPrompt, runCli } from '../src/cli.js'
import { IdentityStore, serverStorageDirectory } from '../src/identity-store.js'
import { HostServerApi } from '../src/server-api.js'
import { ServerCredentialStore } from '../src/server-credentials.js'

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, rename: vi.fn(actual.rename) }
})

const directories: string[] = []

afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

describe('Remote CLI', () => {
  it('automatically migrates storage before normal CLI commands without an extra migration step', async () => {
    const dshHome = join(tmpdir(), `ds-harness-remote-cli-migration-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const legacy = join(dshHome, 'remote')
    const original = await new IdentityStore({ directory: legacy }).loadOrCreate('Legacy Host')
    const output = writer()
    const errors = writer()
    const dependencies = {
      env: { DSH_HOME: dshHome, DSH_REMOTE_DEVICE_NAME: 'Legacy Host' },
      stdout: output,
      stderr: errors,
      createHostApi: () => ({
        oauthProviders: vi.fn(async () => []),
        startOAuthQrLogin: vi.fn(),
        pollOAuthQrLogin: vi.fn(),
        bindIdentity: vi.fn(),
        revokeCurrentDevice: vi.fn(),
        authorizeHostWithCode: vi.fn(),
        reauthorizeWithAccount: vi.fn(),
        reauthorizeWithOAuthQr: vi.fn(),
      }),
    }
    expect(await runCli(['login', 'list'], dependencies)).toBe(0)
    expect(errors.text).toBe('')
    expect(await runCli(['login', 'list'], dependencies)).toBe(0)
    expect((await readFile(join(dshHome, 'ds-harness-remote', 'device.key'), 'utf8')).trim()).toBe(original.privateKey)
    await expect(stat(legacy)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(output.text).not.toContain(original.privateKey)
  })

  it('routes CLI authentication and local identities by the configured origin without falling back on invalid input', async () => {
    const home = join(tmpdir(), `ds-harness-remote-cli-origin-${crypto.randomUUID()}`)
    directories.push(home)
    const origin = 'https://login.example.net:9443'
    const env = { DSH_HOME: home, DSH_REMOTE_SERVER: origin + '/' }
    const fetcher = vi.fn(async () => json({ items: [] }))
    const dependencies = {
      env, stdout: writer(), stderr: writer(),
      createHostApi: (server: string, store: ServerCredentialStore) => new HostServerApi(server, store, fetcher),
    }
    expect(await runCli(['login', 'list'], dependencies)).toBe(0)
    expect(fetcher).toHaveBeenCalledWith(origin + '/api/v1/auth/oauth/providers', expect.anything())
    const root = join(home, 'ds-harness-remote')
    const device = (server: string) => join(serverStorageDirectory(root, server, 'host'), 'device.json')
    const before = await readFile(device(origin))
    await expect(stat(device('https://dsh.r2049.cn'))).rejects.toMatchObject({ code: 'ENOENT' })
    env.DSH_REMOTE_SERVER = 'https://login.example.net:8443'
    expect(await runCli(['reset-identity', 'host'], dependencies)).toBe(0)
    expect(await readFile(device(env.DSH_REMOTE_SERVER))).not.toEqual(before)
    expect(await readFile(device(origin))).toEqual(before)
    env.DSH_REMOTE_SERVER = 'http://public.example.net'
    expect(await runCli(['login', 'list'], dependencies)).toBe(1)
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('authorizes the Host through the selected OAuth QR provider', async () => {
    const dshHome = join(tmpdir(), `dsh-remote-cli-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const output = writer(true)
    const errors = writer()
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, init })
      if (url.endsWith('/auth/oauth/providers')) return json({ items: [providerInfo('github')] })
      if (url.endsWith('/auth/oauth/qr/start?provider=github')) return json({
        qrId: 'github-qr-session-1234567890',
        scanUrl: 'https://dsh.r2049.cn/api/v1/auth/q/github-qr-session-1234567890',
        expiresIn: 600,
        provider: 'github',
      })
      if (url.endsWith('/auth/oauth/qr/github-qr-session-1234567890')) return json({
        status: 'complete',
        token: 'web-account-token-value',
      })
      if (url.endsWith('/auth/me')) return json({ account: 'host@example.com', isAdmin: false })
      if (url.endsWith('/devices/register')) return json(tokens())
      throw new Error(`unexpected request: ${url}`)
    }) as unknown as typeof fetch

    await expect(runCli(['login', 'github'], {
      env: { DSH_HOME: dshHome },
      stdout: output,
      stderr: errors,
      renderQr: vi.fn(async () => '<terminal-qr>'),
      createHostApi: (serverUrl, store) => new HostServerApi(serverUrl, store, fetchMock),
    })).resolves.toBe(0)

    expect(calls.map(call => call.url)).toEqual([
      'https://dsh.r2049.cn/api/v1/auth/oauth/providers',
      'https://dsh.r2049.cn/api/v1/auth/oauth/providers',
      'https://dsh.r2049.cn/api/v1/auth/oauth/qr/start?provider=github',
      'https://dsh.r2049.cn/api/v1/auth/oauth/qr/github-qr-session-1234567890',
      'https://dsh.r2049.cn/api/v1/auth/me',
      'https://dsh.r2049.cn/api/v1/devices/register',
    ])
    expect(output.text).toContain('<terminal-qr>')
    expect(output.text).toContain(`Authorization URL: \u001B]8;;https://dsh.r2049.cn/api/v1/auth/q/github-qr-session-1234567890\u0007https://dsh.r2049.cn/api/v1/auth/q/github-qr-session-1234567890\u001B]8;;\u0007`)
    expect(output.text).toContain('Remote Host login complete for host@example.com.')
    expect(output.text).toContain('Restart the Harness instance')
    expect(output.text).not.toContain('web-account-token-value')
    expect(output.text).not.toContain('access-token-value')
    expect(errors.text).toBe('')

    const directory = serverStorageDirectory(join(dshHome, 'ds-harness-remote'), 'https://dsh.r2049.cn', 'host')
    const device = JSON.parse(await readFile(join(directory, 'device.json'), 'utf8')) as { deviceId: string }
    await expect(new ServerCredentialStore(directory).load('https://dsh.r2049.cn', device.deviceId))
      .resolves.toMatchObject({ authorizationMethod: 'account', account: 'host@example.com' })
  })

  it('defaults login to Zhihu and reports an expired QR session', async () => {
    const dshHome = join(tmpdir(), `dsh-remote-cli-expired-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const output = writer()
    const errors = writer()
    const start = vi.fn(async () => ({
      qrId: 'zhihu-qr-session-1234567890',
      scanUrl: 'https://dsh.r2049.cn/api/v1/auth/q/zhihu-qr-session-1234567890',
      expiresIn: 600,
    }))
    const poll = vi.fn(async () => ({ status: 'expired' as const }))

    await expect(runCli(['login'], {
      env: { DSH_HOME: dshHome },
      stdout: output,
      stderr: errors,
      renderQr: async () => '<zhihu-qr>',
      createHostApi: () => ({
        oauthProviders: vi.fn(async () => [providerInfo('zhihu')]),
        startOAuthQrLogin: start,
        pollOAuthQrLogin: poll,
        bindIdentity: vi.fn(),
        revokeCurrentDevice: vi.fn(),
        authorizeHostWithCode: vi.fn(),
        reauthorizeWithAccount: vi.fn(),
        reauthorizeWithOAuthQr: vi.fn(),
      }),
    })).resolves.toBe(1)

    expect(start).toHaveBeenCalledWith('zhihu')
    expect(output.text).toContain('<zhihu-qr>')
    expect(errors.text).toContain('QR login expired')
  })

  it('revokes the Host and rotates its local identity on logout', async () => {
    const dshHome = join(tmpdir(), `dsh-remote-cli-logout-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const env = { DSH_HOME: dshHome }
    const root = new IdentityStore({ env }).directory
    const directory = serverStorageDirectory(root, 'https://dsh.r2049.cn', 'host')
    const identities = new IdentityStore({ directory, env })
    const original = await identities.loadOrCreate('CLI test Host')
    await new ServerCredentialStore(directory).save({
      serverUrl: 'https://dsh.r2049.cn',
      deviceId: original.deviceId,
      authorizationMethod: 'account',
      account: 'host@example.com',
      ...tokens(),
    })
    const output = writer()
    const revoke = vi.fn(async () => undefined)

    await expect(runCli(['logout'], {
      env,
      stdout: output,
      createHostApi: () => ({
        oauthProviders: vi.fn(async () => []),
        startOAuthQrLogin: vi.fn(),
        pollOAuthQrLogin: vi.fn(),
        bindIdentity: vi.fn(),
        revokeCurrentDevice: revoke,
        authorizeHostWithCode: vi.fn(),
        reauthorizeWithAccount: vi.fn(),
        reauthorizeWithOAuthQr: vi.fn(),
      }),
    })).resolves.toBe(0)

    expect(revoke).toHaveBeenCalledOnce()
    const rotated = JSON.parse(await readFile(join(directory, 'device.json'), 'utf8')) as { deviceId: string }
    expect(rotated.deviceId).not.toBe(original.deviceId)
    await expect(new ServerCredentialStore(directory).load('https://dsh.r2049.cn', rotated.deviceId))
      .resolves.toBeUndefined()
    expect(output.text).toContain('local device identity was rotated')
  })

  it('reads verified legacy storage without renaming or writing it', async () => {
    const dshHome = join(tmpdir(), `dsh-remote-cli-status-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const env = { DSH_HOME: dshHome }
    const root = join(dshHome, 'remote')
    const directory = serverStorageDirectory(root, 'https://dsh.r2049.cn', 'host')
    const identity = await new IdentityStore({ directory, env }).loadOrCreate('CLI status Host')
    await new ServerCredentialStore(directory).save({
      serverUrl: 'https://dsh.r2049.cn',
      deviceId: identity.deviceId,
      authorizationMethod: 'account',
      account: 'status@example.com',
      ...tokens(),
    })
    const output = writer()
    const fetchMock = vi.fn(async () => { throw new Error('valid local credentials must not need a request') }) as unknown as typeof fetch

    const deviceBytes = await readFile(join(directory, 'device.json'))
    const credentialBytes = await readFile(join(directory, 'server-credentials.json'))
    const entriesBefore = (await readdir(directory)).sort()
    const homeEntriesBefore = (await readdir(dshHome)).sort()
    const renameMock = vi.mocked(rename)
    renameMock.mockClear()

    await expect(runCli(['status'], {
      env,
      stdout: output,
      createHostApi: (serverUrl, store) => new HostServerApi(serverUrl, store, fetchMock),
    })).resolves.toBe(0)

    expect(renameMock).not.toHaveBeenCalled()
    expect(await readFile(join(directory, 'device.json'))).toEqual(deviceBytes)
    expect(await readFile(join(directory, 'server-credentials.json'))).toEqual(credentialBytes)
    expect((await readdir(directory)).sort()).toEqual(entriesBefore)
    expect((await readdir(dshHome)).sort()).toEqual(homeEntriesBefore)
    await expect(stat(join(dshHome, 'ds-harness-remote'))).rejects.toMatchObject({ code: 'ENOENT' })

    expect(output.text).toContain('Host control: not exposed by this CLI')
    expect(output.text).toContain('Authorization: logged in (account)')
    expect(output.text).toContain('Account: status@example.com')
    expect(output.text).toContain('Credential: ready')
    expect(output.text).toContain('Presence: published while the Harness process is running')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(output.text).not.toContain('access-token-value')
    expect(output.text).not.toContain('refresh-token-value')
  })

  it('reports out-of-range credential timestamps without failing', async () => {
    const dshHome = join(tmpdir(), `dsh-remote-cli-status-range-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const env = { DSH_HOME: dshHome }
    const directory = serverStorageDirectory(new IdentityStore({ env }).directory, 'https://dsh.r2049.cn', 'host')
    const identity = await new IdentityStore({ directory, env, role: 'host' }).loadOrCreate('Range Host')
    await new ServerCredentialStore(directory).save({
      serverUrl: 'https://dsh.r2049.cn',
      deviceId: identity.deviceId,
      authorizationMethod: 'account',
      accessToken: 'access-token-value',
      accessTokenExpiresAt: 9_000_000_000_000_000,
      refreshToken: 'refresh-token-value',
      refreshTokenExpiresAt: Date.now() + 600_000,
    })
    const fetchMock = vi.fn(async () => { throw new Error('status must not call the Server') }) as unknown as typeof fetch
    const output = writer()

    await expect(runCli(['status'], {
      env,
      stdout: output,
      createHostApi: (serverUrl, store) => new HostServerApi(serverUrl, store, fetchMock),
    })).resolves.toBe(0)

    expect(fetchMock).not.toHaveBeenCalled()
    expect(output.text).toContain('Credential: ready (access token valid until invalid timestamp (9000000000000000))')
  })

  it('reports an uninitialized Host without creating storage directories', async () => {
    const dshHome = join(tmpdir(), `dsh-remote-cli-status-empty-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const output = writer()

    await expect(runCli(['status'], { env: { DSH_HOME: dshHome }, stdout: output })).resolves.toBe(0)

    expect(output.text).toContain('Device: not initialized')
    await expect(stat(dshHome)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('keeps status read-only when the device name differs from the stored identity', async () => {
    const dshHome = join(tmpdir(), `dsh-remote-cli-status-name-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const env = { DSH_HOME: dshHome, DSH_REMOTE_DEVICE_NAME: 'Temporary Name' }
    const directory = serverStorageDirectory(new IdentityStore({ env }).directory, 'https://dsh.r2049.cn', 'host')
    const identity = await new IdentityStore({ directory, env, role: 'host' }).loadOrCreate('Stored Host')
    await new ServerCredentialStore(directory).save({
      serverUrl: 'https://dsh.r2049.cn',
      deviceId: identity.deviceId,
      authorizationMethod: 'account',
      account: 'status@example.com',
      ...tokens(),
    })
    const devicePath = join(directory, 'device.json')
    const deviceBytes = await readFile(devicePath)
    const fetchMock = vi.fn(async () => { throw new Error('status must not call the Server') }) as unknown as typeof fetch
    const output = writer()

    await expect(runCli(['status'], {
      env,
      stdout: output,
      createHostApi: (serverUrl, store) => new HostServerApi(serverUrl, store, fetchMock),
    })).resolves.toBe(0)

    expect(await readFile(devicePath)).toEqual(deviceBytes)
    expect(JSON.parse(deviceBytes.toString('utf8'))).toMatchObject({ name: 'Stored Host' })
    expect(output.text).toContain(`Device: Stored Host (${identity.deviceId})`)
    expect(output.text).not.toContain('Temporary Name')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports a credential inside the refresh window without rotating it or requesting a new token', async () => {
    const dshHome = join(tmpdir(), `dsh-remote-cli-status-expiring-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const env = { DSH_HOME: dshHome }
    const directory = serverStorageDirectory(new IdentityStore({ env }).directory, 'https://dsh.r2049.cn', 'host')
    const identity = await new IdentityStore({ directory, env, role: 'host' }).loadOrCreate('Expiring Host')
    const now = Date.now()
    const accessTokenExpiresAt = now + 10_000
    const refreshTokenExpiresAt = now + 600_000
    await new ServerCredentialStore(directory).save({
      serverUrl: 'https://dsh.r2049.cn',
      deviceId: identity.deviceId,
      authorizationMethod: 'account',
      accessToken: 'access-token-value',
      accessTokenExpiresAt,
      refreshToken: 'refresh-token-value',
      refreshTokenExpiresAt,
    })
    const credentialBytes = await readFile(join(directory, 'server-credentials.json'))
    const entriesBefore = (await readdir(directory)).sort()
    const fetchMock = vi.fn(async () => { throw new Error('status must not refresh credentials') }) as unknown as typeof fetch
    const output = writer()

    await expect(runCli(['status'], {
      env,
      stdout: output,
      createHostApi: (serverUrl, store) => new HostServerApi(serverUrl, store, fetchMock),
    })).resolves.toBe(0)

    expect(fetchMock).not.toHaveBeenCalled()
    expect(await readFile(join(directory, 'server-credentials.json'))).toEqual(credentialBytes)
    expect((await readdir(directory)).sort()).toEqual(entriesBefore)
    expect(output.text).toContain(`Credential: ready (access token valid until ${new Date(accessTokenExpiresAt).toISOString()})`)
    expect(output.text).not.toContain('access-token-value')
    expect(output.text).not.toContain('refresh-token-value')
  })

  it('reports an expired access token as refresh due without rotating it', async () => {
    const dshHome = join(tmpdir(), `dsh-remote-cli-status-due-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const env = { DSH_HOME: dshHome }
    const directory = serverStorageDirectory(new IdentityStore({ env }).directory, 'https://dsh.r2049.cn', 'host')
    const identity = await new IdentityStore({ directory, env, role: 'host' }).loadOrCreate('Due Host')
    const now = Date.now()
    const accessTokenExpiresAt = now - 1_000
    const refreshTokenExpiresAt = now + 600_000
    await new ServerCredentialStore(directory).save({
      serverUrl: 'https://dsh.r2049.cn',
      deviceId: identity.deviceId,
      authorizationMethod: 'account',
      accessToken: 'access-token-value',
      accessTokenExpiresAt,
      refreshToken: 'refresh-token-value',
      refreshTokenExpiresAt,
    })
    const credentialBytes = await readFile(join(directory, 'server-credentials.json'))
    const fetchMock = vi.fn(async () => { throw new Error('status must not refresh credentials') }) as unknown as typeof fetch
    const output = writer()

    await expect(runCli(['status'], {
      env,
      stdout: output,
      createHostApi: (serverUrl, store) => new HostServerApi(serverUrl, store, fetchMock),
    })).resolves.toBe(0)

    expect(fetchMock).not.toHaveBeenCalled()
    expect(await readFile(join(directory, 'server-credentials.json'))).toEqual(credentialBytes)
    expect(output.text).toContain(`Credential: refresh due (access token expired at ${new Date(accessTokenExpiresAt).toISOString()}; refresh token valid until ${new Date(refreshTokenExpiresAt).toISOString()})`)
    expect(output.text).not.toContain('access-token-value')
    expect(output.text).not.toContain('refresh-token-value')
  })

  it('reports an expired refresh token without contacting the Server', async () => {
    const dshHome = join(tmpdir(), `dsh-remote-cli-status-expired-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const env = { DSH_HOME: dshHome }
    const directory = serverStorageDirectory(new IdentityStore({ env }).directory, 'https://dsh.r2049.cn', 'host')
    const identity = await new IdentityStore({ directory, env, role: 'host' }).loadOrCreate('Expired Host')
    const now = Date.now()
    const accessTokenExpiresAt = now - 120_000
    const refreshTokenExpiresAt = now - 60_000
    await new ServerCredentialStore(directory).save({
      serverUrl: 'https://dsh.r2049.cn',
      deviceId: identity.deviceId,
      authorizationMethod: 'account',
      accessToken: 'access-token-value',
      accessTokenExpiresAt,
      refreshToken: 'refresh-token-value',
      refreshTokenExpiresAt,
    })
    const credentialBytes = await readFile(join(directory, 'server-credentials.json'))
    const fetchMock = vi.fn(async () => { throw new Error('status must not refresh credentials') }) as unknown as typeof fetch
    const output = writer()

    await expect(runCli(['status'], {
      env,
      stdout: output,
      createHostApi: (serverUrl, store) => new HostServerApi(serverUrl, store, fetchMock),
    })).resolves.toBe(1)

    expect(fetchMock).not.toHaveBeenCalled()
    expect(await readFile(join(directory, 'server-credentials.json'))).toEqual(credentialBytes)
    expect(output.text).toContain(`Credential: unavailable (refresh token expired at ${new Date(refreshTokenExpiresAt).toISOString()})`)
  })

  it('resets local device identity via reset-identity command including legacy corrupt storage and rejects extra args', async () => {
    const dshHome = join(tmpdir(), `dsh-remote-cli-reset-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const env = { DSH_HOME: dshHome }
    const legacyRoot = join(dshHome, 'remote')
    const hostLegacyDir = serverStorageDirectory(legacyRoot, 'https://dsh.r2049.cn', 'host')
    const clientLegacyDir = serverStorageDirectory(legacyRoot, 'https://dsh.r2049.cn', 'client')
    const originalHost = await new IdentityStore({ directory: hostLegacyDir, env, role: 'host' }).loadOrCreate('Host')
    const originalClient = await new IdentityStore({ directory: clientLegacyDir, env, role: 'client' }).loadOrCreate('Client')
    await writeFile(join(clientLegacyDir, 'device.key'), 'corrupted-client-key\n')
    await new ServerCredentialStore(clientLegacyDir).save({
      serverUrl: 'https://dsh.r2049.cn',
      deviceId: originalClient.deviceId,
      authorizationMethod: 'owned_device',
      ...tokens(),
    })
    const output = writer()
    const errors = writer()

    await expect(runCli(['reset-identity', 'client', '--extra'], { env, stdout: output, stderr: errors })).resolves.toBe(2)
    await expect(runCli(['reset-identity', 'client'], { env, stdout: output, stderr: errors })).resolves.toBe(0)
    expect(output.text).toContain('Remote client identity was reset')

    const canonicalRoot = join(dshHome, 'ds-harness-remote')
    const hostCanonicalDir = serverStorageDirectory(canonicalRoot, 'https://dsh.r2049.cn', 'host')
    const clientCanonicalDir = serverStorageDirectory(canonicalRoot, 'https://dsh.r2049.cn', 'client')
    const preservedHost = JSON.parse(await readFile(join(hostCanonicalDir, 'device.json'), 'utf8')) as { deviceId: string }
    const rotatedClient = JSON.parse(await readFile(join(clientCanonicalDir, 'device.json'), 'utf8')) as { deviceId: string }
    expect(preservedHost.deviceId).toBe(originalHost.deviceId)
    expect(rotatedClient.deviceId).not.toBe(originalClient.deviceId)
  })

  it('succeeds on logout even when local device identity is corrupt', async () => {
    const dshHome = join(tmpdir(), `dsh-remote-cli-corrupt-logout-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const env = { DSH_HOME: dshHome }
    const root = new IdentityStore({ env }).directory
    const directory = serverStorageDirectory(root, 'https://dsh.r2049.cn', 'host')
    const identities = new IdentityStore({ directory, env, role: 'host' })
    const original = await identities.loadOrCreate('CLI test Host')
    // Corrupt the key file
    await writeFile(join(directory, 'device.key'), 'corrupted-private-key\n')
    await new ServerCredentialStore(directory).save({
      serverUrl: 'https://dsh.r2049.cn',
      deviceId: original.deviceId,
      authorizationMethod: 'account',
      account: 'host@example.com',
      ...tokens(),
    })
    const output = writer()

    await expect(runCli(['logout'], { env, stdout: output })).resolves.toBe(0)
    expect(output.text).toContain('Remote Host logged out and its local device identity was rotated')
  })

  it('clears pairing-host-only policy on logout', async () => {
    const dshHome = join(tmpdir(), `dsh-remote-cli-pairing-logout-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const env = { DSH_HOME: dshHome }
    const root = new IdentityStore({ env }).directory
    const directory = serverStorageDirectory(root, 'https://dsh.r2049.cn', 'host')
    const identities = new IdentityStore({ directory, env, role: 'host' })
    const identity = await identities.loadOrCreate('Paired Host')
    const store = new ServerCredentialStore(directory)
    await store.restrictPairingHostOnly()
    await store.save({
      serverUrl: 'https://dsh.r2049.cn',
      deviceId: identity.deviceId,
      authorizationMethod: 'device_pairing',
      account: 'device:paired',
      pairingRestricted: true,
      inboundOnly: true,
      ...tokens(),
    })

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/devices/self')) return json({ ok: true })
      throw new Error(`unexpected fetch: ${url}`)
    }) as unknown as typeof fetch

    await expect(runCli(['logout'], {
      env,
      stdout: writer(),
      createHostApi: (serverUrl, s) => new HostServerApi(serverUrl, s, fetchMock),
    })).resolves.toBe(0)

    await expect(store.pairingHostOnly()).resolves.toBe(false)
    await expect(stat(join(directory, 'pairing-host-only.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects invalid reauthorization arguments before prompting or accessing storage', async () => {
    await runScenarios([
      ['--email'], ['--email', '--qr'], ['--email='], ['--qr='], ['--qr', '  '],
      ['--qr', '--email=host@example.com'], ['--email=host@example.com', '--qr'], ['--qr', 'github', 'extra'],
    ].map(args => ({
      name: JSON.stringify(args),
      run: async () => {
        const prompt = vi.fn()
        const createIdentityStore = vi.fn()
        const createHostApi = vi.fn()
        const env = { DSH_HOME: join(tmpdir(), `dsh-cli-args-${crypto.randomUUID()}`) }
        directories.push(env.DSH_HOME)
        expect(await runCli(['reauthorize', ...args], {
          env, stdout: writer(), stderr: writer(), prompt, createIdentityStore, createHostApi,
        })).toBe(2)
        expect(prompt).not.toHaveBeenCalled()
        expect(createIdentityStore).not.toHaveBeenCalled()
        expect(createHostApi).not.toHaveBeenCalled()
        await expect(stat(env.DSH_HOME)).rejects.toMatchObject({ code: 'ENOENT' })
      },
    })))
  })

  it('refuses to reauthorize a Host without an existing identity', async () => {
    const dshHome = join(tmpdir(), `ds-harness-remote-cli-reauthorize-missing-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const env = { DSH_HOME: dshHome }
    const output = writer()
    const errors = writer()
    const createHostApi = vi.fn()
    await expect(runCli(['reauthorize', '--email', 'host@example.com'], {
      env, stdout: output, stderr: errors, prompt: async () => 'password', createHostApi,
    })).resolves.toBe(1)
    expect(errors.text).toContain('No existing Host identity')
    expect(createHostApi).not.toHaveBeenCalled()
    const directory = serverStorageDirectory(join(dshHome, 'ds-harness-remote'), 'https://dsh.r2049.cn', 'host')
    await expect(stat(join(directory, 'device.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(join(directory, 'device.key'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('reauthorizes the existing Host identity without creating a new device or rotating keys', async () => {
    const dshHome = join(tmpdir(), `ds-harness-remote-cli-reauthorize-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const env = { DSH_HOME: dshHome }
    const root = new IdentityStore({ env }).directory
    const directory = serverStorageDirectory(root, 'https://dsh.r2049.cn', 'host')
    const identities = new IdentityStore({ directory, env, role: 'host' })
    const original = await identities.loadOrCreate('Headless Host')
    const beforeDevice = await readFile(join(directory, 'device.json'), 'utf8')
    const beforeKey = await readFile(join(directory, 'device.key'), 'utf8')
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/auth/login')) return json({ token: 'web-account-token-value', expiresAt: 123456, account: 'host@example.com', isAdmin: false })
      if (url.endsWith('/devices/reauthorize')) return json(tokens())
      throw new Error(`unexpected fetch: ${url}`)
    })
    const output = writer()
    const errors = writer()
    const prompts: Array<{ question: string; secret?: boolean }> = []
    const prompt = vi.fn(async (question: string, options?: { secret?: boolean }) => {
      prompts.push({ question, secret: options?.secret })
      return options?.secret === true ? 'correct horse battery staple' : 'host@example.com'
    })
    await expect(runCli(['reauthorize', '--email', 'host@example.com'], {
      env, stdout: output, stderr: errors, prompt,
      createHostApi: (serverUrl, store) => new HostServerApi(serverUrl, store, fetchMock as unknown as typeof fetch),
    })).resolves.toBe(0)
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      'https://dsh.r2049.cn/api/v1/auth/login',
      'https://dsh.r2049.cn/api/v1/devices/reauthorize',
    ])
    expect(prompts).toEqual([{ question: 'Account password: ', secret: true }])
    expect(output.text).toContain('Remote Host login complete for host@example.com.')
    expect(output.text).toContain('existing Host identity was kept')
    expect(output.text).not.toContain('correct horse battery staple')
    expect(errors.text).toBe('')
    expect(await readFile(join(directory, 'device.json'), 'utf8')).toBe(beforeDevice)
    expect(await readFile(join(directory, 'device.key'), 'utf8')).toBe(beforeKey)
    await expect(new ServerCredentialStore(directory).load('https://dsh.r2049.cn', original.deviceId)).resolves.toMatchObject({
      authorizationMethod: 'account',
      account: 'host@example.com',
      accessToken: 'access-token-value',
    })
  })

  it('prompts for a two-factor code during reauthorization', async () => {
    const dshHome = join(tmpdir(), `ds-harness-remote-cli-reauthorize-2fa-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const env = { DSH_HOME: dshHome }
    const root = new IdentityStore({ env }).directory
    const directory = serverStorageDirectory(root, 'https://dsh.r2049.cn', 'host')
    await new IdentityStore({ directory, env, role: 'host' }).loadOrCreate('Headless Host')
    const challenge = 'A'.repeat(43)
    const fetchMock = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/auth/login')) return json({ twoFactorRequired: true, challenge })
      if (url.endsWith('/auth/2fa/verify')) return json({ token: 'web-account-token-value', expiresAt: 123456, account: 'host@example.com', isAdmin: false })
      if (url.endsWith('/devices/reauthorize')) return json(tokens())
      throw new Error(`unexpected fetch: ${url}`)
    })
    const prompts: Array<{ question: string; secret?: boolean }> = []
    const answers = ['correct horse battery staple', '123456']
    const output = writer()
    await expect(runCli(['reauthorize', '--email', 'host@example.com'], {
      env, stdout: output, stderr: writer(),
      prompt: async (question, options) => {
        prompts.push({ question, secret: options?.secret })
        return answers.shift() ?? ''
      },
      createHostApi: (serverUrl, store) => new HostServerApi(serverUrl, store, fetchMock as unknown as typeof fetch),
    })).resolves.toBe(0)
    expect(prompts).toEqual([
      { question: 'Account password: ', secret: true },
      { question: 'Two-factor code: ', secret: true },
    ])
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      'https://dsh.r2049.cn/api/v1/auth/login',
      'https://dsh.r2049.cn/api/v1/auth/2fa/verify',
      'https://dsh.r2049.cn/api/v1/devices/reauthorize',
    ])
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({ challenge, code: '123456' })
  })

  it('reports unsupported reauthorization after a two-factor challenge', async () => {
    const dshHome = join(tmpdir(), `ds-harness-remote-cli-reauthorize-2fa-unsupported-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const env = { DSH_HOME: dshHome }
    const root = new IdentityStore({ env }).directory
    const directory = serverStorageDirectory(root, 'https://dsh.r2049.cn', 'host')
    await new IdentityStore({ directory, env, role: 'host' }).loadOrCreate('Headless Host')
    const challenge = 'B'.repeat(43)
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/auth/login')) return json({ twoFactorRequired: true, challenge })
      if (url.endsWith('/auth/2fa/verify')) return json({ token: 'web-account-token-value', expiresAt: 123456, account: 'host@example.com', isAdmin: false })
      if (url.endsWith('/devices/reauthorize')) return json({ error: { code: 'METHOD_NOT_FOUND', message: 'missing route', retryable: false } }, 404)
      throw new Error(`unexpected fetch: ${url}`)
    })
    const answers = ['correct horse battery staple', '123456']
    const errors = writer()
    await expect(runCli(['reauthorize', '--email', 'host@example.com'], {
      env, stdout: writer(), stderr: errors,
      prompt: async () => answers.shift() ?? '',
      createHostApi: (serverUrl, store) => new HostServerApi(serverUrl, store, fetchMock as unknown as typeof fetch),
    })).resolves.toBe(1)
    expect(errors.text).toContain('does not support reauthorizing an existing Host')
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/devices/register'))).toBe(false)
  })

  it('fails closed when the Server does not support reauthorization and preserves local state', async () => {
    const dshHome = join(tmpdir(), `ds-harness-remote-cli-reauthorize-unsupported-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const env = { DSH_HOME: dshHome }
    const root = new IdentityStore({ env }).directory
    const directory = serverStorageDirectory(root, 'https://dsh.r2049.cn', 'host')
    const identities = new IdentityStore({ directory, env, role: 'host' })
    const original = await identities.loadOrCreate('Headless Host')
    const beforeDevice = await readFile(join(directory, 'device.json'), 'utf8')
    const beforeKey = await readFile(join(directory, 'device.key'), 'utf8')
    const credentialStore = new ServerCredentialStore(directory)
    await credentialStore.save({
      serverUrl: 'https://dsh.r2049.cn',
      deviceId: original.deviceId,
      authorizationMethod: 'account',
      account: 'host@example.com',
      ...tokens(),
    })
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/auth/login')) return json({ token: 'web-account-token-value', expiresAt: 123456, account: 'host@example.com', isAdmin: false })
      if (url.endsWith('/devices/reauthorize')) return json({ error: { code: 'METHOD_NOT_FOUND', message: 'missing route', retryable: false } }, 404)
      throw new Error(`unexpected fetch: ${url}`)
    })
    const errors = writer()
    await expect(runCli(['reauthorize', '--email', 'host@example.com'], {
      env, stdout: writer(), stderr: errors,
      prompt: async () => 'correct horse battery staple',
      createHostApi: (serverUrl, store) => new HostServerApi(serverUrl, store, fetchMock as unknown as typeof fetch),
    })).resolves.toBe(1)
    expect(errors.text).toContain('does not support reauthorizing an existing Host')
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/devices/register'))).toBe(false)
    expect(await readFile(join(directory, 'device.json'), 'utf8')).toBe(beforeDevice)
    expect(await readFile(join(directory, 'device.key'), 'utf8')).toBe(beforeKey)
    await expect(credentialStore.load('https://dsh.r2049.cn', original.deviceId)).resolves.toMatchObject({
      accessToken: 'access-token-value',
      refreshToken: 'refresh-token-value',
    })
  })

  it('does not overwrite a newer authorization saved while the user enters a second factor', async () => {
    const env = { DSH_HOME: join(tmpdir(), `dsh-cli-2fa-race-${crypto.randomUUID()}`) }
    directories.push(env.DSH_HOME)
    const serverUrl = 'https://dsh.r2049.cn'
    const directory = serverStorageDirectory(new IdentityStore({ env }).directory, serverUrl, 'host')
    const { deviceId } = await new IdentityStore({ directory, env, role: 'host' }).loadOrCreate('Host')
    const store = new ServerCredentialStore(directory)
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ twoFactorRequired: true, challenge: 'A'.repeat(43) }))
      .mockResolvedValueOnce(json({ token: 'web-account-token-value', expiresAt: 123456, account: 'host@example.com', isAdmin: false }))
    const errors = writer()
    let prompts = 0
    expect(await runCli(['reauthorize', '--email=host@example.com'], {
      env, stdout: writer(), stderr: errors,
      prompt: async () => {
        if (prompts++ === 0) return 'password'
        await store.save({ ...tokens(), deviceId, serverUrl, authorizationMethod: 'account', account: 'new@example.com' })
        return '123456'
      },
      createHostApi: (url, storage) => new HostServerApi(url, storage, fetchMock),
    })).toBe(1)
    expect(errors.text).toContain('CONNECTION_CLOSED')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await expect(store.load(serverUrl, deviceId)).resolves.toMatchObject({ account: 'new@example.com' })
  })

  it('distinguishes missing QR support from unknown providers and never retries an unconfirmed renewal', async () => {
    await runScenarios(['no-qr', 'unknown-provider', 'lost-response'].map(name => ({
      name,
      run: async () => {
        const env = { DSH_HOME: join(tmpdir(), `dsh-cli-qr-${crypto.randomUUID()}`) }
        directories.push(env.DSH_HOME)
        const serverUrl = 'https://dsh.r2049.cn'
        const directory = serverStorageDirectory(new IdentityStore({ env }).directory, serverUrl, 'host')
        const { deviceId } = await new IdentityStore({ directory, env, role: 'host' }).loadOrCreate('Host')
        const errors = writer()
        const wait = vi.fn(async () => { throw new Error('Unexpected retry') })
        const qrId = 'github-qr-session-1234567890'
        const fetchMock = vi.fn<typeof fetch>(async input => {
          const url = String(input)
          if (url.endsWith('/auth/oauth/providers')) return json({ items: name === 'no-qr' ? [] : [providerInfo('github')] })
          if (url.endsWith('/auth/oauth/qr/start?provider=github')) return json({
            qrId, scanUrl: serverUrl + '/api/v1/auth/q/' + qrId, expiresIn: 600, provider: 'github',
          })
          if (url.endsWith('/auth/oauth/qr/' + qrId)) return json({ status: 'complete', token: 'web-account-token-value' })
          if (url.endsWith('/auth/me')) return json({ account: 'host@example.com', isAdmin: false })
          if (url.endsWith('/devices/reauthorize')) throw new Error('response lost')
          throw new Error('Unexpected request')
        })
        const args = name === 'unknown-provider' ? ['--qr=missing'] : ['--qr']
        const result = await runCli(['reauthorize', ...args], {
          env, stdout: writer(), stderr: errors, wait, renderQr: async () => '<terminal-qr>',
          createHostApi: (url, store) => new HostServerApi(url, store, fetchMock),
        })
        expect(result).toBe(name === 'unknown-provider' ? 2 : 1)
        if (name === 'no-qr') expect(errors.text).toContain('OAUTH_PROVIDER_UNAVAILABLE')
        if (name === 'lost-response') expect(errors.text).toContain('CONNECTION_FAILED')
        expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/devices/reauthorize')))
          .toHaveLength(name === 'lost-response' ? 1 : 0)
        expect(wait).not.toHaveBeenCalled()
        await expect(new ServerCredentialStore(directory).load(serverUrl, deviceId)).resolves.toBeUndefined()
      },
    })))
  })

  it('reauthorizes the existing Host identity through an OAuth QR provider', async () => {
    const dshHome = join(tmpdir(), `ds-harness-remote-cli-reauthorize-qr-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const env = { DSH_HOME: dshHome }
    const root = new IdentityStore({ env }).directory
    const directory = serverStorageDirectory(root, 'https://dsh.r2049.cn', 'host')
    const original = await new IdentityStore({ directory, env, role: 'host' }).loadOrCreate('Headless Host')
    const beforeDevice = await readFile(join(directory, 'device.json'), 'utf8')
    const beforeKey = await readFile(join(directory, 'device.key'), 'utf8')
    const fetchMock = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/auth/oauth/providers')) return json({ items: [providerInfo('github')] })
      if (url.endsWith('/auth/oauth/qr/start?provider=github')) return json({
        qrId: 'github-qr-session-1234567890',
        scanUrl: 'https://dsh.r2049.cn/api/v1/auth/q/github-qr-session-1234567890',
        expiresIn: 600,
        provider: 'github',
      })
      if (url.endsWith('/auth/oauth/qr/github-qr-session-1234567890')) return json({ status: 'complete', token: 'web-account-token-value' })
      if (url.endsWith('/auth/me')) return json({ account: 'host@example.com', isAdmin: false })
      if (url.endsWith('/devices/reauthorize')) return json(tokens())
      throw new Error(`unexpected fetch: ${url}`)
    })
    const output = writer(true)
    const errors = writer()
    await expect(runCli(['reauthorize', '--qr', 'github'], {
      env, stdout: output, stderr: errors,
      renderQr: vi.fn(async () => '<terminal-qr>'),
      createHostApi: (serverUrl, store) => new HostServerApi(serverUrl, store, fetchMock as unknown as typeof fetch),
    })).resolves.toBe(0)
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      'https://dsh.r2049.cn/api/v1/auth/oauth/providers',
      'https://dsh.r2049.cn/api/v1/auth/oauth/providers',
      'https://dsh.r2049.cn/api/v1/auth/oauth/qr/start?provider=github',
      'https://dsh.r2049.cn/api/v1/auth/oauth/qr/github-qr-session-1234567890',
      'https://dsh.r2049.cn/api/v1/auth/me',
      'https://dsh.r2049.cn/api/v1/devices/reauthorize',
    ])
    expect(output.text).toContain('<terminal-qr>')
    expect(output.text).toContain('existing Host identity was kept')
    expect(errors.text).toBe('')
    expect(await readFile(join(directory, 'device.json'), 'utf8')).toBe(beforeDevice)
    expect(await readFile(join(directory, 'device.key'), 'utf8')).toBe(beforeKey)
    await expect(new ServerCredentialStore(directory).load('https://dsh.r2049.cn', original.deviceId)).resolves.toMatchObject({
      authorizationMethod: 'account',
      account: 'host@example.com',
      accessToken: 'access-token-value',
    })
  })

  it('hides password and two-factor input when stdin is a TTY and stdout is redirected', async () => {
    const input = ttyInput()
    const output = writer(false)
    const first = defaultPrompt('Account password: ', { secret: true }, {
      input: input as unknown as NodeJS.ReadStream,
      output: output as unknown as NodeJS.WriteStream,
    })
    input.emit('data', 'correct horse\r')
    await expect(first).resolves.toBe('correct horse')
    const second = defaultPrompt('Two-factor code: ', { secret: true }, {
      input: input as unknown as NodeJS.ReadStream,
      output: output as unknown as NodeJS.WriteStream,
    })
    input.emit('data', '123456\n')
    await expect(second).resolves.toBe('123456')
    expect(output.text).toContain('Account password: ')
    expect(output.text).toContain('Two-factor code: ')
    expect(output.text).not.toContain('correct horse')
    expect(output.text).not.toContain('123456')
    expect(input.rawModes).toEqual([true, false, true, false])
    expect(input.listenerCount('data')).toBe(0)
  })

  it('ignores split navigation sequences and removes a complete Unicode character in hidden input', async () => {
    const input = ttyInput()
    const output = writer()
    const pending = defaultPrompt('Password: ', { secret: true }, {
      input: input as unknown as NodeJS.ReadStream,
      output: output as unknown as NodeJS.WriteStream,
    })
    input.emit('data', 'päss\u001b[')
    input.emit('data', 'D\u001bOH🔑\u007f\u001b[3~🔒\r')
    await expect(pending).resolves.toBe('päss🔒')
    expect(output.text).not.toContain('🔒')
    expect(input.rawModes).toEqual([true, false])
  })

  it('restores terminal state when hidden input aborts, errors, or cannot disable echo', async () => {
    const output = writer(false)
    const aborted = ttyInput()
    const abortedPrompt = defaultPrompt('Password: ', { secret: true }, {
      input: aborted as unknown as NodeJS.ReadStream,
      output: output as unknown as NodeJS.WriteStream,
    })
    aborted.emit('data', '\u0003')
    await expect(abortedPrompt).rejects.toThrow('Aborted.')
    expect(aborted.isRaw).toBe(false)
    expect(aborted.rawModes).toEqual([true, false])
    expect(aborted.listenerCount('data')).toBe(0)

    const failed = ttyInput()
    const failedPrompt = defaultPrompt('Code: ', { secret: true }, {
      input: failed as unknown as NodeJS.ReadStream,
      output: output as unknown as NodeJS.WriteStream,
    })
    failed.emit('error', new Error('tty failed'))
    await expect(failedPrompt).rejects.toThrow('tty failed')
    expect(failed.isRaw).toBe(false)
    expect(failed.rawModes).toEqual([true, false])
    expect(failed.listenerCount('data')).toBe(0)

    const noRaw = ttyInput()
    noRaw.setRawMode = undefined
    await expect(defaultPrompt('Password: ', { secret: true }, {
      input: noRaw as unknown as NodeJS.ReadStream,
      output: output as unknown as NodeJS.WriteStream,
    })).rejects.toThrow('cannot disable echo')
  })
})

function ttyInput() {
  const input = Object.assign(new EventEmitter(), {
    isTTY: true,
    isRaw: false,
    rawModes: [] as boolean[],
    setRawMode: undefined as ((mode: boolean) => void) | undefined,
    resume() {},
    pause() {},
    setEncoding() {},
  })
  input.setRawMode = (mode: boolean) => {
    input.rawModes.push(mode)
    input.isRaw = mode
  }
  return input
}

function writer(isTTY = false): { text: string; isTTY: boolean; write(value: string): void } {
  return {
    text: '',
    isTTY,
    write(value) { this.text += value },
  }
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function tokens() {
  return {
    accessToken: 'access-token-value',
    accessTokenExpiresAt: Date.now() + 60_000,
    refreshToken: 'refresh-token-value',
    refreshTokenExpiresAt: Date.now() + 120_000,
  }
}

function providerInfo(id: string) {
  return { id, displayName: id, startUrl: `/api/v1/auth/oauth/${id}/start`,
    qrStartUrl: `/api/v1/auth/oauth/qr/start?provider=${id}` }
}
