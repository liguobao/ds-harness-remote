import type { HiveHost } from './hive/host.js'
import { NotLive } from './hive/not-live.js'
import { ordinaryUserFile, userFileReadRoot, wslWorkspacePathAlias } from './workspace-file-policy.js'
import { tmpFileRoot } from './tmp-file-root.js'
import { WorkspaceDownloadPeer } from './workspace-download-peer.js'
import { workspaceUploadMaxBytes } from './workspace-transfer-limits.js'
import { compactHistory } from './compact-history.js'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { lstat, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, parse, posix, relative, resolve, sep, win32 } from 'node:path'
import { TerminalCarrierCompat, usesDuplexTerminal } from './terminal-carrier-compat.js'
import type {
  HarnessApiTransferChunkParams,
  HarnessApiTransferCommitResult,
  HarnessApiTransferOpenParams,
  HarnessApiTransferReadParams,
  HarnessApiTransferReadResult,
  HarnessRemoteCallParams,
  HarnessRemoteFrameData,
  HarnessRemoteStreamClosedData,
  HarnessRemoteStreamOpenParams,
} from '@ds-harness-remote/protocol'
import {
  createEvent,
  encodeMessage,
  HARNESS_API_TRANSFER_CHUNK_BYTES,
  MAX_ACTIVE_TRANSFERS_PER_DIRECTION,
  MAX_HARNESS_API_TRANSFER_BYTES,
  MAX_COMPLETE_WORKSPACE_READ_BYTES,
  MAX_SECURE_MESSAGE_BYTES,
  sessionListArchivedFilters,
  TRANSFER_IDLE_MS,
  type WorkspaceGitTurnOutcome,
} from '@ds-harness-remote/protocol'
import { z } from 'zod'
import { TerminalPolicy, TERMINAL_CALLS, TERMINAL_STREAMS } from './terminal-policy.js'
import { collectSessionSearch, workspaceFileArgs, workspaceLocation } from './harness-carrier-compat.js'
import { hasWorkspaceLocation, harnessSessionGeneration, hasModelsNamespace, sessionPageEndpoint } from './harness-version.js'
import type { SafeLogger } from './logging.js'
import { createHostChildDirectory, ensureHostWorkspaceDirectory, listRemoteDirectory } from './remote-directory-browser.js'
import { assertAllowedWorkspacePath, inspectWorkspacePath } from './workspace-path-guard.js'
import { RpcError } from './rpc-router.js'
import { workspaceFileFailure, workspaceFileFailureReason } from './safe-error.js'
import type { LocalTypertGateway, TypertRpcResult } from './typert-gateway-contract.js'
import { MOVED_UNARY_ENDPOINTS } from './typert-unary-compat.js'
import { isMessageFilePath, MessageFileAttachments, type MessageFileAttachment } from './message-file-attachment.js'
import { CodexWorkspaceBridge } from './codex-workspace-bridge.js'
import { BOT_REMOTE_OPERATION_SET, sanitizeBotRequestBody, sanitizeBotResponseJson } from './plugin-route-bridge.js'
import { isAdditionalRemoteRpcEndpointAllowed } from './remote-rpc-allowlist.js'
import { createTransferSchemas, PeerTransferStore } from './virtual-peer-transfer.js'
import { extractSessionIdFromGatewayPayload } from './session-history-cache.js'
import {
  countSessionListRows,
  filterSessionListProjections,
  isDefaultSessionListPayload,
  readArchivedSessionIdsSafe,
  type HostSessionListCache,
  type ReadArchivedSessionIds,
  type SessionListLookupResult,
} from './session-list-cache.js'
import { raceTurnStarting, type TurnDiffLifecycleObserver } from './workspace-turn-diff.js'
import { publishWithEncoded } from './encoded-message.js'
import { hostPathSyntax, isAbsoluteHostPath, type HostPathSyntax } from './host-path.js'

export { filterSessionListProjections } from './session-list-cache.js'

type PublishRemoteFrame = (
  event: 'harness.remote.frame' | 'harness.remote.stream.closed',
  data: HarnessRemoteFrameData | HarnessRemoteStreamClosedData,
) => Promise<void>

interface ActiveRemoteStream {
  hive?: boolean
  controller: AbortController
}

const endpointSchema = z.string().min(1).max(128).regex(/^(?:\$events(?:\/result)?|[A-Za-z0-9_$.-]+\/[A-Za-z0-9_$.-]+)$/)
const archivedFilterSchema = z.enum(sessionListArchivedFilters)
const cardActionSchema = z.object({ args: z.object({
  agentId: z.string().min(1).max(4096),
  cardId: z.string().min(1).max(4096),
  verb: z.enum(['enable', 'dismiss']),
}).strict() }).strict()
const callSchema = z.object({
  endpoint: endpointSchema,
  payload: z.unknown(),
  archivedFilter: archivedFilterSchema.optional(),
}).strict()
const streamOpenSchema = z.object({
  streamId: z.string().min(1).max(128),
  endpoint: endpointSchema,
  payload: z.unknown(),
  transferFrames: z.boolean().optional(),
}).strict()
const streamCloseSchema = z.object({ streamId: z.string().min(1).max(128) }).strict()
const commandExecuteArgsSchema = z.object({
  agentId: z.string().min(1).max(128),
  line: z.string().min(1).max(2048),
  // dsh-commands <= 0.1.2 calls this field `images`; dsh-commands 0.1.5
  // renamed it to `submittedAttachments`. Current Hosts resolve opaque file
  // receipts in the receiving Session; legacy image arguments stay empty.
  images: z.array(z.never()).length(0).optional(),
  submittedAttachments: z.array(z.object({ type: z.literal('file'), receiptId: z.string().min(1).max(512) }).strict()).max(32).optional(),
}).strict().superRefine((value, context) => {
  if (value.images !== undefined && value.submittedAttachments !== undefined) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Use either images or submittedAttachments, not both.',
      path: ['submittedAttachments'],
    })
  }
})
const commandExecutePayloadSchema = z.object({ args: commandExecuteArgsSchema }).strict()
const {
  open: transferOpenSchema,
  chunk: transferChunkSchema,
  id: transferIdSchema,
  read: transferReadSchema,
} = createTransferSchemas(MAX_HARNESS_API_TRANSFER_BYTES)
const directoryListSchema = z.object({
  path: z.string().min(1).max(4096).optional(),
}).strict()
const workspaceSearchPayloadSchema = z.object({ args: z.object({
  location: workspaceLocation.optional(),
  workspaceFileScopeId: z.string().min(1),
  request: z.object({
    query: z.string(),
    excludedPaths: z.array(z.string()),
    includeHidden: z.boolean(),
    respectGitignore: z.boolean(),
  }).strict(),
}).strict() }).strict()

const MAX_ACTIVE_STREAMS = 64
const MAX_ACTIVE_TRANSFERS = MAX_ACTIVE_TRANSFERS_PER_DIRECTION
const DEFAULT_CALL_TIMEOUT_MS = 60_000
const SPEECH_TRANSCRIBE_TIMEOUT_MS = 3 * 60_000
const COMMAND_EXECUTE_TIMEOUT_MS = 30 * 60_000
const SESSION_LIST_INVALIDATING_ENDPOINTS = new Set([
  'session/create',
  'session/fork',
  'session/rename',
  'session/prompt',
  'session/cancel',
  'session/resumeQueue',
  'session/selectModel',
  'session/selectPermission',
  'session/initializeDefaultModel',
  'models/initializeDefaultModel',
  'agentPresets/select',
  'agentTeams/setEnabled',
  'commands/execute',
  'workspace/archiveSession',
  'workspace/unarchiveSession',
  'workspace/delete',
  'workspace/pinSession',
  'workspace/unpinSession',
])
const SESSION_LIST_INVALIDATING_EVENTS = new Set([
  'api-session/added',
  'api-session/removed',
  'api-session/status',
  'api-session/updated',
])

const unaryOnlyCalls = [
  'session/search',
  'actionCards/act',
  'cuaAccess/animationsAvailable',
  'cuaAccess/previewAvailable',
  'cuaAccess/sessionAppIcon',
  'userQuestions/holdTimeout',
  'goals/get',
  'mcpManager/probe',
  'mcpManager/restart',
  'pluginRecommendations/describe',
  'session/resumeQueue',
  'sessionAutoResume/decide',
  'sessionStatus/mark',
  'subagents/interruptByUser',
  'subagents/selectModelByUser',
]
const streamOnlyCalls = [
  'session/searchStream',
  'cuaAccess/sessionApps',
  'mcpManager/watch',
  'sessionAutoResume/watch',
  'sessionStatus/follow',
  'userQuestions/watchTimeout',
]

// RC.4 grants application and system-input access for a session or longer.
// Delegate this delivery to other owner clients without exposing the grant here.
function requiresLocalCuaConsent(frame: Record<string, unknown>): boolean {
  if (frame.event !== 'user-questions/request' || !isRecord(frame.request)) return false
  const questions = frame.request.questions
  return Array.isArray(questions) && questions.some(question => isRecord(question)
    && (question.id === 'cua-app-access' || question.id === 'cua-system-input'))
}

/** Fixed Typert Remote subset exposed to authenticated peers. */
export const HARNESS_REMOTE_ALLOWLIST = [
  ...unaryOnlyCalls,
  ...streamOnlyCalls,
  '$events',
  '$events/result',
  'agentPresets/list',
  'agentPresets/read',
  'agentPresets/select',
  'agentTeams/setEnabled',
  'commands/execute',
  'commands/list',
  'cotTranslation/limits',
  'cotTranslation/translate',
  'credentials/describe',
  'credentials/set',
  'credentials/unset',
  'directoryPicker/list',
  'directoryPicker/createDirectory',
  'desktopFiles/applications',
  'desktopFiles/canOpen',
  'deviceHub/list',
  'deviceHub/presence',
  'deviceHub/requestLogout',
  'dsBot/call',
  'dsBot/feed',
  'fileReferences/list',
  'goals/clear',
  'goals/complete',
  'goals/create',
  'goals/edit',
  'goals/pause',
  'goals/resume',
  'job/list',
  'job/follow',
  'job/kill',
  'llm/discoverModels',
  'llm/listConfigurableProviders',
  'llm/listProviders',
  'messageFeedback/delete',
  'messageFeedback/list',
  'messageFeedback/put',
  'models/catalog',
  'models/initializeDefaultModel',
  'pluginInventory/list',
  'pluginManager/listBundles',
  'pluginManager/listPlugins',
  'pluginManager/listVersions',
  'pluginManager/readBundleDetail',
  'pluginManager/setBundleEnabled',
  'pluginManager/setPluginEnabled',
  'pluginManager/updateBundle',
  'permissionPresets/catalog',
  'schedule/list',
  'schedule/catalog',
  'schedule/history',
  'schedule/create',
  'schedule/update',
  'schedule/delete',
  'schedule/deleteInactive',
  'schedule/deliveryLimits',
  'schedule/edit',
  'schedule/run',
  'fileUploads/upload',
  'session/attachment',
  'session/cancel',
  'session/canOpenWorkspacePath',
  'session/control',
  'session/create',
  'session/follow',
  'session/fork',
  'session/list',
  'session/events',
  'session/modelCatalog',
  'session/page',
  'session/prompt',
  'remoteAccess/follow',
  'session/projections',
  'session/initializeDefaultModel',
  'session/workspacePathApplications',
  'session/rename',
  'session/selectModel',
  'session/updateQueue',
  'sessionReferenceResolver/candidates',
  'settings/describe',
  'settings/mutate',
  'settings/replace',
  'settings/update',
  'skills/list',
  'subagents/interruptByParent',
  'subagents/interruptByUser',
  'subagents/list',
  'subagents/prompt',
  'userQuestions/answer',
  'userQuestions/attachWait',
  'claudeCodeMods/watchBand',
  'claudeCodeMods/pressBand',
  'speech/catalog',
  'speech/transcribe',
  'speech/follow',
  'speech/prepare',
  'speech/configure',
  'speech/cancelPreparation',
  'workspaceFiles/list',
  'workspaceFiles/stat',
  'workspaceFiles/read',
  'workspaceFiles/readBytes',
  'workspaceFiles/readAll',
  'workspaceFiles/readRelated',
  'workspaceFiles/search',
  'workspaceFiles/changes',
  'officeKit/render',
  'officeKit/generation',
  'officeToPdf/render',
  'officeToPdf/generation',
  'toolResults/watch',
  'workspace/archiveSession',
  'workspace/create',
  'workspace/delete',
  'workspace/follow',
  'workspace/insertBefore',
  'workspace/insertSessionBefore',
  'workspace/rename',
  'workspace/unarchiveSession',
  'workspace/initializeDefault',
  'workspace/pinSession',
  'workspace/unpinSession',
] as const

export type NativeWorkspaceResolver = (sessionId: string, signal: AbortSignal) => Promise<string | undefined>

/** One authorized (host, rootDir) binding of a Session, as resolved by DSH 0.4 `workspaceFiles.scopeOf`. */
export interface WorkspaceFileScopeRoot {
  readonly host: { readonly kind: 'local' } | { readonly kind: 'exec-host'; readonly id: string }
  readonly rootDir: string
}

/** The authorized Session scope other Host services use to address workspace files. */
export interface WorkspaceFileScopeLike {
  readonly roots: readonly WorkspaceFileScopeRoot[]
}

/** DSH 0.4 `workspaceFiles` service face needed to resolve a Session's execution host. */
export interface WorkspaceFileScopeService {
  scopeOf(sessionId: string, signal?: AbortSignal): Promise<WorkspaceFileScopeLike | undefined>
}

interface ResolvedWorkspaceRoot {
  readonly root: string
  readonly cwd: string
  /** Execution host identifier; absent for the local filesystem. */
  readonly hostId?: string
}

export const WORKSPACE_FILE_READ_ENDPOINTS = new Set([
  'workspaceFiles/read',
  'workspaceFiles/readBytes',
  'workspaceFiles/readAll',
  'workspaceFiles/readRelated',
  'workspaceFiles/stat',
])

const OFFICE_RENDER_ENDPOINTS = new Set([
  'officeToPdf/render',
  'officeKit/render',
])

/**
 * Endpoint aliases accepted by different Host generations. A call switches to
 * the alias only when the primary endpoint is reported as unavailable, so
 * business errors keep their original meaning.
 */
