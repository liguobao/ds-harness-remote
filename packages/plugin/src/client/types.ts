import type { AcpAuthDiagnostic } from '@ds-harness-remote/protocol'
import type { LocaleKey } from '../client-locale.js'
import type { SidebarEntryStyle } from '../sidebar-entry.js'

export interface ControlResult<T = unknown> {
  ok: boolean
  value?: T
  error?: { code?: string; message?: string; details?: Record<string, unknown> }
}


export type RemoteTransportPreference = 'lan' | 'p2p' | 'turn' | 'relay'

export interface RemoteStatus {
  mode: 'local' | 'remote'
  backend?: string
  target?: { deviceId: string; name: string }
  workspaceSelection?: RemoteWorkspaceSelection
  available: boolean
  controlUnavailable?: boolean
  remoteToolsEnabled?: boolean
  taskNotificationsEnabled?: boolean
  sidebarEntry?: SidebarEntryStyle
  startupError?: {
    code: string
    message: string
  }
  deviceName?: string
  deviceId?: string
  serverUrl?: string
  connected?: boolean
  binaryWorkspaceDownload?: boolean
  recoveryGeneration?: number
  clientAuthRequired?: boolean
  connectedTargetDeviceId?: string
  /** Remote Hosts whose native Sessions are projected into this window. */
  federatedHosts?: Array<{ deviceId: string; name: string; virtual?: boolean }>
  /** Whether the local Gateway keeps native remote DSH Sessions in this window. */
  sessionAggregation?: boolean
  /** Non-DSH Workspaces whose virtual Harnesses are projected locally. */
  federatedWorkspaces?: Array<{ targetDeviceId: string; backend: string; workspaceId: string }>
  /** Explicit native DSH Workspace filters for aggregated Hosts; absent means all. */
  federatedDshWorkspaces?: Record<string, string[]>
  transport?: 'LAN' | 'P2P' | 'TURN' | 'Relay' | 'Disconnected'
  preferredTransports?: RemoteTransportPreference[]
  connectionProgress?: {
    targetDeviceId: string
    phase: 'checking-host' | 'authorizing-peer' | 'probing' | 'connected'
    activeTransports?: RemoteTransportPreference[]
  }
  attention?: {
    hostId: string
    revision: number
    items: ReadonlyArray<{
      id: string
      backend: string
      acpAdapter?: string
      mode: string
      workspaceId?: string
      workspaceLabel?: string
      sessionId: string
      sessionTitle: string
      status: string
      summary?: string
      updatedAt: number
    }>
  }
  remoteFeatures?: {
    commandList: boolean
    terminal?: boolean
    pluginRoute?: boolean
    codex?: boolean
    cursor?: boolean
    antigravity?: boolean
    pi?: boolean
    opencode?: boolean
    claude?: boolean
    hermes?: boolean
    kimi?: boolean
    copilot?: boolean
    workspaceTypes?: ReadonlyArray<{ id: string; name: string; capability: string; available: boolean }>
  }
  network?: RemoteNetworkDetails
  /** npm dist-tags lookup result; present after the plugin's first successful registry check. */
  update?: {
    currentVersion: string
    latestVersion: string
    checkedAt: number
    /** Set when this Desktop install can be updated in place. */
    upgrade?: 'ready'
  }
  hostAuthorizationAvailable: boolean
  host?: {
    deviceId?: string
    pairingHostOnly?: boolean
    configured: boolean
    online: boolean
    reconnecting: boolean
    recoveryExpiresAt?: number
    lastActiveAt?: number
    error?: string
    account?: string
    authorized: boolean
    accountRequired: boolean
    connectedClients?: Array<{
      deviceId: string
      name: string
      platform?: string
      mode?: 'LAN' | 'P2P' | 'TURN' | 'Relay'
    }>
  }
}

