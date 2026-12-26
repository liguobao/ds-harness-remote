import { z } from 'zod'
import { AccountTwoFactorRequired } from './account-two-factor-required.js'
import type { PairingAuthorization, PairingCredentials } from './pairing-contract.js'
import { platform } from 'node:os'
import { fromBase64Url, toBase64Url } from '@ds-harness-remote/crypto'
import { GATEWAY_CACHE_MS, deviceTokenPairSchema, parseRtcIceServer, parseGatewayRoute, type GatewayRoute, type DeviceTokenPair as TokenPair } from '@ds-harness-remote/protocol'
import type { RtcIceServer } from '@ds-harness-remote/webrtc'
import type { HostIdentity } from './identity-store.js'
import {
  AuthorizationChangedError, sameCredentialSnapshot, ServerCredentialsBusyError, ServerCredentialsLockDirectoryError,
  ServerCredentialsLockUnsupportedError, type AuthorizationReset, type CredentialLookupFailure, type ServerCredentialStore, type ServerCredentials,
} from './server-credentials.js'
import { uuidV7 } from './ids.js'
import { normalizeServerUrl } from './config.js'
import { SafeCodedError } from './safe-error.js'
import { PLUGIN_VERSION } from './version.js'

interface ErrorEnvelope {
  error: { code: string; message: string; retryable: boolean }
}

interface WebLoginResponse {
  token: string
  expiresAt: number
  account: string
  profile: unknown
  isAdmin: boolean
}

export interface OAuthQrSession {
  qrId: string
  scanUrl: string
  expiresIn: number
}

/** Server-owned opaque provider ID; new integrations need no plugin release. */
export type OAuthProvider = string

export interface OAuthProviderInfo {
  id: OAuthProvider
  displayName: string
  startUrl: string
  qrStartUrl?: string | null
  devicePairing?: true
}

export type OAuthQrPollResult =
  | { status: 'pending' | 'expired' }
  | { status: 'complete'; authorization: DeviceAuthorization }

export interface ReauthorizationSnapshot {
  generation: string | undefined
}

export interface DeviceAuthorization {
  method: 'account' | 'host_registration_code' | 'owned_device' | 'device_pairing'
  account?: string
  expiresAt?: number
  isAdmin?: boolean
}

export type FetchImplementation = typeof fetch

const TERMINAL_CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u

const agentShareGrant = z.object({
  grantId: z.string().min(1).max(256),
  hostDeviceId: z.string().min(1),
  hostName: z.string(),
  hostIdentityKey: z.string().refine(isIdentityKey),
  clientDeviceId: z.string().min(1),
  clientName: z.string(),
  createdAt: z.number().int().positive(),
  expiresAt: z.number().int().positive(),
})
export type AgentShareGrant = z.infer<typeof agentShareGrant>

export interface ServerHostDevice {
  deviceId: string
  name: string
  platform: string
  membershipId: string
  online?: boolean
  lastSeenAt?: number
  clientVersion?: string
  harnessVersion?: string
}

export interface AuthorizedPeerDevice extends ServerHostDevice {
  role: 'host' | 'client'
  identityKey: string
}

export interface DshWebRequest {
  clientDeviceId: string
  connectionId: string
  requestId: string
  leaseExpiresAt: number
}

export interface OwnedRoleSource {
  assertCurrent(): Promise<void>
  refresh?(): Promise<string>
}

export class HostServerApi {
  readonly baseUrl: string
  private hostOnly = false
  private identity?: HostIdentity
  private storedPolicyAuthorization?: DeviceAuthorization
  private credentials?: ServerCredentials
  private credentialsPromise?: Promise<ServerCredentials>
  private credentialsEpoch = 0
  // A failed unlink must not put a rejected route back in the next dial.
  private bypassHostGatewayCache = false
  private harnessVersion?: string
  private readonly lifetime = new AbortController()

  constructor(
    serverUrl: string,
    private readonly store: ServerCredentialStore,
    private readonly fetchImplementation: FetchImplementation = fetch,
    private readonly role: 'host' | 'client' = 'host',
    httpServerAllowlist: readonly string[] = [],
  ) {
    this.baseUrl = normalizeServerUrl(serverUrl, httpServerAllowlist)
  }

  bindIdentity(identity: HostIdentity): void {
    if (this.identity !== undefined && this.identity.deviceId !== identity.deviceId) {
      this.resetCachedCredentials()
    }
    this.identity = identity
  }

  resetCachedCredentials(): void {
    this.credentialsEpoch += 1
    this.storedPolicyAuthorization = undefined
    this.credentials = undefined
    this.credentialsPromise = undefined
  }

  setHarnessVersion(version: string | undefined): void { this.harnessVersion = version }

  /** End this runtime's HTTP requests, including authentication and response bodies. */
  close(): void {
    this.resetCachedCredentials()
    this.lifetime.abort(new ServerApiError('CONNECTION_CLOSED', 'The Server API has been closed.', false))
  }

  pairingHostOnly(): boolean { return this.hostOnly }

  async loadStoredPolicy(): Promise<void> {
    const identity = this.requireIdentity()
    const epoch = this.credentialsEpoch
    const policyHostOnly = this.role === 'host' && await this.store.pairingHostOnly()
    const stored = await this.store.load(this.baseUrl, identity.deviceId).catch(error => {
      if (policyHostOnly) return undefined
      throw error
    })
    if (epoch !== this.credentialsEpoch) return
    this.hostOnly = this.role === 'host' && (policyHostOnly || stored?.pairingRestricted === true)
    // The status view is read-only. The first hello obtains its token and save
    // generation together under the refresh lock, even with a warm policy.
    this.storedPolicyAuthorization = stored !== undefined && stored.refreshTokenExpiresAt > Date.now()
      ? { method: stored.authorizationMethod, account: stored.account } : undefined
  }

