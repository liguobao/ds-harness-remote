import type { AgentAcpFrameData } from '@ds-harness-remote/protocol'
import type { HandoffPacket } from '../lib/handoff-context'
import type { ProbeNetwork } from '../lib/network-route'
import type { AppLanguage, LanguagePreference } from '../locales/i18n'
import type { AccountMembership, OAuthProviderInfo, OAuthQrPollResult, OAuthQrSession } from '../services/api'
import type {
  AgentBackend,
  AgentPresetOption,
  ChatItem,
  ChatMessage,
  ConnectionNetworkDetails,
  ConnectionProbeTransport,
  ConnectionSnapshot,
  ConnectionStage,
  DefaultPermissionPreset,
  DeviceIdentity,
  HostDescriptor,
  ModelSelection,
  MuxStreamFrame,
  PromptImage,
  RedirectLoginMethod,
  RemoteDevice,
  RemoteSession,
  ScheduleCatalogEntry,
  ScheduleCreateRequest,
  ScheduleDeliveryRecord,
  ScheduleRecord,
  ScheduleTimingChange,
  ScheduleUpdateRequest,
  ScheduleUpdateResult,
  SendMessageResult,
  ServerConfig,
  ServerProfile,
  SessionModels,
  TransportPreference,
  WorkspaceShortcut,
  WorkspaceView,
} from '../types'
import type { ActivityDockMode, ChatAppearance, HighContrastPreference, ThemePreference } from '../ui/theme'
import type { BusySendMode, QuickPromptActionMode } from '../services/storage'

type BootPhase = 'loading' | 'ready' | 'error'

type AuthPhase = 'idle' | 'authenticating' | 'complete' | 'error'

/** Provider discovery result for QR sign-in; the Base URL is already normalized. */
export interface QrProviderList {
  baseUrl: string
  providers: OAuthProviderInfo[]
}

/** A QR sign-in session bound to the Server and provider that created it. */
export interface QrLoginStart {
  baseUrl: string
  provider: OAuthProviderInfo
  session: OAuthQrSession
}

export interface HandoffSessionParams {
  targetBackend: AgentBackend
  targetWorkspaceId?: string
  registerPath?: string
  targetSessionId?: string
  instruction: string
  packet: HandoffPacket
  mode: 'send' | 'draft'
}

export interface HandoffSessionResult {
  ok: boolean
  session?: RemoteSession
  workspace?: WorkspaceView
  delivered?: 'sent' | 'kept' | 'draft' | 'draft-fallback'
  error?: string
}

