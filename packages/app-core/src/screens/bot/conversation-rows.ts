import { strings as s } from '../../locales/i18n'
import {
  isBotObject,
  object,
  objects,
  pausedWorksList,
  pendingBotRequests,
  text,
  type BotEntry,
  type BotObject,
  type BotRoom,
  type BotState,
} from '../../services/bot-catalog'
import { inboxQueuedItems, inboxRpcIds, type ChatSection } from '../../state/message-helpers'
import type { UiArtifact } from '../../state/ui-artifacts'
import type { ChatItem, ToolActivity } from '../../types'
import { isActiveChatItem, processSegments, shouldShowTurnResponseActions } from '../chat-process'
import { parseBotReplyPayload, parseRelayRange } from './replies'

export type BotQueueItem = ReturnType<typeof inboxQueuedItems>[number]

export type BotChatRow =
  | { kind: 'item'; key: string; item: ChatItem; artifacts?: UiArtifact[]; showActions?: boolean }
  | { kind: 'activity'; key: string; items: ChatItem[]; closed: boolean }
  | { kind: 'ui'; key: string; artifact: UiArtifact }
  | { kind: 'ui-pointer'; key: string; artifact: UiArtifact }
  | { kind: 'ui-unavailable'; key: string; item: ToolActivity }

export interface SectionUiArtifacts {
  cards: UiArtifact[]
  pointers: UiArtifact[]
}

export interface BuildBotChatRowsOptions {
  visibleSections: readonly ChatSection[]
  uiBySection: ReadonlyMap<string, SectionUiArtifacts>
  visibleUiIds: ReadonlySet<string>
  closedCards: BotObject
  isSelectedRunning: boolean
  isStopping: boolean
}

export function isDisplayTool(item: ChatItem, closedCards: BotObject): boolean {
  if (item.kind !== 'tool') return false
  if (item.toolKey === 'show_view') return true
  if (item.toolKey === 'ask_user' && text(closedCards[item.id]) !== '') return true
  // A single Bot can relay a group round too; the payload determines presentation.
  if (item.state === 'finished' && parseRelayRange(item.resultDetail?.text)) return true
  if (item.state === 'finished') return (parseBotReplyPayload(item.resultDetail?.text)?.rows.length ?? 0) > 0
  return false
}

function isUnavailableUiTool(item: ChatItem, visibleUiIds: ReadonlySet<string>): item is ToolActivity {
  if (item.kind !== 'tool' || item.state !== 'finished') return false
  if (item.toolKey !== 'ui_render' && item.toolKey !== 'ui_render_widget' && item.toolKey !== 'ui_compose') return false
  if (visibleUiIds.has(item.id)) return false
  return typeof item.uiResultMeta !== 'object'
    || item.uiResultMeta === null
    || (item.uiResultMeta as { ok?: unknown }).ok !== false
}

export function buildBotChatRows({
  visibleSections,
  uiBySection,
  visibleUiIds,
  closedCards,
  isSelectedRunning,
  isStopping,
}: BuildBotChatRowsOptions): BotChatRow[] {
  return visibleSections.flatMap((section, sectionIndex): BotChatRow[] => {
    if (section.kind === 'item') {
      // Native system context/receipts can arrive without a turn identifier.
      // They still belong in a disclosure rather than the visible chat body.
      if (section.item.kind === 'message' && section.item.role === 'system') {
        return []
      }
      return [section]
    }
    const sectionUi = uiBySection.get(section.key)
    const cards = sectionUi?.cards ?? []
    const pointers = sectionUi?.pointers ?? []
    const unavailableUi = section.items.filter((item): item is ToolActivity => isUnavailableUiTool(item, visibleUiIds))

    const segments = processSegments(section.items)
    const lastResponseIndex = segments.map(segment => segment.kind).lastIndexOf('response')
    const turnEnded = section.items.some(item => item.turnEnd !== undefined)
    const hasActiveItem = section.items.some(isActiveChatItem)
    const isTurnRunning = sectionIndex === visibleSections.length - 1 && (isSelectedRunning || isStopping)

    const sectionRows: BotChatRow[] = segments.flatMap((segment, index): BotChatRow[] => {
      if (segment.kind === 'response') {
        const attachArtifacts = index === lastResponseIndex && cards.length > 0
        const showActions = shouldShowTurnResponseActions({
          segmentIndex: index,
          lastResponseIndex,
          turnEnded,
          hasActiveItem,
          isTurnRunning,
        })
        return [{
          kind: 'item',
          key: segment.key,
          item: segment.item,
          showActions,
          ...(attachArtifacts ? { artifacts: cards } : {}),
        }]
      }
      // Cards and group replies stay visible; only intermediate activity folds.
      const result: BotChatRow[] = []
      for (const item of segment.items) {
        if (isDisplayTool(item, closedCards) || item.kind === 'approval' || item.kind === 'question') {
          result.push({ kind: 'item', key: item.id, item })
        }
      }
      return result
    })

    if (lastResponseIndex === -1 && cards.length > 0) {
      for (const ui of cards) {
        sectionRows.push({
          kind: 'ui',
          key: `ui:${ui.hostId}:${ui.sessionId}:${ui.uiId}`,
          artifact: ui,
        })
      }
    }

    for (const pointer of pointers) {
      sectionRows.push({
        kind: 'ui-pointer',
        key: `ui-pointer:${pointer.uiId}:${pointer.version}`,
        artifact: pointer,
      })
    }
    for (const unavail of unavailableUi) {
      sectionRows.push({
        kind: 'ui-unavailable',
        key: `ui-unavailable:${unavail.id}`,
        item: unavail,
      })
    }

    return sectionRows
  })
}