  async adoptPairing(result: PairingCredentials, authorization?: PairingAuthorization): Promise<void> {
    const identity = this.requireIdentity()
    if (this.role !== 'host' || result.device.role !== 'host' || result.device.deviceId !== identity.deviceId || result.device.identityKey !== identity.publicKey)
      throw new ServerApiError('PAIRING_IDENTITY_INVALID', 'Pairing identity mismatch.', false)
    const epoch = this.credentialsEpoch
    const expected = authorization === undefined ? await this.store.authorizationGeneration() : authorization.generation
    if (result.pairingRestricted && !result.inboundOnly)
      throw new ServerApiError('DEVICE_SCOPE_REQUIRED', 'Paired Host must remain inbound only.', false)
    await this.withRefreshLock(async () => {
      this.assertCredentialsEpoch(epoch)
      await this.store.requireIdentity(identity.deviceId)
      if (authorization && await this.store.pendingPairingId() !== authorization.sessionId) throw new AuthorizationChangedError()
      const existing = await this.store.load(this.baseUrl, identity.deviceId)
      if (existing?.account !== undefined && existing.account !== result.account)
        throw new ServerApiError('PAIRING_ACCOUNT_CONFLICT', 'Pairing cannot replace the current account.', false)
      // A crash can leave the credentials saved but the submission unacknowledged.
      const alreadyAdopted = existing?.authorizationMethod === 'device_pairing' && existing.account === result.account
        && existing.refreshToken === result.tokens.refreshToken && existing.refreshTokenExpiresAt > Date.now()
        && existing.pairingRestricted === result.pairingRestricted && existing.inboundOnly === result.inboundOnly
      if (!alreadyAdopted) {
        await this.store.requireGeneration(expected)
        this.assertCredentialsEpoch(epoch)
        if (result.pairingRestricted) await this.store.restrictPairingHostOnly()
      }
      this.assertCredentialsEpoch(epoch)
      if (existing && alreadyAdopted) {
        this.credentials = existing
      } else {
        await this.saveEnrollmentWhileLocked(epoch, { serverUrl: this.baseUrl, deviceId: identity.deviceId,
          authorizationMethod: 'device_pairing', account: result.account, accountKind: result.accountKind,
          pairingRestricted: result.pairingRestricted, inboundOnly: result.inboundOnly, ...validateTokens(result.tokens) }, true)
      }
      if (result.pairingRestricted) this.hostOnly = true
    })
    this.assertCredentialsEpoch(epoch)
  }

  currentAuthorization(): DeviceAuthorization | undefined {
    if (this.credentials === undefined) return this.storedPolicyAuthorization
    return {
      method: this.credentials.authorizationMethod,
      ...(this.credentials.account === undefined ? {} : { account: this.credentials.account }),
    }
  }

  /** Check the persisted device credential without issuing or refreshing one. */
  async hasStoredAuthorization(): Promise<boolean> {
    const identity = this.requireIdentity()
    return await this.store.load(this.baseUrl, identity.deviceId) !== undefined
  }

  async hasUsableStoredAuthorization(): Promise<boolean> {
    const stored = await this.store.load(this.baseUrl, this.requireIdentity().deviceId)
    return stored !== undefined && stored.refreshTokenExpiresAt > Date.now()
  }

  /** Revision of the local credential slot; changes when another process saves credentials. */
  async storedAuthorizationRevision(): Promise<string | undefined> {
    return await this.store.authorizationGeneration()
  }

  async requireCurrentAuthorization(expected: ServerCredentials): Promise<void> {
    const current = await this.store.load(this.baseUrl, expected.deviceId)
    if (this.identity?.deviceId !== expected.deviceId || !sameCredentialSnapshot(current, expected)) {
      throw new ServerApiError('CONNECTION_CLOSED', 'The authorizing device credentials changed.', false)
    }
  }

  async clearAuthorization(): Promise<void>
  async clearAuthorization(revoked: ServerCredentials): Promise<boolean>
  async clearAuthorization(revoked?: ServerCredentials): Promise<boolean | void> {
    if (revoked !== undefined) {
      return this.withRefreshLock(async () => {
        const stored = await this.store.load(this.baseUrl, revoked.deviceId)
        const current = sameCredentialSnapshot(stored, revoked)
        if (stored !== undefined && !current) {
          if (sameCredentialSnapshot(this.credentials, revoked)) this.credentials = undefined
          return false
        }
        if (current) await this.store.clearWhileLocked()
        if (sameCredentialSnapshot(this.credentials, revoked) || (current && this.credentials === undefined && this.identity?.deviceId === revoked.deviceId)) {
          this.resetCachedCredentials()
        }
        return true
      })
    }
    this.resetCachedCredentials()
    await this.withRefreshLock(async () => {
      await this.store.clearWhileLocked()
      this.resetCachedCredentials()
    })
  }

  async revokeCurrentDevice(): Promise<void> {
    const identity = this.requireIdentity()
    if (await this.store.load(this.baseUrl, identity.deviceId) === undefined) {
      await this.clearAuthorization()
      return
    }
    try {
      await this.request<unknown>('/api/v1/devices/self', { method: 'DELETE' })
    } finally {
      await this.clearAuthorization()
    }
  }

  async authorizeWithAccount(
    identity: HostIdentity,
    email: string,
    password: string,
    recoverIdentity?: (reset: AuthorizationReset) => Promise<HostIdentity>,
    verification?: AccountVerification,
  ): Promise<DeviceAuthorization> {
    this.bindIdentity(identity)
    const epoch = this.credentialsEpoch
    const generation = await this.store.authorizationGeneration()
    const login = await this.accountLogin(email, password, verification)
    const authorization = {
      accountToken: login.token,
      account: login.account,
      authorizationMethod: 'account' as const,
    }
    try {
      await this.register(identity, authorization, epoch, generation)
    } catch (error) {
      // A Server-side device removal revokes the old identity permanently.
      // Account login is the explicit re-authorization boundary, so callers
      // may rotate the local identity and retry without requiring a separate
      // settings logout first.
      if (!(error instanceof ServerApiError) || error.code !== 'DEVICE_REVOKED' || recoverIdentity === undefined) throw error
      const replacement = await this.recoverRevokedIdentity(recoverIdentity, epoch, generation)
      await this.register(replacement.identity, authorization, replacement.epoch, replacement.generation)
    }
    return {
      method: 'account',
      account: login.account,
      expiresAt: login.expiresAt,
      isAdmin: login.isAdmin,
    }
  }

  /**
   * Renew device credentials for the exact existing identity without enrolling
   * a new device or rotating local keys. Unsupported Servers fail closed with
   * REAUTHORIZE_UNSUPPORTED instead of falling back to registration.
   */
  async reauthorizeWithAccount(
    identity: HostIdentity,
    email: string,
    password: string,
    verification?: AccountVerification,
    snapshot?: ReauthorizationSnapshot,
  ): Promise<DeviceAuthorization> {
    this.bindIdentity(identity)
    const epoch = this.credentialsEpoch
    const generation = snapshot === undefined ? await this.store.authorizationGeneration() : snapshot.generation
    const login = await this.accountLogin(email, password, verification)
    await this.reauthorizeAndSave(identity, epoch, generation, login.token, {
      authorizationMethod: 'account',
      account: login.account,
    })
    return {
      method: 'account',
      account: login.account,
      expiresAt: login.expiresAt,
      isAdmin: login.isAdmin,
    }
  }

  private async accountLogin(
    email: string,
    password: string,
    verification?: AccountVerification,
  ): Promise<WebLoginResponse> {
    const account = email.trim()
    if (verification === undefined && (account.length === 0 || password.length === 0)) {
      throw new ServerApiError('INVALID_MESSAGE', 'Email and password are required.', false)
    }
    if (verification !== undefined && verification.serverUrl !== this.baseUrl) {
      throw new ServerApiError('TWO_FACTOR_EXPIRED', 'The Server changed. Sign in again.', false)
    }
    const response = await this.publicRequest<unknown>(verification === undefined ? '/api/v1/auth/login' : '/api/v1/auth/2fa/verify', {
      method: 'POST',
      body: JSON.stringify(verification === undefined
        ? { email: account, password }
        : { challenge: verification.challenge, code: verification.code }),
    })
    if (verification === undefined && isAccountRecord(response) && response.twoFactorRequired === true) {
      if (typeof response.challenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(response.challenge)) {
        throw new ServerApiError('INVALID_MESSAGE', 'The Server returned an invalid two-factor challenge.', false)
      }
      throw new AccountTwoFactorRequired(response.challenge, this.baseUrl)
    }
    return validateWebLogin(response)
  }

