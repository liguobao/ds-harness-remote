import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID, scryptSync } from 'node:crypto'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { createControlFrame } from '@dsh-remote/protocol'
import { generateKeyPair } from '../../../packages/crypto/src/index.js'
import { createRemoteServer } from '../src/server.js'
import { hash, secret } from '../src/store.js'

// Multi-account isolation tests (fork). All data is synthetic; nothing here
// touches a production relay or host.
const owner = 'owner@example.com', ownerPassword = 'owner-test-password'
const guest = 'guest@example.com', guestPassword = 'guest-test-password'
let app: ReturnType<typeof createRemoteServer>, dir: string, base: string

async function request(path: string, method = 'GET', body?: unknown, token?: string) {
  const response = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { status: response.status, data: await response.json() }
}
async function start(account = owner, pass = ownerPassword) {
  app = createRemoteServer({ account, password: pass, dataFile: join(dir, 'state.json'), publicUrl: 'http://localhost:8080' })
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening')
  base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
}
async function login(email: string, password: string) {
  const result = await request('/auth/login', 'POST', { email, password })
  expect(result.status).toBe(200)
  return result.data.token as string
}
async function registerDevice(token: string, role: 'host' | 'client' = 'client') {
  const keys = generateKeyPair()
  const descriptor = { deviceId: randomUUID(), identityKey: keys.publicKey, name: `test-${role}`, role, platform: 'linux', clientVersion: '0.6.4' }
  const result = await request('/devices/register', 'POST', { v: 1, device: descriptor }, token)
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
async function socket(d: Awaited<ReturnType<typeof registerDevice>>) {
  const ws = new WebSocket(base.replace('http:', 'ws:') + '/ws/v1/connect')
  const wire = new Wire(ws); await once(ws, 'open')
  wire.send('hello', { role: d.role, deviceId: d.deviceId, accessToken: d.accessToken, protocols: [1], capabilities: ['transport.relay'], clientVersion: d.clientVersion })
  await wire.next('hello.ack')
  return wire
}

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'dsh-multi-account-')) })
afterEach(async () => { if (app) await app.close(); rmSync(dir, { recursive: true, force: true }) })

describe('v1 state migration', () => {
  it('migrates the old single account, devices and tokens without a password change', async () => {
    const salt = secret()
    const verifier = scryptSync(ownerPassword, salt, 32).toString('hex')
    const hostKeys = generateKeyPair(), clientKeys = generateKeyPair()
    const hostId = randomUUID(), clientId = randomUUID()
    const hostAccess = secret(), hostRefresh = secret(), clientAccess = secret(), clientRefresh = secret()
    const now = Date.now()
    const v1 = {
      version: 1, account: owner, salt, verifier,
      devices: {
        [hostId]: { descriptor: { deviceId: hostId, identityKey: hostKeys.publicKey, name: 'old-host', role: 'host', platform: 'linux', clientVersion: '0.6.8' }, revoked: false, lastSeenAt: 0 },
        [clientId]: { descriptor: { deviceId: clientId, identityKey: clientKeys.publicKey, name: 'old-client', role: 'client', platform: 'linux', clientVersion: '0.6.8' }, revoked: false, lastSeenAt: 0 },
      },
      tokens: {
        [hash(hostAccess)]: { kind: 'access', deviceId: hostId, expires: now + 3600_000, used: false },
        [hash(hostRefresh)]: { kind: 'refresh', deviceId: hostId, expires: now + 30 * 86400_000, used: false },
        [hash(clientAccess)]: { kind: 'access', deviceId: clientId, expires: now + 3600_000, used: false },
        [hash(clientRefresh)]: { kind: 'refresh', deviceId: clientId, expires: now + 30 * 86400_000, used: false },
      },
    }
    writeFileSync(join(dir, 'state.json'), JSON.stringify(v1))
    await start()
    const token = await login(owner, ownerPassword)
    const me = await request('/auth/me', 'GET', undefined, token)
    expect(me.data).toMatchObject({ account: owner, isAdmin: true })
    const devices = await request('/account/devices', 'GET', undefined, token)
    expect(devices.data.items.map((d: { deviceId: string }) => d.deviceId).sort()).toEqual([clientId, hostId].sort())
    // Pre-migration device bearer tokens keep working: no re-registration.
    expect((await request('/devices', 'GET', undefined, clientAccess)).status).toBe(200)
    expect((await request('/auth/refresh', 'POST', { deviceId: hostId, refreshToken: hostRefresh })).status).toBe(200)
    const migrated = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
    expect(migrated.version).toBe(2)
    expect(migrated.accounts[owner]).toMatchObject({ salt, verifier, isAdmin: true })
    expect(migrated.devices[hostId].account).toBe(owner)
    expect(migrated.tokens[hash(clientAccess)].account).toBe(owner)
    expect(JSON.stringify(migrated)).not.toContain(ownerPassword)
  })
})

