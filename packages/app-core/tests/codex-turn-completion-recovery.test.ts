import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import type { CodexStream } from '@ds-harness-remote/client-core'
import type { RemoteSession } from '../src/types'
import { contextPressureFromProjection } from '../src/lib/session-usage'

const mocks = vi.hoisted(() => ({
  checkHealth: vi.fn<() => Promise<boolean>>(),
  codexRequest: vi.fn<(method: string, params?: unknown, signal?: AbortSignal) => Promise<unknown>>(),
  codexSubscribe: vi.fn<(
    threadId: string,
    onFrame: (frame: { method: string; params: unknown }) => void,
    signal?: AbortSignal,
    onClose?: (reason: string) => void,
  ) => Promise<CodexStream>>(),
}))

vi.mock('expo-haptics', () => ({
  impactAsync: vi.fn(async () => undefined),
  notificationAsync: vi.fn(async () => undefined),
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium' },
  NotificationFeedbackType: { Success: 'success', Warning: 'warning' },
}))
vi.mock('../src/services/network-route', () => ({
  isAppActive: () => true,
  resolveAutomaticPreferredTransports: async () => ['relay'] as const,
}))
vi.mock('../src/services/server-session', () => ({
  serverSession: {
    authenticate: async () => ({
      api: { turnCredentials: async () => [], discoverHostGateway: async () => 'https://relay.example.test' },
      credentials: { accessToken: 'token-test' },
    }),
  },
}))
vi.mock('../src/services/storage', () => ({
  loadHostGateway: async () => null,
  saveHostGateway: vi.fn(async () => undefined),
  loadCodexPermissionPresets: async () => ({}),
  saveCodexPermissionPreset: vi.fn(async () => undefined),
  saveRecentWorkspaces: vi.fn(async () => undefined),
  saveLastConnectedDeviceId: vi.fn(async () => undefined),
  saveFavoriteWorkspaces: vi.fn(async () => undefined),
}))
vi.mock('../src/services/remote-runtime', () => {
  const proxyClient = {
    hostDescribe: async () => ({}),
    workspaceList: async () => ({ items: [] }),
    sessionList: async () => [],
  }
  const codexClient = {
    async getGoal(threadId: string, signal?: AbortSignal) {
      const value = await mocks.codexRequest('thread/goal/get', { threadId }, signal) as { goal?: unknown }
      if (value.goal === undefined) throw Error('Goal is unavailable')
      return value.goal
    },
    async setGoal(threadId: string, update: Record<string, unknown>) {
      const value = await mocks.codexRequest('thread/goal/set', { threadId, ...update, origin: 'user' }) as { goal: unknown }
      return value.goal
    },
    async clearGoal(threadId: string) {
      await mocks.codexRequest('thread/goal/clear', { threadId, origin: 'user' })
    },
    interrupt: async (threadId: string, turnId: string) => mocks.codexRequest('turn/interrupt', { threadId, turnId }),
    request: mocks.codexRequest,
    subscribe: mocks.codexSubscribe,
  }
  return {
    AndroidRemoteRuntime: class {
      async prepareConnection() {}
      async connect() {}
      async close() {}
      async checkHealth() { return mocks.checkHealth() }
      async promoteTransport() {}
      async configureHistory() {}
      async refreshBackends() {}
      async getNetworkDetails() { return undefined }
      getStats() { return { mode: 'Relay' as const, connected: true } }
      requireProxy() { return proxyClient }
      requireCodex() { return codexClient }
      hasSessionEvents() { return true }
      hasWorkspaceGit() { return false }
      hasWorkspaceGitTurns() { return false }
      hasCodex() { return true }
      hasCursor() { return false }
      hasAntigravity() { return false }
      hasPi() { return false }
      hasOpencode() { return false }
      hasClaude() { return false }
      hasHermes() { return false }
      hasKimi() { return false }
      hasCopilot() { return false }
      hasAcpBackend() { return false }
      customAcpBackends() { return [] }
      hasAttentionInbox() { return false }
      getAttentionClient() { return undefined }
    },
  }
})

import { codexChildSessions, codexParentSession } from '../src/services/codex-subagents'
import { browseKey, browseScope } from '../src/services/browse-memory'
import { reconcileActiveCodexSession, reconcileCodexSessionIfNeeded } from '../src/state/codex-reconcile'
import { createConnectionActions } from '../src/state/connection-actions'
import { createPromptActions } from '../src/state/prompt-actions'
import { createSessionActions } from '../src/state/session-actions'
import { createSessionEventActions } from '../src/state/session-event-actions'
import { SessionRuntime } from '../src/state/session-runtime'
import { disconnected, type AppState } from '../src/state/store-state'
import { createWorkspaceActions } from '../src/state/workspace-actions'

function createHarness() {
  let runtime!: SessionRuntime
  const store = createStore<AppState>((set, get) => {
    runtime = new SessionRuntime({
      get: () => store.getState(),
      set: updater => store.setState(updater as never),
    })
    return {
      ...({
        bootPhase: 'ready',
        devices: [],
        config: { baseUrl: 'https://relay.example.test' } as never,
        identity: { publicKey: 'pk-1', secretKey: 'sk-1' } as never,
        connection: disconnected,
        transportPreference: 'relay',
        compactHistory: false,
        defaultPermissionPreset: 'workspace-write',
        workspaces: [],
        sessions: [],
        archivedSessionIds: [],
        pinnedSessionIds: [],
        favoriteWorkspaces: [],
        recentWorkspaces: [],
        currentWorkSessionIds: [],
        messages: {},
        feedbackBySession: {},
        sessionLifecycles: {},
        sessionProjectionSeqs: {},
        historyHasMore: false,
        historyLoadingOlder: false,
        permissionSelecting: false,
        modelSelecting: false,
        agentPresetLoading: false,
        agentPresetSelecting: false,
        scheduleTasks: [],
        scheduleLoading: false,
        hostSessionEvents: false,
        hostWorkspaceGit: false,
        hostWorkspaceGitTurns: false,
        codexAvailable: true,
        cursorAvailable: false,
        antigravityAvailable: false,
        piAvailable: false,
        opencodeAvailable: false,
        claudeAvailable: false,
        hermesAvailable: false,
        kimiAvailable: false,
        copilotAvailable: false,
        requireReauth: async () => undefined,
        sendMessage: async () => 'sent',
      } as unknown as AppState),
      ...createConnectionActions({ set, get, runtime }),
      ...createSessionActions({ set, get, runtime }),
      ...createPromptActions({ set, get, runtime }),
      ...createSessionEventActions({ set, get, runtime }),
      ...createWorkspaceActions({
        set,
        get,
        connection: runtime.connection,
        getConnectionGeneration: () => runtime.connectionGeneration,
        closeActiveCursorStream: notify => runtime.closeActiveCursorStream(notify),
        reconcileCodexSession: (selected, previousSelected) =>
          reconcileCodexSessionIfNeeded({ get, set, runtime }, selected, previousSelected),
      }),
    }
  })
  return { store, runtime }
}

