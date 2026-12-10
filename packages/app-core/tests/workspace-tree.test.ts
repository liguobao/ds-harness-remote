import { describe, expect, it } from 'vitest'
import {
  applyManualOrder,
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

})
