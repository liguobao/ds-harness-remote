import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import type { AppState, StoreAccess } from '../src/state/store-state'
import type { AndroidRemoteRuntime } from '../src/services/remote-runtime'
import type { LoginChannelContext } from '../src/services/login'
import type { DeviceIdentity, RemoteSession, WorkspaceView } from '../src/types'

const mocks = vi.hoisted(() => ({
  authenticate: vi.fn(), reconcile: vi.fn(), createContext: vi.fn(), signInWith: vi.fn(), completeRedirect: vi.fn(),
  storage: Object.fromEntries([
    'loadTrustedHosts', 'loadCodexPermissionPresetHostIds', 'forgetHost', 'clearCodexPermissionPresets', 'clearDeviceCredentials',
    'saveServerConfig', 'saveMemberShortcutScopes', 'clearLocalData', 'loadOrCreateIdentity', 'createDeviceIdentity', 'saveLanguagePreference',
    'saveCompactHistory', 'saveThemePreference', 'saveChatAppearance', 'loadChatAppearance', 'saveActivityDockMode', 'loadActivityDockMode', 'saveQuickPromptActionMode', 'loadQuickPromptActionMode', 'saveBusySendMode', 'loadBusySendMode', 'saveStatusBarVisible', 'saveDefaultPermissionPreset', 'saveFavoriteWorkspaces',
    'saveHighContrast', 'loadHighContrast', 'saveHapticsEnabled',
    'saveRecentWorkspaces', 'loadCodexPermissionPresets', 'clearLastConnectedDeviceId',
  ].map(name => [name, vi.fn()])),
  createCodex: vi.fn(), loadCodex: vi.fn(), loadAgy: vi.fn(), loadPi: vi.fn(), loadOpencode: vi.fn(), loadClaude: vi.fn(), loadHermes: vi.fn(), loadKimi: vi.fn(), loadCopilot: vi.fn(),
}))
vi.mock('expo-haptics', () => ({ notificationAsync: vi.fn(), NotificationFeedbackType: { Success: 'success' } }))
vi.mock('../src/services/storage', () => mocks.storage)
vi.mock('../src/services/server-session', () => ({ serverSession: { authenticate: mocks.authenticate, clearCredentials: (clear: () => Promise<void>) => clear() } }))
vi.mock('../src/services/device-directory', () => ({ reconcileTrustedDevices: mocks.reconcile }))
vi.mock('../src/services/login', () => ({
  loginFlow: { createContext: mocks.createContext, signInWith: mocks.signInWith, completeRedirect: mocks.completeRedirect },
  passwordLoginChannel: { busyAction: 'login' },
  redirectLoginChannelFor: () => ({ completeBusyAction: 'server' }),
}))
vi.mock('../src/services/rpc-id', () => ({ createNativeRpcId: () => 'test-rpc' }))
vi.mock('../src/services/codex', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/codex')>(),
  createCodexWorkspace: mocks.createCodex, loadCodexCatalog: mocks.loadCodex,
}))
vi.mock('../src/services/acp-backends', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/acp-backends')>()
  return {
    ...actual,
    loadAcpBackendCatalog: (backend: Parameters<typeof actual.loadAcpBackendCatalog>[0], ...rest: unknown[]) => {
      const mock = ({
        antigravity: mocks.loadAgy,
        claude: mocks.loadClaude,
        pi: mocks.loadPi,
        hermes: mocks.loadHermes,
        kimi: mocks.loadKimi,
        copilot: mocks.loadCopilot,
        opencode: mocks.loadOpencode,
      } as Record<string, ((...args: unknown[]) => unknown) | undefined>)[backend]
      return mock ? mock(...rest) : actual.loadAcpBackendCatalog(backend, ...(rest as [never]))
    },
  }
})
import { RemoteServerApi } from '../src/services/api'
import { createAccountActions } from '../src/state/account-actions'
import { createWorkspaceActions } from '../src/state/workspace-actions'
import { initialData } from '../src/state/store-state'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const authError = () => Object.assign(new Error('old authorization'), { code: 'AUTH_INVALID' })
const workspace = (id: string, backend: WorkspaceView['backend'] = 'harness'): WorkspaceView => ({
  workspaceId: id, title: id, path: `/${id}`, backend, sessionIds: [], createdAt: '', updatedAt: '',
})
function storeFixture() {
  let state = {
    ...initialData(), config: { baseUrl: 'https://example.invalid', account: 'A' },
    identity: { deviceId: 'phone' }, languagePreference: 'system', themePreference: 'system',
    statusBarVisible: true, defaultPermissionPreset: 'default', disconnect: vi.fn(async () => undefined),
  } as unknown as AppState
  const access: StoreAccess = {
    get: () => state,
    set: partial => { state = { ...state, ...typeof partial === 'function' ? partial(state) : partial } },
  }
  return access
}
function accountFixture() {
  const store = storeFixture()
  store.set(createAccountActions(store))
  return store
}
function prepare() {
  vi.resetAllMocks()
  mocks.storage.loadTrustedHosts!.mockResolvedValue([])
  mocks.storage.loadCodexPermissionPresetHostIds!.mockResolvedValue([])
  mocks.storage.loadCodexPermissionPresets!.mockResolvedValue({})
  mocks.storage.loadOrCreateIdentity!.mockResolvedValue({ deviceId: 'new-phone' })
  mocks.authenticate.mockResolvedValue({ api: { removeSelf: vi.fn() } })
  mocks.reconcile.mockResolvedValue({ devices: [], memberDeviceIds: [], missingTrustedDeviceIds: [] })
  mocks.createContext.mockResolvedValue({ baseUrl: 'https://example.invalid' })
  mocks.signInWith.mockResolvedValue({ account: 'B', loginMethod: 'password' })
}
beforeEach(prepare)
afterEach(() => vi.restoreAllMocks())

