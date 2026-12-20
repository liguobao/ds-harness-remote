import { ACP_TOOL_CALL_ENDPOINTS, ACP_TOOL_STREAM_ENDPOINTS } from '@ds-harness-remote/protocol'
export { ACP_TOOL_CALL_ENDPOINTS, ACP_TOOL_STREAM_ENDPOINTS } from '@ds-harness-remote/protocol'
import { parseAcpImage } from './image-content.js'
import { z } from 'zod'
import { RpcError } from '../safe-error.js'

const id = z.string().min(1).max(256)
const cwd = z.string().min(1).max(4096)
const mode = z.enum(['agent', 'plan', 'ask'])
const RESERVED_ACP_BACKENDS = new Set([
  'codex',
  'harness',
  'acp',
  'constructor',
  'tostring',
  'valueof',
  'hasownproperty',
  '__proto__',
  'prototype',
])
const backendId = z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/i).refine(
  value => !RESERVED_ACP_BACKENDS.has(value.toLowerCase()),
)

const textBlock = z.object({
  type: z.literal('text'),
  text: z.string().min(1).max(256 * 1024),
}).strict()

const imageBlock = z.object({
  type: z.literal('image'),
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
  data: z.string().min(4).max(Math.ceil(8 * 1024 * 1024 / 3) * 4),
}).strict().refine(value => {
  try { parseAcpImage(value); return true } catch { return false }
})
const promptBlock = z.union([textBlock, imageBlock])
const clientRequestId = z.string().min(1).max(128).refine(
  value => value.trim().length > 0 && !/[\r\n\0]/.test(value),
)
const promptMeta = z.object({
  'openandroidintelligence/clientRequestId': clientRequestId.optional(),
}).strict()

export const acpToolStreamSchema = z.object({
  backend: backendId,
  endpoint: z.enum(ACP_TOOL_STREAM_ENDPOINTS),
  args: z.record(z.string(), z.unknown()),
}).strict()

const schemas = {
  'dsh/sessionArchive': z.object({ sessionId: id.regex(/^[A-Za-z0-9_-]+$/), backend: z.literal('opencode') }).strict(),
  'dsh/toolCall': z.object({
    sessionId: id,
    backend: backendId,
    endpoint: z.enum(ACP_TOOL_CALL_ENDPOINTS),
    args: z.record(z.string(), z.unknown()),
  }).strict(),
  'dsh/sessionModels': z.object({ sessionId: id, backend: backendId }).strict(),
  'dsh/selectModel': z.object({
    sessionId: id,
    backend: backendId,
    model: id,
    reasoningEffort: id.optional(),
  }).strict(),
  'dsh/sessionModes': z.object({ sessionId: id, backend: backendId }).strict(),
  'dsh/sessionCommands': z.object({ sessionId: id, backend: backendId }).strict(),
  'dsh/selectPermission': z.object({
    sessionId: id,
    backend: backendId.optional(),
    preset: z.enum(['workspace-write', 'danger-full-access']),
  }).strict(),
  'dsh/workspaceCreate': z.object({
    backend: backendId,
    path: cwd,
    title: z.string().trim().min(1).max(256).optional(),
  }).strict(),
  'dsh/workspaceRename': z.object({
    backend: backendId,
    path: cwd,
    title: z.string().trim().min(1).max(256),
  }).strict(),
  'dsh/workspaceDelete': z.object({
    backend: backendId,
    path: cwd,
  }).strict(),
  'dsh/workspaceReorder': z.object({
    backend: backendId,
    paths: z.array(cwd).max(200),
  }).strict(),
  'dsh/sessionRename': z.object({ backend: backendId, sessionId: id, title: z.string().trim().min(1).max(256) }).strict(),
  'dsh/sessionPin': z.object({
    backend: backendId,
    sessionId: id,
  }).strict(),
  'dsh/sessionUnpin': z.object({
    backend: backendId,
    sessionId: id,
  }).strict(),
  'initialize': z.object({
    protocolVersion: z.number().int().positive().optional(),
    backend: backendId.optional(),
    clientInfo: z.object({
      name: z.string().min(1).max(128).optional(),
      version: z.string().min(1).max(128).optional(),
    }).strict().optional(),
  }).strict(),
  'session/new': z.object({
    cwd,
    backend: backendId.optional(),
    mcpServers: z.array(z.unknown()).max(0).optional(),
    mode: mode.optional(),
  }).strict(),
  'session/load': z.object({
    sessionId: id,
    backend: backendId.optional(),
  }).strict(),
  'session/fork': z.object({
    sessionId: id,
    backend: backendId.optional(),
    messageId: id.refine(value => value.trim().length > 0 && !/[\r\n\0]/.test(value)).optional(),
  }).strict(),
  'session/set_mode': z.object({
    sessionId: id,
    backend: backendId.optional(),
    modeId: id,
  }).strict(),
  'session/prompt': z.object({
    workspacePath: cwd.optional(),
    sessionId: id,
    backend: backendId.optional(),
    prompt: z.array(promptBlock).min(1).max(16).refine(parts => parts.filter(part => part.type === 'image').length <= 4),
    _meta: promptMeta.optional(),
  }).strict(),
  'session/cancel': z.union([
    z.object({ sessionId: id }).strict(),
    z.object({ sessionId: id, backend: backendId, workspacePath: cwd }).strict(),
  ]),
  'dsh/directoryList': z.object({
    path: z.string().min(1).max(4096),
  }).strict(),
  'dsh/workspaceList': z.object({
    backend: backendId.optional(),
  }).strict().optional(),
  'dsh/sessionList': z.object({
    path: z.string().min(1).max(4096).or(z.literal('')),
    backend: backendId.optional(),
    limit: z.number().int().positive().max(100).optional(),
    offset: z.number().int().min(0).max(100_000).optional(),
    prewarm: z.boolean().optional(),
  }).strict(),
  'dsh/sessionStatus': z.object({ sessionId: id, backend: backendId, workspacePath: cwd }).strict(),
  'dsh/sessionHistory': z.object({
    workspacePath: cwd.optional(),
    sessionId: z.string().min(1).max(289),
    backend: backendId.optional(),
    beforeSeq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    maxMessages: z.number().int().min(1).max(200).optional(),
  }).strict(),
} as const

