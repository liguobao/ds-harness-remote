import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { describe, expect, it } from 'vitest'
import type { NativeEvent as AcpNativeEvent } from '../src/acp/virtual-contract.js'
import type { CodexNativeHistoryPage } from '../src/codex/virtual-history.js'
import {
  AcpSessionHistoryCache,
  CodexSessionHistoryCache,
  MAX_ACP_CACHED_EVENTS_PER_SESSION,
  RemoteSessionHistoryCache,
  type CachedAcpSessionHistory,
} from '../src/session-history-cache.js'

function makeRemoteRecord(seq: number, text = `msg-${seq}`) {
  return {
    type: 'event',
    event: {
      seq,
      type: 'assistant/message',
      data: {
        text,
        nested: { tags: [`tag-${seq}`] },
      },
    },
  }
}

function makeAcpEvent(seq: number, text = `acp-${seq}`): { type: 'event'; event: AcpNativeEvent } {
  return {
    type: 'event',
    event: {
      seq,
      type: 'message',
      role: 'assistant',
      text,
      timestamp: 1_700_000_000_000 + seq,
    } as unknown as AcpNativeEvent,
  }
}

function makeCodexPage(threadId: string, cursor: number): CodexNativeHistoryPage {
  return {
    header: { id: threadId, version: 3 },
    cursor,
    hasMore: false,
    records: [makeRemoteRecord(cursor, `codex-${cursor}`)],
  } as unknown as CodexNativeHistoryPage
}

function withThrowingGetter<T extends Record<string, unknown>>(base: T, message = 'getter boom'): T {
  return Object.defineProperty(base, 'boom', {
    enumerable: true,
    get() {
      throw new Error(message)
    },
  })
}

describe('shared history reads', () => {
  it('starts a fresh read after the last caller cancels, even while the old read is settling', async () => {
    const native = new RemoteSessionHistoryCache()
    const client = {}
    const codex = new CodexSessionHistoryCache()
    type Read = (signal: AbortSignal, load: (shared: AbortSignal) => Promise<CodexNativeHistoryPage>) => Promise<CodexNativeHistoryPage>
    const check = async (read: Read) => {
      const first = new AbortController()
      const second = new AbortController()
      let shared!: AbortSignal
      let finish!: (page: CodexNativeHistoryPage) => void
      const pending = read(first.signal, signal => {
        shared = signal
        return new Promise(resolve => { finish = resolve })
      })
      const joined = read(second.signal, async () => { throw new Error('unexpected duplicate read') })
      first.abort()
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      expect(shared.aborted).toBe(false)
      second.abort()
      await expect(joined).rejects.toMatchObject({ name: 'AbortError' })
      expect(shared.aborted).toBe(true)

      const retry = read(new AbortController().signal, async () => makeCodexPage('t', 2))
      finish(makeCodexPage('t', 1))
      await expect(retry).resolves.toMatchObject({ cursor: 2 })
    }
    await runScenarios([
      {
        name: 'native session history',
        run: () => check((signal, load) => native.runSingleFlightUnary(client, 's', 'history', signal, load)),
      },
      {
        name: 'Codex history page',
        run: () => check((signal, load) => codex.runSingleFlightPage('t', 'v3', {}, signal, load)),
      },
    ])
  })
})

