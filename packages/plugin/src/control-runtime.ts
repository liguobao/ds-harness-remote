import { PLUGIN_VERSION } from './version.js'
import { hostname } from 'node:os'
import { existsSync } from 'node:fs'
import { hiveChange } from './hive/settings.js'
import type { ControlResult } from './control-result.js'
import { resolveConfig, type Config, type ConfigInput, type ResolvedConfig } from './config.js'
import { isAgentShareStream } from './plugin-stream-policy.js'
import { DEFAULT_SIDEBAR_ENTRY } from './sidebar-entry.js'
import {
  ClientModeError,
  type ClientModeRuntime,
  type HostConnectionHandle,
  type HostAuthorizationControl,
} from './client-runtime.js'
import {
  IdentityInvalidError,
  IdentityStore,
  initializeCleanDefaultIdentityDirectory,
  resetDefaultIdentityRoles,
  serverStorageDirectory,
  type RemoteDeviceRole,
} from './identity-store.js'
import { safeStartupError } from './safe-error.js'
import { ClientServerApi, HostServerApi } from './server-api.js'
import { readAccountVerification } from './client-runtime-contract.js'
import { AccountTwoFactorRequired } from './account-two-factor-required.js'
import { ServerCredentialStore, ServerCredentialsInvalidError } from './server-credentials.js'
import { registerControlRoute, type HostWebServerLike } from './control-route.js'
import { ControlStatusStream } from './control-stream.js'
import type { PluginUpdateSnapshot } from './update-check.js'
import type { PluginSelfUpdateResult } from './plugin-self-update.js'
import { codexBinaryCandidates, codexBinaryCandidatesAsync } from './codex/domain.js'
import { cursorBinaryCandidates } from './acp/gateway.js'
import { isValidAcpBackendId } from './acp/method-policy.js'
import { defaultCheckExecutable, defaultCheckExecutableAsync, installOrConfigureBackend, isBuiltinAcpBackend, lookupSystemPath, lookupSystemPathAsync } from './acp/backend-installer.js'
import { attentionAckUnreadRequestSchema, type AcpAuthDiagnostic } from '@ds-harness-remote/protocol'
import type { HostLogSnapshot, HostLogStore, PluginLogFilter } from './host-log-store.js'
import {
  normalizeStore,
  type ModelShareStore,
} from './model-share/settings-store.js'
import type { BorrowerHostStatus } from './model-share/borrower.js'
import type { LlmLike } from './model-share/host.js'
import { normalizeRemoteRpcAllowlist, storedRemoteRpcAllowlist } from './remote-rpc-allowlist.js'
import { additionalPluginGrants } from './remote-rpc-plugins.js'

/** Everything the settings page needs for one view. */
export interface ModelShareView {
  store: ModelShareStore
  /** Devices this account can lend to / borrow from. */
  peers: Array<{
    deviceId: string
    name: string
    online: boolean
    connected: boolean
    /** False for ids kept only in the policy (e.g. an offline device). */
    known: boolean
  }>
  /** Local, non-borrowed providers and their models. */
  localProviders: Array<{
    id: string
    name?: string
    models: Array<{ id: string; name?: string }>
  }>
  /**
   * Per-source borrow diagnostics: whether a client runtime exists for the
   * borrower sync at all, the latest sync outcome, and how many models are
   * currently registered in the local selector.
   */
  borrowerDiagnostics: {
    /** False when no ClientModeRuntime exists, so no sync can ever run. */
    syncAvailable: boolean
    sources: BorrowerHostStatus[]
  }
  writable: boolean
}

export interface PluginSettingsView {
  supportsAutoUpgrade?: boolean
  remoteRpcPlugins?: import('./remote-rpc-plugins.js').RemoteRpcPlugin[]
  config: Config
  deviceName: string
  writable: boolean
  applies: 'live' | 'restart'
  association?: PluginAssociation
  associations: Partial<Record<'host' | 'client', PluginAssociation>>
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

export interface PluginLogView extends HostLogSnapshot {
  logLevel: 'debug' | 'info' | 'warn' | 'error'
}

export interface PluginAssociation {
  method: 'account' | 'host_registration_code' | 'owned_device' | 'device_pairing'
  account?: string
}

/**
 * Live read/write face of the plugin's profile-owned entry Config.
 *
 * DSH 0.1.7-rc.1 (DSH-0.1.7-RC1-04) removed the settings-namespace registry
 * and its scope type: the entry's editable fields are a single
 * `.volatile()` Cordis Config, read through `.get()`, and writes go to
 * `ctx.settings.replace(entryId, section)` (persisted in the active profile's
 * `cordis.patch.yml` under the entry id).
 */
export interface PluginSettingsBinding {
  /** The current config, read from the entry's live volatile reference. */
  get(): ConfigInput
  /** Replace the entry's editable fields in the active profile. */
  replace(section: Config): Promise<void>
}

const BACKEND_AVAILABILITY_TTL_MS = 30_000

/** Loopback-only control plane shared by Local/Remote switching and plugin setup. */
export class PluginControlRuntime {
  private activeControls = 0

  idleForUpgrade(): boolean {
    return this.activeControls === 0 && !this.logoutFlight && !this.serverSwitchFlight
      && !this.startupFailure && this.storageAvailable && this.availabilityFlights.size === 0
  }

  private logoutFlight?: { task: Promise<PluginSettingsView>; joinable: boolean }
  private serverSwitchFlight?: Promise<PluginSettingsView>
  private profileChanges: Promise<void> = Promise.resolve()
  private savingRpcPolicy = false
  private settingsViewFlight?: Promise<PluginSettingsView>
  private readonly availabilityCache = new Map<string, { available: boolean; expiresAt: number }>()
  private readonly availabilityFlights = new Map<string, Promise<boolean>>()
  private startupFailure?: unknown
  private storageAvailable = true

  setStartupFailure(error: unknown, options?: { storageAvailable?: boolean }): void {
    this.startupFailure = error
    if (options?.storageAvailable !== undefined) {
      this.storageAvailable = options.storageAvailable
    }
    this.client = undefined
    this.host = undefined
  }

  clearStartupFailure(): void {
    this.startupFailure = undefined
    this.storageAvailable = true
  }

  setIdentityDirectory(directory: string): void {
    this.identityDirectory = directory
    this.storageAvailable = true
  }

  constructor(
    private config: ResolvedConfig,
    private identityDirectory: string,
    private readonly settings: PluginSettingsBinding | undefined,
    private client: ClientModeRuntime | undefined,
    private host: HostAuthorizationControl | undefined,
    private readonly switchServer?: (config: ResolvedConfig) => Promise<{
      client: ClientModeRuntime | undefined
      host: HostAuthorizationControl
    }>,
    /**
     * Update-check snapshots merged into every `status` result, and the local
     * online upgrade. Absent when the plugin is disabled.
     */
    private readonly updates?: {
      snapshot(): PluginUpdateSnapshot | undefined
      supportsAutoUpgrade?(): Promise<boolean>
      check?(): Promise<boolean>
      start?(version: string): Promise<PluginSelfUpdateResult>
    },
    private readonly useDefaultStorage = false,
    private readonly logStore?: HostLogStore,
    /**
     * Lazy binding: the store and identity directory are
     * recreated on server switches, so resolve them per request.
     */
    private readonly modelShare?: () => {
      store: import('./model-share/settings-store.js').ModelShareStoreFile
      llm?: LlmLike
      resync?(): Promise<void>
      /**
       * Apply a policy to streams that are already running. Called after a
       * settings write so removing a shared model (or switching lending off)
       * takes effect on live streams, not just on the next request. Streams on
       * models that are still shared keep running.
       */
      applyPolicy?(policy: import('./model-share/settings-store.js').HostLendingPolicy): number
      onHostControlChanged?(enabled: boolean): void
      /**
       * Borrow-side diagnostics. Absent (or `syncAvailable: false`) when no
       * ClientModeRuntime exists, because that is exactly what the sync needs.
       */
      describe?: () => {
        syncAvailable: boolean
        sources: BorrowerHostStatus[]
      }
    } | undefined,
  ) {}

  register(connection: HostConnectionHandle, webServer?: HostWebServerLike): () => Promise<void> {
    const statusStream = new ControlStatusStream(() => this.streamStatus())
    return registerControlRoute(
      connection,
      (endpoint, payload, signal) => this.handle(endpoint, payload, signal),
      webServer,
      statusStream,
      async (ticket, response) => {
        if (this.client) await this.client.serveWorkspaceDownload(ticket, response)
        else response.writeHead(404).end()
      },
    )
  }

  /**
   * Read the value the status event stream pushes. It resolves through the same
   * endpoint handler as the unary `status` control call, so a pushed status and
   * a polled one can never diverge.
   */
  private async streamStatus(): Promise<unknown> {
    const result = await this.handle('status', {}, new AbortController().signal)
    if (!result.ok) throw new ClientModeError('STATUS_UNAVAILABLE', result.error.message)
    return result.value
  }

  // replace() commits a whole profile. Queue the read, edit, commit and live
  // application together. Enqueue only at the outer boundary (e.g. Codex
  // delegates to setAcp); never wait on a second writer from inside a writer.
  private changeProfile<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.profileChanges.then(operation)
    this.profileChanges = result.then(() => undefined, () => undefined)
    return result
  }

