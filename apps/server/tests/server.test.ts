import { runScenarios, scenarioName } from '../../../scripts/test-scenarios.mjs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID, createHmac } from 'node:crypto'
import { once } from 'node:events'
import { createConnection } from 'node:net'
import { request as httpRequest } from 'node:http'
import { WebSocket } from 'ws'
import { MAX_CONTROL_FRAME_BYTES, createControlFrame } from '@ds-harness-remote/protocol'
import { NoiseIkSession, createNoisePrologue, generateKeyPair, toBase64Url, fromBase64Url } from '../../../packages/crypto/src/index.js'
import { AdaptiveTransport, RelayTransport, stunOnlyIceServers } from '../../../packages/webrtc/src/index.js'
import { RemoteServerApi } from '../../../packages/app-core/src/services/api'
import { ClientSecureTransport } from '../../../packages/plugin/src/client-secure-transport.js'
import { ClientServerApi, HostServerApi } from '../../../packages/plugin/src/server-api.js'
import { IdentityStore } from '../../../packages/plugin/src/identity-store.js'
import { ServerCredentialStore } from '../../../packages/plugin/src/server-credentials.js'
import {
  createRemoteServer,
  normalizeGatewayOptions,
  normalizeMaxFramesPerSec,
  normalizeIp,
  normalizeTrustedProxyIps,
  parseHelloTimeout,
  parseHeartbeatInterval,
  parseHeartbeatDisconnect,
  parseMaxFramesPerSec,
  parseMaxUploadBytes,
  type Config,
} from '../src/server.js'
import {
  Logger,
  redactSensitive,
  parseLogLevel,
  type LogEntry,
} from '../src/logger.js'
import { MAX_ICE_CANDIDATES_PER_CONNECTION } from '../src/gateway.js'
import { parseIceConfig } from '../src/ice.js'

const account = 'owner@example.com', password = 'local-test-password'
let app: ReturnType<typeof createRemoteServer>, dir: string, base: string, accountToken: string
const sockets: WebSocket[] = []
const secureClients: ClientSecureTransport[] = []
const noiseSessions: NoiseIkSession[] = []
async function request(path: string, method = 'GET', body?: unknown, token?: string, headers = {}) {
  const response = await fetch(`${base}/api/v1${path}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return { status: response.status, data: await response.json(), headers: response.headers }
}
async function rawJsonRequest(path: string, body: string | Uint8Array, token?: string) {
  const response = await fetch(`${base}/api/v1${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body,
  })
  return { status: response.status, data: await response.json() }
}
async function start(pass = password, trustedProxyIps: readonly string[] = [], configOverrides: Partial<Config> = {}) {
  app = createRemoteServer({ account, password: pass, dataFile: join(dir, 'state.json'), publicUrl: 'http://localhost:8080', trustedProxyIps, ...configOverrides })
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening')
  base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
}
/** Send a raw HTTP/1.1 request so duplicate header lines stay separate (fetch merges them). */
async function rawStatus(headerLines: string[], path = '/api/v1/auth/me'): Promise<number> {
  const port = (app.server.address() as { port: number }).port
  const crlf = String.fromCharCode(13, 10)
  const lines = [
    `GET ${path} HTTP/1.1`,
    `Host: 127.0.0.1:${port}`,
    ...headerLines,
    `Connection: ${path === '/ws/v1/connect' ? 'Upgrade' : 'close'}`,
    '',
    '',
  ]
  return await new Promise<number>((resolve, reject) => {
    const socket = createConnection(port, '127.0.0.1')
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('raw request timed out')) }, 5000)
    let buffer = ''
    socket.on('connect', () => socket.write(lines.join(crlf)))
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8')
      const match = /^HTTP[/]1[.][01] ([0-9]{3})/.exec(buffer)
      if (!match) return
      clearTimeout(timer); socket.destroy(); resolve(Number(match[1]))
    })
    socket.on('error', error => { clearTimeout(timer); reject(error) })
  })
}
async function device(role: 'host' | 'client' = 'client') {
  const keys = generateKeyPair()
  const descriptor = { deviceId: randomUUID(), identityKey: keys.publicKey, name: 'test-device', role, platform: 'linux', clientVersion: '0.4.15' }
  const result = await request('/devices/register', 'POST', { v: 1, device: descriptor }, accountToken)
  expect(result.status).toBe(200)
  return { ...descriptor, keys, ...result.data }
}
class Wire {
  messages: any[] = []
  waiters: (() => void)[] = []
  constructor(readonly ws: WebSocket) { ws.on('message', raw => { this.messages.push(JSON.parse(raw.toString())); for (const notify of this.waiters.splice(0)) notify() }) }
  send(type: Parameters<typeof createControlFrame>[0], payload: unknown) { this.ws.send(JSON.stringify(createControlFrame(type, payload))) }
  async next(type: string): Promise<any> {
    const until = Date.now() + 3000
    while (Date.now() < until) {
      const idx = this.messages.findIndex(m => m.type === type)
      if (idx >= 0) return this.messages.splice(idx, 1)[0].payload
      await new Promise<void>(resolve => { const timer = setTimeout(resolve, 50); this.waiters.push(() => { clearTimeout(timer); resolve() }) })
    }
    throw new Error(`Missing frame ${type}`)
  }
}
const fullCapabilities = ['transport.lan', 'transport.p2p', 'transport.turn', 'transport.relay']
const fullPreferredTransports = ['lan', 'p2p', 'turn', 'relay']
async function socket(d: Awaited<ReturnType<typeof device>>, overrides = {}) {
  const ws = new WebSocket(base.replace('http:', 'ws:') + '/ws/v1/connect'); sockets.push(ws)
  const wire = new Wire(ws); await once(ws, 'open')
  wire.send('hello', { role: d.role, deviceId: d.deviceId, accessToken: d.accessToken, protocols: [1], capabilities: fullCapabilities, clientVersion: d.clientVersion, ...overrides })
  return wire
}
async function connection(options: { hostCapabilities?: string[]; clientCapabilities?: string[]; preferredTransports?: string[] } = {}) {
  const h = await device('host'), c = await device()
  const host = await socket(h, options.hostCapabilities === undefined ? {} : { capabilities: options.hostCapabilities })
  const client = await socket(c, options.clientCapabilities === undefined ? {} : { capabilities: options.clientCapabilities })
  const ack = await host.next('hello.ack')
  expect(ack).toMatchObject({ webrtcEnabled: (options.hostCapabilities ?? fullCapabilities).some(capability => capability === 'transport.lan' || capability === 'transport.p2p') })
  expect(ack.capabilities).toEqual(expect.arrayContaining(['transport.relay']))
  await client.next('hello.ack')
  client.send('connect.request', { hostDeviceId: h.deviceId, preferredTransports: options.preferredTransports ?? ['relay'] })
  const incoming = await host.next('connect.incoming')
  expect(incoming.clientIdentityKey).toBe(c.identityKey)
  host.send('connect.accepted', { connectionId: incoming.connectionId })
  const accepted = await client.next('connect.accepted')
  return { h, c, host, client, connectionId: accepted.connectionId, incoming, accepted }
}
async function handshake(ctx: Awaited<ReturnType<typeof connection>>) {
  const { h, c, host, client, connectionId } = ctx
  const prologue = createNoisePrologue(connectionId, h.deviceId, c.deviceId)
  const initiator = new NoiseIkSession({ role: 'initiator', localPrivateKey: c.keys.privateKey, localPublicKey: c.identityKey, remotePublicKey: h.identityKey, prologue })
  const responder = new NoiseIkSession({ role: 'responder', localPrivateKey: h.keys.privateKey, localPublicKey: h.identityKey, remotePublicKey: c.identityKey, prologue })
  noiseSessions.push(initiator, responder)
  client.send('secure.handshake', { connectionId, targetDeviceId: h.deviceId, step: 1, data: toBase64Url(initiator.writeHandshake()) })
  responder.readHandshake(fromBase64Url((await host.next('secure.handshake')).data))
  host.send('secure.handshake', { connectionId, targetDeviceId: c.deviceId, step: 2, data: toBase64Url(responder.writeHandshake()) })
  initiator.readHandshake(fromBase64Url((await client.next('secure.handshake')).data))
  return { initiator, responder }
}
async function secureConnection() {
  const h = await device('host'), c = await device(), host = await socket(h)
  await host.next('hello.ack')
  const relay = new RelayTransport(base.replace('http:', 'ws:') + '/ws/v1/connect', {
    role: 'client', deviceId: c.deviceId, accessToken: c.accessToken, targetDeviceId: h.deviceId,
  })
  const secure = new ClientSecureTransport(relay, {
    schemaVersion: 1, deviceId: c.deviceId, name: c.name, ...c.keys, fingerprint: 'test-client',
  }, {
    deviceId: h.deviceId, name: h.name, platform: h.platform, publicKey: h.identityKey,
    fingerprint: 'test-host', trustedAt: Date.now(),
  })
  secureClients.push(secure)
  const received: string[] = []
  secure.onMessage(data => received.push(new TextDecoder().decode(data)))
  const connecting = secure.connect().then(() => undefined, error => error as Error)
  const incoming = await host.next('connect.incoming')
  const connectionId: string = incoming.connectionId
  host.send('connect.accepted', { connectionId })
  const responder = new NoiseIkSession({
    role: 'responder', localPrivateKey: h.keys.privateKey, localPublicKey: h.identityKey,
    remotePublicKey: c.identityKey, prologue: createNoisePrologue(connectionId, h.deviceId, c.deviceId),
  })
  noiseSessions.push(responder)
  const first = await host.next('secure.handshake')
  expect(first).toMatchObject({ connectionId, targetDeviceId: h.deviceId, step: 1 })
  responder.readHandshake(fromBase64Url(first.data))
  host.send('secure.handshake', { connectionId, targetDeviceId: c.deviceId, step: 2, data: toBase64Url(responder.writeHandshake()) })
  const error = await connecting
  if (error) throw error
  return { h, c, host, secure, responder, connectionId, received }
}
const prepareScenario1 = async () => {
  dir = mkdtempSync(join(tmpdir(), 'dsh-server-'))
  await start()
  accountToken = (await request('/auth/login', 'POST', { email: account, password })).data.token
}
beforeEach(prepareScenario1)
const cleanupScenario2 = async () => {
  for (const secure of secureClients.splice(0)) await secure.close()
  for (const noise of noiseSessions.splice(0)) noise.destroy()
  for (const ws of sockets.splice(0)) ws.terminate()
  await app.close()
  rmSync(dir, { recursive: true, force: true })
}
afterEach(cleanupScenario2)

