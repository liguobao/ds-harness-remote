import { connectionLog } from './connection-log'
// The shared package carries the release version; a release requires it to
// equal expo.version in both apps/android/app.json and apps/ios/app.json, so
// this stays correct for either platform without importing an app's config.
import appPackage from '../../package.json'
import { MAX_DEVICE_NAME_LENGTH, attentionDigestSchema, deviceTokenPairSchema, parseRtcIceServers, parseGatewayRoute, type AttentionDigest, type DeviceTokenPair as TokenPair } from '@ds-harness-remote/protocol'
import { RemoteApiError } from '../lib/errors'
import { gatewayLane, normalizeServerUrl } from '../lib/server-url'
import type {
  DeviceCredentials,
  DeviceIdentity,
  DevicePresence,
  RemoteDevice,
} from '../types'

interface ErrorBody {
  detail?: unknown
  code?: unknown
  error?: {
    code?: unknown
    message?: unknown
    retryable?: unknown
  }
}

export class AccountTwoFactorRequired extends Error {
  constructor(readonly challenge: string) {
    super('Two-factor verification is required.')
  }
}

interface AccountLoginResult {
  token: string
  expiresAt: number
  account: string
  isAdmin: boolean
}

export interface AccountMembership {
  status: 'none' | 'active' | 'expired' | 'revoked'
  expiresAt?: number
}

export interface AuthorizedPeerDevice {
  deviceId: string
  name: string
  role: 'host' | 'client'
  platform: string
  identityKey: string
  membershipId: string
  online?: boolean
  lastSeenAt?: number
  clientVersion?: string
  harnessVersion?: string
  attentionDigest?: AttentionDigest
}

export interface RtcIceServer {
  urls: string | string[]
  username?: string
  credential?: string
}

/** Server-owned OAuth provider; IDs are opaque and controlled by the Server. */
export interface OAuthProviderInfo {
  id: string
  displayName: string
  startUrl: string
  qrStartUrl?: string
}

export interface OAuthQrSession {
  qrId: string
  scanUrl: string
  expiresIn: number
}

export type OAuthQrPollResult =
  | { status: 'pending' | 'expired' }
  | { status: 'complete'; token: string }

type FetchImplementation = typeof fetch

export class RemoteServerApi {
  readonly baseUrl: string

  constructor(
    baseUrl: string,
    private readonly accessToken?: string,
    private readonly fetchImplementation: FetchImplementation = fetch,
    private readonly timeoutMs = 10_000,
  ) {
    this.baseUrl = normalizeServerUrl(baseUrl)
  }

  async health(): Promise<void> {
    const body = await this.request<unknown>('/health', {}, false)
    if (!isRecord(body) || body.status !== 'ok') {
      throw new RemoteApiError('CONNECTION_FAILED', 'The server health check failed.')
    }
  }

  /** Whether the server has Zhihu OAuth configured for account sign-in. */
  async oauthStatus(): Promise<{ configured: boolean }> {
    const body = await this.request<unknown>('/api/v1/auth/oauth/status', {}, false)
    if (!isRecord(body) || typeof body.configured !== 'boolean') invalidResponse('oauth status')
    return { configured: body.configured }
  }

  /** Whether the server has GitHub OAuth configured for account sign-in. */
  async oauthGithubStatus(): Promise<{ configured: boolean }> {
    const body = await this.request<unknown>('/api/v1/auth/oauth/github/status', {}, false)
    if (!isRecord(body) || typeof body.configured !== 'boolean') invalidResponse('GitHub oauth status')
    return { configured: body.configured }
  }

