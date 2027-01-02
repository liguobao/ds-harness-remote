import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { AcpPeerBridge } from '../acp/peer-bridge.js'
import { extractText, piPromptOutcome } from '../acp/virtual-contract.js'
import type { CodexPeerBridge } from '../codex/peer-bridge.js'
import type { SafeLogger } from '../logging.js'
import { array, record, string, type JsonRecord } from '../virtual-harness-core.js'
import type { CodexObservers } from './codex-observers.js'
import type { Submission } from './codex-submissions.js'
import type { DshSession } from './dsh.js'
import { HiveFeeds, hiveId, nodeName } from './feed.js'
import type { VisitingSeat } from './guest.js'
import { bypass, confirmedCodexMode, directMode, goOptions, isOrdinaryToolPermission, type DirectMode, type ModeOption } from './modes.js'
import {
  readAcpModelCapabilities,
  type HiveEffortCapability,
  type HiveModelsCapability,
} from './models.js'
import { agentId, roomRequests, type Room } from './room.js'

export const maxDirectSessions = 8
export const hiveKey = z.string().min(1).max(256)
// ACP native ids can occupy all 256 characters before Go adds the backend.
export const hiveSessionKey = z.union([hiveKey, z.string().max(293).regex(/^(claude|acp:[a-zA-Z0-9_-]{1,32})\/.{1,256}$/)])
export const hiveFolder = z.string().min(1).max(4096)
const lang = z.string().max(32).optional()
// Go echoes the option id from permission.request. Older clients send only
// the kind. Never pass a client-supplied option id to an ACP process.
const onceDecision = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('allow-once'), optionId: z.literal('allow-once').optional() }).strict(),
  z.object({ kind: z.literal('reject'), optionId: z.literal('reject').optional(), message: z.string().max(1024).optional() }).strict(),
])

export const hiveRequest = z.discriminatedUnion('op', [
  ...roomRequests,
  // Go sends discovery hints. Remote only lists ready backends and never scans PATH or WSL.
  z.object({ op: z.literal('list'), only: z.array(hiveKey).max(64).optional(), lang, refresh: z.boolean().optional(),
    mode: z.enum(['fast', 'full']).optional(), wsl: z.boolean().optional() }).strict(),
  z.object({ op: z.literal('sessions'), backend: agentId, lang, cwd: hiveFolder.optional() }).strict(),
  z.object({ op: z.literal('preview'), backend: agentId, sessionId: hiveKey, cwd: hiveFolder.optional(),
    limit: z.number().int().positive().optional() }).strict(),
  z.object({ op: z.literal('frames'), node: nodeName, frames: z.unknown() }).strict(),
  z.object({ op: z.literal('open'), backend: agentId, lang, mode: directMode.optional(), feed: z.literal(true), target: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('create'), cwd: hiveFolder.optional() }).strict(),
    z.object({ kind: z.literal('resume'), sessionId: hiveKey, cwd: hiveFolder.optional() }).strict(),
  ]) }).strict(),
  z.object({ op: z.literal('mode'), key: hiveSessionKey, mode: directMode }).strict(),
  z.object({ op: z.literal('capabilities'), key: hiveSessionKey, refreshModels: z.boolean().optional() }).strict(),
  z.object({ op: z.literal('model-menu'), backend: agentId, discover: z.boolean().optional(),
    refresh: z.boolean().optional(), lang }).strict(),
  z.object({ op: z.literal('model'), key: hiveSessionKey, model: z.string().min(1).max(256) }).strict(),
  z.object({ op: z.literal('effort'), key: hiveSessionKey, effort: z.string().min(1).max(128).nullable() }).strict(),
  z.object({ op: z.literal('attach'), key: hiveSessionKey, feed: z.literal(true) }).strict(),
  z.object({ op: z.literal('close'), key: hiveSessionKey }).strict(),
  z.object({ op: z.literal('submit'), key: hiveSessionKey, placement: z.literal('turn').optional(),
    input: z.object({ text: z.string().min(1).max(64 * 1024), clientMessageId: hiveKey }).strict() }).strict(),
  z.object({ op: z.literal('cancel'), key: hiveSessionKey, target: z.object({ instanceId: hiveKey, turnToken: z.number().int() }).strict().optional() }).strict(),
  z.object({ op: z.literal('ask-answer'), key: hiveSessionKey, ask: hiveKey, option: z.enum(['allow-once', 'reject']),
    text: z.string().max(1024).optional() }).strict(),
  z.object({ op: z.literal('permission'), key: hiveSessionKey, requestId: hiveKey, decision: onceDecision }).strict(),
])

