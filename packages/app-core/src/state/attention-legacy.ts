import {
  MAX_ATTENTION_ITEMS,
  MAX_ATTENTION_SUMMARY_CHARS,
  MAX_ATTENTION_TITLE_CHARS,
  compareAttentionItems,
  type AttentionBackend,
  type AttentionItem,
  type AttentionStatus,
} from '@ds-harness-remote/protocol'
import type { SessionHandoffOrigin } from '../lib/handoff-preview'
import { isAcpManagedBackend } from '../lib/workspace-key'
import { resolveSessionDisplayTitle, resolveSubagentRosterTitle } from '../screens/session-title'
import type { BotEntry, BotObject, BotRoom, BotState } from '../services/bot-catalog'
import type { ChatItem, RemoteSession, WorkspaceView } from '../types'
import {
  attentionFallbackTitle,
  isBareSessionId,
  trimSnippet,
} from './attention-text'

export interface LegacyAttentionSources {
  sessions?: readonly RemoteSession[]
  sessionLifecycles?: Readonly<Record<string, { seq?: number; running?: boolean; turn?: string; finished?: 'completed' | 'failed' }>>
  messages?: Readonly<Record<string, readonly ChatItem[]>>
  workspaces?: readonly WorkspaceView[]
  botState?: BotState
  ackedIds?: ReadonlySet<string> | readonly string[]
  /** Optional locally observed `completed_unread` session IDs from running -> idle transitions. */
  completedSessionIds?: ReadonlySet<string>
  handoffOrigins?: Readonly<Record<string, SessionHandoffOrigin>>
  now?: number
}

interface BotLookupIndex {
  botSessionIds: Set<string>
  botsById: Map<string, BotEntry>
  roomsById: Map<string, BotRoom>
  botsBySession: Map<string, BotEntry>
  roomsBySession: Map<string, BotRoom>
  botsByQuestionKey: Map<string, BotEntry>
  roomsByQuestionKey: Map<string, BotRoom>
}

type BotWorkEntity = Pick<BotEntry | BotRoom, 'sessionId' | 'name' | 'preview'>
type LegacySessionLifecycle = NonNullable<LegacyAttentionSources['sessionLifecycles']>[string]

interface ResolvedSessionAttentionStatus {
  itemId: string
  status: AttentionStatus
  summary?: string
}

interface AgentDerivationContext {
  lifecycles: NonNullable<LegacyAttentionSources['sessionLifecycles']>
  messagesMap: NonNullable<LegacyAttentionSources['messages']>
  workspaceBySession: ReadonlyMap<string, WorkspaceView>
  handoffOrigins?: LegacyAttentionSources['handoffOrigins']
  botIndex?: BotLookupIndex
  acked: ReadonlySet<string>
  completedSessionIds: ReadonlySet<string>
  sessions: readonly RemoteSession[]
  now: number
}

const RESOLVED_APPROVAL_STATUSES: ReadonlySet<string> = new Set(['resolved', 'approved', 'rejected', 'cancelled'])
const TERMINAL_WORK_STATUSES: ReadonlySet<string> = new Set(['idle', 'done', 'completed', 'stopped', 'failed'])

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function mapSessionBackend(backend?: string): { backend: AttentionBackend; acpAdapter?: string } {
  const normalized = (backend ?? 'harness').trim().toLowerCase()
  if (normalized === 'codex') return { backend: 'codex' }
  if (normalized === 'harness' || normalized === '') return { backend: 'harness' }
  if (isAcpManagedBackend(normalized)) {
    return { backend: 'acp', acpAdapter: normalized }
  }
  return { backend: 'acp', acpAdapter: normalized }
}

function isPendingChatApproval(
  session: RemoteSession,
  item: ChatItem,
): item is Extract<ChatItem, { kind: 'approval' }> {
  if (item.kind !== 'approval' || item.outcome !== undefined) return false
  return session.backend === 'codex'
    || isAcpManagedBackend(session.backend)
    || item.frameRpcId !== undefined
}

