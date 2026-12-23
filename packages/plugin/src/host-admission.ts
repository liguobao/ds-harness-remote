import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWritePrivate } from './server-credentials.js'
import { promisify } from 'node:util'
import {
  base64ToBytes,
  canonicalConnectionAdmissionOrigin,
  connectionAdmissionApprovalParamsSchema,
  connectionAdmissionDescribeParamsSchema,
  connectionAdmissionPasswordParamsSchema,
  connectionAdmissionTokenParamsSchema,
  createRpcError,
  createRpcResponse,
  isConnectionAdmissionMethod,
  type ConnectionAdmissionDescribeParams,
  type ConnectionAdmissionPasswordResult,
  type ConnectionAdmissionPolicy,
  type ConnectionAdmissionTokenParams,
  type RemoteMessage,
} from '@ds-harness-remote/protocol'

const scrypt = promisify(scryptCallback) as (password: Buffer, salt: Buffer, keylen: number, options: { N: number; r: number; p: number; maxmem: number }) => Promise<Buffer>
const SCRYPT_N = 32768
const SCRYPT_R = 8
const SCRYPT_P = 1
const SCRYPT_KEY_BYTES = 64
const SCRYPT_MAXMEM = 96 * 1024 * 1024
const TOKEN_PREFIX = 'dshat1'
const TOKEN_DOMAIN = 'dsh-remote:host-admission:token:v1'
export const MIN_HOST_ADMISSION_PASSWORD_CHARACTERS = 12
export const HOST_ADMISSION_MAX_PENDING_APPROVALS = 32
export const HOST_ADMISSION_APPROVAL_TIMEOUT_MS = 60_000

interface StoredVerifier { algorithm: 'scrypt'; N: number; r: number; p: number; salt: string; hash: string }
interface StoredToken {
  tokenId: string
  digest: string
  origin: string
  hostDeviceId: string
  hostIdentityKey: string
  clientDeviceId: string
  clientIdentityKey: string
  passwordEpoch: string
  createdAt: number
}
interface StoredState {
  version: 1
  password: boolean
  approval: boolean
  passwordEpoch: string
  verifier?: StoredVerifier
  tokens: StoredToken[]
}

export interface HostAdmissionSessionContext {
  readonly clientDeviceId: string
  readonly clientIdentityKey: string
  readonly hostDeviceId: string
  readonly hostIdentityKey: string
  readonly origin: string
  readonly connectionId: string
  send(message: RemoteMessage): Promise<void>
  activate(): Promise<void>
  close?(code?: string): Promise<void>
}

export interface PendingHostAdmissionApproval {
  id: string
  clientDeviceId: string
  clientIdentityKey: string
  connectionId: string
  requestedAt: number
  expiresAt: number
}

export interface HostAdmissionTokenView {
  tokenId: string
  origin: string
  clientDeviceId: string
  clientIdentityKey: string
  hostDeviceId: string
  hostIdentityKey: string
  passwordEpoch: string
  createdAt: number
}

export interface HostAdmissionView {
  policy: 'disabled' | 'approval' | 'password' | 'both'
  passwordEnabled: boolean
  approvalEnabled: boolean
  passwordConfigured: boolean
  passwordEpoch: string
  pending: PendingHostAdmissionApproval[]
  tokens: HostAdmissionTokenView[]
}

export interface HostAdmissionClock { now(): number }
export interface HostAdmissionTimers {
  setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>
  clearTimeout(timer: ReturnType<typeof setTimeout>): void
}
export interface HostAdmissionOptions {
  filePath?: string
  hostDeviceId?: () => string | undefined
  clock?: HostAdmissionClock
  timers?: HostAdmissionTimers
  approvalTimeoutMs?: number
  clientBackoffBaseMs?: number
  clientBackoffMaxMs?: number
  globalBackoffBaseMs?: number
  globalBackoffMaxMs?: number
  maxPendingApprovals?: number
  scrypt?: typeof scrypt
  persistWrite?: typeof atomicWritePrivate
}

export class HostAdmissionStateError extends Error {}

