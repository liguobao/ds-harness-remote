import type {
  AcpAvailableCommand,
  AcpContextUsage,
  AgentAcpFrameData,
  AgentAcpStreamClosedData,
} from '@ds-harness-remote/protocol'
import { acpImageLimits } from './image-content.js'
import {
  normalizeVirtualHistoryTurnWindow,
  utf8JsonByteLength,
  VirtualHistoryResponseTooLargeError,
  type VirtualHistoryTurnWindow,
} from '../virtual-history-pagination.js'
import { commandTitleArguments, sanitizeAcpMessageId } from './history-events.js'
import { piToolResult } from './pi-tool-result.js'
import type { AcpCatalogBackend, AcpModelSelection } from './virtual-catalog.js'
import { acpBackendLabel } from './virtual-catalog.js'
import type {
  AcpClientLike,
  AcpSessionState,
  AcpTodoItem,
  FollowState,
  JsonRecord,
  NativeEvent,
  PendingApproval,
  PiTurnOutcome,
} from './virtual-contract.js'
import {
  AsyncValueQueue,
  extractSessionId,
  extractText,
  isRecord,
  isSurfaceEvent,
  optionalPositiveInteger,
  piPromptOutcome,
  piStreamOutcome,
  record,
  string,
  summarizeQuestions,
} from './virtual-contract.js'

/** Collaborates with one AcpVirtualHarness; never creates a second session or connection state. */
export interface AcpLiveProjectionContext {
  readonly lookupSession: (sessionId: string) => AcpSessionState | undefined
  readonly sessions: Map<string, AcpSessionState>
  readonly hydrateSession: (session: AcpSessionState) => Promise<void>
  readonly historyPage: (session: AcpSessionState, options?: {
    beforeSeq?: number
    throughSeq?: number
    limit?: number
    turnWindow?: VirtualHistoryTurnWindow
    hardMaxBytes?: number
    extraEnvelopeBytes?: number
  }) => { assistantStream: { revision: number; }; activeTurnId?: string | undefined; header: { version: number; id: string; createdAt: number; cwd: string; isSeeded: boolean; }; cursor: number; nextTurn: number; records: { type: "event"; event: NativeEvent; }[]; hasMore: boolean; }
  readonly follows: Set<FollowState>
  readonly backend: AcpCatalogBackend
  readonly modelSelectionProjection: (sessionId: string) => { lastUsed: AcpModelSelection; next: AcpModelSelection; }
  readonly client: AcpClientLike
  readonly emitRemoteEvent: (event: string, args: unknown[]) => void
  readonly selectedModels: Map<string, AcpModelSelection>
  readonly publishProjection: (sessionId: string, key: string, value: unknown, seq?: number) => void
  readonly nextProjectionSeq: (sessionId?: string) => number
  readonly refreshSessionTitle: (session: AcpSessionState) => Promise<void>
  readonly applySessionTitle: (session: AcpSessionState, title: string) => void
  readonly publishWorkspaceBaseline: () => void
  readonly pendingApprovals: Map<string, PendingApproval>
  readonly emitApproval: (input: { eventId: string; agentId: string; request: JsonRecord; }) => void
  readonly modelSelection: (sessionId: string) => AcpModelSelection
  readonly permissionsProjection: (sessionId: string) => unknown
  readonly rememberOpenedSession?: (sessionId: string) => void
  readonly syncSessionCache?: (session: AcpSessionState, appendedEvent?: { type: 'event'; event: NativeEvent }) => void
}

export class AcpLiveProjection {
  constructor(private readonly context: AcpLiveProjectionContext) {}

  private findFollow(sessionId: string): FollowState | undefined {
    for (const follow of this.context.follows) {
      if (follow.sessionId === sessionId) return follow
    }
    return undefined
  }

  private createFollowState(
    session: AcpSessionState,
    queue: AsyncValueQueue,
    hasConsumer: boolean,
    stepOpen: boolean,
  ): FollowState {
    const turn = Math.max(0, ...session.events.map(({ event }) => {
      const data = record(event.data)
      return typeof data.turn === 'number' ? data.turn : 0
    }))
    let step = 1
    let advanceStep = false
    if (stepOpen) {
      for (const { event } of session.events) {
        const data = record(event.data)
        if (data.turn !== turn) continue
        if (typeof data.step === 'number') step = data.step
        if (event.type === 'step/start') advanceStep = false
        if (event.type === 'assistant/message' || event.type === 'tool/call' || event.type === 'tool/result') advanceStep = true
      }
    }
    return {
      sessionId: session.sessionId,
      acpSessionId: session.acpSessionId,
      queue,
      hasConsumer,
      nextSeq: session.events.length === 0 ? 0 : Math.max(...session.events.map(entry => entry.event.seq)) + 1,
      turn,
      step,
      advanceStep,
      stepOpen,
      streamActive: false,
      assistantStreamRevision: 0,
      accumulatedText: '',
      accumulatedReasoning: '',
      activeToolCalls: new Set(),
      piToolOutputs: new Map(),
      piToolCalls: new Map(),
    }
  }

