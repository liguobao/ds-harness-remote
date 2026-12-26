import { afterEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { BotRemoteClient, type BotObject, type BotOperation, type BotState } from '../src/services/bot-catalog'
import type { ScheduleCreateRequest } from '../src/types'

const reactHarness = await vi.hoisted(async () => {
  const { createMountedHooks } = await import('./mounted-hooks')
  return createMountedHooks()
})

const storeMock = vi.hoisted(() => ({
  loadScheduleTasks: vi.fn<() => Promise<void>>(async () => undefined),
  createScheduleTask: vi.fn<(sessionId: string, req: ScheduleCreateRequest) => Promise<unknown>>(async () => ({ id: 'dev-1' })),
  deleteScheduleTask: vi.fn<(sessionId: string, id: string) => Promise<boolean>>(async () => true),
}))

vi.mock('react', () => ({
  useState: reactHarness.useState,
  useEffect: reactHarness.useEffect,
  useMemo: reactHarness.useMemo,
  useCallback: reactHarness.useCallback,
}))

vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  StyleSheet: {
    hairlineWidth: 1,
    create: <T extends Record<string, unknown>>(styles: T): T => styles,
  },
  Text: 'Text',
  TextInput: 'TextInput',
  View: 'View',
}))

vi.mock('lucide-react-native', () => ({
  ArrowUp: 'ArrowUp',
  CalendarClock: 'CalendarClock',
  FileText: 'FileText',
  Pause: 'Pause',
  Play: 'Play',
  Plus: 'Plus',
  Trash2: 'Trash2',
}))

vi.mock('../src/state/store', () => ({
  useAppStore: <T,>(selector: (store: typeof storeMock) => T): T => selector(storeMock),
}))

vi.mock('../src/ui/theme-context', () => ({
  useTheme: () => ({
    colors: {
      background: '#fff',
      grouped: '#f5f5f5',
      surface: '#fff',
      cardOpaque: '#fff',
      separator: '#ddd',
      ink: '#111',
      muted: '#666',
      primary: '#06f',
      primarySoft: '#e5f0ff',
      onPrimary: '#fff',
      white: '#fff',
      danger: '#d00',
      warning: '#c80',
    },
  }),
}))

vi.mock('../src/ui/use-themed-styles', () => ({
  useThemedStyles: () => ({}),
}))

vi.mock('../src/ui/components', () => ({
  Button: 'Button',
}))

import { useBotMemoryPanel } from '../src/screens/bot/memory-panel'
import { useBotSchedulesPanel } from '../src/screens/bot/schedules-panel'

function makeBotState(): BotState {
  return {
    mainBotId: 'bot-1',
    bots: [
      {
        id: 'bot-1',
        sessionId: 'sess-bot-1',
        parts: ['sess-bot-1-part'],
        name: 'Chief',
        role: 'Lead',
        instructions: '',
        model: 'openai/gpt-5',
        effort: '',
        main: true,
      },
    ],
    rooms: [
      {
        id: 'room-1',
        sessionId: 'sess-room-1',
        ownParts: [],
        name: 'Ops Room',
        members: ['bot-1'],
        notice: '',
        admin: '',
      },
    ],
    agents: [],
    exchangeTurns: {},
    btwCards: {},
    btwSupported: false,
    sideChats: {},
    activity: {},
    work: {
      bots: {},
      rooms: {},
      waiting: {},
      turns: {},
      steered: {},
    },
    questions: {},
    views: {},
    closedCards: {},
    imVia: {},
    connectorRequests: {},
    mailRequests: {},
    approvals: [],
    models: [],
  }
}

function makeClient(callImpl: (op: BotOperation, payload?: BotObject) => Promise<unknown>): {
  client: BotRemoteClient
  calls: Array<{ op: BotOperation; payload?: BotObject }>
} {
  const calls: Array<{ op: BotOperation; payload?: BotObject }> = []
  const client = new BotRemoteClient(
    async ({ endpoint, payload }) => {
      const normalizedPayload = payload ?? undefined
      calls.push({ op: endpoint, payload: normalizedPayload })
      const value = await callImpl(endpoint, normalizedPayload)
      return { status: 200, json: { ok: true, value } }
    },
    async () => [],
    () => undefined,
  )
  return { client, calls }
}

afterEach(() => {
  reactHarness.unmountAll()
  vi.clearAllMocks()
})

