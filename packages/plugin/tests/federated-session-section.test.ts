import { describe, expect, it } from 'vitest'
import {
  groupFederatedSessionRows,
  parseFederatedSessionId,
  selectFederatedSessionRows,
  workspacePathKey,
} from '../src/client/federated-session-section.js'

describe('federated remote Session section', () => {
  it('recognizes only composite remote ids', () => {
    expect(parseFederatedSessionId('remote~host-a~session-1')).toEqual({ hostId: 'host-a', nativeId: 'session-1' })
    expect(parseFederatedSessionId('remote~host%7Ea~session-1')).toEqual({ hostId: 'host~a', nativeId: 'session-1' })
    expect(parseFederatedSessionId('session-local')).toBeUndefined()
    expect(parseFederatedSessionId('remote~bad%2~session-1')).toBeUndefined()
  })

  it('selects native remote Sessions with their Host and source Workspace', () => {
    const sessions = {
      phase: 'ready',
      ids: ['local-1', 'remote~host-a~session-old', 'remote~host-a~session-new', 'remote~host-a~session-blank', 'remote~missing~session-x'],
      byId: {
        'local-1': { id: 'local-1', title: 'Local', updatedAt: 100 },
        'remote~host-a~session-old': { id: 'remote~host-a~session-old', title: 'Older', updatedAt: 10, cwd: 'D:\\remote\\proj' },
        'remote~host-a~session-new': { id: 'remote~host-a~session-new', title: 'Newer', updatedAt: 20, cwd: 'D:\\remote\\proj' },
        'remote~host-a~session-blank': { id: 'remote~host-a~session-blank', title: '', updatedAt: 30, blank: true },
        'remote~missing~session-x': { id: 'remote~missing~session-x', title: 'Missing host', updatedAt: 40 },
      },
    }
    const workspaces = {
      items: [
        { workspaceId: 'local-ws', title: 'Local', path: '', sessionIds: ['local-1'] },
        { workspaceId: 'remote~host-a~ws-1', title: 'DESKTOP-A · project', path: 'D:\\remote\\proj', sessionIds: ['remote~host-a~session-old', 'remote~host-a~session-new'] },
      ],
    }
    const rows = selectFederatedSessionRows(sessions, workspaces, [{ deviceId: 'host-a', name: 'DESKTOP-A' }])
    expect(rows).toEqual([
      {
        sessionId: 'remote~host-a~session-new',
        title: 'Newer',
        updatedAt: 20,
        hostId: 'host-a',
        hostName: 'DESKTOP-A',
        workspaceTitle: 'project',
        workspaceKey: 'remote~host-a~ws-1',
        running: false,
        cwd: 'D:\\remote\\proj',
      },
      {
        sessionId: 'remote~host-a~session-old',
        title: 'Older',
        updatedAt: 10,
        hostId: 'host-a',
        hostName: 'DESKTOP-A',
        workspaceTitle: 'project',
        workspaceKey: 'remote~host-a~ws-1',
        running: false,
        cwd: 'D:\\remote\\proj',
      },
    ])
  })

  it('groups remote Sessions by project and puts the most recently active project first', () => {
    const rows = [
      {
        sessionId: 'remote~host-a~s-1', title: 'Alpha old', updatedAt: 10, hostId: 'host-a', hostName: 'DESKTOP-A',
        workspaceTitle: 'alpha', workspaceKey: 'remote~host-a~ws-alpha', running: false, cwd: 'D:\\alpha',
      },
      {
        sessionId: 'remote~host-a~s-2', title: 'Beta new', updatedAt: 30, hostId: 'host-a', hostName: 'DESKTOP-A',
        workspaceTitle: 'beta', workspaceKey: 'remote~host-a~ws-beta', running: false, cwd: 'D:\\beta',
      },
      {
        sessionId: 'remote~host-a~s-3', title: 'Alpha new', updatedAt: 20, hostId: 'host-a', hostName: 'DESKTOP-A',
        workspaceTitle: 'alpha', workspaceKey: 'remote~host-a~ws-alpha', running: false, cwd: 'D:\\alpha',
      },
    ]
    expect(groupFederatedSessionRows(rows).map(group => ({
      key: group.key,
      title: group.title,
      rows: group.rows.map(row => row.title),
    }))).toEqual([
      { key: 'remote~host-a~ws-beta', title: 'beta', rows: ['Beta new'] },
      { key: 'remote~host-a~ws-alpha', title: 'alpha', rows: ['Alpha new', 'Alpha old'] },
    ])
  })

  it('uses authoritative Workspace membership instead of cwd spelling', () => {
    expect(workspacePathKey('D:\\Work\\Demo\\')).toBe(workspacePathKey('d:/work/demo'))
    expect(workspacePathKey('C:\\')).toBe(workspacePathKey('c:/'))
    expect(workspacePathKey('C:\\')).toBe('c:')
    const sessions = {
      phase: 'ready',
      ids: ['remote~host-a~one', 'remote~host-a~two', 'remote~host-a~three'],
      byId: {
        'remote~host-a~one': { id: 'remote~host-a~one', title: 'One', updatedAt: 2, cwd: 'D:\\Work\\Demo' },
        'remote~host-a~two': { id: 'remote~host-a~two', title: 'Two', updatedAt: 1, cwd: 'd:/work/demo/' },
        'remote~host-a~three': { id: 'remote~host-a~three', title: 'Three', updatedAt: 0, cwd: 'C:\\Moved\\Demo\\' },
      },
    }
    const rows = selectFederatedSessionRows(sessions, {
      items: [{
        workspaceId: 'remote~host-a~ws', title: 'DESKTOP-A · Demo', path: 'D:\\Work\\Demo',
        sessionIds: ['remote~host-a~one', 'remote~host-a~two', 'remote~host-a~three'],
      }],
    }, [{ deviceId: 'host-a', name: 'DESKTOP-A' }])
    expect(rows.map(row => row.workspaceKey)).toEqual([
      'remote~host-a~ws', 'remote~host-a~ws', 'remote~host-a~ws',
    ])
    expect(groupFederatedSessionRows(rows)).toHaveLength(1)
  })

  it('keeps remote Ungrouped Sessions out of a project that shares their cwd', () => {
    const grouped = 'remote~host-a~grouped'
    const orphan = 'remote~host-a~orphan'
    const sessions = {
      phase: 'ready',
      ids: [grouped, orphan],
      byId: {
        [grouped]: { id: grouped, title: 'Grouped', updatedAt: 20, cwd: 'D:\\Work\\Demo' },
        [orphan]: { id: orphan, title: 'Ungrouped', updatedAt: 10, cwd: 'D:\\Work\\Demo' },
      },
    }
    const rows = selectFederatedSessionRows(sessions, {
      items: [{
        workspaceId: 'remote~host-a~ws', title: 'DESKTOP-A · Demo', path: 'D:\\Work\\Demo',
        sourceSessionIds: [grouped],
        // This is the accounting membership after orphans are filed under an
        // existing remote Workspace for the native sidebar.
        sessionIds: [grouped, orphan],
      }],
    }, [{ deviceId: 'host-a', name: 'DESKTOP-A' }])
    expect(rows.map(row => ({
      sessionId: row.sessionId,
      workspaceKey: row.workspaceKey,
      workspaceTitle: row.workspaceTitle,
      ungrouped: row.ungrouped === true,
    }))).toEqual([
      { sessionId: grouped, workspaceKey: 'remote~host-a~ws', workspaceTitle: 'Demo', ungrouped: false },
      { sessionId: orphan, workspaceKey: 'ungrouped:host-a', workspaceTitle: '', ungrouped: true },
    ])
  })

  it('allows cwd matching only for a virtual backend source without membership yet', () => {
    const hostId = 'host-a#virtual#codex#ws'
    const sessionId = `remote~${encodeURIComponent(hostId)}~new`
    const rows = selectFederatedSessionRows({
      phase: 'ready', ids: [sessionId],
      byId: { [sessionId]: { id: sessionId, title: 'New', updatedAt: 10, cwd: 'D:\\Work\\Demo' } },
    }, {
      items: [{
        workspaceId: `remote~${encodeURIComponent(hostId)}~ws`, title: 'DESKTOP-A · Demo',
        path: 'D:\\Work\\Demo', sessionIds: [], sourceSessionIds: [],
      }],
    }, [{ deviceId: hostId, name: 'DESKTOP-A', virtual: true }])
    expect(rows.map(row => ({ workspaceKey: row.workspaceKey, ungrouped: row.ungrouped === true })))
      .toEqual([{ workspaceKey: `remote~${encodeURIComponent(hostId)}~ws`, ungrouped: false }])
  })

  it('never lets cwd fallback cross Host boundaries for the same path', () => {
    const hostA = 'host-a#virtual#codex#ws'
    const hostB = 'host-b#virtual#codex#ws'
    const sessionB = `remote~${encodeURIComponent(hostB)}~new`
    const workspaceB = `remote~${encodeURIComponent(hostB)}~ws`
    const rows = selectFederatedSessionRows({
      phase: 'ready', ids: [sessionB],
      byId: { [sessionB]: { id: sessionB, title: 'New', updatedAt: 10, cwd: '/home/me/project' } },
    }, {
      items: [
        { workspaceId: workspaceB, title: 'DESKTOP-B · Project', path: '/home/me/project', sessionIds: [], sourceSessionIds: [] },
        { workspaceId: `remote~${encodeURIComponent(hostA)}~ws`, title: 'DESKTOP-A · Project', path: '/home/me/project', sessionIds: [], sourceSessionIds: [] },
      ],
    }, [
      { deviceId: hostA, name: 'DESKTOP-A', virtual: true },
      { deviceId: hostB, name: 'DESKTOP-B', virtual: true },
    ])
    expect(rows).toEqual([expect.objectContaining({ workspaceKey: workspaceB, workspaceTitle: 'Project' })])
  })
})
