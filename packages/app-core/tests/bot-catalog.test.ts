import { AbortController as NativeAbortController } from 'abort-controller'
import { describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import {
  BOT_OPERATIONS,
  BotRemoteClient,
  botConversationInbox,
  botMessageRequest,
  canFinishBotSteer,
  botSteerQueueRequest,
  steerBotQueueItem,
  canDeleteBot,
  formatBotSubmission,
  isScopedKnownBotSessionId,
  parseBotState,
  mergeBotStateDelta,
  pausedWorksList,
  pendingBotRequests,
  trackScopedBotStateSessions,
  type BotOperation,
} from '../src/services/bot-catalog'
import { inboxQueuedItems } from '../src/state/message-helpers'
import { buildBotMentionRows, buildReferenceChatGroups, insertReferenceAtSelection } from '../src/screens/bot/at-menu'
import { sessionMentionText } from '../src/ui/mention-helpers'
import type { RemoteSession } from '../src/types'

const botState = () => ({ bots: [{ id: 'bot', sessionId: 'part-2', name: 'Bot' }], rooms: [{ id: 'room', name: 'Team', members: ['bot', 'other'] }], mainBotIds: ['bot'] })
const envelope = (value: unknown) => ({ status: 200, json: { ok: true, value } })
const session = (sessionId: string, backend?: RemoteSession['backend']): RemoteSession => ({ sessionId, backend, updatedAt: 1, running: false, blank: false })

describe('Android Bot client authority', () => {
  it('supports React Native cancellation before dispatch and after asynchronous responses', async () => {
    await runScenarios(['active', 'before', 'during-state', 'during-catalog'].map(stage => ({ name: stage, run: async () => {
      const controller = new NativeAbortController()
      const signal = controller.signal as AbortSignal
      const dispatch = vi.fn(async () => {
        if (stage === 'during-state') controller.abort()
        return envelope(botState())
      })
      const readSessions = vi.fn(async () => {
        if (stage === 'during-catalog') controller.abort()
        return [session('part-2')]
      })
      const client = new BotRemoteClient(dispatch, readSessions, () => {})
      if (stage === 'before') controller.abort()
      if (stage === 'active') await expect(client.resolveSession('bot', signal)).resolves.toMatchObject({ session: { sessionId: 'part-2' } })
      else await expect(client.resolveSession('bot', signal)).rejects.toMatchObject({ name: 'AbortError' })
      expect(dispatch).toHaveBeenCalledTimes(stage === 'before' ? 0 : 1)
      expect(readSessions).toHaveBeenCalledTimes(stage === 'active' || stage === 'during-catalog' ? 1 : 0)
    } })))
  })

  it('routes messages from a snapshot without an agent list only to known targets', () => {
    const state = parseBotState({ ...botState(), btwCards: {} })
    Reflect.deleteProperty(state, 'agents')
    expect(botMessageRequest(state, 'bot', '选择选项 A')).toEqual({
      endpoint: 'send', payload: { sessionId: 'bot', text: '选择选项 A' },
    })
    expect(botMessageRequest(state, 'bot', '/btw 这是一个旁注提问')).toEqual({
      endpoint: 'btw', payload: { sessionId: 'bot', text: '这是一个旁注提问' },
    })
    expect(() => botMessageRequest(state, 'unlisted', 'hello')).toThrow()
  })

  it('claims side questions without ever falling back to a queued prompt', async () => {
    await runScenarios([
      { name: 'aside', draft: '/btw progress?', target: 'bot', supported: true, endpoint: 'btw', text: 'progress?' },
      { name: 'multiline', draft: ' /btw\nprogress? ', target: 'bot', supported: true, endpoint: 'btw', text: 'progress?' },
      { name: 'empty aside', draft: '/btw  ', target: 'bot', supported: true },
      { name: 'group aside', draft: '/btw progress?', target: 'room', supported: true },
      { name: 'older Bot', draft: '/btw progress?', target: 'bot', supported: false },
      { name: 'ordinary message on older Bot', draft: 'hello', target: 'bot', supported: false, endpoint: 'send', text: 'hello' },
      { name: 'not the command', draft: '/btwquestion', target: 'bot', supported: true, endpoint: 'send', text: '/btwquestion' },
      { name: 'bot sessionId target', draft: 'hello', target: 'part-2', supported: true, endpoint: 'send', expectedSessionId: 'bot', text: 'hello' },
      { name: 'agent session target', draft: 'hello agent', target: 'agent-s1', supported: true, endpoint: 'send', expectedSessionId: 'agent-s1', text: 'hello agent' },
      { name: 'aside on agent session rejected', draft: '/btw progress?', target: 'agent-s1', supported: true },
      { name: 'read only', draft: '/btw progress?', target: 'bot', supported: true, readOnly: 'locked' },
      { name: 'unknown session', draft: '/btw progress?', target: 'unlisted', supported: true },
    ].map(row => ({ name: row.name, run: async () => {
      const state = parseBotState({
        ...botState(),
        agents: [{ id: 'agent-1', sessions: ['agent-s1'] }],
        ...(row.supported ? { btwCards: {} } : {}),
        readOnly: row.readOnly,
      })
      const dispatch = vi.fn(async () => envelope({ id: 'aside' }))
      const client = new BotRemoteClient(dispatch, async () => [], () => {})
      const send = async () => {
        const request = botMessageRequest(state, row.target, row.draft)
        return client.call(request.endpoint, request.payload)
      }
      if (row.endpoint) {
        await send()
        expect(dispatch).toHaveBeenCalledTimes(1)
        expect(dispatch).toHaveBeenCalledWith(
          { endpoint: row.endpoint, payload: { sessionId: row.expectedSessionId ?? row.target, text: row.text } },
          undefined,
        )
      } else { await expect(send()).rejects.toThrow(); expect(dispatch).not.toHaveBeenCalled() }
    } })))
    // Unknown outcome is never retried as either a side question or a prompt.
    const dispatch = vi.fn(async () => { throw new Error('disconnected') })
    const client = new BotRemoteClient(dispatch, async () => [], () => {})
    await expect(client.call('btw', { sessionId: 'bot', text: 'progress?' })).rejects.toThrow('disconnected')
    expect(dispatch).toHaveBeenCalledTimes(1)
  })

  it('opens only current Bot/group sessions from the same official Harness catalog', async () => {
    await runScenarios([
      { name: 'current Bot part', id: 'bot', sessions: [session('part-2')], expected: 'part-2' },
      { name: 'group', id: 'room', sessions: [session('room')], expected: 'room' },
      { name: 'group current part (v0.2.7)', id: 'room', state: { ...botState(), rooms: [{ id: 'room', sessionId: 'room-part-2', name: 'Team', members: ['bot', 'other'] }] }, sessions: [session('room-part-2')], expected: 'room-part-2' },
      { name: 'DSH Agent session in Bot team', id: 'agent-s1', state: { ...botState(), agents: [{ id: 'agent-1', sessions: ['agent-s1'] }] }, sessions: [session('agent-s1')], expected: 'agent-s1' },
      { name: 'old part cannot replace current', id: 'bot', sessions: [session('bot'), session('part-1')] },
      { name: 'ACP identity collision', id: 'bot', sessions: [session('part-2', 'cursor')] },
      { name: 'unlisted session', id: 'other', sessions: [session('other')] },
    ].map(row => ({ name: row.name, run: async () => {
      const client = new BotRemoteClient(vi.fn(async () => envelope(row.state ?? botState())), async () => row.sessions, () => {})
      if (row.expected) await expect(client.resolveSession(row.id)).resolves.toMatchObject({ session: { sessionId: row.expected } })
      else await expect(client.resolveSession(row.id)).rejects.toThrow()
    } })))

    const team = parseBotState({
      bots: [
        { id: 'chief', sessionId: 'chief-part-2', parts: ['chief-part-1'], name: 'Chief', role: 'Lead', main: true, engine: 'claude-code', appliedModel: 'claude-code/default' },
        { id: 'writer', sessionId: 'writer-part-1', name: 'Writer', role: 'Docs' },
      ],
      rooms: [{ id: 'room-1', sessionId: 'room-part-2', ownParts: ['room-part-1'], name: 'Core Team', members: ['chief', 'writer'] }],
      mainBotId: 'chief',
      defaultModel: 'deepseek/deepseek-reasoner',
      closedCards: { 'chief-part-2': { 'call-1': 'replied', 'call-2': 'dismissed' } },
      imVia: { 'chief-part-2': { '10': 'Telegram' } },
      connectorRequests: { 'chief-part-2': { 'req-1': { id: 'github' } } },
      mailRequests: {},
      computer: { enabled: true },
      computerLive: { asks: {}, holds: {} },
    })
    expect(team.bots[0]?.engine).toBe('claude-code')
    expect(team.bots[0]?.appliedModel).toBe('claude-code/default')
    expect(team.defaultModel).toBe('deepseek/deepseek-reasoner')
    expect(team.closedCards).toEqual({ 'chief-part-2': { 'call-1': 'replied', 'call-2': 'dismissed' } })
    expect(team.imVia).toEqual({ 'chief-part-2': { '10': 'Telegram' } })
    expect(team.connectorRequests).toEqual({ 'chief-part-2': { 'req-1': { id: 'github' } } })
    trackScopedBotStateSessions(team, 'test-scope-030')
    expect(isScopedKnownBotSessionId('chief', 'test-scope-030')).toBe(true)
    expect(isScopedKnownBotSessionId('chief-part-1', 'test-scope-030')).toBe(true)
    expect(isScopedKnownBotSessionId('chief-part-2', 'test-scope-030')).toBe(true)
    expect(isScopedKnownBotSessionId('room-part-1', 'test-scope-030')).toBe(true)
    expect(isScopedKnownBotSessionId('dsh-1', 'test-scope-030')).toBe(false)

    // DS-Bot 0.3.0 (#663): only user/schedule/user-question-reply inbox items belong in QueueDock; Bot relays are filtered.
    expect(inboxQueuedItems({
      'next-turn': [
        { id: 'q-user', source: { kind: 'user', rpcId: 'r-user' }, content: [{ type: 'text', text: 'User queued' }] },
        { id: 'q-bot', source: { kind: 'bot', rpcId: 'r-bot' }, content: [{ type: 'text', text: 'Internal bot relay' }] },
        { id: 'q-sched', source: { kind: 'schedule', rpcId: 'r-sched' }, content: [{ type: 'text', text: 'Scheduled' }] },
        { id: 'q-ans', source: { kind: 'user-question-reply', rpcId: 'r-ans' }, content: [{ type: 'text', text: 'Question reply' }] },
      ],
    })).toEqual([
      { id: 'q-user', rpcId: 'r-user', preview: 'User queued' },
      { id: 'q-sched', rpcId: 'r-sched', preview: 'Scheduled' },
      { id: 'q-ans', rpcId: 'r-ans', preview: 'Question reply' },
    ])
    const directMentions = buildBotMentionRows({ state: team, currentBotId: 'chief' })
    expect(directMentions.map(item => item.text)).toEqual(['@Writer '])
    const roomMentions = buildBotMentionRows({ state: team, currentRoom: team.rooms[0] })
    expect(roomMentions.map(item => item.text)).toEqual(['@Chief ', '@Writer ', '@所有人 '])

    const refGroups = buildReferenceChatGroups({
      state: team,
      currentSessionId: 'chief-part-2',
      currentBotId: 'chief',
      sessions: [
        { ...session('chief-part-2'), title: 'Chief' },
        { ...session('writer-part-1'), title: 'Writer' },
        { ...session('room-part-2'), title: 'Core Team' },
        { ...session('room-part-1'), title: 'Core Team Part 1' },
        { ...session('dsh-1'), title: '架构讨论', updatedAt: 200 },
        { ...session('dsh-sub'), title: 'Subagent', origin: 'subagent', parentSessionId: 'dsh-1', updatedAt: 300 },
      ],
    })
    expect(refGroups.bots).toHaveLength(1)
    expect(refGroups.bots[0]?.mentionLabel).toBe('与 Writer 的对话')
    expect(refGroups.bots[0]?.mentionText).toBe(sessionMentionText('writer-part-1', '与 Writer 的对话'))
    expect(refGroups.conversations.map(item => item.sessionId)).toEqual(['dsh-1'])
    const inserted = insertReferenceAtSelection('请参考', { start: 3, end: 3 }, refGroups.conversations[0]!.mentionText)
    expect(inserted.text).toBe(`请参考 ${refGroups.conversations[0]!.mentionText}`)

    expect(canDeleteBot(team, team.bots[1])).toBe(true)
    expect(canDeleteBot(team, team.bots[0])).toBe(true)
    const soleMainTeam = parseBotState({
      bots: [
        { id: 'chief', sessionId: 'chief-part-2', name: 'Chief', main: true },
        { id: 'priv', sessionId: 'priv-part-1', name: 'Private', main: false, private: true },
      ],
      rooms: [],
      mainBotId: 'chief',
    })
    expect(canDeleteBot(soleMainTeam, soleMainTeam.bots[0])).toBe(false)
    expect(canDeleteBot(soleMainTeam, soleMainTeam.bots[1])).toBe(true)
  })

  it('keeps roster previews scoped to current Harness sessions and rejects stale catalog responses', async () => {
    await runScenarios(['current', 'other-backend', 'replaced', 'aborted'].map(mode => ({ name: mode, run: async () => {
      let current = true
      const controller = new NativeAbortController()
      const client = new BotRemoteClient(async () => envelope({ ...botState(), exchangeTurns: { 'part-2': [2] } }), async () => {
        if (mode === 'replaced') current = false
        if (mode === 'aborted') controller.abort()
        return [{ ...session('part-2', mode === 'other-backend' ? 'cursor' : 'harness'), projections: { values: { turnOutline: [
          { turn: 1, response: 'Visible reply' }, { turn: 2, response: 'Internal exchange' },
        ] } } }, { ...session('part-1'), projections: { values: { turnOutline: [{ turn: 3, response: 'Old part' }] } } }]
      }, () => { if (!current) throw new Error('replaced') })
      const result = client.state(controller.signal as AbortSignal, true)
      if (mode === 'replaced' || mode === 'aborted') await expect(result).rejects.toThrow()
      else expect((await result).bots[0]?.preview).toBe(mode === 'current' ? 'Visible reply' : '')
    } })))
  })

  it('forwards native Bot answers once and rejects unreviewed operations and broad approval', async () => {
    await runScenarios([
      { name: 'aside', endpoint: 'btw', payload: { sessionId: 'bot', text: 'progress?' }, allowed: true },
      { name: 'cancel aside', endpoint: 'btw-cancel', payload: { sessionId: 'bot', id: 'aside' }, allowed: true },
      { name: 'delete aside', endpoint: 'btw-delete', payload: { sessionId: 'bot', cardId: 'aside' }, allowed: true },
      { name: 'continue group', endpoint: 'room-continue', payload: { roomId: 'room' }, allowed: true },
      { name: 'stop room work', endpoint: 'stop-room-work', payload: { roomId: 'room' }, allowed: true },
      { name: 'goal control', endpoint: 'goal-control', payload: { roomId: 'room', action: 'pause' }, allowed: true },
      { name: 'run stats', endpoint: 'run-stats', payload: { botId: 'bot' }, allowed: true },
      { name: 'new part (0.3.0)', endpoint: 'bot-new-part', payload: { botId: 'bot' }, allowed: true },
      { name: 'open earlier part (0.3.0)', endpoint: 'bot-open-part', payload: { botId: 'bot', sessionId: 'part-1' }, allowed: true },
      { name: 'create schedule (0.3.0)', endpoint: 'schedule-create', payload: { title: 'Daily', prompt: 'Brief', target: { botId: 'bot' }, schedule: { kind: 'daily', time: '09:00' } }, allowed: true },
      { name: 'delete schedule (0.3.0)', endpoint: 'schedule-delete', payload: { sessionId: 'part-2', id: 'sched-1' }, allowed: true },
      { name: 'memory view (0.3.0)', endpoint: 'memory-view', payload: { id: 'bot' }, allowed: true },
      { name: 'set prefs (0.3.0)', endpoint: 'set-prefs', payload: { layout: 'bubble' }, allowed: true },
      { name: 'browser takeover (0.3.0)', endpoint: 'browser-takeover', payload: { botId: 'bot' }, allowed: true },
      { name: 'send', endpoint: 'send', payload: { sessionId: 'bot', text: 'hello' }, allowed: true },
      { name: 'card', endpoint: 'view-reply', payload: { sessionId: 'part-2', viewId: 'view', action: 'form', values: { fields: { name: 'value' } } }, allowed: true },
      { name: 'one time', endpoint: 'approval-answer', payload: { id: 'approval', choice: 'allow' }, allowed: true },
      { name: 'reject', endpoint: 'approval-answer', payload: { id: 'approval', choice: 'reject' }, allowed: true },
      { name: 'broad approval', endpoint: 'approval-answer', payload: { choice: 'allow_session' }, allowed: false },
      { name: 'secret request fill', endpoint: 'secret-set', payload: { requestId: 'req-1', value: 'sk-test', scope: 'bot' }, allowed: true },
      { name: 'direct vault store', endpoint: 'secret-store', payload: {}, allowed: false },
      { name: 'local agent registration (0.3.0)', endpoint: 'local-agent-add', payload: {}, allowed: false },
      { name: 'im pairing (0.3.0)', endpoint: 'im-pair', payload: {}, allowed: false },
      { name: 'connector command (0.3.0)', endpoint: 'connector-add', payload: {}, allowed: false },
      { name: 'mail account (0.3.0)', endpoint: 'mail-account-add', payload: {}, allowed: false },
      { name: 'computer control (0.3.0)', endpoint: 'computer-set-enabled', payload: {}, allowed: false },
      { name: 'unknown route operation', endpoint: 'future-operation', payload: {}, allowed: false },
    ].map(row => ({ name: row.name, run: async () => {
      const dispatch = vi.fn(async () => envelope(true))
      const client = new BotRemoteClient(dispatch, async () => [], () => {})
      if (row.allowed) {
        await expect(client.call(row.endpoint as BotOperation, row.payload)).resolves.toBe(true)
        expect(dispatch).toHaveBeenCalledTimes(1)
        expect(dispatch).toHaveBeenCalledWith({ endpoint: row.endpoint, payload: row.payload }, undefined)
      } else { await expect(client.call(row.endpoint as BotOperation, row.payload)).rejects.toThrow(); expect(dispatch).not.toHaveBeenCalled() }
    } })))
    const dispatch = vi.fn(async () => { throw new Error('timeout') })
    const client = new BotRemoteClient(dispatch, async () => [], () => {})
    await expect(client.call('send', { sessionId: 'bot', text: 'hello' })).rejects.toThrow('timeout')
    expect(dispatch).toHaveBeenCalledTimes(1)
  })

  it('rejects Host errors, malformed catalogs, cancellation and late responses without publishing', async () => {
    await runScenarios([
      { name: 'missing plugin', response: { status: 404, json: null } },
      { name: 'missing carrier', response: { status: 503, json: null } },
      { name: 'upstream refusal', response: { status: 200, json: { ok: false, error: { code: 'bot/stale' } } } },
      { name: 'missing current session', response: envelope({ ...botState(), bots: [{ id: 'bot' }] }) },
      { name: 'duplicate identity', response: envelope({ ...botState(), rooms: [{ id: 'bot', members: [] }] }) },
      { name: 'array envelope', response: [] },
    ].map(row => ({ name: row.name, run: async () => {
      const sessions = vi.fn(async () => [])
      const client = new BotRemoteClient(async () => row.response, sessions, () => {})
      await expect(client.resolveSession('bot')).rejects.toThrow()
      expect(sessions).not.toHaveBeenCalled()
    } })))
    let current = true
    const dispatch = vi.fn(async () => { current = false; return envelope(botState()) })
    const client = new BotRemoteClient(dispatch, async () => [], () => { if (!current) throw new Error('replaced') })
    await expect(client.state()).rejects.toThrow('replaced')
    const aborted = new AbortController(); aborted.abort()
    current = true; dispatch.mockClear()
    await expect(client.state(aborted.signal)).rejects.toThrow()
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('supports incremental state polling, preview preservation, and /btw submission with staged references', async () => {
    let stage: 'initial' | 'unchanged' | 'live-update' | 'question-update' = 'initial'
    const dispatch = vi.fn(async (body: { endpoint: BotOperation; payload: Record<string, unknown> | null }) => {
      expect(body.endpoint).toBe('state')
      if (stage === 'initial') {
        expect(body.payload).toEqual({ avatars: 'ref' })
        return envelope({
          ...botState(),
          revision: 10,
          liveKey: 'run1:1',
          modelsKey: 'm1',
          btwCards: {},
        })
      }
      expect(body.payload).toEqual({ since: 10, models: 'm1', live: 'run1:1', avatars: 'ref' })
      if (stage === 'unchanged') {
        return envelope({ revision: 10, unchanged: true, liveKey: 'run1:1' })
      }
      if (stage === 'live-update') {
        return envelope({
          revision: 10,
          unchanged: true,
          liveKey: 'run1:2',
          work: {
            bots: { bot: 'thinking' },
            rooms: {},
            approvals: [{ id: 'app-1', botId: 'bot', sessionId: 'part-2', tool: 'bash', reason: 'run', answerable: true }],
            waiting: {},
            turns: {},
            steered: {},
          },
        })
      }
      return envelope({
        ...botState(),
        revision: 11,
        liveKey: 'run1:3',
        modelsKey: 'm1',
        // Omit models as DS-Bot does when modelsKey matches.
        questions: { 'part-2': { id: 'q-1', question: 'Pick one', options: [{ label: 'A' }] } },
      })
    })
    const client = new BotRemoteClient(
      dispatch,
      async () => [{ ...session('part-2'), projections: { values: { turnOutline: [{ turn: 1, response: 'Cached preview' }] } } }],
      () => {},
    )
    const initial = await client.state(undefined, true)
    expect(initial.revision).toBe(10)
    expect(initial.bots[0]?.preview).toBe('Cached preview')

    // Preserve previous models/defaultModel/modelsKey when Host omits models on a revision bump.
    const seeded = { ...initial, models: [{ ref: 'deepseek/deepseek-chat' }], defaultModel: 'deepseek/deepseek-chat' }

    stage = 'unchanged'
    const unchanged = await client.state(undefined, false, seeded)
    expect(unchanged).toBe(seeded)

    stage = 'live-update'
    const liveUpdated = await client.state(undefined, false, seeded)
    expect(liveUpdated).not.toBe(seeded)
    expect(liveUpdated.liveKey).toBe('run1:2')
    expect(liveUpdated.approvals).toHaveLength(1)
    expect(liveUpdated.bots[0]?.preview).toBe('Cached preview')

    stage = 'question-update'
    const questionUpdated = await client.state(undefined, false, seeded)
    expect(questionUpdated.revision).toBe(11)
    expect(questionUpdated.questions['part-2']).toMatchObject({ id: 'q-1' })
    expect(questionUpdated.models).toEqual([{ ref: 'deepseek/deepseek-chat' }])
    expect(questionUpdated.defaultModel).toBe('deepseek/deepseek-chat')
    expect(questionUpdated.bots[0]?.preview).toBe('Cached preview')

    // Legacy Host without liveKey falls back to full query ({ avatars: 'ref' }) so non-revision updates aren't missed.
    const legacyDispatch = vi.fn(async (body: { endpoint: BotOperation; payload: Record<string, unknown> | null }) => {
      expect(body.payload).toEqual({ avatars: 'ref' })
      return envelope({ ...botState(), revision: 5 })
    })
    const legacyClient = new BotRemoteClient(legacyDispatch, async () => [], () => {})
    const legacyInitial = await legacyClient.state()
    await legacyClient.state(undefined, false, legacyInitial)
    expect(legacyDispatch).toHaveBeenCalledTimes(2)

    const withRefs = formatBotSubmission('/btw summarize this', ['@[Other](dsh-session:abc)'])
    expect(withRefs).toBe('/btw @[Other](dsh-session:abc) summarize this')
    expect(botMessageRequest(initial, 'bot', withRefs)).toEqual({
      endpoint: 'btw',
      payload: { sessionId: 'bot', text: '@[Other](dsh-session:abc) summarize this' },
    })
    expect(botMessageRequest(initial, 'bot', formatBotSubmission('hello', ['@[Other](dsh-session:abc)']))).toEqual({
      endpoint: 'send',
      payload: { sessionId: 'bot', text: '@[Other](dsh-session:abc) hello' },
    })
  })

  it('hydrates v0.4 avatars on demand and preserves inbox, paused rooms, extraDirs, and delta state', async () => {
    const avatarPng = 'data:image/png;base64,iVBORw0KGgo='
    let poll = 0
    const dispatch = vi.fn(async (body: { endpoint: BotOperation; payload: Record<string, unknown> | null }) => {
      if (body.endpoint === 'avatar') {
        if (body.payload?.botId === 'bot') return envelope({ botId: 'bot', ref: 'av-bot-1', image: avatarPng })
        if (body.payload?.roomId === 'room-1') return envelope({ roomId: 'room-1', ref: 'av-room-1', image: avatarPng })
        return envelope({ image: null })
      }
      expect(body.endpoint).toBe('state')
      poll += 1
      if (poll === 1) {
        return envelope({
          revision: 1,
          liveKey: 'live-1',
          bots: [{
            id: 'bot',
            sessionId: 'bot-part-1',
            name: 'Bot',
            extraDirs: ['/tmp/extra'],
            tasks: [{ id: 'task-1', sessionId: 'task-sess-1', name: 'Worker' }],
            avatar: { shape: 'cat', imageRef: 'av-bot-1' },
          }],
          rooms: [{
            id: 'room-1',
            sessionId: 'room-part-1',
            name: 'Room',
            members: ['bot'],
            idlePaused: { reason: 'idle' },
            avatar: { imageRef: 'av-room-1' },
          }],
          agents: [],
          inbox: { items: [{ id: 'in-1', kind: 'approval' }] },
          browserHolds: { bot: { hold: true } },
          secretRequests: { bot: { secret: 'API_KEY' } },
          approvalReviews: [{ id: 'rev-1', status: 'reviewing' }],
          work: { bots: {}, rooms: {}, waiting: {}, turns: {}, steered: {}, paused: { 'room-1': true } },
        })
      }
      return envelope({
        revision: 1,
        unchanged: true,
        liveKey: 'live-2',
        readOnly: 'other-host',
        inbox: { items: [{ id: 'in-2', kind: 'view' }] },
        work: { bots: {}, rooms: {}, approvals: [], waiting: {}, turns: {}, steered: {} },
      })
    })
    const client = new BotRemoteClient(dispatch, async () => [], () => {})
    const first = await client.state(undefined, true)
    expect(first.bots[0]?.avatar).toEqual({ shape: 'cat', imageRef: 'av-bot-1', image: avatarPng })
    expect(first.bots[0]?.extraDirs).toEqual(['/tmp/extra'])
    expect(first.bots[0]?.tasks).toHaveLength(1)
    expect(first.rooms[0]?.paused).toBe(true)
    expect(first.rooms[0]?.idlePaused).toEqual({ reason: 'idle' })
    expect(first.rooms[0]?.avatar).toEqual({ imageRef: 'av-room-1', image: avatarPng })
    expect(first.inbox).toEqual({ items: [{ id: 'in-1', kind: 'approval' }] })
    expect(first.browserHolds).toEqual({ bot: { hold: true } })
    expect(first.secretRequests).toEqual({ bot: { secret: 'API_KEY' } })
    expect(first.approvalReviews).toEqual([{ id: 'rev-1', status: 'reviewing' }])
    expect(dispatch).toHaveBeenCalledWith({ endpoint: 'avatar', payload: { botId: 'bot' } }, undefined)
    expect(dispatch).toHaveBeenCalledWith({ endpoint: 'avatar', payload: { roomId: 'room-1' } }, undefined)

    const second = await client.state(undefined, false, first)
    expect(second.readOnly).toBe('other-host')
    expect(second.inbox).toEqual({ items: [{ id: 'in-2', kind: 'view' }] })
    expect(second.bots[0]?.avatar).toEqual({ shape: 'cat', imageRef: 'av-bot-1', image: avatarPng })
    expect(dispatch).toHaveBeenCalledTimes(4)
  })

  it('negotiates hello capabilities, upgrades to dsBot/call + dsBot/feed, falls back on legacy hosts, and routes /side + v0.4 /btw', async () => {
    async function* emptyFeed() {
      yield { event: 'hello', data: { seq: 1 } }
    }
    const dispatch = vi.fn(async (body: { endpoint: BotOperation; payload: Record<string, unknown> | null }) => {
      expect(body.endpoint).toBe('hello')
      return envelope({
        api: 1,
        capabilities: ['state', 'rpc', 'file-download-chunks'],
        rpc: { call: 'dsBot/call', feed: 'dsBot/feed' },
        revision: 3,
      })
    })
    const rpcCall = vi.fn(async (endpoint: BotOperation, payload: Record<string, unknown> | null) => {
      if (endpoint === 'models') return { ok: true, value: { modelsKey: 'm-rpc' } }
      return { ok: true, value: { endpoint, payload } }
    })
    const openFeedSpy = vi.fn(async () => emptyFeed())
    const client = new BotRemoteClient(dispatch, async () => [], () => {}, {
      call: rpcCall,
      openFeed: openFeedSpy,
    })

    const hello = await client.negotiate()
    expect(hello?.capabilities.has('file-download-chunks')).toBe(true)
    expect(client.hasCapability('rpc')).toBe(true)
    expect(client.supportsFeed()).toBe(true)

    await expect(client.call('models')).resolves.toEqual({ modelsKey: 'm-rpc' })
    expect(rpcCall).toHaveBeenCalledWith('models', null, undefined)
    expect(dispatch).toHaveBeenCalledTimes(1)

    const stream = await client.openFeed()
    expect(stream).toBeDefined()
    expect(openFeedSpy).toHaveBeenCalledTimes(1)

    // Legacy host without hello falls back cleanly without breaking callers.
    const legacyDispatch = vi.fn(async () => ({
      status: 200,
      json: { ok: false, error: { code: 'bot/not-found', message: 'Unknown endpoint' } },
    }))
    const legacyClient = new BotRemoteClient(legacyDispatch, async () => [], () => {}, {
      call: rpcCall,
      openFeed: openFeedSpy,
    })
    expect(await legacyClient.negotiate()).toBeNull()
    expect(legacyClient.supportsFeed()).toBe(false)
    expect(await legacyClient.openFeed()).toBeUndefined()

    const v4State = {
      ...parseBotState({ ...botState(), sideChats: {} }),
      btwSupported: false,
      sideChatsSupported: true,
    }
    expect(formatBotSubmission('/side check latest', ['@[Other](dsh-session:abc)'])).toBe('/side @[Other](dsh-session:abc) check latest')
    expect(botMessageRequest(v4State, 'bot', '/side check latest')).toEqual({
      endpoint: 'side-ask',
      payload: { sessionId: 'bot', recent: true, text: 'check latest' },
    })
    expect(botMessageRequest(v4State, 'bot', '/btw quick check')).toEqual({
      endpoint: 'side-ask',
      payload: { sessionId: 'bot', recent: true, text: 'quick check' },
    })
    for (const op of [
      'connector-disconnect',
      'connector-retry',
      'secret-delete',
      'secret-refresh-external',
      'secret-set',
      'learning-answer',
      'schedule-pause',
      'browser-frame',
      'resume-work',
      'cancel-work',
    ] as const) {
      expect(BOT_OPERATIONS).toContain(op)
    }
  })

  it('guards a staged steer against a stopped, replaced or switched turn', async () => {
    const current = { ...session('part-2'), running: true }
    const turn = { running: true, turn: 'a', startedAt: 10 }
    await runScenarios([
      { name: 'unchanged', selected: current, live: { ...turn }, allowed: true },
      { name: 'changed part', selected: { ...current, sessionId: 'part-3' }, live: turn },
      { name: 'idle catalog', selected: session('part-2'), live: turn },
      { name: 'stopped', selected: current, live: { ...turn, running: false } },
      { name: 'new turn', selected: current, live: { ...turn, turn: 'b' } },
      { name: 'restarted', selected: current, live: { ...turn, startedAt: 20 } },
      { name: 'lost lifecycle', selected: current, live: undefined },
    ].map(row => ({ name: row.name, run: () => {
      expect(canFinishBotSteer('part-2', row.selected, turn, row.live)).toBe(row.allowed === true)
    } })))
  })

  it('routes queue and steer sends without a host version gate', () => {
    expect(BOT_OPERATIONS).toContain('bot-steer-queue')
    const state = parseBotState(botState())
    expect(botMessageRequest(state, 'bot', 'keep going')).toEqual({
      endpoint: 'send',
      payload: { sessionId: 'bot', text: 'keep going' },
    })
    expect(botMessageRequest(state, 'bot', 'keep going', 'steer')).toEqual({
      endpoint: 'send',
      payload: { sessionId: 'bot', text: 'keep going', mode: 'steer' },
    })
    expect(botSteerQueueRequest('bot', ['q-1', 'q-2'])).toEqual({
      endpoint: 'bot-steer-queue',
      payload: { sessionId: 'bot', ids: ['q-1', 'q-2'] },
    })
  })

  it('uses live inbox replacements and rejects cross-session queue actions', async () => {
    const row = { id: 'q-1', source: { kind: 'user', rpcId: 'rpc-1' }, content: [{ type: 'text', text: 'queued' }] }
    const liveInbox = { 'next-turn': [row] }
    const opened = session('part-2', 'harness')
    const live = { ...opened, projections: { values: { inbox: liveInbox } } }
    expect(inboxQueuedItems(botConversationInbox('part-2', opened))).toEqual([])
    expect(inboxQueuedItems(botConversationInbox('part-2', live))).toMatchObject([{ id: 'q-1', rpcId: 'rpc-1' }])
    const settled = { ...live, projections: { values: { inbox: { 'next-turn': [] } } } }
    expect(inboxQueuedItems(botConversationInbox('part-2', settled))).toEqual([])
    await runScenarios([
      { name: 'current session', selected: live, accepted: true },
      { name: 'switched session', selected: { ...live, sessionId: 'part-other' }, accepted: false },
      { name: 'closed session', selected: undefined, accepted: false },
      { name: 'different backend', selected: { ...live, backend: 'codex' as const }, accepted: false },
      { name: 'already consumed', selected: settled, accepted: false },
    ].map(row => ({ name: row.name, run: async () => {
      const perform = vi.fn(async () => ({ ok: true, value: { steered: 1 } }))
      const updateQueue = vi.fn(async () => true)
      await expect(steerBotQueueItem({
        sessionId: 'part-2', privateBot: true, id: 'q-1',
        inbox: botConversationInbox('part-2', row.selected), perform, updateQueue,
      })).resolves.toBe(row.accepted)
      expect(perform).toHaveBeenCalledTimes(row.accepted ? 1 : 0)
      expect(updateQueue).not.toHaveBeenCalled()
    } })))
  })

  it('keeps non-user queue steering on Harness and never replays a failed Bot mutation', async () => {
    await runScenarios([
      { name: 'private user', kind: 'user', privateBot: true, batch: true, accepted: true },
      { name: 'schedule', kind: 'schedule', privateBot: true, batch: false, accepted: true },
      { name: 'question reply', kind: 'user-question-reply', privateBot: true, batch: false, accepted: true },
      { name: 'group user', kind: 'user', privateBot: false, batch: false, accepted: true },
      { name: 'team relay denied', kind: 'bot', privateBot: true, batch: false, accepted: false },
      { name: 'missing source denied', kind: undefined, privateBot: true, batch: false, accepted: false },
    ].map(row => ({ name: row.name, run: async () => {
      const perform = vi.fn(async () => ({ ok: true, value: { steered: 1 } }))
      const updateQueue = vi.fn(async () => true)
      const inbox = { 'next-turn': [{ id: 'q-1', source: { kind: row.kind } }] }
      await expect(steerBotQueueItem({ sessionId: 'part-2', privateBot: row.privateBot, inbox, id: 'q-1', rpcId: 'rpc-1', perform, updateQueue })).resolves.toBe(row.accepted)
      expect(perform).toHaveBeenCalledTimes(row.batch ? 1 : 0)
      expect(updateQueue).toHaveBeenCalledTimes(row.accepted && !row.batch ? 1 : 0)
      if (row.batch) expect(perform).toHaveBeenCalledWith('bot-steer-queue', { sessionId: 'part-2', ids: ['q-1'] })
      if (row.accepted && !row.batch) expect(updateQueue).toHaveBeenCalledWith('q-1', 'rpc-1')
    } })))
    await runScenarios(['rejected', 'zero', 'fallback', 'timeout', 'removed'].map(outcome => ({ name: outcome, run: async () => {
      const perform = vi.fn(async () => {
        if (outcome === 'timeout') throw new Error('timeout')
        return { ok: outcome !== 'rejected', value: { steered: 0, fallback: outcome === 'fallback' } }
      })
      const updateQueue = vi.fn(async () => true)
      const pending = steerBotQueueItem({ sessionId: 'part-2', privateBot: true,
        inbox: { 'next-turn': outcome === 'removed' ? [] : [{ id: 'q-1', source: { kind: 'user' } }] },
        id: 'q-1', perform, updateQueue })
      if (outcome === 'timeout') await expect(pending).rejects.toThrow('timeout')
      else await expect(pending).resolves.toBe(false)
      expect(perform).toHaveBeenCalledTimes(outcome === 'removed' ? 0 : 1)
      expect(updateQueue).not.toHaveBeenCalled()
    } })))
  })

  it('replaces delegation state from live updates and clears it for legacy hosts', () => {
    const delegations = { room: [{ id: 'work-1', botId: 'bot', status: 'running' }] }
    const initial = parseBotState({ ...botState(), revision: 1, liveKey: 'live-1', work: { delegations } })
    expect(initial.work.delegations).toEqual(delegations)
    const settled = { room: [{ id: 'work-1', botId: 'bot', status: 'done' }] }
    const updated = mergeBotStateDelta(initial, { unchanged: true, revision: 1, liveKey: 'live-2', work: { delegations: settled } })!
    expect(updated.work.delegations).toEqual(settled)
    expect(mergeBotStateDelta(updated, { unchanged: true, revision: 1, liveKey: 'live-3', work: {} })!.work.delegations).toBeUndefined()
    expect(parseBotState(botState()).work.delegations).toBeUndefined()
  })

  it('normalizes work.paused arrays from DS-Bot v0.4 and legacy paused maps', () => {
    const parsed = parseBotState({
      bots: [{ id: 'chief', sessionId: 's-1', name: 'Chief' }],
      rooms: [{ id: 'room-1', name: 'Group', members: ['chief'] }],
      work: {
        paused: [
          { id: 'w-1', from: 'chief', to: 'coder', question: 'Continue?' },
          { id: 'w-2', room: 'room-1', goal: 'Fix bug' },
        ],
      },
    })
    expect(pausedWorksList(parsed.work.paused, 'chief')).toHaveLength(1)
    expect(pausedWorksList(parsed.work.paused, 'chief')[0]?.id).toBe('w-1')
    expect(pausedWorksList(parsed.work.paused, undefined, undefined, 'room-1')[0]?.id).toBe('w-2')
    expect(pausedWorksList({ chief: { id: 'legacy-1', from: 'chief' } }, 'chief')[0]?.id).toBe('legacy-1')
  })

  it('lazily negotiates dsBot/call on media/transfer call(), preserves work.activeRooms, failures/sessionMissing, and delta secrets', async () => {
    const dispatch = vi.fn(async (body: { endpoint: BotOperation }) => {
      expect(body.endpoint).toBe('hello')
      return envelope({ api: 1, capabilities: ['rpc', 'file-download-chunks'], rpc: { call: 'dsBot/call', feed: 'dsBot/feed' } })
    })
    const rpcCall = vi.fn(async (endpoint: BotOperation) => {
      if (endpoint === 'stage-image') return { ok: true, value: { id: 'img-1' } }
      return {
        ok: true,
        value: {
          revision: 4,
          liveKey: 'lk-4',
          bots: [{
            id: 'chief',
            sessionId: 's-1',
            name: 'Chief',
            sessionMissing: true,
            failures: { 's-1': { code: 'OVERFLOW', message: 'Context full' } },
          }],
          rooms: [{ id: 'room-1', name: 'Group', members: ['chief'] }],
          work: { bots: {}, rooms: {}, approvals: [], waiting: {}, turns: {}, steered: {}, activeRooms: ['room-1'] },
        },
      }
    })
    const client = new BotRemoteClient(dispatch, async () => [], () => {}, {
      call: rpcCall,
      openFeed: vi.fn(async () => { throw new Error('unused') }),
    })

    await expect(client.call('stage-image', { mediaType: 'image/png', data: 'AQID' })).resolves.toEqual({ id: 'img-1' })
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(rpcCall).toHaveBeenCalledWith('stage-image', { mediaType: 'image/png', data: 'AQID' }, undefined)

    const initial = await client.state()
    expect(rpcCall).toHaveBeenCalledWith('state', { avatars: 'ref' }, undefined)
    expect(initial.work.activeRooms).toEqual(['room-1'])
    expect(initial.bots[0]?.sessionMissing).toBe(true)
    expect(initial.bots[0]?.failures?.['s-1']).toEqual({ code: 'OVERFLOW', message: 'Context full' })

    const updated = parseBotState({
      bots: [{ id: 'chief', sessionId: 's-1', name: 'Chief' }],
      rooms: [{ id: 'room-1', name: 'Group', members: ['chief'] }],
      secrets: [{ name: 'EXISTING', scope: 'all' }],
    })
    const delta = await client.state(undefined, false, updated)
    expect(delta).toBeDefined()
    expect(initial.bots[0]?.id).toBe('chief')

    const merged = (await import('../src/services/bot-catalog')).mergeBotStateDelta(updated, {
      unchanged: true,
      secrets: [{ name: 'OPENAI_KEY', scope: ['chief'] }],
      secretStore: { unlocked: true },
    })
    expect(merged?.secrets).toEqual([{ name: 'OPENAI_KEY', scope: ['chief'] }])
    expect(merged?.secretStore).toEqual({ unlocked: true })
  })

  it('retries negotiate() after transient errors, preserves string sessionMissing, and normalizes pendingBotRequests across arrays/maps', async () => {
    let calls = 0
    const rpcCall = vi.fn(async (endpoint: BotOperation) => ({ ok: true, value: { endpoint } }))
    const retryClient = new BotRemoteClient(
      async () => {
        calls += 1
        if (calls === 1) throw new Error('temporary network blip')
        return envelope({ api: 1, capabilities: ['rpc'], rpc: { call: 'dsBot/call', feed: 'dsBot/feed' } })
      },
      async () => [],
      () => {},
      { call: rpcCall, openFeed: vi.fn(async () => { throw new Error('unused') }) },
    )
    expect(await retryClient.negotiate()).toBeNull()
    expect(retryClient.hasCapability('rpc')).toBe(false)
    const negotiated = await retryClient.negotiate()
    expect(negotiated?.capabilities.has('rpc')).toBe(true)
    await expect(retryClient.call('models')).resolves.toEqual({ endpoint: 'models' })
    expect(rpcCall).toHaveBeenCalledTimes(1)

    const parsedMissing = parseBotState({
      bots: [{ id: 'chief', sessionId: 's-1', name: 'Chief', sessionMissing: 's-1' }],
      rooms: [],
    })
    expect(parsedMissing.bots[0]?.sessionMissing).toBe('s-1')

    expect(pendingBotRequests({
      chief: [
        { id: 'r1', status: 'answered' },
        { id: 'r2', status: 'pending', name: 'OPENAI_KEY' },
      ],
    }, 'chief', 's-1').map(r => r.id)).toEqual(['r2'])
    expect(pendingBotRequests({
      's-1': { reqMapKey: { id: 'r3', status: 'pending' }, doneKey: { id: 'r4', status: 'cancelled' } },
    }, 'chief', 's-1').map(r => r.id)).toEqual(['r3'])
    expect(pendingBotRequests({
      chief: { id: 'r5', kind: 'fill' },
    }, 'chief').map(r => r.id)).toEqual(['r5'])
  })
})
