import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { accountDeviceDescriptorSchema, type AccountDeviceDescriptor } from '@dsh-remote/protocol'
import { z } from 'zod'

export class ApiError extends Error {
  constructor(readonly code: string, readonly status = 400) { super(code) }
}
export const hash = (value: string): string => createHash('sha256').update(value).digest('hex')
export const secret = (): string => randomBytes(32).toString('base64url')
export const equal = (left: string, right: string): boolean => timingSafeEqual(Buffer.from(hash(left)), Buffer.from(hash(right)))
const tokenSchema = z.object({
  kind: z.enum(['access', 'refresh']), deviceId: z.string(), expires: z.number(), used: z.boolean(),
  // Account that owns this token. Optional in the schema so state written by
  // older builds (or hand-edited filler rows in tests) still parses; missing
  // values are normalized to the owning device's account on load.
  account: z.string().optional(),
  recovery: z.object({ nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/), accessExpires: z.number().int().positive() }).optional(),
})
const savedDeviceSchema = z.object({
  descriptor: accountDeviceDescriptorSchema, revoked: z.boolean(), lastSeenAt: z.number(),
  // Account that owns this device. Optional in the schema for the same
  // reason as tokens; missing values are normalized on load / migration.
  account: z.string().optional(),
})
const accountSchema = z.object({ salt: z.string(), verifier: z.string(), isAdmin: z.boolean(), createdAt: z.number() })
const stateSchemaV2 = z.object({ version: z.literal(2), accounts: z.record(z.string(), accountSchema), devices: z.record(z.string(), savedDeviceSchema), tokens: z.record(z.string(), tokenSchema) })
const stateSchemaV1 = z.object({ version: z.literal(1), account: z.string(), salt: z.string(), verifier: z.string(), devices: z.record(z.string(), savedDeviceSchema), tokens: z.record(z.string(), tokenSchema) })
type SavedDevice = z.infer<typeof savedDeviceSchema> & { account: string }
type SavedToken = z.infer<typeof tokenSchema> & { account: string }
type AccountRecord = z.infer<typeof accountSchema>
export interface AccountInfo { email: string; isAdmin: boolean; createdAt: number; deviceCount: number }

// Domain-separated HMACs keyed by the presented bearer, NOT its stored digest.
// The nonce alone cannot recover credentials from a copy of state.json.
function successor(token: string, nonce: string, deviceId: string) {
  const derive = (kind: string) => createHmac('sha256', token)
    .update(JSON.stringify(['ds-harness-remote/refresh/v1', deviceId, nonce, kind])).digest('base64url')
  return { accessToken: derive('access'), refreshToken: derive('refresh') }
}

function verifierFor(password: string, salt: string): string {
  return scryptSync(password, salt, 32).toString('hex')
}

function verifierMatches(password: string, record: AccountRecord): boolean {
  const candidate = verifierFor(password, record.salt)
  if (candidate.length !== record.verifier.length) return false
  return timingSafeEqual(Buffer.from(candidate), Buffer.from(record.verifier))
}

/**
 * Multi-account store (fork divergence from upstream single-account design).
 *
 * State is version 2: an `accounts` table (email -> salt + scrypt verifier +
 * admin flag; passwords are never stored) owns devices and tokens. Every
 * device and token carries the email of its owning account, and every lookup
 * that takes an account refuses cross-account rows as DEVICE_NOT_FOUND so
 * one account can never learn that another account's device exists.
 *
 * Migration: a version 1 file is converted in place on first load. The v1
 * account becomes the first admin account, reusing its salt and verifier
 * verbatim (the password itself is never needed), and every existing device
 * and token is assigned to it. Nothing is revoked and no password changes.
 *
 * The constructor's (account, password) pair is only a bootstrap: it creates
 * the first admin account when the store has no accounts at all. Once
 * accounts exist, the environment values are ignored — changing them must
 * never wipe devices or tokens.
 */
