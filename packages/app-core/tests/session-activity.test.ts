import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RemoteGatewayStream } from '@ds-harness-remote/client-core'
import type { BackgroundJob } from '../src/services/session-tools'
import type { RemoteSession } from '../src/types'

const hookHarness = await vi.hoisted(async () => {
  const { createHookHarness } = await import('./hook-harness')
  return createHookHarness()
})

const mocks = vi.hoisted(() => {
  const requireSessionTools = vi.fn()
  return { requireSessionTools }
})

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useRef: hookHarness.useRef,
    useState: hookHarness.useState,
    useMemo: hookHarness.useMemo,
    useCallback: hookHarness.useCallback,
    useEffect: hookHarness.useEffect,
  }
})

vi.mock('react-native', () => ({
  Platform: { OS: 'ios', select: (map: Record<string, unknown>) => map.ios ?? map.default },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1, absoluteFill: {} },
  useWindowDimensions: () => ({ width: 390, height: 844 }),
  Modal: 'Modal',
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  Text: 'Text',
  View: 'View',
}))

vi.mock('lucide-react-native', () => ({
  ChevronDown: 'ChevronDown',
  ChevronUp: 'ChevronUp',
  Flag: 'Flag',
  Layers: 'Layers',
  PauseCircle: 'PauseCircle',
  Users: 'Users',
  X: 'X',
}))

vi.mock('../src/ui/dsh-icons', () => ({
  IconChecklistOutline: 'IconChecklistOutline',
  IconJobOutline: 'IconJobOutline',
}))

vi.mock('../src/state/store', () => ({
  requireSessionTools: mocks.requireSessionTools,
  useAppStore: vi.fn(),
}))

vi.mock('../src/ui/sheet', () => ({ SheetModal: 'SheetModal' }))
vi.mock('../src/ui/theme-context', () => ({ useTheme: vi.fn() }))
vi.mock('../src/ui/use-themed-styles', () => ({ useThemedStyles: vi.fn() }))
vi.mock('../src/screens/chat/task-progress-checklist', () => ({
  formatTaskProgress: vi.fn(),
  TaskProgressChecklist: 'TaskProgressChecklist',
  TaskStatusGlyph: 'TaskStatusGlyph',
}))
vi.mock('../src/screens/chat/background-jobs-card', () => ({
  BackgroundJobsCard: 'BackgroundJobsCard',
  JobStatusGlyph: 'JobStatusGlyph',
  formatJobStats: vi.fn(),
}))
vi.mock('../src/screens/chat/agents', () => ({
  AgentStatusGlyph: 'AgentStatusGlyph',
  AgentTeamCard: 'AgentTeamCard',
  SubagentsCard: 'SubagentsCard',
  formatSubagentStats: vi.fn(),
  formatTeamStats: vi.fn(),
}))
vi.mock('../src/screens/chat/timeline-dock', () => ({ TimelineDock: 'TimelineDock' }))
vi.mock('../src/screens/chat/codex-goal-controls', () => ({ CodexGoalControls: 'CodexGoalControls' }))

import { jobsFrom, todosFrom, useSessionJobsStream } from '../src/screens/chat/session-activity'

type MockStreamController = {
  stream: RemoteGatewayStream
  push: (frame: unknown) => void
  end: () => void
  fail: (error: Error) => void
  close: ReturnType<typeof vi.fn>
}

function createMockStream(): MockStreamController {
  const queue: Array<{ done: boolean; value?: unknown; error?: Error }> = []
  let waiter: ((item: { done: boolean; value?: unknown; error?: Error }) => void) | undefined
  let ended = false
  const close = vi.fn(async () => {
    end()
  })

  function deliver(item: { done: boolean; value?: unknown; error?: Error }) {
    if (waiter) {
      const resolve = waiter
      waiter = undefined
      resolve(item)
    } else {
      queue.push(item)
    }
  }

  function push(frame: unknown) {
    if (ended) return
    deliver({ done: false, value: frame })
  }

  function end() {
    if (ended) return
    ended = true
    deliver({ done: true })
  }

  function fail(error: Error) {
    if (ended) return
    ended = true
    deliver({ done: true, error })
  }

  const stream: RemoteGatewayStream = {
    close,
    [Symbol.asyncIterator]() {
      return {
        async next() {
          const item = queue.length > 0
            ? queue.shift()!
            : await new Promise<{ done: boolean; value?: unknown; error?: Error }>(resolve => {
                waiter = resolve
              })
          if (item.error) throw item.error
          if (item.done) return { done: true, value: undefined }
          return { done: false, value: item.value }
        },
      }
    },
  }

  return { stream, push, end, fail, close }
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve()
  }
}

