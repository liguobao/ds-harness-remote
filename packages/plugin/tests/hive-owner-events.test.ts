import { describe, expect, it } from 'vitest'
import { HiveFeeds } from '../src/hive/feed.js'

function fixture() {
  const feeds = new HiveFeeds()
  const name = feeds.id + '/s/codex/example'
  const create = () => {
    const controller = new AbortController()
    const stream = feeds.ownerEvents(name, controller.signal)
    return { stream, abort: () => controller.abort() }
  }
  return { feeds, name, create }
}

const state = { type: 'host.state', status: 'idle', activeTurn: null }
const prompt = { type: 'user.message', seq: 1, text: 'question' }
const answer = (seq: number) => ({ type: 'assistant.message', seq, text: 'x'.repeat(30 * 1024) })

describe('private owner session watches', () => {
  it('delivers one complete bounded attachment, then ordered batches without node ACKs', async () => {
    const { feeds, name, create } = fixture()
    feeds.replace(name, [prompt, answer(2), answer(3)], state)
    const { stream } = create()
    expect((await stream.next()).value).toEqual({
      events: [prompt, answer(2), answer(3)], state, reset: false, closed: false,
    })
    expect(feeds.watched(name)).toBe(true)
    expect(feeds.drained(name)).toBe(false)
    expect(feeds.drained(name, { reattach: true })).toBe(true)
    const pending = stream.next()
    expect(feeds.drained(name)).toBe(true)
    feeds.append(name, answer(4))
    feeds.append(name, answer(5))
    expect((await pending).value).toMatchObject({ events: [answer(4)], state })
    const running = { ...state, status: 'running', activeTurn: { turnToken: 1 } }
    feeds.append(name, running, 'state')
    expect((await stream.next()).value).toMatchObject({ events: [answer(5)], state: running })
    feeds.append(name, { type: 'host.private' })
    feeds.append(name, { type: 'host.closed' })
    expect((await stream.next()).value).toMatchObject({ events: [], closed: true })
    expect(feeds.watched(name)).toBe(false)
    expect((await stream.next()).done).toBe(true)
  })

  it('coalesces keyed state changes without treating skipped positions as evictions', async () => {
    const { feeds, name, create } = fixture()
    feeds.replace(name, [], state)
    const { stream } = create()
    await stream.next()
    feeds.append(name, { ...state, status: 'running' }, 'state')
    feeds.append(name, state, 'state')
    expect((await stream.next()).value).toEqual({ events: [], state, reset: false, closed: false })
    await stream.return(undefined)
    expect(feeds.watched(name)).toBe(false)
  })

  it('signals a reset on a new epoch and never replays the replacement as a delta', async () => {
    const { feeds, name, create } = fixture()
    feeds.replace(name, [prompt], state)
    const { stream } = create()
    await stream.next()
    const pending = stream.next()
    const corrected = { ...prompt, text: 'corrected' }
    feeds.replace(name, [corrected], state)
    expect((await pending).value).toEqual({ events: [], reset: true, closed: false })
    expect(feeds.watched(name)).toBe(false)
    expect((await stream.next()).done).toBe(true)
    const next = create()
    expect((await next.stream.next()).value).toMatchObject({ events: [corrected], reset: false })
    next.abort()
  })

  it('reports real retention loss and keeps the fresh snapshot bounded', async () => {
    const { feeds, name, create } = fixture()
    feeds.replace(name, [prompt], state)
    const { stream } = create()
    await stream.next()
    for (let seq = 1; seq <= 1026; seq++) feeds.append(name, { ...prompt, seq })
    expect((await stream.next()).value).toEqual({ events: [], reset: true, closed: false })
    const next = create()
    const first = (await next.stream.next()).value
    expect(first.events).toHaveLength(1024)
    expect(first.events[0].seq).toBe(3)
    next.abort()
  })

  it('closes missing and removed feeds and releases a waiting or suspended reader on abort', async () => {
    const { feeds, name, create } = fixture()
    const closed = { events: [], reset: false, closed: true }
    expect((await create().stream.next()).value).toEqual(closed)
    feeds.replace(name, [prompt], state)
    const a = create(), b = create(), c = create()
    await Promise.all([a.stream.next(), b.stream.next(), c.stream.next()])
    const waiting = a.stream.next()
    a.abort()
    expect((await waiting).done).toBe(true)
    b.abort()
    expect(feeds.watched(name)).toBe(true)
    const pending = c.stream.next()
    feeds.remove(name)
    expect((await pending).value).toEqual(closed)
    expect(feeds.watched(name)).toBe(false)
    expect((await b.stream.next()).done).toBe(true)
    const absent = create()
    absent.abort()
    expect((await absent.stream.next()).done).toBe(true)
  })

  it('bounds concurrent owners and rejects feeds outside this session namespace', async () => {
    const { feeds, name, create } = fixture()
    for (const foreign of [feeds.id + '/hive', 'someone/s/codex/example']) {
      await expect(feeds.ownerEvents(foreign, new AbortController().signal).next()).rejects.toThrow('invalid-owner-feed')
    }
    feeds.replace(name, [prompt], state)
    const readers = Array.from({ length: 8 }, create)
    await Promise.all(readers.map(({ stream }) => stream.next()))
    await expect(create().stream.next()).rejects.toThrow('owner-limit')
    readers[0]!.abort()
    const fresh = create()
    expect((await fresh.stream.next()).value.events).toEqual([prompt])
    fresh.abort()
    readers.forEach(reader => reader.abort())
    expect(feeds.watched(name)).toBe(false)
  })

  it('does not change the direct node or grant a neighbour access to owner data', async () => {
    const { feeds, name, create } = fixture()
    feeds.replace(name, [prompt], state)
    const { stream, abort } = create()
    await stream.next()
    expect(feeds.directRole('phone')).toBe('first')
    const direct = new AbortController()
    feeds.watch('phone', direct.signal)
    direct.abort()
    expect(feeds.directRole('phone')).toBe('direct')
    expect(feeds.directRole('other')).toBe('other')
    const other = new AbortController()
    const neighbour = feeds.watch('other', other.signal)[Symbol.asyncIterator]()
    await neighbour.next()
    await neighbour.next()
    feeds.receive('other', [['open', 1, name, {}]])
    expect((await neighbour.next()).value).toEqual({ frames: [['data', 1, null]] })
    other.abort()
    const restricted = new AbortController()
    feeds.watch('phone', restricted.signal, { hiveOnly: true })
    expect(feeds.directRole('phone')).toBe('restricted')
    expect(feeds.directRole('other')).toBe('restricted')
    restricted.abort()
    abort()
    expect(feeds.watched(name)).toBe(false)
  })
})