describe('useBotSchedulesPanel controller behavior', () => {
  it('handles initial RPC load, schedule creation with fallback, pause toggle, and two-step delete confirmation', async () => {
    const resetMocks = () => {
      reactHarness.unmountAll()
      vi.clearAllMocks()
    }

    await runScenarios(
      [
        {
          name: 'loads schedules on mount and creates a schedule via RPC',
          run: async () => {
            const onChanged = vi.fn()
            const { client, calls } = makeClient(async op => {
              if (op === 'schedules') {
                return {
                  available: true,
                  canPause: true,
                  tasks: [{ id: 'sched-1', sessionId: 'sess-bot-1', botId: 'bot-1', title: 'Morning', status: 'active' }],
                }
              }
              return { ok: true }
            })

            const inst = reactHarness.mount(() =>
              useBotSchedulesPanel({ state: makeBotState(), client, onChanged }),
            )
            await vi.waitFor(() => {
              expect(inst.result?.loading).toBe(false)
            })

            expect(inst.result?.available).toBe(true)
            expect(inst.result?.canPause).toBe(true)
            expect(inst.result?.filteredTasks).toHaveLength(1)

            reactHarness.act(() => {
              inst.result?.setCreating(true)
              inst.result?.setTitle('Daily Digest')
              inst.result?.setPrompt('Send summary')
            })

            await inst.result?.handleCreate()

            const createCall = calls.find(c => c.op === 'schedule-create')
            expect(createCall?.payload).toMatchObject({
              target: 'bot-1',
              title: 'Daily Digest',
              prompt: 'Send summary',
            })
            expect(storeMock.createScheduleTask).not.toHaveBeenCalled()
            expect(storeMock.loadScheduleTasks).toHaveBeenCalledTimes(1)
            expect(onChanged).toHaveBeenCalledTimes(1)
            expect(inst.result?.creating).toBe(false)
            expect(inst.result?.title).toBe('')
            expect(inst.result?.prompt).toBe('')
          },
        },
        {
          name: 'falls back to useAppStore.createScheduleTask when schedule-create RPC fails',
          run: async () => {
            const onChanged = vi.fn()
            const { client } = makeClient(async op => {
              if (op === 'schedules') return { available: true, canPause: false, tasks: [] }
              if (op === 'schedule-create') throw new Error('rpc unsupported')
              return { ok: true }
            })

            const inst = reactHarness.mount(() =>
              useBotSchedulesPanel({ state: makeBotState(), client, onChanged }),
            )
            await vi.waitFor(() => {
              expect(inst.result?.loading).toBe(false)
            })

            reactHarness.act(() => {
              inst.result?.setTitle('Fallback Task')
              inst.result?.setPrompt('Check status')
            })
            await inst.result?.handleCreate()

            expect(storeMock.createScheduleTask).toHaveBeenCalledTimes(1)
            expect(storeMock.createScheduleTask.mock.calls[0]?.[0]).toBe('sess-bot-1')
            expect(storeMock.loadScheduleTasks).toHaveBeenCalledTimes(1)
            expect(onChanged).toHaveBeenCalledTimes(1)
            expect(inst.result?.error).toBeNull()
          },
        },
        {
          name: 'toggles pause via schedule-pause RPC with inverted active flag',
          run: async () => {
            const onChanged = vi.fn()
            const task: BotObject = { id: 'sched-2', sessionId: 'sess-bot-1', status: 'paused' }
            const { client, calls } = makeClient(async op => {
              if (op === 'schedules') return { available: true, canPause: true, tasks: [task] }
              return { ok: true }
            })

            const inst = reactHarness.mount(() =>
              useBotSchedulesPanel({ state: makeBotState(), client, onChanged }),
            )
            await vi.waitFor(() => {
              expect(inst.result?.loading).toBe(false)
            })

            await inst.result?.handleTogglePause(task)

            expect(calls.find(c => c.op === 'schedule-pause')?.payload).toEqual({
              sessionId: 'sess-bot-1',
              id: 'sched-2',
              active: true,
            })
            expect(onChanged).toHaveBeenCalledTimes(1)
          },
        },
        {
          name: 'requires two-step delete confirmation and falls back to deleteScheduleTask when RPC fails',
          run: async () => {
            const onChanged = vi.fn()
            const task: BotObject = { id: 'sched-3', sessionId: 'sess-bot-1', status: 'active' }
            const { client, calls } = makeClient(async op => {
              if (op === 'schedules') return { available: true, canPause: false, tasks: [task] }
              if (op === 'schedule-delete') throw new Error('delete failed')
              return { ok: true }
            })

            const inst = reactHarness.mount(() =>
              useBotSchedulesPanel({ state: makeBotState(), client, onChanged }),
            )
            await vi.waitFor(() => {
              expect(inst.result?.loading).toBe(false)
            })

            // First click arms confirmation without issuing RPC or store delete
            await inst.result?.handleDelete(task)
            expect(inst.result?.confirmDeleteKey).toBe('sess-bot-1:sched-3')
            expect(calls.filter(c => c.op === 'schedule-delete')).toHaveLength(0)
            expect(storeMock.deleteScheduleTask).not.toHaveBeenCalled()

            // Second click confirms and falls back to store delete
            await inst.result?.handleDelete(task)
            expect(inst.result?.confirmDeleteKey).toBeNull()
            expect(calls.filter(c => c.op === 'schedule-delete')).toHaveLength(1)
            expect(storeMock.deleteScheduleTask).toHaveBeenCalledWith('sess-bot-1', 'sched-3')
            expect(storeMock.loadScheduleTasks).toHaveBeenCalledTimes(1)
            expect(onChanged).toHaveBeenCalledTimes(1)
          },
        },
      ],
      resetMocks,
    )
  })
})

