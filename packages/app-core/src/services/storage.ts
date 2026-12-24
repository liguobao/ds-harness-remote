import { GATEWAY_CACHE_MS } from '@ds-harness-remote/protocol'
import { generateKeyPair } from '@ds-harness-remote/crypto'
import * as Application from 'expo-application'
import * as Crypto from 'expo-crypto'
import * as Device from 'expo-device'
import * as SecureStore from 'expo-secure-store'
import { Platform } from 'react-native'
import { isLanguagePreference, messageCatalogs, strings, type LanguagePreference } from '../locales/i18n'
import type { Messages } from '../locales/types'
import zhCN from '../locales/zh-CN'
import { isActivityDockMode, isThemePreference, normalizeChatAppearance, parseHighContrastPreference, type ActivityDockMode, type ChatAppearance, type HighContrastPreference, type ThemePreference } from '../ui/theme'
import { isBusySendMode, isQuickPromptActionMode, type BusySendMode, type QuickPromptActionMode } from '../screens/chat/composer-gate'
import { defaultServerProfileName } from '../lib/server-url'
import type { AgentBackend, CodexPermissionPreset, DefaultPermissionPreset, DeviceCredentials, DeviceIdentity, RemoteDevice, ServerConfig, ServerProfile, WorkspaceShortcut } from '../types'

/** Durable compaction attempt shape shared with `compaction-store`. */
export interface StoredCompactionRecord {
  sessionId: string
  requestId: string
  operationId?: string
  state: string
  updatedAt: number
}

const KEYS = {
  config: 'dshremote.server.v1',
  serverProfiles: 'dshremote.server-profiles.v1',
  pendingProfileCleanups: 'dshremote.server-profiles-cleanup.v1',
  identity: 'dshremote.identity.v1',
  credentials: 'dshremote.credentials.v1',
  trustedHosts: 'dshremote.trusted-hosts.v1',
  /** Remembered host for `resolveAutoConnectDevice`; boot routing no longer consumes it. */
  lastConnectedDeviceId: 'dshremote.last-connected-device.v1',
  transportPreference: 'dshremote.transport-preference.v1',
  languagePreference: 'dshremote.language-preference.v1',
  themePreference: 'dshremote.theme-preference.v1',
  highContrast: 'dshremote.high-contrast.v1',
  chatAppearance: 'dshremote.chat-appearance.v1',
  activityDockMode: 'dshremote.activity-dock-mode.v1',
  quickPromptActionMode: 'dshremote.quick-prompt-action-mode.v1',
  busySendMode: 'dshremote.busy-send-mode.v1',
  hapticsEnabled: 'dshremote.haptics.v1',
  compactHistory: 'dshremote.compact-history.v1',
  memberShortcutScopes: 'dshremote.member-shortcut-scopes.v1',
  membershipLinkHiddenUntil: 'dshremote.membership-link-hidden.v1',
  statusBarVisible: 'dshremote.status-bar-visible.v1',
  hostConnectionExpanded: 'dshremote.host-connection-expanded.v1',
  defaultPermissionPreset: 'dshremote.default-permission-preset.v1',
  collapsedWorkspaces: 'dshremote.collapsed-workspaces.v1',
  hostSessionsDrawer: 'dshremote.host-sessions-drawer.v1',
  workspaceBackends: 'dshremote.workspace-backends.v1',
  codexPermissionPresets: 'dshremote.codex-permission-presets.v1',
  favoriteWorkspaces: 'dshremote.favorite-workspaces.v1',
  recentWorkspaces: 'dshremote.recent-workspaces.v1',
  customPrompts: 'dshremote.custom-prompts.v1',
  compactions: 'dshremote.compactions.v1',
} as const

const secureOptions: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
}

export interface ServerProfileIndex {
  activeProfileId?: string
  profiles: ServerProfile[]
  migrated?: boolean
}

const PROFILE_ID_RE = /^[a-zA-Z0-9._-]+$/

let activeProfileId: string | undefined

export function getActiveProfileId(): string | undefined {
  return activeProfileId
}

export function setActiveProfileId(id: string | undefined): void {
  if (id !== undefined && !PROFILE_ID_RE.test(id)) {
    throw new Error('Invalid server profile id.')
  }
  activeProfileId = id
}

function profileKeys(id: string) {
  if (!PROFILE_ID_RE.test(id)) {
    throw new Error('Invalid server profile id.')
  }
  return {
    identity: `dshremote.p.${id}.identity.v1`,
    credentials: `dshremote.p.${id}.credentials.v1`,
    trustedHosts: `dshremote.p.${id}.trusted-hosts.v1`,
    lastConnectedDeviceId: `dshremote.p.${id}.last-device.v1`,
    favoriteWorkspaces: `dshremote.p.${id}.favorites.v1`,
    recentWorkspaces: `dshremote.p.${id}.recents.v1`,
  } as const
}

function sanitizeServerProfile(value: unknown): ServerProfile | undefined {
  if (!isRecord(value)) return undefined
  const { id, name, baseUrl, account, loginMethod, createdAt, updatedAt } = value
  if (typeof id !== 'string' || !PROFILE_ID_RE.test(id)) return undefined
  if (typeof name !== 'string' || name.trim() === '') return undefined
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') return undefined
  const now = Date.now()
  return {
    id,
    name: name.trim(),
    baseUrl,
    ...(typeof account === 'string' && account.trim() !== '' ? { account } : {}),
    ...(loginMethod === 'oauth' || loginMethod === 'github-oauth' || loginMethod === 'google-oauth' || loginMethod === 'qq-oauth' || loginMethod === 'password' ? { loginMethod } : {}),
    createdAt: typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : now,
    updatedAt: typeof updatedAt === 'number' && Number.isFinite(updatedAt) ? updatedAt : now,
  }
}

async function copySecureKey(from: string, to: string): Promise<void> {
  const raw = await SecureStore.getItemAsync(from, secureOptions)
  if (raw !== null) {
    await SecureStore.setItemAsync(to, raw, secureOptions)
  }
}

async function clearLegacyServerKeys(): Promise<void> {
  await Promise.all([
    KEYS.config,
    KEYS.identity,
    KEYS.credentials,
    KEYS.trustedHosts,
    KEYS.lastConnectedDeviceId,
    KEYS.favoriteWorkspaces,
    KEYS.recentWorkspaces,
  ].map(key => SecureStore.deleteItemAsync(key, secureOptions)))
}

