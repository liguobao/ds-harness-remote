import { afterEach, describe, expect, it, vi } from 'vitest'

type EffectSlot = {
  fn: () => void | (() => void)
  deps: readonly unknown[] | undefined
  pending: boolean
  cleanup?: () => void
}

type MemoSlot = {
  value: unknown
  deps: readonly unknown[] | undefined
}

type HookInstance<T> = {
  render: () => T
  result: T | undefined
  states: unknown[]
  refs: Array<{ current: unknown }>
  effects: Array<EffectSlot | undefined>
  memos: Array<MemoSlot | undefined>
  mounted: boolean
  dirty: boolean
}

const reactHarness = vi.hoisted(() => {
  const instances: Array<HookInstance<unknown>> = []
  let activeInstance: HookInstance<unknown> | null = null
  let stateIndex = 0
  let refIndex = 0
  let effectIndex = 0
  let memoIndex = 0
  let batchDepth = 0

  function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
    return prev === undefined
      || next === undefined
      || prev.length !== next.length
      || next.some((dep, i) => !Object.is(dep, prev[i]))
  }

  function requireInstance(hookName: string): HookInstance<unknown> {
    if (activeInstance === null) {
      throw new Error(`${hookName} called outside render`)
    }
    return activeInstance
  }

  function flush() {
    for (let pass = 0; pass < 50; pass += 1) {
      let didWork = false
      for (const inst of [...instances]) {
        if (!inst.mounted || !inst.dirty) continue
        didWork = true
        inst.dirty = false
        activeInstance = inst
        stateIndex = 0
        refIndex = 0
        effectIndex = 0
        memoIndex = 0
        try {
          inst.result = inst.render()
        } finally {
          activeInstance = null
        }
      }
      for (const inst of [...instances]) {
        if (!inst.mounted) continue
        for (const slot of inst.effects) {
          if (!slot || !slot.pending) continue
          didWork = true
          slot.pending = false
          const prevCleanup = slot.cleanup
          slot.cleanup = undefined
          prevCleanup?.()
          const cleanup = slot.fn()
          slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined
        }
      }
      if (!didWork) return
    }
    throw new Error('Hook harness exceeded maximum flush iterations')
  }

  function mount<P, T>(hook: (props: P) => T, initialProps: P) {
    let props = initialProps
    const inst: HookInstance<T> = {
      render: () => hook(props),
      result: undefined,
      states: [],
      refs: [],
      effects: [],
      memos: [],
      mounted: true,
      dirty: true,
    }
    instances.push(inst as HookInstance<unknown>)
    flush()
    return {
      get current(): T {
        return inst.result as T
      },
      rerender(nextProps: P) {
        props = nextProps
        inst.dirty = true
        flush()
      },
      unmount() {
        if (!inst.mounted) return
        inst.mounted = false
        for (const slot of inst.effects) {
          slot?.cleanup?.()
          if (slot) slot.cleanup = undefined
        }
        const idx = instances.indexOf(inst as HookInstance<unknown>)
        if (idx >= 0) instances.splice(idx, 1)
      },
    }
  }

  function reset() {
    for (const inst of [...instances]) {
      inst.mounted = false
      for (const slot of inst.effects) {
        slot?.cleanup?.()
        if (slot) slot.cleanup = undefined
      }
    }
    instances.length = 0
    activeInstance = null
  }

  return {
    mount,
    reset,
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const inst = requireInstance('useState')
      const idx = stateIndex++
      if (!(idx in inst.states)) {
        inst.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = inst.states[idx] as T
        const value = typeof next === 'function' ? (next as (p: T) => T)(prev) : next
        if (Object.is(prev, value)) return
        inst.states[idx] = value
        inst.dirty = true
        if (batchDepth === 0) flush()
      }
      return [inst.states[idx] as T, setState]
    },
    useRef<T>(initial: T): { current: T } {
      const inst = requireInstance('useRef')
      const idx = refIndex++
      if (!(idx in inst.refs)) {
        inst.refs[idx] = { current: initial }
      }
      return inst.refs[idx] as { current: T }
    },
    useEffect(fn: () => void | (() => void), deps?: readonly unknown[]) {
      const inst = requireInstance('useEffect')
      const idx = effectIndex++
      const prev = inst.effects[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        inst.effects[idx] = { fn, deps, pending: true, cleanup: prev?.cleanup }
      }
    },
    useMemo<T>(factory: () => T, deps?: readonly unknown[]): T {
      const inst = requireInstance('useMemo')
      const idx = memoIndex++
      const prev = inst.memos[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory()
        inst.memos[idx] = { value, deps }
        return value
      }
      return prev.value as T
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]): T {
      return reactHarness.useMemo(() => fn, deps)
    },
    batch<T>(fn: () => T): T {
      batchDepth += 1
      try {
        return fn()
      } finally {
        batchDepth -= 1
        if (batchDepth === 0) flush()
      }
    },
  }
})

