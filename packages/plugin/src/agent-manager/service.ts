import { createHash as hashAgentOperation } from 'node:crypto'
import {
  isSafeWorkspaceGitRelativePath,
  workspaceGitScopeSchema,
} from '@ds-harness-remote/protocol'
import { z } from 'zod'
import { isValidAcpBackendId } from '../acp/method-policy.js'
import { parseCodexSessionId } from '../codex/session-id.js'
import { RemoteSessionToolError, sessionToolInputs, type SessionTarget } from '../remote-session-tools.js'
import type { ClientModeRuntime } from '../client-runtime.js'
import {
  AGENT_HISTORY_DEFAULT_MESSAGES,
  AGENT_HISTORY_MAX_MESSAGES,
  type AgentStreamFrame,
} from './stream.js'

const agentHostInput = z.object({ hostId: z.string().min(1).max(256) }).strict()
const openCodex = agentHostInput.extend({
  backend: z.literal('codex'),
  workspaceId: z.string().min(1).max(50000),
  sessionId: z.string().min(1).max(290).optional(),
}).strict()
const listCodexSessions = agentHostInput.extend({
  backend: z.literal('codex'),
  workspaceId: z.string().min(1).max(50000),
  offset: z.number().int().min(0).max(100_000).default(0),
  limit: z.number().int().min(1).max(100).default(30),
}).strict()
const codexHistoryCursor = z.object({
  throughSeq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  beforeSeq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
}).strict().refine(value => value.beforeSeq <= value.throughSeq)
const codexWorkspaceTarget = agentHostInput.extend({
  backend: z.literal('codex'),
  workspaceId: z.string().min(1).max(50000),
}).strict()
const codexSessionId = z.string().min(1).max(290).refine(value => parseCodexSessionId(value) !== undefined, {
  message: 'Invalid CodeX session identifier.',
})
const codexSessionTarget = codexWorkspaceTarget.extend({
  sessionId: codexSessionId,
}).strict()
const sessionTarget = sessionToolInputs.remote_wait_sessions.shape.targets.element
const agentSessionTarget = z.union([sessionTarget, codexSessionTarget])
const readCodexHistory = codexSessionTarget.extend({
  cursor: codexHistoryCursor.optional(),
  maxMessages: z.number().int().min(1).max(AGENT_HISTORY_MAX_MESSAGES).default(AGENT_HISTORY_DEFAULT_MESSAGES),
}).strict()
const readAgentHistory = sessionTarget.extend({
  cursor: codexHistoryCursor.optional(),
  maxMessages: z.number().int().min(1).max(AGENT_HISTORY_MAX_MESSAGES).default(AGENT_HISTORY_DEFAULT_MESSAGES),
}).strict()
const createCodexInput = codexWorkspaceTarget.extend({
  operationId: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/u),
}).strict()
const attachmentReceiptRef = z.object({
  receiptId: z.string().min(1).max(256).refine(v => !/[\r\n\0]/u.test(v)),
}).strict()
const sendAttachmentsArray = z.array(attachmentReceiptRef).min(1).max(4).superRefine((list, ctx) => {
  const seen = new Set<string>()
  for (const item of list) {
    if (seen.has(item.receiptId)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Duplicate attachment receipt.', path: ['receiptId'] })
      return
    }
    seen.add(item.receiptId)
  }
})
const sendCodexInput = codexSessionTarget.extend({
  operationId: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/u),
  message: z.string().max(64 * 1024),
  attachments: sendAttachmentsArray.optional(),
}).strict().refine(value => value.message.trim().length > 0 || (value.attachments !== undefined && value.attachments.length > 0), {
  message: 'Message or attachment is required.',
})
const steerCodexInput = codexSessionTarget.extend({
  operationId: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/u),
  message: z.string().max(64 * 1024),
  attachments: sendAttachmentsArray.optional(),
}).strict().refine(value => value.message.trim().length > 0 || (value.attachments !== undefined && value.attachments.length > 0), {
  message: 'Message or attachment is required.',
})
const sendWithAttachmentsInput = sessionTarget.extend({
  operationId: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/u),
  message: z.string().max(64 * 1024),
  attachments: sendAttachmentsArray,
}).strict()
const interruptCodexInput = codexSessionTarget.extend({
  operationId: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/u),
}).strict()
const waitAgentInput = z.object({
  targets: z.array(agentSessionTarget).min(1).max(8),
  timeoutMs: z.number().int().min(0).max(60_000).default(30_000),
}).strict().superRefine((value, ctx) => {
  const seen = new Set<string>()
  for (const t of value.targets) {
    const key = JSON.stringify([t.hostId, t.backend, t.workspaceId, t.sessionId])
    if (seen.has(key)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'DUPLICATE_WAIT_TARGET', path: ['targets'] })
      return
    }
    seen.add(key)
  }
})
const harnessSlug = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u)
const presetId = z.string().min(1).max(128).refine(value => value.trim().length > 0 && !/[\u0000-\u001f\u007f]/u.test(value))
const acpPermissionPreset = z.enum(['workspace-write', 'danger-full-access'])
const selectModelInput = z.object({
  provider: z.string().min(1).max(256),
  model: z.string().min(1).max(256),
  reasoningEffort: z.string().min(1).max(128).optional(),
}).strict()
const selectModelRequest = z.union([
  sessionTarget.merge(selectModelInput).strict(),
  codexSessionTarget.merge(selectModelInput).strict(),
])
const selectPermissionRequest = z.union([
  sessionTarget.extend({ preset: z.string().min(1).max(64) }).strict(),
  codexSessionTarget.extend({ preset: acpPermissionPreset }).strict(),
]).superRefine((value, ctx) => {
  if (value.backend === 'harness') {
    if (!harnessSlug.safeParse(value.preset).success || value.preset === 'custom') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid Harness permission preset.', path: ['preset'] })
    }
    return
  }
  if (!acpPermissionPreset.safeParse(value.preset).success) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid ACP/CodeX permission preset.', path: ['preset'] })
  }
})
const selectModeInput = sessionTarget.extend({
  modeId: z.string().min(1).max(256).refine(v => v.trim().length > 0 && !/[\r\n\0]/u.test(v)),
}).strict().refine(value => value.backend !== 'harness', {
  message: 'Harness sessions do not support ACP modes.',
  path: ['backend'],
})
const selectPresetInput = sessionTarget.extend({
  backend: z.literal('harness'),
  preset: presetId,
}).strict()
const operationIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/u)
const handleSchema = z.string().min(1).max(256).refine(v => !/[\r\n\0]/u.test(v))
const respondApprovalInput = z.union([
  sessionTarget.extend({
    operationId: operationIdSchema,
    requestHandle: handleSchema,
    decision: z.enum(['allow-once', 'reject-once', 'cancel']),
  }).strict(),
  codexSessionTarget.extend({
    operationId: operationIdSchema,
    requestHandle: handleSchema,
    decision: z.enum(['allow-once', 'reject-once', 'cancel']),
  }).strict(),
])
const questionAnswerEntry = z.object({
  id: handleSchema,
  selected: z.array(z.string().min(1).max(1024)).max(64),
  custom: z.string().max(16_384).optional(),
}).strict()
const answerQuestionInput = sessionTarget.extend({
  operationId: operationIdSchema,
  requestId: handleSchema,
  answers: z.array(questionAnswerEntry).min(1).max(32),
}).strict()
const holdQuestionTimeoutInput = sessionTarget.extend({
  backend: z.literal('harness'),
  requestId: handleSchema,
}).strict()
const queueActionInput = sessionTarget.extend({
  backend: z.literal('harness'),
  itemId: handleSchema,
  action: z.enum(['steer', 'remove']),
}).strict()
const singleLinePath = z.string().min(1).max(4096).refine(v => v.trim().length > 0 && !/[\r\n\0]/u.test(v), { message: 'Invalid path.' })
const singleLineTitle = z.string().min(1).max(256).refine(v => v.trim().length > 0 && !/[\r\n\0]/u.test(v), { message: 'Invalid title.' }).transform(v => v.trim())
const anyBackendSchema = z.string().refine(v => v === 'harness' || v === 'codex' || (v === v.trim() && isValidAcpBackendId(v)), {
  message: 'Invalid backend.',
})
const listDirectoryInput = agentHostInput.extend({
  backend: anyBackendSchema.optional(),
  path: singleLinePath.optional(),
}).strict()
const createWorkspaceInput = agentHostInput.extend({
  backend: anyBackendSchema,
  path: singleLinePath,
  title: singleLineTitle.optional(),
  operationId: operationIdSchema.optional(),
}).strict()
const safeWorkspaceId = z.string().min(1).max(50000).refine(v => !/[\r\n\0]/u.test(v), { message: 'Invalid workspaceId.' })
const deleteWorkspaceInput = agentHostInput.extend({
  backend: anyBackendSchema,
  workspaceId: safeWorkspaceId,
}).strict()
const renameSessionInput = z.union([
  sessionTarget.extend({ title: singleLineTitle }).strict(),
  codexSessionTarget.extend({ title: singleLineTitle }).strict(),
])
const pinSessionInput = sessionTarget.extend({
  pinned: z.boolean(),
}).strict()
const archiveSessionInput = z.union([
  sessionTarget.extend({ archived: z.boolean() }).strict(),
  codexSessionTarget.extend({ archived: z.boolean() }).strict(),
]).superRefine((value, ctx) => {
  if (value.backend === 'codex' && !value.archived) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'CodeX sessions cannot be unarchived.', path: ['archived'] })
    return
  }
  if (value.backend !== 'harness' && value.backend !== 'codex' && (value.backend !== 'opencode' || !value.archived)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Archive is not supported for this backend.', path: ['backend'] })
  }
})
const forkAtSeqSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const forkSessionInput = z.union([
  sessionTarget.extend({ atSeq: forkAtSeqSchema.optional() }).strict(),
  codexSessionTarget.extend({ atSeq: forkAtSeqSchema.optional() }).strict(),
]).superRefine((value, ctx) => {
  if (value.atSeq !== undefined && value.backend !== 'harness') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Forking at a specific message is only supported for Harness sessions.', path: ['atSeq'] })
  }
})
const archivedSessionsInput = agentHostInput.extend({
  backend: z.literal('harness'),
  workspaceId: safeWorkspaceId,
  offset: z.number().int().min(0).max(100_000).default(0),
  limit: z.number().int().min(1).max(100).default(30),
}).strict()
const gitTurnIdSchema = z.string().min(1).max(128).refine(v => !/[\r\n\0]/u.test(v), { message: 'Invalid turnId.' })
const workspaceFilePathSchema = z.string().min(1).max(1024).refine(
  v => isSafeWorkspaceGitRelativePath(v) && !/[\u0000-\x1f\x7f]/u.test(v),
  { message: 'Invalid workspace relative path.' },
)
const workspaceListPathSchema = z.string().max(1024).default('').refine(
  v => v === '' || v === '.' || (isSafeWorkspaceGitRelativePath(v) && !/[\u0000-\x1f\x7f]/u.test(v)),
  { message: 'Invalid workspace directory path.' },
)
const gitStatusInput = z.union([
  sessionTarget.extend({ scope: workspaceGitScopeSchema.optional(), turnId: gitTurnIdSchema.optional() }).strict(),
  codexSessionTarget.extend({ scope: workspaceGitScopeSchema.optional(), turnId: gitTurnIdSchema.optional() }).strict(),
])
const gitDiffInput = z.union([
  sessionTarget.extend({
    path: workspaceFilePathSchema.optional(),
    scope: workspaceGitScopeSchema.optional(),
    contextLines: z.number().int().min(0).max(20).optional(),
    turnId: gitTurnIdSchema.optional(),
  }).strict(),
  codexSessionTarget.extend({
    path: workspaceFilePathSchema.optional(),
    scope: workspaceGitScopeSchema.optional(),
    contextLines: z.number().int().min(0).max(20).optional(),
    turnId: gitTurnIdSchema.optional(),
  }).strict(),
])
const gitTurnsInput = agentSessionTarget
const workspaceFilesListInput = z.union([
  sessionTarget.extend({ path: workspaceListPathSchema }).strict(),
  codexSessionTarget.extend({ path: workspaceListPathSchema }).strict(),
])
const workspaceFilesReadInput = z.union([
  sessionTarget.extend({
    path: workspaceFilePathSchema,
    offset: z.number().int().min(1).max(1_000_000).default(1),
    limit: z.number().int().min(1).max(400).default(200),
  }).strict(),
  codexSessionTarget.extend({
    path: workspaceFilePathSchema,
    offset: z.number().int().min(1).max(1_000_000).default(1),
    limit: z.number().int().min(1).max(400).default(200),
  }).strict(),
])
const workspaceFilesDownloadInput = z.union([
  sessionTarget.extend({ path: workspaceFilePathSchema }).strict(),
  codexSessionTarget.extend({ path: workspaceFilePathSchema }).strict(),
])
const imageAttachmentRef = z.object({
  attachmentId: handleSchema,
  mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']).optional(),
  bytes: z.number().int().min(1).max(20 * 1024 * 1024).optional(),
  width: z.number().int().min(1).max(65_535).optional(),
  height: z.number().int().min(1).max(65_535).optional(),
}).strict()
const readAttachmentInput = z.union([
  sessionTarget.extend({ attachmentId: handleSchema, attachment: imageAttachmentRef.optional() }).strict(),
  codexSessionTarget.extend({ attachmentId: handleSchema, attachment: imageAttachmentRef.optional() }).strict(),
]).superRefine((value, ctx) => {
  if (value.attachment && value.attachment.attachmentId !== value.attachmentId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Attachment identifier mismatch.', path: ['attachment', 'attachmentId'] })
  }
})
const searchSessionsInput = agentHostInput.extend({
  backend: anyBackendSchema,
  workspaceId: safeWorkspaceId,
  query: z.string().min(1).max(500).refine(v => v.trim().length > 0 && !/[\r\n\0]/u.test(v), { message: 'Invalid query.' }).transform(v => v.trim()),
}).strict()
const compactSessionInput = sessionTarget.extend({
  backend: z.literal('harness'),
  operationId: operationIdSchema,
}).strict()
const compactStatusInput = sessionTarget.extend({
  backend: z.literal('harness'),
  remoteOperationId: handleSchema,
}).strict()
const fileReferencesInput = sessionTarget.extend({
  backend: z.literal('harness'),
  query: z.string().max(256).refine(v => !/[\r\n\0]/u.test(v), { message: 'Invalid query.' }),
}).strict()
const uploadNameSchema = z.string().min(1).max(256).refine(
  v => v.trim().length > 0 && v !== '.' && v !== '..' && !/[\\/:\u0000-\x1f\x7f]/u.test(v),
  { message: 'Invalid file name.' },
)
const discardUploadInput = z.union([
  sessionTarget.extend({ receiptId: z.string().regex(/^staged:[A-Za-z0-9-]+$/u) }).strict(),
  codexSessionTarget.extend({ receiptId: z.string().regex(/^staged:[A-Za-z0-9-]+$/u) }).strict(),
])
const workspaceUploadNameSchema = z.string().min(1).max(256).refine(
  v => Buffer.byteLength(v, 'utf8') <= 220
    && v !== '.'
    && v !== '..'
    && v.toLowerCase() !== '.git'
    && !v.startsWith('.dsh-upload-')
    && !/[/\\\u0000-\x1f\x7f<>:"|?*]/u.test(v)
    && !/[. ]$/u.test(v)
    && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(v),
  { message: 'Invalid workspace file name.' },
)
const uploadDataSchema = z.string().min(4).max(Math.ceil((20 * 1024 * 1024 * 4) / 3) + 16)
const uploadFileInput = z.union([
  sessionTarget.extend({
    operationId: operationIdSchema,
    name: workspaceUploadNameSchema,
    data: uploadDataSchema,
  }).strict(),
  codexSessionTarget.extend({
    operationId: operationIdSchema,
    name: workspaceUploadNameSchema,
    data: uploadDataSchema,
  }).strict(),
])
const uploadAttachmentInput = z.union([
  sessionTarget.extend({
    operationId: operationIdSchema,
    mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
    name: uploadNameSchema.optional(),
    data: uploadDataSchema,
  }).strict(),
  codexSessionTarget.extend({
    operationId: operationIdSchema,
    mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
    name: uploadNameSchema.optional(),
    data: uploadDataSchema,
  }).strict(),
])
// Only pre-dispatch errors are safe to present as a definite refusal.
const refused = new Set([
  'ACP_SESSION_BUSY', 'ACP_SESSION_IDLE', 'WORKSPACE_NOT_FOUND', 'ACP_SESSION_TOOLS_UNAVAILABLE',
  'REMOTE_PREFLIGHT_FAILED', 'OPERATION_RECEIPT_LIMIT',
])
const agentOperations = [
  ['agents.sessions', 'remote_list_sessions'],
  ['agents.wait', 'remote_wait_sessions'],
  ['agents.create', 'remote_create_session'],
  ['agents.send', 'remote_send_message'],
  ['agents.interrupt', 'remote_interrupt_session'],
  ['agents.receipt', 'remote_get_operation'],
] as const

type Client = Pick<
  ClientModeRuntime,
  | 'devices'
  | 'discoverToolWorkspaces'
  | 'runSessionTool'
  | 'readAgentSessionHistory'
  | 'openAgentSession'
  | 'openAgentCodexWorkspace'
  | 'listAgentCodexSessions'
  | 'readAgentCodexHistory'
  | 'createAgentCodexSession'
  | 'sendAgentCodexMessage'
  | 'interruptAgentCodexSession'
  | 'getAgentCodexReceipt'
  | 'waitAgentCodexSessions'
  | 'listAgentDirectory'
  | 'createAgentWorkspace'
  | 'deleteAgentWorkspace'
  | 'renameAgentSession'
  | 'pinAgentSession'
  | 'archiveAgentSession'
  | 'forkAgentSession'
  | 'listAgentArchivedSessions'
  | 'getAgentGitStatus'
  | 'getAgentGitDiff'
  | 'getAgentGitTurns'
  | 'listAgentWorkspaceFiles'
  | 'readAgentWorkspaceFile'
  | 'downloadAgentWorkspaceFile'
  | 'searchAgentSessions'
  | 'readAgentAttachment'
  | 'listAgentCommands'
  | 'compactAgentSession'
  | 'getAgentCompactionStatus'
  | 'listAgentFileReferences'
  | 'uploadAgentAttachment'
  | 'uploadAgentWorkspaceFile'
  | 'discardAgentStagedUpload'
  | 'sendAgentMessageWithAttachments'
  | 'getAgentAttachmentSendReceipt'
  | 'getAgentSessionModels'
  | 'selectAgentSessionModel'
  | 'getAgentSessionControls'
  | 'selectAgentSessionPermission'
  | 'selectAgentSessionMode'
  | 'selectAgentSessionPreset'
  | 'getAgentPendingInteractions'
  | 'respondAgentApproval'
  | 'answerAgentQuestion'
  | 'holdAgentQuestionTimeout'
  | 'updateAgentQueue'
  | 'steerAgentCodexMessage'
>

const streamEnvelope = z.object({
  scope: z.string().min(1),
  args: agentSessionTarget,
}).strict()

/** Validate an incoming `agents.stream` payload and assert current authorization scope. */
export function parseAgentStreamPayload(
  payload: unknown,
  authority: () => string | undefined,
): { scope: string; target: SessionTarget } {
  const { scope, args } = streamEnvelope.parse(payload)
  if (scope !== authority()) throw new Error('Authority changed')
  return { scope, target: args }
}

/** Stream one authorized session (Harness, ACP, or CodeX), aborting frame emission if authority changes. */
export async function agentStream(
  client: Pick<ClientModeRuntime, 'streamAgentSession'>,
  payload: unknown,
  authority: () => string | undefined,
  emit: (frame: AgentStreamFrame) => void,
  signal: AbortSignal,
): Promise<void> {
  const { scope, target } = parseAgentStreamPayload(payload, authority)
  const check = () => {
    signal.throwIfAborted()
    if (scope !== authority()) throw new Error('Authority changed')
  }
  check()
  await client.streamAgentSession(target, frame => {
    check()
    emit(frame)
  }, signal)
}

/** Local desktop only. Never forward an arbitrary tool name or a path supplied by the renderer. */
export async function agentControl(client: Client, endpoint: string, payload: unknown,
  authority: () => string | undefined, signal: AbortSignal): Promise<unknown> {
  const { scope, args } = z.object({ scope: z.string().min(1), args: z.record(z.string(), z.unknown()) }).strict().parse(payload)
  const check = () => {
    signal.throwIfAborted()
    if (scope !== authority()) throw new Error('Authority changed')
  }
  check()
  const execute = async () => {
    if (endpoint === 'agents.hosts') {
      z.object({}).strict().parse(args)
      return (await client.devices(signal)).map(({ deviceId, name, online }) => ({ hostId: deviceId, name, online }))
    }
    if (endpoint === 'agents.workspaces') return client.discoverToolWorkspaces(agentHostInput.parse(args).hostId, signal)
    if (endpoint === 'agents.sessions' && args.backend === 'codex') {
      const input = listCodexSessions.parse(args)
      return client.listAgentCodexSessions(input.hostId, input.workspaceId, input.offset, input.limit, signal)
    }
    if (endpoint === 'agents.history' && args.backend === 'codex') {
      const input = readCodexHistory.parse(args)
      return client.readAgentCodexHistory(input.hostId, input.workspaceId, input.sessionId, {
        cursor: input.cursor,
        maxMessages: input.maxMessages,
      }, signal)
    }
    if (endpoint === 'agents.history') {
      const input = readAgentHistory.parse(args)
      return client.readAgentSessionHistory({
        hostId: input.hostId,
        backend: input.backend,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
      }, {
        cursor: input.cursor,
        maxMessages: input.maxMessages,
      }, signal)
    }
    if (endpoint === 'agents.models') {
      const target: SessionTarget = agentSessionTarget.parse(args)
      return client.getAgentSessionModels(target, signal)
    }
    if (endpoint === 'agents.selectModel') {
      const parsed = selectModelRequest.parse(args)
      const target: SessionTarget = {
        hostId: parsed.hostId,
        backend: parsed.backend,
        workspaceId: parsed.workspaceId,
        sessionId: parsed.sessionId,
      }
      return client.selectAgentSessionModel(target, {
        provider: parsed.provider,
        model: parsed.model,
        ...(parsed.reasoningEffort === undefined ? {} : { reasoningEffort: parsed.reasoningEffort }),
      }, signal)
    }
    if (endpoint === 'agents.controls') {
      const target: SessionTarget = agentSessionTarget.parse(args)
      return client.getAgentSessionControls(target, signal)
    }
    if (endpoint === 'agents.selectPermission') {
      const parsed = selectPermissionRequest.parse(args)
      return client.selectAgentSessionPermission({
        hostId: parsed.hostId,
        backend: parsed.backend,
        workspaceId: parsed.workspaceId,
        sessionId: parsed.sessionId,
      }, parsed.preset, signal)
    }
    if (endpoint === 'agents.selectMode') {
      const parsed = selectModeInput.parse(args)
      return client.selectAgentSessionMode({
        hostId: parsed.hostId,
        backend: parsed.backend,
        workspaceId: parsed.workspaceId,
        sessionId: parsed.sessionId,
      }, parsed.modeId, signal)
    }
    if (endpoint === 'agents.selectPreset') {
      const parsed = selectPresetInput.parse(args)
      return client.selectAgentSessionPreset({
        hostId: parsed.hostId,
        backend: parsed.backend,
        workspaceId: parsed.workspaceId,
        sessionId: parsed.sessionId,
      }, parsed.preset, signal)
    }
    if (endpoint === 'agents.pendingInteractions') {
      const target: SessionTarget = agentSessionTarget.parse(args)
      return client.getAgentPendingInteractions(target, signal)
    }
    if (endpoint === 'agents.respondApproval') {
      const parsed = respondApprovalInput.parse(args)
      const scopedOpId = hashAgentOperation('sha256').update(JSON.stringify([scope, 'approval', parsed.operationId])).digest('hex')
      return client.respondAgentApproval({
        hostId: parsed.hostId,
        backend: parsed.backend,
        workspaceId: parsed.workspaceId,
        sessionId: parsed.sessionId,
      }, parsed.requestHandle, parsed.decision, scopedOpId, signal)
    }
    if (endpoint === 'agents.create' && args.backend === 'codex') {
      const parsed = createCodexInput.parse(args)
      const scopedOpId = hashAgentOperation('sha256').update(JSON.stringify([scope, parsed.operationId])).digest('hex')
      const receipt = await client.createAgentCodexSession(parsed.hostId, parsed.workspaceId, scopedOpId, signal)
      return { ...receipt, operationId: parsed.operationId }
    }
    if (endpoint === 'agents.send' && args.backend === 'codex') {
      const parsed = sendCodexInput.parse(args)
      const scopedOpId = hashAgentOperation('sha256').update(JSON.stringify([scope, parsed.operationId])).digest('hex')
      const receipt = await client.sendAgentCodexMessage({
        hostId: parsed.hostId,
        backend: 'codex',
        workspaceId: parsed.workspaceId,
        sessionId: parsed.sessionId,
      }, parsed.message, scopedOpId, signal, parsed.attachments)
      return { ...receipt, operationId: parsed.operationId }
    }
    if (endpoint === 'agents.send' && 'attachments' in args && args.attachments !== undefined) {
      const parsed = sendWithAttachmentsInput.parse(args)
      const scopedOpId = hashAgentOperation('sha256').update(JSON.stringify([scope, parsed.operationId])).digest('hex')
      const receipt = await client.sendAgentMessageWithAttachments({
        hostId: parsed.hostId,
        backend: parsed.backend,
        workspaceId: parsed.workspaceId,
        sessionId: parsed.sessionId,
      }, parsed.message, parsed.attachments, scopedOpId, signal)
      return { ...receipt, operationId: parsed.operationId }
    }
    if (endpoint === 'agents.interrupt' && args.backend === 'codex') {
      const parsed = interruptCodexInput.parse(args)
      const scopedOpId = hashAgentOperation('sha256').update(JSON.stringify([scope, parsed.operationId])).digest('hex')
      const receipt = await client.interruptAgentCodexSession({
        hostId: parsed.hostId,
        backend: 'codex',
        workspaceId: parsed.workspaceId,
        sessionId: parsed.sessionId,
      }, scopedOpId, signal)
      return { ...receipt, operationId: parsed.operationId }
    }
    if (endpoint === 'agents.receipt') {
      const parsed = sessionToolInputs.remote_get_operation.parse(args)
      const scopedId = hashAgentOperation('sha256').update(JSON.stringify([scope, parsed.operationId])).digest('hex')
      const codexReceipt = client.getAgentCodexReceipt(scopedId) ?? client.getAgentAttachmentSendReceipt(scopedId)
      if (codexReceipt) return { ...codexReceipt, operationId: parsed.operationId }
    }
    if (endpoint === 'agents.wait') {
      const parsed = waitAgentInput.parse(args)
      const codexTargets = parsed.targets.filter(t => t.backend === 'codex')
      if (codexTargets.length > 0) {
        const otherTargets = parsed.targets.filter(t => t.backend !== 'codex')
        const groupStop = new AbortController()
        const groupSignal = AbortSignal.any([signal, groupStop.signal])
        const byKey = new Map<string, SessionTarget & { status: string }>()
        const collect = (rows: Array<SessionTarget & { status: string }>) => {
          for (const row of rows) {
            byKey.set(JSON.stringify([row.hostId, row.backend, row.workspaceId, row.sessionId]), row)
          }
        }
        if (otherTargets.length > 0 && parsed.timeoutMs > 0) {
          const codexPromise = client.waitAgentCodexSessions(codexTargets, parsed.timeoutMs, groupSignal)
          const otherPromise = client.runSessionTool('remote_wait_sessions', { targets: otherTargets, timeoutMs: parsed.timeoutMs }, groupSignal)
          let firstRejection: { reason: unknown } | undefined
          let settled: [
            PromiseSettledResult<{ sessions: Array<SessionTarget & { status: string }> }>,
            PromiseSettledResult<unknown>,
          ]
          try {
            await Promise.race([codexPromise, otherPromise]).catch(reason => {
              firstRejection = { reason }
            })
          } finally {
            groupStop.abort()
            settled = await Promise.allSettled([codexPromise, otherPromise])
          }
          if (signal.aborted) throw signal.reason
          const [codexSettled, otherSettled] = settled
          if (codexSettled.status === 'fulfilled') collect(codexSettled.value.sessions)
          if (otherSettled.status === 'fulfilled') {
            const otherRows = Array.isArray((otherSettled.value as { sessions?: unknown }).sessions)
              ? (otherSettled.value as { sessions: Array<SessionTarget & { status: string }> }).sessions
              : []
            collect(otherRows)
          }
          if (codexSettled.status === 'rejected' && otherSettled.status === 'rejected') {
            throw firstRejection ? firstRejection.reason : codexSettled.reason
          }
          return {
            sessions: parsed.targets.map(t =>
              byKey.get(JSON.stringify([t.hostId, t.backend, t.workspaceId, t.sessionId])) ?? { ...t, status: 'unknown' }),
          }
        }
        let codexRes: { sessions: Array<SessionTarget & { status: string }> }
        let otherRes: unknown
        try {
          ;[codexRes, otherRes] = await Promise.all([
            client.waitAgentCodexSessions(codexTargets, parsed.timeoutMs, groupSignal),
            otherTargets.length > 0
              ? client.runSessionTool('remote_wait_sessions', { targets: otherTargets, timeoutMs: parsed.timeoutMs }, groupSignal)
              : Promise.resolve({ sessions: [] }),
          ])
        } catch (error) {
          groupStop.abort()
          throw error
        }
        const otherRows = Array.isArray((otherRes as { sessions?: unknown }).sessions)
          ? (otherRes as { sessions: Array<SessionTarget & { status: string }> }).sessions
          : []
        collect([...codexRes.sessions, ...otherRows])
        return {
          sessions: parsed.targets.map(t =>
            byKey.get(JSON.stringify([t.hostId, t.backend, t.workspaceId, t.sessionId])) ?? { ...t, status: 'unavailable' }),
        }
      }
    }
    if (endpoint === 'agents.queueAction') {
      const parsed = queueActionInput.parse(args)
      return client.updateAgentQueue({
        hostId: parsed.hostId,
        backend: parsed.backend,
        workspaceId: parsed.workspaceId,
        sessionId: parsed.sessionId,
      }, parsed.itemId, parsed.action, signal)
    }
    if (endpoint === 'agents.steer') {
      const parsed = steerCodexInput.parse(args)
      const scopedOpId = hashAgentOperation('sha256').update(JSON.stringify([scope, parsed.operationId])).digest('hex')
      const receipt = await client.steerAgentCodexMessage({
        hostId: parsed.hostId,
        backend: 'codex',
        workspaceId: parsed.workspaceId,
        sessionId: parsed.sessionId,
      }, parsed.message, scopedOpId, signal, parsed.attachments)
      return { ...receipt, operationId: parsed.operationId }
    }
    if (endpoint === 'agents.answerQuestion') {
      const parsed = answerQuestionInput.parse(args)
      const scopedOpId = hashAgentOperation('sha256').update(JSON.stringify([scope, 'question', parsed.operationId])).digest('hex')
      return client.answerAgentQuestion({
        hostId: parsed.hostId,
        backend: parsed.backend,
        workspaceId: parsed.workspaceId,
        sessionId: parsed.sessionId,
      }, parsed.requestId, parsed.answers, scopedOpId, signal)
    }
    if (endpoint === 'agents.holdQuestionTimeout') {
      const parsed = holdQuestionTimeoutInput.parse(args)
      return client.holdAgentQuestionTimeout({
        hostId: parsed.hostId,
        backend: parsed.backend,
        workspaceId: parsed.workspaceId,
        sessionId: parsed.sessionId,
      }, parsed.requestId, signal)
    }
    if (endpoint === 'agents.listDirectory') {
      const parsed = listDirectoryInput.parse(args)
      return client.listAgentDirectory(parsed.hostId, parsed.backend, parsed.path, signal)
    }
    if (endpoint === 'agents.createWorkspace') {
      const parsed = createWorkspaceInput.parse(args)
      const idempotencyKey = parsed.operationId
        ? hashAgentOperation('sha256').update(JSON.stringify([scope, 'createWs', parsed.operationId])).digest('hex')
        : undefined
      return client.createAgentWorkspace(parsed.hostId, parsed.backend, parsed.path, parsed.title, signal, idempotencyKey)
    }
    if (endpoint === 'agents.deleteWorkspace') {
      const parsed = deleteWorkspaceInput.parse(args)
      return client.deleteAgentWorkspace(parsed.hostId, parsed.backend, parsed.workspaceId, signal)
    }
    if (endpoint === 'agents.renameSession') {
      const parsed = renameSessionInput.parse(args)
      return client.renameAgentSession({
        hostId: parsed.hostId,
        backend: parsed.backend,
        workspaceId: parsed.workspaceId,
        sessionId: parsed.sessionId,
      }, parsed.title, signal)
    }
    if (endpoint === 'agents.pinSession') {
      const parsed = pinSessionInput.parse(args)
      return client.pinAgentSession({
        hostId: parsed.hostId,
        backend: parsed.backend,
        workspaceId: parsed.workspaceId,
        sessionId: parsed.sessionId,
      }, parsed.pinned, signal)
    }
    if (endpoint === 'agents.archiveSession') {
      const parsed = archiveSessionInput.parse(args)
      return client.archiveAgentSession({
        hostId: parsed.hostId,
        backend: parsed.backend,
        workspaceId: parsed.workspaceId,
        sessionId: parsed.sessionId,
      }, parsed.archived, signal)
    }
    if (endpoint === 'agents.forkSession') {
      const parsed = forkSessionInput.parse(args)
      return client.forkAgentSession({
        hostId: parsed.hostId,
        backend: parsed.backend,
        workspaceId: parsed.workspaceId,
        sessionId: parsed.sessionId,
      }, signal, parsed.atSeq)
    }
    if (endpoint === 'agents.archivedSessions') {
      const parsed = archivedSessionsInput.parse(args)
      return client.listAgentArchivedSessions({
        hostId: parsed.hostId,
        backend: 'harness',
        workspaceId: parsed.workspaceId,
      }, parsed.offset, parsed.limit, signal)
    }
    if (endpoint === 'agents.gitStatus') {
      const parsed = gitStatusInput.parse(args)
      return client.getAgentGitStatus({
        hostId: parsed.hostId,
        backend: parsed.backend,
        workspaceId: parsed.workspaceId,
        sessionId: parsed.sessionId,
      }, { scope: parsed.scope, turnId: parsed.turnId }, signal)
    }
    if (endpoint === 'agents.gitDiff') {
      const parsed = gitDiffInput.parse(args)
      return client.getAgentGitDiff({
        hostId: parsed.hostId,
        backend: parsed.backend,
        workspaceId: parsed.workspaceId,
        sessionId: parsed.sessionId,
      }, { path: parsed.path, scope: parsed.scope, contextLines: parsed.contextLines, turnId: parsed.turnId }, signal)
    }
    if (endpoint === 'agents.gitTurns') {
      const parsed = gitTurnsInput.parse(args)
      return client.getAgentGitTurns(parsed, signal)
    }
    if (endpoint === 'agents.workspaceFilesList') {
      const parsed = workspaceFilesListInput.parse(args)
      return client.listAgentWorkspaceFiles({
        hostId: parsed.hostId,
        backend: parsed.backend,
        workspaceId: parsed.workspaceId,
        sessionId: parsed.sessionId,
      }, parsed.path, signal)
    }
    if (endpoint === 'agents.workspaceFilesRead') {
      const parsed = workspaceFilesReadInput.parse(args)
      return client.readAgentWorkspaceFile({
        hostId: parsed.hostId,
        backend: parsed.backend,
        workspaceId: parsed.workspaceId,
        sessionId: parsed.sessionId,
      }, parsed.path, parsed.offset, parsed.limit, signal)
    }
    if (endpoint === 'agents.workspaceFilesDownload') {
      const parsed = workspaceFilesDownloadInput.parse(args)
      return client.downloadAgentWorkspaceFile({
        hostId: parsed.hostId,
        backend: parsed.backend,
        workspaceId: parsed.workspaceId,
        sessionId: parsed.sessionId,
      }, parsed.path, signal)
    }
    if (endpoint === 'agents.searchSessions') {
      const parsed = searchSessionsInput.parse(args)
      return client.searchAgentSessions({
        hostId: parsed.hostId,
        backend: parsed.backend,
        workspaceId: parsed.workspaceId,
      }, parsed.query, signal)
    }
    if (endpoint === 'agents.attachment') {
      const parsed = readAttachmentInput.parse(args)
      return client.readAgentAttachment({
        hostId: parsed.hostId,
        backend: parsed.backend,
        workspaceId: parsed.workspaceId,
        sessionId: parsed.sessionId,
      }, parsed.attachmentId, parsed.attachment, signal)
    }
    if (endpoint === 'agents.commands') {
      const target: SessionTarget = agentSessionTarget.parse(args)
      return client.listAgentCommands(target, signal)
    }
    if (endpoint === 'agents.compact') {
      const parsed = compactSessionInput.parse(args)
      const scopedOpId = hashAgentOperation('sha256').update(JSON.stringify([scope, 'compact', parsed.operationId])).digest('hex')
      const res = await client.compactAgentSession({
        hostId: parsed.hostId,
        backend: parsed.backend,
        workspaceId: parsed.workspaceId,
        sessionId: parsed.sessionId,
      }, scopedOpId, signal)
      return { ...res, operationId: parsed.operationId }
    }
    if (endpoint === 'agents.compactStatus') {
      const parsed = compactStatusInput.parse(args)
      return client.getAgentCompactionStatus({
        hostId: parsed.hostId,
        backend: parsed.backend,
        workspaceId: parsed.workspaceId,
        sessionId: parsed.sessionId,
      }, parsed.remoteOperationId, signal)
    }
    if (endpoint === 'agents.fileReferences') {
      const parsed = fileReferencesInput.parse(args)
      return client.listAgentFileReferences({
        hostId: parsed.hostId,
        backend: parsed.backend,
        workspaceId: parsed.workspaceId,
        sessionId: parsed.sessionId,
      }, parsed.query, signal)
    }
    if (endpoint === 'agents.uploadAttachment') {
      const parsed = uploadAttachmentInput.parse(args)
      const scopedOpId = hashAgentOperation('sha256').update(JSON.stringify([scope, 'upload', parsed.operationId])).digest('hex')
      const res = await client.uploadAgentAttachment({
        hostId: parsed.hostId,
        backend: parsed.backend,
        workspaceId: parsed.workspaceId,
        sessionId: parsed.sessionId,
      }, {
        mediaType: parsed.mediaType,
        ...(parsed.name !== undefined ? { name: parsed.name } : {}),
        data: parsed.data,
      }, scopedOpId, signal)
      return { ...res, operationId: parsed.operationId }
    }
    if (endpoint === 'agents.uploadFile') {
      const parsed = uploadFileInput.parse(args)
      const scopedOpId = hashAgentOperation('sha256').update(JSON.stringify([scope, 'uploadFile', parsed.operationId])).digest('hex')
      const res = await client.uploadAgentWorkspaceFile({
        hostId: parsed.hostId,
        backend: parsed.backend,
        workspaceId: parsed.workspaceId,
        sessionId: parsed.sessionId,
      }, {
        name: parsed.name,
        data: parsed.data,
      }, scopedOpId, signal)
      return { ...res, operationId: parsed.operationId }
    }
    if (endpoint === 'agents.discardUpload') {
      const parsed = discardUploadInput.parse(args)
      return { discarded: client.discardAgentStagedUpload({
        hostId: parsed.hostId,
        backend: parsed.backend,
        workspaceId: parsed.workspaceId,
        sessionId: parsed.sessionId,
      }, parsed.receiptId) }
    }
    if (endpoint === 'agents.open') {
      if (args.backend === 'codex') {
        const target = openCodex.parse(args)
        check()
        await client.openAgentCodexWorkspace(target.hostId, target.workspaceId, signal, check, target.sessionId)
        return true
      }
      const target: SessionTarget = sessionToolInputs.remote_wait_sessions.shape.targets.element.parse(args)
      // ACP validates membership on the borrowed peer that will back the native view.
      if (target.backend !== 'harness') {
        check()
        await client.openAgentSession(target, signal, check)
        return true
      }
      const result = await client.runSessionTool('remote_wait_sessions', { targets: [target], timeoutMs: 0 }, signal)
      const snapshot = z.object({ sessions: z.tuple([z.object({
        hostId: z.literal(target.hostId), backend: z.literal(target.backend),
        workspaceId: z.literal(target.workspaceId), sessionId: z.literal(target.sessionId),
        status: z.enum(['idle', 'running', 'needs_user_input', 'failed']),
      })]) }).parse(result)
      check()
      await client.openAgentSession(target, signal, check)
      return snapshot.sessions[0].status
    }
    for (const [route, operation] of agentOperations) {
      if (route !== endpoint) continue
      if (operation === 'remote_create_session' && 'preset' in args) throw new Error('Unexpected preset')
      const input = sessionToolInputs[operation].parse(args)
      if (!('operationId' in input)) return client.runSessionTool(operation, input, signal)
      // Keep manual receipts separate from model operations and previous logins.
      const { operationId } = input
      const scopedId = hashAgentOperation('sha256').update(JSON.stringify([scope, operationId])).digest('hex')
      if (operation !== 'remote_get_operation'
        && (client.getAgentCodexReceipt(scopedId) ?? client.getAgentAttachmentSendReceipt(scopedId))) {
        return { operationId, status: 'rejected', reason: 'OPERATION_ID_CONFLICT' }
      }
      try {
        const receipt = await client.runSessionTool(operation, { ...input, operationId: scopedId }, signal)
        return { ...z.object({
          operationId: z.literal(scopedId), sessionId: z.string().optional(),
          status: z.enum(['accepted', 'rejected', 'pending', 'unknown', 'not_found']),
          reason: z.string().optional(),
        }).parse(receipt), operationId }
      } catch (error) {
        if (operation !== 'remote_get_operation' && error instanceof RemoteSessionToolError) {
          const reason = error.message.split(':', 1)[0]!
          if (refused.has(reason)) return { operationId, status: 'rejected', reason }
        }
        throw error
      }
    }
    throw new Error('Unsupported action')
  }
  const result = await execute()
  check()
  return result
}
