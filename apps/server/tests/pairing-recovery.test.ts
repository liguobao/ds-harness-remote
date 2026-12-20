import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { generateKeyPair } from '../../../packages/crypto/src/index.js'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { computePairingProof, PairingService } from '../src/pairing.js'
import { Store } from '../src/store.js'

let dir: string, file: string, store: Store, service: PairingService
const account = 'owner@example.com', password = 'local-test-password'
function start() {
  store = new Store(file, account, password)
  service = new PairingService(store)
}
async function restart() {
  await service.close()
  await store.flush()
  start()
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pairing-state-'))
  file = join(dir, 'state.json')
  start()
})
afterEach(async () => {
  await service.close()
  await store.flush()
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

function device<R extends 'host' | 'client'>(role: R) {
  const { publicKey, privateKey } = generateKeyPair()
  return {
    descriptor: { deviceId: randomUUID(), identityKey: publicKey, name: role, role, platform: 'linux', clientVersion: 'test' },
    privateKey,
  }
}

async function begin(host = device('host'), mobile = device('client')) {
  const created = await service.createSession({ v: 1, device: host.descriptor })
  const { sessionId: id, serverPublicKey, scanSecret } = created
  function request(side: 'host' | 'mobile', action: string, body: object) {
    const path = `/api/v1/device-pairing/sessions/${id}/${action}`
    const raw = JSON.stringify(body)
    const key = side === 'host' ? host.privateKey : mobile.privateKey
    return [path, raw, body, computePairingProof(key, serverPublicKey, id, path, raw, side)] as const
  }
  const claim = () => service.claim(id, ...request('mobile', 'claim', { scanSecret, device: mobile.descriptor }))
  const submissionId = randomUUID()
  return {
    created, claim,
    confirm: (verificationCode: string, submission = submissionId) =>
      service.confirm(id, ...request('host', 'host/confirm', { verificationCode, submissionId: submission })),
    cancel: () => service.cancel(id, 'mobile', ...request('mobile', 'mobile/cancel', {})),
    status: () => service.status(id, 'mobile', ...request('mobile', 'mobile/status', {})),
    membership: () => store.membershipFor(host.descriptor.deviceId, mobile.descriptor.deviceId),
  }
}

async function beginWithRegisteredHost() {
  const host = device('host')
  await store.register(host.descriptor)
  return begin(host)
}

it('rechecks the configured owner when confirming an outstanding claim', async () => {
  await runScenarios([
    { name: 'both new after upgrade', reason: 'PAIRING_REQUIRED' },
    { name: 'revoked after claim', reason: 'PAIRING_DEVICE_CONFLICT' },
    { name: 'different owner', reason: 'PAIRING_ACCOUNT_CONFLICT' },
  ].map(({ name, reason }) => ({ name, run: async () => {
    const host = device('host'), mobile = device('client')
    const id = host.descriptor.deviceId
    await store.register(host.descriptor)
    const pair = await begin(host, mobile)
    const { verificationCode } = await pair.claim()
    if (reason === 'PAIRING_DEVICE_CONFLICT') {
      await store.revoke(id)
    } else {
      await service.close()
      await store.flush()
      const state = JSON.parse(readFileSync(file, 'utf8'))
      if (reason === 'PAIRING_REQUIRED') delete state.devices[id]
      else state.devices[id].ownerAccount = 'other@example.com'
      writeFileSync(file, JSON.stringify(state))
      start()
    }
    expect(await pair.confirm(verificationCode)).toMatchObject({ state: 'failed', failureReason: reason, credentials: null })
    expect(pair.membership()).toBeUndefined()
    expect(store.getRaw(mobile.descriptor.deviceId)).toBeUndefined()
    await restart()
    expect(pair.status()).toMatchObject({ state: 'failed', failureReason: reason, credentials: null })
  } })))
})

it('keeps legacy device-only identities isolated and rejects cross-account pairing', async () => {
  const host = device('host'), mobile = device('client')
  await store.register(host.descriptor)
  const pair = await begin(host, mobile)
  await pair.confirm((await pair.claim()).verificationCode)
  const { tokens } = pair.status().credentials!
  await service.close()
  await store.flush()
  const state = JSON.parse(readFileSync(file, 'utf8'))
  const ownerAccount = 'dsh-device:' + randomUUID()
  const id = mobile.descriptor.deviceId
  for (const key of [host.descriptor.deviceId, id]) {
    Object.assign(state.devices[key], { ownerAccount, accountKind: 'device_only', pairingRestricted: true })
  }
  for (const key of Object.keys(state.memberships)) state.memberships[key].ownerAccount = ownerAccount
  writeFileSync(file, JSON.stringify(state))
  start()

  expect(store.list()).toEqual([])
  expect(pair.membership()).toBeUndefined()
  expect(pair.status).toThrow('PAIRING_CLOSED')
  expect(() => store.authenticate(tokens.accessToken)).toThrow('DEVICE_SCOPE_REQUIRED')
  await expect(store.refresh(id, tokens.refreshToken)).rejects.toThrow('DEVICE_SCOPE_REQUIRED')
  await expect(store.register(mobile.descriptor)).rejects.toThrow('DEVICE_SCOPE_REQUIRED')
  const registered = device('host')
  await store.register(registered.descriptor)
  await expect(begin(host)).rejects.toThrow('PAIRING_ACCOUNT_CONFLICT')
  const mixed = await begin(registered, mobile)
  await expect(mixed.claim()).rejects.toThrow('PAIRING_ACCOUNT_CONFLICT')
  expect(store.getRaw(id)).toMatchObject({ ownerAccount, accountKind: 'device_only' })
})

it('recovers the same ticket, claim and scoped results after restart without plaintext secrets', async () => {
  const host = device('host'), mobile = device('client')
  await store.register(host.descriptor)
  const pair = await begin(host, mobile)
  await restart()
  expect(service.resolveTicket({ ticket: pair.created.scanSecret })).toEqual(pair.created)
  const claim = await pair.claim()
  const disk = readFileSync(file, 'utf8')
  expect(disk.includes(pair.created.scanSecret)).toBe(false)
  expect(disk.includes(claim.verificationCode)).toBe(false)
  expect(disk.includes(store.loadPairings()[0]!.serverPrivateKey)).toBe(false)
  await restart()
  expect(await pair.claim()).toEqual(claim)
  const result = await pair.confirm(claim.verificationCode)
  const phone = pair.status()
  const saved = readFileSync(file, 'utf8')
  for (const side of [result, phone]) {
    expect(saved.includes(side.credentials!.tokens.accessToken)).toBe(false)
    expect(saved.includes(side.credentials!.tokens.refreshToken)).toBe(false)
  }
  await restart()
  expect(await pair.confirm(claim.verificationCode)).toEqual(result)
  expect(pair.status()).toEqual(phone)
  await store.revokeMembership(host.descriptor.deviceId, mobile.descriptor.deviceId)
  const replacement = await begin(host, mobile)
  await replacement.confirm((await replacement.claim()).verificationCode)
  await restart()
  expect(pair.status).toThrow('PAIRING_CLOSED')
  const credentials = replacement.status().credentials!
  await store.refresh(mobile.descriptor.deviceId, credentials.tokens.refreshToken)
  expect(replacement.status).toThrow('PAIRING_CLOSED')
})

it('serializes cancel and confirm in both orders and preserves terminal states', async () => {
  await runScenarios(['cancel', 'confirm'].map(first => ({ name: first, run: async () => {
    const pair = await beginWithRegisteredHost()
    const { verificationCode } = await pair.claim()
    const confirm = () => pair.confirm(verificationCode)
    if (first === 'cancel') {
      const [cancelled] = await Promise.all([pair.cancel(), expect(confirm()).rejects.toThrow('PAIRING_CLOSED')])
      expect(cancelled.state).toBe('cancelled')
    } else {
      const [completed, cancelled] = await Promise.all([confirm(), pair.cancel()])
      expect(completed.state).toBe('completed')
      expect(cancelled.state).toBe('completed')
    }
    await restart()
    expect(pair.status().state).toBe(first === 'cancel' ? 'cancelled' : 'completed')
    expect(Boolean(pair.membership())).toBe(first === 'confirm')
  } })))
})

it('requires the original submission after a failed grant write and never issues a second grant', async () => {
  const pair = await beginWithRegisteredHost()
  const { verificationCode } = await pair.claim()
  const before = store.list()
  const complete = store.completePairing.bind(store)
  vi.spyOn(store, 'completePairing').mockImplementationOnce(session => {
    mkdirSync(file + '.tmp')
    return complete(session)
  })
  try {
    await expect(pair.confirm(verificationCode)).rejects.toThrow('AUTHORIZATION_SYNC_PENDING')
    expect(pair.membership()).toBeUndefined()
    expect(store.list()).toEqual(before)
  } finally {
    rmSync(file + '.tmp', { recursive: true, force: true })
  }
  await restart()
  expect(pair.status()).toMatchObject({ state: 'approved', attemptConsumed: true, credentials: null })
  expect(pair.membership()).toBeUndefined()
  await expect(pair.confirm(verificationCode, randomUUID())).rejects.toThrow('PAIRING_ATTEMPT_USED')
  const [a, b] = await Promise.all([pair.confirm(verificationCode), pair.confirm(verificationCode)])
  expect(a.state).toBe('completed')
  expect(b).toEqual(a)
})

it('removes expired recovery records on restart and never revives a failed attempt', async () => {
  const pair = await beginWithRegisteredHost()
  const { verificationCode } = await pair.claim()
  await pair.confirm(verificationCode === '00000000' ? '00000001' : '00000000')
  await restart()
  expect(pair.status().state).toBe('failed')
  await expect(pair.confirm(verificationCode)).rejects.toThrow('PAIRING_ATTEMPT_USED')
  vi.spyOn(Date, 'now').mockReturnValue(pair.status().recoverUntil)
  await restart()
  expect(pair.status).toThrow('PAIRING_NOT_FOUND')
  await service.close()
  expect(store.loadPairings()).toHaveLength(0)
})

it('migrates v1, paginates automatic memberships and preserves revocations through ordinary login', async () => {
  const a = device('host'), b = device('host'), client = device('client')
  for (const item of [a, b, client]) await store.register(item.descriptor)
  const id = client.descriptor.deviceId
  const first = store.listMemberships(id, 1)
  const next = store.listMemberships(id, 1, first.nextCursor!)
  expect(next.nextCursor).toBeNull()
  expect([...first.items, ...next.items].map(item => item.peer.deviceId).sort())
    .toEqual([a.descriptor.deviceId, b.descriptor.deviceId].sort())
  await store.revokeMembership(id, a.descriptor.deviceId)
  await store.revokeMembership(id, b.descriptor.deviceId)
  const legacy = JSON.parse(readFileSync(file, 'utf8'))
  writeFileSync(file, JSON.stringify({ ...legacy, version: 1 }))
  await restart()
  expect(JSON.parse(readFileSync(file, 'utf8')).version).toBe(2)
  await store.register(a.descriptor)
  await store.register(client.descriptor)
  await restart()
  expect(store.listVisibleHosts(id)).toEqual([])
  const pair = await begin(a, client)
  await pair.confirm((await pair.claim()).verificationCode)
  expect(store.listVisibleHosts(id).map(item => item.device.descriptor.deviceId)).toEqual([a.descriptor.deviceId])
})
