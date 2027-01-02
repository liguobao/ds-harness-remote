import { grindRequestSchema, pluginHttpCallSchema, type PluginHttpCall, MAX_SECURE_MESSAGE_BYTES, MAX_HARNESS_API_TRANSFER_BYTES } from '@ds-harness-remote/protocol'
import type { PluginRouteCallParams, PluginRouteCallResult } from '@ds-harness-remote/protocol'
import { z } from 'zod'
import type { SafeLogger } from './logging.js'
import { RpcError } from './safe-error.js'
import { validateWorktreeResult } from './worktree-route-guard.js'
import { worktreeBranchSchema, worktreeNameSchema } from './worktree-input.js'

/** Local plugin web routes forwardable over the authenticated channel (POST only). */
export const PLUGIN_ROUTE_ALLOWLIST = ['api/bot', 'api/session/uploadFileBinary', 'plugin/git-worktree/worktree'] as const

const WORKER_OPERATIONS = [
  'worker-page', 'worker-inspect', 'worker-start', 'worker-send', 'worker-stop', 'set-all-work-mode',
] as const

// These operations rely on the upstream remote caller context or require the new RPC service.
const RPC_ONLY = new Set<string>([...WORKER_OPERATIONS, 'file-text', 'markdown-image'])

/**
 * DS-Bot v0.4.6 team channel endpoints + legacy compat; computer-only and dsh-update-install stay local.
 * Upstream endpoints kept as-is even where 0.4.5+ retires them: `bot-move-to-background`,
 * `bot-stop-task` and `bot-task-send` now return `bot/unsupported` on 0.4.5+ Hosts
 * (`bot-task-read` stays a live read-only archive view); older Hosts still accept them.
 * `provider-models-save` is our compat entry for DS-Bot <0.4.6 Hosts only.
 */
export const BOT_REMOTE_OPERATIONS = [
  'abandon-work', 'add-agent', 'agent-adopt', 'agent-archive', 'agent-chat',
  'agent-rename', 'agent-session', 'answer-question', 'approval-answer', 'avatar',
  'avatar-delete', 'avatar-import', 'avatar-library', 'background-add', 'background-picture',
  'bot-capability', 'bot-move-to-background', 'bot-steer-queue', 'bot-stop-task', 'bot-task-read',
  'bot-task-send', 'browser-frame', 'browser-give-back', 'browser-stop', 'browser-takeover',
  'btw-delete', 'cancel-work', 'capability-approve', 'capability-delete', 'capability-save',
  'changes-check', 'chat', 'chatgpt', 'chatgpt-cancel', 'chatgpt-models',
  'chatgpt-sign-out', 'computer-app-answer', 'computer-stop', 'connector-add', 'connector-cancel',
  'connector-client', 'connector-connect', 'connector-disconnect', 'connector-remove', 'connector-request-cancel',
  'connector-retry', 'connector-set', 'connector-sign-in-code', 'create-bot', 'create-room',
  'deepseek-services', 'deepseek-services-config', 'deepseek-synthesize', 'delete-bot', 'delete-room',
  'diagnostics', 'diagnostics-clear', 'diagnostics-log', 'dismiss-question', 'dismiss-view',
  'duplicate-bot', 'earlier', 'efforts', 'exchange', 'exchange-text',
  'file-download', 'file-text', 'folder-list', 'folders', 'goal-control',
  'goal-draft', 'group-relay-replies', 'group-rows', 'group-search', 'hello',
  'im-add', 'im-chat', 'im-login-start', 'im-login-wait', 'im-pair',
  'im-remove', 'im-retry', 'im-unpair', 'im-update', 'image',
  'learning-answer', 'local-agent-add', 'local-agent-models', 'local-agent-profile-add', 'local-agent-profile-remove',
  'local-agent-profile-update', 'local-agent-refresh', 'local-agent-remove', 'local-agent-update', 'local-agents',
  'mail-account-add', 'mail-account-remove', 'mail-rule-set', 'mail-send-answer', 'mail-sign-in-code',
  'markdown-image', 'memory-add', 'memory-ask', 'memory-edit', 'memory-forget',
  'memory-history', 'memory-layer', 'memory-move', 'memory-pin', 'memory-restore',
  'memory-tidy-undo', 'memory-view', 'models', 'new-part', 'notices',
  'presets', 'private-release', 'provider-add', 'provider-detail', 'provider-key', 'provider-models',
  'provider-remove', 'provider-save', 'providers', 'recover-session', 'remove-agent',
  'repo-stars', 'resume', 'resume-room-pause', 'resume-work', 'room-chat',
  'room-progress', 'room-todo', 'run-stats', 'schedule-create', 'schedule-delete',
  'schedule-pause', 'schedules', 'secret-allow', 'secret-cancel', 'secret-decrypt',
  'secret-delete', 'secret-encrypt', 'secret-refresh-external', 'secret-set', 'secret-store',
  'secret-unlock', 'secret-update', 'section-delete', 'section-order', 'section-save',
  'send', 'set-chat-background', 'set-flags', 'set-main', 'set-prefs',
  'side-ask', 'side-cancel', 'side-close', 'side-new', 'stage-file',
  'stage-image', 'state', 'stop-agent', 'stop-chat', 'stop-member-work',
  'stop-room-work', 'task-cancel', 'task-note', 'team-workspace', 'thinking',
  'update-bot', 'update-check', 'update-install', 'update-room', 'usage',
  'usage-summary', 'view-reply',
  ...WORKER_OPERATIONS,
  // Legacy compat: pre-DS-Bot Hosts.
  'btw', 'btw-cancel', 'room-continue', 'bot-new-part', 'bot-open-part',
  // Legacy compat: DS-Bot <0.4.6 Hosts (0.4.6 replaced it with provider-detail/provider-save).
  'provider-models-save',
] as const

