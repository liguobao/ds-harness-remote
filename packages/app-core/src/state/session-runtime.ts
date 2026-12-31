import type { AgentAcpFrameData } from '@ds-harness-remote/protocol'
import { beginCatalogRefresh, catalogMutationVersion, mergeBackendPinnedSessionIds } from '../lib/session-backend'
import { loadAcpModels } from '../services/acp-models'
import type { AcpStream, CodexStream, CodexTimelineState } from '@ds-harness-remote/client-core'
import { isAcpManagedBackend, workspaceStableKey, type AcpCatalogFilterOptions, type AcpManagedBackend } from '../lib/workspace-key'
import { strings as zhCN } from '../locales/i18n'
import { loadAcpBackendCatalog, mergeAcpBackendCatalog } from '../services/acp-backends'
import * as browseMemory from '../services/browse-memory'
import { codexModelSelectionFromSession, loadCodexModels } from '../services/codex'
import { cursorNativeId } from '../services/cursor'
import { connectionLog } from '../services/connection-log'
import { AndroidRemoteRuntime } from '../services/remote-runtime'
import type { ChatItem, HistoryEntry, ModelSelection, MuxStreamFrame, RemoteSession, SessionModels, WorkspaceShortcut, WorkspaceView } from '../types'
import { acpClientForBackend, acpUnavailableMessage, hasAcpBackendFor } from './acp-backend-helpers'
import { reconcileAcpStream } from './acp-reconcile'
import type { StoreAccess } from './store-state'
import { AccountEffects } from './account-effects'

export interface SessionAccess extends StoreAccess {
  runtime: SessionRuntime
}

const MUX_FLUSH_MS = 100
const MUX_FLUSH_MAX = 250
const ACP_ACTIVE_UPDATE_KINDS = new Set([
  'agent_message_chunk',
  'agent_message',
  'agent_thought_chunk',
  'agent_thought',
  'tool_call',
  'tool_call_update',
  'user_message_chunk',
])

export function isAcpActiveUpdateKind(kind: string | undefined): boolean {
  return kind !== undefined && ACP_ACTIVE_UPDATE_KINDS.has(kind)
}

function shouldFlushCursorFrameImmediately(
  frame: AgentAcpFrameData,
  selectedSession: RemoteSession | undefined,
): boolean {
  try {
    const rawFrame = frame?.frame as unknown
    if (rawFrame === null || typeof rawFrame !== 'object' || Array.isArray(rawFrame)) return false
    const inner = rawFrame as Record<string, unknown>
    const method = typeof inner.method === 'string' ? inner.method : undefined
    if (method === 'session/request_permission' || method === 'cursor/ask_question' || method === 'cursor/create_plan') {
      return true
    }
    if (method !== 'session/update') return false
    const rawParams = inner.params
    if (rawParams === null || typeof rawParams !== 'object' || Array.isArray(rawParams)) return false
    const params = rawParams as Record<string, unknown>
    const rawUpdate = params.update
    const update = rawUpdate !== null && typeof rawUpdate === 'object' && !Array.isArray(rawUpdate)
      ? rawUpdate as Record<string, unknown>
      : params
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : undefined
    if (kind === 'prompt_completed' || kind === 'prompt_failed') return true
    return selectedSession !== undefined && !selectedSession.running && isAcpActiveUpdateKind(kind)
  } catch {
    return false
  }
}
const RECENT_WORKSPACE_LIMIT = 3
const CATALOG_SYNC_DEBOUNCE_MS = 300
const ACP_STREAM_RECOVERY_DELAYS_MS = [1_500, 3_000, 6_000, 12_000] as const
const ACP_NON_RETRYABLE_RECOVERY_CODES = new Set([
  'ACP_BACKEND_DISABLED',
  'ACP_CLOSED',
  'ACP_PROCESS_LIMIT',
  'CLIENT_CLOSED',
  'CURSOR_CLOSED',
  'CURSOR_SESSION_OWNED',
  'FEATURE_NOT_SUPPORTED',
  'TRANSPORT_CLOSED',
])

