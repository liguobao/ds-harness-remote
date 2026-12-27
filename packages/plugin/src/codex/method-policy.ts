import { z } from 'zod'
import { isCanonicalBase64 } from './codex-image-codec.js'
import { RpcError } from '../safe-error.js'
import { CODEX_HISTORY_PAGE_MAX_MESSAGES } from './virtual-values.js'

const id = z.string().min(1).max(256)
const cursor = z.string().min(1).max(4096).nullable().optional()
const goalObjective = z.string().trim().min(1).max(64 * 1024)
const goalStatus = z.enum(['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete'])
export const codexThreadGoal = z.object({
  threadId: id,
  objective: z.string().max(64 * 1024),
  status: goalStatus,
  tokenBudget: z.number().int().nullable().optional(),
  tokensUsed: z.number().int().nonnegative(),
  timeUsedSeconds: z.number().int().nonnegative(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
})
const textInput = z.object({
  type: z.literal('text'),
  text: z.string().min(1).max(256 * 1024),
}).strict()
const imageMediaType = z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const canonicalBase64 = z.string()
  .min(4)
  .max(288 * 1024 * 1024)
  .refine(isCanonicalBase64, {
    message: 'Image data must use canonical base64.',
  })
const imageInput = z.object({
  type: z.literal('image'),
  mediaType: imageMediaType,
  data: canonicalBase64,
}).strict()
const input = z.array(z.union([textInput, imageInput])).min(1).max(16)
const permissionPreset = z.enum(['workspace-write', 'danger-full-access'])
const projectRoot = z.object({
  path: z.string().min(1).max(4096),
}).strict()
const turnWindow = z.union([
  z.number().int().min(1).max(CODEX_HISTORY_PAGE_MAX_MESSAGES),
  z.object({
    minMessages: z.number().int().min(1).max(CODEX_HISTORY_PAGE_MAX_MESSAGES).optional(),
    minTurns: z.number().int().min(1).max(CODEX_HISTORY_PAGE_MAX_MESSAGES).optional(),
  }).strict().refine(
    value => value.minMessages !== undefined || value.minTurns !== undefined,
    { message: 'turnWindow requires minMessages or minTurns.' },
  ),
])

const schemas = {
  'account/read': z.object({ refreshToken: z.literal(false).optional() }).strict(),
  'model/list': z.object({
    cursor,
    limit: z.number().int().min(1).max(100).optional(),
    includeHidden: z.boolean().optional(),
  }).strict(),
  'project/list': z.object({
    cursor,
    limit: z.number().int().min(1).max(100).optional(),
  }).strict(),
  'project/update': z.object({ projectId: id, name: z.string().trim().min(1).max(256) }).strict(),
  'project/move': z.object({ projectId: id, beforeProjectId: id.nullable() }).strict(),
  'project/delete': z.object({ projectId: id }).strict(),
  'project/create': z.object({
    name: z.string().trim().min(1).max(256),
    roots: z.array(projectRoot).length(1),
    idempotencyKey: z.string().min(16).max(256),
  }).strict(),
  'thread/list': z.object({
    cursor,
    limit: z.number().int().min(1).max(100).optional(),
    sortKey: z.enum(['created_at', 'updated_at', 'recency_at']).optional(),
    sortDirection: z.enum(['asc', 'desc']).optional(),
    modelProviders: z.array(z.string().min(1).max(128)).max(32).nullable().optional(),
    sourceKinds: z.array(z.enum(['cli', 'vscode', 'exec', 'appServer', 'unknown'])).max(8).optional(),
    archived: z.boolean().optional(),
    isPinned: z.boolean().optional(),
    cwd: z.union([z.string().min(1).max(4096), z.array(z.string().min(1).max(4096)).min(1).max(32)]).optional(),
    useStateDbOnly: z.boolean().optional(),
    searchTerm: z.string().max(1024).optional(),
  }).strict(),
  'thread/read': z.object({ threadId: id, includeTurns: z.boolean().optional() }).strict(),
  'dsh/sessionHistory': z.object({
    threadId: id,
    beforeSeq: z.number().int().nonnegative().optional(),
    throughSeq: z.number().int().min(-1).optional(),
    maxMessages: z.number().int().min(1).max(CODEX_HISTORY_PAGE_MAX_MESSAGES).optional(),
    turnWindow: turnWindow.optional(),
  }).strict(),
  'dsh/sessionAttachment': z.object({
    threadId: id,
    attachmentId: id,
  }).strict(),
  'dsh/directoryList': z.object({
    path: z.string().min(1).max(4096),
  }).strict(),
  'thread/start': z.object({
    cwd: z.string().min(1).max(4096),
    model: z.string().min(1).max(128).optional(),
    personality: z.string().min(1).max(64).optional(),
    permissionPreset: permissionPreset.optional(),
  }).strict(),
  'thread/resume': z.union([
    z.object({
      threadId: id,
      model: z.string().min(1).max(128).optional(),
      permissionPreset: permissionPreset.optional(),
    }).strict(),
    z.object({ threadId: id, restoreLastConfirmed: z.literal(true) }).strict(),
  ]),
  'thread/compact/start': z.object({ threadId: id }).strict(),
  'review/start': z.object({ threadId: id }).strict(),
  'dsh/skills': z.object({ threadId: id }).strict(),
  'thread/fork': z.object({
    threadId: id,
    lastTurnId: id.optional(),
    permissionPreset: permissionPreset.optional(),
  }).strict(),
  'thread/name/set': z.object({ threadId: id, name: z.string().trim().min(1).max(256) }).strict(),
  'thread/goal/get': z.object({ threadId: id }).strict(),
  'thread/goal/set': z.object({
    threadId: id,
    objective: goalObjective.optional(),
    status: z.enum(['active', 'paused']).optional(),
    origin: z.literal('user'),
  }).strict().refine(params => params.objective !== undefined || params.status !== undefined),
  'thread/goal/clear': z.object({ threadId: id, origin: z.literal('user') }).strict(),
  'thread/archive': z.object({ threadId: id }).strict(),
  'thread/unarchive': z.object({ threadId: id }).strict(),
  'thread/unsubscribe': z.object({ threadId: id }).strict(),
  'turn/start': z.object({
    threadId: id,
    input,
    model: z.string().min(1).max(128).optional(),
    effort: z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']).optional(),
    summary: z.enum(['auto', 'concise', 'detailed', 'none']).optional(),
    personality: z.string().min(1).max(64).optional(),
    permissionPreset: permissionPreset.optional(),
  }).strict(),
  'turn/steer': z.object({ threadId: id, input, expectedTurnId: id }).strict(),
  'turn/interrupt': z.object({ threadId: id, turnId: id }).strict(),
} as const

export type AllowedCodexAppMethod = keyof typeof schemas
export const CODEX_APP_ALLOWLIST = Object.freeze(Object.keys(schemas) as AllowedCodexAppMethod[])

export function parseCodexCall(method: string, params: unknown): { method: AllowedCodexAppMethod; params: Record<string, unknown> } {
  if (!Object.prototype.hasOwnProperty.call(schemas, method)) {
    throw new RpcError('METHOD_NOT_ALLOWED', 'The requested Codex method is not available over Remote.')
  }
  const schema = schemas[method as AllowedCodexAppMethod] as z.ZodType<Record<string, unknown>>
  const parsed = schema.safeParse(params)
  if (!parsed.success) throw new RpcError('INVALID_MESSAGE', 'The CodeX call parameters are invalid.')
  return { method: method as AllowedCodexAppMethod, params: parsed.data }
}

export function isThreadMutation(method: AllowedCodexAppMethod): boolean {
  return method === 'review/start' || method === 'thread/compact/start' || method === 'turn/start' || method === 'turn/steer' || method === 'turn/interrupt'
}

export function threadIdFromParams(params: Record<string, unknown>): string | undefined {
  return typeof params.threadId === 'string' ? params.threadId : undefined
}
