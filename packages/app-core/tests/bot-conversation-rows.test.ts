import { describe, expect, it, vi } from 'vitest'

vi.mock('expo-localization', () => ({
  getLocales: () => [{ languageTag: 'en-US' }],
}))

import { strings as s } from '../src/locales/i18n'
import type { BotEntry, BotRoom, BotState } from '../src/services/bot-catalog'
import type { ChatSection } from '../src/state/message-helpers'
import type { UiArtifact } from '../src/state/ui-artifacts'
import type { ChatItem, ToolActivity } from '../src/types'
import {
  buildBotChatRows,
  delegationStatusLabel,
  isDisplayTool,
  selectBotPendingState,
  waitStartedAt,
  type SectionUiArtifacts,
} from '../src/screens/bot/conversation-rows'

function makeTool(overrides: Partial<ToolActivity>): ToolActivity {
  return {
    id: 'tool-1',
    kind: 'tool',
    sessionId: 'sess-1',
    createdAt: 1000,
    toolName: 'bash',
    toolKey: 'bash',
    state: 'finished',
    ...overrides,
  }
}

function makeMessage(overrides: Partial<Extract<ChatItem, { kind: 'message' }>>): Extract<ChatItem, { kind: 'message' }> {
  return {
    id: 'msg-1',
    kind: 'message',
    sessionId: 'sess-1',
    createdAt: 1000,
    role: 'assistant',
    text: '',
    ...overrides,
  }
}

function makeArtifact(overrides: Partial<UiArtifact> = {}): UiArtifact {
  return {
    uiId: 'ui-1',
    hostId: 'host-1',
    sessionId: 'sess-1',
    version: 1,
    title: 'Dashboard',
    ...overrides,
  } as UiArtifact
}

