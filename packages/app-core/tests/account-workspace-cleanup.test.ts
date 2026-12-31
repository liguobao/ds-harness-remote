import { beforeEach, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import type { AppState, StoreAccess } from '../src/state/store-state'
import type { RemoteDevice, RemoteSession, WorkspaceShortcut, WorkspaceView } from '../src/types'

const mocks = vi.hoisted(() => ({
  keys: new Map<string, string>(),
  authenticate: vi.fn(),
  deviceDirectory: vi.fn(),
  removeAccountDevice: vi.fn(),
  renameAccountDevice: vi.fn(),
  signInWith: vi.fn(),
  beforeWrite: vi.fn(),
  beforeRead: vi.fn(),
}))
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }))
vi.mock('expo-application', () => ({ applicationId: 'test' }))
vi.mock('expo-device', () => ({ modelName: 'TestPhone' }))
vi.mock('expo-crypto', () => ({
  getRandomBytes: (n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n)),
  randomUUID: () => globalThis.crypto.randomUUID(),
}))
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1,
  getItemAsync: async (key: string) => { await mocks.beforeRead(key); return mocks.keys.get(key) ?? null },
  setItemAsync: async (key: string, value: string) => { await mocks.beforeWrite(key, value); mocks.keys.set(key, value) },
  deleteItemAsync: async (key: string) => { mocks.keys.delete(key) },
}))
vi.mock('expo-haptics', () => ({ notificationAsync: vi.fn(), selectionAsync: vi.fn(), NotificationFeedbackType: { Success: 'success' } }))
vi.mock('../src/services/remote-runtime', () => ({ AndroidRemoteRuntime: class {} }))
vi.mock('../src/services/server-session', () => ({ serverSession: {
  authenticate: mocks.authenticate,
  clearCredentials: (clear: () => Promise<void>) => clear(),
} }))
vi.mock('../src/services/login', () => ({
  loginFlow: { createContext: async (baseUrl: string) => ({ baseUrl, publicApi: { oauthProviders: async () => [] } }), signInWith: mocks.signInWith },
  passwordLoginChannel: { busyAction: 'login' },
}))
vi.mock('../src/services/download-cache', () => ({ clearDownloads: vi.fn() }))
vi.mock('../src/services/browse-memory', () => ({ hostListScope: vi.fn(), pruneHiddenOfflineHosts: vi.fn(), clearUsageQuotas: vi.fn() }))

import { RemoteApiError } from '../src/lib/errors'
import { createAccountActions } from '../src/state/account-actions'
import { AccountEffects } from '../src/state/account-effects'
import { SessionRuntime } from '../src/state/session-runtime'
import { createWorkspaceActions } from '../src/state/workspace-actions'
import { initialData } from '../src/state/store-state'
import {
  createDeviceIdentity, loadFavoriteWorkspaces, loadLastConnectedDeviceId, loadRecentWorkspaces,
  loadTrustedHosts, saveFavoriteWorkspaces, saveLastConnectedDeviceId, saveRecentWorkspaces, saveServerConfig, trustHost,
} from '../src/services/storage'

const url = 'https://example.invalid'
const host = (deviceId: string): RemoteDevice => ({
  deviceId, name: 'Test Host', platform: 'linux', identityKey: 'test-key', membershipId: `membership-${deviceId}`,
  online: false, trusted: true, fingerprint: 'test-fingerprint',
})
const directory = (items: RemoteDevice[], unavailableDeviceIds: string[] = []) => ({ items, unavailableDeviceIds })
const shortcut = (deviceId: string): WorkspaceShortcut => ({
  deviceId, deviceName: 'Test Host', key: `workspace-${deviceId}`, workspaceId: `workspace-${deviceId}`,
  backend: 'harness', title: 'Test Workspace', path: '/test-workspace', addedAt: 1,
})
function createStore() {
  let state = { ...initialData(), disconnect: vi.fn(async () => undefined) } as unknown as AppState
  const access: StoreAccess = {
    get: () => state,
    set: patch => { state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) } },
  }
  const effects = new AccountEffects()
  const runtime = new SessionRuntime(access, undefined, effects)
  access.set(createAccountActions(access, effects))
  access.set(createWorkspaceActions({
    ...access, connection: runtime.connection,
    getConnectionGeneration: () => runtime.connectionGeneration,
    closeActiveCursorStream: async () => undefined,
  }, effects))
  return { ...access, runtime, effects }
}
function prepare() {
  vi.resetAllMocks()
  mocks.keys.clear()
  mocks.authenticate.mockResolvedValue({ api: {
    deviceDirectory: mocks.deviceDirectory,
    removeAccountDevice: mocks.removeAccountDevice, renameAccountDevice: mocks.renameAccountDevice,
  } })
}
beforeEach(prepare)

async function seed(account: string, ids: string[], lastId: string, pin = true) {
  await saveServerConfig({ baseUrl: url, account, loginMethod: 'password' })
  await createDeviceIdentity()
  if (pin) for (const id of ids) await trustHost(host(id))
  await saveFavoriteWorkspaces(ids.map(shortcut))
  await saveRecentWorkspaces(ids.map(shortcut))
  await saveLastConnectedDeviceId(lastId)
}

async function expectShortcuts(store: StoreAccess, ids: string[], lastId?: string) {
  const expected = ids.map(shortcut)
  expect(store.get().favoriteWorkspaces).toEqual(expected)
  expect(store.get().recentWorkspaces).toEqual(expected)
  expect(store.get().lastConnectedDeviceId).toBe(lastId)
  expect(await loadFavoriteWorkspaces()).toEqual(expected)
  expect(await loadRecentWorkspaces()).toEqual(expected)
  expect(await loadLastConnectedDeviceId()).toBe(lastId)
}

it('reconciles remembered workspaces and last Host on reauthentication, including after restart', async () => {
  await runScenarios([
    { name: 'different account, no memberships', account: 'B', remaining: [], last: undefined },
    { name: 'same account, one removed Host', account: 'A', remaining: ['retained'], last: undefined },
    { name: 'same account, offline Hosts remain authorized', account: 'A', remaining: ['removed', 'retained'], last: 'removed' },
  ].map(({ name, account, remaining, last }) => ({ name, run: async () => {
    const ids = ['removed', 'retained']
    await seed('A', ids, 'removed')
    mocks.deviceDirectory.mockResolvedValue(directory(ids.map(host)))
    const store = createStore()
    await store.get().bootstrap()
    await expectShortcuts(store, ids, 'removed')
    mocks.deviceDirectory.mockRejectedValueOnce(new RemoteApiError('DEVICE_REVOKED', 'revoked'))
    await store.get().refreshDevices()
    expect(store.get().reauthRequired).toBe(true)
    mocks.signInWith.mockResolvedValue({ account, loginMethod: 'password' })
    mocks.deviceDirectory.mockResolvedValue(directory(remaining.map(host)))
    expect(await store.get().configureServer(url, account, 'test-password')).toBe(true)
    expect(store.get().account).toBe(account)
    expect(store.get().devices.map(device => device.deviceId)).toEqual(remaining)
    expect((await loadTrustedHosts()).map(device => device.deviceId)).toEqual(remaining)
    await expectShortcuts(store, remaining, last)
    expect(store.get().pendingAutoConnectDeviceId).toBeUndefined()
    const restarted = createStore()
    await restarted.get().bootstrap()
    await expectShortcuts(restarted, remaining, last)
  } })), prepare)
})