/** Owns mutable connection generations, active streams and event-coalescing state. */
export class SessionRuntime {
  readonly connection = new AndroidRemoteRuntime()
  activeCodexStream: CodexStream | undefined
  activeCodexTimeline: CodexTimelineState | undefined
  activeCursorStream: AcpStream | undefined
  codexReconcileGeneration = 0
  acpReconcileGeneration = 0
  acpFrameRevision = 0
  /** Last terminal (`prompt_completed` / `prompt_failed`) frame ordinal per session. */
  readonly acpTerminalRevisions = new Map<string, number>()
  private acpModelRevision = 0
  private readonly acpModelRefreshes = new Map<string, {
    promise: Promise<void>
    dirty: boolean
    latestSession: RemoteSession
    latestCurrent: () => boolean
  }>()
  private pendingAcpModelSelection: {
    sessionId: string
    loadGeneration: number
    connectionGeneration: number
    revision: number
    selection?: ModelSelection
    currentModelId?: string
  } | undefined
  private acpOpenLiveMeta: {
    sessionId: string
    loadGeneration: number
    connectionGeneration: number
    fields: Set<'title' | 'mode' | 'commands' | 'todos' | 'contextPressure' | 'pendingCatalog'>
  } | undefined
  readonly codexModelSelections = new Map<string, ModelSelection>()
  connectionGeneration = 0
  /** Rows created before this instant predate the current connection (reconcile scope). */
  connectionStartedAt = 0
  pendingMuxFrames: { generation: number; frame: MuxStreamFrame }[] = []
  muxFlushTimer: ReturnType<typeof setTimeout> | undefined
  private pendingCodexFrames: { generation: number; frame: { method: string; params: unknown } }[] = []
  private codexFlushTimer: ReturnType<typeof setTimeout> | undefined
  private pendingCursorFrames: { sessionId: string; frame: AgentAcpFrameData }[] = []
  private cursorFlushTimer: ReturnType<typeof setTimeout> | undefined
  private codexRecoveryTimer: ReturnType<typeof setTimeout> | undefined
  private cursorRecoveryTimer: ReturnType<typeof setTimeout> | undefined
  private cursorStreamGeneration = 0
  private acpCheckTimer?: ReturnType<typeof setTimeout>
  private acpRead?: AbortController
  private readonly completedCodexTurns = new Set<string>()
  /** Sessions currently displaying an offline/connecting snapshot awaiting live open. */
  readonly offlineOnlySessionIds = new Set<string>()
  historyCompactMode?: boolean
  readonly browsePages = new Map<string, {oldestLoadedSeq?: number; historyHasMore: boolean}>()
  private readonly olderAcpPages = new Map<string, ChatItem[]>()
  private olderAcpScope?: string
  get acpOlderHistory(): Map<string, ChatItem[]> {
    const scope = browseMemory.browseScope(this.store.get())
    if (scope !== this.olderAcpScope) {
      this.olderAcpPages.clear()
      this.olderAcpScope = scope
    }
    return this.olderAcpPages
  }
  pendingFollow?: {
    sessionId: string
    current: () => boolean
    hasLifecycle: boolean
    deltas: HistoryEntry[]
  }
  sessionReadAbort: AbortController | undefined
  sessionReadRetry = false
  sessionLoadGeneration = 0
  emptyAcpHistory: { sessionId: string; loadGeneration: number; connectionGeneration: number } | undefined
  reconnectFlight: Promise<boolean> | undefined
  createSessionFlight: Promise<boolean> | undefined
  archivedSessionsLoadedGeneration?: number
  archivedSessionsLoadedSignature?: string
  archivedSessionsFlight?: Promise<void>
  private catalogSyncTimer: ReturnType<typeof setTimeout> | undefined
  private catalogSyncInFlight = false
  private catalogSyncQueued = false

  constructor(private readonly store: StoreAccess, private readonly subscribe?: (listener: () => void) => () => void, readonly accountEffects = new AccountEffects()) {}

  /** Wait for the current operation without spending another read or replacing a new session. */
  scheduleSessionRestore(session: RemoteSession, attempt: number, delayMs: number, matches?: (id: string) => boolean): void {
    const generation = this.connectionGeneration
    const load = this.sessionLoadGeneration
    const host = this.store.get().selectedDevice?.deviceId
    const signal = this.sessionReadAbort?.signal
    let unsubscribe: (() => void) | undefined
    const cancel = () => {
      clearTimeout(timer)
      unsubscribe?.()
      unsubscribe = undefined
      signal?.removeEventListener('abort', cancel)
    }
    const restore = () => {
      const state = this.store.get()
      const selected = state.selectedSession
      if (signal?.aborted || generation !== this.connectionGeneration || load !== this.sessionLoadGeneration
        || state.reauthRequired || state.connection.phase !== 'connected' || !host || state.selectedDevice?.deviceId !== host
        || selected?.sessionId !== session.sessionId || selected.backend !== session.backend
        || matches?.(session.sessionId) === false) return cancel()
      if (state.busyAction) {
        if (!unsubscribe) {
          connectionLog('session-restore', { generation, phase: 'paused', reason: 'busy', attempt })
          unsubscribe = this.subscribe?.(restore)
        }
        return
      }
      unsubscribe?.()
      unsubscribe = undefined
      if (this.reconnectFlight) {
        connectionLog('session-restore', { generation, phase: 'paused', reason: 'reconnect', attempt })
        void this.reconnectFlight.then(restore, restore)
        return
      }
      cancel()
      void state.openSession(selected, { fillCompletedTurn: false, recoveryAttempt: attempt })
    }
    connectionLog('session-restore', { generation, phase: 'scheduled', attempt, delayMs })
    const timer = setTimeout(restore, delayMs)
    signal?.addEventListener('abort', cancel, { once: true })
  }