describe('session-history-cache fast cloner and slice-first truncation', () => {
  it('enforces deep caller-mutation isolation across read, write, and backfill', async () => {
    await runScenarios([
      {
        name: 'RemoteSessionHistoryCache isolates snapshots, unary entries, and backfilled records',
        run: () => {
          const cache = new RemoteSessionHistoryCache()
          const client = { id: 'c1' }
          const inputRecord = makeRemoteRecord(2, 'initial')
          const snapshot = {
            type: 'snapshot',
            cursor: 2,
            hasMore: false,
            records: [inputRecord],
            projections: { asOfSeq: 2, values: { title: { text: 'Original' } } },
          }

          cache.recordFollowSnapshot(client, 's1', snapshot)
          // Mutate caller input after write.
          inputRecord.event.data.text = 'mutated-input'
          inputRecord.event.data.nested.tags.push('mutated-tag')
          snapshot.projections.values.title.text = 'Mutated'

          const read1 = cache.getFollowSnapshot(client, 's1')!
          const rec1 = (read1.snapshot.records as Array<ReturnType<typeof makeRemoteRecord>>)[0]!
          expect(rec1.event.data.text).toBe('initial')
          expect(rec1.event.data.nested.tags).toEqual(['tag-2'])
          expect((read1.snapshot.projections as { values: { title: { text: string } } }).values.title.text).toBe('Original')

          // Mutate returned snapshot after read.
          rec1.event.data.text = 'mutated-output'
          rec1.event.data.nested.tags.push('output-tag')

          // Backfill seq 1 and duplicate seq 2 (existing seq 2 must win).
          const backfill1 = makeRemoteRecord(1, 'backfilled-1')
          const backfillDup2 = makeRemoteRecord(2, 'backfilled-dup-2')
          cache.prependBackfilledRecords(client, 's1', [backfill1, backfillDup2])
          backfill1.event.data.text = 'mutated-backfill'

          const read2 = cache.getFollowSnapshot(client, 's1')!
          const records2 = read2.snapshot.records as Array<ReturnType<typeof makeRemoteRecord>>
          expect(records2.map(r => r.event.seq)).toEqual([1, 2])
          expect(records2[0]!.event.data.text).toBe('backfilled-1')
          expect(records2[1]!.event.data.text).toBe('initial')
          expect(records2[1]!.event.data.nested.tags).toEqual(['tag-2'])

          // Unary cache isolation.
          const unaryVal = { items: [{ label: 'a' }] }
          cache.setUnary(client, 's1', 'k1', unaryVal)
          unaryVal.items[0]!.label = 'mutated-unary-in'
          const gotUnary = cache.getUnary(client, 's1', 'k1') as typeof unaryVal
          expect(gotUnary.items[0]!.label).toBe('a')
          gotUnary.items[0]!.label = 'mutated-unary-out'
          expect((cache.getUnary(client, 's1', 'k1') as typeof unaryVal).items[0]!.label).toBe('a')
        },
      },
      {
        name: 'CodexSessionHistoryCache and AcpSessionHistoryCache isolate reads and writes',
        run: () => {
          const codex = new CodexSessionHistoryCache()
          const page = makeCodexPage('t1', 5)
          codex.setPage('t1', 'v3', { maxMessages: 20 }, page, 100)
          ;(page.records[0] as ReturnType<typeof makeRemoteRecord>).event.data.text = 'mutated'
          const gotCodex = codex.getFreshPage('t1', 'v3', { maxMessages: 20 }, 100)!
          expect((gotCodex.records[0] as ReturnType<typeof makeRemoteRecord>).event.data.text).toBe('codex-5')
          ;(gotCodex.records[0] as ReturnType<typeof makeRemoteRecord>).event.data.text = 'mutated-out'
          expect((codex.getStalePage('t1', 'v3', { maxMessages: 20 })!.records[0] as ReturnType<typeof makeRemoteRecord>).event.data.text).toBe('codex-5')

          const acp = new AcpSessionHistoryCache()
          const evt1 = makeAcpEvent(1, 'hello')
          const history: CachedAcpSessionHistory = {
            events: [evt1],
            blank: false,
            hydrated: true,
            hostUpdatedAt: 100,
          }
          const v1 = acp.set('a1', history)
          ;(evt1.event as unknown as { text: string }).text = 'mutated-in'
          const gotAcp = acp.getFresh('a1')!
          expect((gotAcp.events[0]!.event as unknown as { text: string }).text).toBe('hello')
          ;(gotAcp.events[0]!.event as unknown as { text: string }).text = 'mutated-out'

          const evt2 = makeAcpEvent(2, 'world')
          const v2 = acp.appendEvent('a1', evt2, { blank: false, hydrated: true, hostUpdatedAt: 101 }, v1, 1, 1, 1)
          expect(v2).not.toBe(false)
          ;(evt2.event as unknown as { text: string }).text = 'mutated-append'
          const gotAcp2 = acp.getFresh('a1')!
          expect((gotAcp2.events[0]!.event as unknown as { text: string }).text).toBe('hello')
          expect((gotAcp2.events[1]!.event as unknown as { text: string }).text).toBe('world')
        },
      },
    ])
  })

  it('handles null-prototype objects, __proto__/Object.prototype keys, shared DAGs, non-plain values, cycles, functions, and deep nesting', async () => {
    await runScenarios([
      {
        name: 'preserves null-prototype objects and prevents __proto__ pollution',
        run: () => {
          const cache = new RemoteSessionHistoryCache()
          const client = { id: 'c1' }

          const nullProto = Object.create(null) as Record<string, unknown>
          nullProto.a = 1
          nullProto.nested = { ok: true }

          const parsedWithProtoKeys = JSON.parse(
            '{"__proto__":{"polluted":true},"constructor":"ctor","toString":"str","hasOwnProperty":"own"}',
          ) as Record<string, unknown>

          cache.setUnary(client, 's1', 'proto-test', { nullProto, parsedWithProtoKeys })
          const got = cache.getUnary(client, 's1', 'proto-test') as {
            nullProto: Record<string, unknown>
            parsedWithProtoKeys: Record<string, unknown>
          }

          expect(Object.getPrototypeOf(got.nullProto)).toBeNull()
          expect(got.nullProto.a).toBe(1)
          ;(got.nullProto.nested as { ok: boolean }).ok = false
          expect((nullProto.nested as { ok: boolean }).ok).toBe(true)

          expect(({} as Record<string, unknown>).polluted).toBeUndefined()
          expect(Object.getPrototypeOf(got.parsedWithProtoKeys)).toBe(Object.prototype)
          expect(Object.prototype.hasOwnProperty.call(got.parsedWithProtoKeys, '__proto__')).toBe(true)
          expect((got.parsedWithProtoKeys['__proto__'] as { polluted: boolean }).polluted).toBe(true)
          expect(got.parsedWithProtoKeys.constructor).toBe('ctor')
          expect(got.parsedWithProtoKeys.toString).toBe('str')
          expect(got.parsedWithProtoKeys.hasOwnProperty).toBe('own')
        },
      },
      {
        name: 'handles shared non-cyclic DAG references without misclassifying as cycles',
        run: () => {
          const cache = new RemoteSessionHistoryCache()
          const client = { id: 'c1' }
          const shared = { count: 1 }
          cache.setUnary(client, 's1', 'dag', { left: shared, right: shared })
          shared.count = 99

          const got = cache.getUnary(client, 's1', 'dag') as { left: { count: number }; right: { count: number } }
          expect(got.left.count).toBe(1)
          expect(got.right.count).toBe(1)
          got.left.count = 42
          expect(got.right.count).toBe(1)
        },
      },
      {
        name: 'falls back to structuredClone for Date, Uint8Array, Map, Set, cycles, and depth > 64',
        run: () => {
          const cache = new RemoteSessionHistoryCache()
          const client = { id: 'c1' }

          const date = new Date('2026-01-01T00:00:00.000Z')
          const bytes = new Uint8Array([1, 2, 3, 4])
          const map = new Map([['k', 'v']])
          const set = new Set(['x', 'y'])
          cache.setUnary(client, 's1', 'non-plain', { date, bytes, map, set })
          date.setUTCFullYear(2099)
          bytes[0] = 99
          map.set('k', 'changed')
          set.add('z')

          const gotNonPlain = cache.getUnary(client, 's1', 'non-plain') as {
            date: Date
            bytes: Uint8Array
            map: Map<string, string>
            set: Set<string>
          }
          expect(gotNonPlain.date).toBeInstanceOf(Date)
          expect(gotNonPlain.date.toISOString()).toBe('2026-01-01T00:00:00.000Z')
          expect(gotNonPlain.bytes).toBeInstanceOf(Uint8Array)
          expect(Array.from(gotNonPlain.bytes)).toEqual([1, 2, 3, 4])
          expect(gotNonPlain.map.get('k')).toBe('v')
          expect(Array.from(gotNonPlain.set)).toEqual(['x', 'y'])

          // Cyclic reference fallback.
          const cyclic: Record<string, unknown> = { name: 'root' }
          cyclic.self = cyclic
          cache.setUnary(client, 's1', 'cyclic', cyclic)
          cyclic.name = 'mutated'
          const gotCyclic = cache.getUnary(client, 's1', 'cyclic') as Record<string, unknown>
          expect(gotCyclic.name).toBe('root')
          expect(gotCyclic.self).toBe(gotCyclic)

          // Nested function falls back to JSON.parse(JSON.stringify).
          cache.setUnary(client, 's1', 'with-fn', { keep: 123, drop: () => 'ignored' })
          expect(cache.getUnary(client, 's1', 'with-fn')).toEqual({ keep: 123 })

          // Deep nesting (> 64) falls back cleanly.
          let deep: Record<string, unknown> = { leaf: 'bottom' }
          for (let i = 0; i < 80; i += 1) {
            deep = { child: deep }
          }
          cache.setUnary(client, 's1', 'deep', deep)
          const gotDeep = cache.getUnary(client, 's1', 'deep') as Record<string, unknown>
          let cursor: Record<string, unknown> = gotDeep
          for (let i = 0; i < 80; i += 1) {
            cursor = cursor.child as Record<string, unknown>
          }
          expect(cursor.leaf).toBe('bottom')
        },
      },
    ])
  })

  it('preserves throwing-getter exception safety before mutating cached state', async () => {
    await runScenarios([
      {
        name: 'RemoteSessionHistoryCache leaves cached snapshot and unary entries untouched on throwing getter',
        run: () => {
          const cache = new RemoteSessionHistoryCache()
          const client = { id: 'c1' }
          const client2 = { id: 'c2' }
          cache.recordFollowSnapshot(client, 's1', {
            type: 'snapshot',
            cursor: 1,
            hasMore: false,
            records: [makeRemoteRecord(1, 'safe')],
          })
          cache.setUnary(client, 's1', 'u1', { ok: true })

          const badSnapshot = withThrowingGetter({
            type: 'snapshot',
            cursor: 2,
            hasMore: false,
            records: [makeRemoteRecord(2)],
          }, 'snapshot boom')
          expect(() => cache.recordFollowSnapshot(client, 's1', badSnapshot)).toThrow('snapshot boom')
          expect(cache.getFollowSnapshot(client, 's1')!.cursor).toBe(1)
          expect(cache.getUnary(client, 's1', 'u1')).toEqual({ ok: true })

          const badBackfill = withThrowingGetter(makeRemoteRecord(0, 'bad') as Record<string, unknown>, 'backfill boom')
          expect(() => cache.prependBackfilledRecords(client, 's1', [badBackfill])).toThrow('backfill boom')
          expect((cache.getFollowSnapshot(client, 's1')!.snapshot.records as unknown[]).length).toBe(1)
          expect(cache.getUnary(client, 's1', 'u1')).toEqual({ ok: true })

          const badUnary = withThrowingGetter({ ok: false }, 'unary boom')
          expect(() => cache.setUnary(client2, 's1', 'u2', badUnary)).toThrow('unary boom')
          expect(cache.getUnary(client, 's1', 'u1')).toEqual({ ok: true })
        },
      },
      {
        name: 'CodexSessionHistoryCache and AcpSessionHistoryCache leave entries untouched on throwing getter',
        run: () => {
          const codex = new CodexSessionHistoryCache()
          codex.setPage('t1', 'v3', { maxMessages: 20 }, makeCodexPage('t1', 1), 10)
          codex.invalidateThread('t1')
          const badPage = withThrowingGetter(makeCodexPage('t1', 2) as unknown as Record<string, unknown>, 'codex boom')
          expect(() => codex.setPage('t1', 'v3', { maxMessages: 20 }, badPage as unknown as CodexNativeHistoryPage, 20)).toThrow('codex boom')
          expect(codex.getStalePage('t1', 'v3', { maxMessages: 20 })!.cursor).toBe(1)

          const acp = new AcpSessionHistoryCache()
          const v1 = acp.set('a1', {
            events: [makeAcpEvent(1, 'safe')],
            blank: false,
            hydrated: true,
            hostUpdatedAt: 10,
          })
          const badHistory = withThrowingGetter({
            events: [makeAcpEvent(2, 'bad')],
            blank: false,
            hydrated: true,
            hostUpdatedAt: 20,
          } as unknown as Record<string, unknown>, 'acp set boom')
          expect(() => acp.set('a1', badHistory as unknown as CachedAcpSessionHistory)).toThrow('acp set boom')
          expect(acp.getVersion('a1')).toBe(v1)
          expect(acp.getFresh('a1')!.events).toHaveLength(1)
        },
      },
    ])
  })

  it('truncates leading records and events before cloning and slices backfill to 200', async () => {
    await runScenarios([
      {
        name: 'recordFollowSnapshot slices trailing 200 records before cloning dropped leading entries',
        run: () => {
          const cache = new RemoteSessionHistoryCache()
          const client = { id: 'c1' }
          const records: unknown[] = []
          for (let seq = 1; seq <= 250; seq += 1) {
            const rec = makeRemoteRecord(seq)
            records.push(seq <= 50 ? withThrowingGetter(rec as Record<string, unknown>, `dropped-${seq}`) : rec)
          }

          cache.recordFollowSnapshot(client, 's-slice', {
            type: 'snapshot',
            cursor: 250,
            hasMore: false,
            records,
          })

          const got = cache.getFollowSnapshot(client, 's-slice')!
          const kept = got.snapshot.records as Array<ReturnType<typeof makeRemoteRecord>>
          expect(kept).toHaveLength(200)
          expect(kept[0]!.event.seq).toBe(51)
          expect(kept[kept.length - 1]!.event.seq).toBe(250)
          expect(got.snapshot.hasMore).toBe(true)
        },
      },
      {
        name: 'AcpSessionHistoryCache.set slices trailing 10,000 events before cloning dropped leading entries',
        run: () => {
          const cache = new AcpSessionHistoryCache()
          const extra = 25
          const total = MAX_ACP_CACHED_EVENTS_PER_SESSION + extra
          const events: Array<{ type: 'event'; event: AcpNativeEvent }> = []
          for (let seq = 1; seq <= total; seq += 1) {
            const evt = makeAcpEvent(seq)
            if (seq <= extra) {
              withThrowingGetter(evt as unknown as Record<string, unknown>, `dropped-acp-${seq}`)
            }
            events.push(evt)
          }

          cache.set('a-slice', {
            events,
            blank: false,
            hydrated: true,
            hostUpdatedAt: 100,
          })

          // Truncated entries are served via getStale (getFresh returns undefined when truncated).
          expect(cache.getFresh('a-slice')).toBeUndefined()
          const stale = cache.getStale('a-slice')!
          expect(stale.truncated).toBe(true)
          expect(stale.events).toHaveLength(MAX_ACP_CACHED_EVENTS_PER_SESSION)
          expect(stale.events[0]!.event.seq).toBe(extra + 1)
          expect(stale.events[stale.events.length - 1]!.event.seq).toBe(total)
        },
      },
      {
        name: 'prependBackfilledRecords caps merged result at 200 and updates hasMore and cursor',
        run: () => {
          const cache = new RemoteSessionHistoryCache()
          const client = { id: 'c1' }
          const initial = Array.from({ length: 150 }, (_, idx) => makeRemoteRecord(101 + idx))
          cache.recordFollowSnapshot(client, 's-backfill', {
            type: 'snapshot',
            cursor: 250,
            hasMore: false,
            records: initial,
          })

          const backfilled = Array.from({ length: 100 }, (_, idx) => makeRemoteRecord(1 + idx))
          cache.prependBackfilledRecords(client, 's-backfill', backfilled)

          const got = cache.getFollowSnapshot(client, 's-backfill')!
          const kept = got.snapshot.records as Array<ReturnType<typeof makeRemoteRecord>>
          expect(kept).toHaveLength(200)
          expect(kept[0]!.event.seq).toBe(51)
          expect(kept[kept.length - 1]!.event.seq).toBe(250)
          expect(got.snapshot.hasMore).toBe(true)
          expect(got.cursor).toBe(250)
        },
      },
    ])
  })

  it('preserves LRU eviction and read-epoch invalidation semantics', async () => {
    await runScenarios([
      {
        name: 'RemoteSessionHistoryCache enforces 32-session LRU, 8-unary-page LRU, and epoch invalidation',
        run: () => {
          const cache = new RemoteSessionHistoryCache()
          const client = { id: 'c1' }

          for (let i = 0; i < 32; i += 1) {
            cache.recordFollowSnapshot(client, `s-${i}`, {
              type: 'snapshot',
              cursor: i,
              hasMore: false,
              records: [makeRemoteRecord(i)],
            })
          }
          // Touch s-0 so s-1 becomes oldest.
          expect(cache.getFollowSnapshot(client, 's-0')).toBeDefined()
          cache.recordFollowSnapshot(client, 's-32', {
            type: 'snapshot',
            cursor: 32,
            hasMore: false,
            records: [makeRemoteRecord(32)],
          })
          expect(cache.getFollowSnapshot(client, 's-0')).toBeDefined()
          expect(cache.getFollowSnapshot(client, 's-1')).toBeUndefined()

          // Unary page LRU (max 8 per session).
          for (let i = 0; i < 9; i += 1) {
            cache.setUnary(client, 's-0', `page-${i}`, { i })
          }
          expect(cache.getUnary(client, 's-0', 'page-0')).toBeUndefined()
          expect(cache.getUnary(client, 's-0', 'page-8')).toEqual({ i: 8 })

          // Epoch invalidation rejects stale write.
          const readEpoch = cache.beginReadEpoch()
          cache.invalidateSession('s-0')
          expect(cache.isReadEpochValid('s-0', readEpoch)).toBe(false)
          cache.setUnary(client, 's-0', 'stale-page', { stale: true }, readEpoch)
          expect(cache.getUnary(client, 's-0', 'stale-page')).toBeUndefined()
        },
      },
      {
        name: 'CodexSessionHistoryCache and AcpSessionHistoryCache preserve invalidation and LRU eviction',
        run: () => {
          const codex = new CodexSessionHistoryCache()
          const epoch = codex.beginReadEpoch()
          codex.invalidateThread('t1')
          expect(codex.isReadEpochValid('t1', epoch)).toBe(false)
          codex.setPage('t1', 'v3', { maxMessages: 10 }, makeCodexPage('t1', 1), 10, epoch)
          expect(codex.getFreshPage('t1', 'v3', { maxMessages: 10 }, 10)).toBeUndefined()

          codex.setPage('t1', 'v3', { maxMessages: 10 }, makeCodexPage('t1', 1), 10)
          expect(codex.getFreshPage('t1', 'v3', { maxMessages: 10 }, 20)).toBeUndefined()
          expect(codex.getStalePage('t1', 'v3', { maxMessages: 10 })!.cursor).toBe(1)

          const acp = new AcpSessionHistoryCache()
          for (let i = 0; i < 32; i += 1) {
            acp.set(`a-${i}`, { events: [makeAcpEvent(1)], blank: false, hydrated: true, hostUpdatedAt: i })
          }
          expect(acp.getFresh('a-0')).toBeDefined()
          acp.set('a-32', { events: [makeAcpEvent(1)], blank: false, hydrated: true, hostUpdatedAt: 32 })
          expect(acp.getFresh('a-0')).toBeDefined()
          expect(acp.getFresh('a-1')).toBeUndefined()

          acp.markStale('a-0')
          expect(acp.getFresh('a-0')).toBeUndefined()
          expect(acp.getStale('a-0')).toBeDefined()
        },
      },
    ])
  })
})