  /**
   * Server-defined OAuth providers. A provider without `qrStartUrl` cannot be
   * used for QR sign-in. Older Servers only expose the per-provider status
   * endpoints, so fall back to those only when the discovery endpoint is 404.
   */
  async oauthProviders(): Promise<OAuthProviderInfo[]> {
    let body: unknown
    try {
      body = await this.request<unknown>('/api/v1/auth/oauth/providers', {}, false)
    } catch (error) {
      if (!(error instanceof RemoteApiError) || error.status !== 404) throw error
      const legacy: OAuthProviderInfo[] = []
      for (const [id, displayName, statusPath, startPath] of [
        ['zhihu', '知乎', '/api/v1/auth/oauth/status', '/api/v1/auth/oauth/start'],
        ['github', 'GitHub', '/api/v1/auth/oauth/github/status', '/api/v1/auth/oauth/github/start'],
      ] as const) {
        try {
          const status = await this.request<unknown>(statusPath, {}, false)
          if (isRecord(status) && status.configured === true) {
            legacy.push({
              id,
              displayName,
              startUrl: startPath,
              qrStartUrl: `/api/v1/auth/oauth/qr/start?provider=${id}`,
            })
          }
        } catch (reason) {
          if (reason instanceof RemoteApiError && reason.status === 404) continue
          throw reason
        }
      }
      return legacy
    }
    if (!isRecord(body) || !Array.isArray(body.items)) invalidResponse('OAuth providers')
    const ids = new Set<string>()
    return body.items.map(item => {
      if (!isRecord(item)
        || typeof item.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(item.id) || ids.has(item.id)
        || typeof item.displayName !== 'string' || item.displayName.trim().length === 0 || item.displayName.length > 128
        || !isAuthEntryPath(item.startUrl)
        || (item.qrStartUrl !== undefined && item.qrStartUrl !== null && !isAuthEntryPath(item.qrStartUrl))) {
        invalidResponse('OAuth providers')
      }
      ids.add(item.id)
      return {
        id: item.id,
        displayName: item.displayName,
        startUrl: item.startUrl,
        ...(typeof item.qrStartUrl === 'string' ? { qrStartUrl: item.qrStartUrl } : {}),
      } satisfies OAuthProviderInfo
    })
  }

  /** Create a short-lived QR sign-in session for one Server-owned provider. */
  async startOAuthQrLogin(provider: OAuthProviderInfo): Promise<OAuthQrSession> {
    if (provider.qrStartUrl === undefined) {
      throw new RemoteApiError('INVALID_MESSAGE', 'This provider does not support QR sign-in.')
    }
    const body = await this.request<unknown>(provider.qrStartUrl, { method: 'POST', body: '{}' }, false)
    if (!isRecord(body)
      || typeof body.qrId !== 'string' || body.qrId.length < 20
      || !Number.isSafeInteger(body.expiresIn) || (body.expiresIn as number) <= 0
      || (body.provider !== undefined && body.provider !== provider.id)) {
      invalidResponse('QR sign-in session')
    }
    const scanUrl = sameOriginScanUrl(body.scanUrl, this.baseUrl)
    if (scanUrl === undefined) invalidResponse('QR sign-in session')
    return { qrId: body.qrId, scanUrl, expiresIn: body.expiresIn as number }
  }

  /** Poll a QR sign-in session; the account token is returned exactly once on completion. */
  async pollOAuthQrLogin(qrId: string): Promise<OAuthQrPollResult> {
    const body = await this.request<unknown>(`/api/v1/auth/oauth/qr/${encodeURIComponent(qrId)}`, {}, false)
    if (!isRecord(body)) invalidResponse('QR sign-in status')
    if (body.status === 'pending' || body.status === 'expired') return { status: body.status }
    if (body.status !== 'complete' || typeof body.token !== 'string' || body.token.length < 16) {
      invalidResponse('QR sign-in status')
    }
    return { status: 'complete', token: body.token }
  }

  async accountMe(accountToken: string): Promise<{ account: string }> {
    const body = await this.request<unknown>('/api/v1/auth/me', {}, false, accountToken)
    if (!isRecord(body) || typeof body.account !== 'string' || body.account.length === 0) invalidResponse('account profile')
    return { account: body.account }
  }

  async membershipPageUrl(): Promise<string> {
    const body = await this.request<unknown>('/api/v1/auth/device-web-login', { method: 'POST' })
    if (!isRecord(body) || typeof body.token !== 'string' || !body.token.trim()) invalidResponse('device web login')
    // Keep the web credential on the configured server, including its proxy prefix.
    return `${this.baseUrl}/pricing?token=${encodeURIComponent(body.token)}`
  }

