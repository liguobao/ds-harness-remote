import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RefObject } from 'react'
import type { View } from 'react-native'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import type { RemoteSession, ScheduleCatalogEntry, ScheduleUpdateResult, WorkspaceView } from '../src/types'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const hookHarness = vi.hoisted(() => {
  let cursor = 0
  let refSlots: Array<{ current: unknown } | undefined> = []
  let stateSlots: Array<{ value: unknown; setter: (next: unknown) => void } | undefined> = []
  let memoSlots: Array<{ deps?: readonly unknown[]; value: unknown } | undefined> = []
  let effectSlots: Array<{ deps?: readonly unknown[]; cleanup?: () => void } | undefined> = []
  let pendingEffects: Array<{
    idx: number
    deps?: readonly unknown[]
    effect: () => void | (() => void)
    prevCleanup?: () => void
  }> = []
  let dirty = false

  const depsChanged = (prev?: readonly unknown[], next?: readonly unknown[]) =>
    prev === undefined
    || next === undefined
    || prev.length !== next.length
    || prev.some((dep, i) => !Object.is(dep, next[i]))

  const reset = () => {
    for (const slot of effectSlots) slot?.cleanup?.()
    cursor = 0
    refSlots = []
    stateSlots = []
    memoSlots = []
    effectSlots = []
    pendingEffects = []
    dirty = false
  }

  const runRender = <T,>(render: () => T): T => {
    cursor = 0
    dirty = false
    const result = render()
    const effects = pendingEffects.splice(0)
    for (const item of effects) {
      item.prevCleanup?.()
      const existing = effectSlots[item.idx]
      if (existing !== undefined) existing.cleanup = undefined
    }
    for (const item of effects) {
      const cleanup = item.effect()
      effectSlots[item.idx] = {
        deps: item.deps,
        cleanup: typeof cleanup === 'function' ? cleanup : undefined,
      }
    }
    return result
  }

  const flush = <T,>(render: () => T, maxPasses = 8): T => {
    let result = runRender(render)
    for (let pass = 0; pass < maxPasses && dirty; pass += 1) {
      result = runRender(render)
    }
    return result
  }

  return {
    reset,
    runRender,
    flush,
    useRef<T>(initial: T): { current: T } {
      const idx = cursor++
      if (refSlots[idx] === undefined) refSlots[idx] = { current: initial }
      return refSlots[idx] as { current: T }
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = cursor++
      if (stateSlots[idx] === undefined) {
        const value = typeof initial === 'function' ? (initial as () => T)() : initial
        const slot = {
          value,
          setter: (next: unknown) => {
            const resolved = typeof next === 'function'
              ? (next as (prev: T) => T)(slot.value as T)
              : (next as T)
            if (!Object.is(slot.value, resolved)) {
              slot.value = resolved
              dirty = true
            }
          },
        }
        stateSlots[idx] = slot
      }
      const slot = stateSlots[idx]!
      return [slot.value as T, slot.setter as (next: T | ((prev: T) => T)) => void]
    },
    useMemo<T>(factory: () => T, deps?: readonly unknown[]): T {
      const idx = cursor++
      const prev = memoSlots[idx]
      if (prev === undefined || depsChanged(prev.deps, deps)) {
        const value = factory()
        memoSlots[idx] = { deps, value }
        return value
      }
      return prev.value as T
    },
    useCallback<T extends Function>(fn: T, deps?: readonly unknown[]): T {
      return hookHarness.useMemo(() => fn, deps)
    },
    useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void {
      const idx = cursor++
      const prev = effectSlots[idx]
      if (prev === undefined || depsChanged(prev.deps, deps)) {
        pendingEffects.push({ idx, deps, effect, prevCleanup: prev?.cleanup })
      }
    },
  }
})