  private async reauthorizeAndSave(
    identity: HostIdentity,
    epoch: number,
    generation: string | undefined,
    accountToken: string,
    authorization: Pick<ServerCredentials, 'authorizationMethod' | 'account'>,
  ): Promise<void> {
    await this.withRefreshLock(async () => {
      this.assertCredentialsEpoch(epoch)
      await this.store.requireIdentity(identity.deviceId)
      await this.store.requireGeneration(generation)
      const stored = await this.store.load(this.baseUrl, identity.deviceId)
      if (stored?.pairingRestricted || stored?.inboundOnly || await this.store.pairingHostOnly()) {
        throw new ServerApiError('DEVICE_SCOPE_REQUIRED', 'A restricted device must use its pairing flow.', false)
      }
      this.assertCredentialsEpoch(epoch)
      const tokens = await this.reauthorizeRequest(identity, accountToken)
      await this.saveEnrollmentWhileLocked(epoch, {
        serverUrl: this.baseUrl,
        deviceId: identity.deviceId,
        ...authorization,
        ...validateTokens(tokens),
      })
    })
  }

  private async reauthorizeRequest(identity: HostIdentity, accountToken: string): Promise<TokenPair> {
    try {
      return await this.publicRequest<TokenPair>('/api/v1/devices/reauthorize', {
        method: 'POST',
        redirect: 'error',
        body: JSON.stringify({
          v: 1,
          device: this.deviceDescriptor(identity),
        }),
      }, accountToken)
    } catch (error) {
      if (error instanceof ServerApiError && error.status === 404
        && (error.code !== 'DEVICE_NOT_FOUND' || error.reason === 'invalid_json' || error.reason === 'invalid_error_envelope')) {
        throw new ServerApiError(
          'REAUTHORIZE_UNSUPPORTED',
          'This Server does not support reauthorizing an existing device. No new device was enrolled.',
          false,
          404,
          undefined,
          error.reason,
        )
      }
      throw error
    }
  }

  async oauthProviders(): Promise<OAuthProviderInfo[]> {
    let body: unknown
    try {
      body = await this.publicRequest<unknown>('/api/v1/auth/oauth/providers', { method: 'GET' })
    } catch (error) {
      if (!(error instanceof ServerApiError) || error.status !== 404) throw error
      // Older servers expose only individual status endpoints. Do not hide
      // network errors or malformed discovery responses behind this fallback.
      const legacy = [
        { id: 'zhihu', displayName: 'Zhihu', startUrl: '/api/v1/auth/oauth/start', statusUrl: '/api/v1/auth/oauth/status' },
        { id: 'github', displayName: 'GitHub', startUrl: '/api/v1/auth/oauth/github/start', statusUrl: '/api/v1/auth/oauth/github/status' },
      ]
      const items = await Promise.all(legacy.map(async ({ statusUrl, ...provider }) => {
        try {
          const status = requireRecord(await this.publicRequest<unknown>(statusUrl, { method: 'GET' }), 'OAuth status')
          if (typeof status.configured !== 'boolean') throw invalidOAuthProviders()
          return status.configured ? [{ ...provider, qrStartUrl: `/api/v1/auth/oauth/qr/start?provider=${provider.id}` }] : []
        } catch (reason) {
          if (reason instanceof ServerApiError && reason.status === 404) return []
          throw reason
        }
      }))
      return items.flat()
    }
    const value = requireRecord(body, 'OAuth providers')
    if (!Array.isArray(value.items)) throw invalidOAuthProviders()
    const ids = new Set<string>()
    const providers: OAuthProviderInfo[] = value.items.map(item => {
      const provider = requireRecord(item, 'OAuth provider')
      if (typeof provider.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(provider.id)
        || ids.has(provider.id)
        || typeof provider.displayName !== 'string' || !provider.displayName.trim()
        || provider.displayName.length > 128 || TERMINAL_CONTROL_CHARACTERS.test(provider.displayName)
        || !isOAuthEntryPath(provider.startUrl)
        || (provider.qrStartUrl != null && !isOAuthEntryPath(provider.qrStartUrl))) throw invalidOAuthProviders()
      ids.add(provider.id)
      return { id: provider.id, displayName: provider.displayName, startUrl: provider.startUrl,
        ...(typeof provider.qrStartUrl === 'string' ? { qrStartUrl: provider.qrStartUrl } : {}) }
    })
    const capabilities = value.capabilities
    if (typeof capabilities === 'object' && capabilities !== null
      && (capabilities as Record<string, unknown>).devicePairing === 'dsh-pairing-v1') {
      providers.push({ id: 'dsh-go-pairing-v1', displayName: 'DSH-Go', startUrl: '/api/v1/device-pairing', devicePairing: true })
    }
    return providers
  }

  async startOAuthQrLogin(provider: OAuthProvider = 'zhihu'): Promise<OAuthQrSession> {
    const entry = (await this.oauthProviders()).find(item => item.id === provider)
    if (entry?.qrStartUrl == null) {
      throw new ServerApiError('OAUTH_PROVIDER_UNAVAILABLE', 'This OAuth provider is unavailable for QR login.', false)
    }
    const value = requireRecord(await this.publicRequest<unknown>(entry.qrStartUrl, {
      method: 'POST',
      body: '{}',
    }), 'QR login')
    const scanUrl = normalizeOAuthScanUrl(value.scanUrl, this.baseUrl)
    if (typeof value.qrId !== 'string' || value.qrId.length < 20
      || scanUrl === undefined
      || !Number.isSafeInteger(value.expiresIn)
      || (provider !== 'zhihu' && value.provider !== provider)
      || (value.provider !== undefined && value.provider !== provider)) {
      throw new ServerApiError('INVALID_MESSAGE', 'The Server returned an invalid QR login session.', false)
    }
    return { qrId: value.qrId, scanUrl, expiresIn: value.expiresIn as number }
  }

  async pollOAuthQrLogin(
    identity: HostIdentity,
    qrId: string,
    recoverIdentity?: (reset: AuthorizationReset) => Promise<HostIdentity>,
  ): Promise<OAuthQrPollResult> {
    this.bindIdentity(identity)
    const epoch = this.credentialsEpoch
    const generation = await this.store.authorizationGeneration()
    const result = await this.oauthQrAccount(qrId)
    if (result.status !== 'complete') return { status: result.status }
    const authorization = {
      accountToken: result.accountToken,
      account: result.account,
      authorizationMethod: 'account' as const,
    }
    try {
      await this.register(identity, authorization, epoch, generation)
    } catch (error) {
      if (!(error instanceof ServerApiError) || error.code !== 'DEVICE_REVOKED' || recoverIdentity === undefined) throw error
      const replacement = await this.recoverRevokedIdentity(recoverIdentity, epoch, generation)
      await this.register(replacement.identity, authorization, replacement.epoch, replacement.generation)
    }
    return {
      status: 'complete',
      authorization: { method: 'account', account: result.account, isAdmin: result.isAdmin },
    }
  }

