import type { ClientConnection } from './client-connection.js'
import type { HostAuthorizationControl, RemoteDeviceView } from './client-runtime-contract.js'
import { ClientModeError, HOST_AUTHORIZATION_ERRORS } from './client-runtime-contract.js'
import type { ResolvedConfig } from './config.js'
import type { HostIdentity, IdentityStore } from './identity-store.js'
import type { SafeLogger } from './logging.js'
import { safeErrorCode } from './safe-error.js'
import type { AccountVerification, ClientServerApi, OAuthProvider } from './server-api.js'

const DEVICE_DISCOVERY_CONCURRENCY = 8

/** Collaborates with one ClientModeRuntime; manages client identity, account/QR auth, Host enrollment, and device discovery. */
export interface ClientAuthEnrollmentContext {
  readonly config: ResolvedConfig
  readonly identities: IdentityStore
  readonly server: ClientServerApi
  readonly logger: SafeLogger
  readonly host: HostAuthorizationControl | undefined
  readonly connection: ClientConnection
  readonly isStarted: () => boolean
  readonly isClosed: () => boolean
  readonly remoteLifetimeSignal: () => AbortSignal
  readonly status: () => Record<string, unknown>
  readonly resetGatewayStates: () => void
  readonly beginAuthorizationClear: () => Promise<PromiseSettledResult<void>[]>
}

export class ClientAuthEnrollment {
  identity?: HostIdentity
  private identityLoadFlight?: Promise<HostIdentity>
  private defaultHostAuthorization?: Promise<void>
  private clientAuthorizationEpoch = 0
  clientAuthRequired = false

  constructor(private readonly context: ClientAuthEnrollmentContext) {}

  noteClientAuthFailure(error: unknown): void {
    if (error instanceof Error && 'code' in error && typeof error.code === 'string'
      && (error.code === 'AUTH_REQUIRED' || HOST_AUTHORIZATION_ERRORS.has(error.code))) {
      this.clientAuthRequired = true
    }
  }

  clearClientAuthRequired(): void {
    this.clientAuthRequired = false
  }

  invalidateHostEnrollment(): void {
    this.clientAuthorizationEpoch++
    this.defaultHostAuthorization = undefined
  }

  authorizeHostByDefault(): Promise<void> {
    if (this.defaultHostAuthorization) return this.defaultHostAuthorization
    const pending = this.ensureHostAuthorization().finally(() => {
      if (this.defaultHostAuthorization === pending) this.defaultHostAuthorization = undefined
    })
    this.defaultHostAuthorization = pending
    return pending
  }

  async syncIdentityIfStarted(options?: { reload?: boolean }): Promise<void> {
    if (!this.context.isStarted() || this.context.isClosed() || this.context.host?.hostStatus().pairingHostOnly) return
    if (options?.reload) {
      this.invalidateHostEnrollment()
      this.context.server.resetCachedCredentials?.()
      this.context.resetGatewayStates()
      this.clientAuthRequired = false
    }
    await this.ensureIdentity(options)
  }

  async ensureIdentity(options?: { reload?: boolean }): Promise<HostIdentity> {
    if (this.context.host?.hostStatus().pairingHostOnly) {
      throw new ClientModeError('DEVICE_SCOPE_REQUIRED', 'This Host only accepts incoming Remote connections.')
    }
    if (!options?.reload && this.identityLoadFlight === undefined && this.identity !== undefined) return this.identity
    if (!this.context.isStarted() || this.context.isClosed()) {
      throw new ClientModeError('IDENTITY_INVALID', 'The client identity is not ready.')
    }
    if (!options?.reload && this.identityLoadFlight !== undefined) return this.identityLoadFlight
    const previous = this.identityLoadFlight
    const flight = (async () => {
      if (previous !== undefined) await previous.catch(() => undefined)
      this.assertIdentityLoadAllowed()
      const identity = await this.context.identities.loadOrCreate(this.context.config.deviceName)
      this.assertIdentityLoadAllowed()
      this.identity = identity
      this.context.server.bindIdentity(identity)
      return identity
    })()
    this.identityLoadFlight = flight
    try {
      return await flight
    } finally {
      if (this.identityLoadFlight === flight) this.identityLoadFlight = undefined
    }
  }