describe('account and device authorization', () => {
  it('returns complete authorized Host descriptors only to device clients and keeps the legacy list keyless', async () => {
    const client = await device()
    const directory = (token?: string) => request('/device-directory', 'GET', undefined, token)
    expect((await directory()).status).toBe(401)
    expect((await directory(client.accessToken)).data).toEqual({ items: [], unavailableDeviceIds: [] })
    const hosts = [await device('host'), await device('host')]
    const details = []
    for (const host of hosts) {
      expect((await directory(host.accessToken)).status).toBe(403)
      const detail = await request(`/devices/${host.deviceId}`, 'GET', undefined, client.accessToken)
      expect(detail.data).toMatchObject({ identityKey: host.identityKey, online: false, membershipId: expect.any(String) })
      details.push(detail.data)
    }
    const result = await directory(client.accessToken)
    expect(result.status).toBe(200)
    expect(result.data.items).toHaveLength(hosts.length)
    expect(result.data).toEqual({ items: expect.arrayContaining(details), unavailableDeviceIds: [] })
    const mobile = await new RemoteServerApi(base, client.accessToken).deviceDirectory()
    expect(mobile.items.map(item => item.identityKey).sort()).toEqual(hosts.map(host => host.identityKey).sort())
    expect(mobile.items.every(item => !item.trusted && !item.online)).toBe(true)
    const legacy = await request('/devices', 'GET', undefined, client.accessToken)
    for (const item of legacy.data.items) expect(item).not.toHaveProperty('identityKey')
  })

  it('authorizes mobile and account Host renames and rejects other device roles', async () => {
    const host = await device('host')
    const client = await device('client')
    const path = `/account/devices/${host.deviceId}`
    const rename = (token?: string) => request(path, 'PATCH', { name: '  书房电脑  ' }, token)
    expect((await rename()).status).toBe(401)
    expect((await rename(host.accessToken)).status).toBe(403)
    expect((await request(`/account/devices/${client.deviceId}`, 'PATCH', { name: 'phone' }, client.accessToken)).status).toBe(403)
    expect((await request(path, 'PATCH', { name: '中'.repeat(43) }, client.accessToken)).status).toBe(400)
    expect((await request('/devices', 'GET', undefined, client.accessToken)).data.items[0].name).toBe(host.name)
    const mobile = new RemoteServerApi(base, client.accessToken)
    expect(await mobile.renameAccountDevice(host.deviceId, '  书房电脑  ')).toEqual({ name: '书房电脑' })
    expect((await request('/devices', 'GET', undefined, client.accessToken)).data.items[0].name).toBe('书房电脑')
    expect((await rename(accountToken)).status).toBe(200)
  })
  it('enforces the 128-byte UTF-8 rename limit across POST and PATCH routes and reloads cleanly', async () => {
    const host = await device('host')
    const client = await device('client')
    const validCases = [
      { label: '100-byte-ascii', name: 'a'.repeat(100), method: 'POST' as const, path: `/devices/${host.deviceId}/name`, token: accountToken },
      { label: '128-byte-ascii', name: 'b'.repeat(128), method: 'POST' as const, path: `/devices/${host.deviceId}/name`, token: accountToken },
      { label: '42-cjk-126-bytes', name: '中'.repeat(42), method: 'POST' as const, path: `/devices/${host.deviceId}/name`, token: accountToken },
      { label: 'patch-128-byte-ascii', name: 'p'.repeat(128), method: 'PATCH' as const, path: `/account/devices/${host.deviceId}`, token: client.accessToken },
    ]
    for (const entry of validCases) {
      const res = await request(entry.path, entry.method, { name: entry.name }, entry.token)
      expect(res.status, entry.label).toBe(200)
      expect(res.data.name, entry.label).toBe(entry.name)
    }
    const lastValidName = validCases.at(-1)!.name
    const beforeInvalidState = readFileSync(join(dir, 'state.json'), 'utf8')
    const invalidCases = [
      { label: 'post-43-cjk-129-bytes', name: '中'.repeat(43), method: 'POST' as const, path: `/devices/${host.deviceId}/name`, token: accountToken },
      { label: 'post-33-emoji-132-bytes', name: '😀'.repeat(33), method: 'POST' as const, path: `/devices/${host.deviceId}/name`, token: accountToken },
      { label: 'post-129-byte-ascii', name: 'c'.repeat(129), method: 'POST' as const, path: `/devices/${host.deviceId}/name`, token: accountToken },
      { label: 'post-blank', name: '   ', method: 'POST' as const, path: `/devices/${host.deviceId}/name`, token: accountToken },
      { label: 'patch-33-emoji-132-bytes', name: '😀'.repeat(33), method: 'PATCH' as const, path: `/account/devices/${host.deviceId}`, token: client.accessToken },
    ]
    for (const entry of invalidCases) {
      const res = await request(entry.path, entry.method, { name: entry.name }, entry.token)
      expect(res.status, entry.label).toBe(400)
      expect(res.data.error.code, entry.label).toBe('INVALID_MESSAGE')
    }
    expect(readFileSync(join(dir, 'state.json'), 'utf8')).toBe(beforeInvalidState)
    await app.close()
    await start()
    const reloaded = await request('/devices', 'GET', undefined, client.accessToken)
    expect(reloaded.status).toBe(200)
    expect(reloaded.data.items.find((item: { deviceId: string }) => item.deviceId === host.deviceId)?.name).toBe(lastValidName)
  })
  it('rejects duplicate REST fields before authentication or state changes', async () => {
    const d = await device()
    const registration = JSON.stringify({ v: 1, device: {
      deviceId: randomUUID(), identityKey: generateKeyPair().publicKey,
      name: 'new-device', role: 'client', platform: 'linux', clientVersion: '0.6.4',
    } })
    const cases = [
      { path: '/auth/login', body: JSON.stringify({ email: account, password }).replace('"password":', '"password":"wrong","password":') },
      { path: '/auth/login', body: JSON.stringify({ email: account, password }).replace('"password":', '"pass\\u0077ord":"wrong","password":') },
      { path: '/devices/register', body: registration.replace('"identityKey":', '"identityKey":"wrong","identityKey":'), token: accountToken },
      { path: '/auth/refresh', body: JSON.stringify({ deviceId: d.deviceId, refreshToken: d.refreshToken }).replace('"refreshToken":', '"refreshToken":"wrong","refreshToken":') },
      { path: `/devices/${d.deviceId}/name`, body: '{"name":"first","name":"second"}', token: accountToken },
      { path: '/auth/login', body: Uint8Array.from([0xc0, 0xaf]) },
    ]
    for (const entry of cases) {
      const result = await rawJsonRequest(entry.path, entry.body, entry.token)
      expect(result.status).toBe(400)
      expect(result.data.error.code).toBe('INVALID_MESSAGE')
    }
    const devices = await request('/account/devices', 'GET', undefined, accountToken)
    expect(devices.data.items).toHaveLength(1)
    expect(devices.data.items[0].name).toBe('test-device')
  })
  it('rejects a noncanonical registered X25519 public key', async () => {
    const keys = generateKeyPair()
    const descriptor = {
      deviceId: randomUUID(), identityKey: `${keys.publicKey.slice(0, -1)}B`,
      name: 'invalid-key', role: 'client', platform: 'linux', clientVersion: '0.6.4',
    }
    const result = await request('/devices/register', 'POST', { v: 1, device: descriptor }, accountToken)
    expect(result.status).toBe(400)
    expect(result.data.error.code).toBe('INVALID_MESSAGE')
  })
  it('revokes a device through the account session and blocks re-registration', async () => {
    const keys = generateKeyPair()
    const descriptor = { deviceId: randomUUID(), identityKey: keys.publicKey, name: 'revocable-device', role: 'client' as const, platform: 'linux', clientVersion: '0.6.4' }
    const first = await request('/devices/register', 'POST', { v: 1, device: descriptor }, accountToken)
    expect(first.status).toBe(200)

    // 设备自身的 bearer token 不能调用账号级删除
    const byDevice = await request(`/account/devices/${descriptor.deviceId}`, 'DELETE', undefined, first.data.accessToken)
    expect(byDevice.status).toBe(401)
    expect(byDevice.data.error.code).toBe('ACCOUNT_AUTH_REQUIRED')

    const revoked = await request(`/account/devices/${descriptor.deviceId}`, 'DELETE', undefined, accountToken)
    expect(revoked.status).toBe(200)
    expect(revoked.data.status).toBe('revoked')

    const devices = await request('/account/devices', 'GET', undefined, accountToken)
    expect(devices.data.items.map((item: { deviceId: string }) => item.deviceId)).not.toContain(descriptor.deviceId)

    const stale = await request('/me', 'GET', undefined, first.data.accessToken)
    expect(stale.status).toBe(401)
    expect(stale.data.error.code).toBe('AUTH_INVALID')
    const refreshed = await request('/auth/refresh', 'POST', { deviceId: descriptor.deviceId, refreshToken: first.data.refreshToken })
    expect(refreshed.status).toBe(403)
    expect(refreshed.data.error.code).toBe('DEVICE_REVOKED')

    // 吊销墓碑保留：原身份、换新密钥或换角色都不能重新登记（protocol §7 的 deviceId -> identityKey 固定约束）
    const same = await request('/devices/register', 'POST', { v: 1, device: descriptor }, accountToken)
    expect(same.status).toBe(403)
    expect(same.data.error.code).toBe('DEVICE_REVOKED')
    const replacedKeys = generateKeyPair()
    const replaced = await request('/devices/register', 'POST', {
      v: 1,
      device: { ...descriptor, identityKey: replacedKeys.publicKey, role: 'host' },
    }, accountToken)
    expect(replaced.status).toBe(403)
    expect(replaced.data.error.code).toBe('DEVICE_REVOKED')

    // 重复撤销被墓碑拦截，不会被清除
    const twice = await request(`/account/devices/${descriptor.deviceId}`, 'DELETE', undefined, accountToken)
    expect(twice.status).toBe(403)
    expect(twice.data.error.code).toBe('DEVICE_REVOKED')
  })
  it('keeps another instance authorized when an older account login resumes', async () => {
    const directory = join(dir, 'host')
    const identity = await new IdentityStore({ directory, role: 'host' }).loadOrCreate('Host')
    const store = new ServerCredentialStore(directory)
    const current = new HostServerApi(base, store)
    await current.authorizeWithAccount(identity, account, password)

    const loggedIn = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const calls: string[] = []
    const delayed = new HostServerApi(base, new ServerCredentialStore(directory), async (url, init) => {
      const path = new URL(String(url)).pathname
      calls.push(path)
      const response = await fetch(url, init)
      if (path === '/api/v1/auth/login') {
        loggedIn.resolve()
        await resume.promise
      }
      return response
    })
    const pending = delayed.authorizeWithAccount(identity, account, password)
    await Promise.race([loggedIn.promise, pending])
    let renewed: string | undefined
    try {
      await current.reauthorizeWithAccount(identity, account, password)
      renewed = (await store.load(base, identity.deviceId))?.accessToken
      expect((await request('/me', 'GET', undefined, renewed)).status).toBe(200)
    } finally {
      resume.resolve()
    }
    await expect(pending).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' })
    const saved = await store.load(base, identity.deviceId)
    expect(saved?.accessToken === renewed).toBe(true)
    expect((await request('/me', 'GET', undefined, saved?.accessToken)).status).toBe(200)
    expect(calls).toEqual(['/api/v1/auth/login'])
  })

  it('reauthorizes an existing device without enrolling missing, mismatched or revoked identities', async () => {
    const host = await device('host')
    const wire = await socket(host, { harnessVersion: '1.0.0-rc.5' })
    await wire.next('hello.ack')
    expect((await request(`/account/devices/${host.deviceId}`, 'PATCH', { name: 'renamed-headless-host' }, accountToken)).status).toBe(200)
    const descriptor = {
      deviceId: host.deviceId,
      identityKey: host.identityKey,
      name: host.name,
      role: 'host' as const,
      platform: host.platform,
      clientVersion: host.clientVersion,
    }
    const anonymous = await request('/devices/reauthorize', 'POST', { v: 1, device: descriptor })
    expect(anonymous.status).toBe(401)
    expect(anonymous.data.error.code).toBe('ACCOUNT_AUTH_REQUIRED')
    const deviceToken = await request('/devices/reauthorize', 'POST', { v: 1, device: descriptor }, host.accessToken)
    expect(deviceToken.status).toBe(401)
    expect(deviceToken.data.error.code).toBe('ACCOUNT_AUTH_REQUIRED')

    const disconnected = once(wire.ws, 'close')
    const renewed = await request('/devices/reauthorize', 'POST', { v: 1, device: descriptor }, accountToken)
    expect(renewed.status).toBe(200)
    const [closeCode, reason] = await disconnected
    expect(closeCode).toBe(4001)
    expect(String(reason)).toBe('AUTH_INVALID')
    expect(renewed.data).toMatchObject({
      accessToken: expect.any(String),
      accessTokenExpiresAt: expect.any(Number),
      refreshToken: expect.any(String),
      refreshTokenExpiresAt: expect.any(Number),
    })
    expect((await request('/me', 'GET', undefined, renewed.data.accessToken)).data).toMatchObject({
      deviceId: host.deviceId,
      identityKey: host.identityKey,
      role: 'host',
      name: 'renamed-headless-host',
      harnessVersion: '1.0.0-rc.5',
    })
    const stale = await request('/me', 'GET', undefined, host.accessToken)
    expect(stale.status).toBe(401)
    expect(stale.data.error.code).toBe('AUTH_INVALID')
    const devices = await request('/account/devices', 'GET', undefined, accountToken)
    expect(devices.data.items).toHaveLength(1)
    expect(devices.data.items[0]).toMatchObject({ deviceId: host.deviceId, identityKey: host.identityKey })

    const missingDescriptor = {
      ...descriptor,
      deviceId: randomUUID(),
      identityKey: generateKeyPair().publicKey,
    }
    const missing = await request('/devices/reauthorize', 'POST', { v: 1, device: missingDescriptor }, accountToken)
    expect(missing.status).toBe(404)
    expect(missing.data.error.code).toBe('DEVICE_NOT_FOUND')
    expect((await request('/account/devices', 'GET', undefined, accountToken)).data.items).toHaveLength(1)

    const changedKey = await request('/devices/reauthorize', 'POST', {
      v: 1,
      device: { ...descriptor, identityKey: generateKeyPair().publicKey },
    }, accountToken)
    expect(changedKey.status).toBe(409)
    expect(changedKey.data.error.code).toBe('PEER_IDENTITY_MISMATCH')
    const changedRole = await request('/devices/reauthorize', 'POST', {
      v: 1,
      device: { ...descriptor, role: 'client' },
    }, accountToken)
    expect(changedRole.status).toBe(409)
    expect(changedRole.data.error.code).toBe('PEER_IDENTITY_MISMATCH')
    expect((await request('/account/devices', 'GET', undefined, accountToken)).data.items[0]).toMatchObject({
      deviceId: host.deviceId,
      identityKey: host.identityKey,
      name: 'renamed-headless-host',
      harnessVersion: '1.0.0-rc.5',
    })

    expect((await request(`/account/devices/${host.deviceId}`, 'DELETE', undefined, accountToken)).status).toBe(200)
    const revoked = await request('/devices/reauthorize', 'POST', { v: 1, device: descriptor }, accountToken)
    expect(revoked.status).toBe(403)
    expect(revoked.data.error.code).toBe('DEVICE_REVOKED')

    const extra = await request('/devices/reauthorize', 'POST', { v: 1, device: descriptor, extra: true }, accountToken)
    expect(extra.status).toBe(400)
    expect(extra.data.error.code).toBe('INVALID_MESSAGE')
  })

  it('closes an online device socket and rejects its refresh token after revocation', async () => {
    const target = await device('host')
    const wire = await socket(target)
    const closed = once(wire.ws, 'close')
    const revoked = await request(`/account/devices/${target.deviceId}`, 'DELETE', undefined, accountToken)
    expect(revoked.status).toBe(200)
    const [closeCode, closeReason] = await closed
    expect(closeCode).toBe(4001)
    expect(closeReason.toString()).toBe('AUTH_INVALID')
    const refreshed = await request('/auth/refresh', 'POST', { deviceId: target.deviceId, refreshToken: target.refreshToken })
    expect(refreshed.status).toBe(403)
    expect(refreshed.data.error.code).toBe('DEVICE_REVOKED')
  })
  it('rejects revoking without an account session or for an unknown device', async () => {
    const anonymous = await request('/account/devices/does-not-exist', 'DELETE')
    expect(anonymous.status).toBe(401)
    expect(anonymous.data.error.code).toBe('ACCOUNT_AUTH_REQUIRED')
    const missing = await request('/account/devices/does-not-exist', 'DELETE', undefined, accountToken)
    expect(missing.status).toBe(404)
    expect(missing.data.error.code).toBe('DEVICE_NOT_FOUND')
  })
  it('separates account, cookie and device credentials; rejects cross-origin requests', async () => {
    expect((await request('/auth/login', 'POST', { email: account, password: 'wrong' })).status).toBe(401)
    expect((await request('/auth/login', 'POST', { email: account, password }, undefined, { Origin: 'https://attacker.example' })).status).toBe(403)
    const d = await device()
    expect((await request('/auth/me', 'GET', undefined, d.accessToken)).status).toBe(401)
    expect((await request('/devices', 'GET', undefined, accountToken)).status).toBe(401)
    expect((await request('/devices/register', 'POST', { v: 1, device: d })).status).toBe(401)
    const login = await request('/auth/login', 'POST', { email: account, password })
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!
    expect(login.headers.get('set-cookie')).toContain('HttpOnly')
    expect((await request('/account/devices', 'GET', undefined, undefined, { Cookie: cookie })).status).toBe(200)
    await request('/auth/logout', 'POST', {}, undefined, { Cookie: cookie })
    expect((await request('/auth/me', 'GET', undefined, login.data.token)).status).toBe(401)
  })
  it('pins identity and requires distinct opposite-role registration', async () => {
    const h = await device('host'), c = await device()
    const changed = { deviceId: h.deviceId, name: h.name, role: h.role, platform: h.platform, clientVersion: h.clientVersion, identityKey: c.identityKey }
    expect((await request('/devices/register', 'POST', { v: 1, device: changed }, accountToken)).data.error.code).toBe('PEER_IDENTITY_MISMATCH')
    expect((await request(`/devices/${h.deviceId}`, 'GET', undefined, c.accessToken)).data.identityKey).toBe(h.identityKey)
    expect((await request(`/devices/${c.deviceId}`, 'GET', undefined, c.accessToken)).status).toBe(403)
    const descriptor = { ...changed, deviceId: randomUUID(), identityKey: generateKeyPair().publicKey }
    expect((await request('/devices/register-owned-role', 'POST', { v: 1, device: descriptor }, h.accessToken)).status).toBe(409)
    const owned = await request('/devices/register-owned-role', 'POST', { v: 1, device: descriptor }, c.accessToken)
    expect(owned.status).toBe(200)
    expect((await request('/me', 'GET', undefined, owned.data.accessToken)).status).toBe(200)
  })
  it('rejects hijacking an existing opposite-role device via register-owned-role', async () => {
    await runScenarios([
      { name: 'client-targets-existing-host', attackerRole: 'client' as const, victimRole: 'host' as const },
      { name: 'host-targets-existing-client', attackerRole: 'host' as const, victimRole: 'client' as const },
    ].map(({ name, attackerRole, victimRole }) => ({
      name,
      run: async () => {
        const attacker = await device(attackerRole)
        const victim = await device(victimRole)
        const victimWire = await socket(victim)
        await victimWire.next('hello.ack')
        const discovered = await request(`/devices/${victim.deviceId}`, 'GET', undefined, attacker.accessToken)
        expect(discovered.status).toBe(200)
        expect(discovered.data.identityKey).toBe(victim.identityKey)
        const hijack = await request('/devices/register-owned-role', 'POST', {
          v: 1,
          device: {
            deviceId: victim.deviceId,
            identityKey: discovered.data.identityKey,
            name: 'hijacked',
            role: victimRole,
            platform: victim.platform,
            clientVersion: victim.clientVersion,
          },
        }, attacker.accessToken)
        expect(hijack.status).toBe(409)
        expect(hijack.data.error.code).toBe('INVALID_MESSAGE')
        expect((await request('/me', 'GET', undefined, victim.accessToken)).status).toBe(200)
        if (victimRole === 'client') {
          expect((await request('/devices', 'GET', undefined, victim.accessToken)).status).toBe(200)
          expect((await request('/devices', 'GET', undefined, attacker.accessToken)).status).toBe(403)
        }
        victimWire.send('ping', { nonce: 'victim-alive' })
        expect(await victimWire.next('pong')).toEqual({ nonce: 'victim-alive' })
      },
    })), async () => {
      await cleanupScenario2()
      await prepareScenario1()
    })
  })
  it('rejects reused identity keys and revoked device ids on register-owned-role', async () => {
    await runScenarios(['caller-own-key', 'active-third-device-key', 'revoked-third-device-key', 'revoked-device-id'].map(reason => ({
      name: reason,
      run: async () => {
        const caller = await device('client')
        const activeHost = await device('host')
        const revokedHost = await device('host')
        expect((await request(`/account/devices/${revokedHost.deviceId}`, 'DELETE', undefined, accountToken)).status).toBe(200)
        const targetId = reason === 'revoked-device-id' ? revokedHost.deviceId : randomUUID()
        const identityKey = reason === 'caller-own-key'
          ? caller.identityKey
          : reason === 'active-third-device-key'
            ? activeHost.identityKey
            : reason === 'revoked-third-device-key'
              ? revokedHost.identityKey
              : generateKeyPair().publicKey
        const result = await request('/devices/register-owned-role', 'POST', {
          v: 1,
          device: {
            deviceId: targetId,
            identityKey,
            name: 'reused-or-revoked',
            role: 'host',
            platform: 'linux',
            clientVersion: '0.4.15',
          },
        }, caller.accessToken)
        expect(result.status).toBe(reason === 'revoked-device-id' ? 403 : 409)
        expect(result.data.error.code).toBe(reason === 'revoked-device-id' ? 'DEVICE_REVOKED' : 'INVALID_MESSAGE')
        const listed = await request('/account/devices', 'GET', undefined, accountToken)
        expect(listed.data.items.map((item: { deviceId: string }) => item.deviceId)).not.toContain(targetId)
      },
    })), async () => {
      await cleanupScenario2()
      await prepareScenario1()
    })
  })
  it('fails closed when the authorizing device is revoked or account logs out mid-body', async () => {
    const sendSlowRegister = async (path: string, authToken: string, payload: string, onMidBody: () => Promise<void>) => {
      const bytes = Buffer.from(payload, 'utf8')
      const split = Math.floor(bytes.length / 2)
      return await new Promise<{ status: number; data: any }>((resolve, reject) => {
        const req = httpRequest(`${base}/api/v1${path}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': String(bytes.length),
            Authorization: `Bearer ${authToken}`,
          },
        }, res => {
          const chunks: Buffer[] = []
          res.on('data', chunk => chunks.push(chunk))
          res.on('end', () => resolve({
            status: res.statusCode ?? 0,
            data: JSON.parse(Buffer.concat(chunks).toString('utf8')),
          }))
        })
        req.on('error', reject)
        req.write(bytes.subarray(0, split))
        void new Promise(r => setTimeout(r, 25))
          .then(onMidBody)
          .then(() => req.end(bytes.subarray(split)))
          .catch(error => { req.destroy(); reject(error) })
      })
    }

    const caller = await device('client')
    const targetHostId = randomUUID()
    const ownedPayload = JSON.stringify({
      v: 1,
      device: {
        deviceId: targetHostId,
        identityKey: generateKeyPair().publicKey,
        name: 'raced-host',
        role: 'host',
        platform: 'linux',
        clientVersion: '0.4.15',
      },
    })
    const racedOwned = await sendSlowRegister('/devices/register-owned-role', caller.accessToken, ownedPayload, async () => {
      expect((await request(`/account/devices/${caller.deviceId}`, 'DELETE', undefined, accountToken)).status).toBe(200)
    })
    expect([401, 403]).toContain(racedOwned.status)
    expect((await request('/account/devices', 'GET', undefined, accountToken)).data.items.map((item: { deviceId: string }) => item.deviceId)).not.toContain(targetHostId)

    const login = await request('/auth/login', 'POST', { email: account, password })
    const targetClientId = randomUUID()
    const accountPayload = JSON.stringify({
      v: 1,
      device: {
        deviceId: targetClientId,
        identityKey: generateKeyPair().publicKey,
        name: 'raced-client',
        role: 'client',
        platform: 'linux',
        clientVersion: '0.4.15',
      },
    })
    const racedAccount = await sendSlowRegister('/devices/register', login.data.token, accountPayload, async () => {
      expect((await request('/auth/logout', 'POST', {}, login.data.token)).status).toBe(200)
    })
    expect(racedAccount.status).toBe(401)
    expect(racedAccount.data.error.code).toBe('ACCOUNT_AUTH_REQUIRED')
    expect((await request('/account/devices', 'GET', undefined, accountToken)).data.items.map((item: { deviceId: string }) => item.deviceId)).not.toContain(targetClientId)
  })
  it('preserves account re-registration, blocks cross-device key reuse, and rolls back failed new-device issuance', async () => {
    const existing = await device('host')
    const reenrolled = await request('/devices/register', 'POST', {
      v: 1,
      device: {
        deviceId: existing.deviceId,
        identityKey: existing.identityKey,
        name: 'renamed-host',
        role: existing.role,
        platform: existing.platform,
        clientVersion: existing.clientVersion,
      },
    }, accountToken)
    expect(reenrolled.status).toBe(200)
    expect((await request('/me', 'GET', undefined, existing.accessToken)).status).toBe(401)
    expect((await request('/me', 'GET', undefined, reenrolled.data.accessToken)).status).toBe(200)

    const reusedActive = await request('/devices/register', 'POST', {
      v: 1,
      device: {
        deviceId: randomUUID(),
        identityKey: existing.identityKey,
        name: 'duplicate-key',
        role: 'client',
        platform: 'linux',
        clientVersion: '0.4.15',
      },
    }, accountToken)
    expect(reusedActive.status).toBe(409)
    expect(reusedActive.data.error.code).toBe('PEER_IDENTITY_MISMATCH')

    const caller = await device('client')
    const retryDescriptor = {
      deviceId: randomUUID(),
      identityKey: generateKeyPair().publicKey,
      name: 'rollback-host',
      role: 'host' as const,
      platform: 'linux' as const,
      clientVersion: '0.4.15',
    }
    const saveSpy = vi.spyOn(app.store as unknown as { save: () => void }, 'save').mockImplementationOnce(() => {
      throw new Error('simulated disk error')
    })
    try {
      const failed = await request('/devices/register-owned-role', 'POST', { v: 1, device: retryDescriptor }, caller.accessToken)
      expect(failed.status).toBe(500)
    } finally {
      saveSpy.mockRestore()
    }
    const retried = await request('/devices/register-owned-role', 'POST', { v: 1, device: retryDescriptor }, caller.accessToken)
    expect(retried.status).toBe(200)
    expect((await request('/me', 'GET', undefined, retried.data.accessToken)).status).toBe(200)
  })
  it('recovers a lost refresh response across restart without invalidating the successor', async () => {
    const d = await device()
    const saved = readFileSync(join(dir, 'state.json'), 'utf8')
    expect(saved).not.toContain(d.refreshToken); expect(saved).not.toContain(d.accessToken); expect(saved).not.toContain(password)
    await app.close(); await start()
    expect((await request('/devices', 'GET', undefined, d.accessToken)).status).toBe(200)
    // Discard the successful response body, as when the link drops after commit.
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest(base + '/api/v1/auth/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' } }, res => {
        const status = res.statusCode
        res.destroy()
        if (status === 200) resolve()
        else reject(new Error('Expected successful rotation before response loss'))
      })
      req.on('error', reject)
      req.end(JSON.stringify({ deviceId: d.deviceId, refreshToken: d.refreshToken }))
    })
    await app.close(); await start()
    const rotated = await request('/auth/refresh', 'POST', { deviceId: d.deviceId, refreshToken: d.refreshToken })
    expect(rotated.status).toBe(200)
    expect(rotated.data.refreshTokenExpiresAt).toBe(d.refreshTokenExpiresAt)
    const retries = await Promise.all(Array.from({ length: 3 }, () => request('/auth/refresh', 'POST', { deviceId: d.deviceId, refreshToken: d.refreshToken })))
    for (const retry of retries) { expect(retry.status).toBe(200); expect(retry.data).toEqual(rotated.data) }
    expect((await request('/devices', 'GET', undefined, rotated.data.accessToken)).status).toBe(200)
    const next = await request('/auth/refresh', 'POST', { deviceId: d.deviceId, refreshToken: rotated.data.refreshToken })
    expect(next.status).toBe(200)
    expect((await request('/auth/refresh', 'POST', { deviceId: d.deviceId, refreshToken: d.refreshToken })).status).toBe(401)
    expect((await request('/devices', 'GET', undefined, next.data.accessToken)).status).toBe(200)
    const persisted = readFileSync(join(dir, 'state.json'), 'utf8')
    for (const value of [d.accessToken, d.refreshToken, rotated.data.accessToken, rotated.data.refreshToken, next.data.refreshToken]) {
      expect(persisted).not.toContain(value)
    }
  })
  it('lets the Plugin recover a dropped refresh response without signing in again, even after access expiry', async () => {
    await runScenarios([0, 2 * 60 * 60_000].map(delay => ({
      name: delay === 0 ? 'immediate retry' : 'two hours offline', run: async () => {
        const identity = await new IdentityStore({ directory: join(dir, `identity-${delay}`) }).loadOrCreate('test')
        const credentials = new ServerCredentialStore(join(dir, `client-${delay}`))
        let loseResponse = true, logins = 0, registrations = 0
        const api = new ClientServerApi(base, credentials, async (url, init) => {
          if (url.endsWith('/auth/login')) logins++
          if (url.endsWith('/devices/register')) registrations++
          const response = await fetch(url, init)
          if (loseResponse && url.endsWith('/auth/refresh')) {
            loseResponse = false
            expect(response.status).toBe(200)
            await response.arrayBuffer()
            throw new TypeError('Simulated response loss after Server commit')
          }
          return response
        })
        await api.authorizeWithAccount(identity, account, password)
        const before = await credentials.load(base, identity.deviceId)
        await expect(api.refreshCredentials()).rejects.toMatchObject({ code: 'CONNECTION_FAILED', phase: 'credential_refresh' })
        expect(await credentials.load(base, identity.deviceId)).toEqual(before)
        const now = Date.now() + delay
        const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
        try {
          if (delay === 0) await api.refreshCredentials()
          else expect((await api.authenticate(identity)).accessTokenExpiresAt).toBeGreaterThan(now)
          await expect(api.listDevices()).resolves.toEqual([])
          const recovered = await credentials.load(base, identity.deviceId)
          expect(recovered?.refreshToken).not.toBe(before?.refreshToken)
          expect(recovered?.accessTokenExpiresAt).toBeGreaterThan(now)
          expect(recovered?.refreshTokenExpiresAt).toBe(before?.refreshTokenExpiresAt)
          expect(logins).toBe(1); expect(registrations).toBe(1)
        } finally { clock.mockRestore() }
      },
    })))
  })
  it('invalidates credentials when the configured password changes', async () => {
    const d = await device(); await app.close(); await start('a-different-password')
    expect((await request('/devices', 'GET', undefined, d.accessToken)).status).toBe(401)
    expect((await request('/auth/refresh', 'POST', { deviceId: d.deviceId, refreshToken: d.refreshToken })).status).toBe(401)
  })
})
describe('control authorization and encrypted relay', () => {
  it('negotiates ICE prefetch only for an opting-in WebRTC Host', async () => {
    const capability = 'transport.ice.prefetch.v1'
    const capabilities = [...fullCapabilities, capability]
    const host = await socket(await device('host'), { capabilities })
    const client = await socket(await device(), { capabilities })
    const legacy = await socket(await device('host'))
    const relay = await socket(await device('host'), { capabilities: ['transport.relay', capability] })
    expect((await host.next('hello.ack')).capabilities).toContain(capability)
    for (const other of [client, legacy, relay]) expect((await other.next('hello.ack')).capabilities).not.toContain(capability)
  })
  it('closes an established connection on restart without a spurious connection failure', async () => {
    const ctx = await connection()
    await handshake(ctx)
    const info = vi.spyOn(app.gateway.logger, 'info')
    const hostClose = once(ctx.host.ws, 'close')
    const clientClose = once(ctx.client.ws, 'close')
    await app.close()
    await Promise.all([hostClose, clientClose])
    await vi.waitFor(() => expect(info.mock.calls.filter(([event]) => event === 'ws_connection_closed')).toHaveLength(2))
    expect(info.mock.calls.filter(([event]) => event === 'ws_peer_disconnected')).toEqual([])
    expect(ctx.host.messages.filter(frame => frame.type === 'error')).toEqual([])
    expect(ctx.client.messages.filter(frame => frame.type === 'error')).toEqual([])
    await start()
    const host = await socket(ctx.h)
    const client = await socket(ctx.c)
    expect((await host.next('hello.ack')).capabilities).not.toContain('transport.webrtc.resume.v1')
    await client.next('hello.ack')
    client.send('relay', { connectionId: ctx.connectionId, targetDeviceId: ctx.h.deviceId, counter: 0, ciphertext: 'AQIDBA' })
    expect((await client.next('error')).code).toBe('CONNECTION_NOT_FOUND')
    client.send('connect.request', { hostDeviceId: ctx.h.deviceId, preferredTransports: ['relay'] })
    const incoming = await host.next('connect.incoming')
    expect(incoming.connectionId).not.toBe(ctx.connectionId)
  })
  it('drops an established link when the Host control TCP socket fails', async () => {
    const ctx = await connection()
    await handshake(ctx)
    ctx.host.ws.terminate()
    expect((await ctx.client.next('error'))).toMatchObject({
      code: 'CONNECTION_FAILED', connectionId: ctx.connectionId, retryable: true,
    })
    ctx.client.send('relay', {
      connectionId: ctx.connectionId, targetDeviceId: ctx.h.deviceId, counter: 0, ciphertext: 'AQIDBA',
    })
    ctx.client.send('ping', { nonce: 'stale-link-barrier' })
    expect(await ctx.client.next('pong')).toEqual({ nonce: 'stale-link-barrier' })
    expect(ctx.client.messages.filter(frame => frame.type === 'error')).toEqual([])
    expect(ctx.host.messages.filter(frame => frame.type === 'relay')).toEqual([])
  })
  it('requires the complete native origin when NetStack omits the WebSocket port', async () => {
    const hint = 'X-DSH-Native-Origin: http://localhost:8080'
    await runScenarios([
      { name: 'browser-same-origin', headers: ['Origin: http://localhost:8080'], status: 101 },
      { name: 'native-without-origin', headers: [], status: 101 },
      { name: 'harmony-with-complete-origin', headers: ['Origin: http://localhost', hint], status: 101 },
      { name: 'missing-native-header', headers: ['Origin: http://localhost'], status: 403 },
      { name: 'wrong-native-port', headers: ['Origin: http://localhost', 'X-DSH-Native-Origin: http://localhost:8081'], status: 403 },
      { name: 'wrong-origin-host', headers: ['Origin: http://example.test', hint], status: 403 },
      { name: 'wrong-origin-scheme', headers: ['Origin: https://localhost', hint], status: 403 },
      { name: 'duplicate-native-header', headers: ['Origin: http://localhost', hint, hint], status: 403 },
    ].map(({ name, headers, status }) => ({
      name,
      run: async () => {
        expect(await rawStatus([
          'Upgrade: websocket',
          'Sec-WebSocket-Version: 13',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          ...headers,
        ], '/ws/v1/connect')).toBe(status)
      },
    })))
  })

  it('rejects invalid Control messages at the WebSocket boundary', async () => {
    await runScenarios(['unsupported-version', 'binary-control', 'oversized-control', 'unknown-frame-type', 'duplicate-payload-field', 'noncanonical-handshake'].map(reason => ({
      name: reason,
      run: async () => {
        const wire = await socket(await device())
        await wire.next('hello.ack')
        const closed = once(wire.ws, 'close')
        const frame = {
          ...createControlFrame(reason === 'noncanonical-handshake' ? 'secure.handshake' : 'ping',
            reason === 'noncanonical-handshake'
              ? { connectionId: randomUUID(), targetDeviceId: randomUUID(), step: 1, data: 'AQIDBB' }
              : { nonce: reason === 'oversized-control' ? 'a'.repeat(MAX_CONTROL_FRAME_BYTES) : 'test' }),
          ...(reason === 'unsupported-version' ? { v: 2 } : {}),
          ...(reason === 'unknown-frame-type' ? { type: 'unknown' } : {}),
        }
        const encoded = JSON.stringify(frame)
        wire.ws.send(reason === 'duplicate-payload-field'
          ? encoded.replace('"nonce":', '"nonce":"other","nonce":')
          : encoded, { binary: reason === 'binary-control' })
        expect((await wire.next('error')).code).toBe(reason === 'unsupported-version' ? 'UNSUPPORTED_VERSION' : 'INVALID_MESSAGE')
        expect((await closed)[0]).toBe(4001)
      },
    })), async () => {
      await cleanupScenario2()
      await prepareScenario1()
    })
  })
  it('validates Control WebSocket JSON, duplicate v keys, integer versions and raw Buffer boundaries', async () => {
    const pingJson = JSON.stringify(createControlFrame('ping', { nonce: 'test' }))
    const wireCases: Array<{ name: string; payload: string; expectedCode: 'INVALID_MESSAGE' | 'UNSUPPORTED_VERSION' }> = [
      { name: 'duplicate-top-level-v', payload: pingJson.replace('"v":1', '"v":1,"v":2'), expectedCode: 'INVALID_MESSAGE' },
      { name: 'escaped-duplicate-top-level-v', payload: pingJson.replace('"v":1', '"v":1,"\\u0076":2'), expectedCode: 'INVALID_MESSAGE' },
      { name: 'truthy-number', payload: '1', expectedCode: 'INVALID_MESSAGE' },
      { name: 'truthy-boolean', payload: 'true', expectedCode: 'INVALID_MESSAGE' },
      { name: 'truthy-array', payload: '[]', expectedCode: 'INVALID_MESSAGE' },
      { name: 'truthy-string', payload: '"hello"', expectedCode: 'INVALID_MESSAGE' },
      { name: 'missing-v', payload: '{}', expectedCode: 'INVALID_MESSAGE' },
      { name: 'string-v', payload: '{"v":"1"}', expectedCode: 'INVALID_MESSAGE' },
      { name: 'float-v', payload: '{"v":1.5}', expectedCode: 'INVALID_MESSAGE' },
      { name: 'null-v', payload: '{"v":null}', expectedCode: 'INVALID_MESSAGE' },
      { name: 'unsupported-v-2', payload: pingJson.replace('"v":1', '"v":2'), expectedCode: 'UNSUPPORTED_VERSION' },
      { name: 'unsupported-v-0', payload: pingJson.replace('"v":1', '"v":0'), expectedCode: 'UNSUPPORTED_VERSION' },
      { name: 'unsupported-v-negative', payload: pingJson.replace('"v":1', '"v":-1'), expectedCode: 'UNSUPPORTED_VERSION' },
    ]
    await runScenarios(wireCases.map(entry => ({
      name: entry.name,
      run: async () => {
        const wire = await socket(await device())
        await wire.next('hello.ack')
        const closed = once(wire.ws, 'close')
        wire.ws.send(entry.payload)
        expect((await wire.next('error')).code).toBe(entry.expectedCode)
        expect((await closed)[0]).toBe(4001)
      },
    })), async () => {
      await cleanupScenario2()
      await prepareScenario1()
    })

    const rawCases: Array<{ name: string; raw: unknown }> = [
      { name: 'invalid-utf8-buffer', raw: Buffer.from([0x7b, 0x22, 0x76, 0x22, 0x3a, 0x32, 0xff, 0x7d]) },
      { name: 'buffer-array', raw: [Buffer.from('{"v":2}')] },
      { name: 'array-buffer', raw: Uint8Array.from(Buffer.from('{"v":2}')).buffer },
    ]
    await runScenarios(rawCases.map(entry => ({
      name: entry.name,
      run: async () => {
        const d = await device()
        const wire = await socket(d)
        await wire.next('hello.ack')
        const closed = once(wire.ws, 'close')
        const peer = app.gateway.peers.get(d.deviceId)
        expect(peer).toBeDefined()
        peer!.ws.emit('message', entry.raw, false)
        expect((await wire.next('error')).code).toBe('INVALID_MESSAGE')
        expect((await closed)[0]).toBe(4001)
      },
    })), async () => {
      await cleanupScenario2()
      await prepareScenario1()
    })
  })
  it('relays real Noise IK ciphertext and rejects replay', async () => {
    const ctx = await connection(), { initiator, responder } = await handshake(ctx)
    const ciphertext = toBase64Url(initiator.encrypt(new TextEncoder().encode('private prompt')))
    const payload = { connectionId: ctx.connectionId, targetDeviceId: ctx.h.deviceId, counter: 0, ciphertext }
    ctx.client.send('relay', payload)
    const received = await ctx.host.next('relay')
    expect(received.ciphertext).not.toContain('private prompt')
    expect(new TextDecoder().decode(responder.decrypt(fromBase64Url(received.ciphertext)))).toBe('private prompt')
    ctx.client.send('relay', payload)
    expect((await ctx.client.next('error')).code).toBe('INVALID_MESSAGE')
  })
  it('rejects unauthorized relay routes', async () => {
    const rows = ['wrong-target', 'third-device', 'unknown-connection', 'before-handshake'] as const
    await runScenarios(
      rows.map((row, index) => {
        const reason = row
        return {
          name: scenarioName('rejects unauthorized relay: %s', row, index),
          run: async () => {
            const ctx = await connection()
            if (reason !== 'before-handshake') await handshake(ctx)
            const attacker = reason === 'third-device' ? await socket(await device()) : ctx.client
            if (reason === 'third-device') await attacker.next('hello.ack')
            attacker.send('relay', {
              connectionId: reason === 'unknown-connection' ? randomUUID() : ctx.connectionId,
              targetDeviceId: reason === 'wrong-target' ? randomUUID() : ctx.h.deviceId,
              counter: 0,
              ciphertext: 'AQIDBA',
            })
            expect((await attacker.next('error')).code).toBe(reason === 'before-handshake' ? 'INVALID_MESSAGE' : 'CONNECTION_NOT_FOUND')
            ctx.host.send('ping', { nonce: 'route-check' })
            await ctx.host.next('pong')
            expect(ctx.host.messages.filter((m) => m.type === 'relay')).toHaveLength(0)
          },
        }
      }),
      async () => {
        await cleanupScenario2()
        await prepareScenario1()
      },
    )
  })
  it('closes the production Client secure channel after relayed tampering or ciphertext replay', async () => {
    await runScenarios(['tamper', 'replay-with-new-counter'].map(reason => ({
      name: reason,
      run: async () => {
        const ctx = await secureConnection()
        await ctx.secure.send(new TextEncoder().encode('synthetic request'))
        const request = await ctx.host.next('relay')
        expect(new TextDecoder().decode(ctx.responder.decrypt(fromBase64Url(request.ciphertext)))).toBe('synthetic request')
        const ciphertext = ctx.responder.encrypt(new TextEncoder().encode('synthetic response'))
        const payload = { connectionId: ctx.connectionId, targetDeviceId: ctx.c.deviceId, counter: 0, ciphertext: toBase64Url(ciphertext) }
        if (reason === 'replay-with-new-counter') {
          ctx.host.send('relay', payload)
          await expect.poll(() => ctx.received, { timeout: 3000, interval: 50 }).toEqual(['synthetic response'])
          payload.counter = 1
        } else {
          ciphertext[ciphertext.length - 1]! ^= 1
          payload.ciphertext = toBase64Url(ciphertext)
        }
        const before = ctx.secure.getStats().bytesReceived ?? 0
        ctx.host.send('relay', payload)
        await expect.poll(() => ctx.secure.getStats().bytesReceived, { timeout: 3000, interval: 50 })
          .toBe(before + fromBase64Url(payload.ciphertext).byteLength)
        await expect.poll(() => ctx.secure.getStats().connected, { timeout: 3000, interval: 50 }).toBe(false)
        expect(ctx.received).toEqual(reason === 'tamper' ? [] : ['synthetic response'])
        await expect(ctx.secure.send(new Uint8Array([1]))).rejects.toThrow('The authenticated Noise channel is not connected.')
        // The Host keeps its Control socket after one Client channel fails.
        ctx.host.send('ping', { nonce: 'host-still-online' })
        expect(await ctx.host.next('pong')).toEqual({ nonce: 'host-still-online' })
      },
    })), async () => {
      await cleanupScenario2()
      await prepareScenario1()
    })
  }, 15000)
  it('rejects a relayed initiator whose static identity or connection prologue differs from local trust', async () => {
    await runScenarios(['wrong-static-key', 'wrong-prologue'].map(reason => ({
      name: reason,
      run: async () => {
        const ctx = await connection()
        const prologue = createNoisePrologue(ctx.connectionId, ctx.h.deviceId, ctx.c.deviceId)
        const initiator = new NoiseIkSession({
          role: 'initiator', localPrivateKey: ctx.c.keys.privateKey, localPublicKey: ctx.c.identityKey,
          remotePublicKey: ctx.h.identityKey, prologue,
        })
        const responder = new NoiseIkSession({
          role: 'responder', localPrivateKey: ctx.h.keys.privateKey, localPublicKey: ctx.h.identityKey,
          remotePublicKey: reason === 'wrong-static-key' ? generateKeyPair().publicKey : ctx.c.identityKey,
          prologue: reason === 'wrong-prologue' ? createNoisePrologue(randomUUID(), ctx.h.deviceId, ctx.c.deviceId) : prologue,
        })
        noiseSessions.push(initiator, responder)
        ctx.client.send('secure.handshake', {
          connectionId: ctx.connectionId, targetDeviceId: ctx.h.deviceId, step: 1, data: toBase64Url(initiator.writeHandshake()),
        })
        const received = await ctx.host.next('secure.handshake')
        const read = () => responder.readHandshake(fromBase64Url(received.data))
        if (reason === 'wrong-static-key') expect(read).toThrow(/static key/)
        else expect(read).toThrow()
        expect(responder.complete).toBe(false)
        expect(() => responder.encrypt(new Uint8Array([1]))).toThrow()
        ctx.client.send('relay', {
          connectionId: ctx.connectionId, targetDeviceId: ctx.h.deviceId, counter: 0, ciphertext: 'AQIDBA',
        })
        expect((await ctx.client.next('error')).code).toBe('INVALID_MESSAGE')
        ctx.host.send('ping', { nonce: 'handshake-check' })
        await ctx.host.next('pong')
        expect(ctx.host.messages.filter(m => m.type === 'relay')).toHaveLength(0)
      },
    })), async () => {
      await cleanupScenario2()
      await prepareScenario1()
    })
  })
  it('rejects account tokens and mismatched device roles in hello', async () => {
    const d = await device()
    expect((await (await socket(d, { accessToken: accountToken })).next('error')).code).toBe('AUTH_INVALID')
    expect((await (await socket(d, { role: 'host' })).next('error')).code).toBe('AUTH_INVALID')
  })
  it('replaces a Host socket with 4003 without removing the new connection', async () => {
    const h = await device('host'), old = await socket(h); await old.next('hello.ack')
    const closed = once(old.ws, 'close'), current = await socket(h)
    await current.next('hello.ack'); expect((await closed)[0]).toBe(4003)
    current.send('ping', { nonce: 'new-socket' }); expect(await current.next('pong')).toEqual({ nonce: 'new-socket' })
  })
  it('allows parallel Client control sockets with per-socket isolation, modern racing, and full revocation teardown', async () => {
    const hostA = await device('host'), hostB = await device('host'), legacyHost = await device('host')
    const client = await device('client')
    const hA = await socket(hostA, { clientVersion: '0.2.15' }); await hA.next('hello.ack')
    const hB = await socket(hostB, { clientVersion: '0.2.15' }); await hB.next('hello.ack')
    const hLegacy = await socket(legacyHost, { clientVersion: '0.2.14' }); await hLegacy.next('hello.ack')

    const cA = await socket(client); await cA.next('hello.ack')
    const cB = await socket(client); await cB.next('hello.ack')
    const cRace = await socket(client); await cRace.next('hello.ack')
    const cLegacy = await socket(client); await cLegacy.next('hello.ack')

    // Multi-host concurrent links from the same clientDeviceId advertise parallelConnections: true on modern Hosts.
    cA.send('connect.request', { hostDeviceId: hostA.deviceId, preferredTransports: ['lan', 'p2p', 'relay'] })
    const incA = await hA.next('connect.incoming')
    hA.send('connect.accepted', { connectionId: incA.connectionId })
    expect(await cA.next('connect.accepted')).toMatchObject({ connectionId: incA.connectionId, parallelConnections: true })

    cB.send('connect.request', { hostDeviceId: hostB.deviceId, preferredTransports: ['relay'] })
    const incB = await hB.next('connect.incoming')
    hB.send('connect.accepted', { connectionId: incB.connectionId })
    expect(await cB.next('connect.accepted')).toMatchObject({ connectionId: incB.connectionId, parallelConnections: true })

    // Legacy Host omits parallelConnections.
    cLegacy.send('connect.request', { hostDeviceId: legacyHost.deviceId, preferredTransports: ['relay'] })
    const incLegacy = await hLegacy.next('connect.incoming')
    hLegacy.send('connect.accepted', { connectionId: incLegacy.connectionId })
    const legacyAccepted = await cLegacy.next('connect.accepted')
    expect(legacyAccepted).toMatchObject({ connectionId: incLegacy.connectionId })
    expect(legacyAccepted.parallelConnections).toBeUndefined()

    // Direct + TURN provisional racing to the same modern Host does not evict before step 2 ready.
    cRace.send('connect.request', { hostDeviceId: hostA.deviceId, preferredTransports: ['turn', 'relay'] })
    const incRace = await hA.next('connect.incoming')
    hA.send('connect.accepted', { connectionId: incRace.connectionId })
    expect(await cRace.next('connect.accepted')).toMatchObject({ connectionId: incRace.connectionId, parallelConnections: true })
    expect(cA.messages.filter(m => m.type === 'error')).toHaveLength(0)

    // Complete handshake on cA (ready), then complete handshake on cRace -> replaces cA's ready link only, leaving cB intact.
    await handshake({ h: hostA, c: client, host: hA, client: cA, connectionId: incA.connectionId })
    expect(app.gateway.authorizeIce(client.deviceId, incA.connectionId)).toBe(true)
    await handshake({ h: hostA, c: client, host: hA, client: cRace, connectionId: incRace.connectionId })
    expect(await cA.next('error')).toMatchObject({ code: 'CONNECTION_REPLACED', connectionId: incA.connectionId })
    expect(cB.messages.filter(m => m.type === 'error')).toHaveLength(0)

    // Closing one Client socket drops only its link; sibling Client sockets and peers entry stay active.
    const closedLegacy = once(cLegacy.ws, 'close')
    cLegacy.ws.close()
    await closedLegacy
    expect(app.gateway.peers.has(client.deviceId)).toBe(true)
    cB.send('ping', { nonce: 'sibling-alive' })
    expect(await cB.next('pong')).toEqual({ nonce: 'sibling-alive' })

    // SLOW_CONSUMER on cRace disconnects only cRace; cB stays operational.
    const closedRace = once(cRace.ws, 'close')
    const serverLinkRace = (app.gateway as unknown as { links: Map<string, { clientPeer: { ws: object } }> }).links.get(incRace.connectionId)!
    Object.defineProperty(serverLinkRace.clientPeer.ws, 'bufferedAmount', { value: 5 * 1024 * 1024, configurable: true })
    cRace.send('ping', { nonce: 'slow-consumer-trigger' })
    await closedRace
    expect(app.gateway.authorizeIce(client.deviceId, incRace.connectionId)).toBe(false)
    cB.send('ping', { nonce: 'still-alive-after-slow' })
    expect(await cB.next('pong')).toEqual({ nonce: 'still-alive-after-slow' })

    // Excess Client sockets (>16) are rejected with RATE_LIMITED without disconnecting healthy siblings.
    const extraSockets: Awaited<ReturnType<typeof socket>>[] = []
    try {
      // Currently cA and cB are open (2 sockets). Open 14 more to reach the cap of 16.
      for (let i = 0; i < 14; i += 1) {
        const extra = await socket(client)
        await extra.next('hello.ack')
        extraSockets.push(extra)
      }
      const seventeenth = await socket(client)
      const rejected17 = once(seventeenth.ws, 'close')
      expect((await seventeenth.next('error')).code).toBe('RATE_LIMITED')
      await rejected17
      cB.send('ping', { nonce: 'still-alive-after-cap' })
      expect(await cB.next('pong')).toEqual({ nonce: 'still-alive-after-cap' })

      // Revoking the Client device tears down ALL active sockets and removes peers entry.
      const allClosed = [cA, cB, ...extraSockets].map(s => once(s.ws, 'close'))
      expect((await request('/devices/self', 'DELETE', undefined, client.accessToken)).status).toBe(200)
      await Promise.all(allClosed)
      expect(app.gateway.peers.has(client.deviceId)).toBe(false)
    } finally {
      for (const extra of extraSockets) {
        try { extra.ws.close() } catch { /* already closed */ }
      }
    }
  })
  it('checks link rate limits before dropping existing links on connect.request', async () => {
    const hostA = await device('host'), hostB = await device('host')
    const client = await device('client')
    const hA = await socket(hostA, { clientVersion: '0.2.15' }); await hA.next('hello.ack')
    const hB = await socket(hostB, { clientVersion: '0.2.15' }); await hB.next('hello.ack')

    const cB = await socket(client); await cB.next('hello.ack')
    cB.send('connect.request', { hostDeviceId: hostB.deviceId, preferredTransports: ['lan', 'p2p', 'relay'] })
    const incB = await hB.next('connect.incoming')
    hB.send('connect.accepted', { connectionId: incB.connectionId })
    await cB.next('connect.accepted')
    await handshake({ h: hostB, c: client, host: hB, client: cB, connectionId: incB.connectionId })
    expect(app.gateway.authorizeIce(client.deviceId, incB.connectionId)).toBe(true)

    // Saturate MAX_PROVISIONAL_LINKS_PER_PAIR (3) on modern hostA using sibling sockets.
    const provisionalSockets: Awaited<ReturnType<typeof socket>>[] = []
    try {
      for (let i = 0; i < 3; i += 1) {
        const s = await socket(client)
        await s.next('hello.ack')
        provisionalSockets.push(s)
        s.send('connect.request', { hostDeviceId: hostA.deviceId, preferredTransports: ['relay'] })
        await hA.next('connect.incoming')
      }

      // A 4th sibling socket hitting MAX_PROVISIONAL_LINKS_PER_PAIR fails with RATE_LIMITED
      // without disturbing cB's healthy link to hostB.
      const c4 = await socket(client)
      await c4.next('hello.ack')
      const closed4 = once(c4.ws, 'close')
      c4.send('connect.request', { hostDeviceId: hostA.deviceId, preferredTransports: ['relay'] })
      expect((await c4.next('error')).code).toBe('RATE_LIMITED')
      await closed4
      expect(app.gateway.authorizeIce(client.deviceId, incB.connectionId)).toBe(true)
      expect(hB.messages.filter(m => m.type === 'error')).toHaveLength(0)
      cB.send('relay', { connectionId: incB.connectionId, targetDeviceId: hostB.deviceId, counter: 0, ciphertext: 'AQIDBA' })
      expect(await hB.next('relay')).toMatchObject({ connectionId: incB.connectionId })

      // Re-requesting hostA on cB while hostA is rate-limited must reject with RATE_LIMITED
      // before running the old-link replacement loop (never emitting a premature CONNECTION_REPLACED).
      const closedB = once(cB.ws, 'close')
      cB.send('connect.request', { hostDeviceId: hostA.deviceId, preferredTransports: ['relay'] })
      expect((await cB.next('error')).code).toBe('RATE_LIMITED')
      expect((await hB.next('error')).code).toBe('RATE_LIMITED')
      await closedB
      expect(cB.messages.some(m => m.type === 'error' && m.payload.code === 'CONNECTION_REPLACED')).toBe(false)
      expect(hB.messages.some(m => m.type === 'error' && m.payload.code === 'CONNECTION_REPLACED')).toBe(false)
    } finally {
      for (const s of provisionalSockets) {
        try { s.ws.close() } catch { /* already closed */ }
      }
    }
  })
  it('keeps concurrent clients isolated and tears down revoked connections', async () => {
    const ctx = await connection(), second = await device(), wire = await socket(second); await wire.next('hello.ack')
    wire.send('connect.request', { hostDeviceId: ctx.h.deviceId, preferredTransports: ['relay'] })
    const incoming = await ctx.host.next('connect.incoming')
    ctx.host.send('connect.accepted', { connectionId: incoming.connectionId }); await wire.next('connect.accepted')
    expect(ctx.client.messages.filter(m => m.type === 'error')).toHaveLength(0)
    await handshake(ctx)
    const closed = once(wire.ws, 'close')
    expect((await request('/devices/self', 'DELETE', undefined, second.accessToken)).status).toBe(200)
    await closed
    expect(await ctx.host.next('error')).toMatchObject({ connectionId: incoming.connectionId })
    expect((await request('/devices', 'GET', undefined, second.accessToken)).status).toBe(401)
  })
})


describe('webrtc signaling and TURN credentials', () => {
  it('rejects a Host attempting to select fast LAN on its own', async () => {
    const h = await device('host')
    const host = await socket(h)
    await host.next('hello.ack')
    const client = await socket(await device())
    await client.next('hello.ack')
    client.send('connect.request', { hostDeviceId: h.deviceId, preferredTransports: fullPreferredTransports })
    const { connectionId } = await host.next('connect.incoming')
    host.send('connect.accepted', { connectionId, fastLan: true })
    expect((await host.next('error')).code).toBe('INVALID_MESSAGE')
  })

  it('selects fast LAN for both peers only with mutual support and a LAN route', async () => {
    const fast = [...fullCapabilities, 'transport.lan.fast.v1']
    await runScenarios(['both', 'legacy host', 'legacy client', 'relay only'].map(name => ({ name, run: async () => {
      const { incoming, accepted } = await connection({
        hostCapabilities: name === 'legacy host' ? fullCapabilities : fast,
        clientCapabilities: name === 'legacy client' ? fullCapabilities : fast,
        preferredTransports: name === 'relay only' ? ['relay'] : fullPreferredTransports,
      })
      expect(incoming.fastLan).toBe(name === 'both' ? true : undefined)
      expect(accepted.fastLan).toBe(incoming.fastLan)
    } })))
  })

  const candidate = (index: number) => ({
    candidate: `candidate:${index} 1 udp 2122260223 192.0.2.1 ${50000 + index} typ host`,
    sdpMid: '0',
    sdpMLineIndex: 0,
  })

  it('advertises the negotiated WebRTC transports and only enables TURN when configured', async () => {
    const partial = await socket(await device(), { capabilities: ['transport.p2p', 'transport.relay'] })
    expect(await partial.next('hello.ack')).toMatchObject({
      capabilities: ['transport.p2p', 'transport.relay'],
      webrtcEnabled: true,
      webrtcFallbackTimeoutMs: 3_000,
    })
    const withoutTurn = await socket(await device(), { capabilities: fullCapabilities })
    expect(await withoutTurn.next('hello.ack')).toMatchObject({
      capabilities: ['transport.lan', 'transport.p2p', 'transport.relay'],
      webrtcEnabled: true,
      webrtcFallbackTimeoutMs: 3_000,
    })
    await app.close()
    await start(password, [], {
      ice: {
        stunUrls: ['stun:stun.example.test:3478'],
        turnUrls: ['turn:turn.example.test:3478?transport=udp'],
        turnSecret: 'test-turn-secret',
        turnTtlSeconds: 120,
      },
    })
    accountToken = (await request('/auth/login', 'POST', { email: account, password })).data.token
    const withTurn = await socket(await device(), { capabilities: fullCapabilities })
    expect(await withTurn.next('hello.ack')).toMatchObject({
      capabilities: fullCapabilities,
      webrtcEnabled: true,
      webrtcFallbackTimeoutMs: 12_000,
    })
  })

  it('keeps the main connection on Relay when WebRTC is disabled', async () => {
    await app.close()
    await start(password, [], {
      webrtcEnabled: false,
      p2p: { enabled: true, history: { async record() {}, async close() {} } },
      ice: {
        stunUrls: ['stun:stun.example.test:3478'],
        turnUrls: ['turn:turn.example.test:3478'],
        turnSecret: 'test-turn-secret',
        turnTtlSeconds: 120,
      },
    })
    accountToken = (await request('/auth/login', 'POST', { email: account, password })).data.token
    expect((await request('/account/devices', 'GET', undefined, accountToken)).data.transport).toBe('relay')
    const p2pWs = new WebSocket(`${base.replace('http', 'ws')}/ws/v1/p2p`, { origin: 'http://localhost:8080' })
    sockets.push(p2pWs)
    await once(p2pWs, 'open')
    const p2pReply = once(p2pWs, 'message')
    p2pWs.send(JSON.stringify({ type: 'join', roomId: Buffer.alloc(32, 7).toString('base64url') }))
    expect(JSON.parse((await p2pReply)[0].toString())).toEqual({ type: 'waiting' })
    p2pWs.close()

    const h = await device('host')
    const c = await device()
    const host = await socket(h, { capabilities: [...fullCapabilities, 'attention.signal.v1', 'transport.lan.fast.v1', 'transport.ice.prefetch.v1'] })
    const client = await socket(c, { capabilities: fullCapabilities })
    expect(await host.next('hello.ack')).toMatchObject({ capabilities: ['transport.relay', 'attention.signal.v1'], webrtcEnabled: false })
    expect(await client.next('hello.ack')).toMatchObject({ capabilities: ['transport.relay'], webrtcEnabled: false })

    client.send('connect.request', { hostDeviceId: h.deviceId, preferredTransports: fullPreferredTransports })
    const incoming = await host.next('connect.incoming')
    expect(incoming.preferredTransports).toEqual(['relay'])
    host.send('connect.accepted', { connectionId: incoming.connectionId })
    const accepted = await client.next('connect.accepted')
    expect((await request(`/turn/credentials?connection_id=${incoming.connectionId}`, 'GET', undefined, c.accessToken)).status).toBe(404)
    expect((await request(`/turn/credentials?connection_id=${incoming.connectionId}`, 'GET', undefined, h.accessToken)).status).toBe(404)

    client.send('signal.offer', { connectionId: incoming.connectionId, targetDeviceId: h.deviceId, sdp: 'v=0 offer' })
    client.send('signal.ice', { connectionId: incoming.connectionId, targetDeviceId: h.deviceId, candidate: candidate(0) })
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(host.messages.filter(message => message.type.startsWith('signal.') || message.type === 'transport.selected')).toHaveLength(0)
    client.send('ping', { nonce: 'relay-only' })
    expect(await client.next('pong')).toEqual({ nonce: 'relay-only' })
    client.send('transport.selected', { connectionId: incoming.connectionId, targetDeviceId: h.deviceId, transport: 'relay' })
    expect(await host.next('transport.selected')).toMatchObject({ connectionId: incoming.connectionId, transport: 'relay' })
    await handshake({ h, c, host, client, connectionId: incoming.connectionId, incoming, accepted })
    client.send('relay', { connectionId: incoming.connectionId, targetDeviceId: h.deviceId, counter: 0, ciphertext: 'AQIDBA' })
    expect(await host.next('relay')).toMatchObject({ connectionId: incoming.connectionId })

    client.send('connect.request', { hostDeviceId: h.deviceId, preferredTransports: fullPreferredTransports })
    const selectedLink = await host.next('connect.incoming')
    expect((await client.next('error')).code).toBe('CONNECTION_REPLACED')
    host.send('connect.accepted', { connectionId: selectedLink.connectionId })
    await client.next('connect.accepted')
    let connectionId = selectedLink.connectionId
    for (const transport of ['lan', 'p2p', 'turn']) {
      client.send('transport.selected', { connectionId, targetDeviceId: h.deviceId, transport })
      expect((await client.next('error')).code).toBe('CAPABILITY_NOT_SUPPORTED')
      if (transport === 'turn') break
      client.send('connect.request', { hostDeviceId: h.deviceId, preferredTransports: fullPreferredTransports })
      const next = await host.next('connect.incoming')
      expect(next.preferredTransports).toEqual(['relay'])
      host.send('connect.accepted', { connectionId: next.connectionId })
      await client.next('connect.accepted')
      connectionId = next.connectionId
    }
  })

  it('advertises the configured WebRTC fallback timeout', async () => {
    await app.close()
    await start(password, [], { webrtcFallbackTimeoutMs: 8_000 })
    accountToken = (await request('/auth/login', 'POST', { email: account, password })).data.token
    const wire = await socket(await device(), { capabilities: fullCapabilities })
    expect(await wire.next('hello.ack')).toMatchObject({
      webrtcEnabled: true,
      webrtcFallbackTimeoutMs: 8_000,
    })
  })

  it('disables WebRTC when negotiation leaves only relay (#449)', async () => {
    for (const capabilities of [['transport.relay'], ['transport.turn', 'transport.relay']]) {
      const wire = await socket(await device(), { capabilities })
      expect(await wire.next('hello.ack')).toMatchObject({
        capabilities: ['transport.relay'], webrtcEnabled: false,
      })
    }
    const lan = await socket(await device(), { capabilities: ['transport.lan', 'transport.relay'] })
    expect(await lan.next('hello.ack')).toMatchObject({
      webrtcEnabled: true,
      webrtcFallbackTimeoutMs: 3_000,
    })
  })

  it('forwards ordered WebRTC signaling and transport selection', async () => {
    const ctx = await connection({ hostCapabilities: fullCapabilities, clientCapabilities: fullCapabilities, preferredTransports: fullPreferredTransports })
    ctx.client.send('signal.offer', { connectionId: ctx.connectionId, targetDeviceId: ctx.h.deviceId, sdp: 'v=0 offer' })
    expect(await ctx.host.next('signal.offer')).toMatchObject({ connectionId: ctx.connectionId, targetDeviceId: ctx.h.deviceId })
    ctx.host.send('signal.answer', { connectionId: ctx.connectionId, targetDeviceId: ctx.c.deviceId, sdp: 'v=0 answer' })
    expect(await ctx.client.next('signal.answer')).toMatchObject({ sdp: 'v=0 answer' })
    for (let index = 0; index < 3; index++) {
      ctx.client.send('signal.ice', { connectionId: ctx.connectionId, targetDeviceId: ctx.h.deviceId, candidate: candidate(index) })
    }
    for (let index = 0; index < 3; index++) {
      expect((await ctx.host.next('signal.ice')).candidate).toEqual(candidate(index))
    }
    ctx.client.send('transport.selected', { connectionId: ctx.connectionId, targetDeviceId: ctx.h.deviceId, transport: 'lan' })
    expect(await ctx.host.next('transport.selected')).toMatchObject({ transport: 'lan' })
  })

  it('downgrades LAN to P2P for a host that did not negotiate transport.lan', async () => {
    const ctx = await connection({ hostCapabilities: ['transport.p2p', 'transport.relay'], clientCapabilities: fullCapabilities, preferredTransports: fullPreferredTransports })
    ctx.client.send('transport.selected', { connectionId: ctx.connectionId, targetDeviceId: ctx.h.deviceId, transport: 'lan' })
    expect(await ctx.host.next('transport.selected')).toMatchObject({ transport: 'p2p' })
  })

  it('tolerates a responder transport selection without dropping the link', async () => {
    const ctx = await connection({ hostCapabilities: fullCapabilities, clientCapabilities: fullCapabilities, preferredTransports: fullPreferredTransports })
    ctx.client.send('transport.selected', { connectionId: ctx.connectionId, targetDeviceId: ctx.h.deviceId, transport: 'lan' })
    expect(await ctx.host.next('transport.selected')).toMatchObject({ transport: 'lan' })
    // The Host (responder) also announces its own selection; it must be
    // ignored rather than treated as an invalid frame that drops the link.
    ctx.host.send('transport.selected', { connectionId: ctx.connectionId, targetDeviceId: ctx.c.deviceId, transport: 'p2p' })
    ctx.client.send('ping', { nonce: 'responder-selection' })
    expect(await ctx.client.next('pong')).toEqual({ nonce: 'responder-selection' })
    expect(ctx.client.messages.filter(message => message.type === 'error')).toHaveLength(0)
  })

  it('does not forward signaling to a host that cannot use WebRTC', async () => {
    const ctx = await connection({ hostCapabilities: ['transport.relay'], clientCapabilities: fullCapabilities, preferredTransports: fullPreferredTransports })
    ctx.client.send('signal.offer', { connectionId: ctx.connectionId, targetDeviceId: ctx.h.deviceId, sdp: 'v=0 offer' })
    ctx.client.send('signal.ice', { connectionId: ctx.connectionId, targetDeviceId: ctx.h.deviceId, candidate: candidate(0) })
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(ctx.host.messages.filter(message => message.type === 'signal.offer' || message.type === 'signal.ice')).toHaveLength(0)
    await handshake(ctx)
    ctx.client.send('relay', { connectionId: ctx.connectionId, targetDeviceId: ctx.h.deviceId, counter: 0, ciphertext: 'AQIDBA' })
    expect(await ctx.host.next('relay')).toMatchObject({ connectionId: ctx.connectionId })
  })

  it('drops signaling on a relay-only link without closing the connection', async () => {
    const ctx = await connection({ hostCapabilities: fullCapabilities, clientCapabilities: fullCapabilities, preferredTransports: ['relay'] })
    // Both peers support WebRTC, but this link only negotiated Relay (e.g. a
    // force-relay Client). Signaling must be dropped instead of forwarded: the
    // Host treats unsolicited signaling as a protocol violation that would
    // close its whole Control connection.
    ctx.client.send('signal.offer', { connectionId: ctx.connectionId, targetDeviceId: ctx.h.deviceId, sdp: 'v=0 offer' })
    ctx.client.send('signal.ice', { connectionId: ctx.connectionId, targetDeviceId: ctx.h.deviceId, candidate: candidate(0) })
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(ctx.host.messages.filter(message => message.type === 'signal.offer' || message.type === 'signal.ice')).toHaveLength(0)
    expect(ctx.client.messages.filter(message => message.type === 'error')).toHaveLength(0)
    await handshake(ctx)
    ctx.client.send('relay', { connectionId: ctx.connectionId, targetDeviceId: ctx.h.deviceId, counter: 0, ciphertext: 'AQIDBA' })
    expect(await ctx.host.next('relay')).toMatchObject({ connectionId: ctx.connectionId })
  })

  it('narrows connect.incoming to the transports both peers support', async () => {
    const ctx = await connection({ hostCapabilities: ['transport.lan', 'transport.p2p', 'transport.relay'], clientCapabilities: fullCapabilities, preferredTransports: fullPreferredTransports })
    // The TURN transport is also absent because this test Server has no TURN
    // deployment configured, so the intersection cannot include it.
    expect(ctx.incoming.preferredTransports).toEqual(['lan', 'p2p', 'relay'])
    ctx.client.send('transport.selected', { connectionId: ctx.connectionId, targetDeviceId: ctx.h.deviceId, transport: 'turn' })
    expect((await ctx.client.next('error')).code).toBe('CAPABILITY_NOT_SUPPORTED')
  })

  it('enforces the per-connection ICE candidate limit', async () => {
    const ctx = await connection({ hostCapabilities: fullCapabilities, clientCapabilities: fullCapabilities, preferredTransports: fullPreferredTransports })
    for (let index = 0; index < MAX_ICE_CANDIDATES_PER_CONNECTION; index++) {
      ctx.client.send('signal.ice', { connectionId: ctx.connectionId, targetDeviceId: ctx.h.deviceId, candidate: candidate(index) })
    }
    ctx.client.send('signal.ice', { connectionId: ctx.connectionId, targetDeviceId: ctx.h.deviceId, candidate: candidate(MAX_ICE_CANDIDATES_PER_CONNECTION) })
    expect((await ctx.client.next('error')).code).toBe('INVALID_MESSAGE')
  })

  it('issues short-lived STUN/TURN credentials only to connection participants', async () => {
    await app.close()
    await start(password, [], {
      ice: {
        stunUrls: ['stun:stun.example.test:3478'],
        turnUrls: ['turn:turn.example.test:3478?transport=udp'],
        turnSecret: 'test-turn-secret',
        turnTtlSeconds: 120,
      },
    })
    accountToken = (await request('/auth/login', 'POST', { email: account, password })).data.token
    const ctx = await connection({ hostCapabilities: fullCapabilities, clientCapabilities: fullCapabilities, preferredTransports: fullPreferredTransports })
    // Negotiate TURN before selecting it; the diagnostic must survive forwarding.
    ctx.client.send('transport.selected', { connectionId: ctx.connectionId, targetDeviceId: ctx.h.deviceId, transport: 'turn', turnNode: 'turn.example.test:3478' })
    expect(await ctx.host.next('transport.selected')).toMatchObject({ transport: 'turn', turnNode: 'turn.example.test:3478' })
    const before = Date.now()
    const result = await request(`/turn/credentials?connection_id=${ctx.connectionId}`, 'GET', undefined, ctx.c.accessToken)
    expect(result.status).toBe(200)
    const [stun, turn] = result.data.iceServers as Array<{ urls: string; username?: string; credential?: string }>
    expect(stun).toEqual({ urls: 'stun:stun.example.test:3478' })
    const expiresAt = Number(String(turn!.username).split(':')[0])
    expect(expiresAt).toBeGreaterThanOrEqual(Math.floor(before / 1000) + 120)
    expect(expiresAt).toBeLessThanOrEqual(Math.ceil(Date.now() / 1000) + 120)
    expect(turn!.credential).toBe(createHmac('sha1', 'test-turn-secret').update(turn!.username!).digest('base64'))
    expect((await request(`/turn/credentials?connection_id=${ctx.connectionId}`, 'GET', undefined, ctx.h.accessToken)).status).toBe(200)

    const stranger = await device()
    expect((await request(`/turn/credentials?connection_id=${ctx.connectionId}`, 'GET', undefined, stranger.accessToken)).status).toBe(404)
    expect((await request(`/turn/credentials?connection_id=${randomUUID()}`, 'GET', undefined, ctx.c.accessToken)).status).toBe(404)
    expect((await request('/turn/credentials', 'GET', undefined, ctx.c.accessToken)).status).toBe(400)

    await handshake(ctx)
    // WebRTC-capable ready links remain eligible for post-authentication in-band upgrades (`remote.transport.upgrade.v1`),
    // while strangers and strictly relay-only ready links are still rejected.
    expect((await request(`/turn/credentials?connection_id=${ctx.connectionId}`, 'GET', undefined, ctx.c.accessToken)).status).toBe(200)
    expect((await request(`/turn/credentials?connection_id=${ctx.connectionId}`, 'GET', undefined, ctx.h.accessToken)).status).toBe(200)
    expect((await request(`/turn/credentials?connection_id=${ctx.connectionId}`, 'GET', undefined, stranger.accessToken)).status).toBe(404)

    const relayOnlyCtx = await connection({ hostCapabilities: ['transport.relay'], clientCapabilities: ['transport.relay'], preferredTransports: ['relay'] })
    await handshake(relayOnlyCtx)
    expect((await request(`/turn/credentials?connection_id=${relayOnlyCtx.connectionId}`, 'GET', undefined, relayOnlyCtx.c.accessToken)).status).toBe(404)
  })

  it('issues configured static TURN credentials', async () => {
    await app.close()
    await start(password, [], {
      ice: {
        stunUrls: [],
        turnUrls: ['turn:turn.example.test:3478'],
        turnSecret: undefined,
        turnUsername: 'remote',
        turnPassword: 'static-turn-password',
        turnTtlSeconds: 120,
      },
    })
    accountToken = (await request('/auth/login', 'POST', { email: account, password })).data.token
    const ctx = await connection({ hostCapabilities: fullCapabilities, clientCapabilities: fullCapabilities })
    const result = await request(`/turn/credentials?connection_id=${ctx.connectionId}`, 'GET', undefined, ctx.c.accessToken)
    expect(result.status).toBe(200)
    expect(result.data.iceServers).toEqual([{ urls: 'turn:turn.example.test:3478', username: 'remote', credential: 'static-turn-password' }])
  })

  it('rejects partial TURN credential configuration at startup', async () => {
    await runScenarios([
      {
        name: 'urls without any credential source',
        run: () => {
          expect(() => parseIceConfig({ DSH_SERVER_TURN_URLS: 'turn:turn.example.test:3478' })).toThrow(/DSH_SERVER_TURN_URLS requires/)
        },
      },
      {
        name: 'secret together with static credentials',
        run: () => {
          expect(() => parseIceConfig({
            DSH_SERVER_TURN_URLS: 'turn:turn.example.test:3478',
            DSH_SERVER_TURN_SECRET: 'secret',
            DSH_SERVER_TURN_USERNAME: 'remote',
            DSH_SERVER_TURN_PASSWORD: 'password',
          })).toThrow(/not both/)
        },
      },
      {
        name: 'static username without password',
        run: () => {
          expect(() => parseIceConfig({
            DSH_SERVER_TURN_URLS: 'turn:turn.example.test:3478',
            DSH_SERVER_TURN_USERNAME: 'remote',
          })).toThrow(/together/)
        },
      },
      {
        name: 'static credentials without urls',
        run: () => {
          expect(() => parseIceConfig({
            DSH_SERVER_TURN_USERNAME: 'remote',
            DSH_SERVER_TURN_PASSWORD: 'password',
          })).toThrow(/DSH_SERVER_TURN_URLS is required/)
        },
      },
      {
        name: 'secret without urls',
        run: () => {
          expect(() => parseIceConfig({ DSH_SERVER_TURN_SECRET: 'secret' })).toThrow(/DSH_SERVER_TURN_URLS is required/)
        },
      },
      {
        name: 'accepts a complete static pair',
        run: () => {
          expect(parseIceConfig({
            DSH_SERVER_TURN_URLS: 'turn:turn.example.test:3478',
            DSH_SERVER_TURN_USERNAME: 'remote',
            DSH_SERVER_TURN_PASSWORD: 'password',
          })).toMatchObject({ turnUsername: 'remote', turnPassword: 'password', turnSecret: undefined })
        },
      },
    ])
  })

  it('does not issue TURN credentials before the host accepts the connection', async () => {
    await app.close()
    await start(password, [], {
      ice: {
        stunUrls: [],
        turnUrls: ['turn:turn.example.test:3478'],
        turnSecret: 'test-turn-secret',
        turnTtlSeconds: 120,
      },
    })
    accountToken = (await request('/auth/login', 'POST', { email: account, password })).data.token
    const h = await device('host'), c = await device(), host = await socket(h), client = await socket(c)
    await host.next('hello.ack'); await client.next('hello.ack')
    client.send('connect.request', { hostDeviceId: h.deviceId, preferredTransports: ['relay'] })
    const incoming = await host.next('connect.incoming')
    expect((await request(`/turn/credentials?connection_id=${incoming.connectionId}`, 'GET', undefined, c.accessToken)).status).toBe(404)
  })
})

describe('reverse-proxy client IP rate limiting', () => {
  const trusted = ['127.0.0.1', '::ffff:127.0.0.1']
  const forwarded = (ip: string) => ({ 'x-forwarded-for': ip })
  const restart = async (ips: readonly string[] = trusted) => { await app.close(); await start(password, ips) }

  it('normalizes IPv4, IPv6 and IPv4-mapped IPv6 to one canonical form', () => {
    expect(normalizeIp('127.0.0.1')).toBe('127.0.0.1')
    expect(normalizeIp('::ffff:127.0.0.1')).toBe('127.0.0.1')
    expect(normalizeIp('::ffff:7f00:1')).toBe('127.0.0.1')
    expect(normalizeIp('0:0:0:0:0:ffff:127.0.0.1')).toBe('127.0.0.1')
    expect(normalizeIp('2001:0DB8:0000:0000:0000:0000:0000:0001')).toBe('2001:db8::1')
    expect([...normalizeTrustedProxyIps(['127.0.0.1', '::ffff:127.0.0.1', '2001:db8::2'])]).toEqual(['127.0.0.1', '2001:db8::2'])
    for (const invalid of ['', '10.0.0.0/8', '10.0.0.1:8080', '[::1]:8080', 'client.example.com', '1.2.3.4, 5.6.7.8', 'fe80::1%eth0']) {
      expect(normalizeIp(invalid)).toBeNull()
    }
  })

  it('rejects invalid trusted proxy IP lists at startup', () => {
    for (const invalid of ['10.0.0.0/8', 'proxy.example.com', '127.0.0.1:8080', '999.1.1.1', '::1/128', '']) {
      expect(() => createRemoteServer({ account, password, dataFile: join(dir, 'invalid.json'), publicUrl: 'http://localhost:8080', trustedProxyIps: [invalid] })).toThrow(/DSH_SERVER_TRUSTED_PROXY_IPS/)
    }
  })

  it('keeps client B working after client A exhausts the 20/min login limit', async () => {
    await restart()
    const A = forwarded('10.20.0.1'), B = forwarded('10.20.0.2')
    expect((await request('/auth/login', 'POST', { email: account, password }, undefined, B)).status).toBe(200)
    for (let i = 0; i < 20; i++) expect((await request('/auth/login', 'POST', { email: account, password: 'wrong' }, undefined, A)).status).toBe(401)
    expect((await request('/auth/login', 'POST', { email: account, password }, undefined, A)).status).toBe(429)
    expect((await request('/auth/login', 'POST', { email: account, password }, undefined, B)).status).toBe(200)
  }, 15000)

  it('keeps client B working after client A exhausts the 240/min API limit', async () => {
    await restart()
    const A = forwarded('10.30.0.1'), B = forwarded('10.30.0.2')
    for (let i = 0; i < 240; i++) expect((await request('/auth/me', 'GET', undefined, undefined, A)).status).toBe(401)
    expect((await request('/auth/me', 'GET', undefined, undefined, A)).status).toBe(429)
    expect((await request('/auth/login', 'POST', { email: account, password }, undefined, B)).status).toBe(200)
  }, 30000)

  it('ignores spoofed X-Forwarded-For from an untrusted peer and limits by socket IP', async () => {
    await restart([])
    for (let i = 0; i < 20; i++) expect((await request('/auth/login', 'POST', { email: account, password: 'wrong' }, undefined, forwarded('10.40.0.1'))).status).toBe(401)
    expect((await request('/auth/login', 'POST', { email: account, password }, undefined, forwarded('10.40.0.2'))).status).toBe(429)
    expect(await rawStatus(['X-Forwarded-For: 10.40.0.1', 'x-forwarded-for: 10.40.0.2'])).toBe(401)
  }, 15000)

  it('rejects missing, duplicate and malformed X-Forwarded-For from a trusted peer', async () => {
    await restart()
    const missing = await request('/auth/me')
    expect(missing.status).toBe(400)
    expect(missing.data.error.code).toBe('INVALID_MESSAGE')
    for (const value of ['10.0.0.1, 10.0.0.2', '10.0.0.1:8080', 'client.example.com', '10.0.0.0/8', '[::1]']) {
      const result = await request('/auth/me', 'GET', undefined, undefined, forwarded(value))
      expect(result.status).toBe(400)
      expect(result.data.error.code).toBe('INVALID_MESSAGE')
    }
    expect(await rawStatus(['X-Forwarded-For: 10.0.0.1', 'x-forwarded-for: 10.0.0.2'])).toBe(400)
    expect((await request('/auth/me', 'GET', undefined, undefined, forwarded('10.0.0.9'))).status).toBe(401)
  }, 15000)

  it('shares a rate bucket between IPv4 and IPv4-mapped IPv6 forwarded addresses', async () => {
    await restart(['127.0.0.1'])
    const mapped = forwarded('::ffff:10.50.0.1'), plain = forwarded('10.50.0.1'), other = forwarded('10.50.0.2')
    for (let i = 0; i < 20; i++) expect((await request('/auth/login', 'POST', { email: account, password: 'wrong' }, undefined, mapped)).status).toBe(401)
    expect((await request('/auth/login', 'POST', { email: account, password }, undefined, plain)).status).toBe(429)
    expect((await request('/auth/login', 'POST', { email: account, password }, undefined, other)).status).toBe(200)
  }, 15000)
})

describe('gateway hello timeout and diagnostics', () => {
  it('terminates unresponsive client with HELLO_TIMEOUT error frame and 4001 CONNECTION_FAILED close', async () => {
    await app.close()
    await start(password, [], { helloTimeoutMs: 1000 })
    const ws = new WebSocket(base.replace('http:', 'ws:') + '/ws/v1/connect')
    sockets.push(ws)
    const wire = new Wire(ws)
    await once(ws, 'open')
    const closePromise = once(ws, 'close')

    const errorPayload = await wire.next('error')
    expect(errorPayload).toMatchObject({
      code: 'HELLO_TIMEOUT',
      retryable: true,
    })
    expect(errorPayload.message).toContain('1000ms')

    const [closeCode, closeReason] = await closePromise
    expect(closeCode).toBe(4001)
    expect(closeReason.toString()).toBe('CONNECTION_FAILED')
  })

  it('succeeds handshake when hello arrives within extended hello timeout', async () => {
    await app.close()
    await start(password, [], { helloTimeoutMs: 1000 })
    accountToken = (await request('/auth/login', 'POST', { email: account, password })).data.token
    const d = await device()
    const ws = new WebSocket(base.replace('http:', 'ws:') + '/ws/v1/connect')
    sockets.push(ws)
    const wire = new Wire(ws)
    await once(ws, 'open')

    // Delay 200ms before sending hello: well inside the 1000ms deadline.
    await new Promise(r => setTimeout(r, 200))
    wire.send('hello', {
      role: d.role,
      deviceId: d.deviceId,
      accessToken: d.accessToken,
      protocols: [1],
      capabilities: ['transport.relay'],
      clientVersion: d.clientVersion,
    })

    const ack = await wire.next('hello.ack')
    expect(ack.protocol).toBe(1)
    expect(ack.heartbeatIntervalMs).toBe(25000)
  })
})

describe('structured logger and sensitive data redaction', () => {
  it('redacts sensitive fields in nested objects and arrays', () => {
    const raw = {
      deviceId: 'dev-1',
      role: 'client',
      accessToken: 'token-secret-123',
      password: 'mypassword',
      refreshToken: 'refresh-secret-456',
      ciphertext: 'opaque-ciphertext-abc',
      sdp: 'v=0\r\no=...',
      headers: {
        authorization: 'Bearer token-secret-789',
        cookie: 'dsh_session=abc123xyz',
        host: 'example.com',
      },
      tokens: [
        { id: 1, token: 'token-in-array' },
        { id: 2, access_token: 'access-token-in-array' },
      ],
    }

    const redacted = redactSensitive(raw) as any
    expect(redacted.deviceId).toBe('dev-1')
    expect(redacted.role).toBe('client')
    expect(redacted.accessToken).toBe('[REDACTED]')
    expect(redacted.password).toBe('[REDACTED]')
    expect(redacted.refreshToken).toBe('[REDACTED]')
    expect(redacted.ciphertext).toBe('[REDACTED]')
    expect(redacted.sdp).toBe('[REDACTED]')
    expect(redacted.headers.host).toBe('example.com')
    expect(redacted.headers.authorization).toBe('[REDACTED]')
    expect(redacted.headers.cookie).toBe('[REDACTED]')
    expect(redacted.tokens[0].token).toBe('[REDACTED]')
    expect(redacted.tokens[1].access_token).toBe('[REDACTED]')
  })

  it('redacts sensitive parameters in URLs and bearer strings', () => {
    const url = 'https://server.example.com/ws/v1/connect?accessToken=secret123&other=safe'
    expect(redactSensitive(url)).toBe('https://server.example.com/ws/v1/connect?accessToken=[REDACTED]&other=safe')

    const bearer = 'Bearer super_secret_token_val== other'
    expect(redactSensitive(bearer)).toBe('Bearer [REDACTED] other')
  })

  it('handles circular references and errors safely', () => {
    const circular: Record<string, unknown> = { key: 'safe' }
    circular.self = circular
    const clean = redactSensitive(circular) as any
    expect(clean.key).toBe('safe')
    expect(clean.self).toBe('[CIRCULAR]')

    const err = new Error('Failed to parse accessToken=secret123')
    const cleanErr = redactSensitive(err) as any
    expect(cleanErr.name).toBe('Error')
    expect(cleanErr.message).toContain('accessToken=[REDACTED]')
  })

  it('emits single-line JSON log entries filtered by log level', () => {
    const entries: LogEntry[] = []
    const lines: string[] = []
    const logger = new Logger('test-scope', 'warn', (line, entry) => {
      lines.push(line)
      entries.push(entry)
    })

    logger.debug('debug_ignored', { info: 'hidden' })
    logger.info('info_ignored', { info: 'hidden' })
    expect(entries).toHaveLength(0)

    logger.warn('warning_logged', {
      user: 'alice',
      accessToken: 'my-token',
    })
    logger.error('error_logged', {
      password: 'pass',
      reason: 'failed',
    })

    expect(entries).toHaveLength(2)
    expect(entries[0].level).toBe('warn')
    expect(entries[0].scope).toBe('test-scope')
    expect(entries[0].event).toBe('warning_logged')
    expect(entries[0].meta.user).toBe('alice')
    expect(entries[0].meta.accessToken).toBe('[REDACTED]')

    expect(entries[1].level).toBe('error')
    expect(entries[1].event).toBe('error_logged')
    expect(entries[1].meta.password).toBe('[REDACTED]')
    expect(entries[1].meta.reason).toBe('failed')

    expect(lines).toHaveLength(2)
    expect(lines[0]).not.toContain('\n')
    const parsed = JSON.parse(lines[0])
    expect(parsed.event).toBe('warning_logged')
    expect(parsed.meta.accessToken).toBe('[REDACTED]')
  })

  it('parses and validates environment configuration with fallback warnings', () => {
    // Hello timeout
    expect(parseHelloTimeout(undefined)).toBe(5000)
    expect(parseHelloTimeout('10000')).toBe(10000)
    expect(parseHelloTimeout('500')).toBe(5000)
    expect(parseHelloTimeout('70000')).toBe(5000)
    expect(parseHelloTimeout('invalid')).toBe(5000)

    // Heartbeat interval
    expect(parseHeartbeatInterval(undefined)).toBe(25000)
    expect(parseHeartbeatInterval('30000')).toBe(30000)
    expect(parseHeartbeatInterval('1000')).toBe(25000)
    expect(parseHeartbeatInterval('150000')).toBe(25000)

    // Heartbeat disconnect
    expect(parseHeartbeatDisconnect(undefined, 25000)).toBe(75000)
    expect(parseHeartbeatDisconnect('80000', 25000)).toBe(80000)
    expect(parseHeartbeatDisconnect('40000', 25000)).toBe(75000)
    expect(parseHeartbeatDisconnect('50000', 30000)).toBe(90000)

    // Log level
    expect(parseLogLevel(undefined)).toBe('info')
    expect(parseLogLevel('debug')).toBe('debug')
    expect(parseLogLevel('WARN')).toBe('warn')
    expect(parseLogLevel('silent')).toBe('silent')
    expect(parseLogLevel('invalid_level')).toBe('info')

    // Max frames per second
    expect(parseMaxFramesPerSec(undefined)).toBe(512)
    expect(parseMaxFramesPerSec('4096')).toBe(4096)
    expect(parseMaxFramesPerSec('32')).toBe(512)
    expect(parseMaxFramesPerSec('100000')).toBe(512)
    expect(normalizeMaxFramesPerSec(Number.NaN)).toBe(512)
  })
})

describe('gateway handshake state machine', () => {
  it('discards a hello that arrives after the deadline without authenticating', async () => {
    await app.close()
    await start(password, [], { helloTimeoutMs: 1000, forceTerminateGraceMs: 200 })
    accountToken = (await request('/auth/login', 'POST', { email: account, password })).data.token
    const d = await device()
    const ws = new WebSocket(base.replace('http:', 'ws:') + '/ws/v1/connect')
    sockets.push(ws)
    const wire = new Wire(ws)
    await once(ws, 'open')
    const closed = once(ws, 'close')

    expect((await wire.next('error')).code).toBe('HELLO_TIMEOUT')

    // The deadline already fired: this late hello must not authenticate, must
    // not register a peer and must not touch the store.
    await new Promise<void>(resolve => ws.send(JSON.stringify(createControlFrame('hello', {
      role: d.role,
      deviceId: d.deviceId,
      accessToken: d.accessToken,
      protocols: [1],
      capabilities: ['transport.relay'],
      clientVersion: d.clientVersion,
    })), () => resolve()))

    const [closeCode] = await closed
    expect(closeCode).toBe(4001)
    expect(wire.messages.filter(message => message.type === 'hello.ack')).toHaveLength(0)
    expect(app.gateway.peers.has(d.deviceId)).toBe(false)
    expect(app.store.get(d.deviceId).lastSeenAt).toBe(0)
  }, 15000)

  it('keeps a fresh connection authenticated after a timed-out sibling', async () => {
    await app.close()
    await start(password, [], { helloTimeoutMs: 1000 })
    accountToken = (await request('/auth/login', 'POST', { email: account, password })).data.token
    const d = await device()
    const stalled = new WebSocket(base.replace('http:', 'ws:') + '/ws/v1/connect')
    sockets.push(stalled)
    await once(stalled, 'open')
    const closed = once(stalled, 'close')

    const live = await socket(d)
    expect((await live.next('hello.ack')).protocol).toBe(1)
    await closed
    expect(app.gateway.peers.get(d.deviceId)).toBeDefined()
    live.send('ping', { nonce: 'still-authenticated' })
    expect(await live.next('pong')).toEqual({ nonce: 'still-authenticated' })
  }, 15000)
})

describe('configured upload limit', () => {
  it('advertises maxUploadBytes to the Host when configured', async () => {
    await app.close()
    await start(password, [], { maxUploadBytes: 100 * 1024 * 1024 })
    accountToken = (await request('/auth/login', 'POST', { email: account, password })).data.token
    const ctx = await connection()
    expect(ctx.incoming.maxUploadBytes).toBe(100 * 1024 * 1024)
  })

  it('keeps the field absent when not configured', async () => {
    const ctx = await connection()
    expect(ctx.incoming).not.toHaveProperty('maxUploadBytes')
  })

  it('validates the environment parser range', () => {
    expect(parseMaxUploadBytes(undefined)).toBeUndefined()
    expect(parseMaxUploadBytes('')).toBeUndefined()
    expect(parseMaxUploadBytes('104857600')).toBe(100 * 1024 * 1024)
    expect(() => parseMaxUploadBytes('0')).toThrow()
    expect(() => parseMaxUploadBytes(String(1024 ** 3 + 1))).toThrow()
  })
})

describe('gateway timing configuration normalization', () => {
  it('maps NaN, Infinity and out-of-range programmatic values to safe defaults', () => {
    expect(normalizeGatewayOptions({})).toEqual({
      helloTimeoutMs: 5000, heartbeatIntervalMs: 25000, heartbeatDisconnectMs: 75000, forceTerminateGraceMs: 1000,
    })
    expect(normalizeGatewayOptions({
      helloTimeoutMs: Number.NaN,
      heartbeatIntervalMs: Number.POSITIVE_INFINITY,
      heartbeatDisconnectMs: -1,
      forceTerminateGraceMs: 0,
    })).toEqual({
      helloTimeoutMs: 5000, heartbeatIntervalMs: 25000, heartbeatDisconnectMs: 75000, forceTerminateGraceMs: 1000,
    })
    expect(normalizeGatewayOptions({ helloTimeoutMs: 59 }).helloTimeoutMs).toBe(5000)
    expect(normalizeGatewayOptions({ helloTimeoutMs: 60001 }).helloTimeoutMs).toBe(5000)
    expect(normalizeGatewayOptions({ helloTimeoutMs: '2500' as unknown as number }).helloTimeoutMs).toBe(2500)
    expect(normalizeGatewayOptions({ heartbeatIntervalMs: 300_000 }).heartbeatIntervalMs).toBe(25000)
    expect(normalizeGatewayOptions({ forceTerminateGraceMs: 50 }).forceTerminateGraceMs).toBe(1000)
    expect(normalizeGatewayOptions({ forceTerminateGraceMs: 10001 }).forceTerminateGraceMs).toBe(1000)
  })

  it('keeps the disconnect threshold at twice the interval and inside its ceiling', () => {
    expect(normalizeGatewayOptions({ heartbeatIntervalMs: 30000 }).heartbeatDisconnectMs).toBe(90000)
    expect(normalizeGatewayOptions({ heartbeatIntervalMs: 30000, heartbeatDisconnectMs: 59000 }).heartbeatDisconnectMs).toBe(90000)
    expect(normalizeGatewayOptions({ heartbeatIntervalMs: 30000, heartbeatDisconnectMs: 60001 }).heartbeatDisconnectMs).toBe(60001)
    expect(normalizeGatewayOptions({ heartbeatIntervalMs: 30000, heartbeatDisconnectMs: 600_001 }).heartbeatDisconnectMs).toBe(90000)
    expect(normalizeGatewayOptions({ heartbeatIntervalMs: 120_000 }).heartbeatDisconnectMs).toBe(360_000)
  })

  it('normalizes unsafe values handed to createRemoteServer', () => {
    const unsafe = createRemoteServer({
      account, password, dataFile: join(dir, 'unsafe.json'), publicUrl: 'http://localhost:8080',
      helloTimeoutMs: Number.NaN, heartbeatIntervalMs: Number.POSITIVE_INFINITY,
      heartbeatDisconnectMs: -1, forceTerminateGraceMs: Number.NaN,
    })
    try {
      expect(unsafe.gateway.helloTimeoutMs).toBe(5000)
      expect(unsafe.gateway.heartbeatIntervalMs).toBe(25000)
      expect(unsafe.gateway.heartbeatDisconnectMs).toBe(75000)
      expect(unsafe.gateway.forceTerminateGraceMs).toBe(1000)
    } finally {
      unsafe.gateway.close()
    }
  })

  it('never echoes the rejected value in a configuration warning', () => {
    const warnings: string[] = []
    const spy = vi.spyOn(console, 'warn').mockImplementation((message: unknown) => { warnings.push(String(message)) })
    try {
      expect(parseHelloTimeout('not-a-number-CANARY7')).toBe(5000)
      expect(parseHeartbeatInterval('CANARY7')).toBe(25000)
      expect(parseHeartbeatDisconnect('CANARY7', 25000)).toBe(75000)
      expect(parseLogLevel('CANARY7')).toBe('info')
    } finally {
      spy.mockRestore()
    }
    expect(warnings).toHaveLength(4)
    for (const warning of warnings) expect(warning).not.toContain('CANARY7')
    expect(warnings[0]).toContain('1000 and 60000')
  })
})

describe('defensive logger hardening', () => {
  it('redacts secrets inside serialized JSON documents and URLs', () => {
    const document = JSON.stringify({
      access_token: 'CANARY-A', sdp: 'v=0 o=alice 1234', nested: { refreshToken: 'CANARY-B' }, keep: 'visible',
    })
    const redacted = redactSensitive(document) as string
    expect(redacted).not.toContain('CANARY-A')
    expect(redacted).not.toContain('CANARY-B')
    expect(redacted).not.toContain('v=0')
    expect(redacted).toContain('visible')
    expect(redacted).toContain('[REDACTED]')
    expect(redactSensitive('wss://host/ws?token=CANARY-C&sdp=CANARY-D&keep=1'))
      .toBe('wss://host/ws?token=[REDACTED]&sdp=[REDACTED]&keep=1')
    // Scheme prefixes must be handled before the generic key/value rule.
    expect(redactSensitive('Authorization: Bearer CANARY-TOKEN')).not.toContain('CANARY-TOKEN')
    expect(redactSensitive('basic CANARY-BASIC')).not.toContain('CANARY-BASIC')
  })

  it('redacts ciphertext, cookie and authorization keys in every spelling', () => {
    const clean = redactSensitive({
      'x-ciphertext': 'CANARY-E',
      cipher_text: 'CANARY-F',
      cookie: 'CANARY-G',
      authorization: 'CANARY-H',
      'refresh-token': 'CANARY-I',
      secret: 'CANARY-J',
      sibling: 'kept',
    }) as Record<string, string>
    for (const key of Object.keys(clean)) {
      if (key === 'sibling') expect(clean[key]).toBe('kept')
      else expect(clean[key]).toBe('[REDACTED]')
    }
  })

  it('never throws on BigInt, NaN, throwing getters or hostile proxies', () => {
    const entries: LogEntry[] = []
    const logger = new Logger('test-scope', 'debug', (_line, entry) => entries.push(entry))
    const withGetter = { ok: 'fine', get boom(): string { throw new Error('getter exploded') } }
    const hostile = new Proxy({}, {
      ownKeys() { throw new Error('blocked') },
      getOwnPropertyDescriptor() { throw new Error('blocked') },
      get() { throw new Error('blocked') },
    })

    expect(() => logger.info('bigint_logged', { size: 9007199254740993n, ratio: Number.NaN, list: [1n, 2n] })).not.toThrow()
    expect(() => logger.warn('getter_logged', withGetter as unknown as Record<string, unknown>)).not.toThrow()
    expect(() => logger.error('hostile_logged', hostile as Record<string, unknown>)).not.toThrow()

    expect(entries[0].meta.size).toBe('9007199254740993')
    expect(entries[0].meta.ratio).toBe('NaN')
    expect(entries[0].meta.list).toEqual(['1', '2'])
    expect(entries[1].meta.ok).toBe('fine')
    expect(entries[1].meta.boom).toBe('[UNSERIALIZABLE]')
    expect(entries[2].meta).toEqual({ value: '[UNSERIALIZABLE]' })
    for (const entry of entries) expect(() => JSON.stringify(entry)).not.toThrow()
  })

  it('replaces unsanitized event and scope labels', () => {
    const entries: LogEntry[] = []
    const logger = new Logger('bad scope {"injected":true}', 'info', (_line, entry) => entries.push(entry))
    logger.info('event with spaces {"leak":1}', { ok: 1 })
    expect(entries[0].scope).toBe('server')
    expect(entries[0].event).toBe('invalid_event')
    expect(entries[0].meta).toEqual({ ok: 1 })
  })

  it('rejects prototype members when parsing log levels', () => {
    const warnings: string[] = []
    const spy = vi.spyOn(console, 'warn').mockImplementation((message: unknown) => { warnings.push(String(message)) })
    try {
      for (const candidate of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
        expect(parseLogLevel(candidate)).toBe('info')
      }
      expect(parseLogLevel('constructor', 'warn')).toBe('warn')
    } finally {
      spy.mockRestore()
    }
    expect(warnings.join('\n')).not.toContain('__proto__')
  })
})

describe('gateway diagnostics redaction', () => {
  it('never logs query parameters from a rejected upgrade', async () => {
    const lines: string[] = []
    const spy = vi.spyOn(console, 'warn').mockImplementation((message: unknown) => { lines.push(String(message)) })
    try {
      const port = (app.server.address() as { port: number }).port
      const crlf = String.fromCharCode(13, 10)
      await new Promise<void>(resolve => {
        const socket = createConnection(port, '127.0.0.1')
        socket.on('connect', () => socket.write([
          'GET /ws/v1/connect?access_token=CANARY-URL HTTP/1.1',
          `Host: 127.0.0.1:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version: 13',
          '',
          '',
        ].join(crlf)))
        socket.on('data', () => {})
        socket.on('close', () => resolve())
        socket.on('error', () => resolve())
      })
    } finally {
      spy.mockRestore()
    }
    const log = lines.join('\n')
    expect(log).toContain('ws_upgrade_rejected')
    expect(log).toContain('invalid_url')
    expect(log).not.toContain('CANARY-URL')
    expect(log).not.toContain('access_token')
  })

  it('never logs credentials from a rejected hello', async () => {
    const lines: string[] = []
    const spy = vi.spyOn(console, 'warn').mockImplementation((message: unknown) => { lines.push(String(message)) })
    try {
      const wire = await socket(await device(), { accessToken: 'CANARY-HELLO' })
      expect((await wire.next('error')).code).toBe('AUTH_INVALID')
    } finally {
      spy.mockRestore()
    }
    expect(lines.join('\n')).toContain('ws_message_error')
    expect(lines.join('\n')).not.toContain('CANARY-HELLO')
  })

  it('never logs a client-supplied close reason', async () => {
    await app.close()
    await start(password, [], { logLevel: 'debug' })
    accountToken = (await request('/auth/login', 'POST', { email: account, password })).data.token
    const d = await device()
    const ws = new WebSocket(base.replace('http:', 'ws:') + '/ws/v1/connect')
    sockets.push(ws)
    const wire = new Wire(ws)
    await once(ws, 'open')
    wire.send('hello', {
      role: d.role, deviceId: d.deviceId, accessToken: d.accessToken,
      protocols: [1], capabilities: ['transport.relay'], clientVersion: d.clientVersion,
    })
    await wire.next('hello.ack')

    const lines: string[] = []
    const spy = vi.spyOn(console, 'info').mockImplementation((message: unknown) => { lines.push(String(message)) })
    try {
      const closed = once(ws, 'close')
      ws.close(4000, 'CANARY-REASON')
      await closed
      await new Promise(resolve => setTimeout(resolve, 50))
    } finally {
      spy.mockRestore()
    }
    const log = lines.join('\n')
    expect(log).toContain('ws_connection_closed')
    expect(log).toContain('"hasReason":true')
    expect(log).not.toContain('CANARY-REASON')
  })
})