const COMPATIBLE_ENDPOINT_FALLBACKS: ReadonlyMap<string, string> = new Map([
  ['session/page', 'session/events'],
  ['session/modelCatalog', 'models/catalog'],
  ['models/catalog', 'session/modelCatalog'],
  ['session/workspacePathApplications', 'desktopFiles/applications'],
  ['desktopFiles/applications', 'session/workspacePathApplications'],
  ['officeKit/generation', 'officeToPdf/generation'],
  ['officeToPdf/generation', 'officeKit/generation'],
  ['officeKit/render', 'officeToPdf/render'],
  ['officeToPdf/render', 'officeKit/render'],
])

const MAX_READ_BYTES = 4 * 1024 * 1024

/**
 * Host-owned reminder service (`ctx.schedule`). The official package exposes
 * create() only to in-process callers; this bridge is the single place an
 * authenticated Remote client may reach it, and it validates the untrusted
 * request itself before delegating.
 */
export interface ScheduleCreateService {
  create(sessionId: string, request: ScheduleCreateRequest, signal?: AbortSignal): Promise<unknown>
}

/** Locale-independent "HH:mm" / "HH:mm:ss" / "HH:mm:ss.SSS". */
const LOCAL_TIME = /^\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?$/u

const localTimeSchema = z.object({
  time: z.string().regex(LOCAL_TIME, 'expected HH:mm or HH:mm:ss'),
  time_zone: z.string().min(1).max(64),
}).strict()

const nonBlank = (max: number) => z.string().max(max).refine(value => value.trim().length > 0, 'must not be blank')
const scheduleCreateArgsSchema = z.object({
  sessionId: nonBlank(128),
  title: nonBlank(120),
  prompt: nonBlank(20_000),
  after_seconds: z.number().int().positive().max(31_536_000).optional(),
  at: z.union([
    z.string().min(1).max(64),
    z.object({ date: nonBlank(32), time: nonBlank(32), time_zone: nonBlank(64) }).strict(),
  ]).optional(),
  every_seconds: z.number().int().min(60).max(31_536_000).optional(),
  daily: localTimeSchema.optional(),
  weekly: z.object({
    time: z.string().regex(LOCAL_TIME, 'expected HH:mm or HH:mm:ss'),
    time_zone: z.string().min(1).max(64),
    weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7)
      .refine(days => new Set(days).size === days.length, 'weekdays must be unique'),
  }).strict().optional(),
  cron: z.object({ expression: nonBlank(128), time_zone: z.string().min(1).max(64) }).strict().optional(),
}).strict()

export type ScheduleCreateRequest = Omit<z.infer<typeof scheduleCreateArgsSchema>, 'sessionId'>

/**
 * Refusals the reminder service publishes to clients. Anything else (fs errors,
 * storage faults, arbitrary thrown values) is reported as a generic failure so
 * internal detail never reaches the wire.
 */
const PUBLIC_SCHEDULE_ERRORS: Record<string, string> = {
  invalid_prompt: 'The reminder prompt was rejected.',
  invalid_selector: 'Exactly one reminder trigger is required.',
  invalid_rule: 'The reminder rule was rejected.',
  invalid_time_zone: 'The reminder time zone is not supported.',
  subagent_session: 'The target session is controlled by a delegated child.',
  session_not_found: 'The target session no longer exists.',
  schedule_limit: 'This session already has the maximum number of reminders.',
  schedule_ended: 'The reminder has already ended.',
  schedule_conflict: 'The reminder changed on the Host. Reload and retry.',
}

const allowedEndpoints = new Set<string>(HARNESS_REMOTE_ALLOWLIST)

export interface HarnessForwardedEventsObserver {
  onStreamOpened?(): void
  onFrame(frame: unknown): void
  onEventResult?(eventId: string, outcomeKind?: string): void
  onDsBotCall?(body: { endpoint: string; payload?: Record<string, unknown> | null }, botResult: unknown): void
  onStreamClosed?(): void
}

/** Host-side adapter from the encrypted peer channel to the official alpha Gateway carrier. */
export class HarnessRemoteBridge {
  compactHistoryEnabled = false
  filterHistoryTools = false
  private readonly lifetime = new AbortController()
  readonly workspaceDownloads = new WorkspaceDownloadPeer(
    (endpoint, args) => this.call({ endpoint: `workspaceFiles/${endpoint}`, payload: { args } }, true, { additional: false }),
    () => workspaceUploadMaxBytes(this.workspaceReadTransport?.mode?.(), this.workspaceReadTransport?.member?.(), this.workspaceReadTransport?.maxUploadBytes?.()),
    (office, args) => this.call({ endpoint: office + '/render', payload: { args: { ...args, priority: 'foreground' } } }, true, { additional: false }),
  )
  private readonly streams = new Map<string, ActiveRemoteStream>()
  private readonly transfers = new PeerTransferStore({
    label: 'Harness Remote',
    chunkBytes: HARNESS_API_TRANSFER_CHUNK_BYTES,
    maxBytes: MAX_HARNESS_API_TRANSFER_BYTES,
    maxActiveTransfers: MAX_ACTIVE_TRANSFERS,
    idleMs: TRANSFER_IDLE_MS,
    deleteOnFinalRead: false,
  })
  private readonly messageFiles = new MessageFileAttachments()
  private warnedMissingRemoteEvents = false

  private readonly terminalCarrier: TerminalCarrierCompat | undefined

  constructor(
    private readonly gateway: LocalTypertGateway,
    private readonly publish: PublishRemoteFrame,
    private readonly logger?: SafeLogger,
    private readonly harnessVersion?: string,
    private readonly terminal = new TerminalPolicy(() => false, "", new Map()),
    private readonly codexWorkspace?: CodexWorkspaceBridge,
    private readonly resolveWorkspaceRoot?: NativeWorkspaceResolver,
    private readonly schedule?: ScheduleCreateService,
    private readonly uploadAttachment?: (body: unknown) => Promise<unknown>,
    private readonly attachmentHostPath?: (ref: MessageFileAttachment) => string | undefined,
    private readonly forwardedEventsObserver?: HarnessForwardedEventsObserver,
    private readonly sessionListCache?: HostSessionListCache,
    private readonly turnDiff?: TurnDiffLifecycleObserver,
    private readonly workspaceReadTransport?: { mode?: () => string | undefined; member?: () => boolean; maxUploadBytes?: () => number | undefined },
    private readonly readArchivedSessionIds?: ReadArchivedSessionIds,
    private hive?: HiveHost,
    private readonly additionalAllowedEndpoints?: () => Pick<ReadonlySet<string>, 'has'>,
    private readonly remoteSettingsEntryId?: string,
    private readonly botAllowed?: () => boolean,
    /** Lazily reads DSH 0.4 `workspaceFiles`; absent on older Hosts or compositions without it. */
    private readonly resolveWorkspaceFileScopes?: () => WorkspaceFileScopeService | undefined,
  ) {
    this.terminalCarrier = usesDuplexTerminal(harnessVersion) ? new TerminalCarrierCompat(gateway) : undefined
  }

  onDispose(dispose: () => void): void {
    this.lifetime.signal.addEventListener('abort', dispose, { once: true })
  }

  setHive(next: HiveHost | undefined): void {
    if (this.hive === next) return
    const previous = this.hive
    this.hive = next
    for (const stream of this.streams.values()) if (stream.hive) stream.controller.abort('hive-disabled')
    previous?.disable()
  }

