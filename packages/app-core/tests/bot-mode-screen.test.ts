import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHookHarness } from './hook-harness'
import type { BotEntry, BotRoom, BotState } from '../src/services/bot-catalog'
import type { BotPerform } from '../src/screens/bot/editor'

const hookHarness = vi.hoisted(() => ({
  current: null as ReturnType<typeof createHookHarness> | null,
}))

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useCallback: ((fn: (...args: never[]) => unknown, deps: readonly unknown[]) =>
      hookHarness.current!.useCallback(fn, deps)) as typeof actual.useCallback,
    useEffect: (...args: Parameters<typeof actual.useEffect>) => hookHarness.current!.useEffect(...args),
    useMemo: (...args: Parameters<typeof actual.useMemo>) => hookHarness.current!.useMemo(...args),
    useRef: (...args: Parameters<typeof actual.useRef>) => hookHarness.current!.useRef(...args),
    useState: ((initial?: unknown) =>
      hookHarness.current!.useState(initial)) as typeof actual.useState,
  }
})

const mocks = vi.hoisted(() => ({
  alert: vi.fn(),
  copyText: vi.fn(() => Promise.resolve(true)),
}))

vi.mock('lucide-react-native', () => ({
  ArrowLeftRight: 'ArrowLeftRight',
  Copy: 'Copy',
  Info: 'Info',
  Pencil: 'Pencil',
  Plus: 'Plus',
  Square: 'Square',
  Trash2: 'Trash2',
}))

vi.mock('../src/ui/alert', () => ({
  Alert: { alert: mocks.alert },
}))

vi.mock('../src/ui/copy-text', () => ({
  copyText: mocks.copyText,
}))

import { runBotConversationEnterMotion } from '../src/screens/bot/bot-mode-motion'
import { buildBotHeaderMoreActions } from '../src/screens/bot/bot-mode-header-actions'
import { useBotSelectionSync } from '../src/screens/bot/use-bot-selection-sync'

function makeBot(overrides: Partial<BotEntry> = {}): BotEntry {
  return {
    id: 'bot-1',
    sessionId: 'session-1',
    name: 'Alpha',
    role: 'assistant',
    instructions: '',
    model: 'deepseek-chat',
    effort: 'medium',
    main: false,
    ...overrides,
  }
}

function makeRoom(overrides: Partial<BotRoom> = {}): BotRoom {
  return {
    id: 'room-1',
    sessionId: 'room-session-1',
    name: 'War Room',
    members: ['bot-1'],
    notice: '',
    admin: 'bot-1',
    ...overrides,
  }
}

function makeState(overrides: Partial<BotState> = {}): BotState {
  return {
    bots: [makeBot({ id: 'bot-main', main: true }), makeBot({ id: 'bot-2', main: false })],
    rooms: [makeRoom()],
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
    ...overrides,
  }
}

afterEach(() => {
  hookHarness.current?.reset()
  hookHarness.current = null
  vi.clearAllMocks()
})