export async function clearServerConfig(): Promise<void> {
  await SecureStore.deleteItemAsync(KEYS.config, secureOptions)
}

async function loadPendingProfileCleanups(): Promise<string[]> {
  const stored = await readJson<unknown>(KEYS.pendingProfileCleanups)
  if (!Array.isArray(stored)) return []
  const seen = new Set<string>()
  for (const item of stored) {
    if (typeof item === 'string' && PROFILE_ID_RE.test(item)) seen.add(item)
  }
  return [...seen]
}

async function savePendingProfileCleanups(ids: readonly string[]): Promise<void> {
  if (ids.length === 0) {
    await SecureStore.deleteItemAsync(KEYS.pendingProfileCleanups, secureOptions)
    return
  }
  await writeJson(KEYS.pendingProfileCleanups, [...ids])
}

async function recordPendingProfileCleanup(profileId: string): Promise<void> {
  if (!PROFILE_ID_RE.test(profileId)) return
  const current = await loadPendingProfileCleanups()
  if (current.includes(profileId)) return
  await savePendingProfileCleanups([...current, profileId])
}

async function removePendingProfileCleanup(profileId: string): Promise<void> {
  const current = await loadPendingProfileCleanups()
  const next = current.filter(id => id !== profileId)
  if (next.length !== current.length) {
    await savePendingProfileCleanups(next)
  }
}

export async function retryPendingProfileCleanups(): Promise<void> {
  const pending = await loadPendingProfileCleanups()
  if (pending.length === 0) return
  const activeIds = new Set<string>()
  const stored = await readJson<unknown>(KEYS.serverProfiles)
  if (isRecord(stored) && Array.isArray(stored.profiles)) {
    for (const item of stored.profiles) {
      if (isRecord(item) && typeof item.id === 'string' && PROFILE_ID_RE.test(item.id)) {
        activeIds.add(item.id)
      }
    }
  }
  const remaining: string[] = []
  for (const id of pending) {
    if (activeIds.has(id)) continue
    const results = await Promise.allSettled(
      Object.values(profileKeys(id)).map(key => SecureStore.deleteItemAsync(key, secureOptions)),
    )
    if (results.some(result => result.status === 'rejected')) {
      remaining.push(id)
    }
  }
  await savePendingProfileCleanups(remaining)
}

export async function loadServerProfileIndex(): Promise<ServerProfileIndex> {
  const stored = await readJson<unknown>(KEYS.serverProfiles)
  if (isRecord(stored) && Array.isArray(stored.profiles)) {
    const profiles = stored.profiles.flatMap(item => {
      const profile = sanitizeServerProfile(item)
      return profile === undefined ? [] : [profile]
    })
    const requestedActive = typeof stored.activeProfileId === 'string' ? stored.activeProfileId : undefined
    const resolvedActive = requestedActive !== undefined && profiles.some(p => p.id === requestedActive)
      ? requestedActive
      : profiles[0]?.id
    activeProfileId = resolvedActive
    await retryPendingProfileCleanups().catch(() => {})
    return {
      ...(resolvedActive !== undefined ? { activeProfileId: resolvedActive } : {}),
      profiles,
      migrated: true,
    }
  }

  const legacyConfig = await loadServerConfig()
  if (legacyConfig === undefined || typeof legacyConfig.baseUrl !== 'string' || legacyConfig.baseUrl.trim() === '') {
    activeProfileId = undefined
    await retryPendingProfileCleanups().catch(() => {})
    return { profiles: [], migrated: false }
  }

  const id = Crypto.randomUUID()
  const target = profileKeys(id)
  // Copy all legacy server-scoped keys before committing the profile index so an
  // interrupted migration retries cleanly on the next launch without data loss.
  await Promise.all([
    copySecureKey(KEYS.identity, target.identity),
    copySecureKey(KEYS.credentials, target.credentials),
    copySecureKey(KEYS.trustedHosts, target.trustedHosts),
    copySecureKey(KEYS.lastConnectedDeviceId, target.lastConnectedDeviceId),
    copySecureKey(KEYS.favoriteWorkspaces, target.favoriteWorkspaces),
    copySecureKey(KEYS.recentWorkspaces, target.recentWorkspaces),
  ])
  const now = Date.now()
  const profile: ServerProfile = {
    id,
    name: defaultServerProfileName(legacyConfig.baseUrl),
    baseUrl: legacyConfig.baseUrl,
    ...(legacyConfig.account !== undefined ? { account: legacyConfig.account } : {}),
    ...(legacyConfig.loginMethod !== undefined ? { loginMethod: legacyConfig.loginMethod } : {}),
    createdAt: now,
    updatedAt: now,
  }
  const index: ServerProfileIndex = { activeProfileId: id, profiles: [profile] }
  await saveServerProfileIndex(index)
  // Clear legacy keys once committed so deleting the migrated profile can never
  // resurrect stale credentials or config on a subsequent launch.
  await clearLegacyServerKeys()
  activeProfileId = id
  return { ...index, migrated: true }
}

export async function saveServerProfileIndex(index: ServerProfileIndex): Promise<void> {
  await writeJson(KEYS.serverProfiles, {
    ...(index.activeProfileId !== undefined ? { activeProfileId: index.activeProfileId } : {}),
    profiles: index.profiles,
  })
}

export async function clearProfileStorage(profileId: string): Promise<void> {
  const keys = profileKeys(profileId)
  const results = await Promise.allSettled(
    Object.values(keys).map(key => SecureStore.deleteItemAsync(key, secureOptions)),
  )
  const firstFailure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
  if (firstFailure !== undefined) {
    await recordPendingProfileCleanup(profileId).catch(() => {})
    throw firstFailure.reason
  }
  await removePendingProfileCleanup(profileId).catch(() => {})
}

export async function clearLegacyCredentials(): Promise<void> {
  await SecureStore.deleteItemAsync(KEYS.credentials, secureOptions)
}

export async function loadServerConfig(): Promise<ServerConfig | undefined> {
  return readJson<ServerConfig>(KEYS.config)
}

export async function saveServerConfig(config: ServerConfig): Promise<void> {
  await writeJson(KEYS.config, config)
}