  private buildSnapshotProjections(session: AcpSessionState) {
    return {
      asOfSeq: session.projectionSeq ?? -1,
      values: {
        title: session.title ?? acpBackendLabel(this.context.backend),
        sessionListMetadata: { blank: session.blank && session.events.length === 0, lastPromptAt: null },
        modelSelection: this.context.modelSelectionProjection(session.sessionId),
        permissions: this.context.permissionsProjection(session.sessionId),
        imageLimits: acpImageLimits(this.context.backend),
        ...(session.agentPreset !== undefined ? { agentPreset: session.agentPreset } : {}),
        ...(session.todos !== undefined ? { todos: session.todos } : {}),
        ...(session.contextUsage !== undefined ? { contextPressure: contextPressureProjection(session.contextUsage) } : {}),
      },
    }
  }

  private buildActiveAssistantStream(follow: FollowState, copyStream: boolean) {
    const attempt = follow.assistantAttempt
    if (attempt === undefined) return undefined
    return {
      revision: follow.assistantStreamRevision,
      activeAttempt: {
        attemptId: attempt.attemptId,
        startedAfterSeq: attempt.startedAfterSeq,
        turn: follow.turn,
        step: follow.step,
        nextIndex: attempt.nextIndex,
        stream: copyStream ? [...attempt.stream] : attempt.stream,
      },
    }
  }

  private snapshotFrame(
    session: AcpSessionState,
    history: ReturnType<AcpLiveProjectionContext['historyPage']>,
    follow: FollowState,
  ) {
    const assistantStream = this.buildActiveAssistantStream(follow, true)
      ?? { revision: follow.assistantStreamRevision }
    return {
      type: 'snapshot',
      header: history.header,
      cursor: history.cursor,
      records: history.records,
      hasMore: history.hasMore,
      projections: this.buildSnapshotProjections(session),
      assistantStream,
    }
  }

  private handleRemoteStreamClosed(
    session: AcpSessionState,
    follow: FollowState,
    reason: AgentAcpStreamClosedData['reason'],
  ): void {
    if (follow.closed) return
    session.running = false
    this.context.emitRemoteEvent('api-session/status', [session.sessionId, false])
    this.closeFollowAfterRemoteStreamClosed(follow, piStreamOutcome(reason), true)
  }

  async sessionFollow(request: JsonRecord, signal: AbortSignal): Promise<AsyncIterable<unknown>> {
    const requestedId = extractSessionId(request)
    const session = this.context.lookupSession(requestedId)
    if (session === undefined) throw new Error('The Session was not found.')
    const sessionId = session.sessionId
    await this.context.hydrateSession(session)
    this.context.rememberOpenedSession?.(sessionId)
    const existing = this.findFollow(sessionId)
    const existingAssistantStream = existing === undefined
      ? undefined
      : this.buildActiveAssistantStream(existing, false)
    const projectionsOverhead = utf8JsonByteLength({
      type: 'snapshot',
      projections: this.buildSnapshotProjections(session),
      ...(existingAssistantStream === undefined ? {} : { assistantStream: existingAssistantStream }),
    }) + 32
    let history: ReturnType<AcpLiveProjectionContext['historyPage']>
    try {
      history = this.context.historyPage(session, {
        limit: optionalPositiveInteger(request.maxMessages) ?? optionalPositiveInteger(request.limit),
        turnWindow: normalizeVirtualHistoryTurnWindow(request.turnWindow),
        extraEnvelopeBytes: projectionsOverhead,
      })
    } catch (error) {
      if (error instanceof VirtualHistoryResponseTooLargeError) {
        throw Object.assign(new Error(error.message), {
          isDSHRemoteError: true as const,
          code: 'response-too-large',
          retryable: false as const,
          details: { actualBytes: error.actualBytes, maxBytes: error.maxBytes },
        })
      }
      throw error
    }
    const queue = new AsyncValueQueue(signal)
    if (existing !== undefined) {
      const priorQueue = existing.queue
      existing.queue = queue
      existing.hasConsumer = true
      priorQueue.close()
      queue.push(this.snapshotFrame(session, history, existing))
      return queue.iterate(() => {
        if (existing.queue === queue) {
          existing.closed = true
          this.context.follows.delete(existing)
          void existing.close?.().catch(() => undefined)
        }
      })
    }
    const follow = this.createFollowState(session, queue, true, session.running)
    this.context.follows.add(follow)
    queue.push(this.snapshotFrame(session, history, follow))
    try {
      const stream = await this.context.client.openStream(
        session.acpSessionId,
        frame => this.acceptAcpFrame(follow, frame),
        closed => this.handleRemoteStreamClosed(session, follow, closed.reason),
        signal,
      )
      if (follow.closed || !this.context.follows.has(follow)) {
        await stream.close().catch(() => undefined)
      } else {
        follow.close = () => stream.close()
      }
    } catch (error) {
      this.context.follows.delete(follow)
      follow.closed = true
      follow.queue.close()
      throw error
    }
    return queue.iterate(() => {
      if (follow.queue === queue) {
        follow.closed = true
        this.context.follows.delete(follow)
        void follow.close?.().catch(() => undefined)
      }
    })
  }