describe('account directory operation isolation', () => {
  it('keeps valid phone credentials after a rejected Host rename and only sends it once', async () => {
    const store = accountFixture()
    const renameAccountDevice = vi.fn().mockRejectedValue(Object.assign(new Error('denied'), { code: 'DEVICE_OWNERSHIP_REQUIRED' }))
    mocks.authenticate.mockResolvedValue({ api: { renameAccountDevice } })
    expect(await store.get().renameDevice('host', 'office')).toBe(false)
    expect(renameAccountDevice).toHaveBeenCalledTimes(1)
    expect(store.get().busyAction).toBeUndefined()
    expect(store.get().error).toBeTruthy()
    expect(mocks.storage.clearDeviceCredentials).not.toHaveBeenCalled()
    expect(store.get().disconnect).not.toHaveBeenCalled()
    mocks.authenticate.mockRejectedValue(authError())
    expect(await store.get().renameDevice('host', 'office')).toBe(false)
    expect(store.get().reauthRequired).toBe(true)
    expect(mocks.storage.clearDeviceCredentials).toHaveBeenCalledTimes(1)
    expect(renameAccountDevice).toHaveBeenCalledTimes(1)
  })
  it('uses the persisted replacement identity when refreshing devices after sign-in', async () => {
    const baseUrl = 'https://example.invalid'
    const token = 'account-jwt-token-123456'
    const nextIdentity: DeviceIdentity = {
      deviceId: 'replacement-phone', name: 'iPhone', platform: 'ios', publicKey: 'public', privateKey: 'private',
    }
    await runScenarios([
      { name: 'password', login: (state: AppState) => state.configureServer(baseUrl, 'B', 'password') },
      { name: 'browser OAuth', login: (state: AppState) => state.completeOAuth(token) },
      { name: 'QR OAuth', login: (state: AppState) => state.completeQrLogin(baseUrl, token, 'oauth') },
    ].map(({ name, login }) => ({ name, run: async () => {
      const store = accountFixture()
      store.set({ pendingOAuthBaseUrl: baseUrl, pendingOAuthLoginMethod: 'oauth' })
      mocks.storage.createDeviceIdentity!.mockResolvedValue(nextIdentity)
      mocks.createContext.mockImplementation(async (url, identity, recoverIdentity) => ({ baseUrl: url, identity, recoverIdentity }))
      const completeSignIn = async (context: LoginChannelContext) => {
        expect(context.identity).toBe(store.get().identity)
        const replacement = await context.recoverIdentity?.()
        expect(store.get().identity).toBe(replacement)
        return { account: 'B', loginMethod: name === 'password' ? 'password' : 'oauth' }
      }
      mocks.signInWith.mockImplementationOnce((_channel, context) => completeSignIn(context))
      mocks.completeRedirect.mockImplementationOnce((_channel, context) => completeSignIn(context))
      await expect(login(store.get())).resolves.toBe(true)
      expect(store.get().account).toBe('B')
      expect(mocks.storage.createDeviceIdentity).toHaveBeenCalledOnce()
      expect(mocks.authenticate).toHaveBeenCalledWith(baseUrl, nextIdentity)
      expect(mocks.storage.clearLocalData).not.toHaveBeenCalled()
    } })), prepare)
  })

  it('saves a validated server and isolates old credentials while rejecting failed switches', async () => {
    await runScenarios(['new-server', 'same-server', 'unavailable', 'invalid'].map(name => ({
      name,
      run: async () => {
        prepare()
        const health = vi.spyOn(RemoteServerApi.prototype, 'health').mockResolvedValue(undefined)
        if (name === 'unavailable') health.mockRejectedValue(new Error('unavailable'))
        const store = accountFixture()
        const previous = store.get().config
        store.set({ pendingOAuthBaseUrl: previous!.baseUrl, pendingOAuthLoginMethod: 'google-oauth' })
        mocks.storage.loadTrustedHosts!.mockResolvedValue([{ deviceId: 'old-host' }])
        const target = name === 'same-server' ? previous!.baseUrl : name === 'invalid' ? 'http://public.example.com' : 'https://new.example.com/'
        const saved = await store.get().selectServer(target)
        if (name === 'new-server') {
          expect(saved).toBe('https://new.example.com')
          expect(mocks.storage.saveServerConfig).toHaveBeenCalledWith({ baseUrl: saved })
          expect(store.get().disconnect).toHaveBeenCalledOnce()
          expect(mocks.storage.clearDeviceCredentials).toHaveBeenCalledOnce()
          expect(mocks.storage.forgetHost).toHaveBeenCalledWith('old-host')
          expect(mocks.storage.clearCodexPermissionPresets).toHaveBeenCalledWith('old-host')
          expect(store.get()).toMatchObject({ config: { baseUrl: saved }, reauthRequired: true, devices: [] })
          expect(store.get().pendingOAuthBaseUrl).toBeUndefined()
          expect(store.get().pendingOAuthLoginMethod).toBeUndefined()
          expect(store.get().account).toBeUndefined()
        } else {
          expect(saved).toBe(name === 'same-server' ? previous!.baseUrl : undefined)
          expect(store.get().config).toBe(previous)
          expect(store.get().disconnect).not.toHaveBeenCalled()
          expect(mocks.storage.clearDeviceCredentials).not.toHaveBeenCalled()
          expect(mocks.storage.saveServerConfig).not.toHaveBeenCalled()
        }
        health.mockRestore()
      },
    })))
  })

  it('ignores old directory success and authentication failures after account or identity replacement', async () => {
    await runScenarios(['config', 'identity'].flatMap(change => ['success', 'auth-error', 'network-error'].map(outcome => ({
      name: `${change}/${outcome}`,
      run: async () => {
        const store = accountFixture()
        const response = deferred<any>()
        mocks.reconcile.mockReturnValueOnce(response.promise)
        const pending = store.get().refreshDevices()
        await vi.waitFor(() => expect(mocks.reconcile).toHaveBeenCalledOnce())
        store.set({ [change]: change === 'config' ? { baseUrl: 'https://new.invalid', account: 'B' } : { deviceId: 'replacement' } } as Partial<AppState>)
        store.set({ devices: [{ deviceId: 'B' }] as AppState['devices'], error: 'new error', refreshing: true, busyAction: 'new action' })
        const expected = store.get()
        if (outcome === 'success') response.resolve({ devices: [{ deviceId: 'A' }], memberDeviceIds: ['A'], missingTrustedDeviceIds: ['B'] })
        else response.reject(outcome === 'auth-error' ? authError() : new Error('old network failure'))
        await pending
        expect(store.get()).toEqual(expected)
        expect(mocks.storage.forgetHost).not.toHaveBeenCalled()
        expect(mocks.storage.clearCodexPermissionPresets).not.toHaveBeenCalled()
        expect(mocks.storage.clearDeviceCredentials).not.toHaveBeenCalled()
        expect(store.get().disconnect).not.toHaveBeenCalled()
      },
    }))), prepare)
  })

  it('limits early dials to matching credentials and terminates only explicit directory denials', async () => {
    await runScenarios(['revoked', 'changed', 'expired', 'timeout', 'offline', 'wrong-account'].map(outcome => ({ name: outcome, run: async () => {
      const store = accountFixture()
      const host = { deviceId: 'last', membershipId: 'member', identityKey: 'pin', trusted: true, online: false,
        name: 'Host', platform: 'linux' }
      mocks.storage.loadTrustedHosts!.mockResolvedValue([host])
      mocks.authenticate.mockResolvedValue({ api: {}, credentials: { deviceId: 'phone', serverUrl: 'https://example.invalid',
        account: outcome === 'wrong-account' ? 'B' : 'A' } })
      const gate = deferred<any>()
      mocks.reconcile.mockReturnValueOnce(gate.promise)
      const pending = store.get().refreshDevices('startup')
      await vi.waitFor(() => expect(mocks.reconcile).toHaveBeenCalledOnce())
      expect(store.get().startupPins).toEqual(outcome === 'wrong-account' ? undefined : [host])
      if (outcome !== 'wrong-account') store.set({ selectedDevice: host })
      if (outcome === 'timeout') gate.reject(new Error('timeout'))
      else gate.resolve({ devices: outcome === 'offline' ? [host] : [],
        memberDeviceIds: outcome === 'revoked' ? [] : ['last'],
        missingTrustedDeviceIds: outcome === 'revoked' ? ['last'] : [],
        keyMismatchDeviceIds: outcome === 'changed' ? ['last'] : [],
        unavailableDeviceIds: outcome === 'expired' ? ['last'] : [] })
      await pending
      expect(store.get().disconnect).toHaveBeenCalledTimes(['revoked', 'changed', 'expired'].includes(outcome) ? 1 : 0)
      expect(mocks.storage.forgetHost).toHaveBeenCalledTimes(outcome === 'revoked' ? 1 : 0)
    } })), prepare)
  })

  it('shares active directory work and reuses only successful recent automatic reads', async () => {
    const store = accountFixture()
    const clock = vi.spyOn(performance, 'now').mockReturnValue(100)
    const first = store.get().refreshDevices()
    await Promise.all([first, store.get().refreshDevices('auto'), store.get().refreshDevices()])
    expect(mocks.authenticate).toHaveBeenCalledOnce()
    await store.get().refreshDevices('auto')
    expect(mocks.reconcile).toHaveBeenCalledOnce()
    clock.mockReturnValue(3100)
    await store.get().refreshDevices('auto')
    expect(mocks.reconcile).toHaveBeenCalledTimes(2)
    mocks.reconcile.mockRejectedValueOnce(new Error('timeout'))
    await store.get().refreshDevices('force')
    await store.get().refreshDevices('auto')
    expect(mocks.reconcile).toHaveBeenCalledTimes(4)
    store.set({ config: { ...store.get().config!, account: 'other' } })
    await store.get().refreshDevices('auto')
    expect(mocks.reconcile).toHaveBeenCalledTimes(5)
  })

  it('lets only the newest directory refresh publish or trigger reauthorization', async () => {
    await runScenarios(['success', 'auth-error'].map(outcome => ({ name: outcome, run: async () => {
      const store = accountFixture()
      const old = deferred<any>()
      mocks.reconcile.mockReturnValueOnce(old.promise)
      const pending = store.get().refreshDevices()
      await vi.waitFor(() => expect(mocks.reconcile).toHaveBeenCalledOnce())
      mocks.reconcile.mockResolvedValueOnce({ devices: [{ deviceId: 'latest' }], memberDeviceIds: ['latest'], missingTrustedDeviceIds: [] })
      await store.get().refreshDevices('force')
      if (outcome === 'success') old.resolve({ devices: [], memberDeviceIds: [], missingTrustedDeviceIds: ['latest'] })
      else old.reject(authError())
      await pending
      expect(store.get().devices).toEqual([{ deviceId: 'latest' }])
      expect(store.get().refreshing).toBe(false)
      expect(store.get().reauthRequired).toBe(false)
      expect(mocks.storage.forgetHost).not.toHaveBeenCalled()
    } })), prepare)
  })

  it('invalidates refresh immediately and drains credential writes or cleanup before account transitions', async () => {
    await runScenarios(['authenticate', 'cleanup'].flatMap(stage => ['login', 'sign-out', 'reset', 'reauth'].map(transition => ({
      name: `${stage}/${transition}`,
      run: async () => {
        const store = accountFixture()
        if (transition === 'sign-out' || transition === 'reset') store.set({ busySendMode: 'steer', hapticsEnabled: false })
        const gate = deferred<any>()
        if (stage === 'authenticate') mocks.authenticate.mockReturnValueOnce(gate.promise)
        else {
          mocks.reconcile.mockResolvedValueOnce({ devices: [{ deviceId: 'old' }], memberDeviceIds: ['old'], missingTrustedDeviceIds: ['removed-1', 'removed-2'] })
          mocks.storage.forgetHost!.mockReturnValueOnce(gate.promise)
        }
        const refreshing = store.get().refreshDevices()
        await vi.waitFor(() => expect(stage === 'authenticate' ? mocks.authenticate : mocks.storage.forgetHost).toHaveBeenCalledOnce())
        const changing = transition === 'login' ? store.get().configureServer('https://example.invalid', 'B', 'password')
          : transition === 'sign-out' ? store.get().signOut()
            : transition === 'reset' ? store.get().resetLocalData() : store.get().requireReauth('reauth')
        expect(store.get().refreshing).toBe(false)
        await Promise.resolve()
        expect(mocks.signInWith).not.toHaveBeenCalled()
        expect(mocks.storage.clearLocalData).not.toHaveBeenCalled()
        expect(mocks.storage.clearDeviceCredentials).not.toHaveBeenCalled()
        gate.resolve({ api: {} })
        await Promise.all([refreshing, changing])
        expect(mocks.storage.clearCodexPermissionPresets).not.toHaveBeenCalled()
        expect(mocks.storage.forgetHost).toHaveBeenCalledTimes(stage === 'cleanup' ? 1 : 0)
        expect(store.get().devices).toEqual([])
        expect(store.get().account).toBe(transition === 'login' ? 'B' : undefined)
        expect(store.get().reauthRequired).toBe(transition === 'reauth')
        if (transition === 'sign-out') {
          expect(mocks.storage.saveHapticsEnabled).toHaveBeenCalledWith(false)
          expect(store.get().hapticsEnabled).toBe(false)
          expect(mocks.storage.saveBusySendMode).toHaveBeenCalledWith('steer')
          expect(store.get().busySendMode).toBe('steer')
        } else if (transition === 'reset') {
          expect(store.get().hapticsEnabled).toBe(true)
          expect(store.get().busySendMode).toBe('queue')
        }
      },
    }))), prepare)
  })

  it('drains started shortcut cleanup before sign-out without publishing or starting further stale writes', async () => {
    const store = accountFixture()
    const shortcut = {
      deviceId: 'removed', deviceName: 'Host', key: 'workspace', workspaceId: 'workspace',
      backend: 'harness', title: 'Workspace', path: '/workspace', addedAt: 1,
    }
    store.set({ favoriteWorkspaces: [shortcut], recentWorkspaces: [shortcut], lastConnectedDeviceId: 'removed' })
    const gate = deferred<void>()
    mocks.storage.saveFavoriteWorkspaces!.mockReturnValueOnce(gate.promise)
    const refreshing = store.get().refreshDevices()
    await vi.waitFor(() => expect(mocks.storage.saveFavoriteWorkspaces).toHaveBeenCalledWith([]))
    const signingOut = store.get().signOut()
    expect(mocks.storage.clearLocalData).not.toHaveBeenCalled()
    gate.resolve(undefined)
    await Promise.all([refreshing, signingOut])
    expect(mocks.storage.saveRecentWorkspaces).not.toHaveBeenCalled()
    expect(mocks.storage.clearLastConnectedDeviceId).not.toHaveBeenCalled()
    expect(mocks.storage.clearLocalData).toHaveBeenCalledOnce()
    expect(store.get()).toMatchObject({ favoriteWorkspaces: [], recentWorkspaces: [], lastConnectedDeviceId: undefined })
  })

  it('still removes every revoked pin sequentially and handles current authorization failures', async () => {
    await runScenarios(['cleanup', 'auth-error', 'key-mismatch', 'directory-failed', 'preserve-unrelated-error'].map(name => ({ name, run: async () => {
      const store = accountFixture()
      if (name === 'auth-error') mocks.reconcile.mockRejectedValueOnce(authError())
      else if (name === 'key-mismatch') mocks.reconcile.mockResolvedValueOnce({ devices: [], memberDeviceIds: ['host-1'], missingTrustedDeviceIds: [], keyMismatchDeviceIds: ['host-1'] })
      else if (name === 'directory-failed') {
        store.set({ devices: [{ deviceId: 'host-1' }] as AppState['devices'] })
        mocks.reconcile.mockRejectedValueOnce(new Error('directory unavailable'))
      }
      else if (name === 'preserve-unrelated-error') {
        store.set({ error: 'unrelated session error' })
        mocks.reconcile.mockResolvedValueOnce({ devices: [{ deviceId: 'valid' }], memberDeviceIds: ['valid'], missingTrustedDeviceIds: [] })
      }
      else mocks.reconcile.mockResolvedValueOnce({ devices: [{ deviceId: 'valid' }], memberDeviceIds: ['valid'], missingTrustedDeviceIds: ['one', 'two'] })
      await store.get().refreshDevices()
      expect(store.get().refreshing).toBe(false)
      if (name === 'auth-error') {
        expect(store.get().reauthRequired).toBe(true)
        expect(mocks.storage.clearDeviceCredentials).toHaveBeenCalledOnce()
        expect(store.get().disconnect).toHaveBeenCalledOnce()
      } else if (name === 'key-mismatch') {
        expect(store.get().devices).toEqual([])
        expect(store.get().error).toBeTruthy()
        mocks.reconcile.mockResolvedValueOnce({ devices: [{ deviceId: 'host-1' }], memberDeviceIds: ['host-1'], missingTrustedDeviceIds: [] })
        await store.get().refreshDevices()
        expect(store.get().error).toBeUndefined()
      } else if (name === 'directory-failed') {
        expect(store.get().devices).toEqual([{ deviceId: 'host-1' }])
        expect(mocks.storage.forgetHost).not.toHaveBeenCalled()
        expect(store.get().error).toBeTruthy()
      } else if (name === 'preserve-unrelated-error') {
        expect(store.get().devices).toEqual([{ deviceId: 'valid' }])
        expect(store.get().error).toBe('unrelated session error')
      } else {
        expect(store.get().devices).toEqual([{ deviceId: 'valid' }])
        expect(store.get().error).toBeUndefined()
        expect(mocks.storage.forgetHost!.mock.calls).toEqual([['one'], ['two']])
        expect(mocks.storage.clearCodexPermissionPresets!.mock.calls).toEqual([['one'], ['two']])
        expect(mocks.storage.clearCodexPermissionPresets!.mock.invocationCallOrder[0]).toBeLessThan(mocks.storage.forgetHost!.mock.invocationCallOrder[1]!)
      }
    } })), prepare)
  })
})

