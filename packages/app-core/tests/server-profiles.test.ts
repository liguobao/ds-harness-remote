import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import type { AppState, StoreAccess } from '../src/state/store-state'
import type { DeviceCredentials, DeviceIdentity, RemoteDevice, WorkspaceShortcut } from '../src/types'

const mem = vi.hoisted(() => ({
  secure: new Map<string, string>(),
  files: new Map<string, string>(),
  platform: 'ios' as 'ios' | 'android',
  failSetKey: undefined as string | undefined,
  failSetSuffix: undefined as string | undefined,
  failDeleteKey: undefined as string | undefined,
  failGetSuffix: undefined as string | undefined,
}))

vi.mock('react-native', () => ({
  Platform: { get OS() { return mem.platform } },
  AppState: { addEventListener: vi.fn() },
}))
vi.mock('expo-haptics', () => ({ notificationAsync: vi.fn(), NotificationFeedbackType: { Success: 'success' } }))
vi.mock('expo-application', () => ({ applicationId: 'test.dshremote' }))
vi.mock('expo-device', () => ({ modelName: 'Test Phone' }))
vi.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  getRandomBytes: (n: number) => new Uint8Array(randomBytes(n)),
  randomUUID: () => randomUUID(),
  digestStringAsync: async (_algo: string, data: string) => createHash('sha256').update(data).digest('hex'),
}))
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'WHEN_UNLOCKED_THIS_DEVICE_ONLY',
  getItemAsync: async (key: string) => {
    if (mem.failGetSuffix !== undefined && key.endsWith(mem.failGetSuffix)) {
      throw new Error(`SecureStore read failed for ${key}`)
    }
    return mem.secure.get(key) ?? null
  },
  setItemAsync: async (key: string, value: string) => {
    if (mem.failSetKey === key || (mem.failSetSuffix !== undefined && key.endsWith(mem.failSetSuffix))) throw new Error(`SecureStore write failed for ${key}`)
    mem.secure.set(key, value)
  },
  deleteItemAsync: async (key: string) => {
    if (mem.failDeleteKey === key) throw new Error(`SecureStore delete failed for ${key}`)
    mem.secure.delete(key)
  },
}))
vi.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///docs/',
  EncodingType: { UTF8: 'utf8' },
  getInfoAsync: async (path: string) => ({ exists: mem.files.has(path) }),
  readAsStringAsync: async (path: string) => mem.files.get(path) ?? '',
  writeAsStringAsync: async (path: string, content: string) => { mem.files.set(path, content) },
  deleteAsync: async (path: string) => { mem.files.delete(path) },
  moveAsync: async ({ from, to }: { from: string; to: string }) => {
    const val = mem.files.get(from)
    if (val !== undefined) {
      mem.files.set(to, val)
      mem.files.delete(from)
    }
  },
}))
vi.mock('../src/services/download-cache', () => ({ clearDownloads: vi.fn(async () => undefined) }))

import { RemoteServerApi } from '../src/services/api'
import {
  browseScope,
  hydrateBrowseMemory,
  saveHostMode,
  useBrowseMemory,
} from '../src/services/browse-memory'
import {
  clearLocalData,
  getActiveProfileId,
  loadDeviceCredentials,
  loadFavoriteWorkspaces,
  loadLastConnectedDeviceId,
  loadOrCreateIdentity,
  loadOrCreateProfileIdentity,
  loadProfileCredentials,
  loadProfileFavoriteWorkspaces,
  loadProfileLastConnectedDeviceId,
  loadProfileRecentWorkspaces,
  loadProfileTrustedHosts,
  loadRecentWorkspaces,
  loadServerConfig,
  loadServerProfileIndex,
  loadTrustedHosts,
  saveDeviceCredentials,
  saveProfileCredentials,
  saveProfileFavoriteWorkspaces,
  saveProfileLastConnectedDeviceId,
  saveProfileRecentWorkspaces,
  saveTransportPreference,
  setActiveProfileId,
  trustProfileHost,
} from '../src/services/storage'
import { createAccountActions } from '../src/state/account-actions'
import { initialData } from '../src/state/store-state'

function createStore() {
  const disconnect = vi.fn(async () => undefined)
  let state = {
    ...initialData(),
    languagePreference: 'system',
    themePreference: 'system',
    highContrastPreference: 'system',
    statusBarVisible: true,
    defaultPermissionPreset: 'default',
    compactHistory: false,
    hapticsEnabled: true,
    memberShortcutScopes: [],
    membershipLinkHiddenUntil: 0,
    disconnect,
    refreshDevices: vi.fn(async () => undefined),
  } as unknown as AppState
  const access: StoreAccess = {
    get: () => state,
    set: partial => { state = { ...state, ...typeof partial === 'function' ? partial(state) : partial } },
  }
  const actions = createAccountActions(access)
  access.set(actions)
  return { store: access, disconnect }
}

const makeCreds = (serverUrl: string, deviceId: string, account = 'alice'): DeviceCredentials => ({
  serverUrl,
  deviceId,
  authorizationMethod: 'account',
  account,
  accessToken: `access-${deviceId}`,
  accessTokenExpiresAt: Date.now() + 60 * 60_000,
  refreshToken: `refresh-${deviceId}`,
  refreshTokenExpiresAt: Date.now() + 24 * 60 * 60_000,
})

const makeHost = (deviceId: string, name: string): RemoteDevice => ({
  deviceId,
  name,
  platform: 'darwin',
  identityKey: `key-${deviceId}`,
  membershipId: `mem-${deviceId}`,
  online: true,
  trusted: true,
})

const makeShortcut = (deviceId: string, workspaceId: string): WorkspaceShortcut => ({
  deviceId,
  deviceName: `Host-${deviceId}`,
  key: `ws:${workspaceId}`,
  workspaceId,
  backend: 'harness',
  title: `WS ${workspaceId}`,
  path: `/tmp/${workspaceId}`,
  addedAt: 1000,
})

