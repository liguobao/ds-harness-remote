import { describe, expect, it, vi } from 'vitest'
import type { AgentAcpClient } from '@ds-harness-remote/client-core'
import { loadAcpBackendCatalog, mergeAcpBackendCatalog, readAcpBackendHistory } from '../src/services/acp-backends'
import { applyCursorFrame, createAcpSession, createAcpWorkspace, foldAcpHistory, mergeAcpHistoryAndLive } from '../src/services/cursor'

describe('AGY catalog and recovery', () => {
  it('rediscovers Host sessions and preserves an empty local session and running state during reconnect', async () => {
    const call = vi.fn(async (method: string, _params: any) => method === 'dsh/workspaceList'
      ? [{ path: '/host/project', title: 'Project' }]
      : { items: [{ conversationId: 'durable', title: 'Saved title', updatedAt: 123 }] })
    const client = { call } as unknown as AgentAcpClient
    const catalog = await loadAcpBackendCatalog('antigravity', client)
    expect(call).toHaveBeenCalledWith('dsh/sessionList', { backend: 'antigravity', path: '/host/project', limit: 100, prewarm: false })
    const blank = createAcpSession({ backend: 'antigravity', acpSessionId: 'new', cwd: '/host/project' })
    const running = { ...catalog.sessions[0]!, title: 'Old title', running: true }
    const workspace = { ...createAcpWorkspace('antigravity', '/host/project'), sessionIds: [blank.sessionId, running.sessionId] }
    const merged = mergeAcpBackendCatalog('antigravity', catalog, [workspace], [blank, running])
    expect(merged.workspaces[0]?.sessionIds).toEqual(['antigravity:durable', 'antigravity:new'])
    expect(merged.sessions.find(item => item.nativeId === 'durable')).toMatchObject({ title: 'Saved title', running: true, updatedAt: 123 })
    expect(merged.sessions.find(item => item.nativeId === 'new')).toMatchObject({ blank: true })
  })

  it('loads history through bounded transfer and restores image bytes without exposing cache markers', async () => {
    const transferCall = vi.fn(async () => ({ events: [{ event: { type: 'user/message', time: 100, seq: 0, data: {
      id: 'image-user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Read this' },
        { type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' }],
    } } }] }))
    const events = await readAcpBackendHistory('antigravity', { transferCall } as unknown as AgentAcpClient, 'durable')
    expect(transferCall).toHaveBeenCalledWith('dsh/sessionHistory', { backend: 'antigravity', sessionId: 'durable' }, undefined)
    const user = foldAcpHistory(events, 'antigravity:durable')[0]
    expect(user).toMatchObject({ role: 'user', images: [{ uri: 'data:image/png;base64,aGVsbG8=' }] })
  })

  it('provides default permission projection on newly created AGY sessions', () => {
    const session = createAcpSession({ backend: 'antigravity', acpSessionId: 'perm-1', cwd: '/host/project' })
    expect(session.projections?.values?.permissions).toMatchObject({
      currentValue: 'workspace-write',
      options: [
        { value: 'workspace-write' },
        { value: 'danger-full-access' },
      ],
    })
  })

  it('propagates failed history reads instead of reporting an empty conversation', async () => {
    await expect(readAcpBackendHistory('antigravity', { transferCall: vi.fn(async () => { throw new Error('offline') }) } as unknown as AgentAcpClient, 'durable')).rejects.toThrow('offline')
  })

  it('matches AGY tool start and completion by callId and preserves its input', () => {
    const frame = (update: Record<string, unknown>) => ({ streamId: 's', frame: { method: 'session/update', params: { sessionId: 'agy', update } } })
    let items = applyCursorFrame([], 'antigravity:agy', frame({ sessionUpdate: 'tool_call', callId: '3', name: 'view_file', parameters: { path: '/host/file' } }))
    items = applyCursorFrame(items, 'antigravity:agy', frame({ sessionUpdate: 'tool_call_update', callId: '3', output: 'file content' }))
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ toolName: 'view_file', state: 'finished', arguments: '{\n  "path": "/host/file"\n}', resultDetail: { text: 'file content' } })
  })

  it('preserves and merges acpMessageId across live chunks and folded history', () => {
    const frame = (update: Record<string, unknown>) => ({ streamId: 's', frame: { method: 'session/update', params: { sessionId: 'agy', update } } })
    let live = applyCursorFrame([], 'antigravity:agy', frame({
      sessionUpdate: 'agent_thought_chunk',
      messageId: 'step-7',
      content: { type: 'text', text: 'think ' },
    }))
    live = applyCursorFrame(live, 'antigravity:agy', frame({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'answer' },
    }))
    expect(live[0]).toMatchObject({ role: 'assistant', acpMessageId: 'step-7', text: 'answer', reasoning: 'think ' })

    const history = foldAcpHistory([{
      event: {
        type: 'assistant/message',
        seq: 1,
        time: 0,
        data: {
          turn: 1,
          step: 1,
          acpMessageId: 'step-7',
          message: { id: 'antigravity-history:agy:1', role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
        },
      },
    }], 'antigravity:agy')
    expect(history[0]).toMatchObject({ acpMessageId: 'step-7' })

    const merged = mergeAcpHistoryAndLive(
      [
        { kind: 'message', id: 'u-h1', sessionId: 'antigravity:agy', role: 'user', text: 'hello', createdAt: 0 },
        { kind: 'message', id: 'h1', sessionId: 'antigravity:agy', role: 'assistant', text: 'answer', acpMessageId: 'step-7', createdAt: 1 },
      ],
      [
        { kind: 'message', id: 'u-l1', sessionId: 'antigravity:agy', role: 'user', text: 'hello', createdAt: 1 },
        { kind: 'message', id: 'l1', sessionId: 'antigravity:agy', role: 'assistant', text: 'answer', createdAt: 2 },
      ],
    )
    expect(merged[1]).toMatchObject({ id: 'l1', acpMessageId: 'step-7' })
  })

  it('formats multi-hunk edit diffs and autoReview escalation notice in approval cards', () => {
    const items = applyCursorFrame([], 'antigravity:agy', {
      streamId: 's',
      frame: {
        method: 'session/request_permission',
        params: {
          sessionId: 'agy',
          requestHandle: 'req-diff-1',
          _meta: { antigravity: { autoReview: { status: 'escalated', reason: 'Touches auth file' } } },
          toolCall: {
            title: 'edit_file',
            rawInput: { path: 'src/a.ts' },
            content: [
              { type: 'diff', path: 'src/a.ts', oldText: 'const a = 1', newText: 'const a = 2' },
              { type: 'diff', path: 'src/b.ts', oldText: 'old', newText: 'new' },
            ],
          },
        },
      },
    })
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      kind: 'approval',
      approvalId: 'req-diff-1',
      toolName: 'edit_file',
    })
    const reason = items[0]?.kind === 'approval' ? items[0].reason : ''
    expect(reason).toContain('escalated')
    expect(reason).toContain('Touches auth file')
    expect(reason).toContain('File: src/a.ts')
    expect(reason).toContain('File: src/b.ts')
    expect(reason).toContain('--- before\nconst a = 1\n+++ after\nconst a = 2')

    const fallbackItems = applyCursorFrame([], 'antigravity:agy', {
      streamId: 's',
      frame: {
        method: 'session/request_permission',
        params: {
          sessionId: 'agy',
          requestHandle: 'req-diff-2',
          _meta: { antigravity: { autoReview: { status: '   ', decision: 'escalated', reason: '   ', trigger: 'network' } } },
          toolCall: { title: 'run' },
        },
      },
    })
    const fallbackReason = fallbackItems[0]?.kind === 'approval' ? fallbackItems[0].reason : ''
    expect(fallbackReason).toContain('escalated')
    expect(fallbackReason).toContain('network')

    const invalidLive = applyCursorFrame([], 'antigravity:agy', {
      streamId: 's',
      frame: {
        method: 'session/update',
        params: {
          sessionId: 'agy',
          update: { sessionUpdate: 'agent_message_chunk', messageId: 'bad\nid', content: { type: 'text', text: 'hi' } },
        },
      },
    })
    expect(invalidLive[0]?.kind === 'message' ? invalidLive[0].acpMessageId : 'unexpected').toBeUndefined()
  })
})
