import type { ControlResult } from './control-result.js'
import { RemoteClientCore } from '@ds-harness-remote/client-core'
import type { AcpAuthDiagnostic, CodexAppFrameData, CodexAppStreamClosedData, RemoteWorkspaceTypeDescription } from '@ds-harness-remote/protocol'
import type { RtcConnectionDiagnostics, RtcIceServer } from '@ds-harness-remote/webrtc'
import { AdaptiveTransport, stunOnlyIceServers } from '@ds-harness-remote/webrtc'
import type { ResolvedConfig } from './config.js'
import type { TrustedPeer } from './identity-store.js'
import type { AccountVerification, AuthorizedPeerDevice, OwnedRoleSource, ServerHostDevice } from './server-api.js'
import { AccountTwoFactorRequired } from './account-two-factor-required.js'
import { SafeCodedError } from './safe-error.js'

export interface ConnectedRemote {
  client: RemoteClientCore
  target: TrustedPeer | (Pick<TrustedPeer, 'deviceId' | 'name' | 'publicKey' | 'platform'> & {
    grantId: string
    membershipId?: never
  })
  transport: AdaptiveTransport
  features: RemoteHostFeatures
  progressRunId: number
  gatewayBaseUrl?: string
  parallelConnections?: boolean
  clientVersion?: string
  harnessVersion?: string
}

export interface RemoteHostFeatures {
  dshWebService?: boolean
  memberRelayUpload?: boolean
  maxUploadBytes?: number
  workspaceUpload?: boolean
  binaryUpload?: boolean
  binaryWorkspaceDownload?: boolean
  largeWorkspaceDownloadChunks?: boolean
  attentionInbox?: boolean
  commandList: boolean
  terminal: boolean
  remoteGateway: boolean
  sessionFormat?: 3
  codex: boolean
  codexProjectManagement?: boolean
  codexCommands?: boolean
  workspaceGit?: boolean
  cursor: boolean
  antigravity: boolean
  pi?: boolean
  opencode: boolean
  claude?: boolean
  hermes?: boolean
  kimi?: boolean
  copilot?: boolean
  acpModelLoadsSession?: boolean
  acpOpencodeArchive?: boolean
  acpSessionTools?: boolean
  acpHistoryPage?: boolean
  workspaceTypes?: readonly RemoteWorkspaceTypeDescription[]
  pluginStream?: boolean
  pluginRoute: boolean
}

export interface CodexLoopbackStream {
  target: { kind: 'remote'; client: RemoteClientCore } | { kind: 'local' }
  frames: Array<{ method: string; params: unknown }>
  closed?: string
  unsubscribe: () => void
  close: () => Promise<void>
  wake: () => void
}

export const DIRECT_WEBRTC_NEGOTIATE_TIMEOUT_MS = 12_000

export const DIRECT_LAN_PROGRESS_DISPLAY_MS = 1_400

export const HOST_AUTHORIZATION_ERRORS = new Set([
  'ACCOUNT_AUTH_REQUIRED',
  'AUTH_INVALID',
  'DEVICE_OWNERSHIP_REQUIRED',
  'DEVICE_REVOKED',
  'TOKEN_EXPIRED',
])

export type TransportAttempt = 'direct' | 'turn' | 'relay'

export interface ConnectionProgressState {
  runId: number
  targetDeviceId: string
  phase: 'checking-host' | 'authorizing-peer' | 'probing' | 'connected'
  activeTransports?: Array<'lan' | 'p2p' | 'turn' | 'relay'>
}

