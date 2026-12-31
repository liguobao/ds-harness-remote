import { connectionLog } from './connection-log'
import type { DeviceCredentials, DeviceIdentity } from '../types'
import { AccountRequiredError, RemoteApiError } from '../lib/errors'
import type { RemoteServerApi } from './api'

export { AccountRequiredError } from '../lib/errors'

type TokenPair = Pick<DeviceCredentials, 'accessToken' | 'accessTokenExpiresAt' | 'refreshToken' | 'refreshTokenExpiresAt'>

export interface AuthenticatedServer {
  api: RemoteServerApi
  credentials: DeviceCredentials
}

export interface CredentialPersistence {
  load(serverUrl: string, deviceId: string): Promise<DeviceCredentials | undefined>
  save(credentials: DeviceCredentials): Promise<void>
}

export type ApiFactory = (baseUrl: string, accessToken?: string) => RemoteServerApi

export class ServerSessionManager {
  private readonly inFlight = new Map<string, Promise<AuthenticatedServer>>()
  private readonly loginInFlight = new Map<string, Promise<AuthenticatedServer>>()
  // SecureStore has one active credential slot across all servers and devices.
  // Only network requests are scoped by server/device. Serialize slot changes
  // with reads and invalidate old refreshes even when the new identity differs.
  private credentialEpoch = 0
  private persistenceTail: Promise<void> = Promise.resolve()

  constructor(
    private readonly persistence: CredentialPersistence,
    private readonly apiFactory: ApiFactory,
  ) {}

  /**
   * Log in with the account password and register (or restore) this Android
   * device under the account. The account token is used only for this HTTPS
   * registration and never persisted; the device token pair is stored instead.
   */
  async authenticateWithAccount(
    baseUrl: string,
    identity: DeviceIdentity,
    email: string,
    password: string,
  ): Promise<AuthenticatedServer> {
    const key = this.credentialKey(baseUrl, identity.deviceId)
    const pending = this.loginInFlight.get(key)
    if (pending !== undefined) return pending

    const created = this.authenticateWithAccountOnce(baseUrl, identity, email, password).finally(() => {
      if (this.loginInFlight.get(key) === created) this.loginInFlight.delete(key)
    })
    this.loginInFlight.set(key, created)
    return created
  }

  /**
   * Register this phone under a short-lived account token. The account
   * token is used only for HTTPS registration and never persisted.
   */
  async registerWithAccountToken(
    baseUrl: string,
    identity: DeviceIdentity,
    accountToken: string,
    account: string,
    recoverIdentity?: () => Promise<DeviceIdentity>,
  ): Promise<AuthenticatedServer> {
    const publicApi = this.apiFactory(baseUrl)
    let registeredIdentity = identity
    let tokens: TokenPair
    try {
      tokens = await publicApi.registerDevice(identity, accountToken)
    } catch (error) {
      if (recoverIdentity === undefined || !(error instanceof RemoteApiError) || error.retryable
        || (error.code !== 'DEVICE_OWNERSHIP_REQUIRED' && error.code !== 'DEVICE_REVOKED')) throw error
      // A fresh account login can enroll a new device after the Server
      // explicitly rejects the old one. Its registration stays untouched.
      registeredIdentity = await recoverIdentity()
      tokens = await publicApi.registerDevice(registeredIdentity, accountToken)
    }
    const credentials: DeviceCredentials = {
      serverUrl: baseUrl,
      deviceId: registeredIdentity.deviceId,
      authorizationMethod: 'account',
      account,
      ...tokens,
    }
    await this.replaceCredentials(() => this.persistence.save(credentials))
    return {
      api: this.apiFactory(baseUrl, credentials.accessToken),
      credentials,
    }
  }

  /**
   * Register this Android device under an account web session token delivered
   * by Zhihu OAuth (dshremote://oauth?token=...). The web token is used only
   * for the device registration and never persisted.
   */
  async authenticateWithOAuthToken(
    baseUrl: string,
    identity: DeviceIdentity,
    webToken: string,
  ): Promise<AuthenticatedServer> {
    const publicApi = this.apiFactory(baseUrl)
    const profile = await publicApi.accountMe(webToken)
    return this.registerWithAccountToken(baseUrl, identity, webToken, profile.account)
  }

  authenticate(baseUrl: string, identity: DeviceIdentity): Promise<AuthenticatedServer> {
    const key = this.credentialKey(baseUrl, identity.deviceId)
    const pending = this.inFlight.get(key)
    if (pending !== undefined) return pending

    const created = this.authenticateOnce(baseUrl, identity).finally(() => {
      if (this.inFlight.get(key) === created) this.inFlight.delete(key)
    })
    this.inFlight.set(key, created)
    return created
  }

  private credentialKey(baseUrl: string, deviceId: string): string {
    return `${baseUrl}\0${deviceId}`
  }

  private withPersistenceLock<T>(task: () => Promise<T>): Promise<T> {
    const next = this.persistenceTail.then(task)
    this.persistenceTail = next.then(() => undefined, () => undefined)
    return next
  }

  private replaceCredentials(write: () => Promise<void>): Promise<void> {
    this.inFlight.clear()
    return this.withPersistenceLock(async () => {
      await write()
      this.credentialEpoch++
    })
  }

  clearCredentials(clear: () => Promise<void>): Promise<void> {
    return this.replaceCredentials(clear)
  }

  /**
   * Drop in-flight refreshes and bump the credential epoch without deleting any
   * persisted credentials (used when switching between isolated server profiles).
   */
  invalidateSession(): Promise<void> {
    this.inFlight.clear()
    return this.withPersistenceLock(async () => {
      this.credentialEpoch++
    })
  }

  private async authenticateWithAccountOnce(
    baseUrl: string,
    identity: DeviceIdentity,
    email: string,
    password: string,
  ): Promise<AuthenticatedServer> {
    const publicApi = this.apiFactory(baseUrl)
    const login = await publicApi.loginAccount(email, password)
    return this.registerWithAccountToken(baseUrl, identity, login.token, login.account)
  }

  private async authenticateOnce(baseUrl: string, identity: DeviceIdentity): Promise<AuthenticatedServer> {
    const startedAt = Date.now()
    const { credentials: loaded, epochBeforeRefresh } = await this.withPersistenceLock(async () => ({
      credentials: await this.persistence.load(baseUrl, identity.deviceId),
      epochBeforeRefresh: this.credentialEpoch,
    }))
    connectionLog('devices', { credentialLoadMs: Date.now() - startedAt })
    let credentials = loaded
    const now = Date.now()
    if (credentials === undefined || credentials.accessTokenExpiresAt <= now + 30_000) {
      const publicApi = this.apiFactory(baseUrl)
      let tokens: TokenPair
      if (credentials !== undefined && credentials.refreshTokenExpiresAt > now + 30_000) {
        tokens = await publicApi.refreshToken(identity.deviceId, credentials.refreshToken)
      } else {
        // No valid device credential: the user must log in again.
        throw new AccountRequiredError('The phone must be authorized for this server again.')
      }
      const refreshed: DeviceCredentials = {
        ...credentials,
        ...tokens,
      }
      credentials = await this.withPersistenceLock(async () => {
        if (this.credentialEpoch !== epochBeforeRefresh) {
          const fresh = await this.persistence.load(baseUrl, identity.deviceId)
          if (!fresh) throw Object.assign(new Error('Device session changed.'), { name: 'AbortError' })
          return fresh
        }
        await this.persistence.save(refreshed)
        return refreshed
      })
    }
    return {
      api: this.apiFactory(baseUrl, credentials.accessToken),
      credentials,
    }
  }
}