  /** Keep native list scheduling outside the synchronous encrypted receive path. */
  enqueueCodexFrame(generation: number, frame: { method: string; params: unknown }): void {
    if (generation !== this.sessionLoadGeneration) return
    this.pendingCodexFrames.push({ generation, frame })
    // Completion and approvals observe every preceding delta before publishing.
    if (this.pendingCodexFrames.length >= MUX_FLUSH_MAX || frame.method === 'turn/completed'
      || frame.method.endsWith('/requestApproval')) {
      this.flushPendingCodexFrames()
    } else if (this.codexFlushTimer === undefined) {
      this.codexFlushTimer = setTimeout(() => this.flushPendingCodexFrames(), MUX_FLUSH_MS)
    }
  }

  flushPendingCodexFrames(): void {
    if (this.codexFlushTimer !== undefined) clearTimeout(this.codexFlushTimer)
    this.codexFlushTimer = undefined
    const pending = this.pendingCodexFrames
    this.pendingCodexFrames = []
    const frames = pending.filter(item => item.generation === this.sessionLoadGeneration).map(item => item.frame)
    if (frames.length > 0) this.store.get().handleCodexFrames(frames)
  }

  private clearPendingCodexFrames(): void {
    if (this.codexFlushTimer !== undefined) clearTimeout(this.codexFlushTimer)
    this.codexFlushTimer = undefined
    this.pendingCodexFrames = []
  }

  /**
   * Coalesce transport frames in one synchronous turn per 100 ms so React can
   * batch rendering. The hard cap bounds the backlog; direct handleMuxFrame
   * calls remain synchronous for state-machine consumers.
   */
  enqueueMuxFrame(generation: number, frame: MuxStreamFrame): void {
    this.pendingMuxFrames.push({ generation, frame })
    if (this.pendingMuxFrames.length >= MUX_FLUSH_MAX) {
      this.flushPendingMuxFrames()
      return
    }
    if (this.muxFlushTimer === undefined) {
      this.muxFlushTimer = setTimeout(() => this.flushPendingMuxFrames(), MUX_FLUSH_MS)
    }
  }

  /** Drain queued frames before any store read that must observe them. */
  flushPendingMuxFrames(): void {
    if (this.muxFlushTimer !== undefined) {
      clearTimeout(this.muxFlushTimer)
      this.muxFlushTimer = undefined
    }
    if (this.pendingMuxFrames.length === 0) return
    const queued = this.pendingMuxFrames
    this.pendingMuxFrames = []
    for (const entry of queued) {
      if (entry.generation !== this.connectionGeneration) continue
      try {
        this.store.get().handleMuxFrame(entry.frame)
      } catch {
        // One malformed frame must neither drop the rest of the batch nor escape
        // the flush (an uncaught throw in the RN runtime is fatal). Frame type
        // only — never payload contents.
        console.warn('mux frame dropped:', entry.frame.payload.type)
      }
    }
  }

  clearPendingMuxFrames(): void {
    if (this.muxFlushTimer !== undefined) {
      clearTimeout(this.muxFlushTimer)
      this.muxFlushTimer = undefined
    }
    this.pendingMuxFrames = []
    this.clearHarnessCatalogSync()
  }

  scheduleHarnessCatalogSync(): void {
    const state = this.store.get()
    if (state.connection.phase !== 'connected' || !state.hostSessionEvents) return
    const generation = this.connectionGeneration
    this.catalogSyncQueued = true
    if (this.catalogSyncTimer !== undefined) clearTimeout(this.catalogSyncTimer)
    this.catalogSyncTimer = setTimeout(() => {
      this.catalogSyncTimer = undefined
      void this.flushHarnessCatalogSync(generation)
    }, CATALOG_SYNC_DEBOUNCE_MS)
  }