/** Shared allowlist set for both `api/bot` and `dsBot/call` validation. */
export const BOT_REMOTE_OPERATION_SET = new Set<string>(BOT_REMOTE_OPERATIONS)

export function isAllowedPluginRoute(route: string): route is typeof PLUGIN_ROUTE_ALLOWLIST[number] {
  return PLUGIN_ROUTE_ALLOWLIST.some(allowed => allowed === route)
}

export type PluginRouteDispatcher = (
  route: string,
  body: unknown,
  signal: AbortSignal,
) => Promise<{ status: number; json: unknown }>

const callSchema = z.object({
  route: z.literal('api/bot'),
  body: z.object({
    endpoint: z.enum(BOT_REMOTE_OPERATIONS),
    payload: z.record(z.string(), z.unknown()).nullable().optional(),
  }).strict(),
}).strict()

/** Fixed official attachment intake; caller-selected filesystem paths are forbidden. */
const uploadFields = {
  sessionId: z.string().min(1).max(512),
  name: z.string().max(512).optional(),
  data: z.string().max(256 * 1024 * 1024).regex(/^[A-Za-z0-9+/]*={0,2}$/).refine(value => value.length % 4 === 0),
}
const imageUploadCallSchema = z.object({
  route: z.literal('api/session/uploadFileBinary'),
  body: z.discriminatedUnion('endpoint', [
    z.object({ endpoint: z.literal('image'), payload: z.object({ ...uploadFields,
      mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
    }).strict() }).strict(),
    z.object({ endpoint: z.literal('file'), payload: z.object(uploadFields).strict() }).strict(),
  ]),
}).strict()

const worktreeCallSchema = z.object({
  route: z.literal('plugin/git-worktree/worktree'),
  body: z.object({
    workspaceId: z.string().min(1).max(256),
    repoPath: z.string().min(1).max(4096),
    branch: worktreeBranchSchema,
    name: worktreeNameSchema.optional(),
    cutout: z.boolean().optional(),
  }).strict(),
}).strict()

export type WorktreeRouteBody = z.infer<typeof worktreeCallSchema>['body']
export type WorktreeRouteGuard = (body: WorktreeRouteBody, signal: AbortSignal) => Promise<string>