describe('conversation-rows pure projection', () => {
  it('detects display tools across show_view, closed ask_user, relay ranges, and reply payloads', () => {
    expect(isDisplayTool(makeMessage({ id: 'm1', role: 'assistant', text: 'hi' }), {})).toBe(false)
    expect(isDisplayTool(makeTool({ id: 't-view', toolKey: 'show_view', state: 'running' }), {})).toBe(true)

    const askTool = makeTool({ id: 't-ask', toolKey: 'ask_user', state: 'finished' })
    expect(isDisplayTool(askTool, {})).toBe(false)
    expect(isDisplayTool(askTool, { 't-ask': 'answered' })).toBe(true)

    const relayText = JSON.stringify({ from: 1, to: 3 })
    expect(isDisplayTool(makeTool({ id: 't-relay', state: 'running', resultDetail: { text: relayText, format: 'code' } }), {})).toBe(false)
    expect(isDisplayTool(makeTool({ id: 't-relay', state: 'finished', resultDetail: { text: relayText, format: 'code' } }), {})).toBe(true)

    const replyText = JSON.stringify({ replies: [{ botId: 'bot-a', text: 'done' }] })
    expect(isDisplayTool(makeTool({ id: 't-reply', state: 'finished', resultDetail: { text: replyText, format: 'code' } }), {})).toBe(true)
    expect(isDisplayTool(makeTool({ id: 't-plain', state: 'finished', resultDetail: { text: 'plain output', format: 'code' } }), {})).toBe(false)
  })

  it('builds chat rows filtering system items, folding non-display tools, and attaching UI artifacts', () => {
    const uiCard = makeArtifact({ uiId: 'card-1', version: 1 })
    const uiPointer = makeArtifact({ uiId: 'card-1', version: 2, title: 'Updated' })
    const unavailTool = makeTool({ id: 'u-1', toolKey: 'ui_render', state: 'finished' })
    const failedUiTool = makeTool({
      id: 'u-failed',
      toolKey: 'ui_render_widget',
      state: 'finished',
      uiResultMeta: { ok: false },
    })
    const visibleUiTool = makeTool({ id: 'u-visible', toolKey: 'ui_compose', state: 'finished' })
    const approvalItem: ChatItem = {
      id: 'ap-1',
      kind: 'approval',
      approvalId: 'ap-1',
      sessionId: 'sess-1',
      createdAt: 1000,
      toolName: 'bash',
    }
    const closedAsk = makeTool({ id: 'ask-1', toolKey: 'ask_user', state: 'finished' })
    const normalTool = makeTool({ id: 'bash-1', toolKey: 'bash', state: 'finished' })

    const visibleSections: ChatSection[] = [
      { kind: 'item', key: 'sys-1', item: makeMessage({ id: 'sys-1', role: 'system', text: 'internal' }) },
      { kind: 'item', key: 'user-1', item: makeMessage({ id: 'user-1', role: 'user', text: 'hello' }) },
      {
        kind: 'process',
        key: 'turn-1',
        turn: 'turn-1',
        items: [
          normalTool,
          closedAsk,
          approvalItem,
          unavailTool,
          failedUiTool,
          visibleUiTool,
          makeMessage({ id: 'asst-1', role: 'assistant', text: 'final answer', turnEnd: { reason: 'completed', time: 1000 } }),
        ],
      },
      {
        kind: 'process',
        key: 'turn-2',
        turn: 'turn-2',
        items: [makeTool({ id: 't-only', toolKey: 'bash', state: 'finished' })],
      },
    ]

    const uiBySection = new Map<string, SectionUiArtifacts>([
      ['turn-1', { cards: [uiCard], pointers: [uiPointer] }],
      ['turn-2', { cards: [makeArtifact({ uiId: 'standalone-ui' })], pointers: [] }],
    ])

    const rows = buildBotChatRows({
      visibleSections,
      uiBySection,
      visibleUiIds: new Set(['u-visible']),
      closedCards: { 'ask-1': 'answered' },
      isSelectedRunning: false,
      isStopping: false,
    })

    expect(rows.map(r => `${r.kind}:${r.key}`)).toEqual([
      'item:user-1',
      'item:ask-1',
      'item:ap-1',
      'item:response:asst-1',
      'ui-pointer:ui-pointer:card-1:2',
      'ui-unavailable:ui-unavailable:u-1',
      'ui:ui:host-1:sess-1:standalone-ui',
    ])

    const assistantRow = rows.find(r => r.kind === 'item' && r.key === 'response:asst-1')
    expect(assistantRow?.kind === 'item' ? assistantRow.artifacts : undefined).toEqual([uiCard])
    expect(assistantRow?.kind === 'item' ? assistantRow.showActions : undefined).toBe(true)
  })

  it('parses waitStartedAt and formats delegationStatusLabel', () => {
    expect(waitStartedAt(1700000000000)).toBe(1700000000000)
    expect(waitStartedAt('1700000000000')).toBe(1700000000000)
    expect(waitStartedAt('2026-01-01T00:00:00.000Z')).toBe(Date.parse('2026-01-01T00:00:00.000Z'))
    expect(waitStartedAt(0)).toBeUndefined()
    expect(waitStartedAt('not-a-date')).toBeUndefined()
    expect(waitStartedAt(null)).toBeUndefined()

    expect(delegationStatusLabel('queued')).toBe(s.bots.delegationQueued)
    expect(delegationStatusLabel('pending')).toBe(s.bots.delegationQueued)
    expect(delegationStatusLabel('waiting')).toBe(s.bots.delegationWaiting)
    expect(delegationStatusLabel('needs_verification')).toBe(s.bots.delegationWaiting)
    expect(delegationStatusLabel('completed')).toBe(s.bots.delegationSettled)
    expect(delegationStatusLabel('canceled')).toBe(s.bots.delegationSettled)
    expect(delegationStatusLabel('')).toBe(s.bots.delegationRunning)
    expect(delegationStatusLabel('active')).toBe(s.bots.delegationRunning)
    expect(delegationStatusLabel('custom-state')).toBe('custom-state')
  })
})

