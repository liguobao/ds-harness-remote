import { describe, expect, it, vi } from 'vitest'
import type { AgentAcpClient } from '@ds-harness-remote/client-core'
import { loadAcpBackendCatalog, mergeAcpBackendCatalog, readAcpBackendHistory } from '../src/services/acp-backends'
import { applyCursorFrame, createAcpSession, createAcpWorkspace, foldAcpHistory, opencodeImageLimits } from '../src/services/cursor'

describe('OpenCode catalog and recovery', () => {
  it('rediscovers Host sessions and preserves an empty local session and running state during reconnect', async () => {
    const call = vi.fn(async (method: string, _params: any) => method === 'dsh/workspaceList'
      ? [{ path: '/host/project', title: 'OpenCode Project' }]
      : { items: [{ conversationId: 'opc-conv-1', title: 'Saved opencode conversation', updatedAt: 456 }] })
    const client = { call } as unknown as AgentAcpClient
    const catalog = await loadAcpBackendCatalog('opencode', client)
    expect(call).toHaveBeenCalledWith('dsh/sessionList', { backend: 'opencode', path: '/host/project', limit: 100, prewarm: false })
    const blank = createAcpSession({ backend: 'opencode', acpSessionId: 'new-blank', cwd: '/host/project' })
    const running = { ...catalog.sessions[0]!, title: 'Old title', running: true }
    const workspace = { ...createAcpWorkspace('opencode', '/host/project'), sessionIds: [blank.sessionId, running.sessionId] }
    const stale = { ...createAcpSession({ backend: 'opencode', acpSessionId: 'archived', cwd: '/host/project' }), blank: false }
    workspace.sessionIds.push(stale.sessionId)
    const merged = mergeAcpBackendCatalog('opencode', catalog, [workspace], [blank, running, stale])
    expect(merged.sessions.some(item => item.sessionId === stale.sessionId)).toBe(false)
    expect(merged.workspaces[0]?.sessionIds).toEqual(['opencode:opc-conv-1', 'opencode:new-blank'])
    expect(merged.sessions.find(item => item.nativeId === 'opc-conv-1')).toMatchObject({ title: 'Saved opencode conversation', running: true, updatedAt: 456, backend: 'opencode' })
    expect(merged.sessions.find(item => item.nativeId === 'new-blank')).toMatchObject({ blank: true, backend: 'opencode' })
  })

  it('keeps an older pinned session across paged refresh and prewarms only once', async () => {
    const items = Array.from({ length: 101 }, (_, i) => ({ conversationId: String(i), title: String(i) }))
    const call = vi.fn(async (method: string, params: { offset: number; limit: number }) => {
      if (method === 'dsh/workspaceList') return [{ path: '/project' }]
      const end = params.offset + params.limit
      return { items: items.slice(params.offset, end), hasMore: end < items.length, pinnedSessionIds: ['100'] }
    })
    const client = { call, supportsSessionListPagination: () => true } as unknown as AgentAcpClient
    const catalog = await loadAcpBackendCatalog('opencode', client, [], '/project')
    expect(call.mock.calls.slice(1).map(([, params]) => params)).toEqual([
      { backend: 'opencode', path: '/project', limit: 100, offset: 0, prewarm: true },
      { backend: 'opencode', path: '/project', limit: 100, offset: 100, prewarm: false },
    ])
    const old = createAcpSession({ backend: 'opencode', acpSessionId: '100', cwd: '/project', title: 'old' })
    const merged = mergeAcpBackendCatalog('opencode', catalog, [], [old])
    expect(merged.sessions).toHaveLength(101)
    expect(merged.workspaces[0]?.sessionIds).toEqual(items.map(row => `opencode:${row.conversationId}`))
    expect(merged.pinnedSessionIds).toEqual([old.sessionId])
    expect(merged.sessions.find(item => item.sessionId === old.sessionId)?.title).toBe('100')
  })

  it('rejects an incomplete refresh when a continuation repeats or fails', async () => {
    const page = { items: [{ conversationId: 'one' }], hasMore: true }
    const call = vi.fn().mockResolvedValueOnce([{ path: '/project' }]).mockResolvedValueOnce(page)
      .mockResolvedValueOnce(page)
    const client = { call, supportsSessionListPagination: () => true } as unknown as AgentAcpClient
    await expect(loadAcpBackendCatalog('opencode', client)).rejects.toThrow('Incomplete')
    expect(call).toHaveBeenCalledTimes(3)
    call.mockResolvedValueOnce([{ path: '/project' }]).mockResolvedValueOnce(page)
      .mockRejectedValueOnce(Object.assign(new Error('directory disappeared'), { code: 'CURSOR_PATH_NOT_ALLOWED' }))
    await expect(loadAcpBackendCatalog('opencode', client)).rejects.toThrow('directory disappeared')
  })

  it('loads history through bounded transfer and restores messages', async () => {
    const transferCall = vi.fn(async () => ({ events: [{ event: { type: 'user/message', time: 100, seq: 0, data: {
      id: 'opc-msg-1', source: { kind: 'user' }, content: [{ type: 'text', text: 'Hello OpenCode' }],
    } } }] }))
    const events = await readAcpBackendHistory('opencode', { transferCall } as unknown as AgentAcpClient, 'opc-conv-1')
    expect(transferCall).toHaveBeenCalledWith('dsh/sessionHistory', { backend: 'opencode', sessionId: 'opc-conv-1' })
    const user = foldAcpHistory(events, 'opencode:opc-conv-1')[0]
    expect(user).toMatchObject({ role: 'user', text: 'Hello OpenCode' })
  })

  it('propagates failed history reads instead of reporting an empty conversation', async () => {
    await expect(readAcpBackendHistory('opencode', { transferCall: vi.fn(async () => { throw new Error('opencode offline') }) } as unknown as AgentAcpClient, 'opc-conv-1')).rejects.toThrow('opencode offline')
  })

  it('matches OpenCode tool start and completion by callId and preserves its input', () => {
    const frame = (update: Record<string, unknown>) => ({ streamId: 's', frame: { method: 'session/update', params: { sessionId: 'opc', update } } })
    let items = applyCursorFrame([], 'opencode:opc', frame({ sessionUpdate: 'tool_call', callId: '10', name: 'bash', parameters: { command: 'ls -la' } }))
    items = applyCursorFrame(items, 'opencode:opc', frame({ sessionUpdate: 'tool_call_update', callId: '10', output: 'total 0' }))
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ toolName: 'bash', state: 'finished', arguments: '{\n  "command": "ls -la"\n}', resultDetail: { text: 'total 0' } })
  })

  it('retains a newly completed OpenCode session marked pendingCatalog until Host catalog persists it', () => {
    const workspace = { ...createAcpWorkspace('opencode', '/host/project'), sessionIds: ['opencode:fresh-1'] }
    const pendingSession = {
      ...createAcpSession({ backend: 'opencode', acpSessionId: 'fresh-1', cwd: '/host/project', title: 'First prompt' }),
      blank: false,
      running: false,
      projections: { values: { backend: 'opencode', pendingCatalog: true } },
    }
    const emptyCatalog = { workspaces: [createAcpWorkspace('opencode', '/host/project')], sessions: [] }
    const kept = mergeAcpBackendCatalog('opencode', emptyCatalog, [workspace], [pendingSession])
    expect(kept.sessions.map(s => s.sessionId)).toEqual(['opencode:fresh-1'])
    expect(kept.workspaces[0]?.sessionIds).toEqual(['opencode:fresh-1'])

    // Once Host catalog reports it, pendingCatalog is cleared and archived sessions still prune normally.
    const persistedCatalog = {
      workspaces: [{ ...createAcpWorkspace('opencode', '/host/project'), sessionIds: ['opencode:fresh-1'] }],
      sessions: [createAcpSession({ backend: 'opencode', acpSessionId: 'fresh-1', cwd: '/host/project', title: 'First prompt' })],
    }
    const reconciled = mergeAcpBackendCatalog('opencode', persistedCatalog, kept.workspaces, kept.sessions)
    expect(reconciled.sessions[0]?.projections?.values?.pendingCatalog).toBeUndefined()
  })
})

