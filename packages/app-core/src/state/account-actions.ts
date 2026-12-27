import { connectionLog } from '../services/connection-log'
import { defaultServerProfileName, normalizeServerUrl } from '../lib/server-url'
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
  adoptLegacyCredentialsToProfile,
  clearCodexPermissionPresets,
  clearDeviceCredentials,
  clearLastConnectedDeviceId,
  clearLegacyCredentials,
  clearLocalData,
  clearProfileCredentials,
  clearProfileStorage,
  clearServerConfig,
  createDeviceIdentity,
  createProfileIdentity,
  forgetHost,
  generateDeviceIdentity,
  loadChatAppearance,
  loadHighContrast,
  loadDefaultPermissionPreset,
  loadFavoriteWorkspaces,
  loadCompactHistory,
  loadHapticsEnabled,
  loadLanguagePreference,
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
  saveFavoriteWorkspaces,
  saveCompactHistory,
  saveHapticsEnabled,
  saveHighContrast,
  saveLanguagePreference,
  saveRecentWorkspaces,
  saveServerConfig,
  saveServerProfileIndex,
  saveThemePreference,
  saveActivityDockMode,
  saveQuickPromptActionMode,
  saveBusySendMode,
  saveMemberShortcutScopes,
  saveMembershipLinkHiddenUntil,
  saveProfileIdentity,
  saveStatusBarVisible,
  setActiveProfileId,
  trustHost,
} from '../services/storage'
import type { ServerConfig, ServerProfile, WorkspaceShortcut } from '../types'
import type { AppState, QrLoginStart, QrProviderList, StoreAccess } from './store-state'
import { clearDownloads } from '../services/download-cache'
import { clearBrowseMemory, clearBrowseMemoryForServer, hostListScope, pruneHiddenOfflineHosts } from '../services/browse-memory'
import { useAttentionStore } from './attention-store'
import { initialData } from './store-state'

type AccountActions = Pick<AppState,
  'bootstrap' | 'requireReauth' | 'consumePendingAutoConnect' | 'configureServer' | 'selectServer' | 'addServerProfile' | 'updateServerProfile' | 'deleteServerProfile' | 'switchServerProfile' | 'startOAuth' | 'startGithubOAuth' | 'startGoogleOAuth' | 'startQQOAuth' | 'completeOAuth' | 'listQrProviders' | 'listLoginProviders' | 'startQrLogin' | 'pollQrLogin' | 'completeQrLogin' | 'refreshDevices' | 'trustDevice' | 'renameDevice' | 'forgetDevice' | 'resetLocalData' | 'signOut'>

