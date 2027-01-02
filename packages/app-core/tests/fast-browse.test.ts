import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import type { AppState, StoreAccess } from '../src/state/store-state'
import type { HistoryEntry, RemoteSession } from '../src/types'
import { backendGroups, browseStatus } from '../src/lib/backend-groups'
import { strings as zhCN } from '../src/locales/i18n'
import { foldHistory } from '../src/state/event-reducer'

const { client, proxy } = vi.hoisted(() => ({
  client: { request: vi.fn(), subscribe: vi.fn(), configureHistory: vi.fn() },
  proxy: {
    sessionHistory: vi.fn(),
    messageFeedbackList: vi.fn(),
    sessionPrompt: vi.fn(),
    workspacePinSession: vi.fn(),
    workspaceUnpinSession: vi.fn(),
    workspaceArchiveSession: vi.fn(),
    workspaceUnarchiveSession: vi.fn(),
    sessionRename: vi.fn(),
    sessionFork: vi.fn(),
    sessionCreate: vi.fn(),
    sessionSelectPermission: vi.fn(),
    sessionList: vi.fn(),
    workspaceList: vi.fn(),
    supportsSessionListArchiveFilter: vi.fn(() => false),
    supportsAsyncCompaction: false,
    compactSessionTracked: vi.fn(),
  },
}))
vi.mock('expo-haptics', () => ({ impactAsync: vi.fn(), ImpactFeedbackStyle: { Light: 'light' } }))
vi.mock('../src/services/storage', () => ({ saveRecentWorkspaces: vi.fn() }))
vi.mock('../src/services/remote-runtime', () => ({ AndroidRemoteRuntime: class {
  async checkHealth() { return false }
  async configureHistory(value: boolean) { await client.configureHistory(value) }
  requireCodex() { return client }
  requireProxy() { return proxy }
} }))
import { SessionRuntime } from '../src/state/session-runtime'
import { createSessionActions } from '../src/state/session-actions'
import { createPromptActions } from '../src/state/prompt-actions'
import { createSessionEventActions } from '../src/state/session-event-actions'
import { mergeHarnessActiveSessions, mergeHarnessArchivedSessions } from '../src/lib/workspace-sessions'

describe('Tracked /compact', () => {
  it('treats an unconfirmed observation as accepted instead of a failed compaction', async () => {
    const target = session('h', false)
    state.sessions = [target]
    state.selectedSession = target
    proxy.supportsAsyncCompaction = true
    proxy.compactSessionTracked.mockResolvedValue({
      kind: 'unconfirmed',
      message: '暂时无法确认压缩状态；重连后会继续查询同一操作。',
    })
    try {
      await expect(state.sendMessage('/compact')).resolves.toBe('sent')
      expect(proxy.compactSessionTracked).toHaveBeenCalledWith(target.sessionId, { onStatus: expect.any(Function) })
      expect(state.error).toBeUndefined()
      expect(state.commandResult).toMatchObject({
        sessionId: target.sessionId,
        text: '暂时无法确认压缩状态；重连后会继续查询同一操作。',
      })
    } finally {
      proxy.supportsAsyncCompaction = false
    }
  })

  it('reports a cancelled/unconfirmed operation without starting a second submission', async () => {
    const target = session('h2', false)
    state.sessions = [target]
    state.selectedSession = target
    proxy.supportsAsyncCompaction = true
    proxy.compactSessionTracked.mockResolvedValue({
      kind: 'settled',
      status: { operationId: 'op-1', sessionId: target.sessionId, state: 'cancelled', message: 'Compaction cancelled.' },
    })
    try {
      await expect(state.sendMessage('/compact')).resolves.toBe('rejected')
      expect(proxy.compactSessionTracked).toHaveBeenCalledTimes(1)
      expect(state.error).toContain('cancelled')
    } finally {
      proxy.supportsAsyncCompaction = false
    }
  })
})


function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const tick = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }
const thread = (id: string) => ({ id, cwd: '/fixture', name: id, createdAt: 1, updatedAt: 1, status: { type: 'idle' }, turns: [] })
const session = (id: string, codex = true): RemoteSession => ({ sessionId: codex ? `codex:${id}` : id, nativeId: id,
  backend: codex ? 'codex' : 'harness', updatedAt: 1, running: false, blank: false,
  projections: { values: { remoteStatusKnown: true, codexStatus: 'idle' } } })
const event = (seq: number): HistoryEntry => ({ event: { type: 'assistant/message', seq, time: seq * 1000,
  data: { turn: seq, message: { id: `m${seq}`, content: [{ type: 'text', text: `message ${seq}` }] } } } })
const page = (id: string, seqs = [20], hasMore = false) => ({ header: { id: `codex:${id}` },
  records: seqs.map(seq => ({ type: 'event', ...event(seq) })), hasMore })
let state: AppState, runtime: SessionRuntime, access: StoreAccess
function prepareScenario() {
  vi.resetAllMocks()
  state = { connection: { phase: 'connected' }, selectedDevice: { deviceId: 'host' }, sessions: [], messages: {},
    sessionLifecycles: {}, feedbackBySession: {}, currentWorkSessionIds: [], historyHasMore: false, historyLoadingOlder: false,
    reconnect: vi.fn(async () => false) } as unknown as AppState
  access = { get: () => state, set: change => { state = { ...state, ...(typeof change === 'function' ? change(state) : change) } } }
  runtime = new SessionRuntime(access)
  runtime.rememberRecentWorkspace = vi.fn(async () => undefined)
  runtime.refreshCodexModels = vi.fn(async () => undefined)
  runtime.refreshSessionModels = vi.fn(async () => undefined)
  Object.assign(
    state,
    createSessionActions({ ...access, runtime }),
    createPromptActions({ ...access, runtime }),
    createSessionEventActions({ ...access, runtime }),
  )
  client.request.mockImplementation(async (method, args) => method === 'thread/read' ? { thread: thread(args.threadId) } : page(args.threadId))
  client.subscribe.mockImplementation(async () => ({ close: vi.fn(async () => undefined) }))
  proxy.messageFeedbackList.mockResolvedValue([])
  proxy.sessionHistory.mockResolvedValue({ events: [event(20)], hasMore: false })
}
beforeEach(prepareScenario)
afterEach(() => { runtime?.clearCodexRecoveryTimer?.() })

describe('Codex permission inheritance', () => {
  const policy = (preset: string) => ({approvalPolicy: preset === 'danger-full-access' ? 'never' : 'on-request', sandbox: preset})
  async function openWithCachedPermission(preset: string) {
    const target = session('a')
    target.projections!.values!.permissions = {currentValue: preset}
    state.sessions = [target]
    expect(await state.openSession(target)).toBe(true)
  }

  it('uses only Host history and current thread events when viewing an existing thread', async () => {
    await runScenarios([null, 'workspace-write', 'danger-full-access'].map(permissionPreset => ({
      name: String(permissionPreset),
      run: async () => {
        state.defaultPermissionPreset = 'danger-full-access'
        client.request.mockImplementation(async (method, args) => method === 'thread/read'
          ? { thread: thread(args.threadId) } : { ...page(args.threadId), permissionPreset })
        const expectPreset = (currentValue: string) => expect(state.selectedSession?.projections?.values?.permissions)
          .toMatchObject({ currentValue })
        const opening = openWithCachedPermission('danger-full-access')
        expectPreset('host-settings')
        await opening
        expectPreset(permissionPreset ?? 'host-settings')
        const settings = (threadId: string, type: string) => ({ method: 'thread/settings/updated',
          params: { threadId, threadSettings: { approvalPolicy: 'never', sandboxPolicy: { type } } } })
        state.handleCodexFrame(settings('a', 'dangerFullAccess'))
        expectPreset('danger-full-access')
        state.handleCodexFrame(settings('other', 'readOnly'))
        expectPreset('danger-full-access')
        state.handleCodexFrame(settings('a', 'readOnly'))
        expectPreset('host-settings')
        state.handleCodexFrames([settings('a', 'dangerFullAccess'), { method: 'thread/closed', params: { threadId: 'a' } }])
        expectPreset('host-settings')
        expect(client.request.mock.calls.some(([method]) => method === 'thread/resume')).toBe(false)
      },
    })), prepareScenario)
  })

  it('inherits the Host permission when the phone cached a different preset', async () => {
    await runScenarios(['workspace-write', 'danger-full-access'].map(cached => ({name: cached, run: async () => {
      await openWithCachedPermission(cached)
      expect(state.selectedSession?.projections?.values?.permissions).toMatchObject({currentValue: 'host-settings'})
      const original = cached === 'workspace-write' ? 'danger-full-access' : 'workspace-write'
      let effective = original
      client.request.mockImplementation(async (method, args) => {
        if (args.permissionPreset !== undefined) effective = args.permissionPreset
        if (method === 'thread/resume') return {thread: thread('a'), ...policy(effective)}
        return {turn: {id: 'next', status: 'inProgress'}}
      })
      client.request.mockClear()
      expect(await state.sendMessage('continue')).toBe('sent')
      expect(client.request.mock.calls.map(([method]) => method)).toEqual(['thread/resume', 'turn/start'])
      for (const [, args] of client.request.mock.calls) expect(args).not.toHaveProperty('permissionPreset')
      expect(effective).toBe(original)
      expect(state.selectedSession?.projections?.values?.permissions).toMatchObject({currentValue: original})
      expect(state.sessions[0]?.projections?.values?.permissions).toMatchObject({currentValue: original})
    }})), prepareScenario)
  })

  it('applies an explicit phone selection and inherits it on the following send', async () => {
    await runScenarios(['workspace-write', 'danger-full-access'].map(selected => ({name: selected, run: async () => {
      let effective = selected === 'workspace-write' ? 'danger-full-access' : 'workspace-write'
      await openWithCachedPermission(effective)
      client.request.mockImplementation(async (method, args) => {
        if (args.permissionPreset !== undefined) effective = args.permissionPreset
        if (method === 'thread/resume') return {thread: thread('a'), ...policy(effective)}
        return {turn: {id: 'next', status: 'inProgress'}}
      })
      client.request.mockClear()
      expect(await state.selectPermission(selected)).toBe(true)
      expect(client.request).toHaveBeenCalledWith('thread/resume', {threadId: 'a', permissionPreset: selected})
      expect(state.selectedSession?.projections?.values?.permissions).toMatchObject({currentValue: selected})
      expect(await state.sendMessage('continue')).toBe('sent')
      expect(client.request.mock.calls.filter(([, args]) => args.permissionPreset !== undefined)).toHaveLength(1)
      expect(effective).toBe(selected)
      expect(state.selectedSession?.projections?.values?.permissions).toMatchObject({currentValue: selected})
    }})), prepareScenario)
  })
})

