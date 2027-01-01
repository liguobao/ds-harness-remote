import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { z } from 'zod'
import { MAX_DEVICE_NAME_LENGTH, deviceRegistrationRequestSchema, deviceRefreshRequestSchema, parseWireJson, registerOwnedRoleRequestSchema } from '@ds-harness-remote/protocol'
import { ApiError, Store, equal, hash, redactPersistError, secret } from './store.js'
import { Gateway } from './gateway.js'
import {
  PAIRING_PROTOCOL,
  PAIRING_QR_FORMAT,
  PAIR_PAGE_CSP,
  PAIR_PAGE_HTML,
  PairingService,
  readPairingJsonBody,
  readSinglePairingProofHeader,
} from './pairing.js'
import { P2pSignaling } from './p2p.js'
import { fileP2pHistory, type P2pHistory } from './p2p-history.js'
import { AttentionWebhookDispatcher, type AttentionWebhookOptions } from './attention-webhook.js'
import { buildIceServers, parseIceConfig, type IceConfig } from './ice.js'
import { Logger, type LogLevel } from './logger.js'
import {
  FORCE_TERMINATE_GRACE_MS_RANGE,
  HEARTBEAT_DISCONNECT_MS_MAX,
  HELLO_TIMEOUT_MS_RANGE,
  HEARTBEAT_INTERVAL_MS_RANGE,
  MAX_FRAMES_PER_SEC_RANGE,
  normalizeForceTerminateGraceMs,
  normalizeGatewayOptions,
  normalizeHeartbeatDisconnectMs,
  normalizeHeartbeatIntervalMs,
  normalizeHelloTimeoutMs,
  normalizeMaxFramesPerSec,
  parseAttentionWebhookUrl,
  parseMaxUploadBytes,
} from './config.js'

export interface DevicePairingConfig {
  enabled?: boolean
  createRateLimit?: number
  resolveRateLimit?: number
  requestRateLimit?: number
  maxActiveSessions?: number
}

export interface Config {
  account: string
  password: string
  dataFile: string
  publicUrl: string
  trustedProxyIps?: readonly string[]
  helloTimeoutMs?: number
  webrtcFallbackTimeoutMs?: number
  maxUploadBytes?: number
  webrtcEnabled?: boolean
  heartbeatIntervalMs?: number
  heartbeatDisconnectMs?: number
  forceTerminateGraceMs?: number
  maxFramesPerSec?: number
  logLevel?: LogLevel
  ice?: IceConfig
  p2p?: { enabled: boolean; history?: P2pHistory }
  refreshPolicy?: import('./config.js').RefreshPolicy
  devicePairing?: boolean | DevicePairingConfig
  attentionWebhookUrl?: string
  attentionWebhookOptions?: Omit<AttentionWebhookOptions, 'logger'>
}

/**
 * Timing configuration is normalized in one place (`config.ts`) so the CLI and
 * programmatic callers share the same bounds and fallbacks. These wrappers keep
 * the env-var parsing API used by `main.ts` and the tests, and never echo the
 * offending input in their warnings.
 */
export function parseHelloTimeout(val: string | undefined): number {
  return normalizeHelloTimeoutMs(val)
}

export function parseHeartbeatInterval(val: string | undefined): number {
  return normalizeHeartbeatIntervalMs(val)
}

export function parseHeartbeatDisconnect(val: string | undefined, heartbeatIntervalMs: number = HEARTBEAT_INTERVAL_MS_RANGE.fallback): number {
  return normalizeHeartbeatDisconnectMs(val, heartbeatIntervalMs)
}

export function parseForceTerminateGrace(val: string | undefined): number {
  return normalizeForceTerminateGraceMs(val)
}

export function parseMaxFramesPerSec(val: string | undefined): number {
  return normalizeMaxFramesPerSec(val)
}