describe('useBotMemoryPanel controller behavior', () => {
  it('fetches memory-view once per owner/client identity and handles ask and forget mutations without fetch loops', async () => {
    const resetMocks = () => {
      reactHarness.unmountAll()
      vi.clearAllMocks()
    }

    await runScenarios(
      [
        {
          name: 'issues exactly one memory-view RPC on mount and stays stable across re-renders until owner changes',
          run: async () => {
            const { client, calls } = makeClient(async () => ({
              entries: [{ text: 'Prefers concise summaries', scope: 'own', topic: 'style' }],
              summary: { text: 'Concise style' },
            }))

            let ownerId = 'bot-1'
            let isGroup = false
            const inst = reactHarness.mount(() =>
              useBotMemoryPanel({ ownerId, isGroup, client }),
            )
            await vi.waitFor(() => {
              expect(inst.result?.loading).toBe(false)
            })

            expect(calls).toEqual([{ op: 'memory-view', payload: { botId: 'bot-1' } }])
            expect(inst.result?.summaryText).toBe('Concise style')
            expect(inst.result?.entries).toHaveLength(1)

            // Trigger multiple re-renders with identical primitive props: must NOT re-fetch
            reactHarness.triggerRender(inst)
            reactHarness.triggerRender(inst)
            expect(calls).toHaveLength(1)

            // Changing ownerId/isGroup triggers a single new fetch with roomId payload
            ownerId = 'room-1'
            isGroup = true
            reactHarness.triggerRender(inst)
            await vi.waitFor(() => {
              expect(calls).toHaveLength(2)
              expect(inst.result?.loading).toBe(false)
            })
            expect(calls).toEqual([
              { op: 'memory-view', payload: { botId: 'bot-1' } },
              { op: 'memory-view', payload: { roomId: 'room-1' } },
            ])
          },
        },
        {
          name: 'memory-ask uses returned view without redundant reload and memory-forget reloads when view is absent',
          run: async () => {
            const factA: BotObject = { text: 'Fact A', scope: 'own', topic: 'general' }
            const factB: BotObject = { text: 'Fact B', scope: 'own', topic: 'general' }
            let memoryViewCount = 0
            const { client, calls } = makeClient(async op => {
              if (op === 'memory-view') {
                memoryViewCount += 1
                if (memoryViewCount === 1) {
                  return { entries: [factA], summary: { text: 'Summary A' } }
                }
                return { entries: [factB], summary: { text: 'Summary B' } }
              }
              if (op === 'memory-ask') {
                return {
                  reply: 'Remembered Fact B',
                  view: {
                    entries: [factA, factB],
                    summary: { text: 'Summary A+B' },
                  },
                }
              }
              if (op === 'memory-forget') {
                return { ok: true }
              }
              return {}
            })

            const inst = reactHarness.mount(() =>
              useBotMemoryPanel({ ownerId: 'bot-1', isGroup: false, client }),
            )
            await vi.waitFor(() => {
              expect(inst.result?.loading).toBe(false)
            })
            expect(calls.filter(c => c.op === 'memory-view')).toHaveLength(1)
            expect(inst.result?.entries).toEqual([factA])
            expect(inst.result?.summaryText).toBe('Summary A')

            // Set ask draft and invoke submitAsk directly on the controller
            reactHarness.act(() => {
              inst.result?.setAskDraft('Remember Fact B')
            })
            await inst.result?.submitAsk()

            expect(calls.find(c => c.op === 'memory-ask')?.payload).toEqual({
              botId: 'bot-1',
              text: 'Remember Fact B',
            })
            // Because memory-ask returned `view`, no extra memory-view reload is triggered
            expect(calls.filter(c => c.op === 'memory-view')).toHaveLength(1)
            expect(inst.result?.asking).toBe(false)
            expect(inst.result?.askDraft).toBe('')
            expect(inst.result?.replyText).toBe('Remembered Fact B')
            expect(inst.result?.entries).toEqual([factA, factB])
            expect(inst.result?.summaryText).toBe('Summary A+B')

            // Switch tab and invoke removeEntry directly on the controller
            reactHarness.act(() => {
              inst.result?.setTab('entries')
            })
            expect(inst.result?.tab).toBe('entries')

            await inst.result?.removeEntry(factA)

            expect(calls.find(c => c.op === 'memory-forget')?.payload).toEqual({
              botId: 'bot-1',
              scope: 'own',
              topic: 'general',
              text: 'Fact A',
            })
            // Because memory-forget did not return view/entries, it awaits a single memory-view reload
            expect(calls.filter(c => c.op === 'memory-view')).toHaveLength(2)
            expect(inst.result?.loading).toBe(false)
            expect(inst.result?.entries).toEqual([factB])
            expect(inst.result?.summaryText).toBe('Summary B')
          },
        },
      ],
      resetMocks,
    )
  })
})
