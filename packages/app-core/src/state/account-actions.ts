import { connectionLog } from '../services/connection-log'
import { normalizeServerUrl } from '../lib/server-url'
import { triggerResultHaptic } from '../ui/haptics'
import { resolveAutoConnectDevice } from '../lib/auto-connect'
import { friendlyError, isSessionAuthError, RemoteApiError } from '../lib/errors'
import { applyLanguagePreference, strings as zhCN } from '../locales/i18n'
import { reconcileTrustedDevices } from '../services/device-directory'
import { AccountTwoFactorRequired, RemoteServerApi } from '../services/api'
import type { LoginOutcome } from '../services/login'
import {
  githubOAuthLoginChannel,
  googleOAuthLoginChannel,
  qqOAuthLoginChannel,
  loginFlow,
  oauthLoginChannel,
  passwordLoginChannel,
  redirectLoginChannelFor,
} from '../services/login'
import { serverSession } from '../services/server-session'
import { DEFAULT_CHAT_APPEARANCE } from '../ui/theme'
import {
  clearCodexPermissionPresets,
  clearDeviceCredentials,
  clearLastConnectedDeviceId,
  clearLocalData,
  createDeviceIdentity,
  forgetHost,
  loadChatAppearance,
  loadCodexPermissionPresetHostIds,
  loadHighContrast,
  loadDefaultPermissionPreset,
  loadFavoriteWorkspaces,
  loadCompactHistory,
  loadHapticsEnabled,
  loadLanguagePreference,
  loadLastConnectedDeviceId,
  loadOrCreateIdentity,
  loadRecentWorkspaces,
  loadServerConfig,
  loadThemePreference,
  loadActivityDockMode,
  loadQuickPromptActionMode,
  loadBusySendMode,
  loadMemberShortcutScopes,
  loadMembershipLinkHiddenUntil,
  loadStatusBarVisible,
  loadTransportPreference,
  loadTrustedHosts,
  saveChatAppearance,
  saveDefaultPermissionPreset,
  saveCompactHistory,
  saveHapticsEnabled,
  saveHighContrast,
  saveLanguagePreference,
  saveServerConfig,
  saveThemePreference,
  saveActivityDockMode,
  saveQuickPromptActionMode,
  saveBusySendMode,
  saveMemberShortcutScopes,
  saveMembershipLinkHiddenUntil,
  saveStatusBarVisible,
  trustHost,
} from '../services/storage'
import type { ServerConfig, WorkspaceShortcut } from '../types'
import type { AppState, QrLoginStart, QrProviderList, StoreAccess } from './store-state'
import { clearDownloads } from '../services/download-cache'
import { clearBrowseMemory, hostListScope, pruneHiddenOfflineHosts } from '../services/browse-memory'
import { useAttentionStore } from './attention-store'
import { useUsageQuotaStore } from './usage-quota-store'
import { initialData } from './store-state'
import { AccountEffects } from './account-effects'

type AccountActions = Pick<AppState,
  'bootstrap' | 'requireReauth' | 'consumePendingAutoConnect' | 'configureServer' | 'selectServer' | 'startOAuth' | 'startGithubOAuth' | 'startGoogleOAuth' | 'startQQOAuth' | 'completeOAuth' | 'listQrProviders' | 'listLoginProviders' | 'startQrLogin' | 'pollQrLogin' | 'completeQrLogin' | 'refreshDevices' | 'trustDevice' | 'renameDevice' | 'forgetDevice' | 'resetLocalData' | 'signOut'>

