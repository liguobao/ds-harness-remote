import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import {
  accountDeviceDescriptorSchema,
  MAX_DEVICE_NAME_LENGTH,
  MAX_DEVICE_VERSION_LENGTH,
  type AccountDeviceDescriptor,
} from '@ds-harness-remote/protocol'
import { z } from 'zod'
import type { PairingSession } from './pairing.js'

const TOKEN_SERIALIZE_CHUNK_SIZE = 512
const TOUCH_DEBOUNCE_MS = 250
const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9]{0,31}$/
const SAFE_ERROR_CODE = /^[A-Z0-9_]{1,32}$/
const MAX_SPENT_REFRESH_ANCESTORS = 4

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value
  let end = 0
  let bytes = 0
  for (const ch of value) {
    const charBytes = Buffer.byteLength(ch, 'utf8')
    if (bytes + charBytes > maxBytes) break
    end += ch.length
    bytes += charBytes
  }
  return value.slice(0, end)
}

export function redactPersistError(error: unknown): { errorName: string; errorCode?: string } {
  let errorName = 'Error'
  try {
    const name = error instanceof Error ? error.name : undefined
    if (typeof name === 'string' && SAFE_ERROR_NAME.test(name)) errorName = name
  } catch {
    errorName = 'Error'
  }
  let errorCode: string | undefined
  try {
    const code = (error as { code?: unknown } | null | undefined)?.code
    if (typeof code === 'string' && SAFE_ERROR_CODE.test(code)) errorCode = code
  } catch {
    errorCode = undefined
  }
  return errorCode !== undefined ? { errorName, errorCode } : { errorName }
}

export class ApiError extends Error {
  constructor(readonly code: string, readonly status = 400) { super(code) }
}
export const hash = (value: string): string => createHash('sha256').update(value).digest('hex')
export const secret = (): string => randomBytes(32).toString('base64url')
export const equal = (left: string, right: string): boolean => timingSafeEqual(Buffer.from(hash(left)), Buffer.from(hash(right)))
const tokenSchema = z.object({
  kind: z.enum(['access', 'refresh']), deviceId: z.string(), expires: z.number(), used: z.boolean(),
  recovery: z.object({ nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/), accessExpires: z.number().int().positive() }).optional(),
})
const savedDeviceSchema = z.object({
  descriptor: accountDeviceDescriptorSchema,
  revoked: z.boolean(),
  lastSeenAt: z.number(),
  ownerAccount: z.string().min(1).max(320).optional(),
  accountKind: z.enum(['standard', 'device_only']).optional(),
  pairingRestricted: z.boolean().optional(),
  inboundOnly: z.boolean().optional(),
})
const savedMembershipSchema = z.object({
  membershipId: z.string().min(1).max(128),
  hostDeviceId: z.string().min(1).max(128),
  clientDeviceId: z.string().min(1).max(128),
  ownerAccount: z.string().min(1).max(320),
  authorizedAt: z.number().int().nonnegative().safe(),
  revoked: z.boolean(),
})
const stateSchema = z.object({
  // V1 readers discard unknown fields on startup, including every access restriction.
  version: z.union([z.literal(1), z.literal(2)]),
  pairings: z.record(z.string().uuid(), z.string()).optional(),
  account: z.string(),
  salt: z.string(),
  verifier: z.string(),
  devices: z.record(z.string(), savedDeviceSchema),
  memberships: z.record(z.string(), savedMembershipSchema).optional(),
  tokens: z.record(z.string(), tokenSchema),
})
export type SavedDevice = z.infer<typeof savedDeviceSchema>
export type SavedMembership = z.infer<typeof savedMembershipSchema>
type SavedToken = z.infer<typeof tokenSchema>
type SaveSnapshot = {
  pairings?: Record<string, string>
  devices?: Record<string, SavedDevice>
  memberships?: Record<string, SavedMembership>
  tokens?: Record<string, SavedToken>
}
type SaveOptions = { fromTouchTimer?: boolean }
export type IssuedTokens = { accessToken: string; refreshToken: string; accessTokenExpiresAt: number; refreshTokenExpiresAt: number }

export interface PairingDeviceInput {
  deviceId: string
  name: string
  role: 'host' | 'client'
  platform: string
  identityKey: string
  clientVersion: string | null
  harnessVersion: string | null
}

export interface PairingSideCredentials {
  account: string
  accountKind: 'standard' | 'device_only'
  device: PairingDeviceInput
  inboundOnly: boolean
  pairingRestricted: boolean
  tokens: IssuedTokens
}

