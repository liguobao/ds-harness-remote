import {
  admissionTokenStorageKey,
  RemoteClientError,
  runConnectionAdmission,
  type AdmissionRpc,
  type AdmissionTokenScope,
  type RemoteAdmissionTarget,
} from '@ds-harness-remote/client-core'
import { describe, expect, it, vi } from 'vitest'
import {
  admissionCredentialRecordKey,
  admissionCredentialRecordKeyForScope,
  createDshAdmissionTokenStore,
  DshAdmissionCredentialTokenStore,
  type DshCredentialRecord,
  type DshCredentialService,
} from '../src/admission-token-store.js'
import { DesktopAdmissionBroker } from '../src/client-admission.js'

class MemoryCredentials implements DshCredentialService {
  records = new Map<string, DshCredentialRecord>()
  reads: string[] = []
  modifies: string[] = []
  deletes: string[] = []

  async readRecord(key: string): Promise<DshCredentialRecord | undefined> {
    this.reads.push(key)
    const record = this.records.get(key)
    return record === undefined ? undefined : structuredClone(record)
  }

  async modifyRecord(
    key: string,
    mutate: (current: DshCredentialRecord | undefined) => Promise<DshCredentialRecord | undefined>,
  ): Promise<DshCredentialRecord | undefined> {
    this.modifies.push(key)
    const current = this.records.get(key)
    const next = await mutate(current === undefined ? undefined : structuredClone(current))
    if (next !== undefined) this.records.set(key, structuredClone(next))
    return next ?? current
  }

  async deleteRecord(key: string): Promise<void> {
    this.deletes.push(key)
    this.records.delete(key)
  }
}

const scope: AdmissionTokenScope = {
  origin: 'https://example.com',
  hostDeviceId: 'host-device',
  hostIdentityKey: 'host-public-key',
  clientDeviceId: 'client-device',
  clientIdentityKey: 'client-public-key',
  passwordEpoch: 'epoch-one',
}

const target: RemoteAdmissionTarget = {
  origin: scope.origin,
  hostDeviceId: scope.hostDeviceId,
  hostIdentityKey: scope.hostIdentityKey,
  clientDeviceId: scope.clientDeviceId,
  clientIdentityKey: scope.clientIdentityKey,
}

async function until(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  throw new Error('Timed out waiting for admission state.')
}

