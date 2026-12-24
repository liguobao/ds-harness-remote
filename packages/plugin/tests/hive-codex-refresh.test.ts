import { afterEach, describe, expect, it, vi } from 'vitest'
import { CodexObservers } from '../src/hive/codex-observers.js'
import { HiveFeeds } from '../src/hive/feed.js'
import type { GoCodexHistory } from '../src/hive/history.js'

const key = 'codex/chat'
const history = (...messages: string[]): GoCodexHistory => ({
  cwd: '/work', turn: 1, revision: 42, hasEarlier: false, seq: messages.length + 2,
  events: [
    { type: 'turn.start', turn: 1, seq: 1 },
    ...messages.map((text, i) => ({ type: 'assistant.message', canonical: true,
      turn: 1, seq: i + 2, blocks: [{ type: 'text', text }] })),
    { type: 'turn.end', turn: 1, seq: messages.length + 2, reason: { kind: 'completed' } },
  ],
})
const dispose: (() => void)[] = []
afterEach(() => {
  for (const close of dispose.splice(0)) close()
  vi.useRealTimers()
})

async function fixture(page = history('first'), privateWatch = true, holdSnapshot = false) {
  vi.useFakeTimers()
  const feeds = new HiveFeeds()
  const read = vi.fn(async () => page)
  const revision = vi.fn(async (): Promise<unknown> => ({ thread: { id: 'chat', cwd: page.cwd, updatedAt: 42 } }))
  const observers = new CodexObservers(feeds, read, revision)
  const controller = new AbortController()
  dispose.push(() => { controller.abort(); observers.close() })
  const { feed } = await observers.attach(key)
  const owner = feeds.ownerEvents(feed, controller.signal)
  if (privateWatch) {
    await owner.next()
  } else {
    const stream = feeds.watch('mobile', controller.signal)[Symbol.asyncIterator]()
    await stream.next()
    await stream.next()
    feeds.receive('mobile', [['open', 1, feed, {}]])
    const { frames } = (await stream.next()).value as { frames: [string, number, unknown[], { epoch: string; head: number }][] }
    const { epoch, head } = frames[0]![3]
    feeds.receive('mobile', [['ack', 1, epoch, head]])
  }
  let pending = privateWatch && !holdSnapshot ? owner.next() : undefined
  const delta = async () => {
    for (;;) {
      const change = await (pending ?? owner.next())
      pending = undefined
      if (change.done || change.value.events.length || change.value.closed || change.value.reset) return change.value
    }
  }
  return { feeds, feed, observers, read, revision, controller, owner, delta }
}

