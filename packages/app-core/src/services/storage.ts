import { GATEWAY_CACHE_MS } from '@ds-harness-remote/protocol'
import { generateKeyPair } from '@ds-harness-remote/crypto'
import * as Application from 'expo-application'
import * as Crypto from 'expo-crypto'
import * as Device from 'expo-device'
import * as SecureStore from 'expo-secure-store'
import { parseGrindPreferences } from './grind-preferences'
import { Platform } from 'react-native'
import { isLanguagePreference, messageCatalogs, strings, type LanguagePreference } from '../locales/i18n'
import type { Messages } from '../locales/types'
import zhCN from '../locales/zh-CN'
import { isActivityDockMode, isThemePreference, normalizeChatAppearance, parseHighContrastPreference, type ActivityDockMode, type ChatAppearance, type HighContrastPreference, type ThemePreference } from '../ui/theme'
import { isBusySendMode, isQuickPromptActionMode, type BusySendMode, type QuickPromptActionMode } from '../screens/chat/composer-gate'
import type { AgentBackend, CodexPermissionPreset, DefaultPermissionPreset, DeviceCredentials, DeviceIdentity, RemoteDevice, ServerConfig, WorkspaceShortcut } from '../types'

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

export async function loadServerConfig(): Promise<ServerConfig | undefined> {
  return readJson<ServerConfig>(KEYS.config)
}

export async function saveServerConfig(config: ServerConfig): Promise<void> {
  await writeJson(KEYS.config, config)
}

export async function loadOrCreateIdentity(): Promise<DeviceIdentity> {
  const stored = await readJson<DeviceIdentity>(KEYS.identity)
  if (stored !== undefined) {
    const platform = Platform.OS === 'ios' ? 'ios' : 'android'
    // Repair identities created when the shared mobile client assumed Android.
    // Keep the device ID and keys so existing credentials remain valid.
    if (stored.platform !== platform) {
      stored.platform = platform
      await writeJson(KEYS.identity, stored)
    }
    return stored
  }

  return createDeviceIdentity()
}

export async function createDeviceIdentity(): Promise<DeviceIdentity> {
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
  await writeJson(KEYS.identity, identity)
  return identity
}

export async function loadTrustedHosts(): Promise<RemoteDevice[]> {
  const stored = (await readJson<Array<RemoteDevice & { publicKey?: string }>>(KEYS.trustedHosts)) ?? []
  return stored.flatMap(host => {
    const identityKey = host.identityKey ?? host.publicKey
    if (identityKey === undefined || identityKey.length === 0) return []
    const { publicKey: _legacyPublicKey, ...current } = host
    return [{ ...current, identityKey }]
  })
}

export async function loadDeviceCredentials(serverUrl: string, deviceId: string): Promise<DeviceCredentials | undefined> {
  const credentials = await readJson<DeviceCredentials>(KEYS.credentials)
  return credentials?.serverUrl === serverUrl && credentials.deviceId === deviceId ? credentials : undefined
}

export async function saveDeviceCredentials(credentials: DeviceCredentials): Promise<void> {
  await writeJson(KEYS.credentials, credentials)
}

export async function clearDeviceCredentials(): Promise<void> {
  await SecureStore.deleteItemAsync(KEYS.credentials, secureOptions)
}

export async function trustHost(host: RemoteDevice): Promise<void> {
  const hosts = await loadTrustedHosts()
  const next = [...hosts.filter(item => item.deviceId !== host.deviceId), { ...host, trusted: true }]
  await writeJson(KEYS.trustedHosts, next)
}

export async function forgetHost(deviceId: string): Promise<void> {
  const hosts = await loadTrustedHosts()
  await writeJson(KEYS.trustedHosts, hosts.filter(host => host.deviceId !== deviceId))
  const lastConnectedDeviceId = await loadLastConnectedDeviceId()
  if (lastConnectedDeviceId === deviceId) await clearLastConnectedDeviceId()
}

export async function loadLastConnectedDeviceId(): Promise<string | undefined> {
  const stored = await readJson<{ deviceId?: unknown }>(KEYS.lastConnectedDeviceId)
  return typeof stored?.deviceId === 'string' && stored.deviceId.trim() !== ''
    ? stored.deviceId.trim()
    : undefined
}

async function grindStorageKey(scope: string): Promise<string> {
  return 'dshremote.grind.board.v1.' + await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, scope)
}

// Serialize quick changes so an older write cannot finish after the latest one.
let grindWrite = Promise.resolve()

export async function loadGrindPreferences(scope: string) {
  await grindWrite
  return parseGrindPreferences(await readJson(await grindStorageKey(scope)))
}

export function saveGrindPreferences(scope: string, value: unknown): void {
  const preferences = parseGrindPreferences(value)
  if (value !== null && !preferences) return
  grindWrite = grindWrite.then(async () => {
    const key = await grindStorageKey(scope)
    if (preferences) await writeJson(key, preferences)
    else await SecureStore.deleteItemAsync(key, secureOptions)
  }).catch(() => { /* Settings remain available in memory for this lesson. */ })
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

export async function saveLastConnectedDeviceId(deviceId: string): Promise<void> {
  const trimmed = deviceId.trim()
  if (trimmed === '') return
  await writeJson(KEYS.lastConnectedDeviceId, { deviceId: trimmed })
}

export async function clearLastConnectedDeviceId(): Promise<void> {
  await SecureStore.deleteItemAsync(KEYS.lastConnectedDeviceId, secureOptions)
}

export async function loadFavoriteWorkspaces(): Promise<WorkspaceShortcut[]> {
  return loadWorkspaceShortcuts(KEYS.favoriteWorkspaces)
}

export async function saveFavoriteWorkspaces(items: readonly WorkspaceShortcut[]): Promise<void> {
  await writeJson(KEYS.favoriteWorkspaces, { items })
}

export async function loadRecentWorkspaces(): Promise<WorkspaceShortcut[]> {
  return loadWorkspaceShortcuts(KEYS.recentWorkspaces)
}

export async function saveRecentWorkspaces(items: readonly WorkspaceShortcut[]): Promise<void> {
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

/** Discover legacy presets independently of trust pins so failed cleanup is retried. */
export async function loadCodexPermissionPresetHostIds(): Promise<string[]> {
  const stored = await readJson<{ byHost?: Record<string, unknown> }>(KEYS.codexPermissionPresets)
  return isRecord(stored?.byHost) ? Object.keys(stored.byHost) : []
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
  await Promise.all([...Object.values(KEYS), ...LEGACY_KEYS].map(key => SecureStore.deleteItemAsync(key, secureOptions)))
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
