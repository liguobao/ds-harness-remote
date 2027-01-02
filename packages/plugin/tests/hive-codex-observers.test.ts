import { afterEach, describe, expect, it, vi } from 'vitest'
import { HiveHost } from '../src/hive/host.js'
import { CodexSubmissions } from '../src/hive/codex-submissions.js'
import { goCodexThreadHistory, type GoCodexHistory } from '../src/hive/history.js'

const wrap = (request: unknown) => ({ args: { request } })
const attach = { op: 'attach', key: 'codex/chat', feed: true }
const submit = { op: 'submit', key: 'codex/chat', input: { clientMessageId: 'once', text: 'hello' } }
const history = (...messages: string[]): GoCodexHistory => ({
  events: messages.map((text, i) => ({ type: 'user.message', text, seq: i + 1, time: i, id: String(i) })),
  turn: 1, cwd: '/project', seq: messages.length, hasEarlier: false,
})
type Batch = [string, number, [number, Record<string, unknown>][], { epoch?: string; head: number }]
const dispose: (() => void)[] = []
afterEach(() => {
  for (const close of dispose.splice(0)) close()
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

function fixture(ledger = new CodexSubmissions(), device = 'phone') {
  const mock = {
    readHiveHistory: vi.fn(async () => history('first')),
    call: vi.fn(async (input: unknown): Promise<unknown> => {
      const { method } = input as { method: string }
      if (method === 'thread/read' || method === 'thread/resume') {
        return { thread: { id: 'chat', cwd: '/project', updatedAt: 2 } }
      }
      if (method === 'turn/start') return { turn: { id: 'turn' } }
      throw new Error('unexpected call')
    }),
    openStream: vi.fn(), closeStream: vi.fn(), respond: vi.fn(),
  }
  const host = new HiveHost(mock, () => true, undefined, undefined, undefined, undefined, ledger, device, true)
  const send = (r: unknown) => host.call(wrap(r))
  const controller = new AbortController()
  dispose.push(() => { controller.abort(); host.close() })
  const stream = host.watch(wrap({ node: 'phone' }), controller.signal)[Symbol.asyncIterator]()
  const frames = (...rows: unknown[]) => send({ op: 'frames', node: 'phone', frames: rows })
  const next = async () => ((await stream.next()).value as { frames: Batch[] }).frames[0]!
  const start = async () => {
    await stream.next()
    await stream.next()
    const view = (await send(attach)).result as { feed: string }
    expect(view.feed).toBeTruthy()
    await frames(['open', 1, view.feed, {}])
    const first = await next()
    return { view, first, epoch: first[3].epoch! }
  }
  return { mock, send, host, stream, frames, next, start }
}

describe('stock Go conversation follow', () => {
  it.each(['completed', 'cancelled'])('pushes only late desktop replies before a stable %s marker and keeps canonical order', async kind => {
    vi.useFakeTimers()
    const { start, mock, frames, next, send } = fixture()
    const snapshot = (answers: string[], revision: number) => ({
      ...history('question'), seq: answers.length + 2, revision,
      events: [
        ...history('question').events,
        ...answers.map((text, i) => ({ type: 'assistant.message', turn: 1, seq: i + 2, time: 1,
          attemptId: String(i), canonical: true, blocks: [{ type: 'text', text }] })),
        { type: 'turn.end', turn: 1, seq: answers.length + 2, time: 1, reason: { kind } },
      ],
    })
    mock.readHiveHistory.mockResolvedValue(snapshot(['one'], 1))
    const { epoch, first, view } = await start()
    await frames(['ack', 1, epoch, first[3].head])
    for (const [i, messages] of [['one', 'two'], ['one', 'two', 'three', 'four']].entries()) {
      mock.readHiveHistory.mockResolvedValue(snapshot(messages, 2 + i))
      mock.call.mockResolvedValueOnce({ thread: { id: 'chat', cwd: '/project', updatedAt: 2 + i } })
      await vi.advanceTimersByTimeAsync(1550)
      const delta = await next()
      expect(delta[3].epoch).toBeUndefined()
      const added = delta[2].map(([, row]) => row).filter(e => e.type !== 'host.state')
      expect(added.map(e => e.type)).toEqual(i ? ['assistant.message', 'assistant.message', 'turn.end'] : ['assistant.message', 'turn.end'])
      expect(added.map(e => e.seq)).toEqual(i ? [4, 5, 6] : [3, 4])
      expect(added.slice(0, -1).map(e => e.attemptId)).toEqual(i ? ['2', '3'] : ['1'])
      await frames(['ack', 1, epoch, delta[3].head])
    }
    await frames(['close', 1])
    await send(attach)
    await frames(['open', 1, view.feed, {}])
    const full = await next()
    expect(full[2].filter(([, e]) => e.type === 'turn.end')).toHaveLength(1)
    expect(full[2].at(-2)?.[1].type).toBe('turn.end')
    expect(full[2].filter(([, e]) => e.type === 'assistant.message')).toHaveLength(4)
    await frames(['ack', 1, full[3].epoch, full[3].head])
    mock.readHiveHistory.mockResolvedValue(snapshot(['edited', 'two', 'three', 'four', 'five'], 4))
    mock.call.mockResolvedValueOnce({ thread: { id: 'chat', cwd: '/project', updatedAt: 4 } })
    await vi.advanceTimersByTimeAsync(1600)
    const correction = await next()
    expect(correction[3].epoch).toBeTruthy()
    expect(correction[2][1]?.[1]).toMatchObject({ blocks: [{ text: 'edited' }] })
  })

  it('replaces a stale phone transcript, streams just the suffix and pauses after the reader leaves', async () => {
    vi.useFakeTimers()
    const { start, mock, frames, next } = fixture()
    const { first, epoch } = await start()
    expect(first[2][0]?.[1]).toMatchObject({ text: 'first' })
    await frames(['ack', 1, epoch, first[3].head])
    mock.readHiveHistory.mockResolvedValue(history('first', 'second'))
    await vi.advanceTimersByTimeAsync(1600)
    const delta = await next()
    expect(delta[3].epoch).toBeUndefined()
    expect(delta[2].map(([, row]) => row.text).filter(Boolean)).toEqual(['second'])
    await frames(['close', 1])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mock.readHiveHistory).toHaveBeenCalledTimes(2)
    expect(mock.openStream).not.toHaveBeenCalled()
    expect(mock.call.mock.calls.map(([c]) => (c as {method: string}).method)).toEqual(['thread/read'])
  })

  it('refreshes corrections at the same feed head, rejects stale ACKs and ends a stuck watch', async () => {
    vi.useFakeTimers()
    const { start, frames, mock, send, next, stream } = fixture()
    const { first, epoch, view } = await start()
    mock.readHiveHistory.mockResolvedValue(history('corrected'))
    expect(await send(attach)).toMatchObject({ result: { feed: view.feed } })
    const reset = await next()
    expect(reset[3].epoch).not.toBe(epoch)
    expect(reset[2][0]?.[1]).toMatchObject({ text: 'corrected' })
    await frames(['ack', 1, epoch, first[3].head])
    const ended = stream.next()
    await vi.advanceTimersByTimeAsync(46_000)
    expect((await ended).done).toBe(true)
  })

  it('removes the follow on a revoked workspace without disclosing new text', async () => {
    vi.useFakeTimers()
    const { start, mock, frames, next } = fixture()
    const { epoch, first } = await start()
    await frames(['ack', 1, epoch, first[3].head])
    mock.call.mockRejectedValueOnce(Object.assign(new Error('revoked'), { code: 'CODEX_THREAD_NOT_ALLOWED' }))
    await vi.advanceTimersByTimeAsync(2000)
    expect(await next()).toEqual(['data', 1, null])
    expect(mock.readHiveHistory).toHaveBeenCalledTimes(1)
  })

  it('does not attach a late read to a disconnected peer', async () => {
    const { mock, host, send } = fixture()
    let complete!: (value: GoCodexHistory) => void
    mock.readHiveHistory.mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
    const attempt = send(attach)
    host.close()
    complete(history('late'))
    expect((await attempt).ok).toBe(false)
    expect(mock.call).not.toHaveBeenCalled()
  })

  it('does not resume, change permissions or interrupt when observing desktop and read-only chats', async () => {
    vi.stubEnv('DSH_REMOTE_CODEX_ARCHIVED_PREVIEWS', '1')
    const { send, mock } = fixture()
    mock.readHiveHistory.mockResolvedValueOnce({ ...history('desktop'), activeTurnId: 'elsewhere' })
      .mockResolvedValueOnce({ ...history('home'), historyOnly: true, cwd: '~' })
    for (const key of ['codex/chat', 'codex/home', 'codex/archived:old']) {
      expect((await send({ ...attach, key })).ok).toBe(true)
      expect((await send({ op: 'mode', key, mode: 'full-access' })).ok).toBe(false)
      expect(await send({ op: 'cancel', key })).toMatchObject({ result: { outcome: 'unknown' } })
      expect(await send({ ...submit, key })).toMatchObject({ result: { accepted: false } })
    }
    expect(mock.call).not.toHaveBeenCalled()
    expect(mock.openStream).not.toHaveBeenCalled()
  })

  it('promotes on explicit submit only and keeps the original reader for deltas and receipts', async () => {
    const { send, mock, start, frames, next, host } = fixture()
    const { epoch, first, view } = await start()
    await frames(['ack', 1, epoch, first[3].head])
    expect(mock.call).not.toHaveBeenCalled()
    await Promise.all([send(submit), send(submit)]).then(replies => {
      for (const reply of replies) expect(reply).toMatchObject({ result: { accepted: true } })
    })
    expect(mock.call).toHaveBeenCalledTimes(2)
    expect(await send(submit)).toMatchObject({ result: { accepted: false } })
    expect(mock.openStream).toHaveBeenCalledTimes(1)
    expect(await send(attach)).toMatchObject({ result: { feed: view.feed } })
    const ack = await next()
    expect(ack[2].map(([, row]) => row.id)).toContain('once')
    await frames(['ack', 1, epoch, ack[3].head])
    const { streamId } = mock.openStream.mock.calls[0]![0]
    host.consume({ streamId, frame: { method: 'item/agentMessage/delta', params: { turnId: 'turn', itemId: 'response', delta: 'part' } } })
    const delta = await next()
    expect(delta[2].map(([, row]) => row.type)).toContain('assistant.delta')
  })

  it('recovers the phone prompt ID after an accepted submit whose feed echo was lost', async () => {
    vi.useFakeTimers()
    const ledger = new CodexSubmissions()
    const phone = fixture(ledger)
    await phone.start()
    expect(await phone.send(submit)).toMatchObject({ result: { accepted: true } })
    phone.host.close() // Receipt delivered, but no user.message reached the phone.

    const prompt = (id: string) => ({ type: 'userMessage', id, content: [{ type: 'text', text: 'hello' }] })
    const thread = { id: 'chat', cwd: '/project', turns: [
      { id: 'previous', items: [prompt('earlier')] },
      { id: 'turn', items: [prompt('native'), prompt('steered')] },
    ] }
    const persisted = goCodexThreadHistory(thread, thread.id)
    const again = fixture(ledger)
    again.mock.readHiveHistory.mockResolvedValue(persisted)
    const { first, view } = await again.start()
    const prompts = first[2].map(([, event]) => event).filter(event => event.type === 'user.message')
    expect(prompts.map(event => [event.id, event.anchor])).toEqual([
      ['earlier', 'earlier'], ['once', 'once'], ['steered', 'steered'],
    ])
    expect(await again.send(attach)).toMatchObject({ result: { feed: view.feed } })
    expect(await again.send(submit)).toMatchObject({ result: { accepted: false } })
    expect(again.mock.call).not.toHaveBeenCalled()

    const preview = async (client: ReturnType<typeof fixture>, sessionId = 'chat') => {
      const reply = await client.send({ op: 'preview', backend: 'codex', sessionId })
      const { events } = reply.result as GoCodexHistory
      return events.filter(event => event.type === 'user.message').map(event => event.id)
    }
    expect(await preview(again)).toEqual(['earlier', 'once', 'steered'])
    // The shared native projection, other devices, and other conversations
    // must never inherit a phone-specific ID, even for identical prompts.
    expect(persisted.events.filter(e => e.type === 'user.message').map(e => e.id)).toEqual(['earlier', 'native', 'steered'])
    const other = fixture(ledger, 'another-phone')
    other.mock.readHiveHistory.mockResolvedValue(persisted)
    expect(await preview(other)).toEqual(['earlier', 'native', 'steered'])
    again.mock.readHiveHistory.mockResolvedValueOnce(goCodexThreadHistory({ ...thread, id: 'other' }, 'other'))
    expect(await preview(again, 'other')).toEqual(['earlier', 'native', 'steered'])
    again.mock.readHiveHistory.mockResolvedValueOnce(goCodexThreadHistory(thread, 'chat', undefined, 1))
    expect(await preview(again)).toEqual(['steered'])
    vi.setSystemTime(Date.now() + 31 * 60_000)
    expect(await preview(again)).toEqual(['earlier', 'native', 'steered'])
  })

  it('releases both submission guards on a pre-dispatch refusal without creating a phantom user message', async () => {
    const { send, mock, host } = fixture()
    await send(attach)
    const startHiveTurn = vi.fn(async (_params: unknown, dispatch: () => void) => {
      dispatch()
      return { turn: { id: 'turn' } }
    })
    Object.assign(mock, { startHiveTurn })
    let concurrent: unknown
    startHiveTurn.mockImplementationOnce(async () => {
      const { streamId } = mock.openStream.mock.calls[0]![0]
      host.consume({ streamId, frame: { method: 'thread/settings/updated',
        params: { approvalPolicy: 'on-request', sandbox: 'workspace-write' } } })
      concurrent = await send({ ...submit, input: { ...submit.input, clientMessageId: 'other' } })
      throw Object.assign(new Error('refused'), { code: 'CODEX_THREAD_BUSY' })
    })
    expect(await send(submit)).toMatchObject({ ok: false, error: { code: 'failed' } })
    expect(concurrent).toMatchObject({ result: { accepted: false, reason: 'busy' } })
    const idle = host.pairedWatch(wrap({ key: submit.key }), new AbortController().signal)[Symbol.asyncIterator]()
    expect((await idle.next()).value).toMatchObject({ status: 'idle', activeTurn: null, capabilities: { modes: { current: 'auto' } } })
    await idle.return?.()
    expect(await send(submit)).toMatchObject({ ok: true, result: { accepted: true } })
    const reader = host.pairedWatch(wrap({ key: submit.key }), new AbortController().signal)[Symbol.asyncIterator]()
    const page = (await reader.next()).value as { events: { type: string; id?: string }[] }
    expect(page.events.filter(e => e.type === 'user.message' && e.id === 'once')).toHaveLength(1)
    expect(startHiveTurn).toHaveBeenCalledTimes(2)
  })

  it('keeps a desktop turn that starts during Go authorization and refuses the competing prompt', async () => {
    const { send, mock, host } = fixture()
    await send(attach)
    const sent = vi.fn()
    const begin = vi.fn(async (_params: unknown, dispatch: () => void) => {
      dispatch()
      sent()
      return { turn: { id: 'phone' } }
    })
    Object.assign(mock, { startHiveTurn: begin })
    begin.mockImplementationOnce(async (_params, dispatch) => {
      const { streamId } = mock.openStream.mock.calls[0]![0]
      host.consume({ streamId, frame: { method: 'turn/started', params: { turn: { id: 'desktop' } } } })
      dispatch()
      sent()
      return { turn: { id: 'phone' } }
    })
    expect(await send(submit)).toMatchObject({ ok: false, error: { code: 'failed' } })
    expect(sent).not.toHaveBeenCalled()
    expect(await send({ op: 'cancel', key: submit.key })).toMatchObject({
      result: { outcome: 'unknown', error: { code: 'read-only' } },
    })
    expect(mock.call.mock.calls.some(([call]) => (call as { method: string }).method === 'turn/interrupt')).toBe(false)
    const reader = host.pairedWatch(wrap({ key: submit.key }), new AbortController().signal)[Symbol.asyncIterator]()
    const page = (await reader.next()).value as { events: { type: string; id?: string }[] }
    expect(page).toMatchObject({ status: 'running' })
    expect(page.events.filter(e => e.type === 'turn.start')).toHaveLength(1)
    expect(page.events.some(e => e.id === 'once')).toBe(false)
    expect(await send(submit)).toMatchObject({ result: { accepted: false, reason: 'busy' } })
    const { streamId } = mock.openStream.mock.calls[0]![0]
    host.consume({ streamId, frame: { method: 'turn/completed', params: { turn: { id: 'desktop', status: 'completed' } } } })
    expect(await send(submit)).toMatchObject({ result: { accepted: true } })
    expect(sent).toHaveBeenCalledOnce()
  })

  it('keeps an in-flight receipt unknown after the connection becomes Hive-only', async () => {
    const ledger = new CodexSubmissions()
    const { send, mock, host, stream } = fixture(ledger)
    await stream.next()
    await stream.return?.()
    await send(attach)
    const restricted = vi.fn()
    Object.assign(mock, { startHiveTurn: async (_params: unknown, dispatch: () => void) => {
      dispatch()
      host.watch(wrap({ node: 'phone', hiveOnly: true }), new AbortController().signal)
      restricted()
      throw new Error('offline')
    } })
    expect(await send(submit)).toMatchObject({ ok: false, error: { code: 'submission-unknown' } })
    expect(restricted).toHaveBeenCalledOnce()
    const next = fixture(ledger)
    await next.send(attach)
    expect(await next.send(submit)).toMatchObject({ ok: false, error: { code: 'submission-unknown' } })
    expect(next.mock.call).not.toHaveBeenCalled()
  })


  it('holds an unresolved thread until the native end, even with a new ID and after reconnect', async () => {
    vi.useFakeTimers()
    const ledger = new CodexSubmissions()
    const { mock, send, host } = fixture(ledger)
    await send(attach)
    const start = vi.fn(async (_params, dispatch) => {
      dispatch()
      throw Object.assign(new Error('timeout'), { code: 'CODEX_REQUEST_TIMEOUT' })
    })
    Object.assign(mock, { startHiveTurn: start })
    const retry = { ...submit, input: { ...submit.input, clientMessageId: 'new' } }
    const unknown = { ok: false, error: { code: 'submission-unknown' } }
    const busy = { result: { accepted: false, reason: 'busy' } }
    expect(await send(submit)).toMatchObject(unknown)
    expect(await send(attach)).toMatchObject({ result: { status: 'running' } })
    expect(await send(submit)).toMatchObject(unknown)
    expect(await send(retry)).toMatchObject(busy)
    expect(start).toHaveBeenCalledOnce()
    vi.setSystemTime(Date.now() + 31 * 60_000)
    const next = fixture(ledger)
    await next.send(attach)
    expect(await next.send(submit)).toMatchObject(unknown)
    expect(await next.send(retry)).toMatchObject(busy)
    expect(next.mock.call).not.toHaveBeenCalled()
    const { streamId } = mock.openStream.mock.calls[0]![0]
    host.consume({ streamId, frame: { method: 'turn/started', params: { turn: { id: 'late' } } } })
    const end = (id: string) => host.consume({ streamId, frame: {
      method: 'turn/completed', params: { turn: { id, status: 'completed' } },
    } })
    end('unrelated')
    expect(await next.send(retry)).toMatchObject(busy)
    end('late')
    expect(await send(attach)).toMatchObject({ result: { status: 'idle' } })
    expect(await next.send(submit)).toMatchObject(unknown)
    expect(await next.send(retry)).toMatchObject({ result: { accepted: true } })
  })

  it('requires a new terminal history boundary when the original connection is gone', async () => {
    const ledger = new CodexSubmissions()
    const { mock, send, host } = fixture(ledger)
    const page = (...ids: string[]) => goCodexThreadHistory({ id: 'chat', cwd: '/project',
      turns: ids.map(id => ({ id, status: 'completed', items: [] })) }, 'chat')
    mock.readHiveHistory.mockResolvedValue(page('before'))
    await send(attach)
    mock.call.mockResolvedValueOnce({ thread: { id: 'chat', cwd: '/project' } }).mockRejectedValueOnce(new Error('offline'))
    expect(await send(submit)).toMatchObject({ error: { code: 'submission-unknown' } })
    host.close()
    const next = fixture(ledger)
    const retry = { ...submit, input: { ...submit.input, clientMessageId: 'next' } }
    for (const stale of [page('before'), page('older'), { ...page('before', 'new'), activeTurnId: 'new' }]) {
      next.mock.readHiveHistory.mockResolvedValue(stale)
      await next.send(attach)
      expect(await next.send(retry)).toMatchObject({ result: { accepted: false } })
    }
    expect(next.mock.call).not.toHaveBeenCalled()
    next.mock.readHiveHistory.mockResolvedValue(page('before', 'new'))
    await next.send(attach)
    expect(await next.send(retry)).toMatchObject({ result: { accepted: true } })
  })

  it('allows explicit retry after a definite upstream busy rejection', async () => {
    const { mock, send } = fixture()
    await send(attach)
    mock.call.mockResolvedValueOnce({ thread: { id: 'chat', cwd: '/project' } })
      .mockRejectedValueOnce(Object.assign(new Error('rejected'), { code: 'CODEX_THREAD_BUSY' }))
    expect(await send(submit)).toMatchObject({ error: { code: 'failed' } })
    expect(await send(attach)).toMatchObject({ result: { status: 'idle' } })
    expect(await send(submit)).toMatchObject({ result: { accepted: true } })
  })

  it.each(['cwd', 'active', 'revoked', 'stream'])('releases only the failed promotion on %s and permits reattach', async why => {
    const { mock, send, host } = fixture()
    const original = await send(attach)
    const release = vi.fn(async () => {})
    const result = { thread: { id: 'chat', cwd: why === 'cwd' ? '/elsewhere' : '/project',
      status: { type: why === 'active' ? 'active' : 'idle' } } }
    Object.assign(mock, { resumeHiveThread: async () => {
      if (why === 'revoked') await send({ op: 'close', key: submit.key })
      return { result, release }
    } })
    if (why === 'stream') mock.openStream.mockRejectedValueOnce(new Error('stream'))
    expect(await send(submit)).toMatchObject({ ok: false })
    expect(release).toHaveBeenCalledOnce()
    expect(mock.call).not.toHaveBeenCalled()
    if (why !== 'stream') expect(mock.openStream).not.toHaveBeenCalled()
    const fresh = await send(attach)
    expect(fresh.ok).toBe(true)
    if (why !== 'revoked') expect(fresh.result).toEqual(original.result)
    const keep = vi.fn(async () => {})
    Object.assign(mock, { resumeHiveThread: async () => ({
      result: { thread: { id: 'chat', cwd: '/project' } }, release: keep,
    }) })
    expect(await send(submit)).toMatchObject({ result: { accepted: true } })
    host.close()
    expect(keep).not.toHaveBeenCalled()
  })

  it('never retries unknown submissions across a reconnect, and scopes receipts by device', async () => {
    const ledger = new CodexSubmissions()
    const { mock, send } = fixture(ledger)
    await send(attach)
    mock.call.mockResolvedValueOnce({ thread: { id: 'chat', cwd: '/project' } }).mockRejectedValueOnce(new Error('offline'))
    expect(await send(submit)).toMatchObject({ ok: false, error: { code: 'submission-unknown' } })
    const next = fixture(ledger)
    await next.send(attach)
    expect(await next.send(submit)).toMatchObject({ ok: false, error: { code: 'submission-unknown' } })
    expect(next.mock.call).not.toHaveBeenCalled()
    const other = fixture(ledger, 'other')
    await other.send(attach)
    // Other devices see only thread contention, never this device's receipt.
    expect(await other.send(submit)).toMatchObject({ result: { accepted: false, reason: 'busy' } })
    expect(other.mock.call).not.toHaveBeenCalled()
  })
})