  async ensureFollow(session: AcpSessionState): Promise<void> {
    if (this.findFollow(session.sessionId) !== undefined) return
    // Native UI opens session/follow; prompts before follow still work via Host stream open on demand.
    const controller = new AbortController()
    const queue = new AsyncValueQueue(controller.signal)
    const follow = this.createFollowState(session, queue, false, false)
    this.context.follows.add(follow)
    try {
      const stream = await this.context.client.openStream(
        session.acpSessionId,
        frame => this.acceptAcpFrame(follow, frame),
        closed => this.handleRemoteStreamClosed(session, follow, closed.reason),
      )
      if (follow.closed || !this.context.follows.has(follow)) {
        await stream.close().catch(() => undefined)
        return
      }
      follow.close = async () => {
        controller.abort()
        await stream.close()
      }
    } catch (error) {
      this.context.follows.delete(follow)
      follow.closed = true
      follow.queue.close()
      throw error
    }
  }

  acceptAcpFrame(follow: FollowState, frame: AgentAcpFrameData): void {
    const method = frame.frame.method
    const params = record(frame.frame.params)
    if (method === 'session/update') {
      this.acceptSessionUpdate(follow, params)
      return
    }
    if (follow.closed) return
    if (method === 'session/request_permission' || method === 'cursor/ask_question' || method === 'cursor/create_plan') {
      this.acceptApproval(follow, params, method)
    }
  }

  acceptSessionUpdate(follow: FollowState, params: JsonRecord): void {
    const update = isRecord(params.update) ? params.update : params
    const kind = string(update.sessionUpdate) ?? string(update.type)
    if (kind === undefined) return
    const session = this.context.sessions.get(follow.sessionId)
    if (this.handleSessionMetadataUpdate(kind, follow, session, params, update)) return
    if (follow.closed) return
    this.handleLiveSessionUpdate(kind, follow, session, update)
  }

  private handleSessionMetadataUpdate(
    kind: string,
    follow: FollowState,
    session: AcpSessionState | undefined,
    params: JsonRecord,
    update: JsonRecord,
  ): boolean {
    switch (kind) {
      case 'session_info_update':
        this.handleSessionInfoUpdate(follow, session, params, update)
        return true
      case 'available_commands_update':
        this.handleAvailableCommandsUpdate(session, update)
        return true
      case 'current_mode_update':
        this.handleCurrentModeUpdate(follow, session, update)
        return true
      case 'usage_update':
        this.handleUsageUpdate(follow, session, update)
        return true
      case 'cursor/update_todos':
      case 'plan':
        this.handleTodosUpdate(follow, session, update)
        return true
      default:
        return false
    }
  }

  private handleLiveSessionUpdate(
    kind: string,
    follow: FollowState,
    session: AcpSessionState | undefined,
    update: JsonRecord,
  ): void {
    switch (kind) {
      case 'model_selection':
        this.handleModelSelectionUpdate(follow, update)
        return
      case 'agent_message_chunk':
      case 'agent_message':
        this.handleAgentMessageUpdate(follow, kind, update)
        return
      case 'tool_call':
      case 'tool_call_update':
        this.handleToolCallUpdate(follow, session, kind, update)
        return
      case 'agent_thought_chunk':
      case 'agent_thought':
        this.handleAgentThoughtUpdate(follow, update)
        return
      case 'prompt_completed':
      case 'prompt_failed':
        this.handlePromptCompletionUpdate(follow, session, kind, update)
        return
      default:
        return
    }
  }

  private handleSessionInfoUpdate(
    follow: FollowState,
    session: AcpSessionState | undefined,
    params: JsonRecord,
    update: JsonRecord,
  ): void {
    if (session && params.sessionId === follow.acpSessionId && typeof update.title === 'string') {
      this.context.applySessionTitle(session, update.title)
    }
  }

  private handleAvailableCommandsUpdate(session: AcpSessionState | undefined, update: JsonRecord): void {
    if (session === undefined) return
    const commands = normalizeAvailableCommands(update.availableCommands ?? update.commands)
    if (commands === undefined) return
    session.availableCommands = commands
    session.updatedAt = Date.now()
  }

  private handleCurrentModeUpdate(
    follow: FollowState,
    session: AcpSessionState | undefined,
    update: JsonRecord,
  ): void {
    if (session === undefined) return
    const modeId = string(update.currentModeId) ?? string(update.modeId) ?? string(update.mode)
    if (modeId === undefined || modeId.length === 0) return
    session.agentPreset = modeId
    if (session.modes !== undefined) {
      session.modes = { ...session.modes, currentModeId: modeId }
    }
    session.updatedAt = Date.now()
    this.context.publishProjection(
      follow.sessionId,
      'agentPreset',
      modeId,
      this.context.nextProjectionSeq(follow.sessionId),
    )
  }