it('prunes stale shortcuts without a remaining trust pin, but preserves memberships on descriptor or directory failure', async () => {
  await runScenarios([
    { name: 'already forgotten Host', list: [], expected: [], last: undefined },
    { name: 'listed Host with unavailable descriptor', list: ['retained'], expected: ['retained'], last: 'retained' },
    { name: 'directory unavailable', list: undefined, expected: ['retained'], last: 'retained' },
  ].map(({ name, list, expected, last }) => ({ name, run: async () => {
    await seed('A', ['retained'], 'retained', false)
    if (list === undefined) mocks.deviceDirectory.mockRejectedValue(new Error('directory unavailable'))
    else mocks.deviceDirectory.mockResolvedValue(directory([], list))
    const store = createStore()
    await store.get().bootstrap()
    await expectShortcuts(store, expected, last)
  } })), prepare)
})

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}
const newWorkspace: WorkspaceView = {
  workspaceId: 'new-workspace', title: 'New Workspace', path: '/new-workspace',
  backend: 'harness', sessionIds: ['new-session'], createdAt: '', updatedAt: '',
}
const newSession: RemoteSession = {
  sessionId: 'new-session', running: false, blank: false, updatedAt: 1,
}

it('retries an automatic refresh after committed removal instead of reusing the pre-removal snapshot', async () => {
  await seed('A', ['removed', 'retained'], 'removed')
  mocks.deviceDirectory.mockResolvedValue(directory([host('removed'), host('retained')]))
  const store = createStore()
  await store.get().bootstrap()
  const before = mocks.deviceDirectory.mock.calls.length
  await store.get().refreshDevices('auto')
  expect(mocks.deviceDirectory).toHaveBeenCalledTimes(before)
  mocks.removeAccountDevice.mockImplementationOnce(async () => {
    mocks.deviceDirectory.mockResolvedValue(directory([], ['retained']))
  })
  expect(await store.get().forgetDevice('removed')).toBe(true)
  await store.get().refreshDevices('auto')
  expect(mocks.deviceDirectory).toHaveBeenCalledTimes(before + 1)
  expect(store.get().devices).toEqual([])
  await expectShortcuts(store, ['retained'])
})

it('serializes refresh pruning, favorite changes and recent visits, including late visits to removed Hosts', async () => {
  await seed('A', ['removed', 'retained'], 'removed')
  mocks.deviceDirectory.mockResolvedValue(directory(['removed', 'retained'].map(host)))
  const store = createStore()
  await store.get().bootstrap()
  store.set({ selectedDevice: host('retained'), workspaces: [newWorkspace] })
  const entered = deferred(), release = deferred()
  mocks.beforeWrite.mockImplementation(async (key: string) => {
    if (key.includes('favorite-workspaces')) { entered.resolve(); await release.promise }
  })
  mocks.deviceDirectory.mockResolvedValue(directory([host('retained')]))
  const refreshing = store.get().refreshDevices()
  await entered.promise
  const favorite = store.get().toggleFavoriteWorkspace(newWorkspace)
  const recent = store.runtime.rememberRecentWorkspace(newSession)
  const remove = store.get().removeFavoriteWorkspace('retained', 'workspace-retained')
  release.resolve()
  await Promise.all([refreshing, favorite, recent, remove])
  expect(store.get().favoriteWorkspaces.map(item => item.workspaceId)).toEqual(['new-workspace'])
  expect(store.get().recentWorkspaces.map(item => item.workspaceId)).toEqual(['new-workspace', 'workspace-retained'])
  expect(await loadFavoriteWorkspaces()).toEqual(store.get().favoriteWorkspaces)
  expect(await loadRecentWorkspaces()).toEqual(store.get().recentWorkspaces)
  store.set({ selectedDevice: host('removed') })
  await store.runtime.rememberRecentWorkspace(newSession)
  expect(await store.get().toggleFavoriteWorkspace(newWorkspace)).toBe(false)
  expect(store.get().favoriteWorkspaces.map(item => item.deviceId)).toEqual(['retained'])
  expect(store.get().recentWorkspaces.every(item => item.deviceId === 'retained')).toBe(true)
  expect(await loadRecentWorkspaces()).toEqual(store.get().recentWorkspaces)
})

it('publishes a completed shortcut write even when a newer refresh fails', async () => {
  await seed('A', ['removed', 'retained'], 'removed', false)
  mocks.deviceDirectory.mockResolvedValue(directory(['removed', 'retained'].map(host)))
  const store = createStore()
  await store.get().bootstrap()
  const entered = deferred(), release = deferred()
  mocks.beforeWrite.mockImplementation(async (key: string) => {
    if (key.includes('favorite-workspaces')) { entered.resolve(); await release.promise }
  })
  mocks.deviceDirectory.mockResolvedValueOnce(directory([host('retained')])).mockRejectedValueOnce(new Error('directory unavailable'))
  const refreshing = store.get().refreshDevices()
  await entered.promise
  const newer = store.get().refreshDevices('force')
  release.resolve()
  await Promise.all([refreshing, newer])
  expect(store.get().favoriteWorkspaces.map(item => item.deviceId)).toEqual(['retained'])
  expect(store.get().recentWorkspaces.map(item => item.deviceId)).toEqual(['retained'])
  expect(await loadFavoriteWorkspaces()).toEqual(store.get().favoriteWorkspaces)
  expect(await loadRecentWorkspaces()).toEqual(store.get().recentWorkspaces)
  expect(store.get().lastConnectedDeviceId).toBeUndefined()
  expect(await loadLastConnectedDeviceId()).toBeUndefined()
})

it('keeps successfully persisted fields in sync and retries failed shortcut pruning', async () => {
  await seed('A', ['removed', 'retained'], 'removed', false)
  mocks.deviceDirectory.mockResolvedValue(directory(['removed', 'retained'].map(host)))
  const store = createStore()
  await store.get().bootstrap()
  mocks.deviceDirectory.mockResolvedValue(directory([host('retained')]))
  mocks.beforeWrite.mockImplementation(async (key: string) => {
    if (key.includes('favorite-workspaces')) throw new Error('storage unavailable')
  })
  await store.get().refreshDevices()
  expect(store.get().error).toBeTruthy()
  expect(store.get().devices.map(item => item.deviceId)).toEqual(['retained'])
  expect(store.get().favoriteWorkspaces.map(item => item.deviceId)).toEqual(['removed', 'retained'])
  expect(store.get().recentWorkspaces.map(item => item.deviceId)).toEqual(['retained'])
  expect(await loadFavoriteWorkspaces()).toEqual(store.get().favoriteWorkspaces)
  expect(await loadRecentWorkspaces()).toEqual(store.get().recentWorkspaces)
  expect(await loadLastConnectedDeviceId()).toBeUndefined()
  expect(store.get().lastConnectedDeviceId).toBeUndefined()
  mocks.beforeWrite.mockReset()
  await store.get().refreshDevices()
  await expectShortcuts(store, ['retained'])
  expect(store.get().error).toBeUndefined()
})