describe('stale link frame dropping and configurable rate limit', () => {
  it('silently drops late frames for a closed link even after the active frame quota is full, while bounding sustained stale byte floods', async () => {
    await app.close()
    await start(password, [], { maxFramesPerSec: 64 })
    accountToken = (await request('/auth/login', 'POST', { email: account, password })).data.token

    const ctx = await connection()
    await handshake(ctx)
    const closedClient = once(ctx.client.ws, 'close')
    ctx.client.ws.close(1000, 'client closed')
    await closedClient
    expect(await ctx.host.next('error')).toMatchObject({
      code: 'CONNECTION_FAILED',
      connectionId: ctx.connectionId,
      retryable: true,
    })

    // Churn 1,100 dropped links on an unrelated Host: per-Host tombstone isolation must prevent
    // unrelated churn from evicting ctx.connectionId's tombstone.
    const churnHost = await device('host')
    const churnClient = await device('client')
    const churnHostWire = await socket(churnHost)
    const churnClientWire = await socket(churnClient)
    await churnHostWire.next('hello.ack')
    await churnClientWire.next('hello.ack')
    const gatewayInternals = app.gateway as unknown as {
      recordDroppedLink(link: { id: string; host: string; client: string }): void
    }
    for (let i = 0; i < 1100; i++) {
      gatewayInternals.recordDroppedLink({
        id: `churn-link-${i}`,
        host: churnHost.deviceId,
        client: churnClient.deviceId,
      })
    }

    // Fill the normal 64-frame quota first with active traffic in the current window.
    for (let i = 0; i < 60; i++) {
      ctx.host.send('ping', { nonce: `fill-${i}` })
      expect(await ctx.host.next('pong')).toEqual({ nonce: `fill-${i}` })
    }

    // Now burst 200 late relay frames (exceeding the 64 frames/sec active cap) on the dropped link:
    // they are absorbed by the dedicated dropped-link drain budget without touching the active quota.
    const lateCiphertext = 'A'.repeat(16 * 1024)
    for (let i = 0; i < 200; i++) {
      ctx.host.send('relay', {
        connectionId: ctx.connectionId,
        targetDeviceId: ctx.c.deviceId,
        counter: i,
        ciphertext: lateCiphertext,
      })
    }

    // Wait for the 1s rate window to roll over and confirm the Host control connection
    // was not closed with RATE_LIMITED and received zero error frames.
    await new Promise(resolve => setTimeout(resolve, 1050))
    ctx.host.send('ping', { nonce: 'host-survives-stale-burst' })
    expect(await ctx.host.next('pong')).toEqual({ nonce: 'host-survives-stale-burst' })
    expect(ctx.host.messages.filter(m => m.type === 'error')).toHaveLength(0)
    expect(app.gateway.droppedLinkFrameCount(ctx.connectionId)).toBe(200)

    // Even if the same Host subsequently drops >64 links (evicting ctx.connectionId's tombstone),
    // evictedTombstoneUntil on the Peer still protects late frames for ctx.connectionId.
    for (let i = 0; i < 70; i++) {
      gatewayInternals.recordDroppedLink({
        id: `same-host-churn-${i}`,
        host: ctx.h.deviceId,
        client: ctx.c.deviceId,
      })
    }
    expect(app.gateway.droppedLinkFrameCount(ctx.connectionId)).toBe(0)
    for (let i = 0; i < 100; i++) {
      ctx.host.send('relay', {
        connectionId: ctx.connectionId,
        targetDeviceId: ctx.c.deviceId,
        counter: 500 + i,
        ciphertext: lateCiphertext,
      })
    }
    await new Promise(resolve => setTimeout(resolve, 1050))
    ctx.host.send('ping', { nonce: 'host-survives-post-eviction-burst' })
    expect(await ctx.host.next('pong')).toEqual({ nonce: 'host-survives-post-eviction-burst' })
    expect(ctx.host.messages.filter(m => m.type === 'error')).toHaveLength(0)

    // Sustained stale traffic exceeding the 8 MiB/sec dropped-link byte ceiling is still bounded.
    const hostClosed = once(ctx.host.ws, 'close')
    const hugeCiphertext = 'B'.repeat(128 * 1024)
    for (let i = 0; i < 70; i++) {
      ctx.host.send('relay', {
        connectionId: ctx.connectionId,
        targetDeviceId: ctx.c.deviceId,
        counter: 1000 + i,
        ciphertext: hugeCiphertext,
      })
    }
    expect(await ctx.host.next('error')).toMatchObject({
      code: 'RATE_LIMITED',
      retryable: false,
    })
    const [hostCloseCode] = await hostClosed
    expect(hostCloseCode).toBe(4001)
  })

  it('enforces configured maxFramesPerSec on active frames and immediately reaps a heartbeat-expired host on connect.request', async () => {
    await app.close()
    await start(password, [], { maxFramesPerSec: 64 })
    accountToken = (await request('/auth/login', 'POST', { email: account, password })).data.token
    expect(app.gateway.maxFramesPerSec).toBe(64)

    const h = await device('host')
    const c = await device('client')
    const rateLimitedClient = await device('client')
    const hostWire = await socket(h)
    const clientWire = await socket(c)
    const noisyWire = await socket(rateLimitedClient)
    await hostWire.next('hello.ack')
    await clientWire.next('hello.ack')
    await noisyWire.next('hello.ack')

    // Simulate a Host whose last pong is older than heartbeatDisconnectMs before
    // the next periodic interval tick runs.
    const hostPeer = app.gateway.peers.get(h.deviceId)!
    hostPeer.lastPong = Date.now() - (app.gateway.heartbeatDisconnectMs + 1000)

    clientWire.send('connect.request', { hostDeviceId: h.deviceId, preferredTransports: ['relay'] })
    expect(await clientWire.next('error')).toMatchObject({
      code: 'HOST_OFFLINE',
      retryable: true,
    })
    expect(app.gateway.peers.has(h.deviceId)).toBe(false)

    // Active frames exceeding the configured 64 frames/sec threshold trigger RATE_LIMITED (4001).
    const noisyClosed = once(noisyWire.ws, 'close')
    for (let i = 0; i < 70; i++) {
      noisyWire.send('ping', { nonce: `active-${i}` })
    }
    expect(await noisyWire.next('error')).toMatchObject({
      code: 'RATE_LIMITED',
      retryable: false,
    })
    const [closeCode] = await noisyClosed
    expect(closeCode).toBe(4001)
  })

  it('preserves TURN in preferredTransports under relayFirst and authorizes post-handshake TURN credentials to both peers of the live connection', async () => {
    await app.close()
    await start(password, [], {
      ice: {
        stunUrls: ['stun:stun.example.test:3478'],
        turnUrls: ['turn:turn.example.test:3478'],
        turnSecret: 'test-turn-secret',
        turnUsername: undefined,
        turnPassword: undefined,
        turnTtlSeconds: 120,
      },
    })
    accountToken = (await request('/auth/login', 'POST', { email: account, password })).data.token
    const h = await device('host')
    const c = await device('client')
    const stranger = await device('client')
    const hostWire = await socket(h)
    await hostWire.next('hello.ack')

    const prevWs = (globalThis as Record<string, unknown>).WebSocket
    ;(globalThis as Record<string, unknown>).WebSocket = WebSocket
    try {
      const adaptive = new AdaptiveTransport(`${base.replace('http', 'ws')}/ws/v1/connect`, {
        role: 'client',
        deviceId: c.deviceId,
        accessToken: c.accessToken,
        targetDeviceId: h.deviceId,
        relayFirst: true,
        preferredTransports: ['p2p', 'turn', 'relay'],
      })
      const connectPromise = adaptive.connect()
      const incoming = await hostWire.next('connect.incoming')
      // Relay-first still forwards 'turn' in preferredTransports to the Host!
      expect(incoming.preferredTransports).toEqual(['p2p', 'turn', 'relay'])
      hostWire.send('connect.accepted', { connectionId: incoming.connectionId })
      const selected = await hostWire.next('transport.selected')
      expect(selected.transport).toBe('relay')
      await connectPromise

      // Complete full Noise IK handshake -> link enters 'ready' stage on Server
      const clientNoise = new NoiseIkSession({ role: 'initiator', localPrivateKey: c.keys.privateKey, localPublicKey: c.keys.publicKey, remotePublicKey: h.keys.publicKey, prologue: createNoisePrologue(incoming.connectionId, h.deviceId, c.deviceId) })
      const hostNoise = new NoiseIkSession({ role: 'responder', localPrivateKey: h.keys.privateKey, localPublicKey: h.keys.publicKey, remotePublicKey: c.keys.publicKey, prologue: createNoisePrologue(incoming.connectionId, h.deviceId, c.deviceId) })
      noiseSessions.push(clientNoise, hostNoise)
      const hsDone = new Promise<void>(resolve => {
        adaptive.onHandshake((step, data) => { if (step === 2) { clientNoise.readHandshake(data); resolve() } })
      })
      await adaptive.sendHandshake(1, clientNoise.writeHandshake())
      const hs1 = await hostWire.next('secure.handshake')
      hostNoise.readHandshake(fromBase64Url(hs1.data))
      hostWire.send('secure.handshake', { connectionId: incoming.connectionId, targetDeviceId: c.deviceId, step: 2, data: toBase64Url(hostNoise.writeHandshake()) })
      await hsDone

      // Post-handshake ICE credentials succeed for both Client and Host, keep TURN servers (not stripped to stunOnly), and reject strangers!
      const clientTurn = await request(`/turn/credentials?connection_id=${incoming.connectionId}`, 'GET', undefined, c.accessToken)
      const hostTurn = await request(`/turn/credentials?connection_id=${incoming.connectionId}`, 'GET', undefined, h.accessToken)
      expect(clientTurn.status).toBe(200)
      expect(hostTurn.status).toBe(200)
      const hostFiltered = incoming.preferredTransports.includes('turn') ? hostTurn.data.iceServers : stunOnlyIceServers(hostTurn.data.iceServers)
      expect(hostFiltered.some((s: { urls: string }) => s.urls.startsWith('turn:'))).toBe(true)
      expect((await request(`/turn/credentials?connection_id=${incoming.connectionId}`, 'GET', undefined, stranger.accessToken)).status).toBe(404)

      await adaptive.close()
    } finally {
      ;(globalThis as Record<string, unknown>).WebSocket = prevWs
    }
  })

  it('accepts a delayed pong for the previous ping nonce while rejecting stale or replayed nonces', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      await app.close()
      await start(password, [], { heartbeatIntervalMs: 25_000, heartbeatDisconnectMs: 75_000 })
      accountToken = (await request('/auth/login', 'POST', { email: account, password })).data.token
      const d = await device()
      const wire = await socket(d)
      await wire.next('hello.ack')
      const peer = app.gateway.peers.get(d.deviceId)!

      // Two consecutive pings arrive across a jitter boundary before the client answers the first.
      vi.advanceTimersByTime(25_000)
      const ping1 = await wire.next('ping')
      vi.advanceTimersByTime(25_000)
      const ping2 = await wire.next('ping')

      const baseline = Date.now() - 30_000
      peer.lastPong = baseline
      wire.send('pong', { nonce: ping1.nonce })
      wire.send('ping', { nonce: 'sync-1' })
      await wire.next('pong')
      expect(peer.lastPong).toBeGreaterThan(baseline)

      // Replaying the already-consumed previous nonce must not refresh lastPong again.
      peer.lastPong = baseline
      wire.send('pong', { nonce: ping1.nonce })
      wire.send('ping', { nonce: 'sync-2' })
      await wire.next('pong')
      expect(peer.lastPong).toBe(baseline)

      // The second ping nonce remains valid and refreshes lastPong.
      wire.send('pong', { nonce: ping2.nonce })
      wire.send('ping', { nonce: 'sync-3' })
      await wire.next('pong')
      expect(peer.lastPong).toBeGreaterThan(baseline)

      // After three new pings, the oldest nonce has been evicted from the 2-nonce window.
      vi.advanceTimersByTime(25_000)
      const ping3 = await wire.next('ping')
      vi.advanceTimersByTime(25_000)
      await wire.next('ping')
      vi.advanceTimersByTime(25_000)
      await wire.next('ping')

      peer.lastPong = baseline
      wire.send('pong', { nonce: ping3.nonce })
      wire.send('ping', { nonce: 'sync-4' })
      await wire.next('pong')
      expect(peer.lastPong).toBe(baseline)
    } finally {
      vi.useRealTimers()
    }
  })

  it('updates an existing host version in place across upgrades and keeps device removal restricted to Web account sessions', async () => {
    const keys = generateKeyPair()
    const hostId = randomUUID()
    const initial = await request('/devices/register', 'POST', {
      v: 1,
      device: {
        deviceId: hostId,
        identityKey: keys.publicKey,
        name: 'MASO3185',
        role: 'host',
        platform: 'win32',
        clientVersion: '0.6.4',
        harnessVersion: '1.0.0-rc.1',
      },
    }, accountToken)
    expect(initial.status).toBe(200)

    const upgraded = await request('/devices/register', 'POST', {
      v: 1,
      device: {
        deviceId: hostId,
        identityKey: keys.publicKey,
        name: 'MASO3185',
        role: 'host',
        platform: 'win32',
        clientVersion: '0.6.9',
        harnessVersion: '1.0.0-rc.5',
      },
    }, accountToken)
    expect(upgraded.status).toBe(200)

    const wire = await socket({
      deviceId: hostId,
      identityKey: keys.publicKey,
      name: 'MASO3185',
      role: 'host',
      platform: 'win32',
      clientVersion: '0.6.9',
      keys,
      accessToken: upgraded.data.accessToken,
      refreshToken: upgraded.data.refreshToken,
    }, { harnessVersion: '1.0.0-rc.5' })
    await wire.next('hello.ack')

    const client = await device('client')
    const listed = await request('/devices', 'GET', undefined, client.accessToken)
    expect(listed.status).toBe(200)
    expect(listed.data.items).toHaveLength(1)
    expect(listed.data.items[0]).toMatchObject({
      deviceId: hostId,
      name: 'MASO3185',
      online: true,
      clientVersion: '0.6.9',
      harnessVersion: '1.0.0-rc.5',
    })

    // Client device Bearer tokens must not delete other devices; removal stays Web-session-only.
    const clientDelete = await request(`/account/devices/${hostId}`, 'DELETE', undefined, client.accessToken)
    expect(clientDelete.status).toBe(401)
    expect(clientDelete.data.error.code).toBe('ACCOUNT_AUTH_REQUIRED')

    const webDelete = await request(`/account/devices/${hostId}`, 'DELETE', undefined, accountToken)
    expect(webDelete.status).toBe(200)
  })
})

