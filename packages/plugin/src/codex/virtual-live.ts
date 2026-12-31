import type { CommandMessages } from './command-locale.js'
import type { CodexPermissionPreset } from '@ds-harness-remote/protocol'
import { projectCodexModel } from '@ds-harness-remote/client-core'
import type { HarnessSessionGeneration } from '../harness-version.js'
import {
  normalizeVirtualHistoryTurnWindow,
  VirtualHistoryResponseTooLargeError,
  type VirtualHistoryTurnWindow,
} from '../virtual-history-pagination.js'
import { collectImageBlocks } from './codex-image-codec.js'
import { codexPermissionPresetFromResponse } from './permissions.js'
import type { CodexModelDirectory, CodexModelSelection } from './virtual-catalog.js'
import { CODEX_PROVIDER, modelSelectionProjection } from './virtual-catalog.js'
import type { CodexImageAttachmentEntry, FollowState, PendingApproval, StreamedBlock } from './virtual-contract.js'
import type { CodexUsageState } from './virtual-usage.js'
import { parseCodexTokenUsage, usageProjectionValues } from './virtual-usage.js'
import {
  AsyncValueQueue,
  CODEX_IMAGE_ATTACHMENT_PREFIX,
  codexImageLimitsProjection,
  codexPermissionsProjection,
  isCodexPermissionPreset,
  sessionIdFromAddress,
} from './virtual-contract.js'
import type { CodexNativeHistoryPage, NativeEvent, ProjectedNativeEvent, ToolEventView } from './virtual-history.js'
import {
  adaptEventData,
  appendBoundedText,
  commandText,
  fileChangeSummary,
  isAssistantItem,
  isSurfaceEvent,
  isToolItemType,
  itemEvents,
  itemText,
  sanitizedFileChanges,
  shiftHistoryPage,
  toolResultContentReplacement,
  toolResultEvent,
} from './virtual-history.js'
import { turnEndReason } from './turn-end-reason.js'
import type { CodexClientLike, JsonRecord } from './virtual-values.js'
import { array, errorCode, integer, isRecord, nativeThreadId, optionalPositiveInteger, record, string } from './virtual-values.js'

/** Collaborates with one CodexVirtualHarness; never creates a second session or connection state. */
export interface CodexLiveProjectionContext {
  readonly readHistoryPage: (threadId: string, page: { beforeSeq?: number; throughSeq?: number; maxMessages?: number; turnWindow?: VirtualHistoryTurnWindow; }, signal?: AbortSignal) => Promise<CodexNativeHistoryPage>
  readonly models: (signal?: AbortSignal) => Promise<CodexModelDirectory>
  readonly pendingRequestIds: Map<string, string>
  readonly follows: Set<FollowState>
  readonly sessionTitle: (sessionId: string) => string | null
  readonly modelSelection: (sessionId: string, directory?: CodexModelDirectory) => CodexModelSelection
  readonly commandMessages: CommandMessages
  readonly permissionSelection: (sessionId: string) => CodexPermissionPreset | undefined
  readonly sessionGeneration: HarnessSessionGeneration
  readonly client: CodexClientLike
  readonly closed: boolean
  readonly rememberOpenedSession: (sessionId: string) => void
  readonly nextProjectionSeq: () => number
  readonly updateThreadName: (threadId: string, name: string) => void
  readonly publishProjection: (sessionId: string, key: string, value: unknown, seq: number) => void
  readonly usageState: (sessionId: string) => CodexUsageState | undefined
  readonly updateUsageState: (sessionId: string, state: CodexUsageState) => void
  readonly setPermissionSelection: (sessionId: string, preset: CodexPermissionPreset | undefined) => void
  readonly emitRemoteEvent: (event: string, args: unknown[]) => void
  readonly selectedModels: Map<string, CodexModelSelection>
  readonly refreshAndPublishWorkspaces: (force?: boolean) => Promise<void>
  readonly pendingApprovals: Map<string, PendingApproval>
  readonly emitApproval: (input: { eventId: string; agentId: string; request: JsonRecord; }) => void
  readonly imageAttachments: Map<string, CodexImageAttachmentEntry>
  readonly openJournal: (threadId: string, cursor: number) => number
  readonly advanceJournal: (threadId: string, seq: number) => void
  readonly invalidateThreadHistory?: (threadId: string) => void
}