  private async flushHarnessCatalogSync(generation: number): Promise<void> {
    if (generation !== this.connectionGeneration) return
    if (this.catalogSyncInFlight || !this.catalogSyncQueued) return
    const state = this.store.get()
    if (state.connection.phase !== 'connected' || !state.hostSessionEvents) {
      this.catalogSyncQueued = false
      return
    }
    this.catalogSyncQueued = false
    this.catalogSyncInFlight = true
    try {
      await state.syncHarnessCatalog()
    } finally {
      this.catalogSyncInFlight = false
      if (this.catalogSyncQueued && generation === this.connectionGeneration) {
        void this.flushHarnessCatalogSync(generation)
      }
    }
  }

  clearHarnessCatalogSync(): void {
    if (this.catalogSyncTimer !== undefined) {
      clearTimeout(this.catalogSyncTimer)
      this.catalogSyncTimer = undefined
    }
    this.catalogSyncQueued = false
  }

  clearArchivedSessionsState(): void {
    this.archivedSessionsLoadedGeneration = undefined
    this.archivedSessionsLoadedSignature = undefined
    this.archivedSessionsFlight = undefined
  }

  private acpCatalogOptions(): AcpCatalogFilterOptions {
    const state = this.store.get()
    const scope = browseMemory.browseScope?.(state)
    return {
      deletedKeys: scope ? browseMemory.getDeletedAcpWorkspaceKeys?.(scope) : undefined,
      platform: state.selectedDevice?.platform,
    }
  }

  async refreshAcpCatalog(backend: AcpManagedBackend): Promise<void> {
    if (!hasAcpBackendFor(this.connection, backend)) return
    const client = acpClientForBackend(this.connection, backend)
    const deviceId = this.store.get().selectedDevice?.deviceId
    const metadataVersion = beginCatalogRefresh(this.connection, backend)
    try {
      const options = this.acpCatalogOptions()
      const catalog = await loadAcpBackendCatalog(backend, client, this.store.get().workspaces, undefined, options)
      if (!hasAcpBackendFor(this.connection, backend)
        || acpClientForBackend(this.connection, backend) !== client
        || this.store.get().selectedDevice?.deviceId !== deviceId
        || metadataVersion !== catalogMutationVersion(this.connection, backend)) return
      this.store.set(state => {
        const merged = mergeAcpBackendCatalog(backend, catalog, state.workspaces, state.sessions, this.acpCatalogOptions())
        return {
          ...(backend === 'opencode' && merged.pinnedSessionIds !== undefined
            ? { pinnedSessionIds: mergeBackendPinnedSessionIds(state.pinnedSessionIds, backend, merged.pinnedSessionIds) }
            : {}),
          workspaces: [...state.workspaces.filter(item => item.backend !== backend), ...merged.workspaces],
          sessions: [...state.sessions.filter(item => item.backend !== backend), ...merged.sessions],
          selectedSession: state.selectedSession?.backend === backend
            ? merged.sessions.find(item => item.sessionId === state.selectedSession?.sessionId) ?? state.selectedSession
            : state.selectedSession,
        }
      })
    } catch { /* Keep the live projection while the backend is still persisting its summary. */ }
  }

  refreshAntigravityCatalog(): Promise<void> { return this.refreshAcpCatalog('antigravity') }
  refreshPiCatalog(): Promise<void> { return this.refreshAcpCatalog('pi') }
  refreshOpencodeCatalog(): Promise<void> { return this.refreshAcpCatalog('opencode') }
  refreshClaudeCatalog(): Promise<void> { return this.refreshAcpCatalog('claude') }
  refreshHermesCatalog(): Promise<void> { return this.refreshAcpCatalog('hermes') }
  refreshKimiCatalog(): Promise<void> { return this.refreshAcpCatalog('kimi') }
  refreshCopilotCatalog(): Promise<void> { return this.refreshAcpCatalog('copilot') }
  refreshCursorCatalog(): Promise<void> { return this.refreshAcpCatalog('cursor') }
  refreshCustomAcpCatalog(backend: AcpManagedBackend): Promise<void> { return this.refreshAcpCatalog(backend) }

  clearCodexRecoveryTimer(): void {
    if (this.codexRecoveryTimer !== undefined) clearTimeout(this.codexRecoveryTimer)
    this.codexRecoveryTimer = undefined
  }

  scheduleCodexRecovery(delayMs: number, task: () => void): void {
    this.clearCodexRecoveryTimer()
    this.codexRecoveryTimer = setTimeout(() => {
      this.codexRecoveryTimer = undefined
      task()
    }, delayMs)
    this.codexRecoveryTimer.unref?.()
  }

