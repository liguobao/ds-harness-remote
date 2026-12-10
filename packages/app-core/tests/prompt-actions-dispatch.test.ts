import { describe, expect, it, vi } from 'vitest'

vi.mock('react-native', () => ({ AppState: { addEventListener: vi.fn() }, Platform: { OS: 'android' } }))
vi.mock('expo-modules-core', () => ({}))
vi.mock('expo', () => ({ requireOptionalNativeModule: () => undefined }))
vi.mock('expo-haptics', () => ({
  impactAsync: vi.fn(async () => undefined),
  notificationAsync: vi.fn(async () => undefined),
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium' },
  NotificationFeedbackType: { Success: 'success', Warning: 'warning' },
}))
vi.mock('expo-application', () => ({ applicationId: 'io.github.liguobao.dshremote' }))
vi.mock('expo-device', () => ({ modelName: 'TestPhone' }))
vi.mock('expo-crypto', () => ({
  getRandomBytes: (n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n)),
  randomUUID: () => globalThis.crypto.randomUUID(),
}))
vi.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///app/',
  getInfoAsync: async () => ({ exists: false }),
  readAsStringAsync: async () => '',
  writeAsStringAsync: async () => undefined,
  moveAsync: async () => undefined,
}))
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1,
  getItemAsync: async () => null,
  setItemAsync: async () => undefined,
  deleteItemAsync: async () => undefined,
}))
vi.mock('../src/services/rpc-id', () => ({ createNativeRpcId: () => 'rpc-dispatch-1' }))

import { createPromptActions } from '../src/state/prompt-actions'
import { resolveOptimisticAcpTitle } from '../src/state/prompt-dispatch'
import type { ChatItem, PromptImage, RemoteSession } from '../src/types'

const SAMPLE_IMAGE: PromptImage = {
  uri: 'file:///tmp/screenshot.png',
  mediaType: 'image/png',
  data: 'AAAA',
  bytes: 3,
  width: 10,
  height: 10,
  name: 'screenshot.png',
}

function createHarnessHarness(
  session: RemoteSession,
  overrides: {
    state?: Record<string, unknown>
    runtime?: Record<string, unknown>
  } = {},
) {
  let state: Record<string, any> = {
    connection: { phase: 'connected' },
    selectedSession: session,
    sessions: [session],
    messages: { [session.sessionId]: [] as ChatItem[] },
    busyAction: undefined,
    busySendMode: 'queue',
    acpReadOnlySessionId: undefined,
    codexReadySessionId: undefined,
    error: undefined,
    commandResult: undefined,
    ...overrides.state,
  }
  const set = (updater: any) => {
    const patch = typeof updater === 'function' ? updater(state) : updater
    state = { ...state, ...patch }
  }
  const runtime: Record<string, any> = {
    sessionLoadGeneration: 1,
    connectionGeneration: 1,
    flushPendingMuxFrames: vi.fn(),
    flushPendingCursorFrames: vi.fn(),
    flushPendingCodexFrames: vi.fn(),
    ensureCursorStream: vi.fn(async () => undefined),
    isCodexTurnCompleted: vi.fn(() => false),
    connection: {},
    ...overrides.runtime,
  }
  const actions = createPromptActions({
    get: () => state as never,
    set,
    runtime: runtime as never,
  })
  return {
    actions,
    runtime,
    getState: () => state,
    setState: set,
  }
}