type CodexFrameHandler = (follow: FollowState, params: JsonRecord, method: string) => void

export class CodexLiveProjection {
  private readonly preInvalidationHandlers: Record<string, CodexFrameHandler>
  private readonly postInvalidationHandlers: Record<string, CodexFrameHandler>

  constructor(private readonly context: CodexLiveProjectionContext) {
    this.preInvalidationHandlers = {
      'thread/name/updated': (follow, params) => this.handleThreadNameUpdated(follow, params),
      'thread/tokenUsage/updated': (follow, params) => this.handleThreadTokenUsageUpdated(follow, params),
    }
    this.postInvalidationHandlers = {
      'thread/settings/updated': (follow, params) => this.handleThreadSettingsUpdated(follow, params),
      'thread/closed': follow => this.handleThreadClosed(follow),
      'dsh/goalStatus': (follow, params) => this.handleGoalStatus(follow, params),
      'turn/started': (follow, params) => this.handleTurnStarted(follow, params),
      'item/started': (follow, params, method) => this.handleItemLifecycle(follow, params, method),
      'item/completed': (follow, params, method) => this.handleItemLifecycle(follow, params, method),
      'item/agentMessage/delta': (follow, params) => this.handleAgentMessageDelta(follow, params),
      'item/reasoning/summaryPartAdded': (follow, params) => this.handleReasoningSummaryPartAdded(follow, params),
      'item/reasoning/summaryTextDelta': (follow, params, method) => this.handleReasoningOrPlanDelta(follow, params, method),
      'item/reasoning/textDelta': (follow, params, method) => this.handleReasoningOrPlanDelta(follow, params, method),
      'item/plan/delta': (follow, params, method) => this.handleReasoningOrPlanDelta(follow, params, method),
      'turn/plan/updated': (follow, params) => this.handleTurnPlanUpdated(follow, params),
      'item/commandExecution/outputDelta': (follow, params, method) => this.handleToolOutputDelta(follow, params, method),
      'item/fileChange/outputDelta': (follow, params, method) => this.handleToolOutputDelta(follow, params, method),
      'item/mcpToolCall/progress': (follow, params, method) => this.handleToolOutputDelta(follow, params, method),
      'item/fileChange/patchUpdated': (follow, params) => this.handleFileChangePatchUpdated(follow, params),
      'thread/status/changed': (follow, params) => this.handleThreadStatusChanged(follow, params),
      'model/rerouted': (follow, params) => this.handleModelRerouted(follow, params),
      'turn/completed': (follow, params) => this.handleTurnCompleted(follow, params),
      'item/commandExecution/requestApproval': (follow, params, method) => this.handleApprovalRequest(follow, params, method),
      'item/fileChange/requestApproval': (follow, params, method) => this.handleApprovalRequest(follow, params, method),
    }
  }