  async call(input: unknown, binaryWorkspaceRead = false, options?: { additional?: boolean }): Promise<TypertRpcResult> {
    let params = callSchema.parse(input) as HarnessRemoteCallParams
    if (params.archivedFilter !== undefined && params.endpoint !== 'session/list') {
      throw new RpcError('INVALID_MESSAGE', 'archivedFilter is only supported for session/list.')
    }
    if ((params.endpoint === 'remoteUploads/upload' || params.endpoint === 'remoteImages/upload') && this.uploadAttachment !== undefined) {
      const payload = z.object({ args: z.unknown() }).strict().parse(params.payload)
      return { ok: true, value: await this.uploadAttachment(payload.args) }
    }
    if (this.hive && params.endpoint === 'agentBackends/call') {
      this.lifetime.signal.throwIfAborted()
      return { ok: true, value: await this.hive.call(params.payload, this.logger) }
    }
    // Dispatch opt-ins through the official unary carrier only. No stream,
    // transfer, backend routing, endpoint fallback or async gap after checking
    // the current Host policy. Built-ins retain their own validators below.
    if (!binaryWorkspaceRead && options?.additional !== false && !allowedEndpoints.has(params.endpoint)
      && isAdditionalRemoteRpcEndpointAllowed(params.endpoint, this.additionalAllowedEndpoints?.())) {
      const args = parseStrictArgsEnvelope(params.payload, 'Invalid additional RPC arguments.')
      this.lifetime.signal.throwIfAborted()
      const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(DEFAULT_CALL_TIMEOUT_MS)])
      return this.gateway.dispatch(params.endpoint, { args }, signal)
    }
    this.assertAllowed(params.endpoint)
    if (streamOnlyCalls.includes(params.endpoint)) throw new RpcError('METHOD_NOT_ALLOWED', 'Use a stream for this endpoint.')
    if (params.endpoint === 'actionCards/act') await this.checkCardAction(params.payload)
    if (TERMINAL_STREAMS.has(params.endpoint)) throw new RpcError('METHOD_NOT_ALLOWED', 'Use a stream for this terminal endpoint.')
    if (params.endpoint === 'speech/follow') throw new RpcError('METHOD_NOT_ALLOWED', 'Use a stream for this speech endpoint.')
    if (params.endpoint === 'deviceHub/presence') throw new RpcError('METHOD_NOT_ALLOWED', 'Use a stream for this device endpoint.')
    if (params.endpoint === 'dsBot/feed') throw new RpcError('METHOD_NOT_ALLOWED', 'Use a stream for this DS Bot feed endpoint.')
    let validatedDsBotBody: { endpoint: string; payload: Record<string, unknown> | null } | undefined
    if (params.endpoint === 'dsBot/call') {
      const root = record(params.payload)
      const wrappedArgs = isRecord(root.args) ? root.args : undefined
      const botArgs = wrappedArgs ?? root
      const endpoint = typeof botArgs.endpoint === 'string' ? botArgs.endpoint : ''
      if (endpoint === 'dsh-update-install') {
        throw new RpcError('INVALID_MESSAGE', 'Host upgrades are not permitted over the remote channel.')
      }
      if (!BOT_REMOTE_OPERATION_SET.has(endpoint)) {
        throw new RpcError('INVALID_MESSAGE', 'The DS-Bot operation is invalid for the remote channel.')
      }
      if (botArgs.payload !== undefined && botArgs.payload !== null && !isRecord(botArgs.payload)) {
        throw new RpcError('INVALID_MESSAGE', 'The DS-Bot payload is invalid for the remote channel.')
      }
      const sanitizedBody = sanitizeBotRequestBody({
        endpoint,
        payload: isRecord(botArgs.payload) ? botArgs.payload : null,
      })
      const nextBotArgs = { endpoint: sanitizedBody.endpoint, payload: sanitizedBody.payload ?? null }
      validatedDsBotBody = nextBotArgs
      params = {
        ...params,
        payload: wrappedArgs !== undefined ? { args: nextBotArgs } : nextBotArgs,
      }
    }
    if (['settings/update', 'settings/replace', 'settings/mutate'].includes(params.endpoint)) {
      const args = parseStrictArgsEnvelope(params.payload, 'Invalid settings mutation request.')
      if (Object.hasOwn(args, 'request') || Object.hasOwn(args, '_request')) {
        throw new RpcError('INVALID_MESSAGE', 'Invalid settings mutation request.')
      }
      if (typeof args.ns !== 'string' || args.ns.length === 0) {
        throw new RpcError('INVALID_MESSAGE', 'Invalid settings mutation request.')
      }
      // Settings writes are keyed by the profile entry id, which may have
      // been renamed independently of the package or bundle name.
      if (args.ns === this.remoteSettingsEntryId || args.ns === 'ds-harness-remote' || args.ns === 'dsh-remote' || args.ns === 'ds-remote') {
        throw new RpcError('PERMISSION_DENIED', 'Remote access settings can only be changed locally on the Host.')
      }
      params = { ...params, payload: { args } }
    }
    let clientHostId: string | undefined
    if (params.endpoint.startsWith('workspaceFiles/') && params.endpoint !== 'workspaceFiles/search') {
      const located = workspaceFilePayload(params.endpoint, params.payload)
      params = { ...params, payload: located.payload }
      clientHostId = located.hostId
    }
    await this.checkPluginManagement(params.endpoint, params.payload)
    const reservation = params.endpoint.startsWith('terminal/') ? this.terminal.check(params.endpoint, params.payload) : undefined
    let codexResult: TypertRpcResult | undefined
    if (this.codexWorkspace !== undefined) {
      try {
        codexResult = await this.codexWorkspace.call(params.endpoint, params.payload, AbortSignal.timeout(60_000))
        if (codexResult !== undefined) this.completeWorkspaceResponseGuard(params, codexResult)?.()
      } catch (error) {
        // Release failed allocations only after their process cleanup succeeds.
        if (reservation !== undefined) {
          this.terminal.result(params.endpoint, params.payload, { ok: false, error: { code: error instanceof RpcError ? error.code : 'FAILED', message: '', details: {} } }, reservation)
        }
        throw error
      }
    }
    if (codexResult !== undefined) return reservation === undefined ? codexResult : this.terminal.result(params.endpoint, params.payload, codexResult, reservation)
    if (params.endpoint === 'schedule/create') {
      return this.createSchedule(params.payload)
    }
    if (params.endpoint === 'session/canOpenWorkspacePath' || params.endpoint === 'desktopFiles/canOpen') {
      return { ok: true, value: true }
    }
    if (params.endpoint === 'directoryPicker/createDirectory') {
      const args = parseStrictArgsEnvelope(params.payload, 'Invalid parent path or folder name.')
      const keys = Reflect.ownKeys(args)
      if (keys.length !== 2 || !Object.hasOwn(args, 'path') || !Object.hasOwn(args, 'name')) {
        throw new RpcError('INVALID_MESSAGE', 'Invalid parent path or folder name.')
      }
      return { ok: true, value: await createHostChildDirectory(args.path, args.name) }
    }
    if (params.endpoint === 'workspace/create') {
      const request = parseStrictRequestEnvelope(params.payload, 'Invalid workspace creation request.')
      params = { ...params, payload: { args: { request } } }
      const folder = typeof request.path === 'string' ? request.path : ''
      await ensureHostWorkspaceDirectory(folder)
    }
    if (params.endpoint === 'session/create') {
      const request = parseStrictRequestEnvelope(params.payload, 'Invalid session creation request.')
      params = { ...params, payload: { args: { request } } }
      const workspaceId = typeof request.workspaceId === 'string' ? request.workspaceId.trim() : ''
      const hasRawCwd = request.cwd !== undefined && request.cwd !== null
      const rawCwd = typeof request.cwd === 'string' ? request.cwd : undefined
      const hasWorkspaceId = workspaceId.length > 0
      const hasCwd = rawCwd !== undefined && rawCwd.trim().length > 0
      if (!hasWorkspaceId && !hasCwd) {
        throw new RpcError('INVALID_MESSAGE', 'A workspaceId or explicit workspace cwd is required to create a session.')
      }
      if (hasRawCwd) {
        await assertAllowedWorkspacePath(rawCwd)
      }
    }
    const startedAt = performance.now()
    const timeoutMs = params.endpoint === 'speech/transcribe'
      ? SPEECH_TRANSCRIBE_TIMEOUT_MS
      : params.endpoint === 'commands/execute'
        ? COMMAND_EXECUTE_TIMEOUT_MS
        : DEFAULT_CALL_TIMEOUT_MS
    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
    }, timeoutMs)
    timer.unref?.()
    const signal = AbortSignal.any([this.lifetime.signal, controller.signal])
    const invalidatesSessionList = SESSION_LIST_INVALIDATING_ENDPOINTS.has(params.endpoint)
    let dispatchedInvalidatingCall = false
    let promptSessionId: string | undefined
    let workspaceHostId: string | undefined
    try {
      let nativePayload = normalizeWorkspaceRequestPayload(params.endpoint, params.payload, this.harnessVersion)
      nativePayload = await normalizeSessionAttachmentPayload(params.endpoint, nativePayload, this.harnessVersion, this.gateway, signal)
      if (params.endpoint === 'workspaceFiles/changes') {
        nativePayload = normalizeWorkspaceChangesPayload(params.endpoint, nativePayload, this.harnessVersion)
      }
      if (params.endpoint === 'workspaceFiles/search') {
        const search = workspaceSearchPayloadSchema.parse(nativePayload)
        const searchHostId = search.args.location?.hostId
        const workspace = await this.resolveWorkspaceRootForSession(search.args.workspaceFileScopeId, signal, searchHostId)
        if (!workspace) {
          throw workspaceFileFailure('WORKSPACE_UNAVAILABLE', 'The workspace is unavailable.', 'authority-unavailable')
        }
        const { location, ...args } = search.args
        const directory = location === undefined ? '.' : await this.verifyWorkspacePathForTarget(
          workspace, location.path, params.endpoint, false, false,
        )
        const located = hasWorkspaceLocation(this.harnessVersion)
        if (!located && directory !== '.') {
          throw new RpcError('FEATURE_NOT_SUPPORTED', 'Directory-scoped search requires WorkspaceLocation.')
        }
        nativePayload = { args: located ? { ...args, path: resolveWorkspaceTargetPath(workspace, directory) } : args }
        workspaceHostId = workspace.hostId
      } else if ((WORKSPACE_FILE_READ_ENDPOINTS.has(params.endpoint) || OFFICE_RENDER_ENDPOINTS.has(params.endpoint))
        && isMessageFilePath(typertArgsEnvelope(record(nativePayload)).path)) {
        if (clientHostId !== undefined) {
          throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested execution host is not authorized for this session.', 'outside-root')
        }
        nativePayload = await this.resolveMessageFilePayload(nativePayload, params.endpoint, signal)
      } else if (this.hasWorkspaceFileAuthority
        && (WORKSPACE_FILE_READ_ENDPOINTS.has(params.endpoint) || OFFICE_RENDER_ENDPOINTS.has(params.endpoint)
          || params.endpoint === 'workspaceFiles/list' || params.endpoint === 'workspaceFiles/changes')) {
        const verified = await this.assertNativeWorkspaceFileCall(params.endpoint, nativePayload, signal, clientHostId)
        nativePayload = verified.payload
        workspaceHostId = verified.hostId
      }
      // A client-claimed execution host is usable only after a branch above
      // matched it against the Session scope. Never drop or forward an
      // unverified claim.
      if (clientHostId !== undefined && workspaceHostId === undefined) {
        throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested execution host is not authorized for this session.', 'outside-root')
      }
      if (params.endpoint === 'session/prompt') {
        promptSessionId = extractSessionIdFromGatewayPayload(nativePayload)
        if (promptSessionId !== undefined && this.turnDiff !== undefined) {
          await raceTurnStarting(this.turnDiff, promptSessionId)
        }
      }
      if (invalidatesSessionList) {
        this.sessionListCache?.invalidate(params.endpoint === 'workspace/delete' ? { clearWorkspaceRoots: true } : undefined)
        dispatchedInvalidatingCall = true
      }
      const effectiveArchivedFilter = params.endpoint === 'session/list'
        ? (params.archivedFilter ?? 'all')
        : undefined
      let sessionListLookup: SessionListLookupResult | undefined
      let nativeResult = params.endpoint === 'commands/execute'
        ? await dispatchCommandForHost(this.gateway, params.payload, signal, this.harnessVersion)
        : this.terminalCarrier !== undefined && (params.endpoint === 'terminal/write' || params.endpoint === 'terminal/resize')
          ? await this.terminalCarrier.call(params.endpoint, nativePayload, signal)
          : params.endpoint === 'session/list' && this.sessionListCache !== undefined && isDefaultSessionListPayload(nativePayload)
            ? (sessionListLookup = await this.sessionListCache.get(nativePayload, signal, effectiveArchivedFilter)).result
            : await this.dispatchWithEndpointFallback(params.endpoint, nativePayload, signal, workspaceHostId)
      if (promptSessionId !== undefined && !nativeResult.ok) {
        this.turnDiff?.onTurnEnded(promptSessionId, 'failed')
      }
      if ((params.endpoint === 'models/catalog' || params.endpoint === 'session/modelCatalog') && nativeResult.ok) {
        nativeResult = { ...nativeResult, value: filterHarnessModelCatalog(nativeResult.value) }
      }
      if (validatedDsBotBody !== undefined && nativeResult.ok) {
        nativeResult = {
          ...nativeResult,
          value: sanitizeBotResponseJson(validatedDsBotBody.endpoint, nativeResult.value),
        }
      }
      if ((params.endpoint === 'session/page' || params.endpoint === 'session/events') && nativeResult.ok) {
        const sessionId = journalSessionId(nativePayload)
        if (sessionId !== undefined) this.messageFiles.observe(sessionId, nativeResult.value)
      }
      if (params.endpoint === '$events/result' && nativeResult.ok && this.forwardedEventsObserver?.onEventResult !== undefined) {
        const args = typertArgsEnvelope(record(params.payload))
        const eventId = typeof args.eventId === 'string' && args.eventId.length > 0 ? args.eventId : undefined
        const outcomeKind = isRecord(args.outcome) && typeof args.outcome.kind === 'string' ? args.outcome.kind : undefined
        if (eventId !== undefined) {
          try {
            this.forwardedEventsObserver.onEventResult(eventId, outcomeKind)
          } catch {
            // Read-only event observation must never disrupt RPC settlement.
          }
        }
      }
      if (validatedDsBotBody !== undefined && nativeResult.ok && isRecord(nativeResult.value) && this.forwardedEventsObserver?.onDsBotCall !== undefined) {
        try {
          this.forwardedEventsObserver.onDsBotCall(validatedDsBotBody, nativeResult.value)
        } catch {
          // Read-only event observation must never disrupt RPC settlement.
        }
      }
      const result = params.endpoint === 'directoryPicker/list' && needsDirectoryFallback(nativeResult)
        ? await this.directoryList(params.payload, signal)
        : filterRemotePluginInventory(params.endpoint, nativeResult)
      const durationMs = Math.round(performance.now() - startedAt)
      this.logger?.debug('harness remote call ok', {
        endpoint: params.endpoint,
        durationMs,
      })
      // The native 0.2.x workspace APIs return binary payloads as Uint8Array.
      // Remote calls cross a JSON-only encrypted frame, so keep the wire
      // contract stable by converting only the two bounded preview responses
      // to canonical base64. (Codex/ACP workspace bridges already return the
      // wire shape and are left unchanged.)
      if (params.endpoint === 'directoryPicker/list' && result.ok && isRecord(result.value)) {
        return { ...result, value: { ...result.value, canCreateDirectory: true } }
      }
      const archivedSessionIds = params.endpoint === 'session/list' && sessionListLookup === undefined
        ? readArchivedSessionIdsSafe(this.readArchivedSessionIds)
        : undefined
      const filteredResult = sessionListLookup !== undefined
        ? result
        : filterSessionListProjections(
            params.endpoint,
            result,
            params.endpoint === 'session/list'
              ? { archivedSessionIds, archivedFilter: effectiveArchivedFilter }
              : undefined,
          )
      if (params.endpoint === 'session/list') {
        const cache = sessionListLookup?.cache ?? 'miss'
        const logFields = {
          durationMs,
          scanDurationMs: sessionListLookup?.scanDurationMs ?? durationMs,
          cache,
          scannedCount: sessionListLookup?.scannedCount ?? countSessionListRows(result),
          returnedCount: sessionListLookup?.returnedCount ?? countSessionListRows(filteredResult),
          ok: filteredResult.ok,
        }
        this.logger?.debug('harness session/list completed', logFields)
      }

      const wireResult = normalizeWorkspaceBinaryResult(params.endpoint,
        this.compactHistoryEnabled && ['session/page', 'session/events', 'session/history', 'subagent/history'].includes(params.endpoint)
          ? compactHistory(filteredResult, this.filterHistoryTools && params.endpoint !== 'session/events') : filteredResult, binaryWorkspaceRead)
      this.completeWorkspaceResponseGuard({ ...params, payload: nativePayload }, wireResult)?.()
      return reservation === undefined ? wireResult : this.terminal.result(params.endpoint, params.payload, wireResult, reservation)
    } catch (error) {
      if (promptSessionId !== undefined) {
        this.turnDiff?.onTurnEnded(promptSessionId, 'failed')
      }
      if (reservation !== undefined) this.terminal.result(params.endpoint, params.payload, { ok: false, error: { code: 'FAILED', message: '', details: {} } }, reservation)
      if (params.endpoint === 'directoryPicker/list' && !(error instanceof RpcError)) {
        const result = await this.directoryList(params.payload, signal)
        this.logger?.debug('harness remote call ok', {
          endpoint: params.endpoint,
          durationMs: Math.round(performance.now() - startedAt),
          fallback: 'directory-browser',
        })
        return result
      }
      const reason = workspaceFileFailureReason(error)
      this.logger?.warn('harness remote call failed', {
        endpoint: params.endpoint,
        durationMs: Math.round(performance.now() - startedAt),
        code: this.gateway.failure(error).code,
        ...(reason === undefined ? {} : { reason }),
      })
      throw error
    } finally {
      if (dispatchedInvalidatingCall) {
        this.sessionListCache?.invalidate(params.endpoint === 'workspace/delete' ? { clearWorkspaceRoots: true } : undefined)
      }
      clearTimeout(timer)
    }
  }

  private async dispatchWithEndpointFallback(
    endpoint: string,
    nativePayload: unknown,
    signal: AbortSignal,
    workspaceHostId?: string,
  ): Promise<TypertRpcResult> {
    if (hasWorkspaceLocation(this.harnessVersion)) {
      if (endpoint === 'session/search') return collectSessionSearch(this.gateway, nativePayload, signal)
      if (endpoint.startsWith('workspaceFiles/')) nativePayload = locatedFilePayload(nativePayload, workspaceHostId)
    }
    if (endpoint === 'session/initializeDefaultModel' || endpoint === 'models/initializeDefaultModel') {
      // Select the native endpoint before invoking the mutation. Any failure is final.
      const nativeEndpoint = hasModelsNamespace(this.harnessVersion)
        ? 'models/initializeDefaultModel'
        : 'session/initializeDefaultModel'
      return this.gateway.dispatch(nativeEndpoint, nativePayload, signal)
    }
    if (endpoint === 'session/page' && sessionPageEndpoint(this.harnessVersion) === 'session/events') {
      return this.gateway.dispatch('session/events', nativePayload, signal)
    }
    const fallbackEndpoint = COMPATIBLE_ENDPOINT_FALLBACKS.get(endpoint)
    if (fallbackEndpoint === undefined) {
      return this.gateway.dispatch(endpoint, nativePayload, signal)
    }

    let primaryResult: TypertRpcResult | undefined
    let primaryError: unknown
    try {
      primaryResult = await this.gateway.dispatch(endpoint, nativePayload, signal)
      if (signal.aborted || primaryResult.ok || primaryResult.error.code !== 'gateway/invocation-unavailable') {
        return primaryResult
      }
    } catch (error) {
      if (signal.aborted || this.gateway.failure(error).code !== 'gateway/invocation-unavailable') {
        throw error
      }
      primaryError = error
    }

    try {
      const fallbackResult = await this.gateway.dispatch(fallbackEndpoint, nativePayload, signal)
      if (!fallbackResult.ok && fallbackResult.error.code === 'gateway/invocation-unavailable') {
        if (primaryResult !== undefined) return primaryResult
        throw primaryError
      }
      return fallbackResult
    } catch (error) {
      if (this.gateway.failure(error).code === 'gateway/invocation-unavailable') {
        if (primaryResult !== undefined) return primaryResult
        throw primaryError
      }
      throw error
    }
  }

  /** Validate one untrusted create request, then delegate to the Host schedule service. */
  private async createSchedule(payload: unknown): Promise<TypertRpcResult> {
    if (this.schedule === undefined) {
      return {
        ok: false,
        error: { code: 'FEATURE_NOT_SUPPORTED', message: 'This Host does not expose the schedule service.', details: {} },
      }
    }
    const args = parseStrictRequestEnvelope(payload, 'Invalid reminder request.')
    const selectors = ['after_seconds', 'at', 'every_seconds', 'daily', 'weekly', 'cron'].filter(key => args[key] !== undefined)
    if (selectors.length !== 1) {
      return {
        ok: false,
        error: { code: 'invalid_selector', message: 'Exactly one reminder selector is required.', details: {} },
      }
    }
    const parsed = scheduleCreateArgsSchema.safeParse(args)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      return {
        ok: false,
        error: {
          code: 'invalid_rule',
          message: issue === undefined ? 'The reminder request is invalid.' : `${issue.path.join('.') || 'request'}: ${issue.message}`,
          details: {},
        },
      }
    }
    const { sessionId, ...request } = parsed.data
    try {
      // The service is expected to honour the signal; the timeout bounds how long
      // a stuck create can hold the bridge open, not the provider's own work.
      const record = await this.schedule.create(sessionId, request, AbortSignal.timeout(60_000))
      return { ok: true, value: record }
    } catch (error) {
      const published = isRecord(error) && typeof error.code === 'string' ? PUBLIC_SCHEDULE_ERRORS[error.code] : undefined
      if (published === undefined) {
        return {
          ok: false,
          error: { code: 'FAILED', message: 'The Host could not create the reminder.', details: {} },
        }
      }
      const code = (error as { code: string }).code
      return { ok: false, error: { code, message: published, details: {} } }
    }
  }

  private async directoryList(payload: unknown, signal: AbortSignal): Promise<TypertRpcResult> {
    const args = parseStrictArgsEnvelope(payload, 'Invalid directory listing request.')
    const parsed = directoryListSchema.safeParse(args)
    if (!parsed.success) {
      throw new RpcError('INVALID_MESSAGE', 'Invalid directory listing request.')
    }
    return { ok: true, value: { ...await listRemoteDirectory(parsed.data.path, signal), canCreateDirectory: true } }
  }

  openTransfer(input: unknown): { opened: true; transferId: string } {
    return this.transfers.open(transferOpenSchema.parse(input) as HarnessApiTransferOpenParams)
  }

  appendTransfer(input: unknown): { accepted: true; transferId: string; index: number } {
    return this.transfers.append(transferChunkSchema.parse(input) as HarnessApiTransferChunkParams)
  }

  async commitTransfer(input: unknown): Promise<HarnessApiTransferCommitResult> {
    const params = transferIdSchema.parse(input)
    const request = this.transfers.takeIncomingRequest(params.transferId, raw => callSchema.parse(raw))
    const response = await this.call(request, false, { additional: false })
    return this.transfers.encodeResponse(params.transferId, response, this.completeWorkspaceResponseGuard(request, response))
  }

  private completeWorkspaceResponseGuard(request: HarnessRemoteCallParams, response: TypertRpcResult): (() => void) | undefined {
    const office = OFFICE_RENDER_ENDPOINTS.has(request.endpoint)
    const readAll = request.endpoint === 'workspaceFiles/readAll'
    const args = typertArgsEnvelope(record(request.payload))
    if (!office && !readAll && (request.endpoint !== 'workspaceFiles/readBytes' || !isCompleteWorkspaceRead(args))) return
    // Before Harness 0.2.2, a path-based readBytes call without an explicit
    // range is rewritten into a bounded 4 MiB window, so its total file size
    // must not be treated as a complete-read quota check.
    if (request.endpoint === 'workspaceFiles/readBytes' && !isDshV022OrNewer(this.harnessVersion)
      && this.resolveWorkspaceRoot !== undefined && !this.codexWorkspace?.isCodeXScope(args.workspaceFileScopeId)) return
    if (!response.ok || !isJsonRecord(response.value)) return
    let dataBytes: number
    if (readAll) {
      const { text } = response.value
      if (typeof text !== 'string') return
      dataBytes = Buffer.byteLength(text, 'utf8')
    } else {
      const { data } = response.value
      if (typeof data !== 'string' && !isBinary(data)) return
      dataBytes = typeof data === 'string' ? Buffer.byteLength(data, 'base64') : data.byteLength
    }
    const reportedBytes = typeof response.value.bytes === 'number' && Number.isSafeInteger(response.value.bytes) && response.value.bytes >= 0
      ? response.value.bytes : 0
    const bytes = Math.max(dataBytes, reportedBytes)
    return () => this.assertCompleteWorkspaceReadSize(bytes, office, readAll)
  }

  private assertCompleteWorkspaceReadSize(bytes: number, office = false, readAll = false): void {
    const mode = this.workspaceReadTransport?.mode?.()
    const member = this.workspaceReadTransport?.member?.()
    const networkLimit = workspaceUploadMaxBytes(mode, member, this.workspaceReadTransport?.maxUploadBytes?.())
    const limit = office
      ? networkLimit
      : readAll ? Math.min(MAX_READ_BYTES, networkLimit) : Math.min(MAX_COMPLETE_WORKSPACE_READ_BYTES, networkLimit)
    if (bytes > limit) {
      throw workspaceFileFailure('WORKSPACE_TOO_LARGE', 'The requested workspace file is too large.', 'too-large')
    }
  }

  supportsBinaryWorkspaceRead(): boolean {
    return isDshV022OrNewer(this.harnessVersion)
  }

  async openBinaryWorkspaceRead(input: unknown) {
    if (!this.supportsBinaryWorkspaceRead()) throw new RpcError('FEATURE_NOT_SUPPORTED', 'Binary workspace reads are unavailable.')
    const { payload } = z.object({ payload: z.object({ args: z.record(z.string(), z.unknown()) }).strict() }).strict().parse(input)
    if (!isCompleteWorkspaceRead(payload.args)) throw new RpcError('INVALID_MESSAGE', 'A complete workspace file read is required.')
    const response = await this.call({ endpoint: 'workspaceFiles/readBytes', payload }, true, { additional: false })
    if (!response.ok) return { kind: 'inline' as const, response }
    if (!isJsonRecord(response.value)) throw new RpcError('INVALID_MESSAGE', 'Invalid workspace binary result.')
    const { data, ...metadata } = response.value
    const bytes = typeof data === 'string' ? Buffer.from(data, 'base64') : data
    if (!isBinary(bytes)) throw new RpcError('INVALID_MESSAGE', 'Workspace binary result is missing bytes.')
    const validate = () => this.assertCompleteWorkspaceReadSize(bytes.byteLength)
    validate()
    if (bytes.byteLength === 0) {
      return { kind: 'inline' as const, response: { ok: true as const, value: { ...metadata, data: '' } } }
    }
    return { ...this.transfers.storeResponse(randomUUID(), bytes, true, validate), metadata }
  }

  readBinaryWorkspaceChunk(input: unknown) {
    return { kind: 'workspace.binary.chunk', ...this.transfers.readBytes(transferReadSchema.parse(input), true) }
  }

  readTransfer(input: unknown): HarnessApiTransferReadResult {
    return this.transfers.read(transferReadSchema.parse(input) as HarnessApiTransferReadParams)
  }

  closeTransfer(input: unknown): { closed: boolean; transferId: string } {
    const params = transferIdSchema.parse(input)
    return { closed: this.transfers.close(params.transferId), transferId: params.transferId }
  }

  async openStream(input: unknown): Promise<{ opened: true; streamId: string }> {
    const params = streamOpenSchema.parse(input) as HarnessRemoteStreamOpenParams
    const hive = params.endpoint === 'agentBackends/watch' ? this.hive : undefined
    if (!hive) this.assertAllowed(params.endpoint)
    if (unaryOnlyCalls.includes(params.endpoint) || MOVED_UNARY_ENDPOINTS.has(params.endpoint)) throw new RpcError('METHOD_NOT_ALLOWED', 'This endpoint is not a stream.')
    if (params.endpoint === 'directoryPicker/createDirectory') throw new RpcError('METHOD_NOT_ALLOWED', 'Folder creation is not a stream.')
    if (params.endpoint === 'workspace/create' || params.endpoint === 'session/create' || params.endpoint === 'schedule/create') {
      throw new RpcError('METHOD_NOT_ALLOWED', 'Creation endpoints are not streams.')
    }
    if (params.endpoint.startsWith('pluginManager/')) throw new RpcError('METHOD_NOT_ALLOWED', 'Plugin management endpoints are not streams.')
    if (params.endpoint === 'agentTeams/setEnabled') throw new RpcError('METHOD_NOT_ALLOWED', 'Agent team configuration endpoints are not streams.')
    if (params.endpoint.startsWith('cotTranslation/')) throw new RpcError('METHOD_NOT_ALLOWED', 'Translation endpoints are not streams.')
    if (params.endpoint.startsWith('settings/')) throw new RpcError('METHOD_NOT_ALLOWED', 'Settings endpoints are not streams.')
    if (params.endpoint === 'workspaceFiles/search') throw new RpcError('METHOD_NOT_ALLOWED', 'Workspace search is not a stream.')
    if (TERMINAL_CALLS.has(params.endpoint)) throw new RpcError('METHOD_NOT_ALLOWED', 'This terminal endpoint is not a stream.')
    if (params.endpoint.startsWith('speech/') && params.endpoint !== 'speech/follow') {
      throw new RpcError('METHOD_NOT_ALLOWED', 'This speech endpoint is not a stream.')
    }
    if (params.endpoint === 'dsBot/call') {
      throw new RpcError('METHOD_NOT_ALLOWED', 'This DS Bot endpoint is not a stream.')
    }
    if (params.endpoint.startsWith('deviceHub/') && params.endpoint !== 'deviceHub/presence') {
      throw new RpcError('METHOD_NOT_ALLOWED', 'This device endpoint is not a stream.')
    }
    const terminalCheck = TERMINAL_STREAMS.has(params.endpoint)
      ? this.terminal.check(params.endpoint, params.payload)
      : undefined
    if (this.streams.has(params.streamId)) throw new RpcError('REQUEST_CONFLICT', 'The Harness Remote stream is already open.')
    if (this.streams.size >= MAX_ACTIVE_STREAMS) {
      throw new RpcError('RATE_LIMITED', 'Too many Harness Remote streams are open.', undefined, true)
    }
    this.lifetime.signal.throwIfAborted()
    const controller = new AbortController()
    const signal = AbortSignal.any([this.lifetime.signal, controller.signal])
    this.streams.set(params.streamId, { controller, hive: hive !== undefined })
    let source: AsyncIterable<unknown>
    try {
      const locatedPayload = workspaceFilePayload(params.endpoint, params.payload)
      const localPayload = locatedPayload.payload
      let workspaceHostId = locatedPayload.hostId
      let payload = normalizeWorkspaceChangesPayload(params.endpoint, localPayload, this.harnessVersion)
      const messageFileWatch = params.endpoint === 'workspaceFiles/changes' && isMessageFilePath(typertArgsEnvelope(record(payload)).path)
      if (messageFileWatch) {
        // Message attachments resolve to Host-local absolute paths. Never
        // forward a Client-claimed execution host with them.
        if (locatedPayload.hostId !== undefined) {
          throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested execution host is not authorized for this session.', 'outside-root')
        }
        workspaceHostId = undefined
        payload = await this.resolveMessageFilePayload(payload, params.endpoint, signal)
      }
      const virtualSource = hive?.pairedWatch(params.payload, signal, this.logger, this.workspaceReadTransport?.mode, params.transferFrames) ?? await this.codexWorkspace?.open(params.endpoint, localPayload, signal)
      let validatedHostId = false
      if (virtualSource === undefined && params.endpoint === 'workspaceFiles/changes' && !messageFileWatch
        && this.hasWorkspaceFileAuthority) {
        const verified = await this.assertNativeWorkspaceFileCall(params.endpoint, payload, signal, locatedPayload.hostId)
        payload = verified.payload
        workspaceHostId = verified.hostId
        validatedHostId = true
      }
      if (locatedPayload.hostId !== undefined && !messageFileWatch && !validatedHostId) {
        throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested execution host is not authorized for this session.', 'outside-root')
      }
      signal.throwIfAborted()
      if (!virtualSource && params.endpoint === 'workspaceFiles/changes' && hasWorkspaceLocation(this.harnessVersion)) {
        payload = locatedFilePayload(payload, workspaceHostId)
      }
      source = virtualSource ?? await (params.endpoint === 'terminal/follow' && this.terminalCarrier !== undefined
          ? this.terminalCarrier.open(params.payload, signal, terminalCheck?.readOnly === true)
          : this.gateway.open(params.endpoint, payload, signal))
      if (virtualSource === undefined && params.endpoint === 'terminal/follow'
        && terminalCheck?.readOnly === true && this.terminalCarrier === undefined) {
        source = this.readOnlyTerminalFrames(source)
      }
      signal.throwIfAborted()
    } catch (error) {
      const cancelled = signal.aborted
      this.streams.delete(params.streamId)
      controller.abort()
      // An optional startup recovery watch may be absent on a stock Host.
      // Preserve only the exact Gateway absence that Go treats as unsupported.
      if (!cancelled && params.endpoint === 'sessionAutoResume/watch') {
        const failure = this.gateway.failure(error)
        if (failure.code === 'gateway/invocation-unavailable' && failure.details.endpoint === params.endpoint) {
          throw new RpcError(failure.code, 'Session recovery watch is not available on this Host.', { endpoint: params.endpoint })
        }
      }
      throw error
    }
    if (params.endpoint === 'dsBot/feed' && this.botAllowed) source = this.authorizedBotFeed(source)
    if (params.endpoint === '$events') source = this.remoteEventsWithFallback(source, signal)
    if (params.endpoint === 'terminal/watch') source = this.terminal.watch(params.payload, source)
    const historyFollow = params.endpoint === 'session/follow'
    const sessionId = historyFollow ? journalSessionId(params.payload) : undefined
    void this.pump(
      params.streamId,
      source,
      signal,
      historyFollow,
      params.transferFrames,
      params.endpoint === '$events',
      sessionId,
    )
    return { opened: true, streamId: params.streamId }
  }

  private async *readOnlyTerminalFrames(source: AsyncIterable<unknown>): AsyncGenerator<unknown> {
    for await (const value of source) {
      if (isRecord(value) && (value.type === 'snapshot' || value.type === 'state') && isRecord(value.info)) {
        const { controllerId: _controllerId, ...info } = value.info
        yield { ...value, writable: false, info }
      } else {
        yield value
      }
    }
  }

  private async *remoteEventsWithFallback(source: AsyncIterable<unknown>, signal: AbortSignal): AsyncGenerator<unknown> {
    const iterator = source[Symbol.asyncIterator]()
    let first: IteratorResult<unknown>
    try {
      first = await iterator.next()
    } catch (error) {
      if (!await this.canUseIdleRemoteEvents(error, signal)) throw error
      yield { type: 'ready', clientId: randomUUID(), host: { home: homedir() } }
      await new Promise<void>(resolve => {
        if (signal.aborted) { resolve(); return }
        signal.addEventListener('abort', () => resolve(), { once: true })
      })
      return
    }
    try {
      for (let item = first; !item.done; item = await iterator.next()) yield item.value
    } finally {
      await iterator.return?.()
    }
  }

  private async canUseIdleRemoteEvents(error: unknown, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted || this.gateway.failure(error).code !== 'gateway/service-unavailable') return false
    // Do not report a connected generation when the Host Session API is absent.
    const sessions = this.sessionListCache !== undefined
      ? await this.sessionListCache.get({ args: { _request: {} } }, signal).then(entry => entry.result, () => undefined)
      : await this.gateway.dispatch('session/list', { args: { _request: {} } }, signal).catch(() => undefined)
    if (sessions?.ok !== true) {
      this.warnMissingRemoteEvents(sessions?.ok === false && sessions.error.code === 'gateway/invocation-unavailable'
        ? 'Host Remote API is incomplete. Install @deepseek-ai/dsh-api-remotes and its Host API packages.'
        : 'Cannot verify the Host Session API. Remote events cannot start.')
      return false
    }
    this.warnMissingRemoteEvents('Host Remote events are unavailable. Install @deepseek-ai/dsh-api-remotes and its Host API packages. Event updates are disabled.')
    return true
  }

  private warnMissingRemoteEvents(message: string): void {
    if (this.warnedMissingRemoteEvents) return
    this.warnedMissingRemoteEvents = true
    this.logger?.warn(message)
  }

  closeStream(input: unknown): { closed: boolean; streamId: string } {
    const params = streamCloseSchema.parse(input)
    const active = this.streams.get(params.streamId)
    if (active !== undefined) {
      this.streams.delete(params.streamId)
      active.controller.abort('client-closed')
    }
    return { closed: active !== undefined, streamId: params.streamId }
  }

  async closeAll(reason: HarnessRemoteStreamClosedData['reason'] = 'peer-disconnected'): Promise<void> {
    if (!this.lifetime.signal.aborted) this.lifetime.abort(reason)
    const streams = [...this.streams.entries()]
    this.streams.clear()
    this.transfers.clear()
    this.workspaceDownloads.closeAll()
    this.messageFiles.clear()
    this.hive?.close()
    for (const [, stream] of streams) stream.controller.abort(reason)
    await Promise.all([this.gateway.dispose?.(), this.codexWorkspace?.closeAll()])
  }

  // Only the current Host proposal can identify the target. Never substitute
  // a direct plugin mutation for Core's decision and durable receipt.
  private async checkCardAction(payload: unknown): Promise<void> {
    const parsed = cardActionSchema.safeParse(payload)
    if (!parsed.success) throw new RpcError('INVALID_MESSAGE', 'Invalid official recommendation action.')
    const { agentId, cardId, verb } = parsed.data.args
    const snapshot = await this.gateway.dispatch('session/projections', {
      args: { request: { sessionId: agentId } },
    }, AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(60_000)]))
    const view = snapshot.ok && isRecord(snapshot.value) ? snapshot.value : undefined
    const cards = isRecord(view?.values) ? view.values.actionCards : undefined
    const proposals = isRecord(cards) ? cards.proposals : undefined
    const card = isRecord(proposals) && Object.hasOwn(proposals, cardId) ? proposals[cardId] : undefined
    if ((view?.kind !== undefined && view.kind !== 'sequenced') || !Number.isSafeInteger(view?.asOfSeq)
      || !isRecord(card) || card.cardId !== cardId || card.action !== 'enable_official_plugin'
      || !isRecord(card.details) || typeof card.details.name !== 'string') {
      throw new RpcError('PERMISSION_DENIED', 'Cannot verify this official recommendation on the Host.')
    }
    if (verb === 'enable') await this.checkBundleTarget('name', card.details.name, true)
  }

  private async checkPluginManagement(endpoint: string, payload: unknown): Promise<void> {
    if (endpoint === 'pluginManager/updateBundle') {
      await this.checkRemoteBundleUpdate(payload)
      return
    }
    if (endpoint !== 'pluginManager/setPluginEnabled' && endpoint !== 'pluginManager/setBundleEnabled') return
    const plugin = endpoint === 'pluginManager/setPluginEnabled'
    const key = plugin ? 'id' : 'name'
    // Validate the actual Typert argument envelope; never authorize a nested alias
    // while forwarding different top-level arguments to the official Gateway.
    const parsed = z.object({ args: z.object({
      [key]: z.string().min(1).max(4096),
      enabled: z.boolean(),
    }).strict() }).strict().safeParse(payload)
    if (!parsed.success) throw new RpcError('INVALID_MESSAGE', 'Invalid plugin enablement request.')
    await this.checkBundleTarget(key, parsed.data.args[key])
  }

  private async checkBundleTarget(key: 'id' | 'name', target: unknown, recommendation = false): Promise<void> {
    const plugin = key === 'id'
    const result = await this.gateway.dispatch(plugin ? 'pluginManager/listPlugins' : 'pluginManager/listBundles', { args: {} }, AbortSignal.timeout(60_000))
    if (!result.ok || !Array.isArray(result.value)) throw new RpcError('PERMISSION_DENIED', 'Cannot verify the Host plugin inventory.')
    const row = result.value.find(value => isRecord(value) && value[plugin ? 'entryId' : 'name'] === target)
    if (!isRecord(row) || row.readOnlyReason !== undefined) throw new RpcError('PERMISSION_DENIED', 'The Host plugin cannot be changed remotely.')
    // Core may install an absent connector on enable. Installation and
    // approval of build scripts stay on the Host.
    if (recommendation) {
      // installed describes the profile dependency, not the optional bundles
      // shipped with Harness (e.g. Computer use).
      const shipped = row.optional === true && row.availability === 'installation'
      const installed = row.installed === true && (row.availability === 'profile' || row.availability === 'installation')
      if (row.official !== true || row.error !== undefined || (!shipped && !installed)) {
        throw new RpcError('PERMISSION_DENIED', 'Only available official plugins can be enabled here.')
      }
    }
    if (remoteOwnedBundleRow(row, plugin)) {
      throw new RpcError('PERMISSION_DENIED', 'The Remote plugin can only be enabled or disabled locally on the Host.')
    }
  }

  /**
   * 0.2.2 adds official third-party bundle updates. Keep the mutation available
   * to trusted devices but never let a Remote user replace this plugin (or a
   * bundle owning it) from over the encrypted channel.
   */
  private async checkRemoteBundleUpdate(payload: unknown): Promise<void> {
    const parsed = z.object({
      args: z.object({
        name: z.string().min(1).max(4096),
        version: z.string().min(1).max(256),
      }).strict(),
    }).strict().safeParse(payload)
    if (!parsed.success) throw new RpcError('INVALID_MESSAGE', 'Invalid plugin update request.')
    const result = await this.gateway.dispatch('pluginManager/listBundles', { args: {} }, AbortSignal.timeout(60_000))
    if (!result.ok || !Array.isArray(result.value)) throw new RpcError('PERMISSION_DENIED', 'Cannot verify the Host plugin inventory.')
    const row = result.value.find(value => isRecord(value) && value.name === parsed.data.args.name)
    if (!isRecord(row) || row.readOnlyReason !== undefined || row.updatable !== true) {
      throw new RpcError('PERMISSION_DENIED', 'The Host plugin cannot be updated remotely.')
    }
    if (remoteOwnedBundleRow(row, false)) {
      throw new RpcError('PERMISSION_DENIED', 'The Remote plugin can only be updated locally on the Host.')
    }
  }

  private assertAllowed(endpoint: string): void {
    if ((endpoint === 'dsBot/call' || endpoint === 'dsBot/feed') && this.botAllowed && !this.botAllowed()) {
      throw new RpcError('METHOD_NOT_ALLOWED', 'DS Bot access is disabled.')
    }
    if (!allowedEndpoints.has(endpoint) && !TERMINAL_CALLS.has(endpoint) && !TERMINAL_STREAMS.has(endpoint)) {
      throw new RpcError('METHOD_NOT_ALLOWED', 'The requested Harness Remote endpoint is not allowed.')
    }
    if (endpoint === '$events' && !this.gateway.supportsCarrier) {
      throw new RpcError('FEATURE_NOT_SUPPORTED', 'This Harness version does not support Remote event transport.')
    }
  }

  private async *authorizedBotFeed(source: AsyncIterable<unknown>): AsyncIterable<unknown> {
    for await (const frame of source) {
      this.assertAllowed('dsBot/feed')
      yield frame
    }
  }

  private async pump(
    streamId: string,
    source: AsyncIterable<unknown>,
    signal: AbortSignal,
    historyFollow = false,
    transferFrames = false,
    forwardedEvents = false,
    sessionId?: string,
  ): Promise<void> {
    let reason: HarnessRemoteStreamClosedData['reason'] = 'completed'
    let failure: HarnessRemoteStreamClosedData['failure']
    let closedNotified = false
    const notifyClosed = () => {
      if (!forwardedEvents || closedNotified) return
      closedNotified = true
      try {
        this.forwardedEventsObserver?.onStreamClosed?.()
      } catch {
        // Read-only event observation must never disrupt stream teardown.
      }
    }
    if (forwardedEvents) {
      try {
        this.forwardedEventsObserver?.onStreamOpened?.()
      } catch {
        // Read-only event observation must never disrupt stream open.
      }
      if (signal.aborted) notifyClosed()
      else signal.addEventListener('abort', notifyClosed, { once: true })
    }
    try {
      let eventClientId: string | undefined
      let followSessionId = sessionId
      for await (const value of source) {
        if (signal.aborted) break
        if (sessionId !== undefined) this.messageFiles.observe(sessionId, value)
        if (historyFollow && isRecord(value)) {
          if (followSessionId === undefined && value.type === 'snapshot' && isRecord(value.header)) {
            const headerId = typeof value.header.sessionId === 'string'
              ? value.header.sessionId
              : typeof value.header.id === 'string'
                ? value.header.id
                : undefined
            if (headerId !== undefined && headerId.length > 0) followSessionId = headerId
          }
          if (followSessionId !== undefined && value.type === 'event' && isRecord(value.event)) {
            const event = value.event
            const data = isRecord(event.data) ? event.data : undefined
            const turnStr = extractHarnessTurnId(data)
            if (event.type === 'turn/start') {
              this.turnDiff?.onTurnStarted(followSessionId, turnStr)
            } else if (event.type === 'turn/end') {
              this.turnDiff?.onTurnEnded(followSessionId, mapHarnessTurnEndOutcome(data?.reason), turnStr)
            }
          }
        }
        if (forwardedEvents) {
          if (isRecord(value) && value.type === 'ready') {
            eventClientId = typeof value.clientId === 'string' ? value.clientId : undefined
          }
          if (isRecord(value) && value.type === 'waterfall' && requiresLocalCuaConsent(value)) {
            if (!eventClientId || typeof value.eventId !== 'string') throw new RpcError('INVALID_MESSAGE', 'Invalid Host question.')
            const result = await this.gateway.dispatch('$events/result', {
              args: { clientId: eventClientId, eventId: value.eventId, outcome: { kind: 'next' } },
            }, signal)
            if (!result.ok) throw new RpcError('METHOD_NOT_ALLOWED', 'Cannot delegate Host consent.')
            continue
          }
          if (eventClientId && this.hive && isRecord(value) && value.type === 'waterfall'
            && await this.hive.consumeDshApproval(eventClientId, value, signal)) continue
          if (this.sessionListCache !== undefined && isRecord(value) && value.type === 'emit'
            && typeof value.event === 'string' && SESSION_LIST_INVALIDATING_EVENTS.has(value.event)) {
            const eventArgs = Array.isArray(value.args) ? value.args : []
            if (value.event === 'api-session/removed') {
              const removedSessionId = typeof eventArgs[0] === 'string' && eventArgs[0].length > 0 ? eventArgs[0] : undefined
              this.sessionListCache.invalidate(removedSessionId === undefined
                ? { clearWorkspaceRoots: true }
                : { removedSessionId })
            } else {
              if ((value.event === 'api-session/added' || value.event === 'api-session/updated') && isRecord(eventArgs[0])) {
                this.sessionListCache.recordWorkspaceRoot(eventArgs[0].sessionId, eventArgs[0].cwd)
              }
              this.sessionListCache.invalidate()
            }
          }
          if (this.forwardedEventsObserver !== undefined) {
            try {
              this.forwardedEventsObserver.onFrame(value)
            } catch {
              // Read-only event observation must never disrupt the forwarded stream.
            }
          }
        }
        const frame: HarnessRemoteFrameData = {
          streamId,
          hasValue: true,
          ...(value === undefined ? {} : { value: historyFollow && this.compactHistoryEnabled && isCompactSnapshot(value) ? compactHistory(value, this.filterHistoryTools) : value }),
        }
        const eventMessage = createEvent('harness.remote.frame', frame)
        const encodedEvent = encodeMessage(eventMessage)
        if (encodedEvent.byteLength > MAX_SECURE_MESSAGE_BYTES) {
          if (!transferFrames) throw new Error('Oversized Harness Remote frame')
          this.transfers.prune()
          const pages = !this.transfers.hasActiveCapacity() && this.streams.get(streamId)?.hive
            ? this.hive?.inlineSnapshot(frame.value) : undefined
          if (pages) {
            for (const page of pages) {
              signal.throwIfAborted()
              const part = { ...frame, value: page }
              const message = createEvent('harness.remote.frame', part)
              const bytes = encodeMessage(message)
              if (bytes.byteLength > MAX_SECURE_MESSAGE_BYTES) throw new Error('Oversized Harness Remote page')
              await publishWithEncoded(this.publish, 'harness.remote.frame', part, { message, bytes })
            }
          } else await this.transferStreamFrame(frame, signal)
        } else {
          await publishWithEncoded(this.publish, 'harness.remote.frame', frame, { message: eventMessage, bytes: encodedEvent })
        }
      }
      if (signal.aborted) reason = 'cancelled'
    } catch (error) {
      reason = signal.aborted ? 'cancelled' : 'failed'
      if (!signal.aborted) {
        // A private Go watch can discover a stopped session before its
        // first frame. Only this explicit refusal permits a saved preview.
        failure = this.streams.get(streamId)?.hive && error instanceof NotLive
          ? { code: 'agent-backends/not-live', message: 'This session is not running on the Host.', details: {} }
          : this.gateway.failure(error)
      }
    } finally {
      if (forwardedEvents) {
        signal.removeEventListener('abort', notifyClosed)
        notifyClosed()
      }
      this.streams.delete(streamId)
      await this.publish('harness.remote.stream.closed', {
        streamId,
        reason,
        ...(failure === undefined ? {} : { failure }),
      }).catch(() => undefined)
    }
  }

  /** Keep the source paused until the Client reads and releases this exact item. */
  private async transferStreamFrame(frame: HarnessRemoteFrameData, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const bytes = new TextEncoder().encode(JSON.stringify(frame))
    if (bytes.byteLength > MAX_HARNESS_API_TRANSFER_BYTES) throw new Error('Harness Remote stream item exceeds the bounded transfer limit')
    if (!this.transfers.hasActiveCapacity()) throw new Error('Too many Harness Remote response transfers are active')
    const transferId = randomUUID()
    const totalChunks = Math.ceil(bytes.byteLength / HARNESS_API_TRANSFER_CHUNK_BYTES)
    let finish!: (error?: Error) => void
    const completed = new Promise<void>((resolve, reject) => { finish = error => error === undefined ? resolve() : reject(error) })
    // Attach a rejection handler before publishing; cancellation may race the write.
    void completed.catch(() => undefined)
    const transfer = this.transfers.registerOutgoing(transferId, bytes, totalChunks, finish)
    const onAbort = () => finish(new Error('Harness Remote stream transfer cancelled'))
    signal.addEventListener('abort', onAbort, { once: true })
    const timer = setInterval(() => {
      if (Date.now() - transfer.touchedAt >= TRANSFER_IDLE_MS) finish(new Error('Harness Remote stream transfer timed out'))
    }, 1000)
    timer.unref()
    try {
      await this.publish('harness.remote.frame', {
        streamId: frame.streamId, hasValue: true,
        transfer: { kind: 'chunked', transferId, totalBytes: bytes.byteLength, totalChunks },
      })
      await completed
    } finally {
      clearInterval(timer)
      signal.removeEventListener('abort', onAbort)
      this.transfers.outgoing.delete(transferId)
    }
  }

  private async resolveMessageFilePayload(payload: unknown, endpoint: string, signal: AbortSignal): Promise<unknown> {
    const deny = () => workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The message attachment is unavailable.', 'outside-root')
    if (!isRecord(payload) || !isRecord(payload.args)) throw deny()
    const args = payload.args
    const sessionId = args.workspaceFileScopeId
    if (typeof sessionId !== 'string' || !isMessageFilePath(args.path)) throw deny()
    const reference = this.messageFiles.get(sessionId, args.path)
    if (reference === undefined || this.attachmentHostPath === undefined) throw deny()
    signal.throwIfAborted()

    let path: string | undefined
    try {
      path = this.attachmentHostPath(reference)
      if (path !== undefined && isAbsolute(path)) {
        const info = await lstat(path)
        if (!info.isSymbolicLink() && info.isFile() && info.size === reference.bytes) {
          path = await realpath(path)
        } else {
          path = undefined
        }
      }
    } catch {
      throw deny()
    }
    if (path === undefined || !isAbsolute(path)) throw deny()
    if (endpoint === 'workspaceFiles/readAll' && reference.bytes > MAX_READ_BYTES) {
      throw workspaceFileFailure('WORKSPACE_TOO_LARGE', 'The requested workspace file is too large.', 'too-large')
    }
    if (endpoint === 'workspaceFiles/readBytes') {
      const options = isRecord(args.options) ? args.options : {}
      if ('baseFile' in args || 'baseFile' in options) throw deny()
      if (!isRecord(options.range) && !isRecord(args.range)) {
        if (this.supportsBinaryWorkspaceRead()) {
          this.assertCompleteWorkspaceReadSize(reference.bytes)
        } else if (reference.bytes > MAX_READ_BYTES) {
          throw workspaceFileFailure('WORKSPACE_TOO_LARGE', 'The requested workspace file is too large.', 'too-large')
        }
        return { ...payload, args: { ...args, path } }
      }
      const range = byteOrLineRange(args)
      const offset = typeof range.offset === 'number' && Number.isSafeInteger(range.offset) && range.offset >= 0 ? range.offset : 0
      const length = typeof range.length === 'number' && Number.isSafeInteger(range.length) && range.length > 0
        ? Math.min(range.length, MAX_READ_BYTES) : MAX_READ_BYTES
      return { ...payload, args: { ...args, path, options: { ...options, range: { offset, length } } } }
    }
    return { ...payload, args: { ...args, path } }
  }

  private get hasWorkspaceFileAuthority(): boolean {
    return this.resolveWorkspaceRoot !== undefined || this.resolveWorkspaceFileScopes?.() !== undefined
  }

  private async verifyWorkspacePathForTarget(
    workspace: ResolvedWorkspaceRoot,
    path: string,
    endpoint: string,
    completeByteRead: boolean,
    external: boolean,
  ): Promise<string> {
    if (workspace.hostId !== undefined) {
      return verifyExecHostWorkspacePathContainment(workspace.root, path)
    }
    return this.verifyWorkspacePathContainment(workspace.root, path, endpoint, workspace.cwd, completeByteRead, external)
  }

  /**
   * Apply the complete-read and readAll size limits before fetching an
   * exec-host file. The local verifier reads `stat` locally; for an execution
   * host the same metadata comes from the official workspaceFiles/stat RPC.
   * A failed probe is left to the actual read and the response guard.
   */
  private async assertExecHostReadSize(
    endpoint: string,
    sessionId: string,
    hostId: string,
    path: string,
    completeByteRead: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    let result: TypertRpcResult
    try {
      result = await this.gateway.dispatch('workspaceFiles/stat', {
        args: { workspaceFileScopeId: sessionId, location: { hostId, path } },
      }, signal)
    } catch {
      return
    }
    if (!result.ok || !isRecord(result.value)) return
    const { bytes } = result.value
    if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) return
    if (endpoint === 'workspaceFiles/readAll' && bytes > MAX_READ_BYTES) {
      throw workspaceFileFailure('WORKSPACE_TOO_LARGE', 'The requested workspace file is too large.', 'too-large')
    }
    if (completeByteRead) this.assertCompleteWorkspaceReadSize(bytes)
  }

  private async assertNativeWorkspaceFileCall(
    endpoint: string,
    payload: unknown,
    signal: AbortSignal,
    clientHostId?: string,
  ): Promise<{ payload: unknown; hostId?: string }> {
    const rootPayload = isRecord(payload) ? payload : {}
    const args = typertArgsEnvelope(rootPayload)
    const legacyPathlessChanges = endpoint === 'workspaceFiles/changes'
      && !requiresWorkspaceChangePath(this.harnessVersion)
      && !Object.hasOwn(args, 'path')
    if (!legacyPathlessChanges && (endpoint === 'workspaceFiles/list' || endpoint === 'workspaceFiles/changes') && typeof args.path !== 'string') {
      throw new RpcError('INVALID_MESSAGE', 'A workspace path is required.')
    }
    const sessionId = typeof args.workspaceFileScopeId === 'string'
      ? args.workspaceFileScopeId
      : typeof args.sessionId === 'string'
        ? args.sessionId
        : typeof args.agentId === 'string'
          ? args.agentId
          : undefined
    if (sessionId === undefined) {
      throw workspaceFileFailure('WORKSPACE_UNAVAILABLE', 'The workspace identifier is missing.', 'scope-missing')
    }
    const sessionWorkspace = await this.resolveWorkspaceRootForSession(sessionId, signal, clientHostId)
    if (!sessionWorkspace) {
      throw workspaceFileFailure('WORKSPACE_UNAVAILABLE', 'The workspace is unavailable.', 'authority-unavailable')
    }
    if (legacyPathlessChanges) {
      return { payload }
    }

    const execHost = sessionWorkspace.hostId !== undefined
    const options = isRecord(args.options) ? args.options : undefined
    const rawBaseFile = endpoint === 'workspaceFiles/readBytes'
      ? (typeof options?.baseFile === 'string' ? options.baseFile : (typeof args.baseFile === 'string' ? args.baseFile : undefined))
      : undefined

    if (endpoint === 'workspaceFiles/readBytes') {
      if (options !== undefined && 'baseFile' in options && options.baseFile !== undefined && typeof options.baseFile !== 'string') {
        throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root')
      }
      if ('baseFile' in args && args.baseFile !== undefined && typeof args.baseFile !== 'string') {
        throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root')
      }
    }

    // Recent Harness versions distinguish a complete binary read from a byte window.
    const completeByteRead = endpoint === 'workspaceFiles/readBytes'
      && isDshV022OrNewer(this.harnessVersion)
      && isCompleteWorkspaceRead(args)

    const inputPath = rawBaseFile ?? args.path
    const fileRead = WORKSPACE_FILE_READ_ENDPOINTS.has(endpoint) || OFFICE_RENDER_ENDPOINTS.has(endpoint)
    // Additional local read roots are a Windows/POSIX local-host policy. The
    // execution host's filesystem cannot be inspected here, so exec-host reads
    // stay confined to the Session's authorized root and the official Host
    // performs the final containment and symlink checks there.
    let external: { root: string; path: string } | undefined
    if (!execHost) {
      external = typeof inputPath === 'string' && fileRead
        ? await tmpFileRoot(inputPath, sessionWorkspace.root, sessionWorkspace.cwd) : undefined
      if (!external && fileRead && typeof inputPath === 'string' && args.workspaceFileScopeId === sessionId) {
        const userRoot = userFileReadRoot(inputPath, sessionWorkspace.root, sessionWorkspace.cwd)
        if (userRoot) external = { root: userRoot, path: inputPath }
      }
    }
    const root = external?.root ?? sessionWorkspace.root
    const cwd = external?.root ?? sessionWorkspace.cwd
    const syntax = hostPathSyntax(root)
    const pathApi = hostPathApi(syntax)
    const verify = (path: string, complete = false): Promise<string> => execHost
      ? Promise.resolve(verifyExecHostWorkspacePathContainment(root, path))
      : this.verifyWorkspacePathContainment(root, path, endpoint, cwd, complete, external !== undefined)
    const resolveTarget = (rel: string): string => execHost ? resolveExecHostPath(root, rel) : resolve(root, rel)
    let safeRel: string
    if (rawBaseFile !== undefined) {
      const path = typeof args.path === 'string' ? args.path : ''
      const relative = path.replaceAll('\\', '/')
      if (relative.length === 0 || relative.startsWith('/') || /^[a-z][a-z\d+.-]*:/iu.test(relative) || relative.includes('\x00')) {
        throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root')
      }
      const baseSegments = syntax === 'win32' ? rawBaseFile.replaceAll('\\', '/').split('/') : rawBaseFile.split('/')
      if (baseSegments.some(segment => segment === '..')) {
        throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root')
      }
      const safeBaseRel = await verify(external?.path ?? rawBaseFile)
      const baseCandidate = resolveTarget(safeBaseRel)
      const baseDir = execHost ? pathApi.dirname(baseCandidate) : dirname(baseCandidate)
      if (external && relative.split('/').includes('..')) {
        throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root')
      }
      const targetCandidate = execHost ? pathApi.resolve(baseDir, path) : resolve(baseDir, path)
      safeRel = await verify(targetCandidate, completeByteRead)
    } else {
      const path = typeof args.path === 'string' ? args.path : '.'
      const pathSegments = syntax === 'win32' ? path.replaceAll('\\', '/').split('/') : path.split('/')
      if (pathSegments.some(segment => segment === '..')) {
        throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root')
      }
      safeRel = await verify(external?.path ?? path, completeByteRead)
    }

    signal.throwIfAborted()
    const verifiedPath = external || hasWorkspaceLocation(this.harnessVersion) ? resolveTarget(safeRel) : safeRel
    if (execHost && sessionWorkspace.hostId !== undefined && (completeByteRead || endpoint === 'workspaceFiles/readAll')) {
      await this.assertExecHostReadSize(endpoint, sessionId, sessionWorkspace.hostId, verifiedPath, completeByteRead, signal)
    }
    let finalArgs: Record<string, unknown> = isRecord(rootPayload.args)
      ? { ...rootPayload.args, path: verifiedPath }
      : { ...rootPayload, path: verifiedPath }

    if (isRecord(finalArgs.options)) {
      const { baseFile: _baseFile, ...restOptions } = finalArgs.options
      finalArgs.options = restOptions
    }
    delete finalArgs.baseFile
    if (endpoint === 'workspaceFiles/readBytes' && !completeByteRead) {
      const range = byteOrLineRange(finalArgs)
      const offset = typeof range.offset === 'number' && Number.isInteger(range.offset) && range.offset >= 0 ? range.offset : 0
      const rawLength = typeof range.length === 'number' && Number.isInteger(range.length) && range.length > 0 ? range.length : MAX_READ_BYTES
      const boundedLength = Math.min(rawLength, MAX_READ_BYTES)
      const normalizedRange = { offset, length: boundedLength }
      if (requiresWorkspaceChangePath(this.harnessVersion)) {
        finalArgs.options = { ...(isRecord(finalArgs.options) ? finalArgs.options : {}), range: normalizedRange }
        delete finalArgs.range
      } else {
        finalArgs.range = normalizedRange
        if (isRecord(finalArgs.options)) {
          finalArgs.options = { ...finalArgs.options, range: normalizedRange }
        }
      }
      if ('offset' in finalArgs || 'length' in finalArgs) {
        finalArgs.offset = offset
        finalArgs.length = boundedLength
      }
    }
    return {
      payload: isRecord(rootPayload.args) ? { ...rootPayload, args: finalArgs } : finalArgs,
      ...(sessionWorkspace.hostId === undefined ? {} : { hostId: sessionWorkspace.hostId }),
    }
  }

  private async resolveWorkspaceRootForSession(
    sessionId: string,
    signal: AbortSignal,
    clientHostId?: string,
  ): Promise<ResolvedWorkspaceRoot | undefined> {
    signal.throwIfAborted()
    const workspaceFileScopes = this.resolveWorkspaceFileScopes?.()
    if (workspaceFileScopes !== undefined) {
      const scope = await workspaceFileScopes.scopeOf(sessionId, signal)
      if (scope !== undefined) {
        const execRoots = scope.roots.filter((root): root is WorkspaceFileScopeRoot & { host: { kind: 'exec-host'; id: string } } =>
          root.host.kind === 'exec-host')
        const chosen = clientHostId === undefined
          ? execRoots[0]
          : execRoots.find(root => root.host.kind === 'exec-host' && root.host.id === clientHostId)
        if (clientHostId !== undefined && chosen === undefined) {
          throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested execution host is not authorized for this session.', 'outside-root')
        }
        if (chosen !== undefined && chosen.host.kind === 'exec-host') {
          const root = normalizeHostRoot(chosen.rootDir)
          return { root, cwd: root, hostId: chosen.host.id }
        }
      }
    }
    if (clientHostId !== undefined) {
      throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested execution host is not authorized for this session.', 'outside-root')
    }
    if (this.resolveWorkspaceRoot === undefined) {
      return undefined
    }
    const cwd = await this.resolveWorkspaceRoot(sessionId, signal)
    if (!cwd) {
      throw workspaceFileFailure('WORKSPACE_UNAVAILABLE', 'The workspace is unavailable.', 'authority-unavailable')
    }
    try {
      const root = await realpath(cwd)
      const info = await stat(root)
      if (!info.isDirectory()) {
        throw workspaceFileFailure('WORKSPACE_UNAVAILABLE', 'The workspace is unavailable.', 'root-invalid')
      }
      return { root, cwd }
    } catch (error) {
      if (error instanceof RpcError) throw error
      throw workspaceFileFailure('WORKSPACE_UNAVAILABLE', 'The workspace is unavailable.', 'authority-unavailable')
    }
  }

  /**
   * Containment is always evaluated against the canonical workspace root, not
   * the raw `cwd`: a symlinked parent, a `..` segment or a Windows case variant
   * must not turn an in-root file into a denial. The boundary itself is
   * unchanged: the canonical target must stay inside the canonical root.
   */
  private async verifyWorkspacePathContainment(
    root: string,
    path: string,
    endpoint: string,
    cwd: string,
    completeByteRead: boolean,
    external: boolean,
  ): Promise<string> {
    // WSL sessions author local Markdown links in the distro's POSIX spelling;
    // on this Windows host it only names the same file after the UNC alias.
    if (process.platform === 'win32') {
      path = wslWorkspacePathAlias(path, root) ?? wslWorkspacePathAlias(path, cwd) ?? path
    }
    const supplied = isAbsolute(path) ? resolve(path) : resolve(root, path)
    const cwdRelative = relative(resolve(cwd), supplied)
    // Only the Host-authorized cwd is an accepted alias for the canonical root.
    // Do not realpath arbitrary inputs: internal symlinks must still be denied.
    const candidate = isAbsolute(path) && !isPathOutside(cwdRelative)
      ? resolve(root, cwdRelative)
      : supplied
    if (process.platform === 'win32') {
      const rootDrive = parse(root).root.toLowerCase()
      const candDrive = parse(candidate).root.toLowerCase()
      if (rootDrive !== candDrive) {
        throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root')
      }
    }
    if (isPathOutside(relative(root, candidate))) {
      throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root')
    }

    // Extra read roots never extend access to private storage.
    // Check both the base file and its resolved target before probing the file.
    const guard = await inspectWorkspacePath(candidate)
    if ((!guard.allowed && (external || guard.reason === 'dsh-home')) || (external && !ordinaryUserFile(candidate))) {
      throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is protected.', 'outside-root')
    }

    try {
      const rootLstat = await lstat(root)
      if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
        throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The workspace root is invalid or a symlink.', 'root-invalid')
      }

      if (endpoint === 'workspaceFiles/list' || endpoint === 'workspaceFiles/changes' || endpoint === 'workspaceFiles/search') {
        return await resolveCanonicalWorkspaceTreePath(root, candidate)
      }

      const rel = relative(root, candidate)
      const parts = rel.split(sep).filter(p => p.length > 0 && p !== '.')
      let currentPath = root
      for (let i = 0; i < parts.length - 1; i++) {
        currentPath = join(currentPath, parts[i]!)
        if (isPathOutside(relative(root, currentPath))) {
          throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root')
        }
        const dirLstat = await lstat(currentPath)
        if (dirLstat.isSymbolicLink()) {
          throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'An ancestor directory is invalid or a symlink.', 'symlink')
        }
        if (!dirLstat.isDirectory()) {
          throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'An ancestor directory is invalid or a symlink.', 'not-regular-file')
        }
      }

      const targetLstat = await lstat(candidate)
      if (targetLstat.isSymbolicLink()) {
        throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is not a regular file.', 'symlink')
      }

      const canonical = await realpath(candidate)
      if (process.platform === 'win32') {
        const rootDrive = parse(root).root.toLowerCase()
        const canonicalDrive = parse(canonical).root.toLowerCase()
        if (rootDrive !== canonicalDrive) {
          throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root')
        }
      }
      const canonicalRel = relative(root, canonical)
      if (isPathOutside(canonicalRel)) {
        throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root')
      }

      if (external && (!ordinaryUserFile(canonical) || !(await inspectWorkspacePath(canonical)).allowed)) {
        throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is protected.', 'outside-root')
      }
      const info = await stat(canonical)
      if ((external || endpoint !== 'workspaceFiles/stat') && !info.isFile()) {
        throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is not a regular file.', 'not-regular-file')
      }

      if (completeByteRead) this.assertCompleteWorkspaceReadSize(info.size)
      if (endpoint === 'workspaceFiles/readAll' && info.size > MAX_READ_BYTES) {
        throw workspaceFileFailure('WORKSPACE_TOO_LARGE', 'The requested workspace file is too large.', 'too-large')
      }

      // On Windows normalize backslashes to slashes; on POSIX backslashes are valid filename characters and must not be mangled
      const safeRel = canonicalRel === '' ? '.' : (process.platform === 'win32' ? canonicalRel.replaceAll('\\', '/') : canonicalRel)

      // Validate the exact path passed to the gateway resolves within workspace
      const dispatchedCandidate = resolve(root, safeRel)
      const dispatchedCanonical = await realpath(dispatchedCandidate)
      const dispatchedRel = relative(root, dispatchedCanonical)
      if (isPathOutside(dispatchedRel)) {
        throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root')
      }

      return safeRel
    } catch (error) {
      if (error instanceof RpcError) throw error
      const reason = (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'not-found' as const : 'io' as const
      throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is unavailable.', reason)
    }
  }

}

