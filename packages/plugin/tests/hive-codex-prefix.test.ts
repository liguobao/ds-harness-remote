import { afterEach, describe, expect, it, vi } from 'vitest'
import { CodexObservers } from '../src/hive/codex-observers.js'
import { HiveFeeds } from '../src/hive/feed.js'
import { goCodexThreadHistory, type GoCodexHistory } from '../src/hive/history.js'
import type { JsonRecord } from '../src/virtual-harness-core.js'

const key = 'codex/example'
const message = (seq: number, text = 'message-' + seq): JsonRecord => ({
  type: 'assistant.message', canonical: true, attemptId: 'a' + seq, turn: 1, seq, blocks: [{ type: 'text', text }],
})
const messages = (count: number) => Array.from({ length: count }, (_, i) => message(i + 1))
const end = (seq: number) => ({ type: 'turn.end', turn: 1, seq, time: 3, reason: { kind: 'completed' } })
const dispose: (() => void)[] = []
afterEach(() => {
  for (const close of dispose.splice(0)) close()
  vi.useRealTimers()
})

async function fixture(initial: JsonRecord[], window = 3, title?: string) {
  vi.useFakeTimers()
  const feeds = new HiveFeeds()
  let revision = 1
  const history = (all: JsonRecord[], count: number, name?: string) => ({
    ...(name ? { title: name } : {}),
    cwd: '/project', seq: all.length, turn: 1, revision, hasEarlier: all.length > count,
    earlierEvents: all.slice(0, -count), events: all.slice(-count),
  })
  const read = vi.fn(async (): Promise<GoCodexHistory> => history(initial, window, title))
  const observers = new CodexObservers(feeds, read, async () => ({
    thread: { id: 'example', cwd: '/project', updatedAt: revision },
  }))
  const controller = new AbortController()
  dispose.push(() => { controller.abort(); observers.close() })
  const view = await observers.attach(key)
  const owner = feeds.ownerEvents(view.feed, controller.signal)
  const first = (await owner.next()).value
  const update = async (all: JsonRecord[], count = window, name?: string) => {
    revision++
    read.mockResolvedValue(history(all, count, name))
    const delta = owner.next()
    await vi.advanceTimersByTimeAsync(1510)
    return (await delta).value
  }
  return { first, feeds, view, observers, read, update }
}

describe('private Codex history before the bounded feed', () => {
  it('carries title on attach and refreshes the owner state without replaying a renamed transcript', async () => {
    const { view, first, update, observers } = await fixture(messages(5), 3, '原始标题')
    expect(view.title).toBe('原始标题')
    expect(first.state.title).toBe(view.title)
    const rename = await update(messages(5), 3, '新标题')
    expect(rename).toMatchObject({ reset: false, events: [], state: { title: '新标题' } })
    expect((await observers.attach(key)).title).toBe('新标题')
    const cleared = await update(messages(5))
    expect(cleared.state).not.toHaveProperty('title')
    expect(await observers.attach(key)).not.toHaveProperty('title')
    expect(observers.earlier(key)).toEqual(messages(2))
  })

  it('keeps the entire prefix off the attachment, feed and state, then forgets it on drop', async () => {
    const all = messages(5000)
    all[0] = message(1, 'earlier-only')
    const { first, view, observers, feeds } = await fixture(all)
    expect(observers.earlier(key)).toHaveLength(4997)
    expect(observers.earlier(key)[0]).toEqual(all[0])
    expect(observers.earlier('codex/other')).toEqual([])
    expect(first.events).toEqual(all.slice(-3))
    expect(JSON.stringify([view, first])).not.toContain('earlier-only')
    const controller = new AbortController()
    const wire = feeds.watch('phone', controller.signal)[Symbol.asyncIterator]()
    await wire.next()
    await wire.next()
    feeds.receive('phone', [['open', 1, view.feed, {}]])
    const packet = JSON.stringify((await wire.next()).value)
    expect(packet).toContain('message-5000')
    expect(packet).not.toContain('earlier-only')
    controller.abort()
    observers.drop(key)
    expect(observers.earlier(key)).toEqual([])
  })

  it('only appends new records as the bounded tail moves by one, several or a whole window', async () => {
    const { update, observers } = await fixture(messages(3))
    for (const [from, to] of [[3, 4], [4, 6], [6, 9]]) {
      const batch = await update(messages(to))
      expect(batch).toMatchObject({ events: messages(to).slice(from), reset: false, closed: false })
      expect(observers.earlier(key)).toEqual(messages(to - 3))
    }
  })

  it('does not mistake omitted native tool sequences for a gap in the visible transcript', async () => {
    const { update } = await fixture([message(1), message(5), message(9)])
    const batch = await update([message(1), message(5), message(9), message(12)])
    expect(batch).toMatchObject({ events: [message(12)], reset: false })
  })

  it('retains a non-enumerable prefix across real 1000-event projections', async () => {
    vi.useFakeTimers()
    const feeds = new HiveFeeds()
    let count = 1000
    const read = async () => goCodexThreadHistory({
      id: 'example', name: 'Long thread', cwd: '/project', updatedAt: count,
      turns: [{ id: 't', status: 'running', startedAt: 1, items: Array.from({ length: count },
        (_, i) => ({ type: 'agentMessage', id: String(i), text: 'line-' + i })) }],
    }, 'example')
    const observers = new CodexObservers(feeds, read, async () => ({
      thread: { id: 'example', cwd: '/project', updatedAt: count },
    }))
    const controller = new AbortController()
    dispose.push(() => { controller.abort(); observers.close() })
    const { feed, title } = await observers.attach(key)
    expect(title).toBe('Long thread')
    const owner = feeds.ownerEvents(feed, controller.signal)
    expect((await owner.next()).value.events).toHaveLength(1000)
    expect(observers.earlier(key)).toHaveLength(1)
    count++
    const delta = owner.next()
    await vi.advanceTimersByTimeAsync(1510)
    expect((await delta).value).toMatchObject({ events: [{ seq: 1002, attemptId: '1000' }], reset: false })
    expect(observers.earlier(key)).toHaveLength(2)
  })

  it('handles a tail shrinking due to the byte limit while preserving a late answer and its end', async () => {
    const { update, observers } = await fixture([...messages(4), end(5)], 4)
    const batch = await update([...messages(5), end(6)], 3)
    expect(batch).toMatchObject({ events: [message(5), end(6)], reset: false })
    expect(observers.earlier(key)).toEqual(messages(3))
  })

  it.each([1, 3, 4])('resets when an existing item changes at position %i during a slide', async seq => {
    const { update, observers } = await fixture(messages(5))
    const corrected = messages(6)
    corrected[seq - 1] = message(seq, 'edited')
    expect(await update(corrected)).toMatchObject({ reset: true, events: [] })
    expect(observers.earlier(key)).toEqual(corrected.slice(0, 3))
  })

  it('requires a new snapshot if unseen events moved past the entire tail', async () => {
    const { update, observers } = await fixture(messages(5))
    expect(await update(messages(10))).toMatchObject({ reset: true, events: [] })
    expect(observers.earlier(key)).toEqual(messages(7))
  })

  it('clears private history after writer promotion or a failed reauthorization', async () => {
    const a = await fixture(messages(5))
    const claim = a.observers.claim(key)!
    claim.commit(await a.read())
    expect(a.observers.earlier(key)).toEqual([])
    const b = await fixture(messages(5))
    b.read.mockRejectedValueOnce(new Error('unauthorized'))
    await expect(b.observers.attach(key)).rejects.toThrow('unauthorized')
    expect(b.observers.earlier(key)).toEqual([])
  })
})