  async sessionFollow(request: JsonRecord, signal: AbortSignal): Promise<AsyncIterable<unknown>> {
    const sessionId = sessionIdFromAddress(record(request.address))
    const threadId = nativeThreadId(sessionId)
    // History and model metadata are independent reads. The workspace catalog
    // is refreshed after the stream is ready so a slow project/thread index
    // cannot delay the first session snapshot.
    const historyPromise = this.context.readHistoryPage(threadId, {
      maxMessages: optionalPositiveInteger(request.maxMessages) ?? optionalPositiveInteger(request.limit),
      turnWindow: normalizeVirtualHistoryTurnWindow(request.turnWindow),
    }, signal).catch(error => {
      if (error instanceof VirtualHistoryResponseTooLargeError) {
        throw Object.assign(new Error(error.message), {
          isDSHRemoteError: true as const,
          code: 'response-too-large',
          retryable: false as const,
          details: { actualBytes: error.actualBytes, maxBytes: error.maxBytes },
        })
      }
      if (error instanceof Error && errorCode(error) === 'RESPONSE_TOO_LARGE') {
        throw Object.assign(new Error(error.message), {
          isDSHRemoteError: true as const,
          code: 'response-too-large',
          retryable: false as const,
          details: 'details' in error && isRecord(error.details) ? error.details : {},
        })
      }
      throw error
    })
    const directoryPromise = this.context.models(signal).catch(() => undefined)
    const [page, directory] = await Promise.all([historyPromise, directoryPromise])
    signal.throwIfAborted()
    const hint = page.lastConfirmedPermissionPreset
    if (page.permissionPreset === null && typeof hint === 'string' && isCodexPermissionPreset(hint)
      && !page.activeTurnId && !page.goalActive && this.context.permissionSelection(sessionId) === undefined) {
      // Only opening a conversation can restore a released thread. Plain history stays read-only.
      const result = await this.context.client.request('thread/resume', { threadId, restoreLastConfirmed: true }, signal)
        .catch(() => undefined)
      signal.throwIfAborted()
      const confirmed = codexPermissionPresetFromResponse(result)
      if (confirmed && !this.context.closed) {
        this.context.invalidateThreadHistory?.(threadId)
        this.context.setPermissionSelection(sessionId, confirmed)
      }
    }
    const history = shiftHistoryPage(page, this.context.openJournal(threadId, page.cursor))
    const queue = new AsyncValueQueue(signal)
    const follow: FollowState = {
      sessionId,
      threadId,
      queue,
      nextSeq: history.cursor + 1,
      turn: history.nextTurn,
      step: 1,
      stepOpen: history.activeTurnId !== undefined,
      goalActive: history.goalActive,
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
      requestId: this.context.pendingRequestIds.get(sessionId),
      ...(history.activeTurnId === undefined ? {} : { activeTurnId: history.activeTurnId }),
    }
    if (follow.stepOpen) {
      for (const { event } of history.records) {
        const data = record(event.data)
        if (data.turn !== follow.turn) continue
        follow.step = integer(data.step) ?? follow.step
        if (event.type === 'tool/result') {
          const callId = string(record(record(data.message).source).callId)
          if (callId !== undefined) {
            follow.startedItems.add(callId)
            follow.liveToolResultSeq.set(callId, event.seq)
          }
        }
        if (event.type !== 'assistant/message') continue
        // A completed step's tools may be repeated in turn/completed. Only
        // the open step can still have a partial result to replace.
        for (const id of follow.liveToolResultSeq.keys()) follow.completedItems.add(id)
        follow.liveToolResultSeq.clear()
        if (follow.stepMessageId !== undefined) follow.completedItems.add(follow.stepMessageId)
        follow.stepMessageId = string(record(data.message).id)
      }
    }
    this.context.follows.add(follow)
    queue.push({
      type: 'snapshot',
      header: history.header,
      cursor: history.cursor,
      records: history.records,
      hasMore: history.hasMore,
      projections: {
        asOfSeq: history.cursor,
        values: {
          title: this.context.sessionTitle(sessionId),
          sessionListMetadata: { blank: history.cursor < 0, lastPromptAt: null },
          modelSelection: modelSelectionProjection(this.context.modelSelection(sessionId, directory)),
          permissions: codexPermissionsProjection(this.context.permissionSelection(sessionId), this.context.commandMessages),
          imageLimits: codexImageLimitsProjection(),
          ...usageProjectionValues(this.context.usageState(sessionId)),
        },
      },
      ...(this.context.sessionGeneration === 'v3' ? { assistantStream: { revision: 0 } } : {}),
    })
    let streamClosedBeforeReady = false
    try {
      const stream = await this.context.client.subscribe(
        threadId,
        frame => this.acceptCodexFrame(follow, frame),
        signal,
        () => {
          streamClosedBeforeReady = true
          this.closeFollowAfterRemoteStreamClosed(follow)
        },
      )
      if (this.context.closed || signal.aborted || streamClosedBeforeReady) {
        await stream.close().catch(() => undefined)
        signal.throwIfAborted()
        throw new Error(streamClosedBeforeReady ? 'The CodeX remote stream closed before ready.' : 'The CodeX virtual Harness is closed.')
      }
      follow.close = () => {
        this.invalidateReleasedPermission(follow)
        return stream.close()
      }
      if (follow.goalActive) this.context.emitRemoteEvent('api-session/status', [sessionId, true])
      void this.context.refreshAndPublishWorkspaces().catch(() => undefined)
    } catch (error) {
      this.context.follows.delete(follow)
      queue.close()
      throw error
    }
    this.context.rememberOpenedSession(sessionId)
    return queue.iterate(() => {
      this.context.follows.delete(follow)
      void follow.close?.().catch(() => undefined)
    })
  }