  /** QR account sign-in that only renews the exact existing identity (no enrollment or key rotation). */
  async reauthorizeWithOAuthQr(identity: HostIdentity, qrId: string, snapshot?: ReauthorizationSnapshot): Promise<OAuthQrPollResult> {
    this.bindIdentity(identity)
    const epoch = this.credentialsEpoch
    const generation = snapshot === undefined ? await this.store.authorizationGeneration() : snapshot.generation
    const result = await this.oauthQrAccount(qrId)
    if (result.status !== 'complete') return { status: result.status }
    await this.reauthorizeAndSave(identity, epoch, generation, result.accountToken, {
      authorizationMethod: 'account',
      account: result.account,
    })
    return {
      status: 'complete',
      authorization: { method: 'account', account: result.account, isAdmin: result.isAdmin },
    }
  }

  private async oauthQrAccount(qrId: string): Promise<
    | { status: 'pending' | 'expired' }
    | { status: 'complete'; accountToken: string; account: string; isAdmin: boolean }
  > {
    const value = requireRecord(await this.publicRequest<unknown>(
      `/api/v1/auth/oauth/qr/${encodeURIComponent(qrId)}`,
      { method: 'GET' },
    ), 'QR login status')
    if (value.status === 'pending' || value.status === 'expired') return { status: value.status }
    if (value.status !== 'complete' || typeof value.token !== 'string' || value.token.length < 16) {
      throw new ServerApiError('INVALID_MESSAGE', 'The Server returned an invalid QR login status.', false)
    }
    const account = requireRecord(await this.publicRequest<unknown>(
      '/api/v1/auth/me',
      { method: 'GET' },
      value.token,
    ), 'account profile')
    if (typeof account.account !== 'string' || account.account.length === 0 || typeof account.isAdmin !== 'boolean') {
      throw new ServerApiError('INVALID_MESSAGE', 'The Server returned an invalid account profile.', false)
    }
    return { status: 'complete', accountToken: value.token, account: account.account, isAdmin: account.isAdmin }
  }

  async authorizeHostWithCode(identity: HostIdentity, code: string, options?: { requireMissingCredentials?: boolean }): Promise<DeviceAuthorization> {
    if (this.role !== 'host') {
      throw new ServerApiError('METHOD_NOT_ALLOWED', 'Host registration codes can only authorize a Host device.', false)
    }
    const registrationCode = code.trim().toUpperCase()
    if (registrationCode.length === 0) {
      throw new ServerApiError('INVALID_MESSAGE', 'A Host registration code is required.', false)
    }
    this.bindIdentity(identity)
    const epoch = this.credentialsEpoch
    const generation = options?.requireMissingCredentials
      ? await this.withRefreshLock(async () => {
          this.assertCredentialsEpoch(epoch)
          await this.store.requireIdentity(identity.deviceId)
          await this.store.requireNoCredentials()
          return this.store.authorizationGeneration()
        })
      : await this.store.authorizationGeneration()
    const tokens = await this.publicRequest<TokenPair>('/api/v1/devices/register-with-code', {
      method: 'POST',
      body: JSON.stringify({ v: 1, code: registrationCode, device: this.deviceDescriptor(identity) }),
    })
    await this.saveTokens(identity, epoch, generation, validateTokens(tokens), {
      authorizationMethod: 'host_registration_code',
    })
    return { method: 'host_registration_code' }
  }

  async authorizeOwnedRole(
    identity: HostIdentity,
    authorizingAccessToken: string,
    account?: string,
    source?: OwnedRoleSource,
  ): Promise<DeviceAuthorization> {
    this.bindIdentity(identity)
    const epoch = this.credentialsEpoch
    const generation = await this.store.authorizationGeneration()
    const enroll = (bearer: string) => this.publicRequest<TokenPair>('/api/v1/devices/register-owned-role', {
      method: 'POST',
      body: JSON.stringify({ v: 1, device: this.deviceDescriptor(identity) }),
    }, bearer)
    let tokens: TokenPair
    try {
      tokens = await enroll(authorizingAccessToken)
    } catch (error) {
      if (!source?.refresh || !(error instanceof ServerApiError) || error.status !== 401
        || (error.code !== 'AUTH_INVALID' && error.code !== 'TOKEN_EXPIRED')) throw error
      const bearer = await source.refresh()
      await this.store.requireGeneration(generation)
      await this.store.requireIdentity(identity.deviceId)
      this.assertCredentialsEpoch(epoch)
      tokens = await enroll(bearer)
    }
    await this.saveTokens(identity, epoch, generation, validateTokens(tokens), {
      authorizationMethod: 'owned_device',
      ...(account === undefined ? {} : { account }),
    }, source)
    return {
      method: 'owned_device',
      ...(account === undefined ? {} : { account }),
    }
  }

  async authenticate(identity = this.requireIdentity()): Promise<ServerCredentials> {
    this.bindIdentity(identity)
    if (this.credentials !== undefined && this.credentials.accessTokenExpiresAt > Date.now() + 30_000) {
      return this.credentials
    }
    const epoch = this.credentialsEpoch
    const promise = this.credentialsPromise ?? (() => {
      let created!: Promise<ServerCredentials>
      created = this.loadForRefresh(identity, epoch, 'credential_lookup').finally(() => {
        if (this.credentialsPromise === created) this.credentialsPromise = undefined
      })
      this.credentialsPromise = created
      return created
    })()
    const resolved = await promise
    this.assertCredentialsEpoch(epoch)
    return this.credentials ?? resolved
  }

  async refreshCredentials(rejectedAccessToken = this.credentials?.accessToken): Promise<ServerCredentials> {
    const identity = this.requireIdentity()
    const epoch = this.credentialsEpoch
    const refreshed = await this.loadForRefresh(identity, epoch, 'credential_refresh', rejectedAccessToken)
    this.assertCredentialsEpoch(epoch)
    return this.credentials ?? refreshed
  }

  private assertCredentialsEpoch(epoch: number): void {
    if (epoch !== this.credentialsEpoch) {
      throw new ServerApiError('CONNECTION_CLOSED', 'Authorization state changed during authentication.', false)
    }
  }

