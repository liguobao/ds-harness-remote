import type { ControlResult } from './control-result.js'
import { CodexRemoteClient } from '@ds-harness-remote/client-core'
import { pluginHttpCallSchema, type PluginRouteCallResult } from '@ds-harness-remote/protocol'
import { isValidAcpBackendId } from './acp/method-policy.js'
import type { AcpVirtualWorkspaceView } from './acp/virtual-harness.js'
import type { HarnessMode } from './harness-target.js'
import { probeRemoteHostFeatures } from './client-capabilities.js'
import type {
  ConnectedRemote,
  HostAuthorizationControl,
  RemoteDeviceView,
  RemoteDirectoryListing,
  RemoteWorkspaceSelection,
  RemoteWorkspaceView,
} from './client-runtime-contract.js'
import { ClientModeError, fail, isRecord, ok, readAccountVerification, record } from './client-runtime-contract.js'
import type { CodexVirtualWorkspaceView } from './codex/virtual-harness.js'
import { LoopbackPreview } from './loopback-preview.js'
import { isAllowedPluginRoute } from './plugin-route-bridge.js'
import type { AccountVerification, ClientServerApi, OAuthProvider } from './server-api.js'

/** Collaborates with one ClientModeRuntime; never creates a second session or connection state. */
export interface ClientControlContext {
  readonly detailedStatus: () => Promise<Record<string, unknown>>
  readonly activeBackend: () => unknown
  readonly devices: () => Promise<RemoteDeviceView[]>
  readonly server: ClientServerApi
  readonly authorizeClientWithAccount: (email: string, password: string, verification?: AccountVerification) => Promise<unknown>
  readonly startClientOAuthQrLogin: (provider: OAuthProvider) => Promise<unknown>
  readonly pollClientOAuthQrLogin: (qrId: string) => Promise<unknown>
  readonly activeRemote: () => ConnectedRemote | undefined
  preview: LoopbackPreview | undefined
  readonly listRemoteDirectory: (targetDeviceId: string, path?: string, signal?: AbortSignal) => Promise<RemoteDirectoryListing>
  readonly listRemoteWorkspaces: (targetDeviceId: string, signal?: AbortSignal) => Promise<RemoteWorkspaceView[]>
  readonly setCodexCommandLocale: (locale: string) => void
  readonly listCodexWorkspaces: (targetDeviceId: string, signal?: AbortSignal) => Promise<CodexVirtualWorkspaceView[]>
  readonly openRemoteWorkspace: (targetDeviceId: string, path: string, signal?: AbortSignal, existingWorkspaceId?: string) => Promise<Record<string, unknown>>
  readonly openCodexWorkspace: (targetDeviceId: string, workspaceId: string, signal?: AbortSignal) => Promise<Record<string, unknown>>
  readonly createCodexWorkspace: (targetDeviceId: string, path: string, signal?: AbortSignal) => Promise<Record<string, unknown>>
  readonly listCursorWorkspaces: (targetDeviceId: string, signal?: AbortSignal, backend?: string) => Promise<AcpVirtualWorkspaceView[]>
  readonly openCursorWorkspace: (targetDeviceId: string, workspaceId: string, signal?: AbortSignal, backend?: string) => Promise<Record<string, unknown>>
  readonly createCursorWorkspace: (targetDeviceId: string, path: string, signal?: AbortSignal, backend?: string) => Promise<Record<string, unknown>>
  readonly consumeWorkspaceSelection: (selection: RemoteWorkspaceSelection) => Record<string, unknown>
  readonly ackAttentionUnread: (payload: unknown) => Promise<{ ok: true }>
  readonly activeCodexRemote: () => ConnectedRemote | undefined
  readonly requireLocalCodex: () => Required<Pick<HostAuthorizationControl, "codexCall" | "codexRespond" | "codexOpenStream" | "codexCloseStream">>
  readonly localCodexAvailable: () => boolean
  readonly pluginRoute: (route: string, body: unknown, signal: AbortSignal) => Promise<PluginRouteCallResult>
  readonly openCodexStream: (payload: unknown, signal?: AbortSignal) => Promise<unknown>
  readonly nextCodexFrames: (payload: unknown, signal?: AbortSignal) => Promise<unknown>
  readonly closeCodexStream: (payload: unknown) => Promise<unknown>
  readonly host: HostAuthorizationControl | undefined
  readonly setHostAuthorization: (enabled: boolean) => Promise<unknown>
  readonly setMode: (mode: HarnessMode, targetDeviceId?: string, signal?: AbortSignal) => Promise<Record<string, unknown>>
  readonly clearFederatedHosts?: () => Record<string, unknown>
  readonly removeFederatedWorkspace?: (targetDeviceId: string, backend: string, workspaceId: string) => Record<string, unknown>
  readonly applyFederatedSelection?: (
    targetDeviceId: string,
    dshWorkspaceIds: readonly string[],
    workspaces: ReadonlyArray<{ backend: string; workspaceId: string }>,
    signal?: AbortSignal,
  ) => Promise<void>
}