describe('runBotConversationEnterMotion', () => {
  it('sets value to 1 immediately without starting timing when selectedId is undefined or reduceMotion is enabled', () => {
    const setValue = vi.fn()
    const stopAnimation = vi.fn()
    const startTiming = vi.fn()

    const noSelectionCleanup = runBotConversationEnterMotion(
      { setValue, stopAnimation },
      startTiming,
      undefined,
      false,
    )
    expect(noSelectionCleanup).toBeUndefined()
    expect(stopAnimation).toHaveBeenCalledTimes(1)
    expect(setValue).toHaveBeenCalledWith(1)
    expect(startTiming).not.toHaveBeenCalled()

    vi.clearAllMocks()

    const reducedCleanup = runBotConversationEnterMotion(
      { setValue, stopAnimation },
      startTiming,
      'bot-1',
      true,
    )
    expect(reducedCleanup).toBeUndefined()
    expect(stopAnimation).toHaveBeenCalledTimes(1)
    expect(setValue).toHaveBeenCalledWith(1)
    expect(startTiming).not.toHaveBeenCalled()
  })

  it('starts from 0 and snaps to 1 on external interruption, while leaving normal completion alone', () => {
    const setValue = vi.fn()
    const stopAnimation = vi.fn()
    const stop = vi.fn()
    let onDone: ((result: { finished: boolean }) => void) | undefined

    const cleanup = runBotConversationEnterMotion(
      { setValue, stopAnimation },
      cb => {
        onDone = cb
        return { stop }
      },
      'bot-1',
      false,
    )

    expect(cleanup).toBeTypeOf('function')
    expect(stopAnimation).toHaveBeenCalledTimes(1)
    expect(setValue).toHaveBeenCalledWith(0)

    onDone?.({ finished: true })
    expect(setValue).toHaveBeenCalledTimes(1)

    onDone?.({ finished: false })
    expect(setValue).toHaveBeenCalledTimes(2)
    expect(setValue).toHaveBeenLastCalledWith(1)
  })

  it('stops animation and snaps to 1 on cleanup without double-setting when stop invokes onDone', () => {
    const setValue = vi.fn()
    const stopAnimation = vi.fn()
    let onDone: ((result: { finished: boolean }) => void) | undefined
    const stop = vi.fn(() => {
      onDone?.({ finished: false })
    })

    const cleanup = runBotConversationEnterMotion(
      { setValue, stopAnimation },
      cb => {
        onDone = cb
        return { stop }
      },
      'bot-1',
      false,
    )

    expect(setValue).toHaveBeenCalledTimes(1)
    cleanup?.()
    expect(stop).toHaveBeenCalledTimes(1)
    expect(setValue).toHaveBeenCalledTimes(2)
    expect(setValue).toHaveBeenLastCalledWith(1)
  })
})

