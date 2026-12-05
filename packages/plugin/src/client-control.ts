import type { ControlResult } from './control-result.js'
import { CodexRemoteClient } from '@dsh-remote/client-core'
import type {
  PluginRouteCallResult,
  WorkspaceWorktreeCreateParams,
  WorkspaceWorktreeCreateResult,
  WorkspaceWorktreeInspectParams,
  WorkspaceWorktreeInspectResult,
  WorkspaceWorktreeListParams,
  WorkspaceWorktreeListResult,
  WorkspaceWorktreeRemoveParams,
  WorkspaceWorktreeRemoveResult,
} from '@dsh-remote/protocol'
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
  readonly devices: () => Promise<RemoteDeviceView[]>
  readonly server: ClientServerApi
  readonly authorizeClientWithAccount: (email: string, password: string, verification?: AccountVerification) => Promise<unknown>
  readonly startClientOAuthQrLogin: (provider: OAuthProvider) => Promise<unknown>
  readonly pollClientOAuthQrLogin: (qrId: string) => Promise<unknown>
  readonly activeRemote: () => ConnectedRemote | undefined
  preview: LoopbackPreview | undefined
  readonly listRemoteDirectory: (targetDeviceId: string, path?: string, signal?: AbortSignal) => Promise<RemoteDirectoryListing>
  readonly listRemoteWorkspaces: (targetDeviceId: string, signal?: AbortSignal) => Promise<RemoteWorkspaceView[]>
  readonly listCodexWorkspaces: (targetDeviceId: string, signal?: AbortSignal) => Promise<CodexVirtualWorkspaceView[]>
  readonly openRemoteWorkspace: (targetDeviceId: string, path: string, signal?: AbortSignal) => Promise<Record<string, unknown>>
  readonly openCodexWorkspace: (targetDeviceId: string, workspaceId: string, signal?: AbortSignal) => Promise<Record<string, unknown>>
  readonly createCodexWorkspace: (targetDeviceId: string, path: string, signal?: AbortSignal) => Promise<Record<string, unknown>>
  readonly listCursorWorkspaces: (targetDeviceId: string, signal?: AbortSignal, backend?: string) => Promise<AcpVirtualWorkspaceView[]>
  readonly openCursorWorkspace: (targetDeviceId: string, workspaceId: string, signal?: AbortSignal, backend?: string) => Promise<Record<string, unknown>>
  readonly createCursorWorkspace: (targetDeviceId: string, path: string, signal?: AbortSignal, backend?: string) => Promise<Record<string, unknown>>
  readonly inspectWorktree?: (targetDeviceId: string, params: WorkspaceWorktreeInspectParams, signal?: AbortSignal) => Promise<WorkspaceWorktreeInspectResult>
  readonly listWorktrees?: (targetDeviceId: string, params: WorkspaceWorktreeListParams, signal?: AbortSignal) => Promise<WorkspaceWorktreeListResult>
  readonly createWorktree?: (targetDeviceId: string, params: WorkspaceWorktreeCreateParams, signal?: AbortSignal) => Promise<WorkspaceWorktreeCreateResult>
  readonly removeWorktree?: (targetDeviceId: string, params: WorkspaceWorktreeRemoveParams, signal?: AbortSignal) => Promise<WorkspaceWorktreeRemoveResult>
  readonly consumeWorkspaceSelection: (selection: RemoteWorkspaceSelection) => Record<string, unknown>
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
}

export class ClientControl {
  constructor(private readonly context: ClientControlContext) {}

