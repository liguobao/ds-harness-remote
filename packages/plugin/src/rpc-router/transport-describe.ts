import {
  ATTENTION_INBOX_CAPABILITY,
  BINARY_UPLOAD_CAPABILITY,
  BINARY_WORKSPACE_READ_CAPABILITY,
  DSH_WEB_CAPABILITY,
  DSH_WEB_LAN_CAPABILITY,
  DSH_WEB_LAN_IPV6_CAPABILITY,
  DSH_WEB_SERVICE_CAPABILITY,
  LAN_UPLOAD_CAPABILITY,
  LARGE_SECURE_MESSAGES_CAPABILITY,
  PLUGIN_GRIND_CAPABILITY,
  REMOTE_COMPACTION_CAPABILITY,
  WORKSPACE_DOWNLOAD_CAPABILITY,
  WORKSPACE_OFFICE_DOWNLOAD_CAPABILITY,
  WORKSPACE_DOWNLOAD_LARGE_CHUNK_CAPABILITY,
  WORKSPACE_DOWNLOAD_2M_CAPABILITY,
  WORKSPACE_DOWNLOAD_4M_CAPABILITY,
  WORKSPACE_DOWNLOAD_WINDOW_CAPABILITY,
  WORKSPACE_GIT_CAPABILITY,
  WORKSPACE_GIT_TURN_CAPABILITY,
  parseRemotePluginAccess,
  parseRemoteWorkspaceTypes,
  sameLinkIpv6PairSchema,
  type RemotePluginAccessSummary,
  type RemoteWorkspaceTypeDescription,
} from '@ds-harness-remote/protocol'
import { z } from 'zod'
import { MODEL_SHARE_CAPABILITY } from '../model-share/protocol.js'
import { TRANSPORT_UPGRADE_CAPABILITY } from '../transport-upgrade.js'
import type { NormalizedRpcRouterDeps } from './types.js'

const describeParamsSchema = z.object({
  sameLinkIpv6Pair: sameLinkIpv6PairSchema.optional(),
}).strict()

const STRIPPED_HOST_CAPABILITIES = new Set<string>([
  BINARY_UPLOAD_CAPABILITY,
  LAN_UPLOAD_CAPABILITY,
  BINARY_WORKSPACE_READ_CAPABILITY,
  WORKSPACE_DOWNLOAD_CAPABILITY,
  WORKSPACE_OFFICE_DOWNLOAD_CAPABILITY,
  WORKSPACE_DOWNLOAD_LARGE_CHUNK_CAPABILITY,
  WORKSPACE_DOWNLOAD_2M_CAPABILITY,
  WORKSPACE_DOWNLOAD_4M_CAPABILITY,
  WORKSPACE_DOWNLOAD_WINDOW_CAPABILITY,
  LARGE_SECURE_MESSAGES_CAPABILITY,
])

function collectUploadCapabilities(
  deps: NormalizedRpcRouterDeps,
  hostCapabilities: readonly string[],
): string[] {
  if (deps.workspaceUpload === undefined || !hostCapabilities.includes('workspace.upload.v1')) {
    return []
  }
  return deps.lanUpload ? [BINARY_UPLOAD_CAPABILITY, LAN_UPLOAD_CAPABILITY] : [BINARY_UPLOAD_CAPABILITY]
}

function collectGatewayCapabilities(
  deps: NormalizedRpcRouterDeps,
  hostCapabilities: readonly string[],
): string[] {
  const remoteAvailable = hostCapabilities.includes('harness.remote.v1') || hostCapabilities.includes('harness.remote.v3')
  const extras: string[] = ['remote.history.compact.v1', 'remote.history.filter-tools.v1']
  if (deps.enableLargeSecureMessages) extras.push(LARGE_SECURE_MESSAGES_CAPABILITY)
  if (deps.harnessRemote !== undefined && remoteAvailable) extras.push('harness.remote.stream.transfer.v1', 'harness.remote.core03.v1')
  if (remoteAvailable && deps.harnessRemote?.supportsBinaryWorkspaceRead()) {
    if (deps.enableLargeSecureMessages) extras.push(WORKSPACE_DOWNLOAD_4M_CAPABILITY)
    extras.push(BINARY_WORKSPACE_READ_CAPABILITY, WORKSPACE_DOWNLOAD_CAPABILITY, WORKSPACE_DOWNLOAD_LARGE_CHUNK_CAPABILITY, WORKSPACE_DOWNLOAD_2M_CAPABILITY, WORKSPACE_DOWNLOAD_WINDOW_CAPABILITY, WORKSPACE_OFFICE_DOWNLOAD_CAPABILITY)
  }
  if (deps.compaction !== undefined) extras.push(REMOTE_COMPACTION_CAPABILITY)
  extras.push(...collectUploadCapabilities(deps, hostCapabilities))
  if (deps.workspaceGit !== undefined) extras.push(WORKSPACE_GIT_CAPABILITY, WORKSPACE_GIT_TURN_CAPABILITY)
  return extras
}

