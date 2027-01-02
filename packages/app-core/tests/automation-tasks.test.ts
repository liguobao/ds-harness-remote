import { describe, expect, it, vi } from 'vitest'
import { createScheduleActions } from '../src/state/schedule-actions'
import type { ScheduleCatalogEntry } from '../src/types'

describe('Automation task RPCs', () => {
  it('creates schedule actions that load catalog entries and remove deleted items from state', async () => {
    const mockTasks: ScheduleCatalogEntry[] = [
      {
        id: 'task-1',
        sessionId: 'session-1',
        kind: 'daily',
        title: 'Morning Sync',
        prompt: 'Check build and pull requests',
        scheduledAt: '2026-10-27T01:00:00.000Z',
        status: 'active',
        time: '09:00:00.000',
        timeZone: 'Asia/Shanghai',
      },
      {
        id: 'task-2',
        sessionId: 'session-2',
        kind: 'at',
        title: 'Release Reminder',
        prompt: 'Tag v1.0.0',
        scheduledAt: '2026-10-28T12:00:00.000Z',
        status: 'inactive',
      },
    ]

    const proxy = {
      scheduleCatalog: vi.fn(async () => mockTasks),
      scheduleDelete: vi.fn(async (sessionId: string, id: string) => {
        if (id === 'task-1') return { id, deleted: true }
        return { id, deleted: false, code: 'schedule_not_found' }
      }),
    }

    let state: any = {
      connection: { phase: 'connected' },
      scheduleTasks: [],
      scheduleLoading: false,
      scheduleError: undefined,
    }

    const set = vi.fn((patch: any) => {
      if (typeof patch === 'function') {
        state = { ...state, ...patch(state) }
      } else {
        state = { ...state, ...patch }
      }
    })
    const get = vi.fn(() => state)
    const runtime: any = {
      connection: {
        requireProxy: () => proxy,
      },
    }

    const actions = createScheduleActions({ get, set, runtime })

    // Test loadScheduleTasks
    await actions.loadScheduleTasks()
    expect(proxy.scheduleCatalog).toHaveBeenCalled()
    expect(state.scheduleTasks).toHaveLength(2)
    expect(state.scheduleTasks[0].title).toBe('Morning Sync')

    // Test deleteScheduleTask
    const deleted = await actions.deleteScheduleTask('session-1', 'task-1')
    expect(deleted).toBe(true)
    expect(proxy.scheduleDelete).toHaveBeenCalledWith('session-1', 'task-1')
    expect(state.scheduleTasks).toHaveLength(1)
    expect(state.scheduleTasks[0].id).toBe('task-2')

    // Test failed delete
    const notDeleted = await actions.deleteScheduleTask('session-2', 'task-missing')
    expect(notDeleted).toBe(false)
  })

  it('rejects stale responses across connection generation changes and fetches history', async () => {
    let generation = 1
    const proxy = {
      scheduleCatalog: vi.fn(async () => {
        // simulate connection generation bump mid-flight
        generation = 2
        return [{ id: 'task-stale', title: 'Stale' }] as any
      }),
      scheduleHistory: vi.fn(async (_s: string, _id: string) => ({
        id: 'task-1',
        records: [
          {
            scheduledAt: '2026-10-27T01:00:00.000Z',
            deliveredAt: '2026-10-27T01:00:02.000Z',
            messageId: 'msg-1',
            prompt: 'Delivered prompt',
          },
        ],
      })),
    }

    let state: any = {
      connection: { phase: 'connected' },
      scheduleTasks: [],
      scheduleLoading: false,
      scheduleError: undefined,
    }
    const set = vi.fn((patch: any) => {
      state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) }
    })
    const get = vi.fn(() => state)
    const runtime: any = {
      connection: {
        requireProxy: () => proxy,
      },
    }

    const actions = createScheduleActions({
      get,
      set,
      runtime,
      getConnectionGeneration: () => generation,
    })

    // Load tasks with mid-flight generation change
    await actions.loadScheduleTasks()
    // State should NOT have adopted stale tasks because generation bumped
    expect(state.scheduleTasks).toHaveLength(0)

    // Load history
    const history = await actions.loadScheduleHistory('session-1', 'task-1')
    expect(history).toHaveLength(1)
    expect(history[0]?.messageId).toBe('msg-1')
  })

  it('creates a new schedule task and reloads catalog with generation protection', async () => {
    let generation = 1
    const newRecord = {
      id: 'task-new',
      kind: 'daily' as const,
      title: 'Daily Digest',
      prompt: 'Summarize news',
      time: '08:00:00.000',
      timeZone: 'UTC',
      scheduledAt: '2026-10-29T08:00:00.000Z',
    }
    const updatedCatalog: ScheduleCatalogEntry[] = [
      {
        ...newRecord,
        sessionId: 'session-1',
        status: 'active',
      },
    ]

    const proxy = {
      scheduleCreate: vi.fn(async () => newRecord),
      scheduleCatalog: vi.fn(async () => updatedCatalog),
    }

    let state: any = {
      connection: { phase: 'connected' },
      scheduleTasks: [],
      scheduleLoading: false,
      scheduleError: undefined,
    }
    const set = vi.fn((patch: any) => {
      state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) }
    })
    const get = vi.fn(() => state)
    const runtime: any = {
      connection: { requireProxy: () => proxy },
    }

    const actions = createScheduleActions({
      get,
      set,
      runtime,
      getConnectionGeneration: () => generation,
    })

    // Successful create
    const created = await actions.createScheduleTask('session-1', {
      title: 'Daily Digest',
      prompt: 'Summarize news',
      daily: { time: '08:00:00.000', time_zone: 'UTC' },
    })
    expect(created).toEqual(newRecord)
    expect(proxy.scheduleCreate).toHaveBeenCalledWith('session-1', {
      title: 'Daily Digest',
      prompt: 'Summarize news',
      daily: { time: '08:00:00.000', time_zone: 'UTC' },
    })
    expect(proxy.scheduleCatalog).toHaveBeenCalled()
    expect(state.scheduleTasks).toHaveLength(1)
    expect(state.scheduleTasks[0].id).toBe('task-new')

    // Stale generation during create
    proxy.scheduleCreate.mockImplementationOnce(async () => {
      generation = 2
      return newRecord
    })
    const staleResult = await actions.createScheduleTask('session-1', {
      title: 'Stale',
      prompt: 'Stale',
    })
    expect(staleResult).toBeNull()
  })

  it('updates an existing schedule task timing and handles conflicts with generation protection', async () => {
    let generation = 1
    const initialTask: ScheduleCatalogEntry = {
      id: 'task-1',
      sessionId: 'session-1',
      kind: 'daily',
      title: 'Old Title',
      prompt: 'Old Prompt',
      time: '08:00:00.000',
      timeZone: 'UTC',
      scheduledAt: '2026-10-29T08:00:00.000Z',
      status: 'active',
    }
    const updatedRecord = {
      id: 'task-1',
      kind: 'daily' as const,
      title: 'New Title',
      prompt: 'New Prompt',
      time: '09:00:00.000',
      timeZone: 'UTC',
      scheduledAt: '2026-10-29T09:00:00.000Z',
    }

    const proxy = {
      scheduleUpdate: vi.fn<any>(async () => ({
        id: 'task-1',
        updated: true,
        record: updatedRecord,
      })),
    }

    let state: any = {
      connection: { phase: 'connected' },
      scheduleTasks: [initialTask],
      scheduleLoading: false,
      scheduleError: undefined,
    }
    const set = vi.fn((patch: any) => {
      state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) }
    })
    const get = vi.fn(() => state)
    const runtime: any = {
      connection: { requireProxy: () => proxy },
    }

    const actions = createScheduleActions({
      get,
      set,
      runtime,
      getConnectionGeneration: () => generation,
    })

    const expectedRecord = {
      id: 'task-1',
      kind: 'daily' as const,
      title: 'Old Title',
      prompt: 'Old Prompt',
      time: '08:00:00.000',
      timeZone: 'UTC',
      scheduledAt: '2026-10-29T08:00:00.000Z',
    }

    // Successful update
    const result = await actions.updateScheduleTask('session-1', 'task-1', expectedRecord, {
      title: 'New Title',
      prompt: 'New Prompt',
      change: { kind: 'daily', daily: { time: '09:00:00.000', time_zone: 'UTC' } },
    })
    expect(result).toMatchObject({ id: 'task-1', updated: true })
    expect(state.scheduleTasks[0].title).toBe('New Title')
    expect(state.scheduleTasks[0].time).toBe('09:00:00.000')

    // Stale generation during update
    proxy.scheduleUpdate.mockImplementationOnce(async () => {
      generation = 2
      return { id: 'task-1', updated: true, record: updatedRecord }
    })
    const staleUpdate = await actions.updateScheduleTask('session-1', 'task-1', expectedRecord, {
      title: 'Stale',
    })
    expect(staleUpdate).toBeNull()

    // Conflict result from host
    proxy.scheduleUpdate.mockImplementationOnce(async () => ({
      id: 'task-1',
      updated: false,
      code: 'schedule_conflict' as const,
    }))
    const conflictResult = await actions.updateScheduleTask('session-1', 'task-1', expectedRecord, {
      title: 'Conflicted',
    })
    expect(conflictResult).toMatchObject({ id: 'task-1', updated: false, code: 'schedule_conflict' })

    // Title-only update: change is omitted
    proxy.scheduleUpdate.mockClear()
    proxy.scheduleUpdate.mockImplementationOnce(async (_req: any) => ({
      id: 'task-1',
      updated: true,
      record: { ...updatedRecord, title: 'Title Only' },
    }))
    await actions.updateScheduleTask('session-1', 'task-1', expectedRecord, {
      title: 'Title Only',
    })
    expect(proxy.scheduleUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Title Only',
      })
    )
    const firstCall = proxy.scheduleUpdate.mock.calls[0] as [any] | undefined
    expect(firstCall?.[0]?.change).toBeUndefined()
  })

  it('createScheduleTask succeeds and updates state even if catalog refresh fails', async () => {
    const newRecord = {
      id: 'task-created',
      kind: 'daily' as const,
      title: 'Created Task',
      prompt: 'Prompt',
      time: '08:00:00.000',
      timeZone: 'UTC',
      scheduledAt: '2026-10-29T08:00:00.000Z',
    }
    const proxy = {
      scheduleCreate: vi.fn(async () => newRecord),
      scheduleCatalog: vi.fn(async () => {
        throw new Error('Network timeout during catalog refresh')
      }),
    }
    let state: any = {
      connection: { phase: 'connected' },
      scheduleTasks: [],
    }
    const set = vi.fn((patch: any) => {
      state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) }
    })
    const get = vi.fn(() => state)
    const runtime: any = { connection: { requireProxy: () => proxy } }

    const actions = createScheduleActions({
      get,
      set,
      runtime,
      getConnectionGeneration: () => 1,
    })

    const res = await actions.createScheduleTask('session-1', {
      title: 'Created Task',
      prompt: 'Prompt',
    })
    expect(res).toEqual(newRecord)
    expect(state.scheduleTasks).toHaveLength(1)
    expect(state.scheduleTasks[0].id).toBe('task-created')
    expect(state.scheduleTasks[0].status).toBe('active')
  })

  it('uses Host revisions and applies only confirmed pause and resume responses', async () => {
    let generation = 1
    const task: ScheduleCatalogEntry = {
      id: 'task-1',
      sessionId: 'session-1',
      kind: 'daily',
      title: 'Task',
      prompt: 'Prompt',
      time: '08:00:00.000',
      timeZone: 'UTC',
      scheduledAt: '2026-10-29T08:00:00.000Z',
      status: 'active',
      updatedAt: '2026-10-28T08:00:00.000Z',
    }

    let state: any = {
      connection: { phase: 'connected' },
      scheduleTasks: [task],
      scheduleLoading: false,
      scheduleError: undefined,
    }
    const set = vi.fn((patch: any) => {
      state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) }
    })
    const get = vi.fn(() => state)
    const paused = { ...task, status: 'paused', updatedAt: '2026-10-28T09:00:00.000Z' } as const
    const resumed = { ...task, scheduledAt: '2026-10-30T08:00:00.000Z' }
    const catalog = Promise.withResolvers<ScheduleCatalogEntry[]>()
    const proxy = {
      scheduleSetActive: vi.fn<() => Promise<ScheduleCatalogEntry | undefined>>()
        .mockResolvedValueOnce(paused)
        .mockResolvedValueOnce(resumed)
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(async () => {
          generation++
          return paused
        }),
      scheduleCatalog: vi.fn(() => catalog.promise),
    }
    const runtime: any = { connection: { requireProxy: () => proxy } }

    const actions = createScheduleActions({
      get,
      set,
      runtime,
      getConnectionGeneration: () => generation,
    })

    const staleCatalog = actions.loadScheduleTasks()
    await expect(actions.toggleScheduleTask(task)).resolves.toBe(true)
    catalog.resolve([task])
    await staleCatalog
    expect(proxy.scheduleSetActive).toHaveBeenNthCalledWith(1, task.id, false, task.updatedAt)
    expect(state.scheduleTasks[0]).toEqual(paused)

    await expect(actions.toggleScheduleTask(paused)).resolves.toBe(true)
    expect(proxy.scheduleSetActive).toHaveBeenNthCalledWith(2, task.id, true, paused.updatedAt)
    expect(state.scheduleTasks[0]).toEqual(resumed)

    await expect(actions.toggleScheduleTask(resumed)).resolves.toBe(false)
    await expect(actions.toggleScheduleTask(resumed)).resolves.toBe(false)
    await expect(actions.toggleScheduleTask({ ...task, status: 'ended' })).resolves.toBe(false)
    expect(proxy.scheduleSetActive).toHaveBeenCalledTimes(4)
    expect(state.scheduleTasks[0]).toEqual(resumed)
  })

})