  private async withRefreshLock<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await this.store.withRefreshLock(operation)
    } catch (error) {
      if (error instanceof AuthorizationChangedError) throw new ServerApiError(error.code, error.message, false)
      if (error instanceof ServerCredentialsBusyError) {
        throw new ServerApiError(error.code, error.message, true)
      }
      if (error instanceof ServerCredentialsLockUnsupportedError || error instanceof ServerCredentialsLockDirectoryError) {
        throw new ServerApiError(error.code, error.message, false)
      }
      throw error
    }
  }

  private async rotateCredentials(
    identity: HostIdentity,
    stored: ServerCredentials,
    epoch: number,
    allowRecoveredRotation = true,
  ): Promise<ServerCredentials> {
    this.assertCredentialsEpoch(epoch)
    let tokens: TokenPair
    try {
      tokens = await this.publicRequest<TokenPair>('/api/v1/auth/refresh', {
        method: 'POST',
        body: JSON.stringify({ deviceId: identity.deviceId, refreshToken: stored.refreshToken }),
      })
    } catch (error) {
      if (error instanceof ServerApiError) {
        // A delayed rejection must not discard credentials another writer saved.
        if (error.code === 'AUTH_INVALID' || error.code === 'TOKEN_EXPIRED') {
          const latest = await this.store.load(this.baseUrl, identity.deviceId)
          if (latest !== undefined && latest.refreshToken !== stored.refreshToken &&
              latest.refreshTokenExpiresAt > Date.now()) {
            if (latest.accessTokenExpiresAt > Date.now() + 30_000) return latest
            if (allowRecoveredRotation) return this.rotateCredentials(identity, latest, epoch, false)
          }
        }
        throw new ServerApiError(error.code, error.message, error.retryable, error.status, 'credential_refresh', error.reason)
      }
      throw error
    }
    this.assertCredentialsEpoch(epoch)
    const saved = await this.store.save({
      ...stored,
      ...validateTokens(tokens),
    })
    // WHY: Self-hosted refresh response recovery returns the original successor
    // pair, whose accessTokenExpiresAt may already have elapsed while its
    // refreshToken remains valid. Rotate once more before returning so callers
    // never put an already-expired accessToken on the wire.
    if (allowRecoveredRotation && saved.accessTokenExpiresAt <= Date.now() + 30_000
      && saved.refreshToken !== stored.refreshToken && saved.refreshTokenExpiresAt > Date.now()) {
      return this.rotateCredentials(identity, saved, epoch, false)
    }
    if (saved.accessTokenExpiresAt <= Date.now()) {
      throw new ServerApiError(
        'CONNECTION_FAILED',
        'The Server returned an already-expired access token.',
        true,
        200,
        'credential_refresh',
      )
    }
    return saved
  }

  async listDevices(signal?: AbortSignal): Promise<ServerHostDevice[]> {
    const devices: ServerHostDevice[] = []
    for await (const page of this.devicePages(signal)) devices.push(...page)
    return devices
  }

  async *devicePages(signal?: AbortSignal): AsyncGenerator<ServerHostDevice[]> {
    let cursor: string | undefined
    const cursors = new Set<string>()
    const ids = new Set<string>()
    do {
      signal?.throwIfAborted()
      const query = new URLSearchParams({ limit: '50' })
      if (cursor !== undefined) query.set('cursor', cursor)
      const result = await this.request<{ items?: unknown; nextCursor?: unknown }>(`/api/v1/devices?${query}`, { signal })
      if (!Array.isArray(result.items)) throw new ServerApiError('INVALID_MESSAGE', 'The Server returned an invalid device list.', false)
      const page = result.items.map(parseHostDevice)
      const next = result.nextCursor
      if (next !== undefined && next !== null
        && (typeof next !== 'string' || next.length === 0 || next.length > 512 || cursors.has(next) || page.length === 0)) {
        throw new ServerApiError('INVALID_MESSAGE', 'The Server returned an invalid device list cursor.', false)
      }
      for (const device of page) {
        if (ids.has(device.deviceId)) throw new ServerApiError('INVALID_MESSAGE', 'The Server returned a duplicate device.', false)
        ids.add(device.deviceId)
      }
      cursor = typeof next === 'string' ? next : undefined
      if (cursor !== undefined) cursors.add(cursor)
      // Older Servers may ignore limit and return all devices with no cursor.
      yield page
    } while (cursor !== undefined)
  }

  async createAgentShareInvite(signal?: AbortSignal) {
    if (this.role !== 'host' || this.pairingHostOnly()) throw new ServerApiError('AGENT_SHARE_FORBIDDEN', 'Host authorization required.', false)
    const hostDeviceId = this.requireIdentity().deviceId
    const result = await this.request('/api/v1/agent-shares/invites', {
      method: 'POST', body: JSON.stringify({ hostDeviceId }), redirect: 'error', signal,
    })
    const invite = z.object({ code: z.string().min(1).max(128), expiresAt: z.number().int().positive() }).safeParse(result)
    if (!invite.success || invite.data.expiresAt <= Date.now()) throw new ServerApiError('INVALID_MESSAGE', 'Invalid invite.', false)
    return invite.data
  }

  async acceptAgentShareInvite(code: string, signal?: AbortSignal) {
    if (this.role !== 'client' || typeof code !== 'string' || !code.trim() || code.length > 128) {
      throw new ServerApiError('INVALID_MESSAGE', 'Invalid share request.', false)
    }
    const clientDeviceId = this.requireIdentity().deviceId
    const result = await this.request('/api/v1/agent-shares/invites/accept', {
      method: 'POST', body: JSON.stringify({ code, clientDeviceId }), redirect: 'error', signal,
    })
    const grant = agentShareGrant.safeParse(result)
    if (!grant.success || grant.data.clientDeviceId !== clientDeviceId || grant.data.expiresAt <= Date.now()) {
      throw new ServerApiError('INVALID_MESSAGE', 'Invalid agent share.', false)
    }
    return grant.data
  }

  async agentShares(signal?: AbortSignal): Promise<AgentShareGrant[]> {
    const deviceId = this.requireIdentity().deviceId
    const received = this.role === 'client'
    const result = await this.request('/api/v1/agent-shares/' + (received ? 'received' : 'created'),
      { signal, cache: 'no-store', redirect: 'error' })
    const grants = z.object({ items: z.array(agentShareGrant) }).safeParse(result)
    if (!grants.success) throw new ServerApiError('INVALID_MESSAGE', 'Invalid agent shares.', false)
    return grants.data.items.filter(grant => grant.expiresAt > Date.now()
      && (received ? grant.clientDeviceId : grant.hostDeviceId) === deviceId)
  }

  async deviceFor(peerDeviceId: string, signal?: AbortSignal): Promise<AuthorizedPeerDevice> {
    const result = await this.request<unknown>(`/api/v1/devices/${encodeURIComponent(peerDeviceId)}`, { signal })
    return parseAuthorizedPeer(result)
  }

  async discoverHostGateway(identity: HostIdentity): Promise<{ origin: string; source: 'cache' | 'discovery' } | undefined> {
    this.bindIdentity(identity)
    if (!this.bypassHostGatewayCache) {
      const cached = await this.store.cachedGateway(this.baseUrl, identity.deviceId)
      if (cached) return { origin: cached.origin, source: 'cache' }
    }
    const route = await this.discoverGateway('/api/v1/routing/host')
    if (!route) return undefined
    try {
      await this.store.saveGateway(this.baseUrl, identity.deviceId, route.lane, route.origin)
      this.bypassHostGatewayCache = false
    } catch {
      this.bypassHostGatewayCache = true
    }
    return { origin: route.origin, source: 'discovery' }
  }

  protected async discoverGateway(path: string, signal?: AbortSignal): Promise<GatewayRoute | undefined> {
    let route: unknown
    try {
      const headers = path === '/api/v1/routing/host' ? { 'X-DSH-Shared-Gateway': '1' } : undefined
      route = await this.request(path, { redirect: 'error', cache: 'no-store', signal, headers })
    } catch (error) {
      if (error instanceof ServerApiError && error.status === 404 &&
          (['METHOD_NOT_FOUND', 'NOT_FOUND', 'REQUEST_FAILED'].includes(error.code) ||
           error.reason === 'invalid_json' || error.reason === 'invalid_error_envelope')) return undefined
      if (error instanceof ServerApiError && error.phase === undefined) {
        throw new ServerApiError(error.code, error.message, error.retryable, error.status, 'gateway_discovery', error.reason)
      }
      throw error
    }
    const gateway = parseGatewayRoute(this.baseUrl, route)
    if (!gateway) throw new ServerApiError('INVALID_MESSAGE', 'Unexpected Host gateway endpoint.', false, undefined, 'gateway_discovery')
    return gateway
  }

  forgetHostGateway(): Promise<void> {
    this.bypassHostGatewayCache = true
    return this.store.forgetGateway()
  }

  async turnCredentials(connectionId: string, gatewayBaseUrl = this.baseUrl, signal?: AbortSignal): Promise<RtcIceServer[]> {
    const result = await this.request<{ iceServers?: unknown }>(
      `/api/v1/turn/credentials?connection_id=${encodeURIComponent(connectionId)}`, { redirect: 'error', signal }, gatewayBaseUrl,
    )
    if (!Array.isArray(result.iceServers)) return []
    return result.iceServers.map(parseIceServer)
  }

  async presenceFor(deviceId: string, signal?: AbortSignal): Promise<{ online: boolean; lastSeenAt?: number }> {
    const result = await this.request<Record<string, unknown>>(`/api/v1/devices/${encodeURIComponent(deviceId)}/presence`, { signal })
    if (typeof result.online !== 'boolean'
      || (result.lastSeenAt !== null && result.lastSeenAt !== undefined && !Number.isSafeInteger(result.lastSeenAt))) {
      throw new ServerApiError('INVALID_MESSAGE', 'The Server returned invalid device presence.', false)
    }
    return { online: result.online, ...(typeof result.lastSeenAt === 'number' ? { lastSeenAt: result.lastSeenAt } : {}) }
  }

  async dshWebRequest(action: 'allocate' | 'grant' | 'check', input: DshWebRequest & { useServerLease?: true }, signal: AbortSignal, sessionId?: string): Promise<unknown> {
    const path = this.dshWebPath() + (action === 'allocate' ? '' : `/${action}`)
    return this.request(path, { method: 'POST', body: JSON.stringify({ ...input, sessionId }), signal })
  }

  async closeDshWeb(sessionId: string): Promise<void> {
    await this.request(this.dshWebPath() + '/' + encodeURIComponent(sessionId), { method: 'DELETE', signal: AbortSignal.timeout(3_000) })
  }

  private dshWebPath(): string {
    return `/api/v1/hosts/${encodeURIComponent(this.requireIdentity().deviceId)}/dsh-web/sessions`
  }

  private async loadForRefresh(
    identity: HostIdentity,
    epoch: number,
    phase: 'credential_lookup' | 'credential_refresh',
    rejectedAccessToken?: string,
  ): Promise<ServerCredentials> {
    return this.withRefreshLock(async () => {
      let reason: CredentialLookupFailure = 'credentials_missing'
      const stored = await this.store.load(this.baseUrl, identity.deviceId, value => { reason = value })
      this.assertCredentialsEpoch(epoch)
      if (!stored) throw new ServerApiError('ACCOUNT_AUTH_REQUIRED', 'Device authorization is required.', false, undefined, phase, reason)
      const now = Date.now()
      let credentials = stored
      if (stored.accessToken === rejectedAccessToken || stored.accessTokenExpiresAt <= now + 30_000) {
        if (stored.refreshTokenExpiresAt <= now) {
          throw new ServerApiError('ACCOUNT_AUTH_REQUIRED', 'Device refresh token expired. Authorize this device again.', false,
            undefined, phase, 'refresh_token_expired')
        }
        credentials = await this.rotateCredentials(identity, stored, epoch)
      }
      this.assertCredentialsEpoch(epoch)
      this.credentials = credentials
      return credentials
    })
  }

  private async recoverRevokedIdentity(recover: (reset: AuthorizationReset) => Promise<HostIdentity>, epoch: number, generation: string | undefined) {
    await this.store.requireGeneration(generation)
    this.assertCredentialsEpoch(epoch)
    const reset = { deviceId: this.requireIdentity().deviceId, previous: generation, next: uuidV7() }
    await this.store.requireIdentity(reset.deviceId)
    this.assertCredentialsEpoch(epoch)
    const identity = await recover(reset)
    const current = await this.store.authorizationGeneration()
    // A caller supplying an in-memory identity may leave the store unchanged.
    if (current !== reset.next && current !== generation) throw new AuthorizationChangedError()
    // Some recovery callbacks bind their replacement themselves. A separate
    // sign-out or identity switch must still cancel the original login.
    const boundByRecovery = this.credentialsEpoch === epoch + 1 && this.identity?.deviceId === identity.deviceId
    if (!boundByRecovery) this.assertCredentialsEpoch(epoch)
    this.bindIdentity(identity)
    return { identity, epoch: this.credentialsEpoch, generation: current }
  }

  private async register(
    identity: HostIdentity,
    authorization: {
      accountToken: string
      account: string
      authorizationMethod: 'account'
    },
    epoch: number,
    generation: string | undefined,
  ): Promise<void> {
    // Registering an existing device invalidates its previous tokens on the Server.
    // Fence the request itself so a slow login cannot revoke a newer grant.
    await this.withRefreshLock(async () => {
      await this.store.requireGeneration(generation)
      await this.store.requireIdentity(identity.deviceId)
      this.assertCredentialsEpoch(epoch)
      const tokens = await this.publicRequest<TokenPair>('/api/v1/devices/register', {
        method: 'POST',
        body: JSON.stringify({ v: 1, device: this.deviceDescriptor(identity) }),
      }, authorization.accountToken)
      this.assertCredentialsEpoch(epoch)
      await this.saveEnrollmentWhileLocked(epoch, {
        serverUrl: this.baseUrl,
        deviceId: identity.deviceId,
        authorizationMethod: authorization.authorizationMethod,
        account: authorization.account,
        ...validateTokens(tokens),
      })
    })
  }

  private deviceDescriptor(identity: HostIdentity): Record<string, unknown> {
    return {
      deviceId: identity.deviceId,
      name: identity.name,
      role: this.role,
      platform: platform(),
      identityKey: identity.publicKey,
      clientVersion: PLUGIN_VERSION,
      ...(this.role === 'host' && this.harnessVersion !== undefined ? { harnessVersion: this.harnessVersion } : {}),
    }
  }

  private async saveTokens(
    identity: HostIdentity,
    epoch: number,
    generation: string | undefined,
    tokens: TokenPair,
    authorization: Pick<ServerCredentials, 'authorizationMethod' | 'account'>,
    source?: OwnedRoleSource,
  ): Promise<void> {
    await this.withRefreshLock(async () => {
      await this.store.requireGeneration(generation)
      await this.store.requireIdentity(identity.deviceId)
      // Default Host and Client storage share the outer migration lock. Read the
      // source directly here so an account switch cannot interleave with this save.
      await source?.assertCurrent()
      this.assertCredentialsEpoch(epoch)
      await this.saveEnrollmentWhileLocked(epoch, {
        serverUrl: this.baseUrl,
        deviceId: identity.deviceId,
        ...authorization,
        ...tokens,
      })
    })
  }

  private async saveEnrollmentWhileLocked(epoch: number, record: Omit<ServerCredentials, 'schemaVersion'>, keepPairing = false): Promise<void> {
    const saved = await this.store.save(record, keepPairing)
    if (epoch !== this.credentialsEpoch) {
      await this.store.clearWhileLocked()
      this.assertCredentialsEpoch(epoch)
    }
    this.credentials = saved
  }

  private async request<TResult>(path: string, init: RequestInit = {}, baseUrl = this.baseUrl): Promise<TResult> {
    const credentials = await this.authenticate()
    try {
      return await this.publicRequest<TResult>(path, init, credentials.accessToken, baseUrl)
    } catch (error) {
      // The Server may reject a bearer before its locally cached expiry.
      // Only retry an explicitly rejected, read-only request, once.
      if (this.identity?.deviceId !== credentials.deviceId || (init.method ?? 'GET') !== 'GET'
        || !(error instanceof ServerApiError) || error.status !== 401
        || (error.code !== 'AUTH_INVALID' && error.code !== 'TOKEN_EXPIRED')) throw error
      init.signal?.throwIfAborted()
      const next = await this.refreshCredentials(credentials.accessToken)
      if (next.account !== credentials.account || this.identity?.deviceId !== credentials.deviceId) throw error
      return this.publicRequest<TResult>(path, init, next.accessToken, baseUrl)
    }
  }

  private async publicRequest<TResult>(path: string, init: RequestInit, accessToken?: string, baseUrl = this.baseUrl): Promise<TResult> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10_000)
    const signal = AbortSignal.any([
      this.lifetime.signal,
      controller.signal,
      ...(init.signal == null ? [] : [init.signal]),
    ])
    try {
      signal.throwIfAborted()
      const response = await this.fetchImplementation(`${baseUrl}${path}`, {
        ...init,
        signal,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          ...(accessToken === undefined ? {} : { Authorization: `Bearer ${accessToken}` }),
          ...init.headers,
        },
      })
      const body = await parseBody(response)
      signal.throwIfAborted()
      if (!response.ok) {
        const envelope = isErrorEnvelope(body) ? body : undefined
        // A gateway can challenge requests during startup. Only a protocol
        // error envelope establishes that the device credentials were rejected.
        if ((response.status === 401 || response.status === 403) && envelope === undefined) {
          throw new ServerApiError('CONNECTION_FAILED', 'The Server returned an invalid authorization response.',
            true, response.status, undefined, 'invalid_error_envelope')
        }
        throw new ServerApiError(
          responseErrorCode(response.status, envelope?.error.code),
          envelope?.error.message ?? 'The Server rejected the request.',
          envelope?.error.retryable === true || response.status >= 500 || response.status === 429,
          response.status,
          undefined,
          response.status === 404 && !envelope ? 'invalid_error_envelope' : 'http_error',
        )
      }
      return body as TResult
    } catch (error) {
      if (this.lifetime.signal.aborted) throw this.lifetime.signal.reason
      if (error instanceof ServerApiError) throw error
      throw new ServerApiError('CONNECTION_FAILED', 'Server request failed.', true, undefined, undefined, controller.signal.aborted ? 'timeout' : 'network_error')
    } finally {
      clearTimeout(timer)
    }
  }

  protected requireIdentity(): HostIdentity {
    if (this.identity === undefined) throw new ServerApiError('IDENTITY_INVALID', 'The device identity is not loaded.', false)
    return this.identity
  }
}