export function createAccountActions({ set, get }: StoreAccess, effects = new AccountEffects()): AccountActions {
  let accountGeneration = 0
  let directoryRequest: AbortController | undefined
  // The request whose trusted snapshot has been acquired under the queue.
  // A queued refresh can exist before it has taken any pre-removal snapshot.
  let directoryLookup: AbortController | undefined
  let directoryFlight: { promise: Promise<void>; current: () => boolean } | undefined
  let recentDirectory: { at: number; current: () => boolean } | undefined
  function invalidateDirectory() {
    directoryRequest?.abort()
    directoryRequest = undefined
    directoryLookup = undefined
    directoryFlight = undefined
    recentDirectory = undefined
    set({ refreshing: false, startupHostName: undefined, startupPins: undefined })
  }
  let accountChanges = 0
  let lastDirectoryError: string | undefined
  let renameSequence = 0

  // Credential refresh and directory cleanup can write SecureStore. Account
  // changes wait for already-started writes before publishing a new account.
  function exclusive<T>(operation: () => Promise<T>): Promise<T> {
    return effects.run(operation)
  }

  function captureAccount(): () => boolean {
    const generation = accountGeneration
    const { config, identity } = get()
    return () => generation === accountGeneration && get().config === config && get().identity === identity
  }

  async function change<T>(operation: () => Promise<T>, refresh: boolean | 'startup' = false): Promise<T> {
    const generation = ++accountGeneration
    ++accountChanges
    effects.beginChange()
    invalidateDirectory()
    set({ pendingAutoConnectDeviceId: undefined })
    let result: T
    try {
      result = await exclusive(async () => {
        const { config, identity } = get()
        effects.observeShortcutOwner({ config, identity })
        try {
          return await operation()
        } finally {
          const next = get()
          effects.observeShortcutOwner(next)
          if (config?.baseUrl !== next.config?.baseUrl || config?.account !== next.config?.account || identity !== next.identity) {
            effects.resetMembership()
          }
        }
      })
    } finally {
      --accountChanges
      effects.endChange()
    }
    if (refresh && (result === true || result === undefined) && accountChanges === 0 && generation === accountGeneration) {
      await get().refreshDevices(refresh === 'startup' ? 'startup' : undefined)
    }
    return result
  }

  async function login(operation: () => Promise<boolean>): Promise<boolean> {
    const generation = accountGeneration + 1
    const success = await change(operation, true)
    return success && generation === accountGeneration && !get().reauthRequired
  }

  async function redirect(operation: () => Promise<string | undefined>): Promise<string | undefined> {
    const generation = accountGeneration + 1
    const url = await change(operation)
    return generation === accountGeneration ? url : undefined
  }

  async function createSignInContext(baseUrl: string) {
    const { identity } = get()
    if (identity === undefined) throw new Error(zhCN.runtime.identityNotReady)
    return loginFlow.createContext(baseUrl, identity, async () => {
      // Persist the replacement before sending it so another sign-in can use
      // the same identity even if the registration response is lost.
      const nextIdentity = await createDeviceIdentity()
      set({ identity: nextIdentity })
      return nextIdentity
    })
  }

  const actions: AccountActions = {
    async bootstrap() {
      set({ bootPhase: 'loading', error: undefined, pendingAutoConnectDeviceId: undefined, reauthRequired: false })
      try {
        const [config, identity, transportPreference, languagePreference, themePreference, highContrastPreference, chatAppearance, activityDockMode, quickPromptActionMode, busySendMode, memberShortcutScopes, membershipLinkHiddenUntil, statusBarVisible, favoriteWorkspaces, recentWorkspaces, lastConnectedDeviceId, defaultPermissionPreset, compactHistory, hapticsEnabled] = await Promise.all([
          loadServerConfig(),
          loadOrCreateIdentity(),
          loadTransportPreference(),
          loadLanguagePreference(),
          loadThemePreference(),
          loadHighContrast(),
          loadChatAppearance(),
          loadActivityDockMode(),
          loadQuickPromptActionMode(),
          loadBusySendMode(),
          loadMemberShortcutScopes(),
          loadMembershipLinkHiddenUntil(),
          loadStatusBarVisible(),
          loadFavoriteWorkspaces(),
          loadRecentWorkspaces(),
          loadLastConnectedDeviceId(),
          loadDefaultPermissionPreset(),
          loadCompactHistory(),
          loadHapticsEnabled(),
        ])
        const language = applyLanguagePreference(languagePreference)
        effects.clearShortcutCleanup()
        set({
          config,
          identity,
          account: config?.account,
          transportPreference,
          languagePreference,
          language,
          themePreference,
          highContrastPreference,
          chatAppearance,
          activityDockMode,
          quickPromptActionMode,
          busySendMode,
          memberShortcutScopes,
          membershipLinkHiddenUntil,
          statusBarVisible,
          compactHistory,
          hapticsEnabled,
          defaultPermissionPreset,
          favoriteWorkspaces,
          recentWorkspaces,
          lastConnectedDeviceId,
        })
        // The public wrapper refreshes only after the account transaction commits.
        set({ bootPhase: 'ready' })
      } catch (error) {
        set({ bootPhase: 'error', error: friendlyError(error) })
      }
    },

    async requireReauth(message) {
      await get().disconnect()
      useAttentionStore.getState().reset()
      useUsageQuotaStore.getState().reset()
      await serverSession.clearCredentials(clearDeviceCredentials)
      const config = get().config
      const nextConfig = config === undefined
        ? undefined
        : { baseUrl: config.baseUrl, ...(config.loginMethod === undefined ? {} : { loginMethod: config.loginMethod }) }
      if (nextConfig !== undefined) await saveServerConfig(nextConfig)
      set({
        config: nextConfig,
        account: undefined,
        devices: [],
        pendingAutoConnectDeviceId: undefined,
        refreshing: false,
        busyAction: undefined,
        reauthRequired: true,
        error: message,
      })
    },

    async selectServer(input) {
      set({ busyAction: 'server', error: undefined })
      try {
        const baseUrl = normalizeServerUrl(input)
        await new RemoteServerApi(baseUrl).health()
        if (baseUrl !== get().config?.baseUrl) {
          await get().disconnect()
          useAttentionStore.getState().reset()
          useUsageQuotaStore.getState().reset()
          await serverSession.clearCredentials(clearDeviceCredentials)
          for (const host of await loadTrustedHosts()) {
            await forgetHost(host.deviceId)
            await clearCodexPermissionPresets(host.deviceId)
          }
          await clearLastConnectedDeviceId()
          const config = { baseUrl }
          await saveServerConfig(config)
          set({ config, account: undefined, devices: [], lastConnectedDeviceId: undefined,
            pendingAutoConnectDeviceId: undefined, pendingOAuthBaseUrl: undefined,
            pendingOAuthLoginMethod: undefined, reauthRequired: true, authPhase: 'idle' })
        }
        set({ busyAction: undefined })
        return baseUrl
      } catch (error) {
        set({ busyAction: undefined, error: friendlyError(error) })
        return undefined
      }
    },

    async configureServer(input, email, password, verification) {
      set({ busyAction: passwordLoginChannel.busyAction, error: undefined })
      try {
        const context = await createSignInContext(input)
        const outcome = await loginFlow.signInWith(passwordLoginChannel, context, verification ?? { email, password })
        return await finalizeLogin(set, context.baseUrl, outcome)
      } catch (error) {
        if (error instanceof AccountTwoFactorRequired) {
          set({ busyAction: undefined })
          return { challenge: error.challenge }
        }
        set({ busyAction: undefined, error: friendlyError(error) })
        if (error instanceof RemoteApiError && error.code === 'TWO_FACTOR_EXPIRED') return { expired: true }
        return false
      }
    },

    async startOAuth(input) {
      set({ busyAction: oauthLoginChannel.prepareBusyAction, error: undefined })
      try {
        const identity = get().identity
        if (identity === undefined) throw new Error(zhCN.runtime.identityNotReady)
        const context = await loginFlow.createContext(input, identity)
        const url = await loginFlow.prepareRedirect(oauthLoginChannel, context)
        set({ pendingOAuthBaseUrl: context.baseUrl, pendingOAuthLoginMethod: 'oauth', busyAction: undefined })
        return url
      } catch (error) {
        set({ busyAction: undefined, error: friendlyError(error) })
        return undefined
      }
    },

    async startGithubOAuth(input) {
      set({ busyAction: githubOAuthLoginChannel.prepareBusyAction, error: undefined })
      try {
        const identity = get().identity
        if (identity === undefined) throw new Error(zhCN.runtime.identityNotReady)
        const context = await loginFlow.createContext(input, identity)
        const url = await loginFlow.prepareRedirect(githubOAuthLoginChannel, context)
        set({
          pendingOAuthBaseUrl: context.baseUrl,
          pendingOAuthLoginMethod: 'github-oauth',
          busyAction: undefined,
        })
        return url
      } catch (error) {
        set({ busyAction: undefined, error: friendlyError(error) })
        return undefined
      }
    },

    async startGoogleOAuth(input) {
      set({ busyAction: googleOAuthLoginChannel.prepareBusyAction, error: undefined })
      try {
        const identity = get().identity
        if (identity === undefined) throw new Error(zhCN.runtime.identityNotReady)
        const context = await loginFlow.createContext(input, identity)
        const url = await loginFlow.prepareRedirect(googleOAuthLoginChannel, context)
        set({
          pendingOAuthBaseUrl: context.baseUrl,
          pendingOAuthLoginMethod: 'google-oauth',
          busyAction: undefined,
        })
        return url
      } catch (error) {
        set({ busyAction: undefined, error: friendlyError(error) })
        return undefined
      }
    },
    async startQQOAuth(input) {
      set({ busyAction: qqOAuthLoginChannel.prepareBusyAction, error: undefined })
      try {
        const identity = get().identity
        if (identity === undefined) throw new Error(zhCN.runtime.identityNotReady)
        const context = await loginFlow.createContext(input, identity)
        const url = await loginFlow.prepareRedirect(qqOAuthLoginChannel, context)
        set({
          pendingOAuthBaseUrl: context.baseUrl,
          pendingOAuthLoginMethod: 'qq-oauth',
          busyAction: undefined,
        })
        return url
      } catch (error) {
        set({ busyAction: undefined, error: friendlyError(error) })
        return undefined
      }
    },

    async completeOAuth(token) {
      const baseUrl = get().pendingOAuthBaseUrl
      const loginMethod = get().pendingOAuthLoginMethod
      const channel = redirectLoginChannelFor(loginMethod)
      if (baseUrl === undefined || token.length < 16) {
        set({ pendingOAuthBaseUrl: undefined, pendingOAuthLoginMethod: undefined, busyAction: undefined })
        return false
      }
      set({ busyAction: channel.completeBusyAction, error: undefined })
      try {
        const context = await createSignInContext(baseUrl)
        const outcome = await loginFlow.completeRedirect(channel, context, token)
        return await finalizeLogin(set, context.baseUrl, outcome)
      } catch (error) {
        set({ pendingOAuthBaseUrl: undefined, pendingOAuthLoginMethod: undefined, busyAction: undefined, error: friendlyError(error) })
        return false
      }
    },

    async listLoginProviders(input) {
      set({ error: undefined })
      try {
        const identity = get().identity
        if (identity === undefined) throw new Error(zhCN.runtime.identityNotReady)
        const context = await loginFlow.createContext(input, identity)
        const providers = (await context.publicApi.oauthProviders())
        return { baseUrl: context.baseUrl, providers } satisfies QrProviderList
      } catch (error) {
        set({ error: friendlyError(error) })
        return undefined
      }
    },

    async listQrProviders(input) {
      set({ error: undefined })
      try {
        const identity = get().identity
        if (identity === undefined) throw new Error(zhCN.runtime.identityNotReady)
        const context = await loginFlow.createContext(input, identity)
        const providers = (await context.publicApi.oauthProviders())
          .filter(provider => provider.qrStartUrl !== undefined)
        return { baseUrl: context.baseUrl, providers } satisfies QrProviderList
      } catch (error) {
        set({ error: friendlyError(error) })
        return undefined
      }
    },

    async startQrLogin(input, providerId) {
      set({ busyAction: 'oauth', error: undefined })
      try {
        const identity = get().identity
        if (identity === undefined) throw new Error(zhCN.runtime.identityNotReady)
        const context = await loginFlow.createContext(input, identity)
        const provider = (await context.publicApi.oauthProviders())
          .find(item => item.id === providerId && item.qrStartUrl !== undefined)
        if (provider === undefined) throw new Error(zhCN.setup.qrUnsupported)
        const session = await context.publicApi.startOAuthQrLogin(provider)
        set({ busyAction: undefined })
        return { baseUrl: context.baseUrl, provider, session } satisfies QrLoginStart
      } catch (error) {
        set({ busyAction: undefined, error: friendlyError(error) })
        return undefined
      }
    },

    async pollQrLogin(baseUrl, qrId) {
      // Poll failures stay local to the sign-in panel: a transient network
      // error must not replace the whole app error banner while scanning.
      try {
        return await new RemoteServerApi(baseUrl).pollOAuthQrLogin(qrId)
      } catch {
        return undefined
      }
    },

    async completeQrLogin(baseUrl, token, method) {
      set({ busyAction: 'server', error: undefined })
      try {
        if (token.length < 16) throw new Error(zhCN.setup.qrFailed)
        const context = await createSignInContext(baseUrl)
        const outcome = await loginFlow.completeRedirect(redirectLoginChannelFor(method), context, token)
        return await finalizeLogin(set, context.baseUrl, outcome)
      } catch (error) {
        set({ busyAction: undefined, error: friendlyError(error) })
        return false
      }
    },

    async refreshDevices(mode) {
      if (mode !== 'force' && directoryFlight?.current()) return directoryFlight.promise
      if (mode === 'auto' && recentDirectory?.current() && performance.now() - recentDirectory.at < 3_000) return
      recentDirectory = undefined
      const { config, identity } = get()
      if (accountChanges > 0 || config === undefined || identity === undefined) return
      const sameAccount = captureAccount()
      directoryRequest?.abort()
      const refresh = new AbortController()
      directoryRequest = refresh
      const current = () => sameAccount() && !refresh.signal.aborted && accountChanges === 0
      const run = async () => {
        const started = Date.now()
        try {
          const authenticated = await exclusive(async () => {
            if (!current()) return undefined
            // Drain both reads before releasing the credential write lock.
            const [pins, auth] = await Promise.allSettled([
              loadTrustedHosts(), serverSession.authenticate(config.baseUrl, identity),
            ])
            if (auth.status === 'rejected') throw auth.reason
            if (pins.status === 'rejected') throw pins.reason
            if (!current()) return undefined
            directoryLookup = refresh
            const trusted = pins.value
            const session = auth.value
            return { ...session, trusted }
          })
          if (!current() || authenticated === undefined) return
          // A pin can select a dial target, never grant access or assert presence.
          const credentials = authenticated.credentials
          if (mode === 'startup' && credentials?.serverUrl === config.baseUrl
            && credentials.deviceId === identity.deviceId && credentials.account === config.account) {
            const startupPins = authenticated.trusted.filter(host => host.trusted && host.role !== 'client'
              && host.identityKey && host.membershipId && host.deviceId)
            if (startupPins.length) set({ startupPins })
          }
          const lastId = get().lastConnectedDeviceId
          if (lastId && !get().selectedDevice) {
            set({ startupHostName: authenticated.trusted.find(host => host.deviceId === lastId)?.name ?? '' })
          }
          const result = await reconcileTrustedDevices(authenticated.api, authenticated.trusted, {
            signal: refresh.signal,
          })
          if (!current()) return
          // Remove revoked targets from routing before disconnect clears selectedDevice.
          const denied = new Set([...result.missingTrustedDeviceIds, ...(result.keyMismatchDeviceIds ?? []),
            ...(result.unavailableDeviceIds ?? [])])
          set(state => ({
            startupPins: state.startupPins?.filter(host => !denied.has(host.deviceId)),
            ...(denied.size ? { devices: state.devices.filter(host => !denied.has(host.deviceId)) } : {}),
          }))
          const selected = get().selectedDevice
          if (selected && denied.has(selected.deviceId)) {
            await get().disconnect()
            if (!current()) return
          }
          await exclusive(async () => {
            // Sequential read/modify/write avoids losing removals from the same
            // trusted-host list, and no new account can publish during cleanup.
            if (!current()) return
            effects.reconcileMembers(result.memberDeviceIds)
            // Membership, not the resolved/online directory, is authoritative.
            // Presets and shortcuts can outlive a trust pin after a partial write.
            const members = new Set(result.memberDeviceIds)
            const missingPins = new Set(result.missingTrustedDeviceIds)
            const cleanupHosts = new Set(missingPins)
            let cleanupError: unknown
            let cleanupErrorFromPending = false
            try {
              for (const deviceId of await loadCodexPermissionPresetHostIds()) {
                if (!members.has(deviceId)) cleanupHosts.add(deviceId)
              }
            } catch (error) { cleanupError = error }
            for (const deviceId of cleanupHosts) {
              if (!sameAccount()) return
              if (missingPins.has(deviceId)) {
                try {
                  await forgetHost(deviceId)
                  if (get().lastConnectedDeviceId === deviceId) set({ lastConnectedDeviceId: undefined })
                } catch (error) { cleanupError ??= error }
              }
              if (!sameAccount()) return
              try {
                await clearCodexPermissionPresets(deviceId)
              } catch (error) { cleanupError ??= error }
            }
            if (!sameAccount()) return
            const keepShortcut = (item: WorkspaceShortcut) => members.has(item.deviceId)
            // Once started, complete local reconciliation if only a newer directory
            // request supersedes this refresh. Account changes still stop further writes.
            const favorites = get().favoriteWorkspaces
            const nextFavorites = favorites.filter(keepShortcut)
            if (nextFavorites.length !== favorites.length || effects.needsShortcutCleanup('favorites')) {
              try {
                await effects.writeShortcuts('favorites', nextFavorites, set)
              } catch (error) {
                if (cleanupError === undefined) {
                  cleanupError = error
                  cleanupErrorFromPending = effects.needsShortcutCleanup('favorites')
                }
              }
              if (!sameAccount()) return
            }
            const recent = get().recentWorkspaces
            const nextRecent = recent.filter(keepShortcut)
            if (nextRecent.length !== recent.length || effects.needsShortcutCleanup('recent')) {
              try {
                await effects.writeShortcuts('recent', nextRecent, set)
              } catch (error) {
                if (cleanupError === undefined) {
                  cleanupError = error
                  cleanupErrorFromPending = effects.needsShortcutCleanup('recent')
                }
              }
              if (!sameAccount()) return
            }
            const { lastConnectedDeviceId } = get()
            if (lastConnectedDeviceId !== undefined && !members.has(lastConnectedDeviceId)) {
              try {
                await clearLastConnectedDeviceId()
                set({ lastConnectedDeviceId: undefined })
              } catch (error) { cleanupError ??= error }
              if (!sameAccount()) return
            }
            const { pendingAutoConnectDeviceId } = get()
            if (pendingAutoConnectDeviceId !== undefined && !members.has(pendingAutoConnectDeviceId)) {
              set({ pendingAutoConnectDeviceId: undefined })
            }
            if (!current()) return
            pruneHiddenOfflineHosts(hostListScope(config), new Set(result.devices.map(device => device.deviceId)))
            // Only a successful reconciliation is reusable by automatic refreshes.
            if (cleanupError === undefined) recentDirectory = { at: performance.now(), current: sameAccount }
            const mismatchCount = result.keyMismatchDeviceIds?.length ?? 0
            const directoryError = mismatchCount > 0
              ? zhCN.devices.identityChangedError
              : cleanupError !== undefined ? friendlyError(cleanupError) : undefined
            if (mismatchCount === 0 && cleanupErrorFromPending && directoryError !== undefined) {
              effects.reportShortcutCleanupError(directoryError)
            }
            const previousDirectoryError = lastDirectoryError
            lastDirectoryError = directoryError
            set(state => {
              const refreshedSelected = state.selectedDevice === undefined
                ? undefined
                : result.devices.find(device => device.deviceId === state.selectedDevice?.deviceId)
              const staleOfflineErrorCleared = directoryError === undefined
                && state.error !== undefined
                && state.error === state.connection.error
                && (state.connection.errorCode === 'HOST_OFFLINE' || state.connection.errorCode === 'DEVICE_OFFLINE')
                && refreshedSelected?.online === true
              return {
                devices: result.devices,
                startupPins: undefined,
                selectedDevice: state.selectedDevice === undefined ? undefined : {
                  ...state.selectedDevice,
                  name: refreshedSelected?.name ?? state.selectedDevice.name,
                },
                refreshing: false,
                ...(directoryError !== undefined
                  ? { error: directoryError }
                  : state.error !== undefined && (state.error === previousDirectoryError || staleOfflineErrorCleared)
                    ? { error: undefined }
                    : {}),
              }
            })
          })
        } catch (error) {
          if (!current()) return
          if (isSessionAuthError(error)) {
            await get().requireReauth(friendlyError(error))
            return
          }
          const message = friendlyError(error)
          lastDirectoryError = message
          set({ refreshing: false, error: message })
        } finally {
          connectionLog('devices', { directoryMs: Date.now() - started })
          if (directoryLookup === refresh) directoryLookup = undefined
          if (directoryRequest === refresh) {
            directoryRequest = undefined
            directoryFlight = undefined
            if (sameAccount()) set({ startupHostName: undefined })
          }
        }
      }
      const promise = run()
      directoryFlight = { promise, current }
      set({ refreshing: true, startupHostName: !get().selectedDevice && get().lastConnectedDeviceId ? '' : undefined })
      return promise
    },

    async trustDevice(device) {
      const current = captureAccount()
      if (accountChanges > 0 || device.identityKey.length === 0) return false
      invalidateDirectory()
      await exclusive(async () => { if (current()) await trustHost(device) })
      if (!current()) return false
      set(state => ({
        devices: state.devices.map(item => item.deviceId === device.deviceId ? { ...item, trusted: true } : item),
      }))
      triggerResultHaptic('success')
      return true
    },

    consumePendingAutoConnect() {
      const deviceId = get().pendingAutoConnectDeviceId
      if (deviceId !== undefined) set({ pendingAutoConnectDeviceId: undefined })
      return deviceId
    },

    async renameDevice(deviceId, name) {
      const { config, identity, busyAction } = get()
      const current = captureAccount()
      const trimmed = name.trim()
      if (accountChanges > 0 || config === undefined || identity === undefined || busyAction !== undefined || trimmed.length === 0) return false
      const sequence = ++renameSequence
      const action = `rename-device:${deviceId}`
      set({ busyAction: action, error: undefined })
      try {
        let authenticated
        try {
          authenticated = await exclusive(async () => current()
            ? serverSession.authenticate(config.baseUrl, identity) : undefined)
        } catch (error) {
          if (!current()) return false
          set({ error: friendlyError(error) })
          if (isSessionAuthError(error)) await get().requireReauth(friendlyError(error))
          return false
        }
        if (!current() || authenticated === undefined) return false
        const renamed = await authenticated.api.renameAccountDevice(deviceId, trimmed)
        // Ignore an old account's response after sign-out or server switching.
        if (!current()) return false
        invalidateDirectory()
        const updateShortcut = (item: WorkspaceShortcut) => item.deviceId === deviceId
          ? { ...item, deviceName: renamed.name }
          : item
        const updated = await exclusive(async () => {
          if (!current()) return false
          for (const list of ['favorites', 'recent'] as const) {
            if (!current()) return false
            const shortcuts = list === 'favorites' ? get().favoriteWorkspaces : get().recentWorkspaces
            try {
              await effects.writeShortcuts(list, shortcuts.map(updateShortcut), set)
            } catch (error) {
              if (current()) {
                const message = friendlyError(error)
                if (effects.needsShortcutCleanup(list)) effects.reportShortcutCleanupError(message)
                set({ error: message })
              }
              return false
            }
          }
          if (!current()) return false
          set(state => ({
            devices: state.devices.map(device => device.deviceId === deviceId ? { ...device, name: renamed.name } : device),
            selectedDevice: state.selectedDevice?.deviceId === deviceId
              ? { ...state.selectedDevice, name: renamed.name }
              : state.selectedDevice,
          }))
          return true
        })
        return current() && updated
      } catch (error) {
        if (current()) set({ error: friendlyError(error) })
        // The rejection can describe the target Host, even when this phone is still authorized.
        return false
      } finally {
        if (renameSequence === sequence && get().busyAction === action) set({ busyAction: undefined })
      }
    },

    async forgetDevice(deviceId) {
      const { config, identity } = get()
      if (config === undefined || identity === undefined) return false
      const current = effects.capture()
      const sameAccount = () => get().config === config && get().identity === identity
      const action = `forget:${deviceId}`
      let committed = false
      set({ busyAction: action, error: undefined })
      try {
        const { api } = await serverSession.authenticate(config.baseUrl, identity)
        if (!current()) return false
        await api.removeAccountDevice(deviceId)
        committed = true
        // The entire removal owns the account queue. A later change can
        // invalidate unsent work, but cannot publish another account until
        // the already confirmed remote mutation finishes its local cleanup.
        if (!sameAccount()) return true
        // Invalidate only a refresh that acquired a pre-removal snapshot.
        // Any refresh still waiting to acquire the shared queue will read after removal.
        recentDirectory = undefined
        if (directoryRequest !== undefined && directoryRequest === directoryLookup) {
          invalidateDirectory()
        }
        effects.forgetMember(deviceId)
        // The server has confirmed removal; no local storage failure should
        // leave the revoked Host displayed as a current member.
        set(state => ({
          devices: state.devices.filter(device => device.deviceId !== deviceId),
          startupPins: state.startupPins?.filter(device => device.deviceId !== deviceId),
          pendingAutoConnectDeviceId: state.pendingAutoConnectDeviceId === deviceId
            ? undefined : state.pendingAutoConnectDeviceId,
        }))
        let localError: unknown
        let localErrorRetryableByDirectory = true
        const attemptLocal = async (operation: () => Promise<void>, directoryCanRetry = false) => {
          if (!sameAccount()) return
          try { await operation() } catch (error) {
            localError ??= error
            localErrorRetryableByDirectory &&= directoryCanRetry
          }
        }
        await attemptLocal(async () => {
          if (get().selectedDevice?.deviceId === deviceId) await get().disconnect()
        })
        await attemptLocal(async () => {
          await forgetHost(deviceId)
          if (get().lastConnectedDeviceId === deviceId) set({ lastConnectedDeviceId: undefined })
        }, true)
        await attemptLocal(async () => { useAttentionStore.getState().evictHost(deviceId) })
        await attemptLocal(async () => { useUsageQuotaStore.getState().evictHost(deviceId) })
        await attemptLocal(() => clearCodexPermissionPresets(deviceId))
        // Local trust/preset storage and shortcut storage are independent:
        // failure of one must not leave the other list looking authorized.
        await effects.pruneCommittedShortcuts({ get, set }, item => item.deviceId !== deviceId, sameAccount)
        if (!sameAccount()) return true
        const localMessage = localError !== undefined ? friendlyError(localError) : undefined
        if (localMessage !== undefined && localErrorRetryableByDirectory) lastDirectoryError = localMessage
        if (localMessage !== undefined) set({ error: localMessage })
        // Return the remote outcome for the detail screen's navigation.
        // Local cleanup failures are reported separately and are not a failed DELETE.
        return true
      } catch (error) {
        if (sameAccount()) set({ error: friendlyError(error) })
        return committed
      } finally {
        if (get().busyAction === action) set({ busyAction: undefined })
      }
    },

    async resetLocalData() {
      await get().disconnect()
      useAttentionStore.getState().reset()
      useUsageQuotaStore.getState().reset()
      await clearDownloads().catch(() => {})
      await clearBrowseMemory()
      await serverSession.clearCredentials(clearLocalData)
      effects.clearShortcutCleanup()
      const identity = await loadOrCreateIdentity()
      const language = applyLanguagePreference('system')
      set({
        ...initialData(),
        identity,
        languagePreference: 'system',
        language,
        themePreference: 'system',
        highContrastPreference: 'system',
        chatAppearance: { ...DEFAULT_CHAT_APPEARANCE },
        activityDockMode: 'compact',
        quickPromptActionMode: 'fill',
        busySendMode: 'queue',
        memberShortcutScopes: [],
        membershipLinkHiddenUntil: 0,
        statusBarVisible: true,
        compactHistory: false,
        hapticsEnabled: true,
        defaultPermissionPreset: 'default',
        lastConnectedDeviceId: undefined,
        pendingAutoConnectDeviceId: undefined,
        reauthRequired: false,
        bootPhase: 'ready',
      })
    },

    async signOut() {
      const { config, identity, languagePreference, themePreference, highContrastPreference, chatAppearance, activityDockMode, quickPromptActionMode, busySendMode, memberShortcutScopes, membershipLinkHiddenUntil, statusBarVisible, defaultPermissionPreset, compactHistory, hapticsEnabled } = get()
      await get().disconnect()
      useAttentionStore.getState().reset()
      useUsageQuotaStore.getState().reset()
      await clearDownloads().catch(() => {})
      await clearBrowseMemory()
      if (config !== undefined && identity !== undefined) {
        try {
          const { api } = await serverSession.authenticate(config.baseUrl, identity)
          await api.removeSelf()
        } catch {
          // Local sign-out must still complete if the server is unavailable.
        }
      }
      await serverSession.clearCredentials(clearLocalData)
      effects.clearShortcutCleanup()
      await saveLanguagePreference(languagePreference)
      await saveThemePreference(themePreference)
      await saveHighContrast(highContrastPreference)
      await saveChatAppearance(chatAppearance)
      await saveActivityDockMode(activityDockMode)
      await saveQuickPromptActionMode(quickPromptActionMode)
      await saveBusySendMode(busySendMode)
      await saveMemberShortcutScopes(memberShortcutScopes)
      if (membershipLinkHiddenUntil > Date.now()) await saveMembershipLinkHiddenUntil(membershipLinkHiddenUntil)
      await saveStatusBarVisible(statusBarVisible)
      await saveCompactHistory(compactHistory)
      await saveHapticsEnabled(hapticsEnabled)
      await saveDefaultPermissionPreset(defaultPermissionPreset)
      const nextIdentity = await loadOrCreateIdentity()
      set({
        ...initialData(),
        identity: nextIdentity,
        lastConnectedDeviceId: undefined,
        pendingAutoConnectDeviceId: undefined,
        reauthRequired: false,
        bootPhase: 'ready',
      })
    },
  }

  return {
    ...actions,
    bootstrap: async () => {
      const generation = accountGeneration + 1
      await change(() => actions.bootstrap(), 'startup')
      if (generation === accountGeneration && get().bootPhase === 'ready' && !get().reauthRequired && accountChanges === 0) {
        set({ pendingAutoConnectDeviceId: resolveAutoConnectDevice(get().devices, get().lastConnectedDeviceId)?.deviceId })
      }
    },
    selectServer: input => redirect(() => actions.selectServer(input)),
    configureServer: async (...args) => {
      const generation = accountGeneration + 1
      const result = await change(() => actions.configureServer(...args), true)
      if (generation !== accountGeneration) return false
      return typeof result === 'boolean' ? result && !get().reauthRequired : result
    },
    completeOAuth: token => login(() => actions.completeOAuth(token)),
    listLoginProviders: input => actions.listLoginProviders(input),
    listQrProviders: async input => {
      const generation = accountGeneration + 1
      const result = await change(() => actions.listQrProviders(input))
      return generation === accountGeneration ? result : undefined
    },
    startQrLogin: async (input, providerId) => {
      const generation = accountGeneration + 1
      const result = await change(() => actions.startQrLogin(input, providerId))
      return generation === accountGeneration ? result : undefined
    },
    pollQrLogin: (baseUrl, qrId) => actions.pollQrLogin(baseUrl, qrId),
    completeQrLogin: (baseUrl, token, method) => login(() => actions.completeQrLogin(baseUrl, token, method)),
    startOAuth: input => redirect(() => actions.startOAuth(input)),
    startGithubOAuth: input => redirect(() => actions.startGithubOAuth(input)),
    startGoogleOAuth: input => redirect(() => actions.startGoogleOAuth(input)),
    startQQOAuth: input => redirect(() => actions.startQQOAuth(input)),
    requireReauth: message => change(() => actions.requireReauth(message)),
    signOut: () => change(() => actions.signOut()),
    resetLocalData: () => change(() => actions.resetLocalData()),
    forgetDevice: deviceId => {
      const current = captureAccount()
      return exclusive(async () => current() && accountChanges === 0 ? actions.forgetDevice(deviceId) : false)
    },
  }
}

async function finalizeLogin(
  set: (partial: Partial<AppState> | ((state: AppState) => Partial<AppState>)) => void,
  baseUrl: string,
  outcome: LoginOutcome,
): Promise<boolean> {
  const config: ServerConfig = {
    baseUrl,
    account: outcome.account,
    loginMethod: outcome.loginMethod,
  }
  await saveServerConfig(config)
  set({
    config,
    account: outcome.account,
    busyAction: undefined,
    devices: [],
    authPhase: 'complete',
    reauthRequired: false,
    error: undefined,
  })
  return true
}