it('invalidates queued shortcut mutations before switching to a different account', async () => {
  await seed('A', ['removed', 'retained'], 'removed', false)
  mocks.deviceDirectory.mockResolvedValue(directory(['removed', 'retained'].map(host)))
  const store = createStore()
  await store.get().bootstrap()
  store.set({ selectedDevice: host('retained'), workspaces: [newWorkspace] })
  const entered = deferred(), release = deferred()
  mocks.beforeWrite.mockImplementation(async (key: string) => {
    if (key.includes('favorite-workspaces')) { entered.resolve(); await release.promise }
  })
  mocks.deviceDirectory.mockResolvedValueOnce(directory([host('retained')])).mockResolvedValue(directory([]))
  const refreshing = store.get().refreshDevices()
  await entered.promise
  const favorite = store.get().toggleFavoriteWorkspace(newWorkspace)
  const recent = store.runtime.rememberRecentWorkspace(newSession)
  mocks.signInWith.mockResolvedValue({ account: 'B', loginMethod: 'password' })
  const signingIn = store.get().configureServer(url, 'B', 'test-password')
  release.resolve()
  await Promise.all([refreshing, favorite, recent, signingIn])
  expect(await favorite).toBe(false)
  expect(store.get().account).toBe('B')
  await expectShortcuts(store, [])
  expect(mocks.beforeWrite.mock.calls.filter(([key, value]) =>
    String(key).includes('workspaces') && String(value).includes('new-workspace'))).toEqual([])
})

it('ignores an in-flight directory response after a successful explicit Host removal', async () => {
  const ids = ['removed', 'retained']
  await seed('A', ids, 'removed')
  mocks.deviceDirectory.mockResolvedValue(directory(ids.map(host)))
  const store = createStore()
  await store.get().bootstrap()
  const entered = deferred(), release = deferred()
  mocks.deviceDirectory.mockImplementationOnce(async () => {
    entered.resolve()
    await release.promise
    return directory(ids.map(host))
  }).mockResolvedValue(directory([host('retained')]))
  const refreshing = store.get().refreshDevices()
  await entered.promise
  expect(await store.get().forgetDevice('removed')).toBe(true)
  expect(mocks.removeAccountDevice).toHaveBeenCalledTimes(1)
  expect(mocks.removeAccountDevice).toHaveBeenCalledWith('removed')
  release.resolve()
  await refreshing
  expect(store.get().refreshing).toBe(false)
  expect(store.get().devices.map(item => item.deviceId)).toEqual(['retained'])
  expect((await loadTrustedHosts()).map(item => item.deviceId)).toEqual(['retained'])
  await expectShortcuts(store, ['retained'])

  store.set({ selectedDevice: host('removed'), workspaces: [newWorkspace] })
  expect(await store.get().toggleFavoriteWorkspace(newWorkspace)).toBe(false)
  await store.runtime.rememberRecentWorkspace(newSession)
  await expectShortcuts(store, ['retained'])

  // An automatic refresh must not reuse the pre-removal snapshot; a legitimately re-added Host is still shown unpinned.
  mocks.deviceDirectory.mockResolvedValue(directory(ids.map(host)))
  await store.get().refreshDevices('auto')
  expect(store.get().devices.find(item => item.deviceId === 'removed')?.trusted).toBe(false)
})

it('keeps an in-flight directory response when explicit Host removal fails', async () => {
  const ids = ['removed', 'retained']
  await seed('A', ids, 'removed')
  mocks.deviceDirectory.mockResolvedValue(directory(ids.map(host)))
  const store = createStore()
  await store.get().bootstrap()
  const entered = deferred(), release = deferred()
  mocks.deviceDirectory.mockImplementationOnce(async () => {
    entered.resolve()
    await release.promise
    return directory(ids.map(host))
  })
  const refreshing = store.get().refreshDevices()
  await entered.promise
  mocks.removeAccountDevice.mockRejectedValueOnce(new Error('remove failed'))
  expect(await store.get().forgetDevice('removed')).toBe(false)
  release.resolve()
  await refreshing
  expect(store.get().refreshing).toBe(false)
  expect(store.get().devices.map(item => item.deviceId)).toEqual(ids)
  await expectShortcuts(store, ids, 'removed')
})

it('removes deleted workspace shortcuts from memory, reports save failures and retries on refresh', async () => {
  await runScenarios([
    { name: 'favorite write fails', failures: ['favorite-workspaces'] },
    { name: 'recent write fails', failures: ['recent-workspaces'] },
    { name: 'both writes fail', failures: ['favorite-workspaces', 'recent-workspaces'] },
  ].map(({ name, failures }) => ({ name, run: async () => {
    const ids = ['removed', 'retained']
    await seed('A', ids, 'removed')
    mocks.deviceDirectory.mockResolvedValue(directory(ids.map(host)))
    const store = createStore()
    await store.get().bootstrap()
    const target = { ...newWorkspace, workspaceId: 'workspace-removed' }
    const workspaceDelete = vi.fn(async () => undefined)
    const proxy = { workspaceDelete }
    Object.assign(store.runtime.connection, { requireProxy: () => proxy })
    store.set({
      connection: { phase: 'connected', stats: { mode: 'Relay', connected: true } },
      selectedDevice: host('removed'), workspaces: [target, newWorkspace],
    })
    mocks.beforeWrite.mockImplementation(async (key: string) => {
      if (failures.some(field => key.includes(field))) throw new Error('storage unavailable')
    })
    expect(await store.get().workspaceDelete(target.workspaceId)).toBe(true)
    expect(store.get().workspaces.map(item => item.workspaceId)).toEqual([newWorkspace.workspaceId])
    expect(store.get().favoriteWorkspaces).toEqual([shortcut('retained')])
    expect(store.get().recentWorkspaces).toEqual([shortcut('retained')])
    expect(store.get().error).toBeTruthy()
    expect(await loadFavoriteWorkspaces()).toEqual((failures.includes('favorite-workspaces') ? ids : ['retained']).map(shortcut))
    expect(await loadRecentWorkspaces()).toEqual((failures.includes('recent-workspaces') ? ids : ['retained']).map(shortcut))

    // Repeated storage failure must not undo the local removal or suppress the error.
    await store.get().refreshDevices()
    expect(store.get().devices.map(item => item.deviceId)).toEqual(ids)
    expect(store.get().favoriteWorkspaces).toEqual([shortcut('retained')])
    expect(store.get().recentWorkspaces).toEqual([shortcut('retained')])
    expect(store.get().error).toBeTruthy()

    // Retrying during a normal directory refresh must not repeat the remote deletion.
    mocks.beforeWrite.mockReset()
    await store.get().refreshDevices()
    await expectShortcuts(store, ['retained'], 'removed')
    expect(store.get().error).toBeUndefined()
    expect(workspaceDelete).toHaveBeenCalledTimes(1)
    expect(workspaceDelete).toHaveBeenCalledWith(target.workspaceId)
    const restarted = createStore()
    await restarted.get().bootstrap()
    await expectShortcuts(restarted, ['retained'], 'removed')
  } })), prepare)
})