function isPendingChatQuestion(
  item: ChatItem,
): item is Extract<ChatItem, { kind: 'question' }> {
  return item.kind === 'question' && item.outcome === undefined && item.questionState !== 'continued'
}

function latestAssistantSnippet(items: readonly ChatItem[]): string | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (item?.kind === 'message' && item.role === 'assistant') {
      const snippet = trimSnippet(item.text, MAX_ATTENTION_SUMMARY_CHARS)
      if (snippet !== undefined) return snippet
    }
  }
  return undefined
}

function validBotTitle(name: string | undefined, ...sessionIds: ReadonlyArray<string | undefined>): string | undefined {
  if (typeof name !== 'string') return undefined
  const trimmed = name.trim()
  if (trimmed.length === 0) return undefined
  for (const id of sessionIds) {
    if (id !== undefined && isBareSessionId(trimmed, id)) return undefined
  }
  return trimmed.slice(0, MAX_ATTENTION_TITLE_CHARS)
}

function setFirst<T>(map: Map<string, T>, key: string | undefined, value: T): void {
  if (key !== undefined && !map.has(key)) map.set(key, value)
}

function indexBotParts<T>(
  parts: readonly string[] | undefined,
  entity: T,
  botSessionIds: Set<string>,
  bySession: Map<string, T>,
  byQuestionKey?: Map<string, T>,
): void {
  for (const part of parts ?? []) {
    botSessionIds.add(part)
    setFirst(bySession, part, entity)
    if (byQuestionKey !== undefined) setFirst(byQuestionKey, part, entity)
  }
}

function buildBotLookupIndex(botState: BotState): BotLookupIndex {
  const index: BotLookupIndex = {
    botSessionIds: new Set<string>(),
    botsById: new Map<string, BotEntry>(),
    roomsById: new Map<string, BotRoom>(),
    botsBySession: new Map<string, BotEntry>(),
    roomsBySession: new Map<string, BotRoom>(),
    botsByQuestionKey: new Map<string, BotEntry>(),
    roomsByQuestionKey: new Map<string, BotRoom>(),
  }

  for (const bot of botState.bots) {
    setFirst(index.botsById, bot.id, bot)
    setFirst(index.botsByQuestionKey, bot.id, bot)
    if (bot.sessionId) index.botSessionIds.add(bot.sessionId)
    setFirst(index.botsBySession, bot.sessionId, bot)
    setFirst(index.botsByQuestionKey, bot.sessionId, bot)
    indexBotParts(bot.parts, bot, index.botSessionIds, index.botsBySession, index.botsByQuestionKey)
  }
  for (const room of botState.rooms) {
    setFirst(index.roomsById, room.id, room)
    setFirst(index.roomsByQuestionKey, room.id, room)
    if (room.sessionId) index.botSessionIds.add(room.sessionId)
    setFirst(index.roomsBySession, room.sessionId, room)
    setFirst(index.roomsByQuestionKey, room.sessionId, room)
    indexBotParts(room.parts, room, index.botSessionIds, index.roomsBySession, index.roomsByQuestionKey)
    indexBotParts(room.ownParts, room, index.botSessionIds, index.roomsBySession)
  }
  for (const agent of botState.agents) {
    for (const sid of agent.sessions ?? []) index.botSessionIds.add(sid)
  }
  return index
}

function botSessionTitle(botIndex: BotLookupIndex, sessionId: string, botId?: string, roomId?: string): string {
  const candidates = [
    roomId ? botIndex.roomsById.get(roomId) : undefined,
    botId ? botIndex.botsById.get(botId) : undefined,
    botIndex.roomsBySession.get(sessionId),
    botIndex.botsBySession.get(sessionId),
  ]
  for (const candidate of candidates) {
    const title = validBotTitle(candidate?.name, sessionId, candidate?.sessionId)
    if (title !== undefined) return title
  }
  return 'DS-Bot'
}

function botSessionPreview(botIndex: BotLookupIndex, sessionId: string): string | undefined {
  const matchedRoom = botIndex.roomsBySession.get(sessionId)
  const matchedBot = botIndex.botsBySession.get(sessionId)
  return trimSnippet(matchedRoom?.preview || matchedBot?.preview, MAX_ATTENTION_SUMMARY_CHARS)
}

