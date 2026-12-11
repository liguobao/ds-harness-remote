import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { AcpRemoteGateway } from '../src/acp/gateway.js'
import { AcpPeerBridge } from '../src/acp/peer-bridge.js'
import type { CursorAcpInbound, CursorAcpInboundHandler, CursorAcpLike, CursorAcpUnavailableHandler } from '../src/acp/adapters/cursor-process.js'
import type { SafeLogger } from '../src/logging.js'

function silentLogger(): SafeLogger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as SafeLogger
}

interface FakeAcp extends CursorAcpLike {
  emit(message: CursorAcpInbound): void
  fail(code: string, holdPending?: boolean): void
  settle(code?: string): void
}

function fakeAcp(call: (method: string, params: unknown) => unknown = () => ({}), options: { failStart?: boolean } = {}): FakeAcp {
  let inbound: CursorAcpInboundHandler | undefined
  let unavailable: CursorAcpUnavailableHandler | undefined
  let ready = true
  const pending: Array<(error: Error) => void> = []
  return {
    start: vi.fn(async () => { if (options.failStart) throw new Error('ACP_START_FAILED') }),
    isReady: () => ready,
    call: vi.fn(async (method: string, params: unknown) => {
      if (method === 'session/prompt') {
        // A real turn is in flight until the adapter exits or answers.
        return new Promise((_resolve, reject) => { pending.push(reject) })
      }
      return call(method, params)
    }),
    respond: vi.fn(async () => undefined),
    respondError: vi.fn(async () => undefined),
    onInbound: handler => { inbound = handler; return () => { inbound = undefined } },
    onUnavailable: handler => { unavailable = handler; return () => { unavailable = undefined } },
    close: vi.fn(async () => { ready = false }),
    emit: message => inbound?.(message),
    fail: (code, holdPending = false) => {
      ready = false
      unavailable?.(code)
      if (holdPending) return
      const error = new Error(code)
      for (const reject of pending.splice(0)) reject(error)
    },
    settle: (code = 'ACP_SETTLED') => {
      const error = new Error(code)
      for (const reject of pending.splice(0)) reject(error)
    },
  }
}

const sessionUpdate = (sessionId: string, text: string): CursorAcpInbound => ({
  kind: 'notification',
  method: 'session/update',
  params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
})