describe('fast browsing without changing writer ownership', () => {
  it('keeps each Codex send before its reply across late echoes, steering and history recovery', async () => {
    const scenarios = ['external completion', 'external steer', 'late echo', 'completion', 'steer', 'history only', 'image history', 'mid-turn history', 'paged history']
    await runScenarios(scenarios.map(name => ({
      name, run: async () => {
        const target = session('a')
        const turnId = 'turn-2'
        const input = { id: 'u2', type: 'userMessage', content: [{ type: 'text', text: 'again' }] }
        const reply = { id: 'a2', type: 'agentMessage', text: 'done' }
        const tool = { id: 'tool', type: 'commandExecution', command: 'pwd', status: 'completed' }
        const frame = (item: typeof input | typeof reply | typeof tool) => ({
          method: 'item/completed', params: { threadId: 'a', turnId, item },
        })
        const record = (seq: number, type: string, data: unknown) => ({ type: 'event', event: { seq, time: 1000, type, data } })
        const prior = [
          record(0, 'turn/start', { turn: 1, nativeTurnId: 'turn-1' }),
          record(1, 'user/message', { ...input, id: 'u1', source: { kind: 'user' } }),
          record(2, 'assistant/message', { turn: 1, message: { id: 'a1', content: [{ type: 'text', text: 'first' }] } }),
          record(3, 'turn/end', { turn: 1, reason: 'completed' }),
        ]
        const latest = [
          record(4, 'turn/start', { turn: 2, nativeTurnId: turnId }),
          record(5, 'user/message', { ...input, source: { kind: 'user' } }),
          record(6, 'assistant/message', { turn: 2, codexTurnId: turnId, message: { id: reply.id, content: [{ type: 'text', text: reply.text }] } }),
        ]
        let refreshed = false
        client.request.mockImplementation(async (method, args) => {
          if (method === 'thread/read') return { thread: thread('a') }
          if (method === 'turn/start') return { turn: { id: turnId } }
          if (method !== 'dsh/sessionHistory') return {}
          if (!refreshed) return { ...page('a'), records: prior }
          if (name === 'mid-turn history') return { ...page('a', [], true), records: latest.slice(1) }
          if (name === 'paged history') return args.beforeSeq === undefined
            ? { ...page('a', [], true), records: latest.slice(2) }
            : { ...page('a'), records: [...prior, ...latest.slice(0, 2)] }
          return { ...page('a'), records: [...prior, ...latest] }
        })
        expect(await state.openSession(target)).toBe(true)
        if (name.startsWith('external')) {
          const first = { ...reply, id: 'before-steer' }
          const prefix = name === 'external steer' ? [first] : []
          state.handleCodexFrames([...prefix, tool, reply].map(frame))
          const completed = { method: 'turn/completed', params: {
            threadId: 'a', turn: { id: turnId, items: [...prefix, input, tool, reply] },
          } }
          state.handleCodexFrame(completed)
          state.handleCodexFrame(completed)
          expect(state.messages[target.sessionId]?.map(row => row.id))
            .toEqual(['u1', 'a1', ...prefix.map(item => item.id), 'u2', 'tool', 'a2'])
          return
        }
        if (name === 'steer') {
          runtime.enqueueCodexFrame(runtime.sessionLoadGeneration, { method: 'turn/started', params: { turn: { id: turnId } } })
          runtime.enqueueCodexFrame(runtime.sessionLoadGeneration, frame({ ...reply, id: 'before-steer' }))
        }
        const image = { uri: 'file:///prompt.png', mediaType: 'image/png' as const, data: 'YQ==', bytes: 1, width: 1, height: 1 }
        expect(await state.sendMessage('again', name === 'image history' ? [image] : [])).toBe('sent')
        const ids = () => state.messages[target.sessionId]?.map(row => row.id)
        if (name.includes('history')) {
          refreshed = true
          expect(await state.openSession(target, { fillCompletedTurn: false })).toBe(true)
          if (name === 'paged history') {
            expect(ids()).toEqual([expect.stringMatching(/^local:/), 'a2'])
            await state.loadOlderHistory()
          }
          if (name === 'image history') {
            expect(state.messages[target.sessionId]?.find(row => row.id === 'u2')).toMatchObject({ images: [{ uri: image.uri }] })
          }
          expect(ids()).toEqual(name === 'mid-turn history' ? ['u2', 'a2'] : ['u1', 'a1', 'u2', 'a2'])
        } else {
          state.handleCodexFrames([frame(tool), frame(reply)])
          state.handleCodexFrame(name === 'completion'
            ? { method: 'turn/completed', params: { turn: { id: turnId, items: [input, tool, reply] } } }
            : frame(input))
          state.handleCodexFrame(frame(input))
          expect(ids()).toEqual(['u1', 'a1', ...(name === 'steer' ? ['before-steer'] : []), 'u2', 'tool', 'a2'])
        }
        expect(client.request.mock.calls.map(([method]) => method).filter(method => method.startsWith('turn/')))
          .toEqual([name === 'steer' ? 'turn/steer' : 'turn/start'])
      },
    })), prepareScenario)
  })

  it('reconfigures global history mode before reads and invalidates pagination across mode changes', async () => {
    const target = session('a')
    state.compactHistory = false
    await state.openSession(target)
    state.messages[target.sessionId] = foldHistory([event(1), event(20)], target.sessionId, true)
    state.oldestLoadedSeq = 1
    state.historyHasMore = true
    state.compactHistory = true
    const configure = deferred<void>()
    client.configureHistory.mockReturnValueOnce(configure.promise)
    const previousReads = client.request.mock.calls.length
    const opening = state.openSession(target)
    await tick()
    expect(client.request.mock.calls).toHaveLength(previousReads)
    configure.resolve()
    expect(await opening).toBe(true)
    expect(state.messages[target.sessionId]?.map(item => item.id)).toEqual(['m20'])
    expect(state.oldestLoadedSeq).toBe(20)
    expect(state.historyHasMore).toBe(false)
    state.compactHistory = false
    expect(await state.openSession(target)).toBe(true)
    expect(client.configureHistory.mock.calls).toEqual([[false], [true], [false]])
    expect(state.messages[target.sessionId]?.map(item => item.id)).toEqual(['m20'])
  })

  it('shows cached content synchronously and reads while previous unsubscribe is blocked', async () => {
    const a = session('a'), oldClose = deferred<void>(), fresh = deferred<ReturnType<typeof page>>()
    state.sessions = [a]; state.messages[a.sessionId] = foldHistory([event(20)], a.sessionId, true)
    runtime.activeCodexStream = { close: vi.fn(() => oldClose.promise) } as never
    client.request.mockImplementation(async (method, args) => method === 'thread/read' ? { thread: thread(args.threadId) } : fresh.promise)
    const pending = state.openSession(a)
    expect(state.selectedSession?.sessionId).toBe(a.sessionId)
    expect(state.messages[a.sessionId]?.length).toBe(1)
    expect(await state.sendMessage('do not dispatch')).toBe('rejected')
    expect(proxy.sessionPrompt).not.toHaveBeenCalled()
    await tick()
    expect(client.request).toHaveBeenCalledWith('dsh/sessionHistory', { threadId: 'a', maxMessages: 64 }, expect.any(AbortSignal))
    fresh.resolve(page('a', [20, 21])); expect(await pending).toBe(true)
    expect(state.messages[a.sessionId]?.length).toBe(2)
    expect(client.request.mock.calls.map(c => c[0])).not.toContain('thread/resume')
    oldClose.resolve()
  })

  it('renders a cold history page before new subscription acknowledgement', async () => {
    const subscribe = deferred<{ close: () => Promise<void> }>()
    client.subscribe.mockReturnValue(subscribe.promise)
    const a = session('a'), pending = state.openSession(a)
    expect(state.selectedSession?.sessionId).toBe(a.sessionId)
    await tick()
    expect(state.messages[a.sessionId]?.length).toBe(1)
    expect(state.busyAction).toBe(`session:${a.sessionId}`)
    expect(await state.sendMessage('not yet')).toBe('rejected')
    subscribe.resolve({ close: async () => undefined }); expect(await pending).toBe(true)
    expect(state.busyAction).toBeUndefined()
  })

  it.each(['success', 'failure'] as const)('ignores retired history %s after A to B switching', async outcome => {
    const delayed = deferred<ReturnType<typeof page>>(), a = session('a'), b = session('b')
    client.request.mockImplementation(async (method, args) => method === 'thread/read' ? { thread: thread(args.threadId) }
      : args.threadId === 'a' ? delayed.promise : page('b'))
    const openingA = state.openSession(a); await tick()
    const signal = client.request.mock.calls.find(c => c[0] === 'dsh/sessionHistory')![2] as AbortSignal
    expect(await state.openSession(b)).toBe(true)
    expect(signal.aborted).toBe(true)
    if (outcome === 'success') delayed.resolve(page('a')); else delayed.reject(new Error('late failure'))
    expect(await openingA).toBe(false)
    expect(state.selectedSession?.sessionId).toBe(b.sessionId)
    expect(state.messages[a.sessionId]).toBeUndefined()
    expect(state.error).toBeUndefined()
    expect(client.subscribe.mock.calls.map(c => c[0])).toEqual(['b'])
  })

  it('closes a late obsolete subscription without closing the current subscription', async () => {
    const delayed = deferred<{ close: () => Promise<void> }>(), oldClose = vi.fn(async () => undefined), newClose = vi.fn(async () => undefined)
    client.subscribe.mockImplementation(async id => id === 'a' ? delayed.promise : { close: newClose })
    const a = state.openSession(session('a')); await tick()
    expect(await state.openSession(session('b'))).toBe(true)
    delayed.resolve({ close: oldClose }); expect(await a).toBe(false)
    expect(oldClose).toHaveBeenCalledOnce(); expect(newClose).not.toHaveBeenCalled()
    expect(runtime.activeCodexStream?.close).toBe(newClose)
  })

  it('rejects sends after subscription failure until the same session is reopened successfully', async () => {
    const a = session('a')
    client.subscribe.mockRejectedValueOnce(Object.assign(new Error('Too many Codex streams'), { code: 'RATE_LIMITED' }))
    expect(await state.openSession(a)).toBe(false)
    expect(state.selectedSession?.sessionId).toBe(a.sessionId)
    expect(state.messages[a.sessionId]?.length).toBe(1)
    expect(state.busyAction).toBeUndefined()
    expect(state.codexReadySessionId).toBeUndefined()
    const beforeSend = state.messages[a.sessionId]
    client.request.mockClear()
    expect(await state.sendMessage('must not start unseen work')).toBe('rejected')
    expect(client.request).not.toHaveBeenCalled()
    expect(state.messages[a.sessionId]).toBe(beforeSend)
    expect(await state.openSession(a)).toBe(true)
    expect(state.codexReadySessionId).toBe(a.sessionId)
    expect(await state.sendMessage('now subscribed')).toBe('sent')
    expect(client.request).toHaveBeenCalledWith('turn/start', expect.objectContaining({ threadId: 'a' }))
    const onClose = client.subscribe.mock.calls.at(-1)![3] as (reason: string) => void
    onClose('failed')
    expect(state.codexReadySessionId).toBeUndefined()
    client.request.mockClear()
    expect(await state.sendMessage('stream closed')).toBe('rejected')
    expect(client.request).not.toHaveBeenCalled()
  })


  it('prefetches beyond a single Codex prompt and pages past activity without losing the retry cursor', async () => {
    const target = session('long')
    const cursors: Array<number | undefined> = []
    const prompt = (seq: number) => ({ type: 'event', event: {
      type: 'user/message', seq, time: 1, data: {
        id: `q${seq}`, source: { kind: 'user' }, content: [{ type: 'text', text: 'question' }],
      },
    } })
    client.request.mockImplementation(async (method, args) => {
      if (method === 'thread/read') return { thread: thread('long') }
      const before = args.beforeSeq
      cursors.push(before)
      if (before === undefined) return { ...page('long', [], true), records: [prompt(50)] }
      if (before === 20 && cursors.length === 5) return page('long', [], true)
      if (before === 20) return { ...page('long', [], true), records: [
        { type: 'event', event: { type: 'tool/call', seq: 10, time: 1, data: { name: 'shell', callId: 'tool' } } },
      ] }
      if (before === 10) return { ...page('long'), records: [prompt(0)] }
      return page('long', [before - 10], true)
    })
    expect(await state.openSession(target)).toBe(true)
    await vi.waitFor(() => expect(state.oldestLoadedSeq).toBe(20))
    expect(cursors).toEqual([undefined, 50, 40, 30])
    expect(client.request).toHaveBeenCalledWith('dsh/sessionHistory', { threadId: 'long', beforeSeq: 50, maxMessages: 64 }, expect.any(AbortSignal))
    await state.loadOlderHistory()
    expect(state.oldestLoadedSeq).toBe(20)
    expect(state.historyHasMore).toBe(true)
    await state.loadOlderHistory()
    expect(cursors.slice(4)).toEqual([20, 20, 10])
    expect(state.historyHasMore).toBe(false)
    expect(state.messages[target.sessionId]?.map(item => item.id)).toEqual(['q0', 'tool', 'm20', 'm30', 'm40', 'q50'])
  })

  it('does not let a live Codex echo hide missing pages between a cached prefix and the new tail', async () => {
    const a = session('a')
    state.selectedSession = a
    state.messages[a.sessionId] = [...foldHistory([event(1)], a.sessionId), {
      kind: 'message', role: 'assistant', id: 'm40', text: 'live', sessionId: a.sessionId, createdAt: 1,
    }]
    state.oldestLoadedSeq = 1
    state.historyHasMore = false
    client.request.mockImplementation(async (method, args) => method === 'thread/read'
      ? { thread: thread(args.threadId) } : page('a', [40, 41], true))
    await state.openSession(a, { fillCompletedTurn: false })
    expect(state.oldestLoadedSeq).toBe(40)
    expect(state.historyHasMore).toBe(true)
    expect(state.messages[a.sessionId]?.map(item => item.id)).toEqual(['m40', 'm41'])
  })

  it('shows the tail first, caps background reads at three and resumes to the human prompt', async () => {
    const target = session('long', false)
    const history = (seq: number, type: string): HistoryEntry => ({
      event: { ...event(seq).event, type, data: {
        turn: 1, message: { id: `m${seq}`, source: { kind: 'user' }, content: [{ type: 'text', text: 'entry' }] },
      } },
    })
    const firstOlder = deferred<{ events: HistoryEntry[]; hasMore: boolean }>()
    proxy.sessionHistory.mockResolvedValueOnce({ events: [event(300), history(301, 'turn/end')], hasMore: true })
      .mockReturnValueOnce(firstOlder.promise)
    for (const seq of [180, 120, 60]) proxy.sessionHistory.mockResolvedValueOnce({ events: [event(seq)], hasMore: true })
    proxy.sessionHistory.mockResolvedValueOnce({ events: [history(30, 'user/message')], hasMore: true })

    expect(await state.openSession(target)).toBe(true)
    expect(state.oldestLoadedSeq).toBe(300)
    expect(state.busyAction).toBeUndefined()
    await vi.waitFor(() => expect(state.historyLoadingOlder).toBe(true))
    firstOlder.resolve({ events: [event(240)], hasMore: true })
    await vi.waitFor(() => expect(state.historyLoadingOlder).toBe(false))
    expect(proxy.sessionHistory).toHaveBeenCalledTimes(4)
    expect(state.historyTurnIncomplete).toBe(true)
    await state.loadOlderHistory()
    expect(state.oldestLoadedSeq).toBe(60)
    expect(state.historyTurnIncomplete).toBe(true)
    await state.loadOlderHistory('turn')
    expect(state.oldestLoadedSeq).toBe(30)
    expect(state.historyTurnIncomplete).toBe(false)
    expect(state.historyHasMore).toBe(true)
  })

  it.each(['turn/start', 'assistant/message'])('requires confirmed completion before backfilling: %s', async type => {
    const target = session('unfinished', false)
    proxy.sessionHistory.mockResolvedValue({ events: [{ event: { ...event(50).event, type } }], hasMore: true })
    await state.openSession(target)
    expect(state.historyTurnIncomplete).toBe(false)
    expect(proxy.sessionHistory).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])('keeps cached pagination only with overlapping history: %s', async overlap => {
    const a = session('a'), b = session('b')
    state.selectedSession = a; state.sessions = [a, b]
    state.messages[a.sessionId] = foldHistory([event(1), event(20)], a.sessionId, true)
    state.oldestLoadedSeq = 1; state.historyHasMore = false
    await state.openSession(b)
    client.request.mockImplementation(async (method, args) => method === 'thread/read' ? { thread: thread(args.threadId) } : page('a', overlap ? [20, 21] : [40, 41], true))
    await state.openSession(a)
    expect(state.oldestLoadedSeq).toBe(overlap ? 1 : 40)
    expect(state.historyHasMore).toBe(!overlap)
    expect(state.messages[a.sessionId]?.length).toBe(overlap ? 3 : 2)
    if (!overlap) {
      client.request.mockResolvedValueOnce(page('a', [30, 31], true))
      await state.loadOlderHistory()
      expect(state.oldestLoadedSeq).toBe(30)
      expect(state.messages[a.sessionId]?.length).toBe(4)
    }
  })

  it.each(['success', 'failure'] as const)('discards older-page %s after changing host generation', async outcome => {
    const a = session('a'), delayed = deferred<ReturnType<typeof page>>()
    state.selectedSession = a; state.oldestLoadedSeq = 20; state.historyHasMore = true
    client.request.mockReturnValue(delayed.promise)
    const pending = state.loadOlderHistory()
    runtime.connectionGeneration++
    state.selectedDevice = { deviceId: 'another-host' } as never
    state.messages = {}; state.historyLoadingOlder = false; state.error = 'new host'
    if (outcome === 'success') delayed.resolve(page('a', [1])); else delayed.reject(new Error('old host'))
    await pending
    expect(state.messages).toEqual({}); expect(state.error).toBe('new host')
    expect(state.historyLoadingOlder).toBe(false)
  })

  it('DSH switches without waiting for Codex unsubscribe, and remains send-blocked until fresh history', async () => {
    const old = deferred<void>(), history = deferred<{ events: HistoryEntry[]; hasMore: boolean }>()
    runtime.activeCodexStream = { close: () => old.promise } as never
    proxy.sessionHistory.mockReturnValue(history.promise)
    const a = session('dsh', false), pending = state.openSession(a)
    expect(state.selectedSession?.sessionId).toBe('dsh')
    await tick()
    expect(proxy.sessionHistory).toHaveBeenCalled()
    expect(await state.sendMessage('not yet')).toBe('rejected')
    history.resolve({ events: [event(20)], hasMore: false }); expect(await pending).toBe(true)
    expect(state.messages.dsh?.length).toBe(1); old.resolve()
  })

  it('recovers a read timeout only once with a new abort scope', async () => {
    const a = session('a'), timeout = Object.assign(new Error('RPC timed out'), { code: 'RPC_TIMEOUT' })
    client.request.mockRejectedValue(timeout)
    state.reconnect = vi.fn(async () => { runtime.connectionGeneration++; runtime.sessionLoadGeneration++; runtime.sessionReadAbort?.abort(); return true })
    expect(await state.openSession(a)).toBe(false)
    expect(state.reconnect).toHaveBeenCalledTimes(1)
    expect(state.error).toBeDefined()
  })

  it('does not reopen an abandoned conversation after a delayed reconnect', async () => {
    const reconnect = deferred<boolean>(), timeout = Object.assign(new Error('RPC timed out'), { code: 'RPC_TIMEOUT' })
    client.request.mockRejectedValue(timeout)
    state.reconnect = vi.fn(() => reconnect.promise)
    const old = state.openSession(session('a'))
    await vi.waitFor(() => expect(state.reconnect).toHaveBeenCalledOnce())
    client.request.mockImplementation(async (method, args) => method === 'thread/read' ? { thread: thread(args.threadId) } : page(args.threadId))
    expect(await state.openSession(session('b'))).toBe(true)
    reconnect.resolve(true); expect(await old).toBe(false)
    expect(state.selectedSession?.sessionId).toBe('codex:b')
    expect(client.subscribe.mock.calls.map(c => c[0])).toEqual(['b'])
  })
})