function hostPathApi(syntax: HostPathSyntax): typeof posix {
  return syntax === 'posix' ? posix : win32
}

function stripHostTrailingSeparators(path: string, syntax: HostPathSyntax): string {
  const root = hostPathApi(syntax).parse(path).root
  let end = path.length
  while (end > root.length && (path[end - 1] === '/' || path[end - 1] === '\\')) end -= 1
  return path.slice(0, end)
}

/** Normalize an authoritative exec-host root without changing its path syntax. */
function normalizeHostRoot(root: string): string {
  if (root.includes('\0') || !isAbsoluteHostPath(root)) {
    throw workspaceFileFailure('WORKSPACE_UNAVAILABLE', 'The workspace is unavailable.', 'root-invalid')
  }
  const syntax = hostPathSyntax(root)
  return stripHostTrailingSeparators(hostPathApi(syntax).normalize(root), syntax)
}

/**
 * Lexically confine a Client path to an exec-host workspace root. Remote runs
 * on the Host machine and cannot lstat a file on the execution host, so this
 * check keeps the authorized boundary in the execution host's own path syntax;
 * the official DSH 0.4 workspaceFiles service still resolves and confines the
 * directory target on that host.
 */
function verifyExecHostWorkspacePathContainment(root: string, path: string): string {
  const outside = () => workspaceFileFailure(
    'WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root',
  )
  if (path.includes('\0')) throw outside()
  const syntax = hostPathSyntax(root)
  const api = hostPathApi(syntax)
  const segments = syntax === 'win32' ? path.split(/[\\/]/u) : path.split('/')
  if (segments.includes('..')) throw outside()
  // Win32 strips trailing spaces and dots from each component, so `.. `
  // resolves as `..` on the execution host. Refuse such spellings before
  // lexical normalization can treat them as an ordinary in-root name.
  if (syntax === 'win32' && segments.some(segment => segment !== '.' && segment !== '..' && /[ .]$/u.test(segment))) {
    throw outside()
  }
  const absolute = api.isAbsolute(path) ? api.normalize(path) : api.resolve(root, path)
  const rel = api.relative(root, absolute)
  if (rel === '..' || rel.startsWith(`..${api.sep}`) || api.isAbsolute(rel)) throw outside()
  return rel === '' ? '.' : syntax === 'win32' ? rel.replaceAll('\\', '/') : rel
}

