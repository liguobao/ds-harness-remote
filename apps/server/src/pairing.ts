import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual,
  type KeyObject,
} from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import {
  MAX_DEVICE_NAME_LENGTH,
  MAX_DEVICE_PLATFORM_LENGTH,
  MAX_DEVICE_VERSION_LENGTH,
  parseWireJson,
} from '@ds-harness-remote/protocol'
import { z } from 'zod'
import {
  ApiError,
  hash,
  type PairingDeviceInput,
  type PairingSideCredentials,
  type Store,
} from './store.js'

export const PAIRING_PROTOCOL = 'dsh-pairing-v1' as const
export const PAIRING_QR_FORMAT = 'fragment-ticket-v1' as const
export const MAX_PAIRING_BODY_BYTES = 8192
export const PAIRING_SESSION_TTL_MS = 180_000
export const PAIRING_RECOVER_GRACE_MS = 300_000
export const MAX_ACTIVE_PAIRING_SESSIONS = 1000

const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')
const IDENTITY_KEY_RE = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u
const DEVICE_ID_RE = /^(?:[0-9A-HJKMNP-TV-Z]{26}|[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/iu
const PLATFORM_RE = /^[a-z0-9][a-z0-9._-]*$/u
const EIGHT_DIGITS_RE = /^[0-9]{8}$/u

const utf8Length = (value: string): number => Buffer.byteLength(value, 'utf8')
const boundedUtf8 = (min: number, max: number) => z.string().refine(v => {
  const len = utf8Length(v)
  return len >= min && len <= max
})

const canonicalKey32Schema = z.string().regex(IDENTITY_KEY_RE).refine(value => {
  const raw = Buffer.from(value, 'base64url')
  return raw.length === 32 && raw.toString('base64url') === value
})

const optionalVersionSchema = boundedUtf8(1, MAX_DEVICE_VERSION_LENGTH).nullable().optional()

const pairingHostDeviceSchema = z.object({
  deviceId: z.string().regex(DEVICE_ID_RE),
  name: boundedUtf8(1, MAX_DEVICE_NAME_LENGTH).refine(v => v.trim().length > 0),
  role: z.literal('host'),
  platform: z.string().min(1).max(MAX_DEVICE_PLATFORM_LENGTH).regex(PLATFORM_RE),
  identityKey: canonicalKey32Schema,
  clientVersion: optionalVersionSchema,
  harnessVersion: optionalVersionSchema,
}).strict()

const pairingMobileDeviceSchema = z.object({
  deviceId: z.string().regex(DEVICE_ID_RE),
  name: boundedUtf8(1, MAX_DEVICE_NAME_LENGTH).refine(v => v.trim().length > 0),
  role: z.literal('client'),
  platform: z.string().min(1).max(MAX_DEVICE_PLATFORM_LENGTH).regex(PLATFORM_RE),
  identityKey: canonicalKey32Schema,
  clientVersion: optionalVersionSchema,
  harnessVersion: optionalVersionSchema,
}).strict()

const createSessionSchema = z.object({
  v: z.literal(1),
  device: pairingHostDeviceSchema,
  deepseekUserId: z.string().min(1).max(256).optional(),
}).strict()

const resolveSchema = z.object({
  ticket: canonicalKey32Schema,
}).strict()

const claimSchema = z.object({
  scanSecret: canonicalKey32Schema,
  device: pairingMobileDeviceSchema,
  deepseekUserId: z.string().min(1).max(256).optional(),
}).strict()

const emptyBodySchema = z.object({}).strict()

const confirmSchema = z.object({
  submissionId: z.string().min(16).max(128),
  verificationCode: z.string().regex(EIGHT_DIGITS_RE),
}).strict()

export const PAIR_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>DSH Go Device Pairing</title>
<style>
body{font-family:system-ui,-apple-system,sans-serif;max-width:460px;margin:12vh auto;padding:0 20px;line-height:1.6;color:#1f2328;background:#fff}
h1{font-size:1.25rem;margin:0 0 12px}
p{margin:0 0 12px;color:#57606a}
</style>
</head>
<body>
<h1>DSH Go Device Pairing</h1>
<p>Scan this QR code inside the DSH Go mobile app to pair with your computer.</p>
<p>Opening this link in a regular browser does not pair or authorize any device.</p>
</body>
</html>
`

export const PAIR_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"

function constantTimeEqualStrings(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

function keyObjectFromRawPrivate(privateKeyBase64Url: string): KeyObject {
  const raw = Buffer.from(privateKeyBase64Url, 'base64url')
  if (raw.length !== 32 || raw.toString('base64url') !== privateKeyBase64Url) {
    throw new ApiError('PAIRING_PROOF_INVALID', 401)
  }
  return createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, raw]),
    format: 'der',
    type: 'pkcs8',
  })
}

function keyObjectFromRawPublic(publicKeyBase64Url: string): KeyObject {
  const raw = Buffer.from(publicKeyBase64Url, 'base64url')
  if (raw.length !== 32 || raw.toString('base64url') !== publicKeyBase64Url) {
    throw new ApiError('PAIRING_PROOF_INVALID', 401)
  }
  return createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  })
}

function isLowOrderPublicKey(publicKeyBase64Url: string): boolean {
  try {
    const peer = keyObjectFromRawPublic(publicKeyBase64Url)
    const probe = generateKeyPairSync('x25519').privateKey
    const shared = diffieHellman({ privateKey: probe, publicKey: peer })
    try {
      return shared.every(byte => byte === 0)
    } finally {
      shared.fill(0)
    }
  } catch {
    return true
  }
}

/**
 * Compute `X-DSH-Pairing-Proof` per `docs/device-pairing-v1.md`:
 * `base64url(HMAC-SHA256(HKDF-SHA256(X25519(priv, pub), salt=sessionId, info="dsh-pairing-v1/<side>", L=32), "POST\n<exactPath>\n<hex(SHA256(rootJsonText))>"))`.
 */
export function computePairingProof(
  localPrivateKey: KeyObject | string,
  peerPublicKeyBase64Url: string,
  sessionId: string,
  exactPath: string,
  rootJsonText: string,
  side: 'host' | 'mobile',
): string {
  const priv = typeof localPrivateKey === 'string' ? keyObjectFromRawPrivate(localPrivateKey) : localPrivateKey
  const pub = keyObjectFromRawPublic(peerPublicKeyBase64Url)
  const shared = diffieHellman({ privateKey: priv, publicKey: pub })
  try {
    if (shared.every(byte => byte === 0)) {
      throw new ApiError('PAIRING_PROOF_INVALID', 401)
    }
    const proofKey = Buffer.from(hkdfSync(
      'sha256',
      shared,
      Buffer.from(sessionId, 'utf8'),
      Buffer.from(`dsh-pairing-v1/${side}`, 'utf8'),
      32,
    ))
    try {
      const bodyHash = createHash('sha256').update(rootJsonText, 'utf8').digest('hex')
      return createHmac('sha256', proofKey)
        .update(`POST\n${exactPath}\n${bodyHash}`, 'utf8')
        .digest('base64url')
    } finally {
      proofKey.fill(0)
    }
  } finally {
    shared.fill(0)
  }
}

export function verifyPairingProof(
  serverPrivateKey: KeyObject | string,
  peerPublicKeyBase64Url: string,
  sessionId: string,
  exactPath: string,
  rootJsonText: string,
  side: 'host' | 'mobile',
  presentedProof: string | undefined,
): void {
  if (!presentedProof || !/^[A-Za-z0-9_-]{43}$/u.test(presentedProof)) {
    throw new ApiError('PAIRING_PROOF_INVALID', 401)
  }
  let expected: string
  try {
    expected = computePairingProof(serverPrivateKey, peerPublicKeyBase64Url, sessionId, exactPath, rootJsonText, side)
  } catch {
    throw new ApiError('PAIRING_PROOF_INVALID', 401)
  }
  if (!constantTimeEqualStrings(presentedProof, expected)) {
    throw new ApiError('PAIRING_PROOF_INVALID', 401)
  }
}

export function readSinglePairingProofHeader(req: IncomingMessage): string | undefined {
  let value: string | undefined
  let count = 0
  const raw = req.rawHeaders
  for (let i = 0; i + 1 < raw.length; i += 2) {
    if (raw[i]!.toLowerCase() !== 'x-dsh-pairing-proof') continue
    count++
    value = raw[i + 1]
  }
  if (count !== 1) return undefined
  return value?.trim()
}

export async function readPairingJsonBody(req: IncomingMessage): Promise<{ rootJsonText: string; parsed: unknown }> {
  if (!req.headers['content-type']?.toLowerCase().startsWith('application/json')) {
    throw new ApiError('INVALID_MESSAGE', 415)
  }
  let length = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    length += chunk.length
    if (length > MAX_PAIRING_BODY_BYTES) throw new ApiError('FRAME_TOO_LARGE', 413)
    chunks.push(chunk)
  }
  const bytes = Buffer.concat(chunks)
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new ApiError('INVALID_MESSAGE', 422)
  }
  if (text.startsWith('\uFEFF')) throw new ApiError('INVALID_MESSAGE', 422)
  const rootJsonText = text.trim()
  let parsed: unknown
  try {
    parsed = parseWireJson(rootJsonText)
  } catch {
    throw new ApiError('INVALID_MESSAGE', 422)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ApiError('INVALID_MESSAGE', 422)
  }
  return { rootJsonText, parsed }
}

type PairingState = 'created' | 'claimed' | 'approved' | 'completed' | 'failed' | 'cancelled' | 'expired'

export interface PairingSession {
  sessionId: string
  state: PairingState
  createdAt: number
  expiresAt: number
  recoverUntil: number
  serverPrivateKey: string
  serverPublicKey: string
  scanSecretHash: string
  host: PairingDeviceInput
  mobile: PairingDeviceInput | null
  claimBodyHash: string | null
  verificationCode: string | undefined
  attemptConsumed: boolean
  submissionId: string | null
  confirmBodyHash: string | null
  failureReason: string | null
  hostCredentials: PairingSideCredentials | null
  mobileCredentials: PairingSideCredentials | null
  membershipId?: string
}

function normalizePairingDevice(input: z.infer<typeof pairingHostDeviceSchema> | z.infer<typeof pairingMobileDeviceSchema>): PairingDeviceInput {
  return {
    deviceId: input.deviceId,
    name: input.name,
    role: input.role,
    platform: input.platform,
    identityKey: input.identityKey,
    clientVersion: input.clientVersion ?? null,
    harnessVersion: input.role === 'host' ? (input.harnessVersion ?? null) : null,
  }
}

function parseStrict<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) throw new ApiError('INVALID_MESSAGE', 422)
  return result.data
}

export interface PairingServiceOptions {
  maxActiveSessions?: number
}

export class PairingService {
  private readonly sessions = new Map<string, PairingSession>()
  private readonly bySecretHash = new Map<string, string>()
  private readonly maxActiveSessions: number
  private readonly cleanupTimer: ReturnType<typeof setInterval>

  private pending: Promise<void> = Promise.resolve()

  constructor(private readonly store: Store, options: PairingServiceOptions = {}) {
    this.maxActiveSessions = options.maxActiveSessions ?? MAX_ACTIVE_PAIRING_SESSIONS
    for (const session of store.loadPairings()) this.remember(session)
    const cleanup = () => { void this.prune().catch(() => { /* already reported by serial */ }) }
    cleanup()
    this.cleanupTimer = setInterval(cleanup, 60_000)
    this.cleanupTimer.unref()
  }

  async close(): Promise<void> {
    clearInterval(this.cleanupTimer)
    await this.pending
    this.sessions.clear()
    this.bySecretHash.clear()
  }

  // Serialize transitions across asynchronous saves. Reads only see committed snapshots.
  private serial<A extends unknown[], T>(fn: (...args: A) => Promise<T>) {
    return (...args: A) => {
      const result = this.pending.then(() => fn(...args)).catch((error: unknown) => {
        if (error instanceof ApiError) throw error
        this.store.onPersistError(error)
        throw new ApiError('AUTHORIZATION_SYNC_PENDING', 503)
      })
      this.pending = result.then(() => undefined, () => undefined)
      return result
    }
  }

  private remember(session: PairingSession): void {
    this.sessions.set(session.sessionId, session)
    this.bySecretHash.set(session.scanSecretHash, session.sessionId)
  }

  private async commit(session: PairingSession): Promise<void> {
    await this.store.savePairings([session])
    this.remember(session)
  }

  private readonly prune = this.serial(async () => this.cleanup(Date.now()))

  private async cleanup(now: number): Promise<void> {
    const expired: PairingSession[] = []
    const removed: string[] = []
    for (const [id, session] of this.sessions) {
      if (now >= session.recoverUntil) removed.push(id)
      else if (now >= session.expiresAt && this.isActiveState(session.state)) {
        expired.push({ ...session, state: 'expired', verificationCode: undefined })
      }
    }
    if (!expired.length && !removed.length) return
    await this.store.savePairings(expired, removed)
    for (const session of expired) this.remember(session)
    for (const id of removed) {
      this.bySecretHash.delete(this.sessions.get(id)!.scanSecretHash)
      this.sessions.delete(id)
    }
  }

  private isActiveState(state: PairingState): boolean {
    return state === 'created' || state === 'claimed' || state === 'approved'
  }

  private activeSessionCount(now: number): number {
    let count = 0
    for (const session of this.sessions.values()) {
      if (this.isActiveState(session.state) && now < session.expiresAt) count++
    }
    return count
  }

  private getRecoverableSession(sessionId: string, now: number): PairingSession {
    const session = this.sessions.get(sessionId)
    if (!session || now >= session.recoverUntil) throw new ApiError('PAIRING_NOT_FOUND', 404)
    if (now >= session.expiresAt && this.isActiveState(session.state)) {
      return { ...session, state: 'expired', verificationCode: undefined }
    }
    return { ...session }
  }

  private assertDeviceNotConflicting(device: PairingDeviceInput): void {
    const existing = this.store.getRaw(device.deviceId)
    if (existing) {
      if (existing.revoked || existing.descriptor.role !== device.role || existing.descriptor.identityKey !== device.identityKey) {
        throw new ApiError('PAIRING_DEVICE_CONFLICT', 409)
      }
    }
    if (this.store.hasOtherDeviceWithKey(device.deviceId, device.identityKey)) {
      throw new ApiError('PAIRING_DEVICE_CONFLICT', 409)
    }
  }

  readonly createSession = this.serial(async (parsedBody: unknown) => {
    const now = Date.now()
    await this.cleanup(now)
    const input = parseStrict(createSessionSchema, parsedBody)
    if (isLowOrderPublicKey(input.device.identityKey)) {
      throw new ApiError('INVALID_MESSAGE', 422)
    }
    const host = normalizePairingDevice(input.device)
    this.assertDeviceNotConflicting(host)
    if (this.activeSessionCount(now) >= this.maxActiveSessions) {
      throw new ApiError('PAIRING_BUSY', 429)
    }

    const { publicKey, privateKey } = generateKeyPairSync('x25519')
    const spki = publicKey.export({ format: 'der', type: 'spki' })
    const serverPublicKey = spki.subarray(spki.length - 32).toString('base64url')
    const scanSecret = randomBytes(32).toString('base64url')
    const scanSecretHash = hash(scanSecret)
    const sessionId = randomUUID()
    const expiresAt = now + PAIRING_SESSION_TTL_MS
    const recoverUntil = expiresAt + PAIRING_RECOVER_GRACE_MS

    const session: PairingSession = {
      sessionId,
      state: 'created',
      createdAt: now,
      expiresAt,
      recoverUntil,
      serverPrivateKey: privateKey.export({ format: 'jwk' }).d!,
      serverPublicKey,
      scanSecretHash,
      host,
      mobile: null,
      claimBodyHash: null,
      verificationCode: undefined,
      attemptConsumed: false,
      submissionId: null,
      confirmBodyHash: null,
      failureReason: null,
      hostCredentials: null,
      mobileCredentials: null,
    }
    await this.commit(session)

    return {
      v: 1 as const,
      sessionId,
      expiresAt,
      serverPublicKey,
      scanSecret,
      host,
    }
  })

  resolveTicket(parsedBody: unknown) {
    const now = Date.now()
    const input = parseStrict(resolveSchema, parsedBody)
    const ticketHash = hash(input.ticket)
    const sessionId = this.bySecretHash.get(ticketHash)
    if (!sessionId) throw new ApiError('PAIRING_NOT_FOUND', 404)
    const session = this.sessions.get(sessionId)
    if (!session || !constantTimeEqualStrings(session.scanSecretHash, ticketHash)) {
      throw new ApiError('PAIRING_NOT_FOUND', 404)
    }
    if (session.state !== 'created' || now >= session.expiresAt) {
      throw new ApiError('PAIRING_NOT_FOUND', 404)
    }
    return {
      v: 1 as const,
      sessionId: session.sessionId,
      expiresAt: session.expiresAt,
      serverPublicKey: session.serverPublicKey,
      scanSecret: input.ticket,
      host: session.host,
    }
  }

  readonly claim = this.serial(async (sessionId: string, exactPath: string, rootJsonText: string, parsedBody: unknown, proof: string | undefined) => {
    const now = Date.now()
    const input = parseStrict(claimSchema, parsedBody)
    if (isLowOrderPublicKey(input.device.identityKey)) {
      throw new ApiError('INVALID_MESSAGE', 422)
    }
    const session = this.getRecoverableSession(sessionId, now)
    const mobile = normalizePairingDevice(input.device)
    if (mobile.deviceId === session.host.deviceId || mobile.identityKey === session.host.identityKey) {
      throw new ApiError('PAIRING_DEVICE_CONFLICT', 409)
    }

    const proofKeyOwner = session.mobile ? session.mobile.identityKey : mobile.identityKey
    verifyPairingProof(session.serverPrivateKey, proofKeyOwner, session.sessionId, exactPath, rootJsonText, 'mobile', proof)

    if (!constantTimeEqualStrings(hash(input.scanSecret), session.scanSecretHash)) {
      throw new ApiError('PAIRING_SCAN_INVALID', 401)
    }
    this.assertDeviceNotConflicting(mobile)

    const bodyHash = hash(rootJsonText)
    if (session.state === 'claimed') {
      if (session.mobile
        && session.mobile.deviceId === mobile.deviceId
        && session.mobile.identityKey === mobile.identityKey
        && session.claimBodyHash !== null
        && constantTimeEqualStrings(bodyHash, session.claimBodyHash)
        && session.verificationCode !== undefined) {
        return {
          state: 'claimed' as const,
          verificationCode: session.verificationCode,
          expiresAt: session.expiresAt,
        }
      }
      throw new ApiError('PAIRING_CLOSED', 409)
    }

    if (session.state !== 'created' || now >= session.expiresAt) {
      throw new ApiError('PAIRING_CLOSED', 409)
    }

    const verificationCode = String(randomInt(0, 100_000_000)).padStart(8, '0')
    session.mobile = mobile
    session.claimBodyHash = bodyHash
    session.verificationCode = verificationCode
    session.state = 'claimed'
    await this.commit(session)

    return {
      state: 'claimed' as const,
      verificationCode,
      expiresAt: session.expiresAt,
    }
  })

  status(sessionId: string, side: 'host' | 'mobile', exactPath: string, rootJsonText: string, parsedBody: unknown, proof: string | undefined) {
    const now = Date.now()
    const session = this.getRecoverableSession(sessionId, now)
    if (side === 'mobile' && !session.mobile) {
      throw new ApiError('PAIRING_NOT_CLAIMED', 409)
    }
    const peerKey = side === 'host' ? session.host.identityKey : session.mobile!.identityKey
    verifyPairingProof(session.serverPrivateKey, peerKey, session.sessionId, exactPath, rootJsonText, side, proof)
    parseStrict(emptyBodySchema, parsedBody)
    return this.statusView(session, side)
  }

  readonly confirm = this.serial(async (sessionId: string, exactPath: string, rootJsonText: string, parsedBody: unknown, proof: string | undefined) => {
    const now = Date.now()
    const session = this.getRecoverableSession(sessionId, now)
    verifyPairingProof(session.serverPrivateKey, session.host.identityKey, session.sessionId, exactPath, rootJsonText, 'host', proof)
    const input = parseStrict(confirmSchema, parsedBody)
    const bodyHash = hash(rootJsonText)

    if (session.attemptConsumed) {
      if (!session.submissionId || !constantTimeEqualStrings(input.submissionId, session.submissionId)
        || !session.confirmBodyHash || !constantTimeEqualStrings(bodyHash, session.confirmBodyHash)) {
        throw new ApiError('PAIRING_ATTEMPT_USED', 409)
      }
    } else {
      if (session.state === 'created') throw new ApiError('PAIRING_NOT_CLAIMED', 409)
      if (session.state !== 'claimed' || !session.mobile || !session.verificationCode) {
        throw new ApiError('PAIRING_CLOSED', 409)
      }
      const approved = constantTimeEqualStrings(input.verificationCode, session.verificationCode)
      session.verificationCode = undefined
      session.attemptConsumed = true
      session.submissionId = input.submissionId
      session.confirmBodyHash = bodyHash
      session.state = approved ? 'approved' : 'failed'
      if (!approved) session.failureReason = 'verification_failed'
      // Consume the one attempt before registering either device. Only an identical
      // retry may resume a durable approval after a failed second write.
      await this.commit(session)
    }
    if (session.state !== 'approved') return this.statusView(session, 'host')
    const outcome = await this.store.completePairing(session)
    if (!outcome.ok) {
      const failed = { ...session, state: 'failed' as const, failureReason: outcome.failureReason }
      await this.commit(failed)
      return this.statusView(failed, 'host')
    }
    const completed: PairingSession = {
      ...session, state: 'completed', membershipId: outcome.membershipId,
      hostCredentials: outcome.hostCredentials, mobileCredentials: outcome.mobileCredentials,
    }
    this.remember(completed)
    return this.statusView(completed, 'host')
  })

  readonly cancel = this.serial(async (sessionId: string, side: 'host' | 'mobile', exactPath: string, rootJsonText: string, parsedBody: unknown, proof: string | undefined) => {
    const now = Date.now()
    const session = this.getRecoverableSession(sessionId, now)
    if (side === 'mobile' && !session.mobile) {
      throw new ApiError('PAIRING_NOT_CLAIMED', 409)
    }
    const peerKey = side === 'host' ? session.host.identityKey : session.mobile!.identityKey
    verifyPairingProof(session.serverPrivateKey, peerKey, session.sessionId, exactPath, rootJsonText, side, proof)
    parseStrict(emptyBodySchema, parsedBody)
    if (this.isActiveState(session.state)) {
      session.state = 'cancelled'
      session.verificationCode = undefined
      await this.commit(session)
    }
    return this.statusView(session, side)
  })

  private statusView(session: PairingSession, side: 'host' | 'mobile') {
    let credentials: PairingSideCredentials | null = null
    if (session.state === 'completed') {
      if (!session.mobile || !session.membershipId
        || this.store.membershipFor(session.host.deviceId, session.mobile.deviceId)?.membershipId !== session.membershipId) {
        throw new ApiError('PAIRING_CLOSED', 409)
      }
      credentials = side === 'host' ? session.hostCredentials : session.mobileCredentials
      if (!credentials || !this.store.canRecoverPairing(credentials)) throw new ApiError('PAIRING_CLOSED', 409)
    }
    return {
      v: 1 as const,
      sessionId: session.sessionId,
      state: session.state,
      expiresAt: session.expiresAt,
      recoverUntil: session.recoverUntil,
      failureReason: session.failureReason,
      attemptConsumed: session.attemptConsumed,
      submissionId: side === 'host' ? session.submissionId : null,
      host: session.host,
      mobile: session.mobile,
      credentials,
    }
  }
}