describe('account isolation over REST', () => {
  it('keeps each account\'s devices invisible to the other account', async () => {
    await start()
    const ownerToken = await login(owner, ownerPassword)
    const created = await request('/admin/accounts', 'POST', { email: guest, password: guestPassword }, ownerToken)
    expect(created.status).toBe(200)
    const guestToken = await login(guest, guestPassword)
    const ownerHost = await registerDevice(ownerToken, 'host')
    const ownerClient = await registerDevice(ownerToken, 'client')
    const guestHost = await registerDevice(guestToken, 'host')
    const guestClient = await registerDevice(guestToken, 'client')

    const ownerList = await request('/account/devices', 'GET', undefined, ownerToken)
    expect(ownerList.data.items.map((d: { deviceId: string }) => d.deviceId).sort()).toEqual([ownerHost.deviceId, ownerClient.deviceId].sort())
    const guestList = await request('/account/devices', 'GET', undefined, guestToken)
    expect(guestList.data.items.map((d: { deviceId: string }) => d.deviceId).sort()).toEqual([guestHost.deviceId, guestClient.deviceId].sort())

    // A client only sees hosts of its own account.
    const ownerHosts = await request('/devices', 'GET', undefined, ownerClient.accessToken)
    expect(ownerHosts.data.items.map((d: { deviceId: string }) => d.deviceId)).toEqual([ownerHost.deviceId])
    const guestHosts = await request('/devices', 'GET', undefined, guestClient.accessToken)
    expect(guestHosts.data.items.map((d: { deviceId: string }) => d.deviceId)).toEqual([guestHost.deviceId])

    // Cross-account single-device reads, renames and deletes all report
    // the device as not found — never as forbidden, so existence does not leak.
    expect((await request(`/devices/${guestHost.deviceId}`, 'GET', undefined, ownerClient.accessToken)).status).toBe(404)
    expect((await request(`/devices/${guestHost.deviceId}/presence`, 'GET', undefined, ownerClient.accessToken)).status).toBe(404)
    expect((await request(`/account/devices/${guestHost.deviceId}`, 'PATCH', { name: 'hijack' }, ownerToken)).status).toBe(404)
    expect((await request(`/account/devices/${guestHost.deviceId}`, 'DELETE', undefined, ownerToken)).status).toBe(404)
    expect((await request(`/devices/${guestHost.deviceId}/name`, 'POST', { name: 'hijack' }, ownerToken)).status).toBe(404)
    // The guest's devices are untouched by the failed attempts.
    expect((await request('/account/devices', 'GET', undefined, guestToken)).data.items).toHaveLength(2)
    // A host bearer cannot rename a client of the other account either.
    expect((await request(`/account/devices/${guestClient.deviceId}`, 'PATCH', { name: 'hijack' }, ownerClient.accessToken)).status).toBe(404)
  })

  it('keeps device tokens bound to their account', async () => {
    await start()
    const ownerToken = await login(owner, ownerPassword)
    await request('/admin/accounts', 'POST', { email: guest, password: guestPassword }, ownerToken)
    const guestToken = await login(guest, guestPassword)
    const ownerHost = await registerDevice(ownerToken, 'host')
    // A refresh token issued to the owner's host cannot be replayed as the
    // guest's device, and vice versa.
    const guestClient = await registerDevice(guestToken, 'client')
    expect((await request('/auth/refresh', 'POST', { deviceId: guestClient.deviceId, refreshToken: ownerHost.refreshToken })).status).toBe(401)
    expect((await request('/auth/refresh', 'POST', { deviceId: ownerHost.deviceId, refreshToken: ownerHost.refreshToken })).status).toBe(200)
  })
})

describe('account isolation over the gateway', () => {
  it('refuses a cross-account connect.request as HOST_OFFLINE and lets same-account connect', async () => {
    await start()
    const ownerToken = await login(owner, ownerPassword)
    await request('/admin/accounts', 'POST', { email: guest, password: guestPassword }, ownerToken)
    const guestToken = await login(guest, guestPassword)
    const ownerHost = await registerDevice(ownerToken, 'host')
    const ownerClient = await registerDevice(ownerToken, 'client')
    const guestClient = await registerDevice(guestToken, 'client')
    const hostWire = await socket(ownerHost)
    const ownerWire = await socket(ownerClient)
    const guestWire = await socket(guestClient)

    guestWire.send('connect.request', { hostDeviceId: ownerHost.deviceId, preferredTransports: ['relay'] })
    expect(await guestWire.next('error')).toMatchObject({ code: 'HOST_OFFLINE' })
    expect(hostWire.messages.filter(m => m.type === 'connect.incoming')).toHaveLength(0)

    ownerWire.send('connect.request', { hostDeviceId: ownerHost.deviceId, preferredTransports: ['relay'] })
    const incoming = await hostWire.next('connect.incoming')
    expect(incoming.clientDeviceId).toBe(ownerClient.deviceId)
    hostWire.send('connect.accepted', { connectionId: incoming.connectionId })
    expect((await ownerWire.next('connect.accepted')).connectionId).toBe(incoming.connectionId)
  })
})