  private changeAuthorization<T>(operation: () => Promise<T>): Promise<T> {
    // A later sign-out must clear this grant, even when the previous sign-out
    // is still pending. Adjacent sign-outs can share the same cleanup.
    if (this.logoutFlight) this.logoutFlight.joinable = false
    return this.changeProfile(operation)
  }

  private queueRuntimeChange(operation: () => Promise<PluginSettingsView>): Promise<PluginSettingsView> {
    // The writer queue recovers from errors, but a switch requested during sign-out
    // must see that sign-out's failure. Never wait on a later writer from the queue.
    const pendingLogout = this.logoutFlight?.task
    return this.changeProfile(async () => {
      await pendingLogout
      return operation()
    })
  }

  private async handle(endpoint: string, payload: unknown, signal: AbortSignal): Promise<ControlResult<unknown>> {
    if (endpoint === 'status') return this.handleRequest(endpoint, payload, signal)
    this.activeControls++
    try {
      return await this.handleRequest(endpoint, payload, signal)
    } finally {
      this.activeControls--
    }
  }

  private async handleRequest(endpoint: string, payload: unknown, signal: AbortSignal): Promise<ControlResult<unknown>> {
    // A request arriving during replacement must use the new Server runtime.
    if (this.serverSwitchFlight && endpoint !== 'settings.server.set' && endpoint !== 'settings.identity.reset'
      && endpoint !== 'settings.startup.retry' && endpoint !== 'settings.legacyStorage.skip') {
      try { await this.serverSwitchFlight } catch (error) { return fail(error) }
    }
    // Keep credential changes (including automatic Host enrollment from a Client
    // login), live policy and sign-out ordered on the same Server runtime.
    const dispatch = () => this.dispatch(endpoint, payload, signal)
    if (endpoint.startsWith('host.pairing.') || endpoint === 'host.authorization.set' || endpoint === 'host.reconnect'
      || endpoint === 'host.account.login' || endpoint === 'host.registration-code.submit'
      || endpoint === 'client.account.login' || endpoint === 'client.account.qr.poll') {
      return this.changeAuthorization(dispatch)
    }
    return dispatch()
  }

  private async dispatch(endpoint: string, payload: unknown, signal: AbortSignal): Promise<ControlResult<unknown>> {
    try {
      if (endpoint === 'agentShare.invite' && this.host?.createAgentShareInvite) {
        return { ok: true, value: await this.host.createAgentShareInvite(signal) }
      }
      if (endpoint === 'agentShare.created' && this.host?.createdAgentShares) {
        return { ok: true, value: await this.host.createdAgentShares(signal) }
      }
      if (endpoint === 'agentShare.accept' && this.client) {
        const { code } = record(payload)
        if (typeof code !== 'string') throw new ClientModeError('INVALID_MESSAGE', 'Invalid invitation.')
        return { ok: true, value: await this.client.acceptAgentShareInvite(code, signal) }
      }
      if (endpoint === 'agentShare.received' && this.client) {
        return { ok: true, value: await this.client.receivedAgentShares(signal) }
      }
      if (endpoint.startsWith('host.pairing.')) {
        if (this.host?.pairingControl === undefined) throw new ClientModeError('METHOD_NOT_ALLOWED', 'Host device pairing is unavailable.')
        const action = endpoint.slice('host.pairing.'.length)
        if (action !== 'start' && action !== 'status' && action !== 'confirm' && action !== 'cancel') throw new ClientModeError('METHOD_NOT_ALLOWED', 'Unknown pairing action.')
        const input = record(payload)
        if (Object.keys(input).some(key => key !== 'sessionId' && key !== 'verificationCode')
          || input.sessionId !== undefined && typeof input.sessionId !== 'string'
          || input.verificationCode !== undefined && typeof input.verificationCode !== 'string') throw new ClientModeError('INVALID_MESSAGE', 'Invalid pairing request.')
        if (action === 'start') await this.client?.handleControl('mode.set', { mode: 'local' }, signal)
        const view = await this.host.pairingControl(action, input as { sessionId?: string; verificationCode?: string })
        if (view?.localSaved) {
          await this.persistHostControlEnabled(true, { onlyIfChanged: true })
          if (this.host.hostStatus().pairingHostOnly) await this.client?.handleControl('mode.set', { mode: 'local' }, signal)
        }
        if (action !== 'status' || view?.localSaved) this.invalidateSettingsView()
        return ok(view)
      }
      if (endpoint === 'settings.hive.list' || endpoint === 'settings.hive.remove' || endpoint === 'settings.hive.mode') {
        const host = this.host
        if (!host?.listHiveRooms) throw new ClientModeError('METHOD_NOT_ALLOWED', 'Hive is unavailable.')
        if (endpoint !== 'settings.hive.list') {
          const target = hiveChange.safeParse(payload)
          if (!target.success || (target.data.kind === 'mode') !== (endpoint === 'settings.hive.mode')) {
            throw new ClientModeError('INVALID_MESSAGE', 'Invalid Hive selection.')
          }
          if (!this.settings || !host.applyHiveChange || !resolveConfig(this.settings.get()).hive?.enabled) {
            throw new ClientModeError('METHOD_NOT_ALLOWED', 'Hive management is disabled.')
          }
          if (!await host.applyHiveChange(target.data)) throw new ClientModeError('INVALID_MESSAGE', 'Hive selection expired.')
        }
        return ok(host.listHiveRooms())
      }
      if (endpoint === 'settings.development.set') return ok(await this.changeProfile(() => this.setDevelopment(payload)))
      if (endpoint === 'settings.appearance.set') return ok(await this.changeProfile(() => this.setAppearance(payload)))
      if (endpoint === 'settings.updates.set') return ok(await this.changeProfile(() => this.setUpdates(payload)))
      if (endpoint === 'plugin.check') return ok({ checked: await this.updates?.check?.() === true })
      if (endpoint === 'settings.notifications.set') return ok(await this.changeProfile(() => this.setNotifications(payload)))
      if (endpoint === 'plugin.route.resolve') {
        const { key } = record(payload)
        return ok(typeof key === 'string' ? this.host?.pluginHttpOwner?.(key) ?? null : null)
      }
      if (endpoint === 'settings.get') return ok(await this.settingsView())
      if (endpoint === 'settings.configure') return ok(await this.changeAuthorization(() => this.configure(payload)))
      if (endpoint === 'settings.server.set') return ok(await this.setServer(payload))
      if (endpoint === 'settings.startup.retry') return ok(await this.retryStartup())
      if (endpoint === 'settings.legacyStorage.skip') return ok(await this.skipLegacyStorage())
      if (endpoint === 'settings.role.set') return ok(await this.changeAuthorization(() => this.setRole(payload)))
      if (endpoint === 'settings.codex.set') return ok(await this.changeProfile(() => this.setCodex(payload)))
      if (endpoint === 'settings.cursor.set') return ok(await this.changeProfile(() => this.setCursor(payload)))
      if (endpoint === 'settings.acp.set') return ok(await this.changeProfile(() => this.setAcp(payload)))
      if (endpoint === 'settings.acp.check') return ok(await this.checkAcp(payload))
      if (endpoint === 'settings.acp.add') return ok(await this.changeProfile(() => this.addAcp(payload)))
      if (endpoint === 'settings.acp.remove') return ok(await this.changeProfile(() => this.removeAcp(payload)))
      if (endpoint === 'settings.acp.installOrConfigure') return ok(await this.installOrConfigureAcp(payload))
      if (endpoint === 'settings.logout') return ok(await this.logout())
      if (endpoint === 'settings.identity.reset') return ok(await this.resetIdentity(payload))
      if (endpoint === 'settings.logs.get') return ok(await this.getLogs(payload))
      if (endpoint === 'settings.logs.clear') return ok(await this.clearLogs())
      if (endpoint === 'settings.remoteRpcAllowlist.set' || endpoint === 'settings.remoteRpcPlugin.set') {
        if (this.savingRpcPolicy) throw new ClientModeError('SETTINGS_BUSY', 'An RPC policy update is in progress.')
        this.savingRpcPolicy = true
        try {
          return ok(await this.changeProfile(() => this.setRemoteRpcAllowlist(payload, endpoint === 'settings.remoteRpcPlugin.set')))
        } finally {
          this.savingRpcPolicy = false
        }
      }
      if (endpoint === 'modelshare.connections') return ok(await this.modelShareConnections(payload))
      if (endpoint === 'modelshare.get') return ok(await this.modelShareGet())
      if (endpoint === 'modelshare.set') return ok(await this.modelShareSet(payload))
      // Force an immediate borrower resync. The settings page exposes it as a
      // refresh button so a stale catalog no longer requires toggling a Host off
      // and on again.
      if (endpoint === 'modelshare.resync') return ok(await this.modelShareResync())
      if (endpoint === 'host.authorization.set' && this.client !== undefined) {
        const value = record(payload)
        if (typeof value.enabled !== 'boolean') throw new ClientModeError('INVALID_MESSAGE', 'Host authorization state is required.')
        if (!value.enabled) {
          this.config.hostControl = { enabled: false }
          this.client.setHostControlEnabled?.(false)
          try { this.modelShare?.()?.onHostControlChanged?.(false) } catch { /* best-effort */ }
          try {
            const status = await this.client.setHostAuthorization(false)
            await this.persistHostControlEnabled(false)
            return ok(status)
          } catch (error) {
            await this.persistHostControlEnabled(false).catch(() => undefined)
            throw error
          }
        }
        const status = await this.client.setHostAuthorization(true)
        await this.persistHostControlEnabled(true)
        return ok(status)
      }
      if (endpoint === 'host.reconnect') {
        if (this.host === undefined) throw new ClientModeError('METHOD_NOT_ALLOWED', 'This plugin is not running as a Host.')
        await this.persistHostControlEnabled(true, { onlyIfChanged: true })
        this.host.reconnectHost()
        return this.statusResult(ok(this.hostOnlyStatus()))
      }
      if (endpoint === 'plugin.update') return ok(await this.updatePlugin(payload))
      if (endpoint === 'status') {
        // Route decisions need current authority, without network diagnostics or settings.
        if (isRecord(payload) && payload.view === 'plugin-route') {
          if (this.startupFailure !== undefined || this.client === undefined) return ok({ mode: 'local' })
          const { mode, connected, connectedTargetDeviceId, backend, remoteFeatures } = this.client.status()
          return ok({ mode, connected, connectedTargetDeviceId, backend, remoteFeatures })
        }
        if (this.startupFailure !== undefined) {
          const startupError = safeStartupError(this.startupFailure)
          const failureStatus: Record<string, unknown> = {
            mode: 'local',
            available: false,
            controlUnavailable: false,
            connected: false,
            transport: 'Disconnected',
            startupError,
            hostAuthorizationAvailable: false,
          }
          return this.statusResult(ok(failureStatus))
        }
        // Both mode paths merge the update snapshot here, so the SSE stream,
        // polling, and the unary call always observe the same payload shape.
        const base = this.client !== undefined
          ? await this.client.handleControl(endpoint, payload, signal)
          : ok(this.hostOnlyStatus())
        return this.statusResult(base)
      }
      if (endpoint === 'host.account.login') {
        if (this.client !== undefined) {
          const result = await this.client.handleControl(endpoint, payload, signal)
          if (result.ok) {
            await this.persistHostControlEnabled(true, { onlyIfChanged: true })
            this.invalidateSettingsView()
          }
          return result
        }
        if (this.host === undefined) throw new ClientModeError('METHOD_NOT_ALLOWED', 'This plugin is not running as a Host.')
        const value = record(payload)
        if (typeof value.email !== 'string' || typeof value.password !== 'string') {
          throw new ClientModeError('INVALID_MESSAGE', 'Email and password are required.')
        }
        const authorization = await this.host.authorizeHostWithAccount(value.email, value.password, readAccountVerification(value.verification))
        await this.persistHostControlEnabled(true, { onlyIfChanged: true })
        this.invalidateSettingsView()
        return ok(authorization)
      }
      if (endpoint === 'host.registration-code.submit') {
        if (this.client !== undefined) {
          const result = await this.client.handleControl(endpoint, payload, signal)
          if (result.ok) {
            await this.persistHostControlEnabled(true, { onlyIfChanged: true })
            this.invalidateSettingsView()
          }
          return result
        }
        if (this.host === undefined) throw new ClientModeError('METHOD_NOT_ALLOWED', 'This plugin is not running as a Host.')
        const value = record(payload)
        if (typeof value.code !== 'string' || value.code.trim() === '') {
          throw new ClientModeError('INVALID_MESSAGE', 'A Host registration code is required.')
        }
        const authorization = await this.host.authorizeHostWithCode(value.code)
        await this.persistHostControlEnabled(true, { onlyIfChanged: true })
        this.invalidateSettingsView()
        return ok(authorization)
      }
      if (endpoint === 'attention.ackUnread' && this.localAttentionMode()) {
        return ok(this.ackLocalAttentionUnread(payload))
      }
      if (this.client !== undefined) return this.client.handleControl(endpoint, payload, signal)

      if (endpoint === 'devices') return ok([])
      if (endpoint === 'mode.set' && record(payload).mode === 'local') {
        return this.statusResult(ok(this.hostOnlyStatus()))
      }
      if (this.startupFailure instanceof Error) {
        throw this.startupFailure
      }
      throw new ClientModeError('METHOD_NOT_ALLOWED', 'Remote Client mode is disabled by the plugin role.')
    } catch (error) {
      return fail(error)
    }
  }