  markCodexTurnCompleted(threadId: string, turnId: string): void {
    const key = `${threadId}:${turnId}`
    if (this.completedCodexTurns.has(key)) return
    this.completedCodexTurns.add(key)
    while (this.completedCodexTurns.size > 64) {
      const oldest = this.completedCodexTurns.keys().next().value
      if (oldest === undefined) break
      this.completedCodexTurns.delete(oldest)
    }
  }

  isCodexTurnCompleted(threadId: string, turnId: string): boolean {
    return this.completedCodexTurns.has(`${threadId}:${turnId}`)
  }

  clearCompletedCodexTurns(): void {
    this.completedCodexTurns.clear()
  }

  async closeActiveCodexStream(notifyRemote = true): Promise<void> {
    this.clearCodexRecoveryTimer()
    this.clearPendingCodexFrames()
    const stream = this.activeCodexStream
    this.activeCodexStream = undefined
    this.activeCodexTimeline = undefined
    this.store.set({ codexReadySessionId: undefined })
    if (notifyRemote && stream !== undefined) await stream.close().catch(() => undefined)
  }

  private scheduleAcpCheck(attempt = 0): void {
    if (this.acpCheckTimer !== undefined) clearTimeout(this.acpCheckTimer)
    this.acpRead?.abort()
    this.acpRead = undefined
    const generation = this.cursorStreamGeneration
    this.acpCheckTimer = setTimeout(() => {
      this.acpCheckTimer = undefined
      const state = this.store.get()
      if (generation !== this.cursorStreamGeneration || !this.activeCursorStream
        || !state.selectedSession || state.connection.phase !== 'connected') return
      const retry = () => {
        if (generation === this.cursorStreamGeneration
          && this.acpCheckTimer === undefined && attempt < 2) this.scheduleAcpCheck(attempt + 1)
      }
      // A long initial history load can outlast the error retry budget.
      // Defer without issuing another RPC until the active load finishes.
      if (state.busyAction?.startsWith('session:') || state.busyAction === 'send-message') {
        this.scheduleAcpCheck(attempt)
        return
      }
      const read = new AbortController()
      this.acpRead = read
      void reconcileAcpStream({ ...this.store, runtime: this }, state.selectedSession, read.signal)
        .catch(() => { if (!read.signal.aborted) retry() })
        .finally(() => { if (this.acpRead === read) this.acpRead = undefined })
    }, 4000)
    this.acpCheckTimer.unref?.()
  }

  clearCursorRecoveryTimer(): void {
    if (this.acpCheckTimer !== undefined) clearTimeout(this.acpCheckTimer)
    this.acpCheckTimer = undefined
    this.acpRead?.abort()
    this.acpRead = undefined
    if (this.cursorRecoveryTimer !== undefined) clearTimeout(this.cursorRecoveryTimer)
    this.cursorRecoveryTimer = undefined
  }

  /**
   * Coalesce ACP live stream frames in 100 ms / 250-frame batches so React can
   * render streaming deltas without per-chunk Zustand churn. Increment
   * `acpFrameRevision` immediately so in-flight reconnect reconciles still see
   * frame arrival before the flush timer fires.
   */
  enqueueCursorFrame(sessionId: string, frame: AgentAcpFrameData): void {
    this.acpFrameRevision++
    this.pendingCursorFrames.push({ sessionId, frame })
    if (this.pendingCursorFrames.length >= MUX_FLUSH_MAX
      || shouldFlushCursorFrameImmediately(frame, this.store.get().selectedSession)) {
      this.flushPendingCursorFrames()
    } else if (this.cursorFlushTimer === undefined) {
      this.cursorFlushTimer = setTimeout(() => this.flushPendingCursorFrames(), MUX_FLUSH_MS)
      this.cursorFlushTimer.unref?.()
    }
  }

  /** Drain queued ACP frames before any store read or stream teardown that must observe them. */
  flushPendingCursorFrames(): void {
    if (this.cursorFlushTimer !== undefined) clearTimeout(this.cursorFlushTimer)
    this.cursorFlushTimer = undefined
    if (this.pendingCursorFrames.length === 0) return
    const pending = this.pendingCursorFrames
    this.pendingCursorFrames = []
    const selectedId = this.store.get().selectedSession?.sessionId
    const frames = pending
      .filter(item => item.sessionId === selectedId)
      .map(item => item.frame)
    if (frames.length > 0) this.store.get().handleCursorFrames(frames)
  }

