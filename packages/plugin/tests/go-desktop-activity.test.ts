import { describe, expect, it, vi } from 'vitest'
import { desktopActivity, desktopCandidate } from '../src/codex/desktop-activity.js'

const turnId = 'turn'
const cursor = { turnId, itemId: 'command' }
const command = { type: 'item', turnId, item: { type: 'commandExecution', id: 'command', command: 'private' } }
const stop = { type: 'turnCompleted', turnId, completedAt: null, status: 'interrupted' }
const thread = { status: { type: 'notLoaded' }, historyMode: 'paginated' }
const turn = { id: turnId, status: 'interrupted', completedAt: null, durationMs: null, items: [command.item] }
const active = { ...cursor, until: Date.now() + 60_000 }
function reader(data: unknown[], at = Date.now(), id = 'command') {
  return vi.fn(async (method: string) => method === 'thread/timeline/list'
    ? { data } : { data: [{ turnId, item: { id }, completedAtMs: at }] })
}

describe('desktop activity across separate app servers', () => {
  it('only probes a paginated unclosed final turn and never overrides explicit results', () => {
    expect(desktopCandidate({ ...thread, turns: [turn] })).toEqual(cursor)
    for (const patch of [{ completedAt: 100 }, { durationMs: 0 }, { error: {} }, { status: 'completed' },
      { items: [{ id: 'final', type: 'agentMessage', phase: 'final_answer' }] }]) {
      expect(desktopCandidate({ ...thread, turns: [turn, { ...turn, ...patch }] })).toBeUndefined()
    }
    for (const patch of [{ historyMode: 'legacy' }, { archived: true }, { status: { type: 'active' } }]) {
      expect(desktopCandidate({ ...thread, ...patch, turns: [turn] })).toBeUndefined()
    }
  })

  it('requires real item timestamps and a matching tail without any closing boundary', async () => {
    const read = reader([command])
    const value = await desktopActivity(read, vi.fn(), 'chat', cursor)
    expect(value).toMatchObject(cursor)
    expect(JSON.stringify(value)).not.toContain('private')
    expect(read.mock.calls.map(c => c[0])).toEqual(['thread/timeline/list', 'thread/items/list'])
    for (const probe of [reader([command, stop]), reader([]), reader([{ ...command, turnId: 'other' }]),
      reader([command], Date.now() - 121_000), reader([command], Date.now() + 60_000),
      reader([command], Date.now(), 'unrelated')]) {
      expect(await desktopActivity(probe, vi.fn(), 'chat', cursor)).toBeUndefined()
    }
  })

  it('skips unmodified histories, renews on real tool events and reconciles messages and gaps', async () => {
    const read = reader([command])
    expect(await desktopActivity(read, vi.fn(), 'chat', cursor, active)).toBe(active)
    expect(read).toHaveBeenCalledTimes(1)
    expect(await desktopActivity(read, vi.fn(), 'chat', cursor, { ...active, until: 0 })).toBeUndefined()
    for (const type of ['agentMessage', 'userMessage']) {
      const message = { type: 'item', turnId, item: { type, id: 'new' } }
      const probe = reader([command, message], Date.now(), 'new')
      expect(await desktopActivity(probe, vi.fn(), 'chat', cursor, active)).toBeUndefined()
      expect((await desktopActivity(probe, vi.fn(), 'chat', cursor))?.itemId).toBe('command')
    }
    const next = { ...command, item: { ...command.item, id: 'new' } }
    const tool = reader([command, next], Date.now(), 'new')
    expect((await desktopActivity(tool, vi.fn(), 'chat', cursor, active))?.itemId).toBe('new')
    expect(await desktopActivity(reader([next]), vi.fn(), 'chat', cursor, active)).toBeUndefined()
  })

  it('keeps a separately delivered notice in a running turn even with a final_answer phase', async () => {
    const item = { type: 'agentMessage', id: 'command', phase: 'final_answer', delivery: 'immediate' }
    const notice = { ...command, item }
    expect(desktopCandidate({ ...thread, turns: [{ ...turn, items: [item] }] })).toEqual(cursor)
    expect(await desktopActivity(reader([notice]), vi.fn(), 'chat', cursor)).toMatchObject(cursor)
    expect(await desktopActivity(reader([{ ...notice, item: { ...item, delivery: null } }]), vi.fn(), 'chat', cursor)).toBeUndefined()
    expect(await desktopActivity(reader([notice, stop]), vi.fn(), 'chat', cursor)).toBeUndefined()
  })

  it('rechecks connection scope between reads', async () => {
    const check = vi.fn().mockReturnValueOnce(undefined).mockImplementation(() => { throw new Error('closed') })
    const read = reader([command])
    await expect(desktopActivity(read, check, 'chat', cursor)).rejects.toThrow('closed')
    expect(read).toHaveBeenCalledTimes(1)
  })
})