  acceptCodexFrame(follow: FollowState, frame: { method: string; params: unknown }): void {
    const params = record(frame.params)
    if (Object.hasOwn(this.preInvalidationHandlers, frame.method)) {
      this.preInvalidationHandlers[frame.method]?.(follow, params, frame.method)
      return
    }
    this.context.invalidateThreadHistory?.(follow.threadId)
    if (Object.hasOwn(this.postInvalidationHandlers, frame.method)) {
      this.postInvalidationHandlers[frame.method]?.(follow, params, frame.method)
    }
  }

  private handleThreadNameUpdated(follow: FollowState, params: JsonRecord): void {
    const name = string(params.threadName)
    if (name === undefined) return
    const seq = this.context.nextProjectionSeq()
    this.context.updateThreadName(follow.threadId, name)
    const title = name.trim() === '' ? null : name.slice(0, 256)
    this.context.publishProjection(follow.sessionId, 'title', title, seq)
  }

  private handleThreadTokenUsageUpdated(follow: FollowState, params: JsonRecord): void {
    // Usage does not change thread history, so this handler stays in the
    // pre-invalidation map. Malformed frames are ignored silently: usage is
    // advisory display data, never a fail-closed surface.
    const usage = parseCodexTokenUsage(params)
    if (usage === undefined) return
    this.context.updateUsageState(follow.sessionId, usage)
    this.context.publishProjection(follow.sessionId, 'tokenUsage', usage.tokenUsage, this.context.nextProjectionSeq())
    // Explicit invalidation: projection application is merge-only, so a
    // notification without a last-turn breakdown must clear the previous
    // window share instead of leaving a stale near-full reading.
    this.context.publishProjection(
      follow.sessionId,
      'contextPressure',
      usage.contextPressure ?? null,
      this.context.nextProjectionSeq(),
    )
  }

  private handleThreadSettingsUpdated(follow: FollowState, params: JsonRecord): void {
    const preset = codexPermissionPresetFromResponse(params)
    this.context.setPermissionSelection(follow.sessionId, preset)
  }

  private handleThreadClosed(follow: FollowState): void {
    this.context.setPermissionSelection(follow.sessionId, undefined)
  }

  private handleGoalStatus(follow: FollowState, params: JsonRecord): void {
    if (typeof params.goalActive !== 'boolean') return
    follow.goalActive = params.goalActive
    this.context.emitRemoteEvent('api-session/status', [follow.sessionId, follow.goalActive || follow.stepOpen])
  }

  private handleTurnStarted(follow: FollowState, params: JsonRecord): void {
    const turn = record(params.turn)
    const turnModel = projectCodexModel(turn)
    if (turnModel.model !== undefined) {
      const selected: CodexModelSelection = {
        provider: CODEX_PROVIDER,
        model: turnModel.model,
        ...(turnModel.reasoningEffort === undefined ? {} : { reasoningEffort: turnModel.reasoningEffort }),
      }
      this.context.selectedModels.set(follow.sessionId, selected)
      this.context.publishProjection(
        follow.sessionId,
        'modelSelection',
        modelSelectionProjection(selected),
        this.context.nextProjectionSeq(),
      )
    }
    if (follow.stepOpen && follow.activeTurnId !== undefined && turn.id === follow.activeTurnId) return
    this.endAssistantAttempt(follow, { kind: 'abandoned' })
    this.resetLiveTurn(follow)
    follow.turn += 1
    follow.activeTurnId = string(turn.id)
    follow.requestId = this.context.pendingRequestIds.get(follow.sessionId)
    follow.stepOpen = true
    this.pushEvent(follow, 'turn/start', { turn: follow.turn })
    this.pushEvent(follow, 'step/start', { turn: follow.turn, step: follow.step })
    this.context.emitRemoteEvent('api-session/status', [follow.sessionId, true])
    for (const item of array(turn.items)) this.acceptCompletedItem(follow, record(item), false)
  }

  private handleItemLifecycle(follow: FollowState, params: JsonRecord, method: string): void {
    const item = record(params.item)
    const itemId = string(item.id)
    if (method === 'item/started' && itemId !== undefined) {
      follow.startedItems.add(itemId)
      follow.liveItems.set(itemId, item)
      if (isToolItemType(string(item.type))) this.ensureToolStarted(follow, item)
    }
    if (method === 'item/completed') this.acceptCompletedItem(follow, item, true)
  }