function extractBotTimestamp(entry: BotObject, fallback: number): number {
  const raw = entry.updatedAt ?? entry.createdAt ?? entry.time ?? entry.timestamp
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 ? raw : fallback
}

function isTruthyWorkObject(value: Record<string, unknown>): boolean {
  if (value.running === true || value.active === true || value.busy === true) return true
  if (typeof value.status === 'string' && !TERMINAL_WORK_STATUSES.has(value.status)) return true
  return Object.keys(value).length > 0 && value.running !== false && value.active !== false
}

function isTruthyWorkEntry(value: unknown): boolean {
  if (value === true) return true
  if (typeof value === 'number') return value > 0
  if (typeof value === 'string') return value.trim().length > 0 && value !== 'idle' && value !== 'done'
  return isRecord(value) && isTruthyWorkObject(value)
}

function isPendingBotApproval(approval: unknown): approval is BotObject {
  if (!isRecord(approval)) return false
  if (approval.resolved === true || approval.answerable === false) return false
  return !(typeof approval.status === 'string' && RESOLVED_APPROVAL_STATUSES.has(approval.status))
}

function buildBotApprovalItem(approval: BotObject, botIndex: BotLookupIndex, now: number): AttentionItem | undefined {
  const roomId = nonEmptyString(approval.roomId)
  const botId = nonEmptyString(approval.botId)
  const matchedRoom = roomId !== undefined ? botIndex.roomsById.get(roomId) : undefined
  const matchedBot = botId !== undefined ? botIndex.botsById.get(botId) : undefined
  const sessionId = nonEmptyString(approval.sessionId) ?? matchedRoom?.sessionId ?? matchedBot?.sessionId
  if (!sessionId) return undefined

  const summary = trimSnippet(
    approval.summary ?? approval.reason ?? approval.title ?? approval.toolName ?? approval.tool,
    MAX_ATTENTION_SUMMARY_CHARS,
  )
  return {
    id: `legacy:bot:approval:${nonEmptyString(approval.id) ?? sessionId}`,
    backend: 'ds-bot',
    mode: 'bot',
    sessionId,
    sessionTitle: botSessionTitle(botIndex, sessionId, botId, roomId),
    status: 'waiting_approval',
    ...(summary !== undefined ? { summary } : {}),
    updatedAt: extractBotTimestamp(approval, now),
  }
}

function appendBotApprovalItems(
  approvals: readonly unknown[] | undefined,
  botIndex: BotLookupIndex,
  now: number,
  itemsById: Map<string, AttentionItem>,
  coveredBotSessions: Set<string>,
): void {
  for (const approval of approvals ?? []) {
    if (!isPendingBotApproval(approval)) continue
    const item = buildBotApprovalItem(approval, botIndex, now)
    if (item === undefined) continue
    itemsById.set(item.id, item)
    coveredBotSessions.add(item.sessionId)
  }
}

function isPendingBotQuestion(rawQuestion: unknown): rawQuestion is BotObject {
  if (!isRecord(rawQuestion) || Object.keys(rawQuestion).length === 0) return false
  return rawQuestion.answered !== true && rawQuestion.dismissed !== true && rawQuestion.resolved !== true
}

function buildBotQuestionItem(
  key: string,
  rawQuestion: BotObject,
  botIndex: BotLookupIndex,
  now: number,
): AttentionItem | undefined {
  const matchedBot = botIndex.botsByQuestionKey.get(key)
  const matchedRoom = botIndex.roomsByQuestionKey.get(key)
  const sessionId = nonEmptyString(rawQuestion.sessionId) ?? matchedRoom?.sessionId ?? matchedBot?.sessionId ?? key
  if (!sessionId) return undefined

  const summary = trimSnippet(
    rawQuestion.question ?? rawQuestion.prompt ?? rawQuestion.title ?? rawQuestion.text,
    MAX_ATTENTION_SUMMARY_CHARS,
  )
  return {
    id: `legacy:bot:question:${nonEmptyString(rawQuestion.id) ?? key}`,
    backend: 'ds-bot',
    mode: 'bot',
    sessionId,
    sessionTitle: botSessionTitle(botIndex, sessionId, matchedBot?.id, matchedRoom?.id),
    status: 'waiting_question',
    ...(summary !== undefined ? { summary } : {}),
    updatedAt: extractBotTimestamp(rawQuestion, now),
  }
}