describe('desktop Codex updates in the private Go watch', () => {
  it('finds late desktop replies despite stable updatedAt and never repeats the preceding answer', async () => {
    const { read, delta, controller, revision } = await fixture()
    read.mockResolvedValue(history('first', 'second'))
    await vi.advanceTimersByTimeAsync(1550)
    expect(read).toHaveBeenCalledTimes(2)
    expect(await delta()).toMatchObject({ reset: false, events: [
      { type: 'assistant.message', blocks: [{ text: 'second' }] }, { type: 'turn.end' },
    ] })
    read.mockResolvedValue(history('first', 'second', 'third'))
    await vi.advanceTimersByTimeAsync(1100)
    expect(read).toHaveBeenCalledTimes(3)
    expect((await delta()).events).toMatchObject([
      { type: 'assistant.message', blocks: [{ text: 'third' }] }, { type: 'turn.end' },
    ])
    controller.abort()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(read).toHaveBeenCalledTimes(3)
    expect(revision).toHaveBeenCalledTimes(2)
  })

  it('backs off after quiet reads, then notices another desktop update within five seconds', async () => {
    const { read, delta } = await fixture()
    await vi.advanceTimersByTimeAsync(36_000)
    const quiet = read.mock.calls.length
    expect(quiet).toBeLessThan(16)
    expect(quiet).toBeGreaterThan(5)
    read.mockResolvedValue(history('first', 'new'))
    await vi.advanceTimersByTimeAsync(5000)
    expect(read.mock.calls.length).toBeGreaterThan(quiet)
    expect((await delta()).events).toMatchObject([
      { type: 'assistant.message', blocks: [{ text: 'new' }] }, { type: 'turn.end' },
    ])
  })

  it('limits rescans of long histories, while a real revision still wakes the reader', async () => {
    const page = history('last')
    page.earlierEvents = Array.from({ length: 20_000 }, (_, seq) => ({ type: 'test', seq }))
    const { read, revision } = await fixture(page)
    await vi.advanceTimersByTimeAsync(29_000)
    expect(read.mock.calls.length).toBeGreaterThan(1)
    expect(read.mock.calls.length).toBeLessThanOrEqual(4)
    const before = read.mock.calls.length
    revision.mockResolvedValue({ thread: { id: 'chat', cwd: '/work', updatedAt: 43 } })
    read.mockResolvedValue({ ...page, revision: 43 })
    await vi.advanceTimersByTimeAsync(2600)
    expect(read).toHaveBeenCalledTimes(before + 1)
  })

  it('limits expensive active reads, never overlaps them and honors workspace revocation', async () => {
    const { read, revision, observers } = await fixture()
    revision.mockResolvedValue({ thread: { id: 'chat', cwd: '/work', updatedAt: 42, status: { type: 'active' } } })
    let finish!: (h: GoCodexHistory) => void
    read.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    await vi.advanceTimersByTimeAsync(5000)
    expect(read).toHaveBeenCalledTimes(2)
    finish(history('first', 'new'))
    await vi.advanceTimersByTimeAsync(4000)
    expect(read).toHaveBeenCalledTimes(2)
    revision.mockRejectedValueOnce(Object.assign(new Error('revoked'), { code: 'CODEX_THREAD_NOT_ALLOWED' }))
    await vi.advanceTimersByTimeAsync(3000)
    expect(observers.has(key)).toBe(false)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('waits for the entire first snapshot without preventing reattach or other owner feeds', async () => {
    const { read, revision, feeds, feed, observers, owner, controller } = await fixture(history('first'), true, true)
    expect(feeds.ownerWatched(feed)).toBe(true)
    expect(feeds.drained(feed)).toBe(false)
    expect(feeds.drained(feed, { reattach: true })).toBe(true)
    expect(feeds.drained(feed + '-other')).toBe(true)
    await vi.advanceTimersByTimeAsync(25_000)
    expect(read).toHaveBeenCalledTimes(1)
    expect(revision).not.toHaveBeenCalled()
    expect((await observers.attach(key)).feed).toBe(feed)
    expect(read).toHaveBeenCalledTimes(2)
    const next = owner.next()
    expect(feeds.drained(feed)).toBe(true)
    read.mockResolvedValue(history('first', 'after'))
    await vi.advanceTimersByTimeAsync(1600)
    const update = (await next).value
    const events = update.events.length ? update.events : (await owner.next()).value.events
    expect(events).toMatchObject([{ blocks: [{ type: 'text', text: 'after' }] }, { type: 'turn.end' }])
    controller.abort()
    expect(feeds.ownerWatched(feed)).toBe(false)
  })

  it('does not publish an in-flight private refresh after its last owner disconnects', async () => {
    const { read, feeds, feed, controller } = await fixture()
    let finish!: (h: GoCodexHistory) => void
    read.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    await vi.advanceTimersByTimeAsync(1600)
    expect(read).toHaveBeenCalledTimes(2)
    controller.abort()
    finish(history('first', 'late'))
    await vi.advanceTimersByTimeAsync(100)
    const check = new AbortController()
    try {
      const snapshot = await feeds.ownerEvents(feed, check.signal).next()
      expect(snapshot.value.events).toHaveLength(3)
      expect(snapshot.value.events[1]).toMatchObject({ blocks: [{ text: 'first' }] })
    } finally { check.abort() }
  })

  it('does not accelerate a standard Hive feed or poll read-only home history', async () => {
    const normal = await fixture(history('first'), false)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(normal.revision).toHaveBeenCalled()
    expect(normal.read).toHaveBeenCalledTimes(1)
    normal.controller.abort()
    const home = await fixture({ ...history('past'), historyOnly: true, cwd: '~' })
    await vi.advanceTimersByTimeAsync(40_000)
    expect(home.read).toHaveBeenCalledTimes(1)
    expect(home.revision).not.toHaveBeenCalled()
  })
})