const browseMemoryState = vi.hoisted(() => {
  const entries: Record<string, { draft?: string; groupRounds?: Record<string, unknown[]> }> = {}
  return {
    entries,
    reset() {
      for (const key of Object.keys(entries)) delete entries[key]
    },
  }
})

const stageBotImageMock = vi.hoisted(() => vi.fn(async () => 'img-id-1'))
const stageBotFileMock = vi.hoisted(() => vi.fn(async () => 'file-id-1'))

vi.mock('react', () => ({
  createContext: (defaultValue: unknown) => ({ _currentValue: defaultValue, Provider: 'Provider' }),
  useContext: (ctx: { _currentValue?: unknown }) => ctx?._currentValue,
  useState: reactHarness.useState,
  useRef: reactHarness.useRef,
  useEffect: reactHarness.useEffect,
  useMemo: reactHarness.useMemo,
  useCallback: reactHarness.useCallback,
}))

vi.mock('react-native', () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  Platform: { OS: 'ios' },
}))

vi.mock('lucide-react-native', () => ({
  Users: 'Users',
}))

vi.mock('expo-modules-core', () => ({
  requireNativeModule: () => ({}),
  requireOptionalNativeModule: () => null,
}))
vi.mock('expo-localization', () => ({
  getLocales: () => [{ languageTag: 'en-US' }],
}))

vi.mock('expo-application', () => ({}))
vi.mock('expo-crypto', () => ({}))
vi.mock('expo-device', () => ({}))
vi.mock('expo-secure-store', () => ({}))

vi.mock('expo-document-picker', () => ({
  getDocumentAsync: vi.fn(async () => ({ canceled: true })),
}))

vi.mock('expo-image-picker', () => ({
  launchImageLibraryAsync: vi.fn(async () => ({ canceled: true })),
}))

vi.mock('expo-file-system', () => ({
  File: class {},
}))

vi.mock('../src/services/android-camera-result', () => ({
  forgetPendingCamera: vi.fn(async () => {}),
}))

vi.mock('../src/screens/bot/avatar', () => ({
  BotAvatar: 'BotAvatar',
}))

vi.mock('../src/services/storage', () => ({
  BUILT_IN_PROMPTS: [{ id: 'built-in', title: 'Review', text: 'Review changes' }],
  loadCustomPrompts: vi.fn(),
  saveCustomPrompts: vi.fn(async () => {}),
}))

vi.mock('../src/ui/alert', () => ({
  Alert: { alert: vi.fn() },
}))

vi.mock('../src/services/bot-media', () => ({
  BOT_STAGED_IMAGE_TYPES: new Set(['image/jpeg', 'image/png']),
  BOT_STAGED_MAX_BYTES: 1024 * 1024,
  base64ToBytes: (value: string) => Buffer.from(value, 'base64'),
  sanitizeBotFileName: (name: string) => name,
  stageBotImage: stageBotImageMock,
  stageBotFile: stageBotFileMock,
  downloadBotFileChunked: vi.fn(),
  saveBotDownloadedFile: vi.fn(),
}))

vi.mock('../src/services/browse-memory', () => ({
  browseScope: () => 'scope-1',
  browseKey: (scope: string, ownerId: string) => `${scope}:${ownerId}`,
  updateBrowseEntry: (scope: string, ownerId: string, patch: { draft?: string }) => {
    const key = `${scope}:${ownerId}`
    browseMemoryState.entries[key] = { ...browseMemoryState.entries[key], ...patch }
  },
  saveGroupRound: vi.fn(),
  useBrowseMemory: Object.assign(
    <T,>(selector: (state: { entries: typeof browseMemoryState.entries }) => T): T =>
      selector({ entries: browseMemoryState.entries }),
    {
      getState: () => ({ entries: browseMemoryState.entries }),
    },
  ),
}))

vi.mock('../src/state/store', () => ({
  useAppStore: Object.assign(
    () => undefined,
    {
      getState: () => ({
        config: { baseUrl: 'https://example.test' },
        selectedDevice: { identityKey: 'id-1' },
        messages: {},
        selectedSession: undefined,
        updateQueueItem: vi.fn(),
      }),
    },
  ),
}))