function resolveExecHostPath(root: string, rel: string): string {
  const syntax = hostPathSyntax(root)
  const api = hostPathApi(syntax)
  return api.normalize(rel === '.' || rel === '' ? root : api.resolve(root, rel))
}

function resolveWorkspaceTargetPath(workspace: ResolvedWorkspaceRoot, rel: string): string {
  return workspace.hostId === undefined ? resolve(workspace.root, rel) : resolveExecHostPath(workspace.root, rel)
}

function journalSessionId(payload: unknown): string | undefined {
  if (!isPlainRecord(payload) || Reflect.ownKeys(payload).length !== 1 || !Object.hasOwn(payload, 'args') || !isPlainRecord(payload.args)) {
    return undefined
  }
  const args = payload.args
  if (Reflect.ownKeys(args).length !== 1 || !Object.hasOwn(args, 'request') || !isPlainRecord(args.request)) {
    return undefined
  }
  const address = args.request.address
  return isRecord(address) && address.kind === 'session' && typeof address.sessionId === 'string'
    ? address.sessionId : undefined
}

function isPathOutside(rel: string): boolean {
  if (rel === '..' || isAbsolute(rel)) return true
  if (process.platform === 'win32') {
    return rel.startsWith('..\\') || rel.startsWith('../')
  }
  return rel.startsWith('../')
}