function collectPeerFeatureCapabilities(deps: NormalizedRpcRouterDeps): string[] {
  const extras: string[] = []
  if (deps.sessionTransfer) extras.push(...deps.sessionTransfer.capabilities())
  if (deps.lanWeb?.available()) {
    extras.push(DSH_WEB_LAN_CAPABILITY)
    if (deps.sameLinkIpv6Endpoints && process.platform === 'linux') {
      extras.push(DSH_WEB_LAN_IPV6_CAPABILITY)
    }
  }
  if (deps.dshWeb?.available()) extras.push(DSH_WEB_CAPABILITY)
  if (deps.dshWeb?.supportsServices()) extras.push(DSH_WEB_SERVICE_CAPABILITY)
  if (deps.transportUpgrade !== undefined) extras.push(TRANSPORT_UPGRADE_CAPABILITY)
  if (deps.attention !== undefined) extras.push(ATTENTION_INBOX_CAPABILITY)
  if (deps.pluginStream) extras.push('plugin.stream.v1')
  // Clients gate the whole feature on this flag. Only advertise lending when this Host can serve it.
  if (deps.modelShare !== undefined) extras.push(MODEL_SHARE_CAPABILITY)
  if (deps.grindRoute !== undefined) extras.push(PLUGIN_GRIND_CAPABILITY)
  return extras
}

function resolveWorkspaceTypes(
  provider: NormalizedRpcRouterDeps['workspaceTypes'],
): RemoteWorkspaceTypeDescription[] | undefined {
  if (provider === undefined) return undefined
  try {
    return parseRemoteWorkspaceTypes(provider())
  } catch {
    return []
  }
}

async function resolvePluginAccess(
  provider: NormalizedRpcRouterDeps['pluginAccess'],
): Promise<RemotePluginAccessSummary | undefined> {
  if (provider === undefined) return undefined
  try {
    return parseRemotePluginAccess(await provider())
  } catch {
    return undefined
  }
}

async function probeSameLinkIpv6Endpoints(
  deps: NormalizedRpcRouterDeps,
  sameLinkIpv6Pair: z.infer<typeof sameLinkIpv6PairSchema> | undefined,
): Promise<readonly string[]> {
  const endpoints = await deps.sameLinkIpv6Endpoints?.(sameLinkIpv6Pair) ?? []
  if (endpoints.length > 0) {
    deps.logger?.info('nominated IPv6 WebRTC endpoints verified on-link', { mode: 'LAN' })
  }
  return endpoints
}

export async function describeTransport(deps: NormalizedRpcRouterDeps, params: unknown): Promise<Record<string, unknown>> {
  const { sameLinkIpv6Pair } = describeParamsSchema.parse(params)
  const hostCapabilities = (await deps.capabilities()).filter(capability => !STRIPPED_HOST_CAPABILITIES.has(capability))
  const capabilities = [
    ...new Set([
      ...hostCapabilities,
      ...collectGatewayCapabilities(deps, hostCapabilities),
      ...collectPeerFeatureCapabilities(deps),
    ]),
  ]
  const workspaceTypes = resolveWorkspaceTypes(deps.workspaceTypes)
  const pluginAccess = await resolvePluginAccess(deps.pluginAccess)
  const sameLinkIpv6Endpoints = await probeSameLinkIpv6Endpoints(deps, sameLinkIpv6Pair)
  const dshWebLanReady = capabilities.includes(DSH_WEB_LAN_CAPABILITY) ? await deps.lanWeb?.onLan(sameLinkIpv6Pair) === true : undefined

  return {
    capabilities,
    ...(deps.sameLinkIpv6Endpoints ? { sameLinkIpv6PairProbe: true } : {}),
    ...(sameLinkIpv6Endpoints.length > 0 ? { sameLinkIpv6Endpoints } : {}),
    ...(dshWebLanReady === undefined ? {} : { dshWebLanReady }),
    ...(workspaceTypes === undefined ? {} : { workspaceTypes }),
    ...(pluginAccess === undefined ? {} : { pluginAccess }),
  }
}
