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
  serverPrivateKey: KeyObject,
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

interface PairingSession {
  sessionId: string
  state: PairingState
  createdAt: number
  expiresAt: number
  recoverUntil: number
  serverPrivateKey: KeyObject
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
  completing: Promise<void> | null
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

/**
 * In-memory `dsh-pairing-v1` + `fragment-ticket-v1` session coordinator for `apps/server`.
 * Never persists verification codes, ephemeral server private keys, or scan secrets to disk.
 */
export class PairingService {
  private readonly sessions = new Map<string, PairingSession>()
  private readonly bySecretHash = new Map<string, string>()
  private readonly maxActiveSessions: number
  private readonly cleanupTimer: ReturnType<typeof setInterval>

  constructor(private readonly store: Store, options: PairingServiceOptions = {}) {
    this.maxActiveSessions = options.maxActiveSessions ?? MAX_ACTIVE_PAIRING_SESSIONS
    this.cleanupTimer = setInterval(() => this.prune(Date.now()), 60_000)
    this.cleanupTimer.unref()
  }

  close(): void {
    clearInterval(this.cleanupTimer)
    this.sessions.clear()
    this.bySecretHash.clear()
  }

  private prune(now: number): void {
    for (const [id, session] of this.sessions) {
      if (now >= session.expiresAt && this.isActiveState(session.state)) {
        session.state = 'expired'
        session.verificationCode = undefined
      }
      if (now >= session.recoverUntil) {
        this.sessions.delete(id)
        this.bySecretHash.delete(session.scanSecretHash)
      }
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
    if (!session) throw new ApiError('PAIRING_NOT_FOUND', 404)
    if (now >= session.recoverUntil) {
      this.sessions.delete(sessionId)
      this.bySecretHash.delete(session.scanSecretHash)
      throw new ApiError('PAIRING_NOT_FOUND', 404)
    }
    if (now >= session.expiresAt && this.isActiveState(session.state)) {
      session.state = 'expired'
      session.verificationCode = undefined
    }
    return session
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

  createSession(parsedBody: unknown) {
    const now = Date.now()
    this.prune(now)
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
      serverPrivateKey: privateKey,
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
      completing: null,
    }
    this.sessions.set(sessionId, session)
    this.bySecretHash.set(scanSecretHash, sessionId)

    return {
      v: 1 as const,
      sessionId,
      expiresAt,
      serverPublicKey,
      scanSecret,
      host,
    }
  }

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
    if (now >= session.expiresAt && this.isActiveState(session.state)) {
      session.state = 'expired'
      session.verificationCode = undefined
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

  claim(sessionId: string, exactPath: string, rootJsonText: string, parsedBody: unknown, proof: string | undefined) {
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
      if (now >= session.expiresAt) {
        session.state = 'expired'
        session.verificationCode = undefined
        throw new ApiError('PAIRING_CLOSED', 409)
      }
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

    return {
      state: 'claimed' as const,
      verificationCode,
      expiresAt: session.expiresAt,
    }
  }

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

  async confirm(sessionId: string, exactPath: string, rootJsonText: string, parsedBody: unknown, proof: string | undefined) {
    const now = Date.now()
    const session = this.getRecoverableSession(sessionId, now)
    verifyPairingProof(session.serverPrivateKey, session.host.identityKey, session.sessionId, exactPath, rootJsonText, 'host', proof)
    const input = parseStrict(confirmSchema, parsedBody)
    const bodyHash = hash(rootJsonText)

    if (session.attemptConsumed) {
      if (session.submissionId !== null
        && constantTimeEqualStrings(input.submissionId, session.submissionId)
        && session.confirmBodyHash !== null
        && constantTimeEqualStrings(bodyHash, session.confirmBodyHash)) {
        if (session.completing) {
          await session.completing
          return this.statusView(session, 'host')
        }
        if (session.state === 'approved') {
          if (Date.now() >= session.expiresAt) {
            session.state = 'expired'
            return this.statusView(session, 'host')
          }
          await this.finalizeApproved(session)
        }
        return this.statusView(session, 'host')
      }
      throw new ApiError('PAIRING_ATTEMPT_USED', 409)
    }

    if (session.state === 'created') throw new ApiError('PAIRING_NOT_CLAIMED', 409)
    if (session.state !== 'claimed' || !session.mobile || session.verificationCode === undefined) {
      throw new ApiError('PAIRING_CLOSED', 409)
    }
    if (now >= session.expiresAt) {
      session.state = 'expired'
      session.verificationCode = undefined
      throw new ApiError('PAIRING_CLOSED', 409)
    }

    const expectedCode = session.verificationCode
    session.verificationCode = undefined
    session.attemptConsumed = true
    session.submissionId = input.submissionId
    session.confirmBodyHash = bodyHash

    if (!constantTimeEqualStrings(input.verificationCode, expectedCode)) {
      session.state = 'failed'
      session.failureReason = 'verification_failed'
      return this.statusView(session, 'host')
    }

    session.state = 'approved'
    await this.finalizeApproved(session)
    return this.statusView(session, 'host')
  }

  private async finalizeApproved(session: PairingSession): Promise<void> {
    if (session.completing) return session.completing
    const task = (async () => {
      const outcome = await this.store.completePairing(session.host, session.mobile!)
      if (!outcome.ok) {
        session.state = 'failed'
        session.failureReason = outcome.failureReason
        return
      }
      session.hostCredentials = outcome.hostCredentials
      session.mobileCredentials = outcome.mobileCredentials
      session.state = 'completed'
    })().finally(() => {
      if (session.completing === task) session.completing = null
    })
    session.completing = task
    return task
  }

  cancel(sessionId: string, side: 'host' | 'mobile', exactPath: string, rootJsonText: string, parsedBody: unknown, proof: string | undefined) {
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
    }
    return this.statusView(session, side)
  }

  private statusView(session: PairingSession, side: 'host' | 'mobile') {
    let credentials: PairingSideCredentials | null = null
    if (session.state === 'completed') {
      if (!session.mobile || !this.store.membershipFor(session.host.deviceId, session.mobile.deviceId)) {
        throw new ApiError('PAIRING_CLOSED', 409)
      }
      credentials = side === 'host' ? session.hostCredentials : session.mobileCredentials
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
