import type { LocaleKey, Translate } from '../client-locale.js'
import { REMOTE_STORAGE_HOME_INVALID_MESSAGE, REMOTE_STORAGE_HOME_MOVE_MESSAGE } from '../safe-error.js'
import type { RemoteConnectionProgress, RemoteStatus, RemoteTransportPreference } from './types.js'

const defaultPreferredTransports: readonly RemoteTransportPreference[] = ['lan', 'p2p', 'turn', 'relay']

function normalizedPreferredTransports(value: readonly RemoteTransportPreference[] | undefined): RemoteTransportPreference[] {
  return value === undefined || value.length === 0 ? [...defaultPreferredTransports] : [...value]
}

export function formatLocalTime(value: number): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString()
}

export function formatByteSize(value: number): string {
  if (value < 1024) return `${value.toLocaleString()} B`
  const units = ['KiB', 'MiB', 'GiB']
  let amount = value
  let unit = 'B'
  for (const nextUnit of units) {
    amount /= 1024
    unit = nextUnit
    if (amount < 1024) break
  }
  return `${amount.toLocaleString(undefined, { maximumFractionDigits: 1 })} ${unit}`
}

export function formatBitrate(value: number): string {
  const units = ['bit/s', 'Kbit/s', 'Mbit/s', 'Gbit/s']
  let amount = value
  let unitIndex = 0
  while (amount >= 1000 && unitIndex < units.length - 1) {
    amount /= 1000
    unitIndex += 1
  }
  return `${amount.toLocaleString(undefined, { maximumFractionDigits: 1 })} ${units[unitIndex]}`
}

export function shortDeviceId(value: string): string {
  return value.length <= 14 ? value : `${value.slice(0, 8)}…${value.slice(-4)}`
}

/** Default device names Remote Web gives a browser, one per site language. */
const remoteWebDefaultBrowserNames = new Set(
  ['当前浏览器', 'Current browser', 'Navegador actual', '現在のブラウザー', '現在のブラウザ', 'Текущий браузер']
    .map(normalizedDeviceName),
)

function normalizedDeviceName(value: string): string {
  return value.normalize('NFC').trim().toLowerCase()
}

/**
 * True when a Remote Web device still carries the default browser name the
 * site gave it at registration, in whatever language the site used then.
 * Case and Unicode form are ignored, so a small wording change in the site's
 * casing does not bring back the foreign-language name.
 */
export function isRemoteWebDefaultBrowserName(name: string): boolean {
  return remoteWebDefaultBrowserNames.has(normalizedDeviceName(name))
}

function serverHostname(value: string): string {
  try {
    return new URL(value).hostname
  } catch {
    return value
  }
}

export function transportLabel(value: RemoteTransportPreference, t: Translate): string {
  if (value === 'lan') return t('remoteNetworkLan')
  if (value === 'p2p') return t('remoteNetworkP2p')
  if (value === 'turn') return t('remoteNetworkTurn')
  return t('remoteNetworkRelay')
}

export function transportDiagnosticLabel(value: RemoteTransportPreference): string {
  if (value === 'lan') return 'LAN'
  if (value === 'p2p') return 'P2P'
  if (value === 'turn') return 'TURN'
  return 'Relay'
}

function transportProgressCopy(value: RemoteTransportPreference): { label: LocaleKey; detail: LocaleKey } {
  if (value === 'lan') return { label: 'remoteProgressProbeLan', detail: 'remoteProgressProbeLanDetail' }
  if (value === 'p2p') return { label: 'remoteProgressProbeP2p', detail: 'remoteProgressProbeP2pDetail' }
  if (value === 'turn') return { label: 'remoteProgressProbeTurn', detail: 'remoteProgressProbeTurnDetail' }
  return { label: 'remoteProgressProbeRelay', detail: 'remoteProgressProbeRelayDetail' }
}

function statusTransportPreference(status: RemoteStatus | undefined): RemoteTransportPreference | undefined {
  if (status?.transport === 'LAN') return 'lan'
  if (status?.transport === 'P2P') return 'p2p'
  if (status?.transport === 'TURN') return 'turn'
  if (status?.transport === 'Relay') return 'relay'
  return undefined
}

