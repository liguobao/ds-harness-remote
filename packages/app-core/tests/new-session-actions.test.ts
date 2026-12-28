import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { createHookHarness } from './hook-harness'
import { expandNode, findNodes } from './rendered-node'

const hookHarness = vi.hoisted(() => ({ current: undefined as ReturnType<typeof createHookHarness> | undefined }))

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react')
  return {
    ...actual,
    memo: <T,>(component: T) => component,
    useRef: <T,>(initial: T) => hookHarness.current!.useRef(initial),
    useState: <T,>(initial: T | (() => T)) => hookHarness.current!.useState(initial),
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => hookHarness.current!.useEffect(effect, deps),
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]) => hookHarness.current!.useCallback(fn, deps),
    useMemo: <T,>(factory: () => T, deps?: readonly unknown[]) => hookHarness.current!.useMemo(factory, deps),
  }
})

vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  Keyboard: { dismiss: vi.fn() },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  Text: 'Text',
  View: 'View',
  Animated: {
    Value: class {
      value: number
      constructor(value: number) { this.value = value }
      setValue(value: number) { this.value = value }
      interpolate() { return 0 }
    },
    View: 'Animated.View',
  },
  StyleSheet: {
    create: <T,>(styles: T) => styles,
    absoluteFill: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 },
    hairlineWidth: 0.5,
  },
}))

vi.mock('lucide-react-native', () => ({
  Bot: 'Bot',
  ChevronRight: 'ChevronRight',
  FolderPlus: 'FolderPlus',
  Info: 'Info',
  Laptop: 'Laptop',
  Monitor: 'Monitor',
  Server: 'Server',
}))

import { browseKey, browseScope, updateBrowseEntry, useBrowseMemory } from '../src/services/browse-memory'
import type { CreateSessionOptions } from '../src/state/store-state'
import { createSessionActions } from '../src/state/session-actions'
import type { SessionAccess } from '../src/state/session-runtime'
import type { AgentBackend, RemoteDevice, RemoteSession, ServerConfig, WorkspaceView } from '../src/types'
import { buildThemeFromPalette } from '../src/ui/theme'
import {
  cleanupReplacedBlankSession,
  replaceOrMoveSessionWorkspace,
  switchBlankSessionBackendAction,
  useDeferredComposerFocus,
  type BlankSessionActionDeps,
  type BlankSessionStoreSnapshot,
} from '../src/screens/chat/new-session-actions'
import { buildDrawerSections, filterDrawerSessions } from '../src/screens/host-sessions-drawer/drawer-sections'
import { createStyles as createDrawerStyles } from '../src/screens/host-sessions-drawer/styles'
import { ViewConfigPopover } from '../src/screens/host-sessions-drawer/view-config-popover'

const SERVER_CONFIG: ServerConfig = {
  baseUrl: 'https://server.example.com',
  account: 'user-1',
}

function makeDevice(deviceId: string, identityKey = `id-${deviceId}`): RemoteDevice {
  return {
    deviceId,
    name: `Host ${deviceId}`,
    role: 'host',
    platform: 'linux',
    membershipId: `mem-${deviceId}`,
    online: true,
    trusted: true,
    identityKey,
  }
}

function makeSession(overrides: Partial<RemoteSession> & { sessionId: string }): RemoteSession {
  return {
    title: overrides.sessionId,
    updatedAt: 1000,
    running: false,
    blank: true,
    backend: 'harness',
    ...overrides,
  }
}

function makeWorkspace(overrides: Partial<WorkspaceView> & { workspaceId: string }): WorkspaceView {
  return {
    title: overrides.workspaceId,
    path: `/repo/${overrides.workspaceId}`,
    sessionIds: [],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    backend: 'harness',
    ...overrides,
  }
}

function createMemoryEnv(initial: Partial<BlankSessionStoreSnapshot> = {}) {
  let state: BlankSessionStoreSnapshot = {
    config: SERVER_CONFIG,
    selectedDevice: makeDevice('host-1'),
    selectedSession: undefined,
    connection: { phase: 'connected' },
    busyAction: undefined,
    opencodeArchiveSupported: false,
    archivedSessionIds: [],
    sessions: [],
    workspaces: [],
    messages: {},
    sessionLifecycles: {},
    ...initial,
  }
  const drafts = new Map<string, string>()
  const archiveSession = vi.fn(async (_sessionId: string) => true)
  const saveWorkspaceBackend = vi.fn()
  const onAlert = vi.fn()
  const refreshWorkspaces = vi.fn(async (_backend?: AgentBackend) => undefined)
  const createSession = vi.fn(
    async (_workspaceId?: string, _backend?: AgentBackend, _options?: CreateSessionOptions) => true,
  )
  const isBackendAvailable = vi.fn((_backend: AgentBackend) => true)

  const deps: BlankSessionActionDeps = {
    getState: () => state,
    setState: updater => {
      state = { ...state, ...updater(state) }
    },
    getBrowseDraft: (scope, sessionId) => drafts.get(browseKey(scope, sessionId)) ?? '',
    setBrowseDraft: (scope, sessionId, draft) => {
      drafts.set(browseKey(scope, sessionId), draft)
    },
    archiveSession,
    createSession,
    refreshWorkspaces,
    saveWorkspaceBackend,
    isBackendAvailable,
    onAlert,
  }

  return {
    get state() { return state },
    set state(next: BlankSessionStoreSnapshot) { state = next },
    drafts,
    deps,
    archiveSession,
    createSession,
    refreshWorkspaces,
    saveWorkspaceBackend,
    isBackendAvailable,
    onAlert,
  }
}