export const hiveEnvelope = z.object({ args: z.object({ request: hiveRequest }).strict() }).strict()
export const ownerSubscription = z.object({
  args: z.object({ request: z.object({ key: hiveSessionKey }).strict() }).strict(),
}).strict()
export const hiveSubscription = z.object({
  args: z.object({
    request: z.object({
      node: nodeName,
      hiveOnly: z.boolean().optional(),
    }).strict(),
  }).strict(),
}).strict()

export type HiveRequest = z.infer<typeof hiveRequest>
export type OpenTarget = Extract<HiveRequest, { op: 'open' }>['target']
export type RoomSeatChangeRequest = Extract<HiveRequest, { op: 'room-seat-remove' | 'room-seat-rebind' }>
export type Peer = Pick<CodexPeerBridge, 'call' | 'openStream' | 'closeStream' | 'respond'> & Partial<Pick<CodexPeerBridge, 'readHiveHistory' | 'probeHiveDesktop' | 'hiveRevision' | 'startHiveTurn' | 'resumeHiveThread'>>
export type Claim = NonNullable<ReturnType<CodexObservers['claim']>>
export type AcpPeer = Pick<AcpPeerBridge, 'hasStreamFor' | 'call' | 'callHive' | 'openStream' | 'closeStream' | 'respond'>
  & Partial<Pick<AcpPeerBridge, 'backendVersions'>>
export interface Agent { id: string; label: string; acp?: string }

export class ModeUnavailable extends Error {}
export class RoomLimit extends Error {}
export class ModelChangeRefused extends Error {
  constructor(readonly reason: 'unavailable' | 'busy' = 'unavailable') { super(reason) }
}

function modeRejectionMemberIndex(request: JsonRecord, field: string, member: number, key: unknown) {
  if (field !== 'modes') return member
  if (Array.isArray(request.agents)) return request.agents.indexOf(key)
  // A seat with its own members[].mode ignores modes[agent], so name one that uses the modes entry.
  return array(request.members).findIndex(seat => {
    const entry = record(seat)
    return entry.agent === key && entry.mode === undefined
  })
}

function rejectionHint(
  request: JsonRecord,
  operation: string,
  field: string,
  issue: z.core.$ZodIssue,
): string {
  const reason = issue.code
  // members[] carries the same per-seat fields as the legacy agents[]/modes pairs.
  const member = field === 'members' && typeof issue.path[3] === 'number' ? issue.path[3] : -1
  const memberKey = member >= 0 ? issue.path[4] : undefined
  if (field === 'decision' || (operation === 'ask-answer' && field === 'option')) {
    return 'This Host supports Allow once or Reject. Answer each pending request separately.'
  }
  if (field === 'mode' || field === 'modes' || memberKey === 'mode') {
    const index = modeRejectionMemberIndex(request, field, member, issue.path[3])
    return (index >= 0 ? `Member #${index + 1}: ` : '') + 'Choose a supported permission mode. Use Default for ACP or DSH and Auto for Codex.'
  }
  if ((field === 'agents' || field === 'members' || field === 'first') && reason === 'too_big' && member < 0) {
    return `Select at most ${issue.maximum} members.`
  }
  if (member >= 0 && reason === 'too_big') {
    // A per-seat string (name/cwd/model/effort/session) hit its own max(), not the seat count.
    return `Shorten Member #${member + 1}'s ${string(memberKey) ?? 'field'} to ${issue.maximum} characters or fewer.`
  }
  if (field === 'text' && reason === 'too_big') {
    return `Shorten the room message to ${issue.maximum} characters or fewer.`
  }
  if (field === 'cwd' || field === 'folders' || memberKey === 'cwd') {
    return 'Select an existing workspace on the host.'
  }
  if (reason === 'custom' && issue.message === 'provide agents or members') {
    return 'Use agents or members for the seats of a new room.'
  }
  if (field === 'placement') {
    return 'Wait for the current turn to finish before sending another message.'
  }
  if (field === 'feed') {
    return 'Reconnect to Hive in DSH Go before opening this session.'
  }
  if (issue.code === 'unrecognized_keys' && (
    (operation === 'room-say' && issue.keys.includes('files')) || (operation === 'submit' && issue.keys.includes('images'))
  )) {
    return 'Only text messages are supported here.'
  }
  return 'Unsupported Agent operation or arguments.'
}