beforeEach(() => {
  mem.secure.clear()
  mem.files.clear()
  mem.platform = 'ios'
  mem.failSetKey = undefined
  mem.failSetSuffix = undefined
  mem.failDeleteKey = undefined
  mem.failGetSuffix = undefined
  setActiveProfileId(undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('multi-server profiles', () => {
  it('migrates legacy single-server storage losslessly without altering deviceId or keypair', async () => {
    const legacyIdentity: DeviceIdentity = {
      deviceId: 'legacy-device-123',
      name: 'Legacy iPhone',
      platform: 'ios',
      publicKey: 'legacy-pub-key',
      privateKey: 'legacy-priv-key',
    }
    const legacyUrl = 'https://legacy.example.com'
    const legacyCreds = makeCreds(legacyUrl, legacyIdentity.deviceId, 'legacy-user')
    const legacyHost = makeHost('host-legacy', 'Old Mac')
    const legacyFav = makeShortcut('host-legacy', 'ws-1')
    const legacyRecent = makeShortcut('host-legacy', 'ws-2')

    mem.secure.set('dshremote.server.v1', JSON.stringify({ baseUrl: legacyUrl, account: 'legacy-user', loginMethod: 'password' }))
    mem.secure.set('dshremote.identity.v1', JSON.stringify(legacyIdentity))
    mem.secure.set('dshremote.credentials.v1', JSON.stringify(legacyCreds))
    mem.secure.set('dshremote.trusted-hosts.v1', JSON.stringify([legacyHost]))
    mem.secure.set('dshremote.last-connected-device.v1', JSON.stringify({ deviceId: 'host-legacy' }))
    mem.secure.set('dshremote.favorite-workspaces.v1', JSON.stringify({ items: [legacyFav] }))
    mem.secure.set('dshremote.recent-workspaces.v1', JSON.stringify({ items: [legacyRecent] }))

    const index = await loadServerProfileIndex()
    expect(index.profiles).toHaveLength(1)
    const migrated = index.profiles[0]!
    expect(index.activeProfileId).toBe(migrated.id)
    expect(getActiveProfileId()).toBe(migrated.id)
    expect(migrated.baseUrl).toBe(legacyUrl)
    expect(migrated.account).toBe('legacy-user')
    expect(migrated.name).toBe('legacy.example.com')

    expect(await loadOrCreateIdentity()).toEqual(legacyIdentity)
    expect(await loadDeviceCredentials(legacyUrl, legacyIdentity.deviceId)).toEqual(legacyCreds)
    expect(await loadTrustedHosts()).toEqual([legacyHost])
    expect(await loadLastConnectedDeviceId()).toBe('host-legacy')
    expect(await loadFavoriteWorkspaces()).toEqual([legacyFav])
    expect(await loadRecentWorkspaces()).toEqual([legacyRecent])
  })

  it('supports offline addServerProfile, rejects duplicate normalized URLs and invalid URLs', async () => {
    const health = vi.spyOn(RemoteServerApi.prototype, 'health').mockRejectedValue(new Error('offline'))
    const { store } = createStore()
    await store.get().bootstrap()

    const first = await store.get().addServerProfile({ name: 'Office', baseUrl: 'https://office.example.com/' })
    expect(first).toBeDefined()
    expect(first?.baseUrl).toBe('https://office.example.com')
    expect(first?.name).toBe('Office')
    expect(health).not.toHaveBeenCalled()

    const dup = await store.get().addServerProfile({ name: 'Office Dup', baseUrl: 'https://office.example.com' })
    expect(dup).toBeUndefined()
    expect(store.get().serverProfiles).toHaveLength(1)

    const invalid = await store.get().addServerProfile({ name: 'Bad', baseUrl: 'http://public.example.com' })
    expect(invalid).toBeUndefined()
    expect(store.get().serverProfiles).toHaveLength(1)
    expect(health).not.toHaveBeenCalled()
  })

  it('assigns independent identities per profile and switches A -> B -> A without losing credentials or hosts', async () => {
    const health = vi.spyOn(RemoteServerApi.prototype, 'health').mockResolvedValue(undefined)
    const { store, disconnect } = createStore()
    await store.get().bootstrap()

    const pA = (await store.get().addServerProfile({ name: 'Alpha', baseUrl: 'https://alpha.example.com' }))!
    const pB = (await store.get().addServerProfile({ name: 'Beta', baseUrl: 'https://beta.example.com' }))!

    const idA = await loadOrCreateProfileIdentity(pA.id)
    const idB = await loadOrCreateProfileIdentity(pB.id)
    expect(idA.deviceId).not.toBe(idB.deviceId)
    expect(idA.publicKey).not.toBe(idB.publicKey)
    expect(idA.privateKey).not.toBe(idB.privateKey)

    const credsA = makeCreds(pA.baseUrl, idA.deviceId, 'alice')
    const credsB = makeCreds(pB.baseUrl, idB.deviceId, 'bob')
    await saveProfileCredentials(pA.id, credsA)
    await saveProfileCredentials(pB.id, credsB)
    await trustProfileHost(pA.id, makeHost('host-a', 'Mac A'))
    await trustProfileHost(pB.id, makeHost('host-b', 'Mac B'))

    // Routing saveDeviceCredentials by URL must never overwrite another profile.
    const refreshedB = { ...credsB, accessToken: 'access-b-refreshed' }
    setActiveProfileId(pA.id)
    await saveDeviceCredentials(refreshedB)
    expect((await loadProfileCredentials(pA.id, pA.baseUrl, idA.deviceId))?.accessToken).toBe(credsA.accessToken)
    expect((await loadProfileCredentials(pB.id, pB.baseUrl, idB.deviceId))?.accessToken).toBe('access-b-refreshed')

    expect(await store.get().switchServerProfile(pA.id)).toBe('switched')
    expect(store.get().activeServerProfileId).toBe(pA.id)
    expect(store.get().account).toBe('alice')
    expect(await loadTrustedHosts()).toEqual([makeHost('host-a', 'Mac A')])

    expect(await store.get().switchServerProfile(pB.id)).toBe('switched')
    expect(store.get().activeServerProfileId).toBe(pB.id)
    expect(store.get().account).toBe('bob')
    expect(await loadTrustedHosts()).toEqual([makeHost('host-b', 'Mac B')])
    expect(disconnect).toHaveBeenCalled()

    expect(await store.get().switchServerProfile(pA.id)).toBe('switched')
    expect(store.get().activeServerProfileId).toBe(pA.id)
    expect(store.get().account).toBe('alice')
    expect(await loadTrustedHosts()).toEqual([makeHost('host-a', 'Mac A')])
    expect(health).toHaveBeenCalled()
  })

  it('keeps active server completely untouched when switchServerProfile probe fails', async () => {
    const health = vi.spyOn(RemoteServerApi.prototype, 'health')
    const { store, disconnect } = createStore()
    await store.get().bootstrap()

    const pA = (await store.get().addServerProfile({ name: 'Alpha', baseUrl: 'https://alpha.example.com' }))!
    const pB = (await store.get().addServerProfile({ name: 'Beta', baseUrl: 'https://beta.example.com' }))!
    const idA = await loadOrCreateProfileIdentity(pA.id)
    await saveProfileCredentials(pA.id, makeCreds(pA.baseUrl, idA.deviceId, 'alice'))

    health.mockResolvedValueOnce(undefined)
    expect(await store.get().switchServerProfile(pA.id)).toBe('switched')
    disconnect.mockClear()

    health.mockRejectedValueOnce(new Error('network down'))
    expect(await store.get().switchServerProfile(pB.id)).toBe('failed')
    expect(store.get().activeServerProfileId).toBe(pA.id)
    expect(store.get().config?.baseUrl).toBe(pA.baseUrl)
    expect(store.get().account).toBe('alice')
    expect(store.get().error).toBeTruthy()
    expect(disconnect).not.toHaveBeenCalled()
  })

  it('scopes signOut to active profile only, keeping profile entry, global prefs, and other profiles', async () => {
    await hydrateBrowseMemory()
    vi.spyOn(RemoteServerApi.prototype, 'health').mockResolvedValue(undefined)
    vi.spyOn(RemoteServerApi.prototype, 'removeSelf').mockResolvedValue(undefined)
    await saveTransportPreference('relay')

    const { store } = createStore()
    await store.get().bootstrap()

    const pA = (await store.get().addServerProfile({ name: 'Alpha', baseUrl: 'https://alpha.example.com' }))!
    const pB = (await store.get().addServerProfile({ name: 'Beta', baseUrl: 'https://beta.example.com' }))!
    const idA = await loadOrCreateProfileIdentity(pA.id)
    const idB = await loadOrCreateProfileIdentity(pB.id)
    const credsB = makeCreds(pB.baseUrl, idB.deviceId, 'bob')
    await saveProfileCredentials(pA.id, makeCreds(pA.baseUrl, idA.deviceId, 'alice'))
    await saveProfileCredentials(pB.id, credsB)

    const scopeA = browseScope({ config: { baseUrl: pA.baseUrl, account: 'alice' }, selectedDevice: makeHost('host-a', 'A') })
    const scopeB = browseScope({ config: { baseUrl: pB.baseUrl, account: 'bob' }, selectedDevice: makeHost('host-b', 'B') })
    saveHostMode(scopeA, 'bot')
    saveHostMode(scopeB, 'bot')

    expect(await store.get().switchServerProfile(pA.id)).toBe('switched')
    await store.get().signOut()

    expect(await loadProfileCredentials(pA.id, pA.baseUrl, idA.deviceId)).toBeUndefined()
    expect(await loadProfileCredentials(pB.id, pB.baseUrl, idB.deviceId)).toEqual(credsB)
    expect(store.get().serverProfiles).toHaveLength(2)
    expect(store.get().activeServerProfileId).not.toBe(pA.id)
    expect(store.get().config?.baseUrl).toBe(pA.baseUrl)
    expect(store.get().account).toBeUndefined()
    expect(store.get().reauthRequired).toBe(true)
    expect(store.get().transportPreference).toBe('relay')
    expect(useBrowseMemory.getState().hostModes[scopeA]).toBeUndefined()
    expect(useBrowseMemory.getState().hostModes[scopeB]).toBe('bot')
  })

  it('preserves state on name-only edit and rotates identity/clears data on URL edit', async () => {
    vi.spyOn(RemoteServerApi.prototype, 'health').mockResolvedValue(undefined)
    const { store, disconnect } = createStore()
    await store.get().bootstrap()

    const pA = (await store.get().addServerProfile({ name: 'Alpha', baseUrl: 'https://alpha.example.com' }))!
    const idA = await loadOrCreateProfileIdentity(pA.id)
    const credsA = makeCreds(pA.baseUrl, idA.deviceId, 'alice')
    await saveProfileCredentials(pA.id, credsA)
    await trustProfileHost(pA.id, makeHost('host-a', 'A'))

    expect(await store.get().switchServerProfile(pA.id)).toBe('switched')
    disconnect.mockClear()

    // Name-only edit keeps everything intact.
    expect(await store.get().updateServerProfile(pA.id, { name: 'Alpha Renamed', baseUrl: pA.baseUrl })).toBe(true)
    expect(store.get().serverProfiles[0]?.name).toBe('Alpha Renamed')
    expect(disconnect).not.toHaveBeenCalled()
    expect(await loadProfileCredentials(pA.id, pA.baseUrl, idA.deviceId)).toEqual(credsA)
    expect(await loadProfileTrustedHosts(pA.id)).toEqual([makeHost('host-a', 'A')])

    // URL edit clears credentials/trustedHosts and rotates identity.
    expect(await store.get().updateServerProfile(pA.id, { baseUrl: 'https://alpha2.example.com' })).toBe(true)
    expect(disconnect).toHaveBeenCalledOnce()
    expect(store.get().reauthRequired).toBe(true)
    expect(store.get().identity?.deviceId).not.toBe(idA.deviceId)
    expect(await loadProfileCredentials(pA.id, pA.baseUrl, idA.deviceId)).toBeUndefined()
    expect(await loadProfileTrustedHosts(pA.id)).toEqual([])
  })

  it('deletes inactive and active profiles cleanly and wipes all profile keys on resetLocalData', async () => {
    vi.spyOn(RemoteServerApi.prototype, 'health').mockResolvedValue(undefined)
    const { store } = createStore()
    await store.get().bootstrap()

    const pA = (await store.get().addServerProfile({ name: 'Alpha', baseUrl: 'https://alpha.example.com' }))!
    const pB = (await store.get().addServerProfile({ name: 'Beta', baseUrl: 'https://beta.example.com' }))!
    const pC = (await store.get().addServerProfile({ name: 'Gamma', baseUrl: 'https://gamma.example.com' }))!
    const idA = await loadOrCreateProfileIdentity(pA.id)
    const idB = await loadOrCreateProfileIdentity(pB.id)
    await saveProfileCredentials(pA.id, makeCreds(pA.baseUrl, idA.deviceId, 'alice'))
    await saveProfileCredentials(pB.id, makeCreds(pB.baseUrl, idB.deviceId, 'bob'))

    expect(await store.get().switchServerProfile(pA.id)).toBe('switched')
    expect(await store.get().deleteServerProfile(pC.id)).toBe(true)
    expect(store.get().activeServerProfileId).toBe(pA.id)
    expect(store.get().serverProfiles.map(p => p.id)).toEqual([pA.id, pB.id])

    expect(await store.get().deleteServerProfile(pA.id)).toBe(true)
    expect(store.get().activeServerProfileId).toBe(pB.id)
    expect(store.get().account).toBe('bob')

    await clearLocalData()
    expect(mem.secure.size).toBe(0)
    expect(getActiveProfileId()).toBeUndefined()
  })

  it('does not resurrect legacy config or credentials after migrating and deleting the migrated profile', async () => {
    const legacyIdentity: DeviceIdentity = {
      deviceId: 'legacy-device-resurrect',
      name: 'Legacy iPhone',
      platform: 'ios',
      publicKey: 'legacy-pub',
      privateKey: 'legacy-priv',
    }
    const legacyUrl = 'https://legacy-delete.example.com'
    const legacyCreds = makeCreds(legacyUrl, legacyIdentity.deviceId, 'legacy-user')
    const deviceDirectory = vi.spyOn(RemoteServerApi.prototype, 'deviceDirectory').mockResolvedValue({ items: [], unavailableDeviceIds: [] })

    mem.secure.set('dshremote.server.v1', JSON.stringify({ baseUrl: legacyUrl, account: 'legacy-user', loginMethod: 'password' }))
    mem.secure.set('dshremote.identity.v1', JSON.stringify(legacyIdentity))
    mem.secure.set('dshremote.credentials.v1', JSON.stringify(legacyCreds))

    const { store: firstStore } = createStore()
    await firstStore.get().bootstrap()
    expect(firstStore.get().serverProfiles).toHaveLength(1)
    const migratedId = firstStore.get().serverProfiles[0]!.id
    deviceDirectory.mockClear()

    expect(await firstStore.get().deleteServerProfile(migratedId)).toBe(true)
    expect(firstStore.get().serverProfiles).toEqual([])
    expect(firstStore.get().config).toBeUndefined()

    // Simulate app restart on a fresh store instance.
    setActiveProfileId(undefined)
    const { store: restartedStore } = createStore()
    await restartedStore.get().bootstrap()
    expect(restartedStore.get().serverProfiles).toEqual([])
    expect(restartedStore.get().config).toBeUndefined()
    expect(restartedStore.get().account).toBeUndefined()
    expect(await loadDeviceCredentials(legacyUrl, legacyIdentity.deviceId)).toBeUndefined()
    expect(deviceDirectory).not.toHaveBeenCalled()
  })

  it('clears all account-private profile data on signOut so a subsequent account never inherits it', async () => {
    await hydrateBrowseMemory()
    vi.spyOn(RemoteServerApi.prototype, 'health').mockResolvedValue(undefined)
    vi.spyOn(RemoteServerApi.prototype, 'removeSelf').mockResolvedValue(undefined)
    await saveTransportPreference('relay')

    const { store } = createStore()
    await store.get().bootstrap()

    const pA = (await store.get().addServerProfile({ name: 'Alpha', baseUrl: 'https://alpha-so.example.com' }))!
    const pB = (await store.get().addServerProfile({ name: 'Beta', baseUrl: 'https://beta-so.example.com' }))!
    const idA = await loadOrCreateProfileIdentity(pA.id)
    const idB = await loadOrCreateProfileIdentity(pB.id)
    const favA = makeShortcut('host-a', 'ws-fav-a')
    const recA = makeShortcut('host-a', 'ws-rec-a')
    await saveProfileCredentials(pA.id, makeCreds(pA.baseUrl, idA.deviceId, 'alice'))
    await saveProfileCredentials(pB.id, makeCreds(pB.baseUrl, idB.deviceId, 'bob'))
    await trustProfileHost(pA.id, makeHost('host-a', 'Mac A'))
    await trustProfileHost(pB.id, makeHost('host-b', 'Mac B'))
    await saveProfileFavoriteWorkspaces(pA.id, [favA])
    await saveProfileRecentWorkspaces(pA.id, [recA])
    await saveProfileLastConnectedDeviceId(pA.id, 'host-a')

    expect(await store.get().switchServerProfile(pA.id)).toBe('switched')
    expect(store.get().favoriteWorkspaces).toEqual([favA])
    expect(store.get().recentWorkspaces).toEqual([recA])
    expect(store.get().lastConnectedDeviceId).toBe('host-a')

    await store.get().signOut()

    expect(await loadProfileCredentials(pA.id, pA.baseUrl, idA.deviceId)).toBeUndefined()
    expect(await loadProfileTrustedHosts(pA.id)).toEqual([])
    expect(await loadProfileFavoriteWorkspaces(pA.id)).toEqual([])
    expect(await loadProfileRecentWorkspaces(pA.id)).toEqual([])
    expect(await loadProfileLastConnectedDeviceId(pA.id)).toBeUndefined()
    const nextProfileId = store.get().activeServerProfileId!
    expect(nextProfileId).not.toBe(pA.id)
    const rotatedId = await loadOrCreateProfileIdentity(nextProfileId)
    expect(rotatedId.deviceId).not.toBe(idA.deviceId)
    expect(store.get().favoriteWorkspaces).toEqual([])
    expect(store.get().recentWorkspaces).toEqual([])
    expect(store.get().lastConnectedDeviceId).toBeUndefined()
    // Server profile entry, global preferences, and other profiles remain intact.
    expect(store.get().serverProfiles).toHaveLength(2)
    expect(store.get().transportPreference).toBe('relay')
    expect(await loadProfileTrustedHosts(pB.id)).toEqual([makeHost('host-b', 'Mac B')])
  })

  it('preserves existing profile state and clears busyAction when persistence fails during URL edit or switch', async () => {
    vi.spyOn(RemoteServerApi.prototype, 'health').mockResolvedValue(undefined)
    const { store, disconnect } = createStore()
    await store.get().bootstrap()

    const pA = (await store.get().addServerProfile({ name: 'Alpha', baseUrl: 'https://alpha-tx.example.com' }))!
    const pB = (await store.get().addServerProfile({ name: 'Beta', baseUrl: 'https://beta-tx.example.com' }))!
    const idA = await loadOrCreateProfileIdentity(pA.id)
    const credsA = makeCreds(pA.baseUrl, idA.deviceId, 'alice')
    await saveProfileCredentials(pA.id, credsA)
    await trustProfileHost(pA.id, makeHost('host-a', 'Mac A'))

    expect(await store.get().switchServerProfile(pA.id)).toBe('switched')
    disconnect.mockClear()

    // Failing to write the profile index on URL edit must leave old credentials/identity untouched.
    mem.failSetKey = 'dshremote.server-profiles.v1'
    expect(await store.get().updateServerProfile(pA.id, { baseUrl: 'https://alpha-new.example.com' })).toBe(false)
    mem.failSetKey = undefined
    expect(store.get().serverProfiles.find(p => p.id === pA.id)?.baseUrl).toBe(pA.baseUrl)
    expect(store.get().identity?.deviceId).toBe(idA.deviceId)
    expect(await loadProfileCredentials(pA.id, pA.baseUrl, idA.deviceId)).toEqual(credsA)
    expect(await loadProfileTrustedHosts(pA.id)).toEqual([makeHost('host-a', 'Mac A')])
    expect(disconnect).not.toHaveBeenCalled()

    // Failing to write the profile index on switch must keep Zustand, activeProfileId, and busyAction consistent.
    mem.failSetKey = 'dshremote.server-profiles.v1'
    expect(await store.get().switchServerProfile(pB.id)).toBe('failed')
    mem.failSetKey = undefined
    expect(store.get().activeServerProfileId).toBe(pA.id)
    expect(getActiveProfileId()).toBe(pA.id)
    expect(store.get().config?.baseUrl).toBe(pA.baseUrl)
    expect(store.get().busyAction).toBeUndefined()
    expect(store.get().error).toBeTruthy()
    expect(disconnect).not.toHaveBeenCalled()
  })

  it('refreshes devices after deleting the active server and falling back to an authenticated profile', async () => {
    vi.spyOn(RemoteServerApi.prototype, 'health').mockResolvedValue(undefined)
    const hostB = makeHost('host-b', 'Mac B')
    const deviceDirectory = vi.spyOn(RemoteServerApi.prototype, 'deviceDirectory').mockResolvedValue({
      items: [{ ...hostB, trusted: false }],
      unavailableDeviceIds: [],
    })
    const { store } = createStore()
    await store.get().bootstrap()

    const pA = (await store.get().addServerProfile({ name: 'Alpha', baseUrl: 'https://alpha-del.example.com' }))!
    const pB = (await store.get().addServerProfile({ name: 'Beta', baseUrl: 'https://beta-del.example.com' }))!
    const idA = await loadOrCreateProfileIdentity(pA.id)
    const idB = await loadOrCreateProfileIdentity(pB.id)
    await saveProfileCredentials(pA.id, makeCreds(pA.baseUrl, idA.deviceId, 'alice'))
    await saveProfileCredentials(pB.id, makeCreds(pB.baseUrl, idB.deviceId, 'bob'))

    expect(await store.get().switchServerProfile(pA.id)).toBe('switched')
    deviceDirectory.mockClear()

    expect(await store.get().deleteServerProfile(pA.id)).toBe(true)
    expect(store.get().activeServerProfileId).toBe(pB.id)
    expect(deviceDirectory).toHaveBeenCalledTimes(1)
    expect(store.get().devices.map(d => d.deviceId)).toEqual(['host-b'])
  })

  it('returns reauth from switchServerProfile when target credentials are revoked by the server', async () => {
    vi.spyOn(RemoteServerApi.prototype, 'health').mockResolvedValue(undefined)
    const deviceDirectory = vi.spyOn(RemoteServerApi.prototype, 'deviceDirectory')
    const { store } = createStore()
    await store.get().bootstrap()

    const pA = (await store.get().addServerProfile({ name: 'Alpha', baseUrl: 'https://alpha-rev.example.com' }))!
    const pB = (await store.get().addServerProfile({ name: 'Beta', baseUrl: 'https://beta-rev.example.com' }))!
    const idA = await loadOrCreateProfileIdentity(pA.id)
    const idB = await loadOrCreateProfileIdentity(pB.id)
    await saveProfileCredentials(pA.id, makeCreds(pA.baseUrl, idA.deviceId, 'alice'))
    await saveProfileCredentials(pB.id, makeCreds(pB.baseUrl, idB.deviceId, 'bob'))

    deviceDirectory.mockResolvedValueOnce({ items: [], unavailableDeviceIds: [] })
    expect(await store.get().switchServerProfile(pA.id)).toBe('switched')

    deviceDirectory.mockRejectedValueOnce(Object.assign(new Error('revoked'), { code: 'AUTH_INVALID' }))
    expect(await store.get().switchServerProfile(pB.id)).toBe('reauth')
    expect(store.get().reauthRequired).toBe(true)
    expect(store.get().activeServerProfileId).toBe(pB.id)
  })

  it('rotates profile id on URL edit so failed old-data cleanup never leaks into the new server', async () => {
    vi.spyOn(RemoteServerApi.prototype, 'health').mockResolvedValue(undefined)
    const { store } = createStore()
    await store.get().bootstrap()

    const pA = (await store.get().addServerProfile({ name: 'Alpha', baseUrl: 'https://alpha-rot.example.com' }))!
    const idA = await loadOrCreateProfileIdentity(pA.id)
    const favA = makeShortcut('host-a', 'ws-old-fav')
    await saveProfileCredentials(pA.id, makeCreds(pA.baseUrl, idA.deviceId, 'alice'))
    await saveProfileFavoriteWorkspaces(pA.id, [favA])

    expect(await store.get().switchServerProfile(pA.id)).toBe('switched')
    expect(store.get().favoriteWorkspaces).toEqual([favA])

    mem.failDeleteKey = `dshremote.p.${pA.id}.favorites.v1`
    expect(await store.get().updateServerProfile(pA.id, { baseUrl: 'https://beta-rot.example.com' })).toBe(true)
    mem.failDeleteKey = undefined

    const rotatedId = store.get().activeServerProfileId!
    expect(rotatedId).not.toBe(pA.id)
    expect(store.get().config?.baseUrl).toBe('https://beta-rot.example.com')
    expect(store.get().favoriteWorkspaces).toEqual([])
    expect(store.get().error).toBeTruthy()
    // Even though old favorites failed to delete, credentials on the old profile were still cleared.
    expect(await loadProfileCredentials(pA.id, pA.baseUrl, idA.deviceId)).toBeUndefined()

    // Restarting must keep the new profile ID and empty favorites.
    setActiveProfileId(undefined)
    const { store: restarted } = createStore()
    await restarted.get().bootstrap()
    expect(restarted.get().activeServerProfileId).toBe(rotatedId)
    expect(restarted.get().config?.baseUrl).toBe('https://beta-rot.example.com')
    expect(restarted.get().favoriteWorkspaces).toEqual([])
  })

  it('does not advance activeProfileId when finalizeLogin persistence fails, so retry succeeds', async () => {
    const serverUrl = 'https://first-login.example.com'
    const tokenPair = () => ({
      accessToken: 'acc-1',
      accessTokenExpiresAt: Date.now() + 60 * 60_000,
      refreshToken: 'ref-1',
      refreshTokenExpiresAt: Date.now() + 24 * 60 * 60_000,
    })
    vi.spyOn(RemoteServerApi.prototype, 'health').mockResolvedValue(undefined)
    vi.spyOn(RemoteServerApi.prototype, 'loginAccount').mockResolvedValue({
      token: 'web-token-123456',
      account: 'alice',
      expiresAt: Date.now() + 60 * 60_000,
      isAdmin: false,
    })
    vi.spyOn(RemoteServerApi.prototype, 'registerDevice').mockImplementation(async () => tokenPair())
    vi.spyOn(RemoteServerApi.prototype, 'deviceDirectory').mockResolvedValue({ items: [], unavailableDeviceIds: [] })

    const { store } = createStore()
    await store.get().bootstrap()

    mem.failSetKey = 'dshremote.server-profiles.v1'
    expect(await store.get().configureServer(serverUrl, 'alice@example.com', 'secret')).toBe(false)
    mem.failSetKey = undefined

    expect(getActiveProfileId()).toBeUndefined()
    expect(store.get().serverProfiles).toEqual([])
    expect(store.get().activeServerProfileId).toBeUndefined()

    // Retry once storage recovers: login commits cleanly and credentials match the active profile.
    expect(await store.get().configureServer(serverUrl, 'alice@example.com', 'secret')).toBe(true)
    const committedId = store.get().activeServerProfileId!
    expect(committedId).toBeDefined()
    expect(getActiveProfileId()).toBe(committedId)
    expect(store.get().reauthRequired).toBe(false)
    expect(await loadProfileCredentials(committedId, serverUrl, store.get().identity!.deviceId)).toBeDefined()
  })

  it('keeps memory and persisted state consistent when cleanup fails after deleting active profile', async () => {
    vi.spyOn(RemoteServerApi.prototype, 'health').mockResolvedValue(undefined)
    const hostB = makeHost('host-b', 'Mac B')
    vi.spyOn(RemoteServerApi.prototype, 'deviceDirectory').mockResolvedValue({
      items: [{ ...hostB, trusted: false }],
      unavailableDeviceIds: [],
    })

    const { store } = createStore()
    await store.get().bootstrap()

    const pA = (await store.get().addServerProfile({ name: 'Alpha', baseUrl: 'https://alpha-clean.example.com' }))!
    const pB = (await store.get().addServerProfile({ name: 'Beta', baseUrl: 'https://beta-clean.example.com' }))!
    const idA = await loadOrCreateProfileIdentity(pA.id)
    const idB = await loadOrCreateProfileIdentity(pB.id)
    await saveProfileCredentials(pA.id, makeCreds(pA.baseUrl, idA.deviceId, 'alice'))
    await saveProfileCredentials(pB.id, makeCreds(pB.baseUrl, idB.deviceId, 'bob'))

    expect(await store.get().switchServerProfile(pA.id)).toBe('switched')

    mem.failDeleteKey = `dshremote.p.${pA.id}.credentials.v1`
    expect(await store.get().deleteServerProfile(pA.id)).toBe(true)
    mem.failDeleteKey = undefined

    expect(store.get().activeServerProfileId).toBe(pB.id)
    expect(getActiveProfileId()).toBe(pB.id)
    expect(store.get().serverProfiles.map(p => p.id)).toEqual([pB.id])
    expect(store.get().error).toBeTruthy()
    expect(store.get().devices.map(d => d.deviceId)).toEqual(['host-b'])
  })

  it('retains failed deleted profile IDs so clearLocalData and restart retry clean up leftover credentials', async () => {
    vi.spyOn(RemoteServerApi.prototype, 'health').mockResolvedValue(undefined)
    vi.spyOn(RemoteServerApi.prototype, 'deviceDirectory').mockResolvedValue({ items: [], unavailableDeviceIds: [] })

    const { store } = createStore()
    await store.get().bootstrap()

    const pA = (await store.get().addServerProfile({ name: 'Alpha', baseUrl: 'https://alpha-pend.example.com' }))!
    const pB = (await store.get().addServerProfile({ name: 'Beta', baseUrl: 'https://beta-pend.example.com' }))!
    const idA = await loadOrCreateProfileIdentity(pA.id)
    const idB = await loadOrCreateProfileIdentity(pB.id)
    await saveProfileCredentials(pA.id, makeCreds(pA.baseUrl, idA.deviceId, 'alice'))
    await saveProfileCredentials(pB.id, makeCreds(pB.baseUrl, idB.deviceId, 'bob'))

    expect(await store.get().switchServerProfile(pA.id)).toBe('switched')

    const leftoverCredKey = `dshremote.p.${pA.id}.credentials.v1`
    mem.failDeleteKey = leftoverCredKey
    expect(await store.get().deleteServerProfile(pA.id)).toBe(true)
    expect(mem.secure.has(leftoverCredKey)).toBe(true)
    expect(mem.secure.get('dshremote.server-profiles-cleanup.v1')).toContain(pA.id)

    // Restart while delete still fails: pending ID must stay recorded.
    setActiveProfileId(undefined)
    const { store: stillFailingStore } = createStore()
    await stillFailingStore.get().bootstrap()
    expect(mem.secure.has(leftoverCredKey)).toBe(true)

    // Storage recovers -> clearLocalData wipes the leftover credentials completely.
    mem.failDeleteKey = undefined
    await clearLocalData()
    expect(mem.secure.has(leftoverCredKey)).toBe(false)
    expect(mem.secure.size).toBe(0)

    // Also verify restart auto-retries pending cleanups once storage recovers.
    const { store: store2 } = createStore()
    await store2.get().bootstrap()
    const pC = (await store2.get().addServerProfile({ name: 'Gamma', baseUrl: 'https://gamma-pend.example.com' }))!
    const idC = await loadOrCreateProfileIdentity(pC.id)
    await saveProfileCredentials(pC.id, makeCreds(pC.baseUrl, idC.deviceId, 'carol'))
    const leftoverGamma = `dshremote.p.${pC.id}.credentials.v1`
    mem.failDeleteKey = leftoverGamma
    expect(await store2.get().deleteServerProfile(pC.id)).toBe(true)
    expect(mem.secure.has(leftoverGamma)).toBe(true)

    mem.failDeleteKey = undefined
    setActiveProfileId(undefined)
    const { store: recoveredStore } = createStore()
    await recoveredStore.get().bootstrap()
    expect(mem.secure.has(leftoverGamma)).toBe(false)
    expect(mem.secure.has('dshremote.server-profiles-cleanup.v1')).toBe(false)
  })

  it('preloads favorites before committing finalizeLogin so read failure leaves retry clean', async () => {
    const serverUrl = 'https://first-login-read.example.com'
    const tokenPair = () => ({
      accessToken: 'acc-read',
      accessTokenExpiresAt: Date.now() + 60 * 60_000,
      refreshToken: 'ref-read',
      refreshTokenExpiresAt: Date.now() + 24 * 60 * 60_000,
    })
    vi.spyOn(RemoteServerApi.prototype, 'health').mockResolvedValue(undefined)
    vi.spyOn(RemoteServerApi.prototype, 'loginAccount').mockResolvedValue({
      token: 'web-token-read-123456',
      account: 'alice',
      expiresAt: Date.now() + 60 * 60_000,
      isAdmin: false,
    })
    vi.spyOn(RemoteServerApi.prototype, 'registerDevice').mockImplementation(async () => tokenPair())
    vi.spyOn(RemoteServerApi.prototype, 'deviceDirectory').mockResolvedValue({ items: [], unavailableDeviceIds: [] })

    const { store } = createStore()
    await store.get().bootstrap()

    mem.failGetSuffix = '.favorites.v1'
    expect(await store.get().configureServer(serverUrl, 'alice@example.com', 'secret')).toBe(false)
    mem.failGetSuffix = undefined

    expect(getActiveProfileId()).toBeUndefined()
    expect(store.get().serverProfiles).toEqual([])
    expect(store.get().activeServerProfileId).toBeUndefined()

    expect(await store.get().configureServer(serverUrl, 'alice@example.com', 'secret')).toBe(true)
    const committedId = store.get().activeServerProfileId!
    expect(committedId).toBeDefined()
    expect(getActiveProfileId()).toBe(committedId)
    expect(store.get().reauthRequired).toBe(false)
    expect(await loadProfileCredentials(committedId, serverUrl, store.get().identity!.deviceId)).toBeDefined()
  })

  it('retains tracking keys when clearLocalData fails to delete credentials so a retry finishes cleanup', async () => {
    vi.spyOn(RemoteServerApi.prototype, 'health').mockResolvedValue(undefined)
    const { store } = createStore()
    await store.get().bootstrap()

    const pA = (await store.get().addServerProfile({ name: 'Alpha', baseUrl: 'https://alpha-clr.example.com' }))!
    const idA = await loadOrCreateProfileIdentity(pA.id)
    const credKey = `dshremote.p.${pA.id}.credentials.v1`
    await saveProfileCredentials(pA.id, makeCreds(pA.baseUrl, idA.deviceId, 'alice'))

    mem.failDeleteKey = credKey
    await expect(clearLocalData()).rejects.toThrow()
    expect(mem.secure.has(credKey)).toBe(true)
    expect(mem.secure.get('dshremote.server-profiles-cleanup.v1')).toContain(pA.id)

    mem.failDeleteKey = undefined
    await clearLocalData()
    expect(mem.secure.has(credKey)).toBe(false)
    expect(mem.secure.size).toBe(0)
  })

  it('aborts clearLocalData fail-closed when pending cleanup list cannot be read', async () => {
    vi.spyOn(RemoteServerApi.prototype, 'health').mockResolvedValue(undefined)
    const { store } = createStore()
    await store.get().bootstrap()

    const pA = (await store.get().addServerProfile({ name: 'Alpha', baseUrl: 'https://alpha-rd.example.com' }))!
    const idA = await loadOrCreateProfileIdentity(pA.id)
    const credKey = `dshremote.p.${pA.id}.credentials.v1`
    await saveProfileCredentials(pA.id, makeCreds(pA.baseUrl, idA.deviceId, 'alice'))

    mem.failDeleteKey = credKey
    expect(await store.get().deleteServerProfile(pA.id)).toBe(true)
    expect(mem.secure.has(credKey)).toBe(true)
    expect(mem.secure.get('dshremote.server-profiles-cleanup.v1')).toContain(pA.id)

    mem.failDeleteKey = undefined
    mem.failGetSuffix = 'server-profiles-cleanup.v1'
    await expect(clearLocalData()).rejects.toThrow()
    expect(mem.secure.has('dshremote.server-profiles-cleanup.v1')).toBe(true)
    expect(mem.secure.has(credKey)).toBe(true)

    mem.failGetSuffix = undefined
    await clearLocalData()
    expect(mem.secure.has(credKey)).toBe(false)
    expect(mem.secure.size).toBe(0)
  })

  it('ignores stale switchServerProfile probes when superseded by signOut or another switch', async () => {
    const createDeferred = <T,>() => {
      let resolve!: (value: T) => void
      let reject!: (reason: unknown) => void
      const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
      return { promise, resolve, reject }
    }
    const health = vi.spyOn(RemoteServerApi.prototype, 'health')
    vi.spyOn(RemoteServerApi.prototype, 'removeSelf').mockResolvedValue(undefined)
    vi.spyOn(RemoteServerApi.prototype, 'deviceDirectory').mockResolvedValue({ items: [], unavailableDeviceIds: [] })

    const { store } = createStore()
    await store.get().bootstrap()

    const pA = (await store.get().addServerProfile({ name: 'Alpha', baseUrl: 'https://alpha-race.example.com' }))!
    const pB = (await store.get().addServerProfile({ name: 'Beta', baseUrl: 'https://beta-race.example.com' }))!
    const pC = (await store.get().addServerProfile({ name: 'Gamma', baseUrl: 'https://gamma-race.example.com' }))!
    const idA = await loadOrCreateProfileIdentity(pA.id)
    const idB = await loadOrCreateProfileIdentity(pB.id)
    const idC = await loadOrCreateProfileIdentity(pC.id)
    await saveProfileCredentials(pA.id, makeCreds(pA.baseUrl, idA.deviceId, 'alice'))
    await saveProfileCredentials(pB.id, makeCreds(pB.baseUrl, idB.deviceId, 'bob'))
    await saveProfileCredentials(pC.id, makeCreds(pC.baseUrl, idC.deviceId, 'carol'))

    health.mockResolvedValueOnce(undefined)
    expect(await store.get().switchServerProfile(pA.id)).toBe('switched')

    // Case 1: slow probe resolves AFTER signOut() -> must return 'failed' and leave signed-out state untouched.
    const slowResolve = createDeferred<void>()
    health.mockReturnValueOnce(slowResolve.promise)
    const staleSwitch1 = store.get().switchServerProfile(pB.id)
    await store.get().signOut()
    const signedOutId = store.get().activeServerProfileId
    slowResolve.resolve(undefined)
    expect(await staleSwitch1).toBe('failed')
    expect(store.get().activeServerProfileId).toBe(signedOutId)
    expect(store.get().account).toBeUndefined()
    expect(store.get().reauthRequired).toBe(true)

    // Case 2: slow probe rejects AFTER switching to pC -> must return 'failed' and not clobber pC's state/error.
    const slowReject = createDeferred<void>()
    health.mockReturnValueOnce(slowReject.promise)
    const staleSwitch2 = store.get().switchServerProfile(pB.id)
    health.mockResolvedValueOnce(undefined)
    expect(await store.get().switchServerProfile(pC.id)).toBe('switched')
    slowReject.reject(new Error('stale probe failure'))
    expect(await staleSwitch2).toBe('failed')
    expect(store.get().activeServerProfileId).toBe(pC.id)
    expect(store.get().account).toBe('carol')
    expect(store.get().error).toBeUndefined()
    expect(store.get().busyAction).toBeUndefined()
  })

  it('keeps the original selection across restart when a new server identity cannot be saved', async () => {
    vi.spyOn(RemoteServerApi.prototype, 'health').mockResolvedValue(undefined)
    const { store, disconnect } = createStore()
    await store.get().bootstrap()
    const original = 'https://original.example.com'
    expect(await store.get().selectServer(original)).toBe(original)
    const { activeServerProfileId, config, identity, serverProfiles } = store.get()
    const selection = { activeServerProfileId, config, identity: { deviceId: identity!.deviceId } }
    disconnect.mockClear()

    mem.failSetSuffix = '.identity.v1'
    expect(await store.get().selectServer('https://new.example.com')).toBeUndefined()
    mem.failSetSuffix = undefined
    expect(store.get().error).toBeTruthy()
    expect(disconnect).not.toHaveBeenCalled()
    expect(store.get()).toMatchObject(selection)
    expect(getActiveProfileId()).toBe(activeServerProfileId)
    expect(await loadServerConfig()).toEqual(config)
    expect(await loadServerProfileIndex()).toMatchObject({ activeProfileId: activeServerProfileId, profiles: serverProfiles })

    setActiveProfileId(undefined)
    const restarted = createStore().store
    await restarted.get().bootstrap()
    expect(restarted.get()).toMatchObject({ ...selection, bootPhase: 'ready' })
  })

  it('rolls back manual server selection on disconnect failure or a superseding selection', async () => {
    await runScenarios(['saved', 'new', 'superseded'].map(name => ({
      name,
      run: async () => {
        mem.secure.clear()
        setActiveProfileId(undefined)
        const health = vi.spyOn(RemoteServerApi.prototype, 'health').mockResolvedValue(undefined)
        const { store, disconnect } = createStore()
        await store.get().bootstrap()
        const original = 'https://original.example.com'
        expect(await store.get().selectServer(original)).toBe(original)
        const target = 'https://' + name + '.example.com'
        if (name === 'saved') await store.get().addServerProfile({ baseUrl: target })
        const { activeServerProfileId, serverProfiles, config, identity } = store.get()
        const keys = new Set(mem.secure.keys())
        let superseding: Promise<string | undefined> | undefined
        disconnect.mockImplementationOnce(async () => {
          if (name !== 'superseded') throw new Error('disconnect failed')
          health.mockRejectedValueOnce(new Error('offline'))
          superseding = store.get().selectServer('https://offline.example.com')
        })

        expect(await store.get().selectServer(target)).toBeUndefined()
        await superseding
        expect(store.get()).toMatchObject({ activeServerProfileId, serverProfiles, config, identity })
        expect(store.get().busyAction).toBeUndefined()
        expect(getActiveProfileId()).toBe(activeServerProfileId)
        expect(await loadServerConfig()).toEqual(config)
        expect(await loadServerProfileIndex()).toMatchObject({ activeProfileId: activeServerProfileId, profiles: serverProfiles })
        if (name !== 'saved') expect(new Set(mem.secure.keys())).toEqual(keys)
      },
    })))
  })

  it('restores the original selection across restart when the operation superseding a switch also fails', async () => {
    const health = vi.spyOn(RemoteServerApi.prototype, 'health').mockResolvedValue(undefined)
    const { store, disconnect } = createStore()
    await store.get().bootstrap()
    const original = 'https://original.example.com'
    expect(await store.get().selectServer(original)).toBe(original)
    const target = (await store.get().addServerProfile({ name: 'Beta', baseUrl: 'https://beta.example.com' }))!
    const { activeServerProfileId, config, identity, serverProfiles } = store.get()
    const selection = { activeServerProfileId, config, identity: { deviceId: identity!.deviceId } }

    let superseding!: ReturnType<AppState['selectServer']>
    disconnect.mockImplementationOnce(async () => {
      health.mockRejectedValueOnce(new Error('offline'))
      superseding = store.get().selectServer('https://offline.example.com')
    })
    expect(await store.get().switchServerProfile(target.id)).toBe('failed')
    expect(await superseding).toBeUndefined()
    expect(store.get().error).toBe('offline')
    expect(store.get()).toMatchObject(selection)
    expect(getActiveProfileId()).toBe(activeServerProfileId)
    expect(await loadServerConfig()).toEqual(config)
    expect(await loadServerProfileIndex()).toMatchObject({ activeProfileId: activeServerProfileId, profiles: serverProfiles })

    setActiveProfileId(undefined)
    const restarted = createStore().store
    await restarted.get().bootstrap()
    expect(restarted.get()).toMatchObject({ ...selection, bootPhase: 'ready' })
  })

  it('returns failed when switchServerProfile is superseded while waiting in change()', async () => {
    let releaseDisconnect!: () => void
    const disconnectGate = new Promise<undefined>(resolve => { releaseDisconnect = () => resolve(undefined) })
    const { store, disconnect } = createStore()
    vi.spyOn(RemoteServerApi.prototype, 'health').mockResolvedValue(undefined)
    vi.spyOn(RemoteServerApi.prototype, 'removeSelf').mockResolvedValue(undefined)
    vi.spyOn(RemoteServerApi.prototype, 'deviceDirectory').mockResolvedValue({ items: [], unavailableDeviceIds: [] })
    await store.get().bootstrap()

    const pA = (await store.get().addServerProfile({ name: 'Alpha', baseUrl: 'https://alpha-chg.example.com' }))!
    const pB = (await store.get().addServerProfile({ name: 'Beta', baseUrl: 'https://beta-chg.example.com' }))!
    const idA = await loadOrCreateProfileIdentity(pA.id)
    const idB = await loadOrCreateProfileIdentity(pB.id)
    await saveProfileCredentials(pA.id, makeCreds(pA.baseUrl, idA.deviceId, 'alice'))
    await saveProfileCredentials(pB.id, makeCreds(pB.baseUrl, idB.deviceId, 'bob'))

    expect(await store.get().switchServerProfile(pA.id)).toBe('switched')

    disconnect.mockImplementationOnce(() => disconnectGate)
    const switchPromise = store.get().switchServerProfile(pB.id)
    await vi.waitFor(() => expect(disconnect).toHaveBeenCalledTimes(2))
    const signOutPromise = store.get().signOut()
    releaseDisconnect()
    const [switchResult] = await Promise.all([switchPromise, signOutPromise])
    expect(switchResult).toBe('failed')
    expect(store.get().account).toBeUndefined()
    expect(store.get().reauthRequired).toBe(true)
  })

  it('completes local signOut on partial cleanup failure and retries the old profile key on restart', async () => {
    vi.spyOn(RemoteServerApi.prototype, 'health').mockResolvedValue(undefined)
    vi.spyOn(RemoteServerApi.prototype, 'removeSelf').mockResolvedValue(undefined)
    vi.spyOn(RemoteServerApi.prototype, 'deviceDirectory').mockResolvedValue({ items: [], unavailableDeviceIds: [] })

    const { store } = createStore()
    await store.get().bootstrap()

    const pA = (await store.get().addServerProfile({ name: 'Alpha', baseUrl: 'https://alpha-part.example.com' }))!
    const idA = await loadOrCreateProfileIdentity(pA.id)
    const favA = makeShortcut('host-a', 'ws-fav-part')
    await saveProfileCredentials(pA.id, makeCreds(pA.baseUrl, idA.deviceId, 'alice'))
    await saveProfileFavoriteWorkspaces(pA.id, [favA])

    expect(await store.get().switchServerProfile(pA.id)).toBe('switched')

    const staleFavKey = `dshremote.p.${pA.id}.favorites.v1`
    mem.failDeleteKey = staleFavKey
    await store.get().signOut()

    // Local sign-out completed cleanly even though deleting favorites failed.
    const rotatedId = store.get().activeServerProfileId!
    expect(rotatedId).not.toBe(pA.id)
    expect(store.get().account).toBeUndefined()
    expect(store.get().reauthRequired).toBe(true)
    expect(store.get().favoriteWorkspaces).toEqual([])
    expect(store.get().error).toBeTruthy()
    expect(mem.secure.has(staleFavKey)).toBe(true)
    expect(mem.secure.get('dshremote.server-profiles-cleanup.v1')).toContain(pA.id)
    expect(mem.secure.get('dshremote.server-profiles.v1')).not.toContain(pA.id)

    // After storage recovers, restarting retries and removes the leftover key.
    mem.failDeleteKey = undefined
    setActiveProfileId(undefined)
    const { store: restarted } = createStore()
    await restarted.get().bootstrap()
    expect(mem.secure.has(staleFavKey)).toBe(false)
    expect(mem.secure.has('dshremote.server-profiles-cleanup.v1')).toBe(false)
    expect(restarted.get().activeServerProfileId).toBe(rotatedId)
    expect(restarted.get().favoriteWorkspaces).toEqual([])
  })
})