export function waitStartedAt(value: unknown): number | undefined {
  const numeric = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN
  const at = Number.isFinite(numeric) ? numeric : typeof value === 'string' ? Date.parse(value) : Number.NaN
  return Number.isFinite(at) && at > 0 ? at : undefined
}

export function delegationStatusLabel(status: string): string {
  if (status === 'queued' || status === 'pending') return s.bots.delegationQueued
  if (status === 'waiting' || status === 'paused' || status === 'needs_verification') return s.bots.delegationWaiting
  if (status === 'done' || status === 'completed' || status === 'success' || status === 'failed' || status === 'error' || status === 'stopped' || status === 'cancelled' || status === 'canceled') return s.bots.delegationSettled
  if (status === '' || status === 'running' || status === 'active') return s.bots.delegationRunning
  return status
}

export function isBotConversationRunning(bot: BotEntry | undefined, room: BotRoom | undefined, state: BotState): boolean {
  if (bot !== undefined) {
    const botWork = state.work.bots[bot.id]
    return botWork !== undefined && text(object(botWork).roomId) === ''
  }
  if (room !== undefined) {
    const roomWork = state.work.rooms[room.id]
    return (Array.isArray(roomWork) && roomWork.length > 0)
      || text(room.goal?.status) === 'active'
      || text(room.goal?.status) === 'running'
  }
  return false
}

export function hasBotEarlierParts(bot: BotEntry | undefined, room: BotRoom | undefined, sessionId: string): boolean {
  const botHasEarlier = Boolean(
    bot
    && (bot.parts ?? []).some(id => id !== sessionId)
    && bot.parts?.[0] !== sessionId,
  )
  const roomHasEarlier = Boolean(
    room
    && (room.ownParts ?? []).some(id => id !== sessionId)
    && room.ownParts?.[0] !== sessionId,
  )
  return botHasEarlier || roomHasEarlier
}

export function buildBotQueueItems(
  inboxProjection: Parameters<typeof inboxQueuedItems>[0] | undefined,
  messages: readonly ChatItem[],
): BotQueueItem[] {
  const inboxItems = inboxProjection === undefined ? [] : inboxQueuedItems(inboxProjection)
  const adopted = inboxRpcIds(inboxProjection)
  const pending: BotQueueItem[] = messages.flatMap(item =>
    item.kind === 'message'
    && item.role === 'user'
    && item.sendState === 'queued'
    && item.queuedAdopted !== true
    && (item.requestRpcId === undefined || !adopted.has(item.requestRpcId))
      ? [{ preview: item.text }]
      : [],
  )
  return [...inboxItems, ...pending]
}

export interface BotPendingState {
  question: BotObject
  questionId: string
  view: BotObject
  viewId: string
  closedCards: BotObject
  approvals: BotObject[]
  pendingSecretRequests: BotObject[]
  pendingConnectorRequests: BotObject[]
  pendingMailRequests: BotObject[]
  pendingLearning: BotObject[]
  pendingComputerAsks: BotObject[]
  pendingBrowserHold: BotObject | undefined
  pendingPausedWorks: BotObject[]
  pendingWaits: BotObject[]
  hasComputerHold: boolean
  botAttentionBlocked: boolean
  hasDesktopPendingRequest: boolean
  activeBtwCards: BotObject[]
  hasPendingBtw: boolean
  hasDockContent: boolean
}

export interface SelectBotPendingStateOptions {
  bot?: BotEntry
  room?: BotRoom
  state: BotState
  sessionId: string
  logicalOwnerId: string
}

function selectApprovals(state: BotState, bot: BotEntry | undefined, room: BotRoom | undefined, sessionId: string): BotObject[] {
  return state.approvals.filter(entry => {
    if (entry.answerable === false || text(object(entry.review).status) === 'reviewing') return false
    if (room) return entry.roomId === room.id
    return entry.roomId === undefined && (entry.sessionId === sessionId || (bot !== undefined && entry.botId === bot.id))
  })
}