function createProfileId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID()
  }
  return `srv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function toServerConfig(profile: ServerProfile): ServerConfig {
  return {
    baseUrl: profile.baseUrl,
    ...(profile.account !== undefined ? { account: profile.account } : {}),
    ...(profile.loginMethod !== undefined ? { loginMethod: profile.loginMethod } : {}),
  }
}

async function persistProfileIndex(activeProfileId: string | undefined, profiles: ServerProfile[]): Promise<void> {
  await saveServerProfileIndex({
    ...(activeProfileId !== undefined ? { activeProfileId } : {}),
    profiles,
  })
}

export function createAccountActions({ set, get }: StoreAccess): AccountActions {
  let accountGeneration = 0
  let switchProbeSeq = 0
  let directoryRequest: AbortController | undefined
  let directoryFlight: { promise: Promise<void>; current: () => boolean } | undefined
  let recentDirectory: { at: number; current: () => boolean } | undefined
  function invalidateDirectory() {
    directoryRequest?.abort()
    directoryRequest = undefined
    directoryFlight = undefined
    recentDirectory = undefined
    set({ refreshing: false, startupHostName: undefined, startupPins: undefined })
  }
  let accountChanges = 0
  let lastDirectoryError: string | undefined
  let effects: Promise<unknown> = Promise.resolve()

  // Credential refresh and directory cleanup can write SecureStore. Account
  // changes wait for already-started writes before publishing a new account.
  function exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const next = effects.then(operation)
    effects = next.catch(() => undefined)
    return next
  }

  function captureAccount(): () => boolean {
    const generation = accountGeneration
    const { config, identity } = get()
    return () => generation === accountGeneration && get().config === config && get().identity === identity
  }

  async function change<T>(operation: () => Promise<T>, refresh: boolean | 'startup' = false): Promise<T> {
    const generation = ++accountGeneration
    ++accountChanges
    invalidateDirectory()
    set({ refreshing: false, startupHostName: undefined, pendingAutoConnectDeviceId: undefined })
    let result: T
    try {
      result = await exclusive(operation)
    } finally {
      --accountChanges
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
    let normalized: string
    try {
      normalized = normalizeServerUrl(baseUrl)
    } catch {
      normalized = baseUrl
    }
    const profiles = get().serverProfiles
    const activeId = get().activeServerProfileId
    const matching = profiles.find(p => p.baseUrl === normalized)
    let recoveredIdentity: AppState['identity']
    if (matching !== undefined && matching.id !== activeId) {
      const targetIdentity = await loadOrCreateProfileIdentity(matching.id)
      const context = await loginFlow.createContext(baseUrl, targetIdentity, async () => {
        const next = await createProfileIdentity(matching.id)
        recoveredIdentity = next
        return next
      })
      return { context, resolvedIdentity: () => recoveredIdentity ?? context.identity }
    }
    const { identity } = get()
    if (identity === undefined) throw new Error(zhCN.runtime.identityNotReady)
    const targetProfileId = matching?.id ?? (profiles.length === 0 ? activeId : undefined)
    if (matching === undefined && profiles.length > 0) {
      const ephemeralIdentity = generateDeviceIdentity()
      const context = await loginFlow.createContext(baseUrl, ephemeralIdentity, async () => {
        const next = generateDeviceIdentity()
        recoveredIdentity = next
        return next
      })
      return { context, resolvedIdentity: () => recoveredIdentity ?? context.identity }
    }
    const context = await loginFlow.createContext(baseUrl, identity, async () => {
      // Persist the replacement before sending it so another sign-in can use
      // the same identity even if the registration response is lost.
      const nextIdentity = targetProfileId !== undefined
        ? await createProfileIdentity(targetProfileId)
        : await createDeviceIdentity()
      recoveredIdentity = nextIdentity
      set({ identity: nextIdentity })
      return nextIdentity
    })
    return { context, resolvedIdentity: () => recoveredIdentity ?? context.identity }
  }

  async function performSwitchServerProfile(
    profileId: string,
    isCurrent: () => boolean = () => true,
  ): Promise<'switched' | 'reauth' | 'failed'> {
    if (!isCurrent()) return 'failed'
    const profiles = get().serverProfiles
    const target = profiles.find(p => p.id === profileId)
    if (target === undefined) {
      if (isCurrent()) set({ busyAction: undefined })
      return 'failed'
    }
    if (profileId === get().activeServerProfileId && !get().reauthRequired) {
      if (isCurrent()) set({ busyAction: undefined })
      return 'switched'
    }
    const previousActiveProfileId = get().activeServerProfileId
    try {
      const [nextIdentity, favoriteWorkspaces, recentWorkspaces, lastConnectedDeviceId] = await Promise.all([
        loadOrCreateProfileIdentity(target.id),
        loadProfileFavoriteWorkspaces(target.id),
        loadProfileRecentWorkspaces(target.id),
        loadProfileLastConnectedDeviceId(target.id),
      ])
      if (!isCurrent()) return 'failed'
      const creds = await loadProfileCredentials(target.id, target.baseUrl, nextIdentity.deviceId)
      if (!isCurrent()) return 'failed'
      const hasValidCreds = creds !== undefined && creds.refreshTokenExpiresAt > Date.now() + 30_000
      const nextConfig = toServerConfig(target)
      const previousConfig = get().config
      await persistProfileIndex(target.id, profiles)
      let configSaved = false
      let readyToPublish = false
      try {
        if (!isCurrent()) return 'failed'
        await saveServerConfig(nextConfig)
        configSaved = true
        if (!isCurrent()) return 'failed'
        await get().disconnect()
        if (!isCurrent()) return 'failed'
        useAttentionStore.getState().reset()
        await serverSession.invalidateSession()
        if (!isCurrent()) return 'failed'
        readyToPublish = true
      } finally {
        // Restore selection before the queued account operation can run.
        if (!readyToPublish) {
          await persistProfileIndex(previousActiveProfileId, profiles)
          if (configSaved) {
            if (previousConfig === undefined) await clearServerConfig()
            else await saveServerConfig(previousConfig)
          }
        }
      }
      setActiveProfileId(target.id)
      set({
        config: nextConfig,
        activeServerProfileId: target.id,
        account: hasValidCreds ? (target.account ?? creds?.account) : undefined,
        identity: nextIdentity,
        devices: [],
        favoriteWorkspaces,
        recentWorkspaces,
        lastConnectedDeviceId,
        pendingAutoConnectDeviceId: undefined,
        pendingOAuthBaseUrl: undefined,
        pendingOAuthLoginMethod: undefined,
        authPhase: hasValidCreds ? 'complete' : 'idle',
        reauthRequired: !hasValidCreds,
        busyAction: undefined,
        error: undefined,
      })
      return hasValidCreds ? 'switched' : 'reauth'
    } catch (error) {
      if (isCurrent()) {
        setActiveProfileId(previousActiveProfileId)
        set({ busyAction: undefined, error: friendlyError(error) })
      }
      return 'failed'
    }
  }

  const actions: AccountActions = {
    async bootstrap() {
      set({ bootPhase: 'loading', error: undefined, pendingAutoConnectDeviceId: undefined, reauthRequired: false })
      try {
        const profileIndex = await loadServerProfileIndex()
        const activeProfile = profileIndex.activeProfileId !== undefined
          ? profileIndex.profiles.find(p => p.id === profileIndex.activeProfileId)
          : undefined
        setActiveProfileId(activeProfile?.id)
        const config = profileIndex.migrated
          ? (activeProfile !== undefined ? toServerConfig(activeProfile) : undefined)
          : await loadServerConfig()
        const [identity, transportPreference, languagePreference, themePreference, highContrastPreference, chatAppearance, activityDockMode, quickPromptActionMode, busySendMode, memberShortcutScopes, membershipLinkHiddenUntil, statusBarVisible, favoriteWorkspaces, recentWorkspaces, lastConnectedDeviceId, defaultPermissionPreset, compactHistory, hapticsEnabled] = await Promise.all([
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
        set({
          config,
          serverProfiles: profileIndex.profiles,
          activeServerProfileId: activeProfile?.id,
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
      await serverSession.clearCredentials(clearDeviceCredentials)
      const config = get().config
      const nextConfig = config === undefined
        ? undefined
        : { baseUrl: config.baseUrl, ...(config.loginMethod === undefined ? {} : { loginMethod: config.loginMethod }) }
      if (nextConfig !== undefined) await saveServerConfig(nextConfig)
      const activeId = get().activeServerProfileId
      const profiles = get().serverProfiles
      let nextProfiles = profiles
      if (activeId !== undefined) {
        const now = Date.now()
        nextProfiles = profiles.map(p => p.id === activeId
          ? { id: p.id, name: p.name, baseUrl: p.baseUrl, ...(p.loginMethod !== undefined ? { loginMethod: p.loginMethod } : {}), createdAt: p.createdAt, updatedAt: now }
          : p)
        await persistProfileIndex(activeId, nextProfiles)
      }
      set({
        config: nextConfig,
        serverProfiles: nextProfiles,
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
        const profiles = get().serverProfiles
        const existing = profiles.find(p => p.baseUrl === baseUrl)
        if (existing !== undefined) {
          if (existing.id === get().activeServerProfileId) {
            set({ busyAction: undefined })
            return baseUrl
          }
          const previousActiveProfileId = get().activeServerProfileId
          const [nextIdentity, favoriteWorkspaces, recentWorkspaces, lastConnectedDeviceId] = await Promise.all([
            loadOrCreateProfileIdentity(existing.id),
            loadProfileFavoriteWorkspaces(existing.id),
            loadProfileRecentWorkspaces(existing.id),
            loadProfileLastConnectedDeviceId(existing.id),
          ])
          const creds = await loadProfileCredentials(existing.id, existing.baseUrl, nextIdentity.deviceId)
          const hasValidCreds = creds !== undefined && creds.refreshTokenExpiresAt > Date.now() + 30_000
          const nextConfig = toServerConfig(existing)
          await persistProfileIndex(existing.id, profiles)
          try {
            await saveServerConfig(nextConfig)
          } catch (error) {
            await persistProfileIndex(previousActiveProfileId, profiles).catch(() => {})
            throw error
          }
          await get().disconnect()
          useAttentionStore.getState().reset()
          await serverSession.invalidateSession()
          setActiveProfileId(existing.id)
          set({
            config: nextConfig,
            activeServerProfileId: existing.id,
            account: hasValidCreds ? (existing.account ?? creds?.account) : undefined,
            identity: nextIdentity,
            devices: [],
            favoriteWorkspaces,
            recentWorkspaces,
            lastConnectedDeviceId,
            pendingAutoConnectDeviceId: undefined,
            pendingOAuthBaseUrl: undefined,
            pendingOAuthLoginMethod: undefined,
            reauthRequired: !hasValidCreds,
            authPhase: hasValidCreds ? 'complete' : 'idle',
            busyAction: undefined,
          })
          return baseUrl
        }
        if (baseUrl !== get().config?.baseUrl) {
          const previousActiveProfileId = get().activeServerProfileId
          const now = Date.now()
          const newProfile: ServerProfile = {
            id: createProfileId(),
            name: defaultServerProfileName(baseUrl),
            baseUrl,
            createdAt: now,
            updatedAt: now,
          }
          const nextProfiles = [...profiles, newProfile]
          const config = { baseUrl }
          const nextIdentity = await loadOrCreateProfileIdentity(newProfile.id)
          try {
            await persistProfileIndex(newProfile.id, nextProfiles)
          } catch (error) {
            await clearProfileStorage(newProfile.id).catch(() => {})
            throw error
          }
          try {
            await saveServerConfig(config)
          } catch (error) {
            await persistProfileIndex(previousActiveProfileId, profiles)
            await clearProfileStorage(newProfile.id).catch(() => {})
            throw error
          }
          await get().disconnect()
          useAttentionStore.getState().reset()
          await serverSession.invalidateSession()
          setActiveProfileId(newProfile.id)
          set({
            config,
            serverProfiles: nextProfiles,
            activeServerProfileId: newProfile.id,
            identity: nextIdentity,
            account: undefined,
            devices: [],
            favoriteWorkspaces: [],
            recentWorkspaces: [],
            lastConnectedDeviceId: undefined,
            pendingAutoConnectDeviceId: undefined,
            pendingOAuthBaseUrl: undefined,
            pendingOAuthLoginMethod: undefined,
            reauthRequired: true,
            authPhase: 'idle',
          })
        }
        set({ busyAction: undefined })
        return baseUrl
      } catch (error) {
        set({ busyAction: undefined, error: friendlyError(error) })
        return undefined
      }
    },

    async addServerProfile(input) {
      set({ error: undefined })
      let baseUrl: string
      try {
        baseUrl = normalizeServerUrl(input.baseUrl)
      } catch (error) {
        set({ error: friendlyError(error) })
        return undefined
      }
      const profiles = get().serverProfiles
      if (profiles.some(p => p.baseUrl === baseUrl)) {
        set({ error: zhCN.serverProfiles.duplicateUrl })
        return undefined
      }
      const now = Date.now()
      const profile: ServerProfile = {
        id: createProfileId(),
        name: input.name?.trim() || defaultServerProfileName(baseUrl),
        baseUrl,
        createdAt: now,
        updatedAt: now,
      }
      const nextProfiles = [...profiles, profile]
      try {
        await persistProfileIndex(get().activeServerProfileId, nextProfiles)
      } catch (error) {
        set({ error: friendlyError(error) })
        return undefined
      }
      set({ serverProfiles: nextProfiles, error: undefined })
      return profile
    },

    async updateServerProfile(profileId, patch) {
      set({ error: undefined })
      const profiles = get().serverProfiles
      const existing = profiles.find(p => p.id === profileId)
      if (existing === undefined) return false

      let nextBaseUrl = existing.baseUrl
      if (patch.baseUrl !== undefined) {
        try {
          nextBaseUrl = normalizeServerUrl(patch.baseUrl)
        } catch (error) {
          set({ error: friendlyError(error) })
          return false
        }
      }
      const urlChanged = nextBaseUrl !== existing.baseUrl
      if (urlChanged && profiles.some(p => p.id !== profileId && p.baseUrl === nextBaseUrl)) {
        set({ error: zhCN.serverProfiles.duplicateUrl })
        return false
      }
      const nextName = patch.name !== undefined
        ? (patch.name.trim() || defaultServerProfileName(nextBaseUrl))
        : existing.name
      const now = Date.now()
      const activeProfileIdSnapshot = get().activeServerProfileId
      const isActive = activeProfileIdSnapshot === profileId

      if (!urlChanged) {
        const updated: ServerProfile = { ...existing, name: nextName, updatedAt: now }
        const nextProfiles = profiles.map(p => p.id === profileId ? updated : p)
        try {
          await persistProfileIndex(activeProfileIdSnapshot, nextProfiles)
        } catch (error) {
          set({ error: friendlyError(error) })
          return false
        }
        set({ serverProfiles: nextProfiles, error: undefined })
        return true
      }

      // Allocate a new profile ID and commit the index before cleaning up the
      // old profile so cleanup failures can never leak old data into the new URL.
      const nextProfileId = createProfileId()
      const nextIdentity = generateDeviceIdentity()
      const updated: ServerProfile = {
        id: nextProfileId,
        name: nextName,
        baseUrl: nextBaseUrl,
        createdAt: existing.createdAt,
        updatedAt: now,
      }
      const nextProfiles = profiles.map(p => p.id === profileId ? updated : p)
      const nextActiveProfileId = isActive ? nextProfileId : activeProfileIdSnapshot
      const nextConfig = toServerConfig(updated)
      try {
        await saveProfileIdentity(nextProfileId, nextIdentity)
        try {
          await persistProfileIndex(nextActiveProfileId, nextProfiles)
        } catch (error) {
          await clearProfileStorage(nextProfileId).catch(() => {})
          throw error
        }
        if (isActive) {
          try {
            await saveServerConfig(nextConfig)
          } catch (error) {
            await persistProfileIndex(activeProfileIdSnapshot, profiles).catch(() => {})
            await clearProfileStorage(nextProfileId).catch(() => {})
            throw error
          }
        }
      } catch (error) {
        set({ error: friendlyError(error) })
        return false
      }

      if (isActive) {
        await get().disconnect()
        useAttentionStore.getState().reset()
        await serverSession.invalidateSession()
        setActiveProfileId(nextProfileId)
      }
      let cleanupError: string | undefined
      try {
        await clearProfileStorage(profileId)
      } catch (error) {
        cleanupError ??= friendlyError(error)
      }
      try {
        await clearBrowseMemoryForServer(existing.baseUrl)
      } catch (error) {
        cleanupError ??= friendlyError(error)
      }

      if (isActive) {
        set({
          serverProfiles: nextProfiles,
          activeServerProfileId: nextProfileId,
          config: nextConfig,
          account: undefined,
          identity: nextIdentity,
          devices: [],
          favoriteWorkspaces: [],
          recentWorkspaces: [],
          lastConnectedDeviceId: undefined,
          pendingAutoConnectDeviceId: undefined,
          pendingOAuthBaseUrl: undefined,
          pendingOAuthLoginMethod: undefined,
          reauthRequired: true,
          authPhase: 'idle',
          error: cleanupError,
        })
      } else {
        set({ serverProfiles: nextProfiles, error: cleanupError })
      }
      return true
    },

    async deleteServerProfile(profileId) {
      set({ error: undefined })
      const profiles = get().serverProfiles
      const existing = profiles.find(p => p.id === profileId)
      if (existing === undefined) return false
      const activeProfileIdSnapshot = get().activeServerProfileId
      const wasActive = activeProfileIdSnapshot === profileId
      const remaining = profiles.filter(p => p.id !== profileId)

      if (!wasActive) {
        try {
          await persistProfileIndex(activeProfileIdSnapshot, remaining)
        } catch (error) {
          set({ error: friendlyError(error) })
          return false
        }
        let cleanupError: string | undefined
        try {
          await clearProfileStorage(profileId)
        } catch (error) {
          cleanupError ??= friendlyError(error)
        }
        try {
          await clearBrowseMemoryForServer(existing.baseUrl)
        } catch (error) {
          cleanupError ??= friendlyError(error)
        }
        set({ serverProfiles: remaining, error: cleanupError })
        return true
      }

      if (remaining.length === 0) {
        try {
          await persistProfileIndex(undefined, [])
          await clearServerConfig()
        } catch (error) {
          await persistProfileIndex(activeProfileIdSnapshot, profiles).catch(() => {})
          set({ error: friendlyError(error) })
          return false
        }
        await get().disconnect()
        useAttentionStore.getState().reset()
        await serverSession.invalidateSession()
        let cleanupError: string | undefined
        try {
          await clearProfileStorage(profileId)
        } catch (error) {
          cleanupError ??= friendlyError(error)
        }
        try {
          await clearBrowseMemoryForServer(existing.baseUrl)
        } catch (error) {
          cleanupError ??= friendlyError(error)
        }
        setActiveProfileId(undefined)
        const nextIdentity = await loadOrCreateIdentity()
        const transportPreference = get().transportPreference
        set({
          ...initialData(),
          transportPreference,
          serverProfiles: [],
          activeServerProfileId: undefined,
          identity: nextIdentity,
          reauthRequired: false,
          error: cleanupError,
          bootPhase: 'ready',
        })
        return true
      }

      const nextProfile = remaining[0]!
      const nextConfig = toServerConfig(nextProfile)
      let nextIdentity: AppState['identity']
      let favoriteWorkspaces: WorkspaceShortcut[]
      let recentWorkspaces: WorkspaceShortcut[]
      let lastConnectedDeviceId: string | undefined
      let hasValidCreds = false
      let credsAccount: string | undefined
      try {
        ;[nextIdentity, favoriteWorkspaces, recentWorkspaces, lastConnectedDeviceId] = await Promise.all([
          loadOrCreateProfileIdentity(nextProfile.id),
          loadProfileFavoriteWorkspaces(nextProfile.id),
          loadProfileRecentWorkspaces(nextProfile.id),
          loadProfileLastConnectedDeviceId(nextProfile.id),
        ])
        const creds = await loadProfileCredentials(nextProfile.id, nextProfile.baseUrl, nextIdentity.deviceId)
        hasValidCreds = creds !== undefined && creds.refreshTokenExpiresAt > Date.now() + 30_000
        credsAccount = creds?.account
        await persistProfileIndex(nextProfile.id, remaining)
        try {
          await saveServerConfig(nextConfig)
        } catch (error) {
          await persistProfileIndex(activeProfileIdSnapshot, profiles).catch(() => {})
          throw error
        }
      } catch (error) {
        set({ error: friendlyError(error) })
        return false
      }
      await get().disconnect()
      useAttentionStore.getState().reset()
      await serverSession.invalidateSession()
      let cleanupError: string | undefined
      try {
        await clearProfileStorage(profileId)
      } catch (error) {
        cleanupError ??= friendlyError(error)
      }
      try {
        await clearBrowseMemoryForServer(existing.baseUrl)
      } catch (error) {
        cleanupError ??= friendlyError(error)
      }
      setActiveProfileId(nextProfile.id)
      const transportPreference = get().transportPreference
      set({
        ...initialData(),
        transportPreference,
        serverProfiles: remaining,
        activeServerProfileId: nextProfile.id,
        config: nextConfig,
        account: hasValidCreds ? (nextProfile.account ?? credsAccount) : undefined,
        identity: nextIdentity,
        favoriteWorkspaces,
        recentWorkspaces,
        lastConnectedDeviceId,
        authPhase: hasValidCreds ? 'complete' : 'idle',
        reauthRequired: !hasValidCreds,
        error: cleanupError,
        bootPhase: 'ready',
      })
      return true
    },

    switchServerProfile(profileId) {
      return performSwitchServerProfile(profileId)
    },

    async configureServer(input, email, password, verification) {
      set({ busyAction: passwordLoginChannel.busyAction, error: undefined })
      try {
        const { context, resolvedIdentity } = await createSignInContext(input)
        const outcome = await loginFlow.signInWith(passwordLoginChannel, context, verification ?? { email, password })
        return await finalizeLogin(set, get, context.baseUrl, outcome, resolvedIdentity())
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
        const { context, resolvedIdentity } = await createSignInContext(baseUrl)
        const outcome = await loginFlow.completeRedirect(channel, context, token)
        return await finalizeLogin(set, get, context.baseUrl, outcome, resolvedIdentity())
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
        const { context, resolvedIdentity } = await createSignInContext(baseUrl)
        const outcome = await loginFlow.completeRedirect(redirectLoginChannelFor(method), context, token)
        return await finalizeLogin(set, get, context.baseUrl, outcome, resolvedIdentity())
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
            for (const deviceId of result.missingTrustedDeviceIds) {
              if (!current()) return
              await forgetHost(deviceId)
              if (!current()) return
              await clearCodexPermissionPresets(deviceId)
            }
          })
          if (!current()) return
          recentDirectory = { at: performance.now(), current: sameAccount }
          pruneHiddenOfflineHosts(hostListScope(config), new Set(result.devices.map(device => device.deviceId)))
          const directoryError = result.keyMismatchDeviceIds?.length ? zhCN.devices.identityChangedError : undefined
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
          if (directoryRequest === refresh) {
            directoryRequest = undefined
            directoryFlight = undefined
            set({ startupHostName: undefined })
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
      set({ busyAction: `rename-device:${deviceId}`, error: undefined })
      let authenticated
      try {
        authenticated = await exclusive(async () => current()
          ? serverSession.authenticate(config.baseUrl, identity) : undefined)
      } catch (error) {
        if (!current()) return false
        set({ busyAction: undefined, error: friendlyError(error) })
        if (isSessionAuthError(error)) await get().requireReauth(friendlyError(error))
        return false
      }
      if (!current() || authenticated === undefined) return false
      try {
        const { api } = authenticated
        const renamed = await api.renameAccountDevice(deviceId, trimmed)
        // Ignore an old account's response after sign-out or server switching.
        if (!current()) return false
        invalidateDirectory()
        const updateShortcut = (item: WorkspaceShortcut) => item.deviceId === deviceId
          ? { ...item, deviceName: renamed.name }
          : item
        const favoriteWorkspaces = get().favoriteWorkspaces.map(updateShortcut)
        const recentWorkspaces = get().recentWorkspaces.map(updateShortcut)
        set(state => ({
          devices: state.devices.map(device => device.deviceId === deviceId ? { ...device, name: renamed.name } : device),
          selectedDevice: state.selectedDevice?.deviceId === deviceId
            ? { ...state.selectedDevice, name: renamed.name }
            : state.selectedDevice,
          favoriteWorkspaces,
          recentWorkspaces,
        }))
        await exclusive(async () => {
          if (!current()) return
          await saveFavoriteWorkspaces(favoriteWorkspaces)
          if (current()) await saveRecentWorkspaces(recentWorkspaces)
        })
        if (!current()) return false
        set({ busyAction: undefined })
        return true
      } catch (error) {
        if (!current()) return false
        set({ busyAction: undefined, error: friendlyError(error) })
        // The rejection can describe the target Host, even when this phone is still authorized.
        return false
      }
    },

    async forgetDevice(deviceId) {
      const { config, identity } = get()
      if (config === undefined || identity === undefined) return false
      set({ busyAction: `forget:${deviceId}`, error: undefined })
      try {
        const { api } = await serverSession.authenticate(config.baseUrl, identity)
        await api.removeAccountDevice(deviceId)
        invalidateDirectory()
        if (get().selectedDevice?.deviceId === deviceId) await get().disconnect()
        await forgetHost(deviceId)
        useAttentionStore.getState().evictHost(deviceId)
        await clearCodexPermissionPresets(deviceId)
        const clearedLast = get().lastConnectedDeviceId === deviceId
        if (clearedLast) await clearLastConnectedDeviceId()
        const favoriteWorkspaces = get().favoriteWorkspaces.filter(item => item.deviceId !== deviceId)
        if (favoriteWorkspaces.length !== get().favoriteWorkspaces.length) {
          await saveFavoriteWorkspaces(favoriteWorkspaces)
        }
        const recentWorkspaces = get().recentWorkspaces.filter(item => item.deviceId !== deviceId)
        if (recentWorkspaces.length !== get().recentWorkspaces.length) {
          await saveRecentWorkspaces(recentWorkspaces)
        }
        set(state => ({
          devices: state.devices.filter(device => device.deviceId !== deviceId),
          favoriteWorkspaces,
          recentWorkspaces,
          lastConnectedDeviceId: clearedLast ? undefined : state.lastConnectedDeviceId,
          pendingAutoConnectDeviceId: state.pendingAutoConnectDeviceId === deviceId
            ? undefined
            : state.pendingAutoConnectDeviceId,
          busyAction: undefined,
        }))
        return true
      } catch (error) {
        set({ busyAction: undefined, error: friendlyError(error) })
        return false
      }
    },

    async resetLocalData() {
      await get().disconnect()
      useAttentionStore.getState().reset()
      await clearDownloads().catch(() => {})
      await clearBrowseMemory()
      await serverSession.clearCredentials(clearLocalData)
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
      const { config, identity, activeServerProfileId, serverProfiles } = get()
      let cleanupError: string | undefined
      await get().disconnect()
      useAttentionStore.getState().reset()
      await clearDownloads().catch(() => {})
      if (config !== undefined) {
        try {
          await clearBrowseMemoryForServer(config.baseUrl)
        } catch (error) {
          cleanupError ??= friendlyError(error)
        }
      }
      if (config !== undefined && identity !== undefined) {
        try {
          const { api } = await serverSession.authenticate(config.baseUrl, identity)
          await api.removeSelf()
        } catch {
          // Local sign-out must still complete if the server is unavailable.
        }
      }
      if (activeServerProfileId !== undefined) {
        const transportPreference = get().transportPreference
        try {
          const trustedHosts = await loadProfileTrustedHosts(activeServerProfileId)
          for (const host of trustedHosts) {
            await clearCodexPermissionPresets(host.deviceId)
          }
        } catch (error) {
          cleanupError ??= friendlyError(error)
        }

        const now = Date.now()
        const existingProfile = serverProfiles.find(p => p.id === activeServerProfileId)
        const nextConfig = config === undefined ? undefined : { baseUrl: config.baseUrl }
        let resolvedProfileId = activeServerProfileId
        let resolvedProfiles = serverProfiles
        let nextIdentity: AppState['identity'] = generateDeviceIdentity()

        if (existingProfile !== undefined) {
          // Rotate to a fresh profile ID before clearing the old one so any
          // failed deletion stays outside activeIds and is retried on startup.
          const candidateId = createProfileId()
          const rotatedProfile: ServerProfile = {
            id: candidateId,
            name: existingProfile.name,
            baseUrl: existingProfile.baseUrl,
            createdAt: existingProfile.createdAt,
            updatedAt: now,
          }
          const candidateProfiles = serverProfiles.map(p => p.id === activeServerProfileId ? rotatedProfile : p)
          try {
            await saveProfileIdentity(candidateId, nextIdentity)
            try {
              await persistProfileIndex(candidateId, candidateProfiles)
            } catch (error) {
              await clearProfileStorage(candidateId).catch(() => {})
              throw error
            }
            if (nextConfig !== undefined) {
              try {
                await saveServerConfig(nextConfig)
              } catch (error) {
                await persistProfileIndex(activeServerProfileId, serverProfiles).catch(() => {})
                await clearProfileStorage(candidateId).catch(() => {})
                throw error
              }
            }
            resolvedProfileId = candidateId
            resolvedProfiles = candidateProfiles
          } catch (error) {
            cleanupError ??= friendlyError(error)
          }
        }

        await serverSession.invalidateSession()
        try {
          await clearProfileStorage(activeServerProfileId)
        } catch (error) {
          cleanupError ??= friendlyError(error)
        }
        if (resolvedProfileId === activeServerProfileId) {
          try {
            nextIdentity = await loadOrCreateProfileIdentity(activeServerProfileId)
          } catch (error) {
            cleanupError ??= friendlyError(error)
          }
        }
        setActiveProfileId(resolvedProfileId)
        set({
          ...initialData(),
          transportPreference,
          serverProfiles: resolvedProfiles,
          activeServerProfileId: resolvedProfileId,
          config: nextConfig,
          identity: nextIdentity,
          lastConnectedDeviceId: undefined,
          pendingAutoConnectDeviceId: undefined,
          reauthRequired: nextConfig !== undefined,
          error: cleanupError,
          bootPhase: 'ready',
        })
        return
      }
      const transportPreference = get().transportPreference
      try {
        await serverSession.clearCredentials(clearDeviceCredentials)
      } catch (error) {
        cleanupError ??= friendlyError(error)
      }
      let nextIdentity = get().identity
      try {
        nextIdentity = await loadOrCreateIdentity()
      } catch (error) {
        cleanupError ??= friendlyError(error)
      }
      set({
        ...initialData(),
        transportPreference,
        identity: nextIdentity,
        lastConnectedDeviceId: undefined,
        pendingAutoConnectDeviceId: undefined,
        reauthRequired: false,
        error: cleanupError,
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
    selectServer: async input => {
      const generation = accountGeneration + 1
      const saved = await redirect(() => actions.selectServer(input))
      if (saved !== undefined && generation === accountGeneration && !get().reauthRequired && accountChanges === 0) {
        await get().refreshDevices()
      }
      return saved
    },
    addServerProfile: input => exclusive(() => actions.addServerProfile(input)),
    updateServerProfile: (profileId, patch) => {
      const existing = get().serverProfiles.find(p => p.id === profileId)
      let urlChanged = false
      if (existing !== undefined && patch.baseUrl !== undefined) {
        try {
          urlChanged = normalizeServerUrl(patch.baseUrl) !== existing.baseUrl
        } catch {
          urlChanged = false
        }
      }
      if (urlChanged && profileId === get().activeServerProfileId) {
        return change(() => actions.updateServerProfile(profileId, patch))
      }
      return exclusive(() => actions.updateServerProfile(profileId, patch))
    },
    deleteServerProfile: async profileId => {
      if (profileId === get().activeServerProfileId) {
        const hasRemaining = get().serverProfiles.some(p => p.id !== profileId)
        const generation = accountGeneration + 1
        const ok = await change(() => actions.deleteServerProfile(profileId))
        if (ok && hasRemaining && generation === accountGeneration && !get().reauthRequired && accountChanges === 0) {
          await get().refreshDevices()
        }
        return ok
      }
      return exclusive(() => actions.deleteServerProfile(profileId))
    },
    switchServerProfile: async profileId => {
      const target = get().serverProfiles.find(p => p.id === profileId)
      if (target === undefined) return 'failed'
      if (profileId === get().activeServerProfileId && !get().reauthRequired) return 'switched'
      const probeSeq = ++switchProbeSeq
      const startGeneration = accountGeneration
      const startActiveId = get().activeServerProfileId
      const isProbeCurrent = () =>
        probeSeq === switchProbeSeq
        && startGeneration === accountGeneration
        && accountChanges === 0
        && get().activeServerProfileId === startActiveId
      set({ busyAction: 'server', error: undefined })
      try {
        await new RemoteServerApi(target.baseUrl).health()
      } catch (error) {
        if (!isProbeCurrent()) return 'failed'
        set({ busyAction: undefined, error: friendlyError(error) })
        return 'failed'
      }
      if (!isProbeCurrent()) return 'failed'
      const generation = accountGeneration + 1
      let result: 'switched' | 'reauth' | 'failed'
      try {
        result = await change(() => performSwitchServerProfile(profileId, () => generation === accountGeneration))
      } catch (error) {
        if (generation === accountGeneration) {
          set({ busyAction: undefined, error: friendlyError(error) })
        }
        return 'failed'
      }
      if (generation !== accountGeneration || get().activeServerProfileId !== profileId) {
        return 'failed'
      }
      if (result === 'switched' && accountChanges === 0) {
        await get().refreshDevices()
        if (get().activeServerProfileId !== profileId) return 'failed'
        if (get().reauthRequired) return 'reauth'
        if (generation !== accountGeneration) return 'failed'
      }
      return result
    },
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
  get: () => AppState,
  baseUrl: string,
  outcome: LoginOutcome,
  targetIdentity?: AppState['identity'],
): Promise<boolean> {
  const config: ServerConfig = {
    baseUrl,
    account: outcome.account,
    loginMethod: outcome.loginMethod,
  }
  const now = Date.now()
  const profiles = get().serverProfiles
  const previousActiveProfileId = get().activeServerProfileId
  const existing = profiles.find(p => p.baseUrl === baseUrl)
  let profileId: string
  let nextProfiles: ServerProfile[]
  if (existing !== undefined) {
    profileId = existing.id
    const updated: ServerProfile = {
      ...existing,
      account: outcome.account,
      loginMethod: outcome.loginMethod,
      updatedAt: now,
    }
    nextProfiles = profiles.map(p => p.id === existing.id ? updated : p)
  } else {
    profileId = createProfileId()
    const created: ServerProfile = {
      id: profileId,
      name: defaultServerProfileName(baseUrl),
      baseUrl,
      account: outcome.account,
      loginMethod: outcome.loginMethod,
      createdAt: now,
      updatedAt: now,
    }
    nextProfiles = [...profiles, created]
  }
  // Preload profile state before mutating persistence or activeProfileId so a
  // read failure never leaves an uncommitted profile active for the next retry.
  const [favoriteWorkspaces, recentWorkspaces, lastConnectedDeviceId] = await Promise.all([
    loadProfileFavoriteWorkspaces(profileId),
    loadProfileRecentWorkspaces(profileId),
    loadProfileLastConnectedDeviceId(profileId),
  ])
  if (existing === undefined) {
    await adoptLegacyCredentialsToProfile(profileId, baseUrl, targetIdentity, { deleteLegacy: false })
  }
  try {
    await persistProfileIndex(profileId, nextProfiles)
    try {
      await saveServerConfig(config)
    } catch (error) {
      await persistProfileIndex(previousActiveProfileId, profiles).catch(() => {})
      throw error
    }
  } catch (error) {
    if (existing === undefined) {
      await clearProfileStorage(profileId).catch(() => {})
    }
    throw error
  }
  if (existing === undefined) {
    try {
      await clearLegacyCredentials()
    } catch {
      // Best-effort cleanup after profile index commit.
    }
  }
  setActiveProfileId(profileId)
  set({
    config,
    serverProfiles: nextProfiles,
    activeServerProfileId: profileId,
    ...(targetIdentity !== undefined ? { identity: targetIdentity } : {}),
    account: outcome.account,
    favoriteWorkspaces,
    recentWorkspaces,
    lastConnectedDeviceId,
    busyAction: undefined,
    devices: [],
    authPhase: 'complete',
    reauthRequired: false,
    error: undefined,
  })
  return true
}