export type CompletePairingResult =
  | { ok: true; membershipId: string; hostCredentials: PairingSideCredentials; mobileCredentials: PairingSideCredentials }
  | { ok: false; failureReason: string }

function membershipKey(hostDeviceId: string, clientDeviceId: string): string {
  return `${hostDeviceId}:${clientDeviceId}`
}

// Domain-separated HMACs keyed by the presented bearer, NOT its stored digest.
// The nonce alone cannot recover credentials from a copy of state.json.
function successor(token: string, nonce: string, deviceId: string) {
  const derive = (kind: string) => createHmac('sha256', token)
    .update(JSON.stringify(['ds-harness-remote/refresh/v1', deviceId, nonce, kind])).digest('base64url')
  return { accessToken: derive('access'), refreshToken: derive('refresh') }
}

/** Single-process store. Pairing recovery records are sealed separately from token digests. */
export class Store {
  private state: z.infer<typeof stateSchema>
  private readonly pairingKey: Buffer
  private writeQueue: Promise<void> = Promise.resolve()
  private touchTimer: ReturnType<typeof setTimeout> | undefined
  private touchDirty = false
  onInvalidate: (id: string) => void = () => {}
  onRevokePair: (hostId: string, clientId: string) => void = () => {}
  onPersistError: (error: unknown) => void = error => {
    const { errorName, errorCode } = redactPersistError(error)
    console.error('Store background save failed:', errorCode ? `${errorName} (${errorCode})` : errorName)
  }
  constructor(private readonly file: string, readonly account: string, password: string, pairingEnabled = true) {
    const previous = existsSync(file) ? stateSchema.parse(JSON.parse(readFileSync(file, 'utf8'))) : undefined
    const salt = previous?.salt ?? secret()
    const verifier = scryptSync(password, salt, 32).toString('hex')
    // The stored login verifier must not be sufficient to open recovery records.
    this.pairingKey = scryptSync(password, JSON.stringify(['dsh-pairing-storage/v1', account, salt]), 32)
    this.state = previous ?? { version: 2, account, salt, verifier, devices: {}, tokens: {} }
    if (this.state.account !== account) {
      this.state.devices = {}
      delete this.state.memberships
    }
    if (this.state.account !== account || !equal(this.state.verifier, verifier)) {
      this.state.tokens = {}
      delete this.state.pairings
    }
    if (!pairingEnabled) delete this.state.pairings
    this.state.version = 2
    Object.assign(this.state, { account, verifier })
    this.saveSync()
  }
  private saveSync(): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, JSON.stringify(this.state), { mode: 0o600 })
    renameSync(tmp, this.file)
  }
  private save(snapshot?: SaveSnapshot, options?: SaveOptions): Promise<void> {
    return this.saveAsync(snapshot, options)
  }
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(fn, fn)
    this.writeQueue = run.then(() => undefined, () => undefined)
    return run
  }
  private scheduleTouchFlush(): void {
    if (this.touchTimer) return
    this.touchTimer = setTimeout(() => {
      this.touchTimer = undefined
      if (!this.touchDirty) return
      this.enqueue(async () => {
        if (!this.touchDirty) return
        await this.save(undefined, { fromTouchTimer: true })
      }).catch(error => {
        this.onPersistError(error)
      })
    }, TOUCH_DEBOUNCE_MS)
    this.touchTimer.unref()
  }
  private async saveAsync(snapshot?: SaveSnapshot, options?: SaveOptions): Promise<void> {
    const hadPendingTouch = this.touchDirty
    const hadPendingTimer = this.touchTimer !== undefined
    if (this.touchTimer) {
      clearTimeout(this.touchTimer)
      this.touchTimer = undefined
    }
    this.touchDirty = false
    try {
      const devices = snapshot?.devices ?? this.state.devices
      const memberships = snapshot?.memberships ?? this.state.memberships
      const tokens = snapshot?.tokens ?? this.state.tokens
      const pairings = snapshot?.pairings ?? this.state.pairings
      const header = JSON.stringify({
        ...(pairings && Object.keys(pairings).length > 0 ? { pairings } : {}),
        version: this.state.version,
        account: this.state.account,
        salt: this.state.salt,
        verifier: this.state.verifier,
        devices,
        ...(memberships && Object.keys(memberships).length > 0 ? { memberships } : {}),
      })
      const tokenKeys = Object.keys(tokens)
      const parts: string[] = [header.slice(0, -1), ',"tokens":{']
      for (let i = 0; i < tokenKeys.length; i += TOKEN_SERIALIZE_CHUNK_SIZE) {
        if (i > 0) await new Promise<void>(resolve => setImmediate(resolve))
        const end = Math.min(i + TOKEN_SERIALIZE_CHUNK_SIZE, tokenKeys.length)
        const chunk: string[] = []
        for (let j = i; j < end; j++) {
          const key = tokenKeys[j]!
          const value = tokens[key]
          if (value === undefined) continue
          chunk.push(`${JSON.stringify(key)}:${JSON.stringify(value)}`)
        }
        if (chunk.length > 0) {
          if (parts.length > 2) parts.push(',')
          parts.push(chunk.join(','))
        }
      }
      parts.push('}}')
      const payload = parts.join('')
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 })
      const tmp = `${this.file}.tmp`
      await writeFile(tmp, payload, { mode: 0o600 })
      await rename(tmp, this.file)
    } catch (error) {
      if (hadPendingTouch) {
        this.touchDirty = true
        if (hadPendingTimer && !options?.fromTouchTimer) this.scheduleTouchFlush()
      }
      throw error
    }
  }
  private sealPairing(session: PairingSession): string {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.pairingKey, iv)
    cipher.setAAD(Buffer.from(session.sessionId))
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(session)), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url')
  }

  loadPairings(): PairingSession[] {
    return Object.entries(this.state.pairings ?? {}).map(([id, value]) => {
      const data = Buffer.from(value, 'base64url')
      const decipher = createDecipheriv('aes-256-gcm', this.pairingKey, data.subarray(0, 12))
      decipher.setAAD(Buffer.from(id))
      decipher.setAuthTag(data.subarray(12, 28))
      const plaintext = Buffer.concat([decipher.update(data.subarray(28)), decipher.final()])
      try {
        const session = JSON.parse(plaintext.toString()) as PairingSession
        if (session.sessionId !== id) throw new Error('Invalid pairing record')
        return session
      } finally {
        plaintext.fill(0)
      }
    })
  }

  async savePairings(updates: PairingSession[], removed: string[] = []): Promise<void> {
    await this.enqueue(async () => {
      const pairings = { ...this.state.pairings }
      for (const id of removed) delete pairings[id]
      for (const session of updates) pairings[session.sessionId] = this.sealPairing(session)
      await this.save({ pairings })
      this.state.pairings = pairings
    })
  }

  canRecoverPairing(credentials: PairingSideCredentials): boolean {
    if (credentials.accountKind !== 'standard' || credentials.account !== this.account) return false
    const token = this.state.tokens[hash(credentials.tokens.refreshToken)]
    return token?.kind === 'refresh' && token.deviceId === credentials.device.deviceId
      && !token.used && token.expires > Date.now()
  }

  get(id: string): SavedDevice {
    const d = Object.hasOwn(this.state.devices, id) ? this.state.devices[id] : undefined
    if (!d) throw new ApiError('DEVICE_NOT_FOUND', 404)
    if (d.revoked) throw new ApiError('DEVICE_REVOKED', 403)
    if (!this.belongsToConfiguredAccount(d)) throw new ApiError('DEVICE_SCOPE_REQUIRED', 403)
    return d
  }
  getRaw(id: string): SavedDevice | undefined {
    return Object.hasOwn(this.state.devices, id) ? this.state.devices[id] : undefined
  }
  private hasOtherDeviceWithKey(deviceId: string, identityKey: string): boolean {
    return Object.values(this.state.devices).some(d => d.descriptor.deviceId !== deviceId && d.descriptor.identityKey === identityKey)
  }
  // Retain old device-only records to prevent identity reuse, without granting
  // them access to this instance or silently transferring them to the Web owner.
  private belongsToConfiguredAccount(d: SavedDevice): boolean {
    return this.ownerOf(d) === this.account && this.accountKindOf(d) === 'standard'
  }
  list(): SavedDevice[] {
    return Object.values(this.state.devices).filter(d => !d.revoked && this.belongsToConfiguredAccount(d))
  }
  ownerOf(d: SavedDevice): string { return d.ownerAccount ?? this.account }
  accountKindOf(d: SavedDevice): 'standard' | 'device_only' {
    return d.accountKind ?? (this.ownerOf(d) === this.account ? 'standard' : 'device_only')
  }
  isPairingRestricted(d: SavedDevice): boolean { return d.pairingRestricted === true }
  isInboundOnly(d: SavedDevice): boolean { return d.inboundOnly === true }
  listForAccount(account: string): SavedDevice[] {
    return this.list().filter(d => this.ownerOf(d) === account)
  }
  membershipFor(sourceId: string, targetId: string): { membershipId: string; authorizedAt: number } | undefined {
    const source = this.getRaw(sourceId)
    const target = this.getRaw(targetId)
    if (!source || !target || source.revoked || target.revoked) return undefined
    if (source.descriptor.role === target.descriptor.role) return undefined
    if (!this.belongsToConfiguredAccount(source) || !this.belongsToConfiguredAccount(target)) return undefined
    const owner = this.account
    const hostId = source.descriptor.role === 'host' ? sourceId : targetId
    const clientId = source.descriptor.role === 'client' ? sourceId : targetId
    const key = membershipKey(hostId, clientId)
    const edge = this.state.memberships && Object.hasOwn(this.state.memberships, key)
      ? this.state.memberships[key]
      : undefined
    if (edge?.revoked) return undefined
    if (edge && !edge.revoked && edge.ownerAccount === owner) {
      return { membershipId: edge.membershipId, authorizedAt: edge.authorizedAt }
    }
    if (!this.isPairingRestricted(source) && !this.isPairingRestricted(target)) {
      return { membershipId: `account:${hash(JSON.stringify([owner, hostId, clientId]))}`, authorizedAt: 0 }
    }
    return undefined
  }
  listVisibleHosts(clientId: string): Array<{ device: SavedDevice; membershipId: string }> {
    const client = this.get(clientId)
    if (client.descriptor.role !== 'client') throw new ApiError('MEMBERSHIP_REQUIRED', 403)
    const out: Array<{ device: SavedDevice; membershipId: string }> = []
    for (const d of this.list()) {
      if (d.descriptor.role !== 'host') continue
      const membership = this.membershipFor(clientId, d.descriptor.deviceId)
      if (membership) out.push({ device: d, membershipId: membership.membershipId })
    }
    return out
  }
  listMemberships(deviceId: string, limit = 50, cursor?: string): {
    items: Array<{ membershipId: string; authorizedAt: number; peer: PairingDeviceInput }>
    nextCursor: string | null
  } {
    const source = this.get(deviceId)
    const all: Array<{ membershipId: string; authorizedAt: number; peer: PairingDeviceInput }> = []
    for (const d of this.list()) {
      if (d.descriptor.deviceId === deviceId || d.descriptor.role === source.descriptor.role) continue
      const membership = this.membershipFor(deviceId, d.descriptor.deviceId)
      if (!membership) continue
      all.push({
        membershipId: membership.membershipId,
        authorizedAt: membership.authorizedAt,
        peer: {
          deviceId: d.descriptor.deviceId,
          name: d.descriptor.name,
          role: d.descriptor.role,
          platform: d.descriptor.platform,
          identityKey: d.descriptor.identityKey,
          clientVersion: d.descriptor.clientVersion ?? null,
          harnessVersion: d.descriptor.role === 'host' ? (d.descriptor.harnessVersion ?? null) : null,
        },
      })
    }
    all.sort((a, b) => a.membershipId < b.membershipId ? -1 : a.membershipId > b.membershipId ? 1 : 0)
    const filtered = cursor ? all.filter(item => item.membershipId > cursor) : all
    const items = filtered.slice(0, limit)
    const nextCursor = filtered.length > limit ? items.at(-1)!.membershipId : null
    return { items, nextCursor }
  }
  async revokeMembership(deviceId: string, peerDeviceId: string, options?: { authorize?: () => void }): Promise<void> {
    await this.enqueue(async () => {
      options?.authorize?.()
      const source = this.get(deviceId)
      const target = this.getRaw(peerDeviceId)
      if (!target || target.revoked) throw new ApiError('MEMBERSHIP_REQUIRED', 403)
      const existing = this.membershipFor(deviceId, peerDeviceId)
      if (!existing) throw new ApiError('MEMBERSHIP_REQUIRED', 403)
      const hostId = source.descriptor.role === 'host' ? deviceId : peerDeviceId
      const clientId = source.descriptor.role === 'client' ? deviceId : peerDeviceId
      const key = membershipKey(hostId, clientId)
      const candidateMemberships: Record<string, SavedMembership> = {
        ...(this.state.memberships ?? {}),
        [key]: {
          membershipId: existing.membershipId,
          hostDeviceId: hostId,
          clientDeviceId: clientId,
          ownerAccount: this.ownerOf(source),
          authorizedAt: existing.authorizedAt,
          revoked: true,
        },
      }
      await this.save({ memberships: candidateMemberships })
      this.state.memberships = candidateMemberships
      this.onRevokePair(hostId, clientId)
    })
  }

  pairingDeviceFailure(input: PairingDeviceInput) {
    const existing = this.getRaw(input.deviceId)
    if (this.hasOtherDeviceWithKey(input.deviceId, input.identityKey)) return 'PAIRING_DEVICE_CONFLICT'
    if (!existing) return undefined
    if (existing.revoked || existing.descriptor.role !== input.role || existing.descriptor.identityKey !== input.identityKey) {
      return 'PAIRING_DEVICE_CONFLICT'
    }
    if (!this.belongsToConfiguredAccount(existing)) return 'PAIRING_ACCOUNT_CONFLICT'
    return undefined
  }

  pairingFailure(host: PairingDeviceInput, mobile: PairingDeviceInput) {
    if (host.role !== 'host' || mobile.role !== 'client'
      || host.deviceId === mobile.deviceId || host.identityKey === mobile.identityKey) {
      return 'PAIRING_DEVICE_CONFLICT'
    }
    const conflict = this.pairingDeviceFailure(host) ?? this.pairingDeviceFailure(mobile)
    if (conflict) return conflict
    if (!this.getRaw(host.deviceId) && !this.getRaw(mobile.deviceId)) return 'PAIRING_REQUIRED'
    return undefined
  }

  async completePairing(session: PairingSession): Promise<CompletePairingResult> {
    return this.enqueue(async () => {
      if (session.state !== 'approved' || !session.mobile || Date.now() >= session.expiresAt) {
        throw new ApiError('PAIRING_CLOSED', 409)
      }
      const { host: hostInput, mobile: mobileInput } = session
      // Revalidate in the write queue, including approvals resumed after upgrade.
      const failureReason = this.pairingFailure(hostInput, mobileInput)
      if (failureReason) return { ok: false, failureReason }
      const existingHost = this.getRaw(hostInput.deviceId)
      const existingMobile = this.getRaw(mobileInput.deviceId)
      const ownerAccount = this.account
      const accountKind = 'standard' as const

      const newCount = (existingHost ? 0 : 1) + (existingMobile ? 0 : 1)
      if (this.list().length + newCount > 256) {
        return { ok: false, failureReason: 'HOST_DEVICE_LIMIT_REACHED' }
      }

      const now = Date.now()
      const hostDevice: SavedDevice = existingHost
        ? { ...existingHost }
        : {
            descriptor: {
              deviceId: hostInput.deviceId,
              name: hostInput.name,
              role: 'host',
              platform: hostInput.platform,
              identityKey: hostInput.identityKey,
              clientVersion: hostInput.clientVersion ?? 'unknown',
              ...(hostInput.harnessVersion ? { harnessVersion: hostInput.harnessVersion } : {}),
            },
            revoked: false,
            lastSeenAt: 0,
            ownerAccount,
            accountKind,
            pairingRestricted: true,
            inboundOnly: true,
          }
      const mobileDevice: SavedDevice = existingMobile
        ? { ...existingMobile }
        : {
            descriptor: {
              deviceId: mobileInput.deviceId,
              name: mobileInput.name,
              role: 'client',
              platform: mobileInput.platform,
              identityKey: mobileInput.identityKey,
              clientVersion: mobileInput.clientVersion ?? 'unknown',
            },
            revoked: false,
            lastSeenAt: 0,
            ownerAccount,
            accountKind,
            pairingRestricted: true,
            inboundOnly: false,
          }

      const candidateDevices: Record<string, SavedDevice> = {
        ...this.state.devices,
        [hostInput.deviceId]: hostDevice,
        [mobileInput.deviceId]: mobileDevice,
      }
      const key = membershipKey(hostInput.deviceId, mobileInput.deviceId)
      const prevEdge = this.state.memberships && Object.hasOwn(this.state.memberships, key)
        ? this.state.memberships[key]
        : undefined
      const candidateMemberships: Record<string, SavedMembership> = {
        ...(this.state.memberships ?? {}),
        [key]: {
          membershipId: prevEdge && !prevEdge.revoked ? prevEdge.membershipId : randomUUID(),
          hostDeviceId: hostInput.deviceId,
          clientDeviceId: mobileInput.deviceId,
          ownerAccount,
          authorizedAt: now,
          revoked: false,
        },
      }
      const hostPrep = this.prepareIssue(hostInput.deviceId, undefined, undefined, undefined, this.state.tokens)
      const mobilePrep = this.prepareIssue(mobileInput.deviceId, undefined, undefined, undefined, hostPrep.tokens)
      const credentials = {
        membershipId: candidateMemberships[key]!.membershipId,
        hostCredentials: {
          account: ownerAccount,
          accountKind,
          device: hostInput,
          inboundOnly: this.isInboundOnly(hostDevice),
          pairingRestricted: this.isPairingRestricted(hostDevice),
          tokens: hostPrep.issued,
        },
        mobileCredentials: {
          account: ownerAccount,
          accountKind,
          device: mobileInput,
          inboundOnly: this.isInboundOnly(mobileDevice),
          pairingRestricted: this.isPairingRestricted(mobileDevice),
          tokens: mobilePrep.issued,
        },
      }
      const pairings = {
        ...this.state.pairings,
        [session.sessionId]: this.sealPairing({ ...session, state: 'completed', ...credentials }),
      }
      // Publish both sides' recovery results in the same rename as the grant.
      await this.save({ pairings, devices: candidateDevices, memberships: candidateMemberships, tokens: mobilePrep.tokens })
      this.state.devices[hostInput.deviceId] = hostDevice
      this.state.devices[mobileInput.deviceId] = mobileDevice
      this.state.memberships = candidateMemberships
      this.state.tokens = mobilePrep.tokens

      this.state.pairings = pairings
      return { ok: true, ...credentials }
    })
  }
  /** Only replace credentials. The CLI's descriptor may predate a rename or Host upgrade. */
  async reauthorize(descriptor: AccountDeviceDescriptor, authorize: () => void): Promise<IssuedTokens> {
    return this.enqueue(async () => {
      authorize()
      const { deviceId, identityKey, role } = descriptor
      const current = this.get(deviceId)
      if (this.isPairingRestricted(current) || this.isInboundOnly(current)) throw new ApiError('DEVICE_SCOPE_REQUIRED', 403)
      if (current.descriptor.identityKey !== identityKey || current.descriptor.role !== role
        || this.hasOtherDeviceWithKey(deviceId, identityKey)) throw new ApiError('PEER_IDENTITY_MISMATCH', 409)
      const { tokens, issued } = this.prepareIssue(deviceId, undefined, undefined, deviceId)
      await this.save({ tokens })
      this.state.tokens = tokens
      this.onInvalidate(deviceId)
      return issued
    })
  }
  async register(descriptor: AccountDeviceDescriptor, options?: { allowExisting?: boolean; authorize?: () => void }): Promise<IssuedTokens> {
    return this.enqueue(async () => {
      options?.authorize?.()
      const allowExisting = options?.allowExisting ?? true
      const old = Object.hasOwn(this.state.devices, descriptor.deviceId) ? this.state.devices[descriptor.deviceId] : undefined
      if (old?.revoked) throw new ApiError('DEVICE_REVOKED', 403)
      if (old && (this.isPairingRestricted(old) || !this.belongsToConfiguredAccount(old))) {
        throw new ApiError('DEVICE_SCOPE_REQUIRED', 403)
      }
      if (old && !allowExisting) throw new ApiError('INVALID_MESSAGE', 409)
      if (old && (old.descriptor.identityKey !== descriptor.identityKey || old.descriptor.role !== descriptor.role)) throw new ApiError('PEER_IDENTITY_MISMATCH', 409)
      if (this.hasOtherDeviceWithKey(descriptor.deviceId, descriptor.identityKey)) {
        throw new ApiError(allowExisting ? 'PEER_IDENTITY_MISMATCH' : 'INVALID_MESSAGE', 409)
      }
      if (!old && this.list().length >= 256) throw new ApiError('RATE_LIMITED', 429)
      const oldLastSeenAt = old?.lastSeenAt ?? 0
      const oldClientVersion = old?.descriptor.clientVersion
      const oldHarnessVersion = old?.descriptor.role === 'host' ? old.descriptor.harnessVersion : undefined
      const candidateDevice: SavedDevice = { descriptor: { ...descriptor }, revoked: false, lastSeenAt: oldLastSeenAt }
      const candidateDevices: Record<string, SavedDevice> = { ...this.state.devices, [descriptor.deviceId]: candidateDevice }
      // A login refreshes credentials only. Keep revoked edges until explicit re-pairing.
      const { tokens: candidateTokens, issued } = this.prepareIssue(
        descriptor.deviceId,
        undefined,
        undefined,
        old ? descriptor.deviceId : undefined,
      )
      await this.save({
        devices: candidateDevices,
        tokens: candidateTokens,
      })
      const committedDescriptor: AccountDeviceDescriptor = { ...descriptor }
      let committedLastSeenAt = oldLastSeenAt
      if (old) {
        committedLastSeenAt = Math.max(oldLastSeenAt, old.lastSeenAt)
        if (old.descriptor.clientVersion !== oldClientVersion) {
          committedDescriptor.clientVersion = old.descriptor.clientVersion
        }
        if (old.descriptor.role === 'host' && committedDescriptor.role === 'host' && old.descriptor.harnessVersion !== oldHarnessVersion) {
          committedDescriptor.harnessVersion = old.descriptor.harnessVersion
        }
      }
      this.state.devices[descriptor.deviceId] = {
        descriptor: committedDescriptor,
        revoked: false,
        lastSeenAt: committedLastSeenAt,
      }
      this.state.tokens = candidateTokens
      if (old) this.onInvalidate(descriptor.deviceId)
      return issued
    })
  }
  private prepareIssue(
    deviceId: string,
    refreshTokenExpiresAt = Date.now() + 30 * 86400_000,
    previous?: { token: string; record: SavedToken },
    excludeDeviceId?: string,
    sourceTokens: Record<string, SavedToken> = this.state.tokens,
  ): { tokens: Record<string, SavedToken>; issued: IssuedTokens } {
    const now = Date.now()
    const tokens: Record<string, SavedToken> = {}
    let tokenCount = 0
    const spent: string[] = []
    let otherLiveChain = false
    for (const key in sourceTokens) {
      if (!Object.hasOwn(sourceTokens, key)) continue
      const value = sourceTokens[key]!
      if (value.expires <= now) continue
      if (excludeDeviceId && value.deviceId === excludeDeviceId) continue
      if (previous && value.kind === 'refresh' && value.deviceId === deviceId && value.expires === refreshTokenExpiresAt) {
        if (value.used) spent.push(key)
        else if (value !== previous.record) otherLiveChain = true
      }
      tokens[key] = value
      tokenCount++
    }
    // Once the sole live refresh rotates, none of its ancestors can recover
    // again. Legacy stores may have multiple chains with the same expiry.
    // Compact only this candidate snapshot, before checking the global cap.
    if (!otherLiveChain && spent.length > 0) {
      // Keep one rejection-only digest for the prior generation's expiry error.
      const rejected = spent.pop()!
      tokens[rejected] = { kind: 'refresh', deviceId, expires: refreshTokenExpiresAt, used: true }
      for (const key of spent) delete tokens[key]
      tokenCount -= spent.length
    }
    if (previous && otherLiveChain) {
      // Legacy chains skip the normal compaction above. Bound rejection-only
      // digests, but preserve every recovery record: another live chain may
      // still need its immediate predecessor to recover a lost response.
      const prevHash = hash(previous.token)
      const spentAncestors: Array<[string, SavedToken]> = []
      for (const key in tokens) {
        if (!Object.hasOwn(tokens, key)) continue
        const value = tokens[key]!
        if (key !== prevHash && value.kind === 'refresh' && value.deviceId === deviceId
          && value.used && value.recovery === undefined) {
          spentAncestors.push([key, value])
        }
      }
      if (spentAncestors.length >= MAX_SPENT_REFRESH_ANCESTORS) {
        spentAncestors.sort((a, b) => (a[1].recovery?.accessExpires ?? a[1].expires) - (b[1].recovery?.accessExpires ?? b[1].expires))
        const removeCount = spentAncestors.length - MAX_SPENT_REFRESH_ANCESTORS
        for (let i = 0; i < removeCount; i++) {
          delete tokens[spentAncestors[i]![0]]
          tokenCount--
        }
      }
    }
    if (tokenCount + 2 > 16384) throw new ApiError('RATE_LIMITED', 429)
    const accessTokenExpiresAt = now + 60 * 60_000
    const nonce = secret()
    const { accessToken, refreshToken } = previous
      ? successor(previous.token, nonce, deviceId)
      : { accessToken: secret(), refreshToken: secret() }
    if (previous) tokens[hash(previous.token)] = {
      ...previous.record, used: true, recovery: { nonce, accessExpires: accessTokenExpiresAt },
    }
    tokens[hash(accessToken)] = { kind: 'access', deviceId, expires: accessTokenExpiresAt, used: false }
    tokens[hash(refreshToken)] = { kind: 'refresh', deviceId, expires: refreshTokenExpiresAt, used: false }
    return { tokens, issued: { accessToken, refreshToken, accessTokenExpiresAt, refreshTokenExpiresAt } }
  }
  authenticate(token: string): SavedDevice {
    const record = this.state.tokens[hash(token)]
    if (!record || record.kind !== 'access') throw new ApiError('AUTH_INVALID', 401)
    if (record.expires <= Date.now()) throw new ApiError('TOKEN_EXPIRED', 401)
    return this.get(record.deviceId)
  }
  async refresh(deviceId: string, token: string): Promise<IssuedTokens> {
    return this.enqueue(async () => {
      this.get(deviceId)
      const record = this.state.tokens[hash(token)]
      if (!record || record.kind !== 'refresh' || record.deviceId !== deviceId) throw new ApiError('AUTH_INVALID', 401)
      if (record.expires <= Date.now()) throw new ApiError('TOKEN_EXPIRED', 401)
      if (!record.used) {
        const { tokens: candidateTokens, issued } = this.prepareIssue(deviceId, record.expires, { token, record })
        // Commit consumption, recovery metadata and the successor together. A failed
        // write must leave the previous token usable both in memory and after restart.
        await this.save({ tokens: candidateTokens })
        this.state.tokens = candidateTokens
        return issued
      }
      // Legacy consumed tokens have no recovery record. Reject them without
      // invalidating credentials that may already be in use by this device.
      if (!record.recovery) throw new ApiError('AUTH_INVALID', 401)
      const pair = successor(token, record.recovery.nonce, deviceId)
      const next = this.state.tokens[hash(pair.refreshToken)]
      if (!next || next.kind !== 'refresh' || next.deviceId !== deviceId || next.expires !== record.expires) {
        throw new ApiError('INTERNAL_ERROR', 503)
      }
      if (next.used) throw new ApiError('AUTH_INVALID', 401)
      const access = this.state.tokens[hash(pair.accessToken)]
      if (access ? access.kind !== 'access' || access.deviceId !== deviceId || access.expires !== record.recovery.accessExpires
        : record.recovery.accessExpires > Date.now()) throw new ApiError('INTERNAL_ERROR', 503)
      // Return the original expiry, including an expired access bearer. The
      // recovered, still-valid refresh token can then rotate normally.
      return { ...pair, accessTokenExpiresAt: record.recovery.accessExpires, refreshTokenExpiresAt: next.expires }
    })
  }
  async invalidate(deviceId: string): Promise<void> {
    await this.enqueue(async () => {
      const candidateTokens: Record<string, SavedToken> = {}
      for (const key in this.state.tokens) {
        if (!Object.hasOwn(this.state.tokens, key)) continue
        const value = this.state.tokens[key]!
        if (value.deviceId !== deviceId) candidateTokens[key] = value
      }
      await this.save({ tokens: candidateTokens })
      this.state.tokens = candidateTokens
      this.onInvalidate(deviceId)
    })
  }
  async revoke(id: string, options?: { authorize?: () => void }): Promise<void> {
    await this.enqueue(async () => {
      options?.authorize?.()
      const device = this.get(id)
      const candidateDevices: Record<string, SavedDevice> = { ...this.state.devices, [id]: { ...device, revoked: true } }
      const candidateTokens: Record<string, SavedToken> = {}
      for (const key in this.state.tokens) {
        if (!Object.hasOwn(this.state.tokens, key)) continue
        const value = this.state.tokens[key]!
        if (value.deviceId !== id) candidateTokens[key] = value
      }
      await this.save({ devices: candidateDevices, tokens: candidateTokens })
      device.revoked = true
      this.state.tokens = candidateTokens
      this.onInvalidate(id)
    })
  }
  async rename(id: string, name: string, options?: { authorize?: () => void }): Promise<SavedDevice> {
    return this.enqueue(async () => {
      options?.authorize?.()
      const bounded = truncateUtf8(name.trim(), MAX_DEVICE_NAME_LENGTH)
      if (bounded.length === 0) throw new ApiError('INVALID_MESSAGE', 400)
      const device = this.get(id)
      const candidateDevices: Record<string, SavedDevice> = {
        ...this.state.devices,
        [id]: { ...device, descriptor: { ...device.descriptor, name: bounded } },
      }
      await this.save({ devices: candidateDevices })
      device.descriptor.name = bounded
      return { ...device, descriptor: { ...device.descriptor } }
    })
  }
  touch(id: string, clientVersion?: string, harnessVersion?: string): void {
    const d = this.get(id)
    d.lastSeenAt = Date.now()
    if (clientVersion) {
      const bounded = truncateUtf8(clientVersion, MAX_DEVICE_VERSION_LENGTH)
      if (bounded.length > 0) d.descriptor.clientVersion = bounded
    }
    if (d.descriptor.role === 'host' && harnessVersion) {
      const bounded = truncateUtf8(harnessVersion, MAX_DEVICE_VERSION_LENGTH)
      if (bounded.length > 0) d.descriptor.harnessVersion = bounded
    }
    this.touchDirty = true
    this.scheduleTouchFlush()
  }
  async flush(): Promise<void> {
    while (true) {
      await this.writeQueue
      if (this.touchTimer) {
        clearTimeout(this.touchTimer)
        this.touchTimer = undefined
      }
      if (!this.touchDirty) return
      await this.enqueue(async () => {
        if (!this.touchDirty) return
        await this.save()
      })
    }
  }
}