import type { BotEntry, BotRemoteClient, BotRoom, BotState } from '../src/services/bot-catalog'
import { useBotConversationComposer, type UseBotConversationComposerOptions } from '../src/screens/bot/use-bot-conversation-composer'
import { useBotConversationPolling, type UseBotConversationPollingOptions } from '../src/screens/bot/use-bot-conversation-polling'

const botAlpha: BotEntry = {
  id: 'bot-a',
  name: 'Alpha',
  sessionId: 'sess-a',
  parts: ['sess-a'],
} as BotEntry

const botBeta: BotEntry = {
  id: 'bot-b',
  name: 'Beta',
  sessionId: 'sess-b',
  parts: ['sess-b'],
} as BotEntry

const roomOne: BotRoom = {
  id: 'room-1',
  name: 'General',
  sessionId: 'sess-room-1',
  members: ['bot-a', 'bot-b'],
} as BotRoom

function makeBotState(): BotState {
  return {
    bots: [botAlpha, botBeta],
    rooms: [roomOne],
    agents: [],
    exchangeTurns: {},
    btwCards: {},
    btwSupported: true,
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

afterEach(() => {
  reactHarness.reset()
  browseMemoryState.reset()
  vi.useRealTimers()
  vi.clearAllMocks()
})

it('persists prompt deletion and undo including built-in suppression and original order', async () => {
  vi.useFakeTimers()
  const { useChatPrompts } = await import('../src/screens/chat/use-chat-prompts')
  const storage = await import('../src/services/storage')
  const edited = { id: 'built-in', title: 'Custom review', text: 'Review this' }
  const other = { id: 'custom', title: 'Custom', text: 'Summary' }
  vi.mocked(storage.loadCustomPrompts).mockResolvedValueOnce([edited, other])
  const hook = reactHarness.mount(useChatPrompts, 'connected')
  await vi.advanceTimersByTimeAsync(0)
  hook.current.setPromptsManagerOpen(true)
  await hook.current.deletePrompt(edited)
  expect(storage.saveCustomPrompts).toHaveBeenLastCalledWith([other], [edited.id])
  await hook.current.undoPrompt!.restore()
  expect(storage.saveCustomPrompts).toHaveBeenLastCalledWith([edited, other], [])
  expect(hook.current.customPrompts).toEqual([edited, other])
  expect(hook.current.undoPrompt).toBeUndefined()
  await hook.current.deletePrompt(other)
  expect(hook.current.undoPrompt).toBeDefined()
  await vi.advanceTimersByTimeAsync(6000)
  expect(hook.current.undoPrompt).toBeUndefined()
  expect(hook.current.customPrompts).toEqual([edited])
})

describe('useBotConversationComposer', () => {
  function makeComposerOptions(overrides: Partial<UseBotConversationComposerOptions> = {}): UseBotConversationComposerOptions {
    return {
      bot: botAlpha,
      state: makeBotState(),
      client: {
        call: vi.fn(),
        negotiate: vi.fn(),
        hasCapability: vi.fn(() => false),
      } as unknown as BotRemoteClient,
      sessionId: 'sess-a',
      logicalOwnerId: 'bot-a',
      memoryScope: 'scope-1',
      connected: true,
      disabled: false,
      busy: false,
      botRunning: false,
      sessionRunning: false,
      stopping: false,
      busySendMode: 'queue',
      quickPromptActionMode: 'send',
      mountedRef: { current: true },
      requestRef: { current: new AbortController() },
      perform: vi.fn(async () => ({ ok: true })),
      stopSession: vi.fn(async () => {}),
      setError: vi.fn(),
      onFollowEnd: vi.fn(),
      setPromptsPickerOpen: vi.fn(),
      onResetOwnerOverlays: vi.fn(),
      ...overrides,
    }
  }

  it('applies a direct action only to the submitted message and keeps the default for the next send', async () => {
    const opts = makeComposerOptions({ botRunning: true, sessionRunning: true, busySendMode: 'steer' })
    const hook = reactHarness.mount(useBotConversationComposer, opts)
    hook.current.handleDraftChange('later')
    expect(await hook.current.busyActions!.submit('queue')).toBe(true)
    expect(opts.perform).toHaveBeenLastCalledWith('send', { sessionId: 'bot-a', text: 'later' })
    hook.current.handleDraftChange('now')
    expect(await hook.current.send()).toBe(true)
    expect(opts.perform).toHaveBeenLastCalledWith('send', { sessionId: 'bot-a', text: 'now', mode: 'steer' })
    const staleAction = hook.current.busyActions!
    hook.rerender({ ...opts, botRunning: false, sessionRunning: false })
    hook.current.handleDraftChange('keep this')
    expect(await staleAction.submit('steer')).toBe(false)
    expect(opts.perform).toHaveBeenCalledTimes(2)
    expect(hook.current.draft).toBe('keep this')
  })

  it('restores draft, in-flight edits, and staged refs/images/files when perform returns ok=false', async () => {
    let resolvePerform!: (value: { ok: boolean }) => void
    const perform = vi.fn(() => new Promise<{ ok: boolean }>(resolve => { resolvePerform = resolve }))
    const opts = makeComposerOptions({ perform })
    const hook = reactHarness.mount(useBotConversationComposer, opts)

    hook.current.handleDraftChange('initial message')
    hook.current.handlePickReferencedChat('@Beta', {
      id: 'ref-b',
      sessionId: 'sess-b',
      title: 'Beta',
      mentionLabel: 'Beta',
      mentionText: '@Beta ',
    })
    hook.current.setStagedImages([{ id: 'img-1', mediaType: 'image/png', data: 'aGVsbG8=', name: 'pic.png' }])
    hook.current.setStagedFiles([{ id: 'file-1', name: 'notes.txt', data: 'aGVsbG8=' }])

    const sendPromise = hook.current.send()
    await vi.waitFor(() => {
      expect(perform).toHaveBeenCalledTimes(1)
      expect(hook.current.draft).toBe('')
      expect(hook.current.stagedReferences).toEqual([])
      expect(hook.current.stagedImages).toEqual([])
      expect(hook.current.stagedFiles).toEqual([])
    })

    // User types more text while the send is in flight
    hook.current.handleDraftChange('follow-up thought')
    resolvePerform({ ok: false })
    const ok = await sendPromise

    expect(ok).toBe(false)
    expect(hook.current.draft).toBe('initial message\nfollow-up thought')
    expect(browseMemoryState.entries['scope-1:bot-a']?.draft).toBe('initial message\nfollow-up thought')
    expect(hook.current.stagedReferences.map(r => r.sessionId)).toEqual(['sess-b'])
    expect(hook.current.stagedImages.map(i => i.id)).toEqual(['img-1'])
    expect(hook.current.stagedFiles.map(f => f.id)).toEqual(['file-1'])
  })

  it('restores draft and reports error when perform throws, and skips rollback if aborted on session switch', async () => {
    const setError = vi.fn()
    const perform = vi.fn(async () => {
      throw new Error('network down')
    })
    const opts = makeComposerOptions({ perform, setError })
    const hook = reactHarness.mount(useBotConversationComposer, opts)

    hook.current.handleDraftChange('retry me')
    const failed = await hook.current.send()
    expect(failed).toBe(false)
    expect(hook.current.draft).toBe('retry me')
    expect(setError).toHaveBeenCalledWith('network down')

    // Now simulate session switch aborting requestRef before perform settles
    let resolveSlow!: (value: { ok: boolean }) => void
    const slowPerform = vi.fn(() => new Promise<{ ok: boolean }>(resolve => { resolveSlow = resolve }))
    const controller = new AbortController()
    hook.rerender(makeComposerOptions({ perform: slowPerform, requestRef: { current: controller } }))
    hook.current.handleDraftChange('do not restore')
    const inFlight = hook.current.send()
    await vi.waitFor(() => {
      expect(slowPerform).toHaveBeenCalledTimes(1)
      expect(hook.current.draft).toBe('')
    })

    controller.abort()
    hook.rerender(makeComposerOptions({
      bot: botBeta,
      sessionId: 'sess-b',
      logicalOwnerId: 'bot-b',
      perform: slowPerform,
      requestRef: { current: new AbortController() },
    }))
    resolveSlow({ ok: false })
    await inFlight

    expect(hook.current.draft).toBe('')
    expect(browseMemoryState.entries['scope-1:bot-b']?.draft ?? '').toBe('')
  })

  it('detects @ mentions and inserts selected mention text into the draft', () => {
    const hook = reactHarness.mount(useBotConversationComposer, makeComposerOptions())

    hook.current.handleDraftChange('ask @Be')
    expect(hook.current.atQuery).toBe('Be')
    expect(hook.current.botAtMentionGroups).toHaveLength(1)

    hook.current.insertAtMention('@Beta ')
    expect(hook.current.draft).toBe('ask @Beta ')
    expect(hook.current.atQuery).toBeNull()
  })
})

describe('useBotConversationPolling', () => {
  function makePollingOptions(overrides: Partial<UseBotConversationPollingOptions> = {}): UseBotConversationPollingOptions {
    return {
      bot: botAlpha,
      room: undefined,
      client: {
        call: vi.fn(async () => []),
        negotiate: vi.fn(async () => {}),
        hasCapability: vi.fn(() => false),
      } as unknown as BotRemoteClient,
      sessionId: 'sess-a',
      active: true,
      connected: true,
      ready: true,
      messages: [],
      selectedRunning: false,
      pendingWaits: [],
      hasLiveFooterWork: false,
      hasPendingBtw: false,
      feedConnected: false,
      roomFeedTick: 0,
      refreshLive: vi.fn(async () => {}),
      setError: vi.fn(),
      onSessionReset: vi.fn(),
      onMarkManualScroll: vi.fn(),
      ...overrides,
    }
  }

  it('aborts requestRef and room-progress AbortSignal on session switch and unmount', async () => {
    vi.useFakeTimers()
    const capturedSignals: AbortSignal[] = []
    const call = vi.fn(async (_endpoint: string, _payload: unknown, signal?: AbortSignal) => {
      if (signal) capturedSignals.push(signal)
      return []
    })
    const client = { call, negotiate: vi.fn(), hasCapability: vi.fn(() => false) } as unknown as BotRemoteClient

    const hook = reactHarness.mount(
      useBotConversationPolling,
      makePollingOptions({ bot: undefined, room: roomOne, sessionId: 'sess-room-1', client }),
    )
    const firstRequestSignal = hook.current.requestRef.current.signal
    expect(firstRequestSignal.aborted).toBe(false)
    expect(capturedSignals).toHaveLength(1)
    expect(capturedSignals[0]?.aborted).toBe(false)

    // Switch to another session -> aborts both requestRef and room-progress signal
    hook.rerender(makePollingOptions({
      bot: undefined,
      room: { ...roomOne, id: 'room-2', sessionId: 'sess-room-2' } as BotRoom,
      sessionId: 'sess-room-2',
      client,
    }))
    expect(firstRequestSignal.aborted).toBe(true)
    expect(capturedSignals[0]?.aborted).toBe(true)
    const secondRequestSignal = hook.current.requestRef.current.signal
    expect(secondRequestSignal.aborted).toBe(false)
    expect(capturedSignals).toHaveLength(2)
    expect(capturedSignals[1]?.aborted).toBe(false)

    // Unmount -> aborts active requestRef and room-progress signal and clears mountedRef
    hook.unmount()
    expect(secondRequestSignal.aborted).toBe(true)
    expect(capturedSignals[1]?.aborted).toBe(true)
    expect(hook.current.mountedRef.current).toBe(false)
  })

  it('aborts pendingAsidePages polling and live-footer refresh timers on session switch and unmount', async () => {
    vi.useFakeTimers()
    const asideSignals: AbortSignal[] = []
    const call = vi.fn(async (endpoint: string, _payload: unknown, signal?: AbortSignal) => {
      if (endpoint === 'earlier' && signal) {
        asideSignals.push(signal)
      }
      return {
        items: [],
        btw: [{ id: 'btw-1', botId: 'bot-a', status: 'answering', text: 'working' }],
        cursor: null,
      }
    })
    const refreshLive = vi.fn(async () => {})
    const client = { call, negotiate: vi.fn(), hasCapability: vi.fn(() => false) } as unknown as BotRemoteClient

    const hook = reactHarness.mount(
      useBotConversationPolling,
      makePollingOptions({ bot: botAlpha, sessionId: 'sess-a', client, refreshLive, hasLiveFooterWork: true }),
    )

    // Load an earlier page containing an answering btw card to activate pendingAsidePages polling
    await hook.current.earlierPage()

    // First signal was from earlierPage (requestRef); second is from the pendingAsidePages effect
    expect(asideSignals.length).toBeGreaterThanOrEqual(2)
    const asidePollSignal = asideSignals[1]!
    expect(asidePollSignal.aborted).toBe(false)

    // Live-footer timer ticks at 1500ms when feedConnected=false and hasLiveFooterWork=true
    await vi.advanceTimersByTimeAsync(1500)
    expect(refreshLive).toHaveBeenCalledTimes(1)

    // Switch session -> aborts pendingAsidePages signal and stops previous timer
    hook.rerender(makePollingOptions({ bot: botBeta, sessionId: 'sess-b', client, refreshLive, hasLiveFooterWork: false }))
    expect(asidePollSignal.aborted).toBe(true)

    // Unmount -> no further refreshLive calls occur after advancing timers
    const countBeforeUnmount = refreshLive.mock.calls.length
    hook.unmount()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(refreshLive).toHaveBeenCalledTimes(countBeforeUnmount)
  })
})