  requireIdentity(): HostIdentity {
    if (this.context.host?.hostStatus().pairingHostOnly) {
      throw new ClientModeError('DEVICE_SCOPE_REQUIRED', 'This Host only accepts incoming Remote connections.')
    }
    if (this.identity === undefined) {
      throw new ClientModeError('IDENTITY_INVALID', 'The client identity is not ready.')
    }
    return this.identity
  }

  async acceptAgentShareInvite(code: string, signal?: AbortSignal) {
    this.assertHostAuthorizationForDeviceDiscovery()
    await this.ensureIdentity()
    return this.context.server.acceptAgentShareInvite(code, signal)
  }

  async receivedAgentShares(signal?: AbortSignal) {
    this.assertHostAuthorizationForDeviceDiscovery()
    await this.ensureIdentity()
    return this.context.server.agentShares(signal)
  }

  /**
   * Current display name of one device, as the Remote UI shows it.
   *
   * Connected peers are answered from the host status without a network round
   * trip; otherwise the device directory is asked once. Returns `undefined`
   * rather than a placeholder so the caller keeps its own fallback — a wrong
   * name is worse than a cached one.
   */
  async deviceName(deviceId: string): Promise<string | undefined> {
    const connected = this.context.host?.hostStatus().connectedClients?.find(peer => peer.deviceId === deviceId)
    if (connected?.name !== undefined && connected.name.trim() !== '') return connected.name
    try {
      const devices = await this.devices(undefined, false)
      const match = devices.find(device => device.deviceId === deviceId)
      return match?.name !== undefined && match.name.trim() !== '' ? match.name : undefined
    } catch {
      // Discovery can be disabled or the Server unreachable; the caller falls
      // back to the name cached in the borrow policy.
      return undefined
    }
  }

  async devices(signal?: AbortSignal, includeShares = true): Promise<RemoteDeviceView[]> {
    const lifetimeSignal = this.context.remoteLifetimeSignal()
    const activeSignal = signal === undefined ? lifetimeSignal : AbortSignal.any([signal, lifetimeSignal])
    activeSignal.throwIfAborted()
    if (this.context.isClosed()) throw new ClientModeError('CANCELLED', 'The Remote runtime is closed.')
    this.assertHostAuthorizationForDeviceDiscovery()
    await this.ensureIdentity()
    const devices: RemoteDeviceView[] = []
    for await (const page of this.context.server.devicePages(activeSignal)) {
      const remoteDevices = page.filter(device => device.deviceId !== this.context.host?.hostStatus().deviceId)
      const resolved: RemoteDeviceView[] = new Array(remoteDevices.length)
      let next = 0
      let failed = false
      // Bound authorization/presence fan-out even when an older Server ignores
      // pagination. Finish this page before fetching the next one.
      const workerCount = Math.min(DEVICE_DISCOVERY_CONCURRENCY, remoteDevices.length)
      const workers = await Promise.allSettled(Array.from({ length: workerCount }, async () => {
        try {
          while (!failed && next < remoteDevices.length) {
            activeSignal.throwIfAborted()
            this.assertHostAuthorizationForDeviceDiscovery()
            const index = next++
            const device = remoteDevices[index]!
            await this.context.connection.authorizeHostPeer(device, activeSignal)
            const presence = await this.context.server.presenceFor(device.deviceId, activeSignal).catch(() => ({ online: false }))
            activeSignal.throwIfAborted()
            this.assertHostAuthorizationForDeviceDiscovery()
            resolved[index] = { ...device, ...presence }
          }
        } catch (error) { failed = true; throw error }
      }))
      activeSignal.throwIfAborted()
      this.assertHostAuthorizationForDeviceDiscovery()
      const failure = workers.find(result => result.status === 'rejected')
      if (failure?.status === 'rejected') throw failure.reason
      devices.push(...resolved)
    }
    activeSignal.throwIfAborted()
    this.assertHostAuthorizationForDeviceDiscovery()
    if (includeShares) {
      await this.appendSharedDevices(devices, activeSignal)
    }
    return devices
  }

