import type { RemotePluginAccessSummary, RemoteWorkspaceTypeDescription } from '@ds-harness-remote/protocol'
import { z } from 'zod'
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
import type { RemoteCompactionOperations, RemoteCompactionOwner } from '../remote-compaction-operations.js'
import { RpcError } from '../safe-error.js'
import type { SessionTransferPeer } from '../session-transfer.js'
import type { TransportUpgradeHost } from '../transport-upgrade.js'
import type { AuthenticatedPeerChannel } from '../types.js'
import type { WorkspaceGitHost } from '../workspace-git.js'
import type { WorkspaceUploadHost } from '../workspace-upload.js'

export const HOST_CAPABILITIES = [
  'harness.remote.v1',
  'harness.remote.transfer.v1',
  'workspace.upload.v1',
  'codex.appserver.v1',
  'codex.appserver.transfer.v1',
  'codex.project.manage.v1',
  'codex.commands.v1',
  'agent.acp.v1',
  'agent.acp.transfer.v1',
] as const

/** Per-connection view of the Host-wide async compaction registry. */
export interface RemoteCompactionRoute {
  operations: RemoteCompactionOperations
  owner: RemoteCompactionOwner
}

export type CapabilitiesProvider = () => readonly string[] | Promise<readonly string[]>

export interface RpcRouterOptions {
  maxPending?: number
  logger?: SafeLogger
  harnessRemote?: HarnessRemoteBridge
  capabilities?: CapabilitiesProvider
  codex?: CodexPeerBridge
  acp?: AcpPeerBridge
  loopback?: LoopbackHost
  workspaceTypes?: () => readonly RemoteWorkspaceTypeDescription[]
  pluginRoute?: PluginRouteBridge
  workspaceUpload?: WorkspaceUploadHost
  compaction?: RemoteCompactionRoute
  lanUpload?: LanUploadHost
  transportUpgrade?: TransportUpgradeHost
  sessionTransfer?: SessionTransferPeer
  dshWeb?: DshWebPeer
  lanWeb?: DshWebLanPeer
  sameLinkIpv6Endpoints?: AuthenticatedPeerChannel['sameLinkIpv6Endpoints']
  workspaceGit?: WorkspaceGitHost
  attention?: AttentionPeerRoute
  enableLargeSecureMessages?: () => void
  pluginStream?: import('../plugin-stream.js').PluginStreamPeer
  modelShare?: ModelShareHost
  grindRoute?: GrindRouteBridge
  pluginAccess?: () => RemotePluginAccessSummary | undefined | Promise<RemotePluginAccessSummary | undefined>
}

export interface NormalizedRpcRouterDeps extends Omit<RpcRouterOptions, 'maxPending' | 'capabilities'> {
  largeMessagesNegotiated?: boolean
  maxPending: number
  capabilities: CapabilitiesProvider
}

export type RouteHandler = (params: unknown) => unknown | Promise<unknown>
export type RouteEntries = ReadonlyArray<readonly [string, RouteHandler]>

export const emptyParamsSchema = z.object({}).strict()

export function requireFeature<T>(
  value: T | undefined,
  message: string,
  code: 'FEATURE_NOT_SUPPORTED' | 'CAPABILITY_NOT_SUPPORTED' = 'FEATURE_NOT_SUPPORTED',
): T {
  if (value === undefined) {
    throw new RpcError(code, message)
  }
  return value
}
