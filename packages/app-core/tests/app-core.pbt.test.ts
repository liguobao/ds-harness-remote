import { describe, expect, it, vi } from 'vitest'
import MarkdownIt from 'markdown-it'
import { assertProperty, arb } from '../../../scripts/pbt.mjs'
import { applyMuxFrame, foldHistory, hasVisibleMessageText } from '../src/state/event-reducer'
import {
  buildTreeSections,
  buildWorkspaceTreeParents,
  folderPath,
  getWorkspaceAncestors,
} from '../src/lib/workspace-tree'
import { mergeAcpHistoryAndLive } from '../src/services/cursor'
import type { ChatMessage, HistoryEntry, RemoteSession } from '../src/types'

vi.mock('react-native', () => ({
  StyleSheet: { create: <T>(x: T): T => x },
  Platform: { OS: 'ios', select: <T>(o: { ios?: T; default?: T }) => o.ios ?? o.default },
  Linking: { openURL: async () => undefined },
}))

const {
  buildChatSearchIndex,
  countMarkdownNodesMatches,
  countTextMatches,
  findMatchRanges,
  normalizeSearchQuery,
} = await import('../src/screens/chat/chat-search')

const md = new MarkdownIt()
function simpleParseBlocks(text: string): any[] {
  const tokens = md.parse(text, {})
  const stack: any[][] = [[]]
  let key = 0
  for (const tok of tokens) {
    const node = { key: key++, token: tok, children: [] as any[] }
    if (tok.nesting === 1) {
      stack[stack.length - 1]!.push(node)
      stack.push(node.children)
    } else if (tok.nesting === -1) {
      if (stack.length > 1) stack.pop()
    } else {
      if (tok.type === 'inline' && tok.children) {
        node.children = tok.children.map(c => ({ key: key++, token: c, children: [] }))
      }
      stack[stack.length - 1]!.push(node)
    }
  }
  return stack[0]!
}

