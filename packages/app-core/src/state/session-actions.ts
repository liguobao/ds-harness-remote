import { HISTORY_PAGE_SIZE } from '../lib/history-page-size'
import { triggerLightHaptic, triggerSelectionHaptic } from '../ui/haptics'
import { extractHandoffOriginFromItems, formatHandoffPayload, type PendingHandoffDraft } from '../lib/handoff-context'
import { firstLineSnippet } from '../lib/handoff-preview'
import { isSessionInTargetWorkspace } from '../lib/handoff-workspace'
import { mergeHarnessActiveSessions, mergeHarnessArchivedSessions } from '../lib/workspace-sessions'
import { catalogMutationVersion, invalidateCatalogMetadata, mergeBackendPinnedSessionIds } from '../lib/session-backend'
import { isSubagentSession, supportsSessionArchive } from '../lib/session-kind'
import { isAbsoluteHostPath, isAcpManagedBackend } from '../lib/workspace-key'
import { readAcpBackendHistory } from '../services/acp-backends'
import { normalizeAcpModels, selectAcpModel } from '../services/acp-models'
import { createCodexTimelineState, projectCodexThread } from '@ds-harness-remote/client-core'
import { checkCarrierHealth } from '../services/connection-recovery'
import { friendlyError, isRecoverableTransportError, isRpcTimeoutError, isStreamTimeoutError } from '../lib/errors'
import { connectionErrorCode, connectionLog } from '../services/connection-log'
import { strings as zhCN } from '../locales/i18n'
import {
  codexPermissionPresetFromResponse,
  codexSession,
  codexGoalFrame,
  codexThreadId,
  isCodexPermissionPreset,
  normalizeCachedCodexItems,
  readCodexHistoryPage,
  readCodexSession,
  withCodexPermission,
} from '../services/codex'
import {
  ACP_BUILT_IN_BACKENDS,
  acpPermissionsValue,
  createAcpSession,
  cursorNativeId,
  finalizeAssistantLive,
  foldAcpHistory,
  mergeAcpHistoryAndLive,
  readAcpHistory,
  opencodeImageLimits,
  reconcileAcpCachedPrompts,
} from '../services/cursor'
import { forkMessage, sessionConfirmation } from '../services/message-actions'
import * as browseMemoryModule from '../services/browse-memory'
import { browseKey, browseScope, getCachedSessionMessages, recordHandoffOrigin, saveSessionMessagesSnapshot, updateBrowseEntry, useBrowseMemory } from '../services/browse-memory'
import type { AgentBackend, ChatItem, HistoryEntry, RemoteSession, SessionHistoryPage, WorkspaceView } from '../types'
import { mergeCodexHistory, syncActiveCodexTurn } from './codex-reconcile'
import { mergeCodexTitle, withCodexPermissionState } from './codex-session-state'
import { isNewerRevision } from './session-ledger'
import { foldHistory, hasVisibleMessageText, settleTurnItems } from './event-reducer'
import { inboxRpcIds, isPendingInteraction, isSettledEphemeralInteraction, mergeHistoryAndLive, oldestSeq, prependHistory, reconcileDeliveryStates, reconcileUserQuestionsProjection, reuseUnchangedChatItems } from './message-helpers'
import type { SessionAccess } from './session-runtime'
import { applyFeedback, latestHistoryLifecycle, record } from './session-state'
import type { AppState, HandoffSessionResult } from './store-state'

export const ACP_PAGE_SIZE = 60
const BUILT_IN_ACP_HISTORY_BACKENDS = new Set<string>(ACP_BUILT_IN_BACKENDS.filter(backend => backend !== 'cursor'))
const AUTO_HISTORY_PAGES = 3
const RESTORE_READ_WINDOWS_MS = [[3_000, 8_000], [15_000, 30_000]] as const

function transientRestoreFailure(error: unknown): boolean {
  if (!(error instanceof Error) || ('retryable' in error && error.retryable === false)) return false
  if (!('code' in error) || error.code === undefined) return isRpcTimeoutError(error)
  return isRecoverableTransportError(error) || isStreamTimeoutError(error)
    || error.code === 'RPC_TIMEOUT' || error.code === 'CONNECTION_FAILED'
    || error.code === 'gateway/service-unavailable' || error.code === 'gateway/invocation-unavailable'
}
const CODEX_CONTEXT_PROMPTS = 8
export const cachedSnapshotItems = new WeakSet<ChatItem>()

function hasConversation(items: ChatItem[]): boolean {
  return items.some(item => item.kind === 'message' && !item.context && !item.usageOnly
    && (hasVisibleMessageText(item.text) || item.images?.length || item.files?.length))
}

function isHistoryPrompt(item: ChatItem): boolean {
  return item.kind === 'message' && item.role === 'user' && !item.id.startsWith('local:')
}

// The fast Codex tail counts tool results and reasoning against its message limit.
// Prefetch recent conversation within the existing three-page background budget.
function needsCodexContext(state: AppState, id: string): boolean {
  if (state.selectedSession?.backend !== 'codex' || !state.historyHasMore) return false
  let prompts = 0
  for (const item of state.messages[id] ?? []) {
    if (isHistoryPrompt(item) && ++prompts >= CODEX_CONTEXT_PROMPTS) return false
  }
  return true
}

function canFillTurn(state: AppState, id: string): boolean {
  return state.selectedSession?.sessionId === id && state.selectedSession.running === false
    && !(state.messages[id] ?? []).some(item => isPendingInteraction(item)
      || (item.kind === 'message' && (item.streaming || item.sendState === 'queued')))
}

export function resolveAcpHistoryPage(
  acpOlderHistory: Map<string, ChatItem[]>,
  sessionId: string,
  merged: import('../types').ChatItem[],
  details: { hasMore?: boolean; oldestSeq?: number },
  visibleCount = HISTORY_PAGE_SIZE,
): { tail: import('../types').ChatItem[]; historyHasMore: boolean; oldestLoadedSeq?: number } {
  if (details.hasMore !== undefined) {
    acpOlderHistory.delete(sessionId)
    const hasMore = details.hasMore === true && details.oldestSeq !== undefined
    return {
      tail: merged,
      historyHasMore: hasMore,
      ...(hasMore ? { oldestLoadedSeq: details.oldestSeq } : {}),
    }
  }

  const splitAt = Math.max(0, merged.length - Math.max(HISTORY_PAGE_SIZE, visibleCount))
  const older = merged.slice(0, splitAt)
  const tail = merged.slice(splitAt)
  if (older.length > 0) acpOlderHistory.set(sessionId, older)
  else acpOlderHistory.delete(sessionId)
  return {
    tail,
    historyHasMore: older.length > 0,
    oldestLoadedSeq: older.length > 0 ? older.length : undefined,
  }
}

import { acpClientForBackend, hasAcpBackendFor } from './acp-backend-helpers'
export { acpClientForBackend, hasAcpBackendFor }