it('requires a positive OpenCode image capability and discards stale backend capabilities', async () => {
  const initialize = vi.fn().mockResolvedValueOnce({ backend: 'opencode', capabilities: { promptTypes: ['text', 'image'] } })
    .mockResolvedValueOnce({ backend: 'other', capabilities: { promptTypes: ['image'] } })
    .mockResolvedValueOnce({ backend: 'opencode', capabilities: { promptTypes: ['text'] } })
    .mockRejectedValueOnce(new Error('offline'))
  const read = () => opencodeImageLimits({ initialize } as unknown as AgentAcpClient, new AbortController().signal)
  expect(await read()).toMatchObject({ maxMessageImageBytes: 8 * 1024 * 1024 })
  expect(await read()).toBeUndefined()
  expect(await read()).toBeUndefined()
  expect(await read()).toBeUndefined()
})

it('does not promote a known blank or overwrite an existing title with a native placeholder', () => {
  const session = (id: string, title?: string) => createAcpSession({ backend: 'opencode', acpSessionId: id, title })
  const placeholder = 'New session - 2026-01-01T00:00:00.000Z'
  const merged = mergeAcpBackendCatalog('opencode', {
    sessions: ['empty', 'saved', 'unknown'].map(id => session(id, placeholder)), workspaces: [],
  }, [], [session('empty'), session('saved', 'Saved')])
  expect(merged.sessions.map(row => [row.title, row.blank])).toEqual([[undefined, true], ['Saved', false], [placeholder, false]])
})

it('settles unmatched OpenCode replay without inventing a terminal state', () => {
  const events = [
    { event: { type: 'assistant/message', data: { turn: 1, acpMessageId: 'native', message: { id: 'm', role: 'assistant', content: [{ type: 'text', text: 'partial' }] } } } },
    { event: { type: 'turn/end', data: { turn: 1 } } },
  ]
  const rows = foldAcpHistory(events, 'opencode:s')
  expect(rows).toHaveLength(1)
  expect(rows[0]?.turnEnd).toBeUndefined()
  const row = rows[0]!
  if (row.kind !== 'message') throw new Error('Expected an assistant message')
  const cached = { ...row, turnEnd: { reason: 'stopped' as const, time: 1 } }
  const stale = [...events.slice(0, 1), { event: { type: 'turn/end', time: 1, data: { turn: 1, reason: 'completed' } } }]
  expect(foldAcpHistory(stale, 'opencode:s', [cached])[0]?.turnEnd).toEqual(cached.turnEnd)
  const replay = events.slice(0, 1)
  expect(foldAcpHistory(replay, 'opencode:s', [cached])[0]?.turnEnd).toEqual(cached.turnEnd)
  expect(foldAcpHistory(replay, 'opencode:s', [{ ...cached, acpMessageId: 'other' }])[0]?.turnEnd).toBeUndefined()
  expect(foldAcpHistory(replay, 'opencode:other', [cached])[0]?.turnEnd).toBeUndefined()
})
