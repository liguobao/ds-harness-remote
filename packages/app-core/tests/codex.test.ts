import { runScenarios, scenarioName } from '../../../scripts/test-scenarios.mjs'
import { describe, expect, it, vi } from 'vitest'
import { createCodexTimelineState, reduceCodexTimelineFrame, type CodexRemoteClient } from '@ds-harness-remote/client-core'
import type { ChatItem } from '../src/types'
import {
  codexItemsToChat,
  codexSession,
  updateCodexSession,
  codexPermissionPresetFromResponse,
  loadCodexCatalog,
  mergeCodexLive,
  normalizeCachedCodexItems,
  readCodexHistoryPage,
} from '../src/services/codex'
import { mergeCodexTitle } from '../src/state/codex-session-state'
import { codexChildSessions } from '../src/services/codex-subagents'
import { isCodexImageView, processSegments } from '../src/screens/chat-process'
import { foldHistory } from '../src/state/event-reducer'
import { mergeHistoryAndLive } from '../src/state/message-helpers'

describe('Android CodeX Remote projection', () => {
  it('retains Codex titles through sparse reads and status frames while accepting live renames', () => {
    const timeline = createCodexTimelineState({ id: 'thread', name: 'Old', preview: 'Old preview' })!
    const empty = codexSession(createCodexTimelineState({ id: 'thread' })!.session)
    const initial = mergeCodexTitle(empty, undefined, '  First\n prompt ')
    expect(initial).toMatchObject({ blank: false, projections: { values: { summary: 'First prompt' } } })
    const opened = mergeCodexTitle(empty, initial)
    expect(opened).toEqual(initial)
    expect(mergeCodexTitle({ ...empty, sessionId: 'codex:other' }, initial).blank).toBe(true)
    const refreshed = mergeCodexTitle({ ...empty, title: 'New' }, opened)
    const status = updateCodexSession(refreshed, { ...timeline.session, status: 'running' }, timeline.session)
    expect(status).toMatchObject({ title: 'New', running: true, projections: { values: { summary: 'First prompt' } } })
    const renamed = reduceCodexTimelineFrame(timeline, {
      method: 'thread/name/updated', params: { threadId: 'thread', threadName: 'Renamed' },
    })
    expect(updateCodexSession(status, renamed.session, timeline.session).title).toBe('Renamed')
  })

  it('keeps image reads on their tool across live delivery and history replay without losing generated images', async () => {
    const path = 'preview.png'
    const savedPath = 'output.png'
    const text = '![preview](preview.png)'
    const timeline = [
      { id: 'read', type: 'imageView', path },
      { id: 'create', type: 'imageGeneration', savedPath },
      { id: 'reply', type: 'agentMessage', text },
    ].reduce((state, item) => reduceCodexTimelineFrame(state, {
      method: 'item/completed', params: { turnId: 'turn', item },
    }), createCodexTimelineState({ id: 'thread' })!)
    const live = codexItemsToChat(timeline.items)
    const history = foldHistory([
      { event: { type: 'tool/call', seq: 1, time: 1, data: {
        callId: 'read', name: 'codex.image', arguments: JSON.stringify({ path }),
      } } },
      { event: { type: 'tool/result', seq: 2, time: 2, data: {
        callId: 'read', message: { content: [{ type: 'image', workspacePath: path }] },
      } } },
      { event: { type: 'tool/call', seq: 3, time: 3, data: {
        callId: 'create', name: 'codex.image', arguments: JSON.stringify({ transparentBackground: false }),
      } } },
      { event: { type: 'tool/result', seq: 4, time: 4, data: {
        callId: 'create', message: { content: [{ type: 'image', workspacePath: savedPath }] },
      } } },
      { event: { type: 'assistant/message', seq: 5, time: 5, data: {
        message: { id: 'reply', content: [{ type: 'text', text }] },
      } } },
    ], 'codex:thread')
    await runScenarios([
      { name: 'live', rows: live },
      { name: 'history', rows: history },
      { name: 'replayed', rows: mergeCodexLive(history, live) },
    ].map(({ name, rows }) => ({ name, run: () => {
      expect(rows.filter(row => row.kind === 'tool' && isCodexImageView(row)))
        .toMatchObject([{ id: 'read', images: [{ uri: path }] }])
      expect(processSegments(rows).at(-1)).toMatchObject({
        kind: 'response', item: { text, images: [{ uri: savedPath }] },
      })
    } })))
  })

  it('removes only mirrored imageView attachments from the projected reply and leaves history intact', () => {
    const viewed = { type: 'image', attachment: { attachmentId: 'viewed' } }
    const original = { type: 'image', attachment: { attachmentId: 'original' } }
    const history = foldHistory([
      { event: { type: 'tool/call', seq: 1, time: 1, data: {
        callId: 'read', name: 'codex.image', arguments: JSON.stringify({ path: 'input.png' }),
      } } },
      { event: { type: 'tool/result', seq: 2, time: 2, data: {
        callId: 'read', message: { content: [{ type: 'tool-result', content: [viewed] }] },
      } } },
      { event: { type: 'assistant/message', seq: 3, time: 3, data: {
        message: { id: 'reply', content: [original, viewed] },
      } } },
    ], 'codex:thread')
    expect(processSegments(history).at(-1)).toMatchObject({ item: { images: [original.attachment] } })
    expect(history.at(-1)).toMatchObject({ images: [original.attachment, viewed.attachment] })
  })

  it('merges V2 child lifecycle events across live tool completion, replay and paginated history', async () => {
    const parent = codexSession(createCodexTimelineState({ id: 'parent' })!.session)
    const activity = { type: 'subAgentActivity', agentThreadId: 'child', agentPath: '/root/review' }
    const start = { ...activity, id: 'spawn', kind: 'started' }
    const live = (item: Record<string, unknown>) => codexItemsToChat(reduceCodexTimelineFrame(
      createCodexTimelineState({ id: 'parent' })!,
      { method: 'item/completed', params: { threadId: 'parent', turnId: 't', item } },
    ).items)
    const history = foldHistory([
      { event: { type: 'tool/call', seq: 1, time: 100, data: {
        callId: 'spawn', name: 'codex.subagent', arguments: JSON.stringify(start),
      } } },
      { event: { type: 'tool/result', seq: 2, time: 200, data: { callId: 'spawn' } } },
    ], parent.sessionId)
    const expected = { backend: 'codex', sessionId: 'codex:child', parentSessionId: parent.sessionId, title: 'review' }
    expect(codexChildSessions(parent, history)).toMatchObject([{ ...expected, running: true }])
    expect(codexChildSessions(parent, live(start))).toMatchObject([{ ...expected, running: true }])
    const end = live({ ...activity, id: 'end', kind: 'completed' })
    expect(codexChildSessions(parent, mergeCodexLive(end, live(start)))).toMatchObject([{ ...expected, running: false }])
    let rows = mergeCodexLive(history, end)
    rows = mergeCodexLive(rows, live(start))
    expect(codexChildSessions(parent, rows)).toMatchObject([{ ...expected, running: false }])
    rows = mergeCodexLive(rows, live({ ...activity, id: 'followup', kind: { type: 'interacted' } }))
    expect(codexChildSessions(parent, rows)).toMatchObject([{ ...expected, running: true }])
    rows = mergeCodexLive(rows, live({ ...activity, id: 'stop', kind: 'interrupted' }))
    expect(codexChildSessions(parent, mergeHistoryAndLive(history, rows))).toMatchObject([
      { ...expected, running: false, codexSubagent: { kind: 'interrupted' } },
    ])

    await runScenarios([
      { name: 'legacy', item: { ...start, type: 'collabAgentToolCall' } },
      { name: 'wrong level', item: { ...start, agentPath: '/root/sibling/review' } },
      { name: 'self', item: { ...start, agentThreadId: 'parent' } },
      { name: 'invalid', item: { ...start, agentPath: '/root/../private' } },
      { name: 'unknown state', item: { ...start, kind: 'other' } },
    ].map(({ name, item }) => ({ name, run: () => {
      expect(codexChildSessions(parent, live(item))).toEqual([])
    } })))
    expect(codexChildSessions({ ...parent, sessionId: 'codex:other' }, history)).toEqual([])
  })

  it('replaces optimistic local user rows with live echoes without duplicates', async () => {
    const optimistic = (id: string, text: string): ChatItem => ({
      kind: 'message', id, sessionId: 's1', role: 'user', text, createdAt: 1,
    })
    const echo = (id: string, text: string): ChatItem => ({
      kind: 'message', id, sessionId: 's1', role: 'user', text, createdAt: 2,
    })
    await runScenarios([
      {
        name: 'a live echo replaces its matching optimistic row',
        run: () => {
          const merged = mergeCodexLive([optimistic('local:rpc-1', 'hello')], [echo('native-1', 'hello')])
          expect(merged).toEqual([echo('native-1', 'hello')])
        },
      },
      {
        name: 'queued identical-text sends each get replaced exactly once',
        run: () => {
          const merged = mergeCodexLive(
            [optimistic('local:rpc-1', 'go'), optimistic('local:rpc-2', 'go')],
            [echo('native-1', 'go'), echo('native-2', 'go')],
          )
          expect(merged.map(item => item.id)).toEqual(['native-1', 'native-2'])
        },
      },
    ])
  })

  it('merges an image prompt and reply across history refresh and live replay by Codex item ID', () => {
    const threadId = 'thread-1'
    const turnId = 'turn-1'
    const sessionId = `codex:${threadId}`
    const imageUrl = 'data:image/png;base64,iVBORw0KGgo='
    const input = { id: 'user-1', type: 'userMessage', content: [{ type: 'text', text: 'hello' }, { type: 'image', url: imageUrl }] }
    const reply = { id: 'agent-1', type: 'agentMessage', text: 'hi' }
    const command = { id: 'tool-1', type: 'commandExecution', command: 'pwd', status: 'completed' }
    const timeline = [input, command, reply].reduce((state, item) =>
      reduceCodexTimelineFrame(state, { method: 'item/completed', params: { turnId, item } }),
    createCodexTimelineState({ id: threadId })!)
    const live = codexItemsToChat(timeline.items)

    const history = foldHistory([
      { event: { type: 'user/message', seq: 1, time: 1000, data: {
        id: input.id, source: { kind: 'user' },
        content: [input.content[0], { type: 'image', url: imageUrl, attachmentId: 'image-1' }],
      } } },
      { event: { type: 'tool/call', seq: 2, time: 1001, data: { turn: 1, step: 1, callId: command.id, name: command.command } } },
      { event: { type: 'tool/result', seq: 3, time: 1002, data: { turn: 1, step: 1, callId: command.id } } },
      { event: { type: 'assistant/message', seq: 4, time: 1003, data: { turn: 1, step: 1, codexTurnId: turnId, message: {
        id: reply.id, content: [{ type: 'text', text: reply.text }],
      } } } },
    ], sessionId)

    const legacy = live.map(item => ({ ...item, id: `${sessionId}:${turnId}:${item.id}` }))
    for (const merged of [
      mergeHistoryAndLive(history, live),
      mergeCodexLive(history, live),
      normalizeCachedCodexItems([...history, ...legacy]),
    ]) {
      expect(merged.map(item => item.id)).toEqual([input.id, command.id, reply.id])
      expect(merged[0]).toMatchObject({ nativeSeq: 1, images: [{ uri: imageUrl, attachmentId: 'image-1' }] })
      expect(merged[2]).toMatchObject({ nativeSeq: 4, codexTurnId: turnId, text: reply.text })
    }

    const replyTail = reduceCodexTimelineFrame(createCodexTimelineState({ id: threadId })!, {
      method: 'item/agentMessage/delta', params: { turnId, itemId: reply.id, delta: ' partial tail' },
    })
    expect(mergeCodexLive(history, codexItemsToChat(replyTail.items))[2]).toBe(history[2])

    const pending: ChatItem = {
      kind: 'message', id: 'local:later-send', sessionId, createdAt: 1100, role: 'user', text: 'hello',
    }
    const replayed = mergeCodexLive([...history, pending], live)
    expect(replayed.at(-1)).toBe(pending)
    const later = { ...live[0]!, id: 'user-2' }
    expect(mergeCodexLive(replayed, [later]).map(item => item.id)).toEqual([input.id, command.id, reply.id, 'user-2'])
  })

  it('prefers project/list workspaces and keeps unprojected Threads hidden', async () => {
    const request = vi.fn(async (method: string) => {
      if (method === 'project/list') return {
        data: [{ id: 'project-1', name: 'Project', roots: [{ path: '/workspace/project' }], position: 0 }],
        nextCursor: null,
      }
      if (method === 'thread/list') return {
        data: [
          { id: 'thread-1', projectId: 'project-1', cwd: '/workspace/project', updatedAt: 20 },
          { id: 'thread-2', cwd: '/workspace/project/subdir', updatedAt: 10 },
          { id: 'hidden-thread', cwd: '/workspace/other', updatedAt: 30 },
        ],
        nextCursor: null,
      }
      throw new Error(`unexpected ${method}`)
    })

    const catalog = await loadCodexCatalog({ request } as unknown as CodexRemoteClient)

    expect(catalog.workspaces).toMatchObject([{
      workspaceId: 'codex:project:project-1',
      backend: 'codex',
      sessionIds: ['codex:thread-1', 'codex:thread-2'],
    }])
    expect(catalog.sessions.map(session => session.sessionId)).toEqual(['codex:thread-1', 'codex:thread-2'])
  })

  it('derives exact cwd workspaces for unavailable and empty project listings', async () => {
    const rows = ['empty', 'unsupported'] as const
    await runScenarios(
      rows.map((row, index) => {
        const projectListMode = row
        return {
          name: scenarioName('derives exact thread cwd workspaces when project/list is %s', row, index),
          run: async () => {
            const request = vi.fn(async (method: string) => {
              if (method === 'project/list') {
                if (projectListMode === 'unsupported') {
                  throw Object.assign(new Error('The requested Codex method is not available over Remote.'), {
                    code: 'METHOD_NOT_ALLOWED',
                  })
                }
                return { data: [], nextCursor: null }
              }
              if (method === 'thread/list')
                return {
                  data: [
                    { id: 'thread-1', cwd: '/workspace/project', updatedAt: 20 },
                    { id: 'thread-2', cwd: '/workspace/other', updatedAt: 10 },
                    { id: 'hidden-thread', updatedAt: 30 },
                  ],
                  nextCursor: null,
                }
              throw new Error(`unexpected ${method}`)
            })

            const catalog = await loadCodexCatalog({ request } as unknown as CodexRemoteClient)

            expect(catalog.workspaces).toEqual([
              expect.objectContaining({ path: '/workspace/project', sessionIds: ['codex:thread-1'] }),
              expect.objectContaining({ path: '/workspace/other', sessionIds: ['codex:thread-2'] }),
            ])
            expect(catalog.sessions.map((session) => session.sessionId)).toEqual([
              'codex:thread-1',
              'codex:thread-2',
            ])
          },
        }
      }),
    )
  })

  it('deduplicates native thread snapshots across pages before workspace projection', async () => {
    const thread = (id: string, updatedAt: number, cwd = '/workspace/current') => ({
      id, name: 'Same title', cwd, createdAt: 1, updatedAt, status: { type: 'idle' },
    })
    const newest = thread('repeated', 30)
    const pages = [
      {data: [thread('repeated', 10, '/workspace/stale'), thread('repeated', 20), thread('different-id', 5), thread('archived', 1)], nextCursor: 'second'},
      {data: [newest, thread('repeated', 15), {...thread('archived', 40), archived: true}], nextCursor: null},
    ]
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'project/list') return {data: [], nextCursor: null}
      if (method === 'thread/list') return pages[params?.cursor === 'second' ? 1 : 0]
      throw new Error(`unexpected ${method}`)
    })
    const client = {request} as unknown as CodexRemoteClient
    const catalog = await loadCodexCatalog(client)
    expect(catalog.sessions.map(s => s.sessionId)).toEqual(['codex:repeated', 'codex:different-id'])
    expect(catalog.sessions[0]).toMatchObject({title: 'Same title', cwd: '/workspace/current', updatedAt: 30_000})
    expect(catalog.workspaces.filter(w => w.sessionIds.length)).toMatchObject([
      {path: '/workspace/current', sessionIds: ['codex:repeated', 'codex:different-id']},
    ])
    expect(catalog.workspaces.some(w => w.path === '/workspace/stale')).toBe(false)
    expect(await loadCodexCatalog(client)).toEqual(catalog)
  })

  it('lists all providers across filtered pages without publishing a cyclic catalog', async () => {
    const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'project/list') return { data: [{ id: 'p', name: 'P', roots: [{ path: '/project' }] }] }
      expect(method).toBe('thread/list')
      expect(params).toMatchObject({ modelProviders: [], archived: false })
      const page = Number(params.cursor ?? 0)
      const stateDb = params.useStateDbOnly === true
      const sourceKinds = params.sourceKinds
      const fullLineage = Array.isArray(sourceKinds)
        && ['cli', 'vscode', 'exec', 'appServer', 'unknown'].every(kind => sourceKinds.includes(kind))
      const complete = stateDb && fullLineage
      return page < 32 ? { data: [], nextCursor: String(page + 1) }
        : { data: complete ? [{ id: 'other-provider', name: 'Earlier chat', cwd: '/project' }] : [] }
    })
    const client = { request } as unknown as CodexRemoteClient
    expect((await loadCodexCatalog(client)).workspaces[0]?.sessionIds).toEqual(['codex:other-provider'])
    request.mockImplementation(async method => method === 'project/list'
      ? { data: [] } : { data: [], nextCursor: 'stuck' })
    await expect(loadCodexCatalog(client)).rejects.toThrow()
  })

  it('retries the first thread page without state-db paging when the App Server rejects it', async () => {
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'project/list') return { data: [] }
      if (method !== 'thread/list') throw new Error(`unexpected ${method}`)
      if (params?.useStateDbOnly === true) {
        throw Object.assign(new Error('rejected'), { code: 'CODEX_UPSTREAM_ERROR' })
      }
      return params?.cursor === 'next'
        ? { data: [{ id: 'second', cwd: '/workspace/project', updatedAt: 20 }], nextCursor: null }
        : { data: [{ id: 'first', cwd: '/workspace/project', updatedAt: 10 }], nextCursor: 'next' }
    })
    const catalog = await loadCodexCatalog({ request } as unknown as CodexRemoteClient)
    expect(catalog.sessions.map(session => session.sessionId)).toEqual(['codex:second', 'codex:first'])
    const threadCalls = request.mock.calls.filter(([method]) => method === 'thread/list')
    expect(threadCalls.filter(([, params]) => params?.useStateDbOnly === true)).toHaveLength(1)
    expect(threadCalls.filter(([, params]) => params?.cursor !== undefined)
      .every(([, params]) => params?.useStateDbOnly === undefined)).toBe(true)
  })

  it('degrades past a rejected sourceKinds default and keeps both fallbacks for later pages', async () => {
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'project/list') return { data: [] }
      if (method !== 'thread/list') throw new Error(`unexpected ${method}`)
      if (params?.sourceKinds !== undefined) {
        throw Object.assign(new Error('rejected'), { code: 'CODEX_UPSTREAM_ERROR' })
      }
      return params?.cursor === 'next'
        ? { data: [{ id: 'second', cwd: '/workspace/project', updatedAt: 20 }], nextCursor: null }
        : { data: [{ id: 'first', cwd: '/workspace/project', updatedAt: 10 }], nextCursor: 'next' }
    })
    const catalog = await loadCodexCatalog({ request } as unknown as CodexRemoteClient)
    expect(catalog.sessions.map(session => session.sessionId)).toEqual(['codex:second', 'codex:first'])
    const threadParams = request.mock.calls
      .filter(([method]) => method === 'thread/list')
      .map(([, params]) => [params?.useStateDbOnly === true, params?.sourceKinds !== undefined])
    expect(threadParams).toEqual([[true, true], [false, true], [false, false], [false, false]])
  })

  it('does not retry a later thread page after state-db paging was accepted', async () => {
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'project/list') return { data: [] }
      if (params?.cursor !== undefined) {
        throw Object.assign(new Error('rejected'), { code: 'CODEX_UPSTREAM_ERROR' })
      }
      return { data: [], nextCursor: 'next' }
    })
    await expect(loadCodexCatalog({ request } as unknown as CodexRemoteClient))
      .rejects.toMatchObject({ code: 'CODEX_UPSTREAM_ERROR' })
    expect(request.mock.calls.filter(([method]) => method === 'thread/list')).toHaveLength(2)
  })

  it('accepts restoration hints only for explicitly unknown Codex permissions', async () => {
    const base = { header: { id: 'codex:thread' }, records: [], hasMore: false }
    const hint = 'danger-full-access'
    const request = vi.fn().mockResolvedValueOnce({ ...base, permissionPreset: null, lastConfirmedPermissionPreset: hint })
      .mockResolvedValueOnce({ ...base, permissionPreset: 'workspace-write', lastConfirmedPermissionPreset: hint })
      .mockResolvedValueOnce({ ...base, lastConfirmedPermissionPreset: hint })
      .mockResolvedValueOnce({ ...base, permissionPreset: null, lastConfirmedPermissionPreset: 'unknown' })
    const read = () => readCodexHistoryPage({ request } as unknown as CodexRemoteClient, 'thread')
    const page = await read()
    expect(page.permissionPreset).toBeUndefined()
    expect(page.lastConfirmedPermissionPreset).toBe(hint)
    const confirmed = await read()
    expect(confirmed.permissionPreset).toBe('workspace-write')
    expect(confirmed.lastConfirmedPermissionPreset).toBeUndefined()
    expect((await read()).lastConfirmedPermissionPreset).toBeUndefined()
    expect((await read()).lastConfirmedPermissionPreset).toBeUndefined()
    expect(request.mock.calls.every(([method]) => method === 'dsh/sessionHistory')).toBe(true)
  })

  it('allows an empty filtered Codex page only with an advancing boundary', async () => {
    const result = { header: { id: 'codex:thread' }, records: [], hasMore: true }
    const request = vi.fn().mockResolvedValueOnce({ ...result, compactOldestSeq: 0 })
      .mockResolvedValueOnce({ ...result, compactOldestSeq: 4 }).mockResolvedValueOnce(result)
    const client = { request } as unknown as CodexRemoteClient
    await expect(readCodexHistoryPage(client, 'thread', 4)).resolves.toEqual({ events: [], hasMore: true, compactOldestSeq: 0 })
    await expect(readCodexHistoryPage(client, 'thread', 4)).rejects.toThrow()
    await expect(readCodexHistoryPage(client, 'thread', 4)).rejects.toThrow()
  })

  it('accepts only the bounded native History page shape', async () => {
    const client = {
      request: vi.fn(async () => ({
        header: { id: 'codex:thread-1' },
        records: [{
          type: 'event',
          event: { type: 'assistant/message', seq: 4, time: 10, data: { message: { id: 'a1' } } },
        }],
        hasMore: true,
        activeTurnId: 'turn-1',
      })),
    } as unknown as CodexRemoteClient

    await expect(readCodexHistoryPage(client, 'thread-1', 5, 20)).resolves.toMatchObject({
      hasMore: true,
      activeTurnId: 'turn-1',
      events: [{ event: { type: 'assistant/message', seq: 4 } }],
    })
    expect(client.request).toHaveBeenCalledWith('dsh/sessionHistory', {
      threadId: 'thread-1', beforeSeq: 5, maxMessages: 20,
    })
  })

  it('derives the mobile permission preset from App Server settings', () => {
    expect(codexPermissionPresetFromResponse({
      approvalPolicy: 'never',
      sandbox: { type: 'dangerFullAccess' },
    })).toBe('danger-full-access')
    expect(codexPermissionPresetFromResponse({
      threadSettings: {
        approvalPolicy: 'on-request',
        sandboxPolicy: { type: 'workspaceWrite', writableRoots: ['/workspace/project'], networkAccess: false },
      },
    })).toBe('workspace-write')
    expect(codexPermissionPresetFromResponse({
      approvalPolicy: 'never',
      sandbox: { type: 'workspaceWrite', writableRoots: ['/workspace/project'], networkAccess: false },
    })).toBeUndefined()
  })
})
