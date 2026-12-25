import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { createControlFrame } from '@ds-harness-remote/protocol'
import { NoiseIkSession, createNoisePrologue, fromBase64Url, generateKeyPair, toBase64Url } from '../../../packages/crypto/src/index.js'
import { createRemoteServer, type Config } from '../src/server.js'
import { computePairingProof, PAIRING_PROTOCOL, PAIRING_QR_FORMAT, verifyPairingProof } from '../src/pairing.js'
import { createPrivateKey } from 'node:crypto'

const account = 'owner@example.com'
const password = 'local-test-password'

interface WireFrame {
  type: string
  payload: Record<string, unknown>
}

class Wire {
  readonly messages: WireFrame[] = []
  private readonly waiters: Array<() => void> = []

  constructor(readonly ws: WebSocket) {
    ws.on('message', raw => {
      this.messages.push(JSON.parse(raw.toString()) as WireFrame)
      for (const notify of this.waiters.splice(0)) notify()
    })
  }

  send(type: Parameters<typeof createControlFrame>[0], payload: unknown): void {
    this.ws.send(JSON.stringify(createControlFrame(type, payload)))
  }

  async next<T = Record<string, unknown>>(type: string, timeoutMs = 3000): Promise<T> {
    const until = Date.now() + timeoutMs
    while (Date.now() < until) {
      const idx = this.messages.findIndex(m => m.type === type)
      if (idx >= 0) return this.messages.splice(idx, 1)[0]!.payload as T
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 25)
        this.waiters.push(() => { clearTimeout(timer); resolve() })
      })
    }
    throw new Error(`Missing frame ${type}`)
  }
}

describe('dsh-pairing-v1 fixed proof vectors', () => {
  it('matches all official proof_v1.json vectors byte for byte', () => {
    const fixturePath = fileURLToPath(new URL('../../../packages/protocol/fixtures/pairing/v1/proof.json', import.meta.url))
    const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as {
      sessionId: string
      devicePrivateKey: string
      devicePublicKey: string
      serverPrivateKey: string
      serverPublicKey: string
      vectors: Array<{
        side: 'host' | 'mobile'
        path: string
        body: string
        proofKey: string
        message: string
        proof: string
      }>
    }
    const serverPrivObj = createPrivateKey({
      key: Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), Buffer.from(fixture.serverPrivateKey, 'base64url')]),
      format: 'der',
      type: 'pkcs8',
    })
    for (const vector of fixture.vectors) {
      const clientProof = computePairingProof(
        fixture.devicePrivateKey,
        fixture.serverPublicKey,
        fixture.sessionId,
        vector.path,
        vector.body,
        vector.side,
      )
      expect(clientProof).toBe(vector.proof)
      expect(() => verifyPairingProof(
        serverPrivObj,
        fixture.devicePublicKey,
        fixture.sessionId,
        vector.path,
        vector.body,
        vector.side,
        vector.proof,
      )).not.toThrow()
    }
  })
})

