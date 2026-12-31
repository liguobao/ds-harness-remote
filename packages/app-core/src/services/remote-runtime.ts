import { AndroidRemoteConnection } from './connection'
import type { AndroidConnectionOptions, MuxFrameHandler } from './connection'
import type { DeviceIdentity, RemoteDevice } from '../types'
import { foregroundService } from './foreground-service'

// App sessions select a transport only when dialing. Keep the lower-level
// live upgrade API out of foreground, handoff and reconnect actions.
type MobileConnectionOptions = Omit<AndroidConnectionOptions,
  'liveTransportUpgrade' | 'canUpgrade' | 'deferredUpgrade' | 'onTransportUpgraded'>

/** Owns the authenticated carrier independently from React screens. */
export class AndroidRemoteRuntime {
  private readonly client = new AndroidRemoteConnection()
  private foreground = false
  private connected = false
  private recovering = false
  private generation = 0
  private foregroundTail: Promise<void> = Promise.resolve()

  /** Start while the Activity is visible, before credential/network awaits. */
  async prepareConnection(recovering = false): Promise<void> {
    const generation = ++this.generation
    this.connected = false
    this.recovering = recovering && this.foreground
    await this.updateForeground(generation, true, this.recovering ? 'reconnecting' : 'connecting')
    if (generation !== this.generation) throw new Error('The connection attempt was superseded.')
  }

  async connect(
    baseUrl: string,
    identity: DeviceIdentity,
    host: RemoteDevice,
    accessToken: string,
    onFrame: MuxFrameHandler,
    options: MobileConnectionOptions = {},
  ): Promise<void> {
    const generation = ++this.generation
    this.connected = false
    try {
      await this.updateForeground(generation, true, this.recovering ? 'reconnecting' : 'connecting')
      if (generation !== this.generation) throw new Error('The connection attempt was superseded.')
      await this.client.connect(baseUrl, identity, host, accessToken, onFrame, {
        ...options,
        liveTransportUpgrade: false,
        deferredUpgrade: undefined,
        onClose: closeOptions => {
          if (generation !== this.generation) return
          this.recovering = closeOptions?.retryable !== false && (this.connected || this.recovering)
          this.connected = false
          void this.updateForeground(generation, this.recovering, 'reconnecting').catch(() => undefined)
          options.onClose?.(closeOptions)
        },
      })
      if (generation !== this.generation) throw new Error('The connection attempt was superseded.')
      this.connected = true
      this.recovering = false
      await this.updateForeground(generation, true, 'connected', host.name, host.deviceId)
    } catch (error) {
      if (generation === this.generation && !this.recovering) {
        await this.updateForeground(generation, false).catch(() => undefined)
      }
      throw error
    }
  }

  supportsBinaryUpload(): boolean { return this.connected && this.client.supportsBinaryUpload?.() === true }
  supportsPushWake(): boolean { return this.connected && this.client.supportsPushWake?.() === true }
  hasAttentionInbox(): boolean { return this.connected && this.client.hasAttentionInbox?.() === true }
  getAttentionClient() { return this.connected ? this.client.getAttentionClient?.() : undefined }

  /** A file upload must not continue against a replacement Host/carrier. */
  createRpcCaller() {
    const generation = this.generation
    return Object.assign((method:string, params:unknown, signal?:AbortSignal):Promise<unknown> => {
      if (generation !== this.generation || !this.connected) return Promise.reject(new Error('The upload connection was replaced or closed.'))
      return this.client.rpc(method, params, signal)
    }, { openLanWeb: (onFailure: () => void) => {
      if (generation !== this.generation || !this.connected) throw new Error('Connection replaced.')
      return this.client.openLanWeb(onFailure)
    }, supportsBinaryUpload: this.supportsBinaryUpload(),
    supportsDshWeb: this.connected && this.client.supportsDshWeb(),
    supportsDshWebService: this.connected && this.client.supportsDshWebService(),
    supportsDshWebTunnel: this.connected && this.client.supportsDshWebTunnel() })
  }