/** Session actions use the store's single connection/session runtime. */
export function createSessionActions({ get, set, runtime }: SessionAccess): Pick<AppState,
  'refreshSessionStatus' | 'syncHarnessCatalog' | 'loadArchivedSessions' | 'openSession' | 'forkChatMessage' | 'quoteChatMessage' | 'rateMessage' | 'createSession' | 'loadSessionHandoffItems' | 'handoffSession' | 'forkSession' | 'archiveSession' | 'unarchiveSession' | 'pinSession' | 'unpinSession' | 'renameSession' | 'selectModel' | 'selectPermission' | 'loadAgentPresets' | 'selectAgentPreset' | 'setAgentTeamEnabled' | 'loadOlderHistory'> {
  let modelSelectToken = 0
  let permissionSelectToken = 0
  let agentPresetLoadToken = 0
  let agentPresetSelectToken = 0
  let agentTeamToggleToken = 0

  const confirmationScope = (generation: number) => {
    const state = get()
    const { config, selectedDevice } = state
    if (!config?.baseUrl || !config.account || !selectedDevice?.deviceId || !selectedDevice.identityKey) return undefined
    const identity = browseScope(state)
    const owner = runtime.accountEffects.receiptOwner
    return { runtime: owner, identity, current: () => generation === runtime.connectionGeneration
      && runtime.accountEffects.receiptOwner === owner && browseScope(get()) === identity }
  }

  const isHarnessBackend = (backend?: RemoteSession['backend']) =>
    (backend ?? 'harness') === 'harness'

  const isHarnessTarget = (sessionId: string, backend?: RemoteSession['backend']) => {
    const target = get().sessions.find(item => item.sessionId === sessionId)
    const effectiveBackend = backend ?? target?.backend ?? 'harness'
    return isHarnessBackend(effectiveBackend) && (!target || isHarnessBackend(target.backend))
  }

  const persistCatalogState = () => {
    const state = get()
    if (!state.selectedDevice) return
    try {
      const scope = browseScope(state)
      if (!scope) return
      if (browseMemoryModule.saveBrowseCatalog?.(scope, state.workspaces, state.sessions, {
        pinnedSessionIds: state.pinnedSessionIds,
        archivedSessionIds: state.archivedSessionIds,
      })) void Promise.resolve(browseMemoryModule.flushBrowseMemory?.()).catch(() => undefined)
    } catch { /* ignore partial browse-memory mocks in unit tests */ }
  }

  const createAcpSessionForBackend = (
    backend: Exclude<AgentBackend, 'harness' | 'codex'>,
    acpSessionId: string,
    cwd?: string,
    title?: string,
  ): RemoteSession => createAcpSession({
    backend,
    acpSessionId,
    cwd,
    ...((ACP_BUILT_IN_BACKENDS as readonly string[]).includes(backend) ? {} : { title }),
  })

  const applyDefaultAcpPermission = async (
    acpBackend: string,
    client: ReturnType<typeof acpClientForBackend>,
    session: RemoteSession,
    defaultPermission: AppState['defaultPermissionPreset'],
  ): Promise<RemoteSession> => {
    if (defaultPermission !== 'workspace-write' && defaultPermission !== 'danger-full-access') {
      return session
    }
    if (defaultPermission === 'workspace-write') return session
    try {
      const confirmed = await client.selectPermission(cursorNativeId(session), acpBackend, defaultPermission)
      const confirmedRecord = typeof confirmed === 'object' && confirmed !== null
        ? confirmed as Record<string, unknown>
        : undefined
      const effective = typeof confirmedRecord?.preset === 'string'
        ? confirmedRecord.preset
        : defaultPermission
      return {
        ...session,
        projections: {
          ...session.projections,
          values: {
            ...session.projections?.values,
            permissions: acpPermissionsValue(effective),
          },
        },
      }
    } catch {
      // Older Hosts may not support dsh/selectPermission; keep the safe default.
      return session
    }
  }

  const createOrReuseWorkspaceSession = async ({
    workspaceId,
    workspace,
    targetBackend,
    generation,
    excludeSavedDraft = false,
    excludeSessionId,
  }: {
    workspaceId?: string
    workspace: WorkspaceView | undefined
    targetBackend?: AgentBackend
    generation: number
    excludeSavedDraft?: boolean
    excludeSessionId?: string
  }): Promise<{ ok: true; session: RemoteSession; generation: number } | { ok: false; error?: string }> => {
    const defaultPermission = get().defaultPermissionPreset
    const initialHostId = get().selectedDevice?.deviceId
    const initialIdentityKey = get().selectedDevice?.identityKey
    const openOnSameHost = async (target: RemoteSession): Promise<{ ok: true; session: RemoteSession; generation: number } | { ok: false; error?: string }> => {
      const opened = await get().openSession(target)
      const currentState = get()
      if (generation === runtime.connectionGeneration) {
        return opened ? { ok: true, session: target, generation } : { ok: false, error: currentState.error }
      }
      const sameConnectedHost = currentState.connection.phase === 'connected'
        && currentState.selectedDevice?.deviceId === initialHostId
        && currentState.selectedDevice?.identityKey === initialIdentityKey
        && currentState.selectedSession?.sessionId === target.sessionId
        && (currentState.selectedSession?.backend ?? 'harness') === (target.backend ?? 'harness')
      if (opened && sameConnectedHost) {
        return { ok: true, session: target, generation: runtime.connectionGeneration }
      }
      return { ok: false }
    }
    set({ busyAction: 'create-session', error: undefined })
    try {
      const backend = targetBackend ?? workspace?.backend ?? 'harness'
      // Only an explicitly blank, idle conversation in this workspace is
      // reusable. Titles are not evidence that a conversation is empty.
      const state = get()
      const targetWorkspaceId = (workspaceId ?? workspace?.workspaceId)?.trim()
      const proxy = backend === 'harness' && targetWorkspaceId ? runtime.connection.requireProxy() : undefined
      const confirmation = proxy && sessionConfirmation(proxy, [
        'create', targetWorkspaceId, defaultPermission, excludeSessionId,
      ], confirmationScope(generation))
      const recovering = confirmation?.pending === true
      const scope = excludeSavedDraft || recovering ? browseScope({ config: state.config, selectedDevice: state.selectedDevice }) : undefined
      const isUnused = (item: RemoteSession) => {
        const current = get()
        if (item.sessionId === excludeSessionId || (item.backend ?? 'harness') !== backend
          || item.blank !== true || item.running || current.sessionLifecycles[item.sessionId]?.running
          || isSubagentSession(item) || current.archivedSessionIds.includes(item.sessionId)
          || (current.messages[item.sessionId]?.length ?? 0) > 0
          || (current.selectedSession?.sessionId === item.sessionId
            && (current.selectedSession.blank === false || current.selectedSession.running))) return false
        if (scope === undefined) return true
        const entry = useBrowseMemory.getState().entries[browseKey(scope, item.sessionId)]
        return entry?.handoff === undefined && !entry?.draft?.trim()
          && !entry?.images?.length && !entry?.quotes?.length && !entry?.messages?.length
      }
      const openBlankTarget = async (target: RemoteSession, guard: boolean) => {
        const previous = get().selectedSession
        const opened = await openOnSameHost(target)
        if (!opened.ok || !guard) return opened
        const current = get()
        const latest = current.sessions.find(item => item.sessionId === target.sessionId) ?? target
        if (excludeSavedDraft && current.selectedSession?.sessionId !== target.sessionId) return { ok: false } as const
        if (isUnused(latest)) return opened
        // A live frame can claim the target while its history is opening.
        // Only undo our own navigation, never a newer selection or reconnect.
        if (current.selectedSession?.sessionId === target.sessionId
          && current.connection.phase === 'connected' && generation === runtime.connectionGeneration
          && previous?.sessionId !== target.sessionId) {
          if (previous) await current.openSession(previous)
          else set({ selectedSession: undefined, sessionModels: undefined, historyHasMore: false, oldestLoadedSeq: undefined })
        }
        return { ok: false, error: zhCN.errors.FULL_RESYNC_REQUIRED } as const
      }
      const reusable = workspace === undefined ? undefined : state.sessions
        .filter(item => workspace.sessionIds.includes(item.sessionId) && isUnused(item))
        .sort((a, b) => b.updatedAt - a.updatedAt)[0]
      // A catalogue event may have exposed a blank session before the retry.
      // Confirm the exact receipt and its permissions before opening it.
      if (reusable !== undefined && !recovering) {
        return await openBlankTarget(reusable, excludeSavedDraft && backend === 'harness')
      }
      const explicitPath = typeof workspace?.path === 'string' && workspace.path.trim().length > 0
        ? workspace.path
        : undefined
      if (backend === 'codex') {
        if (explicitPath === undefined) throw new Error(zhCN.handoff.noWorkspaceAvailable)
        const cwd = explicitPath
        const client = runtime.connection.requireCodex()
        const result = record(await client.request('thread/start', {
          cwd,
          permissionPreset: defaultPermission === 'default' ? 'workspace-write' : defaultPermission,
        }))
        if (generation !== runtime.connectionGeneration) return { ok: false }
        const display = projectCodexThread(result.thread)
        if (display === undefined) throw new Error(zhCN.runtime.codexInvalidResponse)
        const effectivePreset = codexPermissionPresetFromResponse(result)
        const created = codexSession(display, effectivePreset)
        const hostDeviceId = get().selectedDevice?.deviceId
        if (hostDeviceId === undefined) throw new Error(zhCN.runtime.connectHostFirst)
        set(currentState => ({
          sessions: [created, ...currentState.sessions.filter(item => item.sessionId !== created.sessionId)],
          ...(workspace === undefined ? {} : {
            workspaces: currentState.workspaces.map(item => item.workspaceId === workspace.workspaceId
              ? { ...item, sessionIds: [created.sessionId, ...item.sessionIds.filter(id => id !== created.sessionId)] }
              : item),
          }),
          busyAction: undefined,
        }))
        return await openOnSameHost(created)
      }
      if (isAcpManagedBackend(backend)) {
        if (explicitPath === undefined) throw new Error(zhCN.handoff.noWorkspaceAvailable)
        const cwd = explicitPath
        const client = acpClientForBackend(runtime.connection, backend)
        const created = await client.createSession(cwd, 'agent', backend)
        if (generation !== runtime.connectionGeneration) return { ok: false }
        const session = await applyDefaultAcpPermission(
          backend,
          client,
          {
            ...createAcpSessionForBackend(backend, created.sessionId, cwd, workspace?.title),
            ...(backend === 'opencode' && created.mode ? { agentPreset: created.mode } : {}),
          },
          defaultPermission,
        )
        if (generation !== runtime.connectionGeneration) return { ok: false }
        set(currentState => ({
          sessions: [session, ...currentState.sessions.filter(item => item.sessionId !== session.sessionId)],
          ...(workspace === undefined ? {} : {
            workspaces: currentState.workspaces.map(item => item.workspaceId === workspace.workspaceId
              ? {
                ...item,
                sessionIds: [session.sessionId, ...item.sessionIds.filter(id => id !== session.sessionId)],
                updatedAt: new Date().toISOString(),
              }
              : item),
          }),
          busyAction: undefined,
        }))
        return await openOnSameHost(session)
      }
      if (!targetWorkspaceId || !proxy || !confirmation) throw new Error(zhCN.handoff.noWorkspaceAvailable)
      const sessionId = await confirmation.submit(() => proxy.sessionCreate(targetWorkspaceId))
      if (generation !== runtime.connectionGeneration) return { ok: false }
      const permissionMatches = (session: RemoteSession) => {
        const permissions = session.projections?.values?.permissions
        return defaultPermission === 'default' || (typeof permissions === 'object' && permissions !== null
          && 'currentValue' in permissions && permissions.currentValue === defaultPermission)
      }
      const occupied = () => {
        // Retire the stale receipt. The picker keeps the original packet and
        // instruction on failure, without overwriting anything on this target.
        confirmation.confirmed(sessionId)
        return { ok: false, error: zhCN.errors.FULL_RESYNC_REQUIRED } as const
      }
      // Re-read before changing permissions on a recovered target. The ID
      // proves creation, not that another device has left the session unused.
      let sessions = recovering ? await proxy.sessionList({ fresh: true }) : undefined
      if (generation !== runtime.connectionGeneration) return { ok: false }
      const recovered = sessions?.find(session => session.sessionId === sessionId)
      if (sessions !== undefined && recovered === undefined) return { ok: false }
      if (recovered && !isUnused(recovered)) return occupied()
      if (defaultPermission !== 'default' && (!recovered || !permissionMatches(recovered))) {
        const sent = await confirmation.selectPermission(sessionId, defaultPermission)
        if (generation !== runtime.connectionGeneration) return { ok: false }
        if (sent) sessions = undefined
      }
      sessions ??= await proxy.sessionList()
      if (generation !== runtime.connectionGeneration) return { ok: false }
      const created = sessions.find(session => session.sessionId === sessionId)
      if (created === undefined) return { ok: false }
      if ((excludeSavedDraft || recovering) && !isUnused(created)) return occupied()
      if (!permissionMatches(created)) throw new Error(zhCN.settings.defaultPermissionNotConfirmed)
      confirmation.confirmed(sessionId)
      set(currentState => ({
        sessions: mergeHarnessActiveSessions(
          currentState.sessions,
          sessions,
          currentState.archivedSessionIds ?? [],
        ),
        busyAction: undefined,
        ...(workspace === undefined ? {} : {
          workspaces: currentState.workspaces.map(item => item.workspaceId === workspace.workspaceId
            ? { ...item, sessionIds: [sessionId, ...item.sessionIds.filter(id => id !== sessionId)] }
            : item),
        }),
      }))
      return await openBlankTarget(created, recovering || excludeSavedDraft)
    } catch (error) {
      if (generation !== runtime.connectionGeneration) return { ok: false }
      const message = friendlyError(error)
      set({ busyAction: undefined, error: message })
      return { ok: false, error: message }
    } finally {
      if (get().busyAction === 'create-session') set({ busyAction: undefined })
    }
  }

  return {
    /** Pull full `session/list` after a real catalog-change hint (or manual refresh). */
    async refreshSessionStatus() {
      if (get().connection.phase !== 'connected') return
      try {
        const rows = await runtime.connection.requireProxy().sessionList()
        set(state => {
          const known = new Set(state.sessions.map(item => item.sessionId))
          const marks: typeof state.sessionLifecycles = { ...state.sessionLifecycles }
          for (const row of state.sessions) {
            const fresh = rows.find(item => item.sessionId === row.sessionId)
            if (fresh === undefined) continue
            const entry = marks[row.sessionId]
            const wasRunning = entry?.running ?? row.running
            if (wasRunning === fresh.running) continue
            marks[row.sessionId] = {
              seq: entry?.seq ?? -1,
              turn: fresh.running ? undefined : entry?.turn,
              running: fresh.running,
              // A run that ended while the list was watching leaves the "done"
              // reminder; a fresh run clears it. Failure precision needs the
              // turn/end frame (followed sessions), which keeps `failed` marks.
              ...(fresh.running
                ? { finished: undefined }
                : { finished: entry?.finished === 'failed' ? 'failed' as const : 'completed' as const }),
            }
          }
          let changed = false
          const updated = state.sessions.map(row => {
            const fresh = rows.find(item => item.sessionId === row.sessionId)
            if (fresh === undefined || (fresh.running === row.running && fresh.updatedAt === row.updatedAt)) return row
            changed = true
            return { ...row, running: fresh.running, updatedAt: fresh.updatedAt }
          })
          const added = rows.filter(item => !known.has(item.sessionId))
          const selectedFresh = state.selectedSession === undefined
            ? undefined
            : rows.find(item => item.sessionId === state.selectedSession?.sessionId)
          // Preserve array identity when nothing moved so consumers do not
          // re-run memos on a no-op explicit refresh.
          return {
            sessionLifecycles: marks,
            ...(changed || added.length > 0
              ? { sessions: added.length > 0 ? [...added, ...updated] : updated }
              : {}),
            ...(state.selectedSession !== undefined && selectedFresh !== undefined
              && (selectedFresh.running !== state.selectedSession.running || selectedFresh.updatedAt !== state.selectedSession.updatedAt)
              ? { selectedSession: { ...state.selectedSession, running: selectedFresh.running, updatedAt: selectedFresh.updatedAt } }
              : {}),
          }
        })
      } catch { /* status refresh is best-effort */ }
    },

    /** Pull Harness workspaces + sessions after an event-driven membership change. */
    async syncHarnessCatalog() {
      if (get().connection.phase !== 'connected') return
      const generation = runtime.connectionGeneration
      const deviceId = get().selectedDevice?.deviceId
      const { config, identity } = get()
      let proxy: ReturnType<typeof runtime.connection.requireProxy>
      try {
        proxy = runtime.connection.requireProxy()
      } catch {
        return
      }
      const current = () => generation === runtime.connectionGeneration
        && get().config === config
        && get().identity === identity
        && get().connection.phase === 'connected'
        && get().selectedDevice?.deviceId === deviceId
        && (() => { try { return runtime.connection.requireProxy() === proxy } catch { return false } })()
      try {
        const metadataVersion = catalogMutationVersion(runtime.connection, 'harness')
        const [workspaces, rows] = await Promise.all([proxy.workspaceList(), proxy.sessionList()])
        if (!current() || metadataVersion !== catalogMutationVersion(runtime.connection, 'harness')) return
        if (!workspaces || !Array.isArray(workspaces.items) || !Array.isArray(rows)) return
        set(state => {
          const byId = new Map(rows.map(item => [item.sessionId, item]))
          const marks: typeof state.sessionLifecycles = { ...state.sessionLifecycles }
          for (const row of state.sessions) {
            if ((row.backend ?? 'harness') !== 'harness') continue
            const fresh = byId.get(row.sessionId)
            if (fresh === undefined) continue
            const entry = marks[row.sessionId]
            const wasRunning = entry?.running ?? row.running
            if (wasRunning === fresh.running) continue
            marks[row.sessionId] = {
              seq: entry?.seq ?? -1,
              turn: fresh.running ? undefined : entry?.turn,
              running: fresh.running,
              ...(fresh.running
                ? { finished: undefined }
                : { finished: entry?.finished === 'failed' ? 'failed' as const : 'completed' as const }),
            }
          }
          const nonHarnessWorkspaces = state.workspaces.filter(item => (item.backend ?? 'harness') !== 'harness')
          const selectedFresh = state.selectedSession === undefined
            ? undefined
            : byId.get(state.selectedSession.sessionId)
          const archivedSet = new Set(workspaces.archivedSessionIds ?? [])
          const currentPinned = state.pinnedSessionIds ?? []
          const nextPinnedSessionIds = workspaces.pinnedSessionIds !== undefined
            ? mergeBackendPinnedSessionIds(
                currentPinned,
                'harness',
                workspaces.pinnedSessionIds.filter(id => !archivedSet.has(id)),
              )
            : currentPinned.filter(id => !archivedSet.has(id))
          return {
            sessionLifecycles: marks,
            workspaces: [...nonHarnessWorkspaces, ...workspaces.items],
            sessions: mergeHarnessActiveSessions(
              state.sessions,
              rows,
              workspaces.archivedSessionIds ?? state.archivedSessionIds ?? [],
            ),
            archivedSessionIds: workspaces.archivedSessionIds,
            pinnedSessionIds: nextPinnedSessionIds,
            ...(selectedFresh === undefined ? {} : { selectedSession: selectedFresh }),
          }
        })
        persistCatalogState()
      } catch { /* background catalog sync is best-effort */ }
    },

    async loadArchivedSessions() {
      if (get().connection.phase !== 'connected') return
      let proxy: ReturnType<typeof runtime.connection.requireProxy>
      try {
        proxy = runtime.connection.requireProxy()
      } catch {
        return
      }
      if ((proxy as { supportsSessionListArchiveFilter?: () => boolean }).supportsSessionListArchiveFilter?.() !== true) {
        return
      }
      const archivedIds = get().archivedSessionIds ?? []
      if (archivedIds.length === 0) return
      const generation = runtime.connectionGeneration
      const signature = [...archivedIds].sort().join('\0')
      if (runtime.archivedSessionsLoadedGeneration === generation && runtime.archivedSessionsLoadedSignature === signature) {
        return
      }
      if (runtime.archivedSessionsFlight !== undefined) {
        return runtime.archivedSessionsFlight
      }
      const metadataVersion = catalogMutationVersion(runtime.connection, 'harness')
      const deviceId = get().selectedDevice?.deviceId
      const { config, identity } = get()
      const isCurrent = () => generation === runtime.connectionGeneration
        && get().config === config
        && get().identity === identity
        && get().connection.phase === 'connected'
        && get().selectedDevice?.deviceId === deviceId
        && (() => { try { return runtime.connection.requireProxy() === proxy } catch { return false } })()
      let flight: Promise<void> | undefined
      flight = (async () => {
        set({ archivedSessionsLoading: true })
        try {
          const archivedRows = await proxy.sessionList({ archivedFilter: 'archived' })
          if (!isCurrent()) return
          if (metadataVersion !== catalogMutationVersion(runtime.connection, 'harness')
            || signature !== [...(get().archivedSessionIds ?? [])].sort().join('\0')) return
          runtime.archivedSessionsLoadedGeneration = generation
          runtime.archivedSessionsLoadedSignature = signature
          set(state => ({
            sessions: mergeHarnessArchivedSessions(state.sessions, archivedRows, state.archivedSessionIds ?? []),
            archivedSessionsLoading: false,
          }))
          persistCatalogState()
        } catch {
          if (isCurrent()) set({ archivedSessionsLoading: false })
        } finally {
          if (runtime.archivedSessionsFlight === flight) {
            runtime.archivedSessionsFlight = undefined
            if (isCurrent()) {
              set({ archivedSessionsLoading: false })
              // Archive mutations may have joined this flight. Discard its stale
              // snapshot and refresh once for the new catalog, never replay a write.
              if (metadataVersion !== catalogMutationVersion(runtime.connection, 'harness')
                || signature !== [...(get().archivedSessionIds ?? [])].sort().join('\0')) {
                runtime.archivedSessionsLoadedSignature = undefined
                await get().loadArchivedSessions()
              }
            }
          }
        }
      })()
      runtime.archivedSessionsFlight = flight
      return flight
    },

    async openSession(session, options) {
      runtime.flushPendingMuxFrames()
      runtime.flushPendingCodexFrames()
      runtime.flushPendingCursorFrames()
      const compact = get().compactHistory
      const historyModeChanged = runtime.historyCompactMode !== undefined && runtime.historyCompactMode !== compact
      if (historyModeChanged) {
        runtime.browsePages.clear()
        runtime.acpOlderHistory.clear()
        set(state => ({ messages: Object.fromEntries(Object.entries(state.messages).map(([id, items]) =>
          [id, items.filter(item => isPendingInteraction(item)
            || (item.kind === 'tool' && item.state === 'running')
            || (item.kind === 'message' && (item.sendState !== undefined || item.streaming)))])) }))
      }
      runtime.historyCompactMode = compact
      const hostId = get().selectedDevice?.deviceId ?? ''
      const pageScope = browseScope(get()) + (get().compactHistory ? ':compact' : ':full')
      const pageKey = (id: string) => browseKey(pageScope, id)
      const canPersistSnapshot = () => Boolean(get().config?.baseUrl && get().selectedDevice?.identityKey)
      const memoryScope = browseScope(get())
      const cachedSnapshot = canPersistSnapshot() ? getCachedSessionMessages(memoryScope, session.sessionId) : undefined
      const inMemoryMessages = get().messages[session.sessionId]
      const usingSnapshot = !(inMemoryMessages && inMemoryMessages.length > 0) && Boolean(cachedSnapshot && cachedSnapshot.length > 0)
      if (usingSnapshot && cachedSnapshot !== undefined) {
        for (const item of cachedSnapshot) cachedSnapshotItems.add(item)
      }
      const savedMessages = (inMemoryMessages && inMemoryMessages.length > 0)
        ? inMemoryMessages
        : (cachedSnapshot && cachedSnapshot.length > 0 ? cachedSnapshot : undefined)
      const preservedMessages = session.backend === 'codex' && savedMessages !== undefined
        ? normalizeCachedCodexItems(savedMessages)
        : savedMessages
      const syncHandoffOrigin = (items: readonly ChatItem[] | undefined) => {
        if (!canPersistSnapshot() || items === undefined || items.length === 0) return
        const detected = extractHandoffOriginFromItems(items)
        if (detected !== undefined) recordHandoffOrigin(memoryScope, session.sessionId, detected)
      }

      if (get().connection.phase !== 'connected') {
        runtime.offlineOnlySessionIds.add(session.sessionId)
        syncHandoffOrigin(preservedMessages)
        set(state => ({
          busyAction: undefined,
          harnessTimeline: undefined,
          selectedSession: withCodexPermission(session),
          sessions: state.sessions.some(item => item.sessionId === session.sessionId)
            ? state.sessions
            : [session, ...state.sessions],
          ...(preservedMessages !== undefined && state.messages[session.sessionId] !== preservedMessages ? {
            messages: {
              ...state.messages,
              [session.sessionId]: preservedMessages,
            }
          } : {}),
          error: undefined,
          historyTurnIncomplete: false,
          historyLoadingOlder: false,
          sessionModels: undefined,
          modelSelecting: false,
          permissionSelecting: false,
          agentPresetOptions: undefined,
          agentPresetLoading: false,
          agentPresetSelecting: false,
          agentTeamToggling: false,
          historyHasMore: false,
          oldestLoadedSeq: undefined,
        }))
        void runtime.rememberRecentWorkspace(session).catch(() => undefined)
        set(state => ({ currentWorkSessionIds: [...state.currentWorkSessionIds.filter(id => id !== session.sessionId), session.sessionId].slice(-32) }))
        return true
      }

      const previous = get().selectedSession
      if (!historyModeChanged && previous !== undefined && !get().busyAction?.startsWith('session:') && !get().historyLoadingOlder) {
        runtime.browsePages.set(pageKey(previous.sessionId), {
          oldestLoadedSeq: get().oldestLoadedSeq, historyHasMore: get().historyHasMore,
        })
        if (runtime.browsePages.size > 32) runtime.browsePages.delete(runtime.browsePages.keys().next().value!)
      }
      const cachedPage = runtime.browsePages.get(pageKey(session.sessionId))
      const cachedItems = preservedMessages ?? []
      let cachedById = new Map(cachedItems.map(item => [item.id, item]))
      let contiguousCache = false
      let filteredStart: number | undefined
      let fillFilteredPage = false
      const noteFilteredPage = (start: number | undefined, items: ChatItem[]) => {
        filteredStart = start
        fillFilteredPage = start !== undefined && !hasConversation(items)
      }
      const browseLive = (items: ChatItem[], existing: ChatItem[], page: SessionHistoryPage) => {
        // A live Codex echo can overlap a fresh tail even after a gap in the
        // persisted records. Only matching history positions bridge the gap.
        contiguousCache = items.some(item => {
          const cached = cachedById.get(item.id)
          return cached !== undefined && (session.backend !== 'codex'
            || (item.nativeSeq !== undefined && cached.nativeSeq === item.nativeSeq))
        })
        // When the tail no longer overlaps, pagination starts from the new tail.
        // Retain live/optimistic rows and pending approvals/questions, not a misleading gap in cached history.
        // hasMore describes the prefix only. The returned tail can roll back
        // both individual revisions and whole rows, even on a long session.
        const byId = session.backend === 'codex' || page.throughSeq !== undefined
          ? new Map(items.map(item => [item.id, item])) : undefined
        const pageStart = page.hasMore ? page.compactOldestSeq ?? oldestSeq(page.events) : undefined
        const retained = existing.filter(item => {
          if (item.id.startsWith('local:') || isPendingInteraction(item)) return true
          // A result can update a cached call in place while the read is pending.
          if (cachedById.get(item.id) !== item) return true
          if (!contiguousCache) return false
          if (!byId) return true
          const row = byId.get(item.id)
          if (row !== undefined) return !isNewerRevision(item, row)
          return pageStart !== undefined && (item.nativeOrderSeq ?? item.nativeSeq ?? Infinity) < pageStart
        })
        // Do not resurrect completed tools from a previously live/cached tail.
        // New frames and the older prefix are outside the refreshed snapshot.
        return retained.filter(item => !isSettledEphemeralInteraction(item)
          && !(filteredStart !== undefined && item.kind === 'tool'
            && (cachedById.get(item.id) === item || cachedSnapshotItems.has(item))
            && (item.nativeSeq ?? Infinity) >= filteredStart))
      }
      runtime.clearCodexRecoveryTimer()
      runtime.clearCursorRecoveryTimer()
      runtime.sessionReadAbort?.abort()
      const readAbort = new AbortController()
      runtime.sessionReadAbort = readAbort
      const loadGeneration = ++runtime.sessionLoadGeneration
      const connectionGeneration = runtime.connectionGeneration
      const current = () => loadGeneration === runtime.sessionLoadGeneration
        && connectionGeneration === runtime.connectionGeneration && !readAbort.signal.aborted
      let completed = false
      let hasPrompt = false
      const pageState = (hasMore: boolean, oldest: number | undefined, items: ChatItem[]) => {
        // Already loaded older pages remain contiguous with a refreshed tail.
        const retained = cachedPage?.oldestLoadedSeq
        hasPrompt = items.some(isHistoryPrompt) || (contiguousCache && (inMemoryMessages ?? []).some(isHistoryPrompt))
        return hasMore && contiguousCache && retained !== undefined && oldest !== undefined && retained <= oldest
          ? cachedPage! : { historyHasMore: hasMore, oldestLoadedSeq: oldest }
      }
      const finishOpen = async () => {
        void runtime.rememberRecentWorkspace(session).catch(() => undefined)
        if (!current() || get().selectedSession?.sessionId !== session.sessionId) return false
        set(state => ({ currentWorkSessionIds: [...state.currentWorkSessionIds.filter(id => id !== session.sessionId), session.sessionId].slice(-32) }))
        return true
      }
      // Reset per-session view state up front: `historyLoadingOlder` and the
      // model catalog belong to the previous session and must not leak into the
      // new one (stuck pagination spinners, codex prompts sent with the previous
      // session's model).
      set(state => ({
        busyAction: `session:${session.sessionId}`,
        harnessTimeline: undefined,
        codexReadySessionId: undefined,
        acpReadOnlySessionId: undefined,
        selectedSession: withCodexPermission(session),
        ...(preservedMessages !== undefined && state.messages[session.sessionId] !== preservedMessages ? {
          messages: {
            ...state.messages,
            [session.sessionId]: preservedMessages,
          }
        } : {}),
        historyHasMore: cachedPage?.historyHasMore ?? false,
        oldestLoadedSeq: cachedPage?.oldestLoadedSeq,
        error: undefined,
        historyTurnIncomplete: false,
        historyLoadingOlder: false,
        sessionModels: undefined,
        modelSelecting: false,
        permissionSelecting: false,
        agentPresetOptions: undefined,
        agentPresetLoading: false,
        agentPresetSelecting: false,
        agentTeamToggling: false,
        sessionLifecycles: state.sessionLifecycles[session.sessionId] === undefined
          ? state.sessionLifecycles
          : {
            ...state.sessionLifecycles,
            [session.sessionId]: { ...state.sessionLifecycles[session.sessionId]!, finished: undefined },
          },
      }))
      const load = async () => {
        await runtime.connection.configureHistory(compact)
        if (!current()) return
        if (session.backend === 'codex') {
          void runtime.closeActiveCodexStream()
          void runtime.closeActiveCursorStream()
          const client = runtime.connection.requireCodex()
          const threadId = codexThreadId(session)
          const recoveryDelaysMs = [1_500, 3_000, 6_000, 12_000] as const
          const nonRetryableRecoveryCodes = new Set([
            'FEATURE_NOT_SUPPORTED',
            'CODEX_AUTH_REQUIRED',
            'CODEX_THREAD_NOT_ALLOWED',
            'CODEX_BINARY_UNAVAILABLE',
            'CODEX_CLOSED',
            'THREAD_NOT_FOUND',
          ])
          const isCurrentCodexSession = () => current()
            && get().connection.phase === 'connected'
            && get().selectedSession?.sessionId === session.sessionId
          const mergeSnapshot = (page: SessionHistoryPage, items: ChatItem[], existing: ChatItem[]) =>
            mergeCodexHistory(page.events, items, existing, (rows, live) =>
              mergeHistoryAndLive(rows, browseLive(rows, live, page)))
          const applyCodexSnapshot = (
            titleAtRead: string | undefined,
            read: Awaited<ReturnType<typeof readCodexSession>>,
            history: Awaited<ReturnType<typeof readCodexHistoryPage>>,
          ) => {
            completed = history.goalActive !== true && history.activeTurnId === undefined && read.session.running === false
              && (record(read.thread.status).type === 'idle' || latestHistoryLifecycle(history.events)?.running === false)
            const timeline = createCodexTimelineState({ ...read.thread, turns: [] })
            if (timeline === undefined) throw new Error(zhCN.runtime.codexInvalidResponse)
            const activeTurnId = history.activeTurnId !== undefined
              && !runtime.isCodexTurnCompleted(threadId, history.activeTurnId)
              ? history.activeTurnId
              : undefined
            if (history.goalActive !== undefined) timeline.session.goalActive = history.goalActive
            runtime.activeCodexTimeline = syncActiveCodexTurn(timeline, activeTurnId)
            const items = foldHistory(history.events, session.sessionId, true)
            noteFilteredPage(history.compactOldestSeq, items)
            set(state => {
              const latestSession = state.sessions.find(item => item.sessionId === session.sessionId) ?? session
              const first = history.hasMore ? undefined : items.find(item => item.kind === 'message' && item.role === 'user')
              const snapshot = mergeCodexTitle({
                ...latestSession,
                ...read.session,
                ...(latestSession.title && latestSession.title !== titleAtRead ? { title: latestSession.title } : {}),
                running: activeTurnId !== undefined || history.goalActive === true,
              }, latestSession, first?.kind === 'message' ? first.text : undefined)
              const nextSession = history.permissionPreset === undefined
                ? snapshot
                : withCodexPermission(snapshot, history.permissionPreset)
              const prevList = state.messages[session.sessionId]
              const codexMerged = mergeSnapshot(history, items, prevList ?? [])
              completed = completed && !codexMerged.some(isPendingInteraction)
              const codexSettled = activeTurnId !== undefined
                ? settleTurnItems(codexMerged, undefined, activeTurnId)
                : settleTurnItems(codexMerged)
              const nextList = reuseUnchangedChatItems(prevList, codexSettled)
              if (nextList !== prevList && canPersistSnapshot()) saveSessionMessagesSnapshot(memoryScope, session.sessionId, nextList)
              syncHandoffOrigin(nextList)
              return {
                selectedSession: state.selectedSession?.sessionId === session.sessionId ? nextSession : state.selectedSession,
                sessions: state.sessions.map(item => item.sessionId === session.sessionId ? nextSession : item),
                messages: nextList === prevList
                  ? state.messages
                  : {
                    ...state.messages,
                    [session.sessionId]: nextList,
                  },
                ...pageState(history.hasMore, history.compactOldestSeq ?? oldestSeq(history.events), items),
              }
            })
          }
          const applyCodexRefreshedHistory = (
            history: Awaited<ReturnType<typeof readCodexHistoryPage>>,
            snapshotActiveTurnId: string | undefined,
            goalBeforeRefresh: boolean | undefined,
          ) => {
            const items = foldHistory(history.events, session.sessionId, true)
            noteFilteredPage(history.compactOldestSeq, items)
            const activeTurnId = history.activeTurnId !== undefined
              && !runtime.isCodexTurnCompleted(threadId, history.activeTurnId)
              ? history.activeTurnId
              : undefined
            const timelineTurnId = runtime.activeCodexTimeline?.session.nativeId === threadId
              ? runtime.activeCodexTimeline.activeTurnId
              : undefined
            const liveNewTurnId = timelineTurnId !== undefined && timelineTurnId !== snapshotActiveTurnId
              ? timelineTurnId
              : undefined
            const effectiveActiveTurnId = activeTurnId ?? liveNewTurnId
            const timeline = runtime.activeCodexTimeline
            const liveGoal = timeline?.session.goalActive
            const goalActive = liveGoal === goalBeforeRefresh ? history.goalActive ?? liveGoal : liveGoal
            const running = effectiveActiveTurnId !== undefined || goalActive === true
            if (timeline?.session.nativeId === threadId) {
              runtime.activeCodexTimeline = syncActiveCodexTurn(
                { ...timeline, session: { ...timeline.session, goalActive } },
                effectiveActiveTurnId,
              )
            }
            set(state => {
              const prevList = state.messages[session.sessionId]
              completed = completed && !running
              const codexMerged = mergeSnapshot(history, items, prevList ?? [])
              completed = completed && !codexMerged.some(isPendingInteraction)
              const codexSettled = effectiveActiveTurnId !== undefined
                ? settleTurnItems(codexMerged, undefined, effectiveActiveTurnId)
                : settleTurnItems(codexMerged)
              const nextList = reuseUnchangedChatItems(prevList, codexSettled)
              if (nextList !== prevList && canPersistSnapshot()) saveSessionMessagesSnapshot(memoryScope, session.sessionId, nextList)
              syncHandoffOrigin(nextList)
              const syncRunning = (item: RemoteSession): RemoteSession => item.sessionId === session.sessionId
                ? { ...item, running }
                : item
              return {
                selectedSession: state.selectedSession === undefined ? undefined : syncRunning(state.selectedSession),
                sessions: state.sessions.map(syncRunning),
                messages: nextList === prevList
                  ? state.messages
                  : {
                    ...state.messages,
                    [session.sessionId]: nextList,
                  },
                ...pageState(history.hasMore, history.compactOldestSeq ?? oldestSeq(history.events), items),
              }
            })
          }
          const openCodexSubscription = async (recovering: boolean) => {
            const snapshotActiveTurnId = runtime.activeCodexTimeline?.session.nativeId === threadId
              ? runtime.activeCodexTimeline.activeTurnId
              : undefined
            let subscribedStream: import('@ds-harness-remote/client-core').CodexStream | undefined
            let streamClosed = false
            let ready = false
            const stream = await client.subscribe(
              threadId,
              frame => { if (current()) runtime.enqueueCodexFrame(loadGeneration, frame) },
              // History reads can abort locally. An open must retain its ACK so
              // a superseded load can close the subscription created on the Host.
              undefined,
              reason => {
                streamClosed = true
                if (!current()) return
                if (subscribedStream !== undefined && runtime.activeCodexStream !== subscribedStream) return
                if (subscribedStream === undefined && runtime.activeCodexTimeline?.session.nativeId !== threadId) return
                runtime.activeCodexStream = undefined
                runtime.activeCodexTimeline = undefined
                set(state => ({
                  codexReadySessionId: undefined,
                  sessions: state.sessions.map(item => item.sessionId === session.sessionId ? withCodexPermission({ ...item, running: false }) : item),
                  selectedSession: state.selectedSession?.sessionId === session.sessionId
                    ? withCodexPermission({ ...state.selectedSession, running: false })
                    : state.selectedSession,
                  ...(reason === 'failed' ? { error: zhCN.runtime.codexUnavailable } : {}),
                }))
                if (ready && reason === 'failed' && get().connection.phase === 'connected'
                  && get().selectedSession?.sessionId === session.sessionId) {
                  scheduleCodexRecovery(0)
                }
              },
            )
            if (!current()) { await stream.close().catch(() => undefined); return }
            if (streamClosed) {
              await stream.close().catch(() => undefined)
              throw new Error(zhCN.runtime.codexUnavailable)
            }
            subscribedStream = stream
            runtime.activeCodexStream = stream
            if (stream.replayTruncated === true) {
              // Only frames arriving after this second read starts are live deltas.
              runtime.flushPendingCodexFrames()
              cachedById = new Map(get().messages[session.sessionId]?.map(item => [item.id, item]))
              const goalBeforeRefresh = runtime.activeCodexTimeline?.session.goalActive
              let refreshed: Awaited<ReturnType<typeof readCodexHistoryPage>>
              try {
                refreshed = await readCodexHistoryPage(client, threadId, undefined, HISTORY_PAGE_SIZE, readAbort.signal)
              } catch (error) {
                if (runtime.activeCodexStream === stream) {
                  runtime.activeCodexStream = undefined
                  runtime.activeCodexTimeline = undefined
                }
                await stream.close().catch(() => undefined)
                throw error
              }
              if (!current()) {
                if (runtime.activeCodexStream === stream) runtime.activeCodexStream = undefined
                await stream.close().catch(() => undefined)
                return
              }
              if (streamClosed || runtime.activeCodexStream !== stream) {
                if (runtime.activeCodexStream === stream) runtime.activeCodexStream = undefined
                await stream.close().catch(() => undefined)
                throw new Error(zhCN.runtime.codexUnavailable)
              }
              runtime.flushPendingCodexFrames()
              applyCodexRefreshedHistory(refreshed, snapshotActiveTurnId, goalBeforeRefresh)
            }
            ready = true
            set(state => ({
              ...(recovering ? {} : { busyAction: undefined }),
              codexReadySessionId: session.sessionId,
              ...(recovering && state.error === zhCN.runtime.codexUnavailable ? { error: undefined } : {}),
            }))
            runtime.flushPendingCodexFrames()
            const goalAtRead = runtime.activeCodexTimeline?.session.goal
            void Promise.resolve().then(() => client.getGoal(threadId, readAbort.signal)).then(goal => {
              runtime.flushPendingCodexFrames()
              if (isCurrentCodexSession() && runtime.activeCodexStream === stream
                && runtime.activeCodexTimeline?.session.goal === goalAtRead) {
                get().handleCodexFrame(codexGoalFrame(threadId, goal))
              }
            }).catch(() => undefined)
            void runtime.refreshCodexModels(session.sessionId)
          }
          const loadAndApplyCodexSnapshot = async (activeCheck: () => boolean, restorePermission = false) => {
            if (!activeCheck()) return false
            const titleAtRead = get().sessions.find(item => item.sessionId === session.sessionId)?.title
            const [read, history] = await Promise.all([
              readCodexSession(client, threadId, readAbort.signal),
              readCodexHistoryPage(client, threadId, undefined, HISTORY_PAGE_SIZE, readAbort.signal),
            ])
            if (!activeCheck()) return false
            if (restorePermission && history.lastConfirmedPermissionPreset && !history.activeTurnId && !history.goalActive) {
              // The Host checks its own live state. Never supply a cached preset as an override.
              const result = await client.request('thread/resume', { threadId, restoreLastConfirmed: true }, readAbort.signal)
                .catch(() => undefined)
              if (!activeCheck()) return false
              const confirmed = codexPermissionPresetFromResponse(result)
              if (confirmed) history.permissionPreset = confirmed
            }
            applyCodexSnapshot(titleAtRead, read, history)
            return true
          }
          const scheduleCodexRecovery = (attempt: number) => {
            const delayMs = recoveryDelaysMs[attempt]
            if (delayMs === undefined) return
            runtime.scheduleCodexRecovery(delayMs, () => {
              void (async () => {
                const canRecover = () => isCurrentCodexSession()
                  && runtime.activeCodexStream === undefined
                  && !get().busyAction?.startsWith('session:')
                if (!canRecover()) return
                try {
                  if (!await loadAndApplyCodexSnapshot(canRecover)) return
                  await openCodexSubscription(true)
                } catch (error) {
                  if (!canRecover()) return
                  const code = typeof (error as { code?: unknown })?.code === 'string'
                    ? (error as { code: string }).code
                    : undefined
                  if (code !== undefined && nonRetryableRecoveryCodes.has(code)) return
                  if (attempt + 1 < recoveryDelaysMs.length) scheduleCodexRecovery(attempt + 1)
                }
              })()
            })
          }
          if (!await loadAndApplyCodexSnapshot(current, true)) return
          await openCodexSubscription(false)
          return
        }
        if (isAcpManagedBackend(session.backend)) {
          const acpBackend = session.backend
          await runtime.closeActiveCodexStream()
          await runtime.closeActiveCursorStream()
          if (!current()) return
          const existingMessages = get().messages[session.sessionId] ?? []
          const priorSelected = get().selectedSession
          const terminalRevision = runtime.acpTerminalRevisions.get(session.sessionId) ?? 0
          const preOpenRunning = session.running || (priorSelected?.sessionId === session.sessionId && priorSelected.running)
          // Retire or drop dead in-flight streaming chunks from the prior connection
          const cleanExisting = existingMessages.filter(item => !(item.kind === 'message' && (item.streaming || item.id === 'cursor-assistant-live' || item.id === 'cursor-user-live')))
          const initialAcpIds = new Set(cleanExisting.map(item => item.id))
          const initialTitle = session.title
          const initialBlank = session.blank
          const initialTitleOverridden = session.titleOverridden
          const initialAgentPreset = session.agentPreset
          const initialAvailableCommands = session.availableCommands
          const initialTodos = session.projections?.values?.todos
          const initialContextPressure = session.projections?.values?.contextPressure
          runtime.beginAcpOpenMeta?.(session.sessionId)
          runtime.clearPendingAcpModelSelection?.()
          const openModelRevision = runtime.bumpAcpModelRevision?.() ?? 0
          // History replaces the previous connection's projection. Retain existing displayed
          // messages so opening or reconnecting does not flash white, then in-place merge.
          set(state => ({
            selectedSession: {
              ...session,
              running: session.running || (state.selectedSession?.sessionId === session.sessionId && state.selectedSession.running),
            },
            sessionModels: undefined,
            historyHasMore: false,
            ...(cleanExisting.length !== existingMessages.length
              ? { messages: { ...state.messages, [session.sessionId]: cleanExisting } }
              : {}),
          }))
          const acpClient = acpClientForBackend(runtime.connection, acpBackend)
          const [details, readOnly, imageLimits] = await Promise.all([
            (async () => {
              if (typeof acpClient.loadSessionDetails === 'function') {
                try {
                  const readOptions = acpClient.supportsHistoryPagination?.() ? { maxMessages: HISTORY_PAGE_SIZE } : undefined
                  return await readAcpHistory(acpClient, cursorNativeId(session), acpBackend, readAbort.signal, readOptions)
                } catch (err) {
                  if (acpBackend !== 'cursor') throw err
                  return { events: [] as unknown[] }
                }
              }
              const events = BUILT_IN_ACP_HISTORY_BACKENDS.has(acpBackend)
                ? await readAcpBackendHistory(acpBackend, acpClient, cursorNativeId(session), readAbort.signal)
                : [] as unknown[]
              return { events }
            })(),
            runtime.ensureCursorStream(session, current).catch((error: unknown) => {
              if (!(error instanceof Error) || !('code' in error) || error.code !== 'CURSOR_SESSION_OWNED') throw error
              return true
            }),
            acpBackend === 'opencode' ? opencodeImageLimits(acpClient, readAbort.signal) : undefined,
          ])
          if (!current()) return
          runtime.flushPendingCursorFrames()
          // Every native-catalog ACP backend serves `dsh/sessionHistory`: a read
          // that reports an idle turn with no events means the session has no
          // history yet, so its first prompt has no predecessor to reconcile
          // against. Cursor is excluded: its history reader is optional on the
          // Host, which answers with an empty list even for a session that does
          // have history, so emptiness proves nothing there.
          if (acpBackend !== 'cursor' && details.running === false && details.events.length === 0 && details.compactOldestSeq === undefined) {
            runtime.emptyAcpHistory = { sessionId: session.sessionId, loadGeneration, connectionGeneration }
          } else if (runtime.emptyAcpHistory?.sessionId === session.sessionId) {
            runtime.emptyAcpHistory = undefined
          }
          const models = normalizeAcpModels(details.models, acpBackend)
          const items = foldAcpHistory(details.events, session.sessionId, get().messages[session.sessionId])
          noteFilteredPage(details.compactOldestSeq, items)
          const historyContextPressure = details.contextUsage !== undefined
            ? {
                used: details.contextUsage.used,
                size: details.contextUsage.size,
                ratio: details.contextUsage.size > 0
                  ? Math.min(1, Math.max(0, details.contextUsage.used / details.contextUsage.size))
                  : 0,
              }
            : undefined
          let enrichedSession: RemoteSession = {
            ...session,
            ...(details.modes?.currentModeId ? { agentPreset: details.modes.currentModeId } : {}),
            ...(details.availableCommands ? { availableCommands: details.availableCommands } : {}),
            projections: {
              ...session.projections,
              values: {
                ...session.projections?.values,
                ...(acpBackend === 'opencode' ? { imageLimits } : {}),
                ...(historyContextPressure !== undefined ? { contextPressure: historyContextPressure } : {}),
                permissions: details.permissionPreset
                  ? acpPermissionsValue(details.permissionPreset)
                  : (session.projections?.values?.permissions ?? acpPermissionsValue()),
              },
            },
          }
          set(state => {
            const prevList = state.messages[session.sessionId]
            const currentMessages = prevList ?? []
            const hasAcpHistory = details.events.length > 0 || acpBackend !== 'cursor'
            const currentLocals = new Map(currentMessages.filter(item => item.id.startsWith('local:')).map(item => [item.id, item]))
            const cached = hasAcpHistory ? cleanExisting.map(item => currentLocals.get(item.id) ?? item) : []
            const { history, confirmedIds, retainedIds, supersededIds } = reconcileAcpCachedPrompts(items, cached, {
              snapshotItems: cachedSnapshotItems,
              historyRunning: details.running,
              historyHasMore: details.hasMore,
            })
            const historyWithCachedTail = retainedIds.size === 0 ? history
              : [...history, ...currentMessages.filter(item => retainedIds.has(item.id))]
            const liveDeltas = currentMessages.filter(item => !retainedIds.has(item.id) && !isSettledEphemeralInteraction(item) && (!initialAcpIds.has(item.id)
              || (item.id.startsWith('local:') && !confirmedIds.has(item.id) && !supersededIds.has(item.id))
              || isPendingInteraction(item)))
            const merged = hasAcpHistory
              ? mergeAcpHistoryAndLive(historyWithCachedTail, liveDeltas)
              : mergeHistoryAndLive(items, liveDeltas)
            const currentSession = state.selectedSession?.sessionId === session.sessionId
              ? state.selectedSession
              : state.sessions.find(item => item.sessionId === session.sessionId)
            const hasLiveTurnInFlight = merged.some(item =>
              (item.kind === 'message' && item.streaming === true)
              || ((item.kind === 'message' || item.kind === 'tool') && item.turn?.startsWith('acp-live:') && item.turnEnd === undefined),
            )
            const liveTurnSettled = liveDeltas.some(item =>
              (item.kind === 'message' || item.kind === 'tool') && item.turn?.startsWith('acp-live:') && item.turnEnd !== undefined,
            )
            const resolvedRunning = hasLiveTurnInFlight
              ? true
              : details.running === false
                ? false
                : details.running === true
                  ? (liveTurnSettled || (runtime.acpTerminalRevisions.get(session.sessionId) ?? 0) !== terminalRevision || (preOpenRunning && currentSession?.running === false) ? false : true)
                  : (currentSession?.running ?? session.running)
            const settled = resolvedRunning === false ? settleTurnItems(merged) : merged
            const paged = resolveAcpHistoryPage(runtime.acpOlderHistory, session.sessionId, settled, details)
            completed = details.running === false && resolvedRunning === false && !merged.some(isPendingInteraction)
            hasPrompt = paged.tail.some(isHistoryPrompt)
            const nextList = reuseUnchangedChatItems(prevList, paged.tail)
            if (nextList !== prevList && canPersistSnapshot()) saveSessionMessagesSnapshot(memoryScope, session.sessionId, nextList)
            syncHandoffOrigin(settled)
            const liveSelected = state.selectedSession?.sessionId === session.sessionId
              ? state.selectedSession
              : undefined
            const liveFields = runtime.getAcpOpenLiveMeta?.(session.sessionId)
            const keepLiveTitle = liveSelected !== undefined && (
              liveSelected.title !== initialTitle
              || liveSelected.blank !== initialBlank
              || liveSelected.titleOverridden !== initialTitleOverridden
              || liveFields?.has('title') === true
            )
            const keepLiveMode = liveSelected?.agentPreset !== undefined && (
              liveSelected.agentPreset !== initialAgentPreset
              || liveFields?.has('mode') === true
            )
            const keepLiveCommands = liveSelected?.availableCommands !== undefined && (
              liveSelected.availableCommands !== initialAvailableCommands
              || liveFields?.has('commands') === true
            )
            const liveTodos = liveSelected?.projections?.values?.todos
            const keepLiveTodos = liveTodos !== undefined && (
              liveTodos !== initialTodos
              || liveFields?.has('todos') === true
            )
            const liveContextPressure = liveSelected?.projections?.values?.contextPressure
            const keepLiveContextPressure = liveContextPressure !== undefined && (
              liveContextPressure !== initialContextPressure
              || liveFields?.has('contextPressure') === true
            )
            const keepLivePendingCatalog = liveSelected?.projections?.values?.pendingCatalog === true
              || liveFields?.has('pendingCatalog') === true
            const mergedSession: RemoteSession = {
              ...enrichedSession,
              ...(keepLiveTitle ? {
                title: liveSelected.title,
                blank: liveSelected.blank,
                ...(liveSelected.titleOverridden ? { titleOverridden: true } : {}),
              } : {}),
              ...(keepLiveMode ? { agentPreset: liveSelected.agentPreset } : {}),
              ...(keepLiveCommands ? { availableCommands: liveSelected.availableCommands } : {}),
              ...(keepLiveTodos || keepLiveContextPressure || keepLivePendingCatalog
                ? {
                    projections: {
                      ...enrichedSession.projections,
                      values: {
                        ...enrichedSession.projections?.values,
                        ...(keepLiveTodos ? { todos: liveTodos } : {}),
                        ...(keepLiveContextPressure ? { contextPressure: liveContextPressure } : {}),
                        ...(keepLivePendingCatalog ? { pendingCatalog: true } : {}),
                      },
                    },
                  }
                : {}),
            }
            const resolvedModels = runtime.applyPendingAcpModelSelection
              ? runtime.applyPendingAcpModelSelection(session.sessionId, acpBackend, models, openModelRevision)
              : models
            const active = liveSelected !== undefined
              ? { ...liveSelected, ...mergedSession, running: resolvedRunning }
              : { ...mergedSession, running: resolvedRunning }
            enrichedSession = active
            return {
              selectedSession: active,
              sessions: state.sessions.some(item => item.sessionId === session.sessionId)
                ? state.sessions.map(item => item.sessionId === session.sessionId ? active : item)
                : [active, ...state.sessions],
              messages: nextList === prevList
                ? state.messages
                : {
                  ...state.messages,
                  [session.sessionId]: nextList,
                },
              sessionModels: state.sessionModels ?? resolvedModels,
              historyHasMore: paged.historyHasMore,
              oldestLoadedSeq: paged.oldestLoadedSeq,
              busyAction: undefined,
              acpReadOnlySessionId: readOnly ? session.sessionId : undefined,
              ...(details.modes?.availableModes
                ? {
                    agentPresetOptions: details.modes.availableModes.map(m => ({
                      id: m.id,
                      isDefault: m.id === 'default' || m.id === (keepLiveMode ? liveSelected.agentPreset : details.modes?.currentModeId),
                      ...(m.name !== undefined ? { name: m.name } : {}),
                      ...(m.description !== undefined ? { description: m.description } : {}),
                    })),
                  }
                : {}),
            }
          })
          if (!readOnly && !models) void runtime.refreshAcpModels(enrichedSession, current)
          return
        }
        void runtime.closeActiveCodexStream()
        void runtime.closeActiveCursorStream()
        // configureHistory can yield while the previous follow is still active.
        // Drain its last frames before marking the baseline for this read.
        runtime.flushPendingMuxFrames()
        if (!current()) return
        const atRead = get().messages[session.sessionId]
        if (atRead !== preservedMessages) cachedById = new Map(atRead?.map(item => [item.id, item]))
        const follow = { sessionId: session.sessionId, current, hasLifecycle: false, deltas: [] as HistoryEntry[] }
        const proxy = runtime.connection.requireProxy()
        const id = session.sessionId
        // Install the baseline synchronously on return from sessionHistory.
        // Waiting for feedback here lets live deltas append to the old attempt.
        let ratings: AppState['feedbackBySession'][string] | undefined
        const feedback = proxy.messageFeedbackList(id).then(rows => {
          ratings = new Map(rows.map(row => [row.messageId, row.rating]))
        }).catch(() => undefined)
        let history
        runtime.pendingFollow = follow
        try {
          history = await proxy.sessionHistory(id, undefined, HISTORY_PAGE_SIZE, isSubagentSession(session) ? session.parentSessionId : undefined)
          if (!current()) return
          // Include queued deltas and the snapshot's inbox before reconciling delivery.
          runtime.flushPendingMuxFrames()
        } finally {
          if (runtime.pendingFollow === follow) runtime.pendingFollow = undefined
        }
        const after = history.throughSeq
        const newer = after === undefined ? [] : follow.deltas.filter(({ event }) => event.seq > after)
        const items = foldHistory(newer.length ? history.events.concat(newer) : history.events, session.sessionId, true)
        noteFilteredPage(history.compactOldestSeq, items)
        set(state => {
          const latest = state.sessions.find(item => item.sessionId === session.sessionId)
            ?? (state.selectedSession?.sessionId === session.sessionId ? state.selectedSession : session)
          const lifecycle = latestHistoryLifecycle(history.events, latest.running)
          const liveLifecycle = state.sessionLifecycles[session.sessionId]
          const authoritativeLifecycle = (follow.hasLifecycle || after === undefined)
            && liveLifecycle !== undefined && liveLifecycle.seq > (after ?? lifecycle?.seq ?? -1)
            ? liveLifecycle : lifecycle
          const sessionLifecycles = { ...state.sessionLifecycles }
          if (authoritativeLifecycle !== undefined) sessionLifecycles[session.sessionId] = authoritativeLifecycle
          else if (after !== undefined) delete sessionLifecycles[session.sessionId]
          completed = authoritativeLifecycle?.running === false
          const nextSession = { ...latest, running: authoritativeLifecycle?.running ?? latest.running }
          // Reconcile local delivery states against Host truth — only when a real
          // `inbox` snapshot exists (the key itself, not merely the projection
          // channel), and only for rows created before this connection. The
          // reconciliation marks, never deletes: a late `user/message` echo still
          // replaces the row by requestRpcId, so a misjudgment self-heals.
          const inboxSnapshot = latest.projections?.values?.inbox
          const userQuestionsSnapshot = latest.projections?.values?.userQuestions
          const prevList = state.messages[session.sessionId]
          // Fractional chunk positions belong to one follow. A retry can
          // reuse the same turn/step with a shorter, authoritative prefix.
          const liveItems = browseLive(items, prevList ?? [], history).filter(item => item.kind !== 'message' || !item.streaming)
          const historyRpcIds = new Set(items.flatMap(item => item.kind === 'message' && item.requestRpcId !== undefined ? [item.requestRpcId] : []))
          const queuedRpcIds = inboxSnapshot === undefined ? undefined : inboxRpcIds(inboxSnapshot)
          const reconciledLive = queuedRpcIds === undefined ? liveItems : reconcileDeliveryStates(
            liveItems,
            queuedRpcIds,
            historyRpcIds,
            runtime.connectionStartedAt,
          )
          // A prompt acknowledged on this connection can still be missing from
          // both history and the inbox (lost event after commit). Once the Host
          // proves the session is idle and neither source knows the requestId,
          // settle the optimistic row as unconfirmed instead of leaving the
          // composer stuck on "sending" forever. Late echoes still replace it.
          const runningNow = nextSession.running === true || authoritativeLifecycle?.running === true
          const settledLive = queuedRpcIds === undefined || runningNow ? reconciledLive : reconciledLive.map(item =>
            item.kind === 'message' && item.id.startsWith('local:')
            && (item.sendState === undefined || item.sendState === 'queued') && item.requestRpcId !== undefined
            && !queuedRpcIds.has(item.requestRpcId) && !historyRpcIds.has(item.requestRpcId)
              ? { ...item, sendState: 'unconfirmed' as const }
              : item,
          )
          const merged = applyFeedback(mergeHistoryAndLive(items, settledLive, history.throughSeq), ratings ?? state.feedbackBySession[id])
          const withQuestions = userQuestionsSnapshot === undefined
            ? merged
            : reconcileUserQuestionsProjection(merged, session.sessionId, userQuestionsSnapshot, inboxSnapshot)
          completed = completed && !withQuestions.some(isPendingInteraction)
          const hasRunningAskUserTool = items.some(item => item.kind === 'tool' && item.state === 'running' && (item.toolKey ?? item.toolName) === 'ask_user_question')
          const effectivelyRunning = nextSession.running || (authoritativeLifecycle === undefined && hasRunningAskUserTool)
          const activeTurn = authoritativeLifecycle?.turn
            ?? (effectivelyRunning ? [...items].reverse().find(item => item.turn !== undefined && item.turnEnd === undefined)?.turn : undefined)
          const restored = effectivelyRunning === false ? settleTurnItems(withQuestions)
            : activeTurn === undefined ? withQuestions : settleTurnItems(withQuestions, undefined, activeTurn)
          const nextList = reuseUnchangedChatItems(prevList, restored)
          if (nextList !== prevList && canPersistSnapshot()) saveSessionMessagesSnapshot(memoryScope, session.sessionId, nextList)
          syncHandoffOrigin(nextList)
          return {
            selectedSession: nextSession,
            sessions: state.sessions.map(item => item.sessionId === session.sessionId ? nextSession : item),
            sessionLifecycles,
            historyTurnIncomplete: false,
            historyLoadingOlder: false,
            feedbackBySession: ratings === undefined ? state.feedbackBySession : { ...state.feedbackBySession, [session.sessionId]: ratings },
            messages: nextList === prevList
              ? state.messages
              : { ...state.messages, [session.sessionId]: nextList },
            ...pageState(history.hasMore, history.compactOldestSeq ?? oldestSeq(history.events), items),
            busyAction: ratings === undefined ? state.busyAction : undefined,
          }
        })
        if (ratings === undefined) {
          await feedback
          if (!current()) return
          set(state => {
            const busyAction = state.busyAction === `session:${id}` ? undefined : state.busyAction
            if (!ratings) return { busyAction }
            const list = state.messages[id] ?? []
            const rated = reuseUnchangedChatItems(list, applyFeedback(list, ratings))
            return {
              busyAction,
              feedbackBySession: { ...state.feedbackBySession, [id]: ratings },
              messages: rated === list ? state.messages : { ...state.messages, [id]: rated },
            }
          })
        }
        void runtime.refreshSessionModels(session.sessionId)
      }
      const restoreStartedAt = Date.now()
      const attempt = options?.recoveryAttempt
      if (attempt !== undefined) connectionLog('session-restore', { generation: connectionGeneration, phase: 'starting', attempt })
      try {
        await load()
        if (!current()) return false
        runtime.offlineOnlySessionIds.delete(session.sessionId)
        const opened = await finishOpen()
        if (attempt !== undefined && opened && current()) connectionLog('session-restore', {
          generation: connectionGeneration, phase: 'ready', attempt, durationMs: Date.now() - restoreStartedAt,
        })
        const fillTurn = completed && (!hasPrompt || needsCodexContext(get(), session.sessionId))
          && canFillTurn(get(), session.sessionId)
        if (opened && current() && options?.fillCompletedTurn !== false && get().historyHasMore
          && (fillFilteredPage || fillTurn)) {
          if (fillTurn && !hasPrompt) set({ historyTurnIncomplete: true })
          const before = get().oldestLoadedSeq
          setTimeout(() => {
            if (current() && get().oldestLoadedSeq === before) void get().loadOlderHistory(fillTurn ? 'auto' : 'page')
          }, 0)
        }
        return opened
      } catch (error) {
        if (!current()) return false
        // A new carrier is already authenticated. Retry only the read and
        // subscription path, outside reconnectFlight, never another dial.
        if (attempt !== undefined) {
          set({ busyAction: undefined, error: friendlyError(error) })
          const window = RESTORE_READ_WINDOWS_MS[attempt]
          const retryable = transientRestoreFailure(error) && !(isStreamTimeoutError(error) && isSubagentSession(session))
          connectionLog('session-restore', { generation: connectionGeneration, phase: 'failed', attempt,
            code: connectionErrorCode(error), retryable, durationMs: Date.now() - restoreStartedAt })
          if (!window || !retryable) return false
          const [start, end] = window
          const delayMs = Math.round(start + Math.random() * (end - start))
          runtime.scheduleSessionRestore(session, attempt + 1, delayMs)
          return false
        }
        // A stalled subscription can be local to this session. Confirm the
        // carrier independently before retiring other live subscriptions.
        const transportRetry = transientRestoreFailure(error)
          && (connectionErrorCode(error) === 'RPC_TIMEOUT' || isRpcTimeoutError(error)
            || isStreamTimeoutError(error) || isRecoverableTransportError(error))
          && !(isStreamTimeoutError(error) && isSubagentSession(session))
          && !runtime.sessionReadRetry
        if (transportRetry) {
          if (runtime.reconnectFlight !== undefined) {
            set({ busyAction: undefined, error: friendlyError(error) })
            return false
          }
          const canRetry = () => current() && !get().reauthRequired && !runtime.reconnectFlight
            && get().selectedDevice?.deviceId === hostId && get().connection.phase === 'connected'
          if (!canRetry()) return false
          const result = await checkCarrierHealth(runtime.connection, canRetry, true)
          if (!result || !canRetry()) return false
          // Retry only the bounded session read, never a Prompt or mutation.
          const recovered = result.healthy || await get().reconnect({ forceRelay: true, restoreSession: false })
          if (runtime.sessionReadAbort !== readAbort || get().selectedDevice?.deviceId !== hostId) return false
          if (recovered) {
            // Mark this bounded retry so another failed read cannot reconnect in a loop.
            runtime.sessionReadRetry = true
            try { return await get().openSession(session, options) }
            finally { runtime.sessionReadRetry = false }
          }
          set({ busyAction: undefined })
          return false
        }
        set({ busyAction: undefined, error: friendlyError(error) })
        return false
      }
    },

    async forkChatMessage(message) {
      if (get().connection.phase !== 'connected' || get().busyAction !== undefined || message.streaming) return false
      const source = get().selectedSession
      if (source?.sessionId !== message.sessionId) return false
      if (source.backend === 'codex') {
        if (typeof message.turn !== 'string' || !message.turn) return false
        return !!await get().forkSession(source.sessionId, source.backend, message.codexTurnId ?? message.turn, message.id)
      }
      if (source.backend === 'antigravity') {
        if (!get().acpMessageForkSupported || typeof message.acpMessageId !== 'string' || !message.acpMessageId.trim()) return false
        return !!await get().forkSession(source.sessionId, source.backend, undefined, message.acpMessageId)
      }
      if (!isHarnessBackend(source.backend)) return false
      const generation = runtime.connectionGeneration
      set({ busyAction: `fork:${message.id}`, error: undefined })
      try {
        const result = await forkMessage(message, runtime.connection.requireProxy(), confirmationScope(generation))
        if (generation !== runtime.connectionGeneration) return false
        set(state => ({
          sessions: mergeHarnessActiveSessions(state.sessions ?? [], result.sessions, state.archivedSessionIds ?? []),
          workspaces: [
            ...(state.workspaces ?? []).filter(item => !isHarnessBackend(item.backend)),
            ...result.workspaces,
          ],
          busyAction: undefined,
        }))
        return await get().openSession(result.session)
      } catch (error) {
        if (generation !== runtime.connectionGeneration) return false
        set({ busyAction: undefined, error: friendlyError(error) })
        return false
      }
    },

    async rateMessage(message, rating) {
      if (get().connection.phase !== 'connected' || get().busyAction !== undefined || get().selectedSession?.backend === 'codex' || message.streaming) return false
      set({ busyAction: `feedback:${message.id}`, error: undefined })
      try {
        const saved = await runtime.connection.requireProxy().messageFeedbackPut(message.sessionId, message.id, rating)
        set(state => ({
          busyAction: undefined,
          feedbackBySession: state.feedbackBySession[message.sessionId] === undefined ? state.feedbackBySession : {
            ...state.feedbackBySession,
            [message.sessionId]: new Map(state.feedbackBySession[message.sessionId]).set(message.id, saved.rating),
          },
          messages: {
            ...state.messages,
            [message.sessionId]: (state.messages[message.sessionId] ?? []).map(item => item.id === message.id && item.kind === 'message' ? { ...item, feedback: saved.rating } : item),
          }
        }))
        return true
      } catch (error) {
        set({ busyAction: undefined, error: friendlyError(error) })
        return false
      }
    },

    quoteChatMessage(text, sessionId) {
      const targetId = sessionId ?? get().selectedSession?.sessionId
      if (!targetId || !text.trim()) return
      const scope = browseScope({ config: get().config, selectedDevice: get().selectedDevice })
      const key = browseKey(scope, targetId)
      const existing = useBrowseMemory.getState().entries[key]?.quotes ?? []
      updateBrowseEntry(scope, targetId, { quotes: [...existing, text.trim()] })
    },

    async createSession(workspaceId, targetBackend) {
      if (get().connection.phase !== 'connected') return false
      if (runtime.createSessionFlight !== undefined || get().busyAction === 'create-session') return false
      const task = (async () => {
        const generation = runtime.connectionGeneration
        const workspace = workspaceId === undefined ? undefined : get().workspaces.find(item => item.workspaceId === workspaceId)
        const outcome = await createOrReuseWorkspaceSession({ workspaceId, workspace, targetBackend, generation })
        return outcome.ok
      })()
      runtime.createSessionFlight = task
      void task.finally(() => { if (runtime.createSessionFlight === task) runtime.createSessionFlight = undefined })
      return task
    },

    async loadSessionHandoffItems(session) {
      const sid = session.sessionId
      if (!sid) return []
      const cached = [...(runtime.acpOlderHistory.get(sid) ?? []), ...(get().messages[sid] ?? [])]
      if (get().connection.phase !== 'connected') {
        if (cached.length > 0) return cached
        if (get().config?.baseUrl && get().selectedDevice?.identityKey) {
          return getCachedSessionMessages(browseScope(get()), sid) ?? []
        }
        return []
      }
      const isSelectedLiveSession = get().selectedSession?.sessionId === sid
        && (get().selectedSession?.backend ?? 'harness') === (session.backend ?? 'harness')
        && !runtime.offlineOnlySessionIds.has(sid)
      if (isSelectedLiveSession && cached.length > 0) return cached

      const finalizeReadOnlyItems = (items: ChatItem[]): ChatItem[] => {
        const running = get().sessionLifecycles[sid]?.running ?? session.running
        return running ? items : settleTurnItems(items)
      }
      const generation = runtime.connectionGeneration
      if (session.backend === 'codex') {
        const client = runtime.connection.requireCodex()
        const page = await readCodexHistoryPage(client, codexThreadId(session), undefined, 60)
        if (generation !== runtime.connectionGeneration) throw new Error(zhCN.runtime.hostClosed)
        return finalizeReadOnlyItems(foldHistory(page.events, sid, true))
      }
      if (isAcpManagedBackend(session.backend)) {
        const acpBackend = session.backend
        const acpClient = acpClientForBackend(runtime.connection, acpBackend)
        const details = typeof acpClient.loadSessionDetails === 'function'
          ? await (async () => {
              try {
                const readOptions = acpClient.supportsHistoryPagination?.() ? { maxMessages: ACP_PAGE_SIZE } : undefined
                return await readAcpHistory(acpClient, cursorNativeId(session), acpBackend, undefined, readOptions)
              } catch (error) {
                if (acpBackend !== 'cursor') throw error
                return { events: [] as unknown[] }
              }
            })()
          : {
              events: BUILT_IN_ACP_HISTORY_BACKENDS.has(acpBackend)
                ? await readAcpBackendHistory(acpBackend, acpClient, cursorNativeId(session))
                : [] as unknown[],
            }
        if (generation !== runtime.connectionGeneration) throw new Error(zhCN.runtime.hostClosed)
        return finalizeReadOnlyItems(foldAcpHistory(details.events, sid))
      }
      const proxy = runtime.connection.requireProxy()
      if (typeof proxy.sessionReadOnlyHistory !== 'function') {
        throw new Error(zhCN.handoff.loadHistoryFailed)
      }
      const history = await proxy.sessionReadOnlyHistory(
        sid,
        60,
        isSubagentSession(session) ? session.parentSessionId : undefined,
      )
      if (generation !== runtime.connectionGeneration) throw new Error(zhCN.runtime.hostClosed)
      return finalizeReadOnlyItems(foldHistory(history.events, sid, true))
    },

    async handoffSession(params) {
      if (get().connection.phase !== 'connected') {
        return { ok: false, error: zhCN.runtime.connectHostFirst }
      }
      if (runtime.createSessionFlight !== undefined || get().busyAction === 'create-session') {
        return { ok: false, error: zhCN.errors.AGENT_BUSY }
      }
      const run = async (): Promise<HandoffSessionResult> => {
        let activeGeneration = runtime.connectionGeneration
        const initialHostId = get().selectedDevice?.deviceId
        const initialIdentityKey = get().selectedDevice?.identityKey
        const initialScope = browseScope({ config: get().config, selectedDevice: get().selectedDevice })
        try {
          let targetWorkspace: WorkspaceView | undefined
          if (params.targetWorkspaceId !== undefined) {
            targetWorkspace = get().workspaces.find(
              item => item.workspaceId === params.targetWorkspaceId
                && (item.backend ?? 'harness') === params.targetBackend,
            )
          } else if (params.registerPath !== undefined) {
            const registerPath = params.registerPath.trim()
            if (!registerPath || registerPath.includes('\0') || !isAbsoluteHostPath(registerPath)) {
              return { ok: false, error: zhCN.handoff.noWorkspaceAvailable }
            }
            targetWorkspace = await get().workspaceCreate(registerPath, params.targetBackend)
            if (activeGeneration !== runtime.connectionGeneration || get().connection.phase !== 'connected') {
              return { ok: false, error: zhCN.runtime.hostClosed }
            }
            if (targetWorkspace === undefined) {
              return { ok: false, error: get().error ?? zhCN.handoff.noWorkspaceAvailable }
            }
          }

          if (targetWorkspace === undefined || (targetWorkspace.backend ?? 'harness') !== params.targetBackend) {
            return { ok: false, error: zhCN.handoff.noWorkspaceAvailable }
          }

          let created: RemoteSession
          let isExistingTarget = false
          if (params.targetSessionId !== undefined) {
            const trimmedTargetId = params.targetSessionId.trim()
            const existingTarget = trimmedTargetId.length > 0
              ? get().sessions.find(item => item.sessionId === trimmedTargetId)
              : undefined
            const validExistingTarget = existingTarget !== undefined
              && (existingTarget.backend ?? 'harness') === params.targetBackend
              && !isSubagentSession(existingTarget)
              && !get().archivedSessionIds.includes(existingTarget.sessionId)
              && existingTarget.sessionId !== params.packet.meta.sourceSessionId
              && isSessionInTargetWorkspace({
                session: existingTarget,
                targetBackend: params.targetBackend,
                workspace: targetWorkspace,
                registerPath: params.registerPath,
                hostPlatform: get().selectedDevice?.platform,
              })
            if (!validExistingTarget || existingTarget === undefined) {
              return { ok: false, error: zhCN.errors.SESSION_NOT_FOUND }
            }
            const opened = await get().openSession(existingTarget)
            const stateAfterOpen = get()
            const sameConnectedHost = stateAfterOpen.connection.phase === 'connected'
              && stateAfterOpen.selectedDevice?.deviceId === initialHostId
              && stateAfterOpen.selectedDevice?.identityKey === initialIdentityKey
              && stateAfterOpen.selectedSession?.sessionId === existingTarget.sessionId
              && (stateAfterOpen.selectedSession?.backend ?? 'harness') === (existingTarget.backend ?? 'harness')
            if (!opened || !sameConnectedHost) {
              if (activeGeneration !== runtime.connectionGeneration || stateAfterOpen.connection.phase !== 'connected') {
                return { ok: false, error: zhCN.runtime.hostClosed }
              }
              return { ok: false, error: stateAfterOpen.error ?? zhCN.runtime.hostClosed }
            }
            activeGeneration = runtime.connectionGeneration
            created = stateAfterOpen.sessions.find(item => item.sessionId === existingTarget.sessionId) ?? existingTarget
            isExistingTarget = true
          } else {
            const createdResult = await createOrReuseWorkspaceSession({
              workspaceId: targetWorkspace.workspaceId,
              workspace: targetWorkspace,
              targetBackend: params.targetBackend,
              generation: activeGeneration,
              excludeSavedDraft: true,
              excludeSessionId: params.packet.meta.sourceSessionId,
            })
            if (!createdResult.ok) {
              return { ok: false, error: createdResult.error ?? get().error }
            }
            activeGeneration = createdResult.generation
            if (activeGeneration !== runtime.connectionGeneration || get().connection.phase !== 'connected') {
              return { ok: false, error: zhCN.runtime.hostClosed }
            }
            created = createdResult.session
          }

          const handoffDraft: PendingHandoffDraft = {
            meta: params.packet.meta,
            contextBlock: params.packet.contextBlock,
          }
          const fallbackTitle = firstLineSnippet(params.instruction, 80)
          const persistConfirmedOrigin = () => {
            recordHandoffOrigin(initialScope, created.sessionId, {
              sourceBackend: params.packet.meta.sourceBackend,
              targetBackend: params.packet.meta.targetBackend,
              sourceSessionId: params.packet.meta.sourceSessionId,
              ...(params.packet.meta.sourceTitle !== undefined ? { sourceTitle: params.packet.meta.sourceTitle } : {}),
              ...(fallbackTitle !== undefined ? { fallbackTitle } : {}),
              preset: params.packet.meta.preset,
              createdAt: params.packet.meta.createdAt,
            })
          }
          const saveDraftFallback = () => {
            const existingEntry = isExistingTarget
              ? useBrowseMemory.getState().entries[browseKey(initialScope, created.sessionId)]
              : undefined
            const nextDraft = params.instruction.trim().length > 0
              ? params.instruction
              : (existingEntry?.draft ?? params.instruction)
            updateBrowseEntry(initialScope, created.sessionId, {
              draft: nextDraft,
              handoff: handoffDraft,
            })
          }

          if (params.mode === 'draft') {
            saveDraftFallback()
            return {
              ok: true,
              session: created,
              workspace: targetWorkspace,
              delivered: 'draft',
            }
          }

          const targetRunning = isExistingTarget
            && (get().sessionLifecycles[created.sessionId]?.running ?? created.running)
          if (targetRunning) {
            saveDraftFallback()
            return {
              ok: true,
              session: created,
              workspace: targetWorkspace,
              delivered: 'draft-fallback',
            }
          }

          const codexReady = params.targetBackend !== 'codex' || (
            get().codexReadySessionId === created.sessionId
            && runtime.activeCodexStream !== undefined
            && runtime.activeCodexTimeline?.session.nativeId === codexThreadId(created)
          )
          if (!codexReady) {
            saveDraftFallback()
            return {
              ok: true,
              session: created,
              workspace: targetWorkspace,
              delivered: 'draft-fallback',
            }
          }

          const payload = formatHandoffPayload(params.packet, params.instruction)
          const sendResult = await get().sendMessage(payload)
          if (activeGeneration !== runtime.connectionGeneration || get().connection.phase !== 'connected') {
            return { ok: false, error: zhCN.runtime.hostClosed }
          }
          if (sendResult === 'rejected') {
            saveDraftFallback()
            return {
              ok: true,
              session: created,
              workspace: targetWorkspace,
              delivered: 'draft-fallback',
            }
          }
          if (sendResult === 'kept') {
            persistConfirmedOrigin()
            // Never auto-retry or overwrite draft on 'kept'; timeline retains the row.
            return {
              ok: true,
              session: created,
              workspace: targetWorkspace,
              delivered: 'kept',
            }
          }
          persistConfirmedOrigin()
          return {
            ok: true,
            session: created,
            workspace: targetWorkspace,
            delivered: 'sent',
          }
        } catch (error) {
          return { ok: false, error: friendlyError(error) }
        }
      }
      let gate: Promise<boolean> | undefined
      const flight = (async (): Promise<HandoffSessionResult> => {
        try {
          return await run()
        } finally {
          if (gate !== undefined && runtime.createSessionFlight === gate) {
            runtime.createSessionFlight = undefined
          }
        }
      })()
      gate = flight.then(result => result.ok, () => false)
      runtime.createSessionFlight = gate
      return flight
    },

    async forkSession(sessionId, backend, lastTurnId, messageId) {
      if (get().connection.phase !== 'connected') return undefined
      const targetSession = get().sessions.find(item => item.sessionId === sessionId)
      const effectiveBackend = backend ?? targetSession?.backend
      if (lastTurnId !== undefined && (effectiveBackend !== 'codex' || !lastTurnId)) return undefined
      if (targetSession !== undefined && (effectiveBackend === 'codex' || isAcpManagedBackend(effectiveBackend))) {
        const generation = runtime.connectionGeneration
        set({ busyAction: `fork:${sessionId}`, error: undefined })
        try {
          let forked: RemoteSession
          if (effectiveBackend === 'codex') {
            const client = runtime.connection.requireCodex()
            const threadId = codexThreadId(targetSession)
            // Older Hosts project history with ordinal turn numbers. Resolve the
            // clicked item against the native thread before sending a mutation.
            if (messageId && lastTurnId && /^\d+$/.test(lastTurnId)) {
              const response = record(await client.request('thread/read', { threadId, includeTurns: true }))
              if (generation !== runtime.connectionGeneration) return undefined
              const thread = record(response.thread)
              const turn = thread.id === threadId && Array.isArray(thread.turns)
                ? thread.turns.map(record).find(candidate => Array.isArray(candidate.items)
                  && candidate.items.some(item => record(item).id === messageId))
                : undefined
              if (typeof turn?.id !== 'string' || !turn.id) throw new Error(zhCN.runtime.codexInvalidResponse)
              lastTurnId = turn.id
            }
            const result = record(await client.request('thread/fork', {
              threadId,
              ...(lastTurnId === undefined ? {} : { lastTurnId }),
            }))
            if (generation !== runtime.connectionGeneration) return undefined
            const display = projectCodexThread(result.thread)
            if (display === undefined || display.id === sessionId) throw new Error(zhCN.runtime.codexInvalidResponse)
            forked = codexSession(display, codexPermissionPresetFromResponse(result))
          } else {
            const client = acpClientForBackend(runtime.connection, effectiveBackend)
            if (messageId !== undefined && (effectiveBackend !== 'antigravity' || !get().acpMessageForkSupported || !messageId.trim())) {
              set({ busyAction: undefined })
              return undefined
            }
            const result = await client.forkSession(
              cursorNativeId(targetSession),
              effectiveBackend,
              undefined,
              messageId !== undefined ? { messageId } : undefined,
            )
            if (generation !== runtime.connectionGeneration) return undefined
            forked = createAcpSessionForBackend(effectiveBackend, result.sessionId, targetSession.cwd)
          }
          set(state => ({
            sessions: [forked, ...state.sessions.filter(item => item.sessionId !== forked.sessionId)],
            workspaces: state.workspaces.map(w => w.sessionIds.includes(sessionId)
              ? { ...w, sessionIds: [forked.sessionId, ...w.sessionIds.filter(id => id !== forked.sessionId)] }
              : w),
            busyAction: undefined,
          }))
          await get().openSession(forked)
          return forked
        } catch (error) {
          if (generation !== runtime.connectionGeneration) return undefined
          set({ busyAction: undefined, error: friendlyError(error) })
          return undefined
        }
      }
      if (!isHarnessTarget(sessionId, backend) || get().busyAction === `fork:${sessionId}`) return undefined
      const generation = runtime.connectionGeneration
      set({ busyAction: `fork:${sessionId}`, error: undefined })
      try {
        const proxy = runtime.connection.requireProxy()
        const confirmation = sessionConfirmation(proxy, ['fork', sessionId], confirmationScope(generation))
        const childId = await confirmation.submit(() => proxy.sessionFork(sessionId))
        if (generation !== runtime.connectionGeneration) return undefined
        const metadataVersion = catalogMutationVersion(runtime.connection, 'harness')
        const [sessions, workspaceList] = await Promise.all([proxy.sessionList(), proxy.workspaceList()])
        if (generation !== runtime.connectionGeneration) return undefined
        const created = sessions.find(s => s.sessionId === childId)
        if (created) confirmation.confirmed(childId)
        set(state => {
          const metadataCurrent = metadataVersion === catalogMutationVersion(runtime.connection, 'harness')
          const archivedSet = new Set(workspaceList.archivedSessionIds ?? [])
          const currentPinned = state.pinnedSessionIds ?? []
          return {
            sessions: mergeHarnessActiveSessions(
              state.sessions ?? [],
              sessions,
              metadataCurrent ? (workspaceList.archivedSessionIds ?? []) : (state.archivedSessionIds ?? []),
            ),
            workspaces: [
              ...(state.workspaces ?? []).filter(item => !isHarnessBackend(item.backend)),
              ...workspaceList.items,
            ],
            ...(metadataCurrent ? {
              archivedSessionIds: workspaceList.archivedSessionIds,
              pinnedSessionIds: workspaceList.pinnedSessionIds !== undefined
                ? mergeBackendPinnedSessionIds(
                    currentPinned,
                    'harness',
                    workspaceList.pinnedSessionIds.filter(id => !archivedSet.has(id)),
                  )
                : currentPinned.filter(id => !archivedSet.has(id)),
            } : {}),
            busyAction: undefined,
          }
        })
        persistCatalogState()
        if (created) {
          await get().openSession(created)
        }
        return created
      } catch (error) {
        if (generation !== runtime.connectionGeneration) return undefined
        set({ busyAction: undefined, error: friendlyError(error) })
        return undefined
      }
    },

    async archiveSession(sessionId, expectedBackend) {
      const state = get()
      if (state.connection.phase !== 'connected') return false
      const session = state.sessions.find(item => item.sessionId === sessionId)
      if (expectedBackend !== undefined && (!session || (session.backend ?? 'harness') !== expectedBackend
        || !supportsSessionArchive(session, state.opencodeArchiveSupported))) return false
      const generation = runtime.connectionGeneration
      set({ busyAction: `archive:${sessionId}`, error: undefined })
      try {
        if (session?.backend === 'codex') {
          await runtime.connection.requireCodex().request('thread/archive', { threadId: codexThreadId(session) })
          if (generation !== runtime.connectionGeneration) return false
          if (runtime.activeCodexTimeline?.session.id === sessionId) await runtime.closeActiveCodexStream()
          if (generation !== runtime.connectionGeneration) return false
          invalidateCatalogMetadata(runtime.connection, 'codex')
          set(state => ({
            sessions: state.sessions.filter(item => item.sessionId !== sessionId),
            workspaces: state.workspaces.map(workspace => ({
              ...workspace,
              sessionIds: workspace.sessionIds.filter(id => id !== sessionId),
            })),
            pinnedSessionIds: (state.pinnedSessionIds ?? []).filter(id => id !== sessionId),
            busyAction: undefined,
            ...(state.selectedSession?.sessionId === sessionId ? {
              selectedSession: undefined,
              sessionModels: undefined,
              permissionSelecting: false,
              modelSelecting: false,
              agentPresetOptions: undefined,
              agentPresetLoading: false,
              agentPresetSelecting: false,
              agentTeamToggling: false,
            } : {}),
          }))
          persistCatalogState()
          triggerLightHaptic()
          return true
        }
        if (isAcpManagedBackend(session?.backend)) {
          if (session.backend !== 'opencode') throw new Error(`Native session archiving is unavailable for ${session.backend}.`)
          await runtime.connection.requireOpencode().archiveSession(cursorNativeId(session), 'opencode')
          if (generation !== runtime.connectionGeneration) return false
          if (get().selectedSession?.sessionId === sessionId) await runtime.closeActiveCursorStream()
          if (generation !== runtime.connectionGeneration) return false
          invalidateCatalogMetadata(runtime.connection, session.backend)
          set(state => ({
            sessions: state.sessions.filter(item => item.sessionId !== sessionId),
            workspaces: state.workspaces.map(workspace => ({
              ...workspace,
              sessionIds: workspace.sessionIds.filter(id => id !== sessionId),
            })),
            pinnedSessionIds: (state.pinnedSessionIds ?? []).filter(id => id !== sessionId),
            busyAction: undefined,
            ...(state.selectedSession?.sessionId === sessionId ? {
              selectedSession: undefined,
              sessionModels: undefined,
              permissionSelecting: false,
              modelSelecting: false,
              agentPresetOptions: undefined,
              agentPresetLoading: false,
              agentPresetSelecting: false,
              agentTeamToggling: false,
            } : {}),
          }))
          persistCatalogState()
          triggerLightHaptic()
          return true
        }
        const proxy = runtime.connection.requireProxy()
        const archivedSessionIds = await proxy.workspaceArchiveSession(sessionId)
        if (generation !== runtime.connectionGeneration) return false
        invalidateCatalogMetadata(runtime.connection, 'harness')
        // The mutation returns the complete Host-confirmed archive set. Preserve
        // catalog membership, and do not let a second read hide a successful write.
        set(state => ({
          archivedSessionIds,
          pinnedSessionIds: (state.pinnedSessionIds ?? []).filter(id => id !== sessionId),
          busyAction: undefined,
          ...(state.selectedSession?.sessionId === sessionId ? {
            selectedSession: undefined,
            harnessTimeline: undefined,
            sessionModels: undefined,
            permissionSelecting: false,
            modelSelecting: false,
            agentPresetOptions: undefined,
            agentPresetLoading: false,
            agentPresetSelecting: false,
            agentTeamToggling: false,
          } : {}),
        }))
        persistCatalogState()
        triggerLightHaptic()
        return true
      } catch (error) {
        if (generation !== runtime.connectionGeneration) return false
        set({ busyAction: undefined, error: friendlyError(error) })
        return false
      }
    },

    async unarchiveSession(sessionId, backend) {
      if (get().connection.phase !== 'connected') return false
      if (!isHarnessTarget(sessionId, backend)) return false
      const generation = runtime.connectionGeneration
      set({ busyAction: `unarchive:${sessionId}`, error: undefined })
      try {
        const proxy = runtime.connection.requireProxy()
        const archivedSessionIds = await proxy.workspaceUnarchiveSession(sessionId)
        if (generation !== runtime.connectionGeneration) return false
        invalidateCatalogMetadata(runtime.connection, 'harness')
        set({ archivedSessionIds, busyAction: undefined })
        persistCatalogState()
        if (!get().sessions.some(item => item.sessionId === sessionId) && generation === runtime.connectionGeneration) {
          await get().syncHarnessCatalog()
        }
        if (generation === runtime.connectionGeneration) triggerLightHaptic()
        return true
      } catch (error) {
        if (generation !== runtime.connectionGeneration) return false
        set({ busyAction: undefined, error: friendlyError(error) })
        return false
      }
    },

    async pinSession(sessionId, backend) {
      if (get().connection.phase !== 'connected') return false
      const targetSession = get().sessions.find(item => item.sessionId === sessionId)
      const effectiveBackend = backend ?? targetSession?.backend
      if (isAcpManagedBackend(effectiveBackend) && targetSession !== undefined) {
        const generation = runtime.connectionGeneration
        set({ busyAction: `pin:${sessionId}`, error: undefined })
        try {
          const updated = await acpClientForBackend(runtime.connection, effectiveBackend).pinSession(cursorNativeId(targetSession), effectiveBackend)
          if (generation !== runtime.connectionGeneration) return false
          invalidateCatalogMetadata(runtime.connection, effectiveBackend)
          set(state => ({
            pinnedSessionIds: mergeBackendPinnedSessionIds(state.pinnedSessionIds, effectiveBackend, updated),
            busyAction: undefined,
          }))
          persistCatalogState()
          triggerSelectionHaptic()
          return true
        } catch (error) {
          if (generation !== runtime.connectionGeneration) return false
          set({ busyAction: undefined, error: friendlyError(error) })
          return false
        }
      }
      if (!isHarnessTarget(sessionId, backend)) return false
      const generation = runtime.connectionGeneration
      set({ busyAction: `pin:${sessionId}`, error: undefined })
      try {
        const proxy = runtime.connection.requireProxy()
        const pinnedSessionIds = await proxy.workspacePinSession(sessionId)
        if (generation !== runtime.connectionGeneration) return false
        invalidateCatalogMetadata(runtime.connection, 'harness')
        set(state => ({
          pinnedSessionIds: mergeBackendPinnedSessionIds(state.pinnedSessionIds, 'harness', pinnedSessionIds),
          busyAction: undefined,
        }))
        persistCatalogState()
        triggerSelectionHaptic()
        return true
      } catch (error) {
        if (generation !== runtime.connectionGeneration) return false
        set({ busyAction: undefined, error: friendlyError(error) })
        return false
      }
    },

    async unpinSession(sessionId, backend) {
      if (get().connection.phase !== 'connected') return false
      const targetSession = get().sessions.find(item => item.sessionId === sessionId)
      const effectiveBackend = backend ?? targetSession?.backend
      if (isAcpManagedBackend(effectiveBackend) && targetSession !== undefined) {
        const generation = runtime.connectionGeneration
        set({ busyAction: `unpin:${sessionId}`, error: undefined })
        try {
          const updated = await acpClientForBackend(runtime.connection, effectiveBackend).unpinSession(cursorNativeId(targetSession), effectiveBackend)
          if (generation !== runtime.connectionGeneration) return false
          invalidateCatalogMetadata(runtime.connection, effectiveBackend)
          set(state => ({
            pinnedSessionIds: mergeBackendPinnedSessionIds(state.pinnedSessionIds, effectiveBackend, updated)
              .filter(id => id !== sessionId),
            busyAction: undefined,
          }))
          persistCatalogState()
          triggerSelectionHaptic()
          return true
        } catch (error) {
          if (generation !== runtime.connectionGeneration) return false
          set({ busyAction: undefined, error: friendlyError(error) })
          return false
        }
      }
      if (!isHarnessTarget(sessionId, backend)) return false
      const generation = runtime.connectionGeneration
      set({ busyAction: `unpin:${sessionId}`, error: undefined })
      try {
        const proxy = runtime.connection.requireProxy()
        const pinnedSessionIds = await proxy.workspaceUnpinSession(sessionId)
        if (generation !== runtime.connectionGeneration) return false
        invalidateCatalogMetadata(runtime.connection, 'harness')
        set(state => ({
          pinnedSessionIds: mergeBackendPinnedSessionIds(state.pinnedSessionIds, 'harness', pinnedSessionIds)
            .filter(id => id !== sessionId),
          busyAction: undefined,
        }))
        persistCatalogState()
        triggerSelectionHaptic()
        return true
      } catch (error) {
        if (generation !== runtime.connectionGeneration) return false
        set({ busyAction: undefined, error: friendlyError(error) })
        return false
      }
    },

    async renameSession(sessionId, title, backend) {
      if (get().connection.phase !== 'connected') return false
      const targetSession = get().sessions.find(item => item.sessionId === sessionId)
      const effectiveBackend = backend ?? targetSession?.backend
      const trimmed = title.trim()
      if (!trimmed) return false
      if (isAcpManagedBackend(effectiveBackend) && targetSession !== undefined) {
        const generation = runtime.connectionGeneration
        set({ busyAction: `rename:${sessionId}`, error: undefined })
        try {
          const result = await acpClientForBackend(runtime.connection, effectiveBackend).renameSession(
            cursorNativeId(targetSession),
            effectiveBackend,
            trimmed,
          )
          if (generation !== runtime.connectionGeneration) return false
          invalidateCatalogMetadata(runtime.connection, effectiveBackend)
          const updatedTitle = result.title || trimmed
          set(state => ({
            busyAction: undefined,
            sessions: state.sessions.map(s => (s.sessionId === sessionId ? { ...s, title: updatedTitle, blank: false, titleOverridden: true } : s)),
            selectedSession: state.selectedSession?.sessionId === sessionId
              ? { ...state.selectedSession, title: updatedTitle, blank: false, titleOverridden: true }
              : state.selectedSession,
          }))
          persistCatalogState()
          return true
        } catch (error) {
          if (generation !== runtime.connectionGeneration) return false
          set({ busyAction: undefined, error: friendlyError(error) })
          return false
        }
      }
      if (!isHarnessTarget(sessionId, backend)) return false
      const generation = runtime.connectionGeneration
      set({ busyAction: `rename:${sessionId}`, error: undefined })
      try {
        const proxy = runtime.connection.requireProxy()
        const result = await proxy.sessionRename(sessionId, trimmed)
        if (generation !== runtime.connectionGeneration) return false
        invalidateCatalogMetadata(runtime.connection, 'harness')
        const updatedTitle = result?.title ?? trimmed
        set(state => ({
          busyAction: undefined,
          sessions: state.sessions.map(s => (s.sessionId === sessionId ? { ...s, title: updatedTitle } : s)),
          selectedSession: state.selectedSession?.sessionId === sessionId
            ? { ...state.selectedSession, title: updatedTitle }
            : state.selectedSession,
        }))
        return true
      } catch (error) {
        if (generation !== runtime.connectionGeneration) return false
        set({ busyAction: undefined, error: friendlyError(error) })
        return false
      }
    },

    async selectModel(selection) {
      const generation = runtime.connectionGeneration
      const loadGeneration = runtime.sessionLoadGeneration
      const session = get().selectedSession
      if (session === undefined || get().connection.phase !== 'connected') return false
      if (get().acpReadOnlySessionId === session.sessionId) return false
      const token = ++modelSelectToken
      const isCurrent = () => token === modelSelectToken
        && generation === runtime.connectionGeneration
        && loadGeneration === runtime.sessionLoadGeneration
        && get().connection.phase === 'connected'
        && get().selectedSession?.sessionId === session.sessionId
      const releaseIfLatest = () => {
        if (token === modelSelectToken && get().modelSelecting) set({ modelSelecting: false })
      }
      set({ modelSelecting: true, error: undefined })
      try {
        if (session.backend === 'codex') {
          if (selection.provider !== 'codex') throw new Error(zhCN.runtime.codexInvalidResponse)
          runtime.codexModelSelections.set(session.sessionId, selection)
          set(state => ({
            sessionModels: state.sessionModels === undefined ? undefined : { ...state.sessionModels, current: selection },
            modelSelecting: false,
          }))
          return true
        }
        if (isAcpManagedBackend(session.backend)) {
          const models = await selectAcpModel(acpClientForBackend(runtime.connection, session.backend), cursorNativeId(session), session.backend, selection)
          if (!isCurrent()) { releaseIfLatest(); return false }
          runtime.bumpAcpModelRevision?.()
          runtime.clearPendingAcpModelSelection?.(session.sessionId)
          set({ sessionModels: models, modelSelecting: false })
          return true
        }
        const selected = await runtime.connection.requireProxy().sessionSelectModel(session.sessionId, selection)
        if (!isCurrent()) { releaseIfLatest(); return false }
        set(state => ({
          sessionModels: state.sessionModels === undefined ? undefined : { ...state.sessionModels, current: selected },
          modelSelecting: false,
        }))
        return true
      } catch (error) {
        if (!isCurrent()) { releaseIfLatest(); return false }
        set({ modelSelecting: false, error: friendlyError(error) })
        return false
      }
    },

    async selectPermission(preset) {
      const session = get().selectedSession
      if (session === undefined || get().connection.phase !== 'connected' || get().permissionSelecting) return false
      if (get().acpReadOnlySessionId === session.sessionId) return false
      const generation = runtime.connectionGeneration
      const loadGeneration = runtime.sessionLoadGeneration
      const token = ++permissionSelectToken
      const isCurrent = () => token === permissionSelectToken
        && generation === runtime.connectionGeneration
        && loadGeneration === runtime.sessionLoadGeneration
        && get().connection.phase === 'connected'
        && get().selectedSession?.sessionId === session.sessionId
      const releaseIfLatest = () => {
        if (token === permissionSelectToken && get().permissionSelecting) set({ permissionSelecting: false })
      }
      set({ permissionSelecting: true, error: undefined })
      try {
        if (isAcpManagedBackend(session.backend)) {
          const client = acpClientForBackend(runtime.connection, session.backend)
          const confirmed = await client.selectPermission(cursorNativeId(session), session.backend, preset)
          if (!isCurrent()) { releaseIfLatest(); return false }
          const confirmedRecord = typeof confirmed === 'object' && confirmed !== null ? confirmed as Record<string, unknown> : undefined
          const effective = typeof confirmedRecord?.preset === 'string' ? confirmedRecord.preset : preset
          const permissions = acpPermissionsValue(effective)
          set(state => {
            const update = (item: RemoteSession): RemoteSession => {
              if (item.sessionId !== session.sessionId) return item
              return {
                ...item,
                projections: { ...item.projections, values: { ...item.projections?.values, permissions } },
              }
            }
            return {
              sessions: state.sessions.map(update),
              selectedSession: state.selectedSession === undefined ? undefined : update(state.selectedSession),
              permissionSelecting: false,
            }
          })
          return true
        }
        if (session.backend === 'codex') {
          if (!isCodexPermissionPreset(preset)) {
            throw new Error(zhCN.runtime.codexInvalidResponse)
          }
          const hostDeviceId = get().selectedDevice?.deviceId
          if (hostDeviceId === undefined) throw new Error(zhCN.runtime.connectHostFirst)
          const threadId = codexThreadId(session)
          const result = await runtime.connection.requireCodex().request('thread/resume', { threadId, permissionPreset: preset })
          if (!isCurrent()) { releaseIfLatest(); return false }
          const effectivePreset = codexPermissionPresetFromResponse(result)
          if (effectivePreset !== preset) throw new Error(zhCN.runtime.codexInvalidResponse)
          set(state => ({
            ...withCodexPermissionState(state, session.sessionId, effectivePreset),
            permissionSelecting: false,
          }))
          return true
        }
        const proxy = runtime.connection.requireProxy()
        await proxy.sessionSelectPermission(session.sessionId, preset)
        if (!isCurrent()) { releaseIfLatest(); return false }
        // Read back the official projection; never fabricate an accepted grant.
        const confirmed = (await proxy.sessionList()).find(item => item.sessionId === session.sessionId)
        if (!isCurrent()) { releaseIfLatest(); return false }
        const permissions = confirmed?.projections?.values?.permissions
        if (typeof permissions !== 'object' || permissions === null || !('currentValue' in permissions) || permissions.currentValue !== preset) {
          throw new Error('The Host did not confirm the selected permission preset.')
        }
        set(state => {
          const update = (item: RemoteSession): RemoteSession => {
            if (item.sessionId !== session.sessionId) return item
            return {
              ...item,
              projections: { ...item.projections, values: { ...item.projections?.values, permissions } },
            }
          }
          return {
            sessions: state.sessions.map(update),
            selectedSession: state.selectedSession === undefined ? undefined : update(state.selectedSession),
            permissionSelecting: false,
          }
        })
        return true
      } catch (error) {
        if (!isCurrent()) { releaseIfLatest(); return false }
        set({ permissionSelecting: false, error: friendlyError(error) })
        return false
      }
    },

    async loadAgentPresets() {
      const session = get().selectedSession
      const backend = session?.backend
      if (get().connection.phase !== 'connected' || session === undefined || backend === 'codex') return false
      if (get().acpReadOnlySessionId === session.sessionId) return false
      if (get().agentPresetLoading) return false
      const sessionId = session.sessionId
      const generation = runtime.connectionGeneration
      const loadGeneration = runtime.sessionLoadGeneration
      const token = ++agentPresetLoadToken
      const isCurrent = () => token === agentPresetLoadToken
        && generation === runtime.connectionGeneration
        && loadGeneration === runtime.sessionLoadGeneration
        && get().connection.phase === 'connected'
        && get().selectedSession?.sessionId === sessionId
      const releaseIfLatest = () => {
        if (token === agentPresetLoadToken && get().agentPresetLoading) set({ agentPresetLoading: false })
      }
      set({ agentPresetLoading: true })
      try {
        if (isAcpManagedBackend(backend)) {
          const modes = await acpClientForBackend(runtime.connection, backend).sessionModes(cursorNativeId(session), backend)
          if (!isCurrent()) {
            releaseIfLatest()
            return false
          }
          const presets = modes.availableModes.map(mode => ({
            id: mode.id,
            isDefault: mode.id === 'default' || mode.id === modes.currentModeId,
            ...(mode.name !== undefined ? { name: mode.name } : {}),
            ...(mode.description !== undefined ? { description: mode.description } : {}),
          }))
          set({ agentPresetOptions: presets, agentPresetLoading: false })
          return true
        }
        const roster = await runtime.connection.requireProxy().agentPresetList()
        if (!isCurrent()) {
          releaseIfLatest()
          return false
        }
        set({ agentPresetOptions: [...roster.presets], agentPresetLoading: false })
        return true
      } catch (error) {
        if (!isCurrent()) {
          releaseIfLatest()
          return false
        }
        if (isAcpManagedBackend(backend)) {
          // Optional ACP mode discovery: unsupported backends/old Hosts degrade cleanly without an error banner.
          set({ agentPresetOptions: undefined, agentPresetLoading: false })
          return false
        }
        set({ agentPresetOptions: undefined, agentPresetLoading: false, error: friendlyError(error) })
        return false
      }
    },

    async selectAgentPreset(preset) {
      const session = get().selectedSession
      if (session === undefined || get().connection.phase !== 'connected') return false
      if (get().acpReadOnlySessionId === session.sessionId) return false
      if (session.backend === 'codex') return false
      const generation = runtime.connectionGeneration
      const loadGeneration = runtime.sessionLoadGeneration
      const token = ++agentPresetSelectToken
      const isCurrent = () => token === agentPresetSelectToken
        && generation === runtime.connectionGeneration
        && loadGeneration === runtime.sessionLoadGeneration
        && get().connection.phase === 'connected'
        && get().selectedSession?.sessionId === session.sessionId
      const releaseIfLatest = () => {
        if (token === agentPresetSelectToken && get().agentPresetSelecting) set({ agentPresetSelecting: false })
      }
      set({ agentPresetSelecting: true, error: undefined })
      try {
        const committed = isAcpManagedBackend(session.backend)
          ? await acpClientForBackend(runtime.connection, session.backend).setMode(cursorNativeId(session), session.backend, preset).then(res => res.currentModeId ?? preset)
          : await runtime.connection.requireProxy().agentPresetSelect(session.sessionId, preset)
        if (!isCurrent()) { releaseIfLatest(); return false }
        set(state => {
          const update = (item: RemoteSession): RemoteSession =>
            item.sessionId === session.sessionId ? { ...item, agentPreset: committed } : item
          return {
            sessions: state.sessions.map(update),
            selectedSession: state.selectedSession === undefined ? undefined : update(state.selectedSession),
            agentPresetSelecting: false,
          }
        })
        return true
      } catch (error) {
        if (!isCurrent()) { releaseIfLatest(); return false }
        set({ agentPresetSelecting: false, error: friendlyError(error) })
        return false
      }
    },

    async setAgentTeamEnabled(enabled) {
      const session = get().selectedSession
      if (session === undefined || get().connection.phase !== 'connected' || get().agentTeamToggling) return false
      if (!isHarnessBackend(session.backend) || isSubagentSession(session)) return false
      const generation = runtime.connectionGeneration
      const loadGeneration = runtime.sessionLoadGeneration
      const token = ++agentTeamToggleToken
      const isCurrent = () => token === agentTeamToggleToken
        && generation === runtime.connectionGeneration
        && loadGeneration === runtime.sessionLoadGeneration
        && get().connection.phase === 'connected'
        && get().selectedSession?.sessionId === session.sessionId
      const releaseIfLatest = () => {
        if (token === agentTeamToggleToken && get().agentTeamToggling) set({ agentTeamToggling: false })
      }
      set({ agentTeamToggling: true, error: undefined })
      try {
        await runtime.connection.requireProxy().agentTeamSetEnabled(session.sessionId, enabled)
        if (!isCurrent()) { releaseIfLatest(); return false }
        set(state => {
          const update = (item: RemoteSession): RemoteSession => {
            if (item.sessionId !== session.sessionId) return item
            const existingRaw = item.projections?.values?.agentTeam
            const existingTeam = typeof existingRaw === 'object' && existingRaw !== null && !Array.isArray(existingRaw)
              ? existingRaw as Record<string, unknown>
              : {}
            const nextTeam = {
              ...existingTeam,
              ...(Array.isArray(existingTeam.tasks) ? {} : { tasks: [] }),
              enabled,
            }
            return {
              ...item,
              projections: {
                ...item.projections,
                values: {
                  ...item.projections?.values,
                  agentTeam: nextTeam,
                },
              },
            }
          }
          return {
            sessions: state.sessions.map(update),
            selectedSession: state.selectedSession === undefined ? undefined : update(state.selectedSession),
            agentTeamToggling: false,
          }
        })
        return true
      } catch (error) {
        if (!isCurrent()) { releaseIfLatest(); return false }
        set({ agentTeamToggling: false, error: friendlyError(error) })
        return false
      }
    },

    async loadOlderHistory(mode = 'page') {
      runtime.flushPendingMuxFrames()
      const session = get().selectedSession
      let beforeSeq = get().oldestLoadedSeq
      if (!session || beforeSeq === undefined || get().historyLoadingOlder || !get().historyHasMore || get().busyAction?.startsWith('session:')) return
      const id = session.sessionId
      const generation = runtime.sessionLoadGeneration
      const connectionGeneration = runtime.connectionGeneration
      const current = () => generation === runtime.sessionLoadGeneration && connectionGeneration === runtime.connectionGeneration
        && get().selectedSession?.sessionId === id
      const filling = mode !== 'page'
      // Only a filtered/hidden page consumes another read in manual mode.
      const budget = mode === 'turn' ? Infinity : AUTO_HISTORY_PAGES
      set({ historyLoadingOlder: true })
      try {
        for (let pageIndex = 0; pageIndex < budget; pageIndex++) {
          const prefetch = mode === 'auto' && needsCodexContext(get(), id)
          if (filling && ((!get().historyTurnIncomplete && !prefetch) || !canFillTurn(get(), id))) {
            set({ historyTurnIncomplete: false })
            return
          }
          if (isAcpManagedBackend(session.backend)) {
            const buffer = runtime.acpOlderHistory.get(id) ?? []
            if (buffer.length > 0) {
              let start = Math.max(0, buffer.length - HISTORY_PAGE_SIZE * (filling ? budget : 1))
              if (filling) {
                for (let index = buffer.length - 1; index >= start; index--) {
                  if (isHistoryPrompt(buffer[index]!)) {
                    start = index
                    break
                  }
                }
              }
              const chunk = buffer.slice(start)
              if (start) runtime.acpOlderHistory.set(id, buffer.slice(0, start))
              else runtime.acpOlderHistory.delete(id)
              set(state => ({
                messages: { ...state.messages, [id]: [...chunk, ...(state.messages[id] ?? [])] },
                oldestLoadedSeq: start || undefined,
                historyHasMore: start > 0,
                historyTurnIncomplete: state.historyTurnIncomplete && start > 0 && !chunk.some(isHistoryPrompt),
              }))
              return
            }
            const acpClient = acpClientForBackend(runtime.connection, session.backend)
            if (!acpClient.supportsHistoryPagination?.()) {
              set({ historyHasMore: false, oldestLoadedSeq: undefined, historyTurnIncomplete: false })
              return
            }
            const page = await readAcpHistory(
              acpClient,
              cursorNativeId(session),
              session.backend,
              runtime.sessionReadAbort?.signal,
              { beforeSeq, maxMessages: HISTORY_PAGE_SIZE },
            )
            if (!current() || get().oldestLoadedSeq !== beforeSeq) return
            if (filling && !canFillTurn(get(), id)) {
              set({ historyTurnIncomplete: false })
              return
            }
            const items = foldAcpHistory(page.events, id, get().messages[id])
            const validOlderSeq: number | undefined = page.oldestSeq !== undefined && page.oldestSeq < beforeSeq ? page.oldestSeq : undefined
            const nextHasMore = page.hasMore === true && validOlderSeq !== undefined
            set(state => {
              const currentItems = state.messages[id] ?? []
              const currentSession = state.selectedSession?.sessionId === id
                ? state.selectedSession : state.sessions.find(item => item.sessionId === id)
              let older = items
              if (currentSession?.running === false) older = settleTurnItems(older)
              else {
                const endedTurns = new Set(currentItems.filter(item => item.turnEnd !== undefined).map(item => item.turn).filter((turn): turn is string => turn !== undefined))
                for (const turn of endedTurns) older = settleTurnItems(older, turn)
              }
              return {
                messages: { ...state.messages, [id]: prependHistory(older, currentItems) },
                historyHasMore: nextHasMore,
                historyTurnIncomplete: state.historyTurnIncomplete && nextHasMore && !older.some(isHistoryPrompt),
                oldestLoadedSeq: nextHasMore ? validOlderSeq : undefined,
              }
            })
            if (!nextHasMore || validOlderSeq === undefined) return
            if (filling ? !get().historyTurnIncomplete : page.compactOldestSeq === undefined || hasConversation(items)) return
            beforeSeq = validOlderSeq
            continue
          }
          const page: SessionHistoryPage = session.backend === 'codex'
            ? await readCodexHistoryPage(runtime.connection.requireCodex(), codexThreadId(session), beforeSeq, HISTORY_PAGE_SIZE, runtime.sessionReadAbort?.signal)
            : await runtime.connection.requireProxy().sessionHistory(id, beforeSeq, HISTORY_PAGE_SIZE, isSubagentSession(session) ? session.parentSessionId : undefined)
          if (!current() || get().oldestLoadedSeq !== beforeSeq) return
          if (filling && !canFillTurn(get(), id)) {
            set({ historyTurnIncomplete: false })
            return
          }
          const items = foldHistory(page.events, id, true)
          const older = page.compactOldestSeq ?? oldestSeq(page.events)
          const hasMore = page.hasMore && older !== undefined && older < beforeSeq
          set(state => {
            const existing = state.messages[id] ?? []
            const merged = session.backend === 'codex'
              ? mergeCodexHistory(page.events, items, existing, prependHistory)
              : applyFeedback(prependHistory(items, existing), state.feedbackBySession[id])
            return {
              messages: { ...state.messages, [id]: merged },
              historyHasMore: hasMore,
              historyTurnIncomplete: state.historyTurnIncomplete && hasMore && !items.some(isHistoryPrompt),
              oldestLoadedSeq: older ?? beforeSeq,
            }
          })
          if (!hasMore || older === undefined) return
          if (mode === 'page') {
            // A byte-limited page can consist entirely of collapsed tool
            // activity. Keep the rows and continue to visible conversation.
            if ((session.backend !== 'codex' && page.compactOldestSeq === undefined) || hasConversation(items)) return
          }
          beforeSeq = older
        }
      } catch (error) {
        if (current()) set({ error: friendlyError(error) })
      } finally {
        if (current()) set({ historyLoadingOlder: false })
      }
    },
  }
}