export interface RemoteDirectoryEntry {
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

export interface RemoteWorkspaceSelection {
  targetDeviceId: string
  workspaceId: string
  backend?: string
  sessionId?: string
}

export interface RemoteDeviceView {
  deviceId: string
  name: string
  platform: string
  membershipId?: string
  authorization?: 'agent-share'
  grantId?: string
  expiresAt?: number
  online: boolean
  lastSeenAt?: number
  clientVersion?: string
  harnessVersion?: string
}

export interface HostConnectionRpc {
  handle(
    channel: string,
    handler: (endpoint: string, payload: unknown, signal: AbortSignal) => Promise<ControlResult<unknown>>,
    options: { authority: 'loopback' | 'trusted-host' },
  ): () => Promise<void>
}

export interface HostConnectionAdmission {
  rejection?: number
  peer?: unknown
}

export interface HostConnectionHandle {
  requestRejection?(request: { headers: Record<string, string | string[] | undefined> }): number | undefined
  admit?(request: { headers: Record<string, string | string[] | undefined> }): HostConnectionAdmission | undefined
  rpc: HostConnectionRpc
}

export interface HostAuthorizationControl {
  testRelay?(input: unknown): Promise<boolean>
  configureRelay?(input?: unknown): Promise<{ endpoint: string | null }>
  createAgentShareInvite?(signal?: AbortSignal): Promise<{ code: string; expiresAt: number }>
  createdAgentShares?(signal?: AbortSignal): Promise<import('./server-api.js').AgentShareGrant[]>
  localAttentionSnapshot?(): {
    hostId: string
    revision: number
    items: Array<{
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
  } | undefined
  ackLocalAttentionUnread?(itemIds: readonly string[]): { ok: true }
  setAgentBackends?(config: ResolvedConfig): Promise<void>
  setHiveEnabled?(enabled: boolean): void
  listHiveRooms?(): import('./hive/settings.js').HiveRoomView[]
  applyHiveChange?(target: import('./hive/settings.js').HiveChange): Promise<boolean>
  setTerminalEnabled?(enabled: boolean): void
  setLoopbackPorts?(ports: readonly number[]): void
  pluginHttpOwner?(endpoint: string): string | { kind: 'builtin' } | undefined
  remoteRpcPlugins?(): import('./remote-rpc-plugins.js').RemoteRpcPlugin[]
  setRemoteRpcAllowlist?(endpoints: readonly string[], grants?: ResolvedConfig['remoteRpcPluginGrants'], dsBotEnabled?: boolean, agentShareEnabled?: boolean): void
  pairingControl?(action: 'start' | 'status' | 'confirm' | 'cancel', input: { sessionId?: string; verificationCode?: string }): Promise<import('./pairing-contract.js').HostPairingView | undefined>
  hostStatus(): {
    deviceId?: string
    configured: boolean
    online: boolean
    reconnecting: boolean
    recoveryExpiresAt?: number
    lastActiveAt?: number
    error?: string
    account?: string
    authorized: boolean
    accountRequired: boolean
    pairingHostOnly?: boolean
    connectedClients?: Array<{
      deviceId: string
      name: string
      platform?: string
      mode?: 'LAN' | 'P2P' | 'TURN' | 'Relay'
    }>
  }
  acpDiagnostics?(): Record<string, {
    state: 'ready' | 'unavailable' | 'disabled'
    errorCode?: string
    auth: AcpAuthDiagnostic
    capabilities: Record<string, unknown>
  }>
  hasStoredAuthorization?(): Promise<boolean>
  hasUsableStoredAuthorization?(): Promise<boolean>
  reconnectHost(): void
  clearHostAuthorization(): Promise<void>
  localHarnessVersion?(): string | undefined
  authorizeHostAsOwned(accessToken: string, account?: string, source?: OwnedRoleSource): Promise<unknown>
  authorizeHostWithAccount(email: string, password: string, verification?: AccountVerification): Promise<unknown>
  authorizeHostWithCode(code: string): Promise<unknown>
  codexStatus?(): { available: boolean }
  codexCall?(input: unknown, signal?: AbortSignal): Promise<unknown>
  codexRespond?(input: unknown, signal?: AbortSignal): Promise<{ resolved: true }>
  codexOpenStream?(
    input: unknown,
    publish: (event: 'codex.app.frame' | 'codex.app.stream.closed', data: CodexAppFrameData | CodexAppStreamClosedData) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<unknown>
  codexCloseStream?(input: unknown): Promise<unknown>
}

export class ClientModeError extends SafeCodedError {
  constructor(code: string, message: string, readonly retryable = false) { super(code, message) }
}

export class UploadSizeError extends ClientModeError {
  constructor(readonly limitBytes: number, readonly relay: boolean, message: string) {
    super('INVALID_MESSAGE', message)
  }
}

export function assertAuthorizedHost(listed: ServerHostDevice, descriptor: AuthorizedPeerDevice): void {
  if (descriptor.role !== 'host' || descriptor.deviceId !== listed.deviceId
    || descriptor.membershipId !== listed.membershipId) {
    throw new ClientModeError('PEER_IDENTITY_MISMATCH', 'Server Host details do not match the authorized device list.')
  }
}

export function websocketUrl(baseUrl: string): string {
  const url = new URL(baseUrl)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.pathname = `${url.pathname.replace(/\/$/, '')}/ws/v1/connect`
  return url.toString()
}

export function webrtcDiagnosticsLogFields(diagnostics: RtcConnectionDiagnostics | undefined): Record<string, unknown> {
  if (diagnostics === undefined) return {}
  return {
    rtcConnectionState: safeRtcState(diagnostics.connectionState),
    rtcIceConnectionState: safeRtcState(diagnostics.iceConnectionState),
    rtcIceGatheringState: safeRtcState(diagnostics.iceGatheringState),
    rtcLocalCandidates: safeCandidateTelemetry(diagnostics.localCandidates),
    rtcRemoteCandidates: safeCandidateTelemetry(diagnostics.remoteCandidates),
    rtcCandidatePairs: safeCandidatePairTelemetry(diagnostics.candidatePairs),
    rtcFilteredLocalCandidates: safeCandidateTelemetry(diagnostics.filteredLocalCandidates),
    rtcFilteredCandidatePairs: safeCandidateTelemetry(diagnostics.filteredCandidatePairs),
    ...(diagnostics.selectedPath === undefined ? {} : { rtcSelectedPath: safeRtcSelectedPath(diagnostics.selectedPath) }),
  }
}

function safeRtcState(value: string): string {
  return safeRtcText(value, ['new', 'connecting', 'connected', 'disconnected', 'failed', 'closed', 'checking', 'completed', 'gathering', 'complete']) ?? 'unknown'
}

function safeRtcText(value: unknown, allowed: readonly string[]): string | undefined {
  return typeof value === 'string' && allowed.includes(value) ? value : undefined
}

function safeRtcProtocol(value: unknown): string | undefined {
  return typeof value === 'string' ? safeRtcText(value.toLowerCase(), ['udp', 'tcp', 'tls']) : undefined
}

function safeRtcCount(value: number): number {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0
}

function safeRtcCountMap(value: object, allowed: readonly string[]): Record<string, number> {
  return Object.fromEntries(Object.entries(value)
    .filter(([key, count]) => allowed.includes(key) && Number.isSafeInteger(count) && count >= 0))
}

function safeCandidateTelemetry(value: RtcConnectionDiagnostics['localCandidates']): Record<string, unknown> {
  return {
    total: safeRtcCount(value.total),
    byType: safeRtcCountMap(value.byType, ['host', 'srflx', 'prflx', 'relay', 'unknown']),
    byFamily: safeRtcCountMap(value.byFamily, ['ipv4', 'ipv6', 'unknown']),
    byScope: safeRtcCountMap(value.byScope, ['private', 'public', 'loopback', 'link-local', 'cgnat', 'reserved', 'unknown']),
    byProtocol: safeRtcCountMap(value.byProtocol, ['udp', 'tcp', 'tls', 'unknown']),
  }
}

function safeCandidatePairTelemetry(value: RtcConnectionDiagnostics['candidatePairs']): Record<string, unknown> {
  return {
    total: safeRtcCount(value.total),
    nominated: safeRtcCount(value.nominated),
    selected: safeRtcCount(value.selected),
    byState: safeRtcCountMap(value.byState, ['new', 'checking', 'connected', 'completed', 'disconnected', 'failed', 'closed', 'frozen', 'waiting', 'in-progress', 'succeeded', 'selected', 'unknown']),
    byLocalType: safeRtcCountMap(value.byLocalType, ['host', 'srflx', 'prflx', 'relay', 'unknown']),
    byRemoteType: safeRtcCountMap(value.byRemoteType, ['host', 'srflx', 'prflx', 'relay', 'unknown']),
    byLocalFamily: safeRtcCountMap(value.byLocalFamily, ['ipv4', 'ipv6', 'unknown']),
    byRemoteFamily: safeRtcCountMap(value.byRemoteFamily, ['ipv4', 'ipv6', 'unknown']),
    byLocalScope: safeRtcCountMap(value.byLocalScope, ['private', 'public', 'loopback', 'link-local', 'cgnat', 'reserved', 'unknown']),
    byRemoteScope: safeRtcCountMap(value.byRemoteScope, ['private', 'public', 'loopback', 'link-local', 'cgnat', 'reserved', 'unknown']),
  }
}

function safeRtcSelectedPath(path: NonNullable<RtcConnectionDiagnostics['selectedPath']>): Record<string, unknown> {
  const safeNumber = (value: number | undefined): number | undefined =>
    value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined
  const protocol = safeRtcProtocol(path.protocol)
  const relayProtocol = safeRtcProtocol(path.relayProtocol)
  return {
    ...(safeRtcText(path.transport, ['lan', 'p2p', 'turn']) === undefined ? {} : { transport: path.transport }),
    ...(safeRtcText(path.mode, ['LAN', 'P2P', 'TURN']) === undefined ? {} : { mode: path.mode }),
    ...(safeRtcText(path.localCandidateType, ['host', 'srflx', 'prflx', 'relay']) === undefined ? {} : { localCandidateType: path.localCandidateType }),
    ...(safeRtcText(path.remoteCandidateType, ['host', 'srflx', 'prflx', 'relay']) === undefined ? {} : { remoteCandidateType: path.remoteCandidateType }),
    ...(safeRtcText(path.localAddressScope, ['private', 'public', 'loopback', 'link-local', 'cgnat', 'reserved', 'unknown']) === undefined ? {} : { localAddressScope: path.localAddressScope }),
    ...(safeRtcText(path.remoteAddressScope, ['private', 'public', 'loopback', 'link-local', 'cgnat', 'reserved', 'unknown']) === undefined ? {} : { remoteAddressScope: path.remoteAddressScope }),
    ...(protocol === undefined ? {} : { protocol }),
    ...(relayProtocol === undefined ? {} : { relayProtocol }),
    ...(safeNumber(path.currentRoundTripTimeMs) === undefined ? {} : { currentRoundTripTimeMs: path.currentRoundTripTimeMs }),
    ...(safeNumber(path.availableOutgoingBitrate) === undefined ? {} : { availableOutgoingBitrate: path.availableOutgoingBitrate }),
  }
}

export function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ClientModeError('INVALID_MESSAGE', 'The control request payload is invalid.')
  }
  return value as Record<string, unknown>
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function readAccountVerification(value: unknown): AccountVerification | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value) || typeof value.challenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.challenge)
    || typeof value.code !== 'string' || value.code.trim().length === 0 || value.code.trim().length > 64
    || typeof value.serverUrl !== 'string') {
    throw new ClientModeError('INVALID_MESSAGE', 'Invalid two-factor verification input.')
  }
  return { challenge: value.challenge, code: value.code.trim(), serverUrl: value.serverUrl }
}

