import { describe, expect, it, vi } from 'vitest'
import type { AgentAcpClient } from '@ds-harness-remote/client-core'
import { loadAcpBackendCatalog, mergeAcpBackendCatalog, readAcpBackendHistory } from '../src/services/acp-backends'
import { selectAcpModel } from '../src/services/acp-models'
import { AcpSessionTools } from '../src/services/session-tools'
import { applyCursorFrame, foldAcpHistory, createAcpSession, createAcpWorkspace } from '../src/services/cursor'
import type { ChatItem } from '../src/types'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'

describe('PI ACP client isolation and recovery', () => {
  it('uses independent PI catalog authority and keeps only PI memory across rediscovery', async () => {
    const call = vi.fn(async (method: string) => method === 'dsh/workspaceList'
      ? [{ path: '/host/project', title: 'Project' }, { path: 'relative/unsafe' }]
      : { items: [{ conversationId: 'durable', title: 'Saved title', updatedAt: 123 }] })
    const catalog = await loadAcpBackendCatalog('pi', { call } as unknown as AgentAcpClient, [createAcpWorkspace('antigravity', '/other/backend')])
    expect(call).toHaveBeenCalledWith('dsh/workspaceList', { backend: 'pi' })
    expect(call).toHaveBeenCalledWith('dsh/sessionList', { backend: 'pi', path: '/host/project', limit: 100, prewarm: false })
    expect(call).toHaveBeenCalledTimes(2)
    expect(catalog.workspaces[0]?.workspaceId).toBe('pi:cwd:%2Fhost%2Fproject')
    const blank = createAcpSession({ backend: 'pi', acpSessionId: 'new', cwd: '/host/project' })
    const running = { ...catalog.sessions[0]!, title: 'Old title', running: true }
    const workspace = { ...createAcpWorkspace('pi', '/host/project'), sessionIds: [blank.sessionId, running.sessionId] }
    const merged = mergeAcpBackendCatalog('pi', catalog, [workspace, createAcpWorkspace('antigravity', '/other/backend')], [blank, running, createAcpSession({ backend: 'antigravity', acpSessionId: 'durable' })])
    expect(merged.workspaces).toHaveLength(1)
    expect(merged.workspaces[0]?.sessionIds).toEqual(['pi:durable', 'pi:new'])
    expect(merged.sessions).toHaveLength(2)
    expect(merged.sessions.find(item => item.nativeId === 'durable')).toMatchObject({ backend: 'pi', title: 'Saved title', running: true, updatedAt: 123 })
    expect(merged.sessions.find(item => item.nativeId === 'new')).toMatchObject({ blank: true })
  })

  it('keeps live usage projections across a catalog refresh', async () => {
    const catalog = {
      workspaces: [{ ...createAcpWorkspace('pi', '/host/project'), sessionIds: ['pi:durable'] }],
      sessions: [createAcpSession({ backend: 'pi', acpSessionId: 'durable', cwd: '/host/project', title: 'Saved title' })],
    }
    const live = {
      ...catalog.sessions[0]!,
      projections: {
        values: {
          contextPressure: { used: 14625, size: 1048576, ratio: 14625 / 1048576 },
          tokenUsage: { uncachedInputTokens: 100, outputTokens: 20 },
        },
      },
    }
    const merged = mergeAcpBackendCatalog('pi', catalog, [], [live])
    const row = merged.sessions.find(item => item.nativeId === 'durable')
    expect(row?.projections?.values?.contextPressure).toEqual({ used: 14625, size: 1048576, ratio: 14625 / 1048576 })
    expect(row?.projections?.values?.tokenUsage).toEqual({ uncachedInputTokens: 100, outputTokens: 20 })
    expect(row?.title).toBe('Saved title')
  })

  it('loads bounded PI history and propagates transport failure rather than inventing empty recovery', async () => {
    const transferCall = vi.fn().mockResolvedValueOnce({ events: [{ event: { type: 'user/message' } }] }).mockRejectedValueOnce(new Error('offline'))
    const client = { transferCall } as unknown as AgentAcpClient
    expect(await readAcpBackendHistory('pi', client, 'durable')).toHaveLength(1)
    expect(transferCall).toHaveBeenCalledWith('dsh/sessionHistory', { backend: 'pi', sessionId: 'durable' })
    await expect(readAcpBackendHistory('pi', client, 'durable')).rejects.toThrow('offline')
  })

  it('restores Host native tool results through PI history without duplicate activity or lost failures', async () => {
    await runScenarios([false, true].map(isError => ({
      name: isError ? 'failed tool recovery' : 'successful tool recovery',
      run: async () => {
        const events = [
          { event: { type: 'tool/call', seq: 0, time: 0, data: { callId: 'bash-1', name: 'bash', arguments: '{}' } } },
          { event: { type: 'tool/result', seq: 1, time: 0, data: { message: {
            role: 'user', source: { kind: 'tool', callId: 'bash-1' }, content: [
              { type: 'tool-result', toolCallId: 'bash-1', content: [{ type: 'text', text: 'terminal output' }], ...(isError ? { isError: true } : {}) },
            ],
          } } } },
        ]
        const client = { transferCall: vi.fn(async () => ({ events })) } as unknown as AgentAcpClient
        const restored = foldAcpHistory(await readAcpBackendHistory('pi', client, 'durable'), 'pi:durable')
        expect(restored).toHaveLength(1)
        expect(restored[0]).toMatchObject({ kind: 'tool', id: 'bash-1', sessionId: 'pi:durable', toolName: 'bash',
          state: isError ? 'failed' : 'finished', resultDetail: { text: 'terminal output' } })
        const refolded = foldAcpHistory(await readAcpBackendHistory('pi', client, 'durable'), 'pi:durable')
        // Upstream has no timestamps; Android may assign a fresh display time.
        expect(refolded.map(({ createdAt: _createdAt, ...item }) => item)).toEqual(restored.map(({ createdAt: _createdAt, ...item }) => item))
      },
    })))
  })

  it('keeps the command visible for live PI bash calls that carry no rawInput and hides terminal handles', () => {
    const sessionId = 'pi:native'
    const frame = (update: Record<string, unknown>) => ({ streamId: 's', frame: { method: 'session/update', params: { update } } })
    // Mirrors pi-acp 0.0.35 live bash: title is the command line, content is a terminal reference.
    let messages: ChatItem[] = applyCursorFrame([], sessionId, frame({ sessionUpdate: 'tool_call', toolCallId: 'bash-1', title: 'git status --short', kind: 'execute', status: 'pending',
      content: [{ type: 'terminal', terminalId: 'bash-1' }], _meta: { terminal_info: { terminal_id: 'bash-1', cwd: '/host/project' } } }))
    expect(messages[0]).toMatchObject({ kind: 'tool', toolName: 'git status --short', toolKey: 'bash', state: 'running',
      callDetail: { text: '$ git status --short', format: 'code' } })
    expect((messages[0] as { resultDetail?: unknown }).resultDetail).toBeUndefined()
    messages = applyCursorFrame(messages, sessionId, frame({ sessionUpdate: 'tool_call_update', toolCallId: 'bash-1', status: 'in_progress', _meta: { terminal_output: { data: ' M a.ts' } } }))
    messages = applyCursorFrame(messages, sessionId, frame({ sessionUpdate: 'tool_call_update', toolCallId: 'bash-1', status: 'completed', _meta: { terminal_exit: { exit_code: 0 } } }))
    expect(messages[0]).toMatchObject({ kind: 'tool', toolName: 'git status --short', toolKey: 'bash', state: 'finished',
      callDetail: { text: '$ git status --short', format: 'code' }, resultDetail: { text: ' M a.ts', format: 'code' } })
    // A non-execute call without rawInput, or a bare `bash` label, gets no invented command.
    messages = applyCursorFrame(messages, sessionId, frame({ sessionUpdate: 'tool_call', toolCallId: 'read-1', title: 'read', kind: 'read', status: 'pending' }))
    expect(messages[1]).toMatchObject({ kind: 'tool', toolName: 'read' })
    expect(messages[1]).not.toHaveProperty('callDetail')
    messages = applyCursorFrame(messages, sessionId, frame({ sessionUpdate: 'tool_call', toolCallId: 'bash-2', title: 'bash', kind: 'execute', status: 'in_progress' }))
    expect(messages[2]).toMatchObject({ kind: 'tool', toolName: 'bash', toolKey: 'bash' })
    expect(messages[2]).not.toHaveProperty('callDetail')
  })

  it('still decodes rawOutput and output when content is an empty array', () => {
    const sessionId = 'claude:native'
    const frame = (update: Record<string, unknown>) => ({ streamId: 's', frame: { method: 'session/update', params: { update } } })
    const rawOutput = applyCursorFrame([], sessionId, frame({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', content: [], rawOutput: { content: [{ type: 'text', text: 'from rawOutput' }] } }))
    expect(rawOutput[0]).toMatchObject({ resultDetail: { text: 'from rawOutput' } })
    const output = applyCursorFrame([], sessionId, frame({ sessionUpdate: 'tool_call_update', toolCallId: 'c2', status: 'completed', content: [], output: 'plain output' }))
    expect(output[0]).toMatchObject({ resultDetail: { text: 'plain output' } })
  })

  it('folds replayed calls without fabricated {} and keeps a backend tool key apart from the title', () => {
    const events = [
      { event: { type: 'tool/call', seq: 0, time: 0, data: { turn: 1, step: 1, callId: 'write-1', name: 'write', arguments: '' } } },
      { event: { type: 'tool/result', seq: 1, time: 0, data: { turn: 1, step: 1, message: { role: 'user', source: { kind: 'tool', callId: 'write-1' },
        content: [{ type: 'tool-result', toolCallId: 'write-1', content: [{ type: 'text', text: 'Successfully wrote a.ts' }] }] } } } },
      { event: { type: 'tool/call', seq: 2, time: 0, data: { turn: 1, step: 1, callId: 'read-1', name: 'Reading a.ts', toolName: 'read', arguments: JSON.stringify({ path: 'a.ts' }) } } },
      { event: { type: 'tool/result', seq: 3, time: 0, data: { turn: 1, step: 1, message: { role: 'user', source: { kind: 'tool', callId: 'read-1' },
        content: [{ type: 'tool-result', toolCallId: 'read-1', content: [{ type: 'text', text: 'body' }] }] } } } },
    ]
    const items = foldAcpHistory(events, 'pi:durable')
    expect(items[0]).toMatchObject({ kind: 'tool', id: 'write-1', toolName: 'write', toolKey: 'write', resultDetail: { text: 'Successfully wrote a.ts' } })
    expect(items[0]).not.toHaveProperty('arguments')
    expect(items[0]).not.toHaveProperty('callDetail')
    expect(items[1]).toMatchObject({ kind: 'tool', id: 'read-1', toolName: 'Reading a.ts', toolKey: 'read', arguments: JSON.stringify({ path: 'a.ts' }),
      callDetail: { text: JSON.stringify({ path: 'a.ts' }, null, 2), format: 'code' } })
  })

  it('keeps ACP permission handles and bounded terminal deltas across tool updates', async () => {
    await runScenarios(['pi', 'cursor', 'antigravity'].flatMap(backend => [0, 2].map(exitCode => ({ name: `${backend}: exit ${exitCode}`, run: () => {
      const sessionId = `${backend}:native`
      const frame = (update: Record<string, unknown>) => ({ streamId: 's', frame: { method: 'session/update', params: { update } } })
      let messages: ChatItem[] = applyCursorFrame([], sessionId, { streamId: 's', frame: {
        method: 'session/request_permission', params: { requestHandle: 'opaque', toolCall: {
          title: 'Execute command', rawInput: { method: 'confirm', message: 'Run bash in /host/project?' },
        }, options: [{ optionId: 'once', kind: 'allow_once' }] },
      } })
      expect(messages[0]).toMatchObject({ kind: 'approval', approvalId: 'opaque', toolName: 'Execute command', reason: 'Run bash in /host/project?' })
      messages = applyCursorFrame(messages, sessionId, frame({ sessionUpdate: 'tool_call', toolCallId: 'bash', title: 'bash' }))
      for (const data of ['a'.repeat(16_001), 'tail']) {
        messages = applyCursorFrame(messages, sessionId, frame({ sessionUpdate: 'tool_call_update', toolCallId: 'bash', _meta: { terminal_output: { data } } }))
      }
      const tool = messages[1]
      expect(tool?.kind).toBe('tool')
      if (tool?.kind !== 'tool') throw new Error('Missing tool')
      expect(tool.state).toBe('running')
      expect(tool.resultDetail?.text).toBe(`${'a'.repeat(15_996)}tail`)
      messages = applyCursorFrame(messages, sessionId, frame({ sessionUpdate: 'tool_call_update', toolCallId: 'bash', _meta: { terminal_exit: { exit_code: exitCode } } }))
      expect(messages[1]).toMatchObject({ state: exitCode === 0 ? 'finished' : 'failed' })
      messages = applyCursorFrame(messages, sessionId, frame({ sessionUpdate: 'tool_call_update', toolCallId: 'bash', status: 'completed' }))
      // A later generic completion must not erase terminal failure or output.
      expect(messages[1]).toMatchObject({ state: exitCode === 0 ? 'finished' : 'failed', resultDetail: { text: tool.resultDetail?.text } })
    } }))))
  })

  it('uses PI-only file and terminal scope instead of Harness or another ACP backend', async () => {
    const workspaceToolCall = vi.fn(async () => ({}))
    const openStream = vi.fn(async () => ({ streamId: 'tools', close: async () => undefined }))
    const tools = new AcpSessionTools({ workspaceToolCall, openStream } as unknown as AgentAcpClient, 'pi')
    await tools.listFiles('pi:native', '.', undefined)
    expect(workspaceToolCall).toHaveBeenCalledWith('native', 'pi', 'workspaceFiles/list', { workspaceFileScopeId: 'pi:native', path: '.' }, undefined)
    await tools.createTerminal('pi:native', 'terminal', 80, 24)
    expect(workspaceToolCall).toHaveBeenCalledWith('native', 'pi', 'terminal/create', { agentId: 'pi:native', request: { id: 'terminal', cols: 80, rows: 24 } }, undefined)
    const signal = new AbortController().signal
    const stream = await tools.followTerminal('pi:native', 'terminal', 'attachment', signal)
    expect(openStream).toHaveBeenCalledWith('native', expect.any(Function), expect.any(Function), signal,
      { backend: 'pi', endpoint: 'terminal/follow', args: { sessionId: 'pi:native', id: 'terminal', attachmentId: 'attachment' } })
    await stream.close()
  })

  it('scopes model and thinking changes to PI and reads the authoritative selection after commit', async () => {
    const models = { current: { provider: 'pi', model: 'provider/model', reasoningEffort: 'high' }, routable: true,
      groups: [{ id: 'pi', name: 'PI', models: [{ id: 'provider/model', name: 'Model', reasoning: { defaultEffort: 'high', efforts: [{ id: 'high', name: 'High' }] } }] }] }
    const sessionModels = vi.fn(async () => models)
    const selectModel = vi.fn(async () => models.current)
    const client = { sessionModels, selectModel } as unknown as AgentAcpClient
    const result = await selectAcpModel(client, 'durable', 'pi', { provider: 'pi', model: 'provider/model', reasoningEffort: 'high' })
    expect(selectModel).toHaveBeenCalledWith('durable', 'pi', { provider: 'pi', model: 'provider/model', reasoningEffort: 'high' })
    expect(sessionModels).toHaveBeenCalledWith('durable', 'pi')
    expect(selectModel.mock.invocationCallOrder[0]).toBeLessThan(sessionModels.mock.invocationCallOrder[0]!)
    expect(result.current).toEqual(models.current)
    expect(result.groups[0]?.models[0]?.reasoning).toEqual(models.groups[0]!.models[0]!.reasoning)
    selectModel.mockClear()
    sessionModels.mockClear()
    await expect(selectAcpModel(client, 'durable', 'pi', { provider: 'codex', model: 'other' })).rejects.toThrow('Invalid ACP model provider')
    expect(selectModel).not.toHaveBeenCalled()
    selectModel.mockRejectedValueOnce(new Error('denied'))
    await expect(selectAcpModel(client, 'durable', 'pi', { provider: 'pi', model: 'provider/model' })).rejects.toThrow('denied')
    expect(selectModel).toHaveBeenCalledTimes(1)
    expect(sessionModels).not.toHaveBeenCalled()
  })
})