type ControlEndpointHandler = (payload: unknown, signal: AbortSignal) => Promise<unknown> | unknown
type ControlEndpointEntry = readonly [string, ControlEndpointHandler]

const OAUTH_PROVIDER_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/
const DYNAMIC_BACKEND_WORKSPACE_ROUTE = /^([a-z0-9][a-z0-9_-]{0,31})\.(workspaces\.list|workspace\.open|workspace\.create)$/

const BACKEND_DISPLAY_LABELS: ReadonlyMap<string, string> = new Map([
  ['cursor', 'Cursor'],
  ['antigravity', 'Antigravity'],
  ['pi', 'Pi'],
  ['opencode', 'OpenCode'],
  ['claude', 'Claude'],
  ['hermes', 'Hermes'],
  ['copilot', 'Copilot'],
])

async function probeRemoteCodexSupport(context: ClientControlContext, local: boolean): Promise<boolean> {
  const remote = context.activeRemote()
  if (remote === undefined) return false
  try {
    remote.features = await probeRemoteHostFeatures(remote.client, remote.clientVersion)
    return remote.features.codex
  } catch (error) {
    if (!local) throw error
    return false
  }
}

function buildAccountAndStatusHandlers(context: ClientControlContext): readonly ControlEndpointEntry[] {
  return [
    ['status', () => context.detailedStatus()],
    ['federation.clear', () => context.clearFederatedHosts?.() ?? { federatedHosts: [] }],
    ['federation.removeWorkspace', (payload) => {
      const value = record(payload)
      if (typeof value.targetDeviceId !== 'string' || typeof value.backend !== 'string' || typeof value.workspaceId !== 'string') {
        throw new ClientModeError('INVALID_MESSAGE', 'A target Host, backend and Workspace are required.')
      }
      return context.removeFederatedWorkspace?.(value.targetDeviceId, value.backend, value.workspaceId)
        ?? context.detailedStatus()
    }],
    ['federation.applySelection', async (payload, signal) => {
      const value = record(payload)
      if (typeof value.targetDeviceId !== 'string' || !Array.isArray(value.dshWorkspaceIds)
        || value.dshWorkspaceIds.some(id => typeof id !== 'string') || !Array.isArray(value.workspaces)) {
        throw new ClientModeError('INVALID_MESSAGE', 'A target Host and selected Workspaces are required.')
      }
      const workspaces = value.workspaces.map(item => {
        const row = record(item)
        if (typeof row.backend !== 'string' || typeof row.workspaceId !== 'string') {
          throw new ClientModeError('INVALID_MESSAGE', 'Each selected Workspace needs a backend and id.')
        }
        return { backend: row.backend, workspaceId: row.workspaceId }
      })
      await context.applyFederatedSelection?.(value.targetDeviceId, value.dshWorkspaceIds, workspaces, signal)
      return context.detailedStatus()
    }],
    ['client.authorization.status', async () => ({
      hasCredentials: await context.server.hasStoredAuthorization(),
    })],
    ['devices', () => context.devices()],
    ['client.account.providers', () => context.server.oauthProviders()],
    ['client.account.login', (payload) => {
      const value = record(payload)
      if (typeof value.email !== 'string' || typeof value.password !== 'string') {
        throw new ClientModeError('INVALID_MESSAGE', 'Email and password are required.')
      }
      return context.authorizeClientWithAccount(
        value.email,
        value.password,
        readAccountVerification(value.verification),
      )
    }],
    ['client.account.qr.start', (payload) => {
      const value = record(payload)
      const provider = value.provider ?? 'zhihu'
      if (typeof provider !== 'string' || !OAUTH_PROVIDER_PATTERN.test(provider)) {
        throw new ClientModeError('INVALID_MESSAGE', 'An OAuth provider ID is required.')
      }
      return context.startClientOAuthQrLogin(provider)
    }],
    ['client.account.qr.poll', (payload) => {
      const value = record(payload)
      if (typeof value.qrId !== 'string' || value.qrId.length < 20) {
        throw new ClientModeError('INVALID_MESSAGE', 'A QR login session is required.')
      }
      return context.pollClientOAuthQrLogin(value.qrId)
    }],
  ]
}

