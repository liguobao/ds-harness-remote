import { describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { ANDROID_CLIENT_VERSION, RemoteServerApi } from '../src/services/api'
import { reconcileTrustedDevices } from '../src/services/device-directory'
import { connectionLogEntries } from '../src/services/connection-log'
import type { DeviceIdentity } from '../src/types'

const identity: DeviceIdentity = {
  deviceId: '0198abc0-1234-7abc-8123-123456789abc',
  name: 'Pixel · DSH Remote',
  platform: 'android',
  publicKey: 'A'.repeat(43),
  privateKey: 'B'.repeat(43),
}

describe('Remote Server API compatibility', () => {
  it('reconciles a complete directory in one request without replacing pins or removing suspended hosts', async () => {
    const host = { deviceId: 'h', name: 'Host', platform: 'linux', role: 'host' as const, membershipId: 'm',
      identityKey: 'A'.repeat(43), online: true, trusted: true }
    const changed = { ...host, deviceId: 'changed' }
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      items: [host, { ...changed, identityKey: 'B'.repeat(43) }], unavailableDeviceIds: ['expired'],
    }))
    const result = await reconcileTrustedDevices(new RemoteServerApi('https://server.example', 'test', fetcher),
      [host, changed, { ...host, deviceId: 'expired' }, { ...host, deviceId: 'revoked' }])
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher.mock.calls[0]?.[0]).toBe('https://server.example/api/v1/device-directory')
    expect(result.devices).toMatchObject([{ deviceId: 'h', trusted: true, online: true }])
    expect(result.keyMismatchDeviceIds).toEqual(['changed'])
    expect(result.missingTrustedDeviceIds).toEqual(['revoked'])
  })

  it('propagates directory failures without requesting legacy endpoints', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('', { status: 404 }))
      .mockResolvedValueOnce(new Response('', { status: 403 }))
      .mockResolvedValueOnce(Response.json({ items: [{}], unavailableDeviceIds: [] }))
    const api = new RemoteServerApi('https://server.example', 'test', fetcher)
    await expect(reconcileTrustedDevices(api, [])).rejects.toMatchObject({ status: 404 })
    await expect(reconcileTrustedDevices(api, [])).rejects.toMatchObject({ status: 403 })
    await expect(reconcileTrustedDevices(api, [])).rejects.toThrow()
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(Array(3).fill('https://server.example/api/v1/device-directory'))
  })

  it('aborts ongoing directory reads when a refresh is replaced', async () => {
    const controller = new AbortController()
    const fetcher = vi.fn<typeof fetch>((_, init) => new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('cancelled')))
    }))
    const api = new RemoteServerApi('https://server.example', 'test', fetcher)
    const reads = [api.deviceDirectory(controller.signal), api.deviceFor('host', controller.signal), api.getPresence('host', controller.signal)]
    controller.abort()
    await Promise.all(reads.map(read => expect(read).rejects.toThrow('cancelled')))
    expect(fetcher).toHaveBeenCalledTimes(3)
  })

  it('keeps the request deadline and cancellation active while reading a response body', async () => {
    await runScenarios(['timeout', 'cancel'].map(mode => ({ name: mode, run: async () => {
      vi.useFakeTimers()
      const controller = new AbortController()
      let body!: ReadableStreamDefaultController<Uint8Array>
      const fetcher = vi.fn<typeof fetch>(async (_, init) => new Response(new ReadableStream({
        start(stream) {
          body = stream
          init?.signal?.addEventListener('abort', () => stream.error(new DOMException('Aborted', 'AbortError')), { once: true })
        },
      })))
      try {
        const api = new RemoteServerApi('https://server.example', 'test', fetcher, 100)
        let failure: unknown
        const read = api.deviceDirectory(controller.signal).catch(error => { failure = error })
        await vi.advanceTimersByTimeAsync(1)
        if (mode === 'cancel') controller.abort()
        await vi.advanceTimersByTimeAsync(100)
        expect(failure).toMatchObject(mode === 'timeout'
          ? { code: 'CONNECTION_FAILED', retryable: true }
          : { name: 'AbortError' })
        await read
        expect(fetcher).toHaveBeenCalledOnce()
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        body?.error(new Error('test cleanup'))
        vi.useRealTimers()
      }
    } })))
  })

  it('keeps routing failures and slow device reads without filling the log with fast presence reads', async () => {
    vi.useFakeTimers()
    try {
      const presence = { deviceId: 'private-device', online: true }
      const fetcher = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json(presence))
        .mockImplementationOnce(async () => {
          vi.setSystemTime(Date.now() + 1_200)
          return Response.json(presence)
        })
        .mockResolvedValueOnce(Response.json({ error: { code: 'HOST_OFFLINE', retryable: true, message: 'private-error' } }, { status: 409 }))
      const api = new RemoteServerApi('https://server.example', 'test', fetcher)
      const start = connectionLogEntries().length
      await api.getPresence(presence.deviceId)
      await api.getPresence(presence.deviceId)
      await expect(api.discoverHostGateway(presence.deviceId)).rejects.toMatchObject({ status: 409, retryable: true })
      const lines = connectionLogEntries().slice(start)
      expect(lines).toHaveLength(2)
      expect(lines[0]).toContain('"durationMs":1200')
      expect(lines[1]).toContain('"code":"HOST_OFFLINE"')
      expect(lines[1]).toContain('"retryable":true')
      expect(lines.join()).not.toContain('private-')
    } finally { vi.useRealTimers() }
  })

  it('keeps proxy maintenance failures retryable without accepting a malformed successful route', async () => {
    await runScenarios([502, 503, 504, 200].map(status => ({ name: String(status), run: async () => {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('<html>maintenance</html>', { status }))
      const api = new RemoteServerApi('https://server.example', 'test', fetcher)
      await expect(api.discoverHostGateway('host')).rejects.toMatchObject({
        status, code: status === 200 ? 'INVALID_MESSAGE' : 'CONNECTION_FAILED', retryable: status !== 200,
      })
      expect(fetcher).toHaveBeenCalledOnce()
    } })))
  })

  it('discovers each target independently and sends TURN to its verified gateway', async () => {
    const primary = 'https://dsh.r2049.cn'
    const peer = 'https://premium.example.net:8443'
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ lane: 'standard' }))
      .mockResolvedValueOnce(jsonResponse({ lane: 'pro', apiBaseUrl: peer, deviceWsUrl: 'wss://premium.example.net:8443/ws/v1/connect' }))
      .mockResolvedValueOnce(jsonResponse({ iceServers: [] }))
    const api = new RemoteServerApi(primary, 'token', fetcher)
    expect(await api.discoverHostGateway('old')).toBe(primary)
    const gateway = await api.discoverHostGateway('new')
    expect(gateway).toBe(peer)
    await api.turnCredentials('conn', gateway)
    expect(fetcher.mock.calls.map(call => call[0])).toEqual([
      primary + '/api/v1/routing/hosts/old', primary + '/api/v1/routing/hosts/new', peer + '/api/v1/turn/credentials?connection_id=conn',
    ])
  })

  it('uses server-selected shared origins independently of gateway numbering and validates WS and TURN together', async () => {
    const primary = 'https://dsh.r2049.cn'
    const route = (id: string) => ({
      lane: 'standard', gatewayId: id, apiBaseUrl: `https://${id}.r2049.cn`, deviceWsUrl: `wss://${id}.r2049.cn/ws/v1/connect`,
    })
    for (const prefix of ['', 'test-']) {
      for (let number = 1; number <= 6; number++) {
        const id = 'gw0' + number
        const body = { ...route(prefix + id), gatewayId: id }
        const api = new RemoteServerApi(`https://${prefix}dsh.r2049.cn`, 'token', async () => jsonResponse(body))
        expect(await api.discoverHostGateway('host')).toBe(body.apiBaseUrl)
      }
    }
    const custom = { lane: 'standard', gatewayId: 'shard-8', apiBaseUrl: 'https://node.example.net:8443',
      deviceWsUrl: 'wss://node.example.net:8443/ws/v1/connect' }
    for (const base of [primary, 'https://self.example']) {
      const api = new RemoteServerApi(base, 'token', async () => jsonResponse(custom))
      expect(await api.discoverHostGateway('host')).toBe(custom.apiBaseUrl)
    }
    const valid = route('gw01')
    await runScenarios([
      { base: primary, body: { ...valid, gatewayId: '' } },
      { base: primary, body: { ...valid, lane: 'pro' } },
      { base: primary, body: { ...valid, deviceWsUrl: route('gw02').deviceWsUrl } },
      { base: primary, body: { ...valid, apiBaseUrl: valid.apiBaseUrl + '.invalid' } },
      { base: primary, body: { ...valid, deviceWsUrl: valid.deviceWsUrl + '?other' } },
      { base: primary, body: { ...custom, apiBaseUrl: 'https://node.example.net:8443/path' } },
      { base: 'https://self.example', body: { ...custom, apiBaseUrl: 'http://self.example', deviceWsUrl: 'ws://self.example/ws/v1/connect' } },
    ].map(({ base, body }) => ({
      name: base + ' ' + JSON.stringify(body),
      run: async () => {
        const api = new RemoteServerApi(base, 'token', async () => jsonResponse(body))
        await expect(api.discoverHostGateway('host')).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
      },
    })))
  })

  it('falls back for a missing discovery endpoint and propagates target errors', async () => {
    const base = 'https://self.example'
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('Not found', { status: 404 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'DEVICE_NOT_FOUND' } }), { status: 404 }))
      .mockResolvedValueOnce(jsonResponse({ lane: 'pro', apiBaseUrl: 'https://evil.example', deviceWsUrl: 'wss://evil.example/ws/v1/connect?redirect=1' }))
    const api = new RemoteServerApi(base, 'token', fetcher)
    expect(await api.discoverHostGateway('legacy')).toBe(base)
    await expect(api.discoverHostGateway('missing')).rejects.toMatchObject({ code: 'DEVICE_NOT_FOUND' })
    await expect(api.discoverHostGateway('other')).rejects.toThrow()
  })

  it('preserves rate limits and authorization across Server and proxy response formats without replaying mutations', async () => {
    await runScenarios([
      { name: 'protocol JSON with misleading auth code', body: JSON.stringify({ error: { code: 'DEVICE_REVOKED', message: 'Retry later' } }) },
      { name: 'proxy HTML', body: '<html><h1>429 Too Many Requests</h1></html>' },
      { name: 'proxy plain text', body: 'Too Many Requests' },
      { name: 'truncated JSON', body: '{"error":' },
      { name: 'empty response', body: '' },
    ].map(scenario => ({ name: scenario.name, run: async () => {
      const fetchImplementation = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(scenario.body, { status: 429, headers: { 'Retry-After': '60' } }))
        .mockResolvedValueOnce(jsonResponse({ name: 'OK' }))
      const api = new RemoteServerApi('https://remote.example.com', 'token', fetchImplementation)
      await expect(api.renameAccountDevice('host', 'OK')).rejects.toMatchObject({ code: 'RATE_LIMITED', status: 429, retryable: true })
      expect(fetchImplementation).toHaveBeenCalledTimes(1)
      expect(await api.renameAccountDevice('host', 'OK')).toEqual({ name: 'OK' })
      expect(fetchImplementation.mock.calls[1]?.[1]?.headers).toMatchObject({ Authorization: 'Bearer token' })
    } })))
  })

  it('opens plans on the device server using only the exchanged web credential', async () => {
    const fetchImplementation = vi.fn<typeof fetch>(async () => jsonResponse({
      token: 'web+/=', redirectUrl: 'https://other.example/app/remote',
    }))
    const api = new RemoteServerApi('https://remote.example.com/prefix', 'device-token', fetchImplementation)
    expect(await api.membershipPageUrl()).toBe('https://remote.example.com/prefix/pricing?token=web%2B%2F%3D')
    expect(fetchImplementation).toHaveBeenCalledWith('https://remote.example.com/prefix/api/v1/auth/device-web-login',
      expect.objectContaining({ method: 'POST', headers: expect.objectContaining({ Authorization: 'Bearer device-token' }) }))
    fetchImplementation.mockResolvedValueOnce(jsonResponse({ token: ' ' }))
    await expect(api.membershipPageUrl()).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
  })

  it('renames an account-owned device with authenticated PATCH and the canonical server name', async () => {
    const fetchImplementation = vi.fn<typeof fetch>(async () => jsonResponse({ name: '书房电脑' }))
    const api = new RemoteServerApi('https://remote.example.com/prefix', 'client-device-token', fetchImplementation)
    expect(await api.renameAccountDevice('host /中文', '  书房电脑  ')).toEqual({ name: '书房电脑' })
    expect(fetchImplementation.mock.calls[0]?.[0]).toBe('https://remote.example.com/prefix/api/v1/account/devices/host%20%2F%E4%B8%AD%E6%96%87')
    expect(fetchImplementation.mock.calls[0]?.[1]).toMatchObject({
      method: 'PATCH', body: JSON.stringify({ name: '书房电脑' }),
      headers: { Authorization: 'Bearer client-device-token' },
    })
  })

  it('rejects invalid rename input, missing authorization, denied membership and invalid responses', async () => {
    const scenarios = [
      { label: 'empty name', name: ' \n ', token: 'token', body: { name: 'OK' }, status: 200, code: 'INVALID_MESSAGE', called: false },
      { label: 'oversized name', name: 'x'.repeat(129), token: 'token', body: { name: 'OK' }, status: 200, code: 'INVALID_MESSAGE', called: false },
      { label: 'missing credential', name: 'OK', token: undefined, body: { name: 'OK' }, status: 200, code: 'AUTH_REQUIRED', called: false },
      { label: 'expired credential', name: 'OK', token: 'token', body: {}, status: 401, code: 'AUTH_INVALID', called: true },
      { label: 'foreign device', name: 'OK', token: 'token', body: { error: { code: 'MEMBERSHIP_REQUIRED' } }, status: 403, code: 'MEMBERSHIP_REQUIRED', called: true },
      { label: 'missing device', name: 'OK', token: 'token', body: {}, status: 404, code: 'DEVICE_NOT_FOUND', called: true },
      { label: 'invalid success response', name: 'OK', token: 'token', body: { name: ' ' }, status: 200, code: 'INVALID_MESSAGE', called: true },
    ]
    await runScenarios(scenarios.map(scenario => ({
      name: scenario.label,
      run: async () => {
        const fetchImplementation = vi.fn<typeof fetch>(async () => jsonResponse(scenario.body, scenario.status))
        const api = new RemoteServerApi('https://remote.example.com', scenario.token, fetchImplementation)
        await expect(api.renameAccountDevice('host-1', scenario.name)).rejects.toMatchObject({ code: scenario.code })
        expect(fetchImplementation).toHaveBeenCalledTimes(scenario.called ? 1 : 0)
      },
    })))
  })

  it('registers the Android descriptor with the account token and validates the token pair', async () => {
    const calls: Array<{ url: string; body?: unknown; headers?: unknown }> = []
    const fetchImplementation = vi.fn<typeof fetch>(async (input, init) => {
      calls.push({ url: String(input), body: init?.body, headers: init?.headers })
      return jsonResponse(tokenPair('registered'))
    })
    const tokens = await new RemoteServerApi('https://remote.example.com', undefined, fetchImplementation)
      .registerDevice(identity, 'account-token')
    expect(tokens.accessToken).toBe('access-registered-token')
    expect(calls[0]?.url).toBe('https://remote.example.com/api/v1/devices/register')
    expect(calls[0]?.headers).toMatchObject({ Authorization: 'Bearer account-token' })
    expect(JSON.parse(String(calls[0]?.body))).toMatchObject({
      v: 1,
      device: {
        deviceId: identity.deviceId,
        role: 'client',
        platform: 'android',
        identityKey: identity.publicKey,
        clientVersion: ANDROID_CLIENT_VERSION,
      },
    })
  })

  it('logs in with the account and returns the account session', async () => {
    const fetchImplementation = vi.fn<typeof fetch>(async (_input, init) => {
      expect(JSON.parse(String(init?.body))).toEqual({ email: 'user@example.com', password: 'secret' })
      expect(init?.headers).not.toMatchObject({ Authorization: expect.anything() })
      return jsonResponse({
        token: 'account-jwt-token-123456',
        expiresAt: Date.now() + 60_000,
        account: 'user@example.com',
        profile: {},
        isAdmin: false,
      })
    })
    const api = new RemoteServerApi('https://remote.example.com', undefined, fetchImplementation)
    const login = await api.loginAccount('user@example.com', 'secret')
    expect(login).toMatchObject({ token: 'account-jwt-token-123456', account: 'user@example.com', isAdmin: false })
    expect(fetchImplementation.mock.calls[0]?.[0]).toBe('https://remote.example.com/api/v1/auth/login')
  })

  it('accepts a two-factor challenge and submits the code without resending the password', async () => {
    const challenge = 'A'.repeat(43)
    const session = { token: 'account-jwt-token-123456', expiresAt: 123456, account: 'user@example.com', isAdmin: false }
    const fetchImplementation = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ twoFactorRequired: true, challenge }))
      .mockResolvedValueOnce(jsonResponse({ error: { code: 'TWO_FACTOR_INVALID', message: 'Invalid code' } }, 400))
      .mockResolvedValueOnce(jsonResponse(session))
    const api = new RemoteServerApi('https://remote.example.com', undefined, fetchImplementation)

    await expect(api.loginAccount('user@example.com', 'secret')).rejects.toMatchObject({ challenge })
    await expect(api.verifyAccountLogin(challenge, '000000')).rejects.toMatchObject({ code: 'TWO_FACTOR_INVALID' })
    await expect(api.verifyAccountLogin(challenge, ' recovery-code ')).resolves.toEqual(session)
    expect(fetchImplementation).toHaveBeenCalledTimes(3)
    expect(fetchImplementation.mock.calls[2]?.[0]).toBe('https://remote.example.com/api/v1/auth/2fa/verify')
    expect(JSON.parse(String(fetchImplementation.mock.calls[2]?.[1]?.body))).toEqual({ challenge, code: 'recovery-code' })
    expect(fetchImplementation.mock.calls[2]?.[1]?.headers).not.toMatchObject({ Authorization: expect.anything() })
  })

  it('uses Bearer auth and accepts Server device and presence shapes that omit identity keys', async () => {
    const fetchImplementation = vi.fn<typeof fetch>(async input => {
      const url = String(input)
      if (url.endsWith('/presence')) {
        return jsonResponse({ deviceId: 'host-1', online: true, lastSeenAt: 1234 })
      }
      return jsonResponse({
        items: [{
          deviceId: 'host-1', name: 'Workstation', role: 'host', platform: 'linux',
          membershipId: 'membership-1', harnessVersion: '0.1.0', lastConnectedAt: null,
        }],
        nextCursor: null,
      })
    })
    const api = new RemoteServerApi('https://remote.example.com', 'access-token-for-client', fetchImplementation)
    expect(await api.listDevices()).toEqual([expect.objectContaining({
      deviceId: 'host-1', name: 'Workstation', role: 'host', platform: 'linux',
      membershipId: 'membership-1', harnessVersion: '0.1.0',
    })])
    expect(await api.getPresence('host-1')).toEqual({ deviceId: 'host-1', online: true, lastSeenAt: 1234 })
    expect(fetchImplementation.mock.calls[0]?.[1]?.headers).toMatchObject({ Authorization: 'Bearer access-token-for-client' })
  })

  it('fetches the authorized peer descriptor with the identity key for pinning', async () => {
    const fetchImplementation = vi.fn<typeof fetch>(async () => jsonResponse({
      deviceId: 'host-1', name: 'Workstation', role: 'host', platform: 'linux',
      identityKey: 'C'.repeat(43), membershipId: 'membership-1',
    }))
    const api = new RemoteServerApi('https://remote.example.com', 'access-token-for-client', fetchImplementation)
    const peer = await api.deviceFor('host-1')
    expect(peer).toMatchObject({ deviceId: 'host-1', identityKey: 'C'.repeat(43), membershipId: 'membership-1' })
    expect(fetchImplementation.mock.calls[0]?.[0]).toBe('https://remote.example.com/api/v1/devices/host-1')
  })

  it('fetches TURN credentials for the negotiated connection', async () => {
    const fetchImplementation = vi.fn<typeof fetch>(async () => jsonResponse({
      iceServers: [{ urls: 'turn:turn.example.com:3478', username: 'user', credential: 'pass' }],
    }))
    const api = new RemoteServerApi('https://remote.example.com', 'access-token-for-client', fetchImplementation)
    const ice = await api.turnCredentials('connection-1')
    expect(ice).toEqual([{ urls: 'turn:turn.example.com:3478', username: 'user', credential: 'pass' }])
    expect(fetchImplementation.mock.calls[0]?.[0]).toBe(
      'https://remote.example.com/api/v1/turn/credentials?connection_id=connection-1',
    )
  })

  it('preserves stable Server error codes and retryability', async () => {
    const fetchImplementation = vi.fn<typeof fetch>(async () => jsonResponse({
      error: { code: 'MEMBERSHIP_REQUIRED', message: 'membership revoked', retryable: false },
    }, 403))
    const api = new RemoteServerApi('https://remote.example.com', 'access-token-for-client', fetchImplementation)
    await expect(api.deviceFor('host-1')).rejects.toMatchObject({
      code: 'MEMBERSHIP_REQUIRED',
      status: 403,
      retryable: false,
    })
  })
})

function tokenPair(suffix: string) {
  return {
    accessToken: `access-${suffix}-token`,
    accessTokenExpiresAt: Date.now() + 60_000,
    refreshToken: `refresh-${suffix}-token`,
    refreshTokenExpiresAt: Date.now() + 120_000,
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}