  async refreshBackends(): Promise<void> { await this.client.refreshBackends() }
  rpc<T = unknown>(method: string, params: unknown, signal?: AbortSignal): Promise<T> {
    return this.client.rpc<T>(method, params, signal)
  }
  configureHistory(compact: boolean) { return this.client.configureHistory(compact) }
  get agentsOnly() { return this.connected && this.client.agentsOnly === true }
  requireProxy() { return this.client.requireProxy() }
  readSessionImageAttachment(sessionId: string, attachment: Record<string, unknown>, signal: AbortSignal) {
    return this.client.readSessionImageAttachment(sessionId, attachment, signal)
  }
  requireBotClient() { return this.client.requireBotClient() }
  requireGrindClient() { return this.client.requireGrindClient() }
  requireCodex() { return this.client.requireCodex() }
  requireSessionTools(sessionId?: string) { return this.client.requireSessionTools(sessionId) }
  hasSessionEvents() { return typeof this.client.hasSessionEvents === 'function' ? this.client.hasSessionEvents() : false }
  hasWorkspaceGit() { return typeof this.client.hasWorkspaceGit === 'function' ? this.client.hasWorkspaceGit() : false }
  hasWorkspaceGitTurns() { return typeof this.client.hasWorkspaceGitTurns === 'function' ? this.client.hasWorkspaceGitTurns() : false }
  hasPluginRoute() { return typeof this.client.hasPluginRoute === 'function' ? this.client.hasPluginRoute() : false }
  hasGrindPlugin() { return typeof this.client.hasGrindPlugin === 'function' ? this.client.hasGrindPlugin() : false }
  getPluginAccess() { return typeof this.client.getPluginAccess === 'function' ? this.client.getPluginAccess() : undefined }
  hasAcpMessageFork() { return typeof this.client.hasAcpMessageFork === 'function' ? this.client.hasAcpMessageFork() : false }
  hasCodex() { return this.client.hasCodex() }
  requireCursor() { return this.client.requireCursor() }
  hasCursor() { return this.client.hasCursor() }
  requireAntigravity() { return this.client.requireAntigravity() }
  hasAntigravity() { return this.client.hasAntigravity() }
  requirePi() { return this.client.requirePi() }
  hasPi() { return this.client.hasPi() }
  requireOpencode() { return this.client.requireOpencode() }
  hasOpencodeArchive() { return this.client.hasOpencodeArchive?.() ?? false }
  hasOpencode() { return this.client.hasOpencode() }
  requireClaude() { return this.client.requireClaude() }
  hasClaude() { return this.client.hasClaude() }
  requireHermes() { return this.client.requireHermes() }
  hasHermes() { return this.client.hasHermes() }
  requireKimi() { return this.client.requireKimi() }
  hasKimi() { return this.client.hasKimi() }
  requireCopilot() { return this.client.requireCopilot() }
  hasCopilot() { return this.client.hasCopilot() }
  acpBackendIds() { return this.client.acpBackendIds?.() ?? [] }
  customAcpBackends() { return this.client.customAcpBackends?.() ?? [] }
  hasAcpBackend(backend: string) { return this.client.hasAcpBackend?.(backend) ?? false }
  requireAcpBackend(backend: string) { return this.client.requireAcpBackend(backend) }
  getStats() { return this.client.getStats() }
  getInitialNetworkDetails() { return this.client.getInitialNetworkDetails?.() }
  getNetworkDetails() { return this.client.getNetworkDetails() }
  checkHealth(timeoutMs?: number, options?: Parameters<AndroidRemoteConnection['checkHealth']>[1]) { return this.client.checkHealth(timeoutMs, options) }

  async close(options: { preserveRecovery?: boolean } = {}): Promise<void> {
    const generation = ++this.generation
    this.connected = false
    this.recovering = options.preserveRecovery === true && this.foreground
    try {
      await this.client.close()
    } finally {
      await this.updateForeground(generation, this.recovering, 'reconnecting')
    }
  }

  /** The bounded retry owner releases the existing service after its final failure. */
  async stopRecovery(): Promise<void> {
    if (!this.recovering || this.connected) return
    this.recovering = false
    await this.updateForeground(this.generation, false)
  }

  private updateForeground(generation: number, active: boolean, status: 'connecting' | 'connected' | 'reconnecting' = 'connecting', hostName = '', hostId = ''): Promise<void> {
    // A native start/permission prompt is asynchronous. Serialize it with stop
    // and fence retired connection callbacks before touching the shared service.
    const task = this.foregroundTail.then(async () => {
      if (generation !== this.generation) return
      if (active !== this.foreground) {
        if (active) await foregroundService.start()
        else await foregroundService.stop()
        this.foreground = active
      }
      if (active) await foregroundService.setStatus(status, hostName, hostId)
    })
    this.foregroundTail = task.catch(() => undefined)
    return task
  }
}