  async deviceAccountMembership(): Promise<AccountMembership> {
    const body = await this.request<unknown>('/api/v1/devices/self/membership')
    if (!isRecord(body)) invalidResponse('device account membership')
    const { status, expiresAt } = body
    if (status === 'none' && expiresAt === null) return { status }
    if ((status !== 'active' && status !== 'expired' && status !== 'revoked')
      || typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt)
      || expiresAt <= 0 || expiresAt > 8.64e15) invalidResponse('device account membership')
    return { status, expiresAt }
  }

  async removeSelf(): Promise<void> {
    await this.request('/api/v1/devices/self', { method: 'DELETE' })
  }

  /** Remove an account-owned Host, matching the Web device removal operation. */
  async removeAccountDevice(deviceId: string): Promise<void> {
    await this.request(`/api/v1/account/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' })
  }

  /** Rename an account-owned Host using the same endpoint as Web management. */
  async renameAccountDevice(deviceId: string, name: string): Promise<{ name: string }> {
    const trimmed = name.trim()
    if (trimmed.length === 0 || trimmed.length > MAX_DEVICE_NAME_LENGTH) {
      throw new RemoteApiError('INVALID_MESSAGE', 'Enter a device name between 1 and 128 characters.')
    }
    const body = await this.request<unknown>(`/api/v1/account/devices/${encodeURIComponent(deviceId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: trimmed }),
    })
    if (!isRecord(body) || typeof body.name !== 'string' || body.name.trim().length === 0
      || body.name.length > MAX_DEVICE_NAME_LENGTH) invalidResponse('renamed device')
    return { name: body.name }
  }

  /** Account password login; the returned token only authorizes device registration. */
  async loginAccount(email: string, password: string): Promise<AccountLoginResult> {
    const body = await this.request<unknown>('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: email.trim(), password }),
    }, false)
    if (isRecord(body) && body.twoFactorRequired === true) {
      if (typeof body.challenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.challenge)) {
        invalidResponse('two-factor challenge')
      }
      throw new AccountTwoFactorRequired(body.challenge)
    }
    return this.parseAccountLogin(body)
  }

  async verifyAccountLogin(challenge: string, code: string): Promise<AccountLoginResult> {
    return this.parseAccountLogin(await this.request('/api/v1/auth/2fa/verify', {
      method: 'POST',
      body: JSON.stringify({ challenge, code: code.trim() }),
    }, false))
  }

  private parseAccountLogin(body: unknown): AccountLoginResult {
    if (!isRecord(body)
      || typeof body.token !== 'string' || body.token.length < 16
      || typeof body.account !== 'string' || body.account.length === 0
      || typeof body.expiresAt !== 'number' || !Number.isSafeInteger(body.expiresAt)
      || typeof body.isAdmin !== 'boolean') {
      invalidResponse('account login')
    }
    return {
      token: body.token,
      expiresAt: body.expiresAt,
      account: body.account,
      isAdmin: body.isAdmin,
    }
  }

  /** Register this Android client under the account token. */
  async registerDevice(identity: DeviceIdentity, accountToken: string): Promise<TokenPair> {
    const body = await this.request<unknown>('/api/v1/devices/register', {
      method: 'POST',
      body: JSON.stringify({
        v: 1,
        device: {
          deviceId: identity.deviceId,
          name: identity.name,
          role: 'client',
          platform: identity.platform,
          identityKey: identity.publicKey,
          clientVersion: ANDROID_CLIENT_VERSION,
        },
      }),
    }, false, accountToken)
    return parseTokenPair(body)
  }

  async refreshToken(deviceId: string, refreshToken: string): Promise<TokenPair> {
    const body = await this.request<unknown>('/api/v1/auth/refresh', {
      method: 'POST',
      body: JSON.stringify({ deviceId, refreshToken }),
    }, false)
    return parseTokenPair(body)
  }

  async deviceDirectory(signal?: AbortSignal): Promise<{ items: RemoteDevice[]; unavailableDeviceIds: string[] }> {
    let body: unknown
    try {
      body = await this.request<unknown>('/api/v1/device-directory', { signal })
    } catch (error) {
      if (signal?.aborted || !(error instanceof RemoteApiError) || error.status !== 404
        || !['METHOD_NOT_FOUND', 'NOT_FOUND'].includes(error.code)) throw error
      return this.legacyDeviceDirectory(signal)
    }
    // Never reconcile a partial snapshot: omissions remove local trust records.
    if (!isRecord(body) || !Array.isArray(body.items) || !Array.isArray(body.unavailableDeviceIds)
      || body.nextCursor != null) invalidResponse('device directory')
    const ids = new Set<string>()
    const unavailableDeviceIds = body.unavailableDeviceIds.map((id: unknown) => {
      if (typeof id !== 'string' || !id || ids.has(id)) invalidResponse('unavailable host')
      ids.add(id)
      return id
    })
    const items = body.items.map((value: unknown) => {
      const peer = parseAuthorizedPeer(value)
      if (peer.role !== 'host' || typeof peer.online !== 'boolean' || ids.has(peer.deviceId)) invalidResponse('directory host')
      ids.add(peer.deviceId)
      return { ...peer, online: peer.online, trusted: false }
    })
    return { items, unavailableDeviceIds }
  }

  private async legacyDeviceDirectory(signal?: AbortSignal) {
    const hosts = await this.listDevices(signal)
    const items: RemoteDevice[] = []
    // Bound fan-out on old servers. Publish only after every membership is verified.
    for (let start = 0; start < hosts.length; start += 4) {
      const batch = await Promise.all(hosts.slice(start, start + 4).map(async host => {
        if (signal?.aborted) throw new Error('Directory refresh was superseded.')
        const peer = await this.deviceFor(host.deviceId, signal)
        if (peer.role !== 'host' || peer.deviceId !== host.deviceId || peer.membershipId !== host.membershipId) {
          invalidResponse('directory membership')
        }
        let presence: DevicePresence | undefined
        if (peer.online === undefined) {
          if (signal?.aborted) throw new Error('Directory refresh was superseded.')
          presence = await this.getPresence(host.deviceId, signal)
          if (presence.deviceId !== host.deviceId) invalidResponse('directory presence')
        }
        const online = presence?.online ?? peer.online ?? false
        return { ...host, ...peer, ...presence, online, trusted: false,
          attentionDigest: online ? presence?.attentionDigest ?? peer.attentionDigest ?? host.attentionDigest : undefined }
      }))
      items.push(...batch)
    }
    return { items, unavailableDeviceIds: [] }
  }

  /** Hosts visible through same-account membership. */
  async listDevices(signal?: AbortSignal): Promise<RemoteDevice[]> {
    const body = await this.request<unknown>('/api/v1/devices', { signal })
    if (!isRecord(body) || !Array.isArray(body.items) || body.nextCursor != null) invalidResponse('device list')
    const hosts = body.items.flatMap(parseHostDevice)
    if (hosts.length !== body.items.length || hosts.some(host => !host.deviceId)
      || new Set(hosts.map(host => host.deviceId)).size !== hosts.length) invalidResponse('device list')
    return hosts
  }

  /** Authorized peer descriptor including the identity key used for Noise pinning. */
  async deviceFor(deviceId: string, signal?: AbortSignal): Promise<AuthorizedPeerDevice> {
    const body = await this.request<unknown>(`/api/v1/devices/${encodeURIComponent(deviceId)}`, { signal })
    return parseAuthorizedPeer(body)
  }

  async getPresence(deviceId: string, signal?: AbortSignal): Promise<DevicePresence> {
    const body = await this.request<unknown>(`/api/v1/devices/${encodeURIComponent(deviceId)}/presence`, { signal })
    if (!isRecord(body)
      || typeof body.deviceId !== 'string'
      || typeof body.online !== 'boolean'
      || (body.lastSeenAt !== null && body.lastSeenAt !== undefined && !Number.isSafeInteger(body.lastSeenAt))) {
      invalidResponse('device presence')
    }
    const attentionDigest = body.online ? parseAttentionDigest(body.attentionDigest) : undefined
    return {
      deviceId: body.deviceId,
      online: body.online,
      ...(typeof body.lastSeenAt === 'number' ? { lastSeenAt: body.lastSeenAt } : {}),
      ...(attentionDigest !== undefined ? { attentionDigest } : {}),
    }
  }

  async discoverHostGateway(hostId: string): Promise<string> {
    let route: unknown
    try {
      route = await this.request('/api/v1/routing/hosts/' + encodeURIComponent(hostId), { redirect: 'error', cache: 'no-store' })
    } catch (error) {
      if (error instanceof RemoteApiError && error.status === 404 &&
        ['METHOD_NOT_FOUND', 'NOT_FOUND', 'REQUEST_FAILED', 'INVALID_MESSAGE'].includes(error.code)) return this.baseUrl
      throw error
    }
    const gateway = parseGatewayRoute(this.baseUrl, route)
    if (!gateway) invalidResponse('Host gateway')
    return gateway.origin
  }

  async turnCredentials(connectionId: string, gateway = this.baseUrl): Promise<RtcIceServer[]> {
    const body = await this.request<unknown>(
      `/api/v1/turn/credentials?connection_id=${encodeURIComponent(connectionId)}`, { redirect: 'error' }, true, undefined, gateway,
    )
    if (!isRecord(body)) return []
    return parseRtcIceServers(body.iceServers)
  }

  private async request<TResult>(
    path: string,
    init: RequestInit = {},
    authenticated = true,
    accountToken?: string,
    origin = this.baseUrl,
  ): Promise<TResult> {
    const bearer = accountToken ?? this.accessToken
    if (authenticated && bearer === undefined) {
      throw new RemoteApiError('AUTH_REQUIRED', 'This device is not registered with the server.')
    }
    const controller = new AbortController()
    const abort = () => controller.abort()
    if (init.signal?.aborted) abort()
    else init.signal?.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(abort, this.timeoutMs)
    const requestGroup = path.split('/')[3]
    const request = ['auth', 'devices', 'device-directory', 'account', 'turn', 'routing'].includes(requestGroup ?? '') ? requestGroup : 'other'
    const startedAt = Date.now()
    let response: Response
    let text: string
    try {
      response = await this.fetchImplementation(`${origin}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          ...(bearer === undefined ? {} : { Authorization: `Bearer ${bearer}` }),
          ...init.headers,
        },
      })
      // Fetch can resolve at headers; retain the deadline and caller's abort
      // until the body finishes so a stalled read cannot block recovery.
      text = await response.text()
    } catch (error) {
      if (init.signal?.aborted) throw error
      const timedOut = error instanceof Error && error.name === 'AbortError'
      connectionLog('http', { request, lane: gatewayLane(this.baseUrl, origin), method: init.method ?? 'GET', reason: timedOut ? 'timeout' : 'network', durationMs: Date.now() - startedAt })
      throw new RemoteApiError(
        'CONNECTION_FAILED',
        timedOut ? 'The server request timed out.' : error instanceof Error ? error.message : 'Server request failed.',
        undefined,
        true,
      )
    } finally {
      clearTimeout(timer)
      init.signal?.removeEventListener('abort', abort)
    }

    const report = (code?: string, retryable?: boolean) => {
      const durationMs = Date.now() - startedAt
      const method = init.method ?? 'GET'
      // A directory refresh can produce dozens of short GETs. Keep the aggregate,
      // slow calls, failures and mutations in the bounded diagnostics buffer.
      if (request === 'devices' && method === 'GET' && response.ok && !code && durationMs < 1_000) return
      connectionLog('http', { request, lane: gatewayLane(this.baseUrl, origin), method, status: response.status, durationMs, code, retryable })
    }
    let body: unknown = undefined
    if (text.length > 0) {
      try {
        body = JSON.parse(text)
      } catch {
        // Proxies can return HTML or plain text when throttling. Preserve the
        // HTTP rate limit instead of disguising it as a protocol failure.
        if (response.status === 429) {
          report('RATE_LIMITED', true)
          throw new RemoteApiError('RATE_LIMITED', 'Too many requests. Please try again later.', 429, true)
        }
        // During gateway replacement the proxy can serve an HTML 503 page.
        if (response.status >= 500) {
          report('CONNECTION_FAILED', true)
          throw new RemoteApiError('CONNECTION_FAILED', 'Server temporarily unavailable.', response.status, true)
        }
        report('INVALID_MESSAGE', false)
        throw new RemoteApiError('INVALID_MESSAGE', 'The server returned invalid JSON.', response.status)
      }
    }
    if (!response.ok) {
      const errorBody = (body ?? {}) as ErrorBody
      const detail = typeof errorBody.error?.message === 'string'
        ? errorBody.error.message
        : typeof errorBody.detail === 'string' ? errorBody.detail : 'The server rejected the request.'
      const serverCode = errorBody.error?.code ?? errorBody.code
      const code = response.status === 404 && requestGroup === 'routing' && !serverCode
        ? 'NOT_FOUND' : mapStatus(response.status, serverCode)
      const retryable = errorBody.error?.retryable === true || response.status >= 500 || response.status === 429
      report(code, retryable)
      throw new RemoteApiError(code, detail, response.status, retryable)
    }
    report()
    return body as TResult
  }
}

/** Keep Server device metadata aligned with the version embedded in the native build. */
export const ANDROID_CLIENT_VERSION = appPackage.version

function parseTokenPair(input: unknown): TokenPair {
  const parsed = deviceTokenPairSchema.safeParse(input)
  if (!parsed.success) invalidResponse('device credentials')
  return parsed.data
}

function parseAttentionDigest(value: unknown): AttentionDigest | undefined {
  if (value === undefined || value === null) return undefined
  const parsed = attentionDigestSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

function parseHostDevice(input: unknown): RemoteDevice[] {
  if (!isRecord(input)
    || typeof input.deviceId !== 'string'
    || typeof input.name !== 'string'
    || typeof input.platform !== 'string'
    || input.role !== 'host'
    || typeof input.membershipId !== 'string'
    || input.membershipId.length === 0) {
    return []
  }
  const online = input.online === true
  const attentionDigest = online ? parseAttentionDigest(input.attentionDigest) : undefined
  return [{
    deviceId: input.deviceId,
    name: input.name,
    platform: input.platform,
    role: 'host',
    membershipId: input.membershipId,
    identityKey: '',
    online,
    trusted: false,
    ...(typeof input.clientVersion === 'string' ? { clientVersion: input.clientVersion } : {}),
    ...(typeof input.harnessVersion === 'string' ? { harnessVersion: input.harnessVersion } : {}),
    ...(typeof input.lastSeenAt === 'number' ? { lastSeenAt: input.lastSeenAt } : {}),
    ...(attentionDigest !== undefined ? { attentionDigest } : {}),
  }]
}

function parseAuthorizedPeer(input: unknown): AuthorizedPeerDevice {
  if (!isRecord(input)
    || (input.role !== 'host' && input.role !== 'client')
    || typeof input.deviceId !== 'string' || input.deviceId.length === 0
    || typeof input.name !== 'string' || input.name.length === 0
    || typeof input.platform !== 'string'
    || typeof input.identityKey !== 'string' || input.identityKey.length === 0
    || typeof input.membershipId !== 'string' || input.membershipId.length === 0) {
    invalidResponse('authorized peer')
  }
  const attentionDigest = input.online !== false ? parseAttentionDigest(input.attentionDigest) : undefined
  return {
    deviceId: input.deviceId,
    name: input.name,
    role: input.role,
    platform: input.platform,
    identityKey: input.identityKey,
    membershipId: input.membershipId,
    ...(typeof input.online === 'boolean' ? { online: input.online } : {}),
    ...(typeof input.lastSeenAt === 'number' ? { lastSeenAt: input.lastSeenAt } : {}),
    ...(typeof input.clientVersion === 'string' ? { clientVersion: input.clientVersion } : {}),
    ...(typeof input.harnessVersion === 'string' ? { harnessVersion: input.harnessVersion } : {}),
    ...(attentionDigest !== undefined ? { attentionDigest } : {}),
  }
}

function invalidResponse(name: string): never {
  throw new RemoteApiError('INVALID_MESSAGE', `The server returned invalid ${name} data.`)
}

/**
 * Only same-origin auth entry paths are accepted. This prevents a compromised
 * discovery response from turning the Client into an open request forwarder.
 */
function isAuthEntryPath(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith('/api/v1/auth/') || /[\u0000-\u001f\u007f\s\\#]/u.test(value)) {
    return false
  }
  return !(value.split('?')[0] ?? '').split('/').some(segment => segment === '.' || segment === '..' || segment.includes('%'))
}

/** The QR payload must stay on the configured Server origin and path prefix. */
function sameOriginScanUrl(value: unknown, baseUrl: string): string | undefined {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/u.test(value)) return undefined
  try {
    const normalized = new URL(value).href
    return normalized.startsWith(`${baseUrl}/`) ? normalized : undefined
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function mapStatus(status: number, serverCode: unknown): string {
  if (status === 429) return 'RATE_LIMITED'
  if (typeof serverCode === 'string') return serverCode
  if (status === 401) return 'AUTH_INVALID'
  if (status === 403) return 'AUTH_REQUIRED'
  if (status === 404) return 'DEVICE_NOT_FOUND'
  return status >= 500 ? 'CONNECTION_FAILED' : 'INVALID_MESSAGE'
}