function isCompleteWorkspaceRead(args: Record<string, unknown>): boolean {
  const options = isRecord(args.options) ? args.options : undefined
  return !('range' in args || 'offset' in args || 'length' in args || 'limit' in args
    || (options !== undefined && 'range' in options))
}

function byteOrLineRange(args: Record<string, unknown>): Record<string, unknown> {
  const options = isRecord(args.options) ? args.options : undefined
  if (options !== undefined && isRecord(options.range)) return options.range
  return isRecord(args.range) ? args.range : args
}

/**
 * DSH 0.1.7 changed workspaceFiles/changes from a Session-wide feed to a
 * target-scoped feed that requires `path`. Older Web/Client bundles still
 * open the Session-wide form. Keep that request working on a 0.1.7 Host by
 * watching the workspace root; the legacy client continues filtering frames
 * by the file it has opened. Do not add the field to older Hosts, whose
 * generated Typert schema rejects unknown arguments.
 */
function normalizeWorkspaceChangesPayload(endpoint: string, payload: unknown, harnessVersion?: string): unknown {
  if (endpoint !== 'workspaceFiles/changes' || !requiresWorkspaceChangePath(harnessVersion)) return payload
  if (!isRecord(payload) || !isRecord(payload.args) || Object.hasOwn(payload.args, 'path')) return payload
  return { ...payload, args: { ...payload.args, path: '.' } }
}

