import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import {
  accountDeviceDescriptorSchema,
  MAX_DEVICE_NAME_LENGTH,
  MAX_DEVICE_VERSION_LENGTH,
  type AccountDeviceDescriptor,
} from '@dsh-remote/protocol'
import { z } from 'zod'

const TOKEN_SERIALIZE_CHUNK_SIZE = 512
const TOUCH_DEBOUNCE_MS = 250
const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9]{0,31}$/
const SAFE_ERROR_CODE = /^[A-Z0-9_]{1,32}$/

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value
  let out = ''
  let bytes = 0
  for (const ch of value) {
    const charBytes = Buffer.byteLength(ch, 'utf8')
    if (bytes + charBytes > maxBytes) break
    out += ch
    bytes += charBytes
  }
  return out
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
const savedDeviceSchema = z.object({ descriptor: accountDeviceDescriptorSchema, revoked: z.boolean(), lastSeenAt: z.number() })
const stateSchema = z.object({ version: z.literal(1), account: z.string(), salt: z.string(), verifier: z.string(), devices: z.record(z.string(), savedDeviceSchema), tokens: z.record(z.string(), tokenSchema) })
export type SavedDevice = z.infer<typeof savedDeviceSchema>
type SavedToken = z.infer<typeof tokenSchema>
type SaveSnapshot = { devices?: Record<string, SavedDevice>; tokens?: Record<string, SavedToken> }
type SaveOptions = { fromTouchTimer?: boolean }
type IssuedTokens = { accessToken: string; refreshToken: string; accessTokenExpiresAt: number; refreshTokenExpiresAt: number }

// Domain-separated HMACs keyed by the presented bearer, NOT its stored digest.
// The nonce alone cannot recover credentials from a copy of state.json.
function successor(token: string, nonce: string, deviceId: string) {
  const derive = (kind: string) => createHmac('sha256', token)
    .update(JSON.stringify(['ds-harness-remote/refresh/v1', deviceId, nonce, kind])).digest('base64url')
  return { accessToken: derive('access'), refreshToken: derive('refresh') }
}

/** Single-process store. Only token digests and public identities reach disk. */
export class Store {
  private state: z.infer<typeof stateSchema>
  private writeQueue: Promise<void> = Promise.resolve()
  private touchTimer: ReturnType<typeof setTimeout> | undefined
  private touchDirty = false
  onInvalidate: (id: string) => void = () => {}
  onPersistError: (error: unknown) => void = error => {
    const { errorName, errorCode } = redactPersistError(error)
    console.error('Store background save failed:', errorCode ? `${errorName} (${errorCode})` : errorName)
  }
  constructor(private readonly file: string, readonly account: string, password: string) {
    const previous = existsSync(file) ? stateSchema.parse(JSON.parse(readFileSync(file, 'utf8'))) : undefined
    const salt = previous?.salt ?? secret()
    const verifier = scryptSync(password, salt, 32).toString('hex')
    this.state = previous ?? { version: 1, account, salt, verifier, devices: {}, tokens: {} }
    if (this.state.account !== account) this.state.devices = {}
    if (this.state.account !== account || !equal(this.state.verifier, verifier)) this.state.tokens = {}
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
      const tokens = snapshot?.tokens ?? this.state.tokens
      const header = JSON.stringify({
        version: this.state.version,
        account: this.state.account,
        salt: this.state.salt,
        verifier: this.state.verifier,
        devices,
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
  get(id: string): SavedDevice {
    const d = Object.hasOwn(this.state.devices, id) ? this.state.devices[id] : undefined
    if (!d) throw new ApiError('DEVICE_NOT_FOUND', 404)
    if (d.revoked) throw new ApiError('DEVICE_REVOKED', 403)
    return d
  }
  list(): SavedDevice[] { return Object.values(this.state.devices).filter(d => !d.revoked) }
  async register(descriptor: AccountDeviceDescriptor, options?: { allowExisting?: boolean; authorize?: () => void }): Promise<IssuedTokens> {
    return this.enqueue(async () => {
      options?.authorize?.()
      const allowExisting = options?.allowExisting ?? true
      const old = Object.hasOwn(this.state.devices, descriptor.deviceId) ? this.state.devices[descriptor.deviceId] : undefined
      if (old?.revoked) throw new ApiError('DEVICE_REVOKED', 403)
      if (old && !allowExisting) throw new ApiError('INVALID_MESSAGE', 409)
      if (old && (old.descriptor.identityKey !== descriptor.identityKey || old.descriptor.role !== descriptor.role)) throw new ApiError('PEER_IDENTITY_MISMATCH', 409)
      if (Object.values(this.state.devices).some(d => d.descriptor.deviceId !== descriptor.deviceId && d.descriptor.identityKey === descriptor.identityKey)) {
        throw new ApiError(allowExisting ? 'PEER_IDENTITY_MISMATCH' : 'INVALID_MESSAGE', 409)
      }
      if (!old && this.list().length >= 256) throw new ApiError('RATE_LIMITED', 429)
      const oldLastSeenAt = old?.lastSeenAt ?? 0
      const oldClientVersion = old?.descriptor.clientVersion
      const oldHarnessVersion = old?.descriptor.role === 'host' ? old.descriptor.harnessVersion : undefined
      const candidateDevice: SavedDevice = { descriptor: { ...descriptor }, revoked: false, lastSeenAt: oldLastSeenAt }
      const candidateDevices: Record<string, SavedDevice> = { ...this.state.devices, [descriptor.deviceId]: candidateDevice }
      const { tokens: candidateTokens, issued } = this.prepareIssue(
        descriptor.deviceId,
        undefined,
        undefined,
        old ? descriptor.deviceId : undefined,
      )
      await this.save({ devices: candidateDevices, tokens: candidateTokens })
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
  ): { tokens: Record<string, SavedToken>; issued: IssuedTokens } {
    const now = Date.now()
    const tokens: Record<string, SavedToken> = {}
    let tokenCount = 0
    for (const key in this.state.tokens) {
      if (!Object.hasOwn(this.state.tokens, key)) continue
      const value = this.state.tokens[key]!
      if (value.expires <= now) continue
      if (excludeDeviceId && value.deviceId === excludeDeviceId) continue
      tokens[key] = value
      tokenCount++
    }
    if (previous) {
      // Bound retained consumed refresh tokens per device (keep the most recent 4 for
      // recovery/diagnostics while preventing 30-day accumulation from exhausting 16,384 slots).
      const prevHash = hash(previous.token)
      const usedAncestors: Array<[string, SavedToken]> = []
      for (const key in tokens) {
        if (!Object.hasOwn(tokens, key)) continue
        const value = tokens[key]!
        if (key !== prevHash && value.kind === 'refresh' && value.deviceId === deviceId && value.used) {
          usedAncestors.push([key, value])
        }
      }
      if (usedAncestors.length >= 4) {
        usedAncestors.sort((a, b) => (a[1].recovery?.accessExpires ?? a[1].expires) - (b[1].recovery?.accessExpires ?? b[1].expires))
        const removeCount = usedAncestors.length - 3
        for (let i = 0; i < removeCount; i += 1) {
          delete tokens[usedAncestors[i]![0]]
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
