import { describe, expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import type { RemoteSession, WorkspaceView } from '../src/types'
import { strings } from '../src/locales/i18n'
import {
  buildDrawerSections,
  computeDragReorderedSessionIds,
  filterDrawerSessions,
  formatRelativeTime,
  isSessionRowPinned,
  partitionPinnedSessions,
} from '../src/screens/host-sessions-drawer/drawer-sections'

function makeSession(overrides: Partial<RemoteSession> & { sessionId: string }): RemoteSession {
  return {
    title: overrides.sessionId,
    updatedAt: 1000,
    running: false,
    blank: false,
    backend: 'harness',
    ...overrides,
  }
}

function makeWorkspace(overrides: Partial<WorkspaceView> & { workspaceId: string }): WorkspaceView {
  return {
    title: overrides.workspaceId,
    path: `/repo/${overrides.workspaceId}`,
    sessionIds: [],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    backend: 'harness',
    ...overrides,
  }
}

describe('host-sessions-drawer pure section and filtering helpers', () => {
  it('formats relative timestamps across units and edge cases', async () => {
    const now = 1_700_000_000_000
    await runScenarios([
      {
        name: 'returns empty string for undefined or zero',
        run: () => {
          expect(formatRelativeTime(undefined, now)).toBe('')
          expect(formatRelativeTime(0, now)).toBe('')
        },
      },
      {
        name: 'returns localized now for sub-minute and future timestamps',
        run: () => {
          expect(formatRelativeTime(now - 30_000, now)).toBe(strings.time.now)
          expect(formatRelativeTime(now + 60_000, now)).toBe(strings.time.now)
        },
      },
      {
        name: 'formats minutes, hours, days, and ISO strings',
        run: () => {
          expect(formatRelativeTime(now - 5 * 60_000, now)).toBe('5m')
          expect(formatRelativeTime(now - 3 * 3600_000, now)).toBe('3h')
          expect(formatRelativeTime(now - 2 * 86_400_000, now)).toBe('2d')
          expect(formatRelativeTime(new Date(now - 12 * 60_000).toISOString(), now)).toBe('12m')
        },
      },
    ])
  })

  it('evaluates pin eligibility and partitions pinned rows ahead of ordinary rows', () => {
    const harnessPinned = makeSession({ sessionId: 's-h-pin', backend: 'harness' })
    const harnessArchived = makeSession({ sessionId: 's-h-arch', backend: 'harness' })
    const claudePinned = makeSession({ sessionId: 's-c-pin', backend: 'claude' })
    const codexPinned = makeSession({ sessionId: 's-x-pin', backend: 'codex' })
    const ordinary = makeSession({ sessionId: 's-ord', backend: 'harness' })

    const pinnedSet = new Set(['s-h-pin', 's-h-arch', 's-c-pin', 's-x-pin'])
    const archivedSet = new Set(['s-h-arch'])

    expect(isSessionRowPinned(harnessPinned, pinnedSet, archivedSet)).toBe(true)
    expect(isSessionRowPinned(claudePinned, pinnedSet, archivedSet)).toBe(true)
    expect(isSessionRowPinned(harnessArchived, pinnedSet, archivedSet)).toBe(false)
    expect(isSessionRowPinned(codexPinned, pinnedSet, archivedSet)).toBe(false)
    expect(isSessionRowPinned(ordinary, pinnedSet, archivedSet)).toBe(false)

    const partitioned = partitionPinnedSessions(
      [ordinary, harnessArchived, codexPinned, harnessPinned, claudePinned],
      pinnedSet,
      archivedSet,
    )
    expect(partitioned.map(s => s.sessionId)).toEqual([
      's-h-pin',
      's-c-pin',
      's-ord',
      's-h-arch',
      's-x-pin',
    ])
  })

  it('filters sessions by backend, bot exclusion, archive mode, search query, and sort order', async () => {
    const s1 = makeSession({ sessionId: 's1', title: 'Alpha Build', updatedAt: 100 })
    const s2 = makeSession({ sessionId: 's2', title: 'Beta Archived', updatedAt: 300 })
    const s3 = makeSession({ sessionId: 's3', title: 'Bot Thread', updatedAt: 400 })
    const s4 = makeSession({ sessionId: 's4', title: 'Codex Task', backend: 'codex', updatedAt: 500 })
    const s5 = makeSession({ sessionId: 's5', title: 'Gamma', updatedAt: 200 })
    const selectedOutside = makeSession({ sessionId: 's-ext', title: 'External Selected', updatedAt: 50 })

    const archivedSet = new Set(['s2'])
    const isBotSession = (id: string) => id === 's3'

    await runScenarios([
      {
        name: 'hideArchived excludes archived, bot, and other backends, includes missing selected, and sorts by updatedAt',
        run: () => {
          const result = filterDrawerSessions({
            sessions: [s1, s2, s3, s4, s5],
            selected: selectedOutside,
            backend: 'harness',
            archivedSet,
            filterMode: 'hideArchived',
            searchQuery: '',
            orderBy: 'updated',
            isBotSession,
          })
          expect(result.map(s => s.sessionId)).toEqual(['s5', 's1', 's-ext'])
        },
      },
      {
        name: 'windowNumber order sorts by title regardless of updatedAt',
        run: () => {
          const plain = makeSession({ sessionId: 'w-plain', title: 'Planning', updatedAt: 1100 })
          const oneTwo = makeSession({ sessionId: 'w-1.2', title: '1.2 Earlier', updatedAt: 800 })
          const oneTen = makeSession({ sessionId: 'w-1.10', title: '1.10 Later', updatedAt: 900 })
          const twoOne = makeSession({ sessionId: 'w-2.1', title: '2.1 Beta', updatedAt: 1000 })
          const result = filterDrawerSessions({
            sessions: [plain, twoOne, oneTen, oneTwo],
            backend: 'harness',
            archivedSet: new Set(),
            filterMode: 'all',
            searchQuery: '',
            orderBy: 'windowNumber',
            isBotSession: () => false,
          })
          expect(result.map(s => s.sessionId)).toEqual(['w-1.2', 'w-1.10', 'w-2.1', 'w-plain'])
        },
      },
      {
        name: 'archivedOnly returns only archived sessions for the active backend',
        run: () => {
          const result = filterDrawerSessions({
            sessions: [s1, s2, s3, s4, s5],
            backend: 'harness',
            archivedSet,
            filterMode: 'archivedOnly',
            searchQuery: '',
            orderBy: 'updated',
            isBotSession,
          })
          expect(result.map(s => s.sessionId)).toEqual(['s2'])
        },
      },
      {
        name: 'remote hits augment title matches without bypassing backend, bot and archive restrictions',
        run: () => {
          const result = filterDrawerSessions({
            sessions: [s1, s2, s3, s4, s5],
            backend: 'harness',
            archivedSet,
            filterMode: 'hideArchived',
            searchQuery: 'alpha',
            matchingIds: new Set(['s2', 's3', 's4', 's5']),
            orderBy: 'manual',
            isBotSession,
          })
          expect(result.map(s => s.sessionId)).toEqual(['s1', 's5'])
        },
      },
      {
        name: 'search matches both display title and handoff source backend name',
        run: () => {
          const byTitle = filterDrawerSessions({
            sessions: [s1, s5],
            backend: 'harness',
            archivedSet: new Set(),
            filterMode: 'all',
            searchQuery: 'alpha',
            orderBy: 'manual',
            isBotSession: () => false,
          })
          expect(byTitle.map(s => s.sessionId)).toEqual(['s1'])

          const byHandoff = filterDrawerSessions({
            sessions: [s1, s5],
            backend: 'harness',
            archivedSet: new Set(),
            filterMode: 'all',
            searchQuery: 'claude',
            orderBy: 'manual',
            handoffOrigins: {
              s5: { sourceBackend: 'claude', sourceSessionId: 'src-1', sourceTitle: 'Origin' },
            },
            isBotSession: () => false,
          })
          expect(byHandoff.map(s => s.sessionId)).toEqual(['s5'])
        },
      },
    ])
  })

  it('builds drawer sections across list, workspace, and workspace-tree modes', async () => {
    const s1 = makeSession({ sessionId: 's1', title: 'One', updatedAt: 300 })
    const s2 = makeSession({ sessionId: 's2', title: 'Two', updatedAt: 200 })
    const s3 = makeSession({ sessionId: 's3', title: 'Three', updatedAt: 100 })
    const s4 = makeSession({ sessionId: 's4', title: 'Four', updatedAt: 50 })

    const wsRoot = makeWorkspace({ workspaceId: 'ws-root', title: 'Root', path: '/repo', sessionIds: ['s1', 's1', 's2', 's3', 's4'] })
    const wsChild = makeWorkspace({ workspaceId: 'ws-child', title: 'Child', path: '/repo/sub', sessionIds: ['s4'] })

    await runScenarios([
      {
        name: 'list mode applies manual order and partitions pinned sessions first',
        run: () => {
          const sections = buildDrawerSections({
            groupBy: 'list',
            backend: 'harness',
            backendWorkspaces: [wsRoot],
            filteredSessions: [s1, s2, s3],
            recentIds: ['s2'],
            expandedWorkspaces: {},
            visibleCounts: {},
            pinnedSet: new Set(['s3']),
            archivedSet: new Set(),
            orderBy: 'manual',
            manualOrders: { all: ['s2', 's1', 's3'] },
            searchQuery: '',
            allSessionsTitle: 'All Sessions',
            recentTitle: 'Recent',
          })
          expect(sections).toHaveLength(1)
          expect(sections[0]!.id).toBe('all')
          expect(sections[0]!.data.map(s => s.sessionId)).toEqual(['s3', 's2', 's1'])
        },
      },
      {
        name: 'workspace mode builds recent section, deduplicates workspace sessions, and paginates expanded groups',
        run: () => {
          const groupId = 'workspace:harness:ws-root'
          const sections = buildDrawerSections({
            groupBy: 'workspace',
            backend: 'harness',
            backendWorkspaces: [wsRoot],
            filteredSessions: [s1, s2, s3, s4],
            recentIds: ['s2', 's3'],
            selected: s1,
            expandedWorkspaces: { 'recent:harness': true, [groupId]: true },
            visibleCounts: { [groupId]: 2 },
            pinnedSet: new Set(['s4']),
            archivedSet: new Set(),
            orderBy: 'updated',
            manualOrders: {},
            searchQuery: '',
            allSessionsTitle: 'All Sessions',
            recentTitle: 'Recent',
            pageSize: 3,
          })
          expect(sections.map(s => s.id)).toEqual(['recent:harness', groupId])
          expect(sections[0]!.data.map(s => s.sessionId)).toEqual(['s1', 's3', 's2'])
          expect(sections[1]!.total).toBe(4)
          expect(sections[1]!.data.map(s => s.sessionId)).toEqual(['s4', 's1'])
        },
      },
      {
        name: 'workspace mode falls back to default section when backendWorkspaces is empty',
        run: () => {
          const sections = buildDrawerSections({
            groupBy: 'workspace',
            backend: 'harness',
            backendWorkspaces: [],
            filteredSessions: [s1, s2],
            recentIds: [],
            expandedWorkspaces: { 'workspace:harness:default': true },
            visibleCounts: {},
            pinnedSet: new Set(),
            archivedSet: new Set(),
            orderBy: 'updated',
            manualOrders: {},
            searchQuery: '',
            allSessionsTitle: 'All Sessions',
            recentTitle: 'Recent',
          })
          expect(sections).toHaveLength(1)
          expect(sections[0]!.workspaceId).toBe('default')
          expect(sections[0]!.data.map(s => s.sessionId)).toEqual(['s1', 's2'])
        },
      },
      {
        name: 'workspace-tree mode nests child workspaces with depth > 0',
        run: () => {
          const sections = buildDrawerSections({
            groupBy: 'workspace-tree',
            backend: 'harness',
            backendWorkspaces: [wsRoot, wsChild],
            filteredSessions: [s1, s4],
            recentIds: [],
            expandedWorkspaces: { 'workspace:harness:ws-root': true, 'workspace:harness:ws-child': true },
            visibleCounts: {},
            pinnedSet: new Set(),
            archivedSet: new Set(),
            orderBy: 'updated',
            manualOrders: {},
            searchQuery: '',
            allSessionsTitle: 'All Sessions',
            recentTitle: 'Recent',
          })
          const childSection = sections.find(s => s.workspaceId === 'ws-child')
          expect(childSection).toBeDefined()
          expect(childSection!.depth).toBe(1)
          expect(childSection!.data.map(s => s.sessionId)).toEqual(['s4'])
        },
      },
    ])
  })

  it('computes drag-reordered session IDs and blocks cross-pin-boundary drops', async () => {
    const s1 = makeSession({ sessionId: 's1', updatedAt: 300 })
    const s2 = makeSession({ sessionId: 's2', updatedAt: 200 })
    const s3 = makeSession({ sessionId: 's3', updatedAt: 100 })
    const ws = makeWorkspace({ workspaceId: 'ws-1', sessionIds: ['s1', 's2', 's3'] })
    const section = {
      id: 'workspace:harness:ws-1',
      title: 'WS 1',
      total: 3,
      expanded: true,
      data: [s1, s2, s3],
      workspaceId: 'ws-1',
    }

    await runScenarios([
      {
        name: 'reorders downward within a workspace group',
        run: () => {
          const next = computeDragReorderedSessionIds({
            sessions: [s1, s2, s3],
            backend: 'harness',
            groupBy: 'workspace',
            backendWorkspaces: [ws],
            orderBy: 'updated',
            manualOrders: {},
            accountKey: 'workspace:harness:ws-1',
            section,
            draggedSessionId: 's1',
            fromIndex: 0,
            overIndex: 2,
            isPinned: false,
            pinnedSet: new Set(),
            archivedSet: new Set(),
          })
          expect(next).toEqual(['s2', 's3', 's1'])
        },
      },
      {
        name: 'returns undefined when dropping onto same slot or across pinned boundary',
        run: () => {
          expect(computeDragReorderedSessionIds({
            sessions: [s1, s2, s3],
            backend: 'harness',
            groupBy: 'workspace',
            backendWorkspaces: [ws],
            orderBy: 'updated',
            manualOrders: {},
            accountKey: 'workspace:harness:ws-1',
            section,
            draggedSessionId: 's1',
            fromIndex: 1,
            overIndex: 1,
            isPinned: false,
            pinnedSet: new Set(),
            archivedSet: new Set(),
          })).toBeUndefined()

          expect(computeDragReorderedSessionIds({
            sessions: [s1, s2, s3],
            backend: 'harness',
            groupBy: 'workspace',
            backendWorkspaces: [ws],
            orderBy: 'updated',
            manualOrders: {},
            accountKey: 'workspace:harness:ws-1',
            section,
            draggedSessionId: 's2',
            fromIndex: 1,
            overIndex: 0,
            isPinned: false,
            pinnedSet: new Set(['s1']),
            archivedSet: new Set(),
          })).toBeUndefined()
        },
      },
    ])
  })

  it('uses window-number order as the drag baseline', () => {
    const oneTen = makeSession({ sessionId: 'w-a', title: '1.10 last', updatedAt: 900 })
    const oneTwo = makeSession({ sessionId: 'w-b', title: '1.2 first', updatedAt: 100 })
    const twoZero = makeSession({ sessionId: 'w-c', title: '2.0 second', updatedAt: 500 })
    const ws = makeWorkspace({ workspaceId: 'ws-1', sessionIds: ['w-a', 'w-b', 'w-c'] })
    const section = {
      id: 'workspace:harness:ws-1',
      title: 'WS 1',
      total: 3,
      expanded: true,
      data: [oneTwo, oneTen, twoZero],
      workspaceId: 'ws-1',
    }
    const next = computeDragReorderedSessionIds({
      sessions: [oneTen, oneTwo, twoZero],
      backend: 'harness',
      groupBy: 'workspace',
      backendWorkspaces: [ws],
      orderBy: 'windowNumber',
      manualOrders: {},
      accountKey: 'workspace:harness:ws-1',
      section,
      draggedSessionId: 'w-c',
      fromIndex: 2,
      overIndex: 0,
      isPinned: false,
      pinnedSet: new Set(),
      archivedSet: new Set(),
    })
    expect(next).toEqual(['w-c', 'w-b', 'w-a'])
  })
})