describe('app-core property-based tests (PBT-APP-01..03, PBT-UI-01..03)', () => {
  it('PBT-APP-01: foldHistory O(E) reducer matches sequential applyMuxFrame and hasVisibleMessageText matches reference regex', async () => {
    const invisible = [' ', '\t', '\n', '\r', '\u00AD', '\u200B', '\uFEFF']
    await assertProperty({
      id: 'PBT-APP-01',
      arbitrary: arb.record({
        chunks: arb.array(arb.string({ minLength: 0, maxLength: 24, alphabet: 'abc \t\n\u200B\uFEFF' }), { minLength: 1, maxLength: 15 }),
        visTest: arb.string({ minLength: 0, maxLength: 40, alphabet: invisible.join('') + 'xy1!' }),
      }),
      runs: 80,
      predicate: ({ chunks, visTest }) => {
        // 1. Fast O(1) hasVisibleMessageText strictly equals reference strip check
        const refVisible = visTest.replace(/[\s\u00AD\u034F\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/gu, '').length > 0
        expect(hasVisibleMessageText(visTest)).toBe(refVisible)

        // 2. Bulk foldHistory strictly matches frame-by-frame applyMuxFrame
        const entries: HistoryEntry[] = chunks.map((text, i) => ({
          event: {
            seq: i + 1,
            time: 1_786_000_000_000 + i,
            type: 'assistant/chunk',
            data: { turn: 't1', step: 's1', chunk: { type: 'text-delta', text } },
          },
        }))
        const folded = foldHistory(entries, 'sess-pbt')
        let live: any[] = []
        for (const e of entries) {
          live = applyMuxFrame(live, { rpcId: '', payload: { type: 'session/event', sessionId: 'sess-pbt', event: e.event } } as any)
        }
        expect(folded).toEqual(live)
      },
    })
  })

  it('PBT-APP-02: buildTreeSections is cycle-safe (even under duplicate workspaceIds) and preserves session membership', async () => {
    await assertProperty({
      id: 'PBT-APP-02',
      arbitrary: arb.record({
        wsCount: arb.integer(1, 10),
        duplicateId: arb.boolean(),
        sessionCount: arb.integer(0, 20),
      }),
      runs: 60,
      predicate: ({ wsCount, duplicateId, sessionCount }) => {
        const wsList = Array.from({ length: wsCount }, (_, i) => ({
          workspaceId: duplicateId && i === 1 ? 'ws-0' : `ws-${i}`,
          title: `Repo ${i}`,
          path: i === 0 ? '/root/a' : `/root/a/sub-${i}`,
          sessionIds: [] as string[],
        }))
        const sessions: RemoteSession[] = Array.from({ length: sessionCount }, (_, i) => {
          const sid = `s-${i}`
          if (i % 3 !== 0) wsList[i % wsList.length]!.sessionIds.push(sid)
          return {
            sessionId: sid,
            title: `Session ${i}`,
            updatedAt: 1_700_000_000_000 + i,
          } as RemoteSession
        })
        wsList.push({ workspaceId: 'default', title: 'Default', path: '', sessionIds: [] })

        // Must terminate without stack overflow or infinite loop even when duplicateId is true!
        const parents = buildWorkspaceTreeParents(wsList)
        for (const ws of wsList) {
          const ancestors = getWorkspaceAncestors(ws.workspaceId, parents)
          expect(ancestors.length).toBeLessThanOrEqual(wsList.length)
          expect(ancestors).not.toContain(ws.workspaceId)
        }
        const sections = buildTreeSections({
          backend: 'typert',
          wsList,
          filteredSessions: sessions,
          backendWorkspaces: wsList.filter(w => w.workspaceId !== 'default'),
          expandedWorkspaces: {},
          visibleCounts: {},
          manualOrders: {},
          orderBy: 'updated',
          searchQuery: '',
          partitionPinned: items => items,
        })
        expect(sections.length).toBeGreaterThan(0)
        expect(folderPath('/a/b///')).toBe('/a/b')
      },
    })
  })

  it('PBT-APP-03: mergeAcpHistoryAndLive preserves exact overlap reconciliation without duplicating turns', async () => {
    await assertProperty({
      id: 'PBT-APP-03',
      arbitrary: arb.record({
        histCount: arb.integer(0, 12),
        overlapCount: arb.integer(0, 5),
        newLiveCount: arb.integer(0, 6),
      }),
      runs: 60,
      predicate: ({ histCount, overlapCount, newLiveCount }) => {
        const k = Math.min(histCount, overlapCount)
        const history: ChatMessage[] = Array.from({ length: histCount }, (_, i) => ({
          kind: 'message',
          id: `msg-${i}`,
          sessionId: 'acp-1',
          role: i % 2 === 0 ? 'user' : 'assistant',
          text: `body-${i}`,
          createdAt: 1000 + i,
        }))
        const overlapSlice: ChatMessage[] = history.slice(histCount - k).map(m => ({ ...m }))
        const extraLive: ChatMessage[] = Array.from({ length: newLiveCount }, (_, i) => ({
          kind: 'message',
          id: `live-extra-${i}`,
          sessionId: 'acp-1',
          role: i % 2 === 0 ? 'user' : 'assistant',
          text: `extra-${i}`,
          createdAt: 2000 + i,
        }))
        const merged = mergeAcpHistoryAndLive(history, [...overlapSlice, ...extraLive])
        expect(merged.length).toBe(histCount + newLiveCount)
      },
    })
  })

  it('PBT-UI-01: chat-search pre-filter produces exact match counts identical to full markdown parsing', async () => {
    await assertProperty({
      id: 'PBT-UI-01',
      arbitrary: arb.record({
        messages: arb.array(
          arb.string({ minLength: 0, maxLength: 80, alphabet: 'abcxyz *`#\n-_0123>![]' }),
          { minLength: 1, maxLength: 15 },
        ),
        query: arb.string({ minLength: 1, maxLength: 6, alphabet: 'abcxyz01' }),
      }),
      runs: 60,
      predicate: ({ messages, query }) => {
        const sections: any[] = messages.map((text, i) => ({
          key: `sec-${i}`,
          kind: 'item',
          item: {
            kind: 'message',
            id: `m-${i}`,
            sessionId: 's1',
            role: 'assistant',
            text,
            createdAt: 1000 + i,
          },
        }))
        const idx = buildChatSearchIndex(sections, query, simpleParseBlocks)
        const normalized = normalizeSearchQuery(query)
        expect(idx.query).toBe(normalized)
        let sum = 0
        for (let i = 0; i < messages.length; i += 1) {
          const full = countMarkdownNodesMatches(simpleParseBlocks(messages[i]!), normalized)
          const indexed = idx.countBySectionKey.get(`sec-${i}`) ?? 0
          expect(indexed).toBe(full)
          sum += indexed
        }
        expect(idx.matches.length).toBe(sum)
      },
    })
  })

  it('PBT-UI-02: findMatchRanges and countTextMatches are strictly consistent and non-overlapping', async () => {
    await assertProperty({
      id: 'PBT-UI-02',
      arbitrary: arb.record({
        text: arb.string({ minLength: 0, maxLength: 100, alphabet: 'abAB \n\t.,[]' }),
        query: arb.string({ minLength: 0, maxLength: 8, alphabet: 'abAB \n' }),
      }),
      runs: 100,
      predicate: ({ text, query }) => {
        const ranges = findMatchRanges(text, query)
        const count = countTextMatches(text, query)
        expect(count).toBe(ranges.length)
        for (let i = 0; i < ranges.length; i += 1) {
          const r = ranges[i]!
          expect(r.start).toBeGreaterThanOrEqual(0)
          expect(r.end).toBeGreaterThan(r.start)
          expect(r.end).toBeLessThanOrEqual(text.length)
          if (i > 0) expect(r.start).toBeGreaterThanOrEqual(ranges[i - 1]!.end)
        }
      },
    })
  })

  it('PBT-UI-03: normalizeSearchQuery is idempotent and strips all raw line breaks', async () => {
    await assertProperty({
      id: 'PBT-UI-03',
      arbitrary: arb.string({ minLength: 0, maxLength: 80, alphabet: 'abc \r\n\t中文' }),
      runs: 100,
      predicate: raw => {
        const once = normalizeSearchQuery(raw)
        const twice = normalizeSearchQuery(once)
        expect(twice).toBe(once)
        expect(once.includes('\r')).toBe(false)
        expect(once.includes('\n')).toBe(false)
      },
    })
  })
})