export type AllowedAcpMethod = keyof typeof schemas

export const ACP_METHOD_ALLOWLIST = Object.freeze(Object.keys(schemas) as AllowedAcpMethod[])

export function isValidAcpBackendId(value: unknown): value is string {
  return backendId.safeParse(value).success
}

export function parseAcpCall(method: string, params: unknown): {
  method: AllowedAcpMethod
  params: Record<string, unknown>
} {
  if (!Object.prototype.hasOwnProperty.call(schemas, method)) {
    throw new RpcError('METHOD_NOT_ALLOWED', 'The ACP method is not allowlisted for Remote.')
  }
  const schema = schemas[method as AllowedAcpMethod]
  const parsed = schema.safeParse(params ?? {})
  if (!parsed.success) {
    throw new RpcError('INVALID_MESSAGE', 'The ACP parameters are invalid.')
  }
  return { method: method as AllowedAcpMethod, params: parsed.data as Record<string, unknown> }
}

export function sessionIdFromParams(method: AllowedAcpMethod, params: Record<string, unknown>): string | undefined {
  if (
    method === 'initialize'
    || method === 'session/new'
    || method === 'dsh/directoryList'
    || method === 'dsh/workspaceList'
    || method === 'dsh/workspaceCreate'
    || method === 'dsh/workspaceRename'
    || method === 'dsh/workspaceDelete'
    || method === 'dsh/workspaceReorder'
    || method === 'dsh/sessionRename'
    || method === 'dsh/sessionPin'
    || method === 'dsh/sessionUnpin'
    || method === 'dsh/sessionList'
    || method === 'dsh/sessionStatus'
    || method === 'dsh/sessionHistory'
  ) return undefined
  if (typeof params.sessionId === 'string') return params.sessionId
  return undefined
}

export function isSessionMutation(method: AllowedAcpMethod): boolean {
  return (
    method === 'session/prompt'
    || method === 'session/cancel'
    || method === 'session/fork'
    || method === 'session/set_mode'
    || method === 'dsh/selectModel'
    || method === 'dsh/selectPermission'
    || method === 'dsh/toolCall'
  )
}