export function ok(value: unknown): ControlResult<unknown> { return { ok: true, value } }

export function fail(error: unknown): ControlResult<unknown> {
  const source = error instanceof Error ? error : undefined
  const remoteCode = source !== undefined && 'code' in source && typeof source.code === 'string'
    ? source.code
    : source instanceof ClientModeError ? source.code : undefined
  const retryable = source !== undefined && 'retryable' in source && typeof source.retryable === 'boolean'
    ? source.retryable
    : source instanceof ClientModeError ? source.retryable : false
  return {
    ok: false,
    error: {
      code: 'internal',
      message: source?.message ?? 'The remote-mode operation failed.',
      details: {
        ...(remoteCode === undefined ? {} : { remoteCode }),
        retryable,
        ...(source instanceof UploadSizeError ? { uploadLimitBytes: source.limitBytes, relay: source.relay } : {}),
        ...(source instanceof AccountTwoFactorRequired ? { challenge: source.challenge, serverUrl: source.serverUrl } : {}),
      },
    },
  }
}

export function shortId(value: string): string { return value.length <= 12 ? value : `${value.slice(0, 8)}…${value.slice(-4)}` }

export async function waitForCodexFrames(stream: CodexLoopbackStream, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new ClientModeError('RPC_ABORTED', 'The Codex event poll was cancelled.')
  await new Promise<void>((resolve, reject) => {
    const previousWake = stream.wake
    const timer = setTimeout(done, 25_000)
    const onAbort = () => {
      cleanup()
      reject(new ClientModeError('RPC_ABORTED', 'The Codex event poll was cancelled.'))
    }
    function cleanup() {
      clearTimeout(timer)
      stream.wake = previousWake
      signal?.removeEventListener('abort', onAbort)
    }
    function done() {
      cleanup()
      resolve()
    }
    stream.wake = () => {
      previousWake()
      done()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function rtcFailureCode(error: Error): string {
  const code = 'code' in error ? error.code : undefined
  return typeof code === 'string' && /^RTC_(?:FAILED|UNAVAILABLE|CLOSED|ABORTED|INVALID_STATE|CONNECT_TIMEOUT|SEND_TIMEOUT)$/.test(code)
    ? code : 'RTC_FAILED'
}

export function preferredTransportsForAttempt(attempt: TransportAttempt): Array<'lan' | 'p2p' | 'turn' | 'relay'> {
  if (attempt === 'direct') return ['lan', 'p2p', 'relay']
  if (attempt === 'turn') return ['turn', 'relay']
  return ['relay']
}

export function transportPreferenceForMode(
  mode: 'LAN' | 'P2P' | 'TURN' | 'Relay' | 'Disconnected',
): 'lan' | 'p2p' | 'turn' | 'relay' | undefined {
  if (mode === 'LAN') return 'lan'
  if (mode === 'P2P') return 'p2p'
  if (mode === 'TURN') return 'turn'
  if (mode === 'Relay') return 'relay'
  return undefined
}

export function iceServersForAttempt(attempt: TransportAttempt, iceServers: RtcIceServer[]): RtcIceServer[] {
  return attempt === 'direct' ? stunOnlyIceServers(iceServers) : iceServers
}