describe('DSH credentials admission token store', () => {
  it('uses the optional credentials service and never supplies a plaintext fallback', () => {
    expect(createDshAdmissionTokenStore(undefined)).toBeUndefined()
    expect(createDshAdmissionTokenStore({ get: () => undefined })).toBeUndefined()
    expect(createDshAdmissionTokenStore({ get: () => { throw new Error('service unavailable') } })).toBeUndefined()
    expect(createDshAdmissionTokenStore({ get: () => ({ readRecord: vi.fn() }) })).toBeUndefined()
    const get = vi.fn(() => undefined)
    expect(createDshAdmissionTokenStore({ get })).toBeUndefined()
    expect(get).toHaveBeenCalledOnce()
    expect(get).toHaveBeenCalledWith('credentials')
  })

  it('creates, reads, overwrites and deletes an opaque bearer through DSH grant records', async () => {
    const credentials = new MemoryCredentials()
    const store = new DshAdmissionCredentialTokenStore(credentials)
    const key = admissionTokenStorageKey(scope)
    const recordKey = admissionCredentialRecordKeyForScope(scope)
    const token = 'remembered-admission-token-123456'
    expect(recordKey).toBe(admissionCredentialRecordKey(key))
    expect(recordKey).toMatch(/^ds-harness-remote\/admission-[0-9a-f]{64}$/)
    expect(recordKey).not.toContain(token)
    expect(recordKey).not.toContain(scope.hostIdentityKey)
    expect(recordKey).not.toContain(scope.clientIdentityKey)

    expect(await store.get(key)).toBeUndefined()
    expect(credentials.reads).toEqual([recordKey])
    await store.set(key, token)
    expect(credentials.modifies).toEqual([recordKey])
    expect(credentials.records.get(recordKey)).toEqual({
      kind: 'grant',
      payload: { version: 1, token },
    })
    expect(await store.get(key)).toBe(token)

    const replacement = 'replacement-admission-token-654321'
    await store.set(key, replacement)
    expect(await store.get(key)).toBe(replacement)
    expect(credentials.records.size).toBe(1)

    await store.delete(key)
    expect(credentials.deletes).toEqual([recordKey])
    expect(await store.get(key)).toBeUndefined()
  })

  it('isolates every scope field and uses the shared canonical origin rule', async () => {
    const credentials = new MemoryCredentials()
    const store = new DshAdmissionCredentialTokenStore(credentials)
    const canonical = admissionTokenStorageKey(scope)
    const differentlyCasedOrigin = admissionTokenStorageKey({ ...scope, origin: 'HTTPS://EXAMPLE.COM:443' })
    expect(differentlyCasedOrigin).toBe(canonical)
    expect(admissionCredentialRecordKey(differentlyCasedOrigin)).toBe(admissionCredentialRecordKey(canonical))
    const token = 'only-for-the-canonical-scope-0001'
    await store.set(differentlyCasedOrigin, token)
    expect(await store.get(canonical)).toBe(token)

    const variants: AdmissionTokenScope[] = [
      { ...scope, origin: 'https://other.example.com' },
      { ...scope, hostDeviceId: 'host-device-two' },
      { ...scope, clientDeviceId: 'client-device-two' },
      { ...scope, hostIdentityKey: 'host-public-key-two' },
      { ...scope, clientIdentityKey: 'client-public-key-two' },
      { ...scope, passwordEpoch: 'epoch-two' },
    ]
    const keys = new Set([canonical])
    for (const variant of variants) {
      const variantKey = admissionTokenStorageKey(variant)
      expect(keys.has(variantKey)).toBe(false)
      keys.add(variantKey)
      expect(await store.get(variantKey)).toBeUndefined()
      await store.set(variantKey, `isolated-${keys.size.toString().padStart(2, '0')}-admission-token`)
    }
    expect(await store.get(canonical)).toBe(token)
    expect(credentials.records.size).toBe(1 + variants.length)
  })

  it('discards malformed local records without sending them to the Host', async () => {
    const credentials = new MemoryCredentials()
    const store = new DshAdmissionCredentialTokenStore(credentials)
    const key = admissionTokenStorageKey(scope)
    const recordKey = admissionCredentialRecordKey(key)
    credentials.records.set(recordKey, { kind: 'api-key', key: 'not-an-admission-token' })
    expect(await store.get(key)).toBeUndefined()
    expect(credentials.records.has(recordKey)).toBe(false)
    credentials.records.set(recordKey, { kind: 'grant', payload: { version: 2, token: 'bad-version-token' } })
    expect(await store.get(key)).toBeUndefined()
    expect(credentials.records.has(recordKey)).toBe(false)
  })
})

