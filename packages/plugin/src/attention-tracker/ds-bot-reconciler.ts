import type { AttentionItem, PluginRouteCallResult } from '@ds-harness-remote/protocol'
import {
  BOT_INBOX_APPROVAL_KINDS,
  BOT_INBOX_QUESTION_KINDS,
  MAX_TRACKED_TITLES,
  botApprovalItemId,
  botInboxItemId,
  botQuestionItemId,
  firstNonEmptyString,
  isBotWorkActive,
  isRecord,
  sessionItemId,
  setBoundedLru,
  truncateId,
  type AttentionInteractionInfo,
  type AttentionSessionInfo,
} from './helpers.js'

interface DsBotReconcilerHost {
  isClosed: () => boolean
  getItems: () => ReadonlyMap<string, AttentionItem>
  rememberMeta: (key: string, info: AttentionSessionInfo) => void
  onSessionCancelled: (sessionId: string) => void
  onSessionRunning: (info: AttentionSessionInfo) => void
  onSessionCompleted: (info: AttentionSessionInfo & { failed?: boolean; durationMs?: number }) => void
  onInteractionPending: (info: AttentionInteractionInfo) => void
  onInteractionResolved: (itemId: string) => void
  removeItem: (itemId: string) => void
}

const SECRET_OR_MAIL_ENDPOINTS = new Set([
  'secret-set',
  'secret-allow',
  'secret-cancel',
  'mail-send-answer',
])

const FAILED_NOTICE_KINDS = new Set(['blocked', 'error', 'failed', 'turn_failed'])
const COMPLETED_NOTICE_KINDS = new Set(['done', 'completed', 'turn_completed'])

export class DsBotReconciler {
  private readonly botNamesById = new Map<string, { name: string; sessionId: string }>()
  private readonly roomNamesById = new Map<string, { name: string; sessionId: string }>()
  private readonly titleBySessionId = new Map<string, string>()
  private readonly taskOwnerBySessionId = new Map<string, { botId: string; sessionId: string; name: string }>()
  private readonly workers = new Map<string, { sessionId: string; active: boolean }>()
  private readonly cancelledTransitions = new Set<string>()
  private readonly failedOwners = new Set<string>()
  private botWorkspaceId: string | undefined

  constructor(private readonly host: DsBotReconcilerHost) {}

  /** Observe live DS-Bot PluginRouteBridge / RPC responses without idle polling. */
  observeBotResponse(
    route: string,
    body: { endpoint: string; payload?: Record<string, unknown> | null },
    result: PluginRouteCallResult,
  ): void {
    if (this.host.isClosed() || route !== 'api/bot' || result.status !== 200) return
    if (!isRecord(result.json) || result.json.ok !== true) return
    const payload = isRecord(body.payload) ? body.payload : undefined
    this.dispatchBotEndpoint(body.endpoint, payload, result.json.value)
  }

  /** True when the given session belongs to a DS-Bot bot/room/task. */
  isBotOwnedSession(sessionId: string): boolean {
    if (sessionId.length === 0) return false
    if (this.taskOwnerBySessionId.has(sessionId)) return true
    for (const entry of this.botNamesById.values()) {
      if (entry.sessionId === sessionId) return true
    }
    for (const entry of this.roomNamesById.values()) {
      if (entry.sessionId === sessionId) return true
    }
    return false
  }

  clear(): void {
    this.botNamesById.clear()
    this.roomNamesById.clear()
    this.titleBySessionId.clear()
    this.taskOwnerBySessionId.clear()
    this.workers.clear()
    this.failedOwners.clear()
    this.cancelledTransitions.clear()
    this.botWorkspaceId = undefined
  }