function buildWorkspaceHandlers(context: ClientControlContext): readonly ControlEndpointEntry[] {
  return [
    ['preview.open', (payload) => {
      const remote = context.activeRemote()
      if (remote === undefined) throw new ClientModeError('TRANSPORT_CLOSED', 'Connect to a Remote Host first.')
      context.preview ??= new LoopbackPreview(remote.client)
      return context.preview.open(record(payload).port as number)
    }],
    ['directory.list', (payload, signal) => {
      const value = record(payload)
      if (typeof value.targetDeviceId !== 'string') throw new ClientModeError('INVALID_MESSAGE', 'A Host is required.')
      return context.listRemoteDirectory(
        value.targetDeviceId,
        typeof value.path === 'string' ? value.path : undefined,
        signal,
      )
    }],
    ['workspaces.list', (payload, signal) => {
      const value = record(payload)
      if (typeof value.targetDeviceId !== 'string') throw new ClientModeError('INVALID_MESSAGE', 'A Host is required.')
      return context.listRemoteWorkspaces(value.targetDeviceId, signal)
    }],
    ['workspace.open', (payload, signal) => {
      const value = record(payload)
      if (typeof value.targetDeviceId !== 'string'
        || (value.workspaceId !== undefined && (typeof value.workspaceId !== 'string' || value.workspaceId.trim() === ''))
        || (value.workspaceId === undefined && typeof value.path !== 'string')) {
        throw new ClientModeError('INVALID_MESSAGE', 'A Host and Workspace or working directory are required.')
      }
      return context.openRemoteWorkspace(value.targetDeviceId, typeof value.path === 'string' ? value.path : '', signal, value.workspaceId as string | undefined)
    }],
    ['acp.workspaces.list', (payload, signal) => {
      const value = record(payload)
      if (typeof value.targetDeviceId !== 'string' || typeof value.backend !== 'string' || value.backend.trim() === '') {
        throw new ClientModeError('INVALID_MESSAGE', 'A Host and ACP backend are required.')
      }
      return context.listCursorWorkspaces(value.targetDeviceId, signal, value.backend.trim())
    }],
    ['acp.workspace.open', (payload, signal) => {
      const value = record(payload)
      if (typeof value.targetDeviceId !== 'string' || typeof value.workspaceId !== 'string' || typeof value.backend !== 'string' || value.backend.trim() === '') {
        throw new ClientModeError('INVALID_MESSAGE', 'A Host, ACP backend, and Workspace are required.')
      }
      return context.openCursorWorkspace(value.targetDeviceId, value.workspaceId, signal, value.backend.trim())
    }],
    ['acp.workspace.create', (payload, signal) => {
      const value = record(payload)
      if (typeof value.targetDeviceId !== 'string' || typeof value.path !== 'string' || typeof value.backend !== 'string' || value.backend.trim() === '') {
        throw new ClientModeError('INVALID_MESSAGE', 'A Host, ACP backend, and project directory are required.')
      }
      return context.createCursorWorkspace(value.targetDeviceId, value.path, signal, value.backend.trim())
    }],
    ['attention.ackUnread', (payload) => context.ackAttentionUnread(payload)],
    ['workspace.selection.consume', (payload) => {
      const value = record(payload)
      if (typeof value.targetDeviceId !== 'string' || typeof value.workspaceId !== 'string') {
        throw new ClientModeError('INVALID_MESSAGE', 'A Host and Workspace are required.')
      }
      return context.consumeWorkspaceSelection({
        targetDeviceId: value.targetDeviceId,
        workspaceId: value.workspaceId,
        ...(value.backend === 'codex' || isValidAcpBackendId(value.backend) ? { backend: value.backend } : {}),
        ...(typeof value.sessionId === 'string' ? { sessionId: value.sessionId } : {}),
      })
    }],
  ]
}