  private handleUsageUpdate(
    follow: FollowState,
    session: AcpSessionState | undefined,
    update: JsonRecord,
  ): void {
    if (session === undefined) return
    const usage = normalizeContextUsage(update)
    if (usage === undefined) return
    session.contextUsage = usage
    session.updatedAt = Date.now()
    this.context.publishProjection(
      follow.sessionId,
      'contextPressure',
      contextPressureProjection(usage),
      this.context.nextProjectionSeq(follow.sessionId),
    )
  }

  private handleTodosUpdate(
    follow: FollowState,
    session: AcpSessionState | undefined,
    update: JsonRecord,
  ): void {
    if (session === undefined) return
    const todos = normalizeAcpTodos(update.todos ?? update.entries ?? update.items)
    if (todos === undefined) return
    session.todos = todos
    session.updatedAt = Date.now()
    this.context.publishProjection(
      follow.sessionId,
      'todos',
      todos,
      this.context.nextProjectionSeq(follow.sessionId),
    )
  }

  private handleModelSelectionUpdate(follow: FollowState, update: JsonRecord): void {
    if (!isRecord(update.selected)) return
    if (update.selected.provider !== this.context.backend || typeof update.selected.model !== 'string') return
    this.context.selectedModels.set(follow.sessionId, update.selected as unknown as AcpModelSelection)
    this.context.publishProjection(
      follow.sessionId,
      'modelSelection',
      this.context.modelSelectionProjection(follow.sessionId),
      this.context.nextProjectionSeq(follow.sessionId),
    )
  }

  private handleAgentMessageUpdate(
    follow: FollowState,
    kind: 'agent_message_chunk' | 'agent_message',
    update: JsonRecord,
  ): void {
    const text = extractText(update)
    if (text === undefined || text.length === 0) return
    this.prepareMessage(follow, update)
    if (kind === 'agent_message' && follow.accumulatedText && text.startsWith(follow.accumulatedText)) {
      const suffix = text.slice(follow.accumulatedText.length)
      if (suffix) this.appendAssistantDelta(follow, suffix)
      return
    }
    this.appendAssistantDelta(follow, text)
  }

  private handleAgentThoughtUpdate(follow: FollowState, update: JsonRecord): void {
    const text = extractText(update)
    if (text === undefined || text.length === 0) return
    this.prepareMessage(follow, update)
    this.appendReasoningDelta(follow, text)
  }

  private handleToolCallUpdate(
    follow: FollowState,
    session: AcpSessionState | undefined,
    kind: 'tool_call' | 'tool_call_update',
    update: JsonRecord,
  ): void {
    const toolName = string(update.title) ?? string(update.toolName) ?? string(update.name) ?? 'tool'
    const status = string(update.status)
    const callId = string(update.toolCallId) ?? string(update.callId) ?? toolName
    const terminal = status === 'completed' || status === 'failed'
    const termDelta = record(record(update._meta).terminal_output).data
    bufferToolTerminalOutput(follow, callId, termDelta)
    if (this.context.backend === 'pi') {
      this.handlePiToolCallUpdate(follow, session, callId, toolName, status, terminal, update)
      return
    }
    this.handleStandardToolCallUpdate(follow, session, kind, callId, toolName, status, terminal, update)
  }

  private handlePiToolCallUpdate(
    follow: FollowState,
    session: AcpSessionState | undefined,
    callId: string,
    toolName: string,
    status: string | undefined,
    terminal: boolean,
    update: JsonRecord,
  ): void {
    const call = upsertTrackedToolCall(follow, callId, toolName, update, false)
    // Pi streams partial arguments while pending, then confirms final input
    // at execution start. Do not freeze a partial/empty call in the transcript.
    if (!terminal && status !== 'in_progress') return
    if (!follow.activeToolCalls.has(callId)) {
      this.emitToolCallStart(follow, callId, call, update, status)
      follow.activeToolCalls.add(callId)
    }
    if (terminal) {
      const output = piToolResult(update)
      const buffered = follow.piToolOutputs.get(callId)
      const content = buffered
        ? [{
            type: 'text',
            text: buffered.overflow
              ? '[Pi tool output exceeds the live preview limit; reload history to read the bounded persisted result.]'
              : buffered.text,
          }]
        : output.content
      this.emitToolCallResult(follow, callId, content, output.isError)
    }
    if (session !== undefined) session.updatedAt = Date.now()
  }

