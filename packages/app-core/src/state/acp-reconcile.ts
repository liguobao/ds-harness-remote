import { HISTORY_PAGE_SIZE } from '../lib/history-page-size'
import { cursorNativeId, finalizeAssistantLive, foldAcpHistory, mergeAcpHistoryAndLive, readAcpHistory, reconcileAcpCachedPrompts } from '../services/cursor'
import { browseScope, saveSessionMessagesSnapshot } from '../services/browse-memory'
import { isAcpManagedBackend } from '../lib/workspace-key'
import { settleTurnItems } from './event-reducer'
import { isPendingInteraction, isTerminalLocalMessage, prependHistory } from './message-helpers'
import { acpClientForBackend, cachedSnapshotItems, resolveAcpHistoryPage } from './session-actions'
import type { SessionAccess } from './session-runtime'
import type { RemoteSession } from '../types'

/** Read-only recovery. Never restart the subscription or repeat the prompt. */
export async function reconcileAcpStream(
  { get, set, runtime }: SessionAccess,
  selected: RemoteSession,
  quietRead?: AbortSignal,
): Promise<void> {
  if (!isAcpManagedBackend(selected.backend) || !runtime.activeCursorStream) return
  const generation = runtime.connectionGeneration
  runtime.flushPendingCursorFrames()
  const stream = runtime.activeCursorStream
  const requestGeneration = ++runtime.acpReconcileGeneration
  const frameRevision = runtime.acpFrameRevision
  const sessionGeneration = runtime.sessionLoadGeneration
  const messagesAtRead = get().messages[selected.sessionId]
  const acpClient = acpClientForBackend(runtime.connection, selected.backend)
  const readOptions = acpClient.supportsHistoryPagination?.() ? { maxMessages: HISTORY_PAGE_SIZE } : undefined
  return readAcpHistory(acpClient, cursorNativeId(selected), selected.backend, quietRead, readOptions).then(details => {
    // Settle only if Host explicitly ended the turn, nothing streamed or mutated
    // messages while reading, and the stream/connection/session generation is unchanged.
    if (requestGeneration !== runtime.acpReconcileGeneration || quietRead?.aborted
      || details.running !== false || generation !== runtime.connectionGeneration || sessionGeneration !== runtime.sessionLoadGeneration
      || stream !== runtime.activeCursorStream || frameRevision !== runtime.acpFrameRevision
      || get().busyAction?.startsWith('session:') || get().busyAction === 'send-message'
      || get().messages[selected.sessionId] !== messagesAtRead
      || get().selectedSession?.sessionId !== selected.sessionId || get().connection.phase !== 'connected') return
    const folded = foldAcpHistory(details.events, selected.sessionId, messagesAtRead)
    const canPersistSnapshot = Boolean(get().config?.baseUrl && get().selectedDevice?.identityKey)
    const memoryScope = browseScope(get())
    set(state => {
      const active = state.selectedSession
      if (!active || active.sessionId !== selected.sessionId || state.messages[selected.sessionId] !== messagesAtRead) return {}
      const updated = { ...active, running: false }
      const existing = state.messages[selected.sessionId] ?? []
      // A shared daemon can persist the answer later than it emits chunks.
      // Never overwrite newer local output with a stale idle snapshot.
      if (quietRead && existing.some(isPendingInteraction)) return {}
      // Match accepted local prompts using the same predecessor/turn checks as
      // session open. A partial live bubble is not a completed reply anchor.
      const { confirmedIds, supersededIds } = reconcileAcpCachedPrompts(folded,
        existing.filter(item => item.kind !== 'message' || !item.streaming),
        {
          snapshotItems: cachedSnapshotItems,
          historyRunning: details.running,
          historyHasMore: details.hasMore,
        })
      const tail = folded.findLast(row => row.kind === 'message' && row.role === 'assistant')
      const covered = existing.every(item => {
        if (item.kind === 'tool' && item.state === 'running') {
          return folded.some(row => row.kind === 'tool' && (
            row.id === item.id
            || item.id.endsWith(`:${row.id}`)
            || (/^cursor-tool:acp-live:\d+:\d+$/u.test(item.id)
              && row.id.startsWith(`${item.id.split(':').at(-1)}:`)
              && (row.toolName === undefined || item.toolName === row.toolName))
          ))
        }
        if (item.kind !== 'message') return true
        if (item.id.startsWith('local:') && !isTerminalLocalMessage(item)) {
          return confirmedIds.has(item.id) || supersededIds.has(item.id)
        }
        if (item.id === 'cursor-user-live') {
          const prompt = folded.findLast(row => row.kind === 'message' && row.role === 'user')
          return prompt?.kind === 'message' && prompt.text.trim() === item.text.trim()
        }
        if (!item.streaming) return true
        return tail?.kind === 'message' && tail.role === item.role
          && tail.text.trimStart().startsWith(item.text.trimStart())
          && (!item.reasoning || tail.reasoning?.trimStart().startsWith(item.reasoning.trimStart()))
      })
      if (folded.length > 0 && (!quietRead || covered)) {
        // Host confirmed the turn ended and no live frames arrived while reading,
        // so the persisted transcript supersedes stale partial live/optimistic rows;
        // retain only terminal local rows and approval/question cards absent from history.
        const preserved = existing.filter(item =>
          isTerminalLocalMessage(item) || isPendingInteraction(item))
        const merged = settleTurnItems(mergeAcpHistoryAndLive(folded, preserved))
        const paged = resolveAcpHistoryPage(runtime.acpOlderHistory, selected.sessionId, merged, details, existing.length)
        const boundary = details.oldestSeq
        const older = details.hasMore && boundary !== undefined
          ? existing.filter(item => item.nativeSeq !== undefined && item.nativeSeq < boundary)
          : []
        const keepPage = older.length > 0 && boundary !== undefined && (state.oldestLoadedSeq === undefined || state.oldestLoadedSeq < boundary)
        if (canPersistSnapshot) saveSessionMessagesSnapshot(memoryScope, selected.sessionId, paged.tail)
        return {
          selectedSession: updated,
          sessions: state.sessions.map(item => item.sessionId === selected.sessionId ? updated : item),
          messages: { ...state.messages, [selected.sessionId]: keepPage ? prependHistory(older, paged.tail) : paged.tail },
          historyTurnIncomplete: false,
          historyHasMore: keepPage ? state.historyHasMore : paged.historyHasMore,
          oldestLoadedSeq: keepPage ? state.oldestLoadedSeq : paged.oldestLoadedSeq,
        }
      }
      // Backends without history replay (e.g. legacy Cursor) return empty events:
      // settle the active live rows in place instead of dropping earlier messages.
      const settled = settleTurnItems(finalizeAssistantLive(existing).map(item =>
        item.kind === 'tool' && item.state === 'running' ? { ...item, state: 'finished' as const } : item))
      if (canPersistSnapshot) saveSessionMessagesSnapshot(memoryScope, selected.sessionId, settled)
      return {
        selectedSession: updated,
        sessions: state.sessions.map(item => item.sessionId === selected.sessionId ? updated : item),
        messages: { ...state.messages, [selected.sessionId]: settled },
      }
    })
  })
}