describe('backend separated conversation drawer', () => {
  it('isolates same-named workspaces, unassigned sessions and recent lists', () => {
    const c = session('c'), active = { ...session('active'), running: true }, unknown = { ...session('unknown'), running: true, projections: {values: {remoteStatusKnown: false}} }
    const h = session('h', false), loose = session('loose', false), archived = session('archived')
    const input = { workspaces: [
      { workspaceId: 'same', title: 'Same name', backend: 'codex' as const, path: '/same', sessionIds: [c.sessionId, active.sessionId, unknown.sessionId, archived.sessionId], createdAt: '', updatedAt: '' },
      { workspaceId: 'same', title: 'Same name', backend: 'harness' as const, path: '/same', sessionIds: [h.sessionId], createdAt: '', updatedAt: '' },
    ], sessions: [c, active, unknown, h, loose, archived], archived: [archived.sessionId], recent: [h.sessionId, c.sessionId, unknown.sessionId], lifecycles: {} }
    const codex = backendGroups({ ...input, backend: 'codex' })
    expect(codex.flatMap(g => g.sessions).every(s => s.backend === 'codex')).toBe(true)
    expect(codex.flatMap(g => g.sessions)).not.toContain(archived)
    expect(codex.find(g => g.key === 'recent:codex')?.sessions.map(s => s.sessionId)).toEqual([unknown.sessionId, c.sessionId])
    const harness = backendGroups({ ...input, backend: 'harness' })
    expect(harness.flatMap(g => g.sessions).every(s => s.backend === 'harness')).toBe(true)
    expect(harness.find(g => g.key === 'unassigned:harness')?.sessions).toEqual([loose])
    expect(browseStatus({...unknown, projections: {values: {remoteStatusKnown: false}}}, { running: false })).toBe('unknown')
    expect(browseStatus(h, { running: true })).toBe('running')
  })
})

