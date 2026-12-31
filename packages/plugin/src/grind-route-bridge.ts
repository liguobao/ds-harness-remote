import {
  MAX_SECURE_MESSAGE_BYTES,
  grindRouteCallParamsSchema,
  type GrindRouteCallParams,
  type GrindRouteCallResult,
} from '@ds-harness-remote/protocol'
import { z } from 'zod'
import type { SafeLogger } from './logging.js'
import type { GrindHttpDispatcher } from './grind-http.js'
import {
  GrindUpload,
  MAX_GRIND_UPLOAD_TOTAL_BYTES,
  isValidGrindMaterialFileName,
} from './grind-upload.js'
import { RpcError } from './safe-error.js'

export const GRIND_ROUTE_PREFIX = '/diagnostic-tutor' as const

/** Hard byte cap for `/diagnostic-tutor/picture/one` responses (fits within 4 MiB even after base64). */
export const MAX_GRIND_PICTURE_BYTES = 2 * 1024 * 1024
/** Hard cap for single-page base64 payloads returned by `/diagnostic-tutor/book/page`. */
export const MAX_GRIND_BOOK_PAGE_BASE64_BYTES = 3 * 1024 * 1024
/** Local Grind route call timeout, mirroring `PluginRouteBridge`. */
const GRIND_ROUTE_TIMEOUT_MS = 30_000
/** Maximum text length accepted by `POST /diagnostic-tutor/voice/speak`. */
export const MAX_GRIND_VOICE_SPEAK_TEXT_LENGTH = 4000

/**
 * Audited fail-closed GET allowlist for `dsh-grind`.
 * Denied groups/routes (never added here):
 * - `/diagnostic-tutor/voice/sapi/voices`
 * - `/diagnostic-tutor/obsidian/*`
 */
export const GRIND_ALLOWED_GET_PATHS = new Set<string>([
  // 1. /diagnostic-tutor/study
  '/diagnostic-tutor/study/topics',
  '/diagnostic-tutor/study/topic',
  '/diagnostic-tutor/study/activity',
  '/diagnostic-tutor/study/recall',
  '/diagnostic-tutor/study/model',
  '/diagnostic-tutor/study/model/choices',
  // 2. /diagnostic-tutor/course
  '/diagnostic-tutor/course/state',
  '/diagnostic-tutor/course/notes',
  // 3. /diagnostic-tutor/lecture
  '/diagnostic-tutor/lecture/state',
  '/diagnostic-tutor/lecture/jots',
  '/diagnostic-tutor/lecture/efforts',
  '/diagnostic-tutor/lecture/lab-art',
  // 4. /diagnostic-tutor/api
  '/diagnostic-tutor/api/goal',
  '/diagnostic-tutor/api/blueprint',
  // 5. /diagnostic-tutor/picture
  '/diagnostic-tutor/picture/one',
  '/diagnostic-tutor/picture/settings',
  // 6. /diagnostic-tutor/book
  '/diagnostic-tutor/book/list',
  '/diagnostic-tutor/book/one',
  '/diagnostic-tutor/book/page',
  '/diagnostic-tutor/book/article',
  '/diagnostic-tutor/book/eyes',
  // 7. /diagnostic-tutor/voice
  '/diagnostic-tutor/voice/state',
  // 8. /diagnostic-tutor/hear
  '/diagnostic-tutor/hear/state',
  // 9. /diagnostic-tutor/web
  '/diagnostic-tutor/web/courses',
])

/**
 * Audited fail-closed POST allowlist for `dsh-grind`.
 * Permanently denied mutations (never added here):
 * - `POST /diagnostic-tutor/study/erase` (no remote permanent deletion)
 * - `POST /diagnostic-tutor/study/update`
 * - `POST /diagnostic-tutor/course/notes/save`
 * - `POST /diagnostic-tutor/book/add`, `/book/photos`, `/book/import` (only chunked `/book/chunk` is exposed)
 * - `POST /diagnostic-tutor/voice/gptsovits/*`, `/community/*`, `/openai/endpoint*`
 * - `POST /diagnostic-tutor/hear/text`
 * - `POST /diagnostic-tutor/web/search`, `/web/add`
 * - `/diagnostic-tutor/obsidian/*`
 */