  private handleStandardToolCallUpdate(
    follow: FollowState,
    session: AcpSessionState | undefined,
    kind: 'tool_call' | 'tool_call_update',
    callId: string,
    toolName: string,
    status: string | undefined,
    terminal: boolean,
    update: JsonRecord,
  ): void {
    const call = upsertTrackedToolCall(follow, callId, toolName, update, true)
    if (!follow.activeToolCalls.has(callId)) {
      if (!terminal && kind === 'tool_call_update' && status !== 'in_progress' && status !== 'pending') {
        if (session !== undefined) session.updatedAt = Date.now()
        return
      }
      this.emitToolCallStart(follow, callId, call, update, status)
      if (!terminal) follow.activeToolCalls.add(callId)
    } else if (!terminal) {
      if (session !== undefined) session.updatedAt = Date.now()
      return
    }
    if (terminal) {
      const output = piToolResult(update)
      const content = resolveStandardToolResultContent(output.content, follow.piToolOutputs.get(callId), update.rawOutput)
      this.emitToolCallResult(follow, callId, content, output.isError)
    }
    if (session !== undefined) session.updatedAt = Date.now()
  }

  private emitToolCallStart(
    follow: FollowState,
    callId: string,
    call: { name: string; input?: unknown; titleArguments?: string },
    update: JsonRecord,
    status: string | undefined,
  ): void {
    this.ensureStep(follow, false)
    this.finishAssistant(follow)
    follow.advanceStep = true
    this.pushEvent(follow, 'tool/call', {
      turn: follow.turn,
      step: follow.step,
      callId,
      toolCallId: callId,
      name: call.name,
      toolName: call.name,
      arguments: toolCallArguments(call, update),
      status: status === 'completed' ? 'finished' : status === 'failed' ? 'failed' : 'running',
    })
  }

  private emitToolCallResult(
    follow: FollowState,
    callId: string,
    content: unknown[],
    isError: boolean,
  ): void {
    this.pushEvent(follow, 'tool/result', {
      turn: follow.turn,
      step: follow.step,
      message: {
        id: `${callId}:result`,
        role: 'user',
        content: [{
          type: 'tool-result',
          toolCallId: callId,
          content,
          ...(isError ? { isError: true } : {}),
        }],
        source: { kind: 'tool', callId },
      },
    })
    follow.piToolOutputs.delete(callId)
    follow.piToolCalls.delete(callId)
    follow.activeToolCalls.delete(callId)
  }

  private replayCatchUpUpdates(follow: FollowState, catchUp: unknown): void {
    if (!Array.isArray(catchUp)) return
    for (const item of catchUp) {
      if (!isRecord(item) || item.method !== 'session/update') continue
      const catchUpParams = isRecord(item.params) ? item.params : {}
      this.acceptSessionUpdate(follow, catchUpParams)
    }
  }

  private handlePromptCompletionUpdate(
    follow: FollowState,
    session: AcpSessionState | undefined,
    kind: 'prompt_completed' | 'prompt_failed',
    update: JsonRecord,
  ): void {
    if (!follow.stepOpen && !follow.streamActive) {
      this.replayCatchUpUpdates(follow, update.catchUp)
    }
    const usage = normalizeAcpUsage(update.usage)
    if (session !== undefined) {
      session.running = false
      session.updatedAt = Date.now()
      this.context.emitRemoteEvent('api-session/status', [follow.sessionId, false])
      this.context.publishWorkspaceBaseline()
      if (kind === 'prompt_completed') void this.context.refreshSessionTitle(session)
    }
    this.closeFollowAfterRemoteStreamClosed(follow, piPromptOutcome(kind, update), false, usage)
  }

  acceptApproval(follow: FollowState, params: JsonRecord, method: string): void {
    const requestHandle = string(params.requestHandle)
    if (requestHandle === undefined) return
    // Only the Host can auto-approve. A forwarded request needs a real
    // decision even if a prior snapshot showed full access.
    this.context.pendingApprovals.set(requestHandle, { requestHandle, sessionId: follow.sessionId })
    const toolName = method === 'cursor/create_plan'
      ? (string(params.name) ?? 'plan')
      : method === 'cursor/ask_question'
        ? (string(params.title) ?? 'question')
        : (string(params.toolName) ?? string(record(params.toolCall).title) ?? 'permission')
    const reason = method === 'cursor/create_plan'
      ? string(params.overview) ?? string(params.plan)
      : method === 'cursor/ask_question'
        ? summarizeQuestions(params)
        : string(params.reason) ?? string(record(record(params.toolCall).rawInput).message)
    this.context.emitApproval({
      eventId: requestHandle,
      agentId: follow.sessionId,
      request: {
        toolName,
        method,
        ...(reason === undefined ? {} : { reason }),
        ...(method === 'cursor/ask_question' && Array.isArray(params.questions)
          ? { questions: params.questions, ...(typeof params.title === 'string' ? { title: params.title } : {}) }
          : {}),
        ...(method === 'cursor/create_plan'
          ? {
              ...(typeof params.name === 'string' ? { name: params.name } : {}),
              ...(typeof params.overview === 'string' ? { overview: params.overview } : {}),
              ...(typeof params.plan === 'string' ? { plan: params.plan } : {}),
            }
          : {}),
      },
    })
  }