describe('todosFrom', () => {
  it('filters malformed entries and keeps only valid todo statuses', () => {
    expect(todosFrom(undefined)).toEqual([])
    expect(todosFrom('not-an-array')).toEqual([])
    expect(todosFrom([
      null,
      [],
      { content: 123, status: 'pending' },
      { content: 'Unknown status', status: 'archived' },
      { content: 'Step 1', status: 'completed' },
      { content: 'Step 2', status: 'in_progress' },
      { content: 'Step 3', status: 'pending' },
    ])).toEqual([
      { content: 'Step 1', status: 'completed' },
      { content: 'Step 2', status: 'in_progress' },
      { content: 'Step 3', status: 'pending' },
    ])
  })
})

describe('jobsFrom', () => {
  it('filters by session ownership and sorts running/stopping jobs first by startedAt descending', () => {
    expect(jobsFrom(null, 'sess-a')).toEqual([])
    const parsed = jobsFrom([
      null,
      { id: 1, label: 'bad-id', status: 'running' },
      { id: 'bad-status', label: 'bad-status', status: 'queued' },
      { id: 'other-owner', label: 'other', owner: 'sess-b', status: 'running', startedAt: 999 },
      { id: 'done-new', label: 'done-new', owner: 'sess-a', status: 'completed', startedAt: 500 },
      { id: 'done-old', label: 'done-old', status: 'failed', startedAt: 100 },
      { id: 'done-no-ts', label: 'done-no-ts', status: 'killed' },
      { id: 'stop-mid', label: 'stop-mid', owner: 'sess-a', status: 'stopping', startedAt: 200 },
      { id: 'run-new', label: 'run-new', status: 'running', startedAt: 400 },
    ], 'sess-a')

    expect(parsed.map(job => job.id)).toEqual([
      'run-new',
      'stop-mid',
      'done-new',
      'done-old',
      'done-no-ts',
    ])
  })
})

