import { describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { commandMessages } from '../src/codex/command-locale.js'
import type { CodexModelSelection } from '../src/codex/virtual-catalog.js'
import type { CodexImageAttachmentEntry, FollowState, PendingApproval } from '../src/codex/virtual-contract.js'
import { AsyncValueQueue } from '../src/codex/virtual-contract.js'
import { CodexLiveProjection, type CodexLiveProjectionContext } from '../src/codex/virtual-live.js'
import type { CodexUsageState } from '../src/codex/virtual-usage.js'
import type { CodexPermissionPreset } from '@ds-harness-remote/protocol'
import type { HarnessSessionGeneration } from '../src/harness-version.js'

interface PushedEventFrame {
  type: 'event'
  event: {
    type: string
    seq: number
    time: number
    data: Record<string, unknown>
    surfaceOp?: unknown
    sourceEventSeqs?: number[]
  }
  view?: unknown
}

interface PushedStreamFrame {
  type: 'assistant-stream'
  frame: Record<string, unknown>
}

type PushedQueueItem = PushedEventFrame | PushedStreamFrame

function createLiveFixture(options: {
  sessionGeneration?: HarnessSessionGeneration
  clientRequest?: (method: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>
} = {}) {
  const controller = new AbortController()
  const queue = new AsyncValueQueue(controller.signal)
  const pushed: PushedQueueItem[] = []
  const originalPush = queue.push.bind(queue)
  queue.push = (value: unknown) => {
    pushed.push(value as PushedQueueItem)
    originalPush(value)
  }

  let seqCounter = 100
  const follows = new Set<FollowState>()
  const pendingRequestIds = new Map<string, string>()
  const selectedModels = new Map<string, CodexModelSelection>()
  const pendingApprovals = new Map<string, PendingApproval>()
  const imageAttachments = new Map<string, CodexImageAttachmentEntry>()
  const usageStates = new Map<string, CodexUsageState>()
  const permissions = new Map<string, CodexPermissionPreset | undefined>()

  const invalidateThreadHistory = vi.fn<(threadId: string) => void>()
  const updateThreadName = vi.fn<(threadId: string, name: string) => void>()
  const publishProjection = vi.fn<(sessionId: string, key: string, value: unknown, seq: number) => void>()
  const updateUsageState = vi.fn<(sessionId: string, state: CodexUsageState) => void>((sessionId, state) => {
    usageStates.set(sessionId, state)
  })
  const setPermissionSelection = vi.fn<(sessionId: string, preset: CodexPermissionPreset | undefined) => void>((sessionId, preset) => {
    permissions.set(sessionId, preset)
  })
  const emitRemoteEvent = vi.fn<(event: string, args: unknown[]) => void>()
  const refreshAndPublishWorkspaces = vi.fn<(force?: boolean) => Promise<void>>(async () => undefined)
  const emitApproval = vi.fn<(input: { eventId: string; agentId: string; request: Record<string, unknown> }) => void>()
  const advanceJournal = vi.fn<(threadId: string, seq: number) => void>()
  const clientRequest = vi.fn(options.clientRequest ?? (async () => ({})))

  const context: CodexLiveProjectionContext = {
    readHistoryPage: vi.fn(async () => ({
      header: { version: 1, id: 'codex:thr_1', createdAt: 1 },
      cursor: 0,
      nextTurn: 0,
      records: [],
      hasMore: false,
      permissionPreset: null,
    })),
    models: vi.fn(async () => ({
      default: { provider: 'codex', model: 'gpt-5' },
      groups: [],
      models: new Map(),
    })),
    pendingRequestIds,
    follows,
    sessionTitle: () => null,
    modelSelection: sessionId => selectedModels.get(sessionId) ?? { provider: 'codex', model: 'gpt-5' },
    commandMessages: commandMessages('en'),
    permissionSelection: sessionId => permissions.get(sessionId),
    sessionGeneration: options.sessionGeneration ?? 'legacy',
    client: {
      request: clientRequest,
      subscribe: vi.fn(async () => ({ close: async () => undefined })),
      respond: vi.fn(async () => undefined),
    },
    closed: false,
    rememberOpenedSession: vi.fn(),
    nextProjectionSeq: () => ++seqCounter,
    updateThreadName,
    publishProjection,
    usageState: sessionId => usageStates.get(sessionId),
    updateUsageState,
    setPermissionSelection,
    emitRemoteEvent,
    selectedModels,
    refreshAndPublishWorkspaces,
    pendingApprovals,
    emitApproval,
    imageAttachments,
    openJournal: () => 0,
    advanceJournal,
    invalidateThreadHistory,
  }

  const follow: FollowState = {
    sessionId: 'codex:thr_1',
    threadId: 'thr_1',
    queue,
    nextSeq: 1,
    turn: 0,
    step: 1,
    stepOpen: false,
    startedItems: new Set(),
    completedItems: new Set(),
    streamedBlocks: new Map(),
    nextBlockIndex: 0,
    streamActive: false,
    assistantStreamRevision: 0,
    liveItems: new Map(),
    liveToolOutput: new Map(),
    liveToolResultSeq: new Map(),
    pendingToolImages: [],
  }
  follows.add(follow)

  const projection = new CodexLiveProjection(context)

  return {
    projection,
    context,
    follow,
    pushed,
    controller,
    spies: {
      invalidateThreadHistory,
      updateThreadName,
      publishProjection,
      updateUsageState,
      setPermissionSelection,
      emitRemoteEvent,
      refreshAndPublishWorkspaces,
      emitApproval,
      advanceJournal,
      clientRequest,
    },
  }
}

describe('CodexLiveProjection.acceptCodexFrame', () => {
  it('handles pre-invalidation metadata frames without invalidating thread history', () => {
    const { projection, follow, spies } = createLiveFixture()

    // Non-string threadName is ignored silently without invalidating history.
    projection.acceptCodexFrame(follow, { method: 'thread/name/updated', params: { threadName: 123 } })
    expect(spies.updateThreadName).not.toHaveBeenCalled()
    expect(spies.publishProjection).not.toHaveBeenCalled()

    // Valid name updates title (truncated to 256 chars) and blank name clears title to null.
    const longName = 'a'.repeat(300)
    projection.acceptCodexFrame(follow, { method: 'thread/name/updated', params: { threadName: longName } })
    expect(spies.updateThreadName).toHaveBeenCalledWith('thr_1', longName)
    expect(spies.publishProjection).toHaveBeenCalledWith('codex:thr_1', 'title', 'a'.repeat(256), expect.any(Number))

    projection.acceptCodexFrame(follow, { method: 'thread/name/updated', params: { threadName: '   ' } })
    expect(spies.publishProjection).toHaveBeenCalledWith('codex:thr_1', 'title', null, expect.any(Number))

    // Malformed token usage payload is ignored silently without invalidating history.
    projection.acceptCodexFrame(follow, { method: 'thread/tokenUsage/updated', params: { tokenUsage: { total: 'bad' } } })
    expect(spies.updateUsageState).not.toHaveBeenCalled()

    // Token usage with last-turn breakdown publishes both tokenUsage and contextPressure.
    projection.acceptCodexFrame(follow, {
      method: 'thread/tokenUsage/updated',
      params: {
        tokenUsage: {
          total: { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 150 },
          last: { inputTokens: 400, outputTokens: 100, totalTokens: 500 },
          modelContextWindow: 1000,
        },
      },
    })
    expect(spies.updateUsageState).toHaveBeenCalledTimes(1)
    expect(spies.publishProjection).toHaveBeenCalledWith(
      'codex:thr_1',
      'tokenUsage',
      { uncachedInputTokens: 800, outputTokens: 150, cacheReadTokens: 200, cacheWriteTokens: 0 },
      expect.any(Number),
    )
    expect(spies.publishProjection).toHaveBeenCalledWith(
      'codex:thr_1',
      'contextPressure',
      { used: 500, size: 1000, ratio: 0.5 },
      expect.any(Number),
    )

    // Omitting last-turn breakdown explicitly clears contextPressure to null.
    projection.acceptCodexFrame(follow, {
      method: 'thread/tokenUsage/updated',
      params: {
        tokenUsage: {
          total: { inputTokens: 1200, cachedInputTokens: 200, outputTokens: 250 },
          modelContextWindow: 1000,
        },
      },
    })
    expect(spies.publishProjection).toHaveBeenLastCalledWith('codex:thr_1', 'contextPressure', null, expect.any(Number))

    // None of the pre-invalidation frames should have invalidated thread history.
    expect(spies.invalidateThreadHistory).not.toHaveBeenCalled()
  })

  it('invalidates thread history on settings updates, unknown frames, and Object.prototype keys without throwing', async () => {
    const { projection, follow, spies } = createLiveFixture()

    projection.acceptCodexFrame(follow, {
      method: 'thread/settings/updated',
      params: { approvalPolicy: 'never', sandbox: 'danger-full-access' },
    })
    expect(spies.invalidateThreadHistory).toHaveBeenCalledTimes(1)
    expect(spies.setPermissionSelection).toHaveBeenCalledWith('codex:thr_1', 'danger-full-access')

    spies.invalidateThreadHistory.mockClear()
    const ignoredMethods = ['codex/unknownFrame', 'toString', 'constructor', '__proto__', 'valueOf']
    await runScenarios(ignoredMethods.map(method => ({
      name: `ignore ${method}`,
      run: () => {
        expect(() => projection.acceptCodexFrame(follow, { method, params: { arbitrary: true } })).not.toThrow()
      },
    })))
    expect(spies.invalidateThreadHistory).toHaveBeenCalledTimes(ignoredMethods.length)
  })

  it('manages turn lifecycle, model selection, goal status, thread closure, and model rerouting', () => {
    const { projection, context, follow, pushed, spies } = createLiveFixture()
    context.pendingRequestIds.set('codex:thr_1', 'req-1')

    projection.acceptCodexFrame(follow, {
      method: 'turn/started',
      params: {
        turn: {
          id: 'turn-1',
          model: 'gpt-5-codex',
          reasoningEffort: 'high',
          items: [
            { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'hello' }] },
            { id: 'a-pending', type: 'agentMessage', text: 'not yet settled' },
          ],
        },
      },
    })

    expect(spies.invalidateThreadHistory).toHaveBeenCalledWith('thr_1')
    expect(context.selectedModels.get('codex:thr_1')).toEqual({
      provider: 'codex',
      model: 'gpt-5-codex',
      reasoningEffort: 'high',
    })
    expect(spies.publishProjection).toHaveBeenCalledWith(
      'codex:thr_1',
      'modelSelection',
      {
        lastUsed: { provider: 'codex', model: 'gpt-5-codex', reasoningEffort: 'high' },
        next: { provider: 'codex', model: 'gpt-5-codex', reasoningEffort: 'high' },
      },
      expect.any(Number),
    )
    expect(follow.turn).toBe(1)
    expect(follow.activeTurnId).toBe('turn-1')
    expect(follow.stepOpen).toBe(true)
    expect(follow.requestId).toBe('req-1')
    expect(pushed.map(item => (item as PushedEventFrame).event.type)).toEqual(['turn/start', 'step/start', 'user/message'])
    expect(spies.emitRemoteEvent).toHaveBeenCalledWith('api-session/status', ['codex:thr_1', true])

    // Duplicate turn/started for the active turn does not reset or emit duplicate turn/start.
    const countAfterStart = pushed.length
    projection.acceptCodexFrame(follow, { method: 'turn/started', params: { turn: { id: 'turn-1' } } })
    expect(pushed.length).toBe(countAfterStart)

    // model/rerouted preserves prior reasoningEffort and emits request/context + modelSelection projection.
    projection.acceptCodexFrame(follow, { method: 'model/rerouted', params: { toModel: 'gpt-5-mini' } })
    expect(context.selectedModels.get('codex:thr_1')).toEqual({
      provider: 'codex',
      model: 'gpt-5-mini',
      reasoningEffort: 'high',
    })
    const rerouteEvent = pushed[pushed.length - 1] as PushedEventFrame
    expect(rerouteEvent.event.type).toBe('request/context')
    expect(rerouteEvent.event.data).toEqual({ provider: 'codex', model: 'gpt-5-mini' })
    expect(spies.publishProjection).toHaveBeenCalledWith(
      'codex:thr_1',
      'modelSelection',
      {
        lastUsed: { provider: 'codex', model: 'gpt-5-mini', reasoningEffort: 'high' },
        next: { provider: 'codex', model: 'gpt-5-mini', reasoningEffort: 'high' },
      },
      rerouteEvent.event.seq,
    )

    // dsh/goalStatus updates goalActive and ignores non-boolean values.
    projection.acceptCodexFrame(follow, { method: 'dsh/goalStatus', params: { goalActive: 'yes' } })
    expect(follow.goalActive).toBeUndefined()
    projection.acceptCodexFrame(follow, { method: 'dsh/goalStatus', params: { goalActive: true } })
    expect(follow.goalActive).toBe(true)
    expect(spies.emitRemoteEvent).toHaveBeenLastCalledWith('api-session/status', ['codex:thr_1', true])

    // Mismatched turn/completed is ignored.
    projection.acceptCodexFrame(follow, { method: 'turn/completed', params: { turn: { id: 'other-turn', status: 'completed' } } })
    expect(follow.activeTurnId).toBe('turn-1')

    // Matching turn/completed settles items, closes step/turn, and deduplicates repeats.
    projection.acceptCodexFrame(follow, {
      method: 'turn/completed',
      params: {
        turn: {
          id: 'turn-1',
          status: 'completed',
          items: [{ id: 'a-final', type: 'agentMessage', text: 'Done!' }],
        },
      },
    })
    expect(follow.activeTurnId).toBeUndefined()
    expect(follow.stepOpen).toBe(false)
    expect(context.pendingRequestIds.has('codex:thr_1')).toBe(false)
    expect(spies.emitRemoteEvent).toHaveBeenCalledWith('api-session/status', ['codex:thr_1', true])
    expect(spies.emitRemoteEvent).toHaveBeenCalledWith('api-session/activity', ['codex:thr_1', expect.any(Number)])
    expect(spies.refreshAndPublishWorkspaces).toHaveBeenCalledWith(true)

    const countAfterComplete = pushed.length
    projection.acceptCodexFrame(follow, { method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } })
    expect(pushed.length).toBe(countAfterComplete)

    // thread/closed and thread/status/changed(notLoaded) clear permission selection.
    projection.acceptCodexFrame(follow, { method: 'thread/closed', params: {} })
    expect(spies.setPermissionSelection).toHaveBeenLastCalledWith('codex:thr_1', undefined)
    spies.setPermissionSelection.mockClear()
    projection.acceptCodexFrame(follow, { method: 'thread/status/changed', params: { status: { type: 'notLoaded' } } })
    expect(spies.setPermissionSelection).toHaveBeenCalledWith('codex:thr_1', undefined)
  })

  it('streams reasoning, plan, and agent deltas in v3 generation and maps turn/plan/updated todos', () => {
    const { projection, follow, pushed } = createLiveFixture({ sessionGeneration: 'v3' })

    projection.acceptCodexFrame(follow, { method: 'turn/started', params: { turn: { id: 'turn-v3' } } })
    projection.acceptCodexFrame(follow, {
      method: 'item/reasoning/summaryPartAdded',
      params: { itemId: 'r1', summaryIndex: 0 },
    })
    projection.acceptCodexFrame(follow, {
      method: 'item/reasoning/summaryTextDelta',
      params: { itemId: 'r1', summaryIndex: 0, delta: 'Thinking...' },
    })
    projection.acceptCodexFrame(follow, {
      method: 'item/reasoning/textDelta',
      params: { itemId: 'r1', contentIndex: 1, delta: 'details' },
    })
    projection.acceptCodexFrame(follow, {
      method: 'item/plan/delta',
      params: { itemId: 'p1', delta: 'Step 1' },
    })
    projection.acceptCodexFrame(follow, {
      method: 'item/agentMessage/delta',
      params: { itemId: 'm1', delta: 'Hello ' },
    })
    projection.acceptCodexFrame(follow, {
      method: 'item/agentMessage/delta',
      params: { itemId: 'm1', delta: 'world' },
    })
    // Missing delta is ignored; missing itemId falls back to assistant:<turn>.
    projection.acceptCodexFrame(follow, { method: 'item/agentMessage/delta', params: { itemId: 'm1' } })
    projection.acceptCodexFrame(follow, { method: 'item/agentMessage/delta', params: { delta: 'fallback' } })

    projection.acceptCodexFrame(follow, {
      method: 'turn/plan/updated',
      params: {
        plan: [
          { step: 'Inspect', status: 'completed' },
          { step: 'Refactor', status: 'inProgress' },
          { step: 'Verify', status: 'queued' },
          { status: 'pending' },
        ],
      },
    })

    projection.acceptCodexFrame(follow, {
      method: 'item/completed',
      params: { item: { id: 'm1', type: 'agentMessage', text: 'Hello world' } },
    })

    const streamFrames = pushed
      .filter((entry): entry is PushedStreamFrame => entry.type === 'assistant-stream')
      .map(entry => entry.frame)
    expect(streamFrames[0]).toMatchObject({ type: 'start', turn: 1, step: 1 })
    expect(streamFrames.some(frame => frame.type === 'chunk'
      && (frame.chunk as Record<string, unknown>).type === 'reasoning-delta'
      && (frame.chunk as Record<string, unknown>).text === 'Thinking...')).toBe(true)
    expect(streamFrames.some(frame => frame.type === 'chunk'
      && (frame.chunk as Record<string, unknown>).type === 'text-delta'
      && (frame.chunk as Record<string, unknown>).text === 'world')).toBe(true)
    expect(streamFrames.some(frame => frame.type === 'end'
      && (frame.outcome as Record<string, unknown>).kind === 'committed')).toBe(true)

    const todoEvent = pushed.find(
      (entry): entry is PushedEventFrame => entry.type === 'event' && entry.event.type === 'todo/write',
    )
    expect(todoEvent?.event.data).toEqual({
      todos: [
        { content: 'Inspect', status: 'completed' },
        { content: 'Refactor', status: 'in_progress' },
        { content: 'Verify', status: 'pending' },
      ],
    })
  })

  it('handles bounded tool outputs, MCP newline separators, and file change patch updates', () => {
    const { projection, follow, pushed } = createLiveFixture({ sessionGeneration: 'v3' })
    projection.acceptCodexFrame(follow, { method: 'turn/started', params: { turn: { id: 'turn-tools' } } })

    // item/started for a tool emits tool/call once.
    projection.acceptCodexFrame(follow, {
      method: 'item/started',
      params: { item: { id: 'cmd-1', type: 'commandExecution', command: 'pnpm test', status: 'inProgress' } },
    })
    const chunkA = 'A'.repeat(100_000)
    const chunkB = 'B'.repeat(50_000)
    projection.acceptCodexFrame(follow, {
      method: 'item/commandExecution/outputDelta',
      params: { itemId: 'cmd-1', delta: chunkA },
    })
    projection.acceptCodexFrame(follow, {
      method: 'item/commandExecution/outputDelta',
      params: { itemId: 'cmd-1', delta: chunkB },
    })

    const boundedOutput = follow.liveToolOutput.get('cmd-1')
    expect(boundedOutput).toBeDefined()
    expect(boundedOutput!.startsWith('… earlier output omitted …\n')).toBe(true)
    expect(boundedOutput!.length).toBe('… earlier output omitted …\n'.length + 128 * 1024)
    expect(boundedOutput!.endsWith(chunkB)).toBe(true)

    const cmdToolCalls = pushed.filter(
      (entry): entry is PushedEventFrame => entry.type === 'event' && entry.event.type === 'tool/call',
    )
    expect(cmdToolCalls).toHaveLength(1)

    const cmdResults = pushed.filter(
      (entry): entry is PushedEventFrame => entry.type === 'event' && entry.event.type === 'tool/result',
    )
    expect(cmdResults).toHaveLength(2)
    expect(cmdResults[0]?.event.surfaceOp).toBe('append')
    expect(cmdResults[1]?.event.surfaceOp).toEqual({
      op: 'replace',
      startSeq: cmdResults[0]!.event.seq,
      endSeq: cmdResults[0]!.event.seq,
    })

    // item/mcpToolCall/progress joins subsequent chunks with '\n' without leading newline on first chunk.
    projection.acceptCodexFrame(follow, {
      method: 'item/mcpToolCall/progress',
      params: { itemId: 'mcp-1', message: 'step one' },
    })
    expect(follow.liveToolOutput.get('mcp-1')).toBe('step one')
    projection.acceptCodexFrame(follow, {
      method: 'item/mcpToolCall/progress',
      params: { itemId: 'mcp-1', message: 'step two' },
    })
    expect(follow.liveToolOutput.get('mcp-1')).toBe('step one\nstep two')

    // item/fileChange/outputDelta and item/fileChange/patchUpdated sanitize changes and replace results.
    projection.acceptCodexFrame(follow, {
      method: 'item/fileChange/outputDelta',
      params: { itemId: 'fc-1', delta: 'applying patch' },
    })
    expect(follow.liveToolOutput.get('fc-1')).toBe('applying patch')
    projection.acceptCodexFrame(follow, {
      method: 'item/fileChange/patchUpdated',
      params: {
        itemId: 'fc-1',
        changes: [
          { path: 'src/a.ts', kind: 'update', diff: 'secret diff body' },
          { path: 'src/b.ts', kind: 'add' },
        ],
      },
    })
    const liveFileChange = follow.liveItems.get('fc-1')
    expect(liveFileChange?.changes).toEqual([
      { path: 'src/a.ts', kind: 'update' },
      { path: 'src/b.ts', kind: 'add' },
    ])
  })

  it('recovers terminal turns on idle/systemError status and emits status when no active turn exists', async () => {
    let resolveRead!: (value: unknown) => void
    const readPromise = new Promise(resolve => {
      resolveRead = resolve
    })
    const { projection, follow, pushed, spies } = createLiveFixture({
      clientRequest: async method => {
        if (method === 'thread/read') return readPromise
        return {}
      },
    })

    // Without an active turn, idle emits api-session/status immediately without calling thread/read.
    projection.acceptCodexFrame(follow, { method: 'thread/status/changed', params: { status: { type: 'idle' } } })
    expect(spies.clientRequest).not.toHaveBeenCalled()
    expect(spies.emitRemoteEvent).toHaveBeenCalledWith('api-session/status', ['codex:thr_1', false])

    // With an active turn, idle + systemError trigger a single deduplicated thread/read recovery.
    projection.acceptCodexFrame(follow, { method: 'turn/started', params: { turn: { id: 'turn-recover' } } })
    projection.acceptCodexFrame(follow, { method: 'thread/status/changed', params: { status: { type: 'idle' } } })
    projection.acceptCodexFrame(follow, { method: 'thread/status/changed', params: { status: { type: 'systemError' } } })
    expect(spies.clientRequest).toHaveBeenCalledTimes(1)
    expect(spies.clientRequest).toHaveBeenCalledWith(
      'thread/read',
      { threadId: 'thr_1', includeTurns: true },
      expect.any(AbortSignal),
    )

    resolveRead({
      thread: {
        id: 'thr_1',
        turns: [{ id: 'turn-recover', status: 'interrupted', items: [] }],
      },
    })

    await vi.waitFor(() => {
      expect(follow.activeTurnId).toBeUndefined()
    })
    const turnEnd = pushed.find(
      (entry): entry is PushedEventFrame => entry.type === 'event' && entry.event.type === 'turn/end',
    )
    expect(turnEnd?.event.data).toMatchObject({ turn: 1, reason: { kind: 'interrupted' } })
  })

  it('registers pending approvals and emits command and file-change approval events', async () => {
    const { projection, context, follow, spies } = createLiveFixture()

    await runScenarios([
      {
        name: 'command approval with command text',
        run: () => {
          projection.acceptCodexFrame(follow, {
            method: 'item/commandExecution/requestApproval',
            params: { requestHandle: 'appr-cmd', command: ['git', 'status'] },
          })
          expect(context.pendingApprovals.get('appr-cmd')).toEqual({
            requestHandle: 'appr-cmd',
            sessionId: 'codex:thr_1',
          })
          expect(spies.emitApproval).toHaveBeenLastCalledWith({
            eventId: 'appr-cmd',
            agentId: 'codex:thr_1',
            request: { toolName: 'CodeX command', reason: 'git status' },
          })
        },
      },
      {
        name: 'file change approval without command text',
        run: () => {
          projection.acceptCodexFrame(follow, {
            method: 'item/fileChange/requestApproval',
            params: { requestHandle: 'appr-file' },
          })
          expect(context.pendingApprovals.get('appr-file')).toEqual({
            requestHandle: 'appr-file',
            sessionId: 'codex:thr_1',
          })
          expect(spies.emitApproval).toHaveBeenLastCalledWith({
            eventId: 'appr-file',
            agentId: 'codex:thr_1',
            request: { toolName: 'CodeX file change' },
          })
        },
      },
      {
        name: 'missing requestHandle is ignored',
        run: () => {
          spies.emitApproval.mockClear()
          projection.acceptCodexFrame(follow, {
            method: 'item/commandExecution/requestApproval',
            params: { command: 'rm -rf /tmp/x' },
          })
          expect(spies.emitApproval).not.toHaveBeenCalled()
        },
      },
    ])
  })
})