export const GRIND_ALLOWED_POST_PATHS = new Set<string>([
  // 1. /diagnostic-tutor/study
  '/diagnostic-tutor/study/room',
  '/diagnostic-tutor/study/open',
  '/diagnostic-tutor/study/arrange',
  '/diagnostic-tutor/study/remove',
  '/diagnostic-tutor/study/restore',
  '/diagnostic-tutor/study/recall',
  '/diagnostic-tutor/study/model',
  // 2. /diagnostic-tutor/course
  '/diagnostic-tutor/course/start',
  '/diagnostic-tutor/course/basics',
  '/diagnostic-tutor/course/way',
  '/diagnostic-tutor/course/answers',
  '/diagnostic-tutor/course/intake/skip',
  '/diagnostic-tutor/course/gauge/answer',
  '/diagnostic-tutor/course/gauge/move',
  '/diagnostic-tutor/course/gauge/skip',
  '/diagnostic-tutor/course/gauge/settle',
  '/diagnostic-tutor/course/gauge/pace',
  '/diagnostic-tutor/course/textbooks/draft',
  '/diagnostic-tutor/course/textbooks/search',
  '/diagnostic-tutor/course/textbooks',
  '/diagnostic-tutor/course/exam/pick',
  '/diagnostic-tutor/course/exam/move',
  '/diagnostic-tutor/course/plan/edit',
  '/diagnostic-tutor/course/plan/ask',
  '/diagnostic-tutor/course/plan/keep',
  '/diagnostic-tutor/course/plan/confirm',
  '/diagnostic-tutor/course/freshen',
  '/diagnostic-tutor/course/lesson',
  '/diagnostic-tutor/course/lesson/again',
  '/diagnostic-tutor/course/lesson/rest',
  '/diagnostic-tutor/course/lesson/keep',
  '/diagnostic-tutor/course/quiz',
  '/diagnostic-tutor/course/check',
  '/diagnostic-tutor/course/quiz/answer',
  '/diagnostic-tutor/course/quiz/skip',
  '/diagnostic-tutor/course/work',
  '/diagnostic-tutor/course/work/again',
  '/diagnostic-tutor/course/work/skip',
  '/diagnostic-tutor/course/work/bridge',
  '/diagnostic-tutor/course/work/switch',
  '/diagnostic-tutor/course/ask',
  '/diagnostic-tutor/course/nudge',
  '/diagnostic-tutor/course/share',
  '/diagnostic-tutor/course/import',
  '/diagnostic-tutor/course/import/level',
  '/diagnostic-tutor/course/import/books',
  // 3. /diagnostic-tutor/lecture
  '/diagnostic-tutor/lecture/start',
  '/diagnostic-tutor/lecture/cursor',
  '/diagnostic-tutor/lecture/anchor',
  '/diagnostic-tutor/lecture/guess',
  '/diagnostic-tutor/lecture/reply',
  '/diagnostic-tutor/lecture/question',
  '/diagnostic-tutor/lecture/retell',
  '/diagnostic-tutor/lecture/jots',
  '/diagnostic-tutor/lecture/continue',
  // 4. /diagnostic-tutor/api
  '/diagnostic-tutor/api/start',
  '/diagnostic-tutor/api/probes/answer',
  '/diagnostic-tutor/api/diagnosis/end',
  '/diagnostic-tutor/api/nudge',
  '/diagnostic-tutor/api/blueprint/preview',
  '/diagnostic-tutor/api/blueprint/draft',
  '/diagnostic-tutor/api/blueprint/edit',
  '/diagnostic-tutor/api/blueprint/confirm',
  '/diagnostic-tutor/api/blueprint/replan',
  // 5. /diagnostic-tutor/picture
  '/diagnostic-tutor/picture/off',
  '/diagnostic-tutor/picture/wiki',
  '/diagnostic-tutor/picture/web',
  // 6. /diagnostic-tutor/book
  '/diagnostic-tutor/book/check',
  '/diagnostic-tutor/book/chunk',
  '/diagnostic-tutor/book/scan',
  '/diagnostic-tutor/book/progress',
  '/diagnostic-tutor/book/halt',
  '/diagnostic-tutor/book/forget',
  // 7. /diagnostic-tutor/share (returns HTML string for native save dialog; never executed in WebView)
  '/diagnostic-tutor/share/lesson',
  '/diagnostic-tutor/share/notes',
  // 8. /diagnostic-tutor/voice (strictly validated speak)
  '/diagnostic-tutor/voice/speak',
])

