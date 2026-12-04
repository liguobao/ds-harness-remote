import { describe, expect, it, vi } from 'vitest'

vi.mock('expo-haptics', () => ({ impactAsync: vi.fn(), ImpactFeedbackStyle: { Light: 'light' } }))
vi.mock('../src/services/storage', () => ({
  loadCodexPermissionPresets: async () => ({}),
  saveCodexPermissionPreset: vi.fn(),
  saveRecentWorkspaces: vi.fn(),
  loadDeviceCredentials: vi.fn(),
  saveDeviceCredentials: vi.fn(),
}))
vi.mock('../src/services/login', () => ({}))
vi.mock('../src/services/server-session', () => ({ serverSession: { authenticate: vi.fn() } }))

import { useBrowseMemory, updateBrowseEntry, browseScope, browseKey } from '../src/services/browse-memory'
import { createSessionActions } from '../src/state/session-actions'

describe('Quote state and session integration', () => {
  it('adds quotes to browse-memory for target session via quoteChatMessage', () => {
    const scope = browseScope({
      config: { baseUrl: 'https://test.server', account: 'test@example.com' },
      selectedDevice: { deviceId: 'dev-1', identityKey: 'key-1' } as any,
    })
    const sessionId = 'session-quote-1'
    const key = browseKey(scope, sessionId)

    const stateMock = {
      config: { baseUrl: 'https://test.server', account: 'test@example.com' },
      selectedDevice: { deviceId: 'dev-1', identityKey: 'key-1' },
      selectedSession: { sessionId, backend: 'harness' },
      connection: { phase: 'connected' },
      sessions: [],
      sessionLifecycles: {},
      messages: {},
      feedbackBySession: {},
    }

    const setMock = vi.fn()
    const getMock = vi.fn().mockReturnValue(stateMock)
    const runtimeMock = {
      connection: {
        requireProxy: vi.fn(),
      },
    }

    const actions = createSessionActions({ get: getMock, set: setMock, runtime: runtimeMock as any })
    actions.quoteChatMessage('First quoted message', sessionId)

    const entry = useBrowseMemory.getState().entries[key]
    expect(entry?.quotes).toEqual(['First quoted message'])

    actions.quoteChatMessage('Second quoted message', sessionId)
    const updated = useBrowseMemory.getState().entries[key]
    expect(updated?.quotes).toEqual(['First quoted message', 'Second quoted message'])
  })

  it('ignores empty or whitespace-only quotes', () => {
    const scope = browseScope({
      config: { baseUrl: 'https://test.server', account: 'test@example.com' },
      selectedDevice: { deviceId: 'dev-1', identityKey: 'key-1' } as any,
    })
    const sessionId = 'session-quote-empty'
    const key = browseKey(scope, sessionId)

    const stateMock = {
      config: { baseUrl: 'https://test.server', account: 'test@example.com' },
      selectedDevice: { deviceId: 'dev-1', identityKey: 'key-1' },
      selectedSession: { sessionId, backend: 'harness' },
    }
    const actions = createSessionActions({ get: () => stateMock as any, set: vi.fn(), runtime: {} as any })
    actions.quoteChatMessage('   ', sessionId)

    const entry = useBrowseMemory.getState().entries[key]
    expect(entry?.quotes).toBeUndefined()
  })
})
