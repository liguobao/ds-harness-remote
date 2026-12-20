import type { CodexTimelineState } from '@ds-harness-remote/client-core'
import { browseKey, browseScope, saveSessionMessagesSnapshot } from '../services/browse-memory'
import { codexThreadId, readCodexHistoryPage } from '../services/codex'
import type { ChatItem, RemoteSession } from '../types'
import { foldHistory, settleTurnItems } from './event-reducer'
import { isTerminalLocalMessage, mergeHistoryAndLive, oldestSeq, reuseUnchangedChatItems } from './message-helpers'
import type { SessionAccess } from './session-runtime'
import { withActiveCodexTurn } from './session-state'

/** Trigger read-only Codex reconciliation after a catalog refresh when a live subscription may have missed turn completion. */
export function reconcileCodexSessionIfNeeded(
  access: SessionAccess,
  selected: RemoteSession,
  previousSelected?: RemoteSession,
): void {
  const { get, runtime } = access
  if (
    runtime.activeCodexStream !== undefined
    && get().codexReadySessionId === selected.sessionId
    && ((previousSelected?.sessionId === selected.sessionId && previousSelected.running)
      || selected.running
      || runtime.activeCodexTimeline?.activeTurnId !== undefined)
  ) {
    void reconcileActiveCodexSession(access, selected, runtime.connectionGeneration)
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
  const timelineAtRead = runtime.activeCodexTimeline
  const sessionGeneration = runtime.sessionLoadGeneration
  const messagesAtRead = get().messages[target.sessionId]
  const threadId = codexThreadId(target)
  let history: Awaited<ReturnType<typeof readCodexHistoryPage>>
  try {
    history = await readCodexHistoryPage(runtime.connection.requireCodex(), threadId, undefined, 16)
  } catch {
    return
  }
  runtime.flushPendingCodexFrames()
  if (
    expectedGeneration !== runtime.connectionGeneration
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
  const oldest = oldestSeq(history.events)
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
      const olderPrefix = firstOverlapIdx > 0
        ? existing.slice(0, firstOverlapIdx).filter(item => !(item.kind === 'message' && item.streaming))
        : []
      retainedOlderPrefix = olderPrefix.length > 0
      const tailExisting = firstOverlapIdx >= 0 ? existing.slice(firstOverlapIdx) : existing
      const preserved = tailExisting.filter(item => isTerminalLocalMessage(item))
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