function appendBotQuestionItems(
  questions: unknown,
  botIndex: BotLookupIndex,
  now: number,
  itemsById: Map<string, AttentionItem>,
  coveredBotSessions: Set<string>,
): void {
  if (!isRecord(questions)) return
  for (const [key, rawQuestion] of Object.entries(questions)) {
    if (!isPendingBotQuestion(rawQuestion)) continue
    const item = buildBotQuestionItem(key, rawQuestion, botIndex, now)
    if (item === undefined) continue
    itemsById.set(item.id, item)
    coveredBotSessions.add(item.sessionId)
  }
}

function appendBotWorkItems(
  workEntries: unknown,
  entitiesById: ReadonlyMap<string, BotWorkEntity>,
  now: number,
  itemsById: Map<string, AttentionItem>,
  coveredBotSessions: Set<string>,
): void {
  if (!isRecord(workEntries)) return
  for (const [entityId, entry] of Object.entries(workEntries)) {
    if (!isTruthyWorkEntry(entry)) continue
    const entity = entitiesById.get(entityId)
    const sessionId = entity?.sessionId
    if (!sessionId || coveredBotSessions.has(sessionId)) continue

    const id = `legacy:bot:running:${sessionId}`
    const preview = trimSnippet(entity.preview, MAX_ATTENTION_SUMMARY_CHARS)
    itemsById.set(id, {
      id,
      backend: 'ds-bot',
      mode: 'bot',
      sessionId,
      sessionTitle: validBotTitle(entity.name, sessionId) ?? 'DS-Bot',
      status: 'running',
      ...(preview !== undefined ? { summary: preview } : {}),
      updatedAt: isRecord(entry) ? extractBotTimestamp(entry, now) : now,
    })
    coveredBotSessions.add(sessionId)
  }
}

function findPendingChatSignals(session: RemoteSession, sessionMessages: readonly ChatItem[]): {
  pendingQuestion?: Extract<ChatItem, { kind: 'question' }>
  pendingApproval?: Extract<ChatItem, { kind: 'approval' }>
} {
  let pendingQuestion: Extract<ChatItem, { kind: 'question' }> | undefined
  let pendingApproval: Extract<ChatItem, { kind: 'approval' }> | undefined
  for (const item of sessionMessages) {
    if (pendingQuestion === undefined && isPendingChatQuestion(item)) pendingQuestion = item
    if (pendingApproval === undefined && isPendingChatApproval(session, item)) pendingApproval = item
    if (pendingQuestion !== undefined && pendingApproval !== undefined) break
  }
  return { pendingQuestion, pendingApproval }
}

function resolveFinishedSessionStatus(
  session: RemoteSession,
  lifecycle: LegacySessionLifecycle | undefined,
  sessionMessages: readonly ChatItem[],
  ctx: AgentDerivationContext,
  botSummary?: string,
): ResolvedSessionAttentionStatus | undefined {
  if (lifecycle?.finished === 'failed') {
    const itemId = `legacy:failed:${session.sessionId}`
    if (ctx.acked.has(itemId)) return undefined
    return { itemId, status: 'failed_unread', summary: latestAssistantSnippet(sessionMessages) ?? botSummary }
  }
  if (lifecycle?.finished === 'completed' || ctx.completedSessionIds.has(session.sessionId)) {
    const itemId = `legacy:completed:${session.sessionId}`
    if (ctx.acked.has(itemId)) return undefined
    return { itemId, status: 'completed_unread', summary: latestAssistantSnippet(sessionMessages) ?? botSummary }
  }
  return undefined
}

