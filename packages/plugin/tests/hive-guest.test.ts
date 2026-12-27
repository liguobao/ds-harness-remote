import { expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { GuestRooms, guestWorkspace } from '../src/hive/guest.js'
import { HiveFeeds } from '../src/hive/feed.js'
import { HiveHost } from '../src/hive/host.js'

const tick = () => new Promise<void>(resolve => setImmediate(resolve))
type Frame = unknown[]
type Row = Record<string, unknown>

async function host(workspace: string) {
  const turns: string[] = []
  let threads = 0
  const backend = {
    openStream: vi.fn(), closeStream: vi.fn(), respond: vi.fn(),
    call: vi.fn(async ({ method, params }) => {
      if (method === 'thread/start') {
        expect(params).toEqual({ cwd: workspace })
        return { thread: { id: 't' + ++threads, cwd: workspace } }
      }
      if (method === 'turn/start') {
        turns.push(params.input[0].text)
        return { turn: { id: 'turn' + turns.length } }
      }
      if (method === 'turn/interrupt') return {}
      throw new Error('unexpected call')
    }),
  }
  const hive = new HiveHost(backend, () => true, undefined, undefined, undefined, async () => [workspace])
  const abort = new AbortController()
  const stream = hive.watch({ args: { request: { node: 'phone', hiveOnly: true } } }, abort.signal)[Symbol.asyncIterator]()
  const { node } = (await stream.next()).value as { node: string }
  await stream.next()
  const call = (request: unknown) => hive.call({ args: { request } })
  const push = (frames: Frame[]) => call({ op: 'frames', node: 'phone', frames })
  const finish = (text: string) => {
    const streamId = backend.openStream.mock.calls.at(-1)![0].streamId
    const turnId = 'turn' + turns.length
    const frame = (method: string, params: unknown) => hive.consume({ streamId, frame: { method, params } })
    frame('item/completed', { turnId, item: { type: 'agentMessage', text } })
    return frame('turn/completed', { turn: { id: turnId, status: 'completed' } })
  }
  return { node, call, push, turns, stream, backend, finish, close: () => { abort.abort(); hive.close() } }
}

type Host = Awaited<ReturnType<typeof host>>

// Relay the same open/data/ack frames the phone carries, without granting
// either side direct access to the other's backend or private session feed.
async function pair(options: { edit?: (row: Row) => void } = {}) {
  const a = await host('/owner')
  const b = await host('/guest')
  const rows: Row[] = []
  const pump = async (from: Host, to: Host) => {
    for (;;) {
      const next = await from.stream.next()
      if (next.done) return
      const { frames } = JSON.parse(JSON.stringify(next.value)) as { frames: Frame[] }
      for (const [op, , entries] of frames) {
        if (from !== a || op !== 'data' || !entries) continue
        for (const [, row] of entries as [number, Row][]) {
          rows.push(row)
          options.edit?.(row)
        }
      }
      expect((await to.push(frames)).ok).toBe(true)
    }
  }
  const pumps = [pump(a, b), pump(b, a)]
  for (const device of [a, b]) await device.push([['node', 'phone', 1, [a.node, b.node], 'boot']])
  await tick()
  const guest = 'codex@' + b.node
  const result = await a.call({ op: 'room-open', agents: ['codex', guest], each: true,
    text: 'one', cwd: '/owner', folders: { [b.node]: '/unauthorized' } })
  expect(result.ok).toBe(true)
  const { room } = result.result as { room: string }
  await tick()
  const send = async (request: Row) => {
    expect((await a.call({ room, ...request })).ok).toBe(true)
    await tick()
  }
  return { a, b, rows, room, guest, send, close: async () => { a.close(); b.close(); await Promise.all(pumps) } }
}

it('runs a broadcast on both Hosts and routes mentions and final answers to the selected seat once', async () => {
  const { a, b, rows, send, close } = await pair()
  try {
    expect(a.turns).toEqual(['one'])
    expect(b.turns).toEqual(['one'])
    a.finish('local')
    b.finish('remote')
    await tick()
    expect(rows.filter(row => row.say === 'remote')).toMatchObject([{ by: 'codex-2', to: ['you'] }])
    await send({ op: 'room-say', text: 'two', to: 'codex-2' })
    expect(b.turns).toEqual(['one', 'two'])
    expect(a.turns).toEqual(['one'])
    b.finish('direct')
    await send({ op: 'room-say', text: 'three', to: 'codex' })
    expect(a.turns).toHaveLength(2)
    expect(b.turns).toHaveLength(2)
    expect(b.backend.openStream).toHaveBeenCalledTimes(1)
    expect((await b.call({ op: 'mode', key: 'codex/t1', mode: 'full-access' })).ok).toBe(false)
    expect((await b.call({ op: 'submit', key: 'codex/t1', input: { text: 'bypass', clientMessageId: 'x' } })).ok).toBe(false)
    // Re-open the feeds, including the original messages, after a link reset.
    await b.push([['node', 'phone', 2, [], 'boot'], ['node', 'phone', 3, [a.node], 'boot']])
    await tick()
    expect(b.turns).toHaveLength(2)
    await send({ op: 'room-say', text: 'four', to: 'codex-2' })
    expect(b.turns).toEqual(['one', 'two', 'four'])
  } finally { await close() }
})

it('rebinds to a fresh guest session and reports completion against the exact assignment', async () => {
  const { b, rows, send, close } = await pair()
  try {
    await send({ op: 'room-seat-rebind', seat: 'codex-2' })
    expect(b.backend.closeStream).toHaveBeenCalledTimes(1)
    await send({ op: 'room-add', title: 'task', to: 'codex-2' })
    expect(b.backend.openStream).toHaveBeenCalledTimes(2)
    expect(b.turns).toEqual(['one', 'task'])
    b.finish('done')
    await tick()
    const assigned = rows.find(row => (row.change as Row)?.who === 'codex-2')!
    expect(assigned).toBeDefined()
    expect(rows.find(row => row.on === assigned.id)).toMatchObject({
      by: 'codex-2', task: assigned.task, change: { state: 'done', result: 'done' },
    })
  } finally { await close() }
})

it('keeps open tasks across a temporary rebind without replaying the previous turn', async () => {
  const { b, guest, rows, send, close } = await pair()
  try {
    b.finish('first')
    await send({ op: 'room-add', title: 'pending' })
    const task = (rows.find(row => row.add)?.add as Row).id
    await send({ op: 'room-seat-rebind', seat: 'codex-2', agent: 'codex', cwd: '/owner' })
    await send({ op: 'room-seat-rebind', seat: 'codex-2', agent: guest })
    expect(b.turns).toEqual(['one'])
    await send({ op: 'room-assign', task, to: 'codex-2' })
    expect(b.turns).toEqual(['one', 'pending'])
    b.finish('done')
    await tick()
    expect(rows.filter(row => row.task === task && (row.change as Row)?.state === 'done')).toHaveLength(1)
  } finally { await close() }
})

it('follows another guest’s returned task revision but runs only an explicit owner assignment', async () => {
  const feeds = new HiveFeeds()
  const submit = vi.fn(async () => {})
  const guests = new GuestRooms(feeds, submit)
  guests.index('room', 'owner', true, false)
  const receive = (n: number, row: Row, host = 'owner', by = 'you') => guests.receive('room', 'owner',
    { id: n + '.' + host + '.r', at: [n, host], time: n, by, ...row })
  receive(1, { open: {} })
  receive(2, { seat: { id: 'first', node: 'other', agent: 'dsh' } })
  receive(3, { seat: { id: 'second', node: feeds.id, agent: 'codex' } })
  receive(4, { add: { id: 't', title: 'work' } })
  receive(5, { task: 't', on: '4.owner.r', change: { state: 'doing', who: 'first' } })
  receive(6, { task: 't', on: '5.owner.r', change: { state: 'doing', who: 'second' } }, 'other', 'first')
  receive(7, { task: 't', on: '5.owner.r', change: { state: 'open', who: null } }, 'other', 'first')
  await tick()
  expect(submit).not.toHaveBeenCalled()
  receive(8, { task: 't', on: '7.other.r', change: { state: 'doing', who: 'second' } })
  await tick()
  expect(submit).toHaveBeenCalledTimes(1)
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({ id: 'second' }), 'work')
  guests.close()
})

