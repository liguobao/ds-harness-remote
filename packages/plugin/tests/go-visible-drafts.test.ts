import { afterEach, describe, expect, it, vi } from 'vitest'
import { CodexDrafts, DraftDelivery } from '../src/codex/visible-drafts.js'
import { HiveHost } from '../src/hive/host.js'
import { goCodexThreadHistory, type GoCodexHistory } from '../src/hive/history.js'

const ids = { threadId: 'chat', turnId: 'cycle' }
const start = { ...ids, item: { id: 'answer', type: 'agentMessage', text: '' } }
const delta = (text: string) => ({ ...ids, itemId: 'answer', delta: text })
const method = 'item/agentMessage/delta'
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs() })

describe('live text on a separate authorized Go reader', () => {
  it('isolates readers, checks each access and never streams tools, control replies or withheld text', () => {
    const store = new CodexDrafts()
    const check = vi.fn()
    const reader = store.source('chat', 'cycle', check)
    store.accept('chat', method, delta('missing prefix'))
    store.accept('chat', 'item/started', { ...ids, item: { id: 'answer', type: 'reasoning' } })
    store.accept('chat', method, delta('private'))
    expect(reader.read()).toBeUndefined()
    store.accept('chat', 'item/started', start)
    for (const part of ['   ', '<hea', 'rtbeat>', 'private']) {
      store.accept('chat', method, delta(part))
      expect(reader.read()).toBeUndefined()
    }
    store.accept('chat', 'item/completed', start)
    store.accept('chat', 'item/started', { ...ids, item: { ...start.item, moderation: { moderated: true } } })
    store.accept('chat', method, delta('withheld'))
    expect(reader.read()).toBeUndefined()
    store.accept('chat', 'item/started', start)
    for (const patch of [{ threadId: 'other' }, { turnId: 'other' }, { itemId: 'other' }]) {
      store.accept('chat', method, { ...delta('private'), ...patch })
    }
    store.accept('chat', method, delta('ok'))
    expect(reader.read()).toEqual({ id: 'answer', text: 'ok' })
    expect(store.source('other', 'cycle', check).read()).toBeUndefined()
    expect(store.source('chat', 'other', check).read()).toBeUndefined()
    check.mockImplementationOnce(() => { throw new Error('closed') })
    expect(() => reader.read()).toThrow('closed')
    store.accept('chat', 'item/completed', start)
    store.accept('chat', method, delta('late'))
    expect(reader.read()).toBeUndefined()
  })

  it('coalesces live traffic and declines stale or oversized drafts', async () => {
    vi.useFakeTimers()
    const store = new CodexDrafts()
    const src = store.source('chat', 'cycle', vi.fn())
    const wake = vi.fn()
    const stop = src.listen(wake)
    store.accept('chat', 'item/started', start)
    for (let i = 0; i < 500; i++) store.accept('chat', method, delta('一'))
    await vi.advanceTimersByTimeAsync(41)
    expect(wake).toHaveBeenCalledTimes(1)
    expect(src.read()?.text).toHaveLength(500)
    store.accept('chat', method, delta('a'.repeat(128 * 1024)))
    expect(src.read()).toBeUndefined()
    store.accept('chat', 'item/started', start)
    store.accept('chat', method, delta('old'))
    stop()
    await vi.advanceTimersByTimeAsync(121000)
    expect(wake).toHaveBeenCalledTimes(1)
    expect(src.read()).toBeUndefined()
    store.clear()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not repeat a prefix, guess rewritten text, leak late chunks or leave an abandoned draft', () => {
    const d = new DraftDelivery()
    const p = { id: 'id', turn: 3, text: 'hello' }
    expect(d.project([], p)).toHaveLength(2)
    expect(d.project([], p)).toEqual([])
    expect(d.project([], { ...p, text: 'other' })).toEqual([])
    const done = { type: 'assistant.message', canonical: true, attemptId: 'id', turn: 3 }
    expect(d.project([done], p)).toEqual([done])
    expect(d.project([], p)).toEqual([])
    d.project([], { ...p, id: 'aborted' })
    const end = { type: 'turn.end', turn: 3 }
    expect(d.project([end])).toMatchObject([
      { type: 'assistant.attempt.end', attemptId: 'aborted', outcome: 'cancelled' }, end,
    ])
  })

  it('restores only the current draft on reattach, then commits it once without ever claiming a writer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.stubEnv('DSH_GO_OWNER_WATCH', '1')
    const drafts = new CodexDrafts()
    let completed = false
    const peer = {
      readHiveHistory: vi.fn(async (): Promise<GoCodexHistory> => {
        const history = goCodexThreadHistory({ id: 'chat', cwd: '/work', turns: [{
          id: 'cycle', status: completed ? 'completed' : 'inProgress',
          items: completed ? [{ ...start.item, text: '一二三四' }] : [],
        }] }, 'chat')
        if (!completed) history.draft = drafts.source('chat', 'cycle', vi.fn())
        return history
      }),
      call: vi.fn(async () => ({ thread: { id: 'chat', cwd: '/work' } })),
      openStream: vi.fn(), closeStream: vi.fn(), respond: vi.fn(),
    }
    const host = new HiveHost(peer, () => true, undefined, undefined, undefined, undefined, undefined, 'paired')
    const watch = (signal: AbortSignal) => host.pairedWatch({ args: { request: { key: 'codex/chat' } } }, signal)[Symbol.asyncIterator]()
    const a = new AbortController()
    const b = new AbortController()
    try {
      const first = watch(a.signal)
      expect((await first.next()).value).toMatchObject({ status: 'running', activeTurn: null })
      const pending = first.next()
      drafts.accept('chat', 'item/started', start)
      drafts.accept('chat', method, delta('一'))
      drafts.accept('chat', method, delta('二'))
      await vi.advanceTimersByTimeAsync(45)
      expect((await pending).value).toMatchObject({ events: [
        { type: 'assistant.attempt.start' }, { type: 'assistant.delta', delta: { text: '一二' } },
      ] })
      a.abort()
      await first.next()
      drafts.accept('chat', method, delta('三'))
      const second = watch(b.signal)
      expect((await second.next()).value).toMatchObject({ activeTurn: null, events: [
        { type: 'turn.start' }, { type: 'assistant.attempt.start' },
        { type: 'assistant.delta', delta: { text: '一二三' } }, { type: 'session.status', status: 'running' },
      ] })
      const suffix = second.next()
      drafts.accept('chat', method, delta('四'))
      await vi.advanceTimersByTimeAsync(45)
      expect((await suffix).value).toMatchObject({ events: [{ type: 'assistant.delta', delta: { text: '四' } }] })
      const end = second.next()
      completed = true
      drafts.accept('chat', 'item/completed', start)
      await vi.advanceTimersByTimeAsync(1550)
      expect((await end).value).toMatchObject({ activeTurn: null, events: [
        { type: 'assistant.message', attemptId: 'answer', canonical: true, blocks: [{ text: '一二三四' }] },
        { type: 'turn.end' },
      ] })
      expect(peer.openStream).not.toHaveBeenCalled()
      expect(peer.respond).not.toHaveBeenCalled()
    } finally {
      a.abort()
      b.abort()
      host.close()
      drafts.clear()
    }
  })
})