// Never echo a peer-supplied operation, unknown key, map index or Zod message.
// Only the schema's own field names and fixed classifications may leave here.
export function rejectedRequest(payload: unknown, issue: z.core.$ZodIssue, logger?: SafeLogger) {
  const request = record(record(record(payload).args).request)
  const schema = hiveRequest.options.find(option => option.shape.op.value === request.op)
  const operation = schema?.shape.op.value ?? 'unknown'
  const field = Object.keys(schema?.shape ?? {}).find(key => key === issue.path[2]) ?? 'request'
  const reason = issue.code
  const hint = rejectionHint(request, operation, field, issue)
  if (operation !== 'unknown') logger?.warn('hive request rejected', { operation, field, reason })
  return { ok: false as const, error: { code: 'unsupported', message: `${hint} [${operation}.${field}/${reason}]` } }
}

// Codex thread/list uses Unix seconds. Go reads session summaries as epoch
// milliseconds. Preserve timestamps already supplied in milliseconds.
export function goCodexUpdatedAt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 8.64e15) return undefined
  return Math.trunc(value < 1e11 ? value * 1000 : value)
}

export class Session {
  readonly key: string
  readonly instanceId: string
  // A live writer can outgrow the transport ring. Keep the original sequence
  // for reattachment until the session closes, never in its public view.
  replay?: unknown[]
  title?: string
  private answer = ''
  readonly streamId = randomUUID()
  readonly approvals = new Map<string, {
    id: string; kind: 'permission'; title: string; text?: string
    options: { id: string; kind: string; label: string }[]
  }>()
  readonly submitted = new Set<string>()
  feed: string
  nativeMode?: DirectMode
  syntheticBypass = false
  bypassGeneration = 0
  settling?: Promise<void>
  dshApproval?: Promise<boolean>
  get mode(): DirectMode | undefined {
    return this.syntheticBypass ? bypass : this.nativeMode ?? (this.agent.acp && !this.options.length ? 'default' : undefined)
  }
  readonly eligible = new Set<string>()
  readonly consumed = new Map<string, string | null>()
  options: ModeOption[] = []
  models?: HiveModelsCapability
  effort?: HiveEffortCapability
  modelsChecked = false
  modeChange: 'idle' | 'pending' | 'unconfirmed' = 'idle'
  native?: DshSession
  room?: Room
  visitor?: VisitingSeat
  seat?: string
  turn = 0
  seq = 0
  // While Codex checks a submit, reserve the writer without publishing a
  // running turn or swallowing a native turn/started from another client.
  pendingSubmit = false
  busy = false
  turnId?: string
  lastTerminal?: string | null
  submission?: Submission
  observing = false
  attempt?: string

  constructor(readonly feeds: HiveFeeds, readonly sessionId: string, readonly cwd: string, readonly agent: Agent) {
    // Go addresses a saved conversation by backend/sessionId. Keep each
    // live incarnation distinct for feed subscriptions and cancellation.
    this.key = hiveSessionKey.parse(agent.id + '/' + sessionId)
    this.instanceId = agent.id === 'dsh' ? this.key : agent.id + '/' + hiveId()
    this.feed = feeds.id + '/s/' + (agent.id === 'dsh' ? this.instanceId : randomUUID())
  }

  get canBypass() {
    // An adapter without a native picker has a local 'default' to return to.
    // Otherwise bypass must always have a confirmed mode to restore mid-turn.
    return this.agent.id === 'dsh' || (!!this.agent.acp && (!this.options.length || this.nativeMode !== undefined))
  }