interface RemoteNetworkDetails {
  connectionId?: string
  connectedAt?: number
  recoveryExpiresAt?: number
  controlChannelUrl: string
  controlChannelState: 'connecting' | 'open' | 'closing' | 'closed'
  preferredTransports: RemoteTransportPreference[]
  local: { deviceId: string; name: string; platform: string }
  remote: { deviceId: string; name: string; platform: string }
  webRtc?: {
    mode?: 'LAN' | 'P2P' | 'TURN'
    connectionState: string
    iceConnectionState: string
    dataChannelState?: string
    localCandidateType?: string
    remoteCandidateType?: string
    localAddress?: string
    remoteAddress?: string
    protocol?: string
    relayProtocol?: string
    currentRoundTripTimeMs?: number
    availableOutgoingBitrate?: number
    bytesSent?: number
    bytesReceived?: number
  }
}

export interface RemoteDevice {
  deviceId: string
  name: string
  platform: string
  online: boolean
  clientVersion?: string
  harnessVersion?: string
}

export interface OAuthQrSession {
  qrId: string
  scanUrl: string
  expiresIn: number
}

export type OAuthProvider = string

export type LoginMethod = `oauth:${string}` | 'password'

export interface OAuthQrPollResult {
  status: 'pending' | 'expired' | 'complete'
}

interface RemoteDirectoryEntry {
  name: string
  path: string
  hidden: boolean
}

export interface RemoteDirectoryListing {
  path: string
  home: string
  crumbs: RemoteDirectoryEntry[]
  entries: RemoteDirectoryEntry[]
  truncated: boolean
}

export interface RemoteWorkspaceView {
  workspaceId: string
  path: string
  title: string
}

export interface CodexWorkspaceView extends RemoteWorkspaceView {
  sessionCount: number
}

export interface CursorWorkspaceView extends RemoteWorkspaceView {
  sessionCount: number
}

export interface RemoteWorkspaceSelection {
  /** Desktop-only receipt carried through workspace reload. Never sent to the Host. */
  notification?: { id: string; updatedAt?: number }
  targetDeviceId: string
  workspaceId: string
  backend?: string
  sessionId?: string
}

export interface WorkspacesClientServiceLike {
  list: {
    getSnapshot(): {
      items: ReadonlyArray<{ workspaceId: string }>
      baselinesReady?: boolean
      phase?: string
    }
    subscribe(listener: () => void): () => void
  }
  connectWorkspace(workspaceId: string): Promise<string>
  /** Harness 0.2 owns the main Session retain/release lifecycle here. */
  openSession?(sessionId: string): void
}

export interface SessionsClientServiceLike {
  list: {
    getSnapshot(): { ids: ReadonlyArray<string>; phase: string }
    subscribe(listener: () => void): () => void
  }
  refresh?(): Promise<void>
  open?(sessionId: string): void
  retain?(target: string, options: { source: string }): { sessionId: string; ready?: Promise<unknown>; release(): void }
}

export interface UiWorkspaceClientServiceLike {
  connectWorkspace(workspaceId: string): Promise<string>
  openSession(sessionId: string): void
  archiveSession?(sessionId: string): Promise<void>
  pinSession?(sessionId: string): Promise<void>
  unpinSession?(sessionId: string): Promise<void>
}

interface PluginSettings {
  enabled?: boolean
  role?: 'host' | 'client' | 'both'
  serverUrl?: string
  terminal?: { enabled?: boolean }
  hive?: { enabled?: boolean }
  hostControl?: { enabled?: boolean }
  loopback?: { ports?: number[] }
  remoteTools?: { enabled?: boolean }
  remoteRpcAllowlist?: string[]
  remoteRpcPluginGrants?: import('../remote-rpc-plugins.js').RemoteRpcPlugin[]
  dsBotEnabled?: boolean
  agentShareEnabled?: boolean
  notifications?: { enabled?: boolean }
  forceRelay?: boolean
  logLevel?: 'debug' | 'info' | 'warn' | 'error'
  reconnect?: boolean | {
    enabled?: boolean
    initialDelayMs?: number
    maxDelayMs?: number
    jitter?: number
  }
  codex?: {
    enabled?: boolean
    binary?: string
  }
  cursor?: {
    enabled?: boolean
    binary?: string
  }
  acp?: { enabled?: boolean; backends?: Array<{ id: string; enabled?: boolean; command?: string; args?: string[]; cwd?: string }> }
  sidebar?: { entry?: SidebarEntryStyle }
}