/**
 * DSH 0.1.7 nests the byte range under `options`, while older clients send
 * it directly on the request args. Keep the translation Host-version gated:
 * older generated descriptors reject the new `options` field.
 */
function normalizeWorkspaceRequestPayload(endpoint: string, payload: unknown, harnessVersion?: string): unknown {
  if (!isRecord(payload) || !isRecord(payload.args)) return payload
  const args = payload.args
  if (endpoint === 'workspaceFiles/readBytes' && requiresWorkspaceChangePath(harnessVersion)) {
    if (!Object.hasOwn(args, 'range') || Object.hasOwn(args, 'options')) return payload
    const { range, ...rest } = args
    return { ...payload, args: { ...rest, options: { range } } }
  }
  // DSH 0.2 removes the first-use naming request; accept a legacy client
  // payload while keeping the generated 0.2 endpoint's zero-argument shape.
  if (endpoint === 'workspace/initializeDefault' && isDshV02OrNewer(harnessVersion) && Object.hasOwn(args, 'request')) {
    const { request: _request, ...rest } = args
    return { ...payload, args: rest }
  }
  return payload
}

/**
 * 0.2.2 changed `session/attachment` from one durable id to the full
 * `ImageAttachmentRef` (the Host now verifies media type, byte length and
 * dimensions against the stored object). Older Hosts only understand the id,
 * and their strict codec rejects an unexpected `attachment` field, so reduce a
 * Remote client's reference to `{ sessionId, attachmentId }` before dispatch.
 *
 * On a 0.2.2+ Host, a legacy client that only persisted the durable id cannot
 * supply the verified reference. Recover it from the session's persisted events
 * (`session/events`, `session/page`, `session/history`) and fill
 * `request.attachment` so the Host can still verify and return the image.
 */
async function normalizeSessionAttachmentPayload(
  endpoint: string,
  payload: unknown,
  harnessVersion: string | undefined,
  gateway: LocalTypertGateway,
  signal: AbortSignal,
): Promise<unknown> {
  if (endpoint !== 'session/attachment' || !isRecord(payload) || !isRecord(payload.args)) return payload
  const request = isRecord(payload.args.request) ? payload.args.request : undefined
  if (request === undefined) return payload
  const attachment = isRecord(request.attachment) ? request.attachment : undefined
  const attachmentId = attachment !== undefined && typeof attachment.attachmentId === 'string'
    ? attachment.attachmentId
    : typeof request.attachmentId === 'string' ? request.attachmentId : undefined
  if (attachmentId === undefined) return payload

  if (!isDshV022OrNewer(harnessVersion)) {
    // Pre-0.2.2 strict codec only accepts the durable id.
    const sessionId = request.sessionId
    return { ...payload, args: { ...payload.args, request: { sessionId, attachmentId } } }
  }
  // If the client already supplied a complete reference, keep it honest.
  if (attachment !== undefined && isCompleteImageReference(attachment)) return payload
  const reference = await findSessionAttachmentReference(gateway, request.sessionId, attachmentId, signal, sessionPageEndpoint(harnessVersion))
  if (reference === undefined) return payload
  const mergedAttachment = attachment !== undefined ? { ...reference, ...attachment } : reference
  return { ...payload, args: { ...payload.args, request: { ...request, attachment: mergedAttachment } } }
}

