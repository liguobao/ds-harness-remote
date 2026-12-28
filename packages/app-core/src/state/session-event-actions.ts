import type { AgentAcpFrameData } from '@ds-harness-remote/protocol'
import { parseCodexTokenUsage, reduceCodexTimelineFrame } from '@ds-harness-remote/client-core'
import { friendlyError } from '../lib/errors'
import { strings as zhCN } from '../locales/i18n'
import {
  codexItemsToChat,
  codexPermissionPresetFromResponse,
  mergeCodexLive,
  updateCodexSession,
  withCodexPermission,
} from '../services/codex'
import { isAcpManagedBackend } from '../lib/workspace-key'
import { applyCursorFrame, cursorNativeId, normalizeAcpNativeTitle, normalizeAcpTodos } from '../services/cursor'
import type { ChatItem, RemoteSession } from '../types'
import { applyMuxFrameToMessages, sessionRunningForMuxFrame, settleOrphanedQueuedItems } from './event-reducer'
import { inboxRpcIds, reconcileUserQuestionsProjection } from './message-helpers'
import { isAcpActiveUpdateKind, type SessionAccess } from './session-runtime'
import { acpUnavailableMessage } from './acp-backend-helpers'
import { isHarnessPromptStarted, isRecord, record, stringValue, withModelRetry } from './session-state'
import type { AppState } from './store-state'

// A device joining mid-turn may see the reply before the original prompt.
// Only reorder live slots explicitly covered by the native turn snapshot.
// In particular, a steer belongs after any earlier replies in that turn.
function orderCodexTurn(rows: ChatItem[], turnId: string, items: unknown[]): void {
  const order = new Map<string, number>()
  for (const item of items) {
    const id = stringValue(record(item).id)
    if (id !== undefined && !order.has(id)) order.set(id, order.size)
  }
  const slots: number[] = []
  const matched: ChatItem[] = []
  rows.forEach((row, index) => {
    if (row.turn !== turnId || row.nativeSeq !== undefined || row.nativeOrderSeq !== undefined || !order.has(row.id)) return
    slots.push(index)
    matched.push(row)
  })
  matched.sort((a, b) => order.get(a.id)! - order.get(b.id)!)
  slots.forEach((slot, index) => { rows[slot] = matched[index]! })
}