describe('prompt-actions sendMessage dispatch stages', () => {
  it('fails closed with rejected before inserting an optimistic row when offline or ACP read-only', async () => {
    const session: RemoteSession = {
      sessionId: 'harness:s-offline',
      backend: 'harness',
      updatedAt: 1,
      running: false,
      blank: false,
    }
    const sessionPrompt = vi.fn(async () => undefined)
    const offline = createHarnessHarness(session, {
      state: { connection: { phase: 'offline' } },
      runtime: { connection: { requireProxy: () => ({ sessionPrompt }) } },
    })

    expect(await offline.actions.sendMessage('draft must stay')).toBe('rejected')
    expect(offline.getState().messages[session.sessionId]).toEqual([])
    expect(offline.getState().busyAction).toBeUndefined()
    expect(sessionPrompt).not.toHaveBeenCalled()

    const acpSession: RemoteSession = {
      sessionId: 'cursor:native-ro',
      nativeId: 'native-ro',
      backend: 'cursor',
      updatedAt: 1,
      running: false,
      blank: false,
    }
    const prompt = vi.fn(async () => ({ accepted: true, stopReason: 'in_progress' }))
    const readOnly = createHarnessHarness(acpSession, {
      state: { acpReadOnlySessionId: acpSession.sessionId },
      runtime: { connection: { requireCursor: () => ({ prompt }) } },
    })

    expect(await readOnly.actions.sendMessage('read-only draft')).toBe('rejected')
    expect(readOnly.getState().messages[acpSession.sessionId]).toEqual([])
    expect(readOnly.getState().busyAction).toBeUndefined()
    expect(prompt).not.toHaveBeenCalled()
  })

  it('guards Codex thread/resume and turn/start with post-await isCurrentTarget checks', async () => {
    const codexSession: RemoteSession = {
      sessionId: 'codex:thread-1',
      nativeId: 'thread-1',
      backend: 'codex',
      updatedAt: 1,
      running: false,
      blank: false,
    }

    // Case 1: generation advances during thread/resume -> marks optimistic row failed, returns rejected, skips turn/start
    const resumeStaleRequest = vi.fn(async (method: string) => {
      if (method === 'thread/resume') {
        resumeStale.runtime.sessionLoadGeneration += 1
        return {}
      }
      throw new Error(`unexpected ${method}`)
    })
    const resumeStale = createHarnessHarness(codexSession, {
      state: { codexReadySessionId: codexSession.sessionId },
      runtime: {
        activeCodexStream: {},
        activeCodexTimeline: { session: { nativeId: 'thread-1', status: 'idle' } },
        connection: { requireCodex: () => ({ request: resumeStaleRequest }) },
      },
    })

    expect(await resumeStale.actions.sendMessage('hello codex')).toBe('rejected')
    expect(resumeStaleRequest).toHaveBeenCalledTimes(1)
    expect(resumeStaleRequest).toHaveBeenCalledWith('thread/resume', { threadId: 'thread-1' })
    expect(resumeStale.getState().busyAction).toBeUndefined()
    const failedRow = resumeStale.getState().messages[codexSession.sessionId][0] as Extract<ChatItem, { kind: 'message' }>
    expect(failedRow.id).toBe('local:rpc-dispatch-1')
    expect(failedRow.sendState).toBe('failed')

    // Case 2: connection generation advances during turn/start -> clears busyAction, returns sent, does not mark running
    const startStaleRequest = vi.fn(async (method: string) => {
      if (method === 'thread/resume') return {}
      if (method === 'turn/start') {
        startStale.runtime.connectionGeneration += 1
        return { turn: { id: 'turn-99' } }
      }
      throw new Error(`unexpected ${method}`)
    })
    const startStale = createHarnessHarness(codexSession, {
      state: { codexReadySessionId: codexSession.sessionId },
      runtime: {
        activeCodexStream: {},
        activeCodexTimeline: { session: { nativeId: 'thread-1', status: 'idle' } },
        connection: { requireCodex: () => ({ request: startStaleRequest }) },
      },
    })

    expect(await startStale.actions.sendMessage('hello codex')).toBe('sent')
    expect(startStaleRequest).toHaveBeenCalledTimes(2)
    expect(startStale.getState().busyAction).toBeUndefined()
    expect(startStale.getState().selectedSession.running).toBe(false)
    expect(startStale.runtime.activeCodexTimeline.activeTurnId).toBeUndefined()
  })

  it('returns sent on Harness async /compact unconfirmed without replaying or inserting a local row', async () => {
    const session: RemoteSession = {
      sessionId: 'harness:s-compact',
      backend: 'harness',
      updatedAt: 1,
      running: false,
      blank: false,
    }
    const compactSessionTracked = vi.fn(async () => ({
      kind: 'unconfirmed' as const,
      message: 'Compaction still running on host',
    }))
    const sessionExecuteCommand = vi.fn(async () => ({ kind: 'ok', text: 'should not run' }))
    const sessionPrompt = vi.fn(async () => undefined)
    const harness = createHarnessHarness(session, {
      runtime: {
        connection: {
          requireProxy: () => ({
            supportsAsyncCompaction: true,
            compactSessionTracked,
            sessionExecuteCommand,
            sessionPrompt,
          }),
        },
      },
    })

    expect(await harness.actions.sendMessage('/compact')).toBe('sent')
    expect(compactSessionTracked).toHaveBeenCalledOnce()
    expect(compactSessionTracked).toHaveBeenCalledWith(session.sessionId)
    expect(sessionExecuteCommand).not.toHaveBeenCalled()
    expect(sessionPrompt).not.toHaveBeenCalled()
    expect(harness.getState().messages[session.sessionId]).toEqual([])
    expect(harness.getState().busyAction).toBeUndefined()
    expect(harness.getState().error).toBeUndefined()
    expect(harness.getState().commandResult).toEqual({
      sessionId: session.sessionId,
      text: 'Compaction still running on host',
    })
  })

  it.each(['cursor', 'pi'] as const)('rejects image attachments on %s ACP backend via rollback', async backend => {
    const session: RemoteSession = {
      sessionId: `${backend}:native-img`,
      nativeId: 'native-img',
      backend,
      updatedAt: 1,
      running: false,
      blank: false,
    }
    const prompt = vi.fn(async () => ({ accepted: true, stopReason: 'in_progress' }))
    const harness = createHarnessHarness(session, {
      runtime: {
        connection: {
          requireCursor: () => ({ prompt }),
          requirePi: () => ({ prompt }),
        },
      },
    })

    expect(await harness.actions.sendMessage('look at this', [SAMPLE_IMAGE])).toBe('kept')
    expect(harness.runtime.ensureCursorStream).not.toHaveBeenCalled()
    expect(prompt).not.toHaveBeenCalled()
    expect(harness.getState().busyAction).toBeUndefined()
    expect(harness.getState().selectedSession.running).toBe(false)
    const row = harness.getState().messages[session.sessionId][0] as Extract<ChatItem, { kind: 'message' }>
    expect(row.sendState).toBe('failed')
    expect(row.sendError).toBeTruthy()
  })

  it('leaves ACP running untouched on timeout/transport errors but rolls it back on deterministic failure', async () => {
    const makeAcpSession = (id: string): RemoteSession => ({
      sessionId: `cursor:${id}`,
      nativeId: id,
      backend: 'cursor',
      updatedAt: 1,
      running: false,
      blank: false,
    })

    // Timeout error -> unconfirmed, running stays true
    const timeoutSession = makeAcpSession('timeout-1')
    const timeoutHarness = createHarnessHarness(timeoutSession, {
      runtime: {
        connection: {
          requireCursor: () => ({
            prompt: vi.fn(async () => {
              throw new Error('RPC request timed out')
            }),
          }),
        },
      },
    })
    expect(await timeoutHarness.actions.sendMessage('slow prompt')).toBe('kept')
    expect(timeoutHarness.getState().selectedSession.running).toBe(true)
    expect(timeoutHarness.getState().sessions[0].running).toBe(true)
    expect(timeoutHarness.getState().busyAction).toBeUndefined()
    const timeoutRow = timeoutHarness.getState().messages[timeoutSession.sessionId][0] as Extract<ChatItem, { kind: 'message' }>
    expect(timeoutRow.sendState).toBe('unconfirmed')

    // Recoverable transport close -> unconfirmed, running stays true
    const transportSession = makeAcpSession('transport-1')
    const transportHarness = createHarnessHarness(transportSession, {
      runtime: {
        connection: {
          requireCursor: () => ({
            prompt: vi.fn(async () => {
              throw Object.assign(new Error('closed'), { code: 'TRANSPORT_CLOSED' })
            }),
          }),
        },
      },
    })
    expect(await transportHarness.actions.sendMessage('in-flight prompt')).toBe('kept')
    expect(transportHarness.getState().selectedSession.running).toBe(true)
    const transportRow = transportHarness.getState().messages[transportSession.sessionId][0] as Extract<ChatItem, { kind: 'message' }>
    expect(transportRow.sendState).toBe('unconfirmed')

    // Deterministic failure -> failed, running rolls back to original false
    const failureSession = makeAcpSession('fail-1')
    const failureHarness = createHarnessHarness(failureSession, {
      runtime: {
        connection: {
          requireCursor: () => ({
            prompt: vi.fn(async () => {
              throw new Error('prompt rejected by host')
            }),
          }),
        },
      },
    })
    expect(await failureHarness.actions.sendMessage('bad prompt')).toBe('kept')
    expect(failureHarness.getState().selectedSession.running).toBe(false)
    expect(failureHarness.getState().sessions[0].running).toBe(false)
    expect(failureHarness.getState().busyAction).toBeUndefined()
    const failedRow = failureHarness.getState().messages[failureSession.sessionId][0] as Extract<ChatItem, { kind: 'message' }>
    expect(failedRow.sendState).toBe('failed')
    expect(failedRow.sendError).toBe('prompt rejected by host')
  })

  it('derives optimistic ACP titles via pure resolveOptimisticAcpTitle helper', () => {
    expect(resolveOptimisticAcpTitle('hello world', undefined)).toBe('hello world')
    expect(resolveOptimisticAcpTitle('x'.repeat(80), undefined)).toBe('x'.repeat(60))
    expect(resolveOptimisticAcpTitle('', undefined).length).toBeGreaterThan(0)
    expect(resolveOptimisticAcpTitle('ignored', {
      meta: {
        version: 1,
        sourceBackend: 'codex',
        targetBackend: 'cursor',
        sourceSessionId: 'codex:1',
        sourceTitle: '  Fix auth race  ',
        preset: 'continue',
        turnsCount: 2,
        filesCount: 1,
        omittedTurns: 0,
        createdAt: 1,
      },
      contextBody: '',
      instruction: 'Follow up',
    })).toBe('Fix auth race')
  })
})