function selectComputerAsks(state: BotState, bot: BotEntry | undefined, room: BotRoom | undefined): BotObject[] {
  const asks = object(state.computerLive?.asks)
  return Object.values(asks).filter((entry): entry is BotObject => {
    if (!isBotObject(entry) || text(entry.id) === '') return false
    if (room) return text(entry.roomId) === room.id
    return bot !== undefined && text(entry.botId) === bot.id && !text(entry.roomId)
  })
}

function detectComputerHold(state: BotState, bot: BotEntry | undefined, room: BotRoom | undefined, sessionId: string): boolean {
  const ownerId = bot?.id ?? sessionId
  const computerHolds = object(state.computerLive?.holds)
  const matchesTarget = (entry: unknown): boolean => {
    if (!isBotObject(entry)) return false
    if (bot && text(entry.botId) === bot.id) return true
    if (room && text(entry.roomId) === room.id) return true
    return false
  }
  return Boolean(
    Object.keys(object(computerHolds[ownerId])).length > 0
    || Object.values(computerHolds).some(matchesTarget),
  )
}

export function selectBotPendingState({
  bot,
  room,
  state,
  sessionId,
  logicalOwnerId,
}: SelectBotPendingStateOptions): BotPendingState {
  const question = object(state.questions[sessionId] ?? state.questions[logicalOwnerId])
  const questionId = text(question.id)
  const view = object(state.views[sessionId] ?? state.views[logicalOwnerId])
  const viewId = text(view.id)
  const closedCards = object(state.closedCards[sessionId] ?? state.closedCards[logicalOwnerId])
  const approvals = selectApprovals(state, bot, room, sessionId)
  const pendingSecretRequests = bot
    ? pendingBotRequests(state.secretRequests, bot.id, sessionId).filter(req => text(req.id) !== '')
    : []
  const pendingConnectorRequests = bot
    ? pendingBotRequests(state.connectorRequests, bot.id, sessionId).filter(req => text(req.id) !== '')
    : []
  const pendingMailRequests = bot
    ? pendingBotRequests(state.mailRequests, bot.id, sessionId).filter(req => text(req.id) !== '')
    : []
  const pendingLearning = bot
    ? objects(state.learning?.[bot.id]).filter(item => text(item.id) !== '')
    : []
  const pendingComputerAsks = selectComputerAsks(state, bot, room)
  const rawBrowserHold = bot
    ? object(state.browserHolds?.[bot.id] ?? state.browserHolds?.[sessionId])
    : undefined
  const pendingBrowserHold = rawBrowserHold !== undefined
    && Object.keys(rawBrowserHold).length > 0
    && text(rawBrowserHold.callId) !== ''
    ? rawBrowserHold
    : undefined
  const pendingPausedWorks = pausedWorksList(state.work.paused, bot?.id, sessionId, room?.id)
  const pendingWaits = bot === undefined
    ? []
    : objects(object(state.work.waiting[bot.id] ?? state.work.waiting[sessionId]).waits)
  const hasComputerHold = detectComputerHold(state, bot, room, sessionId)
  const botAttentionBlocked = Boolean(
    bot !== undefined && (
      bot.blocked !== undefined
      || Boolean(bot.sessionMissing)
      || text(object(bot.failures?.[sessionId]).code) === 'OVERFLOW'
    ),
  )
  const hasDesktopPendingRequest = Boolean(
    hasComputerHold
    || botAttentionBlocked
    || pendingSecretRequests.length > 0
    || pendingConnectorRequests.length > 0
    || pendingMailRequests.length > 0
    || pendingLearning.length > 0
    || pendingComputerAsks.length > 0
    || pendingBrowserHold !== undefined
    || pendingPausedWorks.length > 0,
  )
  const activeBtwCards = bot
    ? objects(state.btwCards[bot.id]).filter(card => card.botId === bot.id && card.partId === sessionId)
    : []
  const hasPendingBtw = activeBtwCards.some(card => card.status === 'answering')
  const hasDockContent = Boolean(
    Boolean(room?.paused)
    || approvals.length > 0
    || questionId !== ''
    || hasDesktopPendingRequest
    || pendingWaits.length > 0,
  )
  return {
    question,
    questionId,
    view,
    viewId,
    closedCards,
    approvals,
    pendingSecretRequests,
    pendingConnectorRequests,
    pendingMailRequests,
    pendingLearning,
    pendingComputerAsks,
    pendingBrowserHold,
    pendingPausedWorks,
    pendingWaits,
    hasComputerHold,
    botAttentionBlocked,
    hasDesktopPendingRequest,
    activeBtwCards,
    hasPendingBtw,
    hasDockContent,
  }
}