const mockAlert = vi.hoisted(() => vi.fn())
const mockEnv = vi.hoisted(() => ({
  windowHeight: 800,
  selectedSession: undefined as RemoteSession | undefined,
}))

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useRef: <T,>(initial: T) => hookHarness.useRef(initial),
    useState: <T,>(initial: T | (() => T)) => hookHarness.useState(initial),
    useMemo: <T,>(factory: () => T, deps?: readonly unknown[]) => hookHarness.useMemo(factory, deps),
    useCallback: <T extends Function>(fn: T, deps?: readonly unknown[]) => hookHarness.useCallback(fn, deps),
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) =>
      hookHarness.useEffect(effect, deps),
  }
})

vi.mock('react-native', () => ({
  Dimensions: {
    get: () => ({ width: 390, height: mockEnv.windowHeight }),
  },
}))

vi.mock('../src/ui/alert', () => ({
  Alert: { alert: mockAlert },
}))

vi.mock('../src/state/store', () => ({
  useAppStore: {
    getState: () => ({ selectedSession: mockEnv.selectedSession }),
  },
}))

import {
  useAutomationForm,
  type AutomationFormController,
  type UseAutomationFormParams,
} from '../src/screens/automation/use-automation-form'
import { extractExpectedRecord } from '../src/screens/automation/model'

type MeasureCallback = (x: number, y: number, width: number, height: number) => void

function makeMeasureRef(): {
  ref: RefObject<View | null>
  callbacks: MeasureCallback[]
} {
  const callbacks: MeasureCallback[] = []
  const view = {
    measureInWindow: (cb: MeasureCallback) => {
      callbacks.push(cb)
    },
  } as unknown as View
  return { ref: { current: view }, callbacks }
}

function makeSession(overrides: Partial<RemoteSession> = {}): RemoteSession {
  return {
    sessionId: 'sess-1',
    title: 'Primary Session',
    running: false,
    blank: false,
    updatedAt: 1000,
    backend: 'harness',
    ...overrides,
  }
}

function makeWorkspace(overrides: Partial<WorkspaceView> = {}): WorkspaceView {
  return {
    workspaceId: 'ws-1',
    title: 'Main Repo',
    path: '/repo',
    sessionIds: ['sess-1'],
    createdAt: '2026-06-01T00:00:00.000Z',
    updatedAt: '2026-06-01T00:00:00.000Z',
    ...overrides,
  }
}

function makeTask(overrides: Partial<ScheduleCatalogEntry> = {}): ScheduleCatalogEntry {
  return {
    id: 'task-1',
    sessionId: 'sess-1',
    title: 'Morning Report',
    prompt: 'Summarize overnight alerts',
    kind: 'daily',
    status: 'active',
    scheduledAt: '2026-06-01T09:00:00.000Z',
    time: '09:00:00.000',
    timeZone: 'UTC',
    ...overrides,
  }
}

function makeUpdatedResult(task: ScheduleCatalogEntry = makeTask()): ScheduleUpdateResult {
  return { id: task.id, updated: true, record: extractExpectedRecord(task) }
}

function createHarness() {
  const session = makeSession()
  const workspace = makeWorkspace()
  const createSession = vi.fn<UseAutomationFormParams['createSession']>(async () => true)
  const createScheduleTask = vi.fn<UseAutomationFormParams['createScheduleTask']>(async () => ({ id: 'created-1' }))
  const updateScheduleTask = vi.fn<UseAutomationFormParams['updateScheduleTask']>(async () => makeUpdatedResult())

  const render = (): AutomationFormController =>
    useAutomationForm({
      selectedSession: session,
      availableSessions: [session],
      workspaces: [workspace],
      sessionModels: undefined,
      createSession,
      createScheduleTask,
      updateScheduleTask,
    })

  return {
    render,
    flush: () => hookHarness.flush(render),
    createSession,
    createScheduleTask,
    updateScheduleTask,
  }
}

function openValidCreateForm(h: ReturnType<typeof createHarness>): AutomationFormController {
  let state = h.flush()
  state.openCreateForm()
  state = h.flush()
  state.setFormTitle('Daily Digest')
  state.setFormPrompt('Summarize status')
  return h.flush()
}

function selectTargetModeNew(h: ReturnType<typeof createHarness>, state: AutomationFormController): AutomationFormController {
  const sendTo = makeMeasureRef()
  state.openPickerAt('sendTo', sendTo.ref)
  sendTo.callbacks[0]?.(20, 100, 300, 48)
  const opened = h.flush()
  opened.selectPickerOption('new')
  return h.flush()
}

