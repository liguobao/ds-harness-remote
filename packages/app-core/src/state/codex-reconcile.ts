import { HISTORY_PAGE_SIZE } from '../lib/history-page-size'
import type { CodexTimelineState } from '@ds-harness-remote/client-core'
import { browseKey, browseScope, saveSessionMessagesSnapshot } from '../services/browse-memory'
import { codexGoalFrame, codexThreadId, readCodexHistoryPage } from '../services/codex'
import type { ChatItem, HistoryEntry, RemoteSession } from '../types'
import { foldHistory, settleTurnItems } from './event-reducer'
import { isTerminalLocalMessage, mergeHistoryAndLive, oldestSeq, reuseUnchangedChatItems } from './message-helpers'
import type { SessionAccess } from './session-runtime'
import { stringValue, withActiveCodexTurn } from './session-state'

/** Match an acknowledged send whose live user echo was lost. The Host
 * projects user rows without a request ID, bounded by native turn events.
 * Align IDs before merging so history supplies order and keeps local files. */
function matchCodexHistoryPrompts(events: HistoryEntry[], history: ChatItem[], existing: ChatItem[]): ChatItem[] {
  const known = new Set(existing.map(item => item.id))
  const firstPrompts = new Map<string, number>()
  const promptTurns = new Map<number, string>()
  // A page may start mid-turn, with only the reply or end carrying its ID.
  const firstMarker = events.find(({ event }) => event.type === 'turn/start' || event.type === 'turn/end'
    || (event.type === 'assistant/message' && event.data.codexTurnId !== undefined))?.event
  let turnId = firstMarker?.type === 'turn/start' ? undefined
    : stringValue(firstMarker?.data.codexTurnId ?? firstMarker?.data.nativeTurnId)
  let sawStart = false
  for (const { event } of events) {
    if (event.type === 'turn/start') {
      turnId = stringValue(event.data.nativeTurnId)
      sawStart = true
    }
    if (event.type === 'turn/end') turnId = undefined
    if (event.type === 'user/message' && turnId !== undefined) {
      promptTurns.set(event.seq, turnId)
      if (sawStart && !firstPrompts.has(turnId)) firstPrompts.set(turnId, event.seq)
    }
  }
  return existing.map(local => {
    if (local.kind !== 'message' || local.role !== 'user' || !local.id.startsWith('local:')
      || !local.codexTurnId || local.sendState !== undefined) return local
    // History may omit the local image. Only a witnessed turn start identifies
    // its initial prompt unambiguously, even with later same-text steers.
    const first = local.submittedWhileIdle ? firstPrompts.get(local.codexTurnId) : undefined
    const echo = history.find(item => item.kind === 'message' && item.role === 'user'
      && item.nativeSeq !== undefined && promptTurns.get(item.nativeSeq) === local.codexTurnId
      && !known.has(item.id) && item.text === local.text
      && (first === undefined || item.nativeSeq === first)
      && ((item.images?.length ?? 0) === (local.images?.length ?? 0) || (first !== undefined && !item.images?.length)))
    if (echo === undefined) return local
    known.add(echo.id)
    return { ...local, id: echo.id }
  })
}

export function mergeCodexHistory(
  events: HistoryEntry[], history: ChatItem[], existing: ChatItem[],
  merge: (history: ChatItem[], existing: ChatItem[]) => ChatItem[],
): ChatItem[] {
  const pending = existing.some(item => item.kind === 'message' && item.id.startsWith('local:') && item.codexTurnId)
  // Match before filtering cached rows so an already seen ID cannot claim a later identical prompt.
  const matched = pending ? matchCodexHistoryPrompts(events, history, existing) : existing
  const merged = merge(history, matched)
  if (!pending) return merged
  // A short page can contain the reply without its prompt. Only a confirmed
  // turn/start belongs before the entire turn. A steer can follow earlier replies.
  for (const local of matched) {
    if (local.kind !== 'message' || !local.submittedWhileIdle || !local.codexTurnId
      || !local.id.startsWith('local:') || local.sendState !== undefined) continue
    const reply = merged.find(item => item.kind === 'message' && item.role === 'assistant'
      && item.codexTurnId === local.codexTurnId && item.nativeSeq !== undefined)
    if (reply?.turn === undefined) continue
    const start = merged.findIndex(item => item.turn === reply.turn)
    const index = merged.indexOf(local)
    if (index > start) {
      merged.splice(index, 1)
      merged.splice(start, 0, local)
    }
  }
  return merged
}