function setupWorkspaceDeletion(store: ReturnType<typeof createStore>, workspaces: WorkspaceView[], deviceId = 'retained') {
  const workspaceDelete = vi.fn(async (): Promise<void> => undefined)
  const proxy = { workspaceDelete }
  Object.assign(store.runtime.connection, { requireProxy: () => proxy })
  store.set({
    connection: { phase: 'connected', stats: { mode: 'Relay', connected: true } },
    selectedDevice: host(deviceId), workspaces,
  })
  return workspaceDelete
}

const recentOnly = { ...shortcut('retained'), key: 'recent-only', workspaceId: 'recent-only' }
const favoriteOnly = { ...shortcut('retained'), key: 'favorite-only', workspaceId: 'favorite-only' }
const recentTarget = { ...newWorkspace, workspaceId: recentOnly.workspaceId }
const favoriteTarget = { ...newWorkspace, workspaceId: favoriteOnly.workspaceId }

async function prepareTwoShortcutFailures() {
  await seed('A', ['retained'], 'retained')
  await saveFavoriteWorkspaces([favoriteOnly, shortcut('retained')])
  await saveRecentWorkspaces([recentOnly, shortcut('retained')])
  mocks.deviceDirectory.mockResolvedValue(directory([host('retained')]))
  const store = createStore()
  await store.get().bootstrap()
  const workspaceDelete = setupWorkspaceDeletion(store, [recentTarget, favoriteTarget, newWorkspace])
  mocks.beforeWrite.mockImplementation(async (key: string) => {
    if (key.includes('recent-workspaces')) throw new Error('recent storage failure')
  })
  expect(await store.get().workspaceDelete(recentTarget.workspaceId)).toBe(true)
  expect(store.get().error).toContain('recent storage failure')
  mocks.beforeWrite.mockImplementation(async (key: string) => {
    if (key.includes('favorite-workspaces')) throw new Error('favorite storage failure')
    if (key.includes('recent-workspaces')) throw new Error('recent storage failure')
  })
  expect(await store.get().workspaceDelete(favoriteTarget.workspaceId)).toBe(true)
  expect(store.get().error).toContain('favorite storage failure')
  expect(store.get().favoriteWorkspaces).toEqual([shortcut('retained')])
  expect(store.get().recentWorkspaces).toEqual([shortcut('retained')])
  return { store, workspaceDelete }
}

it('clears the actually displayed shortcut error regardless of failure order, but preserves unrelated errors', async () => {
  await runScenarios([false, true].map(preserve => ({ name: preserve ? 'unrelated error' : 'last displayed error', run: async () => {
    const { store, workspaceDelete } = await prepareTwoShortcutFailures()
    mocks.beforeWrite.mockReset()
    if (preserve) store.set({ error: 'unrelated action failure' })
    await store.get().refreshDevices()
    await expectShortcuts(store, ['retained'], 'retained')
    expect(store.get().error).toBe(preserve ? 'unrelated action failure' : undefined)
    expect(workspaceDelete).toHaveBeenCalledTimes(2)
  }})), prepare)
})

it('repairs pending deleted shortcut snapshots through ordinary favorite and recent writes', async () => {
  const { store, workspaceDelete } = await prepareTwoShortcutFailures()
  mocks.beforeWrite.mockReset()
  expect(await store.get().toggleFavoriteWorkspace(newWorkspace)).toBe(true)
  expect(await loadFavoriteWorkspaces()).toEqual(store.get().favoriteWorkspaces)
  expect(store.effects.needsShortcutCleanup('favorites')).toBe(false)
  expect(store.effects.needsShortcutCleanup('recent')).toBe(true)
  expect(store.get().error).toContain('favorite storage failure')
  await store.runtime.rememberRecentWorkspace(newSession)
  expect(await loadRecentWorkspaces()).toEqual(store.get().recentWorkspaces)
  expect(store.effects.needsShortcutCleanup('recent')).toBe(false)
  expect(store.get().error).toBeUndefined()
  const writes = mocks.beforeWrite.mock.calls.length
  await store.get().refreshDevices()
  expect(mocks.beforeWrite.mock.calls.length).toBe(writes)
  expect(workspaceDelete).toHaveBeenCalledTimes(2)
})

it('recovers a pending deletion through Host renaming without preserving dirty snapshots', async () => {
  const { store } = await prepareTwoShortcutFailures()
  mocks.beforeWrite.mockReset()
  mocks.renameAccountDevice.mockResolvedValue({ name: 'Renamed Host' })
  expect(await store.get().renameDevice('retained', 'Renamed Host')).toBe(true)
  expect(store.get().favoriteWorkspaces.map(item => item.deviceName)).toEqual(['Renamed Host'])
  expect(store.get().recentWorkspaces.map(item => item.deviceName)).toEqual(['Renamed Host'])
  expect(await loadFavoriteWorkspaces()).toEqual(store.get().favoriteWorkspaces)
  expect(await loadRecentWorkspaces()).toEqual(store.get().recentWorkspaces)
  expect(store.effects.needsShortcutCleanup('favorites')).toBe(false)
  expect(store.effects.needsShortcutCleanup('recent')).toBe(false)
})

it('does not carry deleted shortcuts into a different account when recovery is pending', async () => {
  const { store } = await prepareTwoShortcutFailures()
  mocks.beforeWrite.mockReset()
  mocks.signInWith.mockResolvedValue({ account: 'B', loginMethod: 'password' })
  mocks.deviceDirectory.mockResolvedValue(directory([]))
  expect(await store.get().configureServer(url, 'B', 'test-password')).toBe(true)
  expect(store.get().account).toBe('B')
  await expectShortcuts(store, [])
  expect(store.effects.needsShortcutCleanup('favorites')).toBe(false)
  expect(store.effects.needsShortcutCleanup('recent')).toBe(false)
  expect(store.get().error).toBeUndefined()
})

it('keeps a post-removal queued refresh, even if local cleanup fails', async () => {
  await runScenarios([
    { name: 'normal removal', fail: false },
    { name: 'local shortcut write fails once', fail: true },
  ].map(({ name, fail }) => ({ name, run: async () => {
    const ids = ['removed', 'retained']
    await seed('A', ids, 'removed')
    mocks.deviceDirectory.mockResolvedValue(directory(ids.map(host)))
    const store = createStore()
    await store.get().bootstrap()
    const entered = deferred(), release = deferred()
    mocks.removeAccountDevice.mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
      mocks.deviceDirectory.mockResolvedValue(directory([host('retained')]))
    })
    if (fail) {
      let failed = false
      mocks.beforeWrite.mockImplementation(async (key: string) => {
        if (!failed && key.includes('favorite-workspaces')) {
          failed = true
          throw new Error('storage unavailable')
        }
      })
    }
    const forgetting = store.get().forgetDevice('removed')
    await entered.promise
    const listCalls = mocks.deviceDirectory.mock.calls.length
    const queuedRefresh = store.get().refreshDevices()
    release.resolve()
    await Promise.all([forgetting, queuedRefresh])
    expect(mocks.removeAccountDevice).toHaveBeenCalledTimes(1)
    expect(mocks.deviceDirectory).toHaveBeenCalledTimes(listCalls + 1)
    expect(store.get().refreshing).toBe(false)
    expect(store.get().devices.map(item => item.deviceId)).toEqual(['retained'])
    await expectShortcuts(store, ['retained'])
  }})), prepare)
})