function workspaceFixture() {
  const store = storeFixture()
  let generation = 1
  let backend: object = {}
  const proxy = {
    workspaceCreate: vi.fn(), workspaceRename: vi.fn(), workspaceDelete: vi.fn(), workspaceInsertBefore: vi.fn(),
    workspaceList: vi.fn(async () => ({ items: [], archivedSessionIds: [] })), sessionList: vi.fn(async () => []), hostListDirectory: vi.fn(),
  }
  const runtime = {
    refreshBackends: vi.fn(), requireProxy: () => backend === proxy ? proxy : backend,
    hasCodex: () => false, hasCursor: () => true, hasAntigravity: () => true, hasPi: () => true, hasOpencode: () => true, hasClaude: () => true, hasHermes: () => true, hasKimi: () => true, hasCopilot: () => true,
    requireCodex: () => backend, requireAntigravity: () => backend, requirePi: () => backend, requireOpencode: () => backend, requireClaude: () => backend, requireHermes: () => backend, requireKimi: () => backend, requireCopilot: () => backend,
  }
  backend = proxy
  const close = vi.fn(async () => undefined)
  store.set({ connection: { phase: 'connected', stats: { mode: 'Relay', connected: true } },
    selectedDevice: { deviceId: 'host-A' } as AppState['selectedDevice'], workspaces: [workspace('existing')] })
  store.set(createWorkspaceActions({ ...store, connection: runtime as unknown as AndroidRemoteRuntime,
    getConnectionGeneration: () => generation, closeActiveCursorStream: close }))
  return { ...store, proxy, close, switchHost: () => { ++generation }, replaceBackend: () => { backend = {} } }
}
const backendCases = ['harness', 'codex', 'antigravity', 'pi', 'opencode'] as const
function createRequest(fixture: ReturnType<typeof workspaceFixture>, backend: typeof backendCases[number]) {
  return backend === 'harness' ? fixture.proxy.workspaceCreate : backend === 'codex' ? mocks.createCodex
    : backend === 'antigravity' ? mocks.loadAgy : backend === 'pi' ? mocks.loadPi : mocks.loadOpencode
}
function createResponse(backend: typeof backendCases[number], id: string) {
  const value = workspace(id, backend)
  return backend === 'harness' ? { workspace: value } : backend === 'codex' ? value : { workspaces: [value], sessions: [] }
}

