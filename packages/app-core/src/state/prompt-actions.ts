import { triggerLightHaptic } from '../ui/haptics'
import { friendlyError, isApprovalNotFoundError, isQueueItemNotFoundError } from '../lib/errors'
import { strings as zhCN } from '../locales/i18n'
import { codexGoalFrame, codexThreadId, readCodexHistoryPage } from '../services/codex'
import { cursorNativeId } from '../services/cursor'
import { isAcpManagedBackend } from '../lib/workspace-key'
import type { RemoteSession } from '../types'
import { acpClientForBackend } from './acp-backend-helpers'
import { findQuestion, inboxQueuedItems, mapApprovalOutcome, mapQuestionAnswered, removeInboxQueueItem } from './message-helpers'
import {
  dispatchAcpPrompt,
  dispatchCodexPrompt,
  dispatchHarnessPrompt,
  hasPendingHarnessCommand,
  prepareOptimisticPrompt,
  rollbackFailedSend,
  tryDispatchSlashCommand,
  updateCodexGoal,
  validateSendPreconditions,
} from './prompt-dispatch'
import type { SessionAccess } from './session-runtime'
import { withActiveCodexTurn } from './session-state'
import type { AppState } from './store-state'

/** Prompt actions use the store's single connection/session runtime. */
export function createPromptActions(access: SessionAccess): Pick<AppState,
  'sendMessage' | 'updateCodexGoal' | 'updateQueueItem' | 'retrySendMessage' | 'stopSession' | 'respondApproval' | 'holdQuestionTimeout' | 'respondQuestion'> {
  const { get, set, runtime } = access
  let stopOperation = 0
  let cancelRequested: AppState['pendingHarnessCommand']
  const isCurrentHapticTarget = (sessionId: string, connectionGeneration: number, sessionLoadGeneration: number) =>
    runtime.connectionGeneration === connectionGeneration
    && runtime.sessionLoadGeneration === sessionLoadGeneration
    && get().selectedSession?.sessionId === sessionId
  return {
    updateCodexGoal: (sessionId, update) => updateCodexGoal(access, sessionId, update),

    async sendMessage(input, images = [], reuseRpcId, files = []) {
      const target = validateSendPreconditions(access, input, images, files)
      if (target === undefined) return 'rejected'
      const { session, text } = target
      const commandPromise = tryDispatchSlashCommand(access, session, text, images, files)
      if (commandPromise !== undefined) return await commandPromise
      const prepared = prepareOptimisticPrompt(access, session, text, images, reuseRpcId, files)
      try {
        if (session.backend === 'codex') {
          return await dispatchCodexPrompt(access, session, text, images, prepared.optimistic.id)
        }
        if (isAcpManagedBackend(session.backend)) {
          return await dispatchAcpPrompt(access, session, session.backend, text, images, prepared)
        }
        return await dispatchHarnessPrompt(access, session, text, images, prepared)
      } catch (error) {
        return rollbackFailedSend(access, session, prepared.optimistic.id, error)
      }
    },

    async updateQueueItem(itemId, action, rpcId) {
      runtime.flushPendingMuxFrames()
      const session = get().selectedSession
      // Harness rows may carry `backend: undefined`; only the explicit non-harness
      // backends lack queue actions. The previous strict `'harness'` check silently
      // short-circuited every plain harness session — the queue buttons did
      // nothing with no error.
      if (session === undefined || (session.backend !== undefined && session.backend !== 'harness')
        || get().connection.phase !== 'connected') return false
      const generation = runtime.connectionGeneration
      let notFound = false
      try {
        await runtime.connection.requireProxy().sessionUpdateQueue(session.sessionId, itemId, { kind: action })
      } catch (error) {
        if (generation !== runtime.connectionGeneration) return false
        if (!isQueueItemNotFoundError(error)) {
          set({ error: friendlyError(error) })
          return false
        }
        notFound = true
      }
      if (generation !== runtime.connectionGeneration) return false
      // Settle the matching local optimistic row together with the Host queue:
      // the dock lists local `queued` rows the inbox has not adopted, so without
      // this the steered/removed item is immediately re-listed from local state
      // and the buttons look like no-ops. A confirmed steer hands the row back
      // to the timeline awaiting its echo (only a missing queue entry is
      // unconfirmed); remove retires it quietly and prunes the stale inbox entry.
      set(state => {
        const currentSession = state.selectedSession?.sessionId === session.sessionId
          ? state.selectedSession
          : state.sessions.find(item => item.sessionId === session.sessionId)
        const currentInbox = currentSession?.projections?.values?.inbox
        const effectiveRpcId = rpcId ?? inboxQueuedItems(currentInbox).find(item => item.id === itemId)?.rpcId
        const prunedInbox = removeInboxQueueItem(currentInbox, itemId, effectiveRpcId)
        const inboxChanged = prunedInbox !== currentInbox
        const updateSession = (item: RemoteSession): RemoteSession => item.sessionId !== session.sessionId ? item : {
          ...item,
          projections: {
            ...item.projections,
            values: {
              ...item.projections?.values,
              inbox: prunedInbox,
            },
          },
        }
        const nextSendState = action === 'remove'
          ? 'canceled' as const
          : notFound ? 'unconfirmed' as const : undefined
        const existingMessages = state.messages[session.sessionId] ?? []
        let messagesChanged = false
        const nextMessages = effectiveRpcId === undefined ? existingMessages : existingMessages.map(item => {
          if (item.kind === 'message' && item.requestRpcId === effectiveRpcId && item.id.startsWith('local:')
            && item.nativeSeq === undefined && item.sendState !== 'failed' && item.sendState !== 'canceled') {
            messagesChanged = true
            return { ...item, queuedAdopted: true, sendState: nextSendState, sendError: undefined }
          }
          return item
        })
        if (!inboxChanged && !messagesChanged) return {}
        return {
          ...(inboxChanged ? {
            sessions: state.sessions.map(updateSession),
            selectedSession: state.selectedSession === undefined ? undefined : updateSession(state.selectedSession),
          } : {}),
          ...(messagesChanged ? {
            messages: {
              ...state.messages,
              [session.sessionId]: nextMessages,
            },
          } : {}),
        }
      })
      return true
    },

    async retrySendMessage(itemId) {
      runtime.flushPendingMuxFrames()
      const state = get()
      if (state.busyAction !== undefined) return false
      const session = state.selectedSession
      if (session === undefined) return false
      const row = (state.messages[session.sessionId] ?? []).find(item => item.id === itemId)
      if (row?.kind !== 'message' || (row.sendState !== 'failed' && row.sendState !== 'unconfirmed') || row.requestRpcId === undefined) return false
      // Reuse the original request rpcId: a prompt the Host already accepted
      // (unconfirmed outcome) must not be executed twice where the Host dedupes.
      return (await get().sendMessage(row.text, row.promptImages ?? [], row.requestRpcId, row.files)) === 'sent'
    },

    async stopSession() {
      const state = get()
      const { selectedSession: session, pendingHarnessCommand: command } = state
      if (session === undefined || state.acpReadOnlySessionId === session.sessionId || state.busyAction === 'stop-session') return

      // Pick the target before any await. A failed or unconfirmed cancellation
      // must never turn into a stop request for whichever chat is now open.
      if (command?.kind === 'compaction' && hasPendingHarnessCommand(state, runtime)) {
        // The tracker owns persistence. A session-only lookup could race a
        // subsequent compaction and overwrite or remove its recovery record.
        if (!command.operationId) {
          set({ error: zhCN.runtime.compactionCancelUnconfirmed })
          return
        }
        if (cancelRequested === command) return
        cancelRequested = command
        const current = () => {
          const latest = get()
          return latest.pendingHarnessCommand === command && hasPendingHarnessCommand(latest, runtime)
        }
        try {
          const status = await runtime.connection.requireProxy().cancelCompaction(command.sessionId, command.operationId)
          if (!current()) return
          if (status?.sessionId !== command.sessionId || status.operationId !== command.operationId || status.state === 'unconfirmed') {
            set({ error: zhCN.runtime.compactionCancelUnconfirmed })
            return
          }
          set({
            ...(get().error === zhCN.runtime.compactionCancelUnconfirmed ? { error: undefined } : {}),
            commandResult: {
              sessionId: command.sessionId,
              text: status.message?.trim()
                || (status.state === 'cancelled' ? 'Compaction cancelled.' : `Compaction ${status.state}.`),
            },
          })
        } catch {
          if (current()) set({ error: zhCN.runtime.compactionCancelUnconfirmed })
        }
        return
      }
      const operation = ++stopOperation
      const connectionGeneration = runtime.connectionGeneration
      const sessionGeneration = runtime.sessionLoadGeneration
      const current = () => runtime.connectionGeneration === connectionGeneration
        && runtime.sessionLoadGeneration === sessionGeneration
        && get().selectedSession?.sessionId === session.sessionId
      set({ busyAction: 'stop-session', error: undefined })
      try {
        if (session.backend === 'codex') {
          const threadId = codexThreadId(session)
          const client = runtime.connection.requireCodex()
          runtime.flushPendingCodexFrames()
          const timeline = runtime.activeCodexTimeline?.session.nativeId === threadId
            ? runtime.activeCodexTimeline : undefined
          let turnId = timeline?.activeTurnId
          let goalActive = timeline?.session.goalActive === true || timeline?.session.goal?.status === 'active'
          if (turnId === undefined && !goalActive) {
            const history = await readCodexHistoryPage(client, threadId, undefined, 1)
            if (!current()) return
            turnId = history.activeTurnId
            goalActive = history.goalActive === true
          }
          if (goalActive) {
            // Stop automatic continuation before interrupting its current turn.
            // Between turns there is no turnId, but pausing the Goal still stops work.
            const before = runtime.activeCodexTimeline?.session.goal
            const goal = await client.setGoal(threadId, { status: 'paused' })
            if (!current()) return
            runtime.flushPendingCodexFrames()
            if (runtime.activeCodexTimeline?.session.goal === before) {
              get().handleCodexFrame(codexGoalFrame(threadId, goal))
            }
            // A new turn may have started while the pause request was in flight.
            // Read Host truth once; never retry the pause or an uncertain interrupt.
            const history = await readCodexHistoryPage(client, threadId, undefined, 1)
            if (!current()) return
            runtime.flushPendingCodexFrames()
            turnId = history.activeTurnId
          }
          if (turnId !== undefined && runtime.isCodexTurnCompleted(threadId, turnId)) turnId = undefined
          if (turnId === undefined) {
            if (goalActive) return
            throw new Error(zhCN.runtime.codexTurnUnavailable)
          }
          if (runtime.activeCodexTimeline?.session.nativeId === threadId) {
            runtime.activeCodexTimeline = withActiveCodexTurn(runtime.activeCodexTimeline, turnId)
          }
          await client.interrupt(threadId, turnId)
        } else if (isAcpManagedBackend(session.backend)) {
          runtime.flushPendingCursorFrames()
          const acpClient = acpClientForBackend(runtime.connection, session.backend)
          await acpClient.cancel(cursorNativeId(session))
          set(state => ({
            sessions: state.sessions.map(item => item.sessionId === session.sessionId ? { ...item, running: false } : item),
            selectedSession: state.selectedSession?.sessionId === session.sessionId
              ? { ...state.selectedSession, running: false }
              : state.selectedSession,
          }))
        } else {
          await runtime.connection.requireProxy().sessionCancel(session.sessionId)
        }
      } catch (error) {
        if (current()) set({ error: friendlyError(error) })
      } finally {
        if (operation === stopOperation && get().busyAction === 'stop-session') set({ busyAction: undefined })
      }
    },

    async respondApproval(itemId, outcome, sessionId) {
      runtime.flushPendingMuxFrames()
      runtime.flushPendingCursorFrames()
      const connectionGeneration = runtime.connectionGeneration
      const sessionLoadGeneration = runtime.sessionLoadGeneration
      set({ busyAction: `approval:${itemId}`, error: undefined })
      const item = get().messages[sessionId]?.find(value => value.kind === 'approval' && value.id === itemId)
      try {
        if (item?.kind !== 'approval') {
          throw new Error(zhCN.runtime.openSessionFirst)
        }
        const session = get().sessions.find(value => value.sessionId === item.sessionId) ?? get().selectedSession
        if (session?.backend === 'codex') {
          await runtime.connection.requireCodex().respond(item.approvalId, outcome === 'allowed-once' ? 'accept' : 'decline')
        } else if (isAcpManagedBackend(session?.backend)) {
          const acpClient = acpClientForBackend(runtime.connection, session.backend)
          await acpClient.respond(
            item.approvalId,
            outcome === 'allowed-once' ? 'allow-once' : 'reject-once',
          )
        } else {
          if (item.frameRpcId === undefined) throw new Error(zhCN.runtime.openSessionFirst)
          await runtime.connection.requireProxy().respondApproval(item.frameRpcId, item.sessionId, item.approvalId, outcome)
        }
        set(state => ({
          messages: mapApprovalOutcome(state.messages, item.sessionId, itemId, outcome),
          busyAction: undefined,
        }))
        if (isCurrentHapticTarget(item.sessionId, connectionGeneration, sessionLoadGeneration)) triggerLightHaptic()
      } catch (error) {
        if (isApprovalNotFoundError(error)) {
          set(state => {
            const messages = mapApprovalOutcome(state.messages, sessionId, itemId, 'unavailable')
            return { messages, busyAction: undefined, error: messages === state.messages ? state.error : friendlyError(error) }
          })
          return
        }
        set({ busyAction: undefined, error: friendlyError(error) })
      }
    },

    holdQuestionTimeout(itemId) {
      const item = findQuestion(get().messages, itemId)
      if (!item?.frameRpcId || item.callId !== undefined || item.outcome !== undefined
        || item.questionState !== 'open' || get().selectedSession?.sessionId !== item.sessionId) return
      try {
        void runtime.connection.requireProxy().holdQuestionTimeout(item.frameRpcId, item.sessionId).catch(() => undefined)
      } catch {
        // A disconnect leaves the Host countdown authoritative.
      }
    },
    async respondQuestion(itemId, selected, custom) {
      runtime.flushPendingMuxFrames()
      runtime.flushPendingCursorFrames()
      const connectionGeneration = runtime.connectionGeneration
      const sessionLoadGeneration = runtime.sessionLoadGeneration
      set({ busyAction: `question:${itemId}`, error: undefined })
      try {
        const item = findQuestion(get().messages, itemId)
        if (item === undefined || item.frameRpcId === undefined) {
          throw new Error(zhCN.runtime.openSessionFirst)
        }
        const answers = item.questions.map(question => {
          const freeText = custom?.[question.id]?.trim()
          return {
            id: question.id,
            selected: selected[question.id] ?? [],
            // Official answer shape carries `custom`; keep it out when empty.
            ...(freeText === undefined || freeText.length === 0 ? {} : { custom: freeText }),
          }
        })
        const session = get().sessions.find(value => value.sessionId === item.sessionId) ?? get().selectedSession
        if (isAcpManagedBackend(session?.backend)) {
          const acpClient = acpClientForBackend(runtime.connection, session.backend)
          await acpClient.respond(item.frameRpcId, 'allow-once', { answers })
          set(state => ({
            messages: mapQuestionAnswered(state.messages, itemId),
            busyAction: undefined,
          }))
        } else {
          const proxy = runtime.connection.requireProxy()
          await proxy.respondQuestion(item.frameRpcId, item.sessionId, { answers })
          set(state => ({
            messages: item.callId === undefined ? mapQuestionAnswered(state.messages, itemId) : state.messages,
            busyAction: undefined,
          }))
        }
        if (isCurrentHapticTarget(item.sessionId, connectionGeneration, sessionLoadGeneration)) triggerLightHaptic()
      } catch (error) {
        set({ busyAction: undefined, error: friendlyError(error) })
      }
    },
  }
}