it('tracks a newly displayed retry error and clears it when ordinary writes recover', async () => {
  const { store } = await prepareTwoShortcutFailures()
  mocks.beforeWrite.mockImplementation(async (key: string) => {
    if (key.includes('favorite-workspaces')) throw new Error('refresh favorite failure')
    if (key.includes('recent-workspaces')) throw new Error('refresh recent failure')
  })
  await store.get().refreshDevices()
  expect(store.get().error).toContain('refresh favorite failure')

  mocks.beforeWrite.mockImplementation(async (key: string) => {
    if (key.includes('favorite-workspaces')) throw new Error('favorite retry failed again')
  })
  expect(await store.get().toggleFavoriteWorkspace(newWorkspace)).toBe(false)
  expect(store.get().error).toContain('favorite retry failed again')
  mocks.beforeWrite.mockReset()
  expect(await store.get().removeFavoriteWorkspace('retained', 'workspace-retained')).toBe(true)
  expect(store.get().favoriteWorkspaces).toEqual([])
  expect(store.effects.needsShortcutCleanup('favorites')).toBe(false)
  expect(store.effects.needsShortcutCleanup('recent')).toBe(true)
  await store.runtime.rememberRecentWorkspace(newSession)
  expect(store.effects.needsShortcutCleanup('recent')).toBe(false)
  expect(store.get().error).toBeUndefined()
  expect(await loadFavoriteWorkspaces()).toEqual([])
  expect(await loadRecentWorkspaces()).toEqual(store.get().recentWorkspaces)
})

it('repairs pending deleted shortcuts during an explicit Host removal', async () => {
  const { store } = await prepareTwoShortcutFailures()
  mocks.beforeWrite.mockReset()
  expect(await store.get().forgetDevice('retained')).toBe(true)
  await expectShortcuts(store, [])
  expect(store.get().devices).toEqual([])
  expect(store.effects.needsShortcutCleanup('recent')).toBe(false)
  expect(store.effects.needsShortcutCleanup('favorites')).toBe(false)
  expect(store.get().error).toBeUndefined()
  expect(mocks.removeAccountDevice).toHaveBeenCalledTimes(1)
})

it('publishes removal and keeps the new refresh even when local trust cleanup fails', async () => {
  await seed('A', ['removed', 'retained'], 'removed')
  mocks.deviceDirectory.mockResolvedValue(directory(['removed', 'retained'].map(host)))
  const store = createStore()
  await store.get().bootstrap()
  const oldEntered = deferred(), oldRelease = deferred()
  mocks.deviceDirectory.mockImplementationOnce(async () => {
    oldEntered.resolve()
    await oldRelease.promise
    return directory(['removed', 'retained'].map(host))
  })
  const oldRefresh = store.get().refreshDevices()
  await oldEntered.promise
  const removalEntered = deferred(), removalRelease = deferred()
  mocks.removeAccountDevice.mockImplementationOnce(async () => {
    removalEntered.resolve()
    await removalRelease.promise
    mocks.deviceDirectory.mockResolvedValue(directory([host('retained')]))
  })
  const forgetting = store.get().forgetDevice('removed')
  await removalEntered.promise
  const newRefresh = store.get().refreshDevices('force')
  const pinFailed = deferred(), refreshReleased = deferred()
  let pinFailure = true
  mocks.beforeWrite.mockImplementation(async (key: string) => {
    if (key.includes('trusted-hosts') && pinFailure) {
      pinFailure = false
      pinFailed.resolve()
      throw new Error('pin storage unavailable')
    }
    if (key.includes('trusted-hosts')) await refreshReleased.promise
  })
  removalRelease.resolve()
  await pinFailed.promise
  expect(await forgetting).toBe(true)
  expect(store.get().devices.map(item => item.deviceId)).toEqual(['retained'])
  expect(store.get().favoriteWorkspaces).toEqual([shortcut('retained')])
  expect(store.get().recentWorkspaces).toEqual([shortcut('retained')])
  expect(store.get().refreshing).toBe(true)
  oldRelease.resolve()
  await oldRefresh
  refreshReleased.resolve()
  await newRefresh
  expect(store.get().refreshing).toBe(false)
  expect(store.get().devices.map(item => item.deviceId)).toEqual(['retained'])
  expect((await loadTrustedHosts()).map(item => item.deviceId)).toEqual(['retained'])
  await expectShortcuts(store, ['retained'])
  expect(store.get().error).toBeUndefined()
  expect(mocks.removeAccountDevice).toHaveBeenCalledTimes(1)
})

it('does not cancel a refresh queued behind a removal that has not entered the account queue yet', async () => {
  await seed('A', ['removed', 'retained'], 'removed')
  mocks.deviceDirectory.mockResolvedValue(directory(['removed', 'retained'].map(host)))
  const store = createStore()
  await store.get().bootstrap()
  store.set({ selectedDevice: host('retained'), workspaces: [newWorkspace] })
  const entered = deferred(), release = deferred()
  mocks.beforeWrite.mockImplementationOnce(async (key: string) => {
    if (key.includes('favorite-workspaces')) {
      entered.resolve()
      await release.promise
    }
  })
  const favorite = store.get().toggleFavoriteWorkspace(newWorkspace)
  await entered.promise
  mocks.removeAccountDevice.mockImplementationOnce(async () => {
    mocks.deviceDirectory.mockResolvedValue(directory([host('retained')]))
  })
  const listCalls = mocks.deviceDirectory.mock.calls.length
  const forgetting = store.get().forgetDevice('removed')
  const queuedRefresh = store.get().refreshDevices()
  release.resolve()
  await Promise.all([favorite, forgetting, queuedRefresh])
  expect(mocks.removeAccountDevice).toHaveBeenCalledTimes(1)
  expect(mocks.deviceDirectory).toHaveBeenCalledTimes(listCalls + 1)
  expect(store.get().refreshing).toBe(false)
  expect(store.get().devices.map(item => item.deviceId)).toEqual(['retained'])
  expect(store.get().favoriteWorkspaces.map(item => item.workspaceId)).toEqual(['workspace-retained', newWorkspace.workspaceId])
  expect(await loadFavoriteWorkspaces()).toEqual(store.get().favoriteWorkspaces)
  expect(await loadRecentWorkspaces()).toEqual([shortcut('retained')])
})

it('records the actual failed rename shortcut retry and clears it after recovery', async () => {
  await runScenarios([false, true].map(ordinaryWrite => ({ name: ordinaryWrite ? 'ordinary write recovery' : 'directory recovery', run: async () => {
    const { store } = await prepareTwoShortcutFailures()
    mocks.renameAccountDevice.mockResolvedValue({ name: 'Renamed Host' })
    mocks.beforeWrite.mockImplementation(async (key: string) => {
      if (key.includes('recent-workspaces')) throw new Error('rename recent storage failure')
    })
    expect(await store.get().renameDevice('retained', 'Renamed Host')).toBe(false)
    expect(store.get().error).toContain('rename recent storage failure')
    expect(store.effects.needsShortcutCleanup('favorites')).toBe(false)
    expect(store.effects.needsShortcutCleanup('recent')).toBe(true)
    mocks.beforeWrite.mockReset()
    if (ordinaryWrite) await store.runtime.rememberRecentWorkspace(newSession)
    else await store.get().refreshDevices()
    expect(store.effects.needsShortcutCleanup('recent')).toBe(false)
    expect(store.get().error).toBeUndefined()
    expect(await loadRecentWorkspaces()).toEqual(store.get().recentWorkspaces)
  }})), prepare)
})