interface PendingApproval {
  view: PendingHostAdmissionApproval
  clientKey: string
  sessionId: string
  resolve(result: 'approved' | 'rejected' | 'cancelled'): void
  timer: ReturnType<typeof setTimeout>
  promise: Promise<'approved' | 'rejected' | 'cancelled'>
}

const defaultClock: HostAdmissionClock = { now: () => Date.now() }
const defaultTimers: HostAdmissionTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: timer => clearTimeout(timer),
}

function random(value: number): string { return randomBytes(value).toString('base64url') }
function newEpoch(): string { return random(24) }
function newTokenId(): string { return randomBytes(16).toString('hex') }
function decodeVerifierPart(value: string, expectedBytes: number): Uint8Array {
  try {
    const decoded = base64ToBytes(value, { canonical: true })
    if (decoded.byteLength !== expectedBytes) throw new Error('invalid verifier length')
    return decoded
  } catch {
    throw new HostAdmissionStateError('The Host admission verifier encoding is invalid.')
  }
}
function tokenDigest(tokenId: string, secret: string): string {
  return createHash('sha256').update(TOKEN_DOMAIN).update('\0').update(tokenId).update('\0').update(secret).digest('hex')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function admissionClientKey(context: HostAdmissionSessionContext): string {
  return `${context.origin}\0${context.clientDeviceId}`
}

function loadState(filePath: string): StoredState | undefined {
  let raw: string
  try { raw = readFileSync(filePath, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  let value: unknown
  try { value = JSON.parse(raw) } catch { throw new HostAdmissionStateError('The Host admission state is not valid JSON.') }
  if (!isRecord(value) || value.version !== 1 || typeof value.password !== 'boolean' || typeof value.approval !== 'boolean'
    || typeof value.passwordEpoch !== 'string' || value.passwordEpoch.length < 1 || !Array.isArray(value.tokens)) {
    throw new HostAdmissionStateError('The Host admission state is malformed.')
  }
  if (value.verifier !== undefined) {
    const v = value.verifier
    if (!isRecord(v) || v.algorithm !== 'scrypt' || v.N !== SCRYPT_N || v.r !== SCRYPT_R || v.p !== SCRYPT_P
      || typeof v.salt !== 'string' || typeof v.hash !== 'string') throw new HostAdmissionStateError('The Host admission verifier is malformed.')
    decodeVerifierPart(v.salt, 32)
    decodeVerifierPart(v.hash, SCRYPT_KEY_BYTES)
  }
  if (value.password && value.verifier === undefined) throw new HostAdmissionStateError('The Host admission password verifier is missing.')
  for (const token of value.tokens) {
    if (!isRecord(token) || typeof token.tokenId !== 'string' || typeof token.digest !== 'string'
      || typeof token.origin !== 'string' || typeof token.hostDeviceId !== 'string' || typeof token.hostIdentityKey !== 'string'
      || typeof token.clientDeviceId !== 'string' || typeof token.clientIdentityKey !== 'string'
      || typeof token.passwordEpoch !== 'string' || typeof token.createdAt !== 'number') {
      throw new HostAdmissionStateError('The Host admission token state is malformed.')
    }
    if (token.password !== undefined || token.approval !== undefined) throw new HostAdmissionStateError('Replayable approval state is not allowed.')
  }
  return value as unknown as StoredState
}

/**
 * Host-owned post-Noise admission. All persistent writes happen before a
 * token is returned to a Client; plaintext passwords and bearer tokens are
 * never stored, logged, or included in views. Approvals live only in memory.
 */
export class ConnectionAdmissionManager {
  private state: StoredState
  private readonly filePath: string
  private readonly clock: HostAdmissionClock
  private readonly timers: HostAdmissionTimers
  private readonly approvalTimeoutMs: number
  private readonly clientBackoffBaseMs: number
  private readonly clientBackoffMaxMs: number
  private readonly globalBackoffBaseMs: number
  private readonly globalBackoffMaxMs: number
  private readonly maxPendingApprovals: number
  private readonly scrypt: typeof scrypt
  private readonly persistWrite: typeof atomicWritePrivate
  private readonly passwordAttempts = new Map<string, number>()
  private passwordAttemptsTotal = 0
  private writeQueue: Promise<void> = Promise.resolve()
  private readonly pending = new Map<string, PendingApproval>()
  private readonly pendingByClient = new Map<string, string>()
  private readonly pendingBySession = new Map<string, Set<string>>()
  private readonly sessionClosed = new Set<string>()
  private sessionSerial = 0
  private readonly failuresByClient = new Map<string, number>()
  private globalFailures = 0

  constructor(directory: string, options: HostAdmissionOptions = {}) {
    this.filePath = options.filePath ?? join(directory, 'host-admission.json')
    this.clock = options.clock ?? defaultClock
    this.timers = options.timers ?? defaultTimers
    this.approvalTimeoutMs = options.approvalTimeoutMs ?? HOST_ADMISSION_APPROVAL_TIMEOUT_MS
    this.clientBackoffBaseMs = options.clientBackoffBaseMs ?? 250
    this.clientBackoffMaxMs = options.clientBackoffMaxMs ?? 30_000
    this.globalBackoffBaseMs = options.globalBackoffBaseMs ?? 25
    this.globalBackoffMaxMs = options.globalBackoffMaxMs ?? 5_000
    this.maxPendingApprovals = options.maxPendingApprovals ?? HOST_ADMISSION_MAX_PENDING_APPROVALS
    this.scrypt = options.scrypt ?? scrypt
    this.persistWrite = options.persistWrite ?? atomicWritePrivate
    const loaded = loadState(this.filePath)
    this.state = loaded ?? { version: 1, password: false, approval: false, passwordEpoch: newEpoch(), tokens: [] }
  }

  get enabled(): boolean { return this.state.password || this.state.approval }
  generation(): string { return this.state.passwordEpoch }

  policy(): ConnectionAdmissionPolicy {
    if (!this.state.password && !this.state.approval) return { required: false }
    if (this.state.password) return { required: true, password: true, approval: this.state.approval, passwordEpoch: this.state.passwordEpoch }
    return { required: true, password: false, approval: true }
  }

  view(): HostAdmissionView {
    return {
      policy: this.state.password ? (this.state.approval ? 'both' : 'password') : this.state.approval ? 'approval' : 'disabled',
      passwordEnabled: this.state.password,
      approvalEnabled: this.state.approval,
      passwordConfigured: this.state.verifier !== undefined,
      passwordEpoch: this.state.passwordEpoch,
      pending: [...this.pending.values()].map(item => ({ ...item.view })).sort((a, b) => a.requestedAt - b.requestedAt),
      tokens: this.state.tokens.map(token => ({
        tokenId: token.tokenId, origin: token.origin, clientDeviceId: token.clientDeviceId,
        clientIdentityKey: token.clientIdentityKey, hostDeviceId: token.hostDeviceId,
        hostIdentityKey: token.hostIdentityKey, passwordEpoch: token.passwordEpoch, createdAt: token.createdAt,
      })),
    }
  }

  /** Store only a salted scrypt verifier; the supplied password never leaves this call. */
  async setPassword(password: string): Promise<HostAdmissionView> {
    if (typeof password !== 'string') throw new HostAdmissionStateError('A password is required.')
    if ([...password].length < MIN_HOST_ADMISSION_PASSWORD_CHARACTERS) throw new HostAdmissionStateError('The admission password must contain at least 12 characters.')
    if (Buffer.byteLength(password, 'utf8') > 1024) throw new HostAdmissionStateError('The admission password is too long.')
    const salt = randomBytes(32)
    const hash = await this.scrypt(Buffer.from(password, 'utf8'), salt, SCRYPT_KEY_BYTES, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM })
    await this.mutate(candidate => {
      candidate.verifier = { algorithm: 'scrypt', N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, salt: salt.toString('base64'), hash: hash.toString('base64') }
      candidate.password = true
      this.rotateEpoch(candidate)
    })
    return this.view()
  }

  async disablePassword(): Promise<HostAdmissionView> {
    await this.mutate(candidate => {
      candidate.password = false
      candidate.verifier = undefined
      this.rotateEpoch(candidate)
    })
    return this.view()
  }

  /** Any policy edit rotates the epoch and permanently revokes every remembered token. */
  async setApprovalEnabled(enabled: boolean): Promise<HostAdmissionView> {
    if (typeof enabled !== 'boolean') throw new HostAdmissionStateError('A boolean approval policy is required.')
    await this.mutate(candidate => {
      candidate.approval = enabled
      this.rotateEpoch(candidate)
    })
    if (!enabled) this.cancelAllPending()
    return this.view()
  }

  async revokeToken(tokenId: string): Promise<HostAdmissionView> {
    await this.mutate(candidate => { candidate.tokens = candidate.tokens.filter(token => token.tokenId !== tokenId) })
    return this.view()
  }

  async revokeAllTokens(): Promise<HostAdmissionView> {
    await this.mutate(candidate => { candidate.tokens = [] })
    return this.view()
  }

  approve(id: string): boolean { return this.resolvePending(id, 'approved') }
  reject(id: string): boolean { return this.resolvePending(id, 'rejected') }

  /** Create a gate for exactly one Noise generation. */
  createSession(context: HostAdmissionSessionContext): HostAdmissionSession {
    const normalized = { ...context, origin: canonicalConnectionAdmissionOrigin(context.origin) }
    const sessionId = `adm-${++this.sessionSerial}-${random(9)}`
    this.cancelClientPending(normalized, sessionId)
    return new HostAdmissionSession(this, sessionId, normalized)
  }

  /** @internal */
  openApproval(sessionId: string, context: HostAdmissionSessionContext): Promise<'approved' | 'rejected' | 'cancelled'> {
    const clientKey = admissionClientKey(context)
    const existingId = this.pendingByClient.get(clientKey)
    if (existingId !== undefined) {
      const existing = this.pending.get(existingId)
      if (existing?.sessionId === sessionId) return existing.promise
      return Promise.resolve('rejected')
    }
    if (this.pending.size >= this.maxPendingApprovals || this.sessionClosed.has(sessionId)) return Promise.resolve('rejected')
    const id = `ap-${random(12)}`
    const requestedAt = this.clock.now()
    let settle: (result: 'approved' | 'rejected' | 'cancelled') => void = () => undefined
    const promise = new Promise<'approved' | 'rejected' | 'cancelled'>(resolve => { settle = resolve })
    const timer = this.timers.setTimeout(() => { this.resolvePending(id, 'cancelled') }, this.approvalTimeoutMs)
    timer.unref?.()
    const entry: PendingApproval = {
      clientKey,
      view: { id, clientDeviceId: context.clientDeviceId, clientIdentityKey: context.clientIdentityKey,
        connectionId: context.connectionId, requestedAt, expiresAt: requestedAt + this.approvalTimeoutMs },
      sessionId, resolve: settle, timer, promise,
    }
    this.pending.set(id, entry)
    this.pendingByClient.set(clientKey, id)
    const owned = this.pendingBySession.get(sessionId) ?? new Set<string>()
    owned.add(id)
    this.pendingBySession.set(sessionId, owned)
    return promise
  }

  private resolvePending(id: string, result: 'approved' | 'rejected' | 'cancelled'): boolean {
    const entry = this.pending.get(id)
    if (entry === undefined) return false
    this.pending.delete(id)
    if (this.pendingByClient.get(entry.clientKey) === id) this.pendingByClient.delete(entry.clientKey)
    const owned = this.pendingBySession.get(entry.sessionId)
    owned?.delete(id)
    if (owned?.size === 0) this.pendingBySession.delete(entry.sessionId)
    this.timers.clearTimeout(entry.timer)
    entry.resolve(result)
    return true
  }

  private cancelSessionPending(sessionId: string): void {
    this.sessionClosed.add(sessionId)
    for (const id of [...(this.pendingBySession.get(sessionId) ?? [])]) this.resolvePending(id, 'cancelled')
    this.sessionClosed.delete(sessionId)
  }

  private cancelAllPending(): void {
    for (const id of [...this.pending.keys()]) this.resolvePending(id, 'cancelled')
  }

  private cancelClientPending(context: HostAdmissionSessionContext, exceptSessionId: string): void {
    const id = this.pendingByClient.get(admissionClientKey(context))
    if (id === undefined) return
    if (this.pending.get(id)?.sessionId !== exceptSessionId) this.resolvePending(id, 'cancelled')
  }

  /** @internal */
  closeSession(sessionId: string): void { this.cancelSessionPending(sessionId) }

  /** @internal */
  failureDelay(clientDeviceId: string): number {
    const clientFailures = Math.min(30, (this.failuresByClient.get(clientDeviceId) ?? 0) + 1)
    this.failuresByClient.delete(clientDeviceId)
    this.failuresByClient.set(clientDeviceId, clientFailures)
    if (this.failuresByClient.size > 1024) {
      const oldest = this.failuresByClient.keys().next().value as string | undefined
      if (oldest !== undefined) this.failuresByClient.delete(oldest)
    }
    this.globalFailures = Math.min(30, this.globalFailures + 1)
    const clientDelay = Math.min(this.clientBackoffMaxMs, this.clientBackoffBaseMs * 2 ** Math.min(20, clientFailures - 1))
    const globalDelay = Math.min(this.globalBackoffMaxMs, this.globalBackoffBaseMs * 2 ** Math.min(20, this.globalFailures - 1))
    return Math.max(0, Math.max(clientDelay, globalDelay))
  }

  /** @internal */
  attemptSucceeded(clientDeviceId: string): void {
    this.failuresByClient.delete(clientDeviceId)
    this.globalFailures = 0
  }

  /** @internal */
  async verifyPassword(password: string, context: HostAdmissionSessionContext): Promise<boolean> {
    const verifier = this.state.verifier
    if (!this.state.password || verifier === undefined) return false
    const clientKey = admissionClientKey(context)
    if ((this.passwordAttempts.get(clientKey) ?? 0) >= 1 || this.passwordAttemptsTotal >= 4) return false
    this.passwordAttempts.set(clientKey, (this.passwordAttempts.get(clientKey) ?? 0) + 1)
    this.passwordAttemptsTotal += 1
    try {
      const expected = Buffer.from(decodeVerifierPart(verifier.hash, SCRYPT_KEY_BYTES))
      const salt = Buffer.from(decodeVerifierPart(verifier.salt, 32))
      const actual = await this.scrypt(Buffer.from(password, 'utf8'), salt, SCRYPT_KEY_BYTES, {
        N: verifier.N, r: verifier.r, p: verifier.p, maxmem: SCRYPT_MAXMEM,
      })
      return timingSafeEqual(actual, expected)
    } finally {
      const remaining = (this.passwordAttempts.get(clientKey) ?? 1) - 1
      if (remaining <= 0) this.passwordAttempts.delete(clientKey)
      else this.passwordAttempts.set(clientKey, remaining)
      this.passwordAttemptsTotal = Math.max(0, this.passwordAttemptsTotal - 1)
    }
  }

  /** @internal Issue a bearer only after a successful, still-current password attempt. */
  async issueToken(context: HostAdmissionSessionContext, passwordEpoch: string): Promise<string | undefined> {
    if (!this.state.password || this.state.passwordEpoch !== passwordEpoch) return undefined
    const tokenId = newTokenId()
    const secret = random(32)
    const digest = tokenDigest(tokenId, secret)
    const record: StoredToken = { tokenId, digest, origin: context.origin, hostDeviceId: context.hostDeviceId,
      hostIdentityKey: context.hostIdentityKey, clientDeviceId: context.clientDeviceId,
      clientIdentityKey: context.clientIdentityKey, passwordEpoch, createdAt: this.clock.now() }
    await this.mutate(candidate => {
      if (!candidate.password || candidate.passwordEpoch !== passwordEpoch) return
      candidate.tokens.push(record)
    })
    if (!this.state.tokens.includes(record)) return undefined
    return `${TOKEN_PREFIX}.${tokenId}.${secret}`
  }

  /** @internal */
  verifyToken(token: string, context: HostAdmissionSessionContext): boolean {
    if (!this.state.password) return false
    const parts = token.split('.')
    if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) return false
    const [, tokenId, secret] = parts as [string, string, string]
    if (!/^[0-9a-f]{32}$/.test(tokenId) || !/^[A-Za-z0-9_-]{43}$/.test(secret)) return false
    const record = this.state.tokens.find(candidate => candidate.tokenId === tokenId)
    if (record === undefined) return false
    const supplied = Buffer.from(tokenDigest(tokenId, secret), 'ascii')
    const expected = Buffer.from(record.digest, 'ascii')
    const digestMatches = supplied.length === expected.length && timingSafeEqual(supplied, expected)
    return digestMatches && record.passwordEpoch === this.state.passwordEpoch && record.origin === context.origin
      && record.hostDeviceId === context.hostDeviceId && record.hostIdentityKey === context.hostIdentityKey
      && record.clientDeviceId === context.clientDeviceId && record.clientIdentityKey === context.clientIdentityKey
  }

  /** @internal */
  async persistState(): Promise<void> { await this.persist(this.state) }

  private rotateEpoch(state: StoredState): void {
    state.passwordEpoch = newEpoch()
    state.tokens = []
  }

  private mutate(change: (candidate: StoredState) => void): Promise<void> {
    return this.enqueue(async () => {
      const candidate = structuredClone(this.state)
      change(candidate)
      await this.persist(candidate)
      this.state = candidate
    })
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const result = this.writeQueue.then(operation)
    this.writeQueue = result.catch(() => undefined)
    return result
  }

  private async persist(state: StoredState): Promise<void> {
    await this.persistWrite(this.filePath, JSON.stringify(state))
  }
}

/** One channel-bound gate. It is never reused by a new Noise handshake. */
export class HostAdmissionSession {
  private state: 'open' | 'activating' | 'admitted' | 'disabled' | 'closed' = 'open'
  constructor(private readonly manager: ConnectionAdmissionManager, private readonly sessionId: string, private readonly context: HostAdmissionSessionContext) {}

  /** Allow ordinary business on a no-policy channel, but answer describe explicitly. */
  disable(): void { this.state = 'disabled' }

  /** True means the message was consumed by the gate and must never reach business handlers. */
  intercept(message: RemoteMessage): boolean {
    if (this.state === 'disabled') {
      const payload = isRecord(message.payload) ? message.payload : undefined
      if (message.type === 'rpc.request' && payload?.method === 'connection.admission.describe') {
        if (!connectionAdmissionDescribeParamsSchema.safeParse(payload.params).success) {
          void this.reject(message.id, false)
        } else {
          void this.send(message.id, createRpcResponse(message.id, { required: false }))
        }
        return true
      }
      return false
    }
    if (this.state === 'admitted') return false
    if (this.state === 'closed') return true
    if (message.type !== 'rpc.request') {
      this.close('ADMISSION_REJECTED')
      void this.context.close?.('ADMISSION_REJECTED').catch(() => undefined)
      return true
    }
    const payload = isRecord(message.payload) ? message.payload : undefined
    const method = payload?.method
    if (typeof method !== 'string' || !isConnectionAdmissionMethod(method)) {
      void this.reject(message.id, false)
      return true
    }
    if (this.state === 'activating') {
      void this.reject(message.id, false)
      return true
    }
    void this.dispatch(message.id, method, payload?.params).catch(() => {
      if (this.state === 'open') void this.reject(message.id, true)
    })
    return true
  }

  /** Cancel pending prompts but keep an already admitted channel alive. */
  close(_code?: string): void {
    if (this.state === 'admitted') return
    this.state = 'closed'
    this.manager.closeSession(this.sessionId)
  }

  private async dispatch(id: string, method: string, params: unknown): Promise<void> {
    if (method === 'connection.admission.describe') {
      if (!connectionAdmissionDescribeParamsSchema.safeParse(params).success) return this.reject(id, true)
      const policy = this.manager.policy()
      // A policy disabled mid-handshake still lets this already-created gate finish
      // cleanly: attach business handlers first, then report the new no-policy state.
      if (!policy.required) return this.grant(id, async () => policy)
      return this.send(id, createRpcResponse(id, policy))
    }
    const policy = this.manager.policy()
    if (!policy.required) return this.reject(id, true)
    if (method === 'connection.admission.password') {
      const parsed = connectionAdmissionPasswordParamsSchema.safeParse(params)
      if (!parsed.success || !policy.password) return this.reject(id, true)
      const epoch = policy.passwordEpoch
      const valid = await this.manager.verifyPassword(parsed.data.password, this.context)
      if (!valid) return this.reject(id, true)
      if (this.state !== 'open') return this.reject(id, false)
      const current = this.manager.policy()
      if (!current.required || !current.password || current.passwordEpoch !== epoch) return this.reject(id, true)
      return this.grant(id, async (): Promise<ConnectionAdmissionPasswordResult> => {
        if (!parsed.data.remember) return { admitted: true }
        const token = await this.manager.issueToken(this.context, epoch)
        if (token === undefined) throw new Error('admission token could not be issued')
        return { admitted: true, rememberToken: token }
      })
    }
    if (method === 'connection.admission.token') {
      const parsed: SafeParse<ConnectionAdmissionTokenParams> = connectionAdmissionTokenParamsSchema.safeParse(params)
      if (!parsed.success || !policy.password) return this.reject(id, true)
      if (!this.manager.verifyToken(parsed.data.token, this.context)) return this.reject(id, true)
      return this.grant(id)
    }
    const parsed = connectionAdmissionApprovalParamsSchema.safeParse(params)
    if (!parsed.success || !policy.approval) return this.reject(id, true)
    const epoch = this.manager.generation()
    const result = await this.manager.openApproval(this.sessionId, this.context)
    const current = this.manager.policy()
    if (result !== 'approved' || this.state !== 'open' || !current.required || !current.approval || this.manager.generation() !== epoch) {
      return this.reject(id, true)
    }
    return this.grant(id)
  }

  private async grant(id: string, result?: () => Promise<unknown>): Promise<void> {
    if (this.state !== 'open') return this.reject(id, false)
    this.state = 'activating'
    // Claiming is synchronous; every losing path is now unable to authorize or issue a token.
    this.manager.closeSession(this.sessionId)
    let response: unknown
    try {
      response = result === undefined ? { admitted: true } : await result()
      await this.context.activate()
      await this.context.send(createRpcResponse(id, response))
      if (this.state !== 'activating') return
      this.state = 'admitted'
      this.manager.attemptSucceeded(admissionClientKey(this.context))
    } catch {
      this.state = 'closed'
      const token = isRecord(response) && typeof response.rememberToken === 'string' ? response.rememberToken : undefined
      const tokenId = token?.split('.')[1]
      if (tokenId !== undefined) await this.manager.revokeToken(tokenId).catch(() => undefined)
      await this.context.close?.('ADMISSION_REJECTED').catch(() => undefined)
    }
  }

  private async reject(id: string, penalize: boolean): Promise<void> {
    if (this.isClosed()) return
    const delay = penalize ? this.manager.failureDelay(admissionClientKey(this.context)) : 0
    if (delay > 0) await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, delay)
      timer.unref?.()
    })
    if (this.isClosed()) return
    await this.send(id, createRpcError(id, 'ADMISSION_REJECTED', 'Connection admission was rejected.'))
  }

  private isClosed(): boolean { return this.state === 'closed' }

  private async send(id: string, message: RemoteMessage): Promise<void> {
    try { await this.context.send(message) } catch { if (this.state !== 'admitted') this.close() }
  }
}

type SafeParse<T> = { success: true; data: T } | { success: false }