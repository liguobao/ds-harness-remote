import { RemoteSessionTools, type RemoteToolConnection } from '../src/remote-session-tools.js'
import { acpCwdWorkspaceId } from '../src/acp/virtual-catalog.js'
import type { ConnectedRemote } from '../src/client-runtime-contract.js'
import { AGENT_ACP_TRANSFER_CHUNK_BYTES, createEvent, encodeMessage, MAX_SECURE_MESSAGE_BYTES, SecureMessageCodec } from '@ds-harness-remote/protocol'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { ACP_HISTORY_LOAD_TIMEOUT_MS } from '../src/acp/history-events.js'
import { PiAcpClient } from '../src/acp/adapters/pi-process.js'
import { AcpRemoteGateway } from '../src/acp/gateway.js'
import { BackendProbeCache } from '../src/acp/backend-probe-cache.js'
import { sliceAcpHistoryEvents } from '../src/acp/history-pagination.js'
import { AcpWorkspaceStore } from '../src/acp/workspace-store.js'
import { HiveHost } from '../src/hive/host.js'
import * as transcripts from '../src/acp/adapters/antigravity/transcript-loader.js'
import { AntigravityAcpError } from '../src/acp/adapters/antigravity-process.js'
import { attachSessionUpstreamFailure } from '../src/session-upstream-failure.js'
import { CursorAcpError, type CursorAcpInbound, type CursorAcpLike } from '../src/acp/adapters/cursor-process.js'
import { OpencodeAcpError } from '../src/acp/adapters/opencode-process.js'
import { resolveConfig } from '../src/config.js'
import { RpcError, safeErrorCode } from '../src/safe-error.js'
import type { SafeLogger } from '../src/logging.js'

function silentLogger(): SafeLogger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as SafeLogger
}

function readyAcp(): CursorAcpLike {
  return {
    start: vi.fn(async () => undefined),
    isReady: () => true,
    call: vi.fn(async () => ({})),
    respond: vi.fn(async () => undefined),
    respondError: vi.fn(async () => undefined),
    onInbound: () => () => undefined,
    onUnavailable: () => () => undefined,
    close: vi.fn(async () => undefined),
  }
}