const completedHistoryPage = (replyText = 'Completed while mobile was backgrounded.') => ({
  header: { version: 1, id: 'codex:thread-1', createdAt: 100 },
  cursor: 3,
  nextTurn: 2,
  hasMore: false,
  records: [
    {
      type: 'event',
      event: {
        seq: 1,
        time: 1_764_300_000_000,
        type: 'user/message',
        data: {
          turn: 1,
          message: {
            id: 'u-1',
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'Check build' }],
          },
        },
      },
    },
    {
      type: 'event',
      event: {
        seq: 2,
        time: 1_764_300_002_000,
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          message: {
            id: 'a-1',
            content: [{ type: 'text', text: replyText }],
          },
        },
      },
    },
    {
      type: 'event',
      event: {
        seq: 3,
        time: 1_764_300_002_000,
        type: 'turn/end',
        data: { turn: 1, reason: { kind: 'completed' } },
      },
    },
  ],
})

const inProgressHistoryPage = (activeTurnId = 'turn-1') => ({
  header: { version: 1, id: 'codex:thread-1', createdAt: 100 },
  cursor: 1,
  nextTurn: 2,
  hasMore: false,
  activeTurnId,
  records: [
    {
      type: 'event',
      event: {
        seq: 1,
        time: 1_764_300_000_000,
        type: 'user/message',
        data: {
          turn: 1,
          message: {
            id: 'u-1',
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'Check build' }],
          },
        },
      },
    },
  ],
})

const codexSessionFixture = (running = true, updatedAt = 200): RemoteSession => ({
  sessionId: 'codex:thread-1',
  backend: 'codex',
  nativeId: 'thread-1',
  title: 'Thread 1',
  cwd: '/repo',
  blank: false,
  updatedAt,
  running,
})

