import { WORKSPACE_GIT_CAPABILITY, ACP_FORK_MESSAGE_CAPABILITY, ATTENTION_INBOX_CAPABILITY, LARGE_SECURE_MESSAGES_CAPABILITY, ACP_SESSION_TOOLS_CAPABILITY, DSH_WEB_SERVICE_CAPABILITY, MEMBER_RELAY_UPLOAD_CAPABILITY, MODEL_SHARE_CAPABILITY, WORKSPACE_DOWNLOAD_CAPABILITY, WORKSPACE_DOWNLOAD_LARGE_CHUNK_CAPABILITY, parseWorkspaceUploadRelayMaxBytes } from '@ds-harness-remote/protocol'
import { RemoteClientCore, remoteWorkspaceTypeAvailable } from '@ds-harness-remote/client-core'
import { MAX_REMOTE_CAPABILITY_ENTRIES, parseRemoteWorkspaceTypes } from '@ds-harness-remote/protocol'
import type { RemoteHostFeatures } from './client-runtime-contract.js'
import { ClientModeError, isRecord } from './client-runtime-contract.js'

/** Empty profile before authenticated capability discovery. */
export function remoteHostFeatures(_clientVersion?: string): RemoteHostFeatures {
  return {
    commandList: false,
    terminal: false,
    remoteGateway: false,
    codex: false,
    cursor: false,
    antigravity: false,
    opencode: false,
    pluginRoute: false,
  }
}