it('requires a matching room, owner, local seat and user message', async () => {
  await runScenarios([
    { name: 'absent membership', edit: (row: Row) => { if (row.room) row.nodes = [] } },
    { name: 'missing open', edit: (row: Row) => { delete row.open } },
    { name: 'missing seat', edit: (row: Row) => { delete row.seat } },
    { name: 'different owner', edit: (row: Row) => { if (row.say) row.at = [4, 'other'] } },
    { name: 'wrong record origin', edit: (row: Row) => { if (row.say) row.id = '4.other.x' } },
    { name: 'other recipient', edit: (row: Row) => { if (row.say) row.to = ['codex'] } },
    { name: 'opening marker', edit: (row: Row) => { if (row.say) row.start = true } },
    { name: 'task reply', edit: (row: Row) => { if (row.say) row.about = 'task' } },
    { name: 'relayed answer', edit: (row: Row) => { if (row.say) row.by = 'codex' } },
  ].map(options => ({ name: options.name, run: async () => {
    const { b, close } = await pair(options)
    try { expect(b.backend.call).not.toHaveBeenCalled() }
    finally { await close() }
  } })))
})

it('releases live guests and ignores late answers on stop, removal and deletion', async () => {
  await runScenarios(['room-stop', 'room-seat-remove', 'room-delete'].map(op => ({ name: op, run: async () => {
    const { b, send, close } = await pair()
    try {
      await send(op === 'room-seat-remove' ? { op, seat: 'codex-2' } : { op })
      expect(b.backend.closeStream).toHaveBeenCalledTimes(1)
      expect(b.finish('late')).toBe(false)
      if (op === 'room-stop') {
        await send({ op: 'room-say', to: 'codex-2', text: 'resume' })
        expect(b.turns).toEqual(['one', 'resume'])
      }
    } finally { await close() }
  } })))
})