  private handleAgentMessageDelta(follow: FollowState, params: JsonRecord): void {
    const itemId = string(params.itemId) ?? `assistant:${follow.turn}`
    const delta = string(params.delta)
    if (delta === undefined) return
    this.appendStreamDelta(follow, `agent:${itemId}`, itemId, 'text', delta)
  }

  private handleReasoningSummaryPartAdded(follow: FollowState, params: JsonRecord): void {
    const itemId = string(params.itemId)
    if (itemId !== undefined) {
      this.ensureStreamBlock(
        follow,
        `reasoning-summary:${itemId}:${integer(params.summaryIndex) ?? 0}`,
        itemId,
        'reasoning',
      )
    }
  }

  private handleReasoningOrPlanDelta(follow: FollowState, params: JsonRecord, method: string): void {
    const itemId = string(params.itemId)
    const delta = string(params.delta)
    if (itemId === undefined || delta === undefined) return
    const key = method === 'item/plan/delta'
      ? `plan:${itemId}`
      : method === 'item/reasoning/summaryTextDelta'
        ? `reasoning-summary:${itemId}:${integer(params.summaryIndex) ?? 0}`
        : `reasoning-content:${itemId}:${integer(params.contentIndex) ?? 0}`
    this.appendStreamDelta(follow, key, itemId, 'reasoning', delta)
  }

  private handleTurnPlanUpdated(follow: FollowState, params: JsonRecord): void {
    const todos = array(params.plan).flatMap(value => {
      const item = record(value)
      const content = string(item.step)
      if (content === undefined) return []
      const status = item.status === 'inProgress'
        ? 'in_progress'
        : item.status === 'completed' ? 'completed' : 'pending'
      return [{ content, status }]
    })
    this.pushEvent(follow, 'todo/write', { todos })
  }

  private handleToolOutputDelta(follow: FollowState, params: JsonRecord, method: string): void {
    const itemId = string(params.itemId)
    const delta = method === 'item/mcpToolCall/progress'
      ? string(params.message)
      : string(params.delta)
    if (itemId === undefined || delta === undefined) return
    const type = method === 'item/commandExecution/outputDelta'
      ? 'commandExecution'
      : method === 'item/fileChange/outputDelta' ? 'fileChange' : 'mcpToolCall'
    const item = follow.liveItems.get(itemId) ?? { id: itemId, type, status: 'inProgress' }
    follow.liveItems.set(itemId, item)
    this.ensureToolStarted(follow, item)
    const separator = method === 'item/mcpToolCall/progress' && follow.liveToolOutput.has(itemId) ? '\n' : ''
    const output = appendBoundedText(follow.liveToolOutput.get(itemId) ?? '', `${separator}${delta}`)
    follow.liveToolOutput.set(itemId, output)
    this.emitToolResult(follow, item, output)
  }

  private handleFileChangePatchUpdated(follow: FollowState, params: JsonRecord): void {
    const itemId = string(params.itemId)
    if (itemId === undefined) return
    const previous = follow.liveItems.get(itemId) ?? { id: itemId, type: 'fileChange', status: 'inProgress' }
    const item = { ...previous, changes: sanitizedFileChanges(params.changes) }
    follow.liveItems.set(itemId, item)
    this.ensureToolStarted(follow, item)
    this.emitToolResult(follow, item, fileChangeSummary(item))
  }

  private handleThreadStatusChanged(follow: FollowState, params: JsonRecord): void {
    const status = record(params.status)
    if (status.type === 'notLoaded') {
      this.context.setPermissionSelection(follow.sessionId, undefined)
      return
    }
    if (status.type === 'idle' || status.type === 'systemError') {
      if (follow.activeTurnId !== undefined) {
        void this.recoverTerminalTurn(follow, follow.activeTurnId)
      } else {
        this.context.emitRemoteEvent('api-session/status', [follow.sessionId, follow.goalActive === true])
      }
    }
  }

  private handleModelRerouted(follow: FollowState, params: JsonRecord): void {
    const model = string(params.toModel)
    if (model === undefined) return
    const previous = this.context.selectedModels.get(follow.sessionId)
    const selected: CodexModelSelection = {
      provider: CODEX_PROVIDER,
      model,
      ...(previous?.reasoningEffort === undefined ? {} : { reasoningEffort: previous.reasoningEffort }),
    }
    this.context.selectedModels.set(follow.sessionId, selected)
    const seq = this.pushEvent(follow, 'request/context', { provider: CODEX_PROVIDER, model })
    this.context.publishProjection(follow.sessionId, 'modelSelection', modelSelectionProjection(selected), seq)
  }