describe('session pin, unpin, rename, unarchive, and fork actions', () => {
  beforeEach(() => {
    prepareScenario()
  })

  it('pins a session and updates pinnedSessionIds in store', async () => {
    proxy.workspacePinSession.mockResolvedValueOnce(['h-1'])
    const ok = await state.pinSession('h-1')

    expect(ok).toBe(true)
    expect(proxy.workspacePinSession).toHaveBeenCalledWith('h-1')
    expect(state.pinnedSessionIds).toEqual(['h-1'])
  })

  it('unpins a session and updates pinnedSessionIds in store', async () => {
    state.pinnedSessionIds = ['h-1', 'h-2']
    proxy.workspaceUnpinSession.mockResolvedValueOnce(['h-2'])
    const ok = await state.unpinSession('h-1')

    expect(ok).toBe(true)
    expect(proxy.workspaceUnpinSession).toHaveBeenCalledWith('h-1')
    expect(state.pinnedSessionIds).toEqual(['h-2'])
  })

  it('unarchives a session and updates archivedSessionIds in store', async () => {
    state.archivedSessionIds = ['h-1']
    proxy.workspaceUnarchiveSession.mockResolvedValueOnce([])
    const ok = await state.unarchiveSession('h-1')

    expect(ok).toBe(true)
    expect(proxy.workspaceUnarchiveSession).toHaveBeenCalledWith('h-1')
    expect(state.archivedSessionIds).toEqual([])
  })

  it('renames a session and updates the title in sessions and selectedSession', async () => {
    const s1 = session('s1', false)
    state.sessions = [s1]
    state.selectedSession = s1
    proxy.sessionRename.mockResolvedValueOnce({ title: 'New Renamed Title', seq: 5 })
    const ok = await state.renameSession('s1', '  New Renamed Title  ')

    expect(ok).toBe(true)
    expect(proxy.sessionRename).toHaveBeenCalledWith('s1', 'New Renamed Title')
    expect(state.sessions.find(s => s.sessionId === 's1')?.title).toBe('New Renamed Title')
    expect(state.selectedSession?.title).toBe('New Renamed Title')
  })

  it('rejects empty title for rename without calling host', async () => {
    const ok = await state.renameSession('s1', '   ')
    expect(ok).toBe(false)
    expect(proxy.sessionRename).not.toHaveBeenCalled()
  })

  it('forks a session at latest state and opens the child session', async () => {
    const s1 = session('s1', false)
    const forked = { ...session('forked-1', false), title: 'Forked Conversation' }
    state.sessions = [s1]
    proxy.sessionFork.mockResolvedValueOnce({ sessionId: 'forked-1' })
    proxy.sessionList.mockResolvedValueOnce([s1, forked])
    proxy.workspaceList.mockResolvedValueOnce({
      items: [],
      archivedSessionIds: [],
      pinnedSessionIds: ['s1'],
    })

    const result = await state.forkSession('s1')
    expect(result?.sessionId).toBe('forked-1')
    expect(proxy.sessionFork).toHaveBeenCalledWith('s1')
    expect(state.sessions).toContainEqual(forked)
    expect(state.pinnedSessionIds).toEqual(['s1'])
  })

  it('sends a pending permission once if reconnect interrupted creation before permission dispatch', async () => {
    const child = { ...session('child', false), blank: true, projections: { values: { permissions: { currentValue: 'workspace-write' } } } }
    state.defaultPermissionPreset = 'workspace-write'
    state.workspaces = []
    state.archivedSessionIds = []
    state.openSession = vi.fn(async () => true)
    proxy.sessionCreate.mockImplementationOnce(async () => {
      runtime.connectionGeneration++
      return { sessionId: child.sessionId }
    })
    proxy.sessionList.mockResolvedValueOnce([{ ...child, projections: undefined }]).mockResolvedValueOnce([child])
    expect(await state.createSession('workspace-a')).toBe(false)
    expect(proxy.sessionSelectPermission).not.toHaveBeenCalled()
    expect(await state.createSession('workspace-a')).toBe(true)
    expect(proxy.sessionCreate).toHaveBeenCalledOnce()
    expect(proxy.sessionSelectPermission.mock.calls).toEqual([['child', 'workspace-write']])
  })

  it('rejects an occupied ordinary create receipt even with matching default permissions', async () => {
    const child = { ...session('child', false), blank: true, running: true }
    state.defaultPermissionPreset = 'default'
    state.workspaces = []
    state.archivedSessionIds = []
    state.openSession = vi.fn(async () => true)
    proxy.sessionCreate.mockResolvedValueOnce({ sessionId: child.sessionId })
    proxy.sessionList.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'RATE_LIMITED' }))
      .mockResolvedValueOnce([child])
    expect(await state.createSession('workspace-a')).toBe(false)
    expect(await state.createSession('workspace-a')).toBe(false)
    expect(proxy.sessionList).toHaveBeenLastCalledWith({ fresh: true })
    expect(state.openSession).not.toHaveBeenCalled()
    expect(proxy.sessionCreate).toHaveBeenCalledOnce()
    expect(proxy.sessionSelectPermission).not.toHaveBeenCalled()
  })

  it('resumes creation on a new proxy after reconnect clears the selected session', async () => {
    const child = { ...session('child', false), blank: true }
    state.config = { baseUrl: 'https://example.invalid', account: 'alice' }
    state.selectedDevice = { deviceId: 'host', name: 'Host', platform: 'linux', identityKey: 'key', membershipId: 'member', online: true, trusted: true }
    state.selectedSession = session('source', false)
    state.archivedSessionIds = []
    state.defaultPermissionPreset = 'workspace-write'
    state.workspaces = []
    state.openSession = vi.fn(async () => true)
    proxy.sessionCreate.mockImplementationOnce(async () => {
      runtime.connectionGeneration++
      return { sessionId: child.sessionId }
    })
    expect(await state.createSession('workspace-a')).toBe(false)
    expect(proxy.sessionSelectPermission).not.toHaveBeenCalled()
    state.selectedSession = undefined
    state.sessions = [child]
    state.workspaces = [{ workspaceId: 'workspace-a', title: 'A', path: '/a', createdAt: '', updatedAt: '', sessionIds: ['child'] }]
    const next = {
      ...proxy, sessionCreate: vi.fn(), sessionSelectPermission: vi.fn(),
      sessionList: vi.fn().mockResolvedValueOnce([child])
        .mockResolvedValueOnce([{ ...child, projections: { values: { permissions: { currentValue: 'workspace-write' } } } }]),
    }
    vi.spyOn(runtime.connection, 'requireProxy').mockReturnValue(next as unknown as ReturnType<typeof runtime.connection.requireProxy>)
    expect(await state.createSession('workspace-a')).toBe(true)
    expect(proxy.sessionCreate).toHaveBeenCalledOnce()
    expect(next.sessionCreate).not.toHaveBeenCalled()
    expect(next.sessionSelectPermission.mock.calls).toEqual([['child', 'workspace-write']])
    expect(next.sessionList).toHaveBeenCalledTimes(2)
    expect(state.openSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: child.sessionId }))
  })

  it('confirms a committed session fork after directory throttling', async () => {
    const source = session('source', false)
    const child = session('child', false)
    state.sessions = [source]
    state.openSession = vi.fn(async () => true)
    proxy.sessionFork.mockResolvedValueOnce({ sessionId: child.sessionId })
    proxy.sessionList.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'RATE_LIMITED' }))
      .mockResolvedValueOnce([source, child])
    proxy.workspaceList.mockResolvedValue({ items: [], archivedSessionIds: [] })

    const first = state.forkSession(source.sessionId)
    expect(await state.forkSession(source.sessionId)).toBeUndefined()
    expect(await first).toBeUndefined()
    expect(state.busyAction).toBeUndefined()
    expect(state.openSession).not.toHaveBeenCalled()
    expect(state.sessions).toEqual([source])
    expect(await state.forkSession(source.sessionId)).toEqual(child)
    expect(proxy.sessionFork).toHaveBeenCalledOnce()
    expect(proxy.sessionList).toHaveBeenCalledTimes(2)
    expect(state.openSession).toHaveBeenCalledWith(child)
  })

  it('retains an acknowledged message fork across reconnects only for the same authenticated host', async () => {
    const source = session('source', false)
    const child = session('child', false)
    const message = { kind: 'message', sessionId: source.sessionId, role: 'assistant', id: 'm', nativeSeq: 12, text: 'done', createdAt: 1 } as const
    const host = { deviceId: 'host', name: 'Host', platform: 'linux', identityKey: 'key', membershipId: 'member', online: true, trusted: true }
    state.config = { baseUrl: 'https://example.invalid', account: 'alice' }
    state.selectedDevice = host
    state.selectedSession = source
    state.sessions = [source]
    state.openSession = vi.fn(async () => true)
    proxy.sessionFork.mockResolvedValueOnce({ sessionId: child.sessionId })
    proxy.workspaceList.mockResolvedValue({ items: [], archivedSessionIds: [] })
    proxy.sessionList.mockResolvedValueOnce([source])
    expect(await state.forkChatMessage(message)).toBe(false)
    const delayed = deferred<RemoteSession[]>()
    proxy.sessionList.mockReturnValueOnce(delayed.promise)
    const stale = state.forkChatMessage(message)
    await tick()
    runtime.connectionGeneration++
    runtime.sessionLoadGeneration++
    state.busyAction = undefined
    const next = { ...proxy, sessionList: vi.fn().mockResolvedValue([source, child]), sessionFork: vi.fn().mockRejectedValue(new Error('different host')) }
    vi.spyOn(runtime.connection, 'requireProxy').mockReturnValue(next as unknown as ReturnType<typeof runtime.connection.requireProxy>)
    delayed.resolve([source, child])
    expect(await stale).toBe(false)
    expect(state.openSession).not.toHaveBeenCalled()
    state.selectedDevice = { ...host, identityKey: 'changed' }
    expect(await state.forkChatMessage(message)).toBe(false)
    expect(next.sessionFork).toHaveBeenCalledOnce()
    state.selectedDevice = host
    expect(await state.forkChatMessage(message)).toBe(true)
    expect(proxy.sessionFork).toHaveBeenCalledOnce()
    expect(next.sessionFork).toHaveBeenCalledOnce()
    expect(state.openSession).toHaveBeenCalledWith(child)
  })

  it('forgets an unconfirmed fork after logging out even when reconnecting as the same account', async () => {
    const source = session('source', false)
    state.config = { baseUrl: 'https://example.invalid', account: 'alice' }
    state.selectedDevice = { deviceId: 'host', name: 'Host', platform: 'linux', identityKey: 'key', membershipId: 'member', online: true, trusted: true }
    state.selectedSession = source
    state.sessions = [source]
    state.openSession = vi.fn(async () => true)
    proxy.sessionFork.mockResolvedValueOnce({ sessionId: 'old' }).mockResolvedValueOnce({ sessionId: 'new' })
    proxy.workspaceList.mockResolvedValue({ items: [], archivedSessionIds: [] })
    proxy.sessionList.mockResolvedValueOnce([source]).mockResolvedValueOnce([session('new', false)])
    expect(await state.forkSession(source.sessionId)).toBeUndefined()
    runtime.accountEffects.resetMembership()
    expect((await state.forkSession(source.sessionId))?.sessionId).toBe('new')
    expect(proxy.sessionFork).toHaveBeenCalledTimes(2)
  })

  it('routes a Codex fork to the native thread and opens the child in the source workspace', async () => {
    const parent = session('parent')
    state.sessions = [parent]
    state.workspaces = [{ workspaceId: 'project', path: '/fixture', title: 'Project', backend: 'codex',
      sessionIds: [parent.sessionId], createdAt: '', updatedAt: '' }]
    client.request.mockResolvedValueOnce({ thread: thread('child') })
    state.openSession = vi.fn(async () => true)

    const child = await state.forkSession(parent.sessionId)
    expect(client.request.mock.calls).toEqual([['thread/fork', { threadId: 'parent' }]])
    expect(proxy.sessionFork).not.toHaveBeenCalled()
    expect(child?.sessionId).toBe('codex:child')
    expect(state.workspaces[0]?.sessionIds).toEqual(['codex:child', parent.sessionId])
    expect(state.openSession).toHaveBeenCalledWith(child)

    state.selectedSession = parent
    client.request.mockResolvedValueOnce({ thread: { id: 'parent', turns: [{ id: 'turn-2', items: [{ id: 'reply' }] }] } })
    client.request.mockResolvedValueOnce({ thread: thread('earlier-child') })
    expect(await state.forkChatMessage({ kind: 'message', id: 'reply', sessionId: parent.sessionId,
      role: 'assistant', turn: '2', text: 'Done', createdAt: 1 })).toBe(true)
    expect(client.request).toHaveBeenLastCalledWith('thread/fork', { threadId: 'parent', lastTurnId: 'turn-2' })
  })

  it('preserves non-harness sessions and workspaces when forking a harness session', async () => {
    const codexSession = { ...session('codex-1', false), backend: 'codex' as const }
    const harnessSession = { ...session('harness-1', false), backend: 'harness' as const }
    const forkedHarness = { ...session('harness-forked', false), backend: 'harness' as const }
    state.sessions = [codexSession, harnessSession]
    state.workspaces = [
      {
        workspaceId: 'ws-codex',
        title: 'Codex WS',
        path: '/codex',
        backend: 'codex' as const,
        sessionIds: ['codex-1'],
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      },
      {
        workspaceId: 'ws-harness',
        title: 'Harness WS',
        path: '/harness',
        backend: 'harness' as const,
        sessionIds: ['harness-1'],
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      },
    ]

    proxy.sessionFork.mockResolvedValueOnce({ sessionId: 'harness-forked' })
    proxy.sessionList.mockResolvedValueOnce([harnessSession, forkedHarness])
    proxy.workspaceList.mockResolvedValueOnce({
      items: [
        {
          workspaceId: 'ws-harness',
          title: 'Harness WS',
          path: '/harness',
          backend: 'harness' as const,
          sessionIds: ['harness-1', 'harness-forked'],
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    })

    const result = await state.forkSession('harness-1')
    expect(result?.sessionId).toBe('harness-forked')
    expect(state.sessions).toContainEqual(codexSession)
    expect(state.sessions).toContainEqual(forkedHarness)
    expect(state.workspaces.some(w => w.workspaceId === 'ws-codex')).toBe(true)
  })

  it('refuses to pin or rename non-harness sessions without invoking host proxy', async () => {
    const codexSession = { ...session('codex-1', false), backend: 'codex' as const }
    state.sessions = [codexSession]

    const pinOk = await state.pinSession('codex-1')
    expect(pinOk).toBe(false)
    expect(proxy.workspacePinSession).not.toHaveBeenCalled()

    const renameOk = await state.renameSession('codex-1', 'New Title')
    expect(renameOk).toBe(false)
    expect(proxy.sessionRename).not.toHaveBeenCalled()
  })
})