/** Refresh external Goal changes and missed turn completion after a catalog refresh, including idle threads. */
export function reconcileCodexSessionIfNeeded(
  access: SessionAccess,
  selected: RemoteSession,
  _previousSelected?: RemoteSession,
): void {
  const { get, runtime } = access
  if (
    runtime.activeCodexStream !== undefined
    && get().codexReadySessionId === selected.sessionId
  ) {
    void reconcileActiveCodexSession(access, selected, runtime.connectionGeneration)
  }
}

// A goal can change in another Codex client without a turn notification.
// Keep its read independent of history reconciliation: streaming message deltas
// must not discard a valid goal snapshot, but newer goal frames always win.
const goalReads = new WeakMap<SessionAccess['runtime'], object>()
async function reconcileCodexGoal(
  { get, runtime }: SessionAccess,
  target: RemoteSession,
  expectedGeneration: number,
): Promise<void> {
  const stream = runtime.activeCodexStream
  const generation = runtime.sessionLoadGeneration
  const threadId = codexThreadId(target)
  const before = runtime.activeCodexTimeline?.session.goal
  const request = {}
  goalReads.set(runtime, request)
  try {
    const goal = await runtime.connection.requireCodex().getGoal(threadId)
    runtime.flushPendingCodexFrames()
    if (goalReads.get(runtime) !== request
      || expectedGeneration !== runtime.connectionGeneration
      || generation !== runtime.sessionLoadGeneration
      || stream !== runtime.activeCodexStream
      || runtime.activeCodexTimeline?.session.nativeId !== threadId
      || runtime.activeCodexTimeline.session.goal !== before
      || get().selectedSession?.sessionId !== target.sessionId
      || get().connection.phase !== 'connected') return
    if (goal === before || (goal && before
      && goal.objective === before.objective && goal.status === before.status
      && goal.tokensUsed === before.tokensUsed && goal.tokenBudget === before.tokenBudget)) return
    get().handleCodexFrame(codexGoalFrame(threadId, goal))
  } catch {
    // An unavailable/failed read is not evidence that the goal was cleared.
  } finally {
    if (goalReads.get(runtime) === request) goalReads.delete(runtime)
  }
}

/** Synchronize both activeTurnId and idle status on a Codex timeline. */
export function syncActiveCodexTurn(
  timeline: CodexTimelineState,
  activeTurnId: string | undefined,
): CodexTimelineState {
  if (activeTurnId !== undefined) return withActiveCodexTurn(timeline, activeTurnId)
  const isBusy = timeline.session.status === 'running' || timeline.session.status === 'waiting'
  if (timeline.activeTurnId === undefined && !isBusy) return timeline
  return {
    ...timeline,
    activeTurnId: undefined,
    session: isBusy ? { ...timeline.session, status: 'idle' } : timeline.session,
  }
}

/**
 * Reconcile an open Codex subscription read-only against `dsh/sessionHistory`.
 * When `codex app-server` unloads an idle thread (`targeted_connections=0`),
 * mobile can miss `turn/completed` / `thread/status/changed` while keeping an
 * otherwise healthy encrypted transport and subscription open.
 */