it('completes the already committed Host removal before a queued non-changing account operation', async () => {
  await runScenarios(['providers','failed-login'].map(kind => ({ name: kind, run: async () => {
    await seed('A', ['removed', 'retained'], 'removed')
    mocks.deviceDirectory.mockResolvedValue(directory(['removed', 'retained'].map(host)))
    const store = createStore()
    await store.get().bootstrap()
    const entered = deferred(), release = deferred()
    mocks.removeAccountDevice.mockImplementationOnce(async () => { entered.resolve(); await release.promise })
    const forgetting = store.get().forgetDevice('removed')
    await entered.promise
    mocks.signInWith.mockRejectedValueOnce(new Error('login failed'))
    const next = kind === 'providers' ? store.get().listQrProviders(url) : store.get().configureServer(url, 'B', 'test-password')
    release.resolve()
    expect(await forgetting).toBe(true)
    await next
    expect(store.get().busyAction).toBeUndefined()
    expect(store.get().account).toBe('A')
    expect(store.get().devices.map(item => item.deviceId)).toEqual(['retained'])
    expect((await loadTrustedHosts()).map(item => item.deviceId)).toEqual(['retained'])
    await expectShortcuts(store, ['retained'])
    // Read-only account queries must not forget an explicit revocation.
    await store.get().listQrProviders(url)
    expect(store.effects.allowsHost('removed')).toBe(false)
    expect(mocks.removeAccountDevice).toHaveBeenCalledTimes(1)
  }})), prepare)
})

it('clears its own busy state without sending a stale removal if account change begins during authentication', async () => {
  await seed('A', ['removed', 'retained'], 'removed')
  mocks.deviceDirectory.mockResolvedValue(directory(['removed', 'retained'].map(host)))
  const store = createStore()
  await store.get().bootstrap()
  const entered = deferred(), release = deferred()
  const authenticated = await mocks.authenticate()
  mocks.authenticate.mockImplementationOnce(async () => {
    entered.resolve()
    await release.promise
    return authenticated
  })
  const forgetting = store.get().forgetDevice('removed')
  await entered.promise
  const next = store.get().listQrProviders(url)
  release.resolve()
  expect(await forgetting).toBe(false)
  await next
  expect(mocks.removeAccountDevice).not.toHaveBeenCalled()
  expect(store.get().busyAction).toBeUndefined()
  await expectShortcuts(store, ['removed', 'retained'], 'removed')
})

it('returns success for confirmed removal despite local storage failure, without replaying the remote mutation', async () => {
  await seed('A', ['removed', 'retained'], 'removed')
  mocks.deviceDirectory.mockResolvedValue(directory(['removed', 'retained'].map(host)))
  const store = createStore()
  await store.get().bootstrap()
  mocks.removeAccountDevice.mockImplementationOnce(async () => {
    mocks.deviceDirectory.mockResolvedValue(directory([host('retained')]))
  })
  mocks.beforeWrite.mockImplementation(async (key: string) => {
    if (key.includes('favorite-workspaces')) throw new Error('local cleanup unavailable')
  })
  expect(await store.get().forgetDevice('removed')).toBe(true)
  expect(store.get().devices.map(item => item.deviceId)).toEqual(['retained'])
  expect(store.get().busyAction).toBeUndefined()
  expect(store.get().error).toContain('local cleanup unavailable')
  expect(store.get().favoriteWorkspaces).toEqual([shortcut('retained')])
  mocks.beforeWrite.mockReset()
  await store.get().refreshDevices()
  await expectShortcuts(store, ['retained'])
  expect(store.get().error).toBeUndefined()
  expect(mocks.removeAccountDevice).toHaveBeenCalledTimes(1)
})

it('finishes committed removal before a real account switch without leaking old shortcuts', async () => {
  await seed('A', ['removed', 'retained'], 'removed')
  mocks.deviceDirectory.mockResolvedValue(directory(['removed', 'retained'].map(host)))
  const store = createStore()
  await store.get().bootstrap()
  const entered = deferred(), release = deferred()
  mocks.removeAccountDevice.mockImplementationOnce(async () => { entered.resolve(); await release.promise })
  const forgetting = store.get().forgetDevice('removed')
  await entered.promise
  mocks.signInWith.mockResolvedValue({ account: 'B', loginMethod: 'password' })
  mocks.deviceDirectory.mockResolvedValue(directory([]))
  const signingIn = store.get().configureServer(url, 'B', 'test-password')
  release.resolve()
  expect(await forgetting).toBe(true)
  expect(await signingIn).toBe(true)
  expect(store.get().account).toBe('B')
  expect(store.get().busyAction).toBeUndefined()
  expect(store.get().devices).toEqual([])
  expect(await loadTrustedHosts()).toEqual([])
  await expectShortcuts(store, [])
  expect(mocks.removeAccountDevice).toHaveBeenCalledTimes(1)
})

it('clears a stale rename busy state after a queued read-only account operation', async () => {
  await seed('A', ['retained'], 'retained')
  mocks.deviceDirectory.mockResolvedValue(directory([host('retained')]))
  const store = createStore()
  await store.get().bootstrap()
  const entered = deferred(), release = deferred()
  mocks.renameAccountDevice.mockImplementationOnce(async () => {
    entered.resolve()
    await release.promise
    return { name: 'Delayed Name' }
  })
  const renaming = store.get().renameDevice('retained', 'Delayed Name')
  await entered.promise
  await store.get().listQrProviders(url)
  release.resolve()
  expect(await renaming).toBe(false)
  expect(store.get().busyAction).toBeUndefined()
  expect(store.get().devices[0]?.name).toBe('Test Host')
  await expectShortcuts(store, ['retained'], 'retained')
})

it('isolates failed Host trust or legacy preset cleanup, and retries even after the trust pin is gone', async () => {
  await runScenarios([
    { failure: 'trust', restart: false }, { failure: 'preset', restart: false }, { failure: 'preset', restart: true },
  ].map(({ failure, restart }) => ({
    name: restart ? 'preset after restart' : failure, run: async () => {
      const ids = ['removed', 'second', 'retained']
      await seed('A', ids, 'removed')
      const presetKey = 'dshremote.codex-permission-presets.v1'
      const byHost = Object.fromEntries(ids.map(id => [id, { thread: 'workspace-write' }]))
      mocks.keys.set(presetKey, JSON.stringify({ byHost }))
      mocks.deviceDirectory.mockResolvedValue(directory(ids.map(host)))
      const store = createStore()
      await store.get().bootstrap()
      mocks.deviceDirectory.mockResolvedValue(directory([], ['retained']))
      let failed = false
      mocks.beforeWrite.mockImplementation(async (key: string) => {
        if (!failed && key.includes(failure === 'trust' ? 'trusted-hosts' : 'codex-permission-presets')) {
          failed = true
          throw new Error('first Host cleanup unavailable')
        }
      })
      await store.get().refreshDevices()
      expect(failed).toBe(true)
      expect(store.get().error).toContain('first Host cleanup unavailable')
      expect((await loadTrustedHosts()).map(item => item.deviceId)).toEqual(failure === 'trust' ? ['removed', 'retained'] : ['retained'])
      expect(Object.keys(JSON.parse(mocks.keys.get(presetKey)!).byHost)).toEqual(failure === 'preset' ? ['removed', 'retained'] : ['retained'])
      await expectShortcuts(store, ['retained'])
      mocks.beforeWrite.mockReset()
      const retryStore = restart ? createStore() : store
      if (restart) await retryStore.get().bootstrap()
      else await retryStore.get().refreshDevices('auto')
      expect(retryStore.get().error).toBeUndefined()
      expect((await loadTrustedHosts()).map(item => item.deviceId)).toEqual(['retained'])
      expect(Object.keys(JSON.parse(mocks.keys.get(presetKey)!).byHost)).toEqual(['retained'])
      await expectShortcuts(retryStore, ['retained'])
    },
  })), prepare)
})