  private async configure(payload: unknown): Promise<Record<string, unknown>> {
    if (this.settings === undefined) {
      throw new ClientModeError('SETTINGS_UNAVAILABLE', 'DSH user settings are unavailable in this profile.')
    }
    const value = record(payload)
    if (value.role !== 'host' && value.role !== 'client') {
      throw new ClientModeError('INVALID_MESSAGE', 'Role must be Host or Client.')
    }
    if (typeof value.serverUrl !== 'string') {
      throw new ClientModeError('INVALID_MESSAGE', 'Server URL is required.')
    }
    const current = editableConfig(resolveConfig(this.settings.get()))
    if (value.role === 'client' && this.host?.hostStatus?.()?.pairingHostOnly) throw new ClientModeError('DEVICE_SCOPE_REQUIRED', 'This Host only accepts incoming connections.')
    const next = resolveConfig({
      ...current,
      role: value.role,
      serverUrl: value.serverUrl,
      ...(value.role === 'host' ? { hostControl: { enabled: true } } : {}),
    })

    if (!this.storageAvailable && this.startupFailure instanceof Error) {
      throw this.startupFailure
    }
    const identities = new IdentityStore({
      directory: serverStorageDirectory(this.identityDirectory, next.serverUrl!, value.role),
      role: value.role,
    })
    let identity = await identities.loadOrCreate(hostname())
    const api = value.role === 'host'
      ? new HostServerApi(next.serverUrl!, new ServerCredentialStore(identities.directory), fetch, 'host', next.httpServerAllowlist)
      : new ClientServerApi(next.serverUrl!, new ServerCredentialStore(identities.directory), fetch, next.httpServerAllowlist)
    let authorization
    if (value.role === 'host' && typeof value.registrationCode === 'string' && value.registrationCode.trim() !== '') {
      authorization = await api.authorizeHostWithCode(identity, value.registrationCode)
    } else {
      if (typeof value.email !== 'string' || typeof value.password !== 'string') {
        throw new ClientModeError('INVALID_MESSAGE', 'Email and password are required for account authorization.')
      }
      authorization = await api.authorizeWithAccount(identity, value.email, value.password, async authorizationReset => {
        identity = await identities.reset(hostname(), { authorizationReset })
        return identity
      }, readAccountVerification(value.verification))
    }
    if (value.role === 'client') {
      await this.client?.syncIdentityIfStarted?.({ reload: true })
      if (resolveConfig(this.settings.get()).hostControl?.enabled !== false) {
        await this.client?.authorizeHostByDefault()
      }
    }
    await this.settings.replace(editableConfig(next))
    if (value.role === 'host') {
      this.config.hostControl = { enabled: true }
      this.client?.setHostControlEnabled?.(true)
    }
    return {
      status: 'authorized',
      role: value.role,
      ...(authorization.account === undefined ? {} : { account: authorization.account }),
      settings: await this.refreshSettingsView(),
    }
  }

  private async setServer(payload: unknown): Promise<PluginSettingsView> {
    if (this.serverSwitchFlight !== undefined) {
      throw new ClientModeError('SERVER_SWITCH_BUSY', 'A Server switch is already in progress.')
    }
    const flight = this.queueRuntimeChange(() => this.applyServer(payload))
    this.serverSwitchFlight = flight
    try {
      return await flight
    } finally {
      if (this.serverSwitchFlight === flight) this.serverSwitchFlight = undefined
    }
  }

  private async retryStartup(): Promise<PluginSettingsView> {
    if (this.serverSwitchFlight !== undefined) {
      throw new ClientModeError('SERVER_SWITCH_BUSY', 'A Server switch is already in progress.')
    }
    if (this.startupFailure === undefined) return this.settingsView()
    const switchServer = this.switchServer
    if (switchServer === undefined) {
      throw new ClientModeError('SETTINGS_UNAVAILABLE', 'Remote startup retry is unavailable in this profile.')
    }
    const flight = this.queueRuntimeChange(async () => {
      try {
        const targetConfig = this.settings === undefined ? this.config : resolveConfig(this.settings.get())
        const runtimes = await switchServer(targetConfig)
        this.client = runtimes.client
        this.host = runtimes.host
        this.config = targetConfig
        this.clearStartupFailure()
      } catch (error) {
        this.setStartupFailure(error)
        throw error
      }
      return this.refreshSettingsView()
    })
    this.serverSwitchFlight = flight
    try {
      return await flight
    } finally {
      if (this.serverSwitchFlight === flight) this.serverSwitchFlight = undefined
    }
  }

