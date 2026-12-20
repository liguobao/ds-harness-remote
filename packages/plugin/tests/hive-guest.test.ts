import { randomBytes } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { readGuestPolicy } from '../src/hive/guest-policy.js'
import { HiveHost } from '../src/hive/host.js'

const tick = () => new Promise<void>(resolve => setImmediate(resolve))
type Frame = unknown[]
type Row = Record<string, unknown>

async function host(key: string, workspace: string) {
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
  const hive = new HiveHost(backend, () => true, undefined, undefined, undefined, { key, workspace })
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
async function pair(options: { mismatch?: boolean; edit?: (row: Row) => void } = {}) {
  const key = randomBytes(32).toString('hex')
  const a = await host(key, '/owner')
  const b = await host(options.mismatch ? randomBytes(32).toString('hex') : key, '/guest')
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
    // Re-open the feeds, including the original signed messages, after a link reset.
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
    const assigned = rows.find(row => row.assignment === 'codex-2')!
    expect(rows.find(row => row.on === assigned.id)).toMatchObject({
      by: 'codex-2', task: assigned.task, change: { state: 'done', result: 'done' },
    })
  } finally { await close() }
})

it('rejects untrusted invitations and edits made by the relay', async () => {
  await runScenarios([
    { name: 'different key', mismatch: true },
    { name: 'unsigned invitation', edit: (row: Row) => { delete row.invite } },
    { name: 'edited message', edit: (row: Row) => { if (row.say) row.say = 'tampered' } },
    { name: 'edited recipients', edit: (row: Row) => { if (row.say) row.to = ['codex-2'] } },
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

it('only reads an explicit private guest policy in the Host directory', () => {
  if (!process.getuid) return
  const root = mkdtempSync(join(tmpdir(), 'hive-'))
  const path = join(root, 'hive-guest.json')
  try {
    expect(readGuestPolicy(root)).toBeUndefined()
    const value = { key: randomBytes(32).toString('hex'), workspace: root }
    writeFileSync(path, JSON.stringify(value), { mode: 0o600 })
    expect(readGuestPolicy(root)).toEqual(value)
    chmodSync(path, 0o644)
    expect(readGuestPolicy(root)).toBeUndefined()
    rmSync(path)
    writeFileSync(path + '.other', JSON.stringify(value), { mode: 0o600 })
    symlinkSync(path + '.other', path)
    expect(readGuestPolicy(root)).toBeUndefined()
  } finally { rmSync(root, { recursive: true, force: true }) }
})