describe('dsh-pairing-v1, agents-only hosts, and multi-host concurrent Hive links', () => {
  let dir: string
  let app: ReturnType<typeof createRemoteServer> | undefined
  let base: string
  let accountToken: string
  const sockets: WebSocket[] = []
  const noiseSessions: NoiseIkSession[] = []

  async function start(overrides: Partial<Config> = {}): Promise<void> {
    if (app) {
      await app.close()
      app = undefined
    }
    app = createRemoteServer({
      account,
      password,
      dataFile: join(dir, 'state.json'),
      publicUrl: 'http://localhost:8080',
      logLevel: 'silent',
      devicePairing: { enabled: true, createRateLimit: 100, resolveRateLimit: 100, requestRateLimit: 500 },
      ...overrides,
    })
    app.server.listen(0, '127.0.0.1')
    await once(app.server, 'listening')
    base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
    const login = await api('/auth/login', 'POST', { email: account, password })
    expect(login.status).toBe(200)
    accountToken = login.data.token as string
  }

  async function api(path: string, method = 'GET', body?: unknown, token?: string, headers: Record<string, string> = {}) {
    const rawBody = typeof body === 'string' ? body : body === undefined ? undefined : JSON.stringify(body)
    const response = await fetch(`${base}/api/v1${path}`, {
      method,
      headers: {
        ...(rawBody !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      ...(rawBody !== undefined ? { body: rawBody } : {}),
    })
    return { status: response.status, data: await response.json() as Record<string, any>, headers: response.headers }
  }

  async function registerStandard(role: 'host' | 'client', overrides: Record<string, unknown> = {}, keys = generateKeyPair()) {
    const descriptor = {
      deviceId: randomUUID(),
      identityKey: keys.publicKey,
      name: `std-${role}`,
      role,
      platform: 'linux',
      clientVersion: '0.6.12',
      ...overrides,
    }
    const res = await api('/devices/register', 'POST', { v: 1, device: descriptor }, accountToken)
    expect(res.status).toBe(200)
    return { ...descriptor, keys, accessToken: res.data.accessToken as string, refreshToken: res.data.refreshToken as string }
  }

  async function openSocket(
    dev: { deviceId: string; role: 'host' | 'client'; accessToken: string; clientVersion?: string },
    helloOverrides: Record<string, unknown> = {},
  ) {
    const ws = new WebSocket(`${base.replace('http:', 'ws:')}/ws/v1/connect`)
    sockets.push(ws)
    const wire = new Wire(ws)
    await once(ws, 'open')
    wire.send('hello', {
      role: dev.role,
      deviceId: dev.deviceId,
      accessToken: dev.accessToken,
      protocols: [1],
      capabilities: ['transport.relay', 'transport.relay.attach', 'transport.lan', 'transport.p2p'],
      ...(dev.clientVersion ? { clientVersion: dev.clientVersion } : {}),
      ...helloOverrides,
    })
    return wire
  }

  async function pairDevices(hostIdentity: { deviceId: string; keys: ReturnType<typeof generateKeyPair>; name?: string; clientVersion?: string | null }, mobileIdentity: { deviceId: string; keys: ReturnType<typeof generateKeyPair>; name?: string }) {
    const created = await api('/device-pairing/sessions', 'POST', {
      v: 1,
      device: {
        deviceId: hostIdentity.deviceId,
        name: hostIdentity.name ?? 'My Desktop',
        role: 'host',
        platform: 'linux',
        identityKey: hostIdentity.keys.publicKey,
        ...(hostIdentity.clientVersion !== undefined ? { clientVersion: hostIdentity.clientVersion } : {}),
      },
    })
    expect(created.status).toBe(200)
    const session = created.data
    const claimPath = `/api/v1/device-pairing/sessions/${session.sessionId}/claim`
    const claimRaw = JSON.stringify({
      scanSecret: session.scanSecret,
      device: {
        deviceId: mobileIdentity.deviceId,
        name: mobileIdentity.name ?? 'My Phone',
        role: 'client',
        platform: 'android',
        identityKey: mobileIdentity.keys.publicKey,
      },
    })
    const claimProof = computePairingProof(mobileIdentity.keys.privateKey, session.serverPublicKey, session.sessionId, claimPath, claimRaw, 'mobile')
    const claimed = await api(claimPath.slice('/api/v1'.length), 'POST', claimRaw, undefined, { 'X-DSH-Pairing-Proof': claimProof })
    expect(claimed.status).toBe(200)

    const confirmPath = `/api/v1/device-pairing/sessions/${session.sessionId}/host/confirm`
    const confirmRaw = JSON.stringify({ submissionId: randomUUID(), verificationCode: claimed.data.verificationCode })
    const confirmProof = computePairingProof(hostIdentity.keys.privateKey, session.serverPublicKey, session.sessionId, confirmPath, confirmRaw, 'host')
    const confirmed = await api(confirmPath.slice('/api/v1'.length), 'POST', confirmRaw, undefined, { 'X-DSH-Pairing-Proof': confirmProof })
    expect(confirmed.status).toBe(200)

    const mobileStatusPath = `/api/v1/device-pairing/sessions/${session.sessionId}/mobile/status`
    const mobileStatusProof = computePairingProof(mobileIdentity.keys.privateKey, session.serverPublicKey, session.sessionId, mobileStatusPath, '{}', 'mobile')
    const mobileStatus = await api(mobileStatusPath.slice('/api/v1'.length), 'POST', '{}', undefined, { 'X-DSH-Pairing-Proof': mobileStatusProof })
    return { session, claimed, confirmed, mobileStatus }
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'dsh-server-pairing-'))
    await start()
  })

  afterEach(async () => {
    for (const s of noiseSessions.splice(0)) s.destroy()
    for (const ws of sockets.splice(0)) ws.terminate()
    if (app) {
      await app.close()
      app = undefined
    }
    rmSync(dir, { recursive: true, force: true })
  })

  it('completes end-to-end dsh-pairing-v1 + fragment-ticket-v1, Noise/Relay traffic, and scoped membership revocation', async () => {
    // 1. Discovery & safe /pair landing page
    const providers = await api('/auth/oauth/providers')
    expect(providers.status).toBe(200)
    expect(providers.headers.get('cache-control')).toBe('no-store')
    expect(providers.data).toEqual({
      items: [],
      capabilities: {
        devicePairing: PAIRING_PROTOCOL,
        devicePairingQr: PAIRING_QR_FORMAT,
      },
    })

    const pairPage = await fetch(`${base}/pair`)
    expect(pairPage.status).toBe(200)
    expect(pairPage.headers.get('cache-control')).toBe('no-store')
    expect(pairPage.headers.get('referrer-policy')).toBe('no-referrer')
    expect(pairPage.headers.get('content-security-policy')).toContain("default-src 'none'")
    const html = await pairPage.text()
    expect(html).not.toContain('<script')

    // 2. Host creates session without harnessVersion or clientVersion
    const hostKeys = generateKeyPair()
    const hostId = randomUUID()
    const created = await api('/device-pairing/sessions', 'POST', {
      v: 1,
      device: {
        deviceId: hostId,
        name: 'Agents-Only PC',
        role: 'host',
        platform: 'win32',
        identityKey: hostKeys.publicKey,
      },
    })
    expect(created.status).toBe(200)
    expect(created.data).toMatchObject({
      v: 1,
      host: {
        deviceId: hostId,
        name: 'Agents-Only PC',
        role: 'host',
        platform: 'win32',
        identityKey: hostKeys.publicKey,
        clientVersion: null,
        harnessVersion: null,
      },
    })
    const { sessionId, serverPublicKey, scanSecret, expiresAt } = created.data

    // 3. Short QR resolve is read-only & repeatable; unknown ticket -> 404, invalid -> 422
    const res1 = await api('/device-pairing/resolve', 'POST', { ticket: scanSecret })
    const res2 = await api('/device-pairing/resolve', 'POST', { ticket: scanSecret })
    expect(res1.status).toBe(200)
    expect(res2.status).toBe(200)
    expect(res1.data).toEqual(created.data)
    expect((await api('/device-pairing/resolve', 'POST', { ticket: generateKeyPair().publicKey })).status).toBe(404)
    expect((await api('/device-pairing/resolve', 'POST', { ticket: 'bad', extra: 1 })).status).toBe(422)

    // 4. Phone claims with mobile proof; idempotent retry returns same 8-digit code; other phone rejected
    const phoneKeys = generateKeyPair()
    const phoneId = randomUUID()
    const claimPath = `/api/v1/device-pairing/sessions/${sessionId}/claim`
    const claimRaw = JSON.stringify({
      scanSecret,
      device: {
        deviceId: phoneId,
        name: 'My Phone',
        role: 'client',
        platform: 'android',
        identityKey: phoneKeys.publicKey,
      },
    })
    const claimProof = computePairingProof(phoneKeys.privateKey, serverPublicKey, sessionId, claimPath, claimRaw, 'mobile')
    const denied = await api(claimPath.slice('/api/v1'.length), 'POST', claimRaw, undefined, { 'X-DSH-Pairing-Proof': claimProof })
    expect(denied).toMatchObject({ status: 403, data: { error: { code: 'PAIRING_REQUIRED' } } })
    expect(denied.data).not.toHaveProperty('verificationCode')
    expect((await api('/account/devices', 'GET', undefined, accountToken)).data.items).toEqual([])
    expect((await api('/device-pairing/resolve', 'POST', { ticket: scanSecret })).data).toEqual(created.data)

    // Registering the phone under the configured account makes the same QR eligible.
    await registerStandard('client', { deviceId: phoneId, name: 'My Phone', platform: 'android' }, phoneKeys)
    const claimed1 = await api(claimPath.slice('/api/v1'.length), 'POST', claimRaw, undefined, { 'X-DSH-Pairing-Proof': claimProof })
    expect(claimed1.status).toBe(200)
    expect(claimed1.data.state).toBe('claimed')
    expect(claimed1.data.verificationCode).toMatch(/^[0-9]{8}$/)
    expect(claimed1.data.expiresAt).toBe(expiresAt)

    // Resolve now returns 404 once claimed
    expect((await api('/device-pairing/resolve', 'POST', { ticket: scanSecret })).status).toBe(404)

    // Exact-bytes idempotent retry recovers the same code
    const claimed2 = await api(claimPath.slice('/api/v1'.length), 'POST', claimRaw, undefined, { 'X-DSH-Pairing-Proof': claimProof })
    expect(claimed2.status).toBe(200)
    expect(claimed2.data).toEqual(claimed1.data)

    // Second phone cannot hijack claimed session
    const intruderKeys = generateKeyPair()
    const intruderRaw = JSON.stringify({
      scanSecret,
      device: { deviceId: randomUUID(), name: 'Intruder', role: 'client', platform: 'ios', identityKey: intruderKeys.publicKey },
    })
    const intruderProof = computePairingProof(intruderKeys.privateKey, serverPublicKey, sessionId, claimPath, intruderRaw, 'mobile')
    expect((await api(claimPath.slice('/api/v1'.length), 'POST', intruderRaw, undefined, { 'X-DSH-Pairing-Proof': intruderProof })).status).toBe(401)

    // 5. Host status never leaks verificationCode
    const hostStatusPath = `/api/v1/device-pairing/sessions/${sessionId}/host/status`
    const hostStatusProof = computePairingProof(hostKeys.privateKey, serverPublicKey, sessionId, hostStatusPath, '{}', 'host')
    const hostPending = await api(hostStatusPath.slice('/api/v1'.length), 'POST', '{}', undefined, { 'X-DSH-Pairing-Proof': hostStatusProof })
    expect(hostPending.status).toBe(200)
    expect(hostPending.data.state).toBe('claimed')
    expect(hostPending.data.mobile.deviceId).toBe(phoneId)
    expect(JSON.stringify(hostPending.data)).not.toContain(claimed1.data.verificationCode)

    // 6. Malformed confirm returns 422 without consuming the single verification attempt
    const confirmPath = `/api/v1/device-pairing/sessions/${sessionId}/host/confirm`
    const badConfirmRaw = JSON.stringify({ submissionId: randomUUID(), verificationCode: '1234' })
    const badConfirmProof = computePairingProof(hostKeys.privateKey, serverPublicKey, sessionId, confirmPath, badConfirmRaw, 'host')
    expect((await api(confirmPath.slice('/api/v1'.length), 'POST', badConfirmRaw, undefined, { 'X-DSH-Pairing-Proof': badConfirmProof })).status).toBe(422)

    // Duplicate JSON key -> 422 without consuming attempt
    const dupRaw = `{"submissionId":"${randomUUID()}","verificationCode":"00000000","verificationCode":"${claimed1.data.verificationCode}"}`
    const dupProof = computePairingProof(hostKeys.privateKey, serverPublicKey, sessionId, confirmPath, dupRaw, 'host')
    expect((await api(confirmPath.slice('/api/v1'.length), 'POST', dupRaw, undefined, { 'X-DSH-Pairing-Proof': dupProof })).status).toBe(422)

    // 7. Valid confirm completes atomically; exact retry is idempotent; different submissionId -> 409 PAIRING_ATTEMPT_USED
    const submissionId = randomUUID()
    const confirmRaw = JSON.stringify({ submissionId, verificationCode: claimed1.data.verificationCode })
    const confirmProof = computePairingProof(hostKeys.privateKey, serverPublicKey, sessionId, confirmPath, confirmRaw, 'host')
    const confirmed = await api(confirmPath.slice('/api/v1'.length), 'POST', confirmRaw, undefined, { 'X-DSH-Pairing-Proof': confirmProof })
    expect(confirmed.status).toBe(200)
    expect(confirmed.data.state).toBe('completed')
    expect(confirmed.data.submissionId).toBe(submissionId)
    expect(confirmed.data.credentials).toMatchObject({
      account,
      accountKind: 'standard',
      inboundOnly: true,
      pairingRestricted: true,
      device: { deviceId: hostId, role: 'host', identityKey: hostKeys.publicKey },
    })

    const retrySame = await api(confirmPath.slice('/api/v1'.length), 'POST', confirmRaw, undefined, { 'X-DSH-Pairing-Proof': confirmProof })
    expect(retrySame.status).toBe(200)
    expect(retrySame.data.credentials.tokens).toEqual(confirmed.data.credentials.tokens)

    const diffRaw = JSON.stringify({ submissionId: randomUUID(), verificationCode: claimed1.data.verificationCode })
    const diffProof = computePairingProof(hostKeys.privateKey, serverPublicKey, sessionId, confirmPath, diffRaw, 'host')
    const diffRes = await api(confirmPath.slice('/api/v1'.length), 'POST', diffRaw, undefined, { 'X-DSH-Pairing-Proof': diffProof })
    expect(diffRes.status).toBe(409)
    expect(diffRes.data.error.code).toBe('PAIRING_ATTEMPT_USED')

    // 8. Mobile status gets mobile's own credentials (never host tokens, submissionId always null)
    const mobileStatusPath = `/api/v1/device-pairing/sessions/${sessionId}/mobile/status`
    const mobileStatusProof = computePairingProof(phoneKeys.privateKey, serverPublicKey, sessionId, mobileStatusPath, '{}', 'mobile')
    const mobileDone = await api(mobileStatusPath.slice('/api/v1'.length), 'POST', '{}', undefined, { 'X-DSH-Pairing-Proof': mobileStatusProof })
    expect(mobileDone.status).toBe(200)
    expect(mobileDone.data.state).toBe('completed')
    expect(mobileDone.data.submissionId).toBeNull()
    expect(mobileDone.data.credentials).toMatchObject({
      account: confirmed.data.credentials.account,
      accountKind: 'standard',
      inboundOnly: false,
      pairingRestricted: false,
      device: { deviceId: phoneId, role: 'client', identityKey: phoneKeys.publicKey },
    })
    expect(mobileDone.data.credentials.tokens.accessToken).not.toBe(confirmed.data.credentials.tokens.accessToken)

    const hostToken = confirmed.data.credentials.tokens.accessToken as string
    const phoneToken = mobileDone.data.credentials.tokens.accessToken as string

    // 9. Paired Host & Phone connect over /ws/v1/connect and exchange Noise IK ciphertext
    const hostWs = await openSocket({ deviceId: hostId, role: 'host', accessToken: hostToken, clientVersion: '0.1.0' })
    await hostWs.next('hello.ack')
    const phoneWs = await openSocket({ deviceId: phoneId, role: 'client', accessToken: phoneToken, clientVersion: '0.1.0' })
    await phoneWs.next('hello.ack')

    const listed = await api('/devices', 'GET', undefined, phoneToken)
    expect(listed.status).toBe(200)
    expect(listed.data.items).toHaveLength(1)
    expect(listed.data.items[0].deviceId).toBe(hostId)
    expect(listed.data.items[0].online).toBe(true)

    phoneWs.send('connect.request', { hostDeviceId: hostId, preferredTransports: ['relay'] })
    const incoming = await hostWs.next('connect.incoming')
    expect(incoming.clientDeviceId).toBe(phoneId)
    expect(incoming.clientIdentityKey).toBe(phoneKeys.publicKey)
    hostWs.send('connect.accepted', { connectionId: incoming.connectionId })
    expect(await phoneWs.next('connect.accepted')).toMatchObject({ connectionId: incoming.connectionId, parallelConnections: true })

    const prologue = createNoisePrologue(incoming.connectionId as string, hostId, phoneId)
    const initiator = new NoiseIkSession({ role: 'initiator', localPrivateKey: phoneKeys.privateKey, localPublicKey: phoneKeys.publicKey, remotePublicKey: hostKeys.publicKey, prologue })
    const responder = new NoiseIkSession({ role: 'responder', localPrivateKey: hostKeys.privateKey, localPublicKey: hostKeys.publicKey, remotePublicKey: phoneKeys.publicKey, prologue })
    noiseSessions.push(initiator, responder)
    phoneWs.send('secure.handshake', { connectionId: incoming.connectionId, targetDeviceId: hostId, step: 1, data: toBase64Url(initiator.writeHandshake()) })
    responder.readHandshake(fromBase64Url((await hostWs.next('secure.handshake')).data as string))
    hostWs.send('secure.handshake', { connectionId: incoming.connectionId, targetDeviceId: phoneId, step: 2, data: toBase64Url(responder.writeHandshake()) })
    initiator.readHandshake(fromBase64Url((await phoneWs.next('secure.handshake')).data as string))

    const sealed = toBase64Url(initiator.encrypt(new TextEncoder().encode('paired-rpc')))
    phoneWs.send('relay', { connectionId: incoming.connectionId, targetDeviceId: hostId, counter: 0, ciphertext: sealed })
    const relayed = await hostWs.next('relay')
    expect(new TextDecoder().decode(responder.decrypt(fromBase64Url(relayed.ciphertext as string)))).toBe('paired-rpc')

    // 10. Memberships list & scoped revocation drops link, blocks discovery/reconnect, and blocks credential recovery
    const memberships = await api('/device-memberships', 'GET', undefined, phoneToken)
    expect(memberships.status).toBe(200)
    expect(memberships.data.items).toHaveLength(1)
    expect(memberships.data.items[0].peer.deviceId).toBe(hostId)

    const revoke = await api(`/device-memberships/${hostId}`, 'DELETE', undefined, phoneToken)
    expect(revoke.status).toBe(200)
    expect(await phoneWs.next('error')).toMatchObject({ code: 'MEMBERSHIP_REQUIRED', connectionId: incoming.connectionId })
    expect((await api('/device-directory', 'GET', undefined, phoneToken)).data).toEqual({ items: [], unavailableDeviceIds: [] })
    expect((await api('/devices', 'GET', undefined, phoneToken)).data.items).toEqual([])
    expect((await api(`/devices/${hostId}`, 'GET', undefined, phoneToken)).status).toBe(403)
    expect((await api(mobileStatusPath.slice('/api/v1'.length), 'POST', '{}', undefined, { 'X-DSH-Pairing-Proof': mobileStatusProof })).status).toBe(409)
  })

  it('enforces single-attempt failure, pairingRestricted isolation, standard-account inheritance, and multi-device pairing', async () => {
    const stdHostA = await registerStandard('host', { name: 'Owner Host A' })
    const stdHostB = await registerStandard('host', { name: 'Owner Host B' })
    const stdClient = await registerStandard('client', { name: 'Owner Client' })

    // 1. Wrong code fails terminally on the single attempt
    const failHostKeys = stdHostA.keys
    const failHostId = stdHostA.deviceId
    const failPhoneKeys = generateKeyPair()
    const failPhoneId = randomUUID()
    const s1 = (await api('/device-pairing/sessions', 'POST', {
      v: 1,
      device: { deviceId: failHostId, name: 'Fail Host', role: 'host', platform: 'linux', identityKey: failHostKeys.publicKey },
    })).data
    const c1Path = `/api/v1/device-pairing/sessions/${s1.sessionId}/claim`
    const c1Raw = JSON.stringify({
      scanSecret: s1.scanSecret,
      device: { deviceId: failPhoneId, name: 'Fail Phone', role: 'client', platform: 'android', identityKey: failPhoneKeys.publicKey },
    })
    const c1 = await api(c1Path.slice('/api/v1'.length), 'POST', c1Raw, undefined, {
      'X-DSH-Pairing-Proof': computePairingProof(failPhoneKeys.privateKey, s1.serverPublicKey, s1.sessionId, c1Path, c1Raw, 'mobile'),
    })
    const wrongCode = c1.data.verificationCode === '00000000' ? '00000001' : '00000000'
    const confPath = `/api/v1/device-pairing/sessions/${s1.sessionId}/host/confirm`
    const wrongRaw = JSON.stringify({ submissionId: randomUUID(), verificationCode: wrongCode })
    const wrongRes = await api(confPath.slice('/api/v1'.length), 'POST', wrongRaw, undefined, {
      'X-DSH-Pairing-Proof': computePairingProof(failHostKeys.privateKey, s1.serverPublicKey, s1.sessionId, confPath, wrongRaw, 'host'),
    })
    expect(wrongRes.status).toBe(200)
    expect(wrongRes.data.state).toBe('failed')
    expect(wrongRes.data.failureReason).toBe('verification_failed')
    expect(wrongRes.data.attemptConsumed).toBe(true)

    const rightRaw = JSON.stringify({ submissionId: randomUUID(), verificationCode: c1.data.verificationCode })
    const rightAfterWrong = await api(confPath.slice('/api/v1'.length), 'POST', rightRaw, undefined, {
      'X-DSH-Pairing-Proof': computePairingProof(failHostKeys.privateKey, s1.serverPublicKey, s1.sessionId, confPath, rightRaw, 'host'),
    })
    expect(rightAfterWrong.status).toBe(409)
    expect(rightAfterWrong.data.error.code).toBe('PAIRING_ATTEMPT_USED')

    // 2. A newly paired Host can add a phone without granting access to unrelated Hosts.
    const isoHost = { deviceId: randomUUID(), keys: generateKeyPair() }
    const isoPhone = { deviceId: randomUUID(), keys: generateKeyPair() }
    const anchored = await pairDevices(isoHost, await registerStandard('client'))
    expect(anchored.confirmed.data.credentials).toMatchObject({
      account, accountKind: 'standard', inboundOnly: true, pairingRestricted: true,
    })
    const iso = await pairDevices(isoHost, isoPhone)
    const isoHostToken = iso.confirmed.data.credentials.tokens.accessToken as string
    const isoPhoneToken = iso.mobileStatus.data.credentials.tokens.accessToken as string

    expect((await api('/device-directory', 'GET', undefined, isoPhoneToken)).data).toEqual({
      items: [expect.objectContaining({ deviceId: isoHost.deviceId })], unavailableDeviceIds: [],
    })
    expect((await api('/devices', 'GET', undefined, isoPhoneToken)).data.items.map((x: any) => x.deviceId)).toEqual([isoHost.deviceId])
    expect((await api(`/devices/${stdHostA.deviceId}`, 'GET', undefined, isoPhoneToken)).status).toBe(403)
    expect((await api(`/account/devices/${stdHostA.deviceId}`, 'PATCH', { name: 'pwned' }, isoPhoneToken)).status).toBe(403)
    expect((await api(`/devices/${isoHost.deviceId}`, 'GET', undefined, stdClient.accessToken)).status).toBe(403)
    expect((await api('/account/devices', 'GET', undefined, accountToken)).data.items.map((x: any) => x.deviceId)).toContain(isoHost.deviceId)
    expect((await api('/account/devices', 'GET', undefined, isoPhoneToken)).status).toBe(401)

    // register-owned-role forbidden for pairing-restricted devices
    const ownedAttempt = await api('/devices/register-owned-role', 'POST', {
      v: 1,
      device: { deviceId: randomUUID(), name: 'Escalated', role: 'client', platform: 'linux', identityKey: generateKeyPair().publicKey, clientVersion: '0.6.12' },
    }, isoHostToken)
    expect(ownedAttempt.status).toBe(403)
    expect(ownedAttempt.data.error.code).toBe('DEVICE_SCOPE_REQUIRED')

    // Account register cannot re-register a pairingRestricted device
    const escalateReg = await api('/devices/register', 'POST', {
      v: 1,
      device: { deviceId: isoHost.deviceId, name: 'Escalated', role: 'host', platform: 'linux', identityKey: isoHost.keys.publicKey, clientVersion: '0.6.12' },
    }, accountToken)
    expect(escalateReg.status).toBe(403)
    expect(escalateReg.data.error.code).toBe('DEVICE_SCOPE_REQUIRED')

    // 3. Pairing existing standard Host A with a new Phone inherits standard account but scopes Phone ONLY to Host A
    const pairedToStdPhone = { deviceId: randomUUID(), keys: generateKeyPair() }
    const stdPaired = await pairDevices({ deviceId: stdHostA.deviceId, keys: stdHostA.keys, name: stdHostA.name, clientVersion: stdHostA.clientVersion }, pairedToStdPhone)
    expect(stdPaired.confirmed.data.state).toBe('completed')
    expect(stdPaired.confirmed.data.credentials).toMatchObject({
      account,
      accountKind: 'standard',
      inboundOnly: false,
      pairingRestricted: false,
    })
    expect(stdPaired.mobileStatus.data.credentials).toMatchObject({
      account,
      accountKind: 'standard',
      inboundOnly: false,
      pairingRestricted: true,
    })
    const scopedPhoneToken = stdPaired.mobileStatus.data.credentials.tokens.accessToken as string
    // Pre-existing Host A token stays valid!
    expect((await api('/me', 'GET', undefined, stdHostA.accessToken)).status).toBe(200)
    // Scoped phone sees ONLY stdHostA, NOT stdHostB!
    expect((await api('/devices', 'GET', undefined, scopedPhoneToken)).data.items.map((x: any) => x.deviceId)).toEqual([stdHostA.deviceId])
    expect((await api(`/devices/${stdHostB.deviceId}`, 'GET', undefined, scopedPhoneToken)).status).toBe(403)

    // 4. A second explicit pairing adds only Host B to the restricted phone.
    const added = await pairDevices(stdHostB, isoPhone)
    expect(added.confirmed.data.state).toBe('completed')
    expect((await api('/devices', 'GET', undefined, isoPhoneToken)).data.items.map((x: any) => x.deviceId).sort())
      .toEqual([isoHost.deviceId, stdHostB.deviceId].sort())

    // 5. Disabling devicePairing hides capability and returns 404 on pairing routes
    await start({ devicePairing: false })
    const disabledDiscovery = await api('/auth/oauth/providers')
    expect(disabledDiscovery.status).toBe(200)
    expect(disabledDiscovery.data).toEqual({ items: [], capabilities: {} })
    expect((await api('/device-pairing/sessions', 'POST', {})).status).toBe(404)
  })

  it('keeps both Host links on one client socket and revokes only the selected pair', async () => {
    const client = await registerStandard('client')
    const wire = await openSocket(client)
    await wire.next('hello.ack')
    async function connect() {
      const host = await registerStandard('host')
      const remote = await openSocket(host)
      await remote.next('hello.ack')
      wire.send('connect.request', { hostDeviceId: host.deviceId, preferredTransports: ['relay'] })
      const incoming = await remote.next('connect.incoming')
      remote.send('connect.accepted', { connectionId: incoming.connectionId })
      await wire.next('connect.accepted')
      return { host, id: incoming.connectionId as string }
    }
    const a = await connect(), b = await connect()
    const active = (id: string) => app!.gateway.authorizeIce(client.deviceId, id)
    expect(active(a.id)).toBe(true)
    expect(active(b.id)).toBe(true)
    expect((await api(`/device-memberships/${a.host.deviceId}`, 'DELETE', undefined, client.accessToken)).status).toBe(200)
    const revoked = await wire.next('error')
    expect(revoked).toMatchObject({ code: 'MEMBERSHIP_REQUIRED', connectionId: a.id })
    expect(active(a.id)).toBe(false)
    expect(active(b.id)).toBe(true)

    // A stale directory entry can trigger a fresh request before a connectionId exists.
    wire.send('connect.request', { hostDeviceId: a.host.deviceId, preferredTransports: ['relay'] })
    const denied = await wire.next('error')
    expect(denied.code).toBe('MEMBERSHIP_REQUIRED')
    expect(active(b.id)).toBe(true)
    expect(denied.connectionId).toBeUndefined()
    expect(denied.retryable).toBe(false)
    expect(revoked.retryable).toBe(false)
    wire.send('ping', { nonce: 'still-online' })
    expect(await wire.next('pong')).toEqual({ nonce: 'still-online' })
  })

  it('treats agents-only dsh-Go Hosts (0.1.0, no harnessVersion) as modern and supports multi-host concurrent client links', async () => {
    // Register two DSH-free agents-only dsh-Go Hosts (clientVersion 0.1.0, NO harnessVersion!) and one standard Host
    const hostA = await registerStandard('host', { name: 'dsh-go-A', clientVersion: '0.1.0' })
    const hostB = await registerStandard('host', { name: 'dsh-go-B', clientVersion: '0.1.0' })
    const hostC = await registerStandard('host', { name: 'dsh-remote-C', clientVersion: '0.6.12', harnessVersion: '0.2.3' })
    const hiveClient = await registerStandard('client', { name: 'dsh-go-hive-client', clientVersion: '0.1.0' })
    const phoneClient = await registerStandard('client', { name: 'dsh-go-phone', clientVersion: '0.1.0' })

    // Verify agents-only hosts appear cleanly in /devices and /devices/:id without harnessVersion
    const listed = await api('/devices', 'GET', undefined, hiveClient.accessToken)
    expect(listed.status).toBe(200)
    const listedA = listed.data.items.find((i: any) => i.deviceId === hostA.deviceId)
    expect(listedA).toMatchObject({ deviceId: hostA.deviceId, name: 'dsh-go-A', clientVersion: '0.1.0' })
    expect(listedA.harnessVersion).toBeUndefined()

    const wsA = await openSocket(hostA)
    const wsB = await openSocket(hostB)
    const wsC = await openSocket(hostC)
    await wsA.next('hello.ack')
    await wsB.next('hello.ack')
    await wsC.next('hello.ack')

    // Open 3 concurrent tunnels from the SAME hiveClient to Host A, Host B, and Host C simultaneously
    async function connectAndHandshake(
      clientDev: typeof hiveClient,
      hostDev: typeof hostA,
      hostWire: Wire,
      preferredTransports: string[] = ['relay'],
    ) {
      const clientWire = await openSocket(clientDev, { capabilities: ['transport.relay', 'transport.relay.attach', 'transport.lan', 'transport.p2p'] })
      await clientWire.next('hello.ack')
      clientWire.send('connect.request', { hostDeviceId: hostDev.deviceId, preferredTransports })
      const incoming = await hostWire.next('connect.incoming')
      hostWire.send('connect.accepted', { connectionId: incoming.connectionId })
      const accepted = await clientWire.next('connect.accepted')
      expect(accepted).toMatchObject({ connectionId: incoming.connectionId, parallelConnections: true })
      const connectionId = incoming.connectionId as string

      // Verify transport.selected ('relay') IS forwarded to 0.1.0 agents-only Host (critical for WebRTC->Relay fallback!)
      clientWire.send('transport.selected', { connectionId, targetDeviceId: hostDev.deviceId, transport: 'relay' })
      expect(await hostWire.next('transport.selected')).toMatchObject({ connectionId, transport: 'relay' })

      const prologue = createNoisePrologue(connectionId, hostDev.deviceId, clientDev.deviceId)
      const initiator = new NoiseIkSession({ role: 'initiator', localPrivateKey: clientDev.keys.privateKey, localPublicKey: clientDev.keys.publicKey, remotePublicKey: hostDev.keys.publicKey, prologue })
      const responder = new NoiseIkSession({ role: 'responder', localPrivateKey: hostDev.keys.privateKey, localPublicKey: hostDev.keys.publicKey, remotePublicKey: clientDev.keys.publicKey, prologue })
      noiseSessions.push(initiator, responder)
      clientWire.send('secure.handshake', { connectionId, targetDeviceId: hostDev.deviceId, step: 1, data: toBase64Url(initiator.writeHandshake()) })
      responder.readHandshake(fromBase64Url((await hostWire.next('secure.handshake')).data as string))
      hostWire.send('secure.handshake', { connectionId, targetDeviceId: clientDev.deviceId, step: 2, data: toBase64Url(responder.writeHandshake()) })
      initiator.readHandshake(fromBase64Url((await clientWire.next('secure.handshake')).data as string))
      return { clientWire, connectionId, initiator, responder }
    }

    const linkA = await connectAndHandshake(hiveClient, hostA, wsA, ['lan', 'p2p', 'relay'])
    const linkB = await connectAndHandshake(hiveClient, hostB, wsB)
    const linkC = await connectAndHandshake(hiveClient, hostC, wsC)

    // A second distinct client (phone) ALSO connects concurrently to the 0.1.0 agents-only Host A without evicting hiveClient!
    const phoneLinkA = await connectAndHandshake(phoneClient, hostA, wsA)
    expect(linkA.clientWire.messages.filter(m => m.type === 'error')).toEqual([])

    // Bidirectional encrypted RPC frames (agents-only describe + Hive frames) flow simultaneously on all 4 links!
    const describeReply = JSON.stringify({
      v: 1, id: randomUUID(), type: 'rpc.response', timestamp: Date.now(),
      payload: { requestId: 'r1', result: { capabilities: ['agent.backends.v1', 'dsh.go.agents.v1', 'dshgo.agents-only.v1'], hasDsh: false } },
    })
    for (const [label, link, hostDev, hostWire] of [
      ['A', linkA, hostA, wsA],
      ['B', linkB, hostB, wsB],
      ['C', linkC, hostC, wsC],
    ] as const) {
      link.clientWire.send('relay', {
        connectionId: link.connectionId,
        targetDeviceId: hostDev.deviceId,
        counter: 0,
        ciphertext: toBase64Url(link.initiator.encrypt(new TextEncoder().encode(`ping-${label}`))),
      })
      const toHost = await hostWire.next('relay')
      expect(toHost.connectionId).toBe(link.connectionId)
      expect(new TextDecoder().decode(link.responder.decrypt(fromBase64Url(toHost.ciphertext as string)))).toBe(`ping-${label}`)

      hostWire.send('relay', {
        connectionId: link.connectionId,
        targetDeviceId: hiveClient.deviceId,
        counter: 0,
        ciphertext: toBase64Url(link.responder.encrypt(new TextEncoder().encode(describeReply))),
      })
      const toClient = await link.clientWire.next('relay')
      expect(JSON.parse(new TextDecoder().decode(link.initiator.decrypt(fromBase64Url(toClient.ciphertext as string))))).toMatchObject({
        payload: { result: { capabilities: ['agent.backends.v1', 'dsh.go.agents.v1', 'dshgo.agents-only.v1'], hasDsh: false } },
      })
    }

    // Reconnecting Host A on a new socket replaces ONLY linkA, keeping linkB, linkC, and phoneLinkA intact!
    const linkA2 = await connectAndHandshake(hiveClient, hostA, wsA)
    expect(await linkA.clientWire.next('error')).toMatchObject({ code: 'CONNECTION_REPLACED', connectionId: linkA.connectionId })
    expect(await wsA.next('error')).toMatchObject({ code: 'CONNECTION_REPLACED', connectionId: linkA.connectionId })
    expect(linkB.clientWire.messages.filter(m => m.type === 'error')).toEqual([])
    expect(linkC.clientWire.messages.filter(m => m.type === 'error')).toEqual([])
    expect(phoneLinkA.clientWire.messages.filter(m => m.type === 'error')).toEqual([])

    // Revoking membership for Host B drops ONLY linkB; linkA2 and linkC keep flowing traffic!
    expect((await api(`/device-memberships/${hostB.deviceId}`, 'DELETE', undefined, hiveClient.accessToken)).status).toBe(200)
    expect(await linkB.clientWire.next('error')).toMatchObject({ code: 'MEMBERSHIP_REQUIRED', connectionId: linkB.connectionId })
    expect(await wsB.next('error')).toMatchObject({ code: 'MEMBERSHIP_REQUIRED', connectionId: linkB.connectionId })

    linkC.clientWire.send('relay', {
      connectionId: linkC.connectionId,
      targetDeviceId: hostC.deviceId,
      counter: 1,
      ciphertext: toBase64Url(linkC.initiator.encrypt(new TextEncoder().encode('still-alive-C'))),
    })
    const stillC = await wsC.next('relay')
    expect(new TextDecoder().decode(linkC.responder.decrypt(fromBase64Url(stillC.ciphertext as string)))).toBe('still-alive-C')

    linkA2.clientWire.send('relay', {
      connectionId: linkA2.connectionId,
      targetDeviceId: hostA.deviceId,
      counter: 0,
      ciphertext: toBase64Url(linkA2.initiator.encrypt(new TextEncoder().encode('still-alive-A2'))),
    })
    const stillA2 = await wsA.next('relay')
    expect(new TextDecoder().decode(linkA2.responder.decrypt(fromBase64Url(stillA2.ciphertext as string)))).toBe('still-alive-A2')
  })
})
