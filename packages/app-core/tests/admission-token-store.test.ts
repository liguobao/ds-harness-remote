import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => {
  const data = new Map<string, string>()
  return {
    data,
    available: vi.fn(async (): Promise<boolean> => true),
    get: vi.fn(async (key: string, _options?: Record<string, unknown>): Promise<string | null> => data.get(key) ?? null),
    set: vi.fn(async (key: string, value: string, _options?: Record<string, unknown>): Promise<void> => { data.set(key, value) }),
    remove: vi.fn(async (key: string, _options?: Record<string, unknown>): Promise<void> => { data.delete(key) }),
    whenUnlocked: 'WHEN_UNLOCKED_THIS_DEVICE_ONLY',
  }
})

vi.mock('expo-secure-store', () => ({
  isAvailableAsync: mocks.available,
  getItemAsync: mocks.get,
  setItemAsync: mocks.set,
  deleteItemAsync: mocks.remove,
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: mocks.whenUnlocked,
}))
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }))

import { admissionTokenStorageKey, type AdmissionTokenScope } from '@ds-harness-remote/client-core'
import { Platform } from 'react-native'
import { resolveAdmissionTokenStore } from '../src/services/secure-store'

const TOKEN_A = 'synthetic-admission-token-0001'
const TOKEN_B = 'synthetic-admission-token-0002'
const scope: AdmissionTokenScope = {
  origin: 'https://remote.example',
  hostDeviceId: 'host-1',
  hostIdentityKey: 'host-public-key-1',
  clientDeviceId: 'client-1',
  clientIdentityKey: 'client-public-key-1',
  passwordEpoch: 'epoch-1',
}
const options = { keychainAccessible: 'WHEN_UNLOCKED_THIS_DEVICE_ONLY' }
const platform = Platform as { OS: string }

beforeEach(() => {
  mocks.data.clear()
  vi.clearAllMocks()
  platform.OS = 'android'
})

describe('mobile admission token store', () => {
  it('creates, reads, overwrites and deletes one encrypted bearer under the core scope key', async () => {
    const store = await resolveAdmissionTokenStore()
    expect(store).toBeDefined()
    const key = admissionTokenStorageKey(scope)
    expect(await store!.get(key)).toBeUndefined()
    expect(mocks.get).toHaveBeenLastCalledWith(key, options)

    await store!.set(key, TOKEN_A)
    expect(mocks.set).toHaveBeenLastCalledWith(key, TOKEN_A, options)
    expect(await store!.get(key)).toBe(TOKEN_A)

    await store!.set(key, TOKEN_B)
    expect(await store!.get(key)).toBe(TOKEN_B)
    expect(mocks.data.get(key)).toBe(TOKEN_B)

    await store!.delete(key)
    expect(mocks.remove).toHaveBeenLastCalledWith(key, options)
    expect(await store!.get(key)).toBeUndefined()
    expect(mocks.data.has(key)).toBe(false)
  })

  it('isolates entries when any canonical origin or identity component changes', async () => {
    const store = await resolveAdmissionTokenStore()
    const variants: AdmissionTokenScope[] = [
      scope,
      { ...scope, origin: 'https://other.example' },
      { ...scope, hostDeviceId: 'host-2' },
      { ...scope, hostIdentityKey: 'host-public-key-2' },
      { ...scope, clientDeviceId: 'client-2' },
      { ...scope, clientIdentityKey: 'client-public-key-2' },
      { ...scope, passwordEpoch: 'epoch-2' },
    ]
    const keys = variants.map(admissionTokenStorageKey)
    expect(new Set(keys).size).toBe(variants.length)
    for (const [index, key] of keys.entries()) await store!.set(key, `synthetic-token-${String(index).padStart(4, '0')}`)
    expect(await store!.get(keys[0]!)).toBe('synthetic-token-0000')
    await store!.delete(keys[0]!)
    expect(await store!.get(keys[0]!)).toBeUndefined()
    for (const [index, key] of keys.entries()) {
      if (index === 0) continue
      expect(await store!.get(key)).toBe(`synthetic-token-${String(index).padStart(4, '0')}`)
    }
    expect(admissionTokenStorageKey({ ...scope, origin: 'HTTPS://REMOTE.EXAMPLE:443' })).toBe(keys[0])
  })

  it('omits the store on unsupported platforms and when SecureStore reports unavailable', async () => {
    platform.OS = 'web'
    expect(await resolveAdmissionTokenStore()).toBeUndefined()
    expect(mocks.available).not.toHaveBeenCalled()

    platform.OS = 'ios'
    mocks.available.mockResolvedValueOnce(false)
    expect(await resolveAdmissionTokenStore()).toBeUndefined()
    expect(mocks.get).not.toHaveBeenCalled()
    expect(mocks.set).not.toHaveBeenCalled()

    platform.OS = 'android'
    mocks.available.mockRejectedValueOnce(new Error('keychain locked'))
    expect(await resolveAdmissionTokenStore()).toBeUndefined()
    expect(mocks.get).not.toHaveBeenCalled()
    expect(mocks.set).not.toHaveBeenCalled()
  })

  it('propagates encrypted write failures without a plaintext fallback', async () => {
    platform.OS = 'ios'
    const store = await resolveAdmissionTokenStore()
    const key = admissionTokenStorageKey(scope)
    mocks.set.mockRejectedValueOnce(new Error('secure storage write failed'))
    await expect(store!.set(key, TOKEN_A)).rejects.toThrow('secure storage write failed')
    expect(mocks.data.has(key)).toBe(false)
  })
})