/** Local plugin route call timeout, mirroring the Harness API bridge budget. */
const PLUGIN_ROUTE_TIMEOUT_MS = 30_000
const COMPUTER_APPEARANCE_KEYS = new Set([
  'css', 'mode', 'uiFont', 'codeFont', 'fontSize', 'lineHeight', 'material',
])
const REMOTE_STATE_OMIT_KEYS = new Set([
  'announcements', 'sideAppOpens', 'corruptSessions', 'cloudAuth', 'resolvedViews', 'resolvedViewsRev',
  'userQuestions', 'sessionQueues', 'api', 'telemetryPrompt', 'releaseNotes',
])

const STATE_RESPONSES = new Set([
  'state', 'delete-bot', 'private-release', 'set-main', 'remove-agent', 'section-order',
  'section-delete', 'delete-room', 'goal-draft', 'goal-control', 'task-note', 'task-cancel',
  // DS-Bot 0.5.0 returns partial state (bot / prefs / Worker briefs) from these
  // mutations and Worker RPCs. Keep them here so a future full-state snapshot
  // receives the same remote redaction as `state`.
  'update-bot', 'set-prefs', 'set-all-work-mode',
  'worker-page', 'worker-inspect', 'worker-start', 'worker-send', 'worker-stop',
])
const LOCAL_PHONE_FIELDS = [
  'pairing', 'customServer', 'ssh', 'probe', 'tailscale', 'listening', 'diagnostic', 'dshAuth',
]

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function sanitizeBotRequestBody(
  body: { endpoint: string; payload?: Record<string, unknown> | null },
): { endpoint: string; payload?: Record<string, unknown> | null } {
  const payload = isPlainRecord(body.payload) ? body.payload : undefined
  if (body.endpoint === 'approval-answer') {
    const choice = payload?.choice
    if (choice !== 'allow' && choice !== 'reject') {
      throw new RpcError('INVALID_MESSAGE', 'The approval choice is invalid for the remote channel.')
    }
  }
  if (body.endpoint === 'computer-app-answer' && payload?.answer !== 'once' && payload?.answer !== 'deny') {
    throw new RpcError('INVALID_MESSAGE', 'The app decision is invalid for the remote channel.')
  }
  if (body.endpoint === 'schedule-create' && payload?.mode === 'script') {
    throw new RpcError('INVALID_MESSAGE', 'Script schedules are managed on the computer.')
  }
  if (body.endpoint === 'image' && payload?.parent != null && (typeof payload.parent !== 'string' || payload.parent.trim() !== '')) {
    throw new RpcError('INVALID_MESSAGE', 'Session logs are read on the computer.')
  }
  if (body.endpoint === 'set-prefs' && payload !== undefined) {
    const hasCss = Object.hasOwn(payload, 'css')
    const rawAppearance = isPlainRecord(payload.appearance) ? payload.appearance : undefined
    const hasRestrictedAppearance = rawAppearance !== undefined
      && Object.keys(rawAppearance).some(key => COMPUTER_APPEARANCE_KEYS.has(key))
    if (hasCss || hasRestrictedAppearance) {
      const nextPayload: Record<string, unknown> = { ...payload }
      delete nextPayload.css
      if (rawAppearance !== undefined) {
        const nextAppearance: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(rawAppearance)) {
          if (!COMPUTER_APPEARANCE_KEYS.has(key)) nextAppearance[key] = value
        }
        nextPayload.appearance = nextAppearance
      }
      return { ...body, payload: nextPayload }
    }
  }
  return body
}