function buildCodexHandlers(context: ClientControlContext): readonly ControlEndpointEntry[] {
  return [
    ['codex.commands.locale', payload => {
      const { locale } = record(payload)
      if (typeof locale !== 'string' || !/^[a-zA-Z]{2,8}(?:[-_][a-zA-Z0-9]{1,8}){0,4}$/u.test(locale)) {
        throw new ClientModeError('INVALID_MESSAGE', 'Invalid locale.')
      }
      context.setCodexCommandLocale(locale)
      return {}
    }],
    ['codex.workspaces.list', (payload, signal) => {
      const value = record(payload)
      if (typeof value.targetDeviceId !== 'string') throw new ClientModeError('INVALID_MESSAGE', 'A Host is required.')
      return context.listCodexWorkspaces(value.targetDeviceId, signal)
    }],
    ['codex.workspace.open', (payload, signal) => {
      const value = record(payload)
      if (typeof value.targetDeviceId !== 'string' || typeof value.workspaceId !== 'string') {
        throw new ClientModeError('INVALID_MESSAGE', 'A Host and CodeX Workspace are required.')
      }
      return context.openCodexWorkspace(value.targetDeviceId, value.workspaceId, signal)
    }],
    ['codex.workspace.create', (payload, signal) => {
      const value = record(payload)
      if (typeof value.targetDeviceId !== 'string' || typeof value.path !== 'string') {
        throw new ClientModeError('INVALID_MESSAGE', 'A Host and CodeX project directory are required.')
      }
      return context.createCodexWorkspace(value.targetDeviceId, value.path, signal)
    }],
    ['codex.call', (payload, signal) => {
      const value = record(payload)
      if (typeof value.method !== 'string' || !('params' in value)) {
        throw new ClientModeError('INVALID_MESSAGE', 'A Codex method and params are required.')
      }
      const remote = context.activeCodexRemote()
      if (remote !== undefined) return new CodexRemoteClient(remote.client).request(value.method, value.params, signal)
      const host = context.requireLocalCodex()
      return host.codexCall(value, signal)
    }],
    ['codex.probe', async () => {
      const local = context.localCodexAvailable()
      const remoteSupported = await probeRemoteCodexSupport(context, local)
      return { supported: local || remoteSupported, local, remote: remoteSupported }
    }],
    ['codex.respond', (payload, signal) => {
      const value = record(payload)
      const remote = context.activeCodexRemote()
      if (remote !== undefined) return remote.client.rpc('codex.app.respond', value, signal)
      const host = context.requireLocalCodex()
      return host.codexRespond(value, signal)
    }],
    ['codex.stream.open', (payload, signal) => context.openCodexStream(payload, signal)],
    ['codex.stream.next', (payload, signal) => context.nextCodexFrames(payload, signal)],
    ['codex.stream.close', (payload) => context.closeCodexStream(payload)],
  ]
}