describe('workspace operation isolation', () => {
  it('loads only the requested backend and keeps other catalogs and failures isolated', async () => {
    const loaders = { codex: mocks.loadCodex, antigravity: mocks.loadAgy, pi: mocks.loadPi, opencode: mocks.loadOpencode, claude: mocks.loadClaude, hermes: mocks.loadHermes, kimi: mocks.loadKimi, copilot: mocks.loadCopilot }
    await runScenarios((['harness', 'codex', 'cursor', 'antigravity', 'pi', 'opencode', 'claude', 'hermes', 'kimi', 'copilot'] as const).flatMap(backend =>
      ['success', 'error'].map(outcome => ({ name: `${backend}/${outcome}`, run: async () => {
        const fixture = workspaceFixture()
        const other = workspace('other', backend === 'codex' ? 'harness' : 'codex')
        fixture.set({ workspaces: [other], error: 'unrelated error' })
        const loader = backend === 'harness' ? fixture.proxy.workspaceList : backend === 'cursor' ? undefined : loaders[backend]
        if (outcome === 'error') loader?.mockRejectedValueOnce(new Error('category unavailable'))
        else loader?.mockResolvedValueOnce(backend === 'harness'
          ? { items: [workspace('loaded')], archivedSessionIds: [] }
          : { workspaces: [workspace('loaded', backend)], sessions: [] })
        await fixture.get().refreshWorkspaces(backend)
        expect(fixture.proxy.workspaceList).toHaveBeenCalledTimes(backend === 'harness' ? 1 : 0)
        for (const [name, load] of Object.entries(loaders)) expect(load).toHaveBeenCalledTimes(backend === name ? 1 : 0)
        expect(fixture.get().workspaces).toContainEqual(other)
        expect(fixture.get().error).toBe('unrelated error')
        if (outcome === 'success' && backend !== 'harness' && backend !== 'codex' && backend !== 'cursor') {
          const flag = { antigravity: 'antigravityAvailable', pi: 'piAvailable', opencode: 'opencodeAvailable',
            claude: 'claudeAvailable', hermes: 'hermesAvailable', kimi: 'kimiAvailable', copilot: 'copilotAvailable' }[backend]
          expect(fixture.get()[flag as 'hermesAvailable']).toBe(true)
        }
        expect(fixture.get().workspaceCatalog).toEqual({ backend, loading: false,
          ...(outcome === 'error' && backend !== 'cursor' ? { error: 'category unavailable' } : {}) })
      } }))), prepare)
  })

  it('keeps the Codex catalog refresh across thread restoration but not a new mutation', async () => {
    const opening = 'session:codex:restored'
    await runScenarios([
      { name: 'open starts', before: undefined, after: opening, applied: true },
      { name: 'open finishes', before: opening, after: undefined, applied: true },
      { name: 'send starts', before: opening, after: 'send-message', applied: false },
    ].map(({ name, before, after, applied }) => ({ name, run: async () => {
      const fixture = workspaceFixture()
      fixture.set({ busyAction: before })
      const response = deferred<{ workspaces: WorkspaceView[]; sessions: never[] }>()
      mocks.loadCodex.mockReturnValueOnce(response.promise)
      const refresh = fixture.get().refreshWorkspaces('codex')
      await vi.waitFor(() => expect(mocks.loadCodex).toHaveBeenCalledOnce())
      fixture.set({ busyAction: after })
      response.resolve({ workspaces: [workspace('fresh', 'codex')], sessions: [] })
      await refresh
      expect(fixture.get().workspaces.some(item => item.workspaceId === 'fresh')).toBe(applied)
      expect(fixture.get().busyAction).toBe(after)
    } })), prepare)
  })

  it('ignores catalog results and failures after another category opens', async () => {
    await runScenarios(['success', 'error'].map(outcome => ({ name: outcome, run: async () => {
      const fixture = workspaceFixture()
      const old = deferred<any>()
      mocks.loadOpencode.mockReturnValueOnce(old.promise)
      const pending = fixture.get().refreshWorkspaces('opencode')
      await vi.waitFor(() => expect(mocks.loadOpencode).toHaveBeenCalledOnce())
      mocks.loadCodex.mockResolvedValueOnce({ workspaces: [workspace('selected', 'codex')], sessions: [] })
      await fixture.get().refreshWorkspaces('codex')
      const expected = fixture.get()
      if (outcome === 'success') old.resolve({ workspaces: [workspace('retired', 'opencode')], sessions: [] })
      else old.reject(new Error('retired category failure'))
      await pending
      expect(fixture.get()).toEqual(expected)
      expect(fixture.get().workspaceCatalog).toEqual({ backend: 'codex', loading: false })
    } })), prepare)
  })

  it('rejects stale creation success/errors for every asynchronous backend and preserves successor state', async () => {
    await runScenarios(backendCases.flatMap(backend => ['host', 'backend', 'account', 'new-operation', 'busy', 'offline'].flatMap(change => ['success', 'error'].map(outcome => ({
      name: `${backend}/${change}/${outcome}`, run: async () => {
        const fixture = workspaceFixture()
        const response = deferred<any>()
        const request = createRequest(fixture, backend).mockReturnValueOnce(response.promise)
        const pending = fixture.get().workspaceCreate('/old', backend)
        expect(request).toHaveBeenCalledOnce()
        if (change === 'host') fixture.switchHost()
        if (change === 'backend') fixture.replaceBackend()
        if (change === 'account') fixture.set({ config: { baseUrl: 'https://other.invalid' } })
        if (change === 'offline') fixture.set({ connection: { phase: 'offline', stats: { mode: 'Disconnected', connected: false } } })
        let successor: Promise<unknown> | undefined
        const next = deferred<any>()
        if (change === 'new-operation') {
          request.mockReturnValueOnce(next.promise)
          successor = fixture.get().workspaceCreate('/new', backend)
        } else if (change === 'busy') fixture.set({ busyAction: 'new operation' })
        fixture.set({ workspaces: [workspace('new')], error: 'new error' })
        const expected = fixture.get()
        if (outcome === 'success') response.resolve(createResponse(backend, 'old'))
        else response.reject(new Error('old failure'))
        expect(await pending).toBeUndefined()
        expect(fixture.get()).toEqual(expected)
        if (successor) {
          next.resolve(createResponse(backend, 'new'))
          expect(await successor).toBeDefined()
          expect(fixture.get().busyAction).toBeUndefined()
        }
      },
    })))), prepare)
  })

  it('retains normal creation and current error handling for all backends', async () => {
    await runScenarios(backendCases.flatMap(backend => ['success', 'error'].map(outcome => ({ name: `${backend}/${outcome}`, run: async () => {
      const fixture = workspaceFixture()
      const request = createRequest(fixture, backend)
      if (outcome === 'success') request.mockResolvedValueOnce(createResponse(backend, 'created'))
      else request.mockRejectedValueOnce(new Error('current failure'))
      const result = await fixture.get().workspaceCreate('/created', backend)
      expect(fixture.get().busyAction).toBeUndefined()
      if (outcome === 'success') {
        expect(result).toBeDefined()
        expect(fixture.get().workspaces.some(item => item.workspaceId === 'created')).toBe(true)
      } else {
        expect(result).toBeUndefined()
        expect(fixture.get().error).toBe('current failure')
      }
    } }))), prepare)
  })

  it('deletes a Cursor workspace and keeps it removed when its local catalog refreshes (#447)', async () => {
    const fixture = workspaceFixture()
    const target = { ...workspace('cursor-root', 'cursor'), sessionIds: ['cursor-session'] }
    const session = { sessionId: 'cursor-session', backend: 'cursor' } as RemoteSession
    fixture.set({ workspaces: [target, workspace('other')], sessions: [session], selectedSession: session,
      messages: { 'cursor-session': [] } })
    expect(await fixture.get().workspaceDelete('cursor-root')).toBe(true)
    expect(fixture.close).toHaveBeenCalledOnce()
    expect(fixture.proxy.workspaceDelete).not.toHaveBeenCalled()
    expect(fixture.get().selectedSession).toBeUndefined()
    expect(fixture.get().sessions).toEqual([])
    expect(fixture.get().messages).toEqual({})
    await fixture.get().refreshWorkspaces('cursor')
    expect(fixture.get().workspaces.map(item => item.workspaceId)).toEqual(['other'])
  })

  it('passes a different Windows drive path through to the Host directory picker', async () => {
    const fixture = workspaceFixture()
    const path = 'D:\\Repos\\My App'
    const listing = { path, home: 'C:\\Users\\Dev', crumbs: [], entries: [], truncated: false }
    fixture.proxy.hostListDirectory.mockResolvedValueOnce(listing)
    await expect(fixture.get().hostListDirectory(path)).resolves.toEqual(listing)
    expect(fixture.proxy.hostListDirectory).toHaveBeenCalledWith(path)
  })

  it('ignores retired rename/delete/move/directory and catalog completions, including errors', async () => {
    await runScenarios(['rename', 'delete', 'move', 'directory', 'refresh'].flatMap(operation => ['success', 'error'].map(outcome => ({
      name: `${operation}/${outcome}`, run: async () => {
        const fixture = workspaceFixture()
        const response = deferred<any>()
        const request = operation === 'rename' ? fixture.proxy.workspaceRename : operation === 'delete' ? fixture.proxy.workspaceDelete
          : operation === 'move' ? fixture.proxy.workspaceInsertBefore : operation === 'directory' ? fixture.proxy.hostListDirectory : fixture.proxy.workspaceList
        request.mockReturnValueOnce(response.promise)
        const pending = operation === 'rename' ? fixture.get().workspaceRename('existing', 'new title')
          : operation === 'delete' ? fixture.get().workspaceDelete('existing') : operation === 'move' ? fixture.get().workspaceMove('existing')
            : operation === 'directory' ? fixture.get().hostListDirectory('/') : fixture.get().refreshWorkspaces()
        await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
        fixture.switchHost()
        fixture.set({ workspaces: [workspace('new')], error: 'new error' })
        const expected = fixture.get()
        if (outcome === 'error') response.reject(new Error('old error'))
        else response.resolve(operation === 'rename' ? workspace('existing') : operation === 'move' ? ['existing']
          : operation === 'refresh' ? { items: [workspace('old')], archivedSessionIds: ['old-session'] } : undefined)
        await pending
        expect(fixture.get()).toEqual(expected)
      },
    }))), prepare)
  })
})