  private async skipLegacyStorage(): Promise<PluginSettingsView> {
    if (this.serverSwitchFlight !== undefined) {
      throw new ClientModeError('SERVER_SWITCH_BUSY', 'A Server switch is already in progress.')
    }
    if (this.startupFailure === undefined) return this.settingsView()
    const flight = this.queueRuntimeChange(async () => {
      try {
        const targetConfig = this.settings === undefined ? this.config : resolveConfig(this.settings.get())
        const role = targetConfig.role === 'client' ? 'client' : 'host'
        const nextDirectory = this.useDefaultStorage
          ? await initializeCleanDefaultIdentityDirectory({
              serverUrl: targetConfig.serverUrl,
              deviceName: hostname(),
              role,
            })
          : this.identityDirectory
        this.setIdentityDirectory(nextDirectory)
        if (this.switchServer !== undefined) {
          const runtimes = await this.switchServer(targetConfig)
          this.client = runtimes.client
          this.host = runtimes.host
        }
        this.config = targetConfig
        this.clearStartupFailure()
      } catch (error) {
        this.setStartupFailure(error, isStorageUnavailableFailure(error) ? { storageAvailable: false } : undefined)
        throw error
      }
      return this.refreshSettingsView()
    })
    this.serverSwitchFlight = flight
    try {
      return await flight
    } finally {
      if (this.serverSwitchFlight === flight) this.serverSwitchFlight = undefined
    }
  }

  private async applyServer(payload: unknown): Promise<PluginSettingsView> {
    if (this.settings === undefined) {
      throw new ClientModeError('SETTINGS_UNAVAILABLE', 'DSH user settings are unavailable in this profile.')
    }
    const value = record(payload)
    if (typeof value.serverUrl !== 'string') {
      throw new ClientModeError('INVALID_MESSAGE', 'Server URL is required.')
    }
    const next = resolveConfig({ ...this.settings.get(), serverUrl: value.serverUrl })
    await this.settings.replace(editableConfig(next))
    if (this.switchServer !== undefined) {
      if (next.serverUrl !== this.config.serverUrl || this.startupFailure !== undefined) {
        try {
          const runtimes = await this.switchServer(next)
          this.client = runtimes.client
          this.host = runtimes.host
          this.clearStartupFailure()
        } catch (error) {
          this.config = next
          this.setStartupFailure(error)
          throw error
        }
      }
      this.config = next
      return { ...await this.refreshSettingsView(), applies: 'live' }
    }
    return this.refreshSettingsView()
  }

  private async resetIdentity(payload: unknown): Promise<PluginSettingsView> {
    if (this.serverSwitchFlight !== undefined) {
      throw new ClientModeError('SERVER_SWITCH_BUSY', 'A Server switch is already in progress.')
    }
    const flight = this.queueRuntimeChange(() => this.applyResetIdentity(payload))
    this.serverSwitchFlight = flight
    try {
      return await flight
    } finally {
      if (this.serverSwitchFlight === flight) this.serverSwitchFlight = undefined
    }
  }

  private async applyResetIdentity(payload: unknown): Promise<PluginSettingsView> {
    const value = payload === undefined ? {} : record(payload)
    const roleArg = value.role === undefined ? 'all' : value.role
    if (roleArg !== 'host' && roleArg !== 'client' && roleArg !== 'all') {
      throw new ClientModeError('INVALID_MESSAGE', 'Role must be host, client, or all.')
    }
    const roles: RemoteDeviceRole[] = roleArg === 'client' ? ['client'] : roleArg === 'host' ? ['host'] : ['host', 'client']
    if (this.switchServer === undefined && !this.storageAvailable) {
      throw this.startupFailure instanceof Error
        ? this.startupFailure
        : new ClientModeError('SETTINGS_UNAVAILABLE', 'Remote storage is unavailable in this profile.')
    }
    const config = this.settings === undefined ? this.config : resolveConfig(this.settings.get())
    const nextDirectory = await resetDefaultIdentityRoles(
      roles,
      config.serverUrl,
      hostname(),
      this.useDefaultStorage ? {} : { directory: this.identityDirectory },
    )
    this.setIdentityDirectory(nextDirectory)
    if (this.switchServer !== undefined) {
      try {
        const runtimes = await this.switchServer(config)
        this.client = runtimes.client
        this.host = runtimes.host
        this.config = config
        this.clearStartupFailure()
      } catch (error) {
        this.setStartupFailure(error)
        throw error
      }
      return { ...await this.refreshSettingsView(), applies: 'live' }
    }
    return { ...await this.refreshSettingsView(), applies: this.startupFailure === undefined ? 'live' : 'restart' }
  }

  private async setRole(payload: unknown): Promise<PluginSettingsView> {
    if (this.settings === undefined) {
      throw new ClientModeError('SETTINGS_UNAVAILABLE', 'DSH user settings are unavailable in this profile.')
    }
    const role = record(payload).role
    if (role !== 'host' && role !== 'client') {
      throw new ClientModeError('INVALID_MESSAGE', 'Role must be Host or Client.')
    }
    const current = editableConfig(resolveConfig(this.settings.get()))
    const currentRole = current.role === 'client' ? 'client' : 'host'
    if (role === 'client' && this.host?.hostStatus?.()?.pairingHostOnly) throw new ClientModeError('DEVICE_SCOPE_REQUIRED', 'This Host only accepts incoming Remote connections.')
    if (role !== currentRole && current.serverUrl !== undefined
      && await this.association(current.serverUrl, role) === undefined) {
      await this.authorizeOwnedRole(current.serverUrl, currentRole, role)
    }
    await this.settings.replace({ ...current, role })
    return this.refreshSettingsView()
  }

  private currentLogLevel(): 'debug' | 'info' | 'warn' | 'error' {
    if (this.settings === undefined) return this.config.logLevel
    try {
      const raw = this.settings.get()?.logLevel
      if (raw === 'debug' || raw === 'info' || raw === 'warn' || raw === 'error') return raw
    } catch { /* Fall back to cached config level when raw settings cannot be read. */ }
    return this.config.logLevel
  }