describe('useAutomationForm state machine', () => {
  beforeEach(() => {
    hookHarness.reset()
    mockAlert.mockReset()
    mockEnv.windowHeight = 800
    mockEnv.selectedSession = makeSession({ sessionId: 'sess-new' })
  })

  afterEach(() => {
    hookHarness.reset()
  })

  it('enforces synchronous single-flight handleSaveForm before React commit and recovers after completion or reopen', async () => {
    const h = createHarness()
    const firstSave = createDeferred<unknown>()
    h.createScheduleTask.mockReturnValueOnce(firstSave.promise)

    let state = openValidCreateForm(h)

    // Two back-to-back calls before React commits submitting=true must only fire one mutation.
    const p1 = state.handleSaveForm()
    const p2 = state.handleSaveForm()
    await p2
    expect(h.createScheduleTask).toHaveBeenCalledTimes(1)

    state = h.flush()
    expect(state.submitting).toBe(true)

    // Closing and reopening while firstSave is still in flight synchronously unlocks the new form.
    state.closeForm()
    state = openValidCreateForm(h)
    expect(state.submitting).toBe(false)

    const secondSave = createDeferred<unknown>()
    h.createScheduleTask.mockReturnValueOnce(secondSave.promise)
    const p3 = state.handleSaveForm()
    state = h.flush()
    expect(h.createScheduleTask).toHaveBeenCalledTimes(2)
    expect(state.submitting).toBe(true)

    // Stale firstSave settling must NOT clear the active secondSave's submitting state or alert.
    firstSave.resolve({ id: 'stale' })
    await p1
    state = h.flush()
    expect(state.submitting).toBe(true)
    expect(state.formMode).toBe('create')
    expect(mockAlert).not.toHaveBeenCalled()

    // Active secondSave resolves cleanly.
    secondSave.resolve({ id: 'fresh' })
    await p3
    state = h.flush()
    expect(state.submitting).toBe(false)
    expect(state.formMode).toBeNull()
    expect(mockAlert).toHaveBeenCalledTimes(1)
  })

  it('cancels stale in-flight createSession, createScheduleTask, and updateScheduleTask responses across invalidation transitions', async () => {
    const invalidators: Array<{ name: string; invalidate: (state: AutomationFormController) => void }> = [
      { name: 'closeForm', invalidate: state => state.closeForm() },
      { name: 'resetForm', invalidate: state => state.resetForm() },
      { name: 'openCreateForm', invalidate: state => state.openCreateForm() },
      { name: 'openEditForm', invalidate: state => state.openEditForm(makeTask({ id: 'other' })) },
      { name: 'unmount', invalidate: () => hookHarness.reset() },
    ]

    await runScenarios(
      [
        ...invalidators.map(({ name, invalidate }) => ({
          name: `createSession in-flight invalidated by ${name}`,
          run: async () => {
            const h = createHarness()
            const pendingSession = createDeferred<boolean>()
            h.createSession.mockReturnValueOnce(pendingSession.promise)

            let state = openValidCreateForm(h)
            state = selectTargetModeNew(h, state)

            const savePromise = state.handleSaveForm()
            expect(h.createSession).toHaveBeenCalledTimes(1)

            invalidate(state)
            pendingSession.resolve(true)
            await savePromise

            expect(h.createScheduleTask).not.toHaveBeenCalled()
            expect(mockAlert).not.toHaveBeenCalled()
          },
        })),
        ...invalidators.map(({ name, invalidate }) => ({
          name: `createScheduleTask in-flight invalidated by ${name}`,
          run: async () => {
            const h = createHarness()
            const pendingCreate = createDeferred<unknown>()
            h.createScheduleTask.mockReturnValueOnce(pendingCreate.promise)

            const state = openValidCreateForm(h)
            const savePromise = state.handleSaveForm()
            expect(h.createScheduleTask).toHaveBeenCalledTimes(1)

            invalidate(state)
            pendingCreate.resolve({ id: 'late-create' })
            await savePromise

            expect(mockAlert).not.toHaveBeenCalled()
          },
        })),
        ...(['closeForm', 'unmount'] as const).map(name => ({
          name: `updateScheduleTask in-flight invalidated by ${name}`,
          run: async () => {
            const h = createHarness()
            const pendingUpdate = createDeferred<ScheduleUpdateResult | null>()
            h.updateScheduleTask.mockReturnValueOnce(pendingUpdate.promise)

            let state = h.flush()
            state.openEditForm(makeTask())
            state = h.flush()

            const savePromise = state.handleSaveForm()
            expect(h.updateScheduleTask).toHaveBeenCalledTimes(1)

            if (name === 'closeForm') state.closeForm()
            else hookHarness.reset()

            pendingUpdate.resolve(makeUpdatedResult())
            await savePromise

            expect(mockAlert).not.toHaveBeenCalled()
          },
        })),
      ],
      () => {
        hookHarness.reset()
        mockAlert.mockReset()
      },
    )
  })

  it('fails closed when createSession fails or yields no selectedSession for targetMode=new', async () => {
    await runScenarios(
      [
        {
          name: 'createSession returns false',
          run: async () => {
            const h = createHarness()
            h.createSession.mockResolvedValueOnce(false)
            mockEnv.selectedSession = makeSession({ sessionId: 'sess-new' })

            let state = openValidCreateForm(h)
            state = selectTargetModeNew(h, state)

            await state.handleSaveForm()
            state = h.flush()

            expect(h.createScheduleTask).not.toHaveBeenCalled()
            expect(mockAlert).toHaveBeenCalledTimes(1)
            expect(state.submitting).toBe(false)
            expect(state.formMode).toBe('create')
          },
        },
        {
          name: 'createSession succeeds but store selectedSession is missing',
          run: async () => {
            const h = createHarness()
            h.createSession.mockResolvedValueOnce(true)
            mockEnv.selectedSession = undefined

            let state = openValidCreateForm(h)
            state = selectTargetModeNew(h, state)

            await state.handleSaveForm()
            state = h.flush()

            expect(h.createScheduleTask).not.toHaveBeenCalled()
            expect(mockAlert).toHaveBeenCalledTimes(1)
            expect(state.submitting).toBe(false)
            expect(state.formMode).toBe('create')
          },
        },
        {
          name: 'createSession succeeds and store exposes new selectedSession',
          run: async () => {
            const h = createHarness()
            h.createSession.mockResolvedValueOnce(true)
            mockEnv.selectedSession = makeSession({ sessionId: 'sess-created-42' })

            let state = openValidCreateForm(h)
            state = selectTargetModeNew(h, state)

            await state.handleSaveForm()
            state = h.flush()

            expect(h.createScheduleTask).toHaveBeenCalledTimes(1)
            expect(h.createScheduleTask.mock.calls[0]?.[0]).toBe('sess-created-42')
            expect(state.formMode).toBeNull()
            expect(state.submitting).toBe(false)
          },
        },
      ],
      () => {
        hookHarness.reset()
        mockAlert.mockReset()
      },
    )
  })

  it('gates update payload timing change on timingDirty and handles schedule_conflict vs updated', async () => {
    const h = createHarness()

    // 1. Editing title only keeps timingDirty=false -> patch omits `change`.
    let state = h.flush()
    state.openEditForm(makeTask({ kind: 'weekly', weekdays: [1, 3, 5], time: '09:00:00.000', timeZone: 'UTC' }))
    state = h.flush()
    state.setFormTitle('Updated Title')
    state = h.flush()

    h.updateScheduleTask.mockResolvedValueOnce({ id: 'task-1', updated: false, code: 'schedule_conflict' })
    await state.handleSaveForm()
    state = h.flush()

    expect(h.updateScheduleTask).toHaveBeenCalledTimes(1)
    expect(h.updateScheduleTask.mock.calls[0]?.[3]).toEqual({
      title: 'Updated Title',
      prompt: 'Summarize overnight alerts',
    })
    // schedule_conflict keeps edit form open and alerts conflict.
    expect(state.formMode).toBe('edit')
    expect(state.submitting).toBe(false)
    expect(mockAlert).toHaveBeenCalledTimes(1)
    expect(mockAlert.mock.calls[0]?.[1]).toContain('此任务已被其他会话或投递更新')

    // 2. Modifying timing marks timingDirty=true -> patch includes `change`, and updated=true closes form.
    state.handleToggleWeekday(2)
    state = h.flush()
    h.updateScheduleTask.mockResolvedValueOnce(makeUpdatedResult())
    await state.handleSaveForm()
    state = h.flush()

    expect(h.updateScheduleTask).toHaveBeenCalledTimes(2)
    expect(h.updateScheduleTask.mock.calls[1]?.[3]).toEqual({
      title: 'Updated Title',
      prompt: 'Summarize overnight alerts',
      change: {
        kind: 'weekly',
        weekly: { time: '09:00:00.000', time_zone: 'UTC', weekdays: [1, 2, 3, 5] },
      },
    })
    expect(state.formMode).toBeNull()
    expect(state.submitting).toBe(false)
  })

  it('ignores stale measureInWindow callbacks, clears picker on closeForm, and reads live windowHeight on rotation', async () => {
    const pickerInvalidators: Array<{ name: string; invalidate: (state: AutomationFormController) => void }> = [
      { name: 'closePicker', invalidate: state => state.closePicker() },
      { name: 'closeForm', invalidate: state => state.closeForm() },
      { name: 'resetForm', invalidate: state => state.resetForm() },
      { name: 'openCreateForm', invalidate: state => state.openCreateForm() },
      { name: 'openEditForm', invalidate: state => state.openEditForm(makeTask()) },
      { name: 'unmount', invalidate: () => hookHarness.reset() },
    ]

    await runScenarios(
      pickerInvalidators.map(({ name, invalidate }) => ({
        name: `stale measureInWindow ignored after ${name}`,
        run: () => {
          const h = createHarness()
          let state = openValidCreateForm(h)
          const repeat = makeMeasureRef()

          state.openPickerAt('repeat', repeat.ref)
          expect(repeat.callbacks).toHaveLength(1)

          invalidate(state)
          // Late callback arrives after invalidation -> must not reopen picker or set anchor.
          repeat.callbacks[0]?.(20, 100, 300, 48)
          if (name !== 'unmount') {
            state = h.flush()
            expect(state.picker).toBeNull()
            expect(state.pickerAnchor).toBeNull()
          }
        },
      })),
      () => {
        hookHarness.reset()
        mockAlert.mockReset()
      },
    )

    // Superseding openPickerAt ignores the first row's late callback and uses live rotated windowHeight.
    const h = createHarness()
    let state = openValidCreateForm(h)
    const firstRow = makeMeasureRef()
    const secondRow = makeMeasureRef()

    state.openPickerAt('repeat', firstRow.ref)
    state.openPickerAt('sendTo', secondRow.ref)

    // Simulate rotation to shorter landscape height before second callback fires.
    mockEnv.windowHeight = 500
    secondRow.callbacks[0]?.(20, 400, 300, 48)
    state = h.flush()

    // top = min(400 + 48 + 4, 500 - 320) = 180 (proving live height 500, not initial 800).
    expect(state.pickerAnchor?.top).toBe(180)
    expect(state.picker?.options.map(o => o.key)).toEqual(['new', 'current', 'existing'])

    // Late callback from firstRow must NOT overwrite secondRow's picker or anchor.
    firstRow.callbacks[0]?.(10, 50, 200, 40)
    state = h.flush()
    expect(state.pickerAnchor?.top).toBe(180)
    expect(state.picker?.options.map(o => o.key)).toEqual(['new', 'current', 'existing'])

    // closeForm() synchronously clears both picker and pickerAnchor.
    state.closeForm()
    state = h.flush()
    expect(state.formMode).toBeNull()
    expect(state.picker).toBeNull()
    expect(state.pickerAnchor).toBeNull()
  })
})
