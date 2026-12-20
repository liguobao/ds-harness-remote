import { describe, expect, it } from 'vitest'
import { ACP_METHOD_ALLOWLIST, parseAcpCall } from '../src/acp/method-policy.js'
import { RpcError } from '../src/safe-error.js'

describe('ACP method policy', () => {
  it('exposes a fixed allowlist including initialize', () => {
    expect(ACP_METHOD_ALLOWLIST).toEqual([
      'dsh/sessionArchive',
      'dsh/toolCall',
      'dsh/sessionModels',
      'dsh/selectModel',
      'dsh/sessionModes',
      'dsh/sessionCommands',
      'dsh/selectPermission',
      'dsh/workspaceCreate',
      'dsh/workspaceRename',
      'dsh/workspaceDelete',
      'dsh/workspaceReorder',
      'dsh/sessionRename',
      'dsh/sessionPin',
      'dsh/sessionUnpin',
      'initialize',
      'session/new',
      'session/load',
      'session/fork',
      'session/set_mode',
      'session/prompt',
      'session/cancel',
      'dsh/directoryList',
      'dsh/workspaceList',
      'dsh/sessionList',
      'dsh/sessionStatus',
      'dsh/sessionHistory',
    ])
  })

  it('accepts text-only prompts, mode/workspace RPCs, custom backends, and rejects unknown methods', () => {
    expect(parseAcpCall('initialize', { protocolVersion: 1, backend: 'antigravity' })).toMatchObject({ method: 'initialize' })
    expect(parseAcpCall('session/new', { cwd: '/tmp/project', backend: 'antigravity' })).toMatchObject({ method: 'session/new' })
    expect(parseAcpCall('session/load', { sessionId: 'sess_1', backend: 'custom-agent' })).toMatchObject({ method: 'session/load' })
    expect(parseAcpCall('session/fork', { sessionId: 'sess_1', backend: 'claude' })).toMatchObject({ method: 'session/fork' })
    expect(parseAcpCall('session/set_mode', { sessionId: 'sess_1', backend: 'antigravity', modeId: 'plan' })).toMatchObject({ method: 'session/set_mode' })
    expect(parseAcpCall('dsh/workspaceCreate', { backend: 'custom-agent', path: '/tmp/project', title: 'Custom' })).toMatchObject({ method: 'dsh/workspaceCreate' })
    expect(parseAcpCall('dsh/sessionPin', { backend: 'antigravity', sessionId: 'sess_1' })).toMatchObject({ method: 'dsh/sessionPin' })
    expect(parseAcpCall('session/prompt', {
      sessionId: 'sess_1',
      prompt: [{ type: 'text', text: 'hello' }],
    })).toMatchObject({ method: 'session/prompt' })
    expect(parseAcpCall('session/prompt', {
      sessionId: 'sess_1',
      prompt: [{ type: 'text', text: 'hello' }],
      _meta: {},
    })).toMatchObject({ method: 'session/prompt', params: { _meta: {} } })
    expect(parseAcpCall('session/prompt', {
      sessionId: 'sess_1',
      prompt: [{ type: 'text', text: 'hello' }],
      _meta: { 'openandroidintelligence/clientRequestId': 'req-123' },
    })).toMatchObject({
      method: 'session/prompt',
      params: { _meta: { 'openandroidintelligence/clientRequestId': 'req-123' } },
    })
    for (const badMeta of [
      { 'openandroidintelligence/clientRequestId': '' },
      { 'openandroidintelligence/clientRequestId': '   ' },
      { 'openandroidintelligence/clientRequestId': 'x'.repeat(129) },
      { 'openandroidintelligence/clientRequestId': 'line1\nline2' },
      { 'openandroidintelligence/clientRequestId': 123 },
      { unknownKey: 'value' },
    ]) {
      expect(() => parseAcpCall('session/prompt', {
        sessionId: 'sess_1',
        prompt: [{ type: 'text', text: 'hello' }],
        _meta: badMeta,
      })).toThrow(RpcError)
    }

    expect(() => parseAcpCall('process/exec', {})).toThrow(RpcError)
    for (const method of ['toString', 'constructor', '__proto__', 'dsh/setMode']) {
      expect(() => parseAcpCall(method, {})).toThrow(RpcError)
    }
    expect(() => parseAcpCall('session/prompt', {
      sessionId: 'sess_1',
      prompt: [{ type: 'image', data: 'aaaa' }],
    })).toThrow(RpcError)
    expect(() => parseAcpCall('session/new', {
      cwd: '/tmp/project',
      mcpServers: [{ name: 'blocked' }],
    })).toThrow(RpcError)
    expect(parseAcpCall('dsh/sessionHistory', {
      sessionId: 'sess_1',
      backend: 'antigravity',
      beforeSeq: 120,
      maxMessages: 60,
    })).toMatchObject({ method: 'dsh/sessionHistory', params: { sessionId: 'sess_1', backend: 'antigravity', beforeSeq: 120, maxMessages: 60 } })
    for (const invalid of [{ beforeSeq: -1 }, { beforeSeq: 1.5 }, { maxMessages: 0 }, { maxMessages: 201 }, { maxMessages: 1.5 }]) {
      expect(() => parseAcpCall('dsh/sessionHistory', { sessionId: 'sess_1', ...invalid })).toThrow(RpcError)
    }
  })
})
