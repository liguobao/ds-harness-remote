import { afterEach, describe, expect, it, vi } from 'vitest'
import { CodexObservers } from '../src/hive/codex-observers.js'
import { HiveFeeds } from '../src/hive/feed.js'
import type { GoCodexHistory } from '../src/hive/history.js'

type Page = ['data', number, [number, Record<string, unknown>][], { epoch?: string; head: number }]
const key = 'codex/chat'
const large = 'a'.repeat(30 * 1024)
const history = (...text: string[]): GoCodexHistory => ({
  cwd: '/work', turn: 1, hasEarlier: false, seq: text.length, revision: 1,
  events: text.map((text, i) => ({ type: 'user.message', text, seq: i + 1 })),
})
const dispose: (() => void)[] = []
afterEach(() => {
  for (const close of dispose.splice(0)) close()
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

async function fixture(...text: string[]) {
  vi.stubEnv('DSH_GO_OWNER_WATCH', '1')
  vi.useFakeTimers()
  const feeds = new HiveFeeds()
  const read = vi.fn(async () => history(...text))
  const revision = vi.fn(async () => ({ thread: { id: 'chat', cwd: '/work', updatedAt: 2 } }))
  const observers = new CodexObservers(feeds, read, revision)
  const controller = new AbortController()
  dispose.push(() => { controller.abort(); observers.close() })
  const connect = async () => {
    const stream = feeds.watch('phone', controller.signal)[Symbol.asyncIterator]()
    await stream.next()
    await stream.next()
    const next = async () => ((await stream.next()).value as { frames: Page[] }).frames[0]!
    return { next, stream }
  }
  const link = await connect()
  const { feed } = await observers.attach(key)
  const send = (...frame: unknown[]) => feeds.receive('phone', [frame])
  send('open', 1, feed, {})
  const first = await link.next()
  return { ...link, connect, feeds, feed, send, observers, first, epoch: first[3].epoch!, read, revision }
}

describe('Codex replay backpressure', () => {
  it('finishes the originally announced head before a shorter reattach or heartbeat can replace it', async () => {
    const { feed, feeds, next, first, epoch, send, observers, revision, read } = await fixture(large, large)
    expect(first[2]).toHaveLength(1)
    expect(first[3].head).toBe(3)
    await vi.advanceTimersByTimeAsync(21_000)
    expect(revision).not.toHaveBeenCalled()
    read.mockResolvedValue(history('corrected'))
    expect(await observers.attach(key)).toMatchObject({ feed })
    send('ack', 1, epoch, 1)
    expect(feeds.drained(feed)).toBe(false)
    const tail = await next()
    expect(tail[3]).toEqual({ head: 3 })
    expect(tail[2].map(([seq]) => seq)).toEqual([2, 3])
    await vi.advanceTimersByTimeAsync(2000)
    expect(read).toHaveBeenCalledTimes(2)
    send('ack', 1, epoch, 3)
    expect(feeds.drained(feed)).toBe(true)
    read.mockResolvedValue(history('latest'))
    await vi.advanceTimersByTimeAsync(1500)
    const reset = await next()
    expect(reset[3].epoch).not.toBe(epoch)
    expect(reset[3].head).toBe(2)
    expect(reset[2][0]![1].text).toBe('latest')
  })

  it('keeps the original ACK timeout across a reattach and allows the same node to reconnect', async () => {
    const { feed, feeds, stream, send, next, observers, read, epoch, connect } = await fixture('old')
    await vi.advanceTimersByTimeAsync(40_000)
    read.mockResolvedValue(history('corrected'))
    await observers.attach(key)
    const reset = await next()
    expect(reset[3].epoch).not.toBe(epoch)
    send('ack', 1, epoch, 2)
    const done = stream.next()
    await vi.advanceTimersByTimeAsync(5001)
    expect((await done).done).toBe(true)
    expect(feeds.watched(feed)).toBe(false)
    const again = await connect()
    await observers.attach(key)
    send('open', 2, feed, { epoch, after: 2 })
    const replay = await again.next()
    expect(replay[3].epoch).toBe(reset[3].epoch)
    expect(replay[2][0]![1].text).toBe('corrected')
    send('ack', 2, replay[3].epoch, 2)
    expect(feeds.drained(feed)).toBe(true)
  })

  it('rechecks all readers when another subscription opens during an asynchronous poll', async () => {
    const { feed, send, next, read, epoch } = await fixture(large, large)
    send('ack', 1, epoch, 1)
    await next()
    send('ack', 1, epoch, 3)
    let complete!: (result: GoCodexHistory) => void
    read.mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
    await vi.advanceTimersByTimeAsync(1500)
    send('open', 2, feed, {})
    expect((await next())[3].epoch).toBe(epoch)
    complete(history('changed'))
    await vi.advanceTimersByTimeAsync(1000)
    send('ack', 2, epoch, 1)
    const tail = await next()
    expect(tail[1]).toBe(2)
    expect(tail[3]).toEqual({ head: 3 })
    send('close', 2)
    read.mockResolvedValue(history('latest'))
    await vi.advanceTimersByTimeAsync(1500)
    expect((await next())[2][0]![1].text).toBe('latest')
  })

  it('rejects a scope change on explicit reattach even during a partial replay', async () => {
    const { observers, next, read } = await fixture(large, large)
    read.mockResolvedValue({ ...history('private'), cwd: '/other' })
    await expect(observers.attach(key)).rejects.toThrow('scope-changed')
    expect(await next()).toEqual(['data', 1, null])
  })
})