export async function reconcileActiveCodexSession(
  { get, set, runtime }: SessionAccess,
  target: RemoteSession,
  expectedGeneration: number,
): Promise<void> {
  if (target.backend !== 'codex' || !runtime.connection.hasCodex()) return
  runtime.flushPendingCodexFrames()
  const stream = runtime.activeCodexStream
  if (stream === undefined) return
  const requestGeneration = ++runtime.codexReconcileGeneration
  void reconcileCodexGoal({ get, set, runtime }, target, expectedGeneration)
  const timelineAtRead = runtime.activeCodexTimeline
  const sessionGeneration = runtime.sessionLoadGeneration
  const messagesAtRead = get().messages[target.sessionId]
  const threadId = codexThreadId(target)
  let history: Awaited<ReturnType<typeof readCodexHistoryPage>>
  try {
    history = await readCodexHistoryPage(runtime.connection.requireCodex(), threadId, undefined, HISTORY_PAGE_SIZE)
  } catch {
    return
  }
  runtime.flushPendingCodexFrames()
  if (
    requestGeneration !== runtime.codexReconcileGeneration
    || expectedGeneration !== runtime.connectionGeneration
    || sessionGeneration !== runtime.sessionLoadGeneration
    || stream !== runtime.activeCodexStream
    || timelineAtRead !== runtime.activeCodexTimeline
    || get().busyAction?.startsWith('session:')
    || get().busyAction === 'send-message'
    || get().messages[target.sessionId] !== messagesAtRead
    || get().selectedSession?.sessionId !== target.sessionId
    || get().connection.phase !== 'connected'
  ) {
    return
  }
  const activeTurnId = history.activeTurnId !== undefined
    && !runtime.isCodexTurnCompleted(threadId, history.activeTurnId)
    ? history.activeTurnId
    : undefined
  const timeline = runtime.activeCodexTimeline
  const goalActive = history.goalActive ?? timeline?.session.goalActive
  if (timeline?.session.nativeId === threadId && timeline.session.goalActive !== goalActive) {
    runtime.activeCodexTimeline = { ...timeline, session: { ...timeline.session, goalActive } }
  }
  if (activeTurnId !== undefined) {
    if (runtime.activeCodexTimeline?.session.nativeId === threadId
      && runtime.activeCodexTimeline.activeTurnId === undefined) {
      runtime.activeCodexTimeline = syncActiveCodexTurn(runtime.activeCodexTimeline, activeTurnId)
    }
    set(state => {
      const active = state.selectedSession
      if (!active || active.sessionId !== target.sessionId) return {}
      const rowNeedsRunning = state.sessions.some(item => item.sessionId === target.sessionId && !item.running)
      if (active.running && !rowNeedsRunning) return {}
      const updated = { ...active, running: true }
      return {
        selectedSession: updated,
        sessions: state.sessions.map(item => item.sessionId === target.sessionId ? { ...item, running: true } : item),
      }
    })
    return
  }
  if (runtime.activeCodexTimeline?.session.nativeId === threadId) {
    runtime.activeCodexTimeline = syncActiveCodexTurn(runtime.activeCodexTimeline, undefined)
  }
  const folded = foldHistory(history.events, target.sessionId, true)
  const oldest = history.compactOldestSeq ?? oldestSeq(history.events)
  const canPersistSnapshot = Boolean(get().config?.baseUrl && get().selectedDevice?.identityKey)
  const memoryScope = browseScope(get())
  let applied = false
  let retainedOlderPrefix = false
  set(state => {
    const active = state.selectedSession
    if (!active || active.sessionId !== target.sessionId || state.messages[target.sessionId] !== messagesAtRead) return {}
    applied = true
    const running = goalActive === true
    const updated: RemoteSession = { ...active, running }
    const prevList = state.messages[target.sessionId]
    const existing = prevList ?? []
    let nextCandidate: ChatItem[]
    retainedOlderPrefix = false
    if (folded.length > 0) {
      const foldedSeqs = new Map(folded.map(item => [item.id, item.nativeSeq]))
      const firstOverlapIdx = existing.findIndex(item =>
        item.nativeSeq !== undefined && foldedSeqs.get(item.id) === item.nativeSeq)
      const olderPrefix = history.hasMore && firstOverlapIdx > 0
        ? existing.slice(0, firstOverlapIdx).filter(item => !isTerminalLocalMessage(item) && !(item.kind === 'message' && item.streaming))
        : []
      retainedOlderPrefix = olderPrefix.length > 0
      const preserved = existing.filter(item => isTerminalLocalMessage(item)
        || (item.kind === 'message' && item.role === 'assistant' && item.turnEnd !== undefined
          && item.nativeSeq !== undefined && foldedSeqs.get(item.id) === item.nativeSeq))
      nextCandidate = settleTurnItems([...olderPrefix, ...mergeHistoryAndLive(folded, preserved)])
    } else {
      nextCandidate = settleTurnItems(existing.map(item =>
        item.kind === 'message' && item.streaming ? { ...item, streaming: false }
          : item.kind === 'tool' && item.state === 'running' ? { ...item, state: 'finished' as const }
          : item))
    }
    const nextList = reuseUnchangedChatItems(prevList, nextCandidate)
    if (nextList !== prevList && canPersistSnapshot) {
      saveSessionMessagesSnapshot(memoryScope, target.sessionId, nextList)
    }
    return {
      selectedSession: updated,
      sessions: state.sessions.map(item => item.sessionId === target.sessionId ? { ...item, running } : item),
      ...(nextList === prevList ? {} : {
        messages: { ...state.messages, [target.sessionId]: nextList },
      }),
      ...(folded.length > 0 && !retainedOlderPrefix ? {
        historyHasMore: history.hasMore,
        oldestLoadedSeq: oldest,
      } : {}),
    }
  })
  if (applied && folded.length > 0 && !retainedOlderPrefix) {
    const pageScope = memoryScope + (get().compactHistory ? ':compact' : ':full')
    runtime.browsePages.set(browseKey(pageScope, target.sessionId), {
      oldestLoadedSeq: oldest,
      historyHasMore: history.hasMore,
    })
    if (runtime.browsePages.size > 32) runtime.browsePages.delete(runtime.browsePages.keys().next().value!)
  }
}