it('runs a message from a room created by the directly connected node', async () => {
  const b = await host('/guest')
  const opened: unknown[] = []
  const pump = async () => {
    for (;;) {
      const next = await b.stream.next()
      if (next.done) return
      const { frames } = next.value as { frames: Frame[] }
      opened.push(...frames.filter(([op]) => op === 'open').map(([, , name]) => name))
    }
  }
  const pumped = pump()
  const push = async (frame: Frame) => {
    expect((await b.push([frame])).ok).toBe(true)
    await tick()
  }
  const row = (n: number, body: Row): [number, Row] => [n, { id: n + '.phone.r', at: [n, 'phone'], by: 'you', ...body }]
  try {
    // The connected node owns the room, so its node card only lists this Host.
    await push(['node', 'phone', 1, [b.node], 'boot'])
    expect(opened).toEqual(['phone/hive'])
    await push(['data', 1, [
      [1, { here: { id: 'phone', agents: [] } }],
      [2, { room: 'room', nodes: ['phone', b.node] }],
    ], { epoch: 'directory', floor: 0, head: 2 }])
    expect(opened).toEqual(['phone/hive', 'phone/t/room'])
    await push(['data', 2, [
      row(1, { open: {} }),
      row(2, { seat: { id: 'codex', node: b.node, agent: 'codex' } }),
      row(3, { say: 'hello', to: [] }),
    ], { epoch: 'log', floor: 0, head: 3 }])
    expect(b.turns).toEqual(['hello'])
  } finally { b.close(); await pumped }
})

it('asks a connected node without a Hive only once', async () => {
  const feeds = new HiveFeeds()
  const abort = new AbortController()
  const stream = feeds.watch('phone', abort.signal)[Symbol.asyncIterator]()
  await stream.next()
  await stream.next()
  const next = async () => ((await stream.next()).value as { frames: Frame[] }).frames
  try {
    feeds.receive('phone', [['node', 'phone', 1, [feeds.id], 'boot']])
    expect(await next()).toEqual([['open', 1, 'phone/hive', {}]])
    feeds.receive('phone', [['data', 1, null], ['node', 'phone', 2, [feeds.id, 'far'], 'boot']])
    expect(await next()).toEqual([['open', 2, 'far/hive', {}]])
    // Other nodes are still retried.
    feeds.receive('phone', [['data', 2, null], ['node', 'phone', 3, [feeds.id, 'far'], 'boot']])
    expect(await next()).toEqual([['open', 3, 'far/hive', {}]])
  } finally { abort.abort() }
})

it('matches folder hints only against the local backend catalog', () => {
  const roots = ['/first', '/one/project', '/two/project']
  expect(guestWorkspace(roots, '/two/project')).toBe('/two/project')
  expect(guestWorkspace(roots, 'C:\\work\\PROJECT')).toBe('/one/project')
  expect(guestWorkspace(roots, '/foreign')).toBe('/first')
  expect(() => guestWorkspace([], '/foreign')).toThrow('no-workspaces')
})

it('accepts Go broadcast records without private extensions or permission overrides', async () => {
  const { b, close } = await pair({ edit: row => {
    if (row.seat) Object.assign(row.seat, { mode: 'full-access', session: 'old', cwd: '/foreign' })
    if (row.say) {
      row.to = []
      delete row.start
    }
  } })
  try {
    expect(b.turns).toEqual(['one'])
    expect(b.backend.call.mock.calls[0]![0]).toEqual({ method: 'thread/start', params: { cwd: '/guest' } })
  } finally { await close() }
})
