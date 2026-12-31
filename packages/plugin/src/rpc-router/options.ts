import type { RemotePluginAccessSummary, RemoteWorkspaceTypeDescription } from '@ds-harness-remote/protocol'
import type { AcpPeerBridge } from '../acp/peer-bridge.js'
import type { AttentionPeerRoute } from '../attention-tracker.js'
import type { CodexPeerBridge } from '../codex/peer-bridge.js'
import type { DshWebPeer } from '../dsh-web-host.js'
import type { DshWebLanPeer } from '../dsh-web-lan.js'
import type { GrindRouteBridge } from '../grind-route-bridge.js'
import type { HarnessRemoteBridge } from '../harness-remote-bridge.js'
import type { LanUploadHost } from '../lan-upload.js'
import type { SafeLogger } from '../logging.js'
import type { LoopbackHost } from '../loopback-host.js'
import type { ModelShareHost } from '../model-share/host.js'
import type { PluginRouteBridge } from '../plugin-route-bridge.js'
import type { SessionTransferPeer } from '../session-transfer.js'
import type { TransportUpgradeHost } from '../transport-upgrade.js'
import type { AuthenticatedPeerChannel } from '../types.js'
import type { WorkspaceGitHost } from '../workspace-git.js'
import type { WorkspaceUploadHost } from '../workspace-upload.js'
import {
  HOST_CAPABILITIES,
  type CapabilitiesProvider,
  type NormalizedRpcRouterDeps,
  type RemoteCompactionRoute,
  type RpcRouterOptions,
} from './types.js'

const DEFAULT_MAX_PENDING = 128
const defaultCapabilities: CapabilitiesProvider = () => HOST_CAPABILITIES

export type PositionalRpcRouterArgs = [
  maxPending?: number,
  logger?: SafeLogger,
  _reserved?: undefined,
  harnessRemote?: HarnessRemoteBridge,
  capabilities?: CapabilitiesProvider,
  codex?: CodexPeerBridge,
  acp?: AcpPeerBridge,
  loopback?: LoopbackHost,
  workspaceTypes?: () => readonly RemoteWorkspaceTypeDescription[],
  pluginRoute?: PluginRouteBridge,
  workspaceUpload?: WorkspaceUploadHost,
  compaction?: RemoteCompactionRoute,
  lanUpload?: LanUploadHost,
  transportUpgrade?: TransportUpgradeHost,
  sessionTransfer?: SessionTransferPeer,
  dshWeb?: DshWebPeer,
  lanWeb?: DshWebLanPeer,
  sameLinkIpv6Endpoints?: AuthenticatedPeerChannel['sameLinkIpv6Endpoints'],
  workspaceGit?: WorkspaceGitHost,
  attention?: AttentionPeerRoute,
  enableLargeSecureMessages?: () => void,
  modelShare?: ModelShareHost,
  pluginStream?: import('../plugin-stream.js').PluginStreamPeer,
  grindRoute?: GrindRouteBridge,
  pluginAccess?: () => RemotePluginAccessSummary | undefined | Promise<RemotePluginAccessSummary | undefined>,
]

function isOptionsObject(value: unknown): value is RpcRouterOptions {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function finalizeOptions(options: RpcRouterOptions): NormalizedRpcRouterDeps {
  return {
    ...options,
    maxPending: options.maxPending ?? DEFAULT_MAX_PENDING,
    capabilities: options.capabilities ?? defaultCapabilities,
  }
}

export function normalizeRpcRouterOptions(
  first?: RpcRouterOptions | number,
  ...rest: unknown[]
): NormalizedRpcRouterDeps {
  if (isOptionsObject(first)) {
    return finalizeOptions(first)
  }
  const [
    maxPending,
    logger,
    _reserved,
    harnessRemote,
    capabilities,
    codex,
    acp,
    loopback,
    workspaceTypes,
    pluginRoute,
    workspaceUpload,
    compaction,
    lanUpload,
    transportUpgrade,
    sessionTransfer,
    dshWeb,
    lanWeb,
    sameLinkIpv6Endpoints,
    workspaceGit,
    attention,
    enableLargeSecureMessages,
    modelShare,
    pluginStream,
    grindRoute,
    pluginAccess,
  ] = ([first, ...rest] as unknown) as PositionalRpcRouterArgs

  return finalizeOptions({
    maxPending,
    logger,
    harnessRemote,
    capabilities,
    codex,
    acp,
    loopback,
    workspaceTypes,
    pluginRoute,
    workspaceUpload,
    compaction,
    lanUpload,
    transportUpgrade,
    sessionTransfer,
    dshWeb,
    lanWeb,
    sameLinkIpv6Endpoints,
    workspaceGit,
    attention,
    enableLargeSecureMessages,
    modelShare,
    pluginStream,
    grindRoute,
    pluginAccess,
  })
}
