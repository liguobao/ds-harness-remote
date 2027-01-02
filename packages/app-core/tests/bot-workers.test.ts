import { describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { BotRemoteClient, mergeBotStateDelta } from '../src/services/bot-catalog'
import { appendWorkerPage, workerOrder, workerRows, workerTarget } from '../src/services/bot-workers'

describe('DS Bot Router and Worker compatibility', () => {
  const worker = { id: 'w', botId: 'bot', status: 'running', revision: 3 }
  it('requires upstream Workers and Remote RPC support, retaining archive access', async () => {
    await runScenarios([
      { version: '0.4.4', routes: false, workers: false, supported: false, archived: false },
      { version: '0.4.6', routes: true, workers: false, supported: false, archived: true },
      { version: '0.5.0', routes: false, workers: true, supported: false, archived: true },
      { version: '0.5.0', routes: true, workers: true, supported: true, archived: true },
    ].map(({ version, routes, workers, supported, archived }) => ({
      name: version + ' remote routes ' + routes,
      run: async () => {
        const state = {
          bots: [{ id: 'bot', sessionId: 's', tasks: [{ id: 'archive' }], workMode: 'router', workers: [worker] }],
          rooms: [], work: workers ? { workers: {} } : {},
        }
        const hello = { plugin: { version }, capabilities: routes ? ['rpc', 'remote-worker-routes'] : ['rpc'] }
        const dispatch = vi.fn(async ({ endpoint }: { endpoint: string }) => ({
          status: 200, json: { ok: true, value: endpoint === 'hello' ? hello : state },
        }))
        const call = vi.fn(async () => ({ ok: false, error: { code: 'bot/unsupported' } }))
        const client = new BotRemoteClient(dispatch, async () => [], () => {}, { call, openFeed: vi.fn() })
        const parsed = await client.state()
        expect(parsed.workerRoutes).toBe(supported)
        expect(parsed.archivedTasks).toBe(archived)
        expect(parsed.bots[0]?.tasks).toEqual([{ id: 'archive' }])
        const delta = mergeBotStateDelta(parsed, { unchanged: true, work: { workers: { w: { note: 'running' } } } })
        expect(delta?.work.workers?.w).toEqual({ note: 'running' })
        expect(delta?.bots[0]?.workers).toEqual([worker])
        if (supported) {
          await expect(client.call('worker-send', { workerId: 'w' })).rejects.toMatchObject({ code: 'bot/unsupported' })
          expect(call).toHaveBeenCalledOnce()
          expect(dispatch).toHaveBeenCalledTimes(2)
        }
      },
    })))
  })

  it('advances only the latest page cursor and never reuses a live roster marker', () => {
    const first = { ...worker, hasOlder: true }
    const second = { ...first, id: '2' }
    const third = { ...first, id: '3' }
    const a = appendWorkerPage([first], [second])
    expect(a.cursor).toBe(second)
    const b = appendWorkerPage(a.rows, [third])
    expect(b.cursor).toBe(third)
    const c = appendWorkerPage(b.rows, [worker])
    expect(c.cursor).toBeUndefined()
    expect(c.rows).toEqual([first, second, third])
  })

  it('keeps a refreshed row when a late older page returns its stale copy', () => {
    const refreshed = { ...worker, revision: 6, status: 'reported' }
    const stale = { ...worker, revision: 3, status: 'running', hasOlder: true }
    const page = appendWorkerPage([refreshed], [stale])
    expect(page.rows).toEqual([refreshed])
    expect(page.cursor).toBe(stale)
  })

  it('scopes rows and follow-ups to the originating room, member and revision', () => {
    const room = { ...worker, roomId: 'room' }
    const rows = [room, worker, { ...room, roomId: 'other' }, { ...room, revision: undefined }]
    expect(workerRows({ botId: 'bot' }, rows)).toEqual([worker])
    expect(workerRows({ roomId: 'room' }, rows, ['other'])).toEqual([])
    const group = workerRows({ roomId: 'room' }, rows, ['bot'])
    expect(group).toEqual([room])
    expect(workerTarget(group[0]!)).toEqual({ botId: 'bot', roomId: 'room', workerId: 'w' })
    expect(workerOrder(group[0], 'bot', ' follow ')).toMatchObject({
      endpoint: 'worker-send', payload: { botId: 'bot', roomId: 'room', revision: 3, message: 'follow', requestId: expect.any(String) },
    })
    expect(workerOrder(undefined, 'bot', ' goal ')).toMatchObject({
      endpoint: 'worker-start', payload: { botId: 'bot', goal: 'goal', requestId: expect.any(String) },
    })
  })
})
