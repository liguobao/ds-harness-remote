import { describe, expect, it } from 'vitest'
import {
  applyManualOrder,
  buildTreeSections,
  buildWorkspaceTreeParents,
  folderPath,
  getWorkspaceAncestors,
  owningParentFolder,
  reorderSessionIds,
  resolveSearchHitAncestors,
  type WorkspaceItemLike,
} from '../src/lib/workspace-tree'
import type { RemoteSession } from '../src/types'

describe('workspace-tree utilities', () => {
  describe('folderPath', () => {
    it('normalizes backslashes to forward slashes on Windows paths', () => {
      expect(folderPath('C:\\Users\\dev\\project')).toBe('C:/Users/dev/project')
      expect(folderPath('D:\\repo\\sub\\')).toBe('D:/repo/sub')
    })

    it('strips trailing slashes but preserves single root slash', () => {
      expect(folderPath('/home/user/app/')).toBe('/home/user/app')
      expect(folderPath('/home/user/app///')).toBe('/home/user/app')
      expect(folderPath('/')).toBe('')
      expect(folderPath('')).toBe('')
    })
  })

  describe('owningParentFolder', () => {
    it('finds the nearest registered ancestor workspace path', () => {
      const registered = [
        '/home/user/repo',
        '/home/user/repo/apps',
        '/home/user/repo/apps/web',
      ]
      expect(owningParentFolder('/home/user/repo/apps/android', registered)).toBe('/home/user/repo/apps')
      expect(owningParentFolder('/home/user/repo/apps/web', registered)).toBe('/home/user/repo/apps')
      expect(owningParentFolder('/home/user/repo/docs', registered)).toBe('/home/user/repo')
      expect(owningParentFolder('/home/user/other', registered)).toBeUndefined()
    })

    it('enforces directory boundary matching so partial segment matches are rejected', () => {
      const registered = ['/home/user/repo']
      expect(owningParentFolder('/home/user/report', registered)).toBeUndefined()
      expect(owningParentFolder('/home/user/repo-fork', registered)).toBeUndefined()
      expect(owningParentFolder('/home/user/repo/sub', registered)).toBe('/home/user/repo')
    })

    it('handles Windows drive paths with mixed separators', () => {
      const registered = ['C:\\Projects\\MyApp', 'C:\\Projects\\MyApp\\modules']
      expect(owningParentFolder('C:/Projects/MyApp/modules/core', registered)).toBe('C:\\Projects\\MyApp\\modules')
      expect(owningParentFolder('C:\\Projects\\MyApp\\readme.md', registered)).toBe('C:\\Projects\\MyApp')
    })
  })

  describe('buildWorkspaceTreeParents & getWorkspaceAncestors', () => {
    const workspaces: WorkspaceItemLike[] = [
      { workspaceId: 'root', title: 'Root', path: '/workspace', sessionIds: ['s1'] },
      { workspaceId: 'pkgA', title: 'Package A', path: '/workspace/packages/a', sessionIds: ['s2'] },
      { workspaceId: 'pkgB', title: 'Package B', path: '/workspace/packages/b', sessionIds: ['s3'] },
      { workspaceId: 'pkgA_sub', title: 'A Sub', path: '/workspace/packages/a/sub', sessionIds: ['s4'] },
      { workspaceId: 'independent', title: 'Independent', path: '/other/path', sessionIds: ['s5'] },
    ]

    it('builds parent relationships correctly', () => {
      const parents = buildWorkspaceTreeParents(workspaces)
      expect(parents.get('root')).toBeUndefined()
      expect(parents.get('pkgA')).toBe('root')
      expect(parents.get('pkgB')).toBe('root')
      expect(parents.get('pkgA_sub')).toBe('pkgA')
      expect(parents.get('independent')).toBeUndefined()
    })

    it('computes ancestors from nearest to root', () => {
      const parents = buildWorkspaceTreeParents(workspaces)
      expect(getWorkspaceAncestors('pkgA_sub', parents)).toEqual(['pkgA', 'root'])
      expect(getWorkspaceAncestors('pkgA', parents)).toEqual(['root'])
      expect(getWorkspaceAncestors('root', parents)).toEqual([])
      expect(getWorkspaceAncestors('independent', parents)).toEqual([])
    })

    it('resolves search hit ancestors to expand all parents of matching workspaces', () => {
      const parents = buildWorkspaceTreeParents(workspaces)
      const expanded = resolveSearchHitAncestors(['pkgA_sub'], parents)
      expect(expanded.has('pkgA_sub')).toBe(true)
      expect(expanded.has('pkgA')).toBe(true)
      expect(expanded.has('root')).toBe(true)
      expect(expanded.has('pkgB')).toBe(false)
      expect(expanded.has('independent')).toBe(false)
    })

    it('preserves the first-seen spelling for a duplicate normalized parent path', () => {
      const firstSpellingWins = buildWorkspaceTreeParents([
        { workspaceId: 'rootA', title: 'Root A', path: '/repo', sessionIds: [] },
        { workspaceId: 'rootB', title: 'Root B', path: '/repo/', sessionIds: [] },
        { workspaceId: 'child', title: 'Child', path: '/repo/sub', sessionIds: [] },
      ])
      expect(firstSpellingWins.get('child')).toBe('rootA')

      const sameSpellingLastWins = buildWorkspaceTreeParents([
        { workspaceId: 'rootA', title: 'Root A', path: '/repo', sessionIds: [] },
        { workspaceId: 'rootB', title: 'Root B', path: '/repo/', sessionIds: [] },
        { workspaceId: 'rootC', title: 'Root C', path: '/repo', sessionIds: [] },
        { workspaceId: 'child', title: 'Child', path: '/repo/sub', sessionIds: [] },
      ])
      expect(sameSpellingLastWins.get('child')).toBe('rootC')
    })
  })

  describe('applyManualOrder', () => {
    const makeSession = (id: string, updatedAt: number): RemoteSession => ({
      sessionId: id,
      title: `Session ${id}`,
      updatedAt,
      backend: 'harness',
      running: false,
      blank: false,
    })

    it('reorders sessions according to saved manual positions', () => {
      const sessions = [
        makeSession('s1', 100),
        makeSession('s2', 200),
        makeSession('s3', 300),
      ]
      const savedOrder = ['s3', 's1', 's2']
      const reordered = applyManualOrder(sessions, savedOrder)
      expect(reordered.map(s => s.sessionId)).toEqual(['s3', 's1', 's2'])
    })

    it('preserves existing saved positions and appends newly created sessions at the end', () => {
      const sessions = [
        makeSession('s1', 100),
        makeSession('s2', 200),
        makeSession('s3', 300),
        makeSession('s4_new', 400),
      ]
      const savedOrder = ['s2', 's1', 's3']
      const reordered = applyManualOrder(sessions, savedOrder)
      expect(reordered.map(s => s.sessionId)).toEqual(['s2', 's1', 's3', 's4_new'])
    })

    it('returns original list if saved order is empty or undefined', () => {
      const sessions = [makeSession('s1', 100), makeSession('s2', 200)]
      expect(applyManualOrder(sessions, undefined).map(s => s.sessionId)).toEqual(['s1', 's2'])
      expect(applyManualOrder(sessions, []).map(s => s.sessionId)).toEqual(['s1', 's2'])
    })
  })

  describe('reorderSessionIds', () => {
    const list = ['s1', 's2', 's3', 's4', 's5']

    it('moves an item forward/downward (after target) and shifts intermediate items left', () => {
      // Dragging s1 down to s2 inserts s1 after s2
      expect(reorderSessionIds(list, 's1', 's2', 'after')).toEqual(['s2', 's1', 's3', 's4', 's5'])
      // Dragging s1 down to s3 inserts s1 after s3
      expect(reorderSessionIds(list, 's1', 's3', 'after')).toEqual(['s2', 's3', 's1', 's4', 's5'])
    })

    it('moves an item backward/upward (before target) and shifts intermediate items right', () => {
      // Dragging s4 up to s2 inserts s4 before s2
      expect(reorderSessionIds(list, 's4', 's2', 'before')).toEqual(['s1', 's4', 's2', 's3', 's5'])
      // Dragging s5 up to s1 inserts s5 before s1
      expect(reorderSessionIds(list, 's5', 's1', 'before')).toEqual(['s5', 's1', 's2', 's3', 's4'])
    })

    it('preserves hidden/archived sessions in their relative positions during reordering', () => {
      const withArchived = ['s1', 'archived1', 's2', 's3']
      // Moving s3 up to s1 inserts s3 before s1 while archived1 stays right after s1
      expect(reorderSessionIds(withArchived, 's3', 's1', 'before')).toEqual(['s3', 's1', 'archived1', 's2'])
      // Moving s1 down to s2 inserts s1 after s2 while archived1 stays ahead
      expect(reorderSessionIds(withArchived, 's1', 's2', 'after')).toEqual(['archived1', 's2', 's1', 's3'])
    })

    it('preserves order if source and target are the same or not found', () => {
      expect(reorderSessionIds(list, 's2', 's2')).toEqual(list)
      expect(reorderSessionIds(list, 'missing', 's2')).toEqual(list)
    })
  })

  describe('buildWorkspaceTreeParents', () => {
    it('supports POSIX root "/" owning child POSIX paths while ignoring empty paths', () => {
      const workspaces: WorkspaceItemLike[] = [
        { workspaceId: 'empty', title: 'Empty', path: '', sessionIds: [] },
        { workspaceId: 'posixRoot', title: 'Root', path: '/', sessionIds: [] },
        { workspaceId: 'home', title: 'Home', path: '/home/user', sessionIds: [] },
        { workspaceId: 'repo', title: 'Repo', path: '/home/user/repo', sessionIds: [] },
      ]
      const parents = buildWorkspaceTreeParents(workspaces)
      expect(parents.get('empty')).toBeUndefined()
      expect(parents.get('posixRoot')).toBeUndefined()
      expect(parents.get('home')).toBe('posixRoot')
      expect(parents.get('repo')).toBe('home')
    })

    it('handles trailing slashes consistently across parent and child paths', () => {
      const workspaces: WorkspaceItemLike[] = [
        { workspaceId: 'root', title: 'Root', path: '/workspace///', sessionIds: [] },
        { workspaceId: 'child', title: 'Child', path: '/workspace/packages/a/', sessionIds: [] },
        { workspaceId: 'grandchild', title: 'Grandchild', path: '/workspace/packages/a/sub///', sessionIds: [] },
      ]
      const parents = buildWorkspaceTreeParents(workspaces)
      expect(parents.get('root')).toBeUndefined()
      expect(parents.get('child')).toBe('root')
      expect(parents.get('grandchild')).toBe('child')
    })

    it('handles Windows drive paths, drive roots, and mixed separators', () => {
      const workspaces: WorkspaceItemLike[] = [
        { workspaceId: 'drive', title: 'C Drive', path: 'C:\\', sessionIds: [] },
        { workspaceId: 'app', title: 'App', path: 'C:\\Projects\\MyApp\\', sessionIds: [] },
        { workspaceId: 'mod', title: 'Module', path: 'C:/Projects/MyApp/modules/core', sessionIds: [] },
        { workspaceId: 'sibling', title: 'Sibling', path: 'C:\\Projects\\MyApp2', sessionIds: [] },
      ]
      const parents = buildWorkspaceTreeParents(workspaces)
      expect(parents.get('drive')).toBeUndefined()
      expect(parents.get('app')).toBe('drive')
      expect(parents.get('mod')).toBe('app')
      expect(parents.get('sibling')).toBe('drive')
    })

    it('handles Windows UNC paths', () => {
      const workspaces: WorkspaceItemLike[] = [
        { workspaceId: 'share', title: 'Share', path: '\\\\server\\share', sessionIds: [] },
        { workspaceId: 'team', title: 'Team', path: '\\\\server\\share\\team\\', sessionIds: [] },
        { workspaceId: 'pkg', title: 'Pkg', path: '\\\\server\\share\\team\\pkg', sessionIds: [] },
        { workspaceId: 'otherShare', title: 'Other', path: '\\\\server\\other', sessionIds: [] },
      ]
      const parents = buildWorkspaceTreeParents(workspaces)
      expect(parents.get('share')).toBeUndefined()
      expect(parents.get('team')).toBe('share')
      expect(parents.get('pkg')).toBe('team')
      expect(parents.get('otherShare')).toBeUndefined()
    })

    it('uses last-wins semantics when duplicate raw paths exist', () => {
      const workspaces: WorkspaceItemLike[] = [
        { workspaceId: 'first', title: 'First', path: '/workspace', sessionIds: [] },
        { workspaceId: 'dupSlash', title: 'Dup Slash', path: '/workspace/', sessionIds: [] },
        { workspaceId: 'dupExact', title: 'Dup Exact', path: '/workspace', sessionIds: [] },
        { workspaceId: 'child', title: 'Child', path: '/workspace/pkg', sessionIds: [] },
      ]
      const parents = buildWorkspaceTreeParents(workspaces)
      expect(parents.get('first')).toBeUndefined()
      expect(parents.get('dupSlash')).toBeUndefined()
      expect(parents.get('dupExact')).toBeUndefined()
      expect(parents.get('child')).toBe('dupExact')
    })

    it('prefers the first raw spelling when different raw paths normalize to the same path', () => {
      const workspaces: WorkspaceItemLike[] = [
        { workspaceId: 'first', title: 'First', path: '/workspace', sessionIds: [] },
        { workspaceId: 'dupSlash', title: 'Dup Slash', path: '/workspace/', sessionIds: [] },
        { workspaceId: 'child', title: 'Child', path: '/workspace/pkg', sessionIds: [] },
      ]
      const parents = buildWorkspaceTreeParents(workspaces)
      expect(parents.get('first')).toBeUndefined()
      expect(parents.get('dupSlash')).toBeUndefined()
      expect(parents.get('child')).toBe('first')
    })
  })

  describe('buildTreeSections', () => {
    const makeSession = (id: string, updatedAt: number): RemoteSession => ({
      sessionId: id,
      title: `Session ${id}`,
      updatedAt,
      backend: 'harness',
      running: false,
      blank: false,
    })

    const identityPartition = (items: RemoteSession[]) => items

    it('renders nested hierarchies with child workspaces before parent sessions', () => {
      const wsList: WorkspaceItemLike[] = [
        { workspaceId: 'root', title: 'Root', path: '/repo', sessionIds: ['s_root_1', 's_root_2'] },
        { workspaceId: 'childA', title: 'Child A', path: '/repo/a', sessionIds: ['s_a_1'] },
        { workspaceId: 'grandchild', title: 'Grandchild', path: '/repo/a/sub', sessionIds: ['s_sub_1'] },
        { workspaceId: 'childB', title: 'Child B', path: '/repo/b', sessionIds: ['s_b_1'] },
      ]
      const filteredSessions = [
        makeSession('s_root_1', 100),
        makeSession('s_root_2', 200),
        makeSession('s_a_1', 300),
        makeSession('s_sub_1', 400),
        makeSession('s_b_1', 500),
      ]

      const sections = buildTreeSections({
        backend: 'harness',
        wsList,
        filteredSessions,
        backendWorkspaces: wsList,
        expandedWorkspaces: {},
        visibleCounts: {},
        manualOrders: {},
        orderBy: 'updated',
        searchQuery: '',
        partitionPinned: identityPartition,
        pageSize: 10,
        defaultExpanded: true,
      })

      expect(sections.map(s => ({
        id: s.id,
        depth: s.depth,
        total: s.total,
        expanded: s.expanded,
        hasMoreFooter: s.hasMoreFooter,
        sessionIds: s.data.map(d => d.sessionId),
      }))).toEqual([
        { id: 'workspace:harness:root', depth: 0, total: 2, expanded: true, hasMoreFooter: false, sessionIds: [] },
        { id: 'workspace:harness:childA', depth: 1, total: 1, expanded: true, hasMoreFooter: false, sessionIds: [] },
        { id: 'workspace:harness:grandchild', depth: 2, total: 1, expanded: true, hasMoreFooter: true, sessionIds: ['s_sub_1'] },
        { id: 'workspace-sessions:harness:childA', depth: 1, total: 1, expanded: true, hasMoreFooter: true, sessionIds: ['s_a_1'] },
        { id: 'workspace:harness:childB', depth: 1, total: 1, expanded: true, hasMoreFooter: true, sessionIds: ['s_b_1'] },
        { id: 'workspace-sessions:harness:root', depth: 0, total: 2, expanded: true, hasMoreFooter: true, sessionIds: ['s_root_1', 's_root_2'] },
      ])
    })

    it('computes default unassigned sessions from backendWorkspaces independently of wsList', () => {
      const wsList: WorkspaceItemLike[] = [
        { workspaceId: 'default', title: 'Default', path: '', sessionIds: [] },
        { workspaceId: 'wsA', title: 'Workspace A', path: '/a', sessionIds: ['s2'] },
      ]
      // backendWorkspaces differs from wsList: only s1 is assigned in backendWorkspaces
      const backendWorkspaces = [{ sessionIds: ['s1'] }]
      const filteredSessions = [
        makeSession('s1', 100),
        makeSession('s2', 200),
        makeSession('s3', 300),
      ]

      const sections = buildTreeSections({
        backend: 'harness',
        wsList,
        filteredSessions,
        backendWorkspaces,
        expandedWorkspaces: {},
        visibleCounts: {},
        manualOrders: {},
        orderBy: 'updated',
        searchQuery: '',
        partitionPinned: identityPartition,
        pageSize: 10,
        defaultExpanded: true,
      })

      const defaultSection = sections.find(s => s.workspaceId === 'default')
      const wsASection = sections.find(s => s.workspaceId === 'wsA')
      expect(defaultSection?.data.map(s => s.sessionId)).toEqual(['s2', 's3'])
      expect(defaultSection?.total).toBe(2)
      expect(wsASection?.data.map(s => s.sessionId)).toEqual(['s2'])
      expect(wsASection?.total).toBe(1)
    })

    it('auto-expands matching workspaces and their ancestors during search while keeping non-hits collapsed', () => {
      const wsList: WorkspaceItemLike[] = [
        { workspaceId: 'root', title: 'Root', path: '/repo', sessionIds: ['s_root'] },
        { workspaceId: 'pkgA', title: 'Pkg A', path: '/repo/a', sessionIds: ['s_a'] },
        { workspaceId: 'pkgB', title: 'Pkg B', path: '/repo/b', sessionIds: ['s_b'] },
        { workspaceId: 'other', title: 'Other', path: '/other', sessionIds: ['s_other'] },
      ]
      // Only s_a matched the search filter
      const filteredSessions = [makeSession('s_a', 200)]

      const sections = buildTreeSections({
        backend: 'harness',
        wsList,
        filteredSessions,
        backendWorkspaces: wsList,
        expandedWorkspaces: {
          'workspace:harness:root': false,
          'workspace:harness:pkgA': false,
        },
        visibleCounts: {},
        manualOrders: {},
        orderBy: 'updated',
        searchQuery: 'query',
        partitionPinned: identityPartition,
        pageSize: 10,
        defaultExpanded: false,
      })

      expect(sections.find(s => s.id === 'workspace:harness:root')?.expanded).toBe(true)
      expect(sections.find(s => s.id === 'workspace:harness:pkgA')?.expanded).toBe(true)
      expect(sections.find(s => s.id === 'workspace:harness:pkgA')?.data.map(s => s.sessionId)).toEqual(['s_a'])
      expect(sections.find(s => s.id === 'workspace:harness:pkgB')?.expanded).toBe(false)
      expect(sections.find(s => s.id === 'workspace:harness:other')?.expanded).toBe(false)
    })

    it('applies manual ordering, pinned partitioning, and visibleCounts slicing', () => {
      const wsList: WorkspaceItemLike[] = [
        { workspaceId: 'ws1', title: 'WS 1', path: '/ws1', sessionIds: ['s1', 's2', 's3', 's4'] },
      ]
      const filteredSessions = [
        makeSession('s1', 100),
        makeSession('s2', 200),
        makeSession('s3', 300),
        makeSession('s4', 400),
      ]
      const pinned = new Set(['s4'])
      const partitionPinned = (items: RemoteSession[]) => [
        ...items.filter(s => pinned.has(s.sessionId)),
        ...items.filter(s => !pinned.has(s.sessionId)),
      ]

      const sections = buildTreeSections({
        backend: 'harness',
        wsList,
        filteredSessions,
        backendWorkspaces: wsList,
        expandedWorkspaces: {},
        visibleCounts: { 'workspace:harness:ws1': 3 },
        manualOrders: { 'workspace:harness:ws1': ['s3', 's1'] },
        orderBy: 'manual',
        searchQuery: '',
        partitionPinned,
        pageSize: 2,
        defaultExpanded: true,
      })

      // Manual order -> [s3, s1, s2, s4]; partitionPinned -> [s4, s3, s1, s2]; visibleCounts=3 -> [s4, s3, s1]
      expect(sections).toHaveLength(1)
      expect(sections[0]?.total).toBe(4)
      expect(sections[0]?.data.map(s => s.sessionId)).toEqual(['s4', 's3', 's1'])
    })

    it('deduplicates repeated session IDs per workspace and supports shared sessions across workspaces', () => {
      const wsList: WorkspaceItemLike[] = [
        { workspaceId: 'wsA', title: 'WS A', path: '/a', sessionIds: ['s1', 's1', 's2', 's1'] },
        { workspaceId: 'wsB', title: 'WS B', path: '/b', sessionIds: ['s2', 's3', 's2'] },
      ]
      const filteredSessions = [
        makeSession('s1', 100),
        makeSession('s2', 200),
        makeSession('s3', 300),
      ]

      const sections = buildTreeSections({
        backend: 'harness',
        wsList,
        filteredSessions,
        backendWorkspaces: wsList,
        expandedWorkspaces: {},
        visibleCounts: {},
        manualOrders: {},
        orderBy: 'updated',
        searchQuery: '',
        partitionPinned: identityPartition,
        pageSize: 10,
        defaultExpanded: true,
      })

      const wsA = sections.find(s => s.workspaceId === 'wsA')
      const wsB = sections.find(s => s.workspaceId === 'wsB')
      expect(wsA?.total).toBe(2)
      expect(wsA?.data.map(s => s.sessionId)).toEqual(['s1', 's2'])
      expect(wsB?.total).toBe(2)
      expect(wsB?.data.map(s => s.sessionId)).toEqual(['s2', 's3'])
    })
  })

})