const PICTURE_ONE_ALLOWED_QUERY_KEYS = new Set(['pick', 'PICK', 'topic', 'sessionId', 'w', 'width', 'size'])
const FORBIDDEN_URL_PARAM_KEYS = new Set([
  'url', 'src', 'href', 'uri', 'imageurl', 'image_url', 'endpoint', 'proxy', 'target', 'redirect',
])

/**
 * Linear-time (ReDoS-free) character class for `PICK` parameter values.
 * Rejects URL schemes, protocol-relative URLs, path traversal, and control chars.
 */
const SAFE_PICK_VALUE_PATTERN = /^[A-Za-z0-9._:\-(), /\u4e00-\u9fff]{1,256}$/u
const FORBIDDEN_URL_SCHEME_PREFIX = /^(?:https?|file|ftp|data|javascript|vbscript|blob|ws|wss):/iu
const SAFE_VOICE_ID_PATTERN = /^[A-Za-z0-9._:@/-]{1,128}$/u
const SAFE_LOCALE_PATTERN = /^[A-Za-z0-9_-]{1,32}$/u

const sessionIdOnlyBodySchema = z.object({
  sessionId: z.string().trim().min(1).max(256),
}).strict()

const studyModelOwnSchema = z.object({
  provider: z.string().trim().min(1).max(128),
  model: z.string().trim().min(1).max(256),
  reasoningEffort: z.string().trim().min(1).max(64).nullable().optional(),
  answerEffort: z.string().trim().min(1).max(64).nullable().optional(),
}).strict()

const studyModelBodySchema = z.object({
  own: studyModelOwnSchema.nullable(),
}).strict()

const shareLessonBodySchema = z.object({
  key: z.string().trim().min(1).max(256),
  cover: z.boolean().optional(),
}).strict()

const shareNotesBodySchema = z.object({
  key: z.string().trim().min(1).max(256),
  look: z.string().trim().min(1).max(64),
  points: z.array(z.string().max(512)).max(200).optional(),
}).strict()

const bookCheckBodySchema = z.object({
  name: z.string().trim().min(1).max(256).refine(isValidGrindMaterialFileName, {
    message: 'Invalid material file name.',
  }),
  size: z.number().int().min(0).max(MAX_GRIND_UPLOAD_TOTAL_BYTES),
}).strict()

const bookScanBodySchema = z.object({
  id: z.string().trim().min(1).max(256).optional(),
  bookId: z.string().trim().min(1).max(256).optional(),
  sessionId: z.string().trim().min(1).max(256).optional(),
}).strict()

const courseImportBodySchema = z.object({
  course: z.record(z.string().min(1).max(128), z.unknown()).optional(),
  data: z.record(z.string().min(1).max(128), z.unknown()).optional(),
  json: z.string().min(1).max(MAX_SECURE_MESSAGE_BYTES).optional(),
  workspaceId: z.string().trim().min(1).max(256).optional(),
  sessionId: z.string().trim().min(1).max(256).optional(),
  title: z.string().trim().min(1).max(256).optional(),
}).strict().refine(
  value => value.course !== undefined || value.data !== undefined || value.json !== undefined,
  { message: 'Course import requires course, data, or json payload.' },
)

const courseImportLevelBodySchema = z.object({
  sessionId: z.string().trim().min(1).max(256),
  level: z.union([z.string().trim().min(1).max(64), z.number().int().min(0).max(100)]),
}).strict()

const courseImportBooksBodySchema = z.object({
  sessionId: z.string().trim().min(1).max(256),
  books: z.array(z.union([
    z.string().trim().min(1).max(256),
    z.object({
      id: z.string().trim().min(1).max(256).optional(),
      bookId: z.string().trim().min(1).max(256).optional(),
      name: z.string().trim().min(1).max(256).optional(),
    }).strict(),
  ])).max(64),
}).strict()