async function loadOrCreateIdentityAtKey(key: string): Promise<DeviceIdentity> {
  const stored = await readJson<DeviceIdentity>(key)
  if (stored !== undefined) {
    const platform = Platform.OS === 'ios' ? 'ios' : 'android'
    // Repair identities created when the shared mobile client assumed Android.
    // Keep the device ID and keys so existing credentials remain valid.
    if (stored.platform !== platform) {
      stored.platform = platform
      await writeJson(key, stored)
    }
    return stored
  }

  return createDeviceIdentityAtKey(key)
}

export function generateDeviceIdentity(): DeviceIdentity {
  const platform = Platform.OS === 'ios' ? 'ios' : 'android'
  const keyPair = generateKeyPair(Crypto.getRandomBytes(32))
  const model = Device.modelName?.trim()
  const appId = Application.applicationId
  const platformName = platform === 'ios' ? 'iOS' : 'Android'
  const identity: DeviceIdentity = {
    deviceId: Crypto.randomUUID(),
    name: model ? `${model} · DSH Remote` : `${platformName} · DSH Remote`,
    platform,
    publicKey: keyPair.publicKey,
    privateKey: keyPair.privateKey,
  }
  if (appId === null) identity.name = model ?? `${platformName} phone`
  return identity
}

async function createDeviceIdentityAtKey(key: string): Promise<DeviceIdentity> {
  const identity = generateDeviceIdentity()
  await writeJson(key, identity)
  return identity
}

export async function saveProfileIdentity(profileId: string, identity: DeviceIdentity): Promise<void> {
  await writeJson(profileKeys(profileId).identity, identity)
}

export async function adoptLegacyCredentialsToProfile(
  profileId: string,
  serverUrl: string,
  identity?: DeviceIdentity,
  options?: { deleteLegacy?: boolean },
): Promise<void> {
  const target = profileKeys(profileId)
  if (identity !== undefined) {
    await writeJson(target.identity, identity)
  } else {
    await copySecureKey(KEYS.identity, target.identity)
  }
  const legacyCreds = await readJson<DeviceCredentials>(KEYS.credentials)
  if (legacyCreds !== undefined && legacyCreds.serverUrl === serverUrl) {
    await writeJson(target.credentials, legacyCreds)
    if (options?.deleteLegacy !== false) {
      await SecureStore.deleteItemAsync(KEYS.credentials, secureOptions)
    }
  }
}

export async function loadOrCreateProfileIdentity(profileId: string): Promise<DeviceIdentity> {
  return loadOrCreateIdentityAtKey(profileKeys(profileId).identity)
}

export async function createProfileIdentity(profileId: string): Promise<DeviceIdentity> {
  return createDeviceIdentityAtKey(profileKeys(profileId).identity)
}

export async function loadOrCreateIdentity(): Promise<DeviceIdentity> {
  return activeProfileId !== undefined
    ? loadOrCreateProfileIdentity(activeProfileId)
    : loadOrCreateIdentityAtKey(KEYS.identity)
}

export async function createDeviceIdentity(): Promise<DeviceIdentity> {
  return activeProfileId !== undefined
    ? createProfileIdentity(activeProfileId)
    : createDeviceIdentityAtKey(KEYS.identity)
}

async function loadTrustedHostsAtKey(key: string): Promise<RemoteDevice[]> {
  const stored = (await readJson<Array<RemoteDevice & { publicKey?: string }>>(key)) ?? []
  return stored.flatMap(host => {
    const identityKey = host.identityKey ?? host.publicKey
    if (identityKey === undefined || identityKey.length === 0) return []
    const { publicKey: _legacyPublicKey, ...current } = host
    return [{ ...current, identityKey }]
  })
}

export async function loadProfileTrustedHosts(profileId: string): Promise<RemoteDevice[]> {
  return loadTrustedHostsAtKey(profileKeys(profileId).trustedHosts)
}

export async function loadTrustedHosts(): Promise<RemoteDevice[]> {
  return activeProfileId !== undefined
    ? loadProfileTrustedHosts(activeProfileId)
    : loadTrustedHostsAtKey(KEYS.trustedHosts)
}

async function loadCredentialsAtKey(key: string, serverUrl: string, deviceId: string): Promise<DeviceCredentials | undefined> {
  const credentials = await readJson<DeviceCredentials>(key)
  return credentials?.serverUrl === serverUrl && credentials.deviceId === deviceId ? credentials : undefined
}

export async function loadProfileCredentials(profileId: string, serverUrl: string, deviceId: string): Promise<DeviceCredentials | undefined> {
  return loadCredentialsAtKey(profileKeys(profileId).credentials, serverUrl, deviceId)
}

export async function saveProfileCredentials(profileId: string, credentials: DeviceCredentials): Promise<void> {
  await writeJson(profileKeys(profileId).credentials, credentials)
}

export async function clearProfileCredentials(profileId: string): Promise<void> {
  await SecureStore.deleteItemAsync(profileKeys(profileId).credentials, secureOptions)
}

async function findProfileIdByServerUrl(serverUrl: string): Promise<string | undefined> {
  const stored = await readJson<unknown>(KEYS.serverProfiles)
  if (!isRecord(stored) || !Array.isArray(stored.profiles)) return undefined
  for (const item of stored.profiles) {
    const profile = sanitizeServerProfile(item)
    if (profile?.baseUrl === serverUrl) return profile.id
  }
  return undefined
}

async function findProfileUrlById(profileId: string): Promise<string | undefined> {
  const stored = await readJson<unknown>(KEYS.serverProfiles)
  if (!isRecord(stored) || !Array.isArray(stored.profiles)) return undefined
  for (const item of stored.profiles) {
    const profile = sanitizeServerProfile(item)
    if (profile?.id === profileId) return profile.baseUrl
  }
  return undefined
}

export async function loadDeviceCredentials(serverUrl: string, deviceId: string): Promise<DeviceCredentials | undefined> {
  const stored = await readJson<unknown>(KEYS.serverProfiles)
  if (isRecord(stored) && Array.isArray(stored.profiles)) {
    for (const item of stored.profiles) {
      const profile = sanitizeServerProfile(item)
      if (profile?.baseUrl === serverUrl) {
        return loadProfileCredentials(profile.id, serverUrl, deviceId)
      }
    }
    return undefined
  }
  if (activeProfileId !== undefined) {
    return loadProfileCredentials(activeProfileId, serverUrl, deviceId)
  }
  return loadCredentialsAtKey(KEYS.credentials, serverUrl, deviceId)
}

