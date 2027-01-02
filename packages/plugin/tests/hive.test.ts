import { describe, expect, it, vi } from 'vitest'
import { HarnessRemoteBridge } from '../src/harness-remote-bridge.js'
import { SafeLogger } from '../src/logging.js'
import { RpcError } from '../src/safe-error.js'
import { paginateCodexNativeHistory, projectCodexNativeHistory } from '../src/codex/virtual-history.js'
import { HiveFeeds } from '../src/hive/feed.js'
import { Room } from '../src/hive/room.js'
import { HiveHost } from '../src/hive/host.js'
import type { LocalTypertGateway } from '../src/typert-gateway-contract.js'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'

const envelope = (request: unknown) => ({ args: { request } })
const call = (request: unknown) => ({ endpoint: 'agentBackends/call', payload: envelope(request) })
const threadListParams = { useStateDbOnly: true, archived: false, limit: 100, modelProviders: [], sourceKinds: ['cli', 'vscode', 'exec', 'appServer', 'unknown'], sortKey: 'updated_at', sortDirection: 'desc' }
const watch = { streamId: 'watch', endpoint: 'agentBackends/watch', payload: envelope({ node: 'phone' }) }

function fixture(enabled = true, backends = ['claude']) {
  const gateway: LocalTypertGateway = {
    invoke: vi.fn(), dispatch: vi.fn(), open: vi.fn(), failure: vi.fn(), supportsCarrier: true,
  }
  const publish = vi.fn(async (_event: string, _data: unknown) => {})
  const codex = { call: vi.fn(), respond: vi.fn(), openStream: vi.fn(), closeStream: vi.fn() }
  const acp = {
    hasStreamFor: vi.fn(() => false), call: vi.fn(), callHive: vi.fn(), respond: vi.fn(), openStream: vi.fn(), closeStream: vi.fn(),
    backendVersions: vi.fn(async () => ({} as Record<string, string>)),
  }
  const hive = new HiveHost(codex, () => true, acp, () => backends)
  const bridge = new HarnessRemoteBridge(gateway, publish, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, enabled ? hive : undefined)
  return { hive, gateway, codex, acp, bridge, publish }
}

