import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
import { AntigravityNativeAcpClient } from '../src/acp/adapters/antigravity-acp.js'
import type { AcpSessionRetentionOptions } from '../src/acp/adapters/cursor-process.js'
import { ClaudeAcpClient } from '../src/acp/adapters/claude-process.js'
import { sliceAcpHistoryEvents } from '../src/acp/history-pagination.js'

type Wire = Record<string, any>
function setup(handle?: (message: Wire, process: ReturnType<typeof fakeProcess>, index: number) => boolean, retention?: AcpSessionRetentionOptions) {
  const children: ReturnType<typeof fakeProcess>[] = []
  const client = new ClaudeAcpClient('claude-test', undefined, () => {
    const child = fakeProcess()
    const index = children.push(child) - 1
    child.stdin.on('data', chunk => {
      for (const line of String(chunk).trim().split('\n')) {
        const message = JSON.parse(line)
        child.sent.push(message)
        if (handle?.(message, child, index)) continue
        if (message.id === undefined || !message.method) continue
        child.reply(message, message.method === 'session/new' ? { sessionId: `new-${child.sent.length}` } : {})
      }
    })
    return child.child
  }, retention)
  return { client, children }
}
function fakeProcess() {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough()
  Object.assign(child, { stdin, stdout, stderr, exitCode: null, killed: false })
  child.kill = vi.fn(() => {
    Object.assign(child, { killed: true, exitCode: 0 })
    child.emit('exit', 0, null)
    return true
  })
  return { child, stdin, stdout, sent: [] as Wire[],
    send: (message: Wire) => stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`),
    reply: (message: Wire, result: unknown) => stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`),
    update: (sessionId: string, update: Wire) => stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })}\n`),
  }
}
const chunk = (sessionUpdate: string, text: string) => ({ sessionUpdate, content: { type: 'text', text } })
const tick = () => new Promise<void>(resolve => setImmediate(resolve))

describe('Claude isolated history and live session recovery', () => {
  it('lists upstream sessions and deduplicates initial/repeated load without replaying into live listeners', async () => {
    const { client, children } = setup((message, child) => {
      if (message.method === 'session/list') { child.reply(message, { sessions: [{ sessionId: 'saved', cwd: '/tmp' }], nextCursor: 'offset:1' }); return true }
      if (message.method === 'session/load') {
        child.update('saved', chunk('user_message_chunk', 'old'))
        queueMicrotask(() => child.reply(message, { modes: { currentModeId: 'default' } }))
        return true
      }
      return false
    })
    const inbound = vi.fn()
    client.onInbound(inbound)
    try {
      await client.start()
      await expect(client.call('session/list', {})).resolves.toMatchObject({ nextCursor: 'offset:1' })
      const params = { sessionId: 'saved', cwd: '/tmp', mcpServers: [] }
      const results = await Promise.all([client.call('session/load', params), client.call('session/load', params)])
      expect(results[0]).toEqual(results[1])
      await expect(client.call('session/load', params)).resolves.toEqual(results[0])
      expect(children[0].sent.filter(m => m.method === 'session/load')).toHaveLength(1)
      expect(inbound).not.toHaveBeenCalled()
      children[0].update('saved', chunk('agent_message_chunk', 'live'))
      expect(inbound).toHaveBeenCalledOnce()
    } finally { await client.close() }
  })

  it('reads history in a separate process during an active prompt; denies permissions and keeps cancellation a notification', async () => {
    let prompt: Wire | undefined
    const { client, children } = setup((message, child, index) => {
      if (message.method === 'session/prompt') { prompt = message; return true }
      if (message.method === 'session/load' && index === 1) {
        child.update('foreign', chunk('user_message_chunk', 'ignore'))
        child.update('saved', chunk('user_message_chunk', 'question'))
        child.update('saved', chunk('agent_thought_chunk', 'thinking'))
        child.update('saved', chunk('agent_message_chunk', 'answer'))
        child.update('saved', { sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'Read', rawInput: { path: 'a' }, status: 'in_progress' })
        child.update('saved', { sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'result' } }] })
        child.send({ id: 'permission', method: 'session/request_permission', params: { sessionId: 'saved', options: [] } })
        return true
      }
      if (message.id === 'permission' && message.result) {
        const load = child.sent.find(m => m.method === 'session/load')!
        child.reply(load, {})
        return true
      }
      return false
    })
    const inbound = vi.fn(); client.onInbound(inbound)
    try {
      await client.start()
      await client.call('session/load', { sessionId: 'saved', cwd: '/tmp' })
      const prompting = client.call('session/prompt', { sessionId: 'saved', prompt: [] })
      await client.call('session/load', { sessionId: 'saved', cwd: '/tmp' })
      expect(children[0].sent.filter(m => m.method === 'session/load')).toHaveLength(1)
      const events = await client.history('saved', '/tmp') as any[]
      expect(children).toHaveLength(2)
      expect(events.map(e => e.event.type)).toEqual(['turn/start', 'step/start', 'user/message', 'assistant/message', 'tool/call', 'tool/result', 'step/end', 'turn/end'])
      expect(events.find(e => e.event.type === 'assistant/message').event.data.message.content).toEqual([{ type: 'reasoning', text: 'thinking' }, { type: 'text', text: 'answer' }])
      expect(children[1].sent.find(m => m.id === 'permission')?.result).toEqual({ outcome: { outcome: 'cancelled' } })
      expect(children[1].child.killed).toBe(true)
      expect(children[0].child.killed).toBe(false)
      expect(inbound).not.toHaveBeenCalled()
      await client.call('session/cancel', { sessionId: 'saved' })
      expect(children[0].sent.at(-1)).not.toHaveProperty('id')
      children[0].reply(prompt!, { stopReason: 'cancelled' })
      await prompting
    } finally { await client.close() }
  })

  it('enforces single-turn hard bounds (16 MiB text / 48 MiB multimodal) and rejects mismatched sessions without partial history', async () => {
    for (const scenario of ['claude-hard-bytes', 'agy-multimodal-ok', 'agy-hard-bytes', 'mismatch'] as const) {
      const children: ReturnType<typeof fakeProcess>[] = []
      const spawn = () => {
        const child = fakeProcess()
        const index = children.push(child) - 1
        child.stdin.on('data', data => {
          for (const line of String(data).trim().split('\n')) {
            const message = JSON.parse(line)
            child.sent.push(message)
            if (message.method === 'session/load' && index === 1) {
              if (scenario === 'claude-hard-bytes') {
                for (let i = 0; i < 17; i++) child.update('saved', chunk('agent_message_chunk', 'x'.repeat(1024 * 1024)))
              } else if (scenario === 'agy-multimodal-ok') {
                const img = 'A'.repeat(6 * 1024 * 1024)
                child.update('saved', { sessionUpdate: 'user_message_chunk', content: { type: 'image', mimeType: 'image/png', data: img } })
                child.update('saved', { sessionUpdate: 'user_message_chunk', content: { type: 'image', mimeType: 'image/png', data: img } })
                child.update('saved', { sessionUpdate: 'user_message_chunk', content: { type: 'image', mimeType: 'image/png', data: img } })
                child.update('saved', chunk('agent_message_chunk', 'ok'))
              } else if (scenario === 'agy-hard-bytes') {
                const img = 'B'.repeat(13 * 1024 * 1024)
                for (let i = 0; i < 4; i++) {
                  child.update('saved', { sessionUpdate: 'user_message_chunk', content: { type: 'image', mimeType: 'image/png', data: img } })
                }
              }
              child.reply(message, scenario === 'mismatch' ? { sessionId: 'wrong' } : {})
              continue
            }
            if (message.id !== undefined && message.method) {
              child.reply(message, message.method === 'session/new' ? { sessionId: `new-${child.sent.length}` } : {})
            }
          }
        })
        return child.child
      }
      const client = scenario.startsWith('agy-')
        ? new AntigravityNativeAcpClient('agy-test', undefined, spawn)
        : new ClaudeAcpClient('claude-test', undefined, spawn)
      try {
        await client.start()
        if (scenario === 'agy-multimodal-ok') {
          const events = await client.history('saved', '/tmp') as Array<{ event: { type: string; data: any } }>
          const user = events.find(e => e.event.type === 'user/message')
          expect(user?.event.data.content).toHaveLength(3)
        } else {
          await expect(client.history('saved', '/tmp'), scenario).rejects.toMatchObject({
            code: scenario === 'mismatch' ? 'ACP_INVALID_SESSION' : 'ACP_HISTORY_TOO_LARGE',
          })
          expect(children[1]!.child.killed).toBe(true)
        }
      } finally { await client.close() }
    }
  })

  it('protects newly created sessions, bounds retained sessions, and reloads after process restart', async () => {
    const { client, children } = setup()
    try {
      await client.start()
      const created = await client.call('session/new', { cwd: '/tmp' }) as { sessionId: string }
      await expect(client.call('session/load', { sessionId: created.sessionId, cwd: '/tmp' })).resolves.toEqual(created)
      expect(children[0].sent.some(m => m.method === 'session/load')).toBe(false)
      for (let i = 0; i < 29; i++) await client.call('session/load', { sessionId: `saved-${i}`, cwd: '/tmp' })
      await client.call('session/load', { sessionId: 'overflow', cwd: '/tmp' })
      expect(client.isSessionLoaded(created.sessionId)).toBe(false)
      expect(client.isSessionLoaded('overflow')).toBe(true)
      // History has its own process/slot, even when the live retention limit is full.
      await expect(client.history('saved-0', '/tmp')).resolves.toEqual([])
      children[0].child.kill('SIGTERM')
      await client.start()
      await client.call('session/load', { sessionId: created.sessionId, cwd: '/tmp' })
      expect(children[2].sent.some(m => m.method === 'session/load')).toBe(true)
    } finally { await client.close() }
  })

  it('prefers idle sessions without streams, serializes close with reload, and restores metadata', async () => {
    const closes: Wire[] = []
    const { client, children } = setup((message, child) => {
      if (message.method === 'initialize') {
        child.reply(message, { agentCapabilities: { sessionCapabilities: { close: {} } } })
        return true
      }
      if (message.method === 'session/close') {
        closes.push(message)
        return true
      }
      if (message.method === 'session/load') {
        const id = message.params.sessionId
        child.update(id, { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'review' }] })
        child.reply(message, { models: { currentModelId: 'sonnet', availableModels: [{ modelId: 'sonnet', name: 'Sonnet' }] } })
        return true
      }
      return false
    }, { hasOpenStream: id => id === 'saved-0', isSessionPinned: id => id === 'saved-1' })
    try {
      await client.start()
      for (let i = 0; i < 30; i++) await client.call('session/load', { sessionId: `saved-${i}`, cwd: '/tmp' })
      const overflow = client.call('session/load', { sessionId: 'overflow', cwd: '/tmp' })
      expect(closes[0]?.params).toEqual({ sessionId: 'saved-2' })
      expect(client.lastHistoryMetadata('saved-2')?.commands).toEqual([{ name: 'review' }])
      const reload = client.call('session/load', { sessionId: 'saved-2', cwd: '/tmp' })
      expect(closes[1]?.params).toEqual({ sessionId: 'saved-3' })
      children[0].reply(closes[1], {})
      await tick()
      expect(children[0].sent.filter(m => m.method === 'session/load' && m.params.sessionId === 'saved-2')).toHaveLength(1)
      children[0].reply(closes[0], {})
      await Promise.all([overflow, reload])
      expect(client.isSessionLoaded('saved-0')).toBe(true)
      expect(client.isSessionLoaded('saved-1')).toBe(true)
      await expect(client.call('dsh/sessionModels', { sessionId: 'saved-2' })).resolves.toMatchObject({ current: { model: 'sonnet' } })
      await expect(client.call('dsh/sessionCommands', { sessionId: 'saved-2' })).resolves.toEqual({ commands: [{ name: 'review' }] })
    } finally { await client.close() }
  })

  it('rejects the 31st live session when every slot has a running prompt', async () => {
    const { client } = setup(message => message.method === 'session/prompt')
    const prompts: Promise<unknown>[] = []
    try {
      await client.start()
      for (let i = 0; i < 30; i++) {
        const sessionId = `busy-${i}`
        await client.call('session/load', { sessionId, cwd: '/tmp' })
        prompts.push(client.call('session/prompt', { sessionId, prompt: [] }).catch(error => error))
      }
      await expect(client.call('session/new', { cwd: '/tmp' })).rejects.toMatchObject({ code: 'ACP_PROCESS_LIMIT' })
    } finally {
      await client.close()
      await Promise.all(prompts)
    }
  })

  it('reserves one history slot and closes pending startup/load during shutdown', async () => {
    for (const phase of ['initialize', 'session/load'] as const) {
      const { client, children } = setup((message, _child, index) => index === 1 && message.method === phase)
      await client.start()
      const history = client.history('saved', '/tmp')
      const rejected = expect(history).rejects.toBeInstanceOf(Error)
      await tick()
      await expect(client.history('other', '/tmp')).rejects.toMatchObject({ code: 'ACP_PROCESS_LIMIT' })
      await client.close()
      await rejected
      expect(children.every(p => p.child.killed)).toBe(true)
      await expect(client.history('saved', '/tmp')).rejects.toMatchObject({ code: 'ACP_CLOSED' })
    }
  })

  it('cancels only the isolated history reader and allows a fresh history read', async () => {
    const { client, children } = setup((message, _child, index) => index === 1 && message.method === 'session/load')
    const controller = new AbortController()
    const cancellation = new Error('History cancelled')
    try {
      await client.start()
      const history = client.history('saved', '/tmp', controller.signal)
      const cancelled = expect(history).rejects.toBe(cancellation)
      await vi.waitFor(() => expect(children[1]?.sent.some(message => message.method === 'session/load')).toBe(true))
      controller.abort(cancellation)
      await cancelled
      expect(children[1]?.child.killed).toBe(true)
      expect(children[0]?.child.killed).toBe(false)
      await expect(client.history('saved', '/tmp')).resolves.toEqual([])
    } finally { await client.close() }
  })

  it('intercepts requests during session/load replay and holds a bounded tombstone after timeout (#466)', async () => {
    let pendingLoad: Wire | undefined
    const { client, children } = setup((message) => {
      if (message.method === 'session/load') {
        pendingLoad = message
        return true
      }
      return false
    })
    const inbound = vi.fn()
    client.onInbound(inbound)
    try {
      await client.start()
      // Keep another live session active on the shared process to verify isolation.
      const liveSession = await client.call('session/new', { cwd: '/tmp' }) as { sessionId: string }

      // 1) During active session/load, both replay notifications and upstream requests are intercepted.
      const firstLoadOutcome = client.call('session/load', { sessionId: 'replay-1', cwd: '/tmp' }, 30).then(
        result => ({ result, error: undefined }),
        error => ({ result: undefined, error }),
      )
      await vi.waitFor(() => expect(pendingLoad).toBeDefined())
      children[0].update('replay-1', chunk('agent_message_chunk', 'replayed'))
      children[0].send({ id: 'perm-during-load', method: 'session/request_permission', params: { sessionId: 'replay-1', options: [] } })
      children[0].send({ id: 'other-during-load', method: 'fs/read_text_file', params: { sessionId: 'replay-1' } })
      // Live session events on the same process must still pass through.
      children[0].update(liveSession.sessionId, chunk('agent_message_chunk', 'live-ok'))
      await tick()
      expect(inbound).toHaveBeenCalledTimes(1)
      expect(inbound).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'notification',
        params: expect.objectContaining({ sessionId: liveSession.sessionId }),
      }))
      expect(children[0].sent.find(m => m.id === 'perm-during-load')?.result).toEqual({ outcome: { outcome: 'cancelled' } })
      expect(children[0].sent.find(m => m.id === 'other-during-load')?.error).toMatchObject({ code: -32600 })

      // 2) When session/load times out, late replay frames & requests remain suppressed by the tombstone.
      expect((await firstLoadOutcome).error).toMatchObject({ code: 'CLAUDE_REQUEST_TIMEOUT' })
      children[0].update('replay-1', chunk('agent_message_chunk', 'late-replay-after-timeout'))
      children[0].send({ id: 'perm-after-timeout', method: 'session/request_permission', params: { sessionId: 'replay-1', options: [] } })
      await tick()
      expect(inbound).toHaveBeenCalledTimes(1)
      expect(children[0].sent.find(m => m.id === 'perm-after-timeout')?.result).toEqual({ outcome: { outcome: 'cancelled' } })

      // 3) A subsequent successful session/load lifts suppression for future live turns.
      const retryLoad = client.call('session/load', { sessionId: 'replay-1', cwd: '/tmp' })
      await vi.waitFor(() => expect(children[0].sent.filter(m => m.method === 'session/load')).toHaveLength(2))
      const secondLoadReq = children[0].sent.filter(m => m.method === 'session/load')[1]!
      children[0].reply(secondLoadReq, {})
      await retryLoad
      children[0].update('replay-1', chunk('agent_message_chunk', 'now-live'))
      await tick()
      expect(inbound).toHaveBeenCalledTimes(2)
      expect(inbound).toHaveBeenLastCalledWith(expect.objectContaining({
        kind: 'notification',
        params: expect.objectContaining({ sessionId: 'replay-1' }),
      }))
    } finally { await client.close() }
  })

  it('caches models and modes from history() without marking the session live, and clears cache on load or invalidation', async () => {
    const { client } = setup((message, child, index) => {
      if (message.method === 'session/load' && index === 1) {
        child.reply(message, {
          models: {
            currentModelId: 'gemini-3-pro',
            availableModels: [{ modelId: 'gemini-3-pro', name: 'Gemini 3 Pro' }],
          },
          modes: {
            currentModeId: 'agent',
            availableModes: [{ id: 'agent', name: 'Agent' }],
          },
        })
        return true
      }
      return false
    })
    try {
      await client.start()
      expect(client.isSessionLoaded('saved-meta')).toBe(false)
      await client.history('saved-meta', '/tmp')
      expect(client.isSessionLoaded('saved-meta')).toBe(false)
      expect(client.lastHistoryMetadata('saved-meta')).toMatchObject({
        models: { current: { model: 'gemini-3-pro' } },
        modes: { currentModeId: 'agent', availableModes: [{ id: 'agent', name: 'Agent' }] },
      })
      client.invalidateHistoryMetadata('saved-meta')
      expect(client.lastHistoryMetadata('saved-meta')).toBeUndefined()

      await client.history('saved-meta', '/tmp')
      expect(client.lastHistoryMetadata('saved-meta')).toBeDefined()
      await client.call('session/load', { sessionId: 'saved-meta', cwd: '/tmp', mcpServers: [] })
      expect(client.isSessionLoaded('saved-meta')).toBe(true)
      expect(client.lastHistoryMetadata('saved-meta')).toBeUndefined()
    } finally { await client.close() }
  })

  it('reuses a prewarmed history reader, falls back cleanly if prewarm fails, and closes async while close() drains retiring readers', async () => {
    let blockExit = false
    const releaseExits: Array<() => void> = []
    let failNextStart = false
    const spawned: ReturnType<typeof fakeProcess>[] = []
    const client = new ClaudeAcpClient('claude-test', undefined, () => {
      const proc = fakeProcess()
      const index = spawned.push(proc) - 1
      proc.child.kill = vi.fn(() => {
        Object.assign(proc.child, { killed: true })
        if (blockExit) {
          releaseExits.push(() => {
            Object.assign(proc.child, { exitCode: 0 })
            proc.child.emit('exit', 0, null)
          })
          return true
        }
        Object.assign(proc.child, { exitCode: 0 })
        proc.child.emit('exit', 0, null)
        return true
      })
      proc.stdin.on('data', data => {
        for (const line of String(data).trim().split('\n')) {
          if (!line) continue
          const message = JSON.parse(line)
          proc.sent.push(message)
          if (message.method === 'initialize' && failNextStart && index === 2) {
            proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'boom' } })}\n`)
            continue
          }
          if (message.method === 'session/load') {
            proc.update('h-1', chunk('user_message_chunk', `from-${index}`))
          }
          if (message.id !== undefined) proc.reply(message, {})
        }
      })
      return proc.child
    })
    try {
      await client.start()
      client.prewarmHistory()
      await vi.waitFor(() => expect(spawned).toHaveLength(2))
      client.prewarmHistory()
      expect(spawned).toHaveLength(2)

      blockExit = true
      const events = await client.history('h-1', '/tmp')
      expect(events).toHaveLength(5)
      expect(spawned).toHaveLength(2)
      expect(spawned[1]!.child.killed).toBe(true)

      failNextStart = true
      client.prewarmHistory()
      await vi.waitFor(() => expect(spawned).toHaveLength(3))
      await tick()
      failNextStart = false

      const fallbackEvents = await client.history('h-1', '/tmp')
      expect(fallbackEvents).toHaveLength(5)
      expect(spawned).toHaveLength(4)

      let closed = false
      const closing = client.close().then(() => { closed = true })
      await tick()
      expect(closed).toBe(false)
      while (releaseExits.length > 0) releaseExits.shift()!()
      await closing
      expect(closed).toBe(true)
    } finally {
      while (releaseExits.length > 0) releaseExits.shift()!()
      await client.close()
    }
  })

  it('folds >10,000 fine-grained chunks and retains trailing turns over 8 MiB for Claude and AntigravityNativeAcpClient', async () => {
    const chunkedClient = setup((message, child, index) => {
      if (message.method !== 'session/load' || index !== 1) return false
      child.update('saved', chunk('user_message_chunk', 'prompt'))
      for (let i = 0; i < 10_005; i++) {
        child.update('saved', chunk('agent_message_chunk', 'a'))
      }
      child.reply(message, {})
      return true
    })
    try {
      await chunkedClient.client.start()
      const events = await chunkedClient.client.history('saved', '/tmp') as Array<{ event: { type: string; data: any } }>
      const assistant = events.find(e => e.event.type === 'assistant/message')
      expect(assistant?.event.data.message.content).toEqual([{ type: 'text', text: 'a'.repeat(10_005) }])
    } finally { await chunkedClient.client.close() }

    const agyChildren: ReturnType<typeof fakeProcess>[] = []
    const agy = new AntigravityNativeAcpClient('agy-test', undefined, () => {
      const proc = fakeProcess()
      const index = agyChildren.push(proc) - 1
      proc.stdin.on('data', data => {
        for (const line of String(data).trim().split('\n')) {
          if (!line) continue
          const message = JSON.parse(line) as Wire
          proc.sent.push(message)
          if (message.method === 'session/load' && index === 1) {
            for (let turn = 0; turn < 5; turn++) {
              proc.update('agy-long', chunk('user_message_chunk', `question-${turn}`))
              proc.update('agy-long', chunk('agent_message_chunk', `t${turn}:` + 'x'.repeat(2 * 1024 * 1024)))
            }
            proc.reply(message, {})
            continue
          }
          if (message.id !== undefined) proc.reply(message, {})
        }
      })
      return proc.child
    })
    try {
      await agy.start()
      const events = await agy.history('agy-long', '/tmp') as Array<{ event: { seq: number; type: string; data: any } }>
      expect(events.map(e => e.event.seq)).toEqual(events.map((_, idx) => idx))
      const users = events.filter(e => e.event.type === 'user/message')
      expect(users.length).toBeGreaterThanOrEqual(2)
      expect(users.length).toBeLessThan(5)
      expect(users.at(-1)?.event.data.content).toEqual([{ type: 'text', text: 'question-4' }])
      const page1 = sliceAcpHistoryEvents(events, undefined, 2)
      expect(page1.hasMore).toBe(true)
      expect(page1.events.length).toBeGreaterThan(0)
    } finally { await agy.close() }
  })
})