describe('Schedule mutation requestSeq invalidation', () => {
  const baseTask: ScheduleCatalogEntry = {
    id: 'task-1',
    sessionId: 'session-1',
    kind: 'daily',
    title: 'Initial Task',
    prompt: 'Initial prompt',
    time: '08:00:00.000',
    timeZone: 'UTC',
    scheduledAt: '2026-10-29T08:00:00.000Z',
    status: 'active',
    updatedAt: '2026-10-28T08:00:00.000Z',
  }

  function createHarness(proxy: Record<string, unknown>, initialTasks: ScheduleCatalogEntry[] = [baseTask]) {
    let state: any = {
      connection: { phase: 'connected' },
      scheduleTasks: initialTasks,
      scheduleLoading: false,
      scheduleError: undefined,
    }
    const set = vi.fn((patch: any) => {
      state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) }
    })
    const get = vi.fn(() => state)
    const runtime: any = { connection: { requireProxy: () => proxy } }
    const actions = createScheduleActions({
      get,
      set,
      runtime,
      getConnectionGeneration: () => 1,
    })
    return {
      actions,
      getState: () => state,
      setPhase: (phase: string) => {
        state = { ...state, connection: { phase } }
      },
    }
  }

  it('invalidates overlapping loadScheduleTasks on confirmed createScheduleTask (refresh and fallback) and preserves in-flight load on create failure', async () => {
    const createdRecord = {
      id: 'task-new',
      kind: 'daily' as const,
      title: 'Created Task',
      prompt: 'New prompt',
      time: '09:00:00.000',
      timeZone: 'UTC',
      scheduledAt: '2026-10-29T09:00:00.000Z',
    }
    const refreshedCatalog: ScheduleCatalogEntry[] = [
      baseTask,
      { ...createdRecord, sessionId: 'session-1', status: 'active' },
    ]

    // 1) Confirmed create with successful post-create catalog refresh
    const staleCatalog1 = Promise.withResolvers<ScheduleCatalogEntry[]>()
    const proxy1 = {
      scheduleCatalog: vi.fn()
        .mockImplementationOnce(() => staleCatalog1.promise)
        .mockResolvedValueOnce(refreshedCatalog),
      scheduleCreate: vi.fn(async () => createdRecord),
    }
    const h1 = createHarness(proxy1, [baseTask])

    const load1 = h1.actions.loadScheduleTasks()
    expect(h1.getState().scheduleLoading).toBe(true)

    await expect(h1.actions.createScheduleTask('session-1', { title: 'Created Task', prompt: 'New prompt' })).resolves.toEqual(createdRecord)
    expect(h1.getState().scheduleLoading).toBe(false)
    expect(h1.getState().scheduleTasks).toEqual(refreshedCatalog)

    staleCatalog1.resolve([baseTask])
    await load1
    expect(h1.getState().scheduleTasks).toEqual(refreshedCatalog)
    expect(h1.getState().scheduleLoading).toBe(false)

    // 2) Confirmed create when post-create catalog refresh fails (optimistic fallback)
    const staleCatalog2 = Promise.withResolvers<ScheduleCatalogEntry[]>()
    const proxy2 = {
      scheduleCatalog: vi.fn()
        .mockImplementationOnce(() => staleCatalog2.promise)
        .mockRejectedValueOnce(new Error('Refresh failed')),
      scheduleCreate: vi.fn(async () => createdRecord),
    }
    const h2 = createHarness(proxy2, [baseTask])

    const load2 = h2.actions.loadScheduleTasks()
    expect(h2.getState().scheduleLoading).toBe(true)

    await expect(h2.actions.createScheduleTask('session-1', { title: 'Created Task', prompt: 'New prompt' })).resolves.toEqual(createdRecord)
    expect(h2.getState().scheduleLoading).toBe(false)
    expect(h2.getState().scheduleTasks.map((t: ScheduleCatalogEntry) => t.id)).toEqual(['task-1', 'task-new'])

    staleCatalog2.resolve([baseTask])
    await load2
    expect(h2.getState().scheduleTasks.map((t: ScheduleCatalogEntry) => t.id)).toEqual(['task-1', 'task-new'])
    expect(h2.getState().scheduleLoading).toBe(false)

    // 3) Failed scheduleCreate must not invalidate in-flight loadScheduleTasks
    const activeCatalog = Promise.withResolvers<ScheduleCatalogEntry[]>()
    const freshTasks: ScheduleCatalogEntry[] = [{ ...baseTask, title: 'Fresh From Host' }]
    const proxy3 = {
      scheduleCatalog: vi.fn(() => activeCatalog.promise),
      scheduleCreate: vi.fn(async () => {
        throw new Error('Create failed')
      }),
    }
    const h3 = createHarness(proxy3, [baseTask])

    const load3 = h3.actions.loadScheduleTasks()
    await expect(h3.actions.createScheduleTask('session-1', { title: 'Failed', prompt: 'Failed' })).resolves.toBeNull()
    activeCatalog.resolve(freshTasks)
    await load3
    expect(h3.getState().scheduleTasks).toEqual(freshTasks)
    expect(h3.getState().scheduleLoading).toBe(false)
  })

  it('suppresses stale post-create catalog refresh and fallback when a newer request advances requestSeq', async () => {
    const createdRecord = {
      id: 'task-new',
      kind: 'daily' as const,
      title: 'Created Task',
      prompt: 'New prompt',
      time: '09:00:00.000',
      timeZone: 'UTC',
      scheduledAt: '2026-10-29T09:00:00.000Z',
    }
    const newerCatalog: ScheduleCatalogEntry[] = [
      { ...baseTask, title: 'Newer Catalog' },
    ]

    // 1) Post-create catalog refresh resolves after a newer loadScheduleTasks
    const postCreateCatalog = Promise.withResolvers<ScheduleCatalogEntry[]>()
    const proxy1 = {
      scheduleCreate: vi.fn(async () => createdRecord),
      scheduleCatalog: vi.fn()
        .mockImplementationOnce(() => postCreateCatalog.promise)
        .mockResolvedValueOnce(newerCatalog),
    }
    const h1 = createHarness(proxy1, [baseTask])

    const createPromise1 = h1.actions.createScheduleTask('session-1', { title: 'Created Task', prompt: 'New prompt' })
    await vi.waitFor(() => expect(proxy1.scheduleCatalog).toHaveBeenCalledTimes(1))

    await h1.actions.loadScheduleTasks()
    expect(h1.getState().scheduleTasks).toEqual(newerCatalog)

    postCreateCatalog.resolve([baseTask, { ...createdRecord, sessionId: 'session-1', status: 'active' }])
    await expect(createPromise1).resolves.toEqual(createdRecord)
    expect(h1.getState().scheduleTasks).toEqual(newerCatalog)

    // 2) Post-create catalog refresh rejects after a newer deleteScheduleTask
    const postCreateFail = Promise.withResolvers<ScheduleCatalogEntry[]>()
    const proxy2 = {
      scheduleCreate: vi.fn(async () => createdRecord),
      scheduleCatalog: vi.fn(() => postCreateFail.promise),
      scheduleDelete: vi.fn(async () => ({ id: 'task-1', deleted: true })),
    }
    const h2 = createHarness(proxy2, [baseTask])

    const createPromise2 = h2.actions.createScheduleTask('session-1', { title: 'Created Task', prompt: 'New prompt' })
    await vi.waitFor(() => expect(proxy2.scheduleCatalog).toHaveBeenCalledTimes(1))

    await expect(h2.actions.deleteScheduleTask('session-1', 'task-1')).resolves.toBe(true)
    expect(h2.getState().scheduleTasks).toEqual([])

    postCreateFail.reject(new Error('Post-create refresh failed'))
    await expect(createPromise2).resolves.toEqual(createdRecord)
    expect(h2.getState().scheduleTasks).toEqual([])
  })

  it('invalidates overlapping loadScheduleTasks only on confirmed updateScheduleTask, not on conflict or failure', async () => {
    const expectedRecord = {
      id: baseTask.id,
      kind: 'daily' as const,
      title: baseTask.title,
      prompt: baseTask.prompt,
      time: '08:00:00.000',
      timeZone: 'UTC',
      scheduledAt: baseTask.scheduledAt,
    }
    const updatedRecord = {
      ...expectedRecord,
      title: 'Updated Title',
    }

    // 1) Confirmed update invalidates stale catalog read and clears scheduleLoading
    const staleCatalog = Promise.withResolvers<ScheduleCatalogEntry[]>()
    const proxy1 = {
      scheduleCatalog: vi.fn(() => staleCatalog.promise),
      scheduleUpdate: vi.fn(async () => ({
        id: 'task-1',
        updated: true,
        record: updatedRecord,
      })),
    }
    const h1 = createHarness(proxy1, [baseTask])

    const load1 = h1.actions.loadScheduleTasks()
    expect(h1.getState().scheduleLoading).toBe(true)

    const res1 = await h1.actions.updateScheduleTask('session-1', 'task-1', expectedRecord, { title: 'Updated Title' })
    expect(res1).toMatchObject({ id: 'task-1', updated: true })
    expect(h1.getState().scheduleLoading).toBe(false)
    expect(h1.getState().scheduleTasks[0].title).toBe('Updated Title')

    staleCatalog.resolve([baseTask])
    await load1
    expect(h1.getState().scheduleTasks[0].title).toBe('Updated Title')
    expect(h1.getState().scheduleLoading).toBe(false)

    // 2) schedule_conflict must not invalidate in-flight loadScheduleTasks
    const conflictCatalog = Promise.withResolvers<ScheduleCatalogEntry[]>()
    const hostTask: ScheduleCatalogEntry = { ...baseTask, title: 'Host Authoritative Title' }
    const proxy2 = {
      scheduleCatalog: vi.fn(() => conflictCatalog.promise),
      scheduleUpdate: vi.fn(async () => ({
        id: 'task-1',
        updated: false,
        code: 'schedule_conflict' as const,
      })),
    }
    const h2 = createHarness(proxy2, [baseTask])

    const load2 = h2.actions.loadScheduleTasks()
    const conflictRes = await h2.actions.updateScheduleTask('session-1', 'task-1', expectedRecord, { title: 'Conflicted' })
    expect(conflictRes).toMatchObject({ id: 'task-1', updated: false, code: 'schedule_conflict' })

    conflictCatalog.resolve([hostTask])
    await load2
    expect(h2.getState().scheduleTasks).toEqual([hostTask])
    expect(h2.getState().scheduleLoading).toBe(false)

    // 3) Failed update must not invalidate in-flight loadScheduleTasks
    const errorCatalog = Promise.withResolvers<ScheduleCatalogEntry[]>()
    const proxy3 = {
      scheduleCatalog: vi.fn(() => errorCatalog.promise),
      scheduleUpdate: vi.fn(async () => {
        throw new Error('Update failed')
      }),
    }
    const h3 = createHarness(proxy3, [baseTask])

    const load3 = h3.actions.loadScheduleTasks()
    await expect(h3.actions.updateScheduleTask('session-1', 'task-1', expectedRecord, { title: 'Boom' })).resolves.toBeNull()

    errorCatalog.resolve([hostTask])
    await load3
    expect(h3.getState().scheduleTasks).toEqual([hostTask])
    expect(h3.getState().scheduleLoading).toBe(false)
  })

  it('invalidates overlapping loadScheduleTasks only on confirmed deleteScheduleTask and guards disconnected state', async () => {
    // 1) Confirmed delete invalidates stale catalog read and clears scheduleLoading
    const staleCatalog = Promise.withResolvers<ScheduleCatalogEntry[]>()
    const proxy1 = {
      scheduleCatalog: vi.fn(() => staleCatalog.promise),
      scheduleDelete: vi.fn(async () => ({ id: 'task-1', deleted: true })),
    }
    const h1 = createHarness(proxy1, [baseTask])

    const load1 = h1.actions.loadScheduleTasks()
    expect(h1.getState().scheduleLoading).toBe(true)

    await expect(h1.actions.deleteScheduleTask('session-1', 'task-1')).resolves.toBe(true)
    expect(h1.getState().scheduleLoading).toBe(false)
    expect(h1.getState().scheduleTasks).toEqual([])

    staleCatalog.resolve([baseTask])
    await load1
    expect(h1.getState().scheduleTasks).toEqual([])
    expect(h1.getState().scheduleLoading).toBe(false)

    // 2) deleted: false must not invalidate in-flight loadScheduleTasks
    const notDeletedCatalog = Promise.withResolvers<ScheduleCatalogEntry[]>()
    const refreshedTasks: ScheduleCatalogEntry[] = [{ ...baseTask, title: 'Refreshed' }]
    const proxy2 = {
      scheduleCatalog: vi.fn(() => notDeletedCatalog.promise),
      scheduleDelete: vi.fn(async () => ({ id: 'task-1', deleted: false, code: 'schedule_not_found' })),
    }
    const h2 = createHarness(proxy2, [baseTask])

    const load2 = h2.actions.loadScheduleTasks()
    await expect(h2.actions.deleteScheduleTask('session-1', 'task-1')).resolves.toBe(false)

    notDeletedCatalog.resolve(refreshedTasks)
    await load2
    expect(h2.getState().scheduleTasks).toEqual(refreshedTasks)
    expect(h2.getState().scheduleLoading).toBe(false)

    // 3) Rejected delete must not invalidate in-flight loadScheduleTasks
    const failedDeleteCatalog = Promise.withResolvers<ScheduleCatalogEntry[]>()
    const proxy3 = {
      scheduleCatalog: vi.fn(() => failedDeleteCatalog.promise),
      scheduleDelete: vi.fn(async () => {
        throw new Error('Delete failed')
      }),
    }
    const h3 = createHarness(proxy3, [baseTask])

    const load3 = h3.actions.loadScheduleTasks()
    await expect(h3.actions.deleteScheduleTask('session-1', 'task-1')).resolves.toBe(false)

    failedDeleteCatalog.resolve(refreshedTasks)
    await load3
    expect(h3.getState().scheduleTasks).toEqual(refreshedTasks)
    expect(h3.getState().scheduleLoading).toBe(false)

    // 4) Disconnected deleteScheduleTask returns false without calling proxy or invalidating requestSeq
    const disconnectedProxy = {
      scheduleCatalog: vi.fn(),
      scheduleDelete: vi.fn(async () => ({ id: 'task-1', deleted: true })),
    }
    const h4 = createHarness(disconnectedProxy, [baseTask])
    h4.setPhase('disconnected')

    await expect(h4.actions.deleteScheduleTask('session-1', 'task-1')).resolves.toBe(false)
    expect(disconnectedProxy.scheduleDelete).not.toHaveBeenCalled()
    expect(h4.getState().scheduleTasks).toEqual([baseTask])
  })
})
