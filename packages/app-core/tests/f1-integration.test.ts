/**
 * End-to-end check of the F1 bucket stabilization inside real `useSessionUiArtifacts`.
 *
 * Drives the actual hook with a minimal React `useRef`/`useMemo` harness so
 * `sameArtifacts` and synchronous `scopeRef` invalidation are verified directly.
 */
import { describe, expect, it, vi } from 'vitest'

const hookHarness = vi.hoisted(() => {
  const refs: Array<{ current: unknown }> = []
  const memos: Array<{ deps: readonly unknown[]; value: unknown }> = []
  let refCursor = 0
  let memoCursor = 0
  return {
    reset() {
      refs.length = 0
      memos.length = 0
      refCursor = 0
      memoCursor = 0
    },
    beginRender() {
      refCursor = 0
      memoCursor = 0
    },
    useRef<T>(initial: T): { current: T } {
      const idx = refCursor++
      if (idx >= refs.length) refs.push({ current: initial })
      return refs[idx]! as { current: T }
    },
    useMemo<T>(factory: () => T, deps: readonly unknown[]): T {
      const idx = memoCursor++
      const prev = memos[idx]
      if (
        prev !== undefined
        && prev.deps.length === deps.length
        && deps.every((dep, i) => Object.is(dep, prev.deps[i]))
      ) {
        return prev.value as T
      }
      const value = factory()
      memos[idx] = { deps, value }
      return value
    },
  }
})

vi.mock('react', () => ({
  useRef: hookHarness.useRef,
  useMemo: hookHarness.useMemo,
}))

import { useSessionUiArtifacts } from '../src/screens/chat/use-session-ui-artifacts'
import { chatSections } from '../src/state/message-helpers'
import type { ChatItem, ChatMessage, ToolActivity } from '../src/types'

const HOST = 'host-1'
const SESSION = 'session-1'

function user(id: string): ChatMessage {
  return { kind: 'message', id, sessionId: SESSION, createdAt: 0, role: 'user', text: id }
}

function uiTool(id: string, turn: string, uiId: string, version = 1): ToolActivity {
  const isPatch = version > 1
  const tree = { root: 'root', components: [{ id: 'root', type: 'view' }] }
  return {
    kind: 'tool',
    id,
    sessionId: SESSION,
    createdAt: version,
    turn,
    toolName: isPatch ? 'ui_patch' : 'ui_render',
    toolKey: isPatch ? 'ui_patch' : 'ui_render',
    state: 'finished',
    arguments: JSON.stringify(
      isPatch
        ? { uiId, baseVersion: version - 1, ops: [{ op: 'setProps', id: 'root', props: { title: `v${version}` } }] }
        : tree,
    ),
    uiResultMeta: {
      ok: true,
      policy: {},
      ...(isPatch ? { ui: { ...tree, uiId, version } } : {}),
    },
    nativeSeq: version,
  } as ToolActivity
}

describe('F1 bucket reuse over real useSessionUiArtifacts', () => {
  it('keeps bucket references when streaming text changes and replaces on version bump or scope switch', () => {
    hookHarness.reset()
    const items: ChatItem[] = [
      user('u1'),
      uiTool('tool-ui-1', 't1', 'tool-ui-1', 1),
      { kind: 'message', id: 'a1', sessionId: SESSION, createdAt: 2, turn: 't1', role: 'assistant', text: 'first', replyGroup: 't1' },
    ]
    const sections1 = chatSections(items)

    hookHarness.beginRender()
    const first = useSessionUiArtifacts({
      messages: items,
      visibleSections: sections1,
      hostId: HOST,
      sessionId: SESSION,
      backend: 'harness',
    })
    const bucketKey = [...first.uiBySection.keys()][0]
    expect(bucketKey).toBeDefined()
    const firstBucket = first.uiBySection.get(bucketKey!)

    // Streaming delta changes only text; artifact buckets and visibleUiIds keep exact reference identity.
    const streamed: ChatItem[] = items.map(item =>
      item.id === 'a1' && item.kind === 'message' ? { ...item, text: item.text + '!' } : item)
    const sections2 = chatSections(streamed, sections1)
    hookHarness.beginRender()
    const second = useSessionUiArtifacts({
      messages: streamed,
      visibleSections: sections2,
      hostId: HOST,
      sessionId: SESSION,
      backend: 'harness',
    })
    expect(second.uiBySection).toBe(first.uiBySection)
    expect(second.uiBySection.get(bucketKey!)).toBe(firstBucket)
    expect(second.visibleUiIds).toBe(first.visibleUiIds)

    // ui_patch advancing the artifact version invalidates the bucket reference.
    const patched: ChatItem[] = [...streamed, uiTool('tool-ui-patch', 't1', 'tool-ui-1', 2)]
    const sections3 = chatSections(patched, sections2)
    hookHarness.beginRender()
    const third = useSessionUiArtifacts({
      messages: patched,
      visibleSections: sections3,
      hostId: HOST,
      sessionId: SESSION,
      backend: 'harness',
    })
    const thirdBucket = third.uiBySection.get(bucketKey!)
    expect(thirdBucket).not.toBe(firstBucket)
    expect(thirdBucket?.cards[0]?.version).toBe(2)

    // Switching sessionId synchronously clears the cached buckets before projection.
    const otherSessionItems: ChatItem[] = [
      { ...user('u2'), sessionId: 'session-2' },
      { ...uiTool('tool-ui-1', 't1', 'tool-ui-1', 1), sessionId: 'session-2' },
    ]
    const sections4 = chatSections(otherSessionItems)
    hookHarness.beginRender()
    const fourth = useSessionUiArtifacts({
      messages: otherSessionItems,
      visibleSections: sections4,
      hostId: HOST,
      sessionId: 'session-2',
      backend: 'harness',
    })
    const fourthKey = [...fourth.uiBySection.keys()][0]
    expect(fourth.uiBySection.get(fourthKey!)?.cards[0]?.sessionId).toBe('session-2')
    expect(fourth.uiBySection.get(fourthKey!)).not.toBe(thirdBucket)

    // Entering an early-return scope (non-harness backend) must synchronously clear caches so returning does not reuse stale buckets.
    hookHarness.beginRender()
    const codexView = useSessionUiArtifacts({
      messages: [],
      visibleSections: [],
      hostId: HOST,
      sessionId: 'codex-1',
      backend: 'codex',
    })
    expect(codexView.uiBySection.size).toBe(0)

    hookHarness.beginRender()
    const returnedToS2 = useSessionUiArtifacts({
      messages: otherSessionItems,
      visibleSections: sections4,
      hostId: HOST,
      sessionId: 'session-2',
      backend: 'harness',
    })
    expect(returnedToS2.uiBySection.get(fourthKey!)).not.toBe(fourth.uiBySection.get(fourthKey!))
  })
})
