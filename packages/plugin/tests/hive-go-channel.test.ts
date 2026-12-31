import { afterEach, describe, expect, it, vi } from 'vitest'
import { HiveHost } from '../src/hive/host.js'
import type { GoCodexHistory } from '../src/hive/history.js'

const wrap = (request: unknown) => ({ args: { request } })
const hosts: HiveHost[] = []
afterEach(() => {
  for (const host of hosts.splice(0)) host.close()
})

function paired(total: number, enabled = true) {
  const events = Array.from({ length: total }, (_, i) => ({
    type: 'user.message', seq: i + 1, id: String(i), time: i, text: '甲'.repeat(60),
  }))
  const peer = {
    readHiveHistory: vi.fn(async (): Promise<GoCodexHistory> => ({
      cwd: '/project', title: 'A long conversation', turn: 1, seq: total, hasEarlier: total > 1000,
      events: events.slice(-1000), earlierEvents: events.slice(0, -1000),
    })),
    call: vi.fn(async () => ({ thread: { id: 'chat', cwd: '/project' } })),
    openStream: vi.fn(), closeStream: vi.fn(), respond: vi.fn(),
  }
  const host = new HiveHost(peer, () => true, undefined, undefined, undefined, undefined, undefined, 'paired', enabled)
  hosts.push(host)
  const watch = (request: unknown, controller = new AbortController()) =>
    host.pairedWatch(wrap(request), controller.signal)[Symbol.asyncIterator]()
  return { host, peer, watch }
}