  private async getLogs(payload: unknown): Promise<PluginLogView> {
    const value = payload === undefined ? {} : record(payload)
    const filter = value.filter
    if (filter !== undefined && filter !== 'all' && filter !== 'warn') {
      throw new ClientModeError('INVALID_MESSAGE', 'The log filter must be all or warn.')
    }
    const limit = value.limit
    if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 1000)) {
      throw new ClientModeError('INVALID_MESSAGE', 'The log limit must be an integer between 1 and 1000.')
    }
    const logLevel = this.currentLogLevel()
    if (this.logStore === undefined) {
      return { logLevel, entries: [], totalBuffered: 0 }
    }
    const snapshot = await this.logStore.snapshot({ filter: filter as PluginLogFilter | undefined, limit })
    return { logLevel, ...snapshot }
  }

  private async clearLogs(): Promise<PluginLogView> {
    if (this.settings === undefined) {
      throw new ClientModeError('SETTINGS_UNAVAILABLE', 'DSH user settings are unavailable in this profile.')
    }
    const logLevel = this.currentLogLevel()
    if (this.logStore === undefined) {
      return { logLevel, entries: [], totalBuffered: 0 }
    }
    const snapshot = await this.logStore.clear()
    return { logLevel, ...snapshot }
  }

  private async setDevelopment(payload: unknown): Promise<PluginSettingsView> {
    if (this.settings === undefined) throw new ClientModeError('SETTINGS_UNAVAILABLE', 'DSH user settings are unavailable in this profile.')
    const value = record(payload)
    if (value.debugLogging !== undefined && typeof value.debugLogging !== 'boolean') throw new ClientModeError('INVALID_MESSAGE', 'The debug logging switch must be a boolean.')
    if (value.remoteToolsEnabled !== undefined && typeof value.remoteToolsEnabled !== 'boolean') throw new ClientModeError('INVALID_MESSAGE', 'The Remote Tools switch must be a boolean.')
    if (value.hiveEnabled !== undefined && typeof value.hiveEnabled !== 'boolean') throw new ClientModeError('INVALID_MESSAGE', 'The Hive switch must be a boolean.')
    if (value.terminalEnabled !== undefined && typeof value.terminalEnabled !== 'boolean') throw new ClientModeError('INVALID_MESSAGE', 'The terminal switch must be a boolean.')
    if (value.ports !== undefined && (!Array.isArray(value.ports) || value.ports.some((port) => !Number.isInteger(port)))) throw new ClientModeError('INVALID_MESSAGE', 'Loopback ports must be integers.')
    if (value.hiveEnabled === undefined && value.terminalEnabled === undefined && value.remoteToolsEnabled === undefined && value.ports === undefined && value.debugLogging === undefined) throw new ClientModeError('INVALID_MESSAGE', 'A development setting is required.')
    const current = editableConfig(resolveConfig(this.settings.get()))
    const next = resolveConfig({ ...current,
      logLevel: value.debugLogging === undefined ? current.logLevel : value.debugLogging ? 'debug' : 'info',
      hive: { enabled: value.hiveEnabled ?? current.hive?.enabled ?? false },
      terminal: { enabled: value.terminalEnabled === undefined ? (current.terminal?.enabled ?? true) : value.terminalEnabled },
      remoteTools: { enabled: value.remoteToolsEnabled === undefined ? (current.remoteTools?.enabled ?? true) : value.remoteToolsEnabled },
      loopback: { ports: value.ports === undefined ? (current.loopback?.ports ?? []) : value.ports },
    })
    await this.settings.replace(editableConfig(next))
    if (value.hiveEnabled !== undefined) this.host?.setHiveEnabled?.(value.hiveEnabled)
    if (value.terminalEnabled !== undefined) this.host?.setTerminalEnabled?.(value.terminalEnabled)
    if (value.ports !== undefined) this.host?.setLoopbackPorts?.(value.ports)
    return this.refreshSettingsView()
  }

  private async setRemoteRpcAllowlist(payload: unknown, toggle: boolean): Promise<PluginSettingsView> {
    if (this.settings === undefined) {
      throw new ClientModeError('SETTINGS_UNAVAILABLE', 'DSH user settings are unavailable in this profile.')
    }
    const value = record(payload)
    const current = this.settings.get()
    // Start from the same policy as the Host and settings view. Editing the
    // manual list must not revive grants suppressed by a conflict or the cap.
    const effective = resolveConfig({ ...current, remoteRpcAllowlist: storedRemoteRpcAllowlist(current.remoteRpcAllowlist) })
    let grants = effective.remoteRpcPluginGrants ?? []
    let dsBotEnabled = effective.dsBotEnabled
    let agentShareEnabled = effective.agentShareEnabled
    let allowlist: string[]
    if (toggle) {
      const { packageName, enabled, endpoints } = value
      const live = this.host?.remoteRpcPlugins?.().find(item => item.packageName === packageName)
      const previous = grants.find(item => item.packageName === packageName)?.endpoints ?? []
      const stream = value.stream
      if (stream !== undefined && (typeof stream !== 'string' || !stream.startsWith('stream '))) {
        throw new ClientModeError('INVALID_MESSAGE', 'Invalid stream endpoint.')
      }
      const selected = (key: string) => stream === undefined ? !key.startsWith('stream ') : key === stream
      const listed = live?.endpoints.filter(selected) ?? []
      if (typeof enabled !== 'boolean' || !Array.isArray(endpoints)
        || (enabled ? !listed.length : !listed.length && !previous.some(selected))
        || listed.length !== endpoints.length || listed.some((endpoint, i) => endpoint !== endpoints[i])) {
        throw new ClientModeError('RPC_PLUGIN_CHANGED', 'Plugin methods changed. Refresh the settings before granting access.')
      }
      grants = grants.filter(grant => grant.packageName !== packageName)
      if (stream === undefined && packageName === 'ds-bot') dsBotEnabled = enabled
      if (isAgentShareStream(packageName, stream)) agentShareEnabled = enabled
      const retained = previous.filter(key => !selected(key))
      if (live && enabled) retained.push(...listed)
      if (typeof packageName === 'string') grants.push(...additionalPluginGrants({ packageName, endpoints: retained }))
      // The switch takes over matching manual entries. Switching off must not
      // leave a second, less restrictive grant for the same endpoint.
      allowlist = effective.remoteRpcAllowlist.filter(endpoint => !listed.includes(endpoint))
    } else {
      if (!Array.isArray(value.remoteRpcAllowlist)) {
        throw new ClientModeError('INVALID_MESSAGE', 'remoteRpcAllowlist must be a list of endpoint names.')
      }
      try {
        allowlist = normalizeRemoteRpcAllowlist(value.remoteRpcAllowlist)
      } catch {
        throw new ClientModeError('INVALID_MESSAGE', 'Invalid additional RPC endpoint.')
      }
    }
    const next = resolveConfig({ ...current, remoteRpcAllowlist: allowlist, remoteRpcPluginGrants: grants, dsBotEnabled, agentShareEnabled })
    if (next.remoteRpcPluginGrants?.length !== grants.length) {
      throw new ClientModeError('RPC_PLUGIN_CONFLICT', 'Duplicate or excessive RPC permissions.')
    }
    await this.settings.replace(editableConfig(next))
    // Read back the committed snapshot. Never activate an uncommitted request.
    const saved = resolveConfig(this.settings.get())
    this.host?.setRemoteRpcAllowlist?.(saved.remoteRpcAllowlist, saved.remoteRpcPluginGrants, saved.dsBotEnabled, saved.agentShareEnabled)
    return this.refreshSettingsView()
  }

  private async setAppearance(payload: unknown): Promise<PluginSettingsView> {
    if (this.settings === undefined) throw new ClientModeError('SETTINGS_UNAVAILABLE', 'DSH user settings are unavailable in this profile.')
    const entry = record(payload).sidebarEntry
    if (entry !== 'standard' && entry !== 'compact') throw new ClientModeError('INVALID_MESSAGE', 'The sidebar entry style must be Standard or Compact.')
    const current = editableConfig(resolveConfig(this.settings.get()))
    await this.settings.replace(editableConfig(resolveConfig({ ...current, sidebar: { entry } })))
    return this.refreshSettingsView()
  }

  private async setUpdates(payload: unknown): Promise<PluginSettingsView> {
    if (!this.settings) throw new ClientModeError('SETTINGS_UNAVAILABLE', 'DSH user settings are unavailable.')
    const { channel, autoUpgrade } = record(payload)
    if ((channel !== 'stable' && channel !== 'preview') || typeof autoUpgrade !== 'boolean') {
      throw new ClientModeError('INVALID_MESSAGE', 'Invalid update preferences.')
    }
    if (autoUpgrade && await this.updates?.supportsAutoUpgrade?.() !== true) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'Idle updates are unavailable for this installation.')
    }
    const current = editableConfig(resolveConfig(this.settings.get()))
    if (autoUpgrade && current.updates?.channel !== channel) {
      throw new ClientModeError('INVALID_MESSAGE', 'Select the channel before authorizing automatic updates.')
    }
    await this.settings.replace({ ...current, updates: { channel, autoUpgrade } })
    return this.refreshSettingsView()
  }

  private async setNotifications(payload: unknown): Promise<PluginSettingsView> {
    if (this.settings === undefined) throw new ClientModeError('SETTINGS_UNAVAILABLE', 'DSH user settings are unavailable in this profile.')
    const enabled = record(payload).enabled
    if (typeof enabled !== 'boolean') throw new ClientModeError('INVALID_MESSAGE', 'The task notification switch must be a boolean.')
    const current = editableConfig(resolveConfig(this.settings.get()))
    await this.settings.replace(editableConfig(resolveConfig({ ...current, notifications: { enabled } })))
    return this.refreshSettingsView()
  }

  private async setCodex(payload: unknown): Promise<PluginSettingsView> {
    if (this.settings === undefined) {
      throw new ClientModeError('SETTINGS_UNAVAILABLE', 'DSH user settings are unavailable in this profile.')
    }
    const enabled = record(payload).enabled
    if (typeof enabled !== 'boolean') {
      throw new ClientModeError('INVALID_MESSAGE', 'Codex Remote enabled must be a boolean.')
    }
    return this.setAcp({ backend: 'codex', enabled })
  }

  private async setCursor(payload: unknown): Promise<PluginSettingsView> {
    if (this.settings === undefined) {
      throw new ClientModeError('SETTINGS_UNAVAILABLE', 'DSH user settings are unavailable in this profile.')
    }
    const enabled = record(payload).enabled
    if (typeof enabled !== 'boolean') {
      throw new ClientModeError('INVALID_MESSAGE', 'Cursor Remote enabled must be a boolean.')
    }
    const current = editableConfig(resolveConfig(this.settings.get()))
    const next = resolveConfig({
      ...current,
      cursor: { ...current.cursor, enabled },
      acp: {
        enabled: enabled || current.acp?.enabled === true,
        backends: current.acp?.backends?.map(item => item.id === 'cursor' ? { ...item, enabled } : item),
      },
    })
    await this.settings.replace(editableConfig(next))
    this.invalidateSettingsView()
    await this.host?.setAgentBackends?.(resolveConfig(this.settings.get()))
    return { ...await this.refreshSettingsView(), applies: 'live' }
  }

  private async setAcp(payload: unknown): Promise<PluginSettingsView> {
    if (this.settings === undefined) throw new ClientModeError('SETTINGS_UNAVAILABLE', 'DSH user settings are unavailable in this profile.')
    const value = record(payload)
    const backend = value.backend
    const enabled = value.enabled
    if (typeof backend !== 'string' || typeof enabled !== 'boolean') throw new ClientModeError('INVALID_MESSAGE', 'ACP backend and enabled are required.')
    const current = resolveConfig(this.settings.get())
    if (!current.acp?.backends.some(item => item.id === backend)) throw new ClientModeError('INVALID_MESSAGE', 'Unknown ACP backend.')
    const backends = current.acp.backends.map(item => item.id === backend ? { ...item, enabled } : item)
    await this.settings.replace({
      ...editableConfig(current),
      ...(backend === 'cursor' ? { cursor: { ...current.cursor, enabled } } : {}),
      ...(backend === 'codex' ? { codex: { ...current.codex, enabled } } : {}),
      acp: { enabled: enabled || current.acp.enabled, backends },
    })
    this.invalidateSettingsView()
    await this.host?.setAgentBackends?.(resolveConfig(this.settings.get()))
    return { ...await this.refreshSettingsView(), applies: 'live' }
  }

  private async addAcp(payload: unknown): Promise<PluginSettingsView> {
    if (this.settings === undefined) throw new ClientModeError('SETTINGS_UNAVAILABLE', 'DSH user settings are unavailable in this profile.')
    const value = record(payload)
    if (typeof value.id !== 'string' || typeof value.command !== 'string' || !Array.isArray(value.args) || !value.args.every(item => typeof item === 'string')) {
      throw new ClientModeError('INVALID_MESSAGE', 'ACP name, command, and arguments are required.')
    }
    const id = value.id.trim().toLowerCase()
    const command = value.command.trim()
    if (!command) throw new ClientModeError('INVALID_MESSAGE', 'ACP command is required.')
    if (!isValidAcpBackendId(id)) {
      throw new ClientModeError('INVALID_MESSAGE', 'ACP backend id must match ^[a-z0-9][a-z0-9_-]{0,31}$ and cannot use reserved names.')
    }
    const current = resolveConfig(this.settings.get())
    if (current.acp?.backends.some(item => item.id === id)) throw new ClientModeError('INVALID_MESSAGE', 'ACP backend already exists.')
    const enabled = value.enabled === true
    const backends = [...(current.acp?.backends ?? []), { id, command, args: value.args, enabled }]
    const next = resolveConfig({ ...editableConfig(current), acp: { enabled: enabled || (current.acp?.enabled ?? true), backends } })
    await this.settings.replace(editableConfig(next))
    this.invalidateSettingsView()
    await this.host?.setAgentBackends?.(resolveConfig(this.settings.get()))
    return { ...await this.refreshSettingsView(), applies: 'live' }
  }

  private async removeAcp(payload: unknown): Promise<PluginSettingsView> {
    if (this.settings === undefined) throw new ClientModeError('SETTINGS_UNAVAILABLE', 'DSH user settings are unavailable in this profile.')
    const id = record(payload).id
    if (typeof id !== 'string' || ['codex', 'cursor', 'antigravity', 'pi', 'claude', 'opencode', 'hermes', 'kimi', 'copilot'].includes(id)) throw new ClientModeError('INVALID_MESSAGE', 'Only custom ACP backends can be removed.')
    const current = resolveConfig(this.settings.get())
    const backends = (current.acp?.backends ?? []).filter(item => item.id !== id)
    await this.settings.replace(editableConfig({ ...current, acp: { enabled: current.acp?.enabled ?? true, backends } }))
    this.invalidateSettingsView()
    await this.host?.setAgentBackends?.(resolveConfig(this.settings.get()))
    return { ...await this.refreshSettingsView(), applies: 'live' }
  }

  private async installOrConfigureAcp(payload: unknown): Promise<PluginSettingsView> {
    if (this.settings === undefined) throw new ClientModeError('SETTINGS_UNAVAILABLE', 'DSH user settings are unavailable in this profile.')
    const value = record(payload)
    const backend = value.backend
    if (typeof backend !== 'string' || !isBuiltinAcpBackend(backend)) {
      throw new ClientModeError('INVALID_MESSAGE', 'A valid built-in ACP backend is required.')
    }
    const outcome = await installOrConfigureBackend(backend)
    if (outcome.action === 'download_required') {
      const view = await this.settingsView()
      return {
        ...view,
        acpInstallResult: {
          backend,
          action: 'download_required',
          downloadUrl: outcome.downloadUrl,
        },
      }
    }
    const detected = outcome.detectedCommand
    if (!detected) {
      throw new ClientModeError('ACP_UNAVAILABLE', `Backend ${backend} could not be configured.`)
    }
    const defaultArgsMap: Record<string, string[]> = {
      codex: ['app-server'],
      cursor: ['acp'],
      antigravity: ['acp'],
      hermes: ['acp'],
      kimi: ['acp'],
      copilot: ['--acp'],
      opencode: ['acp'],
      pi: [],
      claude: [],
    }
    const defaultArgs = defaultArgsMap[backend] ?? ['acp']

    // Downloading the CLI can take minutes. Only its profile edit and live
    // reconfiguration need to exclude other writers.
    const settings = this.settings
    await this.changeProfile(async () => {
      const current = resolveConfig(settings.get())
      const existing = current.acp?.backends.some(item => item.id === backend)
      const backends = existing
        ? (current.acp?.backends ?? []).map(item => item.id === backend ? { ...item, command: detected, enabled: true } : item)
        : [...(current.acp?.backends ?? []), { id: backend, command: detected, enabled: true, args: defaultArgs }]

      await settings.replace({
        ...editableConfig(current),
        ...(backend === 'cursor' ? { cursor: { ...current.cursor, binary: detected, enabled: true } } : {}),
        ...(backend === 'codex' ? { codex: { ...current.codex, binary: detected, enabled: true } } : {}),
        acp: { enabled: true, backends },
      })
      this.invalidateSettingsView()
      await this.host?.setAgentBackends?.(resolveConfig(settings.get()))
    })
    const view = await this.refreshSettingsView()
    return {
      ...view,
      applies: 'live',
      acpInstallResult: {
        backend,
        action: outcome.action,
        downloadUrl: outcome.downloadUrl,
      },
    }
  }
  private async authorizeOwnedRole(
    serverUrl: string,
    sourceRole: 'host' | 'client',
    targetRole: 'host' | 'client',
  ): Promise<void> {
    if (!this.storageAvailable && this.startupFailure instanceof Error) {
      throw this.startupFailure
    }
    const current = resolveConfig(this.settings?.get() ?? {})
    const sourceDirectory = serverStorageDirectory(this.identityDirectory, serverUrl, sourceRole)
    const sourceIdentity = await new IdentityStore({ directory: sourceDirectory, role: sourceRole }).loadOrCreate(hostname())
    const sourceStore = new ServerCredentialStore(sourceDirectory)
    if (await sourceStore.load(serverUrl, sourceIdentity.deviceId) === undefined) return
    const sourceApi = sourceRole === 'host'
      ? new HostServerApi(serverUrl, sourceStore, fetch, 'host', current.httpServerAllowlist)
      : new ClientServerApi(serverUrl, sourceStore, fetch, current.httpServerAllowlist)
    sourceApi.bindIdentity(sourceIdentity)
    await sourceApi.loadStoredPolicy()
    if (sourceApi.pairingHostOnly()) throw new ClientModeError('DEVICE_SCOPE_REQUIRED', 'Paired Host cannot create a Client identity.')
    const sourceCredentials = await sourceApi.authenticate(sourceIdentity)

    const targetDirectory = serverStorageDirectory(this.identityDirectory, serverUrl, targetRole)
    const targetIdentity = await new IdentityStore({ directory: targetDirectory, role: targetRole }).loadOrCreate(hostname())
    const targetApi = targetRole === 'host'
      ? new HostServerApi(serverUrl, new ServerCredentialStore(targetDirectory), fetch, 'host', current.httpServerAllowlist)
      : new ClientServerApi(serverUrl, new ServerCredentialStore(targetDirectory), fetch, current.httpServerAllowlist)
    await targetApi.authorizeOwnedRole(targetIdentity, sourceCredentials.accessToken, sourceCredentials.account, {
      assertCurrent: () => sourceApi.requireCurrentAuthorization(sourceCredentials),
    })
  }

  private logout(): Promise<PluginSettingsView> {
    if (this.logoutFlight?.joinable) return this.logoutFlight.task
    const task = this.changeProfile(() => this.clearAuthorization())
    this.logoutFlight = { task, joinable: true }
    void task.finally(() => {
      if (this.logoutFlight?.task === task) this.logoutFlight = undefined
    }).catch(() => undefined)
    return task
  }

  private async clearAuthorization(): Promise<PluginSettingsView> {
    if (!this.storageAvailable && this.startupFailure instanceof Error) {
      throw this.startupFailure
    }
    const config = this.settings === undefined ? this.config : resolveConfig(this.settings.get())
    const runCleanup = async (operation: Promise<void> | undefined): Promise<PromiseSettledResult<void>> => {
      if (operation === undefined) return { status: 'fulfilled', value: undefined }
      try {
        return { status: 'fulfilled', value: await operation }
      } catch (reason) {
        return { status: 'rejected', reason }
      }
    }
    // Clear Host policy first so Client logout sees pairingHostOnly === false.
    const hostResult = await runCleanup(this.host?.clearHostAuthorization())
    const clientResult = await runCleanup(this.client?.clearClientAuthorization())
    const runtimes = [clientResult, hostResult]
    const directories = config.serverUrl === undefined
      ? [{ role: 'host' as const, directory: this.identityDirectory }]
      : (['host', 'client'] as const).map(role => ({
          role,
          directory: serverStorageDirectory(this.identityDirectory, config.serverUrl!, role),
        }))
    const stores = await Promise.allSettled(directories.map(async ({ role, directory }) => {
      const store = new ServerCredentialStore(directory)
      await store.clear()
      if (role === 'host' && this.host === undefined) await store.clearPairingArtifacts()
    }))
    // A failed revocation must not skip the other role or leave its local
    // credential behind. Report failure only after every cleanup settles.
    const failure = [...runtimes, ...stores].find(result => result.status === 'rejected')
    if (failure?.status === 'rejected') throw failure.reason
    if (this.client !== undefined && !this.host?.hostStatus?.()?.pairingHostOnly) {
      await this.client.syncIdentityIfStarted?.()
    }
    return this.refreshSettingsView()
  }

  private async persistHostControlEnabled(enabled: boolean, options?: { onlyIfChanged?: boolean }): Promise<void> {
    this.config.hostControl = { enabled }
    this.client?.setHostControlEnabled?.(enabled)
    try { this.modelShare?.()?.onHostControlChanged?.(enabled) } catch { /* best-effort */ }
    if (this.settings === undefined) return
    const current = resolveConfig(this.settings.get())
    if (options?.onlyIfChanged && (current.hostControl?.enabled ?? true) === enabled) return
    await this.settings.replace(editableConfig({ ...current, hostControl: { enabled } }))
    this.invalidateSettingsView()
  }

  private modelShareBinding(): NonNullable<ReturnType<NonNullable<typeof this.modelShare>>> {
    const binding = this.modelShare?.()
    if (binding === undefined) {
      throw new ClientModeError('SETTINGS_UNAVAILABLE', 'Model sharing is unavailable on this Host.')
    }
    if (!this.storageAvailable && this.startupFailure instanceof Error) throw this.startupFailure
    return binding
  }

  /** Collect the device roster without letting an authorization failure break the page. */
  /**
   * Peers shown in the model-sharing settings.
   *
   * One row per device id, and every field comes from the most authoritative
   * source available for that device. Two rules matter here:
   *
   * - **Names are replaced, never kept.** A live source (a connected peer, then
   *   the device directory) always wins over the name cached in the borrow
   *   policy, so renaming a device renames its row instead of leaving the old
   *   name behind or adding a second row for the same machine.
   * - **Presence is merged, not replaced.** `online`/`connected` are only ever
   *   set true, so a device seen as connected stays connected even when a later
   *   source reports it without presence information.
   */
  private async modelSharePeers(store: ModelShareStore): Promise<ModelShareView['peers']> {
    const byId = new Map<string, ModelShareView['peers'][number]>()
    // Names from the live sources, in increasing authority. The cache is the
    // weakest and is only consulted for devices nothing else mentioned.
    const cachedNames = new Map<string, string>()
    const remember = (
      deviceId: string,
      name: string,
      presence: { online?: boolean; connected?: boolean } = {},
      known = true,
    ): void => {
      const id = deviceId.trim()
      if (id === '') return
      const existing = byId.get(id)
      const nextName = name.trim() === '' ? undefined : name.trim()
      if (existing === undefined) {
        byId.set(id, {
          deviceId: id,
          name: nextName ?? id,
          online: presence.online === true,
          connected: presence.connected === true,
          known,
        })
        return
      }
      // A live source outranks whatever the row already had.
      if (nextName !== undefined) existing.name = nextName
      existing.online ||= presence.online === true
      existing.connected ||= presence.connected === true
      existing.known ||= known
    }

    // Weakest first so later, better sources overwrite the name.
    for (const [hostId, source] of Object.entries(store.borrower.sources)) {
      if (source.hostName !== undefined && source.hostName.trim() !== '') {
        cachedNames.set(hostId, source.hostName.trim())
      }
    }
    for (const [hostId, name] of cachedNames) remember(hostId, name)

    // Connected peers are known without any network call.
    for (const peer of this.host?.hostStatus().connectedClients ?? []) {
      remember(peer.deviceId, peer.name ?? '', { online: true, connected: true })
    }
    if (this.client !== undefined) {
      try {
        for (const device of await this.client.devices(undefined, false)) {
          remember(device.deviceId, device.name ?? '', { online: device.online })
        }
      } catch {
        // Device discovery may be disabled for this Host; connected peers plus
        // ids already present in the policy still render.
      }
    }
    // Configured ids stay visible even when the device is offline and unknown
    // to every live source.
    for (const hostId of Object.keys(store.borrower.sources)) {
      if (!byId.has(hostId)) remember(hostId, cachedNames.get(hostId) ?? '')
    }

    return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  private async modelShareCatalog(llm: LlmLike | undefined): Promise<ModelShareView['localProviders']> {
    if (llm === undefined) return []
    const providers = llm.listProviders().filter(provider => !provider.id.startsWith('remote-'))
    return Promise.all(providers.map(async provider => ({
      id: provider.id,
      ...(provider.name === undefined ? {} : { name: provider.name }),
      models: (await llm.listModels(provider.id).catch(() => [])).map(model => ({
        id: model.id,
        ...(model.name === undefined ? {} : { name: model.name }),
      })),
    })))
  }

  private async modelShareConnections(payload: unknown) {
    const value = record(payload)
    if (value.hostId !== undefined && (typeof value.hostId !== 'string' || value.hostId.length > 256)) {
      throw new ClientModeError('INVALID_MESSAGE', 'Invalid Host device id.')
    }
    const binding = this.modelShareBinding()
    const client = this.client
    const policy = await binding.store.read()
    const entries = await Promise.all(Object.entries(policy.borrower.sources)
      .filter(([, source]) => source.enabled)
      .map(async ([hostId]) => [hostId, await client?.modelShareConnection(hostId, value.hostId === hostId)
        ?? { connected: false, transport: 'Disconnected' as const }] as const))
    // Never return an old Server's connection details after a configuration switch.
    if (this.client !== client || this.modelShareBinding().store !== binding.store) return {}
    return Object.fromEntries(entries)
  }

  private async modelShareGet(): Promise<ModelShareView> {
    const { store, llm, describe } = this.modelShareBinding()
    const policy = await store.read()
    return {
      store: policy,
      peers: await this.modelSharePeers(policy),
      localProviders: await this.modelShareCatalog(llm),
      borrowerDiagnostics: this.modelShareDiagnostics(describe),
      writable: this.settings !== undefined,
    }
  }

  /**
   * Refresh every borrower source now, then return the updated view.
   *
   * Backs the settings page refresh button: the periodic sync already runs, but
   * waiting up to a minute for a newly changed Host is worse than toggling its
   * switch off and on, which is what users did before.
   */
  private async modelShareResync(): Promise<ModelShareView> {
    const binding = this.modelShareBinding()
    await binding.resync?.()
    return await this.modelShareGet()
  }

  private async modelShareSet(payload: unknown): Promise<ModelShareView> {
    const binding = this.modelShareBinding()
    const raw = record(payload)
    if (raw.store === undefined || raw.expected === undefined) {
      throw new ClientModeError('INVALID_MESSAGE', 'The model sharing update requires the previous settings.')
    }
    const next = await binding.store.replaceIfUnchanged(normalizeStore(raw.store), normalizeStore(raw.expected))
    if (next === undefined) throw new ClientModeError('SETTINGS_CONFLICT', 'Model sharing settings changed; reload them and try again.')
    // Apply the new policy to streams already in flight: a model that is no
    // longer shared is aborted, while a still-shared one keeps running. This is
    // what makes removing a single model stop only its own calls.
    try { binding.applyPolicy?.(next.host) } catch { /* revocation is best-effort */ }
    // The file watcher may not observe our own atomic rename, so resync the
    // borrower providers explicitly.
    await binding.resync?.()
    return {
      store: next,
      peers: await this.modelSharePeers(next),
      localProviders: await this.modelShareCatalog(binding.llm),
      borrowerDiagnostics: this.modelShareDiagnostics(binding.describe),
      writable: this.settings !== undefined,
    }
  }

  /** Borrow-side sync diagnostics; defaults keep the view shape stable. */
  private modelShareDiagnostics(
    describe: (() => { syncAvailable: boolean; sources: BorrowerHostStatus[] }) | undefined,
  ): ModelShareView['borrowerDiagnostics'] {
    if (describe === undefined) return { syncAvailable: false, sources: [] }
    try {
      const described = describe()
      return {
        syncAvailable: described.syncAvailable === true,
        sources: Array.isArray(described.sources) ? described.sources : [],
      }
    } catch {
      // Diagnostics must never break the settings page.
      return { syncAvailable: false, sources: [] }
    }
  }

  private currentEditableConfig(): Config {
    if (this.settings === undefined) return editableConfig(this.config)
    try {
      return editableConfig(resolveConfig(this.settings.get()))
    } catch {
      // Keep settings and log views readable even when persisted config caused startup validation to fail.
      return editableConfig(this.config)
    }
  }

  private invalidateSettingsView(): void {
    this.settingsViewFlight = undefined
    this.invalidateBackendAvailability()
  }

  private refreshSettingsView(): Promise<PluginSettingsView> {
    this.invalidateSettingsView()
    return this.settingsView()
  }

  private settingsView(refreshBackend?: string): Promise<PluginSettingsView> {
    if (refreshBackend === undefined && this.settingsViewFlight !== undefined) return this.settingsViewFlight
    const flight = this.buildSettingsView(refreshBackend)
    this.settingsViewFlight = flight
    const settle = (): void => {
      if (this.settingsViewFlight === flight) this.settingsViewFlight = undefined
    }
    void flight.then(settle, settle)
    return flight
  }

  private async checkAcp(payload: unknown): Promise<PluginSettingsView> {
    const backend = record(payload).backend
    if (typeof backend !== 'string' || backend.trim() === '') {
      throw new ClientModeError('INVALID_MESSAGE', 'A backend id is required.')
    }
    if (!(this.currentEditableConfig().acp?.backends ?? []).some(item => item.id === backend)) {
      throw new ClientModeError('INVALID_MESSAGE', 'The requested backend is not configured.')
    }
    return this.settingsView(backend)
  }

  private backendAvailability(backend: string, command: string, refresh = false): Promise<boolean> {
    const key = `${backend}\u0000${command}`
    if (!refresh) {
      const cached = this.availabilityCache.get(key)
      if (cached !== undefined && cached.expiresAt > Date.now()) return Promise.resolve(cached.available)
      const inFlight = this.availabilityFlights.get(key)
      if (inFlight !== undefined) return inFlight
    }
    const probe = backendCommandAvailableAsync(backend, command).then(available => {
      if (this.availabilityFlights.get(key) === probe) {
        this.availabilityCache.set(key, { available, expiresAt: Date.now() + BACKEND_AVAILABILITY_TTL_MS })
      }
      return available
    })
    this.availabilityFlights.set(key, probe)
    const settle = (): void => {
      if (this.availabilityFlights.get(key) === probe) {
        this.availabilityFlights.delete(key)
      }
    }
    void probe.then(settle, settle)
    return probe
  }

  private invalidateBackendAvailability(): void {
    this.availabilityCache.clear()
    this.availabilityFlights.clear()
  }

  private async buildSettingsView(refreshBackend?: string): Promise<PluginSettingsView> {
    const config = this.currentEditableConfig()
    const associations = await this.associations(config)
    const role = config.role === 'client' ? 'client' : 'host'
    const association = associations[role]
    const acpDiagnostics = this.host?.acpDiagnostics?.()
    const acpAvailabilityEntries = await Promise.all(
      (config.acp?.backends ?? []).map(async item => [
        item.id,
        await this.backendAvailability(item.id, item.command ?? '', refreshBackend === item.id),
      ] as const),
    )
    return {
      config,
      deviceName: hostname(),
      writable: this.settings !== undefined,
      supportsAutoUpgrade: await this.updates?.supportsAutoUpgrade?.() === true,
      applies: 'restart',
      associations,
      remoteRpcPlugins: this.host?.remoteRpcPlugins?.() ?? [],
      acpAvailability: Object.fromEntries(acpAvailabilityEntries),
      ...(acpDiagnostics === undefined || Object.keys(acpDiagnostics).length === 0 ? {} : { acpDiagnostics }),
      ...(association === undefined ? {} : { association }),
      ...(this.startupFailure === undefined ? {} : {
        startupError: safeStartupError(this.startupFailure),
      }),
    }
  }

  private async associations(config: Config): Promise<PluginSettingsView['associations']> {
    if (config.serverUrl === undefined || !this.storageAvailable) return {}
    const [host, client] = await Promise.all([
      this.association(config.serverUrl, 'host'),
      this.association(config.serverUrl, 'client'),
    ])
    return {
      ...(host === undefined ? {} : { host }),
      ...(client === undefined ? {} : { client }),
    }
  }

  private async association(serverUrl: string, role: 'host' | 'client'): Promise<PluginAssociation | undefined> {
    if (role === 'client' && this.host?.hostStatus?.()?.pairingHostOnly) return undefined
    try {
      const identities = new IdentityStore({
        directory: serverStorageDirectory(this.identityDirectory, serverUrl, role),
        role,
      })
      const identity = await identities.loadExisting()
      if (identity === undefined) return undefined
      const credentials = await new ServerCredentialStore(identities.directory).load(serverUrl, identity.deviceId)
      if (credentials === undefined) return undefined
      return {
        method: credentials.authorizationMethod,
        ...(credentials.account === undefined ? {} : { account: credentials.account }),
      }
    } catch (error) {
      if (error instanceof IdentityInvalidError || error instanceof ServerCredentialsInvalidError) {
        return undefined
      }
      throw error
    }
  }

  /**
   * Replace this Desktop install through the official plugin manager.
   * A version the registry check did not publish is refused. Installs the
   * manager cannot update stay on the manual releases path.
   */
  private async updatePlugin(payload: unknown): Promise<{ status: string; message?: string }> {
    const version = record(payload).version
    if (typeof version !== 'string' || version.trim() === '') {
      throw new ClientModeError('INVALID_MESSAGE', 'A plugin version is required.')
    }
    if (this.updates?.start === undefined) return { status: 'manual' }
    const outcome = await this.updates.start(version)
    if (outcome.status === 'rejected') {
      throw new ClientModeError('INVALID_MESSAGE', 'That version is not the published update.')
    }
    if (outcome.status === 'submitted') return { status: 'failed', message: 'update-already-submitted' }
    if (outcome.status === 'failed') return { status: 'failed', message: outcome.message }
    return { status: outcome.status }
  }

  private statusResult(result: ControlResult<unknown>): ControlResult<unknown> {
    const merged = withUpdate(result, this.updates?.snapshot())
    if (!merged.ok || !isRecord(merged.value)) return merged
    const config = this.currentEditableConfig()
    const value: Record<string, unknown> = {
      ...merged.value,
      pluginVersion: PLUGIN_VERSION,
      remoteToolsEnabled: config.remoteTools?.enabled !== false,
      taskNotificationsEnabled: config.notifications?.enabled !== false,
      sidebarEntry: config.sidebar?.entry ?? DEFAULT_SIDEBAR_ENTRY,
    }
    if (value.mode === 'local') {
      const attention = this.host?.localAttentionSnapshot?.()
      if (attention !== undefined) value.attention = attention
    }
    return ok(value)
  }

  private localAttentionMode(): boolean {
    if (this.client === undefined) return true
    return this.client.status().mode !== 'remote'
  }

  private ackLocalAttentionUnread(payload: unknown): { ok: true } {
    const parsed = attentionAckUnreadRequestSchema.safeParse(payload)
    if (!parsed.success) throw new ClientModeError('INVALID_MESSAGE', 'Attention unread acknowledgement is invalid.')
    if (this.host?.ackLocalAttentionUnread === undefined) {
      throw new ClientModeError('METHOD_NOT_ALLOWED', 'Local Host attention inbox is unavailable.')
    }
    return this.host.ackLocalAttentionUnread(parsed.data.itemIds)
  }

  private hostOnlyStatus(): Record<string, unknown> {
    return {
      mode: 'local',
      available: false,
      deviceName: hostname(),
      hostAuthorizationAvailable: this.host !== undefined,
      ...(this.host === undefined ? {} : { host: this.host.hostStatus() }),
    }
  }
}