  pushAssistantChunk(follow: FollowState, chunk: JsonRecord): void {
    let attempt = follow.assistantAttempt
    if (attempt === undefined) {
      attempt = {
        attemptId: this.context.backend === 'pi' ? `pi-attempt:${follow.sessionId}:${follow.turn}:${follow.step}:${follow.nextSeq}`
          : `cursor-attempt:${follow.turn}:${follow.nextSeq}`,
        startedAfterSeq: follow.nextSeq - 1,
        nextIndex: 0,
        stream: [],
      }
      follow.assistantAttempt = attempt
      follow.assistantStreamRevision += 1
      follow.queue.push({
        type: 'assistant-stream',
        frame: {
          type: 'start',
          attemptId: attempt.attemptId,
          revision: follow.assistantStreamRevision,
          startedAfterSeq: attempt.startedAfterSeq,
          turn: follow.turn,
          step: follow.step,
        },
      })
    }
    const time = Date.now()
    const index = attempt.nextIndex++
    // Durable streams use AssistantStreamRecord, unlike the timed chunks in
    // the live feed. Without this discriminator the native reader treats a
    // raw chunk as a packed run and throws while settling the conversation.
    attempt.stream.push({ type: 'chunk', time, chunk })
    follow.assistantStreamRevision += 1
    follow.queue.push({
      type: 'assistant-stream',
      frame: {
        type: 'chunk',
        attemptId: attempt.attemptId,
        revision: follow.assistantStreamRevision,
        index,
        time,
        chunk,
      },
    })
  }

  endAssistantAttempt(
    follow: FollowState,
    outcome: { kind: 'abandoned' } | { kind: 'committed'; eventType: 'assistant/message'; seq: number },
  ): void {
    const attempt = follow.assistantAttempt
    if (attempt === undefined) return
    follow.assistantAttempt = undefined
    follow.assistantStreamRevision += 1
    follow.queue.push({
      type: 'assistant-stream',
      frame: {
        type: 'end',
        attemptId: attempt.attemptId,
        revision: follow.assistantStreamRevision,
        index: attempt.nextIndex,
        outcome,
      },
    })
  }

  appendAssistantDelta(follow: FollowState, delta: string): void {
    this.ensureStep(follow, true)
    if (follow.blockIndex === undefined) {
      follow.blockIndex = (follow.reasoningBlockIndex ?? -1) + 1
      follow.streamActive = true
      this.pushAssistantChunk(follow, { type: 'block-start', index: follow.blockIndex, blockType: 'text' })
    }
    follow.accumulatedText += delta
    this.pushAssistantChunk(follow, { type: 'text-delta', index: follow.blockIndex, text: delta })
  }

  appendReasoningDelta(follow: FollowState, delta: string): void {
    this.ensureStep(follow, true)
    follow.accumulatedReasoning = (follow.accumulatedReasoning ?? '') + delta
    if (follow.reasoningBlockIndex === undefined) {
      follow.reasoningBlockIndex = (follow.blockIndex ?? -1) + 1
      follow.streamActive = true
      this.pushAssistantChunk(follow, { type: 'block-start', index: follow.reasoningBlockIndex, blockType: 'reasoning' })
    }
    this.pushAssistantChunk(follow, { type: 'reasoning-delta', index: follow.reasoningBlockIndex, text: delta })
  }

  private prepareMessage(follow: FollowState, update: JsonRecord): void {
    const id = sanitizeAcpMessageId(update.messageId)
    if (id === undefined) return
    if (follow.messageId !== undefined && id !== follow.messageId && follow.streamActive) {
      this.finishAssistant(follow)
      follow.advanceStep = true
    }
    follow.messageId = id
  }

  /** Parallel tools share the previous step until the next model output. */
  private ensureStep(follow: FollowState, modelOutput: boolean): void {
    if (!follow.stepOpen) {
      follow.turn++
      follow.step = 1
      follow.stepOpen = true
      this.pushEvent(follow, 'turn/start', { turn: follow.turn })
      this.pushEvent(follow, 'step/start', { turn: follow.turn, step: 1 })
    } else if (modelOutput && follow.advanceStep) {
      this.pushEvent(follow, 'step/end', { turn: follow.turn, step: follow.step })
      follow.step += 1
      this.pushEvent(follow, 'step/start', { turn: follow.turn, step: follow.step })
    }
    if (modelOutput) follow.advanceStep = false
  }

  private finishReason(outcome: PiTurnOutcome): JsonRecord {
    if (outcome.kind === 'error') return { kind: 'error', failure: outcome.error }
    if (outcome.kind === 'aborted') {
      return {
        kind: 'aborted',
        failure: { code: 'ABORTED', message: `${acpBackendLabel(this.context.backend)} reply interrupted.` },
      }
    }
    return { kind: outcome.kind === 'max-tokens' ? 'max-tokens' : 'stop' }
  }