const voiceSpeakBodySchema = z.object({
  text: z.string().trim().min(1).max(MAX_GRIND_VOICE_SPEAK_TEXT_LENGTH),
  voice: z.string().regex(SAFE_VOICE_ID_PATTERN).optional(),
  locale: z.string().regex(SAFE_LOCALE_PATTERN).optional(),
  priority: z.union([z.number().int().min(0).max(10), z.enum(['low', 'normal', 'high'])]).optional(),
}).strict()

export interface PublicGrindVoiceEntry {
  readonly id: string
  readonly name: string
}

export interface PublicGrindOpenAiProvider {
  readonly id: string
  readonly name: string
  readonly voices: PublicGrindVoiceEntry[]
}

export interface PublicGrindVoiceState {
  readonly ok: boolean
  readonly ready: boolean
  readonly deepseek?: { readonly ready: boolean }
  readonly openai?: PublicGrindOpenAiProvider[]
  readonly gptsovits?: {
    readonly version?: string
    readonly voices: PublicGrindVoiceEntry[]
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Strictly normalize and validate a Grind route path.
 * Rejects traversal, encoded separators, double slashes, backslashes, query/hash,
 * NUL/control chars, and any path outside `/diagnostic-tutor/*`.
 */
export function normalizeGrindRoutePath(rawPath: string): string {
  if (rawPath.length === 0 || rawPath.length > 256) {
    throw new RpcError('INVALID_MESSAGE', 'The Grind route path is invalid.')
  }
  // Reject control characters, whitespace, backslashes, percent-encoding, query/hash.
  if (/[\u0000-\u0020\u007f\\?#%]/.test(rawPath) || !rawPath.startsWith('/')) {
    throw new RpcError('INVALID_MESSAGE', 'The Grind route path contains forbidden characters.')
  }
  if (!rawPath.startsWith(`${GRIND_ROUTE_PREFIX}/`)) {
    throw new RpcError('METHOD_NOT_ALLOWED', 'The requested Grind route is not allowed.')
  }
  if (rawPath.includes('//') || rawPath.endsWith('/')) {
    throw new RpcError('INVALID_MESSAGE', 'The Grind route path is not canonical.')
  }
  const segments = rawPath.split('/').slice(1)
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new RpcError('INVALID_MESSAGE', 'Path traversal is forbidden in Grind routes.')
  }
  return rawPath
}

export function isAllowedGrindRoute(method: 'GET' | 'POST', normalizedPath: string): boolean {
  return method === 'GET'
    ? GRIND_ALLOWED_GET_PATHS.has(normalizedPath)
    : GRIND_ALLOWED_POST_PATHS.has(normalizedPath)
}

export function isValidGrindPickValue(value: string): boolean {
  if (value.length === 0 || value.length > 256) return false
  if (
    value.startsWith('/')
    || value.endsWith('/')
    || value.includes('://')
    || value.includes('//')
    || value.includes('..')
    || value.includes('\\')
    || value.includes('%')
  ) {
    return false
  }
  if (FORBIDDEN_URL_SCHEME_PREFIX.test(value.trim())) return false
  return SAFE_PICK_VALUE_PATTERN.test(value)
}

function assertNoNestedRequestAliasShadowing(value: unknown, depth = 0): void {
  if (depth > 8 || value === null || value === undefined || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value) assertNoNestedRequestAliasShadowing(item, depth + 1)
    return
  }
  const record = value as Record<string, unknown>
  if (Object.hasOwn(record, 'args') && isPlainRecord(record.args) && Object.hasOwn(record.args, 'request')) {
    throw new RpcError('INVALID_MESSAGE', 'Nested args.request alias shadowing is forbidden.')
  }
  for (const child of Object.values(record)) {
    assertNoNestedRequestAliasShadowing(child, depth + 1)
  }
}

function validateStrictPostBody(normalizedPath: string, body: Record<string, unknown> | null | undefined): Record<string, unknown> | null | undefined {
  const parseWith = <T extends Record<string, unknown>>(schema: z.ZodType<T>, label: string): T => {
    try {
      return schema.parse(body ?? {})
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new RpcError('INVALID_MESSAGE', `Invalid payload for ${label}.`)
      }
      throw error
    }
  }