export async function saveDeviceCredentials(credentials: DeviceCredentials): Promise<void> {
  const matchedProfileId = await findProfileIdByServerUrl(credentials.serverUrl)
  if (matchedProfileId !== undefined) {
    await saveProfileCredentials(matchedProfileId, credentials)
    return
  }
  if (activeProfileId !== undefined) {
    const activeUrl = await findProfileUrlById(activeProfileId)
    if (activeUrl === undefined || activeUrl === credentials.serverUrl) {
      await saveProfileCredentials(activeProfileId, credentials)
      return
    }
  }
  await writeJson(KEYS.credentials, credentials)
}

export async function clearDeviceCredentials(): Promise<void> {
  if (activeProfileId !== undefined) {
    await clearProfileCredentials(activeProfileId)
    return
  }
  await SecureStore.deleteItemAsync(KEYS.credentials, secureOptions)
}

export async function trustProfileHost(profileId: string, host: RemoteDevice): Promise<void> {
  const key = profileKeys(profileId).trustedHosts
  const hosts = await loadTrustedHostsAtKey(key)
  const next = [...hosts.filter(item => item.deviceId !== host.deviceId), { ...host, trusted: true }]
  await writeJson(key, next)
}

export async function trustHost(host: RemoteDevice): Promise<void> {
  if (activeProfileId !== undefined) {
    await trustProfileHost(activeProfileId, host)
    return
  }
  const hosts = await loadTrustedHostsAtKey(KEYS.trustedHosts)
  const next = [...hosts.filter(item => item.deviceId !== host.deviceId), { ...host, trusted: true }]
  await writeJson(KEYS.trustedHosts, next)
}

export async function forgetProfileHost(profileId: string, deviceId: string): Promise<void> {
  const keys = profileKeys(profileId)
  const hosts = await loadTrustedHostsAtKey(keys.trustedHosts)
  await writeJson(keys.trustedHosts, hosts.filter(host => host.deviceId !== deviceId))
  const lastConnectedDeviceId = await loadProfileLastConnectedDeviceId(profileId)
  if (lastConnectedDeviceId === deviceId) await clearProfileLastConnectedDeviceId(profileId)
}

export async function forgetHost(deviceId: string): Promise<void> {
  if (activeProfileId !== undefined) {
    await forgetProfileHost(activeProfileId, deviceId)
    return
  }
  const hosts = await loadTrustedHostsAtKey(KEYS.trustedHosts)
  await writeJson(KEYS.trustedHosts, hosts.filter(host => host.deviceId !== deviceId))
  const lastConnectedDeviceId = await loadLastConnectedDeviceIdAtKey(KEYS.lastConnectedDeviceId)
  if (lastConnectedDeviceId === deviceId) await SecureStore.deleteItemAsync(KEYS.lastConnectedDeviceId, secureOptions)
}

async function loadLastConnectedDeviceIdAtKey(key: string): Promise<string | undefined> {
  const stored = await readJson<{ deviceId?: unknown }>(key)
  return typeof stored?.deviceId === 'string' && stored.deviceId.trim() !== ''
    ? stored.deviceId.trim()
    : undefined
}

export async function loadProfileLastConnectedDeviceId(profileId: string): Promise<string | undefined> {
  return loadLastConnectedDeviceIdAtKey(profileKeys(profileId).lastConnectedDeviceId)
}

export async function loadLastConnectedDeviceId(): Promise<string | undefined> {
  return activeProfileId !== undefined
    ? loadProfileLastConnectedDeviceId(activeProfileId)
    : loadLastConnectedDeviceIdAtKey(KEYS.lastConnectedDeviceId)
}

async function gatewayStorageKey(scope: string): Promise<string> {
  return 'dshremote.gateway.v2.' + await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, scope)
}

// Store only a timestamp. This key is separate from gateway routing and credentials.
async function lanStorageKey(scope: string): Promise<string> {
  return 'dshremote.lan.v1.' + await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, scope)
}

export async function readLanSuccess(scope: string): Promise<number> {
  const key = await lanStorageKey(scope)
  return Number(await SecureStore.getItemAsync(key, secureOptions))
}

export async function saveLanSuccess(scope: string, success: boolean): Promise<void> {
  const key = await lanStorageKey(scope)
  if (success) await SecureStore.setItemAsync(key, String(Date.now()), secureOptions)
  else await SecureStore.deleteItemAsync(key, secureOptions)
}

export async function loadHostGateway(scope: string): Promise<string | null> {
  const raw = await SecureStore.getItemAsync(await gatewayStorageKey(scope), secureOptions)
  if (!raw) return null
  try {
    const { origin, savedAt } = JSON.parse(raw) as { origin?: unknown; savedAt?: unknown }
    if (typeof savedAt !== 'number' || typeof origin !== 'string') return null
    const age = Date.now() - savedAt
    return age >= 0 && age < GATEWAY_CACHE_MS ? origin : null
  } catch { return null }
}

export async function saveHostGateway(scope: string, origin: string | null): Promise<void> {
  const key = await gatewayStorageKey(scope)
  if (origin === null) await SecureStore.deleteItemAsync(key, secureOptions)
  else await SecureStore.setItemAsync(key, JSON.stringify({ origin, savedAt: Date.now() }), secureOptions)
}

export async function saveProfileLastConnectedDeviceId(profileId: string, deviceId: string): Promise<void> {
  const trimmed = deviceId.trim()
  if (trimmed === '') return
  await writeJson(profileKeys(profileId).lastConnectedDeviceId, { deviceId: trimmed })
}

export async function clearProfileLastConnectedDeviceId(profileId: string): Promise<void> {
  await SecureStore.deleteItemAsync(profileKeys(profileId).lastConnectedDeviceId, secureOptions)
}

export async function saveLastConnectedDeviceId(deviceId: string): Promise<void> {
  if (activeProfileId !== undefined) {
    await saveProfileLastConnectedDeviceId(activeProfileId, deviceId)
    return
  }
  const trimmed = deviceId.trim()
  if (trimmed === '') return
  await writeJson(KEYS.lastConnectedDeviceId, { deviceId: trimmed })
}

export async function clearLastConnectedDeviceId(): Promise<void> {
  if (activeProfileId !== undefined) {
    await clearProfileLastConnectedDeviceId(activeProfileId)
    return
  }
  await SecureStore.deleteItemAsync(KEYS.lastConnectedDeviceId, secureOptions)
}