describe('Codex stream recovery and turn lifecycle', () => {
  it('recovers failed Codex streams with backoff and stops retries on non-retryable errors or navigation', async () => {
    vi.useFakeTimers()
    try {
      await runScenarios([
        {
          name: 'clears running synchronously on failed close, retries with backoff, and restores readiness',
          run: async () => {
            const a = session('a')
            state.sessions = [a]
            client.request.mockImplementation(async (method, args) => {
              if (method === 'thread/read') return { thread: thread(args.threadId) }
              return { ...page(args.threadId, [20]), activeTurnId: 'turn-1' }
            })
            expect(await state.openSession(a)).toBe(true)
            expect(state.selectedSession?.running).toBe(true)
            expect(state.sessions[0]?.running).toBe(true)
            expect(state.codexReadySessionId).toBe(a.sessionId)

            const onClose = client.subscribe.mock.calls[0]![3] as (reason: string) => void
            onClose('failed')
            expect(state.selectedSession?.running).toBe(false)
            expect(state.sessions[0]?.running).toBe(false)
            expect(state.codexReadySessionId).toBeUndefined()
            expect(state.error).toBe(zhCN.runtime.codexUnavailable)
            expect(runtime.activeCodexStream).toBeUndefined()

            const recoveredStream = { streamId: 'recovered', close: vi.fn(async () => undefined) }
            client.subscribe
              .mockRejectedValueOnce(Object.assign(new Error('Transient rate limit'), { code: 'RATE_LIMITED' }))
              .mockResolvedValueOnce(recoveredStream)
            client.request.mockImplementation(async (method, args) => {
              if (method === 'thread/read') return { thread: thread(args.threadId) }
              return page(args.threadId, [20, 21])
            })

            await vi.advanceTimersByTimeAsync(1_499)
            expect(client.subscribe).toHaveBeenCalledTimes(1)
            await vi.advanceTimersByTimeAsync(1)
            await tick()
            expect(client.subscribe).toHaveBeenCalledTimes(2)
            expect(state.codexReadySessionId).toBeUndefined()
            expect(state.error).toBe(zhCN.runtime.codexUnavailable)

            await vi.advanceTimersByTimeAsync(2_999)
            expect(client.subscribe).toHaveBeenCalledTimes(2)
            await vi.advanceTimersByTimeAsync(1)
            await tick()
            expect(client.subscribe).toHaveBeenCalledTimes(3)
            expect(state.codexReadySessionId).toBe(a.sessionId)
            expect(state.error).toBeUndefined()
            expect(runtime.activeCodexStream).toBe(recoveredStream)
            expect(state.messages[a.sessionId]?.map(item => item.id)).toEqual(['m20', 'm21'])
          },
        },
        {
          name: 'stops retrying immediately on CODEX_THREAD_NOT_ALLOWED',
          run: async () => {
            const a = session('a')
            state.sessions = [a]
            expect(await state.openSession(a)).toBe(true)
            const onClose = client.subscribe.mock.calls[0]![3] as (reason: string) => void
            client.subscribe.mockRejectedValueOnce(
              Object.assign(new Error('Not allowed'), { code: 'CODEX_THREAD_NOT_ALLOWED' }),
            )

            onClose('failed')
            await vi.advanceTimersByTimeAsync(1_500)
            await tick()
            expect(client.subscribe).toHaveBeenCalledTimes(2)
            const requestsAfterStop = client.request.mock.calls.length

            await vi.advanceTimersByTimeAsync(60_000)
            await tick()
            expect(client.subscribe).toHaveBeenCalledTimes(2)
            expect(client.request).toHaveBeenCalledTimes(requestsAfterStop)
          },
        },
        {
          name: 'cancels scheduled Codex stream recovery when switching to another session',
          run: async () => {
            const a = session('a')
            const b = session('b')
            state.sessions = [a, b]
            expect(await state.openSession(a)).toBe(true)
            const onClose = client.subscribe.mock.calls[0]![3] as (reason: string) => void

            onClose('failed')
            expect(await state.openSession(b)).toBe(true)

            await vi.advanceTimersByTimeAsync(60_000)
            await tick()
            expect(client.subscribe.mock.calls.map(call => call[0])).toEqual(['a', 'b'])
          },
        },
        {
          name: 'stops after 4 backoff attempts if onClose(failed) fires again before attempt 4 becomes ready',
          run: async () => {
            const a = session('a')
            state.sessions = [a]
            expect(await state.openSession(a)).toBe(true)

            const onInitialClose = client.subscribe.mock.calls[0]![3] as (reason: string) => void
            const rateLimited = () => Object.assign(new Error('Transient rate limit'), { code: 'RATE_LIMITED' })
            const attempt4 = deferred<{ streamId: string; close: () => Promise<void> }>()
            const attempt4Close = vi.fn(async () => undefined)
            client.subscribe
              .mockRejectedValueOnce(rateLimited())
              .mockRejectedValueOnce(rateLimited())
              .mockRejectedValueOnce(rateLimited())
              .mockReturnValueOnce(attempt4.promise)

            onInitialClose('failed')

            for (const delayMs of [1_500, 3_000, 6_000]) {
              const callsBefore = client.subscribe.mock.calls.length
              await vi.advanceTimersByTimeAsync(delayMs - 1)
              expect(client.subscribe).toHaveBeenCalledTimes(callsBefore)
              await vi.advanceTimersByTimeAsync(1)
              await tick()
              expect(client.subscribe).toHaveBeenCalledTimes(callsBefore + 1)
            }

            await vi.advanceTimersByTimeAsync(11_999)
            expect(client.subscribe).toHaveBeenCalledTimes(4)
            await vi.advanceTimersByTimeAsync(1)
            await tick()
            expect(client.subscribe).toHaveBeenCalledTimes(5)

            const onAttempt4Close = client.subscribe.mock.calls[4]![3] as (reason: string) => void
            onAttempt4Close('failed')
            attempt4.resolve({ streamId: 'attempt-4', close: attempt4Close })
            await tick()

            expect(attempt4Close).toHaveBeenCalledOnce()
            expect(runtime.activeCodexStream).toBeUndefined()
            expect(state.codexReadySessionId).toBeUndefined()
            expect(state.error).toBe(zhCN.runtime.codexUnavailable)
            const requestsAfterCap = client.request.mock.calls.length

            await vi.advanceTimersByTimeAsync(60_000)
            await tick()
            expect(client.subscribe).toHaveBeenCalledTimes(5)
            expect(client.request).toHaveBeenCalledTimes(requestsAfterCap)
          },
        },
      ], () => {
        runtime?.clearCodexRecoveryTimer?.()
        prepareScenario()
      })
    } finally {
      runtime?.clearCodexRecoveryTimer?.()
      vi.useRealTimers()
    }
  })

  it('reloads history once when subscribe reports replayTruncated without closing the new stream', async () => {
    await runScenarios([false, true].map(replayTruncated => ({
      name: `replayTruncated=${replayTruncated}`,
      run: async () => {
        const a = session('a')
        state.sessions = [a]
        const streamClose = vi.fn(async () => undefined)
        const stream = {
          streamId: 'stream-1',
          ...(replayTruncated ? { replayTruncated: true as const } : {}),
          close: streamClose,
        }
        client.subscribe.mockResolvedValueOnce(stream)
        let historyCalls = 0
        client.request.mockImplementation(async (method, args) => {
          if (method === 'thread/read') return { thread: thread(args.threadId) }
          historyCalls += 1
          return historyCalls === 1 ? page(args.threadId, [20]) : page(args.threadId, [20, 21])
        })

        expect(await state.openSession(a)).toBe(true)

        const historyRequests = client.request.mock.calls.filter(([method]) => method === 'dsh/sessionHistory')
        expect(historyRequests).toHaveLength(replayTruncated ? 2 : 1)
        expect(streamClose).not.toHaveBeenCalled()
        expect(runtime.activeCodexStream).toBe(stream)
        expect(state.codexReadySessionId).toBe(a.sessionId)
        expect(state.messages[a.sessionId]?.map(item => item.id)).toEqual(replayTruncated ? ['m20', 'm21'] : ['m20'])
      },
    })), prepareScenario)
  })

  it('cleans up active stream, busyAction, and recovery timer when replayTruncated reload fails or closes mid-flight', async () => {
    vi.useFakeTimers()
    try {
      await runScenarios([
        {
          name: 'closes stream and clears busyAction when replayTruncated history reload throws without blocking recovery',
          run: async () => {
            const a = session('a')
            state.sessions = [a]
            const streamClose = vi.fn(async () => undefined)
            client.subscribe.mockResolvedValueOnce({
              streamId: 'stream-1',
              replayTruncated: true as const,
              close: streamClose,
            })
            let historyCalls = 0
            client.request.mockImplementation(async (method, args) => {
              if (method === 'thread/read') return { thread: thread(args.threadId) }
              historyCalls += 1
              if (historyCalls === 1) return page(args.threadId, [20])
              throw new Error('history reload failed')
            })

            expect(await state.openSession(a)).toBe(false)
            expect(streamClose).toHaveBeenCalledOnce()
            expect(runtime.activeCodexStream).toBeUndefined()
            expect(state.busyAction).toBeUndefined()
            expect(state.codexReadySessionId).toBeUndefined()
            expect(state.error).toBe('history reload failed')

            const recoveredStream = { streamId: 'stream-2', close: vi.fn(async () => undefined) }
            client.subscribe.mockResolvedValueOnce(recoveredStream)
            client.request.mockImplementation(async (method, args) => {
              if (method === 'thread/read' || method === 'thread/resume') return { thread: thread(args.threadId) }
              if (method === 'turn/start') return { turn: { id: 'turn-recovered', status: 'inProgress' } }
              return page(args.threadId, [20, 21])
            })

            expect(await state.openSession(a)).toBe(true)
            expect(runtime.activeCodexStream).toBe(recoveredStream)
            expect(state.busyAction).toBeUndefined()
            expect(state.codexReadySessionId).toBe(a.sessionId)
            expect(state.error).toBeUndefined()
            expect(await state.sendMessage('after reload error')).toBe('sent')
          },
        },
        {
          name: 'closes stream and returns false without leaving a 1.5s recovery timer when onClose(failed) fires during reload',
          run: async () => {
            const a = session('a')
            state.sessions = [a]
            const streamClose = vi.fn(async () => undefined)
            const reload = deferred<ReturnType<typeof page>>()
            client.subscribe.mockResolvedValueOnce({
              streamId: 'stream-1',
              replayTruncated: true as const,
              close: streamClose,
            })
            let historyCalls = 0
            client.request.mockImplementation(async (method, args) => {
              if (method === 'thread/read') return { thread: thread(args.threadId) }
              historyCalls += 1
              if (historyCalls === 1) return page(args.threadId, [20])
              return reload.promise
            })

            const opening = state.openSession(a)
            await tick()
            expect(client.subscribe).toHaveBeenCalledTimes(1)
            expect(historyCalls).toBe(2)

            const onClose = client.subscribe.mock.calls[0]![3] as (reason: string) => void
            onClose('failed')
            reload.resolve(page('a', [20, 21]))

            expect(await opening).toBe(false)
            expect(streamClose).toHaveBeenCalledOnce()
            expect(runtime.activeCodexStream).toBeUndefined()
            expect(state.busyAction).toBeUndefined()
            expect(state.codexReadySessionId).toBeUndefined()
            expect(state.error).toBe(zhCN.runtime.codexUnavailable)
            expect(state.messages[a.sessionId]?.map(item => item.id)).toEqual(['m20'])

            await vi.advanceTimersByTimeAsync(10_000)
            await tick()
            expect(client.subscribe).toHaveBeenCalledTimes(1)
          },
        },
      ], () => {
        runtime?.clearCodexRecoveryTimer?.()
        prepareScenario()
      })
    } finally {
      runtime?.clearCodexRecoveryTimer?.()
      vi.useRealTimers()
    }
  })

  it('aborts turn/start on session switch during thread/resume and ignores stale turn/start ACK after turn/completed', async () => {
    await runScenarios([
      {
        name: 'does not dispatch turn/start when switching sessions while thread/resume is pending',
        run: async () => {
          const a = session('a')
          const b = session('b')
          state.sessions = [a, b]
          expect(await state.openSession(a)).toBe(true)

          const resume = deferred<{ thread: ReturnType<typeof thread> }>()
          client.request.mockImplementation(async (method, args) => {
            if (method === 'thread/resume') return resume.promise
            if (method === 'thread/read') return { thread: thread(args.threadId) }
            return page(args.threadId)
          })
          client.request.mockClear()

          const sending = state.sendMessage('hello a')
          await tick()
          expect(client.request.mock.calls.map(([method]) => method)).toEqual(['thread/resume'])

          expect(await state.openSession(b)).toBe(true)
          resume.resolve({ thread: thread('a') })
          expect(await sending).toBe('rejected')

          expect(client.request.mock.calls.map(([method]) => method)).not.toContain('turn/start')
          expect(state.selectedSession?.sessionId).toBe(b.sessionId)
          expect(state.messages[a.sessionId]?.at(-1)).toMatchObject({
            kind: 'message',
            text: 'hello a',
            sendState: 'failed',
          })
          expect(state.busyAction).toBeUndefined()
        },
      },
      {
        name: 'does not restore running or activeTurnId when turn/completed settles via handleCodexFrames before turn/start ACK',
        run: async () => {
          const a = session('a')
          state.sessions = [a]
          expect(await state.openSession(a)).toBe(true)
          const onFrame = client.subscribe.mock.calls[0]![1] as (frame: { method: string; params: unknown }) => void

          const turnStart = deferred<{ turn: { id: string; status: string } }>()
          client.request.mockImplementation(async method => {
            if (method === 'thread/resume') return { thread: thread('a') }
            if (method === 'turn/start') return turnStart.promise
            throw new Error(`Unexpected method: ${method}`)
          })
          client.request.mockClear()

          const sending = state.sendMessage('fast turn')
          await tick()
          expect(client.request.mock.calls.map(([method]) => method)).toEqual(['thread/resume', 'turn/start'])

          onFrame({
            method: 'turn/started',
            params: { threadId: 'a', turn: { id: 'turn-fast', status: 'inProgress', items: [] } },
          })
          onFrame({
            method: 'item/completed',
            params: {
              threadId: 'a',
              turnId: 'turn-fast',
              item: { id: 'agent-1', type: 'agentMessage', text: 'Done already', status: 'completed' },
            },
          })
          onFrame({
            method: 'turn/completed',
            params: { threadId: 'a', turn: { id: 'turn-fast', status: 'completed', items: [] } },
          })

          expect(state.selectedSession?.running).toBe(false)
          expect(state.sessions[0]?.running).toBe(false)
          expect(runtime.activeCodexTimeline?.activeTurnId).toBeUndefined()

          turnStart.resolve({ turn: { id: 'turn-fast', status: 'inProgress' } })
          expect(await sending).toBe('sent')

          expect(state.selectedSession?.running).toBe(false)
          expect(state.sessions[0]?.running).toBe(false)
          expect(runtime.activeCodexTimeline?.activeTurnId).toBeUndefined()
          expect(runtime.activeCodexTimeline?.session.status).toBe('idle')
          expect(state.busyAction).toBeUndefined()
        },
      },
    ], prepareScenario)
  })
})