  switch (normalizedPath) {
    case '/diagnostic-tutor/study/remove':
    case '/diagnostic-tutor/study/restore':
    case '/diagnostic-tutor/course/share':
      return parseWith(sessionIdOnlyBodySchema, normalizedPath)
    case '/diagnostic-tutor/study/model':
      return parseWith(studyModelBodySchema, normalizedPath)
    case '/diagnostic-tutor/share/lesson':
      return parseWith(shareLessonBodySchema, normalizedPath)
    case '/diagnostic-tutor/share/notes':
      return parseWith(shareNotesBodySchema, normalizedPath)
    case '/diagnostic-tutor/book/check':
      return parseWith(bookCheckBodySchema, normalizedPath)
    case '/diagnostic-tutor/book/scan':
      return parseWith(bookScanBodySchema, normalizedPath)
    case '/diagnostic-tutor/course/import':
      return parseWith(courseImportBodySchema, normalizedPath)
    case '/diagnostic-tutor/course/import/level':
      return parseWith(courseImportLevelBodySchema, normalizedPath)
    case '/diagnostic-tutor/course/import/books':
      return parseWith(courseImportBooksBodySchema, normalizedPath)
    case '/diagnostic-tutor/voice/speak':
      return parseWith(voiceSpeakBodySchema, normalizedPath)
    default:
      return body
  }
}

function validatePictureRouteParams(params: GrindRouteCallParams, normalizedPath: string): void {
  if (params.query !== undefined) {
    for (const [key, value] of Object.entries(params.query)) {
      if (FORBIDDEN_URL_PARAM_KEYS.has(key.toLowerCase())) {
        throw new RpcError('INVALID_MESSAGE', 'Arbitrary URL passthrough is forbidden for Grind picture routes.')
      }
      if (FORBIDDEN_URL_SCHEME_PREFIX.test(value.trim()) || value.includes('://') || value.startsWith('//')) {
        throw new RpcError('INVALID_MESSAGE', 'Arbitrary URL passthrough is forbidden for Grind picture routes.')
      }
    }
  }
  if (params.body !== undefined && params.body !== null) {
    for (const [key, value] of Object.entries(params.body)) {
      if (FORBIDDEN_URL_PARAM_KEYS.has(key.toLowerCase())) {
        throw new RpcError('INVALID_MESSAGE', 'Arbitrary URL passthrough is forbidden for Grind picture routes.')
      }
      if (typeof value === 'string' && (FORBIDDEN_URL_SCHEME_PREFIX.test(value.trim()) || value.includes('://') || value.startsWith('//'))) {
        throw new RpcError('INVALID_MESSAGE', 'Arbitrary URL passthrough is forbidden for Grind picture routes.')
      }
    }
  }
  if (normalizedPath !== '/diagnostic-tutor/picture/one') return

  const query = params.query
  if (query === undefined) {
    throw new RpcError('INVALID_MESSAGE', 'The picture PICK parameter is required.')
  }
  for (const key of Object.keys(query)) {
    if (!PICTURE_ONE_ALLOWED_QUERY_KEYS.has(key)) {
      throw new RpcError('INVALID_MESSAGE', 'Unexpected query parameter for Grind picture route.')
    }
  }
  const hasLower = Object.hasOwn(query, 'pick')
  const hasUpper = Object.hasOwn(query, 'PICK')
  if (hasLower && hasUpper) {
    throw new RpcError('INVALID_MESSAGE', 'Ambiguous PICK parameter for Grind picture route.')
  }
  const pick = hasLower ? query.pick : hasUpper ? query.PICK : undefined
  if (pick === undefined || !isValidGrindPickValue(pick)) {
    throw new RpcError('INVALID_MESSAGE', 'The Grind picture PICK parameter is invalid.')
  }
}