describe('selectBotPendingState filtering', () => {
  const bot: BotEntry = {
    id: 'bot-a',
    name: 'Alpha',
    sessionId: 'sess-a',
    parts: ['sess-a'],
  } as BotEntry

  const room: BotRoom = {
    id: 'room-1',
    name: 'Team Room',
    sessionId: 'sess-room',
    members: ['bot-a'],
    paused: true,
  } as BotRoom

  function makeState(overrides: Partial<BotState> = {}): BotState {
    return {
      bots: [bot],
      rooms: [room],
      agents: [],
      exchangeTurns: {},
      btwCards: {},
      btwSupported: true,
      sideChats: {},
      activity: {},
      work: {
        bots: {},
        rooms: {},
        waiting: {},
        turns: {},
        steered: {},
      },
      questions: {},
      views: {},
      closedCards: {},
      imVia: {},
      connectorRequests: {},
      mailRequests: {},
      approvals: [],
      models: [],
      ...overrides,
    }
  }

  it('filters bot approvals, excludes unanswerable/reviewing entries, and scopes asks/holds/waits/btw', () => {
    const state = makeState({
      approvals: [
        { id: 'ok-bot', botId: 'bot-a' },
        { id: 'ok-sess', sessionId: 'sess-a' },
        { id: 'skip-unanswerable', botId: 'bot-a', answerable: false },
        { id: 'skip-reviewing', botId: 'bot-a', review: { status: 'reviewing' } },
        { id: 'skip-room', botId: 'bot-a', roomId: 'room-1' },
        { id: 'skip-other', botId: 'bot-b' },
      ],
      questions: { 'bot-a': { id: 'q-1', question: 'Proceed?' } },
      views: { 'sess-a': { id: 'v-1', callId: 'call-v1', title: 'Form' } },
      closedCards: { 'bot-a': { 'ask-1': 'answered' } },
      secretRequests: { 'bot-a': [{ id: 'sec-1' }, { id: '' }] },
      connectorRequests: { 'sess-a': [{ id: 'conn-1' }] },
      mailRequests: { 'bot-a': [{ id: 'mail-1' }] },
      learning: { 'bot-a': [{ id: 'learn-1' }, { id: '' }] },
      computerLive: {
        asks: {
          a1: { id: 'ask-bot', botId: 'bot-a' },
          a2: { id: 'ask-room', botId: 'bot-a', roomId: 'room-1' },
          a3: { id: '', botId: 'bot-a' },
        },
        holds: {
          h1: { botId: 'bot-a' },
        },
      },
      browserHolds: { 'bot-a': { callId: 'bh-1' } },
      btwCards: {
        'bot-a': [
          { id: 'btw-1', botId: 'bot-a', partId: 'sess-a', status: 'answering' },
          { id: 'btw-other-part', botId: 'bot-a', partId: 'sess-old', status: 'answering' },
        ],
      },
      work: {
        bots: {},
        rooms: {},
        waiting: { 'bot-a': { waits: [{ id: 'w-1', to: 'bot-b', at: 1700000000000 }] } },
        turns: {},
        steered: {},
      },
    })

    const pending = selectBotPendingState({
      bot,
      state,
      sessionId: 'sess-a',
      logicalOwnerId: 'bot-a',
    })

    expect(pending.approvals.map(a => a.id)).toEqual(['ok-bot', 'ok-sess'])
    expect(pending.questionId).toBe('q-1')
    expect(pending.viewId).toBe('v-1')
    expect(pending.closedCards).toEqual({ 'ask-1': 'answered' })
    expect(pending.pendingSecretRequests.map(r => r.id)).toEqual(['sec-1'])
    expect(pending.pendingConnectorRequests.map(r => r.id)).toEqual(['conn-1'])
    expect(pending.pendingMailRequests.map(r => r.id)).toEqual(['mail-1'])
    expect(pending.pendingLearning.map(r => r.id)).toEqual(['learn-1'])
    expect(pending.pendingComputerAsks.map(a => a.id)).toEqual(['ask-bot'])
    expect(pending.pendingBrowserHold?.callId).toBe('bh-1')
    expect(pending.pendingWaits).toHaveLength(1)
    expect(pending.hasComputerHold).toBe(true)
    expect(pending.hasDesktopPendingRequest).toBe(true)
    expect(pending.activeBtwCards.map(c => c.id)).toEqual(['btw-1'])
    expect(pending.hasPendingBtw).toBe(true)
    expect(pending.hasDockContent).toBe(true)
  })

  it('scopes room approvals and computer asks by roomId and marks paused room dock content', () => {
    const state = makeState({
      approvals: [
        { id: 'room-ap', roomId: 'room-1' },
        { id: 'other-room-ap', roomId: 'room-2' },
        { id: 'bot-only-ap', botId: 'bot-a' },
      ],
      computerLive: {
        asks: {
          r1: { id: 'ask-r1', roomId: 'room-1' },
          b1: { id: 'ask-b1', botId: 'bot-a' },
        },
        holds: {},
      },
    })

    const pending = selectBotPendingState({
      room,
      state,
      sessionId: 'sess-room',
      logicalOwnerId: 'room-1',
    })

    expect(pending.approvals.map(a => a.id)).toEqual(['room-ap'])
    expect(pending.pendingComputerAsks.map(a => a.id)).toEqual(['ask-r1'])
    expect(pending.pendingSecretRequests).toEqual([])
    expect(pending.hasDockContent).toBe(true)
  })

  it('detects botAttentionBlocked on OVERFLOW failure', () => {
    const overflowBot: BotEntry = {
      ...bot,
      failures: { 'sess-a': { code: 'OVERFLOW' } },
    } as BotEntry
    const pending = selectBotPendingState({
      bot: overflowBot,
      state: makeState({ bots: [overflowBot] }),
      sessionId: 'sess-a',
      logicalOwnerId: 'bot-a',
    })
    expect(pending.botAttentionBlocked).toBe(true)
    expect(pending.hasDesktopPendingRequest).toBe(true)
    expect(pending.hasDockContent).toBe(true)
  })
})