  finishAssistant(
    follow: FollowState,
    outcome: PiTurnOutcome = { kind: 'completed' },
    usage?: AcpMessageUsage,
  ): void {
    if (!follow.streamActive) return
    const isPi = this.context.backend === 'pi'
    const step = follow.step
    const reasoningText = follow.accumulatedReasoning ?? ''
    const blocks = [
      { index: follow.reasoningBlockIndex, type: 'reasoning', text: reasoningText },
      { index: follow.blockIndex, type: 'text', text: follow.accumulatedText },
    ].filter((block): block is { index: number; type: string; text: string } => block.index !== undefined)
      .sort((a, b) => a.index - b.index)
    for (const { index, type, text } of blocks) {
      this.pushAssistantChunk(follow, { type: 'block-end', index, block: { type, text } })
    }
    this.pushAssistantChunk(follow, { type: 'finish', reason: this.finishReason(outcome) })
    const selection = this.context.modelSelection(follow.sessionId)
    const seq = this.pushEvent(follow, 'assistant/message', {
      turn: follow.turn,
      step,
      ...(follow.messageId === undefined ? {} : { acpMessageId: follow.messageId }),
      message: {
        id: isPi || step > 1 ? `${follow.sessionId}:${follow.turn}:${step}` : `${follow.sessionId}:${follow.turn}`,
        role: 'assistant',
        content: blocks.map(({ type, text }) => ({ type, text })),
        source: { kind: 'model', provider: selection.provider, model: selection.model },
        ...(usage !== undefined ? { usage } : {}),
      },
      ...(usage !== undefined ? { usage } : {}),
      stream: follow.assistantAttempt?.stream ?? [],
    })
    this.endAssistantAttempt(follow, { kind: 'committed', eventType: 'assistant/message', seq })
    follow.streamActive = false
    follow.blockIndex = undefined
    follow.reasoningBlockIndex = undefined
    follow.accumulatedText = ''
    follow.accumulatedReasoning = ''
    follow.messageId = undefined
  }

  closeFollowAfterRemoteStreamClosed(
    follow: FollowState,
    outcome: PiTurnOutcome = { kind: 'completed' },
    remoteClosed = false,
    usage?: AcpMessageUsage,
  ): void {
    if (follow.closed) return
    const session = this.context.sessions.get(follow.sessionId)
    if (session !== undefined) session.running = false
    const step = follow.step
    this.finishAssistant(follow, outcome, usage)
    if (follow.stepOpen) {
      this.pushEvent(follow, 'step/end', { turn: follow.turn, step })
      this.pushEvent(follow, 'turn/end', {
        turn: follow.turn,
        reason: outcome,
        ...(usage !== undefined ? { usage } : {}),
      })
    }
    follow.stepOpen = false
    follow.step = 1
    follow.advanceStep = false
    follow.piToolOutputs.clear()
    follow.piToolCalls.clear()
    follow.activeToolCalls.clear()
    if (session !== undefined) this.context.syncSessionCache?.(session)
    if (remoteClosed || !follow.hasConsumer) {
      follow.closed = true
      this.context.follows.delete(follow)
      follow.queue.close()
      void follow.close?.().catch(() => undefined)
    }
  }

  pushEvent(follow: FollowState, type: string, data: unknown): number {
    const session = this.context.sessions.get(follow.sessionId)
    const lastSessionSeq = session?.events.at(-1)?.event.seq ?? -1
    const seq = Math.max(follow.nextSeq, lastSessionSeq + 1)
    follow.nextSeq = seq + 1
    const event: NativeEvent = {
      type,
      seq,
      time: Date.now(),
      data,
      ...(isSurfaceEvent(type) ? { surfaceOp: 'append' as const } : {}),
    }
    if (session !== undefined) {
      const entry: { type: 'event'; event: NativeEvent } = { type: 'event', event }
      session.events.push(entry)
      this.context.syncSessionCache?.(session, entry)
    }
    for (const f of this.context.follows) {
      if (f.sessionId === follow.sessionId) {
        f.queue.push({ type: 'event', event })
        f.nextSeq = Math.max(f.nextSeq, seq + 1)
      }
    }
    return seq
  }
}