export function connectedProgress(status: RemoteStatus | undefined): RemoteConnectionProgress | undefined {
  const activeTransport = statusTransportPreference(status)
  if (activeTransport === undefined) return undefined
  return {
    label: 'remoteProgressReady',
    detail: 'remoteProgressReadyDetail',
    percent: 100,
    transports: normalizedPreferredTransports(status?.preferredTransports),
    activeTransports: [activeTransport],
    routeVerb: 'using',
  }
}

function loadingProgressPercent(elapsedMs: number): number {
  if (elapsedMs >= 6_800) return 96
  if (elapsedMs >= 3_800) return 93
  if (elapsedMs >= 1_600) return 89
  return 84
}

export function observedConnectionProgress(
  status: RemoteStatus,
  targetDeviceId: string,
  preferredTransports: readonly RemoteTransportPreference[] | undefined,
  connectedStep: Pick<RemoteConnectionProgress, 'label' | 'detail'>,
  connectedAt: number | undefined,
): RemoteConnectionProgress | undefined {
  const transports = normalizedPreferredTransports(status.preferredTransports ?? preferredTransports)
  const connection = status.connectionProgress
  if (connection?.targetDeviceId === targetDeviceId) {
    if (connection.phase === 'checking-host') {
      return { label: 'remoteProgressCheckingHost', detail: 'remoteProgressCheckingHostDetail', percent: 12 }
    }
    if (connection.phase === 'authorizing-peer') {
      return { label: 'remoteProgressAuthorizingPeer', detail: 'remoteProgressAuthorizingPeerDetail', percent: 30 }
    }
    const activeTransports = connection.activeTransports?.filter(transport => transports.includes(transport)) ?? []
    if (connection.phase === 'probing') {
      const activeIndex = Math.max(0, ...activeTransports.map(transport => transports.indexOf(transport)))
      const copy = activeTransports.length === 1
        ? transportProgressCopy(activeTransports[0]!)
        : { label: 'remoteProgressOpeningChannel' as const, detail: 'remoteProgressOpeningChannelDetail' as const }
      return {
        ...copy,
        percent: Math.min(76, 42 + activeIndex * 10),
        transports,
        activeTransports,
        routeVerb: 'trying',
      }
    }
    return {
      ...connectedStep,
      percent: loadingProgressPercent(connectedAt === undefined ? 0 : Date.now() - connectedAt),
      transports,
      activeTransports,
      routeVerb: 'using',
    }
  }
  if (status.connectedTargetDeviceId !== targetDeviceId) return undefined
  const activeTransport = statusTransportPreference(status)
  return {
    ...connectedStep,
    percent: loadingProgressPercent(connectedAt === undefined ? 0 : Date.now() - connectedAt),
    transports,
    ...(activeTransport === undefined ? {} : { activeTransports: [activeTransport], routeVerb: 'using' as const }),
  }
}

export function connectionErrorMessage(code: string, t: Translate): string {
  if (code === 'ACCOUNT_AUTH_REQUIRED') return t('hostSignInHint')
  if (code === 'AUTH_REQUIRED') return t('hostSignInHint')
  if (code === 'AUTH_INVALID' || code === 'TOKEN_EXPIRED') {
    return t('connectionAuthorizationExpired')
  }
  if (code === 'CONNECTION_REPLACED') return t('connectionReplaced')
  if (code === 'SERVER_CREDENTIALS_BUSY') return t('connectionCredentialsBusy')
  if (code === 'SERVER_CREDENTIALS_LOCK_DIRECTORY') return t('connectionCredentialsLockDirectory')
  if (code === 'SERVER_CREDENTIALS_LOCK_UNSUPPORTED') return t('connectionCredentialsLockUnsupported')
  if (code === 'DEVICE_REVOKED') return t('connectionDeviceRevoked')
  if (code === 'DEVICE_OWNERSHIP_REQUIRED') return t('connectionOwnershipRequired')
  if (code === 'ADMISSION_REJECTED') return t('admissionRejected')
  if (code === 'ADMISSION_REQUIRED') return t('admissionRequired')
  if (code === 'ADMISSION_FAILED') return t('admissionFailed')
  if (code === 'RATE_LIMITED') return t('connectionRateLimited')
  if (code === 'UNSUPPORTED_VERSION') return t('connectionVersionMismatch')
  if (code === 'INVALID_MESSAGE') return t('connectionInvalidResponse')
  if (code === 'CONNECTION_FAILED') return t('serverUnavailableError')
  if (code === 'SERVER_NOT_CONFIGURED') return t('connectionReachability')
  return t('connectionUnexpected')
}