  clearPendingCursorFrames(): void {
    if (this.cursorFlushTimer !== undefined) clearTimeout(this.cursorFlushTimer)
    this.cursorFlushTimer = undefined
    this.pendingCursorFrames = []
  }

  private scheduleCursorRecovery(delayMs: number, task: () => void): void {
    this.clearCursorRecoveryTimer()
    this.cursorRecoveryTimer = setTimeout(() => {
      this.cursorRecoveryTimer = undefined
      task()
    }, delayMs)
    this.cursorRecoveryTimer.unref?.()
  }

  async closeActiveCursorStream(notifyRemote = true): Promise<void> {
    this.cursorStreamGeneration++
    this.clearCursorRecoveryTimer()
    this.clearPendingCursorFrames()
    const stream = this.activeCursorStream
    this.activeCursorStream = undefined
    if (notifyRemote && stream !== undefined) await stream.close().catch(() => undefined)
  }

  async ensureCursorStream(
    session: RemoteSession,
    current: () => boolean = () => true,
    recoveryAttempt = 0,
  ): Promise<void> {
    const streamGeneration = ++this.cursorStreamGeneration
    this.clearCursorRecoveryTimer()
    this.clearPendingCursorFrames()
    const previous = this.activeCursorStream
    this.activeCursorStream = undefined
    if (previous !== undefined) await previous.close().catch(() => undefined)
    if (!current() || streamGeneration !== this.cursorStreamGeneration) return
    const client = acpClientForBackend(this.connection, session.backend ?? 'cursor')
    const nativeId = cursorNativeId(session)
    let openedStream: AcpStream | undefined
    let closedBeforeAssign: { streamId: string; reason: string } | undefined
    let nextAttempt = recoveryAttempt

    const canRecover = () => {
      if (!current() || streamGeneration !== this.cursorStreamGeneration) return false
      if (this.activeCursorStream !== undefined) return false
      const state = this.store.get()
      if (state.connection.phase !== 'connected') return false
      return state.selectedSession?.sessionId === session.sessionId
        && isAcpManagedBackend(state.selectedSession.backend)
    }

    const scheduleRecoveryAttempt = (attempt: number) => {
      const delayMs = ACP_STREAM_RECOVERY_DELAYS_MS[attempt]
      if (delayMs === undefined || !canRecover()) return
      this.scheduleCursorRecovery(delayMs, () => {
        if (!canRecover()) return
        const selected = this.store.get().selectedSession
        if (selected === undefined || selected.sessionId !== session.sessionId || !isAcpManagedBackend(selected.backend)) return
        void this.ensureCursorStream(selected, current, attempt + 1).catch(() => undefined)
      })
    }

    const handleClosed = (closed: { streamId: string; reason: string }) => {
      if (!current() || streamGeneration !== this.cursorStreamGeneration) return
      if (this.store.get().selectedSession?.sessionId !== session.sessionId) return
      if (this.activeCursorStream?.streamId !== closed.streamId) return
      this.flushPendingCursorFrames()
      this.activeCursorStream = undefined
      this.store.set(state => ({
        sessions: state.sessions.map(item => item.sessionId === session.sessionId ? { ...item, running: false } : item),
        selectedSession: state.selectedSession?.sessionId === session.sessionId
          ? { ...state.selectedSession, running: false }
          : state.selectedSession,
        ...(closed.reason === 'failed' ? { error: acpUnavailableMessage(session.backend) } : {}),
      }))
      // Transport flaps can close the ACP stream while the secure channel is
      // still up. Re-open with bounded backoff so a downed backend cannot loop.
      if (closed.reason === 'peer-disconnected') return
      scheduleRecoveryAttempt(nextAttempt)
    }

    let stream: AcpStream
    try {
      stream = await client.openStream(
        nativeId,
        frame => {
          if (!current() || streamGeneration !== this.cursorStreamGeneration) return
          if (openedStream !== undefined && this.activeCursorStream !== openedStream) return
          if (openedStream !== undefined) nextAttempt = 0
          // Only buffered output or external activity needs a quiet-period read.
          // Metadata arriving later postpones that read instead of invalidating it.
          const params = frame?.frame?.params as { update?: { sessionUpdate?: string } } | undefined
          if (frame?.replayed || (frame?.hostTurnActive === false && isAcpActiveUpdateKind(params?.update?.sessionUpdate))
            || this.acpCheckTimer !== undefined || this.acpRead !== undefined) this.scheduleAcpCheck()
          this.enqueueCursorFrame(session.sessionId, frame)
        },
        closed => {
          if (openedStream === undefined) {
            closedBeforeAssign = closed
            return
          }
          handleClosed(closed)
        },
      )
    } catch (error) {
      if (recoveryAttempt > 0) {
        if (!current() || streamGeneration !== this.cursorStreamGeneration) return
        const code = typeof (error as { code?: unknown })?.code === 'string'
          ? (error as { code: string }).code
          : undefined
        if (code !== undefined && ACP_NON_RETRYABLE_RECOVERY_CODES.has(code)) return
        scheduleRecoveryAttempt(recoveryAttempt)
        return
      }
      throw error
    }
    if (!current() || streamGeneration !== this.cursorStreamGeneration) {
      await stream.close().catch(() => undefined)
      return
    }
    openedStream = stream
    this.activeCursorStream = stream
    if (recoveryAttempt > 0 || this.acpCheckTimer !== undefined) this.scheduleAcpCheck()
    if (closedBeforeAssign !== undefined) {
      const pending = closedBeforeAssign
      closedBeforeAssign = undefined
      handleClosed(pending)
    }
  }