  private handleTurnCompleted(follow: FollowState, params: JsonRecord): void {
    this.finishTurn(follow, record(params.turn))
  }

  private handleApprovalRequest(follow: FollowState, params: JsonRecord, method: string): void {
    const requestHandle = string(params.requestHandle)
    if (requestHandle === undefined) return
    const command = commandText(params.command)
    this.context.pendingApprovals.set(requestHandle, { requestHandle, sessionId: follow.sessionId })
    this.context.emitApproval({
      eventId: requestHandle,
      agentId: follow.sessionId,
      request: {
        toolName: method.includes('fileChange') ? 'CodeX file change' : 'CodeX command',
        ...(command === undefined ? {} : { reason: command }),
      },
    })
  }

  private async recoverTerminalTurn(follow: FollowState, activeTurnId: string): Promise<void> {
    if (follow.recoveringTurnId === activeTurnId) return
    follow.recoveringTurnId = activeTurnId
    try {
      const response = record(await this.context.client.request('thread/read', {
        threadId: follow.threadId, includeTurns: true,
      }, AbortSignal.timeout(5_000)))
      const thread = record(response.thread)
      if (thread.id !== follow.threadId || !this.context.follows.has(follow) || follow.activeTurnId !== activeTurnId) return
      const turn = array(thread.turns).map(record).find(item => item.id === activeTurnId)
      if (turn && ['completed', 'failed', 'interrupted', 'cancelled', 'canceled', 'aborted'].includes(string(turn.status) ?? '')) {
        this.finishTurn(follow, turn)
      }
    } catch {
      // Idle alone cannot distinguish completion from failure or interruption.
    } finally {
      if (follow.recoveringTurnId === activeTurnId) delete follow.recoveringTurnId
      if (follow.activeTurnId === activeTurnId && this.context.follows.has(follow)) {
        this.context.emitRemoteEvent('api-session/status', [follow.sessionId, follow.goalActive === true])
      }
    }
  }

  private finishTurn(follow: FollowState, turn: JsonRecord): void {
    const id = string(turn.id)
    if (id !== undefined && (id === follow.completedTurnId
      || (follow.activeTurnId !== undefined && id !== follow.activeTurnId))) return
    for (const item of array(turn.items)) this.acceptCompletedItem(follow, record(item), true)
    if (follow.stepOpen) {
      this.closeAllStreamBlocks(follow)
      if (follow.streamActive) this.finishStream(follow)
      this.endAssistantAttempt(follow, { kind: 'abandoned' })
      this.pushEvent(follow, 'step/end', { turn: follow.turn, step: follow.step })
      follow.stepOpen = false
    }
    this.pushEvent(follow, 'turn/end', { turn: follow.turn, reason: turnEndReason(turn) })
    this.context.emitRemoteEvent('api-session/status', [follow.sessionId, follow.goalActive === true])
    this.context.emitRemoteEvent('api-session/activity', [follow.sessionId, Date.now()])
    follow.completedTurnId = id ?? follow.activeTurnId
    follow.activeTurnId = undefined
    this.context.pendingRequestIds.delete(follow.sessionId)
    void this.context.refreshAndPublishWorkspaces(true)
  }