describe('serialized async store persistence', () => {
  it('keeps live gateway connections alive when a revoke fails during async save', async () => {
    const host = await device('host')
    const client = await device('client')
    const hostWs = await socket(host)
    await hostWs.next('hello.ack')
    const clientWs = await socket(client)
    await clientWs.next('hello.ack')

    let markSaveStarted!: () => void
    let releaseSave!: () => void
    const saveStarted = new Promise<void>(resolve => { markSaveStarted = resolve })
    const saveGate = new Promise<void>(resolve => { releaseSave = resolve })
    const saveSpy = vi.spyOn(app.store as unknown as { save: () => Promise<void> }, 'save')
      .mockImplementationOnce(async () => {
        markSaveStarted()
        await saveGate
        throw Object.assign(new Error('simulated disk error'), { code: 'ENOSPC' })
      })

    try {
      const revokePromise = request(`/account/devices/${host.deviceId}`, 'DELETE', undefined, accountToken)
      await saveStarted

      // While revoke is persisting, host remains active for HTTP auth and Gateway frame routing.
      expect((await request('/me', 'GET', undefined, host.accessToken)).status).toBe(200)
      clientWs.send('connect.request', { hostDeviceId: host.deviceId, preferredTransports: ['relay'] })
      const incoming = await hostWs.next('connect.incoming')
      expect(incoming.clientDeviceId).toBe(client.deviceId)

      releaseSave()
      const revokeResult = await revokePromise
      expect(revokeResult.status).toBe(500)
      expect(hostWs.ws.readyState).toBe(WebSocket.OPEN)
      expect((await request('/me', 'GET', undefined, host.accessToken)).status).toBe(200)
    } finally {
      releaseSave()
      saveSpy.mockRestore()
    }
  })

  it('re-validates auth inside writeQueue for queued register, register-owned-role, and self-revoke', async () => {
    const blocker = await device('host')
    const caller = await device('client')
    const reEnrolled = await device('client')
    const login = await request('/auth/login', 'POST', { email: account, password })
    expect(login.status).toBe(200)

    const origSave = (app.store as unknown as { save: (...args: unknown[]) => Promise<void> }).save.bind(app.store)
    let markBlocked!: () => void
    let releaseBlocker!: () => void
    const blocked = new Promise<void>(resolve => { markBlocked = resolve })
    const blockerGate = new Promise<void>(resolve => { releaseBlocker = resolve })
    const saveSpy = vi.spyOn(app.store as unknown as { save: (...args: unknown[]) => Promise<void> }, 'save')
      .mockImplementationOnce(async (...args: unknown[]) => {
        markBlocked()
        await blockerGate
        await origSave(...args)
      })
    const revokeSpy = vi.spyOn(app.store, 'revoke')
    const registerSpy = vi.spyOn(app.store, 'register')

    try {
      const blockerReq = request(`/devices/${blocker.deviceId}/name`, 'POST', { name: 'blocker-name' }, accountToken)
      await blocked

      // 1. Revoke caller queued ahead of caller's register-owned-role.
      const revokeCallerReq = request(`/account/devices/${caller.deviceId}`, 'DELETE', undefined, accountToken)
      await vi.waitFor(() => expect(revokeSpy).toHaveBeenCalledTimes(1))

      const ownedTargetId = randomUUID()
      const ownedReq = request('/devices/register-owned-role', 'POST', {
        v: 1,
        device: {
          deviceId: ownedTargetId,
          identityKey: generateKeyPair().publicKey,
          name: 'queued-owned-host',
          role: 'host',
          platform: 'linux',
          clientVersion: '0.6.9',
        },
      }, caller.accessToken)
      await vi.waitFor(() => expect(registerSpy).toHaveBeenCalledTimes(1))

      // 2. Account register queued while session logs out synchronously.
      const accountTargetId = randomUUID()
      const accountRegReq = request('/devices/register', 'POST', {
        v: 1,
        device: {
          deviceId: accountTargetId,
          identityKey: generateKeyPair().publicKey,
          name: 'queued-account-client',
          role: 'client',
          platform: 'linux',
          clientVersion: '0.6.9',
        },
      }, login.data.token)
      await vi.waitFor(() => expect(registerSpy).toHaveBeenCalledTimes(2))
      expect((await request('/auth/logout', 'POST', {}, login.data.token)).status).toBe(200)

      // 3. Re-register queued ahead of DELETE /devices/self with the soon-to-be-invalidated token.
      const reEnrollReq = request('/devices/register', 'POST', {
        v: 1,
        device: {
          deviceId: reEnrolled.deviceId,
          identityKey: reEnrolled.identityKey,
          name: 're-enrolled-client',
          role: reEnrolled.role,
          platform: reEnrolled.platform,
          clientVersion: reEnrolled.clientVersion,
        },
      }, accountToken)
      await vi.waitFor(() => expect(registerSpy).toHaveBeenCalledTimes(3))

      const selfRevokeReq = request('/devices/self', 'DELETE', undefined, reEnrolled.accessToken)
      await vi.waitFor(() => expect(revokeSpy).toHaveBeenCalledTimes(2))

      releaseBlocker()
      const [blockerRes, revokeCallerRes, ownedRes, accountRegRes, reEnrollRes, selfRevokeRes] = await Promise.all([
        blockerReq, revokeCallerReq, ownedReq, accountRegReq, reEnrollReq, selfRevokeReq,
      ])

      expect(blockerRes.status).toBe(200)
      expect(revokeCallerRes.status).toBe(200)
      expect([401, 403]).toContain(ownedRes.status)
      expect(accountRegRes.status).toBe(401)
      expect(accountRegRes.data.error.code).toBe('ACCOUNT_AUTH_REQUIRED')
      expect(reEnrollRes.status).toBe(200)
      expect(selfRevokeRes.status).toBe(401)
      expect(selfRevokeRes.data.error.code).toBe('AUTH_INVALID')

      const listedIds = (await request('/account/devices', 'GET', undefined, accountToken)).data.items.map((item: { deviceId: string }) => item.deviceId)
      expect(listedIds).not.toContain(ownedTargetId)
      expect(listedIds).not.toContain(accountTargetId)
      expect(listedIds).toContain(reEnrolled.deviceId)
      expect((await request('/me', 'GET', undefined, reEnrollRes.data.accessToken)).status).toBe(200)
    } finally {
      releaseBlocker()
      saveSpy.mockRestore()
      revokeSpy.mockRestore()
      registerSpy.mockRestore()
    }
  })

  it('returns 200 from POST /devices/:id/name when a revoke is queued right behind it', async () => {
    const blocker = await device('host')
    const target = await device('host')
    const origSave = (app.store as unknown as { save: (...args: unknown[]) => Promise<void> }).save.bind(app.store)
    let markBlocked!: () => void
    let releaseBlocker!: () => void
    const blocked = new Promise<void>(resolve => { markBlocked = resolve })
    const blockerGate = new Promise<void>(resolve => { releaseBlocker = resolve })
    const saveSpy = vi.spyOn(app.store as unknown as { save: (...args: unknown[]) => Promise<void> }, 'save')
      .mockImplementationOnce(async (...args: unknown[]) => {
        markBlocked()
        await blockerGate
        await origSave(...args)
      })
    const renameSpy = vi.spyOn(app.store, 'rename')
    const revokeSpy = vi.spyOn(app.store, 'revoke')

    try {
      const blockerReq = request(`/devices/${blocker.deviceId}/name`, 'POST', { name: 'hold-queue' }, accountToken)
      await blocked

      const renameReq = request(`/devices/${target.deviceId}/name`, 'POST', { name: 'renamed-before-revoke' }, accountToken)
      await vi.waitFor(() => expect(renameSpy).toHaveBeenCalledTimes(2))

      const revokeReq = request(`/account/devices/${target.deviceId}`, 'DELETE', undefined, accountToken)
      await vi.waitFor(() => expect(revokeSpy).toHaveBeenCalledTimes(1))

      releaseBlocker()
      const [blockerRes, renameRes, revokeRes] = await Promise.all([blockerReq, renameReq, revokeReq])
      expect(blockerRes.status).toBe(200)
      expect(renameRes.status).toBe(200)
      expect(renameRes.data).toMatchObject({ deviceId: target.deviceId, name: 'renamed-before-revoke' })
      expect(revokeRes.status).toBe(200)
    } finally {
      releaseBlocker()
      saveSpy.mockRestore()
      renameSpy.mockRestore()
      revokeSpy.mockRestore()
    }
  })

  it('redacts local file paths and logs only errorName and errorCode on store_save_failed', () => {
    const errorSpy = vi.spyOn(app.logger, 'error')
    try {
      const err = Object.assign(new Error(`ENOSPC: no space left on device, open '${join(dir, 'state.json.tmp')}'`), { code: 'ENOSPC' })
      app.store.onPersistError(err)
      expect(errorSpy).toHaveBeenCalledWith('store_save_failed', { errorName: 'Error', errorCode: 'ENOSPC' })
      const serialized = JSON.stringify(errorSpy.mock.calls[0])
      expect(serialized).not.toContain(dir)
      expect(serialized).not.toContain('state.json')
      expect(serialized).not.toContain('no space left')
    } finally {
      errorSpy.mockRestore()
    }
  })
})