  bumpAcpModelRevision(): number {
    return ++this.acpModelRevision
  }

  recordPendingAcpModelSelection(
    sessionId: string,
    selection: ModelSelection | undefined,
    currentModelId: string | undefined,
    revision: number,
  ): void {
    this.pendingAcpModelSelection = {
      sessionId,
      loadGeneration: this.sessionLoadGeneration,
      connectionGeneration: this.connectionGeneration,
      revision,
      ...(selection !== undefined ? { selection } : {}),
      ...(currentModelId !== undefined ? { currentModelId } : {}),
    }
  }

  clearPendingAcpModelSelection(sessionId?: string, maxRevision?: number): void {
    const pending = this.pendingAcpModelSelection
    if (pending === undefined) return
    if (sessionId !== undefined && pending.sessionId !== sessionId) return
    if (maxRevision !== undefined && pending.revision > maxRevision) return
    this.pendingAcpModelSelection = undefined
  }

  applyPendingAcpModelSelection(
    sessionId: string,
    backend: string,
    models: SessionModels | undefined,
    minRevision?: number,
  ): SessionModels | undefined {
    const pending = this.pendingAcpModelSelection
    if (pending === undefined) return models
    if (
      pending.sessionId !== sessionId
      || pending.loadGeneration !== this.sessionLoadGeneration
      || pending.connectionGeneration !== this.connectionGeneration
    ) {
      return models
    }
    if (minRevision !== undefined && pending.revision <= minRevision) return models
    if (models === undefined) return undefined
    this.pendingAcpModelSelection = undefined
    if (models.current.provider !== backend) return models
    return {
      ...models,
      current: pending.selection !== undefined
        ? pending.selection
        : pending.currentModelId === models.current.model
          ? models.current
          : { provider: models.current.provider, model: pending.currentModelId! },
    }
  }

  beginAcpOpenMeta(sessionId: string): void {
    this.acpOpenLiveMeta = {
      sessionId,
      loadGeneration: this.sessionLoadGeneration,
      connectionGeneration: this.connectionGeneration,
      fields: new Set(),
    }
  }

  markAcpOpenLiveMeta(
    sessionId: string,
    field: 'title' | 'mode' | 'commands' | 'todos' | 'contextPressure' | 'pendingCatalog',
  ): void {
    const meta = this.acpOpenLiveMeta
    if (
      meta === undefined
      || meta.sessionId !== sessionId
      || meta.loadGeneration !== this.sessionLoadGeneration
      || meta.connectionGeneration !== this.connectionGeneration
    ) {
      return
    }
    meta.fields.add(field)
  }

  getAcpOpenLiveMeta(
    sessionId: string,
  ): ReadonlySet<'title' | 'mode' | 'commands' | 'todos' | 'contextPressure' | 'pendingCatalog'> | undefined {
    const meta = this.acpOpenLiveMeta
    if (
      meta === undefined
      || meta.sessionId !== sessionId
      || meta.loadGeneration !== this.sessionLoadGeneration
      || meta.connectionGeneration !== this.connectionGeneration
    ) {
      return undefined
    }
    return meta.fields
  }

