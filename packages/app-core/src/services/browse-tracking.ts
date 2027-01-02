import { isAcpManagedBackend } from '../lib/workspace-key'
import { strings } from '../locales/i18n'
import { resolveSessionDisplayTitle, resolveSubagentRosterTitle } from '../screens/session-title'
import { AppState, Platform } from 'react-native'
import { deriveLegacyAttentionItems, selectViewingUnreadItemIds, useAttentionStore } from '../state/attention-store'
import { isBareSessionId } from '../state/attention-text'
import { useBotTeamStore } from '../state/bot-store'
import { useAppStore } from '../state/store'
import type { AppState as StoreAppState } from '../state/store-state'
import type { AgentBackend, ChatItem, RemoteSession, ToolActivity } from '../types'
import { browseKey, browseScope, getHandoffOrigin, useBrowseMemory, updateBrowseEntry, saveBrowseCatalog, browsePreference, flushBrowseMemory } from './browse-memory'
import { foregroundService } from './foreground-service'
import { createLiveSurfaceController } from './live-surface'

/**
 * Whether the conversation detail pane is actually on screen: the chat route
 * is the active screen and the session-list drawer is not covering it (in
 * split-nav the detail stays visible beside the list). Reported by
 * ChatScreen and defaults to false, so a finished turn that lands while the
 * user is on the session list keeps its unread item — and its green
 * completed icon in the list — until the detail is opened and the reply
 * ending is actually seen.
 */
let conversationDetailVisible = false
let detailVisibilityListener: (() => void) | undefined

export function setConversationDetailVisible(visible: boolean): void {
  if (conversationDetailVisible === visible) return
  conversationDetailVisible = visible
  detailVisibilityListener?.()
}

function isItemWaitingInput(session: { backend?: AgentBackend }, item: ChatItem | undefined): boolean {
  if (!item) return false
  if (item.kind === 'approval') {
    if (item.outcome !== undefined) return false
    return session.backend === 'codex'
      || isAcpManagedBackend(session.backend)
      || item.frameRpcId !== undefined
  }
  if (item.kind === 'question') {
    if (item.outcome !== undefined) return false
    return item.questionState !== 'continued'
  }
  return false
}

/** Maps a backend identifier to the compact single-character badge shown in the live task notification. */
export function backendBadge(backend?: string): string {
  switch ((backend ?? '').trim().toLowerCase()) {
    case 'hermes': return 'H'
    case 'kimi': return 'K'
    case 'copilot': return 'G'
    case 'claude': return 'C'
    case 'codex': return 'X'
    case 'opencode': return 'O'
    case 'pi': return 'P'
    case 'cursor': return 'U'
    case 'antigravity': return 'A'
    case 'ds-bot': return 'B'
    default: return 'D'
  }
}

export interface LiveTaskSummary {
  hostId: string
  sessionId: string
  badge: string
  title: string
  statusText: string
  isWaitingInput: boolean
  updatedAtMs: number
  summary: string
  startedAtMs: number
  countText: string
}

interface LiveTaskEvaluationState {
  selectedDevice?: { deviceId: string }
  connection: { phase: string }
  sessions: StoreAppState['sessions']
  sessionLifecycles?: StoreAppState['sessionLifecycles']
  messages?: StoreAppState['messages']
  selectedSession?: { sessionId: string }
}

function taskPhase(state: LiveTaskEvaluationState, session: { sessionId: string; backend?: AgentBackend }) {
  const lifecycle = state.sessionLifecycles?.[session.sessionId]
  const sessionMessages = state.messages?.[session.sessionId] ?? []
  const pending = sessionMessages.find(item => isItemWaitingInput(session, item))
  const current = sessionMessages.filter(item => !item.turnEnd
    && (lifecycle?.turn === undefined || item.turn === lifecycle.turn))
  const tool = current.reverse().find((item): item is ToolActivity => item.kind === 'tool' && item.state === 'running')
  const thinking = current.some(item => item.kind === 'message' && item.streaming && item.streamingPhase === 'reasoning')
  const collaborating = state.sessions.some(child => child.parentSessionId === session.sessionId
    && (state.sessionLifecycles?.[child.sessionId]?.running ?? child.running))
  const labels = strings.comfort
  let statusText = labels.liveTaskRunning
  if (pending) statusText = pending.kind === 'question' ? labels.liveTaskQuestion : labels.liveTaskWaiting
  else if (tool?.toolKey === 'codex.compaction') statusText = labels.liveTaskCompaction
  else if (collaborating || tool?.toolKey === 'codex.subagent') statusText = labels.liveTaskCollaboration
  else if (tool) statusText = labels.liveTaskTool
  else if (thinking) statusText = labels.liveTaskThinking
  return { statusText, isWaitingInput: Boolean(pending), startedAtMs: lifecycle?.running && typeof lifecycle.startedAt === 'number' && lifecycle.startedAt > 0 ? lifecycle.startedAt : 0 }
}

