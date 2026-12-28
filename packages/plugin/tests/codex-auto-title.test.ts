import { afterEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import type { CodexAppServerInbound, CodexAppServerInboundHandler, CodexAppServerLike } from '../src/codex/app-server.js'
import { CodexAutoTitles } from '../src/codex/auto-title.js'

class TitleWorker implements CodexAppServerLike {
  handlers = new Set<CodexAppServerInboundHandler>()
  automatic = true
  output = '{"title":"修复会话标题"}'
  status = 'completed'
  threadId = 'temporary'
  start = vi.fn(async () => undefined)
  close = vi.fn(async () => undefined)
  isReady = () => true
  respond = vi.fn(async () => undefined)
  respondError = vi.fn(async () => undefined)
  onUnavailable = () => () => undefined
  onInbound(handler: CodexAppServerInboundHandler) {
    this.handlers.add(handler)
    return () => { this.handlers.delete(handler) }
  }
  emit(message: CodexAppServerInbound) { for (const handler of this.handlers) handler(message) }
  complete(threadId = this.threadId) {
    this.emit({ kind: 'notification', method: 'item/completed', params: {
      threadId, item: { type: 'agentMessage', text: this.output },
    } })
    this.emit({ kind: 'notification', method: 'turn/completed', params: {
      threadId, turn: { id: 'title-turn', status: this.status },
    } })
  }
  call = vi.fn(async (method: string, _params: unknown): Promise<unknown> => {
    if (method === 'config/read') return { config: { mcp_servers: { private_tools: { enabled: true } } } }
    if (method === 'thread/start') return {
      thread: { id: this.threadId, ephemeral: true }, sandbox: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never',
    }
    if (method === 'turn/start') {
      if (this.automatic) this.complete() // Notifications may arrive before the RPC response.
      return { turn: { id: 'title-turn' } }
    }
    throw new Error('Unexpected helper call')
  })
}

const services: CodexAutoTitles[] = []
afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.close()))
  vi.useRealTimers()
})

function fixture() {
  const worker = new TitleWorker()
  const server = new TitleWorker()
  const target = { cwd: '/workspace', thread: { id: 'original', modelProvider: 'openai', name: null as string | null } }
  server.call.mockImplementation(async (method: string) => {
    if (method === 'config/read') return { config: { mcp_servers: { private_tools: { enabled: true } } } }
    if (method === 'thread/name/set') return {}
    throw new Error('Unexpected main call')
  })
  const createWorker = vi.fn(() => worker)
  const readTarget = vi.fn(async () => target)
  const current = vi.fn(() => true)
  const service = new CodexAutoTitles(server, createWorker, readTarget, current)
  services.push(service)
  const track = () => service.track('owner', { thread: target.thread, model: 'selected-model' })
  const schedule = () => service.schedule('owner', 'original', { input: [{ type: 'text', text: 'Fix a title' }] }, target)
  const saved = () => server.call.mock.calls.filter(([method]) => method === 'thread/name/set')
  return { worker, server, target, createWorker, readTarget, current, service, track, schedule, saved }
}