  async refreshAcpModels(session: RemoteSession, current: () => boolean): Promise<void> {
    const backend = session.backend
    if (!isAcpManagedBackend(backend)) return
    const generation = this.connectionGeneration
    const loadGeneration = this.sessionLoadGeneration
    const key = `${generation}:${loadGeneration}:${session.sessionId}`
    const existing = this.acpModelRefreshes.get(key)
    if (existing !== undefined) {
      existing.dirty = true
      existing.latestSession = session
      existing.latestCurrent = current
      this.bumpAcpModelRevision()
      return existing.promise
    }
    const entry = {
      promise: Promise.resolve(),
      dirty: true,
      latestSession: session,
      latestCurrent: current,
    }
    entry.promise = (async () => {
      try {
        while (entry.dirty) {
          entry.dirty = false
          const activeSession = entry.latestSession
          const activeCurrent = entry.latestCurrent
          const startedRevision = this.acpModelRevision
          try {
            const models = await loadAcpModels(
              acpClientForBackend(this.connection, backend),
              cursorNativeId(activeSession),
              backend,
            )
            if (!activeCurrent() || generation !== this.connectionGeneration || loadGeneration !== this.sessionLoadGeneration) {
              break
            }
            if (entry.dirty) continue
            if (this.acpModelRevision !== startedRevision) {
              this.store.set(state => {
                if (state.selectedSession?.sessionId !== activeSession.sessionId) return {}
                if (state.sessionModels !== undefined) return {}
                const merged = this.applyPendingAcpModelSelection(activeSession.sessionId, backend, models, startedRevision)
                return merged !== undefined ? { sessionModels: merged } : {}
              })
            } else {
              this.store.set(state => {
                if (state.selectedSession?.sessionId !== activeSession.sessionId) return {}
                if (state.sessionModels === undefined) {
                  const merged = this.applyPendingAcpModelSelection(activeSession.sessionId, backend, models) ?? models
                  return { sessionModels: merged }
                }
                this.clearPendingAcpModelSelection(activeSession.sessionId, startedRevision)
                return { sessionModels: models }
              })
            }
          } catch {
            // Optional model discovery must not prevent conversation recovery.
            if (!entry.dirty) break
          }
        }
      } finally {
        if (this.acpModelRefreshes.get(key) === entry) this.acpModelRefreshes.delete(key)
      }
    })()
    this.acpModelRefreshes.set(key, entry)
    return entry.promise
  }

  refreshCustomAcpModels(session: RemoteSession, current: () => boolean): Promise<void> {
    return this.refreshAcpModels(session, current)
  }

  async rememberRecentWorkspace(session: RemoteSession): Promise<void> {
    const state = this.store.get()
    const device = state.selectedDevice
    const workspace = state.workspaces.find(item => item.sessionIds.includes(session.sessionId))
    if (device === undefined || workspace === undefined) return
    const key = workspaceStableKey(workspace, device.platform)
    const entry: WorkspaceShortcut = {
      deviceId: device.deviceId,
      deviceName: device.name,
      key,
      workspaceId: workspace.workspaceId,
      backend: workspace.backend ?? 'harness',
      title: workspace.title,
      path: workspace.path,
      addedAt: Date.now(),
    }
    const valid = this.accountEffects.capture()
    await this.accountEffects.run(async () => {
      if (!valid() || !this.accountEffects.allowsHost(device.deviceId)) return
      const next = [
        { ...entry, deviceName: this.store.get().devices?.find(item => item.deviceId === device.deviceId)?.name ?? entry.deviceName },
        ...this.store.get().recentWorkspaces.filter(item =>
          this.accountEffects.allowsHost(item.deviceId) && !(item.deviceId === device.deviceId && item.key === key)),
      ].slice(0, RECENT_WORKSPACE_LIMIT)
      try {
        await this.accountEffects.writeShortcuts('recent', next, this.store.set)
      } catch {
        // The shortcut list is a convenience; a storage failure must not fail the visit.
        return
      }
    })
  }

  async refreshSessionModels(sessionId: string): Promise<void> {
    try {
      const models = await this.connection.requireProxy().sessionModels(sessionId)
      this.store.set(state => state.selectedSession?.sessionId === sessionId
        ? { sessionModels: models }
        : {})
    } catch {
      // ignored: the chat stays usable without a model catalog
    }
  }

  async refreshCodexModels(sessionId: string): Promise<void> {
    try {
      const session = this.store.get().selectedSession
      let models = await loadCodexModels(
        this.connection.requireCodex(),
        session?.sessionId === sessionId ? codexModelSelectionFromSession(session) : undefined,
      )
      const selected = this.codexModelSelections.get(sessionId)
      if (selected !== undefined && models.groups.some(provider => provider.id === selected.provider
        && provider.models.some(model => model.id === selected.model))) {
        models = { ...models, current: selected }
      }
      this.store.set(state => state.selectedSession?.sessionId === sessionId
        ? { sessionModels: models }
        : {})
    } catch {
      // ignored: text/image prompts can use the Host's current CodeX default
    }
  }
}
