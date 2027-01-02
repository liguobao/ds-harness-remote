import type { AgentBackend, RemoteSession, WorkspaceView } from '../../types'
import { strings } from '../../locales/i18n'
import { harnessDisplayName, type SessionHandoffOrigin } from '../../lib/handoff-preview'
import { isVisibleSession } from '../../lib/session-visibility'
import { isAcpManagedBackend } from '../../lib/workspace-key'
import { applyManualOrder, buildTreeSections, reorderSessionIds } from '../../lib/workspace-tree'
import type { SessionFilterMode, SessionGroupBy, SessionOrderBy } from '../../services/storage'
import { resolveSessionDisplayTitle, resolveSessionHandoffBadge } from '../session-title'
import { SESSION_PAGE_SIZE, type DrawerSection } from './types'

export function resolveQuickNewSessionTargetWorkspace({
  selected,
  backend,
  backendWorkspaces,
  expandedWorkspaces,
}: {
  selected?: RemoteSession
  backend: AgentBackend
  backendWorkspaces: readonly WorkspaceView[]
  expandedWorkspaces: Readonly<Record<string, boolean>>
}): WorkspaceView | undefined {
  return (selected && (selected.backend ?? 'harness') === backend
    ? backendWorkspaces.find(w => w.sessionIds.includes(selected.sessionId))
    : undefined)
    ?? backendWorkspaces.find(w => expandedWorkspaces[`workspace:${backend}:${w.workspaceId}`])
    ?? backendWorkspaces[0]
}

export function formatRelativeTime(timestamp?: number | string, now: number = Date.now()): string {
  if (!timestamp) return ''
  const time = typeof timestamp === 'string' ? new Date(timestamp).getTime() : timestamp
  const diff = Math.max(0, now - time)
  const mins = Math.floor(diff / 60000)
  if (mins < 1) return strings.time.now
  if (mins < 60) return strings.time.shortMinutes(mins)
  const hours = Math.floor(mins / 60)
  if (hours < 24) return strings.time.shortHours(hours)
  const days = Math.floor(hours / 24)
  return strings.time.shortDays(days)
}

export function isSessionRowPinned(
  session: RemoteSession,
  pinnedSet: ReadonlySet<string>,
  archivedSet: ReadonlySet<string>,
): boolean {
  const b = session.backend ?? 'harness'
  return (b === 'harness' || isAcpManagedBackend(b))
    && pinnedSet.has(session.sessionId)
    && !archivedSet.has(session.sessionId)
}

export function partitionPinnedSessions(
  items: readonly RemoteSession[],
  pinnedSet: ReadonlySet<string>,
  archivedSet: ReadonlySet<string>,
): RemoteSession[] {
  const pinned: RemoteSession[] = []
  const ordinary: RemoteSession[] = []
  for (const s of items) {
    if (isSessionRowPinned(s, pinnedSet, archivedSet)) {
      pinned.push(s)
    } else {
      ordinary.push(s)
    }
  }
  return [...pinned, ...ordinary]
}

export interface FilterDrawerSessionsParams {
  sessions: readonly RemoteSession[]
  selected?: RemoteSession
  backend: AgentBackend
  archivedSet: ReadonlySet<string>
  filterMode: SessionFilterMode
  matchingIds?: ReadonlySet<string>
  searchQuery: string
  orderBy: SessionOrderBy
  handoffOrigins?: Readonly<Record<string, SessionHandoffOrigin>>
  isBotSession: (sessionId: string) => boolean
}

export function filterDrawerSessions({
  sessions,
  selected,
  backend,
  archivedSet,
  filterMode,
  matchingIds,
  searchQuery,
  orderBy,
  handoffOrigins,
  isBotSession,
}: FilterDrawerSessionsParams): RemoteSession[] {
  const known = selected && !sessions.some(session => session.sessionId === selected.sessionId)
    ? [selected, ...sessions]
    : sessions
  let list = known.filter(session => (session.backend ?? 'harness') === backend
    && !isBotSession(session.sessionId)
    && isVisibleSession(session, selected?.sessionId, searchQuery))
  if (filterMode === 'hideArchived') {
    list = list.filter(s => !archivedSet.has(s.sessionId))
  } else if (filterMode === 'archivedOnly') {
    list = list.filter(s => archivedSet.has(s.sessionId))
  }
  if (searchQuery.trim()) {
    const q = searchQuery.toLowerCase().trim()
    list = list.filter(s => {
      if (matchingIds?.has(s.sessionId)) return true
      const badge = resolveSessionHandoffBadge(s, handoffOrigins?.[s.sessionId])
      const title = resolveSessionDisplayTitle(s, badge?.origin) ?? ''
      const sourceName = badge?.sourceBackend ? harnessDisplayName(badge.sourceBackend) : ''
      return title.toLowerCase().includes(q) || sourceName.toLowerCase().includes(q)
    })
  }
  if (orderBy === 'updated') {
    list.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  }
  return list
}