export function pickActiveLiveTask(state: LiveTaskEvaluationState): LiveTaskSummary | undefined {
  const device = state.selectedDevice
  if (device === undefined || state.connection.phase !== 'connected' || !Array.isArray(state.sessions)) {
    return undefined
  }

  const lifecycles = state.sessionLifecycles ?? {}
  const messagesMap = state.messages ?? {}

  const candidates: {
    session: RemoteSession
    isWaitingInput: boolean
    active: boolean
    isSelected: boolean
    updatedAt: number
  }[] = []

  for (const session of state.sessions) {
    if (!session || typeof session.sessionId !== 'string') continue
    const active = Boolean(lifecycles[session.sessionId]?.running ?? session.running)
    const sessionMessages = messagesMap[session.sessionId] ?? []
    const isWaitingInput = sessionMessages.some(item => isItemWaitingInput(session, item))

    if (active || isWaitingInput) {
      candidates.push({
        session,
        isWaitingInput,
        active,
        isSelected: state.selectedSession?.sessionId === session.sessionId,
        updatedAt: typeof session.updatedAt === 'number' ? session.updatedAt : 0,
      })
    }
  }

  if (candidates.length === 0) return undefined

  candidates.sort((a, b) => {
    // 1. Waiting for input before running
    if (a.isWaitingInput !== b.isWaitingInput) {
      return a.isWaitingInput ? -1 : 1
    }
    // 2. Currently selected session before others
    if (a.isSelected !== b.isSelected) {
      return a.isSelected ? -1 : 1
    }
    // 3. Most recently updated session first
    return b.updatedAt - a.updatedAt
  })

  const top = candidates[0]!
  const sessionMessages = messagesMap[top.session.sessionId] ?? []
  let summary = ''
  for (let index = sessionMessages.length - 1; index >= 0; index -= 1) {
    const item = sessionMessages[index]
    if (item?.kind === 'message' && item.role === 'assistant' && typeof item.text === 'string' && item.text.trim().length > 0) {
      summary = item.text.trim()
      break
    }
  }
  summary = summary
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/^\s{0,3}#{1,6}\s+/gmu, '')
    .replace(/[`*_>#|]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 240)

  const badge = backendBadge(top.session.backend)
  const storeState = useAppStore.getState()
  const scopeDevice = storeState.selectedDevice?.deviceId === device.deviceId ? storeState.selectedDevice : undefined
  const originScope = storeState.config === undefined || scopeDevice === undefined
    ? undefined
    : browseScope({ config: storeState.config, selectedDevice: scopeDevice })
  const storedOrigin = originScope === undefined ? undefined : getHandoffOrigin(originScope, top.session.sessionId)
  const resolvedTitle = resolveSessionDisplayTitle(
    top.session,
    storedOrigin,
    sessionMessages,
  )
  const rosterTitle = resolvedTitle && resolvedTitle.length > 0 && !isBareSessionId(resolvedTitle, top.session.sessionId)
    ? undefined
    : resolveSubagentRosterTitle(top.session, state.sessions)
  const title = resolvedTitle && resolvedTitle.length > 0 && !isBareSessionId(resolvedTitle, top.session.sessionId)
    ? resolvedTitle
    : rosterTitle ?? strings.comfort.liveTaskDefaultTitle
  const detail = taskPhase(state, top.session)
  const count = candidates.filter(item => item.active && !item.session.parentSessionId && item.session.origin === undefined).length

  return {
    hostId: device.deviceId,
    sessionId: top.session.sessionId,
    badge,
    ...detail,
    countText: count > 1 ? strings.comfort.liveTaskCount(count) : '',
    title,
    updatedAtMs: typeof top.updatedAt === 'number' && top.updatedAt > 0 ? top.updatedAt : 0,
    summary,
  }
}

export function startBrowseTracking(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let previousCatalog: unknown, previousSessions: unknown, previousPinned: unknown, previousArchived: unknown, previousMessages: unknown, previousSelected: string | undefined
  let previousScope: string | undefined
  let previousUpdated = 0
  let disposed = false
  let observing = false
  const running = new Map<string, boolean>()
  const completedSessionIds = new Set<string>()
  let previousWorkspaceKey: string | undefined
  const liveSurface = createLiveSurfaceController()

  const observe = () => {
    if (observing) return
    observing = true
    try {
      observeInner()
    } finally {
      observing = false
    }
  }

  const onDetailVisibilityChange = () => {
    if (!disposed) observe()
  }
  detailVisibilityListener = onDetailVisibilityChange

  const observeInner = () => {
    const state = useAppStore.getState()
    const memory = useBrowseMemory.getState()
    const device = state.selectedDevice
    const connected = device !== undefined && state.connection.phase === 'connected'

    if (Platform.OS === 'android' && connected) {
      const sessionId = state.selectedSession?.sessionId
      const workspace = sessionId ? state.workspaces.find(item => item.sessionIds.includes(sessionId)) : undefined
      const label = workspace?.title?.trim() || workspace?.path?.split(/[/\\]/).filter(Boolean).pop() || ''
      const key = JSON.stringify([device.deviceId, label])
      if (key !== previousWorkspaceKey) {
        previousWorkspaceKey = key
        void foregroundService.setWorkspace(device.deviceId, label).catch(() => {
          if (previousWorkspaceKey === key) previousWorkspaceKey = undefined
        })
      }
    } else {
      previousWorkspaceKey = undefined
    }

    if (!connected || !memory.ready) {
      completedSessionIds.clear()
      running.clear()
      void liveSurface.sync({
        hostId: device?.deviceId,
        connected: false,
        appState: AppState.currentState,
        notificationsEnabled: memory.notifications,
        items: [],
        digest: null,
      })
      return
    }

    const scope = browseScope(state)
    if (
      previousScope !== scope
      || previousCatalog !== state.workspaces
      || previousSessions !== state.sessions
      || previousPinned !== state.pinnedSessionIds
      || previousArchived !== state.archivedSessionIds
    ) {
      previousScope = scope
      previousCatalog = state.workspaces
      previousSessions = state.sessions
      previousPinned = state.pinnedSessionIds
      previousArchived = state.archivedSessionIds
      saveBrowseCatalog(scope, state.workspaces, state.sessions, {
        pinnedSessionIds: state.pinnedSessionIds,
        archivedSessionIds: state.archivedSessionIds,
      })
    }

    const selected = state.selectedSession
    const selectedKey = selected === undefined ? undefined : browseKey(scope, selected.sessionId)
    const messages = selected === undefined ? undefined : state.messages[selected.sessionId]
    if (
      selected !== undefined
      && !state.busyAction?.startsWith('session:')
      && (previousSelected !== selectedKey || previousMessages !== messages || previousUpdated !== selected.updatedAt)
    ) {
      previousSelected = selectedKey
      previousMessages = messages
      previousUpdated = selected.updatedAt
      const entry = memory.entries[browseKey(scope, selected.sessionId)]
      updateBrowseEntry(scope, selected.sessionId, {
        session: selected,
        visitedAt: Date.now(),
        ...(entry?.position?.atBottom !== false && AppState.currentState === 'active' ? { seenAt: selected.updatedAt } : {}),
        ...(messages && messages.length > 0 ? { messages } : {}),
      })
      browsePreference({ last: { scope, deviceId: device.deviceId, sessionId: selected.sessionId } })
    }

    // Track confirmed running -> idle transitions for legacy Hosts without attention.inbox.v1.
    const watchedSessions = new Set<string>()
    for (const session of state.sessions ?? []) {
      const id = browseKey(scope, session.sessionId)
      const entry = memory.entries[id]
      const known = session.backend !== 'codex' || state.sessionLifecycles?.[session.sessionId] !== undefined
      const active = Boolean(state.sessionLifecycles?.[session.sessionId]?.running ?? session.running)
      const watched = Boolean(entry?.starred || entry?.visitedAt !== undefined || selected?.sessionId === session.sessionId)
      if (watched) watchedSessions.add(session.sessionId)
      if (known) {
        if (running.get(id) === true && !active) {
          completedSessionIds.add(session.sessionId)
        } else if (active) {
          completedSessionIds.delete(session.sessionId)
        }
        running.set(id, active)
      }
    }

    if (disposed) return

    const attentionStore = useAttentionStore.getState()
    if (!attentionStore.supported) {
      attentionStore.syncLegacyFallback({
        sessions: state.sessions,
        sessionLifecycles: state.sessionLifecycles,
        messages: state.messages,
        workspaces: state.workspaces,
        botState: useBotTeamStore.getState().state,
        completedSessionIds,
        handoffOrigins: memory.handoffOrigins?.[scope],
      })
    }

    const latestAttention = useAttentionStore.getState()
    const activeMode = memory.hostModes?.[scope] === 'bot' ? 'bot' : 'agent'
    const activeSessionId = activeMode === 'bot'
      ? useBotTeamStore.getState().session?.sessionId ?? selected?.sessionId
      : selected?.sessionId

    // Watching a reply finish in the detail pane marks its finished turns
    // read: this covers a turn that completes while the user is looking at
    // the conversation, and opening the session (the detail becomes visible
    // with the selected session behind it). While the session list covers
    // the detail the finished item stays unread so the list row keeps its
    // completed icon. The AppState gate additionally keeps a background
    // restore of the selected session from clearing unseen items.
    if (conversationDetailVisible && AppState.currentState === 'active' && activeSessionId !== undefined) {
      const viewingUnreadIds = selectViewingUnreadItemIds(latestAttention.items, {
        sessionId: activeSessionId,
        mode: activeMode,
      })
      if (viewingUnreadIds.length > 0) {
        void latestAttention.ackUnread(viewingUnreadIds)
      }
    }
    // ackUnread updates the store synchronously (optimistic removal), but
    // the attention subscription's re-observe is swallowed by the observing
    // gate above — re-read so liveSurface counts reflect the ack immediately.
    const refreshedAttention = useAttentionStore.getState()

    void liveSurface.sync({
      hostId: device.deviceId,
      hostName: device.name,
      connected: true,
      appState: AppState.currentState,
      notificationsEnabled: memory.notifications,
      activeSessionId,
      activeMode,
      localRunningItem: () => {
        const sessions = state.sessions.filter(session =>
          state.sessionLifecycles?.[session.sessionId]?.running === true
          && !refreshedAttention.items.some(item => item.sessionId === session.sessionId))
        if (!sessions.length) return undefined
        const runningItems = deriveLegacyAttentionItems({ sessions, sessionLifecycles: state.sessionLifecycles })
        return runningItems.find(item => item.sessionId === activeSessionId) ?? runningItems[0]
      },
      taskDetail: item => {
        if (item.mode !== 'agent') return undefined
        const session = state.sessions.find(row => row.sessionId === item.sessionId)
        return session ? taskPhase(state, session) : undefined
      },
      conversationTitle: item => {
        if (item.mode !== 'agent') return undefined
        const session = selected?.sessionId === item.sessionId
          ? selected
          : state.sessions.find(row => row.sessionId === item.sessionId)
        if (session === undefined) return undefined
        const title = resolveSessionDisplayTitle(
          session,
          memory.handoffOrigins?.[scope]?.[item.sessionId],
          state.messages[item.sessionId],
        )
        if (title !== undefined && title.length > 0 && !isBareSessionId(title, item.sessionId)) return title
        return resolveSubagentRosterTitle(session, state.sessions)
      },
      items: refreshedAttention.items,
      workspaces: state.workspaces,
      digest: refreshedAttention.digest,
      shouldNotifyItem: refreshedAttention.supported
        ? undefined
        : item => item.mode === 'bot' || watchedSessions.has(item.sessionId),
    })
  }

  const scheduleObserve = () => {
    if (timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      observe()
    }, 800)
  }

  const flushPendingObserve = () => {
    if (timer === undefined) return
    clearTimeout(timer)
    timer = undefined
    observe()
  }

  const heartbeat = Platform.OS === 'ios' ? setInterval(() => {
    if (AppState.currentState === 'active' && useAppStore.getState().connection.phase === 'connected') scheduleObserve()
  }, 60_000) : undefined
  const unsubscribeApp = useAppStore.subscribe((next, prev) => {
    if (
      !disposed
      && next?.connection?.phase === 'connected'
      && next.selectedDevice !== undefined
      && prev !== undefined
      && (next.pinnedSessionIds !== prev.pinnedSessionIds || next.archivedSessionIds !== prev.archivedSessionIds)
    ) {
      // Persist only changed catalog data immediately; leave notifications and
      // other expensive observation work on the existing coalesced path.
      if (useBrowseMemory.getState().ready && saveBrowseCatalog(
        browseScope(next), next.workspaces, next.sessions, {
          pinnedSessionIds: next.pinnedSessionIds,
          archivedSessionIds: next.archivedSessionIds,
        },
      )) void flushBrowseMemory()
    }
    scheduleObserve()
  })
  const unsubscribePreferences = useBrowseMemory.subscribe((next, prev) => {
    if (next.notifications !== prev.notifications) observe()
  })
  const unsubscribeBot = useBotTeamStore.subscribe(scheduleObserve)
  const unsubscribeAttention = useAttentionStore.subscribe((next, prev) => {
    if (next.items !== prev.items || next.digest !== prev.digest || next.supported !== prev.supported) {
      if (!disposed) observe()
    }
  })

  const background = AppState.addEventListener('change', phase => {
    if (phase === 'active') {
      scheduleObserve()
    } else {
      flushPendingObserve()
      void flushBrowseMemory()
    }
  })

  observe()

  return () => {
    if (heartbeat !== undefined) clearInterval(heartbeat)
    disposed = true
    if (detailVisibilityListener === onDetailVisibilityChange) detailVisibilityListener = undefined
    unsubscribeApp()
    unsubscribeBot()
    unsubscribePreferences()
    unsubscribeAttention()
    background.remove()
    flushPendingObserve()
    void flushBrowseMemory()
    completedSessionIds.clear()
    running.clear()
    void liveSurface.dispose()
  }
}