function acpModelCatalog(current: string, effort?: string) {
  return {
    current: { provider: 'opencode', model: current, ...(effort === undefined ? {} : { reasoningEffort: effort }) },
    routable: true,
    failures: [],
    groups: [{
      id: 'opencode',
      name: 'OpenCode',
      models: [
        { id: 'm1', name: 'Model One' },
        {
          id: 'm2',
          name: 'Model Two',
          ...(current === 'm2'
            ? { reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' } }
            : {}),
        },
      ],
    }],
  }
}

describe('DSH Go Hive', () => {
  it('rejects disabled endpoints, wrong carriers and non-owner operations before any dispatch', async () => {
    const off = fixture(false)
    const on = fixture()
    await expect(off.bridge.call(call({ op: 'list' }))).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    await expect(off.bridge.openStream(watch)).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    await expect(on.bridge.call(watch)).rejects.toThrow()
    await expect(on.bridge.openStream({ ...call({ op: 'list' }), streamId: 's' })).rejects.toThrow()
    await runScenarios([
      { name: 'persistent permission', request: { op: 'permission', key: 'x', requestId: 'a', decision: { kind: 'allow-always' } } },
      { name: 'guest permission override', request: { op: 'room-open', agents: ['claude', 'claude@guest'], text: 'x', modes: { 'claude@guest': 'bypassPermissions' } } },
      { name: 'full access guest', request: { op: 'room-open', agents: ['claude', 'codex@guest'], text: 'x', modes: { 'codex@guest': 'full-access' } } },
      { name: 'full access ACP', request: { op: 'open', backend: 'claude', mode: 'full-access', feed: true, target: { kind: 'create' } } },
      { name: 'operator command', request: { op: 'install', backend: 'codex' } },
      { name: 'invalid scan mode', request: { op: 'list', mode: 'auto' } },
      { name: 'invalid WSL flag', request: { op: 'list', wsl: 'false' } },
      { name: 'unknown scan field', request: { op: 'list', mode: 'fast', path: '/other' } },
      { name: 'unconfigured adapter', request: { op: 'open', backend: 'acp:unknown', feed: true, target: { kind: 'create' } } },
      { name: 'foreign node', request: { op: 'frames', node: 'other', frames: [['close', 1]] } },
    ].map(({ name, request }) => ({ name, run: async () => {
      expect(await on.bridge.call(call(request))).toMatchObject({ ok: true, value: { ok: false } })
    } })))
    expect(on.gateway.dispatch).not.toHaveBeenCalled()
    expect(on.gateway.open).not.toHaveBeenCalled()
    expect(on.codex.call).not.toHaveBeenCalled()
    expect(on.acp.call).not.toHaveBeenCalled()
    expect(on.acp.callHive).not.toHaveBeenCalled()
  })

  it('answers Go discovery hints from ready backends without probing the host', async () => {
    const { bridge, gateway, codex, acp } = fixture()
    await runScenarios([
      { name: 'initial scan', args: { mode: 'fast', lang: 'zh', refresh: true }, ids: ['codex', 'claude'] },
      { name: 'single backend', args: { only: ['codex'], wsl: false }, ids: ['codex'] },
      { name: 'full scan', args: { mode: 'full', only: ['claude', 'unknown'] }, ids: ['claude'] },
      { name: 'WSL only', args: { only: [], wsl: true }, ids: [] },
    ].map(({ name, args, ids }) => ({ name, run: async () => {
      expect(await bridge.call(call({ op: 'list', ...args }))).toMatchObject({
        ok: true, value: { ok: true, result: { backends: ids.map(id => ({ id, installed: true })), live: [] } },
      })
    } })))
    expect(gateway.invoke).not.toHaveBeenCalled()
    expect(codex.call).not.toHaveBeenCalled()
    expect(acp.call).not.toHaveBeenCalled()
    expect(acp.callHive).not.toHaveBeenCalled()
    await bridge.closeAll()
  })

  it('reports rejected sends without leaking values, arbitrary keys or operation names', async () => {
    const { hive, codex } = fixture()
    const logger = new SafeLogger({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() })
    const warn = vi.spyOn(logger, 'warn')
    const secret = 'sensitive-test-data'
    const open = { op: 'room-open', agents: ['codex'], text: secret }
    await runScenarios([
      { name: 'mode', request: { ...open, modes: { [secret]: secret } }, field: 'modes' },
      { name: 'extra key', request: { ...open, [secret]: secret }, field: 'request' },
      { name: 'members', request: { ...open, agents: Array(17).fill('codex') }, field: 'agents' },
      { name: 'length', request: { op: 'room-say', room: secret, text: secret.repeat(1000) }, field: 'text' },
      { name: 'unknown operation', request: { op: secret } },
    ].map(({ name, request, field }) => ({ name, run: async () => {
      warn.mockClear()
      const reply = await hive.call(envelope(request), logger)
      expect(reply).toMatchObject({ ok: false, error: { code: 'unsupported' } })
      if (field) expect(warn.mock.calls[0]?.[1]).toMatchObject({ operation: request.op, field })
      else expect(warn).not.toHaveBeenCalled()
      expect(JSON.stringify([reply, warn.mock.calls])).not.toContain(secret)
    } })))
    expect(codex.call).not.toHaveBeenCalled()
    hive.close()
  })

  it('asks for a workspace before creating a session and accepts an explicit selection once', async () => {
    const cwd = '/private/project'
    const roots = [{ path: cwd }, { path: '/other' }]
    await runScenarios([
      { name: 'multiple projects', backend: 'codex', page: { data: [{ roots }] } },
      { name: 'more projects', backend: 'codex', page: { data: [{ roots: roots.slice(0, 1) }], nextCursor: 'next' } },
      { name: 'no projects', backend: 'codex', page: { data: [] } },
      { name: 'multiple ACP roots', backend: 'claude', page: roots },
      { name: 'no ACP roots', backend: 'claude', page: [] },
    ].map(({ name, backend, page }) => ({ name, run: async () => {
      const { hive, codex, acp } = fixture()
      const logger = new SafeLogger({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() })
      const warn = vi.spyOn(logger, 'warn')
      const open = (path?: string) => hive.call(envelope({ op: 'open', backend, feed: true, target: { kind: 'create', cwd: path } }), logger)
      const peer = backend === 'codex' ? codex : acp
      peer.call.mockResolvedValueOnce(page)
      const reply = await open(backend === 'codex' ? undefined : '~')
      expect(reply).toMatchObject({ ok: false, error: { code: 'choose-workspace' } })
      expect(warn).toHaveBeenCalledOnce()
      expect(JSON.stringify([reply, warn.mock.calls])).not.toContain(cwd)
      expect(peer.call).toHaveBeenCalledOnce()
      expect(acp.callHive).not.toHaveBeenCalled()
      codex.call.mockResolvedValueOnce({ thread: { id: 't', cwd } })
      acp.callHive.mockResolvedValueOnce({ sessionId: 's' }).mockResolvedValueOnce({})
      expect((await open(cwd)).ok).toBe(true)
      const calls = [...codex.call.mock.calls, ...acp.callHive.mock.calls]
      expect(calls.filter(([req]) => req.method === 'thread/start' || req.method === 'session/new'))
        .toMatchObject([[{ params: { cwd } }]])
      hive.close()
    } })))
  })

  it('does not trust backend exception text as a workspace decision', async () => {
    const { hive, codex } = fixture()
    codex.call.mockRejectedValueOnce(new Error('choose-workspace'))
    const reply = await hive.call(envelope({ op: 'open', backend: 'codex', feed: true, target: { kind: 'create' } }))
    expect(reply).toMatchObject({ ok: false, error: { code: 'failed' } })
    hive.close()
  })

  it('omits the Codex directory filter when Go has not selected a workspace', async () => {
    await runScenarios([
      { name: 'home placeholder', target: { cwd: '~' } },
      { name: 'missing directory', target: {} },
    ].map(({ name, target }) => ({ name, run: async () => {
      const { bridge, codex } = fixture()
      const threads = [{ id: 'a', cwd: '/first' }, { id: 'b', cwd: '/second' }]
      codex.call.mockResolvedValueOnce({ data: threads })
      const response = await bridge.call(call({ op: 'sessions', backend: 'codex', ...target }))
      expect(codex.call.mock.calls).toStrictEqual([[{ method: 'thread/list', params: threadListParams }]])
      expect(response).toMatchObject({ ok: true, value: { ok: true, result: { sessions: threads } } })
      await bridge.closeAll()
    } })))
  })

  it('follows filtered Codex pages in the same workspace beyond 100 distinct threads', async () => {
    const { hive, codex } = fixture()
    const cwd = '/project'
    const data = Array.from({ length: 100 }, (_, i) => ({ id: String(i), cwd }))
    codex.call.mockResolvedValueOnce({ data: [], nextCursor: 'a' })
      .mockResolvedValueOnce({ data: data.slice(0, 2), nextCursor: 'b' })
      .mockResolvedValueOnce({ data: data.slice(1), nextCursor: 'c' })
      .mockResolvedValueOnce({ data: [{ id: 'extra', cwd }, { id: '0', cwd, updatedAt: 2 }] })
    const response = await hive.call(envelope({ op: 'sessions', backend: 'codex', cwd }))
    expect(response).toMatchObject({ result: { sessions: [
      { id: '0', cwd, updatedAt: 2000 }, ...data.slice(1), { id: 'extra', cwd },
    ] } })
    expect(codex.call.mock.calls).toEqual([{}, { cursor: 'a' }, { cursor: 'b' }, { cursor: 'c' }].map(page => [
      { method: 'thread/list', params: { ...threadListParams, cwd, ...page } },
    ]))
    hive.close()
  })

  it('offers archived previews only by Host opt-in and never resumes their drawer keys', async () => {
    const { hive, codex } = fixture()
    vi.stubEnv('DSH_REMOTE_CODEX_ARCHIVED_PREVIEWS', '1')
    try {
      codex.call.mockResolvedValueOnce({ data: [{ id: 'live', updatedAt: 1 }] })
        .mockResolvedValueOnce({ data: [{ id: 'old', updatedAt: 2 }, { id: 'live', updatedAt: 3 }] })
      const result = await hive.call(envelope({ op: 'sessions', backend: 'codex' }))
      expect(result).toMatchObject({ result: { sessions: [{ id: 'archived:old' }, { id: 'live' }] } })
      expect(codex.call.mock.calls.map(([call]) => call.params.archived)).toEqual([false, true])
      const target = { kind: 'resume', sessionId: 'archived:old' }
      expect((await hive.call(envelope({ op: 'open', backend: 'codex', target, feed: true }))).ok).toBe(false)
      expect(codex.call).toHaveBeenCalledTimes(2)
      await hive.call(envelope({ op: 'preview', backend: 'codex', sessionId: target.sessionId }))
      expect(codex.call).toHaveBeenLastCalledWith({ method: 'dsh/sessionHistory', params: { threadId: 'old', maxMessages: 100 } })
    } finally {
      vi.unstubAllEnvs()
      hive.close()
    }
  })

  it('falls back only on the first rejected state DB page, keeping cursors on one source', async () => {
    const { hive, codex } = fixture()
    const request = envelope({ op: 'sessions', backend: 'codex' })
    const error = new RpcError('CODEX_UPSTREAM_ERROR', 'no state db')
    codex.call.mockRejectedValueOnce(error)
      .mockResolvedValueOnce({ data: [], nextCursor: 'legacy' })
      .mockResolvedValueOnce({ data: [{ id: 'a', updatedAt: 1 }] })
    expect(await hive.call(request)).toMatchObject({ result: { sessions: [{ id: 'a' }] } })
    expect(codex.call.mock.calls.map(([call]) => call.params.useStateDbOnly)).toEqual([true, undefined, undefined])
    codex.call.mockResolvedValueOnce({ data: [], nextCursor: 'db' }).mockRejectedValueOnce(error)
    expect((await hive.call(request)).ok).toBe(false)
    expect(codex.call).toHaveBeenCalledTimes(5)
    hive.close()
  })

  it('reuses an existing chat at the direct limit without allocating or loading another stream', async () => {
    const { hive, codex } = fixture()
    const cwd = '/project'
    const open = (target: unknown) => hive.call(envelope({ op: 'open', backend: 'codex', feed: true, target }))
    for (let i = 0; i < 8; i++) {
      codex.call.mockResolvedValueOnce({ thread: { id: String(i), cwd } })
      expect((await open({ kind: 'create', cwd })).ok).toBe(true)
    }
    expect(await open({ kind: 'resume', sessionId: '0', cwd })).toMatchObject({ ok: true, result: { key: 'codex/0' } })
    expect((await open({ kind: 'resume', sessionId: '0', cwd: '/wrong' })).ok).toBe(false)
    expect((await open({ kind: 'resume', sessionId: 'new', cwd })).ok).toBe(false)
    expect((await open({ kind: 'create', cwd })).ok).toBe(false)
    expect(codex.call).toHaveBeenCalledTimes(8)
    expect(codex.openStream).toHaveBeenCalledTimes(8)
    hive.close()
  })

  it('returns milliseconds only in Go Codex session summaries without changing upstream threads', async () => {
    const { bridge, codex } = fixture()
    const cwd = '/project'
    const data = [1_780_000_001, 1_780_000_001_234, 0, undefined, 'bad', Infinity].map((updatedAt, i) =>
      Object.freeze({ id: String(i), cwd, preview: 'title', updatedAt }))
    codex.call.mockResolvedValueOnce({ data })
    const response = await bridge.call(call({ op: 'sessions', backend: 'codex', cwd }))
    expect(codex.call).toHaveBeenCalledWith({ method: 'thread/list', params: { ...threadListParams, cwd } })
    expect(response).toMatchObject({ ok: true, value: { ok: true, result: { sessions: [
      { id: '1', title: 'title', cwd, updatedAt: 1_780_000_001_234 },
      { id: '0', title: 'title', cwd, updatedAt: 1_780_000_001_000 }, { updatedAt: 0 },
      { updatedAt: undefined }, { updatedAt: undefined }, { updatedAt: undefined },
    ] } } })
    expect(data[0]!.updatedAt).toBe(1_780_000_001)
    await bridge.closeAll()
  })

  it('restores a Go Codex conversation after restart, then attaches without replaying any prompt', async () => {
    const { hive, codex } = fixture()
    const send = (request: unknown) => hive.call(envelope(request))
    const thread = { id: 'saved', cwd: '/project', turns: [{ id: 'one', status: 'completed', items: [
      { id: 'user', type: 'userMessage', content: [{ type: 'text', text: 'question' }] },
      { id: 'hidden', type: 'reasoning', summary: [{ type: 'summaryText', text: 'private' }] },
      { id: 'tool', type: 'commandExecution', command: 'private', aggregatedOutput: 'private' },
      { id: 'reply', type: 'agentMessage', text: 'answer' },
    ] }] }
    const page = paginateCodexNativeHistory(projectCodexNativeHistory(thread, 'codex:saved'), { maxMessages: 100 })
    const key = 'codex/saved'
    const attach = { op: 'attach', key, feed: true }
    const saved = { sessionId: thread.id, cwd: thread.cwd }
    const resume = { op: 'open', backend: 'codex', feed: true, target: { kind: 'resume', ...saved } }
    expect(await send(attach)).toMatchObject({ ok: false, error: { code: 'not-live' } })
    expect(codex.call).not.toHaveBeenCalled()
    codex.call.mockResolvedValueOnce(page).mockResolvedValueOnce(page).mockResolvedValueOnce({ thread })
    const preview = (await send({ op: 'preview', backend: 'codex', ...saved })).result as { events: unknown[] }
    expect(preview).toMatchObject({ hasEarlier: false, events: [
      { type: 'turn.start' }, { type: 'user.message', text: 'question' },
      { type: 'assistant.message', blocks: [{ type: 'text', text: 'answer' }] },
      { type: 'turn.end', reason: { kind: 'completed' } },
    ] })
    expect(JSON.stringify(preview)).not.toContain('private')
    expect(codex.openStream).not.toHaveBeenCalled()
    const opened = await send(resume)
    expect(opened).toMatchObject({ ok: true, result: { key, status: 'idle' } })
    expect(await send(attach)).toEqual(opened)
    expect(await send(resume)).toEqual(opened)
    const controller = new AbortController()
    const stream = hive.watch(envelope({ node: 'phone' }), controller.signal)[Symbol.asyncIterator]()
    await stream.next()
    await stream.next()
    const { feed } = opened.result as { feed: string }
    await send({ op: 'frames', node: 'phone', frames: [['open', 1, feed, {}]] })
    const { frames } = (await stream.next()).value as { frames: [string, number, [number, { type: string }][]][] }
    expect(frames[0]![2].map(([, row]) => row).filter(row => row.type !== 'host.state')).toEqual(preview.events)
    expect(codex.call.mock.calls.map(([req]) => req.method)).toEqual(['dsh/sessionHistory', 'dsh/sessionHistory', 'thread/resume'])
    expect(codex.openStream).toHaveBeenCalledOnce()
    expect(codex.respond).not.toHaveBeenCalled()
    controller.abort()
    await stream.return?.()
    hive.close()
  })

  it('keeps unavailable or mismatched Codex history from replacing a saved chat with an empty feed', async () => {
    const { hive, codex } = fixture()
    const saved = { sessionId: 'saved', cwd: '/project' }
    const page = { cursor: 1, nextTurn: 1, records: [], hasMore: false }
    codex.call.mockRejectedValueOnce(new Error('not allowed'))
      .mockResolvedValueOnce({ ...page, header: { id: 'codex:other', cwd: '/project' } })
      .mockResolvedValueOnce({ ...page, header: { id: 'codex:saved', cwd: '/other' } })
    expect((await hive.call(envelope({ op: 'preview', backend: 'codex', ...saved }))).ok).toBe(false)
    const resume = envelope({ op: 'open', backend: 'codex', feed: true, target: { kind: 'resume', ...saved } })
    expect((await hive.call(resume)).ok).toBe(false)
    expect((await hive.call(resume)).ok).toBe(false)
    expect(codex.call.mock.calls.every(([req]) => req.method === 'dsh/sessionHistory')).toBe(true)
    expect(codex.openStream).not.toHaveBeenCalled()
    hive.close()
  })

  it('blocks sends while a permission change is pending or unconfirmed', async () => {
    const { hive, codex } = fixture()
    const run = (request: unknown) => hive.call(envelope(request))
    const thread = { id: 't', cwd: '/project' }
    const open = { op: 'open', backend: 'codex', feed: true, target: { kind: 'create', cwd: thread.cwd } }
    codex.call.mockResolvedValueOnce({ thread }).mockResolvedValueOnce({ thread })
    expect(await run({ ...open, mode: 'full-access' })).toMatchObject({ ok: false })
    expect(codex.closeStream).toHaveBeenCalledOnce()
    codex.call.mockResolvedValueOnce({ thread })
    const { key } = (await run(open)).result as { key: string }
    const submit = { op: 'submit', key, input: { clientMessageId: 'one', text: 'sample' } }
    let finish!: (value: unknown) => void
    codex.call.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const pending = run({ op: 'mode', key, mode: 'full-access' })
    expect(await run(submit)).toMatchObject({ ok: false })
    finish({ thread: { id: 'other' }, sandbox: 'danger-full-access', approvalPolicy: 'never' })
    expect(await pending).toMatchObject({ ok: false })
    expect(await run(submit)).toMatchObject({ ok: false })
    expect(codex.call).toHaveBeenCalledTimes(4)
    codex.call.mockResolvedValueOnce({ thread, sandbox: 'workspace-write', approvalPolicy: 'on-request' })
    expect(await run({ op: 'mode', key, mode: 'auto' })).toMatchObject({ ok: true })
    codex.call.mockResolvedValueOnce({ turn: { id: 'turn' } })
    expect(await run(submit)).toMatchObject({ ok: true, result: { accepted: true } })
    hive.close()
  })

  it('requires Codex to confirm full access before any room prompt, without replaying the change', async () => {
    const { hive, codex } = fixture()
    codex.call.mockResolvedValueOnce({ thread: { id: 't', cwd: '/project' },
      sandbox: 'workspace-write', approvalPolicy: 'on-request' })
    const result = await hive.call(envelope({ op: 'room-open', agents: ['codex'], text: 'x', cwd: '/project',
      modes: { codex: 'full-access' } }))
    expect(result.ok).toBe(false)
    expect(codex.call.mock.calls).toEqual([[{ method: 'thread/start', params: {
      cwd: '/project', permissionPreset: 'danger-full-access',
    } }]])
    expect(codex.closeStream).toHaveBeenCalledOnce()
    hive.close()
  })

  it('restores Go ACP history as text and submits only new input to the selected backend', async () => {
    await runScenarios(['pi', 'antigravity', 'claude'].map(id => ({ name: id, run: async () => {
      const { acp, codex } = fixture()
      const host = new HiveHost(codex, () => true, acp, () => [id])
      const send = (request: unknown) => host.call(envelope(request))
      const backend = id === 'claude' ? id : 'acp:' + id
      const sessionId = 's'.repeat(256)
      const cwd = '/project'
      const key = backend + '/' + sessionId
      const updatedAt = 1794000000000
      const event = (seq: number, type: string, data: unknown) => ({ type: 'event', event: { type, seq, time: 0, data } })
      acp.call.mockImplementation(async ({ method }) => {
        if (method === 'dsh/sessionList') return { items: [
          { conversationId: sessionId, title: 'saved', cwd, updatedAt }, { conversationId: 'other', cwd: '/other' },
        ] }
        if (method === 'dsh/sessionHistory') return { running: false, hasMore: true, events: [
          event(10, 'turn/start', { turn: 4 }),
          event(11, 'user/message', { content: [{ type: 'text', text: 'question' }] }),
          event(12, 'tool/result', { text: 'hidden' }),
          event(13, 'assistant/message', { message: { content: [{ type: 'thinking', text: 'hidden' }, { type: 'text', text: 'reply' }] } }),
          event(14, 'turn/end', { reason: { kind: 'completed' } }),
        ] }
        if (method === 'session/load') return {}
        throw new Error('unexpected')
      })
      expect(await send({ op: 'list', only: [backend] })).toMatchObject({ result: { backends: [{ id: backend, resumable: true }] } })
      expect(await send({ op: 'sessions', backend, cwd })).toEqual({ ok: true, result: { sessions: [
        { id: sessionId, title: 'saved', cwd, updatedAt },
      ] } })
      const attach = { op: 'attach', key, feed: true }
      expect(await send(attach)).toMatchObject({ error: { code: 'not-live' } })
      const preview = await send({ op: 'preview', backend, sessionId, limit: 250 })
      expect(preview).toMatchObject({ result: { hasEarlier: true, events: [
        { type: 'turn.start', turn: 4 }, { type: 'user.message', text: 'question' },
        { type: 'assistant.message', blocks: [{ type: 'text', text: 'reply' }] }, { type: 'turn.end', seq: 15 },
      ] } })
      expect(JSON.stringify(preview)).not.toContain('hidden')
      expect(acp.call).toHaveBeenLastCalledWith({ method: 'dsh/sessionHistory', params: {
        backend: id, sessionId: id + ':' + sessionId, workspacePath: cwd, maxMessages: 200,
      } })
      expect(acp.openStream).not.toHaveBeenCalled()
      acp.callHive.mockResolvedValueOnce({})
        .mockImplementation(async ({ method }) => method === 'dsh/sessionModels' ? {} : {})
      const resume = { op: 'open', backend, feed: true, target: { kind: 'resume', sessionId, cwd } }
      const opened = await send(resume)
      expect(opened).toMatchObject({ ok: true, result: { key, status: 'idle', cwd } })
      expect(await send(attach)).toEqual(opened)
      expect(await send(resume)).toEqual(opened)
      expect(acp.call.mock.calls.filter(([r]) => r.method === 'session/load')).toEqual([
        [{ method: 'session/load', params: { backend: id, sessionId } }],
      ])
      expect(acp.openStream).toHaveBeenCalledOnce()
      expect(acp.callHive.mock.calls.map(([r]) => r.method)).toEqual(['dsh/sessionModes', 'dsh/sessionModels'])
      acp.callHive.mockResolvedValueOnce({ accepted: true })
      expect(await send({ op: 'submit', key, input: { clientMessageId: 'next', text: 'continue' } }))
        .toMatchObject({ result: { accepted: true } })
      expect(acp.callHive).toHaveBeenLastCalledWith({ method: 'session/prompt', params: {
        backend: id, sessionId, prompt: [{ type: 'text', text: 'continue' }],
      } })
      expect(acp.respond).not.toHaveBeenCalled()
      expect(codex.call).not.toHaveBeenCalled()
      host.close()
    } })))
  })

  it('never replaces or takes over unavailable ACP sessions', async () => {
    await runScenarios(['workspace', 'running', 'subscribed', 'invalid', 'mismatch', 'owned'].map(name => ({ name, run: async () => {
      const { hive, acp } = fixture()
      acp.hasStreamFor.mockReturnValue(name === 'subscribed')
      if (name === 'workspace') acp.call.mockRejectedValueOnce(new Error('workspace-mismatch'))
      else acp.call.mockResolvedValueOnce({ events: name === 'invalid' ? [{}] : [], running: name === 'running', hasMore: false })
      if (name === 'mismatch') acp.call.mockResolvedValueOnce({ sessionId: 'different' })
      if (name === 'owned') acp.call.mockRejectedValueOnce(new Error('owned'))
      const result = await hive.call(envelope({ op: 'open', backend: 'claude', feed: true,
        target: { kind: 'resume', cwd: '/project', sessionId: 'saved' } }))
      expect(result.ok).toBe(false)
      expect(acp.call).toHaveBeenNthCalledWith(1, { method: 'dsh/sessionHistory', params: {
        backend: 'claude', workspacePath: '/project', sessionId: 'claude:saved', maxMessages: 100,
      } })
      expect(acp.call).toHaveBeenCalledTimes(['mismatch', 'owned'].includes(name) ? 2 : 1)
      expect(acp.callHive).not.toHaveBeenCalled()
      expect(acp.openStream).not.toHaveBeenCalled()
      expect(acp.closeStream).not.toHaveBeenCalled()
      hive.close()
    } })))
  })

  it('finds later ACP history pages and never asks for a workspace on a catalog miss', async () => {
    const first = Array.from({ length: 100 }, (_, i) => ({ conversationId: String(i), cwd: i ? '/other' : '' }))
    await runScenarios(['preview', 'resume'].flatMap(op => [true, false].map(found => ({
      name: op + (found ? ' page two' : ' expired'),
      run: async () => {
        const { hive, acp } = fixture()
        acp.call.mockResolvedValueOnce({ items: first, hasMore: true })
          .mockResolvedValueOnce({ items: [{ conversationId: found ? 'target' : 'other', cwd: '/saved' }], hasMore: found })
          .mockResolvedValueOnce({ events: [], running: false, hasMore: false })
          .mockResolvedValueOnce({ sessionId: 'target' })
        acp.callHive.mockResolvedValueOnce({})
        const result = await hive.call(envelope(op === 'preview'
          ? { op, backend: 'claude', sessionId: 'target' }
          : { op: 'open', backend: 'claude', feed: true, target: { kind: 'resume', sessionId: 'target', cwd: '~' } }))
        if (found) {
          expect(result.ok).toBe(true)
          expect(acp.call).toHaveBeenNthCalledWith(3, { method: 'dsh/sessionHistory', params: {
            backend: 'claude', sessionId: 'claude:target', workspacePath: '/saved', maxMessages: 100,
          } })
          expect(acp.call).toHaveBeenCalledTimes(op === 'preview' ? 3 : 4)
        } else {
          expect(result).toMatchObject({ ok: false, error: { code: 'failed' } })
          expect(acp.call).toHaveBeenCalledTimes(2)
          expect(acp.openStream).not.toHaveBeenCalled()
        }
        expect(acp.call).toHaveBeenNthCalledWith(2, { method: 'dsh/sessionList', params: {
          backend: 'claude', path: '', offset: 100, limit: 100, prewarm: false,
        } })
        hive.close()
      },
    }))))
  })

  it('stops ACP history lookup on empty or repeated pages even if hasMore stays true', async () => {
    await runScenarios([false, true].map(empty => ({
      name: empty ? 'empty' : 'repeated',
      run: async () => {
        const { hive, acp } = fixture()
        const page = { items: empty ? [] : [{ conversationId: 'stale', cwd: '/old' }], hasMore: true }
        acp.call.mockResolvedValueOnce(page).mockResolvedValueOnce(page)
        const result = await hive.call(envelope({ op: 'preview', backend: 'claude', sessionId: 'expired' }))
        expect(result).toMatchObject({ ok: false, error: { code: 'failed' } })
        expect(acp.call).toHaveBeenCalledTimes(empty ? 1 : 2)
        hive.close()
      },
    })))
  })

  it('uses only the selected ACP session catalog and requires the adapter to confirm the mode', async () => {
    await runScenarios([
      { id: 'kimi', mode: 'plan' },
      { id: 'claude', mode: 'acceptEdits' },
      { id: 'antigravity', mode: 'accept-edits' },
      { id: 'cursor', mode: 'ask' },
      { id: 'opencode', mode: 'build' },
      { id: 'hermes', mode: 'agent' },
      { id: 'hermes', mode: 'accept_edits' },
      { id: 'copilot', mode: 'plan' },
    ].map(({ id, mode }) => ({ name: id + '-' + mode, run: async () => {
      const { codex, acp } = fixture()
      const host = new HiveHost(codex, () => false, acp, () => [id])
      const run = (req: unknown) => host.call(envelope(req))
      const backend = id === 'claude' ? id : 'acp:' + id
      acp.callHive.mockResolvedValueOnce({ sessionId: 's' }).mockResolvedValueOnce({
        currentModeId: 'default', availableModes: ['default', mode, 'autopilot', 'yolo', 'bypassPermissions', 'dont_ask', 'full-access', ...(id === 'hermes' ? [] : ['accept_edits'])].map(id => ({ id })),
      }).mockResolvedValueOnce({}).mockResolvedValueOnce({ currentModeId: mode })
      const open = await run({ op: 'open', backend, mode, feed: true, target: { kind: 'create', cwd: '/project' } })
      expect(open).toMatchObject({ ok: true, result: { capabilities: { modes: {
        current: mode, options: [{ id: 'default' }, { id: mode }, { id: 'bypassPermissions', label: 'Bypass permissions' }],
      } } } })
      expect(acp.callHive).toHaveBeenLastCalledWith({
        method: 'session/set_mode', params: { sessionId: 's', backend: id, modeId: mode },
      })
      const { key } = open.result as { key: string }
      expect(await run({ op: 'mode', key, mode: 'full-access' })).toMatchObject({ ok: false })
      expect(await run({ op: 'mode', key, mode: 'auto' })).toMatchObject({ ok: false })
      expect(acp.callHive).toHaveBeenCalledTimes(4)
      acp.callHive.mockResolvedValueOnce({ currentModeId: mode })
      expect(await run({ op: 'mode', key, mode: 'default' })).toMatchObject({ ok: false })
      expect(codex.call).not.toHaveBeenCalled()
      host.close()
    } })))
  })

  it('does not offer Pi thinking levels as permission modes', async () => {
    const { codex, acp } = fixture()
    const host = new HiveHost(codex, () => false, acp, () => ['pi'])
    acp.callHive.mockResolvedValueOnce({ sessionId: 's' }).mockResolvedValueOnce({
      currentModeId: 'off', availableModes: [{ id: 'off' }, { id: 'low' }, { id: 'high' }],
    })
    const open = await host.call(envelope({ op: 'open', backend: 'acp:pi', mode: 'default', feed: true,
      target: { kind: 'create', cwd: '/project' } }))
    expect(open.ok).toBe(true)
    expect(open.result).toMatchObject({ capabilities: { syntheticBypass: false, modes: {
      current: 'default', options: [{ id: 'default' }, { id: 'bypassPermissions' }],
    } } })
    expect(acp.callHive).toHaveBeenCalledTimes(3)
    host.close()
  })

  it('settles pending and future ordinary ACP tools once for the selected conversation', async () => {
    await runScenarios(['antigravity', 'agy', 'claude', 'pi', 'hermes', 'cursor', 'kimi', 'copilot', 'opencode'].map(id => ({
      name: id, run: async () => {
        const { codex, acp } = fixture()
        const host = new HiveHost(codex, () => false, acp, () => [id])
        const send = (req: unknown) => host.call(envelope(req))
        const backend = id === 'claude' ? id : 'acp:' + id
        acp.callHive.mockResolvedValueOnce({ sessionId: 's' }).mockResolvedValueOnce({}).mockResolvedValueOnce({}).mockResolvedValueOnce({ accepted: true })
        const open = await send({ op: 'open', backend, feed: true, target: { kind: 'create', cwd: '/project' } })
        const { key } = open.result as { key: string }
        await send({ op: 'submit', key, input: { text: 'sample', clientMessageId: 'one' } })
        const once = { kind: 'allow_once', optionId: 'local' }
        const ask = (requestHandle: string, tool = {}, options = [once], sessionId = 's') =>
          host.consumeAcp({ streamId: 'session:s', frame: { method: 'session/request_permission', params: {
            sessionId, requestHandle, options, toolCall: { kind: 'read', toolCallId: requestHandle, ...tool },
          } } })
        host.consumeAcp({ streamId: 'session:s', frame: { method: 'session/update',
          params: { sessionUpdate: 'current_mode_update', currentModeId: 'bypassPermissions' } } })
        ask('a')
        ask('b', { kind: 'bash' })
        expect(acp.respond).not.toHaveBeenCalled()
        const enable = { op: 'mode', key, mode: 'bypassPermissions' }
        expect(await send(enable)).toMatchObject({ ok: true, result: { mode: enable.mode, synthetic: true } })
        expect(await send({ op: 'permission', key, requestId: 'a', decision: { kind: 'allow-once' } }))
          .toMatchObject({ ok: true, result: { already: 'allowed' } })
        ask('a')
        ask('c', { kind: 'edit' })
        ask('plan', { title: 'ExitPlanMode' })
        ask('user', { rawInput: { name: 'AskUserQuestion' } })
        ask('unknown', { kind: 'other' })
        ask('permanent', {}, [{ kind: 'allow_always', optionId: 'always' }])
        ask('ambiguous', {}, [once, once])
        ask('foreign', {}, [once], 'other')
        expect(await send({ ...enable, mode: 'default' })).toMatchObject({ ok: true, result: { mode: 'default', synthetic: false } })
        ask('d')
        expect(acp.respond.mock.calls).toEqual(['a', 'b', 'c'].map(requestHandle => [{ requestHandle, decision: 'allow-once' }]))
        acp.respond.mockRejectedValueOnce(new Error('unconfirmed'))
        expect((await send(enable)).ok).toBe(false)
        expect(await send({ op: 'attach', key, feed: true })).toMatchObject({ result: { capabilities: { syntheticBypass: false } } })
        ask('d')
        ask('e')
        expect(acp.respond).toHaveBeenCalledTimes(4)
        expect(acp.callHive).toHaveBeenCalledTimes(4)
        host.close()
        expect(ask('closed')).toBe(false)
      },
    })))
  })

  it('scopes automatic approvals to a local seat and supports revocation during a turn', async () => {
    const { acp, codex } = fixture()
    const host = new HiveHost(codex, () => false, acp, () => ['claude', 'antigravity'])
    const send = (req: unknown) => host.call(envelope(req))
    acp.callHive.mockImplementation(async ({ method, params }) => {
      if (method === 'session/new') return { sessionId: params.backend }
      if (method === 'dsh/sessionModes') return {}
      return { accepted: true }
    })
    const agents = ['claude', 'acp:antigravity']
    const opened = await send({ op: 'room-open', agents, first: agents, modes: { claude: 'bypassPermissions' },
      text: 'sample', cwd: '/project' })
    const { room } = opened.result as { room: string }
    const ask = (id: string, requestHandle: string) => host.consumeAcp({ streamId: 'session:' + id,
      frame: { method: 'session/request_permission', params: { requestHandle,
        toolCall: { kind: 'execute', toolCallId: requestHandle }, options: [{ kind: 'allow_once', optionId: 'local' }] } } })
    ask('claude', 'a')
    ask('antigravity', 'b')
    expect(acp.respond).toHaveBeenCalledOnce()
    const change = { op: 'room-seat-mode', room, seat: 'antigravity', mode: 'bypassPermissions' }
    expect((await send(change)).ok).toBe(true)
    expect((await send({ ...change, seat: 'claude', mode: 'default' })).ok).toBe(true)
    ask('claude', 'c')
    ask('antigravity', 'd')
    expect(acp.respond.mock.calls).toEqual(['a', 'b', 'd'].map(requestHandle => [{ requestHandle, decision: 'allow-once' }]))
    host.close()
  })

  it('revokes automatic approval when ACP loses its known native mode during a turn', async () => {
    const { acp, codex } = fixture()
    const host = new HiveHost(codex, () => false, acp, () => ['opencode'])
    acp.callHive.mockResolvedValueOnce({ sessionId: 's' })
      .mockResolvedValueOnce({ currentModeId: 'build', availableModes: [{ id: 'build' }, { id: 'plan' }] })
      .mockResolvedValueOnce({}).mockResolvedValueOnce({ accepted: true })
    await host.call(envelope({ op: 'room-open', agents: ['acp:opencode'], text: 'start', cwd: '/project' }))
    const { node, room, revision } = host.settingsRooms()[0]!
    const enable = { node, room, revision, kind: 'mode' as const, seat: 'opencode', mode: 'bypassPermissions' }
    await host.applySettingsChange({ ...enable, previous: 'build' })
    expect(host.settingsRooms()[0]!.members[0]!.mode).toBe('bypassPermissions')
    const update = (currentModeId: string) => host.consumeAcp({ streamId: 'session:s',
      frame: { method: 'session/update', params: { update: { sessionUpdate: 'current_mode_update', currentModeId } } } })
    const ask = (requestHandle: string) => host.consumeAcp({ streamId: 'session:s',
      frame: { method: 'session/request_permission', params: { requestHandle,
        toolCall: { kind: 'read', toolCallId: requestHandle }, options: [{ kind: 'allow_once', optionId: 'local' }] } } })
    update('custom')
    ask('unknown')
    expect(acp.respond).not.toHaveBeenCalled()
    expect(host.settingsRooms()[0]!.members[0]!.mode).toBeUndefined()
    expect(host.applySettingsChange({ ...enable, previous: null })).toBeUndefined()
    expect((await host.call(envelope({ op: 'room-seat-mode', room, seat: 'opencode', mode: enable.mode }))).ok).toBe(false)
    update('plan')
    ask('restored')
    expect(host.settingsRooms()[0]!.members[0]!.mode).toBe('plan')
    expect(acp.respond).not.toHaveBeenCalled()
    expect(acp.callHive).toHaveBeenCalledTimes(4)
    host.close()
  })

  it('revokes Hive on an existing connection and starts fresh when enabled again', async () => {
    const { bridge, hive, codex, publish } = fixture(false)
    bridge.setHive(hive)
    await bridge.openStream(watch)
    codex.call.mockResolvedValueOnce({ thread: { id: 't', cwd: '/project' } })
    expect(await bridge.call(call({ op: 'open', backend: 'codex', feed: true, target: { kind: 'create', cwd: '/project' } })))
      .toMatchObject({ value: { ok: true } })
    bridge.setHive(undefined)
    await expect(bridge.call(call({ op: 'list' }))).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('harness.remote.stream.closed', expect.objectContaining({ streamId: 'watch' })))
    expect(codex.closeStream).toHaveBeenCalledTimes(1)
    bridge.setHive(new HiveHost(codex, () => true))
    await bridge.openStream(watch)
    expect(await bridge.call(call({ op: 'list' }))).toMatchObject({ value: { result: { live: [] } } })
    await bridge.closeAll()
  })

  it('binds a reader to its watch, enforces ACK and tears it down on stream close', async () => {
    const { bridge, publish } = fixture()
    await bridge.openStream(watch)
    await vi.waitFor(() => expect(publish.mock.calls.length).toBeGreaterThanOrEqual(2))
    const hello = publish.mock.calls[0]![1] as { value: { node: string } }
    const frames = (frames: unknown[]) => bridge.call(call({ op: 'frames', node: 'phone', frames }))
    const name = hello.value.node + '/hive'
    await frames([['open', 1, name, {}]])
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(3))
    const response = publish.mock.calls[2]![1] as { value: { frames: [string, number, unknown[], { epoch: string }][] } }
    const [type, ch, rows, pos] = response.value.frames[0]!
    expect([type, ch, rows.length]).toEqual(['data', 1, 1])
    expect(await frames([['ack', 1, pos.epoch, 1]])).toMatchObject({ value: { ok: true } })
    bridge.closeStream({ streamId: watch.streamId })
    expect(await frames([['open', 2, name, {}]])).toMatchObject({ value: { ok: false } })
    await bridge.closeAll()
  })

  it('follows only invited devices and accepts results without executing relayed commands', async () => {
    const { hive, codex, acp } = fixture()
    const controller = new AbortController()
    const stream = hive.watch(envelope({ node: 'phone' }), controller.signal)[Symbol.asyncIterator]()
    const self = ((await stream.next()).value as { node: string }).node
    const next = async () => ((await stream.next()).value as { frames: unknown[][] }).frames
    await next()
    const send = (req: unknown) => hive.call(envelope(req))
    const frames = (...frames: unknown[][]) => send({ op: 'frames', node: 'phone', frames })
    const open = { op: 'room-open', agents: ['codex', 'dsh@guest'], first: ['dsh@guest'], text: 'hello', cwd: '/project' }
    await frames(['node', 'phone', 1, [self, 'far'], 'boot'])
    expect(await next()).toEqual([['open', 1, 'phone/hive', {}], ['open', 2, 'far/hive', {}]])
    expect((await send(open)).ok).toBe(false)
    expect(codex.call).not.toHaveBeenCalled()
    await frames(['data', 2, [[1, { here: { id: 'guest', name: 'Phone', agents: [{ id: 'dsh' }] } }]], { epoch: 'index' }])
    expect(await next()).toEqual([['ack', 2, 'index', 1]])
    codex.call.mockResolvedValueOnce({ thread: { id: 't', cwd: '/project' } })
    expect((await send({ ...open, modes: { 'dsh@guest': 'plan' } })).ok).toBe(false)
    const { room } = (await send(open)).result as { room: string }
    expect((await send({ op: 'room-seat-mode', room, seat: 'dsh', mode: 'default' })).ok).toBe(false)
    const guest = () => hive.settingsRooms()[0]!.members.find(m => m.seat === 'dsh')!
    expect(guest()).toMatchObject({ external: true, hostId: 'guest', hostName: 'Phone', options: [] })
    expect(hive.applySettingsChange({ kind: 'mode', room, node: self, revision: 0, seat: 'dsh',
      previous: null, mode: 'bypassPermissions' })).toBeUndefined()
    await frames(['data', 2, [[2, { room: 'unknown', nodes: [self] }], [3, { room, nodes: [self] }]]])
    expect(await next()).toEqual([['open', 3, 'far/t/' + room, {}], ['ack', 2, 'index', 3]])
    const { task } = (await send({ op: 'room-add', room, title: 'test', to: 'dsh' })).result as { task: string }
    expect((await send({ op: 'room-add', room, title: 'second', to: 'dsh' })).ok).toBe(false)
    const result = { seatMode: { seat: 'codex', mode: 'full-access' }, id: '7.guest.abc', by: 'dsh', at: [7, 'guest'], time: 1, say: 'reply', wake: 'codex', to: ['codex'] }
    await frames(['data', 3, [
      [1, { ...result, by: 'you' }], [2, { ...result, at: [7, self] }],
      [3, { ...result, by: 'codex' }], [4, result], [5, result],
    ], { epoch: 'room' }], ['open', 9, self + '/t/' + room, {}])
    const [ack, data] = await next()
    expect(ack).toEqual(['ack', 3, 'room', 5])
    const rows = data![2] as [number, { id: string }][]
    expect(rows).toHaveLength(7)
    expect(rows[3]![1]).toMatchObject({ by: 'you', to: ['dsh'], say: 'hello', start: false })
    expect(rows[6]![1]).toEqual({ id: result.id, at: result.at, time: 1, by: 'dsh', say: 'reply', to: ['you'] })
    const done = { id: '8.guest.done', at: [8, 'guest'], by: 'dsh', task, time: 2, change: { state: 'done', result: 'ok' } }
    await frames(['ack', 9, (data![3] as { epoch: string }).epoch, 7],
      ['data', 3, [[6, { ...done, on: 'stale' }], [7, { ...done, on: rows[5]![1].id }]]])
    expect((await next())[1]![2]).toMatchObject([[8, { task, change: { state: 'done', result: 'ok' } }, {}]])
    await frames(['node', 'phone', 2, [self], 'boot'], ['node', 'phone', 1, [self, 'far'], 'boot'])
    expect(await next()).toEqual([['close', 2], ['close', 3]])
    expect(guest()).toMatchObject({ hostId: 'guest', hostName: undefined, options: [] })
    expect((await send({ op: 'room-say', room, to: 'dsh', text: 'offline' })).ok).toBe(false)
    expect(codex.call).toHaveBeenCalledTimes(1)
    expect(codex.respond).not.toHaveBeenCalled()
    expect(acp.callHive).not.toHaveBeenCalled()
    controller.abort()
    await stream.return?.()
  })

  it('keeps partial starts addressable, cancels live work and exposes only a deletion marker', async () => {
    const { hive, acp } = fixture()
    const send = (req: unknown) => hive.call(envelope(req))
    let count = 0
    acp.callHive.mockImplementation(async ({ method, params }) => {
      if (method === 'session/new') return { sessionId: 's' + ++count }
      if (method === 'dsh/sessionModes') return {}
      return { accepted: params.sessionId === 's1' }
    })
    const opened = await send({ op: 'room-open', agents: ['claude', 'claude'], first: ['claude'], text: 'hello', cwd: '/project' })
    const { room } = opened.result as { room: string }
    expect(room).toBeTruthy()
    expect(acp.callHive.mock.calls.filter(([r]) => r.method === 'session/prompt')).toHaveLength(2)
    const controller = new AbortController()
    const stream = hive.watch(envelope({ node: 'phone' }), controller.signal)[Symbol.asyncIterator]()
    const self = ((await stream.next()).value as { node: string }).node
    await stream.next()
    const remove = { op: 'room-delete', room }
    expect((await send(remove)).ok).toBe(true)
    expect((await send(remove)).ok).toBe(true)
    expect(acp.call).toHaveBeenCalledOnce()
    expect(acp.call).toHaveBeenCalledWith({ method: 'session/cancel', params: { sessionId: 's1' } })
    expect(acp.closeStream).toHaveBeenCalledTimes(2)
    expect(await send({ op: 'list' })).toMatchObject({ result: { live: [] } })
    expect((await send({ op: 'room-say', room, text: 'no' })).ok).toBe(false)
    await send({ op: 'frames', node: 'phone', frames: [['open', 1, self + '/t/' + room, {}]] })
    const data = (await stream.next()).value as { frames: unknown[][] }
    expect(data.frames[0]![2]).toMatchObject([[expect.any(Number), { deleted: true }, expect.anything()]])
    controller.abort()
    hive.close()
  })

  it('does not return a room deleted from settings during the opening prompt', async () => {
    const { hive, acp } = fixture()
    let accept!: () => void
    const prompt = new Promise<void>(resolve => { accept = resolve })
    let started!: () => void
    const sending = new Promise<void>(resolve => { started = resolve })
    acp.callHive.mockImplementation(async ({ method }) => {
      if (method === 'session/new') return { sessionId: 's' }
      if (method !== 'session/prompt') return {}
      started()
      await prompt
      return { accepted: true }
    })
    const opening = hive.call(envelope({ op: 'room-open', agents: ['claude'], text: 'hello', cwd: '/project' }))
    await sending
    const { node, room, revision } = hive.settingsRooms()[0]!
    await hive.applySettingsChange({ kind: 'room', node, room, revision })
    accept()
    expect((await opening).ok).toBe(false)
    expect(hive.settingsRooms()).toEqual([])
    expect(acp.closeStream).toHaveBeenCalledOnce()
    hive.close()
  })

  it('starts only the first identical seat by default and swaps idle seats without taking over another session', async () => {
    const { hive, acp } = fixture()
    const send = (req: unknown) => hive.call(envelope(req))
    let count = 0
    acp.callHive.mockImplementation(async ({ method }) => {
      if (method === 'session/new') return { sessionId: 's' + ++count }
      return { accepted: true }
    })
    const opened = await send({ op: 'room-open', agents: ['claude', 'claude'], text: 'hello', cwd: '/project' })
    const { room } = opened.result as { room: string }
    expect(acp.callHive.mock.calls.filter(([r]) => r.method === 'session/prompt')).toHaveLength(1)
    const change = { op: 'room-seat-rebind', room, seat: 'claude-2' }
    expect((await send({ ...change, session: 'codex/s1' })).ok).toBe(false)
    expect((await send({ ...change, session: 'claude/s1' })).ok).toBe(false)
    expect((await send({ ...change, seat: 'claude' })).ok).toBe(false)
    acp.callHive.mockRejectedValueOnce(new Error('unavailable'))
    expect((await send(change)).ok).toBe(false)
    expect(acp.closeStream).not.toHaveBeenCalled()
    expect((await send(change)).ok).toBe(true)
    expect(acp.closeStream).toHaveBeenCalledOnce()
    expect((await send({ op: 'room-seat-remove', room, seat: 'claude' })).ok).toBe(true)
    expect((await send({ op: 'room-say', room, text: 'next' })).ok).toBe(true)
    expect(acp.callHive).toHaveBeenLastCalledWith(expect.objectContaining({ method: 'session/prompt',
      params: expect.objectContaining({ sessionId: 's3' }) }))
    hive.close()
  })

  it('opens rooms from structured members[] and keeps the legacy agents[] contract', async () => {
    const { hive, acp } = fixture()
    const send = (req: unknown) => hive.call(envelope(req))
    let n = 0
    acp.callHive.mockImplementation(async ({ method, params }) => {
      if (method === 'session/new') return { sessionId: 's' + ++n }
      if (method === 'dsh/sessionModes') return { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'plan' }] }
      if (method === 'session/set_mode') return { currentModeId: params.modeId }
      return { accepted: true }
    })
    // DSH Go sends members[] with per-seat cwd, mode and first. name, model,
    // effort and session are accepted without being applied yet.
    const opened = await send({ op: 'room-open', text: 'hello', cwd: '/project', members: [
      { agent: 'claude', name: 'Planner', model: 'model-x', effort: 'high', session: 'claude/old' },
      { agent: 'claude', cwd: '/second', mode: 'plan', first: true },
    ] })
    expect(opened).toMatchObject({ ok: true, result: { room: expect.any(String) } })
    expect(acp.callHive.mock.calls.filter(([r]) => r.method === 'session/new').map(([r]) => r.params.cwd))
      .toEqual(['/project', '/second'])
    expect(acp.callHive.mock.calls.filter(([r]) => r.method === 'session/prompt').map(([r]) => r.params.sessionId))
      .toEqual(['s2'])
    expect(hive.settingsRooms()[0]!.members.map(m => [m.seat, m.mode])).toEqual([['claude', 'default'], ['claude-2', 'plan']])
    // agents and members are exclusive, and a seat mode still follows the external-member limit.
    expect((await send({ op: 'room-open', text: 'x', cwd: '/project', agents: ['claude'], members: [{ agent: 'claude' }] })).ok).toBe(false)
    expect((await send({ op: 'room-open', text: 'x', cwd: '/project' })).ok).toBe(false)
    expect((await send({ op: 'room-open', text: 'x', cwd: '/project',
      members: [{ agent: 'claude' }, { agent: 'claude@guest', mode: 'bypassPermissions' }] })).ok).toBe(false)
    expect(acp.callHive.mock.calls.filter(([r]) => r.method === 'session/new')).toHaveLength(2)
    hive.close()
  })

  it('points at the failing members[] seat when a room-open request is rejected', async () => {
    const { hive } = fixture()
    const message = async (request: unknown) => {
      const reply = await hive.call(envelope(request))
      expect(reply).toMatchObject({ ok: false, error: { code: 'unsupported' } })
      return (reply as { error: { message: string } }).error.message
    }
    expect(await message({ op: 'room-open', text: 'x', members: Array(17).fill({ agent: 'claude' }) }))
      .toBe('Select at most 16 members. [room-open.members/too_big]')
    expect(await message({ op: 'room-open', text: 'x', members: [
      { agent: 'claude' }, { agent: 'claude' }, { agent: 'claude' }, { agent: 'claude', mode: 'nope' },
    ] })).toBe('Member #4: Choose a supported permission mode. Use Default for ACP or DSH and Auto for Codex. [room-open.members/invalid_union]')
    expect(await message({ op: 'room-open', text: 'x', members: [{ agent: 'claude', cwd: 42 }] }))
      .toBe('Select an existing workspace on the host. [room-open.members/invalid_type]')
    // A long per-seat field is not a member-count problem, and modes[] still names its seat under members[].
    expect(await message({ op: 'room-open', text: 'x', members: [{ agent: 'claude', name: 'a'.repeat(65) }] }))
      .toBe("Shorten Member #1's name to 64 characters or fewer. [room-open.members/too_big]")
    expect(await message({ op: 'room-open', text: 'x', members: [
      { agent: 'claude' }, { agent: 'claude', cwd: 'x'.repeat(4097) },
    ] })).toBe("Shorten Member #2's cwd to 4096 characters or fewer. [room-open.members/too_big]")
    expect(await message({ op: 'room-open', text: 'x', members: [{ agent: 'claude' }, { agent: 'claude' }], modes: { claude: 'nope' } }))
      .toBe('Member #1: Choose a supported permission mode. Use Default for ACP or DSH and Auto for Codex. [room-open.modes/invalid_union]')
    // A seat whose own members[].mode overrides modes[agent] is not the one the modes entry affects.
    expect(await message({ op: 'room-open', text: 'x', members: [
      { agent: 'claude', mode: 'plan' }, { agent: 'claude' },
    ], modes: { claude: 'nope' } }))
      .toBe('Member #2: Choose a supported permission mode. Use Default for ACP or DSH and Auto for Codex. [room-open.modes/invalid_union]')
    expect(await message({ op: 'room-open', text: 'x', members: [
      { agent: 'claude', mode: 'plan' },
    ], modes: { claude: 'nope' } }))
      .toBe('Choose a supported permission mode. Use Default for ACP or DSH and Auto for Codex. [room-open.modes/invalid_union]')
    expect(await message({ op: 'room-open', text: 'x', agents: ['claude'], members: [{ agent: 'claude' }] }))
      .toBe('Use agents or members for the seats of a new room. [room-open.request/custom]')
    expect(await message({ op: 'room-open', text: 'x' }))
      .toBe('Use agents or members for the seats of a new room. [room-open.request/custom]')
    hive.close()
  })

  it('limits local Hive management to the selected live roster and preserves other seats', async () => {
    const { hive, acp } = fixture()
    let n = 0
    acp.callHive.mockImplementation(async ({ method }) => method === 'session/new' ? { sessionId: 's' + ++n } : { accepted: true })
    const send = (req: unknown) => hive.call(envelope(req))
    await send({ op: 'room-open', agents: ['claude', 'claude'], title: 'Team', text: 'start', cwd: '/project' })
    const { node, room, revision, members } = hive.settingsRooms()[0]!
    expect(members.map(m => m.seat)).toEqual(['claude', 'claude-2'])
    expect(members[0]).toEqual({ seat: 'claude', label: expect.any(String), backend: 'claude', external: false, mode: 'default', options: [{ id: 'bypassPermissions', label: expect.any(String) }] })
    const mode = { node, room, revision, kind: 'mode' as const, seat: 'claude', previous: 'default', mode: 'bypassPermissions' }
    expect(hive.applySettingsChange({ ...mode, mode: 'full-access' })).toBeUndefined()
    await hive.applySettingsChange(mode)
    expect(hive.settingsRooms()[0]!.members[0]!.mode).toBe('bypassPermissions')
    expect(hive.applySettingsChange(mode)).toBeUndefined()
    await hive.applySettingsChange({ ...mode, previous: 'bypassPermissions', mode: 'default' })
    expect(hive.settingsRooms()[0]!.members[0]!.mode).toBe('default')
    const target = { node, room, revision, kind: 'member' as const, seat: 'claude-2' }
    expect(hive.applySettingsChange({ ...target, node: 'another' })).toBeUndefined()
    expect((await send({ op: 'room-seat-rebind', room, seat: target.seat })).ok).toBe(true)
    expect(hive.applySettingsChange(target)).toBeUndefined()
    expect(hive.applySettingsChange({ node, room, revision, kind: 'room' })).toBeUndefined()
    const rebound = hive.settingsRooms()[0]!
    await hive.applySettingsChange({ ...target, revision: rebound.revision })
    expect(hive.settingsRooms()[0]!.members.map(m => m.seat)).toEqual(['claude'])
    expect(acp.closeStream).toHaveBeenCalledTimes(2)
    await hive.applySettingsChange({ node, room, revision: hive.settingsRooms()[0]!.revision, kind: 'room' })
    expect(hive.settingsRooms()).toEqual([])
    expect(acp.closeStream).toHaveBeenCalledTimes(3)
    expect(acp.call).toHaveBeenCalledWith({ method: 'session/cancel', params: { sessionId: 's1' } })
    hive.close()
  })

  it('reuses room and member capacity after repeated deletion and removal, but not pause', async () => {
    const { hive, acp } = fixture()
    let id = 0
    acp.callHive.mockImplementation(async ({ method }) => method === 'session/new' ? { sessionId: String(++id) } : { accepted: true })
    const send = (req: unknown) => hive.call(envelope(req))
    const open = () => send({ op: 'room-open', agents: ['claude'], cwd: '/project', text: 'hi' })
    for (let cycle = 0; cycle < 5; cycle++) {
      const rooms = []
      for (let i = 0; i < 16; i++) rooms.push(((await open()).result as { room: string }).room)
      expect((await send({ op: 'room-stop', room: rooms[0] })).ok).toBe(true)
      expect((await open()).ok).toBe(false)
      expect((await send({ op: 'room-seat-remove', room: rooms[0], seat: 'claude' })).ok).toBe(true)
      expect((await open()).ok).toBe(false)
      for (const room of rooms) expect((await send({ op: 'room-delete', room })).ok).toBe(true)
    }
    expect(acp.closeStream).toHaveBeenCalledTimes(80)
    hive.close()
  })

  it('stops automatic approval at the first unconfirmed response without replaying it', async () => {
    const { hive, acp } = fixture()
    const send = (req: unknown) => hive.call(envelope(req))
    acp.callHive.mockResolvedValueOnce({ sessionId: 's' }).mockResolvedValueOnce({}).mockResolvedValueOnce({}).mockResolvedValueOnce({ accepted: true })
    await send({ op: 'open', backend: 'claude', feed: true, target: { kind: 'create', cwd: '/project' } })
    const key = 'claude/s'
    await send({ op: 'submit', key, input: { text: 'sample', clientMessageId: 'one' } })
    const ask = (requestHandle: string) => hive.consumeAcp({ streamId: 'session:s',
      frame: { method: 'session/request_permission', params: { requestHandle,
        toolCall: { kind: 'read', toolCallId: requestHandle }, options: [{ kind: 'allow_once', optionId: 'local' }] } } })
    ask('one')
    ask('two')
    let fail!: () => void
    acp.respond.mockReturnValueOnce(new Promise((_, reject) => { fail = () => reject(new Error('unknown')) }))
    const mode = send({ op: 'mode', key, mode: 'bypassPermissions' })
    ask('three')
    expect(acp.respond).toHaveBeenCalledOnce()
    fail()
    expect((await mode).ok).toBe(false)
    ask('one')
    expect(acp.respond).toHaveBeenCalledOnce()
    const allow = { op: 'permission', key, decision: { kind: 'allow-once' } }
    expect((await send({ ...allow, requestId: 'one' })).ok).toBe(false)
    expect((await send({ ...allow, requestId: 'two' })).ok).toBe(true)
    hive.close()
  })

  it('opens all 16 local seats with first speakers even alongside a direct session', async () => {
    const { codex, acp } = fixture()
    const ids = Array.from({ length: 16 }, (_, i) => 'member' + i)
    const agents = ids.map(id => 'acp:' + id)
    const host = new HiveHost(codex, () => true, acp, () => ids)
    const send = (req: unknown) => host.call(envelope(req))
    codex.call.mockResolvedValueOnce({ thread: { id: 't', cwd: '/project' } })
    expect((await send({ op: 'open', backend: 'codex', feed: true, target: { kind: 'create', cwd: '/project' } })).ok).toBe(true)
    acp.callHive.mockImplementation(async ({ method, params }) => {
      if (method === 'session/new') return { sessionId: params.backend }
      if (method === 'dsh/sessionModes') return { availableModes: [] }
      return { accepted: true }
    })
    const request = { op: 'room-open', agents, first: agents, text: 'hello', cwd: '/project' }
    expect((await send({ ...request, first: [...agents, agents[0]] })).ok).toBe(false)
    expect(acp.callHive).not.toHaveBeenCalled()
    expect((await send(request)).ok).toBe(true)
    const prompts = acp.callHive.mock.calls.filter(([req]) => req.method === 'session/prompt')
    expect(prompts.map(([req]) => req.params.sessionId)).toEqual(ids)
    expect(await send({ ...request, agents: [agents[0]], first: [agents[0]] })).toMatchObject({ ok: false, error: { code: 'busy' } })
    expect(acp.openStream).toHaveBeenCalledTimes(16)
    host.close()
  })

  it('only offers live Codex choices and waits for confirmation before displaying local mode changes', async () => {
    const { hive, codex } = fixture()
    const thread = { id: 't', cwd: '/project' }
    const normal = { thread, sandbox: 'workspace-write', approvalPolicy: 'on-request' }
    codex.call.mockResolvedValueOnce(normal).mockResolvedValueOnce({ turn: { id: 'turn' } })
    await hive.call(envelope({ op: 'room-open', agents: ['codex'], text: 'start', cwd: '/project' }))
    const { node, room, revision } = hive.settingsRooms()[0]!
    const change = { kind: 'mode' as const, seat: 'codex', node, room, revision, previous: 'auto', mode: 'full-access' }
    expect(hive.applySettingsChange(change)).toBeUndefined()
    hive.consume({ streamId: codex.openStream.mock.calls[0]![0].streamId,
      frame: { method: 'turn/completed', params: { turn: { id: 'turn', status: 'completed' } } } })
    expect(hive.settingsRooms()[0]!.members[0]!.options.map(item => item.id)).toEqual(['auto', 'full-access'])
    expect(hive.applySettingsChange({ ...change, mode: 'bypassPermissions' })).toBeUndefined()
    codex.call.mockResolvedValueOnce(normal)
    await expect(hive.applySettingsChange(change)).rejects.toThrow('mode-unconfirmed')
    expect(hive.settingsRooms()[0]!.members[0]!.mode).toBeUndefined()
    expect(hive.applySettingsChange(change)).toBeUndefined()
    codex.call.mockResolvedValueOnce({ thread, sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never' })
    await hive.applySettingsChange({ ...change, previous: null })
    expect(hive.settingsRooms()[0]!.members[0]!.mode).toBe('full-access')
    hive.close()
  })

  it('confirms each room mode before sending, publishes changes and rejects unconfirmed sends', async () => {
    const { hive, acp } = fixture()
    const send = (req: unknown) => hive.call(envelope(req))
    const controller = new AbortController()
    const stream = hive.watch(envelope({ node: 'phone' }), controller.signal)[Symbol.asyncIterator]()
    const self = ((await stream.next()).value as { node: string }).node
    await stream.next()
    const catalog = { currentModeId: 'default', availableModes: ['default', 'plan', 'acceptEdits'].map(id => ({ id })) }
    acp.callHive.mockResolvedValueOnce({ sessionId: 's' }).mockResolvedValueOnce(catalog)
      .mockResolvedValueOnce({}).mockResolvedValueOnce({ currentModeId: 'plan' }).mockResolvedValueOnce({ accepted: true })
    const opened = await send({ op: 'room-open', agents: ['claude'], modes: { claude: 'plan' }, text: 'hello', cwd: '/project' })
    const { room } = opened.result as { room: string }
    expect(acp.callHive.mock.calls.map(([req]) => req.method)).toEqual(['session/new', 'dsh/sessionModes', 'dsh/sessionModels', 'session/set_mode', 'session/prompt'])
    const change = { op: 'room-seat-mode', room, seat: 'claude', mode: 'acceptEdits' }
    expect((await send(change)).ok).toBe(false)
    hive.consumeAcp({ streamId: 'session:s', frame: { method: 'session/update', params: { update: { sessionUpdate: 'prompt_completed' } } } })
    const live = (await send({ op: 'list' })).result as { live: { key: string }[] }
    expect((await send({ op: 'mode', key: live.live[0]!.key, mode: 'default' })).ok).toBe(false)
    expect((await send({ ...change, seat: 'unknown' })).ok).toBe(false)
    expect((await send({ ...change, mode: 'allow-always' })).ok).toBe(false)
    expect(acp.callHive).toHaveBeenCalledTimes(5)
    acp.callHive.mockResolvedValueOnce({ currentModeId: 'plan' })
    expect((await send(change)).ok).toBe(false)
    expect((await send({ op: 'room-say', room, text: 'wait' })).ok).toBe(false)
    acp.callHive.mockResolvedValueOnce({ currentModeId: 'acceptEdits' })
    expect((await send(change)).ok).toBe(true)
    expect(acp.callHive).toHaveBeenLastCalledWith({ method: 'session/set_mode',
      params: { sessionId: 's', backend: 'claude', modeId: 'acceptEdits' } })
    await send({ op: 'frames', node: 'phone', frames: [['open', 1, self + '/t/' + room, {}]] })
    const { frames } = (await stream.next()).value as { frames: [string, number, [number, unknown][]][] }
    const records = frames[0]![2].map(([, row]) => row)
    expect(records[1]).toMatchObject({ seat: { id: 'claude', mode: 'plan' } })
    expect(records.filter(row => Object.hasOwn(row as object, 'seatMode'))).toMatchObject([
      { seatMode: { seat: 'claude', mode: 'acceptEdits' } },
    ])
    controller.abort()
    await stream.return?.()
    hive.close()
  })

  it('rolls back every opened seat before the first prompt if another adapter refuses its mode', async () => {
    const { hive, codex, acp } = fixture()
    codex.call.mockResolvedValueOnce({ thread: { id: 't', cwd: '/project' } })
    acp.callHive.mockResolvedValueOnce({ sessionId: 's' }).mockResolvedValueOnce({
      currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'plan' }],
    }).mockResolvedValueOnce({ currentModeId: 'default' })
    const result = await hive.call(envelope({ op: 'room-open', agents: ['codex', 'claude'], cwd: '/project',
      text: 'test', modes: { claude: 'plan' } }))
    expect(result.ok).toBe(false)
    expect(codex.call).toHaveBeenCalledTimes(1)
    expect(codex.closeStream).toHaveBeenCalledOnce()
    expect(acp.closeStream).toHaveBeenCalledOnce()
    expect((await hive.call(envelope({ op: 'list' }))).result).toMatchObject({ live: [] })
    hive.close()
  })

  it('accepts Go option IDs on every ACP adapter without trusting upstream IDs or consuming mismatches', async () => {
    const backends = ['antigravity', 'claude', 'pi', 'opencode', 'cursor', 'hermes', 'kimi', 'copilot']
    await runScenarios(backends.map(id => ({ name: id, run: async () => {
      const { codex, acp } = fixture()
      const host = new HiveHost(codex, () => false, acp, () => [id])
      const send = (req: unknown) => host.call(envelope(req))
      acp.callHive.mockResolvedValueOnce({ sessionId: 's' }).mockResolvedValueOnce({})
      const backend = id === 'claude' ? id : 'acp:' + id
      const { key } = (await send({ op: 'open', backend, feed: true, target: { kind: 'create', cwd: '/project' } })).result as { key: string }
      const options = [{ kind: 'allow_once', optionId: 'native-1' }, { kind: 'reject_once', optionId: 'native-2' },
        { kind: 'allow_always', optionId: 'native-3' }]
      const ask = (requestHandle: string, choices = options) => host.consumeAcp({ streamId: 'session:s',
        frame: { method: 'session/request_permission', params: { requestHandle, options: choices } } })
      ask('read')
      ask('bash')
      const reply = (requestId: string, decision: unknown) => send({ op: 'permission', key, requestId, decision })
      const allow = { kind: 'allow-once', optionId: 'allow-once' }
      const reject = { kind: 'reject', optionId: 'reject', message: 'no' }
      for (const decision of [{ ...allow, optionId: 'native-1' }, { ...allow, optionId: 'reject' },
        { ...reject, optionId: 'allow-once' }, { ...allow, unexpected: true }, { kind: 'allow-always', optionId: 'native-3' }]) {
        expect((await reply('read', decision)).ok).toBe(false)
      }
      expect(acp.respond).not.toHaveBeenCalled()
      const both = await Promise.all([reply('read', allow), reply('read', allow)])
      expect(both.map(r => r.ok)).toEqual([true, false])
      expect((await reply('bash', reject)).ok).toBe(true)
      ask('limited', options.slice(1))
      expect((await reply('limited', allow)).ok).toBe(false)
      expect((await reply('limited', { kind: 'reject' })).ok).toBe(true)
      expect(acp.respond.mock.calls).toEqual([
        [{ requestHandle: 'read', decision: 'allow-once' }],
        [{ requestHandle: 'bash', decision: 'reject-once' }],
        [{ requestHandle: 'limited', decision: 'reject-once' }],
      ])
      expect(codex.respond).not.toHaveBeenCalled()
      host.close()
    } })))
  })

  it('shares pending handles between Go chat and Hive, and settles leftover cards when a turn ends', async () => {
    const { hive, acp } = fixture()
    const send = (req: unknown) => hive.call(envelope(req))
    acp.callHive.mockResolvedValueOnce({ sessionId: 's' }).mockResolvedValueOnce({}).mockResolvedValueOnce({}).mockResolvedValueOnce({ accepted: true })
    const opened = await send({ op: 'open', backend: 'claude', feed: true, target: { kind: 'create', cwd: '/project' } })
    const { key, feed } = opened.result as { key: string; feed: string }
    await send({ op: 'submit', key, input: { text: 'sample', clientMessageId: 'one' } })
    const controller = new AbortController()
    const stream = hive.watch(envelope({ node: 'phone' }), controller.signal)[Symbol.asyncIterator]()
    const self = ((await stream.next()).value as { node: string }).node
    await stream.next()
    const rows = async (ch: number, name: string) => {
      await send({ op: 'frames', node: 'phone', frames: [['open', ch, name, {}]] })
      const { frames } = (await stream.next()).value as { frames: [string, number, [number, Record<string, unknown>][]][] }
      return frames[0]![2].map(([, row]) => row)
    }
    for (const requestHandle of ['a', 'b']) {
      hive.consumeAcp({ streamId: 'session:s', frame: { method: 'session/request_permission',
        params: { requestHandle, toolCall: { kind: 'read', title: 'Read a file' },
          options: [{ kind: 'allow_once', optionId: 'private' }, { kind: 'reject_once', optionId: 'no' }] } } })
    }
    hive.consumeAcp({ streamId: 'session:s', frame: { method: 'session/request_permission',
      params: { requestHandle: 'c', toolCall: { kind: 'read', toolCallId: 'tool' },
        options: [{ kind: 'allow_once', optionId: 'private' }] } } })
    const index = (await rows(1, self + '/hive'))[0]!.here as { sessions: { asks: { id: string }[] }[] }
    const ask = index.sessions[0]!.asks[0]!.id
    expect((await send({ op: 'ask-answer', key, ask, option: 'reject', text: 'not now' })).ok).toBe(true)
    expect((await send({ op: 'permission', key, requestId: 'a', decision: { kind: 'allow-once' } })).ok).toBe(false)
    expect((await send({ op: 'mode', key, mode: 'bypassPermissions' })).ok).toBe(true)
    const fallback = { op: 'ask-answer', key, ask: index.sessions[0]!.asks[2]!.id, option: 'allow-once' }
    expect(await send(fallback)).toMatchObject({ ok: true, result: { already: 'allowed' } })
    expect((await send({ ...fallback, option: 'reject' })).ok).toBe(false)
    hive.consumeAcp({ streamId: 'session:s', frame: { method: 'session/update', params: { sessionUpdate: 'prompt_failed' } } })
    const events = await rows(2, feed)
    expect(events.find(row => row.type === 'permission.request')).toMatchObject({ request: {
      description: 'Read a file', options: [{ id: 'allow-once' }, { id: 'reject' }],
    } })
    expect(events.find(row => row.type === 'mode.changed')).toMatchObject({ modeId: 'bypassPermissions', synthetic: true })
    expect(events.filter(row => row.type === 'permission.settled')).toMatchObject([
      { requestId: 'a', outcome: 'rejected' }, { requestId: 'c', outcome: 'allowed' }, { requestId: 'b', outcome: 'cancelled' },
    ])
    expect(acp.respond.mock.calls).toEqual([[{ requestHandle: 'a', decision: 'reject-once' }], [{ requestHandle: 'c', decision: 'allow-once' }]])
    controller.abort()
    await stream.return?.()
    hive.close()
  })

  it('counts only successful ACP replies toward room tasks and subsequent prompts', async () => {
    await runScenarios(['error', 'max_tokens', 'cancelled', 'end_turn'].map(stopReason => ({ name: stopReason, run: async () => {
      const { hive, codex, acp } = fixture()
      const send = (req: unknown) => hive.call(envelope(req))
      codex.call.mockResolvedValueOnce({ thread: { id: 't', cwd: '/project' } }).mockResolvedValue({ turn: { id: 'turn' } })
      acp.callHive.mockResolvedValueOnce({ sessionId: 's' }).mockResolvedValue({ accepted: true })
      const created = await send({ op: 'room-open', agents: ['codex', 'claude'], cwd: '/project', text: 'start' })
      const { room } = created.result as { room: string }
      const { task } = (await send({ op: 'room-add', room, title: 'review', to: 'claude' })).result as { task: string }
      const update = (value: unknown) => hive.consumeAcp({
        streamId: 'session:s', frame: { method: 'session/update', params: { update: value } },
      })
      update({ sessionUpdate: 'agent_message_chunk', content: { text: 'answer' } })
      update({ sessionUpdate: 'prompt_completed', stopReason })
      const complete = stopReason === 'end_turn'
      expect((await send({ op: 'room-assign', room, task, to: 'claude' })).ok).toBe(!complete)
      if (complete) expect((await send({ op: 'room-say', room, text: 'next', to: 'claude' })).ok).toBe(true)
      const text = acp.callHive.mock.calls.at(-1)![0].params.prompt[0].text
      if (complete) expect(text).toContain('answer')
      else expect(text).toBe('review')
      hive.close()
    } })))
  })

  it('keeps stopped work out of later prompts after another seat resumes the room', async () => {
    const { hive, acp } = fixture()
    let n = 0
    acp.callHive.mockImplementation(async ({ method }) => method === 'session/new' ? { sessionId: 's' + ++n } : { accepted: true })
    const send = (request: unknown) => hive.call(envelope(request))
    const update = (id: string, value: unknown) => hive.consumeAcp({ streamId: 'session:' + id,
      frame: { method: 'session/update', params: { update: value } } })
    const finish = (id: string) => update(id, { sessionUpdate: 'prompt_completed', stopReason: 'end_turn' })
    const created = await send({ op: 'room-open', agents: ['claude', 'claude'], text: 'start', cwd: '/project' })
    const { room } = created.result as { room: string }
    finish('s1')
    const { task } = (await send({ op: 'room-add', room, title: 'review', to: 'claude' })).result as { task: string }
    expect((await send({ op: 'room-stop', room })).ok).toBe(true)
    expect((await send({ op: 'room-say', room, to: 'claude-2', text: 'next' })).ok).toBe(true)
    update('s1', { sessionUpdate: 'agent_message_chunk', content: { text: 'late reply' } })
    finish('s1')
    update('s2', { sessionUpdate: 'agent_message_chunk', content: { text: 'fresh reply' } })
    finish('s2')
    expect((await send({ op: 'room-assign', room, task, to: 'claude' })).ok).toBe(true)
    const text = acp.callHive.mock.calls.at(-1)![0].params.prompt[0].text
    expect(text).toContain('fresh reply')
    expect(text).not.toContain('late reply')
    hive.close()
  })

  it('ignores a late submit failure after the same seat has moved on to a new task', async () => {
    const { hive, codex } = fixture()
    const send = (request: unknown) => hive.call(envelope(request))
    let rejectFirst!: (error: Error) => void
    const delayed = new Promise((_, reject) => { rejectFirst = reject })
    codex.call.mockResolvedValueOnce({ thread: { id: 't', cwd: '/project' } })
      .mockResolvedValueOnce({ turn: { id: 'intro' } }).mockReturnValueOnce(delayed)
      .mockResolvedValue({ turn: { id: 'second' } })
    const created = await send({ op: 'room-open', agents: ['codex'], text: 'start', cwd: '/project' })
    const { room } = created.result as { room: string }
    const streamId = codex.openStream.mock.calls[0]![0].streamId
    const frame = (method: string, params: unknown) => hive.consume({ streamId, frame: { method, params } })
    const finish = (id: string) => frame('turn/completed', { turn: { id, status: 'completed' } })
    finish('intro')
    const first = send({ op: 'room-say', room, text: 'first' })
    expect(codex.call).toHaveBeenCalledTimes(3)
    frame('turn/started', { turn: { id: 'first' } })
    finish('first')
    const { task } = (await send({ op: 'room-add', room, title: 'second', to: 'codex' })).result as { task: string }
    rejectFirst(new Error('late response failure'))
    expect((await first).ok).toBe(false)
    frame('item/completed', { turnId: 'second', item: { type: 'agentMessage', text: 'done' } })
    finish('second')
    expect((await send({ op: 'room-assign', room, task, to: 'codex' })).ok).toBe(false)
    expect(codex.call).toHaveBeenCalledTimes(4)
    hive.close()
  })

  it('reopens unfinished tasks in each mode on local removal or guest rebind', async () => {
    await runScenarios(['local removal', 'guest rebind'].map(name => ({ name, run: async () => {
      const feeds = new HiveFeeds()
      const append = vi.spyOn(feeds, 'append')
      const local = (id: string) => ({ key: id + '/s', agent: { id, label: id }, cwd: '/project',
        busy: false, syntheticBypass: false, settingsModes: [], modeChange: 'idle' as const })
      const guest = { host: 'remote', agent: { id: 'dsh', label: 'DSH' } }
      vi.spyOn(feeds, 'remoteAgent').mockReturnValue(guest.agent)
      const submit = vi.fn()
      const prior = name === 'local removal' ? local('claude') : guest
      const room = new Room(feeds, [local('codex'), prior], 'test', true, submit, vi.fn())
      const { task } = await room.add('review', prior.agent.id)
      room.replace(prior.agent.id, prior === guest ? local('claude') : undefined)
      expect(append.mock.calls.map(([, row]) => row)).toContainEqual(expect.objectContaining({
        task, change: { state: 'open', who: null },
      }))
      await room.assign(task, 'codex')
      expect(submit).toHaveBeenLastCalledWith('codex/s', 'review')
    } })))
  })

  it('routes room tasks only to the chosen live adapter and limits permission replies to its own handle', async () => {
    const { hive, codex, acp } = fixture()
    const send = (req: unknown) => hive.call(envelope(req))
    codex.call.mockResolvedValueOnce({ thread: { id: 't', cwd: '/project' }, sandbox: 'workspace-write', approvalPolicy: 'on-request' }).mockResolvedValue({ turn: { id: 'turn' } })
    acp.callHive.mockResolvedValueOnce({ sessionId: 's' }).mockResolvedValue({ accepted: true })
    const created = await send({ op: 'room-open', agents: ['codex', 'claude'], modes: { codex: 'auto', claude: 'default' }, cwd: '/project', text: 'plan' })
    expect(created.ok).toBe(true)
    expect(acp.callHive.mock.calls.map(([req]) => req.method)).toEqual(['session/new', 'dsh/sessionModes', 'dsh/sessionModels'])
    const { room } = created.result as { room: string }
    expect(await send({ op: 'room-add', room, title: 'review', to: 'claude' })).toMatchObject({ ok: true })
    expect(acp.callHive).toHaveBeenCalledWith({ method: 'session/prompt', params: { sessionId: 's', backend: 'claude', prompt: [{ type: 'text', text: 'review' }] } })
    const live = (await send({ op: 'list' })).result as { live: { key: string }[] }
    const respond = (key: string, kind: string) => send({ op: 'permission', key, requestId: 'p', decision: { kind } })
    hive.consumeAcp({ streamId: 'session:s', frame: { method: 'session/request_permission', params: { requestHandle: 'p' } } })
    expect((await respond(live.live[0]!.key, 'allow-once')).ok).toBe(false)
    expect((await respond(live.live[1]!.key, 'allow-always')).ok).toBe(false)
    expect((await respond(live.live[1]!.key, 'allow-once')).ok).toBe(true)
    expect((await respond(live.live[1]!.key, 'allow-once')).ok).toBe(false)
    expect(acp.respond).toHaveBeenCalledTimes(1)
    expect(codex.respond).not.toHaveBeenCalled()
  })

  it('delivers a new Codex session to a second live channel while keeping guests public', async () => {
    const { hive, codex } = fixture()
    const send = (req: unknown) => hive.call(envelope(req))
    const watch = async (node: string, hiveOnly?: boolean) => {
      const controller = new AbortController()
      const stream = hive.watch(envelope({ node, hiveOnly }), controller.signal)[Symbol.asyncIterator]()
      await stream.next()
      await stream.next()
      return {
        close: () => controller.abort(),
        read: async (feed: string, ch = 1) => {
          await send({ op: 'frames', node, frames: [['open', ch, feed, {}]] })
          return ((await stream.next()).value as { frames: unknown[][] }).frames[0]![2]
        },
      }
    }
    const watcher = await watch('watcher')
    const chat = await watch('chat')
    const guest = await watch('guest', true)
    codex.call.mockResolvedValueOnce({ thread: { id: 't', cwd: '/project' } }).mockResolvedValue({ turn: { id: 'turn' } })
    const opened = await send({ op: 'open', backend: 'codex', feed: true, target: { kind: 'create', cwd: '/project' } })
    const { key, feed } = opened.result as { key: string; feed: string }
    expect(await guest.read(feed)).toBeNull()
    expect(await chat.read(feed)).toEqual(expect.arrayContaining([[expect.any(Number), expect.objectContaining({ type: 'host.state', key }), expect.anything()]]))
    expect(await send({ op: 'submit', key, input: { clientMessageId: 'one', text: 'sample' } })).toMatchObject({ result: { accepted: true } })
    guest.close()
    chat.close()
    const retry = await watch('guest', false)
    const resumed = await watch('chat')
    expect(await resumed.read(feed)).toBeNull()
    expect(await send({ op: 'attach', key, feed: true })).toMatchObject({ result: { feed } })
    expect(await retry.read(feed)).toBeNull()
    expect(await resumed.read(feed, 2)).toEqual(expect.any(Array))
    retry.close()
    resumed.close()
    watcher.close()
    hive.close()
  })

  it('keeps additional Hive subscriptions public across reconnects even without a restriction flag', async () => {
    const { hive, acp } = fixture()
    acp.callHive.mockResolvedValueOnce({ sessionId: 'direct' }).mockResolvedValueOnce({ availableModes: [] })
    const opened = await hive.call(envelope({ op: 'open', backend: 'claude', feed: true, target: { kind: 'create', cwd: '/project' } }))
    const feed = (opened.result as { feed: string }).feed
    async function subscribe(node: string, hiveOnly?: boolean) {
      const controller = new AbortController()
      const stream = hive.watch(envelope({ node, hiveOnly }), controller.signal)[Symbol.asyncIterator]()
      await stream.next()
      await stream.next()
      await hive.call(envelope({ op: 'frames', node, frames: [['open', 1, feed, {}]] }))
      const reply = (await stream.next()).value as { frames: unknown[][] }
      controller.abort()
      await stream.return?.()
      return reply.frames[0]![2]
    }
    expect(await subscribe('phone')).toEqual(expect.any(Array))
    expect(await subscribe('neighbour')).toBeNull()
    expect(await subscribe('neighbour', false)).toBeNull()
    expect(await subscribe('phone', true)).toBeNull()
    expect(await subscribe('phone', false)).toBeNull()
    hive.close()
  })

  it('accepts hiveOnly: true on agentBackends/watch and denies private session feeds', async () => {
    const { hive, acp } = fixture()
    acp.callHive.mockResolvedValueOnce({ sessionId: 'secret-chat' }).mockResolvedValueOnce({ availableModes: [] })
    const opened = await hive.call(envelope({ op: 'open', backend: 'claude', feed: true, target: { kind: 'create', cwd: '/project' } }))
    expect(opened.ok).toBe(true)
    const privateFeed = (opened.result as { feed: string }).feed

    const controller = new AbortController()
    const stream = hive.watch(envelope({ node: 'peer-host', hiveOnly: true }), controller.signal)[Symbol.asyncIterator]()
    const hello = (await stream.next()).value as { v: number; node: string }
    expect(hello.v).toBe(1)
    await stream.next() // initial node announcement

    expect(await hive.call(envelope({
      op: 'frames',
      node: 'peer-host',
      frames: [
        ['open', 1, privateFeed, {}],
        ['open', 2, `${hello.node}/hive`, {}],
      ],
    }))).toMatchObject({ ok: true })

    const denied = (await stream.next()).value as { frames: unknown[][] }
    expect(denied.frames).toContainEqual(['data', 1, null])
    const hiveData = denied.frames.find(f => f[0] === 'data' && f[1] === 2)
      ?? ((await stream.next()).value as { frames: unknown[][] }).frames.find(f => f[0] === 'data' && f[1] === 2)
    expect(hiveData).toBeDefined()
    expect(Array.isArray(hiveData![2])).toBe(true)
    expect(hiveData![2]).toMatchObject([[expect.any(Number), { here: { sessions: [] } }, expect.anything()]])

    controller.abort()
    await stream.return?.()
    hive.close()
  })

  it('reports probed ACP versions in list responses', async () => {
    const { hive, acp } = fixture(true, ['opencode'])
    acp.backendVersions.mockResolvedValueOnce({ opencode: '2.7.0' })
    expect(await hive.call(envelope({ op: 'list' }))).toMatchObject({
      ok: true,
      result: { backends: [{ id: 'codex' }, { id: 'acp:opencode', version: '2.7.0', installed: true }] },
    })
    acp.backendVersions.mockRejectedValueOnce(new Error('probe failed'))
    const fallback = await hive.call(envelope({ op: 'list' }))
    expect(fallback).toMatchObject({ ok: true, result: { backends: [{ id: 'codex' }, { id: 'acp:opencode' }] } })
    expect(JSON.stringify(fallback)).not.toContain('"version"')
    hive.close()
  })

  it('exposes and switches ACP models and efforts over Hive', async () => {
    interface WireOption { id: string; label: string; group?: string; groupName?: string; efforts?: { id: string; label: string }[] }
    interface WireCapabilities {
      models?: { current?: string; options: WireOption[] }
      effort?: { current: string | null; levels: { id: string; label: string }[] }
      modes?: unknown
      syntheticBypass?: boolean
    }
    interface Reply { ok: boolean; result?: unknown; error?: { code: string; message: string } }
    const { hive, acp } = fixture(true, ['opencode'])
    let current = 'm2'
    let effort: string | undefined = 'low'
    const catalog = () => ({
      current: { provider: 'opencode', model: current, ...(effort === undefined ? {} : { reasoningEffort: effort }) },
      routable: true,
      failures: [],
      groups: [{
        id: 'opencode',
        name: 'OpenCode',
        models: [
          { id: 'm1', name: 'Model One' },
          {
            id: 'm2',
            name: 'Model Two',
            ...(current === 'm2'
              ? { reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' } }
              : {}),
          },
        ],
      }],
    })
    acp.callHive.mockImplementation(async (input: unknown) => {
      const { method, params = {} } = input as { method: string; params?: Record<string, unknown> }
      if (method === 'session/new') return { sessionId: 's' }
      if (method === 'dsh/sessionModes') return {}
      if (method === 'dsh/sessionModels') return catalog()
      if (method === 'dsh/selectModel') {
        if (params.model === 'missing') throw new Error('The selected OpenCode model is unavailable on this Host.')
        if (params.model !== current) {
          current = String(params.model)
          effort = undefined
        }
        if (params.reasoningEffort !== undefined) effort = String(params.reasoningEffort)
        return { selected: { provider: 'opencode', model: current, ...(effort === undefined ? {} : { reasoningEffort: effort }) } }
      }
      if (method === 'session/prompt') return { accepted: true }
      return {}
    })
    const send = (request: unknown) => hive.call(envelope(request)) as Promise<Reply>
    const key = 'acp:opencode/s'
    const opened = await send({ op: 'open', backend: 'acp:opencode', lang: 'zh', feed: true, target: { kind: 'create', cwd: '/project' } })
    expect(opened).toMatchObject({ ok: true, result: { key } })
    const openCaps = (opened.result as { capabilities: WireCapabilities }).capabilities
    expect(openCaps).toMatchObject({
      models: {
        current: 'm2',
        options: [
          { id: 'm1', label: 'Model One', group: 'opencode', groupName: 'OpenCode', efforts: [] },
          {
            id: 'm2', label: 'Model Two', group: 'opencode', groupName: 'OpenCode',
            efforts: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }],
          },
        ],
      },
      effort: { current: 'low', levels: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }] },
    })
    expect(acp.callHive).toHaveBeenCalledWith({ method: 'dsh/sessionModels', params: { sessionId: 's', backend: 'opencode' } })
    const attached = await send({ op: 'attach', key, feed: true })
    expect(attached).toMatchObject({ ok: true, result: { capabilities: { models: { current: 'm2' } } } })

    const menu = await send({ op: 'model-menu', backend: 'acp:opencode', discover: true, refresh: true, lang: 'zh' })
    expect(menu).toMatchObject({
      ok: true,
      result: {
        models: { options: [{ id: 'm1' }, { id: 'm2' }] },
        effort: { levels: [{ id: 'low' }, { id: 'high' }] },
      },
    })
    expect(menu.result).not.toHaveProperty('models.current')
    expect((await send({ op: 'model-menu', backend: 'acp:unknown' })).result).toEqual({})

    const caps = await send({ op: 'capabilities', key })
    expect(caps).toMatchObject({
      ok: true,
      result: {
        models: { current: 'm2' },
        effort: { current: 'low' },
        modes: { current: 'default' },
      },
    })
    expect(caps.result).not.toHaveProperty('capabilities')

    const switched = await send({ op: 'model', key, model: 'm1' })
    expect(switched).toMatchObject({
      ok: true,
      result: {
        kind: 'switched',
        models: { current: 'm1' },
        effort: { current: null, levels: [] },
      },
    })
    expect(acp.callHive).toHaveBeenCalledWith({
      method: 'dsh/selectModel',
      params: { sessionId: 's', backend: 'opencode', model: 'm1' },
    })
    expect(await send({ op: 'attach', key, feed: true })).toMatchObject({
      ok: true,
      result: { capabilities: { models: { current: 'm1' }, effort: { current: null, levels: [] } } },
    })

    current = 'm2'
    effort = undefined
    const refreshed = await send({ op: 'capabilities', key, refreshModels: true })
    expect(refreshed).toMatchObject({ ok: true, result: { models: { current: 'm2' }, effort: { current: null } } })
    const refreshedMenu = (await send({ op: 'model-menu', backend: 'acp:opencode' })).result as {
      models: { options: { id: string }[] }
      effort: { levels: { id: string }[] }
    }
    expect(refreshedMenu.models.options.map(option => option.id)).toEqual(['m1', 'm2'])
    expect(refreshedMenu).toMatchObject({
      effort: { levels: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }] },
    })

    const changedEffort = await send({ op: 'effort', key, effort: 'high' })
    expect(changedEffort).toMatchObject({
      ok: true,
      result: { effort: { current: 'high', levels: [{ id: 'low' }, { id: 'high' }] } },
    })
    expect(acp.callHive).toHaveBeenCalledWith({
      method: 'dsh/selectModel',
      params: { sessionId: 's', backend: 'opencode', model: 'm2', reasoningEffort: 'high' },
    })
    const beforeNull = acp.callHive.mock.calls.length
    expect(await send({ op: 'effort', key, effort: null })).toMatchObject({ ok: true, result: {} })
    expect(acp.callHive.mock.calls.length).toBe(beforeNull)

    const failed = await send({ op: 'model', key, model: 'missing' })
    expect(failed).toMatchObject({ ok: false, error: { code: 'unsupported' } })
    expect(await send({ op: 'model', key, model: 'm2', extra: true })).toMatchObject({
      ok: false, error: { code: 'unsupported' },
    })
    hive.close()
  })

  it('publishes host.state when a switch changes capabilities without an adapter notification', async () => {
    const { hive, acp } = fixture(true, ['opencode'])
    let current = 'm2'
    let effort: string | undefined = 'low'
    acp.callHive.mockImplementation(async (input: unknown) => {
      const { method, params = {} } = input as { method: string; params?: Record<string, unknown> }
      if (method === 'session/new') return { sessionId: 's' }
      if (method === 'dsh/sessionModes') return {}
      if (method === 'dsh/sessionModels') return acpModelCatalog(current, effort)
      if (method === 'dsh/selectModel') {
        current = String(params.model)
        effort = undefined
        return { selected: { provider: 'opencode', model: current } }
      }
      return {}
    })
    const send = (request: unknown) => hive.call(envelope(request))
    const opened = await send({ op: 'open', backend: 'acp:opencode', feed: true, target: { kind: 'create', cwd: '/project' } })
    expect(opened).toMatchObject({ ok: true, result: { capabilities: { models: { current: 'm2' } } } })
    const { key, feed } = opened.result as { key: string; feed: string }
    expect(await send({ op: 'model', key, model: 'm1' })).toMatchObject({
      ok: true, result: { kind: 'switched', models: { current: 'm1' }, effort: { current: null, levels: [] } },
    })

    const controller = new AbortController()
    const stream = hive.watch(envelope({ node: 'phone' }), controller.signal)[Symbol.asyncIterator]()
    await stream.next()
    await stream.next()
    expect(await send({ op: 'frames', node: 'phone', frames: [['open', 1, feed, {}]] })).toMatchObject({ ok: true })
    const batch = (await stream.next()).value as {
      frames: [string, number, [number, { type?: string; key?: string; capabilities?: { models?: { current?: string } } }][]][]
    }
    const states = batch.frames[0]![2].map(([, row]) => row).filter(row => row.type === 'host.state')
    expect(states.at(-1)).toMatchObject({
      key,
      capabilities: { models: { current: 'm1' }, effort: { current: null, levels: [] } },
    })
    controller.abort()
    await stream.return?.()
    hive.close()
  })

  it('falls back to the adapter selection when an effort refresh returns the old catalog', async () => {
    const { hive, acp } = fixture(true, ['opencode'])
    let current = 'm2'
    let effort: string | undefined = 'low'
    let stale: { current: string; effort?: string } | undefined
    acp.callHive.mockImplementation(async (input: unknown) => {
      const { method, params = {} } = input as { method: string; params?: Record<string, unknown> }
      if (method === 'session/new') return { sessionId: 's' }
      if (method === 'dsh/sessionModes') return {}
      if (method === 'dsh/sessionModels') {
        if (stale) {
          const old = stale
          stale = undefined
          return acpModelCatalog(old.current, old.effort)
        }
        return acpModelCatalog(current, effort)
      }
      if (method === 'dsh/selectModel') {
        if (params.reasoningEffort !== undefined) {
          stale = { current, effort }
          effort = String(params.reasoningEffort)
        }
        return { selected: { provider: 'opencode', model: current, ...(effort === undefined ? {} : { reasoningEffort: effort }) } }
      }
      return {}
    })
    const send = (request: unknown) => hive.call(envelope(request))
    const opened = await send({ op: 'open', backend: 'acp:opencode', feed: true, target: { kind: 'create', cwd: '/project' } })
    expect(opened).toMatchObject({
      ok: true,
      result: { capabilities: { models: { current: 'm2' }, effort: { current: 'low' } } },
    })
    const { key } = opened.result as { key: string }
    expect(await send({ op: 'effort', key, effort: 'high' })).toMatchObject({
      ok: true,
      result: { effort: { current: 'high', levels: [{ id: 'low' }, { id: 'high' }] } },
    })
    expect(await send({ op: 'capabilities', key })).toMatchObject({
      ok: true, result: { effort: { current: 'high', levels: [{ id: 'low' }, { id: 'high' }] } },
    })
    hive.close()
  })

  it('refuses to write model state after the session closes during a switch', async () => {
    const { hive, acp } = fixture(true, ['opencode'])
    let resolveSelect: ((value: unknown) => void) | undefined
    const selected = new Promise(resolve => { resolveSelect = resolve })
    acp.callHive.mockImplementation(async (input: unknown) => {
      const { method } = input as { method: string }
      if (method === 'session/new') return { sessionId: 's' }
      if (method === 'dsh/sessionModes') return {}
      if (method === 'dsh/sessionModels') return acpModelCatalog('m2', 'low')
      if (method === 'dsh/selectModel') return selected
      return {}
    })
    const send = (request: unknown) => hive.call(envelope(request))
    const opened = await send({ op: 'open', backend: 'acp:opencode', feed: true, target: { kind: 'create', cwd: '/project' } })
    const { key } = opened.result as { key: string }
    const pending = send({ op: 'model', key, model: 'm1' })
    await vi.waitFor(() => expect(acp.callHive).toHaveBeenCalledWith({
      method: 'dsh/selectModel', params: { sessionId: 's', backend: 'opencode', model: 'm1' },
    }))
    expect(await send({ op: 'close', key })).toMatchObject({ ok: true })
    resolveSelect?.({ selected: { provider: 'opencode', model: 'm1' } })
    expect(await pending).toMatchObject({ ok: false, error: { code: 'unsupported' } })
    expect(acp.callHive.mock.calls.filter(([req]) => (req as { method: string }).method === 'dsh/sessionModels')).toHaveLength(1)
    hive.close()
  })
})