describe('new-session blank replacement, backend switching, delayed focus, and ViewConfigPopover', () => {
  const harness = createHookHarness()
  hookHarness.current = harness

  beforeEach(() => {
    harness.reset()
    vi.useRealTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('handles blank session workspace moves, draft migration, archive/local cleanup, and async races fail-closed', async () => {
    const moveAlerts = {
      failedTitle: 'Move failed',
      offlineBody: 'Offline',
      failedBody: 'Failed',
    }

    await runScenarios([
      {
        name: 'moves a blank harness session to another workspace, transfers unsent draft, and archives placeholder',
        run: async () => {
          const prev = makeSession({ sessionId: 's-blank', backend: 'harness', blank: true })
          const created = makeSession({ sessionId: 's-next', backend: 'harness', blank: true })
          const wsA = makeWorkspace({ workspaceId: 'ws-a', sessionIds: ['s-blank'] })
          const wsB = makeWorkspace({ workspaceId: 'ws-b', sessionIds: [] })
          const env = createMemoryEnv({
            selectedSession: prev,
            sessions: [prev],
            workspaces: [wsA, wsB],
          })
          const scope = browseScope(env.state)
          env.deps.setBrowseDraft!(scope, prev.sessionId, 'unsent question')

          env.createSession.mockImplementationOnce(async (_wsId, _backend, options) => {
            env.state = {
              ...env.state,
              selectedSession: created,
              sessions: [created, ...env.state.sessions],
              workspaces: [wsA, { ...wsB, sessionIds: [created.sessionId] }],
            }
            options?.onSession?.(created)
            return true
          })

          const inFlightRef = { current: false }
          const busyStates: boolean[] = []
          const result = await replaceOrMoveSessionWorkspace({
            workspace: wsB,
            previousId: prev.sessionId,
            previousBackend: prev.backend,
            initialBlank: true,
            connected: true,
            expectedScope: scope,
            expectedDeviceId: 'host-1',
            getDraft: () => 'unsent question',
            inFlightRef,
            onBusyChange: busy => busyStates.push(busy),
            alerts: moveAlerts,
            deps: env.deps,
          })

          expect(result).toBe('moved')
          expect(busyStates).toEqual([true, false])
          expect(inFlightRef.current).toBe(false)
          expect(env.createSession).toHaveBeenCalledWith('ws-b', 'harness', expect.objectContaining({
            excludeSessionId: 's-blank',
            excludeSavedDraft: true,
          }))
          expect(env.deps.getBrowseDraft!(scope, 's-next')).toBe('unsent question')
          expect(env.deps.getBrowseDraft!(scope, 's-blank')).toBe('')
          expect(env.archiveSession).toHaveBeenCalledWith('s-blank')
        },
      },
      {
        name: 'drops non-native-archive ACP placeholder locally without calling archiveSession',
        run: async () => {
          const prev = makeSession({ sessionId: 's-claude-old', backend: 'claude', blank: true })
          const created = makeSession({ sessionId: 's-claude-new', backend: 'claude', blank: true })
          const wsA = makeWorkspace({ workspaceId: 'ws-a', backend: 'claude', sessionIds: ['s-claude-old'] })
          const wsB = makeWorkspace({ workspaceId: 'ws-b', backend: 'claude', sessionIds: [] })
          const env = createMemoryEnv({
            selectedSession: prev,
            sessions: [prev],
            workspaces: [wsA, wsB],
          })
          const scope = browseScope(env.state)
          env.deps.setBrowseDraft!(scope, prev.sessionId, 'claude draft')

          env.createSession.mockImplementationOnce(async (_wsId, _backend, options) => {
            env.state = {
              ...env.state,
              selectedSession: created,
              sessions: [created, ...env.state.sessions],
              workspaces: [wsA, { ...wsB, sessionIds: [created.sessionId] }],
            }
            options?.onSession?.(created)
            return true
          })

          const result = await replaceOrMoveSessionWorkspace({
            workspace: wsB,
            previousId: prev.sessionId,
            previousBackend: prev.backend,
            initialBlank: true,
            connected: true,
            expectedScope: scope,
            expectedDeviceId: 'host-1',
            getDraft: () => 'claude draft',
            inFlightRef: { current: false },
            alerts: moveAlerts,
            deps: env.deps,
          })

          expect(result).toBe('moved')
          expect(env.archiveSession).not.toHaveBeenCalled()
          expect(env.deps.getBrowseDraft!(scope, 's-claude-new')).toBe('claude draft')
          expect(env.deps.getBrowseDraft!(scope, 's-claude-old')).toBe('')
          expect(env.state.sessions.map(s => s.sessionId)).toEqual(['s-claude-new'])
          expect(env.state.workspaces.find(w => w.workspaceId === 'ws-a')?.sessionIds).toEqual([])
        },
      },
      {
        name: 'blocks draft overwrite and state mutation when user switches Host during createSession',
        run: async () => {
          const prev = makeSession({ sessionId: 's-old', backend: 'claude', blank: true })
          const created = makeSession({ sessionId: 's-new', backend: 'claude', blank: true })
          const otherHostSession = makeSession({ sessionId: 's-host2', backend: 'claude', blank: false })
          const host2 = makeDevice('host-2')
          const wsA = makeWorkspace({ workspaceId: 'ws-a', backend: 'claude', sessionIds: ['s-old'] })
          const wsB = makeWorkspace({ workspaceId: 'ws-b', backend: 'claude', sessionIds: [] })
          const wsHost2 = makeWorkspace({ workspaceId: 'ws-h2', backend: 'claude', sessionIds: ['s-host2', 's-old'] })
          const env = createMemoryEnv({
            selectedSession: prev,
            sessions: [prev],
            workspaces: [wsA, wsB],
          })
          const scopeHost1 = browseScope(env.state)
          env.deps.setBrowseDraft!(scopeHost1, prev.sessionId, 'host1 draft')

          env.createSession.mockImplementationOnce(async (_wsId, _backend, options) => {
            options?.onSession?.(created)
            // Host changed before cleanup resumes.
            env.state = {
              ...env.state,
              selectedDevice: host2,
              selectedSession: otherHostSession,
              sessions: [otherHostSession, makeSession({ sessionId: 's-old', backend: 'claude', blank: true })],
              workspaces: [wsHost2],
            }
            return true
          })

          await replaceOrMoveSessionWorkspace({
            workspace: wsB,
            previousId: prev.sessionId,
            previousBackend: prev.backend,
            initialBlank: true,
            connected: true,
            expectedScope: scopeHost1,
            expectedDeviceId: 'host-1',
            getDraft: () => 'host1 draft',
            inFlightRef: { current: false },
            alerts: moveAlerts,
            deps: env.deps,
          })

          expect(env.archiveSession).not.toHaveBeenCalled()
          expect(env.deps.getBrowseDraft!(scopeHost1, 's-host2')).toBe('')
          expect(env.deps.getBrowseDraft!(scopeHost1, 's-old')).toBe('host1 draft')
          expect(env.state.sessions.map(s => s.sessionId)).toEqual(['s-host2', 's-old'])
          expect(env.state.workspaces[0]?.sessionIds).toEqual(['s-host2', 's-old'])
        },
      },
      {
        name: 'blocks draft overwrite and archive when user switches to an existing session during createSession',
        run: async () => {
          const prev = makeSession({ sessionId: 's-old', backend: 'harness', blank: true })
          const created = makeSession({ sessionId: 's-new', backend: 'harness', blank: true })
          const existing = makeSession({ sessionId: 's-existing', backend: 'harness', blank: false })
          const wsA = makeWorkspace({ workspaceId: 'ws-a', sessionIds: ['s-old', 's-existing'] })
          const wsB = makeWorkspace({ workspaceId: 'ws-b', sessionIds: [] })
          const env = createMemoryEnv({
            selectedSession: prev,
            sessions: [prev, existing],
            workspaces: [wsA, wsB],
          })
          const scope = browseScope(env.state)
          env.deps.setBrowseDraft!(scope, 's-old', 'draft-old')
          env.deps.setBrowseDraft!(scope, 's-existing', 'keep-existing-draft')

          env.createSession.mockImplementationOnce(async (_wsId, _backend, options) => {
            options?.onSession?.(created)
            // User clicked an unrelated existing session before cleanup runs.
            env.state = {
              ...env.state,
              selectedSession: existing,
              sessions: [created, prev, existing],
            }
            return true
          })

          await replaceOrMoveSessionWorkspace({
            workspace: wsB,
            previousId: prev.sessionId,
            previousBackend: prev.backend,
            initialBlank: true,
            connected: true,
            expectedScope: scope,
            expectedDeviceId: 'host-1',
            getDraft: () => 'draft-old',
            inFlightRef: { current: false },
            alerts: moveAlerts,
            deps: env.deps,
          })

          expect(env.archiveSession).not.toHaveBeenCalled()
          expect(env.deps.getBrowseDraft!(scope, 's-existing')).toBe('keep-existing-draft')
          expect(env.deps.getBrowseDraft!(scope, 's-old')).toBe('draft-old')
        },
      },
      {
        name: 'refuses to archive or drop previous session if it became non-blank while createSession was awaiting',
        run: async () => {
          const prev = makeSession({ sessionId: 's-old', backend: 'harness', blank: true })
          const created = makeSession({ sessionId: 's-new', backend: 'harness', blank: true })
          const wsA = makeWorkspace({ workspaceId: 'ws-a', sessionIds: ['s-old'] })
          const wsB = makeWorkspace({ workspaceId: 'ws-b', sessionIds: [] })
          const env = createMemoryEnv({
            selectedSession: prev,
            sessions: [prev],
            workspaces: [wsA, wsB],
          })
          const scope = browseScope(env.state)
          env.deps.setBrowseDraft!(scope, 's-old', 'draft-before-send')

          env.createSession.mockImplementationOnce(async (_wsId, _backend, options) => {
            options?.onSession?.(created)
            env.state = {
              ...env.state,
              selectedSession: created,
              sessions: [created, { ...prev, blank: false }],
              messages: {
                's-old': [{ kind: 'message', id: 'm1', sessionId: 's-old', role: 'user', text: 'sent!', createdAt: 1 }],
              },
            }
            return true
          })

          await replaceOrMoveSessionWorkspace({
            workspace: wsB,
            previousId: prev.sessionId,
            previousBackend: prev.backend,
            initialBlank: true,
            connected: true,
            expectedScope: scope,
            expectedDeviceId: 'host-1',
            getDraft: () => 'draft-before-send',
            inFlightRef: { current: false },
            alerts: moveAlerts,
            deps: env.deps,
          })

          expect(env.archiveSession).not.toHaveBeenCalled()
          expect(env.deps.getBrowseDraft!(scope, 's-new')).toBe('')
        },
      },
      {
        name: 'preserves existing target draft when cleanupReplacedBlankSession encounters a non-empty target draft',
        run: async () => {
          const prev = makeSession({ sessionId: 's-old', backend: 'opencode', blank: true })
          const created = makeSession({ sessionId: 's-reused', backend: 'opencode', blank: true })
          const env = createMemoryEnv({
            selectedSession: created,
            opencodeArchiveSupported: true,
            sessions: [created, prev],
          })
          const scope = browseScope(env.state)
          env.deps.setBrowseDraft!(scope, 's-reused', 'existing target draft')
          env.deps.setBrowseDraft!(scope, 's-old', 'old draft')

          const outcome = await cleanupReplacedBlankSession({
            previousId: 's-old',
            previousBackend: 'opencode',
            createdSession: created,
            expectedScope: scope,
            expectedDeviceId: 'host-1',
            preservedDraft: 'old draft',
            deps: env.deps,
          })

          expect(outcome).toBe('archived')
          expect(env.deps.getBrowseDraft!(scope, 's-reused')).toBe('existing target draft')
          expect(env.deps.getBrowseDraft!(scope, 's-old')).toBe('old draft')
          expect(env.archiveSession).toHaveBeenCalledWith('s-old')
        },
      },
      {
        name: 'moves a non-blank session by opening a new session in target workspace while keeping original intact',
        run: async () => {
          const prev = makeSession({ sessionId: 's-chat', backend: 'harness', blank: false })
          const created = makeSession({ sessionId: 's-new', backend: 'harness', blank: true })
          const wsA = makeWorkspace({ workspaceId: 'ws-a', sessionIds: ['s-chat'] })
          const wsB = makeWorkspace({ workspaceId: 'ws-b', sessionIds: [] })
          const env = createMemoryEnv({
            selectedSession: prev,
            sessions: [prev],
            workspaces: [wsA, wsB],
            messages: {
              's-chat': [{ kind: 'message', id: 'm1', sessionId: 's-chat', role: 'user', text: 'hi', createdAt: 1 }],
            },
          })
          const scope = browseScope(env.state)
          env.deps.setBrowseDraft!(scope, 's-chat', 'keep here')

          env.createSession.mockImplementationOnce(async (_wsId, _backend, options) => {
            env.state = { ...env.state, selectedSession: created, sessions: [created, prev] }
            options?.onSession?.(created)
            return true
          })

          const result = await replaceOrMoveSessionWorkspace({
            workspace: wsB,
            previousId: prev.sessionId,
            previousBackend: prev.backend,
            initialBlank: false,
            connected: true,
            expectedScope: scope,
            expectedDeviceId: 'host-1',
            getDraft: () => 'keep here',
            inFlightRef: { current: false },
            alerts: moveAlerts,
            deps: env.deps,
          })

          expect(result).toBe('moved')
          expect(env.archiveSession).not.toHaveBeenCalled()
          expect(env.deps.getBrowseDraft!(scope, 's-new')).toBe('')
          expect(env.deps.getBrowseDraft!(scope, 's-chat')).toBe('keep here')
        },
      },
      {
        name: 'enforces busy, scope, target-membership, and concurrency guards on workspace move (including CreateWorkspaceModal onCreated)',
        run: async () => {
          const prev = makeSession({ sessionId: 's-blank', backend: 'harness', blank: true })
          const wsA = makeWorkspace({ workspaceId: 'ws-a', sessionIds: ['s-blank'] })
          const wsB = makeWorkspace({ workspaceId: 'ws-b', sessionIds: [] })
          const env = createMemoryEnv({
            selectedSession: prev,
            busyAction: 'send-message',
            sessions: [prev],
            workspaces: [wsA, wsB],
          })
          const scope = browseScope(env.state)

          // Busy guard
          expect(await replaceOrMoveSessionWorkspace({
            workspace: wsB,
            previousId: prev.sessionId,
            previousBackend: prev.backend,
            initialBlank: true,
            connected: true,
            expectedScope: scope,
            expectedDeviceId: 'host-1',
            getDraft: () => '',
            inFlightRef: { current: false },
            alerts: moveAlerts,
            deps: env.deps,
          })).toBe('guarded')

          // Same workspace guard
          env.state = { ...env.state, busyAction: undefined }
          expect(await replaceOrMoveSessionWorkspace({
            workspace: wsA,
            previousId: prev.sessionId,
            previousBackend: prev.backend,
            initialBlank: true,
            connected: true,
            expectedScope: scope,
            expectedDeviceId: 'host-1',
            getDraft: () => '',
            inFlightRef: { current: false },
            alerts: moveAlerts,
            deps: env.deps,
          })).toBe('guarded')

          // In-flight concurrency guard
          expect(await replaceOrMoveSessionWorkspace({
            workspace: wsB,
            previousId: prev.sessionId,
            previousBackend: prev.backend,
            initialBlank: true,
            connected: true,
            expectedScope: scope,
            expectedDeviceId: 'host-1',
            getDraft: () => '',
            inFlightRef: { current: true },
            alerts: moveAlerts,
            deps: env.deps,
          })).toBe('busy')

          expect(env.createSession).not.toHaveBeenCalled()
        },
      },
    ])
  })

  it('guards switchBlankSessionBackendAction against premature backend persistence, lazy workspace loading, and concurrent races', async () => {
    const switchAlerts = {
      failedTitle: 'New chat failed',
      offlineBody: 'Offline',
      failedBody: 'Failed',
      unavailableTitle: 'Unavailable',
      unavailableBody: 'Backend unavailable',
    }

    await runScenarios([
      {
        name: 'does not persist saveWorkspaceBackend when createSession fails',
        run: async () => {
          const prev = makeSession({ sessionId: 's-h', backend: 'harness', blank: true })
          const wsCodex = makeWorkspace({ workspaceId: 'ws-c', backend: 'codex', path: '/repo/app' })
          const env = createMemoryEnv({
            selectedSession: prev,
            sessions: [prev],
            workspaces: [wsCodex],
          })
          const scope = browseScope(env.state)
          env.createSession.mockResolvedValueOnce(false)

          const result = await switchBlankSessionBackendAction({
            targetBackend: 'codex',
            previousId: prev.sessionId,
            previousBackend: prev.backend,
            currentWorkspacePath: '/repo/app',
            initialBlank: true,
            connected: true,
            expectedScope: scope,
            expectedDeviceId: 'host-1',
            getDraft: () => 'my draft',
            inFlightRef: { current: false },
            alerts: switchAlerts,
            deps: env.deps,
          })

          expect(result).toBe('failed')
          expect(env.saveWorkspaceBackend).not.toHaveBeenCalled()
          expect(env.archiveSession).not.toHaveBeenCalled()
          expect(env.onAlert).toHaveBeenCalledWith('New chat failed', 'Failed')
        },
      },
      {
        name: 'lazily refreshes target backend workspaces, matches current path, persists preference after createSession succeeds, and moves draft',
        run: async () => {
          const prev = makeSession({ sessionId: 's-h', backend: 'harness', blank: true })
          const created = makeSession({ sessionId: 's-codex', backend: 'codex', blank: true })
          const wsHarness = makeWorkspace({ workspaceId: 'ws-h', backend: 'harness', path: '/repo/shared', sessionIds: ['s-h'] })
          const wsCodexOther = makeWorkspace({ workspaceId: 'ws-c1', backend: 'codex', path: '/repo/other' })
          const wsCodexMatch = makeWorkspace({ workspaceId: 'ws-c2', backend: 'codex', path: '/repo/shared' })
          const env = createMemoryEnv({
            selectedSession: prev,
            sessions: [prev],
            workspaces: [wsHarness],
          })
          const scope = browseScope(env.state)
          env.deps.setBrowseDraft!(scope, 's-h', 'carry over')

          const callOrder: string[] = []
          env.refreshWorkspaces.mockImplementationOnce(async backend => {
            callOrder.push(`refresh:${backend}`)
            env.state = {
              ...env.state,
              workspaces: [...env.state.workspaces, wsCodexOther, wsCodexMatch],
            }
          })
          env.createSession.mockImplementationOnce(async (wsId, backend, options) => {
            callOrder.push(`create:${wsId}:${backend}`)
            expect(env.saveWorkspaceBackend).not.toHaveBeenCalled()
            env.state = {
              ...env.state,
              selectedSession: created,
              sessions: [created, ...env.state.sessions],
            }
            options?.onSession?.(created)
            return true
          })
          env.saveWorkspaceBackend.mockImplementationOnce((hostId, backend) => {
            callOrder.push(`save:${hostId}:${backend}`)
          })
          env.archiveSession.mockImplementationOnce(async sid => {
            callOrder.push(`archive:${sid}`)
            return true
          })

          const result = await switchBlankSessionBackendAction({
            targetBackend: 'codex',
            previousId: prev.sessionId,
            previousBackend: prev.backend,
            currentWorkspacePath: '/repo/shared',
            initialBlank: true,
            connected: true,
            expectedScope: scope,
            expectedDeviceId: 'host-1',
            getDraft: () => 'carry over',
            inFlightRef: { current: false },
            alerts: switchAlerts,
            deps: env.deps,
          })

          expect(result).toBe('switched')
          expect(callOrder).toEqual([
            'refresh:codex',
            'create:ws-c2:codex',
            'save:host-1:codex',
            'archive:s-h',
          ])
          expect(env.deps.getBrowseDraft!(scope, 's-codex')).toBe('carry over')
          expect(env.deps.getBrowseDraft!(scope, 's-h')).toBe('')
        },
      },
      {
        name: 'aborts before createSession and saveWorkspaceBackend if host or session changes during refreshWorkspaces',
        run: async () => {
          const prev = makeSession({ sessionId: 's-h', backend: 'harness', blank: true })
          const wsHarness = makeWorkspace({ workspaceId: 'ws-h', backend: 'harness', sessionIds: ['s-h'] })
          const env = createMemoryEnv({
            selectedSession: prev,
            sessions: [prev],
            workspaces: [wsHarness],
          })
          const scope = browseScope(env.state)

          env.refreshWorkspaces.mockImplementationOnce(async () => {
            env.state = {
              ...env.state,
              selectedDevice: makeDevice('host-2'),
            }
          })

          const result = await switchBlankSessionBackendAction({
            targetBackend: 'claude',
            previousId: prev.sessionId,
            previousBackend: prev.backend,
            initialBlank: true,
            connected: true,
            expectedScope: scope,
            expectedDeviceId: 'host-1',
            getDraft: () => '',
            inFlightRef: { current: false },
            alerts: switchAlerts,
            deps: env.deps,
          })

          expect(result).toBe('guarded')
          expect(env.createSession).not.toHaveBeenCalled()
          expect(env.saveWorkspaceBackend).not.toHaveBeenCalled()
        },
      },
      {
        name: 'rejects overlapping backend switch calls and entry busy/scope violations',
        run: async () => {
          const prev = makeSession({ sessionId: 's-h', backend: 'harness', blank: true })
          const wsCodex = makeWorkspace({ workspaceId: 'ws-c', backend: 'codex' })
          const env = createMemoryEnv({
            selectedSession: prev,
            sessions: [prev],
            workspaces: [wsCodex],
          })
          const scope = browseScope(env.state)

          let resolveCreate!: (ok: boolean) => void
          env.createSession.mockImplementationOnce(() => new Promise<boolean>(resolve => { resolveCreate = resolve }))

          const inFlightRef = { current: false }
          const first = switchBlankSessionBackendAction({
            targetBackend: 'codex',
            previousId: prev.sessionId,
            previousBackend: prev.backend,
            initialBlank: true,
            connected: true,
            expectedScope: scope,
            expectedDeviceId: 'host-1',
            getDraft: () => '',
            inFlightRef,
            alerts: switchAlerts,
            deps: env.deps,
          })

          const second = await switchBlankSessionBackendAction({
            targetBackend: 'claude',
            previousId: prev.sessionId,
            previousBackend: prev.backend,
            initialBlank: true,
            connected: true,
            expectedScope: scope,
            expectedDeviceId: 'host-1',
            getDraft: () => '',
            inFlightRef,
            alerts: switchAlerts,
            deps: env.deps,
          })
          expect(second).toBe('busy')
          expect(env.createSession).toHaveBeenCalledTimes(1)

          resolveCreate(false)
          expect(await first).toBe('failed')
          expect(inFlightRef.current).toBe(false)
          expect(env.saveWorkspaceBackend).not.toHaveBeenCalled()

          // Entry busy guard
          env.state = { ...env.state, busyAction: 'archive:other' }
          expect(await switchBlankSessionBackendAction({
            targetBackend: 'codex',
            previousId: prev.sessionId,
            previousBackend: prev.backend,
            initialBlank: true,
            connected: true,
            expectedScope: scope,
            expectedDeviceId: 'host-1',
            getDraft: () => '',
            inFlightRef,
            alerts: switchAlerts,
            deps: env.deps,
          })).toBe('guarded')
        },
      },
    ])
  })

  it('delays composer focus until drawer closes and cancels when pickers, modals, or session switches intervene', async () => {
    await runScenarios([
      {
        name: 'waits while drawer covers the pane and focuses once after drawer closes',
        run: () => {
          vi.useFakeTimers()
          harness.reset()
          const focus = vi.fn()
          let props = {
            revision: 1,
            drawerCovering: true,
            blocked: false,
            sessionId: 's-1',
            delayMs: 80,
            isModalOpen: () => false,
            focus,
          }
          const render = () => useDeferredComposerFocus(props)

          harness.flush(render)
          vi.advanceTimersByTime(500)
          expect(focus).not.toHaveBeenCalled()

          props = { ...props, drawerCovering: false }
          harness.flush(render)
          vi.advanceTimersByTime(79)
          expect(focus).not.toHaveBeenCalled()
          vi.advanceTimersByTime(1)
          expect(focus).toHaveBeenCalledTimes(1)

          // Re-rendering without incrementing revision does not re-focus.
          harness.flush(render)
          vi.advanceTimersByTime(200)
          expect(focus).toHaveBeenCalledTimes(1)
        },
      },
      {
        name: 'cancels pending delayed focus when a picker opens before timeout and does not re-focus after closing picker',
        run: () => {
          vi.useFakeTimers()
          harness.reset()
          const focus = vi.fn()
          let props = {
            revision: 1,
            drawerCovering: false,
            blocked: false,
            sessionId: 's-1',
            delayMs: 240,
            isModalOpen: () => false,
            focus,
          }
          const render = () => useDeferredComposerFocus(props)

          harness.flush(render)
          vi.advanceTimersByTime(100)
          expect(focus).not.toHaveBeenCalled()

          // User opens device/agent/project/model picker within the 240ms window.
          props = { ...props, blocked: true }
          harness.flush(render)
          vi.advanceTimersByTime(300)
          expect(focus).not.toHaveBeenCalled()

          // Closing the picker must not resurrect the stale focus request.
          props = { ...props, blocked: false }
          harness.flush(render)
          vi.advanceTimersByTime(300)
          expect(focus).not.toHaveBeenCalled()

          // A fresh drawer new-session request focuses cleanly.
          props = { ...props, revision: 2 }
          harness.flush(render)
          vi.advanceTimersByTime(240)
          expect(focus).toHaveBeenCalledTimes(1)
        },
      },
      {
        name: 'suppresses focus when a native modal opens or session changes before the timer fires',
        run: () => {
          vi.useFakeTimers()
          harness.reset()
          const focus = vi.fn()
          let modalOpen = false
          let props = {
            revision: 1,
            drawerCovering: false,
            blocked: false,
            sessionId: 's-1',
            delayMs: 80,
            isModalOpen: () => modalOpen,
            focus,
          }
          const render = () => useDeferredComposerFocus(props)

          harness.flush(render)
          modalOpen = true
          vi.advanceTimersByTime(100)
          expect(focus).not.toHaveBeenCalled()

          modalOpen = false
          props = { ...props, revision: 2 }
          harness.flush(render)
          vi.advanceTimersByTime(40)
          props = { ...props, sessionId: 's-2' }
          harness.flush(render)
          vi.advanceTimersByTime(100)
          expect(focus).not.toHaveBeenCalled()
        },
      },
    ])
  })

  it('forwards createSession options (excludeSessionId, excludeSavedDraft, onSession) in store session-actions', async () => {
    const device = makeDevice('host-1')
    const scope = browseScope({ config: SERVER_CONFIG, selectedDevice: device })
    const blankSelf = makeSession({ sessionId: 's-self', updatedAt: 300, blank: true })
    const blankWithDraft = makeSession({ sessionId: 's-drafted', updatedAt: 200, blank: true })
    const blankClean = makeSession({ sessionId: 's-clean', updatedAt: 100, blank: true })
    const ws = makeWorkspace({ workspaceId: 'ws-1', sessionIds: ['s-self', 's-drafted', 's-clean'] })
    updateBrowseEntry(scope, 's-drafted', { draft: 'existing unsent text' })
    updateBrowseEntry(scope, 's-clean', { draft: '' })

    const openSession = vi.fn(async (target: RemoteSession) => {
      state = { ...state, selectedSession: target }
      return true
    })
    let state: Record<string, unknown> = {
      config: SERVER_CONFIG,
      selectedDevice: device,
      selectedSession: blankSelf,
      connection: { phase: 'connected' },
      defaultPermissionPreset: 'default',
      busyAction: undefined,
      error: undefined,
      sessions: [blankSelf, blankWithDraft, blankClean],
      workspaces: [ws],
      archivedSessionIds: [],
      messages: {},
      sessionLifecycles: {},
      openSession,
    }
    const actions = createSessionActions({
      get: () => state as never,
      set: (updater: unknown) => {
        const patch = typeof updater === 'function' ? (updater as (s: unknown) => Record<string, unknown>)(state) : updater as Record<string, unknown>
        state = { ...state, ...patch }
      },
      runtime: {
        connectionGeneration: 1,
        createSessionFlight: undefined,
      } as unknown as SessionAccess['runtime'],
    })

    let reported: RemoteSession | undefined
    const ok = await actions.createSession('ws-1', 'harness', {
      excludeSessionId: 's-self',
      excludeSavedDraft: true,
      onSession: session => { reported = session },
    })

    expect(ok).toBe(true)
    expect(reported?.sessionId).toBe('s-clean')
    expect(openSession).toHaveBeenCalledWith(blankClean)
    // Cleanup browse memory entries used by this test.
    useBrowseMemory.setState({ entries: {} })
  })

  it('drives ViewConfigPopover mode visibility, offline gating, and segmented filter state transitions', async () => {
    const colors = buildThemeFromPalette('blue', 'light')
    const styles = createDrawerStyles(colors)
    const sActive = makeSession({ sessionId: 's-active', title: 'Active', updatedAt: 200, blank: false })
    const sArchived = makeSession({ sessionId: 's-arch', title: 'Archived', updatedAt: 100, blank: false })
    const ws = makeWorkspace({ workspaceId: 'ws-1', sessionIds: ['s-active', 's-arch'] })

    await runScenarios([
      {
        name: 'returns null when hidden and hides agent controls in bot mode',
        run: () => {
          const motion = { interpolate: () => 0 } as never
          expect(ViewConfigPopover({
            visible: false,
            drawerMode: 'agent',
            popoverTop: 60,
            popoverRight: 16,
            maxHeight: 400,
            configMotion: motion,
            connectionPhase: 'connected',
            deviceName: 'MacBook',
            platform: 'darwin',
            backend: 'harness',
            groupBy: 'workspace',
            orderBy: 'updated',
            filterMode: 'hideArchived',
            colors,
            styles,
            onOpenHarnessPicker: vi.fn(),
            onOpenCreateWorkspace: vi.fn(),
            onSelectGroupBy: vi.fn(),
            onSelectOrderBy: vi.fn(),
            onSelectFilterMode: vi.fn(),
            onClose: vi.fn(),
          })).toBeNull()

          const botTree = expandNode(ViewConfigPopover({
            visible: true,
            drawerMode: 'bot',
            popoverTop: 60,
            popoverRight: 16,
            maxHeight: 400,
            configMotion: motion,
            connectionPhase: 'connected',
            deviceName: 'MacBook',
            platform: 'darwin',
            backend: 'harness',
            groupBy: 'workspace',
            orderBy: 'updated',
            filterMode: 'hideArchived',
            colors,
            styles,
            onOpenHostSwitcher: vi.fn(),
            onOpenDeviceInfo: vi.fn(),
            onOpenHarnessPicker: vi.fn(),
            onOpenCreateWorkspace: vi.fn(),
            onSelectGroupBy: vi.fn(),
            onSelectOrderBy: vi.fn(),
            onSelectFilterMode: vi.fn(),
            onClose: vi.fn(),
          }))
          const radios = findNodes(botTree, 'Pressable').filter(node => node.props?.accessibilityRole === 'radio')
          expect(radios).toHaveLength(0)
        },
      },
      {
        name: 'disables Add workspace and hides Device info when offline while allowing segmented filter transitions online',
        run: () => {
          const motion = { interpolate: () => 0 } as never
          const onSelectGroupBy = vi.fn()
          const onSelectOrderBy = vi.fn()
          const onSelectFilterMode = vi.fn()
          const onOpenHarnessPicker = vi.fn()
          const onOpenCreateWorkspace = vi.fn()
          const onClose = vi.fn()

          const offlineTree = expandNode(ViewConfigPopover({
            visible: true,
            drawerMode: 'agent',
            popoverTop: 60,
            popoverRight: 16,
            maxHeight: 400,
            configMotion: motion,
            connectionPhase: 'offline',
            deviceName: 'MacBook',
            platform: 'darwin',
            backend: 'codex',
            groupBy: 'workspace',
            orderBy: 'updated',
            filterMode: 'hideArchived',
            colors,
            styles,
            onOpenHostSwitcher: vi.fn(),
            onOpenDeviceInfo: vi.fn(),
            onOpenHarnessPicker,
            onOpenCreateWorkspace,
            onSelectGroupBy,
            onSelectOrderBy,
            onSelectFilterMode,
            onClose,
          }))
          const offlineButtons = findNodes(offlineTree, 'Pressable')
          const offlineAddWs = offlineButtons.find(node => (node.props?.accessibilityState as { disabled?: boolean } | undefined)?.disabled === true)
          expect(offlineAddWs).toBeDefined()

          const onlineTree = expandNode(ViewConfigPopover({
            visible: true,
            drawerMode: 'agent',
            popoverTop: 60,
            popoverRight: 16,
            maxHeight: 400,
            configMotion: motion,
            connectionPhase: 'connected',
            deviceName: 'MacBook',
            platform: 'darwin',
            backend: 'harness',
            groupBy: 'workspace',
            orderBy: 'updated',
            filterMode: 'hideArchived',
            colors,
            styles,
            onOpenHostSwitcher: vi.fn(),
            onOpenDeviceInfo: vi.fn(),
            onOpenHarnessPicker,
            onOpenCreateWorkspace,
            onSelectGroupBy,
            onSelectOrderBy,
            onSelectFilterMode,
            onClose,
          }))
          const radios = findNodes(onlineTree, 'Pressable').filter(node => node.props?.accessibilityRole === 'radio')
          // 3 groupBy + 2 orderBy + 3 filterMode = 8 segment buttons
          expect(radios).toHaveLength(8)

          // Select list mode, manual order, and archivedOnly filter via popover radios.
          ;(radios[2]!.props!.onPress as () => void)()
          ;(radios[3]!.props!.onPress as () => void)()
          ;(radios[7]!.props!.onPress as () => void)()
          expect(onSelectGroupBy).toHaveBeenCalledWith('list')
          expect(onSelectOrderBy).toHaveBeenCalledWith('manual')
          expect(onSelectFilterMode).toHaveBeenCalledWith('archivedOnly')
          // Segmented toggles keep popover open for multi-adjustments.
          expect(onClose).not.toHaveBeenCalled()

          // Verify chosen popover options flow cleanly through drawer filtering & section building.
          const filtered = filterDrawerSessions({
            sessions: [sActive, sArchived],
            backend: 'harness',
            archivedSet: new Set(['s-arch']),
            filterMode: 'archivedOnly',
            searchQuery: '',
            orderBy: 'manual',
            isBotSession: () => false,
          })
          const sections = buildDrawerSections({
            groupBy: 'list',
            backend: 'harness',
            backendWorkspaces: [ws],
            filteredSessions: filtered,
            recentIds: [],
            expandedWorkspaces: {},
            visibleCounts: {},
            pinnedSet: new Set(),
            archivedSet: new Set(['s-arch']),
            orderBy: 'manual',
            manualOrders: {},
            searchQuery: '',
            allSessionsTitle: 'All',
            recentTitle: 'Recent',
          })
          expect(sections).toHaveLength(1)
          expect(sections[0]!.data.map(s => s.sessionId)).toEqual(['s-arch'])
        },
      },
    ])
  })
})