/** SessionEvent actions use the store's single connection/session runtime. */
export function createSessionEventActions({ get, set, runtime }: SessionAccess): Pick<AppState,
  'handleMuxFrame' | 'handleCodexFrame' | 'handleCodexFrames' | 'handleCursorFrame' | 'handleCursorFrames'> {
  const handleCursorFrames = (frames: readonly AgentAcpFrameData[]): void => {
    if (frames.length === 0) return
    const session = get().selectedSession
    if (session === undefined || !isAcpManagedBackend(session.backend)) return
    const nativeId = cursorNativeId(session)
    const matchingFrames: { frame: AgentAcpFrameData; method: string }[] = []
    let nextTodos: ReturnType<typeof normalizeAcpTodos>
    let nextMode: string | undefined
    let nextTitle: string | undefined
    let nextModelSelection: { provider: string; model: string; reasoningEffort?: string } | undefined
    let nextCurrentModelId: string | undefined
    let shouldRefreshModels = false
    let nextCommands: RemoteSession['availableCommands']
    let nextContextPressure: { used: number; size: number; ratio: number } | undefined
    let runningState: boolean | undefined
    let markOpencodePending = false
    let failedError: string | undefined
    let shouldRefreshCatalog = false
    let hasUserMessage = (get().messages[session.sessionId] ?? [])
      .some(item => item.kind === 'message' && item.role === 'user')

    for (const frame of frames) {
      let safeMethod = 'unknown'
      try {
        const innerFrame = isRecord(frame?.frame) ? frame.frame : undefined
        if (innerFrame === undefined) {
          console.warn('acp frame dropped:', safeMethod)
          continue
        }
        if (typeof innerFrame.method === 'string') {
          safeMethod = innerFrame.method
        }
        const params = isRecord(innerFrame.params) ? innerFrame.params : undefined
        if (params?.sessionId !== undefined && params.sessionId !== nativeId) continue
        const update = params === undefined
          ? undefined
          : (isRecord(params.update) ? params.update : params)
        let kind: string | undefined
        if (safeMethod === 'cursor/update_todos') {
          kind = 'cursor/update_todos'
        } else if (update !== undefined && typeof update.sessionUpdate === 'string') {
          kind = update.sessionUpdate
        }
        matchingFrames.push({ frame, method: safeMethod })
        runtime.acpFrameRevision++
        if (kind === 'prompt_completed' || kind === 'prompt_failed') {
          runtime.acpTerminalRevisions.set(session.sessionId, (runtime.acpTerminalRevisions.get(session.sessionId) ?? 0) + 1)
        }
        if (kind === 'cursor/update_todos' || kind === 'plan') {
          const parsed = normalizeAcpTodos((update ?? params)?.todos ?? (update ?? params)?.entries ?? (update ?? params)?.items)
          if (parsed !== undefined) nextTodos = parsed
        }
        if (kind === 'session_info_update' && update !== undefined && typeof update.title === 'string') {
          const normalizedTitle = normalizeAcpNativeTitle(session.backend, update.title)
          if (normalizedTitle !== undefined) nextTitle = normalizedTitle
        }
        if (kind === 'model_selection' && update !== undefined && isRecord(update.selected)
          && update.selected.provider === session.backend && typeof update.selected.model === 'string'
          && update.selected.model.length > 0) {
          nextModelSelection = {
            provider: session.backend,
            model: update.selected.model,
            ...(typeof update.selected.reasoningEffort === 'string' && update.selected.reasoningEffort.length > 0
              ? { reasoningEffort: update.selected.reasoningEffort }
              : {}),
          }
          nextCurrentModelId = undefined
        }
        if (kind === 'current_model_update' && update !== undefined && typeof update.currentModelId === 'string'
          && update.currentModelId.length > 0) {
          nextCurrentModelId = update.currentModelId
          nextModelSelection = undefined
        }
        if (kind === 'config_option_update' && update !== undefined && Array.isArray(update.configOptions)) {
          const fallbackModel = get().sessionModels?.current
          const effectiveModel: { provider: string; model: string; reasoningEffort?: string } | undefined =
            nextModelSelection !== undefined
              ? nextModelSelection
              : nextCurrentModelId !== undefined
                ? { provider: session.backend, model: nextCurrentModelId }
                : fallbackModel
          for (const option of update.configOptions) {
            if (!isRecord(option)) continue
            if ((option.id === 'mode' || option.category === 'mode')
              && typeof option.currentValue === 'string' && option.currentValue.length > 0) {
              nextMode = option.currentValue
            }
            if ((option.id === 'model' || option.category === 'model')
              && typeof option.currentValue === 'string' && option.currentValue.length > 0
              && (effectiveModel === undefined
                || (effectiveModel.provider === session.backend && option.currentValue !== effectiveModel.model))) {
              shouldRefreshModels = true
            }
            if ((option.id === 'effort' || option.id === 'thought_level' || option.category === 'thought_level')
              && typeof option.currentValue === 'string' && option.currentValue.length > 0
              && (effectiveModel === undefined
                || (effectiveModel.provider === session.backend && option.currentValue !== effectiveModel.reasoningEffort))) {
              shouldRefreshModels = true
            }
          }
        }
        if (kind === 'current_mode_update' && update !== undefined) {
          const mode = typeof update.currentModeId === 'string' ? update.currentModeId
            : typeof update.modeId === 'string' ? update.modeId
            : typeof update.mode === 'string' ? update.mode : undefined
          if (mode !== undefined) nextMode = mode
        }
        if (kind === 'available_commands_update' && update !== undefined && Array.isArray(update.availableCommands)) {
          nextCommands = update.availableCommands.flatMap(entry => isRecord(entry) && typeof entry.name === 'string' && entry.name.trim()
            ? [{
                name: entry.name.trim(),
                ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
                ...(isRecord(entry.input) && typeof entry.input.hint === 'string' ? { input: { hint: entry.input.hint } } : {}),
              }]
            : [])
        }
        if (kind === 'usage_update' && update !== undefined && typeof update.used === 'number' && typeof update.size === 'number') {
          nextContextPressure = { used: update.used, size: update.size, ratio: update.size > 0 ? Math.min(1, Math.max(0, update.used / update.size)) : 0 }
        }
        if (kind === 'user_message_chunk') hasUserMessage = true
        if (kind === 'prompt_completed' || kind === 'prompt_failed') {
          runningState = false
          if (kind === 'prompt_completed') {
            if (session.backend === 'opencode') markOpencodePending = true
            shouldRefreshCatalog = true
          } else {
            failedError = acpPromptFailureMessage(session.backend, update)
          }
        } else if (isAcpActiveUpdateKind(kind)
          && !(kind === 'tool_call_update' && (update?.status === 'completed' || update?.status === 'failed'))
          && !(frame.hostTurnActive === false && kind !== 'user_message_chunk' && !hasUserMessage)) {
          runningState = true
        }
      } catch {
        console.warn('acp frame dropped:', safeMethod)
      }
    }

    if (matchingFrames.length === 0) return

    const effectiveNextTitle = nextTitle !== undefined && !session.titleOverridden ? nextTitle : undefined
    if (effectiveNextTitle !== undefined) runtime.markAcpOpenLiveMeta?.(session.sessionId, 'title')
    if (nextMode !== undefined) runtime.markAcpOpenLiveMeta?.(session.sessionId, 'mode')
    if (nextCommands !== undefined) runtime.markAcpOpenLiveMeta?.(session.sessionId, 'commands')
    if (nextTodos !== undefined) runtime.markAcpOpenLiveMeta?.(session.sessionId, 'todos')
    if (nextContextPressure !== undefined) runtime.markAcpOpenLiveMeta?.(session.sessionId, 'contextPressure')
    if (markOpencodePending) runtime.markAcpOpenLiveMeta?.(session.sessionId, 'pendingCatalog')

    const applySessionMetadata = (item: RemoteSession): RemoteSession => {
      if (item.sessionId !== session.sessionId) return item
      const nextValues = {
        ...item.projections?.values,
        ...(nextTodos !== undefined ? { todos: nextTodos } : {}),
        ...(nextContextPressure !== undefined ? { contextPressure: nextContextPressure } : {}),
        ...(markOpencodePending ? { pendingCatalog: true } : {}),
      }
      return {
        ...item,
        ...(runningState === undefined ? {} : { running: runningState }),
        ...(effectiveNextTitle !== undefined && !item.titleOverridden ? { title: effectiveNextTitle, blank: false } : {}),
        ...(nextMode !== undefined ? { agentPreset: nextMode } : {}),
        ...(nextCommands !== undefined ? { availableCommands: nextCommands } : {}),
        ...((nextTodos !== undefined || nextContextPressure !== undefined || markOpencodePending)
          ? { projections: { ...item.projections, values: nextValues } }
          : {}),
      }
    }
    const needsRunningRestore = runningState === true
      && (!session.running || get().sessions.some(item => item.sessionId === session.sessionId && !item.running))
    const sessionMetaChanged = runningState === false || needsRunningRestore || markOpencodePending || failedError !== undefined
      || nextTodos !== undefined || effectiveNextTitle !== undefined || nextMode !== undefined || nextCommands !== undefined || nextContextPressure !== undefined
    const modelSelectionChanged = nextModelSelection !== undefined || nextCurrentModelId !== undefined
    const modelRevision = modelSelectionChanged ? (runtime.bumpAcpModelRevision?.() ?? 0) : 0
    set(state => {
      const currentMessages = state.messages[session.sessionId] ?? []
      let nextMessages = currentMessages
      for (const entry of matchingFrames) {
        try {
          nextMessages = applyCursorFrame(nextMessages, session.sessionId, entry.frame)
        } catch {
          // One malformed frame must neither drop the rest of the batch nor escape
          // the flush (an uncaught throw in the RN runtime is fatal). Method name
          // only — never prompt or tool payloads.
          console.warn('acp frame dropped:', entry.method)
        }
      }
      let nextSessionModels = state.sessionModels
      if (modelSelectionChanged) {
        if (state.sessionModels !== undefined && state.sessionModels.current.provider === session.backend) {
          nextSessionModels = {
            ...state.sessionModels,
            current: nextModelSelection !== undefined
              ? nextModelSelection
              : nextCurrentModelId === state.sessionModels.current.model
                ? state.sessionModels.current
                : { provider: state.sessionModels.current.provider, model: nextCurrentModelId! },
          }
          runtime.clearPendingAcpModelSelection?.(session.sessionId)
        } else if (state.sessionModels === undefined) {
          runtime.recordPendingAcpModelSelection?.(session.sessionId, nextModelSelection, nextCurrentModelId, modelRevision)
        }
      }
      const modelsChanged = nextSessionModels !== state.sessionModels
      if (nextMessages === currentMessages && !sessionMetaChanged && !modelsChanged) return {}
      return {
        ...(nextMessages === currentMessages ? {} : {
          messages: {
            ...state.messages,
            [session.sessionId]: nextMessages,
          },
        }),
        ...(modelsChanged ? { sessionModels: nextSessionModels } : {}),
        ...(sessionMetaChanged
          ? {
            sessions: state.sessions.map(applySessionMetadata),
            selectedSession: state.selectedSession === undefined ? undefined : applySessionMetadata(state.selectedSession),
            ...(failedError === undefined ? {} : { error: failedError }),
          }
          : {}),
      }
    })
    if (shouldRefreshModels && isAcpManagedBackend(session.backend)) {
      const connGen = runtime.connectionGeneration
      const loadGen = runtime.sessionLoadGeneration
      const targetSession = get().selectedSession?.sessionId === session.sessionId ? get().selectedSession! : session
      void runtime.refreshAcpModels(targetSession, () =>
        runtime.connectionGeneration === connGen
        && runtime.sessionLoadGeneration === loadGen
        && get().selectedSession?.sessionId === session.sessionId)
    }
    if (shouldRefreshCatalog && isAcpManagedBackend(session.backend)) {
      void runtime.refreshAcpCatalog(session.backend)
    }
  }

  return {
    handleMuxFrame(frame) {
      if (frame.payload.type === 'session/catalog-changed') {
        runtime.scheduleHarnessCatalogSync()
        return
      }
      if (frame.payload.type === 'session/status') {
        const { sessionId, running } = frame.payload
        if (typeof sessionId !== 'string' || typeof running !== 'boolean') return
        let missingFromCatalog = false
        set(state => {
          const existing = state.sessions.find(item => item.sessionId === sessionId)
          if (existing === undefined) missingFromCatalog = true
          const entry = state.sessionLifecycles[sessionId]
          const nextLifecycle = {
            seq: entry?.seq ?? -1,
            turn: running && !entry?.running ? undefined : entry?.turn,
            startedAt: running && entry?.running ? entry.startedAt : undefined,
            modelRetry: running ? entry?.modelRetry : undefined,
            running,
            ...(running
              ? { finished: undefined }
              : { finished: entry?.finished === 'failed' ? 'failed' as const : 'completed' as const }),
          }
          const rowChanged = existing !== undefined && existing.running !== running
          const selectedChanged = state.selectedSession?.sessionId === sessionId && state.selectedSession.running !== running
          return {
            sessionLifecycles: { ...state.sessionLifecycles, [sessionId]: nextLifecycle },
            ...(rowChanged ? { sessions: state.sessions.map(item => item.sessionId === sessionId ? { ...item, running } : item) } : {}),
            ...(selectedChanged && state.selectedSession !== undefined ? { selectedSession: { ...state.selectedSession, running } } : {}),
          }
        })
        if (missingFromCatalog) runtime.scheduleHarnessCatalogSync()
        return
      }
      if (frame.payload.type === 'session/activity') {
        const { sessionId, updatedAt } = frame.payload
        if (typeof sessionId !== 'string' || typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) return
        let missingFromCatalog = false
        set(state => {
          const existing = state.sessions.find(item => item.sessionId === sessionId)
          if (existing === undefined) missingFromCatalog = true
          const rowChanged = existing !== undefined && updatedAt > existing.updatedAt
          const selectedChanged = state.selectedSession?.sessionId === sessionId && updatedAt > state.selectedSession.updatedAt
          if (!rowChanged && !selectedChanged) return {}
          return {
            ...(rowChanged ? { sessions: state.sessions.map(item => item.sessionId === sessionId ? { ...item, updatedAt } : item) } : {}),
            ...(selectedChanged && state.selectedSession !== undefined ? { selectedSession: { ...state.selectedSession, updatedAt } } : {}),
          }
        })
        if (missingFromCatalog) runtime.scheduleHarnessCatalogSync()
        return
      }
      if (frame.payload.type === 'session/error') {
        const { sessionId } = frame.payload
        if (typeof sessionId !== 'string') return
        set(state => {
          const entry = state.sessionLifecycles[sessionId]
          const existing = state.sessions.find(item => item.sessionId === sessionId)
          return {
            sessionLifecycles: {
              ...state.sessionLifecycles,
              [sessionId]: {
                seq: entry?.seq ?? -1,
                turn: entry?.turn,
                running: entry?.running ?? existing?.running ?? false,
                finished: 'failed' as const,
              },
            },
          }
        })
        return
      }
      if (frame.payload.type === 'session/added') {
        const incoming = frame.payload.session
        if (incoming === undefined) return
        let needsWorkspaceSync = false
        set(state => {
          const existing = state.sessions.find(item => item.sessionId === incoming.sessionId)
          const isRoot = incoming.parentSessionId === undefined && incoming.origin === undefined
          const assigned = state.workspaces.some(w => (w.backend ?? 'harness') === 'harness' && w.sessionIds.includes(incoming.sessionId))
          if (existing === undefined && isRoot && !assigned) needsWorkspaceSync = true
          const merged = existing === undefined
            ? incoming
            : {
                ...existing,
                ...incoming,
                ...(incoming.title === undefined && existing.title !== undefined ? { title: existing.title } : {}),
                // Key-wise projection merge: a catalog echo carries a partial
                // summary snapshot and must not wipe live-only keys such as the
                // ACP usage_update contextPressure or the inbox projection.
                ...(incoming.projections === undefined && existing.projections !== undefined
                  ? { projections: existing.projections }
                  : existing.projections !== undefined || incoming.projections !== undefined
                    ? {
                        projections: {
                          ...existing.projections,
                          ...incoming.projections,
                          values: {
                            ...existing.projections?.values,
                            ...incoming.projections?.values,
                          },
                        },
                      }
                    : {}),
              }
          return {
            sessions: existing === undefined
              ? [merged, ...state.sessions]
              : state.sessions.map(item => item.sessionId === incoming.sessionId ? merged : item),
            ...(state.selectedSession?.sessionId === incoming.sessionId ? { selectedSession: merged } : {}),
          }
        })
        if (needsWorkspaceSync) runtime.scheduleHarnessCatalogSync()
        return
      }
      if (frame.payload.type === 'session/removed') {
        const { sessionId } = frame.payload
        if (typeof sessionId !== 'string') return
        set(state => {
          const inSessions = state.sessions.some(item => item.sessionId === sessionId)
          const inWorkspaces = state.workspaces.some(w => (w.backend ?? 'harness') === 'harness' && w.sessionIds.includes(sessionId))
          const selected = state.selectedSession
          const removedCurrent = selected?.sessionId === sessionId && (selected.backend ?? 'harness') === 'harness'
          if (!inSessions && !inWorkspaces && !removedCurrent) return {}
          return {
            // The transcript can stay selected after removal. Ignore late
            // control frames until openSession establishes a fresh follow.
            ...(removedCurrent ? { harnessTimeline: { sessionId, seq: -1, value: undefined, removed: true } } : {}),
            ...(inSessions ? { sessions: state.sessions.filter(item => item.sessionId !== sessionId) } : {}),
            ...(inWorkspaces
              ? {
                  workspaces: state.workspaces.map(w => (w.backend ?? 'harness') === 'harness' && w.sessionIds.includes(sessionId)
                    ? { ...w, sessionIds: w.sessionIds.filter(id => id !== sessionId) }
                    : w),
                }
              : {}),
          }
        })
        return
      }
      set(state => {
        const sessionId = frame.payload.sessionId
        if (frame.payload.type === 'session/projection' && sessionId !== undefined && typeof frame.payload.key === 'string') {
          const { key, value, seq } = frame.payload
          if (key === 'timeline') {
            const selected = state.selectedSession
            const previous = state.harnessTimeline
            if (state.connection.phase !== 'connected' || selected?.sessionId !== sessionId
              || (selected.backend ?? 'harness') !== 'harness'
              || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < -1
              || (previous?.sessionId === sessionId && (previous.removed || seq < previous.seq))) return state
            // Retain the watermark even when a new baseline clears the projection.
            return { harnessTimeline: { sessionId, seq, value } }
          }
          const previous = state.sessionProjectionSeqs[sessionId]?.[key]
          if (seq !== undefined && previous !== undefined && seq < previous) return {}
          const update = (session: RemoteSession): RemoteSession => session.sessionId !== sessionId ? session : {
            ...session,
            ...(key === 'title' && typeof value === 'string' && value !== '' ? { title: value } : {}),
            projections: { ...session.projections, values: { ...session.projections?.values, [key]: value } },
          }
          const currentSession = state.sessions.find(item => item.sessionId === sessionId)
            ?? (state.selectedSession?.sessionId === sessionId ? state.selectedSession : undefined)
          const nextValues = {
            ...currentSession?.projections?.values,
            [key]: value,
          }
          // Only local pending rows follow the inbox. A durable user/message
          // echo is stronger evidence than a delayed control-stream projection.
          // Leaving the inbox is the normal claim/execution handoff (idle send,
          // next-turn claim, or steer): return the row to the timeline without
          // flagging a delivery error while awaiting its durable echo. Unadopted
          // idle rows and stop/failure/reload paths still settle lost prompts.
          const settle = key === 'inbox' ? (items: ChatItem[]): ChatItem[] => {
            const queued = inboxRpcIds(value)
            const isIdle = currentSession?.running === false
            const next = items.map(item => {
              if (item.kind !== 'message' || item.role !== 'user' || !item.id.startsWith('local:')
                || item.nativeSeq !== undefined || item.requestRpcId === undefined || item.sendState === 'canceled') return item
              if (queued.has(item.requestRpcId)) {
                return { ...item, sendState: 'queued' as const, queuedAdopted: true, sendError: undefined }
              }
              if (item.queuedAdopted === true && item.sendState === 'queued') {
                return { ...item, sendState: undefined, sendError: undefined }
              }
              if (isIdle && item.sendState === 'queued') {
                return { ...item, sendState: 'unconfirmed' as const, sendError: undefined }
              }
              return item
            })
            return nextValues.userQuestions === undefined
              ? next
              : reconcileUserQuestionsProjection(next, sessionId, nextValues.userQuestions, value)
          } : key === 'userQuestions' ? (items: ChatItem[]): ChatItem[] => (
            reconcileUserQuestionsProjection(items, sessionId, value, nextValues.inbox)
          ) : undefined
          return {
            sessions: state.sessions.map(update),
            selectedSession: state.selectedSession === undefined ? undefined : update(state.selectedSession),
            ...(settle === undefined ? {} : {
              messages: {
                ...state.messages,
                [sessionId]: settle(state.messages[sessionId] ?? []),
              },
            }),
            ...(seq === undefined ? {} : {
              sessionProjectionSeqs: {
                ...state.sessionProjectionSeqs,
                [sessionId]: { ...state.sessionProjectionSeqs[sessionId], [key]: seq },
              }
            }),
          }
        }
        const running = sessionRunningForMuxFrame(frame)
        const seq = frame.payload.event?.seq
        // A new follow may start below the previous cursor after a rollback.
        // Enforce ordering within this read without clearing UI state on a failed read.
        const pending = runtime.pendingFollow
        const follow = pending && pending.sessionId === sessionId && pending.current() ? pending : undefined
        const previousLifecycle = sessionId === undefined || (follow && !follow.hasLifecycle)
          ? undefined : state.sessionLifecycles[sessionId]
        if (running !== undefined && seq !== undefined && previousLifecycle !== undefined && seq < previousLifecycle.seq) return {}
        // A live retry can arrive before the initial history read resolves.
        const event = frame.payload.type === 'session/event' ? frame.payload.event : undefined
        const retryBase = previousLifecycle ?? (event?.type === 'llm/retry' && state.selectedSession?.sessionId === sessionId
          && state.selectedSession?.running ? { running: true, seq: -1 } : undefined)
        const retryLifecycle = retryBase !== undefined && running === undefined && event !== undefined
          ? withModelRetry(retryBase, event) : retryBase
        if (follow && event) {
          if (running !== undefined || retryLifecycle !== retryBase) follow.hasLifecycle = true
          if (event.type === 'assistant/chunk' || event.type === 'assistant/attempt-abandoned'
            || event.type === 'assistant/message' || event.type === 'turn/end') follow.deltas.push({ event })
        }
        const releasePrompt = state.busyAction === 'send-message'
          && sessionId !== undefined
          && state.selectedSession?.sessionId === sessionId
          && (isHarnessPromptStarted(frame) || running !== undefined)
        // Row status marks mirror the official session dots: a finished turn
        // leaves a "done" reminder (green) until the session is opened; a failed
        // turn leaves the red mark instead.
        const isTurnEnd = running === false && frame.payload.event?.type === 'turn/end'
        const turnReason = isTurnEnd ? frame.payload.event?.data.reason : undefined
        const isStoppedTurn = isTurnEnd && (isRecord(turnReason)
          ? turnReason.kind === 'aborted' || turnReason.kind === 'interrupted'
          : turnReason === 'aborted' || turnReason === 'interrupted')
        const finishedMark = running === undefined ? undefined
          : running ? undefined
            : isRecord(turnReason) && (turnReason.kind === 'failed' || turnReason.kind === 'error') ? 'failed' as const
              : turnReason === undefined ? undefined : 'completed' as const
        const updateRunning = (session: RemoteSession): RemoteSession => (
          sessionId !== undefined && running !== undefined && session.sessionId === sessionId
            ? { ...session, running }
            : session
        )
        let nextMessages = applyMuxFrameToMessages(state.messages, frame)
        if (isTurnEnd && sessionId !== undefined) {
          const currentSession = state.sessions.find(item => item.sessionId === sessionId)
            ?? (state.selectedSession?.sessionId === sessionId ? state.selectedSession : undefined)
          const inboxSnapshot = currentSession?.projections?.values?.inbox
          if (isStoppedTurn || finishedMark === 'failed') {
            const sessionItems = nextMessages[sessionId] ?? []
            const settled = settleOrphanedQueuedItems(
              sessionItems,
              inboxSnapshot === undefined ? undefined : inboxRpcIds(inboxSnapshot),
            )
            if (settled !== sessionItems) {
              nextMessages = { ...nextMessages, [sessionId]: settled }
            }
          }
        }
        return {
          messages: nextMessages,
          ...(sessionId !== undefined && retryLifecycle !== undefined && retryLifecycle !== retryBase
            ? { sessionLifecycles: { ...state.sessionLifecycles, [sessionId]: retryLifecycle } } : {}),
          ...(sessionId === undefined || running === undefined ? {} : {
            sessions: state.sessions.map(updateRunning),
            selectedSession: state.selectedSession === undefined ? undefined : updateRunning(state.selectedSession),
            ...(seq === undefined ? {} : {
              sessionLifecycles: {
                ...state.sessionLifecycles,
                [sessionId]: {
                  seq,
                  running,
                  ...(running && frame.payload.event?.time ? { startedAt: frame.payload.event.time } : {}),
                  ...(frame.payload.event?.data.turn === undefined ? {} : { turn: String(frame.payload.event.data.turn) }),
                  ...(finishedMark === undefined ? {} : { finished: finishedMark }),
                },
              }
            }),
          }),
          ...(releasePrompt ? { busyAction: undefined } : {}),
        }
      })
    },

    handleCodexFrame(frame) {
      get().handleCodexFrames([frame])
    },

    handleCodexFrames(frames) {
      const timeline = runtime.activeCodexTimeline
      if (timeline === undefined) return
      let next = timeline
      const snapshots: { turnId: string; items: unknown[] }[] = []
      let framePermission: ReturnType<typeof codexPermissionPresetFromResponse> | null
      let codexUsage: ReturnType<typeof parseCodexTokenUsage>
      for (const frame of frames) {
        const params = record(frame.params)
        if (params.threadId === undefined || params.threadId === timeline.session.nativeId) {
          if (frame.method === 'turn/started' || frame.method === 'turn/completed') {
            const turn = record(params.turn)
            if (typeof turn.id === 'string' && Array.isArray(turn.items) && turn.items.length > 1) {
              snapshots.push({ turnId: turn.id, items: turn.items })
            }
          }
          if (frame.method === 'thread/settings/updated') framePermission = codexPermissionPresetFromResponse(params) ?? null
          if (frame.method === 'thread/closed' || (frame.method === 'thread/status/changed' && record(params.status).type === 'notLoaded')) {
            framePermission = null
          }
        }
        if (frame.method === 'thread/tokenUsage/updated') {
          // CodeX sessions stream the raw app-server frames to this client;
          // usage never enters the timeline reducer, so it is folded into the
          // session projections here — same shapes the other backends publish.
          codexUsage = parseCodexTokenUsage(frame.params) ?? codexUsage
        }
        if (frame.method === 'turn/completed') {
          const turnId = stringValue(record(record(frame.params).turn).id)
          if (turnId !== undefined) runtime.markCodexTurnCompleted(next.session.nativeId, turnId)
        } else if (frame.method === 'thread/status/changed') {
          const status = record(record(frame.params).status)
          if ((status.type === 'idle' || status.type === 'systemError') && next.activeTurnId !== undefined) {
            runtime.markCodexTurnCompleted(next.session.nativeId, next.activeTurnId)
          }
        }
        next = reduceCodexTimelineFrame(next, frame)
      }
      // Unknown notifications (heartbeats, etc.) do not invalidate the
      // list. Publish an ordered burst once rather than synchronously per delta.
      if (next === timeline && framePermission === undefined && codexUsage === undefined) return
      runtime.activeCodexTimeline = next
      const previousItems = new Map(timeline.items.map(item => [item.id, item]))
      const live = codexItemsToChat(next.items.filter(item => previousItems.get(item.id) !== item))
      set(state => {
        const current = state.sessions.find(item => item.sessionId === next.session.id)
          ?? state.selectedSession
        if (current === undefined || current.backend !== 'codex') return {}
        const updated = updateCodexSession(current, next.session, timeline.session)
        const session = framePermission === undefined
          ? updated
          : withCodexPermission(updated, framePermission ?? undefined)
        const messages = mergeCodexLive(state.messages[session.sessionId] ?? [], live)
        if (live.length > 0) {
          for (const snapshot of snapshots) orderCodexTurn(messages, snapshot.turnId, snapshot.items)
        }
        const withUsage = codexUsage === undefined ? session : {
          ...session,
          projections: {
            ...session.projections,
            values: {
              ...session.projections?.values,
              tokenUsage: codexUsage.tokenUsage,
              // Explicit null clears a stale window share: projection stores
              // merge values, so omission would keep the previous reading.
              contextPressure: codexUsage.contextPressure ?? null,
            },
          },
        }
        return {
          sessions: state.sessions.map(item => item.sessionId === session.sessionId ? withUsage : item),
          selectedSession: state.selectedSession?.sessionId === session.sessionId ? withUsage : state.selectedSession,
          ...(live.length === 0 ? {} : { messages: {
            ...state.messages,
            [session.sessionId]: messages,
          } }),
        }
      })
    },

    handleCursorFrame(frame) {
      handleCursorFrames([frame])
    },

    handleCursorFrames,
  }
}

function acpPromptFailureMessage(
  backend: RemoteSession['backend'],
  update: Record<string, unknown> | undefined,
): string {
  const fallback = acpUnavailableMessage(backend)
  const code = typeof update?.code === 'string' && update.code.trim().length > 0 ? update.code.trim() : undefined
  const message = typeof update?.message === 'string' && update.message.trim().length > 0 ? update.message.trim() : undefined
  const upstream = isRecord(update?.error) ? update.error : undefined
  const upstreamMessage = typeof upstream?.message === 'string' && upstream.message.trim().length > 0
    ? upstream.message.trim()
    : typeof upstream?.reason === 'string' && upstream.reason.trim().length > 0
      ? upstream.reason.trim()
      : undefined
  const detail = message ?? upstreamMessage
  if (code === undefined && detail === undefined) return fallback
  const err = Object.assign(new Error(detail ?? fallback), code === undefined ? {} : { code })
  const resolved = friendlyError(err)
  if (code !== undefined && resolved === fallback && detail === undefined && code !== 'CURSOR_UNAVAILABLE') {
    return `${fallback} (${code})`
  }
  return resolved
}