describe('stock Go per-session transport', () => {
  it('delivers native mode changes on their own and alongside regular messages without repeating idle ticks', async () => {
    const { host, watch, peer } = paired(2)
    const key = 'codex/chat'
    await host.call(wrap({ op: 'open', backend: 'codex', target: { kind: 'resume', sessionId: 'chat', cwd: '/project' } }))
    const { streamId } = peer.openStream.mock.calls[0]![0]
    const reader = watch({ key })
    expect((await reader.next()).value).toMatchObject({ key })
    const mode = (full: boolean) => host.consume({ streamId, frame: { method: 'thread/settings/updated',
      params: full ? { approvalPolicy: 'never', sandbox: 'danger-full-access' }
        : { approvalPolicy: 'on-request', sandbox: 'workspace-write' } } })
    mode(true)
    expect((await reader.next()).value).toMatchObject({ op: 'events', events: [
      { type: 'mode.changed', modeId: 'full-access', synthetic: false },
    ] })
    mode(true)
    const next = reader.next()
    await new Promise<void>(resolve => setImmediate(resolve))
    mode(false)
    host.consume({ streamId, frame: { method: 'turn/started', params: { turn: { id: 'turn' } } } })
    expect((await next).value).toMatchObject({ op: 'events', events: expect.arrayContaining([
      expect.objectContaining({ type: 'mode.changed', modeId: 'auto', synthetic: false }),
      expect.objectContaining({ type: 'turn.start' }),
    ]) })
  })

  it('stops marking a promoted writer as an observer on the same owner stream', async () => {
    const { host, watch } = paired(2)
    const key = 'codex/chat'
    const reader = watch({ key })
    const previous = (await reader.next()).value as { instanceId: string }
    expect(await host.call(wrap({ op: 'submit', key, input: { clientMessageId: 'once', text: 'hello' } })))
      .toMatchObject({ ok: true, result: { accepted: true } })
    const frame = (await reader.next()).value as { instanceId: string; events: { type: string }[] }
    expect(frame.instanceId).not.toBe(previous.instanceId)
    expect(frame.events.map(row => row.type)).toEqual(['user.message', 'turn.start'])
  })

  it('replays beyond the ring, payload and mobile feed windows, including after channel replacement', async () => {
    const total = 21437
    const { watch, peer } = paired(total)
    for (const node of ['one', 'two']) {
      const probe = watch({ node })
      expect((await probe.next()).value).toEqual({ v: 0 })
      const controller = new AbortController()
      const reader = watch({ key: 'codex/chat' }, controller)
      let count = 0
      while (count < total) {
        const frame = (await reader.next()).value as { key?: string; op?: string; events: { seq: number }[] }
        if (count === 0) expect(frame.key).toBe('codex/chat')
        else expect(frame.op).toBe('events')
        expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThan(4 * 1024 * 1024)
        expect(frame.events.length).toBeGreaterThan(0)
        expect(frame.events.every(({ seq }, i) => seq === count + i + 1)).toBe(true)
        count += frame.events.length
      }
      expect(count).toBe(total)
      controller.abort()
      expect((await reader.next()).done).toBe(true)
    }
    expect(peer.openStream).not.toHaveBeenCalled()
  })

  it('yields to the open acknowledgement and uses a static snapshot for ordinary long chats on Relay', async () => {
    const { host, peer } = paired(5000)
    const controller = new AbortController()
    const stream = host.pairedWatch(wrap({ key: 'codex/chat' }), controller.signal, undefined, () => 'Relay')[Symbol.asyncIterator]()
    const first = stream.next()
    await Promise.resolve()
    expect(peer.readHiveHistory).not.toHaveBeenCalled()
    const frames = [(await first).value]
    expect(frames[0]).toMatchObject({ title: 'A long conversation', key: 'codex/chat' })
    expect(frames[0]).toHaveProperty('events.length', 5000)
    expect(Buffer.byteLength(JSON.stringify(frames[0]))).toBeLessThan(4 * 1024 * 1024)
    controller.abort()
    expect((await stream.next()).done).toBe(true)
  })

  it('uses one logical refresh for larger attachments when transferFrames is negotiated', async () => {
    const { host } = paired(21500)
    const controller = new AbortController()
    const stream = host.pairedWatch(wrap({ key: 'codex/chat' }), controller.signal, undefined, () => 'Relay', true)[Symbol.asyncIterator]()
    const frame = (await stream.next()).value
    expect(frame).toHaveProperty('events.length', 21500)
    expect(Buffer.byteLength(JSON.stringify(frame))).toBeGreaterThan(4 * 1024 * 1024)
    controller.abort()
    expect((await stream.next()).done).toBe(true)
  })

  it('preserves writer history on a reconnect and accepts the unlinked open request', async () => {
    const { host, watch } = paired(2000)
    await watch({ node: 'phone' }).next()
    const opened = await host.call(wrap({ op: 'open', backend: 'codex', target: { kind: 'resume', sessionId: 'chat', cwd: '/project' } }))
    expect(opened.ok).toBe(true)
    const first = (await watch({ key: 'codex/chat' }).next()).value as { events: { seq: number }[] }
    expect(first).toHaveProperty('title', 'A long conversation')
    expect(first.events[0]?.seq).toBe(1)
  })

  it('recovers a paired private subscription without a repeat node probe', async () => {
    const { host, watch } = paired(3)
    const reader = watch({ key: 'codex/chat' })
    expect((await reader.next()).value).toMatchObject({ key: 'codex/chat' })
    host.setGoOwnerWatch(false)
    expect((await reader.next()).done).toBe(true)
    expect(() => watch({ key: 'codex/chat' })).toThrow()
    host.setGoOwnerWatch(true)
    expect((await watch({ key: 'codex/chat' }).next()).value).toMatchObject({ key: 'codex/chat' })
  })

  it('keeps Hive-only restrictions through a settings cycle', async () => {
    const { host, watch } = paired(3)
    await watch({ node: 'room', hiveOnly: true }).next()
    host.setGoOwnerWatch(false)
    host.setGoOwnerWatch(true)
    expect(() => watch({ key: 'codex/chat' })).toThrow()
  })

  it('keeps the ordinary paired RPC unchanged until the host opts in', async () => {
    const { host, peer, watch } = paired(3, false)
    expect(await host.call(wrap({ op: 'attach', key: 'codex/chat', feed: true })))
      .toMatchObject({ ok: false, error: { code: 'not-live' } })
    expect(() => watch({ key: 'codex/chat' })).toThrow()
    expect(peer.readHiveHistory).not.toHaveBeenCalled()
    expect(peer.openStream).not.toHaveBeenCalled()
  })

  it('ends a private replay before the next page when the connection becomes Hive-only', async () => {
    const { watch, peer } = paired(21500)
    const reader = watch({ key: 'codex/chat' })
    expect((await reader.next()).value).toHaveProperty('key', 'codex/chat')
    const restricted = watch({ node: 'room', hiveOnly: true })
    expect((await restricted.next()).value).toHaveProperty('node')
    expect((await reader.next()).done).toBe(true)
    expect(() => watch({ key: 'codex/chat' })).toThrow()
    expect(peer.readHiveHistory).toHaveBeenCalledTimes(1)
  })

  it('does not allow mixed or explicitly Hive-only requests', async () => {
    const { watch, peer } = paired(3)
    const link = watch({ node: 'public', hiveOnly: true })
    expect((await link.next()).value).toHaveProperty('node')
    expect(() => watch({ key: 'codex/chat' })).toThrow()
    expect(() => watch({ key: 'codex/chat', node: 'public' })).toThrow()
    expect(peer.readHiveHistory).not.toHaveBeenCalled()
  })
})