export class Store {
  private state: z.infer<typeof stateSchemaV2>
  onInvalidate: (id: string) => void = () => {}
  constructor(private readonly file: string, private readonly bootstrapAccount: string, bootstrapPassword: string) {
    const raw = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined
    if (raw === undefined) {
      const salt = secret()
      this.state = {
        version: 2,
        accounts: { [bootstrapAccount]: { salt, verifier: verifierFor(bootstrapPassword, salt), isAdmin: true, createdAt: Date.now() } },
        devices: {}, tokens: {},
      }
    } else {
      const v2 = stateSchemaV2.safeParse(raw)
      if (v2.success) {
        this.state = v2.data as z.infer<typeof stateSchemaV2>
      } else {
        const v1 = stateSchemaV1.parse(raw)
        const createdAt = Date.now()
        this.state = {
          version: 2,
          accounts: { [v1.account]: { salt: v1.salt, verifier: v1.verifier, isAdmin: true, createdAt } },
          devices: Object.fromEntries(Object.entries(v1.devices).map(([id, d]) => [id, { ...d, account: d.account ?? v1.account }])),
          tokens: Object.fromEntries(Object.entries(v1.tokens).map(([key, t]) => [key, { ...t, account: t.account ?? v1.account }])),
        }
      }
      // Normalize rows that predate the account field (e.g. filler rows in
      // tests): a token belongs to its device's account.
      if (Object.keys(this.state.accounts).length === 0) {
        const salt = secret()
        this.state.accounts[bootstrapAccount] = { salt, verifier: verifierFor(bootstrapPassword, salt), isAdmin: true, createdAt: Date.now() }
      }
      for (const d of Object.values(this.state.devices)) if (!d.account) d.account = Object.keys(this.state.accounts)[0]!
      for (const t of Object.values(this.state.tokens)) {
        if (!t.account) t.account = this.state.devices[t.deviceId]?.account ?? Object.keys(this.state.accounts)[0]!
      }
    }
    this.save()
  }
  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, JSON.stringify(this.state), { mode: 0o600 })
    renameSync(tmp, this.file)
  }

  // -- accounts -----------------------------------------------------------
  verifyAccount(email: string, password: string): { email: string; isAdmin: boolean } | null {
    const record = this.state.accounts[email.trim()]
    if (!record || !verifierMatches(password, record)) return null
    return { email: email.trim(), isAdmin: record.isAdmin }
  }
  accountExists(email: string): boolean {
    return Object.hasOwn(this.state.accounts, email.trim())
  }
  isAdmin(email: string): boolean {
    return this.state.accounts[email.trim()]?.isAdmin ?? false
  }
  listAccounts(): AccountInfo[] {
    return Object.entries(this.state.accounts).map(([email, record]) => ({
      email, isAdmin: record.isAdmin, createdAt: record.createdAt,
      deviceCount: Object.values(this.state.devices).filter(d => !d.revoked && d.account === email).length,
    }))
  }
  createAccount(email: string, password: string, isAdmin = false): { email: string; isAdmin: boolean } {
    const key = email.trim()
    if (password.length < 12) throw new ApiError('INVALID_MESSAGE', 400)
    if (Object.hasOwn(this.state.accounts, key)) throw new ApiError('ACCOUNT_EXISTS', 409)
    const salt = secret()
    this.state.accounts[key] = { salt, verifier: verifierFor(password, salt), isAdmin, createdAt: Date.now() }
    this.save()
    return { email: key, isAdmin }
  }
  changePassword(email: string, newPassword: string): void {
    const key = email.trim()
    const record = this.state.accounts[key]
    if (!record) throw new ApiError('ACCOUNT_NOT_FOUND', 404)
    if (newPassword.length < 12) throw new ApiError('INVALID_MESSAGE', 400)
    const salt = secret()
    record.salt = salt
    record.verifier = verifierFor(newPassword, salt)
    this.save()
  }
  deleteAccount(email: string, callerEmail: string): void {
    const key = email.trim()
    if (!Object.hasOwn(this.state.accounts, key)) throw new ApiError('ACCOUNT_NOT_FOUND', 404)
    if (key === callerEmail.trim()) throw new ApiError('ACCOUNT_DELETE_FORBIDDEN', 403)
    const admins = Object.values(this.state.accounts).filter(a => a.isAdmin)
    if (this.state.accounts[key]!.isAdmin && admins.length <= 1) throw new ApiError('LAST_ADMIN', 409)
    for (const d of Object.values(this.state.devices)) if (d.account === key) { d.revoked = true; this.invalidate(d.descriptor.deviceId) }
    delete this.state.accounts[key]
    this.save()
  }

  // -- devices ------------------------------------------------------------
  get(id: string, account?: string): SavedDevice {
    const d = Object.hasOwn(this.state.devices, id) ? this.state.devices[id] : undefined
    if (!d) throw new ApiError('DEVICE_NOT_FOUND', 404)
    // Cross-account rows are reported as not found: existence must not leak.
    if (account !== undefined && d.account !== account) throw new ApiError('DEVICE_NOT_FOUND', 404)
    if (d.revoked) throw new ApiError('DEVICE_REVOKED', 403)
    return d as SavedDevice
  }
  list(account?: string): SavedDevice[] {
    return (Object.values(this.state.devices) as SavedDevice[])
      .filter(d => !d.revoked && (account === undefined || d.account === account))
  }
  register(descriptor: AccountDeviceDescriptor, account?: string): ReturnType<Store['issue']> {
    const owner = account ?? this.bootstrapAccount
    const old = this.state.devices[descriptor.deviceId]
    if (old?.revoked) throw new ApiError('DEVICE_REVOKED', 403)
    if (old && (old.account !== owner || old.descriptor.identityKey !== descriptor.identityKey || old.descriptor.role !== descriptor.role)) throw new ApiError('PEER_IDENTITY_MISMATCH', 409)
    if (!old && this.list(owner).length >= 256) throw new ApiError('RATE_LIMITED', 429)
    this.state.devices[descriptor.deviceId] = { descriptor, revoked: false, lastSeenAt: old?.lastSeenAt ?? 0, account: owner }
    this.invalidate(descriptor.deviceId)
    return this.issue(descriptor.deviceId, owner)
  }
  private issue(deviceId: string, account: string, refreshTokenExpiresAt = Date.now() + 30 * 86400_000, previous?: { token: string; record: z.infer<typeof tokenSchema> }) {
    const tokens = { ...this.state.tokens }
    for (const [key, value] of Object.entries(tokens)) if (value.expires <= Date.now()) delete tokens[key]
    if (Object.keys(tokens).length + 2 > 16384) throw new ApiError('RATE_LIMITED', 429)
    const accessTokenExpiresAt = Date.now() + 60 * 60_000
    const nonce = secret()
    const { accessToken, refreshToken } = previous
      ? successor(previous.token, nonce, deviceId)
      : { accessToken: secret(), refreshToken: secret() }
    if (previous) tokens[hash(previous.token)] = {
      ...previous.record, account, used: true, recovery: { nonce, accessExpires: accessTokenExpiresAt },
    }
    tokens[hash(accessToken)] = { kind: 'access', deviceId, account, expires: accessTokenExpiresAt, used: false }
    tokens[hash(refreshToken)] = { kind: 'refresh', deviceId, account, expires: refreshTokenExpiresAt, used: false }
    const before = this.state.tokens
    this.state.tokens = tokens
    // Commit consumption, recovery metadata and the successor together. A failed
    // write must leave the previous token usable both in memory and after restart.
    try { this.save() } catch (error) { this.state.tokens = before; throw error }
    return { accessToken, refreshToken, accessTokenExpiresAt, refreshTokenExpiresAt }
  }
  authenticate(token: string): SavedDevice {
    const record = this.state.tokens[hash(token)]
    if (!record || record.kind !== 'access') throw new ApiError('AUTH_INVALID', 401)
    if (record.expires <= Date.now()) throw new ApiError('TOKEN_EXPIRED', 401)
    const device = this.get(record.deviceId)
    if (record.account !== device.account) throw new ApiError('AUTH_INVALID', 401)
    return device
  }
  refresh(deviceId: string, token: string) {
    const device = this.get(deviceId)
    const record = this.state.tokens[hash(token)]
    if (!record || record.kind !== 'refresh' || record.deviceId !== deviceId || record.account !== device.account) throw new ApiError('AUTH_INVALID', 401)
    if (record.expires <= Date.now()) throw new ApiError('TOKEN_EXPIRED', 401)
    if (!record.used) return this.issue(deviceId, device.account, record.expires, { token, record })
    // Legacy consumed tokens have no recovery record. Reject them without
    // invalidating credentials that may already be in use by this device.
    if (!record.recovery) throw new ApiError('AUTH_INVALID', 401)
    const pair = successor(token, record.recovery.nonce, deviceId)
    const next = this.state.tokens[hash(pair.refreshToken)]
    if (!next || next.kind !== 'refresh' || next.deviceId !== deviceId || next.account !== device.account || next.expires !== record.expires) {
      throw new ApiError('INTERNAL_ERROR', 503)
    }
    if (next.used) throw new ApiError('AUTH_INVALID', 401)
    const access = this.state.tokens[hash(pair.accessToken)]
    if (access ? access.kind !== 'access' || access.deviceId !== deviceId || access.account !== device.account || access.expires !== record.recovery.accessExpires
      : record.recovery.accessExpires > Date.now()) throw new ApiError('INTERNAL_ERROR', 503)
    // Return the original expiry, including an expired access bearer. The
    // recovered, still-valid refresh token can then rotate normally.
    return { ...pair, accessTokenExpiresAt: record.recovery.accessExpires, refreshTokenExpiresAt: next.expires }
  }
  invalidate(deviceId: string, account?: string): void {
    for (const [key, value] of Object.entries(this.state.tokens)) {
      if (value.deviceId === deviceId && (account === undefined || value.account === account)) delete this.state.tokens[key]
    }
    this.onInvalidate(deviceId)
    this.save()
  }
  revoke(id: string, account?: string): void { this.get(id, account).revoked = true; this.invalidate(id, account) }
  rename(id: string, name: string, account?: string): void {
    this.get(id, account).descriptor.name = name
    this.save()
  }
  touch(id: string, account?: string, clientVersion?: string, harnessVersion?: string): void {
    const d = this.get(id, account)
    d.lastSeenAt = Date.now()
    if (clientVersion) d.descriptor.clientVersion = clientVersion.slice(0, 64)
    if (d.descriptor.role === 'host' && harnessVersion) d.descriptor.harnessVersion = harnessVersion.slice(0, 64)
    this.save()
  }
}