describe('useSessionJobsStream', () => {
  beforeEach(() => {
    hookHarness.reset()
    vi.clearAllMocks()
  })

  afterEach(() => {
    hookHarness.reset()
  })

  it('keeps fallback jobs reference stable and does not re-subscribe when inline initialJobs changes', async () => {
    const streamCtrl = createMockStream()
    const watchJobs = vi.fn(async () => streamCtrl.stream)
    mocks.requireSessionTools.mockReturnValue({ watchJobs })

    let initialJobs: BackgroundJob[] | undefined
    const render = () => useSessionJobsStream('sess-1', 0, initialJobs, 'harness')

    const first = hookHarness.flush(render)
    const second = hookHarness.flush(render)
    expect(first.jobs).toBe(second.jobs)
    expect(first.jobs).toEqual([])
    expect(first.jobsLoading).toBe(true)
    expect(watchJobs).toHaveBeenCalledTimes(1)

    // Passing a new inline initialJobs array must not re-subscribe or abort the stream.
    initialJobs = [{ id: 'seed-1', label: 'Seed', status: 'running', startedAt: 10 }]
    hookHarness.flush(render)
    expect(watchJobs).toHaveBeenCalledTimes(1)
    expect(streamCtrl.close).not.toHaveBeenCalled()

    streamCtrl.push({
      type: 'rows',
      jobs: [
        { id: 'j-other', label: 'Other', owner: 'sess-2', status: 'running', startedAt: 99 },
        { id: 'j-done', label: 'Done', owner: 'sess-1', status: 'completed', startedAt: 20 },
        { id: 'j-run', label: 'Run', owner: 'sess-1', status: 'running', startedAt: 10 },
      ],
    })
    await flushMicrotasks()

    const updated = hookHarness.flush(render)
    expect(updated.jobsLoading).toBe(false)
    expect(updated.jobError).toBe(false)
    expect(updated.jobs.map(job => job.id)).toEqual(['j-run', 'j-done'])
  })

  it('aborts and closes watchJobs on session switch, connection generation change, and unmount', async () => {
    const streams: MockStreamController[] = []
    const signals: AbortSignal[] = []
    const watchJobs = vi.fn(async (_sessionId: string, signal: AbortSignal) => {
      const ctrl = createMockStream()
      streams.push(ctrl)
      signals.push(signal)
      return ctrl.stream
    })
    mocks.requireSessionTools.mockReturnValue({ watchJobs })

    let sessionId = 'sess-1'
    let generation = 0
    const render = () => useSessionJobsStream(sessionId, generation, undefined, 'harness')

    hookHarness.flush(render)
    await flushMicrotasks()
    expect(watchJobs).toHaveBeenCalledTimes(1)
    expect(signals[0]!.aborted).toBe(false)

    // Switch session: previous signal must abort and stream.close() must be called.
    sessionId = 'sess-2'
    hookHarness.flush(render)
    await flushMicrotasks()
    expect(signals[0]!.aborted).toBe(true)
    expect(streams[0]!.close).toHaveBeenCalledTimes(1)
    expect(watchJobs).toHaveBeenCalledTimes(2)
    expect(watchJobs).toHaveBeenLastCalledWith('sess-2', signals[1])

    // Late frames from the old session stream must not overwrite sess-2 state.
    streams[0]!.push({
      type: 'rows',
      jobs: [{ id: 'stale-job', label: 'Stale', owner: 'sess-1', status: 'running' }],
    })
    await flushMicrotasks()
    expect(hookHarness.flush(render).jobs).toEqual([])

    // Bump connectionGeneration: aborts sess-2 stream and opens a fresh one.
    generation = 1
    hookHarness.flush(render)
    await flushMicrotasks()
    expect(signals[1]!.aborted).toBe(true)
    expect(streams[1]!.close).toHaveBeenCalledTimes(1)
    expect(watchJobs).toHaveBeenCalledTimes(3)

    // Unmount: aborts active stream and calls stream.close().
    hookHarness.reset()
    await flushMicrotasks()
    expect(signals[2]!.aborted).toBe(true)
    expect(streams[2]!.close).toHaveBeenCalledTimes(1)
  })

  it('closes stream if unmount occurs while watchJobs promise is still pending', async () => {
    let resolveWatch: ((stream: RemoteGatewayStream) => void) | undefined
    let capturedSignal: AbortSignal | undefined
    const watchJobs = vi.fn((_sessionId: string, signal: AbortSignal) => {
      capturedSignal = signal
      return new Promise<RemoteGatewayStream>(resolve => {
        resolveWatch = resolve
      })
    })
    mocks.requireSessionTools.mockReturnValue({ watchJobs })

    hookHarness.flush(() => useSessionJobsStream('sess-pending', 0, undefined, 'harness'))
    expect(capturedSignal?.aborted).toBe(false)

    // Unmount before watchJobs resolves.
    hookHarness.reset()
    expect(capturedSignal?.aborted).toBe(true)

    const lateStream = createMockStream()
    resolveWatch!(lateStream.stream)
    await flushMicrotasks()
    expect(lateStream.close).toHaveBeenCalledTimes(1)
  })

  it('skips watchJobs for codex sessions and cancels an active harness stream when switching to codex', async () => {
    const streamCtrl = createMockStream()
    let capturedSignal: AbortSignal | undefined
    const watchJobs = vi.fn(async (_sessionId: string, signal: AbortSignal) => {
      capturedSignal = signal
      return streamCtrl.stream
    })
    mocks.requireSessionTools.mockReturnValue({ watchJobs })

    let backend: RemoteSession['backend'] = 'codex'
    const render = () => useSessionJobsStream('sess-codex', 0, undefined, backend)

    const codexState = hookHarness.flush(render)
    expect(codexState.jobsLoading).toBe(false)
    expect(codexState.jobs).toEqual([])
    expect(watchJobs).not.toHaveBeenCalled()

    backend = 'harness'
    hookHarness.flush(render)
    await flushMicrotasks()
    expect(watchJobs).toHaveBeenCalledTimes(1)
    expect(capturedSignal?.aborted).toBe(false)

    backend = 'codex'
    const afterSwitch = hookHarness.flush(render)
    await flushMicrotasks()
    expect(capturedSignal?.aborted).toBe(true)
    expect(streamCtrl.close).toHaveBeenCalledTimes(1)
    expect(afterSwitch.jobsLoading).toBe(false)
  })

  it('marks jobError on invalid roster frame and retries on refreshJobs', async () => {
    const firstStream = createMockStream()
    const secondStream = createMockStream()
    const watchJobs = vi.fn()
      .mockResolvedValueOnce(firstStream.stream)
      .mockResolvedValueOnce(secondStream.stream)
    mocks.requireSessionTools.mockReturnValue({ watchJobs })

    const render = () => useSessionJobsStream('sess-retry', 0, undefined, 'harness')
    hookHarness.flush(render)
    await flushMicrotasks()

    firstStream.push({ type: 'unexpected' })
    await flushMicrotasks()
    const errored = hookHarness.flush(render)
    expect(errored.jobError).toBe(true)
    expect(errored.jobsLoading).toBe(false)
    expect(firstStream.close).toHaveBeenCalledTimes(1)

    errored.refreshJobs()
    hookHarness.flush(render)
    await flushMicrotasks()
    expect(watchJobs).toHaveBeenCalledTimes(2)

    secondStream.push({
      type: 'rows',
      jobs: [{ id: 'j-recovered', label: 'Recovered', owner: 'sess-retry', status: 'running' }],
    })
    await flushMicrotasks()
    const recovered = hookHarness.flush(render)
    expect(recovered.jobError).toBe(false)
    expect(recovered.jobs.map(job => job.id)).toEqual(['j-recovered'])
  })
})
