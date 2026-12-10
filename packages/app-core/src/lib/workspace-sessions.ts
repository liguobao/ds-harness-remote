import type { RemoteSession, WorkspaceView } from '../types'

/** Harness retains archived IDs in its workspace catalog for later restoration. */
export function getVisibleWorkspaceSessions(
  workspace: WorkspaceView,
  sessions: readonly RemoteSession[],
  archivedSessionIds: readonly string[],
): RemoteSession[] {
  const archived = new Set(archivedSessionIds)
  const byId = new Map(sessions.map(session => [session.sessionId, session]))
  return workspace.sessionIds.flatMap(id => {
    const session = byId.get(id)
    return session === undefined || archived.has(id) ? [] : [session]
  })
}

function isHarnessSession(session: RemoteSession): boolean {
  return (session.backend ?? 'harness') === 'harness'
}

/**
 * Merge a refreshed active Harness `session/list` result with previously
 * loaded archived Harness sessions so switching filters or refreshing active
 * workspaces does not wipe archived rows that are already in memory.
 */
export function mergeHarnessActiveSessions(
  existingSessions: readonly RemoteSession[],
  activeHarnessSessions: readonly RemoteSession[],
  archivedSessionIds: readonly string[],
): RemoteSession[] {
  const archivedSet = new Set(archivedSessionIds)
  const activeIds = new Set(activeHarnessSessions.map(item => item.sessionId))
  const nonHarness = existingSessions.filter(item => !isHarnessSession(item))
  const retainedArchivedHarness = existingSessions.filter(
    item => isHarnessSession(item) && archivedSet.has(item.sessionId) && !activeIds.has(item.sessionId),
  )
  return [...nonHarness, ...activeHarnessSessions, ...retainedArchivedHarness]
}

/**
 * Merge an on-demand `archivedFilter: 'archived'` Harness `session/list`
 * result into store state while preserving active Harness sessions and all
 * non-Harness backends.
 */
export function mergeHarnessArchivedSessions(
  existingSessions: readonly RemoteSession[],
  archivedHarnessSessions: readonly RemoteSession[],
  archivedSessionIds: readonly string[],
): RemoteSession[] {
  const archivedSet = new Set(archivedSessionIds)
  const incomingIds = new Set(archivedHarnessSessions.map(item => item.sessionId))
  const nonHarness = existingSessions.filter(item => !isHarnessSession(item))
  const retainedActiveHarness = existingSessions.filter(
    item => isHarnessSession(item) && !archivedSet.has(item.sessionId) && !incomingIds.has(item.sessionId),
  )
  return [...nonHarness, ...retainedActiveHarness, ...archivedHarnessSessions]
}