describe('AcpRemoteGateway', () => {
  it('allows new sessions only in a home workspace confirmed by the same Host backend', async () => {
    const cwd = await realpath(homedir())
    const store = new AcpWorkspaceStore()
    await store.upsertWorkspace('cursor', cwd)
    let catalogued = false
    const adapter = readyAcp()
    adapter.call = vi.fn(async method => method === 'session/list'
      ? { sessions: catalogued ? [{ sessionId: 'saved', cwd }] : [] }
      : { sessionId: randomUUID() })
    const gateway = new AcpRemoteGateway({
      enabled: true, backends: ['cursor', 'claude'].map(id => ({ id, enabled: true, command: 'fixture', args: [] })),
    }, silentLogger(), () => adapter, undefined, undefined, undefined, store)
    await gateway.start()
    const start = (backend: string) => gateway.call('owner', { method: 'session/new', params: { backend, cwd } })
    try {
      await expect(start('claude')).rejects.toMatchObject({ code: 'CURSOR_PATH_NOT_ALLOWED' })
      await expect(start('cursor')).resolves.toMatchObject({ sessionId: expect.any(String) })
      await expect(gateway.call('owner', { method: 'dsh/workspaceCreate', params: { backend: 'cursor', path: cwd } }))
        .rejects.toMatchObject({ code: 'CURSOR_PATH_NOT_ALLOWED' })
      await store.deleteWorkspace('cursor', cwd)
      catalogued = true
      await expect(start('cursor')).rejects.toMatchObject({ code: 'CURSOR_PATH_NOT_ALLOWED' })
      await expect(start('claude')).resolves.toMatchObject({ sessionId: expect.any(String) })
      expect(vi.mocked(adapter.call).mock.calls.filter(([method]) => method === 'session/new')).toHaveLength(2)
    } finally { await gateway.close() }
  })

  it('passes Host-configured MCP servers only to Hive sessions through the authenticated ACP peer', async () => {
    const cwd = await realpath(process.cwd())
    const backend = 'claude'
    const servers = [{ name: 'local', command: 'fixture', args: [], env: [] }]
    const adapter = readyAcp()
    adapter.call = vi.fn(async method => method === 'session/list' ? { sessions: [{ sessionId: 'saved', cwd }] } : { sessionId: randomUUID() })
    const gateway = new AcpRemoteGateway({ enabled: true, backends: [{ id: backend, enabled: true, command: 'fixture', args: [] }] },
      silentLogger(), () => adapter)
    vi.stubEnv('DSH_REMOTE_HIVE_MCP_SERVERS', JSON.stringify(servers))
    try {
      await gateway.start()
      const peer = gateway.createPeer({ connectionId: 'phone', peerDeviceId: 'device' } as never, async () => undefined)!
      const input = { method: 'session/new', params: { cwd, backend } }
      await peer.callHive(input)
      await peer.call(input)
      await expect(peer.callHive({ ...input, params: { cwd, backend, mcpServers: servers } })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
      expect(vi.mocked(adapter.call).mock.calls.filter(([method]) => method === 'session/new').map(([, params]) => params))
        .toEqual([{ cwd, mcpServers: servers }, { cwd, mcpServers: [] }])
    } finally {
      vi.unstubAllEnvs()
      await gateway.close()
    }
  })

  it('discovers Cursor desktop-only workspaces and respects deleted workspace tombstones', async () => {
    const cwd = await realpath(process.cwd())
    const adapter = readyAcp()
    let catalogUnsupported = false
    adapter.call = vi.fn(async () => {
      if (catalogUnsupported) {
        const error = new CursorAcpError('CURSOR_UPSTREAM_ERROR', 'Method not found')
        attachSessionUpstreamFailure(error, { code: -32601, message: 'Method not found' })
        throw error
      }
      return { sessions: [] }
    })
    adapter.listWorkspaces = vi.fn(async () => [cwd, cwd, join(cwd, 'missing')])
    const store = new AcpWorkspaceStore()
    const gateway = new AcpRemoteGateway({ enabled: true, backends: [{ id: 'cursor', enabled: true, command: 'fixture', args: ['acp'] }] },
      silentLogger(), () => adapter, undefined, undefined, undefined, store)
    await gateway.start()
    try {
      const list = () => gateway.call('owner', { method: 'dsh/workspaceList', params: { backend: 'cursor' } })
      expect(await list()).toEqual([{ path: cwd, title: cwd.split(/[\\/]/).at(-1) }])
      catalogUnsupported = true
      expect(await list()).toEqual([{ path: cwd, title: cwd.split(/[\\/]/).at(-1) }])
      await store.deleteWorkspace('cursor', cwd)
      expect(await list()).toEqual([])
    } finally { await gateway.close() }
  })

  it('does not turn Cursor catalog failures into successful empty workspace lists', async () => {
    await runScenarios(['CURSOR_REQUEST_TIMEOUT', 'CURSOR_EXITED', 'CURSOR_UPSTREAM_ERROR'].map(code => ({ name: code, run: async () => {
      const adapter = readyAcp()
      adapter.call = vi.fn(async () => { throw new CursorAcpError(code, 'Catalog failed') })
      const gateway = new AcpRemoteGateway({ enabled: true, backends: [{ id: 'cursor', enabled: true, command: 'fixture', args: ['acp'] }] },
        silentLogger(), () => adapter)
      await gateway.start()
      try {
        await expect(gateway.call('owner', { method: 'dsh/workspaceList', params: { backend: 'cursor' } })).rejects.toMatchObject({ code })
      } finally { await gateway.close() }
    } })))
  })

  it('routes ACP session tools across temporary peers with workspace checks and one dispatch per operation', async () => {
    const cwd = await realpath(process.cwd())
    const backend = 'claude'
    let finish!: () => void
    const turn = new Promise<void>(resolve => { finish = resolve })
    const history = [{ seq: 1, type: 'user/message', data: {} }, { seq: 2, type: 'assistant/message', data: {} }]
    const adapter = { ...readyAcp(), history: async () => history }
    let inbound!: (message: CursorAcpInbound) => void
    adapter.onInbound = listener => { inbound = listener; return () => undefined }
    adapter.call = vi.fn(async method => {
      if (method === 'session/list') return { sessions: [{ sessionId: 'saved', cwd }] }
      if (method === 'session/new' || method === 'session/load') return { sessionId: 'new' }
      if (method === 'session/prompt') { await turn; return { stopReason: 'cancelled' } }
      if (method === 'session/cancel') finish()
      return {}
    })
    const gateway = new AcpRemoteGateway({ enabled: true, backends: [{ id: backend, enabled: true, command: 'fixture', args: [] }] },
      silentLogger(), () => adapter)
    await gateway.start()
    let connections = 0
    let supported = true
    let loseSendReply = false
    const connect: RemoteToolConnection = async (_host, signal, query) => {
      const connectionId = String(++connections)
      const peer = gateway.createPeer({ connectionId, peerDeviceId: 'device' } as never, async () => undefined)!
      const rpc = async (method: string, params: unknown) => {
        switch (method) {
          case 'agent.acp.call': {
            const result = await peer.call(params)
            if (loseSendReply && (params as { method: string }).method === 'session/prompt') throw new Error('Lost response')
            return result
          }
          case 'agent.acp.transfer.open': return peer.openTransfer(params)
          case 'agent.acp.transfer.chunk': return peer.appendTransfer(params)
          case 'agent.acp.transfer.commit': return peer.commitTransfer(params)
          case 'agent.acp.transfer.close': return peer.closeTransfer(params)
          default: throw new Error('Unexpected method')
        }
      }
      try { return await query({ client: { rpc }, features: { claude: true, acpSessionTools: supported } } as unknown as ConnectedRemote, signal) }
      finally { await peer.closeAll() }
    }
    const tools = new RemoteSessionTools(connect)
    const signal = new AbortController().signal
    const workspace = { hostId: 'host', backend, workspaceId: acpCwdWorkspaceId(cwd, backend) }
    const session = { ...workspace, sessionId: 'claude:new' }
    try {
      expect(await tools.run('remote_list_sessions', workspace, signal)).toMatchObject({ sessions: [{ sessionId: 'claude:saved' }] })
      const create = { ...workspace, operationId: 'create_session_0001' }
      supported = false
      await expect(tools.run('remote_create_session', create, signal)).rejects.toThrow()
      supported = true
      expect(await tools.run('remote_create_session', create, signal)).toMatchObject({ ...session, status: 'accepted' })
      // The adapter has not listed the empty session. The Host knows its creation cwd.
      const send = { ...session, operationId: 'send_message_0001', message: 'test' }
      for (const method of ['dsh/sessionStatus', 'session/prompt', 'session/cancel', 'dsh/sessionHistory']) {
        const params = { backend, sessionId: 'new', workspacePath: cwd + '/other',
          ...(method === 'session/prompt' ? { prompt: [{ type: 'text', text: 'test' }] } : {}) }
        await expect(gateway.call('other', { method, params })).rejects.toMatchObject({ code: 'ACP_WORKSPACE_UNAVAILABLE' })
      }
      await expect(tools.run('remote_send_message', { ...send, mode: 'steer' }, signal)).rejects.toThrow('ACP_STEER_UNSUPPORTED')
      const results = await Promise.all([tools.run('remote_send_message', send, signal), tools.run('remote_send_message', send, signal)])
      expect(results[0]).toMatchObject({ status: 'accepted' })
      expect(results[1]).toEqual(results[0])
      expect(vi.mocked(adapter.call).mock.calls.filter(([method]) => method === 'session/prompt')).toHaveLength(1)
      const beforeWait = connections
      const wait = { targets: [session, { ...workspace, sessionId: 'claude:saved' }], timeoutMs: 0 }
      expect(await tools.run('remote_wait_sessions', wait, signal)).toMatchObject({ sessions: [{ status: 'running' }, { status: 'idle' }] })
      expect(connections).toBe(beforeWait + 1)
      inbound({ kind: 'request', id: 17, method: 'session/request_permission', params: {
        sessionId: 'new', options: [{ kind: 'allow_once', optionId: 'allow' }, { kind: 'reject_once', optionId: 'deny' }],
      } })
      await vi.waitFor(async () => {
        expect(await tools.run('remote_wait_sessions', { targets: [session], timeoutMs: 0 }, signal))
          .toMatchObject({ sessions: [{ status: 'needs_user_input' }] })
      })
      expect(adapter.respond).not.toHaveBeenCalled()
      expect(await tools.run('remote_interrupt_session', { ...session, operationId: 'interrupt_message_01' }, signal)).toMatchObject({ status: 'accepted' })
      const page = await tools.run('remote_read_session', { ...session, maxMessages: 1 }, signal) as { nextCursor: unknown }
      expect(page).toMatchObject({ records: [{ seq: 2 }], status: 'idle', hasMore: true })
      expect(await tools.run('remote_read_session', { ...session, cursor: page.nextCursor }, signal)).toMatchObject({ records: [{ seq: 1 }], hasMore: false })
      loseSendReply = true
      const uncertain = { ...send, operationId: 'send_message_0002' }
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(await tools.run('remote_send_message', uncertain, signal)).toMatchObject({ status: 'unknown' })
      }
      expect(vi.mocked(adapter.call).mock.calls.filter(([method]) => method === 'session/prompt')).toHaveLength(2)
    } finally { finish(); await gateway.close() }
  })

  it.each(['cursor', 'antigravity'] as const)('resolves %s upload roots only for a live peer, matching backend and session owner', async backend => {
    const cwd = await realpath(process.cwd())
    const adapter = readyAcp()
    adapter.call = vi.fn(async () => ({ sessionId: 'upload-session' }))
    const config = { enabled: true, backends: [{ id: backend, enabled: true, command: 'fixture', args: [] }] }
    const gateway = new AcpRemoteGateway(config, silentLogger(), () => adapter)
    await gateway.start()
    const owner = gateway.createPeer({ connectionId: 'owner', peerDeviceId: 'a' } as never, async () => undefined)!
    gateway.createPeer({ connectionId: 'other', peerDeviceId: 'b' } as never, async () => undefined)
    const sessionId = `${backend}:upload-session`
    try {
      await gateway.call('owner', { method: 'session/new', params: { backend, cwd } })
      await expect(gateway.resolveUploadWorkspace('owner', sessionId)).resolves.toBe(cwd)
      if (backend === 'antigravity') await expect(gateway.resolveUploadWorkspace('owner', 'acp:upload-session')).resolves.toBe(cwd)
      await expect(gateway.resolveUploadWorkspace('other', sessionId)).rejects.toThrow()
      await expect(gateway.resolveUploadWorkspace('owner', 'claude:upload-session')).rejects.toThrow()
      await expect(gateway.resolveUploadWorkspace('owner', `${backend}:unknown`)).rejects.toThrow()
      await owner.closeAll()
      await expect(gateway.resolveUploadWorkspace('owner', sessionId)).rejects.toThrow()
      await expect(gateway.resolveUploadWorkspace('other', sessionId)).resolves.toBe(cwd)
      await gateway.reconfigure({ enabled: false, backends: [] })
      await expect(gateway.resolveUploadWorkspace('other', sessionId)).rejects.toThrow()
    } finally { await gateway.close() }
  })

  it('does not restore session ownership from new/load results after disconnect, replacement or shutdown', async () => {
    const cwd = await realpath(process.cwd())
    await runScenarios((['cursor', 'pi', 'opencode'] as const).flatMap(backend =>
      (['session/new', 'session/load'] as const).flatMap(method =>
        (['disconnect', 'replace', 'close'] as const).map(transition => ({ name: `${backend}: ${method} / ${transition}`, run: async () => {
          let entered!: () => void, release!: () => void
          const blocked = new Promise<void>(resolve => { entered = resolve })
          const gate = new Promise<void>(resolve => { release = resolve })
          const previous = readyAcp(), next = readyAcp()
          previous.call = vi.fn(async current => {
            if (current === 'session/list') return { sessions: [{ sessionId: 'saved', cwd }] }
            if (current === method) { entered(); await gate }
            return { sessionId: 'saved' }
          })
          const initial = { enabled: true, backends: [{ id: backend, enabled: true, command: 'previous', args: [] }] }
          const gateway = new AcpRemoteGateway(initial, silentLogger(), binary => binary === 'previous' ? previous : next)
          await gateway.start()
          let finishClose!: () => void
          const closeGate = new Promise<void>(resolve => { finishClose = resolve })
          const peer = gateway.createPeer({ connectionId: 'owner', peerDeviceId: 'device' } as never, async event => {
            if (event === 'agent.acp.stream.closed') await closeGate
          })!
          if (transition === 'disconnect') await peer.openStream({ streamId: 'existing', sessionId: 'saved' })
          const pending = gateway.call('owner', { method, params: method === 'session/new' ? { backend, cwd } : { backend, sessionId: 'saved' } })
            .then(result => ({ result, error: undefined }), error => ({ result: undefined, error }))
          let closing: Promise<void> | undefined
          try {
            await blocked
            if (transition === 'disconnect') closing = peer.closeAll()
            else if (transition === 'close') await gateway.close()
            else await gateway.reconfigure({ ...initial, backends: [{ ...initial.backends[0]!, command: 'next' }] })
            release()
            expect((await pending).error).toBeDefined()
            const state = gateway as unknown as { sessionOwners: Map<string, string>; sessionCwds: Map<string, unknown> }
            expect(state.sessionOwners.get('saved')).not.toBe('owner')
            if (transition !== 'disconnect') expect(state.sessionCwds.has('saved')).toBe(false)
          } finally { release(); finishClose(); await closing; await pending; await gateway.close() }
        } })))),
    )
  })

  it('keeps late prompt completion from a retired backend out of a replacement turn', async () => {
    const cwd = await realpath(process.cwd())
    let finishOld!: (value: unknown) => void, finishNew!: (value: unknown) => void
    const previous = readyAcp(), next = readyAcp()
    previous.call = vi.fn(async method => method === 'session/new' ? { sessionId: 'saved' }
      : new Promise(resolve => { finishOld = resolve }))
    next.call = vi.fn(async method => method === 'session/new' ? { sessionId: 'saved' }
      : new Promise(resolve => { finishNew = resolve }))
    const initial = { enabled: true, backends: [{ id: 'cursor', enabled: true, command: 'previous', args: [] }] }
    const gateway = new AcpRemoteGateway(initial, silentLogger(), binary => binary === 'previous' ? previous : next)
    await gateway.start()
    const publish = vi.fn(async () => undefined)
    gateway.createPeer({ connectionId: 'owner', peerDeviceId: 'device' } as never, publish)
    const prompt = { method: 'session/prompt', params: { backend: 'cursor', sessionId: 'saved', prompt: [{ type: 'text', text: 'hello' }] } }
    try {
      await gateway.call('owner', { method: 'session/new', params: { backend: 'cursor', cwd } })
      await gateway.call('owner', prompt)
      await gateway.reconfigure({ ...initial, backends: [{ ...initial.backends[0]!, command: 'next' }] })
      await gateway.call('owner', { method: 'session/new', params: { backend: 'cursor', cwd } })
      await expect(gateway.call('owner', prompt)).resolves.toMatchObject({ accepted: true })
      publish.mockClear()
      finishOld({ stopReason: 'end_turn' })
      await new Promise(resolve => setImmediate(resolve))
      expect(publish).not.toHaveBeenCalled()
      await expect(gateway.call('owner', prompt)).rejects.toMatchObject({ code: 'PROMPT_IN_PROGRESS' })
      finishNew({ stopReason: 'end_turn' })
      await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('agent.acp.frame', expect.objectContaining({
        frame: { method: 'session/update', params: { sessionId: 'saved', update: { sessionUpdate: 'prompt_completed', stopReason: 'end_turn', turnId: expect.any(String) } } },
      })))
    } finally { finishOld?.({}); finishNew?.({}); await gateway.close() }
  })

  it('distinguishes new OpenCode placeholders from saved conversations and loads before a cold prompt', async () => {
    const cwd = await realpath(process.cwd())
    const backend = 'opencode'
    const title = 'New session - 2026-01-01T00:00:00.000Z'
    const calls: string[] = []
    const acp = Object.assign(readyAcp(), { isSessionLoaded: () => false })
    acp.call = vi.fn(async method => {
      calls.push(method)
      if (method === 'session/list') return { sessions: ['empty', 'saved'].map(sessionId => ({ sessionId, cwd, title })) }
      if (method === 'session/new') return { sessionId: 'empty' }
      if (method === 'session/prompt') return { stopReason: 'end_turn' }
      return {}
    })
    const gateway = new AcpRemoteGateway({ enabled: true, backends: [{ id: backend, enabled: true, command: 'fixture', args: [] }] },
      silentLogger(), () => acp)
    await gateway.start()
    try {
      await gateway.call('phone', { method: 'session/new', params: { backend, cwd } })
      const list = () => gateway.call('phone', { method: 'dsh/sessionList', params: { backend, path: cwd } })
      await expect(list()).resolves.toMatchObject({
        items: [{ conversationId: 'empty', title: '' }, { conversationId: 'saved', title }],
        pinnedSessionIds: [],
      })
      await gateway.call('phone', { method: 'session/prompt', params: { backend, sessionId: 'saved', prompt: [{ type: 'text', text: 'test' }] } })
      expect(calls.filter(method => method === 'session/load' || method === 'session/prompt')).toEqual(['session/load', 'session/prompt'])
    } finally { await gateway.close() }
  })

  it('allows archive immediately after cancelling a cold OpenCode preparation without forwarding the prompt', async () => {
    const cwd = await realpath(process.cwd())
    const backend = 'opencode'
    const params = { backend, sessionId: 'saved' }
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    const archiveSession = vi.fn(async () => undefined)
    const acp = Object.assign(readyAcp(), { isSessionLoaded: () => false, archiveSession })
    acp.call = vi.fn(async method => {
      if (method === 'session/list') return { sessions: [{ ...params, cwd }] }
      if (method === 'session/load') await blocked
      return {}
    })
    const gateway = new AcpRemoteGateway({ enabled: true, backends: [{ id: backend, enabled: true, command: 'fixture', args: [] }] },
      silentLogger(), () => acp)
    await gateway.start()
    try {
      const prompt = gateway.call('phone', { method: 'session/prompt', params: { ...params, prompt: [{ type: 'text', text: 'test' }] } })
      await vi.waitFor(() => expect(vi.mocked(acp.call).mock.calls.some(([method]) => method === 'session/load')).toBe(true))
      const archive = () => gateway.call('phone', { method: 'dsh/sessionArchive', params })
      await expect(archive()).rejects.toMatchObject({ code: 'ACP_SESSION_BUSY' })
      await gateway.call('phone', { method: 'session/cancel', params: { sessionId: 'saved' } })
      await expect(archive()).resolves.toMatchObject({ archived: true })
      expect(archiveSession).toHaveBeenCalledTimes(1)
      await expect(prompt).resolves.toMatchObject({ accepted: false, stopReason: 'cancelled' })
      release()
      await new Promise(resolve => setImmediate(resolve))
      expect(vi.mocked(acp.call).mock.calls.some(([method]) => method === 'session/prompt' || method === 'session/cancel')).toBe(false)
    } finally { release(); await gateway.close() }
  })

  it('archives OpenCode natively with trusted authority and fences active turns, concurrent writes and backend replacement', async () => {
    const cwd = await realpath(process.cwd())
    let release!: () => void
    let archived = false
    const archiveSession = vi.fn(async () => { await new Promise<void>(resolve => { release = resolve }); archived = true })
    const acp = Object.assign(readyAcp(), { archiveSession, isSessionArchived: async () => archived, history: vi.fn(async () => []) })
    let finish!: (value: unknown) => void
    acp.call = vi.fn(async method => method === 'session/list' ? { sessions: [{ sessionId: 'saved', cwd, archived }] }
      : method === 'session/prompt' ? new Promise(resolve => { finish = resolve }) : {})
    const gateway = new AcpRemoteGateway({ enabled: true, backends: [{ id: 'opencode', enabled: true, command: 'fixture', args: [] }] }, silentLogger(), () => acp)
    await gateway.start()
    const publishArchive = vi.fn(async () => undefined)
    gateway.createPeer({ connectionId: 'reader', peerDeviceId: 'same-account-device' } as never, publishArchive)
    const archive = { method: 'dsh/sessionArchive', params: { backend: 'opencode', sessionId: 'saved' } }
    const prompt = { method: 'session/prompt', params: { backend: 'opencode', sessionId: 'saved', prompt: [{ type: 'text', text: 'hello' }] } }
    try {
      await expect(gateway.call('reader', { ...archive, params: { backend: 'opencode', sessionId: 'unknown' } })).rejects.toMatchObject({ code: 'ACP_WORKSPACE_UNAVAILABLE' })
      await expect(gateway.call('reader', { ...archive, params: { backend: 'pi', sessionId: 'saved' } })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
      await gateway.call('owner', { method: 'session/load', params: { backend: 'opencode', sessionId: 'saved' } })
      await gateway.call('owner', prompt)
      await expect(gateway.call('reader', archive)).rejects.toMatchObject({ code: 'ACP_SESSION_BUSY' })
      expect(archiveSession).not.toHaveBeenCalled()
      finish({ stopReason: 'end_turn' })
      await new Promise(resolve => setImmediate(resolve))
      const pending = gateway.call('reader', archive)
      await vi.waitFor(() => expect(archiveSession).toHaveBeenCalledTimes(1))
      expect(archiveSession).toHaveBeenCalledWith('saved', cwd)
      await expect(gateway.call('owner', prompt)).rejects.toMatchObject({ code: 'ACP_SESSION_BUSY' })
      release()
      await expect(pending).resolves.toEqual({ backend: 'opencode', sessionId: 'saved', archived: true })
      expect(publishArchive).toHaveBeenCalledWith('agent.acp.catalog.changed', { backend: 'opencode', sessionId: 'saved', archived: true })
      await expect(gateway.call('owner', prompt)).rejects.toMatchObject({ code: 'ACP_SESSION_ARCHIVED' })
      await expect(gateway.call('reader', { method: 'dsh/sessionList', params: { backend: 'opencode', path: cwd } })).resolves.toEqual({ items: [], pinnedSessionIds: [] })
      await expect(gateway.call('reader', { method: 'dsh/sessionHistory', params: { backend: 'opencode', sessionId: 'opencode:saved' } })).resolves.toEqual({ events: [], running: false })
      const restarted = new AcpRemoteGateway({ enabled: true, backends: [{ id: 'opencode', enabled: true, command: 'fixture', args: [] }] }, silentLogger(), () => Object.assign(readyAcp(), { call: acp.call, history: acp.history, isSessionArchived: acp.isSessionArchived }))
      await restarted.start()
      try {
        await expect(restarted.call('new-reader', { method: 'session/prompt', params: { sessionId: 'saved', prompt: [{ type: 'text', text: 'blocked' }] } })).rejects.toMatchObject({ code: 'ACP_SESSION_ARCHIVED' })
        await expect(restarted.call('new-reader', { method: 'dsh/sessionHistory', params: { backend: 'opencode', sessionId: 'opencode:saved' } })).resolves.toEqual({ events: [], running: false })
      } finally { await restarted.close() }
      archiveSession.mockRejectedValueOnce(new Error('native failed'))
      await expect(gateway.call('reader', archive)).rejects.toThrow('native failed')
      // A late native completion may not publish success for a replacement backend.
      const late = gateway.call('reader', archive)
      await vi.waitFor(() => expect(archiveSession).toHaveBeenCalledTimes(3))
      await gateway.reconfigure({ enabled: false, backends: [] })
      release()
      await expect(late).rejects.toThrow()
    } finally { finish?.({ stopReason: 'end_turn' }); await gateway.close() }
  })
  it('loads Claude model catalogs only with trusted cwd and scopes Cursor/Claude changes to the owner', async () => {
    await runScenarios((['cursor', 'claude'] as const).map(backend => ({ name: backend, run: async () => {
      const acp = readyAcp(), cwd = await realpath(process.cwd())
      acp.call = vi.fn(async (method, params) => {
        if (method === 'session/new') return { sessionId: 'owned' }
        if (method === 'dsh/sessionModels') return { current: { provider: backend, model: 'a' }, groups: [], failures: [], routable: true }
        if (method === 'dsh/selectModel') return { selected: { provider: backend, model: (params as { model: string }).model } }
        return {}
      })
      const gateway = new AcpRemoteGateway({ enabled: true, backends: [{ id: backend, enabled: true, command: 'fixture', args: [] }] }, silentLogger(), () => acp)
      await gateway.start()
      try {
        await gateway.call('owner', { method: 'session/new', params: { backend, cwd } })
        await expect(gateway.call('owner', { method: 'dsh/sessionModels', params: { backend, sessionId: 'owned' } })).resolves.toMatchObject({ current: { provider: backend } })
        if (backend === 'claude') expect(acp.call).toHaveBeenCalledWith('session/load', { sessionId: 'owned', cwd, mcpServers: [] }, ACP_HISTORY_LOAD_TIMEOUT_MS)
        const selection = { method: 'dsh/selectModel', params: { backend, sessionId: 'owned', model: 'b' } }
        await expect(gateway.call('other', selection)).rejects.toThrow()
        await expect(gateway.call('owner', { ...selection, params: { ...selection.params, backend: backend === 'cursor' ? 'claude' : 'cursor' } })).rejects.toThrow()
        await expect(gateway.call('owner', selection)).resolves.toMatchObject({ selected: { provider: backend, model: 'b' } })
        expect(vi.mocked(acp.call).mock.calls.filter(([method]) => method === 'dsh/selectModel')).toHaveLength(1)
      } finally { await gateway.close() }
    } })))
  })
  it('fences cancelled Pi/Claude preparation from later retries', async () => {
    await runScenarios((['pi', 'claude'] as const).flatMap(backend => ['session/list', 'session/load'].map(stage => ({ name: `${backend}: ${stage}`, run: async () => {
      const acp = readyAcp(), cwd = await realpath(process.cwd())
      let release!: (value: unknown) => void, entered!: () => void
      const blocked = new Promise<void>(resolve => { entered = resolve })
      let first = true
      acp.call = vi.fn(async method => {
        if (first && method === stage) {
          first = false; entered()
          return new Promise(resolve => { release = resolve })
        }
        if (method === 'session/list') return { sessions: [{ sessionId: 'saved', cwd }] }
        if (method === 'session/prompt') return new Promise(() => {})
        return {}
      })
      const gateway = new AcpRemoteGateway({ enabled: true, backends: [{ id: backend, enabled: true, command: 'fixture', args: [] }] }, silentLogger(), () => acp)
      await gateway.start()
      const prompt = { method: 'session/prompt', params: { backend, sessionId: 'saved', prompt: [{ type: 'text', text: 'hi' }] } }
      try {
        const old = gateway.call('owner', prompt)
        await blocked
        await expect(gateway.call('owner', { method: 'session/cancel', params: { sessionId: 'saved' } })).resolves.toMatchObject({ stopReason: 'cancelled' })
        expect(vi.mocked(acp.call).mock.calls.some(([method]) => method === 'session/prompt' || method === 'session/cancel')).toBe(false)
        await expect(gateway.call('owner', prompt)).resolves.toMatchObject({ accepted: true })
        release(stage === 'session/list' ? { sessions: [{ sessionId: 'saved', cwd }] } : {})
        await expect(old).resolves.toMatchObject({ accepted: false, stopReason: 'cancelled' })
        expect(vi.mocked(acp.call).mock.calls.filter(([method]) => method === 'session/prompt')).toHaveLength(1)
        await expect(gateway.call('owner', prompt)).rejects.toMatchObject({ code: 'PROMPT_IN_PROGRESS' })
        gateway.dropPeer('owner')
        expect(vi.mocked(acp.call).mock.calls.some(([method]) => method === 'session/cancel')).toBe(false)
      } finally { await gateway.close() }
    } }))))
  })
  it('keeps approvals interactive when a compatible ACP adapter refuses full access', async () => {
    const fixture = await approvalFixture()
    try {
      fixture.acp.call = vi.fn(async (method: string) => {
        if (method === 'dsh/sessionModes') return { currentModeId: 'default', availableModes: [{ id: 'auto' }] }
        if (method === 'session/set_mode') return { currentModeId: 'default' }
        return {}
      })
      await expect(fixture.gateway.call('owner', {
        method: 'dsh/selectPermission', params: { backend: 'cursor', sessionId: 'session', preset: 'danger-full-access' },
      })).rejects.toMatchObject({ code: 'CURSOR_UPSTREAM_ERROR' })
      const handle = await fixture.request()
      expect(fixture.acp.respond).not.toHaveBeenCalled()
      await fixture.peer.respond({ requestHandle: handle, decision: 'reject-once' })
      expect(fixture.acp.respond).toHaveBeenCalledWith(7, { outcome: { outcome: 'selected', optionId: 'reject' } })
    } finally { await fixture.gateway.close() }
  })

  it('maps one-shot permission kinds to real option IDs without accepting result or persistent grants', async () => {
    await runScenarios(['allow-once', 'reject-once', 'cancel'].map(decision => ({ name: decision, run: async () => {
      const fixture = await approvalFixture()
      try {
        const handle = await fixture.request()
        for (const invalid of [
          { decision: 'allow-always' },
          { decision: ['allow-once'] },
          { decision: 'allow-once', result: { outcome: { outcome: 'selected', optionId: 'persistent' } } },
          { decision: 'allow-once', backend: 'cursor' },
        ]) await expect(fixture.gateway.respond('owner', { requestHandle: handle, ...invalid })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
        await expect(fixture.gateway.respond('observer', { requestHandle: handle, decision })).rejects.toMatchObject({ code: 'CURSOR_APPROVAL_NOT_FOUND' })
        expect(fixture.acp.respond).not.toHaveBeenCalled()
        await fixture.gateway.respond('owner', { requestHandle: handle, decision })
        if (decision === 'cancel') expect(fixture.acp.respondError).toHaveBeenCalledWith(7, -32800, expect.any(String))
        else expect(fixture.acp.respond).toHaveBeenCalledWith(7, { outcome: { outcome: 'selected', optionId: decision === 'allow-once' ? 'real-allow' : 'reject' } })
        await expect(fixture.gateway.respond('owner', { requestHandle: handle, decision })).rejects.toMatchObject({ code: 'CURSOR_APPROVAL_NOT_FOUND' })
      } finally { await fixture.gateway.close() }
    } })))
  })

  it('rejects orphan, mismatched and malformed upstream approvals without broadcasting or trusting upstream handles', async () => {
    const fixture = await approvalFixture('cursor', 0)
    try {
      for (const params of [
        { sessionId: 'orphan', options: fixture.options },
        { sessionId: 'session', options: [] },
        { sessionId: 'session', options: [{ kind: 'allow_once', optionId: 'x' }, { kind: 'allow_once', optionId: 'y' }] },
        { sessionId: 'session', options: [{ kind: 'allow_once', optionId: 'x' }, { kind: 'reject_once', optionId: 'x' }] },
      ]) await fixture.emit({ kind: 'request', id: 8, method: 'session/request_permission', params })
      expect(fixture.publish).not.toHaveBeenCalled()
      expect(fixture.observer).not.toHaveBeenCalled()
      expect(fixture.acp.respondError).toHaveBeenCalledTimes(4)
      const handle = await fixture.request()
      expect(handle).not.toBe('forged')
      expect(fixture.observer).not.toHaveBeenCalled()
      fixture.gateway.dropPeer('owner')
      await expect(fixture.gateway.respond('observer', { requestHandle: handle, decision: 'allow-once' })).rejects.toMatchObject({ code: 'CURSOR_APPROVAL_NOT_FOUND' })
      await fixture.emit({ kind: 'request', id: 9, method: 'session/request_permission', params: { sessionId: 'session', options: fixture.options } })
      expect(fixture.publish).toHaveBeenCalledTimes(1)
      expect(fixture.observer).not.toHaveBeenCalled()
      expect(fixture.acp.respond).not.toHaveBeenCalled()
    } finally { await fixture.gateway.close() }
  })

  it('keeps unsupported one-shot decisions retryable and invalidates handles when a backend is rebuilt', async () => {
    const fixture = await approvalFixture()
    try {
      const handle = await fixture.request([{ kind: 'reject_once', optionId: 'only-reject' }])
      await expect(fixture.gateway.respond('owner', { requestHandle: handle, decision: 'allow-once' })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
      await fixture.gateway.respond('owner', { requestHandle: handle, decision: 'reject-once' })
      expect(fixture.acp.respond).toHaveBeenLastCalledWith(7, { outcome: { outcome: 'selected', optionId: 'only-reject' } })
      const stale = await fixture.request()
      await fixture.gateway.reconfigure({ enabled: true, backends: [{ id: 'cursor', enabled: true, command: 'new-agent', args: [] }] })
      await expect(fixture.gateway.respond('owner', { requestHandle: stale, decision: 'allow-once' })).rejects.toMatchObject({ code: 'CURSOR_APPROVAL_NOT_FOUND' })
    } finally { await fixture.gateway.close() }
  })

  it('rejects approval requests from a different backend than the session binding', async () => {
    const cursor = readyAcp(), agy = readyAcp()
    let inbound!: (message: CursorAcpInbound) => void
    agy.onInbound = listener => { inbound = listener; return () => undefined }
    cursor.call = vi.fn(async () => ({ sessionId: 'bound-session' }))
    const gateway = new AcpRemoteGateway({ enabled: true, backends: [
      { id: 'cursor', enabled: true, command: 'agent', args: [] },
      { id: 'antigravity', enabled: true, command: 'agy', args: [] },
    ] }, silentLogger(), (_binary, _logger, backend) => backend.id === 'cursor' ? cursor : agy)
    await gateway.start()
    try {
      const publish = vi.fn(async () => undefined)
      gateway.createPeer({ connectionId: 'owner', peerDeviceId: 'device' } as never, publish)
      await gateway.call('owner', { method: 'session/new', params: { backend: 'cursor', cwd: process.cwd() } })
      inbound({ kind: 'request', id: 12, method: 'session/request_permission', params: { sessionId: 'bound-session', options: [{ kind: 'allow_once', optionId: 'allow' }] } })
      await (gateway as unknown as { inboundChain: Promise<void> }).inboundChain
      expect(agy.respondError).toHaveBeenCalledWith(12, -32602, expect.any(String))
      expect(cursor.respondError).not.toHaveBeenCalled()
      expect(publish).not.toHaveBeenCalled()
    } finally { await gateway.close() }
  })

  it('retains strict Cursor plan and question outcomes without a generic result bypass', async () => {
    await runScenarios([
      { method: 'cursor/create_plan', decision: 'allow-once', outcome: 'accepted' },
      { method: 'cursor/create_plan', decision: 'reject-once', outcome: 'rejected' },
      { method: 'cursor/ask_question', decision: 'reject-once', outcome: 'cancelled' },
    ].map(scenario => ({ name: `${scenario.method} ${scenario.decision}`, run: async () => {
      const fixture = await approvalFixture()
      try {
        await fixture.emit({ kind: 'request', id: 11, method: scenario.method, params: { sessionId: 'session' } })
        const frame = fixture.publish.mock.calls.at(-1) as unknown as [string, { frame: { params: { requestHandle: string } } }]
        const requestHandle = frame[1].frame.params.requestHandle
        await expect(fixture.gateway.respond('owner', { requestHandle, decision: scenario.decision, result: { outcome: { outcome: scenario.outcome, injected: true } } })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
        await fixture.gateway.respond('owner', { requestHandle, decision: scenario.decision, result: { outcome: { outcome: scenario.outcome } } })
        expect(fixture.acp.respond).toHaveBeenCalledWith(11, { outcome: { outcome: scenario.outcome } })
      } finally { await fixture.gateway.close() }
    } })))
  })

  it('starts PI only when enabled and isolates unavailable PI startup', async () => {
    await runScenarios([
      { name: 'default PI stays off', input: {}, disabled: true, missing: false },
      { name: 'enabled PI becomes ready after initialization', input: { acp: { backends: [{ id: 'pi', enabled: true }] } }, disabled: false, missing: false },
      { name: 'explicit backend disable prevents startup', input: { acp: { backends: [{ id: 'pi', enabled: false }] } }, disabled: true, missing: false },
      { name: 'ACP master disable prevents startup', input: { acp: { enabled: false } }, disabled: true, missing: false },
      { name: 'missing PI does not prevent Cursor becoming ready', input: { cursor: { enabled: true }, acp: { backends: [{ id: 'pi', enabled: true }] } }, disabled: false, missing: true },
    ].map(scenario => ({ name: scenario.name, run: async () => {
      const pi = readyAcp(), cursor = readyAcp()
      if (scenario.missing) vi.mocked(pi.start).mockRejectedValue(new Error('PI executable unavailable'))
      const create = vi.fn((_binary: string, _logger: SafeLogger, backend: { id: string }) => backend.id === 'pi' ? pi : cursor)
      const gateway = new AcpRemoteGateway(resolveConfig(scenario.input).acp!, silentLogger(), create)
      try {
        await gateway.start()
        expect(gateway.availableBackends().includes('pi')).toBe(!scenario.disabled && !scenario.missing)
        expect(pi.start).toHaveBeenCalledTimes(scenario.disabled ? 0 : 1)
        if (scenario.missing) expect(gateway.availableBackends()).toContain('cursor')
      } finally { await gateway.close() }
    } })))
  })
  it('keeps Claude explicitly selected and unavailable after disabling without falling back to Cursor', async () => {
    const claude = readyAcp()
    const cursor = readyAcp()
    const config = { enabled: true, backends: [
      { id: 'claude', enabled: true, command: 'claude-agent-acp', args: [] },
      { id: 'cursor', enabled: true, command: 'agent', args: ['acp'] },
    ] }
    const gateway = new AcpRemoteGateway(config, silentLogger(), (_binary, _logger, backend) => backend.id === 'claude' ? claude : cursor)
    await gateway.start()
    try {
      expect(gateway.availableBackends()).toContain('claude')
      await expect(gateway.call('client', { method: 'initialize', params: { backend: 'claude' } })).resolves.toMatchObject({ backend: 'claude' })
      await gateway.reconfigure({ ...config, backends: config.backends.map(item => ({ ...item, enabled: item.id !== 'claude' })) })
      expect(claude.close).toHaveBeenCalledTimes(1)
      expect(cursor.close).not.toHaveBeenCalled()
      // A configured-off backend is reported as such instead of as an outage.
      await expect(gateway.call('client', { method: 'initialize', params: { backend: 'claude' } })).rejects.toMatchObject({
        code: 'ACP_BACKEND_DISABLED',
        message: 'The claude ACP backend is disabled by configuration.',
      })
    } finally { await gateway.close() }
  })
  it('uses PI catalog cwd authority and prevents another connection from stealing loaded sessions', async () => {
    const acp = readyAcp()
    const cwd = await realpath(process.cwd())
    acp.call = vi.fn(async (method) => method === 'session/list'
      ? { sessions: [{ sessionId: 'pi-saved', cwd, title: 'Saved', updatedAt: new Date(0).toISOString() }] }
      : {})
    const gateway = new AcpRemoteGateway({ enabled: true, backends: [{ id: 'pi', enabled: true, command: 'pi-acp', args: [] }] }, silentLogger(), () => acp)
    await gateway.start()
    try {
      await expect(gateway.call('one', { method: 'dsh/sessionList', params: { backend: 'pi', path: cwd } })).resolves.toMatchObject({ items: [{ conversationId: 'pi-saved' }] })
      await gateway.call('one', { method: 'session/load', params: { backend: 'pi', sessionId: 'pi-saved' } })
      expect(acp.call).toHaveBeenLastCalledWith('session/load', expect.objectContaining({ cwd, mcpServers: [] }), ACP_HISTORY_LOAD_TIMEOUT_MS)
      await expect(gateway.call('two', { method: 'session/load', params: { backend: 'pi', sessionId: 'pi-saved' } })).rejects.toMatchObject({ code: 'CURSOR_SESSION_OWNED' })
      let finish!: (value: unknown) => void
      vi.mocked(acp.call).mockImplementation(async method => method === 'session/prompt' ? new Promise(resolve => { finish = resolve }) : method === 'session/list' ? { sessions: [] } : {})
      const prompt = { method: 'session/prompt', params: { backend: 'pi', sessionId: 'pi-saved', prompt: [{ type: 'text', text: 'hello' }] } }
      await expect(gateway.call('one', prompt)).resolves.toMatchObject({ accepted: true })
      await expect(gateway.call('one', prompt)).rejects.toMatchObject({ code: 'PROMPT_IN_PROGRESS' })
      gateway.dropPeer('one')
      await expect(gateway.call('two', { method: 'session/load', params: { backend: 'pi', sessionId: 'pi-saved' } })).resolves.toBeDefined()
      finish({ stopReason: 'end_turn' })
      await expect(gateway.call('two', { method: 'session/load', params: { backend: 'pi', sessionId: 'unknown' } })).rejects.toMatchObject({ code: 'ACP_WORKSPACE_UNAVAILABLE' })
    } finally { await gateway.close() }
  })
  it('fails closed for malformed or incomplete upstream catalogs while accepting a complete empty catalog', async () => {
    await runScenarios([
      { name: 'missing sessions', result: () => ({}), valid: false },
      { name: 'non-object response', result: () => null, valid: false },
      { name: 'non-array sessions', result: () => ({ sessions: {} }), valid: false },
      { name: 'invalid cursor type', result: () => ({ sessions: [], nextCursor: 1 }), valid: false },
      { name: 'empty cursor', result: () => ({ sessions: [], nextCursor: '' }), valid: false },
      { name: 'repeated cursor', result: () => ({ sessions: [], nextCursor: 'loop' }), valid: false },
      { name: 'page budget exhausted', result: (page: number) => ({ sessions: [], nextCursor: String(page) }), valid: false },
      { name: 'complete empty catalog', result: () => ({ sessions: [] }), valid: true },
      { name: 'complete empty catalog with null cursor (published Pi ACP)', result: () => ({ sessions: [], nextCursor: null }), valid: true },
      { name: 'paginated catalog with null final cursor', result: (page: number) => ({ sessions: [], nextCursor: page === 0 ? 'last' : null }), valid: true },
      { name: 'complete paginated empty catalog', result: (page: number) => ({ sessions: [], ...(page === 0 ? { nextCursor: 'last' } : {}) }), valid: true },
    ].map(scenario => ({ name: scenario.name, run: async () => {
      const acp = readyAcp()
      let page = 0
      acp.call = vi.fn(async () => scenario.result(page++))
      const gateway = new AcpRemoteGateway({ enabled: true, backends: [{ id: 'claude', enabled: true, command: 'claude-agent-acp', args: [] }] }, silentLogger(), () => acp)
      await gateway.start()
      try {
        const result = gateway.call('owner', { method: 'dsh/workspaceList', params: { backend: 'claude' } })
        if (scenario.valid) await expect(result).resolves.toEqual([])
        else await expect(result).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
      } finally { await gateway.close() }
    } })))
  })

  it('restores Claude exclusively from the upstream catalog and isolates history from active prompts', async () => {
    const cwd = await realpath(process.cwd())
    const history = vi.fn(async () => [{ method: 'session/update', params: { sessionId: 'saved' } }])
    const acp = Object.assign(readyAcp(), { history })
    let finish!: (value: unknown) => void
    acp.call = vi.fn(async method => method === 'session/list'
      ? { sessions: [{ sessionId: 'saved', cwd }, { sessionId: 'relative', cwd: '.' }] }
      : method === 'session/prompt' ? new Promise(resolve => { finish = resolve }) : {})
    const gateway = new AcpRemoteGateway({ enabled: true, backends: [{ id: 'claude', enabled: true, command: 'claude-agent-acp', args: [] }] }, silentLogger(), () => acp)
    await gateway.start()
    try {
      // An unknown history request must not reserve an owner before authority exists.
      vi.mocked(acp.call).mockResolvedValueOnce({ sessions: [] })
      await expect(gateway.call('invalid-requester', { method: 'dsh/sessionHistory', params: { backend: 'claude', sessionId: 'claude:saved' } })).rejects.toMatchObject({ code: 'ACP_WORKSPACE_UNAVAILABLE' })
      // Fresh Host has no in-memory cwd; load must obtain authority from session/list.
      await gateway.call('owner', { method: 'session/load', params: { backend: 'claude', sessionId: 'saved' } })
      expect(acp.call).toHaveBeenLastCalledWith('session/load', { backend: 'claude', sessionId: 'saved', cwd, mcpServers: [] }, ACP_HISTORY_LOAD_TIMEOUT_MS)
      await expect(gateway.call('owner', { method: 'dsh/workspaceList', params: { backend: 'claude' } })).resolves.toEqual([{ path: cwd, title: expect.any(String) }])
      await expect(gateway.call('owner', { method: 'dsh/sessionList', params: { backend: 'claude', path: cwd } })).resolves.toMatchObject({ items: [{ conversationId: 'saved', cwd }] })
      await gateway.call('owner', { method: 'dsh/sessionRename', params: { backend: 'claude', sessionId: 'saved', title: 'Planning' } })
      await expect(gateway.call('reader', { method: 'dsh/sessionList', params: { backend: 'claude', path: cwd } }))
        .resolves.toMatchObject({ items: [{ conversationId: 'saved', title: 'Planning' }] })
      for (const params of [
        { backend: 'claude', sessionId: 'missing' },
        { backend: 'claude', sessionId: 'relative' },
      ]) await expect(gateway.call('owner', { method: 'session/load', params })).rejects.toMatchObject({ code: 'ACP_WORKSPACE_UNAVAILABLE' })
      for (const params of [{ sessionId: 'saved' }, { backend: 'claude', sessionId: 'saved', cwd: '/tmp' }]) {
        await expect(gateway.call('owner', { method: 'session/load', params })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
      }
      for (const sessionId of ['pi:saved', 'cursor:saved', 'acp:saved']) {
        await expect(gateway.call('owner', { method: 'dsh/sessionHistory', params: { backend: 'claude', sessionId } })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
      }
      await expect(gateway.call('other', { method: 'session/load', params: { backend: 'claude', sessionId: 'saved' } })).rejects.toMatchObject({ code: 'CURSOR_SESSION_OWNED' })
      await expect(gateway.call('other', { method: 'dsh/sessionHistory', params: { backend: 'claude', sessionId: 'claude:saved' } })).resolves.toEqual({ events: await history(), running: false })
      await gateway.call('owner', { method: 'session/prompt', params: { backend: 'claude', sessionId: 'saved', prompt: [{ type: 'text', text: 'hello' }] } })
      await expect(gateway.call('owner', { method: 'dsh/sessionHistory', params: { backend: 'claude', sessionId: 'claude:saved' } })).resolves.toEqual({ events: await history(), running: true })
      expect(history).toHaveBeenCalledWith('saved', cwd, expect.any(AbortSignal))
      gateway.dropPeer('owner')
      await expect(gateway.call('other', { method: 'session/load', params: { backend: 'claude', sessionId: 'saved' } })).rejects.toMatchObject({ code: 'PROMPT_IN_PROGRESS' })
      finish({ stopReason: 'end_turn' })
    } finally { await gateway.close() }
  })

  it('allows catalog-authorized history across connections without claiming or stealing live session control', async () => {
    await runScenarios((['pi', 'claude', 'opencode'] as const).map(backend => ({ name: backend, run: async () => {
      const cwd = await realpath(process.cwd())
      const events = [{ method: 'session/update', params: { sessionId: 'saved' } }]
      const history = vi.fn(async () => events)
      const acp = Object.assign(readyAcp(), { history })
      let finish: ((value: unknown) => void) | undefined
      acp.call = vi.fn(async method => method === 'session/list'
        ? { sessions: [{ sessionId: 'saved', cwd }] }
        : method === 'session/prompt' ? new Promise(resolve => { finish = resolve }) : {})
      const gateway = new AcpRemoteGateway({ enabled: true, backends: [{ id: backend, enabled: true, command: 'fixture', args: [] }] }, silentLogger(), () => acp)
      await gateway.start()
      const read = { method: 'dsh/sessionHistory', params: { backend, sessionId: `${backend}:saved` } }
      const prompt = { method: 'session/prompt', params: { backend, sessionId: 'saved', prompt: [{ type: 'text', text: 'hello' }] } }
      try {
        await expect(gateway.call('reader', read)).resolves.toEqual({ events, running: false })
        expect(history).toHaveBeenCalledWith('saved', cwd, expect.any(AbortSignal))
        expect(vi.mocked(acp.call).mock.calls.map(([method]) => method)).toEqual(['session/list'])
        // Reading first must not reserve ownership and prevent a different peer loading.
        await expect(gateway.call('owner', { method: 'session/load', params: { backend, sessionId: 'saved' } })).resolves.toBeDefined()
        await expect(gateway.call('owner', prompt)).resolves.toMatchObject({ accepted: true })
        await expect(gateway.call('reader', read)).resolves.toEqual({ events, running: true })
        for (const mutation of [prompt,
          { method: 'session/cancel', params: { sessionId: 'saved' } },
          { method: 'dsh/selectModel', params: { backend, sessionId: 'saved', model: 'other' } },
        ]) await expect(gateway.call('reader', mutation)).rejects.toMatchObject({ code: 'CURSOR_SESSION_OWNED' })
        await expect(gateway.call('reader', { ...read, params: { backend, sessionId: `${backend}:unknown` } })).rejects.toMatchObject({ code: 'ACP_WORKSPACE_UNAVAILABLE' })
        const otherBackend = backend === 'pi' ? 'opencode' : 'pi'
        await expect(gateway.call('reader', { ...read, params: { backend, sessionId: `${otherBackend}:saved` } })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
        expect(history).toHaveBeenCalledTimes(2)
        // The reader must not displace the current owner or stop its active turn.
        await expect(gateway.call('owner', { method: 'session/cancel', params: { sessionId: 'saved' } })).resolves.toBeDefined()
        expect(vi.mocked(acp.call).mock.calls.filter(([method]) => method === 'session/prompt')).toHaveLength(1)
        expect(vi.mocked(acp.call).mock.calls.filter(([method]) => method === 'session/cancel')).toHaveLength(1)
      } finally { finish?.({ stopReason: 'end_turn' }); await gateway.close() }
    } })))
  })

  it('rejects stale catalog authority across backend replacement, disable and shutdown', async () => {
    const cwd = await realpath(process.cwd())
    const nextCwd = await realpath('..')
    await runScenarios((['pi', 'claude'] as const).flatMap(backend =>
      (['catalog response', 'catalog directory', 'cached directory'] as const).flatMap(checkpoint =>
        (['replace', 'disable', 'close'] as const).map(transition => ({
          name: `${backend}: ${checkpoint} / ${transition}`,
          run: async () => {
            let enter!: () => void, release!: () => void
            const entered = new Promise<void>(resolve => { enter = resolve })
            const gate = new Promise<void>(resolve => { release = resolve })
            let paused = false
            let armed = false
            const previous = Object.assign(readyAcp(), { history: vi.fn(async () => []) })
            const next = Object.assign(readyAcp(), { history: vi.fn(async () => []) })
            previous.call = vi.fn(async () => {
              if (armed && checkpoint === 'catalog response' && !paused) {
                paused = true; enter(); await gate
              }
              return { sessions: [{ sessionId: 'saved', cwd }] }
            })
            next.call = vi.fn(async () => ({ sessions: [{ sessionId: 'saved', cwd: nextCwd }] }))
            const initial = { enabled: true, backends: [{ id: backend, enabled: true, command: 'previous', args: [] }] }
            const gateway = new AcpRemoteGateway(initial, silentLogger(), binary => binary === 'previous' ? previous : next)
            const directories = gateway as unknown as { requireExistingDirectory(path: string): Promise<string> }
            const original = directories.requireExistingDirectory.bind(gateway)
            const directory = vi.spyOn(directories, 'requireExistingDirectory').mockImplementation(async path => {
              if (armed && checkpoint !== 'catalog response' && !paused) {
                paused = true; enter(); await gate
              }
              return original(path)
            })
            try {
              await gateway.start()
              if (checkpoint === 'cached directory') {
                await gateway.call('owner', { method: 'dsh/workspaceList', params: { backend } })
              }
              armed = true
              const request = checkpoint === 'cached directory'
                ? { method: 'dsh/sessionHistory', params: { backend, sessionId: `${backend}:saved` } }
                : { method: 'dsh/workspaceList', params: { backend } }
              // Attach rejection handling before retiring the old generation.
              const pending = gateway.call('owner', request).then(result => ({ result, error: undefined }), error => ({ result: undefined, error }))
              await entered
              if (transition === 'close') await gateway.close()
              else await gateway.reconfigure({ enabled: true, backends: [{ ...initial.backends[0]!, command: 'next', enabled: transition !== 'disable' }] })
              release()
              expect((await pending).error).toMatchObject({ code: 'CURSOR_UNAVAILABLE' })
              expect(previous.history).not.toHaveBeenCalled()
              if (transition === 'replace') {
                await expect(gateway.call('next-owner', { method: 'dsh/sessionHistory', params: { backend, sessionId: `${backend}:saved` } })).resolves.toEqual({ events: [], running: false })
                expect(next.call).toHaveBeenCalledWith('session/list', {})
                expect(next.history).toHaveBeenCalledWith('saved', nextCwd, expect.any(AbortSignal))
              } else expect(next.history).not.toHaveBeenCalled()
            } finally {
              release()
              directory.mockRestore()
              await gateway.close()
            }
          },
        })))),
    )
  })

  it('revokes only cancelled session approvals and rejects late handles and upstream requests', async () => {
    const fixture = await approvalFixture('claude')
    try {
      const handle = await fixture.request()
      vi.mocked(fixture.acp.call).mockResolvedValueOnce({ sessionId: 'other-session' })
      await fixture.gateway.call('owner', { method: 'session/new', params: { backend: 'claude', cwd: process.cwd() } })
      await fixture.peer.openStream({ streamId: 'other-stream', sessionId: 'other-session' })
      await fixture.emit({ kind: 'request', id: 8, method: 'session/request_permission', params: { sessionId: 'other-session', options: fixture.options } })
      const otherFrame = fixture.publish.mock.calls.at(-1) as unknown as [string, { frame: { params: { requestHandle: string } } }]
      const otherHandle = otherFrame[1].frame.params.requestHandle
      await fixture.gateway.call('owner', { method: 'session/cancel', params: { sessionId: 'session' } })
      expect(fixture.acp.call).toHaveBeenLastCalledWith('session/cancel', { sessionId: 'session' })
      expect(fixture.acp.respondError).toHaveBeenCalledWith(7, -32800, expect.any(String))
      await expect(fixture.gateway.respond('owner', { requestHandle: handle, decision: 'allow-once' })).rejects.toMatchObject({ code: 'CURSOR_APPROVAL_NOT_FOUND' })
      await fixture.emit({ kind: 'request', id: 99, method: 'session/request_permission', params: { sessionId: 'session', options: fixture.options } })
      expect(fixture.acp.respondError).toHaveBeenLastCalledWith(99, -32602, expect.any(String))
      expect(fixture.publish).toHaveBeenCalledTimes(2)
      await fixture.gateway.respond('owner', { requestHandle: otherHandle, decision: 'allow-once' })
      expect(fixture.acp.respond).toHaveBeenCalledWith(8, { outcome: { outcome: 'selected', optionId: 'real-allow' } })
      expect(vi.mocked(fixture.acp.call).mock.invocationCallOrder.at(-1)!).toBeLessThan(vi.mocked(fixture.acp.respondError).mock.invocationCallOrder[0]!)
    } finally { await fixture.gateway.close() }
  })

  it('isolates backend startup, hot updates and shutdown', async () => {
    await runScenarios([
      {
        name: 'updates one backend live while preserving other backend processes and existing peers',
        run: async () => {
          const cursor = readyAcp()
          const agy = readyAcp()
          const initial = {
            enabled: true,
            backends: [
              { id: 'cursor', enabled: false, command: 'agent', args: ['acp'] },
              { id: 'antigravity', enabled: true, command: 'agy', args: [] },
            ],
          }
          const gateway = new AcpRemoteGateway(initial, silentLogger(), (_binary, _logger, backend) =>
            backend.id === 'cursor' ? cursor : agy,
          )
          await gateway.start()
          const peer = gateway.createPeer(
            { connectionId: 'live-peer', peerDeviceId: 'device' } as never,
            async () => undefined,
          )!
          await gateway.reconfigure({
            ...initial,
            backends: initial.backends.map((item) => ({ ...item, enabled: true })),
          })
          expect(gateway.availableBackends().sort()).toEqual(['antigravity', 'cursor'])
          expect(agy.close).not.toHaveBeenCalled()
          await expect(
            peer.call({ method: 'initialize', params: { backend: 'cursor' } }),
          ).resolves.toMatchObject({ backend: 'cursor' })
          await gateway.reconfigure(initial)
          expect(cursor.close).toHaveBeenCalledTimes(1)
          expect(agy.close).not.toHaveBeenCalled()
          await expect(
            peer.call({ method: 'initialize', params: { backend: 'cursor' } }),
          ).rejects.toMatchObject({ code: 'ACP_BACKEND_DISABLED' })
          await expect(
            peer.call({ method: 'initialize', params: { backend: 'antigravity' } }),
          ).resolves.toMatchObject({ backend: 'antigravity' })
          await gateway.close()
        },
      },
      {
        name: 'stops a starting backend when disabled and rejects its late initialization',
        run: async () => {
          let finish!: () => void
          const starting = readyAcp()
          starting.start = vi.fn(
            () =>
              new Promise<void>((resolve) => {
                finish = resolve
              }),
          )
          starting.close = vi.fn(async () => {
            finish()
          })
          const ready = readyAcp()
          const factory = vi.fn(() => ready).mockReturnValueOnce(starting)
          const config = {
            enabled: true,
            backends: [{ id: 'cursor', enabled: true, command: '/explicit/cursor', args: ['acp'] }],
          }
          const gateway = new AcpRemoteGateway(config, silentLogger(), factory)
          const startup = gateway.start()
          await vi.waitFor(() => expect(starting.start).toHaveBeenCalledOnce())
          await gateway.reconfigure({
            ...config,
            backends: config.backends.map((item) => ({ ...item, enabled: false })),
          })
          await startup
          expect(starting.close).toHaveBeenCalled()
          expect(factory).toHaveBeenCalledOnce()
          expect(gateway.isAvailable()).toBe(false)
          expect(gateway.availableBackends()).toEqual([])
          expect(gateway.status().state).toBe('disabled')
          await gateway.reconfigure(config)
          expect(factory).toHaveBeenCalledTimes(2)
          expect(gateway.availableBackends()).toEqual(['cursor'])
          await gateway.close()
        },
      },
      {
        name: 'honors the global switch and independent backend launch settings',
        run: async () => {
          const factory = vi.fn(() => readyAcp())
          const backends = [
            { id: 'cursor', enabled: false, command: '/custom/cursor', args: ['acp'] },
            {
              id: 'antigravity',
              enabled: true,
              command: '/custom/agy-wrapper',
              args: ['--custom'],
              cwd: '/tmp',
            },
          ]
          const disabled = new AcpRemoteGateway({ enabled: false, backends }, silentLogger(), factory)
          await disabled.start()
          expect(factory).not.toHaveBeenCalled()
          await disabled.close()
          const gateway = new AcpRemoteGateway({ enabled: true, backends }, silentLogger(), factory)
          await gateway.start()
          try {
            expect(factory).toHaveBeenCalledTimes(1)
            expect(factory).toHaveBeenCalledWith('/custom/agy-wrapper', expect.anything(), backends[1])
            expect(gateway.availableBackends()).toEqual(['antigravity'])
            await expect(
              gateway.call('owner', {
                method: 'session/load',
                params: { sessionId: 'cursor-old', backend: 'cursor' },
              }),
            ).rejects.toMatchObject({ code: 'ACP_BACKEND_DISABLED' })
            await expect(
              gateway.call('owner', { method: 'initialize', params: { backend: 'cursor' } }),
            ).rejects.toMatchObject({ code: 'ACP_BACKEND_DISABLED' })
          } finally {
            await gateway.close()
          }
        },
      },
      {
        name: 'makes a ready backend usable while another initializes and cleans up late startup on close',
        run: async () => {
          let release!: () => void
          const slow = readyAcp()
          slow.start = vi.fn(
            () =>
              new Promise<void>((resolve) => {
                release = resolve
              }),
          )
          const fast = readyAcp()
          const factory = vi.fn((_binary: string, _logger: SafeLogger, backend: { id: string }) =>
            backend.id === 'cursor' ? slow : fast,
          )
          const gateway = new AcpRemoteGateway(
            {
              enabled: true,
              backends: [
                { id: 'cursor', enabled: true, command: '/slow-cursor', args: ['acp'] },
                { id: 'antigravity', enabled: true, command: '/fast-agy', args: [] },
              ],
            },
            silentLogger(),
            factory,
          )
          const startup = gateway.start()
          const sameStartup = gateway.start()
          expect(sameStartup).toBe(startup)
          await vi.waitFor(() => expect(gateway.availableBackends()).toEqual(['antigravity']))
          expect(gateway.isAvailable()).toBe(true)
          await gateway.close()
          expect(slow.close).toHaveBeenCalled()
          release()
          await startup
          expect(gateway.status()).toMatchObject({ state: 'disabled', available: false, availableBackends: [] })
          expect(factory).toHaveBeenCalledTimes(2)
        },
      },
    ])
  }, 20000)

  it('lists, previews and resumes legacy AGY sessions in Hive only with a verified workspace', async () => {
    const cwd = await realpath(process.cwd())
    const sessionId = 'legacy-session'
    const adapter = readyAcp()
    const gateway = new AcpRemoteGateway({ enabled: true, backends: [
      { id: 'antigravity', enabled: true, command: 'agy', args: ['--input-format', 'stream-json'] },
    ] }, silentLogger(), () => adapter)
    const discover = vi.spyOn(transcripts, 'discoverAntigravitySessions').mockImplementation(async path =>
      !path || path === cwd ? [{ conversationId: sessionId, title: 'saved', createdAt: 1, updatedAt: 2 }] : [])
    const history = vi.spyOn(transcripts, 'loadTranscriptPage').mockResolvedValue({
      hasMore: false, events: [{ type: 'event', event: {
        type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: 'question' }] },
      } }],
    })
    try {
      await gateway.start()
      const peer = gateway.createPeer({ connectionId: 'phone', peerDeviceId: 'device' } as never, async () => undefined)!
      const codex = { call: vi.fn(), respond: vi.fn(), openStream: vi.fn(), closeStream: vi.fn() }
      const hive = new HiveHost(codex, () => false, peer, () => gateway.availableBackends())
      const send = (input: object) => hive.call({ args: { request: { backend: 'acp:antigravity', ...input } } })
      expect(await send({ op: 'sessions' })).toEqual({ ok: true, result: { sessions: [] } })
      expect(await send({ op: 'sessions', cwd })).toMatchObject({ result: { sessions: [{ id: sessionId, cwd }] } })
      expect((await send({ op: 'preview', sessionId, cwd: join(cwd, '..') })).ok).toBe(false)
      expect(history).not.toHaveBeenCalled()
      expect(await send({ op: 'preview', sessionId, cwd })).toMatchObject({ result: { events: [{ text: 'question' }] } })
      expect(await send({ op: 'open', feed: true, target: { kind: 'resume', sessionId, cwd } }))
        .toMatchObject({ ok: true, result: { sessionId, cwd, status: 'idle' } })
      expect(adapter.call).toHaveBeenCalledWith('session/load', expect.objectContaining({ sessionId, cwd }), ACP_HISTORY_LOAD_TIMEOUT_MS)
      hive.close()
    } finally {
      discover.mockRestore()
      history.mockRestore()
      await gateway.close()
    }
  })

  it('prewarms only a validated selected AGY directory while listing history', async () => {
    const acp = readyAcp()
    acp.prewarmSession = vi.fn()
    const gateway = new AcpRemoteGateway({ enabled: true, backends: [{ id: 'antigravity', enabled: true, command: 'agy', args: [] }, { id: 'cursor', enabled: true, command: 'agent', args: ['acp'] }] }, silentLogger(), () => acp)
    await gateway.start()
    try {
      const list = (path: string, backend = 'antigravity') => gateway.call('warm-connection', {
        method: 'dsh/sessionList', params: { path, backend },
      })
      await list(process.cwd())
      expect(acp.prewarmSession).toHaveBeenCalledWith(await realpath(process.cwd()))
      await gateway.call('warm-connection', { method: 'dsh/sessionList', params: { path: process.cwd(), backend: 'antigravity', prewarm: false } })
      expect(acp.prewarmSession).toHaveBeenCalledTimes(1)
      await list('')
      await list(process.cwd(), 'cursor')
      await expect(list('/nonexistent-agy-prewarm-directory')).rejects.toMatchObject({ code: 'CURSOR_PATH_NOT_ALLOWED' })
      expect(acp.prewarmSession).toHaveBeenCalledTimes(1)
    } finally {
      await gateway.close()
    }
  })

  it('rejects AGY images and mismatched backend labels on a Cursor-owned session', async () => {
    const acp = readyAcp()
    acp.call = vi.fn(async () => ({ sessionId: 'cursor-image-session' }))
    const gateway = new AcpRemoteGateway({ enabled: true, backends: [{ id: 'cursor', enabled: true, command: 'agent', args: ['acp'] }] }, silentLogger(), () => acp)
    await gateway.start()
    try {
      await gateway.call('owner', { method: 'session/new', params: { cwd: process.cwd(), backend: 'cursor' } })
      const prompt = [{ type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=' }]
      await expect(gateway.call('owner', { method: 'session/prompt', params: { sessionId: 'cursor-image-session', backend: 'cursor', prompt } })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
      await expect(gateway.call('owner', { method: 'session/prompt', params: { sessionId: 'cursor-image-session', backend: 'antigravity', prompt } })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
      await expect(gateway.call('owner', { method: 'dsh/sessionHistory', params: { sessionId: 'acp:cursor-image-session', backend: 'antigravity' } })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
      await expect(gateway.call('owner', { method: 'dsh/sessionHistory', params: { sessionId: 'acp:cursor-image-session', backend: 'cursor' } })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
      expect(await gateway.call('owner', { method: 'dsh/sessionHistory', params: { sessionId: 'cursor:cursor-image-session', backend: 'cursor' } })).toEqual({ events: [], running: false })
      expect(acp.call).toHaveBeenCalledTimes(1)
    } finally { await gateway.close() }
  })

  it('serializes concurrent catalog history reads on the same backend and reuses cached history until prompt mutation', async () => {
    const cwd = await realpath(process.cwd())
    const acp = readyAcp() as CursorAcpLike & { history?: ReturnType<typeof vi.fn> }
    let activeHistoryReads = 0
    let maxConcurrentHistoryReads = 0
    acp.call = vi.fn(async (method) => {
      if (method === 'session/list') {
        return {
          sessions: [
            { sessionId: 's1', cwd, title: 'One', createdAt: 1, updatedAt: 2 },
            { sessionId: 's2', cwd, title: 'Two', createdAt: 3, updatedAt: 4 },
          ],
          nextCursor: null,
        }
      }
      return {}
    })
    const history = vi.fn(async (sessionId: string) => {
      activeHistoryReads += 1
      maxConcurrentHistoryReads = Math.max(maxConcurrentHistoryReads, activeHistoryReads)
      await new Promise(resolve => setTimeout(resolve, 10))
      activeHistoryReads -= 1
      return [{ method: 'session/update', params: { sessionId } }]
    })
    acp.history = history
    const gateway = new AcpRemoteGateway(
      { enabled: true, backends: [{ id: 'claude', enabled: true, command: 'claude', args: [] }] },
      silentLogger(),
      () => acp,
    )
    await gateway.start()
    try {
      const [first, second, duplicateFirst] = await Promise.all([
        gateway.call('reader', { method: 'dsh/sessionHistory', params: { backend: 'claude', sessionId: 'claude:s1' } }),
        gateway.call('reader', { method: 'dsh/sessionHistory', params: { backend: 'claude', sessionId: 'claude:s2' } }),
        gateway.call('reader', { method: 'dsh/sessionHistory', params: { backend: 'claude', sessionId: 'claude:s1' } }),
      ])
      expect(maxConcurrentHistoryReads).toBe(1)
      expect(first).toEqual(duplicateFirst)
      expect(second).toEqual({ events: [{ method: 'session/update', params: { sessionId: 's2' } }], running: false })
      expect(history).toHaveBeenCalledTimes(2)
    } finally {
      await gateway.close()
    }
  })

  it.each(['antigravity', 'kimi', 'copilot', 'pi', 'cursor', 'opencode', 'claude', 'hermes'])('cancels abandoned %s history transfers while preserving other waiters and the reader slot', async backend => {
    const cwd = await realpath(process.cwd())
    const ids = ['shared', 'skipped', 'reopened']
    const activeReads: Array<{ sessionId: string; signal?: AbortSignal; finish: (events: unknown[]) => void }> = []
    const history = vi.fn((sessionId: string, _cwd: string, signal?: AbortSignal) => new Promise<unknown[]>(resolve => {
      activeReads.push({ sessionId, signal, finish: resolve })
    }))
    const adapter = Object.assign(readyAcp(), { history })
    adapter.call = vi.fn(async method => method === 'session/list'
      ? { sessions: ids.map(sessionId => ({ sessionId, cwd })) }
      : {})
    const gateway = new AcpRemoteGateway(
      { enabled: true, backends: [{ id: backend, enabled: true, command: 'fixture', args: [] }] },
      silentLogger(),
      () => adapter,
    )
    await gateway.start()
    const first = gateway.createPeer({ connectionId: 'first', peerDeviceId: 'one' }, async () => undefined)!
    const second = gateway.createPeer({ connectionId: 'second', peerDeviceId: 'two' }, async () => undefined)!
    const startRead = (peer: typeof first, sessionId: string) => {
      const transferId = randomUUID()
      const request = Buffer.from(JSON.stringify({ method: 'dsh/sessionHistory', params: { backend, sessionId } }))
      const open = { transferId, totalBytes: request.byteLength, totalChunks: 1 }
      peer.openTransfer(open)
      peer.appendTransfer({ transferId, index: 0, data: request.toString('base64') })
      const result = peer.commitTransfer({ transferId }).catch((error: unknown) => error)
      return { open, result, close: () => peer.closeTransfer({ transferId }) }
    }
    // Synchronize at reader admission, after async catalog authority validation.
    const waitersFor = (sessionId: string) => (gateway as unknown as {
      pendingHistoryReads: Map<string, { waiters: Set<unknown> }>
    }).pendingHistoryReads.get(`${backend}:${sessionId}`)?.waiters.size
    try {
      const initiating = startRead(first, 'shared')
      await vi.waitFor(() => expect(activeReads.map(read => read.sessionId)).toEqual(['shared']))
      const other = startRead(second, 'shared')
      await vi.waitFor(() => expect(waitersFor('shared')).toBe(2))
      expect(() => first.openTransfer(initiating.open)).toThrow(expect.objectContaining({ code: 'REQUEST_CONFLICT' }))
      expect(second.closeTransfer({ transferId: initiating.open.transferId }).closed).toBe(false)
      expect(initiating.close().closed).toBe(true)
      expect(await initiating.result).toMatchObject({ code: 'ACP_HISTORY_CANCELLED' })
      expect(activeReads[0]?.signal?.aborted).toBe(false)

      const skipped = startRead(first, 'skipped')
      await vi.waitFor(() => expect(waitersFor('skipped')).toBe(1))
      expect(skipped.close().closed).toBe(true)
      expect(await skipped.result).toMatchObject({ code: 'ACP_HISTORY_CANCELLED' })
      activeReads[0]!.finish([])
      expect(await other.result).toMatchObject({ kind: 'inline', response: { events: [] } })

      const abandoned = startRead(first, 'reopened')
      await vi.waitFor(() => expect(activeReads.map(read => read.sessionId)).toEqual(['shared', 'reopened']))
      expect(abandoned.close().closed).toBe(true)
      expect(await abandoned.result).toMatchObject({ code: 'ACP_HISTORY_CANCELLED' })
      expect(activeReads[1]?.signal?.aborted).toBe(true)
      const next = startRead(second, 'reopened')
      await vi.waitFor(() => expect(waitersFor('reopened')).toBe(1))
      expect(history).toHaveBeenCalledTimes(2)
      activeReads[1]!.finish([{ old: true }])
      await vi.waitFor(() => expect(activeReads).toHaveLength(3))
      expect(activeReads[2]?.signal?.aborted).toBe(false)
      activeReads[2]!.finish([{ fresh: true }])
      expect(await next.result).toMatchObject({ kind: 'inline', response: { events: [{ fresh: true }] } })
      expect(() => first.readTransfer({ transferId: abandoned.open.transferId, index: 0 })).toThrow()
    } finally {
      await first.closeAll()
      await second.closeAll()
      for (const read of activeReads) read.finish([])
      await gateway.close()
    }
  })

  it('releases cancelled transfer slots even while catalog lookup is blocked', async () => {
    const cwd = await realpath(process.cwd())
    type Catalog = { sessions: Array<{ sessionId: string; cwd: string }> }
    let finishCatalog!: (catalog: Catalog) => void
    const catalog = new Promise<Catalog>(resolve => { finishCatalog = resolve })
    const history = vi.fn(async () => [])
    const adapter = Object.assign(readyAcp(), { history })
    adapter.call = vi.fn(async method => method === 'session/list' ? catalog : {})
    const gateway = new AcpRemoteGateway(
      { enabled: true, backends: [{ id: 'antigravity', enabled: true, command: 'fixture', args: [] }] },
      silentLogger(),
      () => adapter,
    )
    await gateway.start()
    const peer = gateway.createPeer({ connectionId: 'reader', peerDeviceId: 'device' }, async () => undefined)!
    const startRead = (sessionId: string) => {
      const transferId = randomUUID()
      const request = Buffer.from(JSON.stringify({ method: 'dsh/sessionHistory', params: { backend: 'antigravity', sessionId } }))
      peer.openTransfer({ transferId, totalBytes: request.byteLength, totalChunks: 1 })
      peer.appendTransfer({ transferId, index: 0, data: request.toString('base64') })
      const result = peer.commitTransfer({ transferId }).catch((error: unknown) => error)
      return { result, close: () => peer.closeTransfer({ transferId }) }
    }
    try {
      const first = startRead('first')
      const second = startRead('second')
      await vi.waitFor(() => expect(adapter.call).toHaveBeenCalledWith('session/list', expect.anything()))
      expect(first.close().closed).toBe(true)
      expect(second.close().closed).toBe(true)
      expect(await first.result).toMatchObject({ code: 'ACP_HISTORY_CANCELLED' })
      expect(await second.result).toMatchObject({ code: 'ACP_HISTORY_CANCELLED' })
      const latest = startRead('latest')
      finishCatalog({ sessions: ['first', 'second', 'latest'].map(sessionId => ({ sessionId, cwd })) })
      expect(await latest.result).toMatchObject({ kind: 'inline', response: { events: [] } })
      expect(history.mock.calls).toEqual([['latest', cwd, expect.any(AbortSignal)]])
    } finally {
      finishCatalog({ sessions: [] })
      await peer.closeAll()
      await gateway.close()
    }
  })

  it('allows image prompts on Hermes and Kimi sessions and reports image prompt capabilities', async () => {
    await runScenarios((['hermes', 'kimi'] as const).map(backend => ({
      name: backend,
      run: async () => {
        const acp = readyAcp()
        acp.call = vi.fn(async (method) => {
          if (method === 'session/new') return { sessionId: `${backend}-image-session` }
          if (method === 'session/load') return { sessionId: `${backend}-image-session` }
          if (method === 'session/prompt') return { stopReason: 'end_turn' }
          return {}
        })
        const gateway = new AcpRemoteGateway(
          { enabled: true, backends: [{ id: backend, enabled: true, command: backend, args: ['acp'] }] },
          silentLogger(),
          () => acp,
        )
        await gateway.start()
        try {
          const initResult = await gateway.call('owner', {
            method: 'initialize',
            params: { protocolVersion: 1, backend },
          })
          expect(initResult).toMatchObject({
            backend,
            capabilities: {
              promptTypes: ['text', 'image'],
            },
          })

          await gateway.call('owner', { method: 'session/new', params: { cwd: process.cwd(), backend } })
          const prompt = [
            { type: 'text', text: 'describe this image' },
            { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=' },
          ]
          const promptResult = await gateway.call('owner', {
            method: 'session/prompt',
            params: { sessionId: `${backend}-image-session`, backend, prompt },
          })
          expect(promptResult).toMatchObject({ accepted: true, stopReason: 'in_progress' })
        } finally { await gateway.close() }
      },
    })))
  })

  it('answers initialize on the gateway without forwarding to Cursor', async () => {
    const acp = readyAcp()
    const gateway = new AcpRemoteGateway(
      { enabled: true, backends: [{ id: 'cursor', enabled: true, command: 'agent', args: ['acp'] }] },
      silentLogger(),
      () => acp,
    )
    await gateway.start()
    expect(gateway.isAvailable()).toBe(true)

    const result = await gateway.call('conn-1', {
      method: 'initialize',
      params: { protocolVersion: 1, clientInfo: { name: 'test', version: '0.0.1' } },
    })

    expect(result).toMatchObject({
      protocolVersion: 1,
      backend: 'cursor',
      agentInfo: { name: 'dsh-remote-acp' },
      capabilities: {
        loadSession: true,
        promptTypes: ['text'],
      },
    })
    expect(acp.call).not.toHaveBeenCalled()
  })

  it('delivers ordered ACP stream updates and recovers buffered frames', async () => {
    await runScenarios([
      {
        name: 'keeps ACP inbound subscribed after first launch dispose',
        run: async () => {
          let subscribed = false
          let unsubscribed = false
          let inbound:
            | ((message: { kind: 'notification'; method: string; params: unknown }) => void)
            | undefined
          const acp = readyAcp()
          acp.onInbound = (handler) => {
            subscribed = true
            inbound = handler as typeof inbound
            return () => {
              unsubscribed = true
            }
          }
          acp.call = vi.fn(async (method: string) => {
            if (method === 'session/new') return { sessionId: 'sess-sub' }
            return {}
          })
          const gateway = new AcpRemoteGateway(
            { enabled: true, backends: [{ id: 'cursor', enabled: true, command: 'agent', args: ['acp'] }] },
            silentLogger(),
            () => acp,
          )
          await gateway.start()
          expect(subscribed).toBe(true)
          expect(unsubscribed).toBe(false)

          const frames: Array<{ event: string; data: unknown }> = []
          const peer = gateway.createPeer(
            { connectionId: 'conn-sub', peerDeviceId: 'client-1' },
            async (event, data) => {
              frames.push({ event, data })
            },
          )
          await gateway.call('conn-sub', {
            method: 'session/new',
            params: { cwd: process.cwd(), mcpServers: [] },
          })
          await peer!.openStream({ streamId: 'stream-sub', sessionId: 'sess-sub' })
          inbound?.({
            kind: 'notification',
            method: 'session/update',
            params: {
              sessionId: 'sess-sub',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'alive' } },
            },
          })
          await vi.waitFor(() => {
            expect(frames.some((frame) => frame.event === 'agent.acp.frame')).toBe(true)
          })
          expect(unsubscribed).toBe(false)
        },
      },
      {
        name: 'accepts session/prompt immediately and finishes via stream update',
        run: async () => {
          let resolvePrompt: (value: unknown) => void = () => undefined
          const promptGate = new Promise<unknown>((resolve) => {
            resolvePrompt = resolve
          })
          let inbound:
            | ((message: { kind: 'notification'; method: string; params: unknown }) => void)
            | undefined
          const acp = readyAcp()
          acp.onInbound = (handler) => {
            inbound = handler as typeof inbound
            return () => undefined
          }
          acp.call = vi.fn(async (method: string) => {
            if (method === 'session/new') return { sessionId: 'sess-1' }
            if (method === 'session/prompt') return promptGate
            return {}
          })
          const gateway = new AcpRemoteGateway(
            { enabled: true, backends: [{ id: 'cursor', enabled: true, command: 'agent', args: ['acp'] }] },
            silentLogger(),
            () => acp,
          )
          await gateway.start()
          const frames: Array<{ event: string; data: unknown }> = []
          const peer = gateway.createPeer(
            { connectionId: 'conn-1', peerDeviceId: 'client-1' },
            async (event, data) => {
              frames.push({ event, data })
            },
          )
          expect(peer).toBeDefined()
          await gateway.call('conn-1', {
            method: 'session/new',
            params: { cwd: process.cwd(), mcpServers: [] },
          })
          await peer!.openStream({ streamId: 'stream-1', sessionId: 'sess-1' })

          const accepted = await gateway.call('conn-1', {
            method: 'session/prompt',
            params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'hi' }] },
          })
          expect(accepted).toEqual({ accepted: true, stopReason: 'in_progress', turnId: expect.any(String) })
          expect(acp.call).toHaveBeenCalledWith('session/prompt', expect.anything())

          inbound?.({
            kind: 'notification',
            method: 'session/update',
            params: {
              sessionId: 'sess-1',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } },
            },
          })
          // Resolve the upstream prompt immediately after enqueueing the update so
          // the gateway must drain inboundChain before snapshotting catchUp.
          resolvePrompt({ stopReason: 'end_turn' })
          await vi.waitFor(() => {
            expect(
              frames.some((frame) => {
                if (frame.event !== 'agent.acp.frame') return false
                const data = frame.data as {
                  streamId?: string
                  frame?: { params?: { update?: { sessionUpdate?: string; catchUp?: unknown[] } } }
                }
                return (
                  data.streamId === 'session:sess-1' &&
                  data.frame?.params?.update?.sessionUpdate === 'prompt_completed' &&
                  Array.isArray(data.frame?.params?.update?.catchUp) &&
                  (data.frame?.params?.update?.catchUp?.length ?? 0) >= 1
                )
              }),
            ).toBe(true)
          })
        },
      },
      {
        name: 'fans out burst session/update notifications in order without dropping',
        run: async () => {
          let inbound:
            | ((message: { kind: 'notification'; method: string; params: unknown }) => void)
            | undefined
          const acp = readyAcp()
          acp.onInbound = (handler) => {
            inbound = handler as typeof inbound
            return () => undefined
          }
          acp.call = vi.fn(async (method: string) => {
            if (method === 'session/new') return { sessionId: 'sess-burst' }
            return {}
          })
          const gateway = new AcpRemoteGateway(
            { enabled: true, backends: [{ id: 'cursor', enabled: true, command: 'agent', args: ['acp'] }] },
            silentLogger(),
            () => acp,
          )
          await gateway.start()
          const frames: Array<{ event: string; data: unknown }> = []
          const peer = gateway.createPeer(
            { connectionId: 'conn-burst', peerDeviceId: 'client-1' },
            async (event, data) => {
              // Simulate slow secure-channel send so fanout must serialize.
              await new Promise((resolve) => setTimeout(resolve, 5))
              frames.push({ event, data })
            },
          )
          expect(peer).toBeDefined()
          await gateway.call('conn-burst', {
            method: 'session/new',
            params: { cwd: process.cwd(), mcpServers: [] },
          })
          await peer!.openStream({ streamId: 'stream-burst', sessionId: 'sess-burst' })

          const kinds = ['agent_thought_chunk', 'agent_message_chunk', 'agent_message_chunk']
          for (const kind of kinds) {
            inbound?.({
              kind: 'notification',
              method: 'session/update',
              params: {
                sessionId: 'sess-burst',
                update: { sessionUpdate: kind, content: { type: 'text', text: kind } },
              },
            })
          }

          await vi.waitFor(() => {
            expect(frames.filter((frame) => frame.event === 'agent.acp.frame')).toHaveLength(3)
          })
          const received = frames
            .filter((frame) => frame.event === 'agent.acp.frame')
            .map((frame) => {
              const data = frame.data as { frame?: { params?: { update?: { sessionUpdate?: string } } } }
              return data.frame?.params?.update?.sessionUpdate
            })
          expect(received).toEqual(kinds)
        },
      },
      {
        name: 'buffers frames while peers are down and replays them on stream open',
        run: async () => {
          let inbound:
            | ((message: { kind: 'notification'; method: string; params: unknown }) => void)
            | undefined
          const acp = readyAcp()
          acp.onInbound = (handler) => {
            inbound = handler as typeof inbound
            return () => undefined
          }
          acp.call = vi.fn(async (method: string) => {
            if (method === 'session/new') return { sessionId: 'sess-buffer' }
            return {}
          })
          const gateway = new AcpRemoteGateway(
            { enabled: true, backends: [{ id: 'cursor', enabled: true, command: 'agent', args: ['acp'] }] },
            silentLogger(),
            () => acp,
          )
          await gateway.start()
          await gateway.call('conn-buffer', {
            method: 'session/new',
            params: { cwd: process.cwd(), mcpServers: [] },
          })

          // Drop the peer so live publish has nowhere to go.
          gateway.dropPeer('conn-buffer')
          inbound?.({
            kind: 'notification',
            method: 'session/update',
            params: {
              sessionId: 'sess-buffer',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } },
            },
          })
          await vi.waitFor(() => {
            expect(
              (gateway as unknown as { recentFrames: Map<string, unknown[]> }).recentFrames.get('sess-buffer')
                ?.length,
            ).toBe(1)
          })

          const frames: Array<{ event: string; data: unknown }> = []
          const peer = gateway.createPeer(
            { connectionId: 'conn-buffer-2', peerDeviceId: 'client-1' },
            async (event, data) => {
              frames.push({ event, data })
            },
          )
          expect(peer).toBeDefined()
          await peer!.openStream({ streamId: 'stream-buffer', sessionId: 'sess-buffer' })
          expect(frames.find(item => item.event === 'agent.acp.frame')?.data)
            .toMatchObject({ replayed: true, hostTurnActive: false })
            await vi.waitFor(() => {
              expect(
                frames.some((frame) => {
                  if (frame.event !== 'agent.acp.frame') return false
                  const data = frame.data as { frame?: { params?: { update?: { sessionUpdate?: string } } } }
                  return data.frame?.params?.update?.sessionUpdate === 'agent_message_chunk'
                }),
              ).toBe(true)
            })
          },
        },
    ])
  }, 20000)

  it('does not buffer oversized ACP frames into recentFrames on live or offline publish', async () => {
    const cwd = await realpath(process.cwd())
    let inbound:
      | ((message: { kind: 'notification'; method: string; params: unknown }) => void)
      | undefined
    const acp = readyAcp()
    acp.onInbound = (handler) => {
      inbound = handler as typeof inbound
      return () => undefined
    }
    acp.call = vi.fn(async (method: string) => {
      if (method === 'session/new') return { sessionId: 'sess-oversized' }
      return {}
    })
    const gateway = new AcpRemoteGateway(
      { enabled: true, backends: [{ id: 'cursor', enabled: true, command: 'agent', args: ['acp'] }] },
      silentLogger(),
      () => acp,
    )
    await gateway.start()
    const baseFrame = {
      method: 'session/update',
      params: {
        sessionId: 'sess-oversized',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' } },
      },
    }
    const bareBaseBytes = Buffer.byteLength(JSON.stringify({ streamId: 'session:sess-oversized', frame: baseFrame }))
    const boundaryText = 'x'.repeat(MAX_SECURE_MESSAGE_BYTES - bareBaseBytes - 60)
    const boundaryParams = {
      sessionId: 'sess-oversized',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: boundaryText } },
    }
    expect(Buffer.byteLength(JSON.stringify({
      streamId: 'session:sess-oversized',
      frame: { method: 'session/update', params: boundaryParams },
    }))).toBeLessThanOrEqual(MAX_SECURE_MESSAGE_BYTES)
    expect(encodeMessage(createEvent('agent.acp.frame', {
      streamId: 'session:sess-oversized',
      frame: { method: 'session/update', params: boundaryParams },
    })).byteLength).toBeGreaterThan(MAX_SECURE_MESSAGE_BYTES)
    const firstEvents: Array<{ event: string; data: unknown }> = []
    const first = gateway.createPeer(
      { connectionId: 'conn-oversized-1', peerDeviceId: 'client-1' },
      async (event, data) => { firstEvents.push({ event, data }) },
    )!
    try {
      await gateway.call('conn-oversized-1', {
        method: 'session/new',
        params: { cwd, mcpServers: [] },
      })
      await first.openStream({ streamId: 'stream-1', sessionId: 'sess-oversized' })

      inbound?.({
        kind: 'notification',
        method: 'session/update',
        params: boundaryParams,
      })
      await (gateway as unknown as { inboundChain: Promise<void> }).inboundChain
      expect(firstEvents).toEqual([
        {
          event: 'agent.acp.stream.closed',
          data: { streamId: 'stream-1', reason: 'failed' },
        },
      ])
      expect(
        (gateway as unknown as { recentFrames: Map<string, unknown[]> }).recentFrames.get('sess-oversized'),
      ).toBeUndefined()

      await first.closeAll()
      inbound?.({
        kind: 'notification',
        method: 'session/update',
        params: boundaryParams,
      })
      inbound?.({
        kind: 'notification',
        method: 'session/update',
        params: {
          sessionId: 'sess-oversized',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
        },
      })
      await (gateway as unknown as { inboundChain: Promise<void> }).inboundChain

      const replayed: Array<{ event: string; data: unknown }> = []
      const second = gateway.createPeer(
        { connectionId: 'conn-oversized-2', peerDeviceId: 'client-1' },
        async (event, data) => { replayed.push({ event, data }) },
      )!
      await second.openStream({ streamId: 'stream-2', sessionId: 'sess-oversized' })
      expect(replayed).toHaveLength(1)
      expect(replayed[0]).toMatchObject({
        event: 'agent.acp.frame',
        data: {
          frame: {
            method: 'session/update',
            params: { update: { content: { text: 'ok' } } },
          },
        },
      })
      await second.closeAll()
    } finally {
      await gateway.close()
    }
  }, 15000)

  it('cleans up outgoingTransfers after reading the final chunk across sequential large ACP responses', async () => {
    const cwd = await realpath(process.cwd())
    const largeText = 'b'.repeat(2_200_000)
    const acp = readyAcp() as CursorAcpLike & { history?: (sessionId: string, cwd: string) => Promise<unknown[]> }
    acp.call = vi.fn(async (method: string) => {
      if (method === 'session/new') return { sessionId: 'sess-transfer' }
      return {}
    })
    acp.history = vi.fn(async () => [{ type: 'assistant/message', data: { text: largeText } }])
    const gateway = new AcpRemoteGateway(
      { enabled: true, backends: [{ id: 'cursor', enabled: true, command: 'agent', args: ['acp'] }] },
      silentLogger(),
      () => acp,
    )
    await gateway.start()
    const peer = gateway.createPeer(
      { connectionId: 'conn-transfer', peerDeviceId: 'client-1' },
      async () => undefined,
    )!
    try {
      const requestBytes = new TextEncoder().encode(JSON.stringify({
        method: 'dsh/sessionHistory',
        params: { sessionId: 'sess-transfer', backend: 'cursor' },
      }))
      const totalRequestChunks = Math.ceil(requestBytes.byteLength / AGENT_ACP_TRANSFER_CHUNK_BYTES)
      await gateway.call('conn-transfer', { method: 'session/new', params: { cwd, mcpServers: [] } })
      for (let round = 0; round < 4; round += 1) {
        const transferId = randomUUID()
        peer.openTransfer({ transferId, totalBytes: requestBytes.byteLength, totalChunks: totalRequestChunks })
        for (let index = 0; index < totalRequestChunks; index += 1) {
          const start = index * AGENT_ACP_TRANSFER_CHUNK_BYTES
          const end = Math.min(start + AGENT_ACP_TRANSFER_CHUNK_BYTES, requestBytes.byteLength)
          peer.appendTransfer({
            transferId,
            index,
            data: Buffer.from(requestBytes.subarray(start, end)).toString('base64'),
          })
        }
        const committed = await peer.commitTransfer({ transferId })
        expect(committed.kind).toBe('chunked')
        if (committed.kind !== 'chunked') throw new Error('expected chunked response')
        const parts: Uint8Array[] = []
        for (let index = 0; index < committed.totalChunks; index += 1) {
          const chunk = peer.readTransfer({ transferId, index })
          parts.push(Buffer.from(chunk.data, 'base64'))
        }
        const decoded = JSON.parse(Buffer.concat(parts).toString('utf8')) as {
          events: Array<{ data: { text: string } }>
        }
        expect(decoded.events[0]!.data.text.length).toBe(largeText.length)
        if (round === 3) {
          expect(peer.closeTransfer({ transferId })).toEqual({ closed: false, transferId })
        }
      }
    } finally {
      await peer.closeAll()
      await gateway.close()
    }
  }, 15000)

  it('only reports antigravity in availableBackends when cursor binary is unavailable', async () => {
    const gateway = new AcpRemoteGateway(
      { enabled: true, backends: [{ id: 'cursor', enabled: true, command: 'agent', args: ['acp'] }, { id: 'antigravity', enabled: true, command: 'agy', args: [] }] },
      silentLogger(),
      (binary) => {
        if (binary.includes('agent') || binary === 'agent') {
          throw new Error('agent: not found')
        }
        return readyAcp()
      },
    )
    await gateway.start()
    expect(gateway.isAvailable()).toBe(true)
    expect(gateway.availableBackends()).toEqual(['antigravity'])
    expect(gateway.status().availableBackends).toEqual(['antigravity'])
    const init = await gateway.call('conn-test', {
      method: 'initialize',
      params: { protocolVersion: 1 },
    }) as { backend: string; availableBackends: string[] }
    expect(init.backend).toBe('antigravity')
    expect(init.availableBackends).toEqual(['antigravity'])
  })

  it('reports the AGY adapter failure code instead of CURSOR_UNAVAILABLE', async () => {
    const acp = readyAcp()
    acp.start = vi.fn(async () => { throw new AntigravityAcpError('ANTIGRAVITY_BINARY_UNAVAILABLE', 'Failed to start the Antigravity CLI.') })
    acp.isReady = () => false
    const gateway = new AcpRemoteGateway(
      { enabled: true, backends: [{ id: 'antigravity', enabled: true, command: 'agy', args: [] }] },
      silentLogger(),
      () => acp,
    )
    await gateway.start()
    const diag = gateway.diagnostics().antigravity
    expect(diag?.state).toBe('unavailable')
    expect(diag?.errorCode).toBe('ANTIGRAVITY_BINARY_UNAVAILABLE')
    expect(gateway.status().error).toBe('ANTIGRAVITY_BINARY_UNAVAILABLE')
    expect(gateway.status().available).toBe(false)
  })

  it('publishes the AGY adapter failure code on the prompt_failed frame, not CURSOR_UNAVAILABLE', async () => {
    const acp = readyAcp()
    acp.call = vi.fn(async (method: string) => {
      if (method === 'session/prompt') throw new AntigravityAcpError('ANTIGRAVITY_TURN_FAILED', 'Execution error')
      return method === 'session/new' ? { sessionId: 'agy-session' } : {}
    })
    const frames: Array<[string, any]> = []
    const gateway = new AcpRemoteGateway(
      { enabled: true, backends: [{ id: 'antigravity', enabled: true, command: 'agy', args: [] }] },
      silentLogger(),
      () => acp,
    )
    await gateway.start()
    const peer = gateway.createPeer({ connectionId: 'owner', peerDeviceId: 'device' } as never, async (event, data) => { frames.push([event, data]) })!
    try {
      await gateway.call('owner', { method: 'session/new', params: { backend: 'antigravity', cwd: process.cwd() } })
      await peer.openStream({ streamId: 'agy-stream', sessionId: 'antigravity:agy-session' })
      await gateway.call('owner', { method: 'session/prompt', params: { backend: 'antigravity', sessionId: 'agy-session', prompt: [{ type: 'text', text: 'hi' }] } })
      await vi.waitFor(() => expect(JSON.stringify(frames)).toContain('prompt_failed'))
      const failed = frames.find(([, data]) => JSON.stringify(data).includes('prompt_failed'))!
      expect((failed[1] as any).frame.params.update.code).toBe('ANTIGRAVITY_TURN_FAILED')
    } finally { await gateway.close() }
  })

  it('transitions gateway state to unavailable when backend restart attempts are exhausted', async () => {
    await runScenarios([
      {
        name: 'exhausts retry budget after repeated restart failures',
        run: async () => {
          let triggerUnavailable!: (code: string) => void
          let firstReady = true
          const initial = readyAcp()
          initial.isReady = () => firstReady
          initial.onUnavailable = listener => {
            triggerUnavailable = listener
            return () => undefined
          }
          let launches = 0
          const gateway = new AcpRemoteGateway(
            { enabled: true, backends: [{ id: 'cursor', enabled: true, command: '/explicit/agent', args: ['acp'] }] },
            silentLogger(),
            () => {
              launches += 1
              if (launches === 1) return initial
              const failing = readyAcp()
              failing.isReady = () => false
              failing.start = vi.fn(async () => { throw new Error('boom') })
              return failing
            },
            [5, 5],
          )
          await gateway.start()
          try {
            expect(gateway.status().state).toBe('ready')
            firstReady = false
            triggerUnavailable('CURSOR_CRASHED')
            await vi.waitFor(() => {
              expect(gateway.status()).toMatchObject({
                enabled: true,
                available: false,
                state: 'unavailable',
                restartAttempt: 2,
                error: 'CURSOR_CRASHED',
                availableBackends: [],
              })
            })
            expect(launches).toBe(3)
          } finally { await gateway.close() }
        },
      },
      {
        name: 'marks state unavailable immediately when restart budget is empty',
        run: async () => {
          let triggerUnavailable!: (code: string) => void
          let ready = true
          const initial = readyAcp()
          initial.isReady = () => ready
          initial.onUnavailable = listener => {
            triggerUnavailable = listener
            return () => undefined
          }
          const gateway = new AcpRemoteGateway(
            { enabled: true, backends: [{ id: 'cursor', enabled: true, command: '/explicit/agent', args: ['acp'] }] },
            silentLogger(),
            () => initial,
            [],
          )
          await gateway.start()
          try {
            ready = false
            triggerUnavailable('CURSOR_CRASHED')
            await vi.waitFor(() => {
              expect(gateway.status()).toMatchObject({
                enabled: true,
                available: false,
                state: 'unavailable',
                restartAttempt: 0,
                error: 'CURSOR_CRASHED',
              })
            })
          } finally { await gateway.close() }
        },
      },
    ])
  })

  it('reconfigure waits for an in-flight backend launch and activates the new config', async () => {
    let triggerUnavailable!: (code: string) => void
    let initialReady = true
    const initial = readyAcp()
    initial.isReady = () => initialReady
    initial.onUnavailable = listener => {
      triggerUnavailable = listener
      return () => undefined
    }

    let finishRestartStart!: () => void
    const restarting = readyAcp()
    restarting.start = vi.fn(() => new Promise<void>(resolve => { finishRestartStart = resolve }))
    restarting.close = vi.fn(async () => {
      // Simulate asynchronous teardown after close() resolves so the old launch
      // promise remains in gateway.launching past stoppingClients.
      setTimeout(() => finishRestartStart(), 15)
    })

    const replacement = readyAcp()
    replacement.call = vi.fn(async method => method === 'session/new' ? { sessionId: 'reconfigured-session' } : {})

    let oldLaunchCount = 0
    const factory = vi.fn((binary: string) => {
      if (binary === '/new/agent') return replacement
      oldLaunchCount += 1
      return oldLaunchCount === 1 ? initial : restarting
    })
    const gateway = new AcpRemoteGateway(
      { enabled: true, backends: [{ id: 'cursor', enabled: true, command: '/old/agent', args: ['acp'] }] },
      silentLogger(),
      factory,
      [1],
    )
    await gateway.start()
    try {
      initialReady = false
      triggerUnavailable('CURSOR_CRASHED')
      await vi.waitFor(() => expect(restarting.start).toHaveBeenCalledOnce())
      await gateway.reconfigure({
        enabled: true,
        backends: [{ id: 'cursor', enabled: true, command: '/new/agent', args: ['acp'] }],
      })
      expect(restarting.close).toHaveBeenCalled()
      expect(replacement.start).toHaveBeenCalledOnce()
      expect(gateway.isAvailable()).toBe(true)
      expect(gateway.availableBackends()).toEqual(['cursor'])
      await expect(gateway.call('owner', { method: 'session/new', params: { backend: 'cursor', cwd: process.cwd() } }))
        .resolves.toMatchObject({ sessionId: 'reconfigured-session' })
    } finally {
      finishRestartStart?.()
      await gateway.close()
    }
  })

  it('does not lock session ownership or poison backend binding when session/load fails', async () => {
    const cwd = await realpath(process.cwd())
    let failCursorLoad = true
    let returnCollidingId = false
    const cursor = readyAcp()
    cursor.call = vi.fn(async (method, params) => {
      if (method === 'session/new') return { sessionId: 'owned-session' }
      if (method === 'session/load') {
        if (failCursorLoad) throw new RpcError('CURSOR_UNAVAILABLE', 'upstream load failed')
        if (returnCollidingId) return { sessionId: 'different-session' }
        return { sessionId: (params as { sessionId: string }).sessionId }
      }
      return {}
    })
    const claude = readyAcp()
    claude.call = vi.fn(async method => {
      if (method === 'session/list') return { sessions: [{ sessionId: 'wrong-backend-session', cwd }] }
      if (method === 'session/load') return { sessionId: 'wrong-backend-session' }
      return {}
    })
    const gateway = new AcpRemoteGateway(
      {
        enabled: true,
        backends: [
          { id: 'cursor', enabled: true, command: 'agent', args: ['acp'] },
          { id: 'claude', enabled: true, command: 'claude', args: [] },
        ],
      },
      silentLogger(),
      (_binary, _logger, backend) => backend.id === 'cursor' ? cursor : claude,
    )
    await gateway.start()
    try {
      await expect(gateway.call('conn-1', { method: 'session/load', params: { backend: 'cursor', sessionId: 'retryable' } }))
        .rejects.toMatchObject({ code: 'CURSOR_UNAVAILABLE' })
      // A failed load on an unowned session must not lock out another peer.
      failCursorLoad = false
      await expect(gateway.call('conn-2', { method: 'session/load', params: { backend: 'cursor', sessionId: 'retryable' } }))
        .resolves.toMatchObject({ sessionId: 'retryable' })

      // A failed load on the wrong backend must not poison sessionBackends.
      failCursorLoad = true
      await expect(gateway.call('conn-1', { method: 'session/load', params: { backend: 'cursor', sessionId: 'wrong-backend-session' } }))
        .rejects.toMatchObject({ code: 'CURSOR_UNAVAILABLE' })
      await expect(gateway.call('conn-2', { method: 'session/load', params: { backend: 'claude', sessionId: 'wrong-backend-session' } }))
        .resolves.toMatchObject({ sessionId: 'wrong-backend-session' })

      // A session ID collision during load must not lock ownership either.
      failCursorLoad = false
      returnCollidingId = true
      await expect(gateway.call('conn-1', { method: 'session/load', params: { backend: 'cursor', sessionId: 'colliding' } }))
        .rejects.toMatchObject({ code: 'ACP_SESSION_COLLISION' })
      returnCollidingId = false
      await expect(gateway.call('conn-2', { method: 'session/load', params: { backend: 'cursor', sessionId: 'colliding' } }))
        .resolves.toMatchObject({ sessionId: 'colliding' })

      // An already-owned session must keep its legitimate owner when reload fails.
      await gateway.call('owner', { method: 'session/new', params: { backend: 'cursor', cwd } })
      failCursorLoad = true
      await expect(gateway.call('owner', { method: 'session/load', params: { backend: 'cursor', sessionId: 'owned-session' } }))
        .rejects.toMatchObject({ code: 'CURSOR_UNAVAILABLE' })
      failCursorLoad = false
      await expect(gateway.call('other', { method: 'session/load', params: { backend: 'cursor', sessionId: 'owned-session' } }))
        .rejects.toMatchObject({ code: 'CURSOR_SESSION_OWNED' })
    } finally { await gateway.close() }
  })

  it('routes dsh/sessionHistory without explicit backend by public sessionId prefix', async () => {
    const cwd = await realpath(process.cwd())
    const cursor = readyAcp()
    cursor.call = vi.fn(async method => method === 'session/new' ? { sessionId: 'cursor-bound' } : {})

    let enteredHistory!: () => void
    let releaseHistory!: () => void
    let pauseHistory = false
    const historyEvents = [{ method: 'session/update', params: { sessionId: 'saved' } }]
    const claudeHistory = vi.fn(async () => {
      if (pauseHistory) {
        enteredHistory()
        await new Promise<void>(resolve => { releaseHistory = resolve })
      }
      return historyEvents
    })
    const claude = Object.assign(readyAcp(), { history: claudeHistory })
    claude.call = vi.fn(async method => method === 'session/list' ? { sessions: [{ sessionId: 'saved', cwd }] } : {})

    const nextClaude = Object.assign(readyAcp(), { history: vi.fn(async () => []) })
    nextClaude.call = vi.fn(async method => method === 'session/list' ? { sessions: [{ sessionId: 'saved', cwd }] } : {})

    const config = {
      enabled: true,
      backends: [
        { id: 'cursor', enabled: true, command: 'agent', args: ['acp'] },
        { id: 'claude', enabled: true, command: 'claude-v1', args: [] },
      ],
    }
    const gateway = new AcpRemoteGateway(
      config,
      silentLogger(),
      (binary, _logger, backend) => backend.id === 'cursor' ? cursor : binary === 'claude-v1' ? claude : nextClaude,
    )
    await gateway.start()
    try {
      expect(gateway.defaultBackend()).toBe('cursor')
      await expect(gateway.call('reader', {
        method: 'dsh/sessionHistory',
        params: { sessionId: 'claude:saved' },
      })).resolves.toEqual({ events: historyEvents, running: false })
      expect(claudeHistory).toHaveBeenCalledWith('saved', cwd, expect.any(AbortSignal))
      expect(cursor.call).not.toHaveBeenCalled()

      // Prefix conflicting with an already-bound backend must still fail closed.
      await gateway.call('owner', { method: 'session/new', params: { backend: 'cursor', cwd } })
      await expect(gateway.call('reader', {
        method: 'dsh/sessionHistory',
        params: { sessionId: 'claude:cursor-bound' },
      })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })

      // Call scope must track the resolved claude backend rather than defaultBackend().
      pauseHistory = true
      const historyEntered = new Promise<void>(resolve => { enteredHistory = resolve })
      const pending = gateway.call('reader', {
        method: 'dsh/sessionHistory',
        params: { sessionId: 'claude:saved' },
      }).then(result => ({ result, error: undefined }), error => ({ result: undefined, error }))
      await historyEntered
      await gateway.reconfigure({
        ...config,
        backends: [
          config.backends[0]!,
          { id: 'claude', enabled: true, command: 'claude-v2', args: [] },
        ],
      })
      releaseHistory()
      expect((await pending).error).toMatchObject({ code: 'CURSOR_UNAVAILABLE' })
    } finally {
      releaseHistory?.()
      await gateway.close()
    }
  })

  it('does not buffer oversized frames or pollute turnCatchUp so reconnect and prompt_completed stay healthy', async () => {
    let inbound!: (message: CursorAcpInbound) => void
    let resolvePrompt!: (value: unknown) => void
    const acp = readyAcp()
    acp.onInbound = listener => {
      inbound = listener
      return () => undefined
    }
    acp.call = vi.fn(async method => {
      if (method === 'session/new') return { sessionId: 'sess-oversized' }
      if (method === 'session/prompt') return new Promise(resolve => { resolvePrompt = resolve })
      return {}
    })
    const gateway = new AcpRemoteGateway(
      { enabled: true, backends: [{ id: 'cursor', enabled: true, command: 'agent', args: ['acp'] }] },
      silentLogger(),
      () => acp,
    )
    await gateway.start()
    try {
      const peer1Events: Array<{ event: string; data: unknown }> = []
      let publishError: Error | undefined
      const peer1 = gateway.createPeer(
        { connectionId: 'conn-1', peerDeviceId: 'client-1' },
        async (event, data) => {
          if (publishError !== undefined && event === 'agent.acp.frame') {
            throw publishError
          }
          peer1Events.push({ event, data })
        },
      )!
      await gateway.call('conn-1', { method: 'session/new', params: { backend: 'cursor', cwd: process.cwd() } })
      await peer1.openStream({ streamId: 'stream-1', sessionId: 'sess-oversized' })

      // Construct a frame whose raw data JSON fits under MAX_SECURE_MESSAGE_BYTES
      // (within (MAX - 127, MAX]), yet exceeds MAX_SECURE_MESSAGE_BYTES once
      // wrapped in createEvent('agent.acp.frame', data).
      const emptyFrame = {
        method: 'session/update',
        params: {
          sessionId: 'sess-oversized',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' } },
        },
      }
      const emptyDataBytes = new TextEncoder().encode(JSON.stringify({ streamId: 'session:sess-oversized', frame: emptyFrame })).byteLength
      const boundaryText = 'b'.repeat(MAX_SECURE_MESSAGE_BYTES - emptyDataBytes - 32)
      const boundaryFrame = {
        method: 'session/update',
        params: {
          sessionId: 'sess-oversized',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: boundaryText } },
        },
      }
      const boundaryData = { streamId: 'session:sess-oversized', frame: boundaryFrame }
      const rawBoundaryBytes = new TextEncoder().encode(JSON.stringify(boundaryData)).byteLength
      const envelopeBoundaryBytes = encodeMessage(createEvent('agent.acp.frame', boundaryData)).byteLength
      expect(rawBoundaryBytes).toBeGreaterThan(MAX_SECURE_MESSAGE_BYTES - 127)
      expect(rawBoundaryBytes).toBeLessThanOrEqual(MAX_SECURE_MESSAGE_BYTES)
      expect(envelopeBoundaryBytes).toBeGreaterThan(MAX_SECURE_MESSAGE_BYTES)

      inbound({ kind: 'notification', ...boundaryFrame })
      await (gateway as unknown as { inboundChain: Promise<void> }).inboundChain

      expect(peer1Events.some(item => item.event === 'agent.acp.frame')).toBe(false)
      expect(peer1Events).toContainEqual({
        event: 'agent.acp.stream.closed',
        data: { streamId: 'stream-1', reason: 'failed' },
      })
      const recentFrames = (gateway as unknown as { recentFrames: Map<string, unknown[]> }).recentFrames
      expect(recentFrames.get('sess-oversized')).toBeUndefined()

      // Transport/codec oversized errors (including SecureMessageCodec un-coded Error and cause chain) must not be buffered.
      const codec = new SecureMessageCodec()
      let codecError!: Error
      try { codec.encode(new Uint8Array(MAX_SECURE_MESSAGE_BYTES + 1)) } catch (err) { codecError = err as Error }
      for (const err of [
        new RpcError('RESPONSE_TOO_LARGE', 'transport frame limit exceeded'),
        Object.assign(new Error('frame too large'), { code: 'FRAME_TOO_LARGE' }),
        Object.assign(new Error('payload too large'), { code: 'PAYLOAD_TOO_LARGE' }),
        codecError,
        new Error('wrapped codec failure', { cause: codecError }),
      ]) {
        publishError = err
        inbound({
          kind: 'notification',
          method: 'session/update',
          params: {
            sessionId: 'sess-oversized',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'transport-too-large' } },
          },
        })
        await (gateway as unknown as { inboundChain: Promise<void> }).inboundChain
        expect(recentFrames.get('sess-oversized')).toBeUndefined()
      }
      publishError = undefined

      // While disconnected, envelope-boundary oversized frames are dropped and normal frames are buffered.
      gateway.dropPeer('conn-1')
      inbound({ kind: 'notification', ...boundaryFrame })
      inbound({
        kind: 'notification',
        method: 'session/update',
        params: {
          sessionId: 'sess-oversized',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'healthy-after-oversized' } },
        },
      })
      await (gateway as unknown as { inboundChain: Promise<void> }).inboundChain
      expect(recentFrames.get('sess-oversized')).toHaveLength(1)

      const peer2Events: Array<{ event: string; data: unknown }> = []
      const peer2 = gateway.createPeer(
        { connectionId: 'conn-2', peerDeviceId: 'client-1' },
        async (event, data) => { peer2Events.push({ event, data }) },
      )!
      await expect(peer2.openStream({ streamId: 'stream-2', sessionId: 'sess-oversized' }))
        .resolves.toEqual({ opened: true, streamId: 'stream-2', sessionId: 'sess-oversized' })
      expect(peer2.hasStreamFor('sess-oversized')).toBe(true)
      expect(peer2Events.some(item => item.event === 'agent.acp.stream.closed')).toBe(false)
      expect(peer2Events).toContainEqual({
        event: 'agent.acp.frame',
        data: {
          streamId: 'session:sess-oversized',
          replayed: true,
          hostTurnActive: false,
          frame: {
            method: 'session/update',
            params: {
              sessionId: 'sess-oversized',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'healthy-after-oversized' } },
            },
          },
        },
      })

      // During an active prompt, an oversized chunk must not enter turnCatchUp,
      // and combined catchUp exceeding MAX_SECURE_MESSAGE_BYTES must be trimmed
      // so prompt_completed still delivers safely without closing the stream.
      peer2Events.length = 0
      await gateway.call('conn-2', {
        method: 'session/prompt',
        params: { backend: 'cursor', sessionId: 'sess-oversized', prompt: [{ type: 'text', text: 'go' }] },
      })
      inbound({ kind: 'notification', ...boundaryFrame })
      await (gateway as unknown as { inboundChain: Promise<void> }).inboundChain
      const turnCatchUp = (gateway as unknown as { turnCatchUp: Map<string, unknown[]> }).turnCatchUp
      expect(turnCatchUp.get('sess-oversized')).toEqual([])

      // Reopen stream after the oversized frame closed stream-2, then send 3 legal chunks (~1.6 MiB each, ~4.8 MiB combined).
      peer2Events.length = 0
      await peer2.openStream({ streamId: 'stream-3', sessionId: 'sess-oversized' })
      const chunkText = 'c'.repeat(1_600_000)
      for (const label of ['chunk-1', 'chunk-2', 'chunk-3']) {
        inbound({
          kind: 'notification',
          method: 'session/update',
          params: {
            sessionId: 'sess-oversized',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${label}:${chunkText}` } },
          },
        })
      }
      resolvePrompt({ stopReason: 'end_turn' })
      await vi.waitFor(() => {
        expect(peer2Events.some(item => {
          if (item.event !== 'agent.acp.frame') return false
          const data = item.data as { frame?: { params?: { update?: { sessionUpdate?: string } } } }
          return data.frame?.params?.update?.sessionUpdate === 'prompt_completed'
        })).toBe(true)
      })
      expect(peer2.hasStreamFor('sess-oversized')).toBe(true)
      expect(peer2Events.some(item => item.event === 'agent.acp.stream.closed')).toBe(false)
      const completedEvent = peer2Events.find(item => {
        if (item.event !== 'agent.acp.frame') return false
        const data = item.data as { frame?: { params?: { update?: { sessionUpdate?: string } } } }
        return data.frame?.params?.update?.sessionUpdate === 'prompt_completed'
      })!
      const completedData = completedEvent.data as {
        streamId: string
        frame: { method: string; params: { update: { stopReason: string; catchUp?: Array<{ params: { update: { content: { text: string } } } }> } } }
      }
      expect(encodeMessage(createEvent('agent.acp.frame', completedData)).byteLength).toBeLessThanOrEqual(MAX_SECURE_MESSAGE_BYTES)
      expect(completedData.frame.params.update.stopReason).toBe('end_turn')
      expect(completedData.frame.params.update.catchUp).toHaveLength(2)
      expect(completedData.frame.params.update.catchUp?.[0]?.params.update.content.text.startsWith('chunk-2:')).toBe(true)
      expect(completedData.frame.params.update.catchUp?.[1]?.params.update.content.text.startsWith('chunk-3:')).toBe(true)
    } finally {
      resolvePrompt?.({ stopReason: 'end_turn' })
      await gateway.close()
    }
  })

  it('reloads evicted Pi sessions through the gateway before prompting', async () => {
    const cwd = await realpath(process.cwd())
    const ids = Array.from({ length: 31 }, (_, index) => `saved-${index}`)
    const prompted: Array<{ sessionId: string; mode: string }> = []
    const adapter = new PiAcpClient('pi-acp', undefined, {}, () => {
      const child = readyAcp()
      let mode = 'auto'
      child.call = vi.fn(async (method, params) => {
        if (method === 'session/list') return { sessions: ids.map(sessionId => ({ sessionId, cwd })) }
        const { sessionId, modeId } = params as { sessionId: string; modeId?: string }
        if (method === 'session/load') return {
          sessionId, modes: { currentModeId: mode, availableModes: [{ id: 'auto', name: 'Auto' }, { id: 'default', name: 'Default' }] },
        }
        if (method === 'session/set_mode' && modeId) mode = modeId
        if (method === 'session/prompt') prompted.push({ sessionId, mode })
        return { stopReason: 'end_turn' }
      })
      return child
    })
    const gateway = new AcpRemoteGateway(
      { enabled: true, backends: [{ id: 'pi', enabled: true, command: 'pi-acp', args: [] }] },
      silentLogger(),
      () => adapter,
    )
    await gateway.start()
    try {
      for (const sessionId of ids) {
        await gateway.call('owner', { method: 'session/load', params: { backend: 'pi', sessionId } })
      }
      expect(adapter.isSessionLoaded(ids[0])).toBe(false)
      await expect(gateway.call('owner', {
        method: 'dsh/selectPermission',
        params: { backend: 'pi', sessionId: ids[0], preset: 'workspace-write' },
      })).resolves.toEqual({ preset: 'workspace-write' })
      expect(adapter.isSessionLoaded(ids[0])).toBe(true)
      // Make the newly configured session idle and oldest again. The next
      // process starts in Auto and must receive the stored downgrade before prompting.
      for (const sessionId of ids.slice(1)) {
        await gateway.call('owner', { method: 'session/load', params: { backend: 'pi', sessionId } })
      }
      expect(adapter.isSessionLoaded(ids[0])).toBe(false)
      // An explicit load can warm the session before the prompt. The stored
      // permission must still be restored to the new process.
      await gateway.call('owner', { method: 'session/load', params: { backend: 'pi', sessionId: ids[0] } })
      for (const sessionId of [ids[30], ids[0]]) {
        await expect(gateway.call('owner', {
          method: 'session/prompt',
          params: { backend: 'pi', sessionId, prompt: [{ type: 'text', text: 'hello' }] },
        })).resolves.toMatchObject({ accepted: true })
      }
      await vi.waitFor(() => expect(prompted).toEqual([{ sessionId: ids[30], mode: 'auto' }, { sessionId: ids[0], mode: 'default' }]))
      await vi.waitFor(() => expect(gateway.hasTurnInFlight(ids[0])).toBe(false))
      await gateway.call('owner', {
        method: 'session/set_mode', params: { backend: 'pi', sessionId: ids[0], modeId: 'auto' },
      })
      await gateway.call('owner', {
        method: 'session/prompt', params: { backend: 'pi', sessionId: ids[0], prompt: [{ type: 'text', text: 'hello again' }] },
      })
      await vi.waitFor(() => expect(prompted.at(2)).toEqual({ sessionId: ids[0], mode: 'auto' }))
    } finally { await gateway.close() }
  })

  it('drops metadata from a history read invalidated by a concurrent model change', async () => {
    const cwd = await realpath(process.cwd())
    let meta: { models: { current: { model: string } } } | undefined
    let finishHistory!: () => void
    const history = vi.fn(async () => {
      await new Promise<void>(resolve => { finishHistory = resolve })
      meta = { models: { current: { model: 'before' } } }
      return []
    })
    const adapter = Object.assign(readyAcp(), {
      history,
      lastHistoryMetadata: () => meta,
      invalidateHistoryMetadata: () => { meta = undefined },
    })
    adapter.call = vi.fn(async method => {
      if (method === 'session/list') return { sessions: [{ sessionId: 'saved', cwd }] }
      return { sessionId: 'saved' }
    })
    const gateway = new AcpRemoteGateway(
      { enabled: true, backends: [{ id: 'claude', enabled: true, command: 'claude-agent-acp', args: [] }] },
      silentLogger(),
      () => adapter,
    )
    await gateway.start()
    try {
      const details = gateway.call('owner', {
        method: 'dsh/sessionHistory', params: { backend: 'claude', sessionId: 'saved', maxMessages: 60 },
      })
      await vi.waitFor(() => expect(history).toHaveBeenCalledOnce())
      await gateway.call('owner', {
        method: 'dsh/selectModel', params: { backend: 'claude', sessionId: 'saved', model: 'after' },
      })
      finishHistory()
      await expect(details).resolves.not.toHaveProperty('models')
      expect(adapter.lastHistoryMetadata()).toBeUndefined()
    } finally {
      finishHistory?.()
      await gateway.close()
    }
  })

  it('serves cached read-only models, modes and commands from history without loading the live session and reports running authority', async () => {
    const cwd = await realpath(process.cwd())
    let loaded = false
    let cachedMeta: { models?: unknown; modes?: { currentModeId?: string; availableModes: Array<{ id: string; name: string }> }; commands?: Array<{ name: string }> } | undefined
    const cachedModels = {
      providers: [{ id: 'antigravity', name: 'Antigravity', models: [{ id: 'gemini-3-pro', name: 'Gemini 3 Pro' }] }],
      selected: { provider: 'antigravity', model: 'gemini-3-pro' },
    }
    const cachedModes = {
      currentModeId: 'agent',
      availableModes: [{ id: 'agent', name: 'Agent' }],
    }
    const cachedCommands = [{ name: 'review' }]
    const history = vi.fn(async () => {
      cachedMeta = { models: cachedModels, modes: cachedModes, commands: cachedCommands }
      return []
    })
    let resolvePrompt!: (value: unknown) => void
    const acp = Object.assign(readyAcp(), {
      history,
      isSessionLoaded: vi.fn(() => loaded),
      lastHistoryMetadata: vi.fn(() => cachedMeta),
      invalidateHistoryMetadata: vi.fn(() => { cachedMeta = undefined }),
    })
    acp.call = vi.fn(async (method: string) => {
      if (method === 'session/list') return { sessions: [{ sessionId: 'saved-agy', cwd }] }
      if (method === 'session/load') { loaded = true; cachedMeta = undefined; return { sessionId: 'saved-agy' } }
      if (method === 'session/prompt') return new Promise(resolve => { resolvePrompt = resolve })
      if (method === 'dsh/selectModel') return { selected: { provider: 'antigravity', model: 'gemini-3-pro' } }
      return {}
    })
    const gateway = new AcpRemoteGateway(
      { enabled: true, backends: [{ id: 'antigravity', enabled: true, command: 'agy', args: ['acp'] }] },
      silentLogger(),
      () => acp,
    )
    await gateway.start()
    try {
      const historyResult = await gateway.call('owner', {
        method: 'dsh/sessionHistory',
        params: { backend: 'antigravity', sessionId: 'antigravity:saved-agy', maxMessages: 60 },
      })
      expect(historyResult).toMatchObject({ events: [], running: false, modes: cachedModes, models: cachedModels, commands: cachedCommands })

      // Exercise the paged cache after the adapter's bounded metadata has been dropped.
      cachedMeta = undefined
      await expect(gateway.call('owner', {
        method: 'dsh/sessionModels',
        params: { backend: 'antigravity', sessionId: 'saved-agy' },
      })).resolves.toEqual(cachedModels)
      await expect(gateway.call('owner', {
        method: 'dsh/sessionModes',
        params: { backend: 'antigravity', sessionId: 'saved-agy' },
      })).resolves.toEqual(cachedModes)
      await expect(gateway.call('owner', {
        method: 'dsh/sessionCommands',
        params: { backend: 'antigravity', sessionId: 'saved-agy' },
      })).resolves.toEqual({ commands: cachedCommands })
      expect(vi.mocked(acp.call).mock.calls.some(([method]) => method === 'session/load')).toBe(false)

      // Mutating calls still load the live session and invalidate cached metadata.
      await expect(gateway.call('owner', {
        method: 'dsh/selectModel',
        params: { backend: 'antigravity', sessionId: 'saved-agy', model: 'gemini-3-pro' },
      })).resolves.toBeDefined()
      expect(acp.call).toHaveBeenCalledWith('session/load', { sessionId: 'saved-agy', cwd, mcpServers: [] }, ACP_HISTORY_LOAD_TIMEOUT_MS)

      // Active prompt makes dsh/sessionHistory report running: true until the turn settles.
      await gateway.call('owner', {
        method: 'session/prompt',
        params: { backend: 'antigravity', sessionId: 'saved-agy', prompt: [{ type: 'text', text: 'hi' }] },
      })
      const runningHistory = await gateway.call('owner', {
        method: 'dsh/sessionHistory',
        params: { backend: 'antigravity', sessionId: 'antigravity:saved-agy' },
      }) as { running?: boolean }
      expect(runningHistory.running).toBe(true)

      resolvePrompt({ stopReason: 'end_turn' })
      await vi.waitFor(async () => {
        const doneHistory = await gateway.call('owner', {
          method: 'dsh/sessionHistory',
          params: { backend: 'antigravity', sessionId: 'antigravity:saved-agy' },
        }) as { running?: boolean }
        expect(doneHistory.running).toBe(false)
      })
    } finally {
      resolvePrompt?.({ stopReason: 'end_turn' })
      await gateway.close()
    }
  })

  it('converts OpenCode, Cursor, and Antigravity adapter failures into safe RpcErrors while keeping unknown errors fail-closed', async () => {
    const cwd = await realpath(process.cwd())
    await runScenarios([
      {
        name: 'OPENCODE_HISTORY_TOO_LARGE',
        backend: 'opencode',
        error: new OpencodeAcpError('OPENCODE_HISTORY_TOO_LARGE', 'OpenCode history exceeds the transfer limit.'),
        expectRpc: true,
        expectedCode: 'OPENCODE_HISTORY_TOO_LARGE',
      },
      {
        name: 'OPENCODE_HISTORY_BUSY',
        backend: 'opencode',
        error: new OpencodeAcpError('OPENCODE_HISTORY_BUSY', 'An OpenCode history read is already in progress.'),
        expectRpc: true,
        expectedCode: 'OPENCODE_HISTORY_BUSY',
      },
      {
        name: 'OPENCODE_UPSTREAM_ERROR redacts raw guidance',
        backend: 'opencode',
        error: new OpencodeAcpError('OPENCODE_UPSTREAM_ERROR', 'secret:/opt/token/leak'),
        expectRpc: true,
        expectedCode: 'OPENCODE_UPSTREAM_ERROR',
        forbiddenSubstring: '/opt/token/leak',
      },
      {
        name: 'CURSOR_UPSTREAM_ERROR auth redacts raw guidance',
        backend: 'cursor',
        error: new CursorAcpError('CURSOR_UPSTREAM_ERROR', 'custom-upstream-text:/srv/secret', {
          authDiagnostic: { authStatus: 'auth_required', errorCode: 'ACP_AUTH_REQUIRED' },
        }),
        expectRpc: true,
        expectedCode: 'CURSOR_UPSTREAM_ERROR',
        forbiddenSubstring: '/srv/secret',
      },
      {
        name: 'ANTIGRAVITY_TURN_FAILED redacts raw guidance',
        backend: 'antigravity',
        error: new AntigravityAcpError('ANTIGRAVITY_TURN_FAILED', 'RAW_SECRET_PATH'),
        expectRpc: true,
        expectedCode: 'ANTIGRAVITY_TURN_FAILED',
        forbiddenSubstring: 'RAW_SECRET_PATH',
      },
      {
        name: 'ANTIGRAVITY_INIT_TIMEOUT maps to safe RpcError',
        backend: 'antigravity',
        error: new AntigravityAcpError('ANTIGRAVITY_INIT_TIMEOUT', 'raw init detail:/home/user/agy'),
        expectRpc: true,
        expectedCode: 'ANTIGRAVITY_INIT_TIMEOUT',
        forbiddenSubstring: '/home/user/agy',
      },
      {
        name: 'PROMPT_IN_PROGRESS maps to safe RpcError',
        backend: 'antigravity',
        error: new AntigravityAcpError('PROMPT_IN_PROGRESS', 'raw prompt detail'),
        expectRpc: true,
        expectedCode: 'PROMPT_IN_PROGRESS',
        forbiddenSubstring: 'raw prompt detail',
      },
      {
        name: 'SESSION_MISMATCH maps to safe RpcError',
        backend: 'antigravity',
        error: new AntigravityAcpError('SESSION_MISMATCH', 'raw session mismatch'),
        expectRpc: true,
        expectedCode: 'SESSION_MISMATCH',
        forbiddenSubstring: 'raw session mismatch',
      },
      {
        name: 'unmapped plain Error stays internal',
        backend: 'antigravity',
        error: Object.assign(new Error('RAW_SECRET_PATH'), { code: 'UNMAPPED_ERROR' }),
        expectRpc: false,
        expectedCode: 'INTERNAL_ERROR',
        forbiddenSubstring: 'RAW_SECRET_PATH',
      },
    ].map(scenario => ({
      name: scenario.name,
      run: async () => {
        const acp = readyAcp() as CursorAcpLike & { history?: (sessionId: string, cwd: string) => Promise<unknown[]> }
        acp.call = vi.fn(async (method: string) => {
          if (method === 'session/list') {
            if (scenario.backend === 'cursor') throw scenario.error
            return { sessions: [{ sessionId: 'sess-1', cwd, updatedAt: new Date().toISOString() }], nextCursor: null }
          }
          if (method === 'session/new') {
            if (scenario.backend === 'antigravity') throw scenario.error
            return { sessionId: 'sess-1' }
          }
          return {}
        })
        acp.history = vi.fn(async () => { throw scenario.error })
        const gateway = new AcpRemoteGateway(
          { enabled: true, backends: [{ id: scenario.backend, enabled: true, command: 'agent', args: [] }] },
          silentLogger(),
          () => acp,
        )
        await gateway.start()
        try {
          const peer = gateway.createPeer({ connectionId: 'conn-1', peerDeviceId: 'dev-1' } as never, async () => undefined)!
          const rpcCall = scenario.backend === 'opencode'
            ? { method: 'dsh/sessionHistory', params: { backend: 'opencode', sessionId: 'opencode:sess-1' } }
            : scenario.backend === 'cursor'
              ? { method: 'dsh/workspaceList', params: { backend: 'cursor' } }
              : { method: 'session/new', params: { backend: 'antigravity', cwd } }
          let caught: unknown
          try {
            await peer.call(rpcCall)
          } catch (error) {
            caught = error
          }
          expect(caught).toBeInstanceOf(Error)
          expect(caught instanceof RpcError).toBe(scenario.expectRpc)
          expect(safeErrorCode(caught)).toBe(scenario.expectedCode)
          if (scenario.forbiddenSubstring && caught instanceof RpcError) {
            expect(caught.message).not.toContain(scenario.forbiddenSubstring)
          }
        } finally {
          await gateway.close()
        }
      },
    })))
  })

  it('normalizes file:// and Windows URI catalog cwds across workspaceList, sessionList, session/load, and history', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-acp-cwd-'))
    try {
      const dirA = join(root, 'vue fabric 中文')
      const dirB = join(root, 'other-proj')
      await mkdir(dirA, { recursive: true })
      await mkdir(dirB, { recursive: true })
      const projA = await realpath(dirA)
      const projB = await realpath(dirB)
      const fileUriA = pathToFileURL(projA).href

      const history = vi.fn(async () => [{ method: 'session/update', params: { sessionId: 's-uri' } }])
      const acp = Object.assign(readyAcp(), { history })
      acp.call = vi.fn(async (method: string, params: any) => {
        if (method === 'session/list') {
          return {
            sessions: [
              { sessionId: 's-uri', cwd: fileUriA, title: 'URI Session', updatedAt: '2026-11-25T10:00:00Z' },
              { sessionId: 'recent', cwd: projB, updatedAt: '2026-11-26T10:00:00Z' },
              { sessionId: 'older', cwd: projB, updatedAt: '2026-11-24T10:00:00Z' },
              { sessionId: 's-remote-rejected', cwd: 'file://remote/share/bad' },
            ],
            nextCursor: null,
          }
        }
        if (method === 'session/load') return { sessionId: params.sessionId }
        return {}
      })

      const gw1 = new AcpRemoteGateway(
        { enabled: true, backends: [{ id: 'antigravity', enabled: true, command: 'agy', args: ['acp'] }] },
        silentLogger(),
        () => acp,
      )
      await gw1.start()
      try {
        expect(await gw1.call('c1', { method: 'dsh/workspaceList', params: { backend: 'antigravity' } })).toEqual([
          { path: projB, title: 'other-proj' },
          { path: projA, title: 'vue fabric 中文' },
        ])
        await expect(gw1.call('c1', { method: 'dsh/workspaceReorder', params: { backend: 'antigravity', paths: [projA, projB] } }))
          .resolves.toEqual({ paths: [projA, projB] })
        await expect(gw1.call('c1', { method: 'dsh/workspaceList', params: { backend: 'antigravity' } }))
          .resolves.toMatchObject([{ path: projA }, { path: projB }])
        await expect(gw1.call('c1', { method: 'dsh/sessionList', params: { backend: 'antigravity', path: projA } })).resolves.toMatchObject({
          items: [{ conversationId: 's-uri', title: 'URI Session', cwd: projA }],
        })
        await gw1.call('c1', { method: 'session/load', params: { backend: 'antigravity', sessionId: 's-uri' } })
        expect(acp.call).toHaveBeenLastCalledWith('session/load', { backend: 'antigravity', sessionId: 's-uri', cwd: projA, mcpServers: [] }, ACP_HISTORY_LOAD_TIMEOUT_MS)
        await expect(gw1.call('c1', { method: 'dsh/sessionHistory', params: { backend: 'antigravity', sessionId: 'antigravity:s-uri' } })).resolves.toMatchObject({
          events: [{ method: 'session/update', params: { sessionId: 's-uri' } }],
        })
        expect(history).toHaveBeenCalledWith('s-uri', projA, expect.any(AbortSignal))
      } finally {
        await gw1.close()
      }

      if (process.platform === 'win32') {
        const toVscodeWinPathname = (p: string) =>
          `/${p[0]!.toLowerCase()}%3A/${p.slice(3).split('\\').map(seg => encodeURIComponent(seg)).join('/')}`
        const winEncodedA = toVscodeWinPathname(projA)
        const winEncodedB = toVscodeWinPathname(projB)
        const listCalls: Array<unknown> = []
        const agyWin = Object.assign(readyAcp(), { history: vi.fn(async () => []) })
        agyWin.call = vi.fn(async (method: string, params: any) => {
          if (method === 'session/list') {
            listCalls.push(params)
            if (params?.cwd) return { sessions: [], nextCursor: null }
            return {
              sessions: [
                { sessionId: 's-win-a', cwd: winEncodedA, title: 'Win A', updatedAt: '2026-11-25T10:00:00Z' },
                { sessionId: 's-win-b', cwd: winEncodedB, title: 'Win B', updatedAt: '2026-11-25T09:00:00Z' },
              ],
              nextCursor: null,
            }
          }
          if (method === 'session/load') return { sessionId: params.sessionId }
          return {}
        })
        const gwWin = new AcpRemoteGateway(
          { enabled: true, backends: [{ id: 'antigravity', enabled: true, command: 'agy', args: ['acp'] }] },
          silentLogger(),
          () => agyWin,
        )
        await gwWin.start()
        try {
          const workspaces = await gwWin.call('c2', { method: 'dsh/workspaceList', params: { backend: 'antigravity' } }) as Array<{ path: string }>
          expect(workspaces.map(w => w.path).sort()).toEqual([projA, projB].sort())
          listCalls.length = 0
          const listed = await gwWin.call('c2', { method: 'dsh/sessionList', params: { backend: 'antigravity', path: projA } }) as { items: Array<{ conversationId: string; cwd: string }> }
          expect(listCalls).toEqual([{ cwd: projA }, {}])
          expect(listed.items).toEqual([expect.objectContaining({ conversationId: 's-win-a', cwd: projA })])
          await gwWin.call('c2', { method: 'session/load', params: { backend: 'antigravity', sessionId: 's-win-a' } })
          expect(agyWin.call).toHaveBeenLastCalledWith('session/load', { backend: 'antigravity', sessionId: 's-win-a', cwd: projA, mcpServers: [] }, ACP_HISTORY_LOAD_TIMEOUT_MS)
        } finally {
          await gwWin.close()
        }
      }

      const claudeListCalls: Array<unknown> = []
      const claude = Object.assign(readyAcp(), { history: vi.fn(async () => []) })
      claude.call = vi.fn(async (method: string, params: any) => {
        if (method === 'session/list') {
          claudeListCalls.push(params)
          return { sessions: [], nextCursor: null }
        }
        return {}
      })
      const gwClaude = new AcpRemoteGateway(
        { enabled: true, backends: [{ id: 'claude', enabled: true, command: 'claude-agent-acp', args: [] }] },
        silentLogger(),
        () => claude,
      )
      await gwClaude.start()
      try {
        await expect(gwClaude.call('c3', { method: 'dsh/sessionList', params: { backend: 'claude', path: projA } })).resolves.toEqual({ items: [] })
        expect(claudeListCalls).toEqual([{ cwd: projA }])
      } finally {
        await gwClaude.close()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('does not fall back to process.cwd() when workspace catalog is empty and guards workspace paths', async () => {
    const storeDir = await mkdtemp(join(tmpdir(), 'dsh-acp-empty-agy-'))
    const legacyAgyStoreDir = await mkdtemp(join(tmpdir(), 'dsh-acp-legacy-agy-'))
    const isolatedCwd = await realpath(await mkdtemp(join(tmpdir(), 'dsh-acp-isolated-cwd-')))
    const prevDshHome = process.env.DSH_HOME
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(isolatedCwd)
    let gateway: AcpRemoteGateway | undefined
    let legacyGateway: AcpRemoteGateway | undefined
    try {
      const customDshHome = join(storeDir, 'dsh-home')
      await mkdir(join(customDshHome, 'skills'), { recursive: true })
      process.env.DSH_HOME = customDshHome
      const homeDir = await realpath(homedir())
      const agy = Object.assign(readyAcp(), { history: vi.fn(async () => []) })
      agy.call = vi.fn(async method => method === 'session/list' ? { sessions: [], nextCursor: null } : {})
      const cursor = Object.assign(readyAcp(), { history: vi.fn(async () => []) })
      cursor.call = vi.fn(async method => method === 'session/list' ? { sessions: [], nextCursor: null } : {})
      const opencode = Object.assign(readyAcp(), { history: vi.fn(async () => []) })
      opencode.call = vi.fn(async method => method === 'session/list' ? { sessions: [], nextCursor: null } : {})
      gateway = new AcpRemoteGateway(
        {
          enabled: true,
          backends: [
            { id: 'antigravity', enabled: true, command: 'agy', args: ['acp'] },
            { id: 'cursor', enabled: true, command: 'cursor', args: ['acp'] },
            { id: 'opencode', enabled: true, command: 'opencode', args: ['acp'] },
          ],
        },
        silentLogger(),
        (_bin, _logger, backend) => backend.id === 'cursor' ? cursor : backend.id === 'opencode' ? opencode : agy,
        undefined,
        undefined,
        undefined,
        AcpWorkspaceStore.inDirectory(storeDir),
      )
      const legacyAgy = readyAcp()
      legacyGateway = new AcpRemoteGateway(
        { enabled: true, backends: [{ id: 'antigravity', enabled: true, command: 'agy', args: ['--stream-json'] }] },
        silentLogger(),
        () => legacyAgy,
        undefined,
        undefined,
        undefined,
        AcpWorkspaceStore.inDirectory(legacyAgyStoreDir),
      )
      await gateway.start()
      await legacyGateway.start()

      for (const backend of ['antigravity', 'cursor', 'opencode'] as const) {
        const workspaces = await gateway.call('owner', { method: 'dsh/workspaceList', params: { backend } }) as Array<{ path: string }>
        expect(workspaces.some(w => w.path === isolatedCwd)).toBe(false)
      }
      const legacyWorkspaces = await legacyGateway.call('owner', { method: 'dsh/workspaceList', params: { backend: 'antigravity' } }) as Array<{ path: string }>
      expect(legacyWorkspaces.some(w => w.path === isolatedCwd)).toBe(false)

      const disallowedDirs = [homeDir, customDshHome, join(customDshHome, 'skills'), '/', ...(process.platform === 'win32' ? [] : ['/etc'])]
      for (const path of disallowedDirs) {
        await expect(gateway.call('owner', { method: 'dsh/workspaceCreate', params: { backend: 'cursor', path } }))
          .rejects.toMatchObject({ code: 'CURSOR_PATH_NOT_ALLOWED' })
        await expect(gateway.call('owner', { method: 'session/new', params: { backend: 'cursor', cwd: path } }))
          .rejects.toMatchObject({ code: 'CURSOR_PATH_NOT_ALLOWED' })
        await expect(gateway.call('owner', { method: 'dsh/workspaceRename', params: { backend: 'cursor', path, title: 'disallowed' } }))
          .rejects.toMatchObject({ code: 'CURSOR_PATH_NOT_ALLOWED' })
        await expect(gateway.call('owner', { method: 'dsh/workspaceReorder', params: { backend: 'cursor', paths: [path] } }))
          .rejects.toMatchObject({ code: 'CURSOR_PATH_NOT_ALLOWED' })
      }

      await expect(gateway.call('owner', { method: 'dsh/directoryList', params: { path: '~' } }))
        .resolves.toMatchObject({ path: homeDir })
      await expect(gateway.call('owner', { method: 'dsh/directoryList', params: { path: homeDir } }))
        .resolves.toMatchObject({ path: homeDir })

      // Legacy persisted home workspace remains listable and deletable with tombstone.
      const legacyStoreDir = await mkdtemp(join(tmpdir(), 'dsh-acp-legacy-home-'))
      try {
        await AcpWorkspaceStore.inDirectory(legacyStoreDir).upsertWorkspace('cursor', homeDir, 'legacy-home')
        const migratedGateway = new AcpRemoteGateway(
          { enabled: true, backends: [{ id: 'cursor', enabled: true, command: 'cursor', args: ['acp'] }] },
          silentLogger(),
          () => cursor,
          undefined,
          undefined,
          undefined,
          AcpWorkspaceStore.inDirectory(legacyStoreDir),
        )
        await migratedGateway.start()
        try {
          const legacyListed = await migratedGateway.call('owner', { method: 'dsh/workspaceList', params: { backend: 'cursor' } }) as Array<{ path: string }>
          expect(legacyListed.some(w => w.path === homeDir)).toBe(true)
          await migratedGateway.call('owner', { method: 'dsh/workspaceDelete', params: { backend: 'cursor', path: homeDir } })
          const afterDelete = await migratedGateway.call('owner', { method: 'dsh/workspaceList', params: { backend: 'cursor' } }) as Array<{ path: string }>
          expect(afterDelete.some(w => w.path === homeDir)).toBe(false)
          await expect(migratedGateway.call('owner', { method: 'dsh/workspaceRename', params: { backend: 'cursor', path: homeDir, title: 'resurrected' } }))
            .rejects.toMatchObject({ code: 'CURSOR_PATH_NOT_ALLOWED' })
          await expect(migratedGateway.call('owner', { method: 'dsh/workspaceReorder', params: { backend: 'cursor', paths: [homeDir] } }))
            .rejects.toMatchObject({ code: 'CURSOR_PATH_NOT_ALLOWED' })
        } finally {
          await migratedGateway.close()
        }
      } finally {
        await rm(legacyStoreDir, { recursive: true, force: true })
      }
    } finally {
      cwdSpy.mockRestore()
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
      await gateway?.close()
      await legacyGateway?.close()
      await rm(storeDir, { recursive: true, force: true })
      await rm(legacyAgyStoreDir, { recursive: true, force: true })
      await rm(isolatedCwd, { recursive: true, force: true })
    }
  })

  it('slices ACP history pages across interleaved tool pairs and leading turn markers', () => {
    const events = [
      { type: 'event', event: { type: 'turn/start', seq: 0, time: 1, data: { turn: 0 } } },
      { type: 'event', event: { type: 'step/start', seq: 1, time: 1, data: { turn: 0, step: 0 } } },
      { type: 'event', event: { type: 'user/message', seq: 2, time: 1, data: { text: 'u0' } } },
      { type: 'event', event: { type: 'assistant/message', seq: 3, time: 1, data: { text: 'a0' } } },
      { type: 'event', event: { type: 'turn/end', seq: 4, time: 1, data: { turn: 0 } } },
      { type: 'event', event: { type: 'turn/start', seq: 5, time: 2, data: { turn: 1 } } },
      { type: 'event', event: { type: 'step/start', seq: 6, time: 2, data: { turn: 1, step: 0 } } },
      { type: 'event', event: { type: 'tool/call', seq: 7, time: 2, data: { callId: 'c1' } } },
      { type: 'event', event: { type: 'tool/call', seq: 8, time: 2, data: { callId: 'c2' } } },
      { type: 'event', event: { type: 'tool/result', seq: 9, time: 2, data: { callId: 'c2' } } },
      { type: 'event', event: { type: 'tool/result', seq: 10, time: 2, data: { callId: 'c1' } } },
      { type: 'event', event: { type: 'turn/end', seq: 11, time: 2, data: { turn: 1 } } },
    ]
    const page1 = sliceAcpHistoryEvents(events, undefined, 1)
    expect(page1.hasMore).toBe(true)
    expect(page1.oldestSeq).toBe(5)
    expect(page1.events.map(e => (e as { event: { seq: number } }).event.seq)).toEqual([5, 6, 7, 8, 9, 10, 11])

    const page2 = sliceAcpHistoryEvents(events, page1.oldestSeq, 2)
    expect(page2.hasMore).toBe(false)
    expect(page2.oldestSeq).toBe(0)
    expect(page2.events.map(e => (e as { event: { seq: number } }).event.seq)).toEqual([0, 1, 2, 3, 4])

    expect(sliceAcpHistoryEvents(events, 0, 2)).toEqual({ events: [], hasMore: false })
  })

  it('does not extend a page for results without an earlier call', () => {
    const events = [
      { type: 'user/message', seq: 0 },
      { type: 'user/message', seq: 1 },
      { type: 'tool/result', seq: 2, data: { callId: 'missing' } },
      { type: 'user/message', seq: 3 },
      { type: 'tool/call', seq: 4, data: { callId: 'missing' } },
      { type: 'tool/result', seq: 5, data: { callId: 'orphan' } },
    ]
    expect(sliceAcpHistoryEvents(events, undefined, 2)).toEqual({ events: events.slice(3), hasMore: true, oldestSeq: 3 })
    expect(sliceAcpHistoryEvents(events, 3, 1)).toEqual({ events: events.slice(1, 3), hasMore: true, oldestSeq: 1 })
  })

  it('prewarms ACP history on native sessionList/sessionHistory and caches older paginated reads until invalidated', async () => {
    const storeDir = await mkdtemp(join(tmpdir(), 'dsh-acp-page-cache-'))
    const prewarmHistory = vi.fn()
    const historyEvents = [
      { type: 'event', event: { type: 'user/message', seq: 0, time: 1, data: { text: 'u1' } } },
      { type: 'event', event: { type: 'assistant/message', seq: 1, time: 2, data: { text: 'a1' } } },
      { type: 'event', event: { type: 'user/message', seq: 2, time: 3, data: { text: 'u2' } } },
      { type: 'event', event: { type: 'assistant/message', seq: 3, time: 4, data: { text: 'a2' } } },
    ]
    const historySpy = vi.fn(async () => historyEvents)
    const agy = Object.assign(readyAcp(), { prewarmHistory, history: historySpy })
    agy.call = vi.fn(async method => method === 'session/list'
      ? { sessions: [{ sessionId: 'ses-page', cwd: process.cwd(), title: 'Paged', updatedAt: '2026-01-01T00:00:00Z' }], nextCursor: null }
      : {})
    const gateway = new AcpRemoteGateway(
      { enabled: true, backends: [{ id: 'antigravity', enabled: true, command: 'agy', args: ['acp'] }] },
      silentLogger(),
      () => agy,
      undefined,
      undefined,
      undefined,
      AcpWorkspaceStore.inDirectory(storeDir),
    )
    await gateway.start()
    try {
      await gateway.call('owner', { method: 'dsh/workspaceList', params: { backend: 'antigravity' } })
      expect(prewarmHistory).not.toHaveBeenCalled()

      await gateway.call('owner', { method: 'dsh/sessionList', params: { backend: 'antigravity', path: process.cwd(), prewarm: false } })
      expect(prewarmHistory).not.toHaveBeenCalled()

      await gateway.call('owner', { method: 'dsh/sessionList', params: { backend: 'antigravity', path: process.cwd() } })
      expect(prewarmHistory).toHaveBeenCalledTimes(1)

      const page1 = await gateway.call('owner', {
        method: 'dsh/sessionHistory',
        params: { backend: 'antigravity', sessionId: 'ses-page', maxMessages: 2 },
      }) as { events: unknown[]; hasMore: boolean; oldestSeq?: number }
      expect(page1.events).toHaveLength(2)
      expect(page1.hasMore).toBe(true)
      expect(page1.oldestSeq).toBe(2)
      expect(historySpy).toHaveBeenCalledTimes(1)
      expect(prewarmHistory).toHaveBeenCalledTimes(2)

      const page2 = await gateway.call('owner', {
        method: 'dsh/sessionHistory',
        params: { backend: 'antigravity', sessionId: 'ses-page', beforeSeq: page1.oldestSeq, maxMessages: 2 },
      }) as { events: unknown[]; hasMore: boolean; oldestSeq?: number }
      expect(page2.events).toHaveLength(2)
      expect(page2.hasMore).toBe(false)
      expect(page2.oldestSeq).toBe(0)
      expect(historySpy).toHaveBeenCalledTimes(1)

      ;(gateway as unknown as { invalidateSessionHistory: (id: string) => void }).invalidateSessionHistory('ses-page')
      await gateway.call('owner', {
        method: 'dsh/sessionHistory',
        params: { backend: 'antigravity', sessionId: 'ses-page', beforeSeq: 2, maxMessages: 2 },
      })
      expect(historySpy).toHaveBeenCalledTimes(2)
    } finally {
      await gateway.close()
      await rm(storeDir, { recursive: true, force: true })
    }
  })

  it('pushes down dsh/sessionHistory pagination for legacy stream-json antigravity and native claude/antigravity multi-page walks', async () => {
    const tempHome = await mkdtemp(join(tmpdir(), 'dsh-acp-legacy-agy-home-'))
    const storeDir = await mkdtemp(join(tmpdir(), 'dsh-acp-legacy-agy-store-'))
    const prevHome = process.env.HOME
    const prevUserProfile = process.env.USERPROFILE
    process.env.HOME = tempHome
    process.env.USERPROFILE = tempHome
    const legacyDir = join(tempHome, '.gemini', 'antigravity-cli', 'brain', 'legacy-paged', '.system_generated', 'logs')
    await mkdir(legacyDir, { recursive: true })
    await writeFile(join(legacyDir, 'transcript.jsonl'), [
      JSON.stringify({ type: 'USER_INPUT', step_index: 1, created_at: '2026-10-07T00:00:00Z', content: 'u1' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 2, created_at: '2026-10-07T00:00:01Z', content: 'a1' }),
      JSON.stringify({ type: 'USER_INPUT', step_index: 3, created_at: '2026-10-07T00:00:02Z', content: 'u2' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 4, created_at: '2026-10-07T00:00:03Z', content: 'a2' }),
    ].join('\n') + '\n')

    const legacyAgy = readyAcp()
    const legacyGateway = new AcpRemoteGateway(
      { enabled: true, backends: [{ id: 'antigravity', enabled: true, command: 'agy', args: ['--input-format', 'stream-json'] }] },
      silentLogger(),
      () => legacyAgy,
      undefined,
      undefined,
      undefined,
      AcpWorkspaceStore.inDirectory(storeDir),
    )

    const claudeEvents = [
      { type: 'event', event: { type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } } },
      { type: 'event', event: { type: 'user/message', seq: 1, time: 0, data: { content: [{ type: 'text', text: 'q1' }] } } },
      { type: 'event', event: { type: 'assistant/message', seq: 2, time: 0, data: { message: { content: [{ type: 'text', text: 'r1' }] } } } },
      { type: 'event', event: { type: 'turn/end', seq: 3, time: 0, data: { turn: 1 } } },
      { type: 'event', event: { type: 'turn/start', seq: 4, time: 0, data: { turn: 2 } } },
      { type: 'event', event: { type: 'user/message', seq: 5, time: 0, data: { content: [{ type: 'text', text: 'q2' }] } } },
      { type: 'event', event: { type: 'assistant/message', seq: 6, time: 0, data: { message: { content: [{ type: 'text', text: 'r2' }] } } } },
      { type: 'event', event: { type: 'turn/end', seq: 7, time: 0, data: { turn: 2 } } },
    ]
    const claudeHistorySpy = vi.fn(async () => claudeEvents)
    const claude = Object.assign(readyAcp(), { history: claudeHistorySpy })
    claude.call = vi.fn(async method => method === 'session/list'
      ? { sessions: [{ sessionId: 'claude-paged', cwd: process.cwd(), title: 'Claude Paged', updatedAt: '2026-01-01T00:00:00Z' }], nextCursor: null }
      : {})
    const claudeGateway = new AcpRemoteGateway(
      { enabled: true, backends: [{ id: 'claude', enabled: true, command: 'claude-agent-acp', args: [] }] },
      silentLogger(),
      () => claude,
      undefined,
      undefined,
      undefined,
      AcpWorkspaceStore.inDirectory(storeDir),
    )

    try {
      await legacyGateway.start()
      const legacyPage1 = await legacyGateway.call('owner', {
        method: 'dsh/sessionHistory',
        params: { backend: 'antigravity', sessionId: 'acp:legacy-paged', maxMessages: 2 },
      }) as { events: Array<{ event: { seq: number; type: string } }>; hasMore: boolean; oldestSeq?: number }
      expect(legacyPage1.hasMore).toBe(true)
      expect(legacyPage1.oldestSeq).toBeDefined()
      expect(legacyPage1.events.some(e => e.event.type === 'user/message')).toBe(true)

      const legacyPage2 = await legacyGateway.call('owner', {
        method: 'dsh/sessionHistory',
        params: { backend: 'antigravity', sessionId: 'acp:legacy-paged', beforeSeq: legacyPage1.oldestSeq, maxMessages: 2 },
      }) as { events: Array<{ event: { seq: number; type: string } }>; hasMore: boolean; oldestSeq?: number }
      expect(legacyPage2.hasMore).toBe(false)
      expect(legacyPage2.oldestSeq!).toBeLessThan(legacyPage1.oldestSeq!)
      expect(legacyPage2.events.every(e => e.event.seq < legacyPage1.oldestSeq!)).toBe(true)

      await claudeGateway.start()
      const claudePage1 = await claudeGateway.call('owner', {
        method: 'dsh/sessionHistory',
        params: { backend: 'claude', sessionId: 'claude:claude-paged', maxMessages: 2 },
      }) as { events: Array<{ event: { seq: number } }>; hasMore: boolean; oldestSeq?: number }
      expect(claudePage1.hasMore).toBe(true)
      expect(claudePage1.oldestSeq).toBe(4)

      const claudePage2 = await claudeGateway.call('owner', {
        method: 'dsh/sessionHistory',
        params: { backend: 'claude', sessionId: 'claude:claude-paged', beforeSeq: claudePage1.oldestSeq, maxMessages: 2 },
      }) as { events: Array<{ event: { seq: number } }>; hasMore: boolean; oldestSeq?: number }
      expect(claudePage2.hasMore).toBe(false)
      expect(claudePage2.oldestSeq).toBe(0)
      expect(claudeHistorySpy).toHaveBeenCalledTimes(1)
    } finally {
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      if (prevUserProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = prevUserProfile
      await legacyGateway.close()
      await claudeGateway.close()
      await rm(tempHome, { recursive: true, force: true })
      await rm(storeDir, { recursive: true, force: true })
    }
  })

  it('caches per-backend *_BINARY_UNAVAILABLE across restarts, keeps healthy siblings ready, and recovers on bypass', async () => {
    await runScenarios([
      {
        name: 'missing backend skips createAcp on restart while healthy sibling stays ready and status/diagnostics remain accurate',
        run: async () => {
          const dir = await mkdtemp(join(tmpdir(), 'dsh-acp-probe-cache-'))
          try {
            const cacheFile = join(dir, 'backend-probe-cache.json')
            const acpConfig = {
              enabled: true,
              backends: [
                { id: 'pi', enabled: true, command: '/missing/pi-acp', args: [] },
                { id: 'claude', enabled: true, command: '/healthy/claude-agent-acp', args: [] },
              ],
            }
            const log1 = silentLogger()
            const create1 = vi.fn((_binary: string, _logger: SafeLogger, backend: { id: string }) => {
              if (backend.id === 'pi') {
                const missing = readyAcp()
                missing.isReady = () => false
                missing.start = vi.fn(async () => {
                  throw new CursorAcpError('PI_BINARY_UNAVAILABLE', 'Pi ACP communication failed.')
                })
                return missing
              }
              return readyAcp()
            })
            const gw1 = new AcpRemoteGateway(
              acpConfig,
              log1,
              create1,
              [5],
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              new BackendProbeCache(cacheFile),
            )
            await gw1.start()
            expect(gw1.availableBackends()).toEqual(['claude'])
            expect(gw1.diagnostics().pi).toMatchObject({ state: 'unavailable', errorCode: 'PI_BINARY_UNAVAILABLE' })
            expect(gw1.diagnostics().claude).toMatchObject({ state: 'ready' })
            await gw1.close()

            const log2 = silentLogger()
            const create2 = vi.fn((_binary: string, _logger: SafeLogger, _backend: { id: string }) => readyAcp())
            const gw2 = new AcpRemoteGateway(
              acpConfig,
              log2,
              create2,
              [5],
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              new BackendProbeCache(cacheFile),
            )
            await gw2.start()
            expect(create2).toHaveBeenCalledTimes(1)
            expect(create2).toHaveBeenCalledWith(expect.any(String), expect.anything(), expect.objectContaining({ id: 'claude' }))
            expect(gw2.availableBackends()).toEqual(['claude'])
            expect(gw2.diagnostics().pi).toMatchObject({ state: 'unavailable', errorCode: 'PI_BINARY_UNAVAILABLE' })
            expect(log2.warn).not.toHaveBeenCalled()

            // Explicit bypass recovers the newly installed backend and clears its cache entry.
            gw2.tryRecoverOnDemand({ bypassNegativeCache: true })
            await vi.waitFor(() => expect(gw2.availableBackends()).toEqual(['claude', 'pi']))
            expect(gw2.diagnostics().pi).toMatchObject({ state: 'ready' })
            await gw2.close()
          } finally {
            await rm(dir, { recursive: true, force: true })
          }
        },
      },
      {
        name: 'only missing backends preserve status.error without duplicate warn logs and non-binary errors are never cached',
        run: async () => {
          const dir = await mkdtemp(join(tmpdir(), 'dsh-acp-nonbinary-cache-'))
          try {
            const cacheFile = join(dir, 'backend-probe-cache.json')
            const missingOnlyConfig = {
              enabled: true,
              backends: [{ id: 'hermes', enabled: true, command: '/missing/hermes', args: ['acp'] }],
            }
            const gw1 = new AcpRemoteGateway(
              missingOnlyConfig,
              silentLogger(),
              () => {
                const missing = readyAcp()
                missing.isReady = () => false
                missing.start = vi.fn(async () => {
                  throw new CursorAcpError('HERMES_BINARY_UNAVAILABLE', 'missing')
                })
                return missing
              },
              [],
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              new BackendProbeCache(cacheFile),
            )
            await gw1.start()
            expect(gw1.status()).toMatchObject({ available: false, state: 'unavailable', error: 'HERMES_BINARY_UNAVAILABLE' })
            await gw1.close()

            const log2 = silentLogger()
            const create2 = vi.fn(() => readyAcp())
            const gw2 = new AcpRemoteGateway(
              missingOnlyConfig,
              log2,
              create2,
              [],
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              new BackendProbeCache(cacheFile),
            )
            await gw2.start()
            expect(create2).not.toHaveBeenCalled()
            expect(gw2.status()).toMatchObject({ available: false, state: 'unavailable', error: 'HERMES_BINARY_UNAVAILABLE' })
            expect(log2.warn).not.toHaveBeenCalled()
            await gw2.close()

            // Non-binary initialization failure must NOT be cached.
            const nonBinaryConfig = {
              enabled: true,
              backends: [{ id: 'kimi', enabled: true, command: '/present/kimi', args: ['acp'] }],
            }
            const gw3 = new AcpRemoteGateway(
              nonBinaryConfig,
              silentLogger(),
              () => {
                const failing = readyAcp()
                failing.isReady = () => false
                failing.start = vi.fn(async () => {
                  throw new CursorAcpError('KIMI_INITIALIZE_FAILED', 'timeout')
                })
                return failing
              },
              [],
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              new BackendProbeCache(cacheFile),
            )
            await gw3.start()
            await gw3.close()

            const create4 = vi.fn(() => readyAcp())
            const gw4 = new AcpRemoteGateway(
              nonBinaryConfig,
              silentLogger(),
              create4,
              [],
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              new BackendProbeCache(cacheFile),
            )
            await gw4.start()
            expect(create4).toHaveBeenCalledTimes(1)
            expect(gw4.availableBackends()).toEqual(['kimi'])
            await gw4.close()
          } finally {
            await rm(dir, { recursive: true, force: true })
          }
        },
      },
      {
        name: 'reconfigure clears cache for changed backends and does not schedule restarts for *_BINARY_UNAVAILABLE',
        run: async () => {
          const dir = await mkdtemp(join(tmpdir(), 'dsh-acp-reconfig-nocache-'))
          try {
            const cacheFile = join(dir, 'backend-probe-cache.json')
            let allowPi = false
            const create = vi.fn((_binary: string, _logger: SafeLogger, backend: { id: string }) => {
              if (backend.id === 'pi' && !allowPi) {
                const missing = readyAcp()
                missing.isReady = () => false
                missing.start = vi.fn(async () => {
                  throw new CursorAcpError('PI_BINARY_UNAVAILABLE', 'missing')
                })
                return missing
              }
              return readyAcp()
            })
            const gw = new AcpRemoteGateway(
              {
                enabled: true,
                backends: [
                  { id: 'pi', enabled: true, command: '/old/pi-acp', args: [] },
                  { id: 'claude', enabled: true, command: '/healthy/claude', args: [] },
                ],
              },
              silentLogger(),
              create,
              [5, 5],
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              new BackendProbeCache(cacheFile),
            )
            await gw.start()
            expect(gw.availableBackends()).toEqual(['claude'])

            // Reconfiguring an unrelated backend leaves missing pi without scheduling retries.
            await gw.reconfigure({
              enabled: true,
              backends: [
                { id: 'pi', enabled: true, command: '/old/pi-acp', args: [] },
                { id: 'claude', enabled: true, command: '/healthy/claude-v2', args: [] },
              ],
            })
            await new Promise(resolve => setTimeout(resolve, 30))
            expect(create.mock.calls.filter(([, , backend]) => backend.id === 'pi')).toHaveLength(1)

            // Reconfiguring pi itself clears its cache and probes the new command.
            allowPi = true
            await gw.reconfigure({
              enabled: true,
              backends: [
                { id: 'pi', enabled: true, command: '/new/pi-acp', args: [] },
                { id: 'claude', enabled: true, command: '/healthy/claude-v2', args: [] },
              ],
            })
            expect(gw.availableBackends()).toEqual(['claude', 'pi'])
            await gw.close()
          } finally {
            await rm(dir, { recursive: true, force: true })
          }
        },
      },
    ])
  })

  it('revalidates a cached *_BINARY_UNAVAILABLE entry once the binary becomes resolvable', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-acp-probe-revalidate-'))
    try {
      const cacheFile = join(dir, 'backend-probe-cache.json')
      const binaryName = process.platform === 'win32' ? 'claude-agent-acp.cmd' : 'claude-agent-acp'
      const binaryPath = join(dir, 'installed', binaryName)
      const config = {
        enabled: true,
        backends: [{ id: 'claude', enabled: true, command: binaryPath, args: [] }],
      }
      const makeGateway = (createAcp: ConstructorParameters<typeof AcpRemoteGateway>[2]) => new AcpRemoteGateway(
        config,
        silentLogger(),
        createAcp,
        [5],
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        new BackendProbeCache(cacheFile),
      )
      const createMissing = vi.fn(() => {
        const missing = readyAcp()
        missing.isReady = () => false
        missing.start = vi.fn(async () => {
          throw new CursorAcpError('CLAUDE_BINARY_UNAVAILABLE', 'Claude ACP communication failed.')
        })
        return missing
      })
      const gw1 = makeGateway(createMissing)
      await gw1.start()
      expect(createMissing).toHaveBeenCalledTimes(1)
      expect(gw1.diagnostics().claude).toMatchObject({ state: 'unavailable', errorCode: 'CLAUDE_BINARY_UNAVAILABLE' })
      await gw1.close()

      // Still missing: the cached entry is honored and spawn is not attempted.
      const createStillMissing = vi.fn(() => readyAcp())
      const gw2 = makeGateway(createStillMissing)
      await gw2.start()
      expect(createStillMissing).not.toHaveBeenCalled()
      expect(gw2.diagnostics().claude).toMatchObject({ state: 'unavailable', errorCode: 'CLAUDE_BINARY_UNAVAILABLE' })
      await gw2.close()

      // Install the binary at the already-configured location. The probe
      // fingerprint (command/args/cwd/PATH) is unchanged, so only the
      // resolvability revalidation can bust the cached failure.
      await mkdir(join(dir, 'installed'), { recursive: true })
      await writeFile(binaryPath, process.platform === 'win32' ? '@exit /b 0\r\n' : '#!/bin/sh\nexit 0\n', { mode: 0o755 })

      const createHealthy = vi.fn(() => readyAcp())
      const gw3 = makeGateway(createHealthy)
      await gw3.start()
      expect(createHealthy).toHaveBeenCalledTimes(1)
      expect(gw3.availableBackends()).toEqual(['claude'])
      expect(gw3.diagnostics().claude).toMatchObject({ state: 'ready' })
      await gw3.close()

      const persisted = JSON.parse(await readFile(cacheFile, 'utf8')) as { entries: Record<string, unknown> }
      expect(persisted.entries.claude).toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('revalidates a cached bare-name command once it appears on PATH', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-acp-probe-revalidate-path-'))
    const prevPath = process.env.PATH
    try {
      const cacheFile = join(dir, 'backend-probe-cache.json')
      const binDir = join(dir, 'bin')
      await mkdir(binDir, { recursive: true })
      const binaryName = process.platform === 'win32' ? 'claude-agent-acp.cmd' : 'claude-agent-acp'
      // Keep lookup tooling (`which`/`where`) reachable while excluding every
      // directory that could already provide the command, so the test stays
      // hermetic on machines where the real binary is installed.
      const systemPath = process.platform === 'win32'
        ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
        : '/usr/bin:/bin'
      process.env.PATH = [binDir, systemPath].join(delimiter)
      const config = {
        enabled: true,
        backends: [{ id: 'claude', enabled: true, command: 'claude-agent-acp', args: [] }],
      }
      const makeGateway = (createAcp: ConstructorParameters<typeof AcpRemoteGateway>[2]) => new AcpRemoteGateway(
        config,
        silentLogger(),
        createAcp,
        [5],
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        new BackendProbeCache(cacheFile),
      )
      const createMissing = vi.fn(() => {
        const missing = readyAcp()
        missing.isReady = () => false
        missing.start = vi.fn(async () => {
          throw new CursorAcpError('CLAUDE_BINARY_UNAVAILABLE', 'Claude ACP communication failed.')
        })
        return missing
      })
      const gw1 = makeGateway(createMissing)
      await gw1.start()
      expect(createMissing).toHaveBeenCalledTimes(1)
      await gw1.close()

      const createStillMissing = vi.fn(() => readyAcp())
      const gw2 = makeGateway(createStillMissing)
      await gw2.start()
      expect(createStillMissing).not.toHaveBeenCalled()
      await gw2.close()

      // Install the bare-name binary into a directory that was already on
      // PATH when the failure was cached: the fingerprint cannot change.
      await writeFile(join(binDir, binaryName), process.platform === 'win32' ? '@exit /b 0\r\n' : '#!/bin/sh\nexit 0\n', { mode: 0o755 })

      const createHealthy = vi.fn(() => readyAcp())
      const gw3 = makeGateway(createHealthy)
      await gw3.start()
      expect(createHealthy).toHaveBeenCalledTimes(1)
      expect(gw3.availableBackends()).toEqual(['claude'])
      await gw3.close()
    } finally {
      if (prevPath === undefined) delete process.env.PATH
      else process.env.PATH = prevPath
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('attaches sanitized upstream diagnostics on ANTIGRAVITY_TURN_FAILED and honors negotiated 16 MiB frame limits', async () => {
    const cwd = await realpath(process.cwd())
    const acp = readyAcp()
    let inbound!: (message: CursorAcpInbound) => void
    acp.onInbound = listener => { inbound = listener; return () => undefined }
    acp.call = vi.fn(async (method: string) => {
      if (method === 'session/new') return { sessionId: 'sess-big' }
      if (method === 'session/load') {
        throw attachSessionUpstreamFailure(
          new AntigravityAcpError('ANTIGRAVITY_TURN_FAILED', 'raw /home/secret/path'),
          { statusCode: 429, message: 'Quota exceeded for model' },
        )
      }
      return {}
    })
    const gateway = new AcpRemoteGateway(
      { enabled: true, backends: [{ id: 'antigravity', enabled: true, command: 'agy', args: ['acp'] }] },
      silentLogger(),
      () => acp,
    )
    await gateway.start()
    try {
      const publish16m = vi.fn(async (_event: string, _data: unknown) => undefined)
      const peer16m = gateway.createPeer({
        connectionId: 'conn-16m',
        peerDeviceId: 'dev-16m',
        maxSecureMessageBytes: () => 16 * 1024 * 1024,
      } as never, publish16m)!
      await peer16m.call({ method: 'session/new', params: { backend: 'antigravity', cwd } })
      await peer16m.openStream({ streamId: 'stream-16m', sessionId: 'sess-big' })

      // Verify ANTIGRAVITY_TURN_FAILED propagates RpcError with attached sanitized upstream detail.
      let caught: unknown
      try {
        await peer16m.call({ method: 'session/load', params: { backend: 'antigravity', sessionId: 'sess-big' } })
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(RpcError)
      expect((caught as RpcError).code).toBe('ANTIGRAVITY_TURN_FAILED')
      expect((caught as RpcError).message).toBe('Antigravity turn failed.')
      expect((caught as RpcError).details).toMatchObject({
        upstream: { statusCode: 429, message: 'Quota exceeded for model' },
      })

      // Now test live delivery + catchUp while prompt is in progress on 16m vs 4m peer.
      const largeText = 'x'.repeat(MAX_SECURE_MESSAGE_BYTES + 200_000)
      let resolvePrompt!: (value: unknown) => void
      acp.call = vi.fn(async (method: string) => {
        if (method === 'session/new') return { sessionId: 'sess-4m' }
        if (method === 'session/prompt') return new Promise(resolve => { resolvePrompt = resolve })
        return {}
      })
      await peer16m.call({ method: 'session/prompt', params: { backend: 'antigravity', sessionId: 'sess-big', prompt: [{ type: 'text', text: 'go' }] } })
      await vi.waitFor(() => expect(resolvePrompt).toBeTypeOf('function'))
      inbound({
        kind: 'notification',
        method: 'session/update',
        params: {
          sessionId: 'sess-big',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: largeText } },
        },
      })
      await (gateway as unknown as { inboundChain: Promise<void> }).inboundChain
      expect(publish16m).toHaveBeenCalledWith('agent.acp.frame', expect.objectContaining({
        streamId: 'session:sess-big',
      }))
      resolvePrompt({ stopReason: 'end_turn' })
      await vi.waitFor(() => expect(publish16m.mock.calls.some(([, data]) => (
        (data as { frame?: { params?: { update?: { sessionUpdate?: string } } } })?.frame?.params?.update?.sessionUpdate === 'prompt_completed'
      ))).toBe(true))
      const terminal16m = publish16m.mock.calls.at(-1) as unknown as [string, { frame: { params: { update: { catchUp?: unknown[] } } } }]
      expect(terminal16m[1].frame.params.update.catchUp).toHaveLength(1)

      // A 4 MiB peer must still drop the > 4 MiB frame without delivering or buffering it.
      const publish4m = vi.fn(async () => undefined)
      const peer4m = gateway.createPeer({
        connectionId: 'conn-4m',
        peerDeviceId: 'dev-4m',
      } as never, publish4m)!
      await peer4m.call({ method: 'session/new', params: { backend: 'antigravity', cwd } })
      await peer4m.openStream({ streamId: 'stream-4m', sessionId: 'sess-4m' })
      inbound({
        kind: 'notification',
        method: 'session/update',
        params: {
          sessionId: 'sess-4m',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: largeText } },
        },
      })
      await (gateway as unknown as { inboundChain: Promise<void> }).inboundChain
      expect(publish4m).not.toHaveBeenCalledWith('agent.acp.frame', expect.anything())
      expect(publish4m).toHaveBeenCalledWith('agent.acp.stream.closed', {
        streamId: 'stream-4m',
        reason: 'failed',
      })

      // Buffered >4 MiB frames (and >4 MiB terminal catchUp) from a 16 MiB peer must not break a 4 MiB reconnecting peer's stream.
      const publish16Drop = vi.fn(async (eventName: string) => {
        if (eventName === 'agent.acp.frame') throw new Error('Transient socket drop')
      })
      const peer16Drop = gateway.createPeer({
        connectionId: 'conn-16-drop',
        peerDeviceId: 'dev-16-drop',
        maxSecureMessageBytes: () => 16 * 1024 * 1024,
      } as never, publish16Drop)!
      acp.call = vi.fn(async (method: string) => {
        if (method === 'session/new') return { sessionId: 'sess-handoff' }
        if (method === 'session/prompt') return {}
        return {}
      })
      await peer16Drop.call({ method: 'session/new', params: { backend: 'antigravity', cwd } })
      await peer16Drop.openStream({ streamId: 'stream-16-drop', sessionId: 'sess-handoff' })
      inbound({
        kind: 'notification',
        method: 'session/update',
        params: {
          sessionId: 'sess-handoff',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: largeText } },
        },
      })
      await (gateway as unknown as { inboundChain: Promise<void> }).inboundChain
      // Also push an oversized buffered terminal catchUp frame directly to verify re-trimming for a 4 MiB peer.
      const recentFrames = (gateway as unknown as {
        recentFrames: Map<string, Array<{ method: string; params: unknown; at: number }>>
      }).recentFrames
      recentFrames.get('sess-handoff')?.push({
        method: 'session/update',
        params: {
          sessionId: 'sess-handoff',
          update: {
            sessionUpdate: 'prompt_completed',
            stopReason: 'end_turn',
            catchUp: [{
              method: 'session/update',
              params: { sessionId: 'sess-handoff', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: largeText } } },
            }],
          },
        },
        at: Date.now(),
      })
      gateway.dropPeer('conn-16-drop')

      const publish4mReclaim = vi.fn(async () => undefined)
      const peer4mReclaim = gateway.createPeer({
        connectionId: 'conn-4m-reclaim',
        peerDeviceId: 'dev-4m-reclaim',
      } as never, publish4mReclaim)!
      await expect(peer4mReclaim.openStream({ streamId: 'stream-4m-reclaim', sessionId: 'sess-handoff' })).resolves.toMatchObject({ opened: true })
      expect(peer4mReclaim.hasStreamFor('sess-handoff')).toBe(true)
      expect(publish4mReclaim).not.toHaveBeenCalledWith('agent.acp.stream.closed', expect.anything())
      expect(publish4mReclaim).toHaveBeenCalledWith('agent.acp.frame', expect.objectContaining({
        streamId: 'session:sess-handoff',
        frame: expect.objectContaining({
          method: 'session/update',
          params: expect.objectContaining({
            update: expect.objectContaining({ sessionUpdate: 'prompt_completed' }),
          }),
        }),
      }))
    } finally {
      await gateway.close()
    }
  })

  it('recovers sessionCwds from native catalog after restart/reconfigure with singleflight coalescing and strict ownership/stale-authority guards', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'dsh-acp-cwd-recover-'))
    const cwd = await realpath(temp)
    await writeFile(join(cwd, 'note.txt'), 'ok')
    let listCalls = 0
    let holdList: { promise: Promise<void>; resolve: () => void } | undefined
    const makeAdapter = () => {
      const adapter = readyAcp()
      adapter.call = vi.fn(async (method: string) => {
        if (method === 'session/list') {
          listCalls += 1
          if (holdList) await holdList.promise
          return { sessions: [{ sessionId: 'sess-recovered', cwd, title: 'Recovered Session' }] }
        }
        return {}
      })
      return adapter
    }
    const gateway = new AcpRemoteGateway(
      { enabled: true, backends: [{ id: 'claude', enabled: true, command: 'claude', args: [] }] },
      silentLogger(),
      () => makeAdapter(),
      undefined,
      () => true,
    )
    await gateway.start()
    const peerA = gateway.createPeer({ connectionId: 'peer-a', peerDeviceId: 'dev-a' } as never, async () => undefined)!
    const peerB = gateway.createPeer({ connectionId: 'peer-b', peerDeviceId: 'dev-b' } as never, async () => undefined)!
    try {
      // Simulate post-restart cold state (sessionCwds empty). Coalesce concurrent toolCall + upload + rename into 1 session/list.
      let releaseHold!: () => void
      holdList = { promise: new Promise<void>(resolve => { releaseHold = resolve }), resolve: () => releaseHold() }
      const pTool = peerA.call({
        method: 'dsh/toolCall',
        params: { backend: 'claude', sessionId: 'sess-recovered', endpoint: 'workspaceFiles/list', args: { workspaceFileScopeId: 'claude:sess-recovered', path: '.' } },
      })
      const pUpload = gateway.resolveUploadWorkspace('peer-a', 'claude:sess-recovered')
      const pRename = peerA.call({
        method: 'dsh/sessionRename',
        params: { backend: 'claude', sessionId: 'sess-recovered', title: 'Renamed After Restart' },
      })
      await vi.waitFor(() => expect(listCalls).toBe(1))
      releaseHold()
      holdList = undefined

      await expect(pTool).resolves.toMatchObject({ path: '.', entries: expect.arrayContaining([expect.objectContaining({ name: 'note.txt' })]) })
      await expect(pUpload).resolves.toBe(cwd)
      await expect(pRename).resolves.toEqual({ sessionId: 'sess-recovered', title: 'Renamed After Restart' })
      expect(listCalls).toBe(1)

      // Non-owner peer must be rejected BEFORE any catalog I/O.
      const callsBefore = listCalls
      await expect(gateway.resolveUploadWorkspace('peer-b', 'claude:sess-recovered')).rejects.toMatchObject({ code: 'CURSOR_SESSION_OWNED' })
      await expect(peerB.call({
        method: 'dsh/toolCall',
        params: { backend: 'claude', sessionId: 'sess-recovered', endpoint: 'workspaceFiles/list', args: { workspaceFileScopeId: 'claude:sess-recovered', path: '.' } },
      })).rejects.toMatchObject({ code: 'CURSOR_SESSION_OWNED' })
      expect(listCalls).toBe(callsBefore)

      // Unknown session must fail closed without polluting sessionOwners.
      await expect(gateway.resolveUploadWorkspace('peer-b', 'claude:does-not-exist')).rejects.toMatchObject({ code: 'ACP_WORKSPACE_UNAVAILABLE' })
      await expect(peerB.call({
        method: 'dsh/sessionRename',
        params: { backend: 'claude', sessionId: 'does-not-exist', title: 'Nope' },
      })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
      expect((gateway as unknown as { sessionOwners: Map<string, string> }).sessionOwners.has('does-not-exist')).toBe(false)

      // After reconfigure clears sessionCwds, openToolStream and host-level turn-diff lookup also recover cleanly.
      await gateway.reconfigure({ enabled: true, backends: [{ id: 'claude', enabled: true, command: 'claude', args: ['--reconfigured'] }] })
      await expect(gateway.resolveSessionWorkspaceForHost('claude:sess-recovered')).resolves.toBe(cwd)
      await expect(peerA.openStream({
        streamId: 'watch-after-reconfig',
        sessionId: 'sess-recovered',
        tool: { backend: 'claude', endpoint: 'workspaceFiles/changes', args: { workspaceFileScopeId: 'claude:sess-recovered' } },
      })).resolves.toMatchObject({ opened: true })
      peerA.closeStream({ streamId: 'watch-after-reconfig' })

      // AbortSignal aborts a single waiter promptly without breaking another concurrent waiter,
      // and a failed session/list does not poison subsequent retries.
      await gateway.reconfigure({ enabled: true, backends: [{ id: 'claude', enabled: true, command: 'claude', args: ['--v2'] }] })
      let releaseAbortTest!: () => void
      holdList = { promise: new Promise<void>(resolve => { releaseAbortTest = resolve }), resolve: () => releaseAbortTest() }
      const abortController = new AbortController()
      const beforeAbort = listCalls
      const abortedWaiter = gateway.resolveUploadWorkspace('peer-a', 'claude:sess-recovered', abortController.signal)
      const healthyWaiter = gateway.resolveUploadWorkspace('peer-a', 'claude:sess-recovered')
      await vi.waitFor(() => expect(listCalls).toBe(beforeAbort + 1))
      abortController.abort(new Error('client-cancelled'))
      await expect(abortedWaiter).rejects.toThrow('client-cancelled')
      releaseAbortTest()
      holdList = undefined
      await expect(healthyWaiter).resolves.toBe(cwd)

      // Stale catalog authority arriving after reconfigure/disable must be rejected.
      await gateway.reconfigure({ enabled: true, backends: [{ id: 'claude', enabled: true, command: 'claude', args: ['--v3'] }] })
      let releaseStale!: () => void
      holdList = { promise: new Promise<void>(resolve => { releaseStale = resolve }), resolve: () => releaseStale() }
      const beforeStale = listCalls
      const staleLookup = gateway.resolveUploadWorkspace('peer-a', 'claude:sess-recovered')
      await vi.waitFor(() => expect(listCalls).toBe(beforeStale + 1))
      const disablePromise = gateway.reconfigure({ enabled: false, backends: [] })
      releaseStale()
      holdList = undefined
      await expect(staleLookup).rejects.toMatchObject({ code: 'CURSOR_UNAVAILABLE' })
      await disablePromise
    } finally {
      await gateway.close()
      await rm(temp, { recursive: true, force: true })
    }
  })

  it('encodes Attention Inbox workspaceId and propagates sessionTitle across prompt fallback, session_info_update, new, and manual rename without logging prompts', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'dsh-acp-attn-'))
    const specialDir = join(temp, '中文 dir %20')
    await mkdir(specialDir, { recursive: true })
    const cwd = await realpath(specialDir)

    const runningEvents: Array<Record<string, unknown>> = []
    const pendingEvents: Array<Record<string, unknown>> = []
    const completedEvents: Array<Record<string, unknown>> = []
    const attention = {
      onSessionRunning: vi.fn((info: Record<string, unknown>) => { runningEvents.push(info) }),
      onSessionCompleted: vi.fn((info: Record<string, unknown>) => { completedEvents.push(info) }),
      onSessionCancelled: vi.fn(),
      onInteractionPending: vi.fn((info: Record<string, unknown>) => { pendingEvents.push(info) }),
      onInteractionDetached: vi.fn(),
      onInteractionResolved: vi.fn(),
      onBackendCleared: vi.fn(),
    }

    const logger = silentLogger()
    const acp = Object.assign(readyAcp(), { history: vi.fn(async () => []) })
    let inbound!: (message: CursorAcpInbound) => void
    acp.onInbound = listener => { inbound = listener; return () => undefined }
    let nextNew = 0
    acp.call = vi.fn(async (method: string) => {
      if (method === 'session/new') {
        nextNew += 1
        return nextNew === 1
          ? { sessionId: 'sess-blank' }
          : { sessionId: 'sess-titled', title: 'Explicit New Title' }
      }
      if (method === 'session/list') {
        return { sessions: [{ sessionId: 'sess-blank', cwd, title: 'Stale Upstream Title' }] }
      }
      if (method === 'session/prompt') return { stopReason: 'end_turn' }
      return {}
    })

    const gateway = new AcpRemoteGateway(
      { enabled: true, backends: [{ id: 'antigravity', enabled: true, command: 'agy', args: ['acp'] }] },
      logger,
      () => acp,
      undefined,
      undefined,
      undefined,
      new AcpWorkspaceStore(),
      60,
      attention as never,
    )
    await gateway.start()
    const peer = gateway.createPeer({ connectionId: 'peer-1', peerDeviceId: 'dev-1' } as never, async () => undefined)!
    try {
      await peer.call({ method: 'session/new', params: { backend: 'antigravity', cwd } })
      await peer.openStream({ streamId: 's-1', sessionId: 'sess-blank' })

      // 1) Prompt fallback title (first 60 chars, whitespace normalized) + encoded workspaceId, and NEVER logged.
      const secretPrompt = '   Fix   Antigravity   attention   title   fallback   exceeding   sixty   characters   token-secret-xyz   '
      await peer.call({
        method: 'session/prompt',
        params: { backend: 'antigravity', sessionId: 'sess-blank', prompt: [{ type: 'text', text: secretPrompt }] },
      })
      await vi.waitFor(() => expect(completedEvents.length).toBe(1))
      const expectedWorkspaceId = acpCwdWorkspaceId(cwd, 'antigravity')
      expect(expectedWorkspaceId).toBe(`antigravity:cwd:${encodeURIComponent(cwd)}`)
      expect(runningEvents[0]).toMatchObject({
        workspaceId: expectedWorkspaceId,
        sessionTitle: 'Fix Antigravity attention title fallback exceeding sixty cha',
      })
      expect(completedEvents[0]).toMatchObject({
        workspaceId: expectedWorkspaceId,
        sessionTitle: 'Fix Antigravity attention title fallback exceeding sixty cha',
      })
      for (const method of ['debug', 'info', 'warn', 'error'] as const) {
        expect(JSON.stringify((logger[method] as ReturnType<typeof vi.fn>).mock.calls)).not.toContain('token-secret-xyz')
      }

      // 2) Placeholder session_info_update is ignored; real session_info_update replaces prompt fallback.
      inbound({
        kind: 'notification',
        method: 'session/update',
        params: { sessionId: 'sess-blank', update: { sessionUpdate: 'session_info_update', title: 'Untitled Session' } },
      })
      inbound({
        kind: 'notification',
        method: 'session/update',
        params: { sessionId: 'sess-blank', update: { sessionUpdate: 'session_info_update', title: 'Dynamic Info Title' } },
      })
      await (gateway as unknown as { inboundChain: Promise<void> }).inboundChain
      await peer.call({
        method: 'session/prompt',
        params: { backend: 'antigravity', sessionId: 'sess-blank', prompt: [{ type: 'text', text: 'second' }] },
      })
      await vi.waitFor(() => expect(completedEvents.length).toBe(2))
      expect(runningEvents[1]).toMatchObject({ sessionTitle: 'Dynamic Info Title', workspaceId: expectedWorkspaceId })

      // 3) Manual dsh/sessionRename takes priority over later session_info_update and dsh/sessionList upstream titles.
      await peer.call({
        method: 'dsh/sessionRename',
        params: { backend: 'antigravity', sessionId: 'sess-blank', title: 'Manual Custom Name' },
      })
      inbound({
        kind: 'notification',
        method: 'session/update',
        params: { sessionId: 'sess-blank', update: { sessionUpdate: 'session_info_update', title: 'Late Upstream Override' } },
      })
      await (gateway as unknown as { inboundChain: Promise<void> }).inboundChain
      await peer.call({ method: 'dsh/sessionList', params: { backend: 'antigravity', path: cwd } })
      inbound({
        kind: 'request',
        id: 801,
        method: 'session/request_permission',
        params: { sessionId: 'sess-blank', options: [{ kind: 'allow_once', optionId: 'a' }] },
      })
      await (gateway as unknown as { inboundChain: Promise<void> }).inboundChain
      expect(pendingEvents[0]).toMatchObject({
        workspaceId: expectedWorkspaceId,
        sessionTitle: 'Manual Custom Name',
      })

      // 4) session/new explicit title is remembered immediately.
      await peer.call({ method: 'session/new', params: { backend: 'antigravity', cwd } })
      await peer.call({
        method: 'session/prompt',
        params: { backend: 'antigravity', sessionId: 'sess-titled', prompt: [{ type: 'text', text: 'ignored fallback' }] },
      })
      await vi.waitFor(() => expect(completedEvents.length).toBe(3))
      expect(runningEvents[2]).toMatchObject({
        workspaceId: expectedWorkspaceId,
        sessionTitle: 'Explicit New Title',
      })

      // 5) reconfigure clears cached titles; after cold workspaceList populates upstream title,
      //    session/prompt still restores the persisted manual rename from workspaceStore.
      await gateway.reconfigure({ enabled: true, backends: [{ id: 'antigravity', enabled: true, command: 'agy', args: ['acp', '--v2'] }] })
      expect((gateway as unknown as { sessionTitles: Map<string, string> }).sessionTitles.size).toBe(0)
      await peer.call({ method: 'dsh/workspaceList', params: { backend: 'antigravity' } })
      await peer.call({
        method: 'session/prompt',
        params: { backend: 'antigravity', sessionId: 'sess-blank', prompt: [{ type: 'text', text: 'after reconfig' }] },
      })
      await vi.waitFor(() => expect(completedEvents.length).toBe(4))
      expect(runningEvents[3]).toMatchObject({
        workspaceId: expectedWorkspaceId,
        sessionTitle: 'Manual Custom Name',
      })
    } finally {
      await gateway.close()
      await rm(temp, { recursive: true, force: true })
    }
  })

  it('does not leak promptsInProgress when peer disconnects or getSessionTitles fails before prompt starts', async () => {
    const cwd = await realpath(process.cwd())
    const acp = readyAcp()
    acp.call = vi.fn(async (method: string) => {
      if (method === 'session/new') return { sessionId: 'sess-leak' }
      if (method === 'session/prompt') return { stopReason: 'end_turn' }
      return {}
    })
    let releaseTitles!: () => void
    let failTitles = false
    const store = new AcpWorkspaceStore()
    vi.spyOn(store, 'getSessionTitles').mockImplementation(async () => {
      if (failTitles) throw new Error('store read failed')
      await new Promise<void>(resolve => { releaseTitles = resolve })
      return new Map()
    })
    const gateway = new AcpRemoteGateway(
      { enabled: true, backends: [{ id: 'cursor', enabled: true, command: 'agent', args: [] }] },
      silentLogger(),
      () => acp,
      undefined,
      undefined,
      undefined,
      store,
    )
    await gateway.start()
    const peerA = gateway.createPeer({ connectionId: 'peer-a', peerDeviceId: 'dev-a' } as never, async () => undefined)!
    const peerB = gateway.createPeer({ connectionId: 'peer-b', peerDeviceId: 'dev-b' } as never, async () => undefined)!
    try {
      await peerA.call({ method: 'session/new', params: { backend: 'cursor', cwd } })

      // 1) Peer disconnects while getSessionTitles is suspended -> assertCurrent throws and promptsInProgress is cleaned.
      const pendingPrompt = peerA.call({
        method: 'session/prompt',
        params: { backend: 'cursor', sessionId: 'sess-leak', prompt: [{ type: 'text', text: 'will disconnect' }] },
      })
      await vi.waitFor(() => expect(releaseTitles).toBeTypeOf('function'))
      gateway.dropPeer('peer-a')
      releaseTitles()
      await expect(pendingPrompt).rejects.toMatchObject({ code: 'ACP_CONNECTION_CLOSED' })
      expect((gateway as unknown as { promptsInProgress: Map<string, unknown> }).promptsInProgress.has('sess-leak')).toBe(false)

      // 2) getSessionTitles throws -> promptsInProgress is cleaned and next prompt can proceed.
      failTitles = true
      await expect(peerB.call({
        method: 'session/prompt',
        params: { backend: 'cursor', sessionId: 'sess-leak', prompt: [{ type: 'text', text: 'store fails' }] },
      })).rejects.toThrow('store read failed')
      expect((gateway as unknown as { promptsInProgress: Map<string, unknown> }).promptsInProgress.has('sess-leak')).toBe(false)

      // 3) Next prompt succeeds without PROMPT_IN_PROGRESS.
      failTitles = false
      vi.mocked(store.getSessionTitles).mockResolvedValueOnce(new Map())
      await expect(peerB.call({
        method: 'session/prompt',
        params: { backend: 'cursor', sessionId: 'sess-leak', prompt: [{ type: 'text', text: 'recovers' }] },
      })).resolves.toMatchObject({ accepted: true })
    } finally {
      await gateway.close()
    }
  })

  it('reports separated Copilot diagnostics, maps one-time approvals only, and leaves allow_all/#autopilot untouched', async () => {
    const fixture = await approvalFixture('copilot')
    const setConfigCalls: unknown[] = []
    let diagState = {
      authStatus: 'unknown' as 'unknown' | 'authenticated' | 'auth_required',
      loginCommand: 'copilot login',
    }
    fixture.acp.capabilities = () => ({ loadSession: true, promptCapabilities: { image: true } })
    fixture.acp.diagnostics = () => ({ ...diagState })
    const baseCall = fixture.acp.call
    fixture.acp.call = vi.fn(async (method: string, params: unknown) => {
      if (method === 'session/set_config_option') setConfigCalls.push(params)
      if (method === 'dsh/sessionModes') {
        return {
          currentModeId: 'https://agentclientprotocol.com/protocol/session-modes#agent',
          availableModes: [
            { id: 'https://agentclientprotocol.com/protocol/session-modes#agent', name: 'Agent' },
            { id: 'https://agentclientprotocol.com/protocol/session-modes#plan', name: 'Plan' },
          ],
        }
      }
      if (method === 'session/load') return { sessionId: 'session' }
      return baseCall(method, params)
    })
    try {
      expect(fixture.gateway.diagnostics().copilot).toMatchObject({
        state: 'ready',
        auth: { authStatus: 'unknown', loginCommand: 'copilot login' },
      })

      diagState = { authStatus: 'auth_required', loginCommand: 'copilot login' }
      expect(fixture.gateway.diagnostics().copilot).toMatchObject({
        state: 'ready',
        auth: { authStatus: 'auth_required', loginCommand: 'copilot login' },
      })

      const handle = await fixture.request()
      await fixture.peer.respond({ requestHandle: handle, decision: 'allow-once' })
      expect(fixture.acp.respond).toHaveBeenCalledWith(7, { outcome: { outcome: 'selected', optionId: 'real-allow' } })

      await expect(fixture.gateway.call('owner', {
        method: 'dsh/selectPermission',
        params: { backend: 'copilot', sessionId: 'session', preset: 'danger-full-access' },
      })).resolves.toEqual({ preset: 'danger-full-access' })
      expect(setConfigCalls).toEqual([])
      expect(fixture.acp.call).not.toHaveBeenCalledWith('session/set_mode', expect.objectContaining({
        modeId: expect.stringContaining('autopilot'),
      }))

      // Copilot stays text-only in v1 even if upstream advertises promptCapabilities.image: true.
      await expect(fixture.gateway.call('owner', {
        method: 'initialize',
        params: { protocolVersion: 1, backend: 'copilot' },
      })).resolves.toMatchObject({
        backend: 'copilot',
        capabilities: { promptTypes: ['text'] },
      })
      await expect(fixture.gateway.call('owner', {
        method: 'session/prompt',
        params: {
          backend: 'copilot',
          sessionId: 'session',
          prompt: [{
            type: 'image',
            mimeType: 'image/png',
            data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=',
          }],
        },
      })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
      await expect(fixture.gateway.call('owner', {
        method: 'session/prompt',
        params: {
          backend: 'copilot',
          sessionId: 'session',
          prompt: [{ type: 'text', text: '/sandbox /etc/passwd' }],
        },
      })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
      await expect(fixture.gateway.call('owner', {
        method: 'session/prompt',
        params: {
          backend: 'copilot',
          sessionId: 'session',
          prompt: [{ type: 'text', text: '/cwd /tmp' }],
        },
      })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
      await expect(fixture.gateway.call('owner', {
        method: 'session/prompt',
        params: {
          backend: 'copilot',
          sessionId: 'session',
          prompt: [{ type: 'text', text: '/sandbox/foo.ts' }],
        },
      })).resolves.toMatchObject({ accepted: true, stopReason: 'in_progress' })
    } finally {
      await fixture.gateway.close()
    }
  })
})

async function approvalFixture(backend = 'cursor', detachedApprovalGraceSec?: number) {
  const acp = readyAcp()
  let inbound!: (message: CursorAcpInbound) => void
  acp.onInbound = listener => { inbound = listener; return () => undefined }
  acp.call = vi.fn(async () => ({ sessionId: 'session' }))
  const gateway = new AcpRemoteGateway(
    { enabled: true, backends: [{ id: backend, enabled: true, command: 'agent', args: [] }] },
    silentLogger(),
    () => acp,
    undefined,
    undefined,
    undefined,
    undefined,
    detachedApprovalGraceSec,
  )
  await gateway.start()
  const publish = vi.fn(async () => undefined), observer = vi.fn(async () => undefined)
  const peer = gateway.createPeer({ connectionId: 'owner', peerDeviceId: 'device' } as never, publish)!
  gateway.createPeer({ connectionId: 'observer', peerDeviceId: 'other' } as never, observer)
  await gateway.call('owner', { method: 'session/new', params: { backend, cwd: process.cwd() } })
  await peer.openStream({ streamId: 'stream', sessionId: 'session' })
  const options = [{ kind: 'allow_once', optionId: 'real-allow' }, { kind: 'reject_once', optionId: 'reject' }, { kind: 'allow_always', optionId: 'persistent' }]
  const emit = async (message: CursorAcpInbound) => {
    inbound(message)
    await (gateway as unknown as { inboundChain: Promise<void> }).inboundChain
  }
  return { acp, gateway, peer, publish, observer, options, emit,
    request: async (requestOptions = options) => {
      await emit({ kind: 'request', id: 7, method: 'session/request_permission', params: { sessionId: 'session', options: requestOptions, requestHandle: 'forged', upstreamMethod: 'forged' } })
      const frame = publish.mock.calls.at(-1) as unknown as [string, { frame: { params: { requestHandle: string; upstreamMethod: string } } }]
      expect(frame[1].frame.params.upstreamMethod).toBe('session/request_permission')
      return frame[1].frame.params.requestHandle
    },
  }
}