export {
  normalizeGatewayOptions,
  normalizeHelloTimeoutMs,
  normalizeHeartbeatIntervalMs,
  normalizeHeartbeatDisconnectMs,
  normalizeForceTerminateGraceMs,
  normalizeMaxFramesPerSec,
  parseAttentionWebhookUrl,
  parseMaxUploadBytes,
  HELLO_TIMEOUT_MS_RANGE,
  HEARTBEAT_INTERVAL_MS_RANGE,
  HEARTBEAT_DISCONNECT_MS_MAX,
  FORCE_TERMINATE_GRACE_MS_RANGE,
  MAX_FRAMES_PER_SEC_RANGE,
}
export type { GatewayTimingOptions, NormalizedGatewayOptions } from './config.js'

const loginSchema = z.object({ email: z.string().min(1).max(254), password: z.string().min(1).max(1024) }).strict()
const publicDir = fileURLToPath(new URL('../dist/public/', import.meta.url))
function readAssets(): Map<string, Buffer> {
  if (!existsSync(publicDir)) return new Map()
  const assets = new Map<string, Buffer>()
  for (const entry of readdirSync(publicDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const file = join(entry.parentPath, entry.name)
    const path = file.slice(publicDir.length).replaceAll('\\', '/')
    assets.set(path, readFileSync(file))
  }
  return assets
}
async function body(req: IncomingMessage): Promise<unknown> {
  if (!req.headers['content-type']?.toLowerCase().startsWith('application/json')) throw new ApiError('INVALID_MESSAGE', 415)
  let length = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    length += chunk.length
    if (length > 16384) throw new ApiError('FRAME_TOO_LARGE', 413)
    chunks.push(chunk)
  }
  try { return parseWireJson(Buffer.concat(chunks)) } catch { throw new ApiError('INVALID_MESSAGE') }
}
/**
 * Normalize one bare IPv4/IPv6 literal to a single canonical form. IPv4-mapped
 * IPv6 addresses (e.g. ::ffff:127.0.0.1) collapse to plain IPv4, so a peer
 * observed through a dual-stack socket and a config entry compare equal.
 * Returns null for anything that is not a single IP literal: hostnames, ports,
 * CIDR ranges, comma-separated lists, bracketed hosts and zone identifiers.
 */
export function normalizeIp(value: string): string | null {
  const family = isIP(value)
  if (family === 4) return value.toLowerCase()
  if (family !== 6) return null
  let canonical: string
  try {
    canonical = new URL(`http://[${value}]/`).hostname.slice(1, -1)
  } catch { return null }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical)
  if (!mapped) return canonical
  const high = Number.parseInt(mapped[1]!, 16), low = Number.parseInt(mapped[2]!, 16)
  return `${high >>> 8}.${high & 0xff}.${low >>> 8}.${low & 0xff}`
}
/** Validate and normalize the trusted proxy list at startup. Empty means disabled. */
export function normalizeTrustedProxyIps(values: readonly string[] = []): ReadonlySet<string> {
  const result = new Set<string>()
  for (const raw of values) {
    const value = raw.trim()
    const normalized = value === '' ? null : normalizeIp(value)
    if (normalized === null) throw new Error(`Invalid DSH_SERVER_TRUSTED_PROXY_IPS entry "${raw}": expected a bare IPv4/IPv6 address (no port, CIDR or hostname).`)
    result.add(normalized)
  }
  return result
}
function readSingleForwardedFor(req: IncomingMessage): string {
  let value: string | undefined
  let count = 0
  const raw = req.rawHeaders
  for (let i = 0; i + 1 < raw.length; i += 2) {
    if (raw[i]!.toLowerCase() !== 'x-forwarded-for') continue
    count++
    value = raw[i + 1]
  }
  if (count !== 1) throw new ApiError('INVALID_MESSAGE')
  return value!
}
/**
 * Resolve the address used for rate limiting. X-Forwarded-For is honored only
 * when the socket peer is a configured trusted proxy; that peer must send one
 * header holding exactly one IP literal, otherwise the request is rejected.
 */
