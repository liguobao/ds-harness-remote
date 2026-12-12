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
  private readonly credentialEpochs = new Map<string, number>()
  private readonly persistenceLocks = new Map<string, Promise<void>>()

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
    const originalKey = this.credentialKey(baseUrl, identity.deviceId)
    const keys = registeredIdentity.deviceId !== identity.deviceId
      ? [originalKey, this.credentialKey(baseUrl, registeredIdentity.deviceId)]
      : [originalKey]
    await this.withPersistenceLocks(keys, async () => {
      for (const key of keys) {
        this.inFlight.delete(key)
      }
      await this.persistence.save(credentials)
      for (const key of keys) {
        this.bumpCredentialEpoch(key)
      }
    })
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

  private credentialEpoch(key: string): number {
    return this.credentialEpochs.get(key) ?? 0
  }

  private bumpCredentialEpoch(key: string): number {
    const next = this.credentialEpoch(key) + 1
    this.credentialEpochs.set(key, next)
    return next
  }

  private async withPersistenceLocks<T>(keys: readonly string[], task: () => Promise<T>): Promise<T> {
    const uniqueSortedKeys = [...new Set(keys)].sort()
    const releases: Array<{ key: string; tail: Promise<void>; release: () => void }> = []
    const waitList: Promise<void>[] = []

    for (const key of uniqueSortedKeys) {
      const previous = this.persistenceLocks.get(key) ?? Promise.resolve()
      let release!: () => void
      const current = new Promise<void>(resolve => {
        release = resolve
      })
      const tail = previous.then(() => current)
      this.persistenceLocks.set(key, tail)
      waitList.push(previous)
      releases.push({ key, tail, release })
    }

    await Promise.all(waitList)
    try {
      return await task()
    } finally {
      for (const { key, tail, release } of releases) {
        release()
        if (this.persistenceLocks.get(key) === tail) {
          this.persistenceLocks.delete(key)
        }
      }
    }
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
    const key = this.credentialKey(baseUrl, identity.deviceId)
    const { credentials: loaded, epochBeforeRefresh } = await this.withPersistenceLocks([key], async () => ({
      credentials: await this.persistence.load(baseUrl, identity.deviceId),
      epochBeforeRefresh: this.credentialEpoch(key),
    }))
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
      credentials = await this.withPersistenceLocks([key], async () => {
        if (this.credentialEpoch(key) !== epochBeforeRefresh) {
          const fresh = await this.persistence.load(baseUrl, identity.deviceId)
          return fresh ?? refreshed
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