  async handleControl(endpoint: string, payload: unknown, signal: AbortSignal): Promise<ControlResult<unknown>> {
    try {
      if (endpoint === 'status') return ok(await this.context.detailedStatus())
      if (endpoint === 'client.authorization.status') {
        return ok({ hasCredentials: await this.context.server.hasStoredAuthorization() })
      }
      if (endpoint === 'devices') return ok(await this.context.devices())
      if (endpoint === 'client.account.providers') return ok(await this.context.server.oauthProviders())
      if (endpoint === 'client.account.login') {
        const value = record(payload)
        if (typeof value.email !== 'string' || typeof value.password !== 'string') {
          throw new ClientModeError('INVALID_MESSAGE', 'Email and password are required.')
        }
        return ok(await this.context.authorizeClientWithAccount(value.email, value.password, readAccountVerification(value.verification)))
      }
      if (endpoint === 'client.account.qr.start') {
        const value = record(payload)
        const provider = value.provider ?? 'zhihu'
        if (typeof provider !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(provider)) {
          throw new ClientModeError('INVALID_MESSAGE', 'An OAuth provider ID is required.')
        }
        return ok(await this.context.startClientOAuthQrLogin(provider))
      }
      if (endpoint === 'client.account.qr.poll') {
        const value = record(payload)
        if (typeof value.qrId !== 'string' || value.qrId.length < 20) {
          throw new ClientModeError('INVALID_MESSAGE', 'A QR login session is required.')
        }
        return ok(await this.context.pollClientOAuthQrLogin(value.qrId))
      }
      if (endpoint === 'preview.open') {
        const remote = this.context.activeRemote()
        if (remote === undefined) throw new ClientModeError('TRANSPORT_CLOSED', 'Connect to a Remote Host first.')
        this.context.preview ??= new LoopbackPreview(remote.client)
        return ok(await this.context.preview.open(record(payload).port as number))
      }
      if (endpoint === 'directory.list') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string') throw new ClientModeError('INVALID_MESSAGE', 'A Host is required.')
        return ok(await this.context.listRemoteDirectory(
          value.targetDeviceId,
          typeof value.path === 'string' ? value.path : undefined,
          signal,
        ))
      }
      if (endpoint === 'workspaces.list') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string') throw new ClientModeError('INVALID_MESSAGE', 'A Host is required.')
        return ok(await this.context.listRemoteWorkspaces(value.targetDeviceId, signal))
      }
      if (endpoint === 'codex.workspaces.list') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string') throw new ClientModeError('INVALID_MESSAGE', 'A Host is required.')
        return ok(await this.context.listCodexWorkspaces(value.targetDeviceId, signal))
      }
      if (endpoint === 'workspace.open') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string' || typeof value.path !== 'string') {
          throw new ClientModeError('INVALID_MESSAGE', 'A Host and working directory are required.')
        }
        return ok(await this.context.openRemoteWorkspace(value.targetDeviceId, value.path, signal))
      }
      if (endpoint === 'codex.workspace.open') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string' || typeof value.workspaceId !== 'string') {
          throw new ClientModeError('INVALID_MESSAGE', 'A Host and CodeX Workspace are required.')
        }
        return ok(await this.context.openCodexWorkspace(value.targetDeviceId, value.workspaceId, signal))
      }
      if (endpoint === 'codex.workspace.create') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string' || typeof value.path !== 'string') {
          throw new ClientModeError('INVALID_MESSAGE', 'A Host and CodeX project directory are required.')
        }
        return ok(await this.context.createCodexWorkspace(value.targetDeviceId, value.path, signal))
      }
      if (endpoint === 'cursor.workspaces.list') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string') throw new ClientModeError('INVALID_MESSAGE', 'A Host is required.')
        return ok(await this.context.listCursorWorkspaces(value.targetDeviceId, signal, 'cursor'))
      }
      if (endpoint === 'cursor.workspace.open') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string' || typeof value.workspaceId !== 'string') {
          throw new ClientModeError('INVALID_MESSAGE', 'A Host and Cursor Workspace are required.')
        }
        return ok(await this.context.openCursorWorkspace(value.targetDeviceId, value.workspaceId, signal, 'cursor'))
      }
      if (endpoint === 'cursor.workspace.create') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string' || typeof value.path !== 'string') {
          throw new ClientModeError('INVALID_MESSAGE', 'A Host and Cursor project directory are required.')
        }
        return ok(await this.context.createCursorWorkspace(value.targetDeviceId, value.path, signal, 'cursor'))
      }
      if (endpoint === 'antigravity.workspaces.list') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string') throw new ClientModeError('INVALID_MESSAGE', 'A Host is required.')
        return ok(await this.context.listCursorWorkspaces(value.targetDeviceId, signal, 'antigravity'))
      }
      if (endpoint === 'antigravity.workspace.open') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string' || typeof value.workspaceId !== 'string') {
          throw new ClientModeError('INVALID_MESSAGE', 'A Host and Antigravity Workspace are required.')
        }
        return ok(await this.context.openCursorWorkspace(value.targetDeviceId, value.workspaceId, signal, 'antigravity'))
      }
      if (endpoint === 'antigravity.workspace.create') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string' || typeof value.path !== 'string') {
          throw new ClientModeError('INVALID_MESSAGE', 'A Host and Antigravity project directory are required.')
        }
        return ok(await this.context.createCursorWorkspace(value.targetDeviceId, value.path, signal, 'antigravity'))
      }
      if (endpoint === 'pi.workspaces.list') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string') throw new ClientModeError('INVALID_MESSAGE', 'A Host is required.')
        return ok(await this.context.listCursorWorkspaces(value.targetDeviceId, signal, 'pi'))
      }
      if (endpoint === 'pi.workspace.open') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string' || typeof value.workspaceId !== 'string') {
          throw new ClientModeError('INVALID_MESSAGE', 'A Host and Pi Workspace are required.')
        }
        return ok(await this.context.openCursorWorkspace(value.targetDeviceId, value.workspaceId, signal, 'pi'))
      }
      if (endpoint === 'pi.workspace.create') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string' || typeof value.path !== 'string') {
          throw new ClientModeError('INVALID_MESSAGE', 'A Host and Pi project directory are required.')
        }
        return ok(await this.context.createCursorWorkspace(value.targetDeviceId, value.path, signal, 'pi'))
      }
      if (endpoint === 'opencode.workspaces.list') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string') throw new ClientModeError('INVALID_MESSAGE', 'A Host is required.')
        return ok(await this.context.listCursorWorkspaces(value.targetDeviceId, signal, 'opencode'))
      }
      if (endpoint === 'opencode.workspace.open') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string' || typeof value.workspaceId !== 'string') {
          throw new ClientModeError('INVALID_MESSAGE', 'A Host and OpenCode Workspace are required.')
        }
        return ok(await this.context.openCursorWorkspace(value.targetDeviceId, value.workspaceId, signal, 'opencode'))
      }
      if (endpoint === 'opencode.workspace.create') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string' || typeof value.path !== 'string') {
          throw new ClientModeError('INVALID_MESSAGE', 'A Host and OpenCode project directory are required.')
        }
        return ok(await this.context.createCursorWorkspace(value.targetDeviceId, value.path, signal, 'opencode'))
      }
      if (endpoint === 'claude.workspaces.list') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string') throw new ClientModeError('INVALID_MESSAGE', 'A Host is required.')
        return ok(await this.context.listCursorWorkspaces(value.targetDeviceId, signal, 'claude'))
      }
      if (endpoint === 'claude.workspace.open') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string' || typeof value.workspaceId !== 'string') {
          throw new ClientModeError('INVALID_MESSAGE', 'A Host and Claude Workspace are required.')
        }
        return ok(await this.context.openCursorWorkspace(value.targetDeviceId, value.workspaceId, signal, 'claude'))
      }
      if (endpoint === 'claude.workspace.create') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string' || typeof value.path !== 'string') {
          throw new ClientModeError('INVALID_MESSAGE', 'A Host and Claude project directory are required.')
        }
        return ok(await this.context.createCursorWorkspace(value.targetDeviceId, value.path, signal, 'claude'))
      }
      if (endpoint === 'hermes.workspaces.list') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string') throw new ClientModeError('INVALID_MESSAGE', 'A Host is required.')
        return ok(await this.context.listCursorWorkspaces(value.targetDeviceId, signal, 'hermes'))
      }
      if (endpoint === 'hermes.workspace.open') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string' || typeof value.workspaceId !== 'string') {
          throw new ClientModeError('INVALID_MESSAGE', 'A Host and Hermes Workspace are required.')
        }
        return ok(await this.context.openCursorWorkspace(value.targetDeviceId, value.workspaceId, signal, 'hermes'))
      }
      if (endpoint === 'hermes.workspace.create') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string' || typeof value.path !== 'string') {
          throw new ClientModeError('INVALID_MESSAGE', 'A Host and Hermes project directory are required.')
        }
        return ok(await this.context.createCursorWorkspace(value.targetDeviceId, value.path, signal, 'hermes'))
      }
      if (endpoint === 'acp.workspaces.list') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string' || typeof value.backend !== 'string' || value.backend.trim() === '') {
          throw new ClientModeError('INVALID_MESSAGE', 'A Host and ACP backend are required.')
        }
        return ok(await this.context.listCursorWorkspaces(value.targetDeviceId, signal, value.backend.trim()))
      }
      if (endpoint === 'acp.workspace.open') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string' || typeof value.workspaceId !== 'string' || typeof value.backend !== 'string' || value.backend.trim() === '') {
          throw new ClientModeError('INVALID_MESSAGE', 'A Host, ACP backend, and Workspace are required.')
        }
        return ok(await this.context.openCursorWorkspace(value.targetDeviceId, value.workspaceId, signal, value.backend.trim()))
      }
      if (endpoint === 'acp.workspace.create') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string' || typeof value.path !== 'string' || typeof value.backend !== 'string' || value.backend.trim() === '') {
          throw new ClientModeError('INVALID_MESSAGE', 'A Host, ACP backend, and project directory are required.')
        }
        return ok(await this.context.createCursorWorkspace(value.targetDeviceId, value.path, signal, value.backend.trim()))
      }
      const dynamicListMatch = /^([a-z0-9][a-z0-9_-]{0,31})\.workspaces\.list$/.exec(endpoint)
      if (dynamicListMatch !== null) {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string') throw new ClientModeError('INVALID_MESSAGE', 'A Host is required.')
        return ok(await this.context.listCursorWorkspaces(value.targetDeviceId, signal, dynamicListMatch[1]!))
      }
      const dynamicOpenMatch = /^([a-z0-9][a-z0-9_-]{0,31})\.workspace\.open$/.exec(endpoint)
      if (dynamicOpenMatch !== null) {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string' || typeof value.workspaceId !== 'string') {
          throw new ClientModeError('INVALID_MESSAGE', `A Host and ${dynamicOpenMatch[1]} Workspace are required.`)
        }
        return ok(await this.context.openCursorWorkspace(value.targetDeviceId, value.workspaceId, signal, dynamicOpenMatch[1]!))
      }
      const dynamicCreateMatch = /^([a-z0-9][a-z0-9_-]{0,31})\.workspace\.create$/.exec(endpoint)
      if (dynamicCreateMatch !== null) {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string' || typeof value.path !== 'string') {
          throw new ClientModeError('INVALID_MESSAGE', `A Host and ${dynamicCreateMatch[1]} project directory are required.`)
        }
        return ok(await this.context.createCursorWorkspace(value.targetDeviceId, value.path, signal, dynamicCreateMatch[1]!))
      }
      if (endpoint === 'worktree.inspect') {
        if (this.context.inspectWorktree === undefined) throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'Git worktrees are not supported.')
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string') throw new ClientModeError('INVALID_MESSAGE', 'A Host is required.')
        return ok(await this.context.inspectWorktree(value.targetDeviceId, { target: value.target as WorkspaceWorktreeInspectParams['target'] }, signal))
      }
      if (endpoint === 'worktree.list') {
        if (this.context.listWorktrees === undefined) throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'Git worktrees are not supported.')
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string') throw new ClientModeError('INVALID_MESSAGE', 'A Host is required.')
        return ok(await this.context.listWorktrees(value.targetDeviceId, {
          targets: value.targets as WorkspaceWorktreeListParams['targets'],
          ...(typeof value.includeDirty === 'boolean' ? { includeDirty: value.includeDirty } : {}),
        }, signal))
      }
      if (endpoint === 'worktree.create') {
        if (this.context.createWorktree === undefined) throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'Git worktrees are not supported.')
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string') throw new ClientModeError('INVALID_MESSAGE', 'A Host is required.')
        return ok(await this.context.createWorktree(value.targetDeviceId, {
          target: value.target as WorkspaceWorktreeCreateParams['target'],
          branchSpec: value.branchSpec as WorkspaceWorktreeCreateParams['branchSpec'],
          ...(typeof value.name === 'string' ? { name: value.name } : {}),
          ...(typeof value.registerWorkspace === 'boolean' ? { registerWorkspace: value.registerWorkspace } : {}),
          ...(typeof value.requireDedicatedWorkspace === 'boolean' ? { requireDedicatedWorkspace: value.requireDedicatedWorkspace } : {}),
          ...(typeof value.operationId === 'string' ? { operationId: value.operationId } : {}),
        }, signal))
      }
      if (endpoint === 'worktree.remove') {
        if (this.context.removeWorktree === undefined) throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'Git worktrees are not supported.')
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string') throw new ClientModeError('INVALID_MESSAGE', 'A Host is required.')
        if (value.force !== undefined || value.deleteBranch !== undefined) {
          throw new ClientModeError('INVALID_MESSAGE', 'Force removal and remote branch deletion are not supported.')
        }
        return ok(await this.context.removeWorktree(value.targetDeviceId, {
          target: value.target as WorkspaceWorktreeRemoveParams['target'],
          ...(typeof value.unregisterWorkspace === 'boolean' ? { unregisterWorkspace: value.unregisterWorkspace } : {}),
        }, signal))
      }
      if (endpoint === 'workspace.selection.consume') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string' || typeof value.workspaceId !== 'string') {
          throw new ClientModeError('INVALID_MESSAGE', 'A Host and Workspace are required.')
        }
        return ok(this.context.consumeWorkspaceSelection({
          targetDeviceId: value.targetDeviceId,
          workspaceId: value.workspaceId,
          ...(value.backend === 'codex' || isValidAcpBackendId(value.backend) ? { backend: value.backend } : {}),
          ...(typeof value.sessionId === 'string' ? { sessionId: value.sessionId } : {}),
        }))
      }
      if (endpoint === 'codex.call') {
        const value = record(payload)
        if (typeof value.method !== 'string' || !('params' in value)) {
          throw new ClientModeError('INVALID_MESSAGE', 'A Codex method and params are required.')
        }
        const remote = this.context.activeCodexRemote()
        if (remote !== undefined) return ok(await new CodexRemoteClient(remote.client).request(value.method, value.params, signal))
        const host = this.context.requireLocalCodex()
        return ok(await host.codexCall(value, signal))
      }
      if (endpoint === 'codex.probe') {
        const local = this.context.localCodexAvailable()
        let remoteSupported = false
        const remote = this.context.activeRemote()
        if (remote !== undefined) {
          try {
            remote.features = await probeRemoteHostFeatures(remote.client, remote.clientVersion)
            remoteSupported = remote.features.codex
          } catch (error) {
            if (!local) throw error
          }
        }
        return ok({ supported: local || remoteSupported, local, remote: remoteSupported })
      }
      if (endpoint === 'codex.respond') {
        const value = record(payload)
        const remote = this.context.activeCodexRemote()
        if (remote !== undefined) return ok(await remote.client.rpc('codex.app.respond', value, signal))
        const host = this.context.requireLocalCodex()
        return ok(await host.codexRespond(value, signal))
      }
      if (endpoint === 'plugin.route') {
        const value = record(payload)
        if (typeof value.route !== 'string' || !isAllowedPluginRoute(value.route)) {
          throw new ClientModeError('INVALID_MESSAGE', 'A valid plugin route is required.')
        }
        if (value.route === 'api/session/uploadFileBinary'
          && (typeof value.targetDeviceId !== 'string' || this.context.activeRemote()?.target.deviceId !== value.targetDeviceId)) {
          throw new ClientModeError('REMOTE_NOT_CONNECTED', 'The selected upload Host changed. Select the file again.')
        }
        if (!isRecord(value.body)) throw new ClientModeError('INVALID_MESSAGE', 'A plugin route body object is required.')
        return ok(await this.context.pluginRoute(value.route, value.body, signal))
      }
      if (endpoint === 'codex.stream.open') return ok(await this.context.openCodexStream(payload, signal))
      if (endpoint === 'codex.stream.next') return ok(await this.context.nextCodexFrames(payload, signal))
      if (endpoint === 'codex.stream.close') return ok(await this.context.closeCodexStream(payload))
      if (endpoint === 'host.account.login') {
        if (this.context.host === undefined) throw new ClientModeError('METHOD_NOT_ALLOWED', 'This plugin is not running as a Host.')
        const value = record(payload)
        if (typeof value.email !== 'string' || typeof value.password !== 'string') {
          throw new ClientModeError('INVALID_MESSAGE', 'Email and password are required.')
        }
        return ok(await this.context.host.authorizeHostWithAccount(value.email, value.password, readAccountVerification(value.verification)))
      }
      if (endpoint === 'host.authorization.set') {
        const value = record(payload)
        if (typeof value.enabled !== 'boolean') {
          throw new ClientModeError('INVALID_MESSAGE', 'Host authorization state is required.')
        }
        return ok(await this.context.setHostAuthorization(value.enabled))
      }
      if (endpoint === 'host.registration-code.submit') {
        if (this.context.host === undefined) throw new ClientModeError('METHOD_NOT_ALLOWED', 'This plugin is not running as a Host.')
        const value = record(payload)
        if (typeof value.code !== 'string' || value.code.trim() === '') {
          throw new ClientModeError('INVALID_MESSAGE', 'A Host registration code is required.')
        }
        return ok(await this.context.host.authorizeHostWithCode(value.code))
      }
      if (endpoint === 'mode.set') {
        const value = record(payload)
        if (value.mode !== 'local' && value.mode !== 'remote') throw new ClientModeError('INVALID_MESSAGE', 'Mode must be local or remote.')
        return ok(await this.context.setMode(value.mode, typeof value.targetDeviceId === 'string' ? value.targetDeviceId : undefined, signal))
      }
      throw new ClientModeError('METHOD_NOT_FOUND', 'The remote-mode control method does not exist.')
    } catch (error) {
      return fail(error)
    }
  }
}
