/**
 * End-to-end check of the F1 bucket reuse inside the real `useSessionUiArtifacts` hook.
 *
 * `sameArtifacts` on its own is only a predicate. What matters is that
 * `useSessionUiArtifacts`, run across renders over an unchanged or text-only
 * updated message list, preserves bucket and `cards` references so
 * `ChatProcessGroup` keeps its props, while advancing on `ui_patch` and
 * clearing caches on session switch.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const hookHarness = vi.hoisted(() => {
  let cursor = 0
  let refSlots: Array<{ current: unknown } | undefined> = []
  let memoSlots: Array<{ value: unknown; deps?: readonly unknown[] } | undefined> = []

  return {
    reset() {
      cursor = 0
      refSlots = []
      memoSlots = []
    },
    beginRender() {
      cursor = 0
    },
    useRef<T>(initial: T): { current: T } {
      const idx = cursor++
      if (refSlots[idx] === undefined) {
        refSlots[idx] = { current: initial }
      }
      return refSlots[idx] as { current: T }
    },
    useMemo<T>(factory: () => T, deps?: readonly unknown[]): T {
      const idx = cursor++
      const prev = memoSlots[idx]
      const unchanged =
        prev !== undefined
        && deps !== undefined
        && prev.deps !== undefined
        && deps.length === prev.deps.length
        && deps.every((dep, i) => Object.is(dep, prev.deps![i]))
      if (unchanged) return prev.value as T
      const value = factory()
      memoSlots[idx] = { value, deps }
      return value
    },
  }
})

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useRef: <T,>(initial: T) => hookHarness.useRef(initial),
    useMemo: <T,>(factory: () => T, deps?: readonly unknown[]) => hookHarness.useMemo(factory, deps),
  }
})

import { useSessionUiArtifacts } from '../src/screens/chat/use-session-ui-artifacts'
import { chatSections } from '../src/state/message-helpers'
import type { ChatItem, ChatMessage, ToolActivity } from '../src/types'

const HOST = 'host-1'
const SESSION = 'session-1'

function user(id: string, sessionId = SESSION): ChatMessage {
  return { kind: 'message', id, sessionId, createdAt: 0, role: 'user', text: id }
}

function assistant(id: string, turn: string, text: string, sessionId = SESSION): ChatMessage {
  return { kind: 'message', id, sessionId, createdAt: 0, turn, role: 'assistant', text, replyGroup: turn }
}

function uiTool(id: string, turn: string, seq = 1, sessionId = SESSION): ToolActivity {
  return {
    kind: 'tool',
    id,
    sessionId,
    createdAt: seq,
    turn,
    toolName: 'ui_render',
    toolKey: 'ui_render',
    state: 'finished',
    // safeTree requires { root, components } with root present among unique ids.
    arguments: JSON.stringify({ root: 'root', components: [{ id: 'root', type: 'view' }] }),
    uiResultMeta: { ok: true, policy: {} },
    nativeSeq: seq,
    nativeRevisionSeq: seq,
  }
}

function uiPatchTool(id: string, targetUiId: string, baseVersion: number, turn: string, seq: number, sessionId = SESSION): ToolActivity {
  return {
    kind: 'tool',
    id,
    sessionId,
    createdAt: seq,
    turn,
    toolName: 'ui_patch',
    toolKey: 'ui_patch',
    state: 'finished',
    arguments: JSON.stringify({ uiId: targetUiId, baseVersion, ops: [] }),
    uiResultMeta: {
      ok: true,
      ui: {
        uiId: targetUiId,
        version: baseVersion + 1,
        root: 'root',
        components: [{ id: 'root', type: 'view' }],
      },
    },
    nativeSeq: seq,
    nativeRevisionSeq: seq,
  }
}

function renderHook(params: Parameters<typeof useSessionUiArtifacts>[0]) {
  hookHarness.beginRender()
  return useSessionUiArtifacts(params)
}

describe('F1 bucket reuse via real useSessionUiArtifacts hook', () => {
  beforeEach(() => {
    hookHarness.reset()
  })

  it('keeps uiBySection, bucket, cards, and visibleUiIds references when a later delta changes only text', () => {
    const items1: ChatItem[] = [
      user('u1'),
      uiTool('tool-ui-1', 't1'),
      assistant('a1', 't1', 'first'),
    ]
    const sections1 = chatSections(items1)
    const res1 = renderHook({
      messages: items1,
      visibleSections: sections1,
      hostId: HOST,
      sessionId: SESSION,
      backend: 'harness',
    })

    const keyWithCard = res1.uiBySection.size > 0 ? [...res1.uiBySection.keys()][0] : undefined
    expect(keyWithCard).toBeDefined()
    const stableKey = keyWithCard as string

    // A streaming delta: assistant text grows, nothing about the card changes.
    const streamed: ChatItem[] = items1.map(item =>
      item.id === 'a1' && item.kind === 'message' ? { ...item, text: item.text + '!' } : item)
    const sections2 = chatSections(streamed, sections1)
    const res2 = renderHook({
      messages: streamed,
      visibleSections: sections2,
      hostId: HOST,
      sessionId: SESSION,
      backend: 'harness',
    })

    expect(res2.uiBySection).toBe(res1.uiBySection)
    expect(res2.uiBySection.get(stableKey)).toBe(res1.uiBySection.get(stableKey))
    expect(res2.uiBySection.get(stableKey)?.cards).toBe(res1.uiBySection.get(stableKey)?.cards)
    expect(res2.visibleUiIds).toBe(res1.visibleUiIds)
  })

  it('replaces the bucket when a real ui_patch advances card version while keeping visibleUiIds stable', () => {
    const base: ChatItem[] = [
      user('u1'),
      uiTool('tool-ui-1', 't1', 1),
    ]
    const sections1 = chatSections(base)
    const res1 = renderHook({
      messages: base,
      visibleSections: sections1,
      hostId: HOST,
      sessionId: SESSION,
      backend: 'harness',
    })

    const key = [...res1.uiBySection.keys()][0]
    if (key === undefined) throw new Error('expected a bucket')

    const patched: ChatItem[] = [
      ...base,
      uiPatchTool('patch-1', 'tool-ui-1', 1, 't1', 2),
    ]
    const sections2 = chatSections(patched, sections1)
    const res2 = renderHook({
      messages: patched,
      visibleSections: sections2,
      hostId: HOST,
      sessionId: SESSION,
      backend: 'harness',
    })

    expect(res2.uiBySection).not.toBe(res1.uiBySection)
    expect(res2.uiBySection.get(key)).not.toBe(res1.uiBySection.get(key))
    expect(res2.uiBySection.get(key)?.cards[0]?.version).toBe(2)
    expect(res2.visibleUiIds).toBe(res1.visibleUiIds)
  })

  it('invalidates cached buckets immediately when switching sessionId', () => {
    const items1: ChatItem[] = [
      user('u1', 'session-1'),
      uiTool('tool-ui-1', 't1', 1, 'session-1'),
    ]
    const sections1 = chatSections(items1)
    const res1 = renderHook({
      messages: items1,
      visibleSections: sections1,
      hostId: HOST,
      sessionId: 'session-1',
      backend: 'harness',
    })

    const items2: ChatItem[] = [
      user('u2', 'session-2'),
      uiTool('tool-ui-1', 't1', 1, 'session-2'),
    ]
    const sections2 = chatSections(items2)
    const res2 = renderHook({
      messages: items2,
      visibleSections: sections2,
      hostId: HOST,
      sessionId: 'session-2',
      backend: 'harness',
    })

    const key2 = [...res2.uiBySection.keys()][0]
    if (key2 === undefined) throw new Error('expected a bucket in session-2')
    expect(res2.uiBySection).not.toBe(res1.uiBySection)
    expect(res2.uiBySection.get(key2)?.cards[0]?.sessionId).toBe('session-2')
  })
})
