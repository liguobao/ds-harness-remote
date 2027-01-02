import {
  SESSION_LIST_ROW_BUDGET,
  sessionListArchivedFilters,
  type HarnessRemoteCallParams,
} from '@ds-harness-remote/protocol'
import { z } from 'zod'
import { compactHistory } from './compact-history.js'
import { collectSessionSearch } from './harness-carrier-compat.js'
import {
  isDshV022OrNewer,
  isRecord,
  journalSessionId,
  parseStrictArgsEnvelope,
  parseStrictRequestEnvelope,
  record,
  typertArgsEnvelope,
} from './harness-remote-bridge-helpers.js'
import {
  locatedFilePayload,
  normalizeWorkspaceBinaryResult,
} from './harness-remote-bridge-workspace-guard.js'
import { harnessSessionGeneration, hasModelsNamespace, hasWorkspaceLocation, sessionPageEndpoint } from './harness-version.js'
import type { SafeLogger } from './logging.js'
import type { MessageFileAttachments } from './message-file-attachment.js'
import { BOT_REMOTE_OPERATION_SET, sanitizeBotRequestBody, sanitizeBotResponseJson } from './plugin-route-bridge.js'
import { createHostChildDirectory, ensureHostWorkspaceDirectory, listRemoteDirectory } from './remote-directory-browser.js'
import { RpcError } from './rpc-router.js'
import {
  countSessionListRows,
  filterSessionListProjections,
  readArchivedSessionIdsSafe,
  type ReadArchivedSessionIds,
  type SessionListLookupResult,
} from './session-list-cache.js'
import { TERMINAL_CALLS, TERMINAL_STREAMS } from './terminal-policy.js'
import type { LocalTypertGateway, TypertRpcResult } from './typert-gateway-contract.js'
import { MOVED_UNARY_ENDPOINTS } from './typert-unary-compat.js'
import { assertAllowedWorkspacePath } from './workspace-path-guard.js'

const endpointSchema = z.string().min(1).max(128).regex(/^(?:\$events(?:\/result)?|[A-Za-z0-9_$.-]+\/[A-Za-z0-9_$.-]+)$/)
const archivedFilterSchema = z.enum(sessionListArchivedFilters)

const cardActionSchema = z.object({ args: z.object({
  agentId: z.string().min(1).max(4096),
  cardId: z.string().min(1).max(4096),
  verb: z.enum(['enable', 'dismiss']),
}).strict() }).strict()

export const callSchema = z.object({
  endpoint: endpointSchema,
  payload: z.unknown(),
  archivedFilter: archivedFilterSchema.optional(),
  sessionListScope: z.strictObject({
    workspaceId: z.string().min(1).max(128).refine(id => id.trim() === id && !id.includes('\0')).optional(),
    limit: z.number().int().min(1).max(SESSION_LIST_ROW_BUDGET).optional(),
  }).optional(),
}).strict()

export const streamOpenSchema = z.object({
  streamId: z.string().min(1).max(128),
  endpoint: endpointSchema,
  payload: z.unknown(),
  transferFrames: z.boolean().optional(),
}).strict()

export const streamCloseSchema = z.object({ streamId: z.string().min(1).max(128) }).strict()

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

const directoryListSchema = z.object({
  path: z.string().min(1).max(4096).optional(),
}).strict()

export const DEFAULT_CALL_TIMEOUT_MS = 60_000
const SPEECH_TRANSCRIBE_TIMEOUT_MS = 3 * 60_000
const COMMAND_EXECUTE_TIMEOUT_MS = 30 * 60_000