it('finishes a confirmed workspace shortcut cleanup queued before reauthentication without mutating the next account', async () => {
  await runScenarios(['A', 'B'].map(account => ({
    name: account === 'A' ? 'same account reauth' : 'different account',
    run: async () => {
      await seed('A', ['removed', 'retained'], 'retained')
      const ids = ['removed', 'retained']
      mocks.deviceDirectory.mockResolvedValue(directory(ids.map(host)))
      const store = createStore()
      await store.get().bootstrap()
      const target = { ...newWorkspace, workspaceId: 'workspace-removed' }
      const workspaceDelete = setupWorkspaceDeletion(store, [target], 'removed')
      const entered = deferred(), release = deferred()
      const blocking = store.effects.run(async () => { entered.resolve(); await release.promise })
      await entered.promise
      const deleting = store.get().workspaceDelete(target.workspaceId)
      await vi.waitFor(() => expect(store.get().workspaces).toEqual([]))
      const reauth = store.get().requireReauth('reauth')
      release.resolve()
      expect(await deleting).toBe(true)
      await Promise.all([blocking, reauth])
      expect(store.get().reauthRequired).toBe(true)
      await expectShortcuts(store, ['retained'], 'retained')
      mocks.signInWith.mockResolvedValue({ account, loginMethod: 'password' })
      if (account === 'B') {
        // A new account can have a shortcut with exactly the same device and workspace IDs.
        const fresh = { ...shortcut('removed'), title: 'New account workspace' }
        mocks.signInWith.mockImplementationOnce(async () => {
          await saveFavoriteWorkspaces([fresh])
          await saveRecentWorkspaces([fresh])
          store.set({ favoriteWorkspaces: [fresh], recentWorkspaces: [fresh] })
          return { account, loginMethod: 'password' }
        })
        mocks.deviceDirectory.mockResolvedValue(directory([host('removed')]))
        expect(await store.get().configureServer(url, account, 'test-password')).toBe(true)
        expect(store.get().favoriteWorkspaces).toEqual([fresh])
        expect(store.get().recentWorkspaces).toEqual([fresh])
        expect(await loadFavoriteWorkspaces()).toEqual([fresh])
        expect(await loadRecentWorkspaces()).toEqual([fresh])
      } else {
        expect(await store.get().configureServer(url, account, 'test-password')).toBe(true)
        await expectShortcuts(store, ['retained'], 'retained')
      }
      expect(workspaceDelete).toHaveBeenCalledTimes(1)
    },
  })), prepare)
})

it('checks the actual account owning the shortcuts if an earlier queued login publishes first', async () => {
  await runScenarios(['A', 'B'].map(account => ({
    name: account === 'A' ? 'same identity and account' : 'new account with matching IDs',
    run: async () => {
      await seed('A', ['removed', 'retained'], 'retained')
      mocks.deviceDirectory.mockResolvedValue(directory(['removed', 'retained'].map(host)))
      const store = createStore()
      await store.get().bootstrap()
      const target = { ...newWorkspace, workspaceId: 'workspace-removed' }
      const workspaceDelete = setupWorkspaceDeletion(store, [target], 'removed')
      const entered = deferred(), release = deferred(), confirmed = deferred()
      const blocking = store.effects.run(async () => { entered.resolve(); await release.promise })
      await entered.promise
      workspaceDelete.mockImplementationOnce(() => confirmed.promise)
      const deleting = store.get().workspaceDelete(target.workspaceId)
      expect(workspaceDelete).toHaveBeenCalledOnce()
      const fresh = { ...shortcut('removed'), title: 'New account workspace' }
      mocks.signInWith.mockImplementationOnce(async () => {
        if (account === 'B') {
          await saveFavoriteWorkspaces([fresh])
          await saveRecentWorkspaces([fresh])
          store.set({ favoriteWorkspaces: [fresh], recentWorkspaces: [fresh] })
        }
        return { account, loginMethod: 'password' }
      })
      const login = store.get().configureServer(url, account, 'test-password')
      confirmed.resolve()
      // Remote success has been handled, but both the login and local cleanup
      // still wait behind the gate. The login owns the earlier queue position.
      await vi.waitFor(() => expect(store.get().workspaces).toEqual([]))
      release.resolve()
      await blocking
      expect(await login).toBe(true)
      expect(await deleting).toBe(true)
      if (account === 'A') await expectShortcuts(store, ['retained'], 'retained')
      else {
        expect(store.get().favoriteWorkspaces).toEqual([fresh])
        expect(store.get().recentWorkspaces).toEqual([fresh])
        expect(await loadFavoriteWorkspaces()).toEqual([fresh])
        expect(await loadRecentWorkspaces()).toEqual([fresh])
      }
      expect(workspaceDelete).toHaveBeenCalledTimes(1)
    },
  })), prepare)
})

it('discovers orphan presets after a restart only from a successful complete membership snapshot', async () => {
  await seed('A', ['retained'], 'retained')
  const presetKey = 'dshremote.codex-permission-presets.v1'
  const presets = { orphan: { thread: 'workspace-write' }, retained: { thread: 'workspace-write' }, unavailable: { thread: 'workspace-write' } }
  mocks.keys.set(presetKey, JSON.stringify({ byHost: presets }))
  mocks.deviceDirectory.mockRejectedValue(new Error('directory unavailable'))
  const store = createStore()
  await store.get().bootstrap()
  expect(JSON.parse(mocks.keys.get(presetKey)!).byHost).toEqual(presets)
  expect(store.get().error).toContain('directory unavailable')
  mocks.deviceDirectory.mockResolvedValue(directory([host('retained')], ['unavailable']))
  await store.get().refreshDevices()
  expect(JSON.parse(mocks.keys.get(presetKey)!).byHost).toEqual({ retained: presets.retained, unavailable: presets.unavailable })
  await expectShortcuts(store, ['retained'], 'retained')
  expect(store.get().error).toBeUndefined()
})