/**
 * The entry style shared between the settings page and the sidebar entry, so a
 * toggle takes effect without a reload. Owned by the client entry point.
 */
export interface SidebarEntryPreference {
  read: () => SidebarEntryStyle
  subscribe: (listener: () => void) => () => void
  publish: (style: SidebarEntryStyle) => void
}

/**
 * Whether Remote Tools injection (and thus the `@` Host mention source) is
 * enabled. `undefined` before the initial settings read or preference publish
 * settles. Owned by the client entry point.
 */
/** Desktop task completion alerts. Owned by the client entry point. */
export interface TaskNotificationsPreference {
  read: () => boolean
  subscribe: (listener: () => void) => () => void
  publish: (enabled: boolean) => void
}

export interface RemoteToolsPreference {
  read: () => boolean | undefined
  subscribe: (listener: () => void) => () => void
  publish: (enabled: boolean) => void
}

/** `ReactDOM.createPortal`, resolved once by the ModuleLoader factory. */
export type PortalRenderer = (children: unknown, container: Element) => unknown

export interface PluginSettingsView {
  remoteRpcPlugins?: import('../remote-rpc-plugins.js').RemoteRpcPlugin[]
  config: PluginSettings
  deviceName: string
  writable: boolean
  applies: 'live' | 'restart'
  association?: PluginAssociation
  associations?: Partial<Record<'host' | 'client', PluginAssociation>>
  acpAvailability?: Record<string, boolean>
  acpDiagnostics?: Record<string, {
    state: 'ready' | 'unavailable' | 'disabled'
    errorCode?: string
    auth: AcpAuthDiagnostic
    capabilities: Record<string, unknown>
  }>
  acpInstallResult?: {
    backend: string
    action: 'configured' | 'installed' | 'download_required'
    downloadUrl?: string
  }
  startupError?: {
    code: string
    message: string
  }
}

export type PluginLogLevel = 'debug' | 'info' | 'warn' | 'error'
export type PluginLogFilter = 'all' | 'warn'

export interface PluginLogEntry {
  seq: number
  timestamp: string
  level: PluginLogLevel
  line: string
}

export interface PluginLogView {
  logLevel: PluginLogLevel
  entries: PluginLogEntry[]
  totalBuffered: number
  filePath?: string
  fileError?: string
}
export interface PluginAssociation {
  method: 'account' | 'host_registration_code' | 'owned_device' | 'device_pairing'
  account?: string
}

export interface PluginConfigureResult {
  status: 'authorized'
  role: 'host' | 'client'
  account?: string
  settings: PluginSettingsView
}

export interface RemoteConnectionProgress {
  label: LocaleKey
  detail: LocaleKey
  percent: number
  transports?: RemoteTransportPreference[]
  activeTransports?: RemoteTransportPreference[]
  routeVerb?: 'trying' | 'using'
}

/** React is supplied by Harness ModuleLoader, never bundled as a second runtime. */
export type ClientReact = {
  Fragment: unknown
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  useEffect(effect: () => void | (() => void), deps: unknown[]): void
  useCallback<T>(callback: T, deps: unknown[]): T
  useMemo<T>(factory: () => T, deps: unknown[]): T
  useRef<T>(initial: T): { current: T }
  useState<T>(initial: T | (() => T)): [T, (value: T | ((previous: T) => T)) => void]
  useSyncExternalStore<T>(
    subscribe: (onStoreChange: () => void) => () => void,
    getSnapshot: () => T,
    getServerSnapshot?: () => T,
  ): T
}