describe('buildBotHeaderMoreActions', () => {
  it('returns an empty list when neither bot nor room is selected', () => {
    const actions = buildBotHeaderMoreActions({
      state: makeState(),
      busy: false,
      setDetailsOpen: vi.fn(),
      setEditor: vi.fn(),
      perform: vi.fn(() => Promise.resolve({ ok: true })),
    })
    expect(actions).toEqual([])
  })

  it('protects the sole main bot from main-removal and deletion while exposing other bot actions', () => {
    const mainBot = makeBot({ id: 'bot-main', main: true })
    const state = makeState({ bots: [mainBot] })
    const setDetailsOpen = vi.fn()
    const setEditor = vi.fn()
    const perform = vi.fn<BotPerform>(() => Promise.resolve({ ok: true }))

    const actions = buildBotHeaderMoreActions({
      bot: mainBot,
      state,
      selectedId: mainBot.id,
      busy: false,
      setDetailsOpen,
      setEditor,
      perform,
    })

    expect(actions.map(action => action.key)).toEqual(['profile', 'new-session', 'edit', 'copy-id'])

    actions.find(a => a.key === 'profile')?.onPress()
    expect(setDetailsOpen).toHaveBeenCalledWith(true)

    actions.find(a => a.key === 'new-session')?.onPress()
    expect(perform).toHaveBeenCalledWith('bot-new-part', { botId: 'bot-main' })

    actions.find(a => a.key === 'edit')?.onPress()
    expect(setEditor).toHaveBeenCalledWith({ kind: 'bot', id: 'bot-main' })

    actions.find(a => a.key === 'copy-id')?.onPress()
    expect(mocks.copyText).toHaveBeenCalledWith('bot-main')
  })

  it('allows main toggle and confirmed deletion when multiple main bots exist and respects parallelSessionsSupported=false', () => {
    const mainA = makeBot({ id: 'bot-a', main: true })
    const mainB = makeBot({ id: 'bot-b', main: true })
    const state = makeState({
      bots: [mainA, mainB],
      parallelSessionsSupported: false,
    })
    const perform = vi.fn<BotPerform>(() => Promise.resolve({ ok: true }))

    const actions = buildBotHeaderMoreActions({
      bot: mainA,
      state,
      selectedId: mainA.id,
      busy: false,
      setDetailsOpen: vi.fn(),
      setEditor: vi.fn(),
      perform,
    })

    expect(actions.map(action => action.key)).toEqual(['profile', 'edit', 'main', 'copy-id', 'delete'])

    actions.find(a => a.key === 'main')?.onPress()
    expect(perform).toHaveBeenCalledWith('set-main', { id: 'bot-a', main: false })

    const deleteAction = actions.find(a => a.key === 'delete')
    expect(deleteAction?.danger).toBe(true)
    deleteAction?.onPress()
    expect(mocks.alert).toHaveBeenCalledTimes(1)
    const buttons = mocks.alert.mock.calls[0]?.[2] as Array<{ style?: string; onPress?: () => void }>
    buttons.find(btn => btn.style === 'destructive')?.onPress?.()
    expect(perform).toHaveBeenCalledWith('delete-bot', { id: 'bot-a' })
  })

  it('disables mutating actions when readOnly or busy while keeping profile and copy-id enabled', () => {
    const secondaryBot = makeBot({ id: 'bot-2', main: false })
    const readOnlyState = makeState({ readOnly: 'host-read-only' })

    const readOnlyActions = buildBotHeaderMoreActions({
      bot: secondaryBot,
      state: readOnlyState,
      selectedId: secondaryBot.id,
      busy: false,
      setDetailsOpen: vi.fn(),
      setEditor: vi.fn(),
      perform: vi.fn(() => Promise.resolve({ ok: true })),
    })

    for (const action of readOnlyActions) {
      if (action.key === 'profile' || action.key === 'copy-id') {
        expect(action.disabled).toBeFalsy()
      } else {
        expect(action.disabled).toBe(true)
      }
    }

    const busyActions = buildBotHeaderMoreActions({
      bot: secondaryBot,
      state: makeState({ readOnly: undefined }),
      selectedId: secondaryBot.id,
      busy: true,
      setDetailsOpen: vi.fn(),
      setEditor: vi.fn(),
      perform: vi.fn(() => Promise.resolve({ ok: true })),
    })

    for (const action of busyActions) {
      if (action.key === 'profile' || action.key === 'copy-id') {
        expect(action.disabled).toBeFalsy()
      } else {
        expect(action.disabled).toBe(true)
      }
    }
  })

  it('builds room-specific stop and delete actions without bot-only actions', () => {
    const room = makeRoom({ id: 'room-42' })
    const state = makeState({ rooms: [room] })
    const setEditor = vi.fn()
    const perform = vi.fn<BotPerform>(() => Promise.resolve({ ok: true }))

    const actions = buildBotHeaderMoreActions({
      room,
      state,
      selectedId: room.id,
      busy: false,
      setDetailsOpen: vi.fn(),
      setEditor,
      perform,
    })

    expect(actions.map(action => action.key)).toEqual(['profile', 'edit', 'stop-room', 'copy-id', 'delete'])

    actions.find(a => a.key === 'edit')?.onPress()
    expect(setEditor).toHaveBeenCalledWith({ kind: 'room', id: 'room-42' })

    actions.find(a => a.key === 'stop-room')?.onPress()
    expect(perform).toHaveBeenCalledWith('stop-room-work', { roomId: 'room-42' })

    actions.find(a => a.key === 'copy-id')?.onPress()
    expect(mocks.copyText).toHaveBeenCalledWith('room-42')

    actions.find(a => a.key === 'delete')?.onPress()
    const buttons = mocks.alert.mock.calls[0]?.[2] as Array<{ style?: string; onPress?: () => void }>
    buttons.find(btn => btn.style === 'destructive')?.onPress?.()
    expect(perform).toHaveBeenCalledWith('delete-room', { id: 'room-42' })
  })
})