describe('DesktopAdmissionBroker', () => {
  it('fails closed when a Host enables admission but no handler is available', async () => {
    const rpc = vi.fn(async (method: string) => {
      if (method === 'connection.admission.describe') return { required: true, password: true, approval: false, passwordEpoch: 'epoch-one' }
      throw new Error(`unexpected RPC ${method}`)
    })
    await expect(runConnectionAdmission({
      options: { target },
      rpc: rpc as unknown as AdmissionRpc,
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: 'ADMISSION_REQUIRED' })
    expect(rpc.mock.calls.map(([method]) => method)).toEqual(['connection.admission.describe'])
  })

  it('keeps legacy Hosts working through the admission entry point', async () => {
    const broker = new DesktopAdmissionBroker()
    const session = broker.begin({ deviceId: target.hostDeviceId, name: 'Legacy Host' }, vi.fn())
    const rpc = vi.fn(async (method: string) => {
      if (method === 'connection.admission.describe') {
        throw Object.assign(new Error('METHOD_NOT_FOUND'), { code: 'METHOD_NOT_FOUND' })
      }
      throw new Error(`unexpected RPC ${method}`)
    })
    await runConnectionAdmission({
      options: { target, handler: session.handler },
      rpc: rpc as unknown as AdmissionRpc,
      signal: new AbortController().signal,
    })
    expect(rpc.mock.calls.map(([method]) => method)).toEqual(['connection.admission.describe'])
    expect(broker.view()).toBeUndefined()
    session.dispose()
  })

  it('submits a password with remember and stores only the Host-issued bearer in DSH credentials', async () => {
    const credentials = new MemoryCredentials()
    const store = new DshAdmissionCredentialTokenStore(credentials)
    const broker = new DesktopAdmissionBroker()
    const session = broker.begin({ deviceId: target.hostDeviceId, name: 'Office Host' }, vi.fn(), { canRemember: true })
    const password = 'correct horse battery staple'
    const issued = 'remember-token-from-password-grant-0001'
    const rpc = vi.fn(async (method: string) => {
      if (method === 'connection.admission.describe') {
        return { required: true, password: true, approval: false, passwordEpoch: scope.passwordEpoch }
      }
      if (method === 'connection.admission.password') return { admitted: true, rememberToken: issued }
      throw new Error(`unexpected RPC ${method}`)
    })
    const running = runConnectionAdmission({
      options: { target, handler: session.handler, tokenStore: store },
      rpc: rpc as unknown as AdmissionRpc,
      signal: new AbortController().signal,
    })
    await until(() => broker.view()?.stage === 'password')
    const prompt = broker.view()!
    expect(prompt).toMatchObject({
      targetDeviceId: target.hostDeviceId,
      hostName: 'Office Host',
      stage: 'password',
      password: true,
      approval: false,
      tokenRejected: false,
      canRemember: true,
    })
    expect(JSON.stringify(prompt)).not.toContain(password)
    expect(JSON.stringify(prompt)).not.toContain(issued)

    broker.respond({ requestId: prompt.requestId, action: 'password', password, remember: true })
    await running
    expect(rpc.mock.calls).toContainEqual([
      'connection.admission.password',
      { password, remember: true },
      expect.any(AbortSignal),
    ])
    expect(await store.get(admissionTokenStorageKey(scope))).toBe(issued)
    expect(JSON.stringify([...credentials.records.values()])).toContain(issued)
    session.dispose()
    expect(broker.view()).toBeUndefined()
  })

  it('forces remember false and canRemember false when no secure store exists', async () => {
    const broker = new DesktopAdmissionBroker()
    const session = broker.begin({ deviceId: target.hostDeviceId, name: 'Office Host' }, vi.fn())
    const rpc = vi.fn(async (method: string) => {
      if (method === 'connection.admission.describe') {
        return { required: true, password: true, approval: false, passwordEpoch: scope.passwordEpoch }
      }
      if (method === 'connection.admission.password') return { admitted: true }
      throw new Error(`unexpected RPC ${method}`)
    })
    const running = runConnectionAdmission({
      options: { target, handler: session.handler },
      rpc: rpc as unknown as AdmissionRpc,
      signal: new AbortController().signal,
    })
    await until(() => broker.view()?.stage === 'password')
    const prompt = broker.view()!
    expect(prompt.canRemember).toBe(false)
    broker.respond({ requestId: prompt.requestId, action: 'password', password: 'fallback-is-never-written', remember: true })
    await running
    expect(rpc.mock.calls).toContainEqual([
      'connection.admission.password',
      { password: 'fallback-is-never-written', remember: false },
      expect.any(AbortSignal),
    ])
    session.dispose()
  })

  it('offers both methods, exposes waiting approval, and never writes approval into the token store', async () => {
    const credentials = new MemoryCredentials()
    const store = new DshAdmissionCredentialTokenStore(credentials)
    const broker = new DesktopAdmissionBroker()
    const session = broker.begin({ deviceId: target.hostDeviceId, name: 'Office Host' }, vi.fn(), { canRemember: true })
    let approve!: (value: unknown) => void
    const rpc = vi.fn((method: string) => {
      if (method === 'connection.admission.describe') {
        return Promise.resolve({ required: true, password: true, approval: true, passwordEpoch: scope.passwordEpoch })
      }
      if (method === 'connection.admission.approval') return new Promise(resolve => { approve = resolve })
      return Promise.reject(new Error(`unexpected RPC ${method}`))
    })
    const running = runConnectionAdmission({
      options: { target, handler: session.handler, tokenStore: store },
      rpc: rpc as unknown as AdmissionRpc,
      signal: new AbortController().signal,
    })
    await until(() => broker.view()?.stage === 'choose')
    const prompt = broker.view()!
    expect(prompt).toMatchObject({ stage: 'choose', password: true, approval: true, canRemember: true, tokenRejected: false })
    broker.respond({ requestId: prompt.requestId, action: 'approval' })
    await until(() => broker.view()?.stage === 'waiting-approval' && approve !== undefined)
    expect(broker.view()).toMatchObject({ requestId: prompt.requestId, stage: 'waiting-approval' })
    expect(rpc.mock.calls.map(([method]) => method)).toEqual([
      'connection.admission.describe',
      'connection.admission.approval',
    ])
    approve({ admitted: true })
    await running
    expect(credentials.records.size).toBe(0)
    session.dispose()
    expect(broker.view()).toBeUndefined()
  })

  it('surfaces approval-only requests as waiting when the approval RPC is sent', async () => {
    const broker = new DesktopAdmissionBroker()
    const session = broker.begin({ deviceId: target.hostDeviceId, name: 'Office Host' }, vi.fn())
    let approve!: (value: unknown) => void
    const rpc = vi.fn((method: string) => {
      if (method === 'connection.admission.describe') return Promise.resolve({ required: true, password: false, approval: true })
      if (method === 'connection.admission.approval') {
        session.approvalRequested()
        return new Promise(resolve => { approve = resolve })
      }
      return Promise.reject(new Error(`unexpected RPC ${method}`))
    })
    const running = runConnectionAdmission({
      options: { target, handler: session.handler },
      rpc: rpc as unknown as AdmissionRpc,
      signal: new AbortController().signal,
    })
    await until(() => broker.view()?.stage === 'waiting-approval' && approve !== undefined)
    expect(broker.view()).toMatchObject({ password: false, approval: true, canRemember: false })
    approve({ admitted: true })
    await running
    session.dispose()
    expect(broker.view()).toBeUndefined()
  })

  it('preserves a remembered token across timeout and temporary RPC failures', async () => {
    const credentials = new MemoryCredentials()
    const store = new DshAdmissionCredentialTokenStore(credentials)
    const storageKey = admissionTokenStorageKey(scope)
    const remembered = 'still-valid-admission-token-0001'
    await store.set(storageKey, remembered)
    const broker = new DesktopAdmissionBroker()
    const session = broker.begin({ deviceId: target.hostDeviceId, name: 'Office Host' }, vi.fn(), { canRemember: true })
    const rpc = vi.fn(async (method: string, _params?: unknown) => {
      if (method === 'connection.admission.describe') {
        return { required: true, password: true, approval: false, passwordEpoch: scope.passwordEpoch }
      }
      if (method === 'connection.admission.token') throw new RemoteClientError('RPC_TIMEOUT', 'temporary timeout')
      throw new Error(`unexpected RPC ${method}`)
    })
    await expect(runConnectionAdmission({
      options: { target, handler: session.handler, tokenStore: store },
      rpc: rpc as unknown as AdmissionRpc,
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: 'RPC_TIMEOUT' })
    expect(rpc.mock.calls.map(([method]) => method)).toEqual(['connection.admission.describe', 'connection.admission.token'])
    expect(rpc.mock.calls[1]?.[1]).toEqual({ token: remembered })
    expect(credentials.deletes).toEqual([])
    expect(await store.get(storageKey)).toBe(remembered)
    expect(broker.view()).toBeUndefined()
    session.dispose()

    const malformedRpc = vi.fn(async (method: string) => {
      if (method === 'connection.admission.describe') {
        return { required: true, password: true, approval: false, passwordEpoch: scope.passwordEpoch }
      }
      if (method === 'connection.admission.token') return { admitted: true, unexpected: 'extra field' }
      throw new Error(`unexpected RPC ${method}`)
    })
    await expect(runConnectionAdmission({
      options: { target, handler: session.handler, tokenStore: store },
      rpc: malformedRpc as unknown as AdmissionRpc,
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: 'ADMISSION_FAILED' })
    expect(credentials.deletes).toEqual([])
    expect(await store.get(storageKey)).toBe(remembered)
  })

  it('deletes only on explicit Host rejection and then admits with a fresh remembered password', async () => {
    const credentials = new MemoryCredentials()
    const store = new DshAdmissionCredentialTokenStore(credentials)
    const storageKey = admissionTokenStorageKey(scope)
    const expired = 'rejected-admission-token-0001'
    const replacement = 'replacement-token-after-password-0002'
    await store.set(storageKey, expired)
    const broker = new DesktopAdmissionBroker()
    const session = broker.begin({ deviceId: target.hostDeviceId, name: 'Office Host' }, vi.fn(), { canRemember: true })
    const rpc = vi.fn(async (method: string) => {
      if (method === 'connection.admission.describe') {
        return { required: true, password: true, approval: false, passwordEpoch: scope.passwordEpoch }
      }
      if (method === 'connection.admission.token') throw Object.assign(new Error('rejected'), { code: 'ADMISSION_REJECTED' })
      if (method === 'connection.admission.password') return { admitted: true, rememberToken: replacement }
      throw new Error(`unexpected RPC ${method}`)
    })
    const running = runConnectionAdmission({
      options: { target, handler: session.handler, tokenStore: store },
      rpc: rpc as unknown as AdmissionRpc,
      signal: new AbortController().signal,
    })
    await until(() => broker.view()?.stage === 'password')
    expect(broker.view()).toMatchObject({ tokenRejected: true, canRemember: true })
    expect(await store.get(storageKey)).toBeUndefined()
    broker.respond({ requestId: broker.view()!.requestId, action: 'password', password: 'new password after rejection', remember: true })
    await running
    expect(await store.get(storageKey)).toBe(replacement)
    expect(credentials.records.size).toBe(1)
    session.dispose()
  })
})