export interface AppState {
  bootPhase: BootPhase
  config?: ServerConfig
  serverProfiles: ServerProfile[]
  activeServerProfileId?: string
  identity?: DeviceIdentity
  account?: string
  devices: RemoteDevice[]
  selectedDevice?: RemoteDevice
  connection: ConnectionSnapshot
  connectionStage?: ConnectionStage
  connectionProbeOrder: ConnectionProbeTransport[]
  connectionNetworkDetails?: ConnectionNetworkDetails
  hostDescriptor?: HostDescriptor
  agentsOnly?: boolean
  hostSessionEvents: boolean
  hostWorkspaceGit: boolean
  hostWorkspaceGitTurns: boolean
  acpMessageForkSupported: boolean
  codexAvailable: boolean
  cursorAvailable: boolean
  antigravityAvailable: boolean
  piAvailable: boolean
  opencodeAvailable: boolean
  opencodeArchiveSupported: boolean
  claudeAvailable: boolean
  hermesAvailable: boolean
  kimiAvailable: boolean
  copilotAvailable: boolean
  customAcpBackends?: string[]
  workspaceCatalog?: { backend: AgentBackend; loading: boolean; error?: string }
  workspaces: WorkspaceView[]
  favoriteWorkspaces: WorkspaceShortcut[]
  /** Newest first; the home screen falls back to these when Favorites is empty. */
  recentWorkspaces: WorkspaceShortcut[]
  archivedSessionIds: string[]
  archivedSessionsLoading: boolean
  pinnedSessionIds: string[]
  sessions: RemoteSession[]
  selectedSession?: RemoteSession
  /** History and the current connection's Codex event subscription are ready. */
  codexReadySessionId?: string
  acpReadOnlySessionId?: string
  /** Successfully opened in this remote-use lifecycle; retained across transport recovery. */
  currentWorkSessionIds: string[]
  messages: Record<string, ChatItem[]>
  sessionLifecycles: Record<string, { seq: number; running: boolean; startedAt?: number; turn?: string; modelRetry?: string; finished?: 'completed' | 'failed' }>
  sessionProjectionSeqs: Record<string, Record<string, number>>
  harnessTimeline?: { sessionId: string; seq: number; value: unknown; removed?: boolean }
  feedbackBySession: Record<string, Map<string, ChatMessage['feedback']>>
  sessionModels?: SessionModels
  modelSelecting: boolean
  permissionSelecting: boolean
  agentPresetOptions?: AgentPresetOption[]
  agentPresetLoading: boolean
  agentPresetSelecting: boolean
  agentTeamToggling: boolean
  historyHasMore: boolean
  historyTurnIncomplete: boolean
  historyLoadingOlder: boolean
  oldestLoadedSeq?: number
  previewImageUri?: string
  setPreviewImageUri(uri?: string): void
  transportPreference: TransportPreference
  hapticsEnabled: boolean
  setHapticsEnabled(value: boolean): Promise<void>
  compactHistory: boolean
  setCompactHistory(value: boolean): Promise<void>
  languagePreference: LanguagePreference
  language: AppLanguage
  memberShortcutScopes: string[]
  membershipLinkHiddenUntil: number
  statusBarVisible: boolean
  themePreference: ThemePreference
  highContrastPreference: HighContrastPreference
  chatAppearance: ChatAppearance
  activityDockMode: ActivityDockMode
  quickPromptActionMode: QuickPromptActionMode
  busySendMode: BusySendMode
  defaultPermissionPreset: DefaultPermissionPreset
  pendingOAuthBaseUrl?: string
  pendingOAuthLoginMethod?: RedirectLoginMethod
  scheduleTasks: ScheduleCatalogEntry[]
  scheduleLoading: boolean
  scheduleError?: string
  authPhase: AuthPhase
  refreshing: boolean
  startupHostName?: string
  startupPins?: RemoteDevice[]
  busyAction?: string
  error?: string
  pendingHarnessCommand?: {
    kind: 'compaction' | 'command'
    sessionId: string
    loadGeneration: number
    connectionGeneration: number
    operationId?: string
  }
  commandResult?: { sessionId: string; text: string }
  /** Remembered host from the last successful connect (persisted). */
  lastConnectedDeviceId?: string
  /**
   * Set during bootstrap when that host is trusted + online. Retained for the
   * auto-connect entry point; boot routing currently lands on the device list.
   */
  pendingAutoConnectDeviceId?: string
  /** True when credentials are invalid and the UI should show the sign-in screen. */
  reauthRequired: boolean