function resolveSessionAttentionStatus(
  session: RemoteSession,
  lifecycle: LegacySessionLifecycle | undefined,
  sessionMessages: readonly ChatItem[],
  ctx: AgentDerivationContext,
  botSummary?: string,
): ResolvedSessionAttentionStatus | undefined {
  const { pendingQuestion, pendingApproval } = findPendingChatSignals(session, sessionMessages)
  if (pendingQuestion !== undefined) {
    return {
      itemId: `legacy:question:${session.sessionId}:${pendingQuestion.id}`,
      status: 'waiting_question',
      summary: trimSnippet(pendingQuestion.questions?.[0]?.question, MAX_ATTENTION_SUMMARY_CHARS),
    }
  }
  if (pendingApproval !== undefined) {
    return {
      itemId: `legacy:approval:${session.sessionId}:${pendingApproval.id}`,
      status: 'waiting_approval',
      summary: trimSnippet(pendingApproval.reason ?? pendingApproval.toolName, MAX_ATTENTION_SUMMARY_CHARS),
    }
  }
  if (Boolean(lifecycle?.running ?? session.running)) {
    return {
      itemId: `legacy:running:${session.sessionId}`,
      status: 'running',
      summary: latestAssistantSnippet(sessionMessages) ?? botSummary,
    }
  }
  return resolveFinishedSessionStatus(session, lifecycle, sessionMessages, ctx, botSummary)
}

function resolveAgentSessionTitle(
  session: RemoteSession,
  sessionMessages: readonly ChatItem[],
  isBotSession: boolean,
  backend: AttentionBackend,
  mode: 'agent' | 'bot',
  ctx: AgentDerivationContext,
): string {
  const resolvedTitle = resolveSessionDisplayTitle(session, ctx.handoffOrigins?.[session.sessionId], sessionMessages)
  if (resolvedTitle !== undefined && resolvedTitle.trim().length > 0 && !isBareSessionId(resolvedTitle, session.sessionId)) {
    return resolvedTitle.trim().slice(0, MAX_ATTENTION_TITLE_CHARS)
  }
  const rosterTitle = resolveSubagentRosterTitle(session, ctx.sessions)
  if (rosterTitle !== undefined && rosterTitle.trim().length > 0 && !isBareSessionId(rosterTitle, session.sessionId)) {
    return rosterTitle.trim().slice(0, MAX_ATTENTION_TITLE_CHARS)
  }
  const fallback = isBotSession && ctx.botIndex !== undefined
    ? botSessionTitle(ctx.botIndex, session.sessionId)
    : attentionFallbackTitle({ backend, mode })
  return fallback.slice(0, MAX_ATTENTION_TITLE_CHARS)
}

function resolveSessionUpdatedAt(session: RemoteSession, now: number): number {
  return typeof session.updatedAt === 'number' && Number.isSafeInteger(session.updatedAt) && session.updatedAt > 0
    ? session.updatedAt
    : now
}

function deriveAgentSessionItem(session: RemoteSession, ctx: AgentDerivationContext): AttentionItem | undefined {
  const sessionMessages = ctx.messagesMap[session.sessionId] ?? []
  const isBotSession = (ctx.botIndex?.botSessionIds.has(session.sessionId) ?? false) || session.backend === 'ds-bot'
  const mapped = isBotSession ? { backend: 'ds-bot' as AttentionBackend } : mapSessionBackend(session.backend)
  const mode = isBotSession ? 'bot' as const : 'agent' as const
  const botSummary = isBotSession && ctx.botIndex !== undefined ? botSessionPreview(ctx.botIndex, session.sessionId) : undefined

  const resolvedStatus = resolveSessionAttentionStatus(
    session,
    ctx.lifecycles[session.sessionId],
    sessionMessages,
    ctx,
    botSummary,
  )
  if (resolvedStatus === undefined) return undefined

  const workspace = ctx.workspaceBySession.get(session.sessionId)
  return {
    id: resolvedStatus.itemId,
    backend: mapped.backend,
    ...(mapped.acpAdapter !== undefined ? { acpAdapter: mapped.acpAdapter } : {}),
    mode,
    ...(workspace?.workspaceId ? { workspaceId: workspace.workspaceId } : {}),
    ...(workspace?.title ? { workspaceLabel: workspace.title.slice(0, MAX_ATTENTION_TITLE_CHARS) } : {}),
    sessionId: session.sessionId,
    sessionTitle: resolveAgentSessionTitle(session, sessionMessages, isBotSession, mapped.backend, mode, ctx),
    status: resolvedStatus.status,
    ...(resolvedStatus.summary !== undefined ? { summary: resolvedStatus.summary } : {}),
    updatedAt: resolveSessionUpdatedAt(session, ctx.now),
  }
}