export const SESSION_LIST_INVALIDATING_ENDPOINTS = new Set([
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

export const SESSION_LIST_INVALIDATING_EVENTS = new Set([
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

export const allowedEndpoints = new Set<string>(HARNESS_REMOTE_ALLOWLIST)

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

export interface HarnessForwardedEventsObserver {
  onStreamOpened?(): void
  onFrame(frame: unknown): void
  onEventResult?(eventId: string, outcomeKind?: string): void
  onDsBotCall?(body: { endpoint: string; payload?: Record<string, unknown> | null }, botResult: unknown): void
  onStreamClosed?(): void
}

export interface ValidatedDsBotBody {
  readonly endpoint: string
  readonly payload: Record<string, unknown> | null
}

const STREAM_ONLY_ENDPOINT_ERRORS: ReadonlyMap<string, string> = new Map([
  ['speech/follow', 'Use a stream for this speech endpoint.'],
  ['deviceHub/presence', 'Use a stream for this device endpoint.'],
  ['dsBot/feed', 'Use a stream for this DS Bot feed endpoint.'],
])

const NON_STREAM_EXACT_ERRORS: ReadonlyMap<string, string> = new Map([
  ['directoryPicker/createDirectory', 'Folder creation is not a stream.'],
  ['workspace/create', 'Creation endpoints are not streams.'],
  ['session/create', 'Creation endpoints are not streams.'],
  ['schedule/create', 'Creation endpoints are not streams.'],
  ['agentTeams/setEnabled', 'Agent team configuration endpoints are not streams.'],
  ['workspaceFiles/search', 'Workspace search is not a stream.'],
  ['dsBot/call', 'This DS Bot endpoint is not a stream.'],
])

const SETTINGS_MUTATION_ENDPOINTS = new Set([
  'settings/update',
  'settings/replace',
  'settings/mutate',
])

const COMPACTABLE_HISTORY_ENDPOINTS = new Set([
  'session/page',
  'session/events',
  'session/history',
  'subagent/history',
])

export function resolveCallTimeoutMs(endpoint: string): number {
  if (endpoint === 'speech/transcribe') return SPEECH_TRANSCRIBE_TIMEOUT_MS
  if (endpoint === 'commands/execute') return COMMAND_EXECUTE_TIMEOUT_MS
  return DEFAULT_CALL_TIMEOUT_MS
}

export function assertUnaryEndpointAllowed(endpoint: string): void {
  if (streamOnlyCalls.includes(endpoint)) {
    throw new RpcError('METHOD_NOT_ALLOWED', 'Use a stream for this endpoint.')
  }
  if (TERMINAL_STREAMS.has(endpoint)) {
    throw new RpcError('METHOD_NOT_ALLOWED', 'Use a stream for this terminal endpoint.')
  }
  const message = STREAM_ONLY_ENDPOINT_ERRORS.get(endpoint)
  if (message !== undefined) {
    throw new RpcError('METHOD_NOT_ALLOWED', message)
  }
}

export function assertStreamEndpointAllowed(endpoint: string): void {
  if (unaryOnlyCalls.includes(endpoint) || MOVED_UNARY_ENDPOINTS.has(endpoint)) {
    throw new RpcError('METHOD_NOT_ALLOWED', 'This endpoint is not a stream.')
  }
  const exactMessage = NON_STREAM_EXACT_ERRORS.get(endpoint)
  if (exactMessage !== undefined) {
    throw new RpcError('METHOD_NOT_ALLOWED', exactMessage)
  }
  if (endpoint.startsWith('pluginManager/')) {
    throw new RpcError('METHOD_NOT_ALLOWED', 'Plugin management endpoints are not streams.')
  }
  if (endpoint.startsWith('cotTranslation/')) {
    throw new RpcError('METHOD_NOT_ALLOWED', 'Translation endpoints are not streams.')
  }
  if (endpoint.startsWith('settings/')) {
    throw new RpcError('METHOD_NOT_ALLOWED', 'Settings endpoints are not streams.')
  }
  if (TERMINAL_CALLS.has(endpoint)) {
    throw new RpcError('METHOD_NOT_ALLOWED', 'This terminal endpoint is not a stream.')
  }
  if (endpoint.startsWith('speech/') && endpoint !== 'speech/follow') {
    throw new RpcError('METHOD_NOT_ALLOWED', 'This speech endpoint is not a stream.')
  }
  if (endpoint.startsWith('deviceHub/') && endpoint !== 'deviceHub/presence') {
    throw new RpcError('METHOD_NOT_ALLOWED', 'This device endpoint is not a stream.')
  }
}

export function validateAndSanitizeDsBotCall(payload: unknown): {
  payload: unknown
  validatedDsBotBody: ValidatedDsBotBody
} {
  const root = record(payload)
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
  return {
    validatedDsBotBody: nextBotArgs,
    payload: wrappedArgs !== undefined ? { args: nextBotArgs } : nextBotArgs,
  }
}

export function isSettingsMutationEndpoint(endpoint: string): boolean {
  return SETTINGS_MUTATION_ENDPOINTS.has(endpoint)
}

export function validateSettingsMutation(payload: unknown, remoteSettingsEntryId?: string): { args: Record<string, unknown> } {
  const args = parseStrictArgsEnvelope(payload, 'Invalid settings mutation request.')
  if (Object.hasOwn(args, 'request') || Object.hasOwn(args, '_request')) {
    throw new RpcError('INVALID_MESSAGE', 'Invalid settings mutation request.')
  }
  if (typeof args.ns !== 'string' || args.ns.length === 0) {
    throw new RpcError('INVALID_MESSAGE', 'Invalid settings mutation request.')
  }
  // Settings writes are keyed by the profile entry id, which may have
  // been renamed independently of the package or bundle name.
  if (args.ns === remoteSettingsEntryId || args.ns === 'ds-harness-remote' || args.ns === 'dsh-remote' || args.ns === 'ds-remote') {
    throw new RpcError('PERMISSION_DENIED', 'Remote access settings can only be changed locally on the Host.')
  }
  return { args }
}

export async function handleDirectoryCreate(payload: unknown): Promise<TypertRpcResult> {
  const args = parseStrictArgsEnvelope(payload, 'Invalid parent path or folder name.')
  const keys = Reflect.ownKeys(args)
  if (keys.length !== 2 || !Object.hasOwn(args, 'path') || !Object.hasOwn(args, 'name')) {
    throw new RpcError('INVALID_MESSAGE', 'Invalid parent path or folder name.')
  }
  return { ok: true, value: await createHostChildDirectory(args.path, args.name) }
}

export async function prepareWorkspaceCreate(payload: unknown): Promise<{ args: { request: Record<string, unknown> } }> {
  const request = parseStrictRequestEnvelope(payload, 'Invalid workspace creation request.')
  const folder = typeof request.path === 'string' ? request.path : ''
  await ensureHostWorkspaceDirectory(folder)
  return { args: { request } }
}

export async function prepareSessionCreate(payload: unknown): Promise<{ args: { request: Record<string, unknown> } }> {
  const request = parseStrictRequestEnvelope(payload, 'Invalid session creation request.')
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
  return { args: { request } }
}

/** Validate one untrusted create request, then delegate to the Host schedule service. */
export async function createScheduleRecord(
  schedule: ScheduleCreateService | undefined,
  payload: unknown,
): Promise<TypertRpcResult> {
  if (schedule === undefined) {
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
    const created = await schedule.create(sessionId, request, AbortSignal.timeout(60_000))
    return { ok: true, value: created }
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

export async function listDirectoryFallback(payload: unknown, signal: AbortSignal): Promise<TypertRpcResult> {
  const args = parseStrictArgsEnvelope(payload, 'Invalid directory listing request.')
  const parsed = directoryListSchema.safeParse(args)
  if (!parsed.success) {
    throw new RpcError('INVALID_MESSAGE', 'Invalid directory listing request.')
  }
  return { ok: true, value: { ...await listRemoteDirectory(parsed.data.path, signal), canCreateDirectory: true } }
}

// Only the current Host proposal can identify the target. Never substitute
// a direct plugin mutation for Core's decision and durable receipt.
export async function checkCardAction(
  gateway: LocalTypertGateway,
  lifetimeSignal: AbortSignal,
  payload: unknown,
): Promise<void> {
  const parsed = cardActionSchema.safeParse(payload)
  if (!parsed.success) throw new RpcError('INVALID_MESSAGE', 'Invalid official recommendation action.')
  const { agentId, cardId, verb } = parsed.data.args
  const snapshot = await gateway.dispatch('session/projections', {
    args: { request: { sessionId: agentId } },
  }, AbortSignal.any([lifetimeSignal, AbortSignal.timeout(60_000)]))
  const view = snapshot.ok && isRecord(snapshot.value) ? snapshot.value : undefined
  const cards = isRecord(view?.values) ? view.values.actionCards : undefined
  const proposals = isRecord(cards) ? cards.proposals : undefined
  const card = isRecord(proposals) && Object.hasOwn(proposals, cardId) ? proposals[cardId] : undefined
  if ((view?.kind !== undefined && view.kind !== 'sequenced') || !Number.isSafeInteger(view?.asOfSeq)
    || !isRecord(card) || card.cardId !== cardId || card.action !== 'enable_official_plugin'
    || !isRecord(card.details) || typeof card.details.name !== 'string') {
    throw new RpcError('PERMISSION_DENIED', 'Cannot verify this official recommendation on the Host.')
  }
  if (verb === 'enable') await checkBundleTarget(gateway, 'name', card.details.name, true)
}

export async function checkPluginManagement(
  gateway: LocalTypertGateway,
  endpoint: string,
  payload: unknown,
): Promise<void> {
  if (endpoint === 'pluginManager/updateBundle') {
    await checkRemoteBundleUpdate(gateway, payload)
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
  await checkBundleTarget(gateway, key, parsed.data.args[key])
}

async function checkBundleTarget(
  gateway: LocalTypertGateway,
  key: 'id' | 'name',
  target: unknown,
  recommendation = false,
): Promise<void> {
  const plugin = key === 'id'
  const result = await gateway.dispatch(plugin ? 'pluginManager/listPlugins' : 'pluginManager/listBundles', { args: {} }, AbortSignal.timeout(60_000))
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
async function checkRemoteBundleUpdate(gateway: LocalTypertGateway, payload: unknown): Promise<void> {
  const parsed = z.object({
    args: z.object({
      name: z.string().min(1).max(4096),
      version: z.string().min(1).max(256),
    }).strict(),
  }).strict().safeParse(payload)
  if (!parsed.success) throw new RpcError('INVALID_MESSAGE', 'Invalid plugin update request.')
  const result = await gateway.dispatch('pluginManager/listBundles', { args: {} }, AbortSignal.timeout(60_000))
  if (!result.ok || !Array.isArray(result.value)) throw new RpcError('PERMISSION_DENIED', 'Cannot verify the Host plugin inventory.')
  const row = result.value.find(value => isRecord(value) && value.name === parsed.data.args.name)
  if (!isRecord(row) || row.readOnlyReason !== undefined || row.updatable !== true) {
    throw new RpcError('PERMISSION_DENIED', 'The Host plugin cannot be updated remotely.')
  }
  if (remoteOwnedBundleRow(row, false)) {
    throw new RpcError('PERMISSION_DENIED', 'The Remote plugin can only be updated locally on the Host.')
  }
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
  return gateway.dispatch('commands/execute', args, signal)
}

export async function dispatchWithEndpointFallback(
  gateway: LocalTypertGateway,
  endpoint: string,
  nativePayload: unknown,
  signal: AbortSignal,
  harnessVersion?: string,
  workspaceHostId?: string,
): Promise<TypertRpcResult> {
  if (hasWorkspaceLocation(harnessVersion)) {
    if (endpoint === 'session/search') return collectSessionSearch(gateway, nativePayload, signal)
    if (endpoint.startsWith('workspaceFiles/')) nativePayload = locatedFilePayload(nativePayload, workspaceHostId)
  }
  if (endpoint === 'session/initializeDefaultModel' || endpoint === 'models/initializeDefaultModel') {
    // Select the native endpoint before invoking the mutation. Any failure is final.
    const nativeEndpoint = hasModelsNamespace(harnessVersion)
      ? 'models/initializeDefaultModel'
      : 'session/initializeDefaultModel'
    return gateway.dispatch(nativeEndpoint, nativePayload, signal)
  }
  if (endpoint === 'session/page' && sessionPageEndpoint(harnessVersion) === 'session/events') {
    return gateway.dispatch('session/events', nativePayload, signal)
  }
  const fallbackEndpoint = COMPATIBLE_ENDPOINT_FALLBACKS.get(endpoint)
  if (fallbackEndpoint === undefined) {
    return gateway.dispatch(endpoint, nativePayload, signal)
  }
  return dispatchWithUnavailableAlias(gateway, endpoint, fallbackEndpoint, nativePayload, signal)
}

async function dispatchWithUnavailableAlias(
  gateway: LocalTypertGateway,
  endpoint: string,
  fallbackEndpoint: string,
  nativePayload: unknown,
  signal: AbortSignal,
): Promise<TypertRpcResult> {
  let primaryResult: TypertRpcResult | undefined
  let primaryError: unknown
  try {
    primaryResult = await gateway.dispatch(endpoint, nativePayload, signal)
    if (signal.aborted || primaryResult.ok || primaryResult.error.code !== 'gateway/invocation-unavailable') {
      return primaryResult
    }
  } catch (error) {
    if (signal.aborted || gateway.failure(error).code !== 'gateway/invocation-unavailable') {
      throw error
    }
    primaryError = error
  }

  try {
    const fallbackResult = await gateway.dispatch(fallbackEndpoint, nativePayload, signal)
    if (!fallbackResult.ok && fallbackResult.error.code === 'gateway/invocation-unavailable') {
      if (primaryResult !== undefined) return primaryResult
      throw primaryError
    }
    return fallbackResult
  } catch (error) {
    if (gateway.failure(error).code === 'gateway/invocation-unavailable') {
      if (primaryResult !== undefined) return primaryResult
      throw primaryError
    }
    throw error
  }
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
export async function normalizeSessionAttachmentPayload(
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

  const pagedRef = await findAttachmentInPagedJournal(gateway, sessionId, attachmentId, signal, pageEndpoint)
  if (pagedRef !== undefined) return pagedRef

  if (pageEndpoint === 'session/events') return undefined
  // Fallback to session/history for older 0.2.x shapes
  try {
    const result = await gateway.dispatch('session/history', { args: { request: { sessionId, maxMessages: 200 } } }, signal)
    const reference = extractAttachmentReference(result, attachmentId)
    if (reference !== undefined) return reference
  } catch {}

  return undefined
}

async function findAttachmentInPagedJournal(
  gateway: LocalTypertGateway,
  sessionId: string,
  attachmentId: string,
  signal: AbortSignal,
  pageEndpoint: 'session/page' | 'session/events',
): Promise<Record<string, unknown> | undefined> {
  let beforeSeq: number | undefined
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
      const next = nextJournalBeforeSeq(result, beforeSeq)
      if (next === undefined) break
      beforeSeq = next
    } catch {
      break
    }
  }
  return undefined
}

function nextJournalBeforeSeq(result: TypertRpcResult, currentBeforeSeq: number | undefined): number | undefined {
  if (result.ok !== true || !isRecord(result.value) || result.value.hasMore !== true) return undefined
  const oldest = Array.isArray(result.value.records) ? result.value.records[0] : undefined
  const next = result.value.beforeSeq ?? oldest?.event?.seq
  if (!Number.isSafeInteger(next) || next <= 0) return undefined
  if (currentBeforeSeq !== undefined && next >= currentBeforeSeq) return undefined
  return next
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
  for (const item of records) {
    const found = findImageReference(item, attachmentId, 0)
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

export interface PostProcessGatewayResultContext {
  readonly params: HarnessRemoteCallParams
  readonly nativePayload: unknown
  readonly nativeResult: TypertRpcResult
  readonly validatedDsBotBody?: ValidatedDsBotBody
  readonly sessionListLookup?: SessionListLookupResult
  readonly effectiveArchivedFilter?: HarnessRemoteCallParams['archivedFilter']
  readonly startedAt: number
  readonly signal: AbortSignal
  readonly binaryWorkspaceRead: boolean
  readonly compactHistoryEnabled: boolean
  readonly filterHistoryTools: boolean
  readonly messageFiles: MessageFileAttachments
  readonly forwardedEventsObserver?: HarnessForwardedEventsObserver
  readonly readArchivedSessionIds?: ReadArchivedSessionIds
  readonly logger?: SafeLogger
}

export async function postProcessGatewayResult(ctx: PostProcessGatewayResultContext): Promise<TypertRpcResult> {
  let nativeResult = ctx.nativeResult
  const { endpoint } = ctx.params

  if ((endpoint === 'models/catalog' || endpoint === 'session/modelCatalog') && nativeResult.ok) {
    nativeResult = { ...nativeResult, value: filterHarnessModelCatalog(nativeResult.value) }
  }
  if (ctx.validatedDsBotBody !== undefined && nativeResult.ok) {
    nativeResult = { ...nativeResult, value: sanitizeBotResponseJson(ctx.validatedDsBotBody.endpoint, nativeResult.value) }
  }
  observeRpcSideEffects(ctx, nativeResult)

  const result = endpoint === 'directoryPicker/list' && needsDirectoryFallback(nativeResult)
    ? await listDirectoryFallback(ctx.params.payload, ctx.signal)
    : filterRemotePluginInventory(endpoint, nativeResult)

  const durationMs = Math.round(performance.now() - ctx.startedAt)
  ctx.logger?.debug('harness remote call ok', { endpoint, durationMs })

  if (endpoint === 'directoryPicker/list' && result.ok && isRecord(result.value)) {
    return { ...result, value: { ...result.value, canCreateDirectory: true } }
  }

  const filteredResult = applySessionListPostProcessing(ctx, result, durationMs)
  const compactedResult = ctx.compactHistoryEnabled && COMPACTABLE_HISTORY_ENDPOINTS.has(endpoint)
    ? compactHistory(filteredResult, ctx.filterHistoryTools && endpoint !== 'session/events')
    : filteredResult

  // The native 0.2.x workspace APIs return binary payloads as Uint8Array.
  // Remote calls cross a JSON-only encrypted frame, so keep the wire
  // contract stable by converting only the two bounded preview responses
  // to canonical base64. (Codex/ACP workspace bridges already return the
  // wire shape and are left unchanged.)
  return normalizeWorkspaceBinaryResult(endpoint, compactedResult, ctx.binaryWorkspaceRead)
}

function observeRpcSideEffects(ctx: PostProcessGatewayResultContext, nativeResult: TypertRpcResult): void {
  if (!nativeResult.ok) return
  const { endpoint } = ctx.params
  if (endpoint === 'session/page' || endpoint === 'session/events') {
    const sessionId = journalSessionId(ctx.nativePayload)
    if (sessionId !== undefined) ctx.messageFiles.observe(sessionId, nativeResult.value)
  }
  if (endpoint === '$events/result' && ctx.forwardedEventsObserver?.onEventResult !== undefined) {
    const args = typertArgsEnvelope(record(ctx.params.payload))
    const eventId = typeof args.eventId === 'string' && args.eventId.length > 0 ? args.eventId : undefined
    const outcomeKind = isRecord(args.outcome) && typeof args.outcome.kind === 'string' ? args.outcome.kind : undefined
    if (eventId !== undefined) {
      try {
        ctx.forwardedEventsObserver.onEventResult(eventId, outcomeKind)
      } catch {
        // Read-only event observation must never disrupt RPC settlement.
      }
    }
  }
  if (ctx.validatedDsBotBody !== undefined && isRecord(nativeResult.value) && ctx.forwardedEventsObserver?.onDsBotCall !== undefined) {
    try {
      ctx.forwardedEventsObserver.onDsBotCall(ctx.validatedDsBotBody, nativeResult.value)
    } catch {
      // Read-only event observation must never disrupt RPC settlement.
    }
  }
}

function applySessionListPostProcessing(
  ctx: PostProcessGatewayResultContext,
  result: TypertRpcResult,
  durationMs: number,
): TypertRpcResult {
  const { endpoint } = ctx.params
  const archivedSessionIds = endpoint === 'session/list' && ctx.sessionListLookup === undefined
    ? readArchivedSessionIdsSafe(ctx.readArchivedSessionIds)
    : undefined
  const filteredResult = ctx.sessionListLookup !== undefined
    ? result
    : filterSessionListProjections(
        endpoint,
        result,
        endpoint === 'session/list'
          ? { archivedSessionIds, archivedFilter: ctx.effectiveArchivedFilter }
          : undefined,
      )
  if (endpoint === 'session/list') {
    ctx.logger?.debug('harness session/list completed', {
      durationMs,
      scanDurationMs: ctx.sessionListLookup?.scanDurationMs ?? durationMs,
      cache: ctx.sessionListLookup?.cache ?? 'miss',
      scannedCount: ctx.sessionListLookup?.scannedCount ?? countSessionListRows(result),
      returnedCount: ctx.sessionListLookup?.returnedCount ?? countSessionListRows(filteredResult),
      ok: filteredResult.ok,
    })
  }
  return filteredResult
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