export async function probeRemoteHostFeatures(
  client: RemoteClientCore,
  _clientVersion?: string,
): Promise<RemoteHostFeatures> {
  let value: unknown
  try {
    value = await client.rpc('harness.transport.describe', {})
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'METHOD_NOT_FOUND') {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'This Host predates Typert Remote capability discovery. Upgrade the Host.')
    }
    throw error
  }
  if (!isRecord(value) || !Array.isArray(value.capabilities)
    || value.capabilities.length > MAX_REMOTE_CAPABILITY_ENTRIES
    || value.capabilities.some(capability => typeof capability !== 'string')) {
    throw new ClientModeError('INVALID_MESSAGE', 'The remote Host returned invalid transport capabilities.')
  }
  const capabilities = new Set(value.capabilities as string[])
  const maxUploadBytes = parseWorkspaceUploadRelayMaxBytes(value.capabilities as string[])
  if (capabilities.has(LARGE_SECURE_MESSAGES_CAPABILITY)) await client.negotiateSecureMessageLimit()
  const remoteV1 = capabilities.has('harness.remote.v1')
  const remoteV3 = capabilities.has('harness.remote.v3')
  const terminal = capabilities.has('harness.terminal.v1')
  const workspaceTypes = 'workspaceTypes' in value ? parseRemoteWorkspaceTypes(value.workspaceTypes) : undefined
  const available = (id: string, capability: string) => remoteWorkspaceTypeAvailable(value.capabilities as string[], workspaceTypes, id, capability)
  const codex = available('codex', 'codex.appserver.v1')
  const cursor = available('cursor', 'agent.acp.cursor.v1')
  const antigravity = available('antigravity', 'agent.acp.antigravity.v1')
  const pi = available('pi', 'agent.acp.pi.v1')
  const claude = available('claude', 'agent.acp.claude.v1')
  const opencode = available('opencode', 'agent.acp.opencode.v1')
  const hermes = available('hermes', 'agent.acp.hermes.v1')
  const kimi = available('kimi', 'agent.acp.kimi.v1')
  const copilot = available('copilot', 'agent.acp.copilot.v1')
  if (remoteV1 && remoteV3) {
    throw new ClientModeError('INVALID_MESSAGE', 'The remote Host advertised conflicting Harness Session formats.')
  }
  const sessionFormat = remoteV3 ? 3 as const : undefined
  const remoteGateway = remoteV3 || remoteV1
  const anyCustomAcp = workspaceTypes?.some(type => type.available && type.id !== 'codex' && type.id !== 'harness')
    || value.capabilities.some(cap => cap.startsWith('agent.acp.') && cap.endsWith('.v1') && cap !== 'agent.acp.v1' && cap !== 'agent.acp.transfer.v1' && cap !== 'agent.acp.workspace-files.v1' && cap !== 'agent.acp.terminal.v1' && cap !== 'agent.acp.history.page.v1' && cap !== ACP_FORK_MESSAGE_CAPABILITY && cap !== ACP_SESSION_TOOLS_CAPABILITY)
  if (!remoteGateway && !codex && !cursor && !antigravity && !pi && !opencode && !claude && !hermes && !kimi && !copilot && !anyCustomAcp && !capabilities.has(MODEL_SHARE_CAPABILITY) && !capabilities.has('plugin.stream.v1')) {
    throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The remote Host exposes no supported Harness transport.')
  }
  return {
    ...(capabilities.has(DSH_WEB_SERVICE_CAPABILITY) ? { dshWebService: true } : {}),
    ...(capabilities.has(MEMBER_RELAY_UPLOAD_CAPABILITY) ? { memberRelayUpload: true } : {}),
    ...(maxUploadBytes === undefined ? {} : { maxUploadBytes }),
    ...(capabilities.has(WORKSPACE_DOWNLOAD_CAPABILITY) ? { binaryWorkspaceDownload: true } : {}),
    ...(capabilities.has(WORKSPACE_DOWNLOAD_LARGE_CHUNK_CAPABILITY) ? { largeWorkspaceDownloadChunks: true } : {}),
    ...(capabilities.has(ATTENTION_INBOX_CAPABILITY) ? { attentionInbox: true } : {}),
    ...(capabilities.has('workspace.upload.v1') ? { workspaceUpload: true } : {}),
    ...(capabilities.has('workspace.upload.v1') && capabilities.has('workspace.upload.binary.v1') ? { binaryUpload: true } : {}),
    commandList: remoteGateway,
    terminal,
    remoteGateway,
    ...(sessionFormat === undefined ? {} : { sessionFormat }),
    codex,
    ...(codex && capabilities.has('codex.project.manage.v1') ? { codexProjectManagement: true } : {}),
    ...(codex && capabilities.has('codex.commands.v1') ? { codexCommands: true } : {}),
    ...(codex && capabilities.has(WORKSPACE_GIT_CAPABILITY) ? { workspaceGit: true } : {}),
    cursor,
    antigravity,
    ...(pi ? { pi: true } : {}),
    opencode,
    claude,
    ...(hermes ? { hermes: true } : {}),
    ...(kimi ? { kimi: true } : {}),
    ...(copilot ? { copilot: true } : {}),
    ...(capabilities.has('agent.acp.antigravity.model-load.v1') ? { acpModelLoadsSession: true } : {}),
    ...(capabilities.has('agent.acp.opencode.archive.v1') ? { acpOpencodeArchive: true } : {}),
    ...(capabilities.has(ACP_SESSION_TOOLS_CAPABILITY) ? { acpSessionTools: true } : {}),
    ...(capabilities.has('agent.acp.history.page.v1') ? { acpHistoryPage: true } : {}),
    ...(workspaceTypes === undefined ? {} : { workspaceTypes: workspaceTypes.map(item =>
      item.available && !capabilities.has(item.capability) ? { ...item, available: false } : item) }),
    ...(capabilities.has('plugin.stream.v1') ? { pluginStream: true } : {}),
    pluginRoute: capabilities.has('plugin.route.v1'),
  }
}

export function hasAcpFeature(features: RemoteHostFeatures, backend: string): boolean {
  if (backend === 'cursor') return features.cursor
  if (backend === 'antigravity') return features.antigravity
  if (backend === 'pi') return Boolean(features.pi)
  if (backend === 'opencode') return features.opencode
  if (backend === 'claude') return Boolean(features.claude)
  if (backend === 'hermes') return Boolean(features.hermes)
  if (backend === 'kimi') return Boolean(features.kimi)
  if (backend === 'copilot') return Boolean(features.copilot)
  return features.workspaceTypes?.some(item => item.id === backend && item.available && item.capability === `agent.acp.${backend}.v1`) ?? false
}