export function connectionStatusLabel(status: RemoteStatus['host'] | undefined, t: Translate): string {
  if (status === undefined) return t('checkingConnection')
  if (status.online) return t('online')
  if (status.error !== undefined) return connectionErrorMessage(status.error, t)
  if (!status.reconnecting) return t('offline')
  return t(status.lastActiveAt === undefined ? 'connecting' : 'reconnecting')
}

export function connectionStatusClass(status: RemoteStatus['host'] | undefined): string {
  if (status?.online) return ' isOnline'
  if (status?.reconnecting) return ' isReconnecting'
  return status === undefined ? '' : ' isOffline'
}

export function startupErrorMessage(error: { code: string; message: string }, t: Translate): string {
  if (error.code === 'IDENTITY_INVALID') return t('identityCorrupted')
  if (error.code === 'SERVER_CREDENTIALS_INVALID') return t('credentialsCorrupted')
  if (error.code === 'IDENTITY_LOCKED') return t('identityLocked')
  if (error.code === 'STORAGE_CONFLICT') return storageConflictMessage(error.message, t)
  if (error.code === 'SERVER_CREDENTIALS_BUSY') return t('connectionCredentialsBusy')
  if (error.code === 'SERVER_CREDENTIALS_LOCK_DIRECTORY') return t('connectionCredentialsLockDirectory')
  if (error.code === 'SERVER_CREDENTIALS_LOCK_UNSUPPORTED') return t('connectionCredentialsLockUnsupported')
  return error.message || t('remoteStartupFailed')
}

const MANUAL_STORAGE_CONFLICT_PREFIX = 'Remote storage ownership could not be verified; nothing was moved. Inspect the legacy directory manually. '
const FOREIGN_STORAGE_CONFLICT_PREFIX = 'Remote storage ownership could not be verified; nothing was moved. Legacy directory contains no Remote identity records and may belong to another plugin. Skip legacy migration in Remote settings, or inspect it manually. '
const TUNNEL_PLUGIN_STORAGE_CONFLICT_PREFIX = 'Remote storage ownership could not be verified; nothing was moved. Legacy directory contains no Remote identity records and matches another Remote/tunnel plugin layout. Skip legacy migration in Remote settings to start with fresh ds-harness-remote storage. '

const SINGLE_STORAGE_CONFLICT_ENTRY_RE = /^Unexpected entry "([A-Za-z0-9._-]{1,160})" was found\.$/
const MULTIPLE_STORAGE_CONFLICT_ENTRIES_RE = /^Unexpected entries ("[A-Za-z0-9._-]{1,160}"(?:, "[A-Za-z0-9._-]{1,160}"){1,7})(?: \(and ([1-9]\d{0,5}) more\))? were found\.$/

function parseUnexpectedEntriesClause(
  suffix: string,
  t: Translate,
): { singleName?: string; formattedEntries: string } | undefined {
  const single = SINGLE_STORAGE_CONFLICT_ENTRY_RE.exec(suffix)
  if (single !== null) {
    return { singleName: single[1], formattedEntries: `"${single[1]}"` }
  }
  const multiple = MULTIPLE_STORAGE_CONFLICT_ENTRIES_RE.exec(suffix)
  if (multiple === null) return undefined
  const entries = multiple[1]!
  const moreCount = multiple[2]
  return {
    formattedEntries: moreCount === undefined
      ? entries
      : t('storageConflictMoreEntries', { entries, count: Number(moreCount) }),
  }
}