describe('Harness archived sessions on-demand loading & merge helpers', () => {
  it('reloads a stale archive read after archive mutations without replaying the mutation', async () => {
    await runScenarios(['archive', 'unarchive', 'rename'].map(operation => ({
      name: operation,
      run: async () => {
        const a = session('a', false), b = session('b', false)
        state.sessions = [a, b]
        state.workspaces = []
        state.archivedSessionIds = operation === 'archive' ? ['a'] : ['a', 'b']
        proxy.supportsSessionListArchiveFilter.mockReturnValue(true)
        const oldRead = deferred<RemoteSession[]>()
        const freshRead = deferred<RemoteSession[]>()
        proxy.sessionList.mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(freshRead.promise)
        const loading = state.loadArchivedSessions()
        if (operation === 'archive') {
          proxy.workspaceArchiveSession.mockResolvedValueOnce(['a', 'b'])
          expect(await state.archiveSession('b')).toBe(true)
        } else if (operation === 'unarchive') {
          proxy.workspaceUnarchiveSession.mockResolvedValueOnce(['a'])
          expect(await state.unarchiveSession('b')).toBe(true)
          state.sessions = [a, { ...b, title: 'Current active title' }]
        } else {
          proxy.sessionRename.mockResolvedValueOnce({ title: 'Renamed archived session' })
          expect(await state.renameSession('b', 'Renamed archived session')).toBe(true)
        }
        // The drawer observes the changed archive IDs while the first read is pending.
        const overlapping = state.loadArchivedSessions()
        oldRead.resolve(operation === 'archive' ? [a] : [a, b])
        await tick()
        expect(state.sessions.map(item => item.sessionId)).toEqual(['a', 'b'])
        if (operation === 'unarchive') expect(state.sessions[1]?.title).toBe('Current active title')
        if (operation === 'rename') expect(state.sessions[1]?.title).toBe('Renamed archived session')
        expect(proxy.sessionList).toHaveBeenCalledTimes(2)
        freshRead.resolve(operation === 'archive' ? [a, b] : operation === 'rename' ? [a, { ...b, title: 'Renamed archived session' }] : [a])
        await Promise.all([loading, overlapping])
        expect(state.sessions.map(item => item.sessionId).sort()).toEqual(['a', 'b'])
        expect(state.archivedSessionsLoading).toBe(false)
        await state.loadArchivedSessions()
        expect(proxy.sessionList).toHaveBeenCalledTimes(2)
        expect(operation === 'archive' ? proxy.workspaceArchiveSession : operation === 'rename' ? proxy.sessionRename : proxy.workspaceUnarchiveSession).toHaveBeenCalledTimes(1)
      },
    })), prepareScenario)
  })

  it('retains loaded archived sessions across active refreshes, loads archived sessions on demand when capable, and syncs catalog when unarchiving an unloaded session', async () => {
    await runScenarios([
      {
        name: 'mergeHarnessActiveSessions and mergeHarnessArchivedSessions preserve active, archived, and non-harness rows',
        run: async () => {
          const codex = session('c1', true)
          const active = session('h-active', false)
          const archived = session('h-arch', false)
          const staleArchived = session('h-old-arch', false)
          const mergedActive = mergeHarnessActiveSessions(
            [codex, archived, staleArchived],
            [active],
            ['h-arch'],
          )
          expect(mergedActive.map(item => item.sessionId)).toEqual(['codex:c1', 'h-active', 'h-arch'])

          const mergedArchived = mergeHarnessArchivedSessions(
            [codex, active, archived, staleArchived],
            [archived],
            ['h-arch', 'h-old-arch'],
          )
          expect(mergedArchived.map(item => item.sessionId)).toEqual(['codex:c1', 'h-active', 'h-arch'])
        },
      },
      {
        name: 'loadArchivedSessions skips legacy Hosts and fetches archivedFilter=archived once per generation/signature on capable Hosts',
        run: async () => {
          const active = session('h-active', false)
          const archived = session('h-arch', false)
          state.sessions = [active]
          state.workspaces = []
          state.archivedSessionIds = ['h-arch']

          proxy.supportsSessionListArchiveFilter.mockReturnValue(false)
          await state.loadArchivedSessions()
          expect(proxy.sessionList).not.toHaveBeenCalled()

          proxy.supportsSessionListArchiveFilter.mockReturnValue(true)
          proxy.sessionList.mockResolvedValueOnce([archived])
          await state.loadArchivedSessions()
          expect(proxy.sessionList).toHaveBeenCalledTimes(1)
          expect(proxy.sessionList).toHaveBeenCalledWith({ archivedFilter: 'archived' })
          expect(state.sessions.map(item => item.sessionId)).toEqual(['h-active', 'h-arch'])
          expect(state.archivedSessionsLoading).toBe(false)

          // Same generation and signature does not refetch.
          await state.loadArchivedSessions()
          expect(proxy.sessionList).toHaveBeenCalledTimes(1)

          // Refreshing active catalog preserves already-loaded archived session.
          proxy.workspaceList.mockResolvedValueOnce({ items: [], archivedSessionIds: ['h-arch'] })
          proxy.sessionList.mockResolvedValueOnce([active])
          await state.syncHarnessCatalog()
          expect(state.sessions.map(item => item.sessionId)).toEqual(['h-active', 'h-arch'])
        },
      },
      {
        name: 'unarchiveSession triggers syncHarnessCatalog when target session is not yet in state.sessions',
        run: async () => {
          const active = session('h-active', false)
          const restored = session('h-restored', false)
          state.sessions = [active]
          state.workspaces = []
          state.archivedSessionIds = ['h-restored']

          proxy.workspaceUnarchiveSession.mockResolvedValueOnce([])
          proxy.workspaceList.mockResolvedValueOnce({ items: [], archivedSessionIds: [] })
          proxy.sessionList.mockResolvedValueOnce([active, restored])

          await expect(state.unarchiveSession('h-restored')).resolves.toBe(true)
          expect(proxy.workspaceUnarchiveSession).toHaveBeenCalledWith('h-restored')
          expect(proxy.sessionList).toHaveBeenCalledTimes(1)
          expect(state.sessions.map(item => item.sessionId)).toEqual(['h-active', 'h-restored'])
        },
      },
    ], prepareScenario)
  })
})