function readSafeLabel(value: unknown, maxLen = 128): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > maxLen) return undefined
  // Reject strings that look like local filesystem paths or URLs.
  if (
    FORBIDDEN_URL_SCHEME_PREFIX.test(trimmed)
    || trimmed.includes('://')
    || /^[A-Za-z]:[\\/]/.test(trimmed)
    || trimmed.startsWith('/')
    || trimmed.includes('\\')
  ) {
    return undefined
  }
  return trimmed
}

function sanitizeVoiceEntries(rawVoices: unknown): PublicGrindVoiceEntry[] {
  if (!Array.isArray(rawVoices)) return []
  const result: PublicGrindVoiceEntry[] = []
  const seen = new Set<string>()
  for (const item of rawVoices) {
    if (result.length >= 128) break
    if (typeof item === 'string') {
      const id = readSafeLabel(item)
      if (id !== undefined && !seen.has(id)) {
        seen.add(id)
        result.push({ id, name: id })
      }
      continue
    }
    if (!isPlainRecord(item)) continue
    const id = readSafeLabel(item.id ?? item.voice ?? item.name)
    if (id === undefined || seen.has(id)) continue
    const name = readSafeLabel(item.name ?? item.label) ?? id
    seen.add(id)
    result.push({ id, name })
  }
  return result
}

/**
 * Strict allowlist projection for `GET /diagnostic-tutor/voice/state` (aligned with `publicGrindVoices`).
 * Only exposes `{ ok, ready, deepseek?: { ready }, openai?: [{ id, name, voices: [{ id, name }] }],
 * gptsovits?: { version?, voices: [{ id, name }] } }`.
 * Completely strips `apiKey`, `token`, `secret`, `baseUrl`, `url`, `installDir`, `refAudio`, and local paths.
 */
export function sanitizeGrindVoiceState(value: unknown): PublicGrindVoiceState {
  if (!isPlainRecord(value)) {
    return { ok: false, ready: false }
  }

  const ok = typeof value.ok === 'boolean' ? value.ok : true
  let deepseek: { readonly ready: boolean } | undefined
  if (isPlainRecord(value.deepseek)) {
    deepseek = { ready: value.deepseek.ready === true }
  }

  let openai: PublicGrindOpenAiProvider[] | undefined
  if (Array.isArray(value.openai)) {
    const providers: PublicGrindOpenAiProvider[] = []
    const seenIds = new Set<string>()
    for (const item of value.openai) {
      if (providers.length >= 32) break
      if (!isPlainRecord(item)) continue
      const id = readSafeLabel(item.id ?? item.name)
      if (id === undefined || seenIds.has(id)) continue
      const name = readSafeLabel(item.name ?? item.label) ?? id
      seenIds.add(id)
      providers.push({
        id,
        name,
        voices: sanitizeVoiceEntries(item.voices),
      })
    }
    openai = providers
  }

  let gptsovits: { readonly version?: string; readonly voices: PublicGrindVoiceEntry[] } | undefined
  if (isPlainRecord(value.gptsovits)) {
    const version = readSafeLabel(value.gptsovits.version, 64)
    gptsovits = {
      ...(version === undefined ? {} : { version }),
      voices: sanitizeVoiceEntries(value.gptsovits.voices),
    }
  }

  const inferredReady = value.ready === true
    || value.enabled === true
    || deepseek?.ready === true
    || (openai !== undefined && openai.some(p => p.voices.length > 0))
    || (gptsovits !== undefined && gptsovits.voices.length > 0)

  return {
    ok,
    ready: typeof value.ready === 'boolean' ? value.ready : inferredReady,
    ...(deepseek === undefined ? {} : { deepseek }),
    ...(openai === undefined ? {} : { openai }),
    ...(gptsovits === undefined ? {} : { gptsovits }),
  }
}

function assertBoundedBookPageBase64(value: unknown, depth = 0): void {
  if (depth > 12 || value === null || value === undefined) return
  if (typeof value === 'string') {
    if (Buffer.byteLength(value, 'utf8') > MAX_GRIND_BOOK_PAGE_BASE64_BYTES) {
      throw new RpcError('RESPONSE_TOO_LARGE', 'The Grind book page payload exceeds the single-page size limit.')
    }
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) assertBoundedBookPageBase64(item, depth + 1)
    return
  }
  if (typeof value === 'object') {
    for (const entry of Object.values(value as Record<string, unknown>)) {
      assertBoundedBookPageBase64(entry, depth + 1)
    }
  }
}

function serializedBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength
}

function routeGroupForLog(normalizedPath: string): string {
  const parts = normalizedPath.split('/')
  return parts.length >= 3 ? `${parts[1]}/${parts[2]}` : 'diagnostic-tutor'
}

export interface GrindRouteBridgeOptions {
  readonly dispatch: GrindHttpDispatcher
  readonly isGrindEnabled: () => boolean
  readonly verifyPrefixOwnership: (normalizedPath: string) => boolean
  readonly owner?: string
  readonly uploadIdleTimeoutMs?: number
  readonly logger?: SafeLogger
}

let nextBridgeOwnerSeq = 0

/**
 * Audited fail-closed RPC bridge for `dsh-grind` (`/diagnostic-tutor/*`).
 * Enforces Host local switch `grindEnabled`, real-time Cordis `webPrefixOwners`
 * ownership, route allowlist, strict parameter/size bounds, bounded in-memory
 * chunked material upload, and strict allowlist response sanitization.
 */
export class GrindRouteBridge {
  private readonly owner: string
  private readonly connectionController = new AbortController()
  readonly upload: GrindUpload

  constructor(private readonly options: GrindRouteBridgeOptions) {
    this.owner = options.owner ?? `grind-bridge-${++nextBridgeOwnerSeq}`
    this.upload = new GrindUpload({
      owner: this.owner,
      dispatch: options.dispatch,
      isGrindEnabled: options.isGrindEnabled,
      verifyPrefixOwnership: options.verifyPrefixOwnership,
      idleTimeoutMs: options.uploadIdleTimeoutMs,
      logger: options.logger,
    })
  }

  closeAll(): void {
    if (!this.connectionController.signal.aborted) {
      this.connectionController.abort(new Error('Grind bridge closed.'))
    }
    this.upload.closeAll()
  }

  private assertLiveAccess(normalizedPath: string, signal: AbortSignal): void {
    signal.throwIfAborted()
    if (!this.options.isGrindEnabled()) {
      throw new RpcError('PERMISSION_DENIED', 'Remote access to Grind is disabled on this Host.')
    }
    if (!this.options.verifyPrefixOwnership(normalizedPath)) {
      throw new RpcError('PERMISSION_DENIED', 'The Grind route is not owned by dsh-grind on this Host.')
    }
  }

  async call(input: unknown, callerSignal?: AbortSignal): Promise<GrindRouteCallResult> {
    let params: GrindRouteCallParams
    try {
      params = grindRouteCallParamsSchema.parse(input)
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new RpcError('INVALID_MESSAGE', 'The Grind route call is invalid for the remote channel.')
      }
      throw error
    }

    if (serializedBytes(params) > MAX_SECURE_MESSAGE_BYTES) {
      throw new RpcError('INVALID_MESSAGE', `The Grind route call exceeds the ${MAX_SECURE_MESSAGE_BYTES}-byte remote limit.`)
    }

    const normalizedPath = normalizeGrindRoutePath(params.path)
    if (!isAllowedGrindRoute(params.method, normalizedPath)) {
      throw new RpcError('METHOD_NOT_ALLOWED', 'The requested Grind route is not allowed over the remote channel.')
    }
    if (params.body !== undefined && params.body !== null) {
      assertNoNestedRequestAliasShadowing(params.body)
    }
    if (normalizedPath.startsWith('/diagnostic-tutor/picture/')) {
      validatePictureRouteParams(params, normalizedPath)
    }

    const timeoutSignal = AbortSignal.timeout(GRIND_ROUTE_TIMEOUT_MS)
    const signals: AbortSignal[] = [this.connectionController.signal, timeoutSignal]
    if (callerSignal !== undefined) signals.push(callerSignal)
    const signal = AbortSignal.any(signals)