export async function loadProfileFavoriteWorkspaces(profileId: string): Promise<WorkspaceShortcut[]> {
  return loadWorkspaceShortcuts(profileKeys(profileId).favoriteWorkspaces)
}

export async function saveProfileFavoriteWorkspaces(profileId: string, items: readonly WorkspaceShortcut[]): Promise<void> {
  await writeJson(profileKeys(profileId).favoriteWorkspaces, { items })
}

export async function loadProfileRecentWorkspaces(profileId: string): Promise<WorkspaceShortcut[]> {
  return loadWorkspaceShortcuts(profileKeys(profileId).recentWorkspaces)
}

export async function saveProfileRecentWorkspaces(profileId: string, items: readonly WorkspaceShortcut[]): Promise<void> {
  await writeJson(profileKeys(profileId).recentWorkspaces, { items })
}

export async function loadFavoriteWorkspaces(): Promise<WorkspaceShortcut[]> {
  return activeProfileId !== undefined
    ? loadProfileFavoriteWorkspaces(activeProfileId)
    : loadWorkspaceShortcuts(KEYS.favoriteWorkspaces)
}

export async function saveFavoriteWorkspaces(items: readonly WorkspaceShortcut[]): Promise<void> {
  if (activeProfileId !== undefined) {
    await saveProfileFavoriteWorkspaces(activeProfileId, items)
    return
  }
  await writeJson(KEYS.favoriteWorkspaces, { items })
}

export async function loadRecentWorkspaces(): Promise<WorkspaceShortcut[]> {
  return activeProfileId !== undefined
    ? loadProfileRecentWorkspaces(activeProfileId)
    : loadWorkspaceShortcuts(KEYS.recentWorkspaces)
}

export async function saveRecentWorkspaces(items: readonly WorkspaceShortcut[]): Promise<void> {
  if (activeProfileId !== undefined) {
    await saveProfileRecentWorkspaces(activeProfileId, items)
    return
  }
  await writeJson(KEYS.recentWorkspaces, { items })
}

async function loadWorkspaceShortcuts(key: string): Promise<WorkspaceShortcut[]> {
  const stored = await readJson<{ items?: unknown }>(key)
  if (!Array.isArray(stored?.items)) return []
  return stored.items.flatMap(item => {
    const shortcut = workspaceShortcut(item)
    return shortcut === undefined ? [] : [shortcut]
  })
}

export async function loadTransportPreference(): Promise<import('../types').TransportPreference> {
  const stored = await readJson<{ value: import('../types').TransportPreference }>(KEYS.transportPreference)
  if (stored?.value === 'turn' || stored?.value === 'relay') return stored.value
  return 'auto'
}

export async function saveTransportPreference(value: import('../types').TransportPreference): Promise<void> {
  await writeJson(KEYS.transportPreference, { value })
}

export async function loadLanguagePreference(): Promise<LanguagePreference> {
  const stored = await readJson<{ value: unknown }>(KEYS.languagePreference)
  return isLanguagePreference(stored?.value) ? stored.value : 'system'
}

export async function saveLanguagePreference(value: LanguagePreference): Promise<void> {
  await writeJson(KEYS.languagePreference, { value })
}

export async function loadMemberShortcutScopes(): Promise<string[]> {
  const scopes = await readJson<unknown>(KEYS.memberShortcutScopes)
  return Array.isArray(scopes) ? scopes.filter((scope): scope is string => typeof scope === 'string') : []
}

export async function saveMemberShortcutScopes(scopes: string[]): Promise<void> {
  await writeJson(KEYS.memberShortcutScopes, scopes)
}

export const MEMBERSHIP_LINK_HIDE_MS = 3 * 24 * 60 * 60 * 1000

export async function loadMembershipLinkHiddenUntil(): Promise<number> {
  const stored = await readJson<unknown>(KEYS.membershipLinkHiddenUntil)
  if (stored === true) {
    // Older versions stored a permanent dismissal without a timestamp.
    const until = Date.now() + MEMBERSHIP_LINK_HIDE_MS
    await saveMembershipLinkHiddenUntil(until)
    return until
  }
  return typeof stored === 'number' && Number.isSafeInteger(stored) && stored > Date.now() ? stored : 0
}

export async function saveMembershipLinkHiddenUntil(until: number): Promise<void> {
  await writeJson(KEYS.membershipLinkHiddenUntil, until)
}

export async function loadStatusBarVisible(): Promise<boolean> {
  const stored = await readJson<{ value: unknown }>(KEYS.statusBarVisible)
  return typeof stored?.value === 'boolean' ? stored.value : true
}

export async function saveStatusBarVisible(value: boolean): Promise<void> {
  await writeJson(KEYS.statusBarVisible, { value })
}

let hostConnectionWrite = Promise.resolve()

export async function loadHostConnectionExpanded(): Promise<boolean> {
  await hostConnectionWrite
  return (await readJson<unknown>(KEYS.hostConnectionExpanded)) !== false
}

export function saveHostConnectionExpanded(expanded: boolean): Promise<void> {
  const write = hostConnectionWrite.then(() => writeJson(KEYS.hostConnectionExpanded, expanded))
  hostConnectionWrite = write.catch(() => undefined)
  return write
}

export async function loadThemePreference(): Promise<ThemePreference> {
  const stored = await readJson<{ value: unknown }>(KEYS.themePreference)
  return isThemePreference(stored?.value) ? stored.value : 'system'
}

export async function saveThemePreference(value: ThemePreference): Promise<void> {
  await writeJson(KEYS.themePreference, { value })
}

export async function loadHighContrast(): Promise<HighContrastPreference> {
  const stored = await readJson<{ value: unknown }>(KEYS.highContrast)
  return parseHighContrastPreference(stored?.value)
}

export async function saveHighContrast(value: HighContrastPreference): Promise<void> {
  await writeJson(KEYS.highContrast, { value })
}

export async function loadDefaultPermissionPreset(): Promise<DefaultPermissionPreset> {
  const stored = await readJson<{ value: unknown }>(KEYS.defaultPermissionPreset)
  return codexPermissionPreset(stored?.value) ?? 'default'
}

export async function saveDefaultPermissionPreset(value: DefaultPermissionPreset): Promise<void> {
  await writeJson(KEYS.defaultPermissionPreset, { value })
}

// One queue protects read/modify/write across hosts and drawer remounts. A failed
// operation rejects its caller, but must not poison later reads or writes.
let hostSessionsDrawerWrite = Promise.resolve()