export function isForeignLegacyStorageConflict(error: { code: string; message: string } | undefined): boolean {
  if (error?.code !== 'STORAGE_CONFLICT') return false
  for (const prefix of [TUNNEL_PLUGIN_STORAGE_CONFLICT_PREFIX, FOREIGN_STORAGE_CONFLICT_PREFIX]) {
    if (error.message.startsWith(prefix)) {
      const suffix = error.message.slice(prefix.length)
      return SINGLE_STORAGE_CONFLICT_ENTRY_RE.test(suffix) || MULTIPLE_STORAGE_CONFLICT_ENTRIES_RE.test(suffix)
    }
  }
  return false
}

function storageConflictMessage(message: string, t: Translate): string {
  if (message === REMOTE_STORAGE_HOME_INVALID_MESSAGE) return t('remoteStorageHomeInvalid')
  if (message === REMOTE_STORAGE_HOME_MOVE_MESSAGE) return t('remoteStorageHomeMove')
  if (message.startsWith(MANUAL_STORAGE_CONFLICT_PREFIX)) {
    const parsed = parseUnexpectedEntriesClause(message.slice(MANUAL_STORAGE_CONFLICT_PREFIX.length), t)
    if (parsed === undefined) return t('storageConflict')
    if (parsed.singleName !== undefined) return t('storageConflictEntry', { name: parsed.singleName })
    return t('storageConflictEntries', { entries: parsed.formattedEntries })
  }
  if (message.startsWith(TUNNEL_PLUGIN_STORAGE_CONFLICT_PREFIX)) {
    const parsed = parseUnexpectedEntriesClause(message.slice(TUNNEL_PLUGIN_STORAGE_CONFLICT_PREFIX.length), t)
    if (parsed === undefined) return t('storageConflict')
    return t('storageConflictTunnelPlugin', { entries: parsed.formattedEntries })
  }
  if (message.startsWith(FOREIGN_STORAGE_CONFLICT_PREFIX)) {
    const parsed = parseUnexpectedEntriesClause(message.slice(FOREIGN_STORAGE_CONFLICT_PREFIX.length), t)
    if (parsed === undefined) return t('storageConflict')
    return t('storageConflictForeignEntries', { entries: parsed.formattedEntries })
  }
  return t('storageConflict')
}

export function messageOf(reason: unknown, t: Translate): string {
  if (typeof reason === 'object' && reason !== null && 'code' in reason && typeof reason.code === 'string') {
    if (reason.code === 'CONNECTION_FAILED') return t('serverUnavailableError')
    if (reason.code === 'IDENTITY_INVALID') return t('identityCorrupted')
    if (reason.code === 'SERVER_CREDENTIALS_INVALID') return t('credentialsCorrupted')
    if (reason.code === 'IDENTITY_LOCKED') return t('identityLocked')
    if (reason.code === 'STORAGE_CONFLICT') {
      const message = 'message' in reason && typeof reason.message === 'string' ? reason.message : ''
      return storageConflictMessage(message, t)
    }
    if (reason.code === 'SERVER_CREDENTIALS_BUSY') return t('connectionCredentialsBusy')
    if (reason.code === 'SERVER_CREDENTIALS_LOCK_DIRECTORY') return t('connectionCredentialsLockDirectory')
    if (reason.code === 'SERVER_CREDENTIALS_LOCK_UNSUPPORTED') return t('connectionCredentialsLockUnsupported')
  }
  return reason instanceof Error ? reason.message : String(reason)
}

export function formatPlatform(value: string): string {
  const normalized = value.toLowerCase()
  if (normalized === 'darwin' || normalized === 'macos') return 'macOS'
  if (normalized === 'win32' || normalized === 'windows') return 'Windows'
  if (normalized === 'linux') return 'Linux'
  if (normalized === 'android') return 'Android'
  return value
}

export function connectedClientModeLabel(
  mode: 'LAN' | 'P2P' | 'TURN' | 'Relay' | undefined,
  t: Translate,
): string {
  if (mode === 'LAN') return t('remoteNetworkLan')
  if (mode === 'P2P') return t('remoteNetworkP2p')
  if (mode === 'TURN') return t('remoteNetworkTurn')
  if (mode === 'Relay') return t('remoteNetworkRelay')
  return t('connected')
}

/** Normalize legacy internal account labels without changing credential identity. */
export function displayRemoteAccount(account: string): string {
  return account.replace(/^device:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i, 'dsh-device:$1')
}