function sanitizeBotPayloadValue(endpoint: string, value: Record<string, unknown>, native: boolean): Record<string, unknown> {
  if (endpoint === 'hello' && Array.isArray(value.capabilities)) {
    const capabilities = value.capabilities.filter(key => key !== 'remote-worker-routes')
    if (native && capabilities.includes('rpc')) capabilities.push('remote-worker-routes')
    return { ...value, capabilities }
  }
  if (endpoint === 'update-check') return { ...value, rollbackSupported: false }
  if (['schedules', 'schedule-create', 'schedule-delete', 'schedule-pause'].includes(endpoint)) {
    const view = { ...value }
    delete view.canEnable
    delete view.error
    return view
  }
  if (endpoint === 'folders') {
    if (!Object.hasOwn(value, 'data')) return value
    const nextValue = { ...value }
    delete nextValue.data
    return nextValue
  }
  if (!STATE_RESPONSES.has(endpoint)) return value
  let nextValue: Record<string, unknown> | undefined
  const ensureCopy = () => {
    nextValue ??= { ...value }
    return nextValue
  }
  for (const key of REMOTE_STATE_OMIT_KEYS) {
    if (Object.hasOwn(value, key)) delete ensureCopy()[key]
  }
  if (isPlainRecord(value.phone)) {
    const phone = { ...value.phone }
    if (Object.hasOwn(phone, 'diagnostic')) delete phone.error
    for (const key of LOCAL_PHONE_FIELDS) delete phone[key]
    if (typeof phone.errorCode !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(phone.errorCode)) delete phone.errorCode
    ensureCopy().phone = phone
  }
  if (isPlainRecord(value.work) && Array.isArray(value.work.approvals)
    && value.work.approvals.some(entry => isPlainRecord(entry) && Object.hasOwn(entry, 'alwaysAllow'))) {
    ensureCopy().work = {
      ...value.work,
      approvals: value.work.approvals.map(entry => {
        if (!isPlainRecord(entry) || !Object.hasOwn(entry, 'alwaysAllow')) return entry
        const copy = { ...entry }
        delete copy.alwaysAllow
        return copy
      }),
    }
  }
  return nextValue ?? value
}

export function sanitizeBotResponseJson(endpoint: string, json: unknown, native = true): unknown {
  if (!isPlainRecord(json)) return json
  if (typeof json.ok === 'boolean') {
    // Local failures may contain desktop-only recovery details, even for a normal refusal.
    if (!native && !json.ok) {
      const code = isPlainRecord(json.error) ? json.error.code : undefined
      return { ok: false, error: {
        code: typeof code === 'string' && /^bot\/[a-z-]{1,64}$/.test(code) ? code : 'bot/error',
        details: {},
      } }
    }
    if (json.ok !== true || !isPlainRecord(json.value)) return json
    const nextValue = sanitizeBotPayloadValue(endpoint, json.value, native)
    return nextValue === json.value ? json : { ...json, value: nextValue }
  }
  return sanitizeBotPayloadValue(endpoint, json, native)
}

/**
 * Forwards bounded POST calls to fixed local plugin routes.
 * The route allowlist and both size bounds keep the tunnel fail-closed.
 */
export type PluginRouteObserver = (
  route: string,
  body: { endpoint: string; payload?: Record<string, unknown> | null },
  result: PluginRouteCallResult,
) => void

export type LocalDsBotCall = (
  endpoint: string,
  payload: Record<string, unknown> | null,
  signal: AbortSignal,
) => Promise<{ ok: true; value: unknown } | { ok: false; code?: string }>

const TERMINAL_LOCAL_DS_BOT_CODES = new Set([
  'gateway/not-found',
  'gateway/invocation-unavailable',
  'METHOD_NOT_FOUND',
])

export class PluginRouteBridge {
  private static readonly DS_BOT_RPC_COOLDOWN_MS = 30_000
  private dsBotRpcRetryAt = 0

  constructor(
    private readonly dispatch: PluginRouteDispatcher,
    private readonly logger?: SafeLogger,
    private readonly observer?: PluginRouteObserver,
    private readonly localDsBotCall?: LocalDsBotCall,
    private readonly worktreeGuard?: WorktreeRouteGuard,
    private readonly pluginHttp?: (body: PluginHttpCall['body'], signal: AbortSignal) => Promise<PluginRouteCallResult>,
    private readonly botAllowed?: () => boolean,
  ) {}