function buildWorkspaceBySessionMap(workspaces: readonly WorkspaceView[]): Map<string, WorkspaceView> {
  const workspaceBySession = new Map<string, WorkspaceView>()
  for (const ws of workspaces) {
    for (const sid of ws.sessionIds ?? []) workspaceBySession.set(sid, ws)
  }
  return workspaceBySession
}

function appendBotLegacyItems(
  botState: BotState,
  botIndex: BotLookupIndex,
  now: number,
  itemsById: Map<string, AttentionItem>,
  coveredBotSessions: Set<string>,
): void {
  appendBotApprovalItems(botState.approvals, botIndex, now, itemsById, coveredBotSessions)
  appendBotQuestionItems(botState.questions, botIndex, now, itemsById, coveredBotSessions)
  if (isRecord(botState.work)) {
    appendBotWorkItems(botState.work.bots, botIndex.botsById, now, itemsById, coveredBotSessions)
    appendBotWorkItems(botState.work.rooms, botIndex.roomsById, now, itemsById, coveredBotSessions)
  }
}

function appendAgentLegacyItems(
  sessions: readonly RemoteSession[],
  ctx: AgentDerivationContext,
  coveredBotSessions: ReadonlySet<string>,
  itemsById: Map<string, AttentionItem>,
): void {
  for (const session of sessions) {
    if (!session || typeof session.sessionId !== 'string' || session.sessionId.length === 0) continue
    if (ctx.botIndex?.botSessionIds.has(session.sessionId) && coveredBotSessions.has(session.sessionId)) continue
    const item = deriveAgentSessionItem(session, ctx)
    if (item !== undefined) itemsById.set(item.id, item)
  }
}

/**
 * Graceful legacy Host fallback: derives `AttentionItem[]` locally from `useAppStore`
 * sessions/messages/lifecycles and `useBotTeamStore` approvals/questions/work when
 * connected to an older Host without `attention.inbox.v1`.
 */
export function deriveLegacyAttentionItems(sources: LegacyAttentionSources): AttentionItem[] {
  const now = sources.now ?? Date.now()
  const acked = sources.ackedIds instanceof Set ? sources.ackedIds : new Set<string>(sources.ackedIds ?? [])
  const botIndex = sources.botState !== undefined ? buildBotLookupIndex(sources.botState) : undefined
  const itemsById = new Map<string, AttentionItem>()
  const coveredBotSessions = new Set<string>()

  if (sources.botState !== undefined && botIndex !== undefined) {
    appendBotLegacyItems(sources.botState, botIndex, now, itemsById, coveredBotSessions)
  }

  const ctx: AgentDerivationContext = {
    lifecycles: sources.sessionLifecycles ?? {},
    messagesMap: sources.messages ?? {},
    workspaceBySession: buildWorkspaceBySessionMap(sources.workspaces ?? []),
    handoffOrigins: sources.handoffOrigins,
    botIndex,
    acked,
    completedSessionIds: sources.completedSessionIds ?? new Set<string>(),
    sessions: sources.sessions ?? [],
    now,
  }
  appendAgentLegacyItems(sources.sessions ?? [], ctx, coveredBotSessions, itemsById)

  const items = [...itemsById.values()].sort(compareAttentionItems)
  return items.length > MAX_ATTENTION_ITEMS ? items.slice(0, MAX_ATTENTION_ITEMS) : items
}