function isOAuthEntryPath(value: unknown): value is string {
  return typeof value === 'string' && /^\/api\/v1\/auth\/[^\s\\#]*$/.test(value)
    && !TERMINAL_CONTROL_CHARACTERS.test(value)
    && !value.split('?')[0]?.split('/').some(segment => segment === '.' || segment === '..' || /%/u.test(segment))
}

function invalidOAuthProviders(): ServerApiError {
  return new ServerApiError('INVALID_MESSAGE', 'The Server returned an invalid OAuth provider list.', false)
}

function normalizeOAuthScanUrl(value: unknown, baseUrl: string): string | undefined {
  if (typeof value !== 'string' || TERMINAL_CONTROL_CHARACTERS.test(value)) return undefined
  try {
    const normalized = new URL(value).href
    return normalized.startsWith(`${baseUrl}/`) ? normalized : undefined
  } catch {
    return undefined
  }
}

export class ClientServerApi extends HostServerApi {
  constructor(serverUrl: string, store: ServerCredentialStore, fetchImplementation: FetchImplementation = fetch, httpServerAllowlist: readonly string[] = []) {
    super(serverUrl, store, fetchImplementation, 'client', httpServerAllowlist)
  }

  private readonly peerRoutes = new Map<string, { origin: string; savedAt: number }>()

  override resetCachedCredentials(): void {
    this.peerRoutes.clear()
    super.resetCachedCredentials()
  }

  forgetPeerGateway(hostId: string, origin: string): void {
    if (this.peerRoutes.get(hostId)?.origin === origin) this.peerRoutes.delete(hostId)
  }

  async discoverShareGateway(grant: AgentShareGrant, signal?: AbortSignal): Promise<string> {
    if (grant.clientDeviceId !== this.requireIdentity().deviceId || grant.expiresAt <= Date.now()) {
      throw new ServerApiError('AGENT_SHARE_FORBIDDEN', 'Invalid agent share.', false)
    }
    const route = await this.discoverGateway('/api/v1/routing/hosts/' + encodeURIComponent(grant.hostDeviceId)
      + '?grantId=' + encodeURIComponent(grant.grantId), signal)
    return route?.origin ?? this.baseUrl
  }

  async discoverPeerGateway(hostId: string, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted()
    // Each API instance is bound to one Server and Client identity.
    const identity = this.requireIdentity()
    const cached = this.peerRoutes.get(hostId)
    const now = Date.now()
    if (cached && now >= cached.savedAt && now - cached.savedAt < GATEWAY_CACHE_MS) return cached.origin
    this.peerRoutes.delete(hostId)
    const route = await this.discoverGateway('/api/v1/routing/hosts/' + encodeURIComponent(hostId), signal)
    signal?.throwIfAborted()
    if (!route) return this.baseUrl
    const { origin } = route
    if (this.requireIdentity().deviceId === identity.deviceId) this.peerRoutes.set(hostId, { origin, savedAt: now })
    return origin
  }
}

export class ServerApiError extends SafeCodedError {
  constructor(
    code: string,
    message: string,
    readonly retryable: boolean,
    readonly status?: number,
    readonly phase?: 'credential_lookup' | 'credential_refresh' | 'gateway_discovery',
    readonly reason?: CredentialLookupFailure | 'refresh_token_expired' | 'http_error' | 'invalid_json' | 'invalid_error_envelope' | 'timeout' | 'network_error',
  ) { super(code, message) }
}

export interface AccountVerification {
  challenge: string
  code: string
  serverUrl: string
}

function validateTokens(value: unknown): TokenPair {
  const parsed = deviceTokenPairSchema.safeParse(value)
  if (!parsed.success) {
    throw new ServerApiError('INVALID_MESSAGE', 'The Server returned invalid device credentials.', false)
  }
  return parsed.data
}

function validateWebLogin(value: unknown): WebLoginResponse {
  const item = requireRecord(value, 'account login')
  if (typeof item.token !== 'string' || item.token.length < 16
    || !Number.isSafeInteger(item.expiresAt)
    || typeof item.account !== 'string' || item.account.length === 0 || item.account.length > 254
    || typeof item.isAdmin !== 'boolean') {
    throw new ServerApiError('INVALID_MESSAGE', 'The Server returned an invalid account session.', false)
  }
  return {
    token: item.token,
    expiresAt: item.expiresAt as number,
    account: item.account,
    profile: item.profile,
    isAdmin: item.isAdmin,
  }
}

function isErrorEnvelope(value: unknown): value is ErrorEnvelope {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const error = (value as Record<string, unknown>).error
  if (typeof error !== 'object' || error === null || Array.isArray(error)) return false
  const fields = error as Record<string, unknown>
  return typeof fields.code === 'string' && fields.code.length > 0
    && typeof fields.message === 'string' && typeof fields.retryable === 'boolean'
}

async function parseBody(response: Response): Promise<unknown> {
  const text = await response.text()
  if (text.length === 0) return undefined
  try {
    return JSON.parse(text)
  } catch {
    const unstructuredAuth = response.status === 401 || response.status === 403
    throw new ServerApiError(unstructuredAuth ? 'CONNECTION_FAILED' : response.ok ? 'INVALID_MESSAGE' : responseErrorCode(response.status, undefined),
      'The Server returned invalid JSON.', unstructuredAuth || response.ok || response.status >= 500 || response.status === 429,
      response.status, undefined, 'invalid_json')
  }
}

function responseErrorCode(status: number, serverCode: unknown): string {
  // Only a specific authorization response may change the local login state.
  // A proxy error or an unclassified rejection must preserve stored credentials.
  if (status >= 500) return 'CONNECTION_FAILED'
  if (status === 429) return 'RATE_LIMITED'
  if ((status === 401 || status === 403) && typeof serverCode === 'string') return serverCode
  if (status === 401 || status === 403) return 'REQUEST_REJECTED'
  if (typeof serverCode === 'string' && !AUTHORIZATION_ERROR_CODES.has(serverCode)) return serverCode
  if (status === 404) return 'DEVICE_NOT_FOUND'
  return 'INVALID_MESSAGE'
}

const AUTHORIZATION_ERROR_CODES = new Set([
  'ACCOUNT_AUTH_REQUIRED',
  'AUTH_INVALID',
  'AUTH_REQUIRED',
  'TOKEN_EXPIRED',
  'DEVICE_REVOKED',
  'DEVICE_OWNERSHIP_REQUIRED',
])

function parseHostDevice(value: unknown): ServerHostDevice {
  const item = requireRecord(value, 'host device')
  if (item.role !== 'host' || typeof item.deviceId !== 'string' || typeof item.name !== 'string'
    || typeof item.platform !== 'string' || typeof item.membershipId !== 'string' || item.membershipId.length === 0) {
    throw new ServerApiError('INVALID_MESSAGE', 'The Server returned invalid host device data.', false)
  }
  return {
    deviceId: item.deviceId,
    name: item.name,
    platform: item.platform,
    membershipId: item.membershipId,
    ...(typeof item.online === 'boolean' ? { online: item.online } : {}),
    ...(typeof item.lastSeenAt === 'number' && Number.isSafeInteger(item.lastSeenAt) ? { lastSeenAt: item.lastSeenAt } : {}),
    ...(typeof item.clientVersion === 'string' ? { clientVersion: item.clientVersion } : {}),
    ...(typeof item.harnessVersion === 'string' ? { harnessVersion: item.harnessVersion } : {}),
  }
}

function parseAuthorizedPeer(value: unknown): AuthorizedPeerDevice {
  const item = requireRecord(value, 'authorized peer')
  if ((item.role !== 'host' && item.role !== 'client')
    || typeof item.deviceId !== 'string' || item.deviceId.length === 0
    || typeof item.name !== 'string' || item.name.length === 0
    || typeof item.platform !== 'string' || item.platform.length === 0
    || typeof item.identityKey !== 'string' || !isIdentityKey(item.identityKey)
    || typeof item.membershipId !== 'string' || item.membershipId.length === 0) {
    throw new ServerApiError('INVALID_MESSAGE', 'The Server returned invalid authorized peer data.', false)
  }
  return {
    deviceId: item.deviceId,
    name: item.name,
    role: item.role,
    platform: item.platform,
    identityKey: item.identityKey,
    membershipId: item.membershipId,
    ...(typeof item.online === 'boolean' ? { online: item.online } : {}),
    ...(typeof item.lastSeenAt === 'number' && Number.isSafeInteger(item.lastSeenAt) ? { lastSeenAt: item.lastSeenAt } : {}),
  }
}

function parseIceServer(value: unknown): RtcIceServer {
  const parsed = parseRtcIceServer(value)
  if (parsed === undefined) {
    throw new ServerApiError('INVALID_MESSAGE', 'The Server returned an invalid ICE server.', false)
  }
  return parsed
}

function isIdentityKey(value: string): boolean {
  try {
    const decoded = fromBase64Url(value)
    return decoded.length === 32 && toBase64Url(decoded) === value
  } catch {
    return false
  }
}

function isAccountRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireRecord(value: unknown, name: string): Record<string, unknown> {
  if (!isAccountRecord(value)) {
    throw new ServerApiError('INVALID_MESSAGE', `The Server returned invalid ${name} data.`, false)
  }
  return value as Record<string, unknown>
}