export interface BuildDrawerSectionsParams {
  groupBy: SessionGroupBy
  backend: AgentBackend
  backendWorkspaces: readonly WorkspaceView[]
  filteredSessions: RemoteSession[]
  recentIds: readonly string[]
  selected?: RemoteSession
  expandedWorkspaces: Readonly<Record<string, boolean>>
  visibleCounts: Readonly<Record<string, number>>
  pinnedSet: ReadonlySet<string>
  archivedSet: ReadonlySet<string>
  orderBy: SessionOrderBy
  manualOrders: Readonly<Record<string, string[]>>
  searchQuery: string
  allSessionsTitle: string
  recentTitle: string
  pageSize?: number
}

function buildFlatWorkspaceSections(
  wsList: readonly (WorkspaceView | { workspaceId: string; title: string; path: string; sessionIds: string[] })[],
  backendWorkspaces: readonly WorkspaceView[],
  filteredSessions: readonly RemoteSession[],
  backend: AgentBackend,
  orderBy: SessionOrderBy,
  manualOrders: Readonly<Record<string, string[]>>,
  expandedWorkspaces: Readonly<Record<string, boolean>>,
  visibleCounts: Readonly<Record<string, number>>,
  partitionPinned: (items: RemoteSession[]) => RemoteSession[],
  pageSize: number,
): DrawerSection[] {
  const workspaceIdsBySession = new Map<string, string[]>()
  for (const w of backendWorkspaces) {
    const seenInWorkspace = new Set<string>()
    for (const sid of w.sessionIds) {
      if (seenInWorkspace.has(sid)) continue
      seenInWorkspace.add(sid)
      let owners = workspaceIdsBySession.get(sid)
      if (owners === undefined) {
        owners = []
        workspaceIdsBySession.set(sid, owners)
      }
      owners.push(w.workspaceId)
    }
  }
  const sessionsByWorkspace = new Map<string, RemoteSession[]>()
  const unassignedSessions: RemoteSession[] = []
  for (const s of filteredSessions) {
    const owners = workspaceIdsBySession.get(s.sessionId)
    if (owners === undefined || owners.length === 0) {
      unassignedSessions.push(s)
    } else {
      for (const wsId of owners) {
        let bucket = sessionsByWorkspace.get(wsId)
        if (bucket === undefined) {
          bucket = []
          sessionsByWorkspace.set(wsId, bucket)
        }
        bucket.push(s)
      }
    }
  }
  return wsList.map(ws => {
    const isDefault = ws.workspaceId === 'default'
    let wsSessions = isDefault ? unassignedSessions : (sessionsByWorkspace.get(ws.workspaceId) ?? [])
    const groupId = `workspace:${backend}:${ws.workspaceId}`
    if (orderBy === 'manual') {
      wsSessions = applyManualOrder(wsSessions, manualOrders[groupId])
    }
    const partitioned = partitionPinned(wsSessions)
    const isExpanded = expandedWorkspaces[groupId] ?? false
    const limit = visibleCounts[groupId] ?? pageSize
    const title = ws.title || ws.path || ws.workspaceId
    return {
      id: groupId,
      title,
      total: partitioned.length,
      expanded: isExpanded,
      data: isExpanded ? partitioned.slice(0, limit) : [],
      depth: 0,
      workspaceId: ws.workspaceId,
    }
  })
}