  private dispatchBotEndpoint(
    endpoint: string,
    payload: Record<string, unknown> | undefined,
    value: unknown,
  ): void {
    if (endpoint === 'approval-answer') {
      this.resolveApprovalAnswer(payload)
      return
    }
    if (endpoint === 'answer-question' || endpoint === 'dismiss-question') {
      this.resolveQuestionAnswer(payload)
      return
    }
    if (endpoint === 'view-reply' || endpoint === 'dismiss-view') {
      this.resolveViewAnswer(payload)
      return
    }
    if (endpoint === 'computer-app-answer') {
      this.resolveComputerAppAnswer(payload)
      return
    }
    if (endpoint === 'learning-answer') {
      this.resolveLearningAnswer(payload)
      return
    }
    if (SECRET_OR_MAIL_ENDPOINTS.has(endpoint)) {
      this.resolveSecretOrMailAnswer(endpoint, payload)
      return
    }
    if (endpoint === 'state' && isRecord(value)) {
      this.observeBotState(value)
      return
    }
    if (endpoint === 'notices') {
      this.observeBotNotices(value)
    }
  }

  private resolveSessionIdFromPayload(payload: Record<string, unknown> | undefined): string | undefined {
    if (payload === undefined) return undefined
    if (typeof payload.sessionId === 'string') return payload.sessionId
    if (typeof payload.botId === 'string') return this.botNamesById.get(payload.botId)?.sessionId
    return undefined
  }

  private resolveInboxBySession(prefix: string, sessionId: string): void {
    for (const item of [...this.host.getItems().values()]) {
      if (item.id.startsWith(prefix) && item.sessionId === sessionId) {
        this.host.onInteractionResolved(item.id)
      }
    }
  }

  private resolveApprovalAnswer(payload: Record<string, unknown> | undefined): void {
    const approvalId = payload !== undefined && typeof payload.id === 'string' ? payload.id : undefined
    if (approvalId !== undefined) this.host.onInteractionResolved(botApprovalItemId(approvalId))
  }

  private resolveQuestionAnswer(payload: Record<string, unknown> | undefined): void {
    const sessionId = this.resolveSessionIdFromPayload(payload)
    const questionId = payload !== undefined && typeof payload.questionId === 'string' ? payload.questionId : undefined
    if (sessionId !== undefined && questionId !== undefined) {
      this.host.onInteractionResolved(botQuestionItemId(sessionId, questionId))
      return
    }
    if (sessionId !== undefined) {
      const prefix = `ds-bot:question:${sessionId}:`
      for (const id of [...this.host.getItems().keys()]) {
        if (id.startsWith(prefix)) this.host.onInteractionResolved(id)
      }
    }
  }

  private resolveViewAnswer(payload: Record<string, unknown> | undefined): void {
    const viewId = payload !== undefined && typeof payload.viewId === 'string' ? payload.viewId : undefined
    const sessionId = payload !== undefined && typeof payload.sessionId === 'string' ? payload.sessionId : undefined
    if (viewId !== undefined) {
      this.host.onInteractionResolved(botInboxItemId('view', viewId))
    } else if (sessionId !== undefined) {
      this.resolveInboxBySession('ds-bot:inbox:view:', sessionId)
    }
  }

  private resolveComputerAppAnswer(payload: Record<string, unknown> | undefined): void {
    const askId = payload !== undefined ? firstNonEmptyString(payload.askId, payload.id) : undefined
    if (askId !== undefined) {
      this.host.onInteractionResolved(botInboxItemId('computer', askId))
    }
  }

  private resolveLearningAnswer(payload: Record<string, unknown> | undefined): void {
    const proposalId = payload !== undefined ? firstNonEmptyString(payload.id) : undefined
    const sessionId = this.resolveSessionIdFromPayload(payload)
    if (proposalId !== undefined) {
      this.host.onInteractionResolved(botInboxItemId('learning', proposalId))
    } else if (sessionId !== undefined) {
      this.resolveInboxBySession('ds-bot:inbox:learning:', sessionId)
    }
  }

  private resolveSecretOrMailAnswer(endpoint: string, payload: Record<string, unknown> | undefined): void {
    const kind = endpoint === 'mail-send-answer' ? 'mail' : 'secret'
    const requestId = payload !== undefined ? firstNonEmptyString(payload.id, payload.requestId) : undefined
    const sessionId = this.resolveSessionIdFromPayload(payload)
    if (requestId !== undefined) {
      this.host.onInteractionResolved(botInboxItemId(kind, requestId))
    } else if (sessionId !== undefined) {
      this.resolveInboxBySession(`ds-bot:inbox:${kind}:`, sessionId)
    }
  }