  private get modeOptions() {
    return this.canBypass ? goOptions(this.options) : this.options
  }

  capabilities() {
    const options = this.modeOptions
    return {
      ...(options.length ? { modes: { current: this.mode, options }, syntheticBypass: this.syntheticBypass } : {}),
      ...(this.models?.options.length ? { models: this.models, effort: this.effort ?? { current: null, levels: [] } } : {}),
    }
  }

  modelMenu() {
    const options = this.modeOptions
    if (!this.models?.options.length) return {}
    return {
      models: { options: this.models.options },
      effort: { levels: this.effort?.levels ?? [] },
      ...(options.length ? { modes: { options } } : {}),
    }
  }

  setModels(value: unknown) {
    const next = readAcpModelCapabilities(value)
    this.modelsChecked = true
    this.models = next.models
    this.effort = next.effort
  }

  noteModelSelection(model: string | undefined, reasoningEffort?: string) {
    if (!model || !this.models?.options.length) return false
    const option = this.models.options.find(item => item.id === model)
    if (!option) return false
    const levels = option.efforts
    const previous = JSON.stringify([this.models.current, this.effort])
    this.models = { ...this.models, current: model }
    this.effort = {
      current: levels.length > 0 && reasoningEffort && levels.some(level => level.id === reasoningEffort)
        ? reasoningEffort
        : null,
      levels: levels.map(level => ({ ...level })),
    }
    return previous !== JSON.stringify([this.models.current, this.effort])
  }

  get settingsModes() {
    if (this.modeChange === 'pending') return []
    return this.modeOptions.filter(({ id }) => {
      if (id === bypass) return this.modeChange === 'idle'
      if (this.syntheticBypass && id === (this.nativeMode ?? 'default')) return true
      return !this.busy && !this.pendingSubmit && !this.approvals.size
    })
  }

  attachment() {
    if (this.agent.id !== 'dsh') this.feeds.allowAttachment(this.feed)
    return this.view()
  }

  view() {
    return { key: this.key, sessionId: this.sessionId, backendId: this.agent.id, cwd: this.cwd, feed: this.feed,
      ...(this.title ? { title: this.title } : {}),
      instanceId: this.instanceId, status: this.busy ? 'running' : 'idle',
      activeTurn: this.busy ? { turnToken: this.turn } : null,
      capabilities: this.capabilities() }
  }

  emit(type: string, body: JsonRecord = {}) {
    const event = { type, time: Date.now(), seq: ++this.seq, turn: this.turn, ...body }
    this.replay?.push(event)
    this.feeds.append(this.feed, event)
  }

  state() { this.feeds.append(this.feed, { type: 'host.state', ...this.view() }, 'state') }

  finish(kind: string) {
    this.room?.ended(this, kind === 'completed')
    this.visitor?.ended(kind === 'completed')
    this.answer = ''
    this.busy = false
    this.turnId = this.attempt = undefined
    for (const requestId of this.approvals.keys()) this.emit('permission.settled', { requestId, outcome: 'cancelled' })
    this.approvals.clear()
    this.eligible.clear()
    this.emit('turn.end', { reason: { kind } })
    this.state()
  }

  acpFrame(method: string, params: JsonRecord) {
    if (method === 'session/request_permission') {
      const tool = record(params.toolCall)
      const handle = params.requestHandle
      if (typeof handle !== 'string' || !handle || this.approvals.has(handle) || this.consumed.has(handle) ||
        (params.sessionId !== undefined && params.sessionId !== this.sessionId)) return
      if (this.busy && isOrdinaryToolPermission(params)) this.eligible.add(handle)
      this.permission(handle, tool.title, tool.toolCallId, tool.kind, params.options)
      return
    }
    if (method !== 'session/update') return
    const update = record(params.update ?? params)
    const kind = update.sessionUpdate ?? update.type
    if (kind === 'current_mode_update') {
      this.nativeMode = this.options.find(option => option.id === update.currentModeId)?.id
      this.state()
      return
    }
    if (kind === 'model_selection' || kind === 'current_model_update') {
      const selected = record(update.selected)
      const model = kind === 'model_selection' ? string(selected.model) : string(update.currentModelId)
      const reasoningEffort = kind === 'model_selection' ? string(selected.reasoningEffort) : undefined
      if (this.noteModelSelection(model, reasoningEffort)) this.state()
      return
    }
    if (!this.busy) return
    if (kind === 'agent_message_chunk' || kind === 'agent_message') {
      const delta = extractText(update)
      if (!delta) return
      this.answer = (this.answer + delta).slice(-128 * 1024)
      this.delta(String(this.turn), delta)
    } else if (kind === 'prompt_completed' || kind === 'prompt_failed') {
      if (this.answer) this.message(String(this.turn), this.answer)
      const outcome = piPromptOutcome(kind, update)
      this.finish(outcome.kind === 'completed' ? 'completed' : outcome.kind === 'aborted' ? 'cancelled' : 'failed')
    }
  }