describe('Codex turn completion recovery (#655)', () => {
  beforeEach(() => {
    mocks.checkHealth.mockReset().mockResolvedValue(true)
    mocks.codexRequest.mockReset()
    mocks.codexSubscribe.mockReset().mockImplementation(async () => ({
      streamId: 'stream-1',
      close: vi.fn(async () => undefined),
    }))
  })

  it('opens V2 children through Codex and returns through nested parents missing from thread/list', async () => {
    const { store } = createHarness()
    const device = { deviceId: 'host-1', name: 'Host 1', trusted: true, identityKey: 'ik-1' } as never
    expect(await store.getState().connectDevice(device)).toBe(true)
    const root = codexSessionFixture(false)
    store.setState({ sessions: [root] })
    const paths = new Map([
      ['child', { parent_thread_id: 'thread-1', agent_path: '/root/review' }],
      ['nested', { parent_thread_id: 'child', agent_path: '/root/review/api' }],
    ])
    mocks.codexRequest.mockImplementation(async (method, params) => {
      const { threadId } = params as { threadId: string }
      const spawn = paths.get(threadId)
      if (method === 'thread/read') return { thread: {
        id: threadId, cwd: '/repo', status: { type: 'idle' }, createdAt: 100, updatedAt: 200,
        ...(spawn ? { source: { subAgent: { thread_spawn: spawn } }, parentThreadId: spawn.parent_thread_id } : {}),
      } }
      if (method === 'dsh/sessionHistory') return {
        header: { id: `codex:${threadId}` }, hasMore: false,
        records: [...paths].filter(([, row]) => row.parent_thread_id === threadId).map(([id, row]) => ({
          type: 'event', event: { type: 'tool/call', seq: 1, time: 100, data: {
            callId: 'agent-1', name: 'codex.subagent',
            arguments: JSON.stringify({ agentThreadId: id, agentPath: row.agent_path, kind: 'completed' }),
          } },
        })),
      }
      if (method === 'model/list') return { data: [{ model: 'gpt-5' }] }
      return {}
    })
    const children = () => {
      const { selectedSession, messages } = store.getState()
      return codexChildSessions(selectedSession!, messages[selectedSession!.sessionId] ?? [])
    }
    const parent = () => codexParentSession(store.getState().selectedSession!, store.getState().sessions)
    const open = store.getState().openSession
    expect(await open(root)).toBe(true)
    expect(await open(children()[0]!)).toBe(true)
    expect(store.getState().selectedSession).toMatchObject({ sessionId: 'codex:child', origin: 'subagent', title: 'review' })
    expect(await open(children()[0]!)).toBe(true)
    expect(parent()).toMatchObject({ backend: 'codex', nativeId: 'child' })
    expect(await open(parent()!)).toBe(true)
    expect(parent()?.sessionId).toBe(root.sessionId)
    expect(await open(parent()!)).toBe(true)
    expect(children()).toMatchObject([{ sessionId: 'codex:child', running: false }])
    expect(store.getState().sessions.map(item => item.sessionId)).toEqual([root.sessionId])
    expect(mocks.codexSubscribe.mock.calls.map(([id]) => id)).toEqual(['thread-1', 'child', 'nested', 'child', 'thread-1'])
  })

  it('clears stale running state on normal openSession when thread/read is active but dsh/sessionHistory has no activeTurnId', async () => {
    const { store, runtime } = createHarness()
    const device = { deviceId: 'host-1', name: 'Host 1', trusted: true, identityKey: 'ik-1' } as never
    expect(await store.getState().connectDevice(device)).toBe(true)

    const staleThread = {
      id: 'thread-1',
      cwd: '/repo',
      preview: 'Check build',
      status: { type: 'active', activeFlags: [] },
      createdAt: 100,
      updatedAt: 200,
    }
    mocks.codexRequest.mockImplementation(async (method: string) => {
      if (method === 'thread/read') return { thread: staleThread }
      if (method === 'dsh/sessionHistory') return completedHistoryPage('Finished reply from disk.')
      if (method === 'model/list') return { data: [{ model: 'gpt-5' }] }
      return {}
    })

    const cachedRunning = codexSessionFixture(true, 200_000)
    store.setState({ sessions: [cachedRunning] })
    expect(await store.getState().openSession(cachedRunning)).toBe(true)

    expect(store.getState().selectedSession?.running).toBe(false)
    expect(store.getState().sessions.find(s => s.sessionId === 'codex:thread-1')?.running).toBe(false)
    expect(runtime.activeCodexTimeline?.activeTurnId).toBeUndefined()
    expect(runtime.activeCodexTimeline?.session.status).toBe('idle')
    expect(store.getState().messages['codex:thread-1']).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'a-1', role: 'assistant', text: 'Finished reply from disk.' }),
    ]))
  })

  it('keeps an active Goal running between turns and clears it on Goal completion', async () => {
    const { store, runtime } = createHarness()
    const device = { deviceId: 'host-1', name: 'Host 1', trusted: true, identityKey: 'ik-1' } as never
    expect(await store.getState().connectDevice(device)).toBe(true)
    mocks.codexRequest.mockImplementation(async (method: string) => {
      if (method === 'thread/read') return { thread: {
        id: 'thread-1', cwd: '/repo', status: { type: 'idle' }, createdAt: 100, updatedAt: 200,
      } }
      if (method === 'dsh/sessionHistory') return { ...completedHistoryPage('First turn finished.'), goalActive: true }
      if (method === 'model/list') return { data: [{ model: 'gpt-5' }] }
      return {}
    })

    const session = codexSessionFixture(false, 200_000)
    store.setState({ sessions: [session] })
    expect(await store.getState().openSession(session)).toBe(true)
    expect(runtime.activeCodexTimeline?.activeTurnId).toBeUndefined()
    expect(store.getState().selectedSession?.running).toBe(true)
    expect(store.getState().sessions.find(item => item.sessionId === session.sessionId)?.running).toBe(true)

    store.getState().handleCodexFrames([{ method: 'dsh/goalStatus', params: { goalActive: false } }])
    expect(store.getState().selectedSession?.running).toBe(false)
  })

  it('stops Goals between turns and before interrupting active turns without replaying mutations', async () => {
    await runScenarios([
      { name: 'between turns', activeGoal: true, turn: false, pauseFails: false },
      { name: 'active Goal turn', activeGoal: true, turn: true, pauseFails: false },
      { name: 'ordinary turn', activeGoal: false, turn: true, pauseFails: false },
      { name: 'uncertain pause', activeGoal: true, turn: true, pauseFails: true },
      { name: 'turn starts during pause', activeGoal: true, turn: false, pauseFails: false, startsTurn: true },
      { name: 'switch during pause', activeGoal: true, turn: false, pauseFails: false, superseded: true },
    ].map(scenario => ({ name: scenario.name, run: async () => {
      mocks.codexRequest.mockReset()
      const { store, runtime } = createHarness()
      const device = { deviceId: 'host-1', name: 'Host 1', trusted: true, identityKey: 'ik-1' } as never
      expect(await store.getState().connectDevice(device)).toBe(true)
      const goal = { threadId: 'thread-1', objective: 'Finish checks', status: 'active', tokensUsed: 0 }
      let paused = false
      let turn = scenario.turn
      const superseded = 'superseded' in scenario && scenario.superseded === true
      const startsTurn = 'startsTurn' in scenario && scenario.startsTurn === true
      mocks.codexRequest.mockImplementation(async method => {
        if (method === 'thread/read') return { thread: {
          id: 'thread-1', cwd: '/repo', status: { type: scenario.turn ? 'active' : 'idle' }, createdAt: 100, updatedAt: 200,
        } }
        if (method === 'dsh/sessionHistory') return {
          ...(turn ? inProgressHistoryPage() : completedHistoryPage()),
          goalActive: scenario.activeGoal && !paused,
        }
        if (method === 'model/list') return { data: [{ model: 'gpt-5' }] }
        if (method === 'thread/goal/get') return { goal: scenario.activeGoal ? goal : null }
        if (method === 'thread/goal/set') {
          if (scenario.pauseFails) throw Object.assign(new Error('Request timed out'), { code: 'TIMEOUT' })
          paused = true
          if (startsTurn) turn = true
          if (superseded) {
            runtime.sessionLoadGeneration++
            store.setState({ selectedSession: undefined })
          }
          return { goal: { ...goal, status: 'paused' } }
        }
        if (method === 'turn/interrupt') return {}
        throw Error(method)
      })
      const session = codexSessionFixture(scenario.turn, 200_000)
      store.setState({ sessions: [session] })
      expect(await store.getState().openSession(session)).toBe(true)
      await vi.waitFor(() => expect(runtime.activeCodexTimeline?.session.goal).toEqual(scenario.activeGoal ? goal : null))
      mocks.codexRequest.mockClear()
      await store.getState().stopSession()
      const mutations = mocks.codexRequest.mock.calls.filter(([method]) => method !== 'dsh/sessionHistory')
      expect(mutations.map(([method]) => method)).toEqual(scenario.activeGoal
        ? scenario.pauseFails || superseded || !turn ? ['thread/goal/set'] : ['thread/goal/set', 'turn/interrupt']
        : ['turn/interrupt'])
      if (scenario.activeGoal) expect(mutations[0]?.[1]).toEqual({ threadId: 'thread-1', status: 'paused', origin: 'user' })
      if (scenario.pauseFails || superseded) {
        if (scenario.pauseFails) expect(store.getState().error).toBeTruthy()
        expect(runtime.activeCodexTimeline?.session.goal?.status).toBe('active')
      } else {
        expect(store.getState().error).toBeUndefined()
        if (scenario.activeGoal) expect(runtime.activeCodexTimeline?.session.goal?.status).toBe('paused')
      }
      expect(store.getState().selectedSession?.running).toBe(superseded ? undefined : scenario.turn)
      expect(store.getState().busyAction).toBeUndefined()
    } })))
  })

  it('projects a native Goal on open, renders completion, and routes slash commands as goal RPCs', async () => {
    const { store } = createHarness()
    const device = { deviceId: 'host-1', name: 'Host 1', trusted: true, identityKey: 'ik-1' } as never
    expect(await store.getState().connectDevice(device)).toBe(true)
    const threadId = 'thread-1'
    const goal = { threadId, objective: 'Finish checks', status: 'active', tokensUsed: 0 }
    mocks.codexRequest.mockImplementation(async method => {
      if (method === 'thread/read') return { thread: {
        id: threadId, cwd: '/repo', status: { type: 'idle' }, createdAt: 100, updatedAt: 200,
      } }
      if (method === 'dsh/sessionHistory') return completedHistoryPage()
      if (method === 'model/list') return { data: [{ model: 'gpt-5' }] }
      if (method === 'thread/goal/get') return { goal }
      if (method === 'thread/goal/set') return { goal: { ...goal, status: 'paused' } }
      if (method === 'thread/goal/clear') return { cleared: true }
      throw Error(method)
    })

    const session = codexSessionFixture(false, 200_000)
    store.setState({ sessions: [session] })
    expect(await store.getState().openSession(session)).toBe(true)
    const selected = () => store.getState().selectedSession
    await vi.waitFor(() => expect(selected()?.projections?.values?.goal).toMatchObject({ goal: { phase: 'active' } }))
    expect(await store.getState().sendMessage('/goal pause')).toBe('sent')
    expect(mocks.codexRequest).toHaveBeenCalledWith('thread/goal/set', {
      threadId, status: 'paused', origin: 'user',
    })
    expect(selected()?.projections?.values?.goal).toMatchObject({ goal: { phase: 'paused' } })

    store.getState().handleCodexFrame({
      method: 'thread/goal/updated', params: { threadId, goal: { ...goal, status: 'complete' } },
    })
    expect(selected()).toMatchObject({ running: false, projections: { values: { goal: { goal: { phase: 'complete' } } } } })
    expect(await store.getState().sendMessage('/goal clear')).toBe('sent')
    expect(selected()?.projections?.values?.goal).toBeNull()
    expect(mocks.codexRequest.mock.calls.some(([method]) => method === 'turn/start' || method === 'turn/steer')).toBe(false)
  })

  it('keeps the confirmed goal across catalog refreshes until an explicit clear', async () => {
    await runScenarios(['paused', 'complete', 'failed-read', 'live-update', 'clear'].map(name => ({ name, run: async () => {
      mocks.codexRequest.mockReset()
      const { store, runtime } = createHarness()
      expect(await store.getState().connectDevice({ deviceId: 'host-1', name: 'Host 1', trusted: true, identityKey: 'ik-1' } as never)).toBe(true)
      const thread = { id: 'thread-1', cwd: '/repo', status: { type: 'idle' }, createdAt: 100, updatedAt: 200 }
      const goal = { threadId: thread.id, objective: 'Finish checks', status: name === 'complete' ? 'complete' : 'paused', tokensUsed: 0 }
      let refreshing = false
      let finish!: (value: unknown) => void
      const pending = new Promise(resolve => { finish = resolve })
      mocks.codexRequest.mockImplementation(async method => {
        if (method === 'thread/read') return { thread }
        if (method === 'thread/list') return { data: [thread], nextCursor: null }
        if (method === 'project/list' || method === 'model/list') return { data: [] }
        if (method === 'dsh/sessionHistory') return completedHistoryPage()
        if (method === 'thread/goal/get') return refreshing ? pending : { goal }
        throw Error(method)
      })
      const session = codexSessionFixture(false, 200_000)
      store.setState({ sessions: [session] })
      expect(await store.getState().openSession(session)).toBe(true)
      const selectedGoal = () => store.getState().selectedSession?.projections?.values?.goal
      await vi.waitFor(() => expect(selectedGoal()).toMatchObject({ goal: { phase: goal.status } }))
      refreshing = true
      await store.getState().refreshWorkspaces('codex')
      expect(selectedGoal()).toMatchObject({ goal: { phase: goal.status } })
      expect(store.getState().sessions[0]?.projections?.values?.goal).toEqual(selectedGoal())
      if (name === 'live-update') store.getState().handleCodexFrame({
        method: 'thread/goal/updated', params: { threadId: thread.id, goal: { ...goal, status: 'active' } },
      })
      finish(name === 'failed-read' ? {} : { goal: name === 'clear' ? null : goal })
      await new Promise(resolve => setTimeout(resolve, 0))
      if (name === 'clear') expect(selectedGoal()).toBeNull()
      else expect(selectedGoal()).toMatchObject({ goal: { phase: name === 'live-update' ? 'active' : goal.status } })
      await store.getState().refreshWorkspaces('codex')
      if (name === 'clear') expect(selectedGoal()).toBeNull()
      else expect(selectedGoal()).toBeDefined()
      await runtime.closeActiveCodexStream()
    } })))
  })

  it('refreshes external Goals while idle and fences failed or superseded reads', async () => {
    await runScenarios(['external', 'foreground', 'failed-initial', 'live-update', 'switch', 'failed-refresh', 'clear'].map(name => ({ name, run: async () => {
      mocks.codexRequest.mockReset()
      const { store, runtime } = createHarness()
      const device = { deviceId: 'host-1', name: 'Host 1', trusted: true, identityKey: 'ik-1' } as never
      expect(await store.getState().connectDevice(device)).toBe(true)
      const goal = { threadId: 'thread-1', objective: 'Finish checks', status: 'paused', tokensUsed: 0 }
      let refresh = false
      let finish!: (value: unknown) => void
      const pending = new Promise(resolve => { finish = resolve })
      mocks.codexRequest.mockImplementation(async method => {
        if (method === 'thread/read') return { thread: {
          id: 'thread-1', cwd: '/repo', status: { type: 'idle' }, createdAt: 100, updatedAt: 200,
        } }
        if (method === 'dsh/sessionHistory') return completedHistoryPage()
        if (method === 'model/list') return { data: [] }
        if (method === 'thread/goal/get') {
          if (refresh) return pending
          if (name === 'failed-initial') throw Error('Temporary failure')
          return { goal: name === 'failed-refresh' || name === 'clear' ? goal : null }
        }
        throw Error(method)
      })
      const session = codexSessionFixture(false, 200_000)
      store.setState({ sessions: [session] })
      expect(await store.getState().openSession(session)).toBe(true)
      await vi.waitFor(() => expect(mocks.codexRequest.mock.calls.some(([method]) => method === 'thread/goal/get')).toBe(true))
      await new Promise(resolve => setTimeout(resolve, 0))
      refresh = true
      const access = { get: store.getState, set: store.setState, runtime }
      if (name === 'foreground') await store.getState().resumeConnection()
      else reconcileCodexSessionIfNeeded(access, store.getState().selectedSession!)
      await vi.waitFor(() => expect(mocks.codexRequest.mock.calls.filter(([method]) => method === 'thread/goal/get')).toHaveLength(2))
      if (name === 'live-update') store.getState().handleCodexFrame({
        method: 'thread/goal/updated', params: { threadId: 'thread-1', goal: { ...goal, status: 'complete' } },
      })
      if (name === 'switch') {
        runtime.sessionLoadGeneration++
        store.setState({ selectedSession: { ...session, sessionId: 'codex:other' } })
      }
      finish(name === 'failed-refresh' ? {} : { goal: name === 'clear' ? null : { ...goal, status: 'active' } })
      await new Promise(resolve => setTimeout(resolve, 0))
      const projection = store.getState().selectedSession?.projections?.values?.goal
      if (name === 'switch') expect(projection).toBeUndefined()
      else if (name === 'clear') expect(projection).toBeNull()
      else expect(projection).toMatchObject({ goal: { phase: name === 'live-update' ? 'complete' : name === 'failed-refresh' ? 'paused' : 'active' } })
      expect(mocks.codexRequest.mock.calls.some(([method]) => ['thread/goal/set', 'turn/start', 'turn/steer'].includes(method))).toBe(false)
      await runtime.closeActiveCodexStream()
    } })))
  })

  it('routes explicit goal controls once and fences offline, busy and superseded actions', async () => {
    await runScenarios(['edit', 'resume', 'pause', 'offline', 'not-ready', 'busy', 'wrong-session', 'empty', 'failure', 'switch', 'live'].map(name => ({ name, run: async () => {
      mocks.codexRequest.mockReset()
      const { store, runtime } = createHarness()
      const device = { deviceId: 'host-1', name: 'Host 1', trusted: true, identityKey: 'ik-1' } as never
      expect(await store.getState().connectDevice(device)).toBe(true)
      const goal = { threadId: 'thread-1', objective: 'Original', status: 'blocked', tokensUsed: 0 }
      let finish!: (value: unknown) => void
      const pending = new Promise(resolve => { finish = resolve })
      mocks.codexRequest.mockImplementation(async (method, params) => {
        if (method === 'thread/read') return { thread: {
          id: 'thread-1', cwd: '/repo', status: { type: 'idle' }, createdAt: 100, updatedAt: 200,
        } }
        if (method === 'dsh/sessionHistory') return completedHistoryPage()
        if (method === 'model/list') return { data: [] }
        if (method === 'thread/goal/get') return { goal }
        if (method === 'thread/goal/set') {
          if (name === 'failure') throw Error('Unconfirmed')
          if (name === 'switch' || name === 'live') return pending
          return { goal: { ...goal, ...params as object } }
        }
        throw Error(method)
      })
      const session = codexSessionFixture(false, 200_000)
      store.setState({ sessions: [session] })
      expect(await store.getState().openSession(session)).toBe(true)
      await vi.waitFor(() => expect(runtime.activeCodexTimeline?.session.goal).toEqual(goal))
      if (name === 'offline') store.setState({ connection: disconnected })
      if (name === 'not-ready') store.setState({ codexReadySessionId: undefined })
      if (name === 'busy') store.setState({ busyAction: 'command' })
      const update = name === 'edit' ? { objective: 'resume' }
        : name === 'empty' ? { objective: '   ' } : { status: name === 'pause' ? 'paused' as const : 'active' as const }
      const action = store.getState().updateCodexGoal(name === 'wrong-session' ? 'codex:other' : session.sessionId, update)
      if (name === 'switch' || name === 'live') {
        expect(await store.getState().updateCodexGoal(session.sessionId, { status: 'active' })).toBe(false)
        if (name === 'switch') {
          runtime.sessionLoadGeneration++
          // Even returning to the same thread must not accept the old response.
        } else store.getState().handleCodexFrame({
          method: 'thread/goal/updated', params: { threadId: 'thread-1', goal: { ...goal, status: 'complete' } },
        })
        finish({ goal: { ...goal, status: 'active' } })
      }
      const result = await action
      const rejected = ['offline', 'not-ready', 'busy', 'wrong-session', 'empty'].includes(name)
      expect(mocks.codexRequest.mock.calls.filter(([method]) => method === 'thread/goal/set')).toHaveLength(rejected ? 0 : 1)
      if (rejected || name === 'failure') expect(result).toBe(false)
      if (name === 'edit') {
        expect(mocks.codexRequest).toHaveBeenCalledWith('thread/goal/set', { threadId: 'thread-1', objective: 'resume', origin: 'user' })
        expect(runtime.activeCodexTimeline?.session.goal?.objective).toBe('resume')
      } else expect(runtime.activeCodexTimeline?.session.goal?.status).toBe(name === 'live' ? 'complete'
        : rejected || name === 'failure' || name === 'switch' ? 'blocked' : name === 'pause' ? 'paused' : 'active')
      expect(mocks.codexRequest.mock.calls.some(([method]) => ['turn/start', 'turn/steer', 'thread/goal/clear'].includes(method))).toBe(false)
      await runtime.closeActiveCodexStream()
    } })))
  })

  it('automatically reopens a session selected while disconnected/connecting once connectDevice finishes', async () => {
    const { store, runtime } = createHarness()
    const device = { deviceId: 'host-1', name: 'Host 1', trusted: true, identityKey: 'ik-1' } as never
    store.setState({ selectedDevice: device })

    const cachedRunning = codexSessionFixture(true, 200_000)
    expect(await store.getState().openSession(cachedRunning)).toBe(true)
    expect(runtime.offlineOnlySessionIds.has('codex:thread-1')).toBe(true)

    mocks.codexRequest.mockImplementation(async (method: string) => {
      if (method === 'thread/read') {
        return {
          thread: { id: 'thread-1', cwd: '/repo', status: { type: 'idle' }, createdAt: 100, updatedAt: 200 },
        }
      }
      if (method === 'dsh/sessionHistory') return completedHistoryPage('Loaded after cold start connect.')
      if (method === 'model/list') return { data: [{ model: 'gpt-5' }] }
      return {}
    })

    expect(await store.getState().connectDevice(device)).toBe(true)

    await vi.waitFor(() => {
      expect(runtime.offlineOnlySessionIds.has('codex:thread-1')).toBe(false)
      expect(store.getState().codexReadySessionId).toBe('codex:thread-1')
    })
    expect(store.getState().selectedSession?.running).toBe(false)
    expect(store.getState().messages['codex:thread-1']).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'a-1', role: 'assistant', text: 'Loaded after cold start connect.' }),
    ]))
  })

  it('keeps the Codex prefix while rolling back a paged reply and deleting the old tail', async () => {
    const { store } = createHarness()
    const target = codexSessionFixture(false)
    const sessionId = target.sessionId
    const cached = { kind: 'message' as const, role: 'assistant' as const, createdAt: 1, sessionId, text: 'cached' }
    store.setState({
      connection: { ...disconnected, phase: 'connected' }, sessions: [target],
      messages: { [sessionId]: [
        { ...cached, id: 'prefix', nativeSeq: 0 },
        { ...cached, id: 'u-1', role: 'user', nativeSeq: 1 },
        { ...cached, id: 'a-1', nativeSeq: 2, nativeRevisionSeq: 4 },
        { ...cached, id: 'tail', nativeSeq: 5 },
      ] },
    })
    mocks.codexRequest.mockImplementation(async method => {
      if (method === 'thread/read') return {
        thread: { id: 'thread-1', cwd: '/repo', status: { type: 'idle' }, createdAt: 100, updatedAt: 200 },
      }
      if (method === 'dsh/sessionHistory') return { ...completedHistoryPage('restored'), hasMore: true }
      return {}
    })
    expect(await store.getState().openSession(target, { fillCompletedTurn: false })).toBe(true)
    expect(store.getState().messages[sessionId]).toMatchObject([
      { id: 'prefix' }, { id: 'u-1' }, { id: 'a-1', text: 'restored', nativeRevisionSeq: 2 },
    ])
  })

  it('accepts only the newest background read even when the older request finishes first', async () => {
    const { store, runtime } = createHarness()
    const target = codexSessionFixture(true, 200_000)
    runtime.activeCodexStream = { streamId: 'stream', close: async () => undefined } as CodexStream
    store.setState({ connection: { ...disconnected, phase: 'connected' }, selectedSession: target, sessions: [target] })
    const read = () => reconcileActiveCodexSession({ get: store.getState, set: store.setState, runtime }, target, runtime.connectionGeneration)
    const older = Promise.withResolvers<ReturnType<typeof completedHistoryPage>>()
    const newer = Promise.withResolvers<ReturnType<typeof completedHistoryPage>>()
    const historyReads = [older, newer]
    mocks.codexRequest.mockImplementation(async method =>
      method === 'dsh/sessionHistory' ? historyReads.shift()!.promise : {})
    const first = read()
    const second = read()
    older.resolve(completedHistoryPage('outdated'))
    await first
    newer.resolve(completedHistoryPage('latest'))
    await second
    expect(store.getState().messages[target.sessionId]?.at(-1)).toMatchObject({ text: 'latest' })
  })

  it('isolates overlapping reads in two windows and preserves a confirmed interruption on recovery', async () => {
    const target = codexSessionFixture(true, 200_000)
    const windows = [createHarness(), createHarness()]
    const reads = windows.map(() => Promise.withResolvers<ReturnType<typeof completedHistoryPage>>())
    const historyReads = [...reads]
    mocks.codexRequest.mockImplementation(async method =>
      method === 'dsh/sessionHistory' ? historyReads.shift()!.promise : {})
    const pending = windows.map(({ store, runtime }) => {
      runtime.activeCodexStream = { streamId: 'stream', close: async () => undefined } as CodexStream
      store.setState({
        connection: { ...disconnected, phase: 'connected' }, selectedSession: target, sessions: [target],
        messages: { [target.sessionId]: [{
          id: 'a-1', sessionId: target.sessionId, kind: 'message', role: 'assistant', turn: '1',
          createdAt: 1, nativeSeq: 2, text: 'partial', turnEnd: { time: 1_764_300_003_000, reason: 'stopped' },
        }] },
      })
      return reconcileActiveCodexSession({ get: store.getState, set: store.setState, runtime }, target, runtime.connectionGeneration)
    })
    windows[0]!.runtime.connectionGeneration++
    reads[1]!.resolve(completedHistoryPage('current'))
    reads[0]!.resolve(completedHistoryPage('retired'))
    await Promise.all(pending)
    expect(windows[0]!.store.getState().messages[target.sessionId]).toMatchObject([{ text: 'partial' }])
    expect(windows[1]!.store.getState().messages[target.sessionId]?.at(-1)).toMatchObject({
      text: 'current', turnEnd: { reason: 'stopped' },
    })
  })

  it('reconciles read-only on resumeConnection without closing activeCodexStream, and aborts if a live frame arrives', async () => {
    const { store, runtime } = createHarness()
    const device = { deviceId: 'host-1', name: 'Host 1', trusted: true, identityKey: 'ik-1' } as never
    expect(await store.getState().connectDevice(device)).toBe(true)

    const streamClose = vi.fn(async () => undefined)
    mocks.codexSubscribe.mockResolvedValue({ streamId: 'stream-1', close: streamClose })

    let turnCompletedOnHost = false
    mocks.codexRequest.mockImplementation(async (method: string) => {
      if (method === 'thread/read') {
        return {
          thread: { id: 'thread-1', cwd: '/repo', status: { type: 'active', activeFlags: [] }, createdAt: 100, updatedAt: 200 },
        }
      }
      if (method === 'dsh/sessionHistory') {
        return turnCompletedOnHost
          ? completedHistoryPage('Backgrounded turn output.')
          : inProgressHistoryPage('turn-1')
      }
      if (method === 'model/list') return { data: [{ model: 'gpt-5' }] }
      return {}
    })

    store.setState({ sessions: [codexSessionFixture(true, 200_000)] })
    expect(await store.getState().openSession(codexSessionFixture(true, 200_000))).toBe(true)
    expect(store.getState().selectedSession?.running).toBe(true)

    // Guard check: if a live turn frame arrives while dsh/sessionHistory is in flight, abort stale reconciliation.
    let resolveHistory!: (value: unknown) => void
    let historyStarted!: () => void
    const waitForHistory = new Promise<void>(resolve => { historyStarted = resolve })
    mocks.codexRequest.mockImplementation((method: string) => {
      if (method === 'dsh/sessionHistory') {
        historyStarted()
        return new Promise(resolve => { resolveHistory = resolve })
      }
      return Promise.resolve({})
    })
    const resumeRace = store.getState().resumeConnection()
    await waitForHistory
    store.getState().handleCodexFrame({
      method: 'turn/started',
      params: { threadId: 'thread-1', turn: { id: 'turn-2', status: 'inProgress' } },
    })
    resolveHistory(completedHistoryPage('Stale turn-1 snapshot.'))
    await resumeRace
    await Promise.resolve()
    expect(store.getState().selectedSession?.running).toBe(true)
    expect(streamClose).not.toHaveBeenCalled()

    // Now Host finishes the turn while mobile was backgrounded; resumeConnection settles running=false and loads reply.
    turnCompletedOnHost = true
    mocks.codexRequest.mockImplementation(async (method: string) => {
      if (method === 'dsh/sessionHistory') return completedHistoryPage('Backgrounded turn output.')
      return {}
    })
    await store.getState().resumeConnection()

    await vi.waitFor(() => {
      expect(store.getState().selectedSession?.running).toBe(false)
      expect(store.getState().sessions.find(s => s.sessionId === 'codex:thread-1')?.running).toBe(false)
    })
    expect(streamClose).not.toHaveBeenCalled()
    expect(runtime.activeCodexTimeline?.activeTurnId).toBeUndefined()
    expect(store.getState().messages['codex:thread-1']).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'a-1', role: 'assistant', text: 'Backgrounded turn output.' }),
    ]))
  })

  it('reconciles stuck selectedSession on refreshWorkspaces("codex") when thread/list transitions or remains active, and updates browsePages on non-overlapping reset', async () => {
    const { store, runtime } = createHarness()
    const device = { deviceId: 'host-1', name: 'Host 1', trusted: true, identityKey: 'ik-1' } as never
    expect(await store.getState().connectDevice(device)).toBe(true)

    const staleActiveThread = {
      id: 'thread-1',
      cwd: '/repo',
      preview: 'Check build',
      status: { type: 'active', activeFlags: [] },
      createdAt: 100,
      updatedAt: 200,
    }
    let turnCompletedOnHost = false
    mocks.codexRequest.mockImplementation(async (method: string) => {
      if (method === 'thread/read') return { thread: staleActiveThread }
      if (method === 'thread/list') return { data: [staleActiveThread], nextCursor: null }
      if (method === 'project/list') return { data: [] }
      if (method === 'dsh/sessionHistory') {
        return turnCompletedOnHost
          ? { ...completedHistoryPage('Recovered via pull-to-refresh.'), hasMore: true }
          : inProgressHistoryPage('turn-1')
      }
      if (method === 'model/list') return { data: [{ model: 'gpt-5' }] }
      return {}
    })

    store.setState({ sessions: [codexSessionFixture(true, 200_000)] })
    expect(await store.getState().openSession(codexSessionFixture(true, 200_000))).toBe(true)
    expect(store.getState().selectedSession?.running).toBe(true)

    // Simulate stale non-overlapping messages + cached browsePages entry from an earlier visit.
    const pageKey = browseKey(`${browseScope(store.getState())}:full`, 'codex:thread-1')
    runtime.browsePages.set(pageKey, { oldestLoadedSeq: 0, historyHasMore: false })
    store.setState(state => ({
      messages: {
        ...state.messages,
        'codex:thread-1': [{
          kind: 'message',
          id: 'old-msg-only',
          sessionId: 'codex:thread-1',
          role: 'user',
          text: 'Old message',
          createdAt: 50,
        }],
      },
    }))

    turnCompletedOnHost = true
    await store.getState().refreshWorkspaces('codex')

    await vi.waitFor(() => {
      expect(store.getState().selectedSession?.running).toBe(false)
      expect(store.getState().sessions.find(s => s.sessionId === 'codex:thread-1')?.running).toBe(false)
    })
    expect(store.getState().messages['codex:thread-1']).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'a-1', role: 'assistant', text: 'Recovered via pull-to-refresh.' }),
    ]))
    expect(runtime.browsePages.get(pageKey)).toEqual({ oldestLoadedSeq: 1, historyHasMore: true })

    // Subsequent refreshWorkspaces('codex') with stale active thread/list status reconciles back to idle.
    await store.getState().refreshWorkspaces('codex')
    await vi.waitFor(() => {
      expect(store.getState().selectedSession?.running).toBe(false)
      expect(store.getState().sessions.find(s => s.sessionId === 'codex:thread-1')?.running).toBe(false)
    })
  })

  it('rebases truncated replay on the second read and retains only subsequent deltas', async () => {
    const { store } = createHarness()
    const target = codexSessionFixture(true)
    store.setState({ connection: { ...disconnected, phase: 'connected' }, sessions: [target] })
    const refresh = Promise.withResolvers<ReturnType<typeof inProgressHistoryPage>>()
    let reads = 0
    mocks.codexRequest.mockImplementation(async method => {
      if (method === 'thread/read') return {
        thread: { id: 'thread-1', cwd: '/repo', status: { type: 'active', activeFlags: [] }, createdAt: 100, updatedAt: 200 },
      }
      if (method === 'dsh/sessionHistory') return ++reads === 1 ? completedHistoryPage('old') : refresh.promise
      return {}
    })
    const delta = (itemId: string) => ({
      method: 'item/agentMessage/delta', params: { threadId: 'thread-1', turnId: 'turn-1', itemId, delta: itemId },
    })
    mocks.codexSubscribe.mockImplementationOnce(async (_, onFrame) => {
      onFrame(delta('replayed'))
      return { streamId: 'stream', replayTruncated: true, close: async () => undefined }
    })
    const opening = store.getState().openSession(target)
    await vi.waitFor(() => expect(reads).toBe(2))
    mocks.codexSubscribe.mock.calls[0]![1](delta('live'))
    refresh.resolve(inProgressHistoryPage())
    expect(await opening).toBe(true)
    expect(store.getState().messages[target.sessionId]).toMatchObject([{ id: 'u-1' }, { id: 'live', text: 'live' }])
  })

  it('settles stale pre-subscribe activeTurnId when openCodexSubscription sees replayTruncated=true', async () => {
    const { store, runtime } = createHarness()
    const device = { deviceId: 'host-1', name: 'Host 1', trusted: true, identityKey: 'ik-1' } as never
    expect(await store.getState().connectDevice(device)).toBe(true)

    let historyCalls = 0
    mocks.codexRequest.mockImplementation(async (method: string) => {
      if (method === 'thread/read') {
        return {
          thread: { id: 'thread-1', cwd: '/repo', status: { type: 'active', activeFlags: [] }, createdAt: 100, updatedAt: 200 },
        }
      }
      if (method === 'dsh/sessionHistory') {
        historyCalls += 1
        return historyCalls === 1
          ? inProgressHistoryPage('turn-1')
          : completedHistoryPage('Finished before subscribe completed.')
      }
      if (method === 'model/list') return { data: [{ model: 'gpt-5' }] }
      return {}
    })
    mocks.codexSubscribe.mockResolvedValue({
      streamId: 'stream-1',
      replayTruncated: true,
      close: vi.fn(async () => undefined),
    })

    expect(await store.getState().openSession(codexSessionFixture(true, 200_000))).toBe(true)
    expect(store.getState().selectedSession?.running).toBe(false)
    expect(runtime.activeCodexTimeline?.activeTurnId).toBeUndefined()
    expect(runtime.activeCodexTimeline?.session.status).toBe('idle')
    expect(store.getState().messages['codex:thread-1']).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'a-1', role: 'assistant', text: 'Finished before subscribe completed.' }),
    ]))
  })
})