describe('ACP connection isolation', () => {
  it('releases a stream slot when close arrives before replay completes', async () => {
    let finishReplay!: () => void
    const replay = new Promise<void>(resolve => { finishReplay = resolve })
    const domain = {
      assertStreamable: () => undefined,
      replayBufferedFrames: () => replay,
      isSessionBackendReady: () => true,
      hasTurnInFlight: () => false,
    }
    const peer = new AcpPeerBridge(domain as never, { connectionId: 'phone' } as never, async () => undefined)
    const opening = Array.from({ length: 16 }, (_, index) => peer.openStream({ streamId: `stream-${index}`, sessionId: 'ses-1' }))
    await expect(peer.openStream({ streamId: 'overflow', sessionId: 'ses-1' })).rejects.toMatchObject({ code: 'RATE_LIMITED' })
    peer.closeStream({ streamId: 'stream-0' })
    const replacement = peer.openStream({ streamId: 'replacement', sessionId: 'ses-1' })
    finishReplay()
    await Promise.all([...opening, replacement])
    await expect(peer.openStream({ streamId: 'overflow', sessionId: 'ses-1' })).rejects.toMatchObject({ code: 'RATE_LIMITED' })
    peer.closeStream({ streamId: 'replacement' })
    await expect(peer.openStream({ streamId: 'available', sessionId: 'ses-1' })).resolves.toMatchObject({ opened: true })
  })

  it('releases a stream slot when replay fails', async () => {
    let failReplay = true
    const domain = {
      assertStreamable: () => undefined,
      replayBufferedFrames: async () => { if (failReplay) throw new Error('replay failed') },
      isSessionBackendReady: () => true,
      hasTurnInFlight: () => false,
    }
    const peer = new AcpPeerBridge(domain as never, { connectionId: 'phone' } as never, async () => undefined)
    await expect(peer.openStream({ streamId: 'stream-1', sessionId: 'ses-1' })).rejects.toThrow('replay failed')
    expect(peer.hasStreamFor('ses-1')).toBe(false)
    failReplay = false
    await expect(peer.openStream({ streamId: 'stream-1', sessionId: 'ses-1' })).resolves.toMatchObject({ opened: true })
  })

  it("delivers a session's live frames only to the connection that owns it", async () => {
    const cwd = await realpath(process.cwd())
    const adapter = fakeAcp(method => method === 'session/new' ? { sessionId: 'owned-1' } : {})
    const gateway = new AcpRemoteGateway({ enabled: true, backends: [{ id: 'cursor', enabled: true, command: 'fixture', args: [] }] }, silentLogger(), () => adapter)
    await gateway.start()
    const ownerFrames: Array<[string, any]> = []
    const otherFrames: Array<[string, any]> = []
    const owner = gateway.createPeer({ connectionId: 'owner', peerDeviceId: 'phone' } as never, async (event, data) => { ownerFrames.push([event, data]) })!
    gateway.createPeer({ connectionId: 'other', peerDeviceId: 'tablet' } as never, async (event, data) => { otherFrames.push([event, data]) })!
    try {
      await gateway.call('owner', { method: 'session/new', params: { backend: 'cursor', cwd } })
      await owner.openStream({ streamId: 'owner-stream', sessionId: 'owned-1' })

      adapter.emit(sessionUpdate('owned-1', 'secret'))
      await vi.waitFor(() => expect(ownerFrames.some(([event, data]) => event === 'agent.acp.frame'
        && JSON.stringify(data).includes('secret'))).toBe(true))

      // The second connection never opened this session and must not observe it.
      expect(JSON.stringify(otherFrames)).not.toContain('secret')
      expect(otherFrames).toEqual([])
      // Ownership stays exclusive: the other connection cannot claim the session.
      await expect(gateway.call('other', { method: 'session/load', params: { backend: 'cursor', sessionId: 'owned-1' } }))
        .rejects.toMatchObject({ code: 'CURSOR_SESSION_OWNED' })
    } finally { await gateway.close() }
  })

  it('buffers for the next connection when the owner disconnects mid-turn', async () => {
    const cwd = await realpath(process.cwd())
    const adapter = fakeAcp(method => method === 'session/new' ? { sessionId: 'owned-2' } : {})
    const gateway = new AcpRemoteGateway({ enabled: true, backends: [{ id: 'cursor', enabled: true, command: 'fixture', args: [] }] }, silentLogger(), () => adapter)
    await gateway.start()
    const firstFrames: Array<[string, any]> = []
    const secondFrames: Array<[string, any]> = []
    const otherFrames: Array<[string, any]> = []
    const first = gateway.createPeer({ connectionId: 'first', peerDeviceId: 'phone' } as never, async (event, data) => { firstFrames.push([event, data]) })!
    // A second connection stays attached the whole time: it must never see a
    // session it does not own, including while the owner is away.
    gateway.createPeer({ connectionId: 'other', peerDeviceId: 'tablet' } as never, async (event, data) => { otherFrames.push([event, data]) })!
    try {
      await gateway.call('first', { method: 'session/new', params: { backend: 'cursor', cwd } })
      await first.openStream({ streamId: 'first-stream', sessionId: 'owned-2' })
      adapter.emit(sessionUpdate('owned-2', 'before-drop'))
      await vi.waitFor(() => expect(JSON.stringify(firstFrames)).toContain('before-drop'))

      // The phone drops; the backend keeps producing for that session.
      gateway.dropPeer('first')
      adapter.emit(sessionUpdate('owned-2', 'while-away'))
      const second = gateway.createPeer({ connectionId: 'second', peerDeviceId: 'phone' } as never, async (event, data) => { secondFrames.push([event, data]) })!
      await second.openStream({ streamId: 'second-stream', sessionId: 'owned-2' })

      // The new connection reclaims the session and receives what it missed.
      await vi.waitFor(() => expect(JSON.stringify(secondFrames)).toContain('while-away'))
      expect(JSON.stringify(secondFrames)).not.toContain('before-drop')
      // The connected stranger was never a recipient.
      expect(otherFrames).toEqual([])
      adapter.emit(sessionUpdate('owned-2', 'after-reclaim'))
      await vi.waitFor(() => expect(JSON.stringify(secondFrames)).toContain('after-reclaim'))
    } finally { await gateway.close() }
  })

  it('replays the turn failure when the owner returns after its backend died', async () => {
    const cwd = await realpath(process.cwd())
    const cursor = fakeAcp(method => method === 'session/new' ? { sessionId: 'cursor-2' } : {})
    const opencode = fakeAcp(method => method === 'session/new' ? { sessionId: 'opencode-2' } : {})
    const config = { enabled: true, backends: [
      { id: 'cursor', enabled: true, command: 'cursor-fixture', args: [] },
      { id: 'opencode', enabled: true, command: 'opencode-fixture', args: [] },
    ] }
    const gateway = new AcpRemoteGateway(config, silentLogger(), binary => binary === 'cursor-fixture' ? cursor : opencode, [50, 50])
    await gateway.start()
    const firstFrames: Array<[string, any]> = []
    const first = gateway.createPeer({ connectionId: 'first', peerDeviceId: 'phone' } as never, async (event, data) => { firstFrames.push([event, data]) })!
    try {
      await gateway.call('first', { method: 'session/new', params: { backend: 'opencode', cwd } })
      await first.openStream({ streamId: 'first-stream', sessionId: 'opencode-2' })
      await gateway.call('first', { method: 'session/prompt', params: { backend: 'opencode', sessionId: 'opencode-2', prompt: [{ type: 'text', text: 'go' }] } })
      opencode.emit(sessionUpdate('opencode-2', 'partial'))
      await vi.waitFor(() => expect(JSON.stringify(firstFrames)).toContain('partial'))

      // The phone drops, then the adapter behind the running turn exits.
      gateway.dropPeer('first')
      opencode.fail('OPENCODE_ACP_EXITED')

      const secondFrames: Array<[string, any]> = []
      const second = gateway.createPeer({ connectionId: 'second', peerDeviceId: 'phone' } as never, async (event, data) => { secondFrames.push([event, data]) })!
      await second.openStream({ streamId: 'second-stream', sessionId: 'opencode-2' })

      // The reconnecting owner still learns the turn failed, and its stream is
      // closed instead of waiting for a producer that no longer exists.
      await vi.waitFor(() => expect(JSON.stringify(secondFrames)).toContain('prompt_failed'))
      expect(JSON.stringify(secondFrames)).toContain('partial')
      expect(secondFrames).toContainEqual(['agent.acp.stream.closed', { streamId: 'second-stream', reason: 'failed' }])
      // The terminal event must arrive before the stream closes: a Client that
      // sees the close first stops listening and never learns the turn failed.
      const order = secondFrames.map(([event, data]) => event === 'agent.acp.stream.closed'
        ? 'closed'
        : JSON.stringify(data).includes('prompt_failed') ? 'prompt_failed' : 'other')
      expect(order.indexOf('prompt_failed')).toBeGreaterThan(-1)
      expect(order.indexOf('prompt_failed')).toBeLessThan(order.indexOf('closed'))
    } finally { await gateway.close() }
  })

  it('still reports the turn failure when a retry replaced the adapter first', async () => {
    const cwd = await realpath(process.cwd())
    const cursor = fakeAcp(method => method === 'session/new' ? { sessionId: 'cursor-4' } : {})
    const opencodeAdapters: FakeAcp[] = []
    const config = { enabled: true, backends: [
      { id: 'cursor', enabled: true, command: 'cursor-fixture', args: [] },
      { id: 'opencode', enabled: true, command: 'opencode-fixture', args: [] },
    ] }
    const gateway = new AcpRemoteGateway(config, silentLogger(), binary => {
      if (binary === 'cursor-fixture') return cursor
      const adapter = fakeAcp(method => method === 'session/new' ? { sessionId: 'opencode-4' } : {})
      opencodeAdapters.push(adapter)
      return adapter
    }, [10, 10])
    await gateway.start()
    const first = gateway.createPeer({ connectionId: 'first', peerDeviceId: 'phone' } as never, async () => undefined)!
    try {
      await gateway.call('first', { method: 'session/new', params: { backend: 'opencode', cwd } })
      await first.openStream({ streamId: 'first-stream', sessionId: 'opencode-4' })
      await gateway.call('first', { method: 'session/prompt', params: { backend: 'opencode', sessionId: 'opencode-4', prompt: [{ type: 'text', text: 'go' }] } })

      gateway.dropPeer('first')
      // The adapter dies but the in-flight turn settles only after its retry has
      // already installed a replacement.
      opencodeAdapters[0]!.fail('OPENCODE_ACP_EXITED', true)
      await vi.waitFor(() => expect(opencodeAdapters.length).toBeGreaterThan(1))
      await vi.waitFor(() => expect(gateway.availableBackends().sort()).toEqual(['cursor', 'opencode']))
      opencodeAdapters[0]!.settle('OPENCODE_ACP_EXITED')

      const frames: Array<[string, any]> = []
      const second = gateway.createPeer({ connectionId: 'second', peerDeviceId: 'phone' } as never, async (event, data) => { frames.push([event, data]) })!
      await second.openStream({ streamId: 'second-stream', sessionId: 'opencode-4' })

      // The Client still learns the turn failed instead of waiting forever.
      await vi.waitFor(() => expect(JSON.stringify(frames)).toContain('prompt_failed'))
    } finally { await gateway.close() }
  })

  it('stops retrying a backend once its own budget is spent', async () => {
    const cwd = await realpath(process.cwd())
    const cursor = fakeAcp(method => method === 'session/new' ? { sessionId: 'cursor-5' } : {})
    const opencodeAdapters: FakeAcp[] = []
    const config = { enabled: true, backends: [
      { id: 'cursor', enabled: true, command: 'cursor-fixture', args: [] },
      { id: 'opencode', enabled: true, command: 'opencode-fixture', args: [] },
    ] }
    const gateway = new AcpRemoteGateway(config, silentLogger(), binary => {
      if (binary === 'cursor-fixture') return cursor
      // Every replacement dies immediately, so only the budget can stop the loop.
      const adapter = fakeAcp(method => method === 'session/new' ? { sessionId: 'opencode-5' } : {})
      adapter.start = vi.fn(async () => {
        opencodeAdapters.push(adapter)
        setTimeout(() => adapter.fail('OPENCODE_ACP_EXITED'), 0)
      })
      return adapter
    }, [10, 10])
    await gateway.start()
    try {
      await vi.waitFor(() => expect(gateway.availableBackends()).toEqual(['cursor']))
      // Initial launch plus two retries, then the budget is spent. Waiting for the
      // count first keeps the assertion stable on a slow machine; the second wait
      // proves the loop really stopped instead of being caught mid-budget.
      await vi.waitFor(() => expect(opencodeAdapters.length).toBe(3))
      await new Promise(resolve => setTimeout(resolve, 150))
      expect(opencodeAdapters).toHaveLength(3)
      expect(gateway.availableBackends()).toEqual(['cursor'])
    } finally { await gateway.close() }
  })

  it('tells a connected client how the turn ended before closing its stream', async () => {
    const cwd = await realpath(process.cwd())
    const cursor = fakeAcp(method => method === 'session/new' ? { sessionId: 'cursor-6' } : {})
    const opencode = fakeAcp(method => method === 'session/new' ? { sessionId: 'opencode-6' } : {})
    const config = { enabled: true, backends: [
      { id: 'cursor', enabled: true, command: 'cursor-fixture', args: [] },
      { id: 'opencode', enabled: true, command: 'opencode-fixture', args: [] },
    ] }
    const gateway = new AcpRemoteGateway(config, silentLogger(), binary => binary === 'cursor-fixture' ? cursor : opencode, [10, 10])
    await gateway.start()
    const frames: Array<[string, any]> = []
    const peer = gateway.createPeer({ connectionId: 'owner', peerDeviceId: 'phone' } as never, async (event, data) => { frames.push([event, data]) })!
    try {
      await gateway.call('owner', { method: 'session/new', params: { backend: 'opencode', cwd } })
      await peer.openStream({ streamId: 'stream', sessionId: 'opencode-6' })
      await gateway.call('owner', { method: 'session/prompt', params: { backend: 'opencode', sessionId: 'opencode-6', prompt: [{ type: 'text', text: 'go' }] } })

      opencode.fail('OPENCODE_ACP_EXITED')
      await vi.waitFor(() => expect(JSON.stringify(frames)).toContain('prompt_failed'))
      await vi.waitFor(() => expect(frames).toContainEqual(['agent.acp.stream.closed', { streamId: 'stream', reason: 'failed' }]))

      // A live Client must not be cut off before it learns the turn failed.
      const order = frames.map(([event, data]) => event === 'agent.acp.stream.closed'
        ? 'closed'
        : JSON.stringify(data).includes('prompt_failed') ? 'prompt_failed' : 'other')
      expect(order.indexOf('prompt_failed')).toBeGreaterThan(-1)
      expect(order.indexOf('prompt_failed')).toBeLessThan(order.indexOf('closed'))
    } finally { await gateway.close() }
  })

  it('starts each backend only once when a retry and a start overlap', async () => {
    const cwd = await realpath(process.cwd())
    const cursor = fakeAcp(method => method === 'session/new' ? { sessionId: 'cursor-7' } : {})
    const created: FakeAcp[] = []
    const config = { enabled: true, backends: [
      { id: 'cursor', enabled: true, command: 'cursor-fixture', args: [] },
      { id: 'opencode', enabled: true, command: 'opencode-fixture', args: [] },
    ] }
    const gateway = new AcpRemoteGateway(config, silentLogger(), binary => {
      if (binary === 'cursor-fixture') return cursor
      const adapter = fakeAcp(method => method === 'session/new' ? { sessionId: 'opencode-7' } : {})
      // Slow startup widens the window in which a second launch could begin.
      adapter.start = vi.fn(async () => { await new Promise(resolve => setTimeout(resolve, 60)) })
      created.push(adapter)
      return adapter
    }, [5, 5])
    await gateway.start()
    expect(created).toHaveLength(1)
    try {
      created[0]!.fail('OPENCODE_ACP_EXITED')
      // A reconfigure-style start and the scheduled retry now both want this backend.
      await Promise.all([gateway.start().catch(() => undefined), gateway.start().catch(() => undefined)])
      await vi.waitFor(() => expect(gateway.availableBackends().sort()).toEqual(['cursor', 'opencode']))
      expect(created.length).toBeLessThanOrEqual(2)
      await vi.waitFor(() => expect(created).toHaveLength(2))
      const count = created.length
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(created).toHaveLength(count)
    } finally { await gateway.close() }
    // No replacement may be left running after the gateway closes.
    for (const adapter of created) expect(adapter.close).toHaveBeenCalled()
  })

  it('retries only the backend that failed', async () => {
    const cwd = await realpath(process.cwd())
    const cursor = fakeAcp(method => method === 'session/new' ? { sessionId: 'cursor-3' } : {})
    const opencodeAdapters: FakeAcp[] = []
    const config = { enabled: true, backends: [
      { id: 'cursor', enabled: true, command: 'cursor-fixture', args: [] },
      { id: 'opencode', enabled: true, command: 'opencode-fixture', args: [] },
    ] }
    const gateway = new AcpRemoteGateway(config, silentLogger(), binary => {
      if (binary === 'cursor-fixture') return cursor
      const adapter = fakeAcp()
      opencodeAdapters.push(adapter)
      return adapter
    }, [20, 20])
    await gateway.start()
    expect(opencodeAdapters).toHaveLength(1)
    try {
      opencodeAdapters[0]!.fail('OPENCODE_ACP_EXITED')
      await vi.waitFor(() => expect(gateway.availableBackends()).toEqual(['cursor']))

      // The dead adapter is relaunched on its own schedule and rejoins.
      await vi.waitFor(() => expect(gateway.availableBackends().sort()).toEqual(['cursor', 'opencode']))
      expect(opencodeAdapters).toHaveLength(2)
      // The healthy adapter was never restarted.
      expect(cursor.start).toHaveBeenCalledTimes(1)
    } finally { await gateway.close() }
  })

  it('keeps other backends serving when one backend becomes unavailable', async () => {
    const cwd = await realpath(process.cwd())
    const cursor = fakeAcp(method => method === 'session/new' ? { sessionId: 'cursor-1' } : {})
    const opencode = fakeAcp(method => method === 'session/new' ? { sessionId: 'opencode-1' } : {})
    const config = { enabled: true, backends: [
      { id: 'cursor', enabled: true, command: 'cursor-fixture', args: [] },
      { id: 'opencode', enabled: true, command: 'opencode-fixture', args: [] },
    ] }
    const gateway = new AcpRemoteGateway(config, silentLogger(), binary => binary === 'cursor-fixture' ? cursor : opencode)
    await gateway.start()
    expect(gateway.availableBackends().sort()).toEqual(['cursor', 'opencode'])
    const frames: Array<[string, any]> = []
    const peer = gateway.createPeer({ connectionId: 'owner', peerDeviceId: 'phone' } as never, async (event, data) => { frames.push([event, data]) })!
    try {
      await gateway.call('owner', { method: 'session/new', params: { backend: 'cursor', cwd } })
      await gateway.call('owner', { method: 'session/new', params: { backend: 'opencode', cwd } })
      await peer.openStream({ streamId: 'cursor-stream', sessionId: 'cursor-1' })
      await peer.openStream({ streamId: 'opencode-stream', sessionId: 'opencode-1' })

      opencode.fail('OPENCODE_ACP_EXITED')
      await vi.waitFor(() => expect(frames.some(([event, data]) => event === 'agent.acp.stream.closed'
        && data.streamId === 'opencode-stream')).toBe(true))

      // The failed backend's stream closes; the healthy backend keeps its own.
      const closed = frames.filter(([event]) => event === 'agent.acp.stream.closed').map(([, data]) => data.streamId)
      expect(closed).toEqual(['opencode-stream'])
      expect(gateway.availableBackends()).toEqual(['cursor'])
      expect(gateway.isAvailable()).toBe(true)
      expect(gateway.status()).toMatchObject({ available: true, state: 'ready' })

      // The dead backend's session is refused cleanly instead of hanging.
      await expect(gateway.call('owner', { method: 'session/prompt', params: { backend: 'opencode', sessionId: 'opencode-1', prompt: [{ type: 'text', text: 'hi' }] } }))
        .rejects.toMatchObject({ code: 'CURSOR_UNAVAILABLE' })

      // Cursor sessions still stream after the unrelated failure.
      cursor.emit(sessionUpdate('cursor-1', 'still-alive'))
      await vi.waitFor(() => expect(frames.some(([event, data]) => event === 'agent.acp.frame'
        && JSON.stringify(data).includes('still-alive'))).toBe(true))
    } finally { await gateway.close() }
  })

  it('releases session ownership on closeStream only after all streams for that session close and detaches active approvals safely', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'dsh-acp-release-'))
    const cwd = await realpath(temp)
    await writeFile(join(cwd, 'a.txt'), 'hello')
    const adapter = fakeAcp(method => {
      if (method === 'session/new') return { sessionId: 'rel-1' }
      if (method === 'session/load') return { sessionId: 'rel-1' }
      return {}
    })
    const gateway = new AcpRemoteGateway(
      { enabled: true, backends: [{ id: 'cursor', enabled: true, command: 'fixture', args: [] }] },
      silentLogger(),
      () => adapter,
      undefined,
      undefined,
      undefined,
      undefined,
      60,
    )
    await gateway.start()
    const framesA: Array<[string, any]> = []
    const framesB: Array<[string, any]> = []
    const framesC: Array<[string, any]> = []
    const peerA = gateway.createPeer({ connectionId: 'peer-a', peerDeviceId: 'desktop' } as never, async (event, data) => { framesA.push([event, data]) })!
    const peerB = gateway.createPeer({ connectionId: 'peer-b', peerDeviceId: 'phone' } as never, async (event, data) => { framesB.push([event, data]) })!
    gateway.createPeer({ connectionId: 'peer-c', peerDeviceId: 'bystander' } as never, async (event, data) => { framesC.push([event, data]) })!
    try {
      await peerA.call({ method: 'session/new', params: { backend: 'cursor', cwd } })

      // Pure tool stream open/close without any session stream must NOT release ownership.
      await peerA.openStream({
        streamId: 'tool-only',
        sessionId: 'rel-1',
        tool: { backend: 'cursor', endpoint: 'workspaceFiles/changes', args: { workspaceFileScopeId: 'cursor:rel-1' } },
      })
      peerA.closeStream({ streamId: 'tool-only' })
      await expect(peerB.call({ method: 'session/load', params: { backend: 'cursor', sessionId: 'rel-1' } }))
        .rejects.toMatchObject({ code: 'CURSOR_SESSION_OWNED' })

      // Forged closeStream/releaseSession from another peer must not release Peer A's session.
      peerB.closeStream({ streamId: 'non-existent' })
      gateway.releaseSession('peer-b', 'rel-1')
      await expect(peerB.call({ method: 'session/load', params: { backend: 'cursor', sessionId: 'rel-1' } }))
        .rejects.toMatchObject({ code: 'CURSOR_SESSION_OWNED' })

      // Multiple session streams + tool stream: ownership releases only after ALL streams close.
      await peerA.openStream({ streamId: 'sess-1', sessionId: 'rel-1' })
      await peerA.openStream({ streamId: 'sess-2', sessionId: 'rel-1' })
      await peerA.openStream({
        streamId: 'tool-2',
        sessionId: 'rel-1',
        tool: { backend: 'cursor', endpoint: 'workspaceFiles/changes', args: { workspaceFileScopeId: 'cursor:rel-1' } },
      })
      peerA.closeStream({ streamId: 'sess-1' })
      await expect(peerB.openStream({ streamId: 'b-try-1', sessionId: 'rel-1' }))
        .rejects.toMatchObject({ code: 'CURSOR_SESSION_OWNED' })
      peerA.closeStream({ streamId: 'sess-2' })
      await expect(peerB.openStream({ streamId: 'b-try-2', sessionId: 'rel-1' }))
        .rejects.toMatchObject({ code: 'CURSOR_SESSION_OWNED' })
      peerA.closeStream({ streamId: 'tool-2' })

      // Now Peer A is still connected, but Peer B can immediately load and stream the session.
      await expect(peerB.call({ method: 'session/load', params: { backend: 'cursor', sessionId: 'rel-1' } }))
        .resolves.toMatchObject({ sessionId: 'rel-1' })
      await expect(peerB.openStream({ streamId: 'b-stream-1', sessionId: 'rel-1' }))
        .resolves.toMatchObject({ opened: true })

      // Mid-turn release: Peer B starts a prompt, gets an allowlisted permission and a non-allowlisted plan request,
      // then closes its stream while staying connected. Peer A takes over mid-turn and resolves the detached approval.
      await peerB.call({ method: 'session/prompt', params: { backend: 'cursor', sessionId: 'rel-1', prompt: [{ type: 'text', text: 'run' }] } })
      adapter.emit({
        kind: 'request',
        id: 501,
        method: 'session/request_permission',
        params: {
          sessionId: 'rel-1',
          options: [{ kind: 'allow_once', optionId: 'allow-1' }, { kind: 'reject_once', optionId: 'reject-1' }],
        },
      })
      adapter.emit({
        kind: 'request',
        id: 502,
        method: 'cursor/create_plan',
        params: { sessionId: 'rel-1', plan: 'step 1' },
      })
      await (gateway as unknown as { inboundChain: Promise<void> }).inboundChain
      const permFrameB = framesB.find(([ev, data]) => ev === 'agent.acp.frame' && data?.frame?.method === 'session/request_permission')
      const requestHandle = permFrameB?.[1]?.frame?.params?.requestHandle as string
      expect(requestHandle).toBeTypeOf('string')

      peerB.closeStream({ streamId: 'b-stream-1' })
      // Non-allowlisted cursor/create_plan is rejected immediately on release; allowlisted permission stays detached.
      expect(adapter.respondError).toHaveBeenCalledWith(502, -32800, 'Remote peer released session.')
      expect(adapter.respondError).not.toHaveBeenCalledWith(501, expect.anything(), expect.anything())

      // Live updates emitted while unclaimed buffer without leaking to connected bystander Peer C.
      adapter.emit(sessionUpdate('rel-1', 'buffered-between-peers'))
      await (gateway as unknown as { inboundChain: Promise<void> }).inboundChain
      expect(framesC).toEqual([])

      // Peer A reclaims mid-turn, receives buffered frame + pending permission, and resolves it once.
      await peerA.openStream({ streamId: 'a-takeover', sessionId: 'rel-1' })
      expect(JSON.stringify(framesA)).toContain('buffered-between-peers')
      const permFrameA = framesA.find(([ev, data]) => ev === 'agent.acp.frame' && data?.frame?.method === 'session/request_permission')
      expect(permFrameA?.[1]?.frame?.params?.requestHandle).toBe(requestHandle)

      await expect(peerA.respond({ requestHandle, decision: 'allow-once' }))
        .resolves.toEqual({ resolved: true })
      expect(adapter.respond).toHaveBeenCalledWith(501, { outcome: { outcome: 'selected', optionId: 'allow-1' } })
    } finally {
      await gateway.close()
      await rm(temp, { recursive: true, force: true })
    }
  })

  it('stops stale buffered replay and preserves unsent frames across peer takeover and stream replacement', async () => {
    await runScenarios(['peer-takeover', 'closed-stream-with-tool', 'parallel-stream'].map(scenario => ({
      name: scenario,
      async run() {
        const cwd = await realpath(process.cwd())
        const adapter = fakeAcp(method => method === 'session/new' ? { sessionId: 'replay-1' } : {})
        const gateway = new AcpRemoteGateway(
          { enabled: true, backends: [{ id: 'cursor', enabled: true, command: 'fixture', args: [] }] },
          silentLogger(), () => adapter,
        )
        await gateway.start()
        let resume!: () => void
        const blocked = new Promise<void>(resolve => { resume = resolve })
        const framesA: string[] = []
        const framesB: string[] = []
        const peerA = gateway.createPeer({ connectionId: 'a', peerDeviceId: 'a' } as never, async (event, data: any) => {
          if (event !== 'agent.acp.frame') return
          framesA.push(data.frame.params.update.content.text)
          if (framesA.length === 1) await blocked
        })!
        const peerB = gateway.createPeer({ connectionId: 'b', peerDeviceId: 'b' } as never, async (event, data: any) => {
          if (event === 'agent.acp.frame') framesB.push(data.frame.params.update.content.text)
        })!
        let opening: Promise<unknown> | undefined
        try {
          await peerA.call({ method: 'session/new', params: { backend: 'cursor', cwd } })
          await peerA.openStream({ streamId: 'initial', sessionId: 'replay-1' })
          peerA.closeStream({ streamId: 'initial' })
          for (const text of ['first', 'second', 'third']) adapter.emit(sessionUpdate('replay-1', text))
          await (gateway as unknown as { inboundChain: Promise<void> }).inboundChain
          if (scenario === 'closed-stream-with-tool') {
            await peerA.openStream({ streamId: 'watch', sessionId: 'replay-1',
              tool: { backend: 'cursor', endpoint: 'workspaceFiles/changes', args: { workspaceFileScopeId: 'cursor:replay-1' } } })
          }
          opening = peerA.openStream({ streamId: 'replay', sessionId: 'replay-1' })
          await vi.waitFor(() => expect(framesA).toEqual(['first']))
          if (scenario === 'peer-takeover') {
            peerA.closeStream({ streamId: 'replay' })
            // The new owner must receive the tail even before the old send settles.
            await peerB.openStream({ streamId: 'replay', sessionId: 'replay-1' })
            expect(framesB).toEqual(['second', 'third'])
          } else if (scenario === 'parallel-stream') {
            await peerA.openStream({ streamId: 'parallel', sessionId: 'replay-1' })
          } else {
            peerA.closeStream({ streamId: 'replay' })
          }
          resume()
          await opening
          if (scenario === 'peer-takeover') {
            expect(framesA).toEqual(['first'])
          } else {
            if (scenario === 'closed-stream-with-tool') {
              // The tool retains the same owner, so only the stream token stops stale replay.
              expect(framesA).toEqual(['first'])
              await peerA.openStream({ streamId: 'replay', sessionId: 'replay-1' })
            }
            expect(framesA).toEqual(['first', 'second', 'third'])
          }
          expect((gateway as unknown as { recentFrames: Map<string, unknown> }).recentFrames.has('replay-1')).toBe(false)
        } finally {
          resume()
          await opening?.catch(() => undefined)
          await gateway.close()
        }
      },
    })))
  })

  it('stops pending approval replay after the stream closes and another peer takes over', async () => {
    const cwd = await realpath(process.cwd())
    const adapter = fakeAcp(method => method === 'session/new' ? { sessionId: 'approval-replay' } : {})
    const gateway = new AcpRemoteGateway(
      { enabled: true, backends: [{ id: 'cursor', enabled: true, command: 'fixture', args: [] }] },
      silentLogger(), () => adapter, undefined, undefined, undefined, undefined, 60,
    )
    await gateway.start()
    let resume!: () => void
    const blocked = new Promise<void>(resolve => { resume = resolve })
    let hold = false
    const framesA: string[] = []
    const framesB: string[] = []
    const peerA = gateway.createPeer({ connectionId: 'a', peerDeviceId: 'a' } as never, async (event, data: any) => {
      if (event !== 'agent.acp.frame') return
      framesA.push(data.frame.params.requestHandle)
      if (hold && framesA.length === 1) await blocked
    })!
    const peerB = gateway.createPeer({ connectionId: 'b', peerDeviceId: 'b' } as never, async (event, data: any) => {
      if (event === 'agent.acp.frame') framesB.push(data.frame.params.requestHandle)
    })!
    let opening: Promise<unknown> | undefined
    try {
      await peerA.call({ method: 'session/new', params: { backend: 'cursor', cwd } })
      await peerA.openStream({ streamId: 'initial', sessionId: 'approval-replay' })
      for (const id of [601, 602]) {
        adapter.emit({ kind: 'request', id, method: 'session/request_permission',
          params: { sessionId: 'approval-replay', options: [{ kind: 'allow_once', optionId: 'allow-1' }] } })
      }
      await (gateway as unknown as { inboundChain: Promise<void> }).inboundChain
      const handles = [...framesA]
      expect(handles).toHaveLength(2)
      peerA.closeStream({ streamId: 'initial' })
      framesA.length = 0
      hold = true
      opening = peerA.openStream({ streamId: 'replay', sessionId: 'approval-replay' })
      await vi.waitFor(() => expect(framesA).toEqual([handles[0]]))
      peerA.closeStream({ streamId: 'replay' })
      await peerB.openStream({ streamId: 'b', sessionId: 'approval-replay' })
      expect(framesB).toEqual(handles)
      await peerB.respond({ requestHandle: handles[1], decision: 'allow-once' })
      resume()
      await opening
      expect(framesA).toEqual([handles[0]])
      await expect(peerA.respond({ requestHandle: handles[0], decision: 'allow-once' })).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' })
      await peerB.respond({ requestHandle: handles[0], decision: 'allow-once' })
      expect(adapter.respond).toHaveBeenCalledTimes(2)
      expect(adapter.respondError).not.toHaveBeenCalled()
    } finally {
      resume()
      await opening?.catch(() => undefined)
      await gateway.close()
    }
  })

  it('releases ownership after failed event-stream initialization with or without a remaining tool stream', async () => {
    await runScenarios(['replay', 'approvals', 'backend-not-ready'].flatMap(failure => [false, true].map(withTool => ({
      name: `${failure}, tool=${withTool}`,
      async run() {
        const cwd = await realpath(process.cwd())
        const adapter = fakeAcp(method => method === 'session/new' ? { sessionId: 'failed-open' } : {})
        const gateway = new AcpRemoteGateway(
          { enabled: true, backends: [{ id: 'cursor', enabled: true, command: 'fixture', args: [] }] },
          silentLogger(), () => adapter,
        )
        await gateway.start()
        const peerA = gateway.createPeer({ connectionId: 'a', peerDeviceId: 'a' } as never, async () => undefined)!
        const peerB = gateway.createPeer({ connectionId: 'b', peerDeviceId: 'b' } as never, async () => undefined)!
        try {
          await peerA.call({ method: 'session/new', params: { backend: 'cursor', cwd } })
          await peerA.openStream({ streamId: 'initial', sessionId: 'failed-open' })
          if (withTool) {
            await peerA.openStream({ streamId: 'watch', sessionId: 'failed-open',
              tool: { backend: 'cursor', endpoint: 'workspaceFiles/changes', args: { workspaceFileScopeId: 'cursor:failed-open' } } })
          }
          peerA.closeStream({ streamId: 'initial' })
          if (failure === 'backend-not-ready') {
            vi.spyOn(gateway, 'isSessionBackendReady').mockReturnValueOnce(false)
            await peerA.openStream({ streamId: 'replacement', sessionId: 'failed-open' })
          } else {
            vi.spyOn(gateway, failure === 'replay' ? 'replayBufferedFrames' : 'deliverPendingApprovals')
              .mockRejectedValueOnce(new Error('publish failed'))
            await expect(peerA.openStream({ streamId: 'replacement', sessionId: 'failed-open' })).rejects.toThrow('publish failed')
          }
          if (withTool) {
            await expect(peerB.openStream({ streamId: 'b', sessionId: 'failed-open' })).rejects.toMatchObject({ code: 'CURSOR_SESSION_OWNED' })
            peerA.closeStream({ streamId: 'watch' })
          }
          expect(peerA.hasStreamFor('failed-open')).toBe(false)
          await expect(peerB.openStream({ streamId: 'b', sessionId: 'failed-open' })).resolves.toMatchObject({ opened: true })
        } finally {
          await gateway.close()
        }
      },
    }))))
  })

  it('guards stream token identity when reusing a streamId across concurrent closeStream, followTool, and openStream', async () => {
    let finishFirstIter!: () => void
    let finishReplay!: () => void
    const released: string[] = []
    const delivered: string[] = []
    let openToolCall = 0
    const domain = {
      assertStreamable: () => undefined,
      releaseSession: (_conn: string, sessionId: string) => { released.push(sessionId) },
      replayBufferedFrames: () => new Promise<void>(resolve => { finishReplay = resolve }),
      deliverPendingApprovals: async (_conn: string, sessionId: string) => { delivered.push(sessionId) },
      isSessionBackendReady: () => true,
      hasTurnInFlight: () => false,
      openToolStream: async () => {
        openToolCall += 1
        if (openToolCall === 1) {
          return {
            async *[Symbol.asyncIterator]() {
              await new Promise<void>(resolve => { finishFirstIter = resolve })
            },
          }
        }
        return {
          async *[Symbol.asyncIterator]() {
            await new Promise<void>(() => undefined)
          },
        }
      },
    }
    const published: Array<[string, any]> = []
    const peer = new AcpPeerBridge(domain as never, { connectionId: 'peer-1' } as never, async (ev, data) => {
      published.push([ev, data])
    })

    // 1) Tool stream reuse: close 'shared-tool' then reuse it for 'sess-new' before old iterator exits.
    await peer.openStream({
      streamId: 'shared-tool',
      sessionId: 'sess-old',
      tool: { backend: 'cursor', endpoint: 'workspaceFiles/changes', args: {} },
    })
    peer.closeStream({ streamId: 'shared-tool' })
    await peer.openStream({
      streamId: 'shared-tool',
      sessionId: 'sess-new',
      tool: { backend: 'cursor', endpoint: 'workspaceFiles/changes', args: {} },
    })
    finishFirstIter()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(peer.hasStreamFor('sess-new')).toBe(true)
    expect(released).toEqual([])
    expect(published.some(([ev, data]) => ev === 'agent.acp.stream.closed' && data.streamId === 'shared-tool')).toBe(false)

    // 2) Session stream reuse: close 'shared-sess' while replay is pending, then reuse 'shared-sess'.
    const firstOpen = peer.openStream({ streamId: 'shared-sess', sessionId: 'sess-old' })
    peer.closeStream({ streamId: 'shared-sess' })
    expect(released).toEqual(['sess-old'])
    const releaseFirstReplay = finishReplay
    const secondOpen = peer.openStream({ streamId: 'shared-sess', sessionId: 'sess-new' })
    const releaseSecondReplay = finishReplay
    releaseFirstReplay()
    await firstOpen
    // Stale firstOpen must NOT deliver approvals or delete the new stream.
    expect(delivered).toEqual([])
    expect(peer.hasStreamFor('sess-new')).toBe(true)
    releaseSecondReplay()
    await secondOpen
    expect(delivered).toEqual(['sess-new'])
  })
})