  acceptCompletedItem(follow: FollowState, item: JsonRecord, settleAssistant: boolean): void {
    const itemId = string(item.id) ?? `item:${follow.nextSeq}`
    if (follow.completedItems.has(itemId)) return
    const type = string(item.type)
    if (type === 'agentMessage' && !settleAssistant) return
    if (isAssistantItem(type)) this.prepareAssistantStep(follow, itemId)
    follow.completedItems.add(itemId)
    this.closeItemStreamBlocks(follow, itemId, itemText(item))
    if (isAssistantItem(type) && follow.streamActive && follow.streamedBlocks.size === 0) this.finishStream(follow)
    const supplementalImages = type === 'agentMessage' ? follow.pendingToolImages : []
    let assistantMessageSeq: number | undefined
    for (const event of itemEvents(
      item,
      follow.turn,
      follow.step,
      follow.requestId,
      this.context.modelSelection(follow.sessionId),
      follow.sessionId,
      supplementalImages,
      images => {
        this.cacheImageBlocks(follow.sessionId, images)
        follow.pendingToolImages.push(...images)
      },
    )) {
      if (event.type === 'tool/call' && follow.startedItems.has(itemId)) continue
      if (event.type === 'tool/result') this.pushToolResult(follow, itemId, event)
      else {
        const seq = this.pushEvent(follow, event.type, event.data, event.view)
        if (event.type === 'assistant/message') assistantMessageSeq = seq
      }
    }
    if (assistantMessageSeq !== undefined) {
      follow.stepMessageId = itemId
      this.endAssistantAttempt(follow, {
        kind: 'committed',
        eventType: 'assistant/message',
        seq: assistantMessageSeq,
      })
    }
    if (type === 'agentMessage' && supplementalImages.length > 0) follow.pendingToolImages = []
    follow.liveItems.delete(itemId)
    follow.liveToolOutput.delete(itemId)
    follow.liveToolResultSeq.delete(itemId)
    follow.liveToolResultSeq.delete(`${itemId}:call`)
  }

  pushEvent(
    follow: FollowState,
    type: string,
    data: unknown,
    view?: ToolEventView,
    placement?: { replaceSeq: number },
  ): number {
    const seq = follow.nextSeq++
    this.context.advanceJournal(follow.threadId, seq)
    const event: NativeEvent = {
      type,
      seq,
      time: Date.now(),
      data: adaptEventData(
        type,
        type === 'assistant/message' && this.context.sessionGeneration === 'v3' && follow.assistantAttempt !== undefined
          ? { ...record(data), stream: follow.assistantAttempt.stream }
          : data,
        this.context.sessionGeneration,
      ),
      ...(isSurfaceEvent(type)
        ? placement === undefined
          ? { surfaceOp: 'append' as const }
          : {
            surfaceOp: this.context.sessionGeneration === 'v3'
              ? { op: 'replace' as const, startSeq: placement.replaceSeq, endSeq: placement.replaceSeq }
              : { op: 'replace' as const, start: placement.replaceSeq, end: placement.replaceSeq },
            sourceEventSeqs: [placement.replaceSeq],
          }
        : {}),
    }
    this.cacheImageBlocks(follow.sessionId, event.data)
    follow.queue.push({
      type: 'event',
      event,
      ...(view === undefined ? {} : { view }),
    })
    return seq
  }

  cacheImageBlocks(sessionId: string, value: unknown): void {
    for (const block of collectImageBlocks(value)) {
      const attachment = record(block.attachment)
      const attachmentId = string(attachment.attachmentId)
      const data = string(block.data)
      if (attachmentId === undefined || data === undefined || !attachmentId.startsWith(CODEX_IMAGE_ATTACHMENT_PREFIX)) continue
      this.context.imageAttachments.set(attachmentId, { sessionId, attachment, data })
    }
  }

  private prepareAssistantStep(follow: FollowState, itemId: string): void {
    if (follow.stepMessageId === undefined || follow.stepMessageId === itemId) return
    follow.completedItems.add(follow.stepMessageId)
    this.pushEvent(follow, 'step/end', { turn: follow.turn, step: follow.step })
    follow.step += 1
    follow.stepMessageId = undefined
    follow.nextBlockIndex = 0
    this.pushEvent(follow, 'step/start', { turn: follow.turn, step: follow.step })
  }

  ensureStreamBlock(
    follow: FollowState,
    key: string,
    itemId: string,
    kind: 'text' | 'reasoning',
  ): StreamedBlock {
    const current = follow.streamedBlocks.get(key)
    if (current !== undefined) return current
    this.prepareAssistantStep(follow, itemId)
    const block = { itemId, index: follow.nextBlockIndex++, kind, text: '' }
    follow.streamedBlocks.set(key, block)
    follow.streamActive = true
    this.pushAssistantChunk(follow, { type: 'block-start', index: block.index, blockType: kind })
    return block
  }

  appendStreamDelta(
    follow: FollowState,
    key: string,
    itemId: string,
    kind: 'text' | 'reasoning',
    delta: string,
  ): void {
    const block = this.ensureStreamBlock(follow, key, itemId, kind)
    block.text = appendBoundedText(block.text, delta)
    this.pushAssistantChunk(follow, {
      type: kind === 'reasoning' ? 'reasoning-delta' : 'text-delta', index: block.index, text: delta,
    })
  }

