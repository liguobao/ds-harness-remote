import { useEffect, useRef } from 'react'
import { isSubagentSession } from '../../lib/session-kind'
import { browseKey, browseScope, updateBrowseEntry, useBrowseMemory } from '../../services/browse-memory'
import type { CreateSessionOptions } from '../../state/store-state'
import type { AgentBackend, ChatItem, RemoteDevice, RemoteSession, ServerConfig, WorkspaceView } from '../../types'

export interface BlankSessionStoreSnapshot {
  config?: ServerConfig
  selectedDevice?: RemoteDevice
  selectedSession?: RemoteSession
  connection: { phase: string }
  busyAction?: string
  opencodeArchiveSupported: boolean
  archivedSessionIds: string[]
  sessions: RemoteSession[]
  workspaces: WorkspaceView[]
  messages: Record<string, ChatItem[] | undefined>
  sessionLifecycles: Record<string, { running?: boolean } | undefined>
}

export interface BlankSessionCleanupDeps {
  getState: () => BlankSessionStoreSnapshot
  setState: (
    updater: (state: BlankSessionStoreSnapshot) => Partial<Pick<BlankSessionStoreSnapshot, 'sessions' | 'workspaces'>>,
  ) => void
  getBrowseDraft?: (scope: string, sessionId: string) => string
  setBrowseDraft?: (scope: string, sessionId: string, draft: string) => void
  archiveSession: (sessionId: string) => Promise<boolean>
}

export interface BlankSessionActionDeps extends BlankSessionCleanupDeps {
  createSession: (workspaceId?: string, backend?: AgentBackend, options?: CreateSessionOptions) => Promise<boolean>
  refreshWorkspaces?: (backend?: AgentBackend) => Promise<void>
  saveWorkspaceBackend: (hostId: string, backend: AgentBackend) => Promise<void> | void
  isBackendAvailable: (backend: AgentBackend) => boolean
  onAlert: (title: string, message: string) => void
}

const defaultGetBrowseDraft = (scope: string, sessionId: string): string =>
  useBrowseMemory.getState().entries[browseKey(scope, sessionId)]?.draft ?? ''

const defaultSetBrowseDraft = (scope: string, sessionId: string, draft: string): void => {
  updateBrowseEntry(scope, sessionId, { draft })
}

function matchesScopeAndDevice(
  state: BlankSessionStoreSnapshot,
  expectedScope: string,
  expectedDeviceId: string | undefined,
): boolean {
  return browseScope(state) === expectedScope && state.selectedDevice?.deviceId === expectedDeviceId
}

/**
 * Re-checks live store state (rather than a stale render closure) to verify a
 * session is still an unarchived, idle, non-subagent blank placeholder.
 */
export function isBlankSessionEligibleForReplacement(
  state: BlankSessionStoreSnapshot,
  sessionId: string,
  expectedBackend: RemoteSession['backend'],
): boolean {
  const target = state.sessions.find(item => item.sessionId === sessionId)
  if (target === undefined) return false
  if ((target.backend ?? 'harness') !== (expectedBackend ?? 'harness')) return false
  if (isSubagentSession(target)) return false
  if (state.archivedSessionIds.includes(sessionId)) return false
  if (target.blank === false) return false
  if (target.running || state.sessionLifecycles[sessionId]?.running === true) return false
  if ((state.messages[sessionId]?.length ?? 0) > 0) return false
  return true
}

export type BlankSessionCleanupResult = 'archived' | 'removed-local' | 'draft-only' | 'skipped'

export async function cleanupReplacedBlankSession({
  previousId,
  previousBackend,
  createdSession,
  expectedScope,
  expectedDeviceId,
  preservedDraft,
  deps,
}: {
  previousId: string
  previousBackend: RemoteSession['backend']
  createdSession: RemoteSession | undefined
  expectedScope: string
  expectedDeviceId: string | undefined
  preservedDraft: string
  deps: BlankSessionCleanupDeps
}): Promise<BlankSessionCleanupResult> {
  if (createdSession === undefined || createdSession.sessionId === previousId) return 'skipped'

  const state = deps.getState()
  if (!matchesScopeAndDevice(state, expectedScope, expectedDeviceId)) return 'skipped'
  if (
    state.selectedSession?.sessionId !== createdSession.sessionId
    || (state.selectedSession.backend ?? 'harness') !== (createdSession.backend ?? 'harness')
  ) {
    return 'skipped'
  }
  if (!isBlankSessionEligibleForReplacement(state, previousId, previousBackend)) return 'skipped'

  const getDraft = deps.getBrowseDraft ?? defaultGetBrowseDraft
  const setDraft = deps.setBrowseDraft ?? defaultSetBrowseDraft
  if (preservedDraft.length > 0 && getDraft(expectedScope, createdSession.sessionId).length === 0) {
    setDraft(expectedScope, createdSession.sessionId, preservedDraft)
    setDraft(expectedScope, previousId, '')
  }

  const supportsNativeArchive = previousBackend === undefined
    || previousBackend === 'harness'
    || previousBackend === 'codex'
    || (previousBackend === 'opencode' && state.opencodeArchiveSupported)

  if (supportsNativeArchive) {
    const live = deps.getState()
    if (
      live.connection.phase !== 'connected'
      || live.busyAction !== undefined
      || !matchesScopeAndDevice(live, expectedScope, expectedDeviceId)
      || live.selectedSession?.sessionId !== createdSession.sessionId
      || !isBlankSessionEligibleForReplacement(live, previousId, previousBackend)
    ) {
      return 'draft-only'
    }
    await deps.archiveSession(previousId)
    return 'archived'
  }

  let removed = false
  deps.setState(current => {
    if (
      !matchesScopeAndDevice(current, expectedScope, expectedDeviceId)
      || current.selectedSession?.sessionId === previousId
      || current.selectedSession?.sessionId !== createdSession.sessionId
      || !isBlankSessionEligibleForReplacement(current, previousId, previousBackend)
    ) {
      return {}
    }
    removed = true
    return {
      sessions: current.sessions.filter(item => item.sessionId !== previousId),
      workspaces: current.workspaces.map(item => ({
        ...item,
        sessionIds: item.sessionIds.filter(id => id !== previousId),
      })),
    }
  })
  return removed ? 'removed-local' : 'draft-only'
}