    // Handle chunked in-memory book uploads via GrindUpload; never expose book/add or book/photos directly.
    if (params.method === 'POST' && normalizedPath === '/diagnostic-tutor/book/chunk') {
      return await this.upload.handleChunk(this.owner, params.body, signal)
    }

    const validatedBody = params.method === 'POST'
      ? validateStrictPostBody(normalizedPath, params.body)
      : params.body

    this.assertLiveAccess(normalizedPath, signal)

    const maxResponseBytes = normalizedPath === '/diagnostic-tutor/picture/one'
      ? MAX_GRIND_PICTURE_BYTES
      : MAX_SECURE_MESSAGE_BYTES

    const startedAt = performance.now()
    const logGroup = routeGroupForLog(normalizedPath)
    let rawResponse: { status: number; contentType?: string; bodyBytes: Uint8Array }
    try {
      rawResponse = await this.options.dispatch({
        method: params.method,
        path: normalizedPath,
        ...(params.query === undefined ? {} : { query: params.query }),
        ...(validatedBody === undefined ? {} : { body: validatedBody }),
        maxResponseBytes,
      }, signal)
    } catch (error) {
      this.options.logger?.warn('grind route call failed', {
        group: logGroup,
        method: params.method,
        durationMs: Math.round(performance.now() - startedAt),
      })
      if (error instanceof RpcError) throw error
      if (signal.aborted) throw new RpcError('RPC_TIMEOUT', 'The Grind route call timed out or was aborted.')
      throw new RpcError('INTERNAL_ERROR', 'The local Grind route call failed.')
    }

    // Re-verify abort, local toggle, and route ownership after await boundary.
    this.assertLiveAccess(normalizedPath, signal)

    const contentType = rawResponse.contentType
    const isBinaryImage = contentType !== undefined && /^image\//i.test(contentType)
    const isBinaryAudio = contentType !== undefined && /^audio\//i.test(contentType)
    let output: GrindRouteCallResult

    if (isBinaryImage) {
      if (normalizedPath === '/diagnostic-tutor/picture/one' && rawResponse.bodyBytes.byteLength > MAX_GRIND_PICTURE_BYTES) {
        throw new RpcError('RESPONSE_TOO_LARGE', 'The Grind picture response exceeds the remote byte limit.')
      }
      const data = Buffer.from(rawResponse.bodyBytes).toString('base64')
      if (normalizedPath === '/diagnostic-tutor/book/page' && Buffer.byteLength(data, 'utf8') > MAX_GRIND_BOOK_PAGE_BASE64_BYTES) {
        throw new RpcError('RESPONSE_TOO_LARGE', 'The Grind book page payload exceeds the single-page size limit.')
      }
      output = {
        status: rawResponse.status,
        data,
        contentType,
      }
    } else if (isBinaryAudio && normalizedPath === '/diagnostic-tutor/voice/speak') {
      const audio = Buffer.from(rawResponse.bodyBytes).toString('base64')
      output = {
        status: rawResponse.status,
        json: { audio, mime: contentType.split(';')[0]?.trim() || 'audio/mpeg' },
        contentType,
      }
    } else {
      const text = new TextDecoder().decode(rawResponse.bodyBytes)
      let parsedJson: unknown = null
      if (text !== '') {
        try {
          parsedJson = JSON.parse(text)
        } catch {
          parsedJson = text
        }
      }
      if (normalizedPath === '/diagnostic-tutor/book/page') {
        assertBoundedBookPageBase64(parsedJson)
      }
      const sanitizedJson = normalizedPath === '/diagnostic-tutor/voice/state' && rawResponse.status === 200
        ? sanitizeGrindVoiceState(parsedJson)
        : parsedJson
      output = {
        status: rawResponse.status,
        json: sanitizedJson,
        ...(contentType === undefined ? {} : { contentType }),
      }
    }

    if (serializedBytes(output) > MAX_SECURE_MESSAGE_BYTES) {
      throw new RpcError('RESPONSE_TOO_LARGE', 'The Grind route response exceeds the bounded remote limit.')
    }

    this.options.logger?.debug('grind route call ok', {
      group: logGroup,
      method: params.method,
      status: output.status,
      durationMs: Math.round(performance.now() - startedAt),
    })
    return output
  }
}