function buildHostAndRouteHandlers(context: ClientControlContext): readonly ControlEndpointEntry[] {
  return [
    ['plugin.route', (payload, signal) => {
      const value = record(payload)
      if (value.route === 'plugin.http') {
        const parsed = pluginHttpCallSchema.safeParse({ route: value.route, body: value.body })
        if (!parsed.success) throw new ClientModeError('INVALID_MESSAGE', 'Invalid plugin HTTP request.')
        if (typeof value.targetDeviceId !== 'string' || context.activeRemote()?.target.deviceId !== value.targetDeviceId) {
          throw new ClientModeError('REMOTE_NOT_CONNECTED', 'The selected plugin Host changed.')
        }
        return context.pluginRoute(value.route, parsed.data.body, signal)
      }
      if (typeof value.route !== 'string' || !isAllowedPluginRoute(value.route)) {
        throw new ClientModeError('INVALID_MESSAGE', 'A valid plugin route is required.')
      }
      if (value.route === 'api/session/uploadFileBinary'
        && (typeof value.targetDeviceId !== 'string' || context.activeRemote()?.target.deviceId !== value.targetDeviceId
          || (value.backend !== undefined && value.backend !== context.activeBackend()))) {
        throw new ClientModeError('REMOTE_NOT_CONNECTED', 'The selected upload Host changed. Select the file again.')
      }
      if (!isRecord(value.body)) throw new ClientModeError('INVALID_MESSAGE', 'A plugin route body object is required.')
      return context.pluginRoute(value.route, value.body, signal)
    }],
    ['host.account.login', (payload) => {
      if (context.host === undefined) throw new ClientModeError('METHOD_NOT_ALLOWED', 'This plugin is not running as a Host.')
      const value = record(payload)
      if (typeof value.email !== 'string' || typeof value.password !== 'string') {
        throw new ClientModeError('INVALID_MESSAGE', 'Email and password are required.')
      }
      return context.host.authorizeHostWithAccount(
        value.email,
        value.password,
        readAccountVerification(value.verification),
      )
    }],
    ['host.authorization.set', (payload) => {
      const value = record(payload)
      if (typeof value.enabled !== 'boolean') {
        throw new ClientModeError('INVALID_MESSAGE', 'Host authorization state is required.')
      }
      return context.setHostAuthorization(value.enabled)
    }],
    ['host.registration-code.submit', (payload) => {
      if (context.host === undefined) throw new ClientModeError('METHOD_NOT_ALLOWED', 'This plugin is not running as a Host.')
      const value = record(payload)
      if (typeof value.code !== 'string' || value.code.trim() === '') {
        throw new ClientModeError('INVALID_MESSAGE', 'A Host registration code is required.')
      }
      return context.host.authorizeHostWithCode(value.code)
    }],
    ['mode.set', (payload, signal) => {
      const value = record(payload)
      if (value.mode !== 'local' && value.mode !== 'remote') {
        throw new ClientModeError('INVALID_MESSAGE', 'Mode must be local or remote.')
      }
      return context.setMode(
        value.mode,
        typeof value.targetDeviceId === 'string' ? value.targetDeviceId : undefined,
        signal,
      )
    }],
  ]
}

function matchDynamicBackendWorkspaceRoute(
  context: ClientControlContext,
  endpoint: string,
): ControlEndpointHandler | undefined {
  const match = DYNAMIC_BACKEND_WORKSPACE_ROUTE.exec(endpoint)
  if (match === null) return undefined
  const backend = match[1]!
  const action = match[2]!
  const label = BACKEND_DISPLAY_LABELS.get(backend) ?? backend

  if (action === 'workspaces.list') {
    return (payload, signal) => {
      const value = record(payload)
      if (typeof value.targetDeviceId !== 'string') throw new ClientModeError('INVALID_MESSAGE', 'A Host is required.')
      return context.listCursorWorkspaces(value.targetDeviceId, signal, backend)
    }
  }
  if (action === 'workspace.open') {
    return (payload, signal) => {
      const value = record(payload)
      if (typeof value.targetDeviceId !== 'string' || typeof value.workspaceId !== 'string') {
        throw new ClientModeError('INVALID_MESSAGE', `A Host and ${label} Workspace are required.`)
      }
      return context.openCursorWorkspace(value.targetDeviceId, value.workspaceId, signal, backend)
    }
  }
  return (payload, signal) => {
    const value = record(payload)
    if (typeof value.targetDeviceId !== 'string' || typeof value.path !== 'string') {
      throw new ClientModeError('INVALID_MESSAGE', `A Host and ${label} project directory are required.`)
    }
    return context.createCursorWorkspace(value.targetDeviceId, value.path, signal, backend)
  }
}

export class ClientControl {
  private readonly exactHandlers: ReadonlyMap<string, ControlEndpointHandler>

  constructor(private readonly context: ClientControlContext) {
    this.exactHandlers = new Map<string, ControlEndpointHandler>([
      ...buildAccountAndStatusHandlers(context),
      ...buildWorkspaceHandlers(context),
      ...buildCodexHandlers(context),
      ...buildHostAndRouteHandlers(context),
    ])
  }

  async handleControl(endpoint: string, payload: unknown, signal: AbortSignal): Promise<ControlResult<unknown>> {
    try {
      const handler = this.exactHandlers.get(endpoint) ?? matchDynamicBackendWorkspaceRoute(this.context, endpoint)
      if (handler === undefined) {
        throw new ClientModeError('METHOD_NOT_FOUND', 'The remote-mode control method does not exist.')
      }
      return ok(await handler(payload, signal))
    } catch (error) {
      return fail(error)
    }
  }
}