export type SessionGroupBy = 'workspace' | 'workspace-tree' | 'list'
export type SessionOrderBy = 'manual' | 'updated'
export type SessionFilterMode = 'hideArchived' | 'all' | 'archivedOnly'

export interface HostSessionsDrawerPreferences {
  groupBy?: SessionGroupBy
  orderBy?: SessionOrderBy
  filterMode?: SessionFilterMode
  manualOrders?: Record<string, string[]>
}

export function isSessionGroupBy(value: unknown): value is SessionGroupBy {
  return value === 'workspace' || value === 'workspace-tree' || value === 'list'
}

export function isSessionOrderBy(value: unknown): value is SessionOrderBy {
  return value === 'manual' || value === 'updated'
}

export function isSessionFilterMode(value: unknown): value is SessionFilterMode {
  return value === 'hideArchived' || value === 'all' || value === 'archivedOnly'
}

function isManualOrders(value: unknown): value is Record<string, string[]> {
  if (!isRecord(value)) return false
  return Object.values(value).every(arr => Array.isArray(arr) && arr.every(item => typeof item === 'string'))
}

export async function loadHostSessionsDrawerGroups(deviceId: string): Promise<Record<string, boolean>> {
  await hostSessionsDrawerWrite
  const stored = await readJson<unknown>(KEYS.hostSessionsDrawer)
  const byDevice = isRecord(stored) && isRecord(stored.byDevice) ? stored.byDevice : {}
  const groups = byDevice[deviceId]
  return isRecord(groups)
    ? Object.fromEntries(Object.entries(groups).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean'))
    : {}
}

export function saveHostSessionsDrawerGroup(deviceId: string, groupKey: string, expanded: boolean): Promise<void> {
  const nextWrite = hostSessionsDrawerWrite.then(async () => {
    const stored = await readJson<unknown>(KEYS.hostSessionsDrawer)
    const current = isRecord(stored) ? stored : {}
    const byDevice = isRecord(current.byDevice) ? current.byDevice : {}
    const groups = isRecord(byDevice[deviceId]) ? byDevice[deviceId] : {}
    await writeJson(KEYS.hostSessionsDrawer, {
      ...current,
      byDevice: { ...byDevice, [deviceId]: { ...groups, [groupKey]: expanded } },
    })
  })
  hostSessionsDrawerWrite = nextWrite.catch(() => undefined)
  return nextWrite
}

export async function loadHostSessionsDrawerPreferences(deviceId?: string): Promise<HostSessionsDrawerPreferences> {
  await hostSessionsDrawerWrite
  const stored = await readJson<unknown>(KEYS.hostSessionsDrawer)
  if (!isRecord(stored)) return {}
  const prefsByDevice = isRecord(stored.preferencesByDevice) ? stored.preferencesByDevice : {}
  const devicePrefs = deviceId && isRecord(prefsByDevice[deviceId]) ? prefsByDevice[deviceId] : {}
  const globalPrefs = isRecord(stored.globalPreferences) ? stored.globalPreferences : {}

  const groupBy = isSessionGroupBy(devicePrefs.groupBy)
    ? devicePrefs.groupBy
    : (isSessionGroupBy(globalPrefs.groupBy) ? globalPrefs.groupBy : undefined)

  const orderBy = isSessionOrderBy(devicePrefs.orderBy)
    ? devicePrefs.orderBy
    : (isSessionOrderBy(globalPrefs.orderBy) ? globalPrefs.orderBy : undefined)

  const filterMode = isSessionFilterMode(devicePrefs.filterMode)
    ? devicePrefs.filterMode
    : (isSessionFilterMode(globalPrefs.filterMode) ? globalPrefs.filterMode : undefined)

  const manualOrders = isManualOrders(devicePrefs.manualOrders)
    ? devicePrefs.manualOrders
    : undefined

  return {
    ...(groupBy !== undefined ? { groupBy } : {}),
    ...(orderBy !== undefined ? { orderBy } : {}),
    ...(filterMode !== undefined ? { filterMode } : {}),
    ...(manualOrders !== undefined ? { manualOrders } : {}),
  }
}

export function saveHostSessionsDrawerPreferences(
  deviceId: string | undefined,
  patch: Partial<HostSessionsDrawerPreferences>,
): Promise<void> {
  const nextWrite = hostSessionsDrawerWrite.then(async () => {
    const stored = await readJson<unknown>(KEYS.hostSessionsDrawer)
    const current = isRecord(stored) ? stored : {}
    const prefsByDevice = isRecord(current.preferencesByDevice) ? { ...current.preferencesByDevice } : {}
    const globalPrefs = isRecord(current.globalPreferences) ? { ...current.globalPreferences } : {}

    const nextGlobal: Record<string, unknown> = { ...globalPrefs }
    if (patch.groupBy !== undefined) nextGlobal.groupBy = patch.groupBy
    if (patch.orderBy !== undefined) nextGlobal.orderBy = patch.orderBy
    if (patch.filterMode !== undefined) nextGlobal.filterMode = patch.filterMode

    let nextPrefsByDevice = prefsByDevice
    if (deviceId) {
      const currentDevice = isRecord(prefsByDevice[deviceId]) ? { ...prefsByDevice[deviceId] } : {}
      if (patch.groupBy !== undefined) currentDevice.groupBy = patch.groupBy
      if (patch.orderBy !== undefined) currentDevice.orderBy = patch.orderBy
      if (patch.filterMode !== undefined) currentDevice.filterMode = patch.filterMode
      if (patch.manualOrders !== undefined) currentDevice.manualOrders = patch.manualOrders
      nextPrefsByDevice = {
        ...prefsByDevice,
        [deviceId]: currentDevice,
      }
    }

    await writeJson(KEYS.hostSessionsDrawer, {
      ...current,
      globalPreferences: nextGlobal,
      preferencesByDevice: nextPrefsByDevice,
    })
  })
  hostSessionsDrawerWrite = nextWrite.catch(() => undefined)
  return nextWrite
}

let workspaceBackendsWrite = Promise.resolve()

export function saveWorkspaceBackend(deviceId: string, backend: AgentBackend): Promise<void> {
  workspaceBackendsWrite = workspaceBackendsWrite.catch(() => undefined).then(async () => {
    const stored = await readJson<{ byDevice?: Record<string, unknown> }>(KEYS.workspaceBackends)
    await writeJson(KEYS.workspaceBackends, {
      byDevice: { ...stored?.byDevice, [deviceId]: backend },
    })
  })
  return workspaceBackendsWrite
}

// Remove legacy per-thread preferences when a Host is forgotten. Never apply them.
export async function clearCodexPermissionPresets(hostDeviceId: string): Promise<void> {
  const stored = await readJson<{ byHost?: Record<string, unknown> }>(KEYS.codexPermissionPresets)
  const byHost = isRecord(stored?.byHost) ? { ...stored.byHost } : {}
  if (!(hostDeviceId in byHost)) return
  delete byHost[hostDeviceId]
  await writeJson(KEYS.codexPermissionPresets, { byHost })
}

const LEGACY_KEYS = [
  'dshremote.typography-density.v1',
  'dshremote.drawer-layout-mode.v1',
] as const

export async function clearLocalData(): Promise<void> {
  const profileIds = new Set<string>()
  if (activeProfileId !== undefined && PROFILE_ID_RE.test(activeProfileId)) {
    profileIds.add(activeProfileId)
  }
  // Read both tracking indexes fail-closed before deleting anything so a read
  // error cannot drop the only record of residual per-profile credentials.
  const stored = await readJson<unknown>(KEYS.serverProfiles)
  if (isRecord(stored) && Array.isArray(stored.profiles)) {
    for (const item of stored.profiles) {
      if (isRecord(item) && typeof item.id === 'string' && PROFILE_ID_RE.test(item.id)) {
        profileIds.add(item.id)
      }
    }
  }
  for (const id of await loadPendingProfileCleanups()) {
    profileIds.add(id)
  }

  let firstFailure: unknown
  let hasFailure = false
  const recordFailure = (reason: unknown) => {
    if (!hasFailure) {
      hasFailure = true
      firstFailure = reason
    }
  }

  // Phase 1: delete all per-profile keys before touching tracking keys.
  const failedProfileIds: string[] = []
  for (const id of profileIds) {
    const results = await Promise.allSettled(
      Object.values(profileKeys(id)).map(key => SecureStore.deleteItemAsync(key, secureOptions)),
    )
    let profileFailed = false
    for (const result of results) {
      if (result.status === 'rejected') {
        profileFailed = true
        recordFailure(result.reason)
      }
    }
    if (profileFailed) failedProfileIds.push(id)
  }

  // Phase 2: delete non-tracking global and legacy keys.
  const nonTrackingKeys = [...Object.values(KEYS), ...LEGACY_KEYS]
    .filter(key => key !== KEYS.serverProfiles && key !== KEYS.pendingProfileCleanups)
  const globalResults = await Promise.allSettled(
    nonTrackingKeys.map(key => SecureStore.deleteItemAsync(key, secureOptions)),
  )
  for (const result of globalResults) {
    if (result.status === 'rejected') recordFailure(result.reason)
  }

  // Phase 3: retain failed profile IDs until every per-profile key is gone.
  if (failedProfileIds.length > 0) {
    let persistedPending = false
    try {
      await savePendingProfileCleanups(failedProfileIds)
      persistedPending = true
    } catch (reason) {
      recordFailure(reason)
    }
    if (persistedPending) {
      await SecureStore.deleteItemAsync(KEYS.serverProfiles, secureOptions).catch(() => {})
    }
    activeProfileId = undefined
    throw firstFailure
  }

  const trackingResults = await Promise.allSettled(
    [KEYS.serverProfiles, KEYS.pendingProfileCleanups].map(key => SecureStore.deleteItemAsync(key, secureOptions)),
  )
  for (const result of trackingResults) {
    if (result.status === 'rejected') recordFailure(result.reason)
  }
  activeProfileId = undefined
  if (hasFailure) throw firstFailure
}

/** Persisted compaction attempts keyed by Host scope and Session id. */
export async function loadCompactionRecords(): Promise<Record<string, Record<string, StoredCompactionRecord>>> {
  const stored = await readJson<Record<string, Record<string, StoredCompactionRecord>>>(KEYS.compactions)
  if (stored === undefined || !isRecord(stored)) return {}
  const scopes: Record<string, Record<string, StoredCompactionRecord>> = {}
  for (const [scope, records] of Object.entries(stored)) {
    if (!isRecord(records)) continue
    const valid: Record<string, StoredCompactionRecord> = {}
    for (const [sessionId, record] of Object.entries(records)) {
      if (!isRecord(record)) continue
      if (typeof record.sessionId !== 'string' || typeof record.requestId !== 'string'
        || typeof record.state !== 'string' || typeof record.updatedAt !== 'number') continue
      valid[sessionId] = record as unknown as StoredCompactionRecord
    }
    if (Object.keys(valid).length > 0) scopes[scope] = valid
  }
  return scopes
}

export async function saveCompactionRecords(
  scopes: Record<string, Record<string, StoredCompactionRecord>>,
): Promise<void> {
  await writeJson(KEYS.compactions, scopes)
}

async function readJson<T>(key: string): Promise<T | undefined> {
  const value = await SecureStore.getItemAsync(key, secureOptions)
  if (value === null) return undefined
  try {
    return JSON.parse(value) as T
  } catch {
    await SecureStore.deleteItemAsync(key, secureOptions)
    return undefined
  }
}

async function writeJson(key: string, value: unknown): Promise<void> {
  await SecureStore.setItemAsync(key, JSON.stringify(value), secureOptions)
}

function codexPermissionPreset(value: unknown): CodexPermissionPreset | undefined {
  return value === 'workspace-write' || value === 'danger-full-access' ? value : undefined
}

function workspaceShortcut(value: unknown): WorkspaceShortcut | undefined {
  if (!isRecord(value)) return undefined
  const { deviceId, deviceName, key, workspaceId, backend, title, path, addedAt } = value
  if (typeof deviceId !== 'string' || deviceId.trim() === '') return undefined
  if (typeof key !== 'string' || key.trim() === '') return undefined
  if (typeof workspaceId !== 'string' || typeof title !== 'string' || typeof path !== 'string') return undefined
  return {
    deviceId,
    deviceName: typeof deviceName === 'string' ? deviceName : '',
    key,
    workspaceId,
    backend: agentBackend(backend),
    title,
    path,
    addedAt: typeof addedAt === 'number' && Number.isFinite(addedAt) ? addedAt : 0,
  }
}

function agentBackend(value: unknown): AgentBackend {
  return value === 'harness' || value === 'codex' || value === 'cursor' || value === 'antigravity'
    || value === 'pi' || value === 'opencode' || value === 'claude' || value === 'hermes' || value === 'kimi' || value === 'copilot'
    ? value
    : 'harness'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
/** A user-managed quick prompt shown in the composer's quick prompts picker. */
export interface CustomPrompt {
  id: string
  title: string
  text: string
}

function customPrompt(value: unknown): CustomPrompt | undefined {
  if (!isRecord(value)) return undefined
  const { id, title, text } = value
  if (typeof id !== 'string' || id.trim() === '') return undefined
  if (typeof title !== 'string' || typeof text !== 'string') return undefined
  if (title.trim() === '' || text.trim() === '') return undefined
  return { id, title, text }
}

const BUILT_IN_IDS = new Set<string>(['builtin-check-changes', 'builtin-commit', 'builtin-view-screenshot'])

export function getBuiltInPrompts(messages?: Messages): readonly CustomPrompt[] {
  const msg = messages ?? strings
  return [
    {
      id: 'builtin-check-changes',
      title: msg.chat.quickCheckChanges,
      text: msg.chat.quickCheckChangesPrompt,
    },
    {
      id: 'builtin-commit',
      title: msg.chat.quickCommit,
      text: msg.chat.quickCommitPrompt,
    },
    {
      id: 'builtin-view-screenshot',
      title: msg.chat.quickViewScreenshot,
      text: msg.chat.quickViewScreenshotPrompt,
    },
  ]
}

export const BUILT_IN_PROMPTS: readonly CustomPrompt[] = Object.freeze(getBuiltInPrompts(zhCN))

const factoryBuiltIns = Object.values(messageCatalogs).flatMap(getBuiltInPrompts)

function isFactoryDefaultBuiltIn(prompt: CustomPrompt): boolean {
  return factoryBuiltIns.some(item => item.id === prompt.id && item.title === prompt.title && item.text === prompt.text)
}

function isBuiltInPrompt(id: string): boolean {
  return BUILT_IN_IDS.has(id)
}

/**
 * Saved prompts. `items` is the full list the user sees — including built-in
 * entries whose title or body was edited, so those edits survive a restart.
 * `removed` records the ids the user deleted, which is the only way to tell a
 * deleted built-in from one that was never seeded.
 */
export async function loadCustomPrompts(): Promise<CustomPrompt[]> {
  const stored = await readJson<{ items?: unknown; removed?: unknown }>(KEYS.customPrompts)
  const saved: CustomPrompt[] = Array.isArray(stored?.items)
    ? stored.items.flatMap(item => {
      const prompt = customPrompt(item)
      return prompt === undefined ? [] : [prompt]
    })
    : []
  const removed = new Set(Array.isArray(stored?.removed)
    ? stored.removed.filter((id): id is string => typeof id === 'string')
    : [])
  const savedById = new Map(saved.map(item => [item.id, item]))
  // Built-ins lead the list; an edited built-in keeps its factory id, so the
  // saved entry wins over the shipped seed if customized. If unedited,
  // materialize using the current active strings from i18n.
  const activeBuiltIns = getBuiltInPrompts()
  const builtIns = activeBuiltIns
    .filter(item => !removed.has(item.id))
    .map(item => {
      const savedItem = savedById.get(item.id)
      if (savedItem === undefined || isFactoryDefaultBuiltIn(savedItem)) {
        return item
      }
      return savedItem
    })
  const custom = saved.filter(item => !isBuiltInPrompt(item.id) && !removed.has(item.id))
  return [...builtIns, ...custom]
}

let customPromptsWrite = Promise.resolve()

export function saveCustomPrompts(items: readonly CustomPrompt[], removed: readonly string[] = []): Promise<void> {
  const snapshot = {
    items: [...items],
    removed: [...removed],
  }
  const nextWrite = customPromptsWrite.then(async () => {
    await writeJson(KEYS.customPrompts, snapshot)
  })
  customPromptsWrite = nextWrite.catch(() => undefined)
  return nextWrite
}

export async function loadHapticsEnabled(): Promise<boolean> {
  const stored = await readJson<{ value: unknown }>(KEYS.hapticsEnabled)
  return stored?.value !== false
}

export async function saveHapticsEnabled(value: boolean): Promise<void> {
  await writeJson(KEYS.hapticsEnabled, { value })
}

export async function loadCompactHistory(): Promise<boolean> {
  const stored = await readJson<{ value: unknown }>(KEYS.compactHistory)
  return stored?.value === true
}
export async function saveCompactHistory(value: boolean): Promise<void> {
  await writeJson(KEYS.compactHistory, { value })
}

export async function loadActivityDockMode(): Promise<ActivityDockMode> {
  const stored = await readJson<{ value: unknown }>(KEYS.activityDockMode)
  return isActivityDockMode(stored?.value) ? stored.value : 'compact'
}

export async function saveActivityDockMode(value: ActivityDockMode): Promise<void> {
  await writeJson(KEYS.activityDockMode, { value })
}

export { isQuickPromptActionMode, type QuickPromptActionMode }

export async function loadQuickPromptActionMode(): Promise<QuickPromptActionMode> {
  const stored = await readJson<{ value: unknown }>(KEYS.quickPromptActionMode)
  return isQuickPromptActionMode(stored?.value) ? stored.value : 'fill'
}

export async function saveQuickPromptActionMode(value: QuickPromptActionMode): Promise<void> {
  await writeJson(KEYS.quickPromptActionMode, { value })
}

export { isBusySendMode, type BusySendMode }

export async function loadBusySendMode(): Promise<BusySendMode> {
  const stored = await readJson<{ value: unknown }>(KEYS.busySendMode)
  return isBusySendMode(stored?.value) ? stored.value : 'queue'
}

export async function saveBusySendMode(value: BusySendMode): Promise<void> {
  await writeJson(KEYS.busySendMode, { value })
}

export async function loadChatAppearance(): Promise<ChatAppearance> {
  const stored = await readJson<{ value?: unknown }>(KEYS.chatAppearance)
  return normalizeChatAppearance(stored?.value ?? stored)
}

export async function saveChatAppearance(value: ChatAppearance): Promise<void> {
  await writeJson(KEYS.chatAppearance, { value })
}