  /**
   * Device discovery is exposed through the local app control route. When this
   * installation also runs a Host, keep that route closed after the Host's
   * Server credential has become terminally invalid. The Client credential can
   * remain usable for a short time after a revoke, so checking only
   * `ClientServerApi.listDevices()` would otherwise leak the device directory
   * from a Host that the user has already been told to re-authorize.
   */
  assertHostAuthorizationForDeviceDiscovery(): void {
    const status = this.context.host?.hostStatus()
    if (status?.pairingHostOnly) {
      throw new ClientModeError('DEVICE_SCOPE_REQUIRED', 'This Host only accepts incoming Remote connections.')
    }
    if (status === undefined || status.error === undefined || !HOST_AUTHORIZATION_ERRORS.has(status.error)) return
    const message = status.error === 'DEVICE_REVOKED'
      ? 'The local Host was revoked on the Server. Sign out and authorize this Host again.'
      : 'The local Host authorization is no longer valid. Sign out and authorize this Host again.'
    throw new ClientModeError(status.error, message)
  }

  async authorizeClientWithAccount(email: string, password: string, verification?: AccountVerification): Promise<unknown> {
    const authorization = await this.context.server.authorizeWithAccount(await this.ensureIdentity(), email, password, async authorizationReset => {
      this.identity = await this.context.identities.reset(this.context.config.deviceName, { authorizationReset })
      return this.identity
    }, verification)
    this.invalidateHostEnrollment()
    await this.authorizeHostByDefault()
    this.clientAuthRequired = false
    this.context.logger.info('Client account authorized')
    return authorization
  }

  async startClientOAuthQrLogin(provider: OAuthProvider): Promise<unknown> {
    return this.context.server.startOAuthQrLogin(provider)
  }

  async pollClientOAuthQrLogin(qrId: string): Promise<unknown> {
    let result: Awaited<ReturnType<ClientServerApi['pollOAuthQrLogin']>>
    try {
      result = await this.context.server.pollOAuthQrLogin(await this.ensureIdentity(), qrId, async authorizationReset => {
        this.identity = await this.context.identities.reset(this.context.config.deviceName, { authorizationReset })
        this.context.server.bindIdentity(this.identity)
        this.context.logger.info('Rotated revoked Client identity before QR authorization retry')
        return this.identity
      })
    } catch (error) {
      this.context.logger.warn('Client QR login failed', { code: safeErrorCode(error) })
      throw error
    }
    if (result.status === 'complete') {
      this.context.logger.info('Client account authorized with QR login')
      this.invalidateHostEnrollment()
      this.clientAuthRequired = false
      await this.authorizeHostByDefault()
    }
    return result
  }

  async clearClientAuthorization(): Promise<void> {
    this.invalidateHostEnrollment()
    const cleanup = this.context.beginAuthorizationClear()
    if (this.identity === undefined) {
      const [cleanupResults] = await Promise.all([cleanup, this.context.server.clearAuthorization()])
      if (this.context.isStarted() && !this.context.isClosed() && !this.context.host?.hostStatus().pairingHostOnly) {
        await this.ensureIdentity()
      }
      const cleanupFailure = cleanupResults.find(result => result.status === 'rejected')
      if (cleanupFailure?.status === 'rejected') throw cleanupFailure.reason
      return
    }
    const [cleanupResults, revokeResults] = await Promise.all([
      cleanup,
      Promise.allSettled([this.context.server.revokeCurrentDevice()]),
    ])
    // A Host-only installation never creates a Client identity on logout.
    if (this.context.host?.hostStatus().pairingHostOnly) {
      this.identity = undefined
    } else {
      this.identity = await this.context.identities.reset(this.context.config.deviceName)
      this.context.server.bindIdentity(this.identity)
    }
    const cleanupFailure = cleanupResults.find(result => result.status === 'rejected')
    if (cleanupFailure?.status === 'rejected') throw cleanupFailure.reason
    const revokeFailure = revokeResults.find(result => result.status === 'rejected')
    if (revokeFailure?.status === 'rejected') throw revokeFailure.reason
  }