export type ReplaceWorkspaceResult = 'moved' | 'busy' | 'offline' | 'guarded' | 'failed'

export async function replaceOrMoveSessionWorkspace({
  workspace,
  previousId,
  previousBackend,
  initialBlank,
  connected,
  expectedScope,
  expectedDeviceId,
  getDraft,
  inFlightRef,
  onBusyChange,
  alerts,
  deps,
}: {
  workspace: WorkspaceView
  previousId: string
  previousBackend: RemoteSession['backend']
  initialBlank: boolean
  connected: boolean
  expectedScope: string
  expectedDeviceId: string | undefined
  getDraft: () => string
  inFlightRef: { current: boolean }
  onBusyChange?: (busy: boolean) => void
  alerts: {
    failedTitle: string
    offlineBody: string
    failedBody: string
  }
  deps: BlankSessionActionDeps
}): Promise<ReplaceWorkspaceResult> {
  if (inFlightRef.current) return 'busy'
  if (!connected) {
    deps.onAlert(alerts.failedTitle, alerts.offlineBody)
    return 'offline'
  }

  const initialState = deps.getState()
  if (
    initialState.connection.phase !== 'connected'
    || initialState.busyAction !== undefined
    || !matchesScopeAndDevice(initialState, expectedScope, expectedDeviceId)
    || initialState.selectedSession?.sessionId !== previousId
    || workspace.sessionIds.includes(previousId)
  ) {
    return 'guarded'
  }

  const wasBlank = initialBlank && isBlankSessionEligibleForReplacement(initialState, previousId, previousBackend)
  const preservedDraft = wasBlank ? getDraft() : ''
  const targetBackend = workspace.backend ?? previousBackend

  inFlightRef.current = true
  onBusyChange?.(true)
  try {
    let createdSession: RemoteSession | undefined
    const opened = await deps.createSession(workspace.workspaceId, targetBackend, {
      excludeSessionId: previousId,
      excludeSavedDraft: preservedDraft.length > 0,
      onSession: session => { createdSession = session },
    })
    if (!opened) {
      if (matchesScopeAndDevice(deps.getState(), expectedScope, expectedDeviceId)) {
        deps.onAlert(alerts.failedTitle, alerts.failedBody)
      }
      return 'failed'
    }

    const afterCreate = deps.getState()
    if (
      targetBackend !== undefined
      && targetBackend !== (previousBackend ?? 'harness')
      && expectedDeviceId !== undefined
      && createdSession !== undefined
      && matchesScopeAndDevice(afterCreate, expectedScope, expectedDeviceId)
      && afterCreate.selectedSession?.sessionId === createdSession.sessionId
      && (afterCreate.selectedSession.backend ?? 'harness') === targetBackend
    ) {
      void deps.saveWorkspaceBackend(expectedDeviceId, targetBackend)
    }

    if (wasBlank) {
      await cleanupReplacedBlankSession({
        previousId,
        previousBackend,
        createdSession,
        expectedScope,
        expectedDeviceId,
        preservedDraft,
        deps,
      })
    }
    return 'moved'
  } finally {
    inFlightRef.current = false
    onBusyChange?.(false)
  }
}

export type SwitchBlankBackendResult = 'switched' | 'noop' | 'busy' | 'offline' | 'unavailable' | 'guarded' | 'failed'