describe('Host Codex automatic titles', () => {
  it('isolates inference and saves once to the authorized original thread without replaying its prompt', async () => {
    const f = fixture()
    f.track()
    f.schedule()
    f.schedule()
    await vi.waitFor(() => expect(f.saved()).toHaveLength(1))
    expect(f.saved()[0]).toEqual(['thread/name/set', { threadId: 'original', name: '修复会话标题' }, 5_000])
    expect(f.createWorker).toHaveBeenCalledOnce()
    expect(f.server.call.mock.calls.some(([method]) => method === 'turn/start')).toBe(false)
    expect(f.worker.call).toHaveBeenCalledWith('thread/start', expect.objectContaining({
      ephemeral: true, model: 'selected-model', modelProvider: 'openai',
      sandbox: 'read-only', approvalPolicy: 'never', threadSource: 'thread_title',
      runtimeWorkspaceRoots: [], environments: [], dynamicTools: [], selectedCapabilityRoots: [],
      config: expect.objectContaining({
        mcp_servers: { private_tools: { enabled: false } },
        'features.hooks': false, 'features.plugins': false, 'features.shell_tool': false,
        'features.apps': false, 'features.code_mode': false, web_search: 'disabled',
      }),
    }), 10_000)
    expect(f.readTarget).toHaveBeenCalledWith('original')
    await vi.waitFor(() => expect(f.worker.close).toHaveBeenCalled())
  })

  it('does not name existing, already named, unowned, nontext, or unavailable threads', async () => {
    await runScenarios(['existing', 'named', 'other-peer', 'images', 'unavailable'].map(name => ({ name, run: async () => {
      const f = fixture()
      if (name === 'named') f.target.thread.name = 'Manual'
      if (name !== 'existing') f.track()
      if (name === 'unavailable') f.current.mockReturnValue(false)
      if (name === 'other-peer') f.service.schedule('other', 'original', { input: [{ type: 'text', text: 'hello' }] }, f.target)
      else if (name === 'images') f.service.schedule('owner', 'original', { input: [{ type: 'image' }] }, f.target)
      else f.schedule()
      await f.service.close()
      expect(f.createWorker).not.toHaveBeenCalled()
      expect(f.saved()).toEqual([])
    } })))
  })

  it('fails closed on config failure, malformed output, failed turns, or changed authority', async () => {
    await runScenarios(['config-error', 'config-shape', 'mcp-shape', 'permissions', 'json', 'oversize', 'failed', 'renamed', 'moved', 'authority'].map(name => ({ name, run: async () => {
      const f = fixture()
      if (name === 'config-error') f.worker.call.mockRejectedValue(new Error('private diagnostic'))
      if (name === 'config-shape') f.worker.call.mockResolvedValue({})
      if (name === 'mcp-shape') f.worker.call.mockResolvedValue({ config: { mcp_servers: [] } })
      if (name === 'permissions') f.worker.call.mockImplementation(async method => method === 'config/read'
        ? { config: {} }
        : { thread: { id: 'temporary', ephemeral: true }, sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never' })
      if (name === 'json') f.worker.output = 'not JSON'
      if (name === 'oversize') f.worker.output = JSON.stringify({ title: 'a'.repeat(9_000) })
      if (name === 'failed') f.worker.status = 'failed'
      if (name === 'renamed') f.readTarget.mockResolvedValue({ ...f.target, thread: { ...f.target.thread, name: 'Manual' } })
      if (name === 'moved') f.readTarget.mockResolvedValue({ ...f.target, cwd: '/other' })
      if (name === 'authority') f.readTarget.mockRejectedValue(new Error('access revoked'))
      f.track()
      f.schedule()
      await vi.waitFor(() => expect(f.worker.close).toHaveBeenCalled())
      await f.service.close()
      expect(f.saved()).toEqual([])
      if (name === 'permissions') expect(f.worker.call.mock.calls.some(([method]) => method === 'turn/start')).toBe(false)
    } })))
  })

  it('cancels on manual rename, disconnect, backend shutdown, and timeout; ignores late output', async () => {
    await runScenarios(['rename', 'detach', 'shutdown', 'timeout', 'request'].map(name => ({ name, run: async () => {
      const f = fixture()
      f.worker.automatic = false
      f.track()
      f.schedule()
      await vi.waitFor(() => expect(f.worker.call).toHaveBeenCalledWith('turn/start', expect.anything(), 10_000))
      f.worker.complete('different-thread')
      expect(f.saved()).toEqual([])
      if (name === 'rename') await f.service.cancel('original')
      if (name === 'detach') await f.service.detach('owner')
      if (name === 'shutdown') await f.service.close()
      if (name === 'request') {
        f.worker.emit({ kind: 'request', id: 1, method: 'item/commandExecution/requestApproval', params: { threadId: 'temporary' } })
        expect(f.worker.respondError).toHaveBeenCalled()
      }
      if (name === 'timeout') {
        // Move the actual timer deadline without waiting for model inference.
        await f.service.close()
        vi.useFakeTimers()
        const timed = fixture()
        timed.worker.automatic = false
        timed.track()
        timed.schedule()
        await vi.advanceTimersByTimeAsync(45_001)
        await timed.service.close()
        expect(timed.saved()).toEqual([])
        expect(timed.worker.close).toHaveBeenCalled()
        vi.useRealTimers()
      }
      await vi.waitFor(() => expect(f.worker.close).toHaveBeenCalled())
      f.worker.complete()
      expect(f.saved()).toEqual([])
      expect(f.worker.handlers.size).toBe(0)
    } })))
  })

  it('serializes a manual rename behind an automatic save already in flight', async () => {
    const f = fixture()
    let resolveSave!: () => void
    const save = new Promise<void>(resolve => { resolveSave = resolve })
    f.server.call.mockImplementation(async method => method === 'config/read' ? { config: {} } : save)
    f.track()
    f.schedule()
    await vi.waitFor(() => expect(f.saved()).toHaveLength(1))
    let ready = false
    const cancel = f.service.cancel('original').then(() => { ready = true })
    await Promise.resolve()
    expect(ready).toBe(false)
    resolveSave()
    await cancel
    expect(ready).toBe(true)
  })

  it('does not let a slow metadata read block shutdown or save into a replacement backend', async () => {
    const f = fixture()
    let resolveRead!: (target: typeof f.target) => void
    f.readTarget.mockReturnValue(new Promise(resolve => { resolveRead = resolve }))
    f.track()
    f.schedule()
    await vi.waitFor(() => expect(f.readTarget).toHaveBeenCalled())
    await f.service.close()
    expect(f.worker.close).toHaveBeenCalled()
    resolveRead(f.target)
    await Promise.resolve()
    expect(f.saved()).toEqual([])
  })

  it('bounds concurrent helper processes and does not retry skipped or failed naming tasks', async () => {
    const f = fixture()
    const workers: TitleWorker[] = []
    f.createWorker.mockImplementation(() => {
      const worker = new TitleWorker()
      worker.automatic = false
      workers.push(worker)
      return worker
    })
    for (let i = 0; i < 5; i++) {
      const id = `thread-${i}`
      const thread = { ...f.target.thread, id }
      f.service.track('owner', { thread, model: 'selected-model' })
      f.service.schedule('owner', id, { input: [{ type: 'text', text: 'A task' }] }, { ...f.target, thread })
    }
    await vi.waitFor(() => expect(workers).toHaveLength(2))
    await f.service.close()
    expect(workers.every(worker => worker.close.mock.calls.length > 0)).toBe(true)
    expect(f.saved()).toEqual([])
  })
})