  loadScheduleTasks(): Promise<void>
  createScheduleTask(sessionId: string, request: ScheduleCreateRequest): Promise<ScheduleRecord | null>
  updateScheduleTask(sessionId: string, id: string, expected: ScheduleRecord, options?: { change?: ScheduleTimingChange; title?: string; prompt?: string }): Promise<ScheduleUpdateResult | null>
  toggleScheduleTask(task: ScheduleCatalogEntry): Promise<boolean>
  deleteScheduleTask(sessionId: string, id: string): Promise<boolean>
  loadScheduleHistory(sessionId: string, id: string): Promise<ScheduleDeliveryRecord[]>
  bootstrap(): Promise<void>
  requireReauth(message?: string): Promise<void>
  consumePendingAutoConnect(): string | undefined
  selectServer(input: string): Promise<string | undefined>
  addServerProfile(input: { name?: string; baseUrl: string }): Promise<ServerProfile | undefined>
  updateServerProfile(profileId: string, patch: { name?: string; baseUrl?: string }): Promise<boolean>
  deleteServerProfile(profileId: string): Promise<boolean>
  switchServerProfile(profileId: string): Promise<'switched' | 'reauth' | 'failed'>
  configureServer(input: string, email: string, password: string, verification?: { challenge: string; code: string }): Promise<boolean | { challenge: string } | { expired: true }>
  startOAuth(input: string): Promise<string | undefined>
  startGithubOAuth(input: string): Promise<string | undefined>
  startGoogleOAuth(input: string): Promise<string | undefined>
  startQQOAuth(input: string): Promise<string | undefined>
  completeOAuth(token: string): Promise<boolean>
  listLoginProviders(input: string): Promise<QrProviderList | undefined>
  listQrProviders(input: string): Promise<QrProviderList | undefined>
  startQrLogin(input: string, providerId: string): Promise<QrLoginStart | undefined>
  pollQrLogin(baseUrl: string, qrId: string): Promise<OAuthQrPollResult | undefined>
  completeQrLogin(baseUrl: string, token: string, method: RedirectLoginMethod): Promise<boolean>
  refreshDevices(mode?: 'auto' | 'force' | 'startup'): Promise<void>
  refreshWorkspaces(backend?: AgentBackend): Promise<void>
  refreshSessionStatus(): Promise<void>
  syncHarnessCatalog(): Promise<void>
  loadArchivedSessions(): Promise<void>
  refreshConnectionNetworkDetails(): Promise<void>
  resumeConnection(reason?: 'route-change' | 'network-restored' | 'foreground', networkType?: ProbeNetwork): Promise<void>
  trustDevice(device: RemoteDevice): Promise<boolean>
  forgetDevice(deviceId: string): Promise<boolean>
  renameDevice(deviceId: string, name: string): Promise<boolean>
  connectDevice(device: RemoteDevice, options?: { forceRelay?: boolean }): Promise<boolean>
  reconnect(options?: { forceRelay?: boolean; restoreSession?: boolean }): Promise<boolean>
  disconnect(): Promise<void>
  openSession(session: RemoteSession, options?: { fillCompletedTurn?: boolean; recoveryAttempt?: number }): Promise<boolean>
  updateCodexGoal(sessionId: string, update: { objective: string } | { status: 'active' | 'paused' }): Promise<boolean>
  sendMessage(text: string, images?: PromptImage[], reuseRpcId?: string, files?: import('../types').ChatFile[]): Promise<SendMessageResult>
  retrySendMessage(itemId: string): Promise<boolean>
  updateQueueItem(itemId: string, action: 'remove' | 'steer', rpcId?: string): Promise<boolean>
  forkChatMessage(message: ChatMessage): Promise<boolean>
  quoteChatMessage(text: string, sessionId?: string): void
  rateMessage(message: ChatMessage, rating: 'positive' | 'negative'): Promise<boolean>
  stopSession(): Promise<void>
  respondApproval(itemId: string, outcome: 'allowed-once' | 'rejected', sessionId: string): Promise<void>
  holdQuestionTimeout(itemId: string): void
  respondQuestion(itemId: string, selected: Record<string, string[]>, custom?: Record<string, string>): Promise<void>
  createSession(workspaceId?: string, backend?: AgentBackend): Promise<boolean>
  loadSessionHandoffItems(session: RemoteSession): Promise<ChatItem[]>
  handoffSession(params: HandoffSessionParams): Promise<HandoffSessionResult>
  forkSession(sessionId: string, backend?: RemoteSession['backend'], lastTurnId?: string, messageId?: string): Promise<RemoteSession | undefined>
  archiveSession(sessionId: string, backend?: RemoteSession['backend']): Promise<boolean>
  unarchiveSession(sessionId: string, backend?: RemoteSession['backend']): Promise<boolean>
  pinSession(sessionId: string, backend?: RemoteSession['backend']): Promise<boolean>
  unpinSession(sessionId: string, backend?: RemoteSession['backend']): Promise<boolean>
  renameSession(sessionId: string, title: string, backend?: RemoteSession['backend']): Promise<boolean>
  selectModel(selection: ModelSelection): Promise<boolean>
  selectPermission(preset: string): Promise<boolean>
  loadAgentPresets(): Promise<boolean>
  selectAgentPreset(preset: string): Promise<boolean>
  setAgentTeamEnabled(enabled: boolean): Promise<boolean>
  loadOlderHistory(mode?: 'page' | 'auto' | 'turn'): Promise<void>
  workspaceCreate(path: string, backend?: AgentBackend): Promise<WorkspaceView | undefined>
  workspaceRename(workspaceId: string, title: string): Promise<boolean>
  workspaceDelete(workspaceId: string): Promise<boolean>
  workspaceMove(workspaceId: string, beforeWorkspaceId?: string): Promise<boolean>
  /** Toggle the home-screen shortcut for a workspace; resolves to its new favorited state. */
  toggleFavoriteWorkspace(workspace: WorkspaceView): Promise<boolean>
  removeFavoriteWorkspace(deviceId: string, key: string): Promise<boolean>
  /** Open the most recently updated conversation of a saved workspace; undefined when it has none. */
  openFavoriteWorkspaceSession(key: string): Promise<RemoteSession | undefined>
  hostCreateDirectory(path: string, name: string): Promise<string | undefined>
  hostListDirectory(path?: string): Promise<import('../types').DirectoryListing | undefined>
  setTransportPreference(preference: TransportPreference): Promise<void>
  setLanguagePreference(preference: LanguagePreference): Promise<void>
  refreshAccountMembership(): Promise<AccountMembership | undefined>
  hideMembershipLink(): Promise<void>
  setStatusBarVisible(visible: boolean): Promise<void>
  setThemePreference(preference: ThemePreference): Promise<void>
  setHighContrastPreference(value: HighContrastPreference): Promise<void>
  setChatAppearance(appearance: Partial<ChatAppearance>): Promise<void>
  resetChatAppearance(): Promise<void>
  setActivityDockMode(mode: ActivityDockMode): Promise<void>
  setQuickPromptActionMode(mode: QuickPromptActionMode): Promise<void>
  setBusySendMode(mode: BusySendMode): Promise<void>
  setDefaultPermissionPreset(preset: DefaultPermissionPreset): Promise<void>
  syncSystemLocales(localeTags: readonly string[]): void
  resetLocalData(): Promise<void>
  signOut(): Promise<void>
  setOffline(): void
  clearError(): void
  handleMuxFrame(frame: MuxStreamFrame): void
  handleCodexFrame(frame: { method: string; params: unknown }): void
  handleCodexFrames(frames: { method: string; params: unknown }[]): void
  handleCursorFrame(frame: AgentAcpFrameData): void
  handleCursorFrames(frames: readonly AgentAcpFrameData[]): void
}