  private observeBotState(state: Record<string, unknown>): void {
    if (typeof state.workspaceId === 'string' && state.workspaceId.length > 0) {
      this.botWorkspaceId = state.workspaceId
    }
    const workspaceId = this.botWorkspaceId

    this.reconcileBotCatalog(state, workspaceId)
    if (Array.isArray(state.bots) && Array.isArray(state.rooms)) {
      this.reconcileWorkers([...state.bots, ...state.rooms])
    }

    // Reconcile pending approvals only when the snapshot includes an approvals array.
    const work = isRecord(state.work) ? state.work : undefined
    const rawApprovals = Array.isArray(work?.approvals)
      ? work.approvals
      : Array.isArray(state.approvals)
        ? state.approvals
        : undefined
    if (rawApprovals !== undefined) {
      this.reconcileBotApprovals(rawApprovals, workspaceId)
    }

    // Reconcile pending questions only when the snapshot includes a questions record.
    if (isRecord(state.questions)) {
      this.reconcileBotQuestions(state.questions, workspaceId)
    }

    // Reconcile DS-Bot v0.4.x unified `state.inbox` items (views, secrets, connectors, mail, computer, handoff, goal, blocked, model, paused).
    if (isRecord(state.inbox) && Array.isArray(state.inbox.items)) {
      this.reconcileBotInbox(state.inbox.items, workspaceId)
    }

    // Reconcile active bot/room work when work maps are present.
    if (work !== undefined && (isRecord(work.bots) || isRecord(work.rooms))) {
      this.reconcileBotActiveWork(work, workspaceId)
    }

    this.pruneSuppressedHarnessItems()
  }

  private resolveBotTarget(
    entry: Record<string, unknown>,
    fallbackIds: readonly unknown[],
    fallbackTitle?: string,
  ): { sessionId: string; sessionTitle: string } {
    const room = typeof entry.roomId === 'string' ? this.roomNamesById.get(entry.roomId) : undefined
    const taskOwner = typeof entry.sessionId === 'string' ? this.taskOwnerBySessionId.get(entry.sessionId) : undefined
    const bot = typeof entry.botId === 'string' ? this.botNamesById.get(entry.botId) : undefined
    const lastFallback = fallbackIds[fallbackIds.length - 1]
    const sessionId = room?.sessionId
      ?? taskOwner?.sessionId
      ?? bot?.sessionId
      ?? firstNonEmptyString(...fallbackIds)
      ?? (typeof lastFallback === 'string' ? lastFallback : '')
    const sessionTitle = room?.name
      ?? taskOwner?.name
      ?? bot?.name
      ?? fallbackTitle
      ?? this.titleBySessionId.get(sessionId)
      ?? 'DS-Bot'
    return { sessionId, sessionTitle }
  }

  private resolveStalePrefixItems(prefix: string, activeIds: ReadonlySet<string>): void {
    for (const id of [...this.host.getItems().keys()]) {
      if (id.startsWith(prefix) && !activeIds.has(id)) {
        this.host.onInteractionResolved(id)
      }
    }
  }

  private registerBotTasks(botId: string, sessionId: string, name: string, tasks: unknown): void {
    if (!Array.isArray(tasks)) return
    for (const task of tasks) {
      if (isRecord(task) && typeof task.sessionId === 'string' && task.sessionId.length > 0) {
        this.taskOwnerBySessionId.set(task.sessionId, { botId, sessionId, name })
      }
    }
  }

  private reconcileBotCatalog(state: Record<string, unknown>, workspaceId: string | undefined): void {
    if (Array.isArray(state.bots)) {
      this.reconcileBotsCatalog(state.bots, workspaceId)
    }
    if (Array.isArray(state.rooms)) {
      this.reconcileRoomsCatalog(state.rooms, workspaceId)
    }
  }

