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
import {
  clampQuoteExpandedIndices,
  extractSelectedText,
  formatCollapsedQuotePreview,
  formatQuoteText,
  isFullTextSelection,
  parseMessageQuotes,
  removeQuoteExpandedIndex,
  toggleQuoteExpanded,
} from '../src/ui/quote-helpers'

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

  it('trims selected quotes and preserves multiple quotes across updates', () => {
    const scope = browseScope({
      config: { baseUrl: 'https://test.server', account: 'test@example.com' },
      selectedDevice: { deviceId: 'dev-1', identityKey: 'key-1' } as any,
    })
    const sessionId = 'session-quote-multi'
    const key = browseKey(scope, sessionId)

    const stateMock = {
      config: { baseUrl: 'https://test.server', account: 'test@example.com' },
      selectedDevice: { deviceId: 'dev-1', identityKey: 'key-1' },
      selectedSession: { sessionId, backend: 'harness' },
    }
    const actions = createSessionActions({ get: () => stateMock as any, set: vi.fn(), runtime: {} as any })
    actions.quoteChatMessage('  line one\nline two  ', sessionId)
    actions.quoteChatMessage('second excerpt', sessionId)

    const entry = useBrowseMemory.getState().entries[key]
    expect(entry?.quotes).toEqual(['line one\nline two', 'second excerpt'])

    const serialized = `${entry!.quotes!.map(formatQuoteText).join('\n\n')}\n\nFollow-up question`
    expect(parseMessageQuotes(serialized)).toEqual({
      quotes: ['line one\nline two', 'second excerpt'],
      body: 'Follow-up question',
    })

    // Removing the first quote keeps the second quote intact.
    updateBrowseEntry(scope, sessionId, { quotes: entry!.quotes!.filter((_, i) => i !== 0) })
    expect(useBrowseMemory.getState().entries[key]?.quotes).toEqual(['second excerpt'])
  })
})

describe('Text selection extraction for Ask Agent', () => {
  it('extracts normal, reversed, and out-of-bounds selection ranges safely', () => {
    const sample = 'Hello streaming world'
    expect(extractSelectedText(sample, { start: 6, end: 15 })).toBe('streaming')
    expect(extractSelectedText(sample, { start: 15, end: 6 })).toBe('streaming')
    expect(extractSelectedText(sample, { start: -5, end: 5 })).toBe('Hello')
    expect(extractSelectedText(sample, { start: 16, end: 999 })).toBe('world')
    expect(extractSelectedText(sample, { start: 4, end: 4 })).toBe('')
  })

  it('detects full-text selection regardless of handle direction or clamping', () => {
    expect(isFullTextSelection(10, { start: 0, end: 10 })).toBe(true)
    expect(isFullTextSelection(10, { start: 10, end: 0 })).toBe(true)
    expect(isFullTextSelection(10, { start: -2, end: 15 })).toBe(true)
    expect(isFullTextSelection(10, { start: 0, end: 9 })).toBe(false)
    expect(isFullTextSelection(10, { start: 1, end: 10 })).toBe(false)
    expect(isFullTextSelection(10, { start: 4, end: 4 })).toBe(false)
    expect(isFullTextSelection(0, { start: 0, end: 0 })).toBe(true)
  })
})

describe('Composer quote card expand/collapse and removal state', () => {
  it('toggles individual quote expansion without affecting other quotes', () => {
    const initial = new Set<number>()
    const expandedFirst = toggleQuoteExpanded(initial, 0)
    expect([...expandedFirst]).toEqual([0])

    const expandedBoth = toggleQuoteExpanded(expandedFirst, 2)
    expect([...expandedBoth].sort()).toEqual([0, 2])

    const collapsedFirst = toggleQuoteExpanded(expandedBoth, 0)
    expect([...collapsedFirst]).toEqual([2])
  })

  it('shifts higher expanded indices down when an earlier quote is removed', () => {
    const expanded = new Set<number>([0, 2, 3])
    const afterRemovingFirst = removeQuoteExpandedIndex(expanded, 0)
    expect([...afterRemovingFirst].sort()).toEqual([1, 2])

    const afterRemovingMiddle = removeQuoteExpandedIndex(afterRemovingFirst, 1)
    expect([...afterRemovingMiddle].sort()).toEqual([1])
  })

  it('clamps out-of-bounds expanded indices when quotes shrink externally', () => {
    const expanded = new Set<number>([0, 1, 3])
    expect([...clampQuoteExpandedIndices(expanded, 2)].sort()).toEqual([0, 1])
    expect([...clampQuoteExpandedIndices(expanded, 0)]).toEqual([])
  })

  it('normalizes multi-line whitespace for collapsed quote previews', () => {
    expect(formatCollapsedQuotePreview('  first line\n\n  second\tline  ')).toBe('first line second line')
  })
})
