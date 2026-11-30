import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { realpath } from 'node:fs/promises'
import { PassThrough } from 'node:stream'
import { createEvent, createRpcRequest, encodeMessage } from '@dsh-remote/protocol'
import { describe, expect, it } from 'vitest'
import { AntigravityNativeAcpClient } from '../src/acp/adapters/antigravity-acp.js'
import { ClaudeAcpClient } from '../src/acp/adapters/claude-process.js'
import { CursorAcpClient, type SpawnCursorAcp } from '../src/acp/adapters/cursor-process.js'
import { HermesAcpClient } from '../src/acp/adapters/hermes-process.js'
import { IsolatedAcpClient } from '../src/acp/adapters/isolated-process.js'
import { KimiAcpClient } from '../src/acp/adapters/kimi-process.js'
import { OpencodeAcpClient } from '../src/acp/adapters/opencode-process.js'
import { PiAcpClient } from '../src/acp/adapters/pi-process.js'
import { AcpRemoteGateway } from '../src/acp/gateway.js'
import { HostAttentionTracker } from '../src/attention-tracker.js'
import { CodexAppServerClient } from '../src/codex/app-server.js'
import { CodexRemoteDomain } from '../src/codex/domain.js'
import { SafeLogger } from '../src/logging.js'
import { RpcRouter } from '../src/rpc-router.js'

const requestText = '这段原始请求只用于测试回显清理'
const errorMessage = 'Provider HTTP 429: rate limit exceeded'
const upstreamFailure = {
  code: 'RATE_LIMITED',
  message: `${errorMessage}\nRetry after 30 seconds.\n    at callProvider (/opt/service/trace-private.js:7:2)`,
  detail: '模型请求额度已用完',
  details: {
    retryAfter: 30,
    reasons: ['rate_limit', { message: 'Tool queue is full', promptTokens: 1200, internalContext: 'wire-only-context' }],
  },
  reason: 'rate_limit',
  rawText: `Provider returned a quota error.\nOriginal request: ${requestText}\nAuthorization: Bearer wire-only-auth-value\nWhen opening /var/lib/host-path-value/settings.json`,
  data: JSON.parse(`{
    "status": 429,
    "retryable": true,
    "provider": { "name": "sample", "api_key": "wire-only-api-key", "privateKey": "wire-only-private-key" },
    "headers": { "X-Api-Key": "wire-only-header" },
    "request": { "input": "wire-only-request" },
    "stackTrace": "wire-only-stack",
    "system_prompt": "wire-only-system-prompt",
    "__proto__": { "polluted": true }
  }`) as unknown,
}

const acpAdapters = [
  { backend: 'cursor', make: (spawn: SpawnCursorAcp) => new IsolatedAcpClient('fixture', undefined, { backend: 'cursor' },
    () => new CursorAcpClient('fixture', undefined, spawn, { backend: 'cursor' })) },
  { backend: 'claude', make: (spawn: SpawnCursorAcp) => new ClaudeAcpClient('fixture', undefined, spawn) },
  { backend: 'hermes', make: (spawn: SpawnCursorAcp) => new HermesAcpClient('fixture', undefined, spawn) },
  { backend: 'opencode', make: (spawn: SpawnCursorAcp) => new OpencodeAcpClient('fixture', undefined, spawn) },
  { backend: 'pi', make: (spawn: SpawnCursorAcp) => new PiAcpClient('fixture', undefined, {},
    () => new CursorAcpClient('fixture', undefined, spawn, { backend: 'pi', authenticationMethod: null })) },
  { backend: 'antigravity', make: (spawn: SpawnCursorAcp) => new AntigravityNativeAcpClient('fixture', undefined, spawn) },
  { backend: 'kimi', make: (spawn: SpawnCursorAcp) => new KimiAcpClient('fixture', undefined, spawn) },
]

interface StdioRequest {
  id: string | number
  method: string
  params: Record<string, unknown>
}

type StdioResponse = { result: unknown } | { error: unknown }