  private reconcileBotsCatalog(bots: readonly unknown[], workspaceId: string | undefined): void {
    this.botNamesById.clear()
    this.taskOwnerBySessionId.clear()
    for (const entry of bots) {
      if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.sessionId !== 'string') continue
      const name = firstNonEmptyString(entry.name) ?? entry.id
      this.botNamesById.set(entry.id, { name, sessionId: entry.sessionId })
      this.rememberTitle(entry.sessionId, name)
      this.registerBotTasks(entry.id, entry.sessionId, name, entry.tasks)
      this.rememberBotMeta(entry.sessionId, name, workspaceId)
    }
  }

  private reconcileRoomsCatalog(rooms: readonly unknown[], workspaceId: string | undefined): void {
    this.roomNamesById.clear()
    for (const entry of rooms) {
      if (!isRecord(entry) || typeof entry.id !== 'string') continue
      const sessionId = typeof entry.sessionId === 'string' && entry.sessionId.length > 0 ? entry.sessionId : entry.id
      const name = firstNonEmptyString(entry.name) ?? entry.id
      this.roomNamesById.set(entry.id, { name, sessionId })
      this.rememberTitle(sessionId, name)
      this.rememberBotMeta(sessionId, name, workspaceId)
    }
  }

  private rememberBotMeta(sessionId: string, sessionTitle: string, workspaceId: string | undefined): void {
    this.host.rememberMeta(sessionItemId('ds-bot', sessionId), {
      backend: 'ds-bot',
      mode: 'bot',
      sessionId,
      sessionTitle,
      ...(workspaceId === undefined ? {} : { workspaceId }),
    })
  }

  private reconcileBotApprovals(rawApprovals: readonly unknown[], workspaceId: string | undefined): void {
    const activeApprovalIds = new Set<string>()
    for (const approval of rawApprovals) {
      if (!isRecord(approval) || typeof approval.id !== 'string' || approval.id.length === 0) continue
      if (approval.answerable === false) continue
      if (isRecord(approval.review) && approval.review.status === 'reviewing') continue
      const { sessionId, sessionTitle } = this.resolveBotTarget(approval, [approval.sessionId, approval.botId, approval.id])
      if (typeof approval.workerId === 'string' && this.workers.get(approval.workerId)?.sessionId === sessionId
        && typeof approval.sessionId === 'string' && typeof approval.botId === 'string') {
        setBoundedLru(this.taskOwnerBySessionId, approval.sessionId, { botId: approval.botId, sessionId, name: sessionTitle }, MAX_TRACKED_TITLES)
      }
      const itemId = botApprovalItemId(approval.id)
      activeApprovalIds.add(itemId)
      const tool = typeof approval.tool === 'string' ? approval.tool.trim() : ''
      const reason = typeof approval.reason === 'string' ? approval.reason.trim() : ''
      const summary = [tool, reason].filter(Boolean).join(': ') || undefined
      this.host.onInteractionPending({
        id: itemId,
        backend: 'ds-bot',
        mode: 'bot',
        ...(workspaceId === undefined ? {} : { workspaceId }),
        sessionId,
        sessionTitle,
        status: 'waiting_approval',
        ...(summary === undefined ? {} : { summary }),
      })
    }
    this.resolveStalePrefixItems('ds-bot:approval:', activeApprovalIds)
  }

  private reconcileBotQuestions(questions: Record<string, unknown>, workspaceId: string | undefined): void {
    const activeQuestionIds = new Set<string>()
    for (const [sessionId, rawQuestion] of Object.entries(questions)) {
      if (!isRecord(rawQuestion) || typeof rawQuestion.id !== 'string' || rawQuestion.id.length === 0) continue
      const itemId = botQuestionItemId(sessionId, rawQuestion.id)
      activeQuestionIds.add(itemId)
      const summary = firstNonEmptyString(rawQuestion.question, rawQuestion.title, rawQuestion.prompt, rawQuestion.text)
      this.host.onInteractionPending({
        id: itemId,
        backend: 'ds-bot',
        mode: 'bot',
        ...(workspaceId === undefined ? {} : { workspaceId }),
        sessionId,
        sessionTitle: this.titleBySessionId.get(sessionId) ?? 'DS-Bot',
        status: 'waiting_question',
        ...(summary === undefined ? {} : { summary }),
      })
    }
    this.resolveStalePrefixItems('ds-bot:question:', activeQuestionIds)
  }

  private reconcileBotInbox(items: readonly unknown[], workspaceId: string | undefined): void {
    const activeInboxIds = new Set<string>()
    for (const entry of items) {
      if (!isRecord(entry) || typeof entry.kind !== 'string') continue
      const kind = entry.kind
      const isInboxApproval = BOT_INBOX_APPROVAL_KINDS.has(kind)
      const isInboxQuestion = BOT_INBOX_QUESTION_KINDS.has(kind)
      if (!isInboxApproval && !isInboxQuestion) continue
      const rawFromId = typeof entry.id === 'string' && entry.id.startsWith(`${kind}:`)
        ? entry.id.slice(kind.length + 1)
        : entry.id
      const rawItemId = firstNonEmptyString(entry.ref, rawFromId, entry.callId, entry.requestId, entry.askId, entry.sessionId, entry.roomId, entry.botId)
      if (rawItemId === undefined) continue
      const { sessionId, sessionTitle } = this.resolveBotTarget(
        entry,
        [entry.sessionId, entry.roomId, entry.botId, rawItemId],
        firstNonEmptyString(entry.title, entry.name),
      )
      const summary = firstNonEmptyString(entry.summary, entry.reason, entry.text, entry.title)
      const itemId = botInboxItemId(kind, rawItemId)
      activeInboxIds.add(itemId)
      this.host.onInteractionPending({
        id: itemId,
        backend: 'ds-bot',
        mode: 'bot',
        ...(workspaceId === undefined ? {} : { workspaceId }),
        sessionId,
        sessionTitle,
        status: isInboxApproval ? 'waiting_approval' : 'waiting_question',
        ...(summary === undefined ? {} : { summary }),
      })
    }
    this.resolveStalePrefixItems('ds-bot:inbox:', activeInboxIds)
  }

  // Aggregate into the navigable owner session. Worker IDs are not Harness sessions.
  private reconcileWorkers(owners: unknown[]): void {
    const questions = new Set<string>()
    const previous = new Map(this.workers)
    this.workers.clear()
    for (const owner of owners) {
      if (!isRecord(owner) || !Array.isArray(owner.workers)) continue
      const sessionId = firstNonEmptyString(owner.sessionId, owner.id)
      if (!sessionId) continue
      for (const row of owner.workers) {
        if (!isRecord(row) || typeof row.id !== 'string') continue
        const active = ['queued', 'starting', 'running', 'stopping'].includes(String(row.status))
        const report = isRecord(row.report) ? row.report : undefined
        const waiting = row.status === 'blocked' || row.status === 'needs_input'
        if (waiting && report?.askRouter !== true) {
          const id = truncateId('ds-bot:worker:' + row.id, 256)
          questions.add(id)
          const summary = firstNonEmptyString(report?.summary, row.title)
          this.host.onInteractionPending({
            id, backend: 'ds-bot', mode: 'bot', sessionId, status: 'waiting_question',
            sessionTitle: this.titleBySessionId.get(sessionId) ?? 'DS-Bot',
            ...(this.botWorkspaceId ? { workspaceId: this.botWorkspaceId } : {}),
            ...(summary ? { summary } : {}),
          })
        }
        if (previous.get(row.id)?.active) {
          if (row.status === 'failed' || row.status === 'needs_verification') this.failedOwners.add(sessionId)
          if (row.status === 'stopped' || waiting) this.cancelledTransitions.add(sessionId)
        }
        this.workers.set(row.id, { sessionId, active })
      }
    }
    this.resolveStalePrefixItems('ds-bot:worker:', questions)
  }

  private collectActiveBotWork(
    entries: unknown,
    lookup: ReadonlyMap<string, { name: string; sessionId: string }>,
    workspaceId: string | undefined,
    activeSessionIds: Set<string>,
  ): void {
    if (!isRecord(entries)) return
    for (const [id, workEntry] of Object.entries(entries)) {
      if (!isBotWorkActive(workEntry)) continue
      const target = lookup.get(id)
      const sessionId = target?.sessionId ?? id
      activeSessionIds.add(sessionId)
      this.host.onSessionRunning({
        backend: 'ds-bot',
        mode: 'bot',
        ...(workspaceId === undefined ? {} : { workspaceId }),
        sessionId,
        sessionTitle: target?.name ?? this.titleBySessionId.get(sessionId) ?? id,
      })
    }
  }

  private reconcileBotActiveWork(work: Record<string, unknown>, workspaceId: string | undefined): void {
    const activeSessionIds = new Set<string>()
    this.collectActiveBotWork(work.bots, this.botNamesById, workspaceId, activeSessionIds)
    this.collectActiveBotWork(work.rooms, this.roomNamesById, workspaceId, activeSessionIds)
    // Only the roster is authoritative for lifecycle. Live steps can arrive out of order.
    for (const { sessionId, active } of this.workers.values()) {
      if (!active || activeSessionIds.has(sessionId)) continue
      activeSessionIds.add(sessionId)
      this.host.onSessionRunning({
        backend: 'ds-bot', mode: 'bot', sessionId, sessionTitle: this.titleBySessionId.get(sessionId) ?? 'DS-Bot',
        ...(workspaceId === undefined ? {} : { workspaceId }),
      })
    }
    for (const item of [...this.host.getItems().values()]) {
      if (item.backend === 'ds-bot' && item.status === 'running' && !activeSessionIds.has(item.sessionId)) {
        if (!this.failedOwners.has(item.sessionId) && this.cancelledTransitions.has(item.sessionId)) {
          this.host.onSessionCancelled(item.sessionId)
          continue
        }
        this.host.onSessionCompleted({
          backend: 'ds-bot',
          mode: 'bot',
          ...(item.workspaceId === undefined ? {} : { workspaceId: item.workspaceId }),
          sessionId: item.sessionId,
          sessionTitle: item.sessionTitle,
          failed: this.failedOwners.has(item.sessionId),
        })
      }
    }
    this.cancelledTransitions.clear()
    for (const id of this.failedOwners) if (!activeSessionIds.has(id)) this.failedOwners.delete(id)
  }

  /**
   * Removes harness items for bot-owned sessions after the bot ownership map is
   * (re)built, covering the cold-start window where a harness event arrived
   * before the bot state was known. Running items are always dropped because the
   * ds-bot channel is the authoritative reporter; unread completion items are
   * only dropped when a ds-bot item for the same session already exists, so a
   * unique completion notice is never silently swallowed.
   */
  private pruneSuppressedHarnessItems(): void {
    const items = this.host.getItems()
    const dsBotSessionIds = new Set<string>()
    for (const item of items.values()) {
      if (item.backend === 'ds-bot') dsBotSessionIds.add(item.sessionId)
    }
    for (const item of [...items.values()]) {
      if (item.backend !== 'harness') continue
      if (!this.isBotOwnedSession(item.sessionId)) continue
      const unread = item.status === 'completed_unread' || item.status === 'failed_unread'
      if (item.status === 'running' || (unread && dsBotSessionIds.has(item.sessionId))) {
        this.host.removeItem(item.id)
      }
    }
  }

  private observeBotNotices(value: unknown): void {
    for (const entry of extractNoticeEntries(value)) {
      if (isRecord(entry)) {
        this.handleBotNoticeEntry(entry)
      }
    }
    this.pruneSuppressedHarnessItems()
  }

  private resolveNoticeContext(entry: Record<string, unknown>): {
    sessionId: string
    title: string
    summary: string | undefined
    kind: string
  } | undefined {
    const room = typeof entry.roomId === 'string' ? this.roomNamesById.get(entry.roomId) : undefined
    const bot = typeof entry.botId === 'string' ? this.botNamesById.get(entry.botId) : undefined
    const sessionId = room?.sessionId
      ?? bot?.sessionId
      ?? firstNonEmptyString(entry.sessionId, entry.botId, entry.roomId, entry.id)
    if (sessionId === undefined) return undefined
    const title = firstNonEmptyString(entry.title, entry.name, entry.botName, entry.roomName)
      ?? room?.name
      ?? bot?.name
      ?? this.titleBySessionId.get(sessionId)
      ?? 'DS-Bot'
    const summary = firstNonEmptyString(entry.summary, entry.message, entry.reason, entry.text)
    const kind = typeof entry.kind === 'string' ? entry.kind : typeof entry.type === 'string' ? entry.type : ''
    return { sessionId, title, summary, kind }
  }

  private handleBotNoticeEntry(entry: Record<string, unknown>): void {
    const context = this.resolveNoticeContext(entry)
    if (context === undefined) return
    const { sessionId, title, summary, kind } = context

    if (COMPLETED_NOTICE_KINDS.has(kind) || FAILED_NOTICE_KINDS.has(kind)) {
      for (const worker of this.workers.values()) {
        if (worker.sessionId !== sessionId || !worker.active) continue
        if (FAILED_NOTICE_KINDS.has(kind)) this.failedOwners.add(sessionId)
        return
      }
    }
    if (kind === 'approval' || kind === 'waiting_approval') {
      this.handleApprovalNotice(entry, sessionId, title, summary)
    } else if (kind === 'question' || kind === 'waiting_question') {
      this.handleQuestionNotice(entry, sessionId, title, summary)
    } else if (FAILED_NOTICE_KINDS.has(kind)) {
      this.host.onSessionCompleted({
        backend: 'ds-bot',
        mode: 'bot',
        sessionId,
        sessionTitle: title,
        failed: true,
        ...(summary === undefined ? {} : { summary }),
      })
    } else if (COMPLETED_NOTICE_KINDS.has(kind)) {
      this.host.onSessionCompleted({
        backend: 'ds-bot',
        mode: 'bot',
        sessionId,
        sessionTitle: title,
        ...(summary === undefined ? {} : { summary }),
      })
    }
  }

  private handleApprovalNotice(
    entry: Record<string, unknown>,
    sessionId: string,
    title: string,
    summary: string | undefined,
  ): void {
    const explicitId = firstNonEmptyString(entry.approvalId, entry.id)
    const hasExistingApproval = [...this.host.getItems().values()]
      .some(i => i.id.startsWith('ds-bot:approval:') && i.sessionId === sessionId)
    if (explicitId === undefined && hasExistingApproval) return
    this.host.onInteractionPending({
      id: botApprovalItemId(explicitId ?? sessionId),
      backend: 'ds-bot',
      mode: 'bot',
      sessionId,
      sessionTitle: title,
      status: 'waiting_approval',
      ...(summary === undefined ? {} : { summary }),
    })
  }

  private handleQuestionNotice(
    entry: Record<string, unknown>,
    sessionId: string,
    title: string,
    summary: string | undefined,
  ): void {
    const explicitId = firstNonEmptyString(entry.questionId, entry.id)
    const hasExistingQuestion = [...this.host.getItems().values()]
      .some(i => i.id.startsWith(`ds-bot:question:${sessionId}:`))
    if (explicitId === undefined && hasExistingQuestion) return
    this.host.onInteractionPending({
      id: botQuestionItemId(sessionId, explicitId ?? 'notice'),
      backend: 'ds-bot',
      mode: 'bot',
      sessionId,
      sessionTitle: title,
      status: 'waiting_question',
      ...(summary === undefined ? {} : { summary }),
    })
  }

  private rememberTitle(sessionId: string, title: string): void {
    setBoundedLru(this.titleBySessionId, sessionId, title, MAX_TRACKED_TITLES)
  }
}

function extractNoticeEntries(value: unknown): readonly unknown[] {
  if (Array.isArray(value)) return value
  if (!isRecord(value)) return []
  if (Array.isArray(value.notices)) return value.notices
  if (Array.isArray(value.items)) return value.items
  return []
}