describe('useBotSelectionSync', () => {
  it('syncs initial prop selection into store and reflects propSelectedId immediately on mount', () => {
    const harness = createHookHarness()
    hookHarness.current = harness
    const setSelectedId = vi.fn()
    const onSelect = vi.fn()

    const first = harness.runRender(() =>
      useBotSelectionSync({
        propSelectedId: 'bot-a',
        storeSelectedId: undefined,
        setSelectedId,
        onSelect,
      }),
    )

    expect(first.selectedId).toBe('bot-a')
    expect(setSelectedId).toHaveBeenCalledWith('bot-a')
    expect(onSelect).not.toHaveBeenCalled()

    setSelectedId.mockClear()
    const settled = harness.runRender(() =>
      useBotSelectionSync({
        propSelectedId: 'bot-a',
        storeSelectedId: 'bot-a',
        setSelectedId,
        onSelect,
      }),
    )
    expect(settled.selectedId).toBe('bot-a')
    expect(setSelectedId).not.toHaveBeenCalled()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('emits store selection to parent on mount when propSelectedId is undefined', () => {
    const harness = createHookHarness()
    hookHarness.current = harness
    const setSelectedId = vi.fn()
    const onSelect = vi.fn()

    const first = harness.runRender(() =>
      useBotSelectionSync({
        propSelectedId: undefined,
        storeSelectedId: 'bot-stored',
        setSelectedId,
        onSelect,
      }),
    )

    expect(first.selectedId).toBe('bot-stored')
    expect(onSelect).toHaveBeenCalledWith('bot-stored')
    expect(setSelectedId).not.toHaveBeenCalled()

    onSelect.mockClear()
    const acked = harness.runRender(() =>
      useBotSelectionSync({
        propSelectedId: 'bot-stored',
        storeSelectedId: 'bot-stored',
        setSelectedId,
        onSelect,
      }),
    )
    expect(acked.selectedId).toBe('bot-stored')
    expect(setSelectedId).not.toHaveBeenCalled()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('propagates store-initiated changes to onSelect and absorbs matching prop acknowledgement without bouncing', () => {
    const harness = createHookHarness()
    hookHarness.current = harness
    const setSelectedId = vi.fn()
    const onSelect = vi.fn()

    harness.runRender(() =>
      useBotSelectionSync({
        propSelectedId: 'bot-1',
        storeSelectedId: 'bot-1',
        setSelectedId,
        onSelect,
      }),
    )

    const afterStoreChange = harness.runRender(() =>
      useBotSelectionSync({
        propSelectedId: 'bot-1',
        storeSelectedId: 'bot-2',
        setSelectedId,
        onSelect,
      }),
    )
    expect(afterStoreChange.selectedId).toBe('bot-2')
    expect(onSelect).toHaveBeenCalledWith('bot-2')
    expect(setSelectedId).not.toHaveBeenCalled()

    onSelect.mockClear()
    const afterPropAck = harness.runRender(() =>
      useBotSelectionSync({
        propSelectedId: 'bot-2',
        storeSelectedId: 'bot-2',
        setSelectedId,
        onSelect,
      }),
    )
    expect(afterPropAck.selectedId).toBe('bot-2')
    expect(setSelectedId).not.toHaveBeenCalled()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('re-asserts pending external prop target until store catches up and handles direct handleSelect cleanly', () => {
    const harness = createHookHarness()
    hookHarness.current = harness
    const setSelectedId = vi.fn()
    const onSelect = vi.fn()

    harness.runRender(() =>
      useBotSelectionSync({
        propSelectedId: 'bot-1',
        storeSelectedId: 'bot-1',
        setSelectedId,
        onSelect,
      }),
    )

    // External prop change to bot-2 before store updates
    const propUpdated = harness.runRender(() =>
      useBotSelectionSync({
        propSelectedId: 'bot-2',
        storeSelectedId: 'bot-1',
        setSelectedId,
        onSelect,
      }),
    )
    expect(propUpdated.selectedId).toBe('bot-2')
    expect(setSelectedId).toHaveBeenCalledWith('bot-2')
    expect(onSelect).not.toHaveBeenCalled()

    // Unrelated rerender before store catches up re-asserts pending store target
    setSelectedId.mockClear()
    harness.runRender(() =>
      useBotSelectionSync({
        propSelectedId: 'bot-2',
        storeSelectedId: 'bot-1',
        setSelectedId,
        onSelect: vi.fn(),
      }),
    )
    expect(setSelectedId).toHaveBeenCalledWith('bot-2')

    // Store catches up -> pending target cleared
    setSelectedId.mockClear()
    const synced = harness.runRender(() =>
      useBotSelectionSync({
        propSelectedId: 'bot-2',
        storeSelectedId: 'bot-2',
        setSelectedId,
        onSelect,
      }),
    )
    expect(synced.selectedId).toBe('bot-2')
    expect(setSelectedId).not.toHaveBeenCalled()

    // User selects bot-3 via handleSelect
    synced.handleSelect('bot-3')
    expect(setSelectedId).toHaveBeenCalledWith('bot-3')
    expect(onSelect).toHaveBeenCalledWith('bot-3')

    setSelectedId.mockClear()
    onSelect.mockClear()
    // Store updates first, then prop ack arrives
    harness.runRender(() =>
      useBotSelectionSync({
        propSelectedId: 'bot-2',
        storeSelectedId: 'bot-3',
        setSelectedId,
        onSelect,
      }),
    )
    onSelect.mockClear()
    const acked = harness.runRender(() =>
      useBotSelectionSync({
        propSelectedId: 'bot-3',
        storeSelectedId: 'bot-3',
        setSelectedId,
        onSelect,
      }),
    )
    expect(acked.selectedId).toBe('bot-3')
    expect(setSelectedId).not.toHaveBeenCalled()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('re-emits latest store selection when a stale prop ack drains the ack queue while store moved on', () => {
    const harness = createHookHarness()
    hookHarness.current = harness
    const setSelectedId = vi.fn()
    const onSelect = vi.fn()

    harness.runRender(() =>
      useBotSelectionSync({
        propSelectedId: 'bot-1',
        storeSelectedId: 'bot-1',
        setSelectedId,
        onSelect,
      }),
    )

    // Store moves to bot-2 -> enqueues ack 'bot-2'
    harness.runRender(() =>
      useBotSelectionSync({
        propSelectedId: 'bot-1',
        storeSelectedId: 'bot-2',
        setSelectedId,
        onSelect,
      }),
    )
    expect(onSelect).toHaveBeenCalledWith('bot-2')

    // Store moves to bot-3 before prop acks bot-2 -> enqueues ack 'bot-3'
    onSelect.mockClear()
    harness.runRender(() =>
      useBotSelectionSync({
        propSelectedId: 'bot-1',
        storeSelectedId: 'bot-3',
        setSelectedId,
        onSelect,
      }),
    )
    expect(onSelect).toHaveBeenCalledWith('bot-3')

    // Prop catches up to stale 'bot-2' (ackIdx = 0, still has 'bot-3' queued) -> should NOT overwrite store
    onSelect.mockClear()
    const midAck = harness.runRender(() =>
      useBotSelectionSync({
        propSelectedId: 'bot-2',
        storeSelectedId: 'bot-3',
        setSelectedId,
        onSelect,
      }),
    )
    expect(midAck.selectedId).toBe('bot-3')
    expect(setSelectedId).not.toHaveBeenCalled()
    expect(onSelect).not.toHaveBeenCalled()

    // Final ack arrives for 'bot-3'
    const finalAck = harness.runRender(() =>
      useBotSelectionSync({
        propSelectedId: 'bot-3',
        storeSelectedId: 'bot-3',
        setSelectedId,
        onSelect,
      }),
    )
    expect(finalAck.selectedId).toBe('bot-3')
    expect(setSelectedId).not.toHaveBeenCalled()
    expect(onSelect).not.toHaveBeenCalled()
  })
})