describe('CodeX token usage frames reach the session projections', () => {
  it('maps thread/tokenUsage/updated onto tokenUsage and contextPressure', async () => {
    const { store, runtime } = createHarness()
    const device = { deviceId: 'host-1', name: 'Host 1', trusted: true, identityKey: 'ik-1' } as never
    expect(await store.getState().connectDevice(device)).toBe(true)
    mocks.codexRequest.mockImplementation(async (method: string) => {
      if (method === 'thread/read') return { thread: {
        id: 'thread-1', cwd: '/repo', status: { type: 'idle' }, createdAt: 100, updatedAt: 200,
      } }
      if (method === 'dsh/sessionHistory') return completedHistoryPage('Turn finished.')
      if (method === 'model/list') return { data: [{ model: 'gpt-5' }] }
      return {}
    })

    const session = codexSessionFixture(false, 200_000)
    store.setState({ sessions: [session] })
    expect(await store.getState().openSession(session)).toBe(true)
    expect(runtime.activeCodexTimeline).toBeDefined()

    store.getState().handleCodexFrames([{ method: 'thread/tokenUsage/updated', params: {
      threadId: 'thread-1',
      tokenUsage: {
        total: { totalTokens: 21_478, inputTokens: 21_348, cachedInputTokens: 5_888, cacheWriteInputTokens: 0, outputTokens: 130 },
        last: { totalTokens: 2_374, inputTokens: 2_300, cachedInputTokens: 2_120, cacheWriteInputTokens: 0, outputTokens: 74 },
        modelContextWindow: 258_400,
      },
    } }])

    const values = store.getState().selectedSession?.projections?.values
    expect(values?.tokenUsage).toEqual({
      uncachedInputTokens: 15_460, outputTokens: 130, cacheReadTokens: 5_888, cacheWriteTokens: 0,
    })
    expect(values?.contextPressure).toEqual({ used: 2_374, size: 258_400, ratio: 2_374 / 258_400 })
    expect(store.getState().sessions.find(item => item.sessionId === 'codex:thread-1')?.projections?.values?.tokenUsage)
      .toEqual(values?.tokenUsage)
  })

  it('keeps cumulative usage but hides the window when the payload has no last breakdown', async () => {
    const { store } = createHarness()
    const device = { deviceId: 'host-1', name: 'Host 1', trusted: true, identityKey: 'ik-1' } as never
    expect(await store.getState().connectDevice(device)).toBe(true)
    mocks.codexRequest.mockImplementation(async (method: string) => {
      if (method === 'thread/read') return { thread: {
        id: 'thread-1', cwd: '/repo', status: { type: 'idle' }, createdAt: 100, updatedAt: 200,
      } }
      if (method === 'dsh/sessionHistory') return completedHistoryPage('Turn finished.')
      if (method === 'model/list') return { data: [{ model: 'gpt-5' }] }
      return {}
    })

    const session = codexSessionFixture(false, 200_000)
    store.setState({ sessions: [session] })
    expect(await store.getState().openSession(session)).toBe(true)

    store.getState().handleCodexFrames([{ method: 'thread/tokenUsage/updated', params: {
      threadId: 'thread-1',
      tokenUsage: {
        total: { totalTokens: 45_224, inputTokens: 44_949, cachedInputTokens: 27_008, cacheWriteInputTokens: 0, outputTokens: 275 },
        modelContextWindow: 258_400,
      },
    } }])

    const values = store.getState().selectedSession?.projections?.values
    expect(values?.tokenUsage).toEqual({
      uncachedInputTokens: 17_941, outputTokens: 275, cacheReadTokens: 27_008, cacheWriteTokens: 0,
    })
    // Merge-only projection stores need an explicit null to drop a stale share.
    expect(values?.contextPressure).toBeNull()
    expect(contextPressureFromProjection(values?.contextPressure)).toBeUndefined()

    // A malformed frame must not clobber the stored usage.
    store.getState().handleCodexFrames([{ method: 'thread/tokenUsage/updated', params: { threadId: 'thread-1', tokenUsage: { total: { inputTokens: -1 } } } }])
    expect(store.getState().selectedSession?.projections?.values?.tokenUsage).toEqual(values?.tokenUsage)

    // A later per-turn sample restores the window share.
    store.getState().handleCodexFrames([{ method: 'thread/tokenUsage/updated', params: {
      threadId: 'thread-1',
      tokenUsage: {
        total: { totalTokens: 45_224, inputTokens: 44_949, cachedInputTokens: 27_008, cacheWriteInputTokens: 0, outputTokens: 275 },
        last: { totalTokens: 7_000, inputTokens: 6_900, cachedInputTokens: 6_400, cacheWriteInputTokens: 0, outputTokens: 100 },
        modelContextWindow: 258_400,
      },
    } }])
    expect(store.getState().selectedSession?.projections?.values?.contextPressure)
      .toEqual({ used: 7_000, size: 258_400, ratio: 7_000 / 258_400 })
  })
})