  closeItemStreamBlocks(follow: FollowState, itemId: string, fallback?: string): void {
    const matches = [...follow.streamedBlocks].filter(([, block]) => block.itemId === itemId)
    for (const [key, block] of matches) {
      const text = block.text || fallback || ''
      this.pushAssistantChunk(follow, {
        type: 'block-end', index: block.index, block: { type: block.kind, text },
      })
      follow.streamedBlocks.delete(key)
    }
  }

  closeAllStreamBlocks(follow: FollowState): void {
    for (const block of follow.streamedBlocks.values()) {
      this.pushAssistantChunk(follow, {
        type: 'block-end', index: block.index, block: { type: block.kind, text: block.text },
      })
    }
    follow.streamedBlocks.clear()
  }

  finishStream(follow: FollowState): void {
    this.pushAssistantChunk(follow, { type: 'finish', reason: { kind: 'stop' } })
    follow.streamActive = false
  }

  pushAssistantChunk(follow: FollowState, chunk: JsonRecord): void {
    if (this.context.sessionGeneration !== 'v3') {
      this.pushEvent(follow, 'assistant/chunk', { turn: follow.turn, step: follow.step, chunk })
      return
    }
    let attempt = follow.assistantAttempt
    if (attempt === undefined) {
      attempt = {
        attemptId: `codex-attempt:${follow.activeTurnId ?? follow.turn}:${follow.nextSeq}`,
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
    attempt.stream.push({ time, chunk })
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
    if (this.context.sessionGeneration === 'v3') {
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
  }

  ensureToolStarted(follow: FollowState, item: JsonRecord): void {
    const itemId = string(item.id)
    if (itemId === undefined) return
    if (!follow.startedItems.has(itemId)) follow.startedItems.add(itemId)
    if (follow.liveItems.get(itemId) !== item) follow.liveItems.set(itemId, item)
    const call = itemEvents(
      item,
      follow.turn,
      follow.step,
      follow.requestId,
      this.context.modelSelection(follow.sessionId),
      follow.sessionId,
    ).find(event => event.type === 'tool/call')
    if (call !== undefined && !follow.liveToolResultSeq.has(`${itemId}:call`)) {
      this.pushEvent(follow, call.type, call.data, call.view)
      follow.liveToolResultSeq.set(`${itemId}:call`, -1)
    }
  }

  emitToolResult(follow: FollowState, item: JsonRecord, resultText: string): void {
    const itemId = string(item.id)
    if (itemId === undefined) return
    const result = toolResultEvent(item, follow.turn, follow.step, itemId, resultText)
    this.pushToolResult(follow, itemId, result)
  }

  pushToolResult(follow: FollowState, itemId: string, event: ProjectedNativeEvent): void {
    const previous = follow.liveToolResultSeq.get(itemId)
    const projected = previous === undefined ? event : toolResultContentReplacement(event)
    const seq = this.pushEvent(
      follow,
      projected.type,
      projected.data,
      projected.view,
      previous === undefined ? undefined : { replaceSeq: previous },
    )
    follow.liveToolResultSeq.set(itemId, seq)
  }

  resetLiveTurn(follow: FollowState): void {
    follow.step = 1
    follow.stepMessageId = undefined
    follow.startedItems.clear()
    follow.completedItems.clear()
    follow.streamedBlocks.clear()
    follow.nextBlockIndex = 0
    follow.streamActive = false
    follow.assistantAttempt = undefined
    follow.liveItems.clear()
    follow.liveToolOutput.clear()
    follow.liveToolResultSeq.clear()
    follow.pendingToolImages = []
  }

  private invalidateReleasedPermission(follow: FollowState): void {
    // Unsubscribing can unload the Thread without changing its catalog timestamp.
    if (this.context.permissionSelection(follow.sessionId) !== undefined) {
      this.context.invalidateThreadHistory?.(follow.threadId)
    }
  }

  closeFollowAfterRemoteStreamClosed(follow: FollowState): void {
    this.invalidateReleasedPermission(follow)
    this.context.follows.delete(follow)
    follow.queue.close()
    this.context.emitRemoteEvent('api-session/status', [follow.sessionId, false])
  }
}