  async setHostAuthorization(enabled: boolean): Promise<unknown> {
    if (this.context.host === undefined) {
      throw new ClientModeError('METHOD_NOT_ALLOWED', 'This plugin is not running as a Host.')
    }
    if (!enabled) {
      await this.context.host.clearHostAuthorization()
      return this.context.status()
    }
    await this.enrollLocalHost(this.context.host, this.context.host.hostStatus().deviceId, false)
    return this.context.status()
  }

  private assertIdentityLoadAllowed(): void {
    if (this.context.host?.hostStatus().pairingHostOnly) {
      throw new ClientModeError('DEVICE_SCOPE_REQUIRED', 'This Host only accepts incoming Remote connections.')
    }
    if (!this.context.isStarted() || this.context.isClosed()) {
      throw new ClientModeError('IDENTITY_INVALID', 'The client identity is not ready.')
    }
  }

  private async appendSharedDevices(devices: RemoteDeviceView[], signal: AbortSignal): Promise<void> {
    // Older Servers lack this optional directory. Never lose ordinary peers.
    const grants = await this.receivedAgentShares(signal).catch(() => [])
    const known = new Set(devices.map(device => device.deviceId))
    for (const grant of grants) {
      signal.throwIfAborted()
      if (known.has(grant.hostDeviceId)) continue
      known.add(grant.hostDeviceId)
      const online = await this.context.server.discoverShareGateway(grant, signal).then(() => true, () => false)
      devices.push({
        deviceId: grant.hostDeviceId,
        name: grant.hostName,
        platform: 'unknown',
        authorization: 'agent-share',
        grantId: grant.grantId,
        expiresAt: grant.expiresAt,
        online,
      })
    }
    signal.throwIfAborted()
    this.assertHostAuthorizationForDeviceDiscovery()
  }

  private async ensureHostAuthorization(): Promise<void> {
    const epoch = this.clientAuthorizationEpoch
    try {
      if (this.context.host === undefined) return
      if (this.context.config.hostControl?.enabled === false) return
      const status = this.context.host.hostStatus()
      if (status.pairingHostOnly) return
      if (!status.accountRequired) {
        if (this.context.host.hasUsableStoredAuthorization) {
          if (await this.context.host.hasUsableStoredAuthorization()) return
        } else if (status.authorized || await this.context.host.hasStoredAuthorization?.()) return
      }
      if (epoch === this.clientAuthorizationEpoch) {
        await this.enrollLocalHost(this.context.host, status.deviceId, true)
      }
    } catch (error) {
      this.context.logger.warn('automatic Host authorization failed', { code: safeErrorCode(error) })
    }
  }

  private async enrollLocalHost(host: HostAuthorizationControl, hostId: string | undefined, automatic: boolean): Promise<void> {
    const epoch = this.clientAuthorizationEpoch
    const client = await this.ensureIdentity()
    let credentials = await this.context.server.authenticate(client)
    const assertCurrent = (): void => {
      const status = host.hostStatus()
      if (epoch !== this.clientAuthorizationEpoch || this.context.isClosed() || this.identity?.deviceId !== client.deviceId
        || status.deviceId !== hostId || status.pairingHostOnly
        || (automatic && this.context.config.hostControl?.enabled === false)) {
        throw new ClientModeError('CONNECTION_CLOSED', 'Local authorization changed while enabling the Host.')
      }
    }
    assertCurrent()
    await host.authorizeHostAsOwned(credentials.accessToken, credentials.account, {
      assertCurrent: async () => {
        await this.context.server.requireCurrentAuthorization(credentials)
        assertCurrent()
      },
      refresh: async () => {
        assertCurrent()
        const next = await this.context.server.refreshCredentials(credentials.accessToken)
        assertCurrent()
        if (next.account !== credentials.account || next.deviceId !== credentials.deviceId) {
          throw new ClientModeError('CONNECTION_CLOSED', 'The authorizing Client changed.')
        }
        credentials = next
        return next.accessToken
      },
    })
  }
}