  async call(input: unknown, transferred = false): Promise<PluginRouteCallResult> {
    if (isPlainRecord(input) && input.route === 'plugin.http') {
      const parsed = pluginHttpCallSchema.safeParse(input)
      if (!parsed.success || serializedBytes(input) > MAX_SECURE_MESSAGE_BYTES) throw new RpcError('INVALID_MESSAGE', 'Invalid plugin HTTP request.')
      if (!this.pluginHttp) throw new RpcError('METHOD_NOT_ALLOWED', 'Plugin HTTP access unavailable.')
      const signal = AbortSignal.timeout(PLUGIN_ROUTE_TIMEOUT_MS)
      try {
        const result = await this.pluginHttp(parsed.data.body, signal)
        if (serializedBytes(result) > MAX_SECURE_MESSAGE_BYTES) throw new RpcError('RESPONSE_TOO_LARGE', 'Plugin response too large.')
        return result
      } catch (error) {
        if (error instanceof RpcError) throw error
        throw new RpcError(signal.aborted ? 'TIMEOUT' : 'INTERNAL_ERROR', 'Plugin HTTP request failed.')
      }
    }
    if (isPlainRecord(input) && input.route === 'grind') {
      const parsed = z.object({ route: z.literal('grind'), body: grindRequestSchema }).strict().safeParse(input)
      if (!parsed.success || serializedBytes(input) > MAX_SECURE_MESSAGE_BYTES) throw new RpcError('INVALID_MESSAGE', 'Invalid Grind request.')
      const signal = AbortSignal.timeout(PLUGIN_ROUTE_TIMEOUT_MS)
      try {
        const result = await this.dispatch('grind', parsed.data.body, signal)
        if (serializedBytes(result) > MAX_SECURE_MESSAGE_BYTES) throw new RpcError('RESPONSE_TOO_LARGE', 'Grind response too large.')
        return result
      } catch (error) {
        if (error instanceof RpcError) throw error
        throw new RpcError(signal.aborted ? 'TIMEOUT' : 'INTERNAL_ERROR', 'Grind request failed.')
      }
    }
    let params: Exclude<PluginRouteCallParams, PluginHttpCall | { route: 'grind' }>
    try {
      params = (typeof input === 'object' && input !== null && 'route' in input
        ? input.route === 'api/session/uploadFileBinary' ? imageUploadCallSchema.parse(input)
          : input.route === 'plugin/git-worktree/worktree' ? worktreeCallSchema.parse(input)
            : callSchema.parse(input)
        : callSchema.parse(input)) as Exclude<PluginRouteCallParams, PluginHttpCall | { route: 'grind' }>
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new RpcError('INVALID_MESSAGE', 'The plugin route call is invalid for the remote channel.')
      }
      throw error
    }
    if (serializedBytes(params) > (transferred && params.route === 'api/session/uploadFileBinary' ? MAX_HARNESS_API_TRANSFER_BYTES : MAX_SECURE_MESSAGE_BYTES)) {
      throw new RpcError('INVALID_MESSAGE', `The plugin route call exceeds the ${MAX_SECURE_MESSAGE_BYTES}-byte remote limit.`)
    }
    if (params.route === 'api/bot' && this.botAllowed && !this.botAllowed()) {
      throw new RpcError('METHOD_NOT_ALLOWED', 'DS Bot access is disabled.')
    }
    const dispatchBody = params.route === 'api/bot' ? sanitizeBotRequestBody(params.body) : params.body
    const startedAt = performance.now()
    const signal = AbortSignal.timeout(PLUGIN_ROUTE_TIMEOUT_MS)
    let worktreeRoot: string | undefined
    if (params.route === 'plugin/git-worktree/worktree') {
      if (this.worktreeGuard === undefined) throw new RpcError('FEATURE_NOT_SUPPORTED', 'Worktree creation is unavailable.')
      worktreeRoot = await this.worktreeGuard(params.body as unknown as WorktreeRouteBody, signal)
    }
    const canTryLocalDsBot = params.route === 'api/bot'
      && this.localDsBotCall !== undefined
      && Date.now() >= this.dsBotRpcRetryAt
    let result: { status: number; json: unknown } | undefined
    let fallbackToHttp = false
    if (canTryLocalDsBot) {
      try {
        const botBody = dispatchBody as { endpoint: string; payload?: Record<string, unknown> | null }
        const local = await this.localDsBotCall!(botBody.endpoint, botBody.payload ?? null, signal)
        if (local.ok) {
          this.dsBotRpcRetryAt = 0
          result = { status: 200, json: local.value }
        } else if (local.code !== undefined && TERMINAL_LOCAL_DS_BOT_CODES.has(local.code)) {
          this.dsBotRpcRetryAt = Date.now() + PluginRouteBridge.DS_BOT_RPC_COOLDOWN_MS
          fallbackToHttp = true
        } else {
          this.logger?.warn('plugin route call failed', {
            route: params.route,
            durationMs: Math.round(performance.now() - startedAt),
          })
          const rpcCode = local.code === 'gateway/timeout' || local.code === 'TIMEOUT' ? 'TIMEOUT' : 'INTERNAL_ERROR'
          throw new RpcError(rpcCode, 'The local DS-Bot call failed.')
        }
      } catch (error) {
        if (!fallbackToHttp) {
          if (error instanceof RpcError) throw error
          this.logger?.warn('plugin route call failed', {
            route: params.route,
            durationMs: Math.round(performance.now() - startedAt),
          })
          throw new RpcError(signal.aborted ? 'TIMEOUT' : 'INTERNAL_ERROR', 'The local DS-Bot call failed.')
        }
      }
    }
    if (result === undefined && (fallbackToHttp || !canTryLocalDsBot)) {
      if (params.route === 'api/bot') {
        const { endpoint, payload } = params.body
        if (RPC_ONLY.has(endpoint) || (payload && ['update-bot', 'create-bot', 'set-prefs'].includes(endpoint)
          && ['workMode', 'workerModel', 'workerConfig', 'workerChange', 'defaultWorkMode'].some(key => Object.hasOwn(payload, key)))) {
          throw new RpcError('FEATURE_NOT_SUPPORTED', 'This operation requires DS Bot RPC.')
        }
      }
      try {
        const body = params.route === 'plugin/git-worktree/worktree'
          ? (({ workspaceId: _workspaceId, ...upstream }) => ({ ...upstream, repoPath: worktreeRoot }))(
            dispatchBody as unknown as WorktreeRouteBody)
          : dispatchBody
        result = await this.dispatch(params.route, body, signal)
      } catch (error) {
        this.logger?.warn('plugin route call failed', {
          route: params.route,
          durationMs: Math.round(performance.now() - startedAt),
        })
        throw error
      }
    }
    if (result === undefined) {
      throw new RpcError('INTERNAL_ERROR', 'The plugin route call produced no result.')
    }
    let sanitizedJson = result.json
    if (worktreeRoot !== undefined && result.status === 200) {
      sanitizedJson = await validateWorktreeResult(worktreeRoot, result.json, signal)
    } else if (params.route === 'api/bot') {
      sanitizedJson = result.status === 200
        ? sanitizeBotResponseJson(params.body.endpoint, result.json, canTryLocalDsBot && !fallbackToHttp)
        : result.status === 404 ? 'not found' : null
    }
    const output: PluginRouteCallResult = { status: result.status, json: sanitizedJson }
    if (serializedBytes(output) > MAX_SECURE_MESSAGE_BYTES) {
      throw new RpcError('RESPONSE_TOO_LARGE', 'The plugin route response exceeds the bounded remote limit.')
    }
    this.logger?.debug('plugin route call ok', {
      route: params.route,
      status: output.status,
      durationMs: Math.round(performance.now() - startedAt),
    })
    if (this.observer !== undefined && params.route === 'api/bot') {
      try {
        this.observer(params.route, sanitizeBotRequestBody(params.body), output)
      } catch {
        // Live observation must never fail a plugin route call.
      }
    }
    return output
  }
}

function serializedBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength
}