export interface AcpMessageUsage {
  totalTokens?: number
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

const MAX_LIVE_TOOL_OUTPUT_CHARS = 1_048_576

function bufferToolTerminalOutput(follow: FollowState, callId: string, termDelta: unknown): void {
  if (typeof termDelta !== 'string') return
  const buffered = follow.piToolOutputs.get(callId) ?? { text: '', overflow: false }
  if (!buffered.overflow) {
    if (buffered.text.length + termDelta.length > MAX_LIVE_TOOL_OUTPUT_CHARS) {
      buffered.text = ''
      buffered.overflow = true
    } else {
      buffered.text += termDelta
    }
  }
  follow.piToolOutputs.set(callId, buffered)
}

function upsertTrackedToolCall(
  follow: FollowState,
  callId: string,
  toolName: string,
  update: JsonRecord,
  allowParameters: boolean,
): { name: string; input?: unknown; titleArguments?: string } {
  const call = follow.piToolCalls.get(callId) ?? { name: toolName }
  if (typeof update.title === 'string') call.name = update.title
  if (allowParameters && update.parameters !== undefined) call.input = update.parameters
  else if (update.rawInput != null) call.input = update.rawInput
  // Later updates (terminal output/exit) carry no title; remember the command.
  const titleArguments = commandTitleArguments(update)
  if (titleArguments !== '') call.titleArguments = titleArguments
  follow.piToolCalls.set(callId, call)
  return call
}

function resolveStandardToolResultContent(
  outputContent: unknown[],
  buffered: { text: string; overflow: boolean } | undefined,
  rawOutput: unknown,
): unknown[] {
  if (outputContent.length > 0) return outputContent
  if (buffered !== undefined) {
    return [{
      type: 'text' as const,
      text: buffered.overflow
        ? '[Tool output exceeds the live preview limit; reload history to read the bounded persisted result.]'
        : buffered.text,
    }]
  }
  if (typeof rawOutput === 'string' && rawOutput.length > 0) {
    return [{ type: 'text' as const, text: rawOutput }]
  }
  if (rawOutput !== undefined && rawOutput !== null) {
    return [{ type: 'text' as const, text: JSON.stringify(rawOutput) }]
  }
  return []
}

/** Raw model arguments for a projected `tool/call`; never a fabricated `{}`. */
function toolCallArguments(call: { input?: unknown; titleArguments?: string }, update: JsonRecord): string {
  if (typeof call.input === 'string') return call.input
  if (isRecord(call.input)) return JSON.stringify(call.input)
  return call.titleArguments ?? commandTitleArguments(update)
}

function normalizeAcpUsage(value: unknown): AcpMessageUsage | undefined {
  if (!isRecord(value)) return undefined
  const totalTokens = nonNegativeNumber(value.totalTokens)
  const inputTokens = nonNegativeNumber(value.inputTokens)
  const outputTokens = nonNegativeNumber(value.outputTokens)
  const cacheReadTokens = nonNegativeNumber(value.cacheReadTokens ?? value.cachedReadTokens)
  const cacheWriteTokens = nonNegativeNumber(value.cacheWriteTokens ?? value.cachedWriteTokens)
  const reasoningTokens = nonNegativeNumber(value.reasoningTokens ?? value.thoughtTokens)
  if (
    totalTokens === undefined
    && inputTokens === undefined
    && outputTokens === undefined
    && cacheReadTokens === undefined
    && cacheWriteTokens === undefined
    && reasoningTokens === undefined
  ) {
    return undefined
  }
  const computedTotal = totalTokens ?? (
    (inputTokens ?? 0) + (outputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0) + (reasoningTokens ?? 0)
  )
  return {
    totalTokens: computedTotal,
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  }
}

function normalizeContextUsage(value: JsonRecord): AcpContextUsage | undefined {
  const used = nonNegativeNumber(value.used)
  const size = nonNegativeNumber(value.size)
  if (used === undefined && size === undefined) return undefined
  return {
    used: used ?? 0,
    size: size ?? 0,
  }
}

export function contextPressureProjection(usage: AcpContextUsage): JsonRecord {
  const ratio = usage.size > 0 ? Math.min(1, Math.max(0, usage.used / usage.size)) : 0
  return {
    used: usage.used,
    size: usage.size,
    ratio,
  }
}

function normalizeAvailableCommands(value: unknown): AcpAvailableCommand[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items: AcpAvailableCommand[] = []
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.name !== 'string' || entry.name.trim().length === 0) continue
    const input = isRecord(entry.input) && typeof entry.input.hint === 'string'
      ? { hint: entry.input.hint }
      : undefined
    items.push({
      name: entry.name.trim(),
      ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
      ...(input !== undefined ? { input } : {}),
    })
  }
  return items
}

export function normalizeAcpTodos(value: unknown): AcpTodoItem[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items: AcpTodoItem[] = []
  for (const entry of value) {
    if (!isRecord(entry)) continue
    const content = string(entry.content) ?? string(entry.title) ?? string(entry.label)
    if (content === undefined || content.trim().length === 0) continue
    const rawStatus = string(entry.status)
    const status: AcpTodoItem['status'] = rawStatus === 'completed' || rawStatus === 'done'
      ? 'completed'
      : rawStatus === 'in_progress' || rawStatus === 'inProgress' || rawStatus === 'running'
        ? 'in_progress'
        : 'pending'
    const priority = string(entry.priority)
    items.push({
      content: content.trim(),
      status,
      ...(priority !== undefined ? { priority } : {}),
    })
  }
  return items
}