export function buildDrawerSections({
  groupBy,
  backend,
  backendWorkspaces,
  filteredSessions,
  recentIds,
  selected,
  expandedWorkspaces,
  visibleCounts,
  pinnedSet,
  archivedSet,
  orderBy,
  manualOrders,
  searchQuery,
  allSessionsTitle,
  recentTitle,
  pageSize = SESSION_PAGE_SIZE,
}: BuildDrawerSectionsParams): DrawerSection[] {
  const partitionPinned = (items: RemoteSession[]) => partitionPinnedSessions(items, pinnedSet, archivedSet)

  if (groupBy === 'list') {
    let ordered = filteredSessions
    if (orderBy === 'manual') {
      ordered = applyManualOrder(filteredSessions, manualOrders['all'])
    }
    const partitioned = partitionPinned(ordered)
    return [{ id: 'all', title: allSessionsTitle, data: partitioned, total: partitioned.length, expanded: true, depth: 0 }]
  }

  const recentOrder = new Map(recentIds.map((id, index) => [id, index]))
  if (selected) recentOrder.set(selected.sessionId, recentIds.length)
  const recent = partitionPinned(
    filteredSessions
      .filter(session => recentOrder.has(session.sessionId))
      .sort((a, b) => recentOrder.get(b.sessionId)! - recentOrder.get(a.sessionId)!)
      .slice(0, 5),
  )
  const recentExpanded = expandedWorkspaces[`recent:${backend}`] ?? false
  const recentSections: DrawerSection[] = recent.length
    ? [{
        id: `recent:${backend}`,
        title: recentTitle,
        data: recentExpanded ? recent : [],
        total: recent.length,
        expanded: recentExpanded,
        depth: 0,
      }]
    : []

  const wsList: readonly (WorkspaceView | { workspaceId: string; title: string; path: string; sessionIds: string[] })[] =
    backendWorkspaces.length > 0 ? backendWorkspaces : [{ workspaceId: 'default', title: 'Default', path: '', sessionIds: [] }]

  if (groupBy === 'workspace') {
    return [
      ...recentSections,
      ...buildFlatWorkspaceSections(
        wsList,
        backendWorkspaces,
        filteredSessions,
        backend,
        orderBy,
        manualOrders,
        expandedWorkspaces,
        visibleCounts,
        partitionPinned,
        pageSize,
      ),
    ]
  }

  // groupBy === 'workspace-tree'
  const treeSections = buildTreeSections({
    backend,
    wsList: [...wsList],
    filteredSessions,
    backendWorkspaces: [...backendWorkspaces],
    expandedWorkspaces: { ...expandedWorkspaces },
    visibleCounts: { ...visibleCounts },
    manualOrders: { ...manualOrders },
    orderBy,
    searchQuery,
    partitionPinned,
    pageSize,
    defaultExpanded: false,
  })

  return [...recentSections, ...treeSections]
}

export interface ComputeDragReorderParams {
  sessions: readonly RemoteSession[]
  backend: AgentBackend
  groupBy: SessionGroupBy
  backendWorkspaces: readonly WorkspaceView[]
  orderBy: SessionOrderBy
  manualOrders: Readonly<Record<string, string[]>>
  accountKey: string
  section: DrawerSection
  draggedSessionId: string
  fromIndex: number
  overIndex: number
  isPinned: boolean
  pinnedSet: ReadonlySet<string>
  archivedSet: ReadonlySet<string>
}

export function computeDragReorderedSessionIds({
  sessions,
  backend,
  groupBy,
  backendWorkspaces,
  orderBy,
  manualOrders,
  accountKey,
  section,
  draggedSessionId,
  fromIndex,
  overIndex,
  isPinned,
  pinnedSet,
  archivedSet,
}: ComputeDragReorderParams): string[] | undefined {
  if (fromIndex === overIndex) return undefined
  const targetSession = section.data[overIndex]
  if (!targetSession) return undefined
  const targetIsPinned = isSessionRowPinned(targetSession, pinnedSet, archivedSet)
  if (targetIsPinned !== isPinned) return undefined

  const allGroupSessions = sessions.filter(s => {
    if ((s.backend ?? 'harness') !== backend) return false
    if (groupBy === 'list') return true
    const isDefault = section.workspaceId === 'default'
    return isDefault
      ? !backendWorkspaces.some(w => w.sessionIds.includes(s.sessionId))
      : section.workspaceId
        ? backendWorkspaces.find(w => w.workspaceId === section.workspaceId)?.sessionIds.includes(s.sessionId)
        : false
  })
  if (orderBy === 'updated') {
    allGroupSessions.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  }
  const baselineSessions = orderBy === 'manual'
    ? applyManualOrder(allGroupSessions, manualOrders[accountKey])
    : allGroupSessions
  const fullIds = baselineSessions.map(s => s.sessionId)
  const direction = fromIndex < overIndex ? 'after' : 'before'
  return reorderSessionIds(fullIds, draggedSessionId, targetSession.sessionId, direction)
}