/** Best-effort recovery of the full `ImageAttachmentRef` a 0.2.2 Host verifies. */
async function findSessionAttachmentReference(
  gateway: LocalTypertGateway,
  sessionId: unknown,
  attachmentId: string,
  signal: AbortSignal,
  pageEndpoint: 'session/page' | 'session/events',
): Promise<Record<string, unknown> | undefined> {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined

  // Older Hosts may expose a separate non-paginated events reader.
  if (pageEndpoint === 'session/page') {
    try {
      const result = await gateway.dispatch('session/events', { args: { request: { address: { kind: 'session', sessionId } } } }, signal)
      const reference = extractAttachmentReference(result, attachmentId)
      if (reference !== undefined) return reference
    } catch {
      // Continue with the legacy page reader.
    }
  }

  let beforeSeq: number | undefined = undefined
  for (let page = 0; page < 10; page += 1) {
    try {
      const pageRequest: Record<string, unknown> = {
        address: { kind: 'session', sessionId },
        maxMessages: 200,
        ...(beforeSeq !== undefined ? { beforeSeq } : {}),
      }
      const result = await gateway.dispatch(pageEndpoint, { args: { request: pageRequest } }, signal)
      const reference = extractAttachmentReference(result, attachmentId)
      if (reference !== undefined) return reference
      if (result.ok === true && isRecord(result.value)) {
        const oldest = Array.isArray(result.value.records) ? result.value.records[0] : undefined
        const next = result.value.beforeSeq ?? oldest?.event?.seq
        if (result.value.hasMore === true && Number.isSafeInteger(next) && next > 0 && (beforeSeq === undefined || next < beforeSeq)) {
          beforeSeq = next
          continue
        }
      }
      break
    } catch {
      break
    }
  }

  if (pageEndpoint === 'session/events') return undefined
  // Fallback to session/history for older 0.2.x shapes
  try {
    const result = await gateway.dispatch('session/history', { args: { request: { sessionId, maxMessages: 200 } } }, signal)
    const reference = extractAttachmentReference(result, attachmentId)
    if (reference !== undefined) return reference
  } catch {}

  return undefined
}

/** Locate a complete image reference inside an events/records response. */
function extractAttachmentReference(result: TypertRpcResult, attachmentId: string): Record<string, unknown> | undefined {
  if (result.ok !== true) return undefined
  const value = result.value
  let records: unknown[] | undefined
  if (Array.isArray(value)) records = value
  else if (isRecord(value)) {
    if (Array.isArray(value.records)) records = value.records
    else if (Array.isArray(value.events)) records = value.events
  }
  if (records === undefined) return undefined
  for (const record of records) {
    const found = findImageReference(record, attachmentId, 0)
    if (found !== undefined) return found
  }
  return undefined
}

/** Recursively find an image block carrying a complete reference for `attachmentId`. */
function findImageReference(value: unknown, attachmentId: string, depth: number): Record<string, unknown> | undefined {
  if (depth > 12 || value === null || typeof value !== 'object') return undefined
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findImageReference(item, attachmentId, depth + 1)
      if (found !== undefined) return found
    }
    return undefined
  }
  const block = value as Record<string, unknown>
  const candidate = isRecord(block.attachment) ? block.attachment : block
  const candidateId = typeof candidate.attachmentId === 'string' ? candidate.attachmentId : undefined
  if (candidateId === attachmentId && isCompleteImageReference(candidate)) {
    return {
      attachmentId,
      mediaType: candidate.mediaType,
      bytes: candidate.bytes,
      width: candidate.width,
      height: candidate.height,
      ...(typeof candidate.name === 'string' ? { name: candidate.name } : {}),
    }
  }
  for (const nested of Object.values(block)) {
    if (nested === null || typeof nested !== 'object') continue
    const found = findImageReference(nested, attachmentId, depth + 1)
    if (found !== undefined) return found
  }
  return undefined
}

function isCompleteImageReference(value: Record<string, unknown>): boolean {
  return typeof value.mediaType === 'string'
    && typeof value.bytes === 'number'
    && typeof value.width === 'number'
    && typeof value.height === 'number'
}

/** Whether this Host reads the 0.2.2 attachment-reference request shape. */
function isDshV022OrNewer(version: string | undefined): boolean {
  const match = /^(?:dsh-)?v?(\d+)\.(\d+)\.(\d+)(?:-|$)/u.exec(version?.trim() ?? '')
  if (match === null) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  return major > 0 || (major === 0 && (minor > 2 || (minor === 2 && patch >= 2)))
}

function isDshV02OrNewer(version: string | undefined): boolean {
  const match = /^(?:dsh-)?v?(\d+)\.(\d+)\.(\d+)(?:-|$)/u.exec(version?.trim() ?? '')
  if (match === null) return false
  return Number(match[1]) === 0 && Number(match[2]) >= 2
}

function requiresWorkspaceChangePath(version: string | undefined): boolean {
  const match = /^(?:dsh-)?v?(\d+)\.(\d+)\.(\d+)(?:-|$)/u.exec(version?.trim() ?? '')
  if (match === null) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  return major > 0 || (major === 0 && (minor > 1 || (minor === 1 && patch >= 7)))
}

export async function dispatchCommandForHost(
  gateway: LocalTypertGateway,
  payload: unknown,
  signal: AbortSignal,
  harnessVersion?: string,
): Promise<TypertRpcResult> {
  const parsed = commandExecutePayloadSchema.parse(payload)
  if (harnessSessionGeneration(harnessVersion) !== 'v3' && (parsed.args.submittedAttachments?.length ?? 0) > 0) {
    throw new RpcError('METHOD_NOT_ALLOWED', 'This Host does not support command file receipts.')
  }
  const legacyPayload = {
    args: {
      agentId: parsed.args.agentId,
      line: parsed.args.line,
      images: parsed.args.images ?? [],
    },
  }
  const currentPayload = {
    args: {
      agentId: parsed.args.agentId,
      line: parsed.args.line,
      submittedAttachments: parsed.args.submittedAttachments ?? [],
    },
  }
  const args = harnessSessionGeneration(harnessVersion) === 'v3' ? currentPayload : legacyPayload
  return gateway.dispatch(
    'commands/execute',
    args,
    signal,
  )
}

function normalizeWorkspaceBinaryResult(endpoint: string, result: TypertRpcResult, rawBytes = false): TypertRpcResult {
  if (result.ok !== true || (endpoint !== 'workspaceFiles/readBytes' && !OFFICE_RENDER_ENDPOINTS.has(endpoint))) return result
  if (!isJsonRecord(result.value)) return result
  const directBytes = isBinary(result.value.data) ? result.value.data : undefined
  const attachmentBytes = directBytes === undefined ? attachmentAt(result, ['data']) : undefined
  if (directBytes === undefined && attachmentBytes === undefined) return result
  const bytes = directBytes ?? attachmentBytes!
  return {
    ok: true,
    value: {
      ...result.value,
      data: rawBytes ? bytes : Buffer.from(bytes).toString('base64'),
    },
  }
}

function attachmentAt(result: TypertRpcResult, path: readonly string[]): Uint8Array | undefined {
  const attachments = (result as TypertRpcResult & { attachments?: unknown }).attachments
  if (!Array.isArray(attachments)) return undefined
  const attachment = attachments.find(item => {
    if (!isJsonRecord(item) || !Array.isArray(item.path) || item.path.length !== path.length) return false
    return item.path.every((part, index) => part === path[index])
  })
  return isJsonRecord(attachment) && isBinary(attachment.bytes) ? attachment.bytes : undefined
}

function isBinary(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function needsDirectoryFallback(result: TypertRpcResult): boolean {
  if (result.ok) return false
  const code = result.error.code.toLocaleLowerCase()
  const message = result.error.message.toLocaleLowerCase()
  return code.includes('capability')
    || code === 'directory-picker/unavailable'
    || code === 'directory-picker-unavailable'
    || message.includes('browse capability')
    || message.includes('browser capability')
    || message.includes('brower capability')
    || message.includes('directory-picker-unavailable')
}

// DS-Bot registers its CLI engines in the shared LLM service. Other providers
// also use local-* IDs, so match only agent routes and their @profile variants.
const botAgentRoutes = new Set([
  'local-devin-cli', 'local-claude-code', 'local-codex-cli', 'local-cursor-cli', 'local-copilot-cli',
  'local-gemini-cli', 'local-antigravity', 'local-opencode', 'local-cline', 'local-kilo', 'local-goose',
  'local-grok-cli', 'local-kimi-cli', 'local-qwen-code', 'local-codebuddy', 'local-qoder', 'local-minimax-code',
  'local-glm-cli', 'local-kiro-cli', 'local-factory-droid', 'local-auggie', 'local-mistral-vibe', 'local-junie', 'local-iflow',
])

function isBotAgentProvider(id: unknown): boolean {
  return typeof id === 'string' && (id.startsWith('local-acp-') || botAgentRoutes.has(id.split('@', 1)[0]!))
}

function filterHarnessModelCatalog(value: unknown): unknown {
  if (!isRecord(value) || !Array.isArray(value.groups)) return value
  const keep = (entry: unknown) => !isRecord(entry) || !isBotAgentProvider(entry.id)
  // Preserve the actual Host default even when it isn't a selectable option.
  return {
    ...value,
    groups: value.groups.filter(keep),
    ...(Array.isArray(value.routableProviders) && { routableProviders: value.routableProviders.filter(id => !isBotAgentProvider(id)) }),
    ...(Array.isArray(value.failures) && { failures: value.failures.filter(keep) }),
  }
}

function filterRemotePluginInventory(endpoint: string, result: TypertRpcResult): TypertRpcResult {
  if (!result.ok) return result
  const isRemote = (value: unknown): boolean => typeof value === 'string'
    && /^(?:ds-harness-remote|dsh-remote|ds-remote)(?:\/|$)/.test(value)
  const filterEntries = (entries: unknown[]): unknown[] => entries.filter(entry =>
    !isRecord(entry) || !isRemote(entry.moduleName))
  if (endpoint === 'pluginManager/listPlugins' && Array.isArray(result.value)) {
    return { ...result, value: filterEntries(result.value) }
  }
  if (endpoint === 'pluginManager/listBundles' && Array.isArray(result.value)) {
    return { ...result, value: result.value
      .filter(bundle => !isRecord(bundle) || !isRemote(bundle.name))
      .map(bundle => isRecord(bundle) && Array.isArray(bundle.rows)
        ? { ...bundle, rows: filterEntries(bundle.rows) } : bundle) }
  }
  if (endpoint === 'pluginInventory/list' && isRecord(result.value) && Array.isArray(result.value.entries)) {
    return { ...result, value: { ...result.value, entries: filterEntries(result.value.entries) } }
  }
  return result
}

function typertArgsEnvelope(payload: Record<string, unknown>): Record<string, unknown> {
  return isRecord(payload.args) ? payload.args : payload
}

async function canonicalRelativeInRoot(root: string, target: string): Promise<string> {
  const canonical = await realpath(target)
  if (process.platform === 'win32' && parse(root).root.toLowerCase() !== parse(canonical).root.toLowerCase()) {
    throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root')
  }
  const canonicalRel = relative(root, canonical)
  if (isPathOutside(canonicalRel)) {
    throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root')
  }
  return canonicalRel
}

async function resolveCanonicalWorkspaceTreePath(root: string, candidate: string): Promise<string> {
  const canonicalRel = await canonicalRelativeInRoot(root, candidate)
  const safeRel = canonicalRel === '' ? '.' : (process.platform === 'win32' ? canonicalRel.replaceAll('\\', '/') : canonicalRel)
  await canonicalRelativeInRoot(root, resolve(root, safeRel))
  return safeRel
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function parseStrictArgsEnvelope(payload: unknown, message: string): Record<string, unknown> {
  if (!isPlainRecord(payload) || Reflect.ownKeys(payload).length !== 1 || !Object.hasOwn(payload, 'args') || !isPlainRecord(payload.args)) {
    throw new RpcError('INVALID_MESSAGE', message)
  }
  return { ...payload.args }
}

function parseStrictRequestEnvelope(payload: unknown, message: string): Record<string, unknown> {
  const args = parseStrictArgsEnvelope(payload, message)
  if (Reflect.ownKeys(args).length !== 1 || !Object.hasOwn(args, 'request') || !isPlainRecord(args.request)) {
    throw new RpcError('INVALID_MESSAGE', message)
  }
  return { ...args.request }
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCompactSnapshot(value: unknown): boolean {
  return value !== null && typeof value === 'object' && (value as { type?: unknown }).type === 'snapshot'
}

/** Whether one official plugin-manager row belongs to this Remote plugin or its bundle. */
function remoteOwnedBundleRow(row: Record<string, unknown>, plugin: boolean): boolean {
  const remoteModule = (value: unknown): boolean => typeof value === 'string'
    && /^(?:ds-harness-remote|dsh-remote|ds-remote)(?:\/|$)/.test(value)
  if (remoteModule(plugin ? row.moduleName : row.name)) return true
  return !plugin && (!Array.isArray(row.rows)
    || row.rows.some(value => !isRecord(value) || remoteModule(value.moduleName))
    || (Array.isArray(row.overrides)
      && row.overrides.some(value => remoteModule(value))))
}

function extractHarnessTurnId(data: Record<string, unknown> | undefined): string | undefined {
  if (data === undefined) return undefined
  if (typeof data.nativeTurnId === 'string' && data.nativeTurnId.length > 0) return data.nativeTurnId
  if (typeof data.turn === 'string' && data.turn.length > 0) return data.turn
  if (typeof data.turn === 'number' && Number.isFinite(data.turn)) return String(data.turn)
  return undefined
}

function mapHarnessTurnEndOutcome(reason: unknown): WorkspaceGitTurnOutcome {
  const kind = typeof reason === 'string'
    ? reason
    : isRecord(reason) && typeof reason.kind === 'string'
      ? reason.kind
      : 'completed'
  if (kind === 'error' || kind === 'failed') return 'failed'
  if (kind === 'interrupted' || kind === 'cancelled' || kind === 'canceled' || kind === 'aborted' || kind === 'stopped') {
    return 'stopped'
  }
  return 'completed'
}

function workspaceFilePayload(endpoint: string, payload: unknown): { payload: unknown; hostId?: string } {
  if (!endpoint.startsWith('workspaceFiles/') || !isRecord(payload) || !isRecord(payload.args)) return { payload }
  const { args, hostId } = workspaceFileArgs(endpoint, payload.args)
  return { payload: { ...payload, args }, ...(hostId === undefined ? {} : { hostId }) }
}

function locatedFilePayload(payload: unknown, hostId?: string): unknown {
  const { path, ...args } = typertArgsEnvelope(record(payload))
  if (typeof path !== 'string' || !isAbsoluteHostPath(path)) {
    throw new RpcError('WORKSPACE_UNAVAILABLE', 'A verified absolute workspace path is required.')
  }
  return { args: { ...args, location: hostId === undefined ? { path } : { hostId, path } } }
}