export function clientAddress(req: IncomingMessage, trustedProxyIps: ReadonlySet<string>): string {
  const peer = normalizeIp(req.socket.remoteAddress ?? '')
  if (peer === null) throw new ApiError('INVALID_MESSAGE')
  if (!trustedProxyIps.has(peer)) return peer
  const forwarded = normalizeIp(readSingleForwardedFor(req))
  if (forwarded === null) throw new ApiError('INVALID_MESSAGE')
  return forwarded
}
export function createRemoteServer(config: Config) {
  if (!config.account.trim() || config.password.length < 12) throw new Error('DSH_SERVER_ACCOUNT and DSH_SERVER_PASSWORD (at least 12 characters) are required.')
  const url = new URL(config.publicUrl)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('DSH_SERVER_PUBLIC_URL must be an HTTP(S) origin.')
  const trustedProxyIps = normalizeTrustedProxyIps(config.trustedProxyIps)
  const ice = config.ice ?? parseIceConfig({})
  const attentionWebhookUrl = parseAttentionWebhookUrl(config.attentionWebhookUrl)
  const pairingCfg: DevicePairingConfig = typeof config.devicePairing === 'boolean'
    ? { enabled: config.devicePairing }
    : (config.devicePairing ?? {})
  const pairingEnabled = pairingCfg.enabled !== false
  const store = new Store(config.dataFile, config.account.trim(), config.password, pairingEnabled, config.refreshPolicy)
  const assets = readAssets()
  const sessions = new Map<string, number>()
  const limits = new Map<string, { count: number; until: number }>()
  function rate(key: string, max: number) {
    for (const [k, v] of limits) if (v.until < Date.now()) limits.delete(k)
    let entry = limits.get(key)
    if (!entry) { if (limits.size >= 4096) throw new ApiError('RATE_LIMITED', 429); entry = { count: 0, until: Date.now() + 60_000 }; limits.set(key, entry) }
    if (++entry.count > max) throw new ApiError('RATE_LIMITED', 429)
  }
  function token(req: IncomingMessage): string {
    const authorization = req.headers.authorization
    if (authorization) return authorization.startsWith('Bearer ') ? authorization.slice(7) : ''
    return /(?:^|;\s*)dsh_session=([A-Za-z0-9_-]+)/.exec(req.headers.cookie ?? '')?.[1] ?? ''
  }
  function accountAuth(req: IncomingMessage) {
    const key = hash(token(req))
    if ((sessions.get(key) ?? 0) <= Date.now()) { sessions.delete(key); throw new ApiError('ACCOUNT_AUTH_REQUIRED', 401) }
  }
  function deviceAuth(req: IncomingMessage) {
    if (!req.headers.authorization?.startsWith('Bearer ')) throw new ApiError('AUTH_REQUIRED', 401)
    return store.authenticate(req.headers.authorization.slice(7))
  }
  function cookie(value: string, age: number): string { return `dsh_session=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${url.protocol === 'https:' ? '; Secure' : ''}` }
  const profile = () => ({ account: store.account, profile: { displayName: store.account }, isAdmin: false })
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
    void route(req, res).catch(error => {
      if (res.headersSent || res.destroyed) return
      const e = error instanceof ApiError ? error : error instanceof z.ZodError ? new ApiError('INVALID_MESSAGE') : new ApiError('INTERNAL_ERROR', 500)
      if (e.status === 429) res.setHeader('Retry-After', '60')
      json(res, e.status, { error: { code: e.code, message: e.code, requestId: randomUUID(), retryable: e.status === 429 || e.status >= 500 } })
    })
  })
  const logger = new Logger('server', config.logLevel ?? 'info')
  store.onPersistError = error => logger.error('store_save_failed', redactPersistError(error))
  const attentionWebhook = attentionWebhookUrl
    ? new AttentionWebhookDispatcher(attentionWebhookUrl, {
        ...config.attentionWebhookOptions,
        logger: logger.child('attention-webhook'),
      })
    : undefined
  // Normalize at this boundary as well: a programmatic caller may pass NaN,
  // Infinity or a negative value straight through the Config object.
  const timing = normalizeGatewayOptions({
    helloTimeoutMs: config.helloTimeoutMs,
    heartbeatIntervalMs: config.heartbeatIntervalMs,
    heartbeatDisconnectMs: config.heartbeatDisconnectMs,
    forceTerminateGraceMs: config.forceTerminateGraceMs,
  })
  const p2p = config.p2p?.enabled === true
    ? new P2pSignaling(ice.stunUrls, config.p2p.history ?? fileP2pHistory(config.dataFile), req => clientAddress(req, trustedProxyIps))
    : undefined
  const pairingCreateRateLimit = pairingCfg.createRateLimit ?? 5
  const pairingResolveRateLimit = pairingCfg.resolveRateLimit ?? 30
  const pairingRequestRateLimit = pairingCfg.requestRateLimit ?? 120
  const pairing = pairingEnabled
    ? new PairingService(store, { maxActiveSessions: pairingCfg.maxActiveSessions })
    : undefined
  const gateway = new Gateway(server, store, url.origin, {
    p2p,
    ...timing,
    webrtcFallbackTimeoutMs: config.webrtcFallbackTimeoutMs,
    maxUploadBytes: config.maxUploadBytes,
    webrtcEnabled: config.webrtcEnabled,
    maxFramesPerSec: normalizeMaxFramesPerSec(config.maxFramesPerSec),
    logLevel: config.logLevel,
    logger: logger.child('gateway'),
    turnEnabled: ice.turnUrls.length > 0,
    onAttentionSignal: attentionWebhook
      ? (hostId, hostName, digest) => attentionWebhook.notify(hostId, hostName, digest)
      : undefined,
    onAttentionClear: attentionWebhook
      ? hostId => attentionWebhook.cancel(hostId)
      : undefined,
  })
  function descriptor(d: ReturnType<Store['get']>, membershipId?: string) {
    const attentionDigest = gateway.attentionDigest(d.descriptor.deviceId)
    return {
      ...d.descriptor,
      membershipId: membershipId ?? `account:${hash(store.ownerOf(d)).slice(0, 16)}`,
      online: gateway.peers.has(d.descriptor.deviceId),
      lastSeenAt: d.lastSeenAt,
      ...(attentionDigest !== undefined ? { attentionDigest } : {}),
    }
  }
  async function route(req: IncomingMessage, res: ServerResponse) {
    const requestUrl = new URL(req.url ?? '/', url)
    const path = requestUrl.pathname
    const method = req.method
    if (req.headers.origin && req.headers.origin !== url.origin) throw new ApiError('AUTH_INVALID', 403)
    if (req.headers['sec-fetch-site'] === 'cross-site') throw new ApiError('AUTH_INVALID', 403)
    if (method === 'GET' && path === '/pair' && pairingEnabled) {
      res.setHeader('Content-Security-Policy', PAIR_PAGE_CSP)
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end(PAIR_PAGE_HTML)
      return
    }
    const staticAsset = path.startsWith('/assets/') || ['/icon.png', '/brand-whale.webp', '/landing-atmosphere.webp'].includes(path)
    // SPA fallback: any GET that is not API / WebSocket / health-check returns index.html.
    // Without this, refreshing a client route such as /app/remote hits the unknown-method branch and yields METHOD_NOT_FOUND.
    const spaRoute = method === 'GET' && !staticAsset && !path.startsWith('/api/') && !path.startsWith('/ws/') && !['/health', '/healthz', '/ready'].includes(path)
    if (method === 'GET' && (spaRoute || staticAsset)) {
      const name = staticAsset ? path.slice(1) : 'index.html'
      const asset = assets.get(name)
      if (!asset) throw new ApiError('METHOD_NOT_FOUND', 404)
      const contentType = name.endsWith('.js') ? 'text/javascript; charset=utf-8' : name.endsWith('.css') ? 'text/css; charset=utf-8' : name.endsWith('.png') ? 'image/png' : name.endsWith('.webp') ? 'image/webp' : 'text/html; charset=utf-8'
      if (!staticAsset) res.setHeader('Cache-Control', 'no-cache')
      res.setHeader('Content-Type', contentType)
      res.end(asset); return
    }
    if (method === 'GET' && (path === '/health' || path === '/healthz' || path === '/ready')) { json(res, 200, { status: 'ok' }); return }
    const client = clientAddress(req, trustedProxyIps)
    rate(`api:${client}`, 240)
    if (method === 'GET' && path === '/api/v1/auth/oauth/providers') {
      json(res, 200, {
        items: [],
        capabilities: pairingEnabled
          ? { devicePairing: PAIRING_PROTOCOL, devicePairingQr: PAIRING_QR_FORMAT }
          : {},
      })
      return
    }
    if (pairing && method === 'POST' && path === '/api/v1/device-pairing/sessions') {
      rate(`pairing-create:${client}`, pairingCreateRateLimit)
      const { parsed } = await readPairingJsonBody(req)
      json(res, 200, await pairing.createSession(parsed))
      return
    }
    if (pairing && method === 'POST' && path === '/api/v1/device-pairing/resolve') {
      rate(`pairing-resolve:${client}`, pairingResolveRateLimit)
      const { parsed } = await readPairingJsonBody(req)
      json(res, 200, pairing.resolveTicket(parsed))
      return
    }
    const pairingActionMatch = pairing && method === 'POST'
      ? /^\/api\/v1\/device-pairing\/sessions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(claim|host\/status|mobile\/status|host\/confirm|host\/cancel|mobile\/cancel)$/.exec(path)
      : null
    if (pairing && pairingActionMatch) {
      rate(`pairing-req:${client}`, pairingRequestRateLimit)
      const sessionId = pairingActionMatch[1]!
      const action = pairingActionMatch[2]!
      const { rootJsonText, parsed } = await readPairingJsonBody(req)
      const proof = readSinglePairingProofHeader(req)
      if (action === 'claim') {
        json(res, 200, await pairing.claim(sessionId, path, rootJsonText, parsed, proof))
        return
      }
      if (action === 'host/status' || action === 'mobile/status') {
        const side = action === 'host/status' ? 'host' : 'mobile'
        json(res, 200, pairing.status(sessionId, side, path, rootJsonText, parsed, proof))
        return
      }
      if (action === 'host/confirm') {
        json(res, 200, await pairing.confirm(sessionId, path, rootJsonText, parsed, proof))
        return
      }
      const side = action === 'host/cancel' ? 'host' : 'mobile'
      json(res, 200, await pairing.cancel(sessionId, side, path, rootJsonText, parsed, proof))
      return
    }
    if (method === 'GET' && path === '/api/v1/device-memberships') {
      const source = deviceAuth(req)
      const rawLimit = requestUrl.searchParams.get('limit')
      let limit = 50
      if (rawLimit !== null) {
        if (!/^\d+$/.test(rawLimit)) throw new ApiError('INVALID_MESSAGE', 422)
        limit = Number(rawLimit)
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new ApiError('INVALID_MESSAGE', 422)
      }
      const rawCursor = requestUrl.searchParams.get('cursor') ?? undefined
      if (rawCursor !== undefined && (rawCursor.length === 0 || rawCursor.length > 256)) {
        throw new ApiError('INVALID_MESSAGE', 422)
      }
      json(res, 200, store.listMemberships(source.descriptor.deviceId, limit, rawCursor))
      return
    }
    const membershipDeleteMatch = /^\/api\/v1\/device-memberships\/([^/]+)$/.exec(path)
    if (method === 'DELETE' && membershipDeleteMatch) {
      const selfId = deviceAuth(req).descriptor.deviceId
      await store.revokeMembership(selfId, membershipDeleteMatch[1]!, {
        authorize: () => {
          if (deviceAuth(req).descriptor.deviceId !== selfId) throw new ApiError('AUTH_INVALID', 401)
        },
      })
      json(res, 200, { status: 'revoked' })
      return
    }
    if (method === 'POST' && path === '/api/v1/auth/login') {
      rate(`login:${client}`, 20)
      const credentials = loginSchema.parse(await body(req))
      if (!equal(credentials.email.trim(), store.account) || !equal(credentials.password, config.password)) throw new ApiError('AUTH_INVALID', 401)
      for (const [key, expires] of sessions) if (expires <= Date.now()) sessions.delete(key)
      if (sessions.size >= 256) throw new ApiError('RATE_LIMITED', 429)
      const value = secret(), expiresAt = Date.now() + 8 * 3600_000
      sessions.set(hash(value), expiresAt)
      res.setHeader('Set-Cookie', cookie(value, 8 * 3600))
      json(res, 200, { ...profile(), token: value, expiresAt }); return
    }
    if (method === 'GET' && path === '/api/v1/auth/me') { accountAuth(req); json(res, 200, profile()); return }
    if (method === 'POST' && path === '/api/v1/auth/logout') {
      sessions.delete(hash(token(req))); res.setHeader('Set-Cookie', cookie('', 0)); json(res, 200, { status: 'ok' }); return
    }
    if (method === 'GET' && path === '/api/v1/account/devices') {
      accountAuth(req); json(res, 200, { items: store.listForAccount(store.account).map(d => descriptor(d)), serverUrl: url.origin, transport: gateway.webrtcEnabled ? 'webrtc' : 'relay' }); return
    }
    const accountDeviceMatch = /^\/api\/v1\/account\/devices\/([^/]+)$/.exec(path)
    if (method === 'PATCH' && accountDeviceMatch) {
      const targetId = accountDeviceMatch[1]!
      const authorizePatch = () => {
        if ((sessions.get(hash(token(req))) ?? 0) <= Date.now()) {
          const source = deviceAuth(req)
          if (source.descriptor.role !== 'client'
            || store.isPairingRestricted(source)
            || store.accountKindOf(source) !== 'standard'
            || !store.membershipFor(source.descriptor.deviceId, targetId)) {
            throw new ApiError('MEMBERSHIP_REQUIRED', 403)
          }
        } else {
          const target = store.get(targetId)
          if (store.ownerOf(target) !== store.account) throw new ApiError('DEVICE_NOT_FOUND', 404)
        }
        if (store.get(targetId).descriptor.role !== 'host') throw new ApiError('MEMBERSHIP_REQUIRED', 403)
      }
      authorizePatch()
      const { name } = z.object({ name: z.string().trim().min(1)
        .refine(value => Buffer.byteLength(value) <= MAX_DEVICE_NAME_LENGTH) }).parse(await body(req))
      await store.rename(targetId, name, { authorize: authorizePatch })
      json(res, 200, { name }); return
    }
    if (method === 'DELETE' && accountDeviceMatch) {
      const targetId = accountDeviceMatch[1]!
      const authorizeDelete = () => {
        accountAuth(req)
        if (store.ownerOf(store.get(targetId)) !== store.account) throw new ApiError('DEVICE_NOT_FOUND', 404)
      }
      authorizeDelete()
      await store.revoke(targetId, { authorize: authorizeDelete })
      json(res, 200, { status: 'revoked' }); return
    }
    if (method === 'POST' && (path === '/api/v1/devices/register' || path === '/api/v1/devices/register-owned-role')) {
      const isOwnedRole = path === '/api/v1/devices/register-owned-role'
      if (isOwnedRole) deviceAuth(req)
      else accountAuth(req)
      const { device } = (isOwnedRole ? registerOwnedRoleRequestSchema : deviceRegistrationRequestSchema).parse(await body(req))
      const authorizeRegister = () => {
        if (isOwnedRole) {
          const source = deviceAuth(req)
          if (store.isPairingRestricted(source) || store.isInboundOnly(source) || store.accountKindOf(source) === 'device_only') {
            throw new ApiError('DEVICE_SCOPE_REQUIRED', 403)
          }
          if (source.descriptor.deviceId === device.deviceId || source.descriptor.role === device.role || source.descriptor.identityKey === device.identityKey) {
            throw new ApiError('INVALID_MESSAGE', 409)
          }
        } else {
          accountAuth(req)
        }
      }
      authorizeRegister()
      json(res, 200, await store.register(device, { allowExisting: !isOwnedRole, authorize: authorizeRegister })); return
    }
    if (method === 'POST' && path === '/api/v1/devices/reauthorize') {
      accountAuth(req)
      const { device } = deviceRegistrationRequestSchema.parse(await body(req))
      json(res, 200, await store.reauthorize(device, () => accountAuth(req))); return
    }
    if (method === 'POST' && path === '/api/v1/auth/refresh') {
      const data = deviceRefreshRequestSchema.parse(await body(req))
      json(res, 200, await store.refresh(data.deviceId, data.refreshToken)); return
    }
    if (method === 'DELETE' && path === '/api/v1/devices/self') {
      const selfId = deviceAuth(req).descriptor.deviceId
      await store.revoke(selfId, {
        authorize: () => {
          if (deviceAuth(req).descriptor.deviceId !== selfId) throw new ApiError('AUTH_INVALID', 401)
        },
      })
      json(res, 200, { status: 'revoked' }); return
    }
    if (method === 'GET' && path === '/api/v1/me') { json(res, 200, descriptor(deviceAuth(req))); return }
    if (method === 'GET' && path === '/api/v1/turn/credentials') {
      const source = deviceAuth(req)
      const connectionId = requestUrl.searchParams.get('connection_id') ?? ''
      if (!connectionId || connectionId.length > 128) throw new ApiError('INVALID_MESSAGE')
      if (!gateway.authorizeIce(source.descriptor.deviceId, connectionId)) throw new ApiError('CONNECTION_NOT_FOUND', 404)
      json(res, 200, { iceServers: buildIceServers(ice, source.descriptor.deviceId) }); return
    }
    if (method === 'GET' && path === '/api/v1/device-directory') {
      const source = deviceAuth(req)
      const items = store.listVisibleHosts(source.descriptor.deviceId)
        .map(({ device, membershipId }) => descriptor(device, membershipId))
      // Self-hosted memberships can be revoked, but cannot be temporarily suspended.
      json(res, 200, { items, unavailableDeviceIds: [] }); return
    }
    if (method === 'GET' && path === '/api/v1/devices') {
      const source = deviceAuth(req)
      const items = store.listVisibleHosts(source.descriptor.deviceId).map(({ device: d, membershipId }) => {
        const { identityKey: _key, ...item } = descriptor(d, membershipId)
        return item
      })
      json(res, 200, { items, nextCursor: null }); return
    }
    const renameMatch = /^\/api\/v1\/devices\/([^/]+)\/name$/.exec(path)
    if (method === 'POST' && renameMatch) {
      const targetId = renameMatch[1]!
      const authorizeRename = () => {
        accountAuth(req)
        if (store.ownerOf(store.get(targetId)) !== store.account) throw new ApiError('DEVICE_NOT_FOUND', 404)
      }
      authorizeRename()
      const { name } = z.object({ name: z.string().trim().min(1).max(80) }).parse(await body(req))
      const updated = await store.rename(targetId, name, { authorize: authorizeRename })
      json(res, 200, descriptor(updated)); return
    }
    const match = /^\/api\/v1\/devices\/([^/]+)(\/presence)?$/.exec(path)
    if (method === 'GET' && match) {
      const source = deviceAuth(req)
      const rawTarget = store.getRaw(match[1]!)
      if (!rawTarget) throw new ApiError('DEVICE_NOT_FOUND', 404)
      if (rawTarget.revoked) throw new ApiError('MEMBERSHIP_REQUIRED', 403)
      const target = store.get(rawTarget.descriptor.deviceId)
      const membership = store.membershipFor(source.descriptor.deviceId, target.descriptor.deviceId)
      if (!membership) throw new ApiError('MEMBERSHIP_REQUIRED', 403)
      const d = descriptor(target, membership.membershipId)
      json(res, 200, match[2]
        ? {
            deviceId: d.deviceId,
            online: d.online,
            lastSeenAt: d.lastSeenAt,
            ...(d.attentionDigest !== undefined ? { attentionDigest: d.attentionDigest } : {}),
          }
        : d); return
    }
    throw new ApiError('METHOD_NOT_FOUND', 404)
  }
  return {
    server, store, gateway, logger,
    close: async () => {
      attentionWebhook?.close()
      gateway.close()
      const p2pClosed = p2p?.close()
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      await pairing?.close()
      await Promise.all([store.flush(), p2pClosed])
    },
  }
}
function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value))
}