describe('admin account management', () => {
  it('lets admins create, list and delete accounts; non-admins get 403', async () => {
    await start()
    const ownerToken = await login(owner, ownerPassword)
    await request('/admin/accounts', 'POST', { email: guest, password: guestPassword }, ownerToken)
    const guestToken = await login(guest, guestPassword)

    expect((await request('/admin/accounts', 'GET', undefined, guestToken)).status).toBe(403)
    expect((await request('/admin/accounts', 'POST', { email: 'x@example.com', password: guestPassword }, guestToken)).status).toBe(403)

    const list = await request('/admin/accounts', 'GET', undefined, ownerToken)
    expect(list.status).toBe(200)
    expect(list.data.items.map((a: { email: string }) => a.email).sort()).toEqual([guest, owner].sort())
    expect(JSON.stringify(list.data)).not.toContain('verifier')
    expect(JSON.stringify(list.data)).not.toContain('salt')

    expect((await request('/admin/accounts', 'POST', { email: guest, password: guestPassword }, ownerToken)).status).toBe(409)
    expect((await request('/admin/accounts', 'POST', { email: 'bad', password: guestPassword }, ownerToken)).status).toBe(400)
    expect((await request('/admin/accounts', 'POST', { email: 'new@example.com', password: 'short' }, ownerToken)).status).toBe(400)

    // The admin cannot delete its own account, or an unknown one.
    expect((await request(`/admin/accounts/${encodeURIComponent(owner)}`, 'DELETE', undefined, ownerToken)).status).toBe(403)
    expect((await request('/admin/accounts/nope%40example.com', 'DELETE', undefined, ownerToken)).status).toBe(404)

    // Deleting an account revokes its devices and ends its logins.
    const guestHost = await registerDevice(guestToken, 'host')
    expect((await request(`/admin/accounts/${encodeURIComponent(guest)}`, 'DELETE', undefined, ownerToken)).status).toBe(200)
    expect((await request('/auth/login', 'POST', { email: guest, password: guestPassword })).status).toBe(401)
    expect((await request('/devices', 'GET', undefined, guestHost.accessToken)).status).toBe(401)
    expect((await request('/account/devices', 'GET', undefined, ownerToken)).data.items).toHaveLength(0)
  })

  it('supports self-service and admin password changes', async () => {
    await start()
    const ownerToken = await login(owner, ownerPassword)
    await request('/admin/accounts', 'POST', { email: guest, password: guestPassword }, ownerToken)
    let guestToken = await login(guest, guestPassword)

    expect((await request('/auth/password', 'POST', { currentPassword: 'wrong-password', newPassword: 'guest-new-password' }, guestToken)).status).toBe(401)
    expect((await request('/auth/password', 'POST', { currentPassword: guestPassword, newPassword: 'guest-new-password' }, guestToken)).status).toBe(200)
    // The password change ends the old web session, but device tokens live on.
    expect((await request('/auth/me', 'GET', undefined, guestToken)).status).toBe(401)
    expect((await request('/auth/login', 'POST', { email: guest, password: guestPassword })).status).toBe(401)
    guestToken = await login(guest, 'guest-new-password')

    // Admin reset: the old password stops working, the new one works.
    expect((await request(`/admin/accounts/${encodeURIComponent(guest)}/password`, 'POST', { password: 'guest-reset-password' }, ownerToken)).status).toBe(200)
    expect((await request('/auth/login', 'POST', { email: guest, password: 'guest-new-password' })).status).toBe(401)
    expect((await request('/auth/login', 'POST', { email: guest, password: 'guest-reset-password' })).status).toBe(200)
    expect((await request('/auth/me', 'GET', undefined, guestToken)).status).toBe(401)
  })

  it('rejects wrong passwords and unknown accounts at login', async () => {
    await start()
    expect((await request('/auth/login', 'POST', { email: owner, password: 'wrong-password' })).status).toBe(401)
    expect((await request('/auth/login', 'POST', { email: 'nobody@example.com', password: ownerPassword })).status).toBe(401)
    const token = await login(owner, ownerPassword)
    const me = await request('/auth/me', 'GET', undefined, token)
    expect(me.data).toMatchObject({ account: owner, isAdmin: true })
  })
})