function stdio(respond: (request: StdioRequest) => StdioResponse | Promise<StdioResponse>) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const child = Object.assign(new EventEmitter(), {
    pid: 1234,
    stdin,
    stdout,
    stderr: new PassThrough(),
    exitCode: null as number | null,
    killed: false,
    kill(signal: NodeJS.Signals) {
      child.killed = true
      queueMicrotask(() => {
        child.exitCode = 0
        child.emit('exit', 0, signal)
      })
      return true
    },
  })
  let buffer = ''
  stdin.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8')
    let newline: number
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const request = JSON.parse(buffer.slice(0, newline)) as StdioRequest
      buffer = buffer.slice(newline + 1)
      if (request.id !== undefined) {
        void Promise.resolve(respond(request)).then(response => {
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, ...response })}\n`)
        })
      }
    }
  })
  return child as unknown as ChildProcessWithoutNullStreams
}

function captureLogs() {
  const logs: string[] = []
  const capture = (line: string) => { logs.push(line) }
  return { logs, logger: new SafeLogger({ debug: capture, info: capture, warn: capture, error: capture }, 'debug') }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function wireJson(message: Parameters<typeof encodeMessage>[0]): unknown {
  return JSON.parse(Buffer.from(encodeMessage(message)).toString('utf8')) as unknown
}

function expectNoPrivateData(data: unknown) {
  const wire = JSON.stringify(data)
  for (const value of [requestText, 'wire-only-', 'host-path-value', 'trace-private', '__proto__', 'polluted']) {
    expect(wire).not.toContain(value)
  }
}

const publicFailure = {
  message: `${errorMessage}\nRetry after 30 seconds.`,
  detail: '模型请求额度已用完',
  details: { retryAfter: 30, reasons: ['rate_limit', { message: 'Tool queue is full', promptTokens: 1200 }] },
  data: { status: 429, retryable: true, provider: { name: 'sample' } },
  reason: 'rate_limit',
  rawText: expect.stringContaining('Provider returned a quota error.'),
}

function acpReply(method: string, params: Record<string, unknown>): StdioResponse {
  if (method === 'initialize') return { result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }
  if (method === 'session/new') return { result: { sessionId: 'owned' } }
  if (method === 'session/load') return { result: { sessionId: params.sessionId } }
  if (method === 'session/list') return { result: { sessions: [] } }
  return { result: {} }
}

function correlatedPrompt(clientRequestId: string) {
  return acpRequest('session/prompt', {
    ...acpPrompt,
    _meta: { 'openandroidintelligence/clientRequestId': clientRequestId, 'fixture/option': { enabled: true } },
  })
}

function acceptedTurnId(reply: unknown): string {
  expect(reply).toMatchObject({ type: 'rpc.response', payload: { result: {
    accepted: true, stopReason: 'in_progress', generationId: expect.any(String),
  } } })
  return (reply as { payload: { result: { generationId: string } } }).payload.result.generationId
}

function codexReply(root: string, { method, params }: StdioRequest): StdioResponse | undefined {
  if (method === 'initialize') return { result: {} }
  if (method === 'account/read') return { result: { account: { type: 'apiKey' }, requiresOpenaiAuth: false } }
  if (method === 'project/list') return { result: { data: [{ id: 'fixture-project', name: 'Fixture', roots: [{ path: root }] }] } }
  if (method === 'thread/read') return { result: { thread: { id: params.threadId, cwd: params.threadId === 'outside' ? `${root}-outside` : root } } }
  if (method === 'thread/goal/get') return { result: { goal: null } }
  return undefined
}

async function acpPeers(
  { backend, make }: typeof acpAdapters[number],
  reply: (request: StdioRequest) => StdioResponse | Promise<StdioResponse>,
) {
  const { logs, logger } = captureLogs()
  const gateway = new AcpRemoteGateway({ enabled: true, backends: [{ id: backend, enabled: true, command: 'fixture', args: [] }] },
    logger, () => make(() => stdio(reply)))
  await gateway.start()
  const ownerFrames: unknown[] = []
  const otherFrames: unknown[] = []
  const owner = gateway.createPeer({ connectionId: 'owner', peerDeviceId: 'phone' } as never, async (event, data) => {
    ownerFrames.push(wireJson(createEvent(event, data)))
  })!
  const other = gateway.createPeer({ connectionId: 'other', peerDeviceId: 'tablet' } as never, async (event, data) => {
    otherFrames.push(wireJson(createEvent(event, data)))
  })!
  const ownerRpc = new RpcRouter(128, logger, undefined, undefined, undefined, undefined, owner)
  const otherRpc = new RpcRouter(128, logger, undefined, undefined, undefined, undefined, other)
  return { gateway, owner, ownerRpc, otherRpc, ownerFrames, otherFrames, logs }
}

const acpRequest = (method: string, params: unknown) => createRpcRequest('agent.acp.call', { method, params })
const acpPrompt = { sessionId: 'owned', prompt: [{ type: 'text', text: requestText }] }

function acpFailedFrame(error: unknown, code: string) {
  return { payload: { event: 'agent.acp.frame', data: { streamId: 'session:owned', frame: {
    method: 'session/update', params: { sessionId: 'owned', update: { sessionUpdate: 'prompt_failed', code, error } },
  } } } }
}

describe('会话失败的 Host 出站诊断', () => {
  it.each(acpAdapters)('在 $backend 的真实适配器与 ACP 对端之间保留安全诊断', async adapter => {
    const root = await realpath(process.cwd())
    const code = adapter.backend === 'pi' ? -32001 : upstreamFailure.code
    const upstreamPrompts: Array<Record<string, unknown>> = []
    const host = await acpPeers(adapter, ({ method, params }) => {
      if (method !== 'session/prompt') return acpReply(method, params)
      upstreamPrompts.push(params)
      return { error: { ...upstreamFailure, code } }
    })
    try {
      expect(await host.ownerRpc.handle(acpRequest('session/new', { cwd: root, backend: adapter.backend })))
        .toMatchObject({ type: 'rpc.response', payload: { result: { sessionId: 'owned' } } })
      const startStream = createRpcRequest('agent.acp.stream.open', { streamId: 'owner-stream', sessionId: 'owned' })
      expect(await host.ownerRpc.handle(startStream)).toMatchObject({ type: 'rpc.response' })
      expect(await host.otherRpc.handle(startStream)).toMatchObject({ type: 'rpc.error', payload: { code: 'CURSOR_SESSION_OWNED' } })
      expect(await host.otherRpc.handle(correlatedPrompt('other-request')))
        .toMatchObject({ type: 'rpc.error', payload: { code: 'CURSOR_SESSION_OWNED', details: undefined } })
      expect(upstreamPrompts).toEqual([])
      const clientRequestId = 'owner-request'
      const turnId = acceptedTurnId(await host.ownerRpc.handle(correlatedPrompt(clientRequestId)))
      await expect.poll(() => host.ownerFrames).toMatchObject([
        acpFailedFrame({ ...publicFailure, code }, `${adapter.backend.toUpperCase()}_UPSTREAM_ERROR`),
      ])
      expect(host.ownerFrames).toMatchObject([{ payload: { data: { frame: { params: {
        update: { turnId, clientRequestId },
      } } } } }])
      expect(upstreamPrompts).toHaveLength(1)
      expect(upstreamPrompts[0]?._meta).toEqual({ 'fixture/option': { enabled: true } })
      expectNoPrivateData(host.ownerFrames)
      expect(host.otherFrames).toEqual([])
      expect(host.logs.join('\n')).not.toContain(errorMessage)
      expect(host.logs.join('\n')).not.toContain(clientRequestId)
      expectNoPrivateData(host.logs)
    } finally {
      await host.gateway.close()
    }
  })

  it('保留 ACP 认证引导，并在失败帧附带清理后的 401 与原始错误文本', async () => {
    const root = await realpath(process.cwd())
    const host = await acpPeers(acpAdapters[3]!, ({ method, params }) => method === 'session/prompt'
      ? { error: { code: -32000, message: 'Provider HTTP 401 Unauthorized', data: { status: 401 }, rawText: 'Invalid API key: sk-wire-only-provider-key' } }
      : acpReply(method, params))
    try {
      await host.ownerRpc.handle(acpRequest('session/new', { cwd: root, backend: 'opencode' }))
      await host.ownerRpc.handle(createRpcRequest('agent.acp.stream.open', { streamId: 'owner-stream', sessionId: 'owned' }))
      await host.ownerRpc.handle(acpRequest('session/prompt', acpPrompt))
      await expect.poll(() => host.ownerFrames).toMatchObject([
        acpFailedFrame({ code: -32000, message: 'Provider HTTP 401 Unauthorized', data: { status: 401 }, rawText: expect.stringContaining('Invalid API key') }, 'OPENCODE_UPSTREAM_ERROR'),
      ])
      expectNoPrivateData(host.ownerFrames)
    } finally {
      await host.gateway.close()
    }
  })

  it.each([
    { scene: '会话已归另一连接', code: 'CURSOR_SESSION_OWNED' },
    { scene: '原连接已关闭', code: 'ACP_CONNECTION_CLOSED' },
  ])('ACP 加载失败时复核授权（$scene）', async ({ code }) => {
    const cwd = await realpath(process.cwd())
    const loadStarted = deferred<'loading'>()
    const loadReply = deferred<StdioResponse>()
    let loads = 0
    const host = await acpPeers(acpAdapters[3]!, ({ method, params }) => {
      if (method === 'session/list') return { result: { sessions: [{ sessionId: 'owned', cwd }] } }
      if (method !== 'session/load') return acpReply(method, params)
      if (++loads !== 1) return { error: upstreamFailure }
      loadStarted.resolve('loading')
      return loadReply.promise
    })
    const request = () => acpRequest('session/load', { sessionId: 'owned', backend: 'opencode' })
    try {
      const loading = host.ownerRpc.handle(request())
      expect(await Promise.race([loadStarted.promise, loading])).toBe('loading')
      if (code === 'ACP_CONNECTION_CLOSED') await host.owner.closeAll()
      expect(await host.otherRpc.handle(createRpcRequest('agent.acp.stream.open', { streamId: 'other-stream', sessionId: 'owned' })))
        .toMatchObject({ type: 'rpc.response' })
      loadReply.resolve({ error: upstreamFailure })
      const stale = wireJson(await loading)
      expect(stale).toMatchObject({ type: 'rpc.error', payload: { code } })
      expect(stale).not.toHaveProperty('payload.details')
      expect(wireJson(await host.otherRpc.handle(request()))).toMatchObject({
        type: 'rpc.error', payload: { code: 'OPENCODE_UPSTREAM_ERROR', details: { upstream: publicFailure } },
      })
    } finally {
      loadReply.resolve({ error: upstreamFailure })
      await host.gateway.close()
    }
  })

  it('ACP 轮次结果使用固定的日志分类', async () => {
    const cwd = await realpath(process.cwd())
    const stopReason = '仅用于测试未登记状态的文本'
    const host = await acpPeers(acpAdapters[3]!, ({ method, params }) => method === 'session/prompt'
      ? { result: { stopReason } }
      : acpReply(method, params))
    try {
      await host.ownerRpc.handle(acpRequest('session/new', { cwd, backend: 'opencode' }))
      await host.ownerRpc.handle(createRpcRequest('agent.acp.stream.open', { streamId: 'owner-stream', sessionId: 'owned' }))
      const clientRequestId = 'completed-request'
      const turnId = acceptedTurnId(await host.ownerRpc.handle(correlatedPrompt(clientRequestId)))
      await expect.poll(() => host.ownerFrames).toMatchObject([{ payload: { data: { frame: { params: {
        update: { sessionUpdate: 'prompt_completed', stopReason, turnId, clientRequestId },
      } } } } }])
      const finished = host.logs.find(line => line.includes('ACP prompt finished'))
      expect(finished).toContain('"stopReason":"unknown"')
      expect(host.logs.join('\n')).not.toContain(stopReason)
    } finally {
      await host.gateway.close()
    }
  })

  it('ACP 换连接后只回放 Host 轮次 ID', async () => {
    const cwd = await realpath(process.cwd())
    const reply = deferred<StdioResponse>()
    const host = await acpPeers(acpAdapters[3]!, ({ method, params }) => method === 'session/prompt'
      ? reply.promise : acpReply(method, params))
    try {
      await host.ownerRpc.handle(acpRequest('session/new', { cwd, backend: 'opencode' }))
      await host.ownerRpc.handle(createRpcRequest('agent.acp.stream.open', { streamId: 'owner-stream', sessionId: 'owned' }))
      const clientRequestId = 'only-first-connection'
      const turnId = acceptedTurnId(await host.ownerRpc.handle(correlatedPrompt(clientRequestId)))
      await host.owner.closeAll()
      reply.resolve({ error: upstreamFailure })
      await expect.poll(() => host.gateway.hasTurnInFlight('owned')).toBe(false)
      expect(await host.otherRpc.handle(createRpcRequest('agent.acp.stream.open', { streamId: 'other-stream', sessionId: 'owned' })))
        .toMatchObject({ type: 'rpc.response' })
      expect(host.otherFrames).toMatchObject([acpFailedFrame(publicFailure, 'OPENCODE_UPSTREAM_ERROR')])
      expect(host.otherFrames).toMatchObject([{ payload: { data: { frame: { params: {
        update: { turnId },
      } } } } }])
      expect(host.otherFrames[0]).not.toHaveProperty('payload.data.frame.params.update.clientRequestId')
      expect(host.logs.join('\n')).not.toContain(clientRequestId)
    } finally {
      reply.resolve({ error: upstreamFailure })
      await host.gateway.close()
    }
  })

  it('只向授权的 Codex 会话请求返回诊断，并保留忙碌分类', async () => {
    const root = await realpath(process.cwd())
    const { logs, logger } = captureLogs()
    const requests: StdioRequest[] = []
    let replyError: unknown = { ...upstreamFailure, code: -32042 }
    const domain = new CodexRemoteDomain({ enabled: true, binary: 'fixture' }, logger, () => new CodexAppServerClient('fixture', logger, () => stdio(request => {
      requests.push(request)
      return codexReply(root, request) ?? { error: replyError }
    })))
    await domain.start()
    const owner = domain.createPeer({ connectionId: 'codex-owner', peerDeviceId: 'phone' } as never, async () => undefined)!
    const router = new RpcRouter(128, logger, undefined, undefined, undefined, owner)
    const request = (method: string, params: unknown) => router.handle(createRpcRequest('codex.app.call', { method, params }))
    const start = (threadId: string) => request('turn/start', { threadId, input: [{ type: 'text', text: requestText }] })
    try {
      expect(wireJson(await start('outside'))).toMatchObject({ type: 'rpc.error', payload: { code: 'CODEX_THREAD_NOT_ALLOWED' } })
      expect(requests.some(({ method }) => method === 'turn/start')).toBe(false)
      const failure = wireJson(await start('owned'))
      expect(failure).toMatchObject({ type: 'rpc.error', payload: { code: 'CODEX_UPSTREAM_ERROR', details: { upstream: { ...publicFailure, code: -32042 } } } })
      expectNoPrivateData(failure)
      const models = wireJson(await request('model/list', {}))
      expect(models).toMatchObject({ type: 'rpc.error', payload: { code: 'CODEX_UPSTREAM_ERROR' } })
      expect(models).not.toHaveProperty('payload.details')
      replyError = { code: -32600, message: 'Thread private-thread already has an active writer', details: { message: 'private-thread' } }
      const busy = wireJson(await start('owned'))
      expect(busy).toMatchObject({ type: 'rpc.error', payload: { code: 'CODEX_THREAD_BUSY' } })
      expect(JSON.stringify(busy)).not.toContain('private-thread')
      expect(logs.join('\n')).not.toContain(errorMessage)
      expectNoPrivateData(logs)
    } finally {
      await domain.close()
    }
  })

  it('Codex 实时错误只向订阅该会话的对端交付，提醒仅报告失败状态', async () => {
    const root = await realpath(process.cwd())
    const { logs, logger } = captureLogs()
    const attention = new HostAttentionTracker()
    const child = stdio(request => codexReply(root, request) ?? { result: {} })
    const domain = new CodexRemoteDomain({ enabled: true, binary: 'fixture' }, logger,
      () => new CodexAppServerClient('fixture', logger, () => child), undefined, undefined, undefined, undefined, attention)
    const ownerFrames: unknown[] = []
    const otherFrames: unknown[] = []
    const alerts: unknown[] = []
    const watcher = attention.createPeerRoute('codex-watcher', async event => { alerts.push(event) })
    watcher.follow()
    try {
      await domain.start()
      const owner = domain.createPeer({ connectionId: 'codex-owner', peerDeviceId: 'phone' } as never, async (event, data) => {
        ownerFrames.push(wireJson(createEvent(event, data)))
      })!
      const other = domain.createPeer({ connectionId: 'codex-other', peerDeviceId: 'tablet' } as never, async (event, data) => {
        otherFrames.push(wireJson(createEvent(event, data)))
      })!
      await owner.openStream({ streamId: 'owner-stream', threadId: 'owned' })
      await other.openStream({ streamId: 'other-stream', threadId: 'other' })

      const threadId = 'owned'
      const turnId = 'failed-turn'
      const error = { ...upstreamFailure, code: -32042 }
      const terminal = { id: turnId, status: 'failed', items: [], error }
      child.stdout.push(`${JSON.stringify({ method: 'error', params: { threadId, turnId, willRetry: false, error } })}\n`)
      child.stdout.push(`${JSON.stringify({ method: 'turn/completed', params: { threadId, turn: terminal } })}\n`)

      const projected = { ...publicFailure, code: -32042 }
      const frame = (method: string, params: unknown) => ({ payload: { event: 'codex.app.frame', data: {
        streamId: 'owner-stream', frame: { method, params },
      } } })
      await expect.poll(() => ownerFrames).toMatchObject([
        frame('error', { threadId, turnId, willRetry: false, error: projected }),
        frame('turn/completed', { threadId, turn: { ...terminal, error: projected } }),
      ])
      expectNoPrivateData(ownerFrames)
      expect(otherFrames).toEqual([])
      await expect.poll(() => alerts).toContainEqual(expect.objectContaining({
        type: 'upsert', item: expect.objectContaining({ sessionId: 'codex:owned', status: 'failed_unread' }),
      }))
      expect(JSON.stringify(alerts)).not.toContain(errorMessage)
      expectNoPrivateData(alerts)
      expect(logs.join('\n')).not.toContain(errorMessage)
      expectNoPrivateData(logs)
    } finally {
      await domain.close()
      await attention.close()
    }
  })

  it('Codex systemError 仅携带 Host 当前已绑定的轮次 ID', async () => {
    const root = await realpath(process.cwd())
    const { logger } = captureLogs()
    const turnId = 'active-turn'
    const child = stdio(request => codexReply(root, request) ?? (request.method === 'turn/start'
      ? { result: { turn: { id: turnId } } } : { result: {} }))
    const domain = new CodexRemoteDomain({ enabled: true, binary: 'fixture' }, logger,
      () => new CodexAppServerClient('fixture', logger, () => child))
    const changes: unknown[] = []
    const threadId = 'owned'
    const params = { threadId, status: { type: 'systemError' } }
    const emitStatus = () => child.stdout.push(`${JSON.stringify({ method: 'thread/status/changed', params })}\n`)
    try {
      await domain.start()
      const owner = domain.createPeer({ connectionId: 'codex-owner', peerDeviceId: 'phone' } as never, async (event, data) => {
        if (event === 'codex.app.frame' && 'frame' in data && data.frame.method === 'thread/status/changed') {
          changes.push(data.frame.params)
        }
      })!
      await owner.openStream({ streamId: 'owner-stream', threadId })
      emitStatus()
      await expect.poll(() => changes).toEqual([params])
      await expect(owner.call({ method: 'turn/start', params: { threadId, input: [{ type: 'text', text: requestText }] } }))
        .resolves.toMatchObject({ turn: { id: turnId } })
      emitStatus()
      emitStatus()
      await expect.poll(() => changes).toEqual([params, { ...params, turnId }, params])
    } finally {
      await domain.close()
    }
  })
})
