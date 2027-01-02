import { afterEach, expect, it, vi } from 'vitest'
import { HiveHost } from '../src/hive/host.js'
import { goCodexThreadHistory, type GoCodexHistory } from '../src/hive/history.js'

afterEach(() => {
  vi.useRealTimers()
})

it('keeps a stock Go desktop reader running across commentary and closes it once without a control target', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const cursor = { turnId: 'private-turn', itemId: 'private-cursor', until: Date.now() + 60_000 }
  const page = (count: number, complete = false): GoCodexHistory => {
    const history = goCodexThreadHistory({
      id: 'chat', cwd: '/project', turns: [{
        id: cursor.turnId, status: complete ? 'completed' : 'inProgress', startedAt: 1000,
        items: Array.from({ length: count }, (_, i) => ({ type: 'agentMessage', id: 'id-' + i, text: 'part-' + i })),
      }],
    }, 'chat')
    if (!complete) history.desktopActivity = cursor
    return history
  }
  const peer = {
    readHiveHistory: vi.fn(async () => page(1)).mockResolvedValueOnce(page(1))
      .mockResolvedValueOnce(page(2)).mockResolvedValueOnce(page(3, true)),
    probeHiveDesktop: vi.fn(async () => undefined as typeof cursor | undefined).mockResolvedValueOnce(cursor),
    call: vi.fn(), openStream: vi.fn(), closeStream: vi.fn(), respond: vi.fn(),
  }
  const host = new HiveHost(peer, () => true, undefined, undefined, undefined, undefined, undefined, 'paired', true)
  const key = 'codex/chat'
  const wrap = (request: unknown) => ({ args: { request } })
  const controller = new AbortController()
  const reader = host.pairedWatch(wrap({ key }), controller.signal)[Symbol.asyncIterator]()
  try {
    const first = (await reader.next()).value
    expect(first).toMatchObject({ status: 'running', activeTurn: null,
      events: [{ type: 'turn.start' }, { type: 'assistant.message' }, { type: 'session.status', status: 'running' }] })
    expect(JSON.stringify(first)).not.toContain('private-')
    const cancel = await host.call(wrap({ key, op: 'cancel' }))
    expect(cancel).toMatchObject({ result: {
      outcome: 'unknown',
      error: { code: 'read-only', message: expect.stringContaining('Stop it where it was started') },
    } })
    expect(JSON.stringify(cancel)).not.toContain('private-')
    expect(await host.call(wrap({ key, op: 'cancel', target: { instanceId: 'stale', turnToken: 1 } })))
      .toEqual({ ok: true, result: { outcome: 'unknown' } })
    expect(await host.call(wrap({ key, op: 'submit', input: { clientMessageId: 'once', text: 'hello' } })))
      .toMatchObject({ result: { accepted: false, reason: 'busy' } })
    const pending = reader.next()
    await vi.advanceTimersByTimeAsync(401)
    expect(peer.readHiveHistory).toHaveBeenCalledTimes(1)
    expect(peer.probeHiveDesktop).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(400)
    expect((await pending).value).toMatchObject({ op: 'events', activeTurn: null,
      events: [{ type: 'assistant.message', blocks: [{ text: 'part-1' }] }] })
    const last = reader.next()
    await vi.advanceTimersByTimeAsync(400)
    expect((await last).value).toMatchObject({ op: 'events', activeTurn: null,
      events: [{ type: 'assistant.message', blocks: [{ text: 'part-2' }] }, { type: 'turn.end', reason: { kind: 'completed' } }] })
    expect(peer.call).not.toHaveBeenCalled()
    expect(await host.call(wrap({ key, op: 'cancel' }))).toEqual({ ok: true, result: { outcome: 'unknown' } })
    expect(peer.openStream).not.toHaveBeenCalled()
    expect(peer.respond).not.toHaveBeenCalled()
  } finally {
    controller.abort()
    host.close()
  }
})