it('isolates repeated preset write failures from the directory, other local lists and later retry', async () => {
  await seed('A', ['removed', 'second', 'retained'], 'removed')
  const presetKey = 'dshremote.codex-permission-presets.v1'
  const byHost = Object.fromEntries(['removed', 'second', 'retained'].map(id => [id, { thread: 'workspace-write' }]))
  mocks.keys.set(presetKey, JSON.stringify({ byHost }))
  mocks.deviceDirectory.mockResolvedValue(directory(['removed', 'second', 'retained'].map(host)))
  const store = createStore()
  await store.get().bootstrap()
  mocks.deviceDirectory.mockResolvedValue(directory([host('retained')]))
  mocks.beforeWrite.mockImplementation(async (key: string) => {
    if (key === presetKey) throw new Error('preset storage unavailable')
  })
  for (let attempt = 0; attempt < 2; attempt++) {
    await store.get().refreshDevices(attempt > 0 ? 'auto' : 'force')
    expect(store.get().devices.map(item => item.deviceId)).toEqual(['retained'])
    expect((await loadTrustedHosts()).map(item => item.deviceId)).toEqual(['retained'])
    expect(JSON.parse(mocks.keys.get(presetKey)!).byHost).toEqual(byHost)
    expect(store.get().error).toContain('preset storage unavailable')
    await expectShortcuts(store, ['retained'])
  }
  mocks.beforeWrite.mockReset()
  await store.get().refreshDevices('auto')
  expect(JSON.parse(mocks.keys.get(presetKey)!).byHost).toEqual({ retained: byHost.retained })
  expect(store.get().error).toBeUndefined()
})

it('retains ownership of confirmed workspace cleanup when reauth is first in the queue and login is later', async () => {
  await seed('A', ['removed', 'retained'], 'retained')
  mocks.deviceDirectory.mockResolvedValue(directory(['removed', 'retained'].map(host)))
  const store = createStore()
  await store.get().bootstrap()
  const target = { ...newWorkspace, workspaceId: 'workspace-removed' }
  const workspaceDelete = setupWorkspaceDeletion(store, [target], 'removed')
  const entered = deferred(), release = deferred(), confirmed = deferred()
  const blocking = store.effects.run(async () => { entered.resolve(); await release.promise })
  await entered.promise
  workspaceDelete.mockImplementationOnce(() => confirmed.promise)
  const deleting = store.get().workspaceDelete(target.workspaceId)
  expect(workspaceDelete).toHaveBeenCalledOnce()
  const reauth = store.get().requireReauth('reauth')
  confirmed.resolve()
  await vi.waitFor(() => expect(store.get().workspaces).toEqual([]))
  release.resolve()
  await Promise.all([blocking, reauth])
  expect(await deleting).toBe(true)
  expect(store.get().reauthRequired).toBe(true)
  mocks.signInWith.mockResolvedValue({ account: 'A', loginMethod: 'password' })
  expect(await store.get().configureServer(url, 'A', 'test-password')).toBe(true)
  await expectShortcuts(store, ['retained'], 'retained')
  expect(workspaceDelete).toHaveBeenCalledTimes(1)
})

it('does not mistake a different account’s later reauth or a switch back for the original shortcut owner', async () => {
  await runScenarios(['reauth', 'switch-back'].map(transition => ({
    name: transition, run: async () => {
      await seed('A', ['removed', 'retained'], 'retained')
      mocks.deviceDirectory.mockResolvedValue(directory(['removed', 'retained'].map(host)))
      const store = createStore()
      await store.get().bootstrap()
      const target = { ...newWorkspace, workspaceId: 'workspace-removed' }
      const workspaceDelete = setupWorkspaceDeletion(store, [target], 'removed')
      const entered = deferred(), release = deferred(), confirmed = deferred()
      const blocking = store.effects.run(async () => { entered.resolve(); await release.promise })
      await entered.promise
      workspaceDelete.mockImplementationOnce(() => confirmed.promise)
      const deleting = store.get().workspaceDelete(target.workspaceId)
      const fresh = { ...shortcut('removed'), title: 'New shortcut owner' }
      const login = async (account: string) => {
        await saveFavoriteWorkspaces([fresh])
        await saveRecentWorkspaces([fresh])
        store.set({ favoriteWorkspaces: [fresh], recentWorkspaces: [fresh] })
        return { account, loginMethod: 'password' }
      }
      mocks.signInWith.mockImplementationOnce(() => login('B')).mockImplementationOnce(() => login('A'))
      const first = store.get().configureServer(url, 'B', 'test-password')
      const second = transition === 'reauth'
        ? store.get().requireReauth('new owner reauth')
        : store.get().configureServer(url, 'A', 'test-password')
      confirmed.resolve()
      await vi.waitFor(() => expect(store.get().workspaces).toEqual([]))
      release.resolve()
      await Promise.all([blocking, first, second])
      expect(await deleting).toBe(true)
      expect(store.get().favoriteWorkspaces).toEqual([fresh])
      expect(store.get().recentWorkspaces).toEqual([fresh])
      expect(await loadFavoriteWorkspaces()).toEqual([fresh])
      expect(await loadRecentWorkspaces()).toEqual([fresh])
      expect(workspaceDelete).toHaveBeenCalledTimes(1)
    },
  })), prepare)
})

it('continues trust and shortcut cleanup if the independent legacy preset store cannot even be read', async () => {
  await seed('A', ['removed', 'retained'], 'removed')
  const presetKey = 'dshremote.codex-permission-presets.v1'
  const byHost = { removed: { thread: 'workspace-write' }, retained: { thread: 'workspace-write' } }
  mocks.keys.set(presetKey, JSON.stringify({ byHost }))
  mocks.deviceDirectory.mockResolvedValue(directory(['removed', 'retained'].map(host)))
  const store = createStore()
  await store.get().bootstrap()
  mocks.deviceDirectory.mockResolvedValue(directory([host('retained')]))
  mocks.beforeRead.mockImplementation(async (key: string) => {
    if (key === presetKey) throw new Error('preset read unavailable')
  })
  await store.get().refreshDevices()
  expect(store.get().error).toContain('preset read unavailable')
  expect((await loadTrustedHosts()).map(item => item.deviceId)).toEqual(['retained'])
  await expectShortcuts(store, ['retained'])
  expect(JSON.parse(mocks.keys.get(presetKey)!).byHost).toEqual(byHost)
  mocks.beforeRead.mockReset()
  await store.get().refreshDevices('auto')
  expect(store.get().error).toBeUndefined()
  expect(JSON.parse(mocks.keys.get(presetKey)!).byHost).toEqual({ retained: byHost.retained })
})

it('keeps legacy presets and shortcuts for authorized members with a mismatched identity descriptor', async () => {
  await seed('A', ['removed', 'retained'], 'retained')
  const presetKey = 'dshremote.codex-permission-presets.v1'
  const byHost = { removed: { thread: 'workspace-write' }, retained: { thread: 'workspace-write' } }
  mocks.keys.set(presetKey, JSON.stringify({ byHost }))
  mocks.deviceDirectory.mockResolvedValue(directory(['removed', 'retained'].map(host)))
  const store = createStore()
  await store.get().bootstrap()
  mocks.deviceDirectory.mockResolvedValue(directory([{ ...host('retained'), identityKey: 'changed-key' }]))
  await store.get().refreshDevices()
  expect(store.get().devices).toEqual([])
  expect(store.get().error).toBeTruthy()
  expect((await loadTrustedHosts()).map(item => item.deviceId)).toEqual(['retained'])
  expect(JSON.parse(mocks.keys.get(presetKey)!).byHost).toEqual({ retained: byHost.retained })
  await expectShortcuts(store, ['retained'], 'retained')
})