async function backendCommandAvailableAsync(backend: string, command: string): Promise<boolean> {
  if (!command || typeof command !== 'string' || command.trim().length === 0) return false
  const trimmed = command.trim()
  if (await defaultCheckExecutableAsync(trimmed)) return true
  const candidates = backend === 'codex' ? await codexBinaryCandidatesAsync(trimmed)
    : backend === 'cursor' || backend === 'antigravity' || backend === 'opencode' || backend === 'kimi' || backend === 'copilot' ? cursorBinaryCandidates(trimmed) : [trimmed]
  for (const candidate of candidates) {
    if (await defaultCheckExecutableAsync(candidate)) return true
    if (!hasPathSeparator(candidate) && await lookupSystemPathAsync(candidate) !== undefined) return true
  }
  return false
}

function hasPathSeparator(command: string): boolean {
  return command.includes('/') || command.includes('\\')
}


function isStorageUnavailableFailure(error: unknown): boolean {
  return error instanceof IdentityInvalidError
    && (error.code === 'STORAGE_CONFLICT' || error.code === 'IDENTITY_LOCKED')
}

function editableConfig(config: ResolvedConfig): Config {
  return {
    enabled: config.enabled,
    role: config.role,
    ...(config.serverUrl === undefined ? {} : { serverUrl: config.serverUrl }),
    httpServerAllowlist: config.httpServerAllowlist,
    remoteRpcAllowlist: config.remoteRpcAllowlist,
    remoteRpcPluginGrants: config.remoteRpcPluginGrants,
    dsBotEnabled: config.dsBotEnabled,
    agentShareEnabled: config.agentShareEnabled,
    terminal: config.terminal,
    hive: config.hive,
    remoteTools: config.remoteTools,
    sidebar: config.sidebar,
    updates: config.updates,
    notifications: config.notifications ?? { enabled: true },
    hostControl: config.hostControl ?? { enabled: true },
    loopback: config.loopback,
    forceRelay: config.forceRelay,
    detachedApprovalGraceSec: config.detachedApprovalGraceSec,
    ...(config.startupConnectDelayMs === undefined ? {} : { startupConnectDelayMs: config.startupConnectDelayMs }),
    logLevel: config.logLevel,
    reconnect: config.reconnect.enabled
      ? {
          initialDelayMs: config.reconnect.initialDelayMs,
          maxDelayMs: config.reconnect.maxDelayMs,
          jitter: config.reconnect.jitter,
        }
      : false,
    codex: {
      enabled: config.codex.enabled,
      binary: config.codex.binary,
    },
    cursor: {
      enabled: config.cursor.enabled,
      binary: config.cursor.binary,
    },
    modelShare: config.modelShare,
    ...(config.acp === undefined ? {} : { acp: { enabled: config.acp.enabled, backends: config.acp.backends } }),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new ClientModeError('INVALID_MESSAGE', 'The control request payload is invalid.')
  return value
}

function ok(value: unknown): ControlResult<unknown> { return { ok: true, value } }

/** Attach the update-check snapshot to a successful status-shaped result. */
function withUpdate(result: ControlResult<unknown>, update: PluginUpdateSnapshot | undefined): ControlResult<unknown> {
  if (update === undefined || !result.ok || !isRecord(result.value)) return result
  return ok({ ...result.value, update })
}

function fail(error: unknown): ControlResult<unknown> {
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
      message: source?.message ?? 'The plugin control operation failed.',
      details: {
        ...(remoteCode === undefined ? {} : { remoteCode }),
        retryable,
        ...(source instanceof AccountTwoFactorRequired ? { challenge: source.challenge, serverUrl: source.serverUrl } : {}),
      },
    },
  }
}