  private permission(handle: unknown, title: unknown, callId: unknown, toolName: unknown, upstream?: unknown) {
    if (typeof handle !== 'string' || !handle || this.approvals.has(handle)) return
    const options = [
      { id: 'allow-once', kind: 'allow-once', label: 'Allow once' },
      { id: 'reject', kind: 'reject', label: 'Reject' },
    ].filter(({ kind }) => upstream === undefined || array(upstream).filter(option =>
      record(option).kind === (kind === 'allow-once' ? 'allow_once' : 'reject_once')).length === 1)
    const description = string(title)?.slice(0, 4000)
    this.approvals.set(handle, {
      id: hiveId(), kind: 'permission', title: string(toolName) ?? 'tool', text: description, options,
    })
    this.emit('permission.request', { request: { requestId: handle, toolName: string(toolName) ?? 'tool',
      callId, title: description, description, options } })
  }

  private delta(attemptId: string, text: string) {
    if (this.attempt !== attemptId) {
      this.attempt = attemptId
      this.emit('assistant.attempt.start', { attemptId, step: 1 })
    }
    this.emit('assistant.delta', { attemptId, index: 0, delta: { kind: 'text', text } })
  }

  message(attemptId: string, text: string) {
    this.room?.answer(this, text)
    if (this.visitor?.pending) this.visitor.answer = text.slice(0, 32768)
    this.emit('assistant.message', { canonical: true, attemptId, anchor: attemptId, blocks: [{ type: 'text', text }] })
  }

  frame(method: string, params: JsonRecord) {
    const turn = record(params.turn)
    const turnId = string(params.turnId) ?? string(turn.id)
    if (turnId && this.turnId && turnId !== this.turnId) return
    if (method === 'thread/settings/updated') {
      this.nativeMode = confirmedCodexMode(params)
      this.state()
    } else if (method === 'turn/started') {
      if (!this.busy) {
        if (this.replay) this.observing = true
        this.busy = true
        this.turn++
        this.emit('turn.start', { origin: 'user' })
        this.state()
      }
      this.turnId = turnId
      if (this.submission && turnId) this.submission.nativeId = turnId
    } else if (!this.observing && method.endsWith('/requestApproval') && typeof params.requestHandle === 'string') {
      this.permission(params.requestHandle, params.command ?? params.path ?? params.reason, params.itemId, method)
    } else if (method === 'serverRequest/resolved' && typeof params.requestHandle === 'string') {
      if (this.approvals.delete(params.requestHandle)) this.emit('permission.settled', { requestId: params.requestHandle, outcome: 'cancelled' })
    } else if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
      this.delta(string(params.itemId) ?? String(this.turn), params.delta)
    } else if (method === 'item/completed') {
      const item = record(params.item)
      if (item.type === 'agentMessage' && typeof item.text === 'string') {
        this.message(string(item.id) ?? this.attempt ?? String(this.turn), item.text)
      }
    } else if (method === 'turn/completed' && this.busy) {
      if (this.submission && (!turnId || turnId === this.submission.previous)) return
      this.lastTerminal = turnId
      this.finish(turn.status === 'completed' ? 'completed' : turn.status === 'interrupted' ? 'cancelled' : 'failed')
    }
  }
}