export const disconnected: ConnectionSnapshot = {
  phase: 'disconnected',
  stats: { mode: 'Disconnected', connected: false },
}

const EMPTY_STRINGS: readonly string[] = []

export function selectCustomAcpBackends(state: Pick<AppState, 'customAcpBackends'>): readonly string[] {
  return state.customAcpBackends ?? EMPTY_STRINGS
}

export function initialData(): Pick<AppState,
  'config' | 'serverProfiles' | 'activeServerProfileId' | 'account' | 'devices' | 'selectedDevice' | 'connection' | 'hostDescriptor' | 'agentsOnly' | 'hostSessionEvents' | 'hostWorkspaceGit' | 'hostWorkspaceGitTurns' | 'acpMessageForkSupported' | 'codexAvailable' | 'cursorAvailable' | 'antigravityAvailable' | 'piAvailable' | 'opencodeAvailable' | 'opencodeArchiveSupported' | 'claudeAvailable' | 'hermesAvailable' | 'kimiAvailable' | 'copilotAvailable' | 'customAcpBackends' | 'workspaceCatalog' | 'workspaces' |
  'favoriteWorkspaces' | 'recentWorkspaces' | 'archivedSessionIds' | 'archivedSessionsLoading' | 'pinnedSessionIds' | 'sessions' | 'selectedSession' | 'codexReadySessionId' | 'currentWorkSessionIds' | 'messages' | 'sessionModels' | 'modelSelecting' | 'permissionSelecting' | 'agentPresetOptions' | 'agentPresetLoading' | 'agentPresetSelecting' | 'agentTeamToggling' |
  'acpReadOnlySessionId' | 'historyHasMore' | 'historyTurnIncomplete' | 'historyLoadingOlder' | 'oldestLoadedSeq' | 'transportPreference' | 'authPhase' | 'refreshing' | 'busyAction' | 'error' |
  'connectionProbeOrder' | 'connectionNetworkDetails' | 'reauthRequired' | 'feedbackBySession' | 'pendingHarnessCommand' | 'commandResult' | 'sessionLifecycles' | 'sessionProjectionSeqs' | 'harnessTimeline'> {
  return {
    config: undefined,
    serverProfiles: [],
    activeServerProfileId: undefined,
    account: undefined,
    devices: [],
    selectedDevice: undefined,
    connection: disconnected,
    connectionProbeOrder: [],
    connectionNetworkDetails: undefined,
    hostDescriptor: undefined,
    agentsOnly: false,
    hostSessionEvents: false,
    hostWorkspaceGit: false,
    hostWorkspaceGitTurns: false,
    acpMessageForkSupported: false,
    codexAvailable: false,
    cursorAvailable: false,
    antigravityAvailable: false,
    piAvailable: false,
    opencodeAvailable: false,
    opencodeArchiveSupported: false,
    claudeAvailable: false,
    hermesAvailable: false,
    kimiAvailable: false,
    copilotAvailable: false,
    customAcpBackends: [],
    workspaceCatalog: undefined,
    workspaces: [],
    favoriteWorkspaces: [],
    recentWorkspaces: [],
    archivedSessionIds: [],
    archivedSessionsLoading: false,
    pinnedSessionIds: [],
    sessions: [],
    selectedSession: undefined,
    codexReadySessionId: undefined,
    acpReadOnlySessionId: undefined,
    currentWorkSessionIds: [],
    messages: {},
    sessionLifecycles: {},
    sessionProjectionSeqs: {},
    harnessTimeline: undefined,
    feedbackBySession: {},
    pendingHarnessCommand: undefined,
    commandResult: undefined,
    sessionModels: undefined,
    modelSelecting: false,
    permissionSelecting: false,
    agentPresetOptions: undefined,
    agentPresetLoading: false,
    agentPresetSelecting: false,
    agentTeamToggling: false,
    historyHasMore: false,
    historyTurnIncomplete: false,
    historyLoadingOlder: false,
    oldestLoadedSeq: undefined,
    transportPreference: 'auto',
    authPhase: 'idle',
    refreshing: false,
    busyAction: undefined,
    error: undefined,
    reauthRequired: false,
  }
}

/** Shared action signatures; the connection and stream lifecycle remain owned by SessionRuntime. */
export interface StoreAccess {
  get: () => AppState
  set: (partial: Partial<AppState> | ((state: AppState) => Partial<AppState>)) => void
}

export function selectKnownMember(state: AppState): boolean {
  return !!state.config && !!state.account && state.memberShortcutScopes.includes(JSON.stringify([state.config.baseUrl, state.account]))
}