export async function switchBlankSessionBackendAction({
  targetBackend,
  previousId,
  previousBackend,
  currentWorkspacePath,
  initialBlank,
  connected,
  expectedScope,
  expectedDeviceId,
  getDraft,
  inFlightRef,
  onBusyChange,
  alerts,
  deps,
}: {
  targetBackend: AgentBackend
  previousId: string
  previousBackend: RemoteSession['backend']
  currentWorkspacePath?: string
  initialBlank: boolean
  connected: boolean
  expectedScope: string
  expectedDeviceId: string | undefined
  getDraft: () => string
  inFlightRef: { current: boolean }
  onBusyChange?: (busy: boolean) => void
  alerts: {
    failedTitle: string
    offlineBody: string
    failedBody: string
    unavailableTitle: string
    unavailableBody: string
  }
  deps: BlankSessionActionDeps
}): Promise<SwitchBlankBackendResult> {
  if (inFlightRef.current) return 'busy'
  if (!connected) {
    deps.onAlert(alerts.failedTitle, alerts.offlineBody)
    return 'offline'
  }

  const currentBackend: AgentBackend = previousBackend ?? 'harness'
  if (targetBackend === currentBackend) return 'noop'
  if (!deps.isBackendAvailable(targetBackend)) {
    deps.onAlert(alerts.unavailableTitle, alerts.unavailableBody)
    return 'unavailable'
  }

  const initialState = deps.getState()
  if (
    initialState.connection.phase !== 'connected'
    || initialState.busyAction !== undefined
    || !matchesScopeAndDevice(initialState, expectedScope, expectedDeviceId)
    || initialState.selectedSession?.sessionId !== previousId
    || !initialBlank
    || !isBlankSessionEligibleForReplacement(initialState, previousId, previousBackend)
  ) {
    return 'guarded'
  }

  inFlightRef.current = true
  onBusyChange?.(true)
  try {
    let backendWorkspaces = initialState.workspaces.filter(w => (w.backend ?? 'harness') === targetBackend)
    if (backendWorkspaces.length === 0 && deps.refreshWorkspaces !== undefined) {
      await deps.refreshWorkspaces(targetBackend)
      const afterRefresh = deps.getState()
      if (
        afterRefresh.connection.phase !== 'connected'
        || afterRefresh.busyAction !== undefined
        || !matchesScopeAndDevice(afterRefresh, expectedScope, expectedDeviceId)
        || afterRefresh.selectedSession?.sessionId !== previousId
        || !isBlankSessionEligibleForReplacement(afterRefresh, previousId, previousBackend)
      ) {
        return 'guarded'
      }
      backendWorkspaces = afterRefresh.workspaces.filter(w => (w.backend ?? 'harness') === targetBackend)
    }

    const preservedDraft = getDraft()
    const targetWorkspace = (currentWorkspacePath
      ? backendWorkspaces.find(w => w.path === currentWorkspacePath)
      : undefined)
      ?? backendWorkspaces[0]

    let createdSession: RemoteSession | undefined
    const opened = await deps.createSession(targetWorkspace?.workspaceId, targetBackend, {
      excludeSessionId: previousId,
      excludeSavedDraft: preservedDraft.length > 0,
      onSession: session => { createdSession = session },
    })
    if (!opened) {
      if (matchesScopeAndDevice(deps.getState(), expectedScope, expectedDeviceId)) {
        deps.onAlert(alerts.failedTitle, alerts.failedBody)
      }
      return 'failed'
    }

    const afterCreate = deps.getState()
    if (
      expectedDeviceId !== undefined
      && createdSession !== undefined
      && matchesScopeAndDevice(afterCreate, expectedScope, expectedDeviceId)
      && afterCreate.selectedSession?.sessionId === createdSession.sessionId
      && (afterCreate.selectedSession.backend ?? 'harness') === targetBackend
    ) {
      void deps.saveWorkspaceBackend(expectedDeviceId, targetBackend)
    }

    await cleanupReplacedBlankSession({
      previousId,
      previousBackend,
      createdSession,
      expectedScope,
      expectedDeviceId,
      preservedDraft,
      deps,
    })
    return 'switched'
  } finally {
    inFlightRef.current = false
    onBusyChange?.(false)
  }
}

export interface UseDeferredComposerFocusParams {
  revision: number
  drawerCovering: boolean
  blocked: boolean
  sessionId: string | undefined
  delayMs: number
  isModalOpen?: () => boolean
  focus: () => void
}

/**
 * Schedules a single delayed composer focus after a drawer-initiated new session
 * finishes closing, cancelling immediately if any picker, modal, route overlay,
 * or session change intervenes.
 */
export function useDeferredComposerFocus({
  revision,
  drawerCovering,
  blocked,
  sessionId,
  delayMs,
  isModalOpen,
  focus,
}: UseDeferredComposerFocusParams): void {
  const lastConsumedRef = useRef(0)
  const latestRef = useRef({ drawerCovering, blocked, sessionId, isModalOpen, focus })
  latestRef.current = { drawerCovering, blocked, sessionId, isModalOpen, focus }

  useEffect(() => {
    if (revision <= 0 || revision === lastConsumedRef.current) return
    if (drawerCovering) return
    lastConsumedRef.current = revision
    if (blocked || latestRef.current.isModalOpen?.() === true) return
    const scheduledSessionId = sessionId
    const timer = setTimeout(() => {
      const live = latestRef.current
      if (
        live.drawerCovering
        || live.blocked
        || live.isModalOpen?.() === true
        || live.sessionId !== scheduledSessionId
      ) {
        return
      }
      live.focus()
    }, delayMs)
    return () => clearTimeout(timer)
  }, [revision, drawerCovering, blocked, sessionId, delayMs])
}
